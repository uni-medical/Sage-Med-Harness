// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBoundedRetry, validateMaxRetries, DEFAULT_MAX_RETRIES } from './index.mjs';
test('positive', () => {
  const loopId = 'loop-positive';
  let state = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const decision = applyBoundedRetry(
      state,
      { loopId, gateResult: 'fail' },
      { isEnabled: true, maxRetries: 3 }
    );
    assert.equal(decision.accepted, true);
    assert.equal(decision.action, 'retry-control-signal');
    assert.equal(decision.reason, 'retry');
    assert.equal(decision.retryCount, attempt);
    assert.equal(decision.limit, 3);
    assert.equal(decision.signal.loopId, loopId);
    assert.equal(decision.signal.retryCount, attempt);
    assert.equal(decision.signal.limit, 3);
    state = decision.nextState;
    assert.equal(state.retryCount, attempt);
    assert.equal(state.passed, false);
  }
  const fourth = applyBoundedRetry(
    state,
    { loopId, gateResult: 'fail' },
    { isEnabled: true, maxRetries: 3 }
  );
  assert.equal(fourth.accepted, true);
  assert.equal(fourth.action, 'no-control-signal');
  assert.equal(fourth.reason, 'limit-reached');
  assert.equal(fourth.retryCount, 3);
  assert.equal(fourth.signal, undefined);
  assert.equal(fourth.nextState.retryCount, 3);
});
test('negative', () => {
  const disabled = applyBoundedRetry(
    { retryCount: 0, passed: false },
    { loopId: 'loop-negative', gateResult: 'fail' },
    { isEnabled: false, maxRetries: 3 }
  );
  assert.equal(disabled.accepted, false);
  assert.equal(disabled.action, 'no-control-signal');
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.retryCount, 0);
  assert.equal(disabled.nextState, null);
  assert.equal(disabled.signal, undefined);
  const passed = applyBoundedRetry(
    { retryCount: 1, passed: false },
    { loopId: 'loop-negative', gateResult: 'pass' },
    { isEnabled: true, maxRetries: 3 }
  );
  assert.equal(passed.accepted, true);
  assert.equal(passed.action, 'no-control-signal');
  assert.equal(passed.reason, 'passed');
  assert.equal(passed.retryCount, 1);
  assert.equal(passed.signal, undefined);
  assert.equal(passed.nextState.passed, true);
  const afterPass = applyBoundedRetry(
    passed.nextState,
    { loopId: 'loop-negative', gateResult: 'fail' },
    { isEnabled: true, maxRetries: 3 }
  );
  assert.equal(afterPass.action, 'no-control-signal');
  assert.equal(afterPass.reason, 'loop-passed');
  assert.equal(afterPass.retryCount, 1);
  assert.equal(afterPass.signal, undefined);
  const atLimit = applyBoundedRetry(
    { retryCount: 3, passed: false },
    { loopId: 'loop-negative', gateResult: 'fail' },
    { isEnabled: true, maxRetries: 3 }
  );
  assert.equal(atLimit.action, 'no-control-signal');
  assert.equal(atLimit.reason, 'limit-reached');
  assert.equal(atLimit.retryCount, 3);
  assert.equal(atLimit.signal, undefined);
});
test('config limit defaults and bounds', () => {
  assert.equal(DEFAULT_MAX_RETRIES, 3);
  const missing = validateMaxRetries(undefined);
  assert.equal(missing.ok, true);
  assert.equal(missing.value, 3);
  const nullish = validateMaxRetries(null);
  assert.equal(nullish.ok, true);
  assert.equal(nullish.value, 3);
  const zero = validateMaxRetries(0);
  assert.equal(zero.ok, true);
  assert.equal(zero.value, 0);
  const max = validateMaxRetries(3);
  assert.equal(max.ok, true);
  assert.equal(max.value, 3);
  for (const bad of [-1, 1.5, 4, '3', true, NaN]) {
    const check = validateMaxRetries(bad);
    assert.equal(check.ok, false);
    assert.equal(typeof check.error, 'string');
  }
});
test('invalid gate events and switches do not issue signals', () => {
  const missingLoop = applyBoundedRetry(null, { gateResult: 'fail' }, { isEnabled: true, maxRetries: 3 });
  assert.equal(missingLoop.accepted, false);
  assert.equal(missingLoop.reason, 'missing-loop-id');
  assert.equal(missingLoop.action, 'no-control-signal');
  assert.equal(missingLoop.nextState, null);
  const blankLoop = applyBoundedRetry(null, { loopId: '   ', gateResult: 'fail' }, { isEnabled: true, maxRetries: 3 });
  assert.equal(blankLoop.accepted, false);
  assert.equal(blankLoop.reason, 'missing-loop-id');
  const badResult = applyBoundedRetry(null, { loopId: 'loop-invalid', gateResult: 'maybe' }, { isEnabled: true, maxRetries: 3 });
  assert.equal(badResult.accepted, false);
  assert.equal(badResult.reason, 'invalid-gate-result');
  assert.equal(badResult.action, 'no-control-signal');
  const badSwitch = applyBoundedRetry(null, { loopId: 'loop-invalid', gateResult: 'fail' }, { isEnabled: 'yes', maxRetries: 3 });
  assert.equal(badSwitch.accepted, false);
  assert.equal(badSwitch.reason, 'invalid-switch');
  assert.equal(badSwitch.action, 'no-control-signal');
  const badLimit = applyBoundedRetry(null, { loopId: 'loop-invalid', gateResult: 'fail' }, { isEnabled: true, maxRetries: 4 });
  assert.equal(badLimit.accepted, false);
  assert.equal(badLimit.reason, 'invalid-limit');
  assert.equal(badLimit.action, 'no-control-signal');
  assert.equal(badLimit.limit, null);
  const zeroLimit = applyBoundedRetry(null, { loopId: 'loop-invalid', gateResult: 'fail' }, { isEnabled: true, maxRetries: 0 });
  assert.equal(zeroLimit.action, 'no-control-signal');
  assert.equal(zeroLimit.reason, 'limit-reached');
  assert.equal(zeroLimit.retryCount, 0);
});
export async function runtimeCheck(ctx, assert) {
  const signalEvent = 'bounded-retry-loop-control/retry-control-signal';
  const setTool = 'bounded-retry-loop-control-set-enabled';
  const gateTool = 'bounded-retry-loop-control-gate-event';
  const received = [];
  let off = null;
  let previousEnabled = null;
  let captured = false;
  const callTool = async (name, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    const result = hit.result;
    assert.equal(result.isError, false, result.error?.message);
    return result.value;
  };
  try {
    off = ctx.on(signalEvent, (signal) => {
      received.push(signal);
    }, { global: true });
    const firstToggle = await callTool(setTool, { isEnabled: true });
    previousEnabled = firstToggle.previous;
    captured = true;
    assert.equal(firstToggle.isEnabled, true);
    const positiveLoop = 'runtime-positive-' + globalThis.crypto.randomUUID();
    const first = await callTool(gateTool, { loopId: positiveLoop, gateResult: 'fail' });
    assert.equal(first.action, 'retry-control-signal');
    assert.equal(first.retryCount, 1);
    assert.ok(first.signal && typeof first.signal.signalId === 'string');
    assert.equal(received.length, 1);
    assert.equal(received[0].loopId, positiveLoop);
    assert.equal(received[0].retryCount, 1);
    assert.equal(received[0].signalId, first.signal.signalId);
    const second = await callTool(gateTool, { loopId: positiveLoop, gateResult: 'fail' });
    const third = await callTool(gateTool, { loopId: positiveLoop, gateResult: 'fail' });
    assert.equal(second.action, 'retry-control-signal');
    assert.equal(second.retryCount, 2);
    assert.equal(third.action, 'retry-control-signal');
    assert.equal(third.retryCount, 3);
    assert.equal(received.length, 3);
    const fourth = await callTool(gateTool, { loopId: positiveLoop, gateResult: 'fail' });
    assert.equal(fourth.action, 'no-control-signal');
    assert.equal(fourth.reason, 'limit-reached');
    assert.equal(fourth.retryCount, 3);
    assert.equal(received.length, 3);
    const passLoop = 'runtime-pass-' + globalThis.crypto.randomUUID();
    const passBefore = await callTool(gateTool, { loopId: passLoop, gateResult: 'fail' });
    assert.equal(passBefore.action, 'retry-control-signal');
    assert.equal(received.length, 4);
    const passResult = await callTool(gateTool, { loopId: passLoop, gateResult: 'pass' });
    assert.equal(passResult.action, 'no-control-signal');
    assert.equal(passResult.reason, 'passed');
    assert.equal(received.length, 4);
    const afterPass = await callTool(gateTool, { loopId: passLoop, gateResult: 'fail' });
    assert.equal(afterPass.action, 'no-control-signal');
    assert.equal(afterPass.reason, 'loop-passed');
    assert.equal(afterPass.retryCount, 1);
    assert.equal(received.length, 4);
    const disabledToggle = await callTool(setTool, { isEnabled: false });
    assert.equal(disabledToggle.isEnabled, false);
    const disabledLoop = 'runtime-disabled-' + globalThis.crypto.randomUUID();
    const disabled = await callTool(gateTool, { loopId: disabledLoop, gateResult: 'fail' });
    assert.equal(disabled.action, 'no-control-signal');
    assert.equal(disabled.reason, 'disabled');
    assert.equal(disabled.retryCount, 0);
    assert.equal(received.length, 4);
    const reEnabled = await callTool(setTool, { isEnabled: true });
    assert.equal(reEnabled.isEnabled, true);
    const afterEnable = await callTool(gateTool, { loopId: disabledLoop, gateResult: 'fail' });
    assert.equal(afterEnable.action, 'retry-control-signal');
    assert.equal(afterEnable.retryCount, 1);
    assert.equal(received.length, 5);
  } finally {
    if (captured) {
      try {
        await callTool(setTool, { isEnabled: previousEnabled });
      } catch {}
    }
    if (typeof off === 'function') {
      off();
    } else if (off && typeof off.dispose === 'function') {
      off.dispose();
    }
  }
}
