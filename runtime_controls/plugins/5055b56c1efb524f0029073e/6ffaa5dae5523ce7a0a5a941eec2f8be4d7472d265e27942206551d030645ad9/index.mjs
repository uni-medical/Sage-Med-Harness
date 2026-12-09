// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'kosmos-world-model-context';
export const inject = ['systemPrompt'];

const PREFIX = 'kosmosWorldModel';
const SECTION_NAME = `${PREFIX}:shared-state`;
const CONTEXT_NAME = `${PREFIX}:entries`;
const SERVICE_KEY = `${PREFIX}Store`;

const TASK_TYPES = new Set(['data-analysis', 'literature-search', 'hypothesis', 'synthesis', 'other']);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeTaskType(taskType) {
  const t = assertNonEmptyString(taskType, 'taskType');
  if (!TASK_TYPES.has(t)) {
    throw new TypeError(`taskType must be one of ${[...TASK_TYPES].join(', ')}`);
  }
  return t;
}

function normalizeStringArray(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of strings`);
  return value.map((v, i) => assertNonEmptyString(v, `${label}[${i}]`));
}

function normalizeEvidence(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('evidence must be an array');
  return value.map((item, i) => {
    if (item === null || typeof item !== 'object') {
      throw new TypeError(`evidence[${i}] must be an object`);
    }
    const kind = assertNonEmptyString(item.kind, `evidence[${i}].kind`);
    const ref = assertNonEmptyString(item.ref, `evidence[${i}].ref`);
    const out = { kind, ref };
    if (item.note !== undefined && item.note !== null) {
      out.note = assertNonEmptyString(item.note, `evidence[${i}].note`);
    }
    return out;
  });
}

function tokenize(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1);
}

/**
 * Pure: build a normalized entry record from raw input.
 * Deterministic given (input, id, now).
 */
export function createEntry(input, { id, now } = {}) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('entry input must be an object');
  }
  const key = assertNonEmptyString(input.key, 'key');
  const taskType = normalizeTaskType(input.taskType);
  const summary = assertNonEmptyString(input.summary, 'summary');
  const evidence = normalizeEvidence(input.evidence);
  const tags = normalizeStringArray(input.tags, 'tags');
  const source = input.source === undefined || input.source === null
    ? null
    : assertNonEmptyString(input.source, 'source');
  return {
    id: id ?? randomUUID(),
    key,
    taskType,
    summary,
    evidence,
    tags,
    source,
    revision: 1,
    createdAt: now ?? new Date().toISOString(),
    updatedAt: now ?? new Date().toISOString(),
  };
}

/**
 * Pure: score an entry against a query. Returns 0 when no token matches.
 * Matches on summary, tags, key, taskType.
 */
export function scoreEntry(entry, query) {
  if (entry === null || typeof entry !== 'object') throw new TypeError('entry must be an object');
  const q = tokenize(query);
  if (q.length === 0) return 0;
  const haystack = new Set([
    ...tokenize(entry.summary),
    ...tokenize(entry.key),
    ...tokenize(entry.taskType),
    ...(entry.tags || []).flatMap((t) => tokenize(t)),
  ]);
  let hits = 0;
  for (const token of q) {
    if (haystack.has(token)) hits += 1;
  }
  return hits;
}

/**
 * Pure: rank entries by score, tie-break by updatedAt desc then id asc.
 * Filters out zero-score entries. Applies limit.
 */
export function rankEntries(entries, query, limit = 10) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(limit) || limit < 0) throw new TypeError('limit must be a non-negative integer');
  const scored = entries
    .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
    .filter((s) => s.score > 0);
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.entry.updatedAt !== b.entry.updatedAt) {
      return a.entry.updatedAt < b.entry.updatedAt ? 1 : -1;
    }
    return a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0;
  });
  return scored.slice(0, limit).map((s) => s.entry);
}

/**
 * Pure: render entries into a compact traceable text block.
 */
export function renderEntries(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (entries.length === 0) return '';
  const lines = [];
  for (const entry of entries) {
    lines.push(`- [${entry.taskType}] ${entry.key} (rev ${entry.revision}): ${entry.summary}`);
    if (entry.tags && entry.tags.length > 0) {
      lines.push(`  tags: ${entry.tags.join(', ')}`);
    }
    if (entry.source) {
      lines.push(`  source: ${entry.source}`);
    }
    for (const ev of entry.evidence || []) {
      lines.push(`  evidence(${ev.kind}): ${ev.ref}${ev.note ? ` — ${ev.note}` : ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * Pure: merge a new revision into an existing entry, preserving history.
 */
export function reviseEntry(existing, patch, { now } = {}) {
  if (existing === null || typeof existing !== 'object') throw new TypeError('existing must be an object');
  if (patch === null || typeof patch !== 'object') throw new TypeError('patch must be an object');
  const next = { ...existing };
  if (patch.taskType !== undefined) next.taskType = normalizeTaskType(patch.taskType);
  if (patch.summary !== undefined) next.summary = assertNonEmptyString(patch.summary, 'summary');
  if (patch.evidence !== undefined) next.evidence = normalizeEvidence(patch.evidence);
  if (patch.tags !== undefined) next.tags = normalizeStringArray(patch.tags, 'tags');
  if (patch.source !== undefined) {
    next.source = patch.source === null ? null : assertNonEmptyString(patch.source, 'source');
  }
  next.revision = (existing.revision || 1) + 1;
  next.updatedAt = now ?? new Date().toISOString();
  return next;
}

/**
 * In-memory store with revision history. Not exported as a class contract;
 * exposed through the plugin service.
 */
function createStore() {
  const byKey = new Map();
  const history = new Map();

  function put(input) {
    const key = assertNonEmptyString(input && input.key, 'key');
    const existing = byKey.get(key);
    let entry;
    if (existing) {
      entry = reviseEntry(existing, input);
      const hist = history.get(key) || [];
      hist.push(existing);
      history.set(key, hist);
    } else {
      entry = createEntry(input);
      history.set(key, []);
    }
    byKey.set(key, entry);
    return entry;
  }

  function get(key) {
    return byKey.get(assertNonEmptyString(key, 'key')) || null;
  }

  function list() {
    return [...byKey.values()];
  }

  function query(text, limit = 10) {
    return rankEntries(list(), text, limit);
  }

  function revisions(key) {
    return [...(history.get(assertNonEmptyString(key, 'key')) || [])];
  }

  function size() {
    return byKey.size;
  }

  return { put, get, list, query, revisions, size };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const store = createStore();
  const maxEntries = Number.isInteger(config.maxEntries) && config.maxEntries > 0
    ? config.maxEntries
    : 50;
  const queryLimit = Number.isInteger(config.queryLimit) && config.queryLimit > 0
    ? config.queryLimit
    : 10;

  // Seed entries from config (static, deterministic).
  if (Array.isArray(config.seedEntries)) {
    for (const seed of config.seedEntries) store.put(seed);
  }

  // Track the most recent query so the dynamic context reflects current focus.
  let activeQuery = typeof config.initialQuery === 'string' ? config.initialQuery : '';

  const service = {
    put(input) {
      const entry = store.put(input);
      return entry;
    },
    get(key) {
      return store.get(key);
    },
    list() {
      return store.list();
    },
    query(text, limit) {
      const q = typeof text === 'string' ? text : activeQuery;
      return store.query(q, limit ?? queryLimit);
    },
    revisions(key) {
      return store.revisions(key);
    },
    size() {
      return store.size();
    },
    setActiveQuery(text) {
      activeQuery = typeof text === 'string' ? text : '';
      return activeQuery;
    },
    getActiveQuery() {
      return activeQuery;
    },
    render(entries) {
      return renderEntries(entries ?? store.query(activeQuery, queryLimit));
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      // Evidence refs and summaries are literal traceability data, so never resolve prompt variables in them.
      interpolate: false,
      text: () => {
        const entries = store.query(activeQuery, queryLimit).slice(0, maxEntries);
        const body = renderEntries(entries);
        const header = 'Shared structured world model (Kosmos-style, plugin-scoped). ' +
          'Each entry is a task summary with traceable evidence references. ' +
          'Cite entries by key when making claims.';
        if (body) return `${header}\n${body}`;
        const stored = store.size();
        if (stored === 0) return `${header}\n(no entries yet)`;
        return `${header}\n(no focus query set; ${stored} world-model ${stored === 1 ? 'entry' : 'entries'} stored, ` +
          'none injected. Set a focus query through the kosmosWorldModelStore service before relying on shared state.)';
      },
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 41,
      interpolate: false,
      text: () => {
        const entries = store.query(activeQuery, queryLimit).slice(0, maxEntries);
        if (entries.length === 0) return '';
        return `World-model entries in scope: ${entries.map((e) => e.key).join(', ')}`;
      },
    });
  }

  return service;
}

export const __internals = {
  PREFIX,
  SECTION_NAME,
  CONTEXT_NAME,
  SERVICE_KEY,
  TASK_TYPES,
};
