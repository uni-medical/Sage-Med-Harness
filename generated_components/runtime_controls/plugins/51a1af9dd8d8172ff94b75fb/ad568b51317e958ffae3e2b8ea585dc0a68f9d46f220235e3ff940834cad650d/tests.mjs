// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ITERATIONS,
  DIFF_EVENT_TYPE,
  PASE_EVENT_TYPE,
  createLoopState,
  applyVerifierResult,
  parseSessionEvent
} from './index.mjs';

test('positive', () => {
  assert.equal(MAX_ITERATIONS, 3);
  const initial = createLoopState({ sessionId: 'synthetic-positive', loopId: 'loop-1', enabled: true });
  assert.equal(initial.iteration, 0);
  assert.equal(initial.accepted, false);
  assert.equal(initial.status, 'pending');
  assert.equal(initial.verifierStatus, 'pending');

  const first = applyVerifierResult(initial, { type: 'diff', feedback: 'synthetic error: evidence mismatch' });
  assert.equal(first.ok, true);
  assert.equal(first.regenerate, true);
  assert.equal(first.accepted, false);
  assert.equal(first.iteration, 1);
  assert.equal(first.state.iteration, 1);
  assert.equal(initial.iteration, 0);

  const second = applyVerifierResult(first.state, { type: 'diff', feedback: 'synthetic error: parsed response mismatch' });
  assert.equal(second.ok, true);
  assert.equal(second.regenerate, true);
  assert.equal(second.accepted, false);
  assert.equal(second.iteration, 2);

  const third = applyVerifierResult(second.state, { type: 'diff', feedback: 'synthetic error: still mismatch' });
  assert.equal(third.ok, true);
  assert.equal(third.regenerate, true);
  assert.equal(third.iteration, 3);
  assert.equal(third.accepted, true);
  assert.equal(third.reason, 'max-iterations');
  assert.equal(third.state.acceptReason, 'max-iterations');

  const afterLimit = applyVerifierResult(third.state, { type: 'diff', feedback: 'synthetic error: fourth attempt' });
  assert.equal(afterLimit.ok, true);
  assert.equal(afterLimit.regenerate, false);
  assert.equal(afterLimit.accepted, true);
  assert.equal(afterLimit.iteration, 3);
  assert.equal(afterLimit.reason, 'max-iterations');

  const verified = applyVerifierResult(initial, { type: 'pass' });
  assert.equal(verified.ok, true);
  assert.equal(verified.regenerate, false);
  assert.equal(verified.accepted, true);
  assert.equal(verified.iteration, 0);
  assert.equal(verified.reason, 'verified');
});

test('negative', () => {
  const disabled = createLoopState({ sessionId: 'synthetic-negative', loopId: 'loop-disabled', enabled: false });
  assert.equal(disabled.accepted, true);
  assert.equal(disabled.acceptReason, 'disabled');
  assert.equal(disabled.iteration, 0);
  assert.equal(disabled.verifierStatus, 'disabled');

  const onDiff = applyVerifierResult(disabled, { type: 'diff', feedback: 'synthetic error: evidence mismatch' });
  assert.equal(onDiff.ok, true);
  assert.equal(onDiff.regenerate, false);
  assert.equal(onDiff.accepted, true);
  assert.equal(onDiff.iteration, 0);
  assert.equal(onDiff.reason, 'disabled');
  assert.equal(onDiff.state.iteration, 0);

  const active = createLoopState({ sessionId: 'synthetic-negative', loopId: 'loop-no-diff', enabled: true });
  const noDiff = applyVerifierResult(active, { type: 'pass' });
  assert.equal(noDiff.ok, true);
  assert.equal(noDiff.regenerate, false);
  assert.equal(noDiff.accepted, true);
  assert.equal(noDiff.iteration, 0);
  assert.equal(noDiff.reason, 'verified');
});

test('createLoopState validates input', () => {
  assert.throws(() => createLoopState({ sessionId: '', loopId: 'loop', enabled: true }));
  assert.throws(() => createLoopState({ sessionId: 'session', loopId: '', enabled: true }));
  assert.throws(() => createLoopState({ sessionId: 'session', loopId: 'loop', enabled: 'yes' }));
  assert.throws(() => createLoopState(null));
  const state = createLoopState({ sessionId: 'session', loopId: 'loop', enabled: true });
  assert.equal(state.sessionId, 'session');
  assert.equal(state.loopId, 'loop');
  assert.equal(state.enabled, true);
  assert.equal(state.acceptedVersion, null);
});

test('applyVerifierResult rejects invalid input without state change', () => {
  const state = createLoopState({ sessionId: 'synthetic-invalid', loopId: 'loop-invalid', enabled: true });
  const badState = applyVerifierResult(null, { type: 'pass' });
  assert.equal(badState.ok, false);
  assert.equal(badState.reason, 'invalid-loop-state');
  const badType = applyVerifierResult(state, { type: 'unknown', feedback: 'x' });
  assert.equal(badType.ok, false);
  assert.equal(badType.reason, 'invalid-verifier-event');
  assert.equal(badType.regenerate, false);
  const missing = applyVerifierResult(state, { type: 'diff' });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing-error-feedback');
  assert.equal(missing.regenerate, false);
  assert.equal(missing.state.iteration, 0);
  const blank = applyVerifierResult(state, { type: 'diff', feedback: '   ' });
  assert.equal(blank.ok, false);
  assert.equal(blank.reason, 'missing-error-feedback');
  const emptyObject = applyVerifierResult(state, { type: 'diff', feedback: {} });
  assert.equal(emptyObject.ok, false);
  assert.equal(emptyObject.reason, 'missing-error-feedback');
  const objectFeedback = applyVerifierResult(state, { type: 'diff', feedback: { issue: 'synthetic mismatch' } });
  assert.equal(objectFeedback.ok, true);
  assert.equal(objectFeedback.regenerate, true);
  assert.equal(objectFeedback.iteration, 1);
});

test('parseSessionEvent handles session isolation and abstract events', () => {
  const diff = parseSessionEvent({ id: 'session-a' }, {
    type: DIFF_EVENT_TYPE,
    data: { loopId: 'loop-a', error: 'synthetic verifier error' }
  });
  assert.ok(diff);
  assert.equal(diff.type, 'diff');
  assert.equal(diff.sessionId, 'session-a');
  assert.equal(diff.loopId, 'loop-a');
  assert.equal(diff.feedback, 'synthetic verifier error');

  const pass = parseSessionEvent({ id: 'session-a' }, {
    type: PASE_EVENT_TYPE,
    data: { sessionId: 'session-a', loopId: 'loop-a' }
  });
  assert.ok(pass);
  assert.equal(pass.type, 'pass');

  const mismatch = parseSessionEvent({ id: 'session-a' }, {
    type: DIFF_EVENT_TYPE,
    data: { sessionId: 'session-b', loopId: 'loop-a', feedback: 'x' }
  });
  assert.equal(mismatch, null);

  const normal = parseSessionEvent({ id: 'session-a' }, { type: 'turn/end' });
  assert.equal(normal, null);

  const missingLoop = parseSessionEvent({ id: 'session-a' }, { type: DIFF_EVENT_TYPE, data: { feedback: 'x' } });
  assert.equal(missingLoop, null);
});

export async function runtimeCheck(ctx, assert) {
  const randomUUID = () => globalThis.crypto.randomUUID();
  const suffix = randomUUID();
  const toolName = 'med_verifier_retry_control';
  const sessionId = 'synthetic-runtime-session-' + suffix;
  const enabledLoop = 'enabled-' + suffix;
  const disabledLoop = 'disabled-' + suffix;
  const limitLoop = 'limit-' + suffix;

  const call = async (args) => {
    const callId = randomUUID();
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }
      ],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing host tool result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  try {
    let started = await call({ action: 'start', sessionId, loopId: enabledLoop, enebled: true });
    assert.equal(started.ok, true);
    assert.equal(started.accepted, false);
    assert.equal(started.iteration, 0);

    let regenerated = await call({
      action: 'verifier-diff',
      sessionId,
      loopId: enabledLoop,
      feedback: 'synthetic runtime discrepancy'
    });
    assert.equal(regenerated.ok, true);
    assert.equal(regenerated.regenerate, true);
    assert.equal(regenerated.iteration, 1);
    assert.equal(regenerated.accepted, false);
    assert.equal(regenerated.hostCall?.pending, true);

    const stored = await call({ action: 'state', sessionId, loopId: enabledLoop });
    assert.equal(stored.ok, true);
    assert.equal(stored.iteration, 1);
    assert.equal(stored.accepted, false);

    const passed = await call({ action: 'verifier-pass', sessionId, loopId: enabledLoop });
    assert.equal(passed.ok, true);
    assert.equal(passed.regenerate, false);
    assert.equal(passed.accepted, true);
    assert.equal(passed.reason, 'verified');

    const disabledStarted = await call({ action: 'start', sessionId, loopId: disabledLoop, enebled: false });
    assert.equal(disabledStarted.ok, true);
    assert.equal(disabledStarted.accepted, true);
    assert.equal(disabledStarted.iteration, 0);
    assert.equal(disabledStarted.reason, 'disabled');

    const disabledDiff = await call({
      action: 'verifier-diff',
      sessionId,
      loopId: disabledLoop,
      feedback: 'synthetic runtime discrepancy'
    });
    assert.equal(disabledDiff.ok, true);
    assert.equal(disabledDiff.regenerate, false);
    assert.equal(disabledDiff.accepted, true);
    assert.equal(disabledDiff.iteration, 0);
    assert.equal(disabledDiff.reason, 'disabled');

    let limitState = await call({ action: 'start', sessionId, loopId: limitLoop, enebled: true });
    assert.equal(limitState.ok, true);
    for (let count = 1; count <= 3; count += 1) {
      limitState = await call({
        action: 'verifier-diff',
        sessionId,
        loopId: limitLoop,
        feedback: 'synthetic runtime discrepancy ' + count
      });
      assert.equal(limitState.ok, true);
      assert.equal(limitState.regenerate, true);
      assert.equal(limitState.iteration, count);
    }
    assert.equal(limitState.accepted, true);
    assert.equal(limitState.reason, 'max-iterations');

    const noFourth = await call({
      action: 'verifier-diff',
      sessionId,
      loopId: limitLoop,
      feedback: 'synthetic runtime discrepancy 4'
    });
    assert.equal(noFourth.ok, true);
    assert.equal(noFourth.regenerate, false);
    assert.equal(noFourth.accepted, true);
    assert.equal(noFourth.iteration, 3);
  } finally {
    for (const loopId of [enabledLoop, disabledLoop, limitLoop]) {
      try {
        await call({ action: 'drop', sessionId, loopId });
      } catch (error) {
      }
    }
  }
}
