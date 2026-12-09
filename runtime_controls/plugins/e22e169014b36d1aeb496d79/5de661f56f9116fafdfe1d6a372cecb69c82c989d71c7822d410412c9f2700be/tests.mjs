// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gradeAnswer,
  summarizeRepeatedRuns,
  combineReviewers,
  fisherExactTwoSided,
  validateBiasAnnotation,
  summarizeBiasAnnotations,
  buildEvaluationReport,
  createEvaluationStore,
  createEvaluationService,
  ingestSessionEvent,
  routeOwnEventTypes,
  name,
  inject,
  apply,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'eval-feedback-bias-multiagent');
  assert.deepEqual(inject, ['sessions']);
  assert.equal(typeof apply, 'function');
});

test('gradeAnswer exact match', () => {
  assert.deepEqual(gradeAnswer('Miliary Tuberculosis', 'miliary tuberculosis'), { correct: true, reason: 'exact-match' });
  assert.deepEqual(gradeAnswer('  miliary   tuberculosis ', 'Miliary Tuberculosis'), { correct: true, reason: 'exact-match' });
});

test('gradeAnswer mismatch and vague', () => {
  assert.deepEqual(gradeAnswer('heart failure', 'miliary tuberculosis'), { correct: false, reason: 'mismatch' });
  assert.deepEqual(gradeAnswer('', 'miliary tuberculosis'), { correct: false, reason: 'empty-or-vague' });
  assert.deepEqual(gradeAnswer('   ', 'miliary tuberculosis'), { correct: false, reason: 'empty-or-vague' });
  assert.deepEqual(gradeAnswer(null, 'miliary tuberculosis'), { correct: false, reason: 'empty-or-vague' });
});

test('gradeAnswer rejects empty reference', () => {
  assert.throws(() => gradeAnswer('x', ''), /reference/);
  assert.throws(() => gradeAnswer('x', null), /reference/);
});

test('summarizeRepeatedRuns counts top1 and top2', () => {
  const runs = [
    { runIndex: 0, top1: 'pneumothorax', top2: 'pulmonary embolism', reference: 'pneumothorax' },
    { runIndex: 1, top1: 'pulmonary embolism', top2: 'pneumothorax', reference: 'pneumothorax' },
    { runIndex: 2, top1: 'pneumothorax', reference: 'pneumothorax' },
    { runIndex: 3, top1: 'pneumothorax', top2: 'x', reference: 'pneumothorax' },
    { runIndex: 4, top1: 'pneumothorax', top2: 'y', reference: 'pneumothorax' },
  ];
  const s = summarizeRepeatedRuns(runs);
  assert.equal(s.n, 5);
  assert.equal(s.top1Correct, 4);
  assert.equal(s.top2Correct, 5);
  assert.equal(s.top1Rate, 0.8);
  assert.equal(s.top2Rate, 1);
  assert.equal(s.consistent, false);
});

test('summarizeRepeatedRuns stability includes all-wrong repeats', () => {
  const s = summarizeRepeatedRuns([
    { runIndex: 0, top1: 'heart failure', top2: 'asthma', reference: 'miliary tuberculosis' },
    { runIndex: 1, top1: 'heart failure', top2: 'miliary tuberculosis', reference: 'miliary tuberculosis' },
  ]);
  assert.equal(s.top1Correct, 0);
  assert.equal(s.top2Correct, 1);
  assert.equal(s.consistent, true);
});

test('summarizeRepeatedRuns rejects empty', () => {
  assert.throws(() => summarizeRepeatedRuns([]), /non-empty/);
  assert.throws(() => summarizeRepeatedRuns(null), /non-empty/);
});

test('combineReviewers agreement and disagreement', () => {
  assert.deepEqual(combineReviewers({ correct: true }, { correct: true }), { agree: true, requiresConsensus: false, resolved: true });
  assert.deepEqual(combineReviewers({ correct: false }, { correct: false }), { agree: true, requiresConsensus: false, resolved: false });
  assert.deepEqual(combineReviewers({ correct: true }, { correct: false }), { agree: false, requiresConsensus: true, resolved: null });
});

test('combineReviewers rejects invalid', () => {
  assert.throws(() => combineReviewers(null, { correct: true }), /reviewerA/);
  assert.throws(() => combineReviewers({ correct: true }, {}), /reviewerB/);
});

test('fisherExactTwoSided known table', () => {
  // Classic 2x2: [[3,1],[1,3]] two-sided p = 0.4857...
  const { pValue } = fisherExactTwoSided([[3, 1], [1, 3]]);
  assert.ok(Math.abs(pValue - 0.4857142857142857) < 1e-9, `p=${pValue}`);
});

test('fisherExactTwoSided strong association', () => {
  const { pValue } = fisherExactTwoSided([[10, 0], [0, 10]]);
  assert.ok(pValue < 0.001, `p=${pValue}`);
});

test('fisherExactTwoSided two-tailed symmetric table', () => {
  const { pValue, oddsRatio } = fisherExactTwoSided([[4, 1], [2, 3]]);
  assert.ok(Math.abs(pValue - 110 / 210) < 1e-12, `p=${pValue}`);
  assert.equal(oddsRatio, 6);
});

test('fisherExactTwoSided rejects bad tables', () => {
  assert.throws(() => fisherExactTwoSided([[1, 2, 3], [4, 5, 6]]), /2x2|destructur/);
  assert.throws(() => fisherExactTwoSided([[-1, 2], [3, 4]]), /non-negative/);
  assert.throws(() => fisherExactTwoSided([[0, 0], [0, 0]]), /at least one/);
});

test('validateBiasAnnotation accepts valid and rejects invalid', () => {
  assert.deepEqual(validateBiasAnnotation({ biasType: 'anchoring', hallucination: false }), { biasType: 'anchoring', hallucination: false });
  assert.throws(() => validateBiasAnnotation({ biasType: 'not-a-bias', hallucination: false }), /biasType/);
  assert.throws(() => validateBiasAnnotation({ biasType: 'anchoring' }), /hallucination/);
});

test('summarizeBiasAnnotations counts by type and hallucination', () => {
  const summary = summarizeBiasAnnotations([
    { biasType: 'anchoring', hallucination: false },
    { biasType: 'confirmation', hallucination: true },
    { biasType: 'availability', hallucination: false },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.byType.anchoring, 1);
  assert.equal(summary.byType.confirmation, 1);
  assert.equal(summary.byType.availability, 1);
  assert.equal(summary.byType['premature-closure'], 0);
  assert.equal(summary.hallucinations, 1);
});

test('buildEvaluationReport aggregates repeated runs and human baseline', () => {
  const report = buildEvaluationReport(
    [
      {
        scenarioId: 's1',
        configId: '4-C',
        runs: [
          { runIndex: 0, top1: 'pneumothorax', top2: 'pulmonary embolism', reference: 'pneumothorax' },
          { runIndex: 1, top1: 'pulmonary embolism', top2: 'pneumothorax', reference: 'pneumothorax' },
        ],
      },
    ],
    { correct: 1, total: 4 },
  );
  assert.equal(report.aggregate.totalRuns, 2);
  assert.equal(report.aggregate.top1Correct, 1);
  assert.equal(report.aggregate.top2Correct, 2);
  assert.equal(report.perScenario[0].n, 2);
  assert.equal(report.fisher.oddsRatio, Infinity);
  assert.throws(() => buildEvaluationReport([], { correct: 1, total: 4 }), /non-empty/);
});

test('event ingestion reads the session event body from event.data', () => {
  const store = createEvaluationStore();
  const before = store.answers.length;
  assert.equal(
    ingestSessionEvent(store, 'session-1', {
      type: 'plugin:eval-feedback-bias-multiagent/answer',
      data: {
        scenarioId: 's1',
        configId: '4-C',
        runIndex: 0,
        top1: '  Miliary   Tuberculosis ',
        top2: 'heart failure',
        reference: 'miliary tuberculosis',
      },
    }),
    true,
  );
  assert.equal(store.answers.length, before + 1);
  assert.equal(store.answers[0].sessionId, 'session-1');
  assert.equal(store.answers[0].scenarioId, 's1');
  assert.equal(store.answers[0].configId, '4-C');
  assert.equal(gradeAnswer(store.answers[0].top1, store.answers[0].reference).correct, true);
});

test('event ingestion accepts the legacy event name and ignores payload-only records', () => {
  const store = createEvaluationStore();
  ingestSessionEvent(store, 'session-2', {
    type: 'evalFeedbackBiasMultiagent/answer',
    data: { scenarioId: 's2', configId: '3', top1: 'heart failure', reference: 'miliary tuberculosis' },
  });
  assert.equal(store.answers.length, 1);
  // Pre-repair code read `event.payload`; a payload-only event must not be
  // silently recorded with undefined identifiers.
  ingestSessionEvent(store, 'session-2', {
    type: 'evalFeedbackBiasMultiagent/answer',
    payload: { scenarioId: 'ignored', configId: '3', top1: 'x', reference: 'y' },
  });
  assert.equal(store.answers.length, 1);
});

test('event ingestion rejects malformed records and foreign types without mutating state', () => {
  const store = createEvaluationStore();
  ingestSessionEvent(store, 's', {
    type: 'plugin:eval-feedback-bias-multiagent/answer',
    data: { scenarioId: 'only-scenario' },
  });
  ingestSessionEvent(store, 's', {
    type: 'plugin:eval-feedback-bias-multiagent/answer',
    data: { scenarioId: 's1', configId: '3', reference: '' },
  });
  ingestSessionEvent(store, 's', {
    type: 'plugin:eval-feedback-bias-multiagent/biasAnnotation',
    data: { biasType: 'not-a-bias', hallucination: false },
  });
  ingestSessionEvent(store, 's', { type: 'user/message', data: { content: 'hello' } });
  assert.equal(store.answers.length, 0);
  assert.equal(store.biasAnnotations.length, 0);
  assert.equal(store.reviews.length, 0);
});

test('event ingestion covers bias annotations and two-reviewer records', () => {
  const store = createEvaluationStore();
  ingestSessionEvent(store, 's', {
    type: 'plugin:eval-feedback-bias-multiagent/biasAnnotation',
    data: { biasType: 'anchoring', hallucination: true },
  });
  ingestSessionEvent(store, 's', {
    type: 'plugin:eval-feedback-bias-multiagent/review',
    data: { reviewerA: { correct: true }, reviewerB: { correct: false } },
  });
  const service = createEvaluationService(store);
  assert.equal(service.getBiasSummary().total, 1);
  assert.equal(service.getBiasSummary().hallucinations, 1);
  assert.equal(service.getReviewSummary().total, 1);
  assert.equal(service.getReviewSummary().disagreements, 1);
});

test('service rejects invalid records without mutating state', () => {
  const store = createEvaluationStore();
  const service = createEvaluationService(store);
  assert.throws(() => service.recordAnswer({ scenarioId: 'only-scenario' }), /scenarioId|configId/);
  assert.throws(() => service.recordAnswer({ scenarioId: 's', configId: '3', reference: '' }), /reference/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'not-a-bias', hallucination: false }), /biasType/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'anchoring' }), /hallucination/);
  assert.throws(() => service.recordReview({ correct: 'yes' }, { correct: true }), /reviewerA/);
  assert.equal(store.answers.length, 0);
  assert.equal(store.biasAnnotations.length, 0);
  assert.equal(store.reviews.length, 0);
});

test('empty store reports no fisher but still validates the human baseline', () => {
  const service = createEvaluationService(createEvaluationStore());
  assert.throws(() => service.buildReport({ correct: 10, total: 5 }), /out of range/);
  assert.throws(() => service.buildReport({ correct: 1.5, total: 5 }), /integer/);
  const report = service.buildReport({ correct: 2, total: 5 });
  assert.equal(report.aggregate.totalRuns, 0);
  assert.equal(report.fisher, null);
  assert.deepEqual(report.humanBaseline, { correct: 2, total: 5 });
  assert.equal(service.buildReport().fisher, null);
});

test('getAnswers exposes a copy, not internal state', () => {
  const store = createEvaluationStore();
  const service = createEvaluationService(store);
  service.recordAnswer({ scenarioId: 's', configId: '3', top1: 'x', reference: 'x' });
  const exposed = service.getAnswers();
  exposed.push({ scenarioId: 'injected' });
  exposed[0].scenarioId = 'mutated';
  assert.equal(service.getAnswers().length, 1);
  assert.equal(service.getAnswers()[0].scenarioId, 's');
});

test('own event names route to the ignorable plugin-record commit', () => {
  const commits = [];
  const foreign = [];
  const target = {
    append(type, data) {
      foreign.push([type, data]);
      return { type, seq: 99 };
    },
  };
  assert.equal(routeOwnEventTypes(target, (session, type, data) => {
    commits.push([session, type, data]);
    return 7;
  }), true);
  const answer = { scenarioId: 's', configId: '3', top1: 'x', reference: 'x' };
  const record = target.append('plugin:eval-feedback-bias-multiagent/answer', answer);
  assert.equal(record.seq, 7);
  assert.equal(record.type, 'plugin:eval-feedback-bias-multiagent/answer');
  assert.equal(commits.length, 1);
  assert.equal(commits[0][0], target);
  assert.equal(commits[0][1], 'plugin:eval-feedback-bias-multiagent/answer');
  assert.equal(commits[0][2], answer);
  assert.throws(
    () => target.append('evalFeedbackBiasMultiagent/answer', answer),
    /plugin:eval-feedback-bias-multiagent\/answer/,
  );
  assert.throws(
    () => target.append('plugin:evalFeedbackBiasMultiagent/answer', answer),
    /plugin:eval-feedback-bias-multiagent\/answer/,
  );
  assert.equal(commits.length, 1, 'a refused bare name must not reach the host commit');
  assert.equal(foreign.length, 0, 'a refused bare name must not reach Session.append');
  target.append('assistant/message', { text: 'hi' });
  assert.deepEqual(foreign, [['assistant/message', { text: 'hi' }]]);
});

test('event routing is installed once and skips unusable targets', () => {
  const target = { append() {} };
  assert.equal(routeOwnEventTypes(target, undefined), false);
  assert.equal(routeOwnEventTypes({}, () => 1), false);
  assert.equal(routeOwnEventTypes(target, () => 1), true);
  assert.equal(routeOwnEventTypes(target, () => 2), false, 'a routed session must not be wrapped twice');
});

/**
 * Independent two-sided Fisher exact test used by the real-host check. It is a
 * separate hypergeometric enumeration so the plugin's p-value is not compared
 * against its own arithmetic.
 */
function logFactorial(n) {
  let total = 0;
  for (let i = 2; i <= n; i += 1) total += Math.log(i);
  return total;
}

function hypergeometric(a, r1, c1, n) {
  return Math.exp(
    logFactorial(r1) +
      logFactorial(n - r1) +
      logFactorial(c1) +
      logFactorial(n - c1) -
      logFactorial(n) -
      logFactorial(a) -
      logFactorial(r1 - a) -
      logFactorial(c1 - a) -
      logFactorial(n - r1 - c1 + a),
  );
}

function expectedTwoSidedP([[a, b], [c, d]]) {
  const n = a + b + c + d;
  const r1 = a + b;
  const c1 = a + c;
  const observed = hypergeometric(a, r1, c1, n);
  let total = 0;
  for (let x = Math.max(0, r1 - (n - c1)); x <= Math.min(r1, c1); x += 1) {
    const p = hypergeometric(x, r1, c1, n);
    if (p <= observed * (1 + 1e-9)) total += p;
  }
  return Math.min(1, total);
}

const normalizeText = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

/**
 * Real-host read-only check. It runs on the live DSH context that already
 * loaded this plugin and must not apply the plugin again. It only reads and
 * exercises rejecting paths so that a shared host service is left unchanged;
 * real session-event ingestion is covered by the independent check.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', 'runtime check needs a real DSH context');

  let service;
  try {
    service = ctx.reflect.get('evalFeedbackBiasMultiagent');
  } catch {
    service = undefined;
  }
  assert.ok(service, 'the plugin must register the real read-only service evalFeedbackBiasMultiagent');
  for (const method of [
    'recordAnswer',
    'recordBiasAnnotation',
    'recordReview',
    'getAnswers',
    'getBiasSummary',
    'getReviewSummary',
    'buildReport',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const snapshot = service.getAnswers().length;
  assert.ok(Number.isInteger(snapshot) && snapshot >= 0, 'getAnswers must expose the recorded answers');
  const exposed = service.getAnswers();
  exposed.push({ scenarioId: 'injected' });
  assert.equal(service.getAnswers().length, snapshot, 'getAnswers must expose a copy, not internal state');

  const biasBefore = service.getBiasSummary();
  const reviewsBefore = service.getReviewSummary();
  assert.ok(Number.isInteger(biasBefore.total) && Number.isInteger(biasBefore.hallucinations));
  assert.ok(Number.isInteger(reviewsBefore.total) && Number.isInteger(reviewsBefore.disagreements));

  assert.throws(() => service.recordAnswer({ scenarioId: 'only-scenario' }), /scenarioId|configId/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'not-a-bias', hallucination: false }), /biasType/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'anchoring' }), /hallucination/);
  assert.throws(() => service.recordReview({ correct: 'yes' }, { correct: true }), /reviewerA/);
  assert.throws(() => service.buildReport({ correct: 10, total: 5 }), /out of range/);

  assert.equal(service.getAnswers().length, snapshot, 'rejected records must not mutate stored answers');
  assert.equal(service.getBiasSummary().total, biasBefore.total, 'rejected annotations must not be counted');
  assert.equal(service.getReviewSummary().total, reviewsBefore.total, 'rejected reviews must not be counted');

  const humanBaseline = { correct: 2, total: 5 };
  const report = service.buildReport(humanBaseline);
  assert.equal(report.aggregate.totalRuns, snapshot, 'the report must aggregate every stored run');
  if (snapshot === 0) {
    // A shared host may start empty; with no recorded runs there is nothing to
    // compare against the human baseline yet.
    assert.equal(report.fisher, null, 'no fisher test without recorded runs');
    assert.deepEqual(report.aggregate, { totalRuns: 0, top1Correct: 0, top2Correct: 0, top1Rate: 0, top2Rate: 0 });
    return;
  }
  assert.ok(report.aggregate.top1Correct <= report.aggregate.top2Correct, 'a top-1 hit is also a top-2 hit');
  assert.ok(report.aggregate.top2Correct <= report.aggregate.totalRuns);
  const expectedTable = [
    [report.aggregate.top2Correct, report.aggregate.totalRuns - report.aggregate.top2Correct],
    [humanBaseline.correct, humanBaseline.total - humanBaseline.correct],
  ];
  const expectedP = expectedTwoSidedP(expectedTable);
  assert.ok(
    Math.abs(report.fisher.pValue - expectedP) < 1e-9,
    `fisher p=${report.fisher.pValue} expected ${expectedP} for ${JSON.stringify(expectedTable)}`,
  );
  assert.equal(service.buildReport(humanBaseline).fisher.pValue, report.fisher.pValue, 'fisher must be deterministic');

  const assembled = await ctx.systemPrompt.assemble({});
  const text = [...(assembled.sections || []), ...(assembled.contexts || [])]
    .map((item) => (item && typeof item.text === 'string' ? item.text : ''))
    .join('\n');
  assert.ok(!text.includes('top1Correct'), 'evaluation scores must not be fed back into the system prompt');
}
