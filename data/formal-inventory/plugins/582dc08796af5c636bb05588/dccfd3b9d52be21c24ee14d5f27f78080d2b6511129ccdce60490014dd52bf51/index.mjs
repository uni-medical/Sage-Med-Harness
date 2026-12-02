// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'at-cxr-trace-recorder';
export const inject = [];

const PREFIX = 'atCxrTrace';
const TRACE_EVENT = 'atCxrTrace/record';
const FINAL_EVENT = 'atCxrTrace/final';

const DECISIONS = new Set(['accept', 'abstain']);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertFiniteNumber(v, label) {
  if (!isFiniteNumber(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

/**
 * Validate and normalize the uncertainty signals of a case.
 * Pure function: no I/O, deterministic.
 */
export function normalizeUncertainty(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('uncertainty must be an object');
  }
  const confidence = assertFiniteNumber(input.confidence, 'uncertainty.confidence');
  if (confidence < 0 || confidence > 1) {
    throw new RangeError('uncertainty.confidence must be within [0, 1]');
  }
  const mahalanobis = assertFiniteNumber(input.mahalanobis, 'uncertainty.mahalanobis');
  if (mahalanobis < 0) {
    throw new RangeError('uncertainty.mahalanobis must be >= 0');
  }
  return { confidence, mahalanobis };
}

/**
 * Validate and normalize the threshold set recorded with a trace.
 * Pure function: no I/O, deterministic.
 */
export function normalizeThresholds(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('thresholds must be an object');
  }
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isFiniteNumber(value)) {
      throw new TypeError(`thresholds.${key} must be a finite number`);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Validate and normalize a single tool invocation record.
 * Pure function: no I/O, deterministic.
 */
export function normalizeToolCall(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('toolCall must be an object');
  }
  const tool = assertNonEmptyString(input.tool, 'toolCall.tool');
  const output = input.output === undefined ? null : input.output;
  if (output !== null && !isPlainObject(output)) {
    throw new TypeError('toolCall.output must be an object or null');
  }
  return { tool, output };
}

/**
 * Validate and normalize the final decision record.
 * Pure function: no I/O, deterministic.
 */
export function normalizeDecision(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('decision must be an object');
  }
  const decision = assertNonEmptyString(input.decision, 'decision.decision');
  if (!DECISIONS.has(decision)) {
    throw new RangeError(`decision.decision must be one of ${[...DECISIONS].join(', ')}`);
  }
  const decidedBy = assertNonEmptyString(input.decidedBy, 'decision.decidedBy');
  const label = input.label === undefined ? null : input.label;
  if (label !== null && typeof label !== 'string') {
    throw new TypeError('decision.label must be a string or null');
  }
  return { decision, decidedBy, label };
}

/**
 * Build a fresh trace skeleton for a case.
 * Pure function: no I/O, deterministic given inputs.
 */
export function createTrace({ caseId, startedAt, modelVersions, toolVersions, thresholds, uncertainty }) {
  const id = assertNonEmptyString(caseId, 'caseId');
  const start = assertNonEmptyString(startedAt, 'startedAt');
  if (!isPlainObject(modelVersions)) {
    throw new TypeError('modelVersions must be an object');
  }
  if (!isPlainObject(toolVersions)) {
    throw new TypeError('toolVersions must be an object');
  }
  return {
    caseId: id,
    startedAt: start,
    finishedAt: null,
    modelVersions: { ...modelVersions },
    toolVersions: { ...toolVersions },
    thresholds: normalizeThresholds(thresholds),
    uncertainty: normalizeUncertainty(uncertainty),
    toolCalls: [],
    decision: null,
  };
}

/**
 * Append a tool call to a trace (returns a new trace, does not mutate input).
 * Pure function: no I/O, deterministic.
 */
export function appendToolCall(trace, toolCall) {
  if (!isPlainObject(trace)) {
    throw new TypeError('trace must be an object');
  }
  if (!Array.isArray(trace.toolCalls)) {
    throw new TypeError('trace.toolCalls must be an array');
  }
  const normalized = normalizeToolCall(toolCall);
  return { ...trace, toolCalls: [...trace.toolCalls, normalized] };
}

/**
 * Finalize a trace with a decision and finish timestamp.
 * Pure function: no I/O, deterministic.
 */
export function finalizeTrace(trace, decision, finishedAt) {
  if (!isPlainObject(trace)) {
    throw new TypeError('trace must be an object');
  }
  if (trace.decision !== null) {
    throw new Error('trace already finalized');
  }
  const normalized = normalizeDecision(decision);
  const end = assertNonEmptyString(finishedAt, 'finishedAt');
  return { ...trace, decision: normalized, finishedAt: end };
}

/**
 * Summarize a set of traces into aggregate counts.
 * Pure function: no I/O, deterministic.
 */
export function summarizeTraces(traces) {
  if (!Array.isArray(traces)) {
    throw new TypeError('traces must be an array');
  }
  const summary = {
    total: traces.length,
    accepted: 0,
    abstained: 0,
    pending: 0,
    toolCallCounts: {},
  };
  for (const trace of traces) {
    if (!isPlainObject(trace)) {
      throw new TypeError('each trace must be an object');
    }
    if (trace.decision === null) {
      summary.pending += 1;
    } else if (trace.decision.decision === 'accept') {
      summary.accepted += 1;
    } else if (trace.decision.decision === 'abstain') {
      summary.abstained += 1;
    }
    for (const call of trace.toolCalls ?? []) {
      summary.toolCallCounts[call.tool] = (summary.toolCallCounts[call.tool] ?? 0) + 1;
    }
  }
  return summary;
}

function readEventPayload(event) {
  if (!isPlainObject(event)) return null;
  if (isPlainObject(event.data)) return event.data;
  if (isPlainObject(event.payload)) return event.payload;
  return null;
}

function readEventType(event) {
  if (!isPlainObject(event)) return null;
  if (typeof event.type === 'string') return event.type;
  if (typeof event.name === 'string') return event.name;
  return null;
}

function sessionKey(session) {
  if (session && typeof session.id === 'string' && session.id !== '') return session.id;
  if (session && typeof session.sessionId === 'string' && session.sessionId !== '') return session.sessionId;
  return null;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx.on is required');
  }
  const defaults = isPlainObject(config) ? config : {};
  const traces = new Map();

  function ensureTrace(session, payload) {
    const key = sessionKey(session);
    if (key === null) return null;
    const existing = traces.get(key);
    if (existing) return existing;
    const caseId = typeof payload.caseId === 'string' && payload.caseId !== '' ? payload.caseId : key;
    const startedAt = typeof payload.startedAt === 'string' && payload.startedAt !== ''
      ? payload.startedAt
      : new Date().toISOString();
    const trace = createTrace({
      caseId,
      startedAt,
      modelVersions: isPlainObject(payload.modelVersions) ? payload.modelVersions : (defaults.modelVersions ?? {}),
      toolVersions: isPlainObject(payload.toolVersions) ? payload.toolVersions : (defaults.toolVersions ?? {}),
      thresholds: isPlainObject(payload.thresholds) ? payload.thresholds : (defaults.thresholds ?? {}),
      uncertainty: isPlainObject(payload.uncertainty) ? payload.uncertainty : { confidence: 0, mahalanobis: 0 },
    });
    traces.set(key, trace);
    return trace;
  }

  ctx.on('session/event', (session, event) => {
    const type = readEventType(event);
    if (type === null) return;
    const payload = readEventPayload(event);
    if (payload === null) return;

    if (type === TRACE_EVENT) {
      const key = sessionKey(session);
      if (key === null) return;
      const current = traces.get(key);
      if (!current) {
        ensureTrace(session, payload);
        return;
      }
      if (isPlainObject(payload.toolCall)) {
        traces.set(key, appendToolCall(current, payload.toolCall));
      }
      return;
    }

    if (type === FINAL_EVENT) {
      const key = sessionKey(session);
      if (key === null) return;
      const current = traces.get(key) ?? ensureTrace(session, payload);
      if (!current || current.decision !== null) return;
      const finishedAt = typeof payload.finishedAt === 'string' && payload.finishedAt !== ''
        ? payload.finishedAt
        : new Date().toISOString();
      try {
        traces.set(key, finalizeTrace(current, payload.decision, finishedAt));
      } catch {
        // ignore malformed final events; trace stays pending for audit
      }
    }
  });

  const service = {
    getTrace(session) {
      const key = sessionKey(session);
      if (key === null) return null;
      const trace = traces.get(key);
      return trace ? JSON.parse(JSON.stringify(trace)) : null;
    },
    listTraces() {
      return [...traces.values()].map((t) => JSON.parse(JSON.stringify(t)));
    },
    summarize() {
      return summarizeTraces([...traces.values()]);
    },
    record(session, payload) {
      const key = sessionKey(session);
      if (key === null) throw new TypeError('session id is required');
      const current = traces.get(key) ?? ensureTrace(session, payload);
      if (isPlainObject(payload.toolCall)) {
        traces.set(key, appendToolCall(current, payload.toolCall));
      }
      return traces.get(key);
    },
    finalize(session, decision, finishedAt) {
      const key = sessionKey(session);
      if (key === null) throw new TypeError('session id is required');
      const current = traces.get(key);
      if (!current) throw new Error('no trace for session');
      const end = typeof finishedAt === 'string' && finishedAt !== '' ? finishedAt : new Date().toISOString();
      const next = finalizeTrace(current, decision, end);
      traces.set(key, next);
      return next;
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  return service;
}
