// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createScopeState,
  normalizeFinding,
  normalizeGuidelines,
  hashedEmbed,
  cosinSimilarity,
  denseRetrieve,
  appendFinding,
  prepareReview,
  renderReviewContext,
  scopeFromAgent,
  scopeFromAssemble
} from './index.mjs';

const { deepStrictEqual: deepEqual, ok, equal, throws } = assert;

test('positive', () => {
  const marker = 'finding-marker-alpha';
  let state = createScopeState();
  state = appendFinding(state, { code: 'MISSING_FIELD', detail: marker });
  state = prepareReview(state, {
    caseText: 'case alpha missing beta measurement',
    draftResponse: 'draft gamma',
    guidelines: [{ id: 'guide-alpha', text: 'alpha requires measuring beta' }],
    topK: 1,
    minScore: 0
  });
  const contextText = renderReviewContext(state, { disabled: false });
  ok(contextText.includes(marker), contextText);
  ok(contextText.includes('alpha requires measuring beta'), contextText);
  ok(contextText.includes('ETHOS review context'), contextText);
  equal(state.retrieved.length, 1);
  equal(state.retrieved[0].id, 'guide-alpha');
});

test('negative', () => {
  const marker = 'finding-marker-alpha';
  let state = createScopeState();
  state = appendFinding(state, { code: 'MISSING_FIELD', detail: marker });
  state = prepareReview(state, {
    caseText: 'case alpha missing beta measurement',
    draftResponse: 'draft gamma',
    guidelines: [{ id: 'guide-alpha', text: 'alpha requires measuring beta' }],
    topK: 1,
    minScore: 0
  });
  const baseline = renderReviewContext(state, { disabled: true });
  equal(baseline, '');
  equal(state.reviewActive, true);
  equal(state.findings.length, 1);
});

test('dense retrieval ranks, limits, and filters', () => {
  const guides = [
    { id: 'g-alpha', text: 'alpha requires measuring beta and documenting therapy' },
    { id: 'g-delta', text: 'delta consent has no matching terms' }
  ];
  const hit = denseRetrieve('case alpha with beta measurement', guides, 1, 0);
  deepEqual(hit.map(item => item.id), ['g-alpha']);
  deepEqual(denseRetrieve('case alpha with beta measurement', guides, 0, 0), []);
  deepEqual(denseRetrieve('', guides, 1, 0), []);
  deepEqual(denseRetrieve('alpha beta', [], 1, 0), []);
  deepEqual(denseRetrieve('case alpha with beta measurement', guides, 1, 2), []);
});

test('hashed embedding and cosine validation', () => {
  const v = hashedEmbed('alpha beta', 128);
  equal(v.length, 128);
  const norm = Math.sqrt(v.reduce((sum, value) => sum + value * value, 0));
  ok(Math.abs(norm - 1) < 1e-9);
  ok(hashedEmbed('', 128).every(value => value === 0));
  ok(cosinSimilarity(v, v) > 0.999);
  throws(() => cosinSimilarity(v, hashedEmbed('alpha', 64)));
  throws(() => hashedEmbed(42));
  throws(() => hashedEmbed('alpha', 0));
});

test('state transitions, input parsing, and scope isolation', () => {
  const initial = createScopeState();
  const fromJson = appendFinding(initial, '{"code":"MISSING_FIELD","detail":"json"}');
  equal(initial.findings.length, 0);
  equal(fromJson.findings.length, 1);
  equal(fromJson.findings[0].code, 'MISSING_FIELD');
  equal(renderReviewContext(fromJson), '');
  throws(() => normalizeFinding(null));
  throws(() => normalizeFinding('not json'));
  throws(() => normalizeGuidelines('not array'));
  throws(() => normalizeGuidelines(['']));
  throws(() => denseRetrieve(42, ['alpha']));
  throws(() => denseRetrieve('alpha', ['alpha'], -1));
  throws(() => prepareReview(initial, { caseText: '   ' }));
  throws(() => appendFinding({}, { ok: true }));
  equal(scopeFromAgent(undefined), 'scope:default');
  equal(scopeFromAgent({ session: { id: 'session-a' } }), 'session:session-a');
  equal(scopeFromAgent({ session: 'session-b' }), 'session:session-b');
  equal(scopeFromAgent({ sessionId: 'session-c' }), 'session:session-c');
  equal(scopeFromAssemble({ agent: { session: { id: 'session-a' } } }), 'session:session-a');
  equal(scopeFromAssemble({ session: { id: 'session-b' } }), 'session:session-b');
  equal(scopeFromAssemble({}), 'scope:default');
});

test('plugin contract exports', () => {
  equal(name, 'ethos-ctx-memory');
  deepEqual(inject, ['systemPrompt', 'tools']);
});

function assembleText(assembled) {
  return JSON.stringify({
    sections: assembled?.sections ?? [],
    contexts: assembled?.contexts ?? [],
    variables: assembled?.variables ?? []
  });
}

export async function runtimeCheck(ctx, assert) {
  const unique = 'ethos-ctx-probe-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  const findingMarker = 'finding-marker-' + unique;
  const callTool = async (toolName, input, suffix) => {
    const callId = unique + '-' + suffix;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch?.results?.find(result => result.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const cleanup = async () => {
    try {
      const callId = unique + '-cleanup';
      await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: 'ethosCtxMemoryClear', arguments: '{}' }],
        signal: new AbortController().signal
      });
    } catch (error) {
    }
  };
  try {
    const clearStart = await callTool('ethosCtxMemoryClear', {}, 'clear-start');
    assert.equal(clearStart.ok, true);
    const before = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(before.includes(findingMarker), false);
    const recorded = await callTool('ethosCtxMemoryRecordFinding', {
      finding: { code: 'MISSING_FIELD', detail: findingMarker }
    }, 'record');
    assert.equal(recorded.ok, true);
    assert.equal(recorded.findingCount, 1);
    const afterRecord = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterRecord.includes(findingMarker), false);
    const prepared = await callTool('ethosCtxMemoryPrepareReview', {
      caseText: 'case alpha missing beta ' + unique,
      draftResponse: 'draft gamma'
    }, 'prepare');
    assert.equal(prepared.ok, true);
    assert.equal(prepared.findingCount, 1);
    assert.ok(typeof prepared.context === 'string' && prepared.context.includes(findingMarker));
    const after = assembleText(await ctx.systemPrompt.assemble({}));
    assert.ok(after.includes(findingMarker), after);
    assert.ok(after.includes('ETHOS review context'), after);
    assert.equal(before === after, false);
    const clearEnd = await callTool('ethosCtxMemoryClear', {}, 'clear-end');
    assert.equal(clearEnd.ok, true);
    const afterClear = assembleText(await ctx.systemPrompt.assemble({}));
    assert.equal(afterClear.includes(findingMarker), false);
    assert.equal(afterClear.includes('ETHOS review context'), false);
  } finally {
    await cleanup();
  }
}
