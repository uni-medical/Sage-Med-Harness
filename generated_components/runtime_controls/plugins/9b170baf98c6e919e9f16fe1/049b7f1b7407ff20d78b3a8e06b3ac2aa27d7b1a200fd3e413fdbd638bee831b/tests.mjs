// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createGateState,
  evaluateLocalizationGate,
  recordDetection,
  setGateEnabled,
  attemptLocalization
} from './index.mjs';

const GATE_TOOL = 'medguards-localize-gate-on-detection';

test('positive', () => {
  const initial = createGateState(true);
  const recorded = recordDetection(initial, 1);
  assert.equal(recorded.d, 1);
  assert.equal(recorded.pending, true);
  assert.equal(recorded.initCount, 0);

  const out = attemptLocalization(recorded);
  assert.equal(out.allowed, true);
  assert.equal(out.initialized, true);
  assert.equal(out.gateSignal, 1);
  assert.equal(out.reason, 'd-equals-1');
  assert.equal(out.state.initCount, 1);
  assert.equal(out.state.pending, false);
  assert.equal(out.state.lastGateSignal, 1);
});

test('negative', () => {
  const enabledInitial = createGateState(true);
  const blocked = attemptLocalization(recordDetection(enabledInitial, 0));
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.initialized, false);
  assert.equal(blocked.gateSignal, 0);
  assert.equal(blocked.reason, 'd-equals-0');
  assert.equal(blocked.state.initCount, 0);
  assert.equal(blocked.state.pending, false);

  const disabledInitial = createGateState(false);
  const bypassed = attemptLocalization(recordDetection(disabledInitial, 0));
  assert.equal(bypassed.allowed, true);
  assert.equal(bypassed.initialized, true);
  assert.equal(bypassed.gateSignal, 1);
  assert.equal(bypassed.reason, 'gate-disabled-allow');
  assert.equal(bypassed.state.initCount, 1);
});

test('gate decision boundaries', () => {
  const allow = evaluateLocalizationGate(1, true);
  assert.equal(allow.allowed, true);
  assert.equal(allow.initializeLocalization, true);
  assert.equal(allow.gateSignal, 1);

  const stop = evaluateLocalizationGate(0, true);
  assert.equal(stop.allowed, false);
  assert.equal(stop.initializeLocalization, false);
  assert.equal(stop.gateSignal, 0);

  const openZero = evaluateLocalizationGate(0, false);
  assert.equal(openZero.allowed, true);
  assert.equal(openZero.initializeLocalization, true);
  assert.equal(openZero.gateSignal, 1);

  const openOne = evaluateLocalizationGate(1, false);
  assert.equal(openOne.allowed, true);
  assert.equal(openOne.initializeLocalization, true);
});

test('single initialization per detection', () => {
  const recorded = recordDetection(createGateState(true), 1);
  const first = attemptLocalization(recorded);
  const second = attemptLocalization(first.state);
  assert.equal(first.state.initCount, 1);
  assert.equal(second.initialized, false);
  assert.equal(second.reason, 'no-pending-detection');
  assert.equal(second.state.initCount, 1);
});

test('missing detection and invalid inputs are rejected', () => {
  const fresh = createGateState(true);
  const noDetection = attemptLocalization(fresh);
  assert.equal(noDetection.allowed, false);
  assert.equal(noDetection.initialized, false);
  assert.equal(noDetection.reason, 'no-pending-detection');
  assert.equal(noDetection.state.initCount, 0);

  assert.throws(() => recordDetection(createGateState(true), 2), /binary/);
  assert.throws(() => recordDetection(createGateState(true), '1'), /binary/);
  assert.throws(() => createGateState('true'), /boolean/);
  assert.throws(() => setGateEnabled(createGateState(true), 1), /boolean/);
  assert.throws(() => evaluateLocalizationGate(0, 'false'), /boolean/);
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const passScope = 'mg-gate-pass-' + unique;
  const stopScope = 'mg-gate-stop-' + unique;

  const runTool = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: GATE_TOOL,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((result) => result.callId === callId);
    assert.ok(hit, 'gate tool result missing');
    return hit.result;
  };

  const runOk = async (input, label) => {
    const item = await runTool(input);
    assert.equal(item.isError, false, label + (item.error?.message ? ': ' + item.error.message : ''));
    assert.ok(item.value && typeof item.value === 'object', label + ': value must be object');
    return item.value;
  };

  try {
    await runOk({ action: 'set-gate-enabled', scopeId: passScope, gateEnabled: true }, 'enable pass scope');
    const reportedOne = await runOk({ action: 'report-detection', scopeId: passScope, d: 1 }, 'report d=1');
    assert.equal(reportedOne.pending, true);
    assert.equal(reportedOne.initCount, 0);

    const allowedOne = await runOk({ action: 'enter-localization', scopeId: passScope }, 'enter with d=1');
    assert.equal(allowedOne.allowed, true);
    assert.equal(allowedOne.initialized, true);
    assert.equal(allowedOne.gateSignal, 1);
    assert.equal(allowedOne.initCount, 1);
    assert.equal(allowedOne.pending, false);

    const statusOne = await runOk({ action: 'status', scopeId: passScope }, 'status after d=1');
    assert.equal(statusOne.d, 1);
    assert.equal(statusOne.initCount, 1);

    await runOk({ action: 'set-gate-enabled', scopeId: stopScope, gateEnabled: true }, 'enable stop scope');
    await runOk({ action: 'report-detection', scopeId: stopScope, d: 0 }, 'report d=0 blocked');
    const blockedZero = await runOk({ action: 'enter-localization', scopeId: stopScope }, 'enter with d=0 and gate enabled');
    assert.equal(blockedZero.allowed, false);
    assert.equal(blockedZero.initialized, false);
    assert.equal(blockedZero.gateSignal, 0);
    assert.equal(blockedZero.initCount, 0);

    await runOk({ action: 'set-gate-enabled', scopeId: stopScope, gateEnabled: false }, 'disable gate');
    await runOk({ action: 'report-detection', scopeId: stopScope, d: 0 }, 'report d=0 bypassed');
    const openZero = await runOk({ action: 'enter-localization', scopeId: stopScope }, 'enter with d=0 and gate disabled');
    assert.equal(openZero.allowed, true);
    assert.equal(openZero.initialized, true);
    assert.equal(openZero.gateSignal, 1);
    assert.equal(openZero.initCount, 1);
  } finally {
    for (const scopeId of [passScope, stopScope]) {
      try {
        await runTool({ action: 'clear', scopeId });
      } catch {
      }
    }
  }
}
