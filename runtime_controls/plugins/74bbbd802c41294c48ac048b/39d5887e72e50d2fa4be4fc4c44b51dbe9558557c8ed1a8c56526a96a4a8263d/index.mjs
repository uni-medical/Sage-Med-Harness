// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'popper-design-context-memory';

export const inject = ['systemPrompt'];

const PREFIX = 'popperDesignContextMemory';
const DEFAULT_MAX_ENTRIES = 12;
const DEFAULT_MAX_CHARS = 4000;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toNonNegativeInt(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < 0) return fallback;
  return n;
}

function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  return {
    maxEntries: toNonNegativeInt(cfg.maxEntries, DEFAULT_MAX_ENTRIES),
    maxChars: toNonNegativeInt(cfg.maxChars, DEFAULT_MAX_CHARS),
    includeMetadataRule: cfg.includeMetadataRule !== false,
  };
}

function cleanText(value, limit) {
  if (typeof value !== 'string') return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) return collapsed;
  return collapsed.slice(0, Math.max(0, limit - 1)) + '\u2026';
}

function formatPValue(p) {
  if (typeof p !== 'number' || !Number.isFinite(p)) return 'n/a';
  if (p === 0) return '0';
  if (p >= 0.001 && p < 1) return String(Number(p.toPrecision(4)));
  return p.toExponential(3);
}

/**
 * Normalize a single successful-test record.
 * Returns null when the record is unusable.
 */
export function normalizeSuccessRecord(record) {
  if (!isPlainObject(record)) return null;
  const name = cleanText(record.name, 160);
  if (!name) return null;
  const nullHypothesis = cleanText(record.nullHypothesis, 240);
  const pValue = typeof record.pValue === 'number' && Number.isFinite(record.pValue)
    ? record.pValue
    : null;
  return { name, nullHypothesis, pValue };
}

/**
 * Normalize a single failed-test record.
 * Returns null when the record is unusable.
 */
export function normalizeFailureRecord(record) {
  if (!isPlainObject(record)) return null;
  const name = cleanText(record.name, 160);
  if (!name) return null;
  const reason = cleanText(record.reason, 240);
  return { name, reason };
}

/**
 * Normalize a rejected (low relevance) proposal record.
 * Returns null when the record is unusable.
 */
export function normalizeRejectedRecord(record) {
  if (!isPlainObject(record)) return null;
  const name = cleanText(record.name, 160);
  if (!name) return null;
  // Accept both the public input key (`relevanceScore`) and the normalized key
  // (`score`) so a stored state can be normalized again without losing the score.
  const rawScore = typeof record.relevanceScore === 'number' && Number.isFinite(record.relevanceScore)
    ? record.relevanceScore
    : record.score;
  const score = typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : null;
  const reason = cleanText(record.reason, 200);
  return { name, score, reason };
}

function normalizeList(list, normalizer) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const normalized = normalizer(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Normalize the whole memory state. Never throws; invalid parts are dropped.
 */
export function normalizeMemoryState(state) {
  const src = isPlainObject(state) ? state : {};
  return {
    successes: normalizeList(src.successes, normalizeSuccessRecord),
    failures: normalizeList(src.failures, normalizeFailureRecord),
    rejected: normalizeList(src.rejected, normalizeRejectedRecord),
  };
}

function takeTail(list, maxEntries) {
  if (maxEntries <= 0) return [];
  if (list.length <= maxEntries) return list.slice();
  return list.slice(list.length - maxEntries);
}

function renderSuccesses(list) {
  if (list.length === 0) return [];
  const lines = ['Successful falsification tests (sub-hypothesis | p-value):'];
  for (const item of list) {
    const p = formatPValue(item.pValue);
    const h = item.nullHypothesis ? ` [h0: ${item.nullHypothesis}]` : '';
    lines.push(`- ${item.name} | p=${p}${h}`);
  }
  return lines;
}

function renderFailures(list) {
  if (list.length === 0) return [];
  const lines = ['Failed experiments (do not repeat):'];
  for (const item of list) {
    const r = item.reason ? ` (reason: ${item.reason})` : '';
    lines.push(`- ${item.name}${r}`);
  }
  return lines;
}

function renderRejected(list) {
  if (list.length === 0) return [];
  const lines = ['Rejected proposals (insufficient relevance, do not resubmit):'];
  for (const item of list) {
    const s = item.score === null ? '' : ` score=${item.score}`;
    const r = item.reason ? ` (reason: ${item.reason})` : '';
    lines.push(`- ${item.name}${s}${r}`);
  }
  return lines;
}

/**
 * Render the memory block as plain text, honoring entry and character budgets.
 * Deterministic: same input -> same output.
 */
export function renderMemoryText(state, config) {
  const cfg = normalizeConfig(config);
  const normalized = normalizeMemoryState(state);
  const successes = takeTail(normalized.successes, cfg.maxEntries);
  const failures = takeTail(normalized.failures, cfg.maxEntries);
  const rejected = takeTail(normalized.rejected, cfg.maxEntries);

  const lines = [];
  lines.push(...renderSuccesses(successes));
  lines.push(...renderFailures(failures));
  lines.push(...renderRejected(rejected));

  if (lines.length === 0) {
    return 'No prior falsification rounds recorded yet. Propose a first, non-redundant falsification test.';
  }

  const header = 'Prior falsification rounds (use to avoid redundancy):';
  const body = lines.join('\n');
  const full = `${header}\n${body}`;
  if (full.length <= cfg.maxChars) return full;

  const budget = Math.max(0, cfg.maxChars - header.length - 1);
  if (budget === 0) return header;
  return `${header}\n${body.slice(0, budget)}`;
}

/**
 * Build the metadata-only access rule text.
 */
export function renderMetadataRule() {
  return [
    'Context access rule for the experiment design stage:',
    '- You may see only dataset metadata: table names, column names, dtypes, and a few example rows.',
    '- You must not see raw data values, summary statistics, or any statistic computed from the data.',
    '- Design decisions must depend only on metadata and on the recorded history of prior rounds.',
    '- If a needed table or column is absent from the metadata, treat the test as infeasible instead of guessing.',
  ].join('\n');
}

/**
 * Create the in-memory store used by the plugin.
 */
export function createMemoryStore(initialState) {
  let state = normalizeMemoryState(initialState);
  return {
    getState() {
      return normalizeMemoryState(state);
    },
    setState(next) {
      state = normalizeMemoryState(next);
      return this.getState();
    },
    recordSuccess(record) {
      const normalized = normalizeSuccessRecord(record);
      if (!normalized) return false;
      state = normalizeMemoryState({
        successes: [...state.successes, normalized],
        failures: state.failures,
        rejected: state.rejected,
      });
      return true;
    },
    recordFailure(record) {
      const normalized = normalizeFailureRecord(record);
      if (!normalized) return false;
      state = normalizeMemoryState({
        successes: state.successes,
        failures: [...state.failures, normalized],
        rejected: state.rejected,
      });
      return true;
    },
    recordRejected(record) {
      const normalized = normalizeRejectedRecord(record);
      if (!normalized) return false;
      state = normalizeMemoryState({
        successes: state.successes,
        failures: state.failures,
        rejected: [...state.rejected, normalized],
      });
      return true;
    },
    clear() {
      state = normalizeMemoryState({});
      return this.getState();
    },
  };
}

/**
 * Resolve the service already provided by this plugin on the given context.
 * Used to make activation idempotent: a profile that loads the plugin once and
 * then inspects it again must reuse the live service instead of registering the
 * same prompt section twice (the prompt registry rejects duplicate names).
 */
function findRegisteredService(ctx) {
  let candidate;
  try {
    candidate = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(`${PREFIX}Memory`)
      : undefined;
  } catch {
    candidate = undefined;
  }
  if (candidate === undefined) {
    try {
      candidate = typeof ctx.get === 'function' ? ctx.get(`${PREFIX}Memory`) : undefined;
    } catch {
      candidate = undefined;
    }
  }
  return candidate && typeof candidate === 'object' && typeof candidate.recordSuccess === 'function'
    ? candidate
    : undefined;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error(`${PREFIX}: ctx is required`);
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new Error(`${PREFIX}: ctx.systemPrompt.section is required`);
  }
  if (typeof ctx.systemPrompt.context !== 'function') {
    throw new Error(`${PREFIX}: ctx.systemPrompt.context is required`);
  }

  // Re-activation on the same profile must reuse the registered service and its
  // single section/context pair instead of throwing a duplicate-name error.
  const existing = findRegisteredService(ctx);
  if (existing !== undefined) return existing;

  const cfg = normalizeConfig(config);
  const store = createMemoryStore(cfg.initialState);

  if (cfg.includeMetadataRule) {
    ctx.systemPrompt.section({
      name: `${PREFIX}.metadataRule`,
      order: 40,
      text: renderMetadataRule(),
    });
  }

  ctx.systemPrompt.context({
    name: `${PREFIX}.roundHistory`,
    order: 41,
    text: () => renderMemoryText(store.getState(), cfg),
  });

  const service = {
    getState: () => store.getState(),
    setState: (next) => store.setState(next),
    recordSuccess: (record) => store.recordSuccess(record),
    recordFailure: (record) => store.recordFailure(record),
    recordRejected: (record) => store.recordRejected(record),
    clear: () => store.clear(),
    render: () => renderMemoryText(store.getState(), cfg),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Memory`, service);
  }

  return service;
}

export default { name, inject, apply };
