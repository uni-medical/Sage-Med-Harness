// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'paperqa2-evidence-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'paperqa2EvidenceMemory';
const DEFAULT_TOP_K = 30;
const DEFAULT_CHUNK_SIZE = 2250;
const DEFAULT_OVERLAP = 750;
const DEFAULT_SUMMARY_WORDS = 300;
const DEFAULT_OVERLAP_FRACTION = 1 / 3;
const DEFAULT_TRAVERSAL_LIMIT = 12;
const DEFAULT_SCORE_THRESHOLD = 8;
const DENSE_DIM = 256;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function tokenize(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

function hashToIndex(token, dim) {
  const digest = createHash('sha256').update(token).digest();
  return digest.readUInt32BE(0) % dim;
}

/**
 * Deterministic hybrid embedding: dense hashed bag-of-words (L2 normalised)
 * concatenated with a sparse keyword vector (L2 normalised).
 * Stands in for the paper's dense+sparse embedding concatenation without any model call.
 */
export function embedText(text, options = {}) {
  assertNonEmptyString(text, 'text');
  const dim = options.dim ?? DENSE_DIM;
  assertNonNegativeInteger(dim, 'dim');
  if (dim === 0) throw new RangeError('dim must be positive');

  const tokens = tokenize(text);
  if (tokens.length === 0) {
    return { dense: new Array(dim).fill(0), sparse: {} };
  }

  const dense = new Array(dim).fill(0);
  const sparse = {};
  for (const token of tokens) {
    dense[hashToIndex(token, dim)] += 1;
    sparse[token] = (sparse[token] ?? 0) + 1;
  }

  const denseNorm = Math.sqrt(dense.reduce((acc, v) => acc + v * v, 0));
  if (denseNorm > 0) {
    for (let i = 0; i < dense.length; i += 1) dense[i] /= denseNorm;
  }

  const sparseNorm = Math.sqrt(Object.values(sparse).reduce((acc, v) => acc + v * v, 0));
  if (sparseNorm > 0) {
    for (const key of Object.keys(sparse)) sparse[key] /= sparseNorm;
  }

  return { dense, sparse };
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity expects two arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('vectors must have equal length');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    assertFiniteNumber(a[i], 'a[i]');
    assertFiniteNumber(b[i], 'b[i]');
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function sparseCosineSimilarity(a, b) {
  if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') {
    throw new TypeError('sparseCosineSimilarity expects two objects');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [key, value] of Object.entries(a)) {
    assertFiniteNumber(value, 'a value');
    na += value * value;
    if (Object.prototype.hasOwnProperty.call(b, key)) {
      assertFiniteNumber(b[key], 'b value');
      dot += value * b[key];
    }
  }
  for (const value of Object.values(b)) {
    assertFiniteNumber(value, 'b value');
    nb += value * value;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Hybrid similarity: mean of dense and sparse cosine, matching the paper's
 * concatenated dense+sparse embedding intent without a model.
 */
export function hybridSimilarity(queryEmbedding, chunkEmbedding) {
  if (!queryEmbedding || !chunkEmbedding) {
    throw new TypeError('hybridSimilarity expects two embeddings');
  }
  const dense = cosineSimilarity(queryEmbedding.dense, chunkEmbedding.dense);
  const sparse = sparseCosineSimilarity(queryEmbedding.sparse, chunkEmbedding.sparse);
  return (dense + sparse) / 2;
}

/**
 * Sliding-window chunking with overlap, mirroring parsing_configuration.chunksize/overlap.
 */
export function chunkText(text, options = {}) {
  assertNonEmptyString(text, 'text');
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const overlap = options.overlap ?? DEFAULT_OVERLAP;
  assertNonNegativeInteger(chunkSize, 'chunkSize');
  assertNonNegativeInteger(overlap, 'overlap');
  if (chunkSize === 0) throw new RangeError('chunkSize must be positive');
  if (overlap >= chunkSize) throw new RangeError('overlap must be smaller than chunkSize');

  const step = chunkSize - overlap;
  const chunks = [];
  for (let start = 0; start < text.length; start += step) {
    const end = Math.min(start + chunkSize, text.length);
    chunks.push({ index: chunks.length, start, end, text: text.slice(start, end) });
    if (end === text.length) break;
  }
  return chunks;
}

/**
 * Build an in-memory document store: chunk + embed each document.
 */
export function buildDocumentStore(documents, options = {}) {
  if (!Array.isArray(documents)) throw new TypeError('documents must be an array');
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const overlap = options.overlap ?? DEFAULT_OVERLAP;
  const dim = options.dim ?? DENSE_DIM;

  const chunks = [];
  for (const doc of documents) {
    if (!doc || typeof doc !== 'object') throw new TypeError('document must be an object');
    assertNonEmptyString(doc.id, 'document.id');
    assertNonEmptyString(doc.text, 'document.text');
    const metadata = doc.metadata ?? {};
    for (const piece of chunkText(doc.text, { chunkSize, overlap })) {
      chunks.push({
        id: `${doc.id}#${piece.index}`,
        docId: doc.id,
        index: piece.index,
        // Offsets are kept so callers can locate the passage inside the source text.
        start: piece.start,
        end: piece.end,
        text: piece.text,
        metadata,
        embedding: embedText(piece.text, { dim }),
      });
    }
  }
  return { chunks, dim };
}

/**
 * Top-k dense+sparse recall over the store (paper: top-k vector ranking before RCS).
 */
export function retrieveTopK(store, query, options = {}) {
  if (!store || !Array.isArray(store.chunks)) throw new TypeError('store must be a document store');
  assertNonEmptyString(query, 'query');
  const topK = options.topK ?? DEFAULT_TOP_K;
  assertNonNegativeInteger(topK, 'topK');
  if (topK === 0) return [];

  const queryEmbedding = embedText(query, { dim: store.dim });
  const scored = store.chunks.map((chunk) => ({
    chunk,
    similarity: hybridSimilarity(queryEmbedding, chunk.embedding),
  }));
  scored.sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return a.chunk.id < b.chunk.id ? -1 : a.chunk.id > b.chunk.id ? 1 : 0;
  });
  return scored.slice(0, topK);
}

/**
 * Deterministic stand-in for the RCS step: produce a bounded extractive summary
 * plus a 0-10 relevance score derived from the retrieval similarity.
 * The paper uses an LLM here; this plugin deliberately does not call a model.
 */
export function summarizeChunk(chunk, similarity, options = {}) {
  if (!chunk || typeof chunk !== 'object') throw new TypeError('chunk must be an object');
  assertNonEmptyString(chunk.text, 'chunk.text');
  assertFiniteNumber(similarity, 'similarity');
  const maxWords = options.maxWords ?? DEFAULT_SUMMARY_WORDS;
  assertNonNegativeInteger(maxWords, 'maxWords');
  if (maxWords === 0) throw new RangeError('maxWords must be positive');

  const words = chunk.text.split(/\s+/u).filter((w) => w.length > 0);
  const summary = words.slice(0, maxWords).join(' ');
  const clamped = Math.max(0, Math.min(1, similarity));
  const relevanceScore = Math.round(clamped * 10);

  return {
    chunkId: chunk.id,
    docId: chunk.docId,
    summary,
    relevanceScore,
    similarity,
    metadata: chunk.metadata ?? {},
  };
}

/**
 * Full gather-evidence step: recall, summarise, re-rank by relevance score.
 */
export function gatherEvidence(store, query, options = {}) {
  const topK = options.topK ?? DEFAULT_TOP_K;
  const maxWords = options.maxWords ?? DEFAULT_SUMMARY_WORDS;
  const recalled = retrieveTopK(store, query, { topK });
  const summaries = recalled.map(({ chunk, similarity }) =>
    summarizeChunk(chunk, similarity, { maxWords }),
  );
  summaries.sort((a, b) => {
    if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
  });
  return summaries;
}

/**
 * Citation traversal overlap filtering (Algorithm 1, FilterOverlap).
 * citations: array of arrays of candidate papers, one inner array per source paper.
 * Each candidate: { id, futureCiters? }.
 */
export function filterOverlap(citations, previousIds, options = {}) {
  if (!Array.isArray(citations)) throw new TypeError('citations must be an array');
  const previous = new Set(previousIds ?? []);
  const alpha = options.overlapFraction ?? DEFAULT_OVERLAP_FRACTION;
  const limit = options.limit ?? DEFAULT_TRAVERSAL_LIMIT;
  assertFiniteNumber(alpha, 'overlapFraction');
  if (alpha <= 0 || alpha > 1) throw new RangeError('overlapFraction must be in (0, 1]');
  assertNonNegativeInteger(limit, 'limit');
  if (limit === 0) return [];

  const sourceCount = citations.length;
  if (sourceCount === 0) return [];
  const thetaO = Math.ceil(alpha * sourceCount);

  const overlapCounts = new Map();
  const citers = new Map();
  for (const list of citations) {
    if (!Array.isArray(list)) throw new TypeError('each citation list must be an array');
    const seen = new Set();
    for (const candidate of list) {
      if (!candidate || typeof candidate !== 'object') throw new TypeError('candidate must be an object');
      assertNonEmptyString(candidate.id, 'candidate.id');
      const futureCiters = candidate.futureCiters ?? 0;
      assertNonNegativeInteger(futureCiters, 'candidate.futureCiters');
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      overlapCounts.set(candidate.id, (overlapCounts.get(candidate.id) ?? 0) + 1);
      citers.set(candidate.id, Math.max(citers.get(candidate.id) ?? 0, futureCiters));
    }
  }

  const bins = new Map();
  for (const [id, overlap] of overlapCounts) {
    if (previous.has(id)) continue;
    if (!bins.has(overlap)) bins.set(overlap, []);
    bins.get(overlap).push(id);
  }

  const overlaps = [...bins.keys()].sort((a, b) => b - a);
  const out = [];
  for (const overlap of overlaps) {
    if (overlap < thetaO || out.length >= limit) break;
    const bin = bins.get(overlap).slice().sort((a, b) => {
      const ca = citers.get(a) ?? 0;
      const cb = citers.get(b) ?? 0;
      if (cb !== ca) return cb - ca;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const remaining = limit - out.length;
    out.push(...bin.slice(0, remaining));
  }
  return out;
}

/**
 * Select source papers for traversal from high-scoring summaries.
 */
export function selectTraversalSources(summaries, options = {}) {
  if (!Array.isArray(summaries)) throw new TypeError('summaries must be an array');
  const threshold = options.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;
  assertNonNegativeInteger(threshold, 'scoreThreshold');
  const ids = new Set();
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object') throw new TypeError('summary must be an object');
    assertNonNegativeInteger(summary.relevanceScore, 'summary.relevanceScore');
    if (summary.relevanceScore >= threshold) ids.add(summary.docId);
  }
  return [...ids].sort();
}

/**
 * Render accumulated evidence state into prompt text.
 */
export function renderEvidenceContext(state, options = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  const maxEntries = options.maxEntries ?? 15;
  assertNonNegativeInteger(maxEntries, 'maxEntries');
  const summaries = Array.isArray(state.summaries) ? state.summaries : [];
  if (summaries.length === 0) {
    return 'No evidence has been gathered yet.';
  }
  const lines = summaries.slice(0, maxEntries).map((summary, i) => {
    const meta = summary.metadata ?? {};
    const metaParts = [];
    if (meta.journal) metaParts.push(`journal=${meta.journal}`);
    if (typeof meta.citationCount === 'number') metaParts.push(`citations=${meta.citationCount}`);
    if (meta.gene) metaParts.push(`gene=${meta.gene}`);
    const metaText = metaParts.length > 0 ? ` [${metaParts.join(', ')}]` : '';
    // Evidence identity is the chunk (docId#index), so the model can cite the exact passage.
    const evidenceId = summary.chunkId ?? summary.docId;
    return `${i + 1}. (${evidenceId}, score ${summary.relevanceScore}/10)${metaText} ${summary.summary}`;
  });
  return lines.join('\n');
}

/**
 * Create the evidence memory state container.
 */
export function createEvidenceState() {
  return { summaries: [], queries: [], traversed: [] };
}

/**
 * Accumulate gathered summaries into state, de-duplicating by chunkId and
 * keeping the highest relevance score per chunk.
 */
export function accumulateEvidence(state, summaries) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  if (!Array.isArray(summaries)) throw new TypeError('summaries must be an array');
  const byChunk = new Map();
  for (const summary of state.summaries ?? []) byChunk.set(summary.chunkId, summary);
  for (const summary of summaries) {
    if (!summary || typeof summary !== 'object') throw new TypeError('summary must be an object');
    assertNonEmptyString(summary.chunkId, 'summary.chunkId');
    const existing = byChunk.get(summary.chunkId);
    if (!existing || summary.relevanceScore > existing.relevanceScore) {
      byChunk.set(summary.chunkId, summary);
    }
  }
  const merged = [...byChunk.values()].sort((a, b) => {
    if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore;
    return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
  });
  state.summaries = merged;
  return state;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }

  const topK = config.topK ?? DEFAULT_TOP_K;
  const maxWords = config.maxWords ?? DEFAULT_SUMMARY_WORDS;
  const maxEntries = config.maxEntries ?? 15;
  const overlapFraction = config.overlapFraction ?? DEFAULT_OVERLAP_FRACTION;
  const traversalLimit = config.traversalLimit ?? DEFAULT_TRAVERSAL_LIMIT;
  const scoreThreshold = config.scoreThreshold ?? DEFAULT_SCORE_THRESHOLD;

  assertNonNegativeInteger(topK, 'config.topK');
  assertNonNegativeInteger(maxWords, 'config.maxWords');
  assertNonNegativeInteger(maxEntries, 'config.maxEntries');
  assertFiniteNumber(overlapFraction, 'config.overlapFraction');
  assertNonNegativeInteger(traversalLimit, 'config.traversalLimit');
  assertNonNegativeInteger(scoreThreshold, 'config.scoreThreshold');

  const state = createEvidenceState();

  const service = {
    state,
    ingest(documents, options = {}) {
      return buildDocumentStore(documents, options);
    },
    gather(store, query, options = {}) {
      const summaries = gatherEvidence(store, query, {
        topK: options.topK ?? topK,
        maxWords: options.maxWords ?? maxWords,
      });
      accumulateEvidence(state, summaries);
      state.queries.push(query);
      return summaries;
    },
    traverse(citations, options = {}) {
      const previous = options.previousIds ?? selectTraversalSources(state.summaries, {
        scoreThreshold: options.scoreThreshold ?? scoreThreshold,
      });
      const result = filterOverlap(citations, previous, {
        overlapFraction: options.overlapFraction ?? overlapFraction,
        limit: options.limit ?? traversalLimit,
      });
      state.traversed.push(...result);
      return result;
    },
    render(options = {}) {
      return renderEvidenceContext(state, { maxEntries: options.maxEntries ?? maxEntries });
    },
  };

  ctx.systemPrompt.section({
    name: `${PREFIX}:evidence`,
    order: 40,
    text: () => renderEvidenceContext(state, { maxEntries }),
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  return service;
}

export default { name, inject, apply };
