// LOCKED: false
import strictAssert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateLowConfidence,
  validateConfidenceRule,
  validateConfiguration,
  processChecklist,
  processFeedback
} from './index.mjs';

test('positive', () => {
  const config = { enabled: true, lowConfidenceRule: { operator: '<=', threshold: 0.4 } };
  const checklist = { id: 'checklist-positive', rootConfidenceScore: 0.32, note: 'abstract-synthetic' };
  const routed = processChecklist({ routes: [] }, {
    sessionId: 'session-positive',
    routingId: 'route-positive',
    checklist,
    config
  });
  strictAssert.equal(routed.result.routed, true, 'low-confidence checklist must be routed');
  strictAssert.equal(routed.result.status, 'pending-review');
  strictAssert.equal(routed.result.rootConfidenceScore, 0.32);
  strictAssert.equal(routed.state.routes.length, 1);
  strictAssert.equal(routed.state.routes[0].status, 'pending-review');
  strictAssert.equal(routed.state.routes[0].rootConfidenceScore, 0.32);
  strictAssert.deepEqual(routed.state.routes[0].checklist, checklist);
  const adjusted = processFeedback(routed.state, {
    sessionId: 'session-positive',
    routingId: 'route-positive',
    action: 'adjust',
    feedback: { note: 'synthetic adjustment' }
  });
  strictAssert.equal(adjusted.result.accepted, true);
  strictAssert.equal(adjusted.result.status, 'adjusted');
  const record = adjusted.state.routes[0];
  strictAssert.equal(record.status, 'adjusted');
  strictAssert.equal(record.rootConfidenceScore, 0.32);
  strictAssert.deepEqual(record.checklist, checklist);
  strictAssert.deepEqual(record.feedback, { action: 'adjust', detail: { note: 'synthetic adjustment' } });
});

test('negative', () => {
  const lowChecklist = { id: 'checklist-negative', rootConfidenceScore: 0.1 };
  const disabled = processChecklist({ routes: [] }, {
    sessionId: 'session-negative',
    routingId: 'route-negative',
    checklist: lowChecklist,
    config: { enabled: false, lowConfidenceRule: { operator: '<=', threshold: 0.4 } }
  });
  strictAssert.equal(disabled.result.routed, false);
  strictAssert.equal(disabled.result.reason, 'control-disabled');
  strictAssert.equal(disabled.state.routes.length, 0);
  const high = processChecklist({ routes: [] }, {
    sessionId: 'session-high',
    routingId: 'route-high',
    checklist: { id: 'checklist-high', rootConfidenceScore: 0.8 },
    config: { enabled: true, lowConfidenceRule: { operator: '<=', threshold: 0.4 } }
  });
  strictAssert.equal(high.result.routed, false);
  strictAssert.equal(high.result.reason, 'not-low-confidence');
  strictAssert.equal(high.state.routes.length, 0);
  const rejectedFeedback = processFeedback(disabled.state, {
    sessionId: 'session-negative',
    routingId: 'route-negative',
    action: 'review',
    feedback: { note: 'must not attach' }
  });
  strictAssert.equal(rejectedFeedback.result.accepted, false);
  strictAssert.equal(rejectedFeedback.result.reason, 'no-routed-checklist');
  strictAssert.equal(rejectedFeedback.state.routes.length, 0);
});

test('threshold-boundaries-and-config-checks', () => {
  const atThreshold = { id: 'checklist-boundary', rootConfidenceScore: 0.4 };
  const inclusive = processChecklist({ routes: [] }, {
    sessionId: 'session-boundary',
    routingId: 'route-inclusive',
    checklist: atThreshold,
    config: { enabled: true, lowConfidenceRule: { operator: '<=', threshold: 0.4 } }
  });
  strictAssert.equal(inclusive.result.routed, true);
  const exclusive = processChecklist({ routes: [] }, {
    sessionId: 'session-boundary',
    routingId: 'route-exclusive',
    checklist: atThreshold,
    config: { enabled: true, lowConfidenceRule: { operator: '<', threshold: 0.4 } }
  });
  strictAssert.equal(exclusive.result.routed, false);
  strictAssert.equal(exclusive.result.reason, 'not-low-confidence');
  const missingRule = processChecklist({ routes: [] }, {
    sessionId: 'session-boundary',
    routingId: 'route-missing-rule',
    checklist: atThreshold,
    config: { enabled: true }
  });
  strictAssert.equal(missingRule.result.routed, false);
  strictAssert.equal(missingRule.result.reason, 'missing-config');
  strictAssert.deepEqual(missingRule.result.missing, ['lowConfidenceRule']);
  const invalidRule = processChecklist({ routes: [] }, {
    sessionId: 'session-boundary',
    routingId: 'route-invalid-rule',
    checklist: atThreshold,
    config: { enabled: true, lowConfidenceRule: { operator: '>', threshold: 0.4 } }
  });
  strictAssert.equal(invalidRule.result.routed, false);
  strictAssert.equal(invalidRule.result.reason, 'invalid-config');
  strictAssert.deepEqual(invalidRule.result.invalid, ['lowConfidenceRule']);
  const disabledWithInvalidRule = processChecklist({ routes: [] }, {
    sessionId: 'session-boundary',
    routingId: 'route-disabled',
    checklist: atThreshold,
    config: { enabled: false, lowConfidenceRule: { operator: '>', threshold: 0.4 } }
  });
  strictAssert.equal(disabledWithInvalidRule.result.routed, false);
  strictAssert.equal(disabledWithInvalidRule.result.reason, 'control-disabled');
  strictAssert.equal(validateConfidenceRule({ operator: '<=', threshold: 0.4 }).ok, true);
  strictAssert.equal(validateConfidenceRule({ operator: '<=', threshold: NaN }).ok, false);
  const configCheck = validateConfiguration({});
  strictAssert.equal(configCheck.ok, false);
  strictAssert.deepEqual(configCheck.missing, ['enabled', 'lowConfidenceRule']);
  strictAssert.equal(evaluateLowConfidence(0.4, { operator: '<=', threshold: 0.4 }).low, true);
  strictAssert.equal(evaluateLowConfidence(0.4, { operator: '<', threshold: 0.4 }).low, false);
});

test('session-isolation-and-feedback-connection', () => {
  const config = { enabled: true, lowConfidenceRule: { operator: '<=', threshold: 0.5 } };
  const first = processChecklist({ routes: [] }, {
    sessionId: 'session-one',
    routingId: 'shared-route',
    checklist: { id: 'checklist-one', rootConfidenceScore: 0.2 },
    config
  });
  const second = processChecklist(first.state, {
    sessionId: 'session-two',
    routingId: 'shared-route',
    checklist: { id: 'checklist-two', rootConfidenceScore: 0.3 },
    config
  });
  strictAssert.equal(second.state.routes.length, 2);
  const conflict = processChecklist(first.state, {
    sessionId: 'session-one',
    routingId: 'shared-route',
    checklist: { id: 'checklist-conflict', rootConfidenceScore: 0.2 },
    config
  });
  strictAssert.equal(conflict.result.routed, false);
  strictAssert.equal(conflict.result.reason, 'routing-id-conflict');
  strictAssert.equal(conflict.state.routes.length, 1);
  const feedback = processFeedback(second.state, {
    sessionId: 'session-one',
    routingId: 'shared-route',
    action: 'review',
    feedback: { note: 'one reviewed' }
  });
  strictAssert.equal(feedback.result.accepted, true);
  strictAssert.equal(feedback.state.routes[0].status, 'reviewed');
  strictAssert.equal(feedback.state.routes[1].status, 'pending-review');
  const duplicate = processFeedback(feedback.state, {
    sessionId: 'session-one',
    routingId: 'shared-route',
    action: 'adjust',
    feedback: { note: 'duplicate feedback' }
  });
  strictAssert.equal(duplicate.result.accepted, false);
  strictAssert.equal(duplicate.result.reason, 'feedback-conflict');
});

test('invalid-input-checks', () => {
  const validConfig = { enabled: true, lowConfidenceRule: { operator: '<=', threshold: 0.4 } };
  const invalidScore = processChecklist({ routes: [] }, {
    sessionId: 'session-invalid',
    routingId: 'route-invalid-score',
    checklist: { id: 'bad-score', rootConfidenceScore: 'low' },
    config: validConfig
  });
  strictAssert.equal(invalidScore.result.routed, false);
  strictAssert.equal(invalidScore.result.reason, 'invalid-root-confidence-score');
  strictAssert.equal(invalidScore.state.routes.length, 0);
  const notObject = processChecklist({ routes: [] }, {
    sessionId: 'session-invalid',
    routingId: 'route-not-object',
    checklist: null,
    config: validConfig
  });
  strictAssert.equal(notObject.result.routed, false);
  strictAssert.equal(notObject.result.reason, 'invalid-checklist');
  const invalidSession = processChecklist({ routes: [] }, {
    sessionId: '',
    routingId: 'route-invalid-session',
    checklist: { id: 'checklist-invalid-session', rootConfidenceScore: 0.2 },
    config: validConfig
  });
  strictAssert.equal(invalidSession.result.routed, false);
  strictAssert.equal(invalidSession.result.reason, 'invalid-session-id');
  const invalidRouting = processChecklist({ routes: [] }, {
    sessionId: 'session-invalid',
    routingId: '',
    checklist: { id: 'checklist-invalid-routing', rootConfidenceScore: 0.2 },
    config: validConfig
  });
  strictAssert.equal(invalidRouting.result.routed, false);
  strictAssert.equal(invalidRouting.result.reason, 'invalid-routing-id');
  const badAction = processFeedback({ routes: [] }, {
    sessionId: 'session-invalid',
    routingId: 'route-invalid-action',
    action: 'other',
    feedback: null
  });
  strictAssert.equal(badAction.result.accepted, false);
  strictAssert.equal(badAction.result.reason, 'invalid-feedback-action');
  const badScoreEvaluation = evaluateLowConfidence('0.2', { operator: '<=', threshold: 0.4 });
  strictAssert.equal(badScoreEvaluation.ok, false);
  strictAssert.equal(badScoreEvaluation.reason, 'invalid-root-confidence-score');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('lowConfidenceServiceRouting');
  assert.ok(service, 'lowConfidenceServiceRouting service must be available');
  const previous = service.getConfig();
  const sessionId = `runtime-check-${globalThis.crypto.randomUUID()}`;
  try {
    const rule = { operator: '<=', threshold: 0.4 };
    service.configure({ ...service.getConfig(), enabled: true, lowConfidenceRule: rule });
    const lowChecklist = {
      id: `low-${sessionId}`,
      rootConfidenceScore: 0.2,
      note: 'synthetic-abstract-input'
    };
    const routed = service.submitChecklist({ sessionId, checklist: lowChecklist });
    assert.equal(routed.routed, true, 'low-confidence checklist must be routed');
    assert.equal(routed.status, 'pending-review', 'routed checklist must wait for service-layer review');
    const pending = service.getRouting({ sessionId, routingId: routed.routingId });
    assert.ok(pending, 'routing record must be observable');
    assert.equal(pending.status, 'pending-review');
    assert.equal(pending.rootConfidenceScore, 0.2);
    assert.deepEqual(pending.checklist, lowChecklist);
    const feedback = { note: `synthetic-review-${sessionId}` };
    const feedbackResult = service.submitFeedback({
      sessionId,
      routingId: routed.routingId,
      action: 'review',
      feedback
    });
    assert.equal(feedbackResult.accepted, true);
    assert.equal(feedbackResult.status, 'reviewed');
    const reviewed = service.getRouting({ sessionId, routingId: routed.routingId });
    assert.ok(reviewed);
    assert.equal(reviewed.status, 'reviewed');
    assert.equal(reviewed.rootConfidenceScore, 0.2);
    assert.deepEqual(reviewed.checklist, lowChecklist);
    assert.deepEqual(reviewed.feedback, { action: 'review', detail: feedback });
    service.configure({ ...service.getConfig(), enabled: false, lowConfidenceRule: rule });
    const disabledResult = service.submitChecklist({
      sessionId,
      checklist: { id: `disabled-${sessionId}`, rootConfidenceScore: 0.1 }
    });
    assert.equal(disabledResult.routed, false);
    assert.equal(disabledResult.reason, 'control-disabled');
    assert.equal(service.listRoutes({ sessionId }).length, 1, 'disabled control must not add a route');
    service.configure({ ...service.getConfig(), enabled: true, lowConfidenceRule: rule });
    const highResult = service.submitChecklist({
      sessionId,
      checklist: { id: `high-${sessionId}`, rootConfidenceScore: 0.9 }
    });
    assert.equal(highResult.routed, false);
    assert.equal(highResult.reason, 'not-low-confidence');
    assert.equal(service.listRoutes({ sessionId }).length, 1, 'high-confidence checklist must not add a route');
    const noRouteFeedback = service.submitFeedback({
      sessionId,
      routingId: `missing-${sessionId}`,
      action: 'adjust',
      feedback: { note: 'must not attach' }
    });
    assert.equal(noRouteFeedback.accepted, false);
    assert.equal(noRouteFeedback.reason, 'no-routed-checklist');
  } finally {
    service.configure(previous);
    service.clearSession({ sessionId });
  }
}
