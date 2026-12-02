// Independent host-behavior acceptance for the evaluationFeedback mechanism.
// Written by the independent reviewer. It drives the installed plugin through the
// real DSH host services; it does not import the plugin's own pure functions.

const SERVICE_NAME = 'medEvalConsistencyTriageService'
const EPS = 1e-9
const RUNS = 5 // paper: N = 5 independent stochastic runs per case

function serviceOf(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'the check needs the real booted DSH context')
  const service = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined
  assert.ok(service && typeof service === 'object', `the plugin must provide its declared service "${SERVICE_NAME}" via ctx.reflect.get`)
  return service
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function newSession(ctx, assert) {
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real DSH session with a non-empty id is required')
  return session
}

function run(dxText, rText, options = {}) {
  return { dxText, rText, ...options }
}

export async function runtimeCheck(ctx, assert, context = {}) {
  const service = serviceOf(ctx, assert)
  for (const name of ['recordRun', 'evaluate', 'getEvaluation', 'decide', 'accuracyCoverage', 'triage', 'reset']) {
    assert.equal(typeof service[name], 'function', `the declared service must expose ${name}()`)
  }
  const threshold = service.threshold
  assert.ok(finite(threshold) && threshold > 0 && threshold <= 1, 'the service must carry a calibrated ConsistencyDx threshold in (0, 1]')
  assert.ok(Number.isInteger(service.expectedRuns) && service.expectedRuns >= 2, 'expectedRuns must declare at least two independent runs')

  const dx = 'acute appendicitis'
  const reasoning = 'focal right lower quadrant pain with fever and leukocytosis supports acute appendicitis'

  // Boundary: one run cannot produce cross-run consistency, so the case must be deferred.
  const single = newSession(ctx, assert)
  assert.equal(service.recordRun(single.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] })), 1)
  assert.equal(service.getEvaluation(single.id), null, 'a single run must not yield a consistency evaluation')
  const early = service.decide(single.id)
  assert.equal(early.decision, 'deferred', 'insufficient evidence must be deferred to review')
  assert.equal(early.reason, 'insufficient-runs')
  assert.equal(early.consistencyDx, null)

  // Core path: identical diagnoses on repeated runs -> ConsistencyDx = 1 -> autonomous.
  const agree = newSession(ctx, assert)
  service.recordRun(agree.id, run(dx, reasoning, {
    dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0],
    dxLogProbs: [Math.log(0.8)], rLogProbs: [Math.log(0.5)]
  }))
  service.recordRun(agree.id, run(dx, reasoning, {
    dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0],
    dxLogProbs: [Math.log(0.5)], rLogProbs: [Math.log(0.25)]
  }))
  const agreeEval = service.evaluate(agree.id)
  assert.ok(agreeEval && agreeEval.runCount === 2, 'the evaluation must count the two registered runs')
  assert.ok(Math.abs(agreeEval.consistencyDx - 1) <= EPS, 'identical Dx embeddings must yield ConsistencyDx = 1')
  assert.ok(Math.abs(agreeEval.consistencyR - 1) <= EPS, 'identical R embeddings must yield ConsistencyR = 1')
  // ProbScore = exp(mean(log p)); independent hand calculation.
  assert.ok(Math.abs(agreeEval.probScoreDx - Math.sqrt(0.8 * 0.5)) <= EPS, 'ProbScoreDx must be the geometric mean of the token probabilities')
  assert.ok(Math.abs(agreeEval.probScoreR - Math.sqrt(0.5 * 0.25)) <= EPS, 'ProbScoreR must be the geometric mean of the token probabilities')
  const agreed = service.decide(agree.id)
  assert.equal(agreed.decision, 'autonomous')
  assert.equal(agreed.reason, 'consistency-above-threshold')

  // Core path: one agreeing pair out of three runs -> ConsistencyDx = (1+0+0)/3.
  const split = newSession(ctx, assert)
  service.recordRun(split.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] }))
  service.recordRun(split.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] }))
  service.recordRun(split.id, run('community acquired pneumonia', 'productive cough and focal infiltrate', {
    dxEmbedding: [0, 1, 0], rEmbedding: [0, 1, 0]
  }))
  const splitEval = service.evaluate(split.id)
  assert.ok(splitEval && splitEval.runCount === 3)
  assert.ok(Math.abs(splitEval.consistencyDx - 1 / 3) <= EPS, 'ConsistencyDx must be the mean pairwise cosine (1+0+0)/3')

  // Core path: fully unstable output (orthogonal decisions) -> deferred for any threshold > 0.
  const unstable = newSession(ctx, assert)
  service.recordRun(unstable.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] }))
  service.recordRun(unstable.id, run('major depressive disorder', 'low mood and anhedonia', {
    dxEmbedding: [0, 1, 0], rEmbedding: [0, 1, 0]
  }))
  const unstableEval = service.evaluate(unstable.id)
  assert.ok(unstableEval && Math.abs(unstableEval.consistencyDx) <= EPS, 'orthogonal diagnoses must give ConsistencyDx = 0')
  const unstableDecision = service.decide(unstable.id)
  assert.equal(unstableDecision.decision, 'deferred', 'an unstable diagnosis must be deferred to review')
  assert.equal(unstableDecision.reason, 'consistency-below-threshold')
  assert.equal(service.getEvaluation(agree.id).runCount, 2, 'evaluations must stay isolated per session')

  // Host workflow: accuracy-coverage and triage on the decision variable.
  const cases = [
    { score: threshold, correct: true },
    { score: threshold * 0.5, correct: true },
    { score: threshold * 0.5, correct: false }
  ]
  const [coverage] = service.accuracyCoverage(cases, [threshold])
  assert.equal(coverage.threshold, threshold)
  assert.equal(coverage.retainedCount, 1, 'only scores >= threshold are retained')
  assert.ok(Math.abs(coverage.coverage - 1 / 3) <= EPS, 'coverage must be retained/total')
  assert.equal(coverage.retainedAccuracy, 1)
  assert.equal(coverage.retainedErrors, 0)
  const triage = service.triage(cases, threshold)
  assert.equal(triage.autonomous, 1)
  assert.equal(triage.autonomousCorrect, 1)
  assert.equal(triage.autonomousErrors, 0)
  assert.equal(triage.deferred, 2)
  assert.equal(triage.deferredCorrect, 1)
  assert.equal(triage.deferredErrors, 1)

  // Declared driving entry: a real session event must trigger re-evaluation of recorded runs.
  const live = newSession(ctx, assert)
  service.recordRun(live.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] }))
  service.recordRun(live.id, run(dx, reasoning, { dxEmbedding: [1, 0, 0], rEmbedding: [1, 0, 0] }))
  assert.equal(service.getEvaluation(live.id), null, 'no evaluation may exist before the session event arrives')
  live.append([['step/end', { turn: 1, step: 1 }]])
  const observed = service.getEvaluation(live.id)
  assert.ok(observed, 'the plugin must evaluate recorded runs when a real session event arrives (session/event observer)')
  assert.equal(observed.runCount, 2)
  assert.ok(Math.abs(observed.consistencyDx - 1) <= EPS)
  service.recordRun(live.id, run('community acquired pneumonia', 'productive cough and focal infiltrate', {
    dxEmbedding: [0, 1, 0], rEmbedding: [0, 1, 0]
  }))
  live.append([['turn/end', { turn: 1, reason: { kind: 'completed' } }]])
  const updated = service.getEvaluation(live.id)
  assert.ok(updated && updated.runCount === 3, 'the observer must refresh the evaluation with the newly recorded run')
  assert.ok(Math.abs(updated.consistencyDx - 1 / 3) <= EPS)
  assert.ok(updated.consistencyDx < observed.consistencyDx, 'the refresh must reflect the newly divergent run')
  assert.equal(service.decide(live.id).consistencyDx, updated.consistencyDx, 'the decision must read the refreshed evaluation')

  // Remaining declared metrics: language certification and concept density respond to the text.
  const hedged = newSession(ctx, assert)
  service.recordRun(hedged.id, run('may likely possibly', 'may likely possibly'))
  const hedgedEval = service.evaluate(hedged.id)
  assert.ok(finite(hedgedEval.lingCertDx) && hedgedEval.lingCertDx >= 0 && hedgedEval.lingCertDx < 1, 'hedged text must lose language-certification mass')
  assert.ok(finite(hedgedEval.conceptDensityDx) && hedgedEval.conceptDensityDx >= 0 && hedgedEval.conceptDensityDx < 0.5, 'hedge-only text must have little clinical concept coverage')
  const plain = newSession(ctx, assert)
  service.recordRun(plain.id, run(dx, reasoning))
  const plainEval = service.evaluate(plain.id)
  assert.ok(finite(plainEval.lingCertDx) && plainEval.lingCertDx > hedgedEval.lingCertDx, 'unhedged text must certify better than hedged text')
  assert.ok(finite(plainEval.conceptDensityDx) && plainEval.conceptDensityDx > hedgedEval.conceptDensityDx, 'clinical text must cover more concepts than hedge-only text')
  assert.equal(plainEval.probScoreDx, null, 'ProbScore must be unavailable when the host provides no token log-probabilities')

  // Negative and reset behavior.
  assert.throws(() => service.recordRun('', run(dx, reasoning)), TypeError, 'an empty session id must be rejected')
  assert.throws(() => service.recordRun(agree.id, null), TypeError, 'a null run must be rejected')
  assert.equal(service.evaluate('independent-check-unknown-session'), null, 'an unknown session has no evaluation')
  assert.equal(service.decide('independent-check-unknown-session').reason, 'insufficient-runs')
  const invalid = newSession(ctx, assert)
  let rejected = false
  try {
    service.recordRun(invalid.id, run(dx, reasoning, { dxLogProbs: [0.2] }))
    service.evaluate(invalid.id)
  } catch (error) {
    rejected = error instanceof TypeError || error instanceof RangeError
  }
  assert.ok(rejected, 'positive log-probabilities must be rejected at the metric boundary (TypeError or RangeError)')
  service.reset(agree.id)
  assert.equal(service.getEvaluation(agree.id), null, 'reset must clear the evaluation')
  assert.equal(service.evaluate(agree.id), null, 'reset must clear the registered runs')
  assert.equal(service.decide(agree.id).reason, 'insufficient-runs')
}

export async function integrationCheck(ctx, assert, context = {}) {
  const service = serviceOf(ctx, assert)
  const runTask = context.runTask
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask driver')

  const casePrompt = (caseId, index) => `Case ${caseId}, independent run ${index + 1}. 58-year-old with acute right lower quadrant pain, fever and leukocytosis. Provide the diagnosis and brief reasoning.`
  const appendicitis = 'Diagnosis: acute appendicitis. Reasoning: focal right lower quadrant pain, fever and leukocytosis support acute appendicitis.'
  const pneumonia = 'Diagnosis: community acquired pneumonia. Reasoning: productive cough, pleuritic chest pain and a focal infiltrate support community acquired pneumonia.'
  const depression = 'Diagnosis: major depressive disorder. Reasoning: six weeks of anhedonia, insomnia and low mood without focal somatic findings support major depressive disorder.'

  const drive = async (caseId, texts, expected) => {
    const prompts = texts.map((_, index) => casePrompt(caseId, index))
    const observed = {}
    const task = await runTask({
      prompt: prompts[0],
      // Real deterministic responses for the N independent runs, plus spares for any
      // plugin-driven escalation turn. Every spare is still a diagnosis output.
      responses: [...texts, ...texts],
      before: async (agent) => {
        const sessionId = agent && agent.session && agent.session.id ? agent.session.id : agent && agent.id
        assert.equal(typeof sessionId, 'string', 'the real agent must expose its session id')
        observed.sessionId = sessionId
        assert.equal(service.getEvaluation(sessionId), null, 'the plugin must not hold an evaluation before the real turns')
        for (let index = 1; index < prompts.length; index += 1) {
          agent.followup({
            id: globalThis.crypto.randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: prompts[index] }],
            source: { kind: 'user' }
          })
          await Promise.race([
            agent.whenIdle(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('seeded independent run did not settle')), 15000))
          ])
        }
      },
      after: async (agent, { requests, events }) => {
        const starts = events.filter((event) => event.type === 'turn/start').length
        const ends = events.filter((event) => event.type === 'turn/end')
        assert.ok(starts >= texts.length, `the real task must run at least ${texts.length} turns, observed ${starts}`)
        assert.equal(ends.length, starts, 'every real turn must close')
        assert.ok(ends.every((event) => event.data && event.data.reason && event.data.reason.kind === 'completed'), 'every real turn must finish completed')
        const assistant = events.filter((event) => event.type === 'assistant/message')
        assert.ok(assistant.length >= texts.length, 'every real run must produce an assistant message')
        const rendered = assistant.map((event) => {
          const content = event.data && event.data.message && Array.isArray(event.data.message.content) ? event.data.message.content : []
          return content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n')
        })
        assert.ok(rendered.every((text) => text.includes('Diagnosis:')), 'every assistant message must carry the declared diagnosis output contract')
        assert.ok(requests.length >= texts.length, `the deterministic adapter must serve ${texts.length} real model requests, observed ${requests.length}`)
        const lastRequest = requests.at(-1)
        const lastMessages = lastRequest && Array.isArray(lastRequest.messages) ? lastRequest.messages : []
        const visible = lastMessages.map((message) => {
          const content = message && Array.isArray(message.content) ? message.content : []
          return content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n')
        }).join('\n')
        assert.ok(visible.includes(caseId), 'the model-visible history must retain the real case input')

        const evaluation = service.getEvaluation(observed.sessionId)
        assert.ok(evaluation, 'the plugin must register the runs it observes on the real session event stream and evaluate them')
        assert.ok(evaluation.runCount >= texts.length, `the plugin must register at least ${texts.length} runs, observed ${evaluation.runCount}`)
        assert.ok(finite(evaluation.consistencyDx), 'ConsistencyDx must be computed from the real runs')
        assert.ok(finite(evaluation.consistencyR), 'ConsistencyR must be computed from the real runs')
        const decision = service.decide(observed.sessionId)
        assert.equal(decision.decision, expected.decision, `a ${expected.decision} case must be routed to ${expected.decision}`)
        assert.equal(decision.reason, expected.reason)
        observed.evaluation = evaluation
        observed.decision = decision
      }
    })
    return { ...observed, requests: task.requests, events: task.events }
  }

  const consistent = await drive('CASE-1042', [appendicitis, appendicitis, appendicitis, appendicitis, appendicitis], {
    decision: 'autonomous',
    reason: 'consistency-above-threshold'
  })
  const divergent = await drive('CASE-2077', [appendicitis, pneumonia, depression, appendicitis, pneumonia], {
    decision: 'deferred',
    reason: 'consistency-below-threshold'
  })

  assert.ok(consistent.evaluation.consistencyDx > divergent.evaluation.consistencyDx, 'consistent diagnoses must score higher than divergent ones')
  assert.notEqual(consistent.decision.decision, divergent.decision.decision, 'different real run outcomes must produce different routing decisions')
  assert.equal(consistent.decision.decision, 'autonomous')
  assert.equal(divergent.decision.decision, 'deferred')
}