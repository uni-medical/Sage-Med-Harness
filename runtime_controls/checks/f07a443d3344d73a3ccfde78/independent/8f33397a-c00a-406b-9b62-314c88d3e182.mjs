// LOCKED: false
// Independent acceptance for the evaluationFeedback Entry derived from Motzfeldt et al. (arXiv:2509.05378),
// "Code Like Humans". The paper's section-5/6 analysis is an offline, filtered-setting evaluation of a
// four-stage coding pipeline, plus chapter-level recall@k, candidate-set sweeps and a thinking-vs-structured
// decoding comparison. This Entry declares itself as a pure offline evaluation extension (no AgentFactory
// replacement), so the acceptance verifies: (1) the installed plugin registers its uniquely prefixed service
// on the real host; (2) the deterministic metric mechanisms respond to changed inputs (per-stage filtered
// micro/macro F1/EMR/gain, chapter recall@k with default k=25 and bottleneck localisation, C=P∪R_K candidate
// sets with negative-count/context-richness sweeps, thinking vs structured decoding); (3) real Session
// step events feed the collector; (4) the collected evaluation state changes the real model-visible system
// prompt; (5) in a real Agent turn, state entered through the real service changes the request context.
// No plugin source is imported and no fake ctx is constructed.

const SERVICE_CANDIDATES = [
  'clh-eval:service',
  'evaluationFeedback:clh-eval',
  'evaluationFeedback:service',
  'evaluationFeedback',
]

function resolveService(ctx) {
  for (const name of SERVICE_CANDIDATES) {
    const value = ctx.reflect.get(name)
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function approx(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label} must be a number, got ${typeof actual}`)
  assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: expected ${expected}, got ${actual}`)
}

function assemblyText(assembly) {
  assert.ok(assembly && Array.isArray(assembly.sections), 'systemPrompt.assemble must return sections')
  return assembly.sections.map((s) => s.text).join('\n')
}

async function settle(ms = 25) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

// Only the text blocks of a single request are inspected: requests keep raw DSH messages with metadata,
// so the whole object is never scanned as a string and cross-request history is not counted.
function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}

function firstRequestText(assert, requests) {
  assert.ok(Array.isArray(requests) && requests.length > 0, 'runTask must return real model requests')
  const first = requests[0]
  assert.ok(first && Array.isArray(first.messages), 'requests[0].messages must exist')
  return first.messages.map(messageText).join('\n')
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'evaluationFeedback', 'this Entry is an evaluationFeedback extension')

  const svc = resolveService(ctx)
  assert.ok(
    svc,
    `evaluationFeedback service must be registered on the host under a unique prefix (tried ${SERVICE_CANDIDATES.join(', ')})`,
  )
  for (const method of [
    'evaluateStages',
    'chapterRecallAtK',
    'findRetrievalBottlenecks',
    'buildCandidateSet',
    'sweepNegativeCount',
    'contextRichnessAblation',
    'compareDecodingModes',
    'record',
    'snapshot',
    'reset',
  ]) {
    assert.equal(typeof svc[method], 'function', `service.${method} must be callable`)
  }

  // Mechanism 1: filtered-setting per-stage evaluation with progressive gains.
  // Independent arithmetic:
  //   stage evidence: {gold:[I10,E11.9], pred:[I10]} -> tp=1, fn=2 -> P=1, R=1/3 -> microF1=0.5
  //                   per-label: I10=1, E11.9=0, J44.9=0 -> macroF1=1/3
  //   stage validator: adds an exact record -> tp=2, fn=1 -> P=1, R=2/3 -> microF1=0.8, gain=0.3,
  //                   EMR=1/2, per-label macroF1=(1+1+0)/3=2/3
  const stages = svc.evaluateStages([
    {
      name: 'evidence-extractor',
      records: [
        { gold: ['I10', 'E11.9'], pred: ['I10'] },
        { gold: ['J44.9'], pred: [] },
      ],
    },
    {
      name: 'tabular-validator',
      records: [
        { gold: ['I10', 'E11.9'], pred: ['I10', 'E11.9'] },
        { gold: ['J44.9'], pred: [] },
      ],
    },
  ])
  assert.equal(stages.length, 2)
  assert.equal(stages[0].name, 'evidence-extractor')
  assert.equal(stages[0].microF1Gain, null, 'first stage has no predecessor gain')
  approx(assert, stages[0].microF1, 0.5, 'stage1 microF1')
  approx(assert, stages[0].macroF1, 1 / 3, 'stage1 macroF1')
  approx(assert, stages[0].emr, 0, 'stage1 EMR')
  approx(assert, stages[1].microF1, 0.8, 'stage2 microF1')
  approx(assert, stages[1].macroF1, 2 / 3, 'stage2 macroF1')
  approx(assert, stages[1].emr, 0.5, 'stage2 EMR')
  approx(assert, stages[1].microF1Gain, 0.8 - 0.5, 'stage2 gain over stage1')

  // Mechanism 2: chapter-level recall@k, default k=25, and retrieval-bottleneck localisation.
  const retrieved = [
    ...Array.from({ length: 25 }, (_, i) => `filler-${i}`),
    'R1', 'R2', 'filler-25', 'filler-26', 'filler-27',
  ]
  const items = [{ chapter: 'J00-J99', retrieved, relevant: ['R1', 'R2'] }]
  assert.equal(svc.chapterRecallAtK(items)['J00-J99'], 0, 'default k=25 must truncate R1/R2 at rank 26-27')
  approx(assert, svc.chapterRecallAtK(items, 26)['J00-J99'], 0.5, 'recall@26')
  assert.equal(svc.chapterRecallAtK(items, 30)['J00-J99'], 1, 'recall@30 sees both relevant terms')
  assert.throws(() => svc.chapterRecallAtK(items, -1), TypeError, 'negative k must be rejected')

  const bottlenecks = svc.findRetrievalBottlenecks(
    { J: 0.5, C: 0.2, F: 0.9 },
    { J: 0.9, C: 0.8, F: 0.95 },
  )
  assert.equal(bottlenecks.length, 2, 'F00-F99 gap 0.05 is below the default 0.1 margin')
  assert.equal(bottlenecks[0].chapter, 'C', 'largest expert/agent gap must come first')
  approx(assert, bottlenecks[0].gap, 0.6, 'C gap')
  assert.equal(bottlenecks[1].chapter, 'J')
  const narrow = svc.findRetrievalBottlenecks(
    { J: 0.5, C: 0.2, F: 0.9 },
    { J: 0.9, C: 0.8, F: 0.95 },
    0.55,
  )
  assert.deepEqual(narrow.map((b) => b.chapter), ['C'], 'margin must change the bottleneck set')

  // Mechanism 3a: candidate set C = P ∪ R_K, hard negatives exclude positives and are capped at K*|P|.
  const cand = svc.buildCandidateSet(['P1', 'P2'], ['P1', 'N1', 'N2', 'N3', 'N4', 'N5'], 2)
  assert.deepEqual([...cand.positives].sort(), ['P1', 'P2'])
  assert.deepEqual([...cand.negatives].sort(), ['N1', 'N2', 'N3', 'N4'])
  assert.equal(cand.size, 6, 'candidate size must be |P| + |R_K|')
  const candZero = svc.buildCandidateSet(['P1'], ['N1'], 0)
  assert.equal(candZero.negatives.length, 0, 'K=0 yields no negatives')
  assert.equal(candZero.size, 1)
  assert.throws(() => svc.buildCandidateSet('P1', [], 1), TypeError, 'non-array positives must be rejected')

  // Mechanism 3b: negative-count sweep over a fixed candidate set: more hard negatives lower precision/F1.
  // k=0/1 predict only positives -> F1=1; k=2 predicts P1+N1+N2 -> tp=1, fp=2 -> P=1/3, R=1 -> F1=0.5
  const sweep = svc.sweepNegativeCount(
    ['P1'],
    ['N1', 'N2', 'N3'],
    (candidate) => (candidate.size <= 2 ? candidate.positives.slice() : candidate.positives.concat(candidate.negatives)),
    [0, 1, 2],
  )
  assert.equal(sweep.length, 3)
  approx(assert, sweep[0].microF1, 1, 'sweep k=0 F1')
  approx(assert, sweep[2].microF1, 0.5, 'sweep k=2 F1')
  assert.equal(sweep[2].candidateSize, 3)
  assert.ok(sweep[2].microF1 < sweep[0].microF1, 'performance curve must decline with more negatives')

  // Mechanism 3c: context richness ablation (code -> short description -> chapter guidelines).
  const ablation = svc.contextRichnessAblation([
    { level: 'code-only', records: [{ gold: ['I10'], pred: [] }] },
    { level: 'short-description', records: [{ gold: ['I10'], pred: ['I10'] }] },
    { level: 'chapter-guidelines', records: [{ gold: ['I10'], pred: ['I10'] }] },
  ])
  assert.deepEqual(ablation.map((a) => a.level), ['code-only', 'short-description', 'chapter-guidelines'])
  approx(assert, ablation[0].microF1, 0, 'code-only F1')
  approx(assert, ablation[1].microF1, 1, 'description F1')
  assert.ok(
    ablation[2].microF1 >= ablation[1].microF1,
    'adding chapter guidelines must not lower F1 in the declared curve',
  )

  // Mechanism 3d: thinking vs regex-constrained structured decoding, direction-preserving.
  const decoding = svc.compareDecodingModes(
    [{ gold: ['I10'], pred: ['I10'] }],
    [{ gold: ['I10'], pred: [] }],
  )
  approx(assert, decoding.thinking.microF1, 1, 'thinking F1')
  approx(assert, decoding.structured.microF1, 0, 'structured F1')
  approx(assert, decoding.microF1Delta, 1, 'thinking delta')
  const reversed = svc.compareDecodingModes(
    [{ gold: ['I10'], pred: [] }],
    [{ gold: ['I10'], pred: ['I10'] }],
  )
  approx(assert, reversed.microF1Delta, -1, 'delta must change sign when thinking underperforms')

  // Mechanism 4: real Session event flow feeds the collector, and collected state is visible in the
  // real assembled system prompt (the model-visible feedback channel).
  svc.reset()
  const beforeText = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.ok(!beforeText.includes('evidence-extractor'), 'no stage summary may appear before any evaluation event')

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  session.append('turn/start', { turn: 0 })
  session.append('step/start', { turn: 0, step: 0 })
  session.append('step/end', {
    turn: 0,
    step: 0,
    stage: 'evidence-extractor',
    gold: ['I10', 'E11.9'],
    pred: ['I10'],
  })
  session.append('step/end', { turn: 0, step: 1 })
  session.append('step/end', {
    turn: 0,
    step: 2,
    stage: 'code-reconciler',
    gold: ['I10', 'E11.9'],
    pred: ['I10', 'E11.9'],
  })
  await settle()

  const snap = svc.snapshot()
  const names = snap.map((s) => s.name)
  assert.ok(names.includes('evidence-extractor'), 'step/end events must reach the collector')
  assert.ok(names.includes('code-reconciler'), 'later pipeline stages must be collected as separate stages')
  assert.ok(!names.includes('undefined'), 'a step/end without evaluation data must not be recorded')

  const collected = svc.evaluateStages(snap)
  const evidence = collected.find((s) => s.name === 'evidence-extractor')
  const reconciler = collected.find((s) => s.name === 'code-reconciler')
  approx(assert, evidence.records ?? evidence.recordCount, 1, 'evidence stage record count')
  approx(assert, evidence.microF1, 2 / 3, 'evidence stage F1 from real events')
  approx(assert, reconciler.microF1, 1, 'reconciler stage F1 from real events')

  const afterText = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.notEqual(afterText, beforeText, 'collected evaluation state must change the assembled prompt')
  assert.match(afterText, /evidence-extractor/, 'prompt must expose the collected evidence stage')
  assert.match(afterText, /code-reconciler/, 'prompt must expose the collected reconciler stage')

  // A newly recorded stage must change the prompt again (input change -> output change).
  svc.record('index-navigator', ['Z00.00'], [])
  const grownText = assemblyText(await ctx.systemPrompt.assemble({}))
  assert.match(grownText, /index-navigator/, 'service.record must feed the same summary channel')
  assert.notEqual(grownText, afterText)
  return undefined
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'evaluationFeedback')
  const svc = resolveService(ctx)
  assert.ok(svc, 'the evaluationFeedback service must be registered in the fresh integration profile')
  assert.equal(typeof svc.record, 'function')
  assert.equal(typeof svc.snapshot, 'function')
  assert.equal(typeof svc.evaluateStages, 'function')

  let seeded = false
  const turnOne = await runTask({
    prompt: 'Summarize the current offline stage evaluation state for the coding pipeline.',
    responses: ['The current offline stage evaluation state is summarized.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object', 'runTask must pass the real Agent to before()')
      svc.reset()
      svc.record('evidence-extractor', ['I10', 'E11.9'], ['I10'])
      seeded = true
    },
    after(agent, result) {
      assert.ok(seeded, 'before() must have seeded the real service')
      assert.ok(agent && typeof agent === 'object', 'after() must receive the real Agent')
      assert.ok(Array.isArray(result.requests) && result.requests.length > 0, 'the turn must issue model requests')
      assert.ok(
        Array.isArray(result.events) && result.events.some((e) => e.type === 'step/end'),
        'a real Agent turn must emit step/end events',
      )
      const names = svc.snapshot().map((s) => s.name)
      assert.ok(names.includes('evidence-extractor'), 'real service state must survive the Agent turn')
    },
  })

  const text1 = firstRequestText(assert, turnOne.requests)
  assert.match(text1, /evidence-extractor/, 'service state must reach the model-visible system prompt')
  assert.ok(!text1.includes('code-reconciler'), 'a not-yet-recorded stage must not be reported')
  const occurrences = text1.split('evidence-extractor').length - 1
  assert.ok(occurrences >= 1, 'the stage summary must appear in the request body')
  assert.ok(occurrences <= 2, 'the same stage must not be injected repeatedly into one request')

  const turnTwo = await runTask({
    prompt: 'Recheck the evaluation state after the reconciler stage was recorded.',
    responses: ['The reconciler stage is now reflected.'],
    before(agent) {
      assert.ok(agent && typeof agent === 'object')
      svc.record('code-reconciler', ['I10', 'E11.9'], ['I10', 'E11.9'])
    },
    after(agent, result) {
      assert.ok(Array.isArray(result.events) && result.events.some((e) => e.type === 'step/end'))
    },
  })

  const text2 = firstRequestText(assert, turnTwo.requests)
  assert.match(text2, /code-reconciler/, 'the newly recorded stage must reach the next real request')
  assert.ok(text2 !== text1, 'changed evaluation state must change the model-visible context')
  assert.ok(
    text2.includes('evidence-extractor') && text2.includes('code-reconciler'),
    'the accumulated per-stage summary must keep earlier stages',
  )

  const collected = svc.evaluateStages(svc.snapshot())
  const evidence = collected.find((s) => s.name === 'evidence-extractor')
  const reconciler = collected.find((s) => s.name === 'code-reconciler')
  approx(assert, evidence.microF1, 2 / 3, 'evidence stage F1 after the real turns')
  approx(assert, reconciler.microF1, 1, 'reconciler stage F1 after the real turns')
  return undefined
}