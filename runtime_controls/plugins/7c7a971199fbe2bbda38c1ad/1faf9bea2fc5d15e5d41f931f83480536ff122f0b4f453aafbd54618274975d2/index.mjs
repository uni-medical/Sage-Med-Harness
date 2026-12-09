// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'robin-stage-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'robinStageCtx';
const SECTION_NAME = `${PREFIX}:stage-context`;
const CONTEXT_NAME = `${PREFIX}:stage-context-detail`;
const SERVICE_KEY = `${PREFIX}Memory`;

export const STAGES = Object.freeze([
  'crow_review',
  'mechanism',
  'falcon_eval',
  'experiment_data',
  'finch_insight',
]);

const STAGE_ORDER = new Map(STAGES.map((s, i) => [s, i]));
const MAX_TEXT = 4000;
const MAX_ENTRIES_PER_STAGE = 64;
const MAX_TOTAL_ENTRIES = 256;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function clampText(text, max = MAX_TEXT) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

/**
 * Validate a stage name. Pure.
 */
export function normalizeStage(stage) {
  assertNonEmptyString(stage, 'stage');
  const key = stage.trim().toLowerCase();
  if (!STAGE_ORDER.has(key)) {
    throw new RangeError(`unknown stage: ${stage}; expected one of ${STAGES.join(', ')}`);
  }
  return key;
}

/**
 * Build a normalized entry record. Pure; does not mutate input.
 */
export function makeEntry(input) {
  if (!isPlainObject(input)) throw new TypeError('entry must be an object');
  const stage = normalizeStage(input.stage);
  const text = assertNonEmptyString(input.text, 'entry.text');
  const id = typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : randomUUID();
  const round = Number.isInteger(input.round) && input.round >= 0 ? input.round : 0;
  const tags = Array.isArray(input.tags)
    ? input.tags.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim())
    : [];
  const data = isPlainObject(input.data) ? JSON.parse(JSON.stringify(input.data)) : null;
  return Object.freeze({
    id,
    stage,
    round,
    tags: Object.freeze(tags),
    text: clampText(text),
    data: data ? Object.freeze(data) : null,
    createdAt: typeof input.createdAt === 'string' ? input.createdAt : new Date(0).toISOString(),
  });
}

/**
 * Deduplicate entries by id, keeping the last occurrence. Pure.
 */
export function dedupeById(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const seen = new Map();
  for (const e of entries) {
    if (!isPlainObject(e) || typeof e.id !== 'string') {
      throw new TypeError('each entry must be an object with string id');
    }
    seen.set(e.id, e);
  }
  return [...seen.values()];
}

/**
 * Sort entries by stage order, then round ascending, then createdAt. Pure.
 */
export function sortEntries(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  return [...entries].sort((a, b) => {
    const sa = STAGE_ORDER.get(a.stage) ?? Number.MAX_SAFE_INTEGER;
    const sb = STAGE_ORDER.get(b.stage) ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    const ra = Number.isInteger(a.round) ? a.round : 0;
    const rb = Number.isInteger(b.round) ? b.round : 0;
    if (ra !== rb) return ra - rb;
    const ca = String(a.createdAt ?? '');
    const cb = String(b.createdAt ?? '');
    if (ca < cb) return -1;
    if (ca > cb) return 1;
    return String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Apply capacity limits: per-stage cap keeps the newest entries, total cap keeps
 * the newest across all stages. Pure.
 */
export function applyLimits(entries, { perStage = MAX_ENTRIES_PER_STAGE, total = MAX_TOTAL_ENTRIES } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(perStage) || perStage < 1) throw new RangeError('perStage must be a positive integer');
  if (!Number.isInteger(total) || total < 1) throw new RangeError('total must be a positive integer');
  const byStage = new Map();
  for (const e of entries) {
    const list = byStage.get(e.stage) ?? [];
    list.push(e);
    byStage.set(e.stage, list);
  }
  const kept = [];
  for (const [, list] of byStage) {
    const sorted = sortEntries(list);
    kept.push(...sorted.slice(Math.max(0, sorted.length - perStage)));
  }
  const sortedAll = sortEntries(kept);
  return sortedAll.slice(Math.max(0, sortedAll.length - total));
}

/**
 * Filter entries by stage and/or round. Pure.
 */
export function filterEntries(entries, { stage, round, tag } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  let out = entries;
  if (stage !== undefined) {
    const s = normalizeStage(stage);
    out = out.filter((e) => e.stage === s);
  }
  if (round !== undefined) {
    if (!Number.isInteger(round) || round < 0) throw new RangeError('round must be a non-negative integer');
    out = out.filter((e) => e.round === round);
  }
  if (tag !== undefined) {
    assertNonEmptyString(tag, 'tag');
    out = out.filter((e) => Array.isArray(e.tags) && e.tags.includes(tag));
  }
  return out;
}

/**
 * Render entries into a deterministic prompt block. Pure.
 */
export function renderContext(entries, { maxChars = 12000 } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new RangeError('maxChars must be a positive integer');
  if (entries.length === 0) return '';
  const sorted = sortEntries(entries);
  const lines = [];
  let used = 0;
  for (const e of sorted) {
    const header = `[${e.stage} r${e.round}]`;
    const body = e.text;
    const block = `${header} ${body}`;
    if (used + block.length + 1 > maxChars) {
      const remaining = maxChars - used - 1;
      if (remaining > header.length + 8) {
        lines.push(`${block.slice(0, remaining)}…`);
      }
      break;
    }
    lines.push(block);
    used += block.length + 1;
  }
  return lines.join('\n');
}

/**
 * Summarize counts per stage. Pure.
 */
export function summarize(entries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const counts = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const e of entries) {
    if (counts[e.stage] !== undefined) counts[e.stage] += 1;
  }
  return { total: entries.length, counts };
}

/**
 * Extract a Finch structured insight payload into a normalized entry input. Pure.
 */
export function insightToEntry(payload, { round = 0 } = {}) {
  if (!isPlainObject(payload)) throw new TypeError('payload must be an object');
  const parts = [];
  if (typeof payload.dataInterpretation === 'string' && payload.dataInterpretation.trim() !== '') {
    parts.push(`interpretation: ${payload.dataInterpretation.trim()}`);
  }
  if (Array.isArray(payload.mechanisticInsights)) {
    const items = payload.mechanisticInsights.filter((x) => typeof x === 'string' && x.trim() !== '');
    if (items.length) parts.push(`mechanisms: ${items.map((x) => x.trim()).join('; ')}`);
  }
  if (Array.isArray(payload.questionsRaised)) {
    const items = payload.questionsRaised.filter((x) => typeof x === 'string' && x.trim() !== '');
    if (items.length) parts.push(`questions: ${items.map((x) => x.trim()).join('; ')}`);
  }
  if (Array.isArray(payload.followUpAssays)) {
    const items = payload.followUpAssays.filter((x) => typeof x === 'string' && x.trim() !== '');
    if (items.length) parts.push(`followUp: ${items.map((x) => x.trim()).join('; ')}`);
  }
  if (parts.length === 0) {
    throw new TypeError('payload contains no usable insight fields');
  }
  return {
    stage: 'finch_insight',
    round,
    text: parts.join(' | '),
    data: payload,
    tags: ['finch'],
  };
}

/**
 * Create an in-memory store with the same semantics as the plugin service. Pure
 * factory so tests can exercise it without a DSH context.
 */
export function createStore({ perStage = MAX_ENTRIES_PER_STAGE, total = MAX_TOTAL_ENTRIES } = {}) {
  let entries = [];
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try {
        fn(entries);
      } catch {
        // listener errors must not break the store
      }
    }
  }

  return {
    add(input) {
      const entry = makeEntry(input);
      entries = applyLimits(dedupeById([...entries, entry]), { perStage, total });
      notify();
      return entry;
    },
    addInsight(payload, opts) {
      return this.add(insightToEntry(payload, opts));
    },
    list(filter) {
      return filterEntries(entries, filter);
    },
    snapshot() {
      return [...entries];
    },
    render(opts) {
      return renderContext(entries, opts);
    },
    summary() {
      return summarize(entries);
    },
    clear() {
      entries = [];
      notify();
    },
    subscribe(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const perStage = Number.isInteger(config.perStage) && config.perStage > 0 ? config.perStage : MAX_ENTRIES_PER_STAGE;
  const total = Number.isInteger(config.total) && config.total > 0 ? config.total : MAX_TOTAL_ENTRIES;
  const maxChars = Number.isInteger(config.maxChars) && config.maxChars > 0 ? config.maxChars : 12000;

  const store = createStore({ perStage, total });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    // Stage text is free-form model output: never treat `{{...}}` inside it as a
    // prompt variable reference, otherwise one insight could break assembly.
    interpolate: false,
    text: () => {
      const summary = store.summary();
      const rendered = store.render({ maxChars });
      const header = `Stage context memory (${summary.total} entries: ${STAGES.map((s) => `${s}=${summary.counts[s]}`).join(', ')}).`;
      if (rendered === '') return `${header}\nNo stage context recorded yet.`;
      return `${header}\n${rendered}`;
    },
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 41,
      interpolate: false,
      text: () => {
        const insights = store.list({ stage: 'finch_insight' });
        if (insights.length === 0) return 'No Finch insights recorded yet.';
        return `Finch insights (${insights.length}):\n${renderContext(insights, { maxChars })}`;
      },
    });
  }

  const service = {
    add: (input) => store.add(input),
    addInsight: (payload, opts) => store.addInsight(payload, opts),
    list: (filter) => store.list(filter),
    snapshot: () => store.snapshot(),
    render: (opts) => store.render(opts),
    summary: () => store.summary(),
    clear: () => store.clear(),
    subscribe: (fn) => store.subscribe(fn),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  return service;
}

export const serviceKey = SERVICE_KEY;
export const sectionName = SECTION_NAME;
export const contextName = CONTEXT_NAME;
