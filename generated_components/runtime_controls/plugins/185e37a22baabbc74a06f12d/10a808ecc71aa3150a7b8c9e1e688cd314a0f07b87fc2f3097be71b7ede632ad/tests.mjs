// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';

test('positive', () => {
  const acceptedState = plugin.createEvaluationState();
  const passResult = plugin.applyCandidateDecision(acceptedState, {
    candidateId: 'positive-pass-1',
    accuracy: 0.9001,
    errorTraces: [{ questionId: 'q0', trace: 'unused' }]
  });
  assert.equal(passResult.accepted, true);
  assert.equal(passResult.action, 'accept');
  assert.equal(acceptedState.library.length, 1);
  assert.equal(acceptedState.library[0].candidateId, 'positive-pass-1');
  assert.equal(acceptedState.library[0].accuracy, 0.9001);
  assert.equal(acceptedState.pendingFeedback.length, 0);

  const rejectedState = plugin.createEvaluationState();
  const traces = [{ questionId: 'q1', expected: 1, observed: 0, trace: 'wrong' }];
  const failResult = plugin.applyCandidateDecision(rejectedState, {
    candidateId: 'positive-fail-1',
    accuracy: 0.90,
    errorTraces: traces
  });
  assert.equal(failResult.accepted, false);
  assert.equal(failResult.action, 'feedback');
  assert.equal(rejectedState.library.length, 0);
  assert.equal(rejectedState.pendingFeedback.length, 1);
  assert.deepEqual(rejectedState.pendingFeedback[0].errorTraces, traces);

  const next = plugin.takeNextInputFeedback(rejectedState, 'positive-fail-1');
  assert.equal(next.length, 1);
  assert.equal(next[0].candidateId, 'positive-fail-1');
  assert.deepEqual(next[0].errorTraces, traces);
  assert.equal(rejectedState.pendingFeedback.length, 0);
});

test('negative', () => {
  const state = plugin.createEvaluationState();
  assert.equal(state.library.length, 0);
  assert.equal(state.pendingFeedback.length, 0);
  const next = plugin.takeNextInputFeedback(state);
  assert.equal(next.length, 0);
  assert.deepEqual(state, { library: [], pendingFeedback: [] });
});

test('threshold-boundary', () => {
  const atBoundary = plugin.thresholdDecision({ candidateId: 'b1', accuracy: 0.90, errorTraces: [] });
  assert.equal(atBoundary.accepted, false);
  assert.equal(atBoundary.action, 'feedback');
  const justAbove = plugin.thresholdDecision({ candidateId: 'b2', accuracy: 0.9000000001, errorTraces: [] });
  assert.equal(justAbove.accepted, true);
  const below = plugin.thresholdDecision({ candidateId: 'b3', accuracy: 0.8999999999, errorTraces: [] });
  assert.equal(below.accepted, false);
});

test('invalid-input', () => {
  assert.throws(() => plugin.thresholdDecision(null));
  assert.throws(() => plugin.thresholdDecision({ candidateId: '', accuracy: 0.95, errorTraces: [] }));
  assert.throws(() => plugin.thresholdDecision({ candidateId: 'x', accuracy: NaN, errorTraces: [] }));
  assert.throws(() => plugin.thresholdDecision({ candidateId: 'x', accuracy: 1.1, errorTraces: [] }));
  assert.throws(() => plugin.thresholdDecision({ candidateId: 'x', accuracy: 0.95 }));
});

test('event-extraction', () => {
  const payload = { candidateId: 'event-1', accuracy: 0.96, errorTraces: [{ questionId: 'eq', trace: 'e' }] };
  const event = { type: 'tool/result', data: { message: { isError: false, content: JSON.stringify(payload) } } };
  assert.deepEqual(plugin.extractCandidateEvaluationFromEvent(event), payload);
  const errorEvent = { type: 'tool/result', data: { message: { isError: true, content: JSON.stringify(payload) } } };
  assert.equal(plugin.extractCandidateEvaluationFromEvent(errorEvent), null);
  const callEvent = { type: 'tool/call', data: { callId: 'c1', name: 'other' } };
  assert.equal(plugin.extractCandidateEvaluationFromEvent(callEvent), null);
});

test('next-input-filter', () => {
  const state = plugin.createEvaluationState();
  plugin.applyCandidateDecision(state, { candidateId: 'fa', accuracy: 0.80, errorTraces: [{ questionId: 'a' }] });
  plugin.applyCandidateDecision(state, { candidateId: 'fb', accuracy: 0.85, errorTraces: [{ questionId: 'b' }] });
  const onlyB = plugin.takeNextInputFeedback(state, 'fb');
  assert.equal(onlyB.length, 1);
  assert.equal(onlyB[0].candidateId, 'fb');
  assert.equal(state.pendingFeedback.length, 1);
  assert.equal(state.pendingFeedback[0].candidateId, 'fa');
});

export async function runtimeCheck(ctx, assert) {
  const base = 'rt-' + globalThis.crypto.randomUUID();
  const passId = base + '-pass';
  const failId = base + '-fail';
  const call = async (toolName, args) => {
    const callId = base + '-call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(result => result.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error ? item.error.message : 'tool call error');
    return item.value;
  };

  const accepted = await call('verify-threshold-feedback-evaluate', {
    candidateId: passId,
    accuracy: 0.91,
    errorTraces: []
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.action, 'accept');
  const afterAccept = await call('verify-threshold-feedback-read', { candidateId: passId });
  assert.equal(afterAccept.library.length, 1);
  assert.equal(afterAccept.library[0].candidateId, passId);
  assert.equal(afterAccept.library[0].accuracy, 0.91);
  assert.equal(afterAccept.pendingFeedback.length, 0);

  const traces = [{ questionId: 'q-' + base, expected: 'yes', observed: 'no', trace: 'wrong answer' }];
  const rejected = await call('verify-threshold-feedback-evaluate', {
    candidateId: failId,
    accuracy: 0.90,
    errorTraces: traces
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.action, 'feedback');
  assert.deepEqual(rejected.feedback.errorTraces, traces);

  const afterReject = await call('verify-threshold-feedback-read', { candidateId: failId });
  assert.equal(afterReject.library.length, 0);
  assert.equal(afterReject.pendingFeedback.length, 1);
  assert.deepEqual(afterReject.pendingFeedback[0].errorTraces, traces);

  const nextInput = await call('verify-threshold-feedback-next-input', { candidateId: failId });
  assert.equal(nextInput.feedback.length, 1);
  assert.equal(nextInput.feedback[0].candidateId, failId);
  assert.deepEqual(nextInput.feedback[0].errorTraces, traces);

  const afterConsume = await call('verify-threshold-feedback-read', { candidateId: failId });
  assert.equal(afterConsume.pendingFeedback.length, 0);
  assert.equal(afterConsume.library.length, 0);
}
