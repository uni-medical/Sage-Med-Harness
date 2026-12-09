// LOCKED: false
// Independent acceptance checks for the MDAgents feedback-evaluator Entry.
//
// Paper basis: MDAgents evaluates after each multi-agent discussion round.
// Each agent states an answer plus confidence; the moderator computes the
// answer distribution and normalized entropy H = -sum p log2 p, decides
// consensus, and emits deterministic moderator feedback (reconcile dissenters,
// ask low-confidence dissenters to reconsider, ask the plurality to justify).
// The per-round entropy series is the convergence trajectory. This Entry is an
// EvaluationFeedback observer: it must not drive the agent loop, add model
// turns, retry agents, terminate the task, or replace AgentFactory.
//
// Storage contract: round markers must be SDK plugin records
// (`plugin:mdagents-feedback/round/start|stance|round/end`) appended through
// appendPluginRecord(), which marks them ignorable so a stored session
// replays. The old implementation wrote bare `mdagentsFeedback/*` events,
// which are unknown and not ignorable, so replay failed.
//
// Phases:
//  - runtimeCheck: service surface, configuration, and unknown-session
//    behavior. Event-driven behavior is asserted where real Agent sessions are
//    available (integrationCheck), because only a session owned by the Agent
//    lifecycle publishes `session/event` to the Profile observer.
//  - integrationCheck: two genuine deterministic Agent turns. Fixture rounds
//    are appended as plugin records to the real Agent session; a real
//    assistant/message then opens and (via an explicit END) closes one more
//    round, so parsing, arithmetic, feedback, convergence and replay are all
//    exercised on real session events.

const SERVICE_KEY = 'mdagentsFeedbackEvaluator'
const RECORD_PREFIX = 'plugin:mdagents-feedback/'
const START = RECORD_PREFIX + 'round/start'
const STANCE = RECORD_PREFIX + 'stance'
const END = RECORD_PREFIX + 'round/end'
const LEGACY_PREFIX = 'mdagentsFeedback/'
const EPS = 1e-12

// Fixtures shared with fixtures-precheck.mjs. The precheck imports only these
// answer texts and independently recomputes entropy/share/feedback counts; it
// never imports the Entry source, constructs a ctx, or calls the service.
export const FIXTURES = {
  round0: [
    {agentId: 'pathologist', text: 'Final answer: (A) confidence: 90%'},
    {agentId: 'radiologist', text: 'Final answer: (A) confidence: 85%'},
    {agentId: 'oncologist', text: 'Final answer: (A) confidence: 80%'},
    {agentId: 'surgeon', text: 'Final answer: (B) confidence: 90%'},
  ],
  round1: [
    {agentId: 'pathologist', text: 'Final answer: (A) confidence: 90%'},
    {agentId: 'radiologist', text: 'Final answer: (A) confidence: 80%'},
    {agentId: 'oncologist', text: 'Final answer: (B) confidence: 30%'},
    {agentId: 'surgeon', text: 'Final answer: (B) confidence: 90%'},
  ],
  round2: [
    {agentId: 'pathologist', text: 'Final answer: (A) confidence: 90%'},
    {agentId: 'radiologist', text: 'Final answer: (A) confidence: 80%'},
    {agentId: 'oncologist', text: 'Final answer: (A) confidence: 70%'},
  ],
  distinct(agentCount) {
    const stances = []
    for (let i = 1; i <= agentCount; i += 1) stances.push({agentId: 'agent-' + i, text: 'Final answer: x' + i + ' confidence: 80%'})
    return stances
  },
  unparsed: [
    {agentId: 'generalist', text: 'Imaging findings remain ambiguous and further workup is needed.'},
  ],
  finalAnswer: {prompt: 'Read the pathology report and state your final diagnosis letter and confidence.', text: 'Final answer: (C) confidence: 90%'},
  ambiguousAnswer: {prompt: 'Describe the slide and note any ambiguity without choosing an option.', text: 'Imaging findings remain ambiguous and further workup is needed.'},
}

const near = (a, b) => typeof a === 'number' && Math.abs(a - b) <= EPS
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'a real DSH context is required')
  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', 'Profile did not expose the declared service "' + SERVICE_KEY + '"')
  for (const method of ['getSessionState', 'convergence', 'latestFeedback', 'classify', 'reset']) {
    assert.equal(typeof service[method], 'function', 'service is missing method ' + method)
  }
  assert.ok(service.config && typeof service.config === 'object', 'service has no config surface')
  const threshold = service.config.consensusThreshold
  const maxRounds = service.config.maxRounds
  assert.ok(typeof threshold === 'number' && threshold > 0 && threshold <= 1, 'consensusThreshold must be in (0,1]: ' + String(threshold))
  assert.ok(Number.isInteger(maxRounds) && maxRounds > 0, 'maxRounds must be a positive integer: ' + String(maxRounds))
  return service
}

function requireSdk(assert, sdk) {
  assert.ok(sdk && typeof sdk.appendPluginRecord === 'function', 'SDK must expose appendPluginRecord')
  assert.ok(typeof sdk.pluginRecordOf === 'function', 'SDK must expose pluginRecordOf')
  assert.ok(sdk.KNOWN_SESSION_EVENT_TYPES && typeof sdk.KNOWN_SESSION_EVENT_TYPES.has === 'function',
    'SDK must expose KNOWN_SESSION_EVENT_TYPES for the storage contract')
  return sdk
}

function appendRound(session, appendPluginRecord, stances, roundIndex, assert) {
  assert.equal(typeof session?.append, 'function', 'a real Agent session is required')
  const seq = appendPluginRecord(session, START, {roundIndex})
  assert.ok(Number.isInteger(seq), 'SDK must commit the round-start plugin record')
  for (const stance of stances) {
    const stanceSeq = appendPluginRecord(session, STANCE, {agentId: stance.agentId, text: stance.text})
    assert.ok(Number.isInteger(stanceSeq), 'SDK must commit each stance plugin record')
  }
  const endSeq = appendPluginRecord(session, END, {})
  assert.ok(Number.isInteger(endSeq), 'SDK must commit the round-end plugin record')
}

/** Expected convergence verdict, derived from the documented trajectory rules. */
function convergenceOf(series, maxRounds, consensusSeries) {
  if (series.length === 0) return {converged: false, reason: 'no-rounds', delta: 0, rounds: 0}
  const lastConsensus = consensusSeries[consensusSeries.length - 1] === true
  if (series.length === 1) {
    if (series[0] === 0) {
      return lastConsensus
        ? {converged: true, reason: 'single-round-consensus', delta: 0, rounds: 1}
        : {converged: false, reason: 'zero-entropy-without-consensus', delta: 0, rounds: 1}
    }
    return {converged: false, reason: 'insufficient-rounds', delta: 0, rounds: 1}
  }
  const delta = series[0] - series[series.length - 1]
  if (series.length >= maxRounds) return {converged: false, reason: 'round-budget-exhausted', delta, rounds: series.length}
  if (series[series.length - 1] === 0) {
    return lastConsensus
      ? {converged: true, reason: 'zero-entropy', delta, rounds: series.length}
      : {converged: false, reason: 'zero-entropy-without-consensus', delta, rounds: series.length}
  }
  if (delta > 0) return {converged: false, reason: 'decreasing-but-not-zero', delta, rounds: series.length}
  return {converged: false, reason: 'non-decreasing-entropy', delta, rounds: series.length}
}

function assertConverges(service, sessionId, rounds, maxRounds, assert, label) {
  const series = rounds.map((round) => round.entropy)
  const consensus = rounds.map((round) => round.consensus === true)
  const expected = convergenceOf(series, maxRounds, consensus)
  const actual = service.convergence(sessionId)
  assert.equal(actual.converged, expected.converged, label + ': converged flag must follow the entropy trajectory: ' + JSON.stringify({actual, expected}))
  assert.equal(actual.reason, expected.reason, label + ': convergence reason must follow the entropy trajectory: ' + JSON.stringify({actual, expected}))
  assert.equal(actual.rounds, expected.rounds, label + ': convergence round count')
  assert.ok(near(actual.delta, expected.delta), label + ': convergence delta must be first minus last entropy: ' + JSON.stringify({actual, expected}))
}

function feedbackOf(round, kind) {
  return round.feedback.filter((item) => item.kind === kind)
}

function assistantText(result) {
  return (Array.isArray(result && result.events) ? result.events : [])
    .filter((event) => event && event.type === 'assistant/message')
    .flatMap((event) => (Array.isArray(event.data?.message?.content) ? event.data.message.content : []))
    .filter((block) => block && block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function requestText(result) {
  return JSON.stringify(Array.isArray(result && result.requests) ? result.requests : [])
}

async function assertReplaySafe(ctx, assert, sdk, sessionId, label) {
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  assert.ok(snapshot && snapshot.session && snapshot.session.id === sessionId, label + ': readSession must return the same real session')
  assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, label + ': readSession must return the replayed event log')
  assert.deepEqual(
    snapshot.events.filter((event) => typeof event.type === 'string' && event.type.startsWith(LEGACY_PREFIX)).map((event) => event.type),
    [],
    label + ': a stored session must not contain bare "' + LEGACY_PREFIX + '*" events',
  )
  for (const event of snapshot.events) {
    const known = sdk.KNOWN_SESSION_EVENT_TYPES.has(event.type)
    const pluginRecord = event.ignorable === true && typeof event.type === 'string' && event.type.startsWith(RECORD_PREFIX)
    assert.ok(known || pluginRecord, label + ': stored event ' + event.type + ' must be a known type or an ignorable plugin record')
  }
  const records = snapshot.events.filter((event) => typeof event.type === 'string' && event.type.startsWith(RECORD_PREFIX))
  assert.ok(records.length > 0, label + ': the round protocol must be stored as plugin records')
  for (const event of records) {
    assert.equal(event.ignorable, true, label + ': plugin record ' + event.type + ' must be marked ignorable')
    const record = sdk.pluginRecordOf(event)
    assert.ok(record && record.type === event.type, label + ': pluginRecordOf must decode ' + event.type)
    assert.ok(record.data && typeof record.data === 'object', label + ': plugin record payload must survive replay')
  }
  return snapshot
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'this Entry is an evaluation-feedback observer')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the accepted Entry')
  const service = requireService(ctx, assert)

  // Unknown sessions are inert and never fabricate an evaluation.
  const unknown = 'mdagents-feedback-unknown-' + Date.now() + '-' + Math.random().toString(36).slice(2)
  assert.equal(service.getSessionState(unknown), null, 'an unobserved session must have no state')
  assert.deepEqual(service.latestFeedback(unknown), [], 'an unobserved session must have no feedback')
  assert.deepEqual(service.classify(unknown), ['no-rounds'], 'an unobserved session must classify as no-rounds')
  const conv = service.convergence(unknown)
  assert.equal(conv.converged, false, 'an unobserved session must not be reported converged')
  assert.equal(conv.reason, 'unknown-session', 'unknown-session reason: ' + JSON.stringify(conv))
  assert.equal(conv.rounds, 0)
  service.reset(unknown)
  assert.equal(service.getSessionState(unknown), null, 'reset of an unobserved session is a no-op')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'integration must run under the declared evaluationFeedback role')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the accepted Entry')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask host surface')
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'host must expose native ctx.sessionQuery.readSession')
  const service = requireService(ctx, assert)
  const sdk = requireSdk(assert, await ctx.loader.import('@deepseek-ai/dsh-session'))
  const {appendPluginRecord} = sdk
  const threshold = service.config.consensusThreshold
  const maxRounds = service.config.maxRounds

  // ---- Session A: three fixture rounds, then a real assistant round. ----
  let sessionAId = null
  let stateA = null
  await runTask({
    prompt: FIXTURES.finalAnswer.prompt,
    responses: [FIXTURES.finalAnswer.text],
    before(agent) {
      assert.ok(agent?.session && typeof agent.session.append === 'function', 'before hook receives a real Agent session')
      appendRound(agent.session, appendPluginRecord, FIXTURES.round0, 0, assert)
      appendRound(agent.session, appendPluginRecord, FIXTURES.round1, 1, assert)
      appendRound(agent.session, appendPluginRecord, FIXTURES.round2, 2, assert)
    },
    async after(agent, result) {
      const sessionId = agent.session.id
      sessionAId = sessionId
      const text = assistantText(result)
      assert.match(text, /Final answer: \(C\) confidence: 90%/, 'the deterministic response did not reach the real assistant message')
      assert.ok(result.events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'),
        'the real Agent turn did not complete')
      assert.equal(result.requests.length, 1, 'the evaluation-only Entry must not add model turns')
      assert.match(JSON.stringify(result.requests[0].messages), /pathology report/, 'the real model request must carry the user prompt')
      assert.ok(!/mdagents-feedback|reconcile-with-majority|justify-majority|reconsider-low-confidence/.test(requestText(result)),
        'evaluator records/feedback must not enter the model-visible request')
      assert.ok(!/Final answer: \(A\)/.test(requestText(result)), 'appended plugin records must not enter the model-visible request')

      const beforeRealRound = service.getSessionState(sessionId)
      assert.ok(beforeRealRound, 'the fixture rounds were not observed on the real Agent session')
      assert.equal(beforeRealRound.rounds.length, 3, 'three start..stance..end fixture rounds must close three rounds: ' + JSON.stringify(beforeRealRound.rounds))

      const [r0, r1, r2] = beforeRealRound.rounds
      assert.deepEqual(r0.stances.map((s) => ({agentId: s.agentId, parsed: s.parsed, answer: s.answer, confidence: s.confidence})), [
        {agentId: 'pathologist', parsed: true, answer: 'A', confidence: 0.9},
        {agentId: 'radiologist', parsed: true, answer: 'A', confidence: 0.85},
        {agentId: 'oncologist', parsed: true, answer: 'A', confidence: 0.8},
        {agentId: 'surgeon', parsed: true, answer: 'B', confidence: 0.9},
      ], 'plugin-record stance {agentId,text} must be parsed and attributed: ' + JSON.stringify(r0.stances))
      assert.deepEqual(r0.distribution, {A: 3, B: 1})
      assert.equal(r0.majority, 'A')
      assert.equal(r0.majorityShare, 0.75)
      assert.ok(near(r0.entropy, 0.8112781244591328), '3/1 entropy must be 0.8112781244591328, got ' + r0.entropy)
      const c0 = 0.75 >= threshold
      assert.equal(r0.consensus, c0, 'consensus must be majorityShare >= configured threshold ' + threshold)
      assert.equal(r0.feedback.length, c0 ? 0 : 4)
      if (!c0) {
        const dissent = r0.feedback.filter((item) => item.agentId === 'surgeon')
        assert.equal(dissent.length, 1, 'the dissenting agent must receive exactly one feedback item')
        assert.equal(dissent[0].kind, 'reconcile-with-majority', 'a 90%-confidence dissenter must be asked to reconcile: ' + JSON.stringify(dissent[0]))
        assert.match(dissent[0].message, /"B"/)
        assert.match(dissent[0].message, /3\/4/)
        assert.match(dissent[0].message, /"A"/)
        assert.equal(feedbackOf(r0, 'justify-majority').length, 3)
      }
      assert.ok(r0.tags.includes(c0 ? 'consensus-reached' : 'disagreement'), 'round 0 tags: ' + JSON.stringify(r0.tags))
      assert.ok(!r0.tags.includes('unparsed-stance'))

      assert.deepEqual(r1.distribution, {A: 2, B: 2})
      assert.equal(r1.majority, 'A')
      assert.equal(r1.majorityShare, 0.5)
      assert.ok(near(r1.entropy, 1), '2/2 entropy must be 1, got ' + r1.entropy)
      const c1 = 0.5 >= threshold
      assert.equal(r1.consensus, c1)
      assert.equal(r1.feedback.length, c1 ? 0 : 4)
      if (!c1) {
        const low = feedbackOf(r1, 'reconsider-low-confidence')
        assert.equal(low.length, 1, 'the <50% dissenter must get reconsider-low-confidence: ' + JSON.stringify(r1.feedback))
        assert.equal(low[0].agentId, 'oncologist')
        assert.equal(feedbackOf(r1, 'reconcile-with-majority').length, 1)
        assert.equal(feedbackOf(r1, 'justify-majority').length, 2)
      }

      assert.equal(r2.entropy, 0)
      assert.equal(r2.majorityShare, 1)
      assert.equal(r2.consensus, true)
      assert.equal(r2.majority, 'A')
      assert.deepEqual(r2.feedback, [])
      assert.ok(r2.tags.includes('consensus-reached'))
      assert.deepEqual(beforeRealRound.entropySeries, [r0.entropy, r1.entropy, 0], 'entropySeries must follow the observed rounds')
      assert.equal(beforeRealRound.lastVerdict.consensus, true)
      assert.equal(beforeRealRound.lastVerdict.majority, 'A')
      assert.equal(beforeRealRound.lastVerdict.entropy, 0)
      assert.deepEqual(beforeRealRound.lastVerdict.distribution, {A: 3})
      assertConverges(service, sessionId, beforeRealRound.rounds, maxRounds, assert, 'three rounds')

      // Close the real assistant round. An auto-closing implementation treats
      // this END as a no-op; the observable outcome is the same.
      appendPluginRecord(agent.session, END, {})
      await tick()
      const afterRealRound = service.getSessionState(sessionId)
      assert.equal(afterRealRound.rounds.length, 4, 'the real assistant/message must become one observed round: ' + JSON.stringify(afterRealRound.rounds))
      const real = afterRealRound.rounds[3]
      const stance = real.stances.filter((s) => s.parsed).find((s) => s.answer === 'C')
      assert.ok(stance, 'the real assistant text "Final answer: (C)" was not parsed into stance C: ' + JSON.stringify(real.stances))
      assert.equal(stance.confidence, 0.9)
      assert.equal(real.consensus, true)
      assert.equal(real.majority, 'C')
      assert.equal(real.majorityShare, 1)
      assert.equal(real.entropy, 0)
      assert.deepEqual(real.feedback, [], 'a unanimous real round needs no moderator feedback')
      assert.ok(real.tags.includes('consensus-reached'), 'real unanimous round tags: ' + JSON.stringify(real.tags))
      assertConverges(service, sessionId, afterRealRound.rounds, maxRounds, assert, 'real assistant round')

      // Reading evaluation state is observation-only: no appends.
      const beforeRead = (await ctx.sessionQuery.readSession(sessionId)).events.length
      service.getSessionState(sessionId)
      service.convergence(sessionId)
      service.latestFeedback(sessionId)
      service.classify(sessionId)
      const afterRead = (await ctx.sessionQuery.readSession(sessionId)).events.length
      assert.equal(afterRead, beforeRead, 'reading evaluation state must not append session events')

      await assertReplaySafe(ctx, assert, sdk, sessionId, 'session A')
      stateA = afterRealRound
    },
  })
  assert.ok(stateA, 'session A integration assertions did not run')
  assert.ok(sessionAId, 'session A id was not captured')

  // ---- Session B: all-distinct round + unparsed round + real ambiguous round. ----
  const n = Math.max(4, Math.min(20, Math.ceil(2 / threshold) + 1))
  const share = 1 / n
  const distinctConsensus = share >= threshold
  let sessionBId = null
  await runTask({
    prompt: FIXTURES.ambiguousAnswer.prompt,
    responses: [FIXTURES.ambiguousAnswer.text],
    before(agent) {
      appendRound(agent.session, appendPluginRecord, FIXTURES.distinct(n), 0, assert)
      appendRound(agent.session, appendPluginRecord, FIXTURES.unparsed, 1, assert)
    },
    async after(agent, result) {
      sessionBId = agent.session.id
      assert.match(assistantText(result), /ambiguous/, 'the second deterministic response did not reach the real session')
      assert.equal(result.requests.length, 1, 'the observation-only Entry must not add model turns in the second task')

      const state = service.getSessionState(sessionBId)
      assert.ok(state, 'the second real session has no evaluator state')
      assert.equal(state.rounds.length, 2, 'two fixture rounds must close on session B')
      const d = state.rounds[0]
      assert.equal(d.stances.length, n)
      assert.equal(d.distribution.x1, 1)
      assert.equal(d.majorityShare, share, 'each of ' + n + ' distinct answers must have share 1/' + n)
      assert.ok(near(d.entropy, Math.log2(n)), 'entropy of ' + n + ' equal distinct answers must be log2(' + n + '), got ' + d.entropy)
      assert.equal(d.consensus, distinctConsensus)
      assert.equal(d.feedback.length, distinctConsensus ? 0 : n)
      if (!distinctConsensus) {
        assert.equal(feedbackOf(d, 'justify-majority').length, 1)
        assert.equal(feedbackOf(d, 'reconcile-with-majority').length, n - 1)
        for (const item of d.feedback) {
          assert.ok(item.message.includes('/' + n + ' agents'), 'moderator feedback must state the ' + n + '-agent distribution: ' + item.message)
        }
      }

      const u = state.rounds[1]
      assert.equal(u.stances.length, 1)
      assert.equal(u.stances[0].parsed, false)
      assert.equal(u.stances[0].reason, 'no-answer-marker')
      assert.equal(u.stances[0].answer, null)
      assert.deepEqual(u.distribution, {})
      assert.equal(u.majority, null)
      assert.equal(u.majorityShare, 0)
      assert.equal(u.consensus, false)
      assert.equal(u.entropy, 0)
      assert.deepEqual(u.feedback, [])
      assert.ok(u.tags.includes('unparsed-stance'), 'an unparseable stance must be tagged: ' + JSON.stringify(u.tags))
      assert.ok(u.tags.includes('zero-entropy-without-consensus'))
      assert.ok(!u.tags.includes('consensus-reached'))

      // The ambiguous real assistant text also carries no answer marker.
      appendPluginRecord(agent.session, END, {})
      await tick()
      const closed = service.getSessionState(sessionBId)
      assert.equal(closed.rounds.length, 3, 'the ambiguous assistant message must be observed as its own round')
      const real = closed.rounds[2]
      assert.ok(real.stances.length > 0, 'the real text without an answer marker was not recorded at all')
      assert.ok(real.stances.every((s) => s.parsed === false), 'the ambiguous real text must not be fabricated into an answer: ' + JSON.stringify(real.stances))
      assert.ok(real.tags.includes('unparsed-stance'))
      assert.ok(real.tags.includes('zero-entropy-without-consensus'))
      assertConverges(service, sessionBId, closed.rounds, maxRounds, assert, 'session B')
      assert.equal(service.convergence(sessionBId).converged, false, 'a trajectory ending without consensus must not converge')

      await assertReplaySafe(ctx, assert, sdk, sessionBId, 'session B')
    },
  })

  assert.ok(sessionBId, 'session B assertions did not run')
  assert.notEqual(sessionBId, sessionAId, 'the two real tasks must use distinct sessions')

  // Cross-session isolation: session A keeps its own four observed rounds.
  const isolatedA = service.getSessionState(sessionAId)
  assert.ok(isolatedA, 'session A state disappeared after session B ran')
  assert.equal(isolatedA.rounds.length, 4, 'session A must keep its four rounds')
  assert.equal(isolatedA.rounds[0].majorityShare, 0.75)
  assert.equal(isolatedA.rounds[3].majority, 'C')
  assert.equal(service.getSessionState(sessionBId).rounds.length, 3, 'session B keeps its three rounds')
  service.reset(sessionBId)
  assert.equal(service.getSessionState(sessionBId), null, 'reset must remove that session state')
  assert.equal(service.getSessionState(sessionAId).rounds.length, 4, 'reset of one session must not affect another')
}