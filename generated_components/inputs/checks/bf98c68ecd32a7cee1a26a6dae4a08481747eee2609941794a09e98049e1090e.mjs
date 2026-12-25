function stageNames(dispatch) {
  return dispatch.stages.map((item) => item.stage);
}

const PLAN_A = [
  { actionId: 'global_observation', question: 'whole image context', target: null },
  { actionId: 'roi_grounding', question: 'localize region for question', target: null },
  { actionId: 'regional_analysis', question: 'inspect localized region', target: 'roi-1' }
];

const PLAN_SWAPPED = [PLAN_A[1], PLAN_A[0], PLAN_A[2]];

async function runtimeRole(ctx, assert) {
  const service = ctx.reflect.get('veraFlowOrchestration');
  assert.ok(service, 'veraFlowOrchestration service must be provided');
  assert.equal(typeof service.controls?.routeBranch, 'boolean');
  assert.equal(typeof service.controls?.planLock, 'boolean');
  const routeOn = service.controls.routeBranch;
  const planOn = service.controls.planLock;

  const suffix = globalThis.crypto.randomUUID();
  const routeSession = 'vera-accept-route-' + suffix;
  const planSession = 'vera-accept-plan-' + suffix;
  const badPlanSession = 'vera-accept-badplan-' + suffix;
  const unrelatedSession = 'vera-accept-unrelated-' + suffix;
  const resetProbeSession = 'vera-accept-reset-' + suffix;

  try {
    if (routeOn) {
      const direct = service.submitInterpretation(routeSession, { f: 'yes-no', z: 'location', r: 'direct' });
      assert.equal(direct.ok, true);
      assert.equal(direct.dispatch.route, 'direct');
      assert.equal(direct.dispatch.bypassVisualEvidence, true);
      assert.equal(direct.dispatch.controlApplied, true);
      assert.deepEqual(direct.dispatch.conditions, { f: 'yes-no', z: 'location' });
      assert.deepEqual(stageNames(direct.dispatch), ['answer-generation']);

      const multi = service.submitInterpretation(routeSession, { f: 'description', z: 'count', r: 'multi-step' });
      assert.equal(multi.ok, true);
      assert.equal(multi.dispatch.route, 'multi-step');
      assert.equal(multi.dispatch.bypassVisualEvidence, false);
      assert.equal(multi.dispatch.controlApplied, true);
      assert.deepEqual(multi.dispatch.guide, { f: 'description', z: 'count' });
      assert.deepEqual(multi.dispatch.stages[0].guidedBy, { f: 'description', z: 'count' });
      assert.deepEqual(stageNames(multi.dispatch), [
        'visual-evidence-construction',
        'evidence-review',
        'evidence-fusion'
      ]);

      const storedRoute = service.getRoute(routeSession);
      assert.equal(storedRoute.ok, true);
      assert.equal(storedRoute.dispatch.route, 'multi-step');

      assert.equal(service.submitInterpretation(routeSession, { f: 'maybe', z: 'count', r: 'direct' }).ok, false);
      assert.equal(service.submitInterpretation(routeSession, { f: 'yes-no', z: '', r: 'direct' }).ok, false);
      assert.equal(service.submitInterpretation(routeSession, { f: 'yes-no', z: 'count', r: 'mixed' }).ok, false);
      assert.equal(service.getRoute(routeSession).dispatch.route, 'multi-step');
    } else {
      const direct = service.submitInterpretation(routeSession, { f: 'yes-no', z: 'location', r: 'direct' });
      assert.equal(direct.ok, true);
      assert.equal(direct.dispatch.route, 'direct');
      assert.equal(direct.dispatch.requestedRoute, 'direct');
      assert.equal(direct.dispatch.bypassVisualEvidence, true);
      assert.equal(direct.dispatch.controlApplied, false);
      assert.deepEqual(direct.dispatch.conditions, { f: 'yes-no', z: 'location' });
      assert.deepEqual(stageNames(direct.dispatch), ['answer-generation']);

      const multi = service.submitInterpretation(routeSession, { f: 'description', z: 'count', r: 'multi-step' });
      assert.equal(multi.ok, true);
      assert.equal(multi.dispatch.route, 'direct');
      assert.equal(multi.dispatch.requestedRoute, 'multi-step');
      assert.equal(multi.dispatch.bypassVisualEvidence, true);
      assert.equal(multi.dispatch.controlApplied, false);
      assert.deepEqual(multi.dispatch.conditions, { f: 'description', z: 'count' });
      assert.deepEqual(stageNames(multi.dispatch), ['answer-generation']);
      assert.deepEqual(direct.dispatch.stages, multi.dispatch.stages);
      assert.equal(service.submitInterpretation(routeSession, { f: 'yes-no', z: 'count', r: 'mixed' }).ok, false);
      const storedRoute = service.getRoute(routeSession);
      assert.equal(storedRoute.ok, true);
      assert.equal(storedRoute.dispatch.requestedRoute, 'multi-step');
      assert.equal(storedRoute.dispatch.route, 'direct');
    }

    if (planOn) {
      const lock = service.lockPlan(planSession, PLAN_A);
      assert.equal(lock.ok, true);
      assert.deepEqual(lock.plan, PLAN_A);

      const secondLock = service.lockPlan(planSession, PLAN_SWAPPED);
      assert.equal(secondLock.ok, false);
      assert.equal(secondLock.reason, 'plan-lock:already-locked');

      const prepared0 = service.prepareStep(planSession, 0);
      assert.equal(prepared0.ok, true);
      assert.equal(prepared0.step.actionId, 'global_observation');
      assert.deepEqual(prepared0.conditioning.priorEvidence, []);
      assert.equal(prepared0.controlApplied, true);

      const step0 = service.submitStep(planSession, {
        index: 0,
        actionId: 'global_observation',
        observation: { finding: 'whole image observed' }
      });
      assert.equal(step0.ok, true);
      assert.equal(step0.nextIndex, 1);

      const prepared1 = service.prepareStep(planSession, 1);
      assert.equal(prepared1.ok, true);
      assert.equal(prepared1.step.actionId, 'roi_grounding');
      assert.equal(prepared1.conditioning.priorEvidence.length, 1);
      assert.deepEqual(prepared1.conditioning.priorEvidence[0].observation, { finding: 'whole image observed' });

      const early = service.prepareStep(planSession, 2);
      assert.equal(early.ok, false);
      assert.equal(early.reason, 'plan-lock:out-of-order');

      const revision = service.requestRevision(planSession, PLAN_SWAPPED);
      assert.equal(revision.allowed, false);
      assert.equal(revision.reason, 'plan-lock:action-identity-or-order');
      assert.deepEqual(revision.items.map((item) => item.actionId), [
        'global_observation',
        'roi_grounding',
        'regional_analysis'
      ]);

      const itemRevision = service.requestRevision(planSession, [
        { actionId: 'global_observation', question: 'changed question', target: null },
        PLAN_A[1],
        PLAN_A[2]
      ]);
      assert.equal(itemRevision.allowed, false);
      assert.equal(itemRevision.reason, 'plan-lock:plan-item-change');

      const wrongAction = service.submitStep(planSession, {
        index: 1,
        actionId: 'global_observation',
        observation: { finding: 'wrong action' }
      });
      assert.equal(wrongAction.ok, false);
      assert.equal(wrongAction.reason, 'plan-lock:action-mismatch');

      const step1 = service.submitStep(planSession, {
        index: 1,
        actionId: 'roi_grounding',
        observation: { roi: 'roi-1', status: 'grounded' }
      });
      assert.equal(step1.ok, true);
      assert.equal(step1.nextIndex, 2);

      const prepared2 = service.prepareStep(planSession, 2);
      assert.equal(prepared2.ok, true);
      assert.equal(prepared2.step.actionId, 'regional_analysis');
      assert.equal(prepared2.conditioning.priorEvidence.length, 2);

      const beyond = service.prepareStep(planSession, 3);
      assert.equal(beyond.ok, false);
      assert.equal(beyond.reason, 'step-out-of-range');

      assert.deepEqual(service.getPlan(planSession).plan, PLAN_A);
    } else {
      const lock = service.lockPlan(planSession, PLAN_A);
      assert.equal(lock.ok, true);
      assert.deepEqual(lock.plan, PLAN_A);

      const prepared0 = service.prepareStep(planSession, 0);
      assert.equal(prepared0.ok, true);
      assert.equal(prepared0.step.actionId, 'global_observation');
      assert.equal(prepared0.controlApplied, false);
      assert.deepEqual(prepared0.conditioning.priorEvidence, []);

      const step0 = service.submitStep(planSession, {
        index: 0,
        actionId: 'global_observation',
        observation: { finding: 'whole image observed' }
      });
      assert.equal(step0.ok, true);
      assert.equal(step0.nextIndex, 1);

      const early = service.prepareStep(planSession, 2);
      assert.equal(early.ok, true);
      assert.equal(early.step.actionId, 'regional_analysis');
      assert.equal(early.controlApplied, false);

      const revision = service.requestRevision(planSession, PLAN_SWAPPED);
      assert.equal(revision.allowed, true);
      assert.equal(revision.changed, true);
      assert.equal(revision.enforced, false);
      assert.deepEqual(revision.items, PLAN_SWAPPED);
      assert.deepEqual(service.getPlan(planSession).plan, PLAN_SWAPPED);

      const nextPrepared = service.prepareStep(planSession, 1);
      assert.equal(nextPrepared.ok, true);
      assert.equal(nextPrepared.step.actionId, 'global_observation');
      assert.equal(nextPrepared.controlApplied, false);
      assert.equal(nextPrepared.conditioning.priorEvidence.length, 1);
      assert.deepEqual(nextPrepared.conditioning.priorEvidence[0].observation, { finding: 'whole image observed' });

      const unlisted = service.submitStep(planSession, {
        index: 1,
        actionId: 'unlisted_action',
        observation: { finding: 'accepted while plan lock disabled' }
      });
      assert.equal(unlisted.ok, true);
      assert.equal(unlisted.nextIndex, 2);

      const prepared2 = service.prepareStep(planSession, 2);
      assert.equal(prepared2.ok, true);
      assert.equal(prepared2.step.actionId, 'regional_analysis');
      assert.equal(prepared2.conditioning.priorEvidence.length, 2);
    }

    assert.equal(service.lockPlan(badPlanSession, [{ actionId: 'a', question: 12 }]).ok, false);

    const absentRoute = service.getRoute(unrelatedSession);
    assert.equal(absentRoute.ok, true);
    assert.equal(absentRoute.dispatch, null);
    const absentPlan = service.getPlan(unrelatedSession);
    assert.equal(absentPlan.ok, true);
    assert.equal(absentPlan.plan, null);
    const noPlanStep = service.prepareStep(unrelatedSession, 0);
    assert.equal(noPlanStep.ok, false);
    assert.equal(noPlanStep.reason, 'no-plan');

    assert.equal(service.submitInterpretation(resetProbeSession, { f: 'yes-no', z: 'reset-check', r: 'multi-step' }).ok, true);
    assert.equal(service.lockPlan(resetProbeSession, PLAN_A).ok, true);
    const reset = service.resetSession(resetProbeSession);
    assert.equal(reset.ok, true);
    assert.equal(service.getRoute(resetProbeSession).dispatch, null);
    assert.equal(service.getPlan(resetProbeSession).plan, null);
  } finally {
    service.resetSession(routeSession);
    service.resetSession(planSession);
    service.resetSession(badPlanSession);
    service.resetSession(unrelatedSession);
    service.resetSession(resetProbeSession);
  }
}

async function integrationRole(ctx, assert, runTask) {
  const service = ctx.reflect.get('veraFlowOrchestration');
  assert.ok(service, 'veraFlowOrchestration service must be provided');

  const suffix = globalThis.crypto.randomUUID();
  const routeSession = 'vera-int-route-' + suffix;
  const planSession = 'vera-int-plan-' + suffix;
  const badPlanSession = 'vera-int-badplan-' + suffix;
  const unrelatedSession = 'vera-int-unrelated-' + suffix;
  let agentSessionId = null;

  try {
    const direct = service.submitInterpretation(routeSession, { f: 'yes-no', z: 'laterality', r: 'direct' });
    assert.equal(direct.ok, true);
    assert.equal(direct.dispatch.bypassVisualEvidence, true);
    assert.deepEqual(stageNames(direct.dispatch), ['answer-generation']);
    assert.equal(direct.dispatch.controlApplied, service.controls.routeBranch);

    const multi = service.submitInterpretation(routeSession, { f: 'description', z: 'diagnosis', r: 'multi-step' });
    assert.equal(multi.ok, true);
    if (service.controls.routeBranch) {
      assert.equal(multi.dispatch.route, 'multi-step');
      assert.equal(multi.dispatch.bypassVisualEvidence, false);
      assert.deepEqual(multi.dispatch.guide, { f: 'description', z: 'diagnosis' });
      assert.deepEqual(stageNames(multi.dispatch), [
        'visual-evidence-construction',
        'evidence-review',
        'evidence-fusion'
      ]);
    } else {
      assert.equal(multi.dispatch.route, 'direct');
      assert.equal(multi.dispatch.bypassVisualEvidence, true);
      assert.equal(multi.dispatch.controlApplied, false);
      assert.deepEqual(stageNames(multi.dispatch), ['answer-generation']);
    }

    assert.equal(service.lockPlan(planSession, PLAN_A).ok, true);
    const prepared0 = service.prepareStep(planSession, 0);
    assert.equal(prepared0.ok, true);
    assert.equal(prepared0.step.actionId, 'global_observation');
    const step0 = service.submitStep(planSession, {
      index: 0,
      actionId: 'global_observation',
      observation: { note: 'global view' }
    });
    assert.equal(step0.ok, true);
    const prepared1 = service.prepareStep(planSession, 1);
    assert.equal(prepared1.ok, true);
    assert.equal(prepared1.step.actionId, 'roi_grounding');
    assert.equal(prepared1.conditioning.priorEvidence.length, 1);
    assert.deepEqual(prepared1.conditioning.priorEvidence[0].observation, { note: 'global view' });

    if (service.controls.planLock) {
      const early = service.prepareStep(planSession, 2);
      assert.equal(early.ok, false);
      assert.equal(early.reason, 'plan-lock:out-of-order');
      const blocked = service.requestRevision(planSession, PLAN_SWAPPED);
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.reason, 'plan-lock:action-identity-or-order');
    } else {
      const allowed = service.requestRevision(planSession, PLAN_SWAPPED);
      assert.equal(allowed.allowed, true);
      assert.equal(allowed.enforced, false);
      assert.deepEqual(service.getPlan(planSession).plan, PLAN_SWAPPED);
      const next = service.prepareStep(planSession, 1);
      assert.equal(next.ok, true);
      assert.equal(next.step.actionId, 'global_observation');
      assert.equal(next.conditioning.priorEvidence.length, 1);
    }

    assert.equal(service.lockPlan(badPlanSession, [{ actionId: 'a', question: 12 }]).ok, false);

    assert.equal(service.submitInterpretation(unrelatedSession, { f: 'yes-no', z: 'unrelated', r: 'direct' }).ok, true);
    assert.equal(service.lockPlan(unrelatedSession, PLAN_A).ok, true);

    const result = await runTask({
      prompt: 'Report a brief non-clinical confirmation. Do not call any tools.',
      responses: ['Confirmation complete.'],
      before: (agent) => {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0);
        agentSessionId = agent.id;
        assert.equal(service.submitInterpretation(agent.id, { f: 'yes-no', z: 'location', r: 'multi-step' }).ok, true);
        assert.equal(service.lockPlan(agent.id, PLAN_A).ok, true);
      }
    });

    assert.ok(agentSessionId);
    assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1);
    assert.ok(Array.isArray(result.events));
    const endEvent = result.events.find((event) => event.type === 'turn/end');
    assert.ok(endEvent, 'a real turn/end event must be emitted');
    assert.equal(endEvent.data?.reason?.kind, 'completed');

    assert.equal(service.getRoute(agentSessionId).dispatch, null);
    assert.equal(service.getPlan(agentSessionId).plan, null);
    const unrelatedRoute = service.getRoute(unrelatedSession);
    assert.equal(unrelatedRoute.ok, true);
    assert.ok(unrelatedRoute.dispatch);
    assert.deepEqual(service.getPlan(unrelatedSession).plan, PLAN_A);
  } finally {
    service.resetSession(routeSession);
    service.resetSession(planSession);
    service.resetSession(badPlanSession);
    service.resetSession(unrelatedSession);
    if (agentSessionId) service.resetSession(agentSessionId);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    return runtimeRole(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    return integrationRole(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
