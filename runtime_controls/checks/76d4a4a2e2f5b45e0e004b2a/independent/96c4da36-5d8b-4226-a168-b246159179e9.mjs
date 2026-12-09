// LOCKED: false
// Independent host-behavior acceptance for the EMR-AGENT Schema Guideline / Data
// Sufficiency / CMA context-memory plugin (role: contextMemory).
//
// It never imports the plugin source or its self-tests. runtimeCheck drives only the
// service and systemPrompt interfaces the installed plugin registers in a real DSH
// Profile; integrationCheck drives two real Agent turns through runTask. Paper basis:
// Section 3.1 (Schema Guideline working memory), Section 3.2 SQL-based Observation ->
// Data Sufficiency Check -> Schema Update (paragraph- and sentence-bounded guideline),
// Section 3.3 Candidates Matching (similarity threshold, equal score is kept), and
// Section 5.1 (15-sentence guideline cap, 6-sentence delta, threshold 90).

const PREFIX = 'emrAgentSchemaMemory'
const SERVICE = `${PREFIX}.memory`
const WORKING_MEMORY = `${PREFIX}.workingMemory`
const GUIDELINE_SECTION = `${PREFIX}.guideline`

// Requests / documents / guideline text (paper inputs: user request, database manual,
// evaluation memo, schema metadata).
const REQUEST = 'Include only adult male ICU stays; exclude pediatric and female stays.'
const DOCUMENT = 'The patients table stores sex as a numeric code. Code 21 means Female and 22 means Male.'
const SHORT_GUIDELINE = 'Sex codes are unknown. Age is stored as an integer.'
const LONG_GUIDELINE = Array.from({length: 20}, (_, index) => `Fact ${String(index + 1).padStart(2, '0')} is recorded.`).join(' ')

// Observation fixtures. NEW_COLUMN is absent from the seeded schema, so the new-column /
// Schema Update case is genuinely driven by the observation the check itself supplies.
const NEW_VALUE = 'sex-code-77'
const DUP_VALUE = 'sex-code-88'
const NEW_COLUMN = 'marital_status_code'
const NEW_COLUMN_VALUE = 'single-code'
const NEW_TABLE = 'lab_items'
const NEW_TABLE_COLUMN = 'item_name'
const NEW_TABLE_VALUE = 'Glucose'
const CAP_COLUMN = 'outcome_code'
const CAP_VALUE = 'outcome-code-99'

const DUP_SQL_A = 'SELECT DISTINCT sex FROM patients'
const DUP_SQL_B = '  select   DISTINCT sex  from patients ; '
const COLUMN_SQL = 'SELECT DISTINCT marital_status_code FROM patients'
const REPEAT_COLUMN_SQL = 'SELECT DISTINCT marital_status_code FROM patients LIMIT 1'
const TABLE_SQL = 'SELECT DISTINCT item_name FROM lab_items'
const NOVEL_SQL = 'SELECT DISTINCT marital_status_code FROM patients LIMIT 5'
const CAP_SQL = 'SELECT DISTINCT outcome_code FROM patients'
const ERROR_SQL_1 = 'SELECT missing_col FROM patients'
const ERROR_SQL_2 = 'SELECT other_missing_col FROM patients'
const INVALID_SQL = 'SELECT age FROM patients WHERE age = 25'

const SCHEMA = [{name: 'patients', columns: [{name: 'sex', samples: [21, 22]}, {name: 'age', samples: [25]}]}]
const CANDIDATE_SCALARS = Array.from({length: 25}, (_, index) => `cand-${index + 1}`)
const SCORES = [95, 90, 89, 40]

export const fixtures = Object.freeze({
  prefix: PREFIX,
  service: SERVICE,
  workingMemory: WORKING_MEMORY,
  guidelineSection: GUIDELINE_SECTION,
  request: REQUEST,
  document: DOCUMENT,
  shortGuideline: SHORT_GUIDELINE,
  longGuideline: LONG_GUIDELINE,
  newValue: NEW_VALUE,
  duplicateValue: DUP_VALUE,
  newColumn: NEW_COLUMN,
  newColumnValue: NEW_COLUMN_VALUE,
  newTable: NEW_TABLE,
  newTableColumn: NEW_TABLE_COLUMN,
  newTableValue: NEW_TABLE_VALUE,
  capColumn: CAP_COLUMN,
  capValue: CAP_VALUE,
  duplicateSql: DUP_SQL_A,
  duplicateSqlVariant: DUP_SQL_B,
  columnSql: COLUMN_SQL,
  repeatColumnSql: REPEAT_COLUMN_SQL,
  tableSql: TABLE_SQL,
  novelSql: NOVEL_SQL,
  capSql: CAP_SQL,
  errorSql: ERROR_SQL_1,
  repeatedErrorSql: ERROR_SQL_2,
  invalidSql: INVALID_SQL,
  initialColumns: ['sex', 'age'],
  initialSamples: ['21', '22', '25'],
  acceptedValues: [NEW_VALUE, NEW_COLUMN_VALUE, NEW_TABLE_VALUE],
  scores: SCORES,
  defaultThreshold: 90,
  acceptedCount: 4,
  rejectedCount: 3,
  knownValuesMin: 6,
  knownColumnsMin: 4,
  observationCount: 7,
  candidateScalars: CANDIDATE_SCALARS,
  candidateRenderLimit: 20,
})

function splitSentences(text) {
  return String(text == null ? '' : text)
    .split(/(?<=[.!?])\s+/)
    .map(sentence => sentence.trim())
    .filter(Boolean)
}

function sentenceCount(text) {
  return splitSentences(text).length
}

function renderAssembly(assembly) {
  const sections = (assembly?.sections ?? []).map(section => String(section?.text ?? ''))
  const contexts = (assembly?.contexts ?? []).map(context => String(context?.text ?? ''))
  return {sections, contexts, text: [...contexts, ...sections].join('\n\n')}
}

function contextText(assembly, name, assert) {
  assert.ok(Array.isArray(assembly?.contexts), 'systemPrompt.assemble() must return named contexts')
  const match = assembly.contexts.find(context => context?.name === name)
  assert.ok(match, `assembled prompt is missing context "${name}"`)
  return String(match.text ?? '')
}

function sectionText(assembly, name, assert) {
  assert.ok(Array.isArray(assembly?.sections), 'systemPrompt.assemble() must return named sections')
  const match = assembly.sections.find(section => section?.name === name)
  assert.ok(match, `assembled prompt is missing section "${name}"`)
  return String(match.text ?? '')
}

// Only explicit text blocks of model messages are inspected; metadata that repeats the
// same context is never used as evidence of a plugin contribution.
function messageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function requestText(request) {
  return (request?.messages ?? []).map(message => messageText(message?.content)).filter(Boolean).join('\n')
}

function lineStartingWith(text, prefix, assert) {
  const line = String(text).split('\n').map(part => part.trim()).find(part => part.startsWith(prefix))
  assert.ok(line, `model-visible context must expose a line starting with "${prefix}"`)
  return line
}

function candidateLines(text) {
  return String(text).split('\n').map(line => line.trim()).filter(line => line.startsWith('- cand-'))
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx?.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'host must expose async systemPrompt.assemble()')
  assert.ok(ctx?.reflect && typeof ctx.reflect.get === 'function', 'host must expose reflect.get()')

  const memory = ctx.reflect.get(SERVICE)
  assert.ok(memory && typeof memory === 'object', `installed plugin must register the declared service "${SERVICE}"`)
  for (const method of ['setRequest', 'addDocument', 'setSchema', 'setGuideline', 'hasObservation', 'recordObservation',
    'previousObservations', 'filterNewQueries', 'addCandidates', 'filterCandidatesByScore', 'snapshot']) {
    assert.equal(typeof memory[method], 'function', `context-memory service is missing ${method}()`)
  }

  // Paper inputs: user request, documents (manual + evaluation memo), schema metadata.
  memory.setRequest(REQUEST)
  memory.addDocument({name: 'schema-notes', text: DOCUMENT})
  assert.equal(memory.setSchema(SCHEMA), 1, 'schema metadata must be registered as one table')
  let snap = memory.snapshot()
  assert.equal(snap.request, REQUEST, 'the user request must be retained in working memory')
  assert.ok(Array.isArray(snap.documents) && snap.documents.some(doc => String(doc.text ?? '').includes('numeric code')),
    'the added document must be retained in the working memory')
  assert.ok(Array.isArray(snap.schema) && snap.schema.some(table => table.name === 'patients' &&
    table.columns.some(column => column.name === 'sex')), 'seeded schema metadata must be retained')

  // Guideline working memory is bounded to 15 sentences; a normal guideline replaces it.
  memory.setGuideline(LONG_GUIDELINE)
  snap = memory.snapshot()
  assert.equal(sentenceCount(snap.guideline), 15, 'guideline working memory must be capped at 15 sentences')
  assert.ok(snap.guideline.includes('Fact 01'), 'the bounded guideline must keep guideline content')
  memory.setGuideline(SHORT_GUIDELINE)
  snap = memory.snapshot()
  assert.equal(sentenceCount(snap.guideline), 2, 'setting a shorter guideline must replace, not append to, working memory')
  assert.ok(snap.guideline.includes('Sex codes are unknown.'))

  // Every assemble must expose the current memory through prefixed contributions.
  const initialAssembly = await ctx.systemPrompt.assemble({})
  const working0 = contextText(initialAssembly, WORKING_MEMORY, assert)
  assert.ok(working0.includes(REQUEST), 'working-memory context must reflect the current request')
  assert.ok(working0.includes(DOCUMENT), 'working-memory context must reflect added documents')
  const schema0 = lineStartingWith(working0, 'Selected schema:', assert)
  assert.ok(schema0.includes('patients(') && schema0.includes('sex [21, 22]') && schema0.includes('age [25]'),
    'working-memory context must render the selected schema with its sample values')
  assert.ok(working0.includes('Schema guideline:') && working0.includes('Sex codes are unknown.'),
    'working-memory context must render the current guideline')
  const guideline0 = sectionText(initialAssembly, GUIDELINE_SECTION, assert)
  assert.ok(guideline0.includes('Schema guideline') && guideline0.includes('Sex codes are unknown.'),
    'the prefixed system-prompt guideline section must reflect the current guideline')

  // Data Sufficiency Check: schema-seeded values/columns are not new information.
  const noNew = memory.recordObservation({sql: INVALID_SQL, rows: [{age: 25}]})
  assert.equal(noNew.accepted, false, 'an observation whose values and columns are already known must be rejected')
  assert.equal(noNew.delta ?? '', '', 'a rejected observation must not produce a guideline delta')

  // Accepted observation: new value -> bounded delta -> merged guideline.
  const accepted = memory.recordObservation({sql: DUP_SQL_A, rows: [{sex: NEW_VALUE}]})
  assert.equal(accepted.accepted, true, 'an observation containing a new value must be accepted')
  assert.ok(typeof accepted.delta === 'string' && accepted.delta.length > 0, 'an accepted observation must produce a delta')
  assert.ok(sentenceCount(accepted.delta) <= 6, 'an accepted observation delta must be at most 6 sentences (paper: <6 sentences)')
  snap = memory.snapshot()
  assert.ok(snap.guideline.includes(NEW_VALUE), 'accepted new information must be merged into the guideline')
  assert.ok(snap.guideline.includes('Sex codes are unknown.'), 'merging must append to, not replace, the existing guideline')
  assert.ok(sentenceCount(snap.guideline) <= 15, 'merging must keep the guideline within 15 sentences')

  // Previous observations are normalized for dedupe; duplicate rows never become visible.
  const duplicate = memory.recordObservation({sql: DUP_SQL_B, rows: [{sex: DUP_VALUE}]})
  assert.equal(duplicate.accepted, false, 'a whitespace/case-normalized duplicate observation must be rejected')
  assert.equal(duplicate.reason, 'duplicate-observation', 'duplicates must be classified as duplicate-observation')
  snap = memory.snapshot()
  assert.equal(snap.stats.duplicateObservations, 1, 'duplicate observations must be counted separately')
  assert.ok(!snap.guideline.includes(DUP_VALUE), 'rows from a duplicate observation must not enter the guideline')
  assert.equal(memory.hasObservation(DUP_SQL_B), true, 'normalized duplicate detection must be queryable')

  // Invalid observations are refused without changing acceptance counters.
  assert.equal(memory.recordObservation(null).accepted, false, 'a null observation must be rejected')
  assert.equal(memory.recordObservation({}).accepted, false, 'an observation without SQL must be rejected')
  assert.equal(memory.recordObservation({sql: '   '}).accepted, false, 'a blank SQL observation must be rejected')

  // Schema Update (known table): a new column plus new value is accepted and folded into
  // the Selected Schema registry because the observation explicitly names its table.
  const column = memory.recordObservation({
    sql: COLUMN_SQL,
    table: 'patients',
    rows: [{[NEW_COLUMN]: NEW_COLUMN_VALUE}],
  })
  assert.equal(column.accepted, true, 'an observation exposing a new column and value must be accepted')
  assert.equal(column.addedTable, false, 'the known table must not be re-registered')
  assert.deepEqual(column.addedColumns, [NEW_COLUMN], 'the new column must be folded into the selected schema')
  snap = memory.snapshot()
  const patients = snap.schema.find(table => table.name === 'patients')
  assert.ok(patients, 'the seeded table must remain in the selected schema')
  const addedColumn = patients.columns.find(c => c.name === NEW_COLUMN)
  assert.ok(addedColumn, 'Schema Update must register the observed column in the selected schema')
  assert.deepEqual(addedColumn.samples, [NEW_COLUMN_VALUE],
    'Schema Update must register the observed sample values for the new column')
  assert.ok(snap.guideline.includes(NEW_COLUMN), 'the new observed column must be merged into the guideline')

  // Repeating the now-registered discovery is not new information (registry is authoritative).
  const repeatColumn = memory.recordObservation({
    sql: REPEAT_COLUMN_SQL,
    table: 'patients',
    rows: [{[NEW_COLUMN]: NEW_COLUMN_VALUE}],
  })
  assert.equal(repeatColumn.accepted, false, 'a discovery already merged into the selected schema must not be re-accepted')
  assert.equal(repeatColumn.reason, 'no-new-information')

  // Schema Update (unknown table): the explicitly declared table is registered too.
  const newTable = memory.recordObservation({
    sql: TABLE_SQL,
    table: NEW_TABLE,
    rows: [{[NEW_TABLE_COLUMN]: NEW_TABLE_VALUE}],
  })
  assert.equal(newTable.accepted, true, 'an observation declaring an unregistered table is new information (paper: Schema Update)')
  assert.equal(newTable.addedTable, true, 'the unknown table must be added to the selected schema')
  snap = memory.snapshot()
  const labTable = snap.schema.find(table => table.name === NEW_TABLE)
  assert.ok(labTable, 'the observed table must be registered in the selected schema')
  assert.deepEqual(labTable.columns.map(c => c.name), [NEW_TABLE_COLUMN])
  assert.deepEqual(labTable.columns[0].samples, [NEW_TABLE_VALUE])

  // Error Feedback classes: a new class is new information once; repeating it is not.
  const firstError = memory.recordObservation({sql: ERROR_SQL_1, error: 'column "missing_col" does not exist'})
  assert.equal(firstError.accepted, true, 'a new error class must be accepted as new information')
  const repeatedError = memory.recordObservation({sql: ERROR_SQL_2, error: 'column "other_missing_col" does not exist'})
  assert.equal(repeatedError.accepted, false, 'repeating a known error class must not be accepted again')
  snap = memory.snapshot()
  assert.deepEqual(snap.stats.knownErrors, ['schema'], 'the observed error class must be registered exactly once')

  // Accounting derived from the sequence above: 4 accepted, 3 rejected, one duplicate.
  assert.equal(snap.stats.acceptedObservations, 4, 'accepted observations: value, column, table, first error class')
  assert.equal(snap.stats.rejectedObservations, 3, 'rejected observations: seeded-only, repeated column, repeated error class')
  assert.ok(snap.stats.knownValues >= 6, 'known values must include seeded samples plus accepted values')
  assert.ok(snap.stats.knownColumns >= 4, 'known columns must include seeded plus Schema Update columns')
  const previous = memory.previousObservations()
  assert.ok(Array.isArray(previous), 'previousObservations() must return the executed observation SQL list')
  assert.equal(previous.length, 7, 'every executed (non-duplicate) observation is recorded exactly once')
  const sexEntries = previous.filter(sql => String(sql).toLowerCase().includes('sex'))
  assert.equal(sexEntries.length, 1, 'the duplicate sex observation must appear only once in previous observations')
  assert.equal(previous.filter(sql => String(sql) === COLUMN_SQL).length, 1,
    'the accepted new-column SQL must appear exactly once in previous observations')

  const novel = memory.filterNewQueries([DUP_SQL_B, NOVEL_SQL, 'SELECT 1', '   '])
  assert.equal(novel.length, 2, 'filterNewQueries must drop the normalized duplicate and blank entries')
  assert.ok(novel.some(query => String(query).includes(NOVEL_SQL)), 'filterNewQueries keeps the non-executed query')
  assert.ok(novel.some(query => /select\s+1/i.test(String(query))))

  // CMA candidate memory: insertion-order dedupe and a model-visible render bound of 20.
  assert.equal(memory.addCandidates(CANDIDATE_SCALARS), 25, 'distinct candidate rows must be added once each')
  snap = memory.snapshot()
  assert.equal(snap.candidates.length, 25)
  const capAssembly = await ctx.systemPrompt.assemble({})
  const capWorking = contextText(capAssembly, WORKING_MEMORY, assert)
  assert.ok(capWorking.includes('Candidate memory (25)'), 'candidate memory must expose its stored size')
  const capLines = candidateLines(capWorking)
  assert.equal(capLines.length, 20, 'only the first 20 candidate rows may be rendered into model context')
  assert.equal(capLines[0], '- cand-1', 'candidate rendering must preserve insertion order')
  assert.equal(capLines[19], '- cand-20', 'candidate rendering must stop at the 20-row bound')
  assert.ok(!capWorking.includes('- cand-21'), 'candidate rows beyond the render bound must not leak into context')

  // CMA Candidates Matching: content dedupe and threshold-inclusive score filtering.
  assert.equal(memory.addCandidates([{feature: 'Pulse', unit: 'bpm'}, {feature: 'Pulse', unit: 'bpm'}, {feature: 'Glucose', unit: 'mg/dL'}]),
    2, 'duplicate CMA candidate rows must be stored once')
  snap = memory.snapshot()
  assert.equal(snap.candidates.length, 27)
  const threshold = snap.similarityThreshold
  assert.ok(Number.isFinite(threshold) && threshold >= 0 && threshold <= 100, 'similarity threshold must be a finite 0..100 value')
  const scored = [
    {key: 'pulse', score: SCORES[0]},
    {key: 'mid', score: SCORES[2]},
    {key: 'boundary', score: threshold},
    {value: {feature: 'SBP'}, score: threshold},
    {key: 'low', score: SCORES[3]},
    {key: 'not-a-number', score: 'abc'},
  ]
  const kept = memory.filterCandidatesByScore(scored)
  const expectedKeys = scored
    .filter(item => Number.isFinite(Number(item.score)) && Number(item.score) >= threshold)
    .map(item => item.key ?? JSON.stringify(item.value))
  assert.deepEqual(kept.map(item => item.key), expectedKeys,
    'candidate filtering must keep exactly the scores at/above the configured threshold (equal score is kept)')
  assert.ok(kept.every(item => Number(item.score) >= threshold))
  assert.ok(kept.some(item => item.key === 'boundary'), 'a score exactly equal to the threshold must be retained')

  // A later assemble must reflect all mutated memory and never resurrect duplicate rows.
  const finalAssembly = await ctx.systemPrompt.assemble({})
  const working1 = contextText(finalAssembly, WORKING_MEMORY, assert)
  assert.ok(working1.includes(NEW_VALUE), 'later assemblies must expose the accepted value')
  assert.ok(working1.includes(NEW_COLUMN) && working1.includes(NEW_COLUMN_VALUE),
    'later assemblies must expose the accepted column and sample value')
  const schema1 = lineStartingWith(working1, 'Selected schema:', assert)
  assert.ok(schema1.includes(`${NEW_COLUMN} [${NEW_COLUMN_VALUE}]`),
    'the selected schema rendered to the model must contain the Schema Update column with its sample')
  assert.ok(schema1.includes(`${NEW_TABLE}(`), 'the selected schema must contain the Schema Update table')
  assert.ok(working1.includes('Previous observations (7)'), 'later assemblies must expose the observation history')
  assert.ok(working1.includes(`- ${COLUMN_SQL}`), 'the previous-observation list must contain the accepted new-column SQL')
  assert.ok(working1.includes('Candidate memory (27)'), 'later assemblies must expose the CMA candidate memory')
  assert.ok(!working1.includes(DUP_VALUE), 'duplicate observation rows must never become model-visible')
  assert.notEqual(renderAssembly(initialAssembly).text, renderAssembly(finalAssembly).text,
    'mutating the memory must change the assembled working-memory context')

  // Boundary: at the 15-sentence cap, newly accepted information must still reach the model.
  // Dropping it silently would make the Data Sufficiency Check accepted but mechanistically inert.
  memory.setGuideline(LONG_GUIDELINE)
  assert.equal(sentenceCount(memory.snapshot().guideline), 15)
  const capAccepted = memory.recordObservation({sql: CAP_SQL, rows: [{[CAP_COLUMN]: CAP_VALUE}]})
  assert.equal(capAccepted.accepted, true, 'the cap-boundary observation contains a new column and value and must be accepted')
  snap = memory.snapshot()
  assert.ok(sentenceCount(snap.guideline) <= 15, 'the guideline must remain capped after the boundary observation')
  const capAssembly2 = await ctx.systemPrompt.assemble({})
  const capWorking2 = contextText(capAssembly2, WORKING_MEMORY, assert)
  assert.ok(capWorking2.includes(CAP_VALUE),
    'accepted information must remain model-visible when the guideline is at its sentence cap (accepted information cannot be silently dropped)')
  assert.ok(capWorking2.includes('outcome_code'), 'the cap-boundary column must remain model-visible')
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'integration check requires the real host runTask helper')
  assert.ok(ctx?.reflect && typeof ctx.reflect.get === 'function', 'host must expose reflect.get()')

  // Phase 1: baseline real turn. The plugin is installed but its memory is still empty, so
  // its prefixed context/section exist while none of the fixture memory is visible.
  const baseline = await runTask({
    prompt: 'Read the current schema working memory before any observation is stored.',
    responses: ['The current schema working memory has been read.'],
  })
  assert.ok(baseline.requests.length >= 1, 'a real turn must produce at least one model request')
  const baselineText = requestText(baseline.requests[0])
  assert.ok(baselineText.length > 0, 'the baseline model request must carry model-visible text')
  assert.ok(baselineText.includes('Selected schema:'), 'the installed plugin must contribute its prefixed context to a real turn')
  assert.ok(!baselineText.includes(REQUEST), 'baseline request must not contain memory that was not stored yet')
  assert.ok(!baselineText.includes(NEW_VALUE), 'baseline request must not contain the observation value')
  assert.ok(!baselineText.includes(NEW_COLUMN), 'baseline request must not contain the observation column')

  // Phase 2: real turn whose before(agent) mutates the real memory service (the same call
  // the host/orchestrator makes after SQL observation + Data Sufficiency Check).
  const memory = ctx.reflect.get(SERVICE)
  assert.ok(memory && typeof memory === 'object', `installed plugin must register the declared service "${SERVICE}"`)

  let accepted, duplicate, columnObs, kept
  let turnTwoText = ''
  await runTask({
    prompt: 'Generate the next observation SQL from the current schema working memory.',
    responses: ['Observation SQL generated from the current schema working memory.'],
    before: () => {
      memory.setRequest(REQUEST)
      memory.addDocument({name: 'evaluation memo', text: DOCUMENT})
      memory.setSchema(SCHEMA)
      memory.setGuideline(SHORT_GUIDELINE)
      accepted = memory.recordObservation({sql: DUP_SQL_A, rows: [{sex: NEW_VALUE}]})
      duplicate = memory.recordObservation({sql: DUP_SQL_B, rows: [{sex: DUP_VALUE}]})
      // The new-column observation is supplied to the real memory service in THIS profile
      // (the repair-62 defect asserted it without seeding it here). It carries table
      // metadata so the paper's Schema Update step registers the column and samples.
      columnObs = memory.recordObservation({sql: COLUMN_SQL, table: 'patients', rows: [{[NEW_COLUMN]: NEW_COLUMN_VALUE}]})
      memory.addCandidates([{feature: 'Pulse', unit: 'bpm'}, {feature: 'Glucose', unit: 'mg/dL'}])
      const threshold = memory.snapshot().similarityThreshold
      kept = memory.filterCandidatesByScore([{key: 'pulse', score: 95}, {key: 'glucose', score: 40}])
      assert.ok(kept.some(item => item.key === 'pulse'), 'the high-scoring CMA candidate must survive threshold filtering')
      if (threshold > 40) assert.ok(!kept.some(item => item.key === 'glucose'),
        'a candidate below the configured threshold must be filtered out')
    },
    after: (agent, {requests, events}) => {
      assert.ok(agent && typeof agent === 'object', 'after() must receive the real Agent handle')
      assert.ok(requests.length >= 1, 'the real turn must produce model requests')
      const text = requestText(requests[0])
      turnTwoText = text
      assert.ok(text.includes(REQUEST), 'the model request must contain the stored task request')
      assert.ok(text.includes(DOCUMENT), 'the model request must contain the stored document')
      assert.ok(text.includes(NEW_VALUE), 'the model request must contain the accepted observation value')
      assert.ok(text.includes(NEW_COLUMN) && text.includes(NEW_COLUMN_VALUE),
        'the model request must contain the accepted observation column and sample value')
      const schemaLine = lineStartingWith(text, 'Selected schema:', assert)
      assert.ok(schemaLine.includes(`${NEW_COLUMN} [${NEW_COLUMN_VALUE}]`),
        'Schema Update must place the accepted column and sample into the model-visible Selected Schema')
      assert.ok(text.includes('Previous observations (2)'), 'the model request must contain the previous-observation list')
      assert.ok(text.includes(`- ${COLUMN_SQL}`), 'the previous-observation list must contain the accepted new-column SQL')
      assert.ok(text.includes('Candidate memory (2)'), 'the model request must contain the CMA candidate memory')
      assert.ok(text.includes('Schema guideline (working memory):'), 'the stored guideline must reach the model via the system prompt')
      assert.ok(!text.includes(DUP_VALUE), 'the duplicate observation value must never reach the model')
      assert.notEqual(text, baselineText, 'storing memory must change the model-visible context of the next turn')

      // Real user input is distinguished by source.kind; host runtime-context is not counted.
      const userMessages = events.filter(event => event?.type === 'user/message')
      const realUserMessages = userMessages.filter(event => event?.data?.source?.kind === 'user')
      assert.ok(realUserMessages.length >= 1, 'the real turn must contain user-authored input')
      const promptMessages = realUserMessages.filter(event => messageText(event.data?.content).includes('Generate the next observation SQL'))
      assert.equal(promptMessages.length, 1, 'the task prompt must appear exactly once as real user input')
      assert.ok(realUserMessages.every(event => !messageText(event.data?.content).includes('Selected schema:')),
        'plugin working memory must arrive as a system-prompt contribution, not disguised as user input')
      const assistantMessages = events.filter(event => event?.type === 'assistant/message')
      assert.ok(assistantMessages.some(event => messageText(event.data?.message?.content).includes('Observation SQL generated')),
        'the deterministic Assistant response must be recorded as a real assistant message')

      const types = events.map(event => event?.type)
      assert.ok(types.includes('turn/start') && types.includes('request/header') && types.includes('assistant/message'),
        'the real turn must record native turn/request/assistant lifecycle events')
      assert.ok(types.indexOf('turn/start') < types.lastIndexOf('assistant/message'),
        'the assistant message must fall inside the real turn lifecycle')
      assert.ok(types.lastIndexOf('assistant/message') < types.lastIndexOf('turn/end'),
        'the real turn must close after the assistant message')
    },
  })
  assert.equal(accepted.accepted, true, 'the new-value observation must be accepted in the integration profile')
  assert.equal(duplicate.accepted, false, 'the normalized duplicate must be rejected in the integration profile')
  assert.equal(columnObs.accepted, true, 'the new-column observation must be accepted in the integration profile')
  assert.deepEqual(columnObs.addedColumns, [NEW_COLUMN], 'Schema Update must register the new column in the integration profile')
  assert.equal(memory.snapshot().stats.duplicateObservations, 1)
  assert.ok(kept.length >= 1)

  // Phase 3: a further accepted observation must change the next real turn's context again.
  let tableObs
  let turnThreeText = ''
  await runTask({
    prompt: 'Generate the next observation SQL after the schema update.',
    responses: ['Observation SQL generated after the schema update.'],
    before: () => {
      tableObs = memory.recordObservation({
        sql: TABLE_SQL,
        table: NEW_TABLE,
        rows: [{[NEW_TABLE_COLUMN]: NEW_TABLE_VALUE}],
      })
    },
    after: (agent, {requests, events}) => {
      assert.ok(requests.length >= 1)
      const text = requestText(requests[0])
      turnThreeText = text
      assert.equal(tableObs.accepted, true, 'the declared new table must be accepted')
      assert.equal(tableObs.addedTable, true, 'the new table must be registered in the selected schema')
      const snap = memory.snapshot()
      assert.ok(snap.schema.some(table => table.name === NEW_TABLE), 'later turns must observe the registered table')
      assert.ok(text.includes(`${NEW_TABLE}(`), 'the new table must be visible in the Selected Schema of the next model request')
      assert.ok(text.includes(NEW_TABLE_VALUE), 'the new sample value must be visible in the next model request')
      assert.ok(text.includes(`- ${TABLE_SQL}`), 'the new observation SQL must be appended to Previous observations')
      assert.notEqual(text, turnTwoText, 'a further memory update must change the next model request')
      assert.ok(events.some(event => event?.type === 'assistant/message'), 'the turn must record an assistant message')
    },
  })
  assert.equal(memory.snapshot().stats.acceptedObservations >= 3, true, 'all accepted observations must be accumulated in memory')
}