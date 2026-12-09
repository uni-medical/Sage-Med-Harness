// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  scorePlan,
  DEFAULT_PLAN_RUBRIC,
  PLAN_RUBRIC_DIMENSIONS,
  icc31,
  assessAutorater,
  codePassRate,
  buildCorrectionFeedback,
  maxCodeRetries,
  counterbalancedOrder,
  summarizeHumanRatings,
} from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('scorePlan: all pass yields score 1 and no deduction', () => {
  const results = Object.fromEntries(DEFAULT_PLAN_RUBRIC.map((i) => [i.id, true]));
  const r = scorePlan(DEFAULT_PLAN_RUBRIC, results);
  assert.equal(r.score, 1);
  assert.equal(r.deducted, 0);
  assert.ok(r.maxPossible > 0);
});

test('scorePlan: failing a prerequisite gates dependents', () => {
  const results = Object.fromEntries(DEFAULT_PLAN_RUBRIC.map((i) => [i.id, true]));
  results['dt.1'] = false;
  const r = scorePlan(DEFAULT_PLAN_RUBRIC, results);
  const dt2 = r.items.find((i) => i.id === 'dt.2');
  const dt3 = r.items.find((i) => i.id === 'dt.3');
  assert.equal(dt2.gated, true);
  assert.equal(dt3.gated, true);
  assert.equal(r.deducted, 3);
  assert.ok(r.score < 1);
});

test('scorePlan: rejects missing boolean result', () => {
  assert.throws(() => scorePlan(DEFAULT_PLAN_RUBRIC, {}), TypeError);
});

test('scorePlan: rejects unknown dimension in custom rubric', () => {
  assert.throws(
    () => scorePlan([{ id: 'x', dimension: 'nope', points: 1, requires: [] }], { x: true }),
    TypeError,
  );
});

test('icc31: perfect agreement yields 1', () => {
  const pairs = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
    { human: 3, auto: 3 },
    { human: 4, auto: 4 },
  ];
  const v = icc31(pairs);
  assert.ok(Math.abs(v - 1) < 1e-9);
});

// Shrout & Fleiss ICC(3,1) is two-way mixed, single measurement, CONSISTENCY:
//   (MSR - MSE) / (MSR + (k - 1) * MSE)
// Absolute agreement (ICC(2,1)) adds k * (MSC - MSE) / n and is a different
// statistic; the paper reports ICC(3,1) = 0.838 against human experts.
test('icc31: values match the Shrout & Fleiss consistency estimator', () => {
  const oldFixture = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
    { human: 3, auto: 4 },
    { human: 4, auto: 5 },
  ];
  assert.ok(Math.abs(icc31(oldFixture) - 0.9333333333333332) < 1e-9);
  const discriminating = [
    { human: 1, auto: 2 },
    { human: 2, auto: 3 },
    { human: 3, auto: 3 },
    { human: 4, auto: 5 },
  ];
  const consistency = icc31(discriminating);
  assert.ok(Math.abs(consistency - 0.9230769230769231) < 1e-9);
  // The absolute-agreement value for the same sample is 0.8; conflating the
  // two formulas must not happen silently.
  assert.ok(Math.abs(consistency - 0.8) > 0.1);
});

test('icc31: rejects malformed pairs', () => {
  assert.throws(() => icc31([{ human: 1 }]), TypeError);
  assert.throws(() => icc31([]), TypeError);
});

test('assessAutorater: not calibrated below minPairs', () => {
  const pairs = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
  ];
  const a = assessAutorater(pairs, { minPairs: 10, minIcc: 0.5 });
  assert.equal(a.enough, false);
  assert.equal(a.calibrated, false);
});

test('assessAutorater: calibrated when enough and icc high', () => {
  const pairs = Array.from({ length: 12 }, (_, i) => ({ human: i, auto: i }));
  const a = assessAutorater(pairs, { minPairs: 10, minIcc: 0.75 });
  assert.equal(a.enough, true);
  assert.equal(a.calibrated, true);
});

test('codePassRate: aggregates suites', () => {
  const r = codePassRate([
    { id: 's1', tests: [{ id: 'a', passed: true }, { id: 'b', passed: false }] },
    { id: 's2', tests: [{ id: 'c', passed: true }] },
  ]);
  assert.equal(r.total, 3);
  assert.equal(r.passed, 2);
  assert.equal(r.failed, 1);
  assert.ok(Math.abs(r.rate - 2 / 3) < 1e-12);
  assert.equal(r.perSuite.length, 2);
});

test('codePassRate: rejects empty suites', () => {
  assert.throws(() => codePassRate([]), TypeError);
});

test('buildCorrectionFeedback: carries query, plan, error', () => {
  const f = buildCorrectionFeedback({ query: 'q', plan: 'p', error: 'e', attempt: 1 });
  assert.deepEqual(f.payload, { query: 'q', plan: 'p', error: 'e' });
  assert.equal(f.remaining, maxCodeRetries() - 1);
  assert.equal(f.exhausted, false);
});

test('buildCorrectionFeedback: rejects attempt beyond budget', () => {
  assert.throws(
    () => buildCorrectionFeedback({ query: 'q', plan: 'p', error: 'e', attempt: maxCodeRetries() + 1 }),
    RangeError,
  );
});

test('buildCorrectionFeedback: rejects empty error', () => {
  assert.throws(() => buildCorrectionFeedback({ query: 'q', plan: 'p', error: '  ', attempt: 1 }), TypeError);
});

test('counterbalancedOrder: each condition appears once per rater', () => {
  const orders = counterbalancedOrder(['A', 'B', 'C'], 6);
  assert.equal(orders.length, 6);
  for (const o of orders) {
    assert.deepEqual([...o].sort(), ['A', 'B', 'C']);
  }
  // position balance: each condition appears in each position twice
  const posCount = {};
  for (const o of orders) {
    o.forEach((c, i) => {
      posCount[`${c}@${i}`] = (posCount[`${c}@${i}`] ?? 0) + 1;
    });
  }
  for (const v of Object.values(posCount)) assert.equal(v, 2);
});

test('summarizeHumanRatings: computes per-question rates and win rates', () => {
  const s = summarizeHumanRatings({
    ratings: [
      { raterId: 'r1', condition: 'A', rubric: { trust: true } },
      { raterId: 'r2', condition: 'A', rubric: { trust: false } },
      { raterId: 'r1', condition: 'B', rubric: { trust: true } },
    ],
    comparisons: [
      { raterId: 'r1', winner: 'A', loser: 'B' },
      { raterId: 'r2', winner: 'A', loser: 'B' },
    ],
  });
  assert.equal(s.conditions.A.questions.trust.rate, 0.5);
  assert.equal(s.conditions.B.questions.trust.rate, 1);
  assert.equal(s.wins.A, 2);
  assert.equal(s.winRates.A, 1);
  assert.equal(s.winRates.B, 0);
});

test('summarizeHumanRatings: rejects non-boolean rubric answer', () => {
  assert.throws(
    () => summarizeHumanRatings({ ratings: [{ raterId: 'r', condition: 'A', rubric: { q: 1 } }] }),
    TypeError,
  );
});

test('apply: rejects ctx without event emitter', () => {
  assert.throws(() => apply({}, {}), TypeError);
});

test('scorePlan: per-dimension ratios exclude gated items', () => {
  const results = Object.fromEntries(DEFAULT_PLAN_RUBRIC.map((i) => [i.id, true]));
  results['tf.1'] = false;
  const r = scorePlan(DEFAULT_PLAN_RUBRIC, results);
  // tf.2 requires tf.1, so only tf.1 stays reachable in the timeframe dimension.
  assert.equal(r.items.find((i) => i.id === 'tf.2').gated, true);
  assert.equal(r.byDimension.timeframe, 0);
  assert.equal(r.byDimension.statisticalTests, 1);
  const all = scorePlan(DEFAULT_PLAN_RUBRIC, Object.fromEntries(DEFAULT_PLAN_RUBRIC.map((i) => [i.id, true])));
  for (const dim of PLAN_RUBRIC_DIMENSIONS) assert.equal(all.byDimension[dim], 1);
});

// ---------------------------------------------------------------------------
// Real DSH Profile runtime check (host contract)
// ---------------------------------------------------------------------------
//
// The host calls this export from the *installed* package in
// `native-profile-self-check` mode as `runtimeCheck(ctx, assert)`: it passes no
// `{ entryId, role }` metadata, and the Profile has already loaded the plugin
// before the check runs. The check therefore has to read
// `phaEvalFeedback.evaluator` back from the host registry and drive it with
// real sessions. Re-applying the plugin here would register a second instance
// and hide real registration / lifecycle defects.

const HOST_METHODS = [
  'rubric',
  'scorePlan',
  'icc31',
  'assessAutorater',
  'codePassRate',
  'buildCorrectionFeedback',
  'maxCodeRetries',
  'counterbalancedOrder',
  'summarizeHumanRatings',
  'recordPlanScore',
  'recordAutoraterPair',
  'recordTestSuites',
  'recordHumanRatings',
  'snapshot',
];

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime check needs the real host context');
  assert.equal(
    typeof ctx.reflect?.get,
    'function',
    'ctx.reflect.get must be available to read the installed service',
  );
  const service = ctx.reflect.get('phaEvalFeedback.evaluator');
  assert.ok(service, 'the installed plugin must register phaEvalFeedback.evaluator');
  for (const method of HOST_METHODS) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }

  // Mechanism 1: six-dimension conditional rubric, driven through the
  // installed instance rather than a locally constructed one.
  const rubric = service.rubric();
  assert.equal(rubric.length, DEFAULT_PLAN_RUBRIC.length, 'installed rubric must keep its declared items');
  const dimensions = [...new Set(rubric.map((item) => item.dimension))].sort();
  assert.deepEqual(dimensions, [...PLAN_RUBRIC_DIMENSIONS].sort(), 'rubric must span the six dimensions');
  const totalPoints = rubric.reduce((sum, item) => sum + item.points, 0);
  const allTrue = Object.fromEntries(rubric.map((item) => [item.id, true]));

  const perfect = service.scorePlan(allTrue);
  assert.equal(perfect.score, 1, 'all-passing plan must score 1');
  assert.equal(perfect.deducted, 0);
  assert.equal(perfect.maxPossible, totalPoints);
  assert.equal(Object.keys(perfect.byDimension).length, PLAN_RUBRIC_DIMENSIONS.length);

  const gated = service.scorePlan({ ...allTrue, 'dt.1': false });
  assert.equal(gated.items.find((item) => item.id === 'dt.2').gated, true, 'dt.2 requires dt.1');
  assert.equal(gated.items.find((item) => item.id === 'dt.3').gated, true, 'dt.3 requires dt.2 transitively');
  assert.ok(gated.score < 1, 'a failed prerequisite must reduce the score');
  assert.throws(() => service.scorePlan({}), TypeError, 'a plan without rubric results must be rejected');

  // Mechanism 2: autorater calibration stays tied to the measured ICC.
  const perfectPairs = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
    { human: 3, auto: 3 },
    { human: 4, auto: 4 },
  ];
  assert.ok(Math.abs(service.icc31(perfectPairs) - 1) < 1e-9, 'perfect agreement must give ICC 1');
  const reversed = [
    { human: 1, auto: 4 },
    { human: 2, auto: 3 },
    { human: 3, auto: 2 },
    { human: 4, auto: 1 },
  ];
  assert.ok(service.icc31(reversed) < 0.5, 'reversed agreement must give a low ICC');
  assert.throws(() => service.icc31([{ human: 1, auto: 1 }]), TypeError, 'ICC needs two pairs');
  const shortCalibration = service.assessAutorater([{ human: 1, auto: 1 }], { minIcc: 0.75, minPairs: 3 });
  assert.equal(shortCalibration.enough, false, 'one pair is below the pair budget');
  assert.equal(shortCalibration.calibrated, false);

  // Mechanism 3: pass-rate accounting.
  const rate = service.codePassRate([
    { id: 'suite', tests: [{ id: 'a', passed: true }, { id: 'b', passed: false }] },
  ]);
  assert.equal(rate.total, 2);
  assert.equal(rate.rate, 0.5);
  assert.throws(() => service.codePassRate([]), TypeError);

  // Mechanism 4: bounded correction feedback.
  assert.equal(service.maxCodeRetries(), maxCodeRetries());
  const feedback = service.buildCorrectionFeedback({ query: 'q', plan: 'p', error: 'boom', attempt: 1 });
  assert.equal(feedback.remaining, service.maxCodeRetries() - 1);
  assert.equal(feedback.exhausted, false);
  assert.equal(feedback.payload.error, 'boom');
  assert.throws(
    () =>
      service.buildCorrectionFeedback({
        query: 'q',
        plan: 'p',
        error: 'boom',
        attempt: service.maxCodeRetries() + 1,
      }),
    RangeError,
  );

  // Mechanism 5: counterbalanced orders and human rating summary.
  const orders = service.counterbalancedOrder(['a', 'b', 'c'], 6);
  assert.equal(orders.length, 6);
  assert.deepEqual(orders[0], ['a', 'b', 'c']);
  assert.deepEqual(orders[1], ['b', 'c', 'a']);
  for (const order of orders) assert.deepEqual([...order].sort(), ['a', 'b', 'c']);
  const humanSummary = service.summarizeHumanRatings({
    ratings: [{ raterId: 'r1', condition: 'a', rubric: { trustworthy: true } }],
    comparisons: [{ raterId: 'r1', winner: 'a', loser: 'b' }],
  });
  assert.equal(humanSummary.conditions.a.questions.trustworthy.rate, 1);
  assert.equal(humanSummary.winRates.a, 1);
  assert.equal(humanSummary.winRates.b, 0);

  // Real sessions: per-session state, event observation, isolation.
  assert.equal(typeof ctx.sessions?.create, 'function', 'the host must expose ctx.sessions.create');
  const sessionA = await Promise.resolve(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }));
  const sessionB = await Promise.resolve(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }));
  assert.ok(sessionA && sessionB, 'the host must create real sessions');
  assert.notEqual(String(sessionA.id), String(sessionB.id), 'each session keeps its own identity');

  const fresh = service.snapshot(sessionA);
  assert.equal(String(fresh.id), String(sessionA.id), 'snapshot must be keyed by the real session');
  assert.equal(fresh.planScores, 0);
  assert.equal(fresh.toolCalls, 0);

  sessionA.append('turn/start', { turn: 0 });
  sessionA.append('step/start', { turn: 0, step: 0 });
  sessionA.append('step/end', { turn: 0, step: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const observed = service.snapshot(sessionA);
  assert.ok(observed.events >= 3, `installed service must observe real session events, saw ${observed.events}`);
  assert.ok(observed.turns >= 1, 'installed service must observe turn/start');
  assert.ok(observed.steps >= 1, 'installed service must observe step/start');

  const scored = service.recordPlanScore(sessionA, allTrue);
  assert.equal(scored.score, 1);
  assert.equal(service.snapshot(sessionA).planScores, 1);
  assert.equal(service.snapshot(sessionB).planScores, 0, 'per-session state must not leak across sessions');

  const pair = service.recordAutoraterPair(sessionA, 2, 2);
  assert.equal(pair.pairs, 1);
  assert.equal(service.recordTestSuites(sessionA, [{ id: 's', tests: [{ id: 't', passed: true }] }]).rate, 1);
  service.recordHumanRatings(
    sessionA,
    [{ raterId: 'r1', condition: 'plan-a', rubric: { trustworthy: true } }],
    [{ raterId: 'r1', winner: 'plan-a', loser: 'plan-b' }],
  );
  const final = service.snapshot(sessionA);
  assert.equal(final.planScores, 1);
  assert.equal(final.autoraterPairs, 1);
  assert.equal(final.testSuites, 1);
  assert.equal(final.humanRatings, 1);
  assert.equal(final.comparisons, 1);

  if (typeof sessionA.dispose === 'function') sessionA.dispose();
  if (typeof sessionB.dispose === 'function') sessionB.dispose();
}