// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'ksds-context-memory';

export const inject = ['systemPrompt'];

const PREFIX = 'ksdsContextMemory';
const SECTION_NAME = `${PREFIX}.knowledgeState`;
const CONTEXT_NAME = `${PREFIX}.knowledgeStateDynamic`;
const SERVICE_KEY = `${PREFIX}Service`;

const KINDS = ['finding', 'hypothesis', 'artifact', 'feedback', 'note'];
const MAX_TEXT = 4000;
const MAX_LOG_TAIL = 20;

export function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

function clampText(text) {
  const s = String(text);
  if (s.length <= MAX_TEXT) return s;
  return `${s.slice(0, MAX_TEXT)}…[truncated ${s.length - MAX_TEXT} chars]`;
}

export function contentHash(kind, text) {
  return createHash('sha256').update(`${kind}\u0000${text}`).digest('hex').slice(0, 16);
}

/**
 * Validate and normalize a KSDS entry. Throws on illegal input.
 */
export function normalizeEntry(raw) {
  if (!isPlainObject(raw)) throw new TypeError('entry must be an object');
  const kind = assertNonEmptyString(raw.kind, 'entry.kind');
  if (!KINDS.includes(kind)) {
    throw new RangeError(`entry.kind must be one of ${KINDS.join(', ')}`);
  }
  const text = assertNonEmptyString(raw.text, 'entry.text');
  const iteration = raw.iteration === undefined ? 0 : assertNonNegativeInt(raw.iteration, 'entry.iteration');
  const id = raw.id === undefined ? contentHash(kind, text) : assertNonEmptyString(raw.id, 'entry.id');
  // null is the serialized form of an absent optional reference, so a JSON
  // round-trip must not be rejected here; non-null values are still validated.
  const provenance = raw.provenance === undefined || raw.provenance === null ? null : assertNonEmptyString(raw.provenance, 'entry.provenance');
  const supersedes = raw.supersedes === undefined || raw.supersedes === null ? null : assertNonEmptyString(raw.supersedes, 'entry.supersedes');
  const supersededBy = raw.supersededBy === undefined || raw.supersededBy === null ? null : assertNonEmptyString(raw.supersededBy, 'entry.supersededBy');
  return { id, kind, iteration, text: clampText(text), provenance, supersedes, supersededBy };
}

/**
 * Create an empty knowledge state.
 */
export function createState() {
  return { version: 1, entries: [], log: [] };
}

/**
 * Append an entry. Duplicate ids are ignored (idempotent). Returns {state, added}.
 * Pure: does not mutate the input state.
 */
export function appendEntry(state, raw) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  const entry = normalizeEntry(raw);
  if (state.entries.some((e) => e.id === entry.id)) {
    return { state, added: false };
  }
  const next = {
    version: state.version ?? 1,
    entries: [...state.entries, entry],
    log: Array.isArray(state.log) ? state.log : [],
  };
  return { state: next, added: true };
}

/**
 * Append a raw execution-log line (fallback channel). Bounded tail.
 */
export function appendLog(state, line, iteration = 0) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  const text = assertNonEmptyString(line, 'log line');
  const it = assertNonNegativeInt(iteration, 'log iteration');
  const log = Array.isArray(state.log) ? state.log : [];
  const nextLog = [...log, { iteration: it, text: clampText(text) }].slice(-MAX_LOG_TAIL);
  return { version: state.version ?? 1, entries: state.entries, log: nextLog };
}

/**
 * Query entries by kind and/or iteration. Both filters optional.
 */
export function queryEntries(state, filter = {}) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  if (!isPlainObject(filter)) throw new TypeError('filter must be an object');
  const { kind, iteration } = filter;
  if (kind !== undefined && !KINDS.includes(kind)) {
    throw new RangeError(`filter.kind must be one of ${KINDS.join(', ')}`);
  }
  if (iteration !== undefined) assertNonNegativeInt(iteration, 'filter.iteration');
  return state.entries.filter(
    (e) => (kind === undefined || e.kind === kind) && (iteration === undefined || e.iteration === iteration),
  );
}

/**
 * Mark hypotheses superseded by a later hypothesis id. Returns new state.
 */
export function supersedeHypothesis(state, oldId, newId) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  assertNonEmptyString(oldId, 'oldId');
  assertNonEmptyString(newId, 'newId');
  if (oldId === newId) throw new RangeError('oldId and newId must differ');
  const hasOld = state.entries.some((e) => e.id === oldId && e.kind === 'hypothesis');
  const hasNew = state.entries.some((e) => e.id === newId && e.kind === 'hypothesis');
  if (!hasOld) throw new RangeError(`no hypothesis entry with id ${oldId}`);
  if (!hasNew) throw new RangeError(`no hypothesis entry with id ${newId}`);
  const entries = state.entries.map((e) => (e.id === oldId ? { ...e, supersedes: null, supersededBy: newId } : e));
  return { version: state.version ?? 1, entries, log: Array.isArray(state.log) ? state.log : [] };
}

/**
 * Active (non-superseded) hypotheses.
 */
export function activeHypotheses(state) {
  return queryEntries(state, { kind: 'hypothesis' }).filter((e) => !e.supersededBy);
}

/**
 * Render the KSDS into a compact prompt block. Deterministic ordering.
 */
export function renderKnowledgeState(state, options = {}) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  const maxEntries = options.maxEntries === undefined ? 40 : assertNonNegativeInt(options.maxEntries, 'maxEntries');
  const includeLog = options.includeLog !== false;
  const lines = [];
  lines.push('Knowledge state (KSDS) accumulated so far:');
  if (state.entries.length === 0) {
    lines.push('- (empty; no findings recorded yet)');
  } else {
    const shown = state.entries.slice(-maxEntries);
    if (state.entries.length > shown.length) {
      lines.push(`- (${state.entries.length - shown.length} earlier entries omitted)`);
    }
    for (const e of shown) {
      const flags = [];
      if (e.supersededBy) flags.push(`superseded by ${e.supersededBy}`);
      if (e.provenance) flags.push(`src=${e.provenance}`);
      const suffix = flags.length ? ` [${flags.join('; ')}]` : '';
      lines.push(`- [it${e.iteration}] ${e.kind} ${e.id}: ${e.text}${suffix}`);
    }
  }
  if (includeLog && Array.isArray(state.log) && state.log.length > 0) {
    lines.push('Recent raw execution log (fallback context):');
    for (const l of state.log) lines.push(`- [it${l.iteration}] ${l.text}`);
  }
  return lines.join('\n');
}

/**
 * Build a final-report skeleton from the KSDS. Deterministic.
 */
export function buildReportSkeleton(state) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  const findings = queryEntries(state, { kind: 'finding' });
  const hypotheses = activeHypotheses(state);
  const artifacts = queryEntries(state, { kind: 'artifact' });
  const feedback = queryEntries(state, { kind: 'feedback' });
  const section = (title, items, fmt) => {
    const body = items.length === 0 ? ['(none recorded)'] : items.map(fmt);
    return [`## ${title}`, ...body].join('\n');
  };
  return [
    '# Analysis report (generated from KSDS)',
    section('Findings', findings, (e) => `- (it${e.iteration}) ${e.text}`),
    section('Active hypotheses', hypotheses, (e) => `- (it${e.iteration}) ${e.text}`),
    section('Artifacts', artifacts, (e) => `- (it${e.iteration}) ${e.text}`),
    section('Co-investigator feedback', feedback, (e) => `- (it${e.iteration}) ${e.text}`),
  ].join('\n\n');
}

/**
 * Serialize / deserialize (JSON round-trip safety).
 */
export function serializeState(state) {
  if (!isPlainObject(state) || !Array.isArray(state.entries)) {
    throw new TypeError('state must be a KSDS state object');
  }
  return JSON.stringify({ version: state.version ?? 1, entries: state.entries, log: state.log ?? [] });
}

export function deserializeState(json) {
  assertNonEmptyString(json, 'json');
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new SyntaxError(`invalid KSDS JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.entries)) {
    throw new TypeError('deserialized KSDS must contain an entries array');
  }
  const entries = parsed.entries.map((e) => normalizeEntry(e));
  const log = Array.isArray(parsed.log)
    ? parsed.log.map((l) => ({ iteration: assertNonNegativeInt(l.iteration ?? 0, 'log.iteration'), text: clampText(assertNonEmptyString(l.text, 'log.text')) }))
    : [];
  return { version: parsed.version ?? 1, entries, log };
}

/**
 * DSH plugin apply. Registers a prefixed prompt section, a dynamic context that
 * reflects live state on every assemble, and a service for programmatic access.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const maxEntries = config.maxEntries === undefined ? 40 : assertNonNegativeInt(config.maxEntries, 'config.maxEntries');
  const includeLog = config.includeLog !== false;

  let state = createState();

  const service = {
    getState: () => state,
    append(entry) {
      const res = appendEntry(state, entry);
      state = res.state;
      return res.added;
    },
    appendLog(line, iteration = 0) {
      state = appendLog(state, line, iteration);
    },
    query(filter) {
      return queryEntries(state, filter);
    },
    activeHypotheses() {
      return activeHypotheses(state);
    },
    supersede(oldId, newId) {
      state = supersedeHypothesis(state, oldId, newId);
    },
    render() {
      return renderKnowledgeState(state, { maxEntries, includeLog });
    },
    report() {
      return buildReportSkeleton(state);
    },
    serialize() {
      return serializeState(state);
    },
    load(json) {
      state = deserializeState(json);
    },
    reset() {
      state = createState();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: 'Maintain a persistent knowledge state (KSDS): record findings, hypotheses, artifacts and co-investigator feedback each iteration, and build on prior entries rather than restarting. The KSDS is a convenience index; raw logs and artifacts remain the authoritative fallback context.',
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 41,
      text: () => renderKnowledgeState(state, { maxEntries, includeLog }),
    });
  }

  return service;
}

export default { name, inject, apply };
