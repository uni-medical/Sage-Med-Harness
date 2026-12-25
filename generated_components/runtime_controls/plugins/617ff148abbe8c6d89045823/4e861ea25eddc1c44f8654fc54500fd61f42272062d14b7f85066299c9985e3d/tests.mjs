// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  configureCandidatePool,
  selectWithPolicy,
  computePolicyRanking,
  applyFeedbackToState,
  renderSelectionPrompt,
  extractNegativeFeedback,
  resolveSessionId
} from './index.mjs';

const feedbackPolicy = (modelId, input) => {
  const base = input.baseScores[modelId] ?? 0;
  const negativeCount = input.feedback.filter((item) => item.modelId === modelId).length;
  return base - 2 * negativeCount;
};

function makePool(id) {
  return {
    id,
    candidates: [
      { id: 'model-alpha', output: { label: 'Alpha', confidence: 0.6, meta: { flag: true } } },
      { id: 'model-beta', output: { label: 'Beta', confidence: 0.4 } }
    ],
    baseScores: { 'model-alpha': 2, 'model-beta': 1 }
  };
}

test('positive', () => {
  const pool = makePool('pool-positive');
  const poolResult = configureCandidatePool(createSessionState(), pool, pool.baseScores);
  assert.equal(poolResult.ok, true, poolResult.reason);
  const initial = selectWithPolicy(poolResult.state, feedbackPolicy);
  assert.equal(initial.ok, true, initial.reason);
  assert.equal(initial.selected, 'model-alpha');
  assert.equal(initial.state.feedback.length, 0);

  const changed = applyFeedbackToState(initial.state, {
    verdict: 'negative',
    poolId: pool.id,
    modelId: 'model-alpha',
    stepId: 'step-1'
  }, feedbackPolicy);

  assert.equal(changed.applied, true, changed.reason);
  assert.equal(changed.state.feedback.length, 1, 'feedback is merged into accumulated Ft');
  assert.equal(changed.state.feedback[0].modelId, 'model-alpha');
  assert.equal(changed.state.feedback[0].verdict, 'negative');
  assert.equal(changed.state.scores['model-alpha'], 0);
  assert.equal(changed.state.scores['model-beta'], 1);
  assert.equal(changed.state.selected, 'model-beta');
  assert.equal(changed.state.ranked[0], 'model-beta');
  assert.equal(changed.state.pool.id, pool.id);
  assert.deepStrictEqual(changed.state.pool.candidates, initial.state.pool.candidates);
  assert.deepStrictEqual(changed.state.pool.candidates[0].output, {
    label: 'Alpha',
    confidence: 0.6,
    meta: { flag: true }
  });
  assert.deepStrictEqual(pool.candidates[0].output, {
    label: 'Alpha',
    confidence: 0.6,
    meta: { flag: true }
  });
  const next = computePolicyRanking(feedbackPolicy, changed.state);
  assert.equal(next.ok, true, next.reason);
  assert.equal(next.selected, 'model-beta');
  assert.ok(renderSelectionPrompt(changed.state).includes('selected=model-beta'));
});

test('negative', () => {
  const pool = makePool('pool-negative');
  const poolResult = configureCandidatePool(createSessionState(), pool, pool.baseScores);
  assert.equal(poolResult.ok, true, poolResult.reason);
  const initial = selectWithPolicy(poolResult.state, feedbackPolicy);
  assert.equal(initial.ok, true, initial.reason);
  assert.equal(initial.selected, 'model-alpha');
  const before = initial.state;

  const stable = applyFeedbackToState(before, {
    verdict: 'positive',
    poolId: pool.id,
    modelId: 'model-alpha',
    stepId: 'step-1'
  }, feedbackPolicy);

  assert.equal(stable.applied, false);
  assert.equal(stable.reason, 'not-negative-feedback');
  assert.equal(stable.state.feedback.length, 0);
  assert.equal(stable.state.selected, 'model-alpha');
  assert.equal(stable.state.ranked[0], 'model-alpha');
  assert.deepStrictEqual(stable.state.scores, before.scores);
  assert.deepStrictEqual(stable.state.pool.candidates, before.pool.candidates);
});

test('unit: missing policy keeps state and Ft unchanged', () => {
  const pool = makePool('pool-no-policy');
  const poolResult = configureCandidatePool(createSessionState(), pool, pool.baseScores);
  assert.equal(poolResult.ok, true, poolResult.reason);
  const initial = selectWithPolicy(poolResult.state, feedbackPolicy);
  const result = applyFeedbackToState(initial.state, {
    verdict: 'negative',
    poolId: pool.id,
    modelId: 'model-alpha'
  }, null);
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'missing-policy');
  assert.equal(result.state.feedback.length, 0);
  assert.equal(result.state.selected, 'model-alpha');
});

test('unit: invalid policy score leaves state unchanged', () => {
  const pool = makePool('pool-bad-policy');
  const poolResult = configureCandidatePool(createSessionState(), pool, pool.baseScores);
  assert.equal(poolResult.ok, true, poolResult.reason);
  const initial = selectWithPolicy(poolResult.state, feedbackPolicy);
  const result = applyFeedbackToState(initial.state, {
    verdict: 'negative',
    poolId: pool.id,
    modelId: 'model-alpha'
  }, () => 'not-a-number');
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'invalid-policy-score');
  assert.equal(result.state.feedback.length, 0);
  assert.equal(result.state.selected, 'model-alpha');
});

test('unit: pool validation rejects duplicate candidate ids', () => {
  const result = configureCandidatePool(createSessionState(), {
    id: 'pool-invalid',
    candidates: [{ id: 'same' }, { id: 'same' }]
  }, {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'duplicate-candidate-id');
});

test('unit: extracted negative feedback from a user message', () => {
  const content = JSON.stringify({
    type: 'feedback-model-reselection/negative',
    poolId: 'pool-event',
    modelId: 'model-alpha',
    stepId: 'step-7'
  });
  const payload = extractNegativeFeedback({ message: { content } });
  assert.ok(payload);
  assert.equal(payload.verdict, 'negative');
  assert.equal(payload.poolId, 'pool-event');
  assert.equal(payload.modelId, 'model-alpha');
  assert.equal(payload.stepId, 'step-7');
  assert.equal(extractNegativeFeedback({ message: { content: 'plain text' } }), null);
  assert.equal(extractNegativeFeedback({ message: { content: JSON.stringify({ type: 'other-event' }) } }), null);
});

test('unit: session resolution is isolated to the given session', () => {
  assert.equal(resolveSessionId({ agent: { session: { id: 'session-a' } } }), 'session-a');
  assert.equal(resolveSessionId({ session: { id: 'session-b' } }), 'session-b');
  assert.equal(resolveSessionId({}), 'default');
});

test('unit: feedback remains on the same pool', () => {
  const pool = makePool('pool-same');
  const poolResult = configureCandidatePool(createSessionState(), pool, pool.baseScores);
  assert.equal(poolResult.ok, true, poolResult.reason);
  const initial = selectWithPolicy(poolResult.state, feedbackPolicy);
  const wrongPool = applyFeedbackToState(initial.state, {
    verdict: 'negative',
    poolId: 'other-pool',
    modelId: 'model-alpha'
  }, feedbackPolicy);
  assert.equal(wrongPool.applied, false);
  assert.equal(wrongPool.reason, 'pool-not-current');
  assert.equal(wrongPool.state.feedback.length, 0);
});

let runtimeSequence = 0;

function makeRuntimeId() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  runtimeSequence += 1;
  return `runtime-${new Date().getTime()}-${runtimeSequence}`;
}

function toPromptText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.prompt === 'string') return value.prompt;
  if (value && typeof value.promp === 'string') return value.promp;
  if (value && typeof value.text === 'string') return value.text;
  if (value && typeof value.content === 'string') return value.content;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized === 'string' && serialized !== '{}' && serialized !== '[]') {
      return serialized;
    }
  } catch (error) {}
  try {
    const text = String(value);
    return text && text !== '[object Object]' ? text : '';
  } catch (error) {
    return '';
  }
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('feedbackModelReselection');
  assert.ok(service && typeof service.setPolicy === 'function', 'feedbackModelReselection service must be registered');
  const previousPolicy = typeof service.getPolicy === 'function' ? service.getPolicy() : null;
  const runId = makeRuntimeId();
  const poolId = `runtime-pool-${runId}`;
  const alpha = `runtime-alpha-${runId}`;
  const beta = `runtime-beta-${runId}`;
  const alphaOutput = { label: 'Alpha', confidence: 0.6 };
  const betaOutput = { label: 'Beta', confidence: 0.4 };
  const policy = (modelId, input) => {
    const base = input.baseScores[modelId] ?? 0;
    const negativeCount = input.feedback.filter((item) => item.modelId === modelId).length;
    return base - 2 * negativeCount;
  };
  try {
    assert.equal(service.setPolicy(policy), true);
    const setCallId = `set-${runId}`;
    const setBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: setCallId,
        name: 'feedback-model-reselection',
        arguments: JSON.stringify({
          action: 'set-pool',
          poolId,
          candidates: [
            { id: alpha, output: alphaOutput },
            { id: beta, output: betaOutput }
          ],
          baseScores: { [alpha]: 2, [beta]: 1 }
        })
      }],
      signal: new AbortController().signal
    });
    const setHit = setBatch.results.find((item) => item.callId === setCallId);
    assert.ok(setHit, 'set-pool tool result is present');
    assert.equal(setHit.result.isError, false, setHit.result.error && setHit.result.error.message);
    assert.equal(setHit.result.value.ok, true);
    assert.equal(setHit.result.value.selected, alpha);

    const textBefore = toPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(textBefore.includes(`selected=${alpha}`), 'prompt shows the current selection before feedback');

    const feedbackCallId = `feedback-${runId}`;
    const feedbackBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: feedbackCallId,
        name: 'feedback-model-reselection',
        arguments: JSON.stringify({
          action: 'feedback',
          poolId,
          modelId: alpha,
          verdict: 'negative',
          stepId: 'runtime-step-1'
        })
      }],
      signal: new AbortController().signal
    });
    const feedbackHit = feedbackBatch.results.find((item) => item.callId === feedbackCallId);
    assert.ok(feedbackHit, 'feedback tool result is present');
    assert.equal(feedbackHit.result.isError, false, feedbackHit.result.error && feedbackHit.result.error.message);
    assert.equal(feedbackHit.result.value.applied, true);
    assert.equal(feedbackHit.result.value.selected, beta);

    const stateAfter = service.getState('default');
    assert.equal(stateAfter.pool.id, poolId);
    assert.equal(stateAfter.pool.candidates.length, 2);
    assert.equal(stateAfter.pool.candidates[0].id, alpha);
    assert.equal(stateAfter.pool.candidates[1].id, beta);
    assert.equal(JSON.stringify(stateAfter.pool.candidates[0].output), JSON.stringify(alphaOutput));
    assert.equal(stateAfter.selected, beta);

    const textAfter = toPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfter.includes(`selected=${beta}`), 'prompt reflects the reselected model after negative feedback');
    assert.ok(!textAfter.includes(`selected=${alpha}`), 'prompt no longer selects the negatively rated model');

    const stableBefore = service.getState('default');
    const noFeedbackCallId = `positive-${runId}`;
    const noFeedbackBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: noFeedbackCallId,
        name: 'feedback-model-reselection',
        arguments: JSON.stringify({
          action: 'feedback',
          poolId,
          modelId: alpha,
          verdict: 'positive',
          stepId: 'runtime-step-2'
        })
      }],
      signal: new AbortController().signal
    });
    const noFeedbackHit = noFeedbackBatch.results.find((item) => item.callId === noFeedbackCallId);
    assert.ok(noFeedbackHit, 'positive feedback tool result is present');
    assert.equal(noFeedbackHit.result.isError, false, noFeedbackHit.result.error && noFeedbackHit.result.error.message);
    assert.equal(noFeedbackHit.result.value.applied, false);
    assert.equal(noFeedbackHit.result.value.selected, beta);
    const stableAfter = service.getState('default');
    assert.equal(stableAfter.feedback.length, stableBefore.feedback.length);
    assert.equal(stableAfter.selected, stableBefore.selected);
    assert.equal(stableAfter.ranked[0], stableBefore.ranked[0]);
    const textNoFeedback = toPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(textNoFeedback.includes(`selected=${beta}`));
  } finally {
    try {
      service.setPolicy(previousPolicy);
    } catch (error) {}
    try {
      service.clearState('default');
    } catch (error) {}
  }
}
