// LOCKED: false
/**
 * Independent admission check for the sectioned-memory / layered-retrieval
 * context-memory Entry. Control flow derived from the paper, not from the
 * generated source:
 *
 *  - BioResearcher Section 3.3: a long paper becomes ONE report split into
 *    sections keyed by first-level heading; each section carries heading,
 *    outline, steps, granular implementation details and results, and sections
 *    are processed independently.
 *  - BioResearcher Sections 3.3-3.4: fine-grained retrieval happens in three
 *    ordered granularities (headings -> outlines -> implementation details) so
 *    irrelevant material never reaches the designer.
 *  - BioResearcher Sections 3.4: summaries of earlier protocol sections are
 *    injected as rolling context while the next section is generated.
 *  - The declared integration contract of this Entry: registered
 *    `ctx.systemPrompt.section` / `ctx.systemPrompt.context` contributions with
 *    a fixed prefix, whose assembled text reflects the latest memory state
 *    immediately.
 *
 * This module imports nothing. The DSH probe supplies the real host context, a
 * counting `assert`, and (in the integration profile) `runTask`. Pure functions
 * of the plug-in are exercised by its own node:test self-test; here every
 * expectation is driven through the real registered service and the real
 * ordered prompt registry, plus real Agent turns. No model is called.
 */

const ROLE = 'contextMemory'
const PREFIX = 'bioresearcherSectionedMemory'
const SERVICE_NAME = PREFIX + 'Service'
const GRANULARITIES = ['headings', 'outlines', 'details']
const NONCE = Math.random().toString(36).slice(2, 10).toUpperCase()
const TASK_MARKER = `INDEPENDENT-SECTIONED-MEMORY-${NONCE}`

const mark = (label) => `IND-${NONCE}-${label}`

// Three sections: content is deliberately disjoint so layer isolation and
// cross-section independence can be verified by counting, not by judgement.
const REPORT = {
  title: 'Independent sectioned memory report',
  sections: [
    {
      heading: 'Alpha Data Collection',
      outline: ['Collect bulk RNA-seq cohort'],
      steps: ['Download GSE21122 series matrix'],
      details: ['FastQC quality control with Phred 30 threshold'],
      results: ['Collected 80 primary cases'],
    },
    {
      heading: 'Beta Differential Expression',
      outline: ['Identify DEGs with DESeq2'],
      steps: ['Run DESeq2 on raw counts'],
      details: ['Apply Benjamini-Hochberg correction'],
      results: ['Found 120 DEGs'],
    },
    {
      heading: 'Gamma Immune Clustering',
      outline: ['Cluster immune cells with Seurat'],
      steps: ['Run Harmony integration'],
      details: ['Exclude cells above 15 percent mitochondrial reads'],
      results: ['Identified 6 immune clusters'],
    },
  ],
}

const SECTION_HEADINGS = REPORT.sections.map((section) => section.heading)
const SUMMARY_A = `${mark('SUMMARY-A')}: data collection finished for 80 cases`
const SUMMARY_B = `${mark('SUMMARY-B')}: DESeq2 identified 120 DEGs`

/** Text blocks of one message or tool result; ignores non-text blocks. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Model-visible text of one raw DSH request: message text blocks only. */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content)).join('\n')
}

/** Combined text of the real assembled prompt (sections and dynamic contexts). */
function assembledText(assembly) {
  const parts = []
  for (const section of (assembly && assembly.sections) || []) {
    if (section && typeof section.text === 'string') parts.push(section.text)
  }
  for (const context of (assembly && assembly.contexts) || []) {
    if (context && typeof context.text === 'string') parts.push(context.text)
  }
  return parts.join('\n')
}

/** Names this Entry contributes to the ordered prompt registry (prefixed). */
function pluginNames(assembly, kind) {
  const list = (assembly && assembly[kind]) || []
  return list.filter((entry) => entry && typeof entry.name === 'string' && entry.name.startsWith(PREFIX))
}

function countIn(text, needle) {
  let count = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at === -1) return count
    count += 1
    from = at + needle.length
  }
}

function normalize(text) {
  return String(text === undefined || text === null ? '' : text).toLowerCase().replace(/\s+/g, ' ').trim()
}

/** Locate the installed service through the real reflection layer. */
function resolveService(ctx, assert) {
  const reflect = ctx && ctx.reflect
  assert.ok(reflect && typeof reflect.get === 'function', 'the check needs the real ctx.reflect service lookup')
  let service = reflect.get(SERVICE_NAME)
  if (!service && reflect.props && typeof reflect.props === 'object') {
    // Tolerate only a renamed registration: still require the real service value,
    // never enumerate the symbol-keyed implementation store.
    for (const key of Object.keys(reflect.props)) {
      if (!/sectioned.*memor|memor.*sectioned/i.test(key)) continue
      const candidate = reflect.get(key)
      if (candidate && typeof candidate === 'object') {
        service = candidate
        break
      }
    }
  }
  assert.ok(service && typeof service === 'object', `installed Profile must publish the sectioned-memory service ${SERVICE_NAME}`)
  for (const method of ['addReport', 'getReport', 'listReports', 'addSummary', 'getSummaries', 'retrieve', 'rollingContext']) {
    assert.equal(typeof service[method], 'function', `sectioned-memory service must expose ${method}()`)
  }
  return service
}

/** Flatten a layered retrieval result into {granularity, fragment} records. */
function flatten(layered) {
  const flat = []
  for (const layer of layered.layers) {
    for (const fragment of layer.fragments) flat.push({granularity: layer.granularity, fragment})
  }
  return flat
}

/** Attribute a retrieval fragment to the fixture section it came from. */
function sectionOfFragment(fragment) {
  if (!fragment || typeof fragment !== 'object') return null
  const heading = typeof fragment.heading === 'string' ? fragment.heading : ''
  const direct = REPORT.sections.find((section) => section.heading === heading)
  if (direct) return direct
  const text = typeof fragment.text === 'string' ? fragment.text : ''
  const embedded = REPORT.sections.find((section) => text.includes(section.heading))
  if (embedded) return embedded
  const sectionId = typeof fragment.sectionId === 'string' ? fragment.sectionId : ''
  const suffix = /-sec-(\d+)$/.exec(sectionId)
  if (suffix) return REPORT.sections[Number(suffix[1])] || null
  return null
}

/** The fragment must carry its own granularity's content, with optional analysis. */
function assertGranularityContent(assert, record, label) {
  const section = sectionOfFragment(record.fragment)
  assert.ok(section, `${label}: every fragment must keep its section identity (heading or sectionId), got: ${JSON.stringify(record.fragment).slice(0, 200)}`)
  const text = normalize(record.fragment.text)
  const own = record.granularity === 'headings'
    ? [section.heading]
    : record.granularity === 'outlines'
      ? section.outline
      : [...section.details, ...section.steps]
  const hit = own.some((line) => text.includes(normalize(line)))
  assert.ok(hit, `${label}: a ${record.granularity} fragment of "${section.heading}" must contain that granularity's text, got: ${String(record.fragment.text).slice(0, 200)}`)
}

/** Assert the sections array kept the structured unit for every fixture section. */
function assertStoredStructure(assert, stored, label) {
  assert.ok(stored && Array.isArray(stored.sections), `${label}: report must expose a sections array`)
  assert.equal(stored.sections.length, REPORT.sections.length, `${label}: all sections must be stored`)
  REPORT.sections.forEach((expected, index) => {
    const actual = JSON.stringify(stored.sections[index] || {})
    assert.ok(actual.includes(expected.heading), `${label}: section ${index} must keep its heading "${expected.heading}"`)
    for (const line of [expected.outline[0], expected.steps[0], expected.details[0], expected.results[0]]) {
      assert.ok(actual.includes(line), `${label}: section "${expected.heading}" must keep "${line}"`)
    }
  })
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, `this Entry is a ${ROLE} mechanism; received role: ${role}`)
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'the host must provide the real systemPrompt registry')
  const service = resolveService(ctx, assert)

  const reportId = `ind-${NONCE}-main`
  const otherId = `ind-${NONCE}-other`

  // Baseline assembly before any memory exists: the prefixed section is
  // registered from load time and carries no fixture content yet.
  const baseline = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(baseline.sections) && Array.isArray(baseline.contexts), 'assemble must return sections and contexts')
  assert.ok(
    pluginNames(baseline, 'sections').length + pluginNames(baseline, 'contexts').length >= 1,
    `the Entry must register a ${PREFIX}* system prompt contribution from load time`,
  )
  assert.ok(!assembledText(baseline).includes(SECTION_HEADINGS[0]), 'baseline prompt must not already contain fixture headings')

  // ---- Structured sectioned memory units (one report, sections independent).
  service.addReport(reportId, REPORT)
  assert.ok(service.listReports().includes(reportId), 'listReports must expose the stored report id')
  const stored = service.getReport(reportId)
  assertStoredStructure(assert, stored, 'main report')

  // A second report must not mutate or leak into the first one.
  const secondReport = {
    title: 'Independent second report',
    sections: [{
      heading: 'Delta Radiotherapy Response',
      outline: ['Assess radiosensitivity with clonogenic assays'],
      steps: ['Fit surviving fraction curves'],
      details: ['Normalise to untreated controls'],
      results: ['Two radiosensitive clusters'],
    }],
  }
  service.addReport(otherId, secondReport)
  assert.equal(JSON.stringify(service.getReport(reportId)), JSON.stringify(stored), 'adding a report must not mutate an existing report')
  assert.equal(service.retrieve(otherId, 'phred').totalFragments, 0, 'retrieval must be scoped to the requested report')
  assert.equal(service.retrieve(reportId, 'clonogenic').totalFragments, 0, 'retrieval must not leak another report\'s sections')

  // ---- Layered granularity retrieval (headings -> outlines -> details).
  const layered = service.retrieve(reportId, 'deseq2')
  assert.ok(layered && Array.isArray(layered.layers), 'retrieve must return ordered layers')
  assert.deepEqual(layered.layers.map((layer) => layer.granularity), GRANULARITIES.slice(0, layered.layers.length), 'layers must follow the headings -> outlines -> details order')
  const flat = flatten(layered)
  assert.equal(layered.totalFragments, flat.length, 'totalFragments must equal the number of returned fragments')
  for (const record of flat) assertGranularityContent(assert, record, 'deseq2 retrieval')
  assert.ok(flat.some((record) => record.granularity === 'outlines' && /deseq2/i.test(String(record.fragment.text))), 'a heading-outline layer must return the outline that mentions DESeq2')

  // A token present only in implementation details must never surface in the
  // coarse heading/outline layers.
  const detailOnly = service.retrieve(reportId, 'phred')
  const detailFlat = flatten(detailOnly)
  assert.equal(detailOnly.totalFragments, detailFlat.length, 'phred retrieval: totalFragments must count real fragments')
  assert.ok(detailFlat.length >= 1, 'phred must be retrievable from the implementation-detail layer')
  assert.ok(detailFlat.every((record) => record.granularity === 'details'), 'implementation-only tokens must not leak into heading or outline layers')
  assert.ok(detailFlat.every((record) => /fastqc|phred/i.test(String(record.fragment.text))), 'detail fragments must carry the matching implementation text')

  // Empty query returns all granularities; unknown query returns nothing.
  const everything = service.retrieve(reportId, '')
  const headingLayer = (everything.layers.find((layer) => layer.granularity === 'headings') || {}).fragments || []
  assert.ok(headingLayer.length >= 1, 'an unconstrained query must at least return one heading fragment')
  for (const fragment of headingLayer) assertGranularityContent(assert, {granularity: 'headings', fragment}, 'unconstrained retrieval')
  assert.equal(service.retrieve(reportId, `absent-${NONCE}-token`).totalFragments, 0, 'a query matching no content must return no fragments')

  // Counterexample: unknown report and malformed inputs are rejected, not
  // silently ignored.
  assert.throws(() => service.retrieve(`missing-${NONCE}`, 'x'), 'retrieval from an unknown report must fail')
  assert.throws(() => service.addReport(`bad-${NONCE}`, {sections: []}), 'a report without sections must be rejected')
  assert.throws(() => service.addReport('', REPORT), 'an empty report id must be rejected')
  assert.throws(() => service.addSummary('   '), 'an empty summary must be rejected')

  // ---- Rolling summary injected as context of the following sections.
  service.addSummary(SUMMARY_A)
  const afterFirstSummary = await ctx.systemPrompt.assemble({})
  assert.ok(assembledText(afterFirstSummary).includes(SUMMARY_A), 'the rolling summary must be visible in the assembled prompt')

  const series = []
  for (let index = 0; index < 8; index += 1) {
    const text = `${mark('SERIES-' + index)}: section ${index} summarised`
    service.addSummary(text)
    series.push(text)
  }
  assert.equal(service.getSummaries().length, series.length + 1, 'getSummaries must report every added summary')

  const rolling = service.rollingContext()
  assert.equal(typeof rolling, 'string', 'rollingContext must render a prompt-ready string')
  const present = series.map((text) => rolling.includes(text))
  assert.ok(present[present.length - 1], 'the newest summary must always stay in the rolling context')
  const firstKept = present.indexOf(true)
  assert.ok(firstKept !== -1, 'the rolling context must keep at least the newest summary')
  present.forEach((kept, index) => {
    if (index < firstKept) assert.ok(!kept, 'rolling context may only drop the oldest summaries, not keep gaps')
    else assert.ok(kept, 'rolling context must keep a contiguous suffix of recent summaries')
  })

  // ---- assemble reflects the latest state immediately (no restart, no
  // stale cache): report ids, headings and the newest summary appear after the
  // state mutation and the retrieval context lists every report's headings.
  const latest = await ctx.systemPrompt.assemble({})
  const latestText = assembledText(latest)
  assert.ok(pluginNames(latest, 'sections').length >= 1, 'prefixed section must stay registered')
  assert.ok(pluginNames(latest, 'contexts').length >= 1, `the Entry must register a ${PREFIX}* dynamic context once memory exists`)
  assert.ok(latestText.includes(reportId), 'the assembled prompt must expose the stored report id')
  assert.ok(latestText.includes(otherId), 'the assembled prompt must expose every stored report id')
  for (const heading of SECTION_HEADINGS) assert.ok(latestText.includes(heading), `assembled prompt must list the heading "${heading}"`)
  assert.equal(countIn(latestText, series[series.length - 1]), 1, 'the newest rolling summary must be injected exactly once per assembled prompt')
  assert.notEqual(latestText, assembledText(baseline), 'assembled prompt must change after the memory state changes')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(role, ROLE, `this Entry is a ${ROLE} mechanism; received role: ${role}`)
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the installed Entry identity')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const service = resolveService(ctx, assert)

  const firstReportId = `task-${NONCE}-main`
  const secondReportId = `task-${NONCE}-second`
  const firstSummary = `${mark('TASK-SUMMARY-A')}: preprocessing of the RNA-seq cohort finished`
  const secondSummary = `${mark('TASK-SUMMARY-B')}: differential expression identified 120 genes`

  // Phase 1: real service state is placed before a real Agent turn; the turn
  // must see the injected sectioned memory in its model-visible prompt.
  const firstPrompt = `${TASK_MARKER} phase-1: restate the injected memory headlines.`
  const firstAnswer = `${TASK_MARKER} phase-1 acknowledged: Alpha Data Collection is loaded.`
  const firstTurn = await runTask({
    prompt: firstPrompt,
    responses: [firstAnswer],
    before() {
      service.addReport(firstReportId, REPORT)
      service.addSummary(firstSummary)
    },
    after(agent, {requests}) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the Agent turn must make at least one real model request')
      const visible = requestText(requests[0])
      assert.ok(visible.includes(firstSummary), 'the first model request must carry the rolling summary of the prior section')
      assert.ok(visible.includes(SECTION_HEADINGS[1]), 'the first model request must carry the retrieved section headings')
    },
  })

  assert.ok(Array.isArray(firstTurn.requests) && firstTurn.requests.length >= 1, 'runTask must return the real model requests')
  const firstVisible = requestText(firstTurn.requests[0])
  assert.ok(firstVisible.includes(firstPrompt), 'the model request must carry the submitted prompt')
  assert.ok(firstVisible.includes(firstReportId), 'the model request must expose the stored report id')
  for (const heading of SECTION_HEADINGS) {
    assert.ok(firstVisible.includes(heading), `the model request must expose the section heading "${heading}"`)
  }
  assert.equal(countIn(firstVisible, firstSummary), 1, 'the rolling summary must be injected exactly once into the first model request')
  const firstAnswerEvent = (firstTurn.events || []).filter((event) => event.type === 'assistant/message').at(-1)
  assert.ok(firstAnswerEvent, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(firstAnswerEvent.data && firstAnswerEvent.data.message && firstAnswerEvent.data.message.content), firstAnswer, 'the final answer must be the deterministic model response')

  // The live registry must agree with what the model was shown.
  const duringFirstTurn = assembledText(await ctx.systemPrompt.assemble({}))
  assert.ok(duringFirstTurn.includes(firstSummary), 'the real assembled prompt must contain the injected summary before/after the turn')
  assert.equal(countIn(duringFirstTurn, firstSummary), 1, 'the service state must inject the summary once, independent of request metadata')

  // Phase 2: another real state change must reach the next real Agent turn.
  service.addSummary(secondSummary)
  service.addReport(secondReportId, {
    title: 'Second task report',
    sections: [{
      heading: 'Delta Radiotherapy Response',
      outline: ['Assess radiosensitivity with clonogenic assays'],
      steps: ['Fit surviving fraction curves'],
      details: ['Normalise to untreated controls'],
      results: ['Two radiosensitive clusters'],
    }],
  })

  const secondPrompt = `${TASK_MARKER} phase-2: confirm the updated memory.`
  const secondAnswer = `${TASK_MARKER} phase-2 acknowledged: updated memory is visible.`
  const secondTurn = await runTask({
    prompt: secondPrompt,
    responses: [secondAnswer],
    after(agent, {requests}) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the second Agent turn must make at least one real model request')
      const visible = requestText(requests[0])
      assert.ok(visible.includes(secondSummary), 'the second model request must carry the newly generated section summary')
      assert.ok(visible.includes(secondReportId), 'the second model request must carry the report added before it')
    },
  })

  const secondVisible = requestText(secondTurn.requests[0])
  assert.ok(secondVisible.includes(secondPrompt), 'the second model request must carry the submitted prompt')
  assert.ok(secondVisible.includes(secondSummary), 'the new rolling summary must be injected into the second model request')
  assert.equal(countIn(secondVisible, secondSummary), 1, 'the new summary must be injected exactly once per request, independent of source metadata')
  assert.ok(secondVisible.includes(secondReportId), 'the report added for this phase must be visible')
  assert.ok(secondVisible.includes(firstReportId), 'previously stored memory must accumulate, not disappear')
  assert.notEqual(secondVisible, firstVisible, 'the memory state change must change the model-visible context of the next turn')
  const secondAnswerEvent = (secondTurn.events || []).filter((event) => event.type === 'assistant/message').at(-1)
  assert.ok(secondAnswerEvent, 'the second Agent turn must record a final assistant message')
  assert.equal(textOf(secondAnswerEvent.data && secondAnswerEvent.data.message && secondAnswerEvent.data.message.content), secondAnswer, 'the second final answer must be the deterministic model response')
}