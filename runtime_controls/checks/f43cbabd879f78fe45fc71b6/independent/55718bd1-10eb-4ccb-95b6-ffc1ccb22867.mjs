// LOCKED: false
// GenoMAS 编排 Entry 的独立验收检查（修复轮次 repair-04）。
//
// 依据：论文 E.1/E.3/E.5（每步自消息规划、JSON 响应与解析回退、回退时恢复
// 任务上下文/执行状态并受预算约束）、“centralized environment ... message
// queue ... topological constraints”（类型化消息 + FIFO + 拓扑），以及
// manifest 声明的 DAG 调度/产物复用/超时。
//
// 接入判断：这是一个确定性编排扩展，不替换 AgentFactory；但“引导式规划”
// 会决定下一次 Action Unit，因此不能只暴露一个无人调用的服务。最小真实接入
// 是：保留原生 ctx.agents，同时注册一个模型可见、真正执行的工具
// `genomas_plan`，由真实 Agent 回合驱动同一套规划状态机（advance/retract/
// fallback），再把决定返回模型上下文。集成检查专门验证这一点；工具名/参数
// 是本次验收选定的契约，不是论文原文强制。
//
// 本模块不导入 Plugin 源码、自带测试或 CLI；只使用注入的真实 ctx/assert/
// runTask，不伪造 ctx、事件或工具结果，不调用模型/网络。

const SERVICE = 'genomasOrchestration'
const TOOL = 'genomas_plan'
const ACTIONS = Object.freeze(['load', 'clean', 'stats'])
const RAW_PLANS = Object.freeze([
  '{"action":"clean","reason":"raw data loaded"}',
  '{"action":"load","retract_to_action":"clean","reason":"stats cannot run on unclean data"}',
  'this is not a planning json',
])

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function messageText(message) {
  const text = textOf(message && message.content)
  if (text) return text
  if (message && message.value !== undefined) return JSON.stringify(message.value)
  return ''
}

function readToolValue(message) {
  if (!message || typeof message !== 'object') return null
  if (message.value !== undefined) return message.value
  const text = textOf(message.content)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function toolNames(ctx) {
  try {
    const schemas = ctx.tools && typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : []
    return (Array.isArray(schemas) ? schemas : [])
      .map(item => item && item.name)
      .filter(name => typeof name === 'string')
  } catch {
    return []
  }
}

function getTool(ctx, name) {
  try {
    return ctx.tools && typeof ctx.tools.get === 'function' ? ctx.tools.get(name) : undefined
  } catch {
    return undefined
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration')
  // 只认 Entry 身份前缀，不按旧 entryVersion 判定。
  assert.match(entryId, /^dsh-plugin:user\/added\/[0-9a-f]{24}$/)

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', `真实 host 上必须存在 ${SERVICE} 服务`)
  for (const name of [
    'validateTaskGraph',
    'createScheduler',
    'readyTasks',
    'makeMessage',
    'buildTopology',
    'createMessageBus',
    'parsePlanningResponse',
    'createPlanningState',
    'applyPlanningDecision',
  ]) {
    assert.equal(typeof svc[name], 'function', `${SERVICE}.${name} 必须是可调用的真实服务方法`)
  }

  // ---- 1. DAG 校验：正例、重复 id、自依赖、未知依赖、环、非数组依赖 ----
  const graph = [
    { id: 'load', artifact: 'raw' },
    { id: 'clean', dependsOn: ['load'], artifact: 'clean' },
    { id: 'stats', dependsOn: ['clean'], artifact: 'stats' },
    { id: 'plot', dependsOn: ['clean'], artifact: 'plot' },
  ]
  const snapshot = JSON.parse(JSON.stringify(graph))
  assert.equal(svc.validateTaskGraph(graph), true)
  assert.deepEqual(graph, snapshot, 'DAG 校验不得改写调用方节点')

  assert.throws(() => svc.validateTaskGraph([]), /non-empty/)
  assert.throws(
    () => svc.validateTaskGraph([{ id: 'a' }, { id: 'a' }]),
    /duplicate task id/,
  )
  assert.throws(
    () => svc.validateTaskGraph([{ id: 'a', dependsOn: ['a'] }]),
    /depends on itself/,
  )
  assert.throws(
    () => svc.validateTaskGraph([{ id: 'a', dependsOn: ['ghost'] }]),
    /unknown task ghost/,
  )
  assert.throws(
    () => svc.validateTaskGraph([
      { id: 'a', dependsOn: ['c'] },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['b'] },
    ]),
    /cycle/,
  )
  assert.throws(
    () => svc.validateTaskGraph([{ id: 'a', dependsOn: 'b' }]),
    /must be an array/,
  )

  // ---- 2. 依赖顺序、独立分支并行、超时、完成信号 ----
  let clock = 0
  const sched = svc.createScheduler(graph, { now: () => clock, timeoutMs: 1000 })
  assert.deepEqual(sched.nextBatch(), ['load'], '只有无依赖且缺产物的 load 可先调度')
  assert.equal(sched.isDone(), false)

  sched.start('load')
  clock = 400
  assert.deepEqual(sched.checkTimeouts(), [], '未到超时阈值的任务不得被清理')
  clock = 1600
  assert.deepEqual(sched.checkTimeouts(), ['load'], '超过 timeoutMs 的 running 任务必须被清理')
  assert.equal(sched.state.running.size, 0)
  assert.equal(sched.state.failed.get('load'), 'timeout')
  assert.deepEqual(sched.checkTimeouts(), [], '已清理的超时任务不得重复上报')

  // 超时只清理运行态；调用方仍可重试同一任务。
  sched.start('load')
  clock = 1700
  sched.complete('load')
  sched.markArtifact('load', 'raw-v1')
  assert.deepEqual(sched.nextBatch(), ['clean'], 'load 完成后才允许 clean')

  sched.start('clean')
  sched.complete('clean')
  sched.markArtifact('clean', 'clean-v1')
  const parallel = sched.nextBatch().slice().sort()
  assert.deepEqual(parallel, ['plot', 'stats'], 'clean 完成后 stats/plot 两个独立分支必须可同时调度')

  sched.start('stats')
  sched.start('plot')
  assert.deepEqual(sched.nextBatch(), [], 'running 任务不得重复返回')
  sched.complete('stats')
  sched.complete('plot')
  assert.equal(sched.isDone(), true, '全部节点完成必须被识别')

  // 产物复用：缺失产物才调度计算，已有产物直接完成。
  const reuse = svc.createScheduler([
    { id: 'a', artifact: 'A' },
    { id: 'b', dependsOn: ['a'], artifact: 'B' },
  ])
  reuse.markArtifact('a', 'cached-A')
  assert.deepEqual(reuse.nextBatch(), ['b'], '已有 A 产物时不得重新调度 a')
  assert.ok(reuse.state.completed.has('a'), '已有产物的 a 必须被直接视为完成')
  reuse.markArtifact('b', 'cached-B')
  assert.deepEqual(reuse.nextBatch(), [], 'B 产物已存在且依赖完成时这两个任务都不应再计算')
  assert.equal(reuse.isDone(), true)

  // readyTasks 本身必须尊重完成/运行/产物状态（独立于调度器的 nextBatch）。
  const state = {
    completed: new Set(['load']),
    running: new Set(['clean']),
    artifacts: new Map([['stats', 'cached-stats']]),
    force: new Set(),
  }
  assert.deepEqual(svc.readyTasks(graph, state), [], '完成/运行/已有产物的节点都不得进入 ready 集')

  // ---- 3. 类型化消息、拓扑过滤、FIFO、请求/响应类型、关闭清理 ----
  assert.deepEqual(
    [svc.responseTypeFor('TASK_REQUEST'), svc.responseTypeFor('CODE_REVIEW_REQUEST')],
    ['TASK_RESPONSE', 'CODE_REVIEW_RESPONSE'],
    '请求类型必须映射到对应的响应类型',
  )
  assert.equal(svc.responseTypeFor('TASK_RESPONSE'), null)
  assert.equal(svc.responseTypeFor('TIMEOUT'), null)

  assert.throws(
    () => svc.makeMessage({ sender: 'pi', type: 'NOT_A_TYPE', content: {}, targets: ['worker'] }),
    /unknown message type/,
  )
  assert.throws(
    () => svc.makeMessage({ sender: 'pi', type: 'TASK_REQUEST', content: {}, targets: [] }),
    /non-empty array/,
  )

  const topology = svc.buildTopology({
    pi: ['pi', 'worker'],
    worker: ['pi'],
    reviewer: ['pi'],
  })
  assert.ok(topology instanceof Map, 'buildTopology 必须返回真实有向图 Map')
  assert.ok(topology.get('pi').has('worker'))

  const illegal = svc.makeMessage({
    sender: 'worker',
    type: 'CODE_WRITING_RESPONSE',
    content: { ok: true },
    targets: ['reviewer'],
  })
  const rejectedRoute = svc.routeMessage(illegal)
  assert.equal(rejectedRoute.accepted.length, 0, '不在拓扑中的边必须被拒绝')
  assert.equal(rejectedRoute.rejected.length, 1)
  assert.equal(rejectedRoute.rejected[0].target, 'reviewer')

  const bus = svc.createMessageBus({ topology })
  const first = svc.makeMessage({ sender: 'pi', type: 'TASK_REQUEST', content: { n: 1 }, targets: ['worker'] })
  const second = svc.makeMessage({ sender: 'worker', type: 'TASK_RESPONSE', content: { n: 2 }, targets: ['pi'] })
  const selfPlanning = svc.makeMessage({ sender: 'pi', type: 'PLANNING_REQUEST', content: { n: 3 }, targets: ['pi', 'reviewer'] })

  assert.deepEqual(bus.enqueue(first), { accepted: 1, rejected: 0 })
  assert.deepEqual(bus.enqueue(second), { accepted: 1, rejected: 0 })
  assert.deepEqual(bus.enqueue(selfPlanning), { accepted: 1, rejected: 1 }, 'pi->pi 合法，pi->reviewer 必须被过滤')
  assert.equal(bus.size, 3, '只有被拓扑接受的目标才入队')
  assert.equal(bus.pendingCount, 2, '只有请求类型进入 pending；响应类型不另计')

  const drained = bus.drain()
  assert.deepEqual(drained.map(item => item.target), ['worker', 'pi', 'pi'], 'FIFO 顺序必须与入队顺序一致')
  assert.deepEqual(drained.map(item => item.message.id), [first.id, second.id, selfPlanning.id])
  assert.equal(bus.size, 0)

  const handlerSeen = []
  const bus2 = svc.createMessageBus({ topology })
  bus2.enqueue(first)
  bus2.enqueue(second)
  bus2.drain(item => handlerSeen.push(item.message.id))
  assert.deepEqual(handlerSeen, [first.id, second.id], 'drain(handler) 必须逐条、按 FIFO 调用')

  let timeoutNotice = 0
  const bus3 = svc.createMessageBus({ topology, onTimeout: () => { timeoutNotice += 1 } })
  bus3.enqueue(first)
  bus3.close()
  assert.equal(bus3.size, 0, 'close 必须清空队列')
  assert.equal(timeoutNotice, 1, 'close 必须发出一次超时/清理通知')
  assert.throws(() => bus3.enqueue(second), /closed/, 'close 后不得再入队')

  // ---- 4. 规划解析：JSON、代码块、嵌入文本、大小写、回退、未知动作 ----
  assert.deepEqual(
    svc.parsePlanningResponse(RAW_PLANS[0], ACTIONS),
    { action: 'clean', retractTo: null, reason: 'raw data loaded' },
  )
  const fenced = svc.parsePlanningResponse(
    '```json\n{"action":"stats","retract_to_action":"clean","reason":"fenced"}\n```',
    ACTIONS,
  )
  assert.equal(fenced.action, 'stats')
  assert.equal(fenced.retractTo, 'clean')
  assert.equal(fenced.reason, 'fenced')

  const embedded = svc.parsePlanningResponse('selected {"action":"CLEAN","reason":"case"} done', ACTIONS)
  assert.equal(embedded.action, 'clean', '大小写不敏感匹配必须返回规范动作名')
  assert.equal(embedded.reason, 'case')

  const fallback = svc.parsePlanningResponse('not json at all', ACTIONS)
  assert.equal(fallback.action, 'load', '解析失败必须回退到首个可用 Action Unit')
  assert.equal(fallback.retractTo, null)
  assert.match(fallback.reason, /fallback/i)

  const unknownAction = svc.parsePlanningResponse('{"action":"delete_everything","reason":"x"}', ACTIONS)
  assert.equal(unknownAction.action, 'load', '不可用动作必须回退，不得执行越界动作')
  assert.match(unknownAction.reason, /fallback/i)

  const noActions = svc.parsePlanningResponse('garbage', [])
  assert.equal(noActions.action, 'TASK_COMPLETED')
  assert.equal(noActions.retractTo, null)

  const completedPlan = svc.parsePlanningResponse(
    '{"action":"TASK_COMPLETED","reason":"all objectives met"}',
    ACTIONS,
  )
  assert.deepEqual(completedPlan, {
    action: 'TASK_COMPLETED',
    retractTo: null,
    reason: 'all objectives met',
  })

  // ---- 5. 规划状态机：前进、回退时恢复状态、历史保留、预算、终止 ----
  const p0 = svc.createPlanningState({ actions: [...ACTIONS], retractBudget: 2 })
  assert.equal(p0.retractUsed, 0)
  assert.equal(p0.current, null)
  assert.deepEqual(p0.steps, [])

  const p1 = svc.applyPlanningDecision(p0, { action: 'load' })
  const p2 = svc.applyPlanningDecision(p1, { action: 'clean' })
  const p3 = svc.applyPlanningDecision(p2, { action: 'stats' })
  assert.deepEqual(p3.steps.map(step => step.action), ['load', 'clean', 'stats'])
  assert.equal(p3.current, 'stats')
  assert.equal(p3.retractUsed, 0)
  assert.deepEqual(p0.steps, [], 'applyPlanningDecision 不得改写旧状态（不可变）')

  const p4 = svc.applyPlanningDecision(p3, { action: 'load', retractTo: 'clean' })
  assert.equal(p4.current, 'load')
  assert.equal(p4.retractUsed, 1)
  assert.deepEqual(
    p4.steps.map(step => step.action),
    ['load', 'load'],
    '回退到 clean 必须丢弃 clean 之后的 stats，并保留 clean 之前的 load 历史',
  )
  assert.equal(p4.steps[1].retractedFrom, 'clean', '回退步骤必须记录被回退到的动作')
  assert.equal(p3.steps.length, 3, '回退不得改写原状态历史')

  const p5 = svc.applyPlanningDecision(p4, { action: 'clean', retractTo: 'load' })
  assert.equal(p5.retractUsed, 2, '第二次回退必须消耗预算')
  assert.deepEqual(p5.steps.map(step => step.action), ['clean'])
  assert.throws(
    () => svc.applyPlanningDecision(p5, { action: 'load', retractTo: 'clean' }),
    /budget exhausted/,
    '超出回退预算必须拒绝',
  )
  assert.equal(p5.retractUsed, 2, '被拒绝的回退不得再消耗预算')

  assert.throws(
    () => svc.applyPlanningDecision(p1, { action: 'stats', retractTo: 'clean' }),
    /unknown step/,
    '回退目标必须是历史步骤',
  )
  assert.throws(
    () => svc.applyPlanningDecision(p1, { action: 'not_available' }),
    /not available/,
    '未知动作不得进入规划状态',
  )
  const done = svc.applyPlanningDecision(p5, { action: 'TASK_COMPLETED' })
  assert.equal(done.completed, true)
  assert.equal(done.current, null)
  const noop = svc.applyPlanningDecision(done, { action: 'load' })
  assert.equal(noop.completed, true)
  assert.equal(noop.current, null)
  assert.deepEqual(noop.steps, done.steps, '完成后不得再追加步骤')

  assert.throws(() => svc.createPlanningState({ actions: [] }), /actions required/)
  assert.throws(
    () => svc.createPlanningState({ actions: [...ACTIONS], retractBudget: -1 }),
    /non-negative integer/,
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration')
  assert.match(entryId, /^dsh-plugin:user\/added\/[0-9a-f]{24}$/)
  assert.equal(typeof runTask, 'function', '验收必须提供真实 runTask')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc.parsePlanningResponse === 'function', `真实 host 上必须存在 ${SERVICE} 服务`)
  assert.ok(
    ctx.agents && typeof ctx.agents.create === 'function' && typeof ctx.agents.resume === 'function',
    '原生 AgentFactory 必须保留（不能为了接入编排而替换或禁用 ctx.agents）',
  )

  // 先确认真实注册面，缺失时给出可操作证据，而不是让 runTask 在“模型看不到
  // 任何编排工具”的情况下空过。
  const names = toolNames(ctx)
  const definition = getTool(ctx, TOOL)
  assert.ok(
    definition && typeof definition.execute === 'function',
    `引导式规划必须注册为可执行的模型可见工具 ${TOOL}；当前可见工具: ${names.join(', ') || '(none)'}。` +
      '只提供未被调用的服务或静态提示不算真实接入。',
  )
  let schema = null
  try {
    schema = (ctx.tools.schemas() || []).find(item => item && item.name === TOOL) || null
  } catch {
    schema = null
  }
  assert.ok(schema, `${TOOL} 必须出现在模型可见 tools schema 中；当前可见: ${names.join(', ') || '(none)'}`)
  assert.equal(schema.parameters && schema.parameters.type, 'object', `${TOOL} 的参数必须是 object`)
  assert.ok(
    Array.isArray(schema.parameters.required) &&
      schema.parameters.required.includes('actions') &&
      schema.parameters.required.includes('response'),
    `${TOOL} 必须要求 actions 与 response 参数`,
  )
  assert.equal(
    schema.parameters.properties && schema.parameters.properties.actions && schema.parameters.properties.actions.type,
    'array',
  )
  assert.equal(
    schema.parameters.properties && schema.parameters.properties.response && schema.parameters.properties.response.type,
    'string',
  )

  // 独立计算期望决定：工具必须使用同一套真实服务算法，而不是回显参数。
  const expected = RAW_PLANS.map(raw => svc.parsePlanningResponse(raw, ACTIONS))
  assert.deepEqual(expected[0], { action: 'clean', retractTo: null, reason: 'raw data loaded' })
  assert.deepEqual(expected[1], {
    action: 'load',
    retractTo: 'clean',
    reason: 'stats cannot run on unclean data',
  })
  assert.equal(expected[2].action, 'load')
  assert.match(expected[2].reason, /fallback/i)

  const MARK = 'GENOMAS-GUIDED-PLANNING-INTEGRATION-2026-11-23'
  const result = await runTask({
    prompt: [
      MARK,
      'Use the genomas_plan tool at each decision point. First advance to clean,',
      'then retract to clean and go back to load because stats cannot run yet.',
      'Finally test the documented fallback with an unparseable planning response.',
    ].join(' '),
    responses: [
      { tool: TOOL, arguments: { actions: [...ACTIONS], response: RAW_PLANS[0] } },
      { tool: TOOL, arguments: { actions: [...ACTIONS], response: RAW_PLANS[1] } },
      { tool: TOOL, arguments: { actions: [...ACTIONS], response: RAW_PLANS[2] } },
      'synthetic guided-planning turn complete',
    ],
    before(agent) {
      assert.ok(agent, 'runTask 必须把真实 Agent 交给 before()')
      assert.ok(typeof agent.id === 'string' && agent.id.length > 0)
    },
  })

  const requests = Array.isArray(result && result.requests) ? result.requests : []
  const events = Array.isArray(result && result.events) ? result.events : []
  assert.ok(requests.length >= 4, '三次规划工具调用加最终回答必须产生至少四个真实模型请求')

  const firstRequest = requests[0]
  assert.ok(
    Array.isArray(firstRequest.tools) && firstRequest.tools.some(tool => tool && tool.name === TOOL),
    `第一个真实模型请求必须向模型暴露 ${TOOL}`,
  )
  assert.ok(
    firstRequest.messages.map(message => textOf(message.content)).join('\n').includes(MARK),
    '测试任务输入必须进入真实模型上下文',
  )

  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 3, '真实 Agent 回合必须执行三次规划工具调用')
  for (const call of calls) assert.equal(call.data.name, TOOL)

  const values = []
  for (const call of calls) {
    const settled = events.find(
      event =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId,
    )
    assert.ok(settled, `缺少 ${call.data.callId} 的真实工具结果`)
    assert.notEqual(settled.data.message.isError, true, '规划工具调用不得失败')
    const value = readToolValue(settled.data.message)
    assert.ok(value && typeof value === 'object', '规划工具结果必须是可解析的对象')
    values.push(value)
  }

  const [advance, retract, fallback] = values

  // 第一次：真实服务解析出 clean，且同一 Agent 会话的规划状态被初始化。
  assert.equal(advance.action, expected[0].action)
  assert.equal(advance.retractTo, expected[0].retractTo)
  assert.equal(advance.reason, expected[0].reason)
  assert.equal(advance.current, 'clean')
  assert.equal(advance.retractUsed, 0)
  assert.equal(advance.completed, false)
  assert.ok(Array.isArray(advance.steps) && advance.steps.length === 1)
  assert.equal(advance.steps[0].action, 'clean')

  // 第二次：回退到 clean 并恢复到 load；预算消耗一次，历史只剩 load。
  assert.equal(retract.action, expected[1].action)
  assert.equal(retract.retractTo, expected[1].retractTo)
  assert.equal(retract.reason, expected[1].reason)
  assert.equal(retract.current, 'load')
  assert.equal(retract.retractUsed, 1)
  assert.equal(retract.completed, false)
  assert.ok(Array.isArray(retract.steps) && retract.steps.length === 1)
  assert.equal(retract.steps[0].action, 'load')
  assert.equal(retract.steps[0].retractedFrom, 'clean')

  // 第三次：不可解析的响应必须走同一服务的回退，而不是报错或伪造动作。
  assert.equal(fallback.action, expected[2].action)
  assert.equal(fallback.retractTo, null)
  assert.equal(fallback.reason, expected[2].reason)
  assert.equal(fallback.current, 'load')
  assert.equal(fallback.retractUsed, 1, '解析回退不得消耗回退预算')
  assert.equal(fallback.completed, false)
  assert.ok(Array.isArray(fallback.steps) && fallback.steps.length === 2, '回退后再次前进必须保留历史')

  // 决定必须进入下一次真实模型请求，而不只是留在工具内部。
  const afterFirst = requests[1].messages.map(messageText).join('\n')
  assert.ok(afterFirst.includes('raw data loaded'), '第一次规划决定必须回到下一次模型请求')
  const afterSecond = requests[2].messages.map(messageText).join('\n')
  assert.ok(afterSecond.includes('stats cannot run on unclean data'), '回退决定必须回到下一次模型请求')

  // 最后一个请求必须各携带三条工具结果一次，模型才能看到完整的规划状态。
  const lastRequest = requests[requests.length - 1]
  const toolMessages = (lastRequest.messages || []).filter(message => message && message.role === 'tool')
  assert.equal(toolMessages.length, 3, '最后一个模型请求必须携带三次规划结果')
  const toolText = toolMessages.map(messageText).join('\n')
  assert.ok(toolText.includes('retractedFrom'), '模型必须看到回退记录')
  assert.ok(toolText.includes('fallback to first available action'), '模型必须看到真实解析回退原因')

  // 真实服务在回合后仍保留同一算法/契约；工具没有篡改服务导出。
  assert.equal(typeof svc.createPlanningState, 'function')
  assert.equal(typeof svc.applyPlanningDecision, 'function')
  assert.equal(ctx.reflect.get(SERVICE), svc, '真实服务实例必须是同一个')
}