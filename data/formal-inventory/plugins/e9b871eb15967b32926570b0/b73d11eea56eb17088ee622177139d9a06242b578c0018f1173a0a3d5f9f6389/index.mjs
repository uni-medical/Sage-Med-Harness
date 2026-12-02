// LOCKED: false
// LOCKED: false
/**
 * Deterministic evaluation feedback for the native DSH ReAct loop.
 *
 * Observes real `session/event` tool calls and results, validates them against
 * configurable rules (failed steps, repeated identical calls, empty output,
 * elapsed time) and deterministically scores the session. Diagnostics are
 * rendered into a plugin-prefixed runtime context so the host materializes them
 * into the next planning step, forming validate → diagnose → correct.
 *
 * Batch heterogeneity statistics (count/mean/population std/cv) are exposed by
 * the same host-readable service. The plugin never calls a model or network.
 */

export const name = 'evaluation-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'copilotjEvalFeedback';
const SERVICE_NAME = 'evaluationFeedback';
const CONTEXT_NAME = 'evaluationFeedbackDiagnostics';

const DEFAULT_MAX_REPEAT = 3;
const DEFAULT_MAX_ELAPSED_MS = 600000;
const DEFAULT_MAX_FAILED_STEPS = 5;
const DEFAULT_MAX_DIAGNOSTICS = 20;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function normalizeConfig(config) {
  const c = isPlainObject(config) ? config : {};
  const maxRepeat = nonNegativeInteger(c.maxRepeatedToolCalls)
    ?? nonNegativeInteger(c.maxRepeat)
    ?? DEFAULT_MAX_REPEAT;
  const maxElapsedMs = Number.isFinite(c.maxElapsedMs) && c.maxElapsedMs > 0
    ? c.maxElapsedMs : DEFAULT_MAX_ELAPSED_MS;
  const maxFailedSteps = nonNegativeInteger(c.maxFailedSteps) ?? DEFAULT_MAX_FAILED_STEPS;
  const maxDiagnostics = Number.isInteger(c.maxDiagnostics) && c.maxDiagnostics > 0
    ? c.maxDiagnostics : DEFAULT_MAX_DIAGNOSTICS;
  return { maxRepeat, maxElapsedMs, maxFailedSteps, maxDiagnostics };
}

/** Deterministic JSON rendering with sorted object keys. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

/** Event payload of a real DSH session event (`tool/call`, `tool/result`, ...). */
export function eventData(event) {
  return isPlainObject(event) && isPlainObject(event.data) ? event.data : {};
}

/** Normalized argument key: raw JSON strings are parsed so key order does not split signatures. */
function argumentsKey(raw) {
  if (raw === undefined) return '';
  if (typeof raw === 'string') {
    try { return stableStringify(JSON.parse(raw)); } catch { return raw; }
  }
  try { return stableStringify(raw); } catch { return String(raw); }
}

/**
 * Signature of a real `tool/call` event: `data.name` + stable `data.arguments`.
 * Returns null for any other event type or a call without a tool name.
 */
export function toolSignature(event) {
  if (!isPlainObject(event) || event.type !== 'tool/call') return null;
  const data = eventData(event);
  const toolName = typeof data.name === 'string' && data.name.length > 0 ? data.name : null;
  if (!toolName) return null;
  return `${toolName}::${argumentsKey(data.arguments)}`;
}

/** Model-facing text of a real `tool/result` event (`data.message.content` text blocks). */
export function toolResultText(event) {
  if (!isPlainObject(event) || event.type !== 'tool/result') return '';
  const message = isPlainObject(eventData(event).message) ? eventData(event).message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

/** A result is empty when it carries no output at all: no blocks, or only blank text blocks. */
export function isResultEmpty(event) {
  if (!isPlainObject(event) || event.type !== 'tool/result') return false;
  const message = isPlainObject(eventData(event).message) ? eventData(event).message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  if (content.length === 0) return true;
  const textBlocks = content.filter(block => block && block.type === 'text');
  if (textBlocks.length === 0) return false;
  return textBlocks.map(block => (typeof block.text === 'string' ? block.text : '')).join('').trim().length === 0;
}

/** Non-zero exit markers: native bash reports command failure in the result text, not as isError. */
const EXIT_CODE_MARKER = /\[exit code:\s*(-?\d+)\]/g;
const SIGNAL_MARKER = /\[killed by signal:[^\]]*\]/;
const TIMEOUT_MARKER = /\[timed out after [^\]]*\]/;

/** Failure reasons of a real `tool/result` event: isError, error metadata, or a failure marker in the text. */
export function failureReasons(event) {
  if (!isPlainObject(event) || event.type !== 'tool/result') return [];
  const data = eventData(event);
  const message = isPlainObject(data.message) ? data.message : {};
  const reasons = [];
  if (message.isError === true) reasons.push('result isError');
  if (data.error !== undefined && data.error !== null) {
    const identity = isPlainObject(data.error) && typeof data.error.name === 'string' ? data.error.name : 'error';
    reasons.push('result error metadata (' + identity + ')');
  }
  const text = toolResultText(event);
  for (const match of text.matchAll(EXIT_CODE_MARKER)) {
    const code = Number(match[1]);
    if (Number.isFinite(code) && code !== 0) reasons.push('non-zero exit code ' + code);
  }
  if (SIGNAL_MARKER.test(text)) reasons.push('process killed by signal');
  if (TIMEOUT_MARKER.test(text)) reasons.push('command timed out');
  return reasons;
}

/** Whether a real `tool/result` event records a failed step. */
export function isFailureEvent(event) {
  return failureReasons(event).length > 0;
}

/** Deterministic batch heterogeneity statistics: population standard deviation and coefficient of variation. */
export function heterogeneityStats(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  const nums = [];
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('values must contain finite numbers');
    }
    nums.push(value);
  }
  if (nums.length === 0) return { count: 0, mean: 0, std: 0, cv: 0 };
  const mean = nums.reduce((sum, value) => sum + value, 0) / nums.length;
  const variance = nums.reduce((sum, value) => sum + (value - mean) ** 2, 0) / nums.length;
  const std = Math.sqrt(variance);
  const cv = mean === 0 ? 0 : std / Math.abs(mean);
  return { count: nums.length, mean, std, cv };
}

/** Diagnose one session's accumulated state. Repeated calls diagnose only above the limit. */
export function diagnose(state, config) {
  const cfg = normalizeConfig(config);
  const st = isPlainObject(state) ? state : {};
  const found = [];

  const repeats = isPlainObject(st.repeatCounts) ? st.repeatCounts : {};
  for (const signature of Object.keys(repeats).sort()) {
    const count = Number.isInteger(repeats[signature]) ? repeats[signature] : 0;
    if (count > cfg.maxRepeat) {
      found.push({
        kind: 'repeated-tool-call',
        severity: 'warn',
        subject: signature,
        detail: `tool call ${signature} repeated ${count} times (limit ${cfg.maxRepeat})`,
      });
    }
  }

  const failed = Number.isInteger(st.failedSteps) ? st.failedSteps : 0;
  if (failed > cfg.maxFailedSteps) {
    const last = typeof st.lastFailure === 'string' && st.lastFailure.length > 0 ? `; last: ${st.lastFailure}` : '';
    found.push({
      kind: 'excess-failures',
      severity: 'error',
      subject: 'failed-steps',
      detail: `${failed} failed tool/step results (limit ${cfg.maxFailedSteps})${last}`,
    });
  }

  const empty = Number.isInteger(st.emptyOutputs) ? st.emptyOutputs : 0;
  if (empty > 0) {
    found.push({
      kind: 'empty-output',
      severity: 'warn',
      subject: 'empty-output',
      detail: `${empty} tool result(s) returned empty output`,
    });
  }

  if (Number.isFinite(st.elapsedMs) && st.elapsedMs > cfg.maxElapsedMs) {
    found.push({
      kind: 'elapsed-exceeded',
      severity: 'warn',
      subject: 'elapsed',
      detail: `observed session elapsed ${Math.round(st.elapsedMs)}ms (limit ${cfg.maxElapsedMs}ms)`,
    });
  }

  return found;
}

/** Plugin-prefixed diagnostic context text. Empty when nothing was diagnosed. */
export function renderDiagnostics(list, maxDiagnostics) {
  if (!Array.isArray(list) || list.length === 0) return '';
  const cap = Number.isInteger(maxDiagnostics) && maxDiagnostics > 0 ? maxDiagnostics : DEFAULT_MAX_DIAGNOSTICS;
  const shown = list.slice(-cap);
  if (shown.length === 0) return '';
  return [
    'Evaluation feedback from observed DSH tool steps (deterministic rules):',
    ...shown.map(entry => `- ${entry.severity}/${entry.kind}: ${entry.detail}`),
    'Validate the next step against these diagnostics; change a repeated or failing call instead of retrying it unchanged.',
  ].join('\n');
}

/** Bounded session score: 1 for a clean session, decreasing with diagnosed problems. */
export function scoreState(state, config) {
  const cfg = normalizeConfig(config);
  const st = isPlainObject(state) ? state : {};
  const failed = Number.isInteger(st.failedSteps) ? st.failedSteps : 0;
  const empty = Number.isInteger(st.emptyOutputs) ? st.emptyOutputs : 0;
  const repeats = isPlainObject(st.repeatCounts) ? st.repeatCounts : {};
  let penalty = failed * 0.1 + empty * 0.05;
  for (const count of Object.values(repeats)) {
    if (Number.isInteger(count)) penalty += Math.max(0, count - cfg.maxRepeat) * 0.05;
  }
  if (Number.isFinite(st.elapsedMs) && st.elapsedMs > cfg.maxElapsedMs) penalty += 0.1;
  return Math.max(0, Math.min(1, 1 - penalty));
}

function diagnosticKey(sessionId, kind, subject) {
  return sessionId + '\u0000' + kind + '\u0000' + subject;
}

/** Register the evaluation feedback service and its runtime-context contribution. */
export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const sessions = new Map();
  const diagnostics = [];
  const index = new Map();

  function stateFor(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        startedAt: Date.now(),
        elapsedMs: 0,
        events: 0,
        repeatCounts: {},
        failedSteps: 0,
        emptyOutputs: 0,
        lastFailure: '',
      };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function upsert(sessionId, found, at) {
    for (const item of found) {
      const key = diagnosticKey(sessionId, item.kind, item.subject);
      const existing = index.get(key);
      if (existing) {
        existing.severity = item.severity;
        existing.detail = item.detail;
        existing.at = at;
        continue;
      }
      const entry = {
        sessionId,
        kind: item.kind,
        severity: item.severity,
        subject: item.subject,
        detail: item.detail,
        at,
      };
      index.set(key, entry);
      diagnostics.push(entry);
    }
    while (diagnostics.length > cfg.maxDiagnostics) {
      const dropped = diagnostics.shift();
      index.delete(diagnosticKey(dropped.sessionId, dropped.kind, dropped.subject));
    }
  }

  function record(sessionId, event) {
    const state = stateFor(sessionId);
    state.events += 1;
    state.elapsedMs = Date.now() - state.startedAt;
    const type = isPlainObject(event) && typeof event.type === 'string' ? event.type : '';
    if (type === 'tool/call') {
      const signature = toolSignature(event);
      if (signature !== null) {
        state.repeatCounts[signature] = (state.repeatCounts[signature] ?? 0) + 1;
      }
    } else if (type === 'tool/result') {
      const reasons = failureReasons(event);
      if (reasons.length > 0) {
        state.failedSteps += 1;
        state.lastFailure = reasons[0];
      }
      if (isResultEmpty(event)) state.emptyOutputs += 1;
    }
    upsert(sessionId, diagnose(state, cfg), Date.now());
    return state;
  }

  function listDiagnostics(sessionId) {
    const list = sessionId === undefined
      ? diagnostics
      : diagnostics.filter(entry => entry.sessionId === sessionId);
    return list.map(entry => ({ ...entry }));
  }

  function copyState(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return { sessionId, events: 0, elapsedMs: 0, repeatCounts: {}, failedSteps: 0, emptyOutputs: 0 };
    return { ...state, repeatCounts: { ...state.repeatCounts } };
  }

  const service = {
    record,
    state: copyState,
    diagnostics: listDiagnostics,
    score(sessionId) {
      return scoreState(sessions.get(sessionId) ?? {}, cfg);
    },
    heterogeneity(values) {
      return heterogeneityStats(values);
    },
    heterogeneityStats(values) {
      return heterogeneityStats(values);
    },
    batchHeterogeneity(values) {
      return heterogeneityStats(values);
    },
    config: {
      maxRepeatedToolCalls: cfg.maxRepeat,
      maxRepeat: cfg.maxRepeat,
      maxElapsedMs: cfg.maxElapsedMs,
      maxFailedSteps: cfg.maxFailedSteps,
      maxDiagnostics: cfg.maxDiagnostics,
    },
  };

  ctx.provide(SERVICE_NAME, service);
  // Transitional alias kept for the previous release name in paper.json.
  ctx.provide(`${PREFIX}Service`, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sessionId = session && typeof session.id === 'string' && session.id.length > 0
        ? session.id
        : undefined;
      if (!sessionId) return;
      try {
        record(sessionId, event);
      } catch {
        // Observation must never break the host session.
      }
    }, { global: true });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: (assembly) => {
        const scope = assembly && (assembly.agent ?? assembly.scope);
        const sessionId = scope && typeof scope.id === 'string' && scope.id.length > 0 ? scope.id : undefined;
        return renderDiagnostics(listDiagnostics(sessionId), cfg.maxDiagnostics);
      },
    });
  }

  return service;
}