// LOCKED: false
// Independent admission check for the ACP route -> examiner -> verifier ->
// aggregation Entry (paper: ACP, "Agentic Clinical Protocol"; role:
// orchestration).
//
// runtimeCheck(ctx, assert, {entryId, role})
//   Uses the real installed DSH Profile and the real published service. It
//   drives the declared deterministic skeleton directly: routing by task type,
//   the four-part examiner template, the registered deterministic tools, the
//   verifier feedback/regeneration loop with its retry cap, acceptance after
//   the cap, and the structured summary.
//
// integrationCheck(ctx, assert, {entryId, role, runTask})
//   Requires a model-visible ACP orchestration tool in a real native Agent
//   turn. Service registration alone is deliberately not accepted: the
//   mechanism must execute while the host Agent is actually running. The
//   deterministic adapter calls the discovered tool once with two synthetic
//   tasks, one verifiable and one whose evidence is absent from the transcript,
//   and then inspects the real Session events and the second model request.
//
// The integration contract exercised below (documented in review.json):
//   - the installed Profile publishes `acpOrchestrationService`;
//   - it also registers a model-visible tool whose name/description mentions
//     ACP/orchestration and whose parameters are `{tasks: [...]}`;
//   - each task is `{taskType, transcript, items}` and the tool runs the
//     orchestrator over all tasks, returning `{results, report}`;
//   - the built-in deterministic examiner for `listLength` quantifies with the
//     registered `listLength` tool and cites each input item as evidence, so a
//     missing transcript item is a verifier failure.
// The task fixtures are synthetic and contain no patient data.

const SERVICE = 'acpOrchestrationService'
const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const ROLE = 'orchestration'
const PROMPT_MARKER = 'ACP-ORCHESTRATION-INDEPENDENT-2026-11-23'
const FINAL_TEXT = 'ACP orchestration integration complete.'
const TOOL_PATTERN = /acp|orchestrat|examiner/i
const MAX_RETRIES = 3

const GOOD_TASK = {
  taskType: 'listLength',
  transcript: 'alpha beta',
  items: ['alpha', 'beta'],
}

// `ghost` is not in the transcript. An examiner that cites its input items as
// evidence must therefore fail verification on every attempt, exercising the
// retry cap and the "accept after the cap" branch.
const BAD_TASK = {
  taskType: 'listLength',
  transcript: 'alpha beta',
  items: ['alpha', 'ghost'],
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function readToolValue(result) {
  if (!result || typeof result !== 'object') throw new TypeError('tool result is missing')
  if (result.value !== undefined) return result.value
  return JSON.parse(textOf(result.content))
}

function assertBinding(assert, entryId, role) {
  assert.equal(typeof entryId, 'string', 'the check needs the installed Entry identity')
  assert.ok(ENTRY_PATTERN.test(entryId), 'check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(role, ROLE, 'ACP orchestration is an orchestration-role Entry; received role: ' + role)
}

function serviceOf(ctx, assert) {
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'the real context must expose ctx.reflect.get')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'installed Profile must publish ' + SERVICE)
  return service
}

function pickOrchestrationTool(assert, definitions) {
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the native Agent must see a non-empty tool list')
  const matches = definitions.filter(definition => {
    const parameters = definition && definition.parameters
    const properties = parameters && parameters.properties
    return !!(properties && properties.tasks && TOOL_PATTERN.test(String(definition.name) + ' ' + String(definition.description || '')))
  })
  assert.ok(
    matches.length > 0,
    'installed Profile must register a model-visible ACP orchestration tool with a {tasks: ...} parameter; ' +
      'service-only registration is not an executed mechanism. Visible tools: ' +
      definitions.map(definition => definition.name).join(', '),
  )
  assert.equal(matches.length, 1, 'expected exactly one model-visible ACP orchestration tool, got: ' + matches.map(m => m.name).join(', '))
  const tool = matches[0]
  assert.equal(tool.parameters.type, 'object', tool.name + ' parameters must be a JSON object schema')
  assert.equal(tool.parameters.properties.tasks.type, 'array', tool.name + ' must accept a tasks array')
  return tool
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assertBinding(assert, entryId, role)

  const service = serviceOf(ctx, assert)
  for (const member of [
    'buildExaminerTemplate',
    'renderTemplate',
    'createToolRegistry',
    'registerDefaultTools',
    'createOrchestrator',
    'createDefaultOrchestrator',
    'defaultVerifier',
    'defaultSummarizer',
  ]) {
    assert.equal(typeof service[member], 'function', SERVICE + '.' + member + ' must be callable')
  }
  assert.equal(service.maxVerifyIterations, MAX_RETRIES, 'the published retry cap must be ' + MAX_RETRIES)

  // Four-part fixed template: construction is validated and frozen, rendering
  // is deterministic and contains every required section.
  const template = service.buildExaminerTemplate({
    taskIntroduction: 'Count the synthetic items.',
    guidelines: 'Quantify only with registered deterministic tools.',
    outputFormat: 'Return {primitives, evidence}.',
    examples: ['Example: listLength([a, b]) = 2.'],
  })
  assert.ok(Object.isFrozen(template), 'an examiner template must be immutable')
  assert.ok(Object.isFrozen(template.examples), 'template examples must be immutable')
  const prompt = service.renderTemplate(template)
  for (const header of ['## Task Introduction', '## Guidelines', '## Output Format', '## Examples']) {
    assert.ok(prompt.includes(header), 'rendered template must contain ' + header)
  }
  assert.ok(prompt.includes('listLength([a, b]) = 2.'), 'rendered template must carry the declared examples')
  assert.equal(prompt, service.renderTemplate(template), 'template rendering must be deterministic')
  assert.throws(
    () => service.buildExaminerTemplate({...template, examples: []}),
    /examples/,
    'a template without examples must be rejected',
  )

  // Deterministic quantification tools.
  const tools = service.registerDefaultTools(service.createToolRegistry())
  assert.deepEqual(tools.list(), ['countMatches', 'dedupeList', 'keywordCheck', 'listLength'])
  assert.equal(tools.call('listLength', {list: ['a', 'b']}), 2)
  assert.deepEqual(tools.call('keywordCheck', {transcript: 'alpha beta', keywords: ['alpha', 'gamma']}), {
    hits: ['alpha'],
    count: 1,
  })
  assert.deepEqual(tools.call('dedupeList', {list: [' a ', 'a', '', 'b']}), ['a', 'b'])
  assert.deepEqual(tools.call('countMatches', {observed: ['a', 'b', 'a'], expected: ['a']}), {
    matched: 2,
    total: 1,
  })
  assert.throws(() => tools.call('missingTool', {}), /unknown tool/, 'unknown deterministic tools must fail loudly')

  // Route, first verification failure, concrete feedback, second examiner
  // generation, then verification success and structured aggregation.
  let attempts = 0
  const examiners = new Map([
    [
      'probe',
      {
        template,
        handler: (input, registeredTools) => {
          attempts += 1
          const n = registeredTools.call('listLength', {list: input.items})
          return {
            primitives: {n},
            evidence: attempts === 1 ? ['not-in-transcript'] : [input.transcript],
          }
        },
      },
    ],
  ])
  const orchestrator = service.createDefaultOrchestrator(examiners)
  const outcome = orchestrator.run([{taskType: 'probe', transcript: 'alpha beta', items: ['alpha', 'beta']}])
  assert.equal(attempts, 2, 'a failed verification must regenerate exactly once before succeeding')
  assert.equal(outcome.results.length, 1, 'one result per routed task')
  assert.equal(outcome.results[0].taskType, 'probe')
  assert.equal(outcome.results[0].attempts, 2, 'the successful result must report two attempts')
  assert.equal(outcome.results[0].verdict.ok, true, 'the regenerated output must verify')
  assert.equal(outcome.results[0].output.primitives.n, 2, 'quantification must come from the registered tool')
  assert.equal(outcome.results[0].prompt, prompt, 'the examiner must use the rendered four-part template')
  assert.equal(outcome.report.taskCount, 1)
  assert.equal(outcome.report.verifiedCount, 1)
  assert.equal(outcome.report.unverifiedCount, 0)

  // The cap is three retries (four examiner generations), after which the last
  // output is accepted even though verification still fails.
  let cappedAttempts = 0
  const cappedOrchestrator = service.createDefaultOrchestrator(
    new Map([
      [
        'always-fails',
        {
          template,
          handler: () => {
            cappedAttempts += 1
            return {primitives: {n: 1}, evidence: ['ghost']}
          },
        },
      ],
    ]),
  )
  const capped = cappedOrchestrator.run([{taskType: 'always-fails', transcript: 'alpha', items: []}])
  assert.equal(cappedAttempts, MAX_RETRIES + 1, 'the loop must stop after the declared retries')
  assert.equal(capped.results[0].attempts, MAX_RETRIES + 1)
  assert.equal(capped.results[0].verdict.ok, false)
  assert.equal(capped.results[0].acceptedWithoutVerification, true, 'after the cap the output must be accepted')
  assert.match(capped.results[0].lastFeedback, /evidence not found/, 'the last verifier feedback must be retained')
  assert.equal(capped.report.unverifiedCount, 1)

  // An unknown task type is a hard routing error, not a silent fallback.
  assert.throws(() => orchestrator.route('unregistered-task'), /no examiner registered/, 'unknown task types must fail routing')

  // The default verifier is evidence-bound to the original input transcript.
  assert.equal(service.defaultVerifier({transcript: 'alpha'}, {primitives: {n: 1}, evidence: ['alpha']}).ok, true)
  assert.equal(service.defaultVerifier({transcript: 'alpha'}, {primitives: {n: 1}, evidence: ['beta']}).ok, false)
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assertBinding(assert, entryId, role)

  let service, definitions, tool

  // Phase 1: real native Agent turn. The plugin must make the orchestration
  // surface model-visible; discovering only a service and no tool fails here.
  await runTask({
    prompt: PROMPT_MARKER + ': identify the installed ACP orchestration tool. Do not call it yet.',
    responses: ['ACP orchestration surface identified.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'the host must provide a real Agent handle')
      service = serviceOf(ctx, assert)
      assert.equal(typeof ctx.tools.definitions, 'function', 'the real DSH tool registry must expose definitions(agent)')
      definitions = ctx.tools.definitions(agent)
      tool = pickOrchestrationTool(assert, definitions)
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 1, 'the discovery turn must make a real model request')
      assert.ok(
        events.some(event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'),
        'the discovery turn must complete normally',
      )
      const promptText = requests[0].messages
        .filter(message => message.role === 'user')
        .map(message => textOf(message.content))
        .join('\n')
      assert.ok(promptText.includes(PROMPT_MARKER), 'the model request must carry the submitted prompt')
      assert.ok(service, 'the orchestration service must be published during the turn')
    },
  })

  // Phase 2: one real tool call inside a native Agent turn. Both tasks are
  // routed; the good one verifies on the first attempt, the bad one must be
  // regenerated up to the cap and then accepted without verification.
  const args = {tasks: [GOOD_TASK, BAD_TASK]}
  await runTask({
    prompt:
      PROMPT_MARKER +
      ': call ' +
      tool.name +
      ' once with the supplied synthetic tasks, then report the aggregate verification count.',
    responses: [{tool: tool.name, arguments: args}, FINAL_TEXT],
    before(agent) {
      const visible = ctx.tools.definitions(agent).find(definition => definition.name === tool.name)
      assert.ok(visible, tool.name + ' must remain model-visible when the execution turn starts')
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 2, 'the execution turn must make exactly two model requests (tool call, final text)')
      const first = requests[0]
      assert.ok(
        first.tools.some(candidate => candidate.name === tool.name),
        tool.name + ' must be in the model-visible tool list',
      )
      const promptText = first.messages
        .filter(message => message.role === 'user')
        .map(message => textOf(message.content))
        .join('\n')
      assert.ok(promptText.includes(PROMPT_MARKER), 'the execution request must carry the submitted prompt')

      const calls = events.filter(event => event.type === 'tool/call')
      assert.equal(calls.length, 1, 'the Agent turn must dispatch exactly one orchestration tool call')
      const call = calls[0]
      assert.equal(call.data.name, tool.name, 'the dispatched tool must be ' + tool.name)
      assert.deepEqual(JSON.parse(call.data.arguments), args, 'the Agent turn must send the declared synthetic tasks')

      const settled = events.find(
        event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId,
      )
      assert.ok(settled, 'the orchestration call must produce a real Session tool/result event')
      assert.notEqual(
        settled.data.message.isError,
        true,
        'the orchestration tool must succeed inside the Agent turn: ' + textOf(settled.data.message.content).slice(0, 600),
      )
      const value = readToolValue(settled.data.message)
      const report = value && value.report ? value.report : value
      assert.ok(report && typeof report === 'object', 'the tool must return the structured orchestration report')
      assert.equal(report.taskCount, 2, 'the report must aggregate both routed tasks')
      assert.equal(report.verifiedCount, 1, 'exactly one task must verify')
      assert.equal(report.unverifiedCount, 1, 'exactly one task must remain unverified')

      assert.ok(Array.isArray(value.results) && value.results.length === 2, 'the tool must return one result per task')
      const good = value.results[0]
      const bad = value.results[1]
      assert.equal(good.verdict.ok, true, 'the fully evidenced task must verify')
      assert.equal(good.attempts, 1, 'the fully evidenced task must not be regenerated')
      assert.equal(good.output.primitives.n, 2, 'quantification must use the registered deterministic tool')

      assert.equal(bad.verdict.ok, false, 'the task with missing evidence must fail verification')
      assert.equal(bad.attempts, MAX_RETRIES + 1, 'the failing task must be regenerated up to the cap')
      assert.equal(bad.acceptedWithoutVerification, true, 'after the cap the failing task must be accepted')
      assert.match(bad.lastFeedback, /evidence not found/, 'the verifier feedback must reach the accepted result')

      // The tool result must travel back into the model context, not only into
      // the event log.
      const second = requests[1]
      const toolMessages = second.messages.filter(message => message.role === 'tool')
      assert.equal(toolMessages.length, 1, 'the second model request must carry exactly one tool result')
      assert.equal(toolMessages[0].toolCallId, call.data.callId, 'the tool result must answer the declared call')
      assert.deepEqual(JSON.parse(textOf(toolMessages[0].content)), value, 'the model must see the same report')

      const assistant = events.findLast(event => event.type === 'assistant/message')
      assert.ok(assistant, 'the Agent turn must record a final assistant message')
      assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')
    },
  })
}