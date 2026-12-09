// LOCKED: false
// 独立验收（作者：验收方，不是插件作者）。只通过真实 DSH Profile 中已安装插件注册的
// 宿主服务（ctx.reflect.get 取得的 ctx.provide 服务）与 ctx.systemPrompt.assemble()/
// runTask() 断言行为；不 import 插件源码、不复用 tests.mjs、不 mock ctx。
//
// 论文依据（SPARK, 2026）：
//  - 任务前把“预计算的结构化上下文”写进 prompt：WSI 对象、分割掩膜、细胞级 GeoJSON
//    需要登记来源与字段集合；只有“肿瘤面积占比 >= 阈值”的 patch 才被保留分析，
//    因此保留 patch 数必须由插件按阈值从 patch 数据算出，而不是由调用方宣告。
//  - 细胞对象 8 个必需字段缺失要在登记时报告（字段完整性校验）。
//  - 全局像素坐标要换算成 patch 局部、按掩膜降采样后的坐标（downscale_point_into_local_area）。
//  - Raw/Refined 两级想法库：标题归一化后与相似度阈值判重，跨轮次把已有标题回灌到上下文。
//  - 智能体内建记忆被显式关闭（memoryPolicy='disabled'）。
// 本插件在论文控制流中的位置是“上下文/记忆扩展”：不替换原生 Agent 循环，只向
// systemPrompt 注入上下文并维护想法库，故 runtime+integration 断言聚焦注入内容与状态变化。

const SERVICE_NAMES = [
  'sparkCtxMem.service',
  'spark-context-memory.service',
  'sparkContextMemory.service',
]
const NAME_PREFIXES = ['sparkCtxMem', 'spark-context-memory', 'sparkContextMemory']
const MANIFEST_MARKER = 'Precomputed context manifest'
const MEMORY_MARKER = 'Idea memory'
const DISABLED_RE = /built-in memory[^\n]*disabled/i
const CELL_FIELDS = [
  'index',
  'cell_class',
  'polygon',
  'CentroidPix',
  'in_mask_set',
  'ImageColor',
  'ImageGrey',
  'ImageMask',
]
const REQUIRED_METHODS = [
  'registerSource',
  'addIdea',
  'titles',
  'snapshot',
  'restore',
  'memoryPolicy',
  'manifest',
  'render',
]

function getService(ctx, assert) {
  for (const name of SERVICE_NAMES) {
    let found
    try {
      found = ctx.reflect.get(name)
    } catch {
      found = undefined
    }
    if (found) return found
  }
  assert.fail(
    '真实 Profile 中必须能通过 ctx.reflect.get 取到插件发布的服务，尝试过: ' +
      SERVICE_NAMES.join(', '),
  )
}

async function expectThrow(assert, label, ctor, fn) {
  let thrown
  try {
    const value = fn()
    if (value && typeof value.then === 'function') await value
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown, label + ' 必须抛出 ' + ctor.name + '，实际没有抛错')
  assert.ok(
    thrown instanceof ctor,
    label + ' 的非法输入必须以 ' + ctor.name + ' 拒绝，实际为 ' +
      (thrown && thrown.constructor ? thrown.constructor.name : typeof thrown),
  )
}

function assemblyText(assembled) {
  const parts = []
  for (const section of assembled?.sections ?? []) parts.push(String(section?.text ?? ''))
  for (const context of assembled?.contexts ?? []) parts.push(String(context?.text ?? ''))
  return parts.join('\n')
}

function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && typeof block === 'object' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function eventText(event) {
  const data = event?.data ?? {}
  const message = data.message ?? data
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function countOccurrences(haystack, needle) {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

function patchExpectation(manifest) {
  const threshold = Number(manifest?.minTumorArea)
  return {
    threshold,
    kept: PATCHES.filter((patch) => patch.tumorAreaFraction >= threshold).length,
  }
}

const PATCHES = [
  { id: '1:0', tumorAreaFraction: 0.05 },
  { id: '2:0', tumorAreaFraction: 0.1 },
  { id: '3:0', tumorAreaFraction: 0.12 },
  { id: '4:0', tumorAreaFraction: 0.5 },
]

const RAW_TITLES = [
  'Fibroblast nuclear perimeter heterogeneity in zone 3',
  'Neutrophil shape factor at invasive border',
]
const REFINED_TITLE = 'Plasma cell density near tumor front'

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明角色必须是 contextMemory')

  // ---- 1) 注入机制：真实 assemble() 返回的 segment 里必须出现唯一前缀的插件段 ----
  const baseline = await ctx.systemPrompt.assemble({})
  const baselineText = assemblyText(baseline)
  const markedSections = (baseline?.sections ?? []).filter((section) =>
    String(section?.text ?? '').includes(MANIFEST_MARKER),
  )
  assert.equal(
    markedSections.length,
    1,
    '每个 prompt 只允许出现一次预计算上下文清单段（防重复注入），实际:' + markedSections.length,
  )
  assert.ok(
    NAME_PREFIXES.some((prefix) => String(markedSections[0].name ?? '').startsWith(prefix)),
    '段名必须带唯一前缀（sparkCtxMem / spark-context-memory / sparkContextMemory），实际:' +
      String(markedSections[0].name),
  )
  assert.ok(baselineText.includes(MEMORY_MARKER), 'assemble 文本必须包含想法记忆摘要段')

  const service = getService(ctx, assert)
  for (const method of REQUIRED_METHODS) {
    assert.equal(
      typeof service[method],
      'function',
      '服务必须暴露可执行入口 service.' + method + '()，机制不能只是静态提示',
    )
  }

  // ---- 2) 上下文清单：字段完整性 + 由 patch 数据计算保留 patch 数 ----
  const wsi = {
    id: 'runtime-wsi-luad',
    kind: 'wsi',
    fields: CELL_FIELDS.slice(),
    patches: PATCHES.map((patch) => ({ ...patch })),
  }
  await service.registerSource(wsi)
  await service.registerSource({
    id: 'runtime-seg-mask',
    kind: 'segmentation_mask',
    fields: ['index', 'cell_class'],
  })
  await ctx.systemPrompt.assemble({})

  const manifest = await service.manifest()
  assert.ok(manifest && Array.isArray(manifest.sources), 'manifest() 必须返回当前结构化清单')
  assert.equal(manifest.sources.length, 2, '两个不同 id 的数据源都应被登记')
  const wsiEntry = manifest.sources.find((source) => source.id === wsi.id)
  assert.ok(wsiEntry, '清单里必须含刚登记的 WSI 来源')
  assert.equal(wsiEntry.patchCount, PATCHES.length, 'patchCount 必须由 patches 数量算出')
  const expectation = patchExpectation(manifest)
  assert.equal(expectation.kept, 3, '检查数据自身应满足：0.05 排除、0.10 阈值边界保留、0.12/0.5 保留')
  assert.equal(
    wsiEntry.significantPatchCount,
    expectation.kept,
    '保留 patch 数必须按肿瘤面积阈值从 patch 数据计算（0.05 排除、0.10 边界保留），不能回显调用方给的数字',
  )
  assert.ok(
    Array.isArray(wsiEntry.missingFields) && wsiEntry.missingFields.length === 0,
    '字段齐全的来源不应报缺失字段',
  )
  const degraded = manifest.sources.find((source) => source.id === 'runtime-seg-mask')
  assert.ok(degraded, '不完整字段的来源也要登记，以便报告缺失')
  assert.ok(
    Array.isArray(degraded.missingFields) &&
      degraded.missingFields.includes('polygon') &&
      degraded.missingFields.includes('CentroidPix'),
    '缺字段的来源必须报出缺失字段集合，实际:' + JSON.stringify(degraded.missingFields),
  )
  assert.equal(manifest.incompleteSources, 1, '不完整来源计数必须是 1')

  // 同 id 重复登记必须是 upsert，不能产生重复来源
  await service.registerSource({ ...wsi, patches: PATCHES.map((patch) => ({ ...patch })) })
  const afterUpsert = await ctx.systemPrompt.assemble({})
  const upsertManifest = await service.manifest()
  assert.equal(upsertManifest.sources.length, 2, '同 id 重复登记必须覆盖而不是新增来源')
  assert.equal(
    countOccurrences(assemblyText(afterUpsert), MANIFEST_MARKER),
    1,
    '重建后仍只能注入一次清单',
  )

  // 非法登记必须拒绝（结构化输入校验，不是静默接受）
  await expectThrow(assert, 'registerSource({})', TypeError, () => service.registerSource({}))
  await expectThrow(
    assert,
    'registerSource(肿瘤面积占比越界)',
    RangeError,
    () =>
      service.registerSource({
        id: 'runtime-bad-patch',
        fields: CELL_FIELDS.slice(),
        patches: [{ id: '9:9', tumorAreaFraction: 1.4 }],
      }),
  )

  // ---- 3) 坐标换算：全局像素 -> patch 局部降采样坐标，必须经服务真实可调 ----
  assert.equal(
    typeof service.downscalePointIntoLocalArea,
    'function',
    '坐标换算必须通过服务暴露（downscalePointIntoLocalArea），不能只在模块内部存在',
  )
  const converted = await service.downscalePointIntoLocalArea([1500, 2500], '2:1', {
    patchSidePx: 1000,
    downscale: 16,
  })
  assert.deepEqual(
    converted,
    [(1500 - 2000) / 16, (2500 - 1000) / 16],
    '全局点 (1500,2500) 属于 patch 2:1，降采样 16 后应换算为 patch 局部坐标 (-31.25, 93.75)',
  )
  await expectThrow(assert, 'downscalePointIntoLocalArea(非法 patchId)', TypeError, () =>
    service.downscalePointIntoLocalArea([1500, 2500], 'not-a-patch', { patchSidePx: 1000, downscale: 16 }),
  )

  // ---- 4) 想法记忆：Raw/Refined、归一化判重、JSON 快照往返 ----
  const firstAdd = await service.addIdea({ title: RAW_TITLES[0] })
  assert.equal(firstAdd.added, true, '新标题必须入库')
  const dupAdd = await service.addIdea({ title: '  ' + RAW_TITLES[0].toUpperCase() + '  ' })
  assert.equal(dupAdd.added, false, '大小写/空白差异归一化后同一标题必须判重')
  assert.equal(dupAdd.reason, 'duplicate', '判重结果必须给出 duplicate 原因')
  assert.equal((await service.addIdea({ title: RAW_TITLES[1] })).added, true, '不同标题必须入库')
  assert.equal(
    (await service.addIdea({ title: REFINED_TITLE }, 'refined')).added,
    true,
    'refined 阶段标题必须能单独入库',
  )
  assert.deepEqual(
    await service.titles('raw'),
    [RAW_TITLES[0], RAW_TITLES[1]],
    'raw 阶段标题必须是两条且保持入库顺序',
  )
  assert.deepEqual(await service.titles('refined'), [REFINED_TITLE], 'refined 阶段标题必须只含一条')

  const snapshot = await service.snapshot()
  const json = JSON.stringify(snapshot)
  assert.ok(json.length > 0, '快照必须可序列化为 JSON')
  const restored = JSON.parse(json)
  const restoredCounts = await service.restore(restored)
  assert.deepEqual(restoredCounts, { raw: 2, refined: 1 }, 'JSON 快照往返后两库条数必须一致')
  assert.deepEqual(
    await service.titles('raw'),
    [RAW_TITLES[0], RAW_TITLES[1]],
    'JSON 快照往返后 raw 标题必须一致',
  )
  assert.deepEqual(
    await service.titles('refined'),
    [REFINED_TITLE],
    'JSON 快照往返后 refined 标题必须一致',
  )
  await expectThrow(assert, 'addIdea({})', TypeError, () => service.addIdea({}))
  await expectThrow(assert, 'restore(null)', TypeError, () => service.restore(null))

  // ---- 5) 内建记忆关闭策略 ----
  assert.equal(
    await service.memoryPolicy(),
    'disabled',
    '插件必须声明智能体内建记忆被关闭（memoryPolicy disabled）',
  )

  // ---- 6) 注入文本反映真实状态（计数器来自实际数据，不是常量）----
  const assembled = await ctx.systemPrompt.assemble({})
  const text = assemblyText(assembled)
  assert.ok(text.includes('raw ideas: 2'), '上下文必须回灌 raw 想法数量（实际 2 条）')
  assert.ok(text.includes('refined ideas: 1'), '上下文必须回灌 refined 想法数量（实际 1 条）')
  for (const title of [RAW_TITLES[0], RAW_TITLES[1], REFINED_TITLE]) {
    assert.ok(text.includes(title), '上下文必须回灌已有标题: ' + title)
  }
  assert.ok(
    text.includes('patches=4, significant=' + String(expectation.kept)),
    '上下文必须写出由阈值算出的保留 patch 数（实际保留 ' + expectation.kept + ' 个）',
  )
  assert.ok(text.includes('missing fields='), '上下文必须写出不完整来源的缺失字段')
  assert.ok(DISABLED_RE.test(text), '上下文必须写明内建记忆已关闭')
  assert.ok(
    text.includes(String(upsertManifest.maskDownscale)),
    '上下文必须写出掩膜降采样倍数（实际 ' + String(upsertManifest.maskDownscale) + '）',
  )

  const again = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.equal(again, text, '同一状态下两次 assemble 必须得到相同上下文（确定性）')
  return { sources: upsertManifest.sources.length, raw: 2, refined: 1 }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', '本 Entry 声明角色必须是 contextMemory')
  const service = getService(ctx, assert)

  const WSI_ID = 'integration-wsi-luad'
  const SEG_ID = 'integration-seg-mask'
  const CROSS_TURN_TITLE = 'Eosinophil granule orientation near necrotic core'
  const RESPONSE_ONE = '已依据预计算上下文清单与想法记忆记录当前来源与标题。'
  const RESPONSE_TWO = '已依据更新后的想法记忆记录当前标题数量与列表。'

  const first = await runTask({
    prompt: '请报告系统上下文里预计算数据源清单与想法记忆摘要的要点。',
    responses: [RESPONSE_ONE],
    before: async (agent) => {
      assert.ok(agent && typeof agent.followup === 'function', 'before 必须拿到真实原生 Agent 句柄')
      await service.registerSource({
        id: WSI_ID,
        kind: 'wsi',
        fields: CELL_FIELDS.slice(),
        patches: PATCHES.map((patch) => ({ ...patch })),
      })
      await service.registerSource({
        id: SEG_ID,
        kind: 'segmentation_mask',
        fields: ['index', 'cell_class', 'polygon'],
      })
      await service.addIdea({ title: RAW_TITLES[0] })
      await service.addIdea({ title: REFINED_TITLE }, 'refined')
      const duplicate = await service.addIdea({ title: RAW_TITLES[0].toUpperCase() })
      assert.equal(duplicate.added, false, '跨轮次判重：同一标题不得在集成阶段重复入库')
      assert.deepEqual(
        await service.titles('raw'),
        [RAW_TITLES[0]],
        '集成阶段 raw 库必须只有一条（重复标题未入库）',
      )
    },
    after: async (agent, { requests, events }) => {
      assert.ok(requests.length >= 1, '必须发生真实模型请求')
      const text = requestText(requests[0])
      assert.ok(
        text.includes(MANIFEST_MARKER),
        '模型可见请求正文必须含预计算上下文清单（插件段真的进入请求）',
      )
      assert.ok(text.includes(MEMORY_MARKER), '模型可见请求正文必须含想法记忆段')
      assert.equal(
        countOccurrences(text, MANIFEST_MARKER),
        1,
        '单个请求正文里清单只允许出现一次（不得同时经 section 与运行期上下文重复注入）',
      )
      const manifest = await service.manifest()
      assert.ok(manifest && Array.isArray(manifest.sources), '清单服务必须反映登记状态')
      const expectation = patchExpectation(manifest)
      assert.equal(wsiEntry(manifest)?.patchCount, PATCHES.length, '请求里的 patch 总数必须为 4')
      assert.equal(
        wsiEntry(manifest)?.significantPatchCount,
        expectation.kept,
        '保留 patch 数必须按阈值算为 ' + expectation.kept + ' 个',
      )
      assert.ok(
        text.includes('patches=' + PATCHES.length + ', significant=' + expectation.kept),
        '请求正文必须出现按阈值计算的保留 patch 数，实际正文缺失该数值',
      )
      assert.ok(text.includes(WSI_ID), '请求正文必须含已登记来源 id: ' + WSI_ID)
      assert.ok(text.includes(SEG_ID), '两者登记来源都要出现在清单')
      assert.ok(text.includes('raw ideas: 1'), '请求正文必须含 raw 想法数量 1')
      assert.ok(text.includes('refined ideas: 1'), '请求正文必须含 refined 想法数量 1')
      assert.ok(text.includes(RAW_TITLES[0]), '请求正文必须含已有 raw 标题')
      assert.ok(text.includes(REFINED_TITLE), '请求正文必须含 refined 标题')
      assert.ok(!text.includes(CROSS_TURN_TITLE), '本轮尚未入库的标题不得提前出现')
      assert.ok(DISABLED_RE.test(text), '请求正文必须声明内建记忆已关闭')

      const assistantTexts = events
        .filter((event) => event?.type === 'assistant/message')
        .map((event) => eventText(event))
      assert.ok(
        assistantTexts.some((item) => item.includes(RESPONSE_ONE)),
        '真实轮次必须产生助手回复事件',
      )
      assert.ok(agent && typeof agent.whenIdle === 'function', 'after 必须仍持有真实 Agent 句柄')
    },
  })

  // ---- 第二轮：同一 Profile 内跨轮次回灌（新增标题必须进入下一次 assemble）----
  await service.addIdea({ title: CROSS_TURN_TITLE })
  const rawTitles = await service.titles('raw')
  assert.equal(rawTitles.length, 2, '跨轮次新增标题必须入库')

  const second = await runTask({
    prompt: '请再次报告想法记忆中的标题数量与全部标题。',
    responses: [RESPONSE_TWO],
    after: async (_agent, { requests, events }) => {
      assert.ok(requests.length >= 1, '第二轮必须发生真实模型请求')
      const text = requestText(requests[0])
      assert.ok(
        text.includes(CROSS_TURN_TITLE),
        '上一轮之后新增的标题必须回灌进下一轮请求（跨轮次记忆注入）',
      )
      assert.ok(
        text.includes('raw ideas: ' + String(rawTitles.length)),
        '下一轮请求必须回灌最新 raw 数量 ' + String(rawTitles.length),
      )
      for (const title of [RAW_TITLES[0], REFINED_TITLE]) {
        assert.ok(text.includes(title), '既有标题必须持续回灌: ' + title)
      }
      assert.equal(
        countOccurrences(text, MANIFEST_MARKER),
        1,
        '第二轮单个请求正文里清单仍只能出现一次',
      )
      const previous = requestText(first.requests[0])
      assert.notEqual(previous, text, '状态变化后下一轮请求正文必须随之变化')
      const assistantTexts = events
        .filter((event) => event?.type === 'assistant/message')
        .map((event) => eventText(event))
      assert.ok(
        assistantTexts.some((item) => item.includes(RESPONSE_TWO)),
        '第二轮必须产生助手回复事件',
      )
    },
  })

  assert.ok(second.requests.length >= 1 && first.requests.length >= 1, '两轮都必须有真实请求')
  return { turns: 2, rawTitles: rawTitles.length }
}

function wsiEntry(manifest) {
  return (manifest?.sources ?? []).find((source) => source.id === 'integration-wsi-luad')
}