// Independent acceptance for the evaluationFeedback mechanism.
// Runtime phase exercises the installed evaluationFeedbackLoop service through
// public host services. Integration phase proves that a real DSH Agent turn
// sees the loop decision in its model-visible context, that the decision
// actually drives a real tool step, that accepting the solution removes the
// instruction, and that genuine failed tool results feed the failure counters.
//
// This file is the contract for the next repair round. It must not import the
// plugin source, the bundled tests, or any pure helper: scoring inputs and
// expected values are recomputed here from the installed configuration.

const SERVICE_NAME = 'evaluationFeedbackLoop'
const TERMINAL = new Set(['accepted', 'accept-best-effort'])

function configOf(service) {
  if (!service || typeof service !== 'object') return null
  if (typeof service.config === 'function') return service.config()
  if (typeof service.snapshot === 'function') {
    const snapshot = service.snapshot()
    return snapshot && snapshot.config ? snapshot.config : null
  }
  return null
}

function checkConfig(assert, config) {
  assert.ok(config && typeof config === 'object', 'installed service must expose its effective evaluation config')
  assert.ok(Array.isArray(config.metrics) && config.metrics.length > 0,
    'installed evaluation config must contain at least one usable metric; an empty metric list makes submitCandidate unusable')
  assert.ok(typeof config.scoreThreshold === 'number' && config.scoreThreshold > 0 && config.scoreThreshold <= 1,
    'scoreThreshold must be in (0,1] so a below-threshold candidate still requests optimization')
  assert.ok(typeof config.missingMetricPenalty === 'number' && config.missingMetricPenalty >= 0 && config.missingMetricPenalty <= 1,
    'missingMetricPenalty must be configured in [0,1]')
  assert.ok(Number.isInteger(config.maxIterations) && config.maxIterations >= 1,
    'maxIterations must be a positive integer so the feedback loop can request at least one optimization round')
  assert.ok(Number.isInteger(config.minCandidatesBeforeDecision) && config.minCandidatesBeforeDecision >= 1,
    'minCandidatesBeforeDecision must be a positive integer')
  for (const spec of config.metrics) {
    assert.ok(spec && typeof spec === 'object', 'each metric spec must be an object')
    assert.ok(typeof spec.key === 'string' && spec.key.length > 0, 'each metric needs a non-empty key')
    assert.ok(typeof spec.weight === 'number' && Number.isFinite(spec.weight) && spec.weight > 0,
      'metric ' + spec.key + ' needs a positive finite weight')
    assert.ok(spec.direction === 'maximize' || spec.direction === 'minimize',
      'metric ' + spec.key + ' must declare maximize or minimize direction')
    const hasMin = typeof spec.min === 'number'
    const hasMax = typeof spec.max === 'number'
    assert.equal(hasMin, hasMax,
      'metric ' + spec.key + ' must define both min and max (or neither) so normalization is unambiguous')
    if (hasMin) assert.ok(spec.min < spec.max, 'metric ' + spec.key + ' needs min < max')
  }
  assert.ok(config.metrics.some((m) => m.direction === 'maximize'),
    'configure at least one maximize metric so higher-is-better scoring is exercised')
  assert.ok(config.metrics.some((m) => m.direction === 'minimize'),
    'configure at least one minimize metric so lower-is-better scoring is exercised')
}

function levelValue(spec, level) {
  if (typeof spec.min !== 'number' || typeof spec.max !== 'number') {
    // Unbounded metrics use the raw value; oriented level 0 must still mean
    // "worst" for a minimize metric.
    return spec.direction === 'maximize' ? level : 1 - level
  }
  const span = spec.max - spec.min
  return spec.direction === 'maximize' ? spec.min + span * level : spec.max - span * level
}

function makeCandidate(config, id, levelFor) {
  const metrics = {}
  for (const spec of config.metrics) metrics[spec.key] = levelValue(spec, levelFor(spec))
  return {id, label: id, metrics}
}

function worstCandidate(config, id) {
  const metrics = {}
  for (const spec of config.metrics) {
    if (typeof spec.min !== 'number' || typeof spec.max !== 'number') {
      metrics[spec.key] = levelValue(spec, 0)
    } else {
      // Out-of-range on the bad side: a boundary counterexample that must clamp
      // to oriented 0, not produce a negative or >1 contribution.
      const span = spec.max - spec.min
      metrics[spec.key] = spec.direction === 'maximize' ? spec.min - span : spec.max + span
    }
  }
  return {id, label: id, metrics}
}

function bestCandidate(config, id) {
  return makeCandidate(config, id, () => 1)
}

function midCandidate(config, id) {
  return makeCandidate(config, id, () => 0.5)
}

function directionCandidate(config, id, bestDirection) {
  return makeCandidate(config, id, (spec) => (spec.direction === bestDirection ? 1 : 0))
}

function missingCandidate(config, id, omitKey) {
  const candidate = bestCandidate(config, id)
  delete candidate.metrics[omitKey]
  return candidate
}

function near(assert, actual, expected, message) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), message + ': expected a finite number, got ' + String(actual))
  assert.ok(Math.abs(actual - expected) < 1e-9, message + ': expected ' + expected + ', got ' + actual)
}

const DIRECTIVE_KEYS = [
  'instruction', 'directive', 'optimizationInstruction', 'optimizationDirective',
  'optimizationHint', 'executorInstruction', 'guidance', 'prompt', 'suggestion',
  'recommendation', 'nextStep',
]

function directiveOf(result) {
  const holders = [result, result && result.decision, result && result.decision && result.decision.nextAction, result && result.nextAction]
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue
    for (const key of DIRECTIVE_KEYS) {
      const value = holder[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
      if (value && typeof value === 'object') {
        for (const inner of ['instruction', 'directive', 'text', 'message', 'prompt', 'summary', 'description']) {
          if (typeof value[inner] === 'string' && value[inner].trim()) return value[inner].trim()
        }
      }
    }
  }
  return null
}

function requireDirective(assert, result, label) {
  const directive = directiveOf(result)
  assert.ok(directive !== null,
    label + ': an optimization decision must carry a non-empty instruction (tuning/tool hint) for the Executor, ' +
    'not only a reason string')
  return directive
}

// Model-visible text only: messages[].content text blocks. Content metadata,
// tool arguments and message source objects are deliberately not traversed.
function messageTexts(message) {
  const content = message && message.content
  if (typeof content === 'string') return content ? [content] : []
  if (!Array.isArray(content)) return []
  const texts = []
  for (const block of content) {
    if (typeof block === 'string') {
      texts.push(block)
      continue
    }
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string') texts.push(block.text)
    else if (block.type === 'text' && typeof block.content === 'string') texts.push(block.content)
  }
  return texts
}

function requestTexts(request) {
  const messages = request && request.messages
  if (!Array.isArray(messages)) return []
  return messages.flatMap((message) => messageTexts(message))
}

function failureCounterKey(counters) {
  if (!counters || typeof counters !== 'object') return null
  return Object.keys(counters).find((key) => /fail|error/i.test(key) && typeof counters[key] === 'number') || null
}

function taskStatus(service, taskId) {
  const state = service.getTaskState(taskId)
  return state && typeof state.status === 'string' ? state.status : null
}

function stagePrompt(candidates, directive) {
  // Do not let the stage input itself contain the instruction: the assertion
  // must prove that the instruction came from the service state.
  return candidates.find((candidate) => !candidate.includes(directive)) || ('stage-' + globalThis.crypto.randomUUID())
}

function toolCallIdOf(event) {
  const data = event && event.data
  if (!data) return null
  if (data.callId) return data.callId
  if (data.message && data.message.toolCallId) return data.message.toolCallId
  return null
}

function toolResultBody(event) {
  return messageTexts(event && event.data && event.data.message).join('\n')
}

function assertNativeBashContract(assert, ctx, agent) {
  assert.equal(typeof ctx.tools.definitions, 'function',
    'the native tools service must be readable through ctx.tools.definitions')
  const definitions = ctx.tools.definitions(agent)
  assert.ok(Array.isArray(definitions) && definitions.length > 0,
    'the real Agent step must expose visible native tool definitions')
  const bash = definitions.find((definition) => definition && definition.name === 'bash')
  assert.ok(bash, 'native bash must be visible to the real Agent step')
  const parameters = bash.parameters && typeof bash.parameters === 'object' ? bash.parameters : null
  assert.ok(parameters && parameters.properties && typeof parameters.properties === 'object',
    'native bash definition must carry a JSON parameter schema')
  assert.ok(parameters.properties.description, 'native bash must declare the description parameter')
  assert.ok(parameters.properties.command, 'native bash must declare the command parameter')
  assert.ok(Array.isArray(parameters.required), 'native bash definition must declare required parameters')
  assert.ok(parameters.required.includes('description'),
    'native bash requires description; omitting it fails before execution (INVALID_ARGS), so a tool response without it is not a mechanism test')
  assert.ok(parameters.required.includes('command'), 'native bash requires command')
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'evaluationFeedback', 'this Entry declares the evaluationFeedback harness role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the Entry under test')
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.equal(typeof ctx.reflect.get, 'function', 'read the installed service through ctx.reflect.get, not the reflection store')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'Entry must provide the ' + SERVICE_NAME + ' service')
  for (const method of ['submitCandidate', 'beginIteration', 'finalize', 'getTaskState', 'snapshot', 'getReport']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable')
  }

  const config = configOf(service)
  checkConfig(assert, config)

  const totalWeight = config.metrics.reduce((sum, spec) => sum + spec.weight, 0)
  const minWeight = config.metrics.filter((m) => m.direction === 'minimize').reduce((sum, m) => sum + m.weight, 0)
  const maxWeight = config.metrics.filter((m) => m.direction === 'maximize').reduce((sum, m) => sum + m.weight, 0)
  const first = config.metrics[0]
  const expected = {
    worst: 0,
    mid: 0.5,
    best: 1,
    directionMinimize: minWeight / totalWeight,
    directionMaximize: maxWeight / totalWeight,
    missing: (totalWeight - first.weight + first.weight * config.missingMetricPenalty) / totalWeight,
  }

  const tag = globalThis.crypto.randomUUID().slice(0, 8)
  const taskIds = []
  let submitted = 0
  const submit = (taskId, candidate) => {
    const result = service.submitCandidate(taskId, candidate)
    submitted += 1
    return result
  }

  // 1. Accept path, best-solution lock, and termination of the iteration loop.
  const mainId = 'runtime-main-' + tag
  taskIds.push(mainId)
  let mainResult = submit(mainId, worstCandidate(config, mainId + '-low'))
  near(assert, mainResult.candidate.score, expected.worst, 'out-of-range/worst candidate must score 0')
  assert.equal(mainResult.best.id, mainId + '-low', 'first candidate must become the best')
  assert.equal(mainResult.decision.needsOptimization, true,
    'below-threshold best must request optimization (score=' + mainResult.candidate.score + ', threshold=' + config.scoreThreshold + ')')
  requireDirective(assert, mainResult, 'below-threshold decision')

  let count = service.getTaskState(mainId).candidateCount
  while (count < config.minCandidatesBeforeDecision) {
    mainResult = submit(mainId, worstCandidate(config, mainId + '-low-' + (count + 1)))
    count = service.getTaskState(mainId).candidateCount
    assert.equal(mainResult.decision.needsOptimization, true,
      'while fewer than minCandidatesBeforeDecision candidates exist, the loop must still request optimization')
  }

  const high = bestCandidate(config, mainId + '-high')
  mainResult = submit(mainId, high)
  near(assert, mainResult.candidate.score, expected.best, 'best candidate must score 1')
  assert.equal(mainResult.best.id, high.id, 'best candidate must replace the previous best')
  assert.equal(mainResult.decision.needsOptimization, false, 'score >= threshold and iteration budget available must stop optimization')
  assert.equal(mainResult.decision.action, 'accept', 'score >= threshold must lock the best solution as accepted')
  assert.equal(taskStatus(service, mainId), 'accepted', 'accepted task state must be visible')

  const finalized = service.finalize(mainId)
  assert.equal(finalized.finalized, true, 'finalize must confirm a locked solution')
  assert.equal(finalized.status, 'accepted', 'finalize must preserve accepted status')
  assert.throws(() => service.submitCandidate(mainId, worstCandidate(config, mainId + '-late')), /finalized|already/i,
    'a locked task must reject later candidates')

  // 2. Ranking: the midpoint candidate must outrank the worst one, independent of
  // whether the configured threshold already accepts it.
  const rankId = 'runtime-rank-' + tag
  taskIds.push(rankId)
  submit(rankId, worstCandidate(config, rankId + '-low'))
  const mid = midCandidate(config, rankId + '-mid')
  const rankResult = submit(rankId, mid)
  near(assert, rankResult.candidate.score, expected.mid, 'midpoint candidate must score 0.5')
  assert.equal(rankResult.best.id, mid.id, 'midpoint candidate must rank above the worst candidate')

  // 3. Direction and missing-metric counterexamples, hand-computed from the
  // installed weights rather than from the service's own scoring helper.
  const dirMinId = 'runtime-direction-minimize-' + tag
  taskIds.push(dirMinId)
  const dirMin = directionCandidate(config, dirMinId + '-candidate', 'minimize')
  const dirMinResult = submit(dirMinId, dirMin)
  near(assert, dirMinResult.candidate.score, expected.directionMinimize,
    'a candidate best on minimize metrics must score the minimize weight share')

  const dirMaxId = 'runtime-direction-maximize-' + tag
  taskIds.push(dirMaxId)
  const dirMax = directionCandidate(config, dirMaxId + '-candidate', 'maximize')
  const dirMaxResult = submit(dirMaxId, dirMax)
  near(assert, dirMaxResult.candidate.score, expected.directionMaximize,
    'a candidate best on maximize metrics must score the maximize weight share')

  const missingId = 'runtime-missing-' + tag
  taskIds.push(missingId)
  const missing = missingCandidate(config, missingId + '-candidate', first.key)
  const missingResult = submit(missingId, missing)
  near(assert, missingResult.candidate.score, expected.missing,
    'a candidate missing metric ' + first.key + ' must apply the configured penalty instead of dropping the weight')

  // 4. Iteration budget: once maxIterations is spent, the loop must stop asking
  // for more optimization and lock a best-effort solution.
  const budgetId = 'runtime-budget-' + tag
  taskIds.push(budgetId)
  let budgetResult = submit(budgetId, worstCandidate(config, budgetId + '-0'))
  if (config.maxIterations > 0) {
    for (let iteration = 1; iteration <= config.maxIterations; iteration += 1) {
      const begun = service.beginIteration(budgetId)
      assert.equal(begun.iteration, iteration, 'beginIteration must advance the reported iteration count')
    }
    assert.throws(() => service.beginIteration(budgetId), /maxIterations|exhaust|finalized|budget/i,
      'beginIteration must refuse to exceed maxIterations')
  }
  let budgetSubmissions = 1
  while (budgetResult.decision.action === 'collect' || budgetResult.decision.action === 'optimize') {
    budgetResult = submit(budgetId, worstCandidate(config, budgetId + '-' + budgetSubmissions))
    budgetSubmissions += 1
    assert.ok(budgetSubmissions <= 20, 'iteration-budget task did not converge within a bounded number of candidates')
  }
  assert.equal(budgetResult.decision.action, 'accept-best-effort',
    'exhausted iteration budget must lock the best solution as accept-best-effort')
  assert.equal(budgetResult.decision.needsOptimization, false,
    'accept-best-effort must stop requesting optimization')
  const budgetFinal = service.finalize(budgetId)
  assert.equal(budgetFinal.finalized, true, 'accept-best-effort must be finalizable')
  assert.equal(budgetFinal.status, 'accept-best-effort', 'accept-best-effort status must be preserved')

  // 5. Candidate-count gate: with minCandidatesBeforeDecision > 1 the first
  // candidate must be reported as insufficient AND still request optimization
  // with an Executor instruction (manifest: insufficient candidates still need
  // optimization).
  let collectId = null
  if (config.minCandidatesBeforeDecision > 1) {
    collectId = 'runtime-collect-' + tag
    taskIds.push(collectId)
    const collectResult = submit(collectId, worstCandidate(config, collectId + '-only'))
    assert.equal(collectResult.decision.action, 'collect', 'a single candidate must stay in the collect stage')
    assert.equal(collectResult.decision.needsOptimization, true,
      'insufficient candidate count must request optimization')
    requireDirective(assert, collectResult, 'insufficient-candidate decision')
  }

  // 6. Invalid inputs and duplicate candidates must be rejected without
  // corrupting the accepted/locked task.
  const dupId = 'runtime-duplicate-' + tag
  taskIds.push(dupId)
  assert.throws(() => service.submitCandidate('', worstCandidate(config, dupId + '-empty-task')), /taskId|non-empty/i,
    'empty taskId must be rejected')
  assert.throws(() => service.submitCandidate(dupId, {id: '', metrics: {}}), /id|non-empty/i,
    'candidate without a non-empty id must be rejected')
  assert.throws(() => service.submitCandidate(dupId, {id: dupId + '-no-metrics'}), /metrics/i,
    'candidate without metrics must be rejected')
  const duplicate = worstCandidate(config, dupId + '-candidate')
  submit(dupId, duplicate)
  assert.throws(() => service.submitCandidate(dupId, duplicate), /duplicate/i,
    'the same candidate id must not be submitted twice to one task')

  // 7. Read-back: snapshot counters and report aggregation must agree with the
  // candidates and hand-computed scores above.
  const snapshot = service.snapshot()
  assert.ok(snapshot && typeof snapshot === 'object', 'snapshot must return the loop state')
  assert.equal(typeof snapshot.counters.submitted, 'number', 'counters.submitted must be recorded')
  assert.equal(typeof snapshot.counters.evaluated, 'number', 'counters.evaluated must be recorded')
  assert.equal(snapshot.counters.submitted, submitted,
    'counters.submitted must count exactly the accepted submissions')
  assert.equal(snapshot.counters.evaluated, submitted,
    'every accepted submission must be evaluated')
  assert.ok(snapshot.counters.optimizeRequests >= 1, 'at least one optimize decision must be counted')
  assert.ok(Array.isArray(snapshot.recentEvents) && snapshot.recentEvents.length > 0,
    'snapshot must retain an auditable decision event trail')

  const knownScores = new Map([
    [mainId, expected.best],
    [rankId, expected.mid],
    [dirMinId, expected.directionMinimize],
    [dirMaxId, expected.directionMaximize],
    [missingId, expected.missing],
    [budgetId, expected.worst],
    [dupId, expected.worst],
    ...(collectId ? [[collectId, expected.worst]] : []),
  ])
  const acceptedIds = taskIds.filter((taskId) => TERMINAL.has(taskStatus(service, taskId)))
  for (const taskId of acceptedIds) {
    assert.ok(knownScores.has(taskId), 'accepted task must be one of the tasks created by this check: ' + taskId)
  }
  assert.equal(snapshot.counters.accepted, acceptedIds.length,
    'counters.accepted must equal the number of terminal tasks')

  const report = service.getReport()
  assert.ok(report && typeof report === 'object', 'getReport must return an aggregate report')
  assert.equal(report.total, taskIds.length, 'report.total must include every task created by this check')
  assert.equal(report.accepted, acceptedIds.length, 'report.accepted must count accepted and accept-best-effort tasks')
  if (acceptedIds.length === 0) {
    assert.equal(report.meanAcceptedScore, null, 'meanAcceptedScore must be null when nothing was accepted')
  } else {
    const expectedMean = acceptedIds.reduce((sum, taskId) => sum + knownScores.get(taskId), 0) / acceptedIds.length
    near(assert, report.meanAcceptedScore, expectedMean, 'report.meanAcceptedScore must be the hand-computed mean')
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'evaluationFeedback', 'this Entry declares the evaluationFeedback harness role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the Entry under test')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the real-Agent runTask helper')
  assert.equal(typeof ctx.reflect.get, 'function', 'read the installed service through ctx.reflect.get')
  assert.equal(typeof ctx.tools.definitions, 'function', 'the real host tools service must be reachable')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'Entry must provide the ' + SERVICE_NAME + ' service')
  const config = configOf(service)
  checkConfig(assert, config)

  const failureKey = failureCounterKey(service.snapshot().counters)
  assert.ok(failureKey !== null,
    'snapshot.counters must expose a numeric failure counter derived from real session events, got keys: ' +
    Object.keys(service.snapshot().counters).join(','))

  const tag = globalThis.crypto.randomUUID().slice(0, 8)
  const taskId = 'integration-task-' + tag

  // Put the real service into an optimizing state before the next model call.
  let result = service.submitCandidate(taskId, worstCandidate(config, taskId + '-low'))
  let candidateCount = service.getTaskState(taskId).candidateCount
  while (result.decision.action === 'collect' && candidateCount < config.minCandidatesBeforeDecision) {
    result = service.submitCandidate(taskId, worstCandidate(config, taskId + '-low-' + (candidateCount + 1)))
    candidateCount = service.getTaskState(taskId).candidateCount
  }
  assert.equal(result.decision.needsOptimization, true,
    'a below-threshold task must request optimization before the Agent runs')
  const directive = requireDirective(assert, result, 'pre-Agent decision')
  assert.ok(!TERMINAL.has(taskStatus(service, taskId)),
    'the real service must expose a non-terminal state after requesting optimization')

  const failuresBeforeSuccess = service.snapshot().counters[failureKey]

  // Stage A: a real Agent turn must see the directive in its first model
  // request and actually execute the requested tool step successfully.
  const runA = await runTask({
    prompt: stagePrompt(['开始处理子任务 ' + taskId + '。', '执行子任务 ' + taskId + '。', '继续处理子任务 ' + taskId + '。'], directive),
    responses: [
      {tool: 'bash', arguments: {command: 'true', description: 'Confirm the executor step ran'}},
      '已按反馈完成该步骤。',
    ],
    before(agent) {
      assert.ok(agent && typeof agent.followup === 'function', 'runTask must hand over a real Agent handle')
      const state = service.getTaskState(taskId)
      assert.ok(state && !TERMINAL.has(state.status),
        'the optimization-requested state must be visible inside the real session lifecycle')
      // Correct the stage input against the native tool contract instead of
      // reusing another agent framework's bash parameter names.
      assertNativeBashContract(assert, ctx, agent)
    },
    after(agent, {requests, events}) {
      assert.ok(requests.length >= 2, 'the optimizing turn must call the model again after the tool result')
      const firstRequestText = requestTexts(requests[0]).join('\n')
      assert.ok(firstRequestText.includes(directive),
        'the optimization instruction must be in the first model-visible request of the next Agent turn; ' +
        'the model saw: ' + firstRequestText.slice(0, 1200))
      const calls = events.filter((event) => event.type === 'tool/call')
      const bashCall = calls.find((event) => event.data && event.data.name === 'bash')
      assert.ok(bashCall, 'the deterministic model response must produce a real bash tool/call event')
      const results = events.filter((event) => event.type === 'tool/result')
      const callId = toolCallIdOf(bashCall)
      const bashResult = results.find((event) => toolCallIdOf(event) === callId) || results[0]
      assert.ok(bashResult, 'the model tool call must produce a real session tool/result event')
      assert.ok(bashResult.data && bashResult.data.message && bashResult.data.message.isError !== true &&
        bashResult.data.error == null,
        'the successful bash step following the decision must not be reported as a tool error; got: ' +
        toolResultBody(bashResult).slice(0, 400))
    },
  })
  assert.ok(runA && Array.isArray(runA.requests) && runA.requests.length >= 1, 'stage A must return the recorded requests')

  const failuresAfterSuccess = service.snapshot().counters[failureKey]
  assert.equal(failuresAfterSuccess, failuresBeforeSuccess,
    'a successful bash step must not be counted as a failure (' + failuresBeforeSuccess + ' -> ' + failuresAfterSuccess + ')')

  // Accept and lock the final solution through the real service.
  const high = bestCandidate(config, taskId + '-high')
  const accepted = service.submitCandidate(taskId, high)
  assert.equal(accepted.decision.needsOptimization, false, 'a threshold-satisfying candidate must stop optimization')
  assert.equal(accepted.decision.action, 'accept', 'a threshold-satisfying candidate must be accepted')
  const locked = service.finalize(taskId)
  assert.equal(locked.finalized, true, 'the accepted solution must lock')
  assert.equal(taskStatus(service, taskId), 'accepted', 'the accepted state must be readable after finalize')

  // Stage B: once the task is accepted, a fresh real Agent turn must not see
  // the stale optimization directive. This rules out a static prompt.
  const runB = await runTask({
    prompt: stagePrompt(['推进当前步骤。', '按计划完成。', '给出当前结果。', '继续。'], directive),
    responses: ['最终解已确定。'],
    before(agent) {
      const state = service.getTaskState(taskId)
      assert.ok(state && state.status === 'accepted', 'accepted state must be visible to the session')
    },
    after(agent, {requests}) {
      assert.ok(requests.length >= 1, 'stage B must make a model request')
      const allText = requests.flatMap((request) => requestTexts(request)).join('\n')
      assert.ok(!allText.includes(directive),
        'after acceptance the optimization instruction must disappear from the model-visible context; ' +
        'stale instruction found in: ' + allText.slice(0, 1200))
    },
  })
  assert.ok(runB && runB.requests.length >= 1, 'stage B must return the recorded requests')

  // Keep a task in an optimization-requested state so an implementation that
  // attributes failures to the active evaluation task can count them too.
  const failTaskId = 'integration-failure-' + tag
  let failInit = service.submitCandidate(failTaskId, worstCandidate(config, failTaskId + '-low'))
  let failCount = service.getTaskState(failTaskId).candidateCount
  while (failInit.decision.action === 'collect' && failCount < config.minCandidatesBeforeDecision) {
    failInit = service.submitCandidate(failTaskId, worstCandidate(config, failTaskId + '-low-' + (failCount + 1)))
    failCount = service.getTaskState(failTaskId).candidateCount
  }
  assert.equal(failInit.decision.needsOptimization, true,
    'the failure-statistics stage needs an active optimization request')

  // Stage C: a genuinely failing command (non-zero exit) must feed the service
  // failure statistics. Native bash reports the non-zero exit in the result
  // body; the host does not fabricate isError for it, so the check must judge
  // failure from the actual tool/result and verify the service's observation.
  const baselineFailures = service.snapshot().counters[failureKey]
  const failureCommand = 'exit 7'
  const runC = await runTask({
    prompt: '执行一次真实失败的工具步骤并记录结果。',
    responses: [
      {tool: 'bash', arguments: {command: failureCommand, description: 'Exercise a genuine failing executor step'}},
      '工具调用已返回。',
    ],
    before(agent) {
      assertNativeBashContract(assert, ctx, agent)
      assert.ok(service.snapshot(), 'snapshot must be readable before the failing turn')
    },
    after(agent, {events}) {
      const calls = events.filter((event) => event.type === 'tool/call')
      const failedCall = calls.find((event) => {
        if (!event.data || event.data.name !== 'bash') return false
        try {
          const args = JSON.parse(event.data.arguments)
          return typeof args.command === 'string' && args.command.includes(failureCommand)
        } catch {
          return false
        }
      })
      assert.ok(failedCall, 'the failing turn must issue the deterministic bash call')
      const callId = toolCallIdOf(failedCall)
      const results = events.filter((event) => event.type === 'tool/result')
      const failedResult = results.find((event) => toolCallIdOf(event) === callId)
      assert.ok(failedResult, 'the failing bash call must produce a real session tool/result event')
      const body = toolResultBody(failedResult)
      assert.match(body, /\[exit code: 7\]/,
        'the failing bash step must be reported by the real host as a non-zero exit in the result body; got: ' + body.slice(0, 400))
      assert.ok(failedResult.data.message && failedResult.data.message.isError !== true,
        'this counterexample is a real failing command, not a tool-argument or infrastructure error: ' + body.slice(0, 400))
    },
  })
  assert.ok(runC && runC.events.length > 0, 'stage C must return recorded session events')

  const afterCounters = service.snapshot().counters
  assert.ok(afterCounters[failureKey] > baselineFailures,
    'a genuine failed tool step (non-zero exit reported in the result body) must increase the failure counter (' +
    baselineFailures + ' -> ' + afterCounters[failureKey] + '); counting only isError/error misses real DSH command failures')
}