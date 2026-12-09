// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'co-scientist-context-memory';
export const inject = ['systemPrompt'];

const NS = 'coScientistMemory';
const SECTION_NAME = 'coScientistMemory.state';
const CONTEXT_NAME = 'coScientistMemory.feedback';
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_FEEDBACK = 50;
const DEFAULT_INJECT_LIMIT = 20;

const KINDS = new Set(['agent-state', 'hypothesis', 'review', 'tournament', 'supervisor-stats', 'note']);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function normalizeKind(kind) {
  if (kind === undefined || kind === null) return 'note';
  assertNonEmptyString(kind, 'kind');
  if (!KINDS.has(kind)) {
    throw new TypeError(`kind must be one of ${[...KINDS].join(', ')}`);
  }
  return kind;
}

function cloneValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Pure in-memory store. No I/O, no timers, no environment access.
 */
export function createMemoryStore(options = {}) {
  const maxEntries = options.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : options.maxEntries;
  const maxFeedback = options.maxFeedback === undefined ? DEFAULT_MAX_FEEDBACK : options.maxFeedback;
  assertPositiveInt(maxEntries, 'maxEntries');
  assertPositiveInt(maxFeedback, 'maxFeedback');

  /** @type {Map<string, {goalId: string, entries: Map<string, object>, feedback: object[], snapshots: object[], seq: number}>} */
  const goals = new Map();

  function goalBucket(goalId, create) {
    assertNonEmptyString(goalId, 'goalId');
    let bucket = goals.get(goalId);
    if (!bucket && create) {
      bucket = { goalId, entries: new Map(), feedback: [], snapshots: [], seq: 0 };
      goals.set(goalId, bucket);
    }
    return bucket;
  }

  function evictIfNeeded(bucket) {
    while (bucket.entries.size > maxEntries) {
      let oldestKey = null;
      let oldestSeq = Infinity;
      for (const [key, entry] of bucket.entries) {
        if (entry.seq < oldestSeq) {
          oldestSeq = entry.seq;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      bucket.entries.delete(oldestKey);
    }
  }

  function put(goalId, key, value, kind) {
    assertNonEmptyString(key, 'key');
    const normalizedKind = normalizeKind(kind);
    const bucket = goalBucket(goalId, true);
    bucket.seq += 1;
    const record = {
      key,
      kind: normalizedKind,
      value: cloneValue(value),
      seq: bucket.seq,
      updatedAt: new Date(0).toISOString(),
    };
    bucket.entries.set(key, record);
    evictIfNeeded(bucket);
    return cloneValue(record);
  }

  function get(goalId, key) {
    assertNonEmptyString(key, 'key');
    const bucket = goalBucket(goalId, false);
    if (!bucket) return undefined;
    const record = bucket.entries.get(key);
    return record ? cloneValue(record) : undefined;
  }

  function remove(goalId, key) {
    assertNonEmptyString(key, 'key');
    const bucket = goalBucket(goalId, false);
    if (!bucket) return false;
    return bucket.entries.delete(key);
  }

  function list(goalId, filter = {}) {
    const bucket = goalBucket(goalId, false);
    if (!bucket) return [];
    const kind = filter.kind === undefined ? undefined : normalizeKind(filter.kind);
    const limit = filter.limit === undefined ? undefined : filter.limit;
    if (limit !== undefined) assertPositiveInt(limit, 'limit');
    let records = [...bucket.entries.values()];
    if (kind !== undefined) records = records.filter((r) => r.kind === kind);
    records.sort((a, b) => b.seq - a.seq);
    if (limit !== undefined) records = records.slice(0, limit);
    return records.map(cloneValue);
  }

  function addFeedback(goalId, text, source) {
    assertNonEmptyString(text, 'feedback text');
    const bucket = goalBucket(goalId, true);
    bucket.seq += 1;
    const record = {
      id: `fb-${bucket.seq}`,
      text,
      source: source === undefined ? 'meta-review' : String(source),
      seq: bucket.seq,
    };
    bucket.feedback.push(record);
    while (bucket.feedback.length > maxFeedback) bucket.feedback.shift();
    return cloneValue(record);
  }

  function listFeedback(goalId, limit) {
    const bucket = goalBucket(goalId, false);
    if (!bucket) return [];
    if (limit !== undefined) assertPositiveInt(limit, 'limit');
    const items = bucket.feedback.map(cloneValue);
    return limit === undefined ? items : items.slice(-limit);
  }

  function snapshot(goalId, label) {
    const bucket = goalBucket(goalId, true);
    bucket.seq += 1;
    const snap = {
      id: `snap-${bucket.seq}`,
      label: label === undefined ? null : String(label),
      seq: bucket.seq,
      entries: [...bucket.entries.values()].map(cloneValue),
      feedback: bucket.feedback.map(cloneValue),
    };
    bucket.snapshots.push(snap);
    return cloneValue(snap);
  }

  function latestSnapshot(goalId) {
    const bucket = goalBucket(goalId, false);
    if (!bucket || bucket.snapshots.length === 0) return undefined;
    return cloneValue(bucket.snapshots[bucket.snapshots.length - 1]);
  }

  function restore(goalId, snapshotId) {
    const bucket = goalBucket(goalId, false);
    if (!bucket) return false;
    const snap = snapshotId === undefined
      ? bucket.snapshots[bucket.snapshots.length - 1]
      : bucket.snapshots.find((s) => s.id === snapshotId);
    if (!snap) return false;
    bucket.entries = new Map(snap.entries.map((e) => [e.key, cloneValue(e)]));
    bucket.feedback = snap.feedback.map(cloneValue);
    bucket.seq += 1;
    return true;
  }

  function stats(goalId) {
    const bucket = goalBucket(goalId, false);
    if (!bucket) return { goalId, entries: 0, feedback: 0, snapshots: 0 };
    return {
      goalId,
      entries: bucket.entries.size,
      feedback: bucket.feedback.length,
      snapshots: bucket.snapshots.length,
    };
  }

  function clear(goalId) {
    assertNonEmptyString(goalId, 'goalId');
    return goals.delete(goalId);
  }

  return { put, get, remove, list, addFeedback, listFeedback, snapshot, latestSnapshot, restore, stats, clear };
}

/**
 * Render a deterministic prompt fragment from memory state.
 * Pure function: same input -> same output.
 */
export function renderMemoryPrompt(state, options = {}) {
  const limit = options.limit === undefined ? DEFAULT_INJECT_LIMIT : options.limit;
  assertPositiveInt(limit, 'limit');
  if (state === null || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const goalId = state.goalId;
  assertNonEmptyString(goalId, 'state.goalId');
  const entries = Array.isArray(state.entries) ? state.entries : [];
  const feedback = Array.isArray(state.feedback) ? state.feedback : [];

  const lines = [];
  lines.push(`Research goal: ${goalId}`);
  if (entries.length === 0 && feedback.length === 0) {
    lines.push('No stored context yet.');
    return lines.join('\n');
  }
  if (entries.length > 0) {
    lines.push('Stored context (most recent first):');
    for (const entry of entries.slice(0, limit)) {
      const kind = entry && entry.kind ? entry.kind : 'note';
      const key = entry && entry.key ? entry.key : 'unknown';
      let rendered;
      try {
        rendered = JSON.stringify(entry && entry.value);
      } catch {
        rendered = String(entry && entry.value);
      }
      if (rendered === undefined) rendered = 'null';
      if (rendered.length > 400) rendered = `${rendered.slice(0, 400)}…`;
      lines.push(`- [${kind}] ${key}: ${rendered}`);
    }
  }
  if (feedback.length > 0) {
    lines.push('Global feedback to apply:');
    for (const item of feedback.slice(-limit)) {
      lines.push(`- ${item && item.text ? item.text : ''}`);
    }
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const maxEntries = config.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : config.maxEntries;
  const maxFeedback = config.maxFeedback === undefined ? DEFAULT_MAX_FEEDBACK : config.maxFeedback;
  const injectLimit = config.injectLimit === undefined ? DEFAULT_INJECT_LIMIT : config.injectLimit;
  assertPositiveInt(maxEntries, 'config.maxEntries');
  assertPositiveInt(maxFeedback, 'config.maxFeedback');
  assertPositiveInt(injectLimit, 'config.injectLimit');

  const store = createMemoryStore({ maxEntries, maxFeedback });
  const activeGoal = { id: null };

  function currentState() {
    if (!activeGoal.id) return null;
    return {
      goalId: activeGoal.id,
      entries: store.list(activeGoal.id, { limit: injectLimit }),
      feedback: store.listFeedback(activeGoal.id, injectLimit),
    };
  }

  const service = {
    setGoal(goalId) {
      assertNonEmptyString(goalId, 'goalId');
      activeGoal.id = goalId;
      return goalId;
    },
    getGoal() {
      return activeGoal.id;
    },
    put(goalId, key, value, kind) {
      return store.put(goalId, key, value, kind);
    },
    get(goalId, key) {
      return store.get(goalId, key);
    },
    remove(goalId, key) {
      return store.remove(goalId, key);
    },
    list(goalId, filter) {
      return store.list(goalId, filter);
    },
    addFeedback(goalId, text, source) {
      return store.addFeedback(goalId, text, source);
    },
    listFeedback(goalId, limit) {
      return store.listFeedback(goalId, limit);
    },
    snapshot(goalId, label) {
      return store.snapshot(goalId, label);
    },
    latestSnapshot(goalId) {
      return store.latestSnapshot(goalId);
    },
    restore(goalId, snapshotId) {
      return store.restore(goalId, snapshotId);
    },
    stats(goalId) {
      return store.stats(goalId);
    },
    clear(goalId) {
      return store.clear(goalId);
    },
    render(goalId) {
      const id = goalId === undefined ? activeGoal.id : goalId;
      if (!id) return '';
      return renderMemoryPrompt({
        goalId: id,
        entries: store.list(id, { limit: injectLimit }),
        feedback: store.listFeedback(id, injectLimit),
      }, { limit: injectLimit });
    },
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => {
      const state = currentState();
      if (!state) return '';
      return renderMemoryPrompt(state, { limit: injectLimit });
    },
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 41,
      text: () => {
        if (!activeGoal.id) return '';
        const feedback = store.listFeedback(activeGoal.id, injectLimit);
        if (feedback.length === 0) return '';
        return feedback.map((f) => `- ${f.text}`).join('\n');
      },
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${NS}`, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      activeGoal.id = null;
    });
  }

  return service;
}

export default { name, inject, apply };
