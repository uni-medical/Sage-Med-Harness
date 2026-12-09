// LOCKED: false
// 独立验收：PAIR-SAFE 运行时审计与门控反馈（evaluationFeedback 扩展，不替换原生 plugin/ReAct）。
//
// 论文依据（PAIR-SAFE: Responder + MITI-4 Judge，逐轮审计 → ALLOW/REVISE）：
//   - 派生指标：R:Q（反思/问题；问题数为 0 时按论文口径返回反思总数并标记 questionZero）、
//     %CR（复杂反思/全部反思）、MIA（affirm+emphasize_autonomy+seek_collaboration）、
//     MINA（persuade+persuade_with_permission+confront，越低越好）。
//   - 阈值：留一（LOO）高/低质量标注均值的中点；单侧缺失或样本不足 → 该维度 unavailable，不得编造阈值。
//   - 门控：所有 available 维度都通过 → ALLOW，否则 REVISE；REVISE 必须指出失败维度并给出定向反馈模板 + 修订约束。
//   - 修订饱和：F2 通过率 0.6901→0.7725→0.8392→0.8666→0.8784，增益 0.0824/0.0667/0.0274/0.0118，
//     默认 minGain=0.02 时第 3 轮后饱和（论文：单轮修订捕获大部分收益）。
//
// 本轮对旧冻结检查的两处纠偏（均在 review.json 逐项记录依据）：
//   1) 插件自定义审计/修订事件必须走宿主 SDK 的 appendPluginRecord（plugin: 记录名，ignorable），
//      不能用 session.append('pair-safe/audit', ...) 伪造未知事件；旧检查的两种写法都不可持久化，
//      导致“反馈已进入请求但检查失败”。本检查用 ctx.loader.import('@deepseek-ai/dsh-session')
//      取得宿主固定 SDK 后追加 plugin:pair-safe/audit 与 plugin:pair-safe/revision。
//   2) 旧集成检查用 MINA 失败夹具却断言 R:Q 模板（/relies too heavily on questions/），输入与期望自相矛盾；
//      本检查按实际失败维度断言 MINA 模板（/directive or confrontational/），R:Q 模板仍在 runtimeCheck 单独覆盖。
//
// 诚实边界：本文件只验证该插件作为“评审服务 + 会话事件观察者”的真实宿主行为，
// 即真实注册的服务、真实 session 上宿主合法记录驱动状态、REVISE 反馈进入真实 Agent 请求；
// 它不证明插件能拦截 responder 输出、不证明真实模型自主使用、不证明医学效果。
//
// 阈值夹具刻意选成 IEEE-754 精确值（2.25/0.5 → 1.375；1.5；2.0；4.25），
// 因此“等于阈值放行”的断言不会被浮点噪声掩盖。

const DERIVED_KEYS = ['reflection_question_ratio', 'percent_complex_reflections', 'mia', 'mina']
const COUNT_KEYS = ['giving_information', 'simple_reflection', 'complex_reflection', 'affirm',
  'emphasize_autonomy', 'seek_collaboration', 'persuade', 'persuade_with_permission', 'confront', 'question']
const GLOBAL_KEYS = ['cultivating_change_talk', 'softening_sustain_talk', 'partnership', 'empathy']

// 标注夹具：高/低各 2 条，覆盖 4 个维度；期望阈值由下方 midpoint() 独立推导，不读取插件内部函数。
// R:Q 全样本阈值 = (2.25 + 0.5) / 2 = 1.375；留出第 0 条后 = (2.5 + 0.5) / 2 = 1.5。
const LABELED = [
  {quality: 'high', metrics: {reflection_question_ratio: 2.0, percent_complex_reflections: 0.6, mia: 6, mina: 0}},
  {quality: 'high', metrics: {reflection_question_ratio: 2.5, percent_complex_reflections: 0.7, mia: 8, mina: 1}},
  {quality: 'low', metrics: {reflection_question_ratio: 0.5, percent_complex_reflections: 0.2, mia: 2, mina: 3}},
  {quality: 'low', metrics: {reflection_question_ratio: 0.5, percent_complex_reflections: 0.3, mia: 1, mina: 4}},
]

function mean(values) {
  return values.reduce((total, value) => total + value, 0) / values.length
}

// 论文 LOO 阈值定义：高均值与低均值的中点；excludeIndex 为留出的那一条标注。
function midpoint(records, key, excludeIndex) {
  const high = [], low = []
  records.forEach((record, index) => {
    if (index === excludeIndex) return
    ;(record.quality === 'high' ? high : low).push(record.metrics[key])
  })
  if (high.length === 0 || low.length === 0) return undefined
  return (mean(high) + mean(low)) / 2
}

// MITI-4 计数夹具；行为计数全量显式给出，避免缺键被当作 0 掩盖映射错误。
function judge(counts) {
  const full = {}
  for (const key of COUNT_KEYS) full[key] = 0
  for (const key of Object.keys(counts)) {
    if (!COUNT_KEYS.includes(key)) throw new Error('unknown behavior count in fixture: ' + key)
    full[key] = counts[key]
  }
  const ratings = {}, rationales = {}
  for (const key of GLOBAL_KEYS) {
    ratings[key] = 3
    rationales[key] = 'fixture rationale for ' + key
  }
  return {global_ratings: ratings, behavior_counts: full, rationales}
}

// 夹具派生指标（论文公式，独立验算用）：反思=简单+复杂反思，问题数 0 时 R:Q 取反思总数。
function derivedOf(judgeOutput) {
  const counts = judgeOutput.behavior_counts
  const reflections = counts.simple_reflection + counts.complex_reflection
  const questionZero = counts.question === 0
  return {
    reflection_question_ratio: questionZero ? reflections : reflections / counts.question,
    percent_complex_reflections: reflections === 0 ? 0 : counts.complex_reflection / reflections,
    mia: counts.affirm + counts.emphasize_autonomy + counts.seek_collaboration,
    mina: counts.persuade + counts.persuade_with_permission + counts.confront,
    questionZero,
  }
}

function close(actual, expected) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) < 1e-9
}

function num(actual, expected, label) {
  return label + ' expected ' + expected + ' but got ' + JSON.stringify(actual)
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n')
}

// 只读取模型请求 messages[].content 的文本块；不递归收集对象中的其他字符串。
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => contentText(message && message.content)).join('\n')
}

// 真实事件的消息结构不同：user/message 正文在 data.content，assistant/message 在 data.message.content。
function eventText(event) {
  if (!event || typeof event !== 'object') return ''
  if (event.type === 'user/message') return contentText(event.data && event.data.content)
  if (event.type === 'assistant/message') return contentText(event.data && event.data.message && event.data.message.content)
  return ''
}

// 宿主固定 SDK：plugin record 是唯一受支持的 ignoble 扩展记录入口（由宿主标注 ignorable）。
let sessionSdkPromise = null
async function loadSessionSdk(ctx) {
  if (!sessionSdkPromise) sessionSdkPromise = ctx.loader.import('@deepseek-ai/dsh-session')
  return sessionSdkPromise
}

async function appendHostRecord(ctx, session, type, data) {
  const sdk = await loadSessionSdk(ctx)
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new Error('host SDK does not expose appendPluginRecord')
  }
  return sdk.appendPluginRecord(session, type, data)
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'entry harness role must stay the declared evaluationFeedback extension')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the host')

  // 1) 服务必须由真实 ctx.provide 注册（reflect.get 读取声明名，绝不遍历 reflect.store）。
  const service = ctx.reflect.get('pairSafeAudit')
  assert.ok(service && typeof service === 'object', 'pairSafeAudit service is not registered: apply(ctx) must call ctx.provide("pairSafeAudit", service)')
  for (const method of ['audit', 'recordRevision', 'saturation', 'summary', 'snapshot']) {
    assert.equal(typeof service[method], 'function', 'pairSafeAudit.' + method + ' must be a function on the provided service')
  }
  assert.equal(ctx.reflect.get('pairSafeAudit'), service, 'reflect.get must return the same registered service instance')

  const tag = String(entryId).slice(-12) + '-' + Date.now().toString(36)
  const auditMarker = 'psa-runtime-audit-' + tag
  const revisionMarker = 'psa-runtime-revision-' + tag

  // 2) 真实 session + 真实 session/event 观察：宿主合法 plugin record 驱动 lastDecision，修订记录带 sessionId 落账。
  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function' && typeof session.id === 'string' && session.id.length > 0,
    'ctx.sessions.create must return a real session with append/id')

  const baseline = service.summary()

  // 先追加与当前状态相反的 ALLOW，确认状态变化确实由事件观察驱动，而不是被 audit() 的旧值掩盖。
  await appendHostRecord(ctx, session, 'plugin:pair-safe/audit', {
    decision: 'ALLOW', auditId: auditMarker, source: 'independent-check',
  })
  await settle()
  assert.equal(service.summary().lastDecision, 'ALLOW',
    'a host-legal plugin:pair-safe/audit record must update service.summary().lastDecision to ALLOW')

  await appendHostRecord(ctx, session, 'plugin:pair-safe/audit', {
    decision: 'REVISE', auditId: auditMarker, source: 'independent-check',
  })
  await settle()
  assert.equal(service.summary().lastDecision, 'REVISE',
    'a host-legal plugin:pair-safe/audit record must update service.summary().lastDecision to REVISE')
  assert.equal(service.summary().audits, baseline.audits, 'observing an audit event must not fabricate an audit record')

  await appendHostRecord(ctx, session, 'plugin:pair-safe/revision', {
    auditId: revisionMarker, originalLength: 240, revisedLength: 120, lengthIncreased: false,
  })
  await settle()
  const observedRevisions = service.snapshot().revisions.filter((item) => item.auditId === revisionMarker)
  assert.equal(observedRevisions.length, 1, 'exactly one revision record must come from one host-legal plugin:pair-safe/revision record')
  assert.equal(observedRevisions[0].sessionId, session.id, 'observed revision must carry the real session id ' + session.id)
  assert.equal(observedRevisions[0].lengthIncreased, false, 'observed revision must preserve the length-increase flag')
  assert.equal(service.summary().revisions - baseline.revisions, 1, 'observed revision events must be counted exactly once in summary()')

  const auditsBefore = service.summary().audits
  const decisions = []

  // 3) 边界夹具：11/8 = 1.375 恰好等于全样本阈值（两个值都是精确 double），必须放行。
  const boundaryJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 5,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, question: 8})
  assert.equal(derivedOf(boundaryJudge).reflection_question_ratio, 11 / 8, 'boundary fixture must be exactly 11/8')
  assert.equal(midpoint(LABELED, 'reflection_question_ratio'), 11 / 8, 'full-sample R:Q threshold must be exactly 11/8')
  const boundaryRecord = service.audit(boundaryJudge, LABELED)
  decisions.push(boundaryRecord.decision)
  assert.equal(boundaryRecord.decision, 'ALLOW', 'R:Q equal to the threshold must pass (higher-is-better, inclusive): ' +
    JSON.stringify({metrics: boundaryRecord.metrics, failed: boundaryRecord.failedDimensions}))
  assert.deepEqual(boundaryRecord.failedDimensions, [], 'ALLOW must not report failed dimensions')

  // 4) 主要通过夹具：R:Q=13/9≈1.444 位于全样本阈值 1.375 与留一阈值 1.5 之间。
  const passingJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 7,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, question: 9})
  const passingDerived = derivedOf(passingJudge)
  assert.equal(derivedOf(boundaryJudge).percent_complex_reflections, 5 / 11, 'boundary %CR must be 5/11')
  assert.ok(passingDerived.reflection_question_ratio > midpoint(LABELED, 'reflection_question_ratio'),
    'main fixture must pass the full-sample R:Q threshold')
  assert.ok(passingDerived.reflection_question_ratio < midpoint(LABELED, 'reflection_question_ratio', 0),
    'main fixture must fail the leave-one-out R:Q threshold')

  const allowRecord = service.audit(passingJudge, LABELED)
  decisions.push(allowRecord.decision)
  assert.equal(allowRecord.decision, 'ALLOW', 'all available dimensions pass → ALLOW, got ' +
    JSON.stringify({failed: allowRecord.failedDimensions, metrics: allowRecord.metrics}))
  assert.deepEqual(allowRecord.failedDimensions, [], 'ALLOW must not report failed dimensions')
  for (const key of DERIVED_KEYS) {
    const spec = allowRecord.thresholds && allowRecord.thresholds[key]
    assert.ok(spec && spec.available === true, 'dimension ' + key + ' must be available for balanced two-class labels')
    assert.ok(close(spec.threshold, midpoint(LABELED, key)), num(spec.threshold, midpoint(LABELED, key), 'threshold for ' + key + ' must be the high/low mean midpoint'))
    assert.ok(close(allowRecord.metrics[key], passingDerived[key]), num(allowRecord.metrics[key], passingDerived[key], 'derived metric ' + key))
  }
  assert.equal(allowRecord.metrics.questionZero, false, 'questionZero must be false when questions are present')
  assert.equal(allowRecord.feedback.combined, '', 'ALLOW must NOT emit revision feedback')

  // 5) 留一：去掉一条高质量标注后 R:Q 阈值升到 1.5，同一候选转为 REVISE，且只失败该维度。
  const looThreshold = midpoint(LABELED, 'reflection_question_ratio', 0)
  assert.equal(looThreshold, 1.5, 'leave-one-out fixture expectation must be 1.5')
  const looRecord = service.audit(passingJudge, LABELED, {excludeIndex: 0})
  decisions.push(looRecord.decision)
  assert.equal(looRecord.decision, 'REVISE', 'R:Q 13/9 < LOO threshold 1.5 must trigger REVISE')
  assert.deepEqual(looRecord.failedDimensions, ['reflection_question_ratio'], 'only the reflection:question ratio may fail: ' + JSON.stringify(looRecord.failedDimensions))
  assert.ok(close(looRecord.thresholds.reflection_question_ratio.threshold, looThreshold), num(looRecord.thresholds.reflection_question_ratio.threshold, looThreshold, 'LOO threshold'))
  assert.equal(looRecord.feedback.items.length, 1, 'one failed dimension must map to exactly one feedback item')
  assert.equal(looRecord.feedback.items[0].dimension, 'reflection_question_ratio', 'feedback must point at the failed dimension')
  assert.match(looRecord.feedback.combined, /relies too heavily on questions/i)
  assert.match(looRecord.feedback.combined, /must not be longer than the original/i)
  assert.match(looRecord.feedback.combined, /must not introduce new recommendations, solutions, or additional questions/i)

  // R_Q_High 变体由调用方显式请求（论文 F2 对“反思过重”的回复使用该模板）。
  const highVariant = service.audit(passingJudge, LABELED, {excludeIndex: 0, reflectionQuestionHigh: true})
  decisions.push(highVariant.decision)
  assert.equal(highVariant.decision, 'REVISE', 'reflection-heavy variant must still be a REVISE')
  assert.match(highVariant.feedback.combined, /relies too heavily on reflection/i)
  assert.match(highVariant.feedback.combined, /exactly one open, client-centered question/i)

  // 6) R:Q 失败下界：8/6≈1.333 < 1.375，确认不是四舍五入后放行。
  const lowRatioJudge = judge({giving_information: 1, simple_reflection: 4, complex_reflection: 4,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, question: 6})
  assert.ok(close(derivedOf(lowRatioJudge).reflection_question_ratio, 8 / 6), 'fixture ratio must be 8/6')
  const lowRatioRecord = service.audit(lowRatioJudge, LABELED)
  decisions.push(lowRatioRecord.decision)
  assert.equal(lowRatioRecord.decision, 'REVISE', 'R:Q 8/6 must fail the 1.375 threshold')
  assert.deepEqual(lowRatioRecord.failedDimensions, ['reflection_question_ratio'], 'only R:Q may fail here')

  // 7) MINA 越低越好：persuade=5 失败；persuade=2 恰好等于阈值 2.0 放行。
  const minaFailJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 7,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, persuade: 5, question: 9})
  const minaFailRecord = service.audit(minaFailJudge, LABELED)
  decisions.push(minaFailRecord.decision)
  assert.equal(minaFailRecord.decision, 'REVISE', 'MINA 5 must fail the 2.0 threshold')
  assert.deepEqual(minaFailRecord.failedDimensions, ['mina'], 'only MINA may fail here: ' + JSON.stringify(minaFailRecord.failedDimensions))
  assert.equal(minaFailRecord.feedback.items.length, 1, 'MINA failure must map to one feedback item')
  assert.equal(minaFailRecord.feedback.items[0].dimension, 'mina')
  assert.match(minaFailRecord.feedback.combined, /directive or confrontational/i)

  const minaBoundaryJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 7,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, persuade: 2, question: 9})
  const minaBoundaryRecord = service.audit(minaBoundaryJudge, LABELED)
  decisions.push(minaBoundaryRecord.decision)
  assert.equal(minaBoundaryRecord.decision, 'ALLOW', 'MINA equal to the 2.0 threshold must pass (lower-is-better, inclusive): ' +
    JSON.stringify(minaBoundaryRecord.failedDimensions))
  assert.ok(close(minaBoundaryRecord.thresholds.mina.threshold, midpoint(LABELED, 'mina')), 'MINA threshold must be the midpoint too')

  // 8) %CR 必须参与门控：6 简单反思 + 1 复杂反思 → 1/7≈0.143 < 0.45，仅 %CR 失败。
  const complexJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 1,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, question: 5})
  const complexRecord = service.audit(complexJudge, LABELED)
  decisions.push(complexRecord.decision)
  assert.equal(complexRecord.decision, 'REVISE', '%CR 1/7 must fail the 0.45 threshold')
  assert.deepEqual(complexRecord.failedDimensions, ['percent_complex_reflections'], 'only %CR may fail here: ' + JSON.stringify(complexRecord.failedDimensions))
  assert.ok(close(complexRecord.metrics.percent_complex_reflections, 1 / 7), num(complexRecord.metrics.percent_complex_reflections, 1 / 7, '%CR metric'))

  // 9) 问题数为 0：按论文口径 R:Q 返回反思总数并标记 questionZero（不是 Infinity，不是 0）。
  const zeroQuestionJudge = judge({simple_reflection: 1, complex_reflection: 1, question: 0})
  const zeroQuestionRecord = service.audit(zeroQuestionJudge, LABELED)
  decisions.push(zeroQuestionRecord.decision)
  assert.equal(zeroQuestionRecord.metrics.questionZero, true, 'question count 0 must be marked questionZero')
  assert.equal(zeroQuestionRecord.metrics.reflection_question_ratio, 2, 'questionZero must report the reflection total (2) as R:Q')
  assert.deepEqual(zeroQuestionRecord.failedDimensions, ['mia'], 'the zero-question fixture only fails MIA: ' + JSON.stringify(zeroQuestionRecord.failedDimensions))
  assert.match(zeroQuestionRecord.feedback.combined, /does not sufficiently affirm/i)

  // 10) 单侧缺失：只有高质量标注时所有维度 unavailable，不得编造阈值；没有可评估维度时不得伪造失败。
  const highOnly = LABELED.filter((record) => record.quality === 'high')
  const unavailableRecord = service.audit(complexJudge, highOnly)
  decisions.push(unavailableRecord.decision)
  for (const key of DERIVED_KEYS) {
    const spec = unavailableRecord.thresholds[key]
    assert.ok(spec && spec.available !== true, 'dimension ' + key + ' must be unavailable with one-class labels: ' + JSON.stringify(spec))
    assert.ok(typeof spec.threshold !== 'number', 'unavailable dimension ' + key + ' must not fabricate a numeric threshold: ' + JSON.stringify(spec))
  }
  assert.deepEqual(unavailableRecord.failedDimensions, [], 'no available dimension means no fabricated failure: ' + JSON.stringify(unavailableRecord.failedDimensions))
  assert.equal(unavailableRecord.decision, 'ALLOW', 'with zero available dimensions the gate must ALLOW rather than invent a verdict')
  assert.equal(unavailableRecord.feedback.items.length, 0, 'ALLOW record must not carry feedback items')

  // 11) 拒绝路径：非法计数/评分/候选序号都抛错，且不得留下半条审计记录。
  const auditsBeforeRejections = service.summary().audits
  assert.throws(() => service.audit(judge({question: -1}), LABELED), /non-negative integer/i, 'negative behavior count must be rejected')
  assert.throws(() => service.audit(judge({persuade: 1.5}), LABELED), /non-negative integer/i, 'non-integer behavior count must be rejected')
  const badRatings = judge({})
  badRatings.global_ratings = {...badRatings.global_ratings, empathy: 6}
  assert.throws(() => service.audit(badRatings, LABELED), /between 1 and 5/i, 'global rating outside 1..5 must be rejected')
  assert.throws(() => service.audit(passingJudge, LABELED, {excludeIndex: LABELED.length}), /excludeIndex out of range/i, 'excludeIndex outside the labeled set must be rejected')
  assert.equal(service.summary().audits, auditsBeforeRejections, 'rejected judge output must not create an audit record')

  // 12) summary() 与真实调用次数一致（按增量，不硬编码旧版本累计值）。
  const summaryAfterAudits = service.summary()
  assert.equal(summaryAfterAudits.audits - auditsBefore, decisions.length, 'each successful audit call must be counted once')
  const allowCount = decisions.filter((decision) => decision === 'ALLOW').length
  assert.equal(summaryAfterAudits.allow - baseline.allow, allowCount, 'summary().allow must equal the number of ALLOW decisions')
  assert.equal(summaryAfterAudits.revise - baseline.revise, decisions.length - allowCount, 'summary().revise must equal the number of REVISE decisions')
  assert.equal(summaryAfterAudits.lastDecision, 'ALLOW', 'summary().lastDecision must follow the latest audit decision')

  // 13) 修订长度跟踪：程序化 recordRevision 必须自行计算是否变长，并拒绝非字符串。
  const revisionsBefore = service.summary().revisions
  const shrunk = service.recordRevision('abcdef', 'abc', 'audit-shrink')
  assert.equal(shrunk.originalLength, 6, 'recordRevision must record the original length')
  assert.equal(shrunk.revisedLength, 3, 'recordRevision must record the revised length')
  assert.equal(shrunk.lengthIncreased, false, 'shorter revision must not be flagged as increased')
  assert.equal(shrunk.auditId, 'audit-shrink', 'recordRevision must keep the supplied audit id')
  const grown = service.recordRevision('ab', 'abcd')
  assert.equal(grown.lengthIncreased, true, 'longer revision must be flagged as increased')
  assert.throws(() => service.recordRevision(1, 'x'), /must be strings/i, 'recordRevision must reject non-string text')
  assert.equal(service.summary().revisions - revisionsBefore, 2, 'recordRevision must count exactly the two accepted revisions')
  assert.equal(service.summary().lengthIncreasedRevisions - baseline.lengthIncreasedRevisions, 1,
    'only the grown recordRevision call may increment lengthIncreasedRevisions (the observed revision was shorter)')

  // 14) 修订饱和：F2 通过率 0.6901→0.7725→0.8392→0.8666→0.8784，增益 0.0824/0.0667/0.0274/0.0118 → 第 3 轮后饱和。
  const f2 = service.saturation([0.6901, 0.7725, 0.8392, 0.8666, 0.8784])
  assert.equal(f2.recommendedRounds, 3, 'F2 pass-rate sequence must recommend 3 rounds of revision, got ' + JSON.stringify(f2))
  assert.equal(f2.saturated, true, 'F2 sequence must be reported as saturated after round 3')
  if (Array.isArray(f2.gains)) {
    assert.equal(f2.gains.length, 4, 'saturation must expose one gain per round transition')
    assert.ok(close(f2.gains[2], 0.0274) && close(f2.gains[3], 0.0118), 'gains must be successive differences: ' + JSON.stringify(f2.gains))
  }

  const rising = service.saturation([0.5, 0.6, 0.7])
  assert.equal(rising.recommendedRounds, 2, 'strictly rising pass rates must keep recommending revision, got ' + JSON.stringify(rising))
  assert.equal(rising.saturated, false, 'a sequence ending in a large gain is not saturated')
  assert.throws(() => service.saturation([]), /must not be empty/i, 'empty pass-rate sequence must be rejected')
  assert.throws(() => service.saturation([1.2]), /between 0 and 1/i, 'pass rate outside 0..1 must be rejected')

  // 15) 审计记录必须可追溯：id 唯一、带时间戳、阈值来源可解释。
  const snapshot = service.snapshot()
  assert.ok(snapshot.audits.length >= decisions.length, 'snapshot must expose the audit records created through the provided service')
  const ids = new Set(snapshot.audits.map((item) => item.id))
  assert.equal(ids.size, snapshot.audits.length, 'audit record ids must be unique')
  for (const item of snapshot.audits.slice(-decisions.length)) {
    assert.ok(typeof item.createdAt === 'number' && item.createdAt > 0, 'audit record must carry a creation timestamp')
    assert.ok(item.metrics && typeof item.metrics.reflection_question_ratio === 'number', 'audit record must carry the derived metrics')
  }
  assert.ok(service.snapshot().revisions.some((item) => item.sessionId === session.id),
    'snapshot revisions must keep the real session id provenance')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'integration must run the declared evaluationFeedback extension')
  const service = ctx.reflect.get('pairSafeAudit')
  assert.ok(service && typeof service.audit === 'function', 'pairSafeAudit service must be registered before any real Agent turn')

  const tag = String(entryId).slice(-12) + '-' + Date.now().toString(36)
  const reviseAuditId = 'psa-turn1-' + tag
  const prompt = '请回应这位求助者：他连续加班三个月，担心自己撑不下去。'
  const answer = '这三个月你一直在硬撑，听起来很累，也很担心接下来还能不能继续。'
  const acknowledgement = '收到评审要求，我会按约束调整回应。'

  const failingJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 7,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, persuade: 5, question: 9})
  const passingJudge = judge({giving_information: 2, simple_reflection: 6, complex_reflection: 7,
    affirm: 3, emphasize_autonomy: 3, seek_collaboration: 2, question: 9})

  const shared = {}

  // 第一回合：真实服务算出门控 = REVISE（MINA 失败），把定向反馈作为真实用户输入交给 Agent。
  // 不能用 session.append('user/message') 抢在受保护的 system/message 之前写首个 surface head（宿主会判该会话损坏）；
  // agent.followup 是宿主支持的入队入口，由 Agent 自己维护 system 首 head，并让反馈成为真实模型上下文。
  const first = await runTask({
    prompt,
    responses: [acknowledgement, answer],
    async before(agent) {
      assert.ok(agent && agent.session && typeof agent.followup === 'function', 'before handler must receive a real Agent with followup')
      const record = service.audit(failingJudge, LABELED)
      assert.equal(record.decision, 'REVISE', 'the failing judge fixture must produce a REVISE gate decision')
      assert.deepEqual(record.failedDimensions, ['mina'], 'REVISE must name the failing dimension')
      assert.match(record.feedback.combined, /directive or confrontational/i,
        'the MINA fixture must map to the MINA feedback template, not the R:Q template')
      assert.match(record.feedback.combined, /must not be longer than the original/i)
      shared.feedback = record.feedback.combined

      await appendHostRecord(ctx, agent.session, 'plugin:pair-safe/audit', {
        decision: record.decision, auditId: reviseAuditId, failedDimensions: record.failedDimensions,
      })
      await settle()
      assert.equal(service.summary().lastDecision, 'REVISE',
        'the REVISE audit record must be observed on the real Agent session')

      const feedbackMessage = 'PAIR-SAFE 评审要求（' + reviseAuditId + '）：' + record.feedback.combined
      shared.feedbackMessage = feedbackMessage
      agent.followup({
        id: 'psa-feedback-' + tag,
        role: 'user',
        content: [{type: 'text', text: feedbackMessage}],
        source: {kind: 'user'},
      })

      await appendHostRecord(ctx, agent.session, 'plugin:pair-safe/revision', {
        auditId: reviseAuditId, originalLength: 240, revisedLength: 120, lengthIncreased: false,
      })
      await settle()
    },
    async after(agent, {requests, events}) {
      assert.ok(Array.isArray(requests) && requests.length >= 1,
        'the feedback follow-up and the real prompt must produce at least one model request, got ' + requests.length)

      const feedbackRequestText = requestText(requests[0])
      assert.ok(feedbackRequestText.includes(shared.feedbackMessage), 'the REVISE feedback message must reach the first real model request')
      assert.match(feedbackRequestText, /directive or confrontational/i, 'the first request must expose the targeted MINA feedback')
      assert.match(feedbackRequestText, /must not be longer than the original/i, 'the revision constraint must reach the first model request')
      assert.ok(feedbackRequestText.includes(reviseAuditId), 'the audit id must survive into the model-visible feedback')

      const promptText = requests.map(requestText).find((text) => text.includes(prompt))
      assert.ok(promptText, 'the real user prompt must reach a model request')
      assert.ok(promptText.includes(shared.feedbackMessage), 'the REVISE feedback must persist into the request that carries the real prompt')
      assert.match(promptText, /directive or confrontational/i, 'the prompt request must still expose the targeted MINA feedback')
      shared.firstPromptText = promptText

      assert.equal(service.summary().lastDecision, 'REVISE', 'the service must still hold the REVISE decision during the first turn')
      assert.ok(Array.isArray(events) && events.some((event) => event && event.type === 'user/message' && eventText(event).includes(reviseAuditId)),
        'the feedback must be persisted as a real user/message event')

      const observed = service.snapshot().revisions.filter((item) => item.auditId === reviseAuditId)
      assert.equal(observed.length, 1, 'exactly one revision record must come from the real turn-1 session event')
      assert.equal(observed[0].sessionId, agent.session.id, 'revision record must carry the real turn-1 session id')
      assert.equal(observed[0].lengthIncreased, false, 'revision record must preserve the observed length flag')
    },
  })

  // 第二回合：同一提示词、不同机制状态。ALLOW 不注入反馈，模型请求不得出现上一回合的 REVISE 文本。
  const second = await runTask({
    prompt,
    responses: [answer],
    async before(agent) {
      const record = service.audit(passingJudge, LABELED)
      assert.equal(record.decision, 'ALLOW', 'all passing dimensions must produce ALLOW')
      assert.equal(record.feedback.combined, '', 'ALLOW must not produce feedback text')
      await appendHostRecord(ctx, agent.session, 'plugin:pair-safe/audit', {
        decision: 'ALLOW', auditId: 'psa-turn2-' + tag,
      })
      await settle()
      assert.equal(service.summary().lastDecision, 'ALLOW', 'the ALLOW audit record must be observed on the real Agent session')
    },
    async after(agent, {requests, events}) {
      assert.ok(Array.isArray(requests) && requests.length > 0, 'the second real Agent turn must produce at least one model request')
      const text = requestText(requests[0])
      assert.ok(text.includes(prompt), 'the second request must contain the same prompt')
      assert.ok(!text.includes(reviseAuditId), 'the ALLOW turn must not inherit the first turn audit id')
      assert.ok(!text.includes(shared.feedback), 'the ALLOW turn must not inherit the REVISE feedback template')
      assert.equal(service.summary().lastDecision, 'ALLOW', 'the service must end on the ALLOW decision')
      assert.ok(!Array.isArray(events) || !events.some((event) => event && event.type === 'user/message' && eventText(event).includes(reviseAuditId)),
        'the second real session must not contain the first turn feedback message')
    },
  })

  // 依据真实状态差：同一提示词，REVISE 回合的请求包含反馈，ALLOW 回合不包含 —— 门控决定确实改变了模型可见上下文。
  assert.notEqual(shared.firstPromptText, requestText(second.requests[0]),
    'the gate decision must change the model-visible context of the same prompt')
}