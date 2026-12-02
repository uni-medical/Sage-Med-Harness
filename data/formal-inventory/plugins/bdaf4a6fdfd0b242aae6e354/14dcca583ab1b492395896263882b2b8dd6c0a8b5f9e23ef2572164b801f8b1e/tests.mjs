// LOCKED: false
// LOCKED: false
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {apply, exchangeToken, inject, intersectScopes, modeForGrant, name, normalizeScopeList, verifyDelegated} from './index.mjs'

const SUBJECT_ID = 'user-1'
const ACTOR_ID = 'clinical-orchestrator'
const CLINICAL = 'clinical_data:read'
const BILLING = 'billing_data:read'
const WRITE = 'sandbox:workspace-write'
const DANGER = 'sandbox:danger-full-access'
const HOUR = 3_600_000
const MODES = ['read-only', 'workspace-write', 'danger-full-access']

function tokens(subjectScopes, actorScopes, extra = {}) {
  return {
    subjectToken: {subjectId: SUBJECT_ID, scopes: subjectScopes, ...(extra.subject ?? {})},
    actorToken: {actorId: ACTOR_ID, scopes: actorScopes, ...(extra.actor ?? {})},
  }
}

test('exports the delegation extension contract and never claims the native service', () => {
  assert.equal(name, 'dsh-med-permissions-delegated-authority')
  assert.deepEqual(inject, ['sandboxPolicy'])
  assert.equal(typeof apply, 'function')
  assert.equal(typeof exchangeToken, 'function')
  assert.equal(typeof verifyDelegated, 'function')
  assert.equal(typeof modeForGrant, 'function')
  assert.deepEqual(normalizeScopeList([CLINICAL, CLINICAL]), [CLINICAL])
  assert.equal(normalizeScopeList(CLINICAL), null)
  assert.deepEqual(intersectScopes([CLINICAL, BILLING], [BILLING]), [BILLING])
})

test('exchangeToken attenuates user authority by the acting agent authority', () => {
  const exchanged = exchangeToken(tokens([CLINICAL, BILLING, WRITE], [CLINICAL]))
  assert.equal(exchanged.ok, true)
  assert.deepEqual(exchanged.grant.scopes, [CLINICAL])
  assert.equal(exchanged.grant.subjectId, SUBJECT_ID)
  assert.equal(exchanged.grant.actorId, ACTOR_ID)
  assert.deepEqual(exchanged.grant.act, {sub: ACTOR_ID, actFor: SUBJECT_ID})
  assert.equal(exchanged.grant.expiresAt, null)
})

test('exchangeToken narrows to the requested subset and never widens it', () => {
  const narrowed = exchangeToken({...tokens([CLINICAL, WRITE], [CLINICAL, WRITE]), requestedScope: [WRITE]})
  assert.equal(narrowed.ok, true)
  assert.deepEqual(narrowed.grant.scopes, [WRITE])
  const impossible = exchangeToken({...tokens([CLINICAL, WRITE], [CLINICAL, WRITE]), requestedScope: [BILLING]})
  assert.equal(impossible.ok, true)
  assert.deepEqual(impossible.grant.scopes, [])
  assert.equal(verifyDelegated(impossible.grant, [BILLING]).reason, 'insufficient-scope')
})

test('exchangeToken rejects malformed token pairs', () => {
  assert.equal(exchangeToken(undefined).reason, 'missing-token-pair')
  assert.equal(exchangeToken({actorToken: {actorId: ACTOR_ID, scopes: []}}).reason, 'missing-subject-token')
  assert.equal(exchangeToken({subjectToken: {subjectId: SUBJECT_ID, scopes: []}}).reason, 'missing-actor-token')
  assert.equal(exchangeToken(tokens([CLINICAL], [CLINICAL], {subject: {subjectId: ''}})).reason, 'missing-subject-id')
  assert.equal(exchangeToken(tokens([CLINICAL], [CLINICAL], {actor: {actorId: undefined}})).reason, 'missing-actor-id')
  assert.equal(exchangeToken(tokens(CLINICAL, [CLINICAL])).reason, 'invalid-subject-scopes')
  assert.equal(exchangeToken(tokens([CLINICAL], 'clinical')).reason, 'invalid-actor-scopes')
  assert.equal(exchangeToken({...tokens([CLINICAL], [CLINICAL]), requestedScope: 7}).reason, 'invalid-requested-scope')
})

test('exchangeToken keeps the earliest expiry and does not pre-judge staleness', () => {
  const now = Date.now()
  const exchanged = exchangeToken(tokens([CLINICAL], [CLINICAL], {
    subject: {expiresAt: now + 5000},
    actor: {expiresAt: now + HOUR},
  }))
  assert.equal(exchanged.ok, true)
  assert.equal(exchanged.grant.expiresAt, now + 5000)
  const stale = exchangeToken(tokens([CLINICAL], [CLINICAL], {
    subject: {expiresAt: now - 60_000},
    actor: {expiresAt: now + HOUR},
  }))
  assert.equal(stale.ok, true, 'exchange must mint the grant and let the resource-side decision judge freshness')
  assert.ok(stale.grant.expiresAt <= now)
  assert.equal(verifyDelegated(stale.grant, [CLINICAL]).reason, 'expired')
})

test('verifyDelegated enforces identity, act claim, expiry and scope coverage', () => {
  const exchanged = exchangeToken(tokens([CLINICAL], [CLINICAL]))
  const grant = exchanged.grant
  assert.equal(verifyDelegated(grant, [CLINICAL]).ok, true)
  assert.equal(verifyDelegated(grant, []).ok, true)
  assert.equal(verifyDelegated(grant).ok, true)
  assert.equal(verifyDelegated(grant, [BILLING]).reason, 'insufficient-scope')
  assert.match(verifyDelegated(grant, [BILLING]).reason, /scope/i)
  assert.equal(verifyDelegated(undefined, [CLINICAL]).reason, 'missing-grant')
  assert.equal(verifyDelegated({...grant, tokenId: ''}, [CLINICAL]).reason, 'missing-token-id')
  assert.equal(verifyDelegated({...grant, actorId: ''}, [CLINICAL]).reason, 'missing-actor-id')
  assert.equal(verifyDelegated({...grant, act: undefined}, [CLINICAL]).reason, 'missing-act-claim')
  assert.equal(verifyDelegated({...grant, act: {sub: 'mallory', actFor: SUBJECT_ID}}, [CLINICAL]).reason, 'act-claim-mismatch')
  assert.equal(verifyDelegated({...grant, scopes: 'clinical'}, [CLINICAL]).reason, 'invalid-grant-scopes')
  assert.equal(verifyDelegated(grant, 42).reason, 'invalid-required-scope')
  assert.equal(verifyDelegated({...grant, expiresAt: Date.now() - 1}, [CLINICAL]).reason, 'expired')
  assert.match(verifyDelegated({...grant, expiresAt: Date.now() - 1}, [CLINICAL]).reason, /expir/i)
})

test('modeForGrant maps granted scopes onto the native mode vocabulary only', () => {
  const readOnly = exchangeToken(tokens([CLINICAL], [CLINICAL])).grant
  const writable = exchangeToken(tokens([CLINICAL, WRITE], [CLINICAL, WRITE])).grant
  const danger = exchangeToken(tokens([DANGER], [DANGER])).grant
  assert.equal(modeForGrant(readOnly, [CLINICAL]), 'read-only')
  assert.equal(modeForGrant(writable, [CLINICAL]), 'workspace-write')
  assert.equal(modeForGrant(danger, [DANGER]), 'danger-full-access')
  assert.equal(modeForGrant(writable, [BILLING]), 'read-only')
  assert.equal(modeForGrant(readOnly, [WRITE]), 'read-only')
  assert.equal(modeForGrant(undefined, [CLINICAL]), undefined)
})

/** 数据：与原生服务接口同形的内存替身；算法：仅记录注册，用于验证插件是否扩展而非替换服务。 */
function nativeServiceStub() {
  const roots = new Map()
  return {
    defaultMode: 'workspace-write',
    resolve(request = {}) {
      const registered = request.session ? roots.get(request.session.id) : undefined
      return {
        mode: request.mode ?? this.defaultMode,
        workspaceRoot: request.session?.header?.cwd,
        ...(registered?.length ? {additionalWritableRoots: [...registered]} : {}),
      }
    },
    registerWritableRoot(session, dir) {
      roots.set(session.id, [...(roots.get(session.id) ?? []), dir])
      return () => roots.set(session.id, (roots.get(session.id) ?? []).filter(entry => entry !== dir))
    },
    overrideOf() {
      return undefined
    },
  }
}

function stubContext(service) {
  const provided = []
  const disposers = []
  return {
    provided,
    disposers,
    ctx: {
      sandboxPolicy: service,
      provide(serviceName) {
        provided.push(serviceName)
        throw new Error('the delegation mechanism must not register a second ' + serviceName + ' service')
      },
      effect(execute) {
        const disposer = execute()
        disposers.push(disposer)
        return disposer
      },
    },
  }
}

test('apply extends the native sandbox policy in place instead of providing a second one', () => {
  const service = nativeServiceStub()
  const harness = stubContext(service)
  apply(harness.ctx, {})
  assert.deepEqual(harness.provided, [], 'no second service may be registered')
  assert.equal(service.defaultMode, 'workspace-write', 'the native default mode must survive')
  for (const method of ['exchangeToken', 'verifyDelegated', 'auditLog']) assert.equal(typeof service[method], 'function')
  assert.equal(typeof service.delegatedAuthority.exchange, 'function')
  assert.equal(typeof service.delegatedAuthority.verify, 'function')
  assert.equal(typeof service.delegatedAuthority.clear, 'function')

  const session = {id: 'session-1', header: {cwd: '/work'}}
  assert.equal(service.resolve({session}).mode, 'workspace-write')
  assert.equal(service.overrideOf(session), undefined)

  const attenuated = service.exchangeToken(session, tokens([CLINICAL, WRITE], [CLINICAL]))
  assert.equal(attenuated.ok, true)
  assert.deepEqual(attenuated.grant.scopes, [CLINICAL])
  assert.equal(service.resolve({session}).mode, 'read-only')
  assert.equal(service.resolve({session, requiredScope: [BILLING]}).mode, 'read-only')
  assert.equal(service.verifyDelegated(attenuated.grant, [CLINICAL]).ok, true)
  assert.equal(service.verifyDelegated(attenuated.grant, [BILLING]).reason, 'insufficient-scope')

  const widened = service.exchangeToken(session, tokens([CLINICAL, WRITE], [CLINICAL, WRITE]))
  assert.deepEqual(widened.grant.scopes, [CLINICAL, WRITE])
  assert.equal(service.resolve({session}).mode, 'workspace-write')
  assert.equal(service.resolve({session, requiredScope: [BILLING]}).mode, 'read-only')
  assert.equal(service.resolve({session, mode: 'danger-full-access'}).mode, 'danger-full-access', 'an explicit per-call mode keeps native precedence')

  const revoke = service.registerWritableRoot(session, '/work/granted')
  assert.deepEqual(service.resolve({session}), {mode: 'workspace-write', workspaceRoot: '/work', additionalWritableRoots: ['/work/granted']})
  revoke()
  assert.equal(service.resolve({session}).additionalWritableRoots, undefined)

  const log = service.auditLog()
  assert.ok(log.length >= 5)
  assert.ok(log.some(entry => entry.kind === 'exchange-granted' && entry.decision === 'allow' && entry.actorId === ACTOR_ID))
  assert.ok(log.some(entry => entry.kind === 'verify-denied' && entry.decision === 'deny' && entry.reason === 'insufficient-scope'))
  assert.ok(log.some(entry => entry.kind === 'resolve-denied' && entry.decision === 'deny'))
  assert.ok(JSON.stringify(log).includes(ACTOR_ID))
  assert.ok(JSON.stringify(log).includes(SUBJECT_ID))

  assert.equal(service.delegatedAuthority.clear(session), true)
  assert.equal(service.resolve({session}).mode, 'workspace-write', 'clearing the grant restores the native decision')

  harness.disposers[0]()
  assert.equal(service.resolve({session}).mode, 'workspace-write')
  assert.equal(service.exchangeToken, undefined, 'unloading the plugin must remove the added surface')
  assert.equal(service.verifyDelegated, undefined)
  assert.equal(service.auditLog, undefined)
  assert.equal(typeof service.registerWritableRoot, 'function', 'native methods must be untouched')
})

test('requireDelegation fails closed for sessions without a grant', () => {
  const service = nativeServiceStub()
  const harness = stubContext(service)
  apply(harness.ctx, {requireDelegation: true})
  const session = {id: 'session-2', header: {cwd: '/work'}}
  assert.equal(service.resolve({session}).mode, 'read-only')
  assert.equal(service.resolve({session, requiredScope: [CLINICAL]}).mode, 'read-only')
  assert.ok(service.auditLog().some(entry => entry.kind === 'resolve-denied' && entry.reason === 'missing-delegation'))
  harness.disposers[0]()
})

test('apply refuses to run without the native sandbox policy', () => {
  assert.throws(() => apply({}, {}), /native @deepseek-ai\/dsh-sandbox-policy/)
  assert.throws(() => apply({reflect: {get: () => undefined}, effect() {}}, {}), /native @deepseek-ai\/dsh-sandbox-policy/)
  assert.throws(() => apply({sandboxPolicy: {resolve() {}}, effect() {}}, {}), /native @deepseek-ai\/dsh-sandbox-policy/)
  assert.throws(() => apply({sandboxPolicy: nativeServiceStub(), effect() {}}, {requiredScope: 3}), /requiredScope/)
})

/**
 * 数据：真实宿主上下文；算法：在真实会话上验证授权只能收窄原生模式、原生写根注册仍可观察、
 * 审计记录携带代理身份，绝不依赖插件自述。
 */
export async function runtimeCheck(ctx, assert) {
  const policy = ctx.sandboxPolicy ?? ctx.reflect.get('sandboxPolicy')
  assert.ok(policy && typeof policy === 'object', 'the host must expose the native sandboxPolicy service')
  for (const method of ['resolve', 'registerWritableRoot', 'overrideOf', 'exchangeToken', 'verifyDelegated', 'auditLog']) {
    assert.equal(typeof policy[method], 'function', 'sandboxPolicy.' + method + ' must be available on the live service')
  }
  assert.ok(MODES.includes(policy.defaultMode), 'the native defaultMode must still be a native mode value')

  const dir = await mkdtemp(join(tmpdir(), 'dsh-med-delegation-'))
  let session
  try {
    session = ctx.sessions.create(undefined, {meta: {cwd: dir}})
    const cwd = session.header.cwd
    assert.equal(typeof cwd, 'string')
    const baseline = policy.resolve({session})
    assert.equal(baseline.workspaceRoot, cwd, 'the native resolve must keep authority over the workspace root')
    assert.ok(MODES.includes(baseline.mode))
    assert.ok(policy.overrideOf(session) === undefined || MODES.includes(policy.overrideOf(session)))

    const grantedDir = join(cwd, 'granted-subdir')
    await mkdir(grantedDir)
    const revoke = policy.registerWritableRoot(session, grantedDir)
    assert.ok((policy.resolve({session}).additionalWritableRoots ?? []).includes(grantedDir), 'native writable-root registration must remain observable')
    revoke()
    assert.ok(!(policy.resolve({session}).additionalWritableRoots ?? []).includes(grantedDir))

    const attenuated = policy.exchangeToken(session, tokens([CLINICAL, BILLING, WRITE], [CLINICAL]))
    assert.equal(attenuated.ok, true)
    assert.deepEqual(attenuated.grant.scopes, [CLINICAL])
    assert.equal(attenuated.grant.act.sub, ACTOR_ID)
    assert.equal(attenuated.grant.act.actFor, SUBJECT_ID)
    assert.equal(policy.resolve({session}).mode, 'read-only')
    assert.equal(policy.resolve({session, requiredScope: [BILLING]}).mode, 'read-only')
    assert.equal(policy.verifyDelegated(attenuated.grant, [BILLING]).ok, false)
    assert.match(policy.verifyDelegated(attenuated.grant, [BILLING]).reason, /scope/i)
    assert.equal(policy.verifyDelegated(attenuated.grant, [CLINICAL]).ok, true)

    const widened = policy.exchangeToken(session, tokens([CLINICAL, WRITE], [CLINICAL, WRITE]))
    assert.deepEqual(widened.grant.scopes, [CLINICAL, WRITE])
    assert.equal(policy.resolve({session}).mode, 'workspace-write')
    assert.equal(policy.resolve({session, requiredScope: [BILLING]}).mode, 'read-only')

    const danger = policy.exchangeToken(session, tokens([DANGER], [DANGER]))
    assert.deepEqual(danger.grant.scopes, [DANGER])
    assert.equal(policy.resolve({session}).mode, 'danger-full-access')

    const stale = policy.exchangeToken(session, tokens([CLINICAL], [CLINICAL], {
      subject: {expiresAt: Date.now() - 60_000},
      actor: {expiresAt: Date.now() + HOUR},
    }))
    assert.equal(stale.ok, true)
    assert.ok(stale.grant.expiresAt <= Date.now())
    assert.equal(policy.verifyDelegated(stale.grant, [CLINICAL]).ok, false)
    assert.match(policy.verifyDelegated(stale.grant, [CLINICAL]).reason, /expir/i)

    const log = policy.auditLog()
    assert.ok(Array.isArray(log) && log.length >= 4, 'the audit log must record the delegation decisions')
    const serialized = JSON.stringify(log)
    assert.ok(serialized.includes(ACTOR_ID), 'audit entries must carry the acting identity')
    assert.ok(log.some(entry => entry.decision === 'allow' || /allow|grant/i.test(String(entry.kind))))
    assert.ok(log.some(entry => entry.decision === 'deny' || /deny|denied|insufficient|reject/i.test(String(entry.kind))))
  } finally {
    if (session && typeof policy.delegatedAuthority?.clear === 'function') policy.delegatedAuthority.clear(session)
    await rm(dir, {recursive: true, force: true})
  }
}