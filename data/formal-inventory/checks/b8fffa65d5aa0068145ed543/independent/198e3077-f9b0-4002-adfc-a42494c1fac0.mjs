// LOCKED: false
// Independent admission review for dsh-orchestration-stepgraph (role: orchestration).
//
// Paper control flow: a research run is a fixed step graph in which each step
// consumes only declared upstream products and produces declared products; a
// goal-determining step is bypassed in fixed-goal mode by injecting a human
// goal; each run is logged so it can be audited and replayed. An orchestration
// mechanism that decides the next step (and, per its own retry fields, whether
// to retry or stop) must actually drive the DSH agent loop, not merely expose a
// library that a human has to call between turns.
//
// runtimeCheck drives the real installed Profile's orchestration service
// (`ctx.reflect.get`) and checks the declared mechanisms: graph registry,
// topological readiness + product-type contract, fixed-goal bypass/injection,
// hash-chained append-only log with attempts/status, and the host-supplied
// rule-based executor interface.
//
// integrationCheck runs one real deterministic Agent turn. It creates two
// genuinely different scheduler states through the same real service (open-goal
// ready step vs fixed-goal ready step), then requires the ACTIVE ready step's
// mission to be what the Plugin puts in front of the model (model-visible
// request text), and requires the real model output to be written back into the
// graph so the next readiness decision changes. A passive library cannot satisfy
// that: its scheduling decision would never reach the Agent turn.
//
// The module imports nothing; fixtures and thresholds are the frozen constants
// validated by precheck.mjs (independent Kahn readiness + SHA-256 chain).

const SERVICE = 'dsh-orchestration-stepgraph:orchestrator'
const PRODUCT_TYPES = ['free-text', 'latex', 'structured-text', 'binary-decision', 'citations', 'python-code', 'numerical-data']
const EXECUTOR_KINDS = ['llm-performer', 'rule-based-tool']

const buildFlow = (tag) => ({
  externalProducts: ['dataset'],
  steps: [
    {id: 'explore-' + tag, title: 'Explore ' + tag, inputs: ['dataset'], outputs: ['description-' + tag], outputTypes: {['description-' + tag]: 'free-text'}, executor: 'llm-performer'},
    {id: 'goal-' + tag, title: 'Goal ' + tag, inputs: ['description-' + tag], outputs: ['research-goal-' + tag], outputTypes: {['research-goal-' + tag]: 'free-text'}, executor: 'llm-performer', goalDetermining: true},
    {id: 'code-' + tag, title: 'Code ' + tag, inputs: ['research-goal-' + tag, 'dataset'], outputs: ['analysis-code-' + tag], outputTypes: {['analysis-code-' + tag]: 'python-code'}, executor: 'llm-performer'},
    {id: 'run-' + tag, title: 'Run ' + tag, inputs: ['analysis-code-' + tag], outputs: ['results-' + tag], outputTypes: {['results-' + tag]: 'numerical-data'}, executor: 'rule-based-tool'},
    {id: 'read-' + tag, title: 'Read ' + tag, inputs: ['results-' + tag, 'research-goal-' + tag], outputs: ['interpretation-' + tag], outputTypes: {['interpretation-' + tag]: 'free-text'}, executor: 'llm-performer'},
  ],
})

const planFlow = (tag) => ({
  externalProducts: ['dataset'],
  steps: [
    {id: 'plan-' + tag, title: 'Mission ' + tag, inputs: ['dataset'], outputs: ['goal-' + tag], outputTypes: {['goal-' + tag]: 'free-text'}, executor: 'llm-performer', goalDetermining: true},
    {id: 'draft-' + tag, title: 'Draft ' + tag, inputs: ['goal-' + tag], outputs: ['brief-' + tag], outputTypes: {['brief-' + tag]: 'free-text'}, executor: 'llm-performer'},
    {id: 'review-' + tag, title: 'Review ' + tag, inputs: ['brief-' + tag], outputs: ['review-' + tag], outputTypes: {['review-' + tag]: 'free-text'}, executor: 'llm-performer'},
  ],
})

/** Model-visible text: only text blocks inside messages[].content. */
function modelText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {parts.push(content); continue}
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function assertService(assert, svc) {
  assert.ok(svc && typeof svc === 'object', 'the installed Profile did not expose the declared orchestration service ' + SERVICE)
  assert.equal(typeof svc.createOrchestrator, 'function', 'orchestration service must create step-graph orchestrators')
  assert.deepEqual(svc.productTypes, PRODUCT_TYPES, 'orchestration service must declare the seven paper product types')
  assert.deepEqual(svc.executorKinds, EXECUTOR_KINDS, 'orchestration service must declare both executor kinds')
}

/** One shared deterministic executor per tag: returns the declared products. */
function executorsFor(tag) {
  return {
    ['explore-' + tag]: async (step) => ({outputs: {['description-' + tag]: 'DATA-DESCRIPTION-' + tag}}),
    ['goal-' + tag]: async () => ({outputs: {['research-goal-' + tag]: 'RESEARCH-GOAL-' + tag}}),
    ['code-' + tag]: async (step) => ({outputs: {['analysis-code-' + tag]: 'print("analysis")'}}),
    ['run-' + tag]: async () => ({outputs: {['results-' + tag]: {rows: 2, effect: 1.5}}}),
    ['read-' + tag]: async () => ({outputs: {['interpretation-' + tag]: 'INTERPRETATION-' + tag}}),
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration')
  assert.ok(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(entryId), 'unexpected Entry identity: ' + entryId)
  const svc = ctx.reflect.get(SERVICE)
  assertService(assert, svc)

  // ---- (1) flow registry rejects invalid graphs -------------------------
  assert.throws(() => svc.compileFlow({steps: [{id: 'a', title: 'a', inputs: ['missing-product'], outputs: ['p'], outputTypes: {p: 'free-text'}, executor: 'llm-performer'}]}), /missing-product/)
  assert.throws(() => svc.compileFlow({steps: [
    {id: 'a', title: 'a', outputs: ['dup-product'], outputTypes: {'dup-product': 'free-text'}, executor: 'llm-performer'},
    {id: 'b', title: 'b', outputs: ['dup-product'], outputTypes: {'dup-product': 'free-text'}, executor: 'llm-performer'},
  ]}), /dup-product/)
  assert.throws(() => svc.compileFlow({steps: [
    {id: 'a', title: 'a', inputs: ['pb'], outputs: ['pa'], outputTypes: {pa: 'free-text'}, executor: 'llm-performer'},
    {id: 'b', title: 'b', inputs: ['pa'], outputs: ['pb'], outputTypes: {pb: 'free-text'}, executor: 'llm-performer'},
  ]}), /cycle/i)
  assert.throws(() => svc.compileFlow({steps: [{id: 'a', title: 'a', outputs: ['p'], outputTypes: {p: 'free-text'}}]}), /executor/i)
  assert.throws(() => svc.compileFlow({steps: [{id: 'a', title: 'a', outputs: ['p'], outputTypes: {p: 'bogus'}, executor: 'llm-performer'}]}), /product/i)
  assert.throws(() => svc.compileFlow({steps: [{id: 'a', title: 'a', inputs: ['p'], outputs: ['p'], outputTypes: {p: 'free-text'}, executor: 'llm-performer'}]}), /own output/i)

  // ---- (2) topological scheduler + product-type contract ----------------
  const tag = 'RT'
  const flow = buildFlow(tag)
  const compiled = svc.compileFlow(flow)
  assert.deepEqual(compiled.order, ['explore-' + tag, 'goal-' + tag, 'code-' + tag, 'run-' + tag, 'read-' + tag], 'scheduler must compute the topological order of the declared graph')

  const orch = svc.createOrchestrator(flow)
  assert.deepEqual(orch.nextReady(), [], 'no step may be ready before its external inputs exist')
  assert.throws(() => orch.provide('not-a-product', 1), /not-a-product/)
  orch.provide('dataset', {rows: 3})
  assert.deepEqual(orch.nextReady(), ['explore-' + tag], 'only the step whose declared input is produced/provided may be ready')
  await assert.rejects(async () => orch.runStep('goal-' + tag, async () => ({outputs: {}})), /missing inputs|not.*available/i, 'a downstream step must not run before its declared input product exists')
  await assert.rejects(async () => orch.runStep('explore-' + tag, 'not-a-function'), /function/i, 'the step executor interface must reject non-function executors')

  // product type rejection: a numerical-data product may not be free text
  const bad = svc.createOrchestrator(buildFlow('RTBAD'))
  bad.provide('dataset', {rows: 3})
  await assert.rejects(async () => bad.runStep('explore-RTBAD', async () => ({outputs: {'description-RTBAD': 42}})), /type/i, 'executor output must be rejected when it violates the declared product type')
  assert.equal(bad.statuses.get('explore-RTBAD'), 'failed', 'a rejected product must leave the step failed')
  await assert.rejects(async () => bad.runStep('explore-RTBAD', async () => ({outputs: {}})), /missing declared output|output/i, 'a result without the declared product must be rejected')
  assert.equal(bad.log.verify(), true, 'rejection records must keep the hash chain valid')

  // happy path: explore runs, then the goal step fails attempt 1 on product
  // type and succeeds attempt 2 (retry is the executor's job; the graph must
  // record both attempts and only advance after the declared product exists).
  await orch.runStep('explore-' + tag, executorsFor(tag)['explore-' + tag])
  assert.deepEqual(orch.nextReady(), ['goal-' + tag], 'the goal step must become ready once its declared description exists')

  const goalInputs = []
  await assert.rejects(async () => orch.runStep('goal-' + tag, async () => ({outputs: {['research-goal-' + tag]: {not: 'text'}}})), /type/i, 'first goal attempt must fail its declared free-text contract')
  assert.equal(orch.statuses.get('goal-' + tag), 'failed')
  const earlyEntries = orch.log.toJSON()
  assert.ok(earlyEntries.length >= 5, 'the rejected attempt must be logged')
  await orch.runStep('goal-' + tag, async (step, inputs) => {goalInputs.push(inputs); return {outputs: {['research-goal-' + tag]: 'RESEARCH-GOAL-' + tag}}})
  assert.equal(orch.statuses.get('goal-' + tag), 'done')
  assert.deepEqual(goalInputs, [{['description-' + tag]: 'DATA-DESCRIPTION-' + tag}], 'the executor must receive exactly the declared upstream product values')

  let codeInputs
  await orch.runStep('code-' + tag, async (step, inputs) => {codeInputs = inputs; return {outputs: {['analysis-code-' + tag]: 'print(1)'}}})
  assert.equal(codeInputs['research-goal-' + tag], 'RESEARCH-GOAL-' + tag)
  assert.equal(codeInputs['dataset'].rows, 3)
  await orch.runStep('run-' + tag, executorsFor(tag)['run-' + tag])
  await orch.runStep('read-' + tag, executorsFor(tag)['read-' + tag])
  assert.equal(orch.isComplete(), true, 'the run must be complete only after every step is done')
  assert.deepEqual(orch.nextReady(), [], 'nothing may be ready after completion')
  assert.equal(orch.snapshot().complete, true)
  assert.deepEqual(orch.snapshot().produced.sort(), [
    'analysis-code-' + tag, 'dataset', 'description-' + tag, 'interpretation-' + tag, 'research-goal-' + tag, 'results-' + tag,
  ].sort())

  // ---- (3) hash-chained append-only log with attempts/status ------------
  const log = orch.log
  assert.equal(log.verify(), true, 'the real run log must verify as an intact hash chain')
  const entries = log.entries
  assert.ok(entries.length >= 13, 'the log must record every step start/attempt and every finished step')
  let chain = true
  entries.forEach((entry, index) => {
    if (entry.seq !== index) chain = false
    if (entry.prevHash !== (index === 0 ? 'genesis' : entries[index - 1].hash)) chain = false
  })
  assert.equal(chain, true, 'log entries must be sequentially numbered and linked by prevHash from genesis')
  const starts = entries.filter(e => e.kind === 'step/start' && e.stepId === 'goal-' + tag).map(e => e.attempt)
  const failures = entries.filter(e => e.kind === 'step/error' && e.stepId === 'goal-' + tag)
  const goals = entries.filter(e => e.kind === 'step/done' && e.stepId === 'goal-' + tag)
  assert.deepEqual(starts, [1, 2], 'each attempt must be logged with its attempt number')
  assert.equal(failures.length, 1, 'the failed attempt must be logged')
  assert.equal(failures[0].attempt, 1)
  assert.equal(goals.length, 1, 'the successful retry must be logged')
  assert.equal(goals[0].attempt, 2)
  assert.equal(JSON.stringify(entries.slice(0, earlyEntries.length)), JSON.stringify(earlyEntries), 'earlier records must stay byte-identical while the log grows (append-only)')
  assert.equal(log.head, entries.at(-1).hash, 'the chain head must be the last record hash')

  // ---- (4) fixed-goal modality: skip goal-determining step, inject goal --
  const fixedTag = 'RTF'
  const fixedFlow = buildFlow(fixedTag)
  const fixed = svc.createOrchestrator(fixedFlow, {mode: 'fixed-goal'})
  fixed.provide('dataset', {rows: 3})
  const skipped = fixed.applyFixedGoal()
  assert.deepEqual(skipped, ['goal-' + fixedTag], 'fixed-goal must skip the goal-determining step')
  assert.equal(fixed.statuses.get('goal-' + fixedTag), 'skipped')
  assert.deepEqual(fixed.nextReady(), ['explore-' + fixedTag])
  await fixed.runStep('explore-' + fixedTag, executorsFor(fixedTag)['explore-' + fixedTag])
  assert.deepEqual(fixed.nextReady(), [], 'the downstream step must stay blocked until the human goal product is injected')
  fixed.provide('research-goal-' + fixedTag, 'HUMAN-GOAL-' + fixedTag)
  assert.deepEqual(fixed.nextReady(), ['code-' + fixedTag], 'injecting the fixed goal must make the consuming step ready without running the skipped step')
  await fixed.runStep('code-' + fixedTag, executorsFor(fixedTag)['code-' + fixedTag])
  const openMode = svc.createOrchestrator(buildFlow('RTO'), {mode: 'open-goal'})
  assert.deepEqual(openMode.applyFixedGoal(), [], 'open-goal mode must not skip goal-determining steps')

  // ---- (5) deterministic replay: identical run => identical audit log ----
  const runOnce = async () => {
    const o = svc.createOrchestrator(buildFlow('RTR'))
    o.provide('dataset', {rows: 1})
    for (const id of ['explore-RTR', 'goal-RTR', 'code-RTR', 'run-RTR', 'read-RTR']) await o.runStep(id, executorsFor('RTR')[id])
    return JSON.stringify(o.log.toJSON())
  }
  assert.equal(await runOnce(), await runOnce(), 'replaying the same deterministic run must reproduce the same hash-chained log')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration')
  assert.ok(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(entryId), 'unexpected Entry identity: ' + entryId)
  const svc = ctx.reflect.get(SERVICE)
  assertService(assert, svc)

  const suffix = entryId.split('/').at(-1).slice(-8)
  const openTag = 'ORCH' + suffix + 'OPEN'
  const fixedTag = 'ORCH' + suffix + 'READY'
  let open, fixed, openReady, fixedReady, skipped, toolNames = []

  await runTask({
    prompt: 'Continue the active step-graph orchestration for this profile: carry out only its currently ready step and return the produced product.',
    responses: ['Returned product for the active orchestration step.'],
    before: async (agent) => {
      const definitions = ctx.tools.definitions(agent)
      toolNames = (Array.isArray(definitions) ? definitions : []).map(d => d && d.name).filter(Boolean)
      // State A: open-goal, ready to decide the goal.
      open = svc.createOrchestrator(planFlow(openTag), {mode: 'open-goal'})
      open.provide('dataset', {rows: 2})
      openReady = open.nextReady()
      // State B: fixed-goal, goal skipped, human goal injected -> focused downstream step.
      fixed = svc.createOrchestrator(planFlow(fixedTag), {mode: 'fixed-goal'})
      fixed.provide('dataset', {rows: 2})
      skipped = fixed.applyFixedGoal()
      fixed.provide('goal-' + fixedTag, 'HUMAN-GOAL-' + fixedTag)
      fixedReady = fixed.nextReady()
      assert.deepEqual(openReady, ['plan-' + openTag], 'open-goal state must be ready at its goal step')
      assert.deepEqual(fixedReady, ['draft-' + fixedTag], 'fixed-goal state must skip the goal step and be ready at its downstream step')
      assert.notDeepEqual(openReady, fixedReady, 'the two real scheduler states must schedule different steps')
      assert.equal(skipped.length, 1, 'fixed-goal must have skipped exactly the goal-determining step')
    },
    after: async (agent, {requests, events}) => {
      assert.ok(requests.length >= 1, 'the real Agent turn made no model request')
      const first = modelText(requests[0])
      const marker = fixedTag // appears only in the active ready step's id/title
      assert.ok(
        first.includes(marker),
        'the Plugin did not put its active scheduled step in front of the model: the first model request contains no marker for the ready step ' + marker +
        ' (model-visible tool definitions: ' + JSON.stringify(toolNames.slice(0, 20)) + '; first request text: ' + first.slice(0, 400).replace(/\s+/g, ' ') + ')',
      )
      const assistant = []
      for (const event of events) {
        if (event?.type !== 'assistant/message') continue
        for (const block of event.data?.message?.content ?? []) if (block?.type === 'text' && typeof block.text === 'string') assistant.push(block.text)
      }
      assert.ok(assistant.join('').trim(), 'the real Agent turn produced no assistant text to write back')
      // Real result write-back through the same service: the model output becomes
      // the declared product, and the scheduler's next decision must change.
      await fixed.runStep('draft-' + fixedTag, async (step) => ({outputs: {[step.outputs[0]]: assistant.join('\n').trim()}}))
      assert.equal(fixed.statuses.get('draft-' + fixedTag), 'done', 'the model product must be recorded as the completed step output')
      assert.deepEqual(fixed.nextReady(), ['review-' + fixedTag], 'recording the real product must advance the scheduler to the next step')
      assert.ok(fixed.snapshot().produced.includes('brief-' + fixedTag), 'the completed step product must be in the run state')
      assert.equal(fixed.log.verify(), true, 'the real task run must leave a verifiable audit chain')
    },
  })
}