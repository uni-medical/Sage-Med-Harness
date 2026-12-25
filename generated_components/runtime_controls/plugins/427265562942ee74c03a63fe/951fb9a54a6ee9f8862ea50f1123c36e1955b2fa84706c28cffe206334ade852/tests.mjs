// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  toolName,
  resolveScope,
  validateSubmission,
  buildEvidenceReport,
  storeReport,
  renderContextText
} from './index.mjs';

function sampleSubmission() {
  return {
    query: 'synthetic task x',
    hypothesis: 'candidate y',
    subQuestions: ['q-one', 'q-two'],
    retrieved: [
      { subQuestion: 'q-one', documents: [{ excerpt: 'alpha-evidence', source: 'source-1' }] },
      { subQuestion: 'q-two', documents: [{ content: 'beta-evidence', title: 'document-2' }, { excerpt: '   ', source: 'empty-doc' }] }
    ]
  };
}

function collectText(value, seen = new Set()) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return `${value}\n`;
  if (typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  let output = '';
  for (const key of Object.keys(value)) output += collectText(value[key], seen);
  return output;
}

test('positive', () => {
  const state = new Map();
  const result = storeReport(state, 'scope-positive', sampleSubmission());
  assert.equal(result.ok, true, result.reason);
  const text = renderContextText(state, 'scope-positive');
  assert.ok(text.includes('synthetic task x'));
  assert.ok(text.includes('candidate y'));
  assert.ok(text.includes('q-one'));
  assert.ok(text.includes('alpha-evidence'));
  assert.ok(text.includes('source: source-1'));
  assert.ok(text.includes('q-two'));
  assert.ok(text.includes('beta-evidence'));
  assert.ok(text.includes('title: document-2'));
  assert.equal(text.includes('empty-doc'), false, 'empty document must be filtered out');
});

test('negative', () => {
  const state = new Map();
  assert.equal(renderContextText(state, 'scope-negative'), '', 'no report should be injected before the mechanism runs');
  const invalid = sampleSubmission();
  invalid.retrieved = [{ subQuestion: 'q-one', documents: [{ excerpt: 'alpha-evidence' }] }];
  const result = storeReport(state, 'scope-negative', invalid);
  assert.equal(result.ok, false);
  assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
  assert.equal(renderContextText(state, 'scope-negative'), '', 'rejected retrieval must not inject Ri');
});

test('session state isolation', () => {
  const state = new Map();
  const result = storeReport(state, 'scope-a', sampleSubmission());
  assert.equal(result.ok, true, result.reason);
  const a = renderContextText(state, 'scope-a');
  const b = renderContextText(state, 'scope-b');
  assert.ok(a.includes('alpha-evidence'));
  assert.equal(b, '');
});

test('updated Qi replaces Ri', () => {
  const state = new Map();
  const first = storeReport(state, 'scope-update', sampleSubmission());
  assert.equal(first.ok, true, first.reason);
  const firstText = renderContextText(state, 'scope-update');
  assert.ok(firstText.includes('q-one'));
  const updated = {
    query: 'synthetic task x',
    hypothesis: 'candidate y',
    subQuestions: ['q-new'],
    retrieved: [{ subQuestion: 'q-new', documents: [{ text: 'gamma-evidence', source: 'source-3' }] }]
  };
  const second = storeReport(state, 'scope-update', updated);
  assert.equal(second.ok, true, second.reason);
  const secondText = renderContextText(state, 'scope-update');
  assert.ok(secondText.includes('q-new'));
  assert.ok(secondText.includes('gamma-evidence'));
  assert.ok(secondText.includes('source: source-3'));
  assert.equal(secondText.includes('q-one'), false);
  assert.equal(secondText.includes('alpha-evidence'), false);
  assert.equal(state.size, 1);
});

test('invalid update preserves current Ri', () => {
  const state = new Map();
  const first = storeReport(state, 'scope-preserve', sampleSubmission());
  assert.equal(first.ok, true, first.reason);
  const before = renderContextText(state, 'scope-preserve');
  const invalid = sampleSubmission();
  invalid.retrieved = invalid.retrieved.slice(0, 1);
  const result = storeReport(state, 'scope-preserve', invalid);
  assert.equal(result.ok, false);
  assert.equal(renderContextText(state, 'scope-preserve'), before);
});

test('empty document content boundary', () => {
  const state = new Map();
  const empty = {
    query: 'synthetic task x',
    hypothesis: 'candidate y',
    subQuestions: ['q-only'],
    retrieved: [{ subQuestion: 'q-only', documents: [{ excerpt: '  ' }] }]
  };
  const result = storeReport(state, 'scope-empty', empty);
  assert.equal(result.ok, true, result.reason);
  const text = renderContextText(state, 'scope-empty');
  assert.ok(text.includes('q-only'));
  assert.ok(text.includes('no usable document content'));
});

test('validation boundaries', () => {
  assert.equal(validateSubmission(null).ok, false);
  const missingQuery = sampleSubmission();
  missingQuery.query = '  ';
  assert.equal(validateSubmission(missingQuery).ok, false);
  const emptyQi = sampleSubmission();
  emptyQi.subQuestions = [];
  assert.equal(validateSubmission(emptyQi).ok, false);
  const duplicate = sampleSubmission();
  duplicate.subQuestions = ['q-one', 'q-one'];
  duplicate.retrieved = [{ subQuestion: 'q-one', documents: [] }];
  assert.equal(validateSubmission(duplicate).ok, false);
  const missingOne = sampleSubmission();
  missingOne.retrieved = missingOne.retrieved.slice(0, 1);
  assert.equal(validateSubmission(missingOne).ok, false);
  assert.equal(validateSubmission(sampleSubmission()).ok, true);
  const extended = sampleSubmission();
  extended.retrieved.push({ subQuestion: 'q-extra', documents: [{ text: 'ignored' }] });
  assert.equal(validateSubmission(extended).ok, true);
});

test('scope resolution', () => {
  assert.equal(resolveScope({ sessionId: 's-1' }), 's-1');
  assert.equal(resolveScope({ agent: { session: { id: 's-2' } } }), 's-2');
  assert.equal(resolveScope({ session: { id: 's-3' }, agent: { session: { id: 's-2' } } }), 's-3');
  assert.equal(resolveScope({}), resolveScope(null));
});

test('plugin metadata', () => {
  assert.equal(name, 'medctx-evidence-memory');
  assert.ok(inject.includes('systemPrompt'));
  assert.ok(inject.includes('tools'));
  assert.equal(toolName, 'medctx-submit-evidence');
});

export async function runtimeCheck(ctx, assert) {
  const execute = async (callId, payload) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(payload) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, `missing tool result for ${callId}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const firstId = globalThis.crypto.randomUUID();
  const firstEvidence = `ctx-evidence-${firstId}`;
  const firstQ = `ctx-q-${firstId}`;
  const query = `synthetic-task-${firstId}`;
  const hypothesis = `candidate-${firstId}`;

  const baseline = collectText(await ctx.systemPrompt.assemble({}));
  assert.equal(baseline.includes(firstEvidence), false, 'before update, assembled prompt must not contain new evidence token');

  const firstValue = await execute(firstId, {
    query,
    hypothesis,
    subQuestions: [firstQ],
    retrieved: [{ subQuestion: firstQ, documents: [{ excerpt: firstEvidence, source: 'synthetic-source' }] }]
  });
  assert.equal(firstValue.updated, true, firstValue.reason);
  assert.ok(firstValue.report.includes(firstEvidence));

  const after = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(after.includes(firstEvidence), 'Ri was not injected into assembled prompt');
  assert.ok(after.includes(firstQ));
  assert.ok(after.includes(query));
  assert.ok(after.includes('source: synthetic-source'));

  const secondId = globalThis.crypto.randomUUID();
  const secondEvidence = `ctx-evidence-${secondId}`;
  const secondQ = `ctx-q-${secondId}`;
  const secondValue = await execute(secondId, {
    query,
    hypothesis,
    subQuestions: [secondQ],
    retrieved: [{ subQuestion: secondQ, documents: [{ text: secondEvidence, title: 'synthetic-title' }] }]
  });
  assert.equal(secondValue.updated, true, secondValue.reason);
  const afterSecond = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterSecond.includes(secondEvidence), 'updated Ri was not injected');
  assert.equal(afterSecond.includes(firstEvidence), false, 'old Ri should be replaced after Qi update');
  assert.equal(afterSecond.includes(firstQ), false, 'old subquestion should be replaced');

  const thirdId = globalThis.crypto.randomUUID();
  const missingQ = `ctx-missing-${thirdId}`;
  const rejected = await execute(thirdId, {
    query,
    hypothesis,
    subQuestions: [missingQ],
    retrieved: []
  });
  assert.equal(rejected.updated, false);
  assert.ok(typeof rejected.reason === 'string' && rejected.reason.length > 0);
  const afterRejected = collectText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterRejected.includes(secondEvidence), 'rejected update must preserve the previous Ri');
  assert.equal(afterRejected.includes(missingQ), false, 'rejected subquestion must not be injected');
}
