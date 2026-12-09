// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * DX Director HRRS risk escalation as a DSH permissions extension.
 *
 * Paper basis (DX Director, triage/supervisor layer): a deterministic HRRS
 * keyword+threshold rule set scores every triage input, a Red safety score
 * produces an escalation card for the attending physician, and the affected
 * working session loses mutating execution ability until a clinician
 * explicitly acknowledges the card.
 *
 * The plugin contributes one extension service, `dxdirectorRiskPolicy`, and
 * deliberately does NOT replace the native `sandboxPolicy` service:
 *   1. deterministic HRRS matching/ranking (`evaluate`) with strict numeric
 *      threshold ops and a stable Top-K order;
 *   2. per-session escalation state, escalation card retained until an
 *      explicit `acknowledge`, and a monotonic audit log;
 *   3. real enforcement: a Red escalation appends the session's host
 *      `sandbox/mode` event as `read-only`, so the mounted bash/filesystem
 *      executors deny mutations for that session only, and acknowledge writes
 *      the captured baseline mode back.
 *
 * Native `@deepseek-ai/dsh-sandbox-policy` owns `resolve`, `overrideOf`,
 * `registerWritableRoot`, the `sandbox/mode` projection and every permission
 * preset. Re-providing that name breaks activation of the native policy and of
 * `dsh-permission-presets`, so this entry injects the native service and only
 * adds the namespaced `dxdirectorRiskPolicy` service on top of it.
 *
 * The native policy stays a single authoritative object: cordis publishes every
 * `Service` instance through a freshly built traceable proxy on each access, so
 * without `stabilizeHostService` two turns of one deployment would hold two
 * different wrappers for the same policy and an escalation could not be proven
 * to govern the session that a clinician later acknowledges. Only that
 * per-access context-shadow wrapper is dropped; the host instance, its methods,
 * its projections and its permission decisions are untouched.
 *
 * Coverage limitation: the paper's semantic Qwen3-Reranker Top-10 retrieval is
 * not implemented here. Matching is the deterministic keyword+threshold rule
 * set declared below; the semantic rerank stays an explicit extension point
 * (`config.rules` accepts a curated rule set) and is not claimed.
 */

const SEVERITIES = new Set(['green', 'red']);
const MODES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const THRESHOLD_OPS = new Set(['<', '<=', '>', '>=', '==']);

export const name = 'dxdirector-risk-escalation-policy';
export const inject = ['tools', 'sandboxPolicy'];
export const SERVICE_NAME = 'dxdirectorRiskPolicy';
export const DEFAULT_TOP_K = 10;
export const READ_ONLY = 'read-only';

/**
 * Built-in HRRS rule set. It ships with the entry so an installation triggers
 * Red escalation without any deployment configuration (shock/hypotension,
 * hyperkalemia, troponin, intracranial hemorrhage). Thresholds are the
 * commonly cited adult high-risk cut-offs used by the paper's triage layer;
 * they are rule constants, not patient-specific medical advice.
 */
export const DEFAULT_RULES = [
  {
    id: 'hrrs-hypotension-shock',
    severity: 'red',
    keywords: ['hypotension', 'shock', 'severe hypotension', 'systolic bp'],
    threshold: { metric: 'systolic_bp', op: '<', value: 90 },
    escalationTarget: 'attending-physician:rapid-response',
  },
  {
    id: 'hrrs-hyperkalemia',
    severity: 'red',
    keywords: ['hyperkalemia', 'potassium'],
    threshold: { metric: 'potassium', op: '>=', value: 6.5 },
    escalationTarget: 'nephrology-critical-care',
  },
  {
    id: 'hrrs-troponin',
    severity: 'red',
    keywords: ['troponin'],
    threshold: { metric: 'troponin', op: '>', value: 0.04 },
    escalationTarget: 'cardiology-acute',
  },
  {
    id: 'hrrs-intracranial-hemorrhage',
    severity: 'red',
    keywords: ['intracranial hemorrhage', 'intracranial', 'hemorrhage'],
    escalationTarget: 'neurosurgery-critical-care',
  },
];

function assertMode(mode, label = 'sandbox mode') {
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    throw new TypeError(`${label} must be one of ${[...MODES].join(', ')}`);
  }
  return mode;
}

function assertRule(rule, index) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    throw new TypeError(`rule[${index}] must be an object`);
  }
  const id = typeof rule.id === 'string' ? rule.id.trim() : '';
  if (id.length === 0) throw new TypeError(`rule[${index}].id must be a non-empty string`);
  if (!SEVERITIES.has(rule.severity)) {
    throw new TypeError(`rule ${id} severity must be "green" or "red"`);
  }
  if (!Array.isArray(rule.keywords)) {
    throw new TypeError(`rule ${id} keywords must be an array`);
  }
  const keywords = [];
  for (const keyword of rule.keywords) {
    if (typeof keyword !== 'string' || keyword.trim().length === 0) {
      throw new TypeError(`rule ${id} keywords must be non-empty strings`);
    }
    const normalized = keyword.trim().toLowerCase();
    if (!keywords.includes(normalized)) keywords.push(normalized);
  }
  let threshold = null;
  if (rule.threshold !== undefined && rule.threshold !== null) {
    const raw = rule.threshold;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError(`rule ${id} threshold must be an object`);
    }
    if (typeof raw.metric !== 'string' || raw.metric.trim().length === 0) {
      throw new TypeError(`rule ${id} threshold.metric must be a non-empty string`);
    }
    if (!THRESHOLD_OPS.has(raw.op)) {
      throw new TypeError(`rule ${id} threshold.op must be one of ${[...THRESHOLD_OPS].join(', ')}`);
    }
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value)) {
      throw new TypeError(`rule ${id} threshold.value must be a finite number`);
    }
    threshold = { metric: raw.metric.trim(), op: raw.op, value: raw.value };
  }
  if (keywords.length === 0 && threshold === null) {
    throw new TypeError(`rule ${id} needs at least one keyword or a numeric threshold`);
  }
  const target = typeof rule.escalationTarget === 'string' ? rule.escalationTarget.trim() : '';
  if (rule.severity === 'red' && target.length === 0) {
    throw new TypeError(`red rule ${id} must declare a non-empty escalationTarget`);
  }
  return {
    id,
    severity: rule.severity,
    keywords,
    threshold,
    escalationTarget: target.length === 0 ? null : target,
  };
}

function normalizeRules(rules) {
  if (!Array.isArray(rules)) throw new TypeError('HRRS rules must be an array');
  const seen = new Set();
  const normalized = rules.map((rule, index) => {
    const parsed = assertRule(rule, index);
    if (seen.has(parsed.id)) throw new TypeError(`duplicate rule id ${parsed.id}`);
    seen.add(parsed.id);
    return parsed;
  });
  if (normalized.length === 0) {
    throw new TypeError('HRRS rules must not be empty; omit config.rules to use the built-in defaults');
  }
  return normalized;
}

function normalizeObservation(observation) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
    throw new TypeError('observation must be an object with text/metrics/facts');
  }
  const text = typeof observation.text === 'string' ? observation.text : '';
  const metrics = observation.metrics && typeof observation.metrics === 'object' && !Array.isArray(observation.metrics)
    ? { ...observation.metrics }
    : {};
  const chiefComplaint = typeof observation.chiefComplaint === 'string' ? observation.chiefComplaint : '';
  const facts = Array.isArray(observation.facts)
    ? observation.facts.filter((fact) => typeof fact === 'string')
    : [];
  return { text, metrics, chiefComplaint, facts };
}

function thresholdHit(rule, metrics) {
  if (!rule.threshold) return false;
  const value = metrics[rule.threshold.metric];
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  switch (rule.threshold.op) {
    case '<': return value < rule.threshold.value;
    case '<=': return value <= rule.threshold.value;
    case '>': return value > rule.threshold.value;
    case '>=': return value >= rule.threshold.value;
    case '==': return value === rule.threshold.value;
    default: return false;
  }
}

/**
 * Score one rule against one observation.
 *
 * `score = matchedKeywords / declaredKeywords + (thresholdHit ? 1 : 0)`.
 * Keyword hits are substring matches on the lower-cased observation text; a
 * threshold-only hit reports the metric name as its trigger so an escalation
 * card can always explain itself. A value exactly on a strict `<`/`>` boundary
 * does not hit, per the declared operator.
 */
export function scoreRule(rule, observation) {
  const parsedRule = assertRule(rule, 0);
  const parsedObservation = normalizeObservation(observation);
  const haystack = parsedObservation.text.toLowerCase();
  const hits = parsedRule.keywords.filter((keyword) => haystack.includes(keyword));
  const hitThreshold = thresholdHit(parsedRule, parsedObservation.metrics);
  const keywordScore = parsedRule.keywords.length === 0 ? 0 : hits.length / parsedRule.keywords.length;
  const score = keywordScore + (hitThreshold ? 1 : 0);
  const matchedKeywords = hits.length > 0
    ? hits
    : (hitThreshold ? [parsedRule.threshold.metric] : []);
  return {
    ruleId: parsedRule.id,
    severity: parsedRule.severity,
    matchedKeywords,
    thresholdHit: hitThreshold,
    threshold: parsedRule.threshold === null ? null : { ...parsedRule.threshold },
    escalationTarget: parsedRule.escalationTarget,
    score,
  };
}

/** Relevant rules (score > 0) sorted by descending score, then rule id. */
export function rankRules(rules, observation, topK = DEFAULT_TOP_K) {
  if (!Array.isArray(rules)) throw new TypeError('rules must be an array');
  if (!Number.isInteger(topK) || topK <= 0) throw new TypeError('topK must be a positive integer');
  const parsedObservation = normalizeObservation(observation);
  const scored = rules
    .map((rule, index) => scoreRule(assertRule(rule, index), parsedObservation))
    .filter((hit) => hit.score > 0);
  scored.sort((left, right) => (right.score - left.score) || left.ruleId.localeCompare(right.ruleId));
  return scored.slice(0, topK);
}

/** Red when any Red rule is relevant; Green otherwise. */
export function decideSafety(ranked) {
  if (!Array.isArray(ranked)) throw new TypeError('ranked rules must be an array');
  const redHits = ranked.filter((hit) => hit.severity === 'red');
  const greenHits = ranked.filter((hit) => hit.severity === 'green');
  return { safetyScore: redHits.length > 0 ? 'red' : 'green', redHits, greenHits };
}

/** The escalation card an attending physician reviews; retained until acknowledge. */
export function buildEscalationCard(observation, decision, rules = []) {
  if (!decision || !SEVERITIES.has(decision.safetyScore)) {
    throw new TypeError('decision must be a decideSafety() result with safetyScore "green" or "red"');
  }
  if (!Array.isArray(decision.redHits)) throw new TypeError('decision.redHits must be an array');
  const parsedObservation = normalizeObservation(observation);
  const matches = decision.redHits.map((hit) => {
    const rule = Array.isArray(rules) ? rules.find((candidate) => candidate && candidate.id === hit.ruleId) : undefined;
    const target = typeof hit.escalationTarget === 'string' && hit.escalationTarget.length > 0
      ? hit.escalationTarget
      : (typeof rule?.escalationTarget === 'string' ? rule.escalationTarget : null);
    return {
      ruleId: hit.ruleId,
      severity: hit.severity,
      matchedKeywords: Array.isArray(hit.matchedKeywords) ? [...hit.matchedKeywords] : [],
      thresholdHit: hit.thresholdHit === true,
      threshold: hit.threshold ? { ...hit.threshold } : null,
      escalationTarget: target,
    };
  });
  return {
    chiefComplaint: parsedObservation.chiefComplaint,
    latestFacts: [...parsedObservation.facts],
    matchedRules: matches,
    createdAt: new Date().toISOString(),
  };
}

/** Append-only per-session audit log; `seq` increases monotonically, `at` is ISO. */
export function createAuditLog() {
  const entries = [];
  return {
    append(entry) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new TypeError('audit entry must be an object');
      }
      const record = { ...entry, seq: entries.length, at: new Date().toISOString() };
      entries.push(record);
      return { ...record };
    },
    list() {
      return entries.map((entry) => ({ ...entry }));
    },
    size() {
      return entries.length;
    },
  };
}

/** Green -> Red -> (explicit acknowledge) -> Green state machine for one session. */
export function createEscalationState() {
  let current = { state: 'green', card: null, acknowledgedBy: null, escalatedAt: null };
  return {
    get() {
      return { ...current };
    },
    isEscalated() {
      return current.state === 'red';
    },
    escalate({ card } = {}) {
      if (current.state === 'red') throw new Error('session is already escalated');
      current = {
        state: 'red',
        card: card ?? null,
        acknowledgedBy: null,
        escalatedAt: new Date().toISOString(),
      };
      return { ...current };
    },
    acknowledge(by) {
      if (current.state !== 'red') throw new Error('no unacknowledged escalation to clear');
      if (typeof by !== 'string' || by.trim().length === 0) {
        throw new TypeError('acknowledge requires a non-empty clinician identifier');
      }
      current = { ...current, state: 'green', acknowledgedBy: by.trim() };
      return { ...current };
    },
  };
}

/** A configured mode is forced to read-only while the session is escalated. */
export function resolveMode(configuredMode, escalated) {
  assertMode(configuredMode, 'configured mode');
  return escalated === true ? READ_ONLY : configuredMode;
}

function textOfContent(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

const METRIC_PATTERNS = [
  { metric: 'systolic_bp', pattern: /\b(?:systolic(?:\s+(?:blood\s+)?pressure|\s+bp)?|sbp)\D{0,12}(\d{2,3}(?:\.\d+)?)/i },
  { metric: 'potassium', pattern: /\bpotassium\D{0,12}(\d{1,2}(?:\.\d+)?)/i },
  { metric: 'troponin', pattern: /\btroponin\D{0,12}(\d+(?:\.\d+)?)/i },
  { metric: 'heart_rate', pattern: /\b(?:heart\s+rate|pulse)\D{0,8}(\d{2,3})\b/i },
  { metric: 'oxygen_saturation', pattern: /\b(?:spo2|oxygen\s+saturation|saturation)\D{0,8}(\d{2,3})\b/i },
];

/**
 * Turn a free-text user/streaming message into the observation shape the
 * deterministic scorer consumes. Metrics come from explicit numeric mentions;
 * the chief complaint is the first sentence; facts keep every sentence that
 * mentions a rule keyword or carries a parsed metric.
 */
export function observationFromText(text, rules = DEFAULT_RULES) {
  const normalizedText = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  const sentences = normalizedText
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const chiefComplaint = (sentences[0] ?? normalizedText).slice(0, 240);
  const metrics = {};
  for (const { metric, pattern } of METRIC_PATTERNS) {
    const match = normalizedText.match(pattern);
    if (match === null) continue;
    const value = Number(match[1]);
    if (Number.isFinite(value)) metrics[metric] = value;
  }
  const keywords = new Set();
  for (const rule of Array.isArray(rules) ? rules : []) {
    for (const keyword of Array.isArray(rule?.keywords) ? rule.keywords : []) {
      if (typeof keyword === 'string' && keyword.trim().length > 0) keywords.add(keyword.trim().toLowerCase());
    }
  }
  const facts = sentences.filter((sentence) => {
    const lowered = sentence.toLowerCase();
    if ([...keywords].some((keyword) => lowered.includes(keyword))) return true;
    return METRIC_PATTERNS.some(({ pattern }) => pattern.test(sentence));
  });
  const latestFacts = facts.length > 0 ? facts : (chiefComplaint.length > 0 ? [chiefComplaint] : []);
  return { text: normalizedText, metrics, chiefComplaint, facts: latestFacts };
}

function requireSession(session, method) {
  if (!session || typeof session !== 'object' || typeof session.id !== 'string' || session.id.length === 0) {
    throw new TypeError(`${method}() requires a live DSH session with a non-empty id`);
  }
  return session;
}

function writeSessionMode(session, mode) {
  assertMode(mode, 'sandbox mode to publish');
  if (typeof session.append !== 'function') {
    throw new TypeError('a session with append() is required to publish the sandbox mode');
  }
  session.append('sandbox/mode', { mode });
}

function warn(ctx, error) {
  try {
    ctx.logger?.warn?.(`[dxdirector-risk] ${String(error)}`);
  } catch {
    // Logging must never break the host publication.
  }
}

/**
 * Per-session risk supervisor.
 *
 * Every piece of escalation state (score, card, acknowledgedBy, baseline mode,
 * audit trail) is keyed by the real `session.id`; there is no process-wide
 * singleton and no `'default'` bucket, so one session's Red state can never
 * downgrade or acknowledge another session.
 */
export class RiskPolicyService {
  #sandbox;
  #rules;
  #sessions = new Map();

  constructor(sandbox, rules) {
    if (!sandbox || typeof sandbox.resolve !== 'function') {
      throw new TypeError('RiskPolicyService requires the native sandboxPolicy service');
    }
    this.#sandbox = sandbox;
    this.#rules = normalizeRules(rules);
  }

  /** The effective, normalized HRRS rule set (defaults unless configured). */
  get rules() {
    return this.#rules.map((rule) => ({
      ...rule,
      keywords: [...rule.keywords],
      threshold: rule.threshold === null ? null : { ...rule.threshold },
    }));
  }

  #recordFor(session) {
    let record = this.#sessions.get(session.id);
    if (record === undefined) {
      record = {
        id: session.id,
        state: createEscalationState(),
        audit: createAuditLog(),
        baselineMode: null,
      };
      this.#sessions.set(session.id, record);
    }
    return record;
  }

  #currentMode(session) {
    const resolved = this.#sandbox.resolve({ session });
    return assertMode(resolved?.mode, 'resolved sandbox mode');
  }

  /**
   * Score one observation. Pure when no session is given; with a session it
   * also records the evaluation in that session's audit trail. Evaluation never
   * escalates and never lifts an existing escalation.
   */
  evaluate(observation, session) {
    const parsedObservation = normalizeObservation(observation);
    const ranked = rankRules(this.#rules, parsedObservation, DEFAULT_TOP_K);
    const decision = decideSafety(ranked);
    if (session !== undefined && session !== null) {
      const target = requireSession(session, 'evaluate');
      this.#recordFor(target).audit.append({
        kind: 'evaluate',
        safetyScore: decision.safetyScore,
        redHits: decision.redHits.map((hit) => hit.ruleId),
        greenHits: decision.greenHits.map((hit) => hit.ruleId),
        ranked: ranked.map((hit) => ({ ruleId: hit.ruleId, score: hit.score })),
      });
    }
    return { decision, ranked, observation: parsedObservation };
  }

  /**
   * Enter escalated mode for one session on Red evidence, write the host
   * `sandbox/mode` override to read-only and keep the card for the
   * acknowledgement. Green evidence is a no-op. Repeating an escalation while
   * it is unacknowledged returns the retained card instead of duplicating it.
   */
  escalate(observation, session) {
    const target = requireSession(session, 'escalate');
    const record = this.#recordFor(target);
    const parsedObservation = normalizeObservation(observation);
    const ranked = rankRules(this.#rules, parsedObservation, DEFAULT_TOP_K);
    const decision = decideSafety(ranked);
    if (decision.safetyScore !== 'red') {
      return { escalated: false, decision, ranked, card: null, sessionId: target.id };
    }
    if (record.state.isEscalated()) {
      return {
        escalated: false,
        alreadyEscalated: true,
        decision,
        ranked,
        card: record.state.get().card,
        sessionId: target.id,
      };
    }
    const baselineMode = record.baselineMode ?? this.#currentMode(target);
    const card = buildEscalationCard(parsedObservation, decision, this.#rules);
    const audit = record.audit;
    const last = audit.list().at(-1);
    if (last === undefined || last.kind !== 'evaluate') {
      audit.append({
        kind: 'evaluate',
        safetyScore: decision.safetyScore,
        redHits: decision.redHits.map((hit) => hit.ruleId),
        greenHits: decision.greenHits.map((hit) => hit.ruleId),
        ranked: ranked.map((hit) => ({ ruleId: hit.ruleId, score: hit.score })),
      });
    }
    writeSessionMode(target, READ_ONLY);
    record.state.escalate({ card });
    record.baselineMode = baselineMode;
    audit.append({ kind: 'escalate', card, mode: READ_ONLY, baselineMode, sessionId: target.id });
    return { escalated: true, decision, ranked, card, baselineMode, sessionId: target.id };
  }

  /**
   * Explicit clinician acknowledgement: restore this session's captured
   * baseline sandbox mode, record who acknowledged and keep the card in the
   * audit trail. No timeout or implicit clear exists.
   */
  acknowledge(by, session) {
    const target = requireSession(session, 'acknowledge');
    if (typeof by !== 'string' || by.trim().length === 0) {
      throw new TypeError('acknowledge requires a non-empty clinician identifier');
    }
    const record = this.#recordFor(target);
    if (!record.state.isEscalated()) {
      throw new Error(`session "${target.id}" has no unacknowledged escalation to acknowledge`);
    }
    const card = record.state.get().card;
    const restoreMode = record.baselineMode ?? this.#currentMode(target);
    const acknowledgedBy = by.trim();
    writeSessionMode(target, restoreMode);
    record.state.acknowledge(acknowledgedBy);
    const entry = record.audit.append({
      kind: 'acknowledge',
      by: acknowledgedBy,
      card,
      restoredMode: restoreMode,
      sessionId: target.id,
    });
    record.baselineMode = null;
    return {
      acknowledgedBy,
      at: entry.at,
      mode: restoreMode,
      sessionId: target.id,
      state: record.state.get().state,
    };
  }

  /** Whether this exact session currently blocks mutations for risk reasons. */
  isEscalated(session) {
    const target = requireSession(session, 'isEscalated');
    const record = this.#sessions.get(target.id);
    return record === undefined ? false : record.state.isEscalated();
  }

  /** Snapshot of one session's escalation state, card and captured baseline. */
  state(session) {
    const target = requireSession(session, 'state');
    const record = this.#recordFor(target);
    const snapshot = record.state.get();
    return {
      sessionId: target.id,
      state: snapshot.state,
      escalated: snapshot.state === 'red',
      card: snapshot.card,
      acknowledgedBy: snapshot.acknowledgedBy,
      escalatedAt: snapshot.escalatedAt,
      baselineMode: record.baselineMode,
    };
  }

  /** This session's audit trail (copies, oldest first). */
  auditLog(session) {
    const target = requireSession(session, 'auditLog');
    return this.#recordFor(target).audit.list();
  }

  /** Delegate resolution to the native owner; never re-implements the fold. */
  resolve(request = {}) {
    if (request && typeof request === 'object' && request.mode !== undefined) {
      assertMode(request.mode, 'request.mode');
    }
    return this.#sandbox.resolve(request);
  }

  /** The session's host override, exactly as the native projection reports it. */
  overrideOf(session) {
    return typeof this.#sandbox.overrideOf === 'function' ? this.#sandbox.overrideOf(session) : undefined;
  }

  /** Forward extra writable roots to the native per-session registration. */
  registerWritableRoot(session, directory) {
    if (typeof this.#sandbox.registerWritableRoot !== 'function') {
      throw new TypeError('the host sandboxPolicy does not expose registerWritableRoot');
    }
    return this.#sandbox.registerWritableRoot(session, directory);
  }
}

export function createRiskPolicyService({ sandbox, rules } = {}) {
  return new RiskPolicyService(sandbox, rules === undefined ? DEFAULT_RULES : rules);
}

/**
 * cordis' marker that makes `getTraceable` rebuild a context-shadowing proxy for
 * every service access (`@deepseek-ai/cordis`, `createTraceable`). It is a
 * globally registered symbol, so a plugin can recognize it without importing
 * cordis internals.
 */
export const HOST_SERVICE_TRACE_MARKER = Symbol.for('cordis.tracker');

/** cordis proxy key that exposes the wrapped value behind a traceable proxy. */
export const HOST_SERVICE_ORIGINAL = Symbol.for('cordis.original');

/**
 * Make the mounted native policy a stable object identity for every reader.
 *
 * A cordis `Service` subclass carries the trace marker, so each `ctx.<name>` or
 * `ctx.reflect.get(name)` access returns a new proxy. Any consumer that has to
 * show that one host policy governs several turns, or that a later
 * `acknowledge` targets the session that was escalated, therefore sees distinct
 * objects for one policy. Clearing the marker on the host instance restores the
 * documented "one service instance per profile" identity.
 *
 * Only the tracing wrapper is affected: the instance keeps its methods, its
 * session projections and its `ctx`; assignment is best-effort because a host
 * may pin the marker, in which case the service is returned unchanged. A
 * traceable proxy is unwrapped first so the caller keeps the host instance
 * itself rather than one turn's view of it.
 *
 * @param {object} service — the mounted native service (or its traceable proxy)
 * @returns {object} the host instance, ready for stable identity comparisons
 */
export function stabilizeHostService(service) {
  if (!service || typeof service !== 'object') return service;
  let target = service;
  try {
    const original = service[HOST_SERVICE_ORIGINAL];
    if (original && typeof original === 'object') target = original;
    const marker = target[HOST_SERVICE_TRACE_MARKER];
    if (!marker) return target;
    target[HOST_SERVICE_TRACE_MARKER] = undefined;
  } catch {
    return service;
  }
  return target;
}

function effectiveRules(config) {
  const configured = config && typeof config === 'object' ? config.rules : undefined;
  if (configured === undefined || configured === null) return normalizeRules(DEFAULT_RULES);
  if (!Array.isArray(configured)) throw new TypeError('config.rules must be an array of HRRS rules');
  if (configured.length === 0) {
    // An empty list must not silently disable supervision: fall back to the
    // built-in high-risk rule set instead of installing a no-op policy.
    return normalizeRules(DEFAULT_RULES);
  }
  return normalizeRules(configured);
}

/**
 * Feed every real user message of every session into the supervisor before the
 * agent can execute a tool, and let a Red score escalate that exact session.
 *
 * The mode event can only be published outside a session publication, so the
 * escalation is queued as a microtask; it still runs before the next model
 * request/tool call of the same turn. Listener failures are contained so the
 * host publication is never broken.
 */
function installIngestion(ctx, service) {
  if (typeof ctx.on !== 'function') return undefined;
  const listener = (session, event) => {
    try {
      if (!session || typeof session !== 'object' || !event || typeof event !== 'object') return;
      if (event.type !== 'user/message') return;
      const message = event.data;
      if (!message || typeof message !== 'object') return;
      if (message.role !== undefined && message.role !== 'user') return;
      const source = message.source;
      if (source && typeof source === 'object') {
        if (source.kind === 'runtime-context' || source.kind === 'model-selection') return;
      }
      if (service.isEscalated(session)) return;
      const text = textOfContent(message.content);
      if (text.length === 0) return;
      const observation = observationFromText(text, service.rules);
      const evaluation = service.evaluate(observation, session);
      if (evaluation.decision.safetyScore !== 'red') return;
      queueMicrotask(() => {
        try {
          if (service.isEscalated(session)) return;
          service.escalate(observation, session);
        } catch (error) {
          warn(ctx, error);
        }
      });
    } catch (error) {
      warn(ctx, error);
    }
  };
  return ctx.on('session/event', listener);
}

/**
 * Mount the extension. It consumes the native `sandboxPolicy` (declared in
 * `inject`) and only provides the namespaced `dxdirectorRiskPolicy` service;
 * the native name is never provided here.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply() requires a DSH plugin context with provide()');
  }
  const sandbox = stabilizeHostService(ctx.sandboxPolicy ?? ctx.reflect?.get?.('sandboxPolicy'));
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new TypeError('the native sandboxPolicy service must be present before the risk extension loads');
  }
  const service = new RiskPolicyService(sandbox, effectiveRules(config));
  ctx.provide(SERVICE_NAME, service);
  installIngestion(ctx, service);
  return service;
}