// LOCKED: false
import {createHash} from 'node:crypto'

// 独立验收：只经真实 DSH ctx、真实 session 事件与真实 Agent 回合观察本 Entry 的机制。
// 数值全部独立手算，不复用插件自带 tests.mjs 的断言或期望值。
const EPS = 1e-9
const textBlocks = (content) => {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
}
const approx = (assert, actual, expected, label) => {
  assert.equal(typeof actual, 'number', label + ': expected a number, got ' + String(actual))
  assert.ok(Math.abs(actual - expected) < EPS, label + ': expected ' + expected + ', got ' + actual)
}
const digestOf = (sessionId) =>
  createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 16)

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'Entry role must be evaluationFeedback, got ' + String(role))
  assert.ok(/^dsh-plugin:/.test(String(entryId)), 'Entry id must be a dsh-plugin id, got ' + String(entryId))

  // 1. 服务必须由真实 ctx 提供，且保留唯一前缀与声明的能力面。
  const service = ctx.reflect.get('deeprareEvalService')
  assert.ok(service && typeof service === 'object', 'deeprareEvalService is not provided on a real DSH ctx')
  assert.equal(service.name, 'deeprareEval', 'service must keep its unique prefix')
  for (const name of ['computeRetrievalMetrics', 'calibrateAgainstExperts', 'scoreReferences',
    'aggregateReferenceAccuracy', 'analyzeFailureModes', 'rankOfGold', 'normalizeLabel',
    'getSessionProjection', 'listSessions']) {
    assert.equal(typeof service[name], 'function', 'service is missing ' + name)
  }

  // 2. 检索指标：手算 n=5, hits=4, mrr=(1/2+1/2+1/3+1)/5。
  assert.equal(service.normalizeLabel(' Marfan–Syndrome! '), 'marfan syndrome', 'normalizeLabel must fold dash/space/case')
  assert.equal(service.normalizeLabel(null), '', 'normalizeLabel must tolerate non-strings')
  const cases = [
    {gold: 'Marfan syndrome', predictions: ['Cystic fibrosis', 'Marfan syndrome']},
    {gold: 'MARFAN SYNDROME', predictions: ['Cystic fibrosis', ' Marfan–Syndrome! ']},
    {gold: 'MFS', predictions: ['Cystic fibrosis', 'Gaucher disease', 'Marfan syndrome']},
    {gold: 'Loeys-Dietz syndrome', predictions: ['Marfan syndrome', 'Cystic fibrosis', 'Gaucher disease']},
    {gold: 'LiricaL-Disease', predictions: ['LiricaL Disease']},
    {gold: 'Fabry disease', predictions: ['Cystic fibrosis', 'Gaucher disease', 'Marfan syndrome', 'Fabry disease']},
  ]
  // 手算：排名 2,2,3,未命中,1,4 -> hits=5，mrr=(1/2+1/2+1/3+1+1/4)/6。
  const aliases = {'Marfan syndrome': ['MFS']}
  const metrics = service.computeRetrievalMetrics(cases, {aliases})
  assert.equal(metrics.n, 6, 'n must be the case count')
  assert.equal(metrics.hits, 5, 'only five cases can hit; the miss must not count as a hit')
  approx(assert, metrics.mrr, (1 / 2 + 1 / 2 + 1 / 3 + 1 + 1 / 4) / 6, 'mrr must sum reciprocal ranks over all cases')
  approx(assert, metrics['recall@1'], 1 / 6, 'recall@1 only counts the rank-1 case')
  approx(assert, metrics['recall@3'], 4 / 6, 'recall@3 must exclude the rank-4 hit')
  approx(assert, metrics['recall@5'], 5 / 6, 'recall@5 must include every hit')
  assert.deepEqual(service.computeRetrievalMetrics(cases, {aliases}), metrics, 'metrics must be deterministic')

  // 负对照：别名是案例 3 的唯一命中来源，去掉别名后必须落空。
  const noAlias = service.computeRetrievalMetrics(cases)
  assert.equal(noAlias.hits, 4, 'aliases must be the only source of the third hit')
  approx(assert, noAlias['recall@3'], 3 / 6, 'recall@3 without aliases')
  assert.equal(service.rankOfGold('MFS', cases[2].predictions), null, 'unmapped synonym must not match')
  const manualAlias = new Map([['mfs', 'marfan syndrome'], ['marfan syndrome', 'marfan syndrome']])
  assert.equal(service.rankOfGold('MFS', cases[2].predictions, manualAlias), 3, 'alias map must resolve to rank 3')

  // 自定义 ks 只输出被请求的 k；空输入与全未命中都必须保持零，不得凭空产生命中。
  const customKs = service.computeRetrievalMetrics(cases, {aliases, ks: [1, 2]})
  assert.ok(Object.hasOwn(customKs, 'recall@2'), 'requested recall@2 must be reported')
  approx(assert, customKs['recall@2'], 3 / 6, 'recall@2')
  assert.ok(!Object.hasOwn(customKs, 'recall@5'), 'unrequested recall@5 must not be reported')
  assert.deepEqual(service.computeRetrievalMetrics([]),
    {n: 0, hits: 0, mrr: 0, 'recall@1': 0, 'recall@3': 0, 'recall@5': 0},
    'empty input must report zeros')
  assert.deepEqual(service.computeRetrievalMetrics([{gold: 'Loeys-Dietz syndrome', predictions: ['Marfan syndrome']}]),
    {n: 1, hits: 0, mrr: 0, 'recall@1': 0, 'recall@3': 0, 'recall@5': 0},
    'a miss must not contribute recall or reciprocal rank')

  // 3. 专家校准：x=[1,2,3,4], y=[2,1,3,6]（未命中映射为 maxRank+1=6）。
  const pairs = [
    {autoRank: 1, expertRank: 2},
    {autoRank: 2, expertRank: 1},
    {autoRank: 3, expertRank: 3},
    {autoRank: 4, expertRank: null},
  ]
  const calibration = service.calibrateAgainstExperts(pairs, {maxRank: 5})
  assert.equal(calibration.n, 4, 'n must count every comparable pair')
  approx(assert, calibration.pearson, 7 / Math.sqrt(70), 'pearson must correlate auto and expert ranks')
  approx(assert, calibration.exactAgreement, 0.25, 'exact agreement')
  approx(assert, calibration.withinToleranceAgreement, 0.25, 'default tolerance 0 equals exact agreement')
  assert.equal(calibration.tolerance, 0, 'default tolerance must be 0')
  const tolerant = service.calibrateAgainstExperts(pairs, {maxRank: 5, tolerance: 1})
  approx(assert, tolerant.withinToleranceAgreement, 0.75, 'tolerance 1 must also accept |diff|=1 pairs')
  approx(assert, tolerant.exactAgreement, 0.25, 'tolerance must not change exact agreement')
  assert.equal(service.calibrateAgainstExperts(
    [{autoRank: 2, expertRank: 2}, {autoRank: 2, expertRank: 2}], {}).pearson, null,
  'constant ranks must not report a correlation')
  const single = service.calibrateAgainstExperts([{autoRank: null, expertRank: 6}], {maxRank: 5})
  assert.equal(single.n, 1, 'a single pair is still comparable')
  assert.equal(single.pearson, null, 'a single pair cannot produce pearson')
  approx(assert, single.exactAgreement, 1, 'explicit miss and rank 6 must coincide under maxRank 5')

  // 4. 引用级评估：accurate 只由 reliable && relevant 决定，错误类型只在非 accurate 时计数。
  const references = service.scoreReferences([
    {reliable: true, relevant: true},
    {reliable: true, relevant: true, errorType: 'hallucinated'},
    {reliable: false, relevant: true, errorType: 'hallucinated'},
    {reliable: true, relevant: false, errorType: 'irrelevant'},
    {reliable: false, relevant: false},
  ])
  assert.equal(references.total, 5, 'total must count every reference')
  assert.equal(references.accurate, 2, 'only reliable and relevant references are accurate')
  approx(assert, references.accuracy, 0.4, 'reference accuracy')
  assert.deepEqual(references.errorCounts, {hallucinated: 1, irrelevant: 1, other: 1},
    'error counts must only count inaccurate references')

  // 5. 案例级平均必须区别于池化比例：per-case = (0.5 + 0)/2 = 0.25，池化会是 1/3。
  const aggregate = service.aggregateReferenceAccuracy([
    {refs: [{reliable: true, relevant: true}, {reliable: false, relevant: false, errorType: 'hallucinated'}]},
    {refs: [{reliable: true, relevant: false, errorType: 'irrelevant'}]},
    {refs: []},
    {},
  ])
  assert.equal(aggregate.cases, 4, 'cases must count every case')
  assert.equal(aggregate.casesWithRefs, 2, 'cases without references must be excluded from the mean')
  approx(assert, aggregate.meanCaseAccuracy, 0.25, 'mean case accuracy')
  assert.ok(Math.abs(aggregate.meanCaseAccuracy - 1 / 3) > 1e-6, 'case mean must not be the pooled reference ratio')
  assert.deepEqual(aggregate.errorCounts, {hallucinated: 1, irrelevant: 1, other: 0},
    'aggregate must sum error counts across cases')

  // 6. 失败模式分布：7 条样本，reasoning 3 / diagnosis 2 / evidence 1 / unknown 1。
  const failures = service.analyzeFailureModes([
    {subcategory: 'reasoning_weighing_error'},
    {subcategory: 'reasoning_weighing_error'},
    {subcategory: 'reasoning_factual_error'},
    {subcategory: 'phenotypic_mimic_diagnosis'},
    {subcategory: 'etiologically_associated_diagnosis'},
    {subcategory: 'evidence_linking_error'},
    {subcategory: 'not_a_documented_category'},
  ])
  assert.equal(failures.total, 7, 'total must count every failure')
  assert.deepEqual(failures.byCategory, {reasoning: 3, evidence: 1, diagnosis: 2, unknown: 1},
    'failures must be grouped into the documented categories')
  assert.equal(failures.bySubcategory.reasoning_weighing_error, 2, 'repeated subcategories must be counted')
  assert.equal(failures.bySubcategory.etiologically_associated_diagnosis, 1, 'each documented subcategory must be counted')
  assert.ok(!Object.hasOwn(failures.bySubcategory, 'not_a_documented_category'), 'unknown subcategories stay out of the detail map')
  approx(assert, failures.proportions.reasoning, 3 / 7, 'reasoning proportion')
  approx(assert, Object.values(failures.proportions).reduce((sum, value) => sum + value, 0), 1,
    'proportions must sum to 1')
  const noFailures = service.analyzeFailureModes([])
  assert.equal(noFailures.total, 0, 'empty failures must report zero total')
  assert.deepEqual(noFailures.byCategory, {reasoning: 0, evidence: 0, diagnosis: 0, unknown: 0},
    'empty failures must report zero categories')
  assert.deepEqual(noFailures.proportions, {reasoning: 0, evidence: 0, diagnosis: 0, unknown: 0},
    'empty failures must report zero proportions')

  // 7. 事件投影必须来自真实 Session 的真实提交事件，并按 session 隔离。
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  const other = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.equal(service.getSessionProjection(session.id), null,
    'a session without observed events must not be fabricated')
  const logBefore = session.log.length
  session.append('turn/start', {turn: 1})
  session.append('step/start', {turn: 1, step: 1})
  session.append('step/end', {turn: 1, step: 1})
  session.append('turn/end', {turn: 1, reason: {kind: 'completed'}})
  const projection = service.getSessionProjection(session.id)
  assert.ok(projection, 'real session events must create a projection')
  assert.equal(projection.sessionId, session.id, 'projection must be keyed by the real session id')
  assert.equal(projection.turns, 1, 'turn/start must increment turns')
  assert.equal(projection.steps, 1, 'step/start must increment steps')
  assert.equal(projection.eventCount, 4, 'every committed session event must be counted')
  assert.equal(projection.lastEventType, 'turn/end', 'lastEventType must follow the last committed event')
  assert.equal(projection.digest, digestOf(session.id), 'digest must be a stable non-reversible session fingerprint')
  assert.equal(session.log.length, logBefore + 4, 'observing must not append or rewrite the session log')

  assert.equal(service.getSessionProjection(other.id), null, 'a second empty session must stay unprojected')
  other.append('step/start', {turn: 1, step: 1})
  const otherProjection = service.getSessionProjection(other.id)
  assert.equal(otherProjection.steps, 1, 'the second session must count its own step')
  assert.equal(otherProjection.turns, 0, 'a step/start is not a turn/start')
  assert.equal(otherProjection.eventCount, 1, 'sessions must not share event counters')
  assert.equal(service.getSessionProjection(session.id).steps, 1, 'the first session must not change')
  assert.equal(service.getSessionProjection(session.id).eventCount, 4, 'the first session must not receive the other session events')

  // 返回副本：外部改写不能污染真实投影；未知 session 不得被编造。
  const mutable = service.getSessionProjection(session.id)
  mutable.steps = 99
  mutable.eventCount = 0
  assert.equal(service.getSessionProjection(session.id).steps, 1, 'projection reads must return defensive copies')
  assert.equal(service.getSessionProjection(session.id).eventCount, 4, 'projection reads must not expose live state')
  assert.equal(service.getSessionProjection('session-absent-' + Date.now()), null, 'unknown sessions must project to null')

  const listed = service.listSessions()
  assert.ok(Array.isArray(listed), 'listSessions must return an array')
  const listedIds = listed.map((item) => item.sessionId)
  assert.ok(listedIds.includes(session.id) && listedIds.includes(other.id), 'listSessions must contain both real sessions')
  const listedFirst = listed.find((item) => item.sessionId === session.id)
  listedFirst.turns = 0
  assert.equal(service.getSessionProjection(session.id).turns, 1, 'listSessions must also return copies')
  assert.equal(ctx.sessions.get(session.id)?.id, session.id, 'the observed session must remain a real host session')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'Entry role must be evaluationFeedback, got ' + String(role))
  assert.ok(/^dsh-plugin:/.test(String(entryId)), 'Entry id must be a dsh-plugin id, got ' + String(entryId))
  assert.equal(typeof runTask, 'function', 'integration check requires the host runTask driver')
  const service = ctx.reflect.get('deeprareEvalService')
  assert.ok(service && typeof service.computeRetrievalMetrics === 'function',
    'integration check needs the real deeprareEvalService from ctx')

  const marker = 'EVAL-MARKER-7f3a'
  const gold = 'Marfan syndrome'
  const ordered = ['Cystic fibrosis', 'Marfan syndrome', 'Gaucher disease']
  const prompt = marker + ' 评审任务：金标准=' + gold + '；系统排序=' + ordered.join(' > ') + '。请确认该排序与金标准的一致性。'
  const seen = {sessionId: null, baseline: null, projection: null, finalId: null}

  const result = await runTask({
    prompt,
    // 第二段响应只用于容忍宿主可能追加的请求，不改变本次任务输入的含义。
    responses: ['已记录：金标准 Marfan syndrome 位于预测列表第 2 位。', '已记录：金标准 Marfan syndrome 位于预测列表第 2 位。'],
    before: async (agent) => {
      seen.sessionId = agent.id
      seen.baseline = service.getSessionProjection(agent.id)
    },
    after: async (agent, {requests, events}) => {
      seen.finalId = agent.id
      seen.requests = requests
      seen.events = events
      seen.projection = service.getSessionProjection(agent.id)
    },
  })

  // 真实模型请求必须携带本次任务输入。
  assert.equal(seen.finalId, seen.sessionId, 'the after hook must see the same real Agent session')
  assert.ok(result.requests.length >= 1, 'the task must make at least one real model request')
  const requestText = result.requests[0].messages
    .flatMap((message) => textBlocks(message && message.content)).join('\n')
  assert.equal(requestText.split(marker).length - 1, 1, 'the task prompt must reach the model exactly once')
  const delivered = requestText.split('系统排序=')[1].split('。')[0]
  assert.equal(delivered, ordered.join(' > '), 'the delivered ranking must match the task prompt verbatim')
  const parsed = delivered.split(' > ')
  assert.equal(service.rankOfGold(gold, parsed), 2, 'the real task ranking must place the gold at rank 2')
  const metrics = service.computeRetrievalMetrics([{gold, predictions: parsed}])
  assert.equal(metrics.n, 1, 'the real task must form one evaluation case')
  assert.equal(metrics.hits, 1, 'the real task case must be a hit')
  approx(assert, metrics.mrr, 0.5, 'rank 2 must contribute reciprocal rank 0.5')
  approx(assert, metrics['recall@1'], 0, 'rank 2 must miss recall@1')
  approx(assert, metrics['recall@3'], 1, 'rank 2 must hit recall@3')
  approx(assert, metrics['recall@5'], 1, 'rank 2 must hit recall@5')
  assert.equal(service.rankOfGold(gold, parsed.slice(0, 1)), null, 'the negative control excludes the gold')
  const withoutGold = service.computeRetrievalMetrics([{gold, predictions: parsed.slice(0, 1)}])
  assert.equal(withoutGold.hits, 0, 'the negative control must not report a hit')
  approx(assert, withoutGold.mrr, 0, 'the negative control must not report reciprocal rank')

  // 真实回合与真实事件：turn/start..turn/end(completed)，且助手消息落库。
  const types = result.events.map((event) => event.type)
  assert.ok(types.includes('turn/start'), 'the task must open a real turn')
  assert.ok(types.includes('turn/end'), 'the task must close a real turn')
  const end = result.events.findLast((event) => event.type === 'turn/end')
  assert.equal(end && end.data && end.data.reason && end.data.reason.kind, 'completed',
    'the real turn must complete: ' + JSON.stringify(end && end.data))
  const answers = result.events
    .filter((event) => event.type === 'assistant/message')
    .flatMap((event) => textBlocks(event.data && event.data.message && event.data.message.content))
    .join('\n')
  assert.ok(answers.includes('第 2 位'), 'the deterministic answer must be committed as a real assistant message')

  // 投影必须严格对应这次真实任务的事件流，而不是数量近似。
  const projection = seen.projection
  assert.ok(projection, 'the real task session must be projected by the service')
  assert.equal(projection.sessionId, seen.sessionId, 'the projection must belong to the task session')
  const zero = {turns: 0, steps: 0, eventCount: 0}
  const base = seen.baseline || zero
  const count = (type) => types.filter((value) => value === type).length
  assert.equal(projection.turns - base.turns, count('turn/start'), 'turns must match the real turn/start events')
  assert.equal(projection.steps - base.steps, count('step/start'), 'steps must match the real step/start events')
  assert.equal(projection.eventCount - base.eventCount, result.events.length,
    'the projection must count exactly the real session events observed during this task')
  assert.equal(projection.lastEventType, types[types.length - 1], 'lastEventType must follow the last real event')
  assert.equal(projection.digest, digestOf(seen.sessionId), 'digest must be the task session fingerprint')
  assert.ok(service.listSessions().some((item) => item.sessionId === seen.sessionId),
    'the task session must appear in the service listing')
}