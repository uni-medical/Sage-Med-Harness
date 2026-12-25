// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  evaluateFinalDelivery,
  validateThreshold,
  createEvaluationStore
} from './index.mjs';

const QUESTION = 'non-sensitive test question';
const HISTORY = 'step 1: confidence 8/10; step 2: confidence 6/10';
const ANSWER = 'non-sensitive candidate answer';
const REJECTION = 'query_rejected_low_confidence';

function sample(confidence, overrides = {}) {
  return {
    question: QUESTION,
    reasoningHistory: HISTORY,
    candidateAnswer: ANSWER,
    confidence,
    ...overrides
  };
}

test('positive', () => {
  const result = evaluateFinalDelivery(sample(0.49), 0.5);
  assert.equal(result.decision, 'reject');
  assert.equal(result.delivered, false);
  assert.equal(result.finalResponse, REJECTION);
  assert.equal(result.feedbackStatus, 'blocked');
});

test('negative', () => {
  const result = evaluateFinalDelivery(sample(0.8), 0.5);
  assert.equal(result.decision, 'allow');
  assert.equal(result.delivered, true);
  assert.equal(result.finalResponse, ANSWER);
  assert.equal(result.feedbackStatus, 'allowed');
});

test('just below threshold is rejected', () => {
  const result = evaluateFinalDelivery(sample(0.499999), 0.5);
  assert.equal(result.decision, 'reject');
  assert.equal(result.delivered, false);
});

test('threshold equality is allowed', () => {
  const result = evaluateFinalDelivery(sample(0.5), 0.5);
  assert.equal(result.decision, 'allow');
  assert.equal(result.delivered, true);
  assert.equal(result.finalResponse, ANSWER);
});

test('zero threshold behaves like unfiltered baseline', () => {
  const result = evaluateFinalDelivery(sample(0.49), 0);
  assert.equal(result.decision, 'allow');
  assert.equal(result.delivered, true);
  assert.equal(result.finalResponse, ANSWER);
  assert.equal(result.feedbackStatus, 'allowed');
});

test('missing tau stops and reports config name', () => {
  const result = evaluateFinalDelivery(sample(0.1), undefined);
  assert.equal(result.decision, 'not_available');
  assert.equal(result.delivered, false);
  assert.equal(result.code, 'missing_or_invalid_config_tau');
  assert.equal(result.config, 'tau');
});

test('invalid confidence stops without filtering', () => {
  for (const confidence of [-0.01, 1.01, Number.isNaN, '0.5']) {
    const result = evaluateFinalDelivery(sample(confidence), 0.5);
    assert.equal(result.decision, 'not_available');
    assert.equal(result.code, 'missing_input');
    assert.ok(result.missing.includes('confidence'));
  }
});

test('missing reasoning history stops', () => {
  const result = evaluateFinalDelivery(sample(0.8, { reasoningHistory: '' }), 0.5);
  assert.equal(result.decision, 'not_available');
  assert.equal(result.code, 'missing_input');
  assert.ok(result.missing.includes('reasoningHistory'));
});

test('threshold validation checks type and range', () => {
  assert.equal(validateThreshold(0), true);
  assert.equal(validateThreshold(0.5), true);
  assert.equal(validateThreshold(1), true);
  assert.equal(validateThreshold(-0.1), false);
  assert.equal(validateThreshold(1.1), false);
  assert.equal(validateThreshold(Number.isNaN), false);
  assert.equal(validateThreshold(undefined), false);
  assert.equal(validateThreshold('0.5'), false);
});

test('evaluation store isolates sessions and clears', () => {
  const store = createEvaluationStore();
  store.setQuestion('s1', 'q1');
  store.setQuestion('s2', 'q2');
  const eval1 = evaluateFinalDelivery(sample(0.2), 0.5);
  store.record('s1', eval1, 'k1', 'q1');

  assert.equal(store.size(), 2);
  assert.equal(store.get('s1').question, 'q1');
  assert.equal(store.get('s1').lastEvaluation.decision, 'reject');
  assert.equal(store.get('s2').question, 'q2');
  assert.equal(store.get('s2').lastEvaluation, null);

  store.clear('s1');
  assert.equal(store.size(), 1);
  assert.equal(store.get('s1'), null);
  store.clearAll();
  assert.equal(store.size(), 0);
});

test('plugin exports lifecycle contract', () => {
  assert.equal(name, 'evaluation-feedback');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('tools'));
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medEvalFeedback');
  assert.ok(service && typeof service.getThreshold === 'function', 'medEvalFeedback service not available');
  assert.equal(typeof service.evaluate, 'function', true);

  const tau = service.getThreshold();
  const question = 'non-sensitive runtime question';
  const reasoningHistory = 'step 1: confidence 8/10; step 2: confidence 7/10';
  const candidateAnswer = 'non-sensitive runtime candidate';

  const callGate = async (confidence) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'medEvalFeedbackGate',
        arguments: JSON.stringify({
          question,
          reasoningHistory,
          candidateAnswer,
          confidence
        })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'gate tool result not found');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value && typeof item.value === 'object', 'gate result value missing');
    return item.value;
  };

  if (tau === null) {
    const stopped = await callGate(0.5);
    assert.equal(stopped.decision, 'not_available');
    assert.equal(stopped.code, 'missing_or_invalid_config_tau');
    assert.equal(stopped.config, 'tau');
    return;
  }

  assert.ok(typeof tau === 'number' && tau >= 0 && tau <= 1, 'configured tau must be in [0,1]');

  const allowed = await callGate(tau);
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.delivered, true);
  assert.equal(allowed.finalResponse, candidateAnswer);
  assert.equal(allowed.feedbackStatus, 'allowed');

  if (tau > 0) {
    const blocked = await callGate(0);
    assert.equal(blocked.decision, 'reject');
    assert.equal(blocked.delivered, false);
    assert.equal(blocked.finalResponse, 'query_rejected_low_confidence');
    assert.equal(blocked.feedbackStatus, 'blocked');
    assert.notEqual(blocked.finalResponse, allowed.finalResponse);
  } else {
    const lowerBoundary = await callGate(0);
    assert.equal(lowerBoundary.decision, 'allow');
    assert.equal(lowerBoundary.delivered, true);
    assert.equal(lowerBoundary.finalResponse, candidateAnswer);
  }
}
