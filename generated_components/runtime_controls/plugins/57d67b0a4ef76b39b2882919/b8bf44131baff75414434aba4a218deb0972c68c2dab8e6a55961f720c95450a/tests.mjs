// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createState, stepIteration, selectTopFunctions, validFunctionRecord } from './index.mjs';

function syntheticBank() {
  return [
    { id: 'fn-low', score: 0.2 },
    { id: 'fn-high', score: 0.9 },
    { id: 'fn-mid', score: 0.5 },
    { id: 'fn-low-two', score: 0.1 }
  ];
}

function advance(state, times) {
  let current = state;
  let last = null;
  for (let index = 0; index < times; index += 1) {
    last = stepIteration(current);
    current = last.state;
  }
  return { state: current, last };
}

test('positive', () => {
  const four = advance({ ...createState(), enabled: true, functions: syntheticBank() }, 4);
  assert.equal(four.state.iteration, 4);
  assert.equal(four.last.request, null);
  const fifth = stepIteration(four.state);
  assert.ok(fifth.request, 'AutoML call request must be produced on the fifth iteration');
  assert.equal(fifth.request.type, 'automl-call');
  assert.equal(fifth.request.task, 'hyperparameter-tuning');
  assert.equal(fifth.request.iteration, 5);
  assert.equal(fifth.request.trialsPerFunction, 24);
  assert.deepEqual(fifth.request.functions.map((record) => record.id), ['fn-high', 'fn-mid', 'fn-low']);
  assert.deepEqual(fifth.request.functions.map((record) => record.score), [0.9, 0.5, 0.2]);
  assert.equal(fifth.state.iteration, 5);
});

test('negative', () => {
  const five = advance({ ...createState(), enabled: false, functions: syntheticBank() }, 5);
  assert.equal(five.state.iteration, 5);
  assert.equal(five.last.request, null);
});

test('enabled but off-period has no call', () => {
  const four = advance({ ...createState(), enabled: true, functions: syntheticBank() }, 4);
  assert.equal(four.state.iteration, 4);
  assert.equal(four.last.request, null);
});

test('insufficient scored functions fails closed', () => {
  const two = [{ id: 'fn-a', score: 1 }, { id: 'fn-b', score: 2 }];
  const five = advance({ ...createState(), enabled: true, functions: two }, 5);
  assert.equal(five.state.iteration, 5);
  assert.equal(five.last.request, null);
  assert.equal(five.last.outcome, 'insufficient-functions');
});

test('selectTopFunctions sorts descending and keeps bank order for ties', () => {
  const selected = selectTopFunctions([
    { id: 'fn-z', score: 1 },
    { id: 'fn-b', score: 1 },
    { id: 'fn-a', score: 1 },
    { id: 'fn-low', score: 0.1 }
  ]);
  assert.deepEqual(selected.map((record) => record.id), ['fn-z', 'fn-b', 'fn-a']);
});

test('invalid function records are rejected', () => {
  assert.equal(validFunctionRecord({ id: 'fn-ok', score: 0 }), true);
  assert.equal(validFunctionRecord({ id: '', score: 0 }), false);
  assert.equal(validFunctionRecord({ id: 'fn-ok', score: NaN }), false);
  assert.throws(() => selectTopFunctions([{ id: '', score: 1 }]), TypeError);
  assert.throws(() => selectTopFunctions(null), TypeError);
});

test('fewer than three records selects null', () => {
  assert.equal(selectTopFunctions([{ id: 'fn-a', score: 1 }, { id: 'fn-b', score: 2 }]), null);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('automlPeriodic');
  assert.ok(service, 'automlPeriodic orchestration service must be registered');
  if (!service) return;
  const suffix = globalThis.crypto.randomUUID();
  const positiveSession = `automl-periodic-positive-${suffix}`;
  const negativeSession = `automl-periodic-negative-${suffix}`;
  const bank = () => [
    { id: 'fn-low', score: 0.2 },
    { id: 'fn-high', score: 0.9 },
    { id: 'fn-mid', score: 0.5 },
    { id: 'fn-low-two', score: 0.1 }
  ];
  try {
    service.setFunctionBank(positiveSession, bank());
    service.setEnabled(positiveSession, true);
    for (let index = 1; index <= 4; index += 1) {
      assert.equal(service.recordIteration(positiveSession), null, `unexpected call at iteration ${index}`);
      assert.equal(service.getSnapshot(positiveSession).iteration, index);
    }
    const call = service.recordIteration(positiveSession);
    assert.ok(call, 'AutoML call event payload must exist at the fifth iteration');
    assert.equal(call.type, 'automl-call');
    assert.equal(call.task, 'hyperparameter-tuning');
    assert.equal(call.iteration, 5);
    assert.equal(call.trialsPerFunction, 24);
    assert.equal(call.sessionId, positiveSession);
    assert.equal(typeof call.callId, 'string');
    assert.ok(call.callId.length > 0, 'callId must be non-empty');
    assert.deepEqual(call.functions.map((record) => record.id), ['fn-high', 'fn-mid', 'fn-low']);
    assert.deepEqual(call.functions.map((record) => record.score), [0.9, 0.5, 0.2]);
    assert.equal(service.getSnapshot(positiveSession).iteration, 5);
    assert.deepEqual(service.getSnapshot(positiveSession).lastCall, call);

    service.setFunctionBank(negativeSession, bank());
    service.setEnabled(negativeSession, false);
    for (let index = 1; index <= 5; index += 1) {
      assert.equal(service.recordIteration(negativeSession), null, `disabled AutoML must not call at iteration ${index}`);
    }
    const negativeSnapshot = service.getSnapshot(negativeSession);
    assert.equal(negativeSnapshot.iteration, 5);
    assert.equal(negativeSnapshot.lastCall, null);
  } finally {
    service.clearSession(positiveSession);
    service.clearSession(negativeSession);
  }
}
