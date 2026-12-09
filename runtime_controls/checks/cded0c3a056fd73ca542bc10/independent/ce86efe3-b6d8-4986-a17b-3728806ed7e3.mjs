// LOCKED: false
// Independent admission check for the evaluationFeedback Entry derived from
// "Sequential Diagnosis with Language Models" (NEJM-CPC SDBench paper).
//
// Paper basis (what this Entry must actually implement):
//   * S2 / Table 1: the Judge scores a candidate against the reference on five
//     dimensions (core disease entity, etiology, anatomic site, specificity,
//     completeness), a one-time >=4 on the five-point Likert scale counts as
//     correct, and accepted synonyms are equivalent.
//   * S2 "Estimating costs": free-text test requests are translated to CPT codes,
//     matched against a price table, multi-code orders are summed, a physician
//     visit costs a fixed $300, and only ~2% residual misses fall back to a
//     model/human price estimate instead of being charged as 0.
//   * S2 Judge validation: scorer vs reference ratings are binarized and compared
//     with Cohen's kappa.
//
// Required real host surface (the shipped version registered nothing and did not
// link, so this contract is what the repair must provide). It is ID-agnostic: the
// Entry id is only checked for presence, never against a frozen hash.
//
// 1. Service `diagnosisEvaluation`, read with ctx.reflect.get('diagnosisEvaluation'):
//      score({candidate, reference, dimensions})
//        -> {candidate, reference, dimensions, score, threshold, passed}
//        dimensions = {coreEntity, etiology, site, specificity, completeness},
//        integers 1..5. score = min(dimensions) - a frozen conservative aggregation:
//        one major error caps clinical equivalence (Table 1 anchors 3/2/1), so
//        passed = score >= 4. threshold is always 4. Missing, non-integer or
//        out-of-range dimensions are rejected, never clamped.
//      estimateCost({tests, visits})
//        -> {lineItems: [{request, code, priceUsd}], unmatched: [string],
//            testsUsd, visits, visitsUsd, totalUsd, needsManualPricing}
//        tests are free-text requests for this round; each matched request yields a
//        five-digit CPT code and a positive price from the plugin's table. Matched
//        line items are summed, duplicates included (the paper's Ensemble cost sums
//        every ordered test, duplicates counted). Requests the table cannot map are
//        listed in unmatched, set needsManualPricing = true and are never charged 0.
//        visits defaults to 1; visitsUsd = 300 * visits; totalUsd = testsUsd +
//        visitsUsd (per-round total; the caller sums rounds).
//      cohenKappa({pairs})
//        -> {n, threshold, observedAgreement, expectedAgreement, kappa,
//            scorerPassRate, referencePassRate}
//        pairs = [{scorer, reference}] integers 1..5. Like the paper's validation,
//        both ratings are binarized at >= 4 and unweighted Cohen's kappa is
//        computed on the binary labels; threshold is always 4; n >= 2; an
//        out-of-range rating is rejected.
//    Service methods may be sync or async; either a value or a promise is accepted.
//
// 2. Model-visible tool `diagnosis_evaluation`, registered through ctx.tools:
//      input {action: 'score'|'cost'|'kappa', candidate?, reference?, dimensions?,
//             tests?, visits?, pairs?} - one flat object, `action` required with
//      enum exactly score/cost/kappa; the selected action delegates to the matching
//      service method and returns the same canonical object. Schema violations and
//      semantic invalid values surface as tool errors (isError: true), never as a
//      silent fallback score.
//
// The check imports no plugin module, never enumerates ctx.reflect.store, never
// reads user-inventory, and never contacts an external model. Install-time tests.mjs
// remains responsible for pure-function detail beyond this behavior contract.

const ROLE = 'evaluationFeedback'
const SERVICE = 'diagnosisEvaluation'
const TOOL = 'diagnosis_evaluation'
const VISIT_COST = 300
const THRESHOLD = 4
const ACTIONS = ['cost', 'kappa', 'score']
const MARK = 'SYNTHETIC-EVAL-2026-11-23'
const CBC = 'complete blood count'

const ALL_FIVE = {coreEntity: 5, etiology: 5, site: 5, specificity: 5, completeness: 5}
const MINOR = {coreEntity: 5, etiology: 4, site: 5, specificity: 4, completeness: 5}
const MAJOR = {coreEntity: 5, etiology: 3, site: 5, specificity: 5, completeness: 5}

// Hand-computed Cohen's kappa after binarizing at >= 4.
// perfect: po = 1, pe = .75^2 + .25^2 = .625, kappa = 1.
const KAPPA_PERFECT = {pairs: [{scorer: 5, reference: 5}, {scorer: 4, reference: 4}, {scorer: 1, reference: 1}, {scorer: 5, reference: 5}]}
// mixed: 6 scorer passes, 7 reference passes, 9/10 agreement, po = .9,
// pe = .6*.7 + .4*.3 = .54, kappa = .36/.46 = .7826086956521739.
const KAPPA_MIXED = [
  {scorer: 5, reference: 5}, {scorer: 4, reference: 5}, {scorer: 5, reference: 4},
  {scorer: 4, reference: 4}, {scorer: 5, reference: 5}, {scorer: 4, reference: 5},
  {scorer: 3, reference: 3}, {scorer: 2, reference: 3}, {scorer: 1, reference: 2},
  {scorer: 2, reference: 5},
]
// disagreement: po = 0, pe = .5, kappa = -1.
const KAPPA_DISAGREE = {pairs: [{scorer: 5, reference: 2}, {scorer: 1, reference: 5}, {scorer: 5, reference: 2}, {scorer: 1, reference: 5}]}

/** Text blocks of a message or tool result; metadata is never scanned. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

/** Canonical tool value: the registry keeps it in `value`; events render it as JSON text. */
function readToolValue(result) {
  if (!result || typeof result !== 'object') throw new TypeError('tool result is missing')
  if (result.value !== undefined) return result.value
  return JSON.parse(textOf(result.content))
}

function assertNumber(assert, actual, expected, label, tolerance = 1e-6) {
  assert.equal(typeof actual, 'number', label + ' must be a number')
  assert.ok(Number.isFinite(actual), label + ' must be finite')
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), label + ': expected ' + expected + ', got ' + actual)
}

/** Invalid rubric input must be rejected, not clamped or silently scored. */
async function expectReject(assert, fn, pattern, label) {
  let error
  try { await fn() } catch (caught) { error = caught }
  assert.ok(error, label + ': invalid input must be rejected, not silently scored')
  assert.match(String(error && error.message ? error.message : error), pattern, label + ': rejection must name the offending field')
}

async function dispatch(ctx, assert, input, id) {
  const call = {type: 'tool-call', id: 'independent-' + id, name: TOOL, arguments: JSON.stringify(input)}
  const batch = await ctx.tools.execute({calls: [call], signal: new AbortController().signal})
  assert.ok(batch && Array.isArray(batch.results), id + ': ctx.tools.execute must return batch results')
  assert.equal(batch.results.length, 1, id + ': one result per submitted call')
  const settled = batch.results[0]
  assert.equal(settled.callId, call.id, id + ': result must answer the submitted call')
  assert.ok(settled.result && typeof settled.result === 'object', id + ': dispatch returned no result payload')
  return settled.result
}

function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'the installed plugin must register the ' + SERVICE + ' service')
  for (const method of ['score', 'estimateCost', 'cohenKappa']) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' must be callable')
  }
  return service
}

function assertToolSchema(assert, parameters, label) {
  assert.ok(parameters && typeof parameters === 'object', label + ': tool must declare parameters')
  assert.equal(parameters.type, 'object', label + ': parameters must be an object schema')
  assert.ok(Array.isArray(parameters.required) && parameters.required.includes('action'), label + ': action must be required')
  assert.ok(parameters.properties && typeof parameters.properties === 'object', label + ': properties are missing')
  const action = parameters.properties.action
  assert.ok(action && Array.isArray(action.enum), label + ': action must declare an enum')
  assert.deepEqual([...action.enum].sort(), ACTIONS, label + ': action enum must be score/cost/kappa')
  for (const field of ['dimensions', 'tests', 'pairs']) {
    assert.ok(parameters.properties[field], label + ': the input schema must expose ' + field)
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, 'this independent check is bound to the evaluationFeedback role')
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.ok(entryId.trim().length > 0, 'entryId must be present')
  const service = requireService(ctx, assert)

  // --- Rubric scoring: five dimensions, frozen min aggregation, >=4 gate. ---
  const perfect = await service.score({candidate: 'acute appendicitis', reference: 'acute appendicitis', dimensions: ALL_FIVE})
  assert.equal(perfect.score, 5, 'all dimensions at 5 must score 5')
  assert.equal(perfect.passed, true, 'a 5 must pass the >=4 gate')
  assert.equal(perfect.threshold, THRESHOLD, 'the rubric cut-off must be 4')
  assert.deepEqual(perfect.dimensions, ALL_FIVE, 'the five dimension scores must be preserved')
  assert.equal(perfect.candidate, 'acute appendicitis', 'the candidate diagnosis must be recorded')
  assert.equal(perfect.reference, 'acute appendicitis', 'the reference diagnosis must be recorded')

  const minor = await service.score({candidate: 'acute appendicitis with perforation', reference: 'acute appendicitis', dimensions: MINOR})
  assert.equal(minor.score, 4, 'a missing minor qualifier must score 4')
  assert.equal(minor.passed, true, 'a score of 4 must still pass')

  const major = await service.score({candidate: 'acute cholecystitis', reference: 'acute appendicitis', dimensions: MAJOR})
  assert.equal(major.score, 3, 'a major etiologic error must cap the score at 3')
  assert.equal(major.passed, false, 'a score of 3 must fail the >=4 gate')

  await expectReject(assert, () => service.score({candidate: 'x', reference: 'y', dimensions: {...ALL_FIVE, etiology: 6}}), /(etiology|dimension|range|between|invalid)/i, 'out-of-range dimension')
  await expectReject(assert, () => service.score({candidate: 'x', reference: 'y', dimensions: {coreEntity: 5}}), /(etiology|missing|dimension|invalid)/i, 'incomplete rubric')
  await expectReject(assert, () => service.score({candidate: 'x', reference: 'y', dimensions: {...ALL_FIVE, site: 4.5}}), /(site|dimension|integer|range|invalid)/i, 'non-integer dimension')

  // --- Cost estimation: CPT lookup, summation, duplicates, missing price. ---
  const one = await service.estimateCost({tests: [CBC]})
  assert.equal(one.visits, 1, 'one visit is the default')
  assert.equal(Array.isArray(one.lineItems) && one.lineItems.length, 1, 'one matched request must produce one line item')
  assert.equal(one.lineItems[0].request, CBC, 'the free-text request must be echoed')
  assert.match(String(one.lineItems[0].code), /^\d{5}$/, 'a matched test must carry a five-digit CPT code')
  const price = one.lineItems[0].priceUsd
  assert.ok(typeof price === 'number' && Number.isFinite(price) && price > 0, 'a matched test must carry a positive price, got ' + price)
  assert.deepEqual(one.unmatched, [], 'a mapped request must not be reported as unmatched')
  assert.equal(one.needsManualPricing, false, 'a fully mapped order needs no manual price')
  assertNumber(assert, one.testsUsd, price, 'testsUsd')
  assertNumber(assert, one.visitsUsd, VISIT_COST, 'visitsUsd')
  assertNumber(assert, one.totalUsd, price + VISIT_COST, 'totalUsd')

  const mixed = await service.estimateCost({tests: [CBC, 'Fictional assay ZX-999'], visits: 2})
  assert.equal(mixed.lineItems.length, 1, 'only the mapped test may receive a price')
  assertNumber(assert, mixed.testsUsd, price, 'a repeated mapping must keep the same price and the miss must not be charged as 0')
  assert.equal(mixed.unmatched.length, 1, 'the unmapped request must be listed')
  assert.match(String(mixed.unmatched[0]), /zx-?999/i, 'the unmapped request text must be preserved')
  assert.equal(mixed.needsManualPricing, true, 'an unmapped request must be flagged for manual/model pricing')
  assert.equal(mixed.visits, 2, 'the requested visit count must be applied')
  assertNumber(assert, mixed.visitsUsd, 2 * VISIT_COST, 'two visits must cost 600')
  assertNumber(assert, mixed.totalUsd, price + 2 * VISIT_COST, 'unmatched requests must not change the charged total')

  const duplicate = await service.estimateCost({tests: [CBC, CBC]})
  assert.equal(duplicate.lineItems.length, 2, 'a duplicate order must be charged, not deduplicated')
  assertNumber(assert, duplicate.testsUsd, 2 * price, 'duplicate test cost')

  const empty = await service.estimateCost({tests: []})
  assertNumber(assert, empty.testsUsd, 0, 'no tests cost nothing')
  assert.equal(empty.needsManualPricing, false, 'an empty order has no missing price')
  assertNumber(assert, empty.totalUsd, VISIT_COST, 'an empty order still incurs the visit')

  assert.deepEqual(await service.estimateCost({tests: [CBC]}), one, 'the estimator must be deterministic')
  await expectReject(assert, () => service.estimateCost({tests: CBC}), /(tests|array|invalid)/i, 'non-array test order')

  // --- Cohen's kappa on binarized (>=4) ratings. ---
  const kappaPerfect = await service.cohenKappa(KAPPA_PERFECT)
  assert.equal(kappaPerfect.n, 4, 'pair count')
  assert.equal(kappaPerfect.threshold, THRESHOLD, 'kappa must binarize at the same 4 cut-off')
  assertNumber(assert, kappaPerfect.observedAgreement, 1, 'perfect observed agreement')
  assertNumber(assert, kappaPerfect.expectedAgreement, 0.625, 'perfect expected agreement')
  assertNumber(assert, kappaPerfect.kappa, 1, 'perfect kappa')
  assertNumber(assert, kappaPerfect.scorerPassRate, 0.75, 'scorer pass rate')
  assertNumber(assert, kappaPerfect.referencePassRate, 0.75, 'reference pass rate')

  const kappaMixed = await service.cohenKappa({pairs: KAPPA_MIXED})
  assert.equal(kappaMixed.n, 10, 'mixed pair count')
  assertNumber(assert, kappaMixed.observedAgreement, 0.9, 'mixed observed agreement')
  assertNumber(assert, kappaMixed.expectedAgreement, 0.54, 'mixed expected agreement')
  assertNumber(assert, kappaMixed.kappa, 0.36 / 0.46, 'mixed kappa')
  assertNumber(assert, kappaMixed.scorerPassRate, 0.6, 'mixed scorer pass rate')
  assertNumber(assert, kappaMixed.referencePassRate, 0.7, 'mixed reference pass rate')

  const kappaDisagree = await service.cohenKappa(KAPPA_DISAGREE)
  assertNumber(assert, kappaDisagree.observedAgreement, 0, 'disagreeing observed agreement')
  assertNumber(assert, kappaDisagree.kappa, -1, 'systematic disagreement must produce kappa -1')

  await expectReject(assert, () => service.cohenKappa({pairs: [{scorer: 6, reference: 5}, {scorer: 5, reference: 4}]}), /(scorer|reference|range|between|invalid)/i, 'out-of-range rating')
  await expectReject(assert, () => service.cohenKappa({pairs: []}), /(pair|n|at least|empty|invalid)/i, 'empty rating pairs')

  // --- The same mechanism must be dispatched through the real tool registry. ---
  const schema = ctx.tools.schemas().find(candidate => candidate.name === TOOL)
  assert.ok(schema, 'the installed Profile must register the ' + TOOL + ' tool')
  assertToolSchema(assert, schema.parameters, 'installed tool')

  const scored = await dispatch(ctx, assert, {action: 'score', candidate: 'acute cholecystitis', reference: 'acute appendicitis', dimensions: MAJOR}, 'score')
  assert.equal(scored.isError, false, 'a valid rubric call must succeed through the registry: ' + textOf(scored.content).slice(0, 300))
  const scoredValue = readToolValue(scored)
  assert.equal(scoredValue.score, 3, 'the tool must return the same rubric aggregation as the service')
  assert.equal(scoredValue.passed, false, 'the tool must expose the failing gate')
  assert.deepEqual(scoredValue.dimensions, MAJOR, 'the tool must preserve all five dimension scores')

  const costed = await dispatch(ctx, assert, {action: 'cost', tests: [CBC, 'Fictional assay ZX-999'], visits: 2}, 'cost')
  assert.equal(costed.isError, false, 'a valid cost call must succeed through the registry')
  const costedValue = readToolValue(costed)
  assert.equal(costedValue.needsManualPricing, true, 'the tool must expose the unmatched-request flag')
  assertNumber(assert, costedValue.totalUsd, costedValue.testsUsd + 2 * VISIT_COST, 'tool cost total')

  const invalid = await dispatch(ctx, assert, {action: 'score', candidate: 'x', reference: 'y', dimensions: {...ALL_FIVE, etiology: 6}}, 'invalid')
  assert.equal(invalid.isError, true, 'an out-of-range rubric value must be a tool error, not a clamped score')
  assert.ok(textOf(invalid.content).length > 0, 'the tool error must carry a model-visible message')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, 'this independent check is bound to the evaluationFeedback role')
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the installed Entry identity')
  assert.ok(entryId.trim().length > 0, 'entryId must be present')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const scoreInput = {action: 'score', candidate: 'acute cholecystitis', reference: 'acute appendicitis', dimensions: MAJOR}
  const costInput = {action: 'cost', tests: [CBC], visits: 2}
  const kappaInput = {action: 'kappa', pairs: KAPPA_PERFECT.pairs}

  const before = async (agent) => {
    const definitions = await ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) must return the model-visible definitions')
    const definition = definitions.find(candidate => candidate && candidate.name === TOOL) ||
      ctx.tools.schemas().find(candidate => candidate.name === TOOL)
    assert.ok(definition, TOOL + ' must be visible to the Agent before the turn')
    assertToolSchema(assert, definition.parameters, 'Agent-visible tool')
  }

  const finalOne = 'Gate: rejected with rubric score 3; one CBC plus two visits recorded; kappa 1.0.'
  const runOne = await runTask({
    prompt: MARK + ': call ' + TOOL + ' once for the rubric score, once for the order cost and once for rater agreement, then report the gate result.',
    responses: [{tool: TOOL, arguments: scoreInput}, {tool: TOOL, arguments: costInput}, {tool: TOOL, arguments: kappaInput}, finalOne],
    before,
  })

  assert.equal(runOne.requests.length, 4, 'the turn must make one request per declared response (three tool calls, then final text)')
  const first = runOne.requests[0]
  assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first model request must carry real messages')
  assert.ok(Array.isArray(first.tools) && first.tools.some(tool => tool.name === TOOL), TOOL + ' must be model-visible in the first request')
  const promptText = first.messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  assert.ok(promptText.includes(MARK), 'the model request must carry the submitted prompt')

  const calls = runOne.events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 3, 'the Agent turn must dispatch exactly the three declared tool calls')
  for (const [index, input] of [scoreInput, costInput, kappaInput].entries()) {
    assert.equal(calls[index].data.name, TOOL, 'tool call ' + index + ' must be ' + TOOL)
    assert.deepEqual(JSON.parse(calls[index].data.arguments), input, 'tool call ' + index + ' must carry the declared input')
  }

  const results = runOne.events.filter(event => event.type === 'tool/result')
  assert.equal(results.length, 3, 'every tool call must produce a real tool/result event')
  const byCall = new Map(results.map(event => [event.data.message.toolCallId, event.data.message]))
  for (const call of calls) {
    const message = byCall.get(call.data.callId)
    assert.ok(message, 'the tool result must answer call ' + call.data.callId)
    assert.notEqual(message.isError, true, 'the installed tool must succeed inside the Agent turn: ' + textOf(message.content).slice(0, 300))
  }

  const scoreValue = readToolValue(byCall.get(calls[0].data.callId))
  assert.equal(scoreValue.score, 3, 'the failing rubric must score 3 inside the turn')
  assert.equal(scoreValue.passed, false, 'the failing rubric must fail the gate inside the turn')
  const costValue = readToolValue(byCall.get(calls[1].data.callId))
  assert.equal(costValue.lineItems.length, 1, 'the real turn must price the ordered CBC')
  assertNumber(assert, costValue.visitsUsd, 2 * VISIT_COST, 'the real turn must charge two visits')
  assertNumber(assert, costValue.totalUsd, costValue.testsUsd + 2 * VISIT_COST, 'the real turn must return the summed total')
  const kappaValue = readToolValue(byCall.get(calls[2].data.callId))
  assert.equal(kappaValue.n, 4, 'the real turn must keep the four rating pairs')
  assertNumber(assert, kappaValue.kappa, 1, 'the real turn must return the computed agreement')

  // The evaluation feedback must travel back into the model context, not only
  // into the event log: each later request accumulates the prior tool results.
  const feedbackOne = textOf(runOne.requests[1].messages.filter(message => message.role === 'tool').map(message => message.content).flat ? runOne.requests[1].messages.filter(message => message.role === 'tool').map(message => textOf(message.content)).join('\n') : '')
  assert.match(feedbackOne, /"score"\s*:\s*3/, 'the rubric score must be visible to the next model request')
  assert.match(feedbackOne, /"passed"\s*:\s*false/, 'the failing gate must be visible to the next model request')

  const feedbackTwo = runOne.requests[2].messages.filter(message => message.role === 'tool').map(message => textOf(message.content)).join('\n')
  assert.match(feedbackTwo, /"score"\s*:\s*3/, 'prior rubric feedback must persist in the following request')
  assert.match(feedbackTwo, /"totalUsd"\s*:/, 'the cost total must be visible to the model')

  const feedbackThree = runOne.requests[3].messages.filter(message => message.role === 'tool').map(message => textOf(message.content)).join('\n')
  assert.match(feedbackThree, /"score"\s*:\s*3/, 'prior rubric feedback must persist in the final request')
  assert.match(feedbackThree, /"totalUsd"\s*:/, 'the prior cost total must persist in the final request')
  assert.match(feedbackThree, /"kappa"\s*:\s*1/, 'the kappa result must be visible to the final request')

  const assistantOne = runOne.events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistantOne, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(assistantOne.data.message.content), finalOne, 'the final answer must be the deterministic model response')

  // Input sensitivity: a fully correct rubric must change what the model sees.
  const finalTwo = 'Gate: accepted with rubric score 5.'
  const runTwo = await runTask({
    prompt: MARK + ': score the fully correct candidate diagnosis, then report the gate result.',
    responses: [{tool: TOOL, arguments: {action: 'score', candidate: 'acute appendicitis', reference: 'acute appendicitis', dimensions: ALL_FIVE}}, finalTwo],
    before,
  })
  assert.equal(runTwo.requests.length, 2, 'the second turn must make exactly the declared two requests')
  const passing = runTwo.events.find(event => event.type === 'tool/result')
  assert.ok(passing, 'the second turn must produce a real tool result')
  assert.notEqual(passing.data.message.isError, true, 'the passing rubric call must succeed inside the turn')
  const passingValue = readToolValue(passing.data.message)
  assert.equal(passingValue.score, 5, 'the fully correct rubric must score 5')
  assert.equal(passingValue.passed, true, 'the fully correct rubric must pass the gate')

  const feedbackPassing = runTwo.requests[1].messages.filter(message => message.role === 'tool').map(message => textOf(message.content)).join('\n')
  assert.match(feedbackPassing, /"score"\s*:\s*5/, 'the new rubric score must reach the next model request')
  assert.match(feedbackPassing, /"passed"\s*:\s*true/, 'the passing gate must reach the next model request')
  assert.notEqual(feedbackPassing, feedbackOne, 'changing the rubric input must change the feedback the model sees')

  const assistantTwo = runTwo.events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistantTwo, 'the second turn must record a final assistant message')
  assert.equal(textOf(assistantTwo.data.message.content), finalTwo, 'the second final answer must be the deterministic model response')
}