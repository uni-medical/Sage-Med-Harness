// LOCKED: false
// LOCKED: false
//
// drugsage-eval-feedback: Evaluation-Feedback mechanism (DrugSage, arXiv:2507.07189).
//
// The plugin observes the *real* host execution stream, keeps a candidate graph of
// executed attempts, and answers two control questions from that evidence:
//   1. which node should be expanded next  -> selectParent (robust-z + breadth + transfer)
//   2. which action family should be tried -> selectFamily (UCB + transfer)
// A failed tool result is turned into a failure candidate, matched against verified
// failure signatures, and the suggested fix is written back on the candidate.
//
// Boundaries of this plugin (extension service, not a replacement of the harness):
//   - it does not run the search loop, does not choose tools, and does not mutate
//     model actions; those remain owned by the native agent loop.
//   - it records only what the session event stream actually reports. It never
//     invents a validation score: a native step is recorded with score === null.
import { randomUUID } from 'node:crypto';

export const name = 'drugsage-eval-feedback';
export const inject = [];

const EPS = 1e-9;
const SERVICE_KEY = 'drugsageEvalFeedback';
const EVENT_PREFIX = 'drugsage-eval-feedback';
const MAX_ERROR_CHARS = 4000;
const MAX_EVENT_TAIL = 500;

// Execution events that carry the evidence this mechanism consumes.
const OBSERVED_EVENTS = new Set([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
]);

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mad(values) {
  if (!Array.isArray(values) || values.length === 0) return NaN;
  const m = median(values);
  const devs = values.map((v) => Math.abs(v - m));
  return median(devs);
}

function sigmoid(x) {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

// Direction alignment: convert raw metric to higher-is-better orientation.
export function alignDirection(rawScore, direction) {
  if (!isFiniteNumber(rawScore)) throw new TypeError('rawScore must be a finite number');
  if (direction !== 'higher' && direction !== 'lower') {
    throw new TypeError("direction must be 'higher' or 'lower'");
  }
  return direction === 'higher' ? rawScore : -rawScore;
}

// Robust standardization: (s - median) / max(MAD, eps), then 2*sigmoid(x)-1 in [-1,1].
export function robustStandardize(alignedScores, eps = EPS) {
  if (!Array.isArray(alignedScores) || alignedScores.length === 0) {
    throw new TypeError('alignedScores must be a non-empty array');
  }
  for (const v of alignedScores) {
    if (!isFiniteNumber(v)) throw new TypeError('alignedScores must contain finite numbers');
  }
  if (!isFiniteNumber(eps) || eps <= 0) throw new TypeError('eps must be a positive finite number');
  const m = median(alignedScores);
  const scale = Math.max(mad(alignedScores), eps);
  return alignedScores.map((v) => 2 * sigmoid((v - m) / scale) - 1);
}

// Parent sampling weight: sigmoid(beta * robustZ) * 1/(1+children) * (1 + lambda*transfer).
export function parentWeight({ robustZ, children, transfer, beta = 1, lambda = 1 }) {
  if (!isFiniteNumber(robustZ)) throw new TypeError('robustZ must be finite');
  if (!Number.isInteger(children) || children < 0) throw new TypeError('children must be a non-negative integer');
  if (!isFiniteNumber(transfer)) throw new TypeError('transfer must be finite');
  if (!isFiniteNumber(beta) || beta <= 0) throw new TypeError('beta must be positive');
  if (!isFiniteNumber(lambda) || lambda < 0) throw new TypeError('lambda must be non-negative');
  const perf = sigmoid(beta * robustZ);
  const breadth = 1 / (1 + children);
  const hist = 1 + lambda * transfer;
  const w = perf * breadth * hist;
  return w > 0 ? w : 0;
}

// Normalize weights into a probability distribution.
export function normalizeWeights(weights) {
  if (!Array.isArray(weights) || weights.length === 0) {
    throw new TypeError('weights must be a non-empty array');
  }
  for (const w of weights) {
    if (!isFiniteNumber(w) || w < 0) throw new TypeError('weights must be non-negative finite numbers');
  }
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return weights.map(() => 1 / weights.length);
  return weights.map((w) => w / total);
}

// Family-level UCB with bounded transfer bonus.
export function familyUcbIndex({ exploit, visits, t, alpha = 1, transfer = 0, eligibleCount = 1 }) {
  if (!isFiniteNumber(exploit)) throw new TypeError('exploit must be finite');
  if (!Number.isInteger(visits) || visits < 1) throw new TypeError('visits must be a positive integer');
  if (!Number.isInteger(t) || t < 0) throw new TypeError('t must be a non-negative integer');
  if (!isFiniteNumber(alpha) || alpha <= 0) throw new TypeError('alpha must be positive');
  if (!isFiniteNumber(transfer)) throw new TypeError('transfer must be finite');
  if (!Number.isInteger(eligibleCount) || eligibleCount < 1) throw new TypeError('eligibleCount must be a positive integer');
  const bonus = alpha * Math.sqrt(Math.log(t + 1) / (visits + eligibleCount));
  return exploit + bonus + transfer;
}

// Failure signature matching against verified fixes.
export function matchVerifiedFix(signatures, errorText) {
  if (!Array.isArray(signatures)) throw new TypeError('signatures must be an array');
  if (typeof errorText !== 'string') throw new TypeError('errorText must be a string');
  const hay = errorText.toLowerCase();
  for (const sig of signatures) {
    if (!sig || typeof sig.pattern !== 'string' || sig.pattern.length === 0) continue;
    if (sig.verified !== true) continue;
    if (hay.includes(sig.pattern.toLowerCase())) {
      return { matched: true, pattern: sig.pattern, fix: sig.fix ?? null, verified: true };
    }
  }
  return { matched: false, pattern: null, fix: null, verified: false };
}

function createState() {
  return {
    candidates: new Map(),
    families: new Map(),
    signatures: [],
    eventCount: 0,
    events: [],
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repairs: [],
    openToolCalls: new Map(),
  };
}

function sessionIdOf(session) {
  if (session && typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (session && session.header && typeof session.header.id === 'string') return session.header.id;
  return 'session';
}

function stepCoordinate(data) {
  const turn = data && Number.isInteger(data.turn) ? data.turn : 0;
  const step = data && Number.isInteger(data.step) ? data.step : 0;
  return { turn, step };
}

// Extract the human-readable text of a ToolResultMessage content payload.
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block.text === 'string' && (block.type === 'text' || block.type === undefined)) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function truncate(text, limit = MAX_ERROR_CHARS) {
  if (typeof text !== 'string') return '';
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function nonzeroExit(text) {
  if (typeof text !== 'string') return false;
  const m = /exit(?:ed)?\s*(?:code|status)\D{0,4}([1-9]\d{0,3})/i.exec(text);
  return Boolean(m);
}

// Decide from the *reported* tool result whether the execution failed.
function toolResultFailed(message, data) {
  if (message && message.isError === true) return true;
  if (data && data.error !== undefined && data.error !== null) return true;
  if (data && isFiniteNumber(data.exitCode) && data.exitCode !== 0) return true;
  if (message && isFiniteNumber(message.exitCode) && message.exitCode !== 0) return true;
  if (message && message.details && isFiniteNumber(message.details.exitCode) && message.details.exitCode !== 0) return true;
  return nonzeroExit(contentText(message && message.content)) || nonzeroExit(contentText(data && data.content));
}

function errorTextOf(message, data) {
  const parts = [];
  const fromMessage = contentText(message && message.content);
  if (fromMessage.length > 0) parts.push(fromMessage);
  const fromData = contentText(data && data.content);
  if (fromData.length > 0) parts.push(fromData);
  if (fromMessage.length === 0 && fromData.length === 0 && data && data.error != null) {
    const err = data.error;
    if (typeof err === 'string') parts.push(err);
    else if (typeof err.message === 'string') parts.push(err.message);
    else if (typeof err.reason === 'string') parts.push(err.reason);
    else {
      try {
        parts.push(JSON.stringify(err));
      } catch {
        parts.push(String(err));
      }
    }
  }
  const text = parts.join('\n').trim();
  return truncate(text.length > 0 ? text : 'tool execution failed without reported output');
}

function upsertCandidate(state, id, init) {
  const existing = state.candidates.get(id);
  if (existing) return existing;
  const rec = {
    id,
    status: 'pending',
    score: null,
    family: null,
    children: 0,
    source: 'event',
    ...init,
  };
  state.candidates.set(id, rec);
  return rec;
}

function recordToolFailure(state, rec, errorText) {
  rec.status = 'failed';
  rec.error = errorText;
  state.toolFailures += 1;
  const match = matchVerifiedFix(state.signatures, errorText);
  if (match.matched) {
    rec.fix = match.fix;
    rec.repairVerified = true;
    state.repairs.push({ candidateId: rec.id, pattern: match.pattern, fix: match.fix, at: Date.now() });
    if (state.repairs.length > MAX_EVENT_TAIL) state.repairs.shift();
  }
}

function recordEvent(state, session, event) {
  if (!event || typeof event.type !== 'string') return;
  const type = event.type;
  if (!OBSERVED_EVENTS.has(type)) return;
  const data = event.data && typeof event.data === 'object' ? event.data : {};

  state.eventCount += 1;
  state.events.push({ type, at: Date.now() });
  if (state.events.length > MAX_EVENT_TAIL) state.events.shift();

  if (type === 'step/start' || type === 'step/end') {
    const { turn, step } = stepCoordinate(data);
    const id = `step:${sessionIdOf(session)}:${turn}:${step}`;
    if (type === 'step/start') {
      state.steps += 1;
      upsertCandidate(state, id, {
        source: 'step',
        sessionId: sessionIdOf(session),
        turn,
        step,
      });
      return;
    }
    const rec = upsertCandidate(state, id, {
      source: 'step',
      sessionId: sessionIdOf(session),
      turn,
      step,
    });
    if (rec.status === 'pending') {
      rec.status = 'completed';
      rec.completedAt = Date.now();
    }
    return;
  }

  if (type === 'tool/call') {
    const callId =
      typeof data.callId === 'string' && data.callId.length > 0
        ? data.callId
        : typeof data.id === 'string' && data.id.length > 0
          ? data.id
          : null;
    if (callId === null) return;
    state.toolCalls += 1;
    const id = `${EVENT_PREFIX}:tool:${callId}`;
    const rec = upsertCandidate(state, id, {
      source: 'tool',
      callId,
      tool: typeof data.name === 'string' ? data.name : null,
      sessionId: sessionIdOf(session),
    });
    state.openToolCalls.set(callId, rec.id);
    return;
  }

  // tool/result
  const message = data.message && typeof data.message === 'object' ? data.message : null;
  const callId =
    message && typeof message.toolCallId === 'string' && message.toolCallId.length > 0
      ? message.toolCallId
      : typeof data.callId === 'string' && data.callId.length > 0
        ? data.callId
        : null;
  const id = callId !== null ? state.openToolCalls.get(callId) || `${EVENT_PREFIX}:tool:${callId}` : `${EVENT_PREFIX}:tool:${randomUUID()}`;
  const rec = upsertCandidate(state, id, {
    source: 'tool',
    callId,
    sessionId: sessionIdOf(session),
  });
  if (callId !== null) state.openToolCalls.delete(callId);
  if (toolResultFailed(message, data)) {
    recordToolFailure(state, rec, errorTextOf(message, data));
  } else if (rec.status === 'pending') {
    rec.status = 'completed';
    rec.completedAt = Date.now();
  }
}

// Family statistics are derived from recorded outcomes, never from call counts,
// so re-recording the same candidate cannot inflate a family's visit count.
function rebuildFamilies(state, direction) {
  const fams = new Map();
  for (const c of state.candidates.values()) {
    if (c.status !== 'completed' || !isFiniteNumber(c.score)) continue;
    if (typeof c.family !== 'string' || c.family.length === 0) continue;
    if (c.ensemble === true) continue;
    const aligned = direction === 'lower' ? -c.score : c.score;
    let fam = fams.get(c.family);
    if (!fam) {
      fam = { name: c.family, visits: 0, best: null };
      fams.set(c.family, fam);
    }
    fam.visits += 1;
    if (fam.best === null || aligned > fam.best) fam.best = aligned;
  }
  state.families = fams;
  return fams;
}

function resolveTransfer(transferOf, key) {
  if (typeof transferOf !== 'function') return 0;
  try {
    const value = transferOf(key);
    return isFiniteNumber(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const state = createState();
  const settings = config && typeof config === 'object' ? config : {};
  const alpha = isFiniteNumber(settings.alpha) && settings.alpha > 0 ? settings.alpha : 1;
  const beta = isFiniteNumber(settings.beta) && settings.beta > 0 ? settings.beta : 1;
  const lambda = isFiniteNumber(settings.lambda) && settings.lambda >= 0 ? settings.lambda : 1;

  if (Array.isArray(settings.signatures)) {
    for (const sig of settings.signatures) {
      if (sig && typeof sig.pattern === 'string' && sig.pattern.length > 0) {
        state.signatures.push({ pattern: sig.pattern, fix: sig.fix ?? null, verified: sig.verified === true });
      }
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        recordEvent(state, session, event);
      } catch {
        // observation must never break the host loop
      }
    });
  }

  const scoreCandidates = ({ direction = 'higher', eps = EPS } = {}) => {
    // Validate the direction up-front so a bad call is rejected even when there
    // is nothing to score yet.
    alignDirection(0, direction);
    const completed = [...state.candidates.values()].filter(
      (c) => c.status === 'completed' && isFiniteNumber(c.score) && c.ensemble !== true,
    );
    if (completed.length === 0) return [];
    const aligned = completed.map((c) => alignDirection(c.score, direction));
    const std = robustStandardize(aligned, eps);
    return completed.map((c, i) => ({
      id: c.id,
      family: c.family,
      raw: c.score,
      robustZ: std[i],
      status: c.status,
    }));
  };

  const service = {
    recordCandidate(patch = {}) {
      const id = patch && patch.id;
      if (typeof id !== 'string' || id.length === 0) throw new TypeError('id must be a non-empty string');
      const rec = upsertCandidate(state, id, { source: 'recorded' });
      if (typeof patch.family === 'string' && patch.family.length > 0) rec.family = patch.family;
      if (isFiniteNumber(patch.score)) rec.score = patch.score;
      if (patch.score === null) rec.score = null;
      if (patch.status === 'completed' || patch.status === 'failed' || patch.status === 'pending') rec.status = patch.status;
      if (Number.isInteger(patch.children) && patch.children >= 0) rec.children = patch.children;
      if (typeof patch.error === 'string') rec.error = truncate(patch.error);
      if (typeof patch.description === 'string') rec.description = patch.description;
      if (typeof patch.fix === 'string') rec.fix = patch.fix;
      if (patch.verified === true) rec.repairVerified = true;
      if (typeof patch.sessionId === 'string') rec.sessionId = patch.sessionId;
      rec.updatedAt = Date.now();
      state.candidates.set(id, rec);
      return { ...rec };
    },
    registerSignature({ pattern, fix, verified } = {}) {
      if (typeof pattern !== 'string' || pattern.length === 0) {
        throw new TypeError('pattern must be a non-empty string');
      }
      const entry = { pattern, fix: fix ?? null, verified: verified === true };
      const existing = state.signatures.findIndex((s) => s.pattern === pattern);
      if (existing >= 0) state.signatures[existing] = entry;
      else state.signatures.push(entry);
      return state.signatures.length;
    },
    suggestFix(errorText) {
      return matchVerifiedFix(state.signatures, errorText);
    },
    scoreCandidates,
    selectParent({ direction = 'higher', transferOf = () => 0 } = {}) {
      const scored = scoreCandidates({ direction });
      if (scored.length === 0) return null;
      const weights = scored.map((s) => {
        const rec = state.candidates.get(s.id);
        const children = rec && Number.isInteger(rec.children) && rec.children >= 0 ? rec.children : 0;
        const transfer = resolveTransfer(transferOf, s.id);
        return parentWeight({ robustZ: s.robustZ, children, transfer, beta, lambda });
      });
      const probs = normalizeWeights(weights);
      let best = 0;
      for (let i = 1; i < probs.length; i += 1) if (probs[i] > probs[best]) best = i;
      return {
        id: scored[best].id,
        probability: probs[best],
        weights: probs,
        ids: scored.map((s) => s.id),
        direction,
      };
    },
    selectFamily({ direction = 'higher', transferOf = () => 0 } = {}) {
      alignDirection(0, direction);
      const fams = [...rebuildFamilies(state, direction).values()];
      if (fams.length === 0) return null;
      const t = fams.reduce((a, f) => a + f.visits, 0);
      let best = null;
      for (const f of fams) {
        const exploit = isFiniteNumber(f.best) ? f.best : 0;
        const transfer = resolveTransfer(transferOf, f.name);
        const index = familyUcbIndex({
          exploit,
          visits: f.visits,
          t,
          alpha,
          transfer,
          eligibleCount: fams.length,
        });
        if (!best || index > best.index) {
          best = { name: f.name, index, exploit, visits: f.visits, eligibleCount: fams.length };
        }
      }
      return best;
    },
    snapshot() {
      const fams = rebuildFamilies(state, 'higher');
      return {
        candidates: [...state.candidates.values()].map((c) => ({ ...c })),
        families: [...fams.values()].map((f) => ({ ...f })),
        signatures: state.signatures.map((s) => ({ ...s })),
        eventCount: state.eventCount,
        stats: {
          steps: state.steps,
          toolCalls: state.toolCalls,
          toolFailures: state.toolFailures,
          repairs: state.repairs.length,
          observedTypes: [...new Set(state.events.map((e) => e.type))],
        },
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  return service;
}

export const __internal = { median, mad, sigmoid, EPS, SERVICE_KEY, EVENT_PREFIX };