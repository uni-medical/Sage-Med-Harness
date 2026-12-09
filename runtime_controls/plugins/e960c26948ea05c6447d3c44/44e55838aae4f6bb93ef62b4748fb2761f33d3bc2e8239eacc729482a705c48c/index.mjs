// LOCKED: false
// LOCKED: false
// EVADE evaluation service: confidence fusion, cross-view consistency gate, and
// calibration/selective-risk feedback. Pure plugin module: no bare package imports so
// the generated Entry can be imported by any DSH profile (the profile does not expose
// a '@dsh/core' package to generated entries).
//
// Paper: EVADE (arXiv:2608.18833). Eq.(1) cp = exp(mean log p), Eq.(2) c = lambda*cv +
// (1-lambda)*cp, Eq.(3) fast commit at c0 >= tauH, Eq.(4) g(c0,c1) with max/mean/harmonic,
// Eq.(6) commit/verify/reconcile/abstain. Metrics: 10-bin ECE and stepwise AURC.

export const name = 'evade-feedback';
export const inject = [];

const SERVICE = 'evadeFeedback';
const MAX_RECORDS = 5000;
const AGGREGATION_MODES = new Set(['max', 'mean', 'harmonic']);

// ---------- pure functions ----------

export function geometricMeanProb(logProbs) {
  if (!Array.isArray(logProbs) || logProbs.length === 0) {
    throw new TypeError('logProbs must be a non-empty array');
  }
  let sum = 0;
  for (const lp of logProbs) {
    if (typeof lp !== 'number' || !Number.isFinite(lp) || lp > 0) {
      throw new RangeError('each log prob must be a finite number <= 0');
    }
    sum += lp;
  }
  return Math.exp(sum / logProbs.length);
}

function assertUnit(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new RangeError(`${name} must be a finite number in [0,1]`);
  }
}

export function fuseConfidence(cp, cv, lambda) {
  assertUnit(cp, 'cp');
  assertUnit(cv, 'cv');
  assertUnit(lambda, 'lambda');
  return lambda * cv + (1 - lambda) * cp;
}

const ARTICLES = new Set(['a', 'an', 'the']);
const POLARITY = new Map([
  ['yes', 'yes'], ['y', 'yes'], ['true', 'yes'], ['present', 'yes'],
  ['no', 'no'], ['n', 'no'], ['false', 'no'], ['absent', 'no'], ['none', 'no'],
]);

export function normalizeAnswer(text) {
  if (typeof text !== 'string') throw new TypeError('answer must be a string');
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !ARTICLES.has(t));
  return cleaned.map((t) => POLARITY.get(t) ?? t).join(' ');
}

export function tokenF1(a, b) {
  const ta = normalizeAnswer(a).split(' ').filter(Boolean);
  const tb = normalizeAnswer(b).split(' ').filter(Boolean);
  if (ta.length === 0 || tb.length === 0) return ta.length === tb.length ? 1 : 0;
  const counts = new Map();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let overlap = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) { overlap += 1; counts.set(t, c - 1); }
  }
  if (overlap === 0) return 0;
  const precision = overlap / tb.length;
  const recall = overlap / ta.length;
  return (2 * precision * recall) / (precision + recall);
}

export function agree(a0, a1, { closed = true, f1Threshold = 0.5 } = {}) {
  if (typeof a0 !== 'string' || typeof a1 !== 'string') {
    throw new TypeError('answers must be strings');
  }
  if (closed) return normalizeAnswer(a0) === normalizeAnswer(a1) ? 1 : 0;
  assertUnit(f1Threshold, 'f1Threshold');
  return tokenF1(a0, a1) >= f1Threshold ? 1 : 0;
}

export function aggregateConfidence(c0, c1, mode = 'max') {
  assertUnit(c0, 'c0');
  assertUnit(c1, 'c1');
  if (mode === 'max') return Math.max(c0, c1);
  if (mode === 'mean') return (c0 + c1) / 2;
  if (mode === 'harmonic') {
    if (c0 + c1 === 0) return 0;
    return (2 * c0 * c1) / (c0 + c1);
  }
  throw new RangeError(`unknown aggregation mode: ${mode}`);
}

export function decide({ a0, c0, a1, c1, a2, c2, tauH, tauC, closed = true, f1Threshold = 0.5, mode = 'max' }) {
  assertUnit(c0, 'c0');
  assertUnit(tauH, 'tauH');
  assertUnit(tauC, 'tauC');
  if (c0 >= tauH) return { action: 'commit', answer: a0, confidence: c0, stage: 'fast' };
  if (typeof a1 !== 'string' || typeof c1 !== 'number') {
    return { action: 'abstain', answer: null, confidence: c0, stage: 'no-zoom' };
  }
  assertUnit(c1, 'c1');
  const agreed = agree(a0, a1, { closed, f1Threshold }) === 1;
  if (agreed) {
    const g = aggregateConfidence(c0, c1, mode);
    if (g >= tauC) return { action: 'commit', answer: a1, confidence: g, stage: 'verified' };
    return { action: 'abstain', answer: null, confidence: g, stage: 'weak-agreement' };
  }
  if (typeof a2 === 'string' && typeof c2 === 'number') {
    assertUnit(c2, 'c2');
    if (c2 >= tauC) return { action: 'commit', answer: a2, confidence: c2, stage: 'reconciled' };
  }
  return { action: 'abstain', answer: null, confidence: c0, stage: 'disagreement' };
}

export function expectedCalibrationError(pairs, bins = 10) {
  if (!Array.isArray(pairs) || pairs.length === 0) throw new TypeError('pairs must be non-empty');
  if (!Number.isInteger(bins) || bins < 1) throw new RangeError('bins must be a positive integer');
  const buckets = Array.from({ length: bins }, () => ({ n: 0, conf: 0, correct: 0 }));
  for (const p of pairs) {
    assertUnit(p.confidence, 'confidence');
    if (p.correct !== 0 && p.correct !== 1) throw new RangeError('correct must be 0 or 1');
    const idx = Math.min(bins - 1, Math.floor(p.confidence * bins));
    const b = buckets[idx];
    b.n += 1; b.conf += p.confidence; b.correct += p.correct;
  }
  let ece = 0;
  for (const b of buckets) {
    if (b.n === 0) continue;
    ece += (b.n / pairs.length) * Math.abs(b.correct / b.n - b.conf / b.n);
  }
  return ece;
}

export function riskCoverageCurve(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) throw new TypeError('pairs must be non-empty');
  const sorted = [...pairs].sort((x, y) => y.confidence - x.confidence);
  const points = [];
  let errors = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i].correct === 0) errors += 1;
    points.push({ coverage: (i + 1) / sorted.length, risk: errors / (i + 1) });
  }
  return points;
}

export function aurc(pairs) {
  const curve = riskCoverageCurve(pairs);
  let area = 0;
  let prevCov = 0;
  for (const pt of curve) {
    area += pt.risk * (pt.coverage - prevCov);
    prevCov = pt.coverage;
  }
  return area;
}

export function riskAtCoverage(pairs, targetCoverage) {
  assertUnit(targetCoverage, 'targetCoverage');
  if (targetCoverage === 0) return 0;
  const curve = riskCoverageCurve(pairs);
  for (const pt of curve) {
    if (pt.coverage >= targetCoverage) return pt.risk;
  }
  return curve[curve.length - 1].risk;
}

export function gridSearchThresholds(records, { lambdas, tauHs, tauCs, closed = true, f1Threshold = 0.5, mode = 'max' } = {}) {
  if (!Array.isArray(records) || records.length === 0) throw new TypeError('records must be non-empty');
  if (!Array.isArray(lambdas) || !Array.isArray(tauHs) || !Array.isArray(tauCs)) {
    throw new TypeError('lambdas, tauHs, tauCs must be arrays');
  }
  let best = null;
  for (const lambda of lambdas) {
    assertUnit(lambda, 'lambda');
    for (const tauH of tauHs) {
      assertUnit(tauH, 'tauH');
      for (const tauC of tauCs) {
        assertUnit(tauC, 'tauC');
        const pairs = [];
        for (const r of records) {
          const c0 = fuseConfidence(r.cp0, r.cv0, lambda);
          const c1 = r.cp1 === undefined ? undefined : fuseConfidence(r.cp1, r.cv1, lambda);
          const d = decide({ a0: r.a0, c0, a1: r.a1, c1, a2: r.a2, c2: r.c2, tauH, tauC, closed, f1Threshold, mode });
          if (d.action === 'commit') {
            pairs.push({ confidence: d.confidence, correct: normalizeAnswer(d.answer) === normalizeAnswer(r.gold) ? 1 : 0 });
          }
        }
        if (pairs.length === 0) continue;
        const score = aurc(pairs);
        if (best === null || score < best.aurc) {
          best = { lambda, tauH, tauC, aurc: score, coverage: pairs.length / records.length };
        }
      }
    }
  }
  return best;
}

export function pairedBootstrapCI(deltas, { iterations = 1000, alpha = 0.05, seed = 12345 } = {}) {
  if (!Array.isArray(deltas) || deltas.length === 0) throw new TypeError('deltas must be non-empty');
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError('iterations must be positive');
  assertUnit(alpha, 'alpha');
  let state = seed >>> 0;
  const rand = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const means = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < deltas.length; j += 1) {
      sum += deltas[Math.floor(rand() * deltas.length)];
    }
    means.push(sum / deltas.length);
  }
  means.sort((a, b) => a - b);
  const lo = means[Math.floor((alpha / 2) * iterations)];
  const hi = means[Math.min(iterations - 1, Math.floor((1 - alpha / 2) * iterations))];
  return { low: lo, high: hi };
}

export function mcnemar(b, c) {
  if (!Number.isInteger(b) || !Number.isInteger(c) || b < 0 || c < 0) {
    throw new RangeError('b and c must be non-negative integers');
  }
  const n = b + c;
  if (n === 0) return { statistic: 0, pValue: 1 };
  const statistic = ((Math.abs(b - c) - 1) ** 2) / n;
  // chi-square df=1 survival via erfc approximation
  const pValue = erfc(Math.sqrt(statistic / 2));
  return { statistic, pValue };
}

function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? ans : 2 - ans;
}

// ---------- evaluation service ----------

function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new TypeError('sessionId must be a non-empty string');
  }
}

function assertAnswer(a, name) {
  if (typeof a !== 'string' || a.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertConfidence(c, name) {
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) {
    throw new RangeError(`${name} must be a finite number in [0,1]`);
  }
}

/**
 * The gate is executed here, not by the caller: cp/cv are fused inside the service with
 * the caller's lambda, and the returned action/stage follow EVADE's Eq.(2)-(6).
 */
export function createEvadeFeedbackService(config = {}) {
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0
    ? config.maxRecords
    : MAX_RECORDS;
  const sessions = new Map();

  const bucket = (sessionId) => {
    let b = sessions.get(sessionId);
    if (!b) {
      b = { records: [] };
      sessions.set(sessionId, b);
    }
    return b;
  };

  const committedPairs = (b) => b.records
    .filter((r) => r.action === 'commit' && typeof r.confidence === 'number' && (r.correct === 0 || r.correct === 1))
    .map((r) => ({ confidence: r.confidence, correct: r.correct }));

  const service = {
    evaluate(sessionId, input) {
      // Validate the whole boundary before mutating any session state.
      assertSessionId(sessionId);
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new TypeError('input must be an object');
      }
      const {
        a0, cp0, cv0, a1, cp1, cv1, a2, c2,
        gold, tauH, tauC, lambda,
        closed = true, f1Threshold = 0.5, mode = 'max',
      } = input;

      assertAnswer(a0, 'a0');
      assertAnswer(gold, 'gold');
      assertConfidence(cp0, 'cp0');
      assertConfidence(cv0, 'cv0');
      assertConfidence(lambda, 'lambda');
      assertConfidence(tauH, 'tauH');
      assertConfidence(tauC, 'tauC');
      if (typeof closed !== 'boolean') throw new TypeError('closed must be a boolean');
      if (!closed) assertConfidence(f1Threshold, 'f1Threshold');
      if (!AGGREGATION_MODES.has(mode)) throw new RangeError(`unknown aggregation mode: ${mode}`);

      const hasZoom = a1 !== undefined || cp1 !== undefined || cv1 !== undefined;
      if (hasZoom) {
        assertAnswer(a1, 'a1');
        if (typeof cp1 !== 'number' || typeof cv1 !== 'number') {
          throw new TypeError('cp1 and cv1 must be numbers when a1 is provided');
        }
        assertConfidence(cp1, 'cp1');
        assertConfidence(cv1, 'cv1');
      }
      const hasReconcile = a2 !== undefined || c2 !== undefined;
      if (hasReconcile) {
        assertAnswer(a2, 'a2');
        if (typeof c2 !== 'number') throw new TypeError('c2 must be a number when a2 is provided');
        assertConfidence(c2, 'c2');
      }

      const c0 = fuseConfidence(cp0, cv0, lambda);
      const c1 = hasZoom ? fuseConfidence(cp1, cv1, lambda) : undefined;
      const decision = decide({
        a0, c0,
        a1: hasZoom ? a1 : undefined,
        c1,
        a2: hasReconcile ? a2 : undefined,
        c2: hasReconcile ? c2 : undefined,
        tauH, tauC, closed, f1Threshold, mode,
      });
      const correct = decision.action === 'commit'
        ? (normalizeAnswer(decision.answer) === normalizeAnswer(gold) ? 1 : 0)
        : null;

      const record = {
        a0, cp0, cv0, c0,
        a1: hasZoom ? a1 : null,
        cp1: hasZoom ? cp1 : null,
        cv1: hasZoom ? cv1 : null,
        c1: hasZoom ? c1 : null,
        a2: hasReconcile ? a2 : null,
        c2: hasReconcile ? c2 : null,
        gold,
        lambda, tauH, tauC, closed, f1Threshold, mode,
        agreed: hasZoom ? agree(a0, a1, { closed, f1Threshold }) === 1 : null,
        action: decision.action,
        answer: decision.answer,
        confidence: decision.confidence,
        stage: decision.stage,
        correct,
        at: Date.now(),
      };

      const b = bucket(sessionId);
      b.records.push(record);
      if (b.records.length > maxRecords) b.records.splice(0, b.records.length - maxRecords);

      return { ...decision };
    },

    summary(sessionId) {
      assertSessionId(sessionId);
      const b = sessions.get(sessionId);
      const records = b ? b.records : [];
      const commit = records.filter((r) => r.action === 'commit').length;
      const abstain = records.filter((r) => r.action === 'abstain').length;
      const pairs = b ? committedPairs(b) : [];
      return {
        records: records.length,
        decisions: { commit, abstain },
        ece: pairs.length ? expectedCalibrationError(pairs) : null,
        aurc: pairs.length ? aurc(pairs) : null,
      };
    },

    records(sessionId) {
      assertSessionId(sessionId);
      const b = sessions.get(sessionId);
      return b ? b.records.map((r) => ({ ...r })) : [];
    },

    reset(sessionId) {
      assertSessionId(sessionId);
      sessions.delete(sessionId);
    },
  };

  return service;
}

export function apply(ctx, config = {}) {
  const service = createEvadeFeedbackService(config);
  ctx.provide(SERVICE, service);
  return service;
}