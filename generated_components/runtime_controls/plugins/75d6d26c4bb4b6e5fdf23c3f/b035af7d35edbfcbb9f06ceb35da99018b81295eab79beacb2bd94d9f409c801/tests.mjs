// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RETRY_WINDOW_MS,
  ERROR_TYPES,
  SERVICE_NAME,
  createRetryState,
  classifyToolError,
  isFinalAnswerEvent,
  buildCorrectionNudge,
  stepRunControl
} from './index.mjs';

const T0 = 1000000;

test('positive', () => {
  let result = stepRunControl(null, { sessionId: 'positive', type: 'run/start' }, T0);
  assert.equal(result.intervention.action, 'start-run');
  let state = result.state;

  result = stepRunControl(state, {
    sessionId: 'positive',
    type: 'tool/result',
    isError: true,
    toolName: 'code-interpreter',
    error: { name: 'SyntaxError' }
  }, T0 + 1000);
  assert.equal(result.intervention.action, 'allow-retry');
  assert.equal(result.intervention.kind, ERROR_TYPES.SCRIPT);
  assert.equal(result.state.retryCount, 1);
  assert.equal(result.state.retryActive, true);
  state = result.state;

  result = stepRunControl(state, {
    sessionId: 'positive',
    type: 'tool/result',
    isError: true,
    error: { name: 'ValidationError' }
  }, T0 + 2000);
  assert.equal(result.intervention.action, 'allow-retry');
  assert.equal(result.intervention.kind, ERROR_TYPES.INPUT);
  assert.equal(result.state.retryCount, 2);
  state = result.state;

  for (let index = 3; index <= 16; index += 1) {
    result = stepRunControl(state, {
      sessionId: 'positive',
      type: 'tool/error',
      errorKind: 'script-execution-error'
    }, T0 + index * 1000);
    assert.equal(result.intervention.action, 'allow-retry');
    state = result.state;
  }
  assert.equal(state.retryCount, 16);
  assert.equal(state.retryActive, true);

  result = stepRunControl(state, {
    sessionId: 'positive',
    type: 'tool/result',
    toolName: 'response',
    isError: false
  }, T0 + 17000);
  assert.equal(result.intervention.action, 'stop-retry');
  assert.equal(result.intervention.reason, 'final-answer-submitted');
  assert.equal(result.state.finalSubmitted, true);
  assert.equal(result.state.retryActive, false);
  state = result.state;

  result = stepRunControl(state, {
    sessionId: 'positive',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0 + 18000);
  assert.equal(result.intervention.action, 'none');
  assert.equal(result.intervention.reason, 'final-answer-submitted');
  assert.equal(result.state.retryCount, 16);
});

test('negative', () => {
  let result = stepRunControl(null, { sessionId: 'negative', type: 'run/start' }, T0);
  let state = result.state;

  result = stepRunControl(state, { sessionId: 'negative', type: 'turn/end' }, T0 + 500);
  assert.equal(result.intervention.action, 'none');
  assert.equal(result.state.retryActive, false);
  assert.equal(result.state.retryCount, 0);

  result = stepRunControl(result.state, {
    sessionId: 'negative',
    type: 'final-answer/submitted'
  }, T0 + 1000);
  assert.equal(result.intervention.action, 'stop-retry');
  state = result.state;

  result = stepRunControl(state, {
    sessionId: 'negative',
    type: 'tool/result',
    isError: true,
    error: { name: 'ValidationError' }
  }, T0 + 2000);
  assert.equal(result.intervention.action, 'none');
  assert.equal(result.intervention.reason, 'final-answer-submitted');
  assert.equal(result.state.retryCount, 0);

  result = stepRunControl(null, { sessionId: 'negative-timeout', type: 'run/start' }, T0);
  state = result.state;
  result = stepRunControl(state, {
    sessionId: 'negative-timeout',
    type: 'tool/error',
    errorKind: 'input-validation-error'
  }, T0 + RETRY_WINDOW_MS);
  assert.equal(result.intervention.action, 'stop-retry');
  assert.equal(result.intervention.reason, 'timeout');
  assert.equal(result.state.retryCount, 0);
  assert.equal(result.state.retryActive, false);
  assert.equal(result.state.timeout, true);

  result = stepRunControl(null, {
    sessionId: 'negative-missing',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0);
  assert.equal(result.intervention.action, 'none');
  assert.equal(result.intervention.reason, 'missing-timer-start');
  assert.equal(result.state, null);
});

test('time boundary allows retry only before one hundred seconds', () => {
  const started = stepRunControl(null, { sessionId: 'boundary', type: 'run/start' }, T0).state;
  const before = stepRunControl(started, {
    sessionId: 'boundary',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0 + RETRY_WINDOW_MS - 1);
  assert.equal(before.intervention.action, 'allow-retry');
  assert.equal(before.state.retryCount, 1);
  assert.equal(before.state.retryActive, true);

  const startedAt = stepRunControl(null, { sessionId: 'boundary-exact', type: 'run/start' }, T0).state;
  const exact = stepRunControl(startedAt, {
    sessionId: 'boundary-exact',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0 + RETRY_WINDOW_MS);
  assert.equal(exact.intervention.action, 'stop-retry');
  assert.equal(exact.intervention.reason, 'timeout');
  assert.equal(exact.state.retryCount, 0);
});

test('classifies only script and validation tool errors and detects final answer', () => {
  const fresh = createRetryState('fresh', 123);
  assert.equal(fresh.startedAt, 123);
  assert.equal(fresh.retryCount, 0);

  assert.equal(classifyToolError(null), null);
  assert.equal(classifyToolError({ type: 'tool/result', isError: false, toolName: 'code-interpreter' }), null);
  assert.equal(classifyToolError({
    type: 'tool/result',
    isError: true,
    toolName: 'code-interpreter',
    error: { name: 'SyntaxError' }
  }), ERROR_TYPES.SCRIPT);
  assert.equal(classifyToolError({
    type: 'tool/error',
    errorKind: 'input-validation-error'
  }), ERROR_TYPES.INPUT);
  assert.equal(classifyToolError({
    type: 'tool/result',
    isError: true,
    error: { name: 'ValidationError' }
  }), ERROR_TYPES.INPUT);
  assert.equal(classifyToolError({
    type: 'tool/result',
    isError: true,
    error: { name: 'NetworkError' }
  }), null);

  assert.equal(isFinalAnswerEvent({ type: 'tool/result', toolName: 'response', isError: false }), true);
  assert.equal(isFinalAnswerEvent({ type: 'tool/result', toolName: 'response', isError: true }), false);
  assert.equal(isFinalAnswerEvent({ type: 'tool/result', toolName: 'other', isError: false }), false);
  assert.equal(isFinalAnswerEvent({ type: 'final-answer/submitted' }), true);

  assert.ok(buildCorrectionNudge(ERROR_TYPES.SCRIPT).includes('script'));
  assert.ok(buildCorrectionNudge(ERROR_TYPES.INPUT).includes('input'));
});

test('turn start does not reset an active run timer', () => {
  let state = stepRunControl(null, { sessionId: 'turn', type: 'turn/start' }, T0).state;
  let result = stepRunControl(state, {
    sessionId: 'turn',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0 + 1000);
  assert.equal(result.intervention.action, 'allow-retry');
  state = result.state;

  result = stepRunControl(state, { sessionId: 'turn', type: 'turn/start' }, T0 + 50000);
  assert.equal(result.intervention.action, 'none');
  assert.equal(result.state.startedAt, T0);

  result = stepRunControl(result.state, {
    sessionId: 'turn',
    type: 'tool/error',
    errorKind: 'script-execution-error'
  }, T0 + RETRY_WINDOW_MS);
  assert.equal(result.intervention.action, 'stop-retry');
  assert.equal(result.intervention.reason, 'timeout');
  assert.equal(result.state.timeout, true);

  result = stepRunControl(result.state, {
    sessionId: 'turn',
    type: 'final-answer/submitted'
  }, T0 + RETRY_WINDOW_MS + 1);
  assert.equal(result.state.finalSubmitted, true);

  result = stepRunControl(result.state, { sessionId: 'turn', type: 'turn/start' }, T0 + RETRY_WINDOW_MS + 1000);
  assert.equal(result.intervention.action, 'start-run');
  assert.equal(result.state.startedAt, T0 + RETRY_WINDOW_MS + 1000);
  assert.equal(result.state.timeout, false);
});

export async function runtimeCheck(ctx, assert) {
  const api = ctx.reflect.get(SERVICE_NAME);
  assert.ok(api && typeof api.receiveEvent === 'function' && typeof api.snapshot === 'function', 'self-correction control service is mounted');
  const base = Date.now();
  const sidA = 'sct-' + globalThis.crypto.randomUUID();
  const sidB = 'sct-' + globalThis.crypto.randomUUID();
  try {
    const started = api.receiveEvent({ sessionId: sidA, type: 'run/start', at: base });
    assert.equal(started.action, 'start-run');

    const first = api.receiveEvent({
      sessionId: sidA,
      type: 'tool/error',
      at: base + 1000,
      errorKind: 'script-execution-error'
    });
    assert.equal(first.action, 'allow-retry');
    assert.equal(first.retryCount, 1);
    let snapshot = api.snapshot(sidA);
    assert.ok(snapshot && snapshot.retryActive === true);
    assert.equal(snapshot.retryCount, 1);

    const second = api.receiveEvent({
      sessionId: sidA,
      type: 'tool/error',
      at: base + 2000,
      errorKind: 'input-validation-error'
    });
    assert.equal(second.action, 'allow-retry');
    assert.equal(second.retryCount, 2);
    snapshot = api.snapshot(sidA);
    assert.ok(snapshot && snapshot.retryActive === true && snapshot.retryCount === 2);

    const submitted = api.receiveEvent({
      sessionId: sidA,
      type: 'final-answer/submitted',
      at: base + 3000
    });
    assert.equal(submitted.action, 'stop-retry');
    assert.equal(submitted.reason, 'final-answer-submitted');

    const afterFinal = api.receiveEvent({
      sessionId: sidA,
      type: 'tool/error',
      at: base + 4000,
      errorKind: 'script-execution-error'
    });
    assert.equal(afterFinal.action, 'none');
    assert.equal(afterFinal.reason, 'final-answer-submitted');
    assert.equal(api.snapshot(sidA).retryCount, 2);

    const negativeStart = api.receiveEvent({ sessionId: sidB, type: 'run/start', at: base });
    assert.equal(negativeStart.action, 'start-run');
    const timedOut = api.receiveEvent({
      sessionId: sidB,
      type: 'tool/error',
      at: base + RETRY_WINDOW_MS,
      errorKind: 'input-validation-error'
    });
    assert.equal(timedOut.action, 'stop-retry');
    assert.equal(timedOut.reason, 'timeout');
    snapshot = api.snapshot(sidB);
    assert.ok(snapshot && snapshot.retryActive === false && snapshot.retryCount === 0 && snapshot.timeout === true);
  } finally {
    api.clearSession(sidA);
    api.clearSession(sidB);
  }
}