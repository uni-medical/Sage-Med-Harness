// LOCKED: false
/**
 * 独立验收（role: evaluationFeedback）：EVADE 置信度融合与跨视图一致性门控评价服务。
 *
 * 论文依据（EVADE, arXiv:2608.18833, Eq.(1)-(6)）：
 *   cp = exp(mean(log pθ(answer tokens)))；c = λ·cv + (1−λ)·cp；
 *   c0 ≥ τh → 快速 commit；否则对自提议区域放大后重答得 (a1,c1)；
 *   跨视图一致（闭式题规范化精确匹配，开放题 token-F1 ≥ θ）且 g(c0,c1) ≥ τc → commit（存 g）；
 *   一致但 g < τc → abstain；不一致时用 (a2,c2) 复核，c2 ≥ τc → commit，否则 abstain。
 * 评价层：ECE（等宽分箱）、风险-覆盖曲线与 AURC（步长面积）、按会话累积的视图/决策记录。
 *
 * 控制流分类：本 Entry 声明为“评价服务 / 不替换任何原生机制”，属于扩展（evaluationFeedback）而非
 * ReAct 循环替换；因此不要求它驱动 zoom/reconcile 的额外模型调用，但要求论文的门控确实在真实宿主中
 * 被执行（由真实服务方法用真实会话输入运行），而不是只导出未执行的纯函数或只回显调用方给出的结论。
 *
 * 修复契约（本文件即验收，版本无关，不绑定任何 Entry 哈希）：
 *   ctx.provide('evadeFeedback', service) 注册；service 至少提供
 *     evaluate(sessionId, {
 *       a0, cp0, cv0, a1?, cp1?, cv1?, a2?, c2?, gold,
 *       tauH, tauC, lambda, closed = true, f1Threshold = 0.5, mode = 'max'
 *     }) → { action: 'commit'|'abstain', answer: string|null, confidence: number, stage: string }
 *   其中 cp/cv 必须由服务内按 λ 融合成 c0/c1（不能由调用方直接给 c0/c1），再执行一致性门控；
 *   commit 的 confidence 为门控置信度：快速 c0、一致时 g(c0,c1)（max/mean/harmonic 按 mode）、复核 c2。
 *   每次 evaluate 把视图答案/置信度/决策记入该 sessionId 的记录，供 summary/records 读取；
 *   非法输入（空 sessionId、越界置信度）必须被拒绝并抛错，不能静默记录。
 *     summary(sessionId) → { records, decisions: {commit, abstain}, ece, aurc }
 *       ece 只用 commit 记录的分箱校准误差；aurc 为 commit 记录按置信度降序的风险-覆盖步长面积；
 *       无 commit 记录时 ece/aurc 必须为 null。
 *     records(sessionId) → 记录快照数组（修改返回值不得改变内部状态）。
 *     reset(sessionId) 清空该会话。
 *
 * 夹具设计说明：所有 commit 用例的门控置信度都避开 0.1 分箱边界（不用 0.6/0.7/0.8/0.85 这类值），
 * 使 ECE 不依赖浮点取整细节；所有夹具值都由本文件的独立公式重新算出，不从插件回读。
 */

const SERVICE = 'evadeFeedback'

/** 读取真实宿主注册的服务；strict=false 让插件加载失败时返回 undefined 而不是抛错。 */
function readService(ctx) {
  return ctx.reflect.get(SERVICE, false)
}

function requireService(ctx, assert) {
  const service = readService(ctx)
  assert.ok(
    service && typeof service === 'object',
    '真实宿主必须通过 ctx.provide("' + SERVICE + '") 注册评价服务；服务缺失即插件加载失败证据',
  )
  return service
}

/** 只取模型可见的文本块，避免把 content 元数据当成正文。 */
function messageText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((message) => messageText(message)).join('\n')
}

/** 独立推导：等宽分箱 ECE = Σ (n_b/N)·|acc_b − conf_b|。 */
function expectedEce(pairs, bins = 10) {
  const buckets = Array.from({ length: bins }, () => ({ n: 0, conf: 0, correct: 0 }))
  for (const pair of pairs) {
    const index = Math.min(bins - 1, Math.floor(pair.confidence * bins))
    const bucket = buckets[index]
    bucket.n += 1
    bucket.conf += pair.confidence
    bucket.correct += pair.correct
  }
  let ece = 0
  for (const bucket of buckets) {
    if (bucket.n === 0) continue
    ece += (bucket.n / pairs.length) * Math.abs(bucket.correct / bucket.n - bucket.conf / bucket.n)
  }
  return ece
}

/** 独立推导：按置信度降序的风险-覆盖步长面积。 */
function expectedAurc(pairs) {
  const sorted = [...pairs].sort((left, right) => right.confidence - left.confidence)
  let area = 0
  let previousCoverage = 0
  let errors = 0
  for (let index = 0; index < sorted.length; index += 1) {
    if (sorted[index].correct === 0) errors += 1
    const coverage = (index + 1) / sorted.length
    area += (errors / (index + 1)) * (coverage - previousCoverage)
    previousCoverage = coverage
  }
  return area
}

function closeTo(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' 必须是数值，实际为 ' + JSON.stringify(actual))
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    label + ' 期望独立推导值 ' + expected + '，实际 ' + actual,
  )
}

function expectDecision(assert, actual, expected, label) {
  assert.ok(actual && typeof actual === 'object', label + ' 必须返回决策对象')
  assert.equal(actual.action, expected.action, label + ' 的 action 应为 ' + expected.action)
  if (expected.answer === null) {
    assert.equal(actual.answer, null, label + ' 弃权时 answer 必须为 null')
  } else {
    assert.equal(actual.answer, expected.answer, label + ' 的提交答案')
  }
  if (expected.confidence !== undefined) closeTo(assert, actual.confidence, expected.confidence, label + ' 的门控置信度')
  assert.ok(typeof actual.stage === 'string' && actual.stage.length > 0, label + ' 必须报告非空 stage')
  assert.match(actual.stage, expected.stage, label + ' 的 stage 应指向论文对应分支')
}

/**
 * 门控用例：阈值/权重写在用例里，期望值由论文公式手算（注释给出算术），不是从插件回读。
 * τh = 0.8（除标注外），λ = 0.5（除标注外），mode = max（除标注外）。
 */
const CASES = [
  {
    label: '快速提交',
    // c0 = 0.5·0.80 + 0.5·0.92 = 0.86 ≥ τh 0.8
    input: { a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 },
    expect: { action: 'commit', answer: 'yes', confidence: 0.86, stage: /fast/i },
  },
  {
    label: '一致验证提交（答案错误）',
    // c0 = 0.5·0.40 + 0.5·0.60 = 0.5 < τh；c1 = 0.5·0.80 + 0.5·0.52 = 0.66；一致，max = 0.66 ≥ 0.6
    input: { a0: 'yes', cp0: 0.6, cv0: 0.4, a1: 'yes', cp1: 0.52, cv1: 0.8, gold: 'no', tauH: 0.8, tauC: 0.6, lambda: 0.5 },
    expect: { action: 'commit', answer: 'yes', confidence: 0.66, stage: /verif/i },
  },
  {
    label: '弱一致弃权',
    // c0 = 0.5；c1 = 0.5·0.6 + 0.5·0.5 = 0.55；一致但 max = 0.55 < 0.6
    input: { a0: 'yes', cp0: 0.4, cv0: 0.6, a1: 'yes', cp1: 0.5, cv1: 0.6, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 },
    expect: { action: 'abstain', answer: null, stage: /weak/i },
  },
  {
    label: '不一致复核提交',
    // c0 = 0.2；c1 = 0.4；yes≠no 不一致；c2 = 0.67 ≥ τc 0.6
    input: { a0: 'yes', cp0: 0.2, cv0: 0.2, a1: 'no', cp1: 0.4, cv1: 0.4, a2: 'no', c2: 0.67, gold: 'no', tauH: 0.8, tauC: 0.6, lambda: 0.5 },
    expect: { action: 'commit', answer: 'no', confidence: 0.67, stage: /reconcil/i },
  },
  {
    label: '不一致且无复核弃权',
    // c0 = 0.2；c1 = 0.4；不一致且无 (a2,c2) → 弃权
    input: { a0: 'yes', cp0: 0.2, cv0: 0.2, a1: 'no', cp1: 0.4, cv1: 0.4, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 },
    expect: { action: 'abstain', answer: null, stage: /disagree/i },
  },
  {
    label: '开放题 F1 一致提交',
    // 规范化后 'left lung' vs 'left lung base'：overlap 2，P=2/3，R=1，F1=0.8 ≥ θ 0.5；c1 = 0.5·0.60 + 0.5·0.64 = 0.62 ≥ τc 0.5
    input: { a0: 'left lung', cp0: 0.3, cv0: 0.5, a1: 'left lung base', cp1: 0.64, cv1: 0.6, gold: 'left lung base', tauH: 0.8, tauC: 0.5, lambda: 0.5, closed: false, f1Threshold: 0.5 },
    expect: { action: 'commit', answer: 'left lung base', confidence: 0.62, stage: /verif/i },
  },
  {
    label: '开放题 F1 不一致弃权',
    // 'left lung' vs 'right kidney'：F1 = 0 < 0.5 → 不一致且无复核 → 弃权
    input: { a0: 'left lung', cp0: 0.3, cv0: 0.5, a1: 'right kidney', cp1: 0.64, cv1: 0.6, gold: 'left lung', tauH: 0.8, tauC: 0.5, lambda: 0.5, closed: false, f1Threshold: 0.5 },
    expect: { action: 'abstain', answer: null, stage: /disagree/i },
  },
  {
    label: 'max 聚合在 τc=0.58 提交',
    // c0 = 0.5；c1 = 0.5·0.70 + 0.5·0.54 = 0.62；max = 0.62 ≥ 0.58
    input: { a0: 'yes', cp0: 0.4, cv0: 0.6, a1: 'yes', cp1: 0.54, cv1: 0.7, gold: 'yes', tauH: 0.8, tauC: 0.58, lambda: 0.5, mode: 'max' },
    expect: { action: 'commit', answer: 'yes', confidence: 0.62, stage: /verif/i },
  },
  {
    label: 'harmonic 聚合在 τc=0.58 弃权',
    // 同一输入，g = 2·0.5·0.62/1.12 = 0.55357… < 0.58 → 弃权（聚合方式必须真实改变门控）
    input: { a0: 'yes', cp0: 0.4, cv0: 0.6, a1: 'yes', cp1: 0.54, cv1: 0.7, gold: 'yes', tauH: 0.8, tauC: 0.58, lambda: 0.5, mode: 'harmonic' },
    expect: { action: 'abstain', answer: null, stage: /weak/i },
  },
  {
    label: 'λ=0 只用序列置信度弃权',
    // c0 = 0·0.9 + 1·0.2 = 0.2；c1 = 0·0.4 + 1·0.4 = 0.4；一致但 max = 0.4 < 0.6
    input: { a0: 'yes', cp0: 0.2, cv0: 0.9, a1: 'yes', cp1: 0.4, cv1: 0.4, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0 },
    expect: { action: 'abstain', answer: null, stage: /weak/i },
  },
  {
    label: 'λ=1 只用言语化置信度快速提交',
    // c0 = 1·0.92 + 0·0.2 = 0.92 ≥ τh
    input: { a0: 'yes', cp0: 0.2, cv0: 0.92, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 1 },
    expect: { action: 'commit', answer: 'yes', confidence: 0.92, stage: /fast/i },
  },
]

/** 由上面 commit 用例逐例推得（置信度，是否正确），用于独立核对 ECE/AURC。 */
const COMMITTED_PAIRS = [
  { confidence: 0.86, correct: 1 }, // 快速提交
  { confidence: 0.66, correct: 0 }, // 一致验证提交，答案 yes≠gold no
  { confidence: 0.67, correct: 1 }, // 不一致复核提交，no=gold no
  { confidence: 0.62, correct: 1 }, // 开放题 F1 一致提交
  { confidence: 0.62, correct: 1 }, // max 聚合提交
  { confidence: 0.92, correct: 1 }, // λ=1 快速提交
]

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查需要真实 Entry 身份')

  const service = requireService(ctx, assert)
  assert.equal(
    typeof service.evaluate,
    'function',
    '论文门控必须由真实宿主服务执行：缺少 service.evaluate(sessionId, input) 说明决策算法仍只是未执行的纯函数',
  )
  assert.equal(typeof service.summary, 'function', 'service.summary(sessionId) 必须可调用')
  assert.equal(typeof service.records, 'function', 'service.records(sessionId) 必须可调用')
  assert.equal(typeof service.reset, 'function', 'service.reset(sessionId) 必须可调用')

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '真实 DSH 会话必须可创建')
  const sessionId = session.id

  const empty = service.summary(sessionId)
  assert.equal(empty.records, 0, '新会话不应有记录')
  assert.equal(empty.ece, null, '没有提交记录时 ece 必须为 null')
  assert.equal(empty.aurc, null, '没有提交记录时 aurc 必须为 null')
  assert.equal(empty.decisions.commit, 0)
  assert.equal(empty.decisions.abstain, 0)

  // 门控：逐例输入不同的 cp/cv/答案/阈值/聚合/λ，核对返回值确实由论文公式决定。
  for (const testCase of CASES) {
    const decision = service.evaluate(sessionId, testCase.input)
    expectDecision(assert, decision, testCase.expect, testCase.label)
  }

  // 累积与汇总：决策计数与记录数必须与实际 evaluate 次数一致。
  const summary = service.summary(sessionId)
  assert.equal(summary.records, CASES.length, '每个 evaluate 必须记入一条会话记录')
  assert.equal(summary.decisions.commit, COMMITTED_PAIRS.length, 'commit 计数应与门控提交次数一致')
  assert.equal(summary.decisions.abstain, CASES.length - COMMITTED_PAIRS.length, 'abstain 计数应与门控弃权次数一致')
  if (typeof summary.views === 'number') assert.equal(summary.views, CASES.length, '每个视图答案都应被累计')
  closeTo(assert, summary.ece, expectedEce(COMMITTED_PAIRS), 'summary.ece')
  closeTo(assert, summary.aurc, expectedAurc(COMMITTED_PAIRS), 'summary.aurc')

  const records = service.records(sessionId)
  assert.equal(records.length, CASES.length, 'records 必须返回全部会话记录')
  const snapshot = service.records(sessionId)
  snapshot.push({ decision: 'commit', confidence: 1, correct: 1 })
  assert.equal(service.records(sessionId).length, CASES.length, 'records 返回值必须是快照，不能泄漏内部数组')

  // 反例：只有弃权记录的会话不得产生校准/风险数字（避免把未提交答案算进 ECE/AURC）。
  const abstainSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const abstainDecision = service.evaluate(abstainSession.id, {
    a0: 'yes', cp0: 0.1, cv0: 0.1, a1: 'no', cp1: 0.1, cv1: 0.1, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  })
  expectDecision(assert, abstainDecision, { action: 'abstain', answer: null, stage: /disagree/i }, '仅弃权会话')
  const abstainSummary = service.summary(abstainSession.id)
  assert.equal(abstainSummary.records, 1)
  assert.equal(abstainSummary.decisions.commit, 0)
  assert.equal(abstainSummary.decisions.abstain, 1)
  assert.equal(abstainSummary.ece, null, '只有弃权记录时 ece 必须为 null')
  assert.equal(abstainSummary.aurc, null, '只有弃权记录时 aurc 必须为 null')

  // 会话隔离：另一会话的评估不得影响第一个会话。
  assert.equal(service.summary(sessionId).records, CASES.length, '会话记录必须相互隔离')

  // 真实宿主事件：真实用户消息（surface-eligible）进入会话，但不得被伪造成视图/决策计数。
  session.append(
    'user/message',
    { id: globalThis.crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: '请复核全片与放大视图的答案一致性。' }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  )
  const afterEvent = service.summary(sessionId)
  assert.equal(afterEvent.records, CASES.length, '普通聊天事件不得增加评估记录')
  assert.equal(afterEvent.decisions.commit, COMMITTED_PAIRS.length, '普通聊天事件不得伪造 commit 决策')
  assert.equal(afterEvent.decisions.abstain, CASES.length - COMMITTED_PAIRS.length, '普通聊天事件不得伪造 abstain 决策')
  closeTo(assert, afterEvent.ece, expectedEce(COMMITTED_PAIRS), '真实事件后的 summary.ece')

  // 边界：非法输入必须被拒绝（抛错），且不能静默写进任何会话。
  assert.throws(() => service.evaluate('', CASES[0].input), '缺少 sessionId 的调用必须被拒绝')
  assert.throws(
    () => service.evaluate(sessionId, { a0: 'yes', cp0: 1.5, cv0: 0.5, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 }),
    '越界置信度必须被拒绝',
  )
  assert.equal(service.summary(sessionId).records, CASES.length, '被拒绝的非法调用不得写入记录')

  // reset 只清空指定会话。
  service.reset(sessionId)
  assert.equal(service.summary(sessionId).records, 0, 'reset 后记录必须清空')
  assert.equal(service.summary(sessionId).ece, null, 'reset 后 ece 必须回到 null')
  assert.equal(service.summary(abstainSession.id).records, 1, 'reset 不得影响其他会话')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查需要真实 Entry 身份')
  const service = requireService(ctx, assert)
  assert.equal(typeof service.evaluate, 'function', '集成回合必须通过真实服务执行门控')

  const lambda = 0.5
  const tauH = 0.9
  const tauC = 0.6
  let firstSessionId = null
  let firstSummary = null

  // 阶段 1：真实 Agent 回合给出两个视图的 cp/cv 且跨视图一致 → 服务应验证后提交。
  const consistentText = '全片：答案 yes，cp 0.80，cv 0.90；放大：答案 yes，cp 0.60，cv 0.70；门控：一致。'
  await runTask({
    prompt: 'EVADE 复核：报告全片视图与放大视图的答案、cp、cv 和门控结论。',
    responses: [consistentText],
    before(agent) {
      assert.ok(typeof agent.id === 'string' && agent.id.length > 0, '真实 Agent 必须带有会话身份')
      firstSessionId = agent.id
      const initial = service.summary(firstSessionId)
      assert.equal(initial.records, 0, '真实新会话在回合开始前不应有评估记录')
    },
    after(agent, { requests, events }) {
      assert.equal(agent.id, firstSessionId, '同一真实 Agent 会话必须贯穿整个回合')
      const requestLines = requestText(requests[0]).split('\n')
      assert.ok(
        requestLines.some((line) => line.includes('全片视图与放大视图')),
        '真实模型请求必须包含任务输入文本',
      )
      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, '真实回合必须产生 assistant/message 事件')
      const assistantText = assistantEvents.map((event) => messageText(event.data && event.data.message)).join('\n')
      assert.ok(assistantText.includes('cp 0.80'), '真实回合的助手正文必须包含视图置信度，实际：' + assistantText.slice(0, 200))

      // 从真实回写的事件正文取门控输入（不读 responses 预写分支），再交给真实服务执行论文门控。
      const answers = [...assistantText.matchAll(/答案\s*([a-zA-Z]+)/gu)].map((match) => match[1].toLowerCase())
      const cps = [...assistantText.matchAll(/cp\s*(0\.\d+)/gu)].map((match) => Number(match[1]))
      const cvs = [...assistantText.matchAll(/cv\s*(0\.\d+)/gu)].map((match) => Number(match[1]))
      assert.equal(answers.length, 2, '真实回合正文必须报告两个视图答案')
      assert.equal(cps.length, 2, '真实回合正文必须报告两个视图的 cp')
      assert.equal(cvs.length, 2, '真实回合正文必须报告两个视图的 cv')

      const decision = service.evaluate(firstSessionId, {
        a0: answers[0], cp0: cps[0], cv0: cvs[0], a1: answers[1], cp1: cps[1], cv1: cvs[1],
        gold: 'yes', tauH, tauC, lambda,
      })
      // c0 = 0.5·0.8 + 0.5·0.9 = 0.85 < τh 0.9 → 放大；c1 = 0.65；一致，max = 0.85 ≥ τc 0.6
      expectDecision(assert, decision, { action: 'commit', answer: 'yes', confidence: 0.85, stage: /verif/i }, '真实回合一致视图')
      firstSummary = service.summary(firstSessionId)
      assert.equal(firstSummary.records, 1, '真实回合的门控决策必须回写到会话记录')
      assert.equal(firstSummary.decisions.commit, 1)
      closeTo(assert, firstSummary.ece, 0.15, '真实回合提交后的 ece')
      closeTo(assert, firstSummary.aurc, 0, '真实回合提交后的 aurc')
    },
  })

  // 阶段 2：另一个真实回合视图冲突且无复核 → 门控弃权，反馈状态必须与阶段 1 不同。
  const conflictingText = '全片：答案 yes，cp 0.40，cv 0.60；放大：答案 no，cp 0.35，cv 0.45；门控：冲突，弃权。'
  await runTask({
    prompt: 'EVADE 复核：全片与放大视图答案冲突，请给出弃权判断。',
    responses: [conflictingText],
    before(agent) {
      assert.ok(typeof agent.id === 'string' && agent.id.length > 0)
      assert.equal(service.summary(agent.id).records, 0, '第二阶段是独立真实会话')
    },
    after(agent, { requests, events }) {
      const requestLines = requestText(requests[0]).split('\n')
      assert.ok(
        requestLines.some((line) => line.includes('请给出弃权判断')),
        '第二阶段真实模型请求必须包含该阶段任务文本',
      )
      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, '第二阶段真实回合必须产生 assistant/message 事件')
      const assistantText = assistantEvents.map((event) => messageText(event.data && event.data.message)).join('\n')
      assert.ok(assistantText.includes('cp 0.40'), '第二阶段助手正文必须包含冲突视图的置信度')

      const answers = [...assistantText.matchAll(/答案\s*([a-zA-Z]+)/gu)].map((match) => match[1].toLowerCase())
      const cps = [...assistantText.matchAll(/cp\s*(0\.\d+)/gu)].map((match) => Number(match[1]))
      const cvs = [...assistantText.matchAll(/cv\s*(0\.\d+)/gu)].map((match) => Number(match[1]))
      assert.equal(answers.length, 2)
      assert.equal(cps.length, 2)
      assert.equal(cvs.length, 2)

      const decision = service.evaluate(agent.id, {
        a0: answers[0], cp0: cps[0], cv0: cvs[0], a1: answers[1], cp1: cps[1], cv1: cvs[1],
        gold: 'yes', tauH, tauC, lambda,
      })
      // c0 = 0.5·0.6 + 0.5·0.4 = 0.5；c1 = 0.5·0.45 + 0.5·0.35 = 0.4；yes≠no 不一致且无复核 → 弃权
      expectDecision(assert, decision, { action: 'abstain', answer: null, stage: /disagree/i }, '真实回合冲突视图')
      const summary = service.summary(agent.id)
      assert.equal(summary.records, 1)
      assert.equal(summary.decisions.commit, 0)
      assert.equal(summary.decisions.abstain, 1)
      assert.equal(summary.ece, null, '冲突弃权回合不得产生校准数字')
      assert.equal(summary.aurc, null, '冲突弃权回合不得产生 AURC')

      // 反馈必须逐会话隔离且随真实回合内容变化（阶段 1 仍是提交 + ECE 0.15）。
      const earlier = service.summary(firstSessionId)
      assert.equal(earlier.records, 1, '第一阶段会话记录不得被第二阶段覆盖或串扰')
      assert.equal(earlier.decisions.commit, 1)
      closeTo(assert, earlier.ece, 0.15, '第一阶段反馈在第二阶段后仍可读取')
      assert.notEqual(firstSummary.ece, summary.ece, '不同真实回合状态必须产生不同的评价反馈')
    },
  })
}