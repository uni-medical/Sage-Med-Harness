// LOCKED: false
/**
 * 独立验收（evaluationFeedback，论文 MedGuards，arXiv:2606.25651v2）：KPCS 评估反馈。
 *
 * 论文依据（不读旧实现，只依据原文与用例事实）：
 * - 式(7)：K(Sc,Sr)=n/m；n 为纠正句命中的标注关键词数，m 为参考句标注关键词数；
 *   “若纠正句中不含任何关键词，分数置零”。A.12 明确关键词检查为精确字符串匹配。
 * - 式(8)：M=(ROUGE-1+BERTScore+BLEURT)/3；A.1 明确 ROUGE-1 为一元词召回。
 * - 式(9)：KPCS=α·K+(1−α)·M；α 默认 0.5（A.8）。
 * - 图2 / 表13：自一致性率=共识/(共识+仲裁)，按 detection / localization 分阶段；
 *   表5 的 vote/debate 只是对照记录，不进入该分母。
 *
 * 夹具事实（独立计算，见 fixture-precheck.mjs）：
 *   Sr = "Continue heparin drip and apply zinc oxide moisture barrier."（9 个一元词）
 *   标注关键词 ['heparin','zinc oxide','antibiotics']，m=3。Sr 本身只含 heparin 与
 *   zinc oxide，故 Sr 自评 K=2/3、CORRECTION_PARTIAL='Continue heparin drip.' 的
 *   K=1/3、CORRECTION_FULL（三个关键词都出现）的 K=1。旧检查把 Sr 自评固定为
 *   K=1 又固定 PARTIAL 为 1/3，两个期望互相矛盾；本检查按同一 m=3 分别计算。
 *
 * 边界：只通过 ctx 暴露的真实服务、真实工具注册表、真实 Agent 回合断言；不导入
 * 插件源码，不复制安装自测，不请求外部模型。BERTScore/BLEURT 安装实现是确定性
 * 词汇代理，注入真实打分器属于构造期选项，由安装自测覆盖；此处验证默认代理的
 * 确定性、[0,1] 边界、M 是三指标均值，以及这些文本度量不构成诊断的披露。
 */

const SERVICE_NAME = 'medguardsKpcsEvaluator'
const PROMPT_SECTION_HINT = /KPCS/

const REFERENCE = 'Continue heparin drip and apply zinc oxide moisture barrier.'
const CORRECTION_FULL =
  'Continue heparin drip and apply zinc oxide moisture barrier. Complete the antibiotics course.'
const CORRECTION_PARTIAL = 'Continue heparin drip.'
const CORRECTION_NONE = 'Start metformin 500 mg daily.'
const KEYWORDS = ['heparin', 'zinc oxide', 'antibiotics']
const REFERENCE_TOKENS = 9
const ALPHA = 0.5
const KEYWORD_COUNT = 3
const PARTIAL_ROUGE1 = 3 / REFERENCE_TOKENS // continue / heparin / drip

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function near(actual, expected, tolerance = 1e-9) {
  return isNum(actual) && isNum(expected) && Math.abs(actual - expected) <= tolerance
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value))
}

/** 只从 content 文本块取正文，不递归整个事件/请求对象，也不收集元数据字符串。 */
function blockText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 请求正文：按真实消息结构读取文本块，先分行再规范化所选行。 */
function pushLines(lines, value) {
  if (typeof value === 'string') {
    for (const line of value.split('\n')) lines.push(line.replace(/\s+/g, ' ').trim())
  } else if (Array.isArray(value)) {
    for (const block of value) pushLines(lines, block && typeof block === 'object' ? block.text : block)
  }
}

/** 请求正文：按真实消息结构读取文本块（含 system），先分行再规范化所选行。 */
function requestLines(request) {
  const lines = []
  pushLines(lines, request?.system)
  const messages = Array.isArray(request?.messages) ? request.messages : []
  for (const message of messages) pushLines(lines, message?.content)
  return lines.filter(Boolean)
}

/** 模型请求里的工具名：兼容 {name} 与 {function:{name}} 两种真实线格式。 */
function toolNames(request) {
  const tools = Array.isArray(request?.tools) ? request.tools : []
  return tools
    .map((tool) => (tool && typeof tool.name === 'string' ? tool.name : tool?.function?.name ?? tool?.tool?.name))
    .filter((name) => typeof name === 'string')
}

function numbersIn(text) {
  const matches = String(text).match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi)
  return matches ? matches.map(Number).filter(isNum) : []
}

function hasNear(text, expected, tolerance) {
  return numbersIn(text).some((value) => near(value, expected, tolerance))
}

function stageBucket(stats, stage) {
  const containers = [stats && stats.stages, stats && stats.byStage, stats && stats.stage]
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue
    const bucket = container[stage]
    if (bucket && typeof bucket === 'object' && isNum(bucket.consensus) && isNum(bucket.arbitration)) {
      return bucket
    }
  }
  return null
}

/* ------------------------------------------------------------------ *
 * 工具 schema 的语义绑定：不硬编码旧参数名，只要求 KPCS/分阶段语义存在且必填。
 * ------------------------------------------------------------------ */

function findKey(properties, namePattern, descriptionPattern) {
  for (const [key, spec] of Object.entries(properties)) {
    if (namePattern.test(key)) return key
  }
  for (const [key, spec] of Object.entries(properties)) {
    const description = spec && typeof spec.description === 'string' ? spec.description : ''
    if (descriptionPattern.test(description)) return key
  }
  return undefined
}

function propertiesOf(definition) {
  const parameters = definition && definition.parameters
  if (!parameters || typeof parameters !== 'object' || parameters.type !== 'object') return null
  const properties = parameters.properties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return null
  const required = Array.isArray(parameters.required) ? parameters.required : []
  return { parameters, properties, required }
}

/** 找到 KPCS 评分工具：同时具备 reference / corrected / keywords 三类参数。 */
function findScoreTool(definitions) {
  for (const definition of definitions) {
    const shape = propertiesOf(definition)
    if (!shape) continue
    const reference = findKey(shape.properties, /reference|gold/i, /reference|gold/i)
    const corrected = findKey(shape.properties, /correct|hypothesis|candidate/i, /corrected|correction/i)
    const keywords = findKey(shape.properties, /keyword/i, /keyword/i)
    if (reference && corrected && keywords) {
      return { name: definition.name, description: String(definition.description ?? ''), ...shape, reference, corrected, keywords }
    }
  }
  return null
}

/** 找到分阶段自一致性工具：具备两个判定与阶段参数。 */
function findStageTool(definitions) {
  for (const definition of definitions) {
    const shape = propertiesOf(definition)
    if (!shape) continue
    const stage = findKey(shape.properties, /stage|phase/i, /stage|phase/i)
    const first = findKey(shape.properties, /agent[\s_-]*1|first|primary/i, /first|primary/i)
    const second = findKey(shape.properties, /agent[\s_-]*2|second|peer|partner/i, /second|peer|partner/i)
    if (stage && first && second) {
      return { name: definition.name, description: String(definition.description ?? ''), ...shape, stage, first, second }
    }
  }
  return null
}

function assertToolShape(assert, scoreTool, stageTool) {
  assert.ok(scoreTool, '必须注册模型可见的 KPCS 评分工具（reference/corrected/keywords）')
  assert.ok(stageTool, '必须注册模型可见的分阶段自一致性工具（stage/两个判定）')
  assert.ok(scoreTool.required.includes(scoreTool.reference), '评分工具必须要求 reference')
  assert.ok(scoreTool.required.includes(scoreTool.corrected), '评分工具必须要求 corrected')
  assert.ok(scoreTool.required.includes(scoreTool.keywords), '评分工具必须要求 keywords')
  assert.ok(stageTool.required.includes(stageTool.first), '阶段工具必须要求第一个判定')
  assert.ok(stageTool.required.includes(stageTool.second), '阶段工具必须要求第二个判定')
  assert.equal(scoreTool.properties[scoreTool.keywords].type, 'array', 'keywords 必须是数组参数')
}

/** 用真实工具 schema 构造评分入参：与直接服务调用使用完全相同的输入。 */
function scoreArguments(scoreTool, corrected) {
  return {
    [scoreTool.reference]: REFERENCE,
    [scoreTool.corrected]: corrected,
    [scoreTool.keywords]: [...KEYWORDS],
  }
}

function stageArguments(stageTool, stage, first, second) {
  return {
    [stageTool.stage]: stage,
    [stageTool.first]: first,
    [stageTool.second]: second,
  }
}

async function executeTool(ctx, name, args, id) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  })
  const outcome = batch && Array.isArray(batch.results) ? batch.results[0]?.result : undefined
  return outcome
}

/** 负例专用：宿主若直接抛错也等价于“调用失败”，但仍须带可见原因。 */
async function executeToolOutcome(ctx, name, args, id) {
  try {
    const outcome = await executeTool(ctx, name, args, id)
    if (outcome) return outcome
    return { isError: true, value: undefined, content: [{ type: 'text', text: 'no tool result returned' }] }
  } catch (error) {
    return { isError: true, value: undefined, content: [{ type: 'text', text: String(error && error.message || error) }] }
  }
}

/* ------------------------------------------------------------------ *
 * 评分机制的独立期望
 * ------------------------------------------------------------------ */

function assertScoring(assert, evaluator) {
  assert.equal(evaluator.alpha, ALPHA, '默认 α 必须是论文设置 0.5')

  const full = evaluator.score(CORRECTION_FULL, REFERENCE, KEYWORDS)
  const partial = evaluator.score(CORRECTION_PARTIAL, REFERENCE, KEYWORDS)
  const none = evaluator.score(CORRECTION_NONE, REFERENCE, KEYWORDS)
  const referenceSelf = evaluator.score(REFERENCE, REFERENCE, KEYWORDS)

  // 式(7)：m 是参考句标注关键词数；三个关键词都出现时 K=1。
  assert.equal(full.keywordCount, KEYWORD_COUNT, 'm 必须是参考句标注关键词数 3')
  assert.equal(full.hits, 3)
  assert.ok(near(full.k, 1), `完整关键词纠正句 K 应为 1，实际 ${full.k}`)
  assert.equal(partial.hits, 1)
  assert.ok(near(partial.k, 1 / 3), `部分纠正句 K 应为 1/3，实际 ${partial.k}`)
  assert.equal(none.hits, 0)
  assert.ok(near(none.k, 0), '不含任何标注关键词时 K 必须为 0')
  // 夹具事实：参考句本身不含 antibiotics，故参考句自评 2/3（不是 1）。
  assert.equal(referenceSelf.hits, 2)
  assert.ok(near(referenceSelf.k, 2 / 3), `参考句自评 K 应为 2/3，实际 ${referenceSelf.k}`)

  // 式(8)：M 是三项的算术平均；ROUGE-1 是一元词召回，分母 9。
  assert.ok(near(partial.rouge1, PARTIAL_ROUGE1, 1e-9), `ROUGE-1 应为 3/9，实际 ${partial.rouge1}`)
  assert.ok(near(partial.m, mean([partial.rouge1, partial.bertscore, partial.bleurt])),
    'M 必须是 ROUGE-1/BERTScore/BLEURT 的算术平均')
  for (const [label, value] of [
    ['rouge1', partial.rouge1], ['bertscore', partial.bertscore],
    ['bleurt', partial.bleurt], ['m', partial.m], ['k', partial.k], ['kpcs', partial.kpcs],
  ]) {
    assert.ok(isNum(value) && value >= 0 && value <= 1, `${label} 必须在 [0,1] 内，实际 ${value}`)
  }
  assert.ok(!near(partial.bertscore, partial.rouge1, 1e-6), 'M 不能把 ROUGE-1 重复三次')
  assert.ok(!near(partial.bleurt, partial.rouge1, 1e-6), 'BLEURT 分量必须独立于 ROUGE-1')
  assert.ok(full.rouge1 > partial.rouge1, '完整纠正句的词召回必须高于部分纠正句')

  // 式(9)：逐例独立复核 αK+(1−α)M。
  for (const [label, result, k] of [
    ['full', full, 1], ['partial', partial, 1 / 3], ['none', none, 0],
    ['referenceSelf', referenceSelf, 2 / 3],
  ]) {
    const expected = ALPHA * k + (1 - ALPHA) * result.m
    assert.ok(near(result.kpcs, expected, 1e-9), `${label} KPCS 必须等于 0.5K+0.5M（期望 ${expected}，实际 ${result.kpcs}）`)
  }
  assert.ok(full.kpcs > partial.kpcs && partial.kpcs > none.kpcs,
    `关键词覆盖更高的纠正句 KPCS 必须更高：full=${full.kpcs} partial=${partial.kpcs} none=${none.kpcs}`)

  // 确定性：同输入同输出，且默认代词不随调用变化。
  const again = evaluator.score(CORRECTION_PARTIAL, REFERENCE, KEYWORDS)
  assert.deepEqual(again, partial, '确定性评分：相同输入必须给出相同输出')
  assert.deepEqual(evaluator.score(CORRECTION_FULL, REFERENCE, KEYWORDS), full)

  // 边界与反例：空关键词、空纠正句、非字符串输入都必须是有限总函数。
  const noKeywords = evaluator.score(CORRECTION_FULL, REFERENCE, [])
  assert.equal(noKeywords.keywordCount, 0)
  assert.ok(near(noKeywords.k, 0) && Number.isFinite(noKeywords.kpcs), '空关键词集合 K=0 且有限')
  const emptyCorrection = evaluator.score('', REFERENCE, KEYWORDS)
  assert.ok(near(emptyCorrection.k, 0) && near(emptyCorrection.rouge1, 0), '空纠正句命中 0 且 ROUGE-1=0')
  const dirty = evaluator.score(null, REFERENCE, KEYWORDS)
  assert.ok(near(dirty.k, 0) && Number.isFinite(dirty.kpcs), '非字符串纠正句不得产生 NaN')
  // 关键词参数必须被真实读取：重复/大小写/空白归一后 m 仍为 3。
  const normalized = evaluator.score(CORRECTION_PARTIAL, REFERENCE, ['Heparin', 'heparin', ' zinc oxide ', 'antibiotics'])
  assert.equal(normalized.keywordCount, 3, '关键词必须去重并归一')
  assert.equal(normalized.hits, 1)
  assert.ok(near(normalized.k, 1 / 3))
}

/* ------------------------------------------------------------------ *
 * 真实宿主：服务、工具注册、阶段统计
 * ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定真实 Entry')
  assert.equal(role, 'evaluationFeedback')

  const evaluator = ctx.reflect.get(SERVICE_NAME)
  assert.ok(evaluator && typeof evaluator.score === 'function',
    `必须注册声明的评分服务 ${SERVICE_NAME}`)
  assert.equal(typeof evaluator.stats, 'function')
  assert.equal(typeof evaluator.observe, 'function')

  assertScoring(assert, evaluator)

  // 分阶段自一致性：真实服务、按会话隔离；非阶段事件不污染分母。
  const sessionA = { id: `independent-runtime-${globalThis.crypto.randomUUID()}` }
  const sessionB = { id: `independent-runtime-${globalThis.crypto.randomUUID()}` }

  const consensusEvent = evaluator.observe(sessionA, { type: 'medguards/consensus', data: { stage: 'localization' } })
  assert.ok(consensusEvent && consensusEvent.kind === 'consensus', 'observe 必须识别共识事件')
  assert.equal(evaluator.observe(sessionA, { type: 'medguards/arbitration', stage: 'detection' }).kind, 'arbitration')
  assert.equal(evaluator.observe(sessionA, { type: 'assistant/message', data: {} }), null, '非阶段事件必须被忽略')
  evaluator.observe(sessionA, { type: 'medguards/vote', stage: 'detection' })

  const statsA = evaluator.stats(sessionA.id)
  assert.equal(statsA.consensus, 1)
  assert.equal(statsA.arbitration, 1)
  assert.equal(statsA.votes, 1)
  assert.equal(statsA.total, 2, 'vote/debate 不得进入共识+仲裁分母')
  assert.ok(near(statsA.selfConsistencyRate, 0.5), `总自一致性率应为 0.5，实际 ${statsA.selfConsistencyRate}`)

  const detection = stageBucket(statsA, 'detection')
  const localization = stageBucket(statsA, 'localization')
  assert.ok(detection && localization, 'stats 必须按 detection/localization 分阶段')
  assert.equal(detection.arbitration, 1)
  assert.equal(detection.consensus, 0)
  assert.ok(near(detection.selfConsistencyRate, 0), 'detection 阶段率应为 0（唯一记录是仲裁）')
  assert.equal(localization.consensus, 1)
  assert.equal(localization.arbitration, 0)
  assert.ok(near(localization.selfConsistencyRate, 1), 'localization 阶段率应为 1（唯一记录是共识）')

  const statsB = evaluator.stats(sessionB.id)
  assert.equal(statsB.total, 0, '不同会话的统计必须隔离')
  assert.equal(statsB.selfConsistencyRate, null, '无样本时率必须是 null 而不是 0')
  const aggregate = evaluator.stats()
  assert.ok(aggregate.total >= 2, '聚合统计必须包含会话记录')

  // 真实工具注册表：模型可见工具及其 JSON Schema。
  const definitions = [...ctx.tools.definitions()]
  const scoreTool = findScoreTool(definitions)
  const stageTool = findStageTool(definitions)
  assertToolShape(assert, scoreTool, stageTool)
  const definitionsHint = (scoreTool.description + ' ' + stageTool.description).toLowerCase()
  assert.ok(/kpcs/.test(definitionsHint), '评分工具描述必须向模型说明 KPCS')
  assert.ok(/deterministic|local computation|no model call/.test(definitionsHint),
    '工具描述必须声明确定性本地计算（BERTScore/BLEURT 为代词而非外部模型）')

  // 通过真实工具执行面评分：入参与直接服务调用完全一致，结果必须一致。
  const partialOutcome = await executeTool(ctx, scoreTool.name, scoreArguments(scoreTool, CORRECTION_PARTIAL), 'indep-score-partial')
  assert.ok(partialOutcome && partialOutcome.isError === false, '评分工具必须真实执行成功')
  const partialValue = partialOutcome.value
  assert.ok(partialValue && typeof partialValue === 'object', '评分工具必须返回结构化值')
  assert.ok(near(partialValue.k, 1 / 3), `工具 K 应为 1/3，实际 ${partialValue.k}`)
  const directPartial = evaluator.score(CORRECTION_PARTIAL, REFERENCE, KEYWORDS)
  assert.ok(near(partialValue.kpcs, directPartial.kpcs, 1e-9),
    `同一入参下工具 KPCS 必须等于服务 KPCS（工具 ${partialValue.kpcs} vs 服务 ${directPartial.kpcs}）`)
  assert.ok(near(partialValue.m, mean([partialValue.rouge1, partialValue.bertscore, partialValue.bleurt])))
  const partialText = blockText(partialOutcome.content)
  assert.ok(partialText.includes('KPCS'), '模型可见工具结果必须包含 KPCS 反馈')
  assert.ok(hasNear(partialText, directPartial.kpcs, 5e-3), '工具正文必须向模型给出 KPCS 数值')

  // 输入敏感：完整关键词纠正句必须给出 K=1，且 KPCS 与部分句不同。
  const fullOutcome = await executeTool(ctx, scoreTool.name, scoreArguments(scoreTool, CORRECTION_FULL), 'indep-score-full')
  assert.ok(fullOutcome && fullOutcome.isError === false)
  const directFull = evaluator.score(CORRECTION_FULL, REFERENCE, KEYWORDS)
  assert.ok(near(fullOutcome.value.k, 1), '完整关键词纠正句经工具也必须得到 K=1')
  assert.ok(near(fullOutcome.value.kpcs, directFull.kpcs, 1e-9))
  assert.ok(Math.abs(fullOutcome.value.kpcs - partialValue.kpcs) > 0.05,
    '不同输入（完整 vs 部分关键词）必须产生不同的 KPCS，不能硬编码输出')

  // 缺失/非法输入的失败识别：真实工具必须报错而不是伪造评分。
  const missing = await executeToolOutcome(ctx, scoreTool.name,
    { [scoreTool.corrected]: CORRECTION_PARTIAL, [scoreTool.keywords]: [...KEYWORDS] }, 'indep-score-invalid')
  assert.ok(missing && missing.isError === true, '缺失 reference 的评分调用必须失败')
  assert.equal(missing.value, undefined, '失败的评分调用不得返回评分值')
  assert.ok(blockText(missing.content).length > 0, '失败结果必须带模型可见原因')

  const badVerdict = await executeToolOutcome(ctx, stageTool.name,
    stageArguments(stageTool, 'detection', '', 'INCORRECT'), 'indep-stage-invalid')
  assert.ok(badVerdict && badVerdict.isError === true, '空判定必须被阶段工具拒绝')

  // 真实阶段工具：一致→consensus，冲突→arbitration，并按阶段更新率。
  const agreement = await executeTool(ctx, stageTool.name,
    stageArguments(stageTool, 'detection', 'INCORRECT', 'INCORRECT'), 'indep-stage-agree')
  assert.ok(agreement && agreement.isError === false)
  assert.equal(agreement.value.decision, 'consensus')
  assert.equal(agreement.value.stage, 'detection')
  const conflict = await executeTool(ctx, stageTool.name,
    stageArguments(stageTool, 'localization', 'INCORRECT', 'CORRECT'), 'indep-stage-conflict')
  assert.ok(conflict && conflict.isError === false)
  assert.equal(conflict.value.decision, 'arbitration')
  assert.equal(conflict.value.stage, 'localization')
  const toolDetection = stageBucket(conflict.value.stats, 'detection')
  const toolLocalization = stageBucket(conflict.value.stats, 'localization')
  assert.ok(toolDetection && toolLocalization, '阶段工具必须返回分阶段统计')
  assert.equal(toolDetection.consensus, 1)
  assert.equal(toolDetection.arbitration, 0)
  assert.equal(toolLocalization.consensus, 0)
  assert.equal(toolLocalization.arbitration, 1)
  const stageText = blockText(agreement.content) + '\n' + blockText(conflict.content)
  assert.ok(/detection/i.test(stageText) && /localization/i.test(stageText),
    '阶段工具正文必须向模型标明阶段')
  assert.ok(/consensus/i.test(stageText) && /arbitration/i.test(stageText),
    '阶段工具正文必须向模型反馈共识/仲裁统计')

  // 未知阶段不得被静默计入 detection 或 localization。
  const beforeUnknown = evaluator.stats()
  const unknown = await executeToolOutcome(ctx, stageTool.name,
    stageArguments(stageTool, 'triage', 'A', 'B'), 'indep-stage-unknown')
  const afterUnknown = evaluator.stats()
  for (const stage of ['detection', 'localization']) {
    const before = stageBucket(beforeUnknown, stage)
    const after = stageBucket(afterUnknown, stage)
    assert.equal(after.consensus + after.arbitration, before.consensus + before.arbitration,
      `未知阶段不得静默计入 ${stage} 统计`)
  }
  if (unknown.isError === false) {
    assert.equal(unknown.value.stage, 'triage', '未列入论文阶段的比较必须单独归桶而不是改写阶段')
    assert.ok(/triage/i.test(blockText(unknown.content)), '未知阶段必须向模型标明实际归桶阶段')
  } else {
    assert.ok(blockText(unknown.content).length > 0, '被拒绝的未知阶段必须带可见原因')
  }
}

/* ------------------------------------------------------------------ *
 * 真实 Agent 回合：工具反馈进入模型上下文，阶段统计绑定真实会话
 * ------------------------------------------------------------------ */

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0)
  assert.equal(role, 'evaluationFeedback')
  assert.equal(typeof runTask, 'function', '集成阶段必须由宿主提供真实 runTask')

  const evaluator = ctx.reflect.get(SERVICE_NAME)
  assert.ok(evaluator && typeof evaluator.score === 'function', `必须注册评分服务 ${SERVICE_NAME}`)

  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 必须异步返回 sections')
  const kpcsSections = assembled.sections.filter((section) => PROMPT_SECTION_HINT.test(String(section?.text ?? '')))
  assert.ok(kpcsSections.length > 0, '真实提示组装中必须包含 KPCS 反馈节')
  const sectionHeader = String(kpcsSections[0].text).split('\n')[0].replace(/\s+/g, ' ').trim()
  assert.ok(sectionHeader.length > 0, 'KPCS 反馈节必须有可核对的正文')
  const sectionText = kpcsSections.map((section) => String(section.text)).join('\n')
  assert.ok(/not a diagnosis|no diagnosis/i.test(sectionText),
    '提示节必须向模型说明这些文本度量不构成诊断')

  const definitions = [...ctx.tools.definitions()]
  const scoreTool = findScoreTool(definitions)
  const stageTool = findStageTool(definitions)
  assertToolShape(assert, scoreTool, stageTool)

  const directPartial = evaluator.score(CORRECTION_PARTIAL, REFERENCE, KEYWORDS)
  const directFull = evaluator.score(CORRECTION_FULL, REFERENCE, KEYWORDS)
  assert.ok(Math.abs(directFull.kpcs - directPartial.kpcs) > 0.05, '两个集成评分输入必须产生可区分的 KPCS')

  let sessionId
  let baseline
  const task = await runTask({
    prompt: '请对这条临床纠正句给出 MedGuards KPCS 反馈，并记录检测与定位阶段的自一致性结果。',
    responses: [
      { tool: scoreTool.name, arguments: scoreArguments(scoreTool, CORRECTION_PARTIAL) },
      { tool: scoreTool.name, arguments: scoreArguments(scoreTool, CORRECTION_FULL) },
      { tool: stageTool.name, arguments: stageArguments(stageTool, 'detection', 'INCORRECT', 'INCORRECT') },
      { tool: stageTool.name, arguments: stageArguments(stageTool, 'localization', 'INCORRECT', 'CORRECT') },
      '已记录 KPCS 反馈以及检测/定位阶段的自一致性结果。',
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'before 必须拿到真实 Agent 句柄')
      sessionId = agent.session.id
      baseline = evaluator.stats(sessionId)
      assert.equal(baseline.total, 0, '真实回合开始前该会话不应已有阶段统计')
      let agentDefinitions = []
      try { agentDefinitions = [...ctx.tools.definitions(agent)] } catch { agentDefinitions = [] }
      if (agentDefinitions.length > 0) {
        assert.ok(findScoreTool(agentDefinitions), '真实 Agent 的工具视图中必须含评分工具')
        assert.ok(findStageTool(agentDefinitions), '真实 Agent 的工具视图中必须含阶段工具')
      }
    },
    after(agent, result) {
      const requests = result.requests
      const events = result.events
      assert.ok(Array.isArray(requests) && requests.length >= 5, '真实回合必须产生足够的模型请求')
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件')
      assert.ok(agent && typeof agent.whenIdle === 'function', 'after 必须拿到完整 Agent')

      // 模型可见工具契约：真实请求里的 tools 必须包含两个工具。
      const firstToolNames = toolNames(requests[0])
      assert.ok(firstToolNames.includes(scoreTool.name), '模型请求必须暴露 KPCS 评分工具')
      assert.ok(firstToolNames.includes(stageTool.name), '模型请求必须暴露阶段自一致性工具')

      // 提示物化：真实请求正文（逐行规范化）包含 KPCS 反馈节的真实标题行。
      const firstLines = requestLines(requests[0])
      assert.ok(firstLines.some((line) => line.includes(sectionHeader)),
        `真实模型请求必须包含提示节标题「${sectionHeader}」`)

      // 真实工具调用与结果：4 次调用、4 次成功结果，且反馈进入下一次模型请求。
      const calls = events.filter((event) => event.type === 'tool/call')
      const toolResults = events.filter((event) => event.type === 'tool/result')
      assert.equal(calls.length, 4, '真实回合必须完成 4 次工具调用')
      assert.equal(toolResults.length, 4, '每次真实工具调用都必须产生结果')
      for (const event of toolResults) {
        assert.equal(event.data.message.isError, false, '确定性模型发出的工具调用必须成功')
        assert.ok(blockText(event.data.message.content).length > 0, '工具结果正文不能为空')
      }
      assert.ok(blockText(toolResults[0].data.message.content).includes('KPCS'), '评分工具结果正文必须包含 KPCS')
      const partialFeedback = blockText(toolResults[0].data.message.content)
      const fullFeedback = blockText(toolResults[1].data.message.content)
      assert.ok(hasNear(partialFeedback, directPartial.kpcs, 5e-3),
        '部分纠正句工具反馈必须包含服务算出的 KPCS')
      assert.ok(hasNear(fullFeedback, directFull.kpcs, 5e-3),
        '完整纠正句工具反馈必须包含对应的 KPCS（同入参同结果）')
      assert.ok(hasNear(partialFeedback, 1 / 3, 1e-4), '部分纠正句反馈必须报告 K=1/3')
      assert.ok(hasNear(fullFeedback, 1, 1e-4), '完整关键词纠正句反馈必须报告 K=1')
      assert.ok(directFull.kpcs - directPartial.kpcs > 0.05, '两条反馈的 KPCS 必须可区分')

      // 实时模型可见：第二次请求的正文必须带上第一次工具结果中的 KPCS 数值。
      const secondLines = requestLines(requests[1])
      assert.ok(secondLines.some((line) => numbersIn(line).some((value) => near(value, directPartial.kpcs, 5e-3))),
        '评分工具结果必须作为模型可见反馈进入下一真实请求')

      // 阶段反馈正文必须向模型说明阶段与决策。
      const detectionFeedback = blockText(toolResults[2].data.message.content)
      const localizationFeedback = blockText(toolResults[3].data.message.content)
      assert.ok(/detection/i.test(detectionFeedback) && /consensus/i.test(detectionFeedback),
        '检测阶段反馈必须标注 stage=detection 与 consensus')
      assert.ok(/localization/i.test(localizationFeedback) && /arbitration/i.test(localizationFeedback),
        '定位阶段反馈必须标注 stage=localization 与 arbitration')

      // 真实会话的阶段统计：由真实回合中的工具调用驱动，相对基线增量正确。
      const stats = evaluator.stats(sessionId)
      const detection = stageBucket(stats, 'detection')
      const localization = stageBucket(stats, 'localization')
      assert.ok(detection && localization, '真实会话必须按阶段统计')
      assert.equal(detection.consensus - (stageBucket(baseline, 'detection')?.consensus ?? 0), 1)
      assert.equal(detection.arbitration - (stageBucket(baseline, 'detection')?.arbitration ?? 0), 0)
      assert.equal(localization.consensus - (stageBucket(baseline, 'localization')?.consensus ?? 0), 0)
      assert.equal(localization.arbitration - (stageBucket(baseline, 'localization')?.arbitration ?? 0), 1)
      assert.ok(near(detection.selfConsistencyRate, 1), '真实检测阶段唯一记录为共识，率应为 1')
      assert.ok(near(localization.selfConsistencyRate, 0), '真实定位阶段唯一记录为仲裁，率应为 0')
      assert.equal(stats.total - baseline.total, 2, '真实回合只应新增两条阶段记录')
      assert.ok(near(stats.selfConsistencyRate, 0.5), '真实回合总自一致性率应为 0.5')
    },
  })

  assert.ok(task && Array.isArray(task.requests) && Array.isArray(task.events))
}