// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pha-session-memory';
export const inject = ['systemPrompt'];

const CATEGORIES = ['insight', 'goal', 'barrier', 'preference'];
const MAX_ITEMS_PER_CATEGORY = 24;
const MAX_TEXT_LENGTH = 400;
const CONTEXT_NAME = 'phaSessionMemory';
const SERVICE_NAME = 'phaSessionMemory';
const CONTEXT_ORDER = 40;

function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0) return null;
  return trimmed.length > MAX_TEXT_LENGTH ? trimmed.slice(0, MAX_TEXT_LENGTH) : trimmed;
}

function normalizeCategory(value) {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  return CATEGORIES.includes(lower) ? lower : null;
}

function normalizeSource(value) {
  if (typeof value !== 'string') return 'user';
  const trimmed = value.trim();
  return trimmed.length === 0 ? 'user' : trimmed.slice(0, 64);
}

function dedupeKey(category, text) {
  return `${category}::${text.toLowerCase()}`;
}

/**
 * Validate and normalize a single memory item. Returns null when invalid.
 */
export function normalizeItem(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const category = normalizeCategory(raw.category);
  const text = normalizeText(raw.text);
  if (category === null || text === null) return null;
  return { category, text, source: normalizeSource(raw.source) };
}

/**
 * Validate a turn payload. Returns { ok, items, errors }.
 */
export function normalizeTurn(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, items: [], errors: ['turn payload must be an object'] };
  }
  const rawItems = payload.items;
  if (!Array.isArray(rawItems)) {
    return { ok: false, items: [], errors: ['turn payload must contain an items array'] };
  }
  const items = [];
  const errors = [];
  rawItems.forEach((raw, index) => {
    const item = normalizeItem(raw);
    if (item === null) {
      errors.push(`item ${index} is invalid`);
    } else {
      items.push(item);
    }
  });
  return { ok: errors.length === 0, items, errors };
}

/**
 * Resolve the session id from a real DSH prompt assembly context.
 *
 * The host builds this context with `assembleContextFor(agent, signal)`, whose
 * documented fields are `{ agent, scope, signal }`; the session is carried by
 * `agent.session` (`scope` is the same agent). The `session`/`sessionId`
 * fallbacks exist only for diagnostic assemblies and older host shapes.
 */
export function sessionIdFromAssembleContext(assembleContext) {
  if (assembleContext === null || typeof assembleContext !== 'object') return null;
  const candidates = [
    assembleContext.agent?.session?.id,
    assembleContext.agent?.sessionId,
    assembleContext.scope?.session?.id,
    assembleContext.session?.id,
    assembleContext.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * Pure memory store. Deterministic, no I/O.
 */
export function createMemoryStore(options = {}) {
  const maxPerCategory = Number.isInteger(options.maxPerCategory) && options.maxPerCategory > 0
    ? options.maxPerCategory
    : MAX_ITEMS_PER_CATEGORY;
  const sessions = new Map();

  function bucketFor(sessionId) {
    let bucket = sessions.get(sessionId);
    if (!bucket) {
      bucket = { revision: 0, items: [], seen: new Set(), turns: 0 };
      sessions.set(sessionId, bucket);
    }
    return bucket;
  }

  function recordTurn(sessionId, payload) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, added: 0, skipped: 0, errors: ['sessionId must be a non-empty string'] };
    }
    const normalized = normalizeTurn(payload);
    if (!normalized.ok) {
      return { ok: false, added: 0, skipped: 0, errors: normalized.errors };
    }
    const bucket = bucketFor(sessionId);
    let added = 0;
    let skipped = 0;
    for (const item of normalized.items) {
      const key = dedupeKey(item.category, item.text);
      if (bucket.seen.has(key)) {
        skipped += 1;
        continue;
      }
      bucket.seen.add(key);
      bucket.items.push({ ...item, id: randomUUID(), turn: bucket.turns });
      added += 1;
    }
    // Enforce per-category capacity by dropping the oldest entries.
    for (const category of CATEGORIES) {
      const inCategory = bucket.items.filter((entry) => entry.category === category);
      if (inCategory.length > maxPerCategory) {
        const excess = inCategory.length - maxPerCategory;
        const evicted = inCategory.slice(0, excess);
        const dropIds = new Set(evicted.map((entry) => entry.id));
        bucket.items = bucket.items.filter((entry) => !dropIds.has(entry.id));
        for (const entry of evicted) {
          bucket.seen.delete(dedupeKey(entry.category, entry.text));
        }
      }
    }
    bucket.turns += 1;
    bucket.revision += 1;
    return { ok: true, added, skipped, errors: [] };
  }

  function snapshot(sessionId) {
    const bucket = sessions.get(sessionId);
    if (!bucket) {
      return { sessionId, revision: 0, turns: 0, items: [] };
    }
    return {
      sessionId,
      revision: bucket.revision,
      turns: bucket.turns,
      items: bucket.items.map((entry) => ({ ...entry })),
    };
  }

  function clear(sessionId) {
    return sessions.delete(sessionId);
  }

  return { recordTurn, snapshot, clear, maxPerCategory };
}

/**
 * Render a snapshot into a compact prompt block. Returns '' when empty.
 */
export function renderMemoryBlock(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) return '';
  const lines = ['Persistent session memory (updated each turn):'];
  for (const category of CATEGORIES) {
    const entries = snapshot.items.filter((entry) => entry.category === category);
    if (entries.length === 0) continue;
    lines.push(`- ${category}:`);
    for (const entry of entries) {
      lines.push(`  - [${entry.source}] ${entry.text}`);
    }
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const store = createMemoryStore({
    maxPerCategory: config.maxPerCategory,
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    text: (assembleContext) => {
      const sessionId = sessionIdFromAssembleContext(assembleContext);
      if (sessionId === null) return '';
      return renderMemoryBlock(store.snapshot(sessionId));
    },
  });

  const service = {
    recordTurn(sessionId, payload) {
      return store.recordTurn(sessionId, payload);
    },
    snapshot(sessionId) {
      return store.snapshot(sessionId);
    },
    clear(sessionId) {
      return store.clear(sessionId);
    },
    render(sessionId) {
      return renderMemoryBlock(store.snapshot(sessionId));
    },
  };

  ctx.provide(SERVICE_NAME, service);

  return { store, service, contextName: CONTEXT_NAME, serviceName: SERVICE_NAME };
}