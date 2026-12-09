// 独立验收检查：LPT evaluation-feedback Entry（role=evaluationFeedback），在真实 DSH Profile 中执行。
// 冻结契约（修复必须满足；本文件不导入插件源码、不复用 tests.mjs）：
//  1) 插件可在全新 Profile 装配：真实服务 lptEvalService 提供 snapshot()/summary()。
//  2) 模型可见工具 lpt_evaluate 出现在真实工具注册/请求中，参数为扁平 {kind, ...}，
//     kind ∈ fingerprint|patch|hotspot|gates|score|diversity|calibration|cross_validation；
//     成功输出确定性对象，未知 kind / 不可用参数由宿主物化为 isError 工具结果。
//  3) lptEvalSummary 上下文（systemPrompt.context，名称固定）以 "[lptEval]" 开头，含
//     tool calls / tool failures / repeated calls / validation failures / gate pass rate，
//     数值取活体计数器，与同一时刻 snapshot() 一致。
//  4) session/event 遥测：真实 tool/call 累计 toolCalls；同 session 连续 3 次同签名调用累计
//     repeatedCalls=2；tool/result 且 message.isError=true 累计 toolFailures；成功不计失败。
//  5) gates 统计按真实执行次数计数：两次 gates 调用（1 通过 + 1 失败）→ gateEvaluations +2、
//     gatePasses +1。旧检查在通过调用之后才取基线，却断言差值为 2，输入与期望自相矛盾；本检查
//     把基线放到两次调用之前，未增加或删除任何门限断言。
//  6) 机制数值：patch 四级阈值、hotspot 严格 < -2.0、gates 边界与失败项、score=compositeZ+iptm+ipsae、
//     MMR 相似度 > 0.7 丢弃（= 0.7 保留）、calibration 四裁决 + aim + iPTM 目标抬升、
//     cross_validation 一致性汇总。
//  7) 真实 Agent 回合：模型按真实工具契约调用 lpt_evaluate，结果/纠错/裁决进入下一跳模型输入；
//     仅统计所选请求 messages[].content 的文本块，不把历史快照或来源元数据当作插件重复注入。

const TOOL = 'lpt_evaluate'
const CONTEXT = 'lptEvalSummary'
const PREFIX = '[lptEval]'
const KINDS = ['fingerprint', 'patch', 'hotspot', 'gates', 'score', 'diversity', 'calibration', 'cross_validation']

const textOf = (message) => {
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
}
const textBlocks = (message) => {
  if (!message) return []
  if (typeof message.content === 'string') return [message.content]
  if (!Array.isArray(message.content)) return []
  return message.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
}
const requestText = (request) => (request && Array.isArray(request.messages) ? request.messages : [])
  .flatMap((m) => textBlocks(m))
  .join('\n')
const summaryLines = (request) => (request && Array.isArray(request.messages) ? request.messages : [])
  .flatMap((m) => textBlocks(m))
  .flatMap((t) => t.split('\n'))
  .filter((line) => line.includes(PREFIX))
const toolText = (request) => (request && Array.isArray(request.messages) ? request.messages : [])
  .filter((m) => m && m.role === 'tool')
  .flatMap((m) => textBlocks(m))
  .join('\n')
const numbers = (text, label) => {
  const m = new RegExp(label + '\\s*:\\s*(\\d+)', 'i').exec(String(text))
  return m ? Number(m[1]) : undefined
}

/** 通过真实 DSH 工具执行器调用 lpt_evaluate，返回宿主物化后的结果对象。 */
const makeCaller = (ctx, assert) => {
  let seq = 0
  return async (args) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: 'acc-' + (++seq), name: TOOL, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    })
    assert.equal(batch.results.length, 1, 'lpt_evaluate batch must return exactly one result')
    return batch.results[0].result
  }
}
const valueOf = (assert, result, label) => {
  assert.equal(result.isError, false, label + ' must succeed: ' + JSON.stringify(result.content).slice(0, 800))
  if (result.value && typeof result.value === 'object') return result.value
  const text = textOf({ content: result.content })
  try { return JSON.parse(text) } catch { assert.fail(label + ' returned no parseable object: ' + text.slice(0, 500)) }
}
const summaryText = async (ctx, assert) => {
  const assembly = await ctx.systemPrompt.assemble({})
  const entry = (assembly.contexts ?? []).find((c) => c.name === CONTEXT)
  assert.ok(entry, 'system prompt must expose the "' + CONTEXT + '" context; got: '
    + (assembly.contexts ?? []).map((c) => c.name).join(','))
  return { all: assembly.contexts ?? [], text: String(entry.text) }
}
const counters = (assert, service) => {
  const snap = service.snapshot()
  for (const key of ['toolCalls', 'toolFailures', 'repeatedCalls', 'validationFailures', 'gateEvaluations', 'gatePasses']) {
    assert.equal(typeof snap[key], 'number', 'snapshot().' + key + ' must be numeric telemetry')
  }
  return snap
}

const GOOD_DESIGN = {
  dockRmsd: 3.0,
  foldRmsd: 1.5,
  binderPlddt: 0.85,
  iptm: 0.6,
  interfacePae: 10,
  epitopeRecall: 0.7,
  hotspotEngagement: 0.9,
  minContactDistance: 2.0,
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(entryId && typeof entryId === 'string', 'runtimeCheck needs the real Entry id')
  assert.equal(role, 'evaluationFeedback', 'this Entry is the evaluationFeedback mechanism')

  // 1) 服务与活体上下文：插件必须在真实 Profile 中完成装配。
  const service = ctx.reflect.get('lptEvalService')
  assert.ok(service && typeof service.snapshot === 'function' && typeof service.summary === 'function',
    'missing lptEvalService service with snapshot()/summary() (the Plugin did not load or provides nothing)')
  const before = counters(assert, service)
  const beforeSummary = await summaryText(ctx, assert)
  assert.match(beforeSummary.text.trim(), /^\[lptEval\]/, 'lptEvalSummary must carry the [lptEval] prefix')
  assert.equal(numbers(beforeSummary.text, 'tool calls'), before.toolCalls, 'summary must report the live tool-call counter')
  assert.match(beforeSummary.text, /gate pass rate\s*:\s*\d+\/\d+/, 'summary must expose the gate pass rate')

  // 2) 模型可见工具与真实参数契约。
  const definition = ctx.tools.get(TOOL)
  assert.ok(definition, 'the model-visible ' + TOOL + ' tool must be registered')
  assert.equal(definition.name, TOOL)
  assert.equal(typeof definition.execute, 'function', TOOL + ' must have a real execute callback')
  assert.equal(typeof definition.output, 'object', TOOL + ' must declare its canonical output')
  assert.ok(definition.parameters && Array.isArray(definition.parameters.required),
    TOOL + ' must declare a real parameter schema')
  assert.ok(definition.parameters.required.includes('kind'), TOOL + ' parameter "kind" must be required')
  assert.ok(Array.isArray(definition.parameters.properties?.kind?.enum),
    TOOL + ' kind must be a constrained enum')
  for (const kind of KINDS) {
    assert.ok(definition.parameters.properties.kind.enum.includes(kind),
      TOOL + ' must expose the declared mechanism kind "' + kind + '"')
  }

  const call = makeCaller(ctx, assert)

  // 3) fingerprint：结构化校验 + 纠错提示 + 失败计数。
  const bad = valueOf(assert, await call({
    kind: 'fingerprint',
    fingerprint: { key_findings: 'not-an-array', context_hook: '' },
  }), 'fingerprint(invalid)')
  assert.equal(bad.ok, false, 'invalid fingerprint must be rejected')
  assert.ok(bad.errors.some((e) => e.startsWith('key_findings:')), 'invalid fingerprint must report key_findings type error')
  assert.ok(bad.errors.some((e) => e.startsWith('context_hook:')), 'invalid fingerprint must report empty context_hook')
  assert.match(String(bad.correction), /key_findings/, 'correction prompt must carry the concrete field error')
  assert.match(String(bad.correction), /context_hook/, 'correction prompt must carry every field error')
  const afterBad = counters(assert, service)
  assert.equal(afterBad.validationFailures - before.validationFailures, 1, 'one rejected fingerprint must add one validation failure')
  const afterBadSummary = await summaryText(ctx, assert)
  assert.equal(numbers(afterBadSummary.text, 'validation failures'), afterBad.validationFailures,
    'the injected summary must report the live validation-failure count, not a static string')

  const good = valueOf(assert, await call({
    kind: 'fingerprint',
    fingerprint: {
      key_findings: ['IL6/IL6R affinity 1 nM'],
      evidence: ['SPR'],
      protein_pairs: ['IL6/IL6R'],
      pdb_codes: ['1ALU'],
      context_hook: 'cytokine signaling',
    },
  }), 'fingerprint(valid)')
  assert.equal(good.ok, true, 'complete fingerprint must pass validation')
  assert.deepEqual(good.errors, [], 'valid fingerprint must report no field errors')
  assert.equal(counters(assert, service).validationFailures, afterBad.validationFailures, 'valid fingerprint must not be counted as a failure')

  // 4) patch：论文固定的四级阈值与越界拒绝。
  assert.equal(valueOf(assert, await call({ kind: 'patch', hydrophobicFraction: 0.5, spreadAngstrom: 10, residueCount: 3 }), 'patch(excellent)').rating, 'Excellent')
  assert.equal(valueOf(assert, await call({ kind: 'patch', hydrophobicFraction: 0.49, spreadAngstrom: 10, residueCount: 3 }), 'patch(good)').rating, 'Good')
  assert.equal(valueOf(assert, await call({ kind: 'patch', hydrophobicFraction: 0.3, spreadAngstrom: 15, residueCount: 1 }), 'patch(good edge)').rating, 'Good')
  assert.equal(valueOf(assert, await call({ kind: 'patch', hydrophobicFraction: 0.2, spreadAngstrom: 40, residueCount: 1 }), 'patch(marginal)').rating, 'marginal')
  assert.equal(valueOf(assert, await call({ kind: 'patch', hydrophobicFraction: 0.19, spreadAngstrom: 1, residueCount: 1 }), 'patch(poor)').rating, 'poor')
  const badPatch = await call({ kind: 'patch', hydrophobicFraction: 2, spreadAngstrom: 1, residueCount: 3 })
  assert.equal(badPatch.isError, true, 'out-of-range patch fraction must fail through the host')
  assert.match(JSON.stringify(badPatch.content), /hydrophobicFraction|\[0,1\]/i, 'patch failure must explain the range error')

  // 5) hotspot：严格 < -2.0 kcal/mol 阈值。
  assert.equal(valueOf(assert, await call({ kind: 'hotspot', epsilonKcalPerMol: -2.01 }), 'hotspot(-2.01)').candidate, true)
  assert.equal(valueOf(assert, await call({ kind: 'hotspot', epsilonKcalPerMol: -2.0 }), 'hotspot(-2.0)').candidate, false,
    'the boundary -2.0 itself is not a hotspot')

  // 6) gates：边界值全部通过；失败项逐项列出。
  const pass = valueOf(assert, await call({
    kind: 'gates',
    design: {
      ...GOOD_DESIGN,
      dockRmsd: 5.0, foldRmsd: 2.0, binderPlddt: 0.75, iptm: 0.5,
      interfacePae: 15, epitopeRecall: 0.5, hotspotEngagement: 0.75, minContactDistance: 1.8,
    },
  }), 'gates(pass at boundaries)')
  assert.equal(pass.pass, true, 'a design exactly on every hard-gate boundary must pass')
  assert.deepEqual(pass.failures, [], 'passing design must report no failures')

  // 统计基线放在两次 gates 调用之前：随后真实执行 1 次通过 + 1 次失败，故差值必须是 2 / 1。
  const gateBefore = counters(assert, service)
  const gatePass = valueOf(assert, await call({ kind: 'gates', design: { ...GOOD_DESIGN, dockRmsd: 5.0, iptm: 0.5 } }), 'gates(counted pass)')
  assert.equal(gatePass.pass, true, 'the counted passing design must pass')
  const gateFail = valueOf(assert, await call({ kind: 'gates', design: { ...GOOD_DESIGN, iptm: 0.49, dockRmsd: 5.1 } }), 'gates(counted fail)')
  assert.equal(gateFail.pass, false, 'the counted failing design must fail')
  assert.equal(gateFail.failures.length, 2, 'the failing design must report both broken gates')
  assert.ok(gateFail.failures.some((f) => f.startsWith('iptm')), 'iPTM failure must be listed')
  assert.ok(gateFail.failures.some((f) => f.startsWith('dockRmsd')), 'dock RMSD failure must be listed')
  const gateAfter = counters(assert, service)
  assert.equal(gateAfter.gateEvaluations - gateBefore.gateEvaluations, 2,
    'each of the two real gates evaluations must be counted exactly once')
  assert.equal(gateAfter.gatePasses - gateBefore.gatePasses, 1,
    'exactly the one passing gates evaluation may be counted as a pass')

  // 7) score 与 MMR 多样性。
  const scored = valueOf(assert, await call({ kind: 'score', design: { compositeZ: 1.2, iptm: 0.8, ipsae: 0.6 } }), 'score')
  assert.ok(Math.abs(scored.score - 2.6) < 1e-9, 'composite score must be compositeZ + iptm + ipsae')
  const diverse = valueOf(assert, await call({
    kind: 'diversity',
    candidates: [
      { id: 'q', sequence: 'WWWWWWWWWW', score: 0.95 },
      { id: 'p', sequence: 'WWWWWWWWWW', score: 0.9 },
    ],
  }), 'diversity(duplicate)')
  assert.deepEqual(diverse.picked.map((c) => c.id), ['q'], 'MMR must keep the best of identical sequences')
  assert.ok(diverse.dropped.some((d) => d.id === 'p'), 'sequence similarity 1.0 > 0.7 must be dropped')
  const edge = valueOf(assert, await call({
    kind: 'diversity',
    candidates: [
      { id: 'a', sequence: 'AAAAAAAAAA', score: 0.9 },
      { id: 'b', sequence: 'AAAAAAABBB', score: 0.9 },
    ],
  }), 'diversity(0.7 edge)')
  assert.deepEqual(edge.picked.map((c) => c.id).sort(), ['a', 'b'], 'similarity exactly 0.7 must be kept')

  // 8) calibration：四类裁决、预算不足、aim 缩减、iPTM 目标抬升。
  assert.equal(valueOf(assert, await call({ kind: 'calibration', hits: 0, pessimisticGpuHours: 10, budgetGpuHours: 120 }), 'calibration STOP').verdict, 'STOP')
  assert.equal(valueOf(assert, await call({ kind: 'calibration', hits: 4, pessimisticGpuHours: 40, budgetGpuHours: 120 }), 'calibration ITERATE (few hits)').verdict, 'ITERATE')
  const scale = valueOf(assert, await call({ kind: 'calibration', hits: 10, pessimisticGpuHours: 100, budgetGpuHours: 120 }), 'calibration SCALE_UP')
  assert.equal(scale.verdict, 'SCALE_UP')
  assert.equal(scale.aim, 50, 'SCALE_UP keeps the full production aim')
  const partial = valueOf(assert, await call({ kind: 'calibration', hits: 10, pessimisticGpuHours: 150, budgetGpuHours: 120 }), 'calibration SCALE_UP_PARTIAL')
  assert.equal(partial.verdict, 'SCALE_UP_PARTIAL')
  assert.equal(partial.aim, 8, 'partial aim must be floor(budget / pessimistic hours per hit) = 8')
  assert.equal(valueOf(assert, await call({ kind: 'calibration', hits: 5, pessimisticGpuHours: 180, budgetGpuHours: 120 }), 'calibration ITERATE (budget)').verdict, 'ITERATE')
  const raised = valueOf(assert, await call({
    kind: 'calibration', hits: 10, pessimisticGpuHours: 100, budgetGpuHours: 120, iptmTarget: 0.7, iptmHitRate: 0.9,
  }), 'calibration raised iPTM')
  assert.equal(raised.iptmTarget, 0.85, 'a >0.5 iPTM hit rate must raise the target to 0.85')

  // 9) 交叉验证：逐模型门限一致性与缺失模型。
  const xval = valueOf(assert, await call({
    kind: 'cross_validation',
    models: ['boltz2', 'protenix'],
    designs: [
      { id: 'd1', byModel: { boltz2: { ...GOOD_DESIGN }, protenix: { ...GOOD_DESIGN, dockRmsd: 4.0 } } },
      { id: 'd2', byModel: { boltz2: { ...GOOD_DESIGN } } },
      { id: 'd3', byModel: { boltz2: { ...GOOD_DESIGN, iptm: 0.4 }, protenix: { ...GOOD_DESIGN } } },
    ],
  }), 'cross_validation')
  assert.equal(xval.total, 3)
  assert.equal(xval.consistent, 1, 'only d1 passes all gates in every folding model')
  assert.equal(xval.perDesign[1].allPass, false, 'a missing model metric must fail consistency')
  assert.ok(xval.perDesign[1].results.protenix.failures.includes('missing metrics'))

  // 10) 未知机制：宿主必须物化为 isError，而不是崩溃或假成功。
  const unknown = await call({ kind: 'not_a_mechanism' })
  assert.equal(unknown.isError, true, 'an unknown evaluation kind must fail as an isError tool result')
  assert.match(JSON.stringify(unknown.content), /unknown kind|not_a_mechanism|supported kinds/i,
    'the unknown-kind failure must explain the supported mechanisms')

  // 11) 汇总上下文活体反映上述失败/统计。
  const summary = await summaryText(ctx, assert)
  assert.match(summary.text.trim(), /^\[lptEval\]/)
  assert.match(summary.text, /gate pass rate\s*:\s*\d+\/\d+/)
  assert.ok(numbers(summary.text, 'validation failures') >= 1, 'summary must expose the rejected fingerprint')
  const finalSnap = counters(assert, service)
  assert.ok(finalSnap.gateEvaluations >= 2, 'the two gates calls must be reflected in telemetry')
  assert.equal(numbers(summary.text, 'tool calls'), finalSnap.toolCalls)
  assert.equal(numbers(summary.text, 'validation failures'), finalSnap.validationFailures)
}

/* ------------------------------------------------------------------ */
/* 真实 Agent 集成：固定模型响应驱动完整 DSH 回合，不调用外部模型。      */
/* ------------------------------------------------------------------ */

const definitionCheck = (ctx, assert, agent) => {
  const definitions = ctx.tools.definitions(agent)
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) must expose the real Agent tool view')
  const tool = definitions.find((d) => d && d.name === TOOL)
  assert.ok(tool, 'the Agent-scoped tool view must contain ' + TOOL)
  const required = tool.parameters && tool.parameters.required
  assert.ok(Array.isArray(required) && required.includes('kind'),
    TOOL + ' must require kind; deterministic tool calls use the live contract, not a guessed one')
  assert.equal(tool.parameters.additionalProperties, true,
    TOOL + ' accepts flat per-kind arguments (additionalProperties must stay true)')
  return tool
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(entryId && typeof entryId === 'string', 'integrationCheck needs the real Entry id')
  assert.equal(role, 'evaluationFeedback', 'this Entry is the evaluationFeedback mechanism')
  assert.equal(typeof runTask, 'function', 'the integration harness must provide runTask')

  const service = ctx.reflect.get('lptEvalService')
  assert.ok(service && typeof service.snapshot === 'function' && typeof service.summary === 'function',
    'lptEvalService must be live in the fresh integration Profile')
  const base = service.snapshot()

  // 任务 A：同一回合内按真实契约连续调用工具，结果必须回到下一跳模型输入；
  // 同 session 连续同签名调用必须计入重复但成功不得计入失败。
  const taskA = await runTask({
    prompt: '用 lpt_evaluate 对同一设计指标重复评分三次并汇总，然后给出结论。',
    responses: [
      { tool: TOOL, arguments: { kind: 'score', design: { compositeZ: 1.2, iptm: 0.8, ipsae: 0.6 } } },
      { tool: TOOL, arguments: { kind: 'score', design: { compositeZ: 1.2, iptm: 0.8, ipsae: 0.6 } } },
      { tool: TOOL, arguments: { kind: 'score', design: { compositeZ: 1.2, iptm: 0.8, ipsae: 0.6 } } },
      'FINAL: 三次评分均为 2.6，无需新工具。',
    ],
    after(agent, { requests, events }) {
      definitionCheck(ctx, assert, agent)
      assert.ok(Array.isArray(requests) && Array.isArray(events), 'runTask must return real requests and events')
      assert.ok(requests.length >= 2 && requests.length <= 4,
        'task A must drive multiple model steps within the declared responses, observed ' + requests.length)

      const calls = events.filter((e) => e && e.type === 'tool/call' && e.data?.name === TOOL)
      assert.equal(calls.length, 3, 'every declared lpt_evaluate call must be dispatched through the real host')
      const results = events.filter((e) => e && e.type === 'tool/result')
      assert.equal(results.filter((e) => e.data?.message?.isError !== true).length, 3,
        'three successful tool calls must be committed as successful results')
      assert.equal(results.filter((e) => e.data?.message?.isError === true).length, 0,
        'successful evaluations must not be reported as failures')

      // 首个请求只应注入一次活体汇总；后续请求中的历史快照属于宿主正常上下文，
      // 不能把跨请求/历史重复误判为插件重复注入。
      const firstLines = summaryLines(requests[0])
      assert.equal(firstLines.length, 1, 'the first model request must contain exactly one lptEval summary snapshot')
      assert.match(firstLines[0], /tool calls\s*:\s*0/, 'the first request must report zero tool calls before the turn')
      assert.ok(requests[0].tools?.some((t) => t.name === TOOL),
        'the real model request must advertise the ' + TOOL + ' schema')

      const last = requests[requests.length - 1]
      const lastLines = summaryLines(last)
      assert.ok(lastLines.length >= 1, 'later model requests must keep the live evaluation summary')
      assert.equal(numbers(lastLines[lastLines.length - 1], 'tool calls'), 3,
        'the newest summary snapshot must report the three real tool calls')
      assert.match(toolText(last), /2\.6/, 'the deterministic score result must be fed back to the next model step')

      const snap = service.snapshot()
      assert.ok(snap.toolCalls - base.toolCalls >= 3, 'real tool/call events must increment toolCalls')
      assert.equal(snap.repeatedCalls - base.repeatedCalls, 2,
        'three identical consecutive calls are exactly two repeated calls')
      assert.equal(snap.toolFailures - base.toolFailures, 0, 'successful tool results must not be counted as failures')
    },
  })
  assert.ok(taskA.requests.length >= 2, 'task A must complete a real multi-step turn')

  // 任务 B：calibration 裁决必须实际进入下一跳模型可见正文。
  const beforeB = service.snapshot()
  const taskB = await runTask({
    prompt: '以 hits=10、pessimisticGpuHours=150、budgetGpuHours=120 校准，并报告裁决与目标数。',
    responses: [
      { tool: TOOL, arguments: { kind: 'calibration', hits: 10, pessimisticGpuHours: 150, budgetGpuHours: 120 } },
      'FINAL: SCALE_UP_PARTIAL aim 8',
    ],
    after(agent, { requests }) {
      definitionCheck(ctx, assert, agent)
      assert.equal(requests.length, 2, 'task B must reach the second model step exactly once')
      const last = toolText(requests[requests.length - 1])
      assert.match(last, /SCALE_UP_PARTIAL/, 'task B: the calibration verdict must reach the next model step')
      assert.match(last, /"aim"\s*:\s*8/, 'task B: the partial production aim 8 must reach the next model step')
      const lines = summaryLines(requests[requests.length - 1])
      assert.ok(lines.length >= 1, 'task B must keep the live summary in context')
    },
  })
  assert.ok(taskB.requests.length === 2, 'task B must produce a complete two-step turn')
  assert.equal(service.snapshot().toolCalls - beforeB.toolCalls, 1, 'task B must add exactly one tool call')

  // 任务 C：失败调用必须由宿主物化为 isError，错误正文进入下一跳，并计入失败遥测。
  const beforeC = service.snapshot()
  const taskC = await runTask({
    prompt: '尝试一个不受支持的评估类型，说明工具返回了什么。',
    responses: [
      { tool: TOOL, arguments: { kind: 'not_a_mechanism' } },
      'FINAL: the evaluation tool rejected the unknown kind',
    ],
    after(agent, { requests, events }) {
      definitionCheck(ctx, assert, agent)
      const failure = events.find((e) => e && e.type === 'tool/result' && e.data?.message?.isError === true)
      assert.ok(failure, 'task C: the failing tool call must be committed as an isError tool result')
      assert.equal(events.filter((e) => e && e.type === 'tool/result' && e.data?.message?.isError === true).length, 1,
        'task C must produce exactly one failed tool result')
      const last = toolText(requests[requests.length - 1])
      assert.match(last, /unknown kind|not_a_mechanism|supported kinds/i,
        'task C: the failure reason must reach the next model step')
    },
  })
  assert.ok(taskC.requests.length === 2, 'task C must complete the post-error model step')
  assert.equal(service.snapshot().toolFailures - beforeC.toolFailures, 1,
    'one real failing tool result must increment toolFailures exactly once')

  // 任务 D：结构化指纹纠错必须回到模型，验证论文的 validation-correction 反馈回路。
  const beforeD = service.snapshot()
  const taskD = await runTask({
    prompt: '提交一个字段不完整的文献 fingerprint，读取纠错提示后再给出结论。',
    responses: [
      { tool: TOOL, arguments: { kind: 'fingerprint', fingerprint: { key_findings: [], context_hook: '' } } },
      'FINAL: correction received; evidence and protein_pairs are missing.',
    ],
    after(agent, { requests }) {
      definitionCheck(ctx, assert, agent)
      const last = toolText(requests[requests.length - 1])
      assert.match(last, /correction/i, 'task D: the validation-correction prompt must reach the next model step')
      assert.match(last, /evidence/, 'task D: the correction must name the missing evidence field')
      assert.match(last, /key_findings/, 'task D: the correction must name the invalid key_findings field')
    },
  })
  assert.ok(taskD.requests.length === 2, 'task D must complete the corrected model step')
  assert.equal(service.snapshot().validationFailures - beforeD.validationFailures, 1,
    'one rejected fingerprint in a real turn must add exactly one validation failure')

  // 汇总上下文必须仍然活体、无重复注入，并与最终遥测一致。
  const assembled = await ctx.systemPrompt.assemble({})
  const entry = (assembled.contexts ?? []).find((c) => c.name === CONTEXT)
  assert.ok(entry, 'the lptEvalSummary context must still be assembled after real turns')
  const text = String(entry.text)
  assert.match(text.trim(), /^\[lptEval\]/, 'the live summary must keep the [lptEval] prefix')
  assert.match(text, /gate pass rate\s*:\s*\d+\/\d+/)
  const finalSnap = service.snapshot()
  assert.equal(numbers(text, 'tool calls'), finalSnap.toolCalls, 'assembled summary must report the live tool-call count')
  assert.equal(numbers(text, 'tool failures'), finalSnap.toolFailures, 'assembled summary must report the live failure count')
  assert.equal(numbers(text, 'repeated calls'), finalSnap.repeatedCalls, 'assembled summary must report the live repeat count')
  assert.equal(numbers(text, 'validation failures'), finalSnap.validationFailures,
    'assembled summary must report the live validation-failure count')
  assert.ok(finalSnap.toolCalls - base.toolCalls >= 6, 'six model-driven evaluation calls must be telemetry-counted')
}