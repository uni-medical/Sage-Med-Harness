// LOCKED: false
/**
 * 独立验收：患者/实体级时间序列上下文记忆（CARE-AD 数据抽取侧机制）。
 *
 * 验收对象是本 Entry 声明的核心机制，而不是论文的完整预测系统：
 *  1) 确定性分句与噪声过滤：<3 token、纯数字、>125 token 的句子被丢弃；
 *  2) 调用方分类器只为通过过滤的句子打类别标签；
 *  3) 按事件时间与主体年龄排序聚合为带时间戳的结构化画像（同时间戳按年龄，未知年龄最后）；
 *  4) 每次装配只注入观察窗口上界（cutoff）内的条目，边界为闭区间，且不是全量原文；
 *  5) 通过 ctx.systemPrompt.section 注册带插件前缀的上下文段，assemble 时动态取文本。
 *
 * 所有行为都经由真实 DSH 宿主服务验证：runtimeCheck 读取插件在真实 ctx 中提供的服务并
 * await ctx.systemPrompt.assemble({})；integrationCheck 用 runTask 驱动两个真实 Agent 回合，
 * 检查模型请求正文中的 system prompt 与宿主 runtime-context 快照。不导入插件源码纯函数，
 * 不创建假 ctx / 假插件，不发起外部模型请求。
 */

const SERVICE_NAME = 'careAdTimelineMemoryService'
const SECTION_PREFIX = 'careAdTimelineMemory'
const SUBJECT = 'synthetic-care-ad-subject'

// 合成探针标记：用于在真实渲染文本中定位条目，同时保证句子通过 token 过滤。
const MARKERS = {
  finance: 'careadfinanceprobe',
  notice: 'careadnoticeprobe',
  memory: 'careadmemoryprobe',
  post: 'careadpostwindowprobe',
  unclassified: 'careadunclassifiedprobe',
}

const FINANCE_TEXT = `Patient needs help managing finances at home (${MARKERS.finance}).`
const NOTICE_TEXT = `Spouse reports patient repeats questions often (${MARKERS.notice}).`
const MEMORY_TEXT = `Patient reports memory lapses during conversation (${MARKERS.memory}).`
const POST_TEXT = `Family notes increasing confusion in the evening (${MARKERS.post}).`
const UNCLASSIFIED_TEXT = `This sentence lacks a provided category label (${MARKERS.unclassified}).`
const NOISE_TOO_SHORT = 'too short.'
const NOISE_NUMERIC = '123 456 789.'

/** 构造恰好 count 个 token 的临床样句；126 个 token 应整体丢弃，125 个 token 应保留。 */
function longSentence(prefix, count) {
  return `${Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(' ')}.`
}

const AT_LIMIT_TEXT = longSentence('boundarytoken', 125)
const TOO_MANY_TEXT = longSentence('boundarytoken', 126)

/** 主画像数据：4 条窗口内/外条目 + 各类应被丢弃的反例。 */
const MAIN_NOTES = [
  { timestamp: '2017-02-01T00:00:00.000Z', age: 71, text: FINANCE_TEXT },
  { timestamp: '2020-05-01T00:00:00.000Z', age: 74, text: `${NOTICE_TEXT} ${NOISE_TOO_SHORT} ${NOISE_NUMERIC}` },
  { timestamp: '2020-05-01T00:00:00.000Z', age: 74, text: MEMORY_TEXT },
  { timestamp: '2023-08-01T00:00:00.000Z', age: 77, text: POST_TEXT },
  { timestamp: '2021-03-01T00:00:00.000Z', age: 75, text: TOO_MANY_TEXT },
  { timestamp: 'not-a-timestamp', age: 70, text: 'This note has an unparsable timestamp and must be dropped entirely.' },
  { timestamp: '2019-01-01T00:00:00.000Z', age: 73, text: UNCLASSIFIED_TEXT },
]

/** 调用方分类器：按探针标记给出类别；未知句子返回 null，不可用句子抛错。 */
function classifyMain(sentence) {
  if (sentence.includes(MARKERS.unclassified)) throw new Error('classifier unavailable for probe sentence')
  if (sentence.includes(MARKERS.finance)) return 'functional'
  if (sentence.includes(MARKERS.notice)) return 'notice'
  if (sentence.includes(MARKERS.memory)) return 'cognitive'
  if (sentence.includes(MARKERS.post)) return 'notice'
  return null
}

/** 只读取消息/事件 content 的文本块，绝不递归收集整段请求里的任意字符串。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function occurrences(haystack, needle) {
  let count = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/** 从真实 ctx 读取插件声明的服务，不导入插件源码、不扫描库存。 */
function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', '独立检查需要真实 DSH ctx')
  assert.equal(typeof ctx.reflect?.get, 'function', '独立检查需要 ctx.reflect.get 读取真实服务')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `真实 ctx 中应已提供 ${SERVICE_NAME}`)
  for (const method of ['setSubject', 'ingest', 'setCutoff', 'snapshot', 'render', 'reset']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须是函数`)
  }
  return service
}

/** 在 assemble 结果中按插件声明的前缀定位上下文段（排除宿主基础段）。 */
function profileSection(assembled) {
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : []
  return sections.find((section) => typeof section?.name === 'string' && section.name.startsWith(SECTION_PREFIX))
}

/** 插件注册的运行时上下文贡献（宿主会把它投影成 source.kind=runtime-context 的 user/message）。 */
function pluginContextText(assembled, assert) {
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : []
  const context = contexts.find((entry) => typeof entry?.name === 'string' && entry.name.startsWith(SECTION_PREFIX))
  assert.ok(context, `assemble 结果应包含 ${SECTION_PREFIX} 前缀的运行时上下文贡献`)
  assert.equal(typeof context.text, 'string')
  assert.ok(context.text.length > 0, '运行时上下文贡献不应为空')
  return context.text
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.match(entryId, /^dsh-plugin:user\/added\//u, '入口应是 user/added Entry；不绑定旧版本 hash')
  assert.equal(role, 'contextMemory', '本 Entry 的角色应为 contextMemory')
  const service = resolveService(ctx, assert)

  // ---- 边界：token 上/下限与同时间戳的年龄排序 ----
  service.reset()
  service.setSubject(SUBJECT)
  const boundary = service.ingest(
    [
      { timestamp: '2018-01-01T00:00:00.000Z', age: null, text: 'Patient seems confused.' },
      { timestamp: '2018-01-01T00:00:00.000Z', age: 80, text: 'Family notes increasing confusion in the evening.' },
      { timestamp: '2019-01-01T00:00:00.000Z', age: 81, text: AT_LIMIT_TEXT },
      { timestamp: '2020-01-01T00:00:00.000Z', age: 82, text: 'Too short.' },
      { timestamp: '2020-02-01T00:00:00.000Z', age: 82, text: TOO_MANY_TEXT },
    ],
    () => 'boundary-category',
  )
  assert.equal(boundary.count, 3, '3 token 与 125 token 句子应保留；2 token 与 126 token 句子应丢弃')
  assert.equal(boundary.dropped.tooFewTokens, 1, '2 token 句子必须计入 too-few-tokens')
  assert.equal(boundary.dropped.tooManyTokens, 1, '126 token 句子必须计入 too-many-tokens')
  const boundarySnapshot = service.snapshot()
  assert.equal(boundarySnapshot.totalEntries, 3)
  assert.equal(boundarySnapshot.entries[0].age, 80, '同一事件时间应先按年龄升序')
  assert.equal(boundarySnapshot.entries[1].age, null, '未知年龄应排在已知年龄之后')
  assert.equal(boundarySnapshot.entries[2].text, AT_LIMIT_TEXT, '恰好 125 token 的句子应保留')

  // ---- 主画像：过滤、分类、排序、计数 ----
  service.reset()
  service.setSubject(SUBJECT)
  const classified = []
  const ingest = service.ingest(MAIN_NOTES, (sentence) => {
    classified.push(sentence)
    return classifyMain(sentence)
  })
  assert.equal(ingest.count, 4, '主画像应得到 4 条有效条目')
  assert.equal(classified.length, 5, '分类器只应收到通过过滤的 5 个句子（含 1 个返回 null 的）')
  assert.ok(
    classified.every(
      (sentence) =>
        !sentence.includes('too short') &&
        !sentence.includes('123 456 789') &&
        !sentence.includes('boundarytoken0'),
    ),
    '被过滤句不应交给分类器',
  )
  const expectedDropped = { tooFewTokens: 1, tooManyTokens: 1, numericOnly: 1, empty: 0, unclassified: 1, badTimestamp: 1 }
  for (const [key, expected] of Object.entries(expectedDropped)) {
    assert.equal(ingest.dropped[key], expected, `dropped.${key} 计数错误`)
  }

  const snapshot = service.snapshot()
  assert.equal(snapshot.subjectId, SUBJECT)
  assert.equal(snapshot.totalEntries, 4)
  assert.equal(snapshot.windowEntries, 4)
  assert.equal(snapshot.cutoff, null, '未设置观察窗口时应为全量窗口')
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.text),
    [FINANCE_TEXT, NOTICE_TEXT, MEMORY_TEXT, POST_TEXT],
    '条目应按事件时间/年龄/输入顺序排序',
  )
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.category),
    ['functional', 'notice', 'cognitive', 'notice'],
    '类别标签应来自调用方分类器',
  )
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.age),
    [71, 74, 74, 77],
    '条目应保留主体年龄',
  )
  assert.equal(snapshot.entries[0].timestamp, Date.parse('2017-02-01T00:00:00.000Z'))
  assert.equal(snapshot.entries[3].timestamp, Date.parse('2023-08-01T00:00:00.000Z'))

  // 非法输入必须被拒绝，而不是静默得到空画像。
  assert.throws(() => service.ingest('not-an-array', () => null), TypeError, 'ingest 应拒绝非数组 notes')
  assert.throws(() => service.ingest([], null), TypeError, 'ingest 应要求调用方提供分类器')

  // ---- 观察窗口 + 真实 assemble 动态文本 ----
  service.setCutoff('2021-01-01T00:00:00.000Z')
  assert.equal(service.snapshot().windowEntries, 3, 'cutoff 2021 应保留 2017/2020 三条')
  let assembled = await ctx.systemPrompt.assemble({})
  let section = profileSection(assembled)
  assert.ok(section, `assemble 结果应包含 ${SECTION_PREFIX} 前缀的上下文段`)
  assert.equal(typeof section.text, 'string')
  assert.ok(section.text.includes(FINANCE_TEXT), '窗口内 2017 条目应进入提示文本')
  assert.ok(section.text.includes(NOTICE_TEXT), '窗口内 2020 分类条目应进入提示文本')
  assert.ok(section.text.includes(MEMORY_TEXT), '窗口内 2020 认知条目应进入提示文本')
  assert.ok(!section.text.includes(POST_TEXT), 'cutoff 之后的 2023 条目不得注入')
  assert.ok(!section.text.includes(NOISE_TOO_SHORT), '过短噪声句不得注入')
  assert.ok(!section.text.includes(NOISE_NUMERIC), '纯数字噪声句不得注入')
  assert.ok(!section.text.includes('boundarytoken0'), '超过 125 token 的句子不得注入')
  assert.ok(!section.text.includes(MARKERS.unclassified), '分类失败句不得注入')
  assert.ok(section.text.includes('functional') && section.text.includes('cognitive'), '提示文本应带分类器提供的类别')
  assert.ok(section.text.includes('2017-02-01'), '提示文本应带事件日期')
  assert.ok(
    section.text.indexOf(FINANCE_TEXT) < section.text.indexOf(MEMORY_TEXT),
    '提示文本中的条目应保持时间顺序（2017 在 2020 之前）',
  )
  assert.equal(occurrences(section.text, MARKERS.finance), 1, '单次装配中同一条目只应出现一次')

  // 状态变化必须立即反映到下一次 assemble。
  service.setCutoff('2016-01-01T00:00:00.000Z')
  assert.equal(service.snapshot().windowEntries, 0)
  const emptySection = profileSection(await ctx.systemPrompt.assemble({}))
  assert.ok(emptySection, '空窗口时上下文段仍应注册')
  assert.ok(emptySection.text !== section.text, '观察窗口变化后 assemble 文本必须变化')
  assert.ok(!emptySection.text.includes(MARKERS.finance) && !emptySection.text.includes(MARKERS.post))

  // 窗口上界是闭区间：事件时间恰好等于 cutoff 的条目应保留。
  service.setCutoff('2017-02-01T00:00:00.000Z')
  assert.equal(service.snapshot().windowEntries, 1, '事件时间等于 cutoff 的条目应包含在窗口内')
  const boundarySection = profileSection(await ctx.systemPrompt.assemble({}))
  assert.ok(boundarySection.text.includes(FINANCE_TEXT))
  assert.ok(!boundarySection.text.includes(MEMORY_TEXT))

  // 清除 cutoff 后恢复全量窗口。
  assert.equal(service.setCutoff(null), null)
  assert.equal(service.snapshot().windowEntries, 4)
  const restoredSection = profileSection(await ctx.systemPrompt.assemble({}))
  assert.ok(restoredSection.text.includes(POST_TEXT), '清除 cutoff 后 2023 条目应重新注入')
  assert.ok(!restoredSection.text.includes(NOISE_TOO_SHORT))
  assert.equal(occurrences(restoredSection.text, MARKERS.post), 1)

  service.reset()
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.match(entryId, /^dsh-plugin:user\/added\//u, '入口应是 user/added Entry；不绑定旧版本 hash')
  assert.equal(role, 'contextMemory', '本 Entry 的角色应为 contextMemory')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')
  const service = resolveService(ctx, assert)

  const PROMPT_1 = 'Summarize the longitudinal cognitive and functional evidence available at the prediction time point.'
  const PROMPT_2 = 'Summarize the longitudinal evidence available at the earlier prediction time point.'
  const RESPONSE_1 = 'Observation-window profile: 2017 functional decline and 2020 cognitive symptoms.'
  const RESPONSE_2 = 'No profile entries fall inside the observation window.'

  let systemText1 = ''
  let pluginContext1 = ''

  const first = await runTask({
    prompt: PROMPT_1,
    responses: [RESPONSE_1],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'before 应收到真实 Agent 句柄')
      // 用真实宿主服务设定任务输入：完整画像 + 截至 2021 的观察窗口。
      const live = ctx.reflect.get(SERVICE_NAME)
      assert.ok(live && typeof live.ingest === 'function', 'before 阶段应从真实 ctx 读取记忆服务')
      live.reset()
      live.setSubject(SUBJECT)
      assert.equal(live.ingest(MAIN_NOTES, classifyMain).count, 4)
      live.setCutoff('2021-01-01T00:00:00.000Z')
      assert.equal(live.snapshot().windowEntries, 3)
    },
    async after(agent, result) {
      assert.equal(typeof agent.id, 'string')
      assert.equal(result.requests.length, 1, '一回合只应产生一个真实模型请求')
      const request = result.requests[0]
      const systemMessage = request.messages.find((message) => message && message.role === 'system')
      assert.ok(systemMessage, '真实模型请求应包含 system 消息')
      systemText1 = textOf(systemMessage.content)
      assert.ok(systemText1.includes(FINANCE_TEXT), '模型可见 system 正文应包含窗口内 2017 条目')
      assert.ok(systemText1.includes(MEMORY_TEXT), '模型可见 system 正文应包含窗口内 2020 条目')
      assert.ok(systemText1.includes('cognitive'), '模型可见 system 正文应带条目类别')
      assert.ok(systemText1.includes('2017-02-01'), '模型可见 system 正文应带事件日期/年龄对齐信息')
      assert.ok(!systemText1.includes(POST_TEXT), '2023 条目超出 observation window，不得进入模型请求')
      assert.ok(!systemText1.includes(NOISE_TOO_SHORT), '被过滤噪声不得进入模型请求')
      assert.ok(!systemText1.includes(NOISE_NUMERIC), '纯数字噪声不得进入模型请求')
      assert.equal(occurrences(systemText1, MARKERS.finance), 1, '单个请求正文中同一条目只应出现一次')

      const promptMessage = request.messages.find(
        (message) => message && message.role === 'user' && textOf(message.content).includes(PROMPT_1),
      )
      assert.ok(promptMessage, '真实任务输入应完整保留在模型请求中')

      pluginContext1 = pluginContextText(await ctx.systemPrompt.assemble({}), assert)
      const contextMessage = request.messages.find((message) => message && message.source?.kind === 'runtime-context')
      assert.ok(contextMessage, '宿主应把插件运行时上下文投影为 runtime-context 消息')
      const contextBody = textOf(contextMessage.content)
      assert.ok(contextBody.includes(pluginContext1), 'runtime-context 正文应包含插件窗口摘要')
      assert.ok(!contextBody.includes(POST_TEXT))

      const promptEvent = result.events.find(
        (event) => event.type === 'user/message' && textOf(event.data?.content).includes(PROMPT_1),
      )
      assert.ok(promptEvent, '真实用户输入应作为 user/message 被持久化')
      const contextEvent = result.events.find(
        (event) =>
          event.type === 'user/message' &&
          event.data?.source?.kind === 'runtime-context' &&
          textOf(event.data?.content).includes(pluginContext1),
      )
      assert.ok(contextEvent, '插件窗口摘要应持久化为 runtime-context user/message')
      assert.equal(contextEvent.data.source.form, 'snapshot')
    },
  })
  assert.ok(first.requests.length > 0)

  const second = await runTask({
    prompt: PROMPT_2,
    responses: [RESPONSE_2],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string', 'before 应收到真实 Agent 句柄')
      const live = ctx.reflect.get(SERVICE_NAME)
      assert.equal(live.snapshot().totalEntries, 4, '第二回合应复用同一真实服务状态')
      live.setCutoff('2016-01-01T00:00:00.000Z')
      assert.equal(live.snapshot().windowEntries, 0)
    },
    async after(agent, result) {
      assert.equal(typeof agent.id, 'string')
      assert.equal(result.requests.length, 1, '一回合只应产生一个真实模型请求')
      const request = result.requests[0]
      const systemMessage = request.messages.find((message) => message && message.role === 'system')
      assert.ok(systemMessage, '真实模型请求应包含 system 消息')
      const systemText = textOf(systemMessage.content)
      for (const marker of [MARKERS.finance, MARKERS.notice, MARKERS.memory, MARKERS.post]) {
        assert.ok(!systemText.includes(marker), `空窗口下不得注入条目 ${marker}`)
      }
      assert.ok(!systemText.includes('boundarytoken0'), '空窗口下不得注入超长句')
      assert.notEqual(systemText, systemText1, '观察窗口改变后，真实请求的 system 正文必须变化')

      const contextText = pluginContextText(await ctx.systemPrompt.assemble({}), assert)
      assert.notEqual(contextText, pluginContext1, '观察窗口改变后插件上下文文本必须变化')
      const contextMessage = request.messages.find((message) => message && message.source?.kind === 'runtime-context')
      assert.ok(contextMessage, '宿主应把插件运行时上下文投影为 runtime-context 消息')
      const contextBody = textOf(contextMessage.content)
      assert.ok(contextBody.includes(contextText), 'runtime-context 正文应包含新的插件窗口摘要')
      assert.ok(!contextBody.includes(pluginContext1), 'runtime-context 不应沿用上一窗口的摘要')

      const promptEvent = result.events.find(
        (event) => event.type === 'user/message' && textOf(event.data?.content).includes(PROMPT_2),
      )
      assert.ok(promptEvent, '第二个真实用户输入应作为 user/message 被持久化')
      assert.ok(
        result.events.some(
          (event) =>
            event.type === 'user/message' &&
            event.data?.source?.kind === 'runtime-context' &&
            textOf(event.data?.content).includes(contextText),
        ),
        '新窗口摘要应持久化为 runtime-context user/message',
      )
    },
  })
  assert.ok(second.requests.length > 0)

  service.reset()
}