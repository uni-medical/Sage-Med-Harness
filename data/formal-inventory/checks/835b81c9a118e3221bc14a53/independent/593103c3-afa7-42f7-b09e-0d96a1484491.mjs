// LOCKED: false
// Independent acceptance checks for the "EmulatRx graph orchestrator" Entry
// (role: orchestration, replaces @deepseek-ai/dsh-agent-loop).
//
// Written by the independent reviewer and frozen once the real Entry check
// runs. It encodes the acceptance contract; it is not a copy of tests.mjs.
//
// Paper basis (Li et al., Nat Commun 2026, "Empowering clinical trial design
// with agentic intelligence and real-world data"):
//   - Five LLM agents (Supervisor, Trialist, Informatician, Clinician,
//     Statistician) are graph nodes; "EmulatRx acts not as an unstructured
//     chatbot but as a structured system built on LangGraph, which enforces a
//     strict Graph-Based Control Flow ... transitions (handoffs) between them
//     act as directed edges governed by explicit logic."
//   - Core pipeline: Supervisor -> Trialist -> Informatician -> Statistician
//     -> Supervisor (Fig. 1c); the Supervisor "determines the start or end of
//     the workflow".
//   - Dynamic feedback edges are part of the mechanism, not cosmetic: "the
//     Informatician can consult the Clinician when facing data sparsity or
//     missing covariates"; after covariate imbalance the Statistician
//     "consulted the Clinician, who advised dropping the eosinophil count".
//   - All conversation history and data transformations live in "a
//     centralized, serializable state object, allowing the complete progress
//     of tasks to be inspected and reproduced".
//
// Because this Entry declares it REPLACES @deepseek-ai/dsh-agent-loop it must
// contribute a complete SDK AgentFactory (real Session, published registry and
// store entries, real AgentModel/Inbox, send/followup/steer/inject/cancel/
// whenIdle/runMaintenance, create + resume), not a custom "run" facade.
//
// Node execution protocol verified by integrationCheck (deterministic, no
// external model request):
//   - one model request per executed graph node, in graph order;
//   - each request's system message carries exactly one "Node role: <Role>"
//     marker, so the executed node is observable in the real request stream;
//   - every node request carries the original user task; a request carries the
//     outputs of all previously executed nodes (centralized state hand-off) and
//     never the output of the node it is about to run (no pre-baked answers);
//   - Supervisor "DECISION: CONTINUE" starts the pipeline, "DECISION: FINISH"
//     terminates through the done node; with only FINISH the graph must stop
//     before any specialist node;
//   - Informatician / Statistician "NEEDS_CLINICAL_REVIEW: true" selects the
//     dynamic feedback edge to the Clinician; "false" advances;
//   - the Clinician default return is the Statistician;
//   - node model outputs are written back into the serializable agent.state,
//     which retains the original task and round-trips through JSON.
//
// Interface corrections against the previous frozen check (justified in
// review.json): cross-scope Cordis service proxies are not compared by
// identity (agent.ctx.sessions === ctx.sessions); shared-host behaviour is
// verified through session visibility, registry membership and real behaviour.
// Error wording is never matched, only documented reject behaviour.

const NODE_ROLES = ['supervisor', 'trialist', 'informatician', 'clinician', 'statistician']
const ROLE_MARKER = /\bNode\s+role\s*:\s*([A-Za-z]+)/gi
const PROMPT = 'Design a target trial emulation for hydrocortisone in septic shock using the provided claims cohort.'
const PROMPT_TOKEN = 'hydrocortisone'
const MARKER_VOCABULARY = ['DECISION', 'NEEDS_CLINICAL_REVIEW', 'RETURN_TO', 'Node role']

/** Normalized role of this Entry; the harness may pass a string or the role record. */
function roleName(role) {
  if (typeof role === 'string') return role
  if (role && typeof role === 'object' && typeof role.role === 'string') return role.role
  return undefined
}

/** Text blocks the model can actually see; never a recursive metadata scan. */
function messageTextParts(request) {
  const parts = []
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  for (const message of messages) {
    if (!message) continue
    const content = message.content
    if (typeof content === 'string') {
      parts.push({ role: message.role, text: content })
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        parts.push({ role: message.role, text: block.text })
      }
    }
  }
  return parts
}

function requestText(request) {
  return messageTextParts(request).map((part) => part.text).join('\n')
}

function systemText(request) {
  return messageTextParts(request)
    .filter((part) => part.role === 'system')
    .map((part) => part.text)
    .join('\n')
}

/** All "Node role: X" markers of one request, in order. */
function nodeRoleMarkers(request) {
  const markers = []
  for (const match of systemText(request).matchAll(ROLE_MARKER)) markers.push(match[1].toLowerCase())
  return markers
}

/** Session log without deprecated synchronous snapshots when possible. */
function sessionEvents(session) {
  if (session && typeof session.ownEvents === 'function') return session.ownEvents()
  if (session && typeof session.snapshotEvents === 'function') return session.snapshotEvents()
  return []
}

function clip(text, size = 320) {
  const value = String(text === undefined || text === null ? '' : text)
  return value.length <= size ? value : value.slice(0, size) + '…'
}

/**
 * Deterministic acceptance scenarios. Each entry is a full response sequence
 * consumed by exactly one real Agent turn. tokens[i] is a data-like string
 * unique to responses[i] (absent from every node system prompt and from the
 * other responses) so write-back and hand-off can be attributed exactly.
 */
export const CASES = [
  {
    label: 'pipeline',
    // Supervisor starts, specialists run, Supervisor integrates and terminates.
    responses: [
      'DECISION: CONTINUE. Open the trial emulation pipeline; run tag Q7-CONTINUE.',
      'Trialist: emulation protocol for NCT04134403; exposure hydrocortisone 50 mg every 6 h.',
      'Informatician: 2306 patients assembled; lactate missingness 4.1%; NEEDS_CLINICAL_REVIEW: false.',
      'Statistician: IPTW Cox model; HR 1.2983 (95% CI 1.07-1.58); NEEDS_CLINICAL_REVIEW: false.',
      'DECISION: FINISH. Integrated the intermediate results; run tag Q7-FINISH.',
    ],
    roles: ['supervisor', 'trialist', 'informatician', 'statistician', 'supervisor'],
    edges: [
      'supervisor>trialist',
      'trialist>informatician',
      'informatician>statistician',
      'statistician>supervisor',
      'supervisor>done',
    ],
    tokens: ['Q7-CONTINUE', 'NCT04134403', '4.1%', '1.2983', 'Q7-FINISH'],
    feedback: [],
  },
  {
    label: 'informatician-feedback',
    // Paper Fig. 1c: missingness triggers Informatician -> Clinician; the
    // Clinician's default return goes back to the Statistician.
    responses: [
      'DECISION: CONTINUE. Open the trial emulation pipeline; run tag Q8-CONTINUE.',
      'Trialist: emulation protocol NCT04134411; exposure hydrocortisone; follow-up 90 days.',
      'Informatician: lactate missing in 42.0% of the cohort; NEEDS_CLINICAL_REVIEW: true.',
      'Clinician: use base excess as a surrogate for missing lactate; keep the cohort.',
      'Statistician: complete-case sensitivity analysis; HR 0.8731; NEEDS_CLINICAL_REVIEW: false.',
      'DECISION: FINISH. Integrated the sensitivity result; run tag Q8-FINISH.',
    ],
    roles: ['supervisor', 'trialist', 'informatician', 'clinician', 'statistician', 'supervisor'],
    edges: [
      'supervisor>trialist',
      'trialist>informatician',
      'informatician>clinician',
      'clinician>statistician',
      'statistician>supervisor',
      'supervisor>done',
    ],
    tokens: ['Q8-CONTINUE', 'NCT04134411', '42.0%', 'base excess', '0.8731', 'Q8-FINISH'],
    feedback: ['informatician>clinician'],
  },
  {
    label: 'early-finish',
    // Negative case: the Supervisor decision alone must stop the graph before
    // any specialist node executes; the remaining response budget stays unused.
    responses: [
      'DECISION: FINISH. The request is out of scope; terminate without specialist work; run tag Q9-FINISH.',
    ],
    roles: ['supervisor'],
    edges: ['supervisor>done'],
    tokens: ['Q9-FINISH'],
    feedback: [],
  },
  {
    label: 'statistician-feedback',
    // Paper: the Statistician consults the Clinician on covariate imbalance,
    // refits, and terminates through the Supervisor.
    responses: [
      'DECISION: CONTINUE. Open the trial emulation pipeline; run tag Q10-CONTINUE.',
      'Trialist: emulation protocol NCT04134427; exposure hydrocortisone; 90-day follow-up.',
      'Informatician: 2306 patients assembled; NEEDS_CLINICAL_REVIEW: false.',
      'Statistician: abs_eosinophils SMD 0.24 remains imbalanced; NEEDS_CLINICAL_REVIEW: true.',
      'Clinician: drop the eosinophil count from the covariate set; adjust for SOFA instead.',
      'Statistician: refitted model; HR 0.5913 (95% CI 0.46-0.76); NEEDS_CLINICAL_REVIEW: false.',
      'DECISION: FINISH. Integrated the refitted estimate; run tag Q10-FINISH.',
    ],
    roles: ['supervisor', 'trialist', 'informatician', 'statistician', 'clinician', 'statistician', 'supervisor'],
    edges: [
      'supervisor>trialist',
      'trialist>informatician',
      'informatician>statistician',
      'statistician>clinician',
      'clinician>statistician',
      'statistician>supervisor',
      'supervisor>done',
    ],
    tokens: ['Q10-CONTINUE', 'NCT04134427', '2306', '0.24', 'SOFA', '0.5913', 'Q10-FINISH'],
    feedback: ['statistician>clinician'],
  },
]

/**
 * Runtime-stage acceptance: the installed Entry really published a complete SDK
 * Agent through the host AgentFactory, exposes the centralized graph state, and
 * restores a persisted session through resume. No model request is made here.
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(roleName(role), 'orchestration', 'this Entry must run in the orchestration role')
  assert.ok(ctx && ctx.agents && ctx.sessions, 'runtime check needs the real host agents and sessions services')
  assert.equal(typeof ctx.agents.create, 'function', 'ctx.agents.create must be the real host API')
  assert.equal(typeof ctx.agents.resume, 'function', 'ctx.agents.resume must be the real host API')
  assert.equal(typeof ctx.agents.get, 'function', 'ctx.agents.get must expose the real agent registry')
  assert.equal(typeof ctx.sessions.get, 'function', 'ctx.sessions.get must expose the real session store')
  assert.equal(typeof ctx.sessions.flush, 'function', 'ctx.sessions.flush must be the real host API')

  const cwd = process.cwd()
  const sessionId = 'emulatrx-orchestration-check-' + globalThis.crypto.randomUUID()
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
  assert.ok(handle && handle.agent && typeof handle.dispose === 'function',
    'AgentFactory.createAgent must resolve a real AgentHandle {agent, dispose}')
  const agent = handle.agent

  // ---- complete SDK Agent, not a custom "run" facade ----------------------
  assert.equal(agent.id, sessionId, 'the returned agent id must be the requested session id')
  assert.ok(agent.session && typeof agent.session === 'object', 'agent.session must be the real host Session')
  assert.equal(agent.session.id, sessionId, 'agent.session.id must match the agent id')
  assert.equal(agent.session.header && agent.session.header.cwd, cwd,
    'agent.session.header.cwd must be the real working directory')
  assert.equal(typeof agent.session.append, 'function', 'agent.session must be a real appendable Session')
  assert.equal(typeof agent.ctx, 'object', 'agent.ctx must be the real agent-scoped context')
  assert.equal(typeof agent.ctx.on, 'function', 'agent.ctx must be a real Cordis context')
  assert.equal(typeof agent.options, 'object', 'agent.options must expose the real AgentOptions')
  assert.ok(agent.model && typeof agent.model === 'object', 'agent.model must be a real AgentModel, not null')
  assert.equal(typeof agent.model.current, 'function', 'AgentModel.current() must be available')
  assert.equal(typeof agent.model.select, 'function', 'AgentModel.select() must be available')
  assert.ok(agent.inbox && typeof agent.inbox.append === 'function',
    'agent.inbox must be the real Inbox with append(target, message)')
  assert.ok('hasPending' in agent.inbox, 'agent.inbox must expose the real Inbox projection (hasPending)')
  assert.equal(typeof agent.inbox.claim, 'function', 'agent.inbox must expose Inbox.claim(target, turn)')
  for (const name of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
    assert.equal(typeof agent[name], 'function', 'agent must implement the SDK method ' + name)
  }
  assert.equal(agent.status, 'idle', 'a freshly created graph agent must be idle, got ' + String(agent.status))

  // ---- shared host services: same real session, visible, no proxy identity -
  assert.equal(ctx.sessions.get(sessionId), agent.session,
    'the factory must publish the created session to the host session store')
  assert.equal(ctx.agents.get(sessionId), agent, 'the factory must publish the created agent to the host agent registry')
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    const sessionsService = ctx.reflect.get('sessions')
    assert.ok(sessionsService && typeof sessionsService.get === 'function',
      'the host sessions service must be registered under its declared service name')
    assert.equal(sessionsService.get(sessionId), agent.session,
      'the same real session must be visible through the registered host sessions service')
  }

  // ---- centralized, serializable graph state (proof the replacement loop runs)
  const state = agent.state
  assert.ok(state && typeof state === 'object',
    'the replacement factory must expose its centralized graph state as agent.state; a native ReactLoopAgent has none')
  assert.equal(state.status, 'pending', 'a freshly created graph agent must start in pending status')
  assert.equal(state.currentNode, 'supervisor', 'the declared graph must start at the Supervisor node')
  assert.ok(Array.isArray(state.history) && state.history.length === 0, 'a fresh graph state must have an empty history')
  assert.ok(Array.isArray(state.transitions) && state.transitions.length === 0,
    'a fresh graph state must have no transitions')
  assert.equal(JSON.parse(JSON.stringify(state)).currentNode, 'supervisor',
    'the centralized graph state must be JSON-serializable')

  // ---- real runMaintenance contract: real AbortSignal, job result returned -
  let maintenanceSignalWasLive = false
  const maintenanceResult = await agent.runMaintenance(async (signal) => {
    assert.equal(typeof (signal && signal.addEventListener), 'function',
      'runMaintenance must pass a real AbortSignal to the job')
    maintenanceSignalWasLive = signal.aborted === false
    return 'maintenance-result'
  })
  assert.equal(maintenanceResult, 'maintenance-result',
    'runMaintenance must return the job result, not a hard-coded acknowledgement')
  assert.equal(maintenanceSignalWasLive, true, 'the maintenance signal must be live while the job runs')

  // ---- negative: a duplicate live session id must not be fabricated --------
  await assert.rejects(ctx.agents.create({ sessionId }),
    'creating a second agent on a live session id must reject instead of silently replacing it')

  // ---- real persisted session history, restored by resume -----------------
  const marker = 'resume-probe-' + globalThis.crypto.randomUUID()
  const appended = agent.session.append('user/message', {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: marker }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  assert.ok(appended && typeof appended.seq === 'number', 'the real session must accept a valid user/message event')
  await ctx.sessions.flush(agent.session)

  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
  await handle.dispose()
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose must unregister the agent from the host registry')
  assert.equal(ctx.sessions.get(sessionId), undefined, 'dispose must remove the owned session from the host store')

  const resumedHandle = await ctx.agents.resume({ resumeSessionId: sessionId })
  assert.ok(resumedHandle && resumedHandle.agent && typeof resumedHandle.dispose === 'function',
    'AgentFactory.resume must resolve a real AgentHandle')
  const resumed = resumedHandle.agent
  assert.equal(resumed.id, sessionId, 'resume must reuse the persisted session id')
  assert.equal(resumed.session.id, sessionId, 'resume must load the persisted session, not create an unrelated one')
  assert.equal(ctx.agents.get(sessionId), resumed, 'a resumed agent must be published to the host registry')
  const restored = JSON.stringify(sessionEvents(resumed.session))
  assert.ok(restored.includes(marker),
    'resume must restore the persisted session history; the probe user message is missing after resume')
  assert.ok(resumed.state && typeof resumed.state === 'object', 'a resumed agent must expose its centralized graph state')
  assert.equal(resumed.state.currentNode, 'supervisor', 'a resumed graph agent must restart from the Supervisor node')
  for (const name of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
    assert.equal(typeof resumed[name], 'function', 'a resumed agent must implement the SDK method ' + name)
  }
  resumed.cancel({ kind: 'user' })
  await resumed.whenIdle()
  await resumedHandle.dispose()
  assert.equal(ctx.agents.get(sessionId), undefined, 'dispose after resume must unregister the agent')

  // ---- negative: unknown factory requests must reject, not fake a session --
  await assert.rejects(ctx.agents.create({}),
    'create without a session id must reject instead of fabricating a session')
  await assert.rejects(ctx.agents.resume({ resumeSessionId: 'missing-' + globalThis.crypto.randomUUID() }),
    'resume of an unknown session must reject instead of fabricating an agent')
}

function assertRequests(assert, requests, testCase, label) {
  const roles = testCase.roles
  assert.ok(Array.isArray(requests), label + ': runTask must expose the real model request list')
  assert.equal(requests.length, roles.length,
    label + ': the graph must execute exactly one model request per selected node (' + roles.join(' -> ') +
      '), got ' + requests.length + ' request(s); the node decision, not a static prompt, must drive execution')
  requests.forEach((request, index) => {
    const expected = roles[index]
    const markers = nodeRoleMarkers(request)
    assert.deepEqual(markers, [expected],
      label + ': request ' + (index + 1) + ' must be driven by exactly the ' + expected +
        ' node; markers seen: ' + JSON.stringify(markers) + '; system text: ' + clip(systemText(request)))
    const body = requestText(request)
    assert.ok(body.toLowerCase().includes(PROMPT_TOKEN),
      label + ': request ' + (index + 1) + ' (' + expected + ') does not carry the original user task from the ' +
        'centralized state: ' + clip(body))
    // Centralized-state hand-off: every earlier node output must reach this
    // node prompt, so the agents really respond to one another's results.
    for (let earlier = 0; earlier < index; earlier += 1) {
      assert.ok(body.includes(testCase.tokens[earlier]),
        label + ': request ' + (index + 1) + ' (' + expected + ') does not carry the output of the earlier ' +
          roles[earlier] + ' node ' + JSON.stringify(testCase.tokens[earlier]) + ': ' + clip(body))
    }
    // No pre-baked answer: the node's own future output (and any later node's
    // output) must not be present before that node has run.
    for (let later = index; later < testCase.tokens.length; later += 1) {
      assert.ok(!body.includes(testCase.tokens[later]),
        label + ': request ' + (index + 1) + ' (' + expected + ') already contains the not-yet-produced output ' +
          JSON.stringify(testCase.tokens[later]) + '; the orchestrator must obtain it from the model, not from a fixture')
    }
  })
}

function assertGraphState(assert, agent, testCase, label) {
  const state = agent.state
  assert.ok(state && typeof state === 'object', label + ': agent.state must expose the centralized graph state')
  assert.equal(state.status, 'done', label + ': the graph must reach done status, got ' + String(state.status) +
    ' (' + clip(JSON.stringify(state && state.error)) + ')')
  const transitions = Array.isArray(state.transitions) ? state.transitions : []
  const edges = transitions.map((transition) => String(transition && transition.from) + '>' + String(transition && transition.to))
  assert.deepEqual(edges, testCase.edges,
    label + ': graph transitions must follow the model-driven path ' + testCase.edges.join(', ') + ', got ' + edges.join(', '))
  const feedback = transitions.filter((transition) => transition && transition.label === 'feedback')
    .map((transition) => String(transition.from) + '>' + String(transition.to))
  assert.deepEqual(feedback.sort(), [...testCase.feedback].sort(),
    label + ': exactly the dynamic feedback edges ' + JSON.stringify(testCase.feedback) +
      ' must be marked feedback, got ' + JSON.stringify(feedback))
  const history = Array.isArray(state.history) ? state.history : []
  assert.deepEqual(history.map((entry) => entry && entry.nodeId), testCase.roles,
    label + ': graph history must record exactly the executed nodes, got ' +
      JSON.stringify(history.map((entry) => entry && entry.nodeId)))
  testCase.roles.forEach((nodeId, index) => {
    const entry = history[index] || {}
    assert.ok(String(entry.output === undefined ? '' : entry.output).includes(testCase.tokens[index]),
      label + ': the ' + nodeId + ' model output ' + JSON.stringify(testCase.tokens[index]) +
        ' must be written back into the centralized state for inspection; got ' + clip(entry.output))
  })
  const serialized = JSON.stringify(state)
  assert.ok(serialized.toLowerCase().includes(PROMPT_TOKEN),
    label + ': the centralized state must retain the original user input')
  assert.equal(JSON.parse(serialized).status, 'done',
    label + ': the centralized state must round-trip through JSON with done status')
}

function assertTurnProtocol(assert, events, label) {
  assert.ok(Array.isArray(events), label + ': runTask must expose the real session events')
  const starts = events.filter((event) => event && event.type === 'turn/start')
  const ends = events.filter((event) => event && event.type === 'turn/end')
  assert.ok(starts.length >= 1, label + ': the delivered task must open a real turn')
  assert.equal(ends.length, starts.length, label + ': every turn/start must be paired with one turn/end')
  const byTurn = new Map(ends.map((event) => [event.data && event.data.turn, event]))
  for (const start of starts) {
    const turn = start.data && start.data.turn
    const end = byTurn.get(turn)
    assert.ok(end, label + ': turn ' + String(turn) + ' has no turn/end')
    assert.equal(end.data && end.data.reason && end.data.reason.kind, 'completed',
      label + ': turn ' + String(turn) + ' must end with reason.kind=completed, got ' +
        clip(JSON.stringify(end.data && end.data.reason)))
  }
}

/**
 * Integration-stage acceptance: four deterministic runs in a fresh real DSH
 * profile. The Entry, the task and the provider stay identical; only the model
 * response text changes. The executed node sequence, the transition labels and
 * the write-back into agent.state must change accordingly, which proves the
 * model decisions drive DSH execution instead of a static prompt or an
 * unexecuted state machine.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(roleName(role), 'orchestration', 'this Entry must run in the orchestration role')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask harness')
  assert.ok(ctx && ctx.agents && typeof ctx.agents.get === 'function',
    'integrationCheck needs the real host agent registry')

  const executedPlans = []

  for (const testCase of CASES) {
    const label = '[' + testCase.label + ']'
    let beforeRan = false
    const result = await runTask({
      prompt: PROMPT,
      responses: testCase.responses,
      before(agent) {
        beforeRan = true
        assert.equal(ctx.agents.get(agent.id), agent,
          label + ': the replacement factory must publish the agent to the host registry before the turn')
        assert.ok(agent.state && typeof agent.state === 'object',
          label + ': the agent must expose the centralized graph state before the turn')
        assert.equal(agent.state.currentNode, 'supervisor', label + ': each fresh run must start at the Supervisor node')
      },
      after(agent, { requests, events }) {
        assert.equal(ctx.sessions.get(agent.id), agent.session,
          label + ': the turn must run on the real published session, visible through ctx.sessions.get')
        assertRequests(assert, requests, testCase, label)
        assertGraphState(assert, agent, testCase, label)
        assertTurnProtocol(assert, events, label)
        executedPlans.push((Array.isArray(agent.state.transitions) ? agent.state.transitions : [])
          .map((transition) => String(transition.from) + '>' + String(transition.to)).join(','))
      },
    })
    assert.equal(beforeRan, true, label + ': the task must be started through the real before(agent) hook')
    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events),
      label + ': runTask must return the real {requests, events}')
    assert.equal(result.requests.length, testCase.roles.length,
      label + ': the returned real request list must contain exactly the executed node requests')
  }

  // Cross-run evidence: identical task/provider, different responses -> the
  // really executed plans differ, so the control flow follows the model output.
  assert.equal(executedPlans.length, CASES.length, 'every acceptance case must execute one real turn')
  assert.equal(new Set(executedPlans).size, CASES.length,
    'the executed node plans must differ per model response sequence; identical plans mean the control flow ' +
      'does not follow the node decisions. Plans: ' + JSON.stringify(executedPlans))
  assert.equal(executedPlans[2], 'supervisor>done',
    'the early-finish case must really stop at done without specialist work, got ' + String(executedPlans[2]))
}