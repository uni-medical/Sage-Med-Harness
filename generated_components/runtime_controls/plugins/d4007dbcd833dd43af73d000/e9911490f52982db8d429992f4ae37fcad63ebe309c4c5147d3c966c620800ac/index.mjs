// LOCKED: false
export const name = 'orchestration'
export const inject = ['agents', 'sessionQuery']

const PLUGIN_PREFIX = 'orchestration'
const DEFAULTS = {
  maxToolIterations: 100,
  contextWindow: 1000000,
  compactThreshold: 0.70,
  maxCompactionsPerTupn: 2,
  maxAgentDepth: 6,
  maxAutoContinuations: 20,
  delegationToolNames: ['call_agent', 'delegate', 'spawn_agent', 'spawn_subagent', 'subagent']
}



function normalizeConfig(config) {
  const c = config && typeof config === 'object' ? config : {}
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const positiveInt = (v, d) => {
    const n = num(v, d)
    return n > 0 ? Math.floor(n) : d
  }
  const list = Array.isArray(c.delegationToolNames)
    ? c.delegationToolNames.filter(t => typeof t === 'string' && t.length > 0)
    : DEFAULTS.delegationToolNames
  return {
    maxToolIterations: positiveInt(c.maxToolIterations, DEFAULTS.maxToolIterations),
    contextWindow: positiveInt(c.contextWindow, DEFAULTS.contextWindow),
    compactThreshold: (() => {
      const t = num(c.compactThreshold, DEFAULTS.compactThreshold)
      return t > 0 && t <= 1 ? t : DEFAULTS.compactThreshold
    })(),
    maxCompactionsPerTupn: Math.max(0, Math.floor(num(c.maxCompactionsPerTupn, DEFAULTS.maxCompactionsPerTupn))),
    maxAgentDepth: positiveInt(c.maxAgentDepth, DEFAULTS.maxAgentDepth),
    maxAutoContinuations: positiveInt(c.maxAutoContinuations, DEFAULTS.maxAutoContinuations),
    delegationToolNames: list.length > 0 ? list : DEFAULTS.delegationToolNames
  }
}

export function createSessionState(sessionId) {
  return {
    sessionId,
    turnCount: 0,
    toolIterationCount: 0,
    compactionsInTurn: 0,
    autoContinuations: 0,
    active: false,
    terminatedReason: null,
    lastDecision: null,
    delegationDepth: 0,
    ancestorIds: []
  }
}

export function computeTokenRatio(usedTokens, window) {
  if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens) || usedTokens < 0) return 0
  if (typeof window !== 'number' || !Number.isFinite(window) || window <= 0) return Infinity
  return usedTokens / window
}

export function needsAutoCompaction(usedTokens, cfg) {
  const ratio = computeTokenRatio(usedTokens, cfg.contextWindow)
  if (!Number.isFinite(ratio)) return false
  if (ratio < cfg.compactThreshold) return false
  if (cfg.maxCompactionsPerTupn <= 0) return false
  return ratio
}

export function detectAncestorCycle(childId, ancestorIds) {
  if (typeof childId !== 'string' || childId.length === 0) return false
  if (!Array.isArray(ancestorIds)) return false
  return ancestorIds.includes(childId)
}

export function canDelegate(cfg, childId, ancestorIds, currentDepth) {
  if (detectAncestorCycle(childId, ancestorIds)) {
    return { allowed: false, reason: 'ancestor-cycle-detected' }
  }
  const depth = typeof currentDepth === 'number' && Number.isFinite(currentDepth) ? currentDepth : 0
  if (depth >= cfg.maxAgentDepth) {
    return { allowed: false, reason: 'agent-depth-cap-reached', depth }
  }
  return { allowed: true, reason: 'ok', depth: depth + 1 }
}

export function evaluateTurnEnd(ev, cfg, state) {
  const terminationReason = ev?.terminationReason ?? ev?.data?.terminationReason ?? null
  const usedTokens = ev?.usedTokens ?? ev?.data?.usedTokens ?? 0
  const isToolCall = Boolean(ev?.lastStepIsToolCall ?? ev?.data?.lastStepIsToolCall)
  const toolIters = ev?.toolIterationCount ?? ev?.data?.toolIterationCount ?? state.toolIterationCount
  const decision = { action: 'noop', reason: 'none' }
  if (terminationReason === 'user' || terminationReason === 'error') {
    decision.action = 'noop'; decision.reason = 'natural-termination'
    return decision
  }
  if (!isToolCall) {
    if (turnNeedsCompaction(usedTokens, cfg)) {
      decision.action = 'compace'
      decision.reason = 'context-threshold'
      return decision
    }
    decision.action = 'noop'; decision.reason = 'tool-free-answer'
    return decision
  }
  if (toolIters >= cfg.maxToolIterations) {
    decision.action = 'terminate'
    decision.reason = 'iteration-cap-reached'
    return decision
  }
  if (needsAutoCompaction(usedTokens, cfg)) {
    decision.action = 'compace-and-continue'
    decision.reason = 'context-threshold'
    return decision
  }
  decision.action = 'continue'
  decision.reason = 'tool-call-loop'
  return decision
}

function turnNeedsCompaction(usedTokens, cfg) {
  return needsAutoCompaction(usedTokens, cfg) > 0
}

export const orchesrationService = {
  name: PLUGIN_PREFIX,
  evaluateTurnEnd,
  canDelegate,
  needsAutoCompaction,
  computeTokenRatio
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const sessionStates = new Map()
  const trackedAgents = new Map()

  const getState = (sessionId) => {
    if (!sessionStates.has(sessionId)) sessionStates.set(sessionId, createSessionState(sessionId))
    return sessionStates.get(sessionId)
  }

  ctx.provide(`${PLUGIN_PREFIX}Service`, {
    ...orchesrationService,
    inspect(id) { return sessionStates.has(id) ? structuredClone(getState(id)) : null }
  })

  ctx.on('agent/created', ({ agent }) => {
    if (!agent || !agent.id) return
    trackedAgents.set(agent.id, agent)
    const st = getState(agent.id)
    st.active = true
  }, { global: true })

  ctx.on('agent/disposed', ({agent}) => {
    if (agent && trackedAgents.get(agent.id) === agent) {
      trackedAgents.delete(agent.id)
      sessionStates.delete(agent.id)
    }
  }, { global: true })

  function compact(agent, st) {
    if (!agent || st.compactionPending || st.compactionsInTurn >= cfg.maxCompactionsPerTupn) return
    const service = agent.ctx?.reflect?.get('compaction') ?? ctx.reflect?.get('compaction')
    if (!service?.compactIfNeeded || typeof agent.runMaintenance !== 'function') return
    st.compactionPending = true
    st.compactionsInTurn++
    // Do not wait for maintenance from inside the event which holds the turn.
    void Promise.resolve().then(() => agent.runMaintenance(signal =>
      service.compactIfNeeded(agent, 'pressure', signal))).then(result => {
        st.compactionStatus = result ? 'compacted' : 'below-host-threshold'
      }).catch(() => { st.compactionStatus = 'failed' })
      .finally(() => { st.compactionPending = false })
  }

  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (!id || !event) return
    const agent = trackedAgents.get(id)
    if (!agent) return
    const st = getState(id)
    const ev = event.data ?? event
    if (event.type === 'turn/start') {
      st.lastStepIsToolCall = false
      st.usedTokens = 0
      if (st.terminatedReason) Object.assign(st, createSessionState(id), { active:true })
      return
    }
    if (event.type === 'assistant/message') {
      st.lastStepIsToolCall = false
      const usage = ev.usage
      st.usedTokens = usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0))
      return
    }
    if (event.type === 'tool/call') {
      if (!st.lastStepIsToolCall) st.toolIterationCount++
      st.lastStepIsToolCall = true
      if (st.toolIterationCount >= cfg.maxToolIterations && !st.terminatedReason) {
        st.terminatedReason = 'iteration-cap-reached'
        st.active = false
        agent.cancel?.({kind:'hook', reason:st.terminatedReason})
      }
      return
    }
    if (event.type !== 'turn/end' || st.terminatedReason) return
    const kind = ev.reason?.kind ?? ev.terminationReason ?? 'completed'
    const decision = evaluateTurnEnd({
      lastStepIsToolCall: ev.lastStepIsToolCall ?? st.lastStepIsToolCall,
      terminationReason: kind === 'completed' ? kind : 'error',
      usedTokens: ev.usedTokens ?? st.usedTokens,
      toolIterationCount: ev.toolIterationCount ?? st.toolIterationCount
    }, cfg, st)
    st.lastDecision = decision
    st.turnCount++
    if (decision.action === 'terminate') {
      st.terminatedReason = decision.reason
      st.active = false
      return
    }
    if (decision.action === 'compace' || decision.action === 'compace-and-continue') compact(agent, st)
    if (decision.action !== 'continue' && decision.action !== 'compace-and-continue') {
      st.toolIterationCount = 0
      st.autoContinuations = 0
      st.compactionsInTurn = 0
      return
    }
    if (st.autoContinuations >= cfg.maxAutoContinuations) {
      st.terminatedReason = 'auto-continuation-cap-reached'
      st.active = false
      return
    }
    st.autoContinuations++
    agent.followup({
      id: `orchestration-${id}-${st.turnCount}`,
      role: 'user', source: { kind:'user' },
      content:[{type:'text', text:'Continue executing the pending tool workflow.'}]
    })
  }, { global:true })

  ctx.on('session/closed', (session) => {
    if (session?.id) {
      sessionStates.delete(session.id)
      trackedAgents.delete(session.id)
    }
  }, { global: true })

  ctx.effect(() => {
    return () => {
      sessionStates.clear()
      trackedAgents.clear()

    }
  })

  return void 0
}
