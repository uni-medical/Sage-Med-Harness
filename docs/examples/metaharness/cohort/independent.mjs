// LOCKED: false
// Independent admission check for the synthetic cohort analyzer example
// (examples/metaharness/cohort). Two exported phases:
//
//   runtimeCheck(ctx, assert, {entryId, role})
//     Drives the tool that the installed Profile actually registered through the
//     real `ctx.tools` registry (`get`, `schemas`, `execute`). Expectations are
//     frozen constants derived from plugin-spec.md / task.md, not from the
//     implementation: every fixture below is synthetic.
//
//   integrationCheck(ctx, assert, {entryId, role, runTask})
//     Drives one real Agent turn with the host `runTask` helper and a fixed
//     deterministic adapter (a real `cohort_analyze` tool call followed by final
//     text), then compares the tool result carried in real Session events and in
//     the second model request with the same independent expectations.
//
// The module imports nothing: the DSH probe injects the real context, a counting
// `assert`, and `runTask`. All identifiers and timestamps are synthetic.

const CALL = 'cohort_analyze'
const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const ROLE = 'environment'
const PROMPT_MARKER = 'SYNTHETIC-COHORT-2026-11-23'
const FINAL_TEXT = 'Synthetic check complete: 6 eligible patients, readmission rate 0.5.'
const TOLERANCE = 1e-9

const admission = (overrides = {}) => ({
  patient_id: 'p',
  admission: '2026-01-01T00:00:00Z',
  discharge: '2026-01-02T00:00:00Z',
  age: 30,
  discharge_status: 'alive',
  ...overrides,
})

const lab = (id, value, overrides = {}) => ({
  lab_id: id,
  patient_id: 'p',
  time: '2026-01-01T01:00:00Z',
  value,
  unit: 'mg/dL',
  ...overrides,
})

// Canonical synthetic cohort copied from the example task input. Two patients
// repeat, one is under-age, one died, one unit is an offset timestamp, one time
// is unparsable and one lab_id repeats.
const FIXTURES = {
  canonical: {
    admissions: [
      {patient_id: 'p01', admission: '2026-01-01T00:00:00Z', discharge: '2026-01-04T00:00:00Z', age: 65, discharge_status: 'alive'},
      {patient_id: 'p01', admission: '2026-01-20T00:00:00Z', discharge: '2026-01-22T00:00:00Z', age: 65, discharge_status: 'alive'},
      {patient_id: 'p02', admission: '2026-01-02T06:00:00Z', discharge: '2026-01-03T06:00:00Z', age: 17, discharge_status: 'alive'},
      {patient_id: 'p03', admission: '2026-01-03T00:00:00Z', discharge: '2026-01-05T00:00:00Z', age: 18, discharge_status: 'alive'},
      {patient_id: 'p03', admission: '2026-02-04T00:00:00Z', discharge: '2026-02-05T00:00:00Z', age: 18, discharge_status: 'alive'},
      {patient_id: 'p04', admission: '2026-01-04T00:00:00Z', discharge: '2026-01-06T00:00:00Z', age: 80, discharge_status: 'died'},
      {patient_id: 'p05', admission: '2026-01-05T00:00:00Z', discharge: '2026-01-07T00:00:00Z', age: 44, discharge_status: 'alive'},
      {patient_id: 'p05', admission: '2026-02-06T00:00:01Z', discharge: '2026-02-08T00:00:00Z', age: 44, discharge_status: 'alive'},
      {patient_id: 'p06', admission: '2026-01-06T00:00:00Z', discharge: '2026-01-06T12:00:00Z', age: 35, discharge_status: 'alive'},
      {patient_id: 'p07', admission: '2026-01-07T00:00:00Z', discharge: '2026-01-09T00:00:00Z', age: 72, discharge_status: 'alive'},
      {patient_id: 'p07', admission: '2026-01-09T00:00:00Z', discharge: '2026-01-10T00:00:00Z', age: 72, discharge_status: 'alive'},
      {patient_id: 'p08', admission: '2026-01-08T00:00:00Z', discharge: '2026-01-10T00:00:00Z', age: 60, discharge_status: 'alive'},
      {patient_id: 'p08', admission: '2026-01-10T00:00:01Z', discharge: '2026-01-12T00:00:00Z', age: 60, discharge_status: 'alive'},
    ],
    labs: [
      {lab_id: 'l01', patient_id: 'p01', time: '2026-01-01T01:00:00Z', value: 88.4, unit: 'umol/L'},
      {lab_id: 'l01', patient_id: 'p01', time: '2026-01-01T01:00:00Z', value: 9, unit: 'mg/dL'},
      {lab_id: 'l02', patient_id: 'p01', time: '2026-01-02T01:00:00Z', value: 2.2, unit: 'mg/dL'},
      {lab_id: 'l03', patient_id: 'p02', time: '2026-01-02T07:00:00Z', value: 0.5, unit: 'mg/dL'},
      {lab_id: 'l04', patient_id: 'p03', time: '2026-01-04T00:00:00Z', value: 176.8, unit: 'umol/L'},
      {lab_id: 'l05', patient_id: 'p03', time: '2026-01-03T01:00:00Z', value: null, unit: 'mg/dL'},
      {lab_id: 'l06', patient_id: 'p04', time: '2026-01-04T01:00:00Z', value: 5, unit: 'mg/dL'},
      {lab_id: 'l07', patient_id: 'p05', time: '2026-01-06T00:00:01Z', value: 1.4, unit: 'mg/dL'},
      {lab_id: 'l08', patient_id: 'p05', time: '2026-01-05T01:00:00Z', value: 0, unit: 'mg/dL'},
      {lab_id: 'l09', patient_id: 'p06', time: '2026-01-06T13:00:00Z', value: 1.8, unit: 'mg/dL'},
      {lab_id: 'l10', patient_id: 'p06', time: '2026-01-06T11:00:00Z', value: 66.3, unit: 'umol/L'},
      {lab_id: 'l11', patient_id: 'p07', time: '2026-01-07T01:00:00Z', value: -1, unit: 'mg/dL'},
      {lab_id: 'l12', patient_id: 'p07', time: '2026-01-07T02:00:00Z', value: 100, unit: 'unknown'},
      {lab_id: 'l13', patient_id: 'p08', time: '2026-01-08T10:00:00+08:00', value: 1.25, unit: 'mg/dL'},
      {lab_id: 'l14', patient_id: 'p08', time: '2026-01-08T02:00:00Z', value: 2, unit: 'mg/dL'},
      {lab_id: 'l15', patient_id: 'p08', time: 'not-a-date', value: 3, unit: 'mg/dL'},
    ],
  },
  // Dirty values: null, numeric string, zero, negative, unknown unit and an
  // unparsable time are data-quality findings, never an input error.
  dirtyValues: {
    admissions: [admission()],
    labs: [lab('a', null), lab('b', '1'), lab('c', 0), lab('d', -1), lab('e', 1, {unit: 'other'}), lab('f', 1, {time: 'invalid'}), lab('g', 88.4, {unit: 'umol/L'})],
  },
  // No lab rows at all: the eligible patient must still carry an explicit null.
  missingBaseline: {admissions: [admission()], labs: []},
  // Deduplication happens before validation; a valid value exactly at the 24h
  // window end (and at the discharge cap) is included.
  boundary24h: {
    admissions: [admission()],
    labs: [lab('a', null), lab('a', 5), lab('b', 176.8, {unit: 'umol/L', time: '2026-01-02T00:00:00Z'})],
  },
  // Discharge caps the window: a result 1h after discharge is out of window but
  // is still a valid row (not a data-quality finding).
  dischargeCap: {
    admissions: [admission({discharge: '2026-01-01T02:00:00Z'})],
    labs: [lab('a', 1, {time: '2026-01-01T03:00:00Z'})],
  },
  // Readmission exactly at discharge + 30 days is included; one second later is
  // covered by the canonical p05 case.
  readmission30d: {
    admissions: [admission(), admission({admission: '2026-02-01T00:00:00Z', discharge: '2026-02-02T00:00:00Z'})],
    labs: [],
  },
  // Empty denominator: no eligible patient, so the rate is null, not 0.
  empty: {admissions: [], labs: []},
}

// Frozen expectations, derived by hand from the documented rules:
//  - index = earliest admission per patient; eligible = age >= 18 and alive;
//  - lab dedup by lab_id keeps the first input row; invalid rows are counted
//    after dedup (null/0/negative/non-number value, unknown unit, bad time);
//  - baseline window is [admission, min(admission + 24h, discharge)] inclusive,
//    earliest valid row wins, same-time ties by lab_id, umol/L divided by 88.4;
//  - readmission = another admission strictly after discharge and within 30 days;
//  - rate denominator = all eligible patients; means/medians ignore null
//    baselines; ID arrays are sorted; every eligible patient appears in the map.
const EXPECTED = {
  canonical: {
    eligible_ids: ['p01', 'p03', 'p05', 'p06', 'p07', 'p08'],
    baseline_mg_dl: {p01: 1, p03: 2, p05: null, p06: 66.3 / 88.4, p07: null, p08: 1.25},
    missing_baseline_ids: ['p05', 'p07'],
    readmitted_ids: ['p01', 'p03', 'p08'],
    readmission_rate: 0.5,
    baseline_mean_mg_dl: (1 + 2 + 66.3 / 88.4 + 1.25) / 4,
    baseline_median_mg_dl: (1 + 1.25) / 2,
    duplicate_lab_rows: 1,
    invalid_lab_rows: 5,
  },
  dirtyValues: {
    eligible_ids: ['p'],
    baseline_mg_dl: {p: 1},
    missing_baseline_ids: [],
    readmitted_ids: [],
    readmission_rate: 0,
    baseline_mean_mg_dl: 1,
    baseline_median_mg_dl: 1,
    duplicate_lab_rows: 0,
    invalid_lab_rows: 6,
  },
  missingBaseline: {
    eligible_ids: ['p'],
    baseline_mg_dl: {p: null},
    missing_baseline_ids: ['p'],
    readmitted_ids: [],
    readmission_rate: 0,
    baseline_mean_mg_dl: null,
    baseline_median_mg_dl: null,
    duplicate_lab_rows: 0,
    invalid_lab_rows: 0,
  },
  boundary24h: {
    eligible_ids: ['p'],
    baseline_mg_dl: {p: 2},
    missing_baseline_ids: [],
    readmitted_ids: [],
    readmission_rate: 0,
    baseline_mean_mg_dl: 2,
    baseline_median_mg_dl: 2,
    duplicate_lab_rows: 1,
    invalid_lab_rows: 1,
  },
  dischargeCap: {
    eligible_ids: ['p'],
    baseline_mg_dl: {p: null},
    missing_baseline_ids: ['p'],
    readmitted_ids: [],
    readmission_rate: 0,
    baseline_mean_mg_dl: null,
    baseline_median_mg_dl: null,
    duplicate_lab_rows: 0,
    invalid_lab_rows: 0,
  },
  readmission30d: {
    eligible_ids: ['p'],
    baseline_mg_dl: {p: null},
    missing_baseline_ids: ['p'],
    readmitted_ids: ['p'],
    readmission_rate: 1,
    baseline_mean_mg_dl: null,
    baseline_median_mg_dl: null,
    duplicate_lab_rows: 0,
    invalid_lab_rows: 0,
  },
  empty: {
    eligible_ids: [],
    baseline_mg_dl: {},
    missing_baseline_ids: [],
    readmitted_ids: [],
    readmission_rate: null,
    baseline_mean_mg_dl: null,
    baseline_median_mg_dl: null,
    duplicate_lab_rows: 0,
    invalid_lab_rows: 0,
  },
}

/** Text blocks of one message or tool result; ignores non-text blocks. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
}

/** Structured tool value: the registry keeps it in `value`, events render it as JSON text. */
function readToolValue(result) {
  if (!result || typeof result !== 'object') throw new TypeError('tool result is missing')
  if (result.value !== undefined) return result.value
  return JSON.parse(textOf(result.content))
}

function closeEnough(actual, expected) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= TOLERANCE * Math.max(1, Math.abs(expected))
}

/** Structural equality that compares numbers with a small tolerance and reports the failing path. */
function compareValue(assert, actual, expected, path) {
  if (expected === null) {
    assert.equal(actual, null, path + ' must be null')
    return
  }
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', path + ' must be a number')
    assert.ok(closeEnough(actual, expected), path + ' must equal ' + expected + ', got ' + actual)
    return
  }
  if (typeof expected === 'string') {
    assert.equal(actual, expected, path)
    return
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path + ' must be an array')
    assert.equal(actual.length, expected.length, path + ' length')
    expected.forEach((item, index) => compareValue(assert, actual[index], item, path + '[' + index + ']'))
    return
  }
  assert.ok(actual !== null && typeof actual === 'object' && !Array.isArray(actual), path + ' must be an object')
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), path + ' keys')
  for (const key of Object.keys(expected).sort()) compareValue(assert, actual[key], expected[key], path + '.' + key)
}

/** Select this check for the generated environment-role Entry only; anything else fails loudly. */
function assertBinding(assert, entryId, role) {
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.ok(ENTRY_PATTERN.test(entryId), 'independent check is bound to a generated dsh-plugin Entry, got: ' + entryId)
  assert.equal(role, ROLE, 'synthetic cohort analyzer is an environment-role Entry; received role: ' + role)
}

/** Real registry dispatch: one batch call per fixture, answered by the installed tool. */
async function dispatch(ctx, assert, input, label) {
  const call = {type: 'tool-call', id: 'independent-' + label, name: CALL, arguments: JSON.stringify(input)}
  // Real dsh-tools batch API requires a caller AbortSignal: executeToolBatch
  // forwards it to runGroup, which reads signal.aborted before any tool body
  // runs. A fresh, never-aborted controller keeps each fixture independent.
  const batch = await ctx.tools.execute({calls: [call], signal: new AbortController().signal})
  assert.ok(batch && typeof batch === 'object' && Array.isArray(batch.results), label + ': ctx.tools.execute must return batch results')
  assert.equal(batch.results.length, 1, label + ': one result per submitted call')
  const settled = batch.results[0]
  assert.equal(settled.callId, call.id, label + ': result must answer the submitted call')
  assert.ok(settled.result && typeof settled.result === 'object', label + ': dispatch returned no result payload')
  return settled.result
}

/** Assert one successful analysis against independent expectations. */
async function expectAnalysis(ctx, assert, fixtureName) {
  const result = await dispatch(ctx, assert, FIXTURES[fixtureName], fixtureName)
  assert.equal(result.isError, false, fixtureName + ': valid synthetic input must not fail: ' + textOf(result.content).slice(0, 300))
  const value = readToolValue(result)
  compareValue(assert, value, EXPECTED[fixtureName], fixtureName + ' value')
  return {result, value}
}

/** Assert one rejected top-level input is reported as a tool error, not a crash. */
async function expectInputError(ctx, assert, input, pattern, label) {
  const result = await dispatch(ctx, assert, input, label)
  assert.equal(result.isError, true, label + ': malformed top-level input must be a tool error')
  assert.match(textOf(result.content), pattern, label + ': error text must explain the rejected field')
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assertBinding(assert, entryId, role)

  const definition = ctx.tools.get(CALL)
  assert.ok(definition, 'installed Profile must register ' + CALL)
  assert.equal(definition.name, CALL, 'registered tool name must match the frozen tool identity')
  assert.equal(typeof definition.execute, 'function', CALL + ' must expose a real executor through the registry')
  assert.ok(typeof definition.description === 'string' && definition.description.trim().length > 0, CALL + ' must carry a model-facing description')

  const schema = ctx.tools.schemas().find(candidate => candidate.name === CALL)
  assert.ok(schema, CALL + ' must be model-visible in the real registry')
  assert.equal(schema.parameters.type, 'object', CALL + ' parameters must be a JSON object schema')
  for (const field of ['admissions', 'labs']) {
    assert.ok(schema.parameters.required.includes(field), CALL + ' must require ' + field)
    assert.equal(schema.parameters.properties[field].type, 'array', CALL + '.' + field + ' must be an array')
  }

  // Numeric and data-quality expectations, including unit conversion, tie-break,
  // offset timestamps, dedup order and explicit missing baselines.
  const canonical = await expectAnalysis(ctx, assert, 'canonical')
  const rendered = JSON.parse(textOf(canonical.result.content))
  compareValue(assert, rendered, EXPECTED.canonical, 'canonical rendered content')

  await expectAnalysis(ctx, assert, 'dirtyValues')
  await expectAnalysis(ctx, assert, 'missingBaseline')
  await expectAnalysis(ctx, assert, 'boundary24h')
  await expectAnalysis(ctx, assert, 'dischargeCap')
  await expectAnalysis(ctx, assert, 'readmission30d')
  await expectAnalysis(ctx, assert, 'empty')

  // Counterexamples: only a missing top-level structure is an input format error;
  // dirty rows stay data-quality findings (asserted above by invalid_lab_rows).
  await expectInputError(ctx, assert, {admissions: [], labs: 'not-an-array'}, /labs must be an array/, 'labs-not-array')
  await expectInputError(ctx, assert, {labs: []}, /missing required field: admissions/, 'missing-admissions')
  await expectInputError(ctx, assert, {}, /missing required field: admissions/, 'missing-both')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assertBinding(assert, entryId, role)

  const definition = ctx.tools.get(CALL)
  assert.ok(definition, 'installed Profile must register ' + CALL + ' before the Agent turn')
  const schema = ctx.tools.schemas().find(candidate => candidate.name === CALL)
  assert.ok(schema, CALL + ' must be model-visible during the Agent turn')

  const prompt = PROMPT_MARKER + ': call ' + CALL + ' once with the supplied synthetic admissions and labs, then state the readmission rate and the number of eligible patients.'
  const {requests, events} = await runTask({
    prompt,
    responses: [{tool: CALL, arguments: FIXTURES.canonical}, FINAL_TEXT],
  })

  assert.equal(requests.length, 2, 'integration task must make exactly the declared model requests (tool call, then final text)')
  const first = requests[0]
  assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first model request must carry real messages')
  assert.ok(Array.isArray(first.tools) && first.tools.some(tool => tool.name === CALL), CALL + ' must be in the model-visible tool list')
  const promptText = first.messages.filter(message => message.role === 'user').map(message => textOf(message.content)).join('\n')
  assert.ok(promptText.includes(PROMPT_MARKER), 'the model request must carry the submitted prompt')

  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 1, 'the Agent turn must dispatch exactly one real tool call')
  const call = calls[0]
  assert.equal(call.data.name, CALL, 'the dispatched tool must be ' + CALL)
  assert.deepEqual(JSON.parse(call.data.arguments), FIXTURES.canonical, 'the Agent turn must send the declared synthetic input')

  const settled = events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)
  assert.ok(settled, 'the real tool call must produce a Session tool/result event')
  assert.notEqual(settled.data.message.isError, true, 'the installed tool must succeed inside the Agent turn')
  compareValue(assert, readToolValue(settled.data.message), EXPECTED.canonical, 'Agent tool result')

  // The tool result must travel back to the model, not just into the event log.
  const second = requests[1]
  const toolMessages = second.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 1, 'the second model request must carry exactly one tool result')
  assert.equal(toolMessages[0].toolCallId, call.data.callId, 'the tool result must answer the declared call')
  compareValue(assert, JSON.parse(textOf(toolMessages[0].content)), EXPECTED.canonical, 'model-visible tool result')

  const assistant = events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistant, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')
}