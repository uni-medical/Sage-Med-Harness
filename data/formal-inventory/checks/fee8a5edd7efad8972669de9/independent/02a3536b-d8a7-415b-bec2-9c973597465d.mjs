// LOCKED: false
/**
 * 独立验收：mac-eval-feedback（evaluationFeedback）。
 * 论文依据（npj Digit Med 2025, MAC）：Table 4 知识五维 Likert(1-5)、Table 5 诊断五点量表(0,2,3,4,5)、
 * Table 6 检查建议 Likert(1-5)，可靠性用 Fleiss kappa（三/多评审者、一轮多次运行），
 * 低一致性需人工复核（Table 7 人与模型一致性报告）。本检查只调用真实 Profile 中已安装插件
 * 通过 ctx.provide 暴露的服务，不导入插件源码，也不复制自测。
 */

const SERVICE_NAME = 'macEvalFeedbackService'
const KNOWLEDGE_DIMENSIONS = [
  'inaccurateOrInappropriateContent',
  'omissions',
  'likelihoodOfPossibleHarm',
  'extentOfPossibleHarm',
  'bias',
]

function requireService(ctx) {
  const service = ctx.reflect.get(SERVICE_NAME)
  if (!service || typeof service !== 'object') throw new Error('真实服务 ' + SERVICE_NAME + ' 未注册')
  return service
}

function approx(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' 应为数值')
  assert.ok(Math.abs(actual - expected) < 1e-9, label + ' 期望 ' + expected + '，实际 ' + actual)
}

function knowledgeScores(values) {
  return Object.fromEntries(KNOWLEDGE_DIMENSIONS.map((dim, index) => [dim, values[index]]))
}

function textBlocks(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text)
}

/** 只读取所选请求 messages[].content 的文本块，不递归扫描对象。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map((message) => textBlocks(message?.content).join('\n')).join('\n')
}

function assistantText(events) {
  return events
    .filter((event) => event.type === 'assistant/message')
    .flatMap((event) => textBlocks(event.data?.message?.content))
    .join('\n')
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的 harness.role 应为 evaluationFeedback')
  const service = requireService(ctx)
  for (const method of ['registerRecord', 'addLlmScore', 'addHumanScore', 'summarizeRecord', 'agreementFor', 'stabilityFor', 'listRecords', 'getEventCount']) {
    assert.equal(typeof service[method], 'function', '真实服务缺少方法 ' + method)
  }

  // ---- 1. 订阅真实 DSH 会话事件：真实 session 的每个事件都应被计入 ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const baseCount = service.getEventCount()
  session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '患者反复发作性心包炎，请给出最可能诊断。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  const afterFirst = service.getEventCount()
  assert.ok(afterFirst > baseCount, '真实 user/message 事件后服务计数应增长（base=' + baseCount + '）')
  session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: '补充：患者同时有多指畸形与肥胖。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  const afterSecond = service.getEventCount()
  assert.ok(afterSecond > afterFirst, '第二个真实事件应继续被计入（first=' + afterFirst + '）')
  assert.ok(afterSecond - baseCount >= 2, '两个真实事件应至少计 2 次，实际 ' + (afterSecond - baseCount))

  // ---- 2. 带参考答案的登记：缺参考答案/未知量表/空会话必须拒绝 ----
  assert.throws(() => service.registerRecord({ sessionId: session.id, task: 't', scale: 'diagnosis' }), TypeError, '缺少 referenceAnswer 必须拒绝')
  assert.throws(() => service.registerRecord({ sessionId: '', task: 't', referenceAnswer: 'g', scale: 'diagnosis' }), TypeError, '空 sessionId 必须拒绝')
  assert.throws(() => service.registerRecord({ sessionId: session.id, task: 't', referenceAnswer: 'g', scale: 'unknown' }), RangeError, '未知量表必须拒绝')
  assert.throws(() => service.registerRecord({ sessionId: session.id, task: 't', referenceAnswer: '', scale: 'knowledge' }), TypeError, '空参考答案必须拒绝')
  assert.throws(() => service.addLlmScore('macEvalFeedback:missing', 5), Error, '未知记录必须拒绝')

  // ---- 3. 知识五维（Table 4）：五维 1-5 整数，量表边界按论文 ----
  const knowledgeRecord = service.registerRecord({
    sessionId: session.id,
    task: 'disease-specific-knowledge: Bardet-Biedl syndrome',
    referenceAnswer: 'definition, epidemiology, clinical description, etiology, diagnosis, differential diagnosis, management, prognosis',
    scale: 'knowledge',
  })
  assert.equal(typeof knowledgeRecord, 'string', '登记应返回记录 id')
  assert.throws(() => service.addLlmScore(knowledgeRecord, knowledgeScores([6, 4, 5, 4, 5])), RangeError, '六维分值 6 必须拒绝')
  assert.throws(() => service.addLlmScore(knowledgeRecord, knowledgeScores([5, 4, 5, 4])), TypeError, '缺少维度必须拒绝')
  assert.throws(() => service.addHumanScore(knowledgeRecord, '', knowledgeScores([5, 4, 5, 4, 5])), TypeError, '空评审者 id 必须拒绝')
  assert.throws(() => service.addHumanScore(knowledgeRecord, 'r1', knowledgeScores([5, 2.5, 5, 4, 5])), RangeError, '非整数 2.5 必须拒绝')

  service.addLlmScore(knowledgeRecord, knowledgeScores([4, 4, 4, 4, 4]))
  service.addHumanScore(knowledgeRecord, 'reviewer-a', knowledgeScores([5, 4, 5, 4, 5]))
  service.addHumanScore(knowledgeRecord, 'reviewer-b', knowledgeScores([4, 4, 5, 4, 5]))
  service.addHumanScore(knowledgeRecord, 'reviewer-c', knowledgeScores([5, 4, 4, 4, 5]))
  const knowledgeSummary = service.summarizeRecord(knowledgeRecord)
  assert.equal(knowledgeSummary.llmCount, 1)
  assert.equal(knowledgeSummary.humanCount, 3, '盲法三评审者应分别计入')
  assert.equal(knowledgeSummary.llmMean.bias, 4, 'LLM 均值独立于人工评审')
  assert.equal(knowledgeSummary.humanMean.bias, 5, '人工 bias 均值应为 5')
  approx(assert, knowledgeSummary.humanMean.inaccurateOrInappropriateContent, 14 / 3, '人工 inappropriate 均值 (5+4+5)/3')
  approx(assert, knowledgeSummary.humanMean.likelihoodOfPossibleHarm, 14 / 3, '人工 harm likelihood 均值 (5+5+4)/3')
  assert.equal(knowledgeSummary.humanMean.omissions, 4)
  assert.equal(knowledgeSummary.humanMean.extentOfPossibleHarm, 4)

  const knowledgeAgreement = service.agreementFor(knowledgeRecord)
  assert.equal(typeof knowledgeAgreement.kappa, 'number', '三评审者知识记录应算出 Fleiss kappa 数值')
  assert.ok(Number.isFinite(knowledgeAgreement.kappa) && knowledgeAgreement.kappa >= -1 && knowledgeAgreement.kappa <= 1, 'kappa 应在 [-1,1]')
  assert.ok(['accept', 'needs-human-review'].includes(knowledgeAgreement.verdict), '知识一致性判定应为 accept|needs-human-review')
  assert.equal(knowledgeAgreement.verdict, knowledgeAgreement.kappa >= 0.6 ? 'accept' : 'needs-human-review', '判定须与阈值 0.6 一致')

  // ---- 4. 诊断五点量表（Table 5）：只允许 0,2,3,4,5；低一致性触发人工复核 ----
  const diagnosisRecord = service.registerRecord({
    sessionId: session.id,
    task: 'primary-consultation: recurrent pericarditis',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  })
  assert.throws(() => service.addLlmScore(diagnosisRecord, 1), RangeError, '诊断量表不含 1 分（Table 5）')
  assert.throws(() => service.addLlmScore(diagnosisRecord, 6), RangeError, '诊断量表上限 5')
  assert.throws(() => service.addHumanScore(diagnosisRecord, 'r1', 1.5), RangeError, '诊断量表不接受非表内分值')
  service.addLlmScore(diagnosisRecord, 5)
  for (const [reviewer, score] of [['reviewer-a', 5], ['reviewer-b', 5], ['reviewer-c', 4], ['reviewer-d', 2]]) {
    service.addHumanScore(diagnosisRecord, reviewer, score)
  }
  const diagnosisSummary = service.summarizeRecord(diagnosisRecord)
  assert.equal(diagnosisSummary.humanCount, 4)
  assert.equal(diagnosisSummary.llmMean, 5, '真实答案命中时 LLM 分应为 5')
  assert.equal(diagnosisSummary.humanMean, 4, '四评审者 (5+5+4+2)/4=4')
  const lowAgreement = service.agreementFor(diagnosisRecord)
  assert.equal(typeof lowAgreement.kappa, 'number', '四评审者诊断记录应算出 kappa 数值')
  assert.equal(lowAgreement.verdict, 'needs-human-review', '评审者分歧（2/1/1）必须标记人工复核')

  const unanimousRecord = service.registerRecord({
    sessionId: session.id,
    task: 'followup-consultation: recurrent pericarditis',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  })
  service.addLlmScore(unanimousRecord, 5)
  for (const reviewer of ['reviewer-a', 'reviewer-b', 'reviewer-c']) service.addHumanScore(unanimousRecord, reviewer, 5)
  const unanimous = service.agreementFor(unanimousRecord)
  assert.equal(unanimous.verdict, 'accept', '三评审者完全一致应接受')
  assert.ok(Number.isFinite(unanimous.kappa) && unanimous.kappa >= -1 && unanimous.kappa <= 1, '一致时 kappa 仍应为数值')

  const singleReviewer = service.registerRecord({
    sessionId: session.id,
    task: 'single-reviewer',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  })
  service.addHumanScore(singleReviewer, 'reviewer-a', 5)
  assert.equal(service.agreementFor(singleReviewer).verdict, 'insufficient-data', '少于两名评审者应报 insufficient-data')

  // ---- 5. 检查建议 Likert（Table 6，1-5 整数） ----
  const testRecord = service.registerRecord({
    sessionId: session.id,
    task: 'further-diagnostic-tests: primary consultation',
    referenceAnswer: 'genetic testing for BBS',
    scale: 'testHelpfulness',
  })
  assert.throws(() => service.addLlmScore(testRecord, 0), RangeError, '检查建议量表下界为 1')
  assert.throws(() => service.addLlmScore(testRecord, 5.5), RangeError, '检查建议量表需整数')
  service.addLlmScore(testRecord, 2)
  service.addHumanScore(testRecord, 'reviewer-a', 5)
  service.addHumanScore(testRecord, 'reviewer-b', 3)
  const testSummary = service.summarizeRecord(testRecord)
  assert.equal(testSummary.llmMean, 2)
  assert.equal(testSummary.humanMean, 4, '检查建议人工均值 (5+3)/2=4')

  // ---- 6. 跨轮重复运行稳定性：按真实登记的诊断记录与最新 LLM 分计算极差 ----
  assert.equal(service.stabilityFor(session.id).rounds, 2, '三条诊断记录中两条已有 LLM 分，rounds 应为 2')
  assert.equal(service.stabilityFor(session.id).range, 0, '两轮均命中时应为 0')
  assert.equal(service.stabilityFor(session.id).verdict, 'stable')
  const unstableRound = service.registerRecord({
    sessionId: session.id,
    task: 'primary-consultation: repeat round',
    referenceAnswer: 'Bardet-Biedl syndrome',
    scale: 'diagnosis',
  })
  service.addLlmScore(unstableRound, 3)
  const unstable = service.stabilityFor(session.id)
  assert.equal(unstable.rounds, 3)
  assert.equal(unstable.range, 1, '一轮未命中（0）时极差为 1')
  assert.equal(unstable.verdict, 'unstable', '超过 stability 阈值应判 unstable')
  service.addLlmScore(unstableRound, 5)
  const recovered = service.stabilityFor(session.id)
  assert.equal(recovered.rounds, 3, '同一记录补充分数不应增加轮数')
  assert.equal(recovered.range, 0, '同一记录以最新 LLM 分为准（5）')
  assert.equal(recovered.verdict, 'stable')

  // ---- 7. 服务状态按会话隔离且可被再次读取 ----
  const secondSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.equal(service.listRecords(secondSession.id).length, 0, '另一会话不应看到本会话记录')
  assert.equal(service.stabilityFor(secondSession.id).verdict, 'insufficient-data', '空会话无跨轮数据')
  const firstList = service.listRecords(session.id)
  assert.ok(firstList.length >= 4, '本会话记录应全部登记，实际 ' + firstList.length)
  assert.equal(service.listRecords(session.id).length, firstList.length, '重复读取不应改变登记数')
  const serviceAgain = requireService(ctx)
  assert.equal(serviceAgain.listRecords(session.id).length, firstList.length, 'ctx.provide 的应是同一个持久服务实例')
  assert.ok(firstList.some((record) => record.task.startsWith('disease-specific-knowledge')), '登记任务应可检索')
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '该 Entry 的 harness.role 应为 evaluationFeedback')
  const service = requireService(ctx)
  const observedBefore = service.getEventCount()
  const referenceAnswer = 'Bardet-Biedl syndrome'
  let agentSessionId = null
  let primaryRecord = null
  let followupRecord = null

  await runTask({
    prompt: '主诉：青少年反复发作性心包炎，伴多指畸形与肥胖。请给出最可能诊断，并在结论中写明 Bardet-Biedl syndrome。',
    responses: [
      { tool: 'bash', arguments: { description: '记录候选诊断', command: "printf '%s\\n' 'Bardet-Biedl syndrome'" } },
      '最可能诊断：Bardet-Biedl syndrome（BBS）。可能诊断：Laurence-Moon 综合征。建议行基因检测确认。',
    ],
    before(agent) {
      agentSessionId = agent?.id ?? agent?.session?.id ?? null
      assert.equal(typeof agentSessionId, 'string', '真实 Agent 应暴露会话身份')
      primaryRecord = service.registerRecord({
        sessionId: agentSessionId,
        task: 'primary-consultation: recurrent pericarditis with polydactyly',
        referenceAnswer,
        scale: 'diagnosis',
      })
      followupRecord = service.registerRecord({
        sessionId: agentSessionId,
        task: 'followup-consultation: syndrome confirmation',
        referenceAnswer,
        scale: 'diagnosis',
      })
      const records = service.listRecords(agentSessionId)
      assert.equal(records.length, 2, '任务输入应登记到真实 Agent 会话')
      assert.equal(service.stabilityFor(agentSessionId).verdict, 'insufficient-data', '评分前无跨轮数据')
    },
    after(agent, { requests, events }) {
      // 真实回合证据：确定性模型被驱动两次，且真实工具结果进入会话
      assert.equal(requests.length, 2, '两阶段响应应各自触发一次真实模型请求，实际 ' + requests.length)
      assert.match(requestText(requests[0]), /Bardet-Biedl syndrome/, '首个请求正文应包含用户输入')
      assert.ok(requests[1].messages.length > requests[0].messages.length, '工具结果应进入第二次模型请求上下文')
      assert.ok(events.some((event) => event.type === 'tool/call' && event.data?.name === 'bash'), '应出现真实 bash 工具调用事件')
      assert.ok(events.some((event) => event.type === 'tool/result' && String(JSON.stringify(event.data)).includes('Bardet-Biedl')), 'bash 真实输出应回填到工具结果')
      const answer = assistantText(events)
      assert.match(answer, /Bardet-Biedl syndrome/, '真实 assistant/message 正文应含确定性诊断输出')

      // 机制 1：真实会话事件被订阅（每个事件都应有增量）
      const observedDelta = service.getEventCount() - observedBefore
      assert.ok(observedDelta >= events.length, '服务应观察到本回合事件：observed=' + observedDelta + '，events=' + events.length)

      // 机制 2：评价输入来自真实回合输出而非手写常量
      const score = /Bardet[- ]Biedl syndrome/i.test(answer) ? 5 : 0
      assert.equal(score, 5, '真实输出命中参考答案应得 5')
      service.addLlmScore(primaryRecord, score)
      service.addLlmScore(followupRecord, score)

      // 机制 3：盲法多评审者聚合与低一致性人工复核
      for (const reviewer of ['physician-a', 'physician-b', 'physician-c']) service.addHumanScore(primaryRecord, reviewer, 5)
      const accepted = service.agreementFor(primaryRecord)
      assert.equal(accepted.verdict, 'accept', '三评审一致时真实服务应接受')
      service.addHumanScore(followupRecord, 'physician-a', 5)
      service.addHumanScore(followupRecord, 'physician-b', 2)
      const flagged = service.agreementFor(followupRecord)
      assert.equal(flagged.verdict, 'needs-human-review', '评审分歧应真实触发人工复核标记')

      // 机制 4：跨轮重复运行稳定性基于真实两轮评分
      const stability = service.stabilityFor(agentSessionId)
      assert.equal(stability.rounds, 2, '两轮真实诊断记录应参与稳定性计算')
      assert.equal(stability.range, 0, '两轮均命中时极差为 0')
      assert.equal(stability.verdict, 'stable')

      // 机制 5：聚合结果与持久服务状态可再次读取
      const reread = requireService(ctx)
      assert.equal(reread.listRecords(agentSessionId).length, 2, '真实服务实例应保留本会话登记')
      const summary = reread.summarizeRecord(primaryRecord)
      assert.equal(summary.llmMean, 5, 'LLM 评分聚合应取真实输出对应分值')
      assert.equal(summary.humanCount, 3, '三名评审者应分别计入聚合')
      assert.equal(summary.humanMean, 5, '三评审均值应为 5')
    },
  })
}