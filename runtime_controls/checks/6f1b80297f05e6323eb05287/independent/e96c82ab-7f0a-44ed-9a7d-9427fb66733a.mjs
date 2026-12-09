// LOCKED: false
/**
 * clines-context-memory 的独立宿主验收（role: contextMemory）。
 *
 * 控制流程依据（CLINES 论文 §2.1 Step 1/2/4，Figure 2A）：
 *   令牌化(TikToken) + 语义分块(≈768 tokens, 保留入院/出院锚点) →
 *   文档内实体 <KEY> 标注（源偏移 + 局部上下文窗口）→ 跨块规范化键去重与纵向时间连续。
 * 这些步骤是对**确定性本地文本**做预处理，并把结果注册到 systemPrompt section/context，
 * 由原生 Agent 循环在真实模型请求中物化；插件不决定下一次模型/工具调用、不重试、不终止，
 * 因此本 Entry 是"扩展原生 Agent"（prompt 上下文提供者 + 宿主服务），不是 ReAct 循环替换。
 * 集成断言因此验证：宿主真实回合的模型可见正文确实携带机制渲染的分块计划/锚点/去重摘要，
 * 且摘要唯一性只在机制自身的 section 行内计数（用户问题中的 "Chest Pain" 标签不属于机制摘要）。
 *
 * 说明（面向后续修复者）：
 * 1. 真实 Profile 已加载并 apply 本插件；此处绝不再次 apply，只通过 ctx.reflect.get 驱动既有实例。
 * 2. 公开宿主契约：ctx.systemPrompt.assemble 为异步，返回 {sections,contexts}，每项含 name/text；
 *    服务名 clinesContextMemory（兼容别名 clines-context-memory）。
 * 3. 断言只依赖论文机制的数据行为与真实会话事件/请求，不依赖具体英文介绍词；
 *    英文行内格式（分块计划行、摘要行）是本插件渲染到模型可见正文的机制输出，用于定位证据行。
 * 4. 数值夹具由同目录 preflight.mjs 用独立公式复算（不导入待测插件）。
 */

const SECTION_NAME = 'clines-context-memory:document-context'
const CONTEXT_NAME = 'clines-context-memory:chunk-plan'
const SERVICE_NAMES = ['clinesContextMemory', 'clines-context-memory']
const WORDS = ['pain', 'mild', 'note', 'exam', 'ache', 'warm', 'cold', 'rash', 'lump', 'skin']
const ANCHORS = { admission: '2018-01-09', discharge: '2018-01-13' }

const sentence = () => `${WORDS.join(' ')}.`
const shortNote = Array.from({ length: 20 }, sentence).join(' ')
const longNote = Array.from({ length: 140 }, sentence).join(' ')
const oversizedSentence = `${Array.from({ length: 900 }, () => 'abcd').join(' ')}.`

// 跨块记录：同一实体的三种写法（大小写/连字符）跨块出现，另有一个无日期实体。
const RECORDS = [
  { label: 'Chest Pain', chunkIndex: 2, date: '2018-01-12' },
  { label: 'chest pain', chunkIndex: 0, date: '2018-01-09' },
  { label: 'Fever', chunkIndex: 1, date: null },
  { label: 'CHEST-PAIN', chunkIndex: 2, date: '2018-01-13' },
]

// 真实用户问题保留 "Chest Pain" 标签：旧检查把该标签与机制摘要一起计数，
// 本次只在机制摘要行内计数，并额外做守恒校验定位第二次出现来自真实用户输入。
const PROMPT = '患者本次入院文档已登记为上下文。请仅依据上下文回答：文档分成几块、入院与出院日期，以及跨块去重后 Chest Pain 的提及次数。'
const EXPECTED_REPLY = '已依据登记的文档上下文核对：分块计划、日期锚点与跨块实体汇总均已物化。'

// ---------------------------------------------------------------------------
// 证据行抽取：先在原文分行，再规范化所选行（不先折叠整段请求）。
// ---------------------------------------------------------------------------

function lines(text) {
  return String(text)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function planLines(text) {
  return lines(text).filter((line) => /^- chunk \d+: tokens=/.test(line))
}

function parsePlanLine(line) {
  const match = /^- chunk (\d+): tokens=(\d+) span=\[(\d+),(\d+)\)/.exec(line)
  if (!match) return null
  return {
    index: Number(match[1]),
    tokens: Number(match[2]),
    start: Number(match[3]),
    end: Number(match[4]),
  }
}

// 机制实体摘要行：唯一能匹配该格式的只有插件渲染的汇总行（分块计划行、用户问题均不匹配）。
const SUMMARY_PATTERN = /^- (.+?) \(mentions=(\d+), chunks=([0-9]+(?:,[0-9]+)*)(?: dates=(\S+)\.\.(\S+))?\)$/

function summaryLines(text) {
  const found = []
  for (const line of lines(text)) {
    const match = SUMMARY_PATTERN.exec(line)
    if (!match) continue
    found.push({
      raw: line,
      label: match[1],
      key: normalizeLabel(match[1]),
      mentions: Number(match[2]),
      chunkIndices: match[3].split(',').map((value) => Number(value)),
      firstDate: match[4] ?? null,
      lastDate: match[5] ?? null,
    })
  }
  return found
}

function normalizeLabel(label) {
  return String(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function countOf(text, needle) {
  return String(text).split(needle).length - 1
}

function stripMarkers(text) {
  return String(text).replace(/<\/?\d+>/g, '')
}

// assistant/message 的 data.message.content 与 user/message 的 data.content 都是文本块数组或字符串。
function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const { content } = message
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }
  return ''
}

// 单次模型请求的可见正文：只读 messages[].content 的文本块，不递归收集对象字符串。
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(messageText).filter(Boolean).join('\n')
}

function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '缺少真实 DSH ctx')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实 DSH ctx 必须提供 ctx.reflect.get')
  for (const serviceName of SERVICE_NAMES) {
    let value
    try {
      value = ctx.reflect.get(serviceName)
    } catch {
      value = undefined
    }
    if (!value || typeof value !== 'object') continue
    const required = ['ingestNote', 'tagChunk', 'aggregate', 'snapshot', 'reset']
    const missing = required.filter((method) => typeof value[method] !== 'function')
    assert.equal(missing.length, 0, `服务 ${serviceName} 未向宿主暴露方法: ${missing.join(',')}`)
    return { serviceName, service: value }
  }
  assert.fail(
    `Profile 启动后 ctx.reflect.get 找不到文档上下文服务（尝试 ${SERVICE_NAMES.join(' / ')}）：` +
      '插件没有把上下文管理器发布为 DSH 服务，后续增强步骤无法通过真实宿主接口驱动它。',
  )
  return null
}

async function assembleView(ctx, assert, agent) {
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '缺少宿主 systemPrompt 服务')
  const assembled = agent === undefined
    ? await ctx.systemPrompt.assemble({})
    : await ctx.systemPrompt.assemble(agent)
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble 必须返回 sections')
  assert.ok(Array.isArray(assembled.contexts), 'systemPrompt.assemble 必须返回 contexts')
  const sections = assembled.sections.filter((item) => item && item.name === SECTION_NAME)
  assert.equal(sections.length, 1, `必须恰好注册一个 ${SECTION_NAME} 提示词 section（不得重复 apply）`)
  assert.equal(typeof sections[0].text, 'string', 'section 必须解析出字符串文本（异步 assemble 已 await）')
  const contexts = assembled.contexts.filter((item) => item && item.name === CONTEXT_NAME)
  assert.equal(contexts.length, 1, `必须恰好注册一个 ${CONTEXT_NAME} 运行时 context`)
  assert.equal(typeof contexts[0].text, 'string', 'context 必须解析出字符串文本')
  return { sectionText: sections[0].text, contextText: contexts[0].text }
}

function assertChunkShape(note, chunks, config, anchors, assert) {
  let previousEnd = 0
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]
    assert.ok(chunk && typeof chunk === 'object', `chunk ${index} 必须是对象`)
    assert.equal(chunk.index, index, 'chunk.index 必须与顺序一致')
    assert.equal(typeof chunk.text, 'string', 'chunk.text 必须是字符串')
    assert.ok(chunk.text.length > 0, 'chunk.text 不能为空')
    if (index === 0) assert.equal(chunk.start, 0, '首块必须从文档起点开始')
    assert.ok(chunk.start >= previousEnd, 'chunk 区间不得重叠')
    assert.equal(note.slice(previousEnd, chunk.start).trim(), '', 'chunk 之间不得丢失非空白文本')
    assert.equal(note.slice(chunk.start, chunk.end), chunk.text, 'chunk 必须是原文的精确切片（逐字符可复原）')
    assert.ok(Number.isInteger(chunk.tokens) && chunk.tokens > 0, 'chunk.tokens 必须是正整数')
    assert.ok(chunk.tokens <= config.chunkTokens, `单块 token 数 ${chunk.tokens} 超过配置预算 ${config.chunkTokens}`)
    assert.deepEqual(chunk.metadata, anchors, '每个块都必须复制文档级元数据锚点（入院/出院）')
    previousEnd = chunk.end
  }
  assert.equal(note.slice(previousEnd).trim(), '', '分块必须覆盖整份文档')
}

// ---------------------------------------------------------------------------
// Layer 2（runtime）：真实 Profile 中驱动已 apply 的单一实例。
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory', '宿主 role 必须是 contextMemory')
  const { serviceName, service } = resolveService(ctx, assert)

  const baseline = await assembleView(ctx, assert)
  assert.equal(planLines(baseline.sectionText).length, 0, '未登记笔记时不得渲染任何分块计划行')
  assert.equal(summaryLines(baseline.sectionText).length, 0, '未登记笔记时不得渲染实体摘要行')

  // 短文档：整份低于预算，必须只产生一个块，锚点复制，计划一行。
  const shortChunks = await service.ingestNote(shortNote, ANCHORS)
  assert.ok(Array.isArray(shortChunks), 'ingestNote 必须返回块数组')
  assert.equal(shortChunks.length, 1, '低于预算的短笔记必须是单块')
  assert.deepEqual(shortChunks[0].metadata, ANCHORS, '单块也必须复制文档锚点')
  const shortView = await assembleView(ctx, assert)
  assert.equal(planLines(shortView.sectionText).length, 1, '单块笔记必须渲染一行分块计划')

  // 长文档：≈768 token 语义分块，精确源区间，逐块锚点，计划与实际状态一致。
  const chunks = await service.ingestNote(longNote, ANCHORS)
  assert.ok(chunks.length >= 2, '超预算长笔记必须切分为多块')
  const snapshot = await service.snapshot()
  assert.ok(snapshot && snapshot.config, 'snapshot 必须暴露 config')
  const config = snapshot.config
  assert.equal(config.chunkTokens, 768, '必须保持能力声明/论文约定的 768-token 分块预算')
  assert.ok(Number.isInteger(config.contextWindow) && config.contextWindow >= 0, 'contextWindow 必须是非负整数')
  assertChunkShape(longNote, chunks, config, ANCHORS, assert)
  chunks.forEach((chunk) => {
    assert.equal(chunk.text.endsWith('.'), true, '按句分块时块边界必须落在句子边界上')
  })
  const totalPeriods = (longNote.match(/\./g) ?? []).length
  const chunkPeriods = chunks.reduce((sum, chunk) => sum + (chunk.text.match(/\./g) ?? []).length, 0)
  assert.equal(chunkPeriods, totalPeriods, '语义分块不得截断句子（句号总数守恒）')

  const longView = await assembleView(ctx, assert)
  const parsed = planLines(longView.sectionText).map(parsePlanLine)
  assert.equal(parsed.length, chunks.length, '分块计划行数必须等于实际块数（单次注入）')
  parsed.forEach((line, index) => {
    assert.ok(line, `第 ${index} 行分块计划格式不合法`)
    assert.equal(line.index, chunks[index].index, '计划行序号必须与块序号一致')
    assert.equal(line.tokens, chunks[index].tokens, '计划行 token 数必须与实际块一致')
    assert.equal(line.start, chunks[index].start, '计划行起点必须与实际块一致')
    assert.equal(line.end, chunks[index].end, '计划行终点必须与实际块一致')
    assert.ok(line.start < line.end, '计划行区间必须非空')
  })
  const renderedLong = planLines(longView.sectionText)
  renderedLong.forEach((line) => {
    assert.ok(
      line.includes(ANCHORS.admission) && line.includes(ANCHORS.discharge),
      '分块计划每一行都必须携带入院/出院日期锚点',
    )
  })
  // 机制摘要只暴露定位/锚点/汇总，不回注原始文档正文（去标识：最小暴露）。
  const rawProbe = chunks[0].text.slice(0, 40)
  assert.ok(!longView.sectionText.includes(rawProbe), '提示词 section 不得回注原始文档正文（去标识约束）')
  renderedLong.forEach((line) => {
    assert.ok(!line.includes(rawProbe), '分块计划行只允许渲染定位/锚点，不得回注块正文')
  })
  assert.notEqual(longView.sectionText, baseline.sectionText, '登记笔记后提示词 section 必须变化')
  assert.ok(longView.contextText.includes(ANCHORS.admission), '运行时 context 必须携带文档锚点')
  assert.notEqual(longView.contextText, baseline.contextText, '登记笔记后运行时 context 必须变化')

  // 实体标注：<KEY> 标记 + 精确源偏移 + +/-contextWindow 局部上下文窗口。
  const window = config.contextWindow
  const tags = [
    { start: 0, end: 4, label: 'pain' },
    { start: 5, end: 9, label: 'mild' },
  ]
  const tagged = await service.tagChunk(0, tags)
  assert.ok(tagged && typeof tagged.tagged === 'string', 'tagChunk 必须返回标注文本')
  assert.equal(tagged.tagged, `<1>pain</1> <2>mild</2>${chunks[0].text.slice(9)}`, '<KEY> 标注必须精确包裹原实体跨度')
  assert.equal(stripMarkers(tagged.tagged), chunks[0].text, '去掉标注标记后必须逐字符还原块原文')
  assert.deepEqual(tagged.entities.map((entity) => entity.key), [1, 2], '实体键必须从 1 开始递增')
  assert.deepEqual(
    tagged.entities.map((entity) => [entity.start, entity.end, entity.label]),
    [[0, 4, 'pain'], [5, 9, 'mild']],
    '实体偏移/标签必须与标注参数一致',
  )
  assert.equal(tagged.entities[0].context, chunks[0].text.slice(0, Math.min(chunks[0].text.length, 4 + window)), '实体 1 局部上下文必须按 +/-window 裁剪')
  assert.equal(tagged.entities[1].context, chunks[0].text.slice(0, Math.min(chunks[0].text.length, 9 + window)), '实体 2 局部上下文必须按 +/-window 裁剪')
  assert.ok(tagged.entities[0].context.startsWith('pain'), '实体 1 的上下文必须包含该实体')
  assert.ok(tagged.entities[1].context.includes('mild'), '实体 2 的上下文必须包含该实体')

  // 乱序输入必须先按源偏移排序再重编号（Figure 2A: Renumber & Deduplication）。
  const reordered = await service.tagChunk(0, [
    { start: 5, end: 9, label: 'mild' },
    { start: 0, end: 4, label: 'pain' },
  ])
  assert.deepEqual(
    reordered.entities.map((entity) => [entity.key, entity.start, entity.label]),
    [[1, 0, 'pain'], [2, 5, 'mild']],
    '乱序实体必须按源偏移排序后从 1 重新编号',
  )
  assert.equal(reordered.tagged, tagged.tagged, '乱序输入不得改变标注结果')

  // 块尾实体的窗口必须右端裁剪到块末尾。
  const tailStart = chunks[0].text.lastIndexOf('skin')
  assert.ok(tailStart > window, '夹具必须允许块尾实体窗口裁剪')
  const tailTagged = await service.tagChunk(0, [{ start: tailStart, end: tailStart + 4, label: 'skin' }])
  assert.equal(
    tailTagged.entities[0].context,
    chunks[0].text.slice(Math.max(0, tailStart - window), chunks[0].text.length),
    '块尾实体的上下文窗口必须右端裁剪到块末尾（且保留左侧 +/-window）',
  )
  assert.ok(tailTagged.entities[0].context.endsWith('skin.'), '块尾实体上下文必须包含实体本身')

  // 反例：重叠跨度、越界块号、非法摄入输入。
  assert.throws(
    () => service.tagChunk(0, [{ start: 0, end: 50, label: 'x' }, { start: 20, end: 60, label: 'y' }]),
    '重叠实体跨度必须拒绝',
  )
  assert.throws(() => service.tagChunk(chunks.length, []), '越界块号必须拒绝')
  assert.throws(() => service.ingestNote(42, ANCHORS), '非字符串笔记必须拒绝')

  // 跨块规范化键去重 + 纵向时间连续性。
  const aggregated = await service.aggregate(RECORDS)
  assert.ok(Array.isArray(aggregated), 'aggregate 必须返回实体数组')
  assert.equal(aggregated.length, 2, '规范化键去重后只剩 Chest Pain 与 Fever 两个实体')
  const chest = aggregated.find((entity) => entity.key === 'chest pain')
  assert.ok(chest, '汇总结果必须暴露规范化键 chest pain')
  assert.equal(chest.label, 'Chest Pain', '实体标签必须保留首次出现的写法')
  assert.equal(chest.mentions, 3, '跨块同义实体必须累计提及次数（3）')
  assert.deepEqual(chest.chunkIndices, [0, 2], '同一块内的重复提及必须按块去重')
  assert.equal(chest.firstChunk, 0, 'firstChunk 必须是最早出现块')
  assert.equal(chest.lastChunk, 2, 'lastChunk 必须是最晚出现块')
  assert.equal(chest.firstDate, '2018-01-09', 'firstDate 必须是最早日期')
  assert.equal(chest.lastDate, '2018-01-13', 'lastDate 必须是最晚日期')
  const fever = aggregated.find((entity) => entity.key === 'fever')
  assert.ok(fever, '汇总结果必须包含 Fever')
  assert.equal(fever.firstDate, null, '无日期实体的 firstDate 必须为 null')
  assert.equal(fever.lastDate, null, '无日期实体的 lastDate 必须为 null')
  assert.equal(aggregated[0].key, 'chest pain', '汇总结果按首次出现块排序')

  // 机制摘要行：唯一性只在机制自身的 summary 行内计数。
  const aggregateView = await assembleView(ctx, assert)
  const summary = summaryLines(aggregateView.sectionText)
  assert.equal(summary.length, 2, '机制摘要 section 必须在去重后恰好渲染两行')
  const chestSummary = summary.filter((entry) => entry.key === 'chest pain')
  assert.equal(chestSummary.length, 1, '机制摘要 section 内 Chest Pain 只能有一行（跨块去重）')
  assert.equal(chestSummary[0].mentions, 3, '机制摘要必须展示累计提及次数 mentions=3')
  assert.deepEqual(chestSummary[0].chunkIndices, [0, 2], '机制摘要必须展示去重后的块序列')
  assert.equal(chestSummary[0].firstDate, '2018-01-09', '机制摘要必须展示纵向首次日期')
  assert.equal(chestSummary[0].lastDate, '2018-01-13', '机制摘要必须展示纵向末次日期')
  assert.equal(countOf(aggregateView.sectionText, 'Chest Pain'), 1, '提示词 section 内 Chest Pain 标签只能注入一次')
  assert.notEqual(aggregateView.sectionText, longView.sectionText, '汇总实体后提示词 section 必须变化')
  assert.equal(planLines(aggregateView.sectionText).length, chunks.length, '汇总不得破坏已渲染的分块计划')

  assert.throws(() => service.aggregate([{ label: 'x', chunkIndex: 0, date: '2018-02-30' }]), '非法 ISO 日期必须拒绝')
  assert.throws(() => service.aggregate([{ label: 'x', chunkIndex: 0, date: '2018-13-40' }]), '越界 ISO 日期必须拒绝')
  assert.throws(() => service.aggregate([{ label: '   ', chunkIndex: 0 }]), '空白标签必须拒绝')
  assert.throws(() => service.aggregate([{ label: 'x', chunkIndex: -1 }]), '负块号必须拒绝')

  // 超长单句必须硬切分且可无损还原。
  const hardChunks = await service.ingestNote(oversizedSentence, ANCHORS)
  assert.ok(hardChunks.length >= 2, '超预算单句必须硬切分为多块')
  assert.equal(
    hardChunks.map((chunk) => chunk.text).join(' ').replace(/\s+/g, ''),
    oversizedSentence.replace(/\s+/g, ''),
    '硬切分必须无损覆盖原文（仅允许边界空白差异）',
  )
  assertChunkShape(oversizedSentence, hardChunks, config, ANCHORS, assert)

  // 空文档与重置：状态与提示词必须完全清空，不得残留旧锚点。
  const empty = await service.ingestNote('', {})
  assert.equal(empty.length, 0, '空笔记不得产生块')
  const emptyView = await assembleView(ctx, assert)
  assert.equal(planLines(emptyView.sectionText).length, 0, '空笔记不得渲染分块计划')
  assert.equal(summaryLines(emptyView.sectionText).length, 0, '空笔记不得渲染实体摘要')
  assert.ok(!emptyView.sectionText.includes(ANCHORS.admission), '空笔记不得残留旧锚点')
  await service.reset()
  const resetView = await assembleView(ctx, assert)
  assert.equal(planLines(resetView.sectionText).length, 0, '重置后不得残留分块计划')
  assert.ok(!resetView.sectionText.includes(ANCHORS.admission), '重置后 section 不得残留锚点')
  assert.ok(!resetView.contextText.includes(ANCHORS.admission), '重置后 context 不得残留锚点')
  const finalSnapshot = await service.snapshot()
  assert.equal(finalSnapshot.chunks.length, 0, '重置后块状态必须清空')
  assert.equal(finalSnapshot.aggregated.length, 0, '重置后汇总状态必须清空')

  return {
    service: serviceName,
    shortChunks: shortChunks.length,
    longChunks: chunks.length,
    hardChunks: hardChunks.length,
    summaryLines: summary.length,
  }
}

// ---------------------------------------------------------------------------
// Layer 3（integration）：另一个全新真实 Profile 中由宿主 runTask 驱动真实 Agent 回合。
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', '宿主 role 必须是 contextMemory')
  assert.equal(typeof runTask, 'function', '宿主未提供真实 runTask 驱动')
  const { serviceName, service } = resolveService(ctx, assert)

  let chunkCount = 0
  let baselineContextText = ''

  const result = await runTask({
    prompt: PROMPT,
    responses: [EXPECTED_REPLY],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实会话必须存在 session id')

      // 确定基线：即使同 Profile 曾跑过 runtime 检查也回到空状态（真实服务调用）。
      await service.reset()
      const baseline = await assembleView(ctx, assert, agent)
      assert.equal(planLines(baseline.sectionText).length, 0, '登记笔记前模型可见 section 不得出现分块计划')
      assert.equal(summaryLines(baseline.sectionText).length, 0, '登记笔记前模型可见 section 不得出现实体摘要')
      baselineContextText = baseline.contextText

      // 用真实服务把任务输入写进文档上下文（三步机制输入）。
      const chunks = await service.ingestNote(longNote, ANCHORS)
      assert.ok(chunks.length >= 2, '会话开始前必须登记多块文档上下文')
      chunkCount = chunks.length
      const snapshot = await service.snapshot()
      assert.equal(snapshot.chunks.length, chunkCount, '服务状态必须与写入的块数一致')
      assert.equal(snapshot.chunks[chunkCount - 1].end, longNote.length, '块必须覆盖整份文档')
      assert.equal(snapshot.config.chunkTokens, 768, '上下文管理器必须保持 768-token 分块预算')

      const tagged = await service.tagChunk(0, [
        { start: 0, end: 4, label: 'pain' },
        { start: 5, end: 9, label: 'mild' },
      ])
      assert.equal(
        tagged.tagged,
        `<1>pain</1> <2>mild</2>${chunks[0].text.slice(9)}`,
        '模型请求前必须先完成实体 KEY 标注',
      )
      const window = snapshot.config.contextWindow
      assert.equal(
        tagged.entities[0].context,
        chunks[0].text.slice(0, Math.min(chunks[0].text.length, 4 + window)),
        '标注实体必须带 +/-window 局部上下文',
      )

      const aggregated = await service.aggregate(RECORDS)
      assert.equal(aggregated.length, 2, '会话开始前必须完成跨块规范化键去重')
      const chest = aggregated.find((entity) => entity.key === 'chest pain')
      assert.ok(chest, '去重结果必须包含 chest pain')
      assert.equal(chest.mentions, 3, '去重结果必须累计 mentions=3')
      assert.equal(chest.lastDate, '2018-01-13', '去重结果必须保留纵向末次日期')
    },
    after: async (agent, turnResult) => {
      assert.ok(turnResult && Array.isArray(turnResult.requests), 'runTask 必须返回真实模型请求')
      assert.ok(Array.isArray(turnResult.events), 'runTask 必须返回真实会话事件')
      assert.equal(turnResult.requests.length, 1, '确定性适配器下应只有一个实际模型请求')

      const request = turnResult.requests[0]
      assert.ok(Array.isArray(request.messages), '模型请求必须包含 messages')
      const body = requestText(request)
      assert.ok(body.length > 0, '模型请求正文必须非空')

      // 真实服务状态（after 阶段再次读取，证明状态在回合结束后仍一致）。
      const view = await assembleView(ctx, assert, agent)
      const snapshot = await service.snapshot()
      assert.equal(snapshot.chunks.length, chunkCount, '会话结束后块状态必须保持一致')
      assert.equal(snapshot.aggregated.length, 2, '会话结束后去重状态必须保持一致')

      // 分块计划在真实模型请求中物化：每块恰一行，字段与真实状态一致，锚点逐块复制。
      const bodyPlan = planLines(body)
      assert.equal(bodyPlan.length, chunkCount, '实际模型请求正文必须物化全部块，且每块恰一行')
      bodyPlan.forEach((line, index) => {
        assert.equal(countOf(body, `- chunk ${index}: tokens=`), 1, `块 ${index} 的计划行在单次请求正文中只能出现一次`)
        assert.ok(
          line.includes(ANCHORS.admission) && line.includes(ANCHORS.discharge),
          '实际模型请求中的每个块都必须携带入院/出院日期锚点',
        )
      })
      const viewPlan = planLines(view.sectionText).map(parsePlanLine)
      assert.equal(viewPlan.length, snapshot.chunks.length, '提示词 section 的分块计划必须镜像真实块状态')
      viewPlan.forEach((line, index) => {
        assert.ok(line, `第 ${index} 行分块计划格式不合法`)
        assert.equal(line.index, snapshot.chunks[index].index, '计划行序号必须与真实块一致')
        assert.equal(line.tokens, snapshot.chunks[index].tokens, '计划行 token 必须与真实块一致')
        assert.equal(line.start, snapshot.chunks[index].start, '计划行起点必须与真实块一致')
        assert.equal(line.end, snapshot.chunks[index].end, '计划行终点必须与真实块一致')
      })

      // 唯一机制摘要：只在机制渲染的摘要行内计数（用户问题里的标签不计入）。
      const summary = summaryLines(view.sectionText)
      assert.equal(summary.length, 2, '机制摘要 section 必须在去重后恰好渲染两行')
      const chestSummary = summary.filter((entry) => entry.key === 'chest pain')
      assert.equal(chestSummary.length, 1, '机制摘要 section 内 Chest Pain 只能有一行（跨块去重）')
      assert.equal(chestSummary[0].mentions, 3, '机制摘要必须展示 mentions=3')
      assert.deepEqual(chestSummary[0].chunkIndices, [0, 2], '机制摘要必须展示去重后的块序列')
      assert.equal(chestSummary[0].firstDate, '2018-01-09', '机制摘要必须展示纵向首次日期')
      assert.equal(chestSummary[0].lastDate, '2018-01-13', '机制摘要必须展示纵向末次日期')
      assert.equal(countOf(view.sectionText, 'Chest Pain'), 1, '机制 section 内 Chest Pain 标签只能注入一次')
      assert.equal(
        countOf(body, chestSummary[0].raw),
        1,
        '该机制摘要行在单次实际请求正文中只能出现一次（不得重复注入）',
      )

      // 真实用户输入保留原问题（含 Chest Pain 标签）；守恒校验证明正文中的第二次出现来自用户输入。
      const userMessages = turnResult.events.filter(
        (event) => event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'user',
      )
      assert.equal(userMessages.length, 1, '真实用户输入必须恰好一条（按 source.kind 区分，宿主追加的 runtime-context 不计）')
      const userText = messageText({ content: userMessages[0].data.content })
      assert.ok(userText.includes(PROMPT), '真实用户消息必须完整携带本次问题（不得删改用户问题）')
      assert.equal(countOf(userText, 'Chest Pain'), 1, '真实用户问题中的 Chest Pain 标签必须保留一次')
      assert.equal(
        countOf(body, 'Chest Pain'),
        countOf(userText, 'Chest Pain') + 1,
        '整段请求中第二次 Chest Pain 只能来自真实用户输入，不得来自机制摘要的重复注入',
      )

      // 宿主把插件 context 物化为 runtime-context 快照，且快照文本反映当前锚点状态。
      const contextMessages = turnResult.events.filter(
        (event) =>
          event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context',
      )
      assert.ok(contextMessages.length >= 1, '宿主必须把插件 context 物化为 runtime-context 消息')
      const snapshotMessage = contextMessages.find(
        (event) => event.data.source.form === 'snapshot' && Array.isArray(event.data.source.sections),
      )
      assert.ok(snapshotMessage, 'runtime-context 必须以 snapshot form 携带 sections')
      const entries = snapshotMessage.data.source.sections.filter((section) => section && section.name === CONTEXT_NAME)
      assert.equal(entries.length, 1, `runtime-context 快照必须恰好包含一个 ${CONTEXT_NAME} 片段`)
      assert.equal(typeof entries[0].text, 'string', '上下文片段必须携带模型可见文本')
      assert.match(entries[0].text, /\b2018-01-09\b/)
      assert.ok(entries[0].text.includes(ANCHORS.discharge), '运行时上下文快照必须携带完整日期锚点状态')
      assert.notEqual(entries[0].text, baselineContextText, '登记笔记后运行时上下文必须反映新状态')

      // 原生事件生命周期完整（不手拼孤立 step/end）。
      const types = turnResult.events.map((event) => event.type)
      const at = (type) => types.indexOf(type)
      assert.ok(at('turn/start') >= 0, '会话必须真实经过 turn/start')
      assert.ok(at('step/start') > at('turn/start'), 'step/start 必须在 turn/start 之后')
      assert.ok(at('request/header') > at('step/start'), 'request/header 必须在 step/start 之后')
      assert.ok(at('assistant/message') > at('request/header'), 'assistant/message 必须发生在真实请求之后')
      assert.ok(at('step/end') > at('assistant/message'), 'step/end 必须在 assistant/message 之后')
      assert.ok(at('turn/end') > at('step/end'), 'turn/end 必须在 step/end 之后')
      assert.equal(types[types.length - 1], 'turn/end', '回合必须以 turn/end 结束')

      const assistantMessages = turnResult.events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantMessages.length >= 1, '真实回合必须产生 assistant/message')
      const assistantText = messageText(assistantMessages[assistantMessages.length - 1].data.message)
      assert.ok(assistantText.includes('跨块实体汇总'), '模型可见回复必须来自本次确定性响应')
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '会话结束后 session id 必须仍可读')
    },
  })

  assert.ok(result && typeof result === 'object', 'runTask 必须返回真实会话结果')
  assert.ok(Array.isArray(result.requests) && result.requests.length === 1, 'runTask 必须回传一个真实模型请求')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask 必须回传真实会话事件')
  return { service: serviceName, chunkCount, summaryLines: 2, requests: 1 }
}