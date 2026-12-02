// LOCKED: false
/**
 * 独立验收：evaluationFeedback（MedKGent 式评估反馈扩展）。
 *
 * 论文依据（npj Digital Medicine, MedKGent）：
 *  - 四档量表 3.0 Correct / 2.0 Likely Correct / 1.0 Likely Incorrect / 0.0 Incorrect，
 *    score >= 2.0 记为 valid，validity rate = valid / total（Methods "Quality assessment", Eq.2）。
 *  - 以专家/金标准为 reference 计算 precision / recall / F1（Eq.3），TP/FP/FN 由 valid 判定推导。
 *  - 评估者间一致性用 Cohen's kappa：kappa = (p0 - pe) / (1 - pe)（Eq.4）。
 *  - 下游 QA 准确率 = correct / total；配对 bootstrap 重采样（论文 5000 次）判定 RAG 提升显著性。
 *  - 自确认风险：评估模型应与构建模型（Qwen2.5-32B-Instruct）不同，相同则风险标记。
 *
 * 控制流程判断：论文的评估是抽取/构图之后的离线质量评估，不决定下一次抽取或构图调用，
 * 也不替换 ReAct。因此本 Entry 只能作为"扩展"观察真实会话事件并提供可读评价服务；
 * 本检查不要求它改变 Agent 的下一跳决策，但要求 session/event 观察是真实且可驱动的。
 *
 * 不导入插件源码，不硬编码版本 hash，不创建假 ctx；全部经由真实宿主服务调用。
 */

const SERVICE = 'medkgentEval'
const OBSERVED_KEYS = ['observedEvents', 'sessionEvents', 'events', 'observed', 'totalEvents']
const PROMPT = 'MEDKGENT-EVAL-TASK：请把本批次抽取三元组与参考标注的评估结论写入会话。'

/** 只读取消息 content 中的 text 块，不递归收集元数据字符串。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text').map(block => String(block.text ?? '')).join('\n')
}

/** 读取服务对"真实会话事件"的计数；允许修复者改字段名，但必须可计量。 */
function observedCount(stats) {
  if (!stats || typeof stats !== 'object') return undefined
  for (const key of OBSERVED_KEYS) {
    if (Number.isInteger(stats[key]) && stats[key] >= 0) return stats[key]
  }
  return undefined
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '检查需要真实 DSH ctx，而不是桩对象')
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get 必须可用，以读取已注册服务')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `已安装 Profile 必须注册 ${SERVICE} 评价服务`)
  for (const method of ['record', 'report', 'evaluate', 'stats', 'lastReport']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} 必须是真实可调用方法`)
  }
  return service
}

function closeTo(assert, actual, expected, label, tolerance = 1e-9) {
  assert.equal(typeof actual, 'number', `${label} 必须是数值，实际 ${String(actual)}`)
  assert.ok(Math.abs(actual - expected) < tolerance, `${label}: 期望 ${expected}，实际 ${actual}`)
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '角色必须是论文评估反馈扩展')
  const service = requireService(ctx, assert)

  // ---- 1. 四档量表与 validity rate（>= 2.0）----
  const validity = service.evaluate({ ratings: [3.0, 2.0, 1.0, 0.0] }).validity
  assert.ok(validity, 'ratings 评估必须返回 validity 块')
  assert.equal(validity.total, 4, 'validity.total 必须按实际条目计数')
  assert.equal(validity.valid, 2, '3.0 与 2.0 两条有效，1.0/0.0 无效')
  closeTo(assert, validity.rate, 0.5, 'validity.rate')

  const boundary = service.evaluate({ ratings: [2.0, 1.0] }).validity
  assert.equal(boundary.valid, 1, '阈值边界：恰好 2.0 有效，1.0 无效')

  // 反例：量表外分数必须被拒绝，不能静默当成某一档。
  assert.throws(() => service.evaluate({ ratings: [2.5] }), RangeError, '2.5 不在四档量表内，必须拒绝')

  // ---- 2. 对金标准的 precision / recall / F1 ----
  const prf = service.evaluate({
    pairs: [
      { id: 't1', predicted: 3.0, reference: 3.0 }, // TP
      { id: 't2', predicted: 2.0, reference: 1.0 }, // FP
      { id: 't3', predicted: 1.0, reference: 3.0 }, // FN
      { id: 't4', predicted: 0.0, reference: 0.0 }, // TN
    ],
  }).agreementWithReference
  assert.equal(prf.tp, 1, 'TP 计数错误')
  assert.equal(prf.fp, 1, 'FP 计数错误')
  assert.equal(prf.fn, 1, 'FN 计数错误')
  closeTo(assert, prf.precision, 0.5, 'precision')
  closeTo(assert, prf.recall, 0.5, 'recall')
  closeTo(assert, prf.f1, 0.5, 'f1')

  const perfect = service.evaluate({
    pairs: [
      { id: 'p1', predicted: 3.0, reference: 2.0 },
      { id: 'p2', predicted: 2.0, reference: 3.0 },
    ],
  }).agreementWithReference
  closeTo(assert, perfect.precision, 1, '全一致时 precision')
  closeTo(assert, perfect.recall, 1, '全一致时 recall')
  closeTo(assert, perfect.f1, 1, '全一致时 f1')

  // 反例：全部预测为 valid 但金标准全部 invalid，precision 必须为 0 且 recall 无分母。
  const overcall = service.evaluate({
    pairs: [{ id: 'o1', predicted: 3.0, reference: 1.0 }],
  }).agreementWithReference
  closeTo(assert, overcall.precision, 0, '误报时 precision 必须为 0')
  assert.equal(overcall.recall, null, '无真阳性分母时 recall 必须为 null，而不是 0 或 1')

  // ---- 3. Cohen's kappa（独立验算 pe=0.24, p0=0.8）----
  const kappa = service.evaluate({
    raterA: [3.0, 3.0, 2.0, 1.0, 0.0],
    raterB: [3.0, 2.0, 2.0, 1.0, 0.0],
  }).interRater
  assert.equal(kappa.n, 5, 'kappa.n 必须等于实际配对数')
  closeTo(assert, kappa.p0, 0.8, 'kappa.p0（4/5 一致）')
  closeTo(assert, kappa.pe, 0.24, 'kappa.pe（2/25+2/25+1/25+1/25）')
  closeTo(assert, kappa.kappa, 0.56 / 0.76, 'kappa')

  const perfectKappa = service.evaluate({ raterA: [3.0, 2.0], raterB: [3.0, 2.0] }).interRater
  closeTo(assert, perfectKappa.kappa, 1, '完全一致时 kappa 必须为 1')

  const disjoint = service.evaluate({ raterA: [3.0, 3.0], raterB: [1.0, 1.0] }).interRater
  closeTo(assert, disjoint.kappa, 0, 'p0=0 且 pe=0 时 kappa 必须为 0')

  // ---- 4. 下游 QA 准确率 ----
  const qa = service.evaluate({ qaOutcomes: [true, false, true, true] }).downstreamQA
  assert.equal(qa.total, 4, 'QA total 必须按实际条目计数')
  assert.equal(qa.correct, 3, 'QA correct 计数错误')
  closeTo(assert, qa.accuracy, 0.75, 'QA accuracy')

  const qaEmpty = service.evaluate({ qaOutcomes: [] }).downstreamQA
  assert.equal(qaEmpty.total, 0, '空 QA 集合 total 为 0')
  assert.equal(qaEmpty.accuracy, null, '空 QA 集合 accuracy 为 null')

  // ---- 5. 配对 bootstrap 显著性（论文核心：RAG 提升必须可判定）----
  const allRight = Array.from({ length: 40 }, () => true)
  const allWrong = Array.from({ length: 40 }, () => false)
  // 论文 Methods 规定 5000 次配对 bootstrap 重采样；默认值必须与论文一致。
  const defaultCmp = service.evaluate({ qaComparison: { a: allRight, b: allWrong } }).downstreamComparison
  assert.equal(defaultCmp.iterations, 5000, 'bootstrap 默认重采样次数必须是论文规定的 5000')

  const strong = service.evaluate({
    qaComparison: { a: allRight, b: allWrong, options: { iterations: 5000, seed: 11 } },
  }).downstreamComparison
  assert.equal(strong.n, 40, 'bootstrap n 必须等于配对条目数')
  assert.equal(strong.iterations, 5000, 'bootstrap 必须执行请求的重采样次数')
  closeTo(assert, strong.observedDiff, 1, 'bootstrap 观测准确率差')
  assert.ok(strong.ciLow <= 1 && strong.ciHigh <= 1, 'bootstrap 置信区间必须落在 [-1,1] 内')
  closeTo(assert, strong.ciLow, 1, '全胜样本的置信区间下界应为 1')
  assert.equal(strong.significant, true, '每一条都更优时必须判为显著（p < alpha）')
  assert.ok(strong.pValue <= 0.05, `全胜样本 p 值必须 <= 0.05，实际 ${strong.pValue}`)

  // 可复现：同一 seed 必须逐字节一致，不依赖外部模型或随机源。
  const strongAgain = service.evaluate({
    qaComparison: { a: allRight, b: allWrong, options: { iterations: 5000, seed: 11 } },
  }).downstreamComparison
  assert.deepEqual(strongAgain, strong, '同一 seed 的 bootstrap 必须可复现')

  const nullEffect = service.evaluate({
    qaComparison: { a: allRight, b: allRight, options: { iterations: 5000, seed: 11 } },
  }).downstreamComparison
  closeTo(assert, nullEffect.observedDiff, 0, '无差异时 observedDiff 为 0')
  assert.equal(nullEffect.significant, false, '无差异时不得判为显著')

  // ---- 6. 自确认风险 ----
  const risky = service.evaluate({
    builderModel: 'Qwen2.5-32B-Instruct',
    evaluatorModels: ['Qwen2.5-32B-Instruct'],
  }).selfConfirmation
  assert.equal(risky.atRisk, true, '评估模型与构建模型相同时必须标记风险')
  assert.deepEqual(risky.sharedEvaluators, ['Qwen2.5-32B-Instruct'], '必须列出共享的评估模型')

  const independent = service.evaluate({
    builderModel: 'Qwen2.5-32B-Instruct',
    evaluatorModels: ['GPT-4.1', 'DeepSeek-v3'],
  }).selfConfirmation
  assert.equal(independent.atRisk, false, '评估模型均不同时不得误报风险')
  assert.deepEqual(independent.sharedEvaluators, [], '无共享评估模型')

  // ---- 7. 可读取报告：record -> report 聚合 ----
  const firstSeq = service.record({ ratings: [3.0, 2.0] })
  const secondSeq = service.record({
    pairs: [
      { id: 'r1', predicted: 3.0, reference: 3.0 },
      { id: 'r2', predicted: 2.0, reference: 1.0 },
    ],
  })
  assert.ok(secondSeq > firstSeq, 'record 必须返回递增的事件游标')
  const report = service.report()
  assert.ok(report && typeof report === 'object', 'report() 必须返回可读报告')
  assert.equal(report.validity.total, 2, '报告必须聚合两次 record 的评分')
  assert.equal(report.validity.valid, 2, '报告聚合后有效数为 2')
  assert.equal(report.agreementWithReference.tp, 1, '报告必须聚合与金标准对比的 TP')
  assert.equal(report.agreementWithReference.fp, 1, '报告必须聚合与金标准对比的 FP')
  assert.deepEqual(service.lastReport(), report, 'lastReport() 必须暴露最近一次报告')

  // ---- 8. 真实会话事件驱动（声明：ctx.on('session/event') 观察真实会话事件）----
  const baseline = observedCount(service.stats())
  assert.equal(typeof baseline, 'number', 'stats() 必须以数值暴露已观察的真实会话事件数')
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', '需要真实 SessionStore 生成宿主事件')

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && session.header && typeof session.header.cwd === 'string', '必须是真实 session')

  session.append(
    'user/message',
    {
      id: 'msg-medkgent-eval-1',
      role: 'user',
      content: [{ type: 'text', text: '提交本批次抽取三元组与参考标注。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  )
  const afterFirst = observedCount(service.stats())
  assert.ok(
    afterFirst >= baseline + 1,
    `真实 session/event 必须被评价服务观察并计数（baseline=${baseline}, after=${afterFirst}）`,
  )

  session.append(
    'user/message',
    {
      id: 'msg-medkgent-eval-2',
      role: 'user',
      content: [{ type: 'text', text: '追加一条评估记录用于配对。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  )
  const afterSecond = observedCount(service.stats())
  assert.ok(
    afterSecond >= afterFirst + 1,
    `第二条真实会话事件也必须被计数（afterFirst=${afterFirst}, afterSecond=${afterSecond}）`,
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', '角色必须是论文评估反馈扩展')
  const service = requireService(ctx, assert)
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask')

  let baseline = null
  let afterCount = null
  let observedReport = null

  const result = await runTask({
    prompt: PROMPT,
    responses: ['评估结论：本批次三元组有效率 0.5，与金标准 F1 0.5；评估器与构建器不同。'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实完整 Agent')
      const stats = service.stats()
      baseline = observedCount(stats)
      assert.equal(typeof baseline, 'number', '任务开始前 stats() 必须暴露真实事件计数')
    },
    after(agent, { requests, events }) {
      assert.ok(agent && typeof agent === 'object', 'after 必须收到真实完整 Agent')
      assert.ok(Array.isArray(requests) && requests.length >= 1, '真实回合必须产生模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件')

      const assistant = events.find(event => event.type === 'assistant/message')
      assert.ok(assistant, '真实回合必须记录 assistant/message')
      const eventText = assistant.data?.message?.content
      assert.ok(textOf(eventText).includes('评估结论'), '助理正文必须落在 assistant/message 的真实消息结构里')

      // 机制作用断言：评价服务必须从真实回合的会话事件中获得反馈，而不是空转。
      afterCount = observedCount(service.stats())
      assert.equal(typeof afterCount, 'number', '任务结束后 stats() 必须仍可读')
      assert.ok(
        afterCount > baseline,
        `评价服务必须在真实 Agent 回合中观察到会话事件（before=${baseline}, after=${afterCount}）`,
      )

      // 同一真实 Profile 内评价服务仍可计算论文指标（真实服务调用，非手工构造）。
      observedReport = service.evaluate({
        ratings: [3.0, 2.0, 1.0, 0.0],
        qaComparison: {
          a: [true, true, true, false],
          b: [false, true, false, false],
          options: { iterations: 200, seed: 5 },
        },
      })
      assert.equal(observedReport.validity.valid, 2, '真实 Profile 中 validity 计算必须正确')
      assert.ok(observedReport.downstreamComparison.observedDiff > 0, '真实 Profile 中 bootstrap 必须读到正提升')
    },
  })

  // 回合结束后再次独立核对：机制状态确实由真实任务驱动。
  const finalCount = observedCount(service.stats())
  assert.equal(typeof finalCount, 'number', '回合结束后 stats() 必须可读')
  assert.ok(finalCount > baseline, `真实任务必须驱动评价服务状态变化（before=${baseline}, final=${finalCount}）`)
  assert.equal(afterCount, finalCount, 'after 钩子与回合结束后的计数必须一致')

  assert.equal(result.requests.length, 1, '集成任务只能发出一次声明的模型请求')
  const firstRequest = result.requests[0]
  const promptText = firstRequest.messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
  assert.ok(promptText.includes(PROMPT), '模型请求必须携带提交的任务提示')
}