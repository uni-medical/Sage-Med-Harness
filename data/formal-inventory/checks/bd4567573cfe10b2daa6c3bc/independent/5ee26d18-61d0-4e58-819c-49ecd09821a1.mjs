// LOCKED: false
/**
 * Independent acceptance checks for the GenoMAS context-memory plugin.
 *
 * Data: the real DSH profile context, the real registered
 * `genomasContextMemory` service, and a real Agent turn driven by deterministic
 * model responses.
 * Algorithm: exercise task-context recording, the planning/review/domain views,
 * code-memory reuse/revise/replace, and verify the rendered memory state is
 * present in a real assembled prompt and in the model-visible request.
 * No self-tests are imported and no DSH service is simulated.
 */

const CONTEXT_PREFIX = 'genomasContextMemory:'

function allText(messages) {
  return (messages || []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }).join('\n')
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get('genomasContextMemory')
  assert.ok(service && typeof service === 'object', 'plugin must register the genomasContextMemory service on the real profile context')
  for (const method of [
    'recordStep', 'recordReview', 'planningView', 'reviewView', 'domainView',
    'storeApprovedSnippet', 'retrieveSnippet', 'reviseSnippet', 'replaceSnippet',
    'stats', 'render',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`)
  }
  return service
}

function findContext(assembled, assert) {
  const entry = (assembled.contexts || []).find((context) => typeof context.name === 'string' && context.name.startsWith(CONTEXT_PREFIX))
  assert.ok(entry, `assembled prompt must contain a dynamically registered context named with the "${CONTEXT_PREFIX}" prefix`)
  assert.equal(typeof entry.text, 'string')
  return entry
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(entryId, 'entryId is available')
  assert.equal(role, 'contextMemory')

  const service = requireService(ctx, assert)

  // The plugin contributes both a conventions section and a dynamic context.
  const initialAssembly = await ctx.systemPrompt.assemble({})
  const initialContext = findContext(initialAssembly, assert)
  assert.ok(
    (initialAssembly.sections || []).some((section) => typeof section.name === 'string' && section.name.startsWith(CONTEXT_PREFIX)),
    'assembled prompt must contain the plugin conventions section with the unique prefix',
  )
  assert.equal(initialContext.text, service.render(), 'registered context text must render the live service store')

  // --- TaskContext recording: sequential indices, type/index/Action Unit/code/output/errors.
  const longCode = 'BEGIN_TOKEN\n' + '§'.repeat(14800) + '\nEND_TOKEN'
  const fullError = 'ERRTRACE_BEGIN ' + 'E'.repeat(360) + ' ERRTRACE_END'
  const step0 = service.recordStep({
    type: 'regular',
    actionUnit: 'load_geo',
    instruction: 'Load the GEO cohort DATA_INSTRUCTION_TOKEN',
    code: longCode,
    output: 'DATA_OUTPUT_TOKEN rows=128',
    errors: [fullError],
  })
  const step1 = service.recordStep({
    type: 'debug',
    actionUnit: 'load_debug',
    instruction: 'Debug the failed loader',
    code: 'DEBUG_CODE_TOKEN = 1',
    output: 'DEBUG_OUTPUT_TOKEN fixed=true',
    errors: ['DebugError: loader broken'],
  })
  assert.equal(step0.index, 0)
  assert.equal(step1.index, 1)
  assert.equal(step0.isDebugAttempt, false)
  assert.equal(step1.isDebugAttempt, true)
  assert.equal(step1.type, 'debug')

  // --- Planning view: complete history, char-budget code truncation with an
  // explicit mark, complete error traces.
  const planning = service.planningView()
  assert.equal(planning.mode, 'all')
  assert.equal(planning.stepCount, 2)
  const step0At = planning.text.indexOf('Step 0')
  const step1At = planning.text.indexOf('Step 1', step0At + 1)
  assert.ok(step0At >= 0 && step1At > step0At, 'planning view must contain both recorded steps in order')
  const step0Chunk = planning.text.slice(step0At, step1At)
  assert.ok(step0Chunk.includes('load_geo'), 'planning view must expose the step Action Unit')
  assert.ok(step0Chunk.includes('BEGIN_TOKEN'), 'planning view must keep the beginning of the code')
  assert.ok(!step0Chunk.includes('END_TOKEN'), 'planning view must bound the emitted code by the character budget')
  assert.match(step0Chunk, /truncat/i, 'truncated code must carry an explicit truncation mark')
  assert.ok(step0Chunk.includes(fullError), 'planning view must preserve the complete error trace')
  const omitted = planning.text.match(/(\d+)\s+chars?\s+omitted/i)
  assert.ok(omitted, 'truncation must report how many characters were omitted')
  const codeStart = step0Chunk.indexOf('BEGIN_TOKEN')
  const omittedInChunk = step0Chunk.search(/\d+\s+chars?\s+omitted/i)
  assert.ok(codeStart >= 0 && omittedInChunk > codeStart, 'truncated code must carry the reported omitted count next to it')
  const keptLength = step0Chunk.lastIndexOf('\n', omittedInChunk) - codeStart
  assert.equal(
    keptLength + Number(omitted[1]),
    longCode.length,
    'kept code characters plus reported omitted characters must equal the original code length',
  )
  assert.ok(keptLength > 0 && keptLength < longCode.length, 'code must be a real bounded prefix, not dropped entirely')
  assert.ok((step0Chunk.match(/§/g) || []).length > 0, 'the kept prefix must really contain the beginning of the code')
  assert.ok(planning.text.includes('load_debug'), 'planning view must include the later debug step')

  // --- Domain view: data characteristics and metadata, no implementation code.
  const domain = service.domainView()
  assert.equal(domain.mode, 'domain')
  assert.ok(domain.text.includes('DATA_OUTPUT_TOKEN'), 'domain view must expose observed data/output characteristics')
  assert.ok(domain.text.includes(fullError), 'domain view must preserve data-relevant error traces')
  assert.ok(!domain.text.includes('BEGIN_TOKEN'), 'domain view must not dump implementation code')
  assert.ok(!domain.text.includes('DEBUG_CODE_TOKEN'), 'domain view must omit implementation code')
  assert.ok(domain.text.includes('load_geo'), 'domain view must retain the Action Unit identity')

  // --- Review view: exclude prior reviews of the current step only, keep the
  // current attempt and prior-step history.
  service.recordReview({stepIndex: 0, approved: true, feedback: 'STEP0_REVIEW_FEEDBACK'})
  service.recordReview({stepIndex: 1, approved: false, feedback: 'STEP1_PRIOR_REVIEW_ALPHA'})
  service.recordReview({stepIndex: 1, approved: true, feedback: 'STEP1_PRIOR_REVIEW_BETA'})
  const review = service.reviewView(1)
  assert.equal(review.mode, 'past')
  assert.equal(review.excludedPriorReviews, 2, 'review view must exclude both prior reviews of the current step')
  assert.ok(!review.text.includes('STEP1_PRIOR_REVIEW_ALPHA'), 'current-step prior review must not leak into the review view')
  assert.ok(!review.text.includes('STEP1_PRIOR_REVIEW_BETA'), 'current-step prior review must not leak into the review view')
  assert.ok(review.text.includes('DEBUG_CODE_TOKEN'), 'review view must include the current attempt code')
  assert.ok(review.text.includes('load_geo'), 'review view must retain prior step history')
  assert.ok(review.text.includes('BEGIN_TOKEN'), 'review view must retain earlier step context')

  // --- Code memory keyed by Action Unit: store, reuse hits/misses, revise, replace.
  const stored = service.storeApprovedSnippet({actionUnit: 'load_geo', code: 'GEO_APPROVED_CODE_V1', stepIndex: 0})
  assert.equal(stored.actionUnit, 'load_geo')
  const hit1 = service.retrieveSnippet('load_geo')
  assert.ok(hit1 && hit1.code === 'GEO_APPROVED_CODE_V1', 'reuse must return the approved snippet')
  assert.equal(hit1.hits, 1)
  assert.equal(service.retrieveSnippet('missing_unit'), null)
  const stats1 = service.stats()
  assert.deepEqual(stats1.units, ['load_geo'])
  assert.equal(stats1.size, 1)
  assert.equal(stats1.reuseHits, 1)
  assert.equal(stats1.reuseMisses, 1)
  assert.equal(stats1.reuseRate, 1 / 2, 'reuse rate must be derived from real hits and misses')
  const revised = service.reviseSnippet('load_geo', 'GEO_APPROVED_CODE_V2')
  assert.equal(revised.code, 'GEO_APPROVED_CODE_V2')
  assert.equal(revised.revision, 1)
  const hit2 = service.retrieveSnippet('load_geo')
  assert.equal(hit2.hits, 2, 'reuse hits must accumulate on the stored entry')
  const replaced = service.replaceSnippet('load_geo', 'GEO_REPLACED_CODE')
  assert.equal(replaced.code, 'GEO_REPLACED_CODE')
  assert.equal(replaced.revision, 0, 'replacement must reset the revision')
  const stats2 = service.stats()
  assert.equal(stats2.reuseHits, 2)
  assert.equal(stats2.reuseRate, 2 / 3)

  // --- Boundary validation stays at the capability boundary.
  assert.throws(() => service.reviseSnippet('unknown_unit', 'x'), RangeError)
  assert.throws(() => service.replaceSnippet('unknown_unit', 'x'), RangeError)
  assert.throws(() => service.recordStep({actionUnit: '', instruction: 'x'}), TypeError)
  assert.throws(() => service.recordStep({actionUnit: 'u', instruction: 'i', type: 'invalid'}), TypeError)
  assert.throws(() => service.reviewView(99), RangeError)

  // --- Memory state must really enter the next assembled prompt.
  const laterAssembly = await ctx.systemPrompt.assemble({})
  const laterContext = findContext(laterAssembly, assert)
  assert.notEqual(laterContext.text, initialContext.text, 'assembled context text must change when task memory changes')
  assert.equal(laterContext.text, service.render(), 'assembled context must reflect the live store after recording')
  assert.ok(laterContext.text.includes('load_geo'), 'assembled context must expose the stored code-memory Action Unit')
  assert.match(laterContext.text, /debug/i, 'assembled context must expose the recorded debug attempt')
}

/** Data: real Agent, deterministic model responses; algorithm: verify the live memory state is in the model-visible request without replacing the agent loop. */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(entryId, 'entryId is available')
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'integration check needs the real host task runner')

  const service = requireService(ctx, assert)
  const beforeAssembly = await ctx.systemPrompt.assemble({})
  const beforeContext = findContext(beforeAssembly, assert)

  service.recordStep({
    actionUnit: 'INTEGRATION_UNIT_ALPHA',
    instruction: 'Aggregate the INTEGRATION_SCOPE cohort',
    code: 'INTEGRATION_CODE_TOKEN = 7',
    output: 'INTEGRATION_OUTPUT_TOKEN rows=7',
  })
  service.recordReview({stepIndex: 0, approved: true, feedback: 'INTEGRATION_REVIEW_FEEDBACK'})
  service.storeApprovedSnippet({actionUnit: 'INTEGRATION_UNIT_ALPHA', code: 'INTEGRATION_APPROVED_CODE', stepIndex: 0})
  service.retrieveSnippet('INTEGRATION_UNIT_ALPHA')

  const afterAssembly = await ctx.systemPrompt.assemble({})
  const afterContext = findContext(afterAssembly, assert)
  assert.notEqual(afterContext.text, beforeContext.text, 'recording live task state must change the registered context contribution')
  assert.ok(afterContext.text.includes('INTEGRATION_UNIT_ALPHA'), 'live context contribution must include the recorded Action Unit')

  const result = await runTask({
    prompt: 'Summarize the recorded GenoMAS task-context state for the current Action Unit.',
    responses: ['Recorded task context acknowledged.'],
  })
  assert.ok(Array.isArray(result.requests) && result.requests.length > 0, 'the real Agent must issue at least one model request')
  const modelText = allText(result.requests[0].messages)
  assert.ok(
    modelText.includes(afterContext.text),
    'the real model request must contain the exact dynamic memory contribution assembled from the live store',
  )
  assert.ok(modelText.includes('INTEGRATION_UNIT_ALPHA'), 'model-visible context must expose the recorded Action Unit')
  assert.ok(!modelText.includes('INTEGRATION_REVIEW_FEEDBACK'), 'current-step review feedback must not leak into the model-visible context')
  assert.ok(result.events.some((event) => event.type === 'turn/start'), 'the run must be a real Agent turn')
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'the real Agent turn must settle')
}