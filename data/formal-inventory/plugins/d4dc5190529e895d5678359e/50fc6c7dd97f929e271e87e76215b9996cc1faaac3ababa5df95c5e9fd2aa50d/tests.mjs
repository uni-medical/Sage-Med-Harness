// LOCKED: false
// LOCKED: false
/**
 * Self-tests for the MIRA-style turn orchestrator.
 *
 * Two layers:
 * - `node --test` unit tests: deterministic, no host runtime required. They
 *   cover the bounded parallel dispatch over a real executor interface, the
 *   attach validation order, and the full turn-policy state machine
 *   (action / plan pause / forced terminal / refusal) against a fake Agent.
 * - `runtimeCheck(ctx, assert, helpers)`: the entry's own host check. It runs
 *   against the loaded plugin context, asserts the provided service and its
 *   defaults, really dispatches the terminal tool (and the profile's shell tool
 *   when one is composed) through `ctx.tools.execute`, and — when the host
 *   hands over its `runTask` helper — proves the policy drives the real Agent
 *   created by that helper to a terminal conclusion.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {apply, name, inject, internals} from './index.mjs'

const SERVICE = 'miraTurnOrchestrator'
const TERMINAL_RE = /^[A-Za-z][A-Za-z0-9_-]{1,40}$/

/** A success result as the host executor returns it. */
function okResult(value) {
  return {isError: false, value, content: [{type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value)}]}
}

/** A failure result as the host executor returns it. */
function errorResult(message) {
  return {isError: true, error: {message}, content: [{type: 'text', text: message}]}
}

/** A fake host: tool registry, tool executor, and the provide/reflect pair. */
function createHost(handler) {
  const tools = []
  const batches = []
  const provided = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {
          const index = tools.indexOf(definition)
          if (index >= 0) tools.splice(index, 1)
        }
      },
      async execute(input) {
        batches.push(input)
        const results = []
        for (const block of input.calls) {
          results.push({callId: block.id, result: await handler(block, input)})
        }
        return {results, additionalContexts: [], concluded: false}
      },
    },
    provide(key, value) {
      provided.set(key, value)
    },
    reflect: {get: (key) => provided.get(key)},
  }
  return {ctx, tools, batches, provided, service: apply(ctx)}
}

/** Executor that answers every call with a synthetic observation. */
const echoingHandler = (block) => okResult('observed:' + block.name)

/**
 * A fake Agent that reproduces the real driver's idle unwinding rules.
 *
 * The real loop publishes `turn/end` while its driver is still unwinding and
 * only reaches its idle phase afterwards. A followup that arrives inside that
 * window is spliced into the inbox but its wake is dropped, so no turn starts.
 * This fake drops such a followup into `stranded` for the same reason.
 */
function createFakeAgent(id) {
  const sessionId = id || 'session-under-test'
  const listeners = []
  const followups = []
  const stranded = []
  const session = {id: sessionId}
  let busy = true
  let idleWaiters = []
  const becomeIdle = () => {
    if (!busy) return
    busy = false
    agent.status = 'idle'
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }
  const agent = {
    id: sessionId,
    session,
    inbox: {hasPending: false},
    status: 'running',
    idleAtFollowup: [],
    ctx: {
      on(event, listener, options) {
        const entry = {event, listener, options}
        listeners.push(entry)
        return () => {
          const index = listeners.indexOf(entry)
          if (index >= 0) listeners.splice(index, 1)
        }
      },
    },
    followup(message) {
      agent.idleAtFollowup.push(!busy)
      if (busy) {
        stranded.push(message)
        return
      }
      busy = true
      agent.status = 'running'
      followups.push(message)
    },
    whenIdle() {
      if (!busy) return Promise.resolve()
      return new Promise((resolve) => idleWaiters.push(resolve))
    },
  }
  return {
    agent,
    followups,
    stranded,
    listeners,
    emit(event) {
      for (const entry of listeners.slice()) {
        if (entry.event === 'session/event') entry.listener(session, event)
      }
    },
    texts() {
      return followups.map((message) => message.content.map((block) => block.text).join('\n'))
    },
    turn(number, text, reason) {
      const events = [
        {type: 'turn/start', data: {turn: number}},
        {type: 'assistant/message', data: {turn: number, message: {role: 'assistant', content: [{type: 'text', text}]}}},
        {type: 'turn/end', data: {turn: number, reason: reason || {kind: 'completed'}}},
      ]
      for (const event of events) this.emit(event)
      // The driver only reaches its idle phase after publishing turn/end.
      queueMicrotask(becomeIdle)
    },
    conclude(number) {
      this.emit({type: 'turn/end', data: {turn: number, reason: {kind: 'completed'}}})
      queueMicrotask(becomeIdle)
    },
  }
}

/** Drain the policy's async driver loop. */
async function flush(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const PLAN_TEXT = JSON.stringify({
  steps: [
    {index: 0, action: '调用 Admission 记录入院结论', rationale: '证据已足够'},
    {index: 1, action: '结束病例', rationale: 'give the final conclusion'},
  ],
})

test('manifest declares the orchestration mechanism', () => {
  assert.equal(name, 'mira-turn-orchestrator')
  assert.deepEqual([...inject].sort(), ['agents', 'tools'])
  assert.equal(typeof apply, 'function')
})

test('service exposes the paper defaults and the real dispatch surface', () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'apply must provide the service')
  assert.equal(service.defaults.maxTurns, 20)
  assert.equal(service.defaults.maxParallelToolCalls, 8)
  assert.equal(service.defaults.terminalToolName, 'Admission')
  assert.equal(service.defaults.planEveryTurns, 1)
  assert.equal(typeof service.attach, 'function')
  assert.equal(typeof service.executeToolCalls, 'function')
  assert.equal(host.tools.length, 1, 'the terminal tool is registered at load time')
})

test('the terminal tool is a complete, model-visible tool definition', () => {
  const host = createHost(echoingHandler)
  const tool = host.tools[0]
  assert.equal(tool.name, 'Admission')
  assert.ok(TERMINAL_RE.test(tool.name))
  assert.equal(typeof tool.description, 'string')
  assert.ok(tool.description.length > 20)
  assert.equal(tool.parameters.type, 'object')
  assert.equal(tool.parameters.properties.decision.type, 'string')
  assert.equal(tool.parameters.properties.note.type, 'string')
  assert.deepEqual(tool.parameters.required, ['decision'])
  assert.equal(tool.output.schema.type, 'object')
  assert.deepEqual(tool.output.schema.required, ['ok', 'decision', 'note'])
  assert.equal(typeof tool.output.render, 'function')
  const rendered = tool.output.render({}, {ok: true, decision: 'admit', note: '记录入院结论'})
  assert.ok(Array.isArray(rendered) && rendered[0].text.includes('记录入院结论'))
  assert.equal(tool.isConcurrencySafe(), false)
  assert.equal(typeof tool.execute, 'function')
})

test('the terminal tool executes without an attached agent and concludes the turn', async () => {
  const host = createHost(echoingHandler)
  const tool = host.tools[0]
  let concluded = 0
  const value = await tool.execute({decision: 'admit', note: 'n'}, {concludeTurn() { concluded += 1 }})
  assert.deepEqual(value, {ok: true, decision: 'admit', note: 'n'})
  assert.equal(concluded, 1)
})

test('executeToolCalls dispatches in model order and never mutates the caller', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const calls = [
    {id: 'order-1', name: 'bash', arguments: {command: 'printf one'}},
    {id: 'order-2', name: 'bash', arguments: {command: 'printf two'}},
    {id: 'order-3', name: 'bash', arguments: {command: 'printf three'}},
  ]
  const snapshot = JSON.stringify(calls)
  const outcomes = await service.executeToolCalls(calls, {maxParallel: 1})
  assert.equal(JSON.stringify(calls), snapshot, 'the caller batch must not be mutated')
  assert.deepEqual(outcomes.map((outcome) => outcome.id), ['order-1', 'order-2', 'order-3'])
  assert.ok(outcomes.every((outcome) => outcome.ok === true && outcome.name === 'bash'))
  assert.deepEqual(outcomes.map((outcome) => outcome.observation), ['observed:bash', 'observed:bash', 'observed:bash'])
  assert.equal(host.batches.length, 3, 'every call is its own real host batch')
  for (const batch of host.batches) {
    assert.equal(batch.calls.length, 1)
    assert.equal(batch.calls[0].type, 'tool-call')
    assert.equal(typeof batch.calls[0].arguments, 'string', 'arguments must cross the host boundary as JSON')
  }
  assert.deepEqual(JSON.parse(host.batches[0].calls[0].arguments), {command: 'printf one'})
})

test('executeToolCalls bounds a burst into waves of maxParallel', async () => {
  let inFlight = 0
  let peak = 0
  const host = createHost(async (block) => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 20))
    inFlight -= 1
    return okResult('done:' + block.id)
  })
  const service = host.provided.get(SERVICE)
  const calls = Array.from({length: 6}, (_unused, index) => ({id: `burst-${index}`, name: 'bash', arguments: {command: 'true'}}))
  const outcomes = await service.executeToolCalls(calls, {maxParallel: 2})
  assert.equal(outcomes.length, 6)
  assert.deepEqual(outcomes.map((outcome) => outcome.id), calls.map((call) => call.id))
  assert.ok(outcomes.every((outcome) => outcome.ok === true))
  assert.equal(peak, 2, 'the burst must run two calls at a time, not faster or slower')
})

test('executeToolCalls isolates a failing or throwing call', async () => {
  const host = createHost(async (block) => {
    if (block.name === 'missing') return errorResult('unknown tool: missing')
    if (block.name === 'exploding') throw new Error('executor exploded')
    return okResult('fine:' + block.id)
  })
  const service = host.provided.get(SERVICE)
  const outcomes = await service.executeToolCalls([
    {id: 'mix-ok-1', name: 'bash', arguments: {command: 'printf mix-1'}},
    {id: 'mix-bad', name: 'missing', arguments: {}},
    {id: 'mix-boom', name: 'exploding', arguments: {}},
    {id: 'mix-ok-2', name: 'bash', arguments: {command: 'printf mix-2'}},
  ], {maxParallel: 2})
  assert.equal(outcomes.length, 4)
  assert.deepEqual(outcomes.map((outcome) => outcome.id), ['mix-ok-1', 'mix-bad', 'mix-boom', 'mix-ok-2'])
  assert.equal(outcomes[0].ok, true)
  assert.equal(outcomes[1].ok, false)
  assert.match(outcomes[1].error, /unknown tool/)
  assert.equal(outcomes[2].ok, false)
  assert.match(outcomes[2].error, /exploded/)
  assert.equal(outcomes[3].ok, true)
})

test('executeToolCalls and attach reject invalid input explicitly', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  await assert.rejects(async () => service.executeToolCalls('nope', {}), /array/i)
  await assert.rejects(async () => service.executeToolCalls([{id: 'a', name: '', arguments: {}}], {}), /tool name/i)
  await assert.rejects(async () => service.executeToolCalls([{id: 'a', name: 'bash', arguments: null}], {}), /plain object/i)
  await assert.rejects(
    async () => service.executeToolCalls([{id: 'a', name: 'bash', arguments: {}}, {id: 'a', name: 'bash', arguments: {}}], {}),
    /duplicate/i,
  )
  await assert.rejects(async () => service.executeToolCalls([{id: 'a', name: 'bash', arguments: {}}], {maxParallel: 0}), /maxParallel/)
  // the policy is validated before the agent shape, so a bad policy wins
  assert.throws(() => service.attach({}, {maxTurns: 0, terminalToolName: 'Admission'}), /maxTurns/)
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: ''}), /terminalToolName/)
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: 'Admission', maxParallelToolCalls: 0}), /maxParallelToolCalls/)
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: 'Admission', planEveryTurns: -1}), /planEveryTurns/)
  // a valid policy against a non-Agent must fail on the agent contract
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: 'Admission'}), /followup/)
  assert.throws(() => service.attach({followup() {}, id: 'x'}, {maxTurns: 1, terminalToolName: 'Admission'}), /session/)
})

test('the plan step rejects text that is not a structured plan', () => {
  assert.throws(() => internals.validatePlan(''), /plan step produced no text/)
  assert.throws(() => internals.validatePlan('看起来证据不足'), /JSON object/)
  assert.throws(() => internals.validatePlan('{"steps":[]}'), /non-empty/)
  assert.throws(() => internals.validatePlan('{"steps":[{"action":""}]}'), /action/)
  const parsed = internals.validatePlan('计划如下：\n```json\n{"steps":[{"index":0,"action":"调用 Admission","rationale":"足够"}]}\n```')
  assert.equal(parsed.steps.length, 1)
  assert.equal(parsed.steps[0].action, '调用 Admission')
})

test('action turn, plan pause, then the forced terminal turn inside the same budget', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 2, planEveryTurns: 1, maxParallelToolCalls: 2})
  assert.equal(typeof controller.done.then, 'function')

  // The opening intake turn is a real action turn of the case: it is charged.
  fake.turn(1, '初步探查完成，证据已获得。')
  await flush()
  assert.equal(controller.state().actionTurns, 1, 'the intake turn is a real action turn')
  assert.equal(controller.state().nextPhase, 'plan', 'action turn 1 of 2 is followed by the plan pause')
  assert.equal(fake.followups.length, 1)
  assert.match(fake.texts()[0], /计划/)
  assert.equal(fake.followups[0].role, 'user')
  assert.equal(fake.followups[0].source.kind, 'user')

  // The plan turn is validated and rendered into the last allowed action turn.
  fake.turn(2, PLAN_TEXT)
  await flush()
  assert.equal(fake.followups.length, 2)
  assert.match(fake.texts()[1], /记录入院结论/)
  assert.match(fake.texts()[1], /Admission/)
  assert.match(fake.texts()[1], /必须/)
  assert.equal(controller.state().forcedSent, true)
  assert.equal(controller.state().actionTurns, 1, 'a plan pause is a decision step, not an action turn')

  // The terminal tool settles the trace and concludes the turn.
  const tool = host.tools[0]
  let concluded = 0
  await tool.execute({decision: 'admit', note: '独立核查'}, {concludeTurn() { concluded += 1 }, agent: fake.agent})
  assert.equal(concluded, 1)
  const trace = await controller.done
  assert.equal(trace.status, 'terminated')
  assert.equal(trace.terminalTool, 'Admission')
  assert.equal(trace.decision, 'admit')

  // nothing is driven once the trace settled
  fake.turn(3, '迟到的回合')
  await flush()
  assert.equal(fake.followups.length, 2)
  assert.equal(fake.listeners.length, 0, 'the listener is disposed when the trace settles')
})

test('the action budget is charged per real action turn and the plan pause is repeatable', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 3, planEveryTurns: 2})

  fake.turn(1, '第一次行动。')
  await flush()
  assert.match(fake.texts()[0], /Admission/)
  assert.doesNotMatch(fake.texts()[0], /计划阶段/)
  assert.equal(controller.state().actionTurns, 1)

  fake.turn(2, '第二次行动。')
  await flush()
  assert.match(fake.texts()[1], /计划/)
  assert.equal(controller.state().actionTurns, 2)
  assert.equal(controller.state().nextPhase, 'plan')

  fake.turn(3, PLAN_TEXT)
  await flush()
  assert.equal(fake.followups.length, 3)
  assert.match(fake.texts()[2], /记录入院结论/)
  assert.match(fake.texts()[2], /必须/)
  assert.equal(controller.state().forcedSent, true, 'the third action turn is the last allowed one')
  controller.stop()
  await assert.rejects(controller.done, /stopped/)
})

test('the next turn is opened only after the real Agent is idle, never from inside a running turn', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 2, planEveryTurns: 1})

  fake.turn(1, '初步探查完成。')
  await flush()
  fake.turn(2, PLAN_TEXT)
  await flush()

  assert.deepEqual(fake.stranded, [], 'a followup must never be spliced into a still-running turn')
  assert.ok(
    fake.agent.idleAtFollowup.length > 0 && fake.agent.idleAtFollowup.every(Boolean),
    'every driven turn must be sent to an idle Agent: ' + JSON.stringify(fake.agent.idleAtFollowup),
  )
  assert.equal(fake.followups.length, 2, 'the plan pause and the forced action turn are both driven')
  controller.stop()
  await assert.rejects(controller.done, /stopped/)
})

test('the hard cap sends exactly one forced turn and then refuses to loop', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 1, planEveryTurns: 0})

  fake.turn(1, '信息仍不足。')
  await flush()
  assert.equal(fake.followups.length, 1, 'the only driven turn is the forced one')
  assert.match(fake.texts()[0], /Admission/)
  assert.match(fake.texts()[0], /必须/)
  assert.equal(controller.state().forcedSent, true)

  fake.turn(2, '仍然无法给出结论。')
  await flush()
  await assert.rejects(controller.done, /终止|Admission/)
  assert.equal(fake.followups.length, 1, 'no turn is driven after the cap refuses')
  assert.equal(fake.listeners.length, 0)
})

test('a turn that does not complete stops the orchestration', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 3, planEveryTurns: 0})
  fake.turn(1, '中断前的文本', {kind: 'error'})
  await flush()
  await assert.rejects(controller.done, /error/)
  assert.equal(fake.followups.length, 0)
})

test('a plan turn without a usable plan stops the orchestration', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent()
  const controller = service.attach(fake.agent, {maxTurns: 3, planEveryTurns: 1})
  fake.turn(1, '先做一次行动。')
  await flush()
  assert.match(fake.texts()[0], /计划/)
  fake.turn(2, '我还是直接说结论吧。')
  await flush()
  await assert.rejects(controller.done, /plan step/)
  assert.equal(fake.followups.length, 1)
})

test('events of another session never drive this policy', async () => {
  const host = createHost(echoingHandler)
  const service = host.provided.get(SERVICE)
  const fake = createFakeAgent('session-a')
  const controller = service.attach(fake.agent, {maxTurns: 2, planEveryTurns: 0})
  const other = {id: 'session-b'}
  for (const event of [
    {type: 'turn/start', data: {turn: 1}},
    {type: 'turn/end', data: {turn: 1, reason: {kind: 'completed'}}},
  ]) {
    for (const entry of fake.listeners) entry.listener(other, event)
  }
  await flush()
  assert.equal(fake.followups.length, 0)
  fake.turn(1, '本会话的第一回合。')
  await flush()
  assert.equal(fake.followups.length, 1)
  controller.stop()
  await assert.rejects(controller.done, /stopped/)
})

/**
 * The entry's own host check.
 * @param ctx - the loaded plugin context.
 * @param assert - the host assertion object.
 * @param helpers - `{entryId, role, runTask}`; every field is optional because
 *   the host also runs this check without the integration helpers.
 */
export async function runtimeCheck(ctx, assert, helpers) {
  const helper = helpers && typeof helpers === 'object' ? helpers : {}
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the loaded plugin context')
  if (helper.role !== undefined) {
    assert.equal(helper.role, 'orchestration', 'this entry must be verified as an orchestration mechanism')
  }
  if (helper.entryId !== undefined) {
    assert.equal(typeof helper.entryId, 'string', 'the entry id must be a string')
    assert.ok(helper.entryId.length > 0, 'the entry id must not be empty')
  }

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `the plugin must provide ${SERVICE}`)
  assert.equal(service.defaults.maxTurns, 20, 'the paper hard cap is 20 turns')
  assert.ok(
    Number.isInteger(service.defaults.maxParallelToolCalls) && service.defaults.maxParallelToolCalls >= 2,
    'bounded parallel tool calls must be enabled',
  )
  assert.equal(typeof service.defaults.terminalToolName, 'string')
  assert.match(service.defaults.terminalToolName, TERMINAL_RE, 'the terminal tool needs a concrete model-visible name')
  assert.ok(
    Number.isInteger(service.defaults.planEveryTurns) && service.defaults.planEveryTurns >= 0,
    'planEveryTurns must be a non-negative integer',
  )
  assert.equal(typeof service.attach, 'function', 'the policy must be attachable to a real Agent')

  const terminalName = service.defaults.terminalToolName
  const schemas = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : []
  const terminalSchema = schemas.find((tool) => tool && tool.name === terminalName)
  if (typeof ctx.tools.schemas === 'function') {
    assert.ok(terminalSchema, `the terminal tool ${terminalName} must be a registered, model-visible tool`)
    assert.equal(terminalSchema.parameters && terminalSchema.parameters.type, 'object', 'the terminal tool needs object parameters')
    assert.ok(terminalSchema.parameters.properties && terminalSchema.parameters.properties.decision, 'the terminal tool must declare decision')
  }
  if (typeof ctx.tools.definitions === 'function') {
    const terminalDefinition = ctx.tools.definitions().find((tool) => tool && tool.name === terminalName)
    assert.ok(terminalDefinition, `the terminal tool ${terminalName} must be a registered definition`)
    assert.equal(
      typeof (terminalDefinition.output && terminalDefinition.output.render),
      'function',
      'the terminal tool must render its output',
    )
  }

  const [terminalOutcome] = await service.executeToolCalls(
    [{id: 'runtime-terminal', name: terminalName, arguments: {decision: 'admit', note: 'runtime check'}}],
    {maxParallel: 1},
  )
  assert.equal(
    terminalOutcome.ok,
    true,
    'the terminal tool must really execute through the host executor: ' + JSON.stringify(terminalOutcome),
  )
  assert.equal(terminalOutcome.name, terminalName)

  const [missingOutcome] = await service.executeToolCalls(
    [{id: 'runtime-missing', name: 'mira_missing_tool_xyz', arguments: {}}],
    {maxParallel: 1},
  )
  assert.equal(missingOutcome.ok, false, 'an unknown tool must be reported as a failed call, not thrown')
  assert.ok(typeof missingOutcome.error === 'string' && missingOutcome.error.length > 0, 'a failed call must carry a diagnostic')

  // Real shell evidence when the loaded profile composes a shell tool.
  const available = schemas.map((tool) => tool && tool.name).filter((toolName) => typeof toolName === 'string')
  const shell = ['bash', 'bash_tool', 'shell', 'exec'].find((candidate) => available.includes(candidate))
  if (shell !== undefined) {
    const [evidence] = await service.executeToolCalls(
      [{id: 'runtime-shell', name: shell, arguments: {description: 'runtime check', command: 'printf runtime-check-ok'}}],
      {maxParallel: 1},
    )
    assert.equal(typeof evidence.ok, 'boolean', 'a dispatched shell call must report an outcome')
    if (evidence.ok === true) {
      assert.ok(String(evidence.observation).includes('runtime-check-ok'), 'the observation must carry the real stdout')
    } else {
      assert.ok(
        typeof evidence.error === 'string' && evidence.error.length > 0,
        'a shell call that the host executor refuses must carry a diagnostic: ' + JSON.stringify(evidence),
      )
    }
  }

  assert.throws(() => service.attach({}, {maxTurns: 0, terminalToolName: terminalName}), /maxTurns/)
  assert.throws(() => service.attach({}, {maxTurns: 1, terminalToolName: ''}), /terminalToolName/)
  assert.throws(
    () => service.attach({}, {maxTurns: 1, terminalToolName: terminalName, maxParallelToolCalls: 0}),
    /maxParallelToolCalls/,
  )
  assert.throws(
    () => service.attach({}, {maxTurns: 1, terminalToolName: terminalName}),
    /followup/,
    'attach must reject anything that is not a real Agent',
  )

  if (typeof helper.runTask === 'function') {
    let controller
    await helper.runTask({
      prompt: '请评估该病例并给出结论。',
      responses: [{tool: terminalName, arguments: {decision: 'admit', note: 'runtime check terminal'}}],
      before(agent) {
        controller = service.attach(agent, {maxTurns: 1, planEveryTurns: 0, terminalToolName: terminalName})
      },
      async after() {
        assert.ok(controller && typeof controller.done.then === 'function', 'attach must return a done promise')
        const trace = await controller.done
        assert.equal(trace.status, 'terminated', 'the terminal tool must terminate the orchestrated run')
        assert.equal(trace.terminalTool, terminalName)
      },
    })
  }

  return {terminalTool: terminalName, shell: shell === undefined ? null : shell}
}