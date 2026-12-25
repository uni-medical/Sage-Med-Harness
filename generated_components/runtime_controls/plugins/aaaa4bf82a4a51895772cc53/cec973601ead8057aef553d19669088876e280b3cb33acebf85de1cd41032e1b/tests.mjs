// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { apply, beginTurn, evaluateStep, initialStepState, inject, isStepCompletionEvent, name, resolveTurnEnd, validateMaxSteps } from './index.mjs';

function stepEvent(number, type = 'step/end') {
  return { type, payload: { step: number } };
}

test('plugin surface', () => {
  assert.equal(name, 'orchestration-step-budget');
  assert.equal(Array.isArray(inject), true);
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  let state = beginTurn(initialStepState());
  let decision = null;
  for (let step = 1; step <= 15; step += 1) {
    decision = evaluateStep(state, stepEvent(step), 15);
    state = decision.state;
    assert.equal(decision.terminate, step === 15, 'termination must happen exactly at step 15, step ' + step);
    assert.equal(decision.counted, true);
  }
  assert.equal(state.steps, 15);
  assert.equal(state.terminated, true);
  const end = resolveTurnEnd(state);
  assert.equal(end.action, 'request-final');
  assert.equal(end.state.finalRequested, true);
  const afterCancel = evaluateStep(state, stepEvent(16), 15);
  assert.equal(afterCancel.counted, false);
  assert.equal(afterCancel.terminate, false);
  assert.equal(afterCancel.state.steps, 15);
});

test('negative', () => {
  let state = beginTurn(initialStepState());
  for (let step = 1; step <= 14; step += 1) {
    const decision = evaluateStep(state, stepEvent(step), 15);
    state = decision.state;
    assert.equal(decision.terminate, false);
    assert.equal(state.steps, step);
  }
  assert.equal(state.terminated, false);
  assert.equal(resolveTurnEnd(state).action, 'clear');
  const started = evaluateStep(state, stepEvent(15, 'step/start'), 15);
  assert.equal(started.counted, false);
  assert.equal(started.terminate, false);
  assert.equal(started.state.steps, 14);
});

test('dedupe and non-step events', () => {
  const initial = beginTurn(null);
  const first = evaluateStep(initial, stepEvent(1), 15);
  const duplicate = evaluateStep(first.state, stepEvent(1), 15);
  assert.equal(first.counted, true);
  assert.equal(duplicate.counted, false);
  assert.equal(duplicate.state.steps, 1);
  const wrong = evaluateStep(initial, { type: 'tool/end', payload: { step: 1 } }, 15);
  assert.equal(wrong.counted, false);
  assert.equal(isStepCompletionEvent({ type: 'step/end' }), true);
  assert.equal(isStepCompletionEvent({ type: 'step/start' }), false);
});

test('final turn is requested once', () => {
  let state = beginTurn(initialStepState());
  for (let step = 1; step <= 15; step += 1) {
    state = evaluateStep(state, stepEvent(step), 15).state;
  }
  const requested = resolveTurnEnd(state);
  assert.equal(requested.action, 'request-final');
  const finalTurn = beginTurn(requested.state);
  assert.equal(finalTurn.finalRequested, true);
  assert.equal(finalTurn.steps, 0);
  assert.equal(finalTurn.terminated, false);
  let finalState = finalTurn;
  for (let step = 1; step <= 15; step += 1) {
    finalState = evaluateStep(finalState, stepEvent(step), 15).state;
  }
  assert.equal(finalState.terminated, true);
  const secondEnd = resolveTurnEnd(finalState);
  assert.equal(secondEnd.action, 'clear');
  assert.equal(secondEnd.state, null);
});

test('invalid inputs are rejected', () => {
  assert.equal(validateMaxSteps(15), 15);
  assert.throws(() => validateMaxSteps(0), RangeError);
  assert.throws(() => validateMaxSteps(-1), RangeError);
  assert.throws(() => validateMaxSteps(2.5), RangeError);
  assert.throws(() => validateMaxSteps(null), RangeError);
  assert.throws(() => validateMaxSteps('15'), RangeError);
  assert.throws(() => evaluateStep({ steps: -1, terminated: false, finalRequested: false, lastStepKey: null }, stepEvent(1), 15), RangeError);
  assert.throws(() => evaluateStep('broken', stepEvent(1), 15), TypeError);
  assert.equal(evaluateStep(null, stepEvent(1), 15).state.steps, 1);
});

export async function runtimeCheck(ctx, assert) {
  const probe = ctx.reflect.get('orchestrationStepBudget');
  assert.ok(probe, 'orchestrationStepBudget service must be registered');
  const sessionId = 'orchestration-step-budget-probe-' + globalThis.crypto.randomUUID();
  let dispose = null;
  try {
    const created = await ctx.agents.create({ sessionId });
    assert.ok(created !== null && created !== undefined && created.agent !== null && created.agent !== undefined, 'ctx.agents.create must return an agent');
    dispose = created.dispose;
    let snapshot = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      snapshot = probe.snapshot(sessionId);
      if (snapshot === null && typeof created.agent.id === 'string') {
        snapshot = probe.snapshot(created.agent.id);
      }
      if (snapshot !== null) {
        break;
      }
      await delay(2);
    }
    assert.ok(snapshot !== null, 'created agent must be tracked by the plugin');
    assert.equal(snapshot.agentBound, true);
    assert.equal(snapshot.steps, 0);
    assert.equal(snapshot.terminated, false);
    assert.equal(snapshot.finalRequested, false);
    assert.ok(Number.isInteger(snapshot.maxSteps) && snapshot.maxSteps >= 1);
  } finally {
    if (typeof dispose === 'function') {
      await dispose();
    }
  }
}
