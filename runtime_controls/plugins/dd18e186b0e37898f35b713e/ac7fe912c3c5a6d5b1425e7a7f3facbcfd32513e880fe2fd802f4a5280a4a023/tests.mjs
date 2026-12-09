// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  advance,
  apply,
  createLoopState,
  createToolRegistry,
  formatObservation,
  parseModelOutput,
  recordAssistant,
  recordObservation,
  renderSystemPrompt,
  renderToolSpec,
  runToolStep,
} from './index.mjs'

const echoTool = {
  name: 'echo',
  description: 'echo the input back',
  parameters: {text: {required: true, description: 'text to echo'}},
  run: async (input) => `echo:${typeof input === 'string' ? input : JSON.stringify(input)}`,
}

test('tool registry rejects nameless and duplicate tools', () => {
  assert.throws(() => createToolRegistry([{description: 'missing name'}]), /non-empty name/)
  assert.throws(() => createToolRegistry([echoTool, {...echoTool}]), /duplicate tool name/)
  assert.throws(() => createToolRegistry([{name: 'broken', run: 42}]), /non-callable run/)
})

test('tool registry preserves order and supports lookup', () => {
  const registry = createToolRegistry([echoTool, {name: 'bash', description: 'run a shell command'}])
  assert.deepEqual(registry.list.map((tool) => tool.name), ['echo', 'bash'])
  assert.equal(registry.get('echo').description, 'echo the input back')
  assert.equal(registry.get('missing'), undefined)
})

test('renderToolSpec lists every tool with its description', () => {
  const rendered = renderToolSpec(createToolRegistry([echoTool]))
  assert.match(rendered, /echo/)
  assert.match(rendered, /echo the input back/)
  assert.match(renderToolSpec([]), /no tools are registered/)
})

test('system prompt states the ReAct protocol and the step budget', () => {
  const prompt = renderSystemPrompt([echoTool, {name: 'bash', description: 'run a shell command'}], {maxSteps: 3})
  for (const expected of ['Thought', 'Action Input', 'Final Answer', 'bash', 'echo', 'at most 3 tool steps']) {
    assert.ok(prompt.includes(expected), `prompt is missing ${expected}`)
  }
})

test('parseModelOutput extracts a final answer before actions', () => {
  const parsed = parseModelOutput('Thought: done\nFinal Answer: 42 grams')
  assert.equal(parsed.kind, 'final')
  assert.equal(parsed.answer, '42 grams')
})

test('parseModelOutput extracts an action and its JSON input', () => {
  const parsed = parseModelOutput('Thought: need the shell\nAction: bash\nAction Input: {"command":"printf hi"}')
  assert.equal(parsed.kind, 'action')
  assert.equal(parsed.action, 'bash')
  assert.equal(parsed.actionInput, '{"command":"printf hi"}')
})

test('parseModelOutput is recoverable for unusable text', () => {
  const parsed = parseModelOutput('this response is not in the required format')
  assert.equal(parsed.kind, 'invalid')
  assert.match(parsed.reason, /Final Answer/)
})

test('parseModelOutput strips a surrounding code fence', () => {
  const parsed = parseModelOutput('```text\nThought: fenced\nFinal Answer: fenced answer\n```')
  assert.equal(parsed.kind, 'final')
  assert.equal(parsed.answer, 'fenced answer')
})

test('formatObservation clips long output with an explicit marker', () => {
  assert.equal(formatObservation('ok'), 'Observation: ok')
  assert.equal(formatObservation('x'.repeat(100), {maxChars: 10}), `Observation: ${'x'.repeat(10)}…[truncated]`)
})

test('loop state reaches a final answer exactly once', () => {
  const state = createLoopState({maxSteps: 2})
  recordAssistant(state, 'Thought: answer now')
  assert.deepEqual(advance(state, {kind: 'final', answer: 'done'}), {type: 'final', answer: 'done'})
  assert.equal(state.done, true)
  assert.equal(state.answer, 'done')
  assert.throws(() => advance(state, {kind: 'final', answer: 'again'}), /already done/)
})

test('loop state exhausts after the allowed number of actions', () => {
  const state = createLoopState({maxSteps: 1})
  assert.deepEqual(advance(state, {kind: 'action', action: 'echo', actionInput: 'a'}), {type: 'action', action: 'echo', actionInput: 'a'})
  recordObservation(state, 'Observation: echo:a')
  assert.deepEqual(advance(state, {kind: 'action', action: 'echo', actionInput: 'b'}), {type: 'exhausted'})
  assert.equal(state.answer, 'max steps exceeded')
})

test('runToolStep executes known tools and reports failures', async () => {
  const registry = createToolRegistry([echoTool, {
    name: 'fail',
    description: 'always fails',
    run: async () => { throw new Error('bad') },
  }])
  assert.deepEqual(await runToolStep(registry, 'echo', 'hi', {}), {ok: true, output: 'echo:hi'})
  assert.deepEqual(await runToolStep(registry, 'nope', 'hi', {}), {ok: false, error: 'unknown tool: nope'})
  assert.deepEqual(await runToolStep(registry, 'fail', 'hi', {}), {ok: false, error: 'bad'})
})

function createFakeRuntime() {
  const sessions = new Map()
  const agents = new Map()
  let factory
  const ctx = {
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
    sessions: {
      prepare(id, options = {}) {
        if (sessions.has(id)) throw new Error(`session "${id}" already exists`)
        const events = []
        return {
          id,
          header: {id, cwd: options.meta?.cwd ?? '/tmp', isSeeded: false},
          snapshotEvents: () => [...events],
          append(type, data) {
            const event = {seq: events.length, type, data}
            events.push(event)
            return event
          },
        }
      },
      enter(session) {
        sessions.set(session.id, session)
        return () => sessions.delete(session.id)
      },
      announce() {},
    },
    tools: {
      definitions: () => [echoTool],
      schemas: () => [],
      execute: async () => ({results: []}),
    },
    llm: {
      stream() { throw new Error('the fake runtime does not answer model requests') },
    },
    agents: {
      get: (id) => agents.get(id),
      setFactory(next) {
        factory = next
        return () => { if (factory === next) factory = undefined }
      },
      enter(agent) {
        agents.set(agent.id, agent)
        return () => agents.delete(agent.id)
      },
      announce: async () => {},
      async create(options) {
        if (factory === undefined) throw new Error('no agent factory registered')
        return factory.createAgent(ctx, options)
      },
    },
  }
  return {ctx, sessions, agents}
}

test('apply publishes a real agent handle and dispose unregisters it', async () => {
  const {ctx, sessions, agents} = createFakeRuntime()
  apply(ctx, {maxSteps: 2})
  const handle = await ctx.agents.create({sessionId: 'session-cleanroom-1', meta: {cwd: '/tmp/work'}})
  const agent = handle.agent
  assert.equal(agent.id, 'session-cleanroom-1')
  assert.equal(agent.id, agent.session.id)
  assert.equal(agents.get(agent.id), agent)
  assert.equal(sessions.get(agent.id), agent.session)
  assert.equal(agent.status, 'idle')
  assert.equal(agent.options.provider, undefined)
  assert.equal(agent.model.current().provider, undefined)
  assert.ok(Array.isArray(agent.inbox.nextTurn))
  assert.ok(Array.isArray(agent.inbox.nextStep))
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof agent[method], 'function', `agent is missing ${method}`)
  }
  await handle.dispose()
  assert.equal(agents.get(agent.id), undefined)
  assert.equal(sessions.get(agent.id), undefined)
  assert.equal(agent.status, 'idle')
})

test('inbox helpers remove, replace, and splice queued messages', async () => {
  const {ctx} = createFakeRuntime()
  apply(ctx)
  const handle = await ctx.agents.create({sessionId: 'session-cleanroom-2'})
  const agent = handle.agent
  const one = {id: 'm1', role: 'user', content: [{type: 'text', text: 'one'}], source: {kind: 'user'}}
  const two = {id: 'm2', role: 'user', content: [{type: 'text', text: 'two'}], source: {kind: 'user'}}
  const three = {id: 'm3', role: 'user', content: [{type: 'text', text: 'three'}], source: {kind: 'user'}}
  agent.inbox.append('next-turn', one)
  agent.inbox.append('next-turn', two)
  assert.equal(agent.inbox.replace('m1', three), true)
  assert.equal(agent.inbox.nextTurn[0].id, 'm3')
  assert.equal(agent.inbox.remove('m2'), true)
  assert.deepEqual(agent.inbox.nextTurn.map((message) => message.id), ['m3'])
  agent.inbox.splice('next-step', 0, 0, [one])
  assert.deepEqual(agent.inbox.nextStep.map((message) => message.id), ['m1'])
  agent.inbox.clear()
  assert.equal(agent.inbox.nextTurn.length, 0)
  assert.equal(agent.inbox.nextStep.length, 0)
  await handle.dispose()
})

test('cancel clears queued input and whenIdle settles without a rejection', async () => {
  const {ctx} = createFakeRuntime()
  apply(ctx)
  const handle = await ctx.agents.create({sessionId: 'session-cleanroom-3'})
  const agent = handle.agent
  agent.inject({id: 'm1', role: 'user', content: [{type: 'text', text: 'queued'}], source: {kind: 'user'}})
  assert.equal(agent.inbox.nextStep.length, 1)
  agent.cancel({kind: 'user'})
  assert.equal(agent.inbox.nextStep.length, 0)
  await agent.whenIdle()
  assert.equal(agent.status, 'idle')
  await handle.dispose()
})

test('runMaintenance is idle-visible and rejects concurrent maintenance', async () => {
  const {ctx} = createFakeRuntime()
  apply(ctx)
  const handle = await ctx.agents.create({sessionId: 'session-cleanroom-4'})
  const agent = handle.agent
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const running = agent.runMaintenance(async () => {
    await gate
    return 'maintained'
  })
  assert.equal(agent.status, 'idle')
  assert.throws(() => agent.runMaintenance(async () => {}), /busy/)
  release()
  assert.equal(await running, 'maintained')
  await agent.whenIdle()
  await handle.dispose()
})
/**
 * Scripted runtime: same public surface as the clean-room runtime above, but it
 * answers `llm.stream` from a finite script and records host tool execution.
 * It is a unit-test driver only; the independent check uses the real host.
 */
function createScriptedRuntime(responses) {
  const sessions = new Map()
  const agents = new Map()
  const requests = []
  const executions = []
  const queue = [...responses]
  let factory
  const bashTool = {
    name: 'bash',
    description: 'run a shell command',
    parameters: {type: 'object', properties: {command: {type: 'string'}}, required: ['command']},
  }
  const ctx = {
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
    sessions: {
      prepare(id, options = {}) {
        const events = []
        return {
          id,
          header: {id, cwd: options.meta?.cwd ?? '/tmp', isSeeded: false},
          snapshotEvents: () => [...events],
          append(type, data) {
            const event = {seq: events.length, type, data}
            events.push(event)
            return event
          },
        }
      },
      enter(session) {
        sessions.set(session.id, session)
        return () => sessions.delete(session.id)
      },
      announce() {},
    },
    tools: {
      definitions: () => [bashTool],
      schemas: () => [{name: 'bash', description: bashTool.description, parameters: bashTool.parameters}],
      async execute({calls, log, agent}) {
        executions.push({calls: calls.map((call) => ({...call})), log})
        const results = []
        for (const call of calls) {
          agent.session.append('tool/call', {
            turn: log.turn,
            step: log.step,
            callId: call.id,
            name: call.name,
            arguments: call.arguments,
          })
          const content = [{type: 'text', text: 'COMMAND-OUTPUT'}]
          agent.session.append('tool/result', {
            turn: log.turn,
            step: log.step,
            message: {
              role: 'tool',
              toolCallId: call.id,
              source: {kind: 'tool', callId: call.id},
              content,
              isError: false,
            },
          })
          results.push({callId: call.id, result: {content, isError: false}})
        }
        return {results}
      },
    },
    llm: {
      stream(request) {
        requests.push(request)
        const text = String(queue.shift() ?? '')
        return (async function* () {
          yield {type: 'text-delta', text}
          yield {type: 'finish', reason: {kind: 'stop'}}
        })()
      },
    },
    agents: {
      get: (id) => agents.get(id),
      setFactory(next) {
        factory = next
        return () => { if (factory === next) factory = undefined }
      },
      enter(agent) {
        agents.set(agent.id, agent)
        return () => agents.delete(agent.id)
      },
      announce: async () => {},
      async create(options) {
        if (factory === undefined) throw new Error('no agent factory registered')
        return factory.createAgent(ctx, options)
      },
    },
  }
  return {ctx, requests, executions, sessions, agents}
}

const ACTION_ONE = 'Thought: need the shell\nAction: bash\nAction Input: {"command":"printf A"}'
const ACTION_TWO = 'Thought: need the shell again\nAction: bash\nAction Input: {"command":"printf B"}'
const FINAL_ONE = 'Thought: the observation is enough\nFinal Answer: finished'

function textOf(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

async function driveTurn(runtime, sessionId, prompt, config) {
  apply(runtime.ctx, config)
  const handle = await runtime.ctx.agents.create({
    sessionId,
    meta: {cwd: '/tmp/work'},
    agentOptions: {provider: 'unit-provider', model: 'unit-model'},
  })
  handle.agent.followup({id: 'm1', role: 'user', content: [{type: 'text', text: prompt}], source: {kind: 'user'}})
  await handle.agent.whenIdle()
  return {handle, agent: handle.agent, events: handle.agent.session.snapshotEvents()}
}

test('an action step publishes the tool-call block that is then executed', async () => {
  const runtime = createScriptedRuntime([ACTION_ONE, FINAL_ONE])
  const {handle, events} = await driveTurn(runtime, 'session-scripted-1', 'use the shell')
  const assistants = events.filter((event) => event.type === 'assistant/message')
  assert.equal(assistants.length, 2, 'one assistant message per model step')
  const actionContent = assistants[0].data.message.content
  const block = actionContent.find((entry) => entry.type === 'tool-call')
  assert.ok(block, 'the action assistant message must publish the tool call')
  assert.equal(block.name, 'bash')
  assert.equal(block.arguments, '{"command":"printf A"}')
  assert.ok(textOf(assistants[0].data.message).includes('Action: bash'), 'the readable ReAct text must stay in the same message')
  assert.equal(assistants[0].data.message.source.kind, 'model')

  const toolCall = events.find((event) => event.type === 'tool/call')
  const toolResult = events.find((event) => event.type === 'tool/result')
  assert.ok(toolCall && toolResult, 'the host must record the real tool lifecycle')
  assert.equal(toolCall.data.callId, block.id, 'tool/call must reference the published block id')
  assert.equal(toolCall.data.name, block.name)
  assert.deepEqual(JSON.parse(toolCall.data.arguments), JSON.parse(block.arguments))
  assert.equal(toolResult.data.message.toolCallId, block.id)
  assert.equal(runtime.executions.length, 1)
  assert.equal(runtime.executions[0].calls[0].id, block.id, 'the executed call must be the published block')
  assert.deepEqual(runtime.executions[0].log, {turn: 1, step: 1})

  assert.deepEqual(assistants[1].data.message.content, [{type: 'text', text: 'finished'}], 'the final answer step is text-only')
  assert.equal(events.filter((event) => event.type === 'tool/call').length, 1)
  await handle.dispose()
})

test('the model-visible history stays text-only and carries the observation', async () => {
  const runtime = createScriptedRuntime([ACTION_ONE, FINAL_ONE])
  const {handle} = await driveTurn(runtime, 'session-scripted-2', 'use the shell')
  assert.equal(runtime.requests.length, 2)
  const second = runtime.requests[1].messages
  const assistantMessages = second.filter((message) => message.role === 'assistant')
  assert.ok(assistantMessages.length > 0, 'the assistant decision must stay in the model history')
  for (const message of assistantMessages) {
    for (const block of message.content) {
      assert.notEqual(block.type, 'tool-call', 'the ReAct protocol is text-only in the model history')
    }
  }
  const history = second.map(textOf).join('\n')
  assert.ok(history.includes('Action: bash'), 'the Action text must remain visible to the model')
  assert.ok(history.includes('Observation: COMMAND-OUTPUT'), 'the real observation must reach the next request')
  await handle.dispose()
})

test('the step bound publishes no tool call and executes nothing', async () => {
  const runtime = createScriptedRuntime([ACTION_ONE, ACTION_TWO, ACTION_TWO])
  const {handle, events} = await driveTurn(runtime, 'session-scripted-3', 'keep calling tools', {maxSteps: 2})
  assert.equal(runtime.executions.length, 1, 'the exhausted action must not be executed')
  assert.equal(events.filter((event) => event.type === 'tool/call').length, 1)
  const assistants = events.filter((event) => event.type === 'assistant/message')
  assert.equal(assistants.length, 2, 'the exhausted step must not publish a second assistant message')
  assert.equal(assistants[1].data.message.content.filter((block) => block.type === 'tool-call').length, 0)
  const feedback = events.filter((event) => event.type === 'user/message').at(-1)
  assert.match(textOf(feedback.data), /max steps exceeded/)
  await handle.dispose()
})

test('an unusable response is published verbatim and re-prompted', async () => {
  const runtime = createScriptedRuntime(['not a react response', FINAL_ONE])
  const {handle, events} = await driveTurn(runtime, 'session-scripted-4', 'recover please')
  const assistants = events.filter((event) => event.type === 'assistant/message')
  assert.equal(textOf(assistants[0].data.message), 'not a react response')
  assert.equal(events.filter((event) => event.type === 'tool/call').length, 0)
  const feedback = events.filter((event) => event.type === 'user/message').at(-1)
  assert.match(textOf(feedback.data), /^Observation: /)
  assert.match(textOf(feedback.data), /Thought/i)
  assert.match(textOf(feedback.data), /Final Answer/i)
  assert.ok(runtime.requests[1].messages.map(textOf).join('\n').includes('Observation: '), 'the feedback must reach the next request')
  await handle.dispose()
})

/**
 * Install-time contract probe on a real DSH profile.
 *
 * The host imports this module before running the independent acceptance check,
 * so this function must only use public host services and must not start a
 * model request. It publishes a real Agent, checks the SDK surface the host
 * relies on, and leaves the registry clean.
 */
export async function runtimeCheck(ctx, assertion) {
  const sessionId = 'chemcrow-runtime-' + globalThis.crypto.randomUUID()
  const handle = await ctx.agents.create({sessionId, meta: {cwd: process.cwd()}})
  const agent = handle?.agent
  assertion(agent && typeof agent.id === 'string' && agent.id.length > 0, 'apply must publish a session-backed agent')
  assertion.equal(agent.id, sessionId, 'the agent identity must be the requested session id')
  assertion.equal(agent.session?.id, agent.id, 'the agent must own its real session')
  assertion.equal(ctx.agents.get(agent.id)?.id, agent.id, 'the agent must be registered in the host registry')
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assertion.equal(typeof agent[method], 'function', `the agent must expose ${method}`)
  }
  assertion(Array.isArray(agent.inbox?.nextTurn) && Array.isArray(agent.inbox?.nextStep), 'the agent must expose both inbox queues')
  assertion(['idle', 'running'].includes(agent.status), 'the agent must expose a valid lifecycle status')
  await handle.dispose()
  assertion.equal(ctx.agents.get(agent.id), undefined, 'dispose must unregister the agent')
}
