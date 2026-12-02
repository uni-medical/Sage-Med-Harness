// LOCKED: false
// 独立行为验收：orchestration 角色（replaces @deepseek-ai/dsh-agent-loop）。
//
// 论文依据：DoctorAgent 的 O-T-A-C 回合控制（§3.1，Fig.1/22）：
//   Observe 判定孩子回应类型；Think 依据已用策略选下一个 ABA 策略（四段 CoT，
//   禁止重复策略）；Act 用策略专属模板生成原子行为；Correct 只保留与所选策略
//   一致的片段；Pause 终止回合；Instruction 之后强制 Pause（禁止指令堆叠）。
//
// 本文件只用公开宿主契约取证：
//   runtimeCheck：真实 agents.create/get/dispose、真实 session、SDK Agent 表面、
//     “唤醒但无可认领输入”的空回合必须开合并结束真实 turn（不请求模型）。
//   integrationCheck：runTask 驱动真实 Agent 回合，核对 O-T-A-C 决策进入模型
//     可见上下文、Correct 丢弃未选片段并回写、Pause 守卫不再请求模型、
//     Unresponsive 分支切换调度，以及原生 turn/step/request 生命周期与回放头。
//
// 不导入旧条目源码，不依赖旧 Entry/version 哈希，不构造假 ctx 或假服务。

const COT_STAGES = [
  'contextual-anchoring',
  'intra-turn-state-tracking',
  'clinical-rule-application',
  'action-planning',
]

const DIRECTIVE_MARKER = 'OTAC orchestration directive'

const segmentText = (segments) => JSON.stringify({segments})

/**
 * 本检查使用的全部输入数据，预检脚本独立读取同一份事实。
 * taskA：Relevant（相关回应）→ 先强化后指令，Instruction 后强制 Pause。
 * taskB：Unresponsive（无回应）→ 辅助分支，与 A 的策略族不同。
 */
export const FIXTURES = {
  taskA: {
    prompt: '（主题：水果）孩子说：「苹果」。请用 O-T-A-C 回合制继续引导。',
    topic: '水果',
    responseType: 'Relevant',
    expectedStrategies: ['Reinforcement', 'Instruction'],
    // 每一步：保留片段（所选策略）与应被 Correct 丢弃的片段（其它策略）。
    segments: [
      [
        {strategy: 'Reinforcement', text: '太棒了，你找到了苹果！'},
        {strategy: 'Instruction', text: '它是什么颜色的？'},
      ],
      [
        {strategy: 'Instruction', text: '它是红色还是绿色？'},
        {strategy: 'Reinforcement', text: '你又一次做得很好！'},
      ],
    ],
    kept: ['太棒了，你找到了苹果！', '它是红色还是绿色？'],
    dropped: ['它是什么颜色的？', '你又一次做得很好！'],
    decoy: segmentText([{strategy: 'Pause', text: '我先等你回答。'}]),
    decoyMarker: '我先等你回答',
    expectedRequests: 2,
  },
  taskB: {
    prompt: '（主题：水果）孩子低着头，没有给出任何回答。',
    topic: '水果',
    responseType: 'Unresponsive',
    expectedStrategies: ['Half-Assistance', 'Full-Assistance'],
    segments: [
      [
        {strategy: 'Half-Assistance', text: '是不是红色的水果呀？'},
        {strategy: 'Full-Assistance', text: '跟我一起说：苹果。'},
      ],
      [
        {strategy: 'Full-Assistance', text: '现在跟我说：苹果是红色的。'},
        {strategy: 'Half-Assistance', text: '想一想起红色的水果。'},
      ],
    ],
    kept: ['是不是红色的水果呀？', '现在跟我说：苹果是红色的。'],
    dropped: ['跟我一起说：苹果。', '想一想起红色的水果。'],
    decoy: segmentText([{strategy: 'Pause', text: '我先等你。'}]),
    decoyMarker: '我先等你',
    expectedRequests: 2,
  },
}

const SUPPORTED = ['Instruction', 'Other', 'Full-Assistance', 'Half-Assistance', 'Reinforcement', 'Pause']
const TERMINAL = 'Pause'
const GUARDED = 'Instruction'
const MAX_STEPS = 5

const textOfMessage = (message) => {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}

/** 只拼接所选请求中 messages[].content 的文本块（不递归对象字符串）。 */
const requestText = (request) => (Array.isArray(request?.messages) ? request.messages : [])
  .map(textOfMessage)
  .join('\n')

/** 当前步骤指令是会话中最后一段 directive（同一回合每次决策都会追加）。 */
const currentDirective = (text) => {
  const parts = String(text).split(DIRECTIVE_MARKER)
  return parts.length > 1 ? parts[parts.length - 1] : ''
}

const strategyOf = (directive) => /Current strategy: ([A-Za-z-]+)/.exec(directive)?.[1] ?? ''
const usedStrategiesOf = (directive) => /usedStrategies=(\[[^\]]*\])/.exec(directive)?.[1] ?? ''
const stepOf = (directive) => Number(/Step (\d+) of this turn/.exec(directive)?.[1] ?? 0)
const actTemplateOf = (directive) => {
  const match = /Act template:\s*([^\n]+)/.exec(directive)
  return match ? match[1].trim() : ''
}

const assistantTexts = (events) => events
  .filter((event) => event?.type === 'assistant/message')
  .map((event) => textOfMessage(event?.data?.message))

const userTexts = (events) => events
  .filter((event) => event?.type === 'user/message')
  .map((event) => textOfMessage(event?.data)) // user/message 的 data 就是 UserMessage

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const withTimeout = (promise, ms, message) => {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '条目 id 缺失：无法确认检查对象')
  assert.equal(role, 'orchestration', `该条目必须以 orchestration 角色替换原生 Agent 循环，实际 role=${String(role)}`)

  const agents = ctx.agents
  assert.ok(agents && typeof agents === 'object', '真实 ctx.agents 注册表不可用')
  for (const method of ['create', 'get', 'list', 'resume']) {
    assert.equal(typeof agents[method], 'function', `真实 agents.${method} 缺失：条目未接入宿主注册表`)
  }

  const created = []
  const disposed = []
  const pickId = (payload) => payload?.agent?.id ?? payload?.id ?? payload?.agentId
  const offCreated = ctx.on('agent/created', (payload) => {
    const id = pickId(payload)
    if (typeof id === 'string') created.push(id)
  }, {global: true})
  const offDisposed = ctx.on('agent/disposed', (payload) => {
    const id = pickId(payload)
    if (typeof id === 'string') disposed.push(id)
  }, {global: true})

  const sessionId = 'review-otac-' + globalThis.crypto.randomUUID()

  let handle
  try {
    handle = await agents.create({sessionId, meta: {cwd: process.cwd()}})
    assert.ok(handle && handle.agent && typeof handle.dispose === 'function',
      'AgentFactory 必须以 {agent, dispose} 返回真实句柄（SDK AgentHandle）')
    const agent = handle.agent

    // 1) 真实身份、真实 session 与注册表发布。
    assert.equal(agent.id, sessionId, 'Agent.id 必须与会话 id 一致')
    assert.ok(agent.session && agent.session.id === sessionId, 'Agent 必须拥有真实 session')
    assert.equal(typeof agent.session.append, 'function', '真实 session 必须可追加事件')
    assert.equal(typeof agent.session.deriveMessages, 'function', '真实 session 必须能派生模型消息')
    assert.equal(agents.get(sessionId), agent, 'created Agent 必须登记在真实 agents 注册表中')
    assert.ok(created.includes(sessionId), 'agent/created 未宣告新 Agent：生命周期未接入宿主')
    assert.ok(['idle', 'running'].includes(agent.status), `Agent 生命周期状态非法：${String(agent.status)}`)
    assert.equal(agent.status, 'idle', '新建且无输入的 Agent 应处于 idle')

    // 1b) 真实注册表唯一性（负例）：同一 sessionId 不得被创建两次或顶替。
    let duplicateError
    try {
      await agents.create({sessionId, meta: {cwd: process.cwd()}})
    } catch (error) {
      duplicateError = error
    }
    assert.ok(duplicateError, '重复 sessionId 的 agents.create 未被拒绝（注册表唯一性约束缺失）')
    assert.equal(agents.get(sessionId), agent, '重复创建后注册表中的 Agent 被顶替：唯一性约束失效')

    // 2) SDK Agent 表面契约（替换原生循环必须完整实现，不能只给自定义 run）。
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', `AgentFactory 缺少 agent.${method}`)
    }
    assert.ok(agent.ctx && typeof agent.ctx === 'object', 'Agent 缺少 scoped ctx')
    assert.ok(agent.options && typeof agent.options === 'object', 'Agent 缺少 options')
    assert.ok(Array.isArray(agent.inbox?.nextTurn) && Array.isArray(agent.inbox?.nextStep), 'Agent 必须暴露两路输入队列')
    for (const method of ['append', 'prepend', 'replace', 'remove', 'splice', 'clear']) {
      assert.equal(typeof agent.inbox[method], 'function', `Agent inbox 缺少 ${method}`)
    }

    // 3) 真实 systemPrompt 服务在 agent 作用域可用（O-T-A-C 系统提示来源）。
    const assembly = await agent.ctx.systemPrompt.assemble({})
    assert.ok(assembly && Array.isArray(assembly.sections), 'agent 作用域的真实 systemPrompt.assemble 未返回 sections')

    // 4) 真实 model 选择：写入后 current 必须反映。
    const selection = {provider: 'review-probe', model: 'review-probe'}
    agent.model.select(selection)
    assert.deepEqual(agent.model.current(), selection, 'model.select 后 current() 未反映真实选择')

    // 5) 真实 inbox 队列语义（两路输入 + 移除/清空）。
    const probe = {id: 'review-inbox-' + globalThis.crypto.randomUUID(), role: 'user', content: [{type: 'text', text: 'review inbox probe'}], source: {kind: 'user'}}
    agent.inbox.append('next-turn', probe)
    assert.ok(agent.inbox.nextTurn.some((message) => message?.id === probe.id), 'inbox.append 未写入 next-turn 真实队列')
    const removed = agent.inbox.remove(probe.id)
    assert.equal(removed?.id, probe.id, 'inbox.remove 未返回被移除消息')
    assert.equal(agent.inbox.nextTurn.some((message) => message?.id === probe.id), false, 'inbox.remove 后消息仍在队列')
    const stepProbe = {...probe, id: probe.id + '-step'}
    agent.inbox.append('next-step', stepProbe)
    assert.ok(agent.inbox.nextStep.some((message) => message?.id === stepProbe.id), 'inbox.append 未写入 next-step 真实队列')
    agent.inbox.clear()
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'inbox.clear 未清空真实队列')

    // 6) 维护通道真实执行并回流结果。
    const maintenanceResult = await agent.runMaintenance(async () => 'review-maintenance-ok')
    assert.equal(maintenanceResult, 'review-maintenance-ok', 'runMaintenance 未返回维护回调结果')
    await agent.whenIdle()
    assert.equal(agent.status, 'idle', '维护结束后 Agent 未回到 idle')

    // 7) 空回合驱动：真实宿主直接 followup 唤醒，输入在 step 前被移除，
    //    仍必须开合一个真实 turn，且不得发起模型请求（原生 wakeup 契约）。
    //    通过真实 SDK 入口调用（而非嵌在 maintenance 中），与宿主探针的驱动顺序一致。
    const agentEvents = []
    const stopAgentEvents = agent.ctx.on('session/event', (session, event) => {
      if (session?.id === agent.id) agentEvents.push(event)
    }, {global: true})
    const wake = {
      id: 'review-wake-' + globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{type: 'text', text: 'review empty turn'}],
      source: {kind: 'user'},
    }
    agent.followup(wake)
    agent.inbox.remove(wake.id)
    assert.equal(agent.inbox.nextTurn.some((message) => message?.id === wake.id), false, 'inbox.remove 未在 step 前移除唤醒输入')
    await withTimeout(agent.whenIdle(), 10000, '空回合未在 10s 内结算（唤醒没有被驱动）')
    stopAgentEvents?.()
    const types = agentEvents.map((event) => event?.type)
    assert.ok(types.includes('turn/start'), '唤醒驱空后没有真实 turn/start：空回合未驱动宿主回合')
    assert.ok(types.includes('turn/end'), '空回合没有真实 turn/end')
    const end = [...agentEvents].reverse().find((event) => event?.type === 'turn/end')
    assert.equal(end?.data?.reason?.kind, 'completed', `空回合结束原因不是 completed：${JSON.stringify(end?.data)}`)
    assert.equal(types.includes('step/start'), false, '空回合仍打开了 step（应静默结束）')
    assert.equal(types.includes('assistant/message'), false, '空回合仍产生 assistant 消息')
    assert.equal(types.includes('request/header'), false, '空回合不应发起模型请求')
    assert.equal(agent.status, 'idle', '空回合结算后 Agent 未回到 idle')

    // 8) dispose：真实摘除并从注册表消失。
    await handle.dispose()
    handle = undefined
    assert.equal(agents.get(sessionId), undefined, 'dispose 后 Agent 仍留在真实 agents 注册表')
    for (let index = 0; index < 20 && !disposed.includes(sessionId); index += 1) await sleep(10)
    assert.ok(disposed.includes(sessionId), '未观察到 agent/disposed 事件：销毁未接入宿主生命周期')
  } finally {
    if (handle && typeof handle.dispose === 'function') {
      try { await handle.dispose() } catch { /* 不掩盖原始断言错误 */ }
    }
    offCreated?.()
    offDisposed?.()
  }
}

/** 每个任务共用的生命周期与回放取证。 */
async function assertTaskLifecycle(ctx, assert, agent, task, events) {
  const label = task === FIXTURES.taskA ? '任务 A' : '任务 B'
  const typeCount = (type) => events.filter((event) => event?.type === type).length

  assert.equal(typeCount('turn/start'), 1, `${label}：应只有 1 个真实 turn/start`)
  const ends = events.filter((event) => event?.type === 'turn/end')
  assert.equal(ends.length, 1, `${label}：真实回合未以单个 turn/end 结束`)
  assert.equal(ends[0]?.data?.reason?.kind, 'completed', `${label}：真实回合结束原因不是 completed`)

  // 原生 step 生命周期：每个 Act 一步，step/start 必须先于对应 step/end。
  const starts = events.filter((event) => event?.type === 'step/start')
  const stepEnds = events.filter((event) => event?.type === 'step/end')
  assert.equal(starts.length, task.expectedRequests, `${label}：step/start 数量应等于 Act 次数 ${task.expectedRequests}，实际 ${starts.length}`)
  assert.equal(stepEnds.length, task.expectedRequests, `${label}：step/end 数量应等于 Act 次数 ${task.expectedRequests}，实际 ${stepEnds.length}`)
  const indexOf = (predicate) => events.findIndex(predicate)
  for (let step = 1; step <= task.expectedRequests; step += 1) {
    const startAt = indexOf((event) => event?.type === 'step/start' && event?.data?.step === step)
    const endAt = indexOf((event) => event?.type === 'step/end' && event?.data?.step === step)
    assert.ok(startAt >= 0, `${label}：缺少 step ${step} 的 step/start`)
    assert.ok(endAt > startAt, `${label}：step ${step} 的 step/end 不在 start 之后`)
    assert.equal(events[startAt]?.data?.turn, ends[0]?.data?.turn, `${label}：step ${step} 不属于当前回合`)
  }
  assert.equal(typeCount('assistant/message'), task.expectedRequests,
    `${label}：assistant 消息数量应等于 Act 次数（Correct 回写）`)
  assert.ok(assistantTexts(events).every((text) => text.trim() !== ''), `${label}：存在空 assistant 消息`)

  // 真实用户输入与原生请求回放头（DSH 会话存储契约：request/header 标记一次模型请求）。
  const users = userTexts(events)
  assert.ok(users.some((text) => text.includes(task.topic ?? '')), `${label}：没有真实 user/message 承载任务输入`)
  const headers = events.filter((event) => event?.type === 'request/header')
  assert.ok(headers.length >= 1,
    `${label}：模型请求没有原生 request/header 事件，会话无法按 DSH 存储契约回放（旧失败记录："integration model turns must have native request headers"）`)
  assert.equal(events.filter((event) => event?.type === 'request/header' && !event?.data).length, 0,
    `${label}：request/header 事件缺少 data`)

  // 用真实 sessionQuery 读回持久化事件，核对与实时事件一致（异步接口）。
  const snapshot = await ctx.sessionQuery.readSession(agent.id)
  assert.ok(snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0, `${label}：sessionQuery.readSession 未返回真实会话事件`)
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.events)), snapshot.events, `${label}：会话事件不能无损 JSON 往返`)
  const storedTypes = snapshot.events.map((event) => event?.type)
  assert.ok(storedTypes.includes('turn/start') && storedTypes.includes('turn/end'), `${label}：读回的会话缺少回合边界`)
  assert.ok(storedTypes.includes('request/header'), `${label}：读回的会话缺少原生 request/header`)
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '条目 id 缺失：无法确认检查对象')
  assert.equal(role, 'orchestration', `该条目必须以 orchestration 角色替换原生 Agent 循环，实际 role=${String(role)}`)
  assert.equal(typeof runTask, 'function', '缺少 runTask：无法在真实 Profile 中驱动真实 Agent 回合')

  const agents = ctx.agents
  assert.ok(agents && typeof agents.get === 'function', '真实 agents 注册表不可用')

  const runOne = async (fixture, label) => {
    const responses = [
      ...fixture.segments.map((segments) => segmentText(segments)),
      fixture.decoy, // 只用于断言“Pause 后不得再请求”；正常实现不会消费它。
    ]
    assert.ok(responses.length <= 256, `${label}：确定性响应序列超过宿主上限`)
    let branch = ''

    const before = (agent) => {
      assert.ok(agent?.session?.id, `${label}：runTask 未提供真实 session`)
      assert.equal(agents.get(agent.id), agent, `${label}：Agent 未登记在真实 agents 注册表`)
      assert.equal(agent.status, 'idle', `${label}：投递输入前 Agent 应处于 idle`)
    }

    const after = async (agent, {requests = [], events = []} = {}) => {
      assert.equal(requests.length, fixture.expectedRequests,
        `${label}：一个回合应产生 ${fixture.expectedRequests} 次真实模型请求（Pause 终止且 Instruction 后强制 Pause），实际 ${requests.length}`)
      const texts = requests.map(requestText)
      assert.notEqual(texts[0], texts[1], `${label}：两次请求上下文相同，决策没有推进回合状态`)

      const directives = texts.map(currentDirective)
      assert.ok(directives[0].length > 0, `${label}：第一次请求没有 O-T-A-C 指令（机制未进入模型可见上下文）`)
      assert.ok(directives[1].length > 0, `${label}：第二次请求没有当前步骤的 O-T-A-C 指令`)

      for (const [index, directive] of directives.entries()) {
        const step = index + 1
        assert.equal(stepOf(directive), step, `${label}：第 ${step} 次请求的指令步骤序号错误`)
        for (const stage of COT_STAGES) {
          assert.ok(directive.includes(stage), `${label}：第 ${step} 步 Think 缺少 CoT 阶段 ${stage}`)
        }
        assert.ok(/responseType=/.test(directive), `${label}：第 ${step} 步缺少 Observe 的回应判定`)
        assert.ok(directive.includes('doNotRepeat=true') && directive.includes('terminalStrategy=Pause'),
          `${label}：第 ${step} 步缺少禁止重复策略 / Pause 终止的回合状态`)
      }

      // Observe：真实孩子原话、回应类型与主题进入模型请求。
      assert.ok(directives[0].includes(fixture.prompt.includes('苹果') ? '苹果' : '低着头'),
        `${label}：Observe 未把孩子原话带入模型可见上下文`)
      assert.ok(new RegExp(`responseType=${fixture.responseType}`).test(directives[0]),
        `${label}：模型上下文未标注 Observe 的 ${fixture.responseType} 判定`)
      assert.ok(directives[0].includes(`topic=${JSON.stringify(fixture.topic)}`),
        `${label}：Observe 未带入真实主题`)

      // Think：策略调度与回合内状态（论文 §3.1.2 的 πpast 与终止规则）。
      const strategies = directives.map(strategyOf)
      assert.deepEqual(strategies, fixture.expectedStrategies,
        `${label}：策略调度序列不符；实际 ${JSON.stringify(strategies)}`)
      assert.equal(new Set(strategies).size, strategies.length, `${label}：同一回合重复使用策略（违反 πpast 约束）`)
      assert.equal(strategies.includes(TERMINAL), false, `${label}：Pause 被当作行为策略执行`)
      assert.equal(usedStrategiesOf(directives[0]), '[]', `${label}：第一步之前不应已有已用策略`)
      assert.equal(usedStrategiesOf(directives[1]), JSON.stringify([strategies[0]]),
        `${label}：回合内已用策略未进入第二次请求（无法避免重复策略）`)
      assert.ok(/afterInstructionForcePause=true/.test(directives[0]),
        `${label}：Instruction 后强制 Pause 的约束未进入模型上下文`)

      // Act：策略专属模板必须随策略变化。
      const templates = directives.map(actTemplateOf)
      assert.ok(templates.every((template) => template.length > 0), `${label}：未把所选策略的 Act 模板写入模型上下文`)
      assert.notEqual(templates[0], templates[1], `${label}：Act 模板未随策略改变（策略化提示缺失）`)

      // Correct：只保留所选策略片段，其它片段不得进入会话或后续上下文。
      const replies = assistantTexts(events)
      assert.equal(replies.length, fixture.expectedRequests, `${label}：assistant 消息数量应等于 Act 次数`)
      for (let index = 0; index < fixture.expectedRequests; index += 1) {
        assert.ok(replies[index].includes(fixture.kept[index]),
          `${label}：第 ${index + 1} 条回复丢失所选策略片段（Correct 过度过滤）`)
        assert.equal(replies[index].includes(fixture.dropped[index]), false,
          `${label}：第 ${index + 1} 条回复保留了非所选策略片段（Correct 未过滤）`)
      }
      assert.ok(texts[1].includes(fixture.kept[0]),
        `${label}：Correct 后的上一步行为未回写到后续模型上下文`)
      assert.equal(texts[1].includes(fixture.dropped[0]), false,
        `${label}：被 Correct 丢弃的文本仍进入后续模型上下文`)

      // 终止：Pause 后不得再请求模型，也不得把 Pause 文本当输出。
      assert.equal(texts.some((text) => text.includes(fixture.decoyMarker)), false,
        `${label}：Pause 之后仍在请求模型（回合未终止）`)
      assert.equal(replies.some((text) => text.includes(fixture.decoyMarker)), false,
        `${label}：Pause 文本被当作行为输出`)

      await assertTaskLifecycle(ctx, assert, agent, fixture, events)
      branch = strategyOf(directives[0])
      assert.ok(branch.length > 0, `${label}：模型上下文中没有可读的策略决策`)
      return branch
    }

    const result = await runTask({prompt: fixture.prompt, responses, before, after})
    branch = branch || ''
    return {requests: result.requests, events: result.events}
  }

  const a = await runOne(FIXTURES.taskA, '任务 A')
  const b = await runOne(FIXTURES.taskB, '任务 B')

  // 机制输入（孩子回应类型）必须改变真实调度，而不是固定模板输出。
  const strategyA = strategyOf(currentDirective(requestText(a.requests[0])))
  const strategyB = strategyOf(currentDirective(requestText(b.requests[0])))
  assert.notEqual(strategyA, strategyB,
    '任务 A/B：不同孩子回应得到同一策略决策，Observe→Think 未驱动真实行为')
  const planA = a.requests.map((request) => strategyOf(currentDirective(requestText(request))))
  const planB = b.requests.map((request) => strategyOf(currentDirective(requestText(request))))
  assert.deepEqual(planA, FIXTURES.taskA.expectedStrategies, '任务 A：真实请求序列与声明的 O-T-A-C 计划不符')
  assert.deepEqual(planB, FIXTURES.taskB.expectedStrategies, '任务 B：真实请求序列与声明的 O-T-A-C 计划不符')
  assert.ok(planA.every((strategy) => SUPPORTED.includes(strategy)), '任务 A：出现论文策略集之外的策略')
  assert.ok(planB.every((strategy) => SUPPORTED.includes(strategy)), '任务 B：出现论文策略集之外的策略')
  assert.ok(planA.length <= MAX_STEPS && planB.length <= MAX_STEPS, 'ACT 预算超出控制器上限')
  assert.equal(planA[planA.length - 1], GUARDED, '任务 A：Instruction 之后没有按约束终止')
}