// LOCKED: false
// Independent acceptance check for the ChemCrow ReAct agent-loop replacement.
//
// Scope: this file is frozen evidence for one entry check. It never imports the
// plugin under test, never fabricates a Context, and never binds to a concrete
// entry hash: the entry identity is whatever the host passes in `entryId`.
//
// Two phases:
//   runtimeCheck     - real registry/services: agent publication, Agent surface,
//                      dispose/unregister, tool definitions contract.
//   integrationCheck - a fresh real DSH Profile driven through the host
//                      `runTask` adapter: two real Agent turns with real model
//                      requests, real host bash execution, published tool-call
//                      blocks linked to tool/call + tool/result events, and a
//                      dispose-then-storage replay read back through
//                      `ctx.sessionQuery.readSession`.
import assertModule from 'node:assert/strict'
import {execFileSync} from 'node:child_process'

/** Host-provided assertion object (same node:assert/strict module); kept as the single sink. */
let assert = assertModule
function bindAssert(hostAssert) {
  if (hostAssert && typeof hostAssert.ok === 'function') assert = hostAssert
}

/** Entry ids are catalog-generated; never hard-code a historical hash. */
const ENTRY_ID_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const ORCHESTRATION_ROLE = 'orchestration'

// --- Deterministic fixtures (independent data only) -------------------------
// Each probe prints a marker plus a shell arithmetic result. The literal
// command text never contains the computed token, so "the model saw the
// observation" cannot be satisfied by the echoed command.
const PROBE_A = 'CHEMCROW-PROBE-A'
const PROBE_B = 'CHEMCROW-PROBE-B'
const PROBE_C = 'CHEMCROW-PROBE-C'
const OUTPUT_A = 'CHEMCROW-PROBE-A-42'
const OUTPUT_B = 'CHEMCROW-PROBE-B-49'
const OUTPUT_C = 'CHEMCROW-PROBE-C-56'
const COMMAND_A = `printf '%s\\n' '${PROBE_A}-'$((6*7))`
const COMMAND_B = `printf '%s\\n' '${PROBE_B}-'$((7*7))`
const COMMAND_C = `printf '%s\\n' '${PROBE_C}-'$((8*7))`
const THOUGHT_A = 'The first probe value must come from the real bash tool.'
const THOUGHT_B = 'The first observation arrived; the second probe is next.'
const THOUGHT_C = 'The format reminder arrived; the third probe runs next.'
const FINAL_ONE = 'Both probe values were confirmed by real bash execution.'
const FINAL_TWO = 'The recovered ReAct turn used a real bash call and finished.'
const INVALID_TEXT = 'Two values are known but the report is not written yet.'
const PROMPT_ONE = 'Record the probe values with the bash tool, then report the outcome.'
const PROMPT_TWO = 'Recover from an unusable model response and record the third probe value.'

function reactAction(thought, description, command) {
  return `Thought: ${thought}\nAction: bash\nAction Input: ${JSON.stringify({description, command})}`
}
function reactFinal(thought, answer) {
  return `Thought: ${thought}\nFinal Answer: ${answer}`
}

const TURN_ONE = [
  reactAction(THOUGHT_A, 'print the first probe value', COMMAND_A),
  reactAction(THOUGHT_B, 'print the second probe value', COMMAND_B),
  reactFinal('Both probe values are observed, so the answer is available.', FINAL_ONE),
]
const TURN_TWO = [
  INVALID_TEXT,
  reactAction(THOUGHT_C, 'print the third probe value', COMMAND_C),
  reactFinal('The third probe value is observed.', FINAL_TWO),
]

// --- Content extraction -----------------------------------------------------
// Only model-visible text: `messages[].content` text blocks of ONE request.
// Never recurse into arbitrary strings, tool-call argument payloads, metadata,
// or a whole transcript: that would count non-text fields as model context.
function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function requestText(request) {
  assert.ok(request && Array.isArray(request.messages), 'a captured model request must carry messages')
  return request.messages
    .map((message) => blocksText(message && message.content))
    .filter((text) => text.length > 0)
    .join('\n')
}

function assistantTextsOf(events) {
  return events
    .filter((event) => event.type === 'assistant/message')
    .map((event) => blocksText(event.data?.message?.content))
}

function toolResultText(event) {
  return blocksText(event.data?.message?.content)
}

async function withTimeout(promise, label, ms = 10000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// --- Published-log invariants ----------------------------------------------
// A real Agent log must be a balanced, self-consistent transcript:
// turn/start ... step/start ... request/header ... assistant/message ...
// tool/call ... tool/result ... step/end ... turn/end.
// Every native tool/call needs a PUBLISHED assistant `tool-call` block with the
// same id/name/arguments; every tool/result needs a matching tool/call and a
// real (non-repair) tool result. Repair artifacts are rejected explicitly.
function validateLog(events, label) {
  assert.ok(Array.isArray(events) && events.length > 0, `${label}: the session log is empty`)
  let openTurn = undefined
  let openStep = undefined
  let closedTurns = 0
  const steps = []
  const headers = []
  const publishedBlocks = []
  const calls = []
  const results = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    assert.ok(Number.isSafeInteger(event.seq), `${label}: event ${index} has no sequence number`)
    if (index > 0) assert.ok(event.seq > events[index - 1].seq, `${label}: event sequences must strictly increase`)
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start': {
        assert.equal(openTurn, undefined, `${label}: turn/start ${data.turn} is nested inside turn ${openTurn}`)
        assert.ok(Number.isSafeInteger(data.turn), `${label}: turn/start needs a numeric turn`)
        openTurn = data.turn
        break
      }
      case 'turn/end': {
        assert.notEqual(openTurn, undefined, `${label}: turn/end without turn/start`)
        assert.equal(data.turn, openTurn, `${label}: turn/end must close the open turn`)
        assert.equal(openStep, undefined, `${label}: turn ${openTurn} ends while step ${openStep} is open`)
        closedTurns += 1
        openTurn = undefined
        break
      }
      case 'step/start': {
        assert.notEqual(openTurn, undefined, `${label}: step/start outside a turn`)
        assert.equal(openStep, undefined, `${label}: step/start ${data.step} is nested inside step ${openStep}`)
        assert.equal(data.turn, openTurn, `${label}: step/start must belong to the open turn`)
        assert.ok(Number.isSafeInteger(data.step), `${label}: step/start needs a numeric step`)
        openStep = data.step
        steps.push({turn: data.turn, step: data.step})
        break
      }
      case 'step/end': {
        assert.equal(openStep, data.step, `${label}: step/end must close the open step`)
        assert.equal(data.turn, openTurn, `${label}: step/end must close a step of the open turn`)
        openStep = undefined
        break
      }
      case 'request/header': {
        assert.notEqual(openStep, undefined, `${label}: request/header outside an open step`)
        const config = data.header?.config
        assert.ok(config && typeof config === 'object', `${label}: request/header must publish header.config`)
        assert.ok(typeof config.provider === 'string' && config.provider.length > 0, `${label}: header.config.provider is required`)
        assert.ok(typeof config.model === 'string' && config.model.length > 0, `${label}: header.config.model is required`)
        headers.push({turn: openTurn, step: openStep})
        break
      }
      case 'assistant/message': {
        assert.notEqual(openStep, undefined, `${label}: assistant/message outside an open step`)
        assert.equal(data.turn, openTurn, `${label}: assistant/message must belong to the open turn`)
        assert.equal(data.step, openStep, `${label}: assistant/message must belong to the open step`)
        const message = data.message
        assert.ok(message && typeof message === 'object', `${label}: assistant/message needs a message`)
        assert.equal(message.role, 'assistant', `${label}: assistant/message role must be assistant`)
        assert.equal(message.source?.kind, 'model', `${label}: assistant/message source must be the model`)
        assert.ok(typeof message.source.provider === 'string' && message.source.provider.length > 0, `${label}: assistant/message source.provider is required`)
        assert.ok(typeof message.source.model === 'string' && message.source.model.length > 0, `${label}: assistant/message source.model is required`)
        assert.ok(Array.isArray(message.content) && message.content.length > 0, `${label}: assistant/message content is empty`)
        for (const block of message.content) {
          if (block?.type === 'tool-call') {
            assert.ok(typeof block.id === 'string' && block.id.length > 0, `${label}: a published tool-call block needs an id`)
            assert.ok(typeof block.name === 'string' && block.name.length > 0, `${label}: a published tool-call block needs a name`)
            assert.equal(typeof block.arguments, 'string', `${label}: published tool-call arguments must be a JSON string`)
            publishedBlocks.push({id: block.id, name: block.name, arguments: block.arguments, turn: data.turn, step: data.step})
          } else {
            assert.equal(block?.type, 'text', `${label}: unexpected assistant content block type ${String(block?.type)}`)
            assert.equal(typeof block.text, 'string', `${label}: assistant text blocks must carry text`)
          }
        }
        break
      }
      case 'tool/call': {
        assert.notEqual(openStep, undefined, `${label}: tool/call outside an open step`)
        assert.equal(data.turn, openTurn, `${label}: tool/call must belong to the open turn`)
        assert.equal(data.step, openStep, `${label}: tool/call must belong to the open step`)
        const callId = data.callId
        assert.ok(typeof callId === 'string' && callId.length > 0, `${label}: tool/call needs a callId`)
        assert.ok(typeof data.name === 'string' && data.name.length > 0, `${label}: tool/call needs a tool name`)
        const block = publishedBlocks.find((entry) => entry.id === callId)
        assert.ok(block, `${label}: tool/call ${callId} has no published assistant tool-call block with the same id`)
        assert.equal(block.name, data.name, `${label}: published tool-call name disagrees with tool/call`)
        assert.equal(block.turn, data.turn, `${label}: published tool-call block belongs to another turn`)
        assert.equal(block.step, data.step, `${label}: published tool-call block belongs to another step`)
        let parsed
        try {
          parsed = JSON.parse(block.arguments)
        } catch (error) {
          assert.fail(`${label}: published tool-call arguments are not JSON: ${String(error)}`)
        }
        assert.deepEqual(parsed, JSON.parse(data.arguments), `${label}: published tool-call arguments disagree with tool/call`)
        calls.push({callId, name: data.name, arguments: parsed, seq: event.seq})
        break
      }
      case 'tool/result': {
        const message = data.message
        assert.ok(message && typeof message === 'object', `${label}: tool/result needs a message`)
        assert.equal(message.role, 'tool', `${label}: tool/result role must be tool`)
        assert.equal(message.source?.kind, 'tool', `${label}: tool/result source.kind must be tool`)
        assert.equal(message.toolCallId, message.source.callId, `${label}: tool/result toolCallId must match its source callId`)
        const call = calls.find((entry) => entry.callId === message.toolCallId)
        assert.ok(call, `${label}: tool/result ${String(message.toolCallId)} has no preceding tool/call`)
        const text = toolResultText(event)
        assert.ok(!/ToolNotStartedError|ToolOutcomeUnknownError/.test(text), `${label}: repaired tool result instead of a real one: ${text}`)
        assert.equal(message.isError, false, `${label}: tool/result ${call.name} failed: ${text}`)
        results.push({callId: call.callId, name: call.name, text})
        break
      }
      case 'user/message': {
        assert.notEqual(openTurn, undefined, `${label}: user/message appended outside a real turn`)
        break
      }
      default:
        break
    }
  }
  assert.equal(openTurn, undefined, `${label}: the log ends with an open turn`)
  assert.equal(openStep, undefined, `${label}: the log ends with an open step`)
  assert.equal(headers.length, steps.length, `${label}: every model step must publish exactly one request/header`)
  return {turns: closedTurns, steps, headers, publishedBlocks, calls, results, assistantTexts: assistantTextsOf(events)}
}

function assertBalancedTurn(log, expected, label) {
  assert.equal(log.steps.length, expected.steps, `${label}: expected ${expected.steps} model steps, saw ${log.steps.length}`)
  assert.equal(log.headers.length, expected.steps, `${label}: expected one request/header per model step`)
  assert.equal(log.calls.length, expected.calls, `${label}: expected ${expected.calls} real tool calls, saw ${log.calls.length}`)
  assert.equal(log.results.length, expected.calls, `${label}: expected ${expected.calls} real tool results, saw ${log.results.length}`)
  assert.equal(log.assistantTexts.length, expected.steps, `${label}: expected one assistant/message per model step`)
}

// --- Tool contract ----------------------------------------------------------
// The real `parameters` projection is JSON Schema: required names live in the
// top-level `required` array and the field schemas live in `properties`. The
// flat (`parameters.command.required`) reading is not the SDK contract.
function assertBashJsonSchema(parameters, label) {
  assert.ok(parameters && typeof parameters === 'object', `${label}: bash parameters must be a JSON Schema object`)
  assert.equal(parameters.type, 'object', `${label}: bash parameters must be an object schema`)
  assert.ok(parameters.properties && typeof parameters.properties === 'object', `${label}: bash parameters must declare properties`)
  assert.ok(Array.isArray(parameters.required), `${label}: bash parameters must declare a top-level required array`)
  for (const name of ['description', 'command']) {
    assert.ok(parameters.required.includes(name), `${label}: bash must require "${name}"`)
    const property = parameters.properties[name]
    assert.ok(property && typeof property === 'object', `${label}: bash must declare properties.${name}`)
    assert.equal(property.type, 'string', `${label}: bash properties.${name} must be a string schema`)
  }
  assert.equal(parameters.command, undefined, `${label}: bash parameters must not expose flat per-field schemas`)
  assert.equal(parameters.properties.command?.required, undefined, `${label}: per-field required flags are not the JSON Schema contract`)
}

function assertRealBash(commandsByOutput) {
  for (const [command, output] of commandsByOutput) {
    const printed = execFileSync('bash', ['-c', command], {encoding: 'utf8'}).trim()
    assert.equal(printed, output, `fixture command must print ${output}`)
  }
}

async function readSessionLog(ctx, sessionId, label) {
  const query = ctx.sessionQuery ?? (typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined)
  assert.ok(query && typeof query.readSession === 'function', `${label}: the deployment must expose the sessionQuery read service`)
  return await query.readSession(sessionId)
}

// --- Phase 1: runtime -------------------------------------------------------
export async function runtimeCheck(ctx, hostAssert, meta = {}) {
  bindAssert(hostAssert)
  const {entryId, role} = meta
  assert.ok(typeof entryId === 'string' && ENTRY_ID_PATTERN.test(entryId), `entry id must be a catalog id, saw ${String(entryId)}`)
  assert.equal(role, ORCHESTRATION_ROLE, 'the loop replacement must be accepted in the orchestration role')
  assert.ok(ctx && typeof ctx === 'object', 'runtime check needs the real DSH context')
  assert.equal(typeof ctx.agents.create, 'function', 'agents.create must exist')
  assert.equal(typeof ctx.agents.get, 'function', 'agents.get must exist')
  assert.equal(typeof ctx.tools.definitions, 'function', 'tools.definitions must exist')
  assert.equal(typeof ctx.tools.schemas, 'function', 'tools.schemas must exist')
  assert.equal(typeof ctx.llm.stream, 'function', 'llm.stream must exist')
  assert.equal(typeof ctx.sessions.prepare, 'function', 'sessions.prepare must exist')

  // Ground the probe values in the real shell so a passing observation cannot be
  // satisfied by the echoed command text.
  assertRealBash([[COMMAND_A, OUTPUT_A], [COMMAND_B, OUTPUT_B], [COMMAND_C, OUTPUT_C]])
  for (const [left, right] of [[OUTPUT_A, OUTPUT_B], [OUTPUT_A, OUTPUT_C], [OUTPUT_B, OUTPUT_C]]) {
    assert.ok(!left.includes(right) && !right.includes(left), `probe outputs must stay distinguishable: ${left} / ${right}`)
  }

  const cwd = process.cwd()
  const sessionOne = `acceptance-runtime-${globalThis.crypto.randomUUID()}`
  const sessionTwo = `acceptance-runtime-${globalThis.crypto.randomUUID()}`
  let handleOne
  let handleTwo
  try {
    handleOne = await withTimeout(ctx.agents.create({sessionId: sessionOne, meta: {cwd}}), 'agents.create (first)')
    const agent = handleOne?.agent
    assert.ok(agent && typeof agent === 'object', 'agents.create must return a real Agent handle')
    assert.equal(typeof handleOne.dispose, 'function', 'the Agent handle must expose dispose')
    assert.equal(agent.id, sessionOne, 'the Agent must be published on the requested session id')
    assert.ok(agent.session && typeof agent.session === 'object', 'the Agent must carry its real Session')
    assert.equal(agent.session.id, sessionOne, 'the Agent session id must match the created session')
    assert.equal(agent.session.header?.cwd, cwd, 'the Agent session header must keep the requested cwd')
    assert.equal(typeof agent.session.append, 'function', 'the Agent must expose the session append channel')
    assert.equal(typeof agent.ctx, 'object', 'the Agent must carry its host context')
    assert.equal(ctx.agents.get(sessionOne), agent, 'the Agent must be published in the live registry')
    assert.equal(agent.status, 'idle', 'a freshly created Agent must be idle')
    assert.ok(Array.isArray(agent.inbox?.nextTurn) && Array.isArray(agent.inbox?.nextStep), 'the Agent inbox must expose nextTurn and nextStep queues')
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject', 'dispose']) {
      assert.equal(typeof agent[method], 'function', `the Agent must expose ${method}()`)
    }
    for (const method of ['current', 'select']) {
      assert.equal(typeof agent.model?.[method], 'function', `the Agent must expose model.${method}()`)
    }
    agent.model.select({provider: 'acceptance-runtime', model: 'deterministic-runtime'})
    assert.deepEqual(agent.model.current(), {provider: 'acceptance-runtime', model: 'deterministic-runtime'}, 'the Agent model selection must round-trip')
    assert.throws(() => agent.model.select({provider: '', model: 'x'}), 'an empty provider must be rejected by the model selection')
    await withTimeout(agent.whenIdle(), 'agent.whenIdle() on a fresh Agent', 5000)

    const definitions = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the Agent must see registered tool definitions')
    const bash = definitions.find((definition) => definition.name === 'bash')
    assert.ok(bash, 'the real bash tool must be registered for the Agent')
    assertBashJsonSchema(bash.parameters, 'tools.definitions')
    const schemas = ctx.tools.schemas(agent)
    const bashSchema = schemas.find((schema) => schema.name === 'bash')
    assert.ok(bashSchema, 'the model-visible tool catalogue must include bash')
    assertBashJsonSchema(bashSchema.parameters, 'tools.schemas')
    assert.deepEqual(bashSchema.parameters.required, bash.parameters.required, 'the model-visible schema must keep the same required contract')

    handleTwo = await withTimeout(ctx.agents.create({sessionId: sessionTwo, meta: {cwd}}), 'agents.create (second)')
    const agentTwo = handleTwo?.agent
    assert.ok(agentTwo && agentTwo !== agent, 'a second Agent must be a distinct object')
    assert.equal(agentTwo.id, sessionTwo, 'the second Agent must use the second session id')
    assert.equal(ctx.agents.get(sessionTwo), agentTwo, 'the second Agent must be published')
    assert.equal(ctx.agents.get(sessionOne), agent, 'creating a second Agent must not displace the first')

    await withTimeout(handleOne.dispose(), 'handle.dispose() (first)')
    assert.equal(ctx.agents.get(sessionOne), undefined, 'dispose must unregister the Agent')
    assert.equal(ctx.agents.get(sessionTwo), agentTwo, 'disposing one Agent must not unregister another')
    await withTimeout(handleOne.dispose(), 'handle.dispose() (idempotent)')
    await withTimeout(handleTwo.dispose(), 'handle.dispose() (second)')
    assert.equal(ctx.agents.get(sessionTwo), undefined, 'dispose must unregister the second Agent')
    handleOne = undefined
    handleTwo = undefined
    console.log(JSON.stringify({phase: 'runtime', entryId, role, agents: 2, bash: 'json-schema', disposed: true}))
  } finally {
    for (const handle of [handleOne, handleTwo]) {
      if (!handle) continue
      try {
        await handle.dispose()
      } catch {
        // Best-effort cleanup keeps the primary failure visible.
      }
    }
  }
}

// --- Phase 2: integration ---------------------------------------------------
export async function integrationCheck(ctx, hostAssert, {entryId, role, runTask} = {}) {
  bindAssert(hostAssert)
  assert.ok(typeof entryId === 'string' && ENTRY_ID_PATTERN.test(entryId), `entry id must be a catalog id, saw ${String(entryId)}`)
  assert.equal(role, ORCHESTRATION_ROLE, 'the loop replacement must be accepted in the orchestration role')
  assert.equal(typeof runTask, 'function', 'the integration phase needs the host runTask adapter')
  assertRealBash([[COMMAND_A, OUTPUT_A], [COMMAND_B, OUTPUT_B], [COMMAND_C, OUTPUT_C]])

  const captured = []

  // Turn 1: two dependent bash actions and a final answer.
  const first = await runTask({
    prompt: PROMPT_ONE,
    responses: TURN_ONE,
    before: async (agent) => {
      const publishedBash = ctx.tools.definitions(agent).find((definition) => definition.name === 'bash')
      assert.ok(publishedBash, 'before: the Agent must see the real bash tool definition')
      assertBashJsonSchema(publishedBash.parameters, 'before/tools.definitions')
      assert.equal(ctx.agents.get(agent.id), agent, 'before: the Agent must already be published')
      captured.push({publishedBash, cwd: agent.session.header?.cwd, sessionId: agent.id})
    },
    after: async (agent, result) => {
      // The callback `result` is authoritative: it exists before runTask returns.
      assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'after: runTask must hand over the real requests and events')
      assert.equal(ctx.agents.get(agent.id), agent, 'after: the Agent must stay published through a completed turn')
      const snapshot = await readSessionLog(ctx, agent.id, 'after/turn 1')
      assert.equal(snapshot.session.id, agent.id, 'after: the session read must resolve the same session')
      for (const event of result.events) {
        assert.ok(snapshot.events.some((entry) => entry.seq === event.seq && entry.type === event.type), `after: the session read lost ${event.type}@${event.seq}`)
      }

      const log = validateLog(snapshot.events, 'turn 1')
      assertBalancedTurn(log, {steps: 3, calls: 2}, 'turn 1')
      assert.equal(log.turns, 1, 'turn 1: exactly one real Agent turn must complete')
      assert.deepEqual(log.calls.map((call) => call.name), ['bash', 'bash'], 'turn 1: both actions must execute the real host bash tool')
      assert.equal(log.calls[0].arguments.command, COMMAND_A, 'turn 1: the first action must execute the fixture command')
      assert.equal(log.calls[1].arguments.command, COMMAND_B, 'turn 1: the second action must execute the second fixture command')
      assert.equal(typeof log.calls[0].arguments.description, 'string', 'turn 1: the real bash description argument must reach the tool')
      assert.ok(log.results[0].text.includes(OUTPUT_A), `turn 1: the first observation must contain the real bash output: ${log.results[0].text}`)
      assert.ok(log.results[1].text.includes(OUTPUT_B), `turn 1: the second observation must contain the real bash output: ${log.results[1].text}`)
      assert.ok(!log.results[0].text.includes(OUTPUT_B), 'turn 1: the first observation must not contain the second output')

      // Published transcript: the ReAct reasoning stays model-visible and the
      // loop's final assistant message is the answer only.
      assert.ok(log.assistantTexts[0].includes(THOUGHT_A), 'turn 1: the first assistant message must keep the first Thought')
      assert.ok(log.assistantTexts[0].includes('Action: bash'), 'turn 1: the first assistant message must keep the Action text')
      assert.equal(log.assistantTexts[2], FINAL_ONE, 'turn 1: the final assistant message must carry only the Final Answer')
      assert.ok(log.assistantTexts.every((text) => !/max steps exceeded/i.test(text)), 'turn 1: the loop must not exhaust its step budget')

      // Model-visible context: the prompt, the tool catalogue, and the
      // observations must be visible; later steps must see earlier results and
      // never a result that did not exist yet.
      assert.equal(result.requests.length, 3, `turn 1: expected 3 model requests, saw ${result.requests.length}`)
      const first_ = requestText(result.requests[0])
      const second = requestText(result.requests[1])
      const third = requestText(result.requests[2])
      assert.ok(first_.includes(PROMPT_ONE), 'turn 1: the first request must carry the real user prompt')
      assert.ok(first_.includes('Action Input') && first_.includes('Final Answer') && first_.includes('Observation'), 'turn 1: the system prompt must describe the ReAct protocol')
      assert.ok(first_.includes('bash'), 'turn 1: the first request must advertise the bash tool')
      assert.ok(!first_.includes(OUTPUT_A) && !first_.includes(OUTPUT_B), 'turn 1: the first request must not contain an observation that did not exist yet')
      assert.ok(second.includes(THOUGHT_A), 'turn 1: the second request must carry the first Thought')
      assert.ok(second.includes('Observation: ' + OUTPUT_A), 'turn 1: the second request must carry the first real bash observation')
      assert.ok(second.includes(OUTPUT_A), 'turn 1: the second request must carry the first real bash output')
      assert.ok(!second.includes(OUTPUT_B), 'turn 1: the second request must not contain the later output')
      assert.ok(third.includes(OUTPUT_A) && third.includes(OUTPUT_B), 'turn 1: the third request must carry both observations')
      assert.ok(third.includes(THOUGHT_B), 'turn 1: the third request must carry the second Thought')
      assert.ok(!third.includes(FINAL_TWO), 'turn 1: the third request must not contain another turn answer')

      const tools = result.requests[0].tools
      assert.ok(Array.isArray(tools) && tools.length > 0, 'turn 1: the model request must publish the tool catalogue')
      const bash = tools.find((tool) => tool.name === 'bash')
      assert.ok(bash, 'turn 1: bash must be part of the model-visible tool catalogue')
      assertBashJsonSchema(bash.parameters, 'turn 1/request.tools')
      assert.deepEqual(bash.parameters.required, captured[0].publishedBash.parameters.required, 'turn 1: the published schema must match the Agent definition')

      const end = snapshot.events.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal(end?.data?.reason?.kind, 'completed', 'turn 1: the turn must complete successfully')
      captured[0].turns = 1
    },
  })
  assert.ok(first && Array.isArray(first.events), 'turn 1: runTask must return the turn result')
  const firstSession = captured[0]?.sessionId
  assert.ok(typeof firstSession === 'string' && firstSession.length > 0, 'turn 1: the real session id must be observable')

  // Turn 2: an unusable model response must be fed back as a format
  // observation, then the loop must recover with a real tool call and finish.
  const second = await runTask({
    prompt: PROMPT_TWO,
    responses: TURN_TWO,
    before: async (agent) => {
      assert.equal(ctx.agents.get(agent.id), agent, 'before: the second Agent must already be published')
      captured.push({sessionId: agent.id, cwd: agent.session.header?.cwd})
    },
    after: async (agent, result) => {
      assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events), 'after: runTask must hand over the real requests and events')
      const snapshot = await readSessionLog(ctx, agent.id, 'after/turn 2')
      const log = validateLog(snapshot.events, 'turn 2')
      assertBalancedTurn(log, {steps: 3, calls: 1}, 'turn 2')
      assert.equal(log.turns, 1, 'turn 2: exactly one real Agent turn must complete')
      assert.equal(log.assistantTexts[0], INVALID_TEXT, 'turn 2: the unusable response must be published verbatim')
      assert.equal(log.calls.length, 1, 'turn 2: the unusable response must not execute a tool')
      assert.equal(log.calls[0].arguments.command, COMMAND_C, 'turn 2: the recovery action must execute the real bash fixture command')
      assert.ok(log.results[0].text.includes(OUTPUT_C), `turn 2: the recovery observation must contain the real bash output: ${log.results[0].text}`)
      assert.equal(log.assistantTexts[2], FINAL_TWO, 'turn 2: the recovered turn must end with the final answer only')

      // The unusable response must be answered by a NEW published observation
      // that restates the protocol, and that exact observation must reach the
      // next model request.
      const invalidIndex = snapshot.events.findIndex((event) => event.type === 'assistant/message' && blocksText(event.data?.message?.content) === INVALID_TEXT)
      assert.ok(invalidIndex >= 0, 'turn 2: the unusable response must be published as its own assistant message')
      const feedbackEvent = snapshot.events.slice(invalidIndex + 1).find((event) => event.type === 'user/message')
      const feedbackText = blocksText(feedbackEvent?.data?.content)
      assert.ok(feedbackText.startsWith('Observation: '), `turn 2: the format feedback must be an observation, saw ${JSON.stringify(feedbackText.slice(0, 120))}`)
      assert.ok(/thought/i.test(feedbackText) && /final answer/i.test(feedbackText), 'turn 2: the feedback must restate the required ReAct labels')
      assert.ok(!feedbackText.includes(FINAL_TWO), 'turn 2: the feedback must not leak the next answer')

      assert.equal(result.requests.length, 3, `turn 2: expected 3 model requests, saw ${result.requests.length}`)
      const secondRequest = requestText(result.requests[1])
      const thirdRequest = requestText(result.requests[2])
      assert.ok(secondRequest.includes(INVALID_TEXT), 'turn 2: the unusable response must stay in the model-visible history')
      assert.ok(secondRequest.includes(feedbackText.slice(0, 40)), 'turn 2: the published feedback must reach the next model request')
      assert.ok(thirdRequest.includes(THOUGHT_C), 'turn 2: the third request must carry the recovery Thought')
      assert.ok(thirdRequest.includes(OUTPUT_C), 'turn 2: the third request must carry the real recovery observation')
      assert.ok(!secondRequest.includes(OUTPUT_C), 'turn 2: the recovery output cannot appear before it was produced')

      const end = snapshot.events.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal(end?.data?.reason?.kind, 'completed', 'turn 2: the recovered turn must complete successfully')
    },
  })
  assert.ok(second && Array.isArray(second.events), 'turn 2: runTask must return the turn result')
  const secondSession = captured[1]?.sessionId
  assert.ok(typeof secondSession === 'string' && secondSession.length > 0, 'turn 2: the real session id must be observable')

  // Dispose-then-storage replay: after runTask disposed both Agents, the
  // persisted sessions must replay through Session.create without repair
  // artifacts and keep the same tool lifecycle and answers.
  for (const [index, sessionId] of [firstSession, secondSession].entries()) {
    const label = `replay/turn ${index + 1}`
    const replay = await readSessionLog(ctx, sessionId, label)
    assert.equal(replay.session.id, sessionId, `${label}: the stored session must keep its id`)
    assert.equal(replay.session.cwd, captured[index].cwd, `${label}: the stored session must keep its cwd`)
    const log = validateLog(replay.events, label)
    if (index === 0) {
      assertBalancedTurn(log, {steps: 3, calls: 2}, label)
      assert.equal(log.calls[0].arguments.command, COMMAND_A, `${label}: the first stored call must keep its command`)
      assert.equal(log.calls[1].arguments.command, COMMAND_B, `${label}: the second stored call must keep its command`)
      assert.equal(log.assistantTexts[2], FINAL_ONE, `${label}: the stored log must keep the final answer`)
      assert.equal(log.results[0].text.includes(OUTPUT_A), true, `${label}: the stored observation must keep the real output`)
    } else {
      assertBalancedTurn(log, {steps: 3, calls: 1}, label)
      assert.equal(log.assistantTexts[0], INVALID_TEXT, `${label}: the stored log must keep the unusable response`)
      assert.equal(log.calls[0].arguments.command, COMMAND_C, `${label}: the stored recovery call must keep its command`)
      assert.equal(log.assistantTexts[2], FINAL_TWO, `${label}: the stored log must keep the recovered answer`)
    }
    assert.ok(!replay.events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'interrupted'), `${label}: a stored turn must not be repair-closed as interrupted`)
  }

  console.log(JSON.stringify({phase: 'integration', entryId, role, turns: 2, requests: 6, toolCalls: 3, replayed: 2}))
}