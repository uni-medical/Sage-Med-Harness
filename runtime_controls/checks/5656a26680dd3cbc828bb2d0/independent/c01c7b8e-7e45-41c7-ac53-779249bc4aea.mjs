// LOCKED: false
/**
 * 独立验收：CACM 风格三通道有界记忆写回（static / dynamic / corrective）。
 *
 * 论文控制流程（Sec. 3.3 / App. B）：每轮迭代把任务不变信息、池摘要+最近动作、
 * 违规纠正条目写入三个通道；每通道先做选择（Kd / Wd / Kc），再按固定模板渲染并
 * 按字符预算（Bs / Bd / Bc）截断，最后拼接成 planner-facing agent state 写回。
 * 该状态必须真实进入模型可见上下文，且随状态变化重新渲染。
 *
 * runtimeCheck：用已安装插件注册的真实服务驱动写回，再通过真实
 * ctx.systemPrompt.assemble({}) 核对三通道渲染、选择上限、字符预算与清空行为。
 * integrationCheck：在真实 Agent 回合中，通过同一服务改变记忆状态，核对模型
 * 实际收到的请求正文随状态变化，且限量/预算在模型可见正文中生效。
 *
 * 相对上一版独立检查的修正（repair-31）：上一版把 events 中所有
 * type==='user/message' 都当作真实用户输入，因而把宿主追加的
 * source.kind==='runtime-context' 快照也算进去（2 !== 1）。本版按
 * source.kind 区分：真实任务输入必须恰好 1 条；宿主 runtime-context
 * 必须保留且结构完整；记忆写回必须经由该宿主上下文（section 名称
 * cacmBoundedMemoryState）真实到达单次模型请求。不通过抑制宿主上下文来凑计数。
 */

const DEFAULT_BUDGETS = { Kd: 4, Wd: 3, Kc: 3, Bs: 1400, Bd: 1800, Bc: 1200 }
const SERVICE_NAME = 'cacmBoundedMemoryService'
const MEMORY_CONTEXT_NAME = 'cacmBoundedMemoryState'
// 三个通道的固定标题；同时用于在可能混入其它 markdown 标题的整段请求正文中定位通道。
const MEMORY_HEADER = /^#{1,6}\s+[^\n]*\bStatic memory\b/im
const CHANNEL_HEADERS = [/\bstatic\b/i, /\bdynamic\b/i, /\bcorrective\b/i]

function normalizeBudgets(raw) {
  const out = { ...DEFAULT_BUDGETS }
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(out)) {
      const value = raw[key]
      if (Number.isInteger(value) && value >= 0) out[key] = value
    }
  }
  if (!(out.Kd > 0)) out.Kd = DEFAULT_BUDGETS.Kd
  if (!(out.Wd > 0)) out.Wd = DEFAULT_BUDGETS.Wd
  if (!(out.Kc > 0)) out.Kc = DEFAULT_BUDGETS.Kc
  return out
}

/** 按 markdown 标题切分渲染出的 agent state；返回 [{header, body}]。 */
function splitBlocks(text) {
  const blocks = []
  let current
  for (const line of String(text).split('\n')) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (heading) {
      current = { header: heading[1].trim(), lines: [] }
      blocks.push(current)
    } else if (current) {
      current.lines.push(line)
    }
  }
  return blocks.map((b) => ({ header: b.header, body: b.lines.join('\n').trim() }))
}

/** 取出某一通道（按标题关键字）的渲染正文；缺失时返回 undefined。 */
function channelBody(text, keyword) {
  const pattern = new RegExp(keyword, 'i')
  const block = splitBlocks(text).find((b) => pattern.test(b.header))
  return block ? block.body : undefined
}

function requirementTriple() {
  return [
    { field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 },
    { field: 'size', aggregator: 'cardinality', comparator: '>=', threshold: 5 },
    { field: 'sas', aggregator: 'max', comparator: '<=', threshold: 2.77 },
  ]
}

/** 质量随 q 单调上升的池摘要（任何单调排序都应保留高质量池）。 */
function poolSummary(id, q) {
  return {
    id,
    size: 60 + Math.round(q * 40),
    diversity: q,
    novelty: q,
    qed: q,
    lipinski: 1 + q * 3,
    docking: -3 - q * 5,
    sas: 5 - q * 3,
  }
}

function poolLines(body) {
  return String(body || '')
    .split('\n')
    .filter((line) => /^-\s+POOLKIT_/.test(line))
}

function actionIterations(body) {
  const out = []
  for (const line of String(body || '').split('\n')) {
    const m = /^-\s+iter\s+(\d+)\s*:/.exec(line)
    if (m) out.push(Number(m[1]))
  }
  return out.sort((a, b) => a - b)
}

function correctiveLines(body) {
  return String(body || '')
    .split('\n')
    .filter((line) => /^-\s+iter\s+\d+\s+\[/.test(line))
}

/** 单个请求消息的文本块；不递归扫描消息对象。 */
function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/** 只读取所选请求的 messages[].content 文本块，不递归扫描整个对象。 */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map(messageText).join('\n')
}

function userMessageText(event) {
  const content = event?.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function eventSource(event) {
  const source = event?.data?.source
  return source && typeof source === 'object' ? source : undefined
}

/**
 * 真实回合的事件形状核对：真实用户输入与宿主 runtime-context 必须分开统计。
 * - 真实输入：source.kind === 'user'，恰好 1 条，保存任务正文。
 * - 宿主上下文：source.kind === 'runtime-context'，结构必须保留（form=snapshot、
 *   sections 数组），不得为凑计数而被压制；记忆可见时该上下文必须携带
 *   插件注册的 cacmBoundedMemoryState section，且正文含三通道写回。
 */
function assertRealTurnEvents(assert, events, { marker, memoryVisible, where }) {
  const userEvents = events.filter((e) => e.type === 'user/message')
  const realInputs = userEvents.filter((e) => eventSource(e)?.kind === 'user')
  const hostContexts = userEvents.filter((e) => eventSource(e)?.kind === 'runtime-context')

  assert.equal(realInputs.length, 1, `${where}: 真实回合应恰好持久化一条真实任务输入（source.kind=user），实际 ${realInputs.length}`)
  assert.ok(marker ? userMessageText(realInputs[0]).includes(marker) : userMessageText(realInputs[0]).length > 0, `${where}: 真实用户输入事件必须保存任务正文`)
  assert.equal(realInputs.length + hostContexts.length, userEvents.length, `${where}: 每条 user/message 必须可归为真实输入或宿主上下文，不得混计`)

  for (const event of hostContexts) {
    const source = eventSource(event)
    assert.equal(source.form, 'snapshot', `${where}: 宿主 runtime-context 必须保留 snapshot 形式`)
    assert.ok(Array.isArray(source.sections), `${where}: 宿主 runtime-context 必须保留结构化 sections`)
    assert.ok(userMessageText(event).length > 0, `${where}: 宿主 runtime-context 正文不得为空`)
  }

  if (memoryVisible) {
    assert.ok(hostContexts.length >= 1, `${where}: 记忆写回可见时必须保留宿主 runtime-context，不能压制它来凑计数`)
    const sections = hostContexts.flatMap((e) => eventSource(e).sections)
    const memorySections = sections.filter((s) => s && s.name === MEMORY_CONTEXT_NAME)
    assert.equal(memorySections.length, 1, `${where}: 记忆写回必须经宿主 runtime-context 恰好发布一份 ${MEMORY_CONTEXT_NAME} section`)
    assert.ok(MEMORY_HEADER.test(String(memorySections[0].text || '')), `${where}: runtime-context section 必须携带三通道写回正文`)
    // 记忆正文必须由宿主上下文消息正文真实携带，而不是仅存在于 section 元数据中。
    const carrier = hostContexts.find((e) => MEMORY_HEADER.test(userMessageText(e)))
    assert.ok(carrier, `${where}: 记忆状态必须由 source.kind=runtime-context 的消息正文携带`)
  }
  return { realInputs, hostContexts }
}

/** 三通道必须各出现一次，且顺序为 static → dynamic → corrective。 */
function assertThreeChannels(assert, text, where) {
  const order = splitBlocks(text)
    .map((b) => CHANNEL_HEADERS.findIndex((re) => re.test(b.header)))
    .filter((index) => index >= 0)
    .map((index) => ['static', 'dynamic', 'corrective'][index])
  assert.deepEqual(order, ['static', 'dynamic', 'corrective'], `${where}: 必须渲染 static/dynamic/corrective 三个通道且各一次`)
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory', 'Entry 声明的 harness role 必须是 contextMemory')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '需要真实 systemPrompt.assemble')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `插件必须通过 ctx.provide 发布 ${SERVICE_NAME} 作为记忆写回入口`)
  for (const method of ['getState', 'setStatic', 'addPool', 'addAction', 'addCorrective', 'buildState', 'reset']) {
    assert.equal(typeof service[method], 'function', `记忆服务必须提供 ${method}()`)
  }
  const budgets = normalizeBudgets(service.budgets)

  const assembleMemory = async () => {
    const assembled = await ctx.systemPrompt.assemble({})
    const texts = (assembled.contexts || [])
      .map((c) => (typeof c.text === 'string' ? c.text : String(c.text ?? '')))
      .filter((t) => MEMORY_HEADER.test(t))
    assert.ok(texts.length <= 1, `同一次 assemble 中出现 ${texts.length} 份记忆状态上下文，存在重复注册`)
    return texts[0] ?? ''
  }

  // 1) 空状态不得凭空注入任务内容。
  service.reset()
  service.setStatic({ target: '', requirements: [] })
  const empty = await assembleMemory()
  assert.ok(!/target\s*:/i.test(empty), '没有目标标识时不得渲染目标字段')

  // 2) 写入 static 通道后，真实 assemble 必须包含目标、归一化需求与三通道骨架。
  const targetA = 'CACM-RUNTIME-ALPHA'
  service.setStatic({
    target: targetA,
    pocketFile: 'alpha-pocket.pdb',
    pocketSummary: 'atoms=277; residues=36; hydrophobic=0.528',
    requirements: requirementTriple(),
  })
  const t1 = await assembleMemory()
  assert.ok(t1.includes(targetA), '静态通道必须写回目标标识')
  assert.ok(t1.includes('alpha-pocket.pdb'), '静态通道必须写回口袋文件')
  assert.ok(/hydrophobic=0\.528/.test(t1), '静态通道必须写回口袋摘要')
  assert.ok(/qed\s+min\s+>=\s+0\.43/.test(t1), '静态通道必须渲染归一化后的需求元组')
  assert.ok(/size\s+cardinality\s+>=\s+5/.test(t1), '静态通道必须保留 cardinality 聚合')
  assertThreeChannels(assert, t1, 'static 写入后')
  const staticBody1 = channelBody(t1, 'static')
  assert.ok(staticBody1.length > 0 && staticBody1.length <= budgets.Bs, `静态通道必须受 Bs=${budgets.Bs} 约束`)
  // 未写入的通道应显式说明为空，而不是重复静态内容。
  assert.ok(/none/i.test(channelBody(t1, 'dynamic')), '没有池与动作时动态通道必须显式为空')
  assert.ok(/none/i.test(channelBody(t1, 'corrective')), '没有诊断记录时纠正通道必须显式为空')

  // 3) dynamic 选择：Kd 上限 + 按质量确定性保留。
  const poolCount = budgets.Kd + 4
  for (let i = 0; i < poolCount; i++) {
    const q = 0.1 + i * 0.05
    service.addPool(poolSummary(`POOLKIT_${String(i).padStart(2, '0')}`, q))
  }
  const t2 = await assembleMemory()
  const pools2 = poolLines(channelBody(t2, 'dynamic'))
  assert.equal(pools2.length, budgets.Kd, `动态通道必须只保留 Kd=${budgets.Kd} 个池摘要，实际 ${pools2.length}`)
  const bestId = `POOLKIT_${String(poolCount - 1).padStart(2, '0')}`
  assert.ok(pools2.some((l) => l.includes(bestId)), `集合级指标最优的池摘要 ${bestId} 必须被保留`)
  assert.ok(!pools2.some((l) => l.includes('POOLKIT_00')), '集合级指标最差的池摘要必须被选择算子剔除')
  assert.ok(/diversity=/.test(pools2[0]) && /docking=/.test(pools2[0]), '池摘要必须写回集合级指标')

  // 4) 最近动作窗口：Wd 上限 + 只保留最新动作。
  const actionCount = budgets.Wd + 5
  for (let i = 1; i <= actionCount; i++) {
    service.addAction({ iteration: i, action: i % 2 === 0 ? 'Optimize' : 'Generate', outcome: `POOLKIT_${String(i).padStart(2, '0')}` })
  }
  const t3 = await assembleMemory()
  const iterationWindow = actionIterations(channelBody(t3, 'dynamic'))
  assert.equal(iterationWindow.length, budgets.Wd, `动态通道必须只保留 Wd=${budgets.Wd} 条最近动作，实际 ${iterationWindow.length}`)
  const expectedWindow = Array.from({ length: budgets.Wd }, (_, i) => actionCount - budgets.Wd + 1 + i)
  assert.deepEqual(iterationWindow, expectedWindow, '最近动作窗口必须是最新的 Wd 条，按时间升序渲染')

  // 5) corrective 选择：Kc 上限 + 严重度优先，保留带修复提示/动作偏置的条目。
  service.addCorrective({
    id: 'CORR_CRIT',
    iteration: 0,
    residuals: [{ field: 'size', residual: -9 }],
    repairHint: 'raise pool size before filtering',
    actionBias: 'Generate',
  })
  for (let i = 1; i <= 5; i++) {
    service.addCorrective({
      id: `CORR_LOW_${i}`,
      iteration: i,
      residuals: [{ field: 'qed', residual: -0.01 }],
      repairHint: `minor repair ${i}`,
      actionBias: 'Optimize',
    })
  }
  const t4 = await assembleMemory()
  const correctiveBody = channelBody(t4, 'corrective')
  const entries = correctiveLines(correctiveBody)
  assert.equal(entries.length, budgets.Kc, `纠正通道必须只保留 Kc=${budgets.Kc} 条记录，实际 ${entries.length}`)
  assert.ok(entries.some((l) => l.includes('CORR_CRIT')), '违规严重度最大的纠正条目必须被保留')
  assert.ok(!entries.some((l) => l.includes('CORR_LOW_1')), '严重度最小且最旧的纠正条目必须被剔除')
  assert.ok(/repair:\s*raise pool size/.test(correctiveBody), '纠正通道必须写回修复提示')
  assert.ok(/bias:\s*Generate/.test(correctiveBody), '纠正通道必须写回下一动作偏置')
  assert.ok(/size\(-9\.000\)/.test(correctiveBody), '纠正通道必须写回负残差作为违规证据')
  assert.ok(correctiveBody.length <= budgets.Bc, `纠正通道必须受 Bc=${budgets.Bc} 约束`)

  // 6) 状态变化必须在下一次 assemble 实时生效（不是注册时的静态快照）。
  service.setStatic({
    target: 'CACM-RUNTIME-BETA',
    pocketSummary: 'atoms=140',
    requirements: [{ field: 'docking', aggregator: 'max', comparator: '<=', threshold: -7.77 }],
  })
  service.addPool(poolSummary('POOLKIT_LATE', 0.95))
  service.addAction({ iteration: actionCount + 1, action: 'Code/Screen', outcome: 'POOLKIT_LATE' })
  const t5 = await assembleMemory()
  assert.ok(t5.includes('CACM-RUNTIME-BETA'), '改写目标后下一次 assemble 必须渲染新目标')
  assert.ok(!t5.includes(targetA), '改写目标后不得继续写回旧目标')
  assert.ok(poolLines(channelBody(t5, 'dynamic')).some((l) => l.includes('POOLKIT_LATE')), '新写入的池摘要必须出现在下一次 assemble')
  assert.ok(actionIterations(channelBody(t5, 'dynamic')).includes(actionCount + 1), '新写入的动作必须出现在下一次 assemble 的最近动作窗口')

  // 7) 字符预算真实截断：三通道各自超长内容必须被截到预算长度。
  const reqCount = Math.ceil((budgets.Bs + 600) / 30) + 5
  service.reset()
  service.setStatic({
    target: 'CACM-RUNTIME-TRUNC',
    requirements: Array.from({ length: reqCount }, (_, i) => ({
      field: `metric_${String(i).padStart(3, '0')}_long_requirement_name`,
      aggregator: 'min',
      comparator: '>=',
      threshold: i,
    })),
  })
  const t6 = await assembleMemory()
  const staticBody6 = channelBody(t6, 'static')
  assert.equal(staticBody6.length, budgets.Bs, `超长静态通道必须被截断到 Bs=${budgets.Bs}，实际 ${staticBody6.length}`)
  assert.ok(staticBody6.endsWith('…'), '静态通道截断必须留下截断标记')

  const pad = Math.ceil((budgets.Bd + 600) / (budgets.Kd + budgets.Wd))
  const longId = 'POOLKIT_TRUNC_' + 'x'.repeat(pad)
  service.reset()
  service.setStatic({ target: 'CACM-RUNTIME-TRUNC', requirements: [] })
  for (let i = 0; i < budgets.Kd + 3; i++) {
    service.addPool({ id: `${longId}${i}`, size: 1, diversity: 0.5, novelty: 0.5, qed: 0.5, lipinski: 4, docking: -5, sas: 2 })
  }
  for (let i = 1; i <= budgets.Wd + 3; i++) service.addAction({ iteration: i, action: 'Generate', outcome: `${longId}${i}` })
  const t7 = await assembleMemory()
  const dynamicBody7 = channelBody(t7, 'dynamic')
  assert.equal(dynamicBody7.length, budgets.Bd, `超长动态通道必须被截断到 Bd=${budgets.Bd}，实际 ${dynamicBody7.length}`)
  assert.ok(dynamicBody7.endsWith('…'), '动态通道截断必须留下截断标记')

  const padC = Math.ceil((budgets.Bc + 400) / budgets.Kc)
  service.reset()
  service.setStatic({ target: 'CACM-RUNTIME-TRUNC', requirements: [] })
  for (let i = 0; i < budgets.Kc + 2; i++) {
    service.addCorrective({
      id: `CORR_TRUNC_${i}`,
      iteration: i,
      residuals: [{ field: 'qed', residual: -(i + 1) }],
      repairHint: 'r'.repeat(padC),
      actionBias: 'Code/Screen',
    })
  }
  const t8 = await assembleMemory()
  const correctiveBody8 = channelBody(t8, 'corrective')
  assert.equal(correctiveBody8.length, budgets.Bc, `超长纠正通道必须被截断到 Bc=${budgets.Bc}，实际 ${correctiveBody8.length}`)
  assert.ok(correctiveBody8.endsWith('…'), '纠正通道截断必须留下截断标记')

  // 8) 反例：非法写回必须被拒绝，清空目标后不得继续写回此前内容。
  assert.throws(() => service.setStatic(null), /object|TypeError/i, '非法 static 写入必须被拒绝')
  assert.throws(() => service.addPool('POOLKIT_NOT_A_POOL'), /object|TypeError/i, '非法池写入必须被拒绝')
  assert.throws(() => service.addCorrective(null), /object|TypeError/i, '非法纠正条目必须被拒绝')
  service.reset()
  service.addPool({ id: '', size: 1 })
  assert.throws(() => service.buildState(), /id/i, '缺少池标识的摘要必须在状态构建时被拒绝')
  service.reset()
  service.setStatic({ target: '', requirements: [] })
  const cleared = await assembleMemory()
  assert.ok(!cleared.includes('POOLKIT_TRUNC'), '清空后不得继续写回旧池摘要')
  assert.ok(!cleared.includes('CACM-RUNTIME-TRUNC'), '清空后不得继续写回旧目标')
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory', 'Entry 声明的 harness role 必须是 contextMemory')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `集成阶段必须能读取真实服务 ${SERVICE_NAME}`)
  for (const method of ['setStatic', 'addPool', 'addAction', 'addCorrective', 'reset']) {
    assert.equal(typeof service[method], 'function', `真实记忆服务必须提供 ${method}()`)
  }
  const budgets = normalizeBudgets(service.budgets)

  // 阶段 0：空记忆状态的基线回合——模型请求中不得出现记忆通道。
  service.reset()
  service.setStatic({ target: '', requirements: [] })
  const baseline = await runTask({
    prompt: 'CACM 基线回合：当前没有记忆写回，请说明这一点。',
    responses: ['基线回合已确认。'],
  })
  assert.equal(baseline.requests.length, 1, '基线回合应只产生一次模型请求')
  const baselineText = requestText(baseline.requests[0])
  assert.ok(!MEMORY_HEADER.test(baselineText), '没有记忆状态时模型请求不得包含记忆通道')
  assert.ok(baseline.events.some((e) => e.type === 'turn/start') && baseline.events.some((e) => e.type === 'turn/end'), '基线回合必须是完整真实回合')
  assertRealTurnEvents(assert, baseline.events, { marker: 'CACM 基线回合', memoryVisible: false, where: '基线回合' })

  // 阶段 1：真实服务写入三通道，模型请求必须携带渲染后的 agent state。
  const targetA = 'CACM-INTEGRATION-ALPHA'
  const poolTotal = budgets.Kd + 4
  const actionTotal = budgets.Wd + 4
  const topPoolId = `POOLKIT_${String(poolTotal - 1).padStart(2, '0')}`
  const phase1 = await runTask({
    prompt: '依据当前记忆状态，说明下一步应优先修复哪个集合级瓶颈。',
    responses: ['按纠正通道的动作偏置，先修复结合质量瓶颈，再重建满足规模与多样性的子集。'],
    before() {
      service.reset()
      service.setStatic({
        target: targetA,
        pocketFile: 'alpha-pocket.pdb',
        pocketSummary: 'atoms=277; residues=36',
        requirements: requirementTriple(),
      })
      for (let i = 0; i < poolTotal; i++) service.addPool(poolSummary(`POOLKIT_${String(i).padStart(2, '0')}`, 0.1 + i * 0.05))
      for (let i = 1; i <= actionTotal; i++) {
        service.addAction({ iteration: i, action: i % 2 === 0 ? 'Optimize' : 'Generate', outcome: `POOLKIT_${String(i).padStart(2, '0')}` })
      }
      service.addCorrective({
        id: 'CORR_CRIT',
        iteration: 0,
        residuals: [{ field: 'docking', residual: -4.1 }, { field: 'qed', residual: -0.21 }],
        repairHint: 'filter the existing pool by docking, qed and lipinski, then rebuild a diverse subset',
        actionBias: 'Code/Screen',
      })
      for (let i = 1; i <= 4; i++) {
        service.addCorrective({ id: `CORR_MINOR_${i}`, iteration: i, residuals: [{ field: 'qed', residual: -0.01 }], repairHint: `minor ${i}`, actionBias: 'Optimize' })
      }
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '单次文本响应的回合应只有一次模型请求')
      const text = requestText(requests[0])
      assertThreeChannels(assert, text, '真实模型请求')
      assert.ok(text.includes(targetA), '模型请求必须包含真实写入的目标标识')
      assert.ok(/qed\s+min\s+>=\s+0\.43/.test(text), '模型请求必须包含归一化需求')
      const pools = poolLines(channelBody(text, 'dynamic'))
      assert.equal(pools.length, budgets.Kd, `模型请求中的池摘要必须被 Kd=${budgets.Kd} 限界，实际 ${pools.length}`)
      assert.ok(pools.some((l) => l.includes(topPoolId)), '模型请求必须保留集合级指标最优的池摘要')
      assert.ok(!pools.some((l) => l.includes('POOLKIT_00')), '模型请求必须剔除集合级指标最差的池摘要')
      const actionWindow = actionIterations(channelBody(text, 'dynamic'))
      assert.equal(actionWindow.length, budgets.Wd, `模型请求中的最近动作必须被 Wd=${budgets.Wd} 限界`)
      assert.deepEqual(actionWindow, Array.from({ length: budgets.Wd }, (_, i) => actionTotal - budgets.Wd + 1 + i), '模型请求必须只暴露最新 Wd 条动作')
      const corrective = channelBody(text, 'corrective')
      assert.ok(correctiveLines(corrective).some((l) => l.includes('CORR_CRIT')), '模型请求必须包含严重度最高的纠正条目')
      assert.ok(/rebuild a diverse subset/.test(corrective), '模型请求必须包含修复提示正文')
      assert.ok(/bias:\s*Code\/Screen/.test(corrective), '模型请求必须包含下一动作偏置')
      assert.ok(corrective.length <= budgets.Bc, `模型可见纠正通道必须受 Bc=${budgets.Bc} 约束`)
      assert.ok(channelBody(text, 'static').length <= budgets.Bs, `模型可见静态通道必须受 Bs=${budgets.Bs} 约束`)
      assert.ok(channelBody(text, 'dynamic').length <= budgets.Bd, `模型可见动态通道必须受 Bd=${budgets.Bd} 约束`)
      // 去重必须在单个请求的实际正文内计数，而不是跨请求或读来源元数据。
      assert.equal((text.match(/^#{1,6}[^\n]*\bStatic memory\b/gim) || []).length, 1, '单个模型请求正文不得重复注入记忆通道')
      // 记忆正文必须只由一个请求消息携带（逐消息计数，防止同一请求内多处注入）。
      const memoryCarriers = requests[0].messages.filter((m) => MEMORY_HEADER.test(messageText(m)))
      assert.equal(memoryCarriers.length, 1, `记忆通道在单次请求中必须只由一个消息携带，实际 ${memoryCarriers.length}`)
      const turn = assertRealTurnEvents(assert, events, { marker: '依据当前记忆状态', memoryVisible: true, where: '写入三通道后的真实回合' })
      // 真实输入与宿主上下文必须同时在同一个请求里可见，且互不替代。
      assert.ok(MEMORY_HEADER.test(messageText(memoryCarriers[0])), '宿主上下文消息正文必须携带记忆写回')
      assert.ok(userMessageText(turn.realInputs[0]).includes('依据当前记忆状态'), '真实任务输入必须仍是独立的一条用户消息')
      assert.ok(events.some((e) => e.type === 'assistant/message'), '真实回合必须持久化助手消息事件')
    },
  })
  assert.ok(phase1.requests.length > 0, '阶段 1 必须完成真实模型请求')

  // 阶段 2：新会话 + 改写状态，模型请求必须反映新状态且不残留旧目标。
  const targetB = 'CACM-INTEGRATION-BETA'
  await runTask({
    prompt: '记忆状态已更新，请给出新的修复方向。',
    responses: ['按新的纠正记录，优先重新生成结合尾部。'],
    before() {
      service.setStatic({
        target: targetB,
        pocketSummary: 'atoms=140',
        requirements: [{ field: 'docking', aggregator: 'max', comparator: '<=', threshold: -7.77 }],
      })
      service.addPool(poolSummary('POOLKIT_LATE', 0.97))
      service.addCorrective({
        id: 'CORR_NEW',
        iteration: actionTotal + 1,
        residuals: [{ field: 'docking', residual: -2.5 }],
        repairHint: 'regenerate binding tail before another screen',
        actionBias: 'Optimize',
      })
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '阶段 2 应只产生一次模型请求')
      const text = requestText(requests[0])
      assertThreeChannels(assert, text, '改写状态后的模型请求')
      assert.ok(text.includes(targetB), '改写状态后模型请求必须包含新目标')
      assert.ok(!text.includes(targetA), '新会话模型请求不得包含上一阶段目标')
      assert.ok(poolLines(channelBody(text, 'dynamic')).some((l) => l.includes('POOLKIT_LATE')), '新写入的池摘要必须进入模型请求')
      assert.ok(/regenerate binding tail/.test(channelBody(text, 'corrective')), '新写入的纠正条目必须进入模型请求')
      assert.ok(channelBody(text, 'corrective').length <= budgets.Bc, '改写后的纠正通道仍必须受 Bc 约束')
      assertRealTurnEvents(assert, events, { marker: '记忆状态已更新', memoryVisible: true, where: '改写状态后的真实回合' })
    },
  })

  // 阶段 3：清空写回后，模型请求不得再携带记忆通道（机制真实驱动，而非静态提示）。
  await runTask({
    prompt: '记忆已清空，请确认当前没有集合级记忆写回。',
    responses: ['已确认当前没有集合级记忆写回。'],
    before() {
      service.reset()
      service.setStatic({ target: '', requirements: [] })
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 1, '清空阶段应只产生一次模型请求')
      const text = requestText(requests[0])
      assert.ok(!MEMORY_HEADER.test(text), '清空记忆后模型请求不得包含记忆通道')
      assert.ok(!text.includes(targetB), '清空记忆后模型请求不得残留上一阶段目标')
      assertRealTurnEvents(assert, events, { marker: '记忆已清空', memoryVisible: false, where: '清空记忆后的真实回合' })
    },
  })
}