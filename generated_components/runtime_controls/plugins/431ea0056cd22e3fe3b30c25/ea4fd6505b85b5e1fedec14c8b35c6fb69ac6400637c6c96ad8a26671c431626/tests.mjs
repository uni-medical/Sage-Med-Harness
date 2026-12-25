// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyGateEvent,
  createGateState,
  evaluateGateEvent,
  parseToolAccessEvent,
  snapshotState
} from './index.mjs';

test('positive', () => {
  const base = createGateState({
    stage: 1,
    exam: ['exam-1'],
    patient: ['patient-1'],
    history: ['hist-1'],
    selected: [],
    enabled: true
  });
  const picked = applyGateEvent(base, { type: 'pick', item: 'exam-1' });
  assert.equal(picked.allowed, true);
  assert.equal(picked.feeMarked, true);
  assert.deepEqual(snapshotState(base).selected, []);
  assert.deepEqual(snapshotState(picked.state).selected, ['exam-1']);

  const duplicate = applyGateEvent(picked.state, { type: 'pick', item: 'exam-1' });
  assert.equal(duplicate.allowed, true);
  assert.equal(duplicate.feeMarked, false);
  assert.deepEqual(snapshotState(duplicate.state).selected, ['exam-1']);

  const patientPick = applyGateEvent(duplicate.state, { type: 'pick', item: 'patient-1' });
  assert.equal(patientPick.allowed, true);
  assert.equal(patientPick.feeMarked, false);
  assert.deepEqual(snapshotState(patientPick.state).selected, ['exam-1', 'patient-1']);

  const retrieved = applyGateEvent(patientPick.state, { type: 'retrieve', item: 'hist-1' });
  assert.equal(retrieved.allowed, true);
  assert.equal(retrieved.feeMarked, false);
  assert.equal(retrieved.historical, true);
  assert.deepEqual(snapshotState(retrieved.state).selected, ['exam-1', 'patient-1']);

  const future = applyGateEvent(retrieved.state, { type: 'pick', item: 'future-1' });
  assert.equal(future.allowed, false);
  assert.equal(future.feeMarked, false);
  assert.ok(typeof future.reason === 'string' && future.reason.length > 0);
  assert.deepEqual(snapshotState(future.state).selected, ['exam-1', 'patient-1']);

  const nonHistory = applyGateEvent(future.state, { type: 'retrieve', item: 'old-not-history' });
  assert.equal(nonHistory.allowed, false);
  assert.equal(nonHistory.historical, false);
  assert.deepEqual(snapshotState(nonHistory.state).selected, ['exam-1', 'patient-1']);
});

test('negative', () => {
  const enabled = createGateState({
    stage: 1,
    exam: ['exam-1'],
    patient: ['patient-1'],
    history: ['hist-1'],
    selected: [],
    enabled: true
  });
  const blocked = applyGateEvent(enabled, { type: 'pick', item: 'future-1' });
  assert.equal(blocked.allowed, false);

  const disabled = createGateState({
    stage: 1,
    exam: ['exam-1'],
    patient: ['patient-1'],
    history: ['hist-1'],
    selected: [],
    enabled: false
  });
  const allowedPick = applyGateEvent(disabled, { type: 'pick', item: 'future-1' });
  assert.equal(allowedPick.allowed, true);
  assert.equal(allowedPick.feeMarked, false);
  assert.deepEqual(snapshotState(disabled).selected, []);
  assert.deepEqual(snapshotState(allowedPick.state).selected, ['future-1']);

  const retrieveDisabled = applyGateEvent(allowedPick.state, { type: 'retrieve', item: 'not-history' });
  assert.equal(retrieveDisabled.allowed, true);
  assert.equal(retrieveDisabled.feeMarked, false);
  assert.equal(retrieveDisabled.historical, false);
});

test('validation and boundaries', () => {
  assert.throws(() => createGateState(null));
  assert.throws(() => createGateState({ stage: -1, exam: [], patient: [], history: [] }));
  assert.throws(() => createGateState({ stage: 0, exam: 'exam-1', patient: [], history: [] }));
  assert.throws(() => createGateState({ stage: 0, exam: [1], patient: [], history: [] }));
  assert.throws(() => createGateState({ stage: 0, exam: [], patient: [], history: [], enabled: 'false' }));

  const state = createGateState({ stage: 0, exam: ['e'], patient: [], history: ['h'], selected: [], enabled: true });
  assert.equal(evaluateGateEvent({ type: 'pick', item: 'e' }, null).allowed, false);
  assert.equal(evaluateGateEvent({ type: 'unknown', item: 'e' }, state).allowed, false);
  assert.equal(evaluateGateEvent({ type: 'pick', item: '' }, state).allowed, false);
  assert.equal(evaluateGateEvent({ type: 'retrieve', item: 'e' }, state).allowed, false);

  const initial = createGateState({ stage: 2, exam: ['e'], patient: [], history: [], selected: ['e'], enabled: true });
  const again = applyGateEvent(initial, { type: 'pick', item: 'e' });
  assert.equal(again.allowed, true);
  assert.equal(again.feeMarked, false);

  assert.equal(parseToolAccessEvent('other-tool', { item: 'e' }), null);
  assert.deepEqual(
    parseToolAccessEvent('med-stage-scope-gate-pick', JSON.stringify({ item: 'e' })),
    { type: 'pick', item: 'e' }
  );
  assert.deepEqual(
    parseToolAccessEvent('med-stage-scope-gate-retrieve', { item: 'h' }),
    { type: 'retrieve', item: 'h' }
  );
  assert.deepEqual(
    parseToolAccessEvent('med-stage-scope-gate-pick', '{bad'),
    { type: 'pick', item: null }
  );
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('medStageScopeGate');
  assert.ok(gate && typeof gate.configure === 'function', 'medStageScopeGate service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const examItem = 'exam-' + uid;
  const patientItem = 'patient-' + uid;
  const historyItem = 'hist-' + uid;
  const futureItem = 'future-' + uid;
  const nonHistoryItem = 'other-' + uid;
  const pickName = 'med-stage-scope-gate-pick';
  const retrieveName = 'med-stage-scope-gate-retrieve';
  const run = async (toolName, item) => {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify({ item })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(entry => entry.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };
  try {
    gate.configure({
      stage: 3,
      exam: [examItem],
      patient: [patientItem],
      history: [historyItem],
      selected: [],
      enabled: true
    });

    let result = await run(pickName, examItem);
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.allowed, true);
    assert.equal(result.value.feeMarked, true);
    assert.ok(result.value.state.selected.includes(examItem));

    result = await run(pickName, examItem);
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.allowed, true);
    assert.equal(result.value.feeMarked, false);
    assert.equal(result.value.state.selected.length, 1);

    result = await run(pickName, patientItem);
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.allowed, true);
    assert.equal(result.value.feeMarked, false);
    assert.ok(result.value.state.selected.includes(patientItem));

    result = await run(retrieveName, historyItem);
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.allowed, true);
    assert.equal(result.value.historical, true);
    assert.equal(result.value.feeMarked, false);
    assert.ok(!result.value.state.selected.includes(historyItem));

    result = await run(pickName, futureItem);
    assert.equal(result.isError, true, 'future-stage pick must be blocked by host guard');
    assert.ok(result.error && typeof result.error.message === 'string' && result.error.message.length > 0);
    const afterBlock = gate.getState();
    assert.ok(afterBlock && !afterBlock.selected.includes(futureItem));

    result = await run(retrieveName, nonHistoryItem);
    assert.equal(result.isError, true, 'non-history retrieve must be blocked by host guard');

    gate.configure({
      stage: 3,
      exam: [examItem],
      patient: [patientItem],
      history: [historyItem],
      selected: [],
      enabled: false
    });
    result = await run(pickName, futureItem);
    assert.equal(result.isError, false, result.error?.message);
    assert.equal(result.value.allowed, true);
    assert.equal(result.value.feeMarked, false);
    assert.ok(result.value.state.selected.includes(futureItem));
  } finally {
    try { gate.reset(); } catch (error) {}
  }
}
