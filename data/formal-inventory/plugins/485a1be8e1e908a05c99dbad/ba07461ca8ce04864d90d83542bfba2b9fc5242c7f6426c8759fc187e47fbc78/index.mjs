// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'ma-rag-evolving-context';
export const inject = ['systemPrompt'];

const PLUGIN_PREFIX = 'maragEvolvingContext';
const CONTEXT_NAME = `${PLUGIN_PREFIX}:state`;
const DEFAULT_MAX_DOCS = 8;
const DEFAULT_MAX_HISTORY = 8;
const DEFAULT_MAX_DOC_CHARS = 1200;
const DEFAULT_MAX_HISTORY_CHARS = 1200;
const DEFAULT_SCORE_MIN = 0;
const DEFAULT_SCORE_MAX = 10;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampInt(v, min, max, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const n = Math.trunc(v);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeText(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/\r\n/g, '\n').trim();
}

function truncateText(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars);
}

/**
 * Normalize a document record. Returns null for invalid input.
 * A document is { id?, text, source?, score? }.
 */
export function normalizeDocument(raw) {
  if (!isPlainObject(raw)) return null;
  const text = normalizeText(raw.text);
  if (text.length === 0) return null;
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  const source = typeof raw.source === 'string' ? raw.source : null;
  const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null;
  return { id, text, source, score };
}

/**
 * Stable dedupe key for a document. Prefer explicit id, else source+text hash-ish key.
 */
export function documentKey(doc) {
  if (!doc) return null;
  if (doc.id) return `id:${doc.id}`;
  const src = doc.source || '';
  return `txt:${src}\u0000${doc.text}`;
}

/**
 * Merge new documents into an existing document pool.
 * - invalid docs are dropped
 * - duplicates (by key) keep the first occurrence
 * - order is preserved (existing first, then new)
 * - result is truncated to maxDocs (existing docs are kept preferentially)
 */
export function mergeDocuments(existing, incoming, options = {}) {
  const maxDocs = clampInt(options.maxDocs, 1, 1000, DEFAULT_MAX_DOCS);
  const base = Array.isArray(existing) ? existing : [];
  const add = Array.isArray(incoming) ? incoming : [];
  const seen = new Set();
  const out = [];
  for (const raw of base) {
    const doc = normalizeDocument(raw);
    if (!doc) continue;
    const key = documentKey(doc);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(doc);
    if (out.length >= maxDocs) return out;
  }
  for (const raw of add) {
    const doc = normalizeDocument(raw);
    if (!doc) continue;
    const key = documentKey(doc);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(doc);
    if (out.length >= maxDocs) return out;
  }
  return out;
}

/**
 * Normalize a candidate answer record. Returns null for invalid input.
 * A candidate is { id?, text, score }.
 */
export function normalizeCandidate(raw) {
  if (!isPlainObject(raw)) return null;
  const text = normalizeText(raw.text);
  if (text.length === 0) return null;
  const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null;
  if (score === null) return null;
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  return { id, text, score };
}

/**
 * Rank candidates by score descending; ties broken by original index (stable).
 * Invalid candidates are dropped. Scores are clamped to [scoreMin, scoreMax].
 */
export function rankCandidates(candidates, options = {}) {
  const scoreMin = typeof options.scoreMin === 'number' && Number.isFinite(options.scoreMin) ? options.scoreMin : DEFAULT_SCORE_MIN;
  const scoreMax = typeof options.scoreMax === 'number' && Number.isFinite(options.scoreMax) ? options.scoreMax : DEFAULT_SCORE_MAX;
  const maxHistory = clampInt(options.maxHistory, 1, 1000, DEFAULT_MAX_HISTORY);
  const list = Array.isArray(candidates) ? candidates : [];
  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const c = normalizeCandidate(list[i]);
    if (!c) continue;
    const clamped = Math.min(scoreMax, Math.max(scoreMin, c.score));
    normalized.push({ ...c, score: clamped, _idx: i });
  }
  normalized.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a._idx - b._idx;
  });
  return normalized.slice(0, maxHistory).map(({ _idx, ...rest }) => rest);
}

/**
 * Render the evolving context block as a string.
 * Deterministic: same state -> same string.
 */
export function renderContext(state, options = {}) {
  const maxDocChars = clampInt(options.maxDocChars, 1, 100000, DEFAULT_MAX_DOC_CHARS);
  const maxHistoryChars = clampInt(options.maxHistoryChars, 1, 100000, DEFAULT_MAX_HISTORY_CHARS);
  const docs = Array.isArray(state && state.documents) ? state.documents : [];
  const history = Array.isArray(state && state.history) ? state.history : [];
  const lines = [];
  lines.push('[MA-RAG evolving context]');
  lines.push('Document context (Dt):');
  if (docs.length === 0) {
    lines.push('- (empty)');
  } else {
    for (let i = 0; i < docs.length; i += 1) {
      const d = docs[i];
      const src = d.source ? ` source=${d.source}` : '';
      const body = truncateText(d.text, maxDocChars);
      lines.push(`- [D${i + 1}]${src} ${body}`);
    }
  }
  lines.push('History context (Ht, ranked by quality score, higher is better):');
  if (history.length === 0) {
    lines.push('- (empty)');
  } else {
    for (let i = 0; i < history.length; i += 1) {
      const h = history[i];
      const body = truncateText(h.text, maxHistoryChars);
      lines.push(`- [H${i + 1}] score=${h.score} ${body}`);
    }
  }
  lines.push('Note: history entries may be incorrect; use them as ranked references, not ground truth.');
  return lines.join('\n');
}

/**
 * Create an in-memory evolving context store.
 * Pure state container; no I/O, no timers.
 */
export function createStore(config = {}) {
  const maxDocs = clampInt(config.maxDocs, 1, 1000, DEFAULT_MAX_DOCS);
  const maxHistory = clampInt(config.maxHistory, 1, 1000, DEFAULT_MAX_HISTORY);
  const scoreMin = typeof config.scoreMin === 'number' && Number.isFinite(config.scoreMin) ? config.scoreMin : DEFAULT_SCORE_MIN;
  const scoreMax = typeof config.scoreMax === 'number' && Number.isFinite(config.scoreMax) ? config.scoreMax : DEFAULT_SCORE_MAX;
  const maxDocChars = clampInt(config.maxDocChars, 1, 100000, DEFAULT_MAX_DOC_CHARS);
  const maxHistoryChars = clampInt(config.maxHistoryChars, 1, 100000, DEFAULT_MAX_HISTORY_CHARS);
  const warmStart = Array.isArray(config.warmStartDocuments) ? config.warmStartDocuments : [];

  let documents = mergeDocuments([], warmStart, { maxDocs });
  let history = [];
  let round = 0;

  function snapshot() {
    return {
      round,
      documents: documents.map((d) => ({ ...d })),
      history: history.map((h) => ({ ...h })),
    };
  }

  function addDocuments(incoming) {
    documents = mergeDocuments(documents, incoming, { maxDocs });
    return snapshot();
  }

  function setHistory(candidates) {
    history = rankCandidates(candidates, { maxHistory, scoreMin, scoreMax });
    return snapshot();
  }

  function advanceRound() {
    round += 1;
    return snapshot();
  }

  function reset() {
    documents = mergeDocuments([], warmStart, { maxDocs });
    history = [];
    round = 0;
    return snapshot();
  }

  function render() {
    return renderContext({ documents, history }, { maxDocChars, maxHistoryChars });
  }

  return { snapshot, addDocuments, setHistory, advanceRound, reset, render };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('ma-rag-evolving-context: ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('ma-rag-evolving-context: ctx.systemPrompt.context is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const store = createStore(cfg);

  const service = {
    name: PLUGIN_PREFIX,
    snapshot: () => store.snapshot(),
    addDocuments: (docs) => store.addDocuments(docs),
    setHistory: (candidates) => store.setHistory(candidates),
    advanceRound: () => store.advanceRound(),
    reset: () => store.reset(),
    render: () => store.render(),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PLUGIN_PREFIX, service);
  }

  const order = typeof cfg.order === 'number' && Number.isFinite(cfg.order) ? cfg.order : 40;

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order,
    text: () => store.render(),
  });

  return service;
}

export default { name, inject, apply };
