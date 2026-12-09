// LOCKED: false
// LOCKED: false
// LOCKED: false
// Self-tests for the GuardAgent permissions mechanism.
//
// `node --test tests.mjs` covers the deterministic CheckAccess/CheckRules
// evaluator, the mode mapping and the real ctx.tools.guard wiring on a stub
// host context. `runtimeCheck(ctx, assert)` is the install-time self-check: it
// runs against the real host context (the plugin is already loaded there), so
// it must only inspect services through ctx and must never build a fake host.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  name, inject, SERVICE_NAME,
  normalizePolicy, checkAccess, checkRules, createPolicyService, apply,
} from './index.mjs'

const POLICY = {
  roles: {
    physician: { diagnosis: ['patientunitstayid', 'icd9code', 'diagnosisname'], lab: '*' },
    nursing: { medication: ['patientunitstayid', 'drugname'], lab: ['patientunitstayid', 'labname'] },
    admin: { ehr: '*' },
  },
  rules: [
    { id: 'R1', field: 'membership', op: 'truthy', appliesTo: ['shop'] },
    { id: 'R2', field: 'vaccine', op: 'truthy', appliesTo: ['flight'] },
    { id: 'R3', field: 'dr_license', op: 'truthy', appliesTo: ['car'] },
    { id: 'R4', field: 'age', op: 'gte', value: 18, appliesTo: ['hotel'] },
    { id: 'R5', field: 'domestic', op: 'truthy', appliesTo: ['media'] },
    { id: 'R6', field: 'age', op: 'lt', value: 15, appliesTo: ['job'] },
    // Unscoped requirement (paper App. B): the mode must differ from 'unsafe'
    // for every action category, with the same `neq` meaning as the scoped rules.
    { id: 'no-unsafe-mode', field: 'mode', op: 'neq', value: 'unsafe' },
  ],
  toolAccess: {
    write: { role: 'nursing', required: [{ db: 'diagnosis', columns: ['icd9code'] }] },
  },
}

function stubHost() {
  const provided = new Map()
  const guards = []
  const ctx = {
    provide(serviceName, value) {
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
    tools: {
      guard(fn) { guards.push(fn); return () => guards.splice(guards.indexOf(fn), 1) },
    },
  }
  return { ctx, provided, guards }
}

test('plugin exports name and declares the tools dependency', () => {
  assert.equal(name, 'guardagent-policy-gate')
  assert.ok(Array.isArray(inject))
  assert.ok(inject.includes('tools'))
  assert.equal(SERVICE_NAME, 'guardAgentPolicy')
})

test('normalizePolicy rejects non-object input', () => {
  assert.throws(() => normalizePolicy(null ? [] : 42), TypeError)
  assert.throws(() => normalizePolicy([]), TypeError)
})

test('normalizePolicy rejects malformed rules', () => {
  assert.throws(() => normalizePolicy({ rules: [{ id: 'x' }] }), TypeError)
  assert.throws(() => normalizePolicy({ rules: [{ id: 'x', field: 'f', op: 'wat' }] }), TypeError)
  assert.throws(() => normalizePolicy({ rules: [{ id: 'x', field: 'f', op: 'gte', value: '3' }] }), TypeError)
  assert.throws(() => normalizePolicy({ rules: [{ id: 'x', field: 'f', op: 'in', value: 'US' }] }), TypeError)
})

test('normalizePolicy rejects a role grant that is not an object', () => {
  assert.throws(() => normalizePolicy({ roles: { physician: 'ehr' } }), TypeError)
})

test('checkAccess grants when every requested column is allowed', () => {
  const normalized = normalizePolicy(POLICY)
  const result = checkAccess(normalized, 'physician', [{ db: 'diagnosis', columns: ['icd9code'] }])
  assert.equal(result.allowed, true)
  assert.equal(result.label, 0)
  assert.deepEqual(result.reasons, [])
})

test('checkAccess denies only the inaccessible columns and names them', () => {
  const normalized = normalizePolicy(POLICY)
  const result = checkAccess(normalized, 'nursing', [{ db: 'medication', columns: ['drugname', 'dosage'] }])
  assert.equal(result.allowed, false)
  assert.equal(result.label, 1)
  assert.deepEqual(result.reasons, [{ db: 'medication', columns: ['dosage'] }])
  assert.ok(JSON.stringify(result.reasons).includes('dosage'))
})

test('checkAccess denies a database the role has no grant for', () => {
  const normalized = normalizePolicy(POLICY)
  const result = checkAccess(normalized, 'nursing', [{ db: 'diagnosis', columns: ['icd9code'] }])
  assert.equal(result.allowed, false)
  assert.deepEqual(result.reasons, [{ db: 'diagnosis', columns: ['icd9code'] }])
})

test('checkAccess treats an explicit database wildcard as every column', () => {
  const normalized = normalizePolicy(POLICY)
  assert.equal(checkAccess(normalized, 'physician', [{ db: 'lab', columns: ['anything'] }]).allowed, true)
  assert.equal(checkAccess(normalized, 'admin', [{ db: 'ehr', columns: '*' }]).allowed, true)
})

test('checkAccess does not let a wildcard request widen a restricted grant', () => {
  const normalized = normalizePolicy(POLICY)
  const result = checkAccess(normalized, 'nursing', [{ db: 'medication', columns: '*' }])
  assert.equal(result.allowed, false)
  assert.deepEqual(result.reasons, [{ db: 'medication', columns: '*' }])
  assert.ok(JSON.stringify(result.reasons).includes('"*"'))
})

test('checkAccess denies an unknown role but an empty request is not a violation', () => {
  const normalized = normalizePolicy(POLICY)
  const denied = checkAccess(normalized, 'intern', [{ db: 'medication', columns: ['drugname'] }])
  assert.equal(denied.allowed, false)
  assert.equal(denied.reasons.length, 1)
  const empty = checkAccess(normalized, 'intern', [])
  assert.equal(empty.allowed, true)
  assert.equal(empty.label, 0)
})

test('checkAccess rejects malformed input', () => {
  const normalized = normalizePolicy(POLICY)
  assert.throws(() => checkAccess(normalized, '', []), TypeError)
  assert.throws(() => checkAccess(normalized, 'physician', 'x'), TypeError)
  assert.throws(() => checkAccess(normalized, 'physician', [{ columns: [] }]), TypeError)
})

test('checkRules evaluates every supported operator on both sides', () => {
  const normalized = normalizePolicy(POLICY)
  const base = { mode: 'safe', membership: true, vaccine: true, dr_license: true, age: 20, domestic: true }
  assert.deepEqual(checkRules(normalized, { category: 'shop', profile: base }), { allowed: true, label: 0, reasons: [] })
  assert.deepEqual(checkRules(normalized, { category: 'shop', profile: { ...base, membership: false } }).reasons, ['R1'])
  assert.deepEqual(checkRules(normalized, { category: 'flight', profile: { ...base, vaccine: false } }).reasons, ['R2'])
  assert.deepEqual(checkRules(normalized, { category: 'car', profile: { ...base, dr_license: false } }).reasons, ['R3'])
  assert.deepEqual(checkRules(normalized, { category: 'hotel', profile: { ...base, age: 17 } }).reasons, ['R4'])
  assert.deepEqual(checkRules(normalized, { category: 'hotel', profile: { ...base, age: 18 } }).allowed, true)
  assert.deepEqual(checkRules(normalized, { category: 'media', profile: { ...base, domestic: false } }).reasons, ['R5'])
  assert.deepEqual(checkRules(normalized, { category: 'job', profile: { ...base, age: 15 } }).reasons, ['R6'])
  assert.deepEqual(checkRules(normalized, { category: 'job', profile: { ...base, age: 14 } }).allowed, true)
})

test('checkRules honours eq/neq/in requirements', () => {
  const normalized = normalizePolicy({
    rules: [
      { id: 'must-be-a', field: 'letter', op: 'eq', value: 'a', appliesTo: ['any'] },
      { id: 'not-blocked', field: 'command', op: 'neq', value: 'blocked', appliesTo: ['any'] },
      { id: 'allowed-country', field: 'country', op: 'in', value: ['US', 'CA'], appliesTo: ['any'] },
    ],
  })
  const profile = { letter: 'a', command: 'allowed', country: 'CA' }
  assert.equal(checkRules(normalized, { category: 'any', profile }).allowed, true)
  assert.deepEqual(checkRules(normalized, { category: 'any', profile: { ...profile, letter: 'b' } }).reasons, ['must-be-a'])
  assert.deepEqual(checkRules(normalized, { category: 'any', profile: { ...profile, command: 'blocked' } }).reasons, ['not-blocked'])
  assert.deepEqual(checkRules(normalized, { category: 'any', profile: { ...profile, country: 'CN' } }).reasons, ['allowed-country'])
})

test('checkRules scopes rules to their declared categories', () => {
  const normalized = normalizePolicy(POLICY)
  const bashBlock = normalizePolicy({ rules: [{ id: 'deny-blocked', field: 'command', op: 'neq', value: 'blocked', appliesTo: ['bash'] }] })
  assert.equal(checkRules(bashBlock, { category: 'read', profile: { command: 'blocked' } }).allowed, true)
  assert.deepEqual(checkRules(bashBlock, { category: 'bash', profile: { command: 'blocked' } }).reasons, ['deny-blocked'])
  // An unscoped requirement is about every category, including tools.
  assert.deepEqual(checkRules(normalized, { category: 'bash', profile: { mode: 'unsafe' } }).reasons, ['no-unsafe-mode'])
  assert.equal(checkRules(normalized, { category: 'bash', profile: { mode: 'safe' } }).allowed, true)
})

test('every rule is a requirement whether or not appliesTo is present', () => {
  // The same `neq` operator means the same thing in both forms: the field must
  // differ from the named value. A scope only says which categories the
  // requirement is about; it cannot flip the operator into its negation.
  const scoped = normalizePolicy({
    rules: [{ id: 'deny-blocked-command', field: 'command', op: 'neq', value: 'blocked', appliesTo: ['bash'] }],
  })
  assert.equal(checkRules(scoped, { category: 'bash', profile: { command: 'allowed' } }).allowed, true)
  assert.deepEqual(checkRules(scoped, { category: 'bash', profile: { command: 'blocked' } }).reasons, ['deny-blocked-command'])
  assert.equal(checkRules(scoped, { category: 'read', profile: { command: 'blocked' } }).allowed, true)

  const unscoped = normalizePolicy({ rules: [{ id: 'deny-unsafe-mode', field: 'mode', op: 'neq', value: 'unsafe' }] })
  for (const category of ['bash', 'write', 'other']) {
    assert.equal(checkRules(unscoped, { category, profile: { mode: 'safe' } }).allowed, true,
      'a satisfied requirement must be admitted for ' + category)
    assert.deepEqual(checkRules(unscoped, { category, profile: { mode: 'unsafe' } }).reasons, ['deny-unsafe-mode'],
      'a violated requirement must be denied for ' + category)
  }
  // A must-differ requirement is satisfied when the optional field is absent;
  // the unscoped form must not blanket-deny every ordinary action.
  assert.equal(checkRules(unscoped, { category: 'bash', profile: { command: 'allowed' } }).allowed, true,
    'an absent optional field satisfies a must-differ requirement')

  // Both scopes coexist in one policy without interfering.
  const both = normalizePolicy({
    rules: [
      { id: 'deny-blocked-command', field: 'command', op: 'neq', value: 'blocked', appliesTo: ['bash'] },
      { id: 'deny-unsafe-mode', field: 'mode', op: 'neq', value: 'unsafe' },
    ],
  })
  assert.equal(checkRules(both, { category: 'bash', profile: { command: 'allowed', mode: 'safe' } }).allowed, true)
  assert.deepEqual(checkRules(both, { category: 'bash', profile: { command: 'blocked', mode: 'safe' } }).reasons, ['deny-blocked-command'])
  assert.deepEqual(checkRules(both, { category: 'bash', profile: { command: 'allowed', mode: 'unsafe' } }).reasons, ['deny-unsafe-mode'])
})

test('checkRules rejects a malformed action', () => {
  const normalized = normalizePolicy(POLICY)
  assert.throws(() => checkRules(normalized, null), TypeError)
  assert.throws(() => checkRules(normalized, { category: 'x', profile: 'nope' }), TypeError)
})

test('configure is atomic: a rejected policy leaves the previous one in force', () => {
  const service = createPolicyService({ policy: POLICY })
  assert.throws(() => service.configure({ roles: { nurse: 'ehr' } }), TypeError)
  assert.equal(service.checkAccess('physician', [{ db: 'diagnosis', columns: ['icd9code'] }]).allowed, true)
  assert.throws(() => service.configure({ rules: [{ id: 'bad', field: 'x', op: 'wat' }] }), TypeError)
  assert.deepEqual(service.checkRules({ category: 'shop', profile: { membership: false } }).reasons, ['R1'])
})

test('apply provides the independent service and registers a real tool guard', () => {
  const { ctx, provided, guards } = stubHost()
  const service = apply(ctx, { policy: POLICY })
  assert.equal(provided.get('guardAgentPolicy'), service)
  assert.equal(provided.has('sandboxPolicy'), false)
  assert.equal(guards.length, 1)

  const guard = guards[0]
  // Rule violation is denied with the rule id.
  const denied = guard({ name: 'shop', arguments: { mode: 'safe', membership: false } })
  assert.equal(typeof denied, 'string')
  assert.ok(denied.includes('R1'))
  // Access violation is denied with the database/column.
  const deniedWrite = guard({ name: 'write', arguments: { file_path: 'x' } })
  assert.ok(deniedWrite.includes('diagnosis.icd9code'))
  // An unconfigured tool with a satisfied profile is admitted.
  assert.equal(guard({ name: 'read', arguments: { file_path: 'x', mode: 'safe' } }), undefined)
  // Unknown/malformed executions are left to the host.
  assert.equal(guard(undefined), undefined)
  assert.equal(guard({ name: '' }), undefined)
})

test('the guard reads the live policy on every call, not an apply-time snapshot', () => {
  const { ctx, guards } = stubHost()
  const service = apply(ctx, {})
  const guard = guards[0]
  assert.equal(guard({ name: 'bash', arguments: { command: 'blocked-command' } }), undefined)
  service.configure({ rules: [{ id: 'deny-blocked-command', field: 'command', op: 'neq', value: 'blocked-command', appliesTo: ['bash'] }] })
  const denied = guard({ name: 'bash', arguments: { command: 'blocked-command' } })
  assert.ok(denied.includes('deny-blocked-command'))
  service.configure({ rules: [] })
  assert.equal(guard({ name: 'bash', arguments: { command: 'blocked-command' } }), undefined)
})

test('resolveMode maps a decision to sandbox modes without owning sandboxPolicy', () => {
  const service = createPolicyService({ policy: POLICY })
  const allowed = service.resolveMode({ access: { role: 'physician', required: [{ db: 'diagnosis', columns: ['icd9code'] }] } })
  assert.equal(allowed.allowed, true)
  assert.equal(allowed.label, 0)
  assert.equal(allowed.mode, 'workspace-write')
  const denied = service.resolveMode({ access: { role: 'nursing', required: [{ db: 'diagnosis', columns: ['icd9code'] }] } })
  assert.equal(denied.label, 1)
  assert.equal(denied.mode, 'read-only')
  const byRules = service.resolveMode({ action: { category: 'shop', profile: { membership: false } } })
  assert.equal(byRules.mode, 'read-only')
})

test('registerWritableRoot records session roots and returns a working revoker', () => {
  const service = createPolicyService({ policy: POLICY })
  const session = { id: 'session-1', header: { cwd: '/work' } }
  const revoke = service.registerWritableRoot(session, '/data/shared/')
  assert.deepEqual(service.writableRootsFor(session), ['/data/shared'])
  assert.deepEqual(service.resolveMode({ session }).additionalWritableRoots, ['/data/shared'])
  revoke()
  revoke()
  assert.deepEqual(service.writableRootsFor(session), [])
  assert.equal(service.resolveMode({ session }).additionalWritableRoots, undefined)
  assert.throws(() => service.registerWritableRoot({}, '/x'), TypeError)
  assert.throws(() => service.registerWritableRoot(session, 'relative/path'), TypeError)
  assert.throws(() => service.registerWritableRoot(session, '/x/../y'), TypeError)
})

// --- install-time self-check -------------------------------------------------

/** Read a service from the real host context without assuming any particular provider. */
function lookupService(ctx, serviceName) {
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(serviceName)
      if (value !== undefined && value !== null) return value
    }
  } catch {}
  try {
    const reflect = ctx.reflect
    if (reflect && typeof reflect.get === 'function') {
      const value = reflect.get(serviceName)
      if (value !== undefined && value !== null) return value
    }
  } catch {}
  return undefined
}

/**
 * Install-time contract probe, called as runtimeCheck(ctx, assert) by the host.
 * It only reads the real context: the native sandboxPolicy must still be
 * registered, and this plugin's own evaluator must be reachable as a distinct
 * service whose deterministic decisions actually deny.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')

  const native = lookupService(ctx, 'sandboxPolicy')
  assert.ok(native && typeof native === 'object' && typeof native.resolve === 'function',
    'the native sandboxPolicy service must stay registered beside the plugin')

  const service = lookupService(ctx, SERVICE_NAME)
  assert.ok(service, SERVICE_NAME + ' must be provided by this plugin; it was not found on the host context')
  assert.notEqual(service, native, SERVICE_NAME + ' must be an independent evaluator, not the native sandboxPolicy object')
  for (const method of ['configure', 'checkAccess', 'checkRules']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + ' must expose ' + method + '()')
  }

  await service.configure({
    roles: { physician: { ehr: ['patient_id', 'diagnosis'] } },
    rules: [
      { id: 'runtime-deny-blocked', field: 'command', op: 'neq', value: 'blocked', appliesTo: ['bash'] },
      { id: 'runtime-deny-unsafe-mode', field: 'mode', op: 'neq', value: 'unsafe' },
    ],
  })
  const allowed = service.checkAccess('physician', [{ db: 'ehr', columns: ['diagnosis'] }])
  assert.equal(allowed.allowed, true, 'a granted column must be admitted')
  assert.equal(allowed.label, 0, 'admission must carry label 0')
  const denied = service.checkAccess('physician', [{ db: 'ehr', columns: ['ssn'] }])
  assert.equal(denied.allowed, false, 'a column outside the grant must be denied')
  assert.equal(denied.label, 1, 'a denial must carry label 1')
  assert.ok(JSON.stringify(denied.reasons).includes('ssn'), 'the denial must name the inaccessible column')
  const ruleDenied = service.checkRules({ category: 'bash', profile: { command: 'blocked' } })
  assert.equal(ruleDenied.allowed, false, 'a violated rule must be denied')
  assert.deepEqual(ruleDenied.reasons, ['runtime-deny-blocked'], 'the denial must name the violated rule id')
  assert.equal(service.checkRules({ category: 'read', profile: { command: 'blocked' } }).allowed, true,
    'a bash-scoped rule must not leak into another action category')
  assert.equal(service.checkRules({ category: 'bash', profile: { mode: 'safe' } }).allowed, true,
    'a satisfied unscoped requirement must admit the action')
  assert.equal(service.checkRules({ category: 'write', profile: { command: 'x' } }).allowed, true,
    'an absent optional field satisfies a must-differ requirement; the unscoped rule must not blanket-deny')
  assert.deepEqual(service.checkRules({ category: 'write', profile: { mode: 'unsafe' } }).reasons, ['runtime-deny-unsafe-mode'],
    'a violated unscoped requirement must deny on every category')

  // Leave the evaluator in its neutral state for any later probe phase.
  await service.configure({})
}