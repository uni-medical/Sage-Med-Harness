// LOCKED: false
// Independent real-host acceptance check for the AEGIS event-splitter /
// per-condition fan-out orchestration plugin (role: orchestration).
//
// Two independent phases run in two fresh real DSH Profiles:
//   * runtimeCheck       - the registered `aegisFanout` service drives the
//                          routing / self-consistency / evidence / concurrency /
//                          timeout mechanism on caller-supplied plans.
//   * integrationCheck   - a real Agent (runTask) executes the mechanism, the
//                          deterministic model calls the real native bash tool,
//                          the mechanism output reaches the model request, the
//                          failure path stops dependents, and the persisted
//                          session log is replayed through
//                          ctx.sessionQuery.readSession.
//
// This file is a review artifact, not a copy of the plugin's own tests. It
// does not import plugin modules, read the inventory, hard-code an entry hash,
// call an external model, or treat an empty Agent run as mechanism proof.
//
// FROZEN CONTRACT (also disclosed in review.json): the generated install patch
// passes no config, so the service MUST expose a caller-scoped runner factory.
// `create(config)`, `createRunner(config)`, `withConfig(config)` or
// `configure(config)` returning an object with `route(text)` and
// `run(text, executors, signal)` is accepted; the check does not depend on
// which name is used.
//
// Corrections against the previous frozen check (repair-30): the five call
// sites that consumed runnerFor() directly with `.run(...)` on the
// `{ runner, via }` wrapper are destructured here, so the TypeError that fired
// before the mechanism assertions can no longer mask the behavioural checks.

import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SERVICE_NAME = 'aegisFanout'
const ROLE = 'orchestration'
const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const STAGES = ['detection', 'grading', 'attribution', 'certainty']

// ---------------------------------------------------------------------------
// Fixtures (exported so an independent precheck can recompute every
// expectation from the fixture data alone).
// ---------------------------------------------------------------------------

const RUNTIME = {
  categories: [
    { id: 'pulm', label: 'Pulmonary', patterns: ['cough', 'dyspnea'] },
    { id: 'derm', label: 'Dermatologic', patterns: ['rash', 'erythema'] },
  ],
  text: 'Patient reports cough and dyspnea; rash and erythema were also noted.',
  routeCases: [
    { text: 'Patient reports cough and dyspnea; rash and erythema were also noted.', ids: ['pulm', 'derm'] },
    { text: 'Dyspnea only.', ids: ['pulm'] },
    { text: 'Routine follow-up.', ids: [] },
  ],
  config: {
    stages: STAGES,
    selfConsistencyStages: ['detection', 'grading'],
    runs: 3,
    concurrency: 2,
    stageTimeoutMs: 2000,
    tieBreak: 'lowest',
    maxEvidenceLength: 400,
  },
  // Each run carries its own verbatim span, and the losing runs carry a
  // different span from the winning run: the stage result must therefore
  // surface the winner's evidence, not just any collected evidence.
  scVotes: {
    'pulm:detection': [
      { label: 'present', evidence: 'cough and dyspnea', rationale: 'pulm detection run 0' },
      { label: 'present', evidence: 'cough and dyspnea', rationale: 'pulm detection run 1' },
      { label: 'absent', evidence: 'dyspnea', rationale: 'pulm detection run 2' },
    ],
    'pulm:grading': [
      { label: '2', evidence: 'cough', rationale: 'pulm grading run 0' },
      { label: '3', evidence: 'cough and dyspnea', rationale: 'pulm grading run 1' },
      { label: '3', evidence: 'cough and dyspnea', rationale: 'pulm grading run 2' },
    ],
    'derm:detection': [
      { label: 'absent', evidence: 'rash and erythema', rationale: 'derm detection run 0' },
      { label: 'absent', evidence: 'rash and erythema', rationale: 'derm detection run 1' },
      { label: 'present', evidence: 'rash', rationale: 'derm detection run 2' },
    ],
    'derm:grading': [
      { label: '1', evidence: 'rash and erythema', rationale: 'derm grading run 0' },
      { label: '1', evidence: 'rash and erythema', rationale: 'derm grading run 1' },
      { label: '2', evidence: 'erythema', rationale: 'derm grading run 2' },
    ],
  },
  singleSpecs: {
    'pulm:attribution': { label: 'related', evidence: 'Patient reports', rationale: 'pulm attribution' },
    'pulm:certainty': { label: 'probable', evidence: 'Patient reports', rationale: 'pulm certainty' },
    'derm:attribution': { label: 'unrelated', evidence: 'Patient reports', rationale: 'derm attribution' },
    'derm:certainty': { label: 'unlikely', evidence: 'Patient reports', rationale: 'derm certainty' },
  },
  expected: {
    pulm: {
      detection: { label: 'present', counts: { present: 2, absent: 1 }, evidence: 'cough and dyspnea' },
      grading: { label: '3', counts: { 2: 1, 3: 2 }, evidence: 'cough and dyspnea' },
      attribution: { label: 'related' },
      certainty: { label: 'probable' },
    },
    derm: {
      detection: { label: 'absent', counts: { absent: 2, present: 1 }, evidence: 'rash and erythema' },
      grading: { label: '1', counts: { 1: 2, 2: 1 }, evidence: 'rash and erythema' },
      attribution: { label: 'unrelated' },
      certainty: { label: 'unlikely' },
    },
  },
  invalid: {
    text: 'Rash noted.',
    // Deliberately fabricated span; it is not a substring of `text`.
    evidence: 'not present in the note',
    tooLong: 'z'.repeat(401),
  },
  tie: [
    { mode: 'lowest', votes: ['zeta', 'alpha'], priority: null, label: 'alpha' },
    { mode: 'first-seen', votes: ['zeta', 'alpha'], priority: null, label: 'zeta' },
    { mode: 'priority', votes: ['zeta', 'alpha'], priority: ['zeta', 'alpha'], label: 'zeta' },
  ],
  timeout: { stageTimeoutMs: 30, elapsedBoundMs: 1500 },
  concurrency: { limit: 2, items: 3, delayMs: 40 },
}

const INTEGRATION = {
  categories: [
    { id: 'pulm', label: 'Pulmonary', patterns: ['cough', 'dyspnea'] },
    { id: 'derm', label: 'Dermatologic', patterns: ['rash', 'erythema'] },
  ],
  config: {
    stages: STAGES,
    selfConsistencyStages: ['detection', 'grading'],
    runs: 3,
    concurrency: 2,
    stageTimeoutMs: 2000,
    tieBreak: 'lowest',
    maxEvidenceLength: 400,
  },
  text: 'Patient reports cough and dyspnea; rash and erythema were also noted.',
  // Every label below is produced by a real bash execution of
  // `printf '%s' '<label>'`; the executor returns the observed stdout.
  toolSpec: {
    'pulm:detection:0': 'present',
    'pulm:detection:1': 'present',
    'pulm:detection:2': 'absent',
    'pulm:grading:0': '2',
    'pulm:grading:1': '3',
    'pulm:grading:2': '3',
    'pulm:attribution': 'related',
    'pulm:certainty': 'probable',
    'derm:detection:0': 'absent',
    'derm:detection:1': 'absent',
    'derm:detection:2': 'present',
    'derm:grading:0': '1',
    'derm:grading:1': '1',
    'derm:grading:2': '2',
    'derm:attribution': 'unrelated',
    'derm:certainty': 'unlikely',
  },
  // Scenario B keeps the same plan but makes one real bash call exit non-zero:
  // dependents of that stage must not execute (dependency & stop).
  failingScenario: { failKey: 'derm:grading:1', stopMarker: 'STOPPED: derm grading failed (tool-exit-3)' },
  evidence: {
    'pulm:detection': 'cough and dyspnea',
    'derm:detection': 'rash and erythema',
    'pulm:grading': 'cough and dyspnea',
    'derm:grading': 'rash and erythema',
    'pulm:attribution': 'Patient reports',
    'derm:attribution': 'Patient reports',
    'pulm:certainty': 'Patient reports',
    'derm:certainty': 'Patient reports',
  },
  expected: {
    pulm: { detection: 'present', grading: '3', attribution: 'related', certainty: 'probable' },
    derm: { detection: 'absent', grading: '1', attribution: 'unrelated', certainty: 'unlikely' },
  },
  reportMarker: 'AEGIS-ORCHESTRATION-REPORT',
  promptMarker: 'FOLLOW-UP-REQUEST',
  verdictMarker: 'VERDICT: pulm=present/3, derm=absent/1',
  finalText: 'Admission summary acknowledged.',
}

export const fixtures = { runtime: RUNTIME, integration: INTEGRATION }

// ---------------------------------------------------------------------------
// Host-neutral helpers.
// ---------------------------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content)).join('\n')
}

function serviceOf(ctx, assert) {
  assert.ok(ctx.reflect !== undefined, 'host context does not expose ctx.reflect')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(
    service !== undefined && service !== null,
    `service "${SERVICE_NAME}" is not registered; the plugin did not load or apply() failed`,
  )
  return service
}

async function runnerFor(service, config) {
  const factories = ['create', 'createRunner', 'withConfig', 'configure']
  for (const name of factories) {
    if (typeof service[name] !== 'function') continue
    const produced = await service[name](config)
    const candidate = produced === undefined || produced === null ? service : produced
    if (typeof candidate.route === 'function' && typeof candidate.run === 'function') {
      return { runner: candidate, via: name }
    }
    throw new Error(`service.${name}(config) did not return an object with route() and run()`)
  }
  throw new Error(
    `service "${SERVICE_NAME}" exposes no caller-scoped runner factory (tried ${factories.join(', ')}); ` +
      'categories must be caller-provided, not compile-time constants',
  )
}

async function expectRejects(fn, assert, message) {
  let captured = null
  try {
    const value = await fn()
    if (value && typeof value.then === 'function') await value
  } catch (err) {
    captured = err
  }
  assert.ok(captured !== null, message)
  return captured
}

function findStage(result, categoryId, stage) {
  const results = result && Array.isArray(result.results) ? result.results : []
  const category = results.find((entry) => entry.categoryId === categoryId)
  return category === undefined ? undefined : category.stages.find((entry) => entry.stage === stage)
}

function assertCategory(category, assert) {
  assert.equal(category.ok, true, `condition ${category.categoryId} must succeed: ${JSON.stringify(category)}`)
  assert.deepEqual(
    category.stages.map((entry) => entry.stage),
    STAGES,
    `condition ${category.categoryId} must execute stages in order ${STAGES.join(',')}`,
  )
}

// ---------------------------------------------------------------------------
// Phase 1: mechanism behaviour through the real runtime service.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, ROLE)
  assert.match(entryId, ENTRY_PATTERN)

  const service = serviceOf(ctx, assert)

  // Load safety: the install patch supplies no config, so the load-time service
  // must route nothing instead of throwing.
  const loadTime = await service.route(RUNTIME.text)
  assert.ok(Array.isArray(loadTime), 'route(text) must return an array even without caller config')
  assert.equal(loadTime.length, 0, 'a load-time service with no caller categories must route no condition')

  // Invalid plan (no categories) must be rejected, not silently accepted.
  const rejection = await expectRejects(
    () => runnerFor(service, { ...RUNTIME.config, categories: [] }),
    assert,
    'an invalid caller plan ({ categories: [] }) must be rejected by the runner factory',
  )
  assert.match(String(rejection && rejection.message), /categor/i, 'the rejection must name the offending field')

  const config = { ...RUNTIME.config, categories: RUNTIME.categories }
  const { runner, via } = await runnerFor(service, config)
  assert.ok(typeof via === 'string' && via.length > 0)

  // Event splitter: routing is data-driven by the caller's category set.
  for (const routeCase of RUNTIME.routeCases) {
    const routed = await runner.route(routeCase.text)
    assert.ok(Array.isArray(routed), 'route(text) must return an array')
    assert.deepEqual(
      routed.map((entry) => entry.id),
      routeCase.ids,
      `route must select exactly the matching conditions for: ${routeCase.text}`,
    )
  }
  const both = await runner.route(RUNTIME.text)
  for (const entry of both) {
    assert.ok(typeof entry.label === 'string' && entry.label.length > 0)
    assert.ok(Array.isArray(entry.matchedPatterns) && entry.matchedPatterns.length > 0, 'routing must report matched patterns')
    assert.ok(entry.matchedPatterns.every((pattern) => typeof pattern === 'string' && pattern.length > 0))
  }

  // Real fan-out through every stage, with self-consistency on the first two
  // stages. Executors record exactly what the orchestrator passed them.
  const log = []
  const executors = {
    detection: async (input) => {
      const key = `${input.categoryId}:detection`
      const vote = RUNTIME.scVotes[key]?.[input.runIndex]
      assert.ok(vote !== undefined, `unexpected detection call for ${key} run ${input.runIndex}`)
      assert.equal(input.text, RUNTIME.text, 'executor must receive the original note text')
      assert.deepEqual(input.prior, {}, 'detection must run with an empty prior-stage context')
      log.push({ categoryId: input.categoryId, stage: 'detection', runIndex: input.runIndex })
      return { ...vote }
    },
    grading: async (input) => {
      const key = `${input.categoryId}:grading`
      const vote = RUNTIME.scVotes[key]?.[input.runIndex]
      assert.ok(vote !== undefined, `unexpected grading call for ${key} run ${input.runIndex}`)
      assert.equal(
        input.prior?.detection,
        RUNTIME.expected[input.categoryId].detection.label,
        'grading must receive the merged detection label',
      )
      log.push({ categoryId: input.categoryId, stage: 'grading', runIndex: input.runIndex })
      return { ...vote }
    },
    attribution: async (input) => {
      const key = `${input.categoryId}:attribution`
      const spec = RUNTIME.singleSpecs[key]
      assert.ok(spec !== undefined, `unexpected attribution call for ${key}`)
      assert.equal(input.prior?.detection, RUNTIME.expected[input.categoryId].detection.label)
      assert.equal(input.prior?.grading, RUNTIME.expected[input.categoryId].grading.label)
      log.push({ categoryId: input.categoryId, stage: 'attribution', runIndex: input.runIndex })
      return { ...spec }
    },
    certainty: async (input) => {
      const key = `${input.categoryId}:certainty`
      const spec = RUNTIME.singleSpecs[key]
      assert.ok(spec !== undefined, `unexpected certainty call for ${key}`)
      assert.equal(input.prior?.detection, RUNTIME.expected[input.categoryId].detection.label)
      assert.equal(input.prior?.grading, RUNTIME.expected[input.categoryId].grading.label)
      assert.equal(input.prior?.attribution, RUNTIME.expected[input.categoryId].attribution.label)
      log.push({ categoryId: input.categoryId, stage: 'certainty', runIndex: input.runIndex })
      return { ...spec }
    },
  }

  const fanout = await runner.run(RUNTIME.text, executors, new AbortController().signal)
  assert.equal(fanout.ok, true, `fan-out must succeed: ${JSON.stringify(fanout)}`)
  assert.deepEqual(fanout.routed.map((entry) => entry.id), ['pulm', 'derm'])
  assert.equal(fanout.results.length, 2)

  for (const [categoryId, expected] of Object.entries(RUNTIME.expected)) {
    const category = fanout.results.find((entry) => entry.categoryId === categoryId)
    assert.ok(category !== undefined, `missing result for condition ${categoryId}`)
    assertCategory(category, assert)

    const detection = findStage(fanout, categoryId, 'detection')
    assert.equal(detection.label, expected.detection.label, `${categoryId} detection majority label`)
    assert.equal(detection.runs, 3, 'self-consistency stages must report three runs')
    assert.deepEqual(detection.counts, expected.detection.counts, `${categoryId} detection vote counts`)
    assert.equal(detection.tie, false)
    assert.equal(detection.evidence, expected.detection.evidence, 'the winning vote supplies the evidence span')
    assert.equal(detection.evidenceValid, true)
    assert.equal(typeof detection.rationale, 'string')
    assert.ok(detection.rationale.length > 0)

    const grading = findStage(fanout, categoryId, 'grading')
    assert.equal(grading.label, expected.grading.label, `${categoryId} grading majority label`)
    assert.equal(grading.runs, 3)
    assert.deepEqual(grading.counts, expected.grading.counts, `${categoryId} grading vote counts`)
    assert.equal(grading.tie, false)
    assert.equal(grading.evidence, expected.grading.evidence, `${categoryId} grading must report the winner's span`)
    assert.equal(grading.evidenceValid, true)

    for (const stage of ['attribution', 'certainty']) {
      const entry = findStage(fanout, categoryId, stage)
      assert.equal(entry.label, expected[stage].label, `${categoryId} ${stage} label`)
      assert.equal(entry.runs, 1, `${categoryId} ${stage} must not fan out into self-consistency runs`)
      assert.equal(entry.evidenceValid, true)
      assert.equal(typeof entry.evidence, 'string')
      assert.ok(RUNTIME.text.includes(entry.evidence), `${categoryId} ${stage} evidence must be verbatim`)
    }
  }

  // Executor call log proves per-condition grouping, run indexes and order.
  const categoryLog = log.filter((entry) => entry.categoryId === 'pulm')
  assert.equal(categoryLog.filter((entry) => entry.stage === 'detection').length, 3)
  assert.deepEqual(
    categoryLog
      .filter((entry) => entry.stage === 'detection')
      .map((entry) => entry.runIndex)
      .sort((left, right) => left - right),
    [0, 1, 2],
  )
  assert.equal(categoryLog.filter((entry) => entry.stage === 'grading').length, 3)
  assert.deepEqual(
    categoryLog
      .filter((entry) => entry.stage === 'grading')
      .map((entry) => entry.runIndex)
      .sort((left, right) => left - right),
    [0, 1, 2],
  )
  const firstIndex = (stage) => log.findIndex((entry) => entry.stage === stage)
  assert.ok(firstIndex('detection') < firstIndex('grading'))
  assert.ok(firstIndex('grading') < firstIndex('attribution'))
  assert.ok(firstIndex('attribution') < firstIndex('certainty'))
  assert.ok(
    log.filter((entry) => entry.categoryId === 'pulm').length === 8 && log.filter((entry) => entry.categoryId === 'derm').length === 8,
    'each condition must execute 3+3+1+1 executor calls and no condition may call another condition',
  )

  // Evidence validation: fabricated spans and over-long spans must not be
  // reported valid, and the reason must name the broken rule.
  const invalidConfig = {
    ...config,
    categories: [{ id: 'derm', label: 'Dermatologic', patterns: ['rash'] }],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
  }
  const { runner: invalidRunner } = await runnerFor(service, invalidConfig)
  const invalid = await invalidRunner.run(RUNTIME.invalid.text, {
    detection: async () => ({ label: 'present', evidence: RUNTIME.invalid.evidence, rationale: 'fabricated' }),
  })
  const invalidStage = invalid.results[0]?.stages?.[0]
  assert.ok(invalidStage !== undefined, 'evidence run must return a detection stage')
  assert.equal(invalidStage.evidenceValid, false, 'a fabricated evidence span must be marked invalid')
  assert.equal(invalidStage.evidenceInvalidReason, 'not-verbatim', 'a fabricated span must be reported as not verbatim')

  const tooLong = await invalidRunner.run(RUNTIME.invalid.text, {
    detection: async () => ({ label: 'present', evidence: RUNTIME.invalid.tooLong, rationale: 'too long' }),
  })
  const tooLongStage = tooLong.results[0]?.stages?.[0]
  assert.ok(tooLongStage !== undefined)
  assert.equal(tooLongStage.evidenceValid, false, 'an over-long span must be marked invalid')
  assert.equal(tooLongStage.evidenceInvalidReason, 'snippet-too-long', 'the configured length bound must be enforced')

  // Deterministic tie handling and the three supported tie-break policies.
  for (const tie of RUNTIME.tie) {
    const tieConfig = {
      ...config,
      categories: [{ id: 'tie', label: 'Tie', patterns: ['tie'] }],
      stages: ['detection'],
      selfConsistencyStages: ['detection'],
      runs: 2,
      tieBreak: tie.mode,
      ...(tie.priority === null ? {} : { tieBreakPriority: tie.priority }),
    }
    const { runner: tieRunner } = await runnerFor(service, tieConfig)
    const output = await tieRunner.run('tie', {
      detection: async (input) => ({ label: tie.votes[input.runIndex], rationale: `tie vote ${input.runIndex}` }),
    })
    assert.equal(output.ok, true)
    const stage = output.results[0]?.stages?.[0]
    assert.ok(stage !== undefined)
    assert.equal(stage.tie, true, `${tie.mode}: two different one-vote labels must be reported as a tie`)
    assert.equal(stage.label, tie.label, `${tie.mode}: deterministic winner`)
    assert.equal(stage.tieResolvedBy, tie.mode, `${tie.mode}: the applied rule must be reported`)
    assert.deepEqual(stage.counts, { [tie.votes[0]]: 1, [tie.votes[1]]: 1 })
  }

  // Bounded concurrency: 3 conditions with a limit of 2 must overlap two
  // runners and never exceed the limit.
  const concurrentConfig = {
    ...config,
    categories: [
      { id: 'c1', label: 'C1', patterns: ['cough'] },
      { id: 'c2', label: 'C2', patterns: ['rash'] },
      { id: 'c3', label: 'C3', patterns: ['confusion'] },
    ],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
    concurrency: RUNTIME.concurrency.limit,
  }
  const { runner: concurrentRunner } = await runnerFor(service, concurrentConfig)
  let active = 0
  let maxActive = 0
  const concurrent = await concurrentRunner.run('cough rash confusion', {
    detection: async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, RUNTIME.concurrency.delayMs))
      active -= 1
      return { label: 'present', rationale: 'concurrency probe' }
    },
  })
  assert.equal(concurrent.ok, true)
  assert.equal(concurrent.results.length, RUNTIME.concurrency.items)
  assert.equal(maxActive, RUNTIME.concurrency.limit, 'the condition fan-out must respect the concurrency limit')
  assert.equal(active, 0, 'all condition runners must be settled before run() resolves')

  // Stage timeout: a never-settling executor must be surfaced as a failure,
  // not hang and not be reported as success.
  const timeoutConfig = {
    ...config,
    categories: [{ id: 'slow', label: 'Slow', patterns: ['slow'] }],
    stages: ['detection'],
    selfConsistencyStages: [],
    runs: 1,
    stageTimeoutMs: RUNTIME.timeout.stageTimeoutMs,
  }
  const { runner: timeoutRunner } = await runnerFor(service, timeoutConfig)
  const startedAt = Date.now()
  const timedOut = await timeoutRunner.run('slow', { detection: () => new Promise(() => {}) })
  const elapsed = Date.now() - startedAt
  assert.equal(timedOut.ok, false, 'a stage timeout must not be reported as success')
  assert.equal(timedOut.results[0]?.failedStage, 'detection')
  assert.match(String(timedOut.results[0]?.error), /timeout|timed out/i)
  assert.ok(elapsed < RUNTIME.timeout.elapsedBoundMs, `stage timeout must fire promptly (waited ${elapsed}ms)`)

  // Missing executor: partial results are preserved and the failed stage is
  // named instead of silently skipping the remaining stages.
  const missingConfig = {
    ...config,
    categories: [{ id: 'x', label: 'X', patterns: ['cough'] }],
  }
  const { runner: missingRunner } = await runnerFor(service, missingConfig)
  const missing = await missingRunner.run('cough', {
    detection: async () => ({ label: 'present', rationale: 'only detection supplied' }),
  })
  assert.equal(missing.ok, false, 'a missing stage executor must surface as a failed condition')
  assert.equal(missing.results[0]?.failedStage, 'grading')
  assert.match(String(missing.results[0]?.error), /executor/i)
  assert.deepEqual(missing.results[0]?.stages?.map((entry) => entry.stage), ['detection'])

  // No category matched: the pipeline is not invoked at all.
  let noMatchCalls = 0
  const noMatch = await runner.run('Routine follow-up.', {
    detection: async () => {
      noMatchCalls += 1
      return { label: 'present', rationale: 'should not run' }
    },
  })
  assert.equal(noMatch.ok, true)
  assert.deepEqual(noMatch.routed, [])
  assert.deepEqual(noMatch.results, [])
  assert.equal(noMatchCalls, 0, 'no executor may run when nothing routes')
}

// ---------------------------------------------------------------------------
// Phase 2: real DSH driving through a real Agent and the native bash tool.
// ---------------------------------------------------------------------------

async function runBashStage(ctx, agent, key, label, toolLog, shouldFail) {
  const command = shouldFail ? `printf '%s' '${label}'; exit 3` : `printf '%s' '${label}'`
  const call = {
    type: 'tool-call',
    id: `aegis-${randomUUID()}`,
    name: 'bash',
    arguments: JSON.stringify({ description: `aegis fan-out stage ${key}`, command }),
  }
  const batch = await ctx.tools.execute({ calls: [call], signal: new AbortController().signal, agent })
  assert.ok(
    batch !== undefined && Array.isArray(batch.results) && batch.results.length === 1,
    `ctx.tools.execute must settle the ${key} bash call`,
  )
  const settled = batch.results[0]
  assert.equal(settled.callId, call.id)
  assert.ok(settled.result !== undefined && typeof settled.result === 'object')
  const body = textOf(settled.result.content).trim()
  const failed = settled.result.isError === true || body.includes('[exit code:')
  if (shouldFail) {
    assert.ok(failed, `the ${key} bash call was expected to fail; observed ${JSON.stringify(body)}`)
    toolLog.push({ key, callId: call.id, value: body, failed: true })
    throw new Error(`tool-exit-3 at ${key}: ${body}`)
  }
  assert.equal(failed, false, `the ${key} bash stage failed: ${body}`)
  assert.equal(body, label, `stage ${key} must derive its label from the real bash result`)
  toolLog.push({ key, callId: call.id, value: body, failed: false })
  return body
}

function makeBashExecutors(ctx, agent, spec, toolLog, failKey) {
  const handlers = {}
  for (const stage of INTEGRATION.config.selfConsistencyStages) {
    handlers[stage] = async (input) => {
      const key = `${input.categoryId}:${stage}`
      const full = `${key}:${input.runIndex}`
      const expected = spec[full]
      assert.ok(expected !== undefined, `unexpected ${stage} run ${input.runIndex} for ${input.categoryId}`)
      const observed = await runBashStage(ctx, agent, full, expected, toolLog, failKey === full)
      return { label: observed, evidence: INTEGRATION.evidence[key], rationale: `${full} -> ${observed}` }
    }
  }
  for (const stage of ['attribution', 'certainty']) {
    handlers[stage] = async (input) => {
      const key = `${input.categoryId}:${stage}`
      const expected = spec[key]
      assert.ok(expected !== undefined, `unexpected ${stage} call for ${input.categoryId}`)
      const observed = await runBashStage(ctx, agent, key, expected, toolLog, failKey === key)
      return { label: observed, evidence: INTEGRATION.evidence[key], rationale: `${key} -> ${observed}` }
    }
  }
  return handlers
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, ROLE)
  assert.match(entryId, ENTRY_PATTERN)
  assert.equal(typeof runTask, 'function', 'the host must provide runTask for the real Agent phase')

  const service = serviceOf(ctx, assert)
  const config = { ...INTEGRATION.config, categories: INTEGRATION.categories }
  const { runner } = await runnerFor(service, config)

  const toolLogA = []
  const toolLogB = []
  const reportName = `aegis-report-${randomUUID().slice(0, 8)}.txt`
  let orchestrationReport = ''
  let agentId = ''
  let stageReport = null

  const { requests, events } = await runTask({
    prompt:
      `You are reviewing the orchestration result. Marker: ${INTEGRATION.promptMarker}. ` +
      `Read the generated orchestration report and reply with exactly "${INTEGRATION.finalText}".`,
    responses: [
      {
        tool: 'bash',
        arguments: { description: 'read the AEGIS orchestration report', command: `cat ${reportName}` },
      },
      INTEGRATION.finalText,
    ],
    before: async (agent) => {
      agentId = agent.id

      // Real tool contract preflight against the driven Agent's own definitions.
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must return the real tool set')
      const bashDefinition = definitions.find((definition) => definition.name === 'bash')
      assert.ok(bashDefinition !== undefined, 'the driven Agent must be able to call the native bash tool')
      const parameters = bashDefinition.parameters
      assert.ok(parameters !== null && typeof parameters === 'object', 'bash parameters must be a JSON Schema object')
      assert.ok(parameters.properties !== null && typeof parameters.properties === 'object')
      assert.ok(parameters.properties.command !== undefined, 'bash must declare a `command` property')
      assert.ok(parameters.properties.description !== undefined, 'bash must declare a `description` property')
      assert.ok(Array.isArray(parameters.required), 'bash JSON Schema must declare a top-level required array')
      assert.ok(parameters.required.includes('command'), 'bash must require `command`')
      assert.ok(parameters.required.includes('description'), 'bash must require `description`')

      // Scenario A: the full 2-condition x (3+3+1+1) plan, every label produced
      // by a real bash execution whose stdout the executor feeds back.
      const executorsA = makeBashExecutors(ctx, agent, INTEGRATION.toolSpec, toolLogA, null)
      const fanoutA = await runner.run(INTEGRATION.text, executorsA, new AbortController().signal)
      assert.equal(fanoutA.ok, true, `integration fan-out must succeed: ${JSON.stringify(fanoutA)}`)
      assert.deepEqual(fanoutA.routed.map((entry) => entry.id), ['pulm', 'derm'])
      assert.equal(fanoutA.results.length, 2)
      for (const [categoryId, expected] of Object.entries(INTEGRATION.expected)) {
        const category = fanoutA.results.find((entry) => entry.categoryId === categoryId)
        assert.ok(category !== undefined)
        assertCategory(category, assert)
        for (const stage of STAGES) {
          const entry = findStage(fanoutA, categoryId, stage)
          assert.equal(entry.label, expected[stage], `${categoryId} ${stage} label`)
          assert.equal(entry.evidenceValid, true)
        }
      }
      assert.equal(toolLogA.length, 16, 'the full 2-condition x (3+3+1+1) plan must execute exactly 16 bash calls')
      assert.equal(new Set(toolLogA.map((entry) => entry.key)).size, 16, 'each stage/run must call bash exactly once')
      assert.ok(toolLogA.every((entry) => entry.callId.startsWith('aegis-')))
      assert.equal(
        new Set(toolLogA.map((entry) => entry.callId)).size,
        16,
        'every stage/run must issue its own tool call, not reuse one result',
      )

      const stageLine = (categoryId) => {
        const category = fanoutA.results.find((entry) => entry.categoryId === categoryId)
        const labels = Object.fromEntries(category.stages.map((entry) => [entry.stage, entry]))
        return [
          `${categoryId}:`,
          `detection=${labels.detection.label} (${labels.detection.counts[labels.detection.label]}/${INTEGRATION.config.runs})`,
          `grading=${labels.grading.label} (${labels.grading.counts[labels.grading.label]}/${INTEGRATION.config.runs})`,
          `attribution=${labels.attribution.label}`,
          `certainty=${labels.certainty.label}`,
        ].join(' ')
      }
      const verdict = `VERDICT: pulm=${findStage(fanoutA, 'pulm', 'detection').label}/${findStage(fanoutA, 'pulm', 'grading').label}, derm=${findStage(fanoutA, 'derm', 'detection').label}/${findStage(fanoutA, 'derm', 'grading').label}`
      assert.equal(verdict, INTEGRATION.verdictMarker, 'merged labels must match the fixture-derived verdict')

      // Scenario B: one real bash call exits non-zero. The condition must stop
      // at that stage and the dependent stages must not execute.
      const executorsB = makeBashExecutors(ctx, agent, INTEGRATION.toolSpec, toolLogB, INTEGRATION.failingScenario.failKey)
      const fanoutB = await runner.run(INTEGRATION.text, executorsB, new AbortController().signal)
      assert.equal(fanoutB.ok, false, 'a real tool failure must surface as a failed fan-out')
      const dermB = fanoutB.results.find((entry) => entry.categoryId === 'derm')
      assert.ok(dermB !== undefined)
      assert.equal(dermB.ok, false)
      assert.equal(dermB.failedStage, 'grading', 'the failing stage must be named')
      assert.match(String(dermB.error), /tool-exit-3/, 'the real bash failure must reach the stage error')
      assert.deepEqual(
        dermB.stages.map((entry) => entry.stage),
        ['detection'],
        'stages after the failure must not be recorded as completed',
      )
      const pulmB = fanoutB.results.find((entry) => entry.categoryId === 'pulm')
      assert.ok(pulmB !== undefined)
      assertCategory(pulmB, assert)
      const toolKeysB = toolLogB.map((entry) => entry.key)
      assert.equal(toolKeysB.length, 13, 'scenario B must execute 8 pulm calls plus 3 derm detection plus 2 derm grading calls')
      assert.ok(!toolKeysB.includes('derm:attribution'), 'the failing condition must not execute attribution')
      assert.ok(!toolKeysB.includes('derm:certainty'), 'the failing condition must not execute certainty')
      assert.equal(toolLogB.filter((entry) => entry.failed === true).length, 1, 'exactly one real bash call fails')

      orchestrationReport = [
        INTEGRATION.reportMarker,
        `input: ${INTEGRATION.text}`,
        'routed: pulm, derm',
        stageLine('pulm'),
        stageLine('derm'),
        `scenario-a real bash calls: ${toolLogA.length}`,
        verdict,
        `${INTEGRATION.failingScenario.stopMarker}; scenario-b real bash calls: ${toolLogB.length}`,
      ].join('\n')

      // Hand the mechanism output to the driven turn as model-facing context.
      agent.inject({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: orchestrationReport }],
        source: { kind: 'user' },
      })

      // Persist it too, so a real bash tool result (not our own write) carries
      // it back into the next model request.
      writeFileSync(join(agent.session.header.cwd, reportName), `${orchestrationReport}\n`, 'utf8')
    },
    after: async (agent, result) => {
      agentId = agent.id
      assert.ok(orchestrationReport.length > 0, 'the orchestration report must be built before the model requests')
      assert.equal(result.requests.length, 2, 'exactly two deterministic model requests are expected')
      const first = requestText(result.requests[0])
      assert.ok(first.includes(INTEGRATION.reportMarker), 'the orchestration report must reach the first model request')
      assert.ok(first.includes(INTEGRATION.promptMarker), 'the task prompt must remain in the same request')
      assert.ok(first.includes(INTEGRATION.verdictMarker), 'merged stage labels must reach the real model request')
      assert.ok(first.includes(INTEGRATION.failingScenario.stopMarker), 'the stop decision must reach the model request')

      const second = requestText(result.requests[1])
      assert.ok(
        second.includes(INTEGRATION.verdictMarker),
        'the report read back through the real bash tool result must reach the second model request',
      )
      assert.ok(second.includes(INTEGRATION.failingScenario.stopMarker))

      const ended = result.events.find((event) => event.type === 'turn/end')
      assert.ok(ended !== undefined, 'the driven turn must end')
      assert.equal(ended.data.reason.kind, 'completed')
      const assistant = [...result.events].reverse().find((event) => event.type === 'assistant/message')
      assert.ok(assistant !== undefined, 'the driven turn must produce an assistant message')
      assert.equal(textOf(assistant.data.message.content), INTEGRATION.finalText)

      stageReport = { reportName, reportBytes: orchestrationReport.length, toolCallsA: toolLogA.length, toolCallsB: toolLogB.length }
    },
  })

  assert.ok(Array.isArray(requests) && requests.length > 0)
  assert.ok(Array.isArray(events) && events.length > 0, 'runTask must return the real session events')
  assert.ok(stageReport !== null, 'the driven turn must have run the before/after hooks')
  assert.ok(typeof agentId === 'string' && agentId.length > 0)

  // Native session replay after the agent was disposed by runTask.
  assert.ok(ctx.sessionQuery !== undefined && typeof ctx.sessionQuery.readSession === 'function', 'host must expose ctx.sessionQuery.readSession')
  const snapshot = await ctx.sessionQuery.readSession(agentId)
  const replay = snapshot !== null && typeof snapshot === 'object' && Array.isArray(snapshot.events) ? snapshot.events : []
  assert.ok(replay.length > 0, 'the persisted session log must be readable through ctx.sessionQuery.readSession')

  const replayEnd = replay.find((event) => event.type === 'turn/end')
  assert.ok(replayEnd !== undefined, 'the persisted log must contain the completed turn boundary')
  assert.equal(replayEnd.data.reason.kind, 'completed')

  const replayUser = replay.filter((event) => event.type === 'user/message').map((event) => textOf(event.data.content))
  assert.ok(replayUser.some((text) => text.includes(INTEGRATION.reportMarker)), 'the orchestration report must persist as a user/message')
  assert.ok(replayUser.some((text) => text.includes(INTEGRATION.promptMarker)), 'the task prompt must persist as a user/message')
  assert.ok(
    replayUser.some((text) => text.includes(INTEGRATION.failingScenario.stopMarker)),
    'the persisted report must contain the stop decision',
  )

  const replayAssistant = [...replay].reverse().find((event) => event.type === 'assistant/message')
  assert.ok(replayAssistant !== undefined, 'the persisted log must contain the assistant answer')
  assert.equal(textOf(replayAssistant.data.message.content), INTEGRATION.finalText)

  const callEvents = replay.filter((event) => event.type === 'tool/call')
  assert.ok(callEvents.length >= 1, 'the persisted log must contain the model-issued tool call')
  const bashCall = callEvents.find((event) => JSON.stringify(event.data).includes(stageReport.reportName))
  assert.ok(bashCall !== undefined, 'the model-issued bash call must be persisted in the session log')
  const callId = bashCall.data.callId ?? bashCall.data.id ?? bashCall.data.call?.id
  assert.ok(typeof callId === 'string' && callId.length > 0, 'the persisted tool call must carry its association id')
  const resultEvent = replay.find(
    (event) => event.type === 'tool/result' && (event.data.callId === callId || event.data.message?.toolCallId === callId),
  )
  assert.ok(resultEvent !== undefined, 'the bash call must be paired with its tool/result event')
  const resultText = textOf(resultEvent.data.message?.content ?? resultEvent.data.content)
  assert.ok(resultText.includes(INTEGRATION.verdictMarker), 'the real bash result body must carry the orchestration verdict')
}