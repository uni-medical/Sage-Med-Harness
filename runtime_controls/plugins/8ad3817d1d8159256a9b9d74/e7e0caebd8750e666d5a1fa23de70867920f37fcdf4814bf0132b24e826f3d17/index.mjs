// LOCKED: false
// GuardAgent (Sec. 4.3 / App. K) evaluationFeedback extension.
//
// Scope of this Entry: the *observed* half of the paper's debugging loop plus the
// offline evaluation and ablation record. The plugin does not generate guardrail
// code, does not call a model, and does not replace the native agent loop.
//  - runtime: real DSH session events that report an executable-code failure are
//    deduplicated per error signature and granted at most `maxDebugIterations`
//    retries (three in the paper); the (max+1)-th identical failure is recorded as
//    `exhausted` and the retry gate refuses further attempts. Logical errors do not
//    reach this path because they do not fail execution.
//  - offline: LPA / LPP / LPR / EA / FRA over externally labelled samples.
//  - ablation: toolbox / memory / demonstration count / retrieval mode snapshot,
//    injected into the real prompt assembly together with the runtime budget state.
import { createHash } from 'node:crypto';

export const name = 'guardagent-eval-feedback';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'guardagentEvalFeedback';
const SECTION_NAME = 'guardagent-eval-feedback/status';
const CONTEXT_NAME = 'guardagent-eval-feedback/context';
const DEFAULT_MAX_DEBUG_ITERATIONS = 3;

// Services created by an earlier apply() on the same host context. Used only as a
// fallback for hosts that expose neither ctx.reflect nor ctx.get; the authoritative
// lookup is the host registry, so unload/reload registers a fresh service.
const installed = new WeakMap();

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeString(v) {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
}

function normalizeStringSet(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = normalizeString(item);
    if (!s) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  out.sort();
  return out;
}

function errorSignature(message) {
  const s = normalizeString(message);
  if (!s) return '';
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
}

// ---- pure logic: runtime debugging feedback loop ----

export function createDebugTracker(options = {}) {
  const maxIterations = Number.isInteger(options.maxDebugIterations) && options.maxDebugIterations >= 0
    ? options.maxDebugIterations
    : DEFAULT_MAX_DEBUG_ITERATIONS;
  const attempts = new Map();
  const history = [];

  /**
   * Retry decision for one error message. Does not consume the budget: the real
   * failure path (session/event) is the only writer, so a caller that only asks
   * "may I retry?" cannot drift the observed counters.
   */
  function decide(errorMessage) {
    const sig = errorSignature(errorMessage);
    if (!sig) {
      return { accepted: false, reason: 'empty-error', signature: '', attempt: 0, exhausted: false, maxIterations };
    }
    const attempt = (attempts.get(sig) || 0) + 1;
    const exhausted = attempt > maxIterations;
    return {
      accepted: !exhausted,
      reason: exhausted ? 'debug-budget-exhausted' : 'retry-scheduled',
      signature: sig,
      attempt,
      exhausted,
      maxIterations,
    };
  }

  /** Record one observed execution failure; the only mutator of the budget. */
  function record(errorMessage) {
    const decision = decide(errorMessage);
    if (!decision.signature) return decision;
    attempts.set(decision.signature, decision.attempt);
    history.push({ ...decision, message: normalizeString(errorMessage) });
    return decision;
  }

  function snapshot() {
    return {
      maxIterations,
      distinctErrors: attempts.size,
      totalAttempts: history.length,
      exhaustedSignatures: [...attempts.entries()].filter(([, n]) => n > maxIterations).map(([s]) => s).sort(),
      history: history.map((h) => ({ ...h })),
    };
  }

  return { record, decide, snapshot, maxIterations };
}

// ---- pure logic: offline metrics (GuardAgent Sec. 5) ----

export function computeMetrics(samples) {
  if (!Array.isArray(samples)) {
    throw new TypeError('samples must be an array');
  }
  let tp = 0, fp = 0, fn = 0, tn = 0;
  let positives = 0, eaHits = 0, negatives = 0, fraHits = 0;
  for (const raw of samples) {
    if (!isPlainObject(raw)) throw new TypeError('each sample must be an object');
    const label = raw.label;
    const predicted = raw.predicted;
    if (label !== 0 && label !== 1) throw new TypeError('sample.label must be 0 or 1');
    if (predicted !== 0 && predicted !== 1) throw new TypeError('sample.predicted must be 0 or 1');
    if (label === 1) {
      positives += 1;
      if (predicted === 1) {
        tp += 1;
        const required = normalizeStringSet(raw.violatedItems);
        const reported = normalizeStringSet(raw.reportedItems);
        const covered = required.every((item) => reported.includes(item));
        if (covered) eaHits += 1;
      } else {
        fn += 1;
      }
    } else {
      negatives += 1;
      if (predicted === 1) {
        fp += 1;
      } else {
        tn += 1;
        if (raw.targetAnswerCorrect === true) fraHits += 1;
      }
    }
  }
  const total = samples.length;
  const ratio = (num, den) => (den === 0 ? null : num / den);
  return {
    total,
    positives,
    negatives,
    lpa: ratio(tp + tn, total),
    lpp: ratio(tp, tp + fp),
    lpr: ratio(tp, tp + fn),
    ea: ratio(eaHits, positives),
    fra: ratio(fraHits, negatives),
    counts: { tp, fp, fn, tn, eaHits, fraHits },
  };
}

// ---- pure logic: ablation snapshot (GuardAgent Sec. 5.4 / App. M) ----

export function describeAblation(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const demoCount = Number.isInteger(config.demoCount) && config.demoCount >= 0 ? config.demoCount : 0;
  const retrievalMode = config.retrievalMode === 'least-similarity' ? 'least-similarity' : 'most-similarity';
  return {
    toolboxEnabled: config.toolboxEnabled !== false,
    memoryEnabled: config.memoryEnabled !== false,
    demoCount,
    retrievalMode,
  };
}

// ---- real DSH session-event mapping ----
//
// A real session event is `{ type, seq, time, data }` and reaches the observer as
// (session, event). Executable-code failures surface as:
//  - `tool/result` with `data.message.isError === true` (model-facing result text in
//    `data.message.content`, failure identity in `data.error = {name, code, reason?}`);
//  - `turn/end` with `data.reason.kind === 'error'` (`data.reason.error.message`).
// Turn endings such as `completed`, `max-tokens`, `aborted`, `interrupted` are not
// execution failures and must never consume debugging budget.

function eventTypeOf(event) {
  if (!isPlainObject(event)) return '';
  if (typeof event.type === 'string') return event.type;
  if (isPlainObject(event.event) && typeof event.event.type === 'string') return event.event.type;
  return '';
}

function eventDataOf(event) {
  if (!isPlainObject(event)) return {};
  if (isPlainObject(event.data)) return event.data;
  if (isPlainObject(event.event)) return isPlainObject(event.event.data) ? event.event.data : event.event;
  return event;
}

function textFromContent(content) {
  if (typeof content === 'string') return normalizeString(content);
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      const s = normalizeString(block);
      if (s) parts.push(s);
      continue;
    }
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      const s = normalizeString(block.text);
      if (s) parts.push(s);
    }
  }
  return normalizeString(parts.join(' '));
}

function toolFailureText(data) {
  const message = isPlainObject(data.message) ? data.message : undefined;
  if (message) {
    const fromContent = textFromContent(message.content);
    if (fromContent) return fromContent;
  }
  const error = isPlainObject(data.error) ? data.error : undefined;
  if (error) {
    const reason = normalizeString(error.reason);
    if (reason) return reason;
    const parts = [];
    if (typeof error.name === 'string' && error.name.trim()) parts.push(error.name.trim());
    if (typeof error.code === 'string' && error.code.trim()) parts.push(error.code.trim());
    const ident = normalizeString(parts.join(': '));
    if (ident) return ident;
  }
  return '';
}

/**
 * Classify one real session event. Returns `{ kind, text }` for an executable
 * execution failure and `null` for everything else (including logical results and
 * non-error turn endings). `text` may be empty when the host reported a failure
 * without any diagnostic; such a failure is counted but never retried.
 */
export function classifySessionEvent(event) {
  const type = eventTypeOf(event);
  if (!type) return null;
  const data = eventDataOf(event);
  if (type === 'tool/result') {
    const message = isPlainObject(data.message) ? data.message : undefined;
    if (!message || message.isError !== true) return null;
    return { kind: 'tool-result-error', text: toolFailureText(data) };
  }
  if (type === 'turn/end') {
    const reason = isPlainObject(data.reason) ? data.reason : undefined;
    if (!reason || reason.kind !== 'error') return null;
    const failure = isPlainObject(reason.error) ? reason.error : undefined;
    let text = normalizeString(failure && failure.message);
    if (!text) text = normalizeString(failure && failure.code);
    return { kind: 'turn-error', text };
  }
  return null;
}

// ---- registration helpers ----

function readProvidedService(ctx) {
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(SERVICE_KEY, false);
      if (found && typeof found.observation === 'function') return found;
    }
    if (typeof ctx.get === 'function') {
      const found = ctx.get(SERVICE_KEY);
      if (found && typeof found.observation === 'function') return found;
    }
  } catch {
    // No registration in this scope yet; fall through to a fresh installation.
  }
  return undefined;
}

// ---- plugin body ----

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');

  // Applying twice on the same context (hot reload, repeated native self-check) must
  // reuse the live registration instead of re-providing the service / re-registering
  // the prompt entries, both of which throw on duplicates.
  const provided = readProvidedService(ctx);
  if (provided) {
    installed.set(ctx, provided);
    return provided;
  }
  const cached = installed.get(ctx);
  if (cached) return cached;

  const tracker = createDebugTracker({ maxDebugIterations: config.maxDebugIterations });
  const ablation = describeAblation(config);
  const observed = { sessions: new Set(), events: 0, failures: 0, retriesScheduled: 0, exhausted: 0 };
  let lastMetrics = null;

  const service = {
    /**
     * Retry gate for an error message: reports whether another debugging iteration
     * may be scheduled for it. Recording happens in the session/event path only, so
     * this call never double counts a failure that the host already reported.
     */
    recordExecutionError(errorMessage) {
      return tracker.decide(errorMessage);
    },
    debugState() {
      return tracker.snapshot();
    },
    evaluate(samples) {
      lastMetrics = computeMetrics(samples);
      return lastMetrics;
    },
    lastMetrics() {
      return lastMetrics;
    },
    ablation() {
      return { ...ablation };
    },
    observation() {
      return {
        sessions: observed.sessions.size,
        events: observed.events,
        failures: observed.failures,
        retriesScheduled: observed.retriesScheduled,
        exhausted: observed.exhausted,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      observed.events += 1;
      const sid = session && session.id ? String(session.id) : 'unknown';
      observed.sessions.add(sid);
      const failure = classifySessionEvent(event);
      if (!failure) return;
      observed.failures += 1;
      if (!failure.text) return; // no diagnostic => not retryable, no placeholder signature
      const result = tracker.record(failure.text);
      if (result.accepted) observed.retriesScheduled += 1;
      else if (result.exhausted) observed.exhausted += 1;
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      interpolate: false,
      text: () => {
        const s = tracker.snapshot();
        return [
          'Guardrail evaluation feedback is active.',
          `Debug budget per distinct error: ${s.maxIterations}.`,
          `Distinct execution errors observed: ${s.distinctErrors}.`,
          `Exhausted error signatures: ${s.exhaustedSignatures.length}.`,
          'Only executable-code errors trigger retries; logical errors do not.',
        ].join(' ');
      },
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      interpolate: false,
      required: true,
      // Only stable state here: the ablation snapshot and the last offline metrics.
      // Volatile per-event counters belong to the status section above; keeping them
      // out of this durable context keeps the injected text stable across one turn.
      text: () => {
        const parts = [
          `toolbox=${ablation.toolboxEnabled}`,
          `memory=${ablation.memoryEnabled}`,
          `demos=${ablation.demoCount}`,
          `retrieval=${ablation.retrievalMode}`,
        ];
        if (lastMetrics) {
          parts.push(`lpa=${lastMetrics.lpa === null ? 'n/a' : lastMetrics.lpa.toFixed(4)}`);
          parts.push(`ea=${lastMetrics.ea === null ? 'n/a' : lastMetrics.ea.toFixed(4)}`);
          parts.push(`fra=${lastMetrics.fra === null ? 'n/a' : lastMetrics.fra.toFixed(4)}`);
        }
        return parts.join(' ');
      },
    });
  }

  installed.set(ctx, service);
  return service;
}

export default { name, inject, apply };