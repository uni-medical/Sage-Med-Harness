// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVICE_NAME,
  routeBranch,
  createPlanSnapshot,
  checkRevision,
  checkStep,
  conditionStep
} from './index.mjs';

const PLAN_A = [
  { actionId: 'global_observation', question: 'whole image context', target: null },
  { actionId: 'roi_grounding', question: 'localize region for question', target: null },
  { actionId: 'regional_analysis', question: 'inspect localized region', target: 'roi-1' }
];

const PLAN_SWAPPED = [
  { actionId: 'roi_grounding', question: 'localize region for question', target: null },
  { actionId: 'global_observation', question: 'whole image context', target: null },
  { actionId: 'regional_analysis', question: 'inspect localized region', target: 'roi-1' }
];

test('positive', () => {
  const direct = routeBranch({ f: 'yes-no', z: 'location', r: 'direct' }, true);
  assert.equal(direct.ok, true);
  assert.equal(direct.dispatch.bypassVisualEvidence, true);
  assert.deepEqual(direct.dispatch.stages.map((item) => item.stage), ['answer-generation']);

  const multi = routeBranch({ f: 'description', z: 'count', r: 'multi-step' }, true);
  assert.equal(multi.ok, true);
  assert.equal(multi.dispatch.bypassVisualEvidence, false);
  assert.equal(multi.dispatch.guide.f, 'description');
  assert.deepEqual(multi.dispatch.stages.map((item) => item.stage), [
    'visual-evidence-construction',
    'evidence-review',
    'evidence-fusion'
  ]);

  const snapshot = createPlanSnapshot(PLAN_A);
  assert.equal(snapshot.ok, true);
  const first = conditionStep(snapshot.items, 0, [], 0, true);
  assert.equal(first.ok, true);
  assert.equal(first.step.actionId, 'global_observation');
  const prior = [{ index: 0, actionId: 'global_observation', observation: { token: 'obs-0' }, status: null }];
  const second = conditionStep(snapshot.items, 1, prior, 1, true);
  assert.equal(second.ok, true);
  assert.equal(second.step.actionId, 'roi_grounding');
  assert.deepEqual(second.conditioning.priorEvidence, prior);
  assert.deepEqual(snapshot.items.map((item) => item.actionId), [
    'global_observation',
    'roi_grounding',
    'regional_analysis'
  ]);

  const revision = checkRevision(snapshot.items, PLAN_SWAPPED, true);
  assert.equal(revision.allowed, false);
  assert.equal(revision.reason, 'plan-lock:action-identity-or-order');
  const ordered = checkStep(snapshot.items, { index: 1, actionId: 'roi_grounding' }, 1, true);
  assert.equal(ordered.ok, true);
  const outOfOrder = checkStep(snapshot.items, { index: 1, actionId: 'roi_grounding' }, 0, true);
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.reason, 'plan-lock:out-of-order');
});

test('negative', () => {
  const directOff = routeBranch({ f: 'yes-no', z: 'location', r: 'direct' }, false);
  const multiOff = routeBranch({ f: 'description', z: 'count', r: 'multi-step' }, false);
  assert.equal(directOff.ok, true);
  assert.equal(multiOff.ok, true);
  assert.equal(directOff.dispatch.bypassVisualEvidence, true);
  assert.equal(multiOff.dispatch.bypassVisualEvidence, true);
  assert.equal(directOff.dispatch.controlApplied, false);
  assert.equal(multiOff.dispatch.controlApplied, false);
  assert.deepEqual(directOff.dispatch.stages.map((item) => item.stage), ['answer-generation']);
  assert.deepEqual(multiOff.dispatch.stages.map((item) => item.stage), ['answer-generation']);

  const snapshot = createPlanSnapshot(PLAN_A);
  assert.equal(snapshot.ok, true);
  const revision = checkRevision(snapshot.items, PLAN_SWAPPED, false);
  assert.equal(revision.allowed, true);
  assert.equal(revision.changed, true);
  assert.deepEqual(revision.items.map((item) => item.actionId), [
    'roi_grounding',
    'global_observation',
    'regional_analysis'
  ]);
  const changedEnabled = checkStep(snapshot.items, { index: 0, actionId: 'roi_grounding' }, 0, true);
  assert.equal(changedEnabled.ok, false);
  const changedDisabled = checkStep(snapshot.items, { index: 0, actionId: 'roi_grounding' }, 0, false);
  assert.equal(changedDisabled.ok, true);
  const orderEnabled = conditionStep(snapshot.items, 1, [], 0, true);
  assert.equal(orderEnabled.ok, false);
  const orderDisabled = conditionStep(snapshot.items, 1, [], 0, false);
  assert.equal(orderDisabled.ok, true);
  assert.equal(orderDisabled.step.actionId, 'roi_grounding');
});

test('boundary and invalid inputs', () => {
  const badInput = routeBranch(null, true);
  assert.equal(badInput.ok, false);
  const badForm = routeBranch({ f: 'maybe', z: 'location', r: 'direct' }, true);
  assert.equal(badForm.ok, false);
  const badRoute = routeBranch({ f: 'yes-no', z: 'location', r: 'mixed' }, true);
  assert.equal(badRoute.ok, false);
  const badPlan = createPlanSnapshot([{ actionId: 'a', question: 12 }]);
  assert.equal(badPlan.ok, false);

  const snapshot = createPlanSnapshot(PLAN_A);
  assert.equal(snapshot.ok, true);
  const unchanged = checkRevision(snapshot.items, PLAN_A, true);
  assert.equal(unchanged.allowed, true);
  assert.equal(unchanged.changed, false);
  const mismatch = checkStep(snapshot.items, { index: 0, actionId: 'roi_grounding' }, 0, true);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'plan-lock:action-mismatch');
  const badEvidence = conditionStep(snapshot.items, 0, 'not-an-array', 0, true);
  assert.equal(badEvidence.ok, false);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'veraFlowOrchestration service must be provided');
  assert.equal(service.controls.routeBranch, true);
  assert.equal(service.controls.planLock, true);

  const suffix = globalThis.crypto.randomUUID();
  const routeSessionId = 'vera-flow-probe-route-' + suffix;
  const planSessionId = 'vera-flow-probe-plan-' + suffix;

  try {
    const direct = service.submitInterpretation(routeSessionId, { f: 'yes-no', z: 'location', r: 'direct' });
    assert.equal(direct.ok, true);
    assert.equal(direct.dispatch.bypassVisualEvidence, true);
    assert.equal(direct.dispatch.stages.length, 1);
    assert.equal(direct.dispatch.stages[0].stage, 'answer-generation');

    const multi = service.submitInterpretation(routeSessionId, { f: 'description', z: 'count', r: 'multi-step' });
    assert.equal(multi.ok, true);
    assert.equal(multi.dispatch.bypassVisualEvidence, false);
    assert.equal(multi.dispatch.stages.length, 3);
    assert.equal(multi.dispatch.stages[0].stage, 'visual-evidence-construction');
    assert.equal(multi.dispatch.stages[0].guidedBy.f, 'description');
    assert.equal(multi.dispatch.stages[1].stage, 'evidence-review');
    assert.equal(multi.dispatch.stages[2].stage, 'evidence-fusion');

    const storedRoute = service.getRoute(routeSessionId);
    assert.equal(storedRoute.ok, true);
    assert.equal(storedRoute.dispatch.route, 'multi-step');

    const lockResult = service.lockPlan(planSessionId, PLAN_A);
    assert.equal(lockResult.ok, true);
    assert.equal(lockResult.plan.length, 3);

    const prepared0 = service.prepareStep(planSessionId, 0);
    assert.equal(prepared0.ok, true);
    assert.equal(prepared0.step.actionId, 'global_observation');
    assert.equal(prepared0.conditioning.priorEvidence.length, 0);

    const step0 = service.submitStep(planSessionId, {
      index: 0,
      actionId: 'global_observation',
      observation: { token: 'obs-0' }
    });
    assert.equal(step0.ok, true);

    const prepared1 = service.prepareStep(planSessionId, 1);
    assert.equal(prepared1.ok, true);
    assert.equal(prepared1.step.actionId, 'roi_grounding');
    assert.equal(prepared1.conditioning.priorEvidence.length, 1);
    assert.equal(prepared1.conditioning.priorEvidence[0].observation.token, 'obs-0');

    const early = service.prepareStep(planSessionId, 2);
    assert.equal(early.ok, false);
    assert.equal(early.reason, 'plan-lock:out-of-order');

    const revision = service.requestRevision(planSessionId, PLAN_SWAPPED);
    assert.equal(revision.allowed, false);
    assert.equal(revision.reason, 'plan-lock:action-identity-or-order');

    const badStep = service.submitStep(planSessionId, {
      index: 1,
      actionId: 'global_observation',
      observation: { token: 'bad' }
    });
    assert.equal(badStep.ok, false);

    const step1 = service.submitStep(planSessionId, {
      index: 1,
      actionId: 'roi_grounding',
      observation: { token: 'obs-1' }
    });
    assert.equal(step1.ok, true);

    const storedPlan = service.getPlan(planSessionId);
    assert.equal(storedPlan.ok, true);
    assert.equal(storedPlan.plan.length, 3);
    assert.equal(storedPlan.plan[0].actionId, 'global_observation');
    assert.equal(storedPlan.plan[1].actionId, 'roi_grounding');
  } finally {
    service.resetSession(routeSessionId);
    service.resetSession(planSessionId);
  }
}
