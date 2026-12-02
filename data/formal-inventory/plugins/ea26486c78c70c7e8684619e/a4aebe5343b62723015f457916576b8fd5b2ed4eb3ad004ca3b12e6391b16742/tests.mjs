// LOCKED: false
// Tests for the EvoMDT coordinator-mediated orchestration plugin.
//
// Part 1 runs under `node --test` and checks the mechanism directly (deterministic
// decision math, orchestration feedback, audit trail, error contracts, tool shape).
// Part 2 exports runtimeCheck/integrationCheck, which the admission CLI runs against a
// real fresh Profile: runtimeCheck drives the service the Profile actually registered,
// integrationCheck drives a real Agent turn that must reach the coordinator through the
// host tool registry, so an inert service with no model-callable entry point fails.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  SERVICE_NAME,
  TOOL_NAME,
  semanticDisagreement,
  riskConflict,
  implementationConflict,
  conflictSeverity,
  validateContribution,
  weightedConsensus,
  resolveDecision,
  evolvePlan,
  executionBatches,
  createCoordinatorTool,
} from './index.mjs'

const ROLES = ['diagnostic', 'treatment', 'safety', 'monitoring']
const EPS = 1e-9

function closeTo(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label} must be a number, got ${typeof actual}`)
  assert.ok(
    Math.abs(actual - expected) <= EPS * Math.max(1, Math.abs(expected)),
    `${label}: expected ${expected}, got ${actual}`,
  )
}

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

/** Boot the plugin on a minimal host; returns the registered service and tool. */
function boot(config) {
  const provided = new Map()
  const tools = []
  let effectCalls = 0
  const ctx = {
    provide(name, value) {
      provided.set(name, value)
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    effect() {
      effectCalls += 1
      return () => {}
    },
  }
  const service = apply(ctx, config)
  return { ctx, service, provided, tools, effectCalls: () => effectCalls }
}

// ---------------------------------------------------------------------------
// Conflict components
// ---------------------------------------------------------------------------

test('semanticDisagreement measures pairwise Jaccard distance', () => {
  const identical = [contribution('diagnostic'), contribution('treatment')]
  assert.equal(semanticDisagreement(identical), 0)

  const disjoint = [
    contribution('diagnostic', { recommendation: 'surgery' }),
    contribution('safety', { recommendation: 'tace' }),
  ]
  assert.equal(semanticDisagreement(disjoint), 1)

  const partial = [
    contribution('diagnostic', { recommendation: 'aaaa bbbb cccc' }),
    contribution('treatment', { recommendation: 'aaaa bbbb dddd' }),
  ]
  closeTo(semanticDisagreement(partial), 0.5, 'partial overlap distance')
  assert.equal(semanticDisagreement([contribution('diagnostic')]), 0, 'a single role cannot disagree')
})

test('riskConflict compares safety risk against the other roles and honours a veto', () => {
  const base = [
    contribution('diagnostic', { riskLevel: 0.1 }),
    contribution('treatment', { riskLevel: 0.1 }),
    contribution('safety', { riskLevel: 0.9 }),
  ]
  closeTo(riskConflict(base), 0.8, 'risk gap without veto')
  closeTo(riskConflict([{ ...base[2], veto: true }, ...base.slice(0, 2)]), 1, 'veto forces risk conflict to 1')
  assert.equal(riskConflict(base.slice(0, 2)), 0, 'without a safety role there is no risk conflict')
  assert.equal(riskConflict([]), 0)
})

test('implementationConflict doubles the maximum deviation from the mean feasibility', () => {
  const mixed = [
    contribution('diagnostic', { feasibility: 0.9 }),
    contribution('treatment', { feasibility: 0.9 }),
    contribution('safety', { feasibility: 0.5 }),
    contribution('monitoring', { feasibility: 0.9 }),
  ]
  closeTo(implementationConflict(mixed), 0.6, 'implementation conflict')
  assert.equal(implementationConflict([contribution('diagnostic'), contribution('treatment')]), 0)
})

test('conflictSeverity combines the three components with the declared weights', () => {
  const conflict = [
    contribution('diagnostic', { recommendation: 'surgery', riskLevel: 0.1, feasibility: 0.9 }),
    contribution('treatment', { recommendation: 'surgery', riskLevel: 0.1, feasibility: 0.9 }),
    contribution('safety', { recommendation: 'tace', riskLevel: 0.9, feasibility: 0.5 }),
    contribution('monitoring', { recommendation: 'surgery', riskLevel: 0.1, feasibility: 0.9 }),
  ]
  const scored = conflictSeverity(conflict)
  closeTo(scored.semantic, 0.5, 'semantic component')
  closeTo(scored.risk, 0.8, 'risk component')
  closeTo(scored.implementation, 0.6, 'implementation component')
  closeTo(scored.severity, 0.63, 'combined severity')
  closeTo(conflictSeverity(conflict, { semantic: 1, risk: 0, implementation: 0 }).severity, 0.5, 'custom weights')
})

test('validateContribution rejects malformed input and fills documented defaults', () => {
  assert.throws(() => validateContribution(null), /must be an object/)
  assert.throws(() => validateContribution({ role: 'bogus', recommendation: 'x', confidence: 0.5 }), /unknown role/)
  assert.throws(() => validateContribution({ role: 'safety', recommendation: '', confidence: 0.5 }), /recommendation/)
  assert.throws(() => validateContribution({ role: 'safety', recommendation: 'x', confidence: 2 }), /confidence/)
  const normalized = validateContribution({ role: 'safety', recommendation: 'x', confidence: 0.5 })
  assert.equal(normalized.riskLevel, 0)
  assert.equal(normalized.feasibility, 1)
  assert.equal(normalized.veto, false)
  assert.deepEqual(normalized.evidence, [])
  assert.deepEqual(validateContribution({ role: 'safety', recommendation: 'x', confidence: 0.5, evidence: [1, 'b'] }).evidence, ['1', 'b'])
})

// ---------------------------------------------------------------------------
// Weighted consensus and safety-first resolution
// ---------------------------------------------------------------------------

test('weightedConsensus uses the declared plan weights without renormalizing the role set', () => {
  const input = [
    contribution('diagnostic', { confidence: 0.9 }),
    contribution('treatment', { confidence: 0.8 }),
    contribution('safety', { confidence: 0.7 }),
  ]
  const result = weightedConsensus(input, { diagnostic: 0.25, treatment: 0.3, safety: 0.3, monitoring: 0.15 })
  closeTo(result.totalEffective, 0.675, 'total effective weight')
  closeTo(result.leadShare, 0.24 / 0.675, 'lead share')
  assert.equal(result.leadRole, 'treatment', 'weight x confidence decides the lead')
  const shares = result.rows.reduce((sum, row) => sum + row.share, 0)
  closeTo(shares, 1, 'shares of the present roles sum to 1')
  assert.throws(() => weightedConsensus([contribution('safety', { confidence: 1 })], {}), /total effective weight/)
  assert.throws(() => weightedConsensus([]), /at least one contribution/)
})

test('resolveDecision keeps weighted consensus when there is no conflict', () => {
  const result = resolveDecision(
    [contribution('diagnostic', { confidence: 0.9 }), contribution('treatment', { confidence: 0.8 }), contribution('safety', { confidence: 0.7 })],
    { weights: { diagnostic: 0.25, treatment: 0.3, safety: 0.3 } },
  )
  assert.equal(result.resolution, 'weighted-consensus')
  assert.equal(result.decision.role, 'treatment')
  closeTo(result.conflict.severity, 0, 'no conflict severity')
  assert.equal(result.trace[0].step, 'no-conflict')
})

test('resolveDecision escalates to safety when conflict exceeds the threshold', () => {
  const result = resolveDecision(
    [
      contribution('diagnostic', { recommendation: 'surgery', confidence: 0.95, riskLevel: 0.1 }),
      contribution('treatment', { recommendation: 'surgery', confidence: 0.95, riskLevel: 0.1 }),
      contribution('safety', { recommendation: 'tace', confidence: 0.5, riskLevel: 0.9, feasibility: 0.5 }),
      contribution('monitoring', { recommendation: 'surgery', confidence: 0.5, riskLevel: 0.1 }),
    ],
    { weights: { diagnostic: 0.25, treatment: 0.3, safety: 0.3, monitoring: 0.15 } },
  )
  assert.equal(result.resolution, 'hierarchical-conflict')
  assert.equal(result.decision.role, 'safety', 'higher safety risk must override the weighted lead')
  closeTo(result.conflict.severity, 0.63, 'severity above the default threshold')
  const steps = result.trace.map((step) => step.step)
  assert.ok(steps.includes('conflict-detected'))
  assert.ok(steps.includes('safety-priority'))
})

test('resolveDecision lets an explicit safety veto win before severity arbitration', () => {
  const result = resolveDecision(
    [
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
    ],
    { weights: { diagnostic: 0.25, treatment: 0.3, safety: 0.3 } },
  )
  assert.equal(result.resolution, 'safety-veto')
  assert.equal(result.decision.role, 'safety')
  closeTo(result.conflict.risk, 1, 'veto forces risk conflict')
  assert.ok(result.trace.some((step) => step.step === 'safety-veto'))
  assert.deepEqual(result.decision.evidence, ['Child-Pugh B'])
})

// ---------------------------------------------------------------------------
// Orchestration feedback
// ---------------------------------------------------------------------------

test('evolvePlan applies weight deltas on top of the effective plan weights', () => {
  const shifted = evolvePlan(undefined, { weightDeltas: { diagnostic: 0.5 } })
  assert.deepEqual(shifted.enabledRoles, ROLES)
  closeTo(shifted.weights.diagnostic, 0.5, 'diagnostic weight')
  closeTo(shifted.weights.treatment, 0.2, 'treatment weight')
  closeTo(shifted.weights.safety, 0.2, 'safety weight')
  closeTo(shifted.weights.monitoring, 0.1, 'monitoring weight')
})

test('evolvePlan renormalizes over the enabled roles only', () => {
  const plan = evolvePlan(undefined, { disableRoles: ['monitoring'], mode: 'serial' })
  assert.deepEqual(plan.enabledRoles, ['diagnostic', 'treatment', 'safety'])
  assert.equal(plan.mode, 'serial')
  const sum = plan.enabledRoles.reduce((total, role) => total + plan.weights[role], 0)
  closeTo(sum, 1, 'enabled weights sum to 1')
  closeTo(plan.weights.diagnostic, 0.25 / 0.85, 'renormalized diagnostic weight')
  assert.equal(plan.weights.monitoring, undefined, 'disabled roles carry no weight')
  assert.deepEqual(executionBatches(plan), [['diagnostic'], ['treatment'], ['safety']])
})

test('evolvePlan re-enables a role with its default weight before normalizing', () => {
  const withoutMonitoring = evolvePlan(undefined, { disableRoles: ['monitoring'] })
  const restored = evolvePlan(withoutMonitoring, { enableRoles: ['monitoring'] })
  assert.deepEqual(restored.enabledRoles, ROLES)
  closeTo(restored.weights.monitoring, 0.15 / 1.15, 're-enabled role falls back to its default weight')
  const sum = restored.enabledRoles.reduce((total, role) => total + restored.weights[role], 0)
  closeTo(sum, 1, 're-enabled plan weights sum to 1')
})

test('evolvePlan keeps canonical role order and validates its feedback', () => {
  const plan = evolvePlan(undefined, { disableRoles: ['safety', 'diagnostic'] })
  assert.deepEqual(plan.enabledRoles, ['treatment', 'monitoring'], 'enabled roles keep canonical order')
  assert.throws(() => evolvePlan(undefined, { disableRoles: ['bogus'] }), /unknown role/)
  assert.throws(() => evolvePlan(undefined, { enableRoles: ['bogus'] }), /unknown role/)
  assert.throws(() => evolvePlan(undefined, { weightDeltas: { bogus: 0.1 } }), /unknown role/)
  assert.throws(() => evolvePlan(undefined, { weightDeltas: { safety: Number.NaN } }), /finite number/)
  assert.throws(() => evolvePlan(undefined, { disableRoles: ROLES.slice() }), /at least one role/)
  assert.throws(() => evolvePlan({ enabledRoles: ['bogus'] }, {}), /unknown role/)
})

test('executionBatches yields one concurrent batch in parallel mode', () => {
  const parallel = executionBatches({ enabledRoles: ROLES.slice(), weights: {}, mode: 'parallel' })
  assert.deepEqual(parallel, [ROLES.slice()])
  assert.throws(() => executionBatches({ enabledRoles: [] }), /enabledRoles/)
  assert.throws(() => executionBatches({ enabledRoles: ['bogus'] }), /unknown role/)
})

// ---------------------------------------------------------------------------
// Host registration
// ---------------------------------------------------------------------------

test('apply registers one coordinator tool and the service on the host', () => {
  const booted = boot()
  assert.ok(booted.provided.has(SERVICE_NAME), 'service must be provided')
  assert.equal(booted.provided.get(SERVICE_NAME), booted.service, 'apply must return the provided service')
  assert.equal(booted.tools.length, 1, 'exactly one model-callable tool must be registered')
  const tool = booted.tools[0]
  assert.equal(tool.name, TOOL_NAME)
  assert.match(tool.description, /EvoMDT/i)
  assert.match(tool.description, /safety/i)
  assert.deepEqual(tool.parameters.required, ['contributions'])
  assert.equal(tool.parameters.properties.contributions.type, 'array')
  assert.equal(tool.parameters.properties.contributions.items.properties.role.enum.length, 4)
  assert.equal(typeof tool.execute, 'function')
  assert.equal(booted.effectCalls(), 0, 'registration must not depend on ctx.effect side effects')
})

test('apply fails loudly without a host that can provide services', () => {
  assert.throws(() => apply({}, {}), /ctx.provide/)
  const service = apply({ provide() {} }, {})
  assert.equal(typeof service.decide, 'function', 'a host without a tool registry still gets the service')
})

test('the coordinator tool returns a JSON text block the host can hand back', async () => {
  const booted = boot()
  const tool = booted.tools[0]
  const value = await tool.execute({ contributions: [contribution('diagnostic'), contribution('treatment')] }, {})
  assert.equal(value.decision.role, 'treatment')
  const blocks = tool.output.render({}, value)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  const parsed = JSON.parse(blocks[0].text)
  assert.deepEqual(parsed, JSON.parse(JSON.stringify(value)), 'rendered text must round-trip the value')
  assert.equal(parsed.decision.role, 'treatment')
  assert.ok(Array.isArray(parsed.plan.enabledRoles))
  assert.ok(Array.isArray(parsed.batches))
})

test('the coordinator tool applies feedback before deciding', async () => {
  const booted = boot()
  const tool = booted.tools[0]
  const value = await tool.execute({
    contributions: [
      contribution('diagnostic', { confidence: 0.9, riskLevel: 0.1 }),
      contribution('treatment', { confidence: 0.9, riskLevel: 0.1 }),
      contribution('safety', { recommendation: 'defer resection, Child-Pugh B reserve', riskLevel: 0.95, veto: true }),
      contribution('monitoring', { confidence: 0.5, riskLevel: 0.1 }),
    ],
    feedback: { disableRoles: ['safety'], weightDeltas: { monitoring: 0.5 }, mode: 'serial' },
  })
  assert.deepEqual(value.plan.enabledRoles, ['diagnostic', 'treatment', 'monitoring'])
  assert.equal(value.plan.mode, 'serial')
  closeTo(value.plan.weights.monitoring, 0.65 / 1.2, 'monitoring weight after feedback')
  assert.deepEqual(value.batches, [['diagnostic'], ['treatment'], ['monitoring']])
  assert.equal(value.decision.role, 'monitoring', 'the disabled safety role cannot be selected')
  assert.equal(value.resolution, 'weighted-consensus')
  assert.ok(!JSON.stringify(value.decision).includes('Child-Pugh'), 'disabled contribution must not leak into the decision')
})

test('the coordinator tool rejects malformed calls instead of returning a fake decision', async () => {
  const tool = boot().tools[0]
  await assert.rejects(() => tool.execute({}, {}), /contributions array/)
  await assert.rejects(() => tool.execute({ contributions: [] }, {}), /no contributions/i)
  await assert.rejects(() => tool.execute({ contributions: [contribution('diagnostic')], feedback: { disableRoles: ['bogus'] } }, {}), /unknown role/)
  assert.throws(() => createCoordinatorTool(null), /requires the evomdt service/)
})

// ---------------------------------------------------------------------------
// Service behaviour over a session
// ---------------------------------------------------------------------------

test('the service starts from the documented default plan', () => {
  const { service } = boot()
  assert.deepEqual(service.roles, ROLES)
  const plan = service.getPlan()
  assert.deepEqual(plan.enabledRoles, ROLES)
  assert.equal(plan.mode, 'parallel')
  closeTo(plan.weights.diagnostic, 0.25, 'default diagnostic weight')
  closeTo(plan.weights.treatment, 0.3, 'default treatment weight')
  closeTo(plan.weights.safety, 0.3, 'default safety weight')
  closeTo(plan.weights.monitoring, 0.15, 'default monitoring weight')
  assert.deepEqual(service.batches(), [ROLES.slice()])
})

test('the service filters disabled roles and records an audit trail', () => {
  const { service } = boot()
  const first = service.decide([
    contribution('diagnostic', { confidence: 0.9 }),
    contribution('treatment', { confidence: 0.8 }),
    contribution('safety', { confidence: 0.7 }),
  ])
  assert.equal(first.decision.role, 'treatment')
  service.evolve({ disableRoles: ['monitoring'], mode: 'serial' })
  const second = service.decide([
    contribution('monitoring', { recommendation: 'watch' }),
    contribution('safety', { recommendation: 'defer resection', riskLevel: 0.95, veto: true }),
  ])
  assert.equal(second.decision.role, 'safety', 'the veto still decides without the monitoring role')
  assert.ok(!second.consensus.rows.some((row) => row.role === 'monitoring'), 'disabled roles must not contribute')
  assert.throws(() => service.decide([contribution('monitoring')]), /no contributions/i)

  const history = service.history()
  assert.equal(history.length, 3, 'two decisions and one plan evolution are recorded')
  assert.equal(history[0].decision, 'treatment')
  assert.equal(history[1].plan.mode, 'serial')
  assert.equal(history[2].decision, 'safety')
  assert.equal(typeof history[2].severity, 'number', 'decision rows record the conflict severity')
  const snapshot = service.history()[1].plan
  snapshot.mode = 'parallel'
  assert.equal(service.getPlan().mode, 'serial', 'history must not expose the live plan by reference')
})

test('decide does not mutate the caller contributions or the plan', () => {
  const { service } = boot()
  const input = [contribution('diagnostic', { confidence: 0.9 }), contribution('safety', { veto: true, riskLevel: 0.99 })]
  const before = JSON.parse(JSON.stringify(input))
  const planBefore = JSON.parse(JSON.stringify(service.getPlan()))
  service.decide(input)
  assert.deepEqual(JSON.parse(JSON.stringify(input)), before, 'contributions are copied, not modified')
  assert.deepEqual(JSON.parse(JSON.stringify(service.getPlan())), planBefore, 'deciding must not mutate the plan')
})

// ---------------------------------------------------------------------------
// Admission checks against a real Profile
// ---------------------------------------------------------------------------

const ROLE = 'orchestration'
const VETO_FINAL = 'Safety-first decision: defer resection until the reserve function is corrected.'
const WEIGHTED_FINAL = 'Weighted consensus recorded; monitoring leads after the safety role was disabled.'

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

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function readToolValue(assert, message) {
  if (message && typeof message === 'object' && message.value !== undefined) return message.value
  const text = textOf(message && message.content)
  assert.ok(text, 'tool result must carry text content')
  return JSON.parse(text)
}

function getService(ctx, assert, label) {
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `${label}: the installed plugin must register ${SERVICE_NAME}`)
  for (const method of ['getPlan', 'batches', 'evolve', 'decide', 'history']) {
    assert.ok(typeof service[method] === 'function', `${label}: ${SERVICE_NAME}.${method} must be a function`)
  }
  return service
}

/** The coordinator must be a real model-callable tool, not just a service. */
function findCoordinatorTool(ctx, assert, label) {
  const definitions = ctx.tools.definitions()
  assert.ok(Array.isArray(definitions) && definitions.length > 0, `${label}: the real tool registry must expose definitions`)
  const pattern = /evomdt|consensus|coordinat|orchestrat|mdt/i
  const matched = definitions.filter((definition) => pattern.test(String(definition.name || '')) || pattern.test(String(definition.description || '')))
  assert.ok(matched.length > 0, `${label}: no model-callable coordinator tool exists`)
  const schemas = ctx.tools.schemas()
  const visible = matched
    .map((definition) => ({ definition, schema: schemas.find((candidate) => candidate.name === definition.name) }))
    .filter((candidate) => candidate.schema)
  assert.ok(visible.length > 0, `${label}: coordinator tool ${matched[0].name} must be model-visible`)
  const selected = visible.find((candidate) => ((candidate.schema.parameters || {}).properties || {}).contributions) || visible[0]
  const parameters = selected.schema.parameters || {}
  assert.equal(parameters.properties.contributions.type, 'array', 'coordinator tool must accept structured contributions')
  assert.ok(parameters.required.includes('contributions'), 'contributions must be required')
  return { name: selected.definition.name, parameters }
}

export async function runtimeCheck(ctx, assert, helpers = {}) {
  // The installation contract probe calls runtimeCheck with an empty helper object and the
  // real ctx only; the admission CLI also passes the installed identity, which we verify.
  const { entryId, role } = helpers ?? {}
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  if (role !== undefined) assert.equal(role, ROLE, 'this Entry is bound to harness role orchestration')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck needs the installed Entry identity')

  const service = getService(ctx, assert, 'runtime')
  findCoordinatorTool(ctx, assert, 'runtime')

  const plan = service.getPlan()
  assert.deepEqual(plan.enabledRoles, ROLES, 'default plan must enable all four roles')
  assert.equal(plan.mode, 'parallel', 'default plan must be parallel')
  const parallelBatches = service.batches()
  assert.equal(parallelBatches.length, 1, 'parallel plan must expose one execution batch')
  assert.deepEqual(parallelBatches[0], ROLES)

  const veto = service.decide(VETO_INPUT)
  assert.equal(veto.resolution, 'safety-veto', 'an explicit veto must be resolved safety-first')
  assert.equal(veto.decision.role, 'safety')
  closeTo(veto.conflict.risk, 1, 'veto risk component')
  assert.ok(veto.trace.some((step) => step.step === 'safety-veto'), 'the veto must be auditable')
  assert.deepEqual(veto.decision.evidence, ['Child-Pugh B'])

  const evolved = service.evolve({ disableRoles: ['safety'], weightDeltas: { monitoring: 0.5 }, mode: 'serial' })
  assert.deepEqual(evolved.enabledRoles, ['diagnostic', 'treatment', 'monitoring'], 'feedback must disable the safety role')
  assert.equal(evolved.mode, 'serial')
  closeTo(evolved.weights.monitoring, 0.65 / 1.2, 'feedback must raise the monitoring weight')
  const sum = evolved.enabledRoles.reduce((total, name) => total + evolved.weights[name], 0)
  closeTo(sum, 1, 'enabled plan weights must sum to 1')
  assert.deepEqual(service.batches(), [['diagnostic'], ['treatment'], ['monitoring']], 'serial plan must yield one role per batch')

  const filtered = service.decide(VETO_INPUT)
  assert.equal(filtered.decision.role, 'monitoring', 'the disabled safety role must not be selected')
  assert.equal(filtered.resolution, 'weighted-consensus')
  assert.ok(!JSON.stringify(filtered.decision).includes('Child-Pugh'), 'a disabled contribution must not leak')

  const history = service.history()
  const decisions = history.filter((row) => row.decision)
  assert.ok(decisions.length >= 2, 'every decision must be recorded')
  assert.equal(decisions[decisions.length - 1].decision, 'monitoring', 'the latest decision must be auditable')
  assert.ok(history.some((row) => row.plan && row.plan.mode === 'serial'), 'plan evolution must be recorded')
}

export async function integrationCheck(ctx, assert, helpers = {}) {
  const { entryId, role, runTask } = helpers ?? {}
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  if (role !== undefined) assert.equal(role, ROLE, 'this Entry is bound to harness role orchestration')
  if (entryId !== undefined) assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck needs the installed Entry identity')

  getService(ctx, assert, 'integration')
  const tool = findCoordinatorTool(ctx, assert, 'integration')
  const args = { contributions: VETO_INPUT }
  const marker = 'EVOMDT-REPAIR-2026-11-23'
  const prompt = `${marker}: run the multidisciplinary coordinator over the supplied diagnostic, treatment, safety and monitoring conclusions, apply the safety-first rule, and state the final role and recommendation.`

  const assertToolResult = (events, expectedRole, expectedResolution) => {
    const calls = events.filter((event) => event.type === 'tool/call')
    assert.equal(calls.length, 1, 'the real Agent turn must dispatch exactly one coordinator call')
    const call = calls[0]
    assert.equal(call.data.name, tool.name, `dispatched tool must be ${tool.name}`)
    assert.deepEqual(JSON.parse(call.data.arguments), args, 'the turn must send the declared contributions')
    const settled = events.find(
      (event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId,
    )
    assert.ok(settled, 'the coordinator call must produce a real tool/result event')
    assert.notEqual(settled.data.message.isError, true, 'the coordinator must succeed in the real turn')
    const value = readToolValue(assert, settled.data.message)
    assert.ok(value && value.decision, 'the coordinator result must expose a decision')
    assert.equal(value.decision.role, expectedRole, 'coordinator decision role')
    assert.equal(value.resolution, expectedResolution, 'coordinator resolution mode')
    assert.ok(Array.isArray(value.trace) && value.trace.length > 0, 'the coordinator result must include an audit trace')
    return { call, value }
  }

  await runTask({
    prompt,
    responses: [{ tool: tool.name, arguments: args }, VETO_FINAL],
    before: (agent) => {
      const live = agent.ctx.reflect.get(SERVICE_NAME)
      assert.ok(live && typeof live.decide === 'function', 'before: the Agent context must expose the coordinator service')
      assert.deepEqual(live.getPlan().enabledRoles, ROLES, 'before: the first turn must start from the default plan')
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 2, 'the veto task must make exactly two model requests')
      assert.ok(
        requests[0].tools.some((candidate) => candidate.name === tool.name),
        'the coordinator tool must be model-visible',
      )
      const { call, value } = assertToolResult(events, 'safety', 'safety-veto')
      closeTo(value.conflict.risk, 1, 'veto tool result risk component')
      assert.ok(value.trace.some((step) => step.step === 'safety-veto'), 'the veto must be traced')
      const toolMessages = requests[1].messages.filter((message) => message.role === 'tool')
      assert.equal(toolMessages.length, 1, 'the second request must carry exactly one tool result')
      assert.equal(toolMessages[0].toolCallId, call.data.callId)
      const traveled = textOf(toolMessages[0].content)
      assert.match(traveled, /safety/, 'the safety decision must travel back to the model')
      assert.match(traveled, /defer resection/i, 'the chosen recommendation must travel back to the model')
      const last = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(last, 'the turn must record a final assistant message')
      assert.equal(textOf(last.data.message.content), VETO_FINAL)
      const live = agent.ctx.reflect.get(SERVICE_NAME)
      const decisions = live.history().filter((row) => row.decision)
      assert.equal(decisions[decisions.length - 1].decision, 'safety', 'the real turn must exercise the service')
    },
  })

  await runTask({
    prompt,
    responses: [{ tool: tool.name, arguments: args }, WEIGHTED_FINAL],
    before: (agent) => {
      const live = agent.ctx.reflect.get(SERVICE_NAME)
      const plan = live.evolve({ disableRoles: ['safety'], weightDeltas: { monitoring: 0.5 }, mode: 'serial' })
      assert.deepEqual(plan.enabledRoles, ['diagnostic', 'treatment', 'monitoring'], 'feedback must disable the safety role')
      assert.equal(plan.mode, 'serial')
      assert.deepEqual(live.batches(), [['diagnostic'], ['treatment'], ['monitoring']], 'the serial plan must be reflected')
    },
    after: (agent, { requests, events }) => {
      assert.equal(requests.length, 2, 'the evolved task must make exactly two model requests')
      assert.ok(
        requests[0].tools.some((candidate) => candidate.name === tool.name),
        'the coordinator tool must stay model-visible',
      )
      const { call, value } = assertToolResult(events, 'monitoring', 'weighted-consensus')
      assert.ok(!JSON.stringify(value.decision).includes('Child-Pugh'), 'the disabled contribution must not be selected')
      const toolMessages = requests[1].messages.filter((message) => message.role === 'tool')
      assert.equal(toolMessages.length, 1)
      assert.equal(toolMessages[0].toolCallId, call.data.callId)
      assert.match(textOf(toolMessages[0].content), /monitoring/i, 'the evolved decision must travel back to the model')
      const last = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(last, 'the turn must record a final assistant message')
      assert.equal(textOf(last.data.message.content), WEIGHTED_FINAL)
      const live = agent.ctx.reflect.get(SERVICE_NAME)
      const decisions = live.history().filter((row) => row.decision)
      assert.equal(decisions[decisions.length - 1].decision, 'monitoring', 'feedback must change the decision of the real turn')
    },
  })
}