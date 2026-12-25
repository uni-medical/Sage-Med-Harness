function normalizeConfigShape(config) {
  return {
    enabled: config?.enabled,
    lowConfidenceRule: config?.lowConfidenceRule,
    checklistEventType: config?.checklistEventType,
    feedbackEventType: config?.feedbackEventType
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const service = ctx.reflect.get('lowConfidenceServiceRouting');
  assert.ok(service && typeof service === 'object', 'lowConfidenceServiceRouting service must be registered');
  const expectedMethods = ['configure', 'getConfig', 'submitChecklist', 'submitFeedback', 'getRouting', 'listRoutes', 'clearSession'];
  for (const method of expectedMethods) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  const previousConfig = normalizeConfigShape(service.getConfig());
  const suffix = globalThis.crypto.randomUUID();
  const sessionMain = `runtime-main-${suffix}`;
  const sessionControl = `runtime-control-${suffix}`;
  const sessionOther = `runtime-other-${suffix}`;
  try {
    const rule = { operator: '<=', threshold: 0.4 };
    const setup = {
      enabled: true,
      lowConfidenceRule: rule,
      checklistEventType: `runtime-checklist-${suffix}`,
      feedbackEventType: `runtime-feedback-${suffix}`
    };
    const configured = service.configure(setup);
    assert.deepEqual(normalizeConfigShape(configured), setup);
    assert.deepEqual(normalizeConfigShape(service.getConfig()), setup);
    assert.equal(service.listRoutes({ sessionId: sessionMain }).length, 0);

    const lowChecklist = { id: `low-${suffix}`, rootConfidenceScore: 0.2, note: 'synthetic-abstract-input' };
    const routed = service.submitChecklist({ sessionId: sessionMain, checklist: lowChecklist });
    assert.equal(routed.routed, true);
    assert.equal(routed.reason, 'routed-to-service-layer');
    assert.equal(routed.status, 'pending-review');
    assert.equal(routed.rootConfidenceScore, 0.2);
    assert.ok(isNonEmptyString(routed.routingId), 'routingId must be a non-empty string');
    const pending = service.getRouting({ sessionId: sessionMain, routingId: routed.routingId });
    assert.ok(pending);
    assert.equal(pending.sessionId, sessionMain);
    assert.equal(pending.routingId, routed.routingId);
    assert.equal(pending.status, 'pending-review');
    assert.equal(pending.rootConfidenceScore, 0.2);
    assert.deepEqual(pending.checklist, lowChecklist);
    assert.equal(pending.feedback, null);
    assert.equal(service.listRoutes({ sessionId: sessionMain }).length, 1);

    const reviewDetail = { note: `synthetic-review-${suffix}` };
    const reviewedResult = service.submitFeedback({
      sessionId: sessionMain,
      routingId: routed.routingId,
      action: 'review',
      feedback: reviewDetail
    });
    assert.equal(reviewedResult.accepted, true);
    assert.equal(reviewedResult.routingId, routed.routingId);
    assert.equal(reviewedResult.status, 'reviewed');
    assert.equal(reviewedResult.rootConfidenceScore, 0.2);
    const reviewed = service.getRouting({ sessionId: sessionMain, routingId: routed.routingId });
    assert.ok(reviewed);
    assert.equal(reviewed.status, 'reviewed');
    assert.equal(reviewed.rootConfidenceScore, 0.2);
    assert.deepEqual(reviewed.checklist, lowChecklist);
    assert.deepEqual(reviewed.feedback, { action: 'review', detail: reviewDetail });

    const duplicate = service.submitFeedback({
      sessionId: sessionMain,
      routingId: routed.routingId,
      action: 'adjust',
      feedback: { note: `duplicate-${suffix}` }
    });
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.reason, 'feedback-conflict');
    const stillReviewed = service.getRouting({ sessionId: sessionMain, routingId: routed.routingId });
    assert.ok(stillReviewed);
    assert.equal(stillReviewed.status, 'reviewed');
    assert.deepEqual(stillReviewed.feedback, { action: 'review', detail: reviewDetail });

    const boundaryChecklist = { id: `boundary-${suffix}`, rootConfidenceScore: 0.4 };
    const boundaryRouted = service.submitChecklist({ sessionId: sessionMain, checklist: boundaryChecklist });
    assert.equal(boundaryRouted.routed, true);
    assert.equal(boundaryRouted.status, 'pending-review');
    assert.equal(boundaryRouted.rootConfidenceScore, 0.4);
    const adjustDetail = { note: `synthetic-adjust-${suffix}` };
    const adjustedResult = service.submitFeedback({
      sessionId: sessionMain,
      routingId: boundaryRouted.routingId,
      action: 'adjust',
      feedback: adjustDetail
    });
    assert.equal(adjustedResult.accepted, true);
    assert.equal(adjustedResult.status, 'adjusted');
    assert.equal(adjustedResult.rootConfidenceScore, 0.4);
    const adjusted = service.getRouting({ sessionId: sessionMain, routingId: boundaryRouted.routingId });
    assert.ok(adjusted);
    assert.equal(adjusted.status, 'adjusted');
    assert.equal(adjusted.rootConfidenceScore, 0.4);
    assert.deepEqual(adjusted.checklist, boundaryChecklist);
    assert.deepEqual(adjusted.feedback, { action: 'adjust', detail: adjustDetail });
    assert.equal(service.listRoutes({ sessionId: sessionMain }).length, 2);

    service.configure({ ...setup, lowConfidenceRule: { operator: '<', threshold: 0.4 } });
    const strictBoundary = service.submitChecklist({
      sessionId: sessionControl,
      checklist: { id: `strict-boundary-${suffix}`, rootConfidenceScore: 0.4 }
    });
    assert.equal(strictBoundary.routed, false);
    assert.equal(strictBoundary.reason, 'not-low-confidence');
    assert.equal(strictBoundary.rootConfidenceScore, 0.4);
    assert.equal(service.listRoutes({ sessionId: sessionControl }).length, 0);

    service.configure(setup);
    const highResult = service.submitChecklist({
      sessionId: sessionControl,
      checklist: { id: `high-${suffix}`, rootConfidenceScore: 0.9 }
    });
    assert.equal(highResult.routed, false);
    assert.equal(highResult.reason, 'not-low-confidence');
    assert.equal(highResult.rootConfidenceScore, 0.9);
    assert.equal(service.listRoutes({ sessionId: sessionControl }).length, 0);

    service.configure({ ...setup, enabled: false });
    const disabledLowChecklist = { id: `disabled-${suffix}`, rootConfidenceScore: 0.2 };
    const disabledResult = service.submitChecklist({ sessionId: sessionControl, checklist: disabledLowChecklist });
    assert.equal(disabledResult.routed, false);
    assert.equal(disabledResult.reason, 'control-disabled');
    assert.equal(disabledResult.rootConfidenceScore, 0.2);
    assert.equal(service.listRoutes({ sessionId: sessionControl }).length, 0);

    service.configure(setup);
    const enabledSameChecklist = { id: `enabled-same-${suffix}`, rootConfidenceScore: 0.2 };
    const enabledSameResult = service.submitChecklist({ sessionId: sessionOther, checklist: enabledSameChecklist });
    assert.equal(enabledSameResult.routed, true);
    assert.equal(enabledSameResult.reason, 'routed-to-service-layer');
    assert.equal(enabledSameResult.status, 'pending-review');
    assert.equal(enabledSameResult.rootConfidenceScore, 0.2);
    assert.equal(service.listRoutes({ sessionId: sessionControl }).length, 0);
    assert.equal(service.listRoutes({ sessionId: sessionOther }).length, 1);

    const noRouteFeedback = service.submitFeedback({
      sessionId: sessionControl,
      routingId: `missing-route-${suffix}`,
      action: 'review',
      feedback: { note: 'no-route' }
    });
    assert.equal(noRouteFeedback.accepted, false);
    assert.equal(noRouteFeedback.reason, 'no-routed-checklist');

    const badAction = service.submitFeedback({
      sessionId: sessionMain,
      routingId: routed.routingId,
      action: 'unknown',
      feedback: null
    });
    assert.equal(badAction.accepted, false);
    assert.equal(badAction.reason, 'invalid-feedback-action');

    service.configure({ enabled: true });
    const missingRule = service.submitChecklist({ sessionId: sessionControl, checklist: disabledLowChecklist });
    assert.equal(missingRule.routed, false);
    assert.equal(missingRule.reason, 'missing-config');
    assert.deepEqual(missingRule.missing, ['lowConfidenceRule']);

    service.configure({});
    const missingBoth = service.submitChecklist({ sessionId: sessionControl, checklist: disabledLowChecklist });
    assert.equal(missingBoth.routed, false);
    assert.equal(missingBoth.reason, 'missing-config');
    assert.deepEqual(missingBoth.missing, ['enabled', 'lowConfidenceRule']);

    service.configure({ enabled: true, lowConfidenceRule: { operator: '>', threshold: 0.4 } });
    const invalidRule = service.submitChecklist({ sessionId: sessionControl, checklist: disabledLowChecklist });
    assert.equal(invalidRule.routed, false);
    assert.equal(invalidRule.reason, 'invalid-config');
    assert.deepEqual(invalidRule.invalid, ['lowConfidenceRule']);

    service.configure(setup);
    const invalidSession = service.submitChecklist({ sessionId: '', checklist: disabledLowChecklist });
    assert.equal(invalidSession.routed, false);
    assert.equal(invalidSession.reason, 'invalid-session-id');

    const invalidChecklist = service.submitChecklist({ sessionId: sessionControl, checklist: null });
    assert.equal(invalidChecklist.routed, false);
    assert.equal(invalidChecklist.reason, 'invalid-checklist');

    const invalidScore = service.submitChecklist({
      sessionId: sessionControl,
      checklist: { id: `invalid-score-${suffix}`, rootConfidenceScore: '0.2' }
    });
    assert.equal(invalidScore.routed, false);
    assert.equal(invalidScore.reason, 'invalid-root-confidence-score');

    const copy = service.getRouting({ sessionId: sessionMain, routingId: routed.routingId });
    assert.ok(copy);
    copy.status = 'mutated-by-caller';
    copy.checklist.rootConfidenceScore = 99;
    const afterMutation = service.getRouting({ sessionId: sessionMain, routingId: routed.routingId });
    assert.ok(afterMutation);
    assert.equal(afterMutation.status, 'reviewed');
    assert.equal(afterMutation.checklist.rootConfidenceScore, 0.2);
    assert.deepEqual(afterMutation.checklist, lowChecklist);
    assert.deepEqual(afterMutation.feedback, { action: 'review', detail: reviewDetail });

    const cleared = service.clearSession({ sessionId: sessionMain });
    assert.equal(cleared.cleared, 2);
    assert.equal(service.listRoutes({ sessionId: sessionMain }).length, 0);
    assert.equal(service.getRouting({ sessionId: sessionMain, routingId: routed.routingId }), null);
    assert.equal(service.listRoutes({ sessionId: sessionOther }).length, 1);
  } finally {
    service.configure(previousConfig);
    service.clearSession({ sessionId: sessionMain });
    service.clearSession({ sessionId: sessionControl });
    service.clearSession({ sessionId: sessionOther });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  const service = ctx.reflect.get('lowConfidenceServiceRouting');
  assert.ok(service && typeof service === 'object', 'lowConfidenceServiceRouting service must be registered');
  const expectedMethods = ['configure', 'getConfig', 'submitChecklist', 'submitFeedback', 'getRouting', 'listRoutes', 'clearSession'];
  for (const method of expectedMethods) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  const previousConfig = normalizeConfigShape(service.getConfig());
  const suffix = globalThis.crypto.randomUUID();
  const cleanupSessionIds = [];
  const controlEnabledSessionId = `integration-enabled-${suffix}`;
  const controlDisabledSessionId = `integration-disabled-${suffix}`;
  const rule = { operator: '<=', threshold: 0.4 };
  const eventConfig = {
    enabled: true,
    lowConfidenceRule: rule,
    checklistEventType: 'tool/result',
    feedbackEventType: 'tool/call'
  };
  try {
    const lowChecklist = {
      id: `event-feedback-checklist-${suffix}`,
      rootConfidenceScore: 0.25,
      synthetic: true
    };
    const feedbackDetail = { note: `synthetic-event-review-${suffix}` };
    const probeArgs = {
      routingId: '',
      action: 'review',
      feedback: feedbackDetail,
      value: `event-feedback-probe-${suffix}`,
      fail: false
    };
    let observedAgentId = null;
    let initialRouteCount = null;
    let seedOutcome = null;
    let initialRoute = null;
    let afterRouteSnapshot = null;
    const configured = service.configure(eventConfig);
    assert.deepEqual(normalizeConfigShape(configured), eventConfig);
    assert.deepEqual(normalizeConfigShape(service.getConfig()), eventConfig);

    const turnResult = await runTask({
      prompt: 'Synthetic integration verification for low-confidence service routing: invoke the available probe tool once with the supplied synthetic feedback payload, then confirm completion.',
      responses: [
        { tool: '__med_probe__', arguments: probeArgs },
        'synthetic completion after feedback event'
      ],
      before(agent) {
        observedAgentId = agent.id;
        cleanupSessionIds.push(agent.id);
        initialRouteCount = service.listRoutes({ sessionId: agent.id }).length;
        seedOutcome = service.submitChecklist({ sessionId: agent.id, checklist: lowChecklist });
        if (seedOutcome && seedOutcome.routed === true) {
          probeArgs.routingId = seedOutcome.routingId;
          initialRoute = service.getRouting({ sessionId: agent.id, routingId: seedOutcome.routingId });
        }
      },
      after(agent) {
        if (seedOutcome && seedOutcome.routed === true) {
          afterRouteSnapshot = service.getRouting({ sessionId: agent.id, routingId: seedOutcome.routingId });
        }
      }
    });

    assert.ok(turnResult && Array.isArray(turnResult.requests), 'real turn must return requests');
    assert.ok(turnResult.requests.length >= 2, 'real turn must include model requests');
    assert.ok(Array.isArray(turnResult.events), 'real turn must expose session events');
    assert.ok(isNonEmptyString(observedAgentId), 'real agent identity must be observed');
    assert.ok(turnResult.probeTool, 'probe tool must be bound for the real turn');
    assert.equal(initialRouteCount, 0, 'agent session must start without routing records');
    assert.ok(seedOutcome, 'low-confidence checklist seed must run before host events');
    assert.equal(seedOutcome.routed, true);
    assert.equal(seedOutcome.reason, 'routed-to-service-layer');
    assert.equal(seedOutcome.status, 'pending-review');
    assert.equal(seedOutcome.rootConfidenceScore, 0.25);
    assert.ok(isNonEmptyString(seedOutcome.routingId));
    assert.ok(initialRoute, 'pending routing record must be observable before the event');
    assert.equal(initialRoute.sessionId, observedAgentId);
    assert.equal(initialRoute.routingId, seedOutcome.routingId);
    assert.equal(initialRoute.status, 'pending-review');
    assert.equal(initialRoute.rootConfidenceScore, 0.25);
    assert.deepEqual(initialRoute.checklist, lowChecklist);
    assert.equal(initialRoute.feedback, null);

    const probeCall = turnResult.events.find((event) => event && event.type === 'tool/call' && event.data?.name === turnResult.probeTool);
    assert.ok(probeCall, 'probe tool call must be observed in the real turn');
    assert.ok(isNonEmptyString(probeCall.data?.callId), 'probe tool call must carry a call id');
    const parsedProbeArgs = JSON.parse(probeCall.data.arguments);
    assert.equal(parsedProbeArgs.routingId, seedOutcome.routingId, 'real host event payload must carry the routed checklist routingId');
    assert.equal(parsedProbeArgs.action, 'review');
    assert.deepEqual(parsedProbeArgs.feedback, feedbackDetail);

    assert.ok(afterRouteSnapshot, 'event-triggered feedback must remain observable on the same routing record');
    assert.equal(afterRouteSnapshot.sessionId, observedAgentId);
    assert.equal(afterRouteSnapshot.routingId, seedOutcome.routingId);
    assert.equal(afterRouteSnapshot.status, 'reviewed', 'real feedback event must move the routing record to reviewed');
    assert.equal(afterRouteSnapshot.rootConfidenceScore, 0.25);
    assert.deepEqual(afterRouteSnapshot.checklist, lowChecklist);
    assert.deepEqual(afterRouteSnapshot.feedback, { action: 'review', detail: feedbackDetail });

    const duplicateEventFeedback = service.submitFeedback({
      sessionId: observedAgentId,
      routingId: seedOutcome.routingId,
      action: 'adjust',
      feedback: { note: `duplicate-event-feedback-${suffix}` }
    });
    assert.equal(duplicateEventFeedback.accepted, false);
    assert.equal(duplicateEventFeedback.reason, 'feedback-conflict');
    const stillReviewed = service.getRouting({ sessionId: observedAgentId, routingId: seedOutcome.routingId });
    assert.ok(stillReviewed);
    assert.equal(stillReviewed.status, 'reviewed');
    assert.deepEqual(stillReviewed.feedback, { action: 'review', detail: feedbackDetail });

    const checklistEventConfig = {
      enabled: true,
      lowConfidenceRule: rule,
      checklistEventType: 'tool/call',
      feedbackEventType: 'tool/result'
    };
    const eventChecklist = { id: `event-checklist-${suffix}`, rootConfidenceScore: 0.2, synthetic: true };
    let checklistAgentId = null;
    let checklistInitialCount = null;
    let checklistRoutesAfter = null;
    const checklistConfigured = service.configure(checklistEventConfig);
    assert.deepEqual(normalizeConfigShape(checklistConfigured), checklistEventConfig);
    const checklistTurn = await runTask({
      prompt: 'Synthetic integration verification for low-confidence service routing: invoke the available probe tool once with the supplied synthetic checklist payload, then confirm completion.',
      responses: [
        { tool: '__med_probe__', arguments: { checklist: eventChecklist, value: `event-checklist-probe-${suffix}`, fail: false } },
        'synthetic completion after checklist event'
      ],
      before(agent) {
        checklistAgentId = agent.id;
        cleanupSessionIds.push(agent.id);
        checklistInitialCount = service.listRoutes({ sessionId: agent.id }).length;
      },
      after(agent) {
        checklistRoutesAfter = service.listRoutes({ sessionId: agent.id });
      }
    });
    assert.ok(checklistTurn && Array.isArray(checklistTurn.requests) && checklistTurn.requests.length >= 2);
    assert.ok(Array.isArray(checklistTurn.events));
    assert.ok(checklistTurn.probeTool, 'probe tool must be bound for the checklist event turn');
    assert.ok(isNonEmptyString(checklistAgentId));
    assert.equal(checklistInitialCount, 0);
    assert.ok(Array.isArray(checklistRoutesAfter));
    assert.equal(checklistRoutesAfter.length, 1, 'matching checklist event must register a pending routing record');
    const eventChecklistRoute = checklistRoutesAfter[0];
    assert.equal(eventChecklistRoute.sessionId, checklistAgentId);
    assert.equal(eventChecklistRoute.status, 'pending-review');
    assert.equal(eventChecklistRoute.rootConfidenceScore, 0.2);
    assert.deepEqual(eventChecklistRoute.checklist, eventChecklist);
    assert.equal(eventChecklistRoute.feedback, null);
    const checklistProbeCall = checklistTurn.events.find((event) => event && event.type === 'tool/call' && event.data?.name === checklistTurn.probeTool);
    assert.ok(checklistProbeCall, 'checklist probe tool call must be observed in the real turn');

    const negativeChecklist = {
      id: `event-negative-checklist-${suffix}`,
      rootConfidenceScore: 0.3,
      synthetic: true
    };
    let negativeAgentId = null;
    let negativeSeed = null;
    let negativeInitial = null;
    let negativeAfter = null;
    const negativeConfigured = service.configure(eventConfig);
    assert.deepEqual(normalizeConfigShape(negativeConfigured), eventConfig);
    const negativeTurn = await runTask({
      prompt: 'Synthetic negative-control turn: invoke the available probe tool once without feedback payload fields, then confirm completion.',
      responses: [
        { tool: '__med_probe__', arguments: { value: `negative-probe-${suffix}`, fail: false } },
        'synthetic completion after negative control'
      ],
      before(agent) {
        negativeAgentId = agent.id;
        cleanupSessionIds.push(agent.id);
        negativeSeed = service.submitChecklist({ sessionId: agent.id, checklist: negativeChecklist });
        if (negativeSeed && negativeSeed.routed === true) {
          negativeInitial = service.getRouting({ sessionId: agent.id, routingId: negativeSeed.routingId });
        }
      },
      after(agent) {
        if (negativeSeed && negativeSeed.routed === true) {
          negativeAfter = service.getRouting({ sessionId: agent.id, routingId: negativeSeed.routingId });
        }
      }
    });
    assert.ok(negativeTurn && Array.isArray(negativeTurn.requests) && negativeTurn.requests.length >= 2);
    assert.ok(Array.isArray(negativeTurn.events));
    assert.ok(negativeTurn.probeTool, 'probe tool must be bound for the negative-control turn');
    assert.ok(isNonEmptyString(negativeAgentId));
    assert.ok(negativeSeed);
    assert.equal(negativeSeed.routed, true);
    assert.equal(negativeSeed.status, 'pending-review');
    assert.equal(negativeSeed.rootConfidenceScore, 0.3);
    assert.ok(negativeInitial);
    assert.equal(negativeInitial.status, 'pending-review');
    assert.equal(negativeInitial.feedback, null);
    assert.ok(negativeAfter, 'pending routing record must remain observable after non-matching payload event');
    assert.equal(negativeAfter.status, 'pending-review', 'matching event type without routingId/action/feedback must not change status');
    assert.equal(negativeAfter.rootConfidenceScore, 0.3);
    assert.deepEqual(negativeAfter.checklist, negativeChecklist);
    assert.equal(negativeAfter.feedback, null, 'matching event type without payload fields must not attach feedback');
    assert.equal(service.listRoutes({ sessionId: negativeAgentId }).length, 1);
    const negativeProbeCall = negativeTurn.events.find((event) => event && event.type === 'tool/call' && event.data?.name === negativeTurn.probeTool);
    assert.ok(negativeProbeCall, 'negative-control probe tool call must be observed');

    service.configure(eventConfig);
    const controlChecklist = {
      id: `control-check-${suffix}`,
      rootConfidenceScore: 0.2,
      synthetic: true
    };
    const enabledRoute = service.submitChecklist({ sessionId: controlEnabledSessionId, checklist: controlChecklist });
    assert.equal(enabledRoute.routed, true);
    assert.equal(enabledRoute.reason, 'routed-to-service-layer');
    assert.equal(enabledRoute.status, 'pending-review');
    assert.equal(enabledRoute.rootConfidenceScore, 0.2);
    assert.equal(service.listRoutes({ sessionId: controlEnabledSessionId }).length, 1);

    service.configure({ ...eventConfig, enabled: false });
    const disabledRoute = service.submitChecklist({ sessionId: controlDisabledSessionId, checklist: controlChecklist });
    assert.equal(disabledRoute.routed, false);
    assert.equal(disabledRoute.reason, 'control-disabled');
    assert.equal(disabledRoute.rootConfidenceScore, 0.2);
    assert.equal(service.listRoutes({ sessionId: controlDisabledSessionId }).length, 0);

    service.configure(eventConfig);
    const highChecklist = {
      id: `control-high-${suffix}`,
      rootConfidenceScore: 0.9,
      synthetic: true
    };
    const highRoute = service.submitChecklist({ sessionId: controlDisabledSessionId, checklist: highChecklist });
    assert.equal(highRoute.routed, false);
    assert.equal(highRoute.reason, 'not-low-confidence');
    assert.equal(highRoute.rootConfidenceScore, 0.9);
    assert.equal(service.listRoutes({ sessionId: controlDisabledSessionId }).length, 0);
  } finally {
    service.configure(previousConfig);
    for (const sessionId of cleanupSessionIds) {
      if (isNonEmptyString(sessionId)) {
        service.clearSession({ sessionId });
      }
    }
    service.clearSession({ sessionId: controlEnabledSessionId });
    service.clearSession({ sessionId: controlDisabledSessionId });
  }
}
