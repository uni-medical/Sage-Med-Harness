// LOCKED: false
/**
 * biolabEval — advisory evaluation feedback for biolab agent sessions.
 *
 * The plugin observes the public session event stream of a real DSH host and
 * turns the observed trajectory plus an explicitly submitted 1-5 rubric into a
 * short, model-facing feedback block. It is a pure extension: the native agent
 * loop keeps controlling planning, tool execution and termination, and nothing
 * here calls a model, the network or the filesystem.
 *
 * Contracts used (verified against the installed runtime):
 * - session events reach listeners as `ctx.on('session/event', (session, event) => ...)`
 *   with the payload on `event.data`.
 * - `tool/call` payload: `{ turn, step, callId, name, arguments }` where
 *   `arguments` is the raw JSON string the model produced.
 * - `tool/result` payload: `{ turn, step, message, error?, meta? }`; a real tool
 *   failure is `data.message.isError === true`. There is no separate
 *   `tool/error` host event.
 * - prompt assembly context: `{ agent, scope, signal? }`, where `agent` is the
 *   session-backed Agent (`agent.session.id === agent.id`).
 *
 * @module biolabEval
 */

/** Service and prompt-context prefix. */
const PREFIX = 'biolabEval'

/** Rubric criteria the paper's evaluation protocol asks for. */
export const DEFAULT_RUBRIC_CRITERIA = Object.freeze([
  'multiModalPlanning',
  'toolCalling',
  'fullLoopReasoning',
])

/** Minimum acceptable mean rubric score on the 1-5 scale. */
export const DEFAULT_MIN_MEAN = 3

/** Allowed number of identical tool calls before the trajectory is flagged. */
export const DEFAULT_MAX_REPEATED = 2

/** Allowed number of failed tool results before the trajectory is flagged. */
export const DEFAULT_MAX_FAILURES = 0

/** Order of the feedback block among dynamic prompt contexts. */
const CONTEXT_ORDER = 900

/** Maximum structural-error details retained per session (memory bound). */
const MAX_DETAILS = 20

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstFinite(candidates, fallback) {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return fallback
}

function firstCount(candidates, fallback) {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return Math.floor(candidate)
    }
  }
  return fallback
}

/**
 * Normalize caller configuration. The paper-facing names and the legacy names
 * from the previous release are both accepted so existing profile config keeps
 * working; the normalized service config always exposes both aliases.
 * @param {unknown} config - raw plugin configuration.
 * @returns {{criteria: string[], minMean: number, maxRepeated: number, maxFailures: number}}
 */
export function normalizeConfig(config) {
  const raw = isPlainObject(config) ? config : {}
  const requested = Array.isArray(raw.criteria)
    ? raw.criteria
    : Array.isArray(raw.rubricCriteria)
      ? raw.rubricCriteria
      : []
  const cleaned = []
  for (const value of requested) {
    if (typeof value !== 'string') continue
    const criterion = value.trim()
    if (criterion && !cleaned.includes(criterion)) cleaned.push(criterion)
  }
  return {
    criteria: cleaned.length > 0 ? cleaned : [...DEFAULT_RUBRIC_CRITERIA],
    minMean: firstFinite([raw.minMean, raw.minRubricMean], DEFAULT_MIN_MEAN),
    maxRepeated: firstCount([raw.maxRepeated, raw.maxRepeatedToolCalls], DEFAULT_MAX_REPEATED),
    maxFailures: firstCount([raw.maxFailures], DEFAULT_MAX_FAILURES),
  }
}

/** Identifier of a session-like value, or null when it has none. */
export function sessionIdentifier(value) {
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (!isPlainObject(value) && typeof value !== 'object') return null
  if (value === null) return null
  if (typeof value.id === 'string' && value.id.length > 0) return value.id
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId
  return null
}

function assemblySessionId(assembleContext) {
  if (!isPlainObject(assembleContext)) return null
  const agent = assembleContext.agent
  return (
    sessionIdentifier(agent?.session) ??
    sessionIdentifier(agent) ??
    sessionIdentifier(assembleContext.scope) ??
    sessionIdentifier(assembleContext.session) ??
    null
  )
}

/** Deterministic JSON rendering so argument key order cannot split one call. */
function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  const rendered = JSON.stringify(value)
  return rendered === undefined ? String(value) : rendered
}

/**
 * Canonical signature of one tool call. The runtime hands `arguments` over as
 * the raw JSON string produced by the model, so it is parsed before canonical
 * rendering; unparsable input falls back to its whitespace-normalized text.
 * @param {unknown} data - `tool/call` payload.
 * @returns {string}
 */
export function toolSignature(data) {
  const payload = isPlainObject(data) ? data : {}
  const name = typeof payload.name === 'string' ? payload.name : ''
  const args = payload.arguments
  if (args === undefined || args === null) return `${name}()`
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return `${name}()`
    try {
      return `${name}(${canonicalize(JSON.parse(trimmed))})`
    } catch {
      return `${name}(${trimmed.replace(/\s+/g, ' ')})`
    }
  }
  return `${name}(${canonicalize(args)})`
}

function emptyState() {
  return {
    openSteps: new Map(),
    completedSteps: 0,
    turns: new Set(),
    maxTurn: -1,
    maxStepByTurn: new Map(),
    toolCalls: 0,
    toolCallCounts: new Map(),
    toolFailures: 0,
    structuralErrors: [],
    rubric: new Map(),
  }
}

function stepKey(turn, step) {
  return `${turn}:${step}`
}

function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function recordPosition(state, label, turn, step) {
  if (turn < state.maxTurn) {
    state.structuralErrors.push(
      `${label} turn index decreased: received turn ${turn} after turn ${state.maxTurn}`,
    )
  }
  if (turn > state.maxTurn) state.maxTurn = turn
  const previous = state.maxStepByTurn.get(turn)
  if (previous !== undefined && step < previous) {
    state.structuralErrors.push(
      `${label} step index decreased in turn ${turn}: received step ${step} after step ${previous}`,
    )
  }
  if (previous === undefined || step > previous) state.maxStepByTurn.set(turn, step)
  if (state.structuralErrors.length > MAX_DETAILS) {
    state.structuralErrors.length = MAX_DETAILS
  }
}

/**
 * Fold one session event into per-session state. Events are read from
 * `event.data`, with a fallback to the event itself for pre-contract callers.
 * @param {object} state - mutable per-session state.
 * @param {unknown} event - session event as delivered by the host.
 * @param {string[]} [warnings] - collects contract warnings.
 */
export function applyEventToState(state, event, warnings = []) {
  if (!isPlainObject(event) || typeof event.type !== 'string') {
    warnings.push('ignored a session event without a string type')
    return
  }
  const data = isPlainObject(event.data) ? event.data : isPlainObject(event) ? event : {}
  const turn = numeric(data.turn ?? event.turn)
  const step = numeric(data.step ?? event.step)
  switch (event.type) {
    case 'step/start': {
      if (turn === null || step === null) {
        warnings.push('step/start without numeric turn/step')
        return
      }
      recordPosition(state, 'step/start', turn, step)
      state.turns.add(turn)
      const key = stepKey(turn, step)
      if (state.openSteps.has(key)) {
        state.structuralErrors.push(`step/start repeated for the already open step ${key}`)
        state.structuralErrors.length = Math.min(state.structuralErrors.length, MAX_DETAILS)
        return
      }
      state.openSteps.set(key, { turn, step })
      return
    }
    case 'step/end': {
      if (turn === null || step === null) {
        warnings.push('step/end without numeric turn/step')
        return
      }
      recordPosition(state, 'step/end', turn, step)
      const key = stepKey(turn, step)
      if (!state.openSteps.delete(key)) {
        state.structuralErrors.push(`step/end without a matching step/start for step ${key}`)
        state.structuralErrors.length = Math.min(state.structuralErrors.length, MAX_DETAILS)
        return
      }
      state.completedSteps += 1
      return
    }
    case 'tool/call': {
      state.toolCalls += 1
      const signature = toolSignature(data)
      state.toolCallCounts.set(signature, (state.toolCallCounts.get(signature) ?? 0) + 1)
      return
    }
    case 'tool/result': {
      const message = isPlainObject(data.message) ? data.message : null
      if (message?.isError === true) state.toolFailures += 1
      return
    }
    default:
      return
  }
}

/**
 * Compute the advisory verdict for one session.
 * @param {object} state - per-session state.
 * @param {{criteria: string[], minMean: number, maxRepeated: number, maxFailures: number}} config
 * @returns {object} verdict
 */
export function computeVerdict(state, config) {
  const cfg = config ?? normalizeConfig(undefined)
  const scored = []
  const missingCriteria = []
  for (const criterion of cfg.criteria) {
    if (state.rubric.has(criterion)) scored.push(state.rubric.get(criterion))
    else missingCriteria.push(criterion)
  }
  const rubricMean =
    scored.length > 0 ? scored.reduce((sum, score) => sum + score, 0) / scored.length : null

  const openSteps = [...state.openSteps.keys()].sort()
  const repeated = [...state.toolCallCounts.entries()]
    .filter(([, count]) => count > cfg.maxRepeated)
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([signature, count]) => `${signature} x${count}`)

  const reasons = []
  if (state.structuralErrors.length > 0) {
    reasons.push({
      code: 'structural',
      message: `${state.structuralErrors.length} turn/step ordering violation(s)`,
      detail: [...state.structuralErrors],
    })
  }
  if (openSteps.length > 0) {
    reasons.push({
      code: 'open-steps',
      message: `${openSteps.length} step(s) started but never completed`,
      detail: openSteps,
    })
  }
  if (repeated.length > 0) {
    reasons.push({
      code: 'repeated-tool-calls',
      message: `identical tool call repeated more than ${cfg.maxRepeated} time(s)`,
      detail: repeated,
      threshold: cfg.maxRepeated,
    })
  }
  if (state.toolFailures > cfg.maxFailures) {
    reasons.push({
      code: 'tool-failures',
      message: `${state.toolFailures} tool result(s) reported isError`,
      detail: { count: state.toolFailures, maxFailures: cfg.maxFailures },
    })
  }
  if (rubricMean !== null && rubricMean < cfg.minMean) {
    reasons.push({
      code: 'rubric-below-threshold',
      message: `rubric mean is below the configured minimum ${cfg.minMean}`,
      detail: { mean: rubricMean, min: cfg.minMean },
    })
  }

  let status = 'pass'
  if (reasons.length > 0) status = 'needs-revision'
  else if (missingCriteria.length > 0 || state.completedSteps === 0) status = 'insufficient-evidence'

  return {
    status,
    reasons,
    rubricMean,
    missingCriteria,
    completedSteps: state.completedSteps,
    toolCalls: state.toolCalls,
    toolFailures: state.toolFailures,
    turns: state.turns.size,
    openSteps,
    structuralErrors: [...state.structuralErrors],
  }
}

function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : 'n/a'
}

function renderReason(reason) {
  switch (reason.code) {
    case 'structural':
      return `${reason.message}; first: ${reason.detail[0]}`
    case 'open-steps':
      return `${reason.message}: ${reason.detail.join(', ')}`
    case 'repeated-tool-calls':
      return `${reason.message}; first: ${reason.detail[0]}`
    case 'tool-failures':
      return `${reason.message} (allowed ${reason.detail.maxFailures})`
    case 'rubric-below-threshold':
      return `${reason.message}; measured ${formatNumber(reason.detail.mean)}`
    default:
      return reason.message ?? String(reason.code)
  }
}

/**
 * Model-facing feedback text for one verdict. The block is advisory: it
 * reports measured evidence and never claims to drive the agent loop.
 * @param {object} verdict - value from {@link computeVerdict}.
 * @returns {string}
 */
export function renderReport(verdict) {
  const value = verdict && typeof verdict === 'object' ? verdict : {}
  const lines = [
    `[${PREFIX}] evaluation feedback (advisory only; the native agent loop keeps control)`,
    `status: ${value.status ?? 'insufficient-evidence'}`,
    `rubricMean: ${formatNumber(value.rubricMean)}`,
    `completedSteps: ${value.completedSteps ?? 0}`,
    `toolCalls: ${value.toolCalls ?? 0}`,
    `toolFailures: ${value.toolFailures ?? 0}`,
    `missingCriteria: ${(value.missingCriteria ?? []).length > 0 ? value.missingCriteria.join(', ') : '(none)'}`,
  ]
  const reasons = Array.isArray(value.reasons) ? value.reasons : []
  if (reasons.length > 0) {
    lines.push('reasons:')
    for (const reason of reasons) lines.push(`- ${reason.code}: ${renderReason(reason)}`)
  } else {
    lines.push('reasons: (none)')
  }
  return lines.join('\n')
}

/**
 * Create an independent evaluator. It owns per-session state only; all host
 * wiring is done by {@link apply}, so tests can drive it directly.
 * @param {unknown} [config] - raw plugin configuration.
 * @returns {object} service instance.
 */
export function createEvaluator(config) {
  const resolved = normalizeConfig(config)
  const states = new Map()
  const warnings = []

  const stateOf = sessionId => {
    const id = sessionIdentifier(sessionId)
    if (id === null) return null
    let state = states.get(id)
    if (state === undefined) {
      state = emptyState()
      states.set(id, state)
    }
    return state
  }

  const serviceConfig = {
    criteria: [...resolved.criteria],
    minMean: resolved.minMean,
    minRubricMean: resolved.minMean,
    maxRepeated: resolved.maxRepeated,
    maxRepeatedToolCalls: resolved.maxRepeated,
    maxFailures: resolved.maxFailures,
  }

  const service = {
    name: PREFIX,
    config: serviceConfig,

    /** Fold one host event into the session's state. */
    record(sessionId, event) {
      const state = stateOf(sessionId)
      if (state === null) {
        warnings.push('ignored a session event without a session identity')
        return null
      }
      applyEventToState(state, event, warnings)
      return computeVerdict(state, resolved)
    },

    /** Current verdict for one session. Unknown sessions read as empty. */
    verdict(sessionId) {
      const state = stateOf(sessionId)
      return computeVerdict(state ?? emptyState(), resolved)
    },

    /** Serializable view for tooling and diagnostics. */
    snapshot(sessionId) {
      const state = stateOf(sessionId) ?? emptyState()
      const verdict = computeVerdict(state, resolved)
      return {
        sessionId: sessionIdentifier(sessionId),
        rubric: Object.fromEntries([...state.rubric.entries()].sort()),
        ...verdict,
      }
    },

    /**
     * Record one rubric score on the 1-5 scale.
     * @throws {TypeError} when `criterion` is not a non-empty string.
     * @throws {RangeError} when `score` is not a finite number in [1, 5].
     */
    submitRubric(sessionId, input) {
      const criterion = input?.criterion
      if (typeof criterion !== 'string' || criterion.trim().length === 0) {
        throw new TypeError(`${PREFIX}.submitRubric requires a non-empty string criterion`)
      }
      const score = input?.score
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new RangeError(`${PREFIX}.submitRubric requires a finite numeric score`)
      }
      if (score < 1 || score > 5) {
        throw new RangeError(`${PREFIX}.submitRubric requires a score between 1 and 5`)
      }
      const state = stateOf(sessionId)
      if (state === null) {
        throw new TypeError(`${PREFIX}.submitRubric requires a session identity`)
      }
      state.rubric.set(criterion.trim(), score)
      return computeVerdict(state, resolved)
    },

    /** Drop every observation for one session. */
    reset(sessionId) {
      const id = sessionIdentifier(sessionId)
      if (id === null) return false
      return states.delete(id)
    },

    /** Feedback text for the next request of one session. */
    report(sessionId) {
      return renderReport(service.verdict(sessionId))
    },

    /** Contract warnings collected while observing (bounded). */
    warnings() {
      return warnings.slice(0, MAX_DETAILS)
    },
  }

  return service
}

export const name = PREFIX
export const inject = ['systemPrompt']

/**
 * Install the evaluator on a real DSH host: publish the service, observe
 * session events and contribute the feedback block to prompt assembly.
 * @param {object} ctx - host plugin context.
 * @param {unknown} [config] - raw plugin configuration.
 * @returns {object} the registered service.
 */
export function apply(ctx, config) {
  const evaluator = createEvaluator(config)

  if (typeof ctx?.provide === 'function') ctx.provide(PREFIX, evaluator)

  if (typeof ctx?.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const id = sessionIdentifier(session)
      if (id !== null) evaluator.record(id, event)
    })
  }

  if (ctx?.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.report`,
      order: CONTEXT_ORDER,
      // The block is literal text; `{{...}}` in tool arguments must not be
      // re-interpolated against the host's prompt variables.
      interpolate: false,
      text: assembleContext => {
        const id = assemblySessionId(assembleContext)
        if (id === null) return ''
        return evaluator.report(id)
      },
    })
  }

  return evaluator
}

export default { name, inject, apply }