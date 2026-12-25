// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dispatchToolName,
  controlServiceName,
  validateGatePatch,
  validateVelocityCommand,
  evaluateGate,
  runGatedCommand
} from './index.mjs';

function makeState(enabled, minClearance) {
  return { enabled, minClearance, configError: '', dispatched: [] };
}

test('positive', () => {
  const state = makeState(true, 0.5);
  const blocked = runGatedCommand(state, {
    commandId: 'positive-blocked',
    velocity: { linear: 0.2, angular: 0 },
    clearanceMeasure: 0.49
  });
  assert.equal(blocked.suppressed, true);
  assert.equal(blocked.dispatched, false);
  assert.equal(state.dispatched.length, 0);
  const passed = runGatedCommand(state, {
    commandId: 'positive-passed',
    velocity: { linear: 0.2, angular: 0 },
    clearanceMeasure: 0.5
  });
  assert.equal(passed.accepted, true);
  assert.equal(passed.suppressed, false);
  assert.equal(passed.dispatched, true);
  assert.equal(passed.commandId, 'positive-passed');
  assert.equal(state.dispatched.length, 1);
  assert.equal(state.dispatched[0].commandId, 'positive-passed');
});

test('negative', () => {
  const command = {
    commandId: 'negative-command',
    velocity: { linear: 0.3, angular: 0.1 },
    clearanceMeasure: 0.1
  };
  const enabledState = makeState(true, 0.5);
  const blocked = runGatedCommand(enabledState, command);
  assert.equal(blocked.accepted, false);
  assert.equal(blocked.suppressed, true);
  assert.equal(enabledState.dispatched.length, 0);
  const disabledState = makeState(false, 0.5);
  const allowed = runGatedCommand(disabledState, command);
  assert.equal(allowed.accepted, true);
  assert.equal(allowed.suppressed, false);
  assert.equal(disabledState.dispatched.length, 1);
  assert.equal(disabledState.dispatched[0].commandId, 'negative-command');
});

test('threshold and judgement boundaries', () => {
  const settings = makeState(true, 1);
  assert.equal(evaluateGate(settings, { clearanceMeasure: 0.999 }).allowed, false);
  assert.equal(evaluateGate(settings, { clearanceMeasure: 1 }).allowed, true);
  assert.equal(evaluateGate(settings, { clearanceMeasure: 1.001 }).allowed, true);
  assert.equal(evaluateGate(settings, { clearanceJudgement: true }).allowed, true);
  assert.equal(evaluateGate(settings, { clearanceJudgement: false }).allowed, false);
  assert.equal(evaluateGate(settings, { clearanceJudgement: true, clearanceMeasure: 0.5 }).allowed, false);
});

test('fail closed missing or invalid configuration', () => {
  assert.equal(evaluateGate(makeState(undefined, 0.5), { clearanceJudgement: true }).allowed, false);
  assert.equal(evaluateGate(makeState(true, undefined), { clearanceMeasure: 0.5 }).allowed, false);
  assert.equal(evaluateGate(makeState(true, undefined), { clearanceJudgement: true }).allowed, true);
  assert.equal(evaluateGate(makeState(true, 0.5), {}).allowed, false);
  assert.equal(evaluateGate(makeState(true, 0.5), { clearanceJudgement: 'true' }).allowed, false);
  assert.equal(evaluateGate(makeState(true, 0.5), { clearanceMeasure: -1 }).allowed, false);
  assert.equal(evaluateGate(makeState(true, 0.5), { clearanceMeasure: 1 / 0 }).allowed, false);
  assert.equal(evaluateGate(makeState(true, 0.5), { clearanceMeasure: NaN }).allowed, false);
});

test('configuration patch validation', () => {
  const empty = validateGatePatch(undefined);
  assert.equal(empty.ok, true);
  const valid = validateGatePatch({ enabled: true, minClearance: 0 });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.enabled, true);
  assert.equal(valid.value.minClearance, 0);
  assert.equal(validateGatePatch({ enabled: 'yes' }).ok, false);
  assert.equal(validateGatePatch({ minClearance: -0.1 }).ok, false);
  assert.equal(validateGatePatch({ minClearance: 1 / 0 }).ok, false);
  assert.equal(validateGatePatch({ minClearance: NaN }).ok, false);
  assert.equal(validateGatePatch([]).ok, false);
});

test('velocity command validation', () => {
  assert.equal(validateVelocityCommand({ commandId: 'c1', velocity: { linear: 0.1, angular: -0.2 } }), '');
  assert.ok(validateVelocityCommand({ commandId: '', velocity: { linear: 0.1, angular: 0 } }).length > 0);
  assert.ok(validateVelocityCommand({ commandId: 'c2', velocity: { linear: 1 / 0, angular: 0 } }).length > 0);
  assert.ok(validateVelocityCommand({ commandId: 'c3', velocity: { linear: 0.1 } }).length > 0);
  assert.ok(validateVelocityCommand(null).length > 0);
});

test('invalid command is not dispatched', () => {
  const state = makeState(true, 0.5);
  const res = runGatedCommand(state, { commandId: 'bad', velocity: { linear: 0.1, angular: NaN }, clearanceMeasure: 1 });
  assert.equal(res.accepted, false);
  assert.equal(res.dispatched, false);
  assert.equal(state.dispatched.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get(controlServiceName);
  assert.ok(control && typeof control.configure === 'function' && typeof control.getState === 'function', 'safety gate control service is not available');
  const first = control.getState();
  const uid = globalThis.crypto.randomUUID();
  const callDispatch = async (callId, input) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: dispatchToolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool call result');
    return hit.result;
  };
  try {
    const configured = control.configure({ enabled: true, minClearance: 0.5 });
    assert.equal(configured.ok, true, configured.reason);
    const passId = `${uid}-pass`;
    const passCall = `${uid}-call-pass`;
    const passItem = await callDispatch(passCall, {
      commandId: passId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.5
    });
    assert.equal(passItem.isError, false, passItem.error?.message);
    assert.equal(passItem.value.accepted, true);
    assert.equal(passItem.value.commandId, passId);
    const blockedId = `${uid}-blocked`;
    const blockedCall = `${uid}-call-blocked`;
    const blockedItem = await callDispatch(blockedCall, {
      commandId: blockedId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.49
    });
    assert.equal(blockedItem.isError, true, 'violating command must be stopped before execution');
    const errorText = typeof blockedItem.error === 'string' ? blockedItem.error : (blockedItem.error?.message ?? '');
    assert.ok(errorText.includes('safety-gate-command'), errorText);
    let current = control.getState();
    assert.equal(current.dispatched.some((entry) => entry.commandId === blockedId), false, 'blocked command must not reach synthetic executor');
    assert.equal(current.dispatched.some((entry) => entry.commandId === passId), true, 'compliant command must reach synthetic executor');
    const off = control.configure({ enabled: false });
    assert.equal(off.ok, true, off.reason);
    const disabledId = `${uid}-disabled`;
    const disabledCall = `${uid}-call-disabled`;
    const disabledItem = await callDispatch(disabledCall, {
      commandId: disabledId,
      velocity: { linear: 0.2, angular: 0 },
      clearanceMeasure: 0.1
    });
    assert.equal(disabledItem.isError, false, disabledItem.error?.message);
    assert.equal(disabledItem.value.accepted, true);
    current = control.getState();
    assert.equal(current.dispatched.some((entry) => entry.commandId === disabledId), true, 'disabled gate must allow the previously violating command to execute');
  } finally {
    control.replaceSettings({ enabled: first.enabled, minClearance: first.minClearance });
  }
}
