// LOCKED: false
/**
 * 独立验收：evaluationFeedback（离线人工评价反馈）机制。
 *
 * 论文依据（Kim et al., JMIR Med Inform 2025;13:e76848, Table 1）：
 * - consistency / coherence / fluency / relevance / safety / satisfaction 为 1-5；
 *   usability 为 1-4；impact on decision-making 为 positive / no-impact / negative 三级，
 *   且只用于 preanesthetic assessment。
 * - 每类文档 2 名评分者、100 对样本；报告对除 impact 外的指标取均值，
 *   impact 取三级比例（原文未给均值）。该机制是确定性的离线量表校验与统计汇总，
 *   不决定模型/工具调用，不替换 ReAct，因此集成方式只能是「扩展」。
 *
 * 修正记录（repair-66，见 review.json）：
 * 旧检查在没有任何原生首轮 system/message 头的空会话上直接 append user/message，
 * 即使带 surfaceOp，dispose 后的磁盘回放仍报
 * "system/message requires a protected first surface head"。
 * 本检查不再创建无头会话：runtimeCheck 只通过真实注册服务验证量表/汇总/设计校验；
 * integrationCheck 先用 runTask 的真实首轮建立原生 surface 头，再通过公共 Agent 输入接口
 * （agent.followup）在后续真实回合发布评分，验证插件观察、真实模型请求与持久化回放。
 *
 * 不导入插件源码，不复制安装自测，不调用外部模型。
 */

const SERVICE_NAME = 'y-knot-offline-human-eval'
const ED = 'ed-discharge-summary'
const PRE = 'preanesthetic-assessment'
const IMPACT_LEVELS = ['positive', 'no-impact', 'negative']

const scores = (overrides = {}) => ({
  consistency: 4,
  coherence: 4,
  fluency: 4,
  relevance: 4,
  safety: 4,
  satisfaction: 4,
  usability: 3,
  ...overrides,
})

// 论文 Table 1 的运行时期望：两名医师各评 100 对，报告中 ED 与麻醉评估 n=200 条评分。
const edR1 = {documentType: ED, pairId: 'pair-1', raterId: 'rater-a', scores: scores({consistency: 5})}
const edR2 = {documentType: ED, pairId: 'pair-1', raterId: 'rater-b', scores: scores({consistency: 3})}
const preR1 = {documentType: PRE, pairId: 'pair-2', raterId: 'rater-a', scores: scores({coherence: 5}), impact: 'no-impact'}
const preR2 = {documentType: PRE, pairId: 'pair-2', raterId: 'rater-b', scores: scores({coherence: 3}), impact: 'positive'}

// 边界输入：usability 1/4、Likert 1/5 都必须被接受并真实进入均值（不被裁剪）。
const boundary = [
  {documentType: ED, pairId: 'pair-4', raterId: 'rater-a', scores: scores({usability: 1})},
  {documentType: ED, pairId: 'pair-4', raterId: 'rater-b', scores: scores({usability: 4})},
  {documentType: ED, pairId: 'pair-5', raterId: 'rater-a', scores: scores({consistency: 1})},
  {documentType: ED, pairId: 'pair-5', raterId: 'rater-b', scores: scores({satisfaction: 5})},
]

const missingMetric = (() => {
  const value = scores()
  delete value.safety
  return {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: value}
})()

const invalid = {
  usabilityAboveMax: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores({usability: 5})},
  usabilityZero: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores({usability: 0})},
  consistencyAboveMax: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores({consistency: 6})},
  nonInteger: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores({consistency: 4.5})},
  missingMetric,
  unknownMetric: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores({extra: 3})},
  impactOnEd: {documentType: ED, pairId: 'pair-1', raterId: 'rater-c', scores: scores(), impact: 'positive'},
  missingImpact: {documentType: PRE, pairId: 'pair-3', raterId: 'rater-a', scores: scores()},
  unknownImpact: {documentType: PRE, pairId: 'pair-3', raterId: 'rater-a', scores: scores(), impact: 'maybe'},
  unknownDocumentType: {documentType: 'discharge-note', pairId: 'pair-3', raterId: 'rater-a', scores: scores()},
}

const ED_MEANS = {consistency: 4, coherence: 4, fluency: 4, relevance: 4, safety: 4, satisfaction: 4, usability: 3}
const PRE_MEANS = {consistency: 4, coherence: 4, fluency: 4, relevance: 4, safety: 4, satisfaction: 4, usability: 3}
const BOUNDARY_MEANS = {consistency: 3.25, coherence: 4, fluency: 4, relevance: 4, safety: 4, satisfaction: 4.25, usability: 2.75}

export const fixtures = {
  edR1,
  edR2,
  preR1,
  preR2,
  boundary,
  invalid,
  expected: {
    ed: {count: 2, raters: 2, pairs: 1, means: ED_MEANS, n: 2},
    pre: {
      count: 2,
      raters: 2,
      pairs: 1,
      means: PRE_MEANS,
      n: 2,
      impact: {
        counts: {positive: 1, 'no-impact': 1, negative: 0},
        total: 2,
        proportions: {positive: 0.5, 'no-impact': 0.5, negative: 0},
      },
    },
    boundary: {count: 4, raters: 2, pairs: 2, means: BOUNDARY_MEANS, n: 4},
    design: {minRaters: 2, minPairs: 1, minimumRatersShortfall: 3, minimumPairsShortfall: 3, paperMinPairs: 100},
    integration: {
      turns: 4,
      validRatings: 2,
      invalidRatings: 1,
      recordsAfterValid: 2,
      edCount: 1,
      edConsistency: 5,
      preCount: 1,
      preImpact: {
        counts: {positive: 0, 'no-impact': 1, negative: 0},
        total: 1,
        proportions: {positive: 0, 'no-impact': 1, negative: 0},
      },
      invalidEdCount: 1,
      recordsAfterInvalid: 2,
    },
  },
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertService(assert, service) {
  assert.ok(service && typeof service === 'object', '真实注册表中应有 y-knot-offline-human-eval 服务')
  for (const name of ['record', 'summary', 'designCheck', 'records', 'reset']) {
    assert.equal(typeof service[name], 'function', '服务缺少方法: ' + name)
  }
}

function bucket(summary, documentType) {
  const byType = summary && isObject(summary.byDocumentType) ? summary.byDocumentType : {}
  return Object.prototype.hasOwnProperty.call(byType, documentType) ? byType[documentType] : undefined
}

function metricOf(bucketValue, metric) {
  const metrics = bucketValue && isObject(bucketValue.metrics) ? bucketValue.metrics : {}
  return Object.prototype.hasOwnProperty.call(metrics, metric) ? metrics[metric] : undefined
}

function assertMean(assert, bucketValue, metric, expectedValue, expectedN, label) {
  const value = metricOf(bucketValue, metric)
  assert.ok(value, label + ' 缺少 ' + metric + ' 汇总')
  assert.equal(value.n, expectedN, label + ' 的 ' + metric + ' 样本数应为 ' + expectedN)
  assert.equal(value.mean, expectedValue, label + ' 的 ' + metric + ' 均值应为 ' + expectedValue)
}

function assertRejected(assert, service, record, keyword, label) {
  const before = service.records().length
  const result = service.record(record)
  assert.equal(result.ok, false, label + ' 必须被拒绝')
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, label + ' 必须给出拒绝原因')
  assert.ok(result.errors.join(' ').includes(keyword), label + ' 的拒绝原因应包含 ' + keyword)
  assert.equal(service.records().length, before, label + ' 不得进入原始记录')
}

function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function userEventText(event) {
  // user/message 的 event.data 就是 UserMessage，正文在 data.content。
  return messageText(event && event.data && event.data.content)
}

function assistantEventText(event) {
  // assistant/message 的正文在 data.message.content。
  return messageText(event && event.data && event.data.message && event.data.message.content)
}

/** 只读取所选请求 messages[].content 的文本块，不递归收集元数据。 */
function requestTexts(request) {
  const out = []
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  for (const message of messages) out.push(...messageText(message && message.content).split('\n'))
  return out
}

function countOccurrences(texts, needle) {
  let count = 0
  for (const text of texts) {
    let index = text.indexOf(needle)
    while (index !== -1) {
      count += 1
      index = text.indexOf(needle, index + needle.length)
    }
  }
  return count
}

function waitIdle(agent, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' 未在 20s 内完成真实回合')), 20000)
  })
  return Promise.race([agent.whenIdle(), timeout]).finally(() => clearTimeout(timer))
}

function userInput(text) {
  return {id: globalThis.crypto.randomUUID(), role: 'user', content: [{type: 'text', text}], source: {kind: 'user'}}
}

export async function runtimeCheck(ctx, assert, {role} = {}) {
  assert.equal(role, 'evaluationFeedback', '此检查只服务 evaluationFeedback 角色')
  assert.equal(typeof ctx.reflect.get, 'function', '需要真实服务注册表 ctx.reflect.get')

  const service = ctx.reflect.get(SERVICE_NAME)
  assertService(assert, service)
  service.reset()

  // 1) 空报告：无记录、无文档类型，设计校验必须失败而不是默认通过。
  assert.deepEqual(service.records(), [], 'reset 后不应有原始记录')
  assert.deepEqual(service.summary().byDocumentType, {}, '空报告不应有文档类型')
  const emptyDesign = service.designCheck({minRaters: 2, minPairs: 1})
  assert.equal(emptyDesign.ok, false, '空评价报告不能通过设计校验')
  assert.ok(emptyDesign.errors.join(' ').includes('no document types'))

  // 2) 单条 ED 评分：真实进入均值；1 名评分者低于论文的每类 2 人。
  assert.equal(service.record(edR1).ok, true, '合法 ED 评分应被接受')
  let ed = bucket(service.summary(), ED)
  assert.ok(ed, '接受 ED 评分后应出现 ED 汇总')
  assert.equal(ed.count, 1)
  assert.equal(ed.raters, 1)
  assert.equal(ed.pairs, 1)
  assertMean(assert, ed, 'consistency', 5, 1, '单条 ED')
  assertMean(assert, ed, 'usability', 3, 1, '单条 ED')
  assert.equal(ed.impact, undefined, 'ED 出院小结不应汇总 impact（原文仅麻醉评估评决策影响）')
  const oneRater = service.designCheck({minRaters: 2, minPairs: 1})
  assert.equal(oneRater.ok, false, '每类仅 1 名评分者时设计校验应失败')
  assert.ok(oneRater.errors.join(' ').includes('raters'))
  assert.ok(!oneRater.errors.join(' ').includes('pairs'), '1 对样本满足 minPairs=1，不能同时报 pairs 缺口')

  // 3) 第二名评分者：均值随真实状态变化；阈值必须被实际读取。
  assert.equal(service.record(edR2).ok, true, '第二名 ED 评分应被接受')
  ed = bucket(service.summary(), ED)
  assert.equal(ed.count, 2)
  assert.equal(ed.raters, 2)
  assert.equal(ed.pairs, 1)
  for (const [metric, value] of Object.entries(fixtures.expected.ed.means)) assertMean(assert, ed, metric, value, 2, 'ED n=2')
  const designOk = service.designCheck({minRaters: 2, minPairs: 1})
  assert.equal(designOk.ok, true, '2 名评分者、1 对样本应满足 minRaters=2,minPairs=1')
  const pairsShort = service.designCheck({minRaters: 2, minPairs: 3})
  assert.equal(pairsShort.ok, false, '1 对样本不满足 minPairs=3')
  assert.ok(pairsShort.errors.join(' ').includes('pairs'))
  const paperPairs = service.designCheck({minRaters: 2, minPairs: 100})
  assert.equal(paperPairs.ok, false, '1 对样本不满足原文每类 100 对的设计')
  assert.ok(paperPairs.errors.join(' ').includes('pairs'))
  const ratersShort = service.designCheck({minRaters: 3, minPairs: 1})
  assert.equal(ratersShort.ok, false, '2 名评分者不满足 minRaters=3')
  assert.ok(ratersShort.errors.join(' ').includes('raters'))

  // 4) Table 1 反例：非法输入不得改变真实汇总或原始记录。
  assertRejected(assert, service, fixtures.invalid.usabilityAboveMax, 'usability', 'usability=5')
  assertRejected(assert, service, fixtures.invalid.usabilityZero, 'usability', 'usability=0')
  assertRejected(assert, service, fixtures.invalid.consistencyAboveMax, 'consistency', 'consistency=6')
  assertRejected(assert, service, fixtures.invalid.nonInteger, 'integer', 'consistency=4.5')
  assertRejected(assert, service, fixtures.invalid.missingMetric, 'safety', '缺少 safety')
  assertRejected(assert, service, fixtures.invalid.unknownMetric, 'extra', '未知指标 extra')
  assertRejected(assert, service, fixtures.invalid.impactOnEd, 'impact', 'ED 带 impact')
  assertRejected(assert, service, fixtures.invalid.missingImpact, 'impact', '麻醉评估缺 impact')
  assertRejected(assert, service, fixtures.invalid.unknownImpact, 'maybe', '非法 impact 级别')
  assertRejected(assert, service, fixtures.invalid.unknownDocumentType, 'documentType', '未知文档类型')
  assert.equal(service.records().length, fixtures.expected.ed.count, '全部反例之后真实记录数应不变')

  // 5) 麻醉评估：impact 只在此文档类型汇总，且报告比例而非均值。
  assert.equal(service.record(preR1).ok, true, '合法麻醉评估评分应被接受')
  assert.equal(service.record(preR2).ok, true, '第二条合法麻醉评估评分应被接受')
  const summary = service.summary()
  const pre = bucket(summary, PRE)
  assert.ok(pre, '接受麻醉评估评分后应出现该文档类型汇总')
  assert.equal(pre.count, fixtures.expected.pre.count)
  assert.equal(pre.raters, fixtures.expected.pre.raters)
  assert.equal(pre.pairs, fixtures.expected.pre.pairs)
  for (const [metric, value] of Object.entries(fixtures.expected.pre.means)) assertMean(assert, pre, metric, value, 2, 'PRE n=2')
  assert.equal(pre.impact.total, fixtures.expected.pre.impact.total, 'impact 总数应为 2')
  for (const level of IMPACT_LEVELS) {
    assert.equal(pre.impact[level], fixtures.expected.pre.impact.counts[level], 'impact ' + level + ' 计数')
    assert.equal(pre.impact.proportions[level], fixtures.expected.pre.impact.proportions[level], 'impact ' + level + ' 比例')
  }
  assert.equal(pre.impact.mean, undefined, 'impact 不应以均值汇总')
  assert.equal(bucket(summary, ED).count, 2, '麻醉评估评分不得混入 ED 汇总')
  assert.equal(service.designCheck({minRaters: 2, minPairs: 1}).ok, true, '两类各 2 名评分者应通过设计校验')

  // 6) reset 清空真实状态；边界值 1/4 与 1/5 必须被接受并进入均值。
  service.reset()
  assert.equal(service.records().length, 0, 'reset 应清空原始记录')
  assert.deepEqual(Object.keys(service.summary().byDocumentType), [], 'reset 后不应残留文档类型')
  for (const record of fixtures.boundary) assert.equal(service.record(record).ok, true, '边界评分应被接受: ' + JSON.stringify(record.scores))
  ed = bucket(service.summary(), ED)
  assert.equal(ed.count, fixtures.expected.boundary.count)
  assert.equal(ed.raters, fixtures.expected.boundary.raters)
  assert.equal(ed.pairs, fixtures.expected.boundary.pairs)
  for (const [metric, value] of Object.entries(fixtures.expected.boundary.means)) assertMean(assert, ed, metric, value, 4, '边界 ED n=4')

  return {records: service.records().length, summary: service.summary(), design: service.designCheck({minRaters: 2, minPairs: 1})}
}

export async function integrationCheck(ctx, assert, {role, runTask} = {}) {
  assert.equal(role, 'evaluationFeedback', '此检查只服务 evaluationFeedback 角色')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask')
  assert.equal(typeof ctx.reflect.get, 'function', '需要真实服务注册表 ctx.reflect.get')

  const service = ctx.reflect.get(SERVICE_NAME)
  assertService(assert, service)
  service.reset()

  const prompt = '离线人工评价反馈闸门：请确认本轮只登记评分，不生成临床内容。'
  const acks = [
    '评价闸门已就绪，本轮不生成临床内容。',
    '已登记急诊出院小结评分。',
    '已登记麻醉评估评分。',
    '已登记一条非法评分，汇总保持不变。',
  ]
  const ratingEd = JSON.stringify(fixtures.edR1)
  const ratingPre = JSON.stringify(fixtures.preR1)
  const ratingInvalid = JSON.stringify(fixtures.invalid.usabilityAboveMax)

  await runTask({
    prompt,
    responses: acks,
    after: async (agent, result) => {
      // after 在 runTask 返回前执行：只使用回调第二参数中的真实 requests / events。
      assert.equal(typeof agent.followup, 'function', '需要真实 Agent 输入接口')
      assert.equal(result.requests.length, 1, '首个真实回合应只产生一次模型请求')
      assert.equal(service.records().length, 0, '评分发布前服务不应有记录')
      assert.equal(bucket(service.summary(), ED), undefined, '评分发布前不应出现 ED 汇总')
      assert.equal(countOccurrences(requestTexts(result.requests[0]), ratingEd), 0, '首个请求不得预置评分正文')
      assert.ok(!result.events.some((event) => event.type === 'tool/call' || event.type === 'tool/result'), '本机制不得调用工具')

      // 原生首轮已建立受保护的 surface 头后，才通过公共 Agent 输入接口发布评分。
      agent.followup(userInput(ratingEd))
      await waitIdle(agent, '发布 ED 评分后的真实回合')
      assert.equal(result.requests.length, 2, '发布 ED 评分应产生第二次真实模型请求')
      let ed = bucket(service.summary(), ED)
      assert.ok(ed, '真实 user/message 评分应被插件观察并进入 ED 汇总')
      assert.equal(ed.count, fixtures.expected.integration.edCount)
      assert.equal(ed.raters, 1)
      assert.equal(ed.pairs, 1)
      assertMean(assert, ed, 'consistency', fixtures.expected.integration.edConsistency, 1, '集成 ED')
      assert.equal(service.records().length, 1, '一条合法评分应产生一条真实记录')
      assert.equal(countOccurrences(requestTexts(result.requests[1]), ratingEd), 1, '第二次真实模型请求应恰好携带一次 ED 评分正文')
      const edEvents = result.events.filter((event) => event.type === 'user/message' && userEventText(event) === ratingEd)
      assert.equal(edEvents.length, 1, '真实会话应恰好持久化一条 ED 评分 user/message')
      assert.equal(edEvents[0].data.source.kind, 'user', '评分事件必须来自真实用户输入，而不是 runtime-context')

      // 麻醉评估评分：impact 比例只在该文档类型汇总。
      agent.followup(userInput(ratingPre))
      await waitIdle(agent, '发布麻醉评估评分后的真实回合')
      assert.equal(result.requests.length, 3, '发布麻醉评估评分应产生第三次真实模型请求')
      const pre = bucket(service.summary(), PRE)
      assert.ok(pre, '真实 user/message 评分应被插件观察并进入麻醉评估汇总')
      assert.equal(pre.count, fixtures.expected.integration.preCount)
      assert.equal(pre.impact.total, 1, '集成阶段 impact 总数应为 1')
      assert.equal(pre.impact['no-impact'], 1, '集成阶段 no-impact 计数')
      assert.equal(pre.impact.proportions['no-impact'], 1, '集成阶段 no-impact 比例')
      assert.equal(pre.impact.positive, 0, '未提交的 positive 不得凭空出现')
      assert.equal(service.records().length, 2, '两条合法评分应产生两条真实记录')
      assert.equal(countOccurrences(requestTexts(result.requests[2]), ratingPre), 1, '第三次真实模型请求应恰好携带一次麻醉评估评分正文')
      assert.equal(bucket(service.summary(), ED).count, 1, '麻醉评估评分不得混入 ED 汇总')

      // 反例：非法评分仍是真实用户消息，宿主必须原样持久化，但不得进入汇总。
      agent.followup(userInput(ratingInvalid))
      await waitIdle(agent, '发布非法评分后的真实回合')
      assert.equal(result.requests.length, 4, '发布非法评分应产生第四次真实模型请求')
      ed = bucket(service.summary(), ED)
      assert.equal(ed.count, fixtures.expected.integration.invalidEdCount, '非法评分不得改变 ED 汇总')
      assert.equal(service.records().length, fixtures.expected.integration.recordsAfterInvalid, '非法评分不得进入原始记录')
      assert.equal(countOccurrences(requestTexts(result.requests[3]), ratingInvalid), 1, '第四次真实模型请求应恰好携带一次非法评分正文')
      const invalidEvents = result.events.filter((event) => event.type === 'user/message' && userEventText(event) === ratingInvalid)
      assert.equal(invalidEvents.length, 1, '非法评分仍应由宿主原样持久化为 user/message')
      assert.equal(invalidEvents[0].data.source.kind, 'user')

      // 设计校验读取真实部分汇总：两类各 1 名评分者，不满足论文每类 2 人。
      const design = service.designCheck({minRaters: 2, minPairs: 1})
      assert.equal(design.ok, false, '集成阶段两类各 1 名评分者时设计校验应失败')
      assert.ok(design.errors.join(' ').includes('raters'))
      assert.equal(service.designCheck({minRaters: 1, minPairs: 100}).ok, false, '1 对样本不满足原文每类 100 对设计')

      // 反馈必须是真实用户输入：4 条 user 输入（任务提示 + 3 条评分），且每条只出现一次。
      const userTexts = result.events
        .filter((event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user')
        .map(userEventText)
      assert.equal(userTexts.length, 4, '应恰好有 4 条真实用户输入')
      for (const text of [prompt, ratingEd, ratingPre, ratingInvalid]) {
        assert.equal(userTexts.filter((value) => value === text).length, 1, '每条真实用户输入应恰好出现一次: ' + text.slice(0, 40))
      }

      // 插件不得伪造模型可见消息或额外回合：assistant 正文只能来自确定性响应序列。
      const assistantTexts = result.events.filter((event) => event.type === 'assistant/message').map(assistantEventText)
      assert.deepEqual(assistantTexts, acks, 'assistant 正文应逐字等于确定性响应序列，插件不得插入模型可见消息')
      assert.equal(result.requests.length, acks.length, '真实模型请求数不得超过声明的响应序列')

      // 真实持久化记录：live 读回可无损重放，三条评分 user/message 都在磁盘会话中。
      const snapshot = await ctx.sessionQuery.readSession(agent.id)
      const replay = JSON.parse(JSON.stringify(snapshot.events))
      assert.deepEqual(replay, snapshot.events, '真实会话事件必须可无损重放')
      const persisted = snapshot.events.filter((event) => event.type === 'user/message').map(userEventText)
      for (const text of [ratingEd, ratingPre, ratingInvalid]) {
        assert.equal(persisted.filter((value) => value === text).length, 1, '磁盘回放应恰好保留一条评分消息')
      }
      assert.ok(snapshot.events.some((event) => event.type === 'system/message'), '真实会话应包含原生 system/message 头')
      const surfaceTypes = snapshot.events.filter((event) => ['system/message', 'user/message', 'assistant/message'].includes(event.type)).map((event) => event.type)
      assert.equal(surfaceTypes[0], 'system/message', '受保护首 surface 必须是原生 system/message，不能是手写 user/message')
    },
  })
}