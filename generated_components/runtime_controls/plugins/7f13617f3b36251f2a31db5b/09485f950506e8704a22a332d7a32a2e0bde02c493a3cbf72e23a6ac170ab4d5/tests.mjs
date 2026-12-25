// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialState,
  setControlEnabled,
  processRecommendationPage,
  paginate,
  renderPoolsPrompt
} from './index.mjs';

const baseItems = [
  { id: 'c1', vocabulary: 'RxNorm', label: 'cross-vocabulary drug' },
  { id: 'c2', vocabulary: 'LOINC', label: 'target-vocabulary measurement' },
  { id: 'c3', vocabulary: 'SNOMED', label: 'another cross-vocabulary concept' }
];

function eventForPage(pageIndex, relevantIds, overrides = {}) {
  return {
    items: baseItems,
    pageSize: 2,
    pageIndex,
    relevantIds,
    targetVocabularies: ['LOINC'],
    mergeKey: 'id',
    onDuplicate: 'keep-existing',
    evictKeys: [],
    stopAfterPage: false,
    ...overrides
  };
}

test('positive', () => {
  const enabledState = setControlEnabled(createInitialState(), true);
  const first = processRecommendationPage(enabledState, eventForPage(0, ['c1', 'c2']));
  assert.equal(first.accepted, true, first.reason);
  assert.deepEqual(first.page.itemIds, ['c1', 'c2'], 'page 0 ids');
  assert.deepEqual(first.state.seedPool.map((c) => c.id), ['c1', 'c2'], 'seed after page 0');
  assert.deepEqual(first.state.candidatePool.map((c) => c.id), ['c2'], 'candidate after page 0');

  const second = processRecommendationPage(first.state, eventForPage(1, ['c3']));
  assert.equal(second.accepted, true, second.reason);
  assert.deepEqual(second.page.itemIds, ['c3'], 'page 1 ids');
  assert.deepEqual(second.state.seedPool.map((c) => c.id), ['c1', 'c2', 'c3'], 'seed accumulates cross-vocabulary concepts');
  assert.deepEqual(second.state.candidatePool.map((c) => c.id), ['c2'], 'candidate stays restricted to target vocabulary');

  const prompt = renderPoolsPrompt(second.state);
  assert.ok(prompt.includes('c1'), 'cross-vocabulary seed appears in prompt');
  assert.ok(prompt.includes('c2'), 'target candidate appears in prompt');
  assert.ok(prompt.includes('c3'), 'second-page cross-vocabulary seed appears in prompt');
});

test('negative', () => {
  const disabledState = createInitialState();
  const outcome = processRecommendationPage(disabledState, eventForPage(0, ['c1', 'c2']));
  assert.equal(outcome.accepted, false);
  assert.equal(outcome.reason, 'disabled');
  assert.equal(outcome.page, null);
  assert.deepEqual(outcome.state.seedPool, []);
  assert.deepEqual(outcome.state.candidatePool, []);
  assert.equal(renderPoolsPrompt(outcome.state), '');
});

test('explicit page size and out-of-range pages', () => {
  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 0), [1, 2]);
  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 2), [5]);
  assert.deepEqual(paginate([], 3, 0), []);
  let threw = false;
  try {
    paginate([1, 2, 3], 2, 2);
  } catch (error) {
    threw = error instanceof RangeError;
  }
  assert.equal(threw, true);
});

test('missing explicit parameters reject instead of defaulting', () => {
  const state = setControlEnabled(createInitialState(), true);
  const noPageSize = processRecommendationPage(state, eventForPage(0, ['c1'], { pageSize: undefined }));
  assert.equal(noPageSize.accepted, false);
  assert.equal(noPageSize.reason, 'missing-or-invalid-page-size');
  assert.deepEqual(noPageSize.missing, ['pageSize']);
  assert.deepEqual(noPageSize.state.seedPool, []);

  const noVocabulary = processRecommendationPage(state, eventForPage(0, ['c1'], { targetVocabularies: undefined }));
  assert.equal(noVocabulary.accepted, false);
  assert.equal(noVocabulary.reason, 'missing-targetVocabularies');

  const noStop = processRecommendationPage(state, eventForPage(0, ['c1'], { stopAfterPage: undefined }));
  assert.equal(noStop.accepted, false);
  assert.equal(noStop.reason, 'missing-or-invalid-stopAfterPage');

  const badMerge = processRecommendationPage(state, eventForPage(0, ['c1'], { mergeKey: '' }));
  assert.equal(badMerge.accepted, false);
  assert.equal(badMerge.reason, 'missing-or-invalid-mergeKey');
});

test('candidate membership follows explicit target vocabulary only', () => {
  const state = setControlEnabled(createInitialState(), true);
  const outcome = processRecommendationPage(state, {
    items: [
      { id: 'x', vocabulary: 'LOINC', label: 'target nonrelevant' },
      { id: 'y', vocabulary: 'RxNorm', label: 'cross relevant' }
    ],
    pageSize: 2,
    pageIndex: 0,
    relevantIds: ['y'],
    targetVocabularies: ['LOINC'],
    mergeKey: 'id',
    onDuplicate: 'keep-existing',
    evictKeys: [],
    stopAfterPage: false
  });
  assert.equal(outcome.accepted, true, outcome.reason);
  assert.deepEqual(outcome.state.seedPool.map((c) => c.id), ['y']);
  assert.deepEqual(outcome.state.candidatePool.map((c) => c.id), ['x']);
});

test('explicit merge and eviction rules are applied', () => {
  const state = setControlEnabled(createInitialState(), true);
  const first = processRecommendationPage(state, eventForPage(0, ['c1', 'c2']));
  const second = processRecommendationPage(first.state, {
    items: [
      { id: 'c2', vocabulary: 'LOINC', label: 'replaced measurement' },
      { id: 'c4', vocabulary: 'LOINC', label: 'new measurement' }
    ],
    pageSize: 2,
    pageIndex: 0,
    relevantIds: ['c2'],
    targetVocabularies: ['LOINC'],
    mergeKey: 'id',
    onDuplicate: 'replace-existing',
    evictKeys: ['c1'],
    stopAfterPage: false
  });
  assert.equal(second.accepted, true, second.reason);
  assert.deepEqual(second.state.seedPool.map((c) => c.id), ['c2'], 'c1 evicted and c2 replaced');
  assert.equal(second.state.seedPool[0].label, 'replaced measurement');
  assert.deepEqual(second.state.candidatePool.map((c) => c.id), ['c2', 'c4'], 'new target concept added');

  const keep = processRecommendationPage(second.state, {
    items: [{ id: 'c4', vocabulary: 'LOINC', label: 'ignored duplicate' }],
    pageSize: 1,
    pageIndex: 0,
    relevantIds: [],
    targetVocabularies: ['LOINC'],
    mergeKey: 'id',
    onDuplicate: 'keep-existing',
    evictKeys: [],
    stopAfterPage: false
  });
  assert.equal(keep.accepted, true, keep.reason);
  assert.equal(keep.state.candidatePool.find((c) => c.id === 'c4').label, 'new measurement');
});

test('explicit stop signal blocks later pages', () => {
  const state = setControlEnabled(createInitialState(), true);
  const first = processRecommendationPage(state, eventForPage(0, ['c1'], { stopAfterPage: true }));
  assert.equal(first.accepted, true, first.reason);
  assert.equal(first.state.stopped, true);
  const later = processRecommendationPage(first.state, eventForPage(1, ['c3']));
  assert.equal(later.accepted, false);
  assert.equal(later.reason, 'stopped');
  assert.deepEqual(later.state.seedPool.map((c) => c.id), ['c1']);
});

function collectText(value, chunks, depth) {
  if (depth > 6) return;
  if (typeof value === 'string') {
    chunks.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, chunks, depth + 1);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      if (key === 'name' || key === 'id') continue;
      collectText(value[key], chunks, depth + 1);
    }
  }
}

function assembledText(result) {
  const chunks = [];
  collectText(result?.sections, chunks, 0);
  collectText(result?.contexts, chunks, 0);
  return chunks.join('\n');
}

export async function runtimeCheck(ctx, assertHost) {
  let seq = 0;
  const call = async (args) => {
    seq += 1;
    const id = 'rc-omop-' + Date.now().toString(36) + '-' + seq;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: 'omopPaginationControl', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((result) => result.callId === id);
    assertHost.ok(hit, 'tool result found');
    const item = hit.result;
    assertHost.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const mark = 'rc' + Date.now().toString(36) + 'x' + (++seq).toString(36);
  const crossId = mark + '-cross';
  const targetId = mark + '-target';
  const outsideId = mark + '-outside';
  const items = [
    { id: crossId, vocabulary: 'RxNorm', label: 'synthetic cross concept' },
    { id: targetId, vocabulary: 'LOINC', label: 'synthetic target concept' },
    { id: outsideId, vocabulary: 'SNOMED', label: 'synthetic outside concept' }
  ];

  try {
    await call({ action: 'reset' });
    await call({ action: 'disable' });
    const negative = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 0,
      relevantIds: [crossId, targetId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assertHost.equal(negative.accepted, false);
    assertHost.equal(negative.reason, 'disabled');
    const negativeInspect = await call({ action: 'inspect' });
    assertHost.equal(negativeInspect.seedPool.length, 0);
    assertHost.equal(negativeInspect.candidatePool.length, 0);
    const negativePrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assertHost.ok(!negativePrompt.includes(crossId), 'disabled control must not expose a seed context');

    await call({ action: 'reset' });
    const enabled = await call({ action: 'enable' });
    assertHost.equal(enabled.controlEnabled, true);
    const positive = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 0,
      relevantIds: [crossId, targetId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assertHost.equal(positive.accepted, true, positive.reason);
    assertHost.equal(positive.page.itemIds.length, 2);
    assertHost.equal(positive.page.itemIds[0], crossId);
    assertHost.equal(positive.seedPool.some((c) => c.id === crossId), true);
    assertHost.equal(positive.candidatePool.some((c) => c.id === crossId), false);
    assertHost.equal(positive.candidatePool.some((c) => c.id === targetId), true);
    const positivePrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assertHost.ok(positivePrompt.includes(crossId), 'enabled seed pool must appear in the system prompt context');
    assertHost.ok(positivePrompt.includes('seed-pool'), 'pool marker appears in prompt context');

    const second = await call({
      action: 'processPage',
      items,
      pageSize: 2,
      pageIndex: 1,
      relevantIds: [outsideId],
      targetVocabularies: ['LOINC'],
      mergeKey: 'id',
      onDuplicate: 'keep-existing',
      evictKeys: [],
      stopAfterPage: false
    });
    assertHost.equal(second.accepted, true, second.reason);
    assertHost.equal(second.page.itemIds.length, 1);
    assertHost.equal(second.page.itemIds[0], outsideId);
    assertHost.equal(second.seedPool.some((c) => c.id === crossId), true);
    assertHost.equal(second.seedPool.some((c) => c.id === outsideId), true);
    assertHost.equal(second.candidatePool.every((c) => c.vocabulary === 'LOINC'), true);
    const secondPrompt = assembledText(await ctx.systemPrompt.assemble({}));
    assertHost.ok(secondPrompt.includes(outsideId), 'second-page cross-vocabulary seed appears in prompt context');
  } finally {
    try {
      await call({ action: 'reset' });
    } catch (_error) {}
  }
}
