// Independent acceptance for the Executor retry-feedback mechanism.
// The check uses only real DSH host services and real session/tool execution.
import {randomUUID} from 'node:crypto'
import {readFile, unlink} from 'node:fs/promises'
import {join} from 'node:path'

const SERVICE = 'scitoolRetryFeedback'

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function numberAt(value, names) {
  const record = object(value)
  if (!record) return undefined
  for (const name of names) {
    const candidate = record[name]
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  return undefined
}

function countersOf(summary) {
  const record = object(summary)
  if (!record) return undefined
  return object(record.totals) ?? object(record.counters) ?? object(record.stats)
}

function pendingOf(summary) {
  const record = object(summary)
  if (!record) return undefined
  if (Array.isArray(record.pending)) return record.pending
  if (Array.isArray(record.unresolved)) return record.unresolved
  return undefined
}

function retryFlag(entry) {
  const record = object(entry)
  if (!record) return undefined
  if (typeof record.retryAvailable === 'boolean') return record.retryAvailable
  if (typeof record.retry === 'boolean') return record.retry
  return retryFlag(record.last)
}

function resultText(event) {
  const data = object(event?.data) ?? {}
  const message = object(data.message) ?? data
  const parts = []
  const content = message.content
  if (typeof content === 'string') parts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string') parts.push(block)
      else if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  if (typeof data.error === 'string') parts.push(data.error)
  else if (data.error) parts.push(JSON.stringify(data.error))
  return parts.join('\n')
}

function requestText(request) {
  const parts = []
  const messages = Array.isArray(request?.messages) ? request.messages : []
  for (const message of messages) {
    const content = message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

async function appendToolOutcome(session, {turn, step, callId, arguments: args, errorText}) {
  session.append('tool/call', {
    turn,
    step,
    callId,
    name: 'bash',
    arguments: JSON.stringify(args),
  })
  session.append('tool/result', {
    turn,
    step,
    message: {
      id: randomUUID(),
      role: 'tool',
      source: {kind: 'tool', callId},
      toolCallId: callId,
      content: [{type: 'text', text: errorText}],
      isError: true,
    },
    error: {
      name: 'ToolArgsError',
      code: 'INVALID_ARGUMENT',
      reason: errorText,
    },
  }, {surfaceOp: 'append'})
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(typeof entryId, 'string', 'runtimeCheck requires the actual Entry id')
  assert.ok(entryId.length > 0, 'runtimeCheck requires a nonempty Entry id')
  assert.equal(role, 'evaluationFeedback', 'this Entry must run in the evaluationFeedback role')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `installed Entry did not provide ctx.reflect.get('${SERVICE}')`)
  assert.equal(typeof service.summary, 'function', 'retry-feedback service must expose summary()')

  const session = await ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
  assert.ok(session && typeof session.append === 'function', 'runtimeCheck needs a real DSH session')
  session.append('user/message', {
    id: randomUUID(),
    role: 'user',
    content: [{type: 'text', text: 'Probe the retry-feedback mechanism with real failed tool calls.'}],
    source: {kind: 'user'},
  }, {surfaceOp: 'append'})

  const callIds = [randomUUID(), randomUUID(), randomUUID()]
  const failures = [
    {
      args: {command: 'printf retry-ok', description: 'retry probe', timeoutMs: '250'},
      text: 'invalid argument: timeoutMs must be a number',
    },
    {
      args: {command: 'printf retry-ok', description: 'retry probe'},
      text: 'permission denied: protected resource cannot be read',
    },
    {
      args: {command: 'printf retry-ok', description: 'retry probe'},
      text: 'upstream service unavailable (503), please try again',
    },
  ]
  for (let index = 0; index < failures.length; index++) {
    await appendToolOutcome(session, {
      turn: 1,
      step: index + 1,
      callId: callIds[index],
      arguments: failures[index].args,
      errorText: failures[index].text,
    })
  }

  const summary = service.summary()
  const counters = countersOf(summary)
  assert.ok(counters, 'summary() must expose retry counters: ' + JSON.stringify(summary).slice(0, 1200))

  const observed = numberAt(counters, ['observed', 'toolEvents', 'events'])
  assert.ok((observed ?? 0) >= 3, 'real DSH tool events were not observed: ' + JSON.stringify(summary).slice(0, 1200))

  const failed = numberAt(counters, ['failures', 'failed'])
  assert.ok((failed ?? 0) >= 3, 'real DSH tool failures were not classified: ' + JSON.stringify(summary).slice(0, 1200))

  const retryable = numberAt(counters, ['retryable', 'retriesPlanned', 'retryPlanned'])
  assert.ok((retryable ?? 0) >= 2, 'argument-format and transient failures must be retryable: ' + JSON.stringify(summary).slice(0, 1200))

  const blocked = numberAt(counters, ['nonRetryable', 'non_retryable'])
    ?? numberAt(object(summary.classification), ['non-retryable', 'nonRetryable'])
  assert.ok((blocked ?? 0) >= 1, 'non-retryable failure was not classified as such: ' + JSON.stringify(summary).slice(0, 1200))

  const budget = numberAt(summary, ['maxAttempts', 'attempts'])
    ?? numberAt(object(summary.budget), ['maxAttempts', 'attempts'])
  assert.ok(Number.isInteger(budget) && budget >= 1, 'retry budget must be a positive integer: ' + JSON.stringify(summary).slice(0, 1200))

  const pending = pendingOf(summary)
  assert.ok(Array.isArray(pending), 'summary() must expose unresolved tool calls: ' + JSON.stringify(summary).slice(0, 1200))
  assert.ok(pending.length >= 2, 'both retryable failed calls must remain visible until resolved: ' + JSON.stringify(pending).slice(0, 1200))
  assert.ok(pending.some((entry) => retryFlag(entry) === true), 'retryable pending call is missing retryAvailable=true')

  const assembly = await ctx.systemPrompt.assemble({})
  assert.ok(assembly && Array.isArray(assembly.sections), 'systemPrompt.assemble() returned no sections')
  const section = assembly.sections.find((candidate) => /scitool[_-]?retry[_-]?feedback/i.test(String(candidate?.name ?? '')))
  assert.ok(section, 'retry-feedback prompt section is not registered: ' + assembly.sections.map((entry) => entry.name).join(', '))
  const prompt = String(section.text ?? '')
  assert.match(prompt, /budget|max(?:imum)?\s*attempts?/i, 'prompt section must expose the retry budget')
  assert.match(prompt, /\b(?:used|consumed|spent)\b|attempts?\s+(?:used|made)/i, 'prompt section must expose used retry capacity')
  assert.match(prompt, /(?:fail(?:ed|ures?)[^\n\d]{0,20}\b3\b|\b3\b[^\n]{0,20}fail(?:ed|ures?))/i, 'prompt section must expose the actual failure count')
  assert.match(prompt, /argument[\s-]*format/i, 'prompt section must expose argument-format classification')
  assert.match(prompt, /non[\s-]*retryable/i, 'prompt section must expose the non-retryable classification')
  assert.match(prompt, /transient/i, 'prompt section must expose the transient classification')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(typeof entryId, 'string', 'integrationCheck requires the actual Entry id')
  assert.ok(entryId.length > 0, 'integrationCheck requires a nonempty Entry id')
  assert.equal(role, 'evaluationFeedback', 'this Entry must run in the evaluationFeedback role')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask helper')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `installed Entry did not provide ctx.reflect.get('${SERVICE}')`)
  assert.equal(typeof service.summary, 'function', 'retry-feedback service must expose summary()')

  const marker = join(process.cwd(), '.dsh-retry-probe-' + randomUUID())
  const command = `printf 'retry-attempt\\n' >> ${JSON.stringify(marker)}`
  let markerBody = ''

  const before = async (agent) => {
    assert.ok(agent && typeof agent.id === 'string', 'runTask did not provide a real Agent handle')
    const definitions = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) did not return tool definitions')
    const bash = definitions.find((definition) => definition?.name === 'bash')
    assert.ok(bash, 'real bash tool is not visible to the integration Agent')
    const parameters = object(bash.parameters)
    assert.ok(parameters, 'bash tool has no model-facing parameter schema')
    const properties = object(parameters.properties)
    assert.ok(properties, 'bash tool schema has no properties')
    assert.ok(Object.hasOwn(properties, 'description'), 'bash schema must define description using the real host name')
    assert.ok(Object.hasOwn(properties, 'command'), 'bash schema must define command using the real host name')
    const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
    for (const [name, spec] of Object.entries(properties)) {
      if (object(spec)?.required === true) required.add(name)
    }
    assert.ok(required.has('description'), 'bash description is not a required model-facing argument')
    assert.ok(required.has('command'), 'bash command is not a required model-facing argument')

    await unlink(marker).catch(() => {})
  }

  const after = async (agent, result) => {
    assert.ok(agent && typeof agent.id === 'string', 'integration after() lost the real Agent handle')
    const requests = Array.isArray(result?.requests) ? result.requests : []
    const events = Array.isArray(result?.events) ? result.events : []
    assert.ok(requests.length >= 2, 'the retry must feed its outcome into a subsequent real model request')
    assert.ok(events.some((event) => event?.type === 'tool/call'), 'integration session has no real tool call')

    const summary = service.summary()
    const counters = countersOf(summary)
    assert.ok(counters, 'summary() must expose retry counters: ' + JSON.stringify(summary).slice(0, 1200))
    assert.ok((numberAt(counters, ['failures', 'failed']) ?? 0) >= 1, 'the service did not observe the seeded real tool failure: ' + JSON.stringify(summary).slice(0, 1200))
    const planned = numberAt(counters, ['retriesPlanned', 'retryPlanned', 'retriesUsed', 'retryable'])
    assert.ok((planned ?? 0) >= 1, 'the service did not plan a retry for the seeded failure: ' + JSON.stringify(summary).slice(0, 1200))

    const pending = pendingOf(summary)
    if (Array.isArray(pending)) {
      assert.equal(pending.length, 0, 'successful retry left the failed call unresolved: ' + JSON.stringify(pending).slice(0, 1200))
    }

    try {
      markerBody = await readFile(marker, 'utf8')
    } catch (error) {
      assert.fail('the adapted retry did not execute a real corrected bash call: ' + String(error))
    }
    const lines = markerBody.trim() === '' ? [] : markerBody.trim().split(/\r?\n/)
    assert.ok(lines.length >= 1, 'the corrected bash call produced no execution evidence')
    assert.ok(lines.length <= 2, 'retry exceeded its bounded budget: ' + lines.length + ' executions')

    const lastText = requestText(requests.at(-1))
    assert.match(lastText, /retry budget/i, 'model-visible context must contain the retry budget section')
    assert.match(lastText, /(?:retry|attempt)[^\n]{0,60}\bused\b|\bused\b[^\n]{0,60}(?:retry|attempt)/i, 'model-visible context must contain the used retry count')
    assert.match(lastText, /retry-attempt/i, 'the corrected retry result was not shown to the model')

    const calls = events.filter((event) => event?.type === 'tool/call' && event?.data?.name === 'bash')
    assert.ok(calls.length >= 1, 'no real bash tool/call event was recorded')
    const firstArguments = JSON.parse(String(calls[0].data.arguments))
    assert.equal(firstArguments.timeoutMs, '250', 'the seeded malformed bash call did not carry the string timeoutMs')
    assert.ok(String(firstArguments.command).includes('retry-attempt'), 'the seeded bash call did not use the probe command')

    const failedResult = events.find((event) => event?.type === 'tool/result' && (event?.data?.message?.isError === true || event?.data?.error))
    if (failedResult) {
      assert.match(resultText(failedResult), /timeoutMs|invalid|argument/i, 'the recorded failure does not describe the seeded argument-format error')
    }

    await unlink(marker).catch(() => {})
  }

  await runTask({
    prompt: 'Use the bash tool to run the retry probe once, then report whether the corrected attempt completed.',
    responses: [
      {tool: 'bash', arguments: {command, description: 'retry probe', timeoutMs: '250'}},
      'The corrected retry completed.',
    ],
    before,
    after,
  })
}