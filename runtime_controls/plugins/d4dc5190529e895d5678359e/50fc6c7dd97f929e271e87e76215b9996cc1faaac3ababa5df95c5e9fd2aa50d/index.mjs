// LOCKED: false
// LOCKED: false
/**
 * MIRA-style multi-turn tool-calling orchestrator for a real DSH Agent.
 *
 * Data: the agent's own Session event stream (turn/start, assistant/message,
 * turn/end), the terminal tool's real execution, and the host tool executor
 * (`ctx.tools.execute`). Algorithm: an attach-driven turn policy — every
 * completed model turn is inspected once, the policy decides the next turn
 * (action / plan pause / forced terminal), posts exactly one real follow-up
 * per turn, and settles `done` only when the terminal tool actually ran or
 * when the hard turn cap can no longer be honoured. The policy never injects
 * a fake runner/executor and never fabricates observations.
 *
 * The mechanism is derived from the MIRA paper: 0..N parallel tool calls per
 * turn, structured observations written back into the conversation, an
 * independent plan step over the full history plus prior tool results plus all
 * tool schemas, a single terminal tool (Admission/CloseCase) as the only normal
 * exit, and a hard turn cap of 20 that refuses to loop after it is reached.
 */

import {randomUUID} from 'node:crypto'

/** Plugin name; the installed entry is `@local/entry-<digest>`. */
export const name = 'mira-turn-orchestrator'
/** The turn policy needs the Agent registry (for scoped events) and the real tool service. */
export const inject = ['agents', 'tools']

/** Service key read by the independent acceptance check. */
const SERVICE_NAME = 'miraTurnOrchestrator'
/** Grammar of a concrete model-visible tool name (paper's Admission/CloseCase). */
const TERMINAL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,40}$/
/** Paper-derived hard bounds; the plan step is not counted as an action turn. */
const DEFAULTS = Object.freeze({
  maxTurns: 20,
  maxParallelToolCalls: 8,
  terminalToolName: 'Admission',
  planEveryTurns: 1,
})

/** Build one policy error prefixed with the mechanism name. */
function policyError(message) {
  return new Error(`${name}: ${message}`)
}

/** Extract the message of any thrown value without leaking a raw object. */
function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Concatenate the text blocks of one content array (user or assistant). */
function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block === 'string') return block
      if (block && typeof block.text === 'string') return block.text
      return ''
    })
    .filter((text) => text.length > 0)
    .join('\n')
}

/** Read the assistant text carried by one `assistant/message` event. */
function textOfMessage(message) {
  if (!message || typeof message !== 'object') return ''
  return textOfContent(message.content)
}

/** Bound a notice summary to the host's 120-character convention. */
function boundSummary(text) {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= 120 ? flat : `${flat.slice(0, 119)}…`
}

/** Resolve a positive integer option, rejecting instead of silently clamping. */
function requirePositiveInteger(value, label, fallback) {
  const resolved = value === undefined ? fallback : value
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new TypeError(`${name}: ${label} must be a positive integer, received ${String(value)}`)
  }
  return resolved
}

/** Resolve a non-negative integer option, rejecting instead of silently clamping. */
function requireNonNegativeInteger(value, label, fallback) {
  const resolved = value === undefined ? fallback : value
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new TypeError(`${name}: ${label} must be a non-negative integer, received ${String(value)}`)
  }
  return resolved
}

/** Resolve a concrete terminal tool name. */
function requireTerminalName(value) {
  if (typeof value !== 'string' || !TERMINAL_NAME_RE.test(value)) {
    throw new TypeError(`${name}: terminalToolName must be a concrete tool name matching ${String(TERMINAL_NAME_RE)}, received ${String(value)}`)
  }
  return value
}

/** Validate attach() options and fill the paper defaults. */
function normalizePolicy(options) {
  if (options === undefined) options = {}
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${name}: attach(agent, options) options must be a plain object`)
  }
  return {
    maxTurns: requirePositiveInteger(options.maxTurns, 'maxTurns', DEFAULTS.maxTurns),
    terminalToolName: requireTerminalName(
      options.terminalToolName === undefined ? DEFAULTS.terminalToolName : options.terminalToolName,
    ),
    maxParallelToolCalls: requirePositiveInteger(
      options.maxParallelToolCalls,
      'maxParallelToolCalls',
      DEFAULTS.maxParallelToolCalls,
    ),
    planEveryTurns: requireNonNegativeInteger(options.planEveryTurns, 'planEveryTurns', DEFAULTS.planEveryTurns),
  }
}

/** Reject a value that cannot be the real Agent created by runTask. */
function requireAgent(agent) {
  if (!agent || typeof agent !== 'object') {
    throw new TypeError(`${name}: attach(agent, options) needs the real DSH Agent created by runTask`)
  }
  if (typeof agent.followup !== 'function') {
    throw new TypeError(`${name}: the Agent must expose followup(message) so the policy can drive later turns`)
  }
  if (!agent.session || typeof agent.session !== 'object') {
    throw new TypeError(`${name}: the Agent must expose its live session for turn events`)
  }
  if (typeof agent.id !== 'string' || agent.id === '') {
    throw new TypeError(`${name}: the Agent must expose its session identity`)
  }
  if (!agent.ctx || typeof agent.ctx.on !== 'function') {
    throw new TypeError(`${name}: the Agent must expose its scoped ctx to observe session events`)
  }
}

/** How long a scheduled turn waits for the Agent's current driver to unwind. */
const IDLE_WAIT_MS = 15000

/**
 * Resolve once the real Agent has finished its current driver.
 *
 * A `turn/end` event is published while the Agent loop is still unwinding: the
 * loop only reaches its idle phase after the publication returns. A followup
 * sent from inside that window is written into the inbox but its wake is
 * dropped, so the message would sit there and no further turn would ever start.
 * Waiting for idle first makes the followup open a fresh turn boundary.
 */
function waitForAgentIdle(agent) {
  if (!agent || typeof agent.whenIdle !== 'function') return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`the Agent did not become idle within ${IDLE_WAIT_MS}ms`))
    }, IDLE_WAIT_MS)
    if (timer && typeof timer.unref === 'function') timer.unref()
    Promise.resolve()
      .then(() => agent.whenIdle())
      .then(
        () => {
          clearTimeout(timer)
          resolve()
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
  })
}

/** Normalize one model-shaped batch of tool calls without mutating the caller. */
function normalizeToolCalls(calls) {
  if (!Array.isArray(calls)) {
    throw new TypeError(`${name}: executeToolCalls(calls) must receive an array of {id, name, arguments}`)
  }
  const normalized = []
  const ids = new Set()
  calls.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`${name}: tool call ${index} must be a plain object`)
    }
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `call-${index + 1}`
    if (ids.has(id)) throw new TypeError(`${name}: duplicate tool call id ${JSON.stringify(id)}`)
    ids.add(id)
    const callName = entry.name
    if (typeof callName !== 'string' || callName.trim() === '') {
      throw new TypeError(`${name}: tool call ${id} needs a concrete tool name`)
    }
    const rawArguments = entry.arguments === undefined ? {} : entry.arguments
    if (rawArguments === null || typeof rawArguments !== 'object' || Array.isArray(rawArguments)) {
      throw new TypeError(`${name}: tool call ${id} arguments must be a plain object`)
    }
    normalized.push({id, name: callName, arguments: {...rawArguments}})
  })
  return normalized
}

/** Split a batch into sequential waves of at most `size` calls. */
function chunk(items, size) {
  const waves = []
  for (let start = 0; start < items.length; start += size) waves.push(items.slice(start, start + size))
  return waves
}

/** Canonical observation text of one successful host tool result. */
function observationOf(result) {
  const text = textOfContent(result && result.content)
  if (text) return text
  if (result && result.value !== undefined) {
    try {
      return JSON.stringify(result.value)
    } catch {
      return String(result.value)
    }
  }
  return ''
}

/** Canonical failure text of one failed host tool result. */
function failureOf(result) {
  const structured = result && result.error && typeof result.error.message === 'string' ? result.error.message : ''
  if (structured) return structured
  const text = textOfContent(result && result.content)
  if (text) return text
  const info = result && result.error && result.error.info
  if (info && typeof info.code === 'string') return `tool call failed (${info.code})`
  return 'tool call failed without a diagnostic message'
}

/**
 * Dispatch one call through the real host executor.
 *
 * The host marks any tool without `isConcurrencySafe` (bash included) as
 * `exclusive`, and a batch places such a call in a one-member group — a single
 * batch would therefore serialize the whole burst. Each call is its own real
 * host batch instead; the caller's wave loop bounds the real concurrency at
 * `maxParallel`, and results are merged back in model order.
 */
async function dispatchOne(ctx, entry, context) {
  const base = {id: entry.id, name: entry.name}
  try {
    const batch = await ctx.tools.execute({
      calls: [{type: 'tool-call', id: entry.id, name: entry.name, arguments: JSON.stringify(entry.arguments)}],
      signal: context.signal,
      maxParallelToolCalls: 1,
      ...(context.agent === undefined ? {} : {agent: context.agent}),
    })
    const outcome = batch && Array.isArray(batch.results) ? batch.results[0] : undefined
    const result = outcome && outcome.result
    if (!result) return {...base, ok: false, error: 'the host tool executor returned no result for this call'}
    if (result.isError === true) return {...base, ok: false, error: failureOf(result)}
    return {...base, ok: true, observation: observationOf(result)}
  } catch (error) {
    return {...base, ok: false, error: messageOf(error)}
  }
}

/** Execute model-shaped calls through the real host executor in bounded waves. */
async function executeToolCalls(ctx, calls, options) {
  if (!ctx || !ctx.tools || typeof ctx.tools.execute !== 'function') {
    throw new TypeError(`${name}: a real tool service (ctx.tools.execute) is required to dispatch tool calls`)
  }
  if (options === undefined) options = {}
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError(`${name}: executeToolCalls options must be a plain object`)
  }
  const normalized = normalizeToolCalls(calls)
  const maxParallel = requirePositiveInteger(options.maxParallel, 'maxParallel', DEFAULTS.maxParallelToolCalls)
  const context = {
    agent: options.agent,
    signal: options.signal instanceof AbortSignal ? options.signal : new AbortController().signal,
  }
  const outcomes = []
  for (const wave of chunk(normalized, maxParallel)) {
    const settled = await Promise.all(wave.map((entry) => dispatchOne(ctx, entry, context)))
    for (const outcome of settled) outcomes.push(outcome)
  }
  return outcomes
}

/** Extract the first JSON object from a plan turn's text (plans may be fenced or prefaced). */
function extractJsonObject(text) {
  if (typeof text !== 'string') return undefined
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // fall through to the first balanced object
  }
  const start = trimmed.indexOf('{')
  if (start < 0) return undefined
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < trimmed.length; index += 1) {
    const char = trimmed[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, index + 1))
        } catch {
          return undefined
        }
      }
    }
  }
  return undefined
}

/**
 * Validate the structured plan produced by the independent plan step.
 * @param text - the plan turn's assistant text.
 * @returns `{steps: Array<{index, action, rationale}>}`.
 */
function validatePlan(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw policyError('the plan step produced no text, so no structured plan can be validated')
  }
  const parsed = extractJsonObject(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw policyError('the plan step must return a JSON object, received: ' + boundSummary(text))
  }
  const rawSteps = parsed.steps
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw policyError('the plan object must carry a non-empty "steps" array')
  }
  const steps = rawSteps.map((step, position) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw policyError(`plan step ${position} must be a JSON object`)
    }
    const action = typeof step.action === 'string' ? step.action.trim() : ''
    if (!action) throw policyError(`plan step ${position} needs a non-empty "action" string`)
    const index = Number.isInteger(step.index) ? step.index : position
    const rationale = typeof step.rationale === 'string' ? step.rationale.trim() : ''
    return {index, action, rationale}
  })
  return {steps}
}

/** The independent plan-step invitation (a decision pause, not an action turn). */
function planRequestText() {
  return [
    '计划阶段（独立于行动回合，这是一个决策停顿点）：现在暂停工具调用。',
    '请基于上面的完整对话、此前的全部工具观测结果以及当前可用的工具清单，输出一个结构化计划。',
    '只输出一个 JSON 对象，形如 {"steps":[{"index":0,"action":"要执行的动作与要调用的工具名","rationale":"理由"}]}。',
    '计划必须覆盖到最终如何用终止工具给出病例结论；输出计划后等待下一步指令。',
  ].join('\n')
}

/** The normal continuation instruction for an intermediate action turn. */
function continueInstruction(terminalToolName) {
  return [
    '继续推进本次病例：需要证据就调用真实工具观测，不要臆造观测结果。',
    `当证据足以给出结论时，立即调用终止工具 ${terminalToolName} 结束本次病例回合；该工具是唯一允许的正常结束方式。`,
  ].join('\n')
}

/** The forced-terminal instruction for the last allowed action turn. */
function forcedInstruction(terminalToolName) {
  return [
    `必须在本回合调用终止工具 ${terminalToolName} 结束本次病例回合，这是强制约束，不得绕开。`,
    `调用时给出 decision（必填）与 note；除此之外不要再要求继续探查，也不要把结论只写在文本里。`,
  ].join('\n')
}

/** Render the validated plan into the following action turn. */
function planInstruction(plan, terminalToolName) {
  const lines = plan.steps.map((step, position) => {
    const rationale = step.rationale ? `（${step.rationale}）` : ''
    return `${position + 1}. ${step.action}${rationale}`
  })
  return [
    '计划已通过校验，按下列步骤推进本次病例（不要偏离）：',
    ...lines,
    `执行完成后必须调用终止工具 ${terminalToolName} 结束本次病例回合。`,
  ].join('\n')
}

/** Build one real follow-up message for the next Agent turn. */
function buildFollowup(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{type: 'text', text}],
    source: {kind: 'user'},
  }
}

/**
 * The real terminal tool: a model-visible, schema-validated tool whose
 * successful execution ends the current Agent turn and settles the trace.
 */
function createTerminalTool(toolName, controllers) {
  return {
    name: toolName,
    description: `Terminal tool for this case: call it exactly once when the case decision is final. `
      + `It records the decision and note, ends the current case turn, and is the only normal way to finish. `
      + `终止工具：记录病例的最终处理决策并结束本次病例回合。`,
    parameters: {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          description: 'Final case decision, for example admit / observe / refer / discharge.',
        },
        note: {
          type: 'string',
          description: 'Short rationale recorded together with the decision.',
        },
      },
      required: ['decision'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: {type: 'boolean'},
          decision: {type: 'string'},
          note: {type: 'string'},
        },
        required: ['ok', 'decision', 'note'],
        additionalProperties: false,
      },
      render(_args, value) {
        const decision = value && typeof value.decision === 'string' ? value.decision : ''
        const note = value && typeof value.note === 'string' ? value.note : ''
        return [{type: 'text', text: note ? `${decision}：${note}` : decision}]
      },
    },
    // A terminal call must never share a scheduling group with other calls.
    isConcurrencySafe() {
      return false
    },
    async execute(args, exec) {
      const record = args && typeof args === 'object' ? args : {}
      const decision = typeof record.decision === 'string' && record.decision.trim() !== ''
        ? record.decision.trim()
        : 'admit'
      const note = typeof record.note === 'string' ? record.note : ''
      if (exec && typeof exec.concludeTurn === 'function') exec.concludeTurn()
      const controller = exec ? controllers.get(exec.agent) : undefined
      if (controller) controller.terminate({decision, note})
      return {ok: true, decision, note}
    },
  }
}

/**
 * Install the turn policy on one real Agent.
 * @returns the controller handle exposed to the caller.
 */
function createController(agent, policy, controllers) {
  const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : agent.id
  const state = {
    // Completed action turns of the real case, including the opening intake turn
    // the caller started: the model already worked on the case in that turn, so it
    // counts against the hard cap. Plan pauses are decision steps, not action
    // turns, and never consume the tool-action budget.
    actionTurns: 0,
    forcedSent: false,
    phase: 'action',
    nextPhase: 'action',
    turnText: '',
    settled: false,
  }
  const queue = []
  const waiters = []

  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  // The caller may observe `done` late (or never); an unobserved rejection must
  // not become an unhandled rejection inside the host process.
  done.catch(() => {})

  let stopListening = () => {}

  const settle = (mode, payload) => {
    if (state.settled) return false
    state.settled = true
    try {
      stopListening()
    } catch {
      // a listener already removed with its fiber is not an error
    }
    stopListening = () => {}
    while (waiters.length > 0) {
      const resolve = waiters.shift()
      resolve(undefined)
    }
    queue.length = 0
    if (mode === 'fulfilled') resolveDone(payload)
    else rejectDone(payload)
    return true
  }

  const deliver = (record) => {
    if (state.settled) return
    const resolve = waiters.shift()
    if (resolve) resolve(record)
    else queue.push(record)
  }

  const nextTurnEnd = () => {
    if (state.settled) return Promise.resolve(undefined)
    if (queue.length > 0) return Promise.resolve(queue.shift())
    return new Promise((resolve) => waiters.push(resolve))
  }

  const handleEvent = (session, event) => {
    if (state.settled) return
    if (session && typeof session.id === 'string' && session.id !== sessionId) return
    if (!event || typeof event.type !== 'string') return
    if (event.type === 'turn/start') {
      state.phase = state.nextPhase
      state.nextPhase = 'action'
      state.turnText = ''
      return
    }
    if (event.type === 'assistant/message') {
      const text = textOfMessage(event.data && event.data.message)
      if (text) state.turnText = state.turnText === '' ? text : `${state.turnText}\n${text}`
      return
    }
    if (event.type !== 'turn/end') return
    const record = {reason: event.data && event.data.reason, phase: state.phase, text: state.turnText}
    state.turnText = ''
    deliver(record)
  }

  const startListening = agent.ctx.on('session/event', handleEvent, {global: true})
  if (typeof startListening === 'function') stopListening = startListening

  const scheduleActionTurn = (plan) => {
    const nextTurnIndex = state.actionTurns + 1
    const forced = nextTurnIndex >= policy.maxTurns
    if (forced) state.forcedSent = true
    const parts = []
    if (plan) parts.push(planInstruction(plan, policy.terminalToolName))
    parts.push(forced ? forcedInstruction(policy.terminalToolName) : continueInstruction(policy.terminalToolName))
    return {kind: 'followup', phase: 'action', text: parts.join('\n\n')}
  }

  const decide = (record) => {
    const reason = record.reason
    if (!reason || reason.kind !== 'completed') {
      const kind = reason && typeof reason.kind === 'string' ? reason.kind : 'unknown'
      return {kind: 'reject', error: policyError(`the real Agent turn ended as "${kind}" instead of completing; the orchestration stopped without a terminal conclusion`)}
    }
    if (record.phase === 'plan') {
      let plan
      try {
        plan = validatePlan(record.text)
      } catch (error) {
        return {kind: 'reject', error: policyError(`the plan step did not yield a usable structured plan: ${messageOf(error)}`)}
      }
      // The plan pause decided what to do next; the turn that follows it is the
      // last allowed action turn and must carry the terminal instruction.
      return scheduleActionTurn(plan)
    }
    state.actionTurns += 1
    if (state.actionTurns >= policy.maxTurns) {
      if (state.forcedSent) {
        return {
          kind: 'reject',
          error: policyError(
            `在 ${state.actionTurns} 个行动回合之后仍未调用终止工具 ${policy.terminalToolName}（maxTurns=${policy.maxTurns}）；`
            + `本次病例必须以终止工具结束，编排已停止，不再继续驱动回合。`,
          ),
        }
      }
      return scheduleActionTurn(undefined)
    }
    // A plan pause is inserted between action turns; it is never the last turn,
    // so the forced terminal turn can still follow it.
    if (policy.planEveryTurns > 0 && state.actionTurns % policy.planEveryTurns === 0) {
      return {kind: 'followup', phase: 'plan', text: planRequestText()}
    }
    return scheduleActionTurn(undefined)
  }

  const drive = async () => {
    for (;;) {
      const record = await nextTurnEnd()
      if (!record || state.settled) return
      const decision = decide(record)
      if (decision.kind === 'reject') {
        settle('rejected', decision.error)
        return
      }
      if (state.settled) return
      state.nextPhase = decision.phase
      try {
        // The turn/end event is published while the Agent driver is still
        // unwinding. A followup sent from inside that window is appended to the
        // inbox but its wake is dropped, so the next turn never starts. Wait for
        // the real Agent to reach idle, then open the next turn from there.
        await waitForAgentIdle(agent)
        if (state.settled) return
        agent.followup(buildFollowup(decision.text))
      } catch (error) {
        settle('rejected', policyError(`the next turn could not be scheduled on the real Agent: ${messageOf(error)}`))
        return
      }
    }
  }

  const controller = {
    terminate({decision, note} = {}) {
      if (state.settled) return false
      // actionTurns counts completed action turns; the terminal tool is called
      // inside the running one, which is an action turn too.
      const turns = state.actionTurns + (state.phase === 'action' ? 1 : 0)
      return settle('fulfilled', {
        status: 'terminated',
        terminalTool: policy.terminalToolName,
        taskTurns: turns,
        decision: typeof decision === 'string' ? decision : '',
        note: typeof note === 'string' ? note : '',
      })
    },
    dispose(reason) {
      return settle('rejected', policyError(reason || 'the turn policy was detached before the terminal tool ended the run'))
    },
  }

  const handle = {
    done,
    policy: {...policy},
    terminalToolName: policy.terminalToolName,
    stop() {
      controller.dispose('the orchestration attachment was stopped by the caller')
    },
    state() {
      return {
        actionTurns: state.actionTurns,
        forcedSent: state.forcedSent,
        phase: state.phase,
        nextPhase: state.nextPhase,
        settled: state.settled,
      }
    },
  }

  drive().catch((error) => {
    settle('rejected', policyError(`the turn policy failed: ${messageOf(error)}`))
  })

  controllers.set(agent, controller)
  return handle
}

/** Build the service object provided as `miraTurnOrchestrator`. */
function createService(ctx) {
  const controllers = new WeakMap()
  const registered = new Map()

  const registerTerminal = (toolName) => {
    if (registered.has(toolName)) return
    if (!ctx.tools || typeof ctx.tools.register !== 'function') {
      throw new TypeError(`${name}: ctx.tools.register is required to expose the terminal tool ${toolName}`)
    }
    const dispose = ctx.tools.register(createTerminalTool(toolName, controllers))
    registered.set(toolName, typeof dispose === 'function' ? dispose : () => {})
  }

  // The paper's terminal tool is registered at load time so the model always
  // sees it, including in the first request of a run.
  registerTerminal(DEFAULTS.terminalToolName)

  return {
    defaults: {...DEFAULTS},
    attach(agent, options) {
      // Invalid policy is rejected before the agent shape is inspected.
      const policy = normalizePolicy(options)
      requireAgent(agent)
      registerTerminal(policy.terminalToolName)
      const previous = controllers.get(agent)
      if (previous) previous.dispose('the agent was re-attached with a new turn policy')
      return createController(agent, policy, controllers)
    },
    executeToolCalls(calls, options) {
      return executeToolCalls(ctx, calls, options)
    },
    validatePlan,
    terminalToolNames() {
      return [...registered.keys()]
    },
    dispose() {
      for (const dispose of registered.values()) {
        try {
          dispose()
        } catch {
          // the fiber may already be gone
        }
      }
      registered.clear()
    },
  }
}

/**
 * DSH plugin entry point.
 * @param ctx - the plugin context; `tools` and `agents` are injected.
 * @returns the provided service (also reachable through ctx.reflect).
 */
export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError(`${name}: apply(ctx) needs a DSH plugin context`)
  }
  const service = createService(ctx)
  ctx.provide(SERVICE_NAME, service)
  return service
}

/** Pure helpers exported for the entry's own unit tests. */
export const internals = Object.freeze({
  DEFAULTS,
  normalizePolicy,
  normalizeToolCalls,
  executeToolCalls,
  extractJsonObject,
  validatePlan,
  planRequestText,
  continueInstruction,
  forcedInstruction,
  planInstruction,
  createTerminalTool,
  observationOf,
  failureOf,
})