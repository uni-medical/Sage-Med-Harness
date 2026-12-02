// LOCKED: false
// LOCKED: false
// ESCARGOT-style shared variable table: a process-local, deterministic store for
// structured intermediate variables that is injected into the dynamic prompt
// context, so later reasoning steps can reference facts by name instead of
// restating their contents. Pure in-memory state, no I/O.

const PREFIX = 'escargot-memory';
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_CHARS = 4000;
const DEFAULT_TOP_K = 3;
const MAX_VALUE_DEPTH = 6;
const MAX_VALUE_NODES = 2000;
const MIN_VALUE_CHARS = 24;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertName(name) {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('variable name must be a non-empty string');
  }
  if (!NAME_PATTERN.test(name)) {
    throw new TypeError('variable name must match /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/');
  }
  return name;
}

function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxEntries = Number.isInteger(cfg.maxEntries) && cfg.maxEntries > 0 ? cfg.maxEntries : DEFAULT_MAX_ENTRIES;
  const maxChars = Number.isInteger(cfg.maxChars) && cfg.maxChars > 0 ? cfg.maxChars : DEFAULT_MAX_CHARS;
  const topK = Number.isInteger(cfg.topK) && cfg.topK > 0 ? cfg.topK : DEFAULT_TOP_K;
  return { maxEntries, maxChars, topK };
}

// Keep caller-owned objects from mutating stored state (and vice versa).
function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

// Deterministic structural summary of an arbitrary JSON-ish value.
export function summarizeValue(value) {
  let nodes = 0;
  let truncated = false;
  function walk(v, depth) {
    nodes += 1;
    if (nodes > MAX_VALUE_NODES) {
      truncated = true;
      return { kind: 'truncated' };
    }
    if (depth > MAX_VALUE_DEPTH) {
      truncated = true;
      return { kind: 'depth-limit' };
    }
    if (v === null) return { kind: 'null' };
    if (Array.isArray(v)) {
      return { kind: 'array', length: v.length, sample: v.slice(0, 3).map((x) => walk(x, depth + 1)) };
    }
    if (isPlainObject(v)) {
      const keys = Object.keys(v).sort();
      return { kind: 'object', keys: keys.slice(0, 12), keyCount: keys.length };
    }
    if (typeof v === 'number') return { kind: 'number', value: Number.isFinite(v) ? v : String(v) };
    if (typeof v === 'boolean') return { kind: 'boolean', value: v };
    if (typeof v === 'string') return { kind: 'string', length: v.length };
    return { kind: typeof v };
  }
  const summary = walk(value, 0);
  return { summary, truncated };
}

// Deterministic compact serialization with a hard character budget.
export function serializeValue(value, maxChars) {
  const budget = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_CHARS;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = undefined;
  }
  if (typeof text !== 'string') {
    text = String(value);
  }
  if (text.length <= budget) {
    return { text, truncated: false, originalLength: text.length };
  }
  return { text: text.slice(0, budget), truncated: true, originalLength: text.length };
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 1);
}

function termCounts(tokens) {
  const counts = new Map();
  for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
  return counts;
}

// Deterministic bag-of-words cosine similarity in [0,1].
export function cosineSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const ca = termCounts(ta);
  const cb = termCounts(tb);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const v of ca.values()) na += v * v;
  for (const v of cb.values()) nb += v * v;
  for (const [term, v] of ca) {
    const w = cb.get(term);
    if (w) dot += v * w;
  }
  if (na === 0 || nb === 0) return 0;
  // One sqrt keeps the squared-norm product exact, so identical inputs score 1.
  const denom = Math.sqrt(na * nb);
  if (!(denom > 0) || !Number.isFinite(denom)) return 0;
  const sim = dot / denom;
  if (!Number.isFinite(sim)) return 0;
  return sim > 1 ? 1 : sim < 0 ? 0 : sim;
}

// Pure store: no I/O, deterministic ordering.
export function createVariableStore(config) {
  const cfg = normalizeConfig(config);
  const entries = new Map();
  let seq = 0;

  function evictIfNeeded() {
    while (entries.size > cfg.maxEntries) {
      let oldestKey = null;
      let oldestSeq = Infinity;
      for (const [key, entry] of entries) {
        if (entry.seq < oldestSeq) {
          oldestSeq = entry.seq;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      entries.delete(oldestKey);
    }
  }

  return {
    config: cfg,
    set(name, value, meta) {
      assertName(name);
      seq += 1;
      const stored = cloneValue(value);
      const { summary, truncated } = summarizeValue(stored);
      const entry = {
        name,
        value: stored,
        seq,
        summary,
        summaryTruncated: truncated,
        meta: isPlainObject(meta) ? { ...meta } : {},
      };
      entries.set(name, entry);
      evictIfNeeded();
      return { name, seq: entry.seq, summary, summaryTruncated: truncated };
    },
    get(name) {
      assertName(name);
      const entry = entries.get(name);
      return entry ? cloneValue(entry.value) : undefined;
    },
    has(name) {
      assertName(name);
      return entries.has(name);
    },
    delete(name) {
      assertName(name);
      return entries.delete(name);
    },
    clear() {
      entries.clear();
      seq = 0;
    },
    names() {
      return [...entries.keys()].sort();
    },
    size() {
      return entries.size;
    },
    list() {
      return [...entries.values()]
        .sort((a, b) => a.seq - b.seq)
        .map((e) => ({ name: e.name, seq: e.seq, summary: e.summary, summaryTruncated: e.summaryTruncated, meta: { ...e.meta } }));
    },
    search(query, topK) {
      if (typeof query !== 'string') return [];
      const k = Number.isInteger(topK) && topK > 0 ? topK : cfg.topK;
      const scored = [];
      for (const entry of entries.values()) {
        const haystack = `${entry.name} ${JSON.stringify(entry.summary)} ${entry.meta.label || ''}`;
        const score = cosineSimilarity(query, haystack);
        if (score > 0) scored.push({ name: entry.name, score, seq: entry.seq });
      }
      scored.sort((a, b) => (b.score - a.score) || (a.seq - b.seq));
      return scored.slice(0, k);
    },
  };
}

function headerFor(total, shown) {
  return `Shared variable table (${total} entries, showing ${shown}):`;
}

function footerFor(omitted) {
  return omitted > 0 ? `\n(${omitted} further variable(s) omitted for budget.)` : '';
}

// Build the prompt text for a given store snapshot and optional query.
// The rendered text never exceeds the character budget, and an oversized value is
// trimmed (head preview) rather than dropped.
export function renderContext(store, options) {
  const opts = isPlainObject(options) ? options : {};
  const cfg = store.config;
  const query = typeof opts.query === 'string' ? opts.query : '';
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : cfg.maxChars;
  const all = store.list();
  if (all.length === 0) {
    return { text: '', included: [], omitted: 0, truncated: false };
  }

  let selected;
  if (query.trim() !== '') {
    // A query focuses the injected table on the single best-matching variable.
    const hits = store.search(query, 1);
    if (hits.length === 0) {
      return { text: '', included: [], omitted: all.length, truncated: false };
    }
    const best = hits[0].name;
    selected = all.filter((entry) => entry.name === best);
  } else {
    selected = all;
  }

  // Reserve the widest header/footer pair up front so the whole text stays in budget.
  const budget = Math.max(0, maxChars - headerFor(all.length, selected.length).length - 1 - footerFor(all.length).length);

  const lines = [];
  const included = [];
  let used = 0;
  let truncated = false;
  for (const entry of selected) {
    const prefix = `- ${entry.name} (${entry.summary.kind}${entry.summaryTruncated ? ', summary-truncated' : ''}): `;
    const suffix = ' …[truncated]';
    const remaining = budget - used;
    const first = lines.length === 0;
    if (!first && remaining < prefix.length + suffix.length + MIN_VALUE_CHARS) {
      truncated = true;
      break;
    }
    // Budget the per-entry value after the line prefix/suffix, so the entry still fits.
    const valueBudget = Math.max(MIN_VALUE_CHARS, remaining - prefix.length - suffix.length);
    const ser = serializeValue(store.get(entry.name), valueBudget);
    if (ser.truncated) truncated = true;
    const line = `${prefix}${ser.text}${ser.truncated ? suffix : ''}`;
    lines.push(line);
    included.push(entry.name);
    used += line.length + 1;
  }

  const omitted = all.length - included.length;
  return {
    text: `${headerFor(all.length, included.length)}\n${lines.join('\n')}${footerFor(omitted)}`,
    included,
    omitted,
    truncated,
  };
}

export const name = `${PREFIX}`;
export const inject = ['systemPrompt'];

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const store = createVariableStore(config);
  const cfg = store.config;
  let lastQuery = '';

  const service = {
    set: (n, v, meta) => store.set(n, v, meta),
    get: (n) => store.get(n),
    has: (n) => store.has(n),
    delete: (n) => store.delete(n),
    clear: () => store.clear(),
    names: () => store.names(),
    size: () => store.size(),
    list: () => store.list(),
    search: (q, k) => store.search(q, k),
    setQuery: (q) => {
      lastQuery = typeof q === 'string' ? q : '';
      return lastQuery;
    },
    getQuery: () => lastQuery,
    render: (opts) => renderContext(store, { query: lastQuery, ...(isPlainObject(opts) ? opts : {}) }),
    config: { ...cfg },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}.variables`, service);
  }

  ctx.systemPrompt.context({
    name: `${PREFIX}.variables`,
    order: 40,
    interpolate: false,
    text: () => {
      const rendered = renderContext(store, { query: lastQuery });
      if (rendered.text === '') return '';
      return `[${PREFIX}] Structured variables carried across reasoning steps. Reference them by name instead of restating their contents.\n${rendered.text}`;
    },
  });

  return service;
}

export default { name, inject, apply };