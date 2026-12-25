// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  applySessionEvent,
  routeStudentOutputPure,
  shieldDecisionForOutput,
  finalEvaluationDecision,
  normalizePhase,
  isPatientSource
} from './index.mjs';

test('positive', () => {
  let state = createSessionState();
  state = applySessionEvent(state, { kind: 'set-phase', phase: 'examination' });
  state = applySessionEvent(state, {
    kind: 'set-agents',
    agents: ['patient', 'socratic-tutor-scaffolding', 'turn-level-evaluator-monitor', 'final-osce-evaluator']
  });
  const patientPayload = { text: 'synthetic patient answer', turn: 2 };
  const patientRoute = routeStudentOutputPure(state, { sourceRole: 'patient', payload: patientPayload });
  assert.equal(patientRoute.result.delivered, true);
  assert.equal(patientRoute.result.path, 'patient');
  assert.deepEqual(patientRoute.result.output, patientPayload);

  const tutorRoute = routeStudentOutputPure(state, {
    sourceRole: 'socratic-tutor-scaffolding',
    payload: { text: 'synthetic reflective prompt' }
  });
  assert.equal(tutorRoute.result.delivered, false);
  assert.equal(tutorRoute.result.blocked, true);
  assert.equal('output' in tutorRoute.result, false);

  const monitorRoute = routeStudentOutputPure(state, {
    sourceRole: 'turn-level-evaluator-monitor',
    payload: { score: 1 }
  });
  assert.equal(monitorRoute.result.blocked, true);

  const liveFinalRoute = routeStudentOutputPure(state, {
    sourceRole: 'final-osce-evaluator',
    payload: { score: 90 }
  });
  assert.equal(liveFinalRoute.result.blocked, true);
  assert.equal(shieldDecisionForOutput(state, 'tutor').allowed, false);

  const beforeEnd = finalEvaluationDecision(state);
  assert.equal(beforeEnd.recorded, false);
  assert.equal(beforeEnd.reason, 'examination-not-ended');

  state = applySessionEvent(state, { kind: 'exam-end' });
  const afterEnd = finalEvaluationDecision(state);
  assert.equal(afterEnd.recorded, true);
  assert.equal(afterEnd.background, true);
  assert.equal(afterEnd.visibleToStudent, false);
});

test('negative', () => {
  let state = createSessionState();
  state = applySessionEvent(state, { kind: 'set-phase', phase: 'learning' });
  const tutorPayload = { text: 'synthetic learning prompt' };
  const tutorRoute = routeStudentOutputPure(state, {
    sourceRole: 'socratic-tutor-scaffolding',
    payload: tutorPayload
  });
  assert.equal(tutorRoute.result.delivered, true);
  assert.equal(tutorRoute.result.path, 'existing');
  assert.deepEqual(tutorRoute.result.output, tutorPayload);

  const evaluatorRoute = routeStudentOutputPure(state, {
    sourceRole: 'turn-level-evaluator-monitor',
    payload: { score: 2 }
  });
  assert.equal(evaluatorRoute.result.delivered, true);

  const learningFinal = finalEvaluationDecision(state);
  assert.equal(learningFinal.recorded, false);
  assert.equal(learningFinal.passthrough, true);

  const examState = applySessionEvent(createSessionState(), { kind: 'set-phase', phase: 'examination' });
  const disabledGateRoute = routeStudentOutputPure(examState, {
    sourceRole: 'socratic-tutor-scaffolding',
    payload: tutorPayload
  }, false);
  assert.equal(disabledGateRoute.result.delivered, true);
  assert.equal(disabledGateRoute.result.path, 'existing');
});

test('state transitions reset examination end', () => {
  let state = createSessionState();
  state = applySessionEvent(state, { kind: 'set-agents', agents: ['patient', 'socratic-tutor-scaffolding'] });
  assert.deepEqual(state.agents, ['patient', 'socratic-tutor-scaffolding']);
  state = applySessionEvent(state, { kind: 'set-phase', phase: 'examination' });
  assert.equal(state.phase, 'examination');
  assert.equal(state.examEnded, false);
  state = applySessionEvent(state, { kind: 'exam-end' });
  assert.equal(state.examEnded, true);
  state = applySessionEvent(state, { kind: 'set-phase', phase: 'learning' });
  assert.equal(state.phase, 'learning');
  assert.equal(state.examEnded, false);
  const learningEnd = applySessionEvent(state, { kind: 'exam-end' });
  assert.equal(learningEnd.examEnded, false);
});

test('role and phase classification boundaries', () => {
  assert.equal(normalizePhase('learning'), 'learning');
  assert.equal(normalizePhase('examination'), 'examination');
  assert.equal(normalizePhase('other'), null);
  assert.equal(isPatientSource('patient'), true);
  assert.equal(isPatientSource('ai-sp-dialogue'), true);
  assert.equal(isPatientSource('ai-standardized-patient-dialogue'), true);
  assert.equal(isPatientSource('socratic-tutor-scaffolding'), false);
  assert.equal(isPatientSource('turn-level-evaluator-monitor'), false);
  assert.equal(isPatientSource(undefined), false);
});

test('invalid inputs throw', () => {
  assert.throws(() => applySessionEvent(createSessionState(), { kind: 'set-phase', phase: 'other' }), /phase/);
  assert.throws(() => applySessionEvent(createSessionState(), { kind: 'set-agents', agents: 'patient' }), /agents/);
  const examState = applySessionEvent(createSessionState(), { kind: 'set-phase', phase: 'examination' });
  assert.throws(() => routeStudentOutputPure(examState, { payload: {} }), /sourceRole/);
});

export async function runtimeCheck(ctx, assert) {
  const controlToolName = 'examPhaseFeedbackShieldControl';
  const routeToolName = 'examPhaseFeedbackShieldRouteOutput';
  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('examPhaseFeedbackShield') : null;
  assert.ok(service && typeof service.getSessionState === 'function', 'examPhaseFeedbackShield service is not provided');
  const sessionId = 'examPhaseFeedbackShield-' + globalThis.crypto.randomUUID();

  const callTool = async (toolName, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch && Array.isArray(batch.results)
      ? batch.results.find((result) => result.callId === callId)
      : null;
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  try {
    const phaseSet = await callTool(controlToolName, { action: 'set-phase', sessionId, phase: 'examination' });
    assert.equal(phaseSet.isError, false, phaseSet.error?.message);
    assert.equal(phaseSet.value.state.phase, 'examination');

    const agentSet = await callTool(controlToolName, {
      action: 'set-agents',
      sessionId,
      agents: ['patient', 'socratic-tutor-scaffolding', 'turn-level-evaluator-monitor', 'final-osce-evaluator']
    });
    assert.equal(agentSet.isError, false, agentSet.error?.message);
    assert.equal(JSON.stringify(agentSet.value.state.studentVisibleRoles), JSON.stringify(['patient']));

    const beforeState = (await callTool(controlToolName, { action: 'get-state', sessionId })).value.state;
    assert.equal(beforeState.phase, 'examination');

    const patientPayload = { text: 'synthetic patient reply', turn: 1 };
    const patientItem = await callTool(routeToolName, {
      sessionId,
      sourceRole: 'patient',
      payload: patientPayload
    });
    assert.equal(patientItem.isError, false, patientItem.error?.message);
    assert.equal(patientItem.value.delivered, true);
    assert.equal(patientItem.value.path, 'patient');
    assert.equal(JSON.stringify(patientItem.value.output), JSON.stringify(patientPayload));

    const afterPatient = (await callTool(controlToolName, { action: 'get-state', sessionId })).value.state;
    assert.equal(afterPatient.routedCount, beforeState.routedCount + 1);
    assert.equal(afterPatient.blockedCount, beforeState.blockedCount);

    const tutorItem = await callTool(routeToolName, {
      sessionId,
      sourceRole: 'socratic-tutor-scaffolding',
      payload: { text: 'synthetic hint' }
    });
    const tutorValue = tutorItem.value;
    const tutorBlocked = tutorItem.isError === true || (tutorValue && tutorValue.delivered === false);
    assert.ok(tutorBlocked, 'tutor output must be blocked in examination: ' + JSON.stringify(tutorItem));

    const afterBlocked = (await callTool(controlToolName, { action: 'get-state', sessionId })).value.state;
    assert.equal(afterBlocked.routedCount, beforeState.routedCount + 1);
    assert.equal(afterBlocked.blockedCount, beforeState.blockedCount);

    const beforeEndItem = await callTool(controlToolName, {
      action: 'final-evaluation',
      sessionId,
      evaluation: { score: 37, note: 'synthetic' }
    });
    assert.equal(beforeEndItem.isError, false, beforeEndItem.error?.message);
    assert.equal(beforeEndItem.value.recorded, false);
    assert.equal(beforeEndItem.value.reason, 'examination-not-ended');

    const endItem = await callTool(controlToolName, { action: 'exam-end', sessionId });
    assert.equal(endItem.isError, false, endItem.error?.message);
    assert.equal(endItem.value.ended, true);

    const finalItem = await callTool(controlToolName, {
      action: 'final-evaluation',
      sessionId,
      evaluation: { score: 91, note: 'synthetic' }
    });
    assert.equal(finalItem.isError, false, finalItem.error?.message);
    assert.equal(finalItem.value.recorded, true);
    assert.equal(finalItem.value.background, true);
    assert.equal(finalItem.value.visibleToStudent, false);
    assert.ok(finalItem.value.record && finalItem.value.record.visibleToStudent === false, 'background record must not be student-visible');

    const learningSet = await callTool(controlToolName, { action: 'set-phase', sessionId, phase: 'learning' });
    assert.equal(learningSet.isError, false, learningSet.error?.message);
    const learningBefore = (await callTool(controlToolName, { action: 'get-state', sessionId })).value.state;
    const learningTutorItem = await callTool(routeToolName, {
      sessionId,
      sourceRole: 'socratic-tutor-scaffolding',
      payload: { text: 'synthetic learning hint' }
    });
    assert.equal(learningTutorItem.isError, false, learningTutorItem.error?.message);
    assert.equal(learningTutorItem.value.delivered, true);
    assert.equal(learningTutorItem.value.path, 'existing');
    const learningAfter = (await callTool(controlToolName, { action: 'get-state', sessionId })).value.state;
    assert.equal(learningAfter.routedCount, learningBefore.routedCount + 1);
  } finally {
    try {
      await callTool(controlToolName, { action: 'clear-session', sessionId });
    } catch (_error) {
      // best-effort cleanup
    }
  }
}
