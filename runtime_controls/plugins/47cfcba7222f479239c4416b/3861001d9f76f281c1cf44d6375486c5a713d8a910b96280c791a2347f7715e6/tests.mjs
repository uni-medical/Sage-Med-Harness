// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize, embed, cosine, chunkText, multiChunk, decomposeQuery,
  rerankScore, VectorStore, retrieve, formatContext, apply, name, inject,
} from './index.mjs';

const SERVICE = 'ctxmem-rag-retrieval.service';
const CONTEXT_NAME = 'ctxmem-rag-retrieval.retrieved';

// ---------- unit tests ----------

test('tokenize lowercases and splits', () => {
  assert.deepEqual(tokenize('BRAF V600E mutation!'), ['braf', 'v600e', 'mutation']);
  assert.deepEqual(tokenize(''), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('embed is deterministic and normalized', () => {
  const a = embed('cholangiocarcinoma BRAF');
  const b = embed('cholangiocarcinoma BRAF');
  assert.deepEqual([...a], [...b]);
  let norm = 0; for (const x of a) norm += x * x;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-9);
  assert.throws(() => embed('x', 0), TypeError);
});

test('cosine of identical vectors is 1, orthogonal is 0', () => {
  const a = embed('alpha beta');
  assert.ok(Math.abs(cosine(a, a) - 1) < 1e-9);
  const z = new Float64Array(a.length);
  assert.equal(cosine(a, z), 0);
  assert.throws(() => cosine(a, new Float64Array(3)), TypeError);
});

test('chunkText produces overlapping windows', () => {
  const words = Array.from({ length: 10 }, (_, i) => `w${i}`).join(' ');
  const chunks = chunkText(words, 4, 2);
  assert.equal(chunks[0], 'w0 w1 w2 w3');
  assert.equal(chunks[1], 'w2 w3 w4 w5');
  assert.equal(chunks.at(-1), 'w6 w7 w8 w9');
  assert.throws(() => chunkText('a b', 2, 2), RangeError);
  assert.throws(() => chunkText('a b', 0, 0), TypeError);
});

test('multiChunk keeps 50-token overlap between adjacent 128-word windows', () => {
  const text = Array.from({ length: 300 }, (_, i) => `t${i}`).join(' ');
  const chunks = multiChunk(text, [512, 256, 128], 50);
  const w128 = chunks.filter(c => c.size === 128).map(c => c.text.split(/\s+/));
  assert.ok(w128.length >= 2);
  assert.ok(w128[0].length === 128 && w128[1].length === 128);
  assert.deepEqual(w128[0].slice(-50), w128[1].slice(0, 50));
  assert.throws(() => multiChunk(text, []), TypeError);
});

test('decomposeQuery splits, dedupes and caps', () => {
  const q = 'What is the disease state? Did the metastasis grow? What treatment and also trials?';
  const subs = decomposeQuery(q, 12);
  assert.ok(subs.length >= 3);
  assert.ok(subs.length <= 12);
  assert.ok(subs.every(s => s.length > 0));
  const capped = decomposeQuery('a? b? c? d?', 2);
  assert.equal(capped.length, 2);
  const twenty = Array.from({ length: 20 }, (_, i) => `topic${i} therapy`).join('. ');
  assert.equal(decomposeQuery(twenty, 12).length, 12, 'subqueries are capped at 12');
  assert.deepEqual(decomposeQuery(''), [], 'empty query yields no subqueries');
  assert.throws(() => decomposeQuery('x', 0), TypeError);
});

test('rerankScore rewards term overlap', () => {
  const hi = rerankScore('BRAF mutation', 'the BRAF mutation is actionable');
  const lo = rerankScore('BRAF mutation', 'unrelated text about weather');
  assert.ok(hi > lo);
  assert.equal(rerankScore('', 'x'), 0);
});

test('VectorStore add/search returns ranked results', () => {
  const s = new VectorStore();
  s.add('BRAF V600E targeted therapy dabrafenib');
  s.add('weather forecast sunny');
  const res = s.search(embed('BRAF dabrafenib'), 2);
  assert.equal(res.length, 2);
  assert.ok(res[0].score >= res[1].score);
  assert.throws(() => s.search(embed('x'), 0), TypeError);
});

test('retrieve merges subqueries, dedupes and prefixes sources', () => {
  const s = new VectorStore();
  s.addDocument('BRAF V600E mutation enables dabrafenib and trametinib therapy in cholangiocarcinoma');
  s.addDocument('ROS1 fusion may respond to crizotinib or entrectinib');
  s.addDocument('unrelated cooking recipe with flour and sugar');
  const passages = retrieve(s, 'BRAF mutation treatment? ROS1 fusion options?', { topK: 3, topN: 2 });
  assert.ok(passages.length > 0);
  assert.equal(passages[0].source, 1);
  const texts = passages.map(p => p.text);
  assert.equal(new Set(texts).size, texts.length, 'merged passages are deduplicated');
  const ctxText = formatContext(passages);
  assert.ok(ctxText.startsWith('Source [1]:'));
  assert.deepEqual(passages.map(p => p.source), passages.map((_, i) => i + 1));
  assert.throws(() => formatContext('nope'), TypeError);
  assert.throws(() => retrieve(s, 42), TypeError);
});

test('retrieve of an empty query yields no passages', () => {
  const s = new VectorStore();
  s.addDocument('BRAF V600E mutation enables dabrafenib therapy');
  assert.deepEqual(retrieve(s, ''), []);
  assert.equal(formatContext(retrieve(s, '')), '');
});

test('apply registers dynamic context and service', () => {
  const contexts = [];
  const provided = {};
  const stubCtx = {
    systemPrompt: { context: (c) => contexts.push(c) },
    provide: (k, v) => { provided[k] = v; },
  };
  const svc = apply(stubCtx, { documents: ['BRAF V600E dabrafenib therapy'] });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].text(), '');
  svc.setQuery('BRAF therapy');
  const out = contexts[0].text();
  assert.ok(out.startsWith('Source [1]:'));
  assert.ok(provided[SERVICE]);
  assert.equal(name, 'ctxmem-rag-retrieval');
  assert.deepEqual(inject, ['systemPrompt']);
});

// ---------- runtime check against the real installed DSH host ----------

function assembledContextText(assembly) {
  const hit = ((assembly && assembly.contexts) || []).find(c => c && c.name === CONTEXT_NAME);
  return hit ? String(hit.text ?? '') : undefined;
}

/**
 * Runs inside the installed profile that already holds this plugin.
 *
 * It must tolerate the host's native self-check invocation (no caller-supplied
 * role/entryId) and must never call apply() again: the entry is already installed,
 * so a second apply would register a duplicate context/service on the live host.
 * All assertions go through the installed service and the live assemble.
 */
export async function runtimeCheck(ctx, assert, opts = {}) {
  const { entryId, role } = opts || {};
  if (role !== undefined) assert.equal(role, 'contextMemory', 'declared harness role must be contextMemory');
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');

  assert.ok(ctx && typeof ctx === 'object', 'real host ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt.assemble required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required to read registered services');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc && typeof svc === 'object', `installed plugin must register ${SERVICE}`);
  for (const method of ['addDocument', 'setQuery', 'getQuery', 'retrieve', 'buildContext', 'size']) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}()`);
  }

  // Dynamic context is registered on the live systemPrompt and evaluated per assemble.
  const baseline = await ctx.systemPrompt.assemble({});
  assert.ok(((baseline && baseline.contexts) || []).some(c => c && c.name === CONTEXT_NAME),
    `assemble must include dynamic context ${CONTEXT_NAME}`);

  // Empty query boundary: no context, no fabricated source prefix.
  svc.setQuery('');
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), '', 'no query => empty context');
  assert.equal(svc.buildContext(''), '', 'empty query must not produce passages');

  // Real data flow through the installed service: add -> setQuery -> assemble.
  // Probe tokens are inert with respect to other checks/queries; the doc set is
  // only extended when the installed store is still empty.
  const probe = 'zzctxmemprobe9 zzprobehits zzmarker';
  if (svc.size() === 0) {
    const ids = svc.addDocument(probe);
    assert.ok(Array.isArray(ids) && ids.length >= 1, 'addDocument must return vector ids');
    assert.equal(svc.size(), ids.length, 'store size must grow by the number of chunks');
  }

  svc.setQuery('zzctxmemprobe9 zzprobehits');
  const rendered = assembledContextText(await ctx.systemPrompt.assemble({}));
  assert.equal(typeof rendered, 'string', 'dynamic context must render a string');
  assert.ok(rendered.startsWith('Source [1]:'), "context must start with 'Source [1]:'");
  assert.ok(rendered.includes('zzmarker'), 'the queried passage must be retrieved');
  assert.equal(svc.getQuery(), 'zzctxmemprobe9 zzprobehits', 'query state must be readable');

  // Deterministic rebuild for the same query.
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), rendered, 'same query must rebuild identical context');

  // Invalid input boundaries are rejected at the service edge.
  assert.throws(() => svc.setQuery(123), TypeError, 'setQuery must reject non-strings');
  assert.throws(() => svc.addDocument(42), TypeError, 'addDocument must reject non-strings');

  // Leave the installed host without a pending query so later checks start clean.
  svc.setQuery('');
  assert.equal(assembledContextText(await ctx.systemPrompt.assemble({})), '');
}