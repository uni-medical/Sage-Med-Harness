// LOCKED: false
import { Buffer } from 'node:buffer';

const PLUGIN_NAME = 'biomaster-role-memory';
const SECTION_NAME = 'biomaster-role-memory';
const CONTEXT_NAME = 'biomaster-role-memory-global';
const DEFAULT_MAX_ENTRIES = 12;
const DEFAULT_MAX_CHARS = 2000;
const DEFAULT_KEEP_RECENT = 4;
const MAX_FIELD_CHARS = 160;
// Apply is per-context: a Profile loads the plugin once through cordis.patch.yml,
// so a second apply on the same ctx (for example from an install self-check) must
// reuse the registered service instead of registering the same global prompt
// section/context names twice (the host rejects duplicates).
const appliedServices = new WeakMap();

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function clip(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  return s.slice(0, Math.max(0, max - 1)) + '\u2026';
}

/**
 * Normalize a memory entry into a stable record.
 * entry: { role, kind, summary, detail?, step?, ok? }
 */
export function normalizeEntry(entry) {
  if (!isPlainObject(entry)) {
    throw new TypeError('entry must be a plain object');
  }
  assertNonEmptyString(entry.role, 'entry.role');
  assertNonEmptyString(entry.summary, 'entry.summary');
  const kind = entry.kind === undefined ? 'action' : entry.kind;
  assertNonEmptyString(kind, 'entry.kind');
  const out = {
    role: entry.role.trim(),
    kind: kind.trim(),
    summary: clip(entry.summary.trim(), MAX_FIELD_CHARS),
  };
  if (entry.detail !== undefined && entry.detail !== null) {
    out.detail = clip(String(entry.detail), MAX_FIELD_CHARS);
  }
  if (entry.step !== undefined) {
    assertNonNegativeInt(entry.step, 'entry.step');
    out.step = entry.step;
  }
  if (entry.ok !== undefined) {
    if (typeof entry.ok !== 'boolean') {
      throw new TypeError('entry.ok must be a boolean');
    }
    out.ok = entry.ok;
  }
  return out;
}

/**
 * Create an empty role-isolated memory store.
 */
export function createStore() {
  return {
    roles: new Map(), // role -> { entries: [], knowledge: [] }
    global: { context: [], inputs: [], expectedOutputs: [] },
  };
}

function roleBucket(store, role) {
  assertNonEmptyString(role, 'role');
  const key = role.trim();
  let bucket = store.roles.get(key);
  if (!bucket) {
    bucket = { entries: [], knowledge: [] };
    store.roles.set(key, bucket);
  }
  return bucket;
}

/**
 * Append a memory entry to a specific role's local memory.
 * Returns the normalized entry.
 */
export function appendMemory(store, entry) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  const norm = normalizeEntry(entry);
  const bucket = roleBucket(store, norm.role);
  bucket.entries.push(norm);
  return norm;
}

/**
 * Add a local knowledge item for a role (not shared with other roles).
 */
export function addLocalKnowledge(store, role, item) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  assertNonEmptyString(role, 'role');
  assertNonEmptyString(item, 'item');
  const bucket = roleBucket(store, role);
  const text = clip(item.trim(), MAX_FIELD_CHARS);
  bucket.knowledge.push(text);
  return text;
}

/**
 * Read a role's local memory entries (copy).
 */
export function readMemory(store, role) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  assertNonEmptyString(role, 'role');
  const bucket = store.roles.get(role.trim());
  if (!bucket) return [];
  return bucket.entries.map((e) => ({ ...e }));
}

/**
 * Read a role's local knowledge (copy).
 */
export function readLocalKnowledge(store, role) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  assertNonEmptyString(role, 'role');
  const bucket = store.roles.get(role.trim());
  if (!bucket) return [];
  return bucket.knowledge.slice();
}

/**
 * Set the global knowledge base fields (workflow context, inputs, expected outputs).
 * All roles read this; it is not role-scoped.
 */
export function setGlobalKnowledge(store, patch) {
  if (!isPlainObject(store) || !isPlainObject(store.global)) {
    throw new TypeError('store must be created by createStore()');
  }
  if (!isPlainObject(patch)) {
    throw new TypeError('patch must be a plain object');
  }
  for (const key of ['context', 'inputs', 'expectedOutputs']) {
    if (patch[key] === undefined) continue;
    if (!Array.isArray(patch[key])) {
      throw new TypeError(`patch.${key} must be an array`);
    }
    store.global[key] = patch[key].map((v) => {
      assertNonEmptyString(v, `patch.${key} item`);
      return clip(v.trim(), MAX_FIELD_CHARS);
    });
  }
  return {
    context: store.global.context.slice(),
    inputs: store.global.inputs.slice(),
    expectedOutputs: store.global.expectedOutputs.slice(),
  };
}

/**
 * Read the global knowledge base (copy).
 */
export function readGlobalKnowledge(store) {
  if (!isPlainObject(store) || !isPlainObject(store.global)) {
    throw new TypeError('store must be created by createStore()');
  }
  return {
    context: store.global.context.slice(),
    inputs: store.global.inputs.slice(),
    expectedOutputs: store.global.expectedOutputs.slice(),
  };
}

function entryCharCount(e) {
  let n = e.role.length + e.kind.length + e.summary.length;
  if (e.detail) n += e.detail.length;
  return n;
}

function summarizeEntries(entries) {
  // Deterministic summary: count by kind and ok/fail, plus first/last step.
  const byKind = new Map();
  let okCount = 0;
  let failCount = 0;
  let minStep = null;
  let maxStep = null;
  for (const e of entries) {
    byKind.set(e.kind, (byKind.get(e.kind) || 0) + 1);
    if (e.ok === true) okCount += 1;
    if (e.ok === false) failCount += 1;
    if (typeof e.step === 'number') {
      if (minStep === null || e.step < minStep) minStep = e.step;
      if (maxStep === null || e.step > maxStep) maxStep = e.step;
    }
  }
  const kinds = [...byKind.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, c]) => `${k}:${c}`)
    .join(',');
  const parts = [`folded=${entries.length}`, `kinds=${kinds}`];
  if (okCount || failCount) parts.push(`ok=${okCount}`, `fail=${failCount}`);
  if (minStep !== null) parts.push(`steps=${minStep}-${maxStep}`);
  return parts.join(' ');
}

/**
 * Deterministic memory compaction for one role.
 * Keeps the most recent `keepRecent` entries verbatim and folds older ones
 * into a single summary entry. Triggers when entry count > maxEntries or
 * total chars > maxChars.
 *
 * Returns { compacted: boolean, foldedCount: number, entries: [...] }.
 */
export function compactRoleMemory(store, role, options = {}) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  assertNonEmptyString(role, 'role');
  const maxEntries = options.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : options.maxEntries;
  const maxChars = options.maxChars === undefined ? DEFAULT_MAX_CHARS : options.maxChars;
  const keepRecent = options.keepRecent === undefined ? DEFAULT_KEEP_RECENT : options.keepRecent;
  assertNonNegativeInt(maxEntries, 'options.maxEntries');
  assertNonNegativeInt(maxChars, 'options.maxChars');
  assertNonNegativeInt(keepRecent, 'options.keepRecent');

  const bucket = store.roles.get(role.trim());
  if (!bucket) {
    return { compacted: false, foldedCount: 0, entries: [] };
  }
  const entries = bucket.entries;
  const totalChars = entries.reduce((acc, e) => acc + entryCharCount(e), 0);
  const overCount = entries.length > maxEntries;
  const overChars = totalChars > maxChars;
  if (!overCount && !overChars) {
    return { compacted: false, foldedCount: 0, entries: entries.map((e) => ({ ...e })) };
  }
  const keep = Math.min(keepRecent, entries.length);
  const foldable = entries.slice(0, entries.length - keep);
  const recent = entries.slice(entries.length - keep);
  if (foldable.length === 0) {
    return { compacted: false, foldedCount: 0, entries: entries.map((e) => ({ ...e })) };
  }
  const summaryEntry = {
    role: role.trim(),
    kind: 'summary',
    summary: clip(summarizeEntries(foldable), MAX_FIELD_CHARS),
  };
  bucket.entries = [summaryEntry, ...recent];
  return {
    compacted: true,
    foldedCount: foldable.length,
    entries: bucket.entries.map((e) => ({ ...e })),
  };
}

/**
 * Render a role's memory + local knowledge + global knowledge as a prompt string.
 * Deterministic ordering; no model calls.
 */
export function renderRoleContext(store, role) {
  if (!isPlainObject(store) || !(store.roles instanceof Map)) {
    throw new TypeError('store must be created by createStore()');
  }
  assertNonEmptyString(role, 'role');
  const lines = [];
  lines.push(`[${PLUGIN_NAME}] role=${role.trim()}`);
  const knowledge = readLocalKnowledge(store, role);
  if (knowledge.length) {
    lines.push('local-knowledge:');
    for (const k of knowledge) lines.push(`- ${k}`);
  }
  const memory = readMemory(store, role);
  if (memory.length) {
    lines.push('local-memory:');
    for (const e of memory) {
      const step = typeof e.step === 'number' ? ` step=${e.step}` : '';
      const ok = e.ok === undefined ? '' : ` ok=${e.ok}`;
      const detail = e.detail ? ` | ${e.detail}` : '';
      lines.push(`- [${e.kind}]${step}${ok} ${e.summary}${detail}`);
    }
  }
  const g = readGlobalKnowledge(store);
  if (g.context.length || g.inputs.length || g.expectedOutputs.length) {
    lines.push('global-knowledge:');
    if (g.context.length) lines.push(`context: ${g.context.join(' ; ')}`);
    if (g.inputs.length) lines.push(`inputs: ${g.inputs.join(' ; ')}`);
    if (g.expectedOutputs.length) lines.push(`expected-outputs: ${g.expectedOutputs.join(' ; ')}`);
  }
  return lines.join('\n');
}

/**
 * Render the global knowledge base only (shared across roles).
 */
export function renderGlobalContext(store) {
  const g = readGlobalKnowledge(store);
  const lines = [`[${PLUGIN_NAME}] global-knowledge`];
  if (g.context.length) lines.push(`context: ${g.context.join(' ; ')}`);
  if (g.inputs.length) lines.push(`inputs: ${g.inputs.join(' ; ')}`);
  if (g.expectedOutputs.length) lines.push(`expected-outputs: ${g.expectedOutputs.join(' ; ')}`);
  return lines.join('\n');
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const role = config.role === undefined ? 'default' : config.role;
  assertNonEmptyString(role, 'config.role');
  const maxEntries = config.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : config.maxEntries;
  const maxChars = config.maxChars === undefined ? DEFAULT_MAX_CHARS : config.maxChars;
  const keepRecent = config.keepRecent === undefined ? DEFAULT_KEEP_RECENT : config.keepRecent;
  assertNonNegativeInt(maxEntries, 'config.maxEntries');
  assertNonNegativeInt(maxChars, 'config.maxChars');
  assertNonNegativeInt(keepRecent, 'config.keepRecent');

  const previous = appliedServices.get(ctx);
  if (previous) return previous;
  if (typeof ctx.reflect?.get === 'function') {
    const provided = ctx.reflect.get('biomasterRoleMemory');
    if (provided && typeof provided.append === 'function' && typeof provided.render === 'function') {
      appliedServices.set(ctx, provided);
      return provided;
    }
  }

  const store = createStore();

  const service = {
    role: role.trim(),
    append(entry) {
      const norm = appendMemory(store, { ...entry, role: entry && entry.role ? entry.role : role });
      compactRoleMemory(store, norm.role, { maxEntries, maxChars, keepRecent });
      return norm;
    },
    addKnowledge(item) {
      return addLocalKnowledge(store, role, item);
    },
    setGlobal(patch) {
      return setGlobalKnowledge(store, patch);
    },
    readMemory(r) {
      return readMemory(store, r === undefined ? role : r);
    },
    readKnowledge(r) {
      return readLocalKnowledge(store, r === undefined ? role : r);
    },
    readGlobal() {
      return readGlobalKnowledge(store);
    },
    compact(r) {
      return compactRoleMemory(store, r === undefined ? role : r, { maxEntries, maxChars, keepRecent });
    },
    render(r) {
      return renderRoleContext(store, r === undefined ? role : r);
    },
    renderGlobal() {
      return renderGlobalContext(store);
    },
  };

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => renderRoleContext(store, role),
    });
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => renderGlobalContext(store),
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('biomasterRoleMemory', service);
  }

  appliedServices.set(ctx, service);
  return service;
}

export default { name, inject, apply };
