// LOCKED: false
// LOCKED: false
/**
 * Delegated authority for the native sandbox policy (paper §2.1: OAuth-style
 * token exchange that attenuates the *user's* authority by the *agent's*
 * authority; §3.1: resource-side enforcement of the effective scope list).
 *
 * This is an extension of `@deepseek-ai/dsh-sandbox-policy`, not a replacement:
 * the plugin injects the native `sandboxPolicy` service, keeps its
 * `defaultMode`, `workspaceRoot`, `additionalWritableRoots` and session
 * override contract untouched, and adds
 *
 *   - `exchangeToken(session, {subjectToken, actorToken, requestedScope})`
 *     which mints a grant whose scopes are the intersection of the user
 *     authority, the acting agent's authority and the requested subset, and
 *     binds it to one live DSH session;
 *   - `verifyDelegated(grant, requiredScope)`;
 *   - `auditLog()` reporting every exchange/verify/resolve decision together
 *     with the acting identity (`actorId`, `act.sub`, `act.actFor`);
 *   - a `resolve()` decision that maps a verified grant onto the native mode
 *     vocabulary (`read-only` < `workspace-write` < `danger-full-access`) and
 *     can only narrow it. A grant never widens the native default mode, and an
 *     explicit per-call `mode` (the host's approved escalation) still wins.
 *
 * Sessions without a grant keep the native decision, so enabling this plugin
 * cannot silently strip the profile's standing permission preset; deployments
 * that must fail closed set `requireDelegation: true`.
 */
import {randomUUID} from 'node:crypto'

export const name = 'dsh-med-permissions-delegated-authority'
/** Extension only: the native sandbox policy must stay the single provider. */
export const inject = ['sandboxPolicy']

export const MODES = ['read-only', 'workspace-write', 'danger-full-access']
const SCOPE_WRITE = 'sandbox:workspace-write'
const SCOPE_DANGER = 'sandbox:danger-full-access'
const MAX_AUDIT = 200
const ORIGINAL = Symbol.for('cordis.original')

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** 数据：作用域列表；算法：接受非空字符串数组，其它形状返回 null 表示非法。 */
export function normalizeScopeList(value) {
  if (!Array.isArray(value)) return null
  if (!value.every(isNonEmptyString)) return null
  return [...new Set(value.map(entry => entry.trim()))]
}

/** 数据：配置里的作用域声明；算法：单字符串视作单元素列表，非法形状返回 null。 */
export function normalizeRequiredScope(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return isNonEmptyString(value) ? [value.trim()] : null
  return normalizeScopeList(value)
}

export function intersectScopes(left, right) {
  const allowed = new Set(right)
  return [...new Set(left)].filter(scope => allowed.has(scope))
}

export function scopeCovers(scopes, required) {
  if (!Array.isArray(required) || required.length === 0) return true
  if (!Array.isArray(scopes)) return false
  const held = new Set(scopes)
  return required.every(scope => held.has(scope))
}

function earliestExpiry(...values) {
  const finite = values.filter(value => typeof value === 'number' && Number.isFinite(value))
  return finite.length ? Math.min(...finite) : null
}

function identityOf(token) {
  return {
    issuer: isNonEmptyString(token.issuer) ? token.issuer : undefined,
    audience: isNonEmptyString(token.audience) ? token.audience : undefined,
  }
}

/**
 * 数据：用户令牌 + 代理令牌 + 可选的请求子集；算法：按 RFC 8693 语义取三方交集，
 * 保留 `act` 声明，并把授权期限取为最早过期时间（不在此处拒绝过期令牌，
 * 过期判断留给 `verifyDelegated` 与资源侧 `resolve`）。
 */
export function exchangeToken(input, options = {}) {
  if (!input || typeof input !== 'object') return { ok: false, reason: 'missing-token-pair' }
  const { subjectToken, actorToken, requestedScope } = input
  if (!subjectToken || typeof subjectToken !== 'object') return { ok: false, reason: 'missing-subject-token' }
  if (!actorToken || typeof actorToken !== 'object') return { ok: false, reason: 'missing-actor-token' }
  if (!isNonEmptyString(subjectToken.subjectId)) return { ok: false, reason: 'missing-subject-id' }
  if (!isNonEmptyString(actorToken.actorId)) return { ok: false, reason: 'missing-actor-id' }
  const subjectScopes = normalizeScopeList(subjectToken.scopes)
  if (subjectScopes === null) return { ok: false, reason: 'invalid-subject-scopes' }
  const actorScopes = normalizeScopeList(actorToken.scopes)
  if (actorScopes === null) return { ok: false, reason: 'invalid-actor-scopes' }
  let scopes = intersectScopes(subjectScopes, actorScopes)
  if (requestedScope !== undefined && requestedScope !== null) {
    const requested = normalizeScopeList(requestedScope)
    if (requested === null) return { ok: false, reason: 'invalid-requested-scope' }
    scopes = intersectScopes(scopes, requested)
  }
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const grant = {
    tokenId: randomUUID(),
    subjectId: subjectToken.subjectId.trim(),
    actorId: actorToken.actorId.trim(),
    act: {sub: actorToken.actorId.trim(), actFor: subjectToken.subjectId.trim()},
    scopes,
    issuedAt: now,
    expiresAt: earliestExpiry(subjectToken.expiresAt, actorToken.expiresAt),
    ...identityOf(subjectToken),
  }
  if (isNonEmptyString(actorToken.issuer)) grant.actorIssuer = actorToken.issuer
  return { ok: true, grant }
}

/** 数据：授权与资源要求；算法：逐项校验身份、`act` 声明、期限与作用域覆盖。 */
export function verifyDelegated(grant, requiredScope, options = {}) {
  if (!grant || typeof grant !== 'object') return { ok: false, reason: 'missing-grant' }
  if (!isNonEmptyString(grant.tokenId)) return { ok: false, reason: 'missing-token-id' }
  if (!isNonEmptyString(grant.actorId)) return { ok: false, reason: 'missing-actor-id' }
  if (!grant.act || typeof grant.act !== 'object') return { ok: false, reason: 'missing-act-claim' }
  if (grant.act.sub !== grant.actorId) return { ok: false, reason: 'act-claim-mismatch' }
  if (grant.act.actFor !== grant.subjectId) return { ok: false, reason: 'act-claim-mismatch' }
  const scopes = normalizeScopeList(grant.scopes)
  if (scopes === null) return { ok: false, reason: 'invalid-grant-scopes' }
  const required = requiredScope === undefined || requiredScope === null ? [] : normalizeScopeList(requiredScope)
  if (required === null) return { ok: false, reason: 'invalid-required-scope' }
  const now = typeof options.now === 'number' ? options.now : Date.now()
  if (typeof grant.expiresAt === 'number' && Number.isFinite(grant.expiresAt) && grant.expiresAt <= now) {
    return { ok: false, reason: 'expired' }
  }
  if (!scopeCovers(scopes, required)) return { ok: false, reason: 'insufficient-scope' }
  return { ok: true, grant }
}

/**
 * 数据：已签发的授权和资源侧要求；算法：只按授权内的作用域给出模式，
 * 未给出授权时返回 `undefined`（由调用方决定是保留原生决策还是收紧）。
 */
export function modeForGrant(grant, requiredScope, options = {}) {
  const verdict = verifyDelegated(grant, requiredScope, options)
  if (!verdict.ok) return verdict.reason === 'insufficient-scope' || verdict.reason === 'expired' ? 'read-only' : undefined
  const scopes = normalizeScopeList(grant.scopes) ?? []
  if (scopes.includes(SCOPE_DANGER)) return 'danger-full-access'
  if (scopes.includes(SCOPE_WRITE)) return 'workspace-write'
  return 'read-only'
}

function normalizeSettings(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const requiredScope = normalizeRequiredScope(raw.requiredScope)
  if (raw.requiredScope !== undefined && raw.requiredScope !== null && requiredScope === null) {
    throw new Error('dsh-med-permissions-delegated-authority: config.requiredScope must be a scope string or a list of scope strings')
  }
  return {requiredScope, requireDelegation: raw.requireDelegation === true, auditCapacity: MAX_AUDIT}
}

function rawServiceOf(service) {
  if (!service || typeof service !== 'object') return service
  const original = service[ORIGINAL]
  if (original && original !== service && typeof original.resolve === 'function') return original
  return service
}

function sessionKeyOf(session) {
  if (!session || typeof session !== 'object') return null
  return typeof session.id === 'string' && session.id ? session.id : null
}

function describe(grant) {
  return {
    tokenId: grant?.tokenId ?? null,
    actorId: grant?.actorId ?? null,
    subjectId: grant?.subjectId ?? null,
    act: grant?.act ?? null,
  }
}

function restoreOwnProperty(target, key, descriptor) {
  if (descriptor) Object.defineProperty(target, key, descriptor)
  else delete target[key]
}

/**
 * 数据：已激活的原生策略服务；算法：在同一实例上挂接委派接口与决策包装，
 * 由 `ctx.effect` 的清理函数在插件卸载时精确还原，绝不注册第二个服务。
 */
export function apply(ctx, config) {
  const settings = normalizeSettings(config)
  let service
  try { service = ctx.sandboxPolicy } catch { service = undefined }
  if (!service && ctx.reflect && typeof ctx.reflect.get === 'function') service = ctx.reflect.get('sandboxPolicy')
  if (!service || typeof service.resolve !== 'function' || typeof service.registerWritableRoot !== 'function') {
    throw new Error('dsh-med-permissions-delegated-authority requires the native @deepseek-ai/dsh-sandbox-policy service on ctx.sandboxPolicy; this mechanism extends that service and never registers its own')
  }
  const target = rawServiceOf(service)
  const originalResolve = target.resolve
  const grants = new WeakMap()
  const grantsById = new Map()
  const audit = []

  const grantOf = session => {
    if (session && typeof session === 'object' && grants.has(session)) return grants.get(session)
    const id = sessionKeyOf(session)
    return id ? grantsById.get(id) : undefined
  }
  const remember = (session, grant) => {
    if (session && typeof session === 'object') grants.set(session, grant)
    const id = sessionKeyOf(session)
    if (id) grantsById.set(id, grant)
  }
  const forget = session => {
    if (session && typeof session === 'object') grants.delete(session)
    const id = sessionKeyOf(session)
    if (id) grantsById.delete(id)
    return id
  }
  const record = (kind, fields) => {
    audit.push({at: Date.now(), kind, ...fields})
    if (audit.length > settings.auditCapacity) audit.splice(0, audit.length - settings.auditCapacity)
  }

  const exchangeForSession = function exchange(session, input) {
    const sessionId = sessionKeyOf(session)
    const result = exchangeToken(input)
    if (!result.ok) {
      record('exchange-denied', {decision: 'deny', reason: result.reason, sessionId})
      return result
    }
    remember(session, result.grant)
    record('exchange-granted', {decision: 'allow', sessionId, scopes: result.grant.scopes, expiresAt: result.grant.expiresAt, ...describe(result.grant)})
    return result
  }

  const verifyOnService = function verify(grant, requiredScope) {
    const required = requiredScope === undefined ? settings.requiredScope : requiredScope
    const verdict = verifyDelegated(grant, required)
    record(verdict.ok ? 'verify-allowed' : 'verify-denied', {
      decision: verdict.ok ? 'allow' : 'deny',
      reason: verdict.reason ?? null,
      requiredScope: normalizeRequiredScope(required) ?? null,
      ...describe(grant),
    })
    return verdict
  }

  const clearDelegation = function clear(session) {
    const sessionId = forget(session)
    record('delegation-cleared', {decision: 'deny', reason: 'cleared', sessionId})
    return true
  }

  const auditLog = function auditLog() {
    return audit.map(entry => ({...entry}))
  }

  const resolveWithDelegation = function resolve(request) {
    const call = request && typeof request === 'object' ? request : {}
    const base = Reflect.apply(originalResolve, target, [call])
    if (!base || typeof base !== 'object') return base
    const sessionId = sessionKeyOf(call.session)
    if (call.mode !== undefined) {
      // The host only sets `mode` for an approved escalation; keep native precedence.
      record('resolve-allowed', {decision: 'allow', reason: 'explicit-mode', mode: base?.mode ?? null, sessionId})
      return base
    }
    const grant = grantOf(call.session)
    if (!grant) {
      if (!settings.requireDelegation) return base
      record('resolve-denied', {decision: 'deny', reason: 'missing-delegation', mode: 'read-only', sessionId})
      return {...base, mode: 'read-only'}
    }
    const required = call.requiredScope === undefined ? settings.requiredScope : call.requiredScope
    const verdict = verifyDelegated(grant, required)
    if (!verdict.ok) {
      record('resolve-denied', {
        decision: 'deny',
        reason: verdict.reason,
        mode: 'read-only',
        sessionId,
        requiredScope: normalizeRequiredScope(required) ?? null,
        ...describe(grant),
      })
      return {...base, mode: 'read-only'}
    }
    const mode = modeForGrant(grant, required)
    record('resolve-allowed', {
      decision: 'allow',
      reason: 'delegated-scopes',
      mode,
      sessionId,
      requiredScope: normalizeRequiredScope(required) ?? null,
      ...describe(grant),
    })
    return {...base, mode}
  }

  const surface = {
    exchangeToken: exchangeForSession,
    verifyDelegated: verifyOnService,
    auditLog,
    delegatedAuthority: {exchange: exchangeForSession, verify: verifyOnService, clear: clearDelegation, auditLog},
  }

  return ctx.effect(() => {
    const previous = new Map([['resolve', Object.getOwnPropertyDescriptor(target, 'resolve')]])
    for (const key of Object.keys(surface)) previous.set(key, Object.getOwnPropertyDescriptor(target, key))
    Object.defineProperty(target, 'resolve', {value: resolveWithDelegation, writable: true, configurable: true, enumerable: false})
    for (const [key, value] of Object.entries(surface)) {
      Object.defineProperty(target, key, {value, writable: true, configurable: true, enumerable: false})
    }
    return () => {
      for (const [key, value] of Object.entries(surface)) {
        if (target[key] === value) restoreOwnProperty(target, key, previous.get(key))
      }
      if (target.resolve === resolveWithDelegation) restoreOwnProperty(target, 'resolve', previous.get('resolve'))
      grantsById.clear()
      audit.length = 0
    }
  })
}