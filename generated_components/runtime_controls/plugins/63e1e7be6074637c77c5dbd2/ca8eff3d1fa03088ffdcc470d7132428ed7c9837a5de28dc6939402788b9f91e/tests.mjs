// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideFailureDisposition,
  extractSessionEventTrigger,
  isFailureStopOrReplanTrigger,
  TOOL_NAME,
  SERVICE_NAME,
  SESSION_EVENT_TYPE
} from './index.mjs';

test('positive', () => {
  const state = { workflowId: 'wf-positive', currentStepId: 'step-1', status: 'running' };
  const result = decideFailureDisposition({
    event: { kind: 'tool-failure', stepId: 'step-1', toolName: 'fake_tool', message: 'synthetic boom' },
    workflowState: state,
    alternativeStepAvailable: false
  });
  assert.equal(result.triggered, true);
  assert.equal(result.disposition, 'stop');
  assert.equal(result.trigger, 'tool-failure');
  assert.equal(result.continueOriginalStep, false);
  assert.equal(result.originalStepBlocked, true);
  assert.equal(result.revysedPlan, null);
  assert.ok(result.stopDiagnostic);
  assert.equal(result.stopDiagnostic.kind, 'stop-diagnostic');
  assert.equal(result.stopDiagnostic.code, 'tool-failure');
  assert.ok(result.stopDiagnostic.message.includes('fake_tool'));
  assert.ok(result.stopDiagnostic.message.includes('synthetic boom'));
  assert.equal(result.workflowState.status, 'stopped');
  assert.equal(result.workflowState.originalStepBlocked, true);
  assert.equal(state.status, 'running');
});

test('negative', () => {
  const state = { workflowId: 'wf-negative', currentStepId: 'step-1', status: 'running' };
  const result = decideFailureDisposition({
    event: { kind: 'tool-success', message: 'ordinary result' },
    workflowState: state,
    alternativeStepAvailable: false
  });
  assert.equal(result.triggered, false);
  assert.equal(result.disposition, 'no-action');
  assert.equal(result.continueOriginalStep, null);
  assert.equal(result.originalStepBlocked, false);
  assert.equal(result.stopDiagnostic, null);
  assert.equal(result.revysedPlan, null);
  assert.deepEqual(result.workflowState, state);
});

test('condition violation with an alternative triggers plan revision', () => {
  const state = { workflowId: 'wf-replan', currentStepId: 'step-2', status: 'running' };
  const result = decideFailureDisposition({
    event: { kind: 'execution-condition-violation', message: 'precondition unmet' },
    workflowState: state,
    alternativeStepAvailable: true
  });
  assert.equal(result.triggered, true);
  assert.equal(result.disposition, 'revise-plan');
  assert.equal(result.trigger, 'execution-condition-violation');
  assert.equal(result.continueOriginalStep, false);
  assert.equal(result.stopDiagnostic, null);
  assert.ok(result.revysedPlan);
  assert.equal(result.revysedPlan.kind, 'revised-plan');
  assert.equal(result.revysedPlan.status, 'replan-requested');
  assert.equal(result.revysedPlan.fromStepId, 'step-2');
  assert.equal(result.workflowState.status, 'replan-requested');
  assert.equal(result.workflowState.originalStepBlocked, true);
  assert.equal(state.status, 'running');
});

test('condition violation without an alternative stops and reports a diagnostic', () => {
  const result = decideFailureDisposition({
    event: { kind: 'execution-condition-violation', message: 'precondition unmet' },
    workflowState: { workflowId: 'wf-violation', currentStepId: 'step-3', status: 'running' },
    alternativeStepAvailable: false
  });
  assert.equal(result.triggered, true);
  assert.equal(result.disposition, 'stop');
  assert.equal(result.stopDiagnostic.code, 'execution-condition-violation');
  assert.ok(result.stopDiagnostic.message.includes('precondition unmet'));
  assert.equal(result.workflowState.status, 'stopped');
});

test('malformed inputs are rejected instead of guessed', () => {
  assert.throws(() => decideFailureDisposition(null), TypeError);
  assert.throws(() => decideFailureDisposition({ event: { kind: 'tool-failure' }, workflowState: {}, alternativeStepAvailable: 'yes' }), TypeError);
  assert.throws(() => decideFailureDisposition({ event: {}, workflowState: {}, alternativeStepAvailable: false }), TypeError);
  assert.throws(() => decideFailureDisposition({ event: { kind: 'tool-failure' }, workflowState: null, alternativeStepAvailable: false }), TypeError);
});

test('synthetic session events are extracted and ordinary events are not triggers', () => {
  assert.equal(extractSessionEventTrigger({ type: 'turn/end', payload: {} }), null);
  const input = extractSessionEventTrigger({
    type: SESSION_EVENT_TYPE,
    payload: {
      event: { kind: 'tool-failure', stepId: 'step-1', message: 'x' },
      workflowState: { workflowId: 'wf-event', currentStepId: 'step-1', status: 'running' },
      alternativeStepAvailable: true
    }
  });
  assert.ok(input);
  assert.equal(input.event.kind, 'tool-failure');
  assert.equal(input.workflowState.workflowId, 'wf-event');
  assert.equal(input.alternativeStepAvailable, true);
  assert.equal(isFailureStopOrReplanTrigger(input.event), true);
  assert.equal(isFailureStopOrReplanTrigger({ kind: 'tool-success' }), false);
});

export async function runtimeCheck(ctx, assert) {
  const reflected = ctx.reflect.get(SERVICE_NAME);
  const service = reflected ?? ctx[SERVICE_NAME];
  assert.ok(service && typeof service.submit === 'function', 'failureStopOrReplanService is not registered');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() did not return an array');
  assert.ok(definitions.some((def) => def && def.name === TOOL_NAME), 'failureStopOrReplan tool is not registered');
  const createdSessionIds = [];
  try {
    const unique = globalThis.crypto.randomUUID();
    const stopSessionId = `fr-stop-${unique}`;
    createdSessionIds.push(stopSessionId);
    const stopState = { workflowId: `wf-stop-${unique}`, currentStepId: 'step-stop', status: 'running' };
    const stopResult = service.submit(stopSessionId, {
      event: { kind: 'tool-failure', stepId: 'step-stop', toolName: 'synthetic_runtime_tool', message: 'synthetic runtime failure' },
      workflowState: stopState,
      alternativeStepAvailable: false
    });
    assert.equal(stopResult.triggered, true);
    assert.equal(stopResult.disposition, 'stop');
    assert.equal(stopResult.continueOriginalStep, false);
    assert.equal(stopResult.originalStepBlocked, true);
    assert.ok(stopResult.stopDiagnostic);
    assert.equal(stopResult.stopDiagnostic.code, 'tool-failure');
    assert.ok(stopResult.stopDiagnostic.message.includes('synthetic runtime failure'));
    assert.equal(stopResult.revysedPlan, null);
    assert.equal(stopResult.workflowState.status, 'stopped');
    assert.equal(stopState.status, 'running');
    const storedStop = service.getLast(stopSessionId);
    assert.ok(storedStop);
    assert.equal(storedStop.disposition, 'stop');
    assert.equal(service.getWorkflowState(stopSessionId).status, 'stopped');

    const replanSessionId = `fr-replan-${unique}`;
    createdSessionIds.push(replanSessionId);
    const replanResult = service.submit(replanSessionId, {
      event: { kind: 'execution-condition-violation', stepId: 'step-replan', message: 'synthetic condition violation' },
      workflowState: { workflowId: `wf-replan-${unique}`, currentStepId: 'step-replan', status: 'running' },
      alternativeStepAvailable: true
    });
    assert.equal(replanResult.triggered, true);
    assert.equal(replanResult.disposition, 'revise-plan');
    assert.equal(replanResult.continueOriginalStep, false);
    assert.equal(replanResult.stopDiagnostic, null);
    assert.ok(replanResult.revysedPlan);
    assert.equal(replanResult.revysedPlan.kind, 'revised-plan');
    assert.equal(replanResult.workflowState.status, 'replan-requested');
    assert.equal(service.getLast(replanSessionId).disposition, 'revise-plan');

    const normalSessionId = `fr-normal-${unique}`;
    createdSessionIds.push(normalSessionId);
    const normalState = { workflowId: `wf-normal-${unique}`, currentStepId: 'step-normal', status: 'running' };
    const normalResult = service.submit(normalSessionId, {
      event: { kind: 'tool-success', message: 'ordinary result' },
      workflowState: normalState,
      alternativeStepAvailable: false
    });
    assert.equal(normalResult.triggered, false);
    assert.equal(normalResult.disposition, 'no-action');
    assert.equal(normalResult.stopDiagnostic, null);
    assert.equal(normalResult.revysedPlan, null);
    assert.equal(service.getLast(normalSessionId), null);
    assert.deepEqual(normalState, { workflowId: `wf-normal-${unique}`, currentStepId: 'step-normal', status: 'running' });

    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({
          event: { kind: 'tool-success', message: 'ordinary tool result' },
          workflowState: { workflowId: `wf-tool-${unique}`, currentStepId: 'step-tool', status: 'running' },
          alternativeStepAvailable: false
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool call result not found');
    const toolResult = hit.result;
    assert.equal(toolResult.isError, false, toolResult.error?.message);
    assert.equal(toolResult.value.triggered, false);
    assert.equal(toolResult.value.disposition, 'no-action');
    assert.equal(toolResult.value.stopDiagnostic, null);
    assert.equal(toolResult.value.revysedPlan, null);
  } finally {
    for (const sessionId of createdSessionIds) {
      try { service.clear(sessionId); } catch {}
    }
  }
}
