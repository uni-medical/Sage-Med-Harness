// LOCKED: true
// Independent acceptance check for the DeepEvidence offline evaluation-feedback
// extension Entry dsh-plugin:user/added/090ef2899c6c0ff09fdfde8f.
//
// This file deliberately re-derives expectations from the paper contract and the
// real DSH public interfaces. It does not import the plugin source, the plugin's
// self-tests, or any historical check. The only non-test module loaded by the
// runtime is the installed Entry itself, through ctx.reflect.get().

const SERVICE_NAME = 'deepevidenceEvalService'
const ROLE = 'evaluationFeedback'

function asText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function resultIsFailure(record) {
  const data = record && record.data
  return Boolean(data && (data.error !== undefined && data.error !== null
    || (data.message && data.message.isError === true)))
}

function resultText(record) {
  return asText(record && record.data && record.data.message && record.data.message.content)
}

function argumentKey(value) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

// Independent signed-path enumeration for the acceptance graph. This is written
// from the paper's definition (product of signed edge weights over simple paths)
// and intentionally walks both directions of every association.
function independentPathProducts(edges, from, endpoints) {
  const adjacency = new Map()
  const add = (a, b, weight) => {
    if (!adjacency.has(a)) adjacency.set(a, [])
    adjacency.get(a).push({ to: b, weight })
  }
  for (const edge of edges) {
    const weight = edge.weight === -1 ? -1 : 1
    add(edge.from, edge.to, weight)
    add(edge.to, edge.from, weight)
  }
  const targets = new Set(endpoints)
  const products = []
  const visited = new Set([from])
  const walk = (node, product) => {
    if (node !== from && targets.has(node)) {
      products.push(product)
      return
    }
    for (const next of adjacency.get(node) || []) {
      if (visited.has(next.to)) continue
      visited.add(next.to)
      walk(next.to, product * next.weight)
      visited.delete(next.to)
    }
  }
  walk(from, 1)
  return products
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, ROLE, 'check must run for the evaluationFeedback role')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'deepevidenceEvalService must be provided by the installed Entry')
  for (const method of [
    'record',
    'summary',
    'allEvents',
    'filterBenchmarkItems',
    'stripAbstracts',
    'computeTargetGains',
    'correctTargets',
    'buildNumericOptions',
    'evidenceGapTruth',
    'gapDetectionRate',
    'topKRecall',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a real function`)
  }

  const failures = []
  const check = (name, fn) => {
    try {
      fn()
    } catch (error) {
      failures.push({ name, error: error && error.message ? error.message : String(error) })
    }
  }

  // ---------- Benchmark curation (HLE medicine/no images, LabBench sample) ----------
  const benchmarkItems = [
    { id: 'm1', subject: 'medicine', difficulty: 'hard', taskType: 'mcq', requiresImage: false, abstract: 'a1' },
    { id: 'm2', subject: 'medicine', difficulty: 'hard', taskType: 'mcq', requiresImage: true, abstract: 'a2' },
    { id: 'm3', subject: 'medicine', difficulty: 'easy', taskType: 'mcq', requiresImage: false, abstract: 'a3' },
    { id: 'm4', subject: 'biology', difficulty: 'hard', taskType: 'mcq', requiresImage: false, abstract: 'a4' },
  ]
  for (let i = 0; i < 12; i++) {
    benchmarkItems.push({
      id: `s${i}`,
      subject: 'medicine',
      difficulty: 'hard',
      taskType: 'mcq',
      requiresImage: i % 4 === 0,
      abstract: `s${i}`,
    })
  }

  check('benchmark filtering honours subject/difficulty/image policy', () => {
    const filtered = service.filterBenchmarkItems(benchmarkItems, {
      subject: 'medicine',
      difficulty: 'hard',
      requireImage: false,
    })
    assert.ok(filtered.length > 0, 'filter must return medicine/hard items')
    assert.ok(filtered.every((item) => item.subject === 'medicine'))
    assert.ok(filtered.every((item) => item.difficulty === 'hard'))
    assert.ok(filtered.every((item) => item.requiresImage === false))
    assert.ok(!filtered.some((item) => item.id === 'm2'), 'image-bearing item must be excluded')

    const images = service.filterBenchmarkItems(benchmarkItems, { subject: 'medicine', requireImage: true })
    assert.ok(images.length > 0)
    assert.ok(images.every((item) => item.requiresImage === true))
  })

  check('benchmark sampling is bounded and seed-deterministic', () => {
    const a = service.filterBenchmarkItems(benchmarkItems, { subject: 'medicine', difficulty: 'hard', limit: 5, seed: 1 })
    const b = service.filterBenchmarkItems(benchmarkItems, { subject: 'medicine', difficulty: 'hard', limit: 5, seed: 2 })
    const aAgain = service.filterBenchmarkItems(benchmarkItems, { subject: 'medicine', difficulty: 'hard', limit: 5, seed: 1 })
    assert.equal(a.length, 5)
    assert.equal(b.length, 5)
    assert.equal(new Set(a.map((item) => item.id)).size, 5)
    assert.deepEqual(a.map((item) => item.id), aAgain.map((item) => item.id))
    assert.ok(JSON.stringify(a.map((item) => item.id)) !== JSON.stringify(b.map((item) => item.id)),
      'different seeds must select/order the sample differently')
  })

  check('abstract stripping is non-mutating and supports a custom field', () => {
    const original = [{ id: 'x', abstract: 'secret', summary: 'visible', value: 1 }]
    const stripped = service.stripAbstracts(original)
    assert.ok(!('abstract' in stripped[0]))
    assert.equal(stripped[0].summary, 'visible')
    assert.equal(stripped[0].value, 1)
    assert.equal(original[0].abstract, 'secret', 'input items must not be mutated')
    assert.ok(stripped[0] !== original[0])

    const custom = service.stripAbstracts([{ id: 'y', summary: 'remove-me', abstract: 'keep-me' }], 'summary')
    assert.equal(custom[0].summary, undefined)
    assert.equal(custom[0].abstract, 'keep-me')
  })

  // ---------- Topological gain ----------
  // 15 nodes => the paper's top-10% cut is ceil(15 * 0.1) = 2 nodes.
  // Y has five leaves, so it is in the two-node centrality set; W has three
  // short branches and is not. Both Y and W have exactly three simple signed
  // paths to D: +1, -1, +1, i.e. average polarity 1/3 (positive but <= 0.5).
  // Therefore Y must be Gain 2 only because of centrality, while W must be Gain 1.
  const nodes = [
    'D', 'Y', 'M', 'N', 'W', 'P', 'Q', 'TNF', 'IL10', 'RPL13',
    'L1', 'L2', 'L3', 'L4', 'L5',
  ]
  const edges = [
    { from: 'Y', to: 'D', weight: 1 },
    { from: 'Y', to: 'M', weight: 1 },
    { from: 'M', to: 'D', weight: 1 },
    { from: 'Y', to: 'N', weight: -1 },
    { from: 'N', to: 'D', weight: 1 },
    { from: 'D', to: 'TNF', weight: 1 },
    { from: 'D', to: 'IL10', weight: -1 },
    { from: 'D', to: 'RPL13', weight: 1 },
    { from: 'W', to: 'D', weight: 1 },
    { from: 'W', to: 'P', weight: -1 },
    { from: 'P', to: 'D', weight: 1 },
    { from: 'W', to: 'Q', weight: 1 },
    { from: 'Q', to: 'D', weight: 1 },
    ...['L1', 'L2', 'L3', 'L4', 'L5'].map((leaf) => ({ from: 'Y', to: leaf, weight: 1 })),
  ]
  const endpoints = ['D']

  check('signed simple paths are enumerated independently and traverse both directions', () => {
    const yPaths = independentPathProducts(edges, 'Y', endpoints).sort((a, b) => a - b)
    const wPaths = independentPathProducts(edges, 'W', endpoints).sort((a, b) => a - b)
    assert.deepEqual(yPaths, [-1, 1, 1], 'Y must have three simple paths with products -1, 1, 1')
    assert.deepEqual(wPaths, [-1, 1, 1], 'W must have three simple paths with products -1, 1, 1')
    assert.equal(yPaths.reduce((a, b) => a + b, 0) / yPaths.length, 1 / 3)
    assert.equal(wPaths.reduce((a, b) => a + b, 0) / wPaths.length, 1 / 3)

    const reversedPositive = service.computeTargetGains({
      nodes: ['D', 'Z'],
      edges: [{ from: 'D', to: 'Z', weight: 1 }],
      endpoints: ['D'],
      candidates: ['Z'],
    })
    assert.equal(reversedPositive.get('Z'), 2,
      'an association recorded disease->gene must still yield a positive path for the gene')

    const reversedNegative = service.computeTargetGains({
      nodes: ['D', 'Z'],
      edges: [{ from: 'D', to: 'Z', weight: -1 }],
      endpoints: ['D'],
      candidates: ['Z'],
    })
    assert.equal(reversedNegative.get('Z'), 0)
  })

  check('gain applies polarity, centrality, and druggability rules from the paper', () => {
    const gains = service.computeTargetGains({
      nodes,
      edges,
      endpoints,
      candidates: ['TNF', 'IL10', 'RPL13', 'Y', 'W'],
    })
    assert.equal(gains.get('TNF'), 2, 'polarity 1 (>0.5) must be Gain 2')
    assert.equal(gains.get('IL10'), 0, 'negative polarity must be Gain 0')
    assert.equal(gains.get('RPL13'), 0, 'non-druggable ribosomal protein must be Gain 0')
    assert.equal(gains.get('Y'), 2, 'positive polarity in the top-10% centrality set must be Gain 2')
    assert.equal(gains.get('W'), 1, 'positive but below-0.5 polarity outside the centrality set must be Gain 1')
    assert.deepEqual(service.correctTargets(gains), ['TNF', 'Y'])
  })

  check('gain rejects malformed graph input', () => {
    assert.throws(() => service.computeTargetGains({
      nodes: 'nope',
      edges,
      endpoints,
      candidates: ['TNF'],
    }), TypeError)
    assert.throws(() => service.computeTargetGains({
      nodes,
      edges,
      endpoints,
      candidates: [42],
    }), TypeError)
  })

  // ---------- Numeric sample-size options (four distractors + one truth) ----------
  check('numeric distractors honour ratio bounds, rounding, uniqueness, and answer letter', () => {
    const built = service.buildNumericOptions(268, { count: 4, seed: 9 })
    assert.equal(built.options.length, 5, 'four distractors plus the true value must produce five options')
    assert.ok(/^[A-E]$/.test(built.answer), 'answer must be an option letter')
    const answerOption = built.options.find((option) => option.letter === built.answer)
    assert.ok(answerOption, 'answer letter must identify a real option')
    assert.equal(answerOption.value, 268)
    assert.equal(new Set(built.options.map((option) => option.value)).size, 5)
    for (const option of built.options) {
      assert.ok(Number.isInteger(option.value), 'every option value must be an integer')
      if (option.letter === built.answer) continue
      assert.notEqual(option.value, 268, 'distractors must not equal the true value')
      const ratio = option.value / 268
      assert.ok(ratio >= 0.25 - 1e-12 && ratio <= 4 + 1e-12,
        `distractor ${option.value} is outside the configured 0.25x-4x perturbation range`)
    }

    const again = service.buildNumericOptions(268, { count: 4, seed: 9 })
    assert.deepEqual(again, built, 'the same seed must reproduce the same options and answer')

    const answerPositions = new Set()
    for (let seed = 1; seed <= 8; seed++) {
      answerPositions.add(service.buildNumericOptions(268, { count: 4, seed }).answer)
    }
    assert.ok(answerPositions.size > 1, 'the answer letter must vary with the seed')

    const bounded = service.buildNumericOptions(268, { count: 4, seed: 4, min: 100, max: 500 })
    assert.ok(bounded.options.every((option) => option.value >= 100 && option.value <= 500))
    assert.equal(bounded.options.find((option) => option.letter === bounded.answer).value, 268)

    const boundary = service.buildNumericOptions(1, { count: 4, seed: 3 })
    assert.ok(boundary.options.length >= 2)
    assert.equal(new Set(boundary.options.map((option) => option.value)).size, boundary.options.length)
    assert.equal(boundary.options.find((option) => option.letter === boundary.answer).value, 1)
    assert.ok(boundary.options.every((option) => option.value >= 1))

    assert.throws(() => service.buildNumericOptions(0), TypeError)
    assert.throws(() => service.buildNumericOptions(10, { minRatio: 0 }), TypeError)
    assert.throws(() => service.buildNumericOptions(10, { count: 0 }), TypeError)
  })

  // ---------- Evidence-gap metrics (set difference + top-30 boundary) ----------
  check('evidence-gap truth is a deduplicated set difference', () => {
    assert.deepEqual(service.evidenceGapTruth(['p1', 'p2', 'p1'], ['p2']), ['p1'])
    assert.deepEqual(service.evidenceGapTruth(['p1', 'p2'], ['p2', 'p1']), [])
    assert.deepEqual(service.evidenceGapTruth([1, '1', 2], ['2']), ['1'])
    assert.deepEqual(service.evidenceGapTruth([], []), [])
    assert.throws(() => service.evidenceGapTruth('nope', []), TypeError)
    assert.throws(() => service.evidenceGapTruth([], null), TypeError)
  })

  check('gap detection and recall use exactly the top 30 predictions', () => {
    const truth = Array.from({ length: 31 }, (_, i) => `t${i}`)

    const first30 = truth.slice(0, 30)
    assert.equal(service.gapDetectionRate(first30, truth), 1)
    assert.equal(service.topKRecall(first30, truth, 30), 30 / 31)

    const only31st = [...Array(30).fill('noise'), 't30']
    assert.equal(service.gapDetectionRate(only31st, truth), 0, 'the 31st prediction must be outside the top-30 window')
    assert.equal(service.topKRecall(only31st, truth, 30), 0)

    const hitAt30 = [...Array(29).fill('noise'), 't0']
    assert.equal(service.gapDetectionRate(hitAt30, truth), 1)
    assert.equal(service.topKRecall(hitAt30, truth, 30), 1 / 31)

    assert.equal(service.topKRecall(['t0', 't0'], ['t0'], 30), 1, 'duplicate predictions must count once')
    assert.equal(service.topKRecall([], []), 0)
    assert.equal(service.gapDetectionRate([], []), 0)
    assert.throws(() => service.gapDetectionRate('nope', []), TypeError)
    assert.throws(() => service.topKRecall([], [], 0), TypeError)
  })

  // ---------- Real session/event observation ----------
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const resultMessage = (callId, text, failed) => ({
    id: `result-${callId}`,
    role: 'tool',
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'text', text }],
    isError: failed,
  })
  const duplicateArguments = '{"command":"printf same","description":"record a successful probe"}'
  await session.append('tool/call', {
    turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: duplicateArguments,
  })
  await session.append('tool/call', {
    turn: 1, step: 2, callId: 'call-2', name: 'bash', arguments: duplicateArguments,
  })
  await session.append('tool/call', {
    turn: 1, step: 3, callId: 'call-3', name: 'read',
    arguments: '{"file_path":"__dsh_acceptance_missing__/feedback.txt"}',
  })
  await session.append('tool/result', {
    turn: 1, step: 1, message: resultMessage('call-1', 'same', false),
  }, { surfaceOp: 'append' })
  await session.append('tool/result', {
    turn: 1, step: 2, message: resultMessage('call-2', 'same', false),
  }, { surfaceOp: 'append' })
  await session.append('tool/result', {
    turn: 1, step: 3,
    message: resultMessage('call-3', 'Error: ENOENT: no such file or directory', true),
    error: { name: 'ToolExecutionError', code: 'ENOENT' },
  }, { surfaceOp: 'append' })

  const summary = service.summary(session.id)
  assert.deepEqual(summary, { toolCalls: 3, failed: 1, repeated: 1 },
    'real session records must produce exact call/failure/repeat feedback')

  const recorded = service.allEvents().filter((entry) => entry.sessionId === session.id)
  assert.equal(recorded.filter((entry) => entry.event.type === 'tool/call').length, 3)
  assert.equal(recorded.filter((entry) => entry.event.type === 'tool/result').length, 3)
  assert.equal(recorded.filter((entry) => resultIsFailure(entry.event)).length, 1,
    'a failed result carrying both data.error and message.isError must be counted once')

  const isolated = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  await isolated.append('tool/call', {
    turn: 1, step: 1, callId: 'call-9', name: 'bash', arguments: '{"command":"printf isolated"}',
  })
  assert.deepEqual(service.summary(isolated.id), { toolCalls: 1, failed: 0, repeated: 0 })
  assert.deepEqual(service.summary(session.id), { toolCalls: 3, failed: 1, repeated: 1 },
    'another session must not leak into this session feedback')
  assert.deepEqual(service.summary('missing-session-id'), { toolCalls: 0, failed: 0, repeated: 0 })

  assert.deepEqual(failures, [], `runtime assertions failed: ${JSON.stringify(failures, null, 2)}`)
}

export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, ROLE, 'check must run for the evaluationFeedback role')
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the real runTask driver')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'deepevidenceEvalService must be available in the fresh profile')

  // The service-generated answer letter must reach the model-visible input; this
  // is the observable context effect of this evaluation-feedback extension.
  const built = service.buildNumericOptions(268, { count: 4, seed: 11 })
  const answerOption = built.options.find((option) => option.letter === built.answer)
  assert.equal(answerOption.value, 268)
  const marker = `FEEDBACK-ANSWER-${built.answer}-7F3A`
  const optionList = built.options.map((option) => `${option.letter}. ${option.value}`).join('; ')
  const prompt = [
    'Independent acceptance probe for the DeepEvidence offline evaluation-feedback extension.',
    `Trial question: a study enrolled 268 participants. Which option matches the enrolled sample size? ${optionList}`,
    `Required service marker: ${marker}`,
    'Perform exactly these tool steps:',
    '1. call bash with command "printf feedback-ok" and description "record a successful feedback probe".',
    '2. repeat the exact same bash call once.',
    '3. call bash with command "printf feedback-other" and description "record a second distinct probe".',
    '4. call read for the relative path "__dsh_acceptance_missing__/feedback.txt".',
    'Then reply exactly DONE.',
  ].join('\n')

  const duplicateArguments = {
    command: 'printf feedback-ok',
    description: 'record a successful feedback probe',
  }
  const responses = [
    { tool: 'bash', arguments: duplicateArguments },
    { tool: 'bash', arguments: duplicateArguments },
    { tool: 'bash', arguments: { command: 'printf feedback-other', description: 'record a second distinct probe' } },
    { tool: 'read', arguments: { file_path: '__dsh_acceptance_missing__/feedback.txt' } },
    'DONE',
  ]

  let baseline
  const result = await runTask({
    prompt,
    responses,
    before(agent) {
      assert.equal(typeof agent.session.id, 'string')
      baseline = service.summary(agent.session.id)
      assert.deepEqual(baseline, { toolCalls: 0, failed: 0, repeated: 0 },
        'a fresh session must start with empty tool feedback')

      // Verify the tool contracts used by the scripted calls, so a failure cannot
      // be blamed on invalid arguments invented by the check.
      const definitions = ctx.tools.definitions(agent)
      const bash = definitions.find((definition) => definition.name === 'bash')
      const read = definitions.find((definition) => definition.name === 'read')
      assert.ok(bash, 'the real bash tool must be exposed')
      assert.ok(read, 'the real read tool must be exposed')
      const bashRequired = bash.parameters && bash.parameters.required
      const readRequired = read.parameters && read.parameters.required
      assert.ok(Array.isArray(bashRequired) && bashRequired.includes('command') && bashRequired.includes('description'),
        'bash requires command and description in the real DSH profile')
      assert.ok(Array.isArray(readRequired) && readRequired.includes('file_path'),
        'read requires file_path in the real DSH profile')
      assert.equal(bash.parameters.properties.command.type, 'string')
      assert.equal(bash.parameters.properties.description.type, 'string')
      assert.equal(read.parameters.properties.file_path.type, 'string')
    },
    after(agent, { requests, events }) {
      const calls = events.filter((event) => event.type === 'tool/call')
      const results = events.filter((event) => event.type === 'tool/result')
      assert.equal(calls.length, 4, 'exactly four tool calls must be recorded')
      assert.equal(results.length, 4, 'exactly four tool results must be recorded')
      assert.deepEqual(calls.map((call) => call.data.name).sort(), ['bash', 'bash', 'bash', 'read'])

      const readCall = calls.find((call) => call.data.name === 'read')
      assert.ok(readCall, 'the missing-file read call must be recorded')
      const readResult = results.find((record) => record.data.message && record.data.message.toolCallId === readCall.data.callId)
      assert.ok(readResult, 'the read call must receive a result')
      assert.equal(resultIsFailure(readResult), true, 'the missing-file read must produce a real failed tool result')
      assert.ok(readResult.data.error !== undefined && readResult.data.error !== null,
        'the real failed result must carry data.error')
      assert.equal(readResult.data.message.isError, true)
      const readErrorText = resultText(readResult)
      assert.ok(readErrorText.includes('feedback.txt'),
        `the failure must name the missing file, got: ${readErrorText.slice(0, 300)}`)
      assert.ok(/ENOENT|no such file|not exist|not found|cannot read|failed to read/i.test(readErrorText),
        `the failure must be a genuine missing-file error, got: ${readErrorText.slice(0, 300)}`)

      const successes = results.filter((record) => !resultIsFailure(record))
      const failures = results.filter((record) => resultIsFailure(record))
      assert.equal(successes.length, 3, 'exactly three tool calls must succeed')
      assert.equal(failures.length, 1, 'exactly one tool call must fail')
      assert.ok(successes.every((record) => record.data.message.isError === false))
      assert.ok(successes.every((record) => record.data.error === undefined || record.data.error === null))
      const successText = successes.map((record) => resultText(record)).join('\n')
      assert.equal((successText.match(/feedback-ok/g) || []).length, 2,
        'the two repeated successful probes must both really run')
      assert.equal((successText.match(/feedback-other/g) || []).length, 1,
        'the distinct successful probe must really run')

      // Independently count raw event data, then require the plugin feedback
      // summary to agree with it. Both repeated calls use identical JSON.
      const rawKeys = calls.map((call) => argumentKey(call.data.arguments))
      assert.equal(rawKeys.length - new Set(rawKeys).size, 1, 'exactly one duplicate raw argument pair must exist')
      const baselineSummary = baseline
      const expected = {
        toolCalls: calls.length,
        failed: failures.length,
        repeated: rawKeys.length - new Set(rawKeys).size,
      }
      assert.equal(expected.toolCalls, 4)
      assert.equal(expected.failed, 1)
      assert.equal(expected.repeated, 1)
      const feedback = service.summary(agent.session.id)
      assert.deepEqual(feedback, expected,
        'the service feedback must match independently counted real events')
      assert.deepEqual(feedback, { toolCalls: 4, failed: 1, repeated: 1 })
      assert.deepEqual(baselineSummary, { toolCalls: 0, failed: 0, repeated: 0 })
      assert.ok(feedback.toolCalls > baselineSummary.toolCalls)

      // Prove the extension observed this session, not some other session.
      const recorded = service.allEvents().filter((entry) => entry.sessionId === agent.session.id)
      assert.equal(recorded.filter((entry) => entry.event.type === 'tool/call').length, 4)
      assert.equal(recorded.filter((entry) => entry.event.type === 'tool/result').length, 4)

      // Prove the service-produced answer marker really reached model input.
      const modelText = requests
        .flatMap((request) => request.messages || [])
        .map((message) => asText(message.content))
        .join('\n')
      assert.ok(modelText.includes(marker),
        'the task input must contain the service-generated answer marker')
      assert.ok(modelText.includes(String(answerOption.value)),
        'the task input must contain the true numeric value')
    },
  })

  assert.ok(result, 'runTask must return a result')
  return result
}