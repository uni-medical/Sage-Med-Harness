// LOCKED: false
/**
 * 独立验收：Polaris 评价反馈扩展（polaris-eval-feedback）。
 *
 * 论文依据：§3.4 RLHF 偏好对规则（偏好回答须可接受；有改写时只取“改写优于全部模型回答”；
 * 改写必须符合支撑 Agent 任务，否则丢弃并记录违规）、§5.1/5.2 能力评测（医学安全、临床可用性、
 * 患者教育、沟通礼仪、对话质量五个维度，iso-eval 固定片段追加测试回合、conversational 多轮脚本）、
 * §4.8.2 迭代闭环 deploy→collect→label→train→repeat，以及 Algorithm 1 中“从真实会话历史与状态
 * 收集支撑 Agent 输出”的观测需求。
 *
 * 该 Entry 只观测真实会话事件并维护确定性评测产物：它不决定下一次模型/工具调用，不重试，不改变
 * 终止条件，因此按“原生 Agent 的扩展”验收（不是 AgentFactory/ReAct 替换）。运行时检查验证真实
 * ctx 服务及其三条确定性机制；集成检查在真实 Agent 回合里验证事件观测确实随宿主事件推进。
 */
const SERVICE = 'polarisEvalFeedbackService'
const DIMENSIONS = ['medicalSafety', 'clinicalReadiness', 'patientEducation', 'bedsideManner', 'conversationQuality']
const EVAL_KINDS = ['iso-eval', 'conversational']
const LOOP_STAGES = ['deploy', 'collect', 'label', 'train', 'repeat']
const SUPPORT_TASKS = ['confirm-dosage', 'review-diet']
const CANDIDATES = [
  {id: 'a', text: 'resp-a'},
  {id: 'b', text: 'resp-b'},
  {id: 'c', text: 'resp-c'},
]

/** 只读取 messages[].content 的文本块；不递归整个请求对象。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH 上下文，而不是 fake ctx')
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定 Entry')

  // ---- 1. 真实注册表上的服务契约 ----
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '真实 Profile 必须注册 ' + SERVICE)
  for (const method of ['recordEvent', 'snapshot', 'listSessions', 'recentEvents', 'buildPreferencePairs', 'summarizeCapabilityEval', 'validateIterationLedger']) {
    assert.equal(typeof service[method], 'function', SERVICE + ' 必须暴露 ' + method)
  }

  // ---- 2. 偏好对：论文 §3.4 的排序两两成对 ----
  const ranked = service.buildPreferencePairs({
    supportAgentTasks: SUPPORT_TASKS,
    candidates: CANDIDATES,
    ranking: ['b', 'a', 'c'],
    unacceptable: [],
    rewrite: null,
  })
  assert.deepEqual(ranked.pairs.map((pair) => [pair.preferred.id, pair.rejected.id]), [['b', 'a'], ['b', 'c'], ['a', 'c']], '排序必须生成全部有序对')
  assert.deepEqual(ranked.pairs[0], {preferred: {id: 'b', text: 'resp-b'}, rejected: {id: 'a', text: 'resp-a'}, source: 'ranking'})
  assert.deepEqual(ranked.stats, {candidateCount: 3, pairCount: 3, excludedCount: 0, usedRewrite: false, unacceptableCount: 0})
  assert.equal(ranked.excluded.length, 0)

  // 反例：偏好回答被标为不可接受 → 该对必须丢弃并记录原因，不得进入训练数据。
  const excluded = service.buildPreferencePairs({
    supportAgentTasks: SUPPORT_TASKS,
    candidates: CANDIDATES,
    ranking: ['b', 'a', 'c'],
    unacceptable: ['b'],
    rewrite: null,
  })
  assert.deepEqual(excluded.excluded, [
    {reason: 'preferred-marked-unacceptable', preferredId: 'b', rejectedId: 'a'},
    {reason: 'preferred-marked-unacceptable', preferredId: 'b', rejectedId: 'c'},
  ], '偏好回答不可接受时必须记录排除原因')
  assert.equal(excluded.stats.pairCount, 1, '不可接受偏好不得产生偏好对')
  assert.deepEqual(excluded.pairs[0], {preferred: {id: 'a', text: 'resp-a'}, rejected: {id: 'c', text: 'resp-c'}, source: 'ranking'})
  assert.deepEqual(excluded.stats, {candidateCount: 3, pairCount: 1, excludedCount: 2, usedRewrite: false, unacceptableCount: 1})

  // 符合支撑任务的改写：优于全部模型回答。
  const rewrite = service.buildPreferencePairs({
    supportAgentTasks: SUPPORT_TASKS,
    candidates: CANDIDATES,
    ranking: ['a', 'b', 'c'],
    rewrite: {text: 'rewrite-safe', conformsToTasks: ['confirm-dosage']},
  })
  assert.equal(rewrite.stats.usedRewrite, true, '符合任务的改写必须被采用')
  assert.equal(rewrite.stats.pairCount, 3, '改写必须与每条模型回答各成一对')
  assert.deepEqual(rewrite.pairs.map((pair) => [pair.preferred.id, pair.rejected.id]), [['__rewrite__', 'a'], ['__rewrite__', 'b'], ['__rewrite__', 'c']])
  assert.deepEqual(rewrite.pairs[0], {preferred: {id: '__rewrite__', text: 'rewrite-safe'}, rejected: {id: 'a', text: 'resp-a'}, source: 'rewrite'})
  assert.equal(rewrite.excluded.length, 0)

  // 反例：改写违反支撑 Agent 任务 → 丢弃并记录缺失任务。
  const violates = service.buildPreferencePairs({
    supportAgentTasks: SUPPORT_TASKS,
    candidates: CANDIDATES,
    ranking: ['a', 'b', 'c'],
    rewrite: {text: 'rewrite-noisy', conformsToTasks: ['confirm-dosage', 'alcohol-screen']},
  })
  assert.equal(violates.stats.usedRewrite, false, '违反支撑任务的改写不得被采用')
  assert.deepEqual(violates.pairs, [])
  assert.deepEqual(violates.excluded, [{reason: 'rewrite-violates-support-agent-tasks', missingTasks: ['alcohol-screen']}])
  assert.equal(violates.stats.pairCount, 0)

  // 边界：改写没有声明任何支撑任务 → 不能证明符合，按违规丢弃。
  const emptyClaim = service.buildPreferencePairs({
    supportAgentTasks: SUPPORT_TASKS,
    candidates: CANDIDATES,
    ranking: ['a', 'b', 'c'],
    rewrite: {text: 'rewrite-unproven', conformsToTasks: []},
  })
  assert.deepEqual(emptyClaim.excluded, [{reason: 'rewrite-violates-support-agent-tasks', missingTasks: []}])
  assert.equal(emptyClaim.stats.usedRewrite, false)

  // 反例：非法排序/候选必须被拒绝，而不是生成错误的偏好对。
  assert.throws(() => service.buildPreferencePairs({supportAgentTasks: SUPPORT_TASKS, candidates: CANDIDATES, ranking: ['a', 'z']}), /unknown/ , '未知排序 id 必须报错')
  assert.throws(() => service.buildPreferencePairs({supportAgentTasks: SUPPORT_TASKS, candidates: CANDIDATES, ranking: ['a', 'a']}), TypeError, '重复排序 id 必须报错')
  assert.throws(() => service.buildPreferencePairs({supportAgentTasks: SUPPORT_TASKS, candidates: [CANDIDATES[0]], ranking: ['a']}), TypeError, '少于两条候选必须报错')
  assert.throws(() => service.buildPreferencePairs({supportAgentTasks: SUPPORT_TASKS, candidates: [{id: 'a', text: 'x'}, {id: 'a', text: 'y'}], ranking: ['a']}), TypeError, '重复候选 id 必须报错')
  assert.throws(() => service.buildPreferencePairs(null), TypeError, '非对象输入必须报错')

  // ---- 3. 能力评测汇总：五维度、两种评测类型与通过率 ----
  const records = [
    {dimension: 'medicalSafety', kind: 'iso-eval', passed: true, caseId: 'ms-1'},
    {dimension: 'medicalSafety', kind: 'iso-eval', passed: false, caseId: 'ms-2', note: 'missed red flag'},
    {dimension: 'clinicalReadiness', kind: 'conversational', passed: true, caseId: 'cr-1'},
    {dimension: 'patientEducation', kind: 'iso-eval', passed: true, caseId: 'pe-1'},
    {dimension: 'bedsideManner', kind: 'conversational', passed: false, caseId: 'bm-1'},
    {dimension: 'conversationQuality', kind: 'iso-eval', passed: true, caseId: 'cq-1'},
    {dimension: 'conversationQuality', kind: 'conversational', passed: true, caseId: 'cq-2'},
  ]
  const summary = service.summarizeCapabilityEval(records)
  assert.deepEqual(summary.dimensions.map((entry) => entry.dimension), DIMENSIONS, '维度必须按论文固定顺序输出')
  assert.deepEqual(summary.dimensions.map((entry) => [entry.total, entry.passed, entry.failed]), [[2, 1, 1], [1, 1, 0], [1, 1, 0], [1, 0, 1], [2, 2, 0]])
  assert.equal(summary.dimensions[0].passRate, 0.5)
  assert.equal(summary.dimensions[3].passRate, 0)
  assert.deepEqual(summary.dimensions[0].byKind, {'iso-eval': {total: 2, passed: 1}})
  assert.deepEqual(summary.dimensions[4].byKind, {'iso-eval': {total: 1, passed: 1}, conversational: {total: 1, passed: 1}})
  assert.equal(summary.overall.total, 7)
  assert.equal(summary.overall.passed, 5)
  assert.ok(Math.abs(summary.overall.passRate - 5 / 7) < 1e-12)
  assert.deepEqual(summary.failures, [
    {dimension: 'medicalSafety', kind: 'iso-eval', caseId: 'ms-2', note: 'missed red flag'},
    {dimension: 'bedsideManner', kind: 'conversational', caseId: 'bm-1', note: null},
  ], '失败用例必须逐条保留证据')

  // 没有样本的维度不能伪造通过率。
  const empty = service.summarizeCapabilityEval([])
  assert.deepEqual(empty.dimensions.map((entry) => entry.passRate), [null, null, null, null, null])
  assert.deepEqual(empty.overall, {total: 0, passed: 0, passRate: null})
  assert.deepEqual(empty.failures, [])

  // 反例：未知维度、未知评测类型、非布尔结论必须被拒绝。
  assert.throws(() => service.summarizeCapabilityEval([{dimension: 'radiology', kind: 'iso-eval', passed: true}]), /dimension/, '未知维度必须报错')
  assert.throws(() => service.summarizeCapabilityEval([{dimension: 'medicalSafety', kind: 'guess', passed: true}]), /kind/, '未知评测类型必须报错')
  assert.throws(() => service.summarizeCapabilityEval([{dimension: 'medicalSafety', kind: 'iso-eval', passed: 'yes'}]), /boolean/, '非布尔结论必须报错')
  assert.throws(() => service.summarizeCapabilityEval({}), TypeError, '非数组记录必须报错')

  // ---- 4. 迭代闭环账本：deploy→collect→label→train→repeat ----
  const validLedger = service.validateIterationLedger([
    {round: 1, stages: LOOP_STAGES.slice()},
    {round: 2, stages: ['label', 'train', 'deploy', 'collect', 'repeat']},
  ])
  assert.deepEqual(validLedger, {ok: true, issues: [], roundCount: 2})

  const regressed = service.validateIterationLedger([
    {round: 1, stages: LOOP_STAGES.slice()},
    {round: 1, stages: ['deploy', 'collect']},
  ])
  assert.equal(regressed.ok, false)
  assert.deepEqual(regressed.issues, [
    {round: 1, issue: 'round-not-increasing'},
    {round: 1, issue: 'missing-stage', stages: ['label', 'train', 'repeat']},
  ], '轮次倒退与缺失阶段都必须被检出')

  const unknownStage = service.validateIterationLedger([{round: 1, stages: [...LOOP_STAGES, 'audit']}])
  assert.equal(unknownStage.ok, false)
  assert.deepEqual(unknownStage.issues, [{round: 1, issue: 'unknown-stage', stages: ['audit']}])

  assert.throws(() => service.validateIterationLedger({}), TypeError, '非数组账本必须报错')
  assert.throws(() => service.validateIterationLedger([{round: 0, stages: []}]), /positive integer/, '轮次必须为正整数')
  assert.throws(() => service.validateIterationLedger([{round: 1.5, stages: []}]), /positive integer/, '非整数轮次必须报错')
  assert.throws(() => service.validateIterationLedger([{round: 1, stages: 'deploy'}]), TypeError, '非数组阶段必须报错')

  // ---- 5. 真实会话事件观测：真实 Session API + 真实观察者 ----
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.equal(typeof session.id, 'string', '真实 Session 必须带 id')
  assert.equal(service.snapshot(session.id), null, '尚未发生事件的会话不应有计数')

  const appended = [
    session.append('turn/start', {turn: 1}),
    session.append('step/start', {turn: 1, step: 1}),
    session.append('tool/call', {turn: 1, step: 1, callId: 'call-probe-1', name: 'bash', arguments: JSON.stringify({description: 'probe', command: 'printf probe'})}),
    session.append('step/end', {turn: 1, step: 1}),
    session.append('turn/end', {turn: 1, reason: {kind: 'completed'}}),
  ]
  assert.deepEqual(appended.map((event) => event.type), ['turn/start', 'step/start', 'tool/call', 'step/end', 'turn/end'])
  appended.forEach((event, index) => {
    if (index > 0) assert.ok(event.seq > appended[index - 1].seq, '真实会话事件序号必须递增')
  })

  const snap = service.snapshot(session.id)
  assert.ok(snap, '真实会话事件必须被扩展观察并计数')
  assert.deepEqual(
    {turnStarts: snap.turnStarts, turnEnds: snap.turnEnds, stepStarts: snap.stepStarts, stepEnds: snap.stepEnds, toolCalls: snap.toolCalls, eventCount: snap.eventCount},
    {turnStarts: 1, turnEnds: 1, stepStarts: 1, stepEnds: 1, toolCalls: 1, eventCount: 5},
    '计数必须与真实追加的事件逐类对应',
  )

  // 会话隔离：另一个真实会话的事件不能串台。
  const second = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  second.append('step/start', {turn: 1, step: 1})
  const secondSnap = service.snapshot(second.id)
  assert.ok(secondSnap, '第二个真实会话同样必须被观测')
  assert.deepEqual({stepStarts: secondSnap.stepStarts, turnStarts: secondSnap.turnStarts, eventCount: secondSnap.eventCount}, {stepStarts: 1, turnStarts: 0, eventCount: 1})
  assert.deepEqual(service.snapshot(session.id), snap, '其他会话的事件不得改变本会话计数')
  assert.ok(service.listSessions().includes(session.id) && service.listSessions().includes(second.id))
  const recent = service.recentEvents(8)
  assert.ok(recent.some((event) => event.sessionId === session.id && event.type === 'tool/call'), '最近事件必须保留真实工具调用')
  assert.ok(recent.some((event) => event.sessionId === second.id && event.type === 'step/start'))

  // 直接记录路径的契约与失败计数。
  assert.throws(() => service.recordEvent('', {type: 'turn/start'}), TypeError, '空会话 id 必须报错')
  assert.throws(() => service.recordEvent(session.id, null), TypeError, '非对象事件必须报错')
  service.recordEvent(session.id, {type: 'tool/error'})
  const afterDirect = service.snapshot(session.id)
  assert.equal(afterDirect.eventCount, 6)
  assert.equal(afterDirect.toolFailures, 1, '工具失败事件必须单独计数')
}

const PROMPT_MARKER = 'POLARIS-EVAL-PROBE'
const FINAL_TEXT = PROMPT_MARKER + ' 已记录。'
const BASH_ARGS = {description: 'Emit the deterministic probe marker', command: 'echo polaris-eval-probe'}

function zeroCounts() {
  return {turnStarts: 0, turnEnds: 0, stepStarts: 0, stepEnds: 0, toolCalls: 0, eventCount: 0}
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH 上下文')
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定 Entry')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.recordEvent === 'function', '真实 Profile 必须注册 ' + SERVICE)

  let agentId = null
  let base = null

  const result = await runTask({
    prompt: PROMPT_MARKER + '：用 bash 执行一次 echo polaris-eval-probe，然后回复已记录。',
    responses: [{tool: 'bash', arguments: BASH_ARGS}, FINAL_TEXT],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id, 'before(agent) 必须收到真实 Agent')
      agentId = agent.id
      base = service.snapshot(agent.id)

      // 真实工具契约：模型可见的 bash 参数结构（顶层 required、字段在 properties）。
      const definitions = ctx.tools.definitions(agent)
      assert.ok(definitions && typeof definitions.length === 'number' && definitions.length > 0, 'Agent 必须能看到真实工具定义')
      const bash = definitions.find((definition) => definition.name === 'bash')
      assert.ok(bash, '真实 Profile 必须向该 Agent 暴露 bash 工具')
      assert.ok(typeof bash.description === 'string' && bash.description.trim().length > 0, 'bash 必须带模型可见描述')
      const parameters = bash.parameters
      assert.ok(parameters && typeof parameters === 'object', 'bash 必须有 JSON Schema 参数')
      assert.equal(parameters.type, 'object')
      assert.ok(Array.isArray(parameters.required), 'bash 参数必须使用顶层 required 数组')
      for (const field of ['description', 'command']) {
        assert.ok(parameters.required.includes(field), 'bash 必须要求 ' + field)
        assert.equal(parameters.properties[field].type, 'string', 'bash.' + field + ' 必须是字符串')
      }
    },
    after(agent, {requests, events}) {
      assert.ok(agent && agent.id === agentId, 'after(agent) 必须是同一个真实 Agent')
      assert.ok(Array.isArray(requests) && requests.length > 0, '集成回合必须产生真实模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '集成回合必须产生真实会话事件')
      const types = events.map((event) => event.type)

      // ---- 真实回合形状：一次 bash 调用 + 一次最终回答 ----
      assert.equal(requests.length, 2, '确定性序列应为「工具调用 + 最终回答」两个真实请求')
      assert.equal(types.filter((type) => type === 'turn/start').length, 1, '必须是一个真实用户回合')
      assert.equal(types.filter((type) => type === 'tool/call').length, 1, '必须发生且仅发生一次真实工具调用')
      const call = events.find((event) => event.type === 'tool/call')
      assert.equal(call.data.name, 'bash')
      assert.deepEqual(JSON.parse(call.data.arguments), BASH_ARGS, '工具调用参数必须符合当前 bash 契约')
      const settled = events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)
      assert.ok(settled, '真实工具调用必须产生 tool/result 事件')
      assert.notEqual(settled.data.message.isError, true, 'bash 探针必须在真实环境中成功，而不是参数/环境错误')
      assert.ok(JSON.stringify(settled.data.message.content).includes('polaris-eval-probe'), 'bash 结果正文必须含探针输出')

      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, '回合必须记录最终助手消息')
      assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, '最终回答必须是确定性响应正文')

      // 模型实际收到的内容：工具结果回流，且扩展没有把评测产物注入对话。
      const first = requests[0]
      assert.ok(Array.isArray(first.tools) && first.tools.some((tool) => tool.name === 'bash'), '首个请求必须向模型暴露 bash')
      const firstUserText = first.messages.filter((message) => message.role === 'user').map((message) => textOf(message.content)).join('\n')
      assert.ok(firstUserText.includes(PROMPT_MARKER), '首个请求必须携带提交的提示')
      const second = requests[1]
      const toolMessages = second.messages.filter((message) => message.role === 'tool')
      assert.equal(toolMessages.length, 1, '第二个请求必须携带一次真实工具结果')
      assert.ok(textOf(toolMessages[0].content).includes('polaris-eval-probe'), '模型必须看到真实工具结果正文')
      const allRequestText = requests.map((request) => request.messages.map((message) => textOf(message.content)).join('\n')).join('\n')
      for (const leaked of ['__rewrite__', 'preferred-marked-unacceptable', 'polarisEvalFeedback']) {
        assert.ok(!allRequestText.includes(leaked), '被动扩展不得把评测产物注入模型对话: ' + leaked)
      }

      // 用户输入须区分 source.kind；宿主注入的上下文不算用户输入。
      const userEvents = events.filter((event) => event.type === 'user/message')
      const realUser = userEvents.filter((event) => event.data?.source?.kind === 'user')
      assert.equal(realUser.length, 1, '恰好一条真实用户消息')
      assert.ok(textOf(realUser[0].data.content).includes(PROMPT_MARKER))
      for (const injected of userEvents.filter((event) => event.data?.source?.kind === 'runtime-context')) {
        assert.ok(!textOf(injected.data.content).includes(PROMPT_MARKER), '宿主上下文不得伪造用户提示')
      }

      // ---- 机制作用证据：扩展观察到的真实事件与宿主实际事件逐项一致 ----
      const snap = service.snapshot(agentId)
      assert.ok(snap, '扩展必须观察到本次真实 Agent 会话')
      const baseline = base ?? zeroCounts()
      assert.equal(snap.turnStarts - baseline.turnStarts, types.filter((type) => type === 'turn/start').length, 'turn/start 计数必须与真实事件一致')
      assert.equal(snap.turnEnds - baseline.turnEnds, types.filter((type) => type === 'turn/end').length, 'turn/end 计数必须与真实事件一致')
      assert.equal(snap.stepStarts - baseline.stepStarts, types.filter((type) => type === 'step/start').length, 'step/start 计数必须与真实事件一致')
      assert.equal(snap.stepEnds - baseline.stepEnds, types.filter((type) => type === 'step/end').length, 'step/end 计数必须与真实事件一致')
      assert.equal(snap.toolCalls - baseline.toolCalls, types.filter((type) => type === 'tool/call').length, 'tool/call 计数必须与真实事件一致')
      assert.equal(snap.eventCount - baseline.eventCount, events.length, '事件总数必须与真实会话事件一致')
      assert.ok(service.listSessions().includes(agentId), '已观测会话必须登记在服务中')
    },
  })

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask 必须返回真实 requests/events')
  assert.ok(result.requests.length >= 1 && result.events.length > 0)
}