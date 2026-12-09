// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'eval-feedback-public-health';
export const inject = [];

const PREFIX = 'evalFeedbackPublicHealth';

// ---- 纯逻辑：来源筛选 ----
export const SCREEN_THRESHOLD = 0.5;

export function screenSource({ screenConfidence, criticConfidence, screenDecision, criticDecision } = {}) {
  const qs = (screenConfidence + criticConfidence) / 2;
  const disagreement = screenDecision !== criticDecision;
  const irrelevant = screenDecision === 'irrelevant' || criticDecision === 'irrelevant';
  const review = irrelevant ? false : (qs < SCREEN_THRESHOLD || disagreement);
  return { meanConfidence: qs, disagreement, irrelevant, review, excluded: irrelevant };
}

// ---- 纯逻辑：九维可信度 ----
export const CREDIBILITY_WEIGHTS = Object.freeze([0.16, 0.14, 0.16, 0.08, 0.09, 0.14, 0.08, 0.07, 0.08]);
export const RISK_PENALTIES = Object.freeze({
  ambiguous_disease: 0.08,
  ambiguous_location: 0.06,
  ambiguous_date: 0.04,
  unlikely_extractability: 0.08,
  low_authority: 0.06,
  secondary_news: 0.04,
  low_readability: 0.06,
  screening_disagreement: 0.10,
});

export function credibilityScore(components, riskFlags = []) {
  if (!Array.isArray(components) || components.length !== 9) {
    throw new Error('credibilityScore requires exactly 9 component scores');
  }
  for (const x of components) {
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) {
      throw new Error('component scores must be finite numbers in [0,1]');
    }
  }
  let penalty = 0;
  for (const f of riskFlags) {
    if (Object.prototype.hasOwnProperty.call(RISK_PENALTIES, f)) penalty += RISK_PENALTIES[f];
  }
  penalty = Math.min(0.45, penalty);
  let raw = 0;
  for (let i = 0; i < 9; i++) raw += CREDIBILITY_WEIGHTS[i] * components[i];
  const score = Math.min(1, Math.max(0, raw - penalty));
  return { score, penalty, raw };
}

// ---- 纯逻辑：抽取产出率 ----
export const YIELD_WINDOW = 40;
export const YIELD_MIN = 0.05;

export function createYieldTracker(windowSize = YIELD_WINDOW) {
  const window = [];
  return {
    record(validRecords, modelCalls) {
      if (!Number.isInteger(validRecords) || validRecords < 0) throw new Error('validRecords must be a non-negative integer');
      if (!Number.isInteger(modelCalls) || modelCalls < 0) throw new Error('modelCalls must be a non-negative integer');
      window.push({ v: validRecords, n: modelCalls });
      while (window.reduce((s, e) => s + e.n, 0) > windowSize) window.shift();
    },
    calls() { return window.reduce((s, e) => s + e.n, 0); },
    yield() {
      const n = window.reduce((s, e) => s + e.n, 0);
      if (n === 0) return null;
      return window.reduce((s, e) => s + e.v, 0) / n;
    },
    shouldSkip({ strongSignal = false, belowMinAllocation = false } = {}) {
      const n = window.reduce((s, e) => s + e.n, 0);
      if (n < windowSize) return false;
      const y = window.reduce((s, e) => s + e.v, 0) / n;
      if (y >= YIELD_MIN) return false;
      return !(strongSignal || belowMinAllocation);
    },
  };
}

// ---- 纯逻辑：质量门 ----
export function qualifyRecord(record, { requiredFields = ['disease', 'sourceUrl', 'evidenceQuote'], hasPatientId = false } = {}) {
  const unmet = [];
  for (const f of requiredFields) {
    const v = record[f];
    if (v === undefined || v === null || v === '') unmet.push(`missing:${f}`);
  }
  if (record.fields) {
    for (const [k, fv] of Object.entries(record.fields)) {
      if (fv && fv.value !== undefined && fv.value !== null && !fv.quote) unmet.push(`unsupported:${k}`);
    }
  }
  if (record.numericObservation && !record.period && !record.date) unmet.push('missing:period-or-date');
  if (record.geography === undefined || record.geography === null || record.geography === '') unmet.push('missing:geography');
  const qualified = unmet.length === 0;
  let kind = 'context';
  if (qualified) kind = hasPatientId ? 'individual-case' : (record.numericObservation ? 'aggregate' : 'context');
  return { qualified, unmet, kind };
}

// ---- 纯逻辑：恢复控制器 ----
export const MAX_ACTIONS_PER_PASS = 8;
export const MAX_ATTEMPTS_PER_ACTION = 2;

export function planRecovery({ gaps = [], budgetRemaining = 0, actionHistory = [], providerAvailable = true } = {}) {
  if (!providerAvailable) {
    return { actions: [], stopReason: 'provider-restricted' };
  }
  const attempts = new Map();
  for (const h of actionHistory) attempts.set(h.action, (attempts.get(h.action) || 0) + 1);
  const eligible = [];
  for (const g of gaps) {
    const key = g.action;
    if (!key) continue;
    if ((attempts.get(key) || 0) >= MAX_ATTEMPTS_PER_ACTION) continue;
    eligible.push(g);
  }
  if (eligible.length === 0) {
    return { actions: [], stopReason: gaps.length === 0 ? 'requirements-met' : 'no-action' };
  }
  if (budgetRemaining <= 0) {
    return { actions: [], stopReason: 'budget-exhausted' };
  }
  const actions = eligible.slice(0, Math.min(MAX_ACTIONS_PER_PASS, budgetRemaining));
  return { actions, stopReason: null };
}

// ---- 事件投影 ----
function digestOf(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex').slice(0, 16);
}

function createService() {
  const state = {
    sessions: new Map(),
    events: 0,
    lastEvent: null,
  };
  function sessionState(sessionId) {
    if (!state.sessions.has(sessionId)) {
      state.sessions.set(sessionId, {
        sessionId,
        screens: [],
        credibility: [],
        yieldTracker: createYieldTracker(),
        quality: [],
        recovery: [],
        eventCount: 0,
      });
    }
    return state.sessions.get(sessionId);
  }
  const service = {
    recordScreen(sessionId, input) {
      const r = screenSource(input);
      sessionState(sessionId).screens.push({ ...r, digest: digestOf(input) });
      return r;
    },
    recordCredibility(sessionId, components, riskFlags) {
      const r = credibilityScore(components, riskFlags);
      sessionState(sessionId).credibility.push({ ...r, digest: digestOf({ components, riskFlags }) });
      return r;
    },
    recordExtraction(sessionId, validRecords, modelCalls) {
      const s = sessionState(sessionId);
      s.yieldTracker.record(validRecords, modelCalls);
      return { yield: s.yieldTracker.yield(), calls: s.yieldTracker.calls() };
    },
    shouldSkipSpan(sessionId, opts) {
      return sessionState(sessionId).yieldTracker.shouldSkip(opts);
    },
    recordQuality(sessionId, record, opts) {
      const r = qualifyRecord(record, opts);
      sessionState(sessionId).quality.push({ ...r, digest: digestOf(record) });
      return r;
    },
    planRecovery(sessionId, input) {
      const r = planRecovery(input);
      sessionState(sessionId).recovery.push({ ...r, digest: digestOf(input) });
      return r;
    },
    summary(sessionId) {
      const s = state.sessions.get(sessionId);
      if (!s) return null;
      return {
        sessionId,
        eventCount: s.eventCount,
        screens: s.screens.length,
        reviewFlagged: s.screens.filter((x) => x.review).length,
        credibility: s.credibility.length,
        meanCredibility: s.credibility.length
          ? s.credibility.reduce((a, b) => a + b.score, 0) / s.credibility.length
          : null,
        extractionCalls: s.yieldTracker.calls(),
        extractionYield: s.yieldTracker.yield(),
        quality: s.quality.length,
        qualified: s.quality.filter((x) => x.qualified).length,
        recoveryPasses: s.recovery.length,
        lastStopReason: s.recovery.length ? s.recovery[s.recovery.length - 1].stopReason : null,
      };
    },
    globalStats() {
      return { events: state.events, sessions: state.sessions.size, lastEvent: state.lastEvent };
    },
  };
  // Mutates the closure-owned state, so every observer of the same instance sees it.
  function observe(sessionId, type) {
    const sid = typeof sessionId === 'string' && sessionId ? sessionId : 'unknown';
    state.events += 1;
    state.lastEvent = { type, sessionId: sid };
    sessionState(sid).eventCount += 1;
  }
  return { service, observe };
}

export function apply(ctx, config = {}) {
  void config;
  const { service, observe } = createService();
  ctx.provide(`${PREFIX}Service`, service);
  // global: true keeps the projection authoritative across session scopes.
  ctx.on('session/event', (session, event) => {
    observe(session && session.id, event && event.type);
  }, { global: true });
  return { service };
}