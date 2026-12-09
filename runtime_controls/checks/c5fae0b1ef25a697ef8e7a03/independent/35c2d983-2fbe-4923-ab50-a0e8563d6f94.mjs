/**
 * Independent host-behavior acceptance check for the MEDEA evaluation-feedback
 * Entry (declared harness role: evaluationFeedback).
 *
 * runtimeCheck builds a real DSH Session through ctx.sessions.create and logs
 * native SessionEvent payloads with session.append, then reads the Entry's
 * registered service and its model-visible system-prompt section through the
 * real ctx services.
 *
 * integrationCheck drives two real Agent tasks through the probe's
 * deterministic runTask helper: one successful native bash call and one genuine
 * failing native bash call (spawn failure). It asserts the live model-visible
 * prompt and the service summary both reflect those real events.
 *
 * Frozen after `med_cli check --scope entry` binds it.
 */

const SERVICE = 'medeaEvalFeedbackService'
const SECTION = 'medeaEvalFeedbackStatus'
const REPEATED_ARGUMENTS = JSON.stringify({
  description: 'repeat the identical probe',
  command: "printf 'repeat-probe'",
})
const MISSING_WORKDIR = '/medea-eval-feedback-nonexistent-probe-workdir'

const textOfMessage = (message) => {
  const blocks = Array.isArray(message && message.content) ? message.content : []
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Collect the model-visible text of one actual request body (no recursive string harvesting). */
const textOfRequest = (request) => {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages
    .map((message) => textOfMessage(message))
    .filter((text) => text.length > 0)
    .join('\n')
}

const nativeToolResult = (callId, isError, text) => ({
  turn: 1,
  step: 1,
  message: {
    id: 'msg-' + callId,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  },
})

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers
  assert.equal(
    role,
    'evaluationFeedback',
    'Entry ' + entryId + " must be registered with role 'evaluationFeedback'; got " + JSON.stringify(role),
  )

  const service = ctx.reflect.get(SERVICE)
  assert.ok(
    service && typeof service === 'object',
    "Entry " + entryId + " must provide the declared prefixed service '" + SERVICE + "' through ctx.provide",
  )
  const methods = ['getSummary', 'getEvents', 'evaluateRubric', 'retryWithRubric', 'selectiveAccuracy', 'mcnemar', 'vote', 'debate', 'snapshot']
  const missing = methods.filter((name) => typeof service[name] !== 'function')
  assert.equal(missing.length, 0, "service '" + SERVICE + "' is missing declared methods: " + missing.join(', '))

  const cwd = process.cwd()
  const session = ctx.sessions.create(undefined, { meta: { cwd } })
  assert.ok(session && typeof session.append === 'function', 'runtimeCheck must use a real DSH Session created by ctx.sessions.create')
  assert.equal(session.header && session.header.cwd, cwd, 'the real probe Session must carry the session workspace cwd')

  const problems = []
  const soft = (condition, message) => {
    if (!condition) problems.push(message)
  }
  const append = (type, data, intent) => {
    try {
      return intent ? session.append(type, data, intent) : session.append(type, data)
    } catch (error) {
      problems.push("real Session.append('" + type + "') was rejected: " + (error && error.message ? error.message : String(error)))
      return null
    }
  }

  // Native event sequence: a failed tool call followed by an identical retry in
  // a second step, then a second turn that enters no step (empty turn).
  append('turn/start', { turn: 1 })
  append(
    'user/message',
    { id: 'msg-user-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Evaluate the current run.' }] },
    { surfaceOp: 'append' },
  )
  append('step/start', { turn: 1, step: 1 })
  append('tool/call', { turn: 1, step: 1, callId: 'call-a', name: 'bash', arguments: REPEATED_ARGUMENTS })
  append('tool/result', nativeToolResult('call-a', true, 'spawn bash ENOENT'), { surfaceOp: 'append' })
  append('step/end', { turn: 1, step: 1 })
  append('step/start', { turn: 1, step: 2 })
  append('tool/call', { turn: 1, step: 2, callId: 'call-b', name: 'bash', arguments: REPEATED_ARGUMENTS })
  append('tool/result', nativeToolResult('call-b', false, 'repeat-probe'), { surfaceOp: 'append' })
  append('step/end', { turn: 1, step: 2 })
  append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  append('turn/start', { turn: 2 })
  append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const observedEvents = service.getEvents(session)
  const observedTypes = Array.isArray(observedEvents) ? observedEvents.map((event) => event.type) : []
  const expectedTypes = [
    'turn/start',
    'user/message',
    'step/start',
    'tool/call',
    'tool/result',
    'step/end',
    'step/start',
    'tool/call',
    'tool/result',
    'step/end',
    'turn/end',
    'turn/start',
    'turn/end',
  ]
  soft(
    observedTypes.length === expectedTypes.length && expectedTypes.every((type, index) => observedTypes[index] === type),
    'service.getEvents(session) must return every native session event in commit order; expected ' +
      JSON.stringify(expectedTypes) +
      ' but observed ' +
      JSON.stringify(observedTypes),
  )

  const summary = service.getSummary(session)
  const expected = { turns: 2, steps: 2, toolCalls: 2, toolFailures: 1, repeatedToolCalls: 1, emptyTurns: 1 }
  for (const [key, value] of Object.entries(expected)) {
    soft(
      summary && summary[key] === value,
      'summary.' + key + ' must be ' + value + ' but observed ' + (summary ? String(summary[key]) : 'no summary') +
        (key === 'toolFailures' ? " (a native failure is tool/result with message.isError === true; there is no tool/error event)" : '') +
        (key === 'repeatedToolCalls' ? ' (identical calls must be keyed by tool name plus arguments, not by the whole event data with its unique callId)' : ''),
    )
  }
  soft(
    summary && Array.isArray(summary.failures) && summary.failures.length > 0,
    'summary.failures must classify the native failed tool result instead of staying empty (native failure signal: tool/result.data.message.isError === true)',
  )
  const globalSummary = service.getSummary()
  soft(
    JSON.stringify(globalSummary) === JSON.stringify(summary),
    'service.getSummary() must expose the same live evaluation state that the prompt section publishes',
  )
  const snapshot = service.snapshot()
  soft(
    snapshot && JSON.stringify(snapshot.lastSummary) === JSON.stringify(summary),
    'service.snapshot().lastSummary must match the live summary used by the prompt section',
  )

  const assembled = await ctx.systemPrompt.assemble({})
  const section = Array.isArray(assembled && assembled.sections) ? assembled.sections.find((entry) => entry.name === SECTION) : undefined
  soft(
    Boolean(section),
    "the model-visible system prompt must contain section '" + SECTION + "' (register it through ctx.systemPrompt.section)",
  )
  const sectionText = section && typeof section.text === 'string' ? section.text : ''
  for (const token of ['Evaluation feedback', 'turns=2', 'steps=2', 'toolCalls=2', 'toolFailures=1', 'repeatedToolCalls=1', 'emptyTurns=1']) {
    soft(sectionText.includes(token), "section '" + SECTION + "' text must include '" + token + "'; observed: " + JSON.stringify(sectionText))
  }
  soft(
    !/failures=none/.test(sectionText),
    "section '" + SECTION + "' must not report failures=none when a native tool result failed",
  )

  // Selective-prediction metrics over abstaining predictions.
  const selective = service.selectiveAccuracy([{ correct: true }, { correct: false }, { abstain: true }, { correct: true }])
  soft(
    selective && Math.abs(selective.accuracy - 2 / 3) < 1e-9 && selective.abstentionRate === 0.25 && selective.n === 4 && selective.nScored === 3 && selective.nAbstain === 1,
    'selectiveAccuracy must exclude abstentions from accuracy and report the abstention rate; observed ' + JSON.stringify(selective),
  )
  const allAbstain = service.selectiveAccuracy([{ abstain: true }, { abstain: true }])
  soft(
    allAbstain && allAbstain.accuracy === null && allAbstain.abstentionRate === 1 && allAbstain.nScored === 0 && allAbstain.nAbstain === 2,
    'selectiveAccuracy must return null accuracy when every prediction abstains; observed ' + JSON.stringify(allAbstain),
  )

  // McNemar test over discordant non-abstaining pairs.
  const paired = service.mcnemar(
    [{ correct: true }, { correct: false }, { abstain: true }, { correct: true }],
    [{ correct: false }, { correct: true }, { correct: true }, { correct: true }],
  )
  soft(
    paired && paired.n01 === 1 && paired.n10 === 1 && paired.statistic === 0 && paired.valid === true,
    'mcnemar must count discordant non-abstain pairs and compute (n01-n10)^2/(n01+n10); observed ' + JSON.stringify(paired),
  )
  const noDiscordant = service.mcnemar([{ correct: true }], [{ correct: true }])
  soft(
    noDiscordant && noDiscordant.n01 === 0 && noDiscordant.n10 === 0 && noDiscordant.statistic === null && noDiscordant.valid === false,
    'mcnemar must report an invalid/null statistic when there are no discordant pairs; observed ' + JSON.stringify(noDiscordant),
  )

  // Confidence-weighted vote and the 0.5 consensus threshold.
  const voted = service.vote([{ choice: 'keep', confidence: 0.9 }, { choice: 'revise', confidence: 0.4 }])
  soft(
    voted && voted.winner === 'keep' && voted.consensus === true && Math.abs(voted.totalWeight - 1.3) < 1e-9,
    'vote must weight choices by confidence and accept a majority above 0.5; observed ' + JSON.stringify(voted),
  )
  const tied = service.vote([{ choice: 'beta', confidence: 0.5 }, { choice: 'alpha', confidence: 0.5 }])
  soft(
    tied && tied.consensus === false && Math.abs(tied.scores.alpha - 0.5) < 1e-9 && Math.abs(tied.scores.beta - 0.5) < 1e-9,
    'vote must not claim consensus on a confidence tie; observed ' + JSON.stringify(tied),
  )

  // Bounded debate rounds: stop as soon as consensus is reassessed, otherwise
  // stop at the configured default of 2 rounds.
  let reassessments = 0
  const debated = service.debate(
    [{ choice: 'x', confidence: 0.6 }, { choice: 'y', confidence: 0.6 }],
    () => {
      reassessments += 1
      return [{ choice: 'x', confidence: 0.8 }, { choice: 'y', confidence: 0.2 }]
    },
  )
  soft(
    debated && debated.rounds === 1 && debated.winner === 'x' && debated.consensus === true && reassessments === 1,
    'debate must reassess once and stop when consensus is reached; observed ' + JSON.stringify(debated),
  )
  let boundedAttempts = 0
  const stillTied = service.debate(
    [{ choice: 'x', confidence: 0.6 }, { choice: 'y', confidence: 0.6 }],
    () => {
      boundedAttempts += 1
      return [{ choice: 'x', confidence: 0.6 }, { choice: 'y', confidence: 0.6 }]
    },
  )
  soft(
    stillTied && stillTied.rounds === 2 && stillTied.consensus === false && boundedAttempts === 2,
    'debate must stop after the configured bounded rounds (default 2); observed ' + JSON.stringify(stillTied),
  )

  // Rubric feedback and bounded retry from the same service.
  const rubric = service.evaluateRubric({ value: 5 }, {
    rules: [
      { id: 'positive', test: (candidate) => candidate.value > 0 },
      { id: 'small', test: (candidate) => candidate.value < 3 },
    ],
  })
  soft(
    rubric && rubric.passed === false && JSON.stringify(rubric.failures) === '["small"]',
    'evaluateRubric must report the failed rule id; observed ' + JSON.stringify(rubric),
  )
  const rubricPass = service.evaluateRubric({ value: 1 }, { rules: [{ id: 'positive', test: (candidate) => candidate.value > 0 }] })
  soft(
    rubricPass && rubricPass.passed === true && Array.isArray(rubricPass.failures) && rubricPass.failures.length === 0,
    'evaluateRubric must pass a candidate that satisfies every rule; observed ' + JSON.stringify(rubricPass),
  )
  let attempts = 0
  const retried = service.retryWithRubric((attempt) => {
    attempts = attempt
    return { passed: attempt >= 2 }
  })
  soft(
    retried && retried.passed === true && retried.attempts === 2 && attempts === 2,
    'retryWithRubric must stop at the first passing attempt; observed ' + JSON.stringify(retried),
  )
  let exhausted = 0
  const bounded = service.retryWithRubric(() => {
    exhausted += 1
    return { passed: false }
  })
  soft(
    bounded && bounded.passed === false && bounded.attempts === 3 && exhausted === 3,
    'retryWithRubric must stop at the configured maxAttempts (default 3); observed ' + JSON.stringify(bounded),
  )

  assert.equal(problems.length, 0, 'MEDEA evaluation-feedback behavior check failed:\n- ' + problems.join('\n- '))
}

export async function integrationCheck(ctx, assert, helpers = {}) {
  const { entryId, role, runTask } = helpers
  assert.equal(role, 'evaluationFeedback', 'Entry ' + entryId + " must be registered with role 'evaluationFeedback'; got " + JSON.stringify(role))
  assert.equal(typeof runTask, 'function', 'integrationCheck must be driven by the probe deterministic runTask helper')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.getSummary === 'function', "Entry " + entryId + " must provide the prefixed service '" + SERVICE + "'")

  const bash = ctx.tools.get('bash')
  assert.ok(bash && bash.parameters, 'the fresh probe Profile must expose the native bash tool to the evaluated Agent')
  const properties = Object.keys(bash.parameters.properties || {})
  const required = Array.isArray(bash.parameters.required) ? bash.parameters.required : []
  for (const key of ['description', 'command']) {
    assert.ok(required.includes(key), "bash tool contract changed: '" + key + "' must be a required argument; deterministic arguments must follow ctx.tools.definitions(agent)")
  }
  assert.ok(properties.includes('workdir'), "bash tool contract changed: 'workdir' must be an accepted argument for the failure probe")

  let definition = null
  let live = null
  const firstCommand = { command: "printf 'evaluation-probe'", description: 'probe live evaluation feedback' }
  const first = await runTask({
    prompt: 'Run one bash probe and report the result.',
    responses: [{ tool: 'bash', arguments: firstCommand }, 'probe finished'],
    before: (agent) => {
      const found = ctx.tools.definitions(agent).find((entry) => entry.name === 'bash')
      definition = found
        ? { required: Array.isArray(found.parameters.required) ? [...found.parameters.required] : [], properties: Object.keys(found.parameters.properties || {}) }
        : null
    },
    after: (agent) => {
      live = {
        sessionId: agent.session && agent.session.id,
        events: service.getEvents(agent.session).map((event) => event.type),
        summary: service.getSummary(agent.session),
      }
    },
  })

  assert.ok(definition, "ctx.tools.definitions(agent) must show the native bash tool for the evaluated Agent")
  for (const key of ['description', 'command']) {
    assert.ok(definition.required.includes(key), "bash tool contract changed: '" + key + "' is not required for this Agent")
  }
  for (const key of Object.keys(firstCommand)) {
    assert.ok(definition.properties.includes(key), "deterministic bash argument '" + key + "' is not part of the real tool contract")
  }

  assert.equal(first.requests.length, 2, 'the integration task must take exactly one tool step and one final text step; observed ' + first.requests.length + ' model requests')
  assert.ok(first.requests[0].tools.some((tool) => tool.name === 'bash'), 'the first model request must advertise the native bash tool')

  const calls = first.events.filter((event) => event.type === 'tool/call')
  assert.equal(calls.length, 1, 'the real Agent loop must record exactly one tool/call; observed ' + calls.length)
  const call = calls[0]
  assert.equal(call.data.name, 'bash', 'the recorded tool call must be bash')
  assert.match(String(call.data.arguments || ''), /evaluation-probe/, 'the recorded tool arguments must be the deterministic bash command')
  const settled = first.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId)
  assert.ok(settled, 'the bash call must settle with a matching native tool/result')
  assert.ok(settled.data.message.isError !== true, 'the successful bash call must not be recorded as a failed tool result')
  assert.match(textOfMessage(settled.data.message), /evaluation-probe/, 'the bash tool result must carry the real stdout of the executed command')

  const assistant = first.events.filter((event) => event.type === 'assistant/message')
  assert.ok(assistant.length >= 2, 'the real Agent loop must record both model assistant messages')
  assert.equal(textOfMessage(assistant[assistant.length - 1].data.message), 'probe finished', 'the agent must finish with the declared final text')

  assert.ok(live && live.sessionId, 'the service must be read against the real Agent session')
  assert.equal(live.events.length, first.events.length, 'the service must observe every native session event of the integration task (' + first.events.length + ' events)')
  const expected = { turns: 1, steps: 2, toolCalls: 1, toolFailures: 0, repeatedToolCalls: 0, emptyTurns: 0 }
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(live.summary && live.summary[key], value, 'service summary.' + key + ' must be ' + value + ' for the successful integration task; observed ' + JSON.stringify(live.summary && live.summary[key]))
  }

  const firstPrompt = textOfRequest(first.requests[first.requests.length - 1])
  assert.match(firstPrompt, /Evaluation feedback/, 'the model-visible system prompt of the second request must carry the Entry evaluation-feedback section')
  assert.match(firstPrompt, /turns=1/, 'the evaluation-feedback section must reflect the live turn count')
  assert.match(firstPrompt, /toolCalls=1/, 'the evaluation-feedback section must reflect the real tool call that just happened')
  assert.match(firstPrompt, /toolFailures=0/, 'the evaluation-feedback section must not invent tool failures for a successful call')

  // A genuine failing native tool result: bash cannot spawn in a workspace that
  // does not exist, which the tool surfaces as a failed tool result.
  let failureLive = null
  const failureRun = await runTask({
    prompt: 'Re-run the probe in the missing workspace and report the failure.',
    responses: [
      { tool: 'bash', arguments: { command: "printf 'unreachable'", description: 'probe a genuine failing tool result', workdir: MISSING_WORKDIR } },
      'failure reported',
    ],
    after: (agent) => {
      failureLive = {
        events: service.getEvents(agent.session).map((event) => event.type),
        summary: service.getSummary(agent.session),
      }
    },
  })
  const failureEvents = failureRun.events.filter((event) => event.type === 'tool/result')
  assert.equal(failureEvents.length, 1, 'the failing probe must record exactly one native tool/result')
  assert.equal(failureEvents[0].data.message.isError, true, 'the missing workspace must produce a genuine failed tool result (isError === true), not a silent success')
  assert.ok(textOfMessage(failureEvents[0].data.message).length > 0, 'the failed tool result must carry a model-visible failure body')
  assert.ok(failureLive && failureLive.events.length === failureRun.events.length, 'the service must observe every native session event of the failing integration task')
  assert.equal(failureLive.summary.toolFailures, 1, 'the service must count the real native failed tool result; observed ' + JSON.stringify(failureLive.summary))
  assert.equal(failureLive.summary.turns, 1, 'the failing task must still be one real completed turn')
  const failurePrompt = textOfRequest(failureRun.requests[failureRun.requests.length - 1])
  assert.match(failurePrompt, /toolFailures=1/, 'the model-visible evaluation-feedback section must report the real native tool failure')
  assert.match(failurePrompt, /failures=(?!none)/, 'the model-visible evaluation-feedback section must list a failure marker instead of failures=none')
}