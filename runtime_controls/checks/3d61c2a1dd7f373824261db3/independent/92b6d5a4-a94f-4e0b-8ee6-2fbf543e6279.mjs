// Independent acceptance check for the Kosmos discovery-loop entry.
// Phase 1 (runtimeCheck) drives the published world-model service and the
// native AgentFactory replacement on the real host context.
// Phase 2 (integrationCheck) drives the published orchestration through real
// deterministic DSH agent turns and reads the sessions back with
// ctx.sessionQuery.readSession, so the native session/replay contract is
// checked against stored events rather than against interface presence.
//
// The check must not import the plugin implementation, must not hardcode the
// entry hash, and must not fabricate model requests.

const PREFIX = 'kosmos-discovery-loop'
const SERVICE_NAME = `${PREFIX}:loop`
const SERVICE_FNS = [
  'createWorldModel',
  'planTasks',
  'summarizeOutput',
  'recordTaskResult',
  'evaluateTermination',
  'buildReport',
  'runCycle',
]
const AGENT_FNS = ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']
const INBOX_FNS = ['append', 'clear', 'prepend', 'remove', 'replace', 'splice']
const SEED_KINDS = ['literature', 'analysis']
const SEED_KEYS = ['lit:background', 'ana:explore']
const STOP_MAX_CYCLES = 'max-cycles'
const STOP_NO_NEW_TASKS = 'no-new-tasks'
const DETERMINISTIC_MODEL = 'deterministic-integration'

/** Contract constants shared with the fixture preflight. */
export const CONTRACT = {
  prefix: PREFIX,
  serviceName: SERVICE_NAME,
  seedKinds: SEED_KINDS,
  seedKeys: SEED_KEYS,
  stopReasons: [STOP_MAX_CYCLES, STOP_NO_NEW_TASKS],
  reportHeader: '# Discovery report',
}

/**
 * Fixture data used by the independent preflight. It encodes only expectations
 * that the preflight recomputes from first principles; it never imports the
 * plugin or a fake context.
 */
export const fixtures = {
  version: 1,
  objective: 'K22 EGFR resistance discovery',
  dataset: 'egfr_k22.csv',
  caps: {maxTasksPerCycle: 2, maxCycles: 2},
  cases: [
    {
      name: 'seed-plan-and-cap',
      kind: 'satisfiable',
      include: ['two-seed-plan', 'max-tasks-cap', 'queue-enqueue'],
      exclude: ['follow-up-before-summary'],
      expected: {plannedSeeds: 2, enqueuedSeeds: 2, cappedPlan: 1, cycleAfterPlan: 0},
    },
    {
      name: 'follow-up-plan-after-summaries',
      kind: 'satisfiable',
      include: ['follow-up-derivation', 'max-tasks-cap'],
      exclude: ['empty-cycle-termination'],
      expected: {summaries: 2, followUpCandidates: 4, plannedFollowUps: 2, tasksTotal: 4},
    },
    {
      name: 'two-cycle-orchestration',
      kind: 'satisfiable',
      include: ['max-cycles-termination', 'cycle-write-back', 'report-citations'],
      exclude: ['no-new-tasks-through-runCycle'],
      expected: {cycle1Tasks: 2, cycle1Findings: 2, cycle2Tasks: 4, cycle2Findings: 4, citations: 4, stopReason: STOP_MAX_CYCLES},
    },
    {
      name: 'empty-model-output',
      kind: 'counterexample',
      include: ['empty-finding-skipped', 'citation-still-appended'],
      exclude: ['finding-for-empty-text'],
      expected: {findings: 0, citations: 2, summariesWithEmptyText: 2},
    },
    {
      name: 'summary-truncation',
      kind: 'satisfiable',
      include: ['truncation-length', 'ellipsis-marker'],
      exclude: ['silent-unmarked-truncation'],
      expected: {limit: 600, inputLength: 700, outputLength: 600, lastChar: '…'},
    },
    {
      name: 'invalid-config-rejection',
      kind: 'counterexample',
      include: ['typeerror-objective', 'typeerror-dataset', 'typeerror-max-cycles', 'typeerror-limit'],
      exclude: ['accepting-invalid-config'],
      expected: {errors: 4},
    },
    {
      name: 'termination-boundaries',
      kind: 'satisfiable',
      include: ['empty-cycle-threshold', 'stored-stop-reason'],
      exclude: ['premature-termination'],
      expected: {emptyCyclesToStop: 2, maxEmptyCyclesZeroStops: true},
    },
  ],
  expectations: {
    preCalibration: {
      seeds: SEED_KINDS.length,
      followUpsPerSummary: 2,
      truncationEllipsisWidth: 1,
    },
    postCalibration: {
      cycle1Findings: 2,
      cycle2Findings: 4,
      totalCitations: 4,
    },
    locked: {
      stopReasonAtMaxCycles: STOP_MAX_CYCLES,
      stopReasonAtEmptyCycles: STOP_NO_NEW_TASKS,
      reportHeader: '# Discovery report',
      seedKeys: SEED_KEYS,
      serviceName: SERVICE_NAME,
    },
  },
}

// ---------------------------------------------------------------------------
// Small pure helpers (no host, no plugin import)
// ---------------------------------------------------------------------------

function textOf(message) {
  if (typeof message === 'string') return message
  if (message === null || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function lastEvent(events, type) {
  const matched = events.filter((event) => event && event.type === type)
  return matched.length === 0 ? undefined : matched[matched.length - 1]
}

function countEvents(events, type) {
  let total = 0
  for (const event of events) {
    if (event && event.type === type) total += 1
  }
  return total
}

function lastUserText(messages) {
  return messages
    .filter((message) => message && message.role === 'user')
    .map((message) => textOf(message))
    .join('\n')
}

function assistantTextOf(event) {
  if (!event || !event.data) return ''
  return textOf(event.data.message)
}

function nativeReplayProblem(record) {
  const {snapshot, events} = record
  if (!snapshot || !Array.isArray(snapshot.events)) return 'ctx.sessionQuery.readSession did not return a session log'
  if (snapshot.session === undefined || snapshot.session === null) return 'readSession did not return the native session header'
  if (snapshot.session.cwd !== process.cwd()) {
    return 'native session header cwd does not match the real working directory'
  }
  let decoded
  try {
    decoded = JSON.parse(JSON.stringify(snapshot.events))
  } catch (error) {
    return `stored session events are not JSON-serializable: ${String(error)}`
  }
  if (JSON.stringify(decoded) !== JSON.stringify(snapshot.events)) return 'stored session events do not round-trip through JSON losslessly'
  const headerEvents = snapshot.events.filter((event) => event && event.type === 'request/header')
  if (headerEvents.length === 0) {
    return 'no native request/header event: a replayed session cannot reconstruct the request that produced the assistant message'
  }
  if (headerEvents.length > 1) return `${headerEvents.length} request/header events for a single model request`
  const headerEvent = headerEvents[0]
  if (!headerEvent.data || typeof headerEvent.data !== 'object') return 'request/header event has no native payload'
  if (!['initial', 'resume', 'change', 'series'].includes(headerEvent.data.reason)) {
    return `request/header reason is not a native epoch reason: ${JSON.stringify(headerEvent.data.reason)}`
  }
  const header = headerEvent.data.header
  if (!header || typeof header !== 'object' || !header.config || typeof header.config !== 'object') {
    return 'request/header.data.header is not a native EpochHeader'
  }
  if (header.config.model !== DETERMINISTIC_MODEL) return `request header model is ${JSON.stringify(header.config.model)} instead of the request route`
  if (typeof header.config.provider !== 'string' || !/^entry-check-/.test(header.config.provider)) {
    return `request header provider is ${JSON.stringify(header.config.provider)} instead of the request route`
  }
  if (header.tools !== undefined && header.tools.length !== 0) return 'request header claims tool schemas although the loop sends none'
  const assistantIndex = snapshot.events.findIndex((event) => event && event.type === 'assistant/message')
  const headerIndex = snapshot.events.indexOf(headerEvent)
  if (assistantIndex < 0 || headerIndex < 0 || headerIndex > assistantIndex) {
    return 'request/header was not appended before the assistant message it describes'
  }
  const assistant = lastEvent(events, 'assistant/message')
  if (assistant === undefined) return 'no assistant/message event in the turn log'
  return null
}

// ---------------------------------------------------------------------------
// runtimeCheck: published service + native AgentFactory replacement
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'this entry replaces the native agent loop, so its harness role must be orchestration')
  assert.equal(typeof entryId, 'string', 'the host must pass the reviewed entry id')
  assert(entryId.startsWith('dsh-plugin:'), 'entryId must identify a catalog plugin entry')
  assert.equal(typeof ctx.reflect.get, 'function', 'runtime check needs the real DSH service reflector')
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'the loop requires ctx.systemPrompt.assemble')
  assert.equal(typeof ctx.llm.stream, 'function', 'the loop requires ctx.llm.stream')

  const loop = ctx.reflect.get(SERVICE_NAME)
  assert(loop !== undefined && loop !== null && typeof loop === 'object', `the plugin must publish the "${SERVICE_NAME}" service on the real host context`)
  for (const fn of SERVICE_FNS) {
    assert.equal(typeof loop[fn], 'function', `the published "${SERVICE_NAME}" service must expose ${fn}()`)
  }

  // -- world model creation: documented shape, defaults, rejected input ------
  const w0 = loop.createWorldModel({objective: fixtures.objective, dataset: fixtures.dataset})
  assert.equal(w0.version, 1, 'world model version must be 1')
  assert.equal(w0.objective, fixtures.objective, 'world model keeps the trimmed objective')
  assert.equal(w0.dataset, fixtures.dataset, 'world model keeps the trimmed dataset')
  assert.equal(w0.maxTasksPerCycle, 10, 'default per-cycle task cap is 10')
  assert.equal(w0.maxCycles, 20, 'default cycle cap is 20')
  assert.equal(w0.cycle, 0, 'a new world model starts at cycle 0')
  assert.equal(w0.emptyCycles, 0, 'a new world model starts with zero empty cycles')
  assert.equal(w0.done, false, 'a new world model is not terminated')
  assert.equal(w0.stopReason, null, 'a new world model has no stop reason')
  assert.deepEqual(w0.tasks, [], 'the task queue starts empty')
  assert.deepEqual(w0.summaries, [], 'summaries start empty')
  assert.deepEqual(w0.findings, [], 'findings start empty')
  assert.deepEqual(w0.citations, [], 'citations start empty')
  assert.throws(() => loop.createWorldModel({objective: '   '}), TypeError, 'an empty objective must be rejected')
  assert.throws(() => loop.createWorldModel({objective: 'x', dataset: 42}), TypeError, 'a non-string dataset must be rejected')
  assert.throws(() => loop.createWorldModel({objective: 'x', maxCycles: 0}), TypeError, 'a non-positive cycle cap must be rejected')

  // -- deterministic planning and the max-tasks boundary ---------------------
  const planned = loop.planTasks(w0)
  assert.equal(planned.length, 2, 'the first plan must produce the two seed tasks')
  assert.deepEqual(planned.map((task) => task.kind).sort(), [...SEED_KINDS].sort(), 'seed tasks cover literature and analysis')
  assert.deepEqual(planned.map((task) => task.key).sort(), [...SEED_KEYS].sort(), 'seed tasks use the documented stable keys')
  for (const task of planned) {
    assert(task.id.startsWith(`${PREFIX}-task-`), 'planned tasks carry a loop-owned id prefix')
    assert.equal(task.status, 'pending', 'planned tasks are enqueued as pending')
    assert.equal(task.cycle, 1, 'planned tasks belong to the next cycle')
    assert(typeof task.prompt === 'string' && task.prompt.includes(fixtures.objective), 'task prompts stay aligned with the objective')
  }
  const analysisTask = planned.find((task) => task.kind === 'analysis')
  assert(analysisTask.prompt.includes(fixtures.dataset), 'the analysis task carries the dataset description')
  assert.equal(w0.tasks.length, 2, 'planning enqueues the planned tasks on the published world model')
  assert.equal(w0.cycle, 0, 'planning does not advance the cycle counter')
  const capped = loop.planTasks(loop.createWorldModel({objective: 'cap', maxTasksPerCycle: 1}))
  assert.equal(capped.length, 1, 'maxTasksPerCycle caps the dispatched plan')
  assert.equal(capped[0].kind, 'literature', 'the cap keeps the first aligned task')
  assert.equal(loop.planTasks(loop.createWorldModel({objective: 'cap'})).length, 2, 'the documented default plan stays at two seeds')

  // -- bounded, whitespace-collapsed summaries with an explicit marker ------
  assert.equal(loop.summarizeOutput('  alpha  beta\n gamma  '), 'alpha beta gamma', 'summaries collapse whitespace')
  assert.equal(loop.summarizeOutput('short', 10), 'short', 'summaries below the limit are kept whole')
  assert.equal(loop.summarizeOutput('x'.repeat(700)).length, 600, 'long summaries are bounded by the default limit')
  assert.equal(loop.summarizeOutput('x'.repeat(700)).slice(-1), '…', 'truncated summaries carry an ellipsis marker')
  assert.equal(loop.summarizeOutput('1234567890', 5), '1234…', 'truncation keeps limit-1 characters plus the marker')
  assert.throws(() => loop.summarizeOutput(42), TypeError, 'summaries must be strings')
  assert.throws(() => loop.summarizeOutput('x', 0), TypeError, 'the summary limit must be positive')

  // -- immutable write-back: summaries, findings, citations ------------------
  const w1 = loop.recordTaskResult(w0, analysisTask, 'Found   association\n between EGFR and resistance', {limit: 24})
  assert.notEqual(w1, w0, 'write-back returns a new world model')
  assert.equal(w0.summaries.length, 0, 'write-back does not mutate the previous model summaries')
  assert.equal(w0.findings.length, 0, 'write-back does not mutate the previous model findings')
  assert.equal(w0.tasks.find((task) => task.id === analysisTask.id).status, 'pending', 'write-back does not mutate the previous task queue')
  assert.equal(w1.tasks.find((task) => task.id === analysisTask.id).status, 'done', 'write-back marks the recorded task done')
  assert.equal(w1.summaries.length, 1, 'write-back records one summary')
  assert.equal(w1.summaries[0].taskId, analysisTask.id, 'the summary is keyed by task id')
  assert.equal(w1.summaries[0].kind, 'analysis', 'the summary keeps the task kind')
  assert.equal(w1.summaries[0].key, analysisTask.key, 'the summary keeps the task key')
  assert.equal(w1.summaries[0].text.length, 24, 'the recorded summary obeys the limit')
  assert(w1.summaries[0].text.endsWith('…'), 'the recorded summary keeps the truncation marker')
  assert.equal(w1.summaries[0].text.slice(0, 23), 'Found association betwe', 'the recorded summary keeps the first limit-1 collapsed characters')
  assert.equal(w1.findings.length, 1, 'a non-empty summary becomes one finding')
  assert.equal(w1.findings[0].text, w1.summaries[0].text, 'the finding reuses the bounded summary text')
  assert.equal(w1.citations.length, 1, 'every recorded result adds one citation')
  assert.equal(w1.citations[0].ref, `${PREFIX}:analysis:${analysisTask.key}`, 'citations use the published loop namespace')
  const emptyRecord = loop.recordTaskResult(loop.createWorldModel({objective: 'empty'}), {id: 't-empty', kind: 'literature', key: 'lit:background'}, '   ')
  assert.equal(emptyRecord.summaries.length, 1, 'even an empty model output is recorded as a summary')
  assert.equal(emptyRecord.summaries[0].text, '', 'an empty output is stored as an empty summary')
  assert.equal(emptyRecord.findings.length, 0, 'an empty output must not fabricate a finding')
  assert.equal(emptyRecord.citations.length, 1, 'the citation is still recorded for auditability')
  assert.equal(emptyRecord.tasks.length, 0, 'recording an unknown task cannot invent a queue entry')

  // -- termination boundaries: cap, consecutive empty cycles, stored reason --
  assert.deepEqual(loop.evaluateTermination(w0), {done: false, stopReason: null}, 'a fresh model does not terminate')
  assert.deepEqual(loop.evaluateTermination({...w0, cycle: w0.maxCycles}), {done: true, stopReason: STOP_MAX_CYCLES}, 'the cycle cap terminates the loop')
  assert.deepEqual(loop.evaluateTermination({...w0, emptyCycles: 2}), {done: true, stopReason: STOP_NO_NEW_TASKS}, 'consecutive empty cycles terminate the loop')
  assert.deepEqual(loop.evaluateTermination({...w0, emptyCycles: 1}), {done: false, stopReason: null}, 'one empty cycle does not terminate the loop')
  assert.deepEqual(loop.evaluateTermination(w0, {maxEmptyCycles: 0}), {done: true, stopReason: STOP_NO_NEW_TASKS}, 'a zero empty-cycle budget terminates immediately')
  assert.deepEqual(loop.evaluateTermination({...w0, done: true, stopReason: STOP_MAX_CYCLES}), {done: true, stopReason: STOP_MAX_CYCLES}, 'a stored stop reason wins over further checks')
  assert.throws(() => loop.evaluateTermination(w0, {maxEmptyCycles: -1}), TypeError, 'negative empty-cycle budgets are rejected')
  assert.throws(() => loop.evaluateTermination(w0, {maxEmptyCycles: 1.5}), TypeError, 'fractional empty-cycle budgets are rejected')

  // -- cited report, including the no-findings case --------------------------
  const report = loop.buildReport(w1)
  assert.match(report, /^# Discovery report/, 'the report starts with its documented heading')
  assert.match(report, /Objective: K22 EGFR resistance discovery/, 'the report states the objective')
  assert.match(report, /Dataset: egfr_k22\.csv/, 'the report states the dataset when provided')
  assert.match(report, /Cycles run: 0/, 'the report states how many cycles ran')
  assert.match(report, /Stop reason: incomplete/, 'an unfinished model is reported as incomplete')
  assert.match(report, new RegExp(`\\(source: ${PREFIX}:analysis:${analysisTask.key}\\)`), 'findings are cited with their source reference')
  assert.match(report, /- \[analysis\]/, 'findings keep their task kind')
  const emptyReport = loop.buildReport(loop.createWorldModel({objective: 'no findings'}))
  assert.match(emptyReport, /\(no findings recorded\)/, 'a report without findings says so explicitly')
  assert.equal(/Dataset:/.test(emptyReport), false, 'an absent dataset is not invented in the report')

  // -- follow-up derivation documented by the loop ---------------------------
  let followSource = loop.createWorldModel({objective: 'follow-up objective'})
  const followTasks = loop.planTasks(followSource)
  for (const task of followTasks) followSource = loop.recordTaskResult(followSource, task, `finding for ${task.kind}`, {limit: 40})
  const followUps = loop.planTasks(followSource)
  assert.equal(followUps.length, 4, 'each recorded finding yields one literature and one analysis follow-up')
  assert.deepEqual(
    followUps.map((task) => task.key).sort(),
    followTasks.flatMap((task) => [`ana:follow:${task.id}`, `lit:follow:${task.id}`]).sort(),
    'follow-up keys derive from the recorded task ids',
  )
  let cappedSource = loop.createWorldModel({objective: 'follow-up cap'})
  const cappedSeeds = loop.planTasks(cappedSource)
  for (const task of cappedSeeds) cappedSource = loop.recordTaskResult(cappedSource, task, `finding for ${task.kind}`)
  const cappedFollowUps = loop.planTasks(cappedSource, {maxTasks: 3})
  assert.equal(cappedFollowUps.length, 3, 'follow-up planning still honours the per-cycle cap')

  // -- published runCycle orchestration (deterministic injected runner) ------
  const dispatch = []
  const cycleModel = loop.createWorldModel({objective: 'cycle objective', dataset: 'cycle.csv', maxTasksPerCycle: 1, maxCycles: 1})
  const cycled = await loop.runCycle(cycleModel, {
    runTask: async (task) => {
      dispatch.push(task)
      return `dispatched ${task.kind} finding`
    },
  })
  assert.equal(dispatch.length, 1, 'runCycle dispatches the planned tasks')
  assert.equal(cycled.cycle, 1, 'runCycle advances the cycle counter')
  assert.equal(cycled.tasks.length, 1, 'runCycle keeps the enqueued plan on the world model')
  assert.equal(cycled.tasks[0].status, 'done', 'runCycle marks dispatched tasks done')
  assert.equal(cycled.summaries.length, 1, 'runCycle writes the task output back as a summary')
  assert.equal(cycled.summaries[0].text, 'dispatched literature finding', 'runCycle records the runner output')
  assert.equal(cycled.findings.length, 1, 'runCycle turns the output into a finding')
  assert.equal(cycled.citations.length, 1, 'runCycle records the citation')
  assert.equal(cycled.done, true, 'runCycle applies the termination policy')
  assert.equal(cycled.stopReason, STOP_MAX_CYCLES, 'the first cycle at the cap stops with max-cycles')
  assert.match(loop.buildReport(cycled), new RegExp(`\\(source: ${PREFIX}:literature:lit:background\\)`), 'the cycle report keeps citation back-references')

  const emptyCycleModel = loop.createWorldModel({objective: 'empty outputs', maxTasksPerCycle: 2, maxCycles: 3})
  const emptyCycle = await loop.runCycle(emptyCycleModel, {runTask: async () => '   '})
  assert.equal(emptyCycle.summaries.length, 2, 'empty outputs are still recorded as summaries')
  assert.equal(emptyCycle.findings.length, 0, 'empty outputs produce no findings')
  assert.equal(emptyCycle.citations.length, 2, 'empty outputs still produce citations')
  assert.equal(emptyCycle.done, false, 'a cycle with outputs present does not terminate early')

  // -- native AgentFactory replacement: real agent handle --------------------
  assert.equal(typeof ctx.agents.create, 'function', 'the factory replacement must keep native ctx.agents.create available')
  const sessionId = `kosmos-runtime-${process.pid}-${Date.now()}`
  const handle = await ctx.agents.create({sessionId, meta: {cwd: process.cwd()}})
  assert(handle !== undefined && handle !== null && handle.agent !== undefined, 'ctx.agents.create must return a native handle')
  assert.equal(typeof handle.dispose, 'function', 'the native handle must expose dispose()')
  const agent = handle.agent
  assert.equal(agent.id, sessionId, 'the replacement agent keeps the native session id')
  assert.equal(agent.session.id, sessionId, 'the replacement agent wraps the native session')
  assert.equal(typeof agent.session.append, 'function', 'the replacement agent appends native session events')
  assert.equal(agent.session.header.cwd, process.cwd(), 'the replacement agent keeps the real working directory')
  assert(agent.ctx !== undefined && agent.ctx !== null && typeof agent.ctx === 'object', 'the replacement agent keeps the host context')
  assert.equal(typeof agent.options, 'object', 'the replacement agent exposes its creation options')
  assert.equal(typeof agent.model.current, 'function', 'the replacement agent exposes model.current()')
  assert.equal(typeof agent.model.select, 'function', 'the replacement agent exposes model.select()')
  assert(Array.isArray(agent.inbox.nextTurn), 'the replacement agent exposes a native next-turn inbox')
  assert(Array.isArray(agent.inbox.nextStep), 'the replacement agent exposes a native next-step inbox')
  for (const fn of INBOX_FNS) assert.equal(typeof agent.inbox[fn], 'function', `the native inbox must expose ${fn}()`)
  for (const fn of AGENT_FNS) assert.equal(typeof agent[fn], 'function', `the replacement agent must expose ${fn}()`)
  assert(Array.isArray(agent.session.snapshotEvents()), 'the native session log is readable before the first turn')
  assert.equal(await agent.runMaintenance(async () => 'kosmos-maintenance-sentinel'), 'kosmos-maintenance-sentinel', 'runMaintenance must run the task and return its result')

  // -- documented failure path: turn without a model route -------------------
  agent.followup({
    id: `msg-${Date.now()}`,
    role: 'user',
    content: [{type: 'text', text: 'K22 runtime turn without a configured route'}],
    source: {kind: 'user'},
  })
  await agent.whenIdle()
  const events = agent.session.snapshotEvents()
  const end = lastEvent(events, 'turn/end')
  assert(end !== undefined, 'a turn without a route must still close natively')
  assert.equal(end.data.reason.kind, 'error', 'a turn without a route ends as an error')
  assert.equal(end.data.reason.error.code, 'MODEL_ROUTE_MISSING', 'a turn without a route reports MODEL_ROUTE_MISSING')
  assert.equal(countEvents(events, 'assistant/message'), 0, 'a route-less turn must not fabricate an assistant message')
  assert.equal(countEvents(events, 'request/header'), 0, 'a route-less turn must not fabricate a model request')

  // -- dispose detaches orchestration ---------------------------------------
  const beforeDispose = agent.session.snapshotEvents().length
  await handle.dispose()
  await handle.dispose()
  let lateInputRejected = false
  try {
    agent.followup({
      id: `msg-${Date.now()}-late`,
      role: 'user',
      content: [{type: 'text', text: 'message after dispose'}],
      source: {kind: 'user'},
    })
    await new Promise((resolve) => setTimeout(resolve, 100))
  } catch {
    lateInputRejected = true
  }
  assert.equal(lateInputRejected, true, 'a disposed replacement agent must reject new orchestration input instead of writing to detached storage')
  assert.equal(agent.session.snapshotEvents().length, beforeDispose, 'a disposed replacement agent must not open new orchestration turns')
}

// ---------------------------------------------------------------------------
// integrationCheck: real turns, real sessions, native replay
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration', 'integration must verify the orchestration role')
  assert.equal(typeof entryId, 'string', 'the host must pass the reviewed entry id')
  assert.equal(typeof runTask, 'function', 'integration must drive real DSH agent turns through runTask')
  assert.equal(typeof ctx.agents.create, 'function', 'integration must create agents through the real registry')
  assert.equal(typeof ctx.agents.setFactory, 'function', 'integration must observe the factory replacement on the real registry')
  assert.equal(typeof ctx.sessionQuery.readSession, 'function', 'integration must read real session logs with ctx.sessionQuery.readSession')

  const loop = ctx.reflect.get(SERVICE_NAME)
  assert(loop !== undefined && loop !== null && typeof loop === 'object', `the plugin must publish the "${SERVICE_NAME}" service on the real host context`)
  assert.equal(typeof loop.runCycle, 'function', 'integration drives the published orchestration through runCycle()')

  const records = []
  const replayProblems = []

  const runPlannedTurn = async (prompt, response) => {
    const record = {prompt, response, sessionId: null, requests: [], events: [], snapshot: null}
    records.push(record)
    await runTask({
      prompt,
      responses: [response],
      before: (agent) => {
        record.sessionId = agent.id
        record.agent = agent
      },
      after: async (agent, result) => {
        record.sessionId = agent.id
        record.requests = result.requests
        record.events = result.events
        record.snapshot = await ctx.sessionQuery.readSession(agent.id)
      },
    })
    return record
  }

  const assertTurnBehavior = (record, promptNeedle, assistantNeedle) => {
    assert.equal(record.requests.length, 1, 'a planned loop turn must issue exactly one model request')
    const request = record.requests[0]
    assert(Array.isArray(request.tools) && request.tools.length === 0, 'the discovery loop must not expose tool schemas on its turns')
    assert.match(lastUserText(request.messages), promptNeedle, 'the model request must carry the planned task input')
    const system = request.messages.find((message) => message && message.role === 'system')
    assert(system !== undefined && textOf(system).trim().length > 0, 'the request must carry prompt text assembled by the host system-prompt service')
    for (const type of ['turn/start', 'step/start', 'system/message', 'user/message', 'assistant/message', 'step/end', 'turn/end']) {
      assert.equal(countEvents(record.events, type), 1, `a planned loop turn must append exactly one native ${type} event`)
    }
    assert.equal(countEvents(record.events, 'tool/call'), 0, 'the discovery loop executes no tool calls')
    assert.equal(lastEvent(record.events, 'turn/end').data.reason.kind, 'completed', 'a planned loop turn completes natively')
    assert.equal(assistantTextOf(lastEvent(record.events, 'assistant/message')), record.response, 'the deterministic model output is recorded losslessly')
    assert.match(assistantTextOf(lastEvent(record.events, 'assistant/message')), assistantNeedle, 'the recorded assistant message keeps the finding')
    const userEvent = lastEvent(record.events, 'user/message')
    assert.equal(userEvent.data.source.kind, 'user', 'the planned task enters the session as a user message')
    const systemEvent = lastEvent(record.events, 'system/message')
    assert.equal(systemEvent.data.message.source.kind, 'system-prompt', 'the system message records its host prompt source')
    const problem = nativeReplayProblem(record)
    if (problem !== null) replayProblems.push(`${record.sessionId}: ${problem}`)
  }

  // -- one real plugin-factory turn, read back through the native session -----
  const firstPrompt = 'Kosmos task literature: survey EGFR T790M resistance mechanisms'
  const firstResponse = 'Evidence: T790M lowers inhibitor binding (source: kosmos-discovery-loop:literature:lit:background).'
  const first = await runPlannedTurn(firstPrompt, firstResponse)
  assert(first.sessionId !== null && typeof first.sessionId === 'string', 'the real turn must report its native session id')
  assertTurnBehavior(first, /Kosmos task literature/, /T790M/)

  // -- orchestration through the published service and real agent turns ------
  const dispatched = []
  const cycleRecord = async (task) => {
    const record = await runPlannedTurn(
      `[Kosmos ${task.kind}] ${task.prompt}`,
      `deterministic ${task.kind} finding for ${task.key} (source: ${PREFIX}:${task.kind}:${task.key})`,
    )
    dispatched.push({task, record})
    return assistantTextOf(lastEvent(record.events, 'assistant/message'))
  }

  const model0 = loop.createWorldModel({
    objective: 'Kosmos K22 integration objective',
    dataset: 'k22-mutations.csv',
    maxTasksPerCycle: fixtures.caps.maxTasksPerCycle,
    maxCycles: fixtures.caps.maxCycles,
  })
  const cycle1 = await loop.runCycle(model0, {runTask: (task) => cycleRecord(task)})
  assert.equal(cycle1.cycle, 1, 'the first orchestration cycle runs')
  assert.equal(cycle1.tasks.length, 2, 'the first cycle enqueues its aligned plan')
  assert(cycle1.tasks.every((task) => task.status === 'done'), 'the first cycle records every dispatched task as done')
  assert.equal(cycle1.summaries.length, 2, 'the first cycle writes every model output back')
  assert.equal(cycle1.findings.length, 2, 'the first cycle turns both outputs into findings')
  assert.equal(cycle1.citations.length, 2, 'the first cycle cites both findings')
  assert(cycle1.citations.every((citation) => citation.ref.startsWith(`${PREFIX}:`)), 'cycle citations use the loop namespace')
  assert.equal(cycle1.done, false, 'the loop keeps running below its cycle cap')
  assert.equal(cycle1.stopReason, null, 'a running loop has no stop reason')
  assert.equal(dispatched.length, 2, 'the first cycle dispatched exactly the planned tasks')
  assert(dispatched.every(({record, task}) => record.requests.length === 1 && lastUserText(record.requests[0].messages).includes(task.prompt)), 'each dispatched task drove a real model request with its own task text')

  const cycle2 = await loop.runCycle(cycle1, {runTask: (task) => cycleRecord(task)})
  assert.equal(cycle2.cycle, 2, 'the second orchestration cycle runs')
  assert.equal(dispatched.length, 4, 'the second cycle dispatches follow-up tasks')
  assert.equal(dispatched.filter(({task}) => /^(lit|ana):follow:/.test(task.key)).length, 2, 'the second cycle dispatches tasks derived from earlier findings')
  assert.equal(cycle2.tasks.length, 4, 'the world model accumulates the whole task queue')
  assert(cycle2.tasks.every((task) => task.status === 'done'), 'every queued task is recorded as done')
  assert.equal(cycle2.summaries.length, 4, 'every cycle output is written back')
  assert.equal(cycle2.findings.length, 4, 'every non-empty output becomes a finding')
  assert.equal(cycle2.citations.length, 4, 'every finding keeps its citation')
  assert.equal(cycle2.done, true, 'the loop stops at its configured cycle cap')
  assert.equal(cycle2.stopReason, STOP_MAX_CYCLES, 'the cycle cap is the recorded stop reason')

  const report = loop.buildReport(cycle2)
  assert.match(report, /^# Discovery report/, 'the final report keeps its documented heading')
  assert.match(report, /Objective: Kosmos K22 integration objective/, 'the report keeps the objective')
  assert.match(report, /Cycles run: 2/, 'the report states the executed cycle count')
  assert.match(report, /Stop reason: max-cycles/, 'the report states the termination reason')
  assert.match(report, /\(source: kosmos-discovery-loop:literature:lit:background\)/, 'the report back-references the citation of the seed task')
  const findingLines = report.split('\n').filter((line) => line.startsWith('- ['))
  assert.equal(findingLines.length, 4, 'the report lists every recorded finding')
  for (const citation of cycle2.citations) {
    assert(report.includes(`(source: ${citation.ref})`), `the report back-references the citation ${citation.ref}`)
  }
  assert.match(report, /deterministic analysis finding for ana:explore/, 'the report contains a real model-derived finding')

  // -- every plugin-produced model request must be replayable natively ------
  for (const {record, task} of dispatched) {
    const escapedKey = task.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assertTurnBehavior(record, new RegExp(`\\[Kosmos ${task.kind}\\]`), new RegExp(escapedKey))
  }
  assert.equal(records.length, 5, 'integration drove one standalone turn and four orchestrated turns')
  assert.deepEqual(
    replayProblems,
    [],
    'native session replay contract: every plugin model request must be reconstructable from stored request/header events',
  )
}