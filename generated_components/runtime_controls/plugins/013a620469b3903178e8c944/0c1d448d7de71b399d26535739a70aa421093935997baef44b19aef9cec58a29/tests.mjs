// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  evaluateActionOutcome,
  applyObservation,
  gateAction,
  DEFAULT_SESSION_ID
} from './index.mjs';

test('positive', () => {
  const state = createState('unit-positive', { enabled: true });
  const observation = { callId: 'call-positive', toolName: 'abstract-lookup', isError: true };
  const next = applyObservation(state, observation);
  assert.ok(next !== state, 'enabled feedback must replace state');
  assert.equal(next.knowledge.attempts.length, 1);
  assert.equal(next.knowledge.failuers.length, 1);
  assert.equal(next.knowledge.completed.length, 0);
  assert.equal(next.plan.stepCount, 1);
  assert.equal(next.plan.mode, 'adjust');
  assert.equal(next.plan.action, 'abstract-lookup');
  assert.ok(next.plan.instructions.length > 0, 'plan must carry refined guidance');
  const gate = gateAction(next, 'abstract-lookup');
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'repeat-after-failure');
});

test('negative', () => {
  const state = createState('unit-negative', { enabled: false });
  const before = JSON.stringify(state);
  const observation = { callId: 'call-positive', toolName: 'abstract-lookup', isError: true };
  const next = applyObservation(state, observation);
  assert.equal(next, state, 'disabled feedback must keep the same state');
  assert.equal(JSON.stringify(next), before);
  assert.equal(next.plan.stepCount, 0);
  assert.equal(next.plan.mode, 'await-observation');
  assert.equal(next.knowledge.attempts.length, 0);
  assert.equal(next.knowledge.failuers.length, 0);
  const gate = gateAction(next, 'abstract-lookup');
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'feedback-disabled');
});

test('success-observation-proceeds', () => {
  const state = createState('unit-success', { enabled: true });
  const next = applyObservation(state, { callId: 'call-ok', toolName: 'abstract-compute', isError: false });
  assert.equal(next.knowledge.completed.length, 1);
  assert.equal(next.knowledge.failuers.length, 0);
  assert.equal(next.plan.stepCount, 1);
  assert.equal(next.plan.mode, 'proceed');
  const gate = gateAction(next, 'abstract-other');
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'last-action-succeeded');
});

test('adjusted-step-allowed-after-failure', () => {
  const state = createState('unit-adjusted', { enabled: true });
  const next = applyObservation(state, { callId: 'call-bad', toolName: 'abstract-a', isError: true });
  const gate = gateAction(next, 'abstract-b');
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'adjusted-action');
});

test('invalid-inputs-are-rejected', () => {
  assert.throws(() => evaluateActionOutcome({ toolName: 'missing-flag' }), /isError/);
  const state = createState('unit-invalid', { enabled: true });
  assert.throws(() => applyObservation(state, { isError: 'yes' }), /isError/);
  assert.throws(() => gateAction(state, '   '), /proposedStep/);
});

export async function runtimeCheck(ctx, assert) {
  const control = ctx.reflect.get('agentObservationFeedbackControl');
  assert.ok(control !== undefined && control !== null, 'control service is not registered');
  assert.ok(typeof control.record === 'function', 'control.record missing');
  assert.ok(typeof control.gate === 'function', 'control.gate missing');
  const unique = globalThis.crypto.randomUUID();
  const sidOn = 'runtime-on-' + unique;
  const sidOff = 'runtime-off-' + unique;
  const toolName = 'abstract-tool-' + unique;
  const callId = 'call-' + unique;
  const bareToolCallId = 'tool-call-' + unique;
  try {
    control.setEnabled(sidOn, true);
    const initial = control.read(sidOn);
    assert.equal(initial.enabled, true);
    assert.equal(initial.plan.mode, 'await-observation');
    const initialGate = control.gate(sidOn, toolName);
    assert.equal(initialGate.allowed, true);
    assert.equal(initialGate.reason, 'no-observation');
    const failed = control.record(sidOn, { callId, toolName, isError: true });
    assert.equal(failed.knowledge.attempts.length, 1);
    assert.equal(failed.knowledge.failuers.length, 1);
    assert.equal(failed.plan.mode, 'adjust');
    assert.ok(failed.plan.stepCount > initial.plan.stepCount, 'plan must change after feedback');
    const blocked = control.gate(sidOn, toolName);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'repeat-after-failure');
    const succeeded = control.record(sidOn, { callId: callId + '-ok', toolName: toolName + '-next', isError: false });
    assert.equal(succeeded.plan.mode, 'proceed');
    assert.equal(succeeded.knowledge.completed.length, 1);
    let rejected = false;
    try { control.record(sidOn, { toolName: 'missing-is-error' }); } catch (error) { rejected = true; }
    assert.ok(rejected, 'record must reject missing isError');

    control.setEnabled(sidOff, false);
    const offBefore = control.read(sidOff);
    const offAfter = control.record(sidOff, { callId: callId + '-off', toolName, isError: true });
    assert.equal(offAfter.plan.stepCount, offBefore.plan.stepCount);
    assert.equal(offAfter.plan.mode, 'await-observation');
    assert.equal(offAfter.knowledge.attempts.length, 0);
    assert.equal(offAfter.knowledge.failuers.length, 0);
    const offGate = control.gate(sidOff, toolName);
    assert.equal(offGate.allowed, true);
    assert.equal(offGate.reason, 'feedback-disabled');

    control.clear(DEFAULT_SESSION_ID);
    control.setEnabled(DEFAULT_SESSION_ID, true);
    control.record(DEFAULT_SESSION_ID, { callId: callId + '-bare', toolName, isError: true });
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: bareToolCallId,
        name: 'agent-observation-feedback',
        arguments: JSON.stringify({ operation: 'gate', proposedStep: toolName })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === bareToolCallId);
    assert.ok(hit, 'tool result was not returned');
    const result = hit.result;
    assert.equal(result.isError, false, result.error && result.error.message ? result.error.message : 'tool failed');
    assert.equal(result.value.allowed, false);
    assert.equal(result.value.reason, 'repeat-after-failure');
  } finally {
    control.clear(sidOn);
    control.clear(sidOff);
    control.clear(DEFAULT_SESSION_ID);
  }
}