// LOCKED: false
// Independent acceptance check for the MIRA multi-turn orchestrator entry
// (entry role: orchestration). The check only uses real DSH services and the
// real Agent created by runTask. No import of the entry, its tests, or any
// pure helper from the inventory.
//
// Required mechanism surface (read by this check, documented in review.json):
//   ctx.reflect.get('miraTurnOrchestrator') -> service
//   service.defaults = {maxTurns: number>=1, maxParallelToolCalls: number>=1,
//                       terminalToolName: string, planEveryTurns?: number}
//   service.executeToolCalls(calls, {maxParallel}) -> Promise<Array<{id,name,ok,observation|error}>>
//       executes the calls through the REAL host tool executor (ctx.tools),
//       preserves input order, and isolates a failing call.
//   service.attach(agent, {maxTurns, terminalToolName, planEveryTurns, maxParallelToolCalls})
//       -> {done: Promise<{status:'terminated'|'exhausted', terminalTool:string, taskTurns:number}>}
//       installs the turn policy on the REAL agent and drives later turns with
//       real followups; `done` settles after the terminal tool ends the run or
//       the policy refuses to continue past the hard cap.
// The terminal tool itself must be a real tool visible in the model request
// (registered by the plugin) and calling it must end the turn.

const SERVICE = 'miraTurnOrchestrator'
const FORCE_RE = /必须|强制|terminal|终止|结束|admission|closecase/i
const PLAN_RE = /计划|plan/i

const textOf = (value) => {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n')
  if (value && typeof value === 'object' && typeof value.text === 'string') return value.text
  return ''
}
const messageText = (message) => {
  if (!message || typeof message !== 'object') return ''
  return textOf(message.content)
}
const requestText = (request) => {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages.map(messageText).join('\n')
}
const messageRoles = (request) =>
  (request && Array.isArray(request.messages) ? request.messages : []).map((m) => m && m.role)
const toolNames = (request) => {
  const tools = request && Array.isArray(request.tools) ? request.tools : []
  return tools
    .map((tool) => (tool && tool.name) || (tool && tool.function && tool.function.name))
    .filter((name) => typeof name === 'string')
}
const toolParameters = (request, name) => {
  const tools = request && Array.isArray(request.tools) ? request.tools : []
  for (const tool of tools) {
    const fn = tool && tool.function ? tool.function : tool
    if (!fn) continue
    const toolName = fn.name
    if (toolName !== name) continue
    const parameters = fn.parameters || fn.input_schema || fn.parametersSchema
    if (parameters && typeof parameters === 'object') return parameters
  }
  return undefined
}
const guidanceTexts = (request) => {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  return messages
    .filter((m) => m && m.role !== 'assistant' && m.role !== 'tool')
    .map((m) => messageText(m))
    .filter((t) => t.length > 0)
}
const withTimeout = (promise, ms, label) => {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' (timeout ' + ms + 'ms)')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
const call = (id, name, args) => ({id, name, arguments: args})
const marker = (probe) => JSON.stringify(probe)

/** Find a real host tool and prove real execution. */
async function probeTool(assert, service) {
  assert.equal(typeof service.executeToolCalls, 'function', 'service.executeToolCalls must be exposed for real tool dispatch')
  const candidates = ['bash', 'bash_tool', 'shell', 'exec']
  const attempts = []
  for (const candidate of candidates) {
    let outcome
    try {
      outcome = await service.executeToolCalls(
        [call('probe-' + candidate, candidate, {description: 'probe', command: 'printf probe-ok'})],
        {maxParallel: 1},
      )
    } catch (error) {
      attempts.push(candidate + ': threw ' + (error && error.message ? error.message : String(error)))
      continue
    }
    const first = Array.isArray(outcome) ? outcome[0] : undefined
    if (first && first.ok === true && marker(first).includes('probe-ok')) return candidate
    attempts.push(candidate + ': ' + marker(outcome).slice(0, 160))
  }
  assert.fail('no real host tool executed through executeToolCalls: ' + attempts.join(' | '))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'orchestration', 'this entry must be checked as an orchestration mechanism')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'the plugin must provide the orchestration service "miraTurnOrchestrator"')
  const defaults = service.defaults
  assert.ok(defaults && typeof defaults === 'object', 'service.defaults must describe the active turn policy')
  assert.equal(defaults.maxTurns, 20, 'the paper derives a hard cap of 20 turns')
  assert.ok(Number.isInteger(defaults.maxParallelToolCalls) && defaults.maxParallelToolCalls >= 2,
    'parallel tool dispatch needs a real concurrency bound of at least 2, got ' + String(defaults.maxParallelToolCalls))
  assert.equal(typeof defaults.terminalToolName, 'string')
  assert.ok(/^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(defaults.terminalToolName), 'terminalToolName must be a concrete tool name')

  const toolName = await probeTool(assert, service)

  // Ordered batch: real stdout must come back, order and caller input preserved.
  const ordered = [1, 2, 3].map((i) => call('order-' + i, toolName, {description: 'order ' + i, command: 'printf order-marker-' + i}))
  const orderedOut = await service.executeToolCalls(ordered, {maxParallel: 1})
  assert.ok(Array.isArray(orderedOut), 'executeToolCalls must resolve to an array')
  assert.equal(orderedOut.length, 3, 'one observation per call')
  assert.deepEqual(orderedOut.map((r) => r.id), ['order-1', 'order-2', 'order-3'], 'observations must keep the model call order')
  for (let i = 0; i < 3; i += 1) {
    assert.equal(orderedOut[i].ok, true, 'call ' + orderedOut[i].id + ' must succeed: ' + marker(orderedOut[i]))
    assert.ok(marker(orderedOut[i]).includes('order-marker-' + (i + 1)), 'real stdout of ' + orderedOut[i].id + ' must be returned')
    assert.equal(orderedOut[i].name, toolName)
  }
  assert.equal(ordered.length, 3, 'caller array must not be mutated')
  assert.equal(ordered[0].arguments.command, 'printf order-marker-1', 'caller arguments must not be mutated')

  // Bounded concurrency: six 300ms shell calls with maxParallel 2 must overlap.
  const burst = Array.from({length: 6}, (_, i) =>
    call('burst-' + i, toolName, {description: 'burst ' + i, command: 'sleep 0.3; printf burst-marker-' + i}))
  const startedAt = Date.now()
  const burstOut = await service.executeToolCalls(burst, {maxParallel: 2})
  const elapsed = Date.now() - startedAt
  assert.equal(Array.isArray(burstOut) ? burstOut.length : -1, 6, 'all burst calls must settle')
  assert.deepEqual(burstOut.map((r) => r.id), burst.map((b) => b.id), 'parallel dispatch must keep model order')
  for (const result of burstOut) assert.equal(result.ok, true, 'burst call failed: ' + marker(result))
  assert.ok(elapsed < 1600, 'maxParallel=2 must overlap real work; 6 x 300ms took ' + elapsed + 'ms (serial would be >= 1800ms)')

  // Failure isolation: one unknown tool must not remove other observations.
  const mixed = await service.executeToolCalls([
    call('mix-ok-1', toolName, {description: 'mix 1', command: 'printf mix-marker-1'}),
    call('mix-bad', 'mira_missing_tool_xyz', {}),
    call('mix-ok-2', toolName, {description: 'mix 2', command: 'printf mix-marker-2'}),
  ], {maxParallel: 2})
  assert.equal(Array.isArray(mixed) ? mixed.length : -1, 3, 'a failed call must still produce one settled outcome')
  assert.deepEqual(mixed.map((r) => r.id), ['mix-ok-1', 'mix-bad', 'mix-ok-2'], 'failed call must not shift later observations')
  assert.equal(mixed[0].ok, true)
  assert.equal(mixed[2].ok, true)
  assert.equal(mixed[1].ok, false, 'unknown tool must be a failure, got ' + marker(mixed[1]))
  assert.ok(mixed[1].error !== undefined || /unknown|missing|invalid|not found|不存在|无效/i.test(marker(mixed[1])),
    'failed call must carry an error message: ' + marker(mixed[1]))

  // Invalid policy must be rejected instead of silently clamped.
  assert.equal(typeof service.attach, 'function', 'service.attach must install the turn policy on a real agent')
  assert.throws(() => service.attach({}, {maxTurns: 0, terminalToolName: defaults.terminalToolName}),
    'maxTurns=0 must be rejected')
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: ''}),
    'an empty terminalToolName must be rejected')
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: defaults.terminalToolName, maxParallelToolCalls: 0}),
    'maxParallelToolCalls=0 must be rejected')
}

/** Run one real task whose policy drives the turn sequence. */
async function runScenario(runTask, assert, service, setup) {
  const state = {controller: undefined, agent: undefined, requests: undefined, events: undefined}
  const result = await runTask({
    prompt: setup.prompt,
    responses: setup.responses,
    before(agent) {
      state.agent = agent
      assert.ok(agent && (typeof agent.followup === 'function' || (agent.session && typeof agent.session.append === 'function')),
        setup.label + ': before() must receive the real Agent')
      state.controller = service.attach(agent, setup.attach)
      assert.ok(state.controller && state.controller.done && typeof state.controller.done.then === 'function',
        setup.label + ': attach(agent, options) must return {done: Promise}')
    },
    async after(agent, data) {
      state.requests = data.requests
      state.events = data.events
      const collected = {trace: undefined, failure: undefined}
      try {
        collected.trace = await withTimeout(state.controller.done, 15000,
          setup.label + ': attach().done never settled (the plugin did not finish the run)')
      } catch (error) {
        collected.failure = error
      }
      state.collected = collected
    },
  })
  state.result = result
  return state
}

const countRequests = (state) => (Array.isArray(state.requests) ? state.requests.length : -1)

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'orchestration')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real runTask driver')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.attach === 'function', 'the plugin must expose the orchestration service')
  const terminal = service.defaults && service.defaults.terminalToolName
  assert.equal(typeof terminal, 'string', 'defaults.terminalToolName must be concrete so the planner can be observed')
  assert.match(terminal, /^[A-Za-z][A-Za-z0-9_-]{1,40}$/)

  const terminalCall = {tool: terminal, arguments: {decision: 'admit', note: 'independent-check-terminal'}}
  const adapter = ' (adapter must be a real tool call or plain text)'

  // A: real tool observation -> plan pause -> terminal on the final allowed turn.
  const planJson = JSON.stringify({
    steps: [
      {index: 0, action: '调用 ' + terminal + ' 记录入院结论', rationale: '探查完成'},
      {index: 1, action: '结束病例', rationale: '结论已记录'},
    ],
  })
  const scenarioA = await runScenario(runTask, assert, service, {
    label: 'A(plan+budget)',
    prompt: '请完成本次入院评估，先探查证据再记录结论。',
    responses: [
      {tool: 'bash', arguments: {description: 'probe evidence', command: 'printf step-one-evidence'}},
      '初步探查完成，证据已获得。',
      planJson,
      terminalCall,
    ],
    attach: {maxTurns: 2, terminalToolName: terminal, planEveryTurns: 1, maxParallelToolCalls: 2},
  })
  const requestsA = scenarioA.requests
  assert.ok(Array.isArray(requestsA) && requestsA.length >= 4,
    'A: the policy must drive a real tool turn, a plan request and a terminal turn; got ' + countRequests(scenarioA) + ' model requests' + adapter)
  assert.equal(requestsA.length, 4, 'A: no extra model request may follow the terminal tool call')
  assert.ok(toolNames(requestsA[0]).includes('bash'), 'A: the real bash tool must be visible in the first request')
  assert.ok(!JSON.stringify(requestsA[0].messages || []).includes('step-one-evidence'),
    'A: the first request must not already contain the tool observation')
  assert.ok(JSON.stringify(requestsA[1].messages || []).includes('step-one-evidence'),
    'A: the real bash observation must reach the next real request')
  assert.ok(JSON.stringify(requestsA[2].messages || []).includes('step-one-evidence'),
    'A: the plan request must carry prior tool results')
  assert.ok(toolNames(requestsA[2]).includes(terminal),
    'A: the plan request must expose the real terminal tool schema; visible tools: ' + toolNames(requestsA[2]).join(','))
  const terminalSchema = toolParameters(requestsA[2], terminal)
  assert.ok(terminalSchema && terminalSchema.properties && typeof terminalSchema.properties === 'object',
    'A: terminal tool must have a real JSON schema in the plan request')
  assert.ok(PLAN_RE.test(requestText(requestsA[2])), 'A: the plan request must ask for a structured plan')
  assert.ok(JSON.stringify(requestsA[3].messages || []).includes('记录入院结论'),
    'A: the validated plan must be in the context of the following turn')
  const forcedGuidance = guidanceTexts(requestsA[3]).find((t) => t.includes(terminal) && FORCE_RE.test(t))
  assert.ok(forcedGuidance, 'A: the final allowed turn must carry the forced-terminal instruction naming ' + terminal)
  const eventsA = scenarioA.events || []
  assert.ok(JSON.stringify(eventsA).includes('step-one-evidence'), 'A: real bash result must be visible in the session events')
  assert.ok(scenarioA.collected && scenarioA.collected.failure === undefined,
    'A: attach().done must resolve, got: ' + (scenarioA.collected && scenarioA.collected.failure && scenarioA.collected.failure.message))
  assert.equal(scenarioA.collected.trace.status, 'terminated', 'A: terminal tool must end the run as terminated')
  assert.equal(scenarioA.collected.trace.terminalTool, terminal, 'A: trace must name the terminal tool')

  // B: maxTurns=1, the only action turn ends with text -> forced terminal turn.
  const scenarioB = await runScenario(runTask, assert, service, {
    label: 'B(forced-terminal)',
    prompt: '用一句话说明当前病例状态。',
    responses: ['当前病例信息尚不完整。', terminalCall],
    attach: {maxTurns: 1, terminalToolName: terminal, planEveryTurns: 0, maxParallelToolCalls: 1},
  })
  assert.equal(countRequests(scenarioB), 2,
    'B: a text-only action turn at the cap must be followed by exactly one forced terminal turn, got ' + countRequests(scenarioB))
  const guidanceB = guidanceTexts(scenarioB.requests[1]).find((t) => t.includes(terminal) && FORCE_RE.test(t))
  assert.ok(guidanceB, 'B: the forced terminal turn must instruct the model to call ' + terminal)
  const assistantB = (scenarioB.requests[1].messages || []).filter((m) => m.role === 'assistant').map(messageText).join('\n')
  assert.ok(assistantB.includes('当前病例信息尚不完整。'), 'B: the real text-only answer must stay in the conversation')
  assert.ok(scenarioB.collected && scenarioB.collected.failure === undefined,
    'B: run must settle after the forced terminal call, got: ' + (scenarioB.collected && scenarioB.collected.failure && scenarioB.collected.failure.message))
  assert.equal(scenarioB.collected.trace.status, 'terminated', 'B: forced terminal turn must terminate the run')

  // C: at cap+1 the model still refuses the terminal tool -> stop, never loop.
  const scenarioC = await runScenario(runTask, assert, service, {
    label: 'C(stop-at-cap)',
    prompt: '如果信息不足，请说明原因。',
    responses: ['信息仍不足。', '仍然无法给出结论。'],
    attach: {maxTurns: 1, terminalToolName: terminal, planEveryTurns: 0, maxParallelToolCalls: 1},
  })
  assert.equal(countRequests(scenarioC), 2,
    'C: after the forced terminal turn refuses to call ' + terminal + ', the policy must stop; got ' + countRequests(scenarioC) + ' model requests')
  assert.ok(scenarioC.collected && scenarioC.collected.failure,
    'C: a run that never calls the terminal tool must reject attach().done instead of silently ending')
  assert.match(String(scenarioC.collected.failure.message), /terminal|终止|结束|admission|强制|必须/i,
    'C: the rejection must state the missing terminal tool: ' + scenarioC.collected.failure.message)
  const eventsC = scenarioC.events || []
  assert.ok(!JSON.stringify(eventsC).includes('concluded'), 'C: no terminal conclusion may be recorded when the tool was never called')
  const finalTextC = (scenarioC.requests[1].messages || []).filter((m) => m.role === 'assistant').map(messageText).join('\n')
  assert.ok(finalTextC.includes('信息仍不足。'), 'C: the second refusal must remain in the real conversation')
  assert.ok(messageRoles(scenarioC.requests[1]).includes('assistant'), 'C: the request must be a real conversation turn')
}