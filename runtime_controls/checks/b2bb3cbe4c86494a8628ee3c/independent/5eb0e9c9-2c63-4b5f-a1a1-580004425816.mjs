/**
 * Independent host-behavior acceptance check for the installed Entry
 * dsh-plugin:user/added/67aeb2542ba505bcd5a84462 (role evaluationFeedback).
 *
 * Paper basis (Nature 659, "The anatomy of a personal health agent"):
 *  - DS task 1: a conditional rubric over six dimensions of methodological
 *    soundness (timeframe, data transforms, data sufficiency, summary
 *    statistics, statistical tests, overall alignment). Items are gated: a
 *    dependent item may only be assessed when its prerequisite was satisfied,
 *    and "errors or omissions lower the final score" (point deduction).
 *  - Autorater calibration: ICC(3,1) = 0.838 against human expert scores.
 *    Shrout & Fleiss ICC(3,1) is two-way mixed, single measurement and
 *    CONSISTENCY; ICC(2,1) absolute agreement adds the rater/column term
 *    k*(MSC-MSE)/n. The two formulas must not be conflated.
 *  - DS task 2: aggregate unit-test pass rate over suites, plus a bounded
 *    self-correction loop that feeds the original query, the plan and the
 *    execution error back, retrying up to five times.
 *  - Human evaluation: counterbalanced (Latin square) presentation, per
 *    condition Boolean rubrics and side-by-side win accounting.
 *
 * The entry declares only observable metrics and records. It does not drive
 * retries, does not guarantee blinding/randomisation and claims no clinical
 * validity; this check verifies exactly that declared scope: the real DSH
 * wiring (service + session/event observer), the mechanism itself, and the
 * bounded feedback payload that is built from a real failing tool result
 * during a real Agent turn.
 *
 * Self-contained: no plugin-source import, no copied self-tests, no
 * inventory/history access, no fabricated ctx or events. Every expectation
 * below is recomputed from the rubric structure returned by the registered
 * service and from the paper's stated definitions.
 */

const SERVICE_NAME = 'phaEvalFeedback.evaluator';
const PAPER_MAX_CODE_RETRIES = 5;
const DIMENSIONS = [
  'timeframe',
  'dataTransforms',
  'dataSufficiency',
  'summaryStatistics',
  'statisticalTests',
  'overallAlignment',
];

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && part.type === 'text' && typeof part.value === 'string') return part.value;
        return '';
      })
      .join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((message) => textOfContent(message && message.content)).join('\n');
}

function requireService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real plugin ctx is required');
  assert.equal(typeof ctx.reflect, 'object', 'the Entry must be applied to a real DSH ctx');
  assert.equal(typeof ctx.reflect.get, 'function', 'ctx.reflect.get must exist');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `the Entry must register the ${SERVICE_NAME} service during apply()`);
  for (const method of [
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
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a function`);
  }
  return service;
}

function rubricTotal(rubric) {
  return rubric.reduce((sum, item) => sum + item.points, 0);
}

function transitiveDependents(rubric, id) {
  const found = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of rubric) {
      if (item.id === id || found.has(item.id)) continue;
      if (item.requires.some((req) => req === id || found.has(req))) {
        found.add(item.id);
        changed = true;
      }
    }
  }
  return found;
}

/**
 * Independent re-derivation of the paper's gating + point-deduction rule.
 *  - an item the rubric fails is scored (it is assessable, so it stays in the
 *    reachable denominator) and its points are deducted;
 *  - an item whose prerequisite failed (directly or transitively) is NOT
 *    assessable: it is excluded from the denominator and from deductions.
 * The old frozen check put failed items into the excluded set and then counted
 * failures inside the excluded set, so `deducted` was always 0 and the score
 * was always 1 while separate assertions demanded a lower score.
 */
function expectedScoring(rubric, results) {
  const failed = new Set();
  for (const item of rubric) {
    if (results[item.id] === false) failed.add(item.id);
  }
  const gated = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of rubric) {
      if (gated.has(item.id) || failed.has(item.id)) continue;
      if (item.requires.some((req) => failed.has(req) || gated.has(req))) {
        gated.add(item.id);
        changed = true;
      }
    }
  }
  const scored = rubric.filter((item) => !gated.has(item.id));
  const deducted = scored
    .filter((item) => failed.has(item.id))
    .reduce((sum, item) => sum + item.points, 0);
  const maxPossible = scored.reduce((sum, item) => sum + item.points, 0);
  const score = maxPossible === 0 ? 0 : (maxPossible - deducted) / maxPossible;
  const byDimension = {};
  for (const dimension of DIMENSIONS) {
    const reachable = scored.filter((item) => item.dimension === dimension);
    byDimension[dimension] =
      reachable.length === 0
        ? null
        : reachable.filter((item) => results[item.id] === true).length / reachable.length;
  }
  return { gatedIds: [...gated].sort(), deducted, maxPossible, score, byDimension };
}

function iccMoments(pairs) {
  const n = pairs.length;
  const k = 2;
  const grand =
    pairs.reduce((sum, pair) => sum + pair.human + pair.auto, 0) / (n * k);
  const rowMeans = pairs.map((pair) => (pair.human + pair.auto) / k);
  const colMeans = [
    pairs.reduce((sum, pair) => sum + pair.human, 0) / n,
    pairs.reduce((sum, pair) => sum + pair.auto, 0) / n,
  ];
  let ssRows = 0;
  let ssCols = 0;
  let ssErr = 0;
  for (let index = 0; index < n; index += 1) {
    const pair = pairs[index];
    const rowMean = (pair.human + pair.auto) / k;
    ssRows += k * (rowMean - grand) ** 2;
    ssErr += (pair.human - rowMean - colMeans[0] + grand) ** 2;
    ssErr += (pair.auto - rowMean - colMeans[1] + grand) ** 2;
  }
  for (const colMean of colMeans) ssCols += n * (colMean - grand) ** 2;
  const msRows = ssRows / (n - 1);
  const msCols = ssCols / (k - 1);
  const msErr = ssErr / ((n - 1) * (k - 1));
  return { n, k, msRows, msCols, msErr };
}

/** Shrout & Fleiss ICC(3,1): two-way mixed, single measurement, consistency. */
function icc31Consistency(pairs) {
  const { msRows, msErr } = iccMoments(pairs);
  const denominator = msRows + (2 - 1) * msErr;
  if (!Number.isFinite(denominator) || denominator === 0) return null;
  return (msRows - msErr) / denominator;
}

/** ICC(2,1): two-way random, single measurement, absolute agreement. */
function icc21Absolute(pairs) {
  const { n, k, msRows, msCols, msErr } = iccMoments(pairs);
  const denominator = msRows + (k - 1) * msErr + (k * (msCols - msErr)) / n;
  if (!Number.isFinite(denominator) || denominator === 0) return null;
  return (msRows - msErr) / denominator;
}

const CODE_SUITES = [
  {
    id: 'suite-descriptive',
    tests: [
      { id: 't1', passed: true },
      { id: 't2', passed: false },
    ],
  },
  {
    id: 'suite-hypothesis',
    tests: [
      { id: 't3', passed: true },
      { id: 't4', passed: false },
      { id: 't5', passed: false },
    ],
  },
];

const HUMAN_RATINGS = [
  { raterId: 'rater-1', condition: 'plan-a', rubric: { trustworthy: true, relevant: true } },
  { raterId: 'rater-2', condition: 'plan-a', rubric: { trustworthy: true, relevant: false } },
  { raterId: 'rater-1', condition: 'plan-b', rubric: { trustworthy: false, relevant: true } },
];

const HUMAN_COMPARISONS = [
  { winner: 'plan-a', loser: 'plan-b' },
  { winner: 'plan-a', loser: 'plan-b' },
  { winner: 'plan-b', loser: 'plan-a' },
];

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(
    role,
    'evaluationFeedback',
    'this Entry is registered as an evaluation-feedback capability',
  );

  const service = requireService(ctx, assert);

  // ---- rubric structure: six dimensions from the paper, conditional items ----
  const rubric = service.rubric();
  assert.ok(Array.isArray(rubric) && rubric.length >= 6, 'rubric() must return a non-empty item list');
  const dimensionSet = [...new Set(rubric.map((item) => item.dimension))].sort();
  assert.deepEqual(
    dimensionSet,
    [...DIMENSIONS].sort(),
    'the rubric must cover exactly the paper’s six methodological dimensions',
  );
  for (const item of rubric) {
    assert.equal(typeof item.id, 'string', 'each rubric item needs a stable id');
    assert.equal(typeof item.points, 'number', `rubric item ${item.id} needs numeric points`);
    assert.ok(item.points > 0, `rubric item ${item.id} must be able to deduct points`);
    assert.ok(Array.isArray(item.requires), `rubric item ${item.id} needs a requires list`);
    assert.ok(
      item.requires.every((req) => rubric.some((other) => other.id === req)),
      `rubric item ${item.id} requires an unknown item`,
    );
  }
  assert.equal(
    new Set(rubric.map((item) => item.id)).size,
    rubric.length,
    'rubric item ids must be unique',
  );
  assert.ok(
    rubric.some((item) => item.requires.length > 0),
    'the rubric must be conditional: at least one item depends on a prerequisite',
  );
  const total = rubricTotal(rubric);

  const allTrue = Object.fromEntries(rubric.map((item) => [item.id, true]));

  // ---- a fully sound plan deducts nothing ----
  const perfect = service.scorePlan(allTrue);
  assert.equal(perfect.score, 1, 'a fully satisfied rubric scores exactly 1');
  assert.equal(perfect.deducted, 0, 'a fully satisfied rubric deducts nothing');
  assert.equal(perfect.maxPossible, total, 'every item is reachable when nothing fails');
  assert.deepEqual(
    perfect.items.map((item) => item.id).sort(),
    rubric.map((item) => item.id).sort(),
    'scorePlan must report one row per rubric item',
  );
  assert.ok(
    perfect.items.every((item) => item.gated === false && item.passed === true),
    'with no failures no item may be gated',
  );

  // ---- a failed prerequisite gates its dependents (paper: conditional items) ----
  const root = rubric
    .filter((item) => item.requires.length === 0)
    .map((item) => ({ item, dependents: transitiveDependents(rubric, item.id).size }))
    .sort((a, b) => b.dependents - a.dependents)[0].item;
  const rootDependents = transitiveDependents(rubric, root.id);
  const rootResults = { ...allTrue, [root.id]: false };
  const expectedRoot = expectedScoring(rubric, rootResults);
  // structure of the fixture itself: the failed root must actually gate items
  assert.ok(rootDependents.size >= 1, 'the deepest prerequisite must have dependents');
  const actualRoot = service.scorePlan(rootResults);
  assert.deepEqual(
    actualRoot.items.filter((item) => item.gated === true).map((item) => item.id).sort(),
    expectedRoot.gatedIds,
    'exactly the transitive dependents of the failed prerequisite must be gated',
  );
  assert.deepEqual(
    actualRoot.items.filter((item) => item.gated === true).map((item) => item.id).sort(),
    [...rootDependents].sort(),
    'gating must follow the declared prerequisite chain',
  );
  assert.equal(
    actualRoot.maxPossible,
    total - rubric.filter((item) => rootDependents.has(item.id)).reduce((sum, item) => sum + item.points, 0),
    'gated items leave the reachable denominator; the failed but assessable root stays in it',
  );
  assert.equal(
    actualRoot.deducted,
    root.points,
    'a failed assessable prerequisite deducts exactly its own points',
  );
  assert.equal(actualRoot.deducted, expectedRoot.deducted, 'independent deduction re-derivation');
  assert.ok(actualRoot.score < 1, 'a failed prerequisite must lower the score');
  assert.ok(
    Math.abs(actualRoot.score - expectedRoot.score) < 1e-12,
    `gated score must equal (maxPossible-deducted)/maxPossible; got ${actualRoot.score}, expected ${expectedRoot.score}`,
  );

  // ---- a failed leaf stays in the denominator and lowers the score ----
  const leaf = rubric.find(
    (item) =>
      item.requires.length > 0 &&
      !rubric.some((other) => other.requires.includes(item.id)),
  );
  assert.ok(leaf, 'the rubric must contain at least one leaf item');
  const leafResults = { ...allTrue, [leaf.id]: false };
  const expectedLeaf = expectedScoring(rubric, leafResults);
  const actualLeaf = service.scorePlan(leafResults);
  assert.deepEqual(expectedLeaf.gatedIds, [], 'failing a leaf gates nothing');
  assert.equal(actualLeaf.maxPossible, total, 'a failed assessable leaf must stay in the denominator');
  assert.equal(actualLeaf.deducted, leaf.points, 'a failed leaf deducts its own points');
  assert.equal(actualLeaf.score, expectedLeaf.score, 'leaf-failure score re-derivation');
  assert.ok(actualLeaf.score < 1, 'a failed leaf must lower the score');

  // ---- two independent failures deduct additively ----
  const secondRoot = rubric.find(
    (item) =>
      item.requires.length === 0 &&
      item.id !== root.id &&
      !rootDependents.has(item.id),
  );
  assert.ok(secondRoot, 'the rubric needs a second independent prerequisite');
  const twoResults = { ...allTrue, [root.id]: false, [secondRoot.id]: false };
  const expectedTwo = expectedScoring(rubric, twoResults);
  const actualTwo = service.scorePlan(twoResults);
  assert.equal(actualTwo.deducted, expectedTwo.deducted, 'independent failures deduct additively');
  assert.equal(actualTwo.deducted, root.points + secondRoot.points, 'both failed points are deducted');
  assert.equal(actualTwo.maxPossible, expectedTwo.maxPossible, 'two-failure reachable denominator');
  assert.ok(Math.abs(actualTwo.score - expectedTwo.score) < 1e-12, 'two-failure score re-derivation');
  assert.ok(actualTwo.score < actualLeaf.score, 'more failed points must lower the score further');

  // ---- per-dimension rates: gated excluded, failed-but-assessable counted as not passed ----
  for (const fixture of [rootResults, leafResults, twoResults]) {
    const expected = expectedScoring(rubric, fixture).byDimension;
    const actual = service.scorePlan(fixture).byDimension;
    assert.deepEqual(
      Object.keys(actual).sort(),
      [...DIMENSIONS].sort(),
      'byDimension must report all six dimensions',
    );
    for (const dimension of DIMENSIONS) {
      if (expected[dimension] === null) {
        assert.equal(
          actual[dimension],
          null,
          `dimension ${dimension} has no reachable item and must be null, not 0 or 1`,
        );
      } else {
        assert.ok(
          typeof actual[dimension] === 'number' &&
            Math.abs(actual[dimension] - expected[dimension]) < 1e-12,
          `dimension ${dimension} rate must be passed/reachable; got ${actual[dimension]}, expected ${expected[dimension]}`,
        );
      }
    }
  }

  // ---- invalid and repeated input ----
  assert.throws(() => service.scorePlan({}), TypeError, 'missing boolean results must be rejected');
  assert.throws(
    () => service.scorePlan({ ...allTrue, [root.id]: 'yes' }),
    TypeError,
    'non-boolean results must be rejected',
  );
  assert.throws(() => service.scorePlan(null), TypeError, 'a null result map must be rejected');
  const firstRead = service.rubric();
  const mutated = service.rubric();
  mutated[0].points += 7;
  mutated[0].dimension = 'mutated';
  assert.deepEqual(service.rubric(), firstRead, 'rubric() must hand out defensive copies');
  const repeated = service.scorePlan(rootResults);
  assert.deepEqual(repeated, actualRoot, 'scoring the same results twice must be idempotent');

  // ---- ICC: satisfiable calibration properties ----
  const perfectPairs = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
    { human: 3, auto: 3 },
    { human: 4, auto: 4 },
  ];
  const perfectIcc = service.icc31(perfectPairs);
  assert.ok(
    typeof perfectIcc === 'number' && Math.abs(perfectIcc - 1) < 1e-9,
    'identical human/autorater scores give ICC 1',
  );
  const reversedPairs = [
    { human: 1, auto: 4 },
    { human: 2, auto: 3 },
    { human: 3, auto: 2 },
    { human: 4, auto: 1 },
  ];
  const reversedIcc = service.icc31(reversedPairs);
  assert.ok(
    typeof reversedIcc === 'number' && reversedIcc < 0.5,
    'systematically reversed autorater scores must not look like agreement',
  );
  assert.throws(() => service.icc31([]), TypeError, 'an empty calibration sample must be rejected');
  assert.throws(
    () => service.icc31([{ human: 1 }]),
    TypeError,
    'calibration pairs need both human and auto scores',
  );
  assert.throws(
    () => service.icc31([{ human: 1, auto: 1 }]),
    TypeError,
    'a single calibration pair cannot estimate an ICC',
  );

  // A moderate-agreement sample whose true value (0.923 consistency, 0.8
  // absolute agreement) lies inside (0.5, 0.99) under either formula: the
  // threshold behaviour below therefore never depends on which formula the
  // implementation currently uses.
  const midPairs = [
    { human: 1, auto: 2 },
    { human: 2, auto: 3 },
    { human: 3, auto: 3 },
    { human: 4, auto: 5 },
  ];
  const midIcc = service.icc31(midPairs);
  assert.ok(
    typeof midIcc === 'number' && midIcc > 0.5 && midIcc < 0.99,
    'the moderate-agreement fixture must land strictly between the calibration thresholds',
  );
  const tooStrict = service.assessAutorater(midPairs, { minPairs: 4, minIcc: 0.99 });
  assert.equal(tooStrict.enough, true, 'four pairs satisfy a minimum of four pairs');
  assert.equal(tooStrict.calibrated, false, 'a stricter ICC threshold must not report calibrated');
  const loose = service.assessAutorater(midPairs, { minPairs: 4, minIcc: 0.5 });
  assert.equal(loose.calibrated, true, 'a threshold below the measured ICC reports calibrated');
  const scarce = service.assessAutorater(midPairs, { minPairs: 5, minIcc: 0.5 });
  assert.equal(scarce.enough, false, 'too few pairs must be reported as not enough');
  assert.equal(scarce.calibrated, false, 'calibration must require enough pairs');
  assert.equal(scarce.pairs, 4, 'the assessment reports the observed pair count');

  // ---- unit-test pass rate over suites (paper DS task 2) ----
  const passRate = service.codePassRate(CODE_SUITES);
  assert.equal(passRate.total, 5, 'pass rate counts every test in every suite');
  assert.equal(passRate.passed, 2, 'pass rate counts passed tests');
  assert.equal(passRate.failed, 3, 'pass rate counts failed tests');
  assert.ok(Math.abs(passRate.rate - 2 / 5) < 1e-12, 'aggregate rate must be passed/total');
  assert.equal(passRate.perSuite.length, 2, 'per-suite rates must be reported');
  const suiteA = passRate.perSuite.find((suite) => suite.id === 'suite-descriptive');
  const suiteB = passRate.perSuite.find((suite) => suite.id === 'suite-hypothesis');
  assert.ok(suiteA && Math.abs(suiteA.rate - 0.5) < 1e-12, 'per-suite rate for suite-a');
  assert.ok(suiteB && Math.abs(suiteB.rate - 1 / 3) < 1e-12, 'per-suite rate for suite-b');
  assert.throws(() => service.codePassRate([]), TypeError, 'an empty suite list must be rejected');
  assert.throws(
    () => service.codePassRate([{ id: 's', tests: [{ id: 't', passed: 'yes' }] }]),
    TypeError,
    'non-boolean test outcomes must be rejected',
  );

  // ---- bounded self-correction feedback (paper: up to five retries) ----
  assert.equal(
    service.maxCodeRetries(),
    PAPER_MAX_CODE_RETRIES,
    'the paper’s correction loop is bounded by five retries',
  );
  const feedback = service.buildCorrectionFeedback({
    query: 'q',
    plan: 'p',
    error: 'E',
    attempt: 2,
  });
  assert.deepEqual(
    feedback.payload,
    { query: 'q', plan: 'p', error: 'E' },
    'the feedback payload must carry the original query, plan and execution error',
  );
  assert.equal(feedback.remaining, 3, 'attempt 2 of 5 leaves three retries');
  assert.equal(feedback.exhausted, false, 'attempt 2 is not the last allowed attempt');
  const lastAttempt = service.buildCorrectionFeedback({
    query: 'q',
    plan: 'p',
    error: 'E',
    attempt: PAPER_MAX_CODE_RETRIES,
  });
  assert.equal(lastAttempt.remaining, 0, 'the fifth attempt consumes the budget');
  assert.equal(lastAttempt.exhausted, true, 'the fifth attempt exhausts the budget');
  assert.throws(
    () =>
      service.buildCorrectionFeedback({
        query: 'q',
        plan: 'p',
        error: 'E',
        attempt: PAPER_MAX_CODE_RETRIES + 1,
      }),
    RangeError,
    'a sixth attempt must be rejected instead of retried forever',
  );
  assert.throws(
    () => service.buildCorrectionFeedback({ query: 'q', plan: 'p', error: '   ', attempt: 1 }),
    TypeError,
    'feedback without a real error is meaningless',
  );
  assert.throws(
    () => service.buildCorrectionFeedback({ query: 'q', plan: 'p', error: 'E', attempt: 0 }),
    TypeError,
    'the first correction attempt is attempt 1',
  );

  // ---- counterbalancing and human-rating accounting ----
  const conditions = ['plan-a', 'plan-b', 'plan-c'];
  const orders = service.counterbalancedOrder(conditions, 6);
  assert.ok(Array.isArray(orders) && orders.length === 6, 'one order per rater');
  for (const order of orders) {
    assert.deepEqual(
      [...order].sort(),
      [...conditions].sort(),
      'every rater sees every condition exactly once',
    );
  }
  const positionCounts = conditions.map(() => Object.fromEntries(conditions.map((c) => [c, 0])));
  orders.forEach((order) => order.forEach((condition, index) => (positionCounts[index][condition] += 1)));
  for (const counts of positionCounts) {
    assert.deepEqual(
      counts,
      { 'plan-a': 2, 'plan-b': 2, 'plan-c': 2 },
      'counterbalancing must spread every condition evenly over presentation positions',
    );
  }
  assert.throws(() => service.counterbalancedOrder([], 3), TypeError, 'empty conditions must be rejected');
  assert.throws(
    () => service.counterbalancedOrder(conditions, 0),
    TypeError,
    'zero raters must be rejected',
  );

  const summary = service.summarizeHumanRatings({
    ratings: HUMAN_RATINGS,
    comparisons: HUMAN_COMPARISONS,
  });
  assert.equal(summary.conditions['plan-a'].raters, 2, 'plan-a was rated by two raters');
  assert.deepEqual(
    summary.conditions['plan-a'].questions.trustworthy,
    { yes: 2, total: 2, rate: 1 },
    'plan-a trustworthy passes for both raters',
  );
  assert.deepEqual(
    summary.conditions['plan-a'].questions.relevant,
    { yes: 1, total: 2, rate: 0.5 },
    'plan-a relevant passes for one of two raters',
  );
  assert.equal(summary.conditions['plan-b'].questions.trustworthy.rate, 0, 'plan-b trustworthy rate');
  assert.equal(summary.comparisons, 3, 'every side-by-side comparison is counted');
  assert.deepEqual(summary.wins, { 'plan-a': 2, 'plan-b': 1 }, 'win counts per condition');
  assert.ok(Math.abs(summary.winRates['plan-a'] - 2 / 3) < 1e-12, 'plan-a win rate');
  assert.ok(Math.abs(summary.winRates['plan-b'] - 1 / 3) < 1e-12, 'plan-b win rate');
  assert.throws(
    () =>
      service.summarizeHumanRatings({
        ratings: [
          { raterId: 'r', condition: 'plan-a', rubric: { trustworthy: 'yes' } },
        ],
        comparisons: [],
      }),
    TypeError,
    'human rubric answers must be Boolean',
  );
  assert.throws(
    () => service.summarizeHumanRatings({ ratings: [], comparisons: [] }),
    TypeError,
    'an empty human rating is not a summary',
  );

  // ---- real DSH sessions: recording, observation, per-session isolation ----
  const sessionA = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionB = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(sessionA && sessionB, 'the host must create real sessions');
  assert.ok(
    sessionA.id !== sessionB.id,
    'the isolation fixture needs two distinct real sessions',
  );
  try {
    const recordedPerfect = service.recordPlanScore(sessionA, allTrue);
    assert.equal(recordedPerfect.score, 1, 'recordPlanScore returns the scored plan');
    assert.equal(
      service.snapshot(sessionA).planScores,
      1,
      'the real session must expose the recorded plan evaluation',
    );
    service.recordPlanScore(sessionA, allTrue);
    assert.equal(
      service.snapshot(sessionA).planScores,
      2,
      'repeated plan evaluations on the same session accumulate instead of overwriting',
    );
    const recordedRate = service.recordTestSuites(sessionA, CODE_SUITES);
    assert.ok(Math.abs(recordedRate.rate - 2 / 5) < 1e-12, 'recordTestSuites returns the pass rate');
    assert.equal(service.snapshot(sessionA).testSuites, 1, 'test-suite evidence is recorded');
    const recordedHuman = service.recordHumanRatings(
      sessionA,
      HUMAN_RATINGS,
      HUMAN_COMPARISONS,
    );
    assert.equal(recordedHuman.conditions['plan-a'].raters, 2, 'recordHumanRatings returns the summary');
    const snapshotA = service.snapshot(sessionA);
    assert.equal(snapshotA.humanRatings, HUMAN_RATINGS.length, 'every human rating is recorded');
    assert.equal(snapshotA.comparisons, HUMAN_COMPARISONS.length, 'every comparison is recorded');
    assert.throws(
      () => service.recordPlanScore(sessionA, {}),
      TypeError,
      'invalid plan evidence must be rejected before it is recorded',
    );
    assert.equal(
      service.snapshot(sessionA).planScores,
      2,
      'a rejected record must not change session state',
    );
    const snapshotB = service.snapshot(sessionB);
    assert.equal(snapshotB.planScores, 0, 'sessions must not share plan evidence');
    assert.equal(snapshotB.testSuites, 0, 'sessions must not share suite evidence');
    assert.equal(snapshotB.humanRatings, 0, 'sessions must not share human ratings');
    assert.equal(snapshotB.events, 0, 'a fresh session has no observed events');
  } finally {
    for (const session of [sessionA, sessionB]) {
      if (session && typeof session.dispose === 'function') session.dispose();
    }
  }

  // ---- paper formula: ICC(3,1) is consistency, not absolute agreement ----
  // Placed last so every other behaviour is exercised before this deviation.
  const oldFixture = [
    { human: 1, auto: 1 },
    { human: 2, auto: 2 },
    { human: 3, auto: 4 },
    { human: 4, auto: 5 },
  ];
  const measuredOld = service.icc31(oldFixture);
  assert.ok(
    typeof measuredOld === 'number' &&
      Math.abs(measuredOld - icc31Consistency(oldFixture)) < 1e-9,
    `the frozen fixture [1,1;2,2;3,4;4,5] must score its ICC(3,1) consistency ${icc31Consistency(
      oldFixture,
    )} (absolute agreement would be ${icc21Absolute(
      oldFixture,
    )}), so the old "ICC must stay below 0.9" bound was unsatisfiable`,
  );
  const consistency = icc31Consistency(midPairs);
  const absolute = icc21Absolute(midPairs);
  assert.ok(
    Math.abs(consistency - absolute) > 0.1,
    'the discriminating fixture must separate the two ICC formulas',
  );
  const measured = service.icc31(midPairs);
  assert.ok(typeof measured === 'number', 'icc31 must return a number for a valid sample');
  assert.ok(
    Math.abs(measured - consistency) < 1e-9,
    `icc31 must implement the paper’s ICC(3,1) consistency estimator (paper reports ICC(3,1)=0.838); got ${measured}, expected ${consistency}, while the absolute-agreement value is ${absolute}`,
  );
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', 'integration runs under the real evaluation-feedback role');
  assert.equal(typeof runTask, 'function', 'the host must provide runTask');
  const service = requireService(ctx, assert);
  const rubric = service.rubric();
  const allTrue = Object.fromEntries(rubric.map((item) => [item.id, true]));
  const root = rubric
    .filter((item) => item.requires.length === 0)
    .map((item) => ({ item, dependents: transitiveDependents(rubric, item.id).size }))
    .sort((a, b) => b.dependents - a.dependents)[0].item;
  const gatedResults = { ...allTrue, [root.id]: false };
  const expectedGated = expectedScoring(rubric, gatedResults);

  const prompt1 =
    '运行一次会失败的代码执行，保留真实错误输出，并据此生成下一轮纠正反馈。';
  let realErrorLine = null;
  let sessionId = null;

  const task1 = await runTask({
    prompt: prompt1,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: '运行失败的代码执行以取得真实错误反馈',
          command: "printf 'boom: sleep-duration check failed\\n'; exit 3",
        },
      },
      '已读取真实失败输出与退出码，并据此生成了有界的纠正反馈。',
    ],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'runTask must expose the real Agent and its real session');
      sessionId = String(agent.session.id);
      const definitions = ctx.tools.definitions(agent);
      assert.ok(
        Array.isArray(definitions) && definitions.length > 0,
        'the real Agent turn must have model-visible tools',
      );
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the native bash tool must be available to the driven turn');
      assert.equal(bash.parameters.type, 'object', 'bash parameters must be a JSON Schema object');
      assert.ok(Array.isArray(bash.parameters.required), 'bash parameters need a required list');
      assert.ok(
        bash.parameters.required.includes('command') &&
          bash.parameters.required.includes('description'),
        'the native bash contract requires both description and command',
      );
      assert.ok(
        bash.parameters.properties && bash.parameters.properties.command,
        'bash must declare its command parameter',
      );
      // Seed real per-session evidence, then let the real turn run.
      const seeded = service.recordPlanScore(agent.session, allTrue);
      assert.equal(seeded.score, 1, 'the seeded sound plan scores 1 on the real session');
      assert.equal(
        service.snapshot(agent.session).planScores,
        1,
        'plan evaluation evidence is visible on the real session before the turn',
      );
    },
    after: async (agent, { requests, events }) => {
      assert.equal(
        String(agent.session.id),
        sessionId,
        'the plugin observer and the Agent must share one real session',
      );
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'a tool round trip needs two requests');
      assert.ok(Array.isArray(events) && events.length > 0, 'a real turn must emit session events');
      assert.ok(
        requestText(requests[0]).includes('会失败的代码执行'),
        'the task prompt must reach the model request',
      );
      const calls = events.filter((event) => event && event.type === 'tool/call');
      assert.equal(calls.length, 1, 'the model requested exactly one tool call');
      const results = events.filter((event) => event && event.type === 'tool/result');
      assert.equal(results.length, 1, 'the tool call produced exactly one result');
      const resultText = textOfContent(results[0].data && results[0].data.message
        ? results[0].data.message.content
        : undefined);
      assert.ok(
        resultText.includes('[exit code: 3]'),
        'the native bash result must report the failing exit code in its body',
      );
      const lastRequest = requests[requests.length - 1];
      assert.ok(
        requestText(lastRequest).includes('[exit code: 3]'),
        'the real failure must be model-visible in the next request',
      );
      const snapshot = service.snapshot(agent.session);
      assert.ok(snapshot.events > 0, 'the plugin must observe the real session’s events');
      assert.ok(snapshot.turns >= 1, 'the plugin must count the real turn');
      assert.ok(snapshot.steps >= 1, 'the plugin must count assistant steps');
      assert.equal(snapshot.toolCalls, 1, 'the plugin must count the real tool call');
      assert.equal(snapshot.planScores, 1, 'the seeded plan evidence survives the real turn');

      const lines = resultText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      realErrorLine = lines.find((line) => line.includes('boom: sleep-duration check failed')) || null;
      assert.ok(realErrorLine, 'the real failing output must be observable for feedback');

      const feedback = service.buildCorrectionFeedback({
        query: prompt1,
        plan: '计划：比较活跃日与非活跃日的深睡时长',
        error: realErrorLine,
        attempt: 2,
      });
      assert.equal(
        feedback.payload.error,
        realErrorLine,
        'the correction feedback must carry the real execution error, not a placeholder',
      );
      assert.equal(
        feedback.remaining,
        service.maxCodeRetries() - 2,
        'the feedback reports the remaining retry budget',
      );
      const exhausted = service.buildCorrectionFeedback({
        query: prompt1,
        plan: '计划：比较活跃日与非活跃日的深睡时长',
        error: realErrorLine,
        attempt: service.maxCodeRetries(),
      });
      assert.equal(exhausted.exhausted, true, 'the last allowed attempt reports exhaustion');
      assert.throws(
        () =>
          service.buildCorrectionFeedback({
            query: prompt1,
            plan: '计划：比较活跃日与非活跃日的深睡时长',
            error: realErrorLine,
            attempt: service.maxCodeRetries() + 1,
          }),
        RangeError,
        'the mechanism must refuse to extend the retry budget',
      );

      const gated = service.recordPlanScore(agent.session, gatedResults);
      assert.ok(gated.score < 1, 'a failed prerequisite lowers the recorded plan score');
      assert.equal(gated.deducted, expectedGated.deducted, 'recorded gated scoring matches the rule');
      assert.equal(
        service.snapshot(agent.session).planScores,
        2,
        'evaluation evidence accumulates on the real session during the turn',
      );

      const other = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
      assert.ok(other && String(other.id) !== String(agent.session.id), 'the isolation session must differ');
      try {
        const otherSnapshot = service.snapshot(other);
        assert.equal(otherSnapshot.planScores, 0, 'plan evidence must not leak between sessions');
        assert.equal(otherSnapshot.toolCalls, 0, 'tool-call counts must not leak between sessions');
        assert.equal(otherSnapshot.events, 0, 'event counts must not leak between sessions');
      } finally {
        if (typeof other.dispose === 'function') other.dispose();
      }
    },
  });

  assert.ok(task1 && Array.isArray(task1.requests), 'runTask must report the model requests');
  assert.ok(Array.isArray(task1.events), 'runTask must report the session events');
  assert.ok(realErrorLine, 'the first task must have produced a real error line');

  const prompt2 = '统计代码生成的单元测试通过率，并按重试预算给出下一轮纠正反馈。';
  const task2 = await runTask({
    prompt: prompt2,
    responses: ['通过率与有界纠正反馈已统计完成。'],
    before: async (agent) => {
      assert.ok(agent && agent.session, 'the second task drives a real session too');
      const rate = service.recordTestSuites(agent.session, CODE_SUITES);
      assert.equal(rate.total, 5, 'the second task counts all five unit tests');
      assert.equal(rate.passed, 2, 'the second task counts the two passing tests');
      assert.ok(Math.abs(rate.rate - 2 / 5) < 1e-12, 'the second task reports the paper’s pass rate');
      const firstSuite = rate.perSuite.find((suite) => suite.id === 'suite-descriptive');
      assert.ok(firstSuite && Math.abs(firstSuite.rate - 0.5) < 1e-12, 'per-suite rate is reported');
      assert.throws(
        () => service.recordTestSuites(agent.session, []),
        TypeError,
        'empty suite evidence is rejected on a real session',
      );
      assert.equal(
        service.snapshot(agent.session).testSuites,
        1,
        'rejected suite evidence must not be recorded',
      );
      let assessment = null;
      for (let index = 0; index < 10; index += 1) {
        assessment = service.recordAutoraterPair(agent.session, index, index);
      }
      assert.equal(assessment.pairs, 10, 'the calibration sample reports its size');
      assert.equal(assessment.enough, true, 'ten pairs satisfy the declared minimum of ten');
      assert.ok(
        typeof assessment.icc === 'number' && Math.abs(assessment.icc - 1) < 1e-9,
        'identical human/autorater scores calibrate at ICC 1',
      );
      assert.equal(assessment.calibrated, true, 'enough agreeing pairs must report calibrated');
      assert.equal(
        service.snapshot(agent.session).autoraterPairs,
        10,
        'every autorater pair is recorded on the real session',
      );
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the second task needs a model request');
      assert.ok(Array.isArray(events) && events.length >= 1, 'the second task emits real session events');
      assert.ok(
        requestText(requests[0]).includes('单元测试通过率'),
        'the second task prompt must reach the model request',
      );
      const snapshot = service.snapshot(agent.session);
      assert.equal(snapshot.testSuites, 1, 'suite evidence persists across the real turn');
      assert.equal(snapshot.autoraterPairs, 10, 'calibration evidence persists across the real turn');
      assert.ok(snapshot.turns >= 1, 'the second task turn is observed');
      assert.ok(snapshot.events > 0, 'the second task events are observed');
      const feedback = service.buildCorrectionFeedback({
        query: prompt2,
        plan: '计划：统计 173 个单元测试的通过率',
        error: realErrorLine,
        attempt: service.maxCodeRetries(),
      });
      assert.equal(
        feedback.payload.error,
        realErrorLine,
        'the second task’s bounded feedback carries the real execution error',
      );
      assert.equal(feedback.remaining, 0, 'the second task consumes the last allowed attempt');
      assert.equal(feedback.exhausted, true, 'the second task reports that the budget is exhausted');
      assert.equal(
        feedback.payload.query,
        prompt2,
        'the feedback keeps the original query so the correction is grounded',
      );
    },
  });

  assert.ok(task2 && Array.isArray(task2.requests), 'the second task reports its model requests');
  assert.ok(Array.isArray(task2.events), 'the second task reports its session events');
  assert.equal(
    service.maxCodeRetries(),
    PAPER_MAX_CODE_RETRIES,
    'the driven correction loop is bounded by five retries',
  );
}