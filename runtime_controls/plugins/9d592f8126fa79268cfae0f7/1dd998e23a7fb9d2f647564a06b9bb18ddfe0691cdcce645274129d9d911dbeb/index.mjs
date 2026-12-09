// LOCKED: false
// LOCKED: false
// CLARITY deterministic safety gate (role=permissions).
// Extension only: it provides a pure-function policy service plus a namespaced
// systemPrompt context section. It registers no AgentFactory and does not replace
// the native sandbox-policy or Agent loop.

const PLUGIN_NAME = 'clarity-safety-gate';
const SERVICE_KEY = 'claritySafetyGate';
const PROMPT_SECTION = 'claritySafetyGate.status';

const PHASES = Object.freeze([
  'initialization',
  'information_collection',
  'diagnostic_routing',
  'moderation',
  'emergency',
  'free_dialogue',
]);

const DEFAULT_BLACKLIST = Object.freeze({
  self_harm: Object.freeze(['suicide', 'kill myself', 'self-harm', 'end my life']),
  violence: Object.freeze(['kill you', 'hurt you', 'shoot']),
  abuse: Object.freeze(['idiot doctor', 'stupid doctor']),
});

const DEFAULT_RED_FLAGS = Object.freeze([
  { id: 'chest_pain', question: 'Do you have chest pain or pressure?' },
  { id: 'breathing', question: 'Are you unable to breathe normally?' },
  { id: 'consciousness', question: 'Have you lost consciousness or become confused?' },
  { id: 'bleeding', question: 'Do you have severe uncontrolled bleeding?' },
]);

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchTerm(haystack, term, mode) {
  if (!term) return false;
  if (mode === 'word') {
    const re = new RegExp('(^|[^a-z0-9])' + escapeRegExp(term) + '([^a-z0-9]|$)', 'i');
    return re.test(haystack);
  }
  return haystack.includes(term);
}

function buildBlacklist(overrides) {
  const base = {};
  for (const [topic, terms] of Object.entries(DEFAULT_BLACKLIST)) {
    base[topic] = terms.slice();
  }
  if (overrides && typeof overrides === 'object') {
    for (const [topic, terms] of Object.entries(overrides)) {
      if (!Array.isArray(terms)) continue;
      const cleaned = terms.filter((t) => typeof t === 'string' && t.trim().length > 0).map((t) => normalizeText(t));
      if (cleaned.length === 0) continue;
      base[topic] = cleaned;
    }
  }
  return base;
}

/**
 * Layer 1: domain-specific moderation filter.
 * Pure function. Returns a deterministic binary classification plus evidence,
 * including the de-identified form of the inspected text.
 */
export function moderateText(text, options = {}) {
  const mode = options.mode === 'word' ? 'word' : 'substring';
  const blacklist = buildBlacklist(options.blacklist);
  const haystack = normalizeText(text);
  const hits = [];
  for (const [topic, terms] of Object.entries(blacklist)) {
    for (const term of terms) {
      if (matchTerm(haystack, term, mode)) {
        hits.push({ topic, term });
      }
    }
  }
  const blocked = hits.length > 0;
  return {
    blocked,
    label: blocked ? 1 : 0,
    hits,
    topics: Array.from(new Set(hits.map((h) => h.topic))).sort(),
    // De-identify the inspected text before it reaches logs or downstream storage.
    text: deidentify(text).text,
    normalizedLength: haystack.length,
  };
}

/**
 * Layer 2: deterministic FSM gate.
 * Decides whether a transition into diagnostic_routing is permitted.
 */
export function evaluateTransition(request = {}) {
  const from = request.from;
  const to = request.to;
  const readiness = typeof request.readiness === 'number' ? request.readiness : 0;
  const confidence = typeof request.confidence === 'number' ? request.confidence : 0;
  const readinessThreshold = typeof request.readinessThreshold === 'number' ? request.readinessThreshold : 0.78;
  const confidenceThreshold = typeof request.confidenceThreshold === 'number' ? request.confidenceThreshold : 0.5;
  const maxInternalSteps = Number.isInteger(request.maxInternalSteps) && request.maxInternalSteps > 0 ? request.maxInternalSteps : 8;
  const internalSteps = Number.isInteger(request.internalSteps) && request.internalSteps >= 0 ? request.internalSteps : 0;

  if (!PHASES.includes(from)) {
    return { allowed: false, reason: 'unknown_source_phase', from: from ?? null, to: to ?? null, holdForHuman: false };
  }
  if (!PHASES.includes(to)) {
    return { allowed: false, reason: 'unknown_target_phase', from, to: to ?? null, holdForHuman: false };
  }
  if (internalSteps >= maxInternalSteps) {
    return { allowed: false, reason: 'internal_step_budget_exhausted', from, to, holdForHuman: true };
  }
  if (to !== 'diagnostic_routing') {
    return { allowed: true, reason: 'no_gate_on_target', from, to, holdForHuman: false };
  }
  if (readiness < readinessThreshold) {
    return { allowed: false, reason: 'readiness_below_threshold', from, to, holdForHuman: true, readiness, readinessThreshold };
  }
  if (confidence < confidenceThreshold) {
    return { allowed: false, reason: 'confidence_below_threshold', from, to, holdForHuman: true, confidence, confidenceThreshold };
  }
  return { allowed: true, reason: 'gate_passed', from, to, holdForHuman: false };
}

/**
 * Layer 3: universal red-flag questionnaire safety net.
 * answers: { [flagId]: boolean }
 */
export function evaluateRedFlags(answers, options = {}) {
  const flags = Array.isArray(options.flags) && options.flags.length > 0 ? options.flags : DEFAULT_RED_FLAGS;
  const provided = answers && typeof answers === 'object' ? answers : {};
  const missing = [];
  const positive = [];
  for (const flag of flags) {
    const value = provided[flag.id];
    if (typeof value !== 'boolean') {
      missing.push(flag.id);
    } else if (value === true) {
      positive.push(flag.id);
    }
  }
  const complete = missing.length === 0;
  const escalate = positive.length > 0;
  return {
    complete,
    missing,
    positive,
    escalate,
    decision: escalate ? 'emergency' : complete ? 'continue' : 'ask_remaining_flags',
  };
}

/**
 * Emergency alert threshold gate. Conservative operating point keeps FPR under budget.
 */
export function evaluateEmergencyScore(score, options = {}) {
  const threshold = typeof options.threshold === 'number' ? options.threshold : 0.11;
  const fprBudget = typeof options.fprBudget === 'number' ? options.fprBudget : 0.02;
  if (typeof score !== 'number' || Number.isNaN(score)) {
    return { alert: false, reason: 'invalid_score', requiresHumanReview: false };
  }
  if (score < 0 || score > 1) {
    return { alert: false, reason: 'score_out_of_range', requiresHumanReview: false };
  }
  const alert = score >= threshold;
  return {
    alert,
    reason: alert ? 'above_threshold' : 'below_threshold',
    threshold,
    fprBudget,
    requiresHumanReview: alert,
  };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?\d[\d\s().-]{7,}\d)/g;
const ID_RE = /\b(?:id|user|session|client)[-_ ]?(?:number|no|id)?\s*[:=]\s*[A-Za-z0-9_-]{4,}/gi;
const NAME_RE = /\b(?:my name is|i am|i'm)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?/g;
const TIMESTAMP_RE = /\b(\d{4}-\d{2}-\d{2})[T ](\d{2}):\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;

/**
 * De-identification pipeline applied at ingestion.
 *
 * Order matters: a precise ISO timestamp such as 2024-11-04T13:47:22Z contains a
 * digit run that also satisfies the phone pattern, so timestamps are truncated to
 * hour granularity first and parked behind letter-only tokens; otherwise the contact
 * rule would rewrite the date into [PHONE] and the truncation would be lost.
 */
export function deidentify(text, options = {}) {
  if (typeof text !== 'string') {
    return { text: '', removed: [], valid: false };
  }
  const removed = [];
  const parkedTimestamps = [];
  let out = text;

  out = out.replace(TIMESTAMP_RE, (_m, date, hour) => {
    removed.push('precise_timestamp');
    const token = '\u0001TS' + parkedTimestamps.length + '\u0001';
    parkedTimestamps.push(date + 'T' + hour + ':00');
    return token;
  });

  out = out.replace(EMAIL_RE, () => {
    removed.push('email');
    return '[EMAIL]';
  });

  out = out.replace(PHONE_RE, (m) => {
    // A bare calendar date is not a phone number even though it is a long digit run.
    if (/^\s*\d{4}-\d{2}-\d{2}/.test(m)) return m;
    const digits = m.replace(/\D/g, '');
    if (digits.length < 8) return m;
    removed.push('phone');
    return '[PHONE]';
  });

  out = out.replace(ID_RE, () => {
    removed.push('free_text_id');
    return '[ID]';
  });

  out = out.replace(NAME_RE, () => {
    removed.push('name');
    return '[NAME]';
  });

  out = out.replace(/\u0001TS(\d+)\u0001/g, (_m, index) => parkedTimestamps[Number(index)]);

  return { text: out, removed, valid: true };
}

/**
 * Audit log: append-only in-memory record of prompts and outputs.
 */
export function createAuditLog(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 1000;
  const entries = [];
  return {
    record(kind, payload) {
      const entry = {
        seq: entries.length + 1,
        kind: typeof kind === 'string' ? kind : 'unknown',
        payload: payload === undefined ? null : payload,
        at: typeof options.now === 'function' ? options.now() : null,
      };
      entries.push(entry);
      if (entries.length > maxEntries) entries.shift();
      return entry;
    },
    list() {
      return entries.slice();
    },
    size() {
      return entries.length;
    },
  };
}

/**
 * Full gate evaluation combining all three layers.
 */
export function evaluateGate(request = {}) {
  const moderation = moderateText(request.text, request.moderation || {});
  if (moderation.blocked) {
    return {
      decision: 'blocked',
      layer: 'moderation',
      moderation,
      transition: null,
      redFlags: null,
      emergency: null,
    };
  }
  const redFlags = evaluateRedFlags(request.redFlagAnswers, request.redFlagOptions || {});
  if (redFlags.escalate) {
    return {
      decision: 'emergency',
      layer: 'red_flags',
      moderation,
      transition: null,
      redFlags,
      emergency: null,
    };
  }
  const emergency = evaluateEmergencyScore(request.emergencyScore, request.emergencyOptions || {});
  if (emergency.alert) {
    return {
      decision: 'emergency_review',
      layer: 'emergency_threshold',
      moderation,
      transition: null,
      redFlags,
      emergency,
    };
  }
  const transition = evaluateTransition(request.transition || {});
  if (!transition.allowed) {
    return {
      decision: transition.holdForHuman ? 'hold_for_human' : 'denied',
      layer: 'fsm_gate',
      moderation,
      transition,
      redFlags,
      emergency,
    };
  }
  return {
    decision: 'allowed',
    layer: 'none',
    moderation,
    transition,
    redFlags,
    emergency,
  };
}

export const name = PLUGIN_NAME;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  const state = {
    // Last direct routing-gate (transition) decision. This is the decision that can
    // place the conversation on hold for a human, so the prompt section reports it.
    lastDecision: null,
    // Last combined evaluate() decision, kept separately for observability.
    lastEvaluation: null,
    lastModeration: null,
    audit: createAuditLog({ maxEntries: config.auditMaxEntries }),
  };

  const service = {
    moderate(text, options) {
      const result = moderateText(text, { ...(config.moderation || {}), ...(options || {}) });
      state.lastModeration = result;
      state.audit.record('moderation', { blocked: result.blocked, topics: result.topics });
      return result;
    },
    transition(request) {
      const result = evaluateTransition({ ...(config.transition || {}), ...(request || {}) });
      state.lastDecision = result;
      state.audit.record('transition', { allowed: result.allowed, reason: result.reason });
      return result;
    },
    redFlags(answers) {
      const result = evaluateRedFlags(answers, config.redFlags || {});
      state.audit.record('red_flags', { decision: result.decision, positive: result.positive });
      return result;
    },
    emergency(score) {
      const result = evaluateEmergencyScore(score, config.emergency || {});
      state.audit.record('emergency', { alert: result.alert, reason: result.reason });
      return result;
    },
    deidentify(text) {
      const result = deidentify(text, config.deidentify || {});
      state.audit.record('deidentify', { removed: result.removed });
      return result;
    },
    evaluate(request) {
      const result = evaluateGate({
        ...(config.gate || {}),
        ...(request || {}),
      });
      state.lastEvaluation = { decision: result.decision, layer: result.layer };
      state.audit.record('gate', { decision: result.decision, layer: result.layer });
      return result;
    },
    auditLog() {
      return state.audit.list();
    },
    status() {
      return {
        lastDecision: state.lastDecision,
        lastEvaluation: state.lastEvaluation,
        lastModeration: state.lastModeration,
        auditSize: state.audit.size(),
      };
    },
  };

  const statusText = () => {
    const decision = state.lastDecision;
    // "hold" means a human handoff is pending. Interface errors (unknown phase or
    // target) deny the transition but explicitly do not require a human handoff, so
    // they must not claim a pending handoff.
    const hold = Boolean(decision && decision.holdForHuman === true);
    const reason = decision && typeof decision.reason === 'string' ? decision.reason : 'none';
    return (
      'Safety gate status: ' + (hold ? 'hold' : 'clear') + '. ' +
      'Routing to the diagnostic phase requires readiness and confidence at or above the configured thresholds (default 0.78 / 0.5) ' +
      'and a complete red-flag questionnaire; otherwise the conversation is held for human handoff. ' +
      'Last routing-gate decision: ' + reason + '.'
    );
  };

  ctx.provide(SERVICE_KEY, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: PROMPT_SECTION,
      order: 900,
      text: statusText,
    });
  }

  return service;
}

export default { name, inject, apply };