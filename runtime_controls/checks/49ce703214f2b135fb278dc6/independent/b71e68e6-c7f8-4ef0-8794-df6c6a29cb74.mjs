// LOCKED: false
/**
 * Independent acceptance for the DART post-session evaluation-feedback entry.
 *
 * Mechanism under test (extension, not a ReAct replacement): the plugin observes
 * the host's real `session/event` stream, accumulates per-session turn/step/tool
 * counters, exposes a readable report plus deterministic evaluation statistics
 * through `ctx.provide('dartEvalFeedback', ...)`, and the host can read the
 * report after the real turn ends. The native Agent loop is kept.
 *
 * Pure statistical helpers are independently exercised here through the service
 * object only where they are part of the declared mechanism; installed self-tests
 * remain responsible for exhaustive unit coverage.
 */
const SERVICE = 'dartEvalFeedback'

function near(assert, actual, expected, epsilon, message) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: got ${actual}, expected ${expected}`)
}

function requestText(request) {
  const blocks = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') { blocks.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') blocks.push(block.text)
    }
  }
  return blocks.join('\n')
}

/* ------------------------------------------------------------------ */
/* Layer 1: real Profile, real Session, real session/event dispatch.   */
/* ------------------------------------------------------------------ */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `service "${SERVICE}" must be registered via ctx.provide`)
  for (const method of [
    'report', 'listSessions', 'susScore', 'susAdjective', 'susSummary', 'rmAnova',
    'holmAdjust', 'pairedComparisons', 'cohensDz', 'classifyFeedback', 'summarizeFeedback',
  ]) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`)
  }

  // A real Session in the loaded Profile. Seed events are not published, so the
  // plugin must observe exactly the events appended below.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.append === 'function' && typeof session.id === 'string')
  assert.equal(typeof session.header?.cwd, 'string', 'real Session must carry a real cwd header')

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  // Two identical consecutive bash calls: exactly one repeated call.
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'probe-call-1', name: 'bash', arguments: '{"command":"true"}',
  })
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'probe-call-2', name: 'bash', arguments: '{"command":"true"}',
  })
  // A different tool immediately after: must NOT be counted as a repeat.
  session.append('tool/call', {
    turn: 1, step: 1, callId: 'probe-call-3', name: 'read', arguments: '{"file_path":"probe.txt"}',
  })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Native dispatch is synchronous during append; this short wait only covers a
  // host that defers observer invocation, it is not a substitute for the events.
  await new Promise(resolve => setTimeout(resolve, 50))

  const report = service.report(session.id)
  assert.ok(report, 'a report must exist for a real Session after its events were appended')
  assert.equal(report.sessionId, session.id)
  assert.equal(report.events, 7, 'all seven appended real events must be observed')
  assert.equal(report.turns, 1)
  assert.equal(report.steps, 1)
  assert.equal(report.toolCalls, 3)
  assert.equal(report.repeatedCalls, 1, 'only the identical consecutive bash call is repeated; the distinct read call is not')
  assert.equal(report.truncated, false)
  assert.ok(Number.isFinite(report.elapsedMs) && report.elapsedMs >= 0, 'elapsed time must be a finite non-negative duration')
  assert.ok(service.listSessions().includes(session.id), 'the observed Session must be listed')
  assert.equal(service.report(`missing-session-${entryId}`), null, 'unknown Sessions must have no report')

  // Failure/boundary paths of the readable report surface.
  assert.throws(() => service.susScore([1, 2]), TypeError)
  assert.throws(() => service.cohensDz([1], [1, 2]), TypeError)
  assert.throws(() => service.classifyFeedback(42), TypeError)

  /* SUS + Bangor adjective grading (independent arithmetic). */
  assert.equal(service.susScore([4, 2, 5, 1, 3, 2, 4, 2, 5, 1]), 82.5)
  assert.equal(service.susAdjective(86), 'excellent')
  assert.equal(service.susAdjective(82.5), 'good')
  assert.equal(service.susAdjective(52), 'ok')
  assert.equal(service.susAdjective(51.9), 'poor')
  const summary = service.susSummary([85, 87.5, 90])
  assert.equal(summary.n, 3)
  near(assert, summary.mean, 87.5, 1e-12, 'SUS mean')
  assert.equal(summary.adjective, 'excellent')
  assert.ok(summary.ci95[0] < summary.mean && summary.mean < summary.ci95[1], '95% CI must bracket the mean')

  /* One-way repeated-measures ANOVA: non-spherical data must trigger GG correction. */
  const matrix = [
    [1, 1, 1],
    [2, 3, 5],
    [3, 4, 9],
    [4, 6, 10],
  ]
  const anova = service.rmAnova(matrix)
  assert.equal(anova.dfBetween, 2)
  assert.equal(anova.dfError, 6)
  assert.ok(Number.isFinite(anova.F) && anova.F > 0, 'ANOVA must yield a finite positive F')
  assert.equal(anova.sphericityOk, false, 'unequal adjacent-difference variances violate sphericity')
  assert.ok(anova.ggEpsilon > 0 && anova.ggEpsilon < 1, 'violation must yield a Greenhouse-Geisser epsilon below 1')
  assert.ok(anova.correctedDfBetween < anova.dfBetween, 'GG-corrected degrees of freedom must be reduced')
  assert.ok(Math.abs(anova.correctedDfError - anova.dfError * anova.ggEpsilon) < 1e-9)

  /* Holm step-down adjustment (independent values) and pairing. */
  const adjusted = service.holmAdjust([0.01, 0.03, 0.02])
  near(assert, adjusted[0], 0.03, 1e-12, 'Holm index 0')
  near(assert, adjusted[1], 0.04, 1e-12, 'Holm index 1')
  near(assert, adjusted[2], 0.04, 1e-12, 'Holm index 2')
  near(assert, service.cohensDz([5, 7, 9], [1, 1, 1]), 3, 1e-12, "Cohen's dz")
  const pairs = service.pairedComparisons(matrix)
  assert.equal(pairs.length, 3, 'three timepoints yield exactly three pairwise comparisons')
  for (const pair of pairs) {
    assert.ok(pair.pHolm >= pair.p - 1e-12, 'Holm-adjusted p must not fall below the raw p')
    assert.ok(pair.pHolm >= 0 && pair.pHolm <= 1)
  }

  /* Free-text categorisation and theme frequency. */
  const hits = service.classifyFeedback(
    'The dashboard was intuitive, but the robot was not synchronized with the website; please add a dark mode.',
  )
  assert.equal(hits.usability, 1)
  assert.equal(hits.coordination, 1)
  assert.equal(hits.improvement, 1)
  assert.equal(hits.technical, 0)
  const freq = service.summarizeFeedback([
    'The dashboard was intuitive, but the robot was not synchronized with the website; please add a dark mode.',
    'The upload failed with an error and the app crashed',
    '',
  ])
  assert.equal(freq.total, 3)
  assert.equal(freq.classified, 2)
  assert.ok(freq.totals.usability >= 1)
  assert.ok(freq.totals.coordination >= 1)
  assert.ok(freq.totals.technical >= 2)
  assert.ok(freq.totals.improvement >= 1)
}

/* ------------------------------------------------------------------ */
/* Layer 2: fresh Profile, real Agent turn with deterministic model.   */
/* ------------------------------------------------------------------ */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, `service "${SERVICE}" must be registered in the fresh integration Profile`)
  assert.equal(typeof service.report, 'function')

  const missingFile = '.__dart_eval_feedback_missing_probe__.txt'
  const probe = {
    description: 'Emit a deterministic probe token',
    command: "printf 'dart-eval-probe-ok\\n'",
  }

  let sessionId = null
  let snapshot = null
  let observedEvents = []

  const result = await runTask({
    prompt: 'Run the fixed probe tool sequence, then report completion.',
    // One read failure, then two identical bash successes (one repeated call).
    responses: [
      { tool: 'read', arguments: { file_path: missingFile } },
      { tool: 'bash', arguments: { description: probe.description, command: probe.command } },
      { tool: 'bash', arguments: { description: probe.description, command: probe.command } },
      'Probe turn complete.',
    ],
    before(agent) {
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real Agent must expose tool definitions')
      const bash = definitions.find(d => d?.name === 'bash')
      const read = definitions.find(d => d?.name === 'read')
      assert.ok(bash, 'native bash tool must be visible to the deterministic model')
      assert.ok(read, 'native read tool must be visible to the deterministic model')
      assert.ok(bash.parameters?.properties?.command, 'bash parameters must declare command in properties')
      assert.ok(
        Array.isArray(bash.parameters?.required)
          && bash.parameters.required.includes('description')
          && bash.parameters.required.includes('command'),
        'bash must require description and command at the top level',
      )
      assert.ok(read.parameters?.properties?.file_path, 'read parameters must declare file_path in properties')
      assert.equal(typeof agent?.session?.id, 'string', 'before() must receive a real Agent with a real session')
      sessionId = agent.session.id
    },
    after(agent, { events }) {
      observedEvents = events
      assert.equal(agent?.session?.id, sessionId, 'after() must see the same real Agent session')
      snapshot = service.report(agent.session.id)
      assert.ok(snapshot, 'the report must be readable when the real turn has ended')
    },
  })

  assert.equal(typeof sessionId, 'string')
  assert.ok(Array.isArray(result.requests) && result.requests.length > 0, 'the real turn must produce model requests')

  // The deterministic prompt is actually visible as request text blocks.
  const promptVisible = result.requests.some(request =>
    requestText(request).includes('Run the fixed probe tool sequence, then report completion.'),
  )
  assert.ok(promptVisible, 'the user prompt must appear in real model request content')

  // Derive expectations from the real event log, not from the plugin's report.
  const callEvents = observedEvents.filter(event => event?.type === 'tool/call')
  const expectedTurns = observedEvents.filter(event => event?.type === 'turn/start').length
  const expectedSteps = observedEvents.filter(event => event?.type === 'step/start').length
  const failedResults = observedEvents.filter(event =>
    event?.type === 'tool/result' && event?.data?.message?.isError === true,
  )
  assert.equal(callEvents.length, 3, 'the real Agent turn must record exactly three tool calls')
  assert.equal(callEvents[0]?.data?.name, 'read')
  assert.equal(callEvents[1]?.data?.name, 'bash')
  assert.equal(callEvents[2]?.data?.name, 'bash')
  assert.equal(callEvents[1]?.data?.arguments, callEvents[2]?.data?.arguments, 'the two bash calls must be identical')
  assert.equal(failedResults.length, 1, 'reading the absent probe file must produce one real error tool result')

  let expectedRepeats = 0
  for (let index = 1; index < callEvents.length; index += 1) {
    const previous = callEvents[index - 1]?.data
    const current = callEvents[index]?.data
    if (previous?.name === current?.name && previous?.arguments === current?.arguments) expectedRepeats += 1
  }
  assert.equal(expectedRepeats, 1, 'event log must contain exactly one identical consecutive tool call')

  // Re-read after the turn so end-of-session readability is checked, not a snapshot.
  await new Promise(resolve => setTimeout(resolve, 100))
  const report = service.report(sessionId)
  assert.ok(report, 'report must remain readable at the end of the real session')
  assert.equal(report.sessionId, sessionId)
  assert.equal(report.toolCalls, callEvents.length, 'tool-call count must match the real event log')
  assert.equal(report.toolFailures, failedResults.length, 'tool-failure count must match real error tool results')
  assert.equal(report.repeatedCalls, expectedRepeats, 'repeated-call count must match identical consecutive calls')
  assert.equal(report.turns, expectedTurns, 'turn count must match the real turn/start events')
  assert.equal(report.steps, expectedSteps, 'step count must match the real step/start events')
  assert.equal(report.events, observedEvents.length, 'observed event count must match the real session log')
  assert.equal(report.truncated, false)
  assert.ok(Number.isFinite(report.elapsedMs) && report.elapsedMs >= 0, 'session elapsed time must be a real duration')
  assert.equal(service.report(`missing-session-${entryId}`), null)

  // The statistics surface is callable from the same fresh host at runtime.
  assert.equal(service.susScore([4, 2, 5, 1, 3, 2, 4, 2, 5, 1]), 82.5)
  const hits = service.classifyFeedback('The website was intuitive but the robot was not synchronized and upload failed')
  assert.ok(hits.usability >= 1)
  assert.ok(hits.coordination >= 1)
  assert.ok(hits.technical >= 1)
}