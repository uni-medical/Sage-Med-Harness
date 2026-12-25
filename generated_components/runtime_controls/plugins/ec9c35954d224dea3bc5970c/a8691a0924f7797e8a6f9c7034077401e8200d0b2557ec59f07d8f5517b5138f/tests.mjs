// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { reportToolName, gateToolName, evaluateSeverityConflict, createConflictStore, extractAssessmentFromEvent } from './index.mjs';
test('positive', () => {
  const store = createConflictStore();
  const caseId = 'unit-positive-case';
  const input = { caseId, recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: true };
  assert.equal(evaluateSeverityConflict(input), true, 'all three abstract criteria must trigger conflict');
  const decision = store.report('scope-positive', input);
  assert.equal(decision.conflict, true);
  assert.equal(decision.allowed, false);
  assert.equal(decision.deliveryFlag?.required, true);
  assert.equal(decision.deliveryFlag?.type, 'human-review');
  assert.equal(decision.nextRoute, 'further-investigation');
  const gate = store.gate('scope-positive', caseId);
  assert.equal(gate.allowed, false);
  assert.equal(gate.deliveryFlag?.required, true);
  assert.equal(gate.nextRoute, 'further-investigation');
  const text = store.textFor('scope-positive');
  assert.ok(text.includes(caseId));
  assert.ok(text.includes('human-review'));
  assert.ok(text.includes('further-investigation'));
});
test('negative', () => {
  const store = createConflictStore();
  const caseId = 'unit-negative-case';
  const input = { caseId, recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: false };
  assert.equal(evaluateSeverityConflict(input), false);
  const decision = store.report('scope-negative', input);
  assert.equal(decision.conflict, false);
  assert.equal(decision.allowed, true);
  assert.equal(decision.deliveryFlag, null);
  assert.equal(decision.nextRoute, 'standard');
  const gate = store.gate('scope-negative', caseId);
  assert.equal(gate.allowed, true);
  assert.equal(gate.deliveryFlag, null);
  assert.equal(gate.nextRoute, 'standard');
  assert.equal(store.textFor('scope-negative'), '');
});
test('single-condition-boundaries', () => {
  const variants = [[false, true, true], [true, false, true], [true, true, false]];
  variants.forEach(([record, self, observ], index) => {
    const store = createConflictStore();
    const caseId = 'unit-edge-' + index;
    const input = { caseId, recordHighSeverity: record, selfScaleLowOrZero: self, observScaleLowOrZero: observ };
    assert.equal(evaluateSeverityConflict(input), false);
    const decision = store.report('scope-edge-' + index, input);
    assert.equal(decision.allowed, true);
    assert.equal(decision.deliveryFlag, null);
    assert.equal(decision.nextRoute, 'standard');
    assert.equal(store.textFor('scope-edge-' + index), '');
  });
  const empty = createConflictStore();
  const unknown = empty.gate('scope-empty', 'not-recorded');
  assert.equal(unknown.allowed, true);
  assert.equal(unknown.deliveryFlag, null);
  assert.equal(unknown.nextRoute, 'standard');
  assert.equal(unknown.known, false);
});
test('scope-isolation', () => {
  const store = createConflictStore();
  const caseId = 'scope-case';
  store.report('scope-a', { caseId, recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: true });
  const other = store.gate('scope-b', caseId);
  assert.equal(other.allowed, true);
  assert.equal(other.known, false);
  assert.equal(store.textFor('scope-b'), '');
  assert.ok(store.textFor('scope-a').includes(caseId));
});
test('invalid-inputs', () => {
  assert.throws(() => evaluateSeverityConflict(null));
  assert.throws(() => evaluateSeverityConflict({}));
  assert.throws(() => evaluateSeverityConflict({ caseId: '', recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: true }));
  assert.throws(() => evaluateSeverityConflict({ caseId: 'x', recordHighSeverity: 'true', selfScaleLowOrZero: true, observScaleLowOrZero: true }));
  const store = createConflictStore();
  assert.throws(() => store.gate('scope-x', ''));
});
test('event-extraction', () => {
  const payload = { caseId: 'event-case', recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: true };
  const found = extractAssessmentFromEvent({ type: 'recordScaleSeverityConflictFlag/assessment', data: { assessment: payload } });
  assert.equal(found?.caseId, 'event-case');
  const nested = extractAssessmentFromEvent({ type: 'turn/step', data: { recordScaleSeverityConflictFlagAssessment: payload } });
  assert.equal(nested?.caseId, 'event-case');
  const ignored = extractAssessmentFromEvent({ type: 'tool/result', data: { message: 'unrelated' } });
  assert.equal(ignored, null);
});
export async function runtimeCheck(ctx, assert) {
  const conflictCase = 'syn-conflict-' + randomUUID();
  const plainCase = 'syn-plain-' + randomUUID();
  const call = async (toolName, args) => {
    const callId = randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const initial = await call(gateToolName, { caseId: conflictCase });
  assert.equal(initial.allowed, true);
  assert.equal(initial.deliveryFlag, null);
  const reported = await call(reportToolName, { caseId: conflictCase, recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: true });
  assert.equal(reported.conflict, true);
  assert.equal(reported.allowed, false);
  const gated = await call(gateToolName, { caseId: conflictCase });
  assert.equal(gated.allowed, false);
  assert.equal(gated.deliveryFlag?.required, true);
  assert.equal(gated.nextRoute, 'further-investigation');
  const negativeReport = await call(reportToolName, { caseId: plainCase, recordHighSeverity: true, selfScaleLowOrZero: true, observScaleLowOrZero: false });
  assert.equal(negativeReport.conflict, false);
  assert.equal(negativeReport.allowed, true);
  assert.equal(negativeReport.deliveryFlag, null);
  const negativeGate = await call(gateToolName, { caseId: plainCase });
  assert.equal(negativeGate.allowed, true);
  assert.equal(negativeGate.deliveryFlag, null);
  assert.equal(negativeGate.nextRoute, 'standard');
}
