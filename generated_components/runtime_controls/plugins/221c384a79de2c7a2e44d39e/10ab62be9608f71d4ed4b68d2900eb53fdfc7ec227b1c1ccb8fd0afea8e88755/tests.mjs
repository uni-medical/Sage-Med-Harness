// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  reportToolName,
  gateToolName,
  isCdrExecutionFailure,
  failureFromSessionEvent,
  applyFailureControl,
  canAggregateDecision,
  validateFailureReport
} from './index.mjs';

const expectedErrorMessage = 'CDR step failed. Manual intervention is required to verify the information processed in earlier steps; subsequent decision aggregation is paused until the review is completed.';
const failure = {
  eventId: 'evt-1',
  stage: 'cdr-execution',
  error: 'synthetic script failure',
  isError: true
};

test('positive', () => {
  const result = applyFailureControl(null, failure, true);
  assert.equal(result.outcome.action, 'human-review');
  assert.equal(result.outcome.blocked, true);
  assert.equal(result.outcome.emitError, true);
  assert.equal(result.outcome.humanReviewRequired, true);
  assert.equal(result.outcome.decisionAllowed, false);
  assert.equal(result.outcome.errorMessage, expectedErrorMessage);
  assert.equal(result.outcome.alreadyBlocked, false);
  assert.equal(result.state.blocked, true);
  assert.equal(result.state.route, 'human-review-required');
  assert.equal(result.state.eventId, 'evt-1');
  assert.equal(result.state.errorMessage, expectedErrorMessage);
  assert.equal(result.state.decisionAllowed, false);
  assert.equal(canAggregateDecision(result.state), false);
});

test('negative', () => {
  const result = applyFailureControl(null, failure, false);
  assert.equal(result.outcome.action, 'pass-through');
  assert.equal(result.outcome.blocked, false);
  assert.equal(result.outcome.emitError, false);
  assert.equal(result.outcome.humanReviewRequired, false);
  assert.equal(result.outcome.decisionAllowed, true);
  assert.equal(result.outcome.errorMessage, null);
  assert.equal(result.state, null);
  assert.equal(canAggregateDecision(result.state), true);
});

test('execution failure trigger requires stage marker and failure signal', () => {
  assert.equal(isCdrExecutionFailure(failure), true);
  assert.equal(isCdrExecutionFailure({ eventId: 'e2', stage: 'variable-extraction', error: 'x', isError: true }), false);
  assert.equal(isCdrExecutionFailure({ eventId: 'e3', stage: 'cdr-execution', error: '' }), false);
  assert.equal(isCdrExecutionFailure({ eventId: 'e4', stage: 'cdr-execution', error: '', isError: true }), true);
  assert.equal(isCdrExecutionFailure({ eventId: 'e5', stage: 'cdr-execution', error: '', failed: true }), true);
  assert.equal(isCdrExecutionFailure(null), false);
  assert.equal(isCdrExecutionFailure([]), false);
});

test('non execution failure does not intercept', () => {
  const result = applyFailureControl(null, { eventId: 'e6', stage: 'variable-extraction', error: 'synthetic', isError: true }, true);
  assert.equal(result.outcome.action, 'pass-through');
  assert.equal(result.outcome.blocked, false);
  assert.equal(result.outcome.emitError, false);
  assert.equal(result.outcome.decisionAllowed, true);
  assert.equal(result.state, null);
  assert.equal(canAggregateDecision(result.state), true);
});

test('session event adapter extracts only marked failure', () => {
  const mapped = failureFromSessionEvent({
    type: 'tool/end',
    id: 'e7',
    data: { stage: 'cdr-execution', isError: true, error: 'synthetic' }
  });
  assert.deepEqual(mapped, {
    eventId: 'e7',
    stage: 'cdr-execution',
    error: 'synthetic',
    isError: true
  });
  assert.equal(isCdrExecutionFailure(mapped), true);
  assert.equal(failureFromSessionEvent({ type: 'tool/end', data: { stage: 'other-stage', isError: true } }), null);
  const topLevel = failureFromSessionEvent({ eventId: 'e8', stage: 'cdr-execution', error: 'synthetic' });
  assert.equal(topLevel.eventId, 'e8');
  assert.equal(topLevel.isError, true);
});

test('report argument validation', () => {
  const prepared = validateFailureReport({
    sessionId: 's1',
    eventId: 'e9',
    stage: 'cdr-execution',
    error: 'synthetic',
    priorState: { synthetic: true }
  });
  assert.equal(prepared.sessionId, 's1');
  assert.equal(prepared.event.eventId, 'e9');
  assert.equal(prepared.event.stage, 'cdr-execution');
  assert.equal(prepared.event.isError, true);
  assert.throws(() => validateFailureReport(null));
  assert.throws(() => validateFailureReport({ eventId: '', stage: 'cdr-execution', error: '' }));
  assert.throws(() => validateFailureReport({ eventId: 'e', stage: 5, error: '' }));
  assert.throws(() => validateFailureReport({ eventId: 'e', stage: '', error: '' }));
  assert.throws(() => validateFailureReport({ eventId: 'e', stage: 'cdr-execution', error: '', priorState: [] }));
});

test('already blocked session retains route while emitting on later failure', () => {
  const first = applyFailureControl(null, failure, true);
  const second = applyFailureControl(first.state, { ...failure, eventId: 'evt-2' }, true);
  assert.equal(second.outcome.action, 'human-review');
  assert.equal(second.outcome.emitError, true);
  assert.equal(second.outcome.alreadyBlocked, true);
  assert.equal(second.state.blocked, true);
  assert.equal(second.state.eventId, 'evt-1');
  assert.equal(second.state.route, 'human-review-required');
  assert.equal(second.state.decisionAllowed, false);
  assert.equal(canAggregateDecision(second.state), false);
});

test('plugin metadata', () => {
  assert.equal(name, 'exec-failure-human-review');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(reportToolName, 'exec_failure_human_review_report');
  assert.equal(gateToolName, 'exec_failure_human_review_gate');
});

export async function runtimeCheck(ctx, assert) {
  const newId = (prefix) => prefix + '-' + globalThis.crypto.randomUUID();
  const sid1 = newId('runtime-check');
  const sid2 = newId('runtime-check');
  const sid3 = newId('runtime-check');
  const eid1 = globalThis.crypto.randomUUID();
  const eid2 = globalThis.crypto.randomUUID();

  const definitions = await ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  assert.ok(definitions.some((d) => d.name === reportToolName), 'report tool must be registered');
  assert.ok(definitions.some((d) => d.name === gateToolName), 'gate tool must be registered');

  const call = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call result must exist');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const report = await call(reportToolName, {
    sessionId: sid1,
    eventId: eid1,
    stage: 'cdr-execution',
    error: 'synthetic script failure',
    priorState: { synthetic: true }
  });
  assert.equal(report.blocked, true);
  assert.equal(report.action, 'human-review');
  assert.equal(report.errorMessage, expectedErrorMessage);
  assert.equal(report.humanReviewRequired, true);
  assert.equal(report.decisionAllowed, false);
  assert.equal(report.route, 'human-review-required');

  const gate = await call(gateToolName, { sessionId: sid1 });
  assert.equal(gate.allowed, false);
  assert.equal(gate.blocked, true);
  assert.equal(gate.route, 'human-review-required');
  assert.equal(gate.errorMessage, expectedErrorMessage);

  const beforeFailureGate = await call(gateToolName, { sessionId: sid2 });
  assert.equal(beforeFailureGate.allowed, true);
  assert.equal(beforeFailureGate.blocked, false);

  const unrelated = await call(reportToolName, {
    sessionId: sid2,
    eventId: eid2,
    stage: 'variable-extraction',
    error: 'synthetic unrelated failure'
  });
  assert.equal(unrelated.blocked, false);
  assert.equal(unrelated.action, 'pass-through');
  assert.equal(unrelated.decisionAllowed, true);
  assert.equal(unrelated.errorMessage, null);

  const stillAllowedGate = await call(gateToolName, { sessionId: sid2 });
  assert.equal(stillAllowedGate.allowed, true);

  const badCallId = globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: badCallId,
      name: reportToolName,
      arguments: JSON.stringify({ sessionId: sid3, eventId: 'bad', stage: 7, error: 'x' })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((r) => r.callId === badCallId);
  assert.ok(badHit, 'invalid tool call result must exist');
  assert.equal(badHit.result.isError, true);
  assert.ok(badHit.result.error, 'invalid argument call must expose an error');
}
