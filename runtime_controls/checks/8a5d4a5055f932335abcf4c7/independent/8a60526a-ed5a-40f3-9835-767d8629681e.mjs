// LOCKED: false
/**
 * openCHA Data Pipe（contextMemory 角色）独立行为验收 —— repair-28 复核版。
 *
 * 论文依据（JAMIA Open 2025, openCHA Orchestrator, Methods / Data Pipe 段）：
 * Data Pipe 保存会话内由 Task Executor 通过外部来源产生的中间结果；它为每条
 * 中间结果生成唯一键，并把该键放进 Task Planner 的提示，使 Planner 能识别与
 * 复用中间数据；框架还维护 “previous actions” 区段（Discussion / Explainability），
 * 记录已执行任务以支持“用了哪些任务”的解释性查询。
 *
 * 因此本 Entry 的核心机制不是“存在一个 KV 服务”，而是：
 *   真实 Agent 回合中，模型可见的 Planner 提示里出现本会话中间结果的键+摘要，
 *   以及本会话的 previous actions；超长摘要必须带可见截断标记；容量淘汰必须
 *   报告被省略条数；其它会话的数据不得出现。
 *
 * 接入方式：论文的 Data Pipe 是 Task Executor 自动维护的会话级状态，由框架自身
 * 注入 Planner 提示，不决定下一次模型/工具调用或终止，因此本 Entry 是对原生
 * Agent 的上下文扩展（systemPrompt context），保留原生 ReAct 循环，不替换工厂。
 * 验收因此分两段：runtimeCheck 在真实 Profile 里用公共 ctx.agents.create 得到
 * 真实 Agent，并以原生 assembleContextFor 的形状 {agent, scope: agent, signal}
 * 调用真实 systemPrompt.assemble；integrationCheck 用真实 runTask 回合检查模型
 * 实际收到的请求正文。旧实现的 identityForms 曾给宿主传 {agent:{id}}，缺少
 * agent.options 导致原生 provider/model 变量在插件渲染前抛错，本版不再伪造对象，
 * 也不再靠“某一种形式恰好通过”来降低断言。纯逻辑（键派生/截断/淘汰/可插拔
 * store）由安装自测覆盖，本文件不复制。
 */

const SERVICE_NAME = 'openchaDataPipeService'
const CONTEXT_PREFIX = 'openchaDataPipe'
const ACTION_TASK = 'ppg_analysis'
const OTHER_TASK = 'sleep_analysis'
const TAIL_MARKER = 'TAIL_9c41_must_be_truncated'
const LONG_VALUE = 'rmssd=42.7 lf=812 ' + 'z'.repeat(320) + ' ' + TAIL_MARKER

function prefixedContextText(assembly) {
  const entries = [...(assembly.contexts || []), ...(assembly.sections || [])]
    .filter(entry => typeof entry.name === 'string' && entry.name.startsWith(CONTEXT_PREFIX))
  return entries.map(entry => (typeof entry.text === 'string' ? entry.text : '')).filter(Boolean).join('\n')
}

function allContextText(assembly) {
  return [...(assembly.contexts || []), ...(assembly.sections || [])]
    .map(entry => (typeof entry.text === 'string' ? entry.text : '')).join('\n')
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function requestText(request) {
  const parts = []
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const content = message && message.content
    if (typeof content === 'string') { parts.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOccurrences(text, needle) {
  if (!needle) return 0
  let count = 0
  let index = text.indexOf(needle)
  while (index >= 0) { count += 1; index = text.indexOf(needle, index + needle.length) }
  return count
}

/** user/message 的 event.data 就是 UserMessage；assistant/message 的正文在 data.message.content。 */
function eventText(event) {
  const data = event && event.data
  if (!data) return ''
  const message = typeof data.content !== 'undefined' ? data : data.message
  if (!message) return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n')
}

/** 摘要行形如 “- <key> [task] <summary>”：返回 summary，并校验其是原值前缀。 */
function assertSummaryLine(assert, text, key, task, value, label) {
  const line = text.split('\n').find(item => item.includes(key))
  assert.ok(line, `${label}: 提示中应有该键所在行`)
  const mark = `[${task}]`
  const at = line.indexOf(mark)
  assert.ok(at >= 0, `${label}: 该行应标注任务名 ${task}`)
  const summary = line.slice(at + mark.length).trim()
  const withoutEllipsis = summary.endsWith('…') ? summary.slice(0, -1) : summary
  assert.ok(value.startsWith(withoutEllipsis), `${label}: 摘要必须是原值前缀（得到 ${summary.slice(0, 40)}）`)
  assert.ok(summary.length < value.length, `${label}: 长值必须被截断`)
  assert.ok(summary.endsWith('…'), `${label}: 被截断的摘要必须带省略标记`)
  assert.ok(!summary.includes(TAIL_MARKER), `${label}: 被截断的摘要不得包含超出阈值的尾部内容`)
  return summary
}

async function createAgent(ctx, label) {
  const sessionId = `check-${label}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } })
  return handle
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'contextMemory')

  // 1. 真实注册的服务（ctx.reflect.get 源码声明的服务名，不枚举 store）。
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service, `真实宿主应注册服务 ${SERVICE_NAME}`)
  for (const method of ['put', 'get', 'listKeys', 'recordAction', 'listActions', 'renderContext']) {
    assert.equal(typeof service[method], 'function', `服务应提供 ${method}()`)
  }
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', '真实宿主应提供公共 agents.create')

  // 2. 真实 systemPrompt 中存在插件前缀的 context 注册。
  const base = await ctx.systemPrompt.assemble({})
  const registered = [...(base.contexts || []), ...(base.sections || [])]
    .filter(entry => typeof entry.name === 'string' && entry.name.startsWith(CONTEXT_PREFIX))
  assert.ok(registered.length > 0, `systemPrompt 应注册以 ${CONTEXT_PREFIX} 为前缀的 context`)

  const created = []
  try {
    // 3. 两个真实 Agent（公共 agents.create，真实 session、真实 options），
    //    不再给宿主猜造 {agent:{id}} 之类的半成品对象。
    const handleA = await createAgent(ctx, 'a')
    created.push(handleA)
    const handleB = await createAgent(ctx, 'b')
    created.push(handleB)
    const agentA = handleA.agent
    const agentB = handleB.agent
    assert.ok(agentA && typeof agentA.id === 'string' && agentA.id.length > 0, '真实 Agent A 应有 id')
    assert.ok(agentB && typeof agentB.id === 'string' && agentB.id.length > 0, '真实 Agent B 应有 id')
    assert.notEqual(agentA.id, agentB.id, '两个真实 Agent 必须是不同会话')
    assert.equal(agentA.id, agentA.session.id, 'Agent id 应就是会话 id')
    assert.equal(typeof agentA.options, 'object', '真实 Agent 应带完整 options（原生 provider/model 变量依赖它）')

    const assembleFor = (agent) => ctx.systemPrompt.assemble({
      agent,
      scope: agent,
      signal: new AbortController().signal,
    })

    const value = LONG_VALUE
    const key = service.put(agentA.id, ACTION_TASK, value)
    const secondKey = service.put(agentA.id, OTHER_TASK, { remHours: 1.6 })
    assert.ok(typeof key === 'string' && key.startsWith(`${CONTEXT_PREFIX}:`), `中间结果键应带插件前缀: ${key}`)
    assert.notEqual(key, secondKey, '同会话不同条目应得到不同键')
    assert.equal(service.get(key).value, value, '真实服务应可按键取回中间结果')
    assert.ok(service.listKeys(agentA.id).includes(key), '会话 A 应列出其条目键')
    assert.deepEqual(service.listKeys(agentB.id), [], '会话 B 不得看到会话 A 的条目')
    assert.equal(service.listActions(agentA.id).length, 0, '记录 action 前会话 A 不应有 previous actions')

    service.recordAction(agentA.id, { task: ACTION_TASK, key, note: 'hrv-32' })
    const actions = service.listActions(agentA.id)
    assert.equal(actions.length, 1, '会话 A 应有 1 条 previous action')
    assert.equal(actions[0].task, ACTION_TASK)
    assert.equal(actions[0].key, key)
    assert.deepEqual(service.listActions(agentB.id), [], '会话 B 不得看到会话 A 的 previous actions')

    // 4. 真实提示装配：真实 Agent 身份 + 原生 scope，键+摘要+previous actions 必须在
    //    本会话出现且只出现一次；另一会话必须是空 Data Pipe。
    const ownAssembly = await assembleFor(agentA)
    const own = prefixedContextText(ownAssembly)
    assert.ok(own.length > 0, '真实 Agent 身份下插件 context 必须渲染非空文本')
    assert.ok(own.includes(key), '真实 Agent 提示必须包含中间结果键 ' + key)
    assert.equal(countOccurrences(own, key), 1, '单个提示正文中该键只应出现一次（不得重复注入）')
    assert.ok(own.includes(OTHER_TASK), '提示应包含另一已存任务名')
    assert.ok(own.includes(ACTION_TASK), '提示应包含任务名 ' + ACTION_TASK)
    assert.ok(own.includes('Previous actions:'), '提示应包含 previous actions 区段')
    assert.ok(own.includes('rmssd=42.7'), '提示应包含中间结果摘要内容')
    assert.ok(!/\(empty\)/.test(own), '已有条目的会话不应渲染空 Data Pipe')
    assert.ok(!/\(none\)/.test(own), '已记录 action 的会话不应渲染空 previous actions')
    assert.ok(!/omitted \d+ older intermediate result/.test(own), '未发生淘汰时不得报告省略条数')

    const summary = assertSummaryLine(assert, own, key, ACTION_TASK, value, 'runtime')

    const otherAssembly = await assembleFor(agentB)
    const other = prefixedContextText(otherAssembly)
    assert.ok(other.length > 0, '会话 B 也应渲染插件 context')
    assert.ok(!other.includes(key), '另一个真实 Agent 的提示不得包含本会话键')
    assert.ok(!other.includes(TAIL_MARKER), '另一个真实 Agent 的提示不得包含本会话摘要尾部')
    assert.ok(!other.includes('hrv-32'), '另一个真实 Agent 的提示不得包含本会话 action note')
    assert.ok(/\(empty\)/.test(other), '无条目的会话应渲染空 Data Pipe 标记')
    assert.ok(/\(none\)/.test(other), '无 action 的会话应渲染空 previous actions 标记')

    const noIdentity = allContextText(await ctx.systemPrompt.assemble({}))
    assert.ok(!noIdentity.includes(key), '缺少会话身份时不得注入中间结果')
    assert.ok(!noIdentity.includes(TAIL_MARKER), '缺少会话身份时不得注入摘要')

    // 5. 服务侧负例：空会话 id / 非法 action 必须被拒绝。
    assert.throws(() => service.put('', 'task', 1), '空会话 id 必须被拒绝')
    assert.throws(() => service.recordAction(agentA.id, null), '非法 action 必须被拒绝')

    // 6. 容量淘汰必须在真实提示里报告省略条数（论文：Data Pipe 由 Task Executor 自动管理，
    //    容量有限时被淘汰的中间结果不能悄悄消失）。按真实默认容量逐条探测，不猜阈值。
    const handleC = await createAgent(ctx, 'c')
    created.push(handleC)
    const agentC = handleC.agent
    let puts = 0
    let evictedText = null
    let omittedCount = 0
    for (; puts < 300; puts += 1) {
      service.put(agentC.id, 'stress_analysis', `step=${puts} hrv=${'q'.repeat(20)}`)
      const text = prefixedContextText(await assembleFor(agentC))
      const match = text.match(/omitted (\d+) older intermediate result/)
      if (match) { evictedText = text; omittedCount = Number(match[1]); break }
    }
    assert.ok(evictedText, '写入超过真实容量后，提示必须出现省略条数提示')
    assert.ok(Number.isInteger(omittedCount) && omittedCount >= 1, `省略条数必须为正整数，得到 ${omittedCount}`)
    const remainingC = service.listKeys(agentC.id)
    assert.ok(remainingC.length < puts + 1, '淘汰后会话 C 保留的条目数应少于写入数')
    assert.equal(omittedCount, puts + 1 - remainingC.length, '省略条数必须等于被淘汰的条目数')
    const lastKey = service.put(agentC.id, 'stress_analysis', 'final-step')
    const afterEvict = prefixedContextText(await assembleFor(agentC))
    assert.ok(afterEvict.includes(lastKey), '淘汰后新条目仍必须进入提示')
    assert.equal(countOccurrences(afterEvict, lastKey), 1, '淘汰后单条正文中新键只应出现一次')
    assert.ok(!afterEvict.includes(key), '会话 C 提示不得包含会话 A 的键')
    assert.ok(TAIL_MARKER.startsWith('TAIL'), '标记常量自检')

    // 摘要在淘汰提示存在时仍必须可解析（会话 C 每条为短值，取首条现存键）。
    const survivorKey = remainingC[remainingC.length - 1]
    assert.ok(afterEvict.includes(survivorKey), '现存条目键必须出现在提示中')
  } finally {
    for (const handle of created.reverse()) {
      try { await handle.dispose() } catch { /* 释放失败不应掩盖行为断言 */ }
    }
  }
}

/** 数据：两个真实 runTask 回合 + 确定性模型响应；算法：确认 Data Pipe 决策性上下文真正进入模型可见提示且按会话隔离。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', '集成阶段应提供真实 runTask')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service, `真实宿主应注册服务 ${SERVICE_NAME}`)

  const value = LONG_VALUE
  let seededSession = null
  let seededKey = null
  let afterRan = false

  const result = await runTask({
    prompt: '请解释患者 5 的睡眠结论用过哪些中间结果与任务。',
    responses: ['睡眠结论基于 HRV 中间结果与 ppg_analysis 步骤。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实 Agent 应暴露会话 id')
      seededSession = agent.id
      seededKey = service.put(agent.id, ACTION_TASK, value)
      service.recordAction(agent.id, { task: ACTION_TASK, key: seededKey, note: 'tree-of-thought-step-2' })
      assert.ok(service.listKeys(agent.id).includes(seededKey), '任务开始前真实服务应已登记本会话中间结果')
      assert.equal(service.listActions(agent.id).length, 1, '任务开始前真实服务应已登记 previous action')
    },
    after(agent, { requests, events }) {
      afterRan = true
      assert.ok(Array.isArray(requests) && requests.length > 0, '回合结束后应能读到真实模型请求')
      const body = requestText(requests[0])
      assert.ok(body.includes(seededKey), '回合结束后的请求正文应仍包含本会话中间结果键')
      const state = service.get(seededKey)
      assert.ok(state && state.sessionId === agent.id, '模式运行后真实服务应仍持有该会话条目')
      assert.equal(state.taskName, ACTION_TASK)
      const userEvent = (events || []).find(event => event.type === 'user/message')
      assert.ok(userEvent, '应有真实 user/message 事件')
      assert.ok(eventText(userEvent).includes('患者'), '真实用户消息正文应保留任务输入')
    },
  })

  assert.ok(afterRan, '宿主应在真实回合结束后调用 after 回调')
  assert.ok(Array.isArray(result.requests) && result.requests.length > 0, '集成任务应产生真实模型请求')
  const body = requestText(result.requests[0])
  assert.ok(body.length > 0, '首个请求应包含文本消息')
  assert.ok(body.includes(seededKey), '模型可见提示必须包含本会话中间结果键 ' + seededKey)
  assert.equal(countOccurrences(body, seededKey), 1, '单个请求正文中该键只应出现一次（不得重复注入）')
  assert.ok(body.includes(ACTION_TASK), '模型可见提示必须包含已执行任务名')
  assert.ok(body.includes('rmssd=42.7'), '模型可见提示必须包含中间结果摘要')
  assert.ok(body.includes('Previous actions:'), '模型可见提示必须包含 previous actions 区段')
  assertSummaryLine(assert, body, seededKey, ACTION_TASK, value, 'integration')
  assert.ok(result.events.some(event => event.type === 'turn/start') && result.events.some(event => event.type === 'turn/end'), '应有完整真实回合')
  const userEvent = result.events.find(event => event.type === 'user/message')
  assert.ok(userEvent, '应有真实 user/message 事件')
  assert.ok(eventText(userEvent).includes('患者'), '真实用户消息正文应保留任务输入')

  const afterState = service.get(seededKey)
  assert.ok(afterState && afterState.sessionId === seededSession, '模式运行后真实服务应仍持有该会话条目')
  assert.equal(afterState.taskName, ACTION_TASK)

  // 反例：第二个真实 Agent 回合（另一会话）不得看到上一会话的键、摘要、任务或 action。
  const second = await runTask({
    prompt: '继续给出结论。',
    responses: ['没有可复用的中间结果。'],
    before(agent) {
      assert.notEqual(agent.id, seededSession, '第二个真实任务应是独立会话')
      assert.deepEqual(service.listKeys(agent.id), [], '新会话不得继承旧会话条目')
      assert.deepEqual(service.listActions(agent.id), [], '新会话不得继承旧会话 previous actions')
    },
  })
  assert.ok(Array.isArray(second.requests) && second.requests.length > 0, '第二个任务应产生真实模型请求')
  const secondBody = requestText(second.requests[0])
  assert.ok(secondBody.length > 0, '第二个请求应包含文本消息')
  assert.ok(!secondBody.includes(seededKey), '新会话的模型提示不得包含旧会话键')
  assert.ok(!secondBody.includes('rmssd=42.7'), '新会话的模型提示不得包含旧会话摘要')
  assert.ok(!secondBody.includes(TAIL_MARKER), '新会话的模型提示不得包含旧会话摘要尾部')
  assert.ok(!secondBody.includes('tree-of-thought-step-2'), '新会话的模型提示不得包含旧会话 action note')
  assert.ok(second.events.some(event => event.type === 'turn/end'), '第二个任务应有完整真实回合')
}