// LOCKED: false
/**
 * EHRAgent-style debug feedback (evaluationFeedback).
 *
 * The plugin is a pure observation layer: it never executes generated code and
 * never calls a model. It subscribes to real `session/event` notifications,
 * turns failed `tool/result` events into structured traces, attributes each
 * trace to a small deterministic family, and exposes the accumulated traces and
 * executable-rate metrics as `ehragentDebugFeedback`. The latest failure for
 * the active session is also published as a runtime-context section, so the
 * model can see the diagnosis before its next step.
 *
 * Only Node.js built-ins are used. All helpers are pure and deterministic so the
 * same failure always receives the same category and explanation.
 */

export const name = 'ehragent-debug-feedback';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'ehragentDebugFeedback';

const MAX_TRACES = 20000;

const EXPLANATIONS = Object.freeze({
  'case-mismatch':
    'Most probable cause (case-mismatch): the identifier differs only by letter case from the stored value; use the exact case-sensitive spelling before retrying.',
  'missing-column':
    'Most probable cause (missing-column): the referenced column is absent from the queried table; check the table schema and the exact column name before retrying.',
  'null-value':
    'Most probable cause (null-value): a required value is null or None at runtime; guard the value or filter rows with missing values before parsing or arithmetic.',
  'invalid-syntax':
    'Most probable cause (invalid-syntax): the generated statement is not valid syntax; repair the grammar and re-run the statement.',
  'type-mismatch':
    'Most probable cause (type-mismatch): operands have incompatible runtime types; convert or validate the values before the operation.',
  timeout:
    'Most probable cause (timeout): the tool or query exceeded its execution budget; narrow the work or raise the time limit before retrying.',
  unknown:
    'Most probable cause (unknown): the failure text matches no known diagnostic pattern; inspect the raw tool output and the failing step manually.',
});

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Detect a probable case-only mismatch without hard-coding a task answer.
 * A token written in upper case (for example RDW) is suspicious when the same
 * token in lower case also occurs elsewhere in the message (for example rdw
 * among the example values).
 */
function detectCaseMismatch(text) {
  if (/case[- ]sensitive|case mismatch|大小写/i.test(text)) return true;
  const upperTokens = text.match(/\b[A-Z][A-Z0-9_]{1,}\b/g) || [];
  for (const token of upperTokens) {
    const lower = token.toLowerCase();
    if (lower === token) continue;
    const pattern = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(lower)}([^A-Za-z0-9_]|$)`);
    if (pattern.test(text)) return true;
  }
  return false;
}

/** Deterministic attribution of one failure message to one semantic family. */
function classifyMessage(message, errorType) {
  const text = String(message ?? '');
  if (/\b(?:null|none)\b|空值|empty (?:value|result)|missing value/i.test(text)) {
    return 'null-value';
  }
  if (/timed?\s*out|timeout|deadline exceeded|超时/i.test(text)) {
    return 'timeout';
  }
  if (/invalid syntax|syntax(?:error| error)|unexpected token|parse error|语法/i.test(text)) {
    return 'invalid-syntax';
  }
  if (detectCaseMismatch(text)) {
    return 'case-mismatch';
  }
  if (
    /(?:no|unknown|missing|absent)\s+(?:such\s+)?column|column\s+['"`]?[\w.$-]*['"`]?\s*(?:does not|doesn't|not)\s+exist|not in (?:the )?column|unknown (?:column|field)|schema/i.test(
      text,
    )
  ) {
    return 'missing-column';
  }
  if (
    /unsupported operand|type(?:error| mismatch)|must be (?:str|int|float|bool|bytes|string|number)|cannot (?:convert|concatenate)|类型/i.test(
      text,
    )
  ) {
    return 'type-mismatch';
  }
  const type = String(errorType ?? '');
  if (/timeout/i.test(type)) return 'timeout';
  if (/syntax/i.test(type)) return 'invalid-syntax';
  if (/null/i.test(type)) return 'null-value';
  return 'unknown';
}

/** Collapse a tool-result content array into plain text. */
export function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function combineMessage(reason, content) {
  const first = typeof reason === 'string' ? reason.trim() : '';
  const second = typeof content === 'string' ? content.trim() : '';
  if (first && second) {
    if (second.includes(first)) return second;
    if (first.includes(second)) return first;
    return `${first}\n${second}`;
  }
  return first || second;
}

function locationFromStack(stack) {
  if (typeof stack !== 'string') return null;
  const parenthesized = stack.match(/\(([^()\n]+:\d+:\d+)\)/);
  if (parenthesized) return parenthesized[1];
  const bare = stack.match(/\b([^\s()]+:\d+:\d+)\b/);
  return bare ? bare[1] : null;
}

/**
 * Normalize either a raw failure payload or a full `tool/result` event data
 * object into `{ errorType, message, location, code }`.
 */
export function parseTrace(input) {
  if (!input || typeof input !== 'object') {
    return { errorType: 'Unknown', message: '', location: null, code: null };
  }
  const data =
    input.data && typeof input.data === 'object' && !input.message && !input.error ? input.data : input;
  const error = data.error && typeof data.error === 'object' ? data.error : {};

  const rawName = typeof error.name === 'string' ? error.name.trim() : '';
  const errorType = rawName || 'Unknown';
  const contentText = messageText(data.message);
  const reason = [error.reason, error.message].find(
    (candidate) => typeof candidate === 'string' && candidate.trim().length > 0,
  );
  const message = combineMessage(reason, contentText);
  const location = locationFromStack(error.stack);
  const code = error.code === undefined || error.code === null ? null : String(error.code);

  return { errorType, message, location, code };
}

/** Return `{ category, family }` for a parsed trace; deterministic and total. */
export function classifyError(trace) {
  const errorType = String(trace?.errorType ?? 'Unknown');
  const category = classifyMessage(trace?.message, errorType);
  return { category, family: category };
}

/** Readable, deterministic explanation for a trace plus its classification. */
export function buildExplanation(trace, classification) {
  const category = classification?.category || classifyError(trace).category;
  const errorType = String(trace?.errorType ?? 'Unknown');
  const base = EXPLANATIONS[category] || EXPLANATIONS.unknown;
  return `${base} Detected error type: ${errorType}.`;
}

/** Small standalone store used by tests and by callers that keep their own list. */
export function createFeedbackStore() {
  const entries = [];
  return {
    record(entry) {
      const input = entry && typeof entry === 'object' ? entry : {};
      const ok = input.ok === true || input.success === true;
      const traceInput = input.trace && typeof input.trace === 'object' ? input.trace : null;
      if (ok || !traceInput) {
        const record = { ok, trace: null };
        entries.push(record);
        return record;
      }
      const trace = parseTrace(traceInput);
      const classification = classifyError(trace);
      const record = {
        ok: false,
        ...trace,
        category: classification.category,
        family: classification.family,
        explanation: buildExplanation(trace, classification),
      };
      entries.push(record);
      return record;
    },
    list() {
      return entries.slice();
    },
  };
}

/** Count total/success/failure and the fraction of tool calls that succeeded. */
export function summarize(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let successes = 0;
  let failures = 0;
  for (const entry of list) {
    if (entry && (entry.ok === true || entry.success === true)) successes += 1;
    else failures += 1;
  }
  const total = successes + failures;
  return {
    total,
    successes,
    failures,
    executableRate: total > 0 ? successes / total : 0,
  };
}

function sessionIdentifier(session) {
  const raw = session?.id ?? session?.sessionId;
  return raw === undefined || raw === null ? null : String(raw);
}

function callIdentifier(message, data) {
  const raw = message?.toolCallId ?? message?.source?.callId ?? data?.callId;
  return raw === undefined || raw === null ? null : String(raw);
}

function invocationFrom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null;
  const args = typeof raw.arguments === 'string' ? raw.arguments.trim() : '';
  return { name, arguments: args };
}

/** Model-facing text for the newest trace; empty when there is nothing to say. */
export function feedbackContext(trace) {
  if (!trace || typeof trace !== 'object') return '';
  const category = String(trace.category ?? '').trim() || 'unknown';
  const explanation = String(trace.explanation ?? '').trim();
  const observed = String(trace.message ?? trace.rawMessage ?? '').trim();
  const lines = [`EHRAgent debug feedback (${category}).`];
  if (explanation) lines.push(explanation);
  if (observed) lines.push(`Observed failure: ${observed}`);
  return lines.join('\n');
}

function buildFailureTrace(data, event, session, invocation) {
  const parsed = parseTrace(data);
  const classification = classifyError(parsed);
  const explanation = buildExplanation(parsed, classification);
  // Preserve the raw model-facing error text and, when the error itself has
  // content, append the real invocation that produced the failure. This keeps
  // an argument-validation failure traceable to the command the model asked
  // for. Contentless errors stay contentless so they remain identifiable.
  let message = parsed.message;
  if (message && invocation) {
    const label = invocation.name || 'tool';
    const suffix = invocation.arguments ? ` ${invocation.arguments}` : '';
    message = `${message}\nTool call: ${label}${suffix}`;
  }
  return {
    errorType: parsed.errorType,
    message,
    rawMessage: parsed.message,
    location: parsed.location,
    code: parsed.code,
    category: classification.category,
    family: classification.family,
    explanation,
    toolName: invocation?.name ?? null,
    toolArguments: invocation?.arguments || null,
    sessionId: sessionIdentifier(session),
    turn: data.turn ?? null,
    step: data.step ?? null,
    seq: event?.seq ?? null,
    at: event?.time ?? null,
  };
}

export function apply(ctx, config = {}) {
  const configuredMax = Number.isInteger(config?.maxTraces) && config.maxTraces > 0 ? config.maxTraces : MAX_TRACES;

  const state = {
    total: 0,
    successes: 0,
    failures: 0,
    traces: [],
    calls: new Map(),
  };

  const callKey = (session, callId) => `${sessionIdentifier(session) ?? ''}\u0000${callId}`;

  const rememberCall = (session, event) => {
    const data = event?.data;
    if (!data || !data.callId) return;
    const key = callKey(session, data.callId);
    state.calls.set(key, invocationFrom(data));
    if (state.calls.size > configuredMax) {
      const oldest = state.calls.keys().next().value;
      if (oldest !== undefined) state.calls.delete(oldest);
    }
  };

  const takeCall = (session, data) => {
    const id = callIdentifier(data.message, data);
    if (id === null) return null;
    const key = callKey(session, id);
    const invocation = state.calls.get(key) ?? null;
    state.calls.delete(key);
    return invocation;
  };

  const handleToolResult = (session, event) => {
    const data = event?.data;
    if (!data || !data.message || typeof data.message !== 'object') return;
    if (data.message.isError !== true) {
      state.total += 1;
      state.successes += 1;
      takeCall(session, data);
      return;
    }
    const invocation = takeCall(session, data);
    const trace = buildFailureTrace(data, event, session, invocation);
    state.total += 1;
    state.failures += 1;
    state.traces.push(trace);
    if (state.traces.length > configuredMax) {
      state.traces.splice(0, state.traces.length - configuredMax);
    }
  };

  const onSessionEvent = (session, event) => {
    try {
      if (!event) return;
      if (event.type === 'tool/call') {
        rememberCall(session, event);
        return;
      }
      if (event.type === 'tool/result') {
        handleToolResult(session, event);
      }
    } catch {
      // Observation must never break the host agent loop.
    }
  };

  const off = typeof ctx?.on === 'function' ? ctx.on('session/event', onSessionEvent) : null;

  const service = {
    name: SERVICE_KEY,
    list() {
      return state.traces.slice();
    },
    traces() {
      return state.traces.slice();
    },
    summary() {
      return {
        total: state.total,
        successes: state.successes,
        failures: state.failures,
        executableRate: state.total > 0 ? state.successes / state.total : 0,
      };
    },
    metrics() {
      return this.summary();
    },
    stats() {
      return this.summary();
    },
    parse: parseTrace,
    classify: classifyError,
    explain: buildExplanation,
  };

  const latestTraceFor = (agent) => {
    const id = agent?.id ?? agent?.sessionId ?? null;
    if (id === null) return null;
    const sessionId = String(id);
    for (let i = state.traces.length - 1; i >= 0; i -= 1) {
      if (state.traces[i].sessionId === sessionId) return state.traces[i];
    }
    return null;
  };

  if (typeof ctx?.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  // Feedback is only useful to the agent if it reaches the next request. The
  // context provider is dynamic: after a failed step it contributes the newest
  // trace, including the real tool call that produced the failure.
  if (ctx?.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    const registerContext = () =>
      ctx.systemPrompt.context({
        name: 'ehragent-debug-feedback',
        order: 8000,
        text: (context) => feedbackContext(latestTraceFor(context?.agent)),
      });
    if (typeof ctx.effect === 'function') {
      ctx.effect(registerContext, 'ehragent-debug-feedback: runtime context');
    } else {
      registerContext();
    }
  }

  if (off && typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      off();
      state.traces.length = 0;
    });
  }

  return service;
}

export default { name, inject, apply };