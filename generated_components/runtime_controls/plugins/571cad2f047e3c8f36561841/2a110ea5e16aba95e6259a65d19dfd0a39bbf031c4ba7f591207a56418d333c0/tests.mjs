// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVICE_NAME,
  TOOL_NAME,
  PLANNER_RESTART_EVENT,
  ESCALATION_EVENT,
  evaluateValidationFailure,
  applyValidationEvent,
  createValidationControlState,
  buildPlannerFeedbackPrompt
} from './index.mjs';

test('positive', () => {
  const input = { totalScore: 0, round: 1, maxRounds: 2, violations: [{ guideline: 'G4', detail: 'synthetic-margin' }] };
  const decision = evaluateValidationFailure(input, true);
  assert.equal(decision.ok, true);
  assert.equal(decision.action, 'trigger-planner');
  assert.deepEqual(decision.feedbackReport, {
    type: 'validation-feedback-report',
    violations: [{ guideline: 'G4', detail: 'synthetic-margin' }],
    round: 1,
    maxRounds: 2
  });
  const prompt = buildPlannerFeedbackPrompt(decision.feedbackReport);
  assert.ok(prompt.includes('F_fb'));
  assert.ok(prompt.includes('Re-evaluate the task context'));
  const prior = createValidationControlState();
  const applied = applyValidationEvent(prior, input, true);
  assert.equal(applied.result.action, 'trigger-planner');
  assert.equal(applied.result.dispatch, 'turn-end');
  assert.equal(applied.state.halted, false);
  assert.equal(applied.state.manualReviewPending, false);
  assert.deepEqual(applied.state.pendingFeedback, decision.feedbackReport);
  assert.equal(applied.emits.emitPlannerRestart, true);
  assert.equal(applied.emits.emitHumanEscalation, false);
  assert.equal(prior.pendingFeedback, null);
});

test('negative', () => {
  const passInput = { totalScore: 1, round: 1, maxRounds: 2, violations: [] };
  const passDecision = evaluateValidationFailure(passInput, true);
  assert.equal(passDecision.ok, true);
  assert.equal(passDecision.action, 'none');
  assert.equal(passDecision.reason, 'validation-passed');
  const passApplied = applyValidationEvent(createValidationControlState(), passInput, true);
  assert.equal(passApplied.state.pendingFeedback, null);
  assert.equal(passApplied.state.halted, false);
  assert.equal(passApplied.emits.emitPlannerRestart, false);
  assert.equal(passApplied.emits.emitHumanEscalation, false);

  const failInput = { totalScore: 0, round: 0, maxRounds: 2, violations: [{ guideline: 'G4' }] };
  const disabled = evaluateValidationFailure(failInput, false);
  assert.equal(disabled.ok, true);
  assert.equal(disabled.action, 'none');
  assert.equal(disabled.reason, 'control-disabled');
  const disabledApplied = applyValidationEvent(createValidationControlState(), failInput, false);
  assert.equal(disabledApplied.state.pendingFeedback, null);
  assert.equal(disabledApplied.state.halted, false);
  assert.equal(disabledApplied.emits.emitPlannerRestart, false);
  assert.equal(disabledApplied.emits.emitHumanEscalation, false);
});

test('escalation boundary and halt', () => {
  const atLimit = { totalScore: 0, round: 2, maxRounds: 2, violations: [{ guideline: 'G4' }], lastCandidate: { ref: 'synthetic-candidate-1' } };
  const decision = evaluateValidationFailure(atLimit, true);
  assert.equal(decision.ok, true);
  assert.equal(decision.action, 'escalate-human');
  assert.equal(decision.manualReviewPending, true);
  assert.equal(decision.stopReason, 'max-refinement-rounds-reached');
  const applied = applyValidationEvent(createValidationControlState(), atLimit, true);
  assert.equal(applied.state.halted, true);
  assert.equal(applied.state.manualReviewPending, true);
  assert.equal(applied.state.pendingFeedback, null);
  assert.deepEqual(applied.state.lastCandidate, { ref: 'synthetic-candidate-1' });
  assert.equal(applied.emits.emitHumanEscalation, true);
  assert.equal(applied.emits.emitPlannerRestart, false);

  const afterHalt = applyValidationEvent(applied.state, { totalScore: 0, round: 1, maxRounds: 2, violations: [{ guideline: 'G5' }] }, true);
  assert.equal(afterHalt.result.ok, true);
  assert.equal(afterHalt.result.action, 'none');
  assert.equal(afterHalt.result.reason, 'halted-manual-review');
  assert.equal(afterHalt.result.manualReviewPending, true);
  assert.equal(afterHalt.state.halted, true);
  assert.equal(afterHalt.state.pendingFeedback, null);
  assert.equal(afterHalt.emits.emitPlannerRestart, false);

  const zeroLimit = evaluateValidationFailure({ totalScore: 0, round: 0, maxRounds: 0, violations: [] }, true);
  assert.equal(zeroLimit.action, 'escalate-human');
});

test('invalid inputs are stopped', () => {
  const cases = [
    { totalScore: 0, round: 0, maxRounds: 2, violations: [] },
    { totalScore: 0, round: -1, maxRounds: 2, violations: [{ guideline: 'G4' }] },
    { totalScore: 0, round: 0, violations: [{ guideline: 'G4' }] },
    { totalScore: 2, round: 0, maxRounds: 2, violations: [{ guideline: 'G4' }] },
    null
  ];
  for (const input of cases) {
    const decision = evaluateValidationFailure(input, true);
    assert.equal(decision.ok, false);
    assert.equal(decision.action, 'none');
    const applied = applyValidationEvent(createValidationControlState(), input, true);
    assert.equal(applied.state.pendingFeedback, null);
    assert.equal(applied.state.halted, false);
    assert.equal(applied.emits.emitPlannerRestart, false);
    assert.equal(applied.emits.emitHumanEscalation, false);
  }
  const passWithoutRounds = evaluateValidationFailure({ totalScore: 1, violations: [] }, true);
  assert.equal(passWithoutRounds.ok, true);
  assert.equal(passWithoutRounds.action, 'none');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'validationFailureFeedbackControl service is not available');
  assert.equal(typeof service.report, 'function', 'service.report must be a function');
  assert.equal(typeof service.getSessionState, 'function', 'service.getSessionState must be a function');
  assert.equal(typeof service.clearSession, 'function', 'service.clearSession must be a function');

  const restarts = [];
  const escalations = [];
  let offRestart = null;
  let offEscalation = null;
  const positiveSid = 'vffc-probe-positive-' + globalThis.crypto.randomUUID();
  const negativeSid = 'vffc-probe-negative-' + globalThis.crypto.randomUUID();
  const escalationSid = 'vffc-probe-escalation-' + globalThis.crypto.randomUUID();
  try {
    offRestart = ctx.on(PLANNER_RESTART_EVENT, (payload) => restarts.push(payload), { global: true });
    offEscalation = ctx.on(ESCALATION_EVENT, (payload) => escalations.push(payload), { global: true });

    const callId = 'vffc-tool-probe-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ totalScore: 0, round: 0, maxRounds: 2, violations: [{ constraint: 'synthetic-C1' }] })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'reportValidationFailure tool result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, false, 'tool without agent must return a business rejection');
    assert.equal(item.value.action, 'none');
    assert.ok(String(item.value.error).includes('missing agent'), 'tool without agent must report missing session context');

    const positive = service.report({
      sessionId: positiveSid,
      totalScore: 0,
      round: 1,
      maxRounds: 2,
      violations: [{ constraint: 'synthetic-G4', detail: 'synthetic-margin' }]
    });
    assert.equal(positive.ok, true);
    assert.equal(positive.action, 'trigger-planner');
    assert.deepEqual(positive.feedbackReport.violations, [{ constraint: 'synthetic-G4', detail: 'synthetic-margin' }]);
    const positiveState = service.getSessionState(positiveSid);
    assert.ok(positiveState, 'positive session state must exist');
    assert.equal(positiveState.halted, false);
    assert.equal(positiveState.manualReviewPending, false);
    assert.deepEqual(positiveState.pendingFeedback, positive.feedbackReport);
    assert.equal(restarts.filter((e) => e?.sessionId === positiveSid).length, 1, 'F_fb restart event must be emitted once');
    const restarted = restarts.find((e) => e?.sessionId === positiveSid);
    assert.deepEqual(restarted.feedbackReport, positive.feedbackReport);

    const negative = service.report({ sessionId: negativeSid, totalScore: 1, round: 1, maxRounds: 2, violations: [] });
    assert.equal(negative.ok, true);
    assert.equal(negative.action, 'none');
    assert.equal(negative.reason, 'validation-passed');
    assert.equal(service.getSessionState(negativeSid), null, 'passing score must not create control state');
    assert.equal(restarts.filter((e) => e?.sessionId === negativeSid).length, 0);
    assert.equal(escalations.filter((e) => e?.sessionId === negativeSid).length, 0);

    const escalated = service.report({
      sessionId: escalationSid,
      totalScore: 0,
      round: 2,
      maxRounds: 2,
      violations: [{ constraint: 'synthetic-G4' }],
      lastCandidate: { ref: 'synthetic-candidate-1' }
    });
    assert.equal(escalated.ok, true);
    assert.equal(escalated.action, 'escalate-human');
    assert.equal(escalated.manualReviewPending, true);
    assert.equal(escalated.stopReason, 'max-refinement-rounds-reached');
    const escalationState = service.getSessionState(escalationSid);
    assert.ok(escalationState);
    assert.equal(escalationState.halted, true);
    assert.equal(escalationState.manualReviewPending, true);
    assert.equal(escalationState.pendingFeedback, null);
    assert.deepEqual(escalationState.lastCandidate, { ref: 'synthetic-candidate-1' });
    assert.equal(escalations.filter((e) => e?.sessionId === escalationSid).length, 1, 'human escalation event must be emitted once');
    assert.equal(restarts.filter((e) => e?.sessionId === escalationSid).length, 0);

    const afterHalt = service.report({ sessionId: escalationSid, totalScore: 0, round: 1, maxRounds: 2, violations: [{ constraint: 'synthetic-C2' }] });
    assert.equal(afterHalt.ok, true);
    assert.equal(afterHalt.action, 'none');
    assert.equal(afterHalt.reason, 'halted-manual-review');
    assert.equal(afterHalt.manualReviewPending, true);
    assert.equal(restarts.filter((e) => e?.sessionId === escalationSid).length, 0, 'halted session must not restart');
    assert.equal(service.getSessionState(escalationSid).pendingFeedback, null);

    const missingSession = service.report({ totalScore: 0, round: 0, maxRounds: 2, violations: [{ constraint: 'synthetic-C3' }] });
    assert.equal(missingSession.ok, false);
    assert.equal(missingSession.action, 'none');
    assert.ok(String(missingSession.error).includes('missing session'));
  } finally {
    if (typeof offRestart === 'function') offRestart();
    if (typeof offEscalation === 'function') offEscalation();
    try { service.clearSession(positiveSid); } catch {}
    try { service.clearSession(negativeSid); } catch {}
    try { service.clearSession(escalationSid); } catch {}
  }
}
