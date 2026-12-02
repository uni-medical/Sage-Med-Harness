// LOCKED: false
/**
 * Independent acceptance for the openCHA-style deterministic planning/execution
 * orchestration extension.
 *
 * It never imports the plugin source or its tests. runtimeCheck drives the
 * service registered in the current real profile through ctx.reflect; the
 * integration check drives the same service from a real DSH Agent turn and
 * verifies the resulting planning state in the model-visible request text and
 * the recorded session events.
 *
 * Case corrections relative to the previous independent check (documented in
 * review.json): the selected runtime strategy now supplies input.value=7 for
 * the echo task; after three execute() rounds the history length is 3, not 4;
 * the integration stash step supplies the "integration-payload" input; and the
 * 8-round cap is exercised from a fresh query instead of after an explicit
 * "insufficient" decision, which by contract suppresses the cap.
 */

const SERVICE = 'openchaOrchestrator'
const SECTION = 'openchaOrchestrator:plan-state'
const MARK = '[openCHA orchestrator]'
const MAX_ROUNDS = 8

function count(haystack, needle) {
  let n = 0
  let i = 0
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    n += 1
    i += needle.length
  }
  return n
}

/** Model-visible text blocks only; source metadata is deliberately ignored. */
function contentText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const out = []
  for (const block of value) {
    if (typeof block === 'string') out.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((m) => contentText(m && m.content)).join('\n')
}

function perMessageMarkerCounts(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map((m) => count(contentText(m && m.content), MARK))
}

/** user/message keeps its UserMessage in event.data; assistant/message nests it in data.message. */
function eventText(event) {
  const data = event && event.data
  if (!data) return ''
  if (typeof data.content === 'string' || Array.isArray(data.content)) return contentText(data.content)
  if (data.message) return contentText(data.message.content)
  return ''
}

function getService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'installed service ' + SERVICE + ' must be registered by the plugin')
  for (const method of ['registerTask', 'listTasks', 'setQuery', 'plan', 'execute', 'prompt', 'snapshot', 'markSufficient', 'isSufficient']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable')
  }
  assert.ok(service.dataPipe && typeof service.dataPipe.get === 'function' && typeof service.dataPipe.has === 'function',
    'service.dataPipe must expose get() and has()')
  return service
}

async function sectionText(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({})
  const sections = Array.isArray(assembled.sections) ? assembled.sections : []
  const mine = sections.filter((s) => s && s.name === SECTION)
  assert.equal(mine.length, 1, 'exactly one ' + SECTION + ' section must be assembled')
  assert.equal(typeof mine[0].text, 'string', 'assembled section text must be a resolved string')
  return mine[0].text
}

/**
 * Pure-runtime behavior of the installed orchestration service and its dynamic
 * prompt section. This is not a component-existence check: every assertion
 * below observes a service output or prompt side effect of real calls.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration')
  assert.equal(typeof entryId, 'string', 'entryId must be supplied by the checker')

  const service = getService(ctx, assert)
  const initialText = await sectionText(ctx, assert)
  assert.ok(initialText.includes(MARK), 'assembled section must carry the service prefix marker')
  assert.ok(initialText.includes('round=0'), 'fresh orchestrator must report round 0')
  assert.ok(initialText.includes('sufficient=false'), 'fresh orchestrator must report the insufficient decision')

  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const echoTask = 'acc_echo_' + suffix
  const stashTask = 'acc_stash_' + suffix
  const query = 'independent-runtime-query-' + suffix
  const metadata = { tag: 'runtime', detail: suffix }
  const seen = { order: [] }

  assert.equal(service.registerTask({
    name: echoTask,
    description: 'inline echo task',
    run: ({ input, query: q, metadata: m }) => {
      seen.query = q
      seen.metadata = m
      seen.order.push(echoTask)
      return { echoed: input.value }
    }
  }), echoTask, 'registerTask must return the task name')

  assert.equal(service.registerTask({
    name: stashTask,
    description: 'intermediate task stored in the data pipe',
    returnsIntermediate: true,
    run: ({ input, dataPipe }) => {
      seen.pipeHas = typeof dataPipe.has === 'function'
      seen.order.push(stashTask)
      return input.value
    }
  }), stashTask, 'registerTask must return the intermediate task name')

  const listed = service.listTasks()
  const names = listed.map((t) => t.name)
  assert.ok(names.includes(echoTask) && names.includes(stashTask), 'both registered tasks must be listed')
  const stashMeta = listed.find((t) => t.name === stashTask)
  assert.equal(stashMeta.returnsIntermediate, true, 'task listing must expose the intermediate flag')

  service.setQuery(query, metadata)
  const planningPrompt = service.prompt()
  assert.ok(planningPrompt.includes('QUERY: ' + query), 'planner prompt must contain the query')
  assert.ok(planningPrompt.includes(echoTask) && planningPrompt.includes(stashTask), 'planner prompt must advertise registered tasks')
  assert.match(planningPrompt, /3 strategies/, 'planner prompt must request up to three candidate strategies')
  assert.ok(planningPrompt.includes('pros and cons'), 'planner prompt must request pros and cons')

  // Independent score arithmetic: known step +1, repeated step -2, unknown step -100,
  // each pro +1, each con -1. s1 = 0, s2 = 2, s3 = 1 - 100 = -99.
  const strategies = [
    { id: 's1', steps: [{ task: echoTask }, { task: echoTask }], pros: [], cons: [] },
    { id: 's2', steps: [{ task: echoTask, input: { value: 7 } }], pros: ['fast'], cons: [] },
    { id: 's3', steps: [{ task: stashTask }, { task: 'acc_missing_' + suffix }], pros: [], cons: [] }
  ]
  const selection = service.plan(strategies)
  assert.equal(selection.candidates.length, 3, 'planner must score all three candidates')
  const scores = Object.fromEntries(selection.candidates.map((c) => [c.id, c.score]))
  assert.deepEqual(scores, { s1: 0, s2: 2, s3: -99 }, 'candidate scores must match independent arithmetic')
  assert.equal(selection.selected.id, 's2', 'planner must select the highest scoring strategy')
  assert.equal(selection.score, 2, 'selected score must equal the best candidate score')

  // The selected strategy now actually supplies the echo input, so the expected
  // output is well defined rather than depending on an undefined input.value.
  const executed = await service.execute(selection.selected)
  assert.equal(executed.length, 1, 'selected strategy has one step')
  assert.deepEqual(executed[0].output, { echoed: 7 }, 'echo task output must reflect the planned input')
  assert.equal(seen.query, query, 'executor must pass the current query to tasks')
  assert.deepEqual(seen.metadata, metadata, 'executor must pass the current metadata to tasks')

  const stashOne = await service.execute({ id: 'stash-1', steps: [{ task: stashTask, input: { value: 'payload-one-' + suffix } }] })
  const stashTwo = await service.execute({ id: 'stash-2', steps: [{ task: stashTask, input: { value: 'payload-two-' + suffix } }] })
  assert.equal(stashOne.length, 1, 'first stash execution must run one step')
  assert.equal(stashTwo.length, 1, 'second stash execution must run one step')
  const keyOne = stashOne[0].dataKey
  const keyTwo = stashTwo[0].dataKey
  assert.equal(typeof keyOne, 'string', 'intermediate result must produce a data pipe key')
  assert.equal(typeof keyTwo, 'string', 'second intermediate result must produce a data pipe key')
  assert.notEqual(keyOne, keyTwo, 'data pipe keys must be unique per intermediate result')
  assert.equal(service.dataPipe.get(keyOne), 'payload-one-' + suffix, 'data pipe must retain the first intermediate value')
  assert.equal(service.dataPipe.get(keyTwo), 'payload-two-' + suffix, 'data pipe must retain the second intermediate value')
  assert.equal(service.dataPipe.has(keyOne), true, 'data pipe has() must see stored keys')
  assert.equal(seen.pipeHas, true, 'tasks must receive the executor data pipe')
  assert.deepEqual(seen.order, [echoTask, stashTask, stashTask], 'executor must call tasks in plan order')

  const snap = service.snapshot()
  assert.equal(snap.round, 3, 'three execute() rounds must be counted')
  assert.equal(snap.history.length, 3, 'history must record every executed step (1 + 1 + 1)')
  assert.equal(snap.dataKeys.length, 2, 'snapshot must expose both data pipe keys')
  assert.ok(snap.dataKeys.includes(keyOne) && snap.dataKeys.includes(keyTwo), 'snapshot keys must include both stored keys')

  const afterExecutePrompt = service.prompt()
  assert.ok(afterExecutePrompt.includes('EXECUTED STEPS:'), 'follow-up planner prompt must list executed steps')
  assert.ok(afterExecutePrompt.includes('DATA PIPE KEYS:'), 'follow-up planner prompt must list data pipe keys')
  assert.ok(afterExecutePrompt.includes(keyOne) && afterExecutePrompt.includes(keyTwo), 'both keys must feed later planning')

  const afterExecuteText = await sectionText(ctx, assert)
  assert.notEqual(afterExecuteText, initialText, 'prompt section must change after orchestration state changes')
  assert.ok(afterExecuteText.includes('query=' + query), 'assembled section must expose the current query')
  assert.ok(afterExecuteText.includes('round=3'), 'assembled section must expose the current round')
  assert.ok(afterExecuteText.includes('dataPipeKeys='), 'assembled section must expose data pipe keys')
  assert.ok(afterExecuteText.includes(keyOne) && afterExecuteText.includes(keyTwo), 'both data pipe keys must reach assembled prompt text')
  assert.ok(afterExecuteText.includes(echoTask) && afterExecuteText.includes(stashTask), 'assembled section must list registered tasks')
  assert.ok(afterExecuteText.includes('history='), 'assembled section must list executed tasks')
  assert.ok(afterExecuteText.includes('sufficient=false'), 'assembled section must expose the continue decision')

  // Negative/boundary behavior: bad inputs fail loudly, per-task errors are recorded.
  let emptyQueryRejected = false
  try { service.setQuery('') } catch (err) { emptyQueryRejected = true }
  assert.ok(emptyQueryRejected, 'empty query must be rejected')

  let emptyStepsRejected = false
  try { await service.execute({ id: 'bad', steps: [] }) } catch (err) { emptyStepsRejected = true }
  assert.ok(emptyStepsRejected, 'empty strategy steps must be rejected')

  let emptyPlanRejected = false
  try { service.plan([]) } catch (err) { emptyPlanRejected = true }
  assert.ok(emptyPlanRejected, 'empty strategy list must be rejected')

  let duplicateRejected = false
  try { service.registerTask({ name: echoTask, run: () => 1 }) } catch (err) { duplicateRejected = true }
  assert.ok(duplicateRejected, 'duplicate task names must be rejected')

  const unknown = await service.execute({ id: 'unknown', steps: [{ task: 'acc_unknown_' + suffix }] })
  assert.equal(unknown[0].error, 'unknown task', 'unknown tasks must be recorded as errors, not thrown')

  const boomTask = 'acc_boom_' + suffix
  service.registerTask({ name: boomTask, run: () => { throw new Error('boom') } })
  const threw = await service.execute({ id: 'boom', steps: [{ task: boomTask }] })
  assert.equal(threw[0].error, 'boom', 'task exceptions must be recorded as errors')

  // Explicit planner decisions: both directions must be honored.
  assert.equal(service.markSufficient(true), true, 'markSufficient(true) must terminate planning')
  assert.equal(service.isSufficient(), true, 'explicit sufficient state must terminate')
  const sufficientText = await sectionText(ctx, assert)
  assert.ok(sufficientText.includes('sufficient=true'), 'assembled section must expose the explicit termination decision')
  assert.equal(service.markSufficient(false), false, 'markSufficient(false) must resume planning')
  assert.equal(service.isSufficient(), false, 'explicit insufficient state must keep planning')

  // Boundaries are collected so one diagnostic reports both without weakening either.
  const boundaryProblems = []

  // Declared planner limit: three candidate strategies. A fourth must not be
  // silently scored and returned as a fourth candidate.
  let overCap = null
  let overCapRejected = false
  try {
    overCap = service.plan([
      ...strategies,
      { id: 's4', steps: [{ task: echoTask }], pros: ['x', 'y'], cons: [] }
    ])
  } catch (err) {
    overCapRejected = true
  }
  if (!(overCapRejected || (overCap && Array.isArray(overCap.candidates) && overCap.candidates.length <= 3))) {
    const got = overCap && Array.isArray(overCap.candidates) ? overCap.candidates.length : 'unknown'
    boundaryProblems.push('plan() returned ' + got + ' scored candidates for 4 inputs; the declared planner limit is 3')
  }

  // Automatic stop: a fresh query plus MAX_ROUNDS executed rounds must terminate
  // planning even without an explicit markSufficient(true). This is exercised
  // from a fresh state because an explicit false is an override, not a cap state.
  const capQuery = 'cap-' + suffix
  service.setQuery(capQuery)
  if (service.isSufficient() !== false) boundaryProblems.push('fresh query must start insufficient')
  for (let i = 0; i < MAX_ROUNDS; i += 1) {
    const res = await service.execute({ id: 'cap-' + i, steps: [{ task: echoTask, input: { value: i } }] })
    if (!Array.isArray(res) || res.length !== 1) boundaryProblems.push('cap round ' + i + ' did not execute exactly one step')
  }
  const capSnap = service.snapshot()
  if (capSnap.round !== MAX_ROUNDS) boundaryProblems.push('round cap exercise ended at round ' + capSnap.round + ', expected ' + MAX_ROUNDS)
  if (!Array.isArray(capSnap.history) || capSnap.history.length !== MAX_ROUNDS) {
    boundaryProblems.push('round cap exercise recorded ' + (Array.isArray(capSnap.history) ? capSnap.history.length : '?') + ' history entries, expected ' + MAX_ROUNDS)
  }
  if (service.isSufficient() !== true) {
    boundaryProblems.push('' + MAX_ROUNDS + ' executed rounds without an explicit decision did not terminate planning')
  }
  if (capSnap.sufficient !== true) boundaryProblems.push('snapshot did not expose the automatic termination decision')
  if (service.markSufficient(false) !== false || service.isSufficient() !== false) {
    boundaryProblems.push('explicit false did not override the round-cap termination')
  }
  if (service.markSufficient(true) !== true || service.isSufficient() !== true) {
    boundaryProblems.push('explicit true did not terminate after the round-cap state')
  }
  const capText = await sectionText(ctx, assert)
  if (!capText.includes('round=' + MAX_ROUNDS)) boundaryProblems.push('assembled section did not report round=' + MAX_ROUNDS)
  if (!capText.includes('sufficient=true')) boundaryProblems.push('assembled section did not report the terminal decision')

  assert.equal(boundaryProblems.length, 0, 'orchestrator boundary violations: ' + boundaryProblems.join(' | '))

  return {
    ok: true,
    service: SERVICE,
    section: SECTION,
    round: capSnap.round,
    dataKeys: [keyOne, keyTwo]
  }
}

/**
 * Real DSH Agent turns: state is established through the installed service, and
 * the resulting planning state must appear in the model-visible text of that
 * same turn. The second turn changes the sufficiency decision and must show the
 * changed state, proving the extension is not a static prompt.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration')
  assert.equal(typeof entryId, 'string', 'entryId must be supplied by the checker')
  assert.equal(typeof runTask, 'function', 'runTask is required')

  const service = getService(ctx, assert)
  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const echoTask = 'int_echo_' + suffix
  const stashTask = 'int_stash_' + suffix
  const query = 'integration-orchestration-' + suffix
  const payload = 'integration-payload-' + suffix
  let key = null
  let selectedId = null
  let stageOneText = ''

  const stageOne = await runTask({
    prompt: '根据当前编排状态继续处理用户查询。',
    responses: ['已根据编排状态完成处理。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'runTask must provide the real Agent handle to before()')
      service.registerTask({ name: echoTask, description: 'inline echo', run: ({ input }) => ({ echoed: input.value }) })
      service.registerTask({ name: stashTask, description: 'intermediate stash', returnsIntermediate: true, run: ({ input }) => input.value })
      service.setQuery(query, { source: 'integration' })

      // Independent arithmetic: a = 1 - 2 + 1 = 0, b = 2 steps + 1 pro = 3,
      // c = 1 - 100 = -99.
      const selection = service.plan([
        { id: 'a', steps: [{ task: echoTask }, { task: echoTask }], pros: [], cons: [] },
        { id: 'b', steps: [{ task: echoTask, input: { value: 3 } }, { task: stashTask, input: { value: payload } }], pros: ['complete'], cons: [] },
        { id: 'c', steps: [{ task: stashTask }, { task: 'int_missing_' + suffix }], pros: [], cons: [] }
      ])
      assert.equal(selection.selected.id, 'b', 'planner must select the three-point strategy over the negative candidates')
      assert.equal(selection.score, 3, 'selected integration strategy must score 3')
      selectedId = selection.selected.id

      const results = await service.execute(selection.selected)
      assert.equal(results.length, 2, 'selected integration strategy must execute both steps')
      assert.equal(results[0].task, echoTask, 'first executed task must be the planned echo task')
      assert.deepEqual(results[0].output, { echoed: 3 }, 'first task output must reflect its planned input')
      assert.equal(results[1].task, stashTask, 'second executed task must be the planned stash task')
      key = results[1].dataKey
      assert.equal(typeof key, 'string', 'integration execution must produce a data pipe key')
      assert.equal(service.dataPipe.get(key), payload, 'stashed integration value must be retrievable by its key')
      assert.equal(service.isSufficient(), false, 'fresh planning state must remain insufficient')
      assert.ok(service.prompt().includes('DATA PIPE KEYS:') && service.prompt().includes(key),
        'planner prompt must receive the new data pipe key')
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent && typeof agent === 'object', 'after() must receive the real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length > 0, 'real agent must issue at least one model request')

      const latest = requests[requests.length - 1]
      const text = requestText(latest)
      stageOneText = text
      assert.ok(Array.isArray(latest.messages) && latest.messages.length > 0, 'request must carry raw DSH messages')

      const markerCounts = perMessageMarkerCounts(latest)
      assert.ok(markerCounts.some((n) => n >= 1), 'model-visible request must include the orchestration section')
      assert.ok(markerCounts.every((n) => n <= 1), 'a single model message must not receive the section twice')
      assert.ok(text.includes('query=' + query), 'model-visible prompt must carry the current query')
      assert.ok(text.includes('round=1'), 'model-visible prompt must carry the executed round')
      assert.ok(text.includes('dataPipeKeys=') && text.includes(key), 'model-visible prompt must carry the data pipe key')
      assert.ok(text.includes('history=') && text.includes(echoTask) && text.includes(stashTask),
        'model-visible prompt must list the executed tasks in order')
      assert.ok(text.includes('sufficient=false'), 'model-visible prompt must carry the continue decision')

      assert.ok(Array.isArray(events), 'real agent must return session events')
      const userEvents = events.filter((e) => e && e.type === 'user/message')
      assert.ok(userEvents.length >= 1, 'real user message event must be recorded')
      assert.ok(userEvents.some((e) => eventText(e).includes('根据当前编排状态继续处理用户查询。')),
        'user prompt must be in the event log')
      const assistantEvents = events.filter((e) => e && e.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, 'real assistant message event must be recorded')
      assert.ok(assistantEvents.some((e) => eventText(e).includes('已根据编排状态完成处理。')),
        'deterministic model response must be in the event log')
    }
  })

  assert.ok(stageOne && Array.isArray(stageOne.requests) && stageOne.requests.length > 0,
    'first stage must return the real model requests')
  assert.notEqual(stageOneText, '', 'first stage must expose model-visible text')

  const stageTwo = await runTask({
    prompt: '信息已经充分，请终止规划并汇总。',
    responses: ['规划已终止并完成汇总。'],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'runTask must provide the real Agent handle to before()')
      assert.equal(service.markSufficient(true), true, 'planner must accept the explicit termination decision')
      assert.equal(service.isSufficient(), true, 'planner must report termination')
      const results = await service.execute({ id: 'final', steps: [{ task: echoTask, input: { value: 1 } }] })
      assert.equal(results.length, 1, 'termination round must still execute its planned step')
      assert.deepEqual(results[0].output, { echoed: 1 }, 'termination round output must reflect its input')
      assert.equal(service.snapshot().round, 2, 'second turn must observe the second executed round')
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent && typeof agent === 'object', 'after() must receive the real Agent handle')
      assert.ok(Array.isArray(requests) && requests.length > 0, 'second real turn must issue a model request')

      const latest = requests[requests.length - 1]
      const text = requestText(latest)
      assert.ok(Array.isArray(latest.messages) && latest.messages.length > 0, 'second request must carry raw DSH messages')

      const markerCounts = perMessageMarkerCounts(latest)
      assert.ok(markerCounts.some((n) => n >= 1), 'second turn must include the orchestration section')
      assert.ok(markerCounts.every((n) => n <= 1), 'second turn must not duplicate the section inside one message')
      assert.ok(text.includes('round=2'), 'second turn must carry the updated round')
      assert.ok(text.includes('sufficient=true'), 'second turn must carry the termination decision')
      assert.ok(text.includes('dataPipeKeys=') && text.includes(key), 'second turn must retain the earlier data pipe key')
      assert.notEqual(text, stageOneText, 'service state changes must change the model-visible orchestration context')

      const userEvents = events.filter((e) => e && e.type === 'user/message')
      assert.ok(userEvents.some((e) => eventText(e).includes('信息已经充分，请终止规划并汇总。')),
        'second user message must be recorded')
      const assistantEvents = events.filter((e) => e && e.type === 'assistant/message')
      assert.ok(assistantEvents.some((e) => eventText(e).includes('规划已终止并完成汇总。')),
        'second deterministic response must be recorded')
    }
  })

  assert.ok(stageTwo && Array.isArray(stageTwo.requests) && stageTwo.requests.length > 0,
    'second stage must return the real model requests')
  assert.equal(selectedId, 'b', 'selected strategy must remain the scored best candidate')
  return { ok: true, service: SERVICE, section: SECTION, selectedId, key }
}