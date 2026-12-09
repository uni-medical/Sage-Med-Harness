// 独立验收：evaluationFeedback 机制的宿主行为检查。
// 论文依据：MedicalHarness（arXiv:2610.05778v1）
//  - §3.2 + 附录 E：在 model×harness×seed 平衡格上把总变差分解为 model / harness /
//    interaction / run 四份，SS 占比与 HV、MV 的定义，Prop 3.1 的方向性（HV>MV 当且仅当 SSH>SSM）；
//  - §6.3 + Table 11：每个 model×environment 内报告“所有 harness 都作答的匹配 task–seed 对”
//    的答案率与共享分数；匹配对以模型（以及环境、任务、seed）为界，不是跨模型合并的单元；
//  - §6.1/§6.3：过程诊断（selection F1、reference recall、process-check 通过率、judge 三维）
//    与真实执行统计（turn、tool call、rejected、elapsed）。
// 本文件不复用插件自测，不伪造 ctx：所有断言都经由真实 Profile 的 ctx 服务或真实 session 事件。
//
// 本轮修正：旧独立检查在 integration 里对 2 model × 2 harness × 1 seed 的全作答数据期望
// sharedPairCount=1，实际实现返回 2。论文 Table 11 的 n 是“每个模型内”的匹配对数，旧期望既
// 违反论文，也与同一文件 runtimeCheck 的（2 model × 2 seed → 4 对）以及它自己的共享分数期望
// 0.7/0.3 自相矛盾（跨模型合并会只用后一个模型的分数给出 0.4）。此处改为独立重算 2 对。

const SERVICE = 'mhEvalFeedbackEvaluation'
const EPS = 1e-9

function close(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label} must be a number, got ${typeof actual}`)
  assert.ok(Math.abs(actual - expected) <= EPS, `${label}: expected ${expected}, got ${actual}`)
}

function sortedKeys(object) {
  return Object.keys(object).sort()
}

/** 只读取消息 content 中的文本块，不递归收集整棵对象的字符串。 */
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages
    .filter((message) => message && (message.role === 'user' || message.role === 'system'))
    .map((message) => messageText(message.content))
    .join('\n')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'this check targets the evaluationFeedback role')
  assert.equal(typeof entryId, 'string', 'entryId must identify the entry under review')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', `the installed plugin must provide ${SERVICE}`)
  for (const method of ['recordEpisode', 'observeSessionEvent', 'getSessionStats', 'listEpisodes', 'report', 'clear', 'onUpdate']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} must be callable`)
  }
  assert.deepEqual(svc.report(), {}, 'a service without episodes must expose an empty report')

  // 1. 真实会话事件驱动观测：不 mock ctx.emit，直接 append 到宿主 session。
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.equal(typeof session.id, 'string', 'the host must create a real session')
  assert.equal(svc.getSessionStats(session.id), null, 'an unobserved session must have no statistics')
  session.append('turn/start', { turn: 0 })
  session.append('tool/call', { turn: 0, step: 0, callId: 'mh-check-call-1', name: 'todo_write', arguments: '{"todos":[]}' })
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  const stats = svc.getSessionStats(session.id)
  assert.ok(stats, 'the real session/event listener must observe the appended turn')
  assert.equal(stats.turns, 1, 'one turn/start must count exactly one turn')
  assert.equal(stats.toolCalls, 1, 'one tool/call must count exactly one tool call')
  assert.equal(stats.rejected, 0, 'no rejected call was emitted')
  assert.equal(typeof stats.elapsedMs, 'number', 'turn/end must close the elapsed-time window')
  assert.ok(stats.elapsedMs >= 0, 'elapsedMs cannot be negative')

  let notified = 0
  const off = svc.onUpdate(() => { notified += 1 })
  assert.throws(
    () => svc.recordEpisode({ environment: 'MedTool', model: 'm1', harness: 'h1', seed: 's1', task: 't1', score: 1.5 }),
    /score/,
    'an out-of-range episode score must be rejected instead of stored'
  )
  assert.throws(
    () => svc.recordEpisode({ environment: 'MedTool', harness: 'h1', seed: 's1', task: 't1', score: 0.5 }),
    /episode\.model/,
    'an episode without a model must be rejected'
  )
  assert.equal(svc.listEpisodes().length, 0, 'rejected episodes must not be stored')

  // 2. MedTool：2 model × 3 harness × 2 seed 平衡设计。期望值独立手算：
  //    模型效应 ±0.2、harness 效应 +0.1/0/-0.1、交互 +0.03/-0.01/-0.02/-0.03/+0.01/+0.02、seed 效应 ±0.02。
  //    SS_model=0.48、SS_harness=0.08、SS_interaction=0.0056、SS_run=0.0048、SS_total=0.5704，
  //    HV=(0.08+0.0056)/12，MV=(0.48+0.0056)/12，HV/MV=107/607。
  const modelEffect = { m1: 0.2, m2: -0.2 }
  const harnessEffect = { h1: 0.1, h2: 0, h3: -0.1 }
  const interaction = { m1: { h1: 0.03, h2: -0.01, h3: -0.02 }, m2: { h1: -0.03, h2: 0.01, h3: 0.02 } }
  const seedEffect = { s1: 0.02, s2: -0.02 }
  for (const model of ['m1', 'm2']) {
    for (const harness of ['h1', 'h2', 'h3']) {
      for (const seed of ['s1', 's2']) {
        const score = 0.4 + modelEffect[model] + harnessEffect[harness] + interaction[model][harness] + seedEffect[seed]
        svc.recordEpisode({ environment: 'MedTool', model, harness, seed, task: 'mt-1', answered: true, score })
      }
    }
  }
  assert.equal(svc.listEpisodes().length, 12, 'recording must retain every accepted episode')
  assert.equal(notified, 12, 'onUpdate must inform listeners once per accepted episode')
  off()

  const tool = svc.report().MedTool
  assert.ok(tool, 'MedTool episodes must produce a MedTool report')
  assert.equal(tool.decomposition.error, undefined, 'the balanced design must decompose without error')
  close(assert, tool.decomposition.grandMean, 0.4, 'MedTool grand mean')
  close(assert, tool.decomposition.ss.model, 0.48, 'MedTool SS_model')
  close(assert, tool.decomposition.ss.harness, 0.08, 'MedTool SS_harness')
  close(assert, tool.decomposition.ss.interaction, 0.0056, 'MedTool SS_interaction')
  close(assert, tool.decomposition.ss.run, 0.0048, 'MedTool SS_run')
  close(assert, tool.decomposition.ss.total, 0.5704, 'MedTool SS_total')
  close(assert, tool.decomposition.shares.model, 600 / 713, 'MedTool model share')
  close(assert, tool.decomposition.shares.harness, 100 / 713, 'MedTool harness share')
  close(assert, tool.decomposition.shares.interaction, 7 / 713, 'MedTool interaction share')
  close(assert, tool.decomposition.shares.run, 6 / 713, 'MedTool run share')
  close(assert, tool.decomposition.hv, 0.0856 / 12, 'MedTool HV')
  close(assert, tool.decomposition.mv, 0.4856 / 12, 'MedTool MV')
  close(assert, tool.decomposition.hvOverMv, 107 / 607, 'MedTool HV/MV')
  assert.ok(tool.decomposition.hv < tool.decomposition.mv, 'Prop 3.1: SS_harness < SS_model must give HV < MV')
  assert.deepEqual(tool.decomposition.counts, { models: 2, harnesses: 3, seeds: 2, cells: 12 })
  for (const harness of ['h1', 'h2', 'h3']) {
    close(assert, tool.answer.answerRate[harness], 1, `MedTool answer rate ${harness}`)
  }
  // 匹配对必须按 model 限定：论文 Table 11 的 n 是同一模型内所有 harness 都作答的 task–seed 对。
  // 2 model × 2 seed = 4 对；每对给出 3 个 harness 分数。
  assert.equal(tool.answer.sharedPairCount, 4, 'matched task–seed pairs must be scoped per model: 2 models × 2 seeds')
  close(assert, tool.answer.sharedScore.h1, 0.5, 'MedTool shared score h1')
  close(assert, tool.answer.sharedScore.h2, 0.4, 'MedTool shared score h2')
  close(assert, tool.answer.sharedScore.h3, 0.3, 'MedTool shared score h3')

  // 3. MedPlanning：单模型，检验答案率、共享分数排除未作答 episode、过程诊断与 MV=0 边界。
  const planning = [
    { harness: 'h1', task: 'pt-1', answered: true, score: 0.5, selectionF1: 0.4, referenceRecall: 0.2, processCheckRate: 0.5, judge: { toolUse: 0.6, grounding: 0.8, recovery: 1.0 } },
    { harness: 'h1', task: 'pt-2', answered: true, score: 1.0, selectionF1: 0.6, referenceRecall: 0.4, processCheckRate: 0.5, judge: { toolUse: 0.6, grounding: 0.8, recovery: 1.0 } },
    { harness: 'h2', task: 'pt-1', answered: true, score: 0.0, selectionF1: 0.2, referenceRecall: 0.6, processCheckRate: 0.0, judge: { toolUse: 0.0, grounding: 0.5, recovery: 1.0 } },
    { harness: 'h2', task: 'pt-2', answered: false, score: 0.0, selectionF1: 0.8, referenceRecall: 0.6, processCheckRate: 1.0, judge: { toolUse: 0.0, grounding: 0.5, recovery: 1.0 } },
  ]
  for (const item of planning) {
    const { harness, task, answered, score, ...process } = item
    svc.recordEpisode({
      environment: 'MedPlanning', model: 'm1', harness, seed: 'p1', task, answered, score, process,
    })
  }
  const plan = svc.report().MedPlanning
  close(assert, plan.answer.answerRate.h1, 1, 'MedPlanning answer rate h1')
  close(assert, plan.answer.answerRate.h2, 0.5, 'MedPlanning answer rate h2 must count the unanswered episode')
  assert.equal(plan.answer.sharedPairCount, 1, 'only pt-1 is answered by every harness')
  close(assert, plan.answer.sharedScore.h1, 0.5, 'MedPlanning shared score h1')
  close(assert, plan.answer.sharedScore.h2, 0, 'MedPlanning shared score h2 (answered with score 0)')
  close(assert, plan.process.h1.selectionF1, 0.5, 'MedPlanning process selectionF1 h1')
  close(assert, plan.process.h2.selectionF1, 0.5, 'MedPlanning process selectionF1 h2')
  close(assert, plan.process.h1.referenceRecall, 0.3, 'MedPlanning process referenceRecall h1')
  close(assert, plan.process.h2.processCheckRate, 0.5, 'MedPlanning process pass rate h2')
  close(assert, plan.process.h1.judgeMean, 0.8, 'MedPlanning judge mean h1')
  close(assert, plan.process.h2.judgeMean, 0.5, 'MedPlanning judge mean h2')
  assert.equal(plan.process.h1.n.selectionF1, 2, 'process sample size must count records, not harnesses')
  close(assert, plan.decomposition.ss.harness, 0.28125, 'MedPlanning SS_harness')
  close(assert, plan.decomposition.ss.run, 0.125, 'MedPlanning SS_run')
  assert.equal(plan.decomposition.hvOverMv, null, 'HV/MV must be null when MV is 0, never Infinity or NaN')

  // 4. MedMemory：harness 效应远大于模型效应（±0.02 对 +0.12/-0.04/-0.08），HV 方向反转。
  //    SS_model=0.0048、SS_harness=0.0896、SS_interaction=0、SS_run=0、SS_total=0.0944，HV/MV=56/3。
  const memModelEffect = { m1: 0.02, m2: -0.02 }
  const memHarnessEffect = { h1: 0.12, h2: -0.04, h3: -0.08 }
  for (const model of ['m1', 'm2']) {
    for (const harness of ['h1', 'h2', 'h3']) {
      for (const seed of ['s1', 's2']) {
        const score = 0.5 + memModelEffect[model] + memHarnessEffect[harness]
        svc.recordEpisode({ environment: 'MedMemory', model, harness, seed, task: 'mt-mem', answered: true, score })
      }
    }
  }
  const memory = svc.report().MedMemory
  close(assert, memory.decomposition.ss.model, 0.0048, 'MedMemory SS_model')
  close(assert, memory.decomposition.ss.harness, 0.0896, 'MedMemory SS_harness')
  close(assert, memory.decomposition.ss.interaction, 0, 'MedMemory SS_interaction')
  close(assert, memory.decomposition.ss.run, 0, 'MedMemory SS_run')
  close(assert, memory.decomposition.shares.harness, 56 / 59, 'MedMemory harness share')
  close(assert, memory.decomposition.hv, 0.0896 / 12, 'MedMemory HV')
  close(assert, memory.decomposition.mv, 0.0048 / 12, 'MedMemory MV')
  close(assert, memory.decomposition.hvOverMv, 56 / 3, 'MedMemory HV/MV')
  assert.ok(memory.decomposition.hv > memory.decomposition.mv, 'Prop 3.1: SS_harness > SS_model must give HV > MV')
  assert.deepEqual(sortedKeys(svc.report()), ['MedMemory', 'MedPlanning', 'MedTool'], 'reports must group by environment')

  // 5. 设计不平衡必须暴露为显式错误，而不是静默给出分解数字。
  svc.recordEpisode({ environment: 'MedMemory', model: 'm1', harness: 'h1', seed: 's3', task: 'mt-mem', answered: true, score: 0.64 })
  const broken = svc.report().MedMemory
  assert.match(broken.decomposition.error, /balanced/, 'an unbalanced design must report an explicit error')
  assert.ok(broken.answer && typeof broken.answer.answerRate.h1 === 'number', 'answer metrics remain available when only decomposition is unbalanced')
  assert.equal(svc.listEpisodes().length, 29, 'all accepted episodes must be retained')

  // 6. MedWeb 反例：配对单元把 model 当作边界，且未作答的 episode 只进答案率、不进共享分数。
  //    m1 两个 task 都被 h1/h2 作答；m2 只有 wt-2 被两个 harness 作答。
  //    → 匹配对 = m1×2 + m2×1 = 3；h1 共享分数 = mean(0.8, 0.4, 0.0) = 0.4；
  //      h2 = mean(0.2, 0.6, 1.0) = 0.6；答案率 h1 = 4/4 = 1，h2 = 3/4 = 0.75。
  const web = [
    ['m1', 'h1', 'wt-1', true, 0.8], ['m1', 'h2', 'wt-1', true, 0.2],
    ['m1', 'h1', 'wt-2', true, 0.4], ['m1', 'h2', 'wt-2', true, 0.6],
    ['m2', 'h1', 'wt-1', true, 1.0], ['m2', 'h2', 'wt-1', false, 0.0],
    ['m2', 'h1', 'wt-2', true, 0.0], ['m2', 'h2', 'wt-2', true, 1.0],
  ]
  for (const [model, harness, task, answered, score] of web) {
    svc.recordEpisode({ environment: 'MedWeb', model, harness, seed: 'w1', task, answered, score })
  }
  const webReport = svc.report().MedWeb
  assert.equal(webReport.answer.sharedPairCount, 3, 'matched pairs are per model and skip pairs with an unanswered harness')
  close(assert, webReport.answer.sharedScore.h1, 0.4, 'MedWeb shared h1 averages only the three complete model-scoped pairs')
  close(assert, webReport.answer.sharedScore.h2, 0.6, 'MedWeb shared h2 keeps the answered one')
  close(assert, webReport.answer.answerRate.h1, 1, 'MedWeb answer rate h1')
  close(assert, webReport.answer.answerRate.h2, 0.75, 'MedWeb answer rate h2 counts the unanswered episode')
  // 单元格均值：m1h1=0.6, m1h2=0.4, m2h1=0.5, m2h2=0.5 → SS_model=0, SS_harness=0.01,
  // SS_interaction=0.01, SS_run（原始运行汇总）=1.16, SS_total=1.18。
  close(assert, webReport.decomposition.ss.model, 0, 'MedWeb SS_model')
  close(assert, webReport.decomposition.ss.harness, 0.01, 'MedWeb SS_harness')
  close(assert, webReport.decomposition.ss.interaction, 0.01, 'MedWeb SS_interaction')
  close(assert, webReport.decomposition.ss.run, 1.16, 'MedWeb SS_run pools raw runs inside each condition')
  close(assert, webReport.decomposition.ss.total, 1.18, 'MedWeb SS_total')
  close(assert, webReport.decomposition.hvOverMv, 2, 'MedWeb HV/MV')

  // 7. clear 重置反馈状态与观测状态，便于下一轮评估。
  svc.clear()
  assert.deepEqual(svc.report(), {}, 'clear must remove recorded episodes')
  assert.equal(svc.getSessionStats(session.id), null, 'clear must remove observed session statistics')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'this check targets the evaluationFeedback role')
  assert.equal(typeof entryId, 'string', 'entryId must identify the entry under review')
  assert.equal(typeof runTask, 'function', 'integrationCheck must run a real Agent task through runTask')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc.recordEpisode === 'function', `the installed plugin must provide ${SERVICE}`)
  assert.deepEqual(svc.report(), {}, 'a fresh profile must start without feedback data')

  // 2 model × 2 harness × 1 seed 平衡设计（论文 §3.2：four-cell 格；SS_total=0.52，
  // SS_model=0.36、SS_harness=0.16、SS_interaction=0、SS_run=0，HV=0.04、MV=0.09）。
  // 匹配对单元 = (model, task, seed)：2 model × 1 task × 1 seed = 2 对全作答。
  const cells = [['m1', 'h1', 1.0], ['m1', 'h2', 0.6], ['m2', 'h1', 0.4], ['m2', 'h2', 0.0]]
  const expectedPairs = [...new Set(cells.map(([model]) => model))]
    .map((model) => cells.filter(([m]) => m === model))
  assert.equal(expectedPairs.length, 2, 'the fixture is balanced over two models')
  for (const row of expectedPairs) {
    assert.equal(row.length, 2, `every model must supply one row per harness`)
  }
  const expectedShared = {}
  for (const harness of ['h1', 'h2']) {
    const scores = cells.filter(([, h]) => h === harness).map(([, , score]) => score)
    expectedShared[harness] = scores.reduce((a, b) => a + b, 0) / scores.length
  }
  assert.equal(expectedShared.h1, 0.7, 'independent recomputation of the h1 shared score')
  assert.equal(expectedShared.h2, 0.3, 'independent recomputation of the h2 shared score')

  const recorded = []
  const result = await runTask({
    prompt: '请先登记一条待办，然后说明：本轮观测已写入评测反馈服务。',
    responses: [
      { tool: 'todo_write', arguments: { todos: [{ content: '登记评测反馈观测', status: 'in_progress' }] } },
      '已完成：待办已登记，观测已写入评测反馈服务。',
    ],
    before(agent) {
      assert.equal(typeof agent.id, 'string', 'runTask must expose a real agent session id')
      assert.equal(svc.getSessionStats(agent.id), null, 'the new agent session must start unobserved')

      // 确定性模型声明了 todo_write：核对它在真实 agent 视图中的参数契约。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) must expose the real tool view')
      const todo = definitions.find((definition) => definition && definition.name === 'todo_write')
      assert.ok(todo, 'todo_write must be visible to the real agent')
      assert.equal(typeof todo.description, 'string', 'the visible tool must carry a description')
      assert.ok(todo.parameters && typeof todo.parameters === 'object', 'the visible tool must carry a JSON schema')
      const required = Array.isArray(todo.parameters.required) ? todo.parameters.required : []
      assert.ok(required.includes('todos'), 'todo_write must require its todos argument according to the real host contract')

      for (const [model, harness, score] of cells) {
        recorded.push(svc.recordEpisode({ environment: 'MedTool', model, harness, seed: 'it-s1', task: 'it-1', answered: true, score }))
      }
      assert.equal(svc.listEpisodes().length, 4, 'the real service must retain the recorded episodes')
      close(assert, svc.report().MedTool.decomposition.grandMean, 0.5, 'integration fixture grand mean')
      assert.equal(
        svc.report().MedTool.answer.sharedPairCount,
        expectedPairs.length,
        'matched pairs must keep the model dimension: 2 models → 2 pairs (the old check wrongly expected 1)'
      )
    },
    after(agent, { requests, events }) {
      const starts = events.filter((event) => event.type === 'turn/start')
      const ends = events.filter((event) => event.type === 'turn/end')
      const calls = events.filter((event) => event.type === 'tool/call')
      const results = events.filter((event) => event.type === 'tool/result')
      assert.ok(starts.length >= 1, 'a real Agent turn must emit turn/start')
      assert.equal(starts.length, ends.length, 'every observed turn must also end')
      assert.equal(calls.length, 1, 'the deterministic model declared exactly one tool call')
      assert.equal(calls[0].data.name, 'todo_write', 'the tool call must reach the real host tool')
      assert.equal(results.length, 1, 'the real tool call must produce exactly one tool result')
      assert.notEqual(results[0].data.message.isError, true, 'the tool result must not be an error')
      assert.ok(requests.length >= 2, 'the tool result must be fed back in a second model request')
      assert.ok(requests[1].messages.some((message) => message.role === 'tool'), 'the second request must contain the tool result')
      assert.ok(
        requestText(requests[0]).includes('待办'),
        'the real prompt must reach the model in a text block of the first request'
      )
      assert.equal(
        (requestText(requests[0]).match(/请先登记一条待办/g) || []).length,
        1,
        'the user prompt must appear exactly once in the selected request body'
      )

      const sessionStats = svc.getSessionStats(agent.id)
      assert.ok(sessionStats, 'the plugin must observe the real agent session, not only direct service calls')
      assert.equal(sessionStats.turns, starts.length, 'observed turns must match the real session event count')
      assert.equal(sessionStats.toolCalls, calls.length, 'observed tool calls must match the real session event count')
      assert.equal(sessionStats.rejected, 0, 'no call of this turn was rejected')
      assert.equal(typeof sessionStats.elapsedMs, 'number', 'the real turn/end must close the elapsed window')

      const report = svc.report()
      assert.deepEqual(Object.keys(report), ['MedTool'], 'the integration report must group the recorded environment')
      close(assert, report.MedTool.decomposition.ss.total, 0.52, 'integration SS_total')
      close(assert, report.MedTool.decomposition.ss.model, 0.36, 'integration SS_model')
      close(assert, report.MedTool.decomposition.ss.harness, 0.16, 'integration SS_harness')
      close(assert, report.MedTool.decomposition.ss.interaction, 0, 'integration SS_interaction')
      close(assert, report.MedTool.decomposition.ss.run, 0, 'integration SS_run')
      close(assert, report.MedTool.decomposition.shares.model, 0.36 / 0.52, 'integration model share')
      close(assert, report.MedTool.decomposition.shares.harness, 0.16 / 0.52, 'integration harness share')
      close(assert, report.MedTool.decomposition.hv, 0.04, 'integration HV')
      close(assert, report.MedTool.decomposition.mv, 0.09, 'integration MV')
      close(assert, report.MedTool.decomposition.hvOverMv, 4 / 9, 'integration HV/MV follows SSH < SSM')
      assert.equal(
        report.MedTool.answer.sharedPairCount,
        expectedPairs.length,
        'the two model-scoped task–seed pairs are answered by every harness'
      )
      close(assert, report.MedTool.answer.sharedScore.h1, expectedShared.h1, 'integration shared score h1')
      close(assert, report.MedTool.answer.sharedScore.h2, expectedShared.h2, 'integration shared score h2')
      close(assert, report.MedTool.answer.answerRate.h1, 1, 'integration answer rate h1')
      close(assert, report.MedTool.answer.answerRate.h2, 1, 'integration answer rate h2')
      assert.deepEqual(recorded, [1, 2, 3, 4], 'every recordEpisode call must return the running episode count')
    },
  })
  assert.ok(result.requests.length >= 2, 'the integration task must have completed at least one tool round trip')
}