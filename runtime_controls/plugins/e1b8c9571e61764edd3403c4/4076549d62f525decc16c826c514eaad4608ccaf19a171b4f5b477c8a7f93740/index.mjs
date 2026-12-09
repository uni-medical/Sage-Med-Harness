// LOCKED: false
// LOCKED: false
import { performance } from 'node:perf_hooks';

export const name = 'hipaa-eval-feedback';
export const inject = [];

const PREFIX = 'hipaaEvalFeedback';

// Paper §4.2 role-specific risk thresholds. "exceeding" (strictly greater) blocks.
// These are the effective defaults when the host injects no configuration; a
// host-provided `riskThresholds` (or `thresholds`) object overrides them.
export const PAPER_RISK_THRESHOLDS = Object.freeze({ cardiologist: 20, billing_clerk: 10 });

// Accepted aliases for the billing clerk role, normalized to `billing_clerk`.
const ROLE_ALIASES = Object.freeze({
  'billing_clerk': 'billing_clerk',
  'billing clerk': 'billing_clerk',
  'billingClerk': 'billing_clerk',
  'billing-clerk': 'billing_clerk',
});

export function normalizeRole(role) {
  if (typeof role !== 'string' || role.length === 0) {
    throw new TypeError('role must be a non-empty string');
  }
  return ROLE_ALIASES[role] || role;
}

function normalizeThresholds(input) {
  const out = { ...PAPER_RISK_THRESHOLDS };
  if (input === undefined || input === null) return out;
  if (typeof input !== 'object') throw new TypeError('riskThresholds must be an object');
  for (const [role, value] of Object.entries(input)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('riskThresholds[' + role + '] must be a finite number');
    }
    out[normalizeRole(role)] = value;
  }
  return out;
}

// ---------- pure logic: PHI sanitization metrics ----------
// spans: [{start,end,type}] ground-truth PHI spans in the ORIGINAL text
// redactions: [{start,end}] spans actually redacted by the sanitizer
// A ground-truth span counts as detected if it overlaps any redaction span.
function normalizeSpans(spans, len, label) {
  if (!Array.isArray(spans)) throw new TypeError(label + ' must be an array');
  const out = [];
  for (const s of spans) {
    if (!s || typeof s !== 'object') throw new TypeError(label + ' entries must be objects');
    const { start, end } = s;
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw new TypeError(label + ' start/end must be integers');
    }
    if (start < 0 || end < start || end > len) {
      throw new RangeError(label + ' span out of bounds: [' + start + ',' + end + ']');
    }
    out.push({ start, end, type: s.type });
  }
  return out;
}

function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

export function computeSanitizationMetrics(text, groundTruthSpans, redactionSpans) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const len = text.length;
  const gt = normalizeSpans(groundTruthSpans, len, 'groundTruthSpans');
  const rd = normalizeSpans(redactionSpans, len, 'redactionSpans');

  let truePositives = 0;
  const residual = [];
  for (const g of gt) {
    if (rd.some((r) => overlaps(g, r))) truePositives += 1;
    else residual.push({ start: g.start, end: g.end, type: g.type });
  }
  // redactions that hit no ground-truth span are false positives
  let falsePositives = 0;
  for (const r of rd) {
    if (!gt.some((g) => overlaps(g, r))) falsePositives += 1;
  }
  const falseNegatives = gt.length - truePositives;

  const precision = truePositives + falsePositives === 0 ? 0 : truePositives / (truePositives + falsePositives);
  const recall = gt.length === 0 ? 1 : truePositives / gt.length;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return {
    truePositives,
    falsePositives,
    falseNegatives,
    precision,
    recall,
    f1,
    residualPhiCount: residual.length,
    residualSpans: residual,
  };
}

// ---------- pure logic: policy decision evaluation ----------
// A policy is {id, match: (req) => boolean, obligations?: string[]}
// A request is {subject:{role,...}, object:{sensitivity,...}, action, env:{...}}
// expected: 'allow' | 'deny'
export function evaluatePolicyDecision(policies, request, expected) {
  if (!Array.isArray(policies)) throw new TypeError('policies must be an array');
  if (!request || typeof request !== 'object') throw new TypeError('request must be an object');
  if (expected !== 'allow' && expected !== 'deny') throw new TypeError("expected must be 'allow' or 'deny'");

  const t0 = performance.now();
  let decision = 'deny';
  let matched = null;
  for (const p of policies) {
    if (!p || typeof p.match !== 'function') throw new TypeError('policy.match must be a function');
    if (p.match(request)) {
      decision = 'allow';
      matched = p;
      break;
    }
  }
  const latencyMs = performance.now() - t0;
  return {
    decision,
    correct: decision === expected,
    matchedPolicyId: matched ? matched.id : null,
    obligations: matched && Array.isArray(matched.obligations) ? matched.obligations.slice() : [],
    latencyMs,
  };
}

export function summarizeLatency(samples) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  if (samples.length === 0) return { count: 0, meanMs: 0, sdMs: 0, minMs: 0, maxMs: 0 };
  for (const s of samples) {
    if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) {
      throw new TypeError('latency samples must be finite non-negative numbers');
    }
  }
  const n = samples.length;
  const mean = samples.reduce((a, b) => a + b, 0) / n;
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return {
    count: n,
    meanMs: mean,
    sdMs: Math.sqrt(variance),
    minMs: Math.min(...samples),
    maxMs: Math.max(...samples),
  };
}

// Risk score per paper: (sum of PHI sensitivity) * (number of PHI accesses)
export function computeRiskScore(sensitivities, accessCount) {
  if (!Array.isArray(sensitivities)) throw new TypeError('sensitivities must be an array');
  if (!Number.isInteger(accessCount) || accessCount < 0) {
    throw new TypeError('accessCount must be a non-negative integer');
  }
  let sum = 0;
  for (const s of sensitivities) {
    if (!Number.isInteger(s) || s < 1 || s > 5) {
      throw new RangeError('sensitivity must be an integer in [1,5]');
    }
    sum += s;
  }
  return sum * accessCount;
}

export function evaluateRiskThreshold(role, riskScore, thresholds) {
  const table = normalizeThresholds(thresholds);
  if (typeof riskScore !== 'number' || !Number.isFinite(riskScore) || riskScore < 0) {
    throw new TypeError('riskScore must be a finite non-negative number');
  }
  const key = normalizeRole(role);
  const threshold = table[key];
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new RangeError('no numeric threshold configured for role: ' + String(role));
  }
  return { role: key, riskScore, threshold, exceeded: riskScore > threshold, terminate: riskScore > threshold };
}

// ---------- plugin apply ----------
export function apply(ctx, config = {}) {
  const source = config && typeof config === 'object' ? config : {};
  const thresholds = normalizeThresholds(source.riskThresholds ?? source.thresholds);
  const observed = [];
  const MAX_OBSERVED = 10000;

  const service = {
    computeSanitizationMetrics,
    evaluatePolicyDecision,
    summarizeLatency,
    computeRiskScore,
    evaluateRiskThreshold: (role, score) => evaluateRiskThreshold(role, score, thresholds),
    getThresholds: () => ({ ...thresholds }),
    getObservedEvents: () => observed.slice(),
    clearObserved: () => { observed.length = 0; },
  };

  ctx.provide(PREFIX + 'Service', service);

  // Real observation channel: every committed session event is published by the
  // host with (session, event). Only the minimal identifying facts are retained.
  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (observed.length >= MAX_OBSERVED) observed.shift();
    observed.push({
      sessionId: session && typeof session.id === 'string' ? session.id : null,
      type: event.type,
      seq: typeof event.seq === 'number' ? event.seq : null,
      time: typeof event.time === 'number' ? event.time : null,
    });
  });

  return service;
}

export default { name, inject, apply };