// LOCKED: false
/**
 * 独立验收：ConfAgents 风格 contextMemory 入口。
 * 只通过当前真实 DSH 宿主（ctx.reflect / ctx.systemPrompt / ctx.agents + runTask）驱动行为，
 * 不导入插件源码或安装自测，不建立模拟 ctx，不调用外部模型。
 *
 * 覆盖此 Entry 声明的三项核心机制：
 *  M1 校准上下文：按查询词袋余弦选 N 个最相似校准样本 -> 非一致性分数 1-p(y|x)
 *     -> 经验 (1-alpha) 分位数阈值 tau（有限样本修正 -> 固定秩）-> 预测集大小与协作判定。
 *  M2 检索上下文：以子问题为查询对文档池做 top-k 检索，分数随子问题变化。
 *  M3 报告汇总：多份宿主写入的证据报告按代理名排序拼接为跨代理上下文块，含边界（无显著句）。
 * 另覆盖：每轮 assemble 重新计算（输入变化 -> 模型可见正文变化）、确定性、失败快速返回。
 */

const PREFIX = 'confagents-context-pipeline'
const SERVICE_NAME = PREFIX + ':service'
const SECTION_NAME = PREFIX + ':context'

/* ---------- 本检查自带的独立词袋余弦（不导入插件实现） ---------- */
function terms(text) {
  return String(text).toLowerCase().split(/[^a-z0-9]+/).filter(t => t.length > 0)
}
function bagCosine(a, b) {
  const ta = new Map()
  const tb = new Map()
  for (const t of terms(a)) ta.set(t, (ta.get(t) || 0) + 1)
  for (const t of terms(b)) tb.set(t, (tb.get(t) || 0) + 1)
  let dot = 0
  for (const [t, c] of ta) {
    const other = tb.get(t)
    if (other) dot += c * other
  }
  let na = 0
  let nb = 0
  for (const c of ta.values()) na += c * c
  for (const c of tb.values()) nb += c * c
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}
function rankedBy(pool, query) {
  return pool
    .map((item, index) => ({ label: item.label, id: item.id, index, sim: bagCosine(query, item.text) }))
    .sort((x, y) => (y.sim - x.sim) || (x.index - y.index))
}
function textBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}
/** 只读所选请求 messages[].content 里的文本块，不递归整个对象。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(message => textBlocks(message && message.content)).filter(Boolean).join('\n')
}
function contextSection(assembled, assert) {
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []
  const section = contexts.find(entry => entry.name === SECTION_NAME)
  assert.ok(section, '真实 assemble 结果必须包含上下文段 ' + SECTION_NAME + '，实际段：' + JSON.stringify(contexts.map(c => c.name)))
  assert.equal(typeof section.text, 'string', '上下文段文本必须是字符串')
  return section.text
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  // 宿主当前实际下发的第三个参数不含 entryId/role（见 generated-plugin-probe.ts:105 的字符串展开），
  // 因此这里只在下发时校验身份，机制正确性完全由真实宿主行为断言承担。
  const {entryId, role} = meta && typeof meta === 'object' ? meta : {}
  if (role !== undefined) assert.equal(role, 'contextMemory', '此 Entry 必须以 contextMemory 角色登记')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, '宿主下发 Entry ID 时必须是字符串')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', '已安装插件必须在真实 ctx 上登记 ' + SERVICE_NAME + '；未取到说明插件未加载')
  for (const method of ['setQuery', 'setCalibrationPool', 'setProbabilities', 'setSubQuestions', 'setDocuments', 'addReport', 'clearReports', 'runPipeline', 'snapshot']) {
    assert.equal(typeof service[method], 'function', '服务方法 ' + method + ' 必须可调用')
  }

  const baseline = contextSection(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(baseline.includes(PREFIX), '上下文段必须标明自己的管线来源')

  /* ---------------- M1: 校准选择 + CP 阈值 + 协作判定 ---------------- */
  const queryA = 'acute chest pain with hemoptysis and dyspnea in a young patient'
  const queryB = 'renal colic with flank pain and hematuria'
  const pool = [
    { text: 'acute chest pain with hemoptysis and dyspnea', label: 'A' },
    { text: 'pulmonary vascular congestion with dyspnea', label: 'B' },
    { text: 'renal colic with flank pain and hematuria', label: 'C' },
    { text: 'chronic kidney disease with edema', label: 'D' },
    { text: 'gout with monoarthritis', label: 'E' },
    { text: 'asthma with wheeze and cough', label: 'F' },
  ]
  service.setQuery(queryA)
  service.setCalibrationPool(pool)
  service.setProbabilities({ A: 0.25, B: 0.25, C: 0.25, D: 0.25, E: 0.25, F: 0.25 })
  service.clearReports()
  // 所有候选概率相同 => 所有非一致性分数都是 0.75 => tau 必为 0.75，与 alpha 和校准集大小无关
  const uniformText = contextSection(await ctx.systemPrompt.assemble({}), assert)
  assert.match(uniformText, /Calibration: n=\d+, tau=0\.7500, prediction set=\[A, B, C, D, E, F\], size=6/, '均匀概率下 tau 必须等于 0.75 且预测集包含全部候选')
  assert.match(uniformText, /collaboration=required/, '预测集大小 > 1 时必须判定需要协作')

  // 校准选择：当前查询下最相似的 N 个样本，按相似度降序
  const pipelineA = service.runPipeline()
  const nA = pipelineA.calibration.length
  assert.ok(nA >= 1 && nA <= pool.length, '校准集大小必须落在池范围内，实际 ' + nA)
  const expectedA = rankedBy(pool, queryA)
  assert.deepEqual(pipelineA.calibration.map(item => item.label), expectedA.slice(0, nA).map(item => item.label), '校准集必须是当前查询下最相似的 N 个带标签样本')
  for (let i = 1; i < nA; i += 1) {
    assert.ok(pipelineA.calibration[i - 1].similarity >= pipelineA.calibration[i].similarity, '校准集必须按相似度降序')
  }
  assert.ok(Math.abs(pipelineA.calibration[0].similarity - expectedA[0].sim) < 1e-12, '相似度必须与独立计算的词袋余弦一致')

  // 有限样本修正：同一校准集下秩只由 n 与 alpha 决定
  const probsP = { A: 0.50, B: 0.30, C: 0.10, D: 0.08, E: 0.02, F: 0.00 }
  service.setProbabilities(probsP)
  const pipelineP = service.runPipeline()
  const labelsP = pipelineP.calibration.map(item => item.label)
  const scoresP = labelsP.map(label => 1 - probsP[label]).sort((a, b) => a - b)
  const tauP = pipelineP.triage.tau
  const rank = scoresP.findIndex(score => Math.abs(score - tauP) < 1e-12)
  assert.ok(rank >= 0, 'tau 必须是校准非一致性分数集合中的经验分位数，tau=' + tauP + ' scores=' + JSON.stringify(scoresP))

  const probsQ = { A: 0.02, B: 0.08, C: 0.15, D: 0.20, E: 0.25, F: 0.30 }
  service.setProbabilities(probsQ)
  const pipelineQ = service.runPipeline()
  const labelsQ = pipelineQ.calibration.map(item => item.label)
  assert.deepEqual(labelsQ, labelsP, '同一查询与校准池必须保持同一批校准样本')
  const scoresQ = labelsQ.map(label => 1 - probsQ[label]).sort((a, b) => a - b)
  assert.ok(Math.abs(pipelineQ.triage.tau - scoresQ[rank]) < 1e-12, '有限样本修正后秩只依赖 n 与 alpha：期望 tau=' + scoresQ[rank] + '，实际 ' + pipelineQ.triage.tau)

  // 预测集、初始答案、协作判定必须由 tau 与概率独立复算得出
  for (const [name, pipeline, probs] of [['P', pipelineP, probsP], ['Q', pipelineQ, probsQ]]) {
    const expectedSet = Object.keys(probs).sort().filter(label => 1 - probs[label] <= pipeline.triage.tau)
    const expectedBest = Object.keys(probs).sort().reduce((best, label) => (probs[label] > probs[best] ? label : best))
    assert.deepEqual(pipeline.triage.predictionSet, expectedSet, name + ' 预测集必须等于 {y: 1-p(y) <= tau}')
    assert.equal(pipeline.triage.setSize, expectedSet.length, name + ' 预测集大小必须自洽')
    assert.equal(pipeline.triage.needsCollaboration, expectedSet.length > 1, name + ' 协作判定必须等价于预测集大小 > 1')
    assert.equal(pipeline.triage.initialAnswer, expectedBest, name + ' 初始答案必须是最大概率候选')
  }

  // 模型可见正文必须携带这次实际计算的判定
  const decidedText = contextSection(await ctx.systemPrompt.assemble({}), assert)
  const expectedLine = 'Calibration: n=' + labelsQ.length + ', tau=' + pipelineQ.triage.tau.toFixed(4) +
    ', prediction set=[' + pipelineQ.triage.predictionSet.join(', ') + '], size=' + pipelineQ.triage.setSize +
    ', initial=' + pipelineQ.triage.initialAnswer + ', collaboration=' + (pipelineQ.triage.needsCollaboration ? 'required' : 'not required')
  assert.ok(decidedText.includes(expectedLine), '上下文正文必须包含实际计算出的判定行，期望：' + expectedLine + '，正文：' + decidedText.slice(0, 600))

  // 换查询 -> 换最相似校准样本
  service.setQuery(queryB)
  const pipelineB = service.runPipeline()
  const expectedB = rankedBy(pool, queryB)
  assert.equal(pipelineB.calibration.length, nA, '同一池大小时校准集大小必须稳定')
  assert.deepEqual(pipelineB.calibration.map(item => item.label), expectedB.slice(0, pipelineB.calibration.length).map(item => item.label), '换查询后必须选中该查询最相似的样本')
  assert.equal(pipelineB.calibration[0].label, 'C', 'renal colic 查询的首选校准样本必须是 renal 条目')
  assert.notEqual(pipelineB.calibration[0].label, pipelineA.calibration[0].label, '不同查询必须得到不同首选校准样本')

  // 边界/反例：高置信单例 -> 不触发协作（单样本校准集，与配置的校准大小无关）
  service.setQuery(queryA)
  service.setCalibrationPool([{ text: queryA, label: 'A' }])
  service.setProbabilities({ A: 0.99, B: 0.01 })
  const confident = service.runPipeline()
  assert.equal(confident.calibration.length, 1, '单样本池只能选出一个校准样本')
  assert.equal(confident.triage.setSize, 1, '高置信时预测集必须为单例')
  assert.equal(confident.triage.needsCollaboration, false, '单例预测集不得触发协作')
  assert.match(contextSection(await ctx.systemPrompt.assemble({}), assert), /collaboration=not required/, '高置信边界必须在正文中显示不需要协作')

  // 反例：校准标签缺少概率时必须失败返回，而不是静默错配
  service.setProbabilities({})
  assert.throws(() => service.runPipeline(), /probabilit|probability|label/i, '缺失校准标签概率必须快速失败')

  // 边界：无概率时明确显示未计算
  service.setProbabilities(null)
  assert.equal(service.runPipeline().triage, null, '无概率时不得凭空给出判定')
  assert.match(contextSection(await ctx.systemPrompt.assemble({}), assert), /Calibration: not computed/, '未计算状态必须显式写出')

  /* ---------------- M2: 子问题驱动的 top-k 检索 ---------------- */
  service.setQuery(queryA)
  service.setCalibrationPool(pool)
  service.setProbabilities(probsQ)
  const documents = [
    { id: 'doc-pe', text: 'Pulmonary embolism presents with acute dyspnea and hemoptysis. Anticoagulation is the treatment.' },
    { id: 'doc-renal', text: 'Renal colic causes flank pain and hematuria.' },
    { id: 'doc-pvc', text: 'Pulmonary vascular congestion suggests elevated filling pressures.' },
    { id: 'doc-gout', text: 'Gout causes monoarthritis of the first metatarsophalangeal joint.' },
    { id: 'doc-asthma', text: 'Asthma exacerbation presents with wheeze and cough.' },
    { id: 'doc-dm', text: 'Diabetes mellitus presents with polyuria and polydipsia.' },
  ]
  const subQuestions = ['pulmonary embolism dyspnea hemoptysis']
  service.setSubQuestions(subQuestions)
  service.setDocuments(documents)
  const retrieved = service.runPipeline().retrieved
  assert.ok(retrieved.length >= 1 && retrieved.length <= documents.length, '检索必须返回 1..k 篇文档，实际 ' + retrieved.length)
  const expectedDocs = rankedBy(documents.map(doc => ({ ...doc, label: doc.id })), subQuestions.join(' '))
  assert.deepEqual(retrieved.map(doc => doc.id), expectedDocs.slice(0, retrieved.length).map(item => item.label), '检索必须返回与子问题最相似的前 k 篇文档')
  for (let i = 1; i < retrieved.length; i += 1) {
    assert.ok(retrieved[i - 1].score >= retrieved[i].score, '检索结果必须按分数降序')
  }
  assert.ok(Math.abs(retrieved[0].score - expectedDocs[0].sim) < 1e-12, '检索分数必须与独立计算的词袋余弦一致')

  service.setSubQuestions(['renal colic hematuria'])
  const renalRetrieved = service.runPipeline().retrieved
  const expectedRenal = rankedBy(documents.map(doc => ({ ...doc, label: doc.id })), 'renal colic hematuria')
  assert.equal(renalRetrieved[0].id, 'doc-renal', '换子问题必须换首选检索文档')
  assert.deepEqual(renalRetrieved.map(doc => doc.id), expectedRenal.slice(0, renalRetrieved.length).map(item => item.label), '换子问题后必须返回对应的 top-k')

  service.setSubQuestions([])
  assert.equal(service.runPipeline().retrieved.length, 0, '没有子问题时不得产生检索结果')
  service.setSubQuestions(subQuestions)
  service.setDocuments([])
  assert.equal(service.runPipeline().retrieved.length, 0, '没有文档时不得产生检索结果')
  service.setDocuments(documents)

  /* ---------------- M3: 跨代理证据报告汇总 ---------------- */
  service.clearReports()
  const reportPulm = {
    agent: 'pulmonology',
    subQuestions: ['inheritance pattern of pulmonary vascular congestion'],
    documentsUsed: 2,
    documentsDropped: 1,
    salient: ['Pulmonary vascular congestion can reflect a hereditary disorder.'],
  }
  const reportCardio = {
    agent: 'cardiology',
    subQuestions: ['heart failure signs'],
    documentsUsed: 1,
    documentsDropped: 0,
    salient: ['Elevated filling pressures cause vascular congestion.'],
  }
  const reportNeuro = {
    agent: 'neurology',
    subQuestions: ['focal deficits'],
    documentsUsed: 0,
    documentsDropped: 1,
    salient: [],
  }
  // 故意不按字母序写入
  service.addReport(reportPulm)
  service.addReport(reportCardio)
  service.addReport(reportNeuro)
  service.runPipeline()
  const reportText = contextSection(await ctx.systemPrompt.assemble({}), assert)
  assert.ok(reportText.includes('[pulmonology] documents used: 2, dropped: 1'), '报告必须保留宿主写入的文档使用/丢弃计数')
  assert.ok(reportText.includes('[cardiology] documents used: 1, dropped: 0'), '第二份报告的计数必须独立保留')
  assert.ok(reportText.includes('Pulmonary vascular congestion can reflect a hereditary disorder.'), '报告必须携带显著证据句')
  assert.ok(reportText.includes('Elevated filling pressures cause vascular congestion.'), '第二份报告的显著证据句必须出现')
  assert.ok(reportText.includes('salient evidence: (none above threshold)'), '无显著句的报告必须显式标注阈值下为空')
  assert.ok(reportText.includes('sub-questions: inheritance pattern of pulmonary vascular congestion'), '报告必须携带它对应的子问题')
  const indexCardio = reportText.indexOf('[cardiology]')
  const indexNeuro = reportText.indexOf('[neurology]')
  const indexPulm = reportText.indexOf('[pulmonology]')
  assert.ok(indexCardio >= 0 && indexNeuro >= 0 && indexPulm >= 0, '三份报告都必须进入跨代理块')
  assert.ok(indexCardio < indexNeuro && indexNeuro < indexPulm, '跨代理块必须按代理名排序（cardiology < neurology < pulmonology），写入顺序不应决定拼接顺序')

  // 同一状态重复 assemble 必须确定性一致；状态改变后必须重新计算
  const firstAssembly = contextSection(await ctx.systemPrompt.assemble({}), assert)
  const secondAssembly = contextSection(await ctx.systemPrompt.assemble({}), assert)
  assert.equal(secondAssembly, firstAssembly, '未改变输入时每次 assemble 的上下文必须一致')
  service.setQuery('renal colic follow-up after initial triage')
  const changedAssembly = contextSection(await ctx.systemPrompt.assemble({}), assert)
  assert.notEqual(changedAssembly, firstAssembly, '查询改变后 assemble 必须重新计算上下文')
  assert.ok(changedAssembly.includes('renal colic follow-up after initial triage'), '重新计算后的正文必须反映新查询')

  // 服务只读回读：最近一次组装状态
  const snapshot = service.snapshot()
  assert.equal(snapshot.query, 'renal colic follow-up after initial triage', 'snapshot 必须回读最近一次组装的查询')
  assert.equal(snapshot.reports.length, 3, 'snapshot 必须回读宿主写入的报告')
  service.clearReports()
  assert.equal(service.snapshot().reports.length, 0, 'clearReports 必须清空报告')
  assert.ok(contextSection(await ctx.systemPrompt.assemble({}), assert).includes('Evidence reports: none supplied.'), '清空报告后正文必须显式说明没有报告')

  // 反例：非法输入必须拒绝
  assert.throws(() => service.setQuery(42), TypeError, 'setQuery 必须拒绝非字符串')
  assert.throws(() => service.setCalibrationPool([{ text: '缺少 label' }]), TypeError, 'setCalibrationPool 必须拒绝缺少 label 的样本')
  assert.throws(() => service.setDocuments([{ id: 'x' }]), TypeError, 'setDocuments 必须拒绝缺少 text 的文档')
  assert.throws(() => service.setSubQuestions([1]), TypeError, 'setSubQuestions 必须拒绝非字符串子问题')
  assert.throws(() => service.setProbabilities([0.5]), TypeError, 'setProbabilities 必须拒绝数组')
  assert.throws(() => service.addReport({ agent: 7 }), TypeError, 'addReport 必须拒绝非法代理名')
}

export async function integrationCheck(ctx, assert, helpers = {}) {
  const {entryId, role, runTask} = helpers && typeof helpers === 'object' ? helpers : {}
  if (role !== undefined) assert.equal(role, 'contextMemory', '集成阶段必须以 contextMemory 角色执行')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, '宿主下发 Entry ID 时必须是字符串')
  assert.equal(typeof runTask, 'function', '集成阶段必须提供真实 runTask')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', '新 Profile 中插件必须登记 ' + SERVICE_NAME)
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(contextSection(assembled, assert).includes(PREFIX), '真实 Profile 的提示装配必须包含该上下文段')

  const probe = 'confagents integration probe alpha: acute dyspnea with hemoptysis'
  service.setQuery(probe)
  service.setCalibrationPool([
    { text: 'acute chest pain with hemoptysis and dyspnea', label: 'A' },
    { text: 'pulmonary vascular congestion with dyspnea', label: 'B' },
    { text: 'renal colic with flank pain and hematuria', label: 'C' },
    { text: 'gout with monoarthritis', label: 'D' },
  ])
  service.setProbabilities({ A: 0.25, B: 0.25, C: 0.25, D: 0.25 })
  service.setSubQuestions(['inheritance pattern of pulmonary vascular congestion'])
  service.setDocuments([
    { id: 'doc-pe', text: 'Pulmonary embolism presents with acute dyspnea and hemoptysis.' },
    { id: 'doc-renal', text: 'Renal colic causes flank pain and hematuria.' },
    { id: 'doc-gout', text: 'Gout causes monoarthritis.' },
  ])
  service.clearReports()
  service.addReport({
    agent: 'pulmonology',
    subQuestions: ['inheritance pattern of pulmonary vascular congestion'],
    documentsUsed: 1,
    documentsDropped: 2,
    salient: ['Inheritance of pulmonary vascular congestion is autosomal dominant.'],
  })

  const first = await runTask({
    prompt: '请结合当前会话上下文说明影像学提示、鉴别诊断与下一步检查。',
    responses: ['已依据校准上下文与证据报告作答。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before 必须拿到真实 Agent 句柄')
    },
    after(agent, result) {
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, '真实回合必须至少发出一次模型请求')
      const body = requestText(result.requests[0])
      assert.match(body, /confagents-context-pipeline/, '模型请求正文必须包含该管线组装的上下文')
      assert.match(body, /tau=0\.7500/, '模型请求正文必须包含本轮计算的 CP 阈值')
      assert.match(body, /prediction set=\[A, B, C, D\], size=4/, '模型请求正文必须包含本轮预测集与大小')
      assert.match(body, /collaboration=required/, '模型请求正文必须包含协作触发判定')
      assert.ok(body.includes('[pulmonology] documents used: 1, dropped: 2'), '模型请求正文必须包含跨代理证据报告')
      assert.ok(body.includes('Inheritance of pulmonary vascular congestion is autosomal dominant.'), '模型请求正文必须包含报告中的显著证据')
      assert.match(body, /acute dyspnea with hemoptysis/, '模型请求正文必须携带本轮查询')
      const snapshotEvents = result.events.filter(event => event.type === 'user/message' && textBlocks(event.data && event.data.content).includes(PREFIX))
      assert.ok(snapshotEvents.length >= 1, '真实会话必须把该上下文快照作为 user/message 事件持久化')
      assert.equal(service.snapshot().triage.setSize, 4, '服务回读必须记录本轮预测集大小')
      assert.equal(service.snapshot().triage.needsCollaboration, true, '本轮服务状态必须记录需要协作')
      assert.equal(service.snapshot().reports.length, 1, '服务回读必须记录宿主写入的跨代理报告')
    },
  })
  assert.ok(first.events.some(event => event.type === 'turn/end'), '首个真实回合必须结束')

  // 第二轮：改变插件状态后，同一 Profile 的新真实回合必须带上重新计算的上下文，且不再包含旧报告
  service.setQuery('confagents integration probe beta: renal colic')
  service.setProbabilities({ A: 0.70, B: 0.10, C: 0.10, D: 0.10 })
  service.clearReports()
  const second = await runTask({
    prompt: '请复述当前会话上下文中的校准与证据状态。',
    responses: ['当前上下文已更新，证据报告为空。'],
    after(agent, result) {
      const body = requestText(result.requests[0])
      assert.ok(body.includes('confagents integration probe beta: renal colic'), '第二轮请求必须携带更新后的查询')
      assert.match(body, /Evidence reports: none supplied\./, '清空报告后第二轮请求必须显式说明无报告')
      assert.ok(!body.includes('[pulmonology]'), '第二轮请求不得再出现上一轮的报告')
      assert.ok(!body.includes('confagents integration probe alpha'), '第二轮请求不得再出现上一轮查询')
      assert.equal(service.snapshot().query, 'confagents integration probe beta: renal colic', '服务回读必须反映第二轮输入')
    },
  })
  assert.ok(second.requests.length >= 1, '第二轮也必须发出真实模型请求')
}