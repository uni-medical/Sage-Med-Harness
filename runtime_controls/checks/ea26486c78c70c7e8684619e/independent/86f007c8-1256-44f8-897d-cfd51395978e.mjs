// LOCKED: false
// Independent admission check for the EvoMDT coordinator-mediated orchestration Entry.
//
// The paper's control flow is: Diagnostic / Treatment / Safety / Monitoring roles emit
// structured conclusions (recommendation, confidence, evidence, risk), the Coordinator
// forms D_final = sum(w_i * D_i * C_i), computes conflict severity
// S = alpha*D_semantic + beta*R_risk + gamma*I_implementation, and resolves conflicts
// safety-first. Feedback changes weights, enabled roles and serial/parallel order, and
// the resolution must leave an auditable trace.
//
// runtimeCheck drives the service the installed Profile actually registered.
// integrationCheck drives one real Agent turn through the host runTask helper: the
// coordinator must be reachable from that turn (a real model-callable tool), its decision
// must travel back to the model, and feedback applied to the same service must change
// the next turn's decision. An inert service with no host entry point is not accepted.

const SERVICE = 'evomdtConsensusOrchestration'
const ROLE = 'orchestration'
const ROLES = ['diagnostic', 'treatment', 'safety', 'monitoring']
const EPS = 1e-9

function assertClose(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ' must be a number, got ' + typeof actual)
  const tolerance = EPS * Math.max(1, Math.abs(expected))
  assert.ok(Math.abs(actual - expected) <= tolerance, label + ': expected ' + expected + ', got ' + actual)
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** One contribution contract shared by runtime and integration cases. */
function contribution(role, overrides = {}) {
  return {
    role,
    recommendation: 'same plan text',
    confidence: 0.8,
    riskLevel: 0.2,
    feasibility: 0.9,
    evidence: [],
    ...overrides,
  }
}

// No conflict: all recommendations identical, risk equal, feasibility equal.
// Effective weights (default plan): diagnostic .25*.9=.225, treatment .30*.8=.240,
// safety .30*.7=.210; total .675; treatment leads with .240/.675.
const CONSENSUS_INPUT = [
  contribution('diagnostic', { confidence: 0.9 }),
  contribution('treatment', { confidence: 0.8 }),
  contribution('safety', { confidence: 0.7 }),
]

// Disagreement that exceeds the default .5 threshold:
// semantic pairs: d/t=0, d/s=1, d/m=0, t/s=1, t/m=0, s/m=1 -> .5
// risk: safety .9 vs others .1 -> .8
// implementation: mean .8, max deviation .3, doubled -> .6
// severity: .4*.5 + .35*.8 + .25*.6 = .63
// Weighted lead is treatment (.285/.7475), but safety risk .9 > treatment risk .1.
const CONFLICT_INPUT = [
  contribution('diagnostic', { recommendation: 'surgery', confidence: 0.95, riskLevel: 0.1 }),
  contribution('treatment', { recommendation: 'surgery', confidence: 0.95, riskLevel: 0.1 }),
  contribution('safety', { recommendation: 'tace', confidence: 0.5, riskLevel: 0.9, feasibility: 0.5 }),
  contribution('monitoring', { recommendation: 'surgery', confidence: 0.5, riskLevel: 0.1 }),
]

// Safety veto: explicit veto makes risk conflict 1, above the default .7 veto threshold.
const VETO_INPUT = [
  contribution('diagnostic', { confidence: 0.9, riskLevel: 0.1 }),
  contribution('treatment', { confidence: 0.9, riskLevel: 0.1 }),
  contribution('safety', {
    recommendation: 'defer resection, Child-Pugh B reserve',
    confidence: 0.6,
    riskLevel: 0.95,
    feasibility: 0.3,
    veto: true,
    evidence: ['Child-Pugh B'],
  }),
  contribution('monitoring', { confidence: 0.5, riskLevel: 0.1 }),
]

const VETO_FINAL = 'Safety-first decision: defer resection; Child-Pugh B reserve must be corrected before any surgical plan.'
const WEIGHTED_FINAL = 'Weighted consensus recorded; monitoring is the lead role after the safety role was disabled.'

function readToolValue(message) {
  if (message && typeof message === 'object' && message.value !== undefined) return message.value
  const text = textOf(message && message.content)
  if (!text) throw new TypeError('tool result has no value or text content')
  return JSON.parse(text)
}

function getService(ctx, assert, label) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', label + ': installed plugin must register ' + SERVICE)
  for (const method of ['getPlan', 'batches', 'evolve', 'decide', 'history']) {
    assert.equal(typeof service[method], 'function', label + ': ' + SERVICE + '.' + method + ' must exist')
  }
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.equal(role, ROLE, 'this Entry is bound to harness role orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck needs the installed Entry identity')

  const service = getService(ctx, assert, 'runtime')

  const plan = service.getPlan()
  assert.deepEqual(plan.enabledRoles, ROLES, 'default plan must enable all four role contracts')
  assert.equal(plan.mode, 'parallel', 'default plan must be parallel')
  for (const [name, expected] of Object.entries({ diagnostic: 0.25, treatment: 0.3, safety: 0.3, monitoring: 0.15 })) {
    assertClose(assert, plan.weights[name], expected, 'default weight ' + name)
  }

  const parallelBatches = service.batches()
  assert.equal(parallelBatches.length, 1, 'parallel plan must produce one execution batch')
  assert.deepEqual(parallelBatches[0], ROLES, 'parallel batch must contain every enabled role')

  const consensus = service.decide(CONSENSUS_INPUT)
  assert.equal(consensus.resolution, 'weighted-consensus', 'zero severity must stay weighted consensus')
  assert.equal(consensus.decision.role, 'treatment', 'weight x confidence must make treatment the lead')
  assertClose(assert, consensus.consensus.leadShare, 0.24 / 0.675, 'consensus lead share')
  assertClose(assert, consensus.conflict.severity, 0, 'identical conclusions must have zero conflict')
  assert.equal(consensus.trace[0].step, 'no-conflict', 'trace must explain the no-conflict branch')

  const hierarchical = service.decide(CONFLICT_INPUT)
  assertClose(assert, hierarchical.conflict.semantic, 0.5, 'semantic conflict component')
  assertClose(assert, hierarchical.conflict.risk, 0.8, 'risk conflict component')
  assertClose(assert, hierarchical.conflict.implementation, 0.6, 'implementation conflict component')
  assertClose(assert, hierarchical.conflict.severity, 0.63, 'combined conflict severity')
  assert.equal(hierarchical.resolution, 'hierarchical-conflict', 'severity .63 must exceed the .5 threshold')
  assert.equal(hierarchical.decision.role, 'safety', 'higher safety risk must override the weighted lead')
  assert.ok(hierarchical.trace.some((step) => step.step === 'conflict-detected'), 'trace must record conflict detection')
  assert.ok(hierarchical.trace.some((step) => step.step === 'safety-priority'), 'trace must record safety priority')

  const veto = service.decide(VETO_INPUT)
  assert.equal(veto.resolution, 'safety-veto', 'explicit safety veto must win before severity arbitration')
  assert.equal(veto.decision.role, 'safety', 'veto must select the safety recommendation')
  assertClose(assert, veto.conflict.risk, 1, 'veto must force the risk component to 1')
  assert.ok(veto.trace.some((step) => step.step === 'safety-veto'), 'trace must record the veto step')
  assert.deepEqual(veto.decision.evidence, ['Child-Pugh B'], 'chosen decision must carry its evidence')

  // Feedback must change the effective weights and therefore the decision.
  const weightedPlan = service.evolve({ weightDeltas: { diagnostic: 0.5 } })
  assert.deepEqual(weightedPlan.enabledRoles, ROLES, 'weight-only feedback must keep every role enabled')
  assert.equal(weightedPlan.mode, 'parallel')
  for (const [name, expected] of Object.entries({ diagnostic: 0.5, treatment: 0.2, safety: 0.2, monitoring: 0.1 })) {
    assertClose(assert, weightedPlan.weights[name], expected, 'weight delta ' + name)
  }
  const shifted = service.decide(CONSENSUS_INPUT)
  assert.equal(shifted.decision.role, 'diagnostic', 'raised diagnostic weight must change the lead')
  assertClose(assert, shifted.consensus.leadShare, 0.45 / 0.75, 'shifted consensus lead share')

  const serialPlan = service.evolve({ disableRoles: ['monitoring'], mode: 'serial' })
  assert.deepEqual(serialPlan.enabledRoles, ['diagnostic', 'treatment', 'safety'], 'disable feedback must remove monitoring')
  assert.equal(serialPlan.mode, 'serial', 'mode feedback must switch to serial execution')
  assert.deepEqual(service.batches(), [['diagnostic'], ['treatment'], ['safety']], 'serial plan must yield one role per batch')

  const filtered = service.decide(VETO_INPUT)
  assert.ok(
    !filtered.consensus.rows.some((row) => row.role === 'monitoring'),
    'disabled roles must not contribute to consensus',
  )
  let disabledRejected = false
  try {
    service.decide([contribution('monitoring')])
  } catch (error) {
    disabledRejected = true
    assert.match(String(error.message), /no contributions/i, 'disabled-only input must fail explicitly')
  }
  assert.ok(disabledRejected, 'decide must reject a batch containing only disabled roles')

  let unknownRejected = false
  try {
    service.evolve({ disableRoles: ['bogus'] })
  } catch (error) {
    unknownRejected = true
    assert.match(String(error.message), /unknown role/i, 'unknown role feedback must fail explicitly')
  }
  assert.ok(unknownRejected, 'evolve must reject an unknown role')

  const history = service.history()
  const decisions = history.filter((row) => row.decision)
  assert.ok(decisions.length >= 4, 'audit history must record every decision')
  assert.ok(history.some((row) => row.plan && row.plan.mode === 'serial'), 'audit history must record plan evolution')
  assert.equal(decisions[decisions.length - 1].decision, 'safety', 'latest decision must be auditable')
  assert.ok(decisions.some((row) => row.decision === 'diagnostic'), 'weight-shifted diagnostic decision must be recorded')

  // The declared plan weights are the effective per-role relevance weights. After a role
  // is disabled its weight cannot keep diluting the enabled roles: the self-contract and
  // the feedback semantics require the enabled weights to sum to 1 (see example: equal
  // weights with one of four roles disabled renormalize to 1/3 each).
  assertClose(
    assert,
    ['diagnostic', 'treatment', 'safety'].reduce((sum, name) => sum + serialPlan.weights[name], 0),
    1,
    'enabled plan weights must sum to 1 after disabling monitoring',
  )
  assertClose(assert, serialPlan.weights.diagnostic, 0.5 / 0.9, 'renormalized diagnostic weight')
  assertClose(assert, serialPlan.weights.treatment, 0.2 / 0.9, 'renormalized treatment weight')
  assertClose(assert, serialPlan.weights.safety, 0.2 / 0.9, 'renormalized safety weight')
}

/** Find the real model-callable entry point the installed plugin exposes for the Coordinator. */
function findCoordinatorTool(ctx, assert, label) {
  const definitions = ctx.tools.definitions()
  assert.ok(Array.isArray(definitions) && definitions.length > 0, label + ': real tool registry must expose definitions')
  const pattern = /evomdt|consensus|coordinat|orchestrat|mdt/i
  const byName = definitions.filter((definition) => pattern.test(String(definition.name || '')))
  const byDescription = definitions.filter((definition) => pattern.test(String(definition.description || '')))
  const matches = byName.length > 0 ? byName : byDescription
  assert.ok(
    matches.length > 0,
    label +
      ': the Entry only provides a service; no model-callable coordinator tool exists, so the orchestration algorithm never executes in an Agent turn',
  )
  const schemas = ctx.tools.schemas()
  const candidates = matches
    .map((definition) => ({ definition, schema: schemas.find((candidate) => candidate.name === definition.name) }))
    .filter((candidate) => candidate.schema)
  assert.ok(candidates.length > 0, label + ': coordinator tool ' + matches[0].name + ' must be model-visible')
  const acceptsContributions = (schema) => {
    const properties = (schema.parameters || schema.inputSchema || {}).properties || {}
    return Boolean(properties.contributions || (properties.input && properties.input.properties && properties.input.properties.contributions))
  }
  const selected =
    candidates.find((candidate) => acceptsContributions(candidate.schema)) ||
    candidates.find((candidate) => /evomdt/i.test(candidate.definition.name)) ||
    candidates[0]
  return { name: selected.definition.name, schema: selected.schema }
}

/** Require the coordinator tool to accept structured role contributions. */
function coordinatorArguments(schema, assert) {
  const parameters = schema.parameters || schema.inputSchema || {}
  const properties = parameters.properties || {}
  if (properties.contributions) {
    assert.equal(properties.contributions.type, 'array', 'coordinator tool contributions must be an array')
    return { contributions: VETO_INPUT }
  }
  if (properties.input && properties.input.properties && properties.input.properties.contributions) {
    return { input: { contributions: VETO_INPUT } }
  }
  assert.fail(
    'coordinator tool ' +
      schema.name +
      ' must accept structured role contributions as {contributions:[...]} or {input:{contributions:[...]}}; schema was ' +
      JSON.stringify(parameters),
  )
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(role, ROLE, 'this Entry is bound to harness role orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck needs the installed Entry identity')

  const service = getService(ctx, assert, 'integration')
  const tool = findCoordinatorTool(ctx, assert, 'integration')
  const args = coordinatorArguments(tool.schema, assert)
  const marker = 'EVOMDT-INDEPENDENT-2026-11-23'
  const prompt =
    marker +
    ': run the multidisciplinary coordinator over the supplied Diagnostic/Treatment/Safety/Monitoring conclusions, apply the safety-first rule, and state the final role and recommendation.'

  const assertToolResult = (events, expectedRole, expectedResolution, expectedText) => {
    const calls = events.filter((event) => event.type === 'tool/call')
    assert.equal(calls.length, 1, 'the real Agent turn must dispatch exactly one coordinator tool call')
    const call = calls[0]
    assert.equal(call.data.name, tool.name, 'dispatched tool must be ' + tool.name)
    assert.deepEqual(JSON.parse(call.data.arguments), args, 'the turn must send the declared structured contributions')
    const settled = events.find(
      (event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId,
    )
    assert.ok(settled, 'coordinator tool call must produce a real tool/result event')
    assert.notEqual(settled.data.message.isError, true, 'coordinator tool must succeed in the real turn')
    const value = [readToolValue(settled.data.message), settled.data.message && settled.data.message.value]
      .filter((candidate) => candidate && typeof candidate === 'object')
      .flatMap((candidate) => [candidate, candidate.result, candidate.output])
      .find((candidate) => candidate && candidate.decision)
    assert.ok(value, 'coordinator result must expose a decision object (top-level, result, or output)')
    assert.equal(value.decision.role, expectedRole, 'coordinator decision role')
    assert.equal(value.resolution, expectedResolution, 'coordinator resolution mode')
    assert.ok(Array.isArray(value.trace) && value.trace.length > 0, 'coordinator result must include an audit trace')
    return { call, value, settled }
  }

  let firstRequests
  await runTask({
    prompt,
    responses: [{ tool: tool.name, arguments: args }, VETO_FINAL],
    before: (agent) => {
      const live = agent.ctx.reflect.get(SERVICE)
      assert.ok(live && typeof live.decide === 'function', 'before: the Agent context must expose the registered coordinator service')
      assert.deepEqual(live.getPlan().enabledRoles, ROLES, 'before: first turn must start from the default plan')
    },
    after: (agent, { requests, events }) => {
      firstRequests = requests
      assert.equal(requests.length, 2, 'veto task must make exactly two model requests')
      const first = requests[0]
      assert.ok(Array.isArray(first.tools) && first.tools.some((candidate) => candidate.name === tool.name), 'coordinator tool must be model-visible')
      const promptText = first.messages.filter((message) => message.role === 'user').map((message) => textOf(message.content)).join('\n')
      assert.ok(promptText.includes(marker), 'the real model request must carry the submitted task')

      const { call, value } = assertToolResult(events, 'safety', 'safety-veto', VETO_FINAL)
      assertClose(assert, value.conflict.risk, 1, 'veto tool result risk component')
      assert.ok(value.trace.some((step) => step.step === 'safety-veto'), 'veto tool result must trace the veto')

      const second = requests[1]
      const toolMessages = second.messages.filter((message) => message.role === 'tool')
      assert.equal(toolMessages.length, 1, 'second model request must carry exactly one tool result')
      assert.equal(toolMessages[0].toolCallId, call.data.callId, 'tool result must answer the coordinator call')
      const traveled = textOf(toolMessages[0].content)
      assert.match(traveled, /safety/, 'the safety veto must travel back to the model')
      assert.match(traveled, /defer resection/i, 'the chosen safety recommendation must travel back to the model')

      const last = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(last, 'the turn must record a final assistant message')
      assert.equal(textOf(last.data.message.content), VETO_FINAL, 'final answer must be the deterministic response')

      const live = agent.ctx.reflect.get(SERVICE)
      const decisions = live.history().filter((row) => row.decision)
      assert.equal(decisions[decisions.length - 1].decision, 'safety', 'the real turn must exercise the registered service')
    },
  })

  await runTask({
    prompt,
    responses: [{ tool: tool.name, arguments: args }, WEIGHTED_FINAL],
    before: (agent) => {
      const live = agent.ctx.reflect.get(SERVICE)
      const plan = live.evolve({ disableRoles: ['safety'], weightDeltas: { monitoring: 0.5 }, mode: 'serial' })
      assert.deepEqual(plan.enabledRoles, ['diagnostic', 'treatment', 'monitoring'], 'feedback must disable the safety role')
      assert.equal(plan.mode, 'serial', 'feedback must switch execution order')
      assert.deepEqual(live.batches(), [['diagnostic'], ['treatment'], ['monitoring']], 'serial plan must expose one role per batch')
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 2, 'evolved task must make exactly two model requests')
      const first = requests[0]
      assert.ok(Array.isArray(first.tools) && first.tools.some((candidate) => candidate.name === tool.name), 'coordinator tool must stay model-visible')
      const promptText = first.messages.filter((message) => message.role === 'user').map((message) => textOf(message.content)).join('\n')
      assert.ok(promptText.includes(marker), 'the real model request must carry the submitted task')

      const { call, value } = assertToolResult(events, 'monitoring', 'weighted-consensus', WEIGHTED_FINAL)
      assert.ok(!JSON.stringify(value.decision).includes('Child-Pugh'), 'disabled safety contribution must not be selected')

      const second = requests[1]
      const toolMessages = second.messages.filter((message) => message.role === 'tool')
      assert.equal(toolMessages.length, 1, 'second model request must carry exactly one tool result')
      assert.equal(toolMessages[0].toolCallId, call.data.callId, 'tool result must answer the coordinator call')
      assert.match(textOf(toolMessages[0].content), /monitoring/i, 'the evolved decision must travel back to the model')

      const last = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(last, 'the turn must record a final assistant message')
      assert.equal(textOf(last.data.message.content), WEIGHTED_FINAL, 'final answer must be the deterministic response')

      const live = agent.ctx.reflect.get(SERVICE)
      const decisions = live.history().filter((row) => row.decision)
      assert.equal(decisions[decisions.length - 1].decision, 'monitoring', 'feedback must change the decision produced in the real turn')
    },
  })

  assert.equal(firstRequests.length, 2, 'the first real turn must complete exactly two requests')
}