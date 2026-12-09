// LOCKED: false
/**
 * 独立验收：Popper 序贯证伪编排器（替换 @deepseek-ai/dsh-agent-loop）。
 *
 * 依据论文的每回合外层循环（设计 h0/h1 → 相关性门控 → 执行取单个 p 值 →
 * 失败重试/失败集 → e=κ·p^(κ-1) 累乘 → 累计 E≥1/α 或 maxTests 停止 → 汇总）
 * 与本 Entry 声明的 AgentFactory 契约，在真实 DSH Profile 中核对：
 * 1) native SDK 的 create/resume 返回完整 Agent，已登记宿主注册表，可真实唤醒并
 *    在入队消息被移除时仍打开/结束一个空回合；
 * 2) 一次真实用户回合确实经过模型请求，且序贯证伪的 p 值、累计 e-value 与停止
 *    原因出现在持久会话事件中，而不是只入队或只做静态提示。
 *
 * 不导入旧实现、不构造 fake ctx、不调用真实模型服务；模型响应由宿主注入。
 */

function agentMessage(text, id) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function within(value, ms, label) {
  let timer
  return Promise.race([
    value,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function eventTypes(events) {
  return events.map((event) => event.type)
}

function assertAgentShape(assert, agent, sessionId, registry) {
  assert.equal(agent.id, sessionId, 'Agent 身份必须与创建时的 sessionId 一致')
  assert.ok(agent.session && agent.session.id === sessionId, 'Agent 必须持有同身份的实时 Session')
  assert.equal(typeof agent.session.append, 'function', 'Agent.session 必须是真实可追加的 Session')
  assert.equal(typeof agent.session.header?.cwd, 'string', 'Session 头必须保留真实 cwd')
  for (const name of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof agent[name], 'function', 'Agent 缺少 SDK 方法 ' + name)
  }
  assert.ok(agent.ctx && typeof agent.ctx === 'object', 'Agent 必须暴露 agent-scoped ctx')
  assert.ok(agent.options && typeof agent.options === 'object', 'Agent 必须暴露实时 options')
  assert.ok(agent.model && typeof agent.model === 'object', 'Agent 必须暴露实时 model')
  assert.ok(agent.inbox && Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep), 'Agent 必须暴露 next-turn/next-step 收件箱')
  assert.ok(['idle', 'running'].includes(agent.status), 'Agent 必须处于合法生命周期状态')
  assert.equal(registry.get(sessionId)?.id, sessionId, 'Agent 必须发布到宿主注册表，可由 ctx.agents.get 取回')
}

/** runtime：真实 create/resume、唤醒、空回合与注册表生命周期。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'orchestration', '本检查只适用于 orchestration 机制')
  assert.equal(typeof entryId, 'string', '检查必须收到当前 Entry 身份')
  assert.match(entryId, /^dsh-plugin:user\/added\//, '必须检查当前生态 Entry，而非旧版本入口')
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', '真实 Profile 必须提供 ctx.agents.create')
  assert.ok(typeof ctx.agents.resume === 'function', '真实 Profile 必须提供 ctx.agents.resume')

  const cwd = process.cwd()
  const sessionId = 'popper-check-' + globalThis.crypto.randomUUID()
  const created = await ctx.agents.create({ sessionId, meta: { cwd } })
  assert.ok(created && typeof created.dispose === 'function', 'AgentFactory 必须返回 {agent, dispose}')
  assertAgentShape(assert, created.agent, sessionId, ctx.agents)
  assert.equal(created.agent.status, 'idle', '新创建的 Agent 应处于 idle')
  const agent = created.agent

  // 1) followup / steer 必须真实进入两条收件箱，cancel 后收敛到 idle 并清空。
  const turnId = globalThis.crypto.randomUUID()
  const steerId = globalThis.crypto.randomUUID()
  await agent.runMaintenance(async () => {
    agent.followup(agentMessage('检查后续回合唤醒', turnId))
    assert.ok(agent.inbox.nextTurn.some((message) => message.id === turnId), 'followup 必须把消息放进 next-turn 收件箱并唤醒')
    agent.steer(agentMessage('检查步内引导', steerId))
    assert.ok(agent.inbox.nextStep.some((message) => message.id === steerId), 'steer 必须把消息放进 next-step 收件箱')
    agent.cancel({ kind: 'user' })
  })
  await within(agent.whenIdle(), 15000, 'followup/steer 唤醒后未收敛到 idle')
  assert.equal(agent.status, 'idle', 'cancel 后 Agent 必须回到 idle')
  assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0, 'cancel 必须清空待处理输入')

  // 2) 真实宿主回合协议：唤醒后在消息被移除时仍打开并以 completed 结束回合。
  const events = []
  const stop = agent.ctx.on('session/event', (session, event) => {
    if (session.id === sessionId) events.push(event)
  }, { global: true })
  try {
    const wakeId = globalThis.crypto.randomUUID()
    agent.followup(agentMessage('该消息会在步前被移除，用于空回合协议', wakeId))
    const removed = agent.inbox.remove(wakeId)
    assert.equal(removed, true, 'followup 入队的消息必须可被原生收件箱移除')
    await within(agent.whenIdle(), 15000, '空回合未结束')
  } finally {
    stop()
  }
  assert.ok(eventTypes(events).includes('turn/start'), 'followup 唤醒必须发布 turn/start')
  assert.ok(eventTypes(events).includes('turn/end'), '空回合必须发布 turn/end')
  const end = events.findLast((event) => event.type === 'turn/end')
  assert.equal(end?.data?.reason?.kind, 'completed', '空回合必须以 completed 结束，不能只入队不驱动')

  await created.dispose()
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose 必须把 Agent 从宿主注册表移除')

  // 3) resume 必须加载同一持久会话，而不是新建另一个身份。
  const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
  try {
    assert.ok(resumed && typeof resumed.dispose === 'function', 'resume 必须返回 {agent, dispose}')
    assertAgentShape(assert, resumed.agent, sessionId, ctx.agents)
    assert.ok(resumed.agent.session.log.some((event) => event.type === 'turn/start'), 'resume 必须恢复持久会话中的回合历史')
  } finally {
    await resumed.dispose()
  }
  assert.equal(ctx.agents.get(sessionId), undefined, 'resume 句柄 dispose 后必须从注册表移除')
}

/** integration：确定性模型响应驱动一次真实 Agent 回合，核对序贯证伪证据。 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'orchestration', '本检查只适用于 orchestration 机制')
  assert.equal(typeof runTask, 'function', '集成检查必须使用宿主 runTask')

  const hypothesis = '假设：血清乳酸水平升高与脓毒症患者 28 天死亡率增加相关。'
  // 每一步的确定性响应同时提供设计字段与 p 值，兼容“设计→执行”分步或合并解析；
  // 提示词本身不出现 H0/p-value 等术语，以证明这些内容由机制而非用户输入带入模型上下文。
  const response = JSON.stringify({
    name: 'lactate-mortality-falsification',
    description: '按入院乳酸水平分层，比较 28 天死亡率，使用两比例检验。',
    nullHypothesis: 'H0：血清乳酸水平与脓毒症患者 28 天死亡率无关。',
    altHypothesis: 'H1：血清乳酸水平升高与脓毒症患者 28 天死亡率增加相关。',
    alternateHypothesis: 'H1：血清乳酸水平升高与脓毒症患者 28 天死亡率增加相关。',
    experiment: '比较高低乳酸组的 28 天死亡率。',
    relevance: 0.95,
    relevanceScore: 0.95,
    pValue: 0.0125,
    p: 0.0125,
    p_value: 0.0125,
    evidence: 'p-value: 0.0125',
  })
  const responses = Array.from({ length: 16 }, () => response)

  const result = await runTask({
    prompt: hypothesis,
    responses,
    before(agent) {
      assert.equal(agent.id, agent.session.id, '集成任务必须运行在真实 Agent 上')
      assert.equal(typeof agent.session.header?.cwd, 'string', '集成任务必须有真实工作目录')
      assert.equal(typeof agent.session.append, 'function', '集成任务必须有真实 Session')
    },
    after(agent, task) {
      assert.ok(task.requests.length > 0, '序贯证伪回合必须产生真实模型请求')
      assert.equal(agent.status, 'idle', '回合结束后 Agent 必须回到 idle')

      const payloads = agent.session.log.map((event) => JSON.stringify(event.data)).join('\n')
      const eventNames = agent.session.log.map((event) => event.type)

      // 逐轮证据：真实会话里必须出现单个 p 值、累计 e-value 与停止原因。
      assert.match(payloads, /p-?value|"p"\s*:/i, '会话必须记录执行阶段返回的 p 值')
      assert.match(payloads, /cumulative|e-?value|evalue/i, '会话必须记录 p→e 校准后的累计证据')
      assert.match(payloads, /evidence-threshold|budget-exhausted/i, '会话必须记录按 1/α 或 maxTests 的停止原因')
      assert.ok(eventNames.includes('turn/start') && eventNames.includes('turn/end'), '集成回合必须有完整 turn 边界')

      const numbers = []
      const collect = (value, key = '') => {
        if (typeof value === 'number') numbers.push([key, value])
        else if (Array.isArray(value)) value.forEach((item, index) => collect(item, key + '[' + index + ']'))
        else if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) collect(item, name)
      }
      for (const event of agent.session.log) collect(event.data)
      const cumulative = numbers.filter(([key, value]) => /cumulative/i.test(key) && value >= 10)
      assert.ok(cumulative.length > 0, '累计 e-value 必须达到 1/α（α=0.1 时为 10）后才停止')
    },
  })

  // 请求侧证据：机制的 h0/h1 与 p-value 协议必须进入模型实际收到的上下文。
  const requestText = result.requests
    .flatMap((request) => request.messages)
    .map((message) => JSON.stringify(message.content))
    .join('\n')
  assert.ok(requestText.includes('血清乳酸'), '真实用户假设必须进入模型上下文')
  assert.match(requestText, /null\s*hypothes|H0/i, '设计阶段必须把零假设要求带入模型请求')
  assert.match(requestText, /p-?value/i, '执行阶段必须把 p 值回报协议带入模型请求')
}