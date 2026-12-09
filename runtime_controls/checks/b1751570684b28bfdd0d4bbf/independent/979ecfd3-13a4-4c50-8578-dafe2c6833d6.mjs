// LOCKED: false
// Independent admission check for the CARE-AD offline evaluation-feedback Entry
// (role: evaluationFeedback).
//
// runtimeCheck drives the installed, prefixed evaluation service through the
// real ctx facade (ctx.careAdEvalFeedback, ctx.reflect.get as fallback) and one
// real Session service, and verifies the three declared deterministic mechanisms:
//   1. the paper verdict post-processing rule (explicit AD denial -> negative,
//      uncertainty / deferral / anything else -> positive);
//   2. the 95% confidence intervals of accuracy / precision / recall / F1 from a
//      bootstrap that resamples WITHIN each class (class distribution kept);
//   3. the per-component ablation summarizer and the equal-LLM-call baseline
//      comparator.
//
// integrationCheck runs one real Agent turn with the host runTask helper and a
// deterministic model answer. The Entry declares that it observes real Session
// events; therefore the real AD-specialist answer of that turn must be observed
// from the real session event stream, enter the evaluation record store, and not
// corrupt the truth-labeled evaluation set.
//
// Nothing here imports the Entry or its self-tests, builds a fake ctx, or issues
// external model requests. Expectations are derived from the paper
// ("Evaluation and performance metrics", Tables 5 and 6) and recomputed by hand.

const ROLE = 'evaluationFeedback'
// Prefixed service name declared by the Entry ("带前缀的评价服务").
const SERVICE = 'careAdEvalFeedback'

// Paper rule: an explicit denial of AD risk / of a relation to AD is non-AD.
// "No further testing is needed" is NOT an AD denial and must stay positive.
const NEGATIVE_CASES = [
  'There is no evidence of AD risk in this patient.',
  "There is no evidence of Alzheimer's disease.",
  "Symptoms are not related to Alzheimer's disease.",
  'The findings are not indicative of AD.',
  'The patient does not have AD.',
  'This presentation is unlikely to be AD.',
]
const POSITIVE_CASES = [
  'Uncertain; recommend further cognitive evaluation.',
  'Cannot determine; suggest follow-up testing.',
  'The patient may be in the early stages of AD.',
  'Yes, consistent with early-stage AD.',
  'No further testing is needed at this time.',
]

// Truth-labeled evaluation set. The texts are classified by the frozen rule, so
// the expected predictions below are hand-derived from that rule:
// truth: [pos, pos, neg, neg, pos, neg]
// pred:  [pos, neg, neg, neg, pos, pos]
// => tp=2 fn=1 tn=2 fp=1, accuracy 4/6, precision 2/3, recall 2/3, F1 2/3.
const SEEDS = [
  {caseId: 'care-ad-independent-1', text: 'Yes, consistent with early-stage AD.', truth: 'positive'},
  {caseId: 'care-ad-independent-2', text: "There is no evidence of Alzheimer's disease.", truth: 'positive'},
  {caseId: 'care-ad-independent-3', text: 'There is no evidence of AD risk in this patient.', truth: 'negative'},
  {caseId: 'care-ad-independent-4', text: "Symptoms are not related to Alzheimer's disease.", truth: 'negative'},
  {caseId: 'care-ad-independent-5', text: 'Uncertain; recommend further cognitive evaluation.', truth: 'positive'},
  {caseId: 'care-ad-independent-6', text: 'Cannot determine; suggest follow-up testing.', truth: 'negative'},
]
const SEED_IDS = new Set(SEEDS.map((seed) => seed.caseId))
const SEED_TRUTH = SEEDS.map((seed) => seed.truth)
const SEED_PRED = ['positive', 'negative', 'negative', 'negative', 'positive', 'positive']

// Paper Table 6 (ablation at the -10 year horizon).
const ABLATION = [
  {name: 'CARE-AD', accuracy: 0.53},
  {name: 'no-neurologist', accuracy: 0.50},
  {name: 'no-clinical-psychologist', accuracy: 0.52},
  {name: 'no-psychiatrist', accuracy: 0.49},
  {name: 'no-primary-care-physician', accuracy: 0.51},
  {name: 'no-geriatrician', accuracy: 0.51},
  {name: 'zero-shot', accuracy: 0.26},
]
const ABLATION_DELTA = [0, -0.03, -0.01, -0.04, -0.02, -0.02, -0.27]

// Paper Table 5 (equal number of LLM calls at the -10 year horizon).
const BASELINES = [
  {name: 'zero-shot', llmCalls: 1, accuracy: 0.26},
  {name: 'chain-of-thought', llmCalls: 1, accuracy: 0.35},
  {name: 'self-consistency', llmCalls: 6, accuracy: 0.43},
  {name: 'self-refine', llmCalls: 6, accuracy: 0.45},
  {name: 'care-ad', llmCalls: 6, accuracy: 0.53},
  {name: 'autogen-2-rounds', llmCalls: 12, accuracy: 0.53},
  {name: 'autogen-3-rounds', llmCalls: 18, accuracy: 0.53},
]

const PROMPT_MARKER = 'CARE-AD-INDEPENDENT-EVAL-TURN'
const TASK_PROMPT = PROMPT_MARKER + ': 71-year-old with two years of progressive memory complaints and word-finding difficulty. State the AD risk verdict for this synthetic case.'
const VERDICT_TEXT = 'There is no evidence of AD risk in this patient; the complaints are most consistent with sleep deprivation.'

const TOLERANCE = 1e-9

/** Text blocks of one message or content value; non-text blocks are ignored. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/** Number equality with an explicit tolerance. */
function near(assert, actual, expected, message) {
  assert.equal(typeof actual, 'number', message + ': expected a number, got ' + typeof actual)
  assert.ok(Math.abs(actual - expected) <= TOLERANCE * Math.max(1, Math.abs(expected)), message + ': expected ' + expected + ', got ' + actual)
}

/** Run one sub-check and collect its failure instead of aborting the whole phase. */
function check(problems, fn) {
  try {
    fn()
  } catch (error) {
    problems.push(String(error && error.message ? error.message : error))
  }
}

/** Resolve the installed prefixed service the way a real consumer does. */
function resolveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'check needs the real DSH context, not a stub')
  let service = ctx[SERVICE]
  if (!service && ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      service = ctx.reflect.get(SERVICE)
    } catch (error) {
      assert.ok(false, 'ctx.reflect.get(' + SERVICE + ') threw: ' + (error && error.message ? error.message : error))
    }
  }
  assert.ok(service && typeof service === 'object', 'the installed Profile must expose the prefixed evaluation service "' + SERVICE + '" (ctx.' + SERVICE + ')')
  return service
}

/** Frozen service surface this acceptance drives. */
function requireSurface(service, assert) {
  for (const method of ['classifyVerdict', 'recordVerdict', 'evaluate', 'getRecords', 'stratifiedBootstrap', 'summarizeAblation', 'compareBaselines']) {
    assert.equal(typeof service[method], 'function', 'evaluation service must expose ' + method + '()')
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, ROLE, 'this acceptance is bound to the evaluationFeedback role, got: ' + role)
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), 'runtimeCheck needs the installed Entry identity, got: ' + entryId)
  const service = resolveService(ctx, assert)
  requireSurface(service, assert)

  const problems = []

  // 1. Paper verdict post-processing rule, both directions plus boundaries.
  for (const text of NEGATIVE_CASES) {
    check(problems, () => assert.equal(service.classifyVerdict(text), 'negative', 'explicit AD denial must map to negative: ' + JSON.stringify(text)))
  }
  for (const text of POSITIVE_CASES) {
    check(problems, () => assert.equal(service.classifyVerdict(text), 'positive', 'uncertainty / deferral / non-denial must map to positive: ' + JSON.stringify(text)))
  }
  check(problems, () => assert.throws(() => service.classifyVerdict(null), TypeError, 'malformed (non-string) verdict input must be rejected, not silently mapped to positive'))

  // 2. Truth-labeled records -> metrics and 95% CIs through the real service.
  check(problems, () => {
    if (typeof service.reset === 'function') service.reset()
    for (const seed of SEEDS) {
      const record = service.recordVerdict(seed)
      assert.ok(record && (record.label === 'positive' || record.label === 'negative'), 'recordVerdict must return the mapped label for ' + seed.caseId)
    }
    const evaluation = service.evaluate()
    assert.equal(evaluation.n, SEEDS.length, 'evaluate() must score every truth-labeled record')
    near(assert, evaluation.metrics.accuracy, 4 / 6, 'metrics.accuracy')
    near(assert, evaluation.metrics.precision, 2 / 3, 'metrics.precision')
    near(assert, evaluation.metrics.recall, 2 / 3, 'metrics.recall')
    near(assert, evaluation.metrics.f1, 2 / 3, 'metrics.f1')
    for (const metric of ['accuracy', 'precision', 'recall', 'f1']) {
      const ci = evaluation.ci && evaluation.ci[metric]
      assert.ok(Array.isArray(ci) && ci.length === 2, '95% CI for ' + metric + ' must be a [low, high] pair')
      assert.ok(ci[0] >= 0 && ci[1] <= 1 && ci[0] <= ci[1], '95% CI for ' + metric + ' must be ordered inside [0,1], got ' + JSON.stringify(ci))
    }
    assert.ok(evaluation.ci.accuracy[0] <= 4 / 6 + TOLERANCE && evaluation.ci.accuracy[1] >= 4 / 6 - TOLERANCE, 'accuracy CI must bracket the point estimate 4/6, got ' + JSON.stringify(evaluation.ci.accuracy))
  })

  // 2b. Real Session service: bare turn bookkeeping events carry no verdict, so
  // they must not create evaluation records. This is the real host shape of
  // step/end ({turn, step}); a mechanism that only fires when a caller attaches a
  // synthetic verdict payload cannot observe real sessions.
  check(problems, () => {
    assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'the real DSH context must expose ctx.sessions')
    const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
    assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real Session must be created for the event-route probe')
    assert.equal(ctx.sessions.get(session.id) && ctx.sessions.get(session.id).id, session.id, 'the created Session must be live in the real Session store')
    const before = service.getRecords().length
    session.append('step/start', {turn: 0, step: 0})
    session.append('step/end', {turn: 0, step: 0})
    assert.equal(service.getRecords().length, before, 'bare step/end events must not fabricate evaluation records, got ' + JSON.stringify(service.getRecords().slice(before)))
  })

  // 3. Stratified bootstrap: one positive among 11 negatives with perfect
  // predictions. Only resampling that keeps the class ratio can keep the single
  // positive in every iteration, so recall/accuracy CIs stay [1,1]; an
  // unstratified resample would drop it in most iterations and widen the CI.
  check(problems, () => {
    const truth = ['positive', ...Array(11).fill('negative')]
    const pred = ['positive', ...Array(11).fill('negative')]
    const ci = service.stratifiedBootstrap(truth, pred)
    assert.deepEqual(ci.recall, [1, 1], 'stratified bootstrap must resample within the positive class: recall CI must be [1,1], got ' + JSON.stringify(ci.recall))
    assert.deepEqual(ci.accuracy, [1, 1], 'stratified bootstrap must keep the class ratio: accuracy CI must be [1,1], got ' + JSON.stringify(ci.accuracy))
  })
  check(problems, () => {
    const mixed = service.stratifiedBootstrap(SEED_TRUTH, SEED_PRED)
    assert.ok(mixed.accuracy[0] <= 2 / 3 + TOLERANCE && mixed.accuracy[1] >= 2 / 3 - TOLERANCE, 'mixed accuracy CI must bracket 2/3, got ' + JSON.stringify(mixed.accuracy))
    assert.ok(mixed.accuracy[1] - mixed.accuracy[0] > 0.1, 'mixed accuracy CI must show resampling spread, got ' + JSON.stringify(mixed.accuracy))
    const again = service.stratifiedBootstrap(SEED_TRUTH, SEED_PRED)
    assert.deepEqual(again, mixed, 'bootstrap must be reproducible for identical inputs (seeded PRNG)')
  })

  // 4. Ablation summary: delta to the full configuration, Table 6 values.
  check(problems, () => {
    const summary = service.summarizeAblation(ABLATION)
    assert.ok(Array.isArray(summary) && summary.length === ABLATION.length, 'summarizeAblation must summarise every configuration')
    for (let index = 0; index < ABLATION.length; index += 1) {
      assert.equal(summary[index].name, ABLATION[index].name, 'ablation row ' + index + ' must keep the configuration name')
      near(assert, summary[index].accuracy, ABLATION[index].accuracy, 'ablation accuracy for ' + ABLATION[index].name)
      near(assert, summary[index].delta, ABLATION_DELTA[index], 'ablation delta for ' + ABLATION[index].name)
    }
  })
  check(problems, () => assert.throws(() => service.summarizeAblation([]), TypeError, 'summarizeAblation must reject an empty configuration list'))

  // 5. Equal-LLM-call baseline comparison: grouping and best-per-call-count.
  check(problems, () => {
    const groups = service.compareBaselines(BASELINES)
    assert.ok(Array.isArray(groups), 'compareBaselines must return an array of call-count groups')
    assert.deepEqual(groups.map((group) => group.llmCalls), [1, 6, 12, 18], 'baseline groups must be unique call counts in ascending order')
    assert.equal(groups[0].best, 'chain-of-thought', 'at one LLM call the Chain-of-Thought baseline is best (0.35 > 0.26)')
    assert.equal(groups[1].best, 'care-ad', 'at six LLM calls CARE-AD is best (0.53)')
    assert.equal(groups[2].best, 'autogen-2-rounds', 'at twelve LLM calls the two-round AutoGen baseline is best')
    assert.equal(groups[3].best, 'autogen-3-rounds', 'at eighteen LLM calls the three-round AutoGen baseline is best')
    assert.deepEqual([...groups[1].candidates].sort(), ['care-ad', 'self-consistency', 'self-refine'], 'six-call group must list exactly the three six-call methods')
  })
  check(problems, () => assert.throws(() => service.compareBaselines([]), TypeError, 'compareBaselines must reject an empty method list'))

  assert.ok(problems.length === 0, 'CARE-AD evaluation feedback runtime failures:\n - ' + problems.join('\n - '))
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, ROLE, 'this acceptance is bound to the evaluationFeedback role, got: ' + role)
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), 'integrationCheck needs the installed Entry identity, got: ' + entryId)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = resolveService(ctx, assert)
  requireSurface(service, assert)

  const problems = []

  const {requests, events} = await runTask({
    prompt: TASK_PROMPT,
    responses: [VERDICT_TEXT],
    before: (agent) => {
      assert.ok(agent && typeof agent === 'object' && typeof agent.id === 'string', 'runTask must provide the real Agent to before()')
      if (typeof service.reset === 'function') service.reset()
      for (const seed of SEEDS) service.recordVerdict(seed)
      assert.equal(service.getRecords().length, SEEDS.length, 'before() must seed the truth-labeled evaluation set through the real service')
    },
    after: async (agent, result) => {
      assert.ok(agent && typeof agent === 'object' && typeof agent.id === 'string', 'runTask must provide the real Agent to after()')
      const observed = () => service.getRecords().filter((record) => record && !SEED_IDS.has(record.caseId))
      const deadline = Date.now() + 2000
      while (observed().length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
      const observations = observed()

      const assistants = result.events.filter((event) => event && event.type === 'assistant/message')
      check(problems, () => {
        assert.ok(agent.session && typeof agent.session.id === 'string', 'the real Agent must own a real Session')
        const live = ctx.sessions.get(agent.id)
        assert.equal(live && live.id, agent.id, 'the task Agent session must be live in the real Session store')
      })
      check(problems, () => assert.equal(assistants.length, 1, 'the deterministic turn must record exactly one real assistant message, got events: ' + JSON.stringify(result.events.map((event) => event.type))))
      check(problems, () => assert.ok(textOf(assistants[0] && assistants[0].data && assistants[0].data.message && assistants[0].data.message.content).includes(VERDICT_TEXT), 'the real assistant message must carry the deterministic verdict'))
      check(problems, () => assert.equal(observations.length, 1, 'the evaluation service must observe the real assistant verdict from the Session event stream exactly once; recorded: ' + JSON.stringify(observations)))
      check(problems, () => assert.equal(observations[0] && observations[0].label, 'negative', 'a real "no evidence of AD risk" answer must be recorded as negative; recorded: ' + JSON.stringify(observations)))
      check(problems, () => {
        const request = result.requests[0]
        assert.ok(request && Array.isArray(request.messages), 'the turn must make a real model request')
        const visible = request.messages.filter((message) => message.role === 'user').map((message) => textOf(message.content)).join('\n')
        assert.ok(visible.includes(PROMPT_MARKER), 'the real model request must carry the submitted task prompt')
      })

      // Unlabeled observed verdicts must stay out of the truth-labeled scoring
      // set, while evaluate() keeps producing metrics and CIs from that set.
      check(problems, () => {
        const evaluation = service.evaluate()
        assert.equal(evaluation.n, SEEDS.length, 'unlabeled observed verdicts must not corrupt scoring of the truth-labeled evaluation set; n=' + evaluation.n)
        near(assert, evaluation.metrics.accuracy, 4 / 6, 'integration metrics.accuracy')
        near(assert, evaluation.metrics.precision, 2 / 3, 'integration metrics.precision')
        near(assert, evaluation.metrics.recall, 2 / 3, 'integration metrics.recall')
        near(assert, evaluation.metrics.f1, 2 / 3, 'integration metrics.f1')
        assert.ok(evaluation.ci.accuracy[0] <= 4 / 6 + TOLERANCE && evaluation.ci.accuracy[1] >= 4 / 6 - TOLERANCE, 'integration accuracy CI must bracket 4/6, got ' + JSON.stringify(evaluation.ci.accuracy))
      })
    },
  })

  assert.ok(requests.length === 1, 'the integration task must use exactly the declared single deterministic response, got ' + requests.length + ' model requests')
  assert.ok(problems.length === 0, 'CARE-AD evaluation feedback integration failures:\n - ' + problems.join('\n - '))
}