// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  SERVICE_NAME,
  apply,
  normalizeRequiredSteps,
  createRunState,
  allStepsCompleted,
  applyStepCompletion,
  canNavigate,
} from './index.mjs';

test('positive', () => {
  const state = createRunState('session-positive', ['step-1', 'step-2']);
  const first = applyStepCompletion(state, 'step-1');
  assert.equal(first.triggered, false);
  assert.equal(first.state.terminated, false);
  assert.equal(canNavigate(first.state), true);
  const completed = applyStepCompletion(first.state, 'step-2');
  assert.equal(completed.triggered, true);
  assert.equal(completed.state.terminated, true);
  assert.equal(canNavigate(completed.state), false);
});

test('negative', () => {
  const state = createRunState('session-negative', ['step-1', 'step-2']);
  const partial = applyStepCompletion(state, 'step-1');
  const repeated = applyStepCompletion(partial.state, 'step-1');
  assert.equal(partial.triggered, false);
  assert.equal(repeated.triggered, false);
  assert.equal(repeated.state.terminated, false);
  assert.equal(canNavigate(repeated.state), true);
});

test('plugin exports', () => {
  assert.equal(name, 'terminate-run-on-step-completion');
  assert.deepEqual(inject, []);
  assert.equal(SERVICE_NAME, 'terminateRunOnStepCompletion');
  assert.equal(typeof apply, 'function');
});

test('required steps are validated', () => {
  assert.throws(() => normalizeRequiredSteps([]), TypeError);
  assert.throws(() => normalizeRequiredSteps(null), TypeError);
  assert.throws(() => normalizeRequiredSteps(['step-1', 'step-1']), TypeError);
  assert.throws(() => normalizeRequiredSteps(['step-1', '']), TypeError);
  assert.throws(() => createRunState('', ['step-1']), TypeError);
  assert.deepEqual(normalizeRequiredSteps(['b', 'a']), ['b', 'a']);
});

test('completion is order independent', () => {
  const state = createRunState('session-order', ['a', 'b', 'c']);
  const first = applyStepCompletion(state, 'c');
  const second = applyStepCompletion(first.state, 'a');
  assert.equal(second.state.terminated, false);
  const third = applyStepCompletion(second.state, 'b');
  assert.equal(third.triggered, true);
  assert.equal(third.state.terminated, true);
});

test('unknown step and malformed state are rejected', () => {
  const state = createRunState('session-invalid', ['a']);
  assert.throws(() => applyStepCompletion(state, 'b'), TypeError);
  assert.throws(() => applyStepCompletion(state, ''), TypeError);
  assert.throws(() => applyStepCompletion(null, 'a'), TypeError);
  assert.throws(() => applyStepCompletion({ requiredSteps: [], completedSteps: [], terminated: false }, 'a'), TypeError);
});

test('terminated run remains terminated', () => {
  const done = applyStepCompletion(createRunState('session-stable', ['a']), 'a');
  const again = applyStepCompletion(done.state, 'a');
  assert.equal(again.triggered, false);
  assert.equal(again.state.terminated, true);
  assert.equal(canNavigate(again.state), false);
});

test('empty prescribed step list does not count as complete', () => {
  const state = { sessionId: 'session-empty', requiredSteps: [], completedSteps: [], terminated: false };
  assert.equal(allStepsCompleted(state), false);
  assert.equal(canNavigate(state), true);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'terminateRunOnStepCompletion service is not registered');
  const sessionId = 'runtime-' + globalThis.crypto.randomUUID();
  const steps = ['step-alpha', 'step-beta'];
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId });
    service.startRun(sessionId, steps);
    for (let i = 0; i < 4; i += 1) {
      const view = service.readRunState(sessionId);
      if (view.agentAttached) break;
      await Promise.resolve();
    }
    const started = service.readRunState(sessionId);
    assert.equal(started.terminated, false);
    assert.equal(started.agentAttached, true, 'real host agent was not bound to the run');
    assert.equal(service.isNavigationBlocked(sessionId), false);

    const partial = service.completeStep(sessionId, 'step-alpha');
    assert.equal(partial.terminated, false);
    assert.equal(partial.navigationBlocked, false);
    assert.equal(partial.cancellationRequested, false);
    assert.equal(service.isNavigationBlocked(sessionId), false);

    const completed = service.completeStep(sessionId, 'step-beta');
    assert.equal(completed.terminated, true);
    assert.equal(completed.navigationBlocked, true);
    assert.equal(completed.cancellationRequested, true);
    assert.equal(service.isNavigationBlocked(sessionId), true);
  } finally {
    if (service) service.clearRun(sessionId);
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}
