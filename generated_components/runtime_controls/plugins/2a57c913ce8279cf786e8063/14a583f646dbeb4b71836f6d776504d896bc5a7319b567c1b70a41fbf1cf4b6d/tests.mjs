// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  makeAdmissionState,
  setControlStatus,
  applyDisposition,
  evaluateFailureReview,
  formatMeasurementStatus,
  resolveToolArgs
} from './index.mjs';

function uid(tag) {
  return `mrac-${tag}-${globalThis.crypto.randomUUID()}`;
}

test('positive', () => {
  let state = setControlStatus(makeAdmissionState(uid('pos')), true);
  const blocked = evaluateFailureReview(state);
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.bypassed, false);
  assert.equal(blocked.nextState.admiss, 'blocked');
  assert.equal(formatMeasurementStatus(blocked.nextState).useRestriction, null);

  const disposed = applyDisposition(blocked.nextState, { advisoryOnly: true });
  const allowed = evaluateFailureReview(disposed);
  assert.equal(allowed.admitted, true);
  const status = formatMeasurementStatus(allowed.nextState);
  assert.equal(status.admiss, 'admitted');
  assert.equal(status.advisoryOnly, true);
  assert.deepEqual(status.useRestriction, { advisoryOnly: true, limitation: null });
});

test('negative', () => {
  let state = setControlStatus(makeAdmissionState(uid('neg')), true);
  const bypassed = evaluateFailureReview(state, { disabled: true });
  assert.equal(bypassed.admitted, true);
  assert.equal(bypassed.bypassed, true);
  assert.equal(bypassed.reason, null);
  assert.equal(bypassed.nextState.admiss, null);
  assert.equal(bypassed.nextState.advisoryOnly, false);
  assert.equal(bypassed.nextState.controlAbnormality, true);
  assert.equal(formatMeasurementStatus(bypassed.nextState).useRestriction, null);
});

test('control normal passes without disposition', () => {
  const state = setControlStatus(makeAdmissionState(uid('normal')), false);
  const result = evaluateFailureReview(state);
  assert.equal(result.admitted, true);
  assert.equal(result.reason, null);
  assert.equal(result.nextState.admiss, 'admitted');
  assert.equal(formatMeasurementStatus(result.nextState).useRestriction, null);
});

test('unknown control status fails closed while enabled', () => {
  const result = evaluateFailureReview(makeAdmissionState(uid('unknown')));
  assert.equal(result.admitted, false);
  assert.ok(result.reason.includes('control status is unknown'));
  assert.equal(result.nextState.admiss, 'blocked');
});

test('each required disposition independently admits', () => {
  const cases = [
    [{ debugged: true }, true, false, null, null],
    [{ advisoryOnly: true }, false, true, null, { advisoryOnly: true, limitation: null }],
    [{ limtation: '  limited to offline review  ' }, false, false, 'limited to offline review', { advisoryOnly: false, limitation: 'limited to offline review' }]
  ];
  for (const item of cases) {
    let state = setControlStatus(makeAdmissionState(uid('disp')), true);
    state = applyDisposition(state, item[0]);
    const result = evaluateFailureReview(state);
    assert.equal(result.admitted, true);
    const status = formatMeasurementStatus(result.nextState);
    assert.equal(status.debugged, item[1]);
    assert.equal(status.advisoryOnly, item[2]);
    assert.equal(status.limtation, item[3]);
    assert.deepEqual(status.useRestriction, item[4]);
  }
});

test('invalid inputs are rejected', () => {
  const state = makeAdmissionState(uid('invalid'));
  assert.throws(() => setControlStatus(state, 'yes'));
  assert.throws(() => applyDisposition(state, {}));
  assert.throws(() => applyDisposition(state, { limtation: '   ' }));
  assert.throws(() => evaluateFailureReview(null));
  assert.throws(() => resolveToolArgs('{broken'));
  assert.deepEqual(resolveToolArgs({ action: 'readStatus', measurentId: 'm2' }), { action: 'readStatus', measurentId: 'm2' });
  const serialized = JSON.stringify({ action: 'readStatus', measurentId: 'm1' });
  assert.deepEqual(resolveToolArgs(serialized), { action: 'readStatus', measurentId: 'm1' });
});

export async function runtimeCheck(ctx, assert) {
  const newId = (tag) => `mrac-${tag}-${globalThis.crypto.randomUUID()}`;
  const call = async (args) => {
    const callId = newId('call');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    return hit.result;
  };

  const measurementId = newId('case');
  const recorded = await call({ action: 'recordControlStatus', measurentId: measurementId, controlAbnormality: true });
  assert.equal(recorded.isError, false, recorded.error?.message);
  assert.equal(recorded.value.controlAbnormality, true);

  const blocked = await call({ action: 'failureReviewRequest', measurentId: measurementId });
  const blockedOk = blocked?.isError === true || blocked?.value?.admitted === false;
  assert.ok(blockedOk, `failure-review request was not blocked: ${JSON.stringify(blocked)}`);

  const blockedRead = await call({ action: 'readStatus', measurentId: measurementId });
  assert.equal(blockedRead.isError, false, blockedRead.error?.message);
  assert.equal(blockedRead.value.found, true);
  assert.equal(blockedRead.value.status.admiss, 'blocked');

  const disposed = await call({ action: 'recordDisposition', measurentId: measurementId, advisoryOnly: true });
  assert.equal(disposed.isError, false, disposed.error?.message);
  assert.equal(disposed.value.advisoryOnly, true);

  const allowed = await call({ action: 'failureReviewRequest', measurentId: measurementId });
  assert.equal(allowed.isError, false, allowed.error?.message);
  assert.equal(allowed.value.admitted, true);
  assert.equal(allowed.value.status.admiss, 'admitted');
  assert.equal(allowed.value.status.useRestriction.advisoryOnly, true);
  assert.equal(allowed.value.status.useRestriction.limitation, null);

  const allowedRead = await call({ action: 'readStatus', measurentId: measurementId });
  assert.equal(allowedRead.isError, false, allowedRead.error?.message);
  assert.equal(allowedRead.value.found, true);
  assert.equal(allowedRead.value.status.admiss, 'admitted');
  assert.equal(allowedRead.value.status.advisoryOnly, true);

  const normalId = newId('normal');
  const normalRecorded = await call({ action: 'recordControlStatus', measurentId: normalId, controlAbnormality: false });
  assert.equal(normalRecorded.isError, false, normalRecorded.error?.message);
  const normalAllowed = await call({ action: 'failureReviewRequest', measurentId: normalId });
  assert.equal(normalAllowed.isError, false, normalAllowed.error?.message);
  assert.equal(normalAllowed.value.admitted, true);
  assert.equal(normalAllowed.value.status.controlAbnormality, false);
}