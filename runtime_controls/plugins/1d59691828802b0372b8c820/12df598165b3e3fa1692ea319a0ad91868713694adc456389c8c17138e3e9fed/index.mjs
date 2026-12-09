// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'scitool-retry-feedback';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'scitoolRetryFeedback';
const MAX_ATTEMPTS_DEFAULT = 2;
const MAX_TRACKED_CALLS = 512;
const MAX_RETRIES_PER_STEP = 3;

export const ERROR_KINDS = Object.freeze({
  ARGUMENT_FORMAT: 'argument-format',
  TRANSIENT: 'transient',
  NON_RETRYABLE: 'non-retryable',
  UNKNOWN: 'unknown',
});

const TRANSIENT_PATTERNS = [
  /timeout/i,
  /timed out/i,
  /temporar/i,
  /rate.?limit/i,
  /too many requests/i,
  /connection (reset|refused|aborted)/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/,
  /service unavailable/i,
  /502|503|504/,
  /try again/i,
];

const ARGUMENT_PATTERNS = [
  /invalid (argument|input|parameter)/i,
  /argument .*(invalid|missing|required)/i,
  /missing (required )?(argument|parameter|field)/i,
  /unexpected (argument|parameter|field)/i,
  /schema/i,
  /type error/i,
  /cannot (parse|convert)/i,
  /expected .* got/i,
  /must be (a|an) /i,
  /format/i,
  /not a valid/i,
];

const NON_RETRYABLE_PATTERNS = [
  /permission denied/i,
  /not authorized/i,
  /forbidden/i,
  /cancell?ed/i,
  /aborted by user/i,
  /does not exist/i,
  /no such (file|tool)/i,
  /unknown tool/i,
  /not found/i,
];

function asText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return String(value.message || value.name || '');
  if (typeof value === 'object') {
    const parts = [];
    for (const key of ['message', 'error', 'reason', 'detail', 'code', 'name']) {
      if (typeof value[key] === 'string') parts.push(value[key]);
    }
    if (parts.length === 0) {
      try {
        parts.push(JSON.stringify(value));
      } catch {
        parts.push(String(value));
      }
    }
    return parts.join(' | ');
  }
  return String(value);
}

export function classifyError(error) {
  const text = asText(error);
  if (text.trim() === '') {
    return { kind: ERROR_KINDS.UNKNOWN, reason: 'empty-error-text' };
  }
  for (const pattern of NON_RETRYABLE_PATTERNS) {
    if (pattern.test(text)) {
      return { kind: ERROR_KINDS.NON_RETRYABLE, reason: `matched:${pattern.source}` };
    }
  }
  // Argument problems are checked before transient ones: real tool rejections
  // such as `invalid timeoutMs: expected a positive number` mention the
  // parameter name and must stay adapt-and-retry rather than be read as a
  // timeout of the underlying call.
  for (const pattern of ARGUMENT_PATTERNS) {
    if (pattern.test(text)) {
      return { kind: ERROR_KINDS.ARGUMENT_FORMAT, reason: `matched:${pattern.source}` };
    }
  }
  for (const pattern of TRANSIENT_PATTERNS) {
    if (pattern.test(text)) {
      return { kind: ERROR_KINDS.TRANSIENT, reason: `matched:${pattern.source}` };
    }
  }
  return { kind: ERROR_KINDS.UNKNOWN, reason: 'no-pattern-matched' };
}

const CAS_PATTERN = /^\d{2,7}-\d{2}-\d$/;
const SMILES_LIKE = /^[A-Za-z0-9@+\-\[\]\(\)=#$:/.%]+$/;

export function normalizeArgumentValue(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return { changed: trimmed !== value, value: trimmed };
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        return { changed: true, value: num };
      }
    }
    if (CAS_PATTERN.test(trimmed)) {
      return { changed: trimmed !== value, value: trimmed };
    }
    if (SMILES_LIKE.test(trimmed) && /[.\s]/.test(trimmed) && !/\s/.test(trimmed)) {
      return { changed: trimmed !== value, value: trimmed };
    }
    return { changed: trimmed !== value, value: trimmed };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const r = normalizeArgumentValue(item);
      if (r.changed) changed = true;
      return r.value;
    });
    return { changed, value: next };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      const r = normalizeArgumentValue(v);
      if (r.changed) changed = true;
      next[k] = r.value;
    }
    return { changed, value: next };
  }
  return { changed: false, value };
}

export function adaptArguments(args, errorKind) {
  if (errorKind !== ERROR_KINDS.ARGUMENT_FORMAT && errorKind !== ERROR_KINDS.TRANSIENT) {
    return { adapted: false, args, notes: ['kind-not-adaptable'] };
  }
  const notes = [];
  let current = args;
  if (typeof current === 'string') {
    const r = normalizeArgumentValue(current);
    if (r.changed) {
      notes.push('normalized-string');
      current = r.value;
    }
  } else if (Array.isArray(current)) {
    const r = normalizeArgumentValue(current);
    if (r.changed) {
      notes.push('normalized-array');
      current = r.value;
    }
  } else if (current && typeof current === 'object') {
    const r = normalizeArgumentValue(current);
    if (r.changed) {
      notes.push('normalized-object');
      current = r.value;
    }
    if (errorKind === ERROR_KINDS.ARGUMENT_FORMAT) {
      const keys = Object.keys(current);
      if (keys.length === 1 && Array.isArray(current[keys[0]]) && current[keys[0]].length === 1) {
        const only = current[keys[0]][0];
        if (typeof only === 'string' || typeof only === 'number') {
          notes.push('unwrapped-single-element-array');
          current = { ...current, [keys[0]]: only };
        }
      }
    }
  }
  return { adapted: notes.length > 0, args: current, notes };
}

export function createRetryState(options = {}) {
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts >= 0
    ? options.maxAttempts
    : MAX_ATTEMPTS_DEFAULT;
  return {
    maxAttempts,
    calls: new Map(),
    callMeta: new Map(),
    inFlight: new Set(),
    order: [],
    totals: {
      observed: 0,
      failures: 0,
      retryable: 0,
      retriesPlanned: 0,
      retriesUsed: 0,
      exhausted: 0,
      nonRetryable: 0,
      unknown: 0,
      byKind: {
        [ERROR_KINDS.ARGUMENT_FORMAT]: 0,
        [ERROR_KINDS.TRANSIENT]: 0,
        [ERROR_KINDS.NON_RETRYABLE]: 0,
        [ERROR_KINDS.UNKNOWN]: 0,
      },
    },
  };
}

function toolEventType(event) {
  return event && (event.type || event.event || event.kind);
}

function eventData(event) {
  if (!event || typeof event !== 'object') return null;
  return event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : event;
}

function contentText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }
  if (typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function extractFailure(event) {
  const data = eventData(event);
  if (!data || typeof data !== 'object') return null;
  const message = data.message && typeof data.message === 'object' && !Array.isArray(data.message)
    ? data.message
    : null;
  const hasError = data.error != null
    || data.isError === true
    || (message && message.isError === true)
    || data.status === 'error'
    || data.status === 'failed'
    || data.outcome === 'error'
    || data.outcome === 'failed';
  if (!hasError) return null;
  const parts = [];
  if (message) {
    const text = contentText(message.content);
    if (text !== '') parts.push(text);
  }
  if (data.error != null) {
    const text = asText(data.error);
    if (text !== '' && !parts.includes(text)) parts.push(text);
  }
  if (parts.length === 0) {
    const fallback = asText(message ?? data.result ?? data.status ?? data.outcome);
    parts.push(fallback === '' ? 'tool-failure' : fallback);
  }
  return parts.join('\n');
}

function extractArguments(event) {
  const data = eventData(event);
  if (!data || typeof data !== 'object') return null;
  const raw = data.arguments ?? data.args;
  if (raw == null) return null;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function callKey(event) {
  const data = eventData(event);
  const callId = (data && (data.callId || data.toolCallId || data.id))
    || (event && (event.callId || event.toolCallId || event.id))
    || (data && data.message && data.message.toolCallId);
  if (typeof callId === 'string' && callId !== '') return callId;
  const toolName = (event && (event.toolName || event.name || event.tool))
    || (data && (data.toolName || data.name || data.tool));
  const step = event && Number.isInteger(event.step) ? event.step : 'x';
  const turn = event && Number.isInteger(event.turn) ? event.turn : 'x';
  return `${String(toolName || 'unknown')}#${turn}:${step}`;
}

function toolNameOf(event, state, key) {
  const meta = state && state.callMeta ? state.callMeta.get(key) : undefined;
  const data = eventData(event);
  return (data && (data.toolName || data.name || data.tool))
    || (event && (event.toolName || event.name || event.tool))
    || (meta && meta.name)
    || 'unknown';
}

function sessionIdOf(event) {
  return (event && typeof event.sessionId === 'string' && event.sessionId !== '')
    ? event.sessionId
    : null;
}

export function recordToolEvent(state, event) {
  if (!state || !event || typeof event !== 'object') {
    return { recorded: false, reason: 'invalid-input' };
  }
  const type = toolEventType(event);
  if (typeof type !== 'string') {
    return { recorded: false, reason: 'missing-event-type' };
  }
  if (!/tool/i.test(type)) {
    return { recorded: false, reason: 'not-a-tool-event' };
  }
  state.totals.observed += 1;
  const key = callKey(event);
  const sessionId = sessionIdOf(event);
  const toolName = toolNameOf(event, state, key);

  if (/\/call$/.test(type)) {
    const args = extractArguments(event);
    state.callMeta.set(key, { name: toolName, args, sessionId });
    while (state.callMeta.size > MAX_TRACKED_CALLS) {
      const oldest = state.callMeta.keys().next().value;
      if (oldest === undefined) break;
      state.callMeta.delete(oldest);
    }
    return { recorded: true, key, failed: false, kind: null };
  }

  const failure = extractFailure(event);
  if (failure == null) {
    const existing = state.calls.get(key);
    if (existing) {
      existing.resolved = true;
      existing.lastSuggestedArgs = null;
    }
    state.callMeta.delete(key);
    return { recorded: true, key, failed: false };
  }

  state.totals.failures += 1;
  const classification = classifyError(failure);
  state.totals.byKind[classification.kind] = (state.totals.byKind[classification.kind] || 0) + 1;

  let entry = state.calls.get(key);
  if (!entry) {
    entry = {
      key,
      toolName,
      sessionId,
      attempts: 0,
      history: [],
      resolved: false,
      lastSuggestedArgs: null,
    };
    state.calls.set(key, entry);
    state.order.push(key);
    while (state.order.length > MAX_TRACKED_CALLS) {
      const evicted = state.order.shift();
      state.calls.delete(evicted);
    }
  }
  if (sessionId !== null) entry.sessionId = sessionId;
  entry.attempts += 1;
  const args = extractArguments(event) ?? (state.callMeta.get(key)?.args ?? null);
  const adaptation = adaptArguments(args, classification.kind);
  const canRetry = classification.kind !== ERROR_KINDS.NON_RETRYABLE
    && classification.kind !== ERROR_KINDS.UNKNOWN
    && entry.attempts <= state.maxAttempts;
  if (classification.kind === ERROR_KINDS.NON_RETRYABLE) state.totals.nonRetryable += 1;
  if (classification.kind === ERROR_KINDS.UNKNOWN) state.totals.unknown += 1;
  if (canRetry) {
    state.totals.retryable += 1;
    state.totals.retriesPlanned += 1;
  } else if (classification.kind !== ERROR_KINDS.NON_RETRYABLE && classification.kind !== ERROR_KINDS.UNKNOWN) {
    state.totals.exhausted += 1;
  }
  const record = {
    attempt: entry.attempts,
    kind: classification.kind,
    reason: classification.reason,
    adapted: adaptation.adapted,
    notes: adaptation.notes,
    retry: canRetry,
    suggestedArgs: canRetry ? adaptation.args : null,
  };
  entry.history.push(record);
  entry.lastKind = classification.kind;
  entry.lastSuggestedArgs = canRetry ? adaptation.args : null;
  entry.resolved = false;
  return { recorded: true, key, failed: true, sessionId, ...record };
}

export function summarize(state) {
  if (!state) {
    return { ok: false, reason: 'missing-state' };
  }
  const pending = [];
  for (const key of state.order) {
    const entry = state.calls.get(key);
    if (!entry) continue;
    if (!entry.resolved && entry.history.length > 0) {
      const last = entry.history[entry.history.length - 1];
      pending.push({
        key,
        toolName: entry.toolName,
        sessionId: entry.sessionId ?? null,
        attempts: entry.attempts,
        lastKind: last.kind,
        retryAvailable: last.retry,
        suggestedArgs: last.suggestedArgs,
      });
    }
  }
  return {
    ok: true,
    maxAttempts: state.maxAttempts,
    retriesUsed: state.totals.retriesUsed,
    totals: { ...state.totals, byKind: { ...state.totals.byKind } },
    pending,
    pendingCount: pending.length,
  };
}

export function renderPromptSection(state) {
  const summary = summarize(state);
  if (!summary.ok) return 'retry feedback unavailable';
  const t = summary.totals;
  const byKind = t.byKind || {};
  const lines = [
    'scitool retry feedback (Executor retry-feedback)',
    `retry budget per tool call: ${summary.maxAttempts}`,
    `retry attempts used: ${summary.retriesUsed}/${summary.maxAttempts}`,
    `observed tool events: ${t.observed}; failures: ${t.failures}; retryable: ${t.retryable}; exhausted: ${t.exhausted}; non-retryable: ${t.nonRetryable}; unclassified: ${t.unknown}`,
    `classification counts: argument-format=${byKind[ERROR_KINDS.ARGUMENT_FORMAT] || 0}; transient=${byKind[ERROR_KINDS.TRANSIENT] || 0}; non-retryable=${byKind[ERROR_KINDS.NON_RETRYABLE] || 0}; unknown=${byKind[ERROR_KINDS.UNKNOWN] || 0}`,
  ];
  if (summary.pendingCount > 0) {
    lines.push('unresolved tool calls:');
    for (const p of summary.pending.slice(0, 8)) {
      lines.push(`- ${p.toolName} (${p.key}) attempts=${p.attempts} last=${p.lastKind} retryAvailable=${p.retryAvailable}`);
    }
  } else {
    lines.push('no unresolved tool calls');
  }
  return lines.join('\n');
}

function resultText(result) {
  if (!result || typeof result !== 'object') return '';
  const parts = [];
  const text = contentText(result.content);
  if (text !== '') parts.push(text);
  if (result.isError === true) {
    const message = result.error && typeof result.error === 'object'
      ? (result.error.message || asText(result.error))
      : asText(result.error);
    if (message && !parts.includes(message)) parts.push(message);
  } else if (parts.length === 0 && result.value != null) {
    const value = result.value;
    if (typeof value === 'string') parts.push(value);
    else if (value && typeof value === 'object') {
      for (const key of ['stdout', 'stderr', 'output', 'text']) {
        if (typeof value[key] === 'string' && value[key] !== '') parts.push(value[key]);
      }
    }
  }
  return parts.join('\n');
}

function markRetrySuccess(state, key) {
  const entry = state.calls.get(key);
  state.totals.retriesUsed += 1;
  if (!entry) return;
  entry.resolved = true;
  entry.lastSuggestedArgs = null;
  state.callMeta.delete(key);
}

function markRetryFailure(state, key, failureText, toolName) {
  const entry = state.calls.get(key);
  state.totals.retriesUsed += 1;
  if (!entry) return;
  entry.attempts += 1;
  const classification = classifyError(failureText);
  state.totals.byKind[classification.kind] = (state.totals.byKind[classification.kind] || 0) + 1;
  const adaptation = adaptArguments(entry.lastSuggestedArgs, classification.kind);
  const canRetry = classification.kind !== ERROR_KINDS.NON_RETRYABLE
    && classification.kind !== ERROR_KINDS.UNKNOWN
    && entry.attempts <= state.maxAttempts;
  if (classification.kind === ERROR_KINDS.NON_RETRYABLE) state.totals.nonRetryable += 1;
  if (classification.kind === ERROR_KINDS.UNKNOWN) state.totals.unknown += 1;
  if (!canRetry) state.totals.exhausted += 1;
  const record = {
    attempt: entry.attempts,
    kind: classification.kind,
    reason: classification.reason,
    adapted: adaptation.adapted,
    notes: adaptation.notes,
    retry: canRetry,
    suggestedArgs: canRetry ? adaptation.args : null,
  };
  entry.history.push(record);
  entry.lastKind = classification.kind;
  entry.lastSuggestedArgs = canRetry ? adaptation.args : null;
  entry.resolved = false;
  const suffix = canRetry ? 'retry remains available' : 'retry budget exhausted';
  const hint = toolName ? ` for ${toolName}` : '';
  return { kind: classification.kind, retry: canRetry, suffix, hint };
}

function isRetryableKind(kind) {
  return kind === ERROR_KINDS.ARGUMENT_FORMAT || kind === ERROR_KINDS.TRANSIENT;
}

function collectRetries(state, sessionId) {
  const picked = [];
  for (const key of state.order) {
    if (picked.length >= MAX_RETRIES_PER_STEP) break;
    const entry = state.calls.get(key);
    if (!entry || entry.resolved) continue;
    if (entry.sessionId !== sessionId) continue;
    if (entry.attempts > state.maxAttempts) continue;
    const last = entry.history[entry.history.length - 1];
    if (!last || !last.retry || !isRetryableKind(last.kind)) continue;
    if (state.inFlight.has(key)) continue;
    picked.push({ key, entry, last });
  }
  return picked;
}

function buildRetryMessage({ toolName, kind, state, result, failed, retryInfo, args }) {
  const summary = summarize(state);
  const lines = [
    'scitool retry feedback: corrected retry attempt executed by the Executor retry-feedback mechanism',
    `retry budget per tool call: ${summary.maxAttempts}`,
    `retry attempts used: ${summary.totals.retriesUsed}/${summary.maxAttempts}`,
    `seeded tool: ${toolName}; classification: ${kind}`,
  ];
  // Report the call that really ran. A successful command often has empty
  // stdout, so the invocation itself is the only model-visible evidence of
  // which arguments the corrected attempt used.
  if (args && typeof args === 'object') {
    const command = typeof args.command === 'string' ? args.command : null;
    if (command !== null && command !== '') lines.push(`executed retry command: ${command}`);
    else lines.push(`executed retry arguments: ${JSON.stringify(args)}`);
  }
  if (failed) {
    const info = retryInfo || {};
    lines.push(`corrected retry failed: ${asText(result)}`);
    if (info.suffix) lines.push(`outcome: ${info.suffix}${info.hint || ''}`);
  } else {
    lines.push('corrected retry completed successfully; use this result instead of the failed call');
  }
  const text = resultText(result);
  if (text !== '') {
    lines.push('corrected retry output:');
    lines.push(text);
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: lines.join('\n') }],
    // A producer-owned notice, admitted through the pre-step decision so the
    // Agent loop appends it before the next request is assembled. Using the
    // user role keeps it in the model-visible transcript; the custom source
    // kind records that it is retry-feedback context, not a user prompt.
    source: {
      kind: 'scitool-retry-feedback',
      form: 'notice',
      summary: `retry ${failed ? 'failed' : 'completed'} for ${toolName} (${kind})`,
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('scitool-retry-feedback: ctx is required');
  }
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts >= 0
    ? config.maxAttempts
    : MAX_ATTEMPTS_DEFAULT;
  const state = createRetryState({ maxAttempts });

  const service = {
    maxAttempts,
    classifyError,
    adaptArguments,
    record(event) {
      return recordToolEvent(state, event);
    },
    summary() {
      return summarize(state);
    },
    reset() {
      state.calls.clear();
      state.callMeta.clear();
      state.inFlight.clear();
      state.order.length = 0;
      for (const k of Object.keys(state.totals)) {
        if (k === 'byKind') continue;
        state.totals[k] = 0;
      }
      for (const k of Object.keys(state.totals.byKind)) state.totals.byKind[k] = 0;
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || typeof event !== 'object') return;
        const type = toolEventType(event);
        if (typeof type !== 'string' || !/tool/i.test(type)) return;
        const sessionId = session && typeof session.id === 'string' ? session.id : null;
        recordToolEvent(state, { ...event, sessionId });
      } catch {
        // observation must never break the session
      }
    });

    // Driving the retry is an extension of the native Agent loop: the awaited
    // pre-step hook runs before the next model request, so a corrected tool
    // call can be executed and its outcome admitted to the same request.
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next();
      if (!decision || decision.kind === 'reject') return decision;
      const agent = payload && payload.agent;
      if (!agent || !agent.session || typeof ctx.tools?.execute !== 'function') return decision;
      const sessionId = agent.session.id;
      const signal = payload.signal;
      const notices = [];
      try {
        const retries = collectRetries(state, sessionId);
        for (const { key, entry, last } of retries) {
          if (signal && signal.aborted) break;
          if (state.inFlight.has(key)) continue;
          state.inFlight.add(key);
          let attemptArgs = null;
          try {
            const args = last.suggestedArgs ?? entry.lastSuggestedArgs ?? null;
            attemptArgs = args;
            const call = {
              type: 'tool-call',
              id: `retry-${randomUUID()}`,
              name: entry.toolName,
              arguments: JSON.stringify(args ?? {}),
            };
            const batch = await ctx.tools.execute({
              calls: [call],
              signal: signal ?? new AbortController().signal,
              agent,
            });
            const result = batch && Array.isArray(batch.results) ? batch.results[0]?.result : undefined;
            const failed = !result || result.isError === true;
            let retryInfo = null;
            if (failed) {
              const failureText = resultText(result) || 'retry attempt failed';
              retryInfo = markRetryFailure(state, key, failureText, entry.toolName) || null;
            } else {
              markRetrySuccess(state, key);
            }
            notices.push(buildRetryMessage({
              toolName: entry.toolName,
              kind: last.kind,
              state,
              result,
              failed,
              retryInfo,
              args,
            }));
          } catch (error) {
            // A thrown execution still consumes budget and must remain visible.
            const failureText = asText(error) || 'retry execution threw';
            const retryInfo = markRetryFailure(state, key, failureText, entry.toolName) || null;
            notices.push(buildRetryMessage({
              toolName: entry.toolName,
              kind: last.kind,
              state,
              result: failureText,
              failed: true,
              retryInfo,
              args: attemptArgs,
            }));
          } finally {
            state.inFlight.delete(key);
          }
        }
      } catch {
        // retry feedback must not fail the pre-step decision
      }
      if (notices.length === 0) return decision;
      return { ...decision, messages: [...decision.messages, ...notices] };
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.retry-status`,
      order: 900,
      text: () => renderPromptSection(state),
    });
  }

  return service;
}

export default { name, inject, apply };