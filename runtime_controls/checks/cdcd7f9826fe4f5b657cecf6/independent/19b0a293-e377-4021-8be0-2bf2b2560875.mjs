// Independent admission check for the paper "Shared ReAct loop with switchable
// context management, planning and tool exposure" (Entry role: orchestration).
//
// The check is written against the real host contract, not against the plugin's
// self-tests or its exported pure functions:
//
//   runtimeCheck(ctx, assert, {entryId, role})
//     The Entry declares role = orchestration and replaces
//     @deepseek-ai/dsh-agent-loop. This phase proves that the replacement is an
//     *AgentFactory assembly* replacement and not a second control loop: the
//     native `agentLoop` service stays mounted, ctx.agents.create() returns the
//     real SDK Agent bound to a real Session, the Agent is published in both
//     registries, its public runtime surface exists, a real maintenance task
//     runs, and ctx.agents.resume() reopens the persisted Session after dispose.
//
//   integrationCheck(ctx, assert, {entryId, role, runTask})
//     Real Agent turns in one fresh Profile with the host's deterministic model
//     adapter. The first three phases deliberately use the Entry's default
//     configuration, so they run even when the Entry publishes no control
//     surface:
//       - one prompt -> final answer: exactly one request and one turn;
//       - update_plan input -> state -> next model input, replacement instead of
//         accumulation, invalid update rejected without becoming plan state;
//       - direct exposure: a task tool is model-visible and directly callable.
//     The remaining phases construct the paper's on/off ablations *inside the
//     same Profile* through the Entry's published control service
//     `mhSharedReactLoop` (configure/status):
//       - planning off: update_plan absent from the real request tools and no
//         plan section in the request;
//       - context management on: a real surface replacement event summarises the
//         old history, the next model input carries exactly one summary, the
//         original prompt is gone, the system message and the most recent tool
//         result survive;
//       - context management off: the full prompt survives, no summary;
//       - search exposure: the task tool is hidden until tool_search, a direct
//         call is denied by the real pre-execute gate, discovery then makes the
//         call executable; direct mode is the contrast;
//       - invalid search input is rejected;
//       - a second Agent cannot use the first Agent's discovery;
//       - maxSteps terminates the turn before an undeclared request;
//       - an expired deadline terminates the turn and does not wedge it.
//
// Not covered, and recorded in review.json: a real LLM's tool-selection policy,
// medical efficacy, cross-Profile persistence and concurrent runs. All prompts,
// plans and identifiers below are synthetic.
//
// The file does not import the Entry, does not construct a fake ctx, does not
// call an external model and is not bound to the old Entry version hash.

import {randomUUID} from 'node:crypto'

const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const ROLE = 'orchestration'
const PLAN_TOOL = 'update_plan'
const SEARCH_TOOL = 'tool_search'
const CONTROL_SERVICE = 'mhSharedReactLoop'
const COMPACT_SUMMARY = 'Earlier turns were compacted'

/** Text blocks of one message or tool result; ignores non-text blocks. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** Text of one session event, accepting both data.message and data bodies. */
function eventText(event) {
  const data = event && event.data
  if (!data) return ''
  return textOf(data.message ? data.message.content : data.content)
}

/** All model-visible message text of one request. */
function requestText(request) {
  return request.messages.map(message => textOf(message.content)).join('\n')
}

/** Only system/developer/user context; used for non-tautological plan checks. */
function contextText(request) {
  return request.messages
    .filter(message => message.role === 'system' || message.role === 'developer' || message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
}

function userText(request) {
  return request.messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
}

function systemText(request) {
  return request.messages
    .filter(message => message.role === 'system' || message.role === 'developer')
    .map(message => textOf(message.content))
    .join('\n')
}

function toolCallEvents(events) {
  return events.filter(event => event.type === 'tool/call')
}

function toolResultEvents(events) {
  return events.filter(event => event.type === 'tool/result')
}

function turnStarts(events) {
  return events.filter(event => event.type === 'turn/start')
}

function turnEnds(events) {
  return events.filter(event => event.type === 'turn/end')
}

function countOccurrences(text, needle) {
  if (!text || !needle) return 0
  return text.split(needle).length - 1
}

function toolNames(request) {
  return (request.tools ?? []).map(tool => tool.name)
}

/** Resolve the Entry's real control/inspection service, or fail with the contract. */
function controlOf(ctx, assert) {
  let service
  try {
    service = ctx.reflect?.get?.(CONTROL_SERVICE)
  } catch (error) {
    assert.ok(false, `ctx.reflect.get('${CONTROL_SERVICE}') threw instead of returning the Entry's control service: ` + (error?.message ?? String(error)))
  }
  assert.ok(service && typeof service === 'object',
    `this orchestration Entry must publish a real control service '${CONTROL_SERVICE}' (ctx.provide / ctx.reflect.get) so a single fresh Profile can run the paper's on/off ablations; received: ${String(service)}`)
  assert.equal(typeof service.configure, 'function',
    `'${CONTROL_SERVICE}.configure(agent, overrides)' must exist so context/planning/exposure can be switched on one real Agent (mount-time constants are not a runtime switch)`)
  assert.equal(typeof service.status, 'function',
    `'${CONTROL_SERVICE}.status(agent)' must expose the paper's execution trace (steps, stopReason, plan, exposure, compaction count)`)
  return service
}

/**
 * Apply a partial override and return the normalized effective config. The
 * control service must merge `components` deeply so an ablation changes exactly
 * one component (the paper's controlled comparison).
 */
function configure(control, agent, overrides, assert) {
  const effective = control.configure(agent, overrides)
  assert.ok(effective && typeof effective === 'object', `${CONTROL_SERVICE}.configure() must return the effective normalized config`)
  return effective
}

function statusOf(control, holder, assert, label) {
  assert.ok(!holder.error, `${label}: control.status(agent) must not throw: ` + (holder.error?.message ?? String(holder.error)))
  const status = holder.value
  assert.ok(status && typeof status === 'object', `${label}: control.status(agent) must return the execution-trace object`)
  return status
}

function planTitles(status) {
  return (status.plan?.steps ?? []).map(step => step.title)
}

/** A task tool that is not one of the two orchestration tools and is safe to call with no args. */
function chooseTargetTool(names) {
  const priority = ['read', 'grep', 'glob', 'write', 'edit', 'bash', 'todo_write']
  for (const name of priority) {
    if (names.includes(name)) return name
  }
  const unsafe = new Set([
    PLAN_TOOL, SEARCH_TOOL, 'ask_user_question', 'present', 'schedule_create', 'schedule_edit',
    'schedule_list', 'schedule_view', 'subagent', 'subagent_fork', 'workflow', 'create_goal',
    'update_goal', 'get_goal', 'job_kill', 'job_output', 'job_list',
  ])
  return names.find(name => !unsafe.has(name)) ?? null
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.ok(ENTRY_PATTERN.test(entryId), 'independent check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(role, ROLE, 'the shared-ReAct-loop Entry declares the orchestration role; received: ' + role)
  assert.equal(typeof ctx.agents?.create, 'function', 'the real ctx.agents service must expose create()')
  assert.equal(typeof ctx.agents?.resume, 'function', 'the real ctx.agents service must expose resume()')
  assert.equal(typeof ctx.sessions?.get, 'function', 'the real ctx.sessions service must expose get()')
  assert.equal(typeof ctx.reflect?.get, 'function', 'runtimeCheck needs the real cordis context with reflect.get()')

  // Replacing the native Entry must leave the native loop service mounted: the
  // Entry is an AgentFactory assembly replacement, not a reimplementation of
  // the ReAct algorithm. A plugin that hides the native loop from the registry
  // and drives agents through a private state machine fails here.
  let nativeLoop
  try {
    nativeLoop = ctx.reflect.get('agentLoop')
  } catch (error) {
    nativeLoop = undefined
  }
  assert.ok(nativeLoop && typeof nativeLoop === 'object', 'the Entry must keep the native @deepseek-ai/dsh-agent-loop service (agentLoop) mounted; replacing the AgentFactory assembly must not replace the shared ReAct lifecycle')
  assert.equal(typeof nativeLoop.create, 'function', 'the native agentLoop service must still expose create()')
  assert.equal(typeof nativeLoop.resume, 'function', 'the native agentLoop service must still expose resume()')

  const cwd = process.cwd()
  const suffix = globalThis.crypto?.randomUUID?.() ?? String(Date.now())
  const sessionId = 'mh-check-' + suffix
  let handle

  try {
    try {
      handle = await ctx.agents.create({sessionId, meta: {cwd}})
    } catch (error) {
      assert.ok(false, 'ctx.agents.create must return the real Agent handle; the installed factory failed: ' + (error?.message ?? String(error)))
    }
    assert.ok(handle && typeof handle === 'object', 'AgentFactory.create must resolve an AgentHandle object')
    assert.ok(handle.agent && typeof handle.agent === 'object', 'AgentHandle must expose the created Agent')
    assert.equal(typeof handle.dispose, 'function', 'AgentHandle must expose dispose()')

    const agent = handle.agent

    assert.ok(agent.session && typeof agent.session === 'object', 'the Agent must expose a real Session object')
    assert.equal(agent.session.id, sessionId, 'the Agent Session must use the caller-supplied session id')
    assert.equal(typeof agent.session.append, 'function', 'the Agent Session must be appendable')
    assert.equal(agent.session.header?.cwd, cwd, 'the Agent Session must carry the requested absolute cwd')
    assert.equal(ctx.sessions.get(sessionId), agent.session, 'the Agent Session must be published in ctx.sessions')
    assert.equal(ctx.agents.get(sessionId), agent, 'the created Agent must be published in ctx.agents')
    assert.equal(typeof agent.id, 'string', 'the Agent must have a stable id')
    assert.ok(agent.id.length > 0, 'the Agent id must not be empty')
    assert.equal(typeof agent.status, 'string', 'the Agent must expose its real status')

    // Real model/inbox/runtime face of the SDK Agent. The paper's components
    // must live inside this agent; a plain object with a custom drive() loop is
    // not an AgentFactory implementation.
    assert.ok(agent.model && typeof agent.model === 'object', 'the Agent must expose the model service, not a string')
    assert.equal(typeof agent.model.current, 'function', 'Agent.model must expose current()')
    assert.equal(typeof agent.model.select, 'function', 'Agent.model must expose select()')
    assert.ok(agent.inbox && typeof agent.inbox === 'object', 'the Agent must expose a real Inbox object')
    assert.ok(Array.isArray(agent.inbox.nextTurn), 'Agent.inbox.nextTurn must be a real pending-turn list')
    assert.ok(Array.isArray(agent.inbox.nextStep), 'Agent.inbox.nextStep must be a real pending-step list')
    assert.equal(typeof agent.inbox.append, 'function', 'Agent.inbox must expose append()')
    assert.equal(typeof agent.inbox.clear, 'function', 'Agent.inbox must expose clear()')
    assert.equal(typeof agent.options, 'object', 'the Agent must expose its AgentOptions')

    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(typeof agent[method], 'function', 'the real SDK Agent must expose ' + method + '()')
    }

    // runMaintenance takes a task that receives an AbortSignal and returns its
    // value; a hand-built `{ok:true}` shape cannot satisfy this.
    const maintenanceValue = await agent.runMaintenance(async signal => {
      assert.ok(signal && typeof signal === 'object' && typeof signal.aborted === 'boolean', 'runMaintenance must pass a real AbortSignal to its task')
      return 'mh-shared-react-loop:maintenance'
    })
    assert.equal(maintenanceValue, 'mh-shared-react-loop:maintenance', 'runMaintenance must return the task result')

    // Real pending-input state with a valid UserMessage contract; clear it so
    // the check leaves no input behind.
    const queued = {
      id: 'mh-check-user-message',
      role: 'user',
      content: [{type: 'text', text: 'MH-CHECK-QUEUED-INPUT'}],
      source: {kind: 'user'},
    }
    agent.inbox.append('next-turn', queued)
    assert.equal(agent.inbox.nextTurn.length, 1, 'appending a real UserMessage must extend the pending-turn list')
    assert.equal(agent.inbox.nextTurn[0].id, queued.id, 'the pending list must carry the appended message identity')
    agent.inbox.clear()
    assert.equal(agent.inbox.nextTurn.length, 0, 'clear() must durably cancel pending input')

    agent.cancel({kind: 'user'})
    await agent.whenIdle()
  } finally {
    if (handle) {
      await handle.dispose()
      assert.equal(ctx.agents.get(sessionId), undefined, 'dispose() must unregister the Agent from ctx.agents')
      assert.equal(ctx.sessions.get(sessionId), undefined, 'dispose() must remove the Agent Session from ctx.sessions')
    }
  }

  // The persisted Session must be resumable through the public registry, and the
  // resumed Agent must be a real published Agent again.
  let resumed
  try {
    resumed = await ctx.agents.resume({resumeSessionId: sessionId})
  } catch (error) {
    assert.ok(false, 'ctx.agents.resume() must reopen the persisted Session through the public registry; it failed: ' + (error?.message ?? String(error)))
  }
  try {
    assert.ok(resumed && typeof resumed === 'object', 'ctx.agents.resume() must resolve an AgentHandle')
    assert.ok(resumed.agent && typeof resumed.agent === 'object', 'resume() must expose the resumed Agent')
    assert.equal(resumed.agent.session?.id, sessionId, 'resume() must reopen the persisted Session id')
    assert.equal(ctx.agents.get(sessionId), resumed.agent, 'the resumed Agent must be published in ctx.agents')
    assert.equal(typeof resumed.dispose, 'function', 'the resumed AgentHandle must expose dispose()')
  } finally {
    await resumed.dispose()
    assert.equal(ctx.agents.get(sessionId), undefined, 'disposing the resumed Agent must unregister it')
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the installed Entry identity')
  assert.ok(ENTRY_PATTERN.test(entryId), 'independent check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(role, ROLE, 'the shared-ReAct-loop Entry declares the orchestration role; received: ' + role)

  const run = globalThis.crypto?.randomUUID?.() ?? String(Date.now())

  // ---------------------------------------------------------------- Phase 1
  // Default configuration: one prompt -> one final answer. This both proves the
  // shared loop's one-turn protocol and reveals the real model-visible tool set
  // used to choose the discovery target for the exposure phases.
  const baselineFinal = 'Baseline answer: no tool needed.'
  const baseline = await runTask({
    prompt: 'MH-BASELINE-' + run + ': answer directly without calling a tool.',
    responses: [baselineFinal],
  })
  assert.equal(baseline.requests.length, 1, 'a direct final answer must stop the shared loop after exactly one model request')
  assert.equal(toolCallEvents(baseline.events).length, 0, 'the direct-answer task must not dispatch a tool call')
  assert.equal(turnStarts(baseline.events).length, 1, 'one prompt must open exactly one turn')
  assert.equal(turnEnds(baseline.events).length, 1, 'the direct-answer turn must be closed exactly once')
  const baselineAssistant = baseline.events.findLast(event => event.type === 'assistant/message')
  assert.ok(baselineAssistant, 'the direct-answer turn must record an assistant message')
  assert.equal(textOf(baselineAssistant.data.message.content), baselineFinal, 'the final answer must be the deterministic model response')

  const availableTools = toolNames(baseline.requests[0])
  assert.ok(availableTools.length > 0, 'the fresh Profile must expose real tools to the Agent')
  assert.ok(availableTools.includes(PLAN_TOOL), 'the default planning component must expose ' + PLAN_TOOL + ' directly')
  assert.ok(!availableTools.includes(SEARCH_TOOL), 'in the default direct exposure mode ' + SEARCH_TOOL + ' must not be model-visible')
  const target = chooseTargetTool(availableTools)
  assert.ok(target, 'the fresh Profile must expose at least one non-orchestration task tool for the tool-exposure phases; visible tools: ' + availableTools.join(', '))

  // ---------------------------------------------------------------- Phase 2
  // Planning: input -> state -> next model input. The second update replaces the
  // first plan instead of accumulating it; the invalid update is rejected by the
  // real tool and never becomes model-visible plan state.
  const firstPlan = [
    {title: 'Review synthetic note MH-A', status: 'in_progress'},
    {title: 'Compute synthetic score MH-B', status: 'pending'},
  ]
  const secondPlan = [
    {title: 'Review synthetic note MH-C', status: 'done'},
    {title: 'Compute synthetic score MH-D', status: 'blocked'},
  ]
  const invalidTitle = 'MH-INVALID-STEP-' + run
  const planFinal = 'Final answer: synthetic plan updated.'
  const planning = await runTask({
    prompt: 'MH-PLAN-' + run + ': keep the current plan up to date, submit one invalid update, then answer briefly.',
    responses: [
      {tool: PLAN_TOOL, arguments: {steps: firstPlan}},
      {tool: PLAN_TOOL, arguments: {steps: secondPlan}},
      {tool: PLAN_TOOL, arguments: {steps: [{title: invalidTitle, status: 'not-a-plan-status'}]}},
      planFinal,
    ],
    before: agent => {
      assert.ok(agent?.ctx?.tools?.get?.(PLAN_TOOL), 'the planning component must register ' + PLAN_TOOL + ' in the real Agent-scoped tool registry')
    },
  })
  assert.equal(planning.requests.length, 4, 'the planning task must make exactly the declared model requests (two updates, one invalid update, final text)')
  const [planRequest1, planRequest2, planRequest3, planRequest4] = planning.requests
  assert.ok(toolNames(planRequest1).includes(PLAN_TOOL), PLAN_TOOL + ' must be model-visible before the first update')
  assert.ok(!contextText(planRequest1).includes('MH-A'), 'no plan may be injected before the first update_plan call')

  const planCalls = toolCallEvents(planning.events)
  const planResults = toolResultEvents(planning.events)
  assert.equal(planCalls.length, 3, 'the Agent turn must dispatch exactly the three declared tool calls')
  assert.deepEqual(planCalls.map(call => call.data.name), [PLAN_TOOL, PLAN_TOOL, PLAN_TOOL], 'all three calls must reach ' + PLAN_TOOL)
  assert.equal(planResults.length, 3, 'every declared call must settle with a real tool/result event')
  assert.notEqual(planResults[0].data.message.isError, true, 'the first valid plan must be accepted by the real tool')
  assert.notEqual(planResults[1].data.message.isError, true, 'the replacement plan must be accepted by the real tool')
  assert.equal(planResults[2].data.message.isError, true, 'an unknown plan status must be rejected as a real tool error')
  assert.equal(planResults[2].data.message.toolCallId, planCalls[2].data.callId, 'the rejected update must answer the declared call')

  assert.ok(contextText(planRequest2).includes('MH-A') && contextText(planRequest2).includes('MH-B'), 'after the first update the model input must show the current plan steps MH-A and MH-B')
  assert.ok(contextText(planRequest3).includes('MH-C') && contextText(planRequest3).includes('MH-D'), 'after the replacement the model input must show the new plan steps MH-C and MH-D')
  assert.ok(!contextText(planRequest3).includes('MH-A') && !contextText(planRequest3).includes('MH-B'), 'a plan update must replace the previous plan instead of accumulating stale steps')
  assert.ok(contextText(planRequest4).includes('MH-C') && contextText(planRequest4).includes('MH-D'), 'the rejected update must leave the valid plan in place')
  assert.ok(!contextText(planRequest4).includes(invalidTitle), 'a rejected plan update must never become model-visible plan state')
  assert.equal(planRequest4.messages.filter(message => message.role === 'tool').length, 3, 'the final request must carry all three real tool results, including the error')
  assert.equal(turnStarts(planning.events).length, 1, 'the planning prompt must open exactly one turn')
  assert.equal(turnEnds(planning.events).length, 1, 'the planning turn must be closed exactly once')
  const planAssistant = planning.events.findLast(event => event.type === 'assistant/message')
  assert.ok(planAssistant, 'the planning turn must record the final assistant message')
  assert.equal(textOf(planAssistant.data.message.content), planFinal, 'the planning turn must end with the deterministic final answer')

  // ---------------------------------------------------------------- Phase 3
  // Direct exposure contrast: the target is directly model-visible and a direct
  // call is not rejected by a discovery gate.
  const direct = await runTask({
    prompt: 'MH-DIRECT-' + run + ': call the given task tool once, then answer.',
    responses: [
      {tool: target, arguments: {}},
      'Direct answer after the task tool.',
    ],
  })
  assert.equal(direct.requests.length, 2, 'the direct-exposure task must make exactly the declared model requests')
  assert.ok(toolNames(direct.requests[0]).includes(target), 'direct exposure must list the task tool ' + target + ' in the model request')
  assert.ok(!toolNames(direct.requests[0]).includes(SEARCH_TOOL), 'direct exposure must not add ' + SEARCH_TOOL + ' to the model request')
  const directCalls = toolCallEvents(direct.events)
  const directResults = toolResultEvents(direct.events)
  assert.equal(directCalls.length, 1, 'the direct-exposure task must dispatch exactly one tool call')
  assert.equal(directCalls[0].data.name, target, 'the direct call must reach the chosen task tool')
  assert.equal(directResults.length, 1, 'the direct call must settle with a tool/result event')
  assert.ok(!/not discovered|call tool_search first/i.test(eventText(directResults[0])), 'direct exposure must not reject the task tool as undiscovered; result: ' + eventText(directResults[0]))

  // ---------------------------------------------------------------- Phase 4
  // From here the check needs the Entry's real control surface. Without it a
  // fresh Profile can only observe one mount-time configuration, so the paper's
  // switches cannot be accepted as executed mechanisms.
  const control = controlOf(ctx, assert)

  // Planning off on a real Agent: the tool must leave the model-visible tool
  // list and the plan section must not be injected.
  const planningOffHolder = {}
  const planningOff = await runTask({
    prompt: 'Answer this synthetic prompt directly.',
    responses: ['Planning-off answer.'],
    before: agent => {
      const effective = configure(control, agent, {components: {planning: false}}, assert)
      assert.equal(effective.components?.planning, false, 'configure(planning:false) must return the effective disabled component')
    },
    after: agent => {
      try {
        planningOffHolder.value = control.status(agent)
      } catch (error) {
        planningOffHolder.error = error
      }
    },
  })
  assert.equal(planningOff.requests.length, 1, 'the planning-off task must make exactly the declared final request')
  assert.ok(!toolNames(planningOff.requests[0]).includes(PLAN_TOOL), 'with planning off ' + PLAN_TOOL + ' must not be model-visible')
  assert.ok(!/Current plan|Plan progress/i.test(contextText(planningOff.requests[0])), 'with planning off no plan section may be injected into the request')
  const planningOffStatus = statusOf(control, planningOffHolder, assert, 'planning off')
  assert.equal(planningOffStatus.config?.components?.planning, false, 'status() must report the per-Agent disabled planning component')
  assert.equal(planStatusLength(planningOffStatus), 0, 'with planning off no plan state may be created')

  // ---------------------------------------------------------------- Phase 5
  // Context management ON: the user prompt is long enough to cross the declared
  // threshold. After the first tool step the old surface is replaced by a
  // summary; the next model input must carry exactly one summary, the original
  // long prompt must be gone, and the system message plus the most recent tool
  // result must survive.
  const compactMarker = 'MH-COMPACT-PROMPT-' + run
  const recentTitle = 'MH-RECENT-' + run
  const filler = 'z'.repeat(6000)
  const longPrompt = compactMarker + ' ' + filler + ' Update the plan, then answer.'
  const compactOnHolder = {}
  const compactOn = await runTask({
    prompt: longPrompt,
    responses: [
      {tool: PLAN_TOOL, arguments: {steps: [{title: recentTitle, status: 'in_progress'}]}},
      'Compacted final answer.',
    ],
    before: agent => {
      const effective = configure(control, agent, {
        components: {contextManagement: true, planning: true},
        inputBudget: 800,
        reserveRatio: 0,
        compactAt: 0.8,
        keepRecent: 2,
        maxSteps: 8,
        maxElapsedMs: 60000,
      }, assert)
      assert.equal(effective.components?.contextManagement, true, 'configure(contextManagement:true) must return the effective enabled component')
      assert.equal(effective.inputBudget, 800, 'configure must return the effective input budget')
    },
    after: agent => {
      try {
        compactOnHolder.value = control.status(agent)
      } catch (error) {
        compactOnHolder.error = error
      }
    },
  })
  assert.equal(compactOn.requests.length, 2, 'the compaction task must make exactly the declared model requests (tool step, then final)')
  const [compactRequest1, compactRequest2] = compactOn.requests
  assert.ok(userText(compactRequest1).includes(compactMarker), 'the first request must carry the submitted prompt marker')
  assert.ok(userText(compactRequest1).includes(filler), 'the first request must carry the full long prompt')

  const summaryMessages = compactRequest2.messages.filter(message => textOf(message.content).includes(COMPACT_SUMMARY))
  assert.equal(summaryMessages.length, 1, 'the post-compaction request must carry exactly one summary message')
  assert.ok(textOf(summaryMessages[0].content).includes(compactMarker), 'the summary must cover the shadowed user prompt')
  assert.equal(countOccurrences(requestText(compactRequest2), compactMarker), 1, 'the model input must carry the summary once, not the summary plus the original prompt')
  assert.ok(!requestText(compactRequest2).includes(filler), 'the original long prompt must be removed from the model input after the surface replacement')
  assert.ok(!systemText(compactRequest2).includes(COMPACT_SUMMARY), 'the summary must be a user-surface replacement, not a rewrite of the system prompt')
  assert.equal(compactRequest2.messages[0]?.role, 'system', 'the leading system message must survive the surface replacement')
  assert.ok(textOf(compactRequest2.messages[0]?.content).length > 0, 'the leading system message must keep its text after compaction')
  assert.ok(compactRequest2.messages.filter(message => message.role === 'tool').some(message => textOf(message.content).includes(recentTitle)), 'the most recent tool result must survive compaction (keepRecent)')
  assert.ok(contextText(compactRequest2).includes(recentTitle), 'the current plan section must still show the recent step after compaction')

  const summaryEvents = compactOn.events.filter(event => event.type === 'user/message' && eventText(event).includes(COMPACT_SUMMARY))
  assert.equal(summaryEvents.length, 1, 'compaction must append exactly one real summary surface event')
  const shadowedSeqs = summaryEvents[0].sourceEventSeqs ?? summaryEvents[0].data?.sourceEventSeqs
  assert.ok(Array.isArray(shadowedSeqs) && shadowedSeqs.length > 0, 'the summary event must cite the shadowed source events instead of deleting history')
  assert.ok(summaryEvents[0].seq > Math.min(...shadowedSeqs), 'the summary event must be appended after the events it shadows')
  assert.equal(turnStarts(compactOn.events).length, 1, 'the compaction prompt must open exactly one turn')
  assert.equal(turnEnds(compactOn.events).length, 1, 'the compaction turn must be closed exactly once')
  const compactOnStatus = statusOf(control, compactOnHolder, assert, 'compaction on')
  assert.ok(compactOnStatus.context?.compactions >= 1, 'status() must report at least one real compaction for the Agent')

  // ---------------------------------------------------------------- Phase 6
  // Context management OFF contrast: the same long prompt must stay intact and
  // no summary may be produced.
  const compactOffHolder = {}
  const compactOff = await runTask({
    prompt: longPrompt,
    responses: [
      {tool: PLAN_TOOL, arguments: {steps: [{title: recentTitle, status: 'in_progress'}]}},
      'Uncompacted final answer.',
    ],
    before: agent => {
      configure(control, agent, {
        components: {contextManagement: false, planning: true},
        inputBudget: 800,
        reserveRatio: 0,
        compactAt: 0.8,
        keepRecent: 2,
        maxSteps: 8,
        maxElapsedMs: 60000,
      }, assert)
    },
    after: agent => {
      try {
        compactOffHolder.value = control.status(agent)
      } catch (error) {
        compactOffHolder.error = error
      }
    },
  })
  assert.equal(compactOff.requests.length, 2, 'the context-off task must make exactly the declared model requests')
  const compactOffRequest2 = compactOff.requests[1]
  assert.ok(userText(compactOffRequest2).includes(compactMarker), 'with context management off the original prompt must still be in the model input')
  assert.ok(userText(compactOffRequest2).includes(filler), 'with context management off the full long prompt must survive')
  assert.equal(countOccurrences(requestText(compactOffRequest2), compactMarker), 1, 'the original prompt must appear exactly once')
  assert.ok(!requestText(compactOffRequest2).includes(COMPACT_SUMMARY), 'with context management off no compaction summary may be injected')
  const compactOffStatus = statusOf(control, compactOffHolder, assert, 'compaction off')
  assert.equal(compactOffStatus.context?.compactions, 0, 'with context management off status() must report zero compactions')

  // ---------------------------------------------------------------- Phase 7
  // Search exposure: the task tool is hidden, a direct call is denied by the
  // real pre-execute gate, tool_search discovers it, and the same call then
  // executes. This is the paper's "must discover before call" failure mode.
  const searchHolder = {}
  const search = await runTask({
    prompt: 'MH-SEARCH-' + run + ': the task tool is hidden; discover it before using it.',
    responses: [
      {tool: target, arguments: {}},
      {tool: SEARCH_TOOL, arguments: {query: target}},
      {tool: target, arguments: {}},
      'Search-mode final answer.',
    ],
    before: agent => {
      configure(control, agent, {
        components: {contextManagement: false, planning: true, toolExposure: {enabled: true, mode: 'search'}},
        maxSteps: 20,
        maxElapsedMs: 60000,
      }, assert)
    },
    after: agent => {
      try {
        searchHolder.value = control.status(agent)
      } catch (error) {
        searchHolder.error = error
      }
    },
  })
  assert.equal(search.requests.length, 4, 'the search-mode task must make exactly the declared model requests (denied call, discovery, allowed call, final)')
  const searchTools1 = toolNames(search.requests[0])
  assert.ok(searchTools1.includes(SEARCH_TOOL), 'search mode must expose ' + SEARCH_TOOL + ' to the model')
  assert.ok(!searchTools1.includes(target), 'search mode must hide the task tool ' + target + ' until discovery')
  assert.ok(searchTools1.includes(PLAN_TOOL), 'the planning tool stays directly exposed in search mode')
  assert.ok(/tool_search/i.test(contextText(search.requests[0])), 'search mode must inject a discovery instruction into the request context')

  const searchCalls = toolCallEvents(search.events)
  const searchResults = toolResultEvents(search.events)
  assert.equal(searchCalls.length, 3, 'the search-mode task must dispatch exactly the three declared calls')
  assert.equal(searchCalls[1].data.name, SEARCH_TOOL, 'the discovery step must call ' + SEARCH_TOOL)
  assert.equal(searchResults.length, 3, 'every search-mode call must settle with a tool/result event')
  assert.equal(searchResults[0].data.message.isError, true, 'an undiscovered direct call must fail inside the real Agent turn')
  assert.ok(/not discovered/i.test(eventText(searchResults[0])), 'the undiscovered call must be rejected with the discovery error; result: ' + eventText(searchResults[0]))
  assert.notEqual(searchResults[1].data.message.isError, true, 'a valid tool_search must succeed')
  assert.ok(eventText(searchResults[1]).includes(target), 'tool_search must return the requested task tool')
  assert.ok(!/not discovered/i.test(eventText(searchResults[2])), 'after discovery the same task tool must no longer be rejected as undiscovered; result: ' + eventText(searchResults[2]))
  assert.equal(turnStarts(search.events).length, 1, 'the search prompt must open exactly one turn')
  assert.equal(turnEnds(search.events).length, 1, 'the search turn must be closed exactly once')
  const searchStatus = statusOf(control, searchHolder, assert, 'search mode')
  assert.ok(Array.isArray(searchStatus.exposure?.discovered) && searchStatus.exposure.discovered.includes(target), 'status() must record the discovered task tool for this Agent')
  assert.ok(searchStatus.exposure?.rejectedCalls >= 1, 'status() must record the rejected undiscovered call')
  assert.ok(searchStatus.exposure?.discoveryCalls >= 1, 'status() must record the discovery call')

  // ---------------------------------------------------------------- Phase 8
  // Invalid discovery input and cross-Agent isolation. Agent B starts with no
  // discovery state, so Agent A's grant must not leak; an empty query is a real
  // tool error and must not grant anything.
  const isolationHolder = {}
  const isolation = await runTask({
    prompt: 'MH-ISOLATION-' + run + ': call the task tool once, then submit an empty tool_search query.',
    responses: [
      {tool: target, arguments: {}},
      {tool: SEARCH_TOOL, arguments: {query: ''}},
      'Isolation final answer.',
    ],
    before: agent => {
      configure(control, agent, {
        components: {contextManagement: false, planning: true, toolExposure: {enabled: true, mode: 'search'}},
        maxSteps: 20,
        maxElapsedMs: 60000,
      }, assert)
    },
    after: agent => {
      try {
        isolationHolder.value = control.status(agent)
      } catch (error) {
        isolationHolder.error = error
      }
    },
  })
  assert.equal(isolation.requests.length, 3, 'the isolation task must make exactly the declared model requests (denied call, invalid search, final)')
  const isolationResults = toolResultEvents(isolation.events)
  assert.equal(isolationResults.length, 2, 'the isolation task must settle both tool calls')
  assert.equal(isolationResults[0].data.message.isError, true, 'a new Agent must not inherit another Agent\'s discovery grant')
  assert.ok(/not discovered/i.test(eventText(isolationResults[0])), 'the new Agent\'s direct call must be rejected as undiscovered')
  assert.equal(isolationResults[1].data.message.isError, true, 'an empty tool_search query must be rejected')
  assert.ok(/query/i.test(eventText(isolationResults[1])), 'the invalid search error must name the query input; result: ' + eventText(isolationResults[1]))
  const isolationStatus = statusOf(control, isolationHolder, assert, 'cross-Agent isolation')
  assert.equal(isolationStatus.exposure?.discovered?.length, 0, 'an empty query must not discover or grant any tool')
  assert.ok(isolationStatus.exposure?.rejectedCalls >= 1, 'the isolated Agent must record its own rejected call')

  // ---------------------------------------------------------------- Phase 9
  // Step budget: maxSteps=2 means exactly two model requests; the third declared
  // response must never be requested, and the turn must still close.
  const budgetHolder = {}
  const budget = await runTask({
    prompt: 'MH-BUDGET-' + run + ': keep updating the plan until the step budget stops you.',
    responses: [
      {tool: PLAN_TOOL, arguments: {steps: [{title: 'MH-BUDGET-A-' + run, status: 'in_progress'}]}},
      {tool: PLAN_TOOL, arguments: {steps: [{title: 'MH-BUDGET-B-' + run, status: 'done'}]}},
      'This third response must never be requested.',
    ],
    before: agent => {
      configure(control, agent, {
        components: {contextManagement: true, planning: true},
        maxSteps: 2,
        inputBudget: 65536,
        compactAt: 0.95,
        maxElapsedMs: 60000,
      }, assert)
    },
    after: agent => {
      try {
        budgetHolder.value = control.status(agent)
      } catch (error) {
        budgetHolder.error = error
      }
    },
  })
  assert.equal(budget.requests.length, 2, 'maxSteps=2 must stop the loop at exactly two model requests, before the undeclared third response')
  assert.equal(toolCallEvents(budget.events).length, 2, 'both declared budget steps must dispatch')
  assert.equal(turnStarts(budget.events).length, 1, 'the budget prompt must open exactly one turn')
  assert.equal(turnEnds(budget.events).length, 1, 'a step-budget stop must close the turn exactly once instead of wedging it')
  assert.ok(!budget.events.some(event => event.type === 'assistant/message' && textOf(event.data.message.content).includes('third response')), 'the undeclared third response must never reach the transcript')
  const budgetStatus = statusOf(control, budgetHolder, assert, 'step budget')
  assert.equal(budgetStatus.stopReason, 'max-steps', 'status() must report the step-budget termination reason')
  assert.ok(budgetStatus.steps >= 2 && budgetStatus.steps <= 3, 'status() must count the two executed steps (a rejected third boundary may also be counted), got ' + budgetStatus.steps)

  // ---------------------------------------------------------------- Phase 10
  // Deadline: an already-expired deadline must stop the turn (at most one model
  // request, depending on when the Agent started measuring) and close it.
  const deadlineHolder = {}
  const deadline = await runTask({
    prompt: 'MH-DEADLINE-' + run + ': the deadline has already expired.',
    responses: [
      {tool: PLAN_TOOL, arguments: {steps: [{title: 'MH-DEADLINE-STEP-' + run, status: 'in_progress'}]}},
      'This deadline response must not be used as a normal final answer.',
    ],
    before: agent => {
      configure(control, agent, {
        components: {contextManagement: true, planning: true},
        maxElapsedMs: 1,
        maxSteps: 50,
        inputBudget: 65536,
        compactAt: 0.95,
      }, assert)
      // Make the declared 1 ms deadline unambiguously elapse before the step
      // boundary, independently of scheduler timing.
      const until = Date.now() + 5
      while (Date.now() < until) {
        // busy-wait only; no host API is stubbed
      }
    },
    after: agent => {
      try {
        deadlineHolder.value = control.status(agent)
      } catch (error) {
        deadlineHolder.error = error
      }
    },
  })
  assert.ok(deadline.requests.length <= 1, 'an expired deadline must allow at most one model request, got ' + deadline.requests.length)
  assert.equal(turnStarts(deadline.events).length, 1, 'the deadline prompt must open exactly one turn')
  assert.equal(turnEnds(deadline.events).length, 1, 'a deadline stop must close the turn exactly once instead of wedging it')
  assert.ok(!deadline.events.some(event => event.type === 'assistant/message' && textOf(event.data.message.content).includes('deadline response must not')), 'the deadline response must not be treated as a normal final answer')
  const deadlineStatus = statusOf(control, deadlineHolder, assert, 'deadline')
  assert.equal(deadlineStatus.stopReason, 'deadline', 'status() must report the deadline termination reason')
  assert.ok(deadlineStatus.steps <= 2, 'status() must not report steps beyond the at-most-one request plus the rejected boundary, got ' + deadlineStatus.steps)
}

/** Defensive read used only by the planning-off assertion. */
function planStatusLength(status) {
  return Array.isArray(status.plan?.steps) ? status.plan.steps.length : 0
}