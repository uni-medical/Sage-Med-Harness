// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name as pluginName, inject, apply, createEvadeFeedbackService,
  geometricMeanProb, fuseConfidence, normalizeAnswer, tokenF1, agree,
  aggregateConfidence, decide, expectedCalibrationError, riskCoverageCurve,
  aurc, riskAtCoverage, gridSearchThresholds, pairedBootstrapCI, mcnemar,
} from './index.mjs';

test('geometricMeanProb computes exp(mean log p)', () => {
  const v = geometricMeanProb([Math.log(0.5), Math.log(0.5)]);
  assert.ok(Math.abs(v - 0.5) < 1e-9);
  const v2 = geometricMeanProb([Math.log(0.25), Math.log(1.0)]);
  assert.ok(Math.abs(v2 - 0.5) < 1e-9);
});

test('geometricMeanProb rejects empty and positive log probs', () => {
  assert.throws(() => geometricMeanProb([]), TypeError);
  assert.throws(() => geometricMeanProb([0.1]), RangeError);
  assert.throws(() => geometricMeanProb([NaN]), RangeError);
});

test('fuseConfidence linear blend', () => {
  assert.equal(fuseConfidence(0.2, 0.8, 0.5), 0.5);
  assert.ok(Math.abs(fuseConfidence(0.0, 1.0, 0.25) - 0.25) < 1e-12);
  assert.throws(() => fuseConfidence(1.2, 0.5, 0.5), RangeError);
  assert.throws(() => fuseConfidence(0.5, 0.5, -0.1), RangeError);
});

test('normalizeAnswer strips articles, punctuation, casefolds, canonicalises polarity', () => {
  assert.equal(normalizeAnswer('The Lung, YES!'), 'lung yes');
  assert.equal(normalizeAnswer('Present'), 'yes');
  assert.equal(normalizeAnswer('Absent'), 'no');
  assert.equal(normalizeAnswer('a  b'), 'b');
});

test('tokenF1 exact and partial', () => {
  assert.equal(tokenF1('left lung', 'left lung'), 1);
  assert.equal(tokenF1('left lung', 'right lung'), 0.5);
  assert.equal(tokenF1('a', 'b'), 0);
});

test('agree closed exact and open F1 threshold', () => {
  assert.equal(agree('Yes', 'yes', { closed: true }), 1);
  assert.equal(agree('Yes', 'No', { closed: true }), 0);
  assert.equal(agree('left lung', 'left lung base', { closed: false, f1Threshold: 0.5 }), 1);
  assert.equal(agree('left lung', 'right kidney', { closed: false, f1Threshold: 0.5 }), 0);
});

test('aggregateConfidence modes', () => {
  assert.equal(aggregateConfidence(0.4, 0.8, 'max'), 0.8);
  assert.equal(aggregateConfidence(0.4, 0.8, 'mean'), 0.6000000000000001);
  assert.ok(Math.abs(aggregateConfidence(0.4, 0.8, 'harmonic') - 0.5333333333333333) < 1e-9);
  assert.throws(() => aggregateConfidence(0.4, 0.8, 'bogus'), RangeError);
});

test('decide fast commit when c0 >= tauH', () => {
  const d = decide({ a0: 'yes', c0: 0.9, tauH: 0.8, tauC: 0.6 });
  assert.equal(d.action, 'commit');
  assert.equal(d.stage, 'fast');
});

test('decide verified commit on agreement', () => {
  const d = decide({ a0: 'yes', c0: 0.5, a1: 'yes', c1: 0.7, tauH: 0.8, tauC: 0.6 });
  assert.equal(d.action, 'commit');
  assert.equal(d.stage, 'verified');
  assert.equal(d.confidence, 0.7);
});

test('decide abstains on weak agreement', () => {
  const d = decide({ a0: 'yes', c0: 0.5, a1: 'yes', c1: 0.55, tauH: 0.8, tauC: 0.6 });
  assert.equal(d.action, 'abstain');
  assert.equal(d.stage, 'weak-agreement');
});

test('decide reconciles on disagreement', () => {
  const d = decide({ a0: 'yes', c0: 0.5, a1: 'no', c1: 0.7, a2: 'no', c2: 0.65, tauH: 0.8, tauC: 0.6 });
  assert.equal(d.action, 'commit');
  assert.equal(d.stage, 'reconciled');
  assert.equal(d.answer, 'no');
});

test('decide abstains when reconciliation weak', () => {
  const d = decide({ a0: 'yes', c0: 0.5, a1: 'no', c1: 0.7, a2: 'no', c2: 0.4, tauH: 0.8, tauC: 0.6 });
  assert.equal(d.action, 'abstain');
  assert.equal(d.stage, 'disagreement');
});

test('expectedCalibrationError known value', () => {
  // one bin: |acc 0.5 - conf 0.9| = 0.4
  assert.ok(Math.abs(expectedCalibrationError([
    { confidence: 0.9, correct: 1 },
    { confidence: 0.9, correct: 0 },
  ], 10) - 0.4) < 1e-9);
  // two bins: 0.5*|0.5-0.9| + 0.5*|0-0.1| = 0.25
  assert.ok(Math.abs(expectedCalibrationError([
    { confidence: 0.9, correct: 1 },
    { confidence: 0.9, correct: 0 },
    { confidence: 0.1, correct: 0 },
    { confidence: 0.1, correct: 0 },
  ], 10) - 0.25) < 1e-9);
});

test('riskCoverageCurve and aurc', () => {
  const pairs = [
    { confidence: 0.9, correct: 1 },
    { confidence: 0.8, correct: 0 },
    { confidence: 0.7, correct: 1 },
    { confidence: 0.6, correct: 0 },
  ];
  const curve = riskCoverageCurve(pairs);
  assert.equal(curve.length, 4);
  assert.equal(curve[0].risk, 0);
  assert.equal(curve[1].risk, 0.5);
  const a = aurc(pairs);
  assert.ok(a > 0 && a < 1);
  assert.equal(riskAtCoverage(pairs, 0.25), 0);
});

test('gridSearchThresholds finds a valid point', () => {
  const records = [
    { cp0: 0.9, cv0: 0.9, a0: 'yes', gold: 'yes' },
    { cp0: 0.3, cv0: 0.4, a0: 'no', cp1: 0.8, cv1: 0.8, a1: 'no', gold: 'no' },
    { cp0: 0.2, cv0: 0.3, a0: 'yes', cp1: 0.7, cv1: 0.7, a1: 'no', gold: 'no' },
  ];
  const best = gridSearchThresholds(records, {
    lambdas: [0.5], tauHs: [0.8], tauCs: [0.6],
  });
  assert.ok(best);
  assert.equal(best.lambda, 0.5);
  assert.ok(best.aurc >= 0);
});

test('pairedBootstrapCI deterministic with seed', () => {
  const deltas = [0.1, 0.2, 0.15, 0.05, 0.3];
  const a = pairedBootstrapCI(deltas, { iterations: 200, seed: 7 });
  const b = pairedBootstrapCI(deltas, { iterations: 200, seed: 7 });
  assert.deepEqual(a, b);
  assert.ok(a.low <= a.high);
});

test('mcnemar basic', () => {
  const r = mcnemar(10, 2);
  assert.ok(r.statistic > 0);
  assert.ok(r.pValue >= 0 && r.pValue <= 1);
  assert.deepEqual(mcnemar(0, 0), { statistic: 0, pValue: 1 });
});

test('plugin module exports the cordis plugin fields', () => {
  assert.equal(pluginName, 'evade-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

// ---------- gate executed by the service ----------

const BASE = { tauH: 0.8, tauC: 0.6, lambda: 0.5 };

test('service fuses cp/cv itself and fast-commits at c0 >= tauH', () => {
  const service = createEvadeFeedbackService();
  const d = service.evaluate('s1', { a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', ...BASE });
  // c0 = 0.5*0.8 + 0.5*0.92 = 0.86
  assert.equal(d.action, 'commit');
  assert.equal(d.answer, 'yes');
  assert.ok(Math.abs(d.confidence - 0.86) < 1e-12);
  assert.equal(d.stage, 'fast');
  const rec = service.records('s1')[0];
  assert.ok(Math.abs(rec.c0 - 0.86) < 1e-12, 'record must store the fused c0');
  assert.equal(rec.correct, 1);
});

test('service verifies across views and stores the aggregated confidence', () => {
  const service = createEvadeFeedbackService();
  const d = service.evaluate('s2', {
    a0: 'yes', cp0: 0.6, cv0: 0.4, a1: 'yes', cp1: 0.52, cv1: 0.8,
    gold: 'no', ...BASE,
  });
  // c0 = 0.5, c1 = 0.66 -> agree -> max 0.66 >= 0.6
  assert.equal(d.action, 'commit');
  assert.equal(d.answer, 'yes');
  assert.ok(Math.abs(d.confidence - 0.66) < 1e-12);
  assert.equal(d.stage, 'verified');
  assert.equal(service.records('s2')[0].correct, 0);
});

test('service aggregate mode changes the gate outcome', () => {
  const input = {
    a0: 'yes', cp0: 0.4, cv0: 0.6, a1: 'yes', cp1: 0.54, cv1: 0.7,
    gold: 'yes', tauH: 0.8, tauC: 0.58, lambda: 0.5,
  };
  const maxService = createEvadeFeedbackService();
  const maxDecision = maxService.evaluate('max', { ...input, mode: 'max' });
  assert.equal(maxDecision.action, 'commit');
  assert.ok(Math.abs(maxDecision.confidence - 0.62) < 1e-12);

  const harmonicService = createEvadeFeedbackService();
  const harmonicDecision = harmonicService.evaluate('harmonic', { ...input, mode: 'harmonic' });
  assert.equal(harmonicDecision.action, 'abstain');
  assert.equal(harmonicDecision.stage, 'weak-agreement');
  assert.ok(Math.abs(harmonicDecision.confidence - 0.5535714285714286) < 1e-9);
});

test('service reconciles a disagreement only with a confident a2', () => {
  const service = createEvadeFeedbackService();
  const committed = service.evaluate('r1', {
    a0: 'yes', cp0: 0.2, cv0: 0.2, a1: 'no', cp1: 0.4, cv1: 0.4, a2: 'no', c2: 0.67,
    gold: 'no', ...BASE,
  });
  assert.equal(committed.action, 'commit');
  assert.equal(committed.answer, 'no');
  assert.ok(Math.abs(committed.confidence - 0.67) < 1e-12);
  assert.equal(committed.stage, 'reconciled');

  const abstained = service.evaluate('r2', {
    a0: 'yes', cp0: 0.2, cv0: 0.2, a1: 'no', cp1: 0.4, cv1: 0.4,
    gold: 'yes', ...BASE,
  });
  assert.equal(abstained.action, 'abstain');
  assert.equal(abstained.answer, null);
  assert.equal(abstained.stage, 'disagreement');
});

test('service open-question agreement uses token-F1 with configurable theta', () => {
  const service = createEvadeFeedbackService();
  const d = service.evaluate('open', {
    a0: 'left lung', cp0: 0.3, cv0: 0.5, a1: 'left lung base', cp1: 0.64, cv1: 0.6,
    gold: 'left lung base', tauH: 0.8, tauC: 0.5, lambda: 0.5,
    closed: false, f1Threshold: 0.5,
  });
  // c0 = 0.4, c1 = 0.62, F1 = 0.8 >= 0.5
  assert.equal(d.action, 'commit');
  assert.equal(d.answer, 'left lung base');
  assert.ok(Math.abs(d.confidence - 0.62) < 1e-12);
  assert.equal(d.stage, 'verified');

  const wrongTheta = createEvadeFeedbackService();
  const d2 = wrongTheta.evaluate('open-high-theta', {
    a0: 'left lung', cp0: 0.3, cv0: 0.5, a1: 'left lung base', cp1: 0.64, cv1: 0.6,
    gold: 'left lung base', tauH: 0.8, tauC: 0.5, lambda: 0.5,
    closed: false, f1Threshold: 0.9,
  });
  assert.equal(d2.action, 'abstain', 'raising theta must break the agreement');
});

test('service summary reports counts, ECE and AURC only over commits', () => {
  const service = createEvadeFeedbackService();
  service.evaluate('sum', { a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', ...BASE }); // commit 0.86 correct
  service.evaluate('sum', {
    a0: 'yes', cp0: 0.6, cv0: 0.4, a1: 'yes', cp1: 0.52, cv1: 0.8, gold: 'no', ...BASE,
  }); // commit 0.66 wrong
  service.evaluate('sum', {
    a0: 'yes', cp0: 0.1, cv0: 0.1, a1: 'no', cp1: 0.1, cv1: 0.1, gold: 'yes', ...BASE,
  }); // abstain

  const summary = service.summary('sum');
  assert.equal(summary.records, 3);
  assert.deepEqual(summary.decisions, { commit: 2, abstain: 1 });
  const pairs = [
    { confidence: 0.86, correct: 1 },
    { confidence: 0.66, correct: 0 },
  ];
  assert.ok(Math.abs(summary.ece - expectedCalibrationError(pairs)) < 1e-12);
  assert.ok(Math.abs(summary.aurc - aurc(pairs)) < 1e-12);

  const empty = service.summary('never-used');
  assert.equal(empty.records, 0);
  assert.equal(empty.ece, null);
  assert.equal(empty.aurc, null);

  const abstainOnly = createEvadeFeedbackService();
  abstainOnly.evaluate('abstain-only', {
    a0: 'yes', cp0: 0.1, cv0: 0.1, a1: 'no', cp1: 0.1, cv1: 0.1, gold: 'yes', ...BASE,
  });
  const abstainSummary = abstainOnly.summary('abstain-only');
  assert.equal(abstainSummary.decisions.commit, 0);
  assert.equal(abstainSummary.ece, null);
  assert.equal(abstainSummary.aurc, null);
});

test('service isolates sessions and hands out record snapshots', () => {
  const service = createEvadeFeedbackService();
  service.evaluate('a', { a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', ...BASE });
  service.evaluate('b', {
    a0: 'yes', cp0: 0.1, cv0: 0.1, a1: 'no', cp1: 0.1, cv1: 0.1, gold: 'yes', ...BASE,
  });

  assert.equal(service.summary('a').records, 1);
  assert.equal(service.summary('b').records, 1);
  assert.equal(service.summary('a').decisions.commit, 1);
  assert.equal(service.summary('b').decisions.abstain, 1);

  const snapshot = service.records('a');
  snapshot.push({ action: 'commit' });
  snapshot[0].answer = 'tampered';
  assert.equal(service.records('a').length, 1, 'snapshot length must not leak into state');
  assert.equal(service.records('a')[0].answer, 'yes', 'snapshot contents must not mutate records');

  service.reset('a');
  assert.equal(service.summary('a').records, 0);
  assert.equal(service.summary('b').records, 1, 'reset must only clear the target session');
});

test('service rejects invalid input before recording anything', () => {
  const service = createEvadeFeedbackService();
  assert.throws(() => service.evaluate('', { a0: 'yes', cp0: 0.5, cv0: 0.5, gold: 'yes', ...BASE }), TypeError);
  assert.throws(() => service.evaluate('s', { a0: 'yes', cp0: 1.5, cv0: 0.5, gold: 'yes', ...BASE }), RangeError);
  assert.throws(() => service.evaluate('s', { a0: 'yes', cp0: 0.5, cv0: 0.5, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: -0.1 }), RangeError);
  assert.throws(() => service.evaluate('s', { a0: 'yes', cp0: 0.5, cv0: 0.5, gold: 'yes', ...BASE, mode: 'median' }), RangeError);
  assert.throws(() => service.evaluate('s', { a0: 'yes', cp0: 0.5, cv0: 0.5, a1: 'yes', gold: 'yes', ...BASE }), TypeError);
  assert.equal(service.summary('s').records, 0, 'rejected calls must not create records');
  assert.throws(() => service.summary(''), TypeError);
  assert.throws(() => service.records(''), TypeError);
  assert.throws(() => service.reset(''), TypeError);
});

test('service caps retained records', () => {
  const service = createEvadeFeedbackService({ maxRecords: 2 });
  for (let i = 0; i < 3; i += 1) {
    service.evaluate('cap', { a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', ...BASE });
  }
  assert.equal(service.summary('cap').records, 2);
  assert.equal(service.records('cap').length, 2);
});

// ---------- real-host runtime check ----------

// The native-contract probe runs this function without entry metadata, so the
// declared harness role is checked only when the caller supplies it.
export async function runtimeCheck(ctx, assert, details = null) {
  if (details && details.role !== undefined) {
    assert.equal(details.role, 'evaluationFeedback', 'harness role must be evaluationFeedback');
  }
  if (details && details.entryId !== undefined) {
    assert.ok(typeof details.entryId === 'string' && details.entryId.length > 0, 'entryId must be non-empty');
  }

  const reflect = ctx && ctx.reflect;
  assert.ok(reflect && typeof reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = reflect.get('evadeFeedback', false);
  assert.ok(service && typeof service === 'object', 'evadeFeedback service must be provided');
  for (const method of ['evaluate', 'summary', 'records', 'reset']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'real session required');

  const empty = service.summary(session.id);
  assert.equal(empty.records, 0);
  assert.equal(empty.ece, null);
  assert.equal(empty.aurc, null);

  const fast = service.evaluate(session.id, {
    a0: 'yes', cp0: 0.92, cv0: 0.8, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  });
  assert.equal(fast.action, 'commit');
  assert.ok(Math.abs(fast.confidence - 0.86) < 1e-12);
  assert.equal(fast.stage, 'fast');

  const verified = service.evaluate(session.id, {
    a0: 'yes', cp0: 0.6, cv0: 0.4, a1: 'yes', cp1: 0.52, cv1: 0.8,
    gold: 'no', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  });
  assert.equal(verified.action, 'commit');
  assert.ok(Math.abs(verified.confidence - 0.66) < 1e-12);
  assert.equal(verified.stage, 'verified');

  const abstained = service.evaluate(session.id, {
    a0: 'yes', cp0: 0.1, cv0: 0.1, a1: 'no', cp1: 0.1, cv1: 0.1,
    gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  });
  assert.equal(abstained.action, 'abstain');
  assert.equal(abstained.stage, 'disagreement');

  const summary = service.summary(session.id);
  assert.equal(summary.records, 3);
  assert.deepEqual(summary.decisions, { commit: 2, abstain: 1 });
  assert.ok(Math.abs(summary.ece - expectedCalibrationError([
    { confidence: 0.86, correct: 1 },
    { confidence: 0.66, correct: 0 },
  ])) < 1e-12);
  assert.ok(Math.abs(summary.aurc - aurc([
    { confidence: 0.86, correct: 1 },
    { confidence: 0.66, correct: 0 },
  ])) < 1e-12);

  const snapshot = service.records(session.id);
  snapshot.push({ action: 'commit' });
  assert.equal(service.records(session.id).length, 3, 'records must return a snapshot');

  assert.throws(() => service.evaluate('', { a0: 'yes', cp0: 0.5, cv0: 0.5, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 }), TypeError);
  assert.throws(() => service.evaluate(session.id, { a0: 'yes', cp0: 1.2, cv0: 0.5, gold: 'yes', tauH: 0.8, tauC: 0.6, lambda: 0.5 }), RangeError);
  assert.equal(service.summary(session.id).records, 3, 'rejected calls must not be recorded');

  // A real user message must not fabricate evaluation records.
  session.append(
    'user/message',
    { id: globalThis.crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: 'EVADE 复核请求' }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  );
  assert.equal(service.summary(session.id).records, 3, 'chat events must not be counted as evaluations');

  service.reset(session.id);
  assert.equal(service.summary(session.id).records, 0);
  assert.equal(service.summary(session.id).ece, null);
}

// ---------- real Agent-turn integration check ----------

export async function integrationCheck(ctx, assert, helpers = {}) {
  const { runTask } = helpers;
  assert.equal(typeof runTask, 'function', 'integrationCheck requires runTask');
  if (helpers.role !== undefined) assert.equal(helpers.role, 'evaluationFeedback');

  const service = ctx.reflect.get('evadeFeedback', false);
  assert.ok(service && typeof service.evaluate === 'function', 'evadeFeedback service must be provided');

  const ids = [];
  const first = await runTask({
    prompt: '胸部 CT 显示右下肺实变，最可能的影像学表现结论是什么？',
    responses: ['右下肺实变'],
    after: (agent) => { ids.push(agent.id); },
  });
  assert.equal(first.requests.length, 1, 'a single deterministic answer must produce one real request');
  const sessionId = ids[0];
  assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'real Agent session id required');

  const committed = service.evaluate(sessionId, {
    a0: '右下肺实变', cp0: 0.9, cv0: 0.8, gold: '右下肺实变', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  });
  assert.equal(committed.action, 'commit');
  assert.equal(committed.stage, 'fast');
  assert.equal(committed.correct, true);
  assert.equal(service.summary(sessionId).records, 1);
  assert.equal(service.summary(sessionId).ece, 0);

  const second = await runTask({
    prompt: '同一问题再次提问：右下肺实变的结论是否可复现？',
    responses: ['无法确定'],
    after: (agent) => { ids.push(agent.id); },
  });
  assert.equal(second.requests.length, 1);
  const otherId = ids[1];
  assert.notEqual(otherId, sessionId, 'each real task must use its own session');
  assert.equal(service.summary(otherId).records, 0, 'evaluation records must stay per session');

  const abstained = service.evaluate(otherId, {
    a0: '无法确定', cp0: 0.2, cv0: 0.2, a1: '右下肺实变', cp1: 0.3, cv1: 0.3,
    gold: '右下肺实变', tauH: 0.8, tauC: 0.6, lambda: 0.5,
  });
  assert.equal(abstained.action, 'abstain');
  assert.equal(abstained.stage, 'disagreement');
  assert.equal(service.summary(otherId).ece, null, 'no committed pair means no calibration metric');
  assert.equal(service.summary(sessionId).records, 1, 'the earlier real session must stay intact');
}
