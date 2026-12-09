// LOCKED: false
/**
 * Independent admission check for the Y-KNOT FHIR-aspect context entry
 * (role: contextMemory). Paper basis: the Y-KNOT agent receives FHIR records and
 * "preprocesses these standardized records into multiple prompts, each designed
 * to extract specific aspects of the document", covering past medical history,
 * reason for visit, specialty consultations/treatments, medications, examination
 * results and basic demographics (Figure 3), with input data converted to FHIR.
 *
 * runtimeCheck(ctx, assert, {entryId, role})
 *   Drives the installed plugin only through the real host: the service it
 *   registers (read with ctx.reflect.get) and the real async
 *   ctx.systemPrompt.assemble. The mechanism is stateful context construction, so
 *   every assertion is a state -> materialized-context observation, plus
 *   counterexamples (invalid input clears the context, budgets cap the output).
 *
 * integrationCheck(ctx, assert, {entryId, role, runTask})
 *   Runs real Agent turns with the deterministic adapter. `before(agent)` seeds
 *   the mechanism from the Agent scope; `after(agent, {requests, events})` checks
 *   the model-visible runtime-context snapshot, its source.kind/form/sections and
 *   the durable user/message event. A second turn changes the clinical input and
 *   must replace the context (no stale block, no duplicate injection); a third
 *   turn clears it. Pure normalization functions are covered by the installed
 *   self-test, not here.
 *
 * Nothing is imported: the probe injects the real context, a counting assert, and
 * runTask. All fixtures are synthetic; no patient data is involved.
 */

const SERVICE = 'yknot-fhir-aspect-context'
const ROLE = 'contextMemory'
const PROMPT_MARKER = 'YKNOT-ASPECT-CONTEXT-CHECK-2026-11-23'
const PREFIXED_NAME = /^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/

// Frozen expectations. They are derived in preflight.mjs from the fixture data and
// the documented mechanism contract (facet partition, stable chronological order,
// de-duplication, missing-field skip, per-aspect item cap 20, 4000-char render cap).
const EXPECTED = {
  chartA: {totalLines: 10, historyLines: 2, medications: 2, results: 2},
  bulk: {retainedLines: 20},
  long: {renderCap: 4000},
  minAspects: 6,
}

const detail = 'detail '.repeat(40)

/** Chart A: scrambled input order, one exact duplicate, two resources without a code. */
export const CHART_A = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {resource: {resourceType: 'Patient', id: 'p-a', name: [{text: 'Hong Gildong'}], gender: 'male', birthDate: '1970-01-01'}},
    {resource: {resourceType: 'Condition', id: 'c-hypertension', code: {text: 'Hypertension'}, clinicalStatus: 'active', onsetDateTime: '2020-05-01'}},
    {resource: {resourceType: 'Condition', id: 'c-diabetes', code: {text: 'Type 2 diabetes'}, clinicalStatus: 'active', onsetDateTime: '2018-03-01'}},
    {resource: {resourceType: 'Condition', id: 'c-diabetes-copy', code: {text: 'Type 2 diabetes'}, clinicalStatus: 'active', onsetDateTime: '2018-03-01'}},
    {resource: {resourceType: 'Condition', id: 'c-nocode', clinicalStatus: 'active', onsetDateTime: '2021-01-01'}},
    {resource: {resourceType: 'Encounter', id: 'e-1', type: [{text: 'Emergency'}], period: {start: '2025-04-01T10:00:00Z'}, reasonCode: [{text: 'Chest pain'}]}},
    {resource: {resourceType: 'MedicationStatement', id: 'm-1', medicationCodeableConcept: {text: 'Amlodipine'}, status: 'active', effectiveDateTime: '2024-01-01'}},
    {resource: {resourceType: 'MedicationRequest', id: 'm-2', medicationCodeableConcept: {text: 'Aspirin'}, status: 'active', authoredOn: '2025-03-01'}},
    {resource: {resourceType: 'Observation', id: 'o-1', code: {text: 'Heart rate'}, valueQuantity: {value: 88, unit: 'bpm'}, effectiveDateTime: '2025-04-01T10:05:00Z'}},
    {resource: {resourceType: 'Observation', id: 'o-nocode', valueQuantity: {value: 37, unit: 'C'}}},
    {resource: {resourceType: 'DiagnosticReport', id: 'dr-1', code: {text: 'Chest radiograph'}, status: 'final', issued: '2025-04-01T11:00:00Z'}},
    {resource: {resourceType: 'Procedure', id: 'pr-1', code: {text: 'ECG'}, status: 'completed', performedDateTime: '2025-04-01T10:10:00Z'}},
    {resource: {resourceType: 'AllergyIntolerance', id: 'a-1', code: {text: 'Penicillin'}, criticality: 'high'}},
  ],
}

/** A second, disjoint chart: the materialized context must follow the current input. */
export const CHART_B = {
  resourceType: 'Bundle',
  type: 'collection',
  entry: [
    {resource: {resourceType: 'Patient', id: 'p-b', name: [{text: 'Kim Cheolsu'}], gender: 'female', birthDate: '1985-02-02'}},
    {resource: {resourceType: 'Condition', id: 'c-af', code: {text: 'Atrial fibrillation'}, clinicalStatus: 'active', onsetDateTime: '2021-06-01'}},
    {resource: {resourceType: 'MedicationRequest', id: 'm-3', medicationCodeableConcept: {text: 'Warfarin'}, status: 'active', authoredOn: '2025-01-15'}},
  ],
}

/** 25 distinct conditions: the per-aspect item cap must retain the 20 earliest. */
export const BULK = {
  resourceType: 'Bundle',
  entry: [
    {resource: {resourceType: 'Patient', id: 'p-bulk', name: [{text: 'Lee Sunsin'}], gender: 'male', birthDate: '1960-12-01'}},
    ...Array.from({length: 25}, (_, index) => {
      const n = String(index + 1).padStart(2, '0')
      return {resource: {resourceType: 'Condition', id: 'bulk-' + n, code: {text: 'Bulk finding ' + n}, clinicalStatus: 'active', onsetDateTime: '2010-01-' + n}}
    }),
  ],
}

/** Two long-format aspects: the rendered block must be capped at 4000 characters. */
export const LONG = {
  resourceType: 'Bundle',
  entry: [
    {resource: {resourceType: 'Patient', id: 'p-long', name: [{text: 'Choi Minsu'}], gender: 'male', birthDate: '1955-05-05'}},
    ...Array.from({length: 20}, (_, index) => {
      const n = String(index + 1).padStart(2, '0')
      return {resource: {resourceType: 'Condition', id: 'long-' + n, code: {text: 'Long clinical finding ' + n + ' ' + detail}, clinicalStatus: 'active', onsetDateTime: '2020-' + n + '-01'}}
    }),
  ],
}

/** Text blocks of one message content; non-text blocks are ignored. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function countOf(haystack, needle) {
  let count = 0
  let at = 0
  for (;;) {
    const found = haystack.indexOf(needle, at)
    if (found === -1) return count
    count += 1
    at = found + needle.length
  }
}

function allLines(aspects) {
  return aspects.flatMap((aspect) => aspect.lines)
}

function aspectWith(aspects, needle) {
  return aspects.find((aspect) => aspect.lines.some((line) => line.includes(needle)))
}

function assertBinding(assert, entryId, role) {
  assert.equal(role, ROLE, 'this entry is a contextMemory-role mechanism; received role: ' + role)
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the check needs the installed entry identity')
}

/** Read the installed service; the mechanism is only accepted through its real registration. */
function requireService(ctx, assert) {
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'the installed profile must register the ' + SERVICE + ' context service')
  for (const method of ['setRecords', 'getAspects', 'getPromptPlan', 'render']) {
    assert.equal(typeof service[method], 'function', 'the service must expose ' + method + '()')
  }
  return service
}

/** Real async assembly: contexts are host-materialized contributions, never a local echo. */
async function assemble(ctx, assert) {
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(assembled && typeof assembled === 'object', 'systemPrompt.assemble() must resolve an assembly')
  assert.ok(Array.isArray(assembled.contexts), 'assembly.contexts must be an array')
  assert.ok(Array.isArray(assembled.sections), 'assembly.sections must be an array')
  for (const context of assembled.contexts) {
    assert.equal(typeof context.name, 'string', 'every assembled context needs a name')
    assert.equal(typeof context.text, 'string', 'every assembled context needs text')
  }
  return assembled
}

function contextsContaining(assembled, needle) {
  return assembled.contexts.filter((context) => context.text.includes(needle))
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assertBinding(assert, entryId, role)
  const service = requireService(ctx, assert)

  // Baseline: an empty mechanism contributes no clinical block to the real prompt.
  const empty = await assemble(ctx, assert)
  assert.equal(contextsContaining(empty, 'Hong Gildong').length, 0, 'no chart text may appear before records are set')

  // 1. Normalization + aspect partition + stable order + de-duplication + missing fields.
  const accepted = service.setRecords(CHART_A)
  assert.equal(accepted.ok, true, 'a FHIR Bundle must be accepted')
  const aspects = service.getAspects()
  assert.ok(Array.isArray(aspects), 'getAspects() must return an array')
  assert.ok(aspects.length >= EXPECTED.minAspects, 'at least the six declared clinical aspects must be produced, got ' + aspects.length)
  const ids = aspects.map((aspect) => aspect.id)
  assert.equal(new Set(ids).size, ids.length, 'aspect ids must be unique')
  for (const aspect of aspects) {
    assert.ok(typeof aspect.id === 'string' && aspect.id.trim().length > 0, 'every aspect needs an id')
    assert.ok(typeof aspect.label === 'string' && aspect.label.trim().length > 0, 'every aspect needs a label')
    assert.ok(Array.isArray(aspect.lines), 'aspect ' + aspect.id + ' needs a lines array')
    for (const line of aspect.lines) {
      assert.ok(typeof line === 'string' && line.trim().length > 0, 'aspect ' + aspect.id + ' must not carry empty lines')
    }
  }

  const lines = allLines(aspects)
  assert.equal(lines.length, EXPECTED.chartA.totalLines, 'resource-to-line projection: expected ' + EXPECTED.chartA.totalLines + ' lines for chart A, got ' + lines.length)
  const rendered = service.render()
  assert.equal(typeof rendered, 'string', 'render() must return text')
  for (const fact of ['Hong Gildong', 'Type 2 diabetes', 'Hypertension', 'Chest pain', 'Amlodipine', 'Aspirin', 'Heart rate', 'Chest radiograph', 'ECG', 'Penicillin']) {
    assert.ok(rendered.includes(fact), 'the rendered context must carry ' + fact)
  }
  assert.ok(rendered.includes('88'), 'an Observation quantity value must reach the rendered context')
  // De-duplication: the repeated Condition resource contributes exactly one line.
  assert.equal(countOf(rendered, 'Type 2 diabetes'), 1, 'identical resources must be de-duplicated')
  assert.equal(countOf(rendered, 'Penicillin'), 1, 'the allergy must appear exactly once')
  // Missing fields: the codeless Condition and Observation contribute no line.
  assert.equal(service.getAspects().flatMap((aspect) => aspect.lines).filter((line) => line.includes('c-nocode')).length, 0, 'a resource without a code must not produce a line')

  // Stable chronological ordering independent of input order: diabetes (2018) before hypertension (2020).
  const history = aspectWith(aspects, 'Type 2 diabetes')
  assert.ok(history, 'past-medical-history aspect must exist')
  assert.equal(history.lines.length, EXPECTED.chartA.historyLines, 'expected ' + EXPECTED.chartA.historyLines + ' de-duplicated condition lines')
  assert.ok(history.lines.findIndex((line) => line.includes('Type 2 diabetes')) < history.lines.findIndex((line) => line.includes('Hypertension')), 'conditions must be ordered oldest first')
  const medications = aspectWith(aspects, 'Amlodipine')
  assert.ok(medications, 'medications aspect must exist')
  assert.equal(medications.lines.length, EXPECTED.chartA.medications, 'MedicationStatement and MedicationRequest must both contribute')
  assert.ok(medications.lines.findIndex((line) => line.includes('Amlodipine')) < medications.lines.findIndex((line) => line.includes('Aspirin')), 'medications must be ordered by date')

  // Aspect partition: a fact belongs to exactly one aspect, and clinically distinct
  // aspects are not merged into one block.
  assert.equal(aspectWith(aspects, 'Type 2 diabetes'), history, 'the condition must not leak into another aspect')
  const resultsAspect = aspectWith(aspects, 'Heart rate')
  assert.ok(resultsAspect, 'examination-results aspect must exist')
  assert.equal(resultsAspect, aspectWith(aspects, 'Chest radiograph'), 'observations and diagnostic reports share the results aspect')
  assert.notEqual(resultsAspect, history, 'history and results must stay separate aspects')
  assert.notEqual(resultsAspect, aspectWith(aspects, 'ECG'), 'procedures must not merge into the results aspect')
  assert.notEqual(resultsAspect, aspectWith(aspects, 'Penicillin'), 'allergies must not merge into the results aspect')
  assert.notEqual(aspectWith(aspects, 'Chest pain'), resultsAspect, 'the reason for visit must stay its own aspect')
  assert.equal(allLines(aspects).filter((line) => line.includes('Heart rate')).length, 1, 'each fact must appear once in the whole partition')

  // Determinism: shuffled input order and the plain-resource array form yield the same partition.
  const reversed = CHART_A.entry.map((entry) => entry.resource).slice().reverse()
  service.setRecords(reversed)
  assert.deepEqual(service.getAspects(), aspects, 'normalization must be deterministic under input reordering')
  service.setRecords(CHART_A.entry.map((entry) => entry.resource))
  assert.deepEqual(service.getAspects(), aspects, 'a plain resource array must normalize like a Bundle')

  // 2. Paper mechanism: records become one prompt per non-empty aspect.
  service.setRecords(CHART_A)
  const plan = service.getPromptPlan()
  assert.ok(Array.isArray(plan), 'getPromptPlan() must return an array')
  const nonEmpty = service.getAspects().filter((aspect) => aspect.lines.length > 0)
  assert.equal(plan.length, nonEmpty.length, 'exactly one aspect prompt per non-empty aspect')
  assert.ok(plan.length >= EXPECTED.minAspects, 'the document must be decomposed into the declared clinical aspects')
  for (const entry of plan) {
    assert.ok(typeof entry.aspect === 'string' && entry.aspect.length > 0, 'each plan entry names its aspect')
    assert.ok(typeof entry.prompt === 'string' && entry.prompt.trim().length > 0, 'each plan entry carries prompt text')
    const aspect = nonEmpty.find((candidate) => candidate.id === entry.aspect)
    assert.ok(aspect, 'plan aspect ' + entry.aspect + ' must be a real aspect')
    for (const line of aspect.lines) assert.ok(entry.prompt.includes(line), 'aspect prompt must contain its own lines')
    for (const other of nonEmpty) {
      if (other.id === entry.aspect) continue
      for (const line of other.lines) assert.ok(!entry.prompt.includes(line), 'aspect prompt ' + entry.aspect + ' must not carry ' + other.id + ' lines')
    }
  }

  // 3. Per-aspect item cap: 25 conditions keep the 20 earliest, and nothing else.
  service.setRecords(BULK)
  const bulkAspects = service.getAspects()
  const bulkMax = Math.max(...bulkAspects.map((aspect) => aspect.lines.length))
  assert.equal(bulkMax, EXPECTED.bulk.retainedLines, 'per-aspect item budget must retain ' + EXPECTED.bulk.retainedLines + ' lines, got ' + bulkMax)
  const bulkText = service.render()
  assert.ok(bulkText.includes('Bulk finding 20'), 'the 20th oldest condition must be retained')
  assert.ok(!bulkText.includes('Bulk finding 21'), 'the item budget must drop findings beyond the 20th')
  assert.ok(!bulkText.includes('Bulk finding 25'), 'the item budget must drop the oldest-excluded findings')

  // 4. Character budget: a long chart is truncated at the documented 4000-char cap.
  service.setRecords(LONG)
  const longText = service.render()
  assert.equal(longText.length, EXPECTED.long.renderCap, 'the rendered context must be capped at ' + EXPECTED.long.renderCap + ' characters, got ' + longText.length)
  assert.ok(longText.endsWith('\u2026'), 'a truncated context must end with the ellipsis marker')
  assert.ok(!service.render().includes('Long clinical finding 20'), 'the truncated context must be cut, not silently reordered')

  // 5. Counterexamples: unsupported input clears the mechanism instead of keeping stale data.
  for (const [label, invalid] of [['null', null], ['number', 42], ['plain object', {foo: 'bar'}]]) {
    const rejected = service.setRecords(invalid)
    assert.ok(rejected && rejected.ok === false, label + ' input must be rejected')
    assert.ok(typeof rejected.error === 'string' && rejected.error.length > 0, label + ' rejection must report a reason')
    assert.deepEqual(service.getAspects(), [], label + ' rejection must clear the aspects')
    assert.equal(service.render(), '', label + ' rejection must clear the rendered context')
  }

  // 6. Host integration: the assembled prompt actually carries the blocks and follows state.
  const cleared = await assemble(ctx, assert)
  assert.equal(contextsContaining(cleared, 'Hong Gildong').length, 0, 'a cleared mechanism must not leave chart text in the prompt')

  service.setRecords(CHART_A)
  const withChart = await assemble(ctx, assert)
  const carriers = contextsContaining(withChart, 'Hong Gildong')
  assert.equal(carriers.length, 1, 'the chart must be materialized exactly once in the assembled prompt, got ' + carriers.length)
  const carrier = carriers[0]
  assert.ok(PREFIXED_NAME.test(carrier.name), 'the contribution must be a prefixed systemPrompt context, got name: ' + carrier.name)
  assert.ok(carrier.text.includes(service.render()), 'the assembled context must be the rendered aspect block')
  assert.ok(carrier.text.includes('Penicillin') && carrier.text.includes('Chest pain') && carrier.text.includes('Heart rate'), 'the assembled context must carry the clinical aspects')

  service.setRecords(CHART_B)
  const switched = await assemble(ctx, assert)
  assert.equal(contextsContaining(switched, 'Hong Gildong').length, 0, 'the previous patient must disappear from the prompt')
  const switchedCarriers = contextsContaining(switched, 'Kim Cheolsu')
  assert.equal(switchedCarriers.length, 1, 'the new patient must be materialized exactly once')
  assert.equal(switchedCarriers[0].name, carrier.name, 'the same registered context must be updated, not duplicated')
  assert.ok(switchedCarriers[0].text.includes('Warfarin') && switchedCarriers[0].text.includes('Atrial fibrillation'), 'the new chart must reach the prompt')

  service.setRecords(null)
  const drained = await assemble(ctx, assert)
  assert.equal(contextsContaining(drained, 'Kim Cheolsu').length, 0, 'clearing the mechanism must remove the prompt block')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assertBinding(assert, entryId, role)
  const service = requireService(ctx, assert)

  const baseline = await assemble(ctx, assert)
  assert.equal(contextsContaining(baseline, 'Hong Gildong').length, 0, 'the prompt must not carry chart text before the mechanism is seeded')

  /** One real Agent turn; the mechanism is seeded from the Agent scope in `before`. */
  async function turn(label, seed, markers, absent) {
    const prompt = PROMPT_MARKER + ' (' + label + '): draft the preanesthetic background from the attached EHR context.'
    const answer = 'Draft prepared for ' + label + '.'
    const {requests, events} = await runTask({
      prompt,
      responses: [answer],
      async before(agent) {
        const agentService = agent.ctx.reflect.get(SERVICE)
        assert.ok(agentService, 'the Agent scope must resolve the installed ' + SERVICE + ' service')
        assert.equal(typeof agentService.setRecords, 'function', 'the Agent-scope service must accept records')
        agentService.setRecords(seed)
      },
    })

    assert.equal(requests.length, 1, label + ': one deterministic response must produce one real model request')
    const request = requests[0]
    assert.ok(Array.isArray(request.messages) && request.messages.length > 0, label + ': the model request must carry real messages')

    const assembled = await assemble(ctx, assert)
    const expectedContext = markers.length > 0 ? contextsContaining(assembled, markers[0]) : []
    if (markers.length > 0) {
      assert.equal(expectedContext.length, 1, label + ': the mechanism must expose exactly one context for the seeded chart')
      assert.ok(PREFIXED_NAME.test(expectedContext[0].name), label + ': the context must be a prefixed contribution')
    }
    const pluginName = expectedContext.length === 1 ? expectedContext[0].name : undefined

    const userMessages = request.messages.filter((message) => message.role === 'user')
    assert.ok(userMessages.length > 0, label + ': the request must carry user-role material')
    // Single-request body counting: the host may repeat history across requests, so
    // the duplicate-injection assertion is scoped to this one request body.
    const body = userMessages.map((message) => textOf(message.content)).join('\n')
    assert.equal(countOf(body, PROMPT_MARKER), 1, label + ': the submitted user input must appear exactly once in this request')

    const snapshots = userMessages.filter((message) => message.source?.kind === 'runtime-context')
    if (markers.length > 0) {
      assert.ok(snapshots.length >= 1, label + ': the chart must be materialized as a runtime-context user message')
      const carrier = snapshots.find((message) => textOf(message.content).includes(markers[0]))
      assert.ok(carrier, label + ': the runtime-context message must carry the chart text')
      assert.equal(carrier.source.form, 'snapshot', label + ': runtime context must be a structured snapshot')
      assert.ok(Array.isArray(carrier.source.sections), label + ': the snapshot must record its sections')
      const section = carrier.source.sections.find((candidate) => candidate.text.includes(markers[0]))
      assert.ok(section, label + ': the chart must be one named snapshot section')
      if (pluginName) assert.equal(section.name, pluginName, label + ': the snapshot section must be the registered plugin context')
      for (const marker of markers) {
        assert.ok(textOf(carrier.content).includes(marker), label + ': model-visible snapshot text must include ' + marker)
        assert.ok(section.text.includes(marker), label + ': snapshot section must include ' + marker)
      }
      // No duplicate block: a unique clinical fact occurs once in the model-visible body.
      if (markers[1]) assert.equal(countOf(body, markers[1]), 1, label + ': ' + markers[1] + ' must be injected exactly once in this request')
    }
    for (const marker of absent) {
      assert.ok(!body.includes(marker), label + ': stale clinical input ' + marker + ' must not reach the model')
      assert.ok(!snapshots.some((message) => textOf(message.content).includes(marker)), label + ': stale ' + marker + ' must not survive in a snapshot')
      assert.ok(!assembled.contexts.some((context) => context.text.includes(marker)), label + ': stale ' + marker + ' must not survive in assembly')
      if (pluginName) assert.ok(!assembled.contexts.some((context) => context.name === pluginName && context.text.includes(marker)), label + ': the plugin context must not carry ' + marker)
    }

    const promptMessage = userMessages.find((message) => textOf(message.content).includes(PROMPT_MARKER))
    assert.ok(promptMessage, label + ': the submitted prompt must be a real user message')
    assert.notEqual(promptMessage.source?.kind, 'runtime-context', label + ': the submitted prompt is user input, not runtime context')

    const durable = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'runtime-context')
    if (markers.length > 0) {
      assert.ok(durable.length >= 1, label + ': the session must persist the runtime-context user message')
      assert.ok(durable.some((event) => textOf(event.data.content).includes(markers[0])), label + ': the persisted message must carry the chart')
    } else {
      assert.ok(!durable.some((event) => textOf(event.data.content).includes('Kim Cheolsu')), label + ': a cleared mechanism must not persist chart text')
      if (pluginName) assert.ok(!durable.some((event) => (event.data.source.sections ?? []).some((section) => section.name === pluginName)), label + ': a cleared mechanism must not persist its section')
    }

    const end = events.findLast((event) => event.type === 'turn/end')
    assert.ok(end, label + ': the real turn must settle')
    assert.equal(end.data?.reason?.kind, 'completed', label + ': the real turn must complete')
    const assistant = events.findLast((event) => event.type === 'assistant/message')
    assert.ok(assistant, label + ': the turn must record an assistant message')
    assert.equal(textOf(assistant.data.message.content), answer, label + ': the final answer must be the deterministic response')
    return {requests, events, pluginName}
  }

  // Turn 1: chart A seeded before the turn reaches the model.
  const first = await turn('chart-a', CHART_A, ['Hong Gildong', 'Type 2 diabetes', 'Penicillin'], [])
  // Turn 2: a different patient replaces the context (state-driven, not a static prompt).
  await turn('chart-b', CHART_B, ['Kim Cheolsu', 'Atrial fibrillation', 'Warfarin'], ['Hong Gildong', 'Type 2 diabetes', 'Penicillin'])
  // Turn 3: counterexample — clearing the mechanism removes the block from both the
  // model-visible request and the persisted session.
  await turn('cleared', null, [], ['Kim Cheolsu', 'Atrial fibrillation', 'Warfarin'])

  assert.ok(first.requests.length === 1, 'the first turn must have used exactly the declared response sequence')
}

/** Fixture/expectation consistency data for preflight.mjs; unused by the host checks. */
export const __fixtures = {CHART_A, CHART_B, BULK, LONG, EXPECTED, detail}