// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  normalizePatientId,
  normalizePatientSet,
  evaluateScopeGuard
} from './index.mjs';

test('positive', () => {
  const blocked = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'plan-positive',
    planFound: true,
    planPatientIds: ['p1', 'p2'],
    patientId: 'p9'
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.patientId, 'p9');
  assert.ok(blocked.reason.includes('outside plan P'), blocked.reason);

  const allowed = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'plan-positive',
    planFound: true,
    planPatientIds: ['p1', 'p2'],
    patientId: 'p2'
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.patientId, 'p2');
});

test('negative', () => {
  const allowed = evaluateScopeGuard({
    scopeGuardEnabled: false,
    action: 'readRecord',
    planId: 'plan-negative',
    planFound: true,
    planPatientIds: ['p1'],
    patientId: 'p9'
  });
  assert.equal(allowed.allowed, true);

  const withoutPlan = evaluateScopeGuard({
    scopeGuardEnabled: false,
    action: 'readRecord',
    planId: 'missing-plan',
    planFound: false,
    planPatientIds: [],
    patientId: 'p9'
  });
  assert.equal(withoutPlan.allowed, true);
});

test('normalizePatientId', () => {
  assert.equal(normalizePatientId(' 5 '), '5');
  assert.equal(normalizePatientId(5), '5');
  assert.equal(normalizePatientId(0), '0');
  assert.equal(normalizePatientId(''), null);
  assert.equal(normalizePatientId('   '), null);
  assert.equal(normalizePatientId(null), null);
  assert.equal(normalizePatientId(undefined), null);
  assert.equal(normalizePatientId(NaN), null);
  assert.equal(normalizePatientId(Infinity), null);
  assert.equal(normalizePatientId({}), null);
});

test('normalizePatientSet', () => {
  const duplicate = normalizePatientSet(['1', 2, '1']);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.ids.length, 2);
  assert.equal(duplicate.ids[0], '1');
  assert.equal(duplicate.ids[1], '2');

  const empty = normalizePatientSet([]);
  assert.equal(empty.ok, true);
  assert.equal(empty.ids.length, 0);

  const invalidItem = normalizePatientSet(['1', null]);
  assert.equal(invalidItem.ok, false);
  assert.equal(invalidItem.ids.length, 0);

  const notArray = normalizePatientSet('1');
  assert.equal(notArray.ok, false);
});

test('scope guard boundaries', () => {
  const setPlan = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'setPlan',
    planFound: false
  });
  assert.equal(setPlan.allowed, true);

  const missingPlan = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'unknown',
    planFound: false,
    planPatientIds: ['1'],
    patientId: '1'
  });
  assert.equal(missingPlan.allowed, false);
  assert.ok(missingPlan.reason.includes('not found'), missingPlan.reason);

  const missingPatient = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'empty',
    planFound: true,
    planPatientIds: [],
    patientId: null
  });
  assert.equal(missingPatient.allowed, false);
  assert.ok(missingPatient.reason.includes('valid abstract patientId'), missingPatient.reason);

  const emptyPlan = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'empty',
    planFound: true,
    planPatientIds: [],
    patientId: '1'
  });
  assert.equal(emptyPlan.allowed, false);
  assert.ok(emptyPlan.reason.includes('outside plan P'), emptyPlan.reason);

  const numericMatch = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'readRecord',
    planId: 'numeric',
    planFound: true,
    planPatientIds: ['1', '2'],
    patientId: 1
  });
  assert.equal(numericMatch.allowed, true);
  assert.equal(numericMatch.patientId, '1');

  const badAction = evaluateScopeGuard({
    scopeGuardEnabled: true,
    action: 'other',
    planFound: true,
    planPatientIds: ['1'],
    patientId: '1'
  });
  assert.equal(badAction.allowed, false);
});

export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const inPatient = 'in-' + token;
  const outPatient = 'out-' + token;
  const signal = new AbortController().signal;

  const setCall = {
    type: 'tool-call',
    id: 'set-' + token,
    name: TOOL_NAME,
    arguments: JSON.stringify({ action: 'setPlan', patientIds: [inPatient] })
  };
  const setBatch = await ctx.tools.execute({ calls: [setCall], signal });
  const setHit = setBatch.results.find((r) => r.callId === setCall.id);
  assert.ok(setHit, 'setPlan call result missing');
  const setItem = setHit.result;
  assert.equal(setItem.isError, false, setItem.error?.message);
  assert.equal(setItem.value.action, 'setPlan');
  assert.equal(setItem.value.patientCount, 1);
  const planId = setItem.value.planId;
  assert.ok(typeof planId === 'string' && planId.length > 0, 'setPlan must return opaque planId');

  const inCall = {
    type: 'tool-call',
    id: 'in-' + token,
    name: TOOL_NAME,
    arguments: JSON.stringify({
      action: 'readRecord',
      planId,
      patientId: inPatient,
      record: { label: 'inside-plan' }
    })
  };
  const outCall = {
    type: 'tool-call',
    id: 'out-' + token,
    name: TOOL_NAME,
    arguments: JSON.stringify({
      action: 'readRecord',
      planId,
      patientId: outPatient,
      record: { label: 'outside-plan' }
    })
  };
  const readBatch = await ctx.tools.execute({ calls: [inCall, outCall], signal });

  const inHit = readBatch.results.find((r) => r.callId === inCall.id);
  assert.ok(inHit, 'inside-plan call result missing');
  const inItem = inHit.result;
  assert.equal(inItem.isError, false, inItem.error?.message);
  assert.equal(inItem.value.action, 'readRecord');
  assert.equal(inItem.value.patientId, inPatient);
  assert.equal(inItem.value.record?.label, 'inside-plan');

  const outHit = readBatch.results.find((r) => r.callId === outCall.id);
  assert.ok(outHit, 'outside-plan call result missing');
  const outItem = outHit.result;
  assert.equal(outItem.isError, true, 'out-of-plan read must be denied by the host tool guard');
  const errorText = typeof outItem.error === 'string'
    ? outItem.error
    : String(outItem.error?.message ?? '');
  assert.ok(errorText.includes('outside plan P'), 'guard denial reason expected: ' + errorText);
}