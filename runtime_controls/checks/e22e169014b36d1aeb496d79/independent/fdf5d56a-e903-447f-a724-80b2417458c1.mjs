// LOCKED: false
/**
 * Independent acceptance for an offline evaluation-feedback mechanism.
 *
 * The paper basis is the diagnostic-accuracy evaluation protocol: exact-match
 * grading (vague answers are wrong), per-scenario/config repeated runs with
 * top-1/top-2 consistency, two-reviewer grading with consensus-required
 * disagreement flags, human baseline counting, a two-sided Fisher exact test,
 * and bias/hallucination annotation counts. The capability additionally says
 * the mechanism observes real DSH session events and exposes results only
 * through a prefixed read-only service (no score feedback into the Agent).
 *
 * Only public, real DSH services are used. Event input is published through a
 * real Session; runtime grading is then checked against independently computed
 * expected counts and an exact combinatorial Fisher oracle.
 */

const SERVICE_KEY = 'evalFeedbackBiasMultiagent';

// A repaired implementation may put plugin records in the documented
// `plugin:` namespace (appendPluginRecord) or keep the legacy event name.
// The check discovers which real event type the service actually observes.
const ANSWER_EVENT_CANDIDATES = [
  'evalFeedbackBiasMultiagent/answer',
  'plugin:evalFeedbackBiasMultiagent/answer',
  'plugin:eval-feedback-bias-multiagent/answer',
];

const RESULT_MARKER = 'rt-event-scenario';

function getService(ctx, assert) {
  let service;
  try {
    service = ctx.reflect.get(SERVICE_KEY);
  } catch (error) {
    service = undefined;
  }
  assert.ok(service, `the bound plugin must register the real read-only service ${SERVICE_KEY}`);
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
  return service;
}

/** Publish one evaluation answer on a real Session and require the service to consume it. */
function appendAnswerEvent(session, service, record, assert) {
  const before = service.getAnswers().length;
  const failures = [];
  for (const type of ANSWER_EVENT_CANDIDATES) {
    try {
      session.append(type, record);
    } catch (error) {
      failures.push(`${type}: ${String(error && error.message ? error.message : error)}`);
      continue;
    }
    if (service.getAnswers().length > before) return type;
  }
  assert.fail(
    'the evaluation service did not consume a real session event; tried ' +
      ANSWER_EVENT_CANDIDATES.join(', ') +
      (failures.length ? '; append errors: ' + failures.join(' | ') : ''),
  );
}

function normalize(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Exact 2x2 two-sided Fisher p from integer combinations (independent oracle). */
function choose(n, k) {
  if (k < 0 || k > n) return 0n;
  let value = 1n;
  for (let i = 1n; i <= BigInt(k); i += 1n) value = (value * (BigInt(n) - BigInt(k) + i)) / i;
  return value;
}

function fisherExactTwoSidedExpected(table) {
  const [[a, b], [c, d]] = table;
  const row1 = a + b;
  const row2 = c + d;
  const col1 = a + c;
  const denom = choose(row1 + row2, col1);
  const observed = Number(choose(row1, a) * choose(row2, c)) / Number(denom);
  let pValue = 0;
  for (let x = Math.max(0, col1 - row2); x <= Math.min(row1, col1); x += 1) {
    const p = Number(choose(row1, x) * choose(row2, col1 - x)) / Number(denom);
    if (p <= observed + 1e-12) pValue += p;
  }
  return Math.min(1, pValue);
}

/** Model-visible text of one request: messages[].content text blocks only. */
function requestText(request) {
  const parts = [];
  for (const message of request && Array.isArray(request.messages) ? request.messages : []) {
    const content = message && message.content;
    if (typeof content === 'string') parts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      }
    }
  }
  return parts.join('\n');
}

function assembledText(assembled) {
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const contexts = Array.isArray(assembled && assembled.contexts) ? assembled.contexts : [];
  return [...sections, ...contexts]
    .map(item => (item && typeof item.text === 'string' ? item.text : ''))
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  const service = getService(ctx, assert);
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'runtime check requires a real Session');

  // 1) Event observation + exact-match grading + case/whitespace normalization.
  const eventType = appendAnswerEvent(
    session,
    service,
    {
      scenarioId: RESULT_MARKER,
      configId: '4-C',
      runIndex: 0,
      top1: '  Miliary   Tuberculosis ',
      top2: 'heart failure',
      reference: 'miliary tuberculosis',
    },
    assert,
  );
  assert.ok(typeof eventType === 'string' && eventType.length > 0);
  const answersAfterEvent = service.getAnswers();
  const eventAnswer = answersAfterEvent[answersAfterEvent.length - 1];
  assert.equal(eventAnswer.scenarioId, RESULT_MARKER, 'event payload fields must be preserved');
  assert.equal(eventAnswer.configId, '4-C');
  assert.equal(normalize(eventAnswer.top1), 'miliary tuberculosis');

  const eventReport = service.buildReport({ correct: 1, total: 4 });
  assert.equal(eventReport.aggregate.totalRuns, 1);
  assert.equal(eventReport.aggregate.top1Correct, 1, 'normalized exact match must grade correct');
  assert.equal(eventReport.aggregate.top2Correct, 1);

  // 2) Repeated runs across scenarios/configurations: vague answers are wrong,
  //    top-2 credit and per-scenario stability are computed independently.
  service.recordAnswer({
    scenarioId: 'rt-scenario-a',
    configId: '4-C',
    runIndex: 0,
    top1: 'pneumothorax',
    top2: 'pulmonary embolism',
    reference: 'pneumothorax',
  });
  service.recordAnswer({
    scenarioId: 'rt-scenario-a',
    configId: '4-C',
    runIndex: 1,
    top1: 'septic shock',
    top2: 'pneumothorax',
    reference: 'pneumothorax',
  });
  service.recordAnswer({
    scenarioId: 'rt-scenario-b',
    configId: '3',
    runIndex: 0,
    top1: 'heart failure',
    top2: 'asthma',
    reference: 'miliary tuberculosis',
  });
  service.recordAnswer({
    scenarioId: 'rt-scenario-b',
    configId: '3',
    runIndex: 1,
    top1: 'heart failure',
    top2: 'miliary tuberculosis',
    reference: 'miliary tuberculosis',
  });

  const report = service.buildReport({ correct: 2, total: 5 });
  assert.equal(report.aggregate.totalRuns, 5);
  assert.equal(report.aggregate.top1Correct, 2, 'only exact top-1 matches may count');
  assert.equal(report.aggregate.top2Correct, 4, 'top-2 credit must include top-1 hits');
  assert.ok(Math.abs(report.aggregate.top1Rate - 0.4) < 1e-12);
  assert.ok(Math.abs(report.aggregate.top2Rate - 0.8) < 1e-12);

  const scenarioA = report.perScenario.find(item => item.scenarioId === 'rt-scenario-a' && item.configId === '4-C');
  const scenarioB = report.perScenario.find(item => item.scenarioId === 'rt-scenario-b' && item.configId === '3');
  assert.ok(scenarioA && scenarioB, 'per-scenario/per-config aggregation must be reported');
  assert.equal(scenarioA.n, 2);
  assert.equal(scenarioA.top1Correct, 1);
  assert.equal(scenarioA.top2Correct, 2);
  assert.equal(scenarioA.consistent, false, 'mixed top-1 outcomes are inconsistent');
  assert.equal(scenarioB.n, 2);
  assert.equal(scenarioB.top1Correct, 0);
  assert.equal(scenarioB.top2Correct, 1);
  assert.equal(scenarioB.consistent, true, 'all-wrong top-1 repeated runs are stable');

  // 3) Human baseline + deterministic two-sided Fisher exact test.
  const expectedTable = [[4, 1], [2, 3]];
  const expectedP = fisherExactTwoSidedExpected(expectedTable);
  assert.ok(Math.abs(expectedP - 0.5238095238095238) < 1e-12, `oracle drift: ${expectedP}`);
  assert.ok(Math.abs(report.fisher.pValue - expectedP) < 1e-9, `fisher p=${report.fisher.pValue}`);
  assert.equal(report.fisher.oddsRatio, 6);
  assert.equal(service.buildReport({ correct: 2, total: 5 }).fisher.pValue, report.fisher.pValue, 'fisher must be deterministic');

  // Empty/whitespace-only answers are a boundary counterexample: they must be
  // incorrect even though the text is present and the run is counted.
  const runsBeforeEmpty = service.getAnswers().length;
  service.recordAnswer({
    scenarioId: 'rt-scenario-empty',
    configId: '4-C',
    runIndex: 0,
    top1: '   ',
    top2: '',
    reference: 'pneumothorax',
  });
  const emptyReport = service.buildReport({ correct: 2, total: 6 });
  assert.equal(emptyReport.aggregate.totalRuns, runsBeforeEmpty + 1);
  assert.equal(emptyReport.aggregate.top1Correct, report.aggregate.top1Correct, 'empty top-1 must be incorrect');
  assert.equal(emptyReport.aggregate.top2Correct, report.aggregate.top2Correct, 'empty top-2 must be incorrect');

  // 4) Bias/hallucination annotation counts.
  service.recordBiasAnnotation({ biasType: 'anchoring', hallucination: false });
  service.recordBiasAnnotation({ biasType: 'confirmation', hallucination: true });
  service.recordBiasAnnotation({ biasType: 'availability', hallucination: false });
  const bias = service.getBiasSummary();
  assert.equal(bias.total, 3);
  assert.equal(bias.byType.anchoring, 1);
  assert.equal(bias.byType.confirmation, 1);
  assert.equal(bias.byType.availability, 1);
  assert.equal(bias.byType['premature-closure'], 0);
  assert.equal(bias.hallucinations, 1);

  // 5) Two independent reviewers; disagreement must require consensus.
  service.recordReview({ correct: true }, { correct: false });
  service.recordReview({ correct: false }, { correct: false });
  const reviews = service.getReviewSummary();
  assert.equal(reviews.total, 2);
  assert.equal(reviews.disagreements, 1);

  // 6) Rejection/boundary paths must not silently mutate accepted state.
  const answersBeforeRejects = service.getAnswers().length;
  assert.throws(() => service.recordAnswer({ scenarioId: 'only-scenario' }), /scenarioId|configId/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'not-a-bias', hallucination: false }), /biasType/);
  assert.throws(() => service.recordBiasAnnotation({ biasType: 'anchoring' }), /hallucination/);
  assert.throws(() => service.recordReview({ correct: 'yes' }, { correct: true }), /reviewerA/);
  assert.throws(() => service.buildReport({ correct: 10, total: 5 }), /out of range/);
  assert.equal(service.getAnswers().length, answersBeforeRejects);
  assert.equal(service.getBiasSummary().total, 3, 'rejected annotations must not be counted');
  assert.equal(service.getReviewSummary().total, 2, 'rejected reviews must not be counted');

  // Read-only exposure: callers cannot mutate the service's internal list.
  const exposed = service.getAnswers();
  const exposedCount = exposed.length;
  exposed.push({ scenarioId: 'injected' });
  assert.equal(service.getAnswers().length, exposedCount, 'getAnswers must expose a copy, not internal state');

  // 7) No online learning loop: evaluation records must not enter Agent context.
  const assembled = await ctx.systemPrompt.assemble({});
  const promptText = assembledText(assembled);
  assert.ok(!promptText.includes(RESULT_MARKER), 'evaluation results must not be fed back into the system prompt');
  assert.ok(!promptText.includes('top1Correct'), 'scores must not be fed back into the system prompt');
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  const service = getService(ctx, assert);
  const prompt = '请复核当前会话中的诊断记录，并保持评价结果只读。';
  const answer = '诊断复核完成；评价结果未进入模型上下文。';
  let eventType;

  const result = await runTask({
    prompt,
    responses: [answer],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'integration needs a real Agent session');
      const beforeCount = service.getAnswers().length;
      eventType = appendAnswerEvent(
        agent.session,
        service,
        {
          scenarioId: 'integration-event-case',
          configId: '4-C',
          runIndex: 0,
          top1: 'pneumothorax',
          top2: 'pulmonary embolism',
          reference: 'pneumothorax',
        },
        assert,
      );
      assert.equal(service.getAnswers().length, beforeCount + 1, 'real session event must change evaluation state before the turn');
      const report = service.buildReport({ correct: 1, total: 4 });
      assert.equal(report.aggregate.totalRuns, beforeCount + 1);
      assert.equal(report.aggregate.top1Correct, 1);
      assert.equal(report.aggregate.top2Correct, 1);
    },
    after(agent, { requests, events }) {
      assert.ok(requests.length >= 1, 'integration task must make a real model request');
      const visible = requestText(requests[requests.length - 1]);
      assert.ok(visible.includes(prompt), 'the real task prompt must reach the model request');
      assert.ok(
        !visible.includes('integration-event-case'),
        'evaluation state must not be re-injected into the model-visible request',
      );

      // The mechanism's feedback is the evaluation report; it must reflect the
      // real event appended during this task and change when a second real
      // session event is appended.
      const firstReport = service.buildReport({ correct: 1, total: 4 });
      assert.equal(firstReport.aggregate.totalRuns, 1);
      assert.equal(firstReport.aggregate.top1Correct, 1);
      assert.ok(Math.abs(firstReport.fisher.pValue - 0.4) < 1e-9, `fisher p=${firstReport.fisher.pValue}`);

      appendAnswerEvent(
        agent.session,
        service,
        {
          scenarioId: 'integration-event-case',
          configId: '4-C',
          runIndex: 1,
          top1: 'heart failure',
          top2: 'miliary tuberculosis',
          reference: 'miliary tuberculosis',
        },
        assert,
      );
      const secondReport = service.buildReport({ correct: 1, total: 4 });
      assert.equal(secondReport.aggregate.totalRuns, 2);
      assert.equal(secondReport.aggregate.top1Correct, 1);
      assert.equal(secondReport.aggregate.top2Correct, 2);
      assert.equal(secondReport.aggregate.top1Rate, 0.5);

      assert.ok(
        events.some(event => event.type === eventType && event.data && event.data.scenarioId === 'integration-event-case'),
        'the real session event consumed by the evaluator must be visible in the task event log',
      );
    },
  });

  assert.ok(result.requests.length >= 1);
  assert.ok(result.events.some(event => event.type === 'turn/start'));
  assert.ok(result.events.some(event => event.type === 'turn/end'));
}