// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  queryRevisionToolName,
  normalizeKeywords,
  keywordsEqual,
  resolvePolicy,
  validateSearchInput,
  applySearchResult,
  buildRetryPrompt
} from './index.mjs';

test('positive', () => {
  const policy = resolvePolicy({ requiredRelevantCount: 3, maxRewrites: 2 }, {});
  assert.deepEqual(policy, { enabled: true, requiredRelevantCount: 3, maxRewrites: 2 });
  assert.equal(normalizeKeywords('  alpha   beta '), 'alpha beta');
  assert.equal(keywordsEqual('alpha beta', 'alpha   beta'), true);
  const first = applySearchResult(null, { queryId: 'q-pos', keywords: 'alpha', candidateCount: 3, relevantCount: 1 }, policy);
  assert.equal(first.decision.action, 'retry');
  assert.equal(first.decision.reason, 'coverage-insufficient');
  assert.equal(first.state.searches.length, 1);
  assert.equal(first.state.rewritesRequested, 1);
  assert.ok(first.state.pendingRequest);
  assert.equal(first.state.pendingRequest.rewriteOwner, 'currentModel');
  assert.equal(first.state.pendingRequest.mustChangeKeywords, true);
  const prompt = buildRetryPrompt(first.state, first.state.pendingRequest, 'synthetic-search');
  assert.ok(prompt.includes('alpha'));
  assert.ok(prompt.includes('synthetic-search'));
  assert.ok(prompt.includes(queryRevisionToolName));
  const second = applySearchResult(first.state, { queryId: 'q-pos', keywords: 'alpha beta', candidateCount: 4, relevantCount: 2 }, policy);
  assert.equal(second.decision.action, 'stop');
  assert.equal(second.decision.reason, 'coverage-met');
  assert.equal(second.state.searches.length, 2);
  assert.equal(second.state.searches[1].keywords, 'alpha beta');
  assert.equal(second.state.candidateCount, 7);
  assert.equal(second.state.relevantCount, 3);
  assert.equal(second.state.keywordsChangedFromFirst, true);
  assert.equal(second.state.latestKeywords, 'alpha beta');
  assert.equal(second.state.pendingRequest, null);
});

test('negative', () => {
  const policy = resolvePolicy({ requiredRelevantCount: 3, maxRewrites: 2, enabled: false }, {});
  assert.equal(policy.enabled, false);
  const result = applySearchResult(null, { queryId: 'q-neg', keywords: 'gamma', candidateCount: 4, relevantCount: 1 }, policy);
  assert.equal(result.decision.action, 'none');
  assert.equal(result.decision.reason, 'intervention-disabled');
  assert.equal(result.state.searches.length, 1);
  assert.equal(result.state.candidateCount, 4);
  assert.equal(result.state.relevantCount, 1);
  assert.equal(result.state.rewritesRequested, 0);
  assert.equal(result.state.pendingRequest, null);
  assert.equal(result.state.latestKeywords, 'gamma');
});

test('max-rewrites-bound', () => {
  const policy = resolvePolicy({ requiredRelevantCount: 5, maxRewrites: 1 }, {});
  const first = applySearchResult(null, { queryId: 'q-max', keywords: 'one', candidateCount: 3, relevantCount: 1 }, policy);
  assert.equal(first.decision.action, 'retry');
  const second = applySearchResult(first.state, { queryId: 'q-max', keywords: 'two', candidateCount: 3, relevantCount: 1 }, policy);
  assert.equal(second.decision.action, 'stop');
  assert.equal(second.decision.reason, 'max-rewrites-reached');
  assert.equal(second.state.rewritesRequested, 1);
  assert.equal(second.state.searches.length, 2);
  assert.equal(second.state.pendingRequest, null);
});

test('policy-required', () => {
  const result = applySearchResult(null, { queryId: 'q-no-policy', keywords: 'theta', candidateCount: 2, relevantCount: 0 }, null);
  assert.equal(result.decision.action, 'none');
  assert.equal(result.decision.reason, 'policy-required');
  assert.equal(result.state.rewritesRequested, 0);
  assert.equal(result.state.pendingRequest, null);
});

test('invalid-input', () => {
  const policy = resolvePolicy({ requiredRelevantCount: 1, maxRewrites: 1 }, {});
  assert.throws(() => applySearchResult(null, { queryId: 'q-bad', keywords: '   ', candidateCount: 1, relevantCount: 0 }, policy));
  assert.throws(() => applySearchResult(null, { queryId: 'q-bad', keywords: 'ok', candidateCount: 1, relevantCount: 2 }, policy));
  assert.equal(validateSearchInput({ queryId: '', keywords: 'ok', candidateCount: 1, relevantCount: 0 }), 'queryId must be a non-empty string');
});

export async function runtimeCheck(ctx, assert) {
  const queryId = `runtime-${globalThis.crypto.randomUUID()}`;
  const firstCallId = globalThis.crypto.randomUUID();
  const firstArgs = { queryId, keywords: 'runtime alpha', candidateCount: 3, relevantCount: 1, requiredRelevantCount: 3, maxRewrites: 2 };
  const batch1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: firstCallId, name: queryRevisionToolName, arguments: JSON.stringify(firstArgs) }],
    signal: new AbortController().signal
  });
  const hit1 = batch1.results.find((entry) => entry.callId === firstCallId);
  assert.ok(hit1, 'first tool call result is missing');
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  assert.equal(item1.value.accepted, true);
  assert.equal(item1.value.decision.action, 'retry');
  assert.equal(item1.value.state.searches.length, 1);
  assert.equal(item1.value.state.rewritesRequested, 1);

  const secondCallId = globalThis.crypto.randomUUID();
  const secondArgs = { queryId, keywords: 'runtime alpha beta', candidateCount: 4, relevantCount: 2, requiredRelevantCount: 3, maxRewrites: 2 };
  const batch2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: secondCallId, name: queryRevisionToolName, arguments: JSON.stringify(secondArgs) }],
    signal: new AbortController().signal
  });
  const hit2 = batch2.results.find((entry) => entry.callId === secondCallId);
  assert.ok(hit2, 'second tool call result is missing');
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.equal(item2.value.decision.action, 'stop');
  assert.equal(item2.value.decision.reason, 'coverage-met');
  assert.equal(item2.value.state.searches.length, 2);
  assert.equal(item2.value.state.candidateCount, 7);
  assert.equal(item2.value.state.relevantCount, 3);
  assert.equal(item2.value.state.keywordsChangedFromFirst, true);
  assert.equal(item2.value.state.latestKeywords, 'runtime alpha beta');
  assert.equal(item2.value.state.pendingRequest, null);

  const negativeQueryId = `runtime-neg-${globalThis.crypto.randomUUID()}`;
  const negativeCallId = globalThis.crypto.randomUUID();
  const negativeArgs = { queryId: negativeQueryId, keywords: 'runtime gamma', candidateCount: 4, relevantCount: 1, requiredRelevantCount: 3, maxRewrites: 2, enabled: false };
  const batch3 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: negativeCallId, name: queryRevisionToolName, arguments: JSON.stringify(negativeArgs) }],
    signal: new AbortController().signal
  });
  const hit3 = batch3.results.find((entry) => entry.callId === negativeCallId);
  assert.ok(hit3, 'negative tool call result is missing');
  const item3 = hit3.result;
  assert.equal(item3.isError, false, item3.error?.message);
  assert.equal(item3.value.decision.action, 'none');
  assert.equal(item3.value.decision.reason, 'intervention-disabled');
  assert.equal(item3.value.state.searches.length, 1);
  assert.equal(item3.value.state.pendingRequest, null);
}
