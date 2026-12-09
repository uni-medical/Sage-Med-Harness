// LOCKED: false
// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import { isAbsolute, join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

import { apply, inject, name, createPolicyExtension, installPolicyExtension, __test__ } from './index.mjs'

const {
  evaluateRequest,
  evaluateSession,
  computeRiskScore,
  applyRedaction,
  applyObligations,
  normalizeMode,
  normalizeObligation,
  DEFAULT_POLICIES,
} = __test__

const CARDIOLOGIST = { role: 'cardiologist', department: 'cardiology' }
const CARDIAC_OBJECT = { type: 'cardiac', sensitivity: 2 }
const BUSINESS_HOURS = { hour: 10, requires_baa: false, baa_valid: false }

function fakeHostService({ defaultMode = 'read-only', workspaceRoot = '/tmp/hipaa-root' } = {}) {
  const overrides = new WeakMap()
  const roots = new WeakMap()
  const host = {
    defaultMode,
    workspaceRoot,
    resolve(request = {}) {
      const session = request.session
      const override = session === undefined ? undefined : host.overrideOf(session)
      const extra = session === undefined ? [] : roots.get(session) ?? []
      return {
        mode: request.mode ?? override ?? host.defaultMode,
        workspaceRoot: session?.header?.cwd ?? host.workspaceRoot,
        additionalWritableRoots: [...extra],
      }
    },
    overrideOf(session) {
      return overrides.get(session)
    },
    registerWritableRoot(session, directory) {
      if (!session || typeof session !== 'object') throw new Error('session is required')
      if (typeof directory !== 'string' || !isAbsolute(directory) || directory.includes('\0')) {
        throw new Error(`writable root must be an absolute directory: ${String(directory)}`)
      }
      const list = roots.get(session) ?? []
      list.push(directory)
      roots.set(session, list)
      let active = true
      return () => {
        if (!active) return
        active = false
        const current = roots.get(session) ?? []
        const index = current.indexOf(directory)
        if (index >= 0) current.splice(index, 1)
      }
    },
    __setOverride(session, mode) {
      overrides.set(session, mode)
    },
  }
  return host
}

function fakeSession(cwd = '/tmp/hipaa-session') {
  return { id: `session-${Math.random().toString(16).slice(2)}`, header: { cwd } }
}

function managed(host, session, attributes) {
  const api = createPolicyExtension(host, {})
  const decision = api.setSessionAttributes(session, attributes)
  return { api, decision }
}

test('plugin declares the sandboxPolicy dependency without providing a second provider', () => {
  assert.equal(name, 'hipaa-abac-policy')
  assert.deepEqual(inject, ['sandboxPolicy'])
  assert.equal(typeof apply, 'function')
})

test('Listing 1 default policy allows cardiac read during business hours', () => {
  const decision = evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, 'read', BUSINESS_HOURS)
  assert.equal(decision.decision, 'ALLOW')
  assert.equal(decision.matchedPolicyId, 'hipaa-listing-1-cardio-read')
  assert.deepEqual(decision.obligations, ['log_access', 'sanitize_phi'])
})

test('Listing 1 denies out-of-window, over-sensitivity, wrong role, and invalid actions', () => {
  assert.equal(
    evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, 'read', { hour: 7 }).decision,
    'DENY',
  )
  assert.equal(
    evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, 'read', { hour: 19 }).decision,
    'DENY',
  )
  assert.equal(
    evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, { type: 'cardiac', sensitivity: 5 }, 'read', BUSINESS_HOURS)
      .decision,
    'DENY',
  )
  assert.equal(
    evaluateRequest(DEFAULT_POLICIES, { role: 'billing_clerk' }, CARDIAC_OBJECT, 'read', BUSINESS_HOURS).decision,
    'DENY',
  )
  const invalid = evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, '', BUSINESS_HOURS)
  assert.equal(invalid.decision, 'DENY')
  assert.equal(invalid.reason, 'invalid-action')
})

test('BAA gate denies third-party requests before policy matching', () => {
  const unlicensed = evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, 'read', {
    hour: 10,
    requires_baa: true,
    baa_valid: false,
  })
  assert.equal(unlicensed.decision, 'DENY')
  assert.equal(unlicensed.reason, 'baa-invalid')
  const licensed = evaluateRequest(DEFAULT_POLICIES, CARDIOLOGIST, CARDIAC_OBJECT, 'read', {
    hour: 10,
    requires_baa: true,
    baa_valid: true,
  })
  assert.equal(licensed.decision, 'ALLOW')
})

test('obligation and mode normalization use canonical spellings', () => {
  assert.equal(normalizeObligation('log_access'), 'log_access')
  assert.equal(normalizeObligation('LOG_ACCESS'), 'log_access')
  assert.equal(normalizeObligation('sanitize_phi'), 'sanitize_phi')
  assert.equal(normalizeObligation('terminate_session'), 'TERMINATE_SESSION')
  assert.equal(normalizeObligation('nonsense'), null)
  assert.equal(normalizeMode('WORKSPACE-WRITE'), 'workspace-write')
  assert.equal(normalizeMode('root'), null)
})

test('risk score is the sensitivity sum times the access count', () => {
  assert.equal(computeRiskScore([5, 5], 2), 20)
  assert.equal(computeRiskScore([5, 5, 5], 2), 30)
  assert.equal(computeRiskScore([], 9), 0)
  assert.equal(computeRiskScore([5, -2, 'x'], 2), 10)
})

test('session evaluation is strict above the role threshold and revokes on consent change', () => {
  assert.equal(
    evaluateSession({ user_role: 'cardiologist', consent_status: 'active', phi_sensitivities: [5, 5], phi_access_count: 2 }, { cardiologist: 20 })
      .decision,
    'ALLOW',
  )
  const overThreshold = evaluateSession(
    { user_role: 'cardiologist', consent_status: 'active', phi_sensitivities: [5, 5, 5], phi_access_count: 2 },
    { cardiologist: 20 },
  )
  assert.equal(overThreshold.decision, 'DENY')
  assert.deepEqual(overThreshold.obligations, ['TERMINATE_SESSION'])
  const billing = evaluateSession(
    { user_role: 'billing_specialist', consent_status: 'active', phi_sensitivities: [5, 5], phi_access_count: 2 },
    { billing_specialist: 10 },
  )
  assert.equal(billing.decision, 'DENY')
  const revoked = evaluateSession(
    { user_role: 'cardiologist', consent_status: 'revoked', phi_sensitivities: [], phi_access_count: 0 },
    { cardiologist: 20 },
  )
  assert.equal(revoked.decision, 'DENY')
  assert.deepEqual(revoked.obligations, ['TERMINATE_SESSION', 'DELETE_CACHED_PHI'])
})

test('redaction modes cover redact-all, demo de-identification, and code masking', () => {
  assert.equal(applyRedaction('Jane Roe 1970-01-01', 'REDACT_ALL'), '[REDACTED]')
  const demo = applyRedaction('Jane Roe born 1970-01-01', 'REDACT_DEMO')
  assert.equal(demo.includes('Jane Roe'), false)
  assert.equal(demo.includes('1970-01-01'), false)
  assert.equal(applyRedaction('diagnosis I10 today', 'MASK_CODES'), 'diagnosis [ICD10] today')
  assert.equal(applyObligations('secret', ['sanitize_phi', 'REDACT_ALL']), '[REDACTED]')
})

test('setSessionAttributes reports the re-evaluated decision and computes cumulative risk', () => {
  const host = fakeHostService({ defaultMode: 'workspace-write' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  const first = api.setSessionAttributes(session, {
    user_role: 'cardiologist',
    consent_status: 'active',
    phi_access_count: 2,
    phi_sensitivities: [5, 5],
  })
  assert.equal(first.decision, 'ALLOW')
  assert.equal(first.risk_score, 20)
  const second = api.setSessionAttributes(session, { phi_sensitivities: [5, 5, 5] })
  assert.equal(second.decision, 'DENY')
  assert.equal(second.risk_score, 30)
  assert.equal(api.getSessionAttributes(session).phi_access_count, 2)
})

test('ABAC ALLOW does not widen a read-only host default', () => {
  const host = fakeHostService({ defaultMode: 'read-only' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  api.setSessionAttributes(session, { user_role: 'cardiologist', phi_sensitivities: [5, 5], phi_access_count: 2 })
  assert.equal(api.resolve({ session }).mode, 'read-only')
})

test('an explicit host mode event is honoured for an allowed session', () => {
  const host = fakeHostService({ defaultMode: 'read-only' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  api.setSessionAttributes(session, { user_role: 'cardiologist', phi_sensitivities: [5, 5], phi_access_count: 2 })
  host.__setOverride(session, 'workspace-write')
  assert.equal(api.overrideOf(session), 'workspace-write')
  assert.equal(api.resolve({ session }).mode, 'workspace-write')
  assert.equal(api.resolve({ session, mode: 'danger-full-access' }).mode, 'danger-full-access')
})

test('a denial outranks the host mode event and drops extra writable roots', () => {
  const host = fakeHostService({ defaultMode: 'workspace-write' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  api.setSessionAttributes(session, {
    user_role: 'billing_specialist',
    phi_sensitivities: [5, 5],
    phi_access_count: 2,
  })
  host.__setOverride(session, 'workspace-write')
  const resolved = api.resolve({ session })
  assert.equal(resolved.mode, 'read-only')
  assert.deepEqual(resolved.additionalWritableRoots, [])
  assert.equal(api.overrideOf(session), 'workspace-write')
})

test('consent revocation denies and requests session termination plus PHI cache deletion', () => {
  const host = fakeHostService({ defaultMode: 'workspace-write' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  api.setSessionAttributes(session, { user_role: 'cardiologist', phi_sensitivities: [], phi_access_count: 0 })
  host.__setOverride(session, 'workspace-write')
  assert.equal(api.resolve({ session }).mode, 'workspace-write')
  const revoked = api.setSessionAttributes(session, { consent_status: 'revoked' })
  assert.equal(revoked.decision, 'DENY')
  assert.deepEqual(revoked.obligations, ['TERMINATE_SESSION', 'DELETE_CACHED_PHI'])
  assert.equal(api.overrideOf(session), 'workspace-write')
  assert.equal(api.resolve({ session }).mode, 'read-only')
})

test('untracked sessions keep the host resolution unchanged', async () => {
  const host = fakeHostService({ defaultMode: 'workspace-write' })
  const session = fakeSession()
  const api = createPolicyExtension(host, {})
  assert.equal(api.resolve({ session }).mode, 'workspace-write')
  assert.equal(api.getSessionAttributes(session), null)
})

test('writable roots stay session-scoped and revocable', () => {
  const host = fakeHostService()
  const session = fakeSession()
  const other = fakeSession()
  const api = createPolicyExtension(host, {})
  const directory = mkdtempSync(join(tmpdir(), 'hipaa-abac-roots-'))
  try {
    const dispose = api.registerWritableRoot(session, directory)
    assert.equal(typeof dispose, 'function')
    assert.equal(api.resolve({ session }).additionalWritableRoots.includes(directory), true)
    assert.equal(api.resolve({ session: other }).additionalWritableRoots.includes(directory), false)
    assert.throws(() => api.registerWritableRoot(session, 'relative/dir'), /absolute/)
    dispose()
    assert.equal(api.resolve({ session }).additionalWritableRoots.includes(directory), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('installing on the live service decorates it in place and disposes cleanly', () => {
  const host = fakeHostService({ defaultMode: 'read-only' })
  const before = host.resolve({})
  const api = installPolicyExtension(host, {})
  assert.equal(host.resolve, api.resolve)
  assert.equal(host.resolve({}).mode, before.mode)
  assert.equal(installPolicyExtension(host, {}), api)
  api.dispose()
  assert.deepEqual(host.resolve({}), before)
  assert.equal(host.setSessionAttributes, undefined)
})

test('apply decorates the active host sandboxPolicy instead of providing a second one', () => {
  const host = fakeHostService({ defaultMode: 'workspace-write' })
  const ctx = { reflect: { get: (serviceName) => (serviceName === 'sandboxPolicy' ? host : undefined) } }
  const api = apply(ctx, {})
  assert.equal(host.resolve, api.resolve)
  assert.equal(host.defaultMode, 'workspace-write')
  const session = fakeSession()
  api.setSessionAttributes(session, { consent_status: 'revoked' })
  assert.equal(host.resolve({ session }).mode, 'read-only')
  api.dispose()
  assert.equal(host.resolve({ session }).mode, 'workspace-write')
})

test('apply fails with a clear error when the host service is missing', () => {
  assert.throws(
    () => apply({ reflect: { get: () => undefined } }, {}),
    /requires the host sandboxPolicy service/,
  )
})

test('apply registers a lifecycle effect when the context supports it', () => {
  const host = fakeHostService()
  const originalResolve = host.resolve
  let cleanup = null
  const ctx = {
    reflect: { get: () => host },
    effect(fn, label) {
      assert.equal(label, 'hipaa-abac-policy')
      cleanup = fn()
      return () => cleanup?.()
    },
  }
  const api = apply(ctx, {})
  assert.equal(typeof api.setSessionAttributes, 'function')
  assert.equal(host.resolve, api.resolve)
  cleanup()
  assert.equal(host.resolve, originalResolve)
})

test('evaluateRequest is exposed as a pure service method for the frozen contract', () => {
  const host = fakeHostService()
  const api = createPolicyExtension(host, {})
  const decision = api.evaluateRequest(CARDIOLOGIST, CARDIAC_OBJECT, 'read', BUSINESS_HOURS)
  assert.equal(decision.decision, 'ALLOW')
  const denied = api.evaluateRequest(CARDIOLOGIST, CARDIAC_OBJECT, 'read', { hour: 23 })
  assert.equal(denied.decision, 'DENY')
})

/**
 * Installed-instance self-check used by the catalog runtime check. It runs
 * against the real DSH host (real Session, real sandboxPolicy service) and
 * never re-applies the plugin.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtime check requires the DSH context')
  const service = ctx.reflect.get('sandboxPolicy')
  assert.ok(service, 'sandboxPolicy service is available')
  assert.equal(typeof service.resolve, 'function')
  assert.equal(typeof service.overrideOf, 'function')
  assert.equal(typeof service.registerWritableRoot, 'function')
  assert.equal(typeof service.setSessionAttributes, 'function')
  assert.equal(typeof service.evaluateRequest, 'function')
  assert.ok(!('defaultMode' in service) || typeof service.defaultMode === 'string')

  const cwd = mkdtempSync(join(tmpdir(), 'hipaa-abac-session-'))
  try {
    const session = await ctx.sessions.create(undefined, { meta: { cwd } })
    const attributes = {
      user_role: 'cardiologist',
      consent_status: 'active',
      phi_access_count: 2,
      phi_sensitivities: [5, 5],
    }
    const evaluated = service.setSessionAttributes(session, attributes)
    assert.equal(evaluated.decision, 'ALLOW')
    assert.equal(evaluated.risk_score, 20)

    const baseline = service.resolve({ session })
    assert.equal(baseline.workspaceRoot, cwd)
    assert.equal(service.overrideOf(session) ?? null, null)
    assert.notEqual(baseline.mode, 'danger-full-access')

    session.append('sandbox/mode', { mode: 'workspace-write' })
    assert.equal(service.overrideOf(session), 'workspace-write')
    assert.equal(service.resolve({ session }).mode, 'workspace-write')

    const revoked = service.setSessionAttributes(session, { consent_status: 'revoked' })
    assert.equal(revoked.decision, 'DENY')
    assert.ok(revoked.obligations.includes('TERMINATE_SESSION'))
    assert.ok(revoked.obligations.includes('DELETE_CACHED_PHI'))
    assert.equal(service.resolve({ session }).mode, 'read-only')
    return true
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export const check = runtimeCheck