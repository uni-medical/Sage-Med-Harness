// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

const PLUGIN_NAME = 'emulatrx-context-memory';
const PREFIX = 'emulatrxContextMemory';
const STATE_VERSION = 1;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return JSON.stringify(String(value));
    }
    if (typeof value === 'bigint') return JSON.stringify(value.toString());
    if (typeof value === 'undefined') return '"__undefined__"';
    if (typeof value === 'function') return '"__function__"';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function digestOf(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

// Deterministic 32-bit seed derivation (FNV-1a over the digest string).
export function deriveSeed(baseSeed, label) {
  assertNonNegativeInteger(baseSeed, 'baseSeed');
  assertNonEmptyString(label, 'label');
  const text = `${baseSeed}::${label}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

// Deterministic cache key for an LLM request.
export function cacheKeyFor(request) {
  if (!isPlainObject(request)) {
    throw new TypeError('request must be a plain object');
  }
  const normalized = {
    model: typeof request.model === 'string' ? request.model : null,
    messages: Array.isArray(request.messages) ? request.messages : [],
    tools: Array.isArray(request.tools) ? request.tools : [],
    params: isPlainObject(request.params) ? request.params : {},
  };
  return digestOf(normalized);
}

// Pure, serializable state container. No I/O, no clocks, no randomness.
export function createState(options = {}) {
  const baseSeed = options.baseSeed === undefined ? 0 : options.baseSeed;
  assertNonNegativeInteger(baseSeed, 'baseSeed');
  return {
    version: STATE_VERSION,
    baseSeed,
    seq: 0,
    events: [],
    cache: {},
    steps: [],
  };
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function assertState(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be a plain object');
  if (state.version !== STATE_VERSION) {
    throw new TypeError(`unsupported state version: ${String(state.version)}`);
  }
  if (!Array.isArray(state.events)) throw new TypeError('state.events must be an array');
  if (!Array.isArray(state.steps)) throw new TypeError('state.steps must be an array');
  if (!isPlainObject(state.cache)) throw new TypeError('state.cache must be an object');
  assertNonNegativeInteger(state.seq, 'state.seq');
  assertNonNegativeInteger(state.baseSeed, 'state.baseSeed');
}

// Append an event; returns a new state (immutable update).
export function appendEvent(state, event) {
  assertState(state);
  if (!isPlainObject(event)) throw new TypeError('event must be a plain object');
  assertNonEmptyString(event.kind, 'event.kind');
  const next = cloneState(state);
  next.seq += 1;
  next.events.push({
    seq: next.seq,
    kind: event.kind,
    agent: typeof event.agent === 'string' ? event.agent : null,
    payload: event.payload === undefined ? null : event.payload,
  });
  return next;
}

// Read events after a given sequence number (exclusive).
export function eventsAfter(state, seq) {
  assertState(state);
  assertNonNegativeInteger(seq, 'seq');
  return state.events.filter((e) => e.seq > seq).map((e) => ({ ...e }));
}

// Cache lookup: returns {hit:true,value} or {hit:false,key}.
export function cacheLookup(state, request) {
  assertState(state);
  const key = cacheKeyFor(request);
  if (Object.prototype.hasOwnProperty.call(state.cache, key)) {
    return { hit: true, key, value: state.cache[key] };
  }
  return { hit: false, key };
}

// Cache store: returns a new state with the response recorded.
export function cacheStore(state, request, response) {
  assertState(state);
  const key = cacheKeyFor(request);
  const next = cloneState(state);
  next.cache[key] = response === undefined ? null : response;
  return next;
}

// Record a multi-turn internal loop step.
export function recordStep(state, step) {
  assertState(state);
  if (!isPlainObject(step)) throw new TypeError('step must be a plain object');
  assertNonEmptyString(step.plan, 'step.plan');
  const next = cloneState(state);
  next.steps.push({
    index: next.steps.length,
    plan: step.plan,
    tool: typeof step.tool === 'string' ? step.tool : null,
    validation: step.validation === undefined ? null : step.validation,
    selfCorrection: typeof step.selfCorrection === 'string' ? step.selfCorrection : null,
  });
  return next;
}

// Summarize the last failed validation step for self-correction context.
export function lastFailedStep(state) {
  assertState(state);
  for (let i = state.steps.length - 1; i >= 0; i -= 1) {
    const s = state.steps[i];
    if (s.validation === false) return { ...s };
  }
  return null;
}

// Serialize state to a JSON string (round-trippable).
export function serializeState(state) {
  assertState(state);
  return JSON.stringify(state);
}

// Deserialize and validate a state snapshot.
export function deserializeState(text) {
  assertNonEmptyString(text, 'text');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new TypeError(`invalid state JSON: ${err.message}`);
  }
  assertState(parsed);
  return parsed;
}

// Build the dynamic prompt text from current state.
export function buildContextText(state) {
  assertState(state);
  const lines = [];
  lines.push(`Centralized session state (version ${state.version}).`);
  lines.push(`Recorded events: ${state.events.length}; last seq: ${state.seq}.`);
  lines.push(`Cached LLM responses: ${Object.keys(state.cache).length}.`);
  lines.push(`Internal loop steps: ${state.steps.length}.`);
  const failed = lastFailedStep(state);
  if (failed) {
    lines.push(
      `Last failed validation at step ${failed.index} (plan: ${failed.plan}` +
        (failed.tool ? `, tool: ${failed.tool}` : '') +
        '). Re-check before proceeding.',
    );
    if (failed.selfCorrection) {
      lines.push(`Self-correction from step ${failed.index}: ${failed.selfCorrection}`);
    }
  }
  const recent = state.events.slice(-5);
  if (recent.length > 0) {
    lines.push('Recent events:');
    for (const e of recent) {
      lines.push(`- #${e.seq} ${e.kind}${e.agent ? ` [${e.agent}]` : ''}`);
    }
  }
  return lines.join('\n');
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const baseSeed = config && config.baseSeed !== undefined ? config.baseSeed : 0;
  assertNonNegativeInteger(baseSeed, 'config.baseSeed');

  let state = createState({ baseSeed });

  const service = {
    getState() {
      return cloneState(state);
    },
    appendEvent(event) {
      state = appendEvent(state, event);
      return state.seq;
    },
    eventsAfter(seq) {
      return eventsAfter(state, seq);
    },
    cacheLookup(request) {
      return cacheLookup(state, request);
    },
    cacheStore(request, response) {
      state = cacheStore(state, request, response);
      return cacheKeyFor(request);
    },
    recordStep(step) {
      state = recordStep(state, step);
      return state.steps.length - 1;
    },
    lastFailedStep() {
      return lastFailedStep(state);
    },
    seedFor(label) {
      return deriveSeed(state.baseSeed, label);
    },
    snapshot() {
      return serializeState(state);
    },
    restore(text) {
      state = deserializeState(text);
      return state.seq;
    },
    contextText() {
      return buildContextText(state);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}State`, service);
  }

  ctx.systemPrompt.section({
    name: `${PREFIX}-state`,
    order: 900,
    text: () => buildContextText(state),
  });

  return service;
}
