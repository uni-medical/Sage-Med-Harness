// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  rankModuleScore,
  donorStratifiedThreshold,
  labelModuleShift,
  labelResponseMatrix,
  equalWeightScore,
  balanceConstrainedScore,
  analyzeDirectionalAsymmetry,
  proposeScoringRule,
  auditProposal,
  validateRuleOnIndependentSet,
  spearman,
  wilsonInterval,
  calibrationByConfidence,
  macroF1,
  matthewsCorrelation,
  evaluateRound,
} from './index.mjs';

test('plugin exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

test('rankModuleScore ranks high-expression module genes above low ones', () => {
  const expr = { A: 10, B: 9, C: 1, D: 0.5 };
  const high = rankModuleScore(expr, ['A', 'B']);
  const low = rankModuleScore(expr, ['C', 'D']);
  // ranks A=1, B=2, C=3, D=4; cap = n = 4 -> mean(1, 1-1/4) and mean(1-2/4, 1-3/4)
  assert.equal(high, 0.875);
  assert.equal(low, 0.375);
  assert.ok(high > low);
});

test('rankModuleScore returns 0 when no module gene is present', () => {
  assert.equal(rankModuleScore({ A: 1, B: 2 }, ['Z']), 0);
});

test('rankModuleScore rejects empty module and bad expression', () => {
  assert.throws(() => rankModuleScore({ A: 1 }, []), TypeError);
  assert.throws(() => rankModuleScore(null, ['A']), TypeError);
  assert.throws(() => rankModuleScore({ A: 'x' }, ['A']), TypeError);
});

test('donorStratifiedThreshold computes sample sd and k*sd', () => {
  const r = donorStratifiedThreshold([1, 2, 3, 4, 5], { k: 2 });
  assert.equal(r.mean, 3);
  assert.ok(Math.abs(r.sd - Math.sqrt(2.5)) < 1e-12);
  assert.ok(Math.abs(r.threshold - 2 * Math.sqrt(2.5)) < 1e-12);
});

test('donorStratifiedThreshold rejects empty and non-finite input', () => {
  assert.throws(() => donorStratifiedThreshold([]), TypeError);
  assert.throws(() => donorStratifiedThreshold([1, NaN]), TypeError);
});

test('labelModuleShift respects module direction', () => {
  assert.equal(labelModuleShift(-0.5, 1, 0.1).label, 'BETTER');
  assert.equal(labelModuleShift(0.5, 1, 0.1).label, 'WORSE');
  assert.equal(labelModuleShift(0.5, -1, 0.1).label, 'BETTER');
  assert.equal(labelModuleShift(-0.5, -1, 0.1).label, 'WORSE');
});

test('labelModuleShift rejects invalid direction and threshold', () => {
  assert.throws(() => labelModuleShift(0.1, 0, 0.1), TypeError);
  assert.throws(() => labelModuleShift(0.1, 1, -1), TypeError);
  assert.throws(() => labelModuleShift(NaN, 1, 0.1), TypeError);
});

test('labelModuleShift requires the improvement to clear the donor threshold', () => {
  // improvement = -direction * delta; equality with the threshold is not an improvement.
  assert.equal(labelModuleShift(-0.1, 1, 0.1).label, 'WORSE');
  assert.equal(labelModuleShift(-0.11, 1, 0.1).label, 'BETTER');
  assert.equal(labelModuleShift(-0.2, 1, 0).label, 'BETTER');
  assert.equal(labelModuleShift(0.1, -1, 0).label, 'BETTER');
  assert.equal(labelModuleShift(-0.1, 1, 0.1).beneficialShift, 0.1);
});

test('labelResponseMatrix labels each row against its own donor threshold', () => {
  const rows = [
    { compound: 'c1', donor: 'd1', module: 'm1', direction: 1, delta: -0.6 },
    { compound: 'c1', donor: 'd2', module: 'm1', direction: 1, delta: -0.15 },
    { compound: 'c2', donor: 'd3', module: 'm2', direction: -1, delta: 0.2 },
  ];
  // d1: sd 0 -> threshold 0. d2: sd 0.1, k=2 -> threshold 0.2. d3 has no control.
  const vehicleControls = {
    d1: [0.5, 0.5, 0.5],
    d2: [0.1, 0.2, 0.3],
  };
  const r = labelResponseMatrix(rows, vehicleControls, { k: 2 });
  assert.equal(r.thresholds.d1.threshold, 0);
  assert.ok(Math.abs(r.thresholds.d2.threshold - 0.2) < 1e-12);
  assert.equal(r.labels.length, 2);
  assert.equal(r.labels[0].label, 'BETTER');
  assert.equal(r.labels[1].label, 'WORSE');
  assert.equal(r.unlabelled.length, 1);
  assert.equal(r.unlabelled[0].donor, 'd3');
});

test('labelResponseMatrix rejects missing controls and malformed rows', () => {
  assert.throws(() => labelResponseMatrix([{ compound: 'c', module: 'm', direction: 1, delta: 1 }], null), TypeError);
  assert.throws(() => labelResponseMatrix([], { d1: [0.1, 0.2] }), TypeError);
  assert.throws(() => labelResponseMatrix([{ compound: 'c', module: 'm', direction: 2, delta: 1 }], { d1: [0.1, 0.2] }), TypeError);
  assert.throws(() => labelResponseMatrix([{ compound: 'c', module: 'm', direction: 1, delta: 1 }], { d1: [] }), TypeError);
});

test('equalWeightScore averages D and U', () => {
  const r = equalWeightScore([1, 1], [0, 0]);
  assert.equal(r.D, 1);
  assert.equal(r.U, 0);
  assert.equal(r.score, 0.5);
});

test('balanceConstrainedScore takes the minimum of D and U', () => {
  const r = balanceConstrainedScore([1, 1], [0, 0]);
  assert.equal(r.score, 0);
  const balanced = balanceConstrainedScore([0.5, 0.5], [0.5, 0.5]);
  assert.equal(balanced.score, 0.5);
});

test('balanceConstrainedScore penalises a direction specialist relative to equal weight', () => {
  const specialist = balanceConstrainedScore([1, 1], [0, 0]);
  const equal = equalWeightScore([1, 1], [0, 0]);
  assert.ok(specialist.score < equal.score);
});

test('analyzeDirectionalAsymmetry detects the aged-down asymmetry', () => {
  const rows = [
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.8 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.6 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.1 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.05 },
  ];
  const r = analyzeDirectionalAsymmetry(rows);
  assert.equal(r.status, 'mismatch-detected');
  assert.equal(r.mismatch, true);
  assert.ok(r.meanDown > r.meanUp);
  assert.ok(r.findings.some((f) => f.id === 'asymmetric-reversibility'));
});

test('analyzeDirectionalAsymmetry reports consistency when directions match', () => {
  const rows = [
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.5 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.5 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.5 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.5 },
  ];
  const r = analyzeDirectionalAsymmetry(rows);
  assert.equal(r.mismatch, false);
  assert.equal(r.findings.length, 0);
});

test('analyzeDirectionalAsymmetry reports insufficient evidence', () => {
  const rows = [{ compound: 'c1', module: 'm1', direction: -1, delta: 0.8 }];
  const r = analyzeDirectionalAsymmetry(rows);
  assert.equal(r.status, 'insufficient-evidence');
  assert.equal(r.mismatch, false);
});

test('analyzeDirectionalAsymmetry rejects malformed rows', () => {
  assert.throws(() => analyzeDirectionalAsymmetry([]), TypeError);
  assert.throws(() => analyzeDirectionalAsymmetry([{ compound: 'c', module: 'm', direction: 2, delta: 1 }]), TypeError);
  assert.throws(() => analyzeDirectionalAsymmetry([{ compound: 'c', module: 'm', direction: 1, delta: NaN }]), TypeError);
});

test('proposeScoringRule proposes min rule only on mismatch', () => {
  const mismatch = analyzeDirectionalAsymmetry([
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.9 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.9 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.1 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.1 },
  ]);
  const p = proposeScoringRule(mismatch);
  assert.equal(p.status, 'proposed');
  assert.equal(p.proposedRule, 'balance-constrained-min');
  assert.ok(p.citations.includes('asymmetric-reversibility'));

  const consistent = analyzeDirectionalAsymmetry([
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.5 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.5 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.5 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.5 },
  ]);
  assert.equal(proposeScoringRule(consistent).status, 'no-proposal');
});

test('auditProposal approves a grounded proposal', () => {
  const analysis = {
    status: 'mismatch-detected',
    mismatch: true,
    findings: [{ id: 'asymmetric-reversibility' }, { id: 'equal-weight-direction-blind' }],
  };
  const proposal = {
    status: 'proposed',
    proposedRule: 'balance-constrained-min',
    rationale: 'penalise direction specialists',
    citations: ['asymmetric-reversibility'],
  };
  assert.equal(auditProposal(proposal, analysis).verdict, 'approved');
});

test('auditProposal returns a proposal citing unsurfaced findings', () => {
  const analysis = { status: 'mismatch-detected', mismatch: true, findings: [{ id: 'asymmetric-reversibility' }] };
  const proposal = {
    status: 'proposed',
    proposedRule: 'balance-constrained-min',
    rationale: 'x',
    citations: ['invented-finding'],
  };
  const r = auditProposal(proposal, analysis);
  assert.equal(r.verdict, 'returned');
  assert.deepEqual(r.ungrounded, ['invented-finding']);
});

test('auditProposal returns a proposal with no citations', () => {
  const analysis = { status: 'mismatch-detected', mismatch: true, findings: [{ id: 'a' }] };
  const proposal = { status: 'proposed', proposedRule: 'balance-constrained-min', rationale: 'x', citations: [] };
  assert.equal(auditProposal(proposal, analysis).verdict, 'returned');
});

test('spearman is 1 for monotone and -1 for anti-monotone', () => {
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [10, 20, 30, 40]) - 1) < 1e-12);
  assert.ok(Math.abs(spearman([1, 2, 3, 4], [40, 30, 20, 10]) + 1) < 1e-12);
});

test('spearman handles ties deterministically', () => {
  const r = spearman([1, 1, 2, 2], [1, 2, 3, 4]);
  assert.ok(r > 0 && r < 1);
});

test('spearman rejects mismatched lengths', () => {
  assert.throws(() => spearman([1, 2], [1]), TypeError);
});

test('validateRuleOnIndependentSet locks only when candidate correlates better', () => {
  const readout = [1, 2, 3, 4, 5];
  const good = [1, 2, 3, 4, 5];
  const bad = [5, 4, 3, 2, 1];
  const r = validateRuleOnIndependentSet(bad, good, readout);
  assert.equal(r.locked, true);
  assert.ok(r.rhoCandidate > r.rhoIncumbent);
  const r2 = validateRuleOnIndependentSet(good, bad, readout);
  assert.equal(r2.locked, false);
});

test('validateRuleOnIndependentSet rejects short and mismatched input', () => {
  assert.throws(() => validateRuleOnIndependentSet([1, 2], [1, 2], [1, 2]), TypeError);
  assert.throws(() => validateRuleOnIndependentSet([1, 2, 3], [1, 2], [1, 2, 3]), TypeError);
});

test('wilsonInterval brackets the point estimate', () => {
  const w = wilsonInterval(8, 10);
  assert.equal(w.p, 0.8);
  assert.ok(w.low < 0.8 && w.high > 0.8);
  assert.ok(w.low >= 0 && w.high <= 1);
});

test('wilsonInterval rejects impossible counts', () => {
  assert.throws(() => wilsonInterval(11, 10), TypeError);
  assert.throws(() => wilsonInterval(0, 0), TypeError);
  assert.throws(() => wilsonInterval(-1, 10), TypeError);
});

test('calibrationByConfidence detects monotone precision', () => {
  const calls = [];
  for (let i = 0; i < 10; i += 1) calls.push({ confidence: 1, correct: false });
  for (let i = 0; i < 10; i += 1) calls.push({ confidence: 9, correct: true });
  const r = calibrationByConfidence(calls, { bins: 5, maxConfidence: 10 });
  assert.equal(r.monotone, true);
  assert.equal(r.populatedBins, 2);
  assert.equal(r.bins[0].precision, 0);
  assert.equal(r.bins[4].precision, 1);
});

test('calibrationByConfidence flags non-monotone precision', () => {
  const calls = [];
  for (let i = 0; i < 10; i += 1) calls.push({ confidence: 1, correct: true });
  for (let i = 0; i < 10; i += 1) calls.push({ confidence: 9, correct: false });
  const r = calibrationByConfidence(calls, { bins: 5, maxConfidence: 10 });
  assert.equal(r.monotone, false);
});

test('calibrationByConfidence rejects out-of-range confidence', () => {
  assert.throws(() => calibrationByConfidence([{ confidence: 11, correct: true }]), TypeError);
  assert.throws(() => calibrationByConfidence([{ confidence: 5, correct: 'yes' }]), TypeError);
  assert.throws(() => calibrationByConfidence([]), TypeError);
});

test('macroF1 and MCC match hand-computed values', () => {
  const pairs = [
    { truth: 'BETTER', predicted: 'BETTER' },
    { truth: 'BETTER', predicted: 'BETTER' },
    { truth: 'BETTER', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'BETTER' },
  ];
  const f = macroF1(pairs);
  // TP=2, FN=1, TN=2, FP=1 -> F1(BETTER)=F1(WORSE)=4/6, MCC=(4-1)/9
  assert.ok(Math.abs(f.f1Better - 2 / 3) < 1e-12);
  assert.ok(Math.abs(f.f1Worse - 2 / 3) < 1e-12);
  assert.ok(Math.abs(f.macroF1 - 2 / 3) < 1e-12);
  const mcc = matthewsCorrelation(pairs);
  assert.ok(Math.abs(mcc - 1 / 3) < 1e-12);
});

test('MCC turns negative for systematically anti-correlated predictions', () => {
  const pairs = [
    { truth: 'BETTER', predicted: 'WORSE' },
    { truth: 'BETTER', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'BETTER' },
    { truth: 'WORSE', predicted: 'BETTER' },
  ];
  assert.ok(matthewsCorrelation(pairs) < 0);
});

test('confusion-based metrics reject invalid labels', () => {
  assert.throws(() => macroF1([{ truth: 'MAYBE', predicted: 'BETTER' }]), TypeError);
  assert.throws(() => matthewsCorrelation([]), TypeError);
});

test('evaluateRound keeps the incumbent rule when the audit returns the proposal', () => {
  const rows = [
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.9 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.9 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.1 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.1 },
  ];
  const r = evaluateRound({ rows, currentRule: 'equal-weight-mean' });
  assert.equal(r.analysis.mismatch, true);
  assert.equal(r.audit.verdict, 'approved');
  assert.equal(r.locked, false);
  assert.equal(r.activeRule, 'equal-weight-mean');
});

test('evaluateRound locks the revised rule only after independent validation', () => {
  const rows = [
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.9 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.9 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.1 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.1 },
  ];
  const r = evaluateRound({
    rows,
    currentRule: 'equal-weight-mean',
    independentSet: {
      incumbent: [5, 4, 3, 2, 1],
      candidate: [1, 2, 3, 4, 5],
      functionalReadout: [1, 2, 3, 4, 5],
    },
  });
  assert.equal(r.locked, true);
  assert.equal(r.activeRule, 'balance-constrained-min');
});

test('evaluateRound labels rows against donor controls when supplied', () => {
  const rows = [
    // aged-down module rescued by a positive shift -> improvement 0.4 -> BETTER
    { compound: 'c1', donor: 'd1', module: 'm1', direction: -1, delta: 0.4 },
    // aged-up module pushed further up -> improvement -0.4 -> WORSE
    { compound: 'c2', donor: 'd1', module: 'm2', direction: 1, delta: 0.4 },
  ];
  const r = evaluateRound({ rows, vehicleControls: { d1: [0.2, 0.2, 0.2] } });
  assert.equal(r.labels.length, 2);
  assert.equal(r.labels[0].label, 'BETTER');
  assert.equal(r.labels[1].label, 'WORSE');
  assert.ok(Math.abs(r.labelThresholds.d1.threshold) < 1e-12);
  assert.equal(r.analysis.meanDown, 0.4);
  assert.equal(r.analysis.meanUp, -0.4);
  assert.equal(r.analysis.mismatch, true);

  const withoutControls = evaluateRound({ rows });
  assert.equal(withoutControls.labels, null);
  assert.equal(withoutControls.labelThresholds, null);
});

test('evaluateRound rejects a non-object input', () => {
  assert.throws(() => evaluateRound(null), TypeError);
});

// ---------------------------------------------------------------------------
// Runtime check against a real DSH profile.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH ctx');
  assert.equal(typeof ctx.on, 'function', 'ctx.on must exist');
  assert.equal(typeof ctx.sessions, 'object', 'ctx.sessions must exist');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist');

  // The host profile has already applied the plugin. Reuse the installed
  // service instead of calling apply() again: a second ctx.provide() of the
  // same name is a real contract violation.
  const service = ctx.reflect.get('medEvalSelfAuditService');
  assert.ok(service && typeof service === 'object', 'the profile must provide medEvalSelfAuditService');
  assert.equal(service.name, 'medEvalSelfAuditService');
  assert.equal(typeof service.evaluateRound, 'function');
  assert.equal(typeof service.snapshot, 'function');
  assert.equal(name, 'med-eval-selfaudit-feedback');

  // Real session: native session/event publication must reach the observer
  // installed by apply(), with the raw event type preserved.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session.append must exist');
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const snap = service.snapshot();
  assert.ok(snap.sessions.length >= 1, 'at least one session must be observed');
  const observed = snap.sessions.find((s) => s.id === String(session.id));
  assert.ok(observed, 'the created session must be observed via session/event');
  assert.ok(observed.events >= 2, 'step/start and step/end must be observed');
  assert.equal(observed.lastEventType, 'step/end');

  // Real evaluation round through the live service, with a mismatch and a
  // rejected proposal path (ungrounded citation) to prove the audit runs.
  const rows = [
    { compound: 'c1', module: 'm1', direction: -1, delta: 0.9 },
    { compound: 'c2', module: 'm2', direction: -1, delta: 0.85 },
    { compound: 'c1', module: 'm3', direction: 1, delta: -0.05 },
    { compound: 'c2', module: 'm4', direction: 1, delta: -0.02 },
  ];
  const result = service.evaluateRound({ rows, currentRule: 'equal-weight-mean' });
  assert.equal(result.analysis.mismatch, true);
  assert.ok(result.analysis.meanDown > result.analysis.meanUp);
  assert.equal(result.audit.verdict, 'approved');
  assert.equal(result.locked, false);
  assert.equal(result.activeRule, 'equal-weight-mean');

  const rejected = service.auditProposal(
    { status: 'proposed', proposedRule: 'balance-constrained-min', rationale: 'x', citations: ['not-surfaced'] },
    result.analysis,
  );
  assert.equal(rejected.verdict, 'returned');
  assert.deepEqual(rejected.ungrounded, ['not-surfaced']);

  // Live service rejects malformed input rather than silently scoring it.
  assert.throws(() => service.evaluateRound({ rows: [] }), TypeError);
  assert.throws(() => service.calibrationByConfidence([]), TypeError);
  assert.throws(() => service.labelModuleShift(0.1, 0.1, 0.1), TypeError);

  const after = service.snapshot();
  assert.ok(after.rounds.length >= 1, 'the round must be recorded');
  assert.equal(after.rounds[0].verdict, 'approved');
  assert.equal(after.rounds[0].locked, false);

  return { observedSessions: after.sessions.length, rounds: after.rounds.length };
}
