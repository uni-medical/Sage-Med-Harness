// Independent acceptance check for the conformal multi-agent orchestrator Entry.
//
// runtimeCheck(ctx, assert, {entryId, role})
//   Drives the installed Profile's real service through a live DSH context. The
//   expectations are frozen from the paper mechanism (split-conformal triage,
//   dynamic agent selection, bounded loop, evidence-weighted synthesis), not
//   from the implementation's own tests.
//
// integrationCheck(ctx, assert, {entryId, role, runTask})
//   Drives one real native Agent turn with the host deterministic adapter and
//   requires that the triage gate actually decides whether DSH creates child
//   Agents and makes further model requests. A fast-path decision must cost
//   exactly two model requests (the tool call and the final answer); an escalated
//   decision must cost the two outer requests plus the real child-Agent requests,
//   and the tool's self-reported modelCalls must equal that difference.
//
// The module imports nothing: the DSH probe injects the real context, a counting
// assert, and runTask. All fixtures and markers are synthetic.

const SERVICE_KEY = 'confagentsOrchestrator'
const TOOL = 'confagents_orchestrate'
const PROMPT_MARKER = 'SYNTHETIC-CONFAGENTS-2026-11-23'

const FAST_INPUT = {
  question: 'SYNTHETIC: a stable single-domain vignette used only to exercise the fast path.',
  options: ['A', 'B', 'C', 'D'],
  probs: { A: 0.97, B: 0.01, C: 0.01, D: 0.01 },
  calibrationScores: [0.05, 0.1, 0.15, 0.2, 0.25],
  alpha: 0.2,
  domainOf: { A: 'cardiology', B: 'neurology', C: 'nephrology', D: 'pulmonology' },
  maxIterations: 2,
}

const SLOW_INPUT = {
  question: 'SYNTHETIC: a two-hypothesis vignette used only to exercise escalation.',
  options: ['A', 'B', 'C', 'D'],
  probs: { A: 0.1, B: 0.54, C: 0.32, D: 0.04 },
  calibrationScores: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.7, 0.7, 0.9],
  alpha: 0.2,
  // Both surviving hypotheses belong to the same domain: selection must dedupe
  // them into exactly one real child Agent, so the request count stays small
  // and deterministic.
  domainOf: { B: 'cardiology', C: 'cardiology' },
  maxIterations: 1,
}

// The deterministic adapter answers every request after the outer tool call with
// this text. It is a valid evidence report for a child Agent and a valid final
// text for the outer Agent, so the sequence never depends on how many bounded
// child turns the implementation performs.
const ASSIST = JSON.stringify({ answer: 'B', confidence: 0.9, evidenceStrength: 0.9 })
const FAST_FINAL = 'FINAL: A'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/** Tool results arrive as the canonical value in some surfaces and as JSON text in Session events. */
function readToolValue(message) {
  if (!message || typeof message !== 'object') throw new TypeError('tool result is missing')
  if (message.value !== undefined) return message.value
  const text = textOf(message.content)
  if (!text) throw new TypeError('tool result has no value and no text content')
  return JSON.parse(text)
}

function near(assert, actual, expected, label) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), label + ': expected ' + expected + ', got ' + String(actual))
}

/** The tool's decisions must be recorded against the real orchestration session. */
function traceType(entry) {
  if (!entry || typeof entry !== 'object') return ''
  return String(entry.type ?? entry.kind ?? entry.event ?? entry.name ?? '')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(role, 'orchestration', 'this Entry is an orchestration-role plugin; received role: ' + role)
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:user/added/'), 'runtimeCheck needs the installed Entry identity')

  // Real host lookup, not a module import: the service must be installed by the Profile.
  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc && typeof svc === 'object', 'installed Profile must provide the ' + SERVICE_KEY + ' service')
  assert.equal(svc.name, SERVICE_KEY, 'the provided service must identify itself as ' + SERVICE_KEY)
  for (const method of ['conformalThreshold', 'predictionSet', 'argmaxOption', 'triage', 'selectAgents', 'runIterativeLoop', 'synthesize', 'planOrchestration', 'getTrace', 'clearTrace']) {
    assert.equal(typeof svc[method], 'function', SERVICE_KEY + ' must expose ' + method + '()')
  }
  assert.ok(svc.config && Number.isInteger(svc.config.maxIterations) && svc.config.maxIterations > 0, 'the service must expose a positive integer maxIterations')
  assert.ok(typeof svc.config.alpha === 'number' && svc.config.alpha > 0 && svc.config.alpha < 1, 'the service must expose an alpha in (0,1)')

  // Split-conformal finite-sample correction: rank = ceil((n+1)(1-alpha)),
  // take the rank-th smallest calibration score, and clamp to the maximum
  // when the requested rank exceeds n.
  const calibration = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0]
  assert.equal(svc.conformalThreshold(calibration, 0.1), 1.0, 'n=10, alpha=0.1 -> rank 10 -> maximum calibration score')
  assert.equal(svc.conformalThreshold(calibration, 0.2), 0.9, 'n=10, alpha=0.2 -> rank 9 -> ninth calibration score')
  assert.equal(svc.conformalThreshold([0.2, 0.7], 0.01), 0.7, 'a rank beyond n must clamp to the maximum score')
  assert.throws(() => svc.conformalThreshold([], 0.2), /non-empty/, 'an empty calibration set must be refused')
  assert.throws(() => svc.conformalThreshold([0.1], 1), /alpha/, 'alpha=1 must be refused')
  assert.throws(() => svc.conformalThreshold([0.1, Number.NaN], 0.2), /finite/, 'non-finite calibration scores must be refused')

  // Prediction set is { y : 1 - p(y) <= tau }; numerical safety keeps argmax.
  assert.deepEqual(svc.predictionSet({ A: 0.9, B: 0.05, C: 0.03, D: 0.02 }, 0.2), ['A'], 'only A satisfies 1-p(A) <= 0.2')
  assert.deepEqual(svc.predictionSet({ A: 0.1, B: 0.54, C: 0.32, D: 0.04 }, 0.7), ['B', 'C'], 'B and C satisfy 1-p <= 0.7')
  assert.deepEqual(svc.predictionSet({ A: 0.5, B: 0.3, C: 0.2 }, 0.1), ['A'], 'an empty set must fall back to the argmax for numerical safety')
  assert.equal(svc.argmaxOption({ A: 0.4, B: 0.4 }), 'A', 'argmax ties keep the first declared option')
  assert.throws(() => svc.predictionSet({ A: 0.5 }, 0.2), /sum/, 'probabilities must sum to 1')

  // Triage: alpha and the calibration distribution decide fast path vs escalation.
  const fast = svc.triage({ probs: FAST_INPUT.probs, calibrationScores: FAST_INPUT.calibrationScores, alpha: FAST_INPUT.alpha })
  near(assert, fast.tau, 0.25, 'fast-path tau')
  assert.deepEqual(fast.predictionSet, ['A'], 'fast-path prediction set')
  assert.equal(fast.initialAnswer, 'A', 'fast-path initial answer')
  assert.equal(fast.escalate, false, 'a singleton prediction set must not escalate')
  assert.equal(fast.decision, 'fast-path', 'a singleton prediction set must be reported as fast-path')

  const slow = svc.triage({ probs: SLOW_INPUT.probs, calibrationScores: SLOW_INPUT.calibrationScores, alpha: SLOW_INPUT.alpha })
  near(assert, slow.tau, 0.7, 'escalation tau')
  assert.deepEqual(slow.predictionSet, ['B', 'C'], 'escalation prediction set')
  assert.equal(slow.initialAnswer, 'B', 'escalation initial answer')
  assert.equal(slow.escalate, true, 'a two-element prediction set must escalate')
  assert.equal(slow.decision, 'escalate', 'a two-element prediction set must be reported as escalate')

  // Dynamic selection: dedupe domains, keep the first hypothesis per domain,
  // fall back per option when no domain mapping is supplied.
  const selected = svc.selectAgents(['B', 'C'], SLOW_INPUT.domainOf)
  assert.equal(selected.length, 1, 'two options in one domain must select one Agent')
  assert.equal(selected[0].domain, 'cardiology', 'the selected Agent must carry the mapped domain')
  assert.equal(selected[0].hypothesis, 'B', 'the first option mapped to the domain is the hypothesis')
  const fallback = svc.selectAgents(['B', 'C'], null)
  assert.deepEqual(fallback.map((agent) => agent.domain), ['option:B', 'option:C'], 'unmapped options must each get a fallback Agent')
  assert.throws(() => svc.selectAgents([], null), /non-empty/, 'an empty prediction set must not select Agents')

  // Bounded loop: the stop reason must reflect the actual termination cause.
  let stepCalls = 0
  const unambiguous = await svc.runIterativeLoop({
    agent: { id: 'synthetic-runtime-agent' },
    maxIterations: 5,
    step: async ({ iteration, previous }) => {
      stepCalls += 1
      assert.equal(iteration, stepCalls, 'the loop must number iterations consecutively')
      if (iteration === 1) {
        assert.equal(previous, null, 'the first iteration has no previous judgment')
        return { subQuestions: ['q1'], retrieved: ['doc1'], judgment: null, candidates: ['B', 'C'] }
      }
      return { subQuestions: ['q2'], retrieved: ['doc2'], judgment: 'B', candidates: ['B'] }
    },
  })
  assert.equal(stepCalls, 2, 'an unambiguous candidate must stop the loop immediately')
  assert.equal(unambiguous.stopReason, 'unambiguous', 'the loop must report unambiguous termination')
  assert.equal(unambiguous.iterations.length, 2, 'both performed iterations must be recorded')
  assert.equal(unambiguous.finalJudgment, 'B', 'the last judgment must be returned')
  assert.deepEqual(unambiguous.iterations[0].subQuestions, ['q1'], 'sub-questions must be retained')
  assert.deepEqual(unambiguous.iterations[0].retrieved, ['doc1'], 'retrieved evidence must be retained')

  let maxCalls = 0
  const capped = await svc.runIterativeLoop({
    agent: { id: 'synthetic-runtime-agent' },
    maxIterations: 3,
    step: async () => { maxCalls += 1; return { candidates: ['B', 'C'], judgment: null } },
  })
  assert.equal(maxCalls, 3, 'the loop must stop at maxIterations')
  assert.equal(capped.stopReason, 'max-iterations', 'exhausting the bound must be reported as max-iterations')
  assert.equal(capped.iterations.length, 3, 'every bounded iteration must be recorded')

  const noProgress = await svc.runIterativeLoop({
    agent: { id: 'synthetic-runtime-agent' },
    maxIterations: 3,
    step: async () => ({ candidates: [], judgment: null }),
  })
  assert.equal(noProgress.stopReason, 'no-progress', 'an empty candidate set must be reported as no-progress')
  assert.equal(noProgress.iterations.length, 1, 'no-progress must stop after the first unproductive iteration')

  await assert.rejects(svc.runIterativeLoop({ agent: { id: 'a' }, maxIterations: 0, step: async () => ({}) }), /maxIterations/, 'maxIterations=0 must be refused')
  await assert.rejects(svc.runIterativeLoop({ agent: { id: 'a' }, maxIterations: 1, step: null }), /step/, 'a missing step function must be refused')

  // Evidence-weighted synthesis: one strong report must beat two weak agreeing
  // reports, proving this is not a majority vote.
  const synthesis = svc.synthesize({
    initialAnswer: 'A',
    options: ['A', 'B', 'C'],
    reports: [
      { domain: 'cardiology', answer: 'B', confidence: 0.9, evidenceStrength: 0.9 },
      { domain: 'neurology', answer: 'A', confidence: 0.3, evidenceStrength: 0.3 },
      { domain: 'general', answer: 'A', confidence: 0.2, evidenceStrength: 0.2 },
    ],
  })
  assert.equal(synthesis.finalAnswer, 'B', 'a strong single report must outweigh two weak majority reports')
  near(assert, synthesis.scores.B, 0.81, 'B evidence score')
  near(assert, synthesis.scores.A, 0.13, 'A evidence score')
  assert.equal(synthesis.support.B.length, 1, 'B support list')
  assert.equal(synthesis.support.A.length, 2, 'A support list')

  const tieA = svc.synthesize({
    initialAnswer: 'A', options: ['A', 'B'],
    reports: [{ answer: 'A', confidence: 0.5, evidenceStrength: 0.5 }, { answer: 'B', confidence: 0.5, evidenceStrength: 0.5 }],
  })
  assert.equal(tieA.finalAnswer, 'A', 'an evidence tie must prefer the initial answer (A)')
  const tieB = svc.synthesize({
    initialAnswer: 'B', options: ['A', 'B'],
    reports: [{ answer: 'A', confidence: 0.5, evidenceStrength: 0.5 }, { answer: 'B', confidence: 0.5, evidenceStrength: 0.5 }],
  })
  assert.equal(tieB.finalAnswer, 'B', 'an evidence tie must prefer the initial answer (B)')
  assert.throws(() => svc.synthesize({ initialAnswer: 'A', options: [], reports: [] }), /options/, 'empty options must be refused')
  assert.throws(() => svc.synthesize({ initialAnswer: 'A', options: ['A'], reports: null }), /reports/, 'a non-array report list must be refused')

  // The full plan must use the same gate and selection.
  const planFast = svc.planOrchestration({ ...FAST_INPUT })
  assert.equal(planFast.plan, 'fast-path', 'a confident distribution must produce a fast-path plan')
  assert.equal(planFast.escalate, false, 'a confident distribution must not escalate')
  assert.deepEqual(planFast.agents, [], 'a fast-path plan must create no Agents')
  const planSlow = svc.planOrchestration({ ...SLOW_INPUT })
  assert.equal(planSlow.plan, 'collaborate', 'an uncertain distribution must produce a collaborate plan')
  assert.equal(planSlow.escalate, true, 'an uncertain distribution must escalate')
  near(assert, planSlow.tau, 0.7, 'collaborate tau')
  assert.deepEqual(planSlow.predictionSet, ['B', 'C'], 'collaborate prediction set')
  assert.equal(planSlow.agents.length, 1, 'dedupe must produce one Agent for the collaborate plan')
  assert.equal(planSlow.agents[0].domain, 'cardiology', 'the collaborate plan Agent domain')
  assert.equal(planSlow.agents[0].hypothesis, 'B', 'the collaborate plan hypothesis')

  // Trace is service-owned state; it starts empty after an explicit clear.
  assert.ok(Array.isArray(svc.getTrace()), 'getTrace() must return an array')
  svc.clearTrace()
  assert.equal(svc.getTrace().length, 0, 'clearTrace() must empty the service trace')

  // The service alone is not a driving entry point. The repaired Entry must
  // expose a model-visible tool that executes the kernel inside a real turn.
  const definition = ctx.tools.get(TOOL)
  assert.ok(definition, 'the Profile must register the model-visible ' + TOOL + ' tool; a passive service does not drive DSH execution')
  assert.equal(typeof definition.execute, 'function', TOOL + ' must have a real executor')
  assert.ok(definition.output && definition.output.schema, TOOL + ' must declare its canonical output schema')
  const schema = ctx.tools.schemas().find((candidate) => candidate.name === TOOL)
  assert.ok(schema, TOOL + ' must be visible in the model-facing tool schemas')
  const parameters = schema.parameters
  assert.ok(parameters && parameters.type === 'object' && parameters.properties, TOOL + ' must declare an object parameter schema')
  for (const field of ['question', 'options', 'probs', 'calibrationScores']) {
    assert.ok(Array.isArray(parameters.required) && parameters.required.includes(field), TOOL + ' must require ' + field)
  }
  assert.ok(parameters.properties.probs, TOOL + ' must accept the model distribution')
  assert.ok(parameters.properties.calibrationScores, TOOL + ' must accept the calibration scores')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(role, 'orchestration', 'this Entry is an orchestration-role plugin; received role: ' + role)
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:user/added/'), 'integrationCheck needs the installed Entry identity')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc && typeof svc.triage === 'function', 'the real service must still be available during the integration phase')
  const definition = ctx.tools.get(TOOL)
  assert.ok(definition, 'the Profile must register ' + TOOL + ' before the Agent turn')

  // Frozen expectations from the paper mechanism, cross-checked against the
  // installed service (used here only as an independent oracle, not as a mock).
  const expectedFast = svc.triage({ probs: FAST_INPUT.probs, calibrationScores: FAST_INPUT.calibrationScores, alpha: FAST_INPUT.alpha })
  assert.equal(expectedFast.escalate, false, 'fixture FAST_INPUT must be a fast-path case')
  near(assert, expectedFast.tau, 0.25, 'fast-path expected tau')
  const expectedSlow = svc.triage({ probs: SLOW_INPUT.probs, calibrationScores: SLOW_INPUT.calibrationScores, alpha: SLOW_INPUT.alpha })
  assert.equal(expectedSlow.escalate, true, 'fixture SLOW_INPUT must be an escalation case')
  near(assert, expectedSlow.tau, 0.7, 'escalation expected tau')
  assert.deepEqual(expectedSlow.predictionSet, ['B', 'C'], 'escalation expected prediction set')
  const expectedAgents = svc.selectAgents(expectedSlow.predictionSet, SLOW_INPUT.domainOf)
  assert.equal(expectedAgents.length, 1, 'fixture SLOW_INPUT must dedupe to one Agent')
  assert.equal(expectedAgents[0].domain, 'cardiology', 'fixture SLOW_INPUT must select cardiology')

  let slowValue
  let fastValue

  // Scenario 1: escalation. The tool must create a real child Agent and the
  // child's real model request(s) must appear in the deterministic adapter log.
  svc.clearTrace()
  const slowRun = await runTask({
    prompt: PROMPT_MARKER + ': call the ' + TOOL + ' tool exactly once with the supplied uncertain distribution, then report its finalAnswer.',
    responses: [{ tool: TOOL, arguments: SLOW_INPUT }, ...Array(10).fill(ASSIST)],
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 3, 'escalation must make at least the outer tool request, a real child-Agent request and the outer final request')
      const first = requests[0]
      assert.ok(Array.isArray(first.tools) && first.tools.some((tool) => tool.name === TOOL), TOOL + ' must be in the first model-visible tool list')
      assert.ok(first.messages.filter((message) => message.role === 'user').map((message) => textOf(message.content)).join('\n').includes(PROMPT_MARKER), 'the first request must carry the submitted prompt')

      const calls = events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL)
      assert.equal(calls.length, 1, 'the outer Agent must dispatch exactly one ' + TOOL + ' call')
      const call = calls[0]
      const args = JSON.parse(call.data.arguments)
      assert.deepEqual(args.probs, SLOW_INPUT.probs, 'the tool must receive the model distribution')
      assert.deepEqual(args.calibrationScores, SLOW_INPUT.calibrationScores, 'the tool must receive the calibration scores')
      assert.equal(args.alpha, SLOW_INPUT.alpha, 'the tool must receive alpha')

      const settled = events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)
      assert.ok(settled, 'the real tool call must produce a Session tool/result event')
      assert.notEqual(settled.data.message.isError, true, 'the orchestration tool failed inside the real turn: ' + textOf(settled.data.message.content).slice(0, 800))
      slowValue = readToolValue(settled.data.message)

      assert.equal(slowValue.escalated, true, 'an uncertain distribution must escalate')
      assert.ok(['escalate', 'collaborate'].includes(slowValue.decision), 'an uncertain distribution must report an escalation decision; got ' + String(slowValue.decision))
      near(assert, slowValue.tau, 0.7, 'tool tau')
      assert.deepEqual([...slowValue.predictionSet].sort(), ['B', 'C'], 'tool prediction set')
      assert.equal(slowValue.initialAnswer, 'B', 'tool initial answer')
      assert.deepEqual(slowValue.agents, ['cardiology'], 'dynamic selection and dedupe must be visible in the tool result')
      assert.equal(slowValue.finalAnswer, 'B', 'evidence-weighted synthesis must return B')
      assert.ok(Number.isInteger(slowValue.iterations) && slowValue.iterations >= 1, 'the tool must report at least one bounded iteration')
      assert.equal(slowValue.iterations, 1, 'maxIterations=1 must bound the loop to one iteration')
      assert.ok(Number.isInteger(slowValue.modelCalls) && slowValue.modelCalls >= 1, 'escalation must report the real child-Agent model calls')

      // The tool's self-report must match the adapter log exactly. requests[0]
      // is the outer tool call and requests[last] is the outer final answer;
      // everything between is real model work driven by the escalation gate.
      assert.equal(slowValue.modelCalls, requests.length - 2, 'modelCalls must equal the actual child-Agent model requests (' + (requests.length - 2) + ')')
      const nested = requests.slice(1, -1)
      assert.ok(nested.length >= 1, 'escalation must produce at least one child-Agent model request')
      for (const request of nested) {
        assert.ok(JSON.stringify(request.messages).includes('cardiology'), 'every child-Agent request must be driven by the selected domain, not by a generic prompt')
      }

      // The tool result must travel back to the outer model, not just into the log.
      const finalRequest = requests[requests.length - 1]
      const toolMessage = finalRequest.messages.find((message) => message.role === 'tool')
      assert.ok(toolMessage, 'the outer final request must carry the tool result')
      const visibleText = textOf(toolMessage.content)
      assert.ok(visibleText.includes('cardiology'), 'the model-visible tool result must carry the selected Agent: ' + visibleText.slice(0, 500))
      assert.ok(visibleText.includes('finalAnswer'), 'the model-visible tool result must carry the synthesized answer: ' + visibleText.slice(0, 500))

      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the outer Agent turn must record a final assistant message')
      assert.equal(textOf(assistant.data.message.content), ASSIST, 'the final outer answer must come from the deterministic model response after the tool result')

      // The service trace must describe the decisions taken in this real session.
      const trace = svc.getTrace()
      assert.ok(Array.isArray(trace) && trace.length >= 2, 'the orchestration decisions must be recorded in the service trace')
      assert.ok(trace.some((entry) => traceType(entry).includes('triage')), 'the trace must contain the triage decision')
      assert.ok(trace.some((entry) => traceType(entry).includes('synth')), 'the trace must contain the final synthesis decision')
      assert.ok(trace.some((entry) => entry.sessionId === agent.id && traceType(entry).includes('triage')), 'the triage trace entry must be bound to the real outer session')
    },
  })

  // Scenario 2: fast path. The same tool and prompt shape, but the confident
  // distribution must not create any child Agent or any extra model request.
  svc.clearTrace()
  const fastRun = await runTask({
    prompt: PROMPT_MARKER + ': call the ' + TOOL + ' tool exactly once with the supplied confident distribution, then report its finalAnswer.',
    responses: [{ tool: TOOL, arguments: FAST_INPUT }, FAST_FINAL],
    after: async (agent, { requests, events }) => {
      assert.equal(requests.length, 2, 'a fast-path decision must cost exactly two model requests: the tool call and the final answer')
      const first = requests[0]
      assert.ok(Array.isArray(first.tools) && first.tools.some((tool) => tool.name === TOOL), TOOL + ' must be in the first model-visible tool list')
      const calls = events.filter((event) => event.type === 'tool/call' && event.data?.name === TOOL)
      assert.equal(calls.length, 1, 'the fast path must still dispatch exactly one real tool call')
      const settled = events.find((event) => event.type === 'tool/result' && event.data?.message?.toolCallId === calls[0].data.callId)
      assert.ok(settled, 'the fast-path tool call must produce a Session tool/result event')
      assert.notEqual(settled.data.message.isError, true, 'the fast-path tool call failed: ' + textOf(settled.data.message.content).slice(0, 800))
      fastValue = readToolValue(settled.data.message)

      assert.equal(fastValue.escalated, false, 'a confident distribution must not escalate')
      assert.equal(fastValue.decision, 'fast-path', 'a confident distribution must report fast-path')
      near(assert, fastValue.tau, 0.25, 'fast-path tool tau')
      assert.deepEqual(fastValue.predictionSet, ['A'], 'fast-path tool prediction set')
      assert.equal(fastValue.initialAnswer, 'A', 'fast-path initial answer')
      assert.equal(fastValue.finalAnswer, 'A', 'fast-path final answer')
      assert.deepEqual(fastValue.agents, [], 'a fast path must create no child Agents')
      assert.equal(fastValue.iterations, 0, 'a fast path performs no iterative rounds')
      assert.equal(fastValue.modelCalls, 0, 'a fast path makes no child-Agent model calls')

      const finalRequest = requests[1]
      const toolMessage = finalRequest.messages.find((message) => message.role === 'tool')
      assert.ok(toolMessage, 'the fast-path final request must carry the tool result')
      const visibleText = textOf(toolMessage.content)
      assert.ok(visibleText.includes('finalAnswer'), 'the model-visible fast-path result must carry the answer: ' + visibleText.slice(0, 500))

      const assistant = events.findLast((event) => event.type === 'assistant/message')
      assert.ok(assistant, 'the fast-path turn must record a final assistant message')
      assert.equal(textOf(assistant.data.message.content), FAST_FINAL, 'the fast-path final answer must be the deterministic final response')

      const trace = svc.getTrace()
      assert.ok(Array.isArray(trace) && trace.length >= 1, 'the fast-path decision must be recorded in the service trace')
      assert.ok(trace.some((entry) => entry.sessionId === agent.id && traceType(entry).includes('triage')), 'the fast-path triage trace entry must be bound to the real outer session')
    },
  })

  // The input-dependent contrast is the control-flow proof: the gate changes
  // how much real DSH work happens, not just which string is returned.
  assert.ok(slowValue && fastValue, 'both integration scenarios must produce a tool result')
  assert.ok(slowValue.modelCalls > fastValue.modelCalls, 'the escalated case must make strictly more real child-Agent model calls than the fast path')
  assert.ok(slowRun.requests.length > fastRun.requests.length, 'the escalated case must make strictly more real DSH model requests than the fast path')
}