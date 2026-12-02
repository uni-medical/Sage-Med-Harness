// LOCKED: false
/**
 * Independent acceptance for the DrugMCTS orchestration Entry
 * (role: orchestration, replaces @deepseek-ai/dsh-agent-loop).
 *
 * Paper basis (DrugMCTS, arXiv:2507.07426v1):
 *  - §2.1/§2.3/§2.4: one rollout = UCT selection from the root down to a leaf,
 *    expansion (four distinct answers for every action except protein selection
 *    and End, which produce one child), and termination at an End node. The
 *    action chain is A1 retrieve (deterministic, no model call) -> A2 molecule
 *    analysis -> A3 molecule selection -> A4 interaction analysis -> A5 decision
 *    -> A6 End.
 *  - §2.3: the End node is scored and the score is back-propagated (visits and
 *    value) along the whole path; later rollouts select children by
 *    UCT = Wi/ni + c*sqrt(ln N / ni).
 *  - §2.5/§3.2: after a pre-defined number of rollouts (12 in §3.2) the final
 *    proteins come from majority voting over the rollout answers, top-N.
 *
 * Because these decisions choose the next model/tool call, they are verified
 * only through a real replacement AgentFactory whose turns drive real DSH
 * execution: the live factory-built Agent, the real model requests it produces,
 * the real tool round-trip and the real session events. Pure UCT/vote arithmetic
 * stays in the installation self-test; this file never imports plugin code.
 *
 * Integration cover (four real deterministic-model turns):
 *  - uniform run: 12/12 rollouts, first-root-expansion shape (4/4/1/1 children),
 *    visit-driven descent into root children 2-4, End terminality, value tie in
 *    rollout 5, unanimous vote, successful bash round-trip;
 *  - hot/cold run: different model evidence changes the UCT-chosen branch in
 *    rollout 5 and the voted candidate set (causal reward contrast);
 *  - majority run: repeated terminal candidate with a strict majority over the
 *    other End answers, plus a failing command that is reported and fed back;
 *  - unique run: twelve distinct End answers => full vote tie, top-N selection
 *    and no mid-tree candidate voted.
 */

const CAP = 256
const PAPER_ROLLOUTS = 12
const BRANCHING = 4
const TOP_N = 3
const ACTIONS = ['retrieve', 'analyze_molecule', 'select_molecule', 'analyze_interaction', 'decide', 'end']
const AGENT_METHODS = ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']

/** Text blocks of one message content value; never walks unrelated metadata. */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Model-visible text of one recorded request, from messages[].content only. */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map((message) => contentText(message?.content)).join('\n')
}

/**
 * The MCTS action prompt of one request: the last user message that carries an
 * action decision. Earlier history messages are assistant/tool payloads only.
 */
function actionPromptText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const text = contentText(message?.content)
    if (/(analyze_molecule|select_molecule|analyze_interaction|decide|end|retrieve)/.test(text) && /branch/i.test(text)) {
      return text
    }
  }
  return ''
}

/**
 * Parse the action decision that produced one real model request. Evidence
 * lines are split first and each selected line is normalised; the request is
 * never folded into a single line.
 */
function parseAction(request) {
  const lines = actionPromptText(request).split(/\r?\n/)
  let action = null
  let branch = null
  let prior = null
  for (const rawLine of lines) {
    const line = rawLine.trim()
    const match = /(?:MCTS action:|action:)\s*([a-z_]+).*?branch\s*#?\s*(\d+)/i.exec(line)
    if (match && ACTIONS.includes(match[1])) {
      action = match[1]
      branch = Number(match[2])
      continue
    }
    if (/prior branch observation/i.test(line)) {
      prior = line.replace(/^.*?prior branch observation:\s*/i, '').trim()
    }
  }
  return action === null ? null : { action, branch, prior }
}

/** Marker of the parent branch answer carried by one model request. */
function priorMarker(action) {
  const match = /^(RESP\d+)\b/.exec(action?.prior ?? '')
  return match ? match[1] : null
}

function nextAction(action) {
  const index = ACTIONS.indexOf(action)
  return index >= 0 && index < ACTIONS.length - 1 ? ACTIONS[index + 1] : null
}

function responseText(callIndex, protein) {
  return `RESP${callIndex} ${protein} shows plausible binding evidence for the query molecule.`
}

/** Candidate protein named by one deterministic text response (tool calls name none). */
function proteinOfResponse(response) {
  if (typeof response !== 'string') return null
  const match = /protein-[A-Za-z0-9_-]+/.exec(response)
  return match ? match[0] : null
}

const TOOL_CALL = {
  tool: 'bash',
  arguments: {
    description: 'Record the MCTS orchestration tool round-trip marker',
    command: 'printf mcts-tool-ok',
  },
}

const FAILING_TOOL_CALL = {
  tool: 'bash',
  arguments: {
    description: 'Record the MCTS orchestration failing-tool probe',
    command: "printf mcts-tool-failed; exit 3",
  },
}

/**
 * Model answers of one run. The first fourteen calls are structurally fixed
 * (root expansion 4, selection 4, interaction 4, decision 1, End 1); later calls
 * depend on UCT, so the protein pattern is designed to be robust for any
 * completed rollout count:
 *  - uniform:   every answer names one protein -> all terminal scores tie;
 *  - hot-cold:  rollout 1 answers uniquely (a rare End candidate), every answer of
 *               rollout 2 repeats protein-hot, the remaining early branches are
 *               unique again -> the terminal value of rollout 2's branch clearly
 *               dominates, so the next rollout must descend into that branch
 *               instead of the tie-broken first child;
 *  - majority:  the four structurally guaranteed early Ends are unique, every
 *               End after call 44 repeats protein-common -> strict majority 8 vs 4;
 *  - unique:    every answer names its own protein -> twelve distinct End answers.
 */
function proteinAt(mode, index) {
  if (mode === 'uniform') return 'protein-alpha'
  if (mode === 'hot-cold') {
    if (index < 14 || (index >= 24 && index < 44)) return `protein-cold-${index + 1}`
    return 'protein-hot'
  }
  if (mode === 'majority') {
    return index <= 43 ? `protein-unique-${index + 1}` : 'protein-common'
  }
  return `protein-single-${index + 1}`
}

function buildResponses(mode) {
  const responses = new Array(CAP)
  for (let index = 0; index < CAP; index += 1) {
    responses[index] = responseText(index + 1, proteinAt(mode, index))
  }
  responses[12] = mode === 'majority' ? FAILING_TOOL_CALL : TOOL_CALL
  return responses
}

function parseVotes(text) {
  const out = []
  const pattern = /(protein-[A-Za-z0-9_-]+)\s*\((\d+) votes?\)/g
  let match
  while ((match = pattern.exec(text)) !== null) out.push({ protein: match[1], votes: Number(match[2]) })
  return out
}

function toolResultText(event) {
  return contentText(event?.data?.message?.content)
}

// ---------------------------------------------------------------------------
// Runtime: real factory-built Agent from the live host services
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'this Entry must be checked in the orchestration slot')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry identity must be supplied by the host')
  assert.ok(ctx?.agents && typeof ctx.agents.create === 'function', 'the host must expose the real ctx.agents registry')
  assert.ok(ctx?.sessions && typeof ctx.sessions.get === 'function', 'the host must expose the real session store')

  const sessionId = 'entry-runtime-' + Date.now().toString(16) + '-' + Math.random().toString(16).slice(2)
  const cwd = process.cwd()

  // Load-bearing: create() delegates to the factory registered by this Entry.
  // A load failure or another loop owning the slot fails here with evidence.
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } })
  try {
    assert.ok(handle && typeof handle === 'object', 'the factory must return an AgentHandle')
    assert.equal(typeof handle.dispose, 'function', 'the handle must expose dispose()')
    const agent = handle.agent
    assert.ok(agent && typeof agent === 'object', 'the factory must return a live Agent')

    assert.equal(typeof agent.id, 'string', 'the Agent must expose its session-backed id')
    assert.equal(agent.id, sessionId, 'the Agent identity must be the caller-supplied live agent/session id')
    assert.ok(agent.session && typeof agent.session === 'object', 'the Agent must carry a real Session')
    assert.equal(agent.session.id, sessionId, 'the Agent session must use the caller-supplied identity')
    assert.equal(agent.session.header?.cwd, cwd, 'the Agent session must carry the real validated working directory')
    assert.equal(ctx.sessions.get(sessionId), agent.session, 'the factory must publish the live session into the host store')
    assert.equal(ctx.agents.get(sessionId), agent, 'the factory must publish the Agent into the host registry')

    assert.ok(agent.ctx && typeof agent.ctx === 'object', 'the Agent must expose its scoped context')
    assert.ok(agent.options && typeof agent.options === 'object', 'the Agent must expose live options')
    assert.ok(agent.model && typeof agent.model === 'object', 'the Agent must expose the live model accessor')
    assert.equal(typeof agent.model.current, 'function', 'the Agent model accessor must expose current()')
    assert.ok(agent.inbox && typeof agent.inbox === 'object', 'the Agent must expose its pending-work inbox')
    assert.ok(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep), 'the inbox must expose both queues')
    assert.equal(typeof agent.status, 'string', 'the Agent must expose its lifecycle status')
    for (const method of AGENT_METHODS) {
      assert.equal(typeof agent[method], 'function', 'the Agent must implement ' + method + '()')
    }

    let maintenanceRan = false
    const maintained = await agent.runMaintenance(async (signal) => {
      assert.ok(signal instanceof AbortSignal, 'runMaintenance must pass a real AbortSignal')
      maintenanceRan = true
      return 'maintenance-result'
    })
    assert.equal(maintained, 'maintenance-result', 'runMaintenance must preserve the task result')
    assert.equal(maintenanceRan, true, 'runMaintenance must actually run the supplied task')

    await agent.whenIdle()
    assert.equal(agent.status, 'idle', 'a freshly created idle Agent must settle to idle')

    await handle.dispose()
    assert.equal(ctx.agents.get(sessionId), undefined, 'dispose() must unregister the Agent from the host registry')
    assert.equal(ctx.sessions.get(sessionId), undefined, 'dispose() must remove the session from the host store')
  } finally {
    try { await handle.dispose() } catch { /* already disposed */ }
  }
}

// ---------------------------------------------------------------------------
// Integration: four real deterministic-model turns in a fresh DSH Profile
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'this Entry must be checked in the orchestration slot')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry identity must be supplied by the host')
  assert.equal(typeof runTask, 'function', 'the integration harness must provide runTask')
  assert.ok(ctx?.agents && typeof ctx.agents.create === 'function', 'the host must expose the real ctx.agents registry')
  assert.ok(ctx?.tools && typeof ctx.tools.definitions === 'function', 'the host must expose the real tool definitions')

  const checkBashContract = (agent, where) => {
    const definitions = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions), `${where}: ctx.tools.definitions(agent) must return the real definition array`)
    const bash = definitions.find((definition) => definition && definition.name === 'bash')
    assert.ok(bash, `${where}: the live tool service must expose the native bash tool`)
    const parameters = bash.parameters
    assert.ok(parameters && typeof parameters === 'object' && parameters.type === 'object',
      `${where}: bash parameters must be a JSON Schema object`)
    assert.ok(parameters.properties && typeof parameters.properties === 'object',
      `${where}: JSON Schema fields must live in parameters.properties`)
    assert.ok(Array.isArray(parameters.required) && parameters.required.includes('description') && parameters.required.includes('command'),
      `${where}: the deterministic bash call must match the live contract (description and command are required)`)
  }

  const collected = {}

  for (const run of ['uniform', 'hot-cold', 'majority', 'unique']) {
    const promptMarker = `semrev58-mcts-query-${run}`
    const prompt = `Run the DrugMCTS drug-repurposing orchestration for query molecule ${promptMarker} and select candidate target proteins.`
    const responses = buildResponses(run)
    assert.equal(responses.length, CAP, 'the integration turn must declare a bounded deterministic response sequence')
    assert.ok(responses.every((response) => response !== null && response !== undefined),
      'every deterministic response of the bounded sequence must be defined')
    let beforeChecked = false

    const result = await runTask({
      prompt,
      responses,
      before(agent) {
        assert.ok(agent && typeof agent === 'object', 'before() must receive the live Agent')
        assert.equal(typeof agent.id, 'string', 'the live Agent must expose its id')
        assert.equal(ctx.agents.get(agent.id), agent, 'the live Agent must be published in the host registry')
        assert.equal(ctx.sessions.get(agent.id), agent.session, 'the live Agent must own its published session')
        assert.ok(agent.session?.header && typeof agent.session.header.cwd === 'string' && agent.session.header.cwd.length > 0,
          'the Agent session must carry a real working directory')
        checkBashContract(agent, 'before')
        beforeChecked = true
      },
      after(agent, info) {
        assert.equal(beforeChecked, true, 'the live tool contract must have been verified before the turn')
        assert.ok(agent && typeof agent === 'object', 'after() must receive the live Agent')
        const requests = info?.requests
        const events = info?.events
        assert.ok(Array.isArray(requests) && requests.length > 0, 'runTask must return the real model requests')
        assert.ok(Array.isArray(events), 'runTask must return the real session events')

        // Real service call in the post-turn stage: the tool surface is still the
        // live one that the orchestrated turn used.
        checkBashContract(agent, 'after')

        // The user task reaches the model and is persisted as a real message.
        assert.ok(requestText(requests[0]).includes(promptMarker), 'the first model request must carry the user task text')
        const userMessages = events.filter((event) => event && event.type === 'user/message')
        assert.ok(userMessages.some((event) => contentText(event?.data?.content).includes(promptMarker)),
          'the user task must be persisted as a real user/message event')

        // The turn must settle completed, not abort/error with a truncated walk.
        const turnEnds = events.filter((event) => event && event.type === 'turn/end')
        assert.ok(turnEnds.length >= 1, 'the orchestrated turn must persist turn/end')
        assert.equal(turnEnds.some((event) => event?.data?.reason?.kind === 'completed'), true,
          `run ${run}: the orchestrated turn must complete: ` + JSON.stringify(turnEnds.map((event) => event?.data?.reason)))

        assert.ok(requests.length <= CAP,
          `run ${run}: the MCTS turn must terminate inside the declared ${CAP}-response sequence, observed ${requests.length} model requests`)

        const actions = requests.map(parseAction)
        assert.equal(actions.every((action) => action !== null), true,
          `run ${run}: every model request must be an MCTS action decision; a request without an action prompt means the controller is not driving the call`)
        const actionNames = actions.map((action) => action.action)
        assert.equal(actionNames.includes('retrieve'), false,
          `run ${run}: the deterministic Retrieval action must not consume a model call`)

        // A1 retrieval is deterministic; the first model action is A2 and the
        // root expansion creates four distinct children (paper §2.4: 4 answers).
        assert.deepEqual(actionNames.slice(0, 4),
          ['analyze_molecule', 'analyze_molecule', 'analyze_molecule', 'analyze_molecule'],
          `run ${run}: rollout 1 must start at molecule analysis after deterministic retrieval`)
        assert.deepEqual(actions.slice(0, 4).map((action) => action.branch), [1, 2, 3, 4],
          `run ${run}: the first expansion must generate four distinct children`)
        assert.equal(actionNames.filter((name) => name === 'analyze_molecule').length, 4,
          `run ${run}: the root must be expanded once; later rollouts must reuse the existing tree`)

        // Tree extension: each child is a separate node, not a replayed chain.
        assert.deepEqual(actionNames.slice(4, 8),
          ['select_molecule', 'select_molecule', 'select_molecule', 'select_molecule'],
          `run ${run}: molecule selection must follow the analysis action`)
        assert.deepEqual(actions.slice(4, 8).map((action) => action.branch), [1, 2, 3, 4],
          `run ${run}: the molecule-selection expansion must also generate four distinct children`)
        assert.equal(actions.slice(4, 8).every((action) => priorMarker(action) === 'RESP1'), true,
          `run ${run}: the molecule-selection expansion must be prompted with the analysis answer it expands: ` +
            JSON.stringify(actions.slice(4, 8).map(priorMarker)))
        assert.deepEqual(actionNames.slice(8, 12),
          ['analyze_interaction', 'analyze_interaction', 'analyze_interaction', 'analyze_interaction'],
          `run ${run}: interaction analysis must follow the molecule selection action`)
        assert.equal(actions.slice(8, 12).every((action) => priorMarker(action) === 'RESP5'), true,
          `run ${run}: the interaction expansion must hang off the selected molecule-selection answer: ` +
            JSON.stringify(actions.slice(8, 12).map(priorMarker)))
        assert.equal(actions[12].action, 'decide', `run ${run}: decision must follow the interaction analysis`)
        assert.equal(priorMarker(actions[12]), 'RESP9',
          `run ${run}: the decision must be conditioned on the interaction-analysis answer of its own branch`)
        assert.equal(actions[13].action, 'end', `run ${run}: the End action must terminate the first rollout after the decision`)

        // Fixed action budget for the declared strategy: root expansion once,
        // every molecule-analysis child expanded once, one decision and one End
        // per completed rollout (paper §2.3: End nodes stop expansion).
        const selectionCount = actionNames.filter((name) => name === 'select_molecule').length
        assert.equal(selectionCount % BRANCHING, 0,
          `run ${run}: molecule-selection answers must come in expansion sets of ${BRANCHING}, observed ${selectionCount}`)
        assert.ok(selectionCount >= BRANCHING * BRANCHING && selectionCount <= BRANCHING * BRANCHING * PAPER_ROLLOUTS / 2,
          `run ${run}: the four analysis children must be expanded once each and no node may be re-expanded, observed ${selectionCount}`)
        assert.equal(actionNames.filter((name) => name === 'decide').length, PAPER_ROLLOUTS,
          `run ${run}: the paper's 12 rollouts must each reach the decision action, observed ` +
            actionNames.filter((name) => name === 'decide').length)
        const endIndices = actionNames.map((name, index) => name === 'end' ? index : -1).filter((index) => index >= 0)
        assert.equal(endIndices.length, PAPER_ROLLOUTS,
          `run ${run}: the paper's 12 rollouts must each stop at a real End node, observed ${endIndices.length} End actions`)
        assert.ok(requests.length >= 44 + PAPER_ROLLOUTS,
          `run ${run}: 12 complete rollouts need at least the fixed 44 expansion decisions plus one decision and one End per rollout, observed ${requests.length}`)
        assert.equal(endIndices[endIndices.length - 1], requests.length - 1,
          `run ${run}: no model request may follow the last End node of the finite rollout budget`)

        // Visitor/back-propagation structure: every expansion request hangs off
        // the immediately preceding action answer, and End answers are terminal.
        const actionIndexByMarker = new Map()
        actions.forEach((action, index) => {
          actionIndexByMarker.set('RESP' + (index + 1), index)
        })
        for (let index = 4; index < actions.length; index += 1) {
          const action = actions[index]
          const marker = priorMarker(action)
          if (marker === null) {
            assert.equal(typeof responses[index - 1] !== 'string', true,
              `run ${run}: only a tool-call answer may leave the next prompt without an observation, at request ${index + 1}`)
            assert.equal(action.action, 'end',
              `run ${run}: a prompt without a parent observation may only be the End child of the tool-call decision, at request ${index + 1}`)
            continue
          }
          const parentIndex = actionIndexByMarker.get(marker)
          assert.ok(Number.isInteger(parentIndex) && parentIndex < index,
            `run ${run}: request ${index + 1} points at unknown or future parent ${marker}`)
          assert.equal(action.action, nextAction(actions[parentIndex].action),
            `run ${run}: action ${action.action} at request ${index + 1} does not follow its parent action ` +
              `${actions[parentIndex].action} (${marker})`)
          assert.notEqual(actions[parentIndex].action, 'end',
            `run ${run}: the End action must terminate the rollout; request ${index + 1} expanded an End answer`)
        }
        assert.equal(endIndices.every((index) => index > 0 && actionNames[index - 1] === 'decide'), true,
          `run ${run}: every End node must be the single child of a decision node`)

        // Visits drive the tree walk: after rollout 1 the next three rollouts
        // must descend into the still-unvisited root children 2, 3 and 4.
        for (let rollout = 2; rollout <= 4; rollout += 1) {
          const start = 14 + (rollout - 2) * 10
          const action = actions[start]
          assert.ok(action, `run ${run}: the turn must reach rollout ${rollout}`)
          assert.equal(action.action, 'select_molecule',
            `run ${run}: rollout ${rollout} must descend through the visited tree instead of re-expanding the root`)
          assert.equal(priorMarker(action), 'RESP' + rollout,
            `run ${run}: rollout ${rollout} must select the next unvisited root child from its visit count, observed ` +
              `${priorMarker(action)}`)
        }

        // Rollout 5 starts after every root child has one visit, so the UCT
        // value term decides which existing branch is revisited. Re-expanding
        // the root here would mean the walk is not visitor-driven.
        const fifth = actions[44]
        assert.ok(fifth, `run ${run}: the turn must reach a fifth rollout within the declared responses`)
        assert.notEqual(fifth.action, 'analyze_molecule',
          `run ${run}: rollout 5 must reuse the existing four analysis children instead of re-expanding the root`)
        const fifthMarker = priorMarker(fifth)
        assert.ok(fifthMarker !== null,
          `run ${run}: rollout 5 must be prompted with the branch observation it descends from`)
        const fifthParentIndex = Number(fifthMarker.slice(4)) - 1
        assert.ok(Number.isInteger(fifthParentIndex) && fifthParentIndex >= 0 && fifthParentIndex < 44,
          `run ${run}: rollout 5 must descend into a branch that already existed, observed parent ${fifthMarker}`)
        collected[run] = { fifthParent: fifthMarker }

        // Tool round-trip: a model-requested command must execute through the
        // real host tool service and its result must return to later requests.
        const toolResultEvents = events.filter((event) => event && event.type === 'tool/result')
        assert.ok(toolResultEvents.length >= 1, `run ${run}: the orchestrated turn must persist a real tool/result event`)
        const toolCallEvents = events.filter((event) => event && event.type === 'tool/call')
        assert.ok(toolCallEvents.length >= 1, `run ${run}: the orchestrated turn must persist a real tool/call event`)
        const callIds = new Set(toolCallEvents.map((event) => event?.data?.callId).filter((id) => typeof id === 'string'))
        assert.ok(toolResultEvents.some((event) => callIds.has(event?.data?.message?.toolCallId)),
          `run ${run}: tool results must correlate with real tool calls through toolCallId`)

        const toolBodies = toolResultEvents.map(toolResultText).join('\n')
        if (run === 'majority') {
          assert.ok(toolBodies.includes('mcts-tool-failed'),
            `run ${run}: the failing command's output must be captured: ` + JSON.stringify(toolBodies.slice(0, 400)))
          const failureReported = toolBodies.includes('[exit code: 3]') ||
            toolResultEvents.some((event) => event?.data?.message?.isError === true)
          assert.equal(failureReported, true,
            `run ${run}: the non-zero exit of the failing command must be reported, as an exit-code marker or an error result`)
          assert.ok(requests.slice(13).some((request) => requestText(request).includes('mcts-tool-failed')),
            `run ${run}: the failing tool result must be fed back into later real model requests`)
        } else {
          assert.ok(toolBodies.includes('mcts-tool-ok'),
            `run ${run}: the deterministic bash tool output must be captured: ` + JSON.stringify(toolBodies.slice(0, 400)))
          assert.ok(requests.slice(13).some((request) => requestText(request).includes('mcts-tool-ok')),
            `run ${run}: the tool result must be fed back into later real model requests`)
        }

        // Terminal scores -> majority vote over the End answers of the rollouts
        // that actually completed, consistent with the reported execution count.
        const terminalProteins = endIndices.map((index) => proteinOfResponse(responses[index]))
        assert.equal(terminalProteins.every((protein) => typeof protein === 'string'), true,
          `run ${run}: each completed rollout End answer must carry a candidate protein`)
        const counts = new Map()
        for (const protein of terminalProteins) counts.set(protein, (counts.get(protein) ?? 0) + 1)
        const rankedCounts = [...counts.entries()].sort((a, b) => b[1] - a[1])

        const summary = events
          .filter((event) => event && event.type === 'assistant/message')
          .map((event) => contentText(event?.data?.message?.content))
          .filter((text) => /MCTS completed/.test(text))
          .pop()
        assert.ok(summary, `run ${run}: the turn must persist a final MCTS summary assistant message`)
        const header = /MCTS completed (\d+)\s*\/\s*(\d+)\s*rollout/i.exec(summary)
        assert.ok(header, `run ${run}: the final message must report completed/requested rollouts: ` + summary)
        const completed = Number(header[1])
        const requested = Number(header[2])
        assert.equal(requested, PAPER_ROLLOUTS,
          `run ${run}: the controller must run the paper's 12-rollout budget, reported ${requested}`)
        assert.equal(completed, PAPER_ROLLOUTS,
          `run ${run}: all 12 rollouts must complete inside the declared response budget, reported ${completed}/${requested}: ` + summary)
        assert.equal(summary.includes('model-call budget reached'), false,
          `run ${run}: a completed 12-rollout search must not report budget truncation`)
        assert.ok(summary.includes(String(requests.length)),
          `run ${run}: the reported number of executed actions must equal the observed ${requests.length} real model requests`)

        const selected = parseVotes(summary)
        assert.ok(selected.length >= 1, `run ${run}: majority voting must produce at least one candidate: ` + summary)
        assert.equal(selected.length, Math.min(TOP_N, counts.size),
          `run ${run}: top-${TOP_N} voting must select ${Math.min(TOP_N, counts.size)} candidates, observed ${selected.length}`)
        for (const { protein, votes } of selected) {
          assert.ok(counts.has(protein),
            `run ${run}: final candidate ${protein} must be one of the completed rollout End answers, not a mid-tree observation`)
          assert.equal(votes, counts.get(protein),
            `run ${run}: the vote count reported for ${protein} must equal its frequency among completed rollout End answers`)
        }
        assert.equal(selected[0].votes, rankedCounts[0][1],
          `run ${run}: the top selected candidate must carry the highest terminal vote count, observed ` +
            JSON.stringify(selected.map(({ protein, votes }) => [protein, votes])))
        for (let index = 1; index < selected.length; index += 1) {
          assert.ok(selected[index - 1].votes >= selected[index].votes,
            `run ${run}: candidates must be reported in descending vote order`)
        }
        collected[run].selected = selected.map(({ protein }) => protein).sort()
        collected[run].terminalProteins = terminalProteins.slice().sort()
        collected[run].counts = Object.fromEntries(rankedCounts)
        collected[run].completed = completed

        if (run === 'uniform') {
          // Full value tie: every terminal score is identical, so UCT cannot use
          // the value term; votes must be unanimous.
          assert.deepEqual(counts.size, 1,
            'uniform answers must produce one terminal candidate, observed ' + JSON.stringify(collected[run].counts))
          assert.equal(selected.length, 1, 'uniform answers must select exactly one candidate')
          assert.equal(selected[0].protein, 'protein-alpha', 'the unanimous candidate must win')
          assert.equal(selected[0].votes, PAPER_ROLLOUTS, 'all 12 rollouts must vote for the unanimous candidate')
          // A fully tied tree must stay inside the existing branches: the walk
          // revisits an already-created selection node instead of expanding anew.
          assert.equal(actions[fifthParentIndex].action, 'select_molecule',
            'a fully tied UCT comparison must descend through an existing selection node, observed parent action ' +
              actions[fifthParentIndex].action)
        }

        if (run === 'hot-cold') {
          // Different model evidence -> higher terminal value on rollout 2's
          // branch -> the UCT value term must move the next walk and the vote.
          assert.equal(collected[run].fifthParent, 'RESP16',
            'the hot branch answers of rollout 2 must win the UCT comparison at rollout 5, observed parent ' +
              collected[run].fifthParent)
          assert.notEqual(collected[run].fifthParent, collected.uniform?.fifthParent ?? null,
            'different terminal scores must change the UCT-selected branch')
          assert.equal(counts.get('protein-hot'), PAPER_ROLLOUTS - 3,
            'the repeated hot candidate must be the End answer of 9 rollouts, observed ' +
              JSON.stringify(collected[run].counts))
          assert.equal(counts.size, 4, 'the three unique early End answers stay single-vote candidates')
          assert.equal(selected[0].protein, 'protein-hot', 'the repeatedly supported candidate must win the vote')
          assert.equal(selected[0].votes, PAPER_ROLLOUTS - 3, 'the winner must carry its exact End-answer count')
          assert.ok(selected[0].votes > PAPER_ROLLOUTS / 2, 'the winner must hold a strict majority of the 12 rollouts')
        }

        if (run === 'majority') {
          // Strict majority: the repeated terminal candidate must beat all others.
          assert.equal(counts.get('protein-common'), PAPER_ROLLOUTS - 4,
            'the eight End answers after the four guaranteed early branches must repeat protein-common, observed ' +
              JSON.stringify(collected[run].counts))
          assert.equal(counts.size, 5, 'the four early branches contribute one unique candidate each')
          assert.equal(selected[0].protein, 'protein-common', 'the repeated candidate must win the vote')
          assert.equal(selected[0].votes, PAPER_ROLLOUTS - 4, 'the repeated candidate must carry its exact vote count')
          assert.ok(selected[0].votes > PAPER_ROLLOUTS / 2, 'the winner must hold a strict majority of the 12 rollouts')
          assert.ok(selected[0].votes > terminalProteins.length - selected[0].votes,
            'the strict majority must exceed all other End answers combined')
        }

        if (run === 'unique') {
          // Full vote tie: twelve distinct End answers, each with one vote.
          assert.equal(counts.size, PAPER_ROLLOUTS, 'every End answer must be distinct: ' + JSON.stringify(collected[run].counts))
          assert.equal([...counts.values()].every((votes) => votes === 1), true,
            'a full tie means every terminal candidate has exactly one vote')
          assert.equal(selected.length, TOP_N, 'top-N must still select N candidates from an all-equal distribution')
          assert.equal(selected.every(({ votes }) => votes === 1), true,
            'every candidate in a full vote tie must report one vote')
          assert.equal(selected.every(({ protein }) => counts.has(protein)), true,
            'tie-broken candidates must come from the twelve End answers, not from mid-tree analysis answers')
          assert.equal(endIndices.length - selected.length, PAPER_ROLLOUTS - TOP_N,
            'the remaining nine tied End candidates must be left out of the top-3 result')
        }
      },
    })

    assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events),
      'runTask must return {requests, events} for the real turn')
  }

  // Evidence contrast across the same controller with different model answers:
  // reward/UCT must change both the observable branch and the final candidates.
  assert.notEqual(collected.uniform.fifthParent, collected['hot-cold'].fifthParent,
    'different terminal scores must change the UCT-selected branch')
  assert.notDeepEqual(collected.uniform.selected, collected['hot-cold'].selected,
    'different model evidence must change the observable final candidate set')
  assert.notDeepEqual(collected.uniform.terminalProteins, collected['hot-cold'].terminalProteins,
    'the two runs must really submit different End answers to the vote')
  assert.equal(collected.majority.selected[0], 'protein-common',
    'the strict-majority run must keep its repeated candidate as the top result')
  assert.notDeepEqual(collected.majority.selected, collected.uniform.selected,
    'a repeated terminal candidate must be able to change the final vote outcome')
}