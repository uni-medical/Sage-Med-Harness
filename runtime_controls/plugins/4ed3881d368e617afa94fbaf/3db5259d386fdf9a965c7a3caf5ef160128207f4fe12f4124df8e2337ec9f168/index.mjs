// LOCKED: false
// LOCKED: false
/**
 * Deterministic evaluation-feedback extension for the native DSH Agent.
 *
 * It observes committed `session/event` records of real Sessions and exposes a
 * per-session evidence summary plus a deterministic acceptance verdict. It does
 * not call a model, replace the agent loop, or terminate a turn: the revise/stop
 * decision is advice for the caller.
 *
 * Real host event shape (DSH session contract):
 *   { type, seq, time, data, surfaceOp? }
 * so every payload field is read from `event.data` (`time` is epoch ms on the
 * envelope). Counted evidence: turn/start, turn/end, step/start, step/end,
 * tool/call (name + raw arguments JSON), tool/result (message.isError),
 * compaction/end (error), accumulated reported tokens and elapsed time.
 */

export const name = 'amie-eval-feedback';
export const inject = [];

const PREFIX = 'amieEvalFeedback';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toNonNegInt(v, fallback) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const n = Math.floor(v);
  return n < 0 ? fallback : n;
}

function normalizeLimits(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    maxReportedTokens: src.maxReportedTokens === null || src.maxReportedTokens === undefined
      ? null
      : toNonNegInt(src.maxReportedTokens, null),
    maxElapsedMs: src.maxElapsedMs === null || src.maxElapsedMs === undefined
      ? null
      : toNonNegInt(src.maxElapsedMs, null),
    maxFailedCompactions: toNonNegInt(src.maxFailedCompactions, 0),
    maxRepeatedToolCalls: toNonNegInt(src.maxRepeatedToolCalls, 0),
  };
}

function normalizeConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    limits: normalizeLimits(src.limits),
    repeatWindow: toNonNegInt(src.repeatWindow, 3),
    maxEvents: toNonNegInt(src.maxEvents, 20000),
  };
}

/** Commit payload of a real host event; never the envelope. */
function eventData(event) {
  return isPlainObject(event.data) ? event.data : {};
}

/** Best-effort extraction of a tool call's name and raw arguments. */
function toolCallOf(event) {
  const data = eventData(event);
  const toolName = typeof data.name === 'string'
    ? data.name
    : (typeof data.toolName === 'string' ? data.toolName : null);
  if (toolName === null) return null;
  let args = data.arguments;
  if (args === undefined) args = data.args;
  if (args === undefined) args = data.input;
  return { name: toolName, args };
}

/**
 * Stable signature for "same tool with identical arguments". The host stores
 * `arguments` as the raw JSON string exactly as the model produced it, so the
 * raw string is the deterministic identity of the dispatch.
 */
function toolSignature(event) {
  const call = toolCallOf(event);
  if (call === null) return null;
  let argsKey;
  if (typeof call.args === 'string') {
    argsKey = call.args;
  } else {
    try {
      argsKey = JSON.stringify(call.args === undefined ? null : call.args);
    } catch {
      argsKey = '<unserializable>';
    }
  }
  return call.name + '\u0000' + argsKey;
}

function eventKind(event) {
  if (!isPlainObject(event)) return null;
  if (typeof event.type === 'string') return event.type;
  if (typeof event.kind === 'string') return event.kind;
  return null;
}

/** Envelope time in epoch milliseconds; real host events carry `time`. */
function eventTime(event) {
  const candidates = [event.time, event.timestamp, event.at];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string') {
      const parsed = Date.parse(c);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function eventTokens(event) {
  const data = eventData(event);
  const usage = isPlainObject(data.usage) ? data.usage : null;
  const candidates = [
    usage && usage.totalTokens,
    data.totalTokens,
    data.tokens,
    usage && usage.outputTokens,
    data.outputTokens,
  ];
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) return Math.floor(c);
  }
  return null;
}

/** A real tool/result whose model-facing message is marked as a failure. */
function isToolResultFailure(event) {
  if (eventKind(event) !== 'tool/result') return false;
  const data = eventData(event);
  const message = isPlainObject(data.message) ? data.message : null;
  return message !== null && message.isError === true;
}

function isCompactionFailure(event) {
  const kind = eventKind(event);
  if (kind === null || !kind.includes('compact')) return false;
  const data = eventData(event);
  if (data.error !== undefined && data.error !== null) return true;
  return kind.endsWith('/failed') || kind.endsWith('/error');
}

/** Explicit failure events; compaction failures are accounted separately. */
function isFailureEvent(event) {
  const kind = eventKind(event);
  if (kind === null) return false;
  if (kind.includes('compact')) return false;
  if (kind.endsWith('/failed') || kind.endsWith('/error') || kind === 'error') return true;
  const data = eventData(event);
  if (data.ok === false) return true;
  if (
    (kind === 'turn/end' || kind === 'step/end')
    && isPlainObject(data.reason)
    && data.reason.kind === 'error'
  ) return true;
  return false;
}

/**
 * Pure reducer: fold a list of real session events into a deterministic summary.
 * No model calls, no I/O.
 */
export function summarizeEvents(events, config) {
  const cfg = normalizeConfig(config);
  const list = Array.isArray(events) ? events : [];
  const summary = {
    eventCount: 0,
    turnStarts: 0,
    turnEnds: 0,
    stepStarts: 0,
    stepEnds: 0,
    toolCalls: 0,
    repeatedToolCalls: 0,
    failedCompactions: 0,
    errors: 0,
    reportedTokens: 0,
    tokensReported: false,
    firstTime: null,
    lastTime: null,
    elapsedMs: null,
    truncated: false,
  };

  // Signatures of the most recent tool calls, bounded by the repeat window.
  const recent = [];

  for (let i = 0; i < list.length; i += 1) {
    if (summary.eventCount >= cfg.maxEvents) {
      summary.truncated = true;
      break;
    }
    const event = list[i];
    if (!isPlainObject(event)) continue;
    summary.eventCount += 1;

    const kind = eventKind(event);
    if (kind === 'turn/start') summary.turnStarts += 1;
    else if (kind === 'turn/end') summary.turnEnds += 1;
    else if (kind === 'step/start') summary.stepStarts += 1;
    else if (kind === 'step/end') summary.stepEnds += 1;

    if (kind !== null && (kind === 'tool/call' || kind === 'tool/start' || kind === 'tool/invoke')) {
      summary.toolCalls += 1;
      const sig = toolSignature(event);
      if (sig !== null && cfg.repeatWindow > 0) {
        if (recent.includes(sig)) summary.repeatedToolCalls += 1;
        recent.push(sig);
        while (recent.length > cfg.repeatWindow) recent.shift();
      }
    }

    if (isCompactionFailure(event)) summary.failedCompactions += 1;
    if (isToolResultFailure(event) || isFailureEvent(event)) summary.errors += 1;

    const tokens = eventTokens(event);
    if (tokens !== null) {
      summary.reportedTokens += tokens;
      summary.tokensReported = true;
    }

    const t = eventTime(event);
    if (t !== null) {
      if (summary.firstTime === null || t < summary.firstTime) summary.firstTime = t;
      if (summary.lastTime === null || t > summary.lastTime) summary.lastTime = t;
    }
  }

  if (summary.firstTime !== null && summary.lastTime !== null) {
    summary.elapsedMs = Math.max(0, summary.lastTime - summary.firstTime);
  }

  return summary;
}

/**
 * Pure evaluator: compare a summary against limits and produce a verdict.
 */
export function evaluateSummary(summary, limits) {
  const lim = normalizeLimits(limits);
  const s = isPlainObject(summary) ? summary : {};
  const violations = [];

  const failedCompactions = toNonNegInt(s.failedCompactions, 0);
  if (failedCompactions > lim.maxFailedCompactions) {
    violations.push({
      code: 'failed-compactions',
      observed: failedCompactions,
      limit: lim.maxFailedCompactions,
      mechanism: 'contextMemory',
    });
  }

  const repeated = toNonNegInt(s.repeatedToolCalls, 0);
  if (repeated > lim.maxRepeatedToolCalls) {
    violations.push({
      code: 'repeated-tool-calls',
      observed: repeated,
      limit: lim.maxRepeatedToolCalls,
      mechanism: 'orchestration',
    });
  }

  if (lim.maxReportedTokens !== null) {
    const tokens = toNonNegInt(s.reportedTokens, 0);
    if (tokens > lim.maxReportedTokens) {
      violations.push({
        code: 'reported-tokens',
        observed: tokens,
        limit: lim.maxReportedTokens,
        mechanism: 'evaluationFeedback',
      });
    }
  }

  if (lim.maxElapsedMs !== null) {
    const elapsed = s.elapsedMs === null || s.elapsedMs === undefined ? 0 : toNonNegInt(s.elapsedMs, 0);
    if (elapsed > lim.maxElapsedMs) {
      violations.push({
        code: 'elapsed-ms',
        observed: elapsed,
        limit: lim.maxElapsedMs,
        mechanism: 'evaluationFeedback',
      });
    }
  }

  const errors = toNonNegInt(s.errors, 0);
  if (errors > 0) {
    violations.push({
      code: 'errors',
      observed: errors,
      limit: 0,
      mechanism: 'evaluationFeedback',
    });
  }

  const turnStarts = toNonNegInt(s.turnStarts, 0);
  const turnEnds = toNonNegInt(s.turnEnds, 0);
  if (turnStarts !== turnEnds) {
    violations.push({
      code: 'unbalanced-turns',
      observed: turnStarts - turnEnds,
      limit: 0,
      mechanism: 'orchestration',
    });
  }

  const stepStarts = toNonNegInt(s.stepStarts, 0);
  const stepEnds = toNonNegInt(s.stepEnds, 0);
  if (stepStarts !== stepEnds) {
    violations.push({
      code: 'unbalanced-steps',
      observed: stepStarts - stepEnds,
      limit: 0,
      mechanism: 'orchestration',
    });
  }

  const passed = violations.length === 0;
  return {
    passed,
    violations,
    decision: passed ? 'stop' : 'revise',
    stopReason: passed ? 'satisfied' : null,
    mechanisms: Array.from(new Set(violations.map((v) => v.mechanism))).sort(),
  };
}

/**
 * Pure helper: build a feedback decision object from a verdict.
 */
export function buildDecision(verdict, reason) {
  const v = isPlainObject(verdict) ? verdict : {};
  const passed = v.passed === true;
  const violationCodes = Array.isArray(v.violations) ? v.violations.map((x) => x.code) : [];
  const base = {
    action: passed ? 'stop' : 'revise',
    target: 'harness',
    mechanisms: Array.isArray(v.mechanisms) ? v.mechanisms.slice() : [],
    reason: typeof reason === 'string' && reason.length > 0
      ? reason
      : (passed
        ? 'all acceptance limits satisfied'
        : 'acceptance limits violated: ' + violationCodes.join(',')),
  };
  if (passed) {
    base.stopReason = 'satisfied';
  } else {
    base.expectedEffect = 'reduce violations: ' + violationCodes.join(',');
  }
  return base;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error(PREFIX + ': ctx is required');
  }
  if (typeof ctx.on !== 'function') {
    throw new Error(PREFIX + ': ctx.on is required to observe session events');
  }
  if (typeof ctx.provide !== 'function') {
    throw new Error(PREFIX + ': ctx.provide is required to expose the evaluation service');
  }

  const cfg = normalizeConfig(config);
  const sessions = new Map();

  function keyOf(session) {
    if (session === null || typeof session !== 'object') return 'anonymous';
    if (session.id !== undefined && session.id !== null) return String(session.id);
    if (session.sessionId !== undefined && session.sessionId !== null) return String(session.sessionId);
    return 'anonymous';
  }

  function bucketFor(session) {
    const key = keyOf(session);
    let bucket = sessions.get(key);
    if (!bucket) {
      bucket = { key, events: [], summary: null, verdict: null };
      sessions.set(key, bucket);
    }
    return bucket;
  }

  const service = {
    limits: cfg.limits,
    record(session, event) {
      const bucket = bucketFor(session);
      if (bucket.events.length < cfg.maxEvents) {
        bucket.events.push(event);
      }
      bucket.summary = null;
      bucket.verdict = null;
      return bucket.events.length;
    },
    summary(session) {
      const bucket = bucketFor(session);
      if (bucket.summary === null) {
        bucket.summary = summarizeEvents(bucket.events, cfg);
      }
      return bucket.summary;
    },
    evaluate(session) {
      const bucket = bucketFor(session);
      if (bucket.verdict === null) {
        bucket.verdict = evaluateSummary(service.summary(session), cfg.limits);
      }
      return bucket.verdict;
    },
    decision(session, reason) {
      return buildDecision(service.evaluate(session), reason);
    },
    reset(session) {
      const bucket = bucketFor(session);
      bucket.events = [];
      bucket.summary = null;
      bucket.verdict = null;
    },
    sessions() {
      return Array.from(sessions.keys());
    },
  };

  // Real host transport: committed session events are published per Session.
  ctx.on('session/event', (session, event) => {
    try {
      service.record(session, event);
    } catch {
      // observation must never break the host session
    }
  });

  ctx.provide(PREFIX, service);

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      sessions.clear();
    });
  }

  return service;
}