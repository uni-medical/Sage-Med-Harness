// LOCKED: false
// LOCKED: false
const NAME = 'medlog-eval-feedback';
const PREFIX = 'medlogEvalFeedback';

export const name = NAME;
export const inject = [];

// ---------- 纯逻辑：反馈 ----------

export function normalizeFeedback(input) {
  if (input == null || typeof input !== 'object') {
    throw new TypeError('feedback must be an object');
  }
  const { eventId, rating, comment } = input;
  if (typeof eventId !== 'string' || eventId.length === 0) {
    throw new TypeError('feedback.eventId must be a non-empty string');
  }
  let r = null;
  if (rating !== undefined && rating !== null) {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new RangeError('feedback.rating must be an integer in [1,5]');
    }
    r = rating;
  }
  let c = null;
  if (comment !== undefined && comment !== null) {
    if (typeof comment !== 'string') {
      throw new TypeError('feedback.comment must be a string');
    }
    c = comment;
  }
  if (r === null && c === null) {
    throw new TypeError('feedback requires rating or comment');
  }
  return { eventId, rating: r, comment: c };
}

// ---------- 纯逻辑：结果链接 ----------

export const LINK_METHODS = Object.freeze([
  'attestation',
  'temporal-proximity',
  'trial-emulation',
  'automated-query',
]);

export const LINK_STRENGTHS = Object.freeze(['strong', 'moderate', 'weak']);

export function linkOutcome(input) {
  if (input == null || typeof input !== 'object') {
    throw new TypeError('outcome link must be an object');
  }
  const { eventId, method, strength, outcome } = input;
  if (typeof eventId !== 'string' || eventId.length === 0) {
    throw new TypeError('outcome.eventId must be a non-empty string');
  }
  if (!LINK_METHODS.includes(method)) {
    throw new RangeError('outcome.method must be one of ' + LINK_METHODS.join(','));
  }
  if (!LINK_STRENGTHS.includes(strength)) {
    throw new RangeError('outcome.strength must be one of ' + LINK_STRENGTHS.join(','));
  }
  if (outcome === undefined) {
    throw new TypeError('outcome.outcome is required');
  }
  return { eventId, method, strength, outcome };
}

// ---------- 纯逻辑：一致性 ----------

export function pairwiseAgreement(answers) {
  if (!Array.isArray(answers)) {
    throw new TypeError('answers must be an array');
  }
  if (answers.length < 2) {
    throw new RangeError('answers must contain at least 2 samples');
  }
  let agree = 0;
  let total = 0;
  for (let i = 0; i < answers.length; i++) {
    for (let j = i + 1; j < answers.length; j++) {
      total++;
      if (answers[i] === answers[j]) agree++;
    }
  }
  return agree / total;
}

export function meanAgreement(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    throw new RangeError('runs must be a non-empty array of answer arrays');
  }
  let sum = 0;
  for (const r of runs) sum += pairwiseAgreement(r);
  return sum / runs.length;
}

// ---------- 纯逻辑：校准 ----------

export function calibrationGap(records) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new RangeError('records must be a non-empty array');
  }
  let pSum = 0;
  let oSum = 0;
  for (const rec of records) {
    if (rec == null || typeof rec !== 'object') {
      throw new TypeError('each record must be an object');
    }
    const { predicted, observed } = rec;
    if (typeof predicted !== 'number' || !Number.isFinite(predicted) || predicted < 0 || predicted > 1) {
      throw new RangeError('record.predicted must be a finite number in [0,1]');
    }
    if (observed !== 0 && observed !== 1) {
      throw new RangeError('record.observed must be 0 or 1');
    }
    pSum += predicted;
    oSum += observed;
  }
  const n = records.length;
  const meanPredicted = pSum / n;
  const observedRate = oSum / n;
  return {
    n,
    meanPredicted,
    observedRate,
    gapPp: (meanPredicted - observedRate) * 100,
  };
}

export function stratifiedCalibration(records, keyFn) {
  if (!Array.isArray(records) || records.length === 0) {
    throw new RangeError('records must be a non-empty array');
  }
  if (typeof keyFn !== 'function') {
    throw new TypeError('keyFn must be a function');
  }
  const groups = new Map();
  for (const rec of records) {
    const k = keyFn(rec);
    if (typeof k !== 'string' || k.length === 0) {
      throw new TypeError('keyFn must return a non-empty string');
    }
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(rec);
  }
  const out = {};
  for (const [k, recs] of groups) out[k] = calibrationGap(recs);
  return out;
}

// ---------- 纯逻辑：CUSUM ----------

export function cusum(values, opts = {}) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new RangeError('values must be a non-empty array');
  }
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('values must be finite numbers');
    }
  }
  const baselineCount = opts.baselineCount;
  if (!Number.isInteger(baselineCount) || baselineCount < 1 || baselineCount >= values.length) {
    throw new RangeError('baselineCount must be an integer in [1, values.length-1]');
  }
  const allowanceFactor = opts.allowanceFactor === undefined ? 0.5 : opts.allowanceFactor;
  const warningFactor = opts.warningFactor === undefined ? 4 : opts.warningFactor;
  if (typeof allowanceFactor !== 'number' || !Number.isFinite(allowanceFactor) || allowanceFactor < 0) {
    throw new RangeError('allowanceFactor must be a non-negative finite number');
  }
  if (typeof warningFactor !== 'number' || !Number.isFinite(warningFactor) || warningFactor <= 0) {
    throw new RangeError('warningFactor must be a positive finite number');
  }
  const base = values.slice(0, baselineCount);
  const mean = base.reduce((a, b) => a + b, 0) / base.length;
  const variance = base.reduce((a, b) => a + (b - mean) * (b - mean), 0) / base.length;
  const sd = Math.sqrt(variance);
  const allowance = allowanceFactor * sd;
  const warning = warningFactor * sd;
  const stats = [];
  let s = 0;
  let firstWarningIndex = -1;
  for (let i = 0; i < values.length; i++) {
    s = Math.max(0, s + (values[i] - mean) - allowance);
    stats.push(s);
    if (firstWarningIndex === -1 && s > warning) {
      firstWarningIndex = i;
    }
  }
  return {
    baselineMean: mean,
    baselineSd: sd,
    allowance,
    warningThreshold: warning,
    stats,
    firstWarningIndex,
    warned: firstWarningIndex !== -1,
  };
}

// ---------- 纯逻辑：特征漂移 ----------

export function histogram(values, binEdges) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new RangeError('values must be a non-empty array');
  }
  if (!Array.isArray(binEdges) || binEdges.length < 2) {
    throw new RangeError('binEdges must have at least 2 edges');
  }
  for (let i = 1; i < binEdges.length; i++) {
    if (!(binEdges[i] > binEdges[i - 1])) {
      throw new RangeError('binEdges must be strictly increasing');
    }
  }
  const counts = new Array(binEdges.length - 1).fill(0);
  let below = 0;
  let above = 0;
  for (const v of values) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('values must be finite numbers');
    }
    if (v < binEdges[0]) { below++; continue; }
    if (v >= binEdges[binEdges.length - 1]) { above++; continue; }
    for (let i = 0; i < counts.length; i++) {
      if (v >= binEdges[i] && v < binEdges[i + 1]) { counts[i]++; break; }
    }
  }
  const total = values.length;
  return {
    counts,
    below,
    above,
    total,
    proportions: counts.map((c) => c / total),
  };
}

export function totalVariationDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('distributions must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('distributions must have equal length');
  }
  if (a.length === 0) {
    throw new RangeError('distributions must be non-empty');
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) {
      throw new RangeError('distribution entries must be non-negative finite numbers');
    }
    if (typeof y !== 'number' || !Number.isFinite(y) || y < 0) {
      throw new RangeError('distribution entries must be non-negative finite numbers');
    }
    sum += Math.abs(x - y);
  }
  return sum / 2;
}

export function detectDrift(referenceValues, currentValues, opts = {}) {
  const binCount = opts.binCount === undefined ? 10 : opts.binCount;
  const threshold = opts.threshold === undefined ? 0.1 : opts.threshold;
  if (!Number.isInteger(binCount) || binCount < 1) {
    throw new RangeError('binCount must be a positive integer');
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be a finite number in [0,1]');
  }
  const all = referenceValues.concat(currentValues);
  let min = Infinity;
  let max = -Infinity;
  for (const v of all) {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('values must be finite numbers');
    }
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (min === max) {
    return { tvd: 0, drifted: false, binEdges: [min, max] };
  }
  const step = (max - min) / binCount;
  const edges = [];
  for (let i = 0; i <= binCount; i++) edges.push(min + step * i);
  const ref = histogram(referenceValues, edges);
  const cur = histogram(currentValues, edges);
  const tvd = totalVariationDistance(ref.proportions, cur.proportions);
  return { tvd, drifted: tvd > threshold, binEdges: edges };
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0
    ? config.maxRecords
    : 5000;

  const records = new Map();
  const order = [];

  function ensureRecord(eventId) {
    if (!records.has(eventId)) {
      records.set(eventId, {
        eventId,
        feedback: [],
        outcomes: [],
      });
      order.push(eventId);
      while (order.length > maxRecords) {
        const drop = order.shift();
        records.delete(drop);
      }
    }
    return records.get(eventId);
  }

  const service = {
    recordFeedback(input) {
      const fb = normalizeFeedback(input);
      ensureRecord(fb.eventId).feedback.push(fb);
      return fb;
    },
    recordOutcome(input) {
      const link = linkOutcome(input);
      ensureRecord(link.eventId).outcomes.push(link);
      return link;
    },
    getRecord(eventId) {
      const r = records.get(eventId);
      return r ? { eventId: r.eventId, feedback: r.feedback.slice(), outcomes: r.outcomes.slice() } : null;
    },
    listEventIds() {
      return order.slice();
    },
    size() {
      return records.size;
    },
    pairwiseAgreement,
    meanAgreement,
    calibrationGap,
    stratifiedCalibration,
    cusum,
    detectDrift,
  };

  ctx.provide(PREFIX + 'Service', service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    const type = event.type;
    if (type !== 'turn/start' && type !== 'turn/end' && type !== 'step/start' && type !== 'step/end') {
      return;
    }
    const sessionId = session && session.id ? String(session.id) : 'unknown';
    const eventId = sessionId + ':' + type + ':' + String(event.seq ?? event.turn ?? event.step ?? '');
    ensureRecord(eventId);
  });

  return service;
}

export default { name, inject, apply };
