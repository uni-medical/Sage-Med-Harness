// LOCKED: false
export const name = 'agentmd-branch-on-interpreter-return'
export const inject = ['agents']

/** 从映射项取受控工具名 */
function pickNames(entry) {
  if (typeof entry === 'string' && entry.trim()) return [entry.trim()]
  if (entry && typeof entry.name === 'string' && entry.name.trim()) return [entry.name.trim()]
  if (Array.isArray(entry)) return entry.flatMap(pickNames)
  return []
}

/** 归一化 config.interpreterTools，返回受控名数组（去重） */
export function resolveInterpreterTools(config) {
  const raw = config?.interpreterTools
  const names = [...new Set(pickNames(raw))]
  return names
}

/** 解析 tool/call 载荷：name / callId / 已解码 arguments */
export function parseToolCall(eventData) {
  if (!eventData || typeof eventData !== 'object') return null
  const callId = typeof eventData.callId === 'string' && eventData.callId ? eventData.callId : null
  const name = typeof eventData.name === 'string' ? eventData.name : null
  if (!callId || !name) return null
  let args = eventData.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = null }
  }
  return { callId, name, args: args ?? null }
}

/** 解析 tool/result 载荷：toolCallId / content / isError */
export function parseToolResult(eventData) {
  const msg = eventData?.message ?? eventData
  if (!msg || typeof msg !== 'object') return null
  const toolCallId = typeof msg.toolCallId === 'string' && msg.toolCallId ? msg.toolCallId : null
  if (!toolCallId) return null
  let content = msg.content
  if (Array.isArray(content)) {
    content = content.map((c) => (c && typeof c === 'object' && typeof c.text === 'string' ? c.text : String(c))).join('\n')
  } else if (content !== undefined && content !== null) {
    content = typeof content === 'string' ? content : JSON.stringify(content)
  } else {
    content = ''
  }
  return { toolCallId, content, isError: msg.isError === true }
}

export function apply(ctx, config = {}) {
  const controlled = new Set(resolveInterpreterTools(config))
  const normalizeMax = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 1)
  let maxAutoTurns = normalizeMax(config?.maxAutoFollowups)
  /** sessionId -> { calls, autoCount, autoPending, pendingTask, turnActive } */
  const states = new Map()
  const activeAgents = new Map()

  const getState = (sid) => {
    let st = states.get(sid)
    if (!st) {
      st = {
        calls: new Map(),
        autoCount: 0,
        autoPending: false,
        pendingTask: null,
        turnActive: false,
      }
      states.set(sid, st)
    }
    return st
  }

  const resolveAgent = (sid) => {
    const known = activeAgents.get(sid)
    if (known) return known
    const get = ctx.agents?.get
    return typeof get === 'function' ? (get.call(ctx.agents, sid) ?? null) : null
  }

  const enqueue = (session, task) => {
    const agent = resolveAgent(session?.id)
    if (!agent || typeof agent.followup !== 'function') return false
    const text = task.kind === 'retry'
      ? `前一次受控解释器调用（${task.tool}，callId=${task.callId}）返回错误：${task.error}。请依据该错误信息，重新生成并提交另一段用于同一计算器的代码。`
      : `受控解释器调用（${task.tool}，callId=${task.callId}）已返回：${task.output}。请结合本次会话的整段交互历史，汇总为一段风险计算结果。`
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    })
    return true
  }

  const rollback = (st) => {
    st.autoCount = Math.max(0, st.autoCount - 1)
    st.autoPending = false
  }

  const flushPending = (sid, st) => {
    if (!st || !st.pendingTask) return false
    const task = st.pendingTask
    st.pendingTask = null
    const ok = enqueue({ id: sid }, task)
    if (!ok) rollback(st)
    return ok
  }

  const scheduleTask = (session, sid, st, task) => {
    if (!task || !controlled.has(task.tool)) return false
    if (st.autoCount >= maxAutoTurns) return false
    if (st.pendingTask) return false
    st.autoCount += 1
    st.autoPending = true
    st.pendingTask = task
    if (!st.turnActive) return flushPending(sid, st)
    return true
  }

  const dispatchReturn = (session, payload) => {
    const sid = session?.id
    if (!sid || !payload || typeof payload !== 'object') return false
    if (typeof payload.tool !== 'string' || !controlled.has(payload.tool)) return false
    const isError = payload.isError === true
    const content = payload.content == null ? '' : String(payload.content)
    const st = getState(sid)
    return scheduleTask(session, sid, st, {
      kind: isError ? 'retry' : 'summary',
      tool: payload.tool,
      callId: typeof payload.callId === 'string' ? payload.callId : '',
      error: isError ? content : undefined,
      output: isError ? undefined : content,
    })
  }

  const collectIds = (payload, maybeAgent) => {
    const out = []
    const pushObj = (obj) => {
      if (!obj) return
      if (typeof obj === 'string') { out.push(obj); return }
      if (typeof obj !== 'object') return
      if (obj.agent && typeof obj.agent === 'object' && typeof obj.agent.id === 'string') out.push(obj.agent.id)
      if (typeof obj.id === 'string') out.push(obj.id)
      if (obj.session && typeof obj.session === 'object' && typeof obj.session.id === 'string') out.push(obj.session.id)
      if (typeof obj.sessionId === 'string') out.push(obj.sessionId)
      if (typeof obj.agentId === 'string') out.push(obj.agentId)
    }
    pushObj(payload)
    pushObj(maybeAgent)
    return out
  }

  const flushForAgentEvent = (payload, maybeAgent) => {
    for (const sid of collectIds(payload, maybeAgent)) {
      const st = states.get(sid)
      if (st && st.pendingTask) return flushPending(sid, st)
    }
    return false
  }

  const handleSessionEvent = (session, event) => {
    const sid = session?.id
    if (!sid || !event || typeof event !== 'object') return false
    if (event.type === 'tool/call') {
      const call = parseToolCall(event.data)
      if (!call || !controlled.has(call.name)) return false
      const st = getState(sid)
      st.turnActive = true
      st.calls.set(call.callId, { name: call.name, args: call.args })
      if (st.calls.size > 64) st.calls.delete(st.calls.keys().next().value)
      return false
    }
    if (event.type === 'tool/result') {
      const st = states.get(sid)
      if (!st) return false
      const res = parseToolResult(event.data)
      if (!res) return false
      const call = st.calls.get(res.toolCallId)
      if (!call) return false
      st.calls.delete(res.toolCallId)
      st.turnActive = true
      return scheduleTask(session, sid, st, {
        kind: res.isError ? 'retry' : 'summary',
        tool: call.name,
        callId: res.toolCallId,
        error: res.isError ? res.content : undefined,
        output: res.isError ? undefined : res.content,
      })
    }
    if (event.type === 'turn/start') {
      const existing = states.get(sid)
      if (!existing && controlled.size === 0) return false
      const st = getState(sid)
      if (st.autoPending) st.autoPending = false
      else st.autoCount = 0
      st.turnActive = true
      return false
    }
    if (event.type === 'turn/end') {
      const st = states.get(sid)
      if (!st) return false
      st.turnActive = false
      if (st.pendingTask) flushPending(sid, st)
      return false
    }
    if (typeof event.type === 'string' && /request/i.test(event.type)) {
      const st = states.get(sid)
      if (st && st.pendingTask) return flushPending(sid, st)
    }
    return false
  }

  const configure = (options = {}) => {
    const previous = { interpreterTools: [...controlled], maxAutoFollowups: maxAutoTurns }
    if (options?.interpreterTools !== undefined) {
      controlled.clear()
      for (const name of resolveInterpreterTools(options)) controlled.add(name)
    }
    if (options?.maxAutoFollowups !== undefined) {
      maxAutoTurns = normalizeMax(options.maxAutoFollowups)
    }
    states.clear()
    return previous
  }

  ctx.provide('agentmdBranchOrchestrator', { configure, dispatchReturn })

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    if (agent?.id) activeAgents.set(agent.id, agent)
  }, { global: true })

  ctx.on('session/event', (session, event) => { handleSessionEvent(session, event) }, { global: true })

  ctx.on('agent/turn-stopping', (payload, maybeAgent) => { flushForAgentEvent(payload, maybeAgent) }, { global: true })

  ctx.on('agent/disposed', (payload) => {
    const aid = payload?.agent?.id
    if (aid) {
      activeAgents.delete(aid)
      states.delete(aid)
    }
  }, { global: true })

  ctx.effect(() => () => {
    states.clear()
    activeAgents.clear()
  })
}
