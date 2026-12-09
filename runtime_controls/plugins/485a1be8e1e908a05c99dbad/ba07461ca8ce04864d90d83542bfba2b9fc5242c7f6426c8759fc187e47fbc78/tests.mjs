// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeDocument,
  documentKey,
  mergeDocuments,
  normalizeCandidate,
  rankCandidates,
  renderContext,
  createStore,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'ma-rag-evolving-context');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeDocument rejects invalid input', () => {
  assert.equal(normalizeDocument(null), null);
  assert.equal(normalizeDocument('x'), null);
  assert.equal(normalizeDocument({}), null);
  assert.equal(normalizeDocument({ text: '   ' }), null);
  assert.equal(normalizeDocument({ text: 42 }), null);
});

test('normalizeDocument trims and normalizes newlines', () => {
  const d = normalizeDocument({ id: 'a', text: '  line1\r\nline2  ', source: 's', score: 3 });
  assert.deepEqual(d, { id: 'a', text: 'line1\nline2', source: 's', score: 3 });
});

test('documentKey prefers id then source+text', () => {
  assert.equal(documentKey({ id: 'x', text: 't' }), 'id:x');
  assert.equal(documentKey({ id: null, source: 's', text: 't' }), 'txt:s\u0000t');
  assert.equal(documentKey(null), null);
});

test('mergeDocuments dedupes and preserves order', () => {
  const existing = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }];
  const incoming = [{ id: 'b', text: 'B2' }, { id: 'c', text: 'C' }];
  const merged = mergeDocuments(existing, incoming, { maxDocs: 10 });
  assert.deepEqual(merged.map((d) => d.id), ['a', 'b', 'c']);
  assert.equal(merged[1].text, 'B');
});

test('mergeDocuments respects maxDocs and keeps existing first', () => {
  const existing = [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }];
  const incoming = [{ id: 'c', text: 'C' }, { id: 'd', text: 'D' }];
  const merged = mergeDocuments(existing, incoming, { maxDocs: 3 });
  assert.deepEqual(merged.map((d) => d.id), ['a', 'b', 'c']);
});

test('mergeDocuments drops invalid entries', () => {
  const merged = mergeDocuments([], [null, { text: '' }, { id: 'ok', text: 'T' }], { maxDocs: 5 });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, 'ok');
});

test('normalizeCandidate requires finite score', () => {
  assert.equal(normalizeCandidate({ text: 'x' }), null);
  assert.equal(normalizeCandidate({ text: 'x', score: NaN }), null);
  assert.equal(normalizeCandidate({ text: 'x', score: Infinity }), null);
  assert.deepEqual(normalizeCandidate({ text: 'x', score: 5 }), { id: null, text: 'x', score: 5 });
});

test('rankCandidates sorts by score desc with stable ties', () => {
  const ranked = rankCandidates(
    [
      { id: 'a', text: 'A', score: 3 },
      { id: 'b', text: 'B', score: 9 },
      { id: 'c', text: 'C', score: 3 },
      { id: 'd', text: 'D', score: 7 },
    ],
    { maxHistory: 10 },
  );
  assert.deepEqual(ranked.map((c) => c.id), ['b', 'd', 'a', 'c']);
});

test('rankCandidates clamps scores and truncates', () => {
  const ranked = rankCandidates(
    [
      { id: 'a', text: 'A', score: 100 },
      { id: 'b', text: 'B', score: -5 },
      { id: 'c', text: 'C', score: 4 },
    ],
    { maxHistory: 2, scoreMin: 0, scoreMax: 10 },
  );
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, 'a');
  assert.equal(ranked[0].score, 10);
  assert.equal(ranked[1].id, 'c');
});

test('rankCandidates drops invalid candidates', () => {
  const ranked = rankCandidates([null, { text: 'x' }, { text: 'y', score: 2 }], { maxHistory: 5 });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].text, 'y');
});

test('renderContext is deterministic and includes both slots', () => {
  const state = {
    documents: [{ id: 'd1', text: 'doc one', source: 'src' }],
    history: [{ id: 'h1', text: 'answer one', score: 8 }],
  };
  const a = renderContext(state, {});
  const b = renderContext(state, {});
  assert.equal(a, b);
  assert.match(a, /Document context/);
  assert.match(a, /History context/);
  assert.match(a, /doc one/);
  assert.match(a, /score=8/);
});

test('renderContext handles empty state', () => {
  const out = renderContext({ documents: [], history: [] }, {});
  assert.match(out, /\(empty\)/);
});

test('renderContext truncates long text', () => {
  const long = 'x'.repeat(50);
  const out = renderContext(
    { documents: [{ id: 'd', text: long }], history: [] },
    { maxDocChars: 10 },
  );
  assert.match(out, /xxxxxxxxxx/);
  assert.doesNotMatch(out, /x{11}/);
});

test('createStore warm start and round tracking', () => {
  const store = createStore({ warmStartDocuments: [{ id: 'w', text: 'warm' }], maxDocs: 4 });
  assert.equal(store.snapshot().documents.length, 1);
  assert.equal(store.snapshot().round, 0);
  store.advanceRound();
  assert.equal(store.snapshot().round, 1);
  store.addDocuments([{ id: 'n', text: 'new' }]);
  assert.deepEqual(store.snapshot().documents.map((d) => d.id), ['w', 'n']);
  store.setHistory([{ id: 'a', text: 'A', score: 2 }, { id: 'b', text: 'B', score: 9 }]);
  assert.deepEqual(store.snapshot().history.map((h) => h.id), ['b', 'a']);
  store.reset();
  assert.equal(store.snapshot().round, 0);
  assert.deepEqual(store.snapshot().documents.map((d) => d.id), ['w']);
  assert.equal(store.snapshot().history.length, 0);
});

test('apply throws without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), /systemPrompt\.context/);
  assert.throws(() => apply(null, {}), /ctx is required/);
});

test('apply registers a dynamic context and exposes service', () => {
  const registered = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context: (spec) => registered.push(spec),
    },
    provide: (key, value) => {
      provided[key] = value;
    },
  };
  const service = apply(fakeCtx, { maxDocs: 2, maxHistory: 2 });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'maragEvolvingContext:state');
  assert.equal(typeof registered[0].text, 'function');
  assert.equal(provided.maragEvolvingContext, service);
  const before = registered[0].text();
  service.addDocuments([{ id: 'x', text: 'hello' }]);
  service.setHistory([{ id: 'h', text: 'ans', score: 7 }]);
  const after = registered[0].text();
  assert.notEqual(before, after);
  assert.match(after, /hello/);
  assert.match(after, /score=7/);
});

function assembledContextText(assembled) {
  if (!assembled) return '';
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const named = contexts.filter((c) => c && c.name === 'maragEvolvingContext:state');
  const picked = named.length > 0
    ? named
    : [...contexts, ...(Array.isArray(assembled.sections) ? assembled.sections : [])]
      .filter((c) => c && typeof c.text === 'string' && c.text.includes('[MA-RAG evolving context]'));
  return picked.map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');
}

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble is required');

  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('maragEvolvingContext')
    : ctx.maragEvolvingContext;
  assert.ok(service, 'maragEvolvingContext service must be provided');
  assert.equal(typeof service.addDocuments, 'function');
  assert.equal(typeof service.setHistory, 'function');
  assert.equal(typeof service.render, 'function');

  service.reset();
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(baseline && Array.isArray(baseline.contexts), 'assemble must return contexts array');
  const baselineText = assembledContextText(baseline);
  assert.ok(baselineText.length > 0, 'evolving context must be present in assembled prompt');
  assert.match(baselineText, /\(empty\)/, 'fresh context should report empty slots');

  const marker = 'runtime-marker-ma-rag-doc';
  service.addDocuments([{ id: 'rt-doc', text: marker, source: 'runtime' }]);
  service.setHistory([
    { id: 'rt-low', text: 'low quality answer', score: 1 },
    { id: 'rt-high', text: 'high quality answer', score: 9 },
  ]);

  const after = await ctx.systemPrompt.assemble({});
  const afterText = assembledContextText(after);
  assert.match(afterText, new RegExp(marker), 'updated document must appear in assembled prompt');
  assert.match(afterText, /score=9/, 'ranked history must appear in assembled prompt');
  const highIdx = afterText.indexOf('high quality answer');
  const lowIdx = afterText.indexOf('low quality answer');
  assert.ok(highIdx >= 0 && lowIdx >= 0, 'both history entries must be rendered');
  assert.ok(highIdx < lowIdx, 'higher-scored history must be rendered before lower-scored one');

  const rejected = service.addDocuments([{ text: '' }, null, { text: 123 }]);
  assert.equal(rejected.documents.length, 1, 'invalid documents must be rejected');
  const rejectedHistory = service.setHistory([{ text: 'no score' }, { text: 'bad', score: NaN }]);
  assert.equal(rejectedHistory.history.length, 0, 'candidates without finite score must be rejected');

  const finalAssemble = await ctx.systemPrompt.assemble({});
  const finalText = assembledContextText(finalAssemble);
  assert.match(finalText, new RegExp(marker), 'document must persist across assembles');
  assert.doesNotMatch(finalText, /no score/, 'rejected history must not leak into prompt');
}
