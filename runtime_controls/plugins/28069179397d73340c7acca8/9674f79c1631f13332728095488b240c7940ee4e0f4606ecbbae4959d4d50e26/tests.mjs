// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeVector,
  cosineSimilarity,
  topKSimilar,
  longitudinalHistory,
  collectPriorMedications,
  dedupeKey,
  trimToCapacity,
  renderDiagnosisContext,
  renderTreatmentContext,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'rareagents-dynamic-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeVector returns unit vector and does not mutate input', () => {
  const input = [3, 4];
  const out = normalizeVector(input);
  assert.deepEqual(input, [3, 4]);
  assert.ok(Math.abs(out[0] - 0.6) < 1e-12);
  assert.ok(Math.abs(out[1] - 0.8) < 1e-12);
});

test('normalizeVector rejects empty, zero and non-finite', () => {
  assert.throws(() => normalizeVector([]), RangeError);
  assert.throws(() => normalizeVector([0, 0]), RangeError);
  assert.throws(() => normalizeVector([1, NaN]), TypeError);
  assert.throws(() => normalizeVector('x'), TypeError);
});

test('cosineSimilarity known values', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-12);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1])) < 1e-12);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-12);
  assert.throws(() => cosineSimilarity([1, 0], [1]), RangeError);
  assert.throws(() => cosineSimilarity([0, 0], [1, 0]), RangeError);
});

test('topKSimilar orders by score desc and breaks ties by id', () => {
  const entries = [
    { id: 'b', vector: [1, 0], diagnosis: 'B' },
    { id: 'a', vector: [1, 0], diagnosis: 'A' },
    { id: 'c', vector: [0, 1], diagnosis: 'C' },
  ];
  const hits = topKSimilar([1, 0], entries, 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'a');
  assert.equal(hits[1].id, 'b');
  assert.ok(Math.abs(hits[0].score - 1) < 1e-12);
});

test('topKSimilar skips memories written without an embedding', () => {
  const entries = [
    { id: 'valid', vector: [1, 0], diagnosis: 'Valid case' },
    { id: 'decision-1', vector: null, label: 'R', diagnosis: 'A' },
  ];
  const hits = topKSimilar([1, 0], entries, 5);
  assert.deepEqual(hits.map((hit) => hit.id), ['valid']);
  assert.equal(topKSimilar([1, 0], [{ id: 'only-null', vector: null }], 5).length, 0);
});

test('topKSimilar hits expose flattened label and nested entry', () => {
  const hits = topKSimilar([1, 0], [{ id: 'c1', label: 'Brugada prior case', vector: [1, 0], diagnosis: 'Brugada syndrome' }], 1);
  assert.equal(hits[0].label, 'Brugada prior case');
  assert.equal(hits[0].entry.label, 'Brugada prior case');
  assert.equal(hits[0].entry.diagnosis, 'Brugada syndrome');
});

test('topKSimilar prefers an exact vector match over numerically tied near matches', () => {
  const query = [0.001, 1.0005];
  const hits = topKSimilar(query, [
    { id: 'aaa', label: 'R499', vector: [0.001, 1.000499] },
    { id: 'zzz', label: 'R500', vector: [0.001, 1.0005] },
  ], 2);
  assert.equal(hits[0].label, 'R500', 'exact match must outrank a near match whose cosine ties in double precision');
  assert.equal(hits[0].exact, true);
  assert.equal(hits[1].exact, false);
});

test('topKSimilar rejects bad k and dimension mismatch', () => {
  assert.throws(() => topKSimilar([1, 0], [], -1), RangeError);
  assert.throws(() => topKSimilar([1, 0], [{ id: 'x', vector: [1, 0, 0] }], 1), RangeError);
  assert.throws(() => topKSimilar([1, 0], [{ id: '', vector: [1, 0] }], 1), TypeError);
});

test('longitudinalHistory returns strictly prior visits', () => {
  const visits = [{ visitId: 'v1' }, { visitId: 'v2' }, { visitId: 'v3' }];
  assert.deepEqual(longitudinalHistory(visits, 1), []);
  assert.deepEqual(longitudinalHistory(visits, 2).map((v) => v.visitId), ['v1']);
  assert.deepEqual(longitudinalHistory(visits, 3).map((v) => v.visitId), ['v1', 'v2']);
  assert.deepEqual(longitudinalHistory(visits, 9).map((v) => v.visitId), ['v1', 'v2', 'v3']);
  assert.throws(() => longitudinalHistory(visits, 0), RangeError);
});

test('collectPriorMedications dedupes preserving first-seen order', () => {
  const visits = [
    { medications: ['Heparin', 'Aspirin'] },
    { medications: ['Aspirin', 'Insulin'] },
    {},
  ];
  assert.deepEqual(collectPriorMedications(visits), ['Heparin', 'Aspirin', 'Insulin']);
  assert.throws(() => collectPriorMedications([{ medications: [1] }]), TypeError);
});

test('dedupeKey and trimToCapacity', () => {
  assert.equal(dedupeKey('r', 'a'), 'r\u0000a');
  assert.throws(() => dedupeKey('', 'a'), TypeError);
  assert.deepEqual(trimToCapacity([1, 2, 3, 4], 2), [3, 4]);
  assert.deepEqual(trimToCapacity([1], 5), [1]);
  assert.throws(() => trimToCapacity([1], -1), RangeError);
});

test('renderDiagnosisContext truncates and handles empty', () => {
  assert.equal(renderDiagnosisContext([]), '');
  const hits = [{ id: 'x', score: 0.5, entry: { label: 'case-x', diagnosis: 'Brugada syndrome' } }];
  const text = renderDiagnosisContext(hits, 1000);
  assert.ok(text.includes('Brugada syndrome'));
  assert.ok(text.includes('0.5000'));
  const short = renderDiagnosisContext(hits, 10);
  assert.ok(short.length <= 10 + 20);
  assert.ok(short.includes('truncated'));
});

test('renderTreatmentContext renders visits and meds', () => {
  assert.equal(renderTreatmentContext([], []), '');
  const text = renderTreatmentContext([{ visitId: 'v1', diagnoses: ['D1'] }], ['Heparin'], 1000);
  assert.ok(text.includes('v1'));
  assert.ok(text.includes('Heparin'));
});

/* --------------------------- runtimeCheck --------------------------- */

const CONTEXT_NAME = 'rareagents-dynamic-memory:retrieved-memory';

function contextText(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : [];
  return contexts
    .filter((entry) => entry?.name === CONTEXT_NAME)
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .join('\n');
}

/**
 * 原生契约自检：在真实 DSH Profile 上使用宿主已安装的插件实例。
 * 不得再次调用 apply(ctx)，否则会重复注册同名 prompt context。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');

  const service = ctx.reflect.get('rareagents-dynamic-memory');
  assert.ok(
    service && typeof service === 'object',
    'apply() must expose the memory service through ctx.provide()',
  );
  for (const method of [
    'addCase', 'retrieveDiagnosis', 'addVisit', 'retrieveTreatment',
    'recordDecision', 'peekPending', 'clearPending', 'stats',
  ]) {
    assert.equal(typeof service[method], 'function', `memory service must provide ${method}()`);
  }

  const tag = globalThis.crypto.randomUUID().slice(0, 8);
  const diagNs = `selfcheck-diag-${tag}`;
  const txNs = `selfcheck-tx-${tag}`;
  const emptyNs = `selfcheck-empty-${tag}`;

  const initial = await ctx.systemPrompt.assemble({});
  const registered = (initial.contexts || []).filter((entry) => entry.name === CONTEXT_NAME);
  assert.equal(registered.length, 1, 'exactly one dynamic memory context must be registered');
  assert.equal(contextText(initial), '', 'fresh profile must start with empty dynamic memory context');

  // 空库检索：不注入任何记忆块。
  assert.deepEqual(service.retrieveDiagnosis(emptyNs, [1, 0]), []);
  assert.equal(contextText(await ctx.systemPrompt.assemble({})), '', 'empty retrieval must not inject a memory block');
  service.clearPending(emptyNs);

  // 诊断检索：Top-K、余弦排序与去重。
  assert.equal(service.addCase(diagNs, { id: 'c1', vector: [1, 0], label: 'case-1', diagnosis: 'Brugada syndrome' }), true);
  assert.equal(service.addCase(diagNs, { id: 'c2', vector: [0, 1], label: 'case-2', diagnosis: 'CPVT' }), true);
  assert.equal(
    service.addCase(diagNs, { id: 'c1', vector: [1, 0], label: 'case-1', diagnosis: 'Brugada syndrome' }),
    false,
    'duplicate (id, diagnosis) case must be rejected',
  );

  const hits = service.retrieveDiagnosis(diagNs, [1, 0]);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'c1');
  assert.equal(hits[0].score, 1);
  assert.equal(hits[0].label, 'case-1', 'hit must flatten label for direct display');
  assert.equal(hits[0].entry.diagnosis, 'Brugada syndrome');

  const diagText = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(diagText.startsWith('Retrieved long-term memory'), 'retrieved case must appear in assembled prompt');
  assert.ok(diagText.includes(`[${diagNs}] similar prior cases:`));
  assert.ok(diagText.includes('Brugada syndrome'));

  // 决策写回：带向量可被再次检索，重复 (R, A) 判重。
  assert.equal(service.recordDecision(diagNs, 'input-1', 'Brugada syndrome', { vector: [1, 0] }), true);
  assert.equal(service.recordDecision(diagNs, 'input-1', 'Brugada syndrome', { vector: [1, 0] }), false);
  const withDecision = service.retrieveDiagnosis(diagNs, [1, 0]);
  assert.ok(withDecision.some((hit) => hit.entry.label === 'input-1'), 'written decision must be retrievable');
  assert.ok(withDecision.some((hit) => hit.entry.label === 'case-1'), 'case must stay retrievable');

  // 无向量写回不得破坏既有病例检索。
  assert.equal(service.recordDecision(diagNs, 'input-2', 'CPVT'), true);
  const resilient = service.retrieveDiagnosis(diagNs, [1, 0]);
  assert.ok(resilient.every((hit) => hit.id !== undefined));
  assert.ok(resilient.some((hit) => hit.entry.label === 'case-1'), 'vectorless decision must not hide valid cases');
  service.clearPending(diagNs);

  // 纵向治疗检索：第 n 次只取前 n-1 次，既往用药去重。
  assert.equal(service.addVisit(txNs, 'p1', { visitId: 'v1', diagnoses: ['lymphoma'], medications: ['Methotrexate'] }), 1);
  assert.equal(service.addVisit(txNs, 'p1', { visitId: 'v2', diagnoses: ['epilepsy'], medications: ['Methotrexate', 'Levetiracetam'] }), 2);
  const { priorVisits, priorMeds } = service.retrieveTreatment(txNs, 'p1', 2);
  assert.equal(priorVisits.length, 1);
  assert.equal(priorVisits[0].visitId, 'v1');
  assert.deepEqual(priorMeds, ['Methotrexate']);

  const txText = contextText(await ctx.systemPrompt.assemble({}));
  assert.ok(txText.includes(`[${txNs}] longitudinal history:`));
  assert.ok(txText.includes('- v1: lymphoma'));
  assert.ok(!txText.includes('- v2:'), 'current visit must not be injected as history');
  assert.ok(!txText.includes('Brugada'), 'cleared diagnosis memory must not leak into treatment context');
  service.clearPending(txNs);

  // 非法输入路径：真实服务边界。
  assert.throws(() => service.retrieveDiagnosis(diagNs, []), RangeError);
  assert.throws(() => service.retrieveDiagnosis(diagNs, [1, 0, 0]), RangeError);
  assert.throws(() => service.addCase(diagNs, { id: 'bad', vector: [0, 0] }), RangeError);
  assert.throws(() => service.addCase('', { id: 'x', vector: [1, 0] }), TypeError);
  assert.throws(() => service.addVisit(txNs, '', {}), TypeError);
  assert.throws(() => service.retrieveTreatment(txNs, '', 1), TypeError);
  assert.throws(() => service.retrieveTreatment(txNs, 'p1', 0), RangeError);

  // clearPending 只清待注入状态，不删除病例。
  assert.equal(service.stats(diagNs).cases, 4);
  assert.deepEqual(service.peekPending(diagNs), {});
  assert.equal(contextText(await ctx.systemPrompt.assemble({})), '');
}