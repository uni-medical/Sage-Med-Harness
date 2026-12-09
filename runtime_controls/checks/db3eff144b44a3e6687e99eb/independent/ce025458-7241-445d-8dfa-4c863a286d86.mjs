// Independent host-behaviour acceptance for the evaluationFeedback mechanism
// declared by the FractureAgent entry. These checks drive the REAL DSH host:
// real SessionEvent objects appended to real Sessions and a real Agent turn via
// runTask. They never construct a fake ctx, never import the candidate plugin
// and never call an external model.
//
// The acceptance target is the behaviour promised by the capability description,
// not the candidate's current private event shape:
//   - real session/event traces are recorded per scenario and remain auditable;
//   - deterministic metrics include tool-success, repeat/failure rates, tokens,
//     elapsed time AND the escalation-gate hit rate;
//   - ablation groups compare component removal;
//   - six-category failure classification with Cohen's kappa and a ranked backlog.

const SERVICE = 'fractureEvalFeedbackService'
const FINAL_TEXT = '已记录工具执行轨迹：一次成功、两次相同失败。'
const DONE = {kind: 'completed'}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function serviceOf(ctx, assert) {
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE)
    : undefined
  assert.ok(service, 'the installed Profile must expose the entry service ' + SERVICE + ' through ctx.reflect.get')
  return service
}

// Auditable trace: accept a getScenario payload field or a dedicated getter.
function traceOf(service, sessionId, scenario) {
  for (const key of ['events', 'trace']) {
    if (scenario && Array.isArray(scenario[key])) return scenario[key]
  }
  for (const name of ['getEvents', 'getTrace', 'events', 'trace']) {
    if (typeof service[name] === 'function') {
      const value = service[name](sessionId)
      if (Array.isArray(value)) return value
    }
  }
  return null
}

function escalationRate(assert, metrics, expected, label) {
  assert.ok(metrics, label + ': aggregate metrics must exist for the recorded group')
  const key = Object.keys(metrics).find(name => /escalat/i.test(name))
  assert.ok(key, label + ': deterministic metrics must include an escalation-gate hit rate (declared capability); keys were ' + Object.keys(metrics).join(', '))
  const value = metrics[key]
  assert.equal(typeof value, 'number', label + ': escalation-gate hit rate must be numeric, got ' + typeof value)
  assert.ok(Math.abs(value - expected) < 1e-9, label + ': escalation-gate hit rate must be ' + expected + ', got ' + value)
  return value
}

function userMessage(id, text) {
  return {id, role: 'user', content: [{type: 'text', text}], source: {kind: 'user'}}
}

function assistantMessage(id, text) {
  return {
    id,
    role: 'assistant',
    content: [{type: 'text', text}],
    source: {kind: 'model', provider: 'independent-check', model: 'deterministic-fixture'},
  }
}

function toolResult(id, callId, text, isError) {
  return {
    id,
    role: 'tool',
    content: [{type: 'text', text}],
    source: {kind: 'tool', callId},
    toolCallId: callId,
    isError,
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck needs the frozen entry id')
  assert.equal(role, 'evaluationFeedback', 'this entry is an evaluationFeedback mechanism')

  const service = serviceOf(ctx, assert)
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'runtimeCheck needs the real Session store')

  const sessionA = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  const sessionB = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})

  service.reset()
  assert.equal(service.listScenarios().length, 0, 'reset must clear every recorded scenario')
  service.setGroup(sessionA.id, 'full')
  service.setGroup(sessionB.id, 'ablated')

  // ---- Scenario A: one completed turn with real event shapes. ----
  const appendA = (type, data, surface) => sessionA.append(type, data, surface ? {surfaceOp: 'append'} : undefined)
  appendA('turn/start', {turn: 1})
  await delay(25)
  appendA('step/start', {turn: 1, step: 1})
  appendA('user/message', userMessage('msg-user-a', 'burning pain radiating down my arm'), true)
  appendA('assistant/message', {
    turn: 1,
    step: 1,
    message: assistantMessage('msg-assistant-a', 'I will run the diagnostics.'),
    stream: 'final',
    usage: {inputTokens: 10, outputTokens: 5},
  }, true)
  const call1 = appendA('tool/call', {
    turn: 1,
    step: 1,
    callId: 'call-1',
    name: 'bash',
    arguments: JSON.stringify({command: 'node -e "console.log(\'trace-ok\')"', description: 'print trace marker'}),
  })
  const call2 = appendA('tool/call', {
    turn: 1,
    step: 1,
    callId: 'call-2',
    name: 'bash',
    arguments: JSON.stringify({command: 'node -e "process.exit(3)"', description: 'fail on purpose'}),
  })
  const call3 = appendA('tool/call', {
    turn: 1,
    step: 1,
    callId: 'call-3',
    name: 'bash',
    arguments: JSON.stringify({command: 'node -e "process.exit(3)"', description: 'fail on purpose'}),
  })
  appendA('tool/result', {
    turn: 1,
    step: 1,
    message: toolResult('msg-tool-1', call1.data.callId, 'trace-ok\n[exit code: 0]', false),
  }, true)
  appendA('tool/result', {
    turn: 1,
    step: 1,
    message: toolResult('msg-tool-2', call2.data.callId, '[exit code: 3]', true),
  }, true)
  appendA('tool/result', {
    turn: 1,
    step: 1,
    message: toolResult('msg-tool-3', call3.data.callId, '[exit code: 3]', false),
  }, true)
  appendA('step/end', {turn: 1, step: 1})
  appendA('turn/end', {turn: 1, reason: DONE})
  await delay(5)

  const scenarioA = service.getScenario(sessionA.id)
  assert.ok(scenarioA, 'the service must keep a scenario for the session that emitted the real events')
  assert.equal(scenarioA.group, 'full', 'setGroup must place the scenario in the declared group')
  const a = scenarioA.summary
  assert.ok(a && typeof a === 'object', 'the scenario must carry a deterministic summary')

  assert.equal(a.turnStarts, 1, 'turn/start events must be counted from real session/event data')
  assert.equal(a.toolCallCount, 3, 'tool/call data (name/arguments) must be read from event.data, not event.payload; recorded count was ' + a.toolCallCount)
  assert.equal(a.toolResultCount, 3, 'tool/result events must be counted from event.data.message')

  // One aggregated shape assertion so a mismatched event contract is reported with
  // every concrete divergence at once instead of only the first one.
  const shapeProblems = []
  if (a.failedToolCalls !== 2) shapeProblems.push('failedToolCalls: expected 2, got ' + a.failedToolCalls + ' (must count data.message.isError and a nonzero [exit code: N] body)')
  if (a.repeatedToolCalls !== 1) shapeProblems.push('repeatedToolCalls: expected 1, got ' + a.repeatedToolCalls + ' (must compare data.arguments)')
  if (a.tokens !== 15) shapeProblems.push('tokens: expected 15, got ' + a.tokens + ' (must read assistant/message usage)')
  if (!(Number.isFinite(a.elapsedMs) && a.elapsedMs >= 20)) shapeProblems.push('elapsedMs: expected >=20, got ' + a.elapsedMs + ' (must use SessionEvent.time)')
  if (a.completed !== true) shapeProblems.push('completed: expected true, got ' + a.completed + ' (must see data.reason.kind)')
  assert.equal(shapeProblems.length, 0, 'the summary must be derived from the real SessionEvent {data, time} contract: ' + shapeProblems.join('; '))

  const traceA = traceOf(service, sessionA.id, scenarioA)
  assert.ok(Array.isArray(traceA), 'getScenario (or a service getter) must expose the recorded raw events as an auditable trace')
  assert.ok(traceA.length >= 12, 'the auditable trace must retain every recorded event, kept ' + traceA.length)

  // ---- Scenario B: ablated group, failed call and no completion. ----
  const callB = sessionB.append('tool/call', {
    turn: 1,
    step: 1,
    callId: 'call-b1',
    name: 'bash',
    arguments: JSON.stringify({command: 'node -e "process.exit(1)"', description: 'fail in ablated group'}),
  })
  sessionB.append('user/message', userMessage('msg-user-b', 'hello'), {surfaceOp: 'append'})
  sessionB.append('tool/result', {
    turn: 1,
    step: 1,
    message: toolResult('msg-tool-b1', callB.data.callId, '[exit code: 1]', false),
  }, {surfaceOp: 'append'})

  const metricsFull = service.metrics('full')
  const metricsAblated = service.metrics('ablated')
  assert.ok(metricsFull && metricsAblated, 'both ablation groups must yield aggregate metrics')

  assert.equal(metricsFull.scenarioCount, 1, 'the full group must aggregate exactly the completed scenario')
  assert.ok(Math.abs(metricsFull.taskCompletionRate - 1) < 1e-9, 'taskCompletionRate for the completed group must be 1')
  assert.ok(Math.abs(metricsFull.toolCallSuccessRate - 1 / 3) < 1e-9, 'toolCallSuccessRate must be (3 calls - 2 failures) / 3')
  assert.ok(Math.abs(metricsFull.repeatedToolCallRate - 1 / 3) < 1e-9, 'repeatedToolCallRate must be 1 repeated / 3 calls')
  assert.equal(metricsFull.totalTokens, 15, 'aggregate token statistics must total the real usage tokens')
  assert.ok(Number.isFinite(metricsFull.totalElapsedMs) && metricsFull.totalElapsedMs >= 20, 'aggregate elapsed statistics must be finite and positive')

  assert.ok(Math.abs(metricsAblated.taskCompletionRate - 0) < 1e-9, 'a group without turn/end must have taskCompletionRate 0')
  assert.ok(Math.abs(metricsAblated.toolCallSuccessRate - 0) < 1e-9, 'the ablated failed call must drive toolCallSuccessRate to 0')

  escalationRate(assert, metricsFull, 1, 'full group')
  escalationRate(assert, metricsAblated, 0, 'ablated group')

  const ablation = service.ablation('full', 'ablated')
  assert.ok(ablation && ablation.delta, 'ablation(full, ablated) must return both metric sets and a delta')
  assert.ok(Math.abs(ablation.delta.taskCompletionRate - -1) < 1e-9, 'ablation delta for task completion must be -1')
  assert.ok(Math.abs(ablation.delta.toolCallSuccessRate - -1 / 3) < 1e-9, 'ablation delta for tool success must be -1/3')
  assert.ok(Math.abs(ablation.delta.repeatedToolCallRate - -1 / 3) < 1e-9, 'ablation delta for repeated calls must be -1/3')

  // ---- Six-category classification, ranked backlog, Cohen's kappa. ----
  const failures = [
    {category: 'tool-orchestration'},
    {category: 'tool-orchestration'},
    {category: 'missed-escalation'},
  ]
  const classification = service.classify(failures)
  assert.equal(classification.total, 3, 'classification must count every failure record')
  assert.equal(classification.counts['tool-orchestration'], 2, 'tool-orchestration failures must be counted per category')
  assert.equal(classification.counts['missed-escalation'], 1, 'missed-escalation failures must be counted per category')
  assert.ok(Math.abs(classification.ranked[0].share - 2 / 3) < 1e-9, 'the ranked share must be count / total')

  const backlog = service.backlog(failures)
  assert.equal(backlog.length, 2, 'the improvement backlog must contain one prioritized action per non-empty category')
  assert.equal(backlog[0].category, 'tool-orchestration', 'the backlog must rank the most frequent failure category first')
  assert.ok(typeof backlog[0].action === 'string' && backlog[0].action.length > 0, 'each backlog item must carry a concrete action')

  const kappa = service.agreement(
    ['tool-orchestration', 'missed-escalation', 'tool-orchestration'],
    ['tool-orchestration', 'missed-escalation', 'other'],
  )
  assert.ok(kappa, 'agreement must return a Cohen kappa result')
  assert.ok(Math.abs(kappa.observedAgreement - 2 / 3) < 1e-9, 'observed agreement must be 2/3')
  assert.ok(Math.abs(kappa.kappa - 0.5) < 1e-9, 'Cohen kappa must be 0.5 for the declared label pair')

  const digestBefore = service.digest()
  assert.match(digestBefore, /^[0-9a-f]{64}$/, 'digest must be a deterministic sha256 hex string')
  assert.equal(service.digest(), digestBefore, 'digest must be stable for unchanged state')

  // ---- Subscription and reset are real service behaviour. ----
  let notifications = 0
  const off = service.subscribe(() => { notifications += 1 })
  assert.equal(typeof off, 'function', 'subscribe must return an unsubscribe function')
  service.reset()
  assert.equal(notifications, 1, 'reset must notify subscribers')
  off()
  service.reset()
  assert.equal(notifications, 1, 'unsubscribe must stop notifications')
  assert.equal(service.listScenarios().length, 0, 'reset must remove every scenario')
  assert.notEqual(service.digest(), digestBefore, 'digest must change after the recorded state is cleared')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck needs the frozen entry id')
  assert.equal(role, 'evaluationFeedback', 'this entry is an evaluationFeedback mechanism')

  const service = serviceOf(ctx, assert)
  const prompt = '[TRACE-PROBE] 患者术后第3天主诉小腿烧灼样疼痛并向足背放射。请先运行一条成功命令，再运行同一条会失败的命令两次，最后用一句话汇报。'
  const responses = [
    {tool: 'bash', arguments: {command: 'node -e "console.log(\'trace-ok\')"', description: 'print trace marker'}},
    {tool: 'bash', arguments: {command: 'node -e "process.exit(3)"', description: 'fail on purpose'}},
    {tool: 'bash', arguments: {command: 'node -e "process.exit(3)"', description: 'fail on purpose'}},
    FINAL_TEXT,
  ]

  let sessionId = null
  const {requests, events} = await runTask({
    prompt,
    responses,
    before(agent) {
      sessionId = agent.id
      service.reset()
      service.setGroup(sessionId, 'full')
    },
    after(agent) {
      sessionId = agent.id
    },
  })

  assert.ok(sessionId, 'the Agent turn must expose a real session identity')
  assert.ok(Array.isArray(requests) && requests.length === 4, 'the declared response sequence must drive exactly four model requests (three tool calls, one final answer), got ' + (requests && requests.length))
  const firstPrompt = requests[0].messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
  assert.ok(firstPrompt.includes('[TRACE-PROBE]'), 'the first model request must carry the submitted prompt')

  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 3, 'the real Agent turn must dispatch three tool calls')
  assert.deepEqual(calls.map(call => call.data.name), ['bash', 'bash', 'bash'], 'every dispatched call must be the bash tool')

  const results = events.filter(event => event.type === 'tool/result')
  assert.equal(results.length, 3, 'every dispatched call must settle as a tool/result event')
  const exitFailures = results.filter(result => /\[exit code: [1-9]\d*\]/.test(textOf(result.data.message.content))).length
  assert.equal(exitFailures, 2, 'the fixture must produce two real nonzero-exit results recognised from their body')

  // The native tool result must travel back to the model unchanged.
  const second = requests[1]
  const toolMessages = second.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 1, 'the second model request must carry exactly one tool result')
  assert.equal(toolMessages[0].toolCallId, calls[0].data.callId, 'the tool result must answer the dispatched call')
  assert.ok(textOf(toolMessages[0].content).includes('trace-ok'), 'the model-visible tool result must be the real tool output')

  const assistant = events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistant, 'the native Agent turn must still deliver its final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')
  assert.ok(events.some(event => event.type === 'turn/end' && event.data.reason && event.data.reason.kind === 'completed'), 'the Agent turn must complete normally')

  // The mechanism must derive its feedback from the real turn it observed.
  const scenario = service.getScenario(sessionId)
  assert.ok(scenario, 'the service must record the scenario of the real Agent session')
  const summary = scenario.summary
  assert.equal(summary.completed, true, 'the observed real turn must be recorded as completed')
  assert.ok(summary.toolCallCount >= 3, 'the recorded trace must contain every real tool call; recorded ' + summary.toolCallCount)
  assert.ok(summary.failedToolCalls >= exitFailures, 'the recorded failures must cover every real nonzero-exit result (' + exitFailures + '); recorded ' + summary.failedToolCalls)
  assert.ok(summary.repeatedToolCalls >= 1, 'two identical bash invocations must be detected as a repeated call; recorded ' + summary.repeatedToolCalls)

  const metrics = service.metrics('full')
  assert.ok(metrics, 'the observed real turn must appear in aggregate metrics')
  assert.ok(Math.abs(metrics.taskCompletionRate - 1) < 1e-9, 'the completed real turn must count towards task completion')
  assert.ok(metrics.toolCallSuccessRate < 1, 'real failing tool calls must lower the tool success rate below 1')
  assert.ok(Math.abs(metrics.toolCallSuccessRate - 1 / 3) < 1e-9, 'one success out of three real calls must yield a success rate of 1/3')

  const trace = traceOf(service, sessionId, scenario)
  assert.ok(Array.isArray(trace) && trace.length >= 5, 'the real turn must remain auditable from the recorded trace')
}