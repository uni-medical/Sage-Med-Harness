// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomInt } from 'node:crypto';

export const name = 'pha-eval-feedback';
export const inject = [];

const PREFIX = 'phaEvalFeedback';
const MAX_CODE_RETRIES = 5;

// ---------------------------------------------------------------------------
// (1) Conditional hierarchical rubric with point deduction
// ---------------------------------------------------------------------------

export const PLAN_RUBRIC_DIMENSIONS = Object.freeze([
  'timeframe',
  'dataTransforms',
  'dataSufficiency',
  'summaryStatistics',
  'statisticalTests',
  'overallAlignment',
]);

// Each item: { id, dimension, points, requires: [itemId...] }
// A conditional hierarchy: an item is only scored when all `requires` items passed.
export const DEFAULT_PLAN_RUBRIC = Object.freeze([
  { id: 'tf.1', dimension: 'timeframe', points: 2, requires: [] },
  { id: 'tf.2', dimension: 'timeframe', points: 1, requires: ['tf.1'] },
  { id: 'dt.1', dimension: 'dataTransforms', points: 3, requires: [] },
  { id: 'dt.2', dimension: 'dataTransforms', points: 2, requires: ['dt.1'] },
  { id: 'dt.3', dimension: 'dataTransforms', points: 1, requires: ['dt.2'] },
  { id: 'ds.1', dimension: 'dataSufficiency', points: 3, requires: [] },
  { id: 'ds.2', dimension: 'dataSufficiency', points: 1, requires: ['ds.1'] },
  { id: 'ss.1', dimension: 'summaryStatistics', points: 2, requires: [] },
  { id: 'ss.2', dimension: 'summaryStatistics', points: 1, requires: ['ss.1'] },
  { id: 'st.1', dimension: 'statisticalTests', points: 2, requires: [] },
  { id: 'st.2', dimension: 'statisticalTests', points: 2, requires: ['st.1'] },
  { id: 'oa.1', dimension: 'overallAlignment', points: 3, requires: [] },
  { id: 'oa.2', dimension: 'overallAlignment', points: 2, requires: ['oa.1'] },
]);

function validateRubric(rubric) {
  if (!Array.isArray(rubric) || rubric.length === 0) {
    throw new TypeError('rubric must be a non-empty array');
  }
  const ids = new Set();
  for (const item of rubric) {
    if (!item || typeof item !== 'object') throw new TypeError('rubric item must be an object');
    if (typeof item.id !== 'string' || item.id.length === 0) throw new TypeError('rubric item id must be a non-empty string');
    if (ids.has(item.id)) throw new TypeError(`duplicate rubric item id: ${item.id}`);
    ids.add(item.id);
    if (!PLAN_RUBRIC_DIMENSIONS.includes(item.dimension)) {
      throw new TypeError(`unknown rubric dimension: ${item.dimension}`);
    }
    if (!Number.isInteger(item.points) || item.points < 0) {
      throw new TypeError(`rubric item ${item.id} points must be a non-negative integer`);
    }
    if (!Array.isArray(item.requires)) throw new TypeError(`rubric item ${item.id} requires must be an array`);
  }
  for (const item of rubric) {
    for (const req of item.requires) {
      if (!ids.has(req)) throw new TypeError(`rubric item ${item.id} requires unknown item ${req}`);
      if (req === item.id) throw new TypeError(`rubric item ${item.id} cannot require itself`);
    }
  }
  return rubric;
}

/**
 * Score a plan against a conditional rubric.
 * `results` maps itemId -> boolean (true = passed / no deduction).
 * Items whose prerequisites did not pass are marked `gated` and contribute 0
 * deduction but are excluded from the max possible score.
 */
export function scorePlan(rubric, results) {
  validateRubric(rubric);
  if (!results || typeof results !== 'object') throw new TypeError('results must be an object');
  const passed = new Map();
  const items = [];
  let deducted = 0;
  let maxPossible = 0;
  for (const item of rubric) {
    const gated = item.requires.some((req) => passed.get(req) !== true);
    if (gated) {
      items.push({ id: item.id, dimension: item.dimension, gated: true, passed: null, deducted: 0 });
      continue;
    }
    const raw = results[item.id];
    if (typeof raw !== 'boolean') {
      throw new TypeError(`missing boolean result for rubric item ${item.id}`);
    }
    passed.set(item.id, raw);
    maxPossible += item.points;
    const d = raw ? 0 : item.points;
    deducted += d;
    items.push({ id: item.id, dimension: item.dimension, gated: false, passed: raw, deducted: d });
  }
  const score = maxPossible === 0 ? 0 : (maxPossible - deducted) / maxPossible;
  const byDimension = {};
  for (const dim of PLAN_RUBRIC_DIMENSIONS) {
    // Passing ratio over the items that are still reachable in this dimension:
    // gated items leave both the numerator and the denominator, exactly like
    // they leave `maxPossible` above.
    const dimItems = items.filter((i) => i.dimension === dim && !i.gated);
    const dimPassed = dimItems.filter((i) => i.passed === true).length;
    byDimension[dim] = dimItems.length === 0 ? null : dimPassed / dimItems.length;
  }
  return { score, deducted, maxPossible, items, byDimension };
}

// ---------------------------------------------------------------------------
// (2) Autorater calibration against human expert annotations
// ---------------------------------------------------------------------------

/**
 * Compute ICC(3,1) from paired human/auto scores, following Shrout & Fleiss:
 * two-way mixed effects, single measurement, CONSISTENCY agreement.
 *
 *   ICC(3,1) = (MSR - MSE) / (MSR + (k - 1) * MSE)
 *
 * This is the statistic the paper reports for autorater calibration against
 * human experts (ICC(3,1) = 0.838). Absolute agreement (ICC(2,1)) is a
 * different estimator: it adds the rater/column term k * (MSC - MSE) / n to
 * the denominator and must not be reported under the ICC(3,1) name.
 *
 * Returns null when the variance is degenerate.
 */
export function icc31(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 2) {
    throw new TypeError('pairs must be an array with at least 2 entries');
  }
  const n = pairs.length;
  for (const p of pairs) {
    if (!p || typeof p.human !== 'number' || typeof p.auto !== 'number') {
      throw new TypeError('each pair must have numeric human and auto scores');
    }
    if (!Number.isFinite(p.human) || !Number.isFinite(p.auto)) {
      throw new TypeError('scores must be finite numbers');
    }
  }
  const k = 2;
  const grand = pairs.reduce((a, p) => a + p.human + p.auto, 0) / (n * k);
  const rowMeans = pairs.map((p) => (p.human + p.auto) / 2);
  const colMeans = [
    pairs.reduce((a, p) => a + p.human, 0) / n,
    pairs.reduce((a, p) => a + p.auto, 0) / n,
  ];
  let ssRows = 0;
  let ssErr = 0;
  for (let i = 0; i < n; i++) {
    ssRows += k * (rowMeans[i] - grand) ** 2;
    for (let j = 0; j < k; j++) {
      const v = j === 0 ? pairs[i].human : pairs[i].auto;
      ssErr += (v - rowMeans[i] - colMeans[j] + grand) ** 2;
    }
  }
  const msRows = ssRows / (n - 1);
  const msErr = ssErr / ((n - 1) * (k - 1));
  // ICC(3,1) consistency denominator. MSCols is deliberately not part of it:
  // the rater/column term belongs to ICC(2,1) absolute agreement.
  const denom = msRows + (k - 1) * msErr;
  if (!Number.isFinite(denom) || denom === 0) return null;
  const value = (msRows - msErr) / denom;
  return Number.isFinite(value) ? value : null;
}

/**
 * Decide whether an autorater is calibrated enough to be used at scale.
 */
export function assessAutorater(pairs, { minIcc = 0.75, minPairs = 10 } = {}) {
  if (!Number.isFinite(minIcc) || minIcc < -1 || minIcc > 1) {
    throw new TypeError('minIcc must be a number in [-1, 1]');
  }
  if (!Number.isInteger(minPairs) || minPairs < 2) {
    throw new TypeError('minPairs must be an integer >= 2');
  }
  if (!Array.isArray(pairs)) throw new TypeError('pairs must be an array');
  const icc = pairs.length >= 2 ? icc31(pairs) : null;
  const enough = pairs.length >= minPairs;
  const calibrated = enough && icc !== null && icc >= minIcc;
  return { icc, pairs: pairs.length, enough, calibrated, minIcc, minPairs };
}

// ---------------------------------------------------------------------------
// (3) Unit-test suite pass-rate metric for generated code
// ---------------------------------------------------------------------------

/**
 * Aggregate per-suite test outcomes into pass rates.
 * suites: [{ id, tests: [{ id, passed }] }]
 */
export function codePassRate(suites) {
  if (!Array.isArray(suites) || suites.length === 0) {
    throw new TypeError('suites must be a non-empty array');
  }
  let total = 0;
  let passed = 0;
  const perSuite = [];
  for (const s of suites) {
    if (!s || typeof s.id !== 'string' || !Array.isArray(s.tests) || s.tests.length === 0) {
      throw new TypeError('each suite must have a string id and a non-empty tests array');
    }
    let sp = 0;
    for (const t of s.tests) {
      if (!t || typeof t.id !== 'string' || typeof t.passed !== 'boolean') {
        throw new TypeError(`suite ${s.id} test entries need string id and boolean passed`);
      }
      total += 1;
      if (t.passed) {
        passed += 1;
        sp += 1;
      }
    }
    perSuite.push({ id: s.id, total: s.tests.length, passed: sp, rate: sp / s.tests.length });
  }
  return { total, passed, failed: total - passed, rate: passed / total, perSuite };
}

// ---------------------------------------------------------------------------
// (4) Self-correction feedback loop payload + retry budget
// ---------------------------------------------------------------------------

/**
 * Build the feedback payload handed back to the code generator after a failed
 * execution. Mirrors the paper's loop: original query + plan + error message.
 */
export function buildCorrectionFeedback({ query, plan, error, attempt }) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('query must be a non-empty string');
  }
  if (typeof plan !== 'string' || plan.trim().length === 0) {
    throw new TypeError('plan must be a non-empty string');
  }
  if (typeof error !== 'string' || error.trim().length === 0) {
    throw new TypeError('error must be a non-empty string');
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new TypeError('attempt must be an integer >= 1');
  }
  if (attempt > MAX_CODE_RETRIES) {
    throw new RangeError(`attempt ${attempt} exceeds retry budget ${MAX_CODE_RETRIES}`);
  }
  return {
    attempt,
    remaining: MAX_CODE_RETRIES - attempt,
    exhausted: attempt >= MAX_CODE_RETRIES,
    payload: { query, plan, error },
  };
}

export function maxCodeRetries() {
  return MAX_CODE_RETRIES;
}

// ---------------------------------------------------------------------------
// (5) Blinded, counterbalanced human rating recorder
// ---------------------------------------------------------------------------

/**
 * Build a Latin-square style counterbalanced presentation order for `k`
 * conditions across `n` raters, so each condition appears in each position
 * roughly equally often.
 */
export function counterbalancedOrder(conditions, raters) {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    throw new TypeError('conditions must be a non-empty array');
  }
  if (!Number.isInteger(raters) || raters < 1) {
    throw new TypeError('raters must be an integer >= 1');
  }
  const k = conditions.length;
  const orders = [];
  for (let r = 0; r < raters; r++) {
    const shift = r % k;
    const order = [];
    for (let i = 0; i < k; i++) order.push(conditions[(i + shift) % k]);
    orders.push(order);
  }
  return orders;
}

/**
 * Record blinded boolean-rubric ratings and side-by-side preferences.
 * ratings: [{ raterId, condition, rubric: { [q]: boolean } }]
 * comparisons: [{ raterId, winner, loser }]
 */
export function summarizeHumanRatings({ ratings, comparisons = [] }) {
  if (!Array.isArray(ratings) || ratings.length === 0) {
    throw new TypeError('ratings must be a non-empty array');
  }
  const byCondition = {};
  for (const r of ratings) {
    if (!r || typeof r.raterId !== 'string' || typeof r.condition !== 'string') {
      throw new TypeError('each rating needs string raterId and condition');
    }
    if (!r.rubric || typeof r.rubric !== 'object') {
      throw new TypeError('each rating needs a rubric object');
    }
    const bucket = (byCondition[r.condition] ??= { raters: new Set(), questions: {} });
    bucket.raters.add(r.raterId);
    for (const [q, v] of Object.entries(r.rubric)) {
      if (typeof v !== 'boolean') throw new TypeError(`rubric answer ${q} must be boolean`);
      const qb = (bucket.questions[q] ??= { yes: 0, total: 0 });
      qb.total += 1;
      if (v) qb.yes += 1;
    }
  }
  const conditions = {};
  for (const [cond, b] of Object.entries(byCondition)) {
    const questions = {};
    for (const [q, qb] of Object.entries(b.questions)) {
      questions[q] = { yes: qb.yes, total: qb.total, rate: qb.yes / qb.total };
    }
    conditions[cond] = { raters: b.raters.size, questions };
  }
  const wins = {};
  for (const c of comparisons) {
    if (!c || typeof c.winner !== 'string' || typeof c.loser !== 'string') {
      throw new TypeError('each comparison needs string winner and loser');
    }
    wins[c.winner] = (wins[c.winner] ?? 0) + 1;
    wins[c.loser] = (wins[c.loser] ?? 0) + 0;
  }
  const totalComparisons = comparisons.length;
  const winRates = {};
  for (const [cond, w] of Object.entries(wins)) {
    winRates[cond] = totalComparisons === 0 ? null : w / totalComparisons;
  }
  return { conditions, comparisons: totalComparisons, wins, winRates };
}

// ---------------------------------------------------------------------------
// DSH plugin wiring: observe real session events, expose a prefixed service
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx with an event emitter is required');
  }
  const minIcc = config.minIcc ?? 0.75;
  const minPairs = config.minPairs ?? 10;
  const rubric = config.rubric ? validateRubric(config.rubric) : DEFAULT_PLAN_RUBRIC;

  const sessions = new Map();

  function stateFor(session) {
    const id = session?.id ?? session?.sessionId ?? 'unknown';
    let s = sessions.get(id);
    if (!s) {
      s = {
        id,
        events: 0,
        turns: 0,
        steps: 0,
        toolCalls: 0,
        toolErrors: 0,
        codeRetries: 0,
        planScores: [],
        autoraterPairs: [],
        testSuites: [],
        humanRatings: [],
        comparisons: [],
      };
      sessions.set(id, s);
    }
    return s;
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') return;
    const s = stateFor(session);
    s.events += 1;
    switch (event.type) {
      case 'turn/start':
        s.turns += 1;
        break;
      case 'step/start':
        s.steps += 1;
        break;
      case 'tool/call':
        s.toolCalls += 1;
        break;
      case 'tool/error':
        s.toolErrors += 1;
        break;
      default:
        break;
    }
  });

  const service = {
    name: `${PREFIX}.evaluator`,
    rubric: () => rubric.map((i) => ({ ...i, requires: [...i.requires] })),
    scorePlan: (results) => scorePlan(rubric, results),
    icc31,
    assessAutorater: (pairs, opts) => assessAutorater(pairs, { minIcc, minPairs, ...opts }),
    codePassRate,
    buildCorrectionFeedback,
    maxCodeRetries,
    counterbalancedOrder,
    summarizeHumanRatings,
    recordPlanScore(session, results) {
      const s = stateFor(session);
      const scored = scorePlan(rubric, results);
      s.planScores.push(scored);
      return scored;
    },
    recordAutoraterPair(session, human, auto) {
      const s = stateFor(session);
      if (typeof human !== 'number' || typeof auto !== 'number') {
        throw new TypeError('human and auto scores must be numbers');
      }
      s.autoraterPairs.push({ human, auto });
      return assessAutorater(s.autoraterPairs, { minIcc, minPairs });
    },
    recordTestSuites(session, suites) {
      const s = stateFor(session);
      const result = codePassRate(suites);
      s.testSuites.push(result);
      return result;
    },
    recordHumanRatings(session, ratings, comparisons) {
      const s = stateFor(session);
      const summary = summarizeHumanRatings({ ratings, comparisons: comparisons ?? [] });
      s.humanRatings.push(...ratings);
      if (comparisons) s.comparisons.push(...comparisons);
      return summary;
    },
    snapshot(session) {
      const s = stateFor(session);
      return {
        id: s.id,
        events: s.events,
        turns: s.turns,
        steps: s.steps,
        toolCalls: s.toolCalls,
        toolErrors: s.toolErrors,
        planScores: s.planScores.length,
        autoraterPairs: s.autoraterPairs.length,
        testSuites: s.testSuites.length,
        humanRatings: s.humanRatings.length,
        comparisons: s.comparisons.length,
      };
    },
  };

  ctx.provide(`${PREFIX}.evaluator`, service);
  return service;
}
