// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'chemcrow-rag-context';
export const inject = ['systemPrompt'];

const PREFIX = 'chemcrow-rag-context';
const TOOL_SECTION = PREFIX + ':tools';
const RAG_CONTEXT = PREFIX + ':retrieval';

const DEFAULT_MAX_CHARS = 600;
const DEFAULT_TOP_K = 3;
const DEFAULT_MAX_SUMMARY_CHARS = 240;
const DEFAULT_DIM = 256;

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(label + ' must be a non-empty string');
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(label + ' must be a positive integer');
  }
}

// Deterministic tokenizer: lowercase, split on non-alphanumeric, drop empties.
export function tokenize(text) {
  assertNonEmptyString(text, 'text');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

// Deterministic bag-of-words vector: hashed into a fixed-dim sparse map.
export function embedText(text, dim = DEFAULT_DIM) {
  assertNonEmptyString(text, 'text');
  assertPositiveInt(dim, 'dim');
  const vec = new Map();
  for (const token of tokenize(text)) {
    const h = createHash('sha256').update(token).digest();
    const idx = h.readUInt32BE(0) % dim;
    const sign = (h[4] & 1) === 0 ? 1 : -1;
    vec.set(idx, (vec.get(idx) || 0) + sign);
  }
  return vec;
}

export function cosineSimilarity(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) {
    throw new TypeError('cosineSimilarity expects two Map vectors');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of a.values()) na += v * v;
  for (const v of b.values()) nb += v * v;
  if (na === 0 || nb === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) {
    const w = large.get(k);
    if (w !== undefined) dot += v * w;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// Split text into chunks on paragraph boundaries, then sentence boundaries,
// then hard character windows. Deterministic and dependency-free.
export function chunkText(text, maxChars = DEFAULT_MAX_CHARS) {
  assertNonEmptyString(text, 'text');
  assertPositiveInt(maxChars, 'maxChars');
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => p.length > 0);
  const chunks = [];
  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      chunks.push(para);
      continue;
    }
    const sentences = para.split(/(?<=[.!?])\s+/).filter((s) => s.length > 0);
    let buf = '';
    for (const s of sentences) {
      if (s.length > maxChars) {
        if (buf) {
          chunks.push(buf);
          buf = '';
        }
        for (let i = 0; i < s.length; i += maxChars) {
          chunks.push(s.slice(i, i + maxChars));
        }
        continue;
      }
      if (buf.length === 0) {
        buf = s;
      } else if (buf.length + 1 + s.length <= maxChars) {
        buf = buf + ' ' + s;
      } else {
        chunks.push(buf);
        buf = s;
      }
    }
    if (buf) chunks.push(buf);
  }
  return chunks;
}

// Deterministic query-relevant summary: pick the sentence with the highest
// token overlap with the query, fall back to the chunk head.
export function summarizeChunk(chunk, query, maxChars = DEFAULT_MAX_SUMMARY_CHARS) {
  assertNonEmptyString(chunk, 'chunk');
  assertNonEmptyString(query, 'query');
  assertPositiveInt(maxChars, 'maxChars');
  const queryTokens = new Set(tokenize(query));
  const sentences = chunk.split(/(?<=[.!?])\s+/).filter((s) => s.length > 0);
  let best = null;
  let bestScore = -1;
  for (const s of sentences) {
    let score = 0;
    for (const t of tokenize(s)) if (queryTokens.has(t)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  const chosen = best === null ? chunk : best;
  return chosen.length <= maxChars ? chosen : chosen.slice(0, maxChars - 1) + '\u2026';
}

// Render the static tool inventory (names, utility descriptions, I/O formats)
// that the paper hands to the model alongside the task prompt.
export function renderToolList(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const lines = ['Available tools (name | description | input -> output):'];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const n = typeof t.name === 'string' && t.name.length > 0 ? t.name : '(unnamed)';
    const d = typeof t.description === 'string' ? t.description : '';
    const i = typeof t.input === 'string' && t.input.length > 0 ? t.input : 'unspecified';
    const o = typeof t.output === 'string' && t.output.length > 0 ? t.output : 'unspecified';
    lines.push('- ' + n + ' | ' + d + ' | ' + i + ' -> ' + o);
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

// Validate a runtime tool inventory and copy the fields the prompt renders.
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) {
    throw new TypeError('tools must be an array of tool descriptors');
  }
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object') {
      throw new TypeError('each tool descriptor must be an object');
    }
    assertNonEmptyString(tool.name, 'tool.name');
    return {
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      input: typeof tool.input === 'string' ? tool.input : '',
      output: typeof tool.output === 'string' ? tool.output : '',
    };
  });
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (
    !ctx.systemPrompt ||
    typeof ctx.systemPrompt.section !== 'function' ||
    typeof ctx.systemPrompt.context !== 'function'
  ) {
    throw new TypeError('ctx.systemPrompt.section/context is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const topK = Number.isInteger(cfg.topK) && cfg.topK > 0 ? cfg.topK : DEFAULT_TOP_K;
  const maxChars = Number.isInteger(cfg.maxChars) && cfg.maxChars > 0 ? cfg.maxChars : DEFAULT_MAX_CHARS;
  const maxSummaryChars =
    Number.isInteger(cfg.maxSummaryChars) && cfg.maxSummaryChars > 0
      ? cfg.maxSummaryChars
      : DEFAULT_MAX_SUMMARY_CHARS;
  const dim = Number.isInteger(cfg.dim) && cfg.dim > 0 ? cfg.dim : DEFAULT_DIM;

  // The generated install patch carries no plugin config, so every registrable
  // piece of state starts empty and is filled through the service below.
  const state = {
    tools: [],
    documents: new Map(),
    query: '',
  };

  // Runtime tool-inventory entry point: the host assembles the section lazily,
  // so a registration is visible to the very next ctx.systemPrompt.assemble().
  function setTools(tools) {
    state.tools = normalizeTools(tools);
    return state.tools.length;
  }

  function addTool(tool) {
    return setTools([...state.tools, tool]);
  }

  function listTools() {
    return state.tools.map((t) => ({ ...t }));
  }

  // Index one document. Adding the same document name again replaces the
  // previous chunks so citations stay unique per document name even when a
  // caller re-registers its sources for a new turn or agent.
  function indexDocument(docName, text) {
    assertNonEmptyString(docName, 'docName');
    assertNonEmptyString(text, 'text');
    const chunks = chunkText(text, maxChars);
    const entries = chunks.map((chunk, i) => ({
      docName,
      index: i,
      text: chunk,
      vector: embedText(chunk, dim),
    }));
    state.documents.set(docName, { docName, entries });
    return entries.length;
  }

  function retrieve(query, k) {
    const effectiveQuery = query === undefined ? state.query : query;
    assertNonEmptyString(effectiveQuery, 'query');
    const limit = k === undefined ? topK : k;
    assertPositiveInt(limit, 'k');
    const qv = embedText(effectiveQuery, dim);
    const scored = [];
    for (const doc of state.documents.values()) {
      for (const e of doc.entries) {
        scored.push({ entry: e, score: cosineSimilarity(qv, e.vector) });
      }
    }
    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.entry.docName.localeCompare(b.entry.docName) ||
        a.entry.index - b.entry.index
    );
    return scored.slice(0, limit).map(({ entry, score }) => ({
      docName: entry.docName,
      index: entry.index,
      score,
      summary: summarizeChunk(entry.text, effectiveQuery, maxSummaryChars),
    }));
  }

  // Re-rendered from current state on every assemble: the query is embedded
  // again and each hit's summary sentence is re-selected for that query.
  function renderRetrieval() {
    if (state.documents.size === 0 || state.query.trim().length === 0) return '';
    const hits = retrieve(state.query, topK);
    if (hits.length === 0) return '';
    const lines = ['Retrieved context for query: ' + state.query];
    for (const h of hits) {
      lines.push('- [' + h.docName + '#' + h.index + '] ' + h.summary);
    }
    return lines.join('\n');
  }

  function setQuery(q) {
    assertNonEmptyString(q, 'query');
    state.query = q;
  }

  function reset() {
    state.tools = [];
    state.documents.clear();
    state.query = '';
    return true;
  }

  // Apply-time config remains supported, but it is not the only entry point:
  // a generated Profile install receives {} and registers tools at runtime.
  if (cfg.tools !== undefined) {
    setTools(cfg.tools);
  }
  if (typeof cfg.query === 'string' && cfg.query.trim().length > 0) {
    state.query = cfg.query;
  }

  // Both prompt inputs are registered unconditionally with state-reading text
  // so the runtime entry points exist before any document/tool is registered.
  // The host drops empty text from the rendered prompt while keeping the named
  // entry in the assembly.
  ctx.systemPrompt.section({
    name: TOOL_SECTION,
    order: 900,
    text: () => renderToolList(state.tools),
  });

  ctx.systemPrompt.context({
    name: RAG_CONTEXT,
    order: 910,
    text: () => renderRetrieval(),
  });

  const service = {
    addDocument: indexDocument,
    setQuery,
    getQuery() {
      return state.query;
    },
    retrieve,
    documentCount() {
      return state.documents.size;
    },
    chunkCount() {
      let n = 0;
      for (const doc of state.documents.values()) n += doc.entries.length;
      return n;
    },
    setTools,
    addTool,
    listTools,
    reset,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  return service;
}