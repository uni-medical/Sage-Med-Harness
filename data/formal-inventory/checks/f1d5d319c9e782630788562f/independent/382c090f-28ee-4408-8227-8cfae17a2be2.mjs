// LOCKED: false
// Independent acceptance check for the ProtAgents group-chat orchestration entry.
//
// Paper basis (ProtAgents, arXiv:2402.04268): a group-chat manager dynamically
// selects the next speaker from a roster (user_proxy, planner, assistant, critic)
// of distinct system profiles, using the current chat context; the planner emits
// a plan with function names and parameters, the critic reviews it and diagnoses
// execution failures, the assistant executes the registered functions, replies are
// broadcast to the group, and the chat loops until completion or a round limit.
//
// Integration scope decision: the entry declares an *extension* service, not an
// AgentFactory replacement, so the native agent loop must stay in charge. The
// acceptance therefore requires the manager's real decision (speaker + profile)
// to reach the model-visible context of the real DSH turn, and requires the
// manager state to advance from real session/tool events so the decision actually
// drives the next model step. Manual pre-seeding alone is not accepted.
//
// runtimeCheck: drives the installed service (ctx.reflect) and the registered
// prompt section; verifies roster/profiles, deterministic selection under all
// four documented context signals, plan/function-map validation, approval gate,
// broadcast, failure routing, termination, and live prompt-state coupling.
//
// integrationCheck: one real DSH Agent turn with three deterministic responses
// (failing bash call -> critic diagnosis, succeeding bash call -> recovery, final
// text). Verifies the decision/profile in each real model request and that the
// manager ingested the real tool failure rather than a fabricated flag.

const SERVICE = 'protagentsGroupChatService'
const SECTION = 'protagentsGroupChatState'
const ROLES = ['user_proxy', 'planner', 'assistant', 'critic']

/** Read only text blocks of one message content; never recurse over metadata. */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text
      return ''
    })
    .join('\n')
}

/** Join the model-visible text of exactly one real request. */
function requestText(request) {
  return (request && Array.isArray(request.messages) ? request.messages : [])
    .map((message) => contentText(message && message.content))
    .join('\n')
}

function sectionText(assembled) {
  const section = (assembled && Array.isArray(assembled.sections) ? assembled.sections : []).find(
    (candidate) => candidate && candidate.name === SECTION,
  )
  if (!section) return undefined
  return typeof section.text === 'function' ? String(section.text()) : String(section.text ?? '')
}

function decisionOf(text) {
  const match = /nextSpeaker:\s*(user_proxy|planner|assistant|critic)/.exec(text)
  return match ? match[1] : undefined
}

function roundOf(text) {
  const match = /round:\s*(\d+)\s*\/\s*(\d+)/.exec(text)
  return match ? Number(match[1]) : undefined
}

function state(overrides = {}) {
  return {
    hasPlan: false,
    planApproved: false,
    hasExecutionResult: false,
    executionFailed: false,
    hasFinalAnswer: false,
    lastSpeaker: null,
    ...overrides,
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'this entry must be checked as an orchestration plugin')

  let service
  try {
    service = ctx.reflect.get(SERVICE)
  } catch {
    service = undefined
  }
  assert.ok(service, 'installed plugin must publish the real service ' + SERVICE + ' through ctx.provide')
  for (const method of [
    'create',
    'selectNextSpeaker',
    'current',
    'nextSpeaker',
    'record',
    'submitPlan',
    'approvePlan',
    'recordExecution',
    'finish',
  ]) {
    assert.equal(typeof service[method], 'function', 'orchestration service must expose ' + method + '()')
  }

  // --- roster and system profiles (paper Table 1) -------------------------
  const live = service.current()
  assert.deepEqual([...live.participants].sort(), [...ROLES].sort(), 'roster must hold exactly the four paper roles')
  const profiles = live.profiles
  assert.ok(profiles && typeof profiles === 'object', 'orchestration state must expose the participants\' system profiles')
  for (const roleName of ROLES) {
    assert.ok(typeof profiles[roleName] === 'string' && profiles[roleName].trim(), 'profile for ' + roleName + ' must be non-empty text')
  }
  assert.equal(new Set(ROLES.map((roleName) => profiles[roleName])).size, 4, 'each participant needs a distinct profile')
  assert.match(profiles.planner, /plan/i, 'planner profile must describe plan making')
  assert.match(profiles.critic, /double-check|feedback|check/i, 'critic profile must describe review/feedback')
  assert.match(profiles.assistant, /execut/i, 'assistant profile must describe function execution')

  // --- deterministic manager selection under the four context signals -----
  assert.equal(service.selectNextSpeaker(state()), 'planner', 'a chat without a plan must start with the planner')
  assert.equal(
    service.selectNextSpeaker(state({ hasPlan: true })),
    'critic',
    'a plan that is not approved yet must be reviewed by the critic',
  )
  assert.equal(
    service.selectNextSpeaker(state({ hasPlan: true, planApproved: true })),
    'assistant',
    'an approved plan without an execution result must hand over to the assistant',
  )
  assert.equal(
    service.selectNextSpeaker(
      state({ hasPlan: true, planApproved: true, hasExecutionResult: true, executionFailed: true, lastSpeaker: 'assistant' }),
    ),
    'critic',
    'an execution failure must route back to the critic with corrective feedback',
  )
  assert.equal(
    service.selectNextSpeaker(
      state({ hasPlan: true, planApproved: true, hasExecutionResult: true, lastSpeaker: 'critic' }),
    ),
    'assistant',
    'a successful execution without a final answer must return to the assistant',
  )
  assert.equal(
    service.selectNextSpeaker(state({ hasPlan: true, planApproved: true, hasExecutionResult: true, hasFinalAnswer: true, lastSpeaker: 'assistant' })),
    'user_proxy',
    'a completed task must close with the user_proxy',
  )
  assert.notEqual(service.selectNextSpeaker(state({ lastSpeaker: 'planner' })), 'planner', 'the manager must not select the last speaker again')
  assert.deepEqual(
    service.selectNextSpeaker(state({ hasPlan: true })),
    service.selectNextSpeaker(state({ hasPlan: true })),
    'speaker selection must be deterministic for identical context',
  )
  assert.throws(() => service.selectNextSpeaker(null), TypeError, 'selection must reject a non-object state')
  assert.throws(
    () => service.selectNextSpeaker(state({ hasPlan: 'yes' })),
    TypeError,
    'selection must reject non-boolean context flags instead of coercing them',
  )

  // --- plan validation against the registered function map -----------------
  const orch = service.create({
    maxRounds: 4,
    functionMap: {
      retrieve_content: { required: ['message'] },
      save_to_csv_file: { required: ['data'] },
    },
  })
  assert.equal(orch.nextSpeaker(), 'planner', 'a fresh orchestration session must begin with the planner')
  assert.equal(orch.approvePlan().ok, false, 'approval must be rejected before any plan exists')
  assert.equal(orch.submitPlan({ steps: [{ fn: 'no_such_function', args: {} }] }).ok, false, 'plans may not reference unregistered functions')
  assert.equal(orch.current().hasPlan, false, 'a rejected plan must not mark the chat as planned')
  assert.equal(orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: {} }] }).ok, false, 'plans with missing required arguments must be rejected')
  assert.equal(orch.submitPlan({ steps: [] }).ok, false, 'plans must contain at least one step')
  const submitted = orch.submitPlan({ steps: [{ fn: 'retrieve_content', args: { message: 'PDB ids' } }] })
  assert.equal(submitted.ok, true, 'a plan naming a registered function with its arguments must be accepted')
  assert.equal(orch.current().hasPlan, true, 'an accepted plan must update the orchestration state')
  assert.equal(orch.nextSpeaker(), 'critic', 'the critic must review the submitted plan before execution')
  assert.equal(orch.current().planApproved, false, 'submitting a plan must not self-approve it')
  const broadcast = orch.record('planner', 'PLAN: retrieve_content(message="PDB ids")')
  assert.equal(Array.isArray(broadcast), true, 'collecting a reply must broadcast it to the group')
  assert.equal(broadcast.length, ROLES.length - 1, 'a broadcast must reach every participant except the speaker')
  for (const envelope of broadcast) {
    assert.ok(ROLES.includes(envelope.to), 'broadcast targets must be real participants')
    assert.notEqual(envelope.to, 'planner', 'the speaker must be excluded from its own broadcast')
  }
  assert.throws(() => orch.record('outsider', 'x'), 'recording an unknown speaker must fail')
  assert.equal(orch.nextSpeaker(), 'critic', 'the critic still has to review the plan after the planner reply')
  assert.equal(orch.approvePlan().ok, true, 'the critic-approved plan must be approvable')
  assert.equal(orch.current().planApproved, true, 'approval must update the orchestration state')
  assert.equal(orch.nextSpeaker(), 'assistant', 'the assistant must execute the approved plan')
  orch.record('assistant', 'EXEC: retrieve_content')
  const failedRun = orch.recordExecution({ ok: false, error: 'Expecting "," delimiter' })
  assert.equal(failedRun.executionFailed, true, 'a failed execution must be recorded as a failure')
  assert.equal(orch.current().executionFailed, true, 'failure state must be visible in the orchestration context')
  assert.equal(orch.nextSpeaker(), 'critic', 'a real execution failure must route to the critic for correction')
  const okRun = orch.recordExecution({ ok: true, data: 'saved' })
  assert.equal(okRun.executionFailed, false, 'a later successful execution must clear the failure signal')
  assert.equal(orch.finish('final answer').done, true, 'finishing must mark the chat as complete')
  assert.equal(orch.current().done, true, 'completion must be visible in the orchestration state')
  assert.equal(orch.nextSpeaker(), null, 'a completed chat must not select another speaker')
  assert.throws(() => orch.record('assistant', 'late reply'), 'a completed chat must reject further replies')

  // --- round limit boundary ------------------------------------------------
  const limited = service.create({ maxRounds: 1, functionMap: { retrieve_content: { required: ['message'] } } })
  limited.record('planner', 'PLAN')
  assert.equal(limited.nextSpeaker(), null, 'the round limit must terminate the orchestration loop')
  assert.equal(limited.current().done, true, 'a chat stopped by the round limit must be marked done')
  assert.equal(limited.current().stopReason, 'max-rounds', 'the round limit must be reported as the stop reason')

  // --- live prompt section coupling ---------------------------------------
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(
    (assembled.sections || []).some((section) => section && section.name === SECTION),
    'the plugin must register the prefixed prompt section ' + SECTION,
  )
  const initialText = sectionText(assembled)
  assert.ok(initialText, 'the orchestration prompt section must render state text')
  assert.match(initialText, /user_proxy/, 'the prompt state must list the participants')
  assert.match(initialText, /round:\s*\d+\s*\/\s*\d+/, 'the prompt state must report the round against the limit')
  assert.match(initialText, /nextSpeaker:\s*(user_proxy|planner|assistant|critic)/, 'the prompt state must surface the manager decision')
  assert.equal(decisionOf(initialText), live.nextSpeaker(), 'the surfaced decision must be the real service decision')
  assert.ok(
    initialText.includes(profiles[decisionOf(initialText)]),
    'the prompt state must carry the selected speaker profile so the native loop can act on the decision',
  )

  live.record('planner', 'PLAN: first draft')
  live.recordExecution({ ok: false, error: 'boom' })
  const changedAssembled = await ctx.systemPrompt.assemble({})
  const changedText = sectionText(changedAssembled)
  assert.match(changedText, /executionFailed:\s*true/, 'the prompt state must report a real recorded failure')
  assert.match(changedText, /lastSpeaker:\s*planner/, 'the prompt state must report who spoke last')
  const changedRound = roundOf(changedText)
  assert.ok(changedRound >= 1, 'the prompt state round must advance with the real orchestration state')
  assert.equal(decisionOf(changedText), live.nextSpeaker(), 'the surfaced decision must follow the updated state')
  assert.ok(
    changedText.includes(profiles[decisionOf(changedText)]),
    'the selected speaker profile in the prompt must follow the updated decision',
  )
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'this entry must be checked as an orchestration plugin')
  let service
  try {
    service = ctx.reflect.get(SERVICE)
  } catch {
    service = undefined
  }
  assert.ok(service, 'installed plugin must publish the real service ' + SERVICE + ' through ctx.provide')

  let baselineRound = 0
  let bashFailureBody = ''

  await runTask({
    prompt: 'PROTAGENTS-ACCEPTANCE: continue the group chat and repair the failing step before reporting.',
    responses: [
      { tool: 'bash', arguments: { command: 'exit 3', description: 'protagents acceptance: failing step for critic routing' } },
      { tool: 'bash', arguments: { command: 'printf PROTAGENTS-RECOVERED', description: 'protagents acceptance: successful repair step' } },
      'FINAL: the failing step was diagnosed and the repair executed.',
    ],
    async before(agent) {
      const agentServiceCtx = agent && agent.ctx && agent.ctx.reflect ? agent.ctx.reflect.get(SERVICE) : undefined
      const live = agentServiceCtx || service
      const snapshot = live.current()
      baselineRound = snapshot.round
      assert.ok(Number.isInteger(baselineRound) && baselineRound >= 0, 'the manager round must be readable before the turn')
      assert.deepEqual([...snapshot.participants].sort(), [...ROLES].sort(), 'the real Agent turn must run with the full four-role roster')

      const definitions =
        typeof ctx.tools.definitions === 'function'
          ? await ctx.tools.definitions(agent)
          : typeof ctx.tools.schemas === 'function'
            ? ctx.tools.schemas()
            : []
      const list = Array.isArray(definitions) ? definitions : definitions && Array.isArray(definitions.tools) ? definitions.tools : []
      const bash = list.find((definition) => definition && definition.name === 'bash')
      assert.ok(bash, 'the real Agent turn needs the native bash tool for the execution step')
      const parameters = bash.parameters || bash.inputSchema || {}
      const required = Array.isArray(parameters.required) ? parameters.required : []
      assert.ok(required.includes('command'), 'native bash must require the command argument')
      assert.ok(required.includes('description'), 'native bash must require the description argument')
    },
    after(agent, { requests, events }) {
      assert.equal(requests.length, 3, 'the orchestration task must use exactly three real model steps')
      const first = requestText(requests[0])
      const second = requestText(requests[1])
      const third = requestText(requests[2])

      // 1. The real first model step sees the manager decision and profile.
      assert.ok(first.includes('participants: user_proxy, planner, assistant, critic'), 'the model must see the group roster')
      assert.equal(decisionOf(first), 'planner', 'a fresh chat must start by handing the turn to the planner')
      assert.match(first, /develop a plan/i, 'the first request must carry the selected planner profile')
      assert.equal(/executionFailed:\s*true/.test(first), false, 'a fresh chat must not claim a failure before any execution')

      // 2. The real failing bash step must be observable and must be ingested.
      const toolCalls = events.filter((event) => event.type === 'tool/call')
      const toolResults = events.filter((event) => event.type === 'tool/result')
      assert.equal(toolCalls.length, 2, 'the assistant role must execute two real tool calls in this task')
      assert.equal(toolResults.length, 2, 'both real tool calls must return a result')
      const failingResult = toolResults[0] && toolResults[0].data && toolResults[0].data.message
      assert.ok(failingResult, 'the failing tool call must produce a real tool/result event')
      bashFailureBody = contentText(failingResult.content)
      assert.ok(bashFailureBody.includes('[exit code: 3]'), 'the deterministic bash step must really fail with exit code 3, got: ' + bashFailureBody.slice(0, 300))

      // 3. The failure must drive the next speaker (critic) and its corrective profile.
      assert.match(second, /executionFailed:\s*true/, 'the manager must ingest the real tool failure before the next model step')
      assert.equal(decisionOf(second), 'critic', 'a real execution failure must route the next model step to the critic')
      assert.match(second, /double-check the plan/i, 'the failed step must deliver the critic profile for corrective feedback')
      const firstRound = roundOf(first)
      const secondRound = roundOf(second)
      assert.ok(firstRound !== undefined && secondRound !== undefined, 'both requests must expose the manager round')
      assert.ok(secondRound > firstRound, 'the manager round must advance from the real planner reply: ' + firstRound + ' -> ' + secondRound)

      // 4. The successful repair must clear the failure and change the routing.
      assert.match(third, /executionFailed:\s*false/, 'a successful tool result must clear the failure signal for the next step')
      assert.notEqual(decisionOf(third), 'critic', 'after a successful repair the manager must stop routing to the critic')

      // 5. The manager state must have been advanced by the real session events.
      const live = agent && agent.ctx && agent.ctx.reflect ? agent.ctx.reflect.get(SERVICE) : service
      const snapshot = live.current()
      assert.ok(snapshot.round >= baselineRound + 2, 'each real model reply must advance the manager round: baseline ' + baselineRound + ', now ' + snapshot.round)
      assert.ok(snapshot.transcriptLength >= 2, 'the manager must collect the real replies, transcript length ' + snapshot.transcriptLength)
      assert.ok(ROLES.includes(snapshot.lastSpeaker), 'the manager must attribute the last real reply to a real participant')
      assert.equal(snapshot.hasExecutionResult, true, 'the manager must record the real execution result')
      assert.equal(snapshot.executionFailed, false, 'the manager must reflect the final successful execution')
    },
  })
}