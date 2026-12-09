// LOCKED: false
// 独立验收：HemaGuide 五阶段编排扩展（orchestration 角色，不替换 AgentFactory）。
//
// 论文依据（Methods）：抽取为 9 字段临床 schema + 3 字段分子 schema，缺失字段统一 "n/a"；
// 增强为三次独立 LLM 调用（问题扩展、肿瘤委员会类型分类、决策扩展），均 temperature 0.1；
// 路由：有分子数据（变异或 FISH）强制 molecular；实体不可识别时通用回退并强制 advanced
// （跨全部疾病组检索）；否则按路由结果在 guideline/advanced/molecular 中选择，非法值回退
// advanced 并记录原因；检索与文献均无命中时降级为 plain-LLM，并在元数据写失败原因
// （'no sources' | 'LLM synthesis error' | 'all sources irrelevant'）；聚合 temperature 0.3，
// 产出 decision/reason/molecularReport 并做结构校验。所有阶段转换、路由、降级可审计。
//
// 本文件不导入插件源码与自测，只通过已安装 Profile 暴露的真实服务
// （ctx.reflect.get('hemaguidePipelineService')）、真实 systemPrompt 组装和真实 Agent 回合
// （runTask）验证行为。纯函数单测由安装自测负责，这里只驱动流水线对象。
//
// 已知边界（见 review.json）：该插件不接管 ReAct、不注册工具、不拦截模型调用，路由/降级
// 只以带前缀的 prompt section 文本到达模型；本检查验证的就是这一“扩展 + 上下文暴露”的
// 真实行为，不宣称路由强制了实际工具分发。

const SERVICE = 'hemaguidePipelineService'
const PREFIX = 'hemaguidePipeline'
const NA = 'n/a'
const MODES = ['guideline', 'advanced', 'molecular']
const DEGRADE_REASONS = ['no sources', 'LLM synthesis error', 'all sources irrelevant']
const STAGES = ['extract', 'enrich', 'route', 'execute', 'aggregate']
const TASK1 = 'HEMAGUIDE-CHECK-MOLECULAR-2026-11-23'
const TASK2 = 'HEMAGUIDE-CHECK-FALLBACK-2026-11-23'

/** 消息正文：只取文本块，不递归对象里的来源元数据。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/** 单个模型请求里模型可见的正文（messages[].content 的文本块）。 */
function requestText(request) {
  const messages = (request && request.messages) || []
  return messages.map((message) => textOf(message.content)).join('\n')
}

function walk(value, visit) {
  if (value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit)
    return
  }
  if (typeof value === 'object') {
    for (const key of Object.keys(value)) walk(value[key], visit)
    return
  }
  visit(value)
}

function stringsAmong(value) {
  const out = []
  walk(value, (leaf) => {
    if (typeof leaf === 'string') out.push(leaf)
  })
  return out
}

function numbersAmong(value) {
  const out = []
  walk(value, (leaf) => {
    if (typeof leaf === 'number') out.push(leaf)
  })
  return out
}

function booleansAmong(value) {
  const out = []
  walk(value, (leaf) => {
    if (typeof leaf === 'boolean') out.push(leaf)
  })
  return out
}

function includesString(value, needle) {
  return stringsAmong(value).includes(needle)
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/** 真实注册服务：只按源码声明的服务名取，不枚举 reflect.store。 */
function getService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '验收需要真实 DSH context，而不是桩')
  assert.equal(typeof ctx.reflect, 'object', '真实 context 必须提供 reflect')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '已安装 Profile 必须注册真实服务 ' + SERVICE)
  for (const method of ['create', 'get', 'dispose', 'list']) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' 必须存在')
  }
  return service
}

/** 走到 execute 的流水线；返回各阶段真实产物，供路由/降级断言。 */
function buildThroughExecution(service, options = {}) {
  const knownEntities = options.knownEntities || ['MM', 'AML', 'DLBCL']
  const extraction = options.extraction || { entity: 'MM' }
  const enrichInput = options.enrichInput || { expandedQuestion: 'relapsed disease after two lines', priorTherapyLines: 2 }
  const routeInput = options.routeInput || { suggestedMode: 'guideline' }
  const executeInput = options.executeInput || { caseMemoryHits: 1 }
  const created = service.create({ knownEntities })
  const extractionResult = created.pipeline.extract(extraction)
  const enrichment = created.pipeline.enrich(enrichInput)
  const route = created.pipeline.route(routeInput)
  const execution = created.pipeline.execute(executeInput)
  return { id: created.id, pipeline: created.pipeline, extraction: extractionResult, enrichment, route, execution }
}

/** 第 2 阶段产物中的肿瘤委员会类型 token（不写死字段名/词表，只比较分类结果）。 */
function classificationToken(enrichment, echoes) {
  const ignored = new Set([...echoes, NA, ''])
  return stringsAmong(enrichment).filter((value) => !ignored.has(value)).join('|')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH context')
  assert.equal(role, 'orchestration', '本 Entry 声明为 orchestration 角色，收到：' + role)
  assert.equal(typeof entryId, 'string', 'runtimeCheck 需要已安装 Entry 标识')
  const service = getService(ctx, assert)

  // ---------- (1) 实体感知抽取：9 字段临床 schema + 3 字段分子 schema，缺失填 n/a ----------
  const emptyRun = service.create({ knownEntities: ['MM'] })
  const emptyExtraction = emptyRun.pipeline.extract({})
  assert.ok(emptyExtraction && typeof emptyExtraction === 'object', '抽取阶段必须返回结构化结果')
  assert.ok(emptyExtraction.clinical && typeof emptyExtraction.clinical === 'object', '抽取结果必须含临床 schema')
  assert.equal(Object.keys(emptyExtraction.clinical).length, 9, '临床 schema 必须是九字段')
  const emptyClinicalValues = Object.values(emptyExtraction.clinical)
  assert.equal(emptyClinicalValues.filter((value) => value === NA).length, 9, '空输入时九个临床字段必须全部为 n/a')
  assert.ok(emptyClinicalValues.every((value) => typeof value === 'string'), '临床字段必须规范化为字符串')
  assert.ok(emptyExtraction.molecular && typeof emptyExtraction.molecular === 'object', '抽取结果必须含分子 schema')
  const molecularKeys = Object.keys(emptyExtraction.molecular)
  assert.equal(molecularKeys.length, 3, '分子 schema 必须是三字段（变异、FISH、分子病理建议）')
  for (const key of molecularKeys) {
    assert.ok(Array.isArray(emptyExtraction.molecular[key]), '分子字段 ' + key + ' 必须是数组')
    assert.equal(emptyExtraction.molecular[key].length, 0, '缺失分子字段必须为空数组')
  }

  const filledRun = service.create({ knownEntities: ['MM'] })
  const filled = filledRun.pipeline.extract({
    entity: 'MM',
    primaryDiagnosis: 'Multiple myeloma IgG kappa',
    age: '68',
    ecog: '2',
    priorTherapies: 'KRD; TALQ',
    comorbidities: null,
    molecular: { variants: [{ gene: 'BRAF', protein: 'p.N581I' }] },
  })
  const filledValues = Object.values(filled.clinical)
  assert.equal(Object.keys(filled.clinical).length, 9, '临床 schema 字段数必须恒为九')
  assert.ok(filledValues.includes('Multiple myeloma IgG kappa'), '已提供的临床字段必须保留')
  assert.ok(filledValues.includes('KRD; TALQ'), '既往治疗字段必须保留')
  assert.equal(filledValues.filter((value) => value === NA).length, 5, '四个已提供字段之外的五个临床字段（含 null）必须为 n/a')
  assert.ok(filledValues.every((value) => typeof value === 'string'), '字段级校验后临床字段必须为字符串')
  assert.ok(stringsAmong(filled).includes('MM'), '实体感知抽取必须保留识别出的实体')
  assert.equal(filled.molecular.variants.length, 1, '已提供的分子变异必须保留')
  assert.equal(filled.molecular.variants[0].gene, 'BRAF', '分子变异内容必须原样保留')

  // 字段级校验反例：非对象输入被拒绝，且阶段不被推进。
  const invalidRun = service.create({ knownEntities: ['MM'] })
  assert.throws(() => invalidRun.pipeline.extract(null), Error, '抽取必须拒绝 null 输入')
  assert.throws(() => invalidRun.pipeline.extract('raw text'), Error, '抽取必须拒绝非对象输入')
  assert.throws(() => invalidRun.pipeline.extract([]), Error, '抽取必须拒绝数组输入')
  assert.throws(() => invalidRun.pipeline.route({ suggestedMode: 'guideline' }), Error, '阶段状态机必须拒绝跳步（未抽取即路由）')

  // ---------- (2) 三阶段增强：每阶段 temperature 0.1 与产物 ----------
  const enrichInput = {
    expandedQuestion: 'Second opinion: relapsed MM progressing after KRD and talquetamab',
    priorTherapyLines: 4,
    decisionRationale: 'prefer BCMA-directed option if eligible',
  }
  const enrichment = filledRun.pipeline.enrich(enrichInput)
  assert.ok(enrichment && typeof enrichment === 'object', '增强阶段必须返回记录')
  assert.equal(numbersAmong(enrichment).filter((value) => value === 0.1).length, 3, '三个增强子阶段必须各记录 temperature 0.1')
  assert.ok(!numbersAmong(enrichment).includes(0.3), '增强阶段不得记录聚合阶段的 0.3')
  assert.ok(includesString(enrichment, enrichInput.expandedQuestion), '问题扩展产物必须写入增强记录')
  assert.ok(includesString(enrichment, enrichInput.decisionRationale), '决策扩展产物必须写入增强记录')

  const secondOpinionToken = classificationToken(enrichment, [enrichInput.expandedQuestion, enrichInput.decisionRationale])
  assert.ok(secondOpinionToken.length > 0, '增强记录必须包含肿瘤委员会类型分类产物')

  const repeatRun = service.create({ knownEntities: ['MM'] })
  repeatRun.pipeline.extract({ entity: 'MM' })
  const repeatEnrichment = repeatRun.pipeline.enrich(enrichInput)
  assert.equal(
    classificationToken(repeatEnrichment, [enrichInput.expandedQuestion, enrichInput.decisionRationale]),
    secondOpinionToken,
    '相同输入的类型分类必须确定（可重复）',
  )

  const initialRun = service.create({ knownEntities: ['AML'] })
  initialRun.pipeline.extract({ entity: 'AML' })
  const initialEnrichment = initialRun.pipeline.enrich({ expandedQuestion: 'newly diagnosed AML, first-line induction', priorTherapyLines: 0 })
  const initialToken = classificationToken(initialEnrichment, ['newly diagnosed AML, first-line induction'])
  assert.ok(initialToken.length > 0, '初诊病例必须记录类型分类')
  assert.notEqual(initialToken, secondOpinionToken, '不同临床情形必须分类到不同类型（初诊 vs 二次意见）')

  // ---------- (3) 确定性路由 ----------
  // 3a. 有分子变异：即使外部路由建议 guideline，也必须强制 molecular。
  const variantRoute = filledRun.pipeline.route({ suggestedMode: 'guideline' })
  assert.equal(variantRoute.mode, 'molecular', '存在变异数据时必须强制 molecular')
  assert.equal(typeof variantRoute.reason, 'string', '强制路由必须记录原因')
  assert.ok(variantRoute.reason.length > 0, '强制路由原因不得为空')

  // 3b. 仅有 FISH 阳性也必须强制 molecular。
  const fishRun = buildThroughExecution(service, {
    extraction: { entity: 'MM', molecular: { fish: [{ probe: 't(4;14)', positive: true }] } },
    routeInput: { suggestedMode: 'guideline' },
  })
  assert.equal(fishRun.route.mode, 'molecular', '存在 FISH 结果时必须强制 molecular')

  // 3c. 实体不在配置实体表：通用回退，强制 advanced（跨疾病组检索），且原因不同于分子强制。
  const unknownRun = buildThroughExecution(service, {
    extraction: { entity: 'Diagnosis pending: suspected rare histiocytic neoplasm' },
    enrichInput: { expandedQuestion: 'relapsed disease, entity not yet established', priorTherapyLines: 2 },
    routeInput: { suggestedMode: 'guideline' },
  })
  assert.equal(unknownRun.route.mode, 'advanced', '实体无法识别时必须强制 advanced')
  assert.equal(typeof unknownRun.route.reason, 'string', '回退路由必须记录原因')
  assert.notEqual(unknownRun.route.reason, variantRoute.reason, '未知实体回退与分子强制必须记录不同原因')

  // 3d. 合法外部路由值被采纳。
  const guidelineRun = buildThroughExecution(service, {
    extraction: { entity: 'MM' },
    routeInput: { suggestedMode: 'guideline' },
  })
  assert.equal(guidelineRun.route.mode, 'guideline', '已知实体 + 合法路由建议必须采纳 guideline')
  const advancedRun = buildThroughExecution(service, {
    extraction: { entity: 'MM' },
    routeInput: { suggestedMode: 'advanced' },
  })
  assert.equal(advancedRun.route.mode, 'advanced', '已知实体 + 合法路由建议必须采纳 advanced')

  // 3e. 非法/缺失路由值被拒绝，回退 advanced 并记录原因（原因与“未知实体”不同）。
  const illegalRun = buildThroughExecution(service, {
    extraction: { entity: 'MM' },
    routeInput: { suggestedMode: 'surgery-only' },
  })
  assert.equal(illegalRun.route.mode, 'advanced', '非法路由值必须回退 advanced')
  assert.notEqual(illegalRun.route.reason, unknownRun.route.reason, '非法路由值必须与未知实体回退记录不同原因')
  assert.notEqual(illegalRun.route.reason, advancedRun.route.reason, '被采纳的 advanced 与非法回退必须记录不同原因')
  assert.ok(MODES.includes(illegalRun.route.mode), '回退结果必须仍是三种合法模式之一')

  const missingRouteRun = buildThroughExecution(service, {
    extraction: { entity: 'MM' },
    routeInput: {},
  })
  assert.equal(missingRouteRun.route.mode, 'advanced', '缺失路由结果时必须回退 advanced')

  // ---------- (4) 级联降级 ----------
  const noSourcesRun = buildThroughExecution(service, {
    routeInput: { suggestedMode: 'advanced' },
    executeInput: { caseMemoryHits: 0, literatureHits: 0 },
  })
  assert.ok(includesString(noSourcesRun.execution, 'no sources'), "检索与文献均无命中时必须记录 'no sources'")
  assert.ok(booleansAmong(noSourcesRun.execution).includes(true), '无来源时必须标记为已降级')
  const noSourcesAggregate = noSourcesRun.pipeline.aggregate({
    decision: 'Plain-LLM provisional recommendation',
    reason: 'No grounding evidence retrieved',
  })
  assert.ok(includesString(noSourcesAggregate, 'no sources'), '降级原因必须写入聚合元数据')
  assert.ok(booleansAmong(noSourcesAggregate).includes(true), '聚合元数据必须保留降级标记')

  const groundedRun = buildThroughExecution(service, {
    executeInput: { caseMemoryHits: 2, literatureHits: 1 },
  })
  for (const reason of DEGRADE_REASONS) {
    assert.ok(!includesString(groundedRun.execution, reason), '有来源时不得记录失败原因 ' + reason)
  }
  const groundedAggregate = groundedRun.pipeline.aggregate({ decision: 'Grounded recommendation', reason: 'Precedent + literature' })
  for (const reason of DEGRADE_REASONS) {
    assert.ok(!includesString(groundedAggregate, reason), '有来源时聚合元数据不得含失败原因 ' + reason)
  }

  const irrelevantRun = buildThroughExecution(service, {
    executeInput: { caseMemoryHits: 2, literatureHits: 1, allSourcesIrrelevant: true },
  })
  assert.ok(includesString(irrelevantRun.execution, 'all sources irrelevant'), "来源被相关性过滤清空时必须记录 'all sources irrelevant'")

  const synthesisRun = buildThroughExecution(service, {
    executeInput: { caseMemoryHits: 3, literatureHits: 0, synthesisError: true },
  })
  assert.ok(includesString(synthesisRun.execution, 'LLM synthesis error'), "合成调用失败时必须记录 'LLM synthesis error'")

  // ---------- (5) 聚合：temperature 0.3 与 decision/reason/molecularReport 校验 ----------
  const filledExecution = filledRun.pipeline.execute({ caseMemoryHits: 0, literatureHits: 0 })
  assert.ok(includesString(filledExecution, 'no sources'), '分子病例无来源时必须记录 no sources')
  const aggregate = filledRun.pipeline.aggregate({
    decision: 'Encorafenib + binimetinib within a clinical trial',
    reason: 'BRAF p.N581I likely oncogenic; no similar precedent retrieved',
    molecularReport: 'BRAF p.N581I: likely oncogenic (+9 points)',
  })
  assert.ok(numbersAmong(aggregate).includes(0.3), '聚合阶段必须记录 temperature 0.3')
  assert.ok(includesString(aggregate, 'Encorafenib + binimetinib within a clinical trial'), '聚合产物必须保留 decision')
  assert.ok(includesString(aggregate, 'BRAF p.N581I likely oncogenic; no similar precedent retrieved'), '聚合产物必须保留 reason')
  assert.ok(includesString(aggregate, 'BRAF p.N581I: likely oncogenic (+9 points)'), '分子模式必须保留 molecularReport')

  // 结构校验反例：缺少 decision/reason 或 molecularReport 类型错误必须被拒绝，且状态机不被破坏。
  const rejectRun = buildThroughExecution(service, {})
  assert.throws(() => rejectRun.pipeline.aggregate({ decision: '', reason: 'r' }), Error, '缺少 decision 的聚合必须被拒绝')
  assert.throws(() => rejectRun.pipeline.aggregate({ decision: 'd', reason: '  ' }), Error, '缺少 reason 的聚合必须被拒绝')
  assert.throws(() => rejectRun.pipeline.aggregate({ decision: 'd', reason: 'r', molecularReport: 5 }), Error, 'molecularReport 类型错误必须被拒绝')
  const recovered = rejectRun.pipeline.aggregate({ decision: 'd', reason: 'r' })
  assert.ok(recovered && typeof recovered === 'object', '拒绝非法聚合后仍必须能提交合法聚合（状态未被破坏）')

  // ---------- 审计 trace 与阶段状态机 ----------
  const trace = filledRun.pipeline.trace
  assert.ok(Array.isArray(trace), 'trace 必须是数组')
  assert.ok(trace.length >= STAGES.length, '五个阶段转换必须各产生 trace 条目')
  const traceText = JSON.stringify(trace)
  for (const stage of STAGES) {
    assert.ok(traceText.includes(stage), 'trace 必须记录阶段 ' + stage)
  }
  assert.ok(traceText.includes('molecular'), 'trace 必须记录路由模式')
  assert.ok(traceText.includes(variantRoute.reason), 'trace 必须记录路由原因')
  assert.ok(traceText.includes('no sources'), 'trace 必须记录降级原因')
  assert.throws(() => filledRun.pipeline.aggregate({ decision: 'd', reason: 'r' }), Error, '完成后的流水线必须拒绝再次聚合')

  // ---------- 带插件前缀的 prompt section 暴露，且随真实状态变化 ----------
  const firstAssembly = await ctx.systemPrompt.assemble({})
  assert.ok(firstAssembly && Array.isArray(firstAssembly.sections), 'systemPrompt.assemble 必须返回 sections')
  const ours = firstAssembly.sections.filter((section) => typeof section.name === 'string' && section.name.startsWith(PREFIX))
  assert.equal(ours.length, 1, '插件必须注册且仅注册一个带前缀的 prompt section')
  const section = ours[0]
  assert.equal(typeof section.text, 'string', 'section.text 必须解析为字符串')
  assert.ok(section.text.includes(filledRun.id), 'section 必须暴露活动流水线 id')
  assert.ok(section.text.includes('molecular'), 'section 必须暴露路由模式')
  assert.ok(section.text.includes('no sources'), 'section 必须暴露降级原因')

  const liveRun = service.create({ knownEntities: ['MM'] })
  const liveExtraction = liveRun.pipeline.extract({ entity: 'UnlistedEntityX' })
  assert.ok(liveExtraction, '新流水线必须可抽取')
  liveRun.pipeline.enrich({ expandedQuestion: 'second opinion on unclassified entity', priorTherapyLines: 3 })
  const liveRoute = liveRun.pipeline.route({ suggestedMode: 'guideline' })
  assert.equal(liveRoute.mode, 'advanced', '未列实体在真实服务中必须回退 advanced')

  const secondAssembly = await ctx.systemPrompt.assemble({})
  const secondSection = secondAssembly.sections.find((candidate) => candidate.name === section.name)
  assert.ok(secondSection, '同一带前缀 section 必须持续可见')
  assert.notEqual(secondSection.text, section.text, '流水线状态变化后 section 文本必须随之变化')
  assert.ok(secondSection.text.includes(liveRun.id), 'section 必须暴露新流水线 id')
  assert.ok(secondSection.text.includes('advanced'), 'section 必须暴露新的路由模式')

  // ---------- 服务生命周期 ----------
  assert.ok(service.list().includes(filledRun.id), '活动流水线必须出现在服务清单中')
  service.dispose(filledRun.id)
  assert.equal(service.get(filledRun.id), null, 'dispose 后流水线不得可检索')
  assert.ok(!service.list().includes(filledRun.id), 'dispose 后流水线不得出现在清单中')
}

/** 真实 Agent 回合：机制状态必须进入模型实际收到的上下文，并随输入变化。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH context')
  assert.equal(role, 'orchestration', '本 Entry 声明为 orchestration 角色，收到：' + role)
  assert.equal(typeof entryId, 'string', 'integrationCheck 需要已安装 Entry 标识')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主 runTask')
  const service = getService(ctx, assert)

  let molecularId = null
  let fallbackId = null

  // 回合 1：分子病例 —— 真实服务路由为 molecular，检索/文献均无命中 → no sources。
  const task1 = await runTask({
    prompt: TASK1 + '：请依据当前 HemaGuide 流水线状态，报告路由模式与降级原因。',
    responses: ['mode=molecular; degraded=true; reason=no sources'],
    before(agent) {
      assert.ok(agent, 'before 钩子必须收到真实 Agent 句柄')
      const created = service.create({ knownEntities: ['MM', 'AML', 'DLBCL'] })
      molecularId = created.id
      const pipeline = created.pipeline
      pipeline.extract({
        entity: 'MM',
        primaryDiagnosis: 'Multiple myeloma IgG kappa',
        molecular: { variants: [{ gene: 'BRAF', protein: 'p.N581I' }] },
      })
      const enrichment = pipeline.enrich({
        expandedQuestion: 'Progressive disease after talquetamab; which BCMA-directed option next?',
        priorTherapyLines: 5,
      })
      assert.equal(numbersAmong(enrichment).filter((value) => value === 0.1).length, 3, '真实任务中增强阶段也必须记录三个 0.1')
      const route = pipeline.route({ suggestedMode: 'guideline' })
      assert.equal(route.mode, 'molecular', '真实任务中分子数据必须强制路由 molecular')
      const execution = pipeline.execute({ caseMemoryHits: 0, literatureHits: 0 })
      assert.ok(includesString(execution, 'no sources'), '真实任务中无来源必须记录 no sources')
      const aggregate = pipeline.aggregate({
        decision: 'BRAF/MEK inhibition within a clinical trial',
        reason: 'Likely oncogenic variant; no similar precedent case retrieved',
        molecularReport: 'BRAF p.N581I: likely oncogenic',
      })
      assert.ok(includesString(aggregate, 'no sources'), '真实任务中降级原因必须进入聚合元数据')
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length === 1, '任务 1 必须恰好产生一次模型请求（一条声明响应）')
      const text = requestText(requests[0])
      assert.ok(text.includes(TASK1), '模型请求必须携带提交的用户提示')
      assert.ok(molecularId, 'before 钩子必须在真实回合内完成服务调用')
      assert.equal(countOccurrences(text, molecularId), 1, '单个请求正文中活动流水线 id 必须恰好出现一次（无重复注入）')
      assert.ok(text.includes('molecular'), '模型必须看到 molecular 路由结果')
      assert.ok(text.includes('no sources'), '模型必须看到降级原因 no sources')
      for (const stage of STAGES) {
        assert.ok(text.includes(stage), '模型必须看到可审计的阶段记录 ' + stage)
      }
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, '真实回合必须记录 assistant/message 事件')
      assert.equal(textOf(assistant.data.message.content), 'mode=molecular; degraded=true; reason=no sources', '最终回复必须是确定性模型响应')
      assert.equal(events.filter((event) => event.type === 'tool/call').length, 0, '该扩展不调度工具，回合内不得出现虚构工具调用')
      assert.ok(events.some((event) => event.type === 'user/message'), '真实回合必须记录 user/message 事件')
    },
  })
  assert.ok(task1 && Array.isArray(task1.events), 'runTask 必须返回真实事件')

  // 回合 2：未知实体 + 来源全不相关 —— 回退 advanced，降级原因 all sources irrelevant；
  // 同时释放回合 1 的流水线，验证上下文随真实状态变化而不是缓存旧文本。
  await runTask({
    prompt: TASK2 + '：请依据当前 HemaGuide 流水线状态，报告路由模式与降级原因。',
    responses: ['mode=advanced; degraded=true; reason=all sources irrelevant'],
    before(agent) {
      assert.ok(agent, 'before 钩子必须收到真实 Agent 句柄')
      if (molecularId) service.dispose(molecularId)
      const created = service.create({ knownEntities: ['MM', 'AML', 'DLBCL'] })
      fallbackId = created.id
      const pipeline = created.pipeline
      pipeline.extract({ entity: 'Diagnosis pending: suspected rare histiocytic neoplasm' })
      pipeline.enrich({ expandedQuestion: 'relapsed disease after two lines, entity not yet established', priorTherapyLines: 2 })
      const route = pipeline.route({ suggestedMode: 'guideline' })
      assert.equal(route.mode, 'advanced', '真实任务中不可识别实体必须回退 advanced')
      const execution = pipeline.execute({ caseMemoryHits: 2, literatureHits: 1, allSourcesIrrelevant: true })
      assert.ok(includesString(execution, 'all sources irrelevant'), '真实任务中来源全不相关必须记录 all sources irrelevant')
      pipeline.aggregate({
        decision: 'Diagnostic workup before therapy selection',
        reason: 'No relevant precedent case or literature after relevance filtering',
      })
    },
    after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length === 1, '任务 2 必须恰好产生一次模型请求（一条声明响应）')
      const text = requestText(requests[0])
      assert.ok(text.includes(TASK2), '模型请求必须携带任务 2 的用户提示')
      assert.ok(fallbackId, 'before 钩子必须在真实回合内完成服务调用')
      assert.equal(countOccurrences(text, fallbackId), 1, '新流水线 id 在单个请求正文中必须恰好出现一次')
      assert.ok(text.includes('advanced'), '模型必须看到回退 advanced 的路由结果')
      assert.ok(text.includes('all sources irrelevant'), '模型必须看到降级原因 all sources irrelevant')
      assert.equal(countOccurrences(text, molecularId), 0, '已释放流水线不得继续出现在模型上下文中')
      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, '真实回合必须记录 assistant/message 事件')
      assert.equal(textOf(assistant.data.message.content), 'mode=advanced; degraded=true; reason=all sources irrelevant', '最终回复必须是确定性模型响应')
      assert.equal(events.filter((event) => event.type === 'tool/call').length, 0, '该扩展不调度工具，回合内不得出现虚构工具调用')
    },
  })
}