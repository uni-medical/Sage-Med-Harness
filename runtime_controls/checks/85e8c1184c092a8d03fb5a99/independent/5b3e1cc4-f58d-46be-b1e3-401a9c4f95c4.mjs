// LOCKED: false
// 独立验收：集中式可序列化会话状态 / LLM 响应缓存键 / 固定种子派生 / 多轮步骤记忆与自纠上下文 / 动态 system prompt 注入。
// 只通过传入 ctx 的真实宿主服务验证，不导入插件源码纯函数，不复用生成自测。
const SERVICE_NAME = 'emulatrxContextMemoryState'
const SECTION_PREFIX = 'emulatrxContextMemory'

/** 只读取所选请求中 messages[].content 的文本块，避免递归收集整份请求（含 source 元数据）。 */
const messageText = (message) => {
  const content = message && message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

const visibleLines = (request) => {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map(messageText).join('\n').split('\n').map((line) => line.replace(/\s+$/g, ''))
}

const findSection = (assembled) => {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : []
  return (
    sections.find((section) => section && section.name === SECTION_PREFIX + '-state') ??
    sections.find((section) => section && typeof section.name === 'string' && section.name.startsWith(SECTION_PREFIX))
  )
}

const resolveService = (ctx) => {
  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined
  return service && typeof service.appendEvent === 'function' ? service : undefined
}

const sectionNames = async (ctx) => {
  const assembled = await ctx.systemPrompt.assemble({})
  return (assembled.sections || []).map((section) => section.name).join(', ')
}

/** 数据：真实 Profile 中的插件服务与 prompt 注册表；算法：核对各机制的状态迁移、可序列化往返与动态可见性。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory')
  const service = resolveService(ctx)
  assert.ok(
    service,
    '服务 ' + SERVICE_NAME + ' 未注册；当前 profile 的 system prompt section 为: ' + (await sectionNames(ctx)),
  )

  // 1. 集中式状态：初始形状与带序号事件追加。
  const initial = service.getState()
  assert.deepEqual(
    { seq: initial.seq, events: initial.events.length, steps: initial.steps.length, cached: Object.keys(initial.cache).length },
    { seq: 0, events: 0, steps: 0, cached: 0 },
    '集中式状态初始应为空',
  )
  assert.equal(Number.isInteger(initial.version) && initial.version >= 1, true, '集中式状态必须带可校验的版本号')
  const snapshotBefore = service.getState()
  const firstSeq = service.appendEvent({ kind: 'trialist/protocol', agent: 'Trialist', payload: { trial: 'NCT03872011', criteria: 12 } })
  assert.equal(firstSeq, 1, '首次追加事件应返回序号 1')
  const secondSeq = service.appendEvent({ kind: 'informatician/cohort', agent: 'Informatician', payload: { rows: 1124 } })
  assert.equal(secondSeq, 2, '事件序号必须严格递增')
  const recorded = service.getState().events
  assert.equal(recorded.length, 2, '集中式状态应保存全部事件')
  assert.deepEqual(
    { seq: recorded[0].seq, kind: recorded[0].kind, agent: recorded[0].agent, payload: recorded[0].payload },
    { seq: 1, kind: 'trialist/protocol', agent: 'Trialist', payload: { trial: 'NCT03872011', criteria: 12 } },
    '事件需保留 kind/agent/payload',
  )
  assert.equal(snapshotBefore.events.length, 0, 'getState() 返回的快照不得被后续追加就地改写')
  const leaked = service.getState()
  leaked.events.push({ seq: 999, kind: 'injected', agent: null, payload: null })
  assert.equal(service.getState().events.length, 2, '外部改写快照不得影响集中式状态')

  // 2. 按序号检查进度（含边界）。
  assert.deepEqual(service.eventsAfter(0).map((event) => event.seq), [1, 2], 'eventsAfter(0) 应返回全部事件')
  assert.deepEqual(service.eventsAfter(1).map((event) => event.seq), [2], 'eventsAfter(1) 应只返回后续事件')
  assert.equal(service.eventsAfter(2).length, 0, 'eventsAfter(最后序号) 应为空，不能回放已检查事件')
  assert.equal(service.eventsAfter(99).length, 0, '超出当前进度的序号应为空')
  assert.throws(() => service.eventsAfter(-1), '负序号必须被拒绝')
  assert.throws(() => service.appendEvent({ kind: '' }), '空 kind 必须被拒绝')
  assert.throws(() => service.appendEvent(null), '非对象事件必须被拒绝')
  assert.throws(() => service.restore('{"version":99}'), '不支持的快照版本必须被拒绝')
  assert.throws(() => service.restore('not-json'), '非法 JSON 快照必须被拒绝')

  // 3. 确定性 LLM 响应缓存：未命中记录待填充，命中返回同一结果，键对参数插入顺序规范化。
  const request = { model: 'emulatrx-statistician', messages: [{ role: 'user', content: '选择 PSM 还是 IPTW' }], tools: ['cox'], params: { alpha: 0.05, power: 0.8 } }
  const miss = service.cacheLookup(request)
  assert.equal(miss.hit, false, '首次查询应未命中')
  assert.equal(typeof miss.key, 'string')
  assert.match(miss.key, /^[0-9a-f]{64}$/, '缓存键应为规范化请求的摘要')
  const storedKey = service.cacheStore(request, { choice: 'PSM', smd: 0.08 })
  assert.equal(storedKey, miss.key, 'cacheStore 的键必须与未命中记录的键一致')
  const hit = service.cacheLookup({ params: { power: 0.8, alpha: 0.05 }, tools: ['cox'], messages: [{ role: 'user', content: '选择 PSM 还是 IPTW' }], model: 'emulatrx-statistician' })
  assert.equal(hit.hit, true, '键字段顺序不同但内容相同的请求应命中同一缓存')
  assert.deepEqual(hit.value, { choice: 'PSM', smd: 0.08 }, '命中必须返回首次记录的同一结果')
  const variant = service.cacheLookup({ ...request, params: { alpha: 0.05, power: 0.9 } })
  assert.equal(variant.hit, false, '参数变化必须导致缓存未命中')
  assert.notEqual(variant.key, storedKey, '不同请求摘要必须不同')
  assert.throws(() => service.cacheLookup(null), '非对象请求必须被拒绝')
  service.cacheStore({ model: 'emulatrx-statistician', messages: [], tools: [], params: {} }, { choice: 'IPTW' })

  // 4. 固定随机种子派生：确定性且按标签区分。
  const seedA = service.seedFor('psm')
  assert.equal(service.seedFor('psm'), seedA, '同标签必须派生同一随机种子')
  assert.equal(Number.isInteger(seedA) && seedA >= 0, true, '种子应为非负整数')
  assert.notEqual(service.seedFor('iptw'), seedA, '不同统计工具标签必须派生不同种子')
  assert.throws(() => service.seedFor(''), '空标签必须被拒绝')

  // 5. 多轮步骤记忆：记录计划/工具/验证/自纠，失败步骤优先于更晚的成功步骤。
  assert.equal(service.recordStep({ plan: '平衡协变量', tool: 'psm', validation: true }), 0, '首步索引应为 0')
  assert.equal(
    service.recordStep({ plan: '检查 SMD 阈值', tool: 'smd', validation: false, selfCorrection: '嗜酸性粒细胞绝对值失衡，改投 IPTW' }),
    1,
    '第二步索引应为 1',
  )
  service.recordStep({ plan: '重跑加权 Cox 模型', tool: 'cox', validation: true })
  const failed = service.lastFailedStep()
  assert.deepEqual(
    { index: failed.index, plan: failed.plan, tool: failed.tool, selfCorrection: failed.selfCorrection },
    { index: 1, plan: '检查 SMD 阈值', tool: 'smd', selfCorrection: '嗜酸性粒细胞绝对值失衡，改投 IPTW' },
    'lastFailedStep 应返回最近一次验证失败的步骤而非最终成功步骤',
  )
  const text = service.contextText()
  assert.match(text, /检查 SMD 阈值/, '自纠上下文应包含失败步骤的计划')
  assert.match(text, /1/, '自纠上下文应给出失败步骤序号')
  assert.throws(() => service.recordStep({ plan: '' }), '缺少计划的步骤必须被拒绝')
  assert.throws(() => service.recordStep(null), '非对象步骤必须被拒绝')

  // 6. 可序列化快照往返：序号、事件、步骤、缓存全部保留，恢复后可继续重放。
  const serialized = service.snapshot()
  assert.equal(typeof serialized, 'string')
  const parsed = JSON.parse(serialized)
  const before = service.getState()
  assert.equal(parsed.seq, 2, '快照必须保存当前序号')
  assert.equal(parsed.events.length, 2, '快照必须保存全部事件')
  assert.equal(parsed.steps.length, 3, '快照必须保存全部步骤')
  assert.equal(Object.keys(parsed.cache).length, 2, '快照必须保存缓存条目')
  assert.equal(service.restore(serialized), 2, '恢复快照应返回快照序号')
  assert.deepEqual(service.getState(), parsed, '恢复后的状态必须与快照一致')
  assert.equal(service.appendEvent({ kind: 'statistician/analysis', agent: 'Statistician', payload: { hr: 0.59 } }), 3, '恢复后追加应接续序号重放')
  assert.equal(service.cacheLookup(request).hit, true, '恢复后缓存条目必须仍可命中')
  assert.equal(before.steps.length, 3)

  // 7. 动态 system prompt 注入：当前状态摘要进入真实 prompt，更新后在下次 assemble 立即可见。
  const assembled = await ctx.systemPrompt.assemble({})
  const section = findSection(assembled)
  assert.ok(section, 'systemPrompt 应包含 ' + SECTION_PREFIX + ' 前缀的状态 section；实际: ' + (await sectionNames(ctx)))
  assert.ok(String(section.text).includes(service.contextText()), 'section 文本应由当前集中式状态生成')
  assert.match(String(section.text), /statistician\/analysis/, 'section 应反映最新事件')
  assert.match(String(section.text), /检查 SMD 阈值/, 'section 应携带失败步骤的自纠上下文')
  const beforeCount = String(section.text)
  service.appendEvent({ kind: 'supervisor/decision', agent: 'Supervisor', payload: { iterate: false } })
  service.recordStep({ plan: '汇总最终报告', tool: 'report', validation: false, selfCorrection: '需补充分组分析' })
  const reassembled = await ctx.systemPrompt.assemble({})
  const updatedSection = findSection(reassembled)
  assert.ok(updatedSection, '重新 assemble 后仍应有状态 section')
  assert.notEqual(String(updatedSection.text), beforeCount, '状态更新后 section 文本必须在下次 assemble 变化')
  assert.match(String(updatedSection.text), /supervisor\/decision/, '更新后的 section 应包含新增事件')
  assert.match(String(updatedSection.text), /需补充分组分析|汇总最终报告/, '更新后的 section 应包含新的自纠步骤')
  assert.equal(service.lastFailedStep().index, 3, '最新失败步骤应可通过服务再次核对')
}

/** 数据：真实 Agent 回合与确定性模型响应；算法：以服务预置记忆，核对注入的上下文来自机制状态并被后续回合继承。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory')
  const service = resolveService(ctx)
  assert.ok(service, '服务 ' + SERVICE_NAME + ' 未注册；当前 profile 的 system prompt section 为: ' + (await sectionNames(ctx)))

  const baseState = service.getState()
  const baseSeq = baseState.seq
  const baseCached = Object.keys(baseState.cache).length
  const baseSteps = baseState.steps.length
  const baselineText = service.contextText()
  const planMarker = 'PROBE-PLAN-ALPHA 核对纳入标准与 OMOP 字段映射'
  const eventKind = 'trialist/protocol'

  const first = await runTask({
    prompt: '读取集中式会话状态摘要，继续试验设计下一步。',
    responses: ['已依据集中式状态摘要继续。'],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'before 应收到真实完整 Agent')
      const seq = service.appendEvent({ kind: eventKind, agent: 'Trialist', payload: { marker: 'INTEGRATION-MARKER-A' } })
      assert.equal(seq, baseSeq + 1, '任务输入阶段应把真实事件写入集中式状态')
      service.recordStep({ plan: planMarker, tool: 'bash', validation: false, selfCorrection: 'PROBE-CORRECTION-ALPHA 重新映射缺失字段' })
      service.cacheStore({ model: 'deterministic-integration', messages: [{ role: 'user', content: 'probe-A' }], tools: [], params: {} }, 'CACHED-RESPONSE-ALPHA')
      const text = service.contextText()
      assert.notEqual(text, baselineText, '预置记忆后状态摘要必须变化')
      assert.match(text, /PROBE-PLAN-ALPHA/, '状态摘要应包含本轮记录的计划')
    },
    after(agent, result) {
      const lines = visibleLines(result.requests[0])
      const summary = service.contextText()
      assert.ok(
        lines.some((line) => line.includes(planMarker)),
        '真实模型请求应包含集中式状态中的失败步骤计划: ' + JSON.stringify(lines.filter((line) => line.includes('PROBE-') || line.includes('Recorded events')).slice(0, 6)),
      )
      assert.ok(
        lines.some((line) => line.includes('tool: bash')),
        '真实模型请求应包含失败步骤的工具与自纠提示',
      )
      assert.ok(
        lines.some((line) => new RegExp('Recorded events:\\s*' + String(baseSeq + 1) + '\\b').test(line)) &&
          lines.some((line) => new RegExp('Cached LLM responses:\\s*' + String(baseCached + 1) + '\\b').test(line)) &&
          lines.some((line) => new RegExp('Internal loop steps:\\s*' + String(baseSteps + 1) + '\\b').test(line)),
        '真实模型请求应包含与集中式状态一致的计数摘要（事件/缓存/步骤）: ' + JSON.stringify(lines.filter((line) => line.includes('Recorded events') || line.includes('Cached LLM') || line.includes('Internal loop')).slice(0, 4)),
      )
      assert.match(summary, new RegExp('Recorded events:\\s*' + String(baseSeq + 1) + '\\b'), '回合结束后状态摘要应反映已写入事件')
      assert.equal(Object.keys(service.getState().cache).length, baseCached + 1, '缓存条目应真实写入集中式状态')
      assert.ok(result.events.some((event) => event.type === 'turn/end'), '真实回合应结束')
      assert.ok(agent && agent.session && agent.session.id === agent.id, 'after 应收到真实会话句柄')
    },
  })

  assert.ok(first.requests.length > 0, '首个任务应产生真实模型请求')
  const second = await runTask({
    prompt: '状态已更新，报告最新进度与下一步。',
    responses: ['已报告最新进度。'],
    before() {
      const seq = service.appendEvent({ kind: 'statistician/analysis', agent: 'Statistician', payload: { hr: 0.5913 } })
      assert.equal(seq, baseSeq + 2, '第二个任务应写入新的集中式事件')
    },
    after(agent, result) {
      const lines = visibleLines(result.requests[0])
      const events = service.eventsAfter(baseSeq)
      assert.equal(events.length, 2, '集中式状态应保留两个回合写入的事件')
      assert.ok(
        lines.some((line) => line.includes('#' + String(baseSeq + 2))),
        '第二个真实请求应包含更新后的最新事件序号 ' + String(baseSeq + 2),
      )
      assert.ok(
        lines.some((line) => line.includes('statistician/analysis')),
        '第二个真实请求应包含新增事件的 kind',
      )
      assert.ok(
        lines.some((line) => line.includes(planMarker)),
        '失败步骤的自纠上下文必须跨回合保留在真实请求中',
      )
      assert.ok(!lines.some((line) => /Recorded events:\s*0;/.test(line)), '真实请求不得仍显示初始空状态摘要')
    },
  })

  assert.ok(second.requests.length > 0, '第二个任务应产生真实模型请求')
  const finalState = service.getState()
  assert.equal(finalState.seq, baseSeq + 2, '集中式状态序号应等于两次任务输入写入的事件数')
  assert.equal(finalState.steps.length, baseSteps + 1, '步骤记忆应保留本轮内部循环步骤')
  assert.equal(finalState.cache[service.cacheLookup({ model: 'deterministic-integration', messages: [{ role: 'user', content: 'probe-A' }], tools: [], params: {} }).key], 'CACHED-RESPONSE-ALPHA', '缓存条目应可跨真实回合读取')
  const restored = service.restore(service.snapshot())
  assert.equal(restored, finalState.seq, '跨回合状态快照应可序列化并恢复')
}