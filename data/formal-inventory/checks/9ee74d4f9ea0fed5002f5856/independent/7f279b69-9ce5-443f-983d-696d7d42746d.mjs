// LOCKED: false
/**
 * Independent acceptance for dsh-plugin:user/added/07166d67e1af9164a5c6cf13.
 *
 * The checks below call only the installed service through ctx.reflect.get; they do not
 * import the old source, copy its self-test, or inspect the plugin directory. Expected
 * values are hand-computed from the paper's direction convention:
 *   aged-up module (direction +1): a beneficial shift is -delta;
 *   aged-down module (direction -1): a beneficial shift is +delta;
 *   the target is 1[direction * (-delta) > threshold].
 * In particular, this means a negative delta for an aged-up module is BETTER, while the
 * current implementation's "direction * delta" convention is inverted.
 */

const SERVICE = 'medEvalSelfAuditService';
const ROUNDING = 1e-9;

/** Run one check and keep all failures so the repairer sees every failing mechanism at once. */
function makeChecker(assert) {
  const failures = [];
  const check = async (name, fn) => {
    try {
      await fn();
    } catch (error) {
      failures.push(name + ': ' + (error && error.message ? error.message : String(error)));
    }
  };
  const approx = (actual, expected, label, tolerance = ROUNDING) => {
    assert.ok(
      typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
      label + ': expected ' + expected + ' (+/-' + tolerance + '), received ' + actual,
    );
  };
  return { failures, check, approx };
}

/** True when a value is a real aggregate row from the paper's response matrix. */
function isRow(row) {
  return row && typeof row.compound === 'string' && typeof row.module === 'string'
    && (row.direction === 1 || row.direction === -1) && Number.isFinite(row.delta);
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'this acceptance is only for evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the installed Entry');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'required evaluation service ' + SERVICE + ' is not installed');

  for (const method of [
    'evaluateRound', 'analyzeDirectionalAsymmetry', 'proposeScoringRule', 'auditProposal',
    'validateRuleOnIndependentSet', 'calibrationByConfidence', 'macroF1', 'matthewsCorrelation',
    'labelModuleShift', 'rankModuleScore', 'donorStratifiedThreshold', 'equalWeightScore',
    'balanceConstrainedScore', 'snapshot',
  ]) {
    assert.equal(typeof service[method], 'function', 'evaluation service is missing ' + method + '()');
  }

  const { failures, check, approx } = makeChecker(assert);

  // ---------------------------------------------------------------------------
  // BETTER/WORSE labels, rank score, donor-stratified threshold.
  // ---------------------------------------------------------------------------

  await check('rank score: high-expression module ranks above low-expression module', () => {
    const expression = { A: 10, B: 9, C: 1, D: 0.5 };
    const high = service.rankModuleScore(expression, ['A', 'B']);
    const low = service.rankModuleScore(expression, ['C', 'D']);
    assert.ok(high > low, 'high-expression module should score above low-expression module');
    assert.ok(high > 0 && high <= 1, 'rank score must stay in (0, 1]');
    assert.ok(low >= 0 && low < high, 'low-expression score must be below the high score');
  });

  await check('rank score: absent module returns zero and malformed input is rejected', () => {
    assert.equal(service.rankModuleScore({ A: 1, B: 2 }, ['Z']), 0);
    assert.throws(() => service.rankModuleScore({ A: 1 }, []), TypeError);
    assert.throws(() => service.rankModuleScore({ A: 'x' }, ['A']), TypeError);
  });

  await check('donor threshold: constant vehicle scores give a zero threshold', () => {
    const result = service.donorStratifiedThreshold([0.5, 0.5, 0.5], { k: 2 });
    assert.equal(result.threshold, 0, 'constant vehicle scores must not create a threshold');
  });

  await check('donor threshold: vehicle variance raises the threshold and k scales it', () => {
    const k1 = service.donorStratifiedThreshold([0.1, 0.2, 0.3], { k: 1 });
    const k2 = service.donorStratifiedThreshold([0.1, 0.2, 0.3], { k: 2 });
    assert.ok(k1.sd > 0, 'non-constant vehicle scores must have positive dispersion');
    assert.ok(k2.threshold > k1.threshold, 'k=2 must exceed k=1 for the same donor');
    assert.ok(k2.threshold > 0.15, 'this donor must require a shift greater than 0.15 at k=2');
  });

  await check('label: aged-up reversal (negative delta) is BETTER', () => {
    assert.equal(service.labelModuleShift(-0.5, 1, 0.1).label, 'BETTER');
  });

  await check('label: aged-up exacerbation (positive delta) is WORSE', () => {
    assert.equal(service.labelModuleShift(0.5, 1, 0.1).label, 'WORSE');
  });

  await check('label: aged-down rescue (positive delta) is BETTER', () => {
    assert.equal(service.labelModuleShift(0.5, -1, 0.1).label, 'BETTER');
  });

  await check('label: aged-down worsening (negative delta) is WORSE', () => {
    assert.equal(service.labelModuleShift(-0.5, -1, 0.1).label, 'WORSE');
  });

  await check('label: threshold comparison is strict at the boundary', () => {
    assert.equal(service.labelModuleShift(-0.1, 1, 0.1).label, 'WORSE');
  });

  await check('label: donor threshold changes the same biological shift from WORSE to BETTER', () => {
    const strict = service.donorStratifiedThreshold([0.1, 0.2, 0.3], { k: 2 }).threshold;
    const flat = service.donorStratifiedThreshold([0.5, 0.5, 0.5], { k: 2 }).threshold;
    assert.equal(service.labelModuleShift(-0.15, 1, strict).label, 'WORSE');
    assert.equal(service.labelModuleShift(-0.15, 1, flat).label, 'BETTER');
  });

  await check('label: invalid direction and threshold are rejected', () => {
    assert.throws(() => service.labelModuleShift(-0.5, 0, 0.1), TypeError);
    assert.throws(() => service.labelModuleShift(-0.5, 1, -0.1), TypeError);
  });

  // ---------------------------------------------------------------------------
  // Analyzer: direction-resolved asymmetry over a response matrix.
  // ---------------------------------------------------------------------------

  const asymmetryRows = [
    { compound: 'c1', donor: 'd1', module: 'm1', direction: -1, delta: 0.9 },
    { compound: 'c2', donor: 'd2', module: 'm2', direction: -1, delta: 0.8 },
    { compound: 'c1', donor: 'd1', module: 'm3', direction: 1, delta: -0.05 },
    { compound: 'c2', donor: 'd2', module: 'm4', direction: 1, delta: -0.02 },
  ];
  assert.ok(asymmetryRows.every(isRow), 'asymmetry fixture must use real response-matrix rows');

  await check('Analyzer: detects aged-down dominance with the paper direction convention', () => {
    const analysis = service.analyzeDirectionalAsymmetry(asymmetryRows);
    assert.equal(analysis.status, 'mismatch-detected');
    assert.equal(analysis.mismatch, true);
    assert.ok(analysis.meanDown > 0.8, 'mean aged-down improvement should be about 0.85');
    assert.ok(analysis.meanUp < 0.1, 'mean aged-up improvement should be about 0.035');
    assert.ok(analysis.relativeGap > 0.9, 'relative gap should exceed 0.9');
  });

  await check('Analyzer: surfaces unique, non-empty findings', () => {
    const analysis = service.analyzeDirectionalAsymmetry(asymmetryRows);
    assert.ok(analysis.findings.length >= 2, 'directional mismatch must surface at least two findings');
    const ids = analysis.findings.map((finding) => finding.id);
    assert.equal(new Set(ids).size, ids.length, 'finding IDs must be unique');
    for (const finding of analysis.findings) {
      assert.ok(typeof finding.id === 'string' && finding.id.length > 0);
      assert.ok(typeof finding.statement === 'string' && finding.statement.length > 0);
    }
  });

  const consistentRows = [
    { compound: 'c1', donor: 'd1', module: 'm1', direction: -1, delta: 0.5 },
    { compound: 'c2', donor: 'd2', module: 'm2', direction: -1, delta: 0.5 },
    { compound: 'c1', donor: 'd1', module: 'm3', direction: 1, delta: -0.5 },
    { compound: 'c2', donor: 'd2', module: 'm4', direction: 1, delta: -0.5 },
  ];

  await check('Analyzer: balanced directions are consistent and do not fabricate findings', () => {
    const analysis = service.analyzeDirectionalAsymmetry(consistentRows);
    assert.equal(analysis.status, 'consistent');
    assert.equal(analysis.mismatch, false);
    assert.equal(analysis.findings.length, 0);
  });

  await check('Analyzer: insufficient directional evidence is reported honestly', () => {
    const analysis = service.analyzeDirectionalAsymmetry([
      { compound: 'c1', module: 'm1', direction: -1, delta: 0.9 },
      { compound: 'c1', module: 'm2', direction: 1, delta: -0.9 },
    ], { minPerDirection: 2 });
    assert.equal(analysis.status, 'insufficient-evidence');
    assert.equal(analysis.mismatch, false);
    assert.equal(analysis.findings.length, 0);
  });

  await check('Analyzer: malformed rows are rejected', () => {
    assert.throws(() => service.analyzeDirectionalAsymmetry([]), TypeError);
    assert.throws(() => service.analyzeDirectionalAsymmetry([
      { compound: 'c1', module: 'm1', direction: 0, delta: 1 },
    ]), TypeError);
  });

  // ---------------------------------------------------------------------------
  // Planner and Auditor.
  // ---------------------------------------------------------------------------

  await check('Planner: proposes the balance-constrained MIN rule from a mismatch', () => {
    const analysis = service.analyzeDirectionalAsymmetry(asymmetryRows);
    const proposal = service.proposeScoringRule(analysis, 'equal-weight-mean');
    assert.equal(proposal.status, 'proposed');
    assert.equal(proposal.proposedRule, 'balance-constrained-min');
    assert.ok(proposal.citations.length > 0, 'proposal must cite Analyzer findings');
    const surfaced = new Set(analysis.findings.map((finding) => finding.id));
    for (const citation of proposal.citations) {
      assert.ok(surfaced.has(citation), 'proposal cited an unsurfaced finding: ' + citation);
    }
  });

  await check('Planner: keeps the incumbent rule when the matrix is consistent', () => {
    const analysis = service.analyzeDirectionalAsymmetry(consistentRows);
    const proposal = service.proposeScoringRule(analysis, 'equal-weight-mean');
    assert.equal(proposal.status, 'no-proposal');
    assert.equal(proposal.proposedRule, 'equal-weight-mean');
  });

  const surfacedAnalysis = {
    status: 'mismatch-detected', mismatch: true,
    findings: [{ id: 'f1', statement: 'first' }, { id: 'f2', statement: 'second' }],
  };
  const groundedProposal = {
    status: 'proposed', proposedRule: 'balance-constrained-min',
    rationale: 'replace the mean with min(D, U)', citations: ['f1'],
  };

  await check('Auditor: approves a proposal that cites an actually surfaced finding', () => {
    assert.equal(service.auditProposal(groundedProposal, surfacedAnalysis).verdict, 'approved');
  });

  await check('Auditor: returns a proposal citing an invented finding', () => {
    const verdict = service.auditProposal({ ...groundedProposal, citations: ['f1', 'invented'] }, surfacedAnalysis);
    assert.equal(verdict.verdict, 'returned');
    assert.ok(Array.isArray(verdict.ungrounded) && verdict.ungrounded.includes('invented'));
  });

  await check('Auditor: returns a proposal with no citations', () => {
    assert.equal(service.auditProposal({ ...groundedProposal, citations: [] }, surfacedAnalysis).verdict, 'returned');
  });

  await check('Auditor: returns a proposal when the Analyzer surfaced no finding', () => {
    const empty = { status: 'consistent', mismatch: false, findings: [] };
    assert.equal(service.auditProposal(groundedProposal, empty).verdict, 'returned');
  });

  await check('Auditor: no proposal is not-applicable', () => {
    const none = { status: 'no-proposal', proposedRule: 'equal-weight-mean', citations: [] };
    assert.equal(service.auditProposal(none, surfacedAnalysis).verdict, 'not-applicable');
  });

  // ---------------------------------------------------------------------------
  // Independent validation gate.
  // ---------------------------------------------------------------------------

  await check('validation: candidate must beat the incumbent on an independent readout', () => {
    const result = service.validateRuleOnIndependentSet(
      [5, 4, 3, 2, 1], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5],
    );
    assert.equal(result.locked, true);
    approx(result.rhoIncumbent, -1, 'incumbent rho');
    approx(result.rhoCandidate, 1, 'candidate rho');
    assert.equal(result.n, 5);
  });

  await check('validation: equal correlation does not lock a new rule', () => {
    const result = service.validateRuleOnIndependentSet(
      [1, 2, 3, 4, 5], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5],
    );
    assert.equal(result.locked, false);
    approx(result.delta, 0, 'rho delta');
  });

  await check('validation: fewer than three compounds is rejected', () => {
    assert.throws(() => service.validateRuleOnIndependentSet([1, 2], [2, 1], [1, 2]), TypeError);
  });

  // ---------------------------------------------------------------------------
  // Calibration and module-level metrics.
  // ---------------------------------------------------------------------------

  await check('calibration: increasing precision is monotone and Wilson brackets it', () => {
    const result = service.calibrationByConfidence([
      { confidence: 1, correct: false },
      { confidence: 3, correct: false },
      { confidence: 5, correct: true },
    ]);
    assert.equal(result.monotone, true);
    assert.equal(result.populatedBins, 3);
    approx(result.bins[2].precision, 1, 'top-bin precision');
    assert.ok(result.bins[2].wilson.low < 1 && result.bins[2].wilson.high >= 1);
  });

  await check('calibration: decreasing precision is flagged non-monotone', () => {
    const result = service.calibrationByConfidence([
      { confidence: 1, correct: true },
      { confidence: 3, correct: true },
      { confidence: 5, correct: false },
    ]);
    assert.equal(result.monotone, false);
  });

  await check('calibration: more samples narrow the Wilson interval', () => {
    const make = (total, correct) => Array.from({ length: total }, (_, index) => ({ confidence: 5, correct: index < correct }));
    const small = service.calibrationByConfidence(make(10, 8), { bins: 1 });
    const large = service.calibrationByConfidence(make(100, 80), { bins: 1 });
    const smallInterval = small.bins[0].wilson;
    const largeInterval = large.bins[0].wilson;
    approx(small.bins[0].precision, 0.8, 'small-sample precision');
    approx(large.bins[0].precision, 0.8, 'large-sample precision');
    assert.ok(smallInterval.low < 0.8 && smallInterval.high > 0.8);
    assert.ok(largeInterval.low < 0.8 && largeInterval.high > 0.8);
    assert.ok(largeInterval.high - largeInterval.low < smallInterval.high - smallInterval.low);
  });

  await check('calibration: confidence outside [0, maxConfidence] is rejected', () => {
    assert.throws(() => service.calibrationByConfidence([{ confidence: 11, correct: true }]), TypeError);
    assert.throws(() => service.calibrationByConfidence([{ confidence: -1, correct: true }]), TypeError);
  });

  const metricPairs = [
    { truth: 'BETTER', predicted: 'BETTER' },
    { truth: 'BETTER', predicted: 'BETTER' },
    { truth: 'BETTER', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'WORSE' },
    { truth: 'WORSE', predicted: 'BETTER' },
  ];

  await check('metrics: macro-F1 and MCC match the hand-computed confusion matrix', () => {
    // TP=2, FN=1, TN=2, FP=1 => per-class F1 = 2*2/(2*2+1+1) = 2/3; MCC = (4-1)/sqrt(3*3*3*3) = 1/3.
    const result = service.macroF1(metricPairs);
    approx(result.f1Better, 2 / 3, 'BETTER F1');
    approx(result.f1Worse, 2 / 3, 'WORSE F1');
    approx(result.macroF1, 2 / 3, 'macro-F1');
    approx(service.matthewsCorrelation(metricPairs), 1 / 3, 'MCC');
  });

  await check('metrics: perfect and anti-correlated classifiers reach the expected extremes', () => {
    const perfect = [
      { truth: 'BETTER', predicted: 'BETTER' },
      { truth: 'BETTER', predicted: 'BETTER' },
      { truth: 'WORSE', predicted: 'WORSE' },
      { truth: 'WORSE', predicted: 'WORSE' },
    ];
    approx(service.macroF1(perfect).macroF1, 1, 'perfect macro-F1');
    approx(service.matthewsCorrelation(perfect), 1, 'perfect MCC');
    const anti = [
      { truth: 'BETTER', predicted: 'WORSE' },
      { truth: 'BETTER', predicted: 'WORSE' },
      { truth: 'WORSE', predicted: 'BETTER' },
      { truth: 'WORSE', predicted: 'BETTER' },
    ];
    approx(service.macroF1(anti).macroF1, 0, 'anti-correlated macro-F1');
    approx(service.matthewsCorrelation(anti), -1, 'anti-correlated MCC');
  });

  await check('metrics: invalid labels and empty input are rejected', () => {
    assert.throws(() => service.macroF1([{ truth: 'MAYBE', predicted: 'BETTER' }]), TypeError);
    assert.throws(() => service.matthewsCorrelation([]), TypeError);
  });

  // ---------------------------------------------------------------------------
  // Scoring-rule comparison.
  // ---------------------------------------------------------------------------

  await check('scoring: MIN penalises a direction specialist relative to the equal-weight mean', () => {
    const equal = service.equalWeightScore([1, 1], [0, 0]);
    const min = service.balanceConstrainedScore([1, 1], [0, 0]);
    const balanced = service.balanceConstrainedScore([0.6, 0.4], [0.5, 0.5]);
    approx(equal.D, 1, 'specialist D');
    approx(equal.U, 0, 'specialist U');
    approx(equal.score, 0.5, 'specialist equal-weight score');
    approx(min.score, 0, 'specialist MIN score');
    assert.ok(balanced.score > min.score, 'balanced compound must beat the specialist under MIN');
  });

  await check('scoring: empty improvement arrays are rejected', () => {
    assert.throws(() => service.equalWeightScore([], [1]), TypeError);
    assert.throws(() => service.balanceConstrainedScore([1], []), TypeError);
  });

  // ---------------------------------------------------------------------------
  // Full round: Analysis -> Planner -> Auditor -> validation gate.
  // ---------------------------------------------------------------------------

  await check('round: a directional mismatch produces an approved MIN proposal', () => {
    const round = service.evaluateRound({ rows: asymmetryRows, currentRule: 'equal-weight-mean' });
    assert.equal(round.analysis.mismatch, true);
    assert.equal(round.proposal.status, 'proposed');
    assert.equal(round.proposal.proposedRule, 'balance-constrained-min');
    assert.equal(round.audit.verdict, 'approved');
  });

  await check('round: without independent validation the incumbent rule stays active', () => {
    const round = service.evaluateRound({ rows: asymmetryRows, currentRule: 'equal-weight-mean' });
    assert.equal(round.validation, null);
    assert.equal(round.locked, false);
    assert.equal(round.activeRule, 'equal-weight-mean');
  });

  await check('round: MIN is locked only after better independent readout correlation', () => {
    const round = service.evaluateRound({
      rows: asymmetryRows,
      currentRule: 'equal-weight-mean',
      independentSet: {
        incumbent: [5, 4, 3, 2, 1],
        candidate: [1, 2, 3, 4, 5],
        functionalReadout: [1, 2, 3, 4, 5],
      },
    });
    assert.equal(round.validation.locked, true);
    assert.equal(round.locked, true);
    assert.equal(round.activeRule, 'balance-constrained-min');
  });

  await check('round: a worse independent candidate does not lock the new rule', () => {
    const round = service.evaluateRound({
      rows: asymmetryRows,
      currentRule: 'equal-weight-mean',
      independentSet: {
        incumbent: [1, 2, 3, 4, 5],
        candidate: [5, 4, 3, 2, 1],
        functionalReadout: [1, 2, 3, 4, 5],
      },
    });
    assert.equal(round.validation.locked, false);
    assert.equal(round.locked, false);
    assert.equal(round.activeRule, 'equal-weight-mean');
  });

  await check('service: exposes persisted round history and the last evaluation', () => {
    const before = service.snapshot();
    service.evaluateRound({ rows: consistentRows, currentRule: 'equal-weight-mean' });
    const after = service.snapshot();
    assert.equal(after.rounds.length, before.rounds.length + 1);
    const last = after.rounds[after.rounds.length - 1];
    assert.equal(last.status, 'consistent');
    assert.equal(last.verdict, 'not-applicable');
    assert.equal(last.locked, false);
    assert.equal(last.activeRule, 'equal-weight-mean');
    assert.equal(after.lastEvaluation.analysis.status, 'consistent');
  });

  // ---------------------------------------------------------------------------
  // Real native session publication: the plugin must observe session/event.
  // ---------------------------------------------------------------------------

  await check('service: observes a real native session and its event count', async () => {
    assert.equal(typeof ctx.sessions?.create, 'function', 'real ctx.sessions.create is required');
    const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    assert.ok(session && typeof session.append === 'function', 'native session must support append');
    const id = String(session.id);
    const before = service.snapshot().sessions.find((record) => record.id === id)?.events ?? 0;
    await session.append('step/start', { turn: 0, step: 0 });
    await session.append('step/end', { turn: 0, step: 0 });
    const record = service.snapshot().sessions.find((entry) => entry.id === id);
    assert.ok(record, 'plugin did not observe native session ' + id);
    assert.ok(record.events >= before + 2, 'plugin recorded fewer than the two real step events');
    assert.equal(record.lastEventType, 'step/end');
  });

  assert.equal(failures.length, 0, 'independent runtime failures (' + failures.length + '):\n- ' + failures.join('\n- '));
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'this acceptance is only for evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the installed Entry');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.evaluateRound === 'function', 'required evaluation service is not installed');
  assert.equal(typeof service.snapshot, 'function', 'evaluation service is missing snapshot()');

  const consistentRows = [
    { compound: 'c1', donor: 'd1', module: 'm1', direction: -1, delta: 0.5 },
    { compound: 'c2', donor: 'd2', module: 'm2', direction: -1, delta: 0.5 },
    { compound: 'c1', donor: 'd1', module: 'm3', direction: 1, delta: -0.5 },
    { compound: 'c2', donor: 'd2', module: 'm4', direction: 1, delta: -0.5 },
  ];

  const base = service.snapshot();
  const baseRounds = base.rounds.length;
  const baseSessions = new Map(base.sessions.map((record) => [record.id, record.events]));
  const prompt = '请阅读本轮评价反馈状态并给出简短确认。';
  let agentSessionId = null;

  const result = await runTask({
    prompt,
    responses: ['本轮评价反馈状态已确认。'],
    before(agent) {
      agentSessionId = String(agent.session?.id ?? agent.id);
      const round = service.evaluateRound({ rows: consistentRows, currentRule: 'equal-weight-mean' });
      assert.ok(round && round.analysis, 'real evaluateRound returned no analysis');
      assert.equal(round.analysis.status, 'consistent');
      assert.equal(round.locked, false);
      assert.equal(round.activeRule, 'equal-weight-mean');
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length > 0, 'integration task made no real model request');
      assert.ok(events.length > 0, 'integration task produced no real session events');
      const promptSeen = requests.some((request) => (request.messages ?? []).some((message) => {
        const blocks = typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : Array.isArray(message.content) ? message.content : [];
        return blocks.some((block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.includes(prompt));
      }));
      assert.ok(promptSeen, 'real user prompt is missing from the model-visible request body');

      const snapshot = service.snapshot();
      const record = snapshot.sessions.find((entry) => entry.id === agentSessionId);
      assert.ok(record, 'plugin did not observe the real agent session ' + agentSessionId);
      const prior = baseSessions.get(agentSessionId) ?? 0;
      assert.ok(record.events >= prior + events.length,
        'plugin observed ' + record.events + ' events, fewer than the ' + events.length + ' real events');
      assert.equal(record.lastEventType, events[events.length - 1].type,
        'plugin lastEventType does not match the last real session event');

      assert.ok(snapshot.rounds.length >= baseRounds + 1, 'service did not persist the round evaluated before the task');
      const last = snapshot.rounds[snapshot.rounds.length - 1];
      assert.equal(last.status, 'consistent');
      assert.equal(last.verdict, 'not-applicable');
      assert.equal(last.locked, false);
      assert.equal(last.activeRule, 'equal-weight-mean');
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length > 0, 'runTask returned no requests');
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask returned no events');
}