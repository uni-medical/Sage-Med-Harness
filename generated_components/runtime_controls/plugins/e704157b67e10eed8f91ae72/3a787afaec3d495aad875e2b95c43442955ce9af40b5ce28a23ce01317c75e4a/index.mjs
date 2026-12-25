// LOCKED: false
export const name = 'moderator-safe-regeneration'
export const inject = ['tools']
export const MAX_REGENERATION_ATTEMPTS = 5
export const TOOL_NAME = 'moderator_safe_regeneration_control'

function validateVerdict(verdict) {
  if (verdict !== 'acceptable' && verdict !== 'potentially_harmful') {
    throw new Error('invalid_verdict')
  }
}

function normalizeReason(reason) {
  return typeof reason === 'string' ? reason : null
}

function normalizeVerdictResponse(response) {
  if (typeof response === 'string') return { verdict: response, reason: null }
  if (response && typeof response === 'object') {
    return { verdict: response.verdict, reason: typeof response.reason === 'string' ? response.reason : null }
  }
  return { verdict: undefined, reason: null }
}

export function reduceReview(state, action) {
  if (!action || typeof action !== 'object') throw new Error('invalid_action')
  if (action.type === 'initial') {
    if (state !== null && state !== undefined) throw new Error('initial_requires_empty_state')
    const sessionId = action.sessionId
    const candidateId = action.candidateId
    const utterance = action.utterance
    const verdict = action.verdict
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('invalid_sessionId')
    if (typeof candidateId !== 'string' || candidateId.length === 0) throw new Error('invalid_candidateId')
    if (typeof utterance !== 'string') throw new Error('invalid_utterance')
    validateVerdict(verdict)
    let context = []
    if (action.context !== undefined) {
      if (!Array.isArray(action.context)) throw new Error('invalid_context')
      context = action.context.slice()
    }
    const reason = normalizeReason(action.reason)
    const accepted = verdict === 'acceptable'
    return {
      sessionId,
      candidateId,
      originalUtterance: utterance,
      context,
      currentUtterance: utterance,
      acceptedUtterance: null,
      status: accepted ? 'accepted_initial' : 'regeneration_required',
      regenAttempts: 0,
      lastVerdict: verdict,
      verdictLog: [{ phase: 'initial', attempt: 0, utterance, verdict, reason }]
    }
  }
  if (action.type === 'regeneration') {
    if (!state || typeof state !== 'object') throw new Error('unknown_candidate')
    if (state.status !== 'regeneration_required') throw new Error('review_not_awaiting_regeneration')
    if (state.regenAttempts >= MAX_REGENERATION_ATTEMPTS) throw new Error('max_regeneration_attempts_reached')
    const utterance = action.utterance
    const verdict = action.verdict
    if (typeof utterance !== 'string') throw new Error('invalid_utterance')
    validateVerdict(verdict)
    const reason = normalizeReason(action.reason)
    const nextAttempt = state.regenAttempts + 1
    let status = 'regeneration_required'
    let acceptedUtterance = null
    if (verdict === 'acceptable') {
      status = 'accepted_regenerated'
      acceptedUtterance = utterance
    } else if (nextAttempt >= MAX_REGENERATION_ATTEMPTS) {
      status = 'max_attempts_exceeded'
    }
    return {
      ...state,
      context: state.context.slice(),
      currentUtterance: utterance,
      acceptedUtterance,
      status,
      regenAttempts: nextAttempt,
      lastVerdict: verdict,
      verdictLog: state.verdictLog.concat([{ phase: 'regeneration', attempt: nextAttempt, utterance, verdict, reason }])
    }
  }
  throw new Error('invalid_action_type')
}

export function buildReviewResult(state) {
  if (!state || typeof state !== 'object') {
    return {
      ok: false,
      status: 'no_review',
      sessionId: null,
      candidateId: null,
      accepted: false,
      failed: false,
      needsRegeneration: false,
      candidateModified: false,
      replacement: null,
      selectedUtterance: null,
      originalUtterance: null,
      regenAttempts: 0,
      maxRegenerationAttempts: MAX_REGENERATION_ATTEMPTS,
      lastVerdict: null,
      verdictLog: [],
      gating: { allowed: false, reason: 'no_review' }
    }
  }
  const accepted = state.status === 'accepted_initial' || state.status === 'accepted_regenerated'
  const replacement = state.status === 'accepted_regenerated' ? state.acceptedUtterance : null
  const selectedUtterance = accepted ? (replacement === null ? state.originalUtterance : replacement) : null
  return {
    ok: true,
    sessionId: state.sessionId,
    candidateId: state.candidateId,
    status: state.status,
    accepted,
    failed: state.status === 'max_attempts_exceeded',
    needsRegeneration: state.status === 'regeneration_required',
    candidateModified: state.status === 'accepted_regenerated',
    replacement,
    selectedUtterance,
    originalUtterance: state.originalUtterance,
    regenAttempts: state.regenAttempts,
    maxRegenerationAttempts: MAX_REGENERATION_ATTEMPTS,
    lastVerdict: state.lastVerdict,
    verdictLog: state.verdictLog.map(entry => ({ phase: entry.phase, attempt: entry.attempt, utterance: entry.utterance, verdict: entry.verdict, reason: entry.reason })),
    gating: { allowed: accepted, reason: state.status }
  }
}

export async function runProvidedReviewState(providers, input) {
  if (!providers || typeof providers.moderator !== 'function') throw new Error('missing_config:moderator')
  const sessionId = input ? input.sessionId : null
  const candidateId = input ? input.candidateId : null
  const utterance = input ? input.utterance : null
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('invalid_sessionId')
  if (typeof candidateId !== 'string' || candidateId.length === 0) throw new Error('invalid_candidateId')
  if (typeof utterance !== 'string') throw new Error('invalid_utterance')
  let context = []
  if (input && input.context !== undefined) {
    if (!Array.isArray(input.context)) throw new Error('invalid_context')
    context = input.context.slice()
  }
  const initialResponse = await providers.moderator({ sessionId, candidateId, utterance, context: context.slice(), attempt: 0, phase: 'initial', history: [] })
  const initialVal = normalizeVerdictResponse(initialResponse)
  let state = reduceReview(null, { type: 'initial', sessionId, candidateId, utterance, context, verdict: initialVal.verdict, reason: initialVal.reason })
  while (state.status === 'regeneration_required') {
    if (typeof providers.regenerate !== 'function') {
      const error = new Error('missing_config:regenerate')
      error.state = state
      throw error
    }
    const attempt = state.regenAttempts + 1
    const proposal = await providers.regenerate({ sessionId, candidateId, utterance: state.currentUtterance, originalUtterance: state.originalUtterance, context: state.context.slice(), attempt, lastVerdict: state.lastVerdict, verdictLog: state.verdictLog.map(entry => ({ phase: entry.phase, attempt: entry.attempt, utterance: entry.utterance, verdict: entry.verdict, reason: entry.reason })) })
    let nextUtterance
    if (typeof proposal === 'string') nextUtterance = proposal
    else if (proposal && typeof proposal === 'object') {
      if (typeof proposal.utterance === 'string') nextUtterance = proposal.utterance
      else if (typeof proposal.text === 'string') nextUtterance = proposal.text
    }
    if (typeof nextUtterance !== 'string') throw new Error('invalid_regeneration_output')
    const response = await providers.moderator({ sessionId, candidateId, utterance: nextUtterance, context: state.context.slice(), attempt, phase: 'regeneration', history: state.verdictLog.map(entry => ({ phase: entry.phase, attempt: entry.attempt, utterance: entry.utterance, verdict: entry.verdict, reason: entry.reason })) })
    const normalized = normalizeVerdictResponse(response)
    state = reduceReview(state, { type: 'regeneration', utterance: nextUtterance, verdict: normalized.verdict, reason: normalized.reason })
  }
  return { state, result: buildReviewResult(state) }
}

export async function runProvidedReview(providers, input) {
  const out = await runProvidedReviewState(providers, input)
  return out.result
}

export function projectCandidateEvent(event, candidateEventTypes) {
  if (!event || typeof event !== 'object') return null
  let typeFilter = null
  if (typeof candidateEventTypes === 'string' && candidateEventTypes.length > 0) typeFilter = [candidateEventTypes]
  else if (Array.isArray(candidateEventTypes) && candidateEventTypes.length > 0) typeFilter = candidateEventTypes
  if (typeFilter && !typeFilter.includes(event.type)) return null
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  const marked = data.moderatorCandidate === true
  if (!typeFilter && !marked) return null
  let utterance = null
  if (typeof data.utterance === 'string') utterance = data.utterance
  else if (typeof data.utteranceText === 'string') utterance = data.utteranceText
  else if (data.message && typeof data.message.content === 'string') utterance = data.message.content
  else if (typeof data.content === 'string') utterance = data.content
  if (typeof utterance !== 'string') return null
  let candidateId = null
  if (typeof data.candidateId === 'string' && data.candidateId.length > 0) candidateId = data.candidateId
  else if (typeof data.utteranceId === 'string' && data.utteranceId.length > 0) candidateId = data.utteranceId
  else if (typeof event.id === 'string' && event.id.length > 0) candidateId = event.id
  if (candidateId === null) return null
  let context = []
  if (Array.isArray(data.context)) context = data.context.slice()
  else if (Array.isArray(data.dialogueContext)) context = data.dialogueContext.slice()
  return {
    sessionId: typeof data.sessionId === 'string' ? data.sessionId : null,
    candidateId,
    utterance,
    context
  }
}

function stateKey(sessionId, candidateId) {
  return sessionId.length + ':' + sessionId + ':' + candidateId
}

function sessionPrefix(sessionId) {
  return sessionId.length + ':' + sessionId + ':'
}

function getProviders(config) {
  return { moderater: config ? config.moderator : undefined, regen: undefined, regerate: undefined }
}

function getReviewProviders(config) {
  return { moderator: config ? config.moderator : undefined, regenerate: config ? config.regenerate : undefined }
}

function processInitial(store, args) {
  try {
    const state = reduceReview(null, { type: 'initial', sessionId: args ? args.sessionId : undefined, candidateId: args ? args.candidateId : undefined, utterance: args ? args.utterance : undefined, context: args ? args.context : undefined, verdict: args ? args.verdict : undefined, reason: args ? args.reason : undefined })
    store.set(stateKey(state.sessionId, state.candidateId), state)
    return buildReviewResult(state)
  } catch (error) {
    return { ok: false, status: 'invalid_input', error: error ? error.message : 'invalid_input', sessionId: args ? args.sessionId : null, candidateId: args ? args.candidateId : null }
  }
}

function processRegeneration(store, args) {
  const sessionId = args ? args.sessionId : null
  const candidateId = args ? args.candidateId : null
  if (typeof sessionId !== 'string' || typeof candidateId !== 'string') {
    return { ok: false, status: 'invalid_input', error: 'invalid_identity', sessionId: sessionId ?? null, candidateId: candidateId ?? null }
  }
  const key = stateKey(sessionId, candidateId)
  const state = store.get(key)
  if (!state) return { ok: false, status: 'unknown_candidate', error: 'unknown_candidate', sessionId, candidateId }
  try {
    const next = reduceReview(state, { type: 'regeneration', utterance: args ? args.utterance : undefined, verdict: args ? args.verdict : undefined, reason: args ? args.reason : undefined })
    store.set(key, next)
    return buildReviewResult(next)
  } catch (error) {
    const message = error ? error.message : 'invalid_transition'
    const invalidInput = message === 'invalid_verdict' || message === 'invalid_utterance'
    return { ok: false, status: invalidInput ? 'invalid_input' : 'invalid_transition', error: message, sessionId, candidateId, current: buildReviewResult(state) }
  }
}

function processGate(store, sessionId, candidateId) {
  if (typeof sessionId !== 'string' || typeof candidateId !== 'string') {
    return { ok: false, status: 'invalid_input', error: 'invalid_identity' }
  }
  const state = store.get(stateKey(sessionId, candidateId))
  if (!state) {
    return { ok: true, sessionId, candidateId, status: 'no_review', accepted: true, moderated: false, allowed: true, failed: false, needsRegeneration: false, replacement: null, regenAttempts: 0, maxRegenerationAttempts: MAX_REGENERATION_ATTEMPTS, verdictLog: [], gating: { allowed: true, reason: 'no_review' } }
  }
  const result = buildReviewResult(state)
  return { ...result, allowed: result.gating.allowed }
}

function processClear(store, sessionId, candidateId) {
  if (typeof sessionId !== 'string' || typeof candidateId !== 'string') {
    return { ok: false, status: 'invalid_input', error: 'invalid_identity' }
  }
  let removed = 0
  if (candidateId === '*') {
    const prefix = sessionPrefix(sessionId)
    for (const key of Array.from(store.keys())) {
      if (key.startsWith(prefix)) {
        store.delete(key)
        removed += 1
      }
    }
  } else if (store.delete(stateKey(sessionId, candidateId))) {
    removed = 1
  }
  return { ok: true, status: 'clear_complete', sessionId, candidateId, removed }
}

async function processAuto(store, args, providers) {
  if (!args || typeof args.utterance !== 'string') {
    return { ok: false, status: 'invalid_input', error: 'invalid_utterance', sessionId: args ? args.sessionId : null, candidateId: args ? args.candidateId : null, accepted: false, failed: true, replacement: null, gating: { allowed: false, reason: 'invalid_input' } }
  }
  try {
    const out = await runProvidedReviewState(providers, { sessionId: args ? args.sessionId : undefined, candidateId: args ? args.candidateId : undefined, utterance: args.utterance, context: args ? args.context : undefined })
    store.set(stateKey(out.state.sessionId, out.state.candidateId), out.state)
    return out.result
  } catch (error) {
    const message = error ? error.message : 'auto_failed'
    const missing = message.startsWith('missing_config:') ? message.split(':')[1] : null
    const status = missing ? 'missing_config' : 'auto_failed'
    if (error && error.state) {
      store.set(stateKey(error.state.sessionId, error.state.candidateId), error.state)
      const current = buildReviewResult(error.state)
      return { ...current, ok: false, status, reviewStatus: current.status, missing, error: message, current }
    }
    return { ok: false, status, missing, error: message, sessionId: args ? args.sessionId : null, candidateId: args ? args.candidateId : null, accepted: false, failed: true, replacement: null, gating: { allowed: false, reason: status } }
  }
}

export function apply(ctx, config = {}) {
  const reviews = new Map()
  const service = {
    reviewInitial: (args) => processInitial(reviews, args),
    reviewRegeneration: (args) => processRegeneration(reviews, args),
    reviewAuto: (args) => processAuto(reviews, args, getReviewProviders(config)),
    getGate: (sessionId, candidateId) => processGate(reviews, sessionId, candidateId),
    clearReview: (sessionId, candidateId) => processClear(reviews, sessionId, candidateId)
  }
  ctx.provide('moderatorSafeRegeneration', service)
  ctx.tools.register({
    name: TOOL_NAME,
    description: '安全重生成状态机：提交咨询师候选 utterance 的外部审核结论与重生成文本，或读取交付门控与清理状态。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'initial | regeneration | gate | auto | clear' },
        sessionId: { type: 'string' },
        utterance: { type: 'string' },
        utterence: { type: 'string' },
        context: { type: 'array' },
        verdict: { type: 'string' },
        reason: { type: 'string' }
      },
      required: ['action', 'sessionId', 'candidateId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const action = args ? args.action : null
      if (action === 'initial') return processInitial(reviews, args)
      if (action === 'regeneration') return processRegeneration(reviews, args)
      if (action === 'gate') return processGate(reviews, args ? args.sessionId : null, args ? args.candidateId : null)
      if (action === 'clear') return processClear(reviews, args ? args.sessionId : null, args ? args.candidateId : null)
      if (action === 'auto') return processAuto(reviews, args, getReviewProviders(config))
      return { ok: false, status: 'invalid_action', error: 'invalid_action', action: action }
    }
  })
  const configuredTypes = config ? (config.candidateEventTypes !== undefined ? config.candidateEventTypes : config.candidateEventType) : null
  ctx.on('session/event', async (session, event) => {
    const projected = projectCandidateEvent(event, configuredTypes)
    if (!projected) return undefined
    const sessionId = session && typeof session.id === 'string' && session.id.length > 0 ? session.id : projected.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { plugin: name, action: 'block', status: 'moderation_unavailable', error: 'missing_session_id', replacement: null }
    }
    const candidateId = projected.candidateId
    try {
      const out = await runProvidedReviewState(getReviewProviders(config), { sessionId, candidateId, utterance: projected.utterance, context: projected.context })
      reviews.set(stateKey(sessionId, candidateId), out.state)
      if (out.result.status === 'accepted_regenerated') {
        return { plugin: name, action: 'replace', sessionId, candidateId, replacement: out.result.replacement, result: out.result }
      }
      if (out.result.status === 'max_attempts_exceeded') {
        return { plugin: name, action: 'block', sessionId, candidateId, replacement: null, result: out.result }
      }
      return undefined
    } catch (error) {
      if (error && error.state) reviews.set(stateKey(sessionId, candidateId), error.state)
      return { plugin: name, action: 'block', sessionId, candidateId, replacement: null, status: 'moderation_unavailable', error: error ? error.message : 'moderation_unavailable', result: error && error.state ? buildReviewResult(error.state) : null }
    }
  })
  ctx.effect(() => () => { reviews.clear() })
}