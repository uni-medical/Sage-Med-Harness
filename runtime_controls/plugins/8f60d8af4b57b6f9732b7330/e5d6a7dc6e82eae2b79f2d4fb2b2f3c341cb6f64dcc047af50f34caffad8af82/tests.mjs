// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  embedText,
  cosineSimilarity,
  sparseCosineSimilarity,
  hybridSimilarity,
  chunkText,
  buildDocumentStore,
  retrieveTopK,
  summarizeChunk,
  gatherEvidence,
  filterOverlap,
  selectTraversalSources,
  renderEvidenceContext,
  createEvidenceState,
  accumulateEvidence,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'paperqa2-evidence-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('embedText produces normalised dense and sparse vectors', () => {
  const { dense, sparse } = embedText('alpha beta alpha', { dim: 8 });
  assert.equal(dense.length, 8);
  const norm = Math.sqrt(dense.reduce((a, v) => a + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-9);
  // sparse weights are normalised term counts: alpha appears twice, beta once.
  assert.ok(Math.abs(sparse.alpha - 2 / Math.sqrt(5)) < 1e-9);
  assert.ok(Math.abs(sparse.beta - 1 / Math.sqrt(5)) < 1e-9);
  assert.ok(sparse.alpha > sparse.beta);
  const sparseNorm = Math.sqrt(Object.values(sparse).reduce((a, v) => a + v * v, 0));
  assert.ok(Math.abs(sparseNorm - 1) < 1e-9);
});

test('embedText rejects empty input', () => {
  assert.throws(() => embedText(''), TypeError);
  assert.throws(() => embedText('   '), TypeError);
});

test('cosineSimilarity handles identical, orthogonal and zero vectors', () => {
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-12);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]), RangeError);
});

test('sparseCosineSimilarity computes overlap', () => {
  assert.ok(Math.abs(sparseCosineSimilarity({ a: 1 }, { a: 1 }) - 1) < 1e-12);
  assert.equal(sparseCosineSimilarity({ a: 1 }, { b: 1 }), 0);
  assert.throws(() => sparseCosineSimilarity(null, {}), TypeError);
});

test('hybridSimilarity averages dense and sparse', () => {
  const a = embedText('cat dog', { dim: 16 });
  const b = embedText('cat dog', { dim: 16 });
  assert.ok(Math.abs(hybridSimilarity(a, b) - 1) < 1e-9);
});

test('chunkText respects size and overlap', () => {
  const text = 'abcdefghij';
  const chunks = chunkText(text, { chunkSize: 4, overlap: 1 });
  assert.deepEqual(chunks.map((c) => c.text), ['abcd', 'defg', 'ghij']);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[2].end, 10);
});

test('chunkText rejects invalid overlap', () => {
  assert.throws(() => chunkText('abc', { chunkSize: 2, overlap: 2 }), RangeError);
  assert.throws(() => chunkText('abc', { chunkSize: 0, overlap: 0 }), RangeError);
});

test('buildDocumentStore keeps sliding-window offsets and overlap', () => {
  const text = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(3); // 108 chars
  const store = buildDocumentStore([{ id: 'chunkDoc', text }], { chunkSize: 40, overlap: 10 });
  assert.equal(store.chunks.length, 4);
  assert.deepEqual(store.chunks.map((c) => c.start), [0, 30, 60, 90]);
  assert.deepEqual(store.chunks.map((c) => c.end), [40, 70, 100, 108]);
  assert.equal(store.chunks[3].end, text.length);
  assert.equal(store.chunks[0].text.slice(-10), store.chunks[1].text.slice(0, 10));
  assert.deepEqual(store.chunks.map((c) => c.id), ['chunkDoc#0', 'chunkDoc#1', 'chunkDoc#2', 'chunkDoc#3']);
});

test('retrieveTopK ranks the matching chunk first', () => {
  const store = buildDocumentStore(
    [
      { id: 'p1', text: 'protein folding kinetics in vitro' },
      { id: 'p2', text: 'cortical thickness schizophrenia imaging' },
    ],
    { chunkSize: 100, overlap: 10, dim: 64 },
  );
  const results = retrieveTopK(store, 'schizophrenia cortical thickness', { topK: 2 });
  assert.equal(results[0].chunk.docId, 'p2');
  assert.ok(results[0].similarity > results[1].similarity);
});

test('retrieveTopK returns empty for topK 0', () => {
  const store = buildDocumentStore([{ id: 'p1', text: 'abc' }], { chunkSize: 10, overlap: 1, dim: 8 });
  assert.deepEqual(retrieveTopK(store, 'abc', { topK: 0 }), []);
});

test('summarizeChunk bounds summary and scores relevance', () => {
  const chunk = { id: 'p1#0', docId: 'p1', text: 'one two three four five', metadata: { journal: 'J' } };
  const summary = summarizeChunk(chunk, 0.85, { maxWords: 3 });
  assert.equal(summary.summary, 'one two three');
  assert.equal(summary.relevanceScore, 9);
  assert.equal(summary.metadata.journal, 'J');
});

test('summarizeChunk clamps similarity', () => {
  const chunk = { id: 'p1#0', docId: 'p1', text: 'x' };
  assert.equal(summarizeChunk(chunk, 5).relevanceScore, 10);
  assert.equal(summarizeChunk(chunk, -5).relevanceScore, 0);
});

test('gatherEvidence re-ranks by relevance score', () => {
  const store = buildDocumentStore(
    [
      { id: 'p1', text: 'alpha beta gamma' },
      { id: 'p2', text: 'alpha beta gamma delta epsilon' },
    ],
    { chunkSize: 100, overlap: 10, dim: 32 },
  );
  const summaries = gatherEvidence(store, 'alpha beta gamma', { topK: 2, maxWords: 5 });
  assert.equal(summaries.length, 2);
  assert.ok(summaries[0].relevanceScore >= summaries[1].relevanceScore);
});

test('filterOverlap applies theta and limit', () => {
  const citations = [
    [{ id: 'a', futureCiters: 5 }, { id: 'b', futureCiters: 1 }],
    [{ id: 'a', futureCiters: 5 }, { id: 'c', futureCiters: 2 }],
    [{ id: 'a', futureCiters: 5 }],
  ];
  const out = filterOverlap(citations, [], { overlapFraction: 1 / 3, limit: 10 });
  // thetaO = ceil(1/3 * 3) = 1, so every overlap bin qualifies; within the shared
  // bin (a, b, c) ties on overlap are broken by futureCiters desc -> c (2) before b (1).
  assert.deepEqual(out, ['a', 'c', 'b']);
});

test('filterOverlap excludes previous papers and truncates by citers', () => {
  const citations = [
    [{ id: 'a', futureCiters: 1 }, { id: 'b', futureCiters: 9 }],
    [{ id: 'a', futureCiters: 1 }, { id: 'b', futureCiters: 9 }],
  ];
  const out = filterOverlap(citations, ['a'], { overlapFraction: 0.5, limit: 1 });
  assert.deepEqual(out, ['b']);
});

test('filterOverlap rejects bad alpha', () => {
  assert.throws(() => filterOverlap([], [], { overlapFraction: 0 }), RangeError);
  assert.throws(() => filterOverlap([], [], { overlapFraction: 2 }), RangeError);
});

test('selectTraversalSources filters by score threshold', () => {
  const summaries = [
    { docId: 'p1', relevanceScore: 9 },
    { docId: 'p2', relevanceScore: 5 },
    { docId: 'p1', relevanceScore: 8 },
  ];
  assert.deepEqual(selectTraversalSources(summaries, { scoreThreshold: 8 }), ['p1']);
});

test('accumulateEvidence dedupes and keeps highest score', () => {
  const state = createEvidenceState();
  accumulateEvidence(state, [{ chunkId: 'c1', docId: 'p1', relevanceScore: 3, summary: 'a' }]);
  accumulateEvidence(state, [{ chunkId: 'c1', docId: 'p1', relevanceScore: 7, summary: 'b' }]);
  assert.equal(state.summaries.length, 1);
  assert.equal(state.summaries[0].relevanceScore, 7);
});

test('renderEvidenceContext reports empty state', () => {
  assert.equal(renderEvidenceContext(createEvidenceState()), 'No evidence has been gathered yet.');
});

test('renderEvidenceContext includes metadata', () => {
  const state = createEvidenceState();
  accumulateEvidence(state, [
    { chunkId: 'c1', docId: 'p1', relevanceScore: 9, summary: 'finding', metadata: { journal: 'Nature', citationCount: 12 } },
  ]);
  const text = renderEvidenceContext(state);
  assert.ok(text.includes('(c1, score 9/10)'));
  assert.ok(text.includes('journal=Nature'));
  assert.ok(text.includes('citations=12'));
  assert.ok(text.includes('finding'));
});

test('renderEvidenceContext cites the chunk id of the gathered passage', () => {
  const store = buildDocumentStore(
    [{ id: 'docA', text: 'lef1 expression correlates with survival', metadata: { journal: 'JTM', citationCount: 40 } }],
    { chunkSize: 500, overlap: 50 },
  );
  const state = createEvidenceState();
  accumulateEvidence(state, gatherEvidence(store, 'lef1 expression correlates with survival', { topK: 5 }));
  const text = renderEvidenceContext(state);
  assert.equal(text, '1. (docA#0, score 10/10) [journal=JTM, citations=40] lef1 expression correlates with survival');
});

const SECTION_NAME = 'paperqa2EvidenceMemory:evidence';
const EMPTY_MARKER = 'No evidence has been gathered yet.';

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'cordis reflect service is required');

  // The host already ran apply() when it installed this plugin into the profile, so the
  // check must reuse that live instance. Calling apply() again here would register the
  // same prompt section a second time and the runtime rejects duplicate section names.
  const service = ctx.reflect.get('paperqa2EvidenceMemoryService');
  assert.ok(service, 'installed plugin must register paperqa2EvidenceMemoryService');
  for (const method of ['ingest', 'gather', 'traverse', 'render']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  assert.ok(Array.isArray(service.state.summaries), 'service.state.summaries must be readable');
  assert.ok(Array.isArray(service.state.traversed), 'service.state.traversed must be readable');

  const sectionOf = (assembly) => {
    const matches = (assembly.sections ?? []).filter((section) => section.name === SECTION_NAME);
    assert.equal(matches.length, 1, `assembled prompt must contain exactly one ${SECTION_NAME} section`);
    assert.equal(typeof matches[0].text, 'string', 'evidence section text must be a string');
    return matches[0];
  };

  const before = sectionOf(await ctx.systemPrompt.assemble({}));
  assert.equal(before.text, service.render(), 'prompt section must mirror service.render() before gathering');
  const beforeText = before.text;

  const docId = `selfcheck-${Date.now()}`;
  const docText = 'LEF1 expression correlates with longer overall survival in colorectal carcinoma patients';
  const store = service.ingest(
    [
      { id: docId, text: docText, metadata: { journal: 'JTM', citationCount: 40 } },
      { id: `${docId}-noise`, text: 'unrelated topic about protein purification protocols and buffers' },
    ],
    { chunkSize: 200, overlap: 20, dim: 64 },
  );
  // Query with the passage itself: hybrid self-similarity must saturate at 1 -> 10/10.
  const summaries = service.gather(store, docText, { topK: 2 });
  assert.ok(summaries.length > 0, 'gather must return summaries');
  assert.equal(summaries[0].docId, docId, 'most relevant document must rank first');
  assert.equal(summaries[0].chunkId, `${docId}#0`, 'evidence identity must be the chunk id');
  assert.equal(summaries[0].relevanceScore, 10, 'exact lexical match must score 10/10');
  assert.equal(summaries[0].metadata.journal, 'JTM', 'chunk metadata must be preserved');

  const after = sectionOf(await ctx.systemPrompt.assemble({}));
  assert.equal(after.text, service.render(), 'prompt section must mirror service.render() after gathering');
  assert.notEqual(after.text, beforeText, 'prompt must change once evidence is accumulated');
  assert.ok(after.text.includes(`(${docId}#0, score 10/10)`), 'assembled prompt must cite the chunk id and score');
  assert.ok(after.text.includes('journal=JTM'), 'assembled prompt must carry journal metadata');
  assert.ok(after.text.includes('citations=40'), 'assembled prompt must carry citation metadata');
  assert.ok(after.text.includes('LEF1 expression'), 'assembled prompt must carry the extractive summary');
  assert.equal(after.text.includes(EMPTY_MARKER), false, 'gathered evidence must replace the empty-state marker');

  const traversedBefore = service.state.traversed.length;
  const traversed = service.traverse(
    [
      [{ id: 'x', futureCiters: 3 }, { id: 'y', futureCiters: 1 }],
      [{ id: 'x', futureCiters: 3 }],
    ],
    // alpha=1 -> theta=ceil(1*2)=2, so only the paper cited by every source survives.
    { previousIds: [], overlapFraction: 1, limit: 5 },
  );
  assert.deepEqual(traversed, ['x'], 'theta over every citation list must drop the single-source paper');
  assert.deepEqual(service.traverse(
    [
      [{ id: 'x', futureCiters: 3 }, { id: 'y', futureCiters: 1 }],
      [{ id: 'x', futureCiters: 3 }],
    ],
    { previousIds: ['x'], overlapFraction: 1, limit: 5 },
  ), [], 'explicit previous set must be excluded from traversal');
  assert.equal(service.state.traversed.length, traversedBefore + traversed.length, 'traversal results must accumulate in state');

  const afterTraversal = sectionOf(await ctx.systemPrompt.assemble({}));
  assert.equal(afterTraversal.text, service.render(), 'traversal must not desynchronise the prompt section');

  const stableRender = service.render();
  assert.throws(() => service.gather(store, ''), TypeError, 'empty query must be rejected');
  assert.equal(service.render(), stableRender, 'a rejected gather must not mutate evidence state');
  assert.throws(() => service.ingest([{ id: 'x', text: 'y' }], { chunkSize: 10, overlap: 10 }), RangeError,
    'overlap >= chunkSize must be rejected');
  assert.throws(() => filterOverlap([], [], { overlapFraction: 0 }), RangeError, 'invalid alpha must be rejected');
}
