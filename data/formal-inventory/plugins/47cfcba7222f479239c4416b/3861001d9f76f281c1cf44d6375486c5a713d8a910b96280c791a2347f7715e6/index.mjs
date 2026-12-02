// LOCKED: false
// LOCKED: false
// Retrieval-based context memory (harness.role=contextMemory).
//
// Mechanism (paper stage 2, RAG): multi-granularity chunking at 512/256/128
// tokens with a 50-token overlap, deterministic local hashed embeddings into an
// in-memory vector store, query decomposition capped at 12 subqueries, per
// subquery cosine dense retrieval (top 40) + deterministic reranking (top 10),
// cross-subquery merge/dedupe, and passages injected into the model context with
// 'Source [x]:' prefixes. This extends the native agent loop; it never replaces
// turn/step control.
import { createHash } from 'node:crypto';

export const name = 'ctxmem-rag-retrieval';
export const inject = ['systemPrompt'];

const PREFIX = 'ctxmem-rag-retrieval';
const DEFAULT_CHUNK_SIZES = [512, 256, 128];
const DEFAULT_OVERLAP = 50;
const DEFAULT_SUBQUERY_LIMIT = 12;
const DEFAULT_TOP_K_DENSE = 40;
const DEFAULT_TOP_K_RERANK = 10;
const EMBED_DIM = 256;

// ---------- deterministic tokenizer / embedder ----------

export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('tokenize: text must be a string');
  return text.toLowerCase().match(/[a-z0-9]+/g) || [];
}

function hashToken(tok) {
  const h = createHash('sha256').update(tok).digest();
  return h.readUInt32BE(0);
}

// Deterministic bag-of-hashed-tokens embedding, L2-normalized. Local only.
export function embed(text, dim = EMBED_DIM) {
  if (typeof text !== 'string') throw new TypeError('embed: text must be a string');
  if (!Number.isInteger(dim) || dim <= 0) throw new TypeError('embed: dim must be a positive integer');
  const vec = new Float64Array(dim);
  const toks = tokenize(text);
  for (const t of toks) {
    const idx = hashToken(t) % dim;
    vec[idx] += 1;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) throw new TypeError('cosine: vectors must be same length');
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ---------- chunking ----------

// Split text into word tokens, then build overlapping windows of `size` tokens
// with `overlap` shared tokens. Returns array of strings.
export function chunkText(text, size, overlap) {
  if (typeof text !== 'string') throw new TypeError('chunkText: text must be a string');
  if (!Number.isInteger(size) || size <= 0) throw new TypeError('chunkText: size must be a positive integer');
  if (!Number.isInteger(overlap) || overlap < 0) throw new TypeError('chunkText: overlap must be a non-negative integer');
  if (overlap >= size) throw new RangeError('chunkText: overlap must be smaller than size');
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const step = size - overlap;
  const out = [];
  for (let start = 0; start < words.length; start += step) {
    const end = Math.min(start + size, words.length);
    out.push(words.slice(start, end).join(' '));
    if (end === words.length) break;
  }
  return out;
}

// Multi-granularity chunking: for each size in sizes, chunk with overlap.
export function multiChunk(text, sizes = DEFAULT_CHUNK_SIZES, overlap = DEFAULT_OVERLAP) {
  if (typeof text !== 'string') throw new TypeError('multiChunk: text must be a string');
  if (!Array.isArray(sizes) || sizes.length === 0) throw new TypeError('multiChunk: sizes must be a non-empty array');
  const chunks = [];
  for (const size of sizes) {
    if (!Number.isInteger(size) || size <= 0) throw new TypeError('multiChunk: sizes must be positive integers');
    const parts = chunkText(text, size, Math.min(overlap, size - 1));
    for (const p of parts) chunks.push({ size, text: p });
  }
  return chunks;
}

// ---------- subquery decomposition ----------

// Deterministic decomposition: split on sentence terminators and coordinating
// conjunctions, trim, drop empties, dedupe case-insensitively, cap at limit.
export function decomposeQuery(query, limit = DEFAULT_SUBQUERY_LIMIT) {
  if (typeof query !== 'string') throw new TypeError('decomposeQuery: query must be a string');
  if (!Number.isInteger(limit) || limit <= 0) throw new TypeError('decomposeQuery: limit must be a positive integer');
  const raw = query
    .split(/[?.!;]+|\band\b|\balso\b|\bplus\b/gi)
    .map(s => s.trim())
    .filter(s => s.length > 0);
  const uniq = [];
  const seen = new Set();
  for (const s of raw) {
    const key = s.toLowerCase();
    if (!seen.has(key)) { seen.add(key); uniq.push(s); }
    if (uniq.length >= limit) break;
  }
  if (uniq.length === 0 && query.trim().length > 0) uniq.push(query.trim());
  return uniq;
}

// ---------- reranker (deterministic term-overlap, pluggable) ----------

export function rerankScore(query, passage) {
  const q = new Set(tokenize(query));
  const p = tokenize(passage);
  if (q.size === 0 || p.length === 0) return 0;
  let hits = 0;
  for (const t of p) if (q.has(t)) hits++;
  return hits / Math.sqrt(p.length);
}

// ---------- vector store ----------

export class VectorStore {
  constructor(dim = EMBED_DIM) {
    this.dim = dim;
    this.items = [];
  }
  add(text, meta = {}) {
    if (typeof text !== 'string') throw new TypeError('VectorStore.add: text must be a string');
    const vec = embed(text, this.dim);
    const id = this.items.length;
    this.items.push({ id, text, meta, vec });
    return id;
  }
  addDocument(docText, meta = {}, sizes = DEFAULT_CHUNK_SIZES, overlap = DEFAULT_OVERLAP) {
    const chunks = multiChunk(docText, sizes, overlap);
    const ids = [];
    for (const c of chunks) ids.push(this.add(c.text, { ...meta, chunkSize: c.size }));
    return ids;
  }
  search(queryVec, topK = DEFAULT_TOP_K_DENSE) {
    if (!Number.isInteger(topK) || topK <= 0) throw new TypeError('VectorStore.search: topK must be a positive integer');
    const scored = this.items.map(it => ({ item: it, score: cosine(queryVec, it.vec) }));
    scored.sort((a, b) => b.score - a.score || a.item.id - b.item.id);
    return scored.slice(0, topK);
  }
}

// ---------- retrieval pipeline ----------

// Full pipeline: decompose -> dense topK per subquery -> rerank -> topN ->
// merge/dedupe across subqueries -> renumber with Source [x]:
export function retrieve(store, query, opts = {}) {
  if (!(store instanceof VectorStore)) throw new TypeError('retrieve: store must be a VectorStore');
  if (typeof query !== 'string') throw new TypeError('retrieve: query must be a string');
  const subLimit = opts.subqueryLimit ?? DEFAULT_SUBQUERY_LIMIT;
  const topK = opts.topK ?? DEFAULT_TOP_K_DENSE;
  const topN = opts.topN ?? DEFAULT_TOP_K_RERANK;
  const reranker = typeof opts.reranker === 'function' ? opts.reranker : rerankScore;
  const subqueries = decomposeQuery(query, subLimit);
  const merged = new Map();
  for (const sq of subqueries) {
    const qv = embed(sq, store.dim);
    const dense = store.search(qv, topK);
    const reranked = dense
      .map(d => ({ ...d, rerank: reranker(sq, d.item.text) }))
      .sort((a, b) => b.rerank - a.rerank || b.score - a.score || a.item.id - b.item.id)
      .slice(0, topN);
    for (const r of reranked) {
      const key = r.item.text;
      if (!merged.has(key)) merged.set(key, r);
    }
  }
  const ordered = [...merged.values()].sort((a, b) => b.rerank - a.rerank || b.score - a.score || a.item.id - b.item.id);
  return ordered.map((r, i) => ({ source: i + 1, text: r.item.text, meta: r.item.meta, score: r.score, rerank: r.rerank }));
}

export function formatContext(passages) {
  if (!Array.isArray(passages)) throw new TypeError('formatContext: passages must be an array');
  return passages.map(p => `Source [${p.source}]: ${p.text}`).join('\n\n');
}

// ---------- plugin apply ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  const sizes = config.chunkSizes ?? DEFAULT_CHUNK_SIZES;
  const overlap = config.overlap ?? DEFAULT_OVERLAP;
  const subLimit = config.subqueryLimit ?? DEFAULT_SUBQUERY_LIMIT;
  const topK = config.topK ?? DEFAULT_TOP_K_DENSE;
  const topN = config.topN ?? DEFAULT_TOP_K_RERANK;
  const store = new VectorStore();

  const docs = Array.isArray(config.documents) ? config.documents : [];
  for (const d of docs) {
    if (typeof d === 'string') store.addDocument(d, {}, sizes, overlap);
    else if (d && typeof d.text === 'string') store.addDocument(d.text, d.meta || {}, sizes, overlap);
  }

  const state = { query: config.query || '' };

  const service = {
    addDocument(text, meta) { return store.addDocument(text, meta || {}, sizes, overlap); },
    setQuery(q) { if (typeof q !== 'string') throw new TypeError('setQuery: query must be a string'); state.query = q; },
    getQuery() { return state.query; },
    retrieve(q) { return retrieve(store, q ?? state.query, { subqueryLimit: subLimit, topK, topN }); },
    buildContext(q) { return formatContext(this.retrieve(q)); },
    size() { return store.items.length; },
  };

  if (typeof ctx.provide === 'function') ctx.provide(`${PREFIX}.service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    // Dynamic context: re-evaluated on every assemble for the current query.
    ctx.systemPrompt.context({
      name: `${PREFIX}.retrieved`,
      order: 50,
      text: () => {
        if (!state.query) return '';
        const passages = service.retrieve(state.query);
        if (passages.length === 0) return '';
        return formatContext(passages);
      },
    });
  }

  return service;
}

export default { name, inject, apply };