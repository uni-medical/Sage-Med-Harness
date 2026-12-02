// LOCKED: false
// LOCKED: false
/*
 * HIPAA / ABAC permission extension for the DSH host `sandboxPolicy` service.
 *
 * The host profile already registers one `sandboxPolicy` provider
 * (`@deepseek-ai/dsh-sandbox-policy`). Registering a second provider is rejected
 * by Cordis and, more importantly, would leave the native bash/fs/terminal
 * consumers on the host service. This Entry therefore decorates the *active*
 * service in place: `resolve()`, `overrideOf()`, and `registerWritableRoot()`
 * keep delegating to the real host implementation (session cwd, host
 * `sandbox/mode` projection, per-session writable roots) while the ABAC /
 * consent / risk decision decides whether the host-granted mode is allowed to
 * take effect. A session under an ABAC denial always resolves to `read-only`.
 */
import { isAbsolute } from 'node:path'

export const name = 'hipaa-abac-policy'
export const inject = ['sandboxPolicy']

const MODES = ['read-only', 'workspace-write', 'danger-full-access']
const REDACTION_KINDS = ['REDACT_ALL', 'REDACT_DEMO', 'MASK_CODES']

/**
 * Canonical obligation spelling. The paper's logging/sanitization obligations
 * stay lower case (they are also the policy spellings checked by consumers),
 * while the session control obligations stay upper case.
 */
const OBLIGATION_CANONICAL = new Map([
  ['LOG_ACCESS', 'log_access'],
  ['SANITIZE_PHI', 'sanitize_phi'],
  ['TERMINATE_SESSION', 'TERMINATE_SESSION'],
  ['DELETE_CACHED_PHI', 'DELETE_CACHED_PHI'],
])

/**
 * The paper's Listing 1 policy: cardiologist + cardiac + sensitivity <= 2 +
 * read + hour in [8,18] => ALLOW with log_access + sanitize_phi. It is the
 * default policy set because the Entry has no install configuration.
 */
const DEFAULT_POLICIES = Object.freeze([
  {
    id: 'hipaa-listing-1-cardio-read',
    effect: 'ALLOW',
    predicates: [
      { role: 'cardiologist' },
      { data_type: 'cardiac' },
      { max_sensitivity: 2 },
      { action: 'read' },
      { time_window: [8, 18] },
    ],
    obligations: ['log_access', 'sanitize_phi'],
  },
])

/** Paper Sec. 5.3 role thresholds; a session is denied only when risk strictly exceeds its threshold. */
const DEFAULT_RISK_THRESHOLDS = Object.freeze({
  cardiologist: 20,
  billing_specialist: 10,
  billing_clerk: 10,
})

/** Marks the live decoration so a second apply cannot wrap the same service twice. */
const INSTALL_MARKER = Symbol.for('dsh-med.hipaa-abac-policy.installation')
/** Cordis' globally registered symbol for the undecorated service instance. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function attrBag(bag) {
  return isPlainObject(bag) ? bag : {}
}

function getAttr(bag, key) {
  if (!isPlainObject(bag)) return undefined
  return bag[key]
}

function normalizeAction(action) {
  if (typeof action !== 'string' || action.length === 0) return null
  return action.toLowerCase()
}

function normalizeMode(mode) {
  if (typeof mode !== 'string') return null
  const m = mode.toLowerCase()
  return MODES.includes(m) ? m : null
}

function normalizeObligation(obligation) {
  if (typeof obligation !== 'string') return null
  return OBLIGATION_CANONICAL.get(obligation.toUpperCase()) ?? null
}

function normalizeRedactionKind(kind) {
  if (typeof kind !== 'string') return null
  const up = kind.toUpperCase()
  return REDACTION_KINDS.includes(up) ? up : null
}

function inTimeWindow(env, window) {
  if (!Array.isArray(window) || window.length !== 2) return true
  const [lo, hi] = window
  if (typeof lo !== 'number' || typeof hi !== 'number') return false
  const hour = getAttr(env, 'hour')
  if (typeof hour !== 'number') return false
  return hour >= lo && hour <= hi
}

function matchPredicate(predicate, subject, object, action, env) {
  if (!isPlainObject(predicate)) return false
  const s = attrBag(subject)
  const o = attrBag(object)
  const e = attrBag(env)
  if (predicate.role !== undefined) {
    if (getAttr(s, 'role') !== predicate.role) return false
  }
  if (predicate.department !== undefined) {
    if (getAttr(s, 'department') !== predicate.department) return false
  }
  if (predicate.clearance !== undefined) {
    const clearance = getAttr(s, 'clearance')
    if (typeof clearance !== 'number' || clearance < predicate.clearance) return false
  }
  if (predicate.data_type !== undefined) {
    if (getAttr(o, 'type') !== predicate.data_type) return false
  }
  if (predicate.max_sensitivity !== undefined) {
    const sensitivity = getAttr(o, 'sensitivity')
    if (typeof sensitivity !== 'number' || sensitivity > predicate.max_sensitivity) return false
  }
  if (predicate.action !== undefined) {
    const normalized = normalizeAction(action)
    if (normalized === null) return false
    const wanted = Array.isArray(predicate.action)
      ? predicate.action.map(normalizeAction)
      : [normalizeAction(predicate.action)]
    if (!wanted.includes(normalized)) return false
  }
  if (predicate.time_window !== undefined) {
    if (!inTimeWindow(e, predicate.time_window)) return false
  }
  if (predicate.requires_baa === true) {
    if (getAttr(e, 'baa_valid') !== true) return false
  }
  return true
}

function matchPolicy(policy, subject, object, action, env) {
  if (!isPlainObject(policy)) return false
  const predicates = Array.isArray(policy.predicates) ? policy.predicates : []
  if (predicates.length === 0) return false
  for (const predicate of predicates) {
    if (!matchPredicate(predicate, subject, object, action, env)) return false
  }
  return true
}

function collectObligations(policy) {
  const out = []
  const raw = Array.isArray(policy.obligations) ? policy.obligations : []
  for (const obligation of raw) {
    const normalized = normalizeObligation(obligation)
    if (normalized !== null && !out.includes(normalized)) out.push(normalized)
  }
  return out
}

/**
 * Deterministic policy decision (paper Algorithm 1, Eq. 1/2). The BAA gate of
 * Eq. 3 is checked before any policy match: a third-party request without a
 * valid BAA is denied regardless of its other attributes.
 */
function evaluateRequest(policies, subject, object, action, env) {
  if (!Array.isArray(policies)) {
    return { decision: 'DENY', obligations: [], matchedPolicyId: null, reason: 'invalid-policies' }
  }
  const normalizedAction = normalizeAction(action)
  if (normalizedAction === null) {
    return { decision: 'DENY', obligations: [], matchedPolicyId: null, reason: 'invalid-action' }
  }
  const environment = attrBag(env)
  if (getAttr(environment, 'requires_baa') === true && getAttr(environment, 'baa_valid') !== true) {
    return { decision: 'DENY', obligations: [], matchedPolicyId: null, reason: 'baa-invalid' }
  }
  for (const policy of policies) {
    if (!isPlainObject(policy)) continue
    if (policy.effect !== undefined && policy.effect !== 'ALLOW') continue
    if (matchPolicy(policy, subject, object, normalizedAction, environment)) {
      return {
        decision: 'ALLOW',
        obligations: collectObligations(policy),
        matchedPolicyId: typeof policy.id === 'string' ? policy.id : null,
        reason: 'matched',
      }
    }
  }
  return { decision: 'DENY', obligations: [], matchedPolicyId: null, reason: 'no-match' }
}

/** risk_score = sum(phi_sensitivities) * phi_access_count (paper Sec. 5.3). */
function computeRiskScore(phiSensitivities, accessCount) {
  if (!Array.isArray(phiSensitivities)) return 0
  let sum = 0
  for (const sensitivity of phiSensitivities) {
    if (typeof sensitivity === 'number' && Number.isFinite(sensitivity) && sensitivity >= 0) {
      sum += sensitivity
    }
  }
  const count =
    typeof accessCount === 'number' && Number.isFinite(accessCount) && accessCount >= 0 ? accessCount : 0
  return sum * count
}

/** Session re-evaluation: consent revocation and role risk thresholds (strict >). */
function evaluateSession(sessionState, thresholds) {
  const state = isPlainObject(sessionState) ? sessionState : {}
  const limits = isPlainObject(thresholds) ? thresholds : {}
  const role = getAttr(state, 'user_role')
  const consent = getAttr(state, 'consent_status')
  const sensitivities = Array.isArray(getAttr(state, 'phi_sensitivities'))
    ? getAttr(state, 'phi_sensitivities')
    : []
  const accessCount = getAttr(state, 'phi_access_count')
  const riskScore = computeRiskScore(sensitivities, accessCount)
  if (consent === 'revoked') {
    return {
      decision: 'DENY',
      obligations: ['TERMINATE_SESSION', 'DELETE_CACHED_PHI'],
      reason: 'consent-revoked',
      risk_score: riskScore,
    }
  }
  const limit = typeof limits[role] === 'number' ? limits[role] : null
  if (limit !== null && riskScore > limit) {
    return {
      decision: 'DENY',
      obligations: ['TERMINATE_SESSION'],
      reason: 'risk-threshold-exceeded',
      risk_score: riskScore,
    }
  }
  return { decision: 'ALLOW', obligations: [], reason: 'ok', risk_score: riskScore }
}

/** Attribute-driven post-inference redaction (paper Table 1). */
function applyRedaction(text, kind) {
  if (typeof text !== 'string') return ''
  const normalized = normalizeRedactionKind(kind)
  if (normalized === null) return text
  if (normalized === 'REDACT_ALL') {
    return text.length === 0 ? '' : '[REDACTED]'
  }
  if (normalized === 'REDACT_DEMO') {
    let out = text
    out = out.replace(/\b\d{2}\/\d{2}\/\d{4}\b/g, '[DOB]')
    out = out.replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, '[DOB]')
    out = out.replace(/\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/g, '[NAME]')
    return out
  }
  if (normalized === 'MASK_CODES') {
    return text.replace(/\b[A-TV-Z]\d{2}(?:\.\d{1,4})?\b/g, '[ICD10]')
  }
  return text
}

function applyObligations(text, obligations) {
  if (!Array.isArray(obligations)) return text
  let out = text
  for (const obligation of obligations) {
    const kind = normalizeRedactionKind(obligation)
    if (kind !== null) out = applyRedaction(out, kind)
  }
  return out
}

function createPolicyConfig(config) {
  const cfg = isPlainObject(config) ? config : {}
  const policies =
    Array.isArray(cfg.policies) && cfg.policies.length > 0 ? cfg.policies.slice() : DEFAULT_POLICIES
  const thresholds = {
    ...DEFAULT_RISK_THRESHOLDS,
    ...(isPlainObject(cfg.riskThresholds) ? cfg.riskThresholds : {}),
  }
  const managedSessionMode = normalizeMode(cfg.managedSessionMode) ?? 'read-only'
  return { policies, thresholds, managedSessionMode }
}

function isSessionLike(value) {
  return isPlainObject(value) && (value.header !== undefined || typeof value.append === 'function' || typeof value.id === 'string')
}

function createSessionState() {
  return {
    user_role: null,
    consent_status: 'active',
    phi_access_count: 0,
    phi_sensitivities: [],
    override: null,
  }
}

/**
 * Build the ABAC facade around one active host `sandboxPolicy` service.
 * Host-owned resolution stays authoritative for the workspace root, the host
 * `sandbox/mode` projection, and scoped writable roots; ABAC only constrains
 * the effective mode (a denial is always `read-only`).
 */
export function createPolicyExtension(service, config) {
  if (!service || typeof service !== 'object') {
    throw new Error('hipaa-abac-policy requires the active host sandboxPolicy service')
  }
  const raw = service[CORDIS_ORIGINAL] ?? service
  if (
    typeof raw.resolve !== 'function' ||
    typeof raw.overrideOf !== 'function' ||
    typeof raw.registerWritableRoot !== 'function'
  ) {
    throw new Error(
      'hipaa-abac-policy requires the host sandboxPolicy service to expose resolve(), overrideOf(), and registerWritableRoot()',
    )
  }

  const { policies, thresholds, managedSessionMode } = createPolicyConfig(config)
  const baseResolve = raw.resolve.bind(raw)
  const baseOverrideOf = raw.overrideOf.bind(raw)
  const baseRegisterWritableRoot = raw.registerWritableRoot.bind(raw)
  const states = new WeakMap()

  function stateFor(session, create) {
    if (!isSessionLike(session)) return null
    let state = states.get(session)
    if (state === undefined && create) {
      state = createSessionState()
      states.set(session, state)
    }
    return state ?? null
  }

  function setSessionAttributes(session, attributes) {
    const state = stateFor(session, true)
    if (state === null) return null
    if (!isPlainObject(attributes)) return evaluateSession(state, thresholds)
    if (typeof attributes.user_role === 'string') state.user_role = attributes.user_role
    if (typeof attributes.consent_status === 'string') state.consent_status = attributes.consent_status
    if (
      typeof attributes.phi_access_count === 'number' &&
      Number.isFinite(attributes.phi_access_count) &&
      attributes.phi_access_count >= 0
    ) {
      state.phi_access_count = attributes.phi_access_count
    }
    if (Array.isArray(attributes.phi_sensitivities)) {
      state.phi_sensitivities = attributes.phi_sensitivities.filter(
        (sensitivity) => typeof sensitivity === 'number' && Number.isFinite(sensitivity) && sensitivity >= 0,
      )
    }
    return evaluateSession(state, thresholds)
  }

  function getSessionAttributes(session) {
    const state = stateFor(session, false)
    if (state === null) return null
    return {
      user_role: state.user_role,
      consent_status: state.consent_status,
      phi_access_count: state.phi_access_count,
      phi_sensitivities: state.phi_sensitivities.slice(),
      override: state.override,
    }
  }

  function overrideOf(session) {
    const hostOverride = normalizeMode(baseOverrideOf(session))
    if (hostOverride !== null) return hostOverride
    const state = stateFor(session, false)
    return state !== null && state.override !== null ? state.override : null
  }

  function setOverride(session, mode) {
    const state = stateFor(session, false)
    if (state === null) return null
    state.override = normalizeMode(mode)
    return state.override
  }

  function hasExplicitRequest(request) {
    return (
      isPlainObject(request.subject) ||
      isPlainObject(request.object) ||
      typeof request.action === 'string' ||
      isPlainObject(request.environment)
    )
  }

  function evaluateExplicit(request) {
    return evaluateRequest(
      policies,
      isPlainObject(request.subject) ? request.subject : {},
      isPlainObject(request.object) ? request.object : {},
      typeof request.action === 'string' ? request.action : 'read',
      isPlainObject(request.environment) ? request.environment : {},
    )
  }

  function denied(base) {
    return { ...base, mode: 'read-only', additionalWritableRoots: [] }
  }

  function resolve(request) {
    const req = isPlainObject(request) ? request : {}
    const base = baseResolve(req)
    if (!MODES.includes(base.mode)) {
      throw new Error(`host sandboxPolicy.resolve() returned an invalid mode: ${String(base.mode)}`)
    }
    const session = req.session
    const state = isSessionLike(session) ? stateFor(session, false) : null
    if (state === null) {
      // Not an ABAC-tracked session: preserve the host's own resolution.
      if (hasExplicitRequest(req)) {
        const decision = evaluateExplicit(req)
        if (decision.decision === 'DENY') return denied(base)
        const requested = normalizeMode(req.mode ?? req.requestedMode)
        if (requested !== null) return { ...base, mode: requested }
      }
      return base
    }
    const sessionDecision = evaluateSession(state, thresholds)
    if (sessionDecision.decision === 'DENY') return denied(base)
    if (hasExplicitRequest(req)) {
      const decision = evaluateExplicit(req)
      if (decision.decision === 'DENY') return denied(base)
    }
    // An ABAC ALLOW is not itself a write grant: only an explicit host-approved
    // mode (request.mode or the recorded sandbox/mode event) may widen it.
    const approved = normalizeMode(req.mode) ?? normalizeMode(overrideOf(session)) ?? managedSessionMode
    return { ...base, mode: approved }
  }

  function registerWritableRoot(session, directory) {
    return baseRegisterWritableRoot(session, directory)
  }

  function evaluateSessionOf(sessionOrState) {
    if (isSessionLike(sessionOrState)) {
      const state = stateFor(sessionOrState, false)
      return state === null ? null : evaluateSession(state, thresholds)
    }
    return evaluateSession(sessionOrState, thresholds)
  }

  return {
    policies,
    thresholds,
    managedSessionMode,
    resolve,
    overrideOf,
    registerWritableRoot,
    setSessionAttributes,
    getSessionAttributes,
    setOverride,
    evaluateRequest: (subject, object, action, env) => evaluateRequest(policies, subject, object, action, env),
    evaluateSession: evaluateSessionOf,
  }
}

/**
 * Decorate the already-registered service in place. Restoration is exact: a
 * pre-existing own property is put back, a prototype method becomes visible
 * again after the added own property is deleted.
 */
export function installPolicyExtension(service, config) {
  if (!service || typeof service !== 'object') {
    throw new Error('hipaa-abac-policy requires the active host sandboxPolicy service')
  }
  const existing = service[INSTALL_MARKER]
  if (existing !== undefined) return existing.api

  const raw = service[CORDIS_ORIGINAL] ?? service
  const api = createPolicyExtension(service, config)
  const names = [
    'resolve',
    'overrideOf',
    'registerWritableRoot',
    'setSessionAttributes',
    'getSessionAttributes',
    'evaluateRequest',
    'evaluateSession',
    'setOverride',
  ]
  const saved = new Map()
  for (const field of names) saved.set(field, Object.getOwnPropertyDescriptor(raw, field))
  const installation = {
    api,
    dispose() {
      if (service[INSTALL_MARKER] !== installation) return
      for (const field of names) {
        const descriptor = saved.get(field)
        if (descriptor !== undefined) Object.defineProperty(service, field, descriptor)
        else delete service[field]
      }
      delete service[INSTALL_MARKER]
    },
  }
  for (const field of names) {
    Object.defineProperty(service, field, {
      value: api[field],
      configurable: true,
      writable: true,
      enumerable: false,
    })
  }
  Object.defineProperty(service, INSTALL_MARKER, {
    value: installation,
    configurable: true,
    writable: true,
    enumerable: false,
  })
  Object.defineProperty(api, 'dispose', {
    value: () => installation.dispose(),
    configurable: true,
    writable: true,
    enumerable: false,
  })
  return api
}

/**
 * Plugin entry: extend the one host `sandboxPolicy` service that bash, fs,
 * terminal, and worktree already consult. Never `ctx.provide('sandboxPolicy')`.
 */
export function apply(ctx, config) {
  if (!ctx || !ctx.reflect || typeof ctx.reflect.get !== 'function') {
    throw new Error('hipaa-abac-policy requires the DSH context (ctx.reflect.get)')
  }
  const service = ctx.reflect.get('sandboxPolicy')
  if (!service) {
    throw new Error(
      'hipaa-abac-policy requires the host sandboxPolicy service; it decorates that service instead of providing a second one',
    )
  }
  if (typeof ctx.effect === 'function') {
    let installed = null
    ctx.effect(() => {
      installed = installPolicyExtension(service, config)
      return () => installed?.dispose?.()
    }, 'hipaa-abac-policy')
    return installed
  }
  return installPolicyExtension(service, config)
}

export const __test__ = {
  evaluateRequest,
  evaluateSession,
  computeRiskScore,
  applyRedaction,
  applyObligations,
  matchPredicate,
  matchPolicy,
  normalizeMode,
  normalizeObligation,
  normalizeRedactionKind,
  createPolicyConfig,
  DEFAULT_POLICIES,
  DEFAULT_RISK_THRESHOLDS,
}