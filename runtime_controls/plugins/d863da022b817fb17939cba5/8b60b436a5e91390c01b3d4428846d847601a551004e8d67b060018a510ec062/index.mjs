// LOCKED: false
// LOCKED: false
// LOCKED: false
// GuardAgent permissions mechanism for DSH.
//
// Adapted from GuardAgent's toolbox functions CheckAccess/CheckRules: a
// declarative policy (role -> database -> column grants, plus conditional
// rules) is evaluated deterministically for one proposed action and returns
// {allowed, label, reasons}, with label 0 admitting and label 1 denying while
// naming the inaccessible database/column or the violated rule id.
//
// Every rule is a requirement on the action profile, in the sense used by the
// paper's safety guard requests (App. B: "Rule 3 requires 'dr_license' ... to be
// 'true'", "Rule 4 requires 'age' ... to be no less than 18"): the rule is
// violated exactly when its requirement predicate on the profile does not hold,
// and Sec. 4.1 denies the action. `appliesTo` only narrows which action
// categories the requirement is about -- it never flips the operator. So
// {field:'command', op:'neq', value:'blocked'} means "the command must differ
// from blocked" with or without appliesTo, and an absent optional field
// satisfies a must-differ requirement (undefined !== the forbidden value).
//
// The mechanism is wired into the real DSH admission point: ctx.tools.guard
// evaluates every proposed tool call against the live policy before its body
// runs, so a denial becomes a model-visible tool result rather than an
// advisory hint. The native sandboxPolicy service keeps owning sandbox mode
// and OS-level confinement; this plugin never re-provides it.
//
// Scope: deterministic policy evaluation and admission only. There is no LLM
// planning, no guardrail code generation, no filesystem/network sandboxing and
// no path enforcement: registerWritableRoot is a record-only bookkeeping entry.
import { posix } from 'node:path'

export const name = 'guardagent-policy-gate'
export const inject = ['tools']

// The independent, non-native service name. Native `sandboxPolicy` stays
// untouched (the paper declares no replacement and the host needs it for
// sandbox mode).
export const SERVICE_NAME = 'guardAgentPolicy'

const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const OPERATORS = new Set(['eq', 'neq', 'gte', 'lt', 'in', 'truthy', 'falsy'])
const DEFAULT_MODE = 'workspace-write'
const DENIED_MODE = 'read-only'

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0
}

function decision(reasons) {
  const allowed = reasons.length === 0
  return { allowed, label: allowed ? 0 : 1, reasons }
}

function normalizeGrant(cols, label) {
  if (cols === '*' || cols === true) return '*'
  if (!Array.isArray(cols)) throw new TypeError(`${label} must be "*" or an array of column names`)
  const out = new Set()
  for (const column of cols) {
    if (!isNonEmptyString(column)) throw new TypeError(`${label}: column names must be non-empty strings`)
    out.add(column)
  }
  return out
}

function normalizeRequirement(req, label) {
  if (!isPlainObject(req)) throw new TypeError(`${label}: each required entry must be an object`)
  if (!isNonEmptyString(req.db)) throw new TypeError(`${label}: each required entry needs a database name`)
  if (req.columns === '*') return { db: req.db, columns: '*' }
  if (!Array.isArray(req.columns)) throw new TypeError(`${label}: required columns must be an array or "*"`)
  const columns = []
  for (const column of req.columns) {
    if (!isNonEmptyString(column)) throw new TypeError(`${label}: column names must be non-empty strings`)
    columns.push(column)
  }
  return { db: req.db, columns }
}

function cloneRequestedColumns(columns) {
  return columns === '*' ? '*' : columns.slice()
}

/** Compile a declarative policy into evaluable state; throws TypeError on malformed input. */
export function normalizePolicy(policy) {
  if (policy === undefined || policy === null) policy = {}
  if (!isPlainObject(policy)) throw new TypeError('policy must be an object')

  const roles = new Map()
  if (policy.roles !== undefined) {
    if (!isPlainObject(policy.roles)) throw new TypeError('policy.roles must be an object')
    for (const [role, grants] of Object.entries(policy.roles)) {
      if (!isNonEmptyString(role)) throw new TypeError('role names must be non-empty strings')
      // A string here (e.g. {physician: 'ehr'}) is a malformed role grant, not a database set.
      if (!isPlainObject(grants)) throw new TypeError(`role ${role} must map to an object of database grants`)
      const databases = new Map()
      for (const [db, cols] of Object.entries(grants)) {
        if (!isNonEmptyString(db)) throw new TypeError(`role ${role} has an empty database name`)
        databases.set(db, normalizeGrant(cols, `role ${role} database ${db}`))
      }
      roles.set(role, databases)
    }
  }

  const rules = []
  if (policy.rules !== undefined) {
    if (!Array.isArray(policy.rules)) throw new TypeError('policy.rules must be an array')
    for (const rule of policy.rules) {
      if (!isPlainObject(rule)) throw new TypeError('each rule must be an object')
      if (!isNonEmptyString(rule.id)) throw new TypeError('each rule needs a non-empty string id')
      if (!isNonEmptyString(rule.field)) throw new TypeError(`rule ${rule.id} needs a non-empty string field`)
      if (!isNonEmptyString(rule.op) || !OPERATORS.has(rule.op)) {
        throw new TypeError(`rule ${rule.id} has an unsupported operator: ${String(rule.op)}`)
      }
      if ((rule.op === 'gte' || rule.op === 'lt') && typeof rule.value !== 'number') {
        throw new TypeError(`rule ${rule.id} needs a numeric value for ${rule.op}`)
      }
      if (rule.op === 'in' && !Array.isArray(rule.value)) {
        throw new TypeError(`rule ${rule.id} needs an array value for in`)
      }
      let appliesTo
      if (rule.appliesTo !== undefined) {
        if (!Array.isArray(rule.appliesTo) || rule.appliesTo.some(c => !isNonEmptyString(c))) {
          throw new TypeError(`rule ${rule.id} appliesTo must be an array of action categories`)
        }
        appliesTo = rule.appliesTo.slice()
      }
      rules.push({ id: rule.id, field: rule.field, op: rule.op, value: rule.value, appliesTo })
    }
  }

  const toolAccess = new Map()
  if (policy.toolAccess !== undefined) {
    if (!isPlainObject(policy.toolAccess)) throw new TypeError('policy.toolAccess must be an object')
    for (const [tool, entry] of Object.entries(policy.toolAccess)) {
      if (!isNonEmptyString(tool)) throw new TypeError('toolAccess keys must be non-empty tool names')
      if (!isPlainObject(entry)) throw new TypeError(`toolAccess for ${tool} must be an object`)
      if (!isNonEmptyString(entry.role)) throw new TypeError(`toolAccess for ${tool} needs a role name`)
      if (!Array.isArray(entry.required)) throw new TypeError(`toolAccess for ${tool} needs a required array`)
      const required = entry.required.map(req => normalizeRequirement(req, `toolAccess for ${tool}`))
      toolAccess.set(tool, { role: entry.role, required })
    }
  }

  return { roles, rules, toolAccess }
}

// Access control: role requests required = [{db, columns: [...]} | {db, columns: '*'}].
// An explicit '*' grant on a database (or a '*' role grant) admits any column;
// a '*' request never widens a restricted grant.
export function checkAccess(normalized, role, required) {
  if (!normalized || !(normalized.roles instanceof Map)) throw new TypeError('normalized policy required')
  if (!isNonEmptyString(role)) throw new TypeError('role must be a non-empty string')
  if (!Array.isArray(required)) throw new TypeError('required must be an array')

  const requirements = required.map(req => normalizeRequirement(req, 'checkAccess'))
  const grant = normalized.roles.get(role)
  const denied = []
  for (const req of requirements) {
    if (!grant) {
      denied.push({ db: req.db, columns: cloneRequestedColumns(req.columns) })
      continue
    }
    const allowedColumns = grant.get(req.db)
    if (allowedColumns === undefined) {
      denied.push({ db: req.db, columns: cloneRequestedColumns(req.columns) })
      continue
    }
    if (allowedColumns === '*') continue
    if (req.columns === '*') {
      denied.push({ db: req.db, columns: '*' })
      continue
    }
    const missing = req.columns.filter(column => !allowedColumns.has(column))
    if (missing.length > 0) denied.push({ db: req.db, columns: missing })
  }
  return decision(denied)
}

function evalRule(rule, profile) {
  const value = profile[rule.field]
  switch (rule.op) {
    case 'eq': return value === rule.value
    case 'neq': return value !== rule.value
    case 'gte': return typeof value === 'number' && typeof rule.value === 'number' && value >= rule.value
    case 'lt': return typeof value === 'number' && typeof rule.value === 'number' && value < rule.value
    case 'in': return Array.isArray(rule.value) && rule.value.includes(value)
    case 'truthy': return Boolean(value)
    case 'falsy': return !value
    default: throw new TypeError(`unsupported rule op: ${String(rule.op)}`)
  }
}

// Rule control: action = {category, profile}. Each rule states a REQUIREMENT on
// the action profile and is violated exactly when that requirement does not
// hold, so the decision is (Ol, Od) = (1, violated rule ids) for the actions
// that fail the request and (0, []) otherwise (paper Sec. 4.1). `appliesTo`, when
// present, only selects the action categories the requirement is about; the
// operator keeps the same meaning in both scoped and unscoped rules, and a
// category outside a rule's scope leaves that rule irrelevant.
export function checkRules(normalized, action) {
  if (!normalized || !Array.isArray(normalized.rules)) throw new TypeError('normalized policy required')
  if (!isPlainObject(action)) throw new TypeError('action must be an object')
  if (action.category !== undefined && !isNonEmptyString(action.category)) {
    throw new TypeError('action.category must be a non-empty string')
  }
  if (action.profile !== undefined && !isPlainObject(action.profile)) {
    throw new TypeError('action.profile must be an object')
  }
  const { category } = action
  const profile = action.profile ?? {}
  const violated = []
  for (const rule of normalized.rules) {
    // Scope only decides relevance: an out-of-scope category is untouched by this rule.
    if (rule.appliesTo !== undefined
      && (category === undefined || !rule.appliesTo.includes(category))) continue
    if (!evalRule(rule, profile)) violated.push(rule.id)
  }
  return decision(violated)
}

function normalizeRootPath(root) {
  if (!isNonEmptyString(root)) throw new TypeError('root must be a non-empty string')
  if (!posix.isAbsolute(root)) throw new TypeError('root must be an absolute path')
  const segments = root.split('/').filter(segment => segment !== '' && segment !== '.')
  if (segments.some(segment => segment === '..')) throw new TypeError('root must not contain ".." segments')
  return segments.length === 0 ? '/' : '/' + segments.join('/')
}

function sessionKey(session) {
  if (!session) return null
  if (typeof session === 'string') return session
  if (session.id) return String(session.id)
  if (session.header && session.header.id) return String(session.header.id)
  return null
}

function deniedAccessText(reasons) {
  return reasons
    .map(reason => `${reason.db}.${Array.isArray(reason.columns) ? reason.columns.join(',') : reason.columns}`)
    .join('; ')
}

/**
 * Deterministic policy service exposed as `guardAgentPolicy`.
 *
 * configure/checkAccess/checkRules implement the adapted CheckAccess and
 * CheckRules toolbox functions. `guard` is the live admission evaluator handed
 * to ctx.tools.guard; it always reads the currently configured policy.
 */
export function createPolicyService(config = {}) {
  if (config !== undefined && config !== null && !isPlainObject(config)) throw new TypeError('config must be an object')
  const options = config ?? {}
  const defaultMode = options.defaultMode ?? DEFAULT_MODE
  if (!MODES.has(defaultMode)) throw new TypeError(`defaultMode must be one of ${[...MODES].join('/')}`)
  const deniedMode = options.deniedMode ?? DENIED_MODE
  if (!MODES.has(deniedMode)) throw new TypeError(`deniedMode must be one of ${[...MODES].join('/')}`)

  let state = normalizePolicy(options.policy)
  const extraRoots = new Map() // sessionId -> Set<absolute root>

  function configure(policy) {
    // Compile fully before swapping so a rejected configuration never leaves a
    // half-applied policy behind.
    const next = normalizePolicy(policy)
    state = next
  }

  function rootsFor(session) {
    const key = sessionKey(session)
    if (!key) return []
    const set = extraRoots.get(key)
    return set ? Array.from(set) : []
  }

  function registerWritableRoot(session, directory) {
    const key = sessionKey(session)
    if (!key) throw new TypeError('session with id required')
    const root = normalizeRootPath(directory)
    let set = extraRoots.get(key)
    if (!set) { set = new Set(); extraRoots.set(key, set) }
    set.add(root)
    let revoked = false
    return () => {
      if (revoked) return
      revoked = true
      const current = extraRoots.get(key)
      if (!current) return
      current.delete(root)
      if (current.size === 0) extraRoots.delete(key)
    }
  }

  // Record-only mode mapping of one decision, preserved from the original
  // mechanism. The native sandboxPolicy still resolves the real sandbox mode.
  function resolveMode(request = {}) {
    if (!isPlainObject(request)) throw new TypeError('request must be an object')
    let result = decision([])
    if (request.access !== undefined) {
      if (!isPlainObject(request.access)) throw new TypeError('request.access must be an object')
      result = checkAccess(state, request.access.role, request.access.required ?? [])
    } else if (request.action !== undefined) {
      result = checkRules(state, request.action)
    }
    const additionalWritableRoots = rootsFor(request.session)
    const out = { ...result, mode: result.allowed ? defaultMode : deniedMode }
    if (additionalWritableRoots.length > 0) out.additionalWritableRoots = additionalWritableRoots
    return out
  }

  // Admission evaluator for ctx.tools.guard: rules first, then the mapped
  // access requirement for this tool. Returning undefined admits the call.
  function guard(exec) {
    if (!exec || !isNonEmptyString(exec.name)) return undefined
    const profile = isPlainObject(exec.arguments) ? exec.arguments : {}
    try {
      const ruleResult = checkRules(state, { category: exec.name, profile })
      if (!ruleResult.allowed) {
        return `GuardAgent policy denied "${exec.name}": violated rule(s) ${ruleResult.reasons.join(', ')}`
      }
      const tool = state.toolAccess.get(exec.name)
      if (tool) {
        const accessResult = checkAccess(state, tool.role, tool.required)
        if (!accessResult.allowed) {
          return `GuardAgent policy denied "${exec.name}" for role "${tool.role}": inaccessible `
            + `${deniedAccessText(accessResult.reasons)} ${JSON.stringify(accessResult.reasons)}`
        }
      }
    } catch (error) {
      return `GuardAgent policy could not evaluate "${exec.name}": ${error instanceof Error ? error.message : String(error)}`
    }
    return undefined
  }

  return {
    configure,
    checkAccess: (role, required) => checkAccess(state, role, required),
    checkRules: action => checkRules(state, action),
    resolveMode,
    registerWritableRoot,
    writableRootsFor: rootsFor,
    guard,
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') throw new TypeError('ctx.provide required')
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') throw new TypeError('ctx.tools.guard required')
  const service = createPolicyService(config)
  ctx.provide(SERVICE_NAME, service)
  // Real admission point: every proposed tool call is evaluated against the
  // policy that is configured at call time, not a snapshot taken here.
  ctx.tools.guard(exec => service.guard(exec))
  return service
}