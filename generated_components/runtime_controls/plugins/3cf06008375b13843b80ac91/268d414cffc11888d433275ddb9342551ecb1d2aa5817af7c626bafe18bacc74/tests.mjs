// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyGateInput, createGateState, gateInputFromEvent } from './index.mjs';

const QUESTION = 'Have we gathered enough context to move to a recommendation?';

test('positive', () => {
  const initial = createGateState();
  assert.deepEqual(initial, { stage: 'context-gathering', confirmed: false, confirmRequested: false });
  const first = applyGateInput(initial, { kind: 'decision' });
  assert.equal(first.outcome.allowed, false);
  assert.equal(first.outcome.action, 'confirm-request');
  assert.equal(first.outcome.stage, 'context-gathering');
  assert.equal(first.outcome.confirmRequest.question, QUESTION);
  assert.deepEqual(first.state, { stage: 'context-gathering', confirmed: false, confirmRequested: true });
  const blockedAgain = applyGateInput(first.state, { kind: 'decision' });
  assert.equal(blockedAgain.outcome.allowed, false);
  assert.equal(blockedAgain.state.stage, 'context-gathering');
  const confirmed = applyGateInput(blockedAgain.state, { kind: 'user-confirm', confirmed: true });
  assert.equal(confirmed.outcome.ok, true);
  assert.equal(confirmed.outcome.action, 'confirmation-recorded');
  assert.equal(confirmed.state.confirmed, true);
  assert.equal(confirmed.state.stage, 'context-gathering');
  const released = applyGateInput(confirmed.state, { kind: 'decision' });
  assert.equal(released.outcome.allowed, true);
  assert.equal(released.outcome.action, 'transition');
  assert.equal(released.outcome.stage, 'recommendation');
  assert.equal(released.outcome.confirmRequest, null);
  assert.deepEqual(released.state, { stage: 'recommendation', confirmed: true, confirmRequested: true });
});

test('negative', () => {
  const initial = createGateState();
  const released = applyGateInput(initial, { kind: 'decision' }, { gateEnabled: false });
  assert.equal(released.outcome.allowed, true);
  assert.equal(released.outcome.action, 'direct-transition');
  assert.equal(released.outcome.stage, 'recommendation');
  assert.equal(released.outcome.confirmRequest, null);
  assert.deepEqual(released.state, { stage: 'recommendation', confirmed: false, confirmRequested: false });
});

test('confirmation-false-keeps-gate-closed', () => {
  const notYetConfirmed = applyGateInput(createGateState(), { kind: 'user-confirm', confirmed: false });
  assert.equal(notYetConfirmed.outcome.action, 'confirmation-set-false');
  assert.equal(notYetConfirmed.state.confirmed, false);
  const blocked = applyGateInput(notYetConfirmed.state, { kind: 'decision' });
  assert.equal(blocked.outcome.allowed, false);
  assert.equal(blocked.outcome.action, 'confirm-request');
});

test('invalid-inputs-are-rejected', () => {
  assert.throws(() => applyGateInput(createGateState(), { kind: 'user-confirm', confirmed: 'yes' }), TypeError);
  assert.throws(() => applyGateInput(createGateState(), { kind: 'unknown' }), TypeError);
  assert.throws(() => applyGateInput({ stage: 'unknown', confirmed: false, confirmRequested: false }, { kind: 'decision' }), TypeError);
  assert.throws(() => applyGateInput(createGateState(), { kind: 'decision' }, { gateEnabled: 'yes' }), TypeError);
});

test('event-extraction-requires-explicit-structured-confirmation', () => {
  assert.deepEqual(gateInputFromEvent({ type: 'user/message', data: { hcRecommendationConfirmGate: { kind: 'user-confirm', confirmed: true } } }), { kind: 'user-confirm', confirmed: true });
  assert.equal(gateInputFromEvent({ type: 'user/message', data: { text: 'yes, enough' } }), null);
  assert.equal(gateInputFromEvent({ type: 'user/message', data: { hcRecommendationConfirmGate: { kind: 'user-confirm', confirmed: 'yes' } } }), null);
  assert.equal(gateInputFromEvent(null), null);
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('hcRecommendationConfirmGate');
  assert.ok(gate, 'gate service is provided');
  assert.equal(typeof gate.evaluate, 'function');
  assert.equal(typeof gate.record, 'function');
  assert.equal(typeof gate.inspect, 'function');
  assert.equal(typeof gate.reset, 'function');
  const id = 'rc-' + globalThis.crypto.randomUUID();
  const otherId = 'rc-' + globalThis.crypto.randomUUID();
  try {
    gate.reset(id);
    gate.reset(otherId);
    assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: false });
    const first = gate.evaluate(id);
    assert.equal(first.allowed, false);
    assert.equal(first.action, 'confirm-request');
    assert.equal(first.stage, 'context-gathering');
    assert.equal(first.confirmRequest.question, 'Have we gathered enough context to move to a recommendation?');
    assert.deepEqual(gate.inspect(id), { stage: 'context-gathering', confirmed: false, confirmRequested: true });
    const other = gate.evaluate(otherId);
    assert.equal(other.allowed, false);
    assert.equal(gate.inspect(otherId).stage, 'context-gathering');
    const confirmed = gate.record(id, { kind: 'user-confirm', confirmed: true });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.action, 'confirmation-recorded');
    assert.equal(gate.inspect(id).confirmed, true);
    const released = gate.evaluate(id);
    assert.equal(released.allowed, true);
    assert.equal(released.action, 'transition');
    assert.equal(released.stage, 'recommendation');
    assert.equal(released.confirmRequest, null);
    assert.equal(gate.inspect(id).stage, 'recommendation');
  } finally {
    gate.reset(id);
    gate.reset(otherId);
  }
}
