// LOCKED: false
// LOCKED: false

export const name = 'aegis-eval-feedback';
export const inject = [];

const PREFIX = 'aegisEval';
const SERVICE_KEY = 'aegisEvalFeedback';

/* ------------------------------------------------------------------ */
/* Pure logic: confusion matrix and classification metrics             */
/* ------------------------------------------------------------------ */

function assertArrayOfPairs(pairs, label) {
  if (!Array.isArray(pairs)) {
    throw new TypeError(`${label} must be an array`);
  }
  for (const p of pairs) {
    if (!p || typeof p !== 'object') {
      throw new TypeError(`${label} entries must be objects`);
    }
    if (typeof p.gold !== 'string' || typeof p.pred !== 'string') {
      throw new TypeError(`${label} entries need string gold and pred`);
    }
  }
}

/**
 * Build a confusion matrix from [{gold, pred}] pairs.
 * Returns { labels: string[], matrix: Map<gold, Map<pred, count>>, total }.
 */
export function confusionMatrix(pairs) {
  assertArrayOfPairs(pairs, 'pairs');
  const labelSet = new Set();
  const matrix = new Map();
  for (const { gold, pred } of pairs) {
    labelSet.add(gold);
    labelSet.add(pred);
    if (!matrix.has(gold)) matrix.set(gold, new Map());
    const row = matrix.get(gold);
    row.set(pred, (row.get(pred) || 0) + 1);
  }
  const labels = [...labelSet].sort();
  return { labels, matrix, total: pairs.length };
}

/**
 * Per-label precision/recall/F1 plus macro averages.
 * A label with zero predicted and zero gold support yields F1 = 0 and is
 * excluded from the macro average (documented behaviour, not paper-derived).
 */
export function classificationMetrics(pairs) {
  const { labels, matrix, total } = confusionMatrix(pairs);
  const perLabel = {};
  let macroP = 0;
  let macroR = 0;
  let macroF = 0;
  let counted = 0;
  for (const label of labels) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const [gold, row] of matrix) {
      for (const [pred, count] of row) {
        if (gold === label && pred === label) tp += count;
        else if (gold !== label && pred === label) fp += count;
        else if (gold === label && pred !== label) fn += count;
      }
    }
    const support = tp + fn;
    const predicted = tp + fp;
    if (support === 0 && predicted === 0) {
      perLabel[label] = { precision: 0, recall: 0, f1: 0, support: 0, predicted: 0 };
      continue;
    }
    const precision = predicted === 0 ? 0 : tp / predicted;
    const recall = support === 0 ? 0 : tp / support;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    perLabel[label] = { precision, recall, f1, support, predicted };
    macroP += precision;
    macroR += recall;
    macroF += f1;
    counted += 1;
  }
  return {
    total,
    perLabel,
    macro: counted === 0
      ? { precision: 0, recall: 0, f1: 0 }
      : { precision: macroP / counted, recall: macroR / counted, f1: macroF / counted },
    accuracy: total === 0 ? 0 : pairs.filter((p) => p.gold === p.pred).length / total,
  };
}

/**
 * Ablation: compare a baseline (single-pass) prediction set against a
 * consensus (multi-run) prediction set on the same gold labels.
 * Returns per-label and macro deltas (consensus minus baseline).
 */
export function ablationDelta(baselinePairs, consensusPairs) {
  const base = classificationMetrics(baselinePairs);
  const cons = classificationMetrics(consensusPairs);
  const labels = [...new Set([...Object.keys(base.perLabel), ...Object.keys(cons.perLabel)])].sort();
  const perLabel = {};
  for (const label of labels) {
    const b = base.perLabel[label] || { f1: 0 };
    const c = cons.perLabel[label] || { f1: 0 };
    perLabel[label] = { baselineF1: b.f1, consensusF1: c.f1, deltaF1: c.f1 - b.f1 };
  }
  return {
    baseline: base,
    consensus: cons,
    perLabel,
    macroDeltaF1: cons.macro.f1 - base.macro.f1,
  };
}

/* ------------------------------------------------------------------ */
/* Pure logic: silent-deployment agreement and drift                   */
/* ------------------------------------------------------------------ */

/**
 * Agreement rate and override rate between model predictions and human
 * determinations. `records` is [{label, model, human}].
 * agreementRate = fraction where model === human.
 * overrideRate  = fraction where model !== human (human overrode model).
 */
export function agreementStats(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  for (const r of records) {
    if (!r || typeof r !== 'object') throw new TypeError('records entries must be objects');
    if (typeof r.label !== 'string') throw new TypeError('record.label must be a string');
    if (typeof r.model !== 'string' || typeof r.human !== 'string') {
      throw new TypeError('record.model and record.human must be strings');
    }
  }
  const byLabel = new Map();
  for (const r of records) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, { total: 0, agree: 0 });
    const bucket = byLabel.get(r.label);
    bucket.total += 1;
    if (r.model === r.human) bucket.agree += 1;
  }
  const perLabel = {};
  let total = 0;
  let agree = 0;
  for (const [label, b] of [...byLabel].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    perLabel[label] = {
      total: b.total,
      agreementRate: b.total === 0 ? 0 : b.agree / b.total,
      overrideRate: b.total === 0 ? 0 : (b.total - b.agree) / b.total,
    };
    total += b.total;
    agree += b.agree;
  }
  return {
    total,
    agreementRate: total === 0 ? 0 : agree / total,
    overrideRate: total === 0 ? 0 : (total - agree) / total,
    perLabel,
  };
}

/**
 * Drift signal: compare current agreement stats against a frozen baseline
 * snapshot. Returns per-label and overall agreement drop (baseline minus
 * current) and a boolean `drifted` when any drop exceeds `threshold`.
 */
export function driftSignal(baselineStats, currentStats, threshold = 0.1) {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) {
    throw new TypeError('threshold must be a non-negative finite number');
  }
  if (!baselineStats || !currentStats) throw new TypeError('baselineStats and currentStats are required');
  const labels = [...new Set([
    ...Object.keys(baselineStats.perLabel || {}),
    ...Object.keys(currentStats.perLabel || {}),
  ])].sort();
  const perLabel = {};
  let maxDrop = 0;
  for (const label of labels) {
    const b = baselineStats.perLabel[label];
    const c = currentStats.perLabel[label];
    const baseRate = b ? b.agreementRate : null;
    const curRate = c ? c.agreementRate : null;
    const drop = baseRate === null || curRate === null ? null : baseRate - curRate;
    perLabel[label] = { baselineAgreement: baseRate, currentAgreement: curRate, drop };
    if (drop !== null && drop > maxDrop) maxDrop = drop;
  }
  const overallDrop = (baselineStats.agreementRate || 0) - (currentStats.agreementRate || 0);
  return {
    perLabel,
    overallDrop,
    maxLabelDrop: maxDrop,
    drifted: maxDrop > threshold || overallDrop > threshold,
    threshold,
  };
}

/* ------------------------------------------------------------------ */
/* Pure logic: human-in-the-loop study accounting                      */
/* ------------------------------------------------------------------ */

/**
 * Paired timing summary. `observations` is [{participant, condition, seconds}]
 * with condition in {'manual','assisted'}. Returns per-condition median/mean
 * and the paired delta (assisted minus manual) over participants present in
 * both conditions.
 */
export function timingSummary(observations) {
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');
  for (const o of observations) {
    if (!o || typeof o !== 'object') throw new TypeError('observations entries must be objects');
    if (typeof o.participant !== 'string') throw new TypeError('observation.participant must be a string');
    if (o.condition !== 'manual' && o.condition !== 'assisted') {
      throw new TypeError("observation.condition must be 'manual' or 'assisted'");
    }
    if (typeof o.seconds !== 'number' || !Number.isFinite(o.seconds) || o.seconds < 0) {
      throw new TypeError('observation.seconds must be a non-negative finite number');
    }
  }
  const median = (xs) => {
    if (xs.length === 0) return null;
    const s = [...xs].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
  };
  const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
  const manual = observations.filter((o) => o.condition === 'manual').map((o) => o.seconds);
  const assisted = observations.filter((o) => o.condition === 'assisted').map((o) => o.seconds);
  const byParticipant = new Map();
  for (const o of observations) {
    if (!byParticipant.has(o.participant)) byParticipant.set(o.participant, {});
    const slot = byParticipant.get(o.participant);
    if (!slot[o.condition]) slot[o.condition] = [];
    slot[o.condition].push(o.seconds);
  }
  const pairedDeltas = [];
  for (const [, slot] of byParticipant) {
    if (slot.manual && slot.assisted) {
      pairedDeltas.push(mean(slot.assisted) - mean(slot.manual));
    }
  }
  return {
    manual: { n: manual.length, median: median(manual), mean: mean(manual) },
    assisted: { n: assisted.length, median: median(assisted), mean: mean(assisted) },
    pairedParticipants: pairedDeltas.length,
    pairedMeanDeltaSeconds: mean(pairedDeltas),
    pairedMedianDeltaSeconds: median(pairedDeltas),
  };
}

/**
 * Complete-match accuracy: fraction of notes where every label matches gold.
 * `notes` is [{noteId, gold: {label: value}, pred: {label: value}}].
 */
export function completeMatchAccuracy(notes) {
  if (!Array.isArray(notes)) throw new TypeError('notes must be an array');
  if (notes.length === 0) return { total: 0, matches: 0, accuracy: 0 };
  let matches = 0;
  for (const n of notes) {
    if (!n || typeof n !== 'object') throw new TypeError('notes entries must be objects');
    if (!n.gold || typeof n.gold !== 'object' || !n.pred || typeof n.pred !== 'object') {
      throw new TypeError('note.gold and note.pred must be objects');
    }
    const keys = new Set([...Object.keys(n.gold), ...Object.keys(n.pred)]);
    let ok = true;
    for (const k of keys) {
      if (n.gold[k] !== n.pred[k]) { ok = false; break; }
    }
    if (ok) matches += 1;
  }
  return { total: notes.length, matches, accuracy: matches / notes.length };
}

/**
 * Krippendorff's alpha for ordinal data.
 * `units` is an array of arrays: each inner array holds the ratings given to
 * one unit by different raters (missing ratings omitted).
 * Implements the standard coincidence-matrix formulation with ordinal metric.
 */
export function krippendorffAlphaOrdinal(units) {
  if (!Array.isArray(units)) throw new TypeError('units must be an array');
  const values = new Set();
  for (const u of units) {
    if (!Array.isArray(u)) throw new TypeError('each unit must be an array of ratings');
    for (const v of u) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new TypeError('ratings must be finite numbers');
      }
      values.add(v);
    }
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length < 2) return { alpha: 1, units: units.length, values: sorted };
  const index = new Map(sorted.map((v, i) => [v, i]));
  const k = sorted.length;
  const coincidence = Array.from({ length: k }, () => new Array(k).fill(0));
  let totalPairs = 0;
  for (const u of units) {
    const m = u.length;
    if (m < 2) continue;
    for (let i = 0; i < m; i += 1) {
      for (let j = 0; j < m; j += 1) {
        if (i === j) continue;
        coincidence[index.get(u[i])][index.get(u[j])] += 1 / (m - 1);
        totalPairs += 1 / (m - 1);
      }
    }
  }
  if (totalPairs === 0) return { alpha: 1, units: units.length, values: sorted };
  const n = sorted.map((_, i) => coincidence[i].reduce((a, b) => a + b, 0));
  const nTotal = n.reduce((a, b) => a + b, 0);
  // Ordinal metric: delta^2(c,k) = (sum_{g=c..k} n_g - (n_c + n_k)/2)^2
  const cumulative = new Array(k).fill(0);
  for (let i = 0; i < k; i += 1) cumulative[i] = (i === 0 ? 0 : cumulative[i - 1]) + n[i];
  const deltaSq = (c, kk) => {
    const lo = Math.min(c, kk);
    const hi = Math.max(c, kk);
    const span = cumulative[hi] - (lo === 0 ? 0 : cumulative[lo - 1]);
    const inner = span - (n[lo] + n[hi]) / 2;
    return inner * inner;
  };
  let observed = 0;
  for (let c = 0; c < k; c += 1) {
    for (let kk = 0; kk < k; kk += 1) {
      observed += coincidence[c][kk] * deltaSq(c, kk);
    }
  }
  observed /= nTotal;
  let expected = 0;
  for (let c = 0; c < k; c += 1) {
    for (let kk = 0; kk < k; kk += 1) {
      expected += n[c] * n[kk] * deltaSq(c, kk);
    }
  }
  expected /= nTotal * nTotal;
  if (expected === 0) return { alpha: 1, units: units.length, values: sorted };
  return { alpha: 1 - observed / expected, units: units.length, values: sorted };
}

/**
 * Audit trail: summarize human edits to model-suggested labels.
 * `edits` is [{label, suggested, final}].
 */
export function editAudit(edits) {
  if (!Array.isArray(edits)) throw new TypeError('edits must be an array');
  const perLabel = new Map();
  let total = 0;
  let changed = 0;
  for (const e of edits) {
    if (!e || typeof e !== 'object') throw new TypeError('edits entries must be objects');
    if (typeof e.label !== 'string') throw new TypeError('edit.label must be a string');
    if (typeof e.suggested !== 'string' || typeof e.final !== 'string') {
      throw new TypeError('edit.suggested and edit.final must be strings');
    }
    total += 1;
    if (!perLabel.has(e.label)) perLabel.set(e.label, { total: 0, changed: 0 });
    const b = perLabel.get(e.label);
    b.total += 1;
    if (e.suggested !== e.final) { b.changed += 1; changed += 1; }
  }
  const out = {};
  for (const [label, b] of [...perLabel].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    out[label] = { total: b.total, changed: b.changed, changeRate: b.total === 0 ? 0 : b.changed / b.total };
  }
  return { total, changed, changeRate: total === 0 ? 0 : changed / total, perLabel: out };
}

/* ------------------------------------------------------------------ */
/* Plugin wiring                                                       */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const driftThreshold = typeof config.driftThreshold === 'number' ? config.driftThreshold : 0.1;

  const state = {
    events: [],
    baselineAgreement: null,
    lastAgreement: null,
    lastDrift: null,
    lastAblation: null,
    lastTiming: null,
    lastAlpha: null,
    lastCompleteMatch: null,
    lastEditAudit: null,
  };

  const service = {
    recordEvent(event) {
      if (!event || typeof event !== 'object') throw new TypeError('event must be an object');
      state.events.push({ type: String(event.type || 'unknown'), at: Date.now() });
      if (state.events.length > 1000) state.events.shift();
    },
    eventCount() { return state.events.length; },
    runAblation(baselinePairs, consensusPairs) {
      state.lastAblation = ablationDelta(baselinePairs, consensusPairs);
      return state.lastAblation;
    },
    recordAgreement(records) {
      const stats = agreementStats(records);
      state.lastAgreement = stats;
      if (state.baselineAgreement === null) state.baselineAgreement = stats;
      state.lastDrift = driftSignal(state.baselineAgreement, stats, driftThreshold);
      return { stats, drift: state.lastDrift };
    },
    freezeBaseline() {
      if (state.lastAgreement === null) throw new Error('no agreement stats recorded yet');
      state.baselineAgreement = state.lastAgreement;
      return state.baselineAgreement;
    },
    recordTiming(observations) {
      state.lastTiming = timingSummary(observations);
      return state.lastTiming;
    },
    recordCompleteMatch(notes) {
      state.lastCompleteMatch = completeMatchAccuracy(notes);
      return state.lastCompleteMatch;
    },
    recordAlpha(units) {
      state.lastAlpha = krippendorffAlphaOrdinal(units);
      return state.lastAlpha;
    },
    recordEdits(edits) {
      state.lastEditAudit = editAudit(edits);
      return state.lastEditAudit;
    },
    snapshot() {
      return {
        eventCount: state.events.length,
        baselineAgreement: state.baselineAgreement,
        lastAgreement: state.lastAgreement,
        lastDrift: state.lastDrift,
        lastAblation: state.lastAblation,
        lastTiming: state.lastTiming,
        lastAlpha: state.lastAlpha,
        lastCompleteMatch: state.lastCompleteMatch,
        lastEditAudit: state.lastEditAudit,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        const type = event && typeof event === 'object' ? String(event.type || 'unknown') : 'unknown';
        state.events.push({ type, at: Date.now() });
        if (state.events.length > 1000) state.events.shift();
      } catch {
        // observation must never break the host session
      }
    });
  }

  return service;
}

export const __internal = {
  PREFIX,
  SERVICE_KEY,
  pluginName: name,
};
