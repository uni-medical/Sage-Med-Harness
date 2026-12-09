// LOCKED: false
// Independent admission check for the POPPER evaluation-feedback Entry.
//
// This module imports nothing from the candidate. The probe supplies the
// installed Profile's real ctx, a counting assert, and runTask. The checks are
// derived from the paper's Figure 1 / Algorithm 1 and the Entry's capability
// statement, not from the candidate's self-test:
//
//   design proposal -> self-refine critic -> relevance checker (R < r0 is
//   discarded and the designer must propose again) -> execution p-value ->
//   e_i = kappa * p_i^(kappa-1) -> E_i = product e_s -> stop at E_i >= 1/alpha
//   or at the finite test/proposal budget.
//
// The runtime phase checks the real installed service and real session events.
// The integration phase checks one real Agent turn in which a model-visible
// tool carries the evaluator's decisions back into the model context.

const SERVICE = 'popperEvalFeedback'
const ROLE = 'evaluationFeedback'
const TOL = 1e-9

const proposal = (key, overrides = {}) => ({
  key,
  nullImpliedByMainNull: true,
  dataAvailable: true,
  implication: 1,
  mechanism: 1,
  predictive: 1,
  feasibility: 1,
  ...overrides,
})

const weakProposal = (key) => proposal(key, {implication: 0.1, mechanism: 0.1, predictive: 0.1, feasibility: 0.1})
const strongProposal = (key) => proposal(key)

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block.text === 'string') return block.text
      if (block && typeof block.content === 'string') return block.content
      return JSON.stringify(block)
    }).join('')
  }
  if (content && typeof content === 'object') return JSON.stringify(content)
  return String(content ?? '')
}

function close(assert, actual, expected, label) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), label + ' must be a finite number, got ' + JSON.stringify(actual))
  assert.ok(Math.abs(actual - expected) <= TOL, label + ': expected ' + expected + ', got ' + actual)
}

function parseDecision(content, label, assert) {
  const text = textOf(content).trim()
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    assert.fail(label + ' must be a JSON decision object, got: ' + text.slice(0, 500))
  }
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), label + ' must be a decision object')
  return value
}

function toolResultValue(result, label, assert) {
  if (result && result.value && typeof result.value === 'object') return result.value
  return parseDecision(result && result.content, label, assert)
}

function modelToolDecisions(request, assert) {
  return request.messages
    .filter((message) => message && message.role === 'tool')
    .map((message, index) => parseDecision(message.content, 'model-visible tool result ' + (index + 1), assert))
}

function findEvaluationTool(ctx, assert) {
  assert.ok(ctx.tools && typeof ctx.tools.schemas === 'function', 'the installed Profile must expose ctx.tools.schemas')
  const schemas = ctx.tools.schemas()
  assert.ok(Array.isArray(schemas) && schemas.length > 0, 'ctx.tools.schemas must return the model-visible tools')
  const matches = schemas.filter((candidate) => {
    const name = String(candidate && candidate.name || '')
    const description = String(candidate && candidate.description || '')
    const named = /(popper|eval|feedback|hypoth)/i.test(name) || /(popper|evaluation feedback|hypothesis validation)/i.test(description)
    return named && /(proposal|hypothes)/i.test(description) && /(p-?value|e-?value|evidence)/i.test(description)
  })
  assert.equal(
    matches.length,
    1,
    'the evaluationFeedback Entry must register exactly one model-visible evaluation tool; candidates: ' +
      schemas.map((candidate) => candidate && candidate.name).join(', '),
  )
  return matches[0]
}

function assertToolSchema(schema, assert) {
  assert.ok(schema.parameters && schema.parameters.type === 'object', 'the evaluation tool must take an object')
  const properties = schema.parameters.properties || {}
  const required = Array.isArray(schema.parameters.required) ? schema.parameters.required : []
  assert.ok(properties.action && required.includes('action'), 'the evaluation tool must require an action')
  const actions = properties.action && Array.isArray(properties.action.enum) ? properties.action.enum : []
  assert.ok(actions.includes('propose') && actions.includes('test'), 'the evaluation tool action enum must include propose and test')
  const proposalProperties = properties.proposal && properties.proposal.properties ? properties.proposal.properties : properties
  for (const field of ['key', 'nullImpliedByMainNull', 'dataAvailable', 'implication', 'mechanism', 'predictive', 'feasibility']) {
    assert.ok(proposalProperties[field], 'the proposal input must expose ' + field)
  }
  if (!properties.proposal) {
    assert.ok(properties.pValue || properties.p_value || properties.p, 'the test input must expose pValue')
  }
}

function proposalArguments(schema, value) {
  const properties = schema.parameters.properties || {}
  return properties.proposal ? {action: 'propose', proposal: value} : {action: 'propose', ...value}
}

function testArguments(schema, value) {
  const properties = schema.parameters.properties || {}
  if (properties.pValue) return {action: 'test', pValue: value}
  if (properties.p_value) return {action: 'test', p_value: value}
  return {action: 'test', p: value}
}

async function newSession(ctx) {
  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  return session
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required')
  assert.equal(role, ROLE, 'the Entry must declare harness.role=' + ROLE)
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the check must receive the current Entry id')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide the ' + SERVICE + ' service')
  for (const method of ['scoreProposal', 'criticCheck', 'gateProposal', 'pToE', 'aggregateEValues', 'recordProposal', 'recordPValue', 'snapshot']) {
    assert.equal(typeof service[method], 'function', 'the evaluation service must expose ' + method + '()')
  }

  const config = service.config
  assert.ok(config && typeof config === 'object', 'the evaluation service must expose its effective config')
  const alpha = config.alpha
  const kappa = config.kappa
  const threshold = config.relevanceThreshold
  assert.ok(typeof alpha === 'number' && alpha > 0 && alpha < 1, 'alpha must be in (0,1)')
  assert.ok(typeof kappa === 'number' && kappa > 0 && kappa < 1, 'kappa must be in (0,1)')
  assert.ok(typeof threshold === 'number' && threshold > 0 && threshold <= 1, 'relevanceThreshold must be in (0,1]')
  assert.ok(Number.isInteger(config.maxTests) && config.maxTests >= 1, 'maxTests must be a positive integer')
  assert.ok(Number.isInteger(config.maxProposals) && config.maxProposals >= 1, 'maxProposals must be a positive integer')

  // 1. Real session events are observed, not fabricated.
  const observed = await newSession(ctx)
  assert.ok(observed && observed.id, 'ctx.sessions.create must return a real session')
  await observed.append('step/start', {turn: 0, step: 0})
  await observed.append('step/end', {turn: 0, step: 0})
  await new Promise((resolve) => setTimeout(resolve, 0))
  const observedDecision = service.recordProposal(observed.id, strongProposal('observed-strong'))
  assert.equal(observedDecision.accepted, true, 'a fully relevant proposal must be accepted')
  const observedSnapshot = service.snapshot(observed.id)
  assert.ok(observedSnapshot.events >= 2, 'the service must observe real session events through ctx.on(session/event)')
  assert.equal(observedSnapshot.accepted.length, 1, 'the accepted proposal must be recorded for the real session')

  // 2. The rubric is deterministic, bounded, and threshold-gated.
  const scoreObject = {key: 'score', implication: 1, mechanism: 1, predictive: 1, feasibility: 1}
  assert.equal(service.scoreProposal(scoreObject), 1, 'a fully relevant proposal must score 1')
  const scoreZero = {key: 'zero', implication: 0, mechanism: 0, predictive: 0, feasibility: 0}
  assert.equal(service.scoreProposal(scoreZero), 0, 'a fully irrelevant proposal must score 0')
  const mid = {key: 'mid', implication: 0.5, mechanism: 0.5, predictive: 0.5, feasibility: 0.5}
  const midScore = service.scoreProposal(mid)
  assert.ok(midScore > 0 && midScore < 1, 'the rubric must produce a bounded intermediate score')
  const bumped = {...mid, feasibility: 0.6}
  assert.ok(service.scoreProposal(bumped) > midScore, 'raising one rubric field must not lower the relevance score')

  const weakGate = service.gateProposal(weakProposal('weak-gate'), [])
  assert.equal(weakGate.accepted, false, 'a below-threshold proposal must be rejected')
  assert.equal(weakGate.stage, 'relevance', 'the rejection must be attributed to the relevance gate')
  assert.ok(weakGate.score < threshold, 'the rejected proposal score must be below the configured threshold')
  const strongGate = service.gateProposal(strongProposal('strong-gate'), [])
  assert.equal(strongGate.accepted, true, 'a fully relevant proposal must pass the gate')

  // 3. Critic checks cover null implication, data availability, and redundancy.
  const noNull = service.criticCheck(proposal('no-null', {nullImpliedByMainNull: false}), [])
  assert.equal(noNull.ok, false, 'a sub-hypothesis not implied null under the main null must be rejected')
  assert.ok(noNull.reasons.some((reason) => /null/i.test(reason)), 'the critic must explain the null-implication failure')
  const noData = service.criticCheck(proposal('no-data', {dataAvailable: false}), [])
  assert.equal(noData.ok, false, 'a proposal without available data must be rejected')
  assert.ok(noData.reasons.some((reason) => /data/i.test(reason)), 'the critic must explain the data-availability failure')
  const redundant = service.criticCheck(strongProposal('already-seen'), [{key: 'already-seen'}])
  assert.equal(redundant.ok, false, 'a proposal that duplicates an accepted key must be rejected')
  assert.ok(redundant.reasons.some((reason) => /redundant/i.test(reason)), 'the critic must explain the redundancy failure')
  const criticGate = service.gateProposal(proposal('critic-gate', {dataAvailable: false}), [])
  assert.equal(criticGate.accepted, false, 'a critic failure must stop the proposal before scoring')
  assert.equal(criticGate.stage, 'critic', 'the rejection must be attributed to the critic stage')

  // 4. The paper's p-to-e calibration and product aggregation.
  const expectedE = (p) => kappa * Math.pow(p, kappa - 1)
  close(assert, service.pToE(0.25), expectedE(0.25), 'pToE(0.25)')
  close(assert, service.pToE(0.01), expectedE(0.01), 'pToE(0.01)')
  close(assert, service.pToE(1), expectedE(1), 'pToE(1)')
  assert.throws(() => service.pToE(-0.01), 'a negative p-value must be rejected')
  assert.throws(() => service.pToE(1.01), 'a p-value above 1 must be rejected')
  const aggregated = service.aggregateEValues([2, 3])
  close(assert, aggregated.eValue, 6, 'aggregateEValues([2,3]).eValue')
  close(assert, aggregated.threshold, 1 / alpha, 'aggregateEValues threshold')
  assert.equal(aggregated.rejected, false, 'E < 1/alpha must not reject')
  const boundary = service.aggregateEValues([1 / alpha])
  assert.equal(boundary.rejected, true, 'E == 1/alpha must reject (>= boundary)')
  assert.throws(() => service.aggregateEValues([-1]), 'a negative e-value must be rejected')

  // 5. Sequential evidence continues, then stops at the exact threshold.
  const sequential = await newSession(ctx)
  const middleP = Math.pow(Math.sqrt(1 / alpha) / kappa, 1 / (kappa - 1))
  const first = service.recordPValue(sequential.id, middleP)
  close(assert, first.eValue, Math.sqrt(1 / alpha), 'first sequential e-value')
  assert.equal(first.rejected, false, 'one below-threshold e-value must continue')
  assert.equal(first.done, false, 'the loop must continue after the first test')
  const second = service.recordPValue(sequential.id, middleP)
  close(assert, second.eValue, 1 / alpha, 'second sequential e-value')
  assert.equal(second.rejected, true, 'E == 1/alpha must reject the null hypothesis')
  assert.equal(second.done, true, 'a rejected hypothesis must terminate the sequence')
  const afterStop = service.recordPValue(sequential.id, middleP)
  assert.equal(afterStop.done, true, 'a terminated sequence must stay terminated')
  const sequentialSnapshot = service.snapshot(sequential.id)
  assert.equal(sequentialSnapshot.pValues.length, 2, 'a terminated sequence must not accept another p-value')
  close(assert, sequentialSnapshot.eValue, 1 / alpha, 'terminated sequence e-value')

  // 6. The finite test budget stops the loop without a false rejection.
  const maxTestSession = await newSession(ctx)
  let lastTest
  for (let index = 0; index < config.maxTests; index += 1) {
    lastTest = service.recordPValue(maxTestSession.id, 1)
    assert.equal(lastTest.rejected, false, 'p=1 must not reject the null hypothesis')
    if (index < config.maxTests - 1) assert.equal(lastTest.done, false, 'the loop must continue before maxTests')
  }
  assert.equal(lastTest.done, true, 'maxTests must terminate the loop')
  const maxTestSnapshot = service.snapshot(maxTestSession.id)
  assert.equal(maxTestSnapshot.pValues.length, config.maxTests, 'maxTests must bound the number of aggregated p-values')
  assert.equal(maxTestSnapshot.rejected, false, 'maxTests termination must not claim rejection')

  // 7. The finite proposal budget stops the outer design loop.
  assert.ok(config.maxProposals <= 100, 'maxProposals must be a bounded positive integer, got ' + config.maxProposals)
  const budgetSession = await newSession(ctx)
  for (let index = 0; index < config.maxProposals; index += 1) {
    const decision = service.recordProposal(budgetSession.id, weakProposal('budget-' + index))
    assert.equal(decision.accepted, false, 'each below-threshold proposal must be rejected')
  }
  const blocked = service.recordProposal(budgetSession.id, strongProposal('after-proposal-budget'))
  assert.equal(blocked.accepted, false, 'a proposal arriving after maxProposals must not be accepted')
  assert.ok(
    blocked.done === true || /budget|exhaust|done|termin/i.test(JSON.stringify(blocked)),
    'the exhausted proposal budget must be reported as a terminal decision',
  )
  const budgetSnapshot = service.snapshot(budgetSession.id)
  assert.equal(budgetSnapshot.accepted.length, 0, 'no proposal may be accepted after the proposal budget is exhausted')
  assert.ok(budgetSnapshot.rejectedProposals.length >= config.maxProposals, 'all rejected proposals must remain recorded')
  assert.equal(budgetSnapshot.done, true, 'the outer design loop must be terminally done')

  // 8. State is per real session, and the evaluator never calls an external model.
  const otherSnapshot = service.snapshot(observed.id)
  assert.equal(otherSnapshot.pValues.length, 0, 'p-values from another session must not leak into this session')
  assert.equal(service.snapshot(sequential.id).accepted.length, 0, 'accepted proposals must not leak across sessions')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required')
  assert.equal(role, ROLE, 'the Entry must declare harness.role=' + ROLE)
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the check must receive the current Entry id')
  assert.ok(ctx.tools && typeof ctx.tools.schemas === 'function', 'the installed Profile must expose ctx.tools.schemas')
  assert.ok(typeof runTask === 'function', 'integrationCheck requires the host runTask helper')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide the ' + SERVICE + ' service')
  const alpha = service.config.alpha
  const kappa = service.config.kappa
  const threshold = service.config.relevanceThreshold
  const eOne = service.pToE(0.01)
  assert.ok(eOne > 1 && eOne < 1 / alpha, 'the integration fixture needs one continuing p-value below 1/alpha')

  const toolSchema = findEvaluationTool(ctx, assert)
  const toolName = toolSchema.name
  assertToolSchema(toolSchema, assert)
  const toolDefinition = ctx.tools.get(toolName)
  assert.ok(toolDefinition && typeof toolDefinition.execute === 'function', 'the model-visible evaluation tool must be executable')
  assert.ok(
    typeof toolDefinition.description === 'string' && /proposal/i.test(toolDefinition.description) && /(p-?value|e-?value)/i.test(toolDefinition.description),
    'the evaluation tool description must tell the model it evaluates proposals and p-values',
  )

  let agentId = null
  const result = await runTask({
    prompt: 'POPPER acceptance: evaluate a weak proposal, re-propose a strong one, then submit two p-values and a post-termination p-value.',
    responses: [
      {tool: toolName, arguments: proposalArguments(toolSchema, weakProposal('integration-weak'))},
      {tool: toolName, arguments: proposalArguments(toolSchema, strongProposal('integration-strong'))},
      {tool: toolName, arguments: testArguments(toolSchema, 0.01)},
      {tool: toolName, arguments: testArguments(toolSchema, 0.01)},
      {tool: toolName, arguments: testArguments(toolSchema, 0.01)},
      'POPPER acceptance complete.',
    ],
    before: async (agent) => {
      agentId = agent.id
      assert.ok(agentId, 'the integration Agent must have a real session id')
      const definitions = await ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) must return the Agent-visible tool definitions')
      const visible = definitions.find((definition) => definition && definition.name === toolName)
      assert.ok(visible, 'the evaluation tool must be visible to the real Agent, not merely registered globally')
      assert.ok(visible.parameters && visible.parameters.type === 'object', 'the Agent-visible evaluation tool must take a JSON object')
      assert.ok(
        Array.isArray(visible.parameters.required) && visible.parameters.required.includes('action'),
        'the Agent-visible evaluation tool must require the action field',
      )
      assert.ok(visible.parameters.properties && visible.parameters.properties.action, 'the Agent-visible evaluation tool must define the action field')
    },
    after: async (agent) => {
      const snapshot = service.snapshot(agent.id)
      assert.equal(snapshot.accepted.length, 1, 'exactly the strong proposal must be accepted')
      assert.equal(snapshot.rejectedProposals.length, 1, 'exactly the weak proposal must be rejected')
      assert.equal(snapshot.pValues.length, 2, 'only the two pre-termination p-values may be aggregated')
      close(assert, snapshot.eValue, eOne * eOne, 'integration aggregated e-value')
      assert.equal(snapshot.rejected, true, 'the integration sequence must reject the null hypothesis')
      assert.equal(snapshot.done, true, 'the integration sequence must terminate')
      assert.ok(snapshot.events > 0, 'the service must observe the real Agent session events')
    },
  })

  assert.ok(agentId, 'the integration Agent must have been created')
  assert.equal(result.requests.length, 6, 'the deterministic model must make one request per response')
  assert.ok(
    result.requests[0].tools.some((tool) => tool && tool.name === toolName),
    'the evaluation tool must be model-visible in the first real request',
  )

  const firstFeedback = modelToolDecisions(result.requests[1], assert)
  assert.equal(firstFeedback.length, 1, 'the second model request must carry the first gate decision')
  assert.equal(firstFeedback[0].accepted, false, 'the weak proposal decision must reach the next model request as rejected')
  assert.equal(firstFeedback[0].stage, 'relevance', 'the rejection must reach the next request as a relevance failure')
  assert.ok(firstFeedback[0].score < threshold, 'the model-visible rejection must carry the below-threshold score')
  assert.ok(
    Array.isArray(firstFeedback[0].reasons) && firstFeedback[0].reasons.some((reason) => /relevance|threshold/i.test(String(reason))),
    'the model-visible rejection must explain the relevance gate',
  )

  const strongFeedback = modelToolDecisions(result.requests[2], assert)
  assert.equal(strongFeedback.length, 2, 'the third model request must carry both prior gate decisions')
  const strongDecision = strongFeedback[1]
  assert.equal(strongDecision.accepted, true, 'the accepted strong proposal must reach the next request')

  const firstTest = modelToolDecisions(result.requests[3], assert)
  assert.equal(firstTest.length, 3, 'the fourth model request must carry the prior gate decisions and the first p-value decision')
  const firstTestDecision = firstTest[2]
  close(assert, firstTestDecision.eValue, eOne, 'model-visible first e-value')
  assert.equal(firstTestDecision.rejected, false, 'the first p-value must not terminate the sequence')
  assert.equal(firstTestDecision.done, false, 'the first p-value must continue the sequence')

  const terminated = modelToolDecisions(result.requests[4], assert)
  assert.equal(terminated.length, 4, 'the fifth model request must carry the prior decisions and the terminating p-value decision')
  const terminatedDecision = terminated[3]
  close(assert, terminatedDecision.eValue, eOne * eOne, 'model-visible aggregated e-value')
  assert.equal(terminatedDecision.rejected, true, 'the second p-value must reject the null hypothesis')
  assert.equal(terminatedDecision.done, true, 'the second p-value must terminate the sequence')

  const toolCalls = result.events.filter((event) => event.type === 'tool/call')
  const toolResults = result.events.filter((event) => event.type === 'tool/result')
  assert.equal(toolCalls.length, 5, 'the real Agent turn must perform five evaluation tool calls')
  assert.equal(toolResults.length, 5, 'every evaluation tool call must produce a real tool result')
  for (const [index, event] of toolResults.entries()) {
    const message = event.data && event.data.message
    assert.ok(message && message.isError !== true, 'evaluation tool result ' + (index + 1) + ' must not be a tool error')
  }

  const refusal = toolResultValue(toolResults[4] && toolResults[4].data && toolResults[4].data.message, 'post-termination tool result', assert)
  assert.equal(refusal.done, true, 'a post-termination p-value must be refused by the terminal state')
  assert.ok(
    /termin|done|complete|exhaust/i.test(JSON.stringify(refusal)),
    'the post-termination refusal must say the evaluation loop is already terminal',
  )

  const snapshot = service.snapshot(agentId)
  assert.equal(snapshot.pValues.length, 2, 'the refused post-termination p-value must not be aggregated')
  assert.equal(snapshot.eValue, eOne * eOne, 'the refused post-termination p-value must not change the e-value')
}