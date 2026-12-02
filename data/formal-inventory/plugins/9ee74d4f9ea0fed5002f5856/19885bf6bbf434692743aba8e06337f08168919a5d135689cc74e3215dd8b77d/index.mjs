// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'med-eval-selfaudit-feedback';
export const inject = [];

const PREFIX = 'medEvalSelfAudit';
const EPS = 1e-12;

function fail(msg) {
  throw new TypeError(msg);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) fail(label + ' must be a non-empty string');
}

function assertFiniteArray(arr, label) {
  if (!Array.isArray(arr) || arr.length === 0) fail(label + ' must be a non-empty array');
  for (let i = 0; i < arr.length; i += 1) {
    if (!isFiniteNumber(arr[i])) fail(label + '[' + i + '] must be a finite number');
  }
}

// ---------------------------------------------------------------------------
// 1. Rank-based (UCell-like) module score over a single cell's expression map.
// Deterministic: rank genes by expression descending, ties broken by gene name.
// ---------------------------------------------------------------------------

export function rankModuleScore(expression, moduleGenes, options = {}) {
  if (!expression || typeof expression !== 'object') fail('expression must be an object');
  if (!Array.isArray(moduleGenes) || moduleGenes.length === 0) fail('moduleGenes must be a non-empty array');
  const maxRank = options.maxRank === undefined ? 1500 : options.maxRank;
  if (!Number.isInteger(maxRank) || maxRank <= 0) fail('maxRank must be a positive integer');

  const genes = Object.keys(expression).filter((g) => isFiniteNumber(expression[g]));
  if (genes.length === 0) fail('expression has no finite numeric entries');
  genes.sort((a, b) => {
    const d = expression[b] - expression[a];
    if (d !== 0) return d;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const rankOf = new Map();
  for (let i = 0; i < genes.length; i += 1) rankOf.set(genes[i], i + 1);

  const present = [];
  for (const g of moduleGenes) {
    if (typeof g !== 'string' || g.length === 0) fail('moduleGenes entries must be non-empty strings');
    if (rankOf.has(g)) present.push(rankOf.get(g));
  }
  if (present.length === 0) return 0;

  const n = genes.length;
  const cap = Math.min(maxRank, n);
  let sum = 0;
  for (const r of present) {
    const clipped = Math.min(r, cap);
    sum += 1 - (clipped - 1) / cap;
  }
  return sum / present.length;
}

// ---------------------------------------------------------------------------
// 2. Donor-stratified threshold from vehicle-control variance.
// ---------------------------------------------------------------------------

export function donorStratifiedThreshold(vehicleScores, options = {}) {
  assertFiniteArray(vehicleScores, 'vehicleScores');
  const k = options.k === undefined ? 1 : options.k;
  if (!isFiniteNumber(k) || k < 0) fail('k must be a non-negative finite number');
  const n = vehicleScores.length;
  const mean = vehicleScores.reduce((a, b) => a + b, 0) / n;
  let ss = 0;
  for (const v of vehicleScores) ss += (v - mean) * (v - mean);
  const sd = n > 1 ? Math.sqrt(ss / (n - 1)) : 0;
  return { mean, sd, threshold: k * sd };
}

// ---------------------------------------------------------------------------
// 3. Per-(compound, module) BETTER/WORSE labelling.
// direction: +1 aged-up module, -1 aged-down module.
// Paper convention (Methods): for an observed module shift delta,
// improvement = -direction * delta. An aged-up module is reversed by a
// negative delta; an aged-down module is rescued by a positive delta.
// beneficial = -direction * delta > threshold  => BETTER, else WORSE.
// ---------------------------------------------------------------------------

export function labelModuleShift(delta, direction, threshold) {
  if (!isFiniteNumber(delta)) fail('delta must be a finite number');
  if (direction !== 1 && direction !== -1) fail('direction must be +1 or -1');
  if (!isFiniteNumber(threshold) || threshold < 0) fail('threshold must be a non-negative finite number');
  const beneficial = -direction * delta;
  return {
    beneficialShift: beneficial,
    label: beneficial > threshold ? 'BETTER' : 'WORSE',
  };
}

// ---------------------------------------------------------------------------
// 4. Scoring rules: equal-weight mean vs balance-constrained min(D, U).
// D = mean improvement over aged-down modules, U = mean improvement over aged-up.
// ---------------------------------------------------------------------------

export function equalWeightScore(downImprovements, upImprovements) {
  assertFiniteArray(downImprovements, 'downImprovements');
  assertFiniteArray(upImprovements, 'upImprovements');
  const D = downImprovements.reduce((a, b) => a + b, 0) / downImprovements.length;
  const U = upImprovements.reduce((a, b) => a + b, 0) / upImprovements.length;
  return { D, U, score: 0.5 * (D + U) };
}

export function balanceConstrainedScore(downImprovements, upImprovements) {
  assertFiniteArray(downImprovements, 'downImprovements');
  assertFiniteArray(upImprovements, 'upImprovements');
  const D = downImprovements.reduce((a, b) => a + b, 0) / downImprovements.length;
  const U = upImprovements.reduce((a, b) => a + b, 0) / upImprovements.length;
  return { D, U, score: Math.min(D, U) };
}

// ---------------------------------------------------------------------------
// 5. Analyzer: detect directional asymmetry between aged-down and aged-up
//    reversibility across a response matrix.
//    rows: [{ compound, module, direction, delta }]
// ---------------------------------------------------------------------------

export function analyzeDirectionalAsymmetry(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) fail('rows must be a non-empty array');
  const minPerDirection = options.minPerDirection === undefined ? 1 : options.minPerDirection;
  if (!Number.isInteger(minPerDirection) || minPerDirection < 1) fail('minPerDirection must be a positive integer');

  const down = [];
  const up = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') fail('rows entries must be objects');
    assertNonEmptyString(row.compound, 'row.compound');
    assertNonEmptyString(row.module, 'row.module');
    if (row.direction !== 1 && row.direction !== -1) fail('row.direction must be +1 or -1');
    if (!isFiniteNumber(row.delta)) fail('row.delta must be a finite number');
    // Paper convention: improvement is the shift against the aging direction.
    const beneficial = -row.direction * row.delta;
    if (row.direction === -1) down.push(beneficial);
    else up.push(beneficial);
  }
  if (down.length < minPerDirection || up.length < minPerDirection) {
    return {
      status: 'insufficient-evidence',
      downCount: down.length,
      upCount: up.length,
      mismatch: false,
      findings: [],
    };
  }

  const meanDown = down.reduce((a, b) => a + b, 0) / down.length;
  const meanUp = up.reduce((a, b) => a + b, 0) / up.length;
  const gap = meanDown - meanUp;
  const relGap = Math.abs(gap) / Math.max(Math.abs(meanDown), Math.abs(meanUp), EPS);
  const minRelGap = options.minRelativeGap === undefined ? 0.25 : options.minRelativeGap;
  if (!isFiniteNumber(minRelGap) || minRelGap < 0) fail('minRelativeGap must be a non-negative finite number');

  const mismatch = gap > 0 && relGap >= minRelGap;
  const findings = [];
  if (mismatch) {
    findings.push({
      id: 'asymmetric-reversibility',
      statement:
        'aged-down modules are more reversible than aged-up modules (mean beneficial shift ' +
        meanDown.toFixed(4) + ' vs ' + meanUp.toFixed(4) + ')',
      meanDown,
      meanUp,
      relativeGap: relGap,
      downCount: down.length,
      upCount: up.length,
    });
    findings.push({
      id: 'equal-weight-direction-blind',
      statement:
        'an equal-weight additive rule cannot distinguish a direction specialist from a balanced multi-axis compound',
      meanDown,
      meanUp,
    });
  }

  return {
    status: mismatch ? 'mismatch-detected' : 'consistent',
    downCount: down.length,
    upCount: up.length,
    meanDown,
    meanUp,
    relativeGap: relGap,
    mismatch,
    findings,
  };
}

// ---------------------------------------------------------------------------
// 6. Planner: propose a replacement scoring rule from Analyzer findings.
// ---------------------------------------------------------------------------

export function proposeScoringRule(analysis, currentRule = 'equal-weight-mean') {
  if (!analysis || typeof analysis !== 'object') fail('analysis must be an object');
  if (currentRule !== 'equal-weight-mean' && currentRule !== 'balance-constrained-min') {
    fail('currentRule must be equal-weight-mean or balance-constrained-min');
  }
  if (analysis.status === 'insufficient-evidence') {
    return {
      status: 'no-proposal',
      reason: 'insufficient evidence to justify a rule change',
      proposedRule: currentRule,
      citations: [],
    };
  }
  if (!analysis.mismatch) {
    return {
      status: 'no-proposal',
      reason: 'no structural mismatch between current rule and observed data',
      proposedRule: currentRule,
      citations: [],
    };
  }
  const citations = (analysis.findings || []).map((f) => f.id);
  return {
    status: 'proposed',
    proposedRule: 'balance-constrained-min',
    rationale:
      'replace the equal-weight mean with min(D, U) so that direction specialists are penalised and multi-axis compounds are surfaced',
    citations,
  };
}

// ---------------------------------------------------------------------------
// 7. Auditor: every substantive element of the proposal must cite a finding
//    the Analyzer actually surfaced.
// ---------------------------------------------------------------------------

export function auditProposal(proposal, analysis) {
  if (!proposal || typeof proposal !== 'object') fail('proposal must be an object');
  if (!analysis || typeof analysis !== 'object') fail('analysis must be an object');
  if (proposal.status !== 'proposed') {
    return { verdict: 'not-applicable', reason: 'no proposal to audit', ungrounded: [] };
  }
  const surfaced = new Set((analysis.findings || []).map((f) => f.id));
  const citations = Array.isArray(proposal.citations) ? proposal.citations : [];
  const ungrounded = citations.filter((c) => !surfaced.has(c));
  if (citations.length === 0) {
    return {
      verdict: 'returned',
      reason: 'proposal cites no Analyzer finding',
      ungrounded: [],
    };
  }
  if (ungrounded.length > 0) {
    return {
      verdict: 'returned',
      reason: 'proposal cites findings the Analyzer did not surface: ' + ungrounded.join(', '),
      ungrounded,
    };
  }
  if (typeof proposal.rationale !== 'string' || proposal.rationale.length === 0) {
    return { verdict: 'returned', reason: 'proposal has no rationale', ungrounded: [] };
  }
  return { verdict: 'approved', reason: 'all cited findings were surfaced by the Analyzer', ungrounded: [] };
}

// ---------------------------------------------------------------------------
// 8. Independent validation gate: a revised rule is only locked when it beats
//    the incumbent on an independent compound set against functional readouts.
// ---------------------------------------------------------------------------

export function validateRuleOnIndependentSet(incumbent, candidate, functionalReadout) {
  assertFiniteArray(incumbent, 'incumbent');
  assertFiniteArray(candidate, 'candidate');
  assertFiniteArray(functionalReadout, 'functionalReadout');
  if (incumbent.length !== candidate.length || candidate.length !== functionalReadout.length) {
    fail('incumbent, candidate and functionalReadout must have equal length');
  }
  if (incumbent.length < 3) fail('at least 3 compounds are required for validation');

  const rhoIncumbent = spearman(incumbent, functionalReadout);
  const rhoCandidate = spearman(candidate, functionalReadout);
  const locked = rhoCandidate > rhoIncumbent;
  return {
    locked,
    rhoIncumbent,
    rhoCandidate,
    delta: rhoCandidate - rhoIncumbent,
    n: incumbent.length,
  };
}

function rankAverage(values) {
  const idx = values.map((v, i) => ({ v, i }));
  idx.sort((a, b) => (a.v === b.v ? a.i - b.i : a.v - b.v));
  const ranks = new Array(values.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[idx[k].i] = avg;
    i = j + 1;
  }
  return ranks;
}

export function spearman(a, b) {
  assertFiniteArray(a, 'a');
  assertFiniteArray(b, 'b');
  if (a.length !== b.length) fail('a and b must have equal length');
  if (a.length < 2) fail('at least 2 observations are required');
  const ra = rankAverage(a);
  const rb = rankAverage(b);
  const n = ra.length;
  const ma = ra.reduce((x, y) => x + y, 0) / n;
  const mb = rb.reduce((x, y) => x + y, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i += 1) {
    const x = ra[i] - ma;
    const y = rb[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  if (da <= EPS || db <= EPS) return 0;
  return num / Math.sqrt(da * db);
}

// ---------------------------------------------------------------------------
// 9. Predictor calibration: per-confidence-bin precision with Wilson intervals.
// ---------------------------------------------------------------------------

export function wilsonInterval(successes, total, z = 1.959963984540054) {
  if (!Number.isInteger(successes) || successes < 0) fail('successes must be a non-negative integer');
  if (!Number.isInteger(total) || total <= 0) fail('total must be a positive integer');
  if (successes > total) fail('successes cannot exceed total');
  if (!isFiniteNumber(z) || z <= 0) fail('z must be a positive finite number');
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const centre = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    p,
    low: Math.max(0, centre - half),
    high: Math.min(1, centre + half),
  };
}

export function calibrationByConfidence(calls, options = {}) {
  if (!Array.isArray(calls) || calls.length === 0) fail('calls must be a non-empty array');
  const bins = options.bins === undefined ? 5 : options.bins;
  if (!Number.isInteger(bins) || bins < 1) fail('bins must be a positive integer');
  const maxConfidence = options.maxConfidence === undefined ? 10 : options.maxConfidence;
  if (!isFiniteNumber(maxConfidence) || maxConfidence <= 0) fail('maxConfidence must be a positive finite number');

  const width = maxConfidence / bins;
  const table = [];
  for (let b = 0; b < bins; b += 1) {
    table.push({ bin: b, low: b * width, high: (b + 1) * width, total: 0, correct: 0, precision: null, wilson: null });
  }
  for (const call of calls) {
    if (!call || typeof call !== 'object') fail('calls entries must be objects');
    if (!isFiniteNumber(call.confidence) || call.confidence < 0 || call.confidence > maxConfidence) {
      fail('call.confidence must be a finite number in [0, maxConfidence]');
    }
    if (typeof call.correct !== 'boolean') fail('call.correct must be a boolean');
    let b = Math.floor(call.confidence / width);
    if (b >= bins) b = bins - 1;
    table[b].total += 1;
    if (call.correct) table[b].correct += 1;
  }
  for (const row of table) {
    if (row.total > 0) {
      const w = wilsonInterval(row.correct, row.total);
      row.precision = w.p;
      row.wilson = { low: w.low, high: w.high };
    }
  }
  const populated = table.filter((r) => r.total > 0);
  let monotone = true;
  for (let i = 1; i < populated.length; i += 1) {
    if (populated[i].precision + EPS < populated[i - 1].precision) monotone = false;
  }
  return { bins: table, monotone, populatedBins: populated.length };
}

// ---------------------------------------------------------------------------
// 10. Module-level macro-F1 and MCC over BETTER/WORSE calls.
// ---------------------------------------------------------------------------

export function confusionCounts(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) fail('pairs must be a non-empty array');
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const p of pairs) {
    if (!p || typeof p !== 'object') fail('pairs entries must be objects');
    if (p.truth !== 'BETTER' && p.truth !== 'WORSE') fail('p.truth must be BETTER or WORSE');
    if (p.predicted !== 'BETTER' && p.predicted !== 'WORSE') fail('p.predicted must be BETTER or WORSE');
    if (p.truth === 'BETTER' && p.predicted === 'BETTER') tp += 1;
    else if (p.truth === 'WORSE' && p.predicted === 'BETTER') fp += 1;
    else if (p.truth === 'WORSE' && p.predicted === 'WORSE') tn += 1;
    else fn += 1;
  }
  return { tp, fp, tn, fn };
}

export function macroF1(pairs) {
  const { tp, fp, tn, fn } = confusionCounts(pairs);
  const f1Better = tp + fp + fn === 0 ? 0 : (2 * tp) / (2 * tp + fp + fn);
  const f1Worse = tn + fn + fp === 0 ? 0 : (2 * tn) / (2 * tn + fn + fp);
  return { f1Better, f1Worse, macroF1: 0.5 * (f1Better + f1Worse) };
}

export function matthewsCorrelation(pairs) {
  const { tp, fp, tn, fn } = confusionCounts(pairs);
  const denom = Math.sqrt((tp + fp) * (tp + fn) * (tn + fp) * (tn + fn));
  if (denom <= EPS) return 0;
  return (tp * tn - fp * fn) / denom;
}

// ---------------------------------------------------------------------------
// 11. Full round evaluation: labels -> analysis -> proposal -> audit -> gate.
// ---------------------------------------------------------------------------

// Optional donor-stratified labelling step of the round: every response-matrix
// row is labelled BETTER/WORSE against the vehicle-derived threshold of its own
// donor. Rows from donors without vehicle controls are reported as unlabelled
// rather than silently reusing another donor's threshold.
export function labelResponseMatrix(rows, vehicleControls, options = {}) {
  if (!Array.isArray(rows) || rows.length === 0) fail('rows must be a non-empty array');
  if (!vehicleControls || typeof vehicleControls !== 'object' || Array.isArray(vehicleControls)) {
    fail('vehicleControls must be an object mapping donor to vehicle module scores');
  }
  const k = options.k === undefined ? 1 : options.k;
  const thresholds = {};
  for (const donor of Object.keys(vehicleControls)) {
    thresholds[donor] = donorStratifiedThreshold(vehicleControls[donor], { k });
  }
  const labels = [];
  const unlabelled = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') fail('rows entries must be objects');
    if (row.direction !== 1 && row.direction !== -1) fail('row.direction must be +1 or -1');
    if (!isFiniteNumber(row.delta)) fail('row.delta must be a finite number');
    const donor = typeof row.donor === 'string' && row.donor.length > 0 ? row.donor : null;
    const threshold = donor !== null && Object.prototype.hasOwnProperty.call(thresholds, donor)
      ? thresholds[donor]
      : null;
    if (threshold === null) {
      unlabelled.push({ compound: row.compound, donor, module: row.module, reason: 'no vehicle control for donor' });
      continue;
    }
    const labelled = labelModuleShift(row.delta, row.direction, threshold.threshold);
    labels.push({
      compound: row.compound,
      donor,
      module: row.module,
      direction: row.direction,
      delta: row.delta,
      threshold: threshold.threshold,
      beneficialShift: labelled.beneficialShift,
      label: labelled.label,
    });
  }
  return { labels, thresholds, unlabelled };
}

export function evaluateRound(input) {
  if (!input || typeof input !== 'object') fail('input must be an object');
  const rows = input.rows;
  const analysis = analyzeDirectionalAsymmetry(rows, input.analysisOptions || {});
  const proposal = proposeScoringRule(analysis, input.currentRule || 'equal-weight-mean');
  const audit = auditProposal(proposal, analysis);
  let validation = null;
  if (audit.verdict === 'approved' && input.independentSet) {
    validation = validateRuleOnIndependentSet(
      input.independentSet.incumbent,
      input.independentSet.candidate,
      input.independentSet.functionalReadout,
    );
  }
  const labelling = input.vehicleControls
    ? labelResponseMatrix(rows, input.vehicleControls, input.labelOptions || {})
    : null;
  const locked = Boolean(validation && validation.locked);
  return {
    analysis,
    proposal,
    audit,
    validation,
    locked,
    activeRule: locked ? 'balance-constrained-min' : input.currentRule || 'equal-weight-mean',
    labels: labelling ? labelling.labels : null,
    labelThresholds: labelling ? labelling.thresholds : null,
    unlabelledRows: labelling ? labelling.unlabelled : null,
  };
}

// ---------------------------------------------------------------------------
// 12. DSH plugin wiring: observe real session events, expose a read-only
//     evaluation service under a plugin-unique name.
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx must be an object');
  const serviceName = PREFIX + 'Service';
  const state = {
    sessions: new Map(),
    rounds: [],
    lastEvaluation: null,
  };

  function sessionRecord(session) {
    const id = session && session.id ? String(session.id) : 'unknown';
    let rec = state.sessions.get(id);
    if (!rec) {
      rec = { id, events: 0, lastEventType: null, startedAt: Date.now() };
      state.sessions.set(id, rec);
    }
    return rec;
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const rec = sessionRecord(session);
      rec.events += 1;
      rec.lastEventType = event && event.type ? String(event.type) : null;
    });
  }

  const service = {
    name: serviceName,
    evaluateRound(input) {
      const result = evaluateRound(input);
      state.lastEvaluation = result;
      state.rounds.push({
        at: Date.now(),
        status: result.analysis.status,
        verdict: result.audit.verdict,
        locked: result.locked,
        activeRule: result.activeRule,
      });
      return result;
    },
    analyzeDirectionalAsymmetry,
    proposeScoringRule,
    auditProposal,
    validateRuleOnIndependentSet,
    calibrationByConfidence,
    macroF1,
    matthewsCorrelation,
    labelModuleShift,
    rankModuleScore,
    donorStratifiedThreshold,
    equalWeightScore,
    balanceConstrainedScore,
    spearman,
    wilsonInterval,
    snapshot() {
      return {
        sessions: Array.from(state.sessions.values()).map((r) => ({ ...r })),
        rounds: state.rounds.slice(),
        lastEvaluation: state.lastEvaluation,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }
  return service;
}

export default { name, inject, apply };
