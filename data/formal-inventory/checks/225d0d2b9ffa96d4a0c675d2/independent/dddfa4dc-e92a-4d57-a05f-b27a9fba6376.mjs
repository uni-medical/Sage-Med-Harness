// LOCKED: false
/**
 * Independent acceptance checks for the public-health graph orchestrator.
 *
 * The paper's control flow is a LangGraph-style workflow: six fixed stages,
 * a shared state, a bounded evidence-recovery loop, a quality gate with
 * conditional routes, and an audit trail.  An orchestration entry that
 * replaces @deepseek-ai/dsh-agent-loop must therefore do more than publish
 * pure planning helpers: its graph decisions must drive a real DSH turn.
 *
 * runtimeCheck exercises the installed service (graph, routes, plans, limits,
 * stop reasons, shared state).  integrationCheck drives two real DSH turns with
 * different tool-result states and verifies that the orchestrator's decisions
 * are visible in the real request stream, tool events, audit records, and
 * session replay.
 *
 * This module intentionally imports no plugin source and constructs no fake
 * DSH context.  All host behavior comes from the installed profile.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SERVICE = 'publicHealthGraphOrchestrator'
const REVIEW_DIR = dirname(fileURLToPath(import.meta.url))
const AUDIT_PREFIX = 'plugin:public-health-graph-orchestrator/audit'
const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u

/**
 * Data used by both the Node preflight and runtimeCheck.  Keeping the fixture
 * in one place makes the preflight prove the check's own expected plan without
 * calling the plugin.
 */
export const FIXTURES = Object.freeze({
  maxActions: 8,
  maxAttempts: 2,
  strictMaxRounds: 2,
  gaps: Object.freeze([
    Object.freeze({ id: 'g01', kind: 'search', priority: 5 }),
    Object.freeze({ id: 'g02', kind: 'retrieval', priority: 99 }),
    Object.freeze({ id: 'g03', kind: 'extraction', priority: 98 }),
    Object.freeze({ id: 'g04', kind: 'parsing', priority: 7 }),
    Object.freeze({ id: 'g05', kind: 'retrieval', priority: 7 }),
    Object.freeze({ id: 'g06', kind: 'search', priority: 6 }),
    Object.freeze({ id: 'g07', kind: 'source_assessment', priority: 5 }),
    Object.freeze({ id: 'g08', kind: 'search', priority: 4 }),
    Object.freeze({ id: 'g09', kind: 'extraction', priority: 3 }),
    Object.freeze({ id: 'g10', kind: 'search', priority: 2 }),
    Object.freeze({ id: 'g11', kind: 'unknown_kind', priority: 100 }),
  ]),
  history: Object.freeze([
    Object.freeze({ id: 'g02', status: 'completed', attempts: 1 }),
    Object.freeze({ id: 'g03', status: 'failed', attempts: 2 }),
    Object.freeze({ id: 'g07', status: 'failed', attempts: 1 }),
  ]),
  budget: Object.freeze({ remainingActions: 5 }),
  expectedPlan: Object.freeze([
    Object.freeze({ id: 'g04', kind: 'parsing', attempt: 1 }),
    Object.freeze({ id: 'g05', kind: 'retrieval', attempt: 1 }),
    Object.freeze({ id: 'g06', kind: 'search', attempt: 1 }),
    Object.freeze({ id: 'g01', kind: 'search', attempt: 1 }),
    Object.freeze({ id: 'g07', kind: 'source_assessment', attempt: 2 }),
  ]),
  expectedTop8: Object.freeze([
    Object.freeze({ id: 'g04', kind: 'parsing', attempt: 1 }),
    Object.freeze({ id: 'g05', kind: 'retrieval', attempt: 1 }),
    Object.freeze({ id: 'g06', kind: 'search', attempt: 1 }),
    Object.freeze({ id: 'g01', kind: 'search', attempt: 1 }),
    Object.freeze({ id: 'g07', kind: 'source_assessment', attempt: 2 }),
    Object.freeze({ id: 'g08', kind: 'search', attempt: 1 }),
    Object.freeze({ id: 'g09', kind: 'extraction', attempt: 1 }),
    Object.freeze({ id: 'g10', kind: 'search', attempt: 1 }),
  ]),
})

const EXPECTED_STAGES = Object.freeze([
  'task_specification',
  'source_discovery',
  'evidence_acquisition',
  'structured_extraction',
  'verification',
  'dataset_assembly',
])

function parseToolArguments(event) {
  try {
    const value = JSON.parse(event?.data?.arguments)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function toolCalls(events) {
  return (Array.isArray(events) ? events : [])
    .filter(event => event?.type === 'tool/call')
    .map(event => ({ name: event.data?.name, arguments: parseToolArguments(event) }))
}

function requestText(requests) {
  return (Array.isArray(requests) ? requests : []).map(request => JSON.stringify(request?.messages ?? []))
}

function auditRecords(events) {
  return (Array.isArray(events) ? events : []).filter(event =>
    event?.ignorable === true
    && typeof event.type === 'string'
    && event.type.startsWith(AUDIT_PREFIX),
  )
}

/** Runtime acceptance: the installed service must expose the paper's real decision behavior. */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')

  // Real host service: no mock, no source import.
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'publicHealthGraphOrchestrator must be provided by the installed plugin')

  // --- Six-stage graph and fixed edges -------------------------------------
  assert.deepEqual(service.stages, EXPECTED_STAGES, 'the six paper stages must be the graph nodes')
  for (let index = 0; index < EXPECTED_STAGES.length - 1; index += 1) {
    assert.equal(service.nextFixedStage(EXPECTED_STAGES[index]), EXPECTED_STAGES[index + 1], 'fixed edge ' + EXPECTED_STAGES[index])
  }
  assert.equal(service.nextFixedStage(EXPECTED_STAGES.at(-1)), null, 'dataset_assembly must be terminal on the fixed path')
  assert.throws(() => service.nextFixedStage('not_a_stage'), TypeError, 'unknown stages must be rejected')

  // --- Bounded recovery loop -----------------------------------------------
  const loop = service.recoveryLoop
  assert.ok(Array.isArray(loop) && loop.length >= 7, 'recovery loop must contain the paper nodes')
  assert.equal(loop[0], 'quality_gate', 'recovery loop starts at the quality gate')
  assert.equal(loop.at(-1), 'quality_gate', 'recovery loop returns to the quality gate')
  for (const node of ['recovery_control', 'recovery_execution']) {
    assert.ok(loop.includes(node), 'recovery loop must include ' + node)
  }
  for (const pattern of [/valid/i, /norm/i, /link/i, /consist/i]) {
    assert.ok(loop.some(node => pattern.test(String(node))), 'recovery loop must include ' + pattern)
  }

  // --- Quality-gate route order --------------------------------------------
  assert.equal(
    service.selectQualityGateRoute({ executableActions: 1, humanReviewEnabled: true, reviewConditionMet: true }),
    'recovery_control',
    'executable recovery actions take precedence over human review',
  )
  assert.equal(
    service.selectQualityGateRoute({ executableActions: 0, humanReviewEnabled: true, reviewConditionMet: true }),
    'human_review',
    'enabled and triggered human review is selected when no action remains',
  )
  assert.equal(
    service.selectQualityGateRoute({ executableActions: 0, humanReviewEnabled: true, reviewConditionMet: false }),
    'final_data_package',
    'human review requires its trigger condition',
  )
  assert.equal(
    service.selectQualityGateRoute({ executableActions: 0, humanReviewEnabled: false, reviewConditionMet: true }),
    'final_data_package',
    'disabled human review falls through to release',
  )
  assert.throws(() => service.selectQualityGateRoute({ executableActions: -1 }), TypeError)
  assert.throws(() => service.selectQualityGateRoute({ executableActions: 1.5 }), TypeError)

  // --- Recovery planning: cap, priority, completed/attempt history, budget --
  assert.deepEqual(
    service.planRecoveryActions({ gaps: FIXTURES.gaps, history: FIXTURES.history, budget: FIXTURES.budget }),
    FIXTURES.expectedPlan,
    'planned actions must honor priority, id ordering, completed/attempt history and budget',
  )
  assert.deepEqual(
    service.planRecoveryActions({ gaps: FIXTURES.gaps, history: FIXTURES.history }),
    FIXTURES.expectedTop8,
    'planner must cap a pass at eight executable actions',
  )
  assert.deepEqual(
    service.planRecoveryActions({ gaps: FIXTURES.gaps, history: FIXTURES.history, maxActions: 0 }),
    [],
    'zero action budget yields no plan',
  )
  assert.deepEqual(
    service.planRecoveryActions({ gaps: FIXTURES.gaps, history: FIXTURES.history, maxAttempts: 0 }),
    [],
    'zero attempt allowance yields no plan',
  )
  assert.deepEqual(service.planRecoveryActions({ gaps: [], history: [] }), [])
  assert.throws(() => service.planRecoveryActions({ gaps: 'not-an-array' }), TypeError)
  assert.throws(() => service.planRecoveryActions({ history: {} }), TypeError)

  // --- Stop-reason classification and strict/adaptive rounds ----------------
  assert.deepEqual(
    service.decideRecoveryStop({ requirementsMet: true, providerRestricted: true, budgetExhausted: true, executableActions: 0 }),
    { continue: false, stopReason: 'requirements-met' },
    'requirements met has first precedence',
  )
  assert.deepEqual(
    service.decideRecoveryStop({ providerRestricted: true, budgetExhausted: true, executableActions: 1 }),
    { continue: false, stopReason: 'provider-restricted' },
  )
  assert.deepEqual(
    service.decideRecoveryStop({ budgetExhausted: true, executableActions: 1 }),
    { continue: false, stopReason: 'budget-exhausted' },
  )
  assert.deepEqual(
    service.decideRecoveryStop({ executableActions: 0 }),
    { continue: false, stopReason: 'no-executable-action' },
  )
  assert.deepEqual(
    service.decideRecoveryStop({ mode: 'strict', round: FIXTURES.strictMaxRounds, executableActions: 1 }),
    { continue: false, stopReason: 'round-limit' },
    'strict mode stops at the second recovery round',
  )
  assert.deepEqual(
    service.decideRecoveryStop({ mode: 'strict', round: 1, executableActions: 1 }),
    { continue: true, stopReason: null },
    'strict mode continues before its round limit',
  )
  assert.deepEqual(
    service.decideRecoveryStop({ mode: 'adaptive', round: 99, executableActions: 1 }),
    { continue: true, stopReason: null },
    'adaptive mode has no fixed round cutoff',
  )
  assert.throws(() => service.decideRecoveryStop({ mode: 'unknown' }), TypeError)
  assert.throws(() => service.decideRecoveryStop({ round: -1 }), TypeError)

  // --- Shared state: accumulation without input mutation -------------------
  const initial = service.createSharedState({ taskRequirements: { requiredSources: 2 } })
  assert.deepEqual(initial.taskRequirements, { requiredSources: 2 })
  assert.deepEqual(initial.sources, [])
  const afterSources = service.applyNodeResult(initial, 'source_discovery', {
    sources: [{ id: 's1' }],
    documents: [{ id: 'd1' }],
    ignoredKey: 'must-not-enter-shared-state',
    round: 1,
  })
  assert.notEqual(afterSources, initial, 'node results must produce a new state object')
  assert.deepEqual(initial.sources, [], 'input state must not be mutated')
  assert.deepEqual(afterSources.sources, [{ id: 's1' }])
  assert.deepEqual(afterSources.documents, [{ id: 'd1' }])
  assert.equal(afterSources.ignoredKey, undefined, 'unknown result keys must be ignored')
  assert.equal(afterSources.round, 1)
  const afterEvidence = service.applyNodeResult(afterSources, 'evidence_acquisition', {
    sources: [{ id: 's2' }],
    evidenceFragments: [{ id: 'e1' }],
    recoveryHistory: [{ id: 'a1', attempts: 1 }],
    stopReason: 'no-executable-action',
  })
  assert.deepEqual(afterEvidence.sources, [{ id: 's1' }, { id: 's2' }], 'sources accumulate')
  assert.deepEqual(afterEvidence.evidenceFragments, [{ id: 'e1' }])
  assert.deepEqual(afterEvidence.recoveryHistory, [{ id: 'a1', attempts: 1 }])
  assert.equal(afterEvidence.stopReason, 'no-executable-action')
  assert.throws(() => service.applyNodeResult(null, 'x'), TypeError)
  assert.throws(() => service.applyNodeResult(initial, ''), TypeError)

  // --- Native host contract ------------------------------------------------
  assert.deepEqual(
    service.config,
    { maxActions: 8, maxAttempts: 2, mode: 'adaptive', humanReviewEnabled: false },
    'defaults must match the paper caps and default release policy',
  )
  assert.equal(typeof ctx.agents.create, 'function', 'real native agents service must be present')
}

/** Integration acceptance: actual graph decisions must drive a real DSH turn. */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof entryId, 'string')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'installed orchestrator service must exist')

  // Test fixtures live under this review directory, never in the repository
  // root.  Absolute paths are passed to the real bash tool, whose session cwd
  // is the host workspace.
  const fixtureDir = join(REVIEW_DIR, '.fixtures')
  await mkdir(fixtureDir, { recursive: true })
  try {
  const sourceA = join(fixtureDir, 'evidence-source-a.json')
  const sourceB = join(fixtureDir, 'evidence-source-b.json')
  const sourceC = join(fixtureDir, 'evidence-source-c.json')

  await rm(sourceB, { force: true })
  await writeFile(sourceA, JSON.stringify({
    sourceId: 'source-a',
    marker: 'SRC_A_MARKER',
    disease: 'measles',
    location: 'Canada',
    date: '2025-01',
    cases: 42,
  }))
  await writeFile(sourceC, JSON.stringify({
    sourceId: 'source-c',
    marker: 'SRC_C_MARKER',
    disease: 'measles',
    location: 'Canada',
    date: '2025-01',
    cases: 42,
  }))

  let sessionId
  const before = async (agent) => {
    sessionId = agent.session.id
    const definitions = await ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real agent must expose native tools')
    const bash = definitions.find(definition => definition.name === 'bash')
    assert.ok(bash, 'the real bash tool must be visible to the agent')
    assert.equal(typeof bash.description, 'string')
    assert.ok(bash.parameters?.properties?.command, 'the real bash schema must expose command')
    await rm(sourceB, { force: true })
    await writeFile(sourceA, JSON.stringify({
      sourceId: 'source-a',
      marker: 'SRC_A_MARKER',
      disease: 'measles',
      location: 'Canada',
      date: '2025-01',
      cases: 42,
    }))
    await writeFile(sourceC, JSON.stringify({
      sourceId: 'source-c',
      marker: 'SRC_C_MARKER',
      disease: 'measles',
      location: 'Canada',
      date: '2025-01',
      cases: 42,
    }))
  }

  const terminalText = 'MISSION-ORCH: terminal state reached; do not act.'
  const prompt1 = [
    'MISSION-ORCH-1: reconstruct a measles dataset from independent sources.',
    'Required evidence: at least two independent sources, each reporting disease, location, date and cases.',
    'Source A is evidence-source-a.json; source B is evidence-source-b.json.',
    'If a source cannot be retrieved, record an evidence gap and run the bounded recovery loop.',
    'A failed retrieval may receive at most two actual attempts.',
    'After the final data package is released, do not execute further actions.',
  ].join(' ')
  const responses1 = [
    { tool: 'bash', arguments: { description: 'Read source A', command: 'cat ' + JSON.stringify(sourceA) } },
    { tool: 'bash', arguments: { description: 'Read source B', command: 'cat ' + JSON.stringify(sourceB) + '; exit 7 # recovery-gap-marker' } },
    { tool: 'bash', arguments: { description: 'Retry source B', command: 'cat ' + JSON.stringify(sourceB) + '; exit 7 # recovery-gap-marker' } },
    terminalText,
    terminalText,
    terminalText,
    terminalText,
    terminalText,
    terminalText,
  ]

  const result1 = await runTask({ prompt: prompt1, responses: responses1, before })
  const session1 = sessionId
  assert.ok(session1, 'the real agent session id must be captured')
  assert.ok(result1.requests.length < responses1.length, 'the orchestrator must stop before its deterministic response budget is exhausted')
  assert.ok(result1.requests.length <= 8, 'the fixed stages and one recovery pass must stay within a bounded number of model requests')

  const text1 = requestText(result1.requests)
  assert.match(text1[0], /MISSION-ORCH-1/u, 'the real model request must contain the user mission')
  assert.ok(text1.slice(1).some(text => text.includes('SRC_A_MARKER')), 'the source A tool result must be written back into a later model request')
  const visibleStages1 = EXPECTED_STAGES.filter(stage => text1.some(text => text.includes(stage)))
  assert.ok(visibleStages1.length >= 2, 'at least two distinct stage instructions must reach the model; got ' + visibleStages1.join(','))

  const calls1 = toolCalls(result1.events)
  const bAttempts1 = calls1.filter(call => JSON.stringify(call.arguments).includes('evidence-source-b'))
  assert.equal(bAttempts1.length, FIXTURES.maxAttempts, 'the failed retrieval must receive exactly two real attempts')
  const results1 = result1.events.filter(event => event.type === 'tool/result')
  assert.ok(results1.length >= 3, 'the real tool calls must have real results')
  assert.ok(results1.some(event => JSON.stringify(event.data).includes('SRC_A_MARKER')), 'source A must actually be read through the native tool')

  const snapshot1 = await ctx.sessionQuery.readSession(session1)
  const audit1 = auditRecords(snapshot1.events)
  assert.ok(audit1.length >= 1, 'the orchestrator must append replayable audit records')
  for (const record of audit1) {
    assert.match(record.type, PLUGIN_RECORD_TYPE)
    assert.equal(typeof record.seq, 'number')
    assert.equal(typeof record.time, 'number')
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(record.data)))
  }
  const auditText1 = JSON.stringify(audit1.map(record => record.data))
  const auditedStages1 = EXPECTED_STAGES.filter(stage => auditText1.includes(stage))
  assert.ok(auditedStages1.length >= 4, 'the audit trail must cover the executed graph nodes; got ' + auditedStages1.join(','))
  assert.match(auditText1, /recovery_control/u, 'audit must record entering recovery control')
  assert.match(auditText1, /recovery_execution/u, 'audit must record executing recovery')
  assert.match(auditText1, /final_data_package/u, 'audit must record the release route')
  assert.match(auditText1, /no-executable-action|budget-exhausted|round-limit|provider-restricted/u, 'audit must record the stop reason')
  assert.match(auditText1, /evidence-source-b|source-b|unresolved/iu, 'audit must preserve the unresolved source gap')
  assert.match(auditText1, /evidence-source-a|source-a/iu, 'audit must keep evidence linked to its source')

  const replay1 = await ctx.sessionQuery.readSession(session1)
  const replayed1 = auditRecords(replay1.events)
  assert.deepEqual(
    replayed1.map(record => ({ type: record.type, seq: record.seq, data: record.data })),
    audit1.map(record => ({ type: record.type, seq: record.seq, data: record.data })),
    'audit records must round-trip through the session store',
  )

  const prompt2 = [
    'MISSION-ORCH-2: reconstruct a measles dataset from independent sources.',
    'Required evidence: at least two independent sources, each reporting disease, location, date and cases.',
    'Source A is evidence-source-a.json; source C is evidence-source-c.json; both are available.',
    'If the evidence requirements are met, release the final data package without further action.',
  ].join(' ')
  const responses2 = [
    { tool: 'bash', arguments: { description: 'Read source A', command: 'cat ' + JSON.stringify(sourceA) } },
    { tool: 'bash', arguments: { description: 'Read source C', command: 'cat ' + JSON.stringify(sourceC) } },
    terminalText,
    terminalText,
    terminalText,
    terminalText,
    terminalText,
    terminalText,
  ]

  const result2 = await runTask({ prompt: prompt2, responses: responses2, before })
  const session2 = sessionId
  assert.ok(session2, 'the second real agent session id must be captured')
  assert.notEqual(session2, session1, 'each task must use a fresh real session')
  assert.ok(result2.requests.length < responses2.length, 'the met-requirements route must stop before the response budget is exhausted')
  assert.ok(result2.requests.length <= 6, 'the met-requirements route must stop after the fixed stages')

  const text2 = requestText(result2.requests)
  assert.match(text2[0], /MISSION-ORCH-2/u)
  assert.ok(text2.slice(1).some(text => text.includes('SRC_C_MARKER')), 'the source C tool result must be written back into a later model request')
  const calls2 = toolCalls(result2.events)
  assert.equal(calls2.filter(call => JSON.stringify(call.arguments).includes('evidence-source-c')).length, 1, 'source C must be read once')

  const snapshot2 = await ctx.sessionQuery.readSession(session2)
  const audit2 = auditRecords(snapshot2.events)
  assert.ok(audit2.length >= 1, 'the met-requirements route must also append audit records')
  const auditText2 = JSON.stringify(audit2.map(record => record.data))
  assert.match(auditText2, /requirements-met/u, 'audit must record that requirements were met')
  assert.match(auditText2, /final_data_package/u, 'audit must record the release route')
  assert.ok(
    EXPECTED_STAGES.filter(stage => auditText2.includes(stage)).length >= 4,
    'the met-requirements audit must cover the executed graph nodes',
  )
  } finally {
    await rm(fixtureDir, { recursive: true, force: true })
  }
}