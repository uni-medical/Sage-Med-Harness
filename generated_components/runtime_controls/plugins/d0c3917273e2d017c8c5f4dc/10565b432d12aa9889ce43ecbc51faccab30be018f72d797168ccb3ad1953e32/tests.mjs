// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  DEFAULT_SESSION_KEY,
  normalizeSessionKey,
  computePrunedContext,
  renderPrunedContext,
  sessionIdFromAssembleCtx,
  createHistoryContextStore
} from './index.mjs';

const HISTORY_START = '[medDedupeHistoryImages history start]';
const HISTORY_END = '[medDedupeHistoryImages history end]';
const CURRENT_START = '[medDedupeHistoryImages current images start]';
const CURRENT_END = '[medDedupeHistoryImages current images end]';

function extractBlockWith(assertApi, text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assertApi.ok(start >= 0, `missing marker ${startMarker}`);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assertApi.ok(end > start, `missing marker ${endMarker}`);
  return text.slice(start + startMarker.length, end);
}

function inspectRendered(computed) {
  const rendered = renderPrunedContext(computed);
  return {
    rendered,
    historyBlock: extractBlockWith(assert, rendered, HISTORY_START, HISTORY_END),
    currentBlock: extractBlockWith(assert, rendered, CURRENT_START, CURRENT_END)
  };
}

test('plugin metadata', () => {
  assert.equal(name, 'med-dedupe-history-images');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('positive', () => {
  const duplicate = 'ENC_DUP_POS_7f31';
  const oldOnly = 'ENC_OLD_POS_2a94';
  const currentOnly = 'ENC_CUR_POS_8b55';
  const history = [
    { role: 'user', text: 'previous question text', images: [duplicate, oldOnly] },
    { role: 'model', text: 'previous answer text' }
  ];
  const result = computePrunedContext({
    history,
    currentQuestionImages: [duplicate, currentOnly],
    isPathChatPlus: true,
    memoryRequiresPrune: true,
    controlEnabled: true
  });
  assert.equal(result.applied, true);
  assert.equal(result.removedCount, 1);
  assert.deepEqual(result.history, [
    { role: 'user', text: 'previous question text', images: [oldOnly] },
    { role: 'model', text: 'previous answer text' }
  ]);
  assert.deepEqual(result.currentQuestionImages, [duplicate, currentOnly]);
  const rendered = inspectRendered(result);
  assert.ok(!rendered.historyBlock.includes(duplicate), 'duplicate historical image must be removed');
  assert.ok(rendered.historyBlock.includes(oldOnly), 'non-duplicate historical image must remain');
  assert.ok(rendered.historyBlock.includes('previous question text'), 'question text must remain');
  assert.ok(rendered.historyBlock.includes('previous answer text'), 'answer text must remain');
  assert.ok(rendered.currentBlock.includes(duplicate), 'current question duplicate image must remain');
  assert.ok(rendered.currentBlock.includes(currentOnly), 'current question other image must remain');
  assert.deepEqual(history[0].images, [duplicate, oldOnly], 'input history must not be mutated');
});

test('negative', () => {
  const duplicate = 'ENC_DUP_NEG_4c17';
  const oldOnly = 'ENC_OLD_NEG_9e20';
  const currentOnly = 'ENC_CUR_NEG_1d66';
  const makeInput = () => ({
    history: [
      { role: 'user', text: 'previous question text', images: [duplicate, oldOnly] },
      { role: 'model', text: 'previous answer text' }
    ],
    currentQuestionImages: [duplicate, currentOnly],
    isPathChatPlus: true,
    memoryRequiresPrune: true,
    controlEnabled: true
  });
  const expectedHistory = [
    { role: 'user', text: 'previous question text', images: [duplicate, oldOnly] },
    { role: 'model', text: 'previous answer text' }
  ];
  const variants = [
    { label: 'isPathChatPlus false', make: () => ({ ...makeInput(), isPathChatPlus: false }) },
    { label: 'memoryRequiresPrune false', make: () => ({ ...makeInput(), memoryRequiresPrune: false }) },
    { label: 'controlEnabled false', make: () => ({ ...makeInput(), controlEnabled: false }) }
  ];
  for (const variant of variants) {
    const result = computePrunedContext(variant.make());
    assert.equal(result.applied, false, variant.label);
    assert.equal(result.removedCount, 0, variant.label);
    assert.deepEqual(result.history, expectedHistory, variant.label);
    const rendered = inspectRendered(result);
    assert.ok(rendered.historyBlock.includes(duplicate), `${variant.label}: duplicate historical image must remain`);
    assert.ok(rendered.historyBlock.includes(oldOnly), variant.label);
    assert.ok(rendered.historyBlock.includes('previous question text'), variant.label);
    assert.ok(rendered.historyBlock.includes('previous answer text'), variant.label);
    assert.ok(rendered.currentBlock.includes(duplicate), variant.label);
    assert.ok(rendered.currentBlock.includes(currentOnly), variant.label);
  }
  const noDuplicateInput = makeInput();
  noDuplicateInput.history[0].images = [oldOnly];
  const noDuplicateResult = computePrunedContext(noDuplicateInput);
  assert.equal(noDuplicateResult.applied, false);
  assert.equal(noDuplicateResult.removedCount, 0);
  assert.deepEqual(noDuplicateResult.history[0].images, [oldOnly]);
});

test('prunes every duplicate occurrence and preserves text and extra fields', () => {
  const duplicate = 'ENC_DUP_MULTI_5b72';
  const history = [
    { role: 'user', text: 'one', images: [duplicate, 'ENC_A', duplicate], meta: { id: 'm1' } },
    { role: 'model', text: 'two', meta: { id: 'm2' } },
    { role: 'user', text: 'three', images: [duplicate] }
  ];
  const result = computePrunedContext({
    history,
    currentQuestionImages: [duplicate],
    isPathChatPlus: true,
    memoryRequiresPrune: true
  });
  assert.equal(result.applied, true);
  assert.equal(result.removedCount, 3);
  assert.deepEqual(result.history, [
    { role: 'user', text: 'one', images: ['ENC_A'], meta: { id: 'm1' } },
    { role: 'model', text: 'two', meta: { id: 'm2' } },
    { role: 'user', text: 'three', images: [] }
  ]);
  assert.deepEqual(history[0].images, [duplicate, 'ENC_A', duplicate]);
  assert.equal(history[2].images.length, 1);
});

test('rejects missing trigger flags and malformed inputs', () => {
  const history = [{ role: 'user', text: 'q' }];
  const base = { history, currentQuestionImages: ['ENC_X'], isPathChatPlus: true, memoryRequiresPrune: true };
  assert.throws(() => computePrunedContext({ ...base, isPathChatPlus: undefined }), /isPathChatPlus/);
  assert.throws(() => computePrunedContext({ ...base, memoryRequiresPrune: undefined }), /memoryRequiresPrune/);
  assert.throws(() => computePrunedContext({ ...base, memoryRequiresPrune: 'yes' }), /memoryRequiresPrune/);
  assert.throws(() => computePrunedContext({ history: 'no', currentQuestionImages: [], isPathChatPlus: true, memoryRequiresPrune: true }), /history/);
  assert.throws(() => computePrunedContext({ history: [{ role: 'user', images: [42] }], currentQuestionImages: [], isPathChatPlus: true, memoryRequiresPrune: true }), /images/);
  assert.throws(() => computePrunedContext({ history, currentQuestionImages: [''], isPathChatPlus: true, memoryRequiresPrune: true }), /currentQuestionImages/);
  assert.throws(() => computePrunedContext({ ...base, controlEnabled: 'false' }), /controlEnabled/);
  assert.throws(() => computePrunedContext({ ...base, currentQuestionImages: 'no' }), /currentQuestionImages/);
});

test('isolates session state and clears explicitly', () => {
  const store = createHistoryContextStore({ controlEnabled: true });
  const duplicate = 'ENC_DUP_STORE_6a43';
  const positive = store.update({
    sessionId: 'session-A',
    history: [{ role: 'user', text: 'A', images: [duplicate] }],
    currentQuestionImages: [duplicate],
    isPathChatPlus: true,
    memoryRequiresPrune: true
  });
  assert.equal(positive.applied, true);
  const negative = store.update({
    sessionId: 'session-B',
    history: [{ role: 'user', text: 'B', images: [duplicate] }],
    currentQuestionImages: [duplicate],
    isPathChatPlus: false,
    memoryRequiresPrune: true
  });
  assert.equal(negative.applied, false);
  assert.equal(store.get({ sessionId: 'session-A' }).applied, true);
  assert.equal(store.get({ sessionId: 'session-A' }).history[0].images.length, 0);
  assert.equal(store.get({ sessionId: 'session-B' }).applied, false);
  assert.equal(store.get({ sessionId: 'session-B' }).history[0].images.length, 1);
  assert.equal(store.get({ sessionId: 'session-C' }), null);
  const defaultEntry = store.update({
    history: [{ role: 'user', text: 'D', images: [duplicate] }],
    currentQuestionImages: [duplicate],
    isPathChatPlus: true,
    memoryRequiresPrune: true
  });
  assert.equal(defaultEntry.applied, true);
  assert.equal(store.get({}).applied, true);
  store.clear({ sessionId: 'session-A' });
  assert.equal(store.get({ sessionId: 'session-A' }), null);
  assert.ok(store.get({ sessionId: 'session-B' }) !== null);
  assert.ok(store.get({}) !== null);
  store.clear({});
  assert.equal(store.get({}), null);
  store.clearAll();
  assert.equal(store.size(), 0);
});

test('maps assembly session key and validates session ids', () => {
  assert.equal(normalizeSessionKey(null), DEFAULT_SESSION_KEY);
  assert.equal(normalizeSessionKey(undefined), DEFAULT_SESSION_KEY);
  assert.equal(normalizeSessionKey('case-1'), 'case-1');
  assert.throws(() => normalizeSessionKey(''), /sessionId/);
  assert.equal(sessionIdFromAssembleCtx({ sessionId: 's1' }), 's1');
  assert.equal(sessionIdFromAssembleCtx({ session: { id: 's2' } }), 's2');
  assert.equal(sessionIdFromAssembleCtx({ agent: { session: { id: 's3' } } }), 's3');
  assert.equal(sessionIdFromAssembleCtx(null), null);
  assert.equal(sessionIdFromAssembleCtx({}), null);
});

export async function runtimeCheck(ctx, assert) {
  const uniqueId = String(globalThis.crypto.randomUUID());
  const service = await ctx.reflect.get('medDedupeHistoryImages');
  assert.ok(service && typeof service.update === 'function' && typeof service.clear === 'function', 'medDedupeHistoryImages service must be registered');
  const duplicateImage = `ENC_DUP_${uniqueId}`;
  const historyOnlyImage = `ENC_HIST_${uniqueId}`;
  const currentOnlyImage = `ENC_CURR_${uniqueId}`;
  const questionText = `QUESTION_TEXT_${uniqueId}`;
  const answerText = `ANSWER_TEXT_${uniqueId}`;
  const history = [
    { role: 'user', text: questionText, images: [duplicateImage, historyOnlyImage] },
    { role: 'model', text: answerText, images: [] }
  ];
  const currentQuestionImages = [duplicateImage, currentOnlyImage];
  try {
    service.clear({});
    service.update({ history, currentQuestionImages, isPathChatPlus: true, memoryRequiresPrune: true });
    const positive = JSON.stringify(await ctx.systemPrompt.assemble({}));
    const positiveHistory = extractBlockWith(assert, positive, HISTORY_START, HISTORY_END);
    const positiveCurrent = extractBlockWith(assert, positive, CURRENT_START, CURRENT_END);
    assert.ok(positiveHistory.includes(questionText), 'positive: question text must remain in history');
    assert.ok(positiveHistory.includes(answerText), 'positive: answer text must remain in history');
    assert.ok(positiveHistory.includes(historyOnlyImage), 'positive: non-duplicate historical image must remain');
    assert.ok(!positiveHistory.includes(duplicateImage), 'positive: duplicate historical image must be pruned from history');
    assert.ok(positiveCurrent.includes(duplicateImage), 'positive: current question duplicate image must remain');
    assert.ok(positiveCurrent.includes(currentOnlyImage), 'positive: current question other image must remain');
    service.update({ history, currentQuestionImages, isPathChatPlus: false, memoryRequiresPrune: true });
    const negativePath = JSON.stringify(await ctx.systemPrompt.assemble({}));
    const negativePathHistory = extractBlockWith(assert, negativePath, HISTORY_START, HISTORY_END);
    assert.ok(negativePathHistory.includes(duplicateImage), 'negative: non-PathChat+ must keep duplicate historical image');
    assert.ok(negativePathHistory.includes(historyOnlyImage), 'negative: non-PathChat+ must keep other historical images');
    assert.ok(negativePathHistory.includes(questionText), 'negative: question text must remain');
    service.update({ history, currentQuestionImages, isPathChatPlus: true, memoryRequiresPrune: false });
    const negativeMemory = JSON.stringify(await ctx.systemPrompt.assemble({}));
    const negativeMemoryHistory = extractBlockWith(assert, negativeMemory, HISTORY_START, HISTORY_END);
    const negativeMemoryCurrent = extractBlockWith(assert, negativeMemory, CURRENT_START, CURRENT_END);
    assert.ok(negativeMemoryHistory.includes(duplicateImage), 'negative: no memory prune requirement must keep duplicate historical image');
    assert.ok(negativeMemoryCurrent.includes(duplicateImage), 'negative: current question image must remain');
    assert.ok(negativeMemoryCurrent.includes(currentOnlyImage), 'negative: current question other image must remain');
  } finally {
    try {
      service.clear({});
    } catch (_error) {}
  }
}
