// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'triage-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'triageEvalFeedback';
const PREFIX = 'triageEvalFeedback';
const ESI_MIN = 1;
const ESI_MAX = 5;
const DEFAULT_MIN_REASON_QUALITY = 0.5;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertEsiLabel(label, where) {
  if (!Number.isInteger(label) || label < ESI_MIN || label > ESI_MAX) {
    throw new TypeError(`${where}: ESI label must be an integer in [${ESI_MIN},${ESI_MAX}], got ${String(label)}`);
  }
}

function assertConfidence(c, where) {
  if (!isFiniteNumber(c) || c < 0 || c > 1) {
    throw new TypeError(`${where}: confidence must be a finite number in [0,1], got ${String(c)}`);
  }
}

function assertReasonQuality(q, where) {
  if (!isFiniteNumber(q) || q < 0 || q > 1) {
    throw new TypeError(`${where}: reasonQuality must be a finite number in [0,1], got ${String(q)}`);
  }
}

/**
 * Compute discordance metrics for ordinal ESI-style labels.
 * predictions and truths are arrays of integer labels in [1,5].
 * Returns rates in [0,1] plus counts. Empty input yields zero counts and null rates.
 */
export function computeDiscordance(predictions, truths) {
  if (!Array.isArray(predictions) || !Array.isArray(truths)) {
    throw new TypeError('computeDiscordance: predictions and truths must be arrays');
  }
  if (predictions.length !== truths.length) {
    throw new TypeError(`computeDiscordance: length mismatch ${predictions.length} vs ${truths.length}`);
  }
  const n = predictions.length;
  let misclassified = 0;
  let undertriage = 0;
  let overtriage = 0;
  let significantUndertriage = 0;
  let significantOvertriage = 0;
  for (let i = 0; i < n; i += 1) {
    const p = predictions[i];
    const t = truths[i];
    assertEsiLabel(p, `computeDiscordance predictions[${i}]`);
    assertEsiLabel(t, `computeDiscordance truths[${i}]`);
    if (p !== t) misclassified += 1;
    if (p > t) undertriage += 1;
    if (p < t) overtriage += 1;
    if ((t === 1 || t === 2) && (p === 3 || p === 4 || p === 5)) significantUndertriage += 1;
    if ((t === 2 || t === 3 || t === 4) && p === 1) significantOvertriage += 1;
  }
  const rate = (c) => (n === 0 ? null : c / n);
  return {
    total: n,
    misclassified,
    undertriageCount: undertriage,
    overtriageCount: overtriage,
    significantUndertriageCount: significantUndertriage,
    significantOvertriageCount: significantOvertriage,
    totalDiscordance: rate(misclassified),
    undertriageRate: rate(undertriage),
    overtriageRate: rate(overtriage),
    significantUndertriageRate: rate(significantUndertriage),
    significantOvertriageRate: rate(significantOvertriage),
  };
}

/**
 * Decide whether an agent should adopt a peer's label.
 * Adopt iff peer confidence strictly exceeds own confidence AND peer reasonQuality
 * meets the minimum threshold. Ties keep the current label (paper: Sj <= Si keeps Ci).
 */
export function decideUpdate({ ownLabel, ownConfidence, ownReasonQuality, peerLabel, peerConfidence, peerReasonQuality, minReasonQuality = DEFAULT_MIN_REASON_QUALITY }) {
  assertEsiLabel(ownLabel, 'decideUpdate ownLabel');
  assertEsiLabel(peerLabel, 'decideUpdate peerLabel');
  assertConfidence(ownConfidence, 'decideUpdate ownConfidence');
  assertConfidence(peerConfidence, 'decideUpdate peerConfidence');
  assertReasonQuality(ownReasonQuality, 'decideUpdate ownReasonQuality');
  assertReasonQuality(peerReasonQuality, 'decideUpdate peerReasonQuality');
  assertReasonQuality(minReasonQuality, 'decideUpdate minReasonQuality');
  const confidenceGain = peerConfidence - ownConfidence;
  const reasonAccepted = peerReasonQuality >= minReasonQuality;
  const adopt = confidenceGain > 0 && reasonAccepted;
  return {
    adopt,
    label: adopt ? peerLabel : ownLabel,
    confidence: adopt ? peerConfidence : ownConfidence,
    confidenceGain,
    reasonAccepted,
    rationale: adopt
      ? `adopted peer label ${peerLabel} (confidence +${confidenceGain.toFixed(4)}, reasonQuality ${peerReasonQuality})`
      : `kept own label ${ownLabel} (confidenceGain ${confidenceGain.toFixed(4)}, reasonAccepted ${reasonAccepted})`,
  };
}

/**
 * Run one discussion round over a list of agent states.
 * Each state: {id, label, confidence, reasonQuality}.
 * Each agent compares against every other agent; adopts the best admissible peer
 * (highest confidence among those strictly above own and passing reason gate).
 * Returns new states plus per-agent decisions. Deterministic given input order.
 */
export function runDiscussionRound(states, options = {}) {
  if (!Array.isArray(states)) throw new TypeError('runDiscussionRound: states must be an array');
  const minReasonQuality = options.minReasonQuality ?? DEFAULT_MIN_REASON_QUALITY;
  assertReasonQuality(minReasonQuality, 'runDiscussionRound minReasonQuality');
  const seen = new Set();
  for (const s of states) {
    if (!s || typeof s !== 'object') throw new TypeError('runDiscussionRound: each state must be an object');
    if (typeof s.id !== 'string' || s.id.length === 0) throw new TypeError('runDiscussionRound: state.id must be a non-empty string');
    if (seen.has(s.id)) throw new TypeError(`runDiscussionRound: duplicate state id ${s.id}`);
    seen.add(s.id);
    assertEsiLabel(s.label, `runDiscussionRound state ${s.id} label`);
    assertConfidence(s.confidence, `runDiscussionRound state ${s.id} confidence`);
    assertReasonQuality(s.reasonQuality, `runDiscussionRound state ${s.id} reasonQuality`);
  }
  const decisions = [];
  const next = states.map((self) => {
    let best = null;
    for (const peer of states) {
      if (peer.id === self.id) continue;
      const d = decideUpdate({
        ownLabel: self.label,
        ownConfidence: self.confidence,
        ownReasonQuality: self.reasonQuality,
        peerLabel: peer.label,
        peerConfidence: peer.confidence,
        peerReasonQuality: peer.reasonQuality,
        minReasonQuality,
      });
      if (d.adopt && (best === null || d.confidence > best.confidence)) {
        best = { peerId: peer.id, ...d };
      }
    }
    if (best) {
      decisions.push({ agentId: self.id, adoptedFrom: best.peerId, label: best.label, confidence: best.confidence, rationale: best.rationale });
      return { ...self, label: best.label, confidence: best.confidence };
    }
    decisions.push({ agentId: self.id, adoptedFrom: null, label: self.label, confidence: self.confidence, rationale: 'kept own label' });
    return { ...self };
  });
  return { states: next, decisions };
}

/**
 * Ablation sweep: evaluate each configuration's predictions against truths.
 * configs: [{name, predictions}] where predictions align with truths.
 * Returns per-config metrics plus the config with lowest totalDiscordance
 * (ties broken by fewer agents if agentCount provided, then by name).
 */
export function ablationSweep(configs, truths) {
  if (!Array.isArray(configs)) throw new TypeError('ablationSweep: configs must be an array');
  if (!Array.isArray(truths)) throw new TypeError('ablationSweep: truths must be an array');
  if (configs.length === 0) throw new TypeError('ablationSweep: configs must be non-empty');
  const results = configs.map((cfg) => {
    if (!cfg || typeof cfg !== 'object') throw new TypeError('ablationSweep: each config must be an object');
    if (typeof cfg.name !== 'string' || cfg.name.length === 0) throw new TypeError('ablationSweep: config.name must be a non-empty string');
    const metrics = computeDiscordance(cfg.predictions, truths);
    return {
      name: cfg.name,
      agentCount: Number.isInteger(cfg.agentCount) ? cfg.agentCount : null,
      knowledgeSource: typeof cfg.knowledgeSource === 'string' ? cfg.knowledgeSource : null,
      metrics,
    };
  });
  const ranked = [...results].sort((a, b) => {
    const da = a.metrics.totalDiscordance ?? 1;
    const db = b.metrics.totalDiscordance ?? 1;
    if (da !== db) return da - db;
    const aa = a.agentCount ?? Number.MAX_SAFE_INTEGER;
    const ab = b.agentCount ?? Number.MAX_SAFE_INTEGER;
    if (aa !== ab) return aa - ab;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return { results, best: ranked[0] ?? null };
}

/**
 * Aggregate observed session events into a lightweight evaluation record.
 * Pure function over an array of {type, payload} entries.
 */
export function summarizeEvents(events) {
  if (!Array.isArray(events)) throw new TypeError('summarizeEvents: events must be an array');
  const counts = Object.create(null);
  let firstTs = null;
  let lastTs = null;
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = typeof ev.type === 'string' ? ev.type : 'unknown';
    counts[type] = (counts[type] ?? 0) + 1;
    const ts = isFiniteNumber(ev.ts) ? ev.ts : null;
    if (ts !== null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
    }
  }
  return {
    total: events.length,
    counts,
    firstTs,
    lastTs,
    elapsedMs: firstTs !== null && lastTs !== null ? lastTs - firstTs : null,
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx is required');
  const minReasonQuality = config.minReasonQuality ?? DEFAULT_MIN_REASON_QUALITY;
  assertReasonQuality(minReasonQuality, 'apply config.minReasonQuality');

  const events = [];
  const MAX_EVENTS = Number.isInteger(config.maxEvents) && config.maxEvents > 0 ? config.maxEvents : 5000;

  const record = (session, event) => {
    if (!event || typeof event !== 'object') return;
    const type = typeof event.type === 'string' ? event.type : 'unknown';
    const ts = isFiniteNumber(event.ts) ? event.ts : Date.now();
    events.push({
      type,
      ts,
      sessionId: session && typeof session === 'object' && typeof session.id === 'string' ? session.id : null,
    });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  };

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', record);
  }

  const service = {
    computeDiscordance,
    decideUpdate,
    runDiscussionRound,
    ablationSweep,
    summarizeEvents,
    getEvents() {
      return events.slice();
    },
    getSummary() {
      return summarizeEvents(events);
    },
    getConfig() {
      return { minReasonQuality, maxEvents: MAX_EVENTS };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  return service;
}

export const __internal = { SERVICE_KEY, PREFIX, DEFAULT_MIN_REASON_QUALITY };
