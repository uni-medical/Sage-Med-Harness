// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVICE_NAME,
  TEN_ITERATIONS,
  createSessionState,
  stageSessionPlan,
  recordIterationCompletion,
  nextRoundDecision,
  publicSessionState,
  isPlanObject,
} from './index.mjs';

test('positive', () => {
  let state = createSessionState('positive-session');
  for (let i = 1; i <= 10; i += 1) {
    state = recordIterationCompletion(state, { planId: `positive-plan-${i}`, iteration: i });
  }
  assert.equal(state.completedIterations, 10);
  assert.equal(state.status, 'stopped');
  assert.equal(state.stopReason, 'iteration-limit');
  assert.equal(state.exportStatus, 'ready');
  assert.deepEqual(state.exportedPlan, { planId: 'positive-plan-10', iteration: 10 });
  const decision = nextRoundDecision(state);
  assert.equal(decision.allow, false);
  assert.equal(decision.reason, 'iteration-limit');
  assert.equal(decision.termination.terminated, true);
  assert.deepEqual(decision.termination.exportedPlan, { planId: 'positive-plan-10', iteration: 10 });
  const afterStop = recordIterationCompletion(state, { planId: 'positive-plan-11', iteration: 11 });
  assert.equal(afterStop.completedIterations, 10);
  assert.deepEqual(afterStop.exportedPlan, { planId: 'positive-plan-10', iteration: 10 });
});

test('negative', () => {
  let state = createSessionState('negative-session');
  for (let i = 1; i <= 9; i += 1) {
    state = recordIterationCompletion(state, { planId: `negative-plan-${i}`, iteration: i });
  }
  assert.equal(state.completedIterations, 9);
  assert.equal(state.status, 'active');
  assert.equal(state.stopReason, null);
  assert.equal(state.exportedPlan, null);
  assert.equal(state.exportStatus, 'not-ready');
  const decision = nextRoundDecision(state);
  assert.equal(decision.allow, true);
  assert.equal(decision.reason, 'below-iteration-limit');
  assert.equal(decision.termination, null);
});

test('pending-plan-at-tenth-completion', () => {
  let state = createSessionState('pending-session');
  for (let i = 1; i <= 9; i += 1) {
    state = recordIterationCompletion(state, { planId: `pending-plan-${i}`, iteration: i });
  }
  const tenthPlan = { planId: 'pending-plan-10', iteration: 10 };
  state = stageSessionPlan(state, tenthPlan);
  assert.equal(state.completedIterations, 9);
  assert.equal(state.exportedPlan, null);
  state = recordIterationCompletion(state);
  assert.equal(state.completedIterations, 10);
  assert.equal(state.status, 'stopped');
  assert.deepEqual(state.exportedPlan, { planId: 'pending-plan-10', iteration: 10 });
});

test('missing-plan-stops-without-inventing-export', () => {
  let state = createSessionState('missing-plan-session');
  for (let i = 1; i <= 10; i += 1) {
    state = recordIterationCompletion(state);
  }
  assert.equal(state.completedIterations, 10);
  assert.equal(state.status, 'stopped');
  assert.equal(state.exportedPlan, null);
  assert.equal(state.exportStatus, 'missing-plan');
});

test('edge-cases-and-invalid-plan', () => {
  assert.equal(TEN_ITERATIONS, 10);
  assert.equal(isPlanObject({ a: 1 }), true);
  assert.equal(isPlanObject(null), false);
  assert.equal(isPlanObject([]), false);
  assert.equal(isPlanObject('plan'), false);
  assert.throws(() => recordIterationCompletion(createSessionState('bad-plan'), []), TypeError);
  const unknown = nextRoundDecision(null);
  assert.equal(unknown.allow, false);
  assert.equal(unknown.reason, 'unknown-session');
  let stopped = createSessionState('stop-stage');
  for (let i = 1; i <= 10; i += 1) {
    stopped = recordIterationCompletion(stopped, { iteration: i });
  }
  assert.equal(stopped.status, 'stopped');
  const afterStage = stageSessionPlan(stopped, { iteration: 11 });
  assert.equal(afterStage, stopped);
  assert.deepEqual(afterStage.exportedPlan, { iteration: 10 });
  const view = publicSessionState(stopped);
  assert.equal(view.status, 'stopped');
  assert.equal(view.allowNextRound, false);
  assert.deepEqual(view.exportedPlan, { iteration: 10 });
  assert.equal(publicSessionState(null), null);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.completeIteration === 'function', 'service tenIterationStopExport must be mounted');
  const a = `tise-runtime-${globalThis.crypto.randomUUID()}`;
  const b = `tise-runtime-${globalThis.crypto.randomUUID()}`;
  try {
    let lastA = null;
    for (let i = 1; i <= 9; i += 1) {
      lastA = service.completeIteration({ sessionId: a, plan: { planId: `${a}-plan-${i}`, iteration: i } });
      assert.equal(lastA.ok, true);
      assert.equal(lastA.status, 'active');
      assert.equal(lastA.completedIterations, i);
      assert.equal(lastA.allowNextRound, true);
      assert.equal(lastA.exportedPlan, null);
    }
    const tenthPlan = { planId: `${a}-plan-10`, iteration: 10 };
    const staged = service.stagePlan({ sessionId: a, plan: tenthPlan });
    assert.equal(staged.ok, true);
    assert.equal(staged.pending, true);
    const stopped = service.completeIteration({ sessionId: a });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.completedIterations, 10);
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.terminated, true);
    assert.equal(stopped.allowNextRound, false);
    assert.equal(stopped.stopReason, 'iteration-limit');
    assert.deepEqual(stopped.exportedPlan, { planId: `${a}-plan-10`, iteration: 10 });
    const exported = service.getExportedPlan({ sessionId: a });
    assert.equal(exported.ok, true);
    assert.deepEqual(exported.exportedPlan, { planId: `${a}-plan-10`, iteration: 10 });
    const gate = service.requestNextRound({ sessionId: a });
    assert.equal(gate.ok, true);
    assert.equal(gate.startedRound, false);
    assert.equal(gate.terminated, true);
    assert.deepEqual(gate.exportedPlan, { planId: `${a}-plan-10`, iteration: 10 });
    const afterStop = service.completeIteration({ sessionId: a, plan: { planId: `${a}-plan-11`, iteration: 11 } });
    assert.equal(afterStop.completedIterations, 10);
    assert.deepEqual(afterStop.exportedPlan, { planId: `${a}-plan-10`, iteration: 10 });

    let lastB = null;
    for (let i = 1; i <= 9; i += 1) {
      lastB = service.completeIteration({ sessionId: b, plan: { planId: `${b}-plan-${i}`, iteration: i } });
    }
    assert.equal(lastB.ok, true);
    assert.equal(lastB.completedIterations, 9);
    assert.equal(lastB.status, 'active');
    assert.equal(lastB.allowNextRound, true);
    assert.equal(lastB.exportedPlan, null);
    const snapshotB = service.getState({ sessionId: b });
    assert.equal(snapshotB.ok, true);
    assert.equal(snapshotB.status, 'active');
    assert.equal(snapshotB.exportedPlan, null);
    const noAgent = service.requestNextRound({ sessionId: b, prompt: 'synthetic next prompt' });
    assert.equal(noAgent.ok, false);
    assert.equal(noAgent.error, 'missing-agent');
    assert.equal(noAgent.startedRound, false);
    const snapshotA = service.getState({ sessionId: a });
    assert.equal(snapshotA.ok, true);
    assert.equal(snapshotA.status, 'stopped');
  } finally {
    if (service && typeof service.clearSession === 'function') {
      service.clearSession({ sessionId: a });
      service.clearSession({ sessionId: b });
    }
  }
}
