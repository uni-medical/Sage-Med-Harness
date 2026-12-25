// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateTreatmentCompletion,
  buildSubagentPrompt,
  applyActingOrder,
  extractLatestAssistantText
} from './index.mjs';

const manual = 'FIXED OPERATING MANUAL M0 FOR SYNTHETIC TEST. NO CLINICAL CONTENT.';
const basePatient = {
  patientId: 'synthetic-patient-alpha',
  workingDiagnosis: 'synthetic working diagnosis formed',
  currentChecks: [],
  currentMedications: [],
  currentProcedures: []
};

test('positive', () => {
  const ready = evaluateTreatmentCompletion({
    patient: basePatient,
    manualPrompt: manual,
    enabled: true,
    variant: 'acting'
  });
  assert.equal(ready.shouldRun, true);
  assert.equal(ready.variant, 'acting');
  assert.equal(ready.reason, 'ready');
  const instruction = buildSubagentPrompt({
    patient: basePatient,
    manualPrompt: manual,
    variant: ready.variant
  });
  assert.ok(typeof instruction === 'string');
  assert.ok(instruction.includes(manual));
  assert.ok(instruction.includes(basePatient.patientId));
  assert.ok(instruction.includes('medSubagentPlaceOrder'));
  const existing = [];
  const result = applyActingOrder({
    patient: basePatient,
    child: {
      variant: 'acting',
      active: true,
      patientId: basePatient.patientId,
      sessionId: 'synthetic-child-session-1'
    },
    order: { kind: 'test', item: 'synthetic missing test alpha' },
    existingOrders: existing,
    enabled: true
  });
  assert.equal(result.allowed, true);
  assert.equal(result.duplicate, false);
  assert.equal(result.reason, 'ordered');
  assert.equal(result.orders.length, 1);
  assert.equal(result.orders[0].kind, 'test');
  assert.equal(result.orders[0].item, 'synthetic missing test alpha');
  assert.equal(result.orders[0].patientId, basePatient.patientId);
  assert.equal(existing.length, 0);
});

test('negative', () => {
  const blocked = evaluateTreatmentCompletion({
    patient: basePatient,
    manualPrompt: manual,
    enabled: false,
    variant: 'acting'
  });
  assert.equal(blocked.shouldRun, false);
  assert.equal(blocked.reason, 'subagent_disabled');
  const result = applyActingOrder({
    patient: basePatient,
    child: {
      variant: 'acting',
      active: true,
      patientId: basePatient.patientId,
      sessionId: 'synthetic-child-session-1'
    },
    order: { kind: 'test', item: 'synthetic missing test alpha' },
    existingOrders: [],
    enabled: false
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'subagent_disabled');
  assert.equal(result.orders.length, 0);
});

test('boundary-no-working-diagnosis', () => {
  const patientWithoutDiagnosis = {
    ...basePatient,
    workingDiagnosis: null
  };
  const decision = evaluateTreatmentCompletion({
    patient: patientWithoutDiagnosis,
    manualPrompt: manual,
    enabled: true,
    variant: 'acting'
  });
  assert.equal(decision.shouldRun, false);
  assert.equal(decision.reason, 'no_working_diagnosis');
});

test('advisory-returns-text-without-order-tool-access', () => {
  const decision = evaluateTreatmentCompletion({
    patient: basePatient,
    manualPrompt: manual,
    enabled: true,
    variant: 'advisory'
  });
  assert.equal(decision.shouldRun, true);
  assert.equal(decision.variant, 'advisory');
  const instruction = buildSubagentPrompt({
    patient: basePatient,
    manualPrompt: manual,
    variant: decision.variant
  });
  assert.ok(instruction.includes('Do not call any tools.'));
  const result = applyActingOrder({
    patient: basePatient,
    child: {
      variant: 'advisory',
      active: true,
      patientId: basePatient.patientId,
      sessionId: 'synthetic-child-session-2'
    },
    order: { kind: 'test', item: 'synthetic missing test beta' },
    existingOrders: [],
    enabled: true
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'advisory_subagent_has_no_tool_access');
  assert.equal(result.orders.length, 0);
});

test('missing-fixed-manual-blocks-dispatch', () => {
  const decision = evaluateTreatmentCompletion({
    patient: basePatient,
    manualPrompt: '',
    enabled: true,
    variant: 'acting'
  });
  assert.equal(decision.shouldRun, false);
  assert.equal(decision.reason, 'missing_fixed_manual_M0');
});

test('order-kind-and-patient-scope-are-enforced', () => {
  const wrongKind = applyActingOrder({
    patient: basePatient,
    child: { variant: 'acting', active: true, patientId: basePatient.patientId },
    order: { kind: 'disposition', item: 'synthetic out of scope item' },
    existingOrders: [],
    enabled: true
  });
  assert.equal(wrongKind.allowed, false);
  assert.equal(wrongKind.reason, 'order_kind_out_of_scope');
  const wrongPatient = applyActingOrder({
    patient: basePatient,
    child: { variant: 'acting', active: true, patientId: 'synthetic-patient-beta' },
    order: { kind: 'test', item: 'synthetic missing test gamma' },
    existingOrders: [],
    enabled: true
  });
  assert.equal(wrongPatient.allowed, false);
  assert.equal(wrongPatient.reason, 'patient_scope_mismatch');
});

test('extract-latest-advisory-text', () => {
  const history = {
    events: [
      { type: 'user/message', content: [{ type: 'text', text: 'synthetic snapshot' }] },
      { type: 'assistant/message', content: [{ type: 'text', text: 'synthetic intermediate text' }] },
      { type: 'assistant/message', content: [{ type: 'text', text: 'synthetic advisory recommendation' }] }
    ]
  };
  assert.equal(extractLatestAssistantText(history), 'synthetic advisory recommendation');
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const positiveSessionId = `medSubagent:runtime:positive:${tag}`;
  const negativeSessionId = `medSubagent:runtime:negative:${tag}`;
  const boundarySessionId = `medSubagent:runtime:boundary:${tag}`;
  const positivePatient = {
    patientId: `synthetic-positive-patient-${tag}`,
    workingDiagnosis: 'synthetic working diagnosis for runtime check',
    currentChecks: [],
    currentMedications: [],
    currentProcedures: []
  };
  const negativePatient = {
    ...positivePatient,
    patientId: `synthetic-negative-patient-${tag}`
  };
  const boundaryPatient = {
    ...positivePatient,
    patientId: `synthetic-boundary-patient-${tag}`,
    workingDiagnosis: null
  };
  async function callTool(toolName, suffix, input) {
    const callId = `medSubagent:runtime:call:${tag}:${suffix}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((row) => row.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'tool returned error');
    return item.value;
  }
  try {
    const positive = await callTool('medSubagentSyncPatient', 'positive', {
      sessionId: positiveSessionId,
      patient: positivePatient,
      manualPrompt: manual,
      variant: 'acting',
      enabled: true
    });
    assert.equal(positive.accepted, true);
    assert.equal(positive.started, false);
    assert.equal(positive.startReason, 'awaiting_session_turn_event');
    assert.equal(positive.childSessionId, null);
    const negative = await callTool('medSubagentSyncPatient', 'negative', {
      sessionId: negativeSessionId,
      patient: negativePatient,
      manualPrompt: manual,
      variant: 'acting',
      enabled: false
    });
    assert.equal(negative.accepted, true);
    assert.equal(negative.started, false);
    assert.equal(negative.startReason, 'awaiting_session_turn_event');
    assert.equal(negative.childSessionId, null);
    const boundary = await callTool('medSubagentSyncPatient', 'boundary', {
      sessionId: boundarySessionId,
      patient: boundaryPatient,
      manualPrompt: manual,
      variant: 'acting',
      enabled: true
    });
    assert.equal(boundary.accepted, true);
    assert.equal(boundary.started, false);
    assert.equal(boundary.startReason, 'awaiting_session_turn_event');
    assert.equal(boundary.childSessionId, null);
    assert.equal(boundaryPatient.workingDiagnosis, null);
  } finally {
    for (const sessionId of [positiveSessionId, negativeSessionId, boundarySessionId]) {
      try {
        await callTool('medSubagentResetSession', `reset-${sessionId}`, { sessionId });
      } catch (error) {}
    }
  }
}