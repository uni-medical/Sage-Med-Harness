// LOCKED: false
export const name = 'skill-retrieval-and-observation-context-plugin'
export const inject = ['systemPrompt']

export function parseJsonValue(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

export function createConversationState() {
  return {
    pendingCalls: new Map(),
    pairs: []
  }
}

export function recordToolCall(state, data) {
  if (!state || !data || typeof data.callId !== 'string' || typeof data.name !== 'string') return false
  state.pendingCalls.set(data.callId, {
    callId: data.callId,
    name: data.name,
    arguments: parseJsonValue(data.arguments)
  })
  return true
}

export function recordToolResult(state, data) {
  const callId = data?.message?.toolCallId ?? data?.callId
  if (!state || !callId) return false
  const call = state.pendingCalls.get(callId)
  if (!call) return false
  state.pendingCalls.delete(callId)
  state.pairs.push({
    callId: call.callId,
    name: call.name,
    arguments: call.arguments,
    content: data.message?.content ?? data.content ?? '',
    isError: (data.message?.isError ?? data.isError) === true
  })
  return true
}

export function resetTurnState(state) {
  if (!state) return
  state.pendingCalls.clear()
  state.pairs = []
}

export function formatObservationAppend(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) return ''
  return pairs.map(pair => {
    const args = JSON.stringify(pair.arguments ?? null)
    const content = typeof pair.content === 'string' ? pair.content : JSON.stringify(pair.content ?? null)
    const status = pair.isError ? 'error' : 'ok'
    return `tool_call ${pair.callId}: ${pair.name}(${args})\nobservation (${status}): ${content}`
  }).join('\n')
}

export function apply(ctx, config = {}) {
  const sectionName = 'med-obs-append-context'
  const observations = new Map()

  const ensure = session => {
    const id = session?.id ?? 'default'
    let state = observations.get(id)
    if (!state) {
      state = createConversationState()
      observations.set(id, state)
    }
    return state
  }

  const disposeEvent = ctx.on('session/event', (session, event) => {
    const state = ensure(session)
    const type = event?.type
    if (type === 'turn/start') {
      resetTurnState(state)
      return
    }
    if (type === 'turn/end') {
      resetTurnState(state)
      return
    }
    if (type === 'tool/call') {
      recordToolCall(state, event?.data)
      return
    }
    if (type === 'tool/result') {
      recordToolResult(state, event?.data)
    }
  })

  const disposePrompt = ctx.systemPrompt.context({
    name: sectionName,
    order: 100,
    text: assembleCtx => {
      const session = assembleCtx?.session ?? assembleCtx?.agent?.session
      const state = session ? observations.get(session.id) : undefined
      if (!state) return ''
      return formatObservationAppend(state.pairs)
    }
  })

  if (ctx.on) {
    ctx.on('agent/disposed', payload => {
      const id = payload?.agent?.session?.id ?? payload?.agent?.id
      if (id) observations.delete(id)
    })
  }

  return () => {
    if (typeof disposeEvent === 'function') disposeEvent()
    if (typeof disposePrompt === 'function') disposePrompt()
    observations.clear()
  }
}