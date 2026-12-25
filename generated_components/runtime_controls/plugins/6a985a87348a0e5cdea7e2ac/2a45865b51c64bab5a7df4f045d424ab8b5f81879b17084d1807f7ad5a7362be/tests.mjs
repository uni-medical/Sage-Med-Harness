// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createControllerState,
  reduceController,
  requestMotionCommand,
  setControllerEnabled,
  normalizeVerificationOutcome
} from './index.mjs';

test('positive', () => {
  let state = createControllerState(true);
  let out = requestMotionCommand(state, 'search-step-1');
  assert.equal(out.issued, true);
  assert.equal(out.suppressed, false);
  state = out.state;
  assert.deepEqual(state.history, ['search-step-1']);

  out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'predefined-recovery',
    instruction: 'find-my-mug'
  });
  assert.equal(out.applied, true);
  assert.equal(out.reason, 'verification-entered');
  state = out.state;
  assert.equal(state.phase, 'verification');
  assert.equal(state.stationarity, true);

  out = requestMotionCommand(state, 'motion-during-verification');
  assert.equal(out.issued, false);
  assert.equal(out.suppressed, true);
  state = out.state;
  assert.deepEqual(state.history, ['search-step-1']);
  assert.equal(state.stationarity, true);

  out = reduceController(state, { kind: 'outcome', outcode: 'UNCERTAIN' });
  assert.equal(out.applied, true);
  assert.equal(out.reason, 'recovery-cycle');
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-action', 'history-clear', 'navigation-restart']);
  assert.equal(out.events[0].actionId, 'predefined-recovery');
  assert.equal(out.events[2].instruction, 'find-my-mug');
  state = out.state;
  assert.deepEqual(state.history, []);
  assert.equal(state.loopActive, true);
  assert.equal(state.recoveryCount, 1);
  assert.equal(state.phase, 'search');

  out = requestMotionCommand(state, 'search-step-2');
  assert.equal(out.issued, true);
  state = out.state;
  assert.deepEqual(state.history, ['search-step-2']);

  out = reduceController(state, { kind: 'begin-verification', stationarity: true });
  assert.equal(out.applied, true);
  state = out.state;
  out = reduceController(state, { kind: 'outcome', outcode: 'REJECT' });
  assert.equal(out.applied, true);
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-action', 'history-clear', 'navigation-restart']);
  assert.equal(out.events[0].actionId, 'predefined-recovery');
  assert.equal(out.events[2].instruction, 'find-my-mug');
  state = out.state;
  assert.deepEqual(state.history, []);
  assert.equal(state.recoveryCount, 2);

  out = requestMotionCommand(state, 'search-step-3');
  assert.equal(out.issued, true);
  state = out.state;
  out = reduceController(state, { kind: 'begin-verification', stationarity: true });
  assert.equal(out.applied, true);
  state = out.state;
  out = reduceController(state, { kind: 'outcome', outcode: 'ACCEPTED' });
  assert.equal(out.applied, true);
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-loop-exit']);
  assert.equal(out.events[0].reason, 'candidate-accepted');
  state = out.state;
  assert.equal(state.phase, 'accepted');
  assert.equal(state.loopActive, false);
});

test('negative', () => {
  let state = createControllerState(true);
  let out = requestMotionCommand(state, 'search-before-disable');
  state = out.state;

  out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'recovery-x',
    instruction: 'nav-x'
  });
  assert.equal(out.applied, true);
  state = out.state;
  assert.equal(state.phase, 'verification');

  state = setControllerEnabled(state, false);
  out = requestMotionCommand(state, 'motion-while-disabled');
  assert.equal(out.issued, true);
  assert.equal(out.suppressed, false);
  assert.equal(out.reason, 'controller-disabled');
  state = out.state;
  assert.equal(state.phase, 'verification');
  assert.deepEqual(state.history, ['search-before-disable']);

  out = reduceController(state, { kind: 'outcome', outcode: 'UNCERTAIN' });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'controller-disabled');
  assert.deepEqual(out.events, []);
  state = out.state;
  assert.deepEqual(state.history, ['search-before-disable']);
  assert.equal(state.recoveryCount, 0);
  assert.equal(state.loopActive, false);
});

test('stationarity-precondition', () => {
  let state = createControllerState(true);
  state = requestMotionCommand(state, 'pre-search').state;
  let out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: false,
    actionId: 'act-1',
    instruction: 'nav-1'
  });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'not-stationary');
  assert.equal(out.state.phase, 'search');
  assert.equal(out.state.history.length, 1);

  out = reduceController(out.state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'act-1',
    instruction: 'nav-1'
  });
  assert.equal(out.applied, true);
  assert.equal(out.state.phase, 'verification');
});

test('missing-recovery-parameters', () => {
  let state = createControllerState(true);
  let out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    history: ['old-1', 'old-2'],
    actionId: 'act-1'
  });
  assert.equal(out.applied, true);
  state = out.state;

  out = reduceController(state, { kind: 'outcome', outcode: 'REJECT' });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'missing-recovery-config');
  assert.deepEqual(out.missingConfig, ['navigationInstruction']);
  assert.equal(out.state.phase, 'verification');
  assert.deepEqual(out.state.history, ['old-1', 'old-2']);
  assert.equal(out.state.recoveryActionId, 'act-1');

  out = reduceController(out.state, {
    kind: 'outcome',
    outcode: 'REJECT',
    instruction: 'nav-bound-late'
  });
  assert.equal(out.applied, true);
  assert.equal(out.events[2].instruction, 'nav-bound-late');
  assert.deepEqual(out.state.history, []);
});

test('same-instruction-immutability', () => {
  let state = createControllerState(true);
  let out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'act-fixed',
    instruction: 'nav-fixed'
  });
  state = out.state;
  out = reduceController(state, { kind: 'outcome', outcode: 'UNCERTAIN' });
  state = out.state;
  out = reduceController(state, { kind: 'begin-verification', stationarity: true });
  state = out.state;
  out = reduceController(state, {
    kind: 'outcome',
    outcode: 'REJECT',
    instruction: 'nav-changed'
  });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'navigation-instruction-mismatch');
  assert.equal(out.events.length, 0);
  assert.equal(out.state.phase, 'verification');
  assert.equal(out.state.navigationInstruction, 'nav-fixed');
});

test('loop-exits-on-error-and-termination', () => {
  let state = createControllerState(true);
  state = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'a',
    instruction: 'n'
  }).state;
  state = reduceController(state, { kind: 'outcome', outcode: 'REJECT' }).state;
  assert.equal(state.loopActive, true);

  let out = reduceController(state, { kind: 'non-recoverable-error' });
  assert.equal(out.applied, true);
  assert.deepEqual(out.events.map((event) => event.type), ['recovery-loop-exit']);
  assert.equal(out.events[0].reason, 'non-recoverable-error');
  assert.equal(out.state.phase, 'error');
  assert.equal(out.state.loopActive, false);
  out = reduceController(out.state, { kind: 'mission-terminated' });
  assert.equal(out.applied, false);

  let state2 = createControllerState(true);
  state2 = reduceController(state2, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'a2',
    instruction: 'n2'
  }).state;
  state2 = reduceController(state2, { kind: 'outcome', outcode: 'UNCERTAIN' }).state;
  out = reduceController(state2, { kind: 'mission-terminated' });
  assert.equal(out.applied, true);
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].type, 'recovery-loop-exit');
  assert.equal(out.events[0].reason, 'mission-terminated');
  assert.equal(out.state.phase, 'terminated');
});

test('outcome-normalization-and-invalid-input', () => {
  assert.equal(normalizeVerificationOutcome('UNCERTAIN'), 'NOT VERIFIED');
  assert.equal(normalizeVerificationOutcome('REJECT'), 'NOT VERIFIED');
  assert.equal(normalizeVerificationOutcome('NOT VERIFIED'), 'NOT VERIFIED');
  assert.equal(normalizeVerificationOutcome('ACCEPTED'), 'ACCEPTED');
  assert.equal(normalizeVerificationOutcome('MAYBE'), null);

  let state = createControllerState(true);
  let out = reduceController(state, {
    kind: 'begin-verification',
    stationarity: true,
    actionId: 'a',
    instruction: 'n'
  });
  state = out.state;
  out = reduceController(state, { kind: 'outcome', outcode: 'MAYBE' });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'invalid-outcome');
  assert.equal(out.state.phase, 'verification');
  out = reduceController(out.state, { kind: 'outcome', outcode: 'ACCEPTED' });
  assert.equal(out.applied, true);
  assert.equal(out.state.phase, 'accepted');
  assert.equal(out.state.loopActive, false);
  assert.equal(out.events.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  const nonce = globalThis.crypto.randomUUID();
  const call = async (toolName, args) => {
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch, 'tool batch missing for ' + toolName);
    assert.ok(Array.isArray(batch.results), 'tool results missing for ' + toolName);
    const hit = batch.results.find((entry) => entry.callId === id);
    assert.ok(hit, 'tool result missing for ' + toolName);
    assert.ok(hit.result, 'tool result item missing for ' + toolName);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    return hit.result.value;
  };

  const scope = 'vr-probe-' + nonce;
  const offScope = 'vr-probe-off-' + nonce;
  const actionId = 'vr-action-' + nonce;
  const instruction = 'vr-navigation-' + nonce;

  let out = await call('verifierRecoveryEnabled', { enabled: true, scope });
  assert.equal(out.enabled, true);

  out = await call('verifierRecoveryCommand', { command: 'vr-move-before-' + nonce, scope });
  assert.equal(out.issued, true);
  assert.equal(out.suppressed, false);
  assert.equal(out.state.history.length, 1);

  out = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: actionId,
    navigationInstruction: instruction,
    scope
  });
  assert.equal(out.applied, true);
  assert.equal(out.state.phase, 'verification');

  out = await call('verifierRecoveryCommand', { command: 'vr-held-' + nonce, scope });
  assert.equal(out.issued, false);
  assert.equal(out.suppressed, true);
  assert.equal(out.state.history.length, 1);

  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'REJECT', scope });
  assert.equal(out.applied, true);
  assert.equal(out.events.length, 3);
  assert.equal(out.events[0].type, 'recovery-action');
  assert.equal(out.events[0].actionId, actionId);
  assert.equal(out.events[1].type, 'history-clear');
  assert.equal(out.events[2].type, 'navigation-restart');
  assert.equal(out.events[2].instruction, instruction);
  assert.equal(out.state.history.length, 0);
  assert.equal(out.state.loopActive, true);

  out = await call('verifierRecoveryCommand', { command: 'vr-move-after-' + nonce, scope });
  assert.equal(out.issued, true);
  out = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    scope
  });
  assert.equal(out.applied, true);
  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'ACCEPTED', scope });
  assert.equal(out.applied, true);
  assert.equal(out.events.length, 1);
  assert.equal(out.events[0].type, 'recovery-loop-exit');
  assert.equal(out.events[0].reason, 'candidate-accepted');
  assert.equal(out.state.phase, 'accepted');

  out = await call('verifierRecoveryEnabled', { enabled: true, scope: offScope });
  assert.equal(out.enabled, true);
  out = await call('verifierRecoveryCommand', { command: 'vr-off-seed-' + nonce, scope: offScope });
  assert.equal(out.issued, true);
  out = await call('verifierRecoverySignal', {
    signal: 'begin-verification',
    stationarity: true,
    recoveryActionId: 'vr-off-action-' + nonce,
    navigationInstruction: 'vr-off-nav-' + nonce,
    scope: offScope
  });
  assert.equal(out.state.phase, 'verification');
  out = await call('verifierRecoveryEnabled', { enabled: false, scope: offScope });
  assert.equal(out.enabled, false);
  out = await call('verifierRecoveryCommand', { command: 'vr-off-move-' + nonce, scope: offScope });
  assert.equal(out.issued, true);
  assert.equal(out.suppressed, false);
  assert.equal(out.reason, 'controller-disabled');
  out = await call('verifierRecoverySignal', { signal: 'outcome', outcode: 'UNCERTAIN', scope: offScope });
  assert.equal(out.applied, false);
  assert.equal(out.reason, 'controller-disabled');
  assert.equal(out.events.length, 0);
  assert.equal(out.state.history.length, 1);
  assert.equal(out.state.recoveryCount, 0);
}
