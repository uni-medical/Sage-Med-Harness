// Independent acceptance check for the GeneAgent evaluation-feedback plugin.
// Two exported phases:
//
//   runtimeCheck(ctx, assert, {entryId, role})
//     Exercises the service that the installed Profile actually publishes
//     through ctx.reflect: ROUGE-1/2/L recall, background-percentile ranking,
//     human verification aggregation, blind comparison, merged read-back, and
//     real SessionEvent observation. Fixtures are synthetic; expectations come
//     from the paper's definitions and the declared service contract.
//
//   integrationCheck(ctx, assert, {entryId, role, runTask})
//     Drives one real Agent turn with the host runTask helper and a fixed text
//     adapter. It registers the ground truth on the real Agent's session before
//     the turn, scores the actual assistant output after the turn (contrasted
//     with a disjoint wrong answer), records the human/blind protocols for that
//     output, and compares the service's observed events with the real session
//     step events.
//
// The module imports nothing: the DSH probe injects the real context, a counting
// assert, and runTask.

const SERVICE_KEY = 'geneagentEvalFeedback'
const ROLE = 'evaluationFeedback'
const GOOD = 'peroxisome protein'
const BAD = 'calcium signaling pathway regulation'
const PROMPT_MARKER = 'SYNTHETIC-EVAL-2026-11-23'
const PROMPT =
  PROMPT_MARKER +
  ': name the biological process represented by the reference term "peroxisome protein". Reply with the term only.'

const METHODS = [
  'registerRequest',
  'scoreRouge',
  'scoreSemantic',
  'recordVerification',
  'recordBlindComparison',
  'getResult',
  'listResults',
  'getObservedEvents',
]

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part.text === 'string') return part.text
      return ''
    })
    .join('')
}

function requireService(ctx, assert, where) {
  let service = null
  let lookupError = null
  try {
    service = ctx.reflect.get(SERVICE_KEY)
  } catch (error) {
    lookupError = error
  }
  assert.equal(
    lookupError,
    null,
    where + ': ctx.reflect.get("' + SERVICE_KEY + '") must not throw' + (lookupError ? ': ' + lookupError.message : ''),
  )
  assert.ok(
    service && typeof service === 'object',
    where + ': the installed Profile must publish the real ' + SERVICE_KEY + ' service (got ' + String(service) + ')',
  )
  for (const method of METHODS) {
    assert.equal(
      typeof service[method],
      'function',
      where + ': ' + SERVICE_KEY + '.' + method + ' must be a callable service method',
    )
  }
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, 'this Entry must be reviewed in the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck needs the installed Entry id')
  const service = requireService(ctx, assert, 'runtimeCheck')

  // ---- ROUGE-1/2/L recall on a registered reference ----
  assert.equal(service.registerRequest('rt-perfect', GOOD), 'rt-perfect')
  assert.equal(service.registerRequest('rt-partial', GOOD), 'rt-partial')
  assert.equal(service.registerRequest('rt-empty', GOOD), 'rt-empty')

  const perfect = service.scoreRouge('rt-perfect', GOOD)
  assert.equal(perfect.geneSetId, 'rt-perfect', 'ROUGE result must be keyed by the gene set')
  assert.deepEqual(
    [perfect.rouge1, perfect.rouge2, perfect.rougeL],
    [1, 1, 1],
    'an exact answer must score 1 on ROUGE-1, ROUGE-2 and ROUGE-L recall',
  )

  // One of two reference unigrams: R1 recall 0.5. There is no shared bigram, and
  // the LCS recall/precision pair is (0.5, 1.0), whose beta=1 F1 is 0.5.
  const partial = service.scoreRouge('rt-partial', 'peroxisome')
  assert.deepEqual(
    [partial.rouge1, partial.rouge2, partial.rougeL],
    [0.5, 0, 0.5],
    'a one-token partial answer must score exactly 0.5 / 0 / 0.5',
  )

  // ROUGE-L is order-sensitive even when unigram recall is perfect.
  const reversed = service.scoreRouge('rt-partial', 'protein peroxisome')
  assert.deepEqual(
    [reversed.rouge1, reversed.rouge2, reversed.rougeL],
    [1, 0, 0.5],
    'reversed tokens must keep ROUGE-1 at 1 but halve the LCS-based ROUGE-L',
  )

  const disjoint = service.scoreRouge('rt-partial', BAD)
  assert.deepEqual(
    [disjoint.rouge1, disjoint.rouge2, disjoint.rougeL],
    [0, 0, 0],
    'a disjoint answer must score zero on every ROUGE variant',
  )

  const blank = service.scoreRouge('rt-partial', '')
  assert.deepEqual([blank.rouge1, blank.rouge2, blank.rougeL], [0, 0, 0], 'an empty answer must score zero, not throw')

  assert.throws(
    () => service.scoreRouge('rt-missing', GOOD),
    /unknown geneSetId/,
    'scoring an unregistered gene set must fail loudly',
  )
  assert.throws(() => service.registerRequest('', GOOD), TypeError, 'registration must reject an empty gene set id')
  assert.throws(() => service.registerRequest('x', ''), TypeError, 'registration must reject an empty reference')
  assert.throws(() => service.scoreRouge('rt-partial', null), TypeError, 'scoring must reject a non-string answer')

  // ---- background semantic percentile ----
  const top = service.scoreSemantic('rt-partial', { gtScore: 0.9, candidateScores: [0.1, 0.2, 0.3] })
  assert.equal(top.percentile, 100, 'a ground truth above every candidate must rank at the 100th percentile')
  const bottom = service.scoreSemantic('rt-partial', { gtScore: 0.5, candidateScores: [0.6, 0.7, 0.8] })
  assert.equal(bottom.percentile, 0, 'a ground truth below every candidate must rank at the 0th percentile')
  // Only 0.4 is strictly below 0.5; the equal score is not counted as below.
  const middle = service.scoreSemantic('rt-partial', { gtScore: 0.5, candidateScores: [0.4, 0.5, 0.6, 0.7] })
  assert.equal(middle.percentile, 25, 'strictly-lower candidates must define the percentile (1 of 4 here)')
  assert.throws(
    () => service.scoreSemantic('rt-partial', { gtScore: 0.5, candidateScores: [] }),
    RangeError,
    'an empty background candidate list must be rejected',
  )
  assert.throws(
    () => service.scoreSemantic('rt-partial', { gtScore: 0.5, candidateScores: [0.2, '0.3'] }),
    TypeError,
    'non-numeric candidate similarities must be rejected',
  )
  assert.throws(
    () => service.scoreSemantic('rt-missing', { gtScore: 0.5, candidateScores: [0.1] }),
    /unknown geneSetId/,
    'semantic scoring must require a registered gene set',
  )

  // ---- human verification aggregation ----
  const verification = service.recordVerification('rt-partial', [
    { label: 'correct' },
    { label: 'correct' },
    { label: 'correct' },
    { label: 'partially correct' },
    { label: 'incorrect' },
    { label: 'incorrect' },
  ])
  assert.deepEqual(
    verification,
    { total: 6, counts: { correct: 3, 'partially correct': 1, incorrect: 2 }, accuracy: 0.5 },
    'verification summary must count every label and compute correctness as correct/total (partial is not correct)',
  )
  assert.throws(
    () => service.recordVerification('rt-partial', [{ label: 'mostly right' }]),
    RangeError,
    'an unknown verification label must be rejected',
  )
  const emptyVerification = service.recordVerification('rt-empty', [])
  assert.deepEqual(
    emptyVerification,
    { total: 0, counts: { correct: 0, 'partially correct': 0, incorrect: 0 }, accuracy: 0 },
    'an empty verification set must summarize to zero without dividing by zero',
  )

  // ---- blind comparison aggregation ----
  const blind = service.recordBlindComparison('rt-partial', [
    { winner: 'A', criteria: { relevance: 'A', readability: 'B', consistency: 'tie', comprehensiveness: 'A' } },
    { winner: 'B', criteria: { relevance: 'B', readability: 'A' } },
    { winner: 'tie', criteria: { consistency: 'A' } },
  ])
  assert.equal(blind.total, 3, 'blind comparison must count every judgment')
  assert.deepEqual(blind.wins, { A: 1, B: 1, tie: 1 }, 'blind comparison must tally overall winners')
  assert.deepEqual(
    blind.perCriterion,
    {
      relevance: { A: 1, B: 1, tie: 0 },
      readability: { A: 1, B: 1, tie: 0 },
      consistency: { A: 1, B: 0, tie: 1 },
      comprehensiveness: { A: 1, B: 0, tie: 0 },
    },
    'blind comparison must tally all four criteria independently',
  )
  assert.throws(
    () => service.recordBlindComparison('rt-partial', [{ winner: 'C' }]),
    RangeError,
    'an unknown blind winner must be rejected',
  )
  assert.throws(
    () => service.recordBlindComparison('rt-partial', [{ winner: 'A', criteria: { relevance: 'maybe' } }]),
    RangeError,
    'an unknown per-criterion decision must be rejected',
  )

  // ---- per-gene-set read-back and isolation ----
  assert.deepEqual(
    service.getResult('rt-partial'),
    {
      geneSetId: 'rt-partial',
      rouge1: 0,
      rouge2: 0,
      rougeL: 0,
      gtScore: 0.5,
      percentile: 25,
      verification: { total: 6, counts: { correct: 3, 'partially correct': 1, incorrect: 2 }, accuracy: 0.5 },
      blindComparison: {
        total: 3,
        wins: { A: 1, B: 1, tie: 1 },
        perCriterion: {
          relevance: { A: 1, B: 1, tie: 0 },
          readability: { A: 1, B: 1, tie: 0 },
          consistency: { A: 1, B: 0, tie: 1 },
          comprehensiveness: { A: 1, B: 0, tie: 0 },
        },
      },
    },
    'a gene set must merge its latest ROUGE, semantic, verification and blind results without cross-gene-set leakage',
  )
  assert.equal(service.getResult('rt-missing'), null, 'reading an unknown gene set must return null')
  const listed = service.listResults()
  assert.ok(Array.isArray(listed), 'listResults must return an array')
  assert.deepEqual(
    listed.map((row) => row.geneSetId).sort(),
    ['rt-empty', 'rt-partial', 'rt-perfect'],
    'listResults must expose exactly the gene sets that produced results',
  )

  // ---- real SessionEvent observation ----
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'the probe must create a real Session')
  const before = service.getObservedEvents().filter((event) => event.sessionId === session.id).length
  assert.equal(before, 0, 'a fresh real Session must start with no plugin-observed events')
  session.append('step/start', { turn: 7, step: 2 })
  session.append('step/end', { turn: 7, step: 2 })
  const observed = service.getObservedEvents().filter((event) => event.sessionId === session.id)
  assert.equal(observed.length, 2, 'the plugin must observe both real step/start and step/end events')
  assert.deepEqual(
    observed.map((event) => [event.type, event.turn, event.step]),
    [
      ['step/start', 7, 2],
      ['step/end', 7, 2],
    ],
    'observed audit entries must preserve the real event coordinates (turn/step)',
  )
  assert.deepEqual(
    observed.map((event) => event.sessionId),
    [session.id, session.id],
    'observed audit entries must preserve the real Session id',
  )
  assert.ok(
    observed.every((event) => typeof event.at === 'number' && Number.isFinite(event.at)),
    'observed audit entries must carry a numeric observation time',
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, 'this Entry must be integrated in the evaluationFeedback role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck needs the installed Entry id')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = requireService(ctx, assert, 'integrationCheck')

  let agentId = null
  let baselineSteps = -1
  let afterRan = false

  const before = (agent) => {
    assert.ok(agent && typeof agent === 'object', 'runTask must pass the real Agent to before()')
    const id = agent.sessionId || (agent.session && agent.session.id)
    assert.ok(typeof id === 'string' && id.length > 0, 'before() must see a real SessionId on the Agent')
    agentId = id
    baselineSteps = service.getObservedEvents().filter((event) => event.sessionId === agentId).length
    assert.equal(
      service.registerRequest('int-real', GOOD),
      'int-real',
      'before() must be able to register the ground truth through the real service',
    )
    assert.equal(service.getResult('int-real'), null, 'registration alone must not fabricate a score')
  }

  const after = (agent, result) => {
    afterRan = true
    assert.ok(agent && typeof agent === 'object', 'runTask must pass the real Agent to after()')
    assert.equal(
      agent.sessionId || (agent.session && agent.session.id),
      agentId,
      'before() and after() must observe the same real Agent Session',
    )
    assert.ok(result && typeof result === 'object', 'after() must receive the host runTask result')
    const requests = result.requests
    const events = result.events
    assert.ok(Array.isArray(requests) && requests.length > 0, 'the real turn must produce at least one model request')
    assert.ok(Array.isArray(events) && events.length > 0, 'the real turn must produce Session events')

    // The submitted task must really be on the model-visible surface.
    const promptText = requests[0].messages
      .filter((message) => message.role === 'user')
      .map((message) => textOf(message.content))
      .join('\n')
    assert.ok(promptText.includes(PROMPT_MARKER), 'the first model request must carry the submitted prompt')
    assert.ok(promptText.includes(GOOD), 'the submitted prompt must name the reference term under evaluation')

    // The service must have observed the real Agent Session's step lifecycle,
    // with the same coordinates carried by the host's own session events.
    const realStepEvents = events.filter((event) => event.type === 'step/start' || event.type === 'step/end')
    assert.ok(realStepEvents.length >= 2, 'the real turn must record step/start and step/end events')
    const realSteps = realStepEvents.map((event) => [event.type, event.data.turn, event.data.step])
    const observed = service.getObservedEvents().filter((event) => event.sessionId === agentId)
    assert.equal(
      observed.length,
      baselineSteps + realSteps.length,
      'the plugin must add exactly one audit entry per observed real step boundary',
    )
    assert.deepEqual(
      observed.map((event) => [event.type, event.turn, event.step]),
      realSteps,
      'the plugin audit trail must mirror the real Session step events, including turn/step coordinates',
    )

    // Evaluate the Agent's actual final answer, then contrast it with a wrong
    // answer to prove the feedback is computed from the real output.
    const assistant = events.findLast((event) => event.type === 'assistant/message')
    assert.ok(assistant, 'the real turn must record a final assistant message')
    const output = textOf(assistant.data.message.content)
    assert.equal(output, GOOD, 'the deterministic text adapter must produce the declared final answer')

    const wrong = service.scoreRouge('int-real', BAD)
    assert.deepEqual(
      [wrong.rouge1, wrong.rouge2, wrong.rougeL],
      [0, 0, 0],
      'the disjoint wrong answer must score zero against the registered reference',
    )
    const scored = service.scoreRouge('int-real', output)
    assert.deepEqual(
      [scored.rouge1, scored.rouge2, scored.rougeL],
      [1, 1, 1],
      'the real assistant output must score 1 on every ROUGE variant',
    )
    const percentile = service.scoreSemantic('int-real', {
      gtScore: 0.95,
      candidateScores: [0.1, 0.2, 0.3, 0.4],
    })
    assert.equal(percentile.percentile, 100, 'the real output semantic score must rank above the synthetic background')

    // Apply both human protocols to the actual output; A is the real answer.
    const verification = service.recordVerification('int-real', [{ label: 'correct' }])
    assert.deepEqual(
      verification,
      { total: 1, counts: { correct: 1, 'partially correct': 0, incorrect: 0 }, accuracy: 1 },
      'the actual correct answer must summarize as fully correct',
    )
    const blind = service.recordBlindComparison('int-real', [
      { winner: 'A', criteria: { relevance: 'A', readability: 'A', consistency: 'A', comprehensiveness: 'A' } },
      { winner: 'A', criteria: { relevance: 'A', readability: 'A', consistency: 'A', comprehensiveness: 'A' } },
      { winner: 'B', criteria: { relevance: 'B', readability: 'A', consistency: 'A', comprehensiveness: 'A' } },
    ])
    assert.equal(blind.wins.A, 2, 'the real answer must win the blind protocol in 2 of 3 judgments')
    assert.equal(blind.wins.B, 1, 'the contrast answer must win exactly one blind judgment')

    const merged = service.getResult('int-real')
    assert.equal(merged.rouge1, 1, 'read-back must retain the real answer ROUGE score')
    assert.equal(merged.percentile, 100, 'read-back must retain the real answer semantic percentile')
    assert.equal(merged.verification.accuracy, 1, 'read-back must retain the human verification summary')
    assert.equal(merged.blindComparison.wins.A, 2, 'read-back must retain the blind comparison summary')
  }

  const result = await runTask({ prompt: PROMPT, responses: [GOOD], before, after })
  assert.equal(afterRan, true, 'the host must invoke the after() checks for the real turn')
  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'runTask must return requests and events')
  assert.ok(service.getResult('int-real'), 'the real service must still hold the integrated evaluation record after the turn')
}