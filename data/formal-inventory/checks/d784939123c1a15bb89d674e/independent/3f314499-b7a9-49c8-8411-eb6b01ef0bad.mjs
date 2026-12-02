// LOCKED: false
// 独立验收：HypoEvolve 成对比较 + Bradley-Terry 适应度评价服务
// (role=evaluationFeedback)。本文件不导入插件源码或自测，只通过真实宿主
// 上下文中的已注册服务与真实 Agent 回合取证。
//
// runtimeCheck 覆盖插件声明的核心机制：
//   1. 成对判断（A/B/TIE，含 a/b 交换的无序等价性）
//   2. 确定性 MM（minorization-maximization）Bradley-Terry 拟合
//   3. 初始标定：总体均值 50、跨度 60；后续拟合固定 a、仅重锚 b
//   4. 适应度排序（fitness-ordered ranking）
//   5. size=2 锦标赛选择（seed PRNG，偏向高适应度且只从候选集中取）
//   6. (mu+lambda) 截断替换
//   7. 外部验证分数只走选择后通道，不进入适应度，provenance 计数为 0
//   8. 审计计数（比较/平局/拟合/锦标赛/截断/外部提交）
//   9. 反例：未知候选、重复 id、非法 outcome、非法 mu、空池、非有限外部分数
//
// integrationCheck 在另一全新真实 Profile 中完成真实 Agent 回合：模型按声明的
// 确定性响应序列调用真实 bash 工具，组件服务在 before/after 中由真实 ctx
// 取得，并对回合实际产生的候选 id 重新拟合、排序、锦标赛、替换与外部分数
// 隔离；同时核对模型请求中的用户输入去重与工具结果回流。

const CANDIDATES = ['HYP-ALPHA', 'HYP-BETA', 'HYP-GAMMA']
const MARKER = 'HYPOEVOLVE-ACCEPTANCE-2026-11-23'
const FINAL_TEXT = 'HypoEvolve acceptance probe complete: HYP-ALPHA ranked first.'
const TOL = 1e-6

const COMPARISONS = [
  {a: 'HYP-ALPHA', b: 'HYP-BETA', outcome: 'A'},
  {a: 'HYP-ALPHA', b: 'HYP-GAMMA', outcome: 'A'},
  {a: 'HYP-BETA', b: 'HYP-GAMMA', outcome: 'A'},
]

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function approx(assert, actual, expected, label, tolerance = TOL) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), label + ' must be a finite number, got ' + String(actual))
  assert.ok(Math.abs(actual - expected) <= tolerance, label + ' expected ' + expected + ' got ' + actual)
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function getService(ctx, assert) {
  const service = ctx.reflect.get('hypoevolveFitness')
  assert.ok(service && typeof service === 'object', 'installed Profile must register the hypoevolveFitness service via ctx.provide')
  for (const method of ['scorePool', 'selectParent', 'replace', 'submitExternalScore', 'getExternalScore', 'snapshot']) {
    assert.equal(typeof service[method], 'function', 'hypoevolveFitness.' + method + ' must be callable')
  }
  assert.ok(Number.isInteger(service.populationSize) && service.populationSize > 0, 'hypoevolveFitness.populationSize must be a positive integer')
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'this Entry belongs to the evaluationFeedback role')
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host')

  const svc = getService(ctx, assert)

  // ---------- 1/2/3. 成对判断 -> MM BT 拟合 -> 初始标定 ----------
  const ids = ['h1', 'h2', 'h3']
  const comparisons = [
    {a: 'h1', b: 'h2', outcome: 'A'},
    {a: 'h1', b: 'h3', outcome: 'A'},
    {a: 'h2', b: 'h3', outcome: 'A'},
  ]
  const fit = svc.scorePool(ids, comparisons)
  assert.deepEqual(fit.ids, ids, 'the fit must keep the submitted candidate order')
  approx(assert, fit.pi.reduce((sum, value) => sum + value, 0), 1, 'latent strengths must normalize to 1', 1e-9)
  assert.ok(fit.pi[0] > fit.pi[1] && fit.pi[1] > fit.pi[2], 'transitive wins must produce a strict BT ordering')
  assert.equal(fit.ties, 0, 'no ties were submitted')
  assert.equal(fit.decisive, 3, 'all three judgments were decisive')
  assert.equal(typeof fit.converged, 'boolean', 'the MM fit must report a convergence flag')
  assert.ok(Number.isInteger(fit.iterations) && fit.iterations >= 1 && fit.iterations <= 500, 'MM iteration count must be reported and bounded')

  approx(assert, mean(fit.fitness), 50, 'initial fit must center population fitness at 50')
  approx(assert, Math.max(...fit.fitness) - Math.min(...fit.fitness), 60, 'initial fit must set the fitness spread to 60')
  assert.ok(fit.fitness[0] > fit.fitness[1] && fit.fitness[1] > fit.fitness[2], 'fitness must follow the BT ordering')
  const initialA = fit.scale.a
  assert.ok(Number.isFinite(initialA) && initialA > 0, 'initial multiplier a must be positive')

  // A cycle of single wins has an interior optimum; the MM fit must report convergence there.
  const cycleFit = svc.scorePool(['r1', 'r2', 'r3'], [
    {a: 'r1', b: 'r2', outcome: 'A'}, {a: 'r2', b: 'r3', outcome: 'A'}, {a: 'r3', b: 'r1', outcome: 'A'},
  ], fit.fitness)
  assert.equal(cycleFit.converged, true, 'MM must converge on a cycle with an interior optimum')
  for (const p of cycleFit.pi) assert.ok(Math.abs(p - 1 / 3) < 1e-9, 'a symmetric cycle must yield equal BT probabilities')

  // 同一输入重复拟合（用于核对确定性）与 a/b 交换的无序等价性。
  const repeat = svc.scorePool(ids, comparisons, fit.fitness)
  approx(assert, repeat.fitness[0], fit.fitness[0], 'repeated fit of h1 must be deterministic')
  approx(assert, repeat.fitness[1], fit.fitness[1], 'repeated fit of h2 must be deterministic')
  approx(assert, repeat.fitness[2], fit.fitness[2], 'repeated fit of h3 must be deterministic')
  approx(assert, repeat.scale.a, initialA, 'later fits must keep the multiplier a', 1e-12)

  const reversed = [
    {a: 'h2', b: 'h1', outcome: 'B'},
    {a: 'h3', b: 'h1', outcome: 'B'},
    {a: 'h3', b: 'h2', outcome: 'B'},
  ]
  const swapped = svc.scorePool(ids, reversed, fit.fitness)
  approx(assert, swapped.fitness[0], fit.fitness[0], 'swapping a/b with outcome B must yield the same fitness for h1')
  approx(assert, swapped.fitness[1], fit.fitness[1], 'swapping a/b with outcome B must yield the same fitness for h2')
  approx(assert, swapped.fitness[2], fit.fitness[2], 'swapping a/b with outcome B must yield the same fitness for h3')
  approx(assert, mean(swapped.fitness), 50, 're-anchored later fit must keep the previous mean')

  // ---------- 平局 ----------
  const tieFit = svc.scorePool(['t1', 't2'], [{a: 't1', b: 't2', outcome: 'TIE'}], [fit.fitness[0], fit.fitness[1]])
  assert.equal(tieFit.ties, 1, 'a TIE judgment must be reported as a tie')
  assert.equal(tieFit.decisive, 0, 'a TIE judgment is not decisive')
  approx(assert, tieFit.pi[0], tieFit.pi[1], 'a single tie must leave equal latent strengths', 1e-9)
  approx(assert, tieFit.fitness[0], tieFit.fitness[1], 'a single tie must leave equal fitness', 1e-9)
  approx(assert, mean(tieFit.fitness), mean([fit.fitness[0], fit.fitness[1]]), 'later fit must be anchored to the previous surviving mean')

  // ---------- 4. 适应度排序 ----------
  const ranked = svc.replace(['h1', 'h2', 'h3'], fit.fitness, 3)
  assert.deepEqual(ranked, ['h1', 'h2', 'h3'], 'full-mu replacement must return fitness-ordered ranking')
  const rankedPool = ['p-low', 'p-high', 'p-mid']
  const rankedFitness = [12, 44, 30]
  assert.deepEqual(svc.replace(rankedPool, rankedFitness, 3), ['p-high', 'p-mid', 'p-low'], 'ranking must be descending by fitness')

  // ---------- 5. 锦标赛选择 ----------
  const tournamentIds = ['c1', 'c2', 'c3']
  const tournamentFitness = [10, 5, 1]
  const picks = []
  for (let i = 0; i < 200; i += 1) picks.push(svc.selectParent(tournamentIds, tournamentFitness))
  for (const pick of picks) assert.ok(tournamentIds.includes(pick), 'tournament parent must come from the submitted pool, got ' + String(pick))
  const topPicks = picks.filter(pick => pick === 'c1').length
  const middlePicks = picks.filter(pick => pick === 'c2').length
  const bottomPicks = picks.filter(pick => pick === 'c3').length
  assert.ok(topPicks > middlePicks * 1.5, 'size-2 tournament must favor higher fitness (top=' + topPicks + ', middle=' + middlePicks + ')')
  assert.ok(middlePicks > 0, 'tournament must admit non-top candidates instead of a constant argmax')
  assert.ok(bottomPicks < 200, 'tournament must not always pick the weakest candidate')

  // ---------- 6. (mu+lambda) 截断替换 ----------
  const pool = ['parent-1', 'parent-2', 'offspring-1', 'offspring-2']
  const poolFitness = [10, 20, 55, 15]
  assert.deepEqual(svc.replace(pool, poolFitness, 3), ['offspring-1', 'parent-2', 'offspring-2'], 'truncation must keep the best mu of parents+offspring')
  assert.deepEqual(svc.replace(pool, [10, 20, 20, 55], 2), ['offspring-2', 'parent-2'], 'truncation must be stable on fitness ties by pool order')

  // ---------- 7. 外部分数隔离与 provenance ----------
  const externalIds = ['e1', 'e2', 'e3']
  const externalComparisons = [
    {a: 'e1', b: 'e2', outcome: 'A'},
    {a: 'e1', b: 'e3', outcome: 'A'},
    {a: 'e2', b: 'e3', outcome: 'B'},
  ]
  const previous = [40, 55, 70]
  const beforeExternal = svc.scorePool(externalIds, externalComparisons, previous)
  const snapBeforeExternal = svc.snapshot()
  svc.submitExternalScore('e1', 0.99)
  svc.submitExternalScore('e3', 0.01)
  assert.equal(svc.getExternalScore('e1'), 0.99, 'external score must be readable through the post-selection channel')
  assert.equal(svc.getExternalScore('missing'), null, 'unsubmitted candidates have no external score')
  const afterExternal = svc.scorePool(externalIds, externalComparisons, previous)
  approx(assert, afterExternal.fitness[0], beforeExternal.fitness[0], 'external score must not change search fitness (e3)')
  approx(assert, afterExternal.fitness[1], beforeExternal.fitness[1], 'external score must not change search fitness (e2)')
  approx(assert, afterExternal.fitness[2], beforeExternal.fitness[2], 'external score must not change search fitness (e1)')
  assert.deepEqual(afterExternal.fitness, beforeExternal.fitness, 'external scores must be excluded from the fitness vector')
  approx(assert, afterExternal.scale.a, beforeExternal.scale.a, 'external scores must not alter the multiplier a', 1e-12)
  const snapAfterExternal = svc.snapshot()
  assert.equal(snapAfterExternal.stats.externalUsedInFitness, 0, 'provenance flag must prove no external score entered search')
  assert.equal(snapAfterExternal.externalScores.e1, 0.99, 'snapshot must record the post-selection external score')
  assert.equal(snapAfterExternal.stats.externalSubmissions, snapBeforeExternal.stats.externalSubmissions + 2, 'each external submission must be audited')

  // ---------- 8. 审计计数 ----------
  const snapBeforeAudit = svc.snapshot()
  const auditIds = ['a1', 'a2']
  const auditComparisons = [
    {a: 'a1', b: 'a2', outcome: 'A'},
    {a: 'a1', b: 'a2', outcome: 'TIE'},
  ]
  svc.scorePool(auditIds, auditComparisons, [50, 50])
  svc.selectParent(auditIds, [60, 40])
  svc.replace(auditIds, [60, 40], 1)
  const snapAfterAudit = svc.snapshot()
  assert.equal(snapAfterAudit.stats.comparisons - snapBeforeAudit.stats.comparisons, 2, 'audit must count two comparisons')
  assert.equal(snapAfterAudit.stats.ties - snapBeforeAudit.stats.ties, 1, 'audit must count the tie')
  assert.equal(snapAfterAudit.stats.fits - snapBeforeAudit.stats.fits, 1, 'audit must count one fit')
  assert.equal(snapAfterAudit.stats.tournaments - snapBeforeAudit.stats.tournaments, 1, 'audit must count one tournament')
  assert.equal(snapAfterAudit.stats.truncations - snapBeforeAudit.stats.truncations, 1, 'audit must count one truncation')

  // ---------- 9. 反例 ----------
  assert.throws(() => svc.scorePool([], []), TypeError, 'empty pool must be rejected')
  assert.throws(() => svc.scorePool(['x', 'x'], []), RangeError, 'duplicate candidate ids must be rejected')
  assert.throws(() => svc.scorePool(['x'], [{a: 'x', b: 'ghost', outcome: 'A'}]), RangeError, 'unknown candidates must be rejected')
  assert.throws(() => svc.scorePool(['x', 'y'], [{a: 'x', b: 'y', outcome: 'MAYBE'}]), RangeError, 'invalid judgment must be rejected')
  assert.throws(() => svc.selectParent(['x'], [1]), RangeError, 'tournament needs at least two candidates')
  assert.throws(() => svc.selectParent(['x', 'y'], [1]), TypeError, 'tournament fitness must align with ids')
  assert.throws(() => svc.replace(['x', 'y'], [1, 2], 0), TypeError, 'mu must be a positive integer')
  assert.throws(() => svc.replace(['x', 'y'], [1, 2], 3), RangeError, 'mu cannot exceed the pool size')
  assert.throws(() => svc.submitExternalScore('x', Number.NaN), TypeError, 'external scores must be finite numbers')

  // ---------- 真实会话/事件路径 ----------
  // 插件注入 sessions 并订阅 session/event；这里用真实 Session 追加一条真实
  // 用户消息，确认事件路径不会破坏评价服务状态（订阅计数缺口见 review.json）。
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function', 'runtimeCheck needs a real DSH Session')
  session.append(
    'user/message',
    {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{type: 'text', text: 'HypoEvolve acceptance probe: pairwise judgments recorded.'}],
      source: {kind: 'user'},
    },
    {surfaceOp: 'append'},
  )
  const afterSession = svc.snapshot()
  assert.deepEqual(afterSession.fitness, snapAfterAudit.fitness, 'real session traffic must not corrupt the last fitness vector')
  // 服务在真实会话事件后仍可继续工作。
  const finalFit = svc.scorePool(['z1', 'z2'], [{a: 'z1', b: 'z2', outcome: 'B'}], [50, 50])
  assert.ok(finalFit.fitness[1] > finalFit.fitness[0], 'the service must keep evaluating after real session traffic')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'integrationCheck runs for the evaluationFeedback role')
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const svc = getService(ctx, assert)
  const prompt = MARKER + ': run one shell command that prints the three candidate identifiers HYP-ALPHA, HYP-BETA and HYP-GAMMA on separate lines, then report which candidate the evaluation service ranks first.'

  let seeded = null
  let bashRequired = null

  const before = agent => {
    assert.ok(agent && typeof agent === 'object', 'runTask.before must receive the real Agent')
    const definitions = ctx.tools.definitions(agent)
    const list = Array.isArray(definitions)
      ? definitions
      : Array.isArray(definitions?.tools)
        ? definitions.tools
        : (definitions && typeof definitions === 'object' ? Object.values(definitions) : [])
    const bash = list.find(item => item && item.name === 'bash')
    assert.ok(bash, 'the integration Profile must expose the real bash tool to the Agent')
    const schema = ctx.tools.schemas().find(item => item && item.name === 'bash')
    assert.ok(schema, 'native bash must be model-visible during the integration turn')
    const parameters = schema.parameters ?? schema.inputSchema ?? bash.parameters ?? bash.inputSchema
    assert.ok(parameters && typeof parameters === 'object', 'bash must declare a real parameter schema')
    assert.ok(Array.isArray(parameters.required), 'bash schema must list required parameters')
    bashRequired = parameters.required.slice()
    assert.ok(bashRequired.includes('description'), 'native bash requires description')
    assert.ok(bashRequired.includes('command'), 'native bash requires command')
    // 用真实服务把本任务的候选与判断写入评价状态；运行期依次为 A 胜 B、
    // A 胜 C、B 胜 C。
    seeded = svc.scorePool(CANDIDATES, COMPARISONS)
    assert.deepEqual(seeded.ids, CANDIDATES, 'before() must seed the service with the task candidates')
    assert.ok(seeded.fitness[0] > seeded.fitness[1] && seeded.fitness[1] > seeded.fitness[2], 'seeded ranking must be strict')
    approx(assert, mean(seeded.fitness), 50, 'seeded initial fitness must center at 50')
    approx(assert, Math.max(...seeded.fitness) - Math.min(...seeded.fitness), 60, 'seeded initial fitness spread must be 60')
  }

  const after = (agent, {requests, events}) => {
    assert.ok(agent && typeof agent === 'object', 'runTask.after must receive the real Agent')
    assert.ok(Array.isArray(requests) && requests.length > 0, 'the Agent turn must produce real model requests')
    assert.ok(Array.isArray(events) && events.length > 0, 'the Agent turn must produce real session events')
    assert.equal(requests.length, 2, 'the declared response sequence must produce exactly two model requests (tool call, final text)')

    // 模型可见输入：只读 messages[].content 的文本块；真实用户输入与宿主
    // runtime-context 分开统计，且任务标记只出现一次（无重复注入）。
    const first = requests[0]
    assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first model request must carry real messages')
    const userMessages = first.messages.filter(message => message.role === 'user')
    const realUserMessages = userMessages.filter(message => message.source?.kind !== 'runtime-context')
    assert.ok(realUserMessages.length >= 1, 'the submitted user task must reach the model')
    const realUserText = realUserMessages.map(message => textOf(message.content)).join('\n')
    const markerCount = realUserText.split(MARKER).length - 1
    assert.equal(markerCount, 1, 'the task prompt must appear exactly once in the model-visible user body')
    for (const candidate of CANDIDATES) {
      assert.ok(realUserText.includes(candidate), 'the model-visible task must name candidate ' + candidate)
    }
    if (Array.isArray(first.tools)) {
      assert.ok(first.tools.some(tool => tool && tool.name === 'bash'), 'bash must be model-visible in the first request')
    }

    // 真实工具调用与结果：bash 需要 description 与 command。
    const calls = events.filter(event => event.type === 'tool/call')
    assert.equal(calls.length, 1, 'the Agent turn must dispatch exactly one real tool call')
    const call = calls[0]
    assert.equal(call.data.name, 'bash', 'the dispatched tool must be bash')
    const toolArgs = JSON.parse(call.data.arguments)
    assert.equal(typeof toolArgs.description, 'string', 'bash call must carry description')
    assert.ok(toolArgs.description.length > 0, 'bash description must be non-empty')
    assert.equal(typeof toolArgs.command, 'string', 'bash call must carry command')
    for (const candidate of CANDIDATES) {
      assert.ok(toolArgs.command.includes(candidate), 'the bash command must print candidate ' + candidate)
    }
    const settled = events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)
    assert.ok(settled, 'the real bash call must produce a Session tool/result event')
    assert.notEqual(settled.data.message.isError, true, 'the bash command must succeed inside the Agent turn')
    const toolText = textOf(settled.data.message.content)
    for (const candidate of CANDIDATES) {
      assert.ok(toolText.includes(candidate), 'the real tool result must contain candidate ' + candidate)
    }

    // 工具结果必须回到模型上下文，而不是只写入事件日志。
    const second = requests[1]
    const toolMessages = (second.messages || []).filter(message => message.role === 'tool')
    assert.equal(toolMessages.length, 1, 'the second model request must carry exactly one tool result')
    assert.equal(toolMessages[0].toolCallId, call.data.callId, 'the tool result must answer the declared call')
    assert.ok(textOf(toolMessages[0].content).includes('HYP-ALPHA'), 'the model must see the real candidate output')

    // 组件状态必须跨真实回合连续：服务仍是 before() 写入的同一份评价状态。
    const snapshot = svc.snapshot()
    assert.deepEqual(snapshot.ids, seeded.ids, 'the service state must persist across the real Agent turn')
    assert.deepEqual(snapshot.fitness, seeded.fitness, 'the seeded fitness vector must persist across the real Agent turn')
    approx(assert, snapshot.scale.a, seeded.scale.a, 'the run multiplier must persist across the turn', 1e-12)

    // 用回合真实产生的候选 id 重新拟合，排序与标定必须保持一致。
    const parsedIds = [...new Set(toolText.match(/HYP-[A-Z]+/g) || [])]
    assert.deepEqual(parsedIds, CANDIDATES, 'the real tool output must yield the declared candidate ids')
    const refit = svc.scorePool(parsedIds, COMPARISONS, snapshot.fitness)
    for (let i = 0; i < CANDIDATES.length; i += 1) {
      approx(assert, refit.fitness[i], snapshot.fitness[i], 're-fitting the real turn pool must preserve fitness for ' + CANDIDATES[i])
    }
    approx(assert, refit.scale.a, snapshot.scale.a, 're-fitting the real turn pool must keep the multiplier', 1e-12)

    // 选择后外部分数通道：可读写，但不改变搜索适应度与 provenance。
    const fitBeforeExternal = refit.fitness.slice()
    svc.submitExternalScore('HYP-ALPHA', 0.99)
    const externalSnap = svc.snapshot()
    assert.equal(externalSnap.externalScores['HYP-ALPHA'], 0.99, 'post-selection external score must be recorded')
    assert.equal(svc.getExternalScore('HYP-ALPHA'), 0.99, 'post-selection external score must be readable')
    assert.equal(svc.getExternalScore('HYP-UNKNOWN'), null, 'unscored candidates must not fabricate a score')
    assert.equal(externalSnap.stats.externalUsedInFitness, 0, 'provenance must prove external scores stayed out of search')
    const refitAgain = svc.scorePool(parsedIds, COMPARISONS, snapshot.fitness)
    assert.deepEqual(refitAgain.fitness, fitBeforeExternal, 'external post-selection scores must not change fitness')

    // 真实回合候选池上的锦标赛与 (mu+lambda) 替换。
    const picks = []
    for (let i = 0; i < 60; i += 1) picks.push(svc.selectParent(parsedIds, fitBeforeExternal))
    for (const pick of picks) assert.ok(parsedIds.includes(pick), 'tournament parent must come from the real turn pool')
    assert.ok(picks.filter(pick => pick === 'HYP-ALPHA').length > picks.filter(pick => pick === 'HYP-GAMMA').length, 'tournament must favor the top-ranked real turn candidate')
    assert.deepEqual(svc.replace(parsedIds, fitBeforeExternal, parsedIds.length), CANDIDATES, 'real turn pool must rank in BT order')
    const offspringPool = [...parsedIds, 'HYP-OFFSPRING']
    const offspringFitness = [...fitBeforeExternal, Math.max(...fitBeforeExternal) + 10]
    const kept = svc.replace(offspringPool, offspringFitness, parsedIds.length)
    assert.deepEqual(kept, ['HYP-OFFSPRING', 'HYP-ALPHA', 'HYP-BETA'], 'a stronger offspring must displace the weakest parent in (mu+lambda) replacement')
    assert.ok(!kept.includes('HYP-GAMMA'), 'the lowest-ranked parent must be truncated')

    // 反例：真实回合池中的未知候选判断必须被拒绝。
    assert.throws(() => svc.scorePool(parsedIds, [{a: 'HYP-ALPHA', b: 'HYP-GHOST', outcome: 'A'}], fitBeforeExternal), RangeError, 'unknown candidates must be rejected inside the integration turn')

    // 最终助手消息必须来自声明的确定性响应。
    const assistant = events.findLast(event => event.type === 'assistant/message')
    assert.ok(assistant, 'the Agent turn must record a final assistant message')
    assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the declared deterministic response')
  }

  const {requests, events} = await runTask({
    prompt,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Print the synthetic HypoEvolve candidate identifiers',
          command: "printf 'HYP-ALPHA\\nHYP-BETA\\nHYP-GAMMA\\n'",
        },
      },
      FINAL_TEXT,
    ],
    before,
    after,
  })

  assert.ok(Array.isArray(requests) && requests.length === 2, 'runTask must return the two real model requests')
  assert.ok(Array.isArray(events) && events.length > 0, 'runTask must return the real session events')
}