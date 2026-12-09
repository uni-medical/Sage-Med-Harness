// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  summarizeValue,
  serializeValue,
  cosineSimilarity,
  createVariableStore,
  renderContext,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'escargot-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('summarizeValue handles primitives, arrays, objects', () => {
  assert.deepEqual(summarizeValue(null), { summary: { kind: 'null' }, truncated: false });
  assert.deepEqual(summarizeValue(42), { summary: { kind: 'number', value: 42 }, truncated: false });
  assert.deepEqual(summarizeValue(true), { summary: { kind: 'boolean', value: true }, truncated: false });
  assert.deepEqual(summarizeValue('abcd'), { summary: { kind: 'string', length: 4 }, truncated: false });
  const arr = summarizeValue([1, 2, 3, 4]);
  assert.equal(arr.summary.kind, 'array');
  assert.equal(arr.summary.length, 4);
  assert.equal(arr.summary.sample.length, 3);
  const obj = summarizeValue({ b: 1, a: 2 });
  assert.deepEqual(obj.summary.keys, ['a', 'b']);
  assert.equal(obj.summary.keyCount, 2);
});

test('summarizeValue flags depth truncation', () => {
  let deep = 1;
  for (let i = 0; i < 20; i += 1) deep = [deep];
  const res = summarizeValue(deep);
  assert.equal(res.truncated, true);
});

test('serializeValue respects budget', () => {
  const short = serializeValue([1, 2, 3], 100);
  assert.equal(short.truncated, false);
  assert.equal(short.text, '[1,2,3]');
  const long = serializeValue('x'.repeat(50), 10);
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 10);
  assert.equal(long.originalLength, 52);
});

test('serializeValue falls back for circular input', () => {
  const a = {};
  a.self = a;
  const res = serializeValue(a, 100);
  assert.equal(typeof res.text, 'string');
  assert.ok(res.text.length > 0);
});

test('cosineSimilarity is deterministic and bounded', () => {
  assert.equal(cosineSimilarity('gene disease', 'gene disease'), 1);
  assert.equal(cosineSimilarity('', 'gene'), 0);
  assert.equal(cosineSimilarity('gene', ''), 0);
  const s = cosineSimilarity('gene disease drug', 'gene disease');
  assert.ok(s > 0 && s < 1);
  assert.equal(cosineSimilarity('alpha', 'beta'), 0);
});

test('store set/get/has/delete/clear', () => {
  const store = createVariableStore({});
  assert.equal(store.size(), 0);
  store.set('genes', ['METTL5', 'STYXL2']);
  assert.equal(store.has('genes'), true);
  assert.deepEqual(store.get('genes'), ['METTL5', 'STYXL2']);
  assert.deepEqual(store.names(), ['genes']);
  assert.equal(store.delete('genes'), true);
  assert.equal(store.has('genes'), false);
  store.set('a', 1);
  store.clear();
  assert.equal(store.size(), 0);
});

test('store rejects invalid names', () => {
  const store = createVariableStore({});
  assert.throws(() => store.set('', 1), TypeError);
  assert.throws(() => store.set('1bad', 1), TypeError);
  assert.throws(() => store.set('has space', 1), TypeError);
  assert.throws(() => store.get(42), TypeError);
});

test('store evicts oldest beyond maxEntries', () => {
  const store = createVariableStore({ maxEntries: 2 });
  store.set('a', 1);
  store.set('b', 2);
  store.set('c', 3);
  assert.deepEqual(store.names(), ['b', 'c']);
  assert.equal(store.has('a'), false);
});

test('store search ranks by similarity then insertion', () => {
  const store = createVariableStore({ topK: 2 });
  store.set('genes', ['METTL5']);
  store.set('diseases', ['alzheimer']);
  const hits = store.search('genes METTL5', 2);
  assert.equal(hits[0].name, 'genes');
  assert.ok(hits[0].score > 0);
  assert.ok(hits.length <= 2);
});

test('renderContext empty store yields empty text', () => {
  const store = createVariableStore({});
  const r = renderContext(store, {});
  assert.equal(r.text, '');
  assert.deepEqual(r.included, []);
});

test('renderContext includes entries and respects budget', () => {
  const store = createVariableStore({ maxChars: 200 });
  store.set('a', 'x'.repeat(500));
  const r = renderContext(store, {});
  assert.ok(r.text.length <= 200 + 200);
  assert.deepEqual(r.included, ['a']);
  assert.equal(r.truncated, true);
});

test('renderContext query selects relevant entries', () => {
  const store = createVariableStore({ topK: 1 });
  store.set('genes', ['METTL5']);
  store.set('drugs', ['donepezil']);
  const r = renderContext(store, { query: 'genes METTL5' });
  assert.deepEqual(r.included, ['genes']);
  assert.equal(r.omitted, 1);
});

test('apply registers a dynamic prompt context and service', () => {
  const contexts = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context: (spec) => contexts.push(spec),
    },
    provide: (key, value) => provided.set(key, value),
  };
  const svc = apply(fakeCtx, { maxEntries: 4 });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'escargot-memory.variables');
  assert.equal(contexts[0].text(), '');
  svc.set('genes', ['METTL5']);
  const text = contexts[0].text();
  assert.ok(text.includes('escargot-memory'));
  assert.ok(text.includes('genes'));
  assert.ok(provided.has('escargot-memory.variables'));
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

export async function runtimeCheck(ctx, assert, info) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');
  const svc = ctx[`escargot-memory.variables`] || (ctx.services && ctx.services[`escargot-memory.variables`]);
  assert.ok(svc, 'escargot-memory.variables service must be provided');

  // Reject path: invalid name must throw.
  let threw = false;
  try {
    svc.set('', 1);
  } catch (e) {
    threw = e instanceof TypeError;
  }
  assert.equal(threw, true, 'invalid variable name must be rejected');

  // Real effect: register a variable, then assemble prompt and observe content.
  const marker = `escargot-memory-runtime-${Date.now()}`;
  svc.set('runtime_probe', { marker, values: [1, 2, 3] });
  svc.setQuery('runtime_probe marker');
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(assembled, 'assemble must return a result');
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const hit = contexts.find((c) => c && c.name === 'escargot-memory.variables');
  assert.ok(hit, 'escargot-memory.variables context must appear in assembled prompt');
  assert.equal(typeof hit.text, 'string', 'context text must be a string after assemble');
  assert.ok(hit.text.includes('runtime_probe'), 'assembled context must include registered variable name');
  assert.ok(hit.text.includes(marker), 'assembled context must include registered variable content');

  // Deterministic search over the real store.
  const hits = svc.search('runtime_probe', 1);
  assert.ok(Array.isArray(hits) && hits.length >= 1, 'search must return the probe variable');
  assert.equal(hits[0].name, 'runtime_probe');

  // Cleanup so the check is repeatable.
  svc.delete('runtime_probe');
  svc.setQuery('');
  return { ok: true, entryId: info && info.entryId, role: info && info.role };
}
