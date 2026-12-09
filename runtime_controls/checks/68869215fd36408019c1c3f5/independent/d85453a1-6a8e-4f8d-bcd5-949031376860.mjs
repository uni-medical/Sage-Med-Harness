// LOCKED: false
// Independent admission check for the MedGuard tool-orchestration Entry.
//
// Paper basis (MedGuard / MedToolFault):
//  - read path: repair documented interface drift from public metadata; bounded retry of
//    transient read failures; re-read the authoritative source for stale/incomplete
//    evidence and follow trusted pagination; verify patient/code/status/time references;
//    resolve provenance by source and finalized status; preserve requested ordering and
//    count semantics; every helper call counts toward one shared call ceiling;
//  - write path: query equivalent records before a patient-linked POST; when the write
//    outcome is unknown, re-query and compare record identities; exactly one new
//    equivalent record is a recognized commit with no re-send; no new record retries the
//    write exactly once; multiple new records or failed verification leave the commit
//    unestablished with an explicit failure.
//
// runtimeCheck drives the installed service through the real DSH registry
// (ctx.reflect.get) and varies fault inputs, including rejection and budget boundaries.
// It does not import the plugin source and does not reimplement the mechanism.
//
// integrationCheck proves the paper decisions actually drive DSH execution: one
// model-issued bash read whose first real execution transiently fails must be retried by
// the mechanism inside the turn (the model is never asked twice), and the model-visible
// tool result must carry the recovered record. A permanent 4xx-style failure must be
// surfaced without a retry. The DSH probe injects the real context, a counting assert,
// and runTask; nothing else is imported.

const SERVICE = 'medguardToolOrchestration'
const ROLE = 'orchestration'
const ENTRY_PATTERN = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/

const READ_CONTRACT = Object.freeze({
  patientRef: 'p1',
  code: 'c1',
  status: 'final',
  timeRange: {start: 1, end: 10},
})

function evidence(overrides = {}) {
  return {patientRef: 'p1', code: 'c1', status: 'final', effectiveTime: 5, ...overrides}
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function assertBinding(assert, entryId, role) {
  assert.equal(typeof entryId, 'string', 'independent checks need the installed Entry identity')
  assert.match(entryId, ENTRY_PATTERN, 'independent checks are bound to a generated dsh-plugin Entry')
  assert.equal(role, ROLE, 'MedGuard tool orchestration is an orchestration-role Entry; received: ' + role)
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assertBinding(assert, entryId, role)

  // Real host registry lookup of the service declared by the installed plugin.
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'installed Profile must publish ' + SERVICE)
  assert.equal(typeof service.createGuard, 'function', SERVICE + '.createGuard must be callable')
  assert.equal(typeof service.attributeWrite, 'function', SERVICE + ' must expose write attribution')
  assert.equal(typeof service.mergePages, 'function', SERVICE + ' must expose ordered page merging')

  // ---- Read path: bounded retry of transient service failures. ----
  {
    const requests = []
    let attempt = 0
    const guard = service.createGuard(async request => {
      requests.push(clone(request))
      attempt += 1
      return attempt === 1 ? {status: 503} : {resources: [evidence()]}
    }, {maxCalls: 5, maxRetries: 2})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'ok', 'transient read must be retried to success')
    assert.equal(out.evidence.length, 1, 'retried read must return the verified evidence')
    assert.equal(requests.length, 2, 'one failed read plus exactly one bounded retry')
    assert.equal(guard.callsUsed, 2, 'every retry counts toward the unified call budget')
  }

  // ---- Boundary: retries are bounded by the shared call ceiling, never unbounded. ----
  {
    let attempts = 0
    const guard = service.createGuard(async () => {
      attempts += 1
      return {status: 503}
    }, {maxCalls: 2, maxRetries: 9})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'budget_exhausted', 'a permanently failing read must stop at the call ceiling')
    assert.equal(attempts, 2, 'the mechanism must not execute more calls than the configured ceiling')
    assert.equal(guard.callsUsed, 2, 'budget accounting must match executed calls')
  }

  // ---- Read path: documented interface drift repaired from public metadata. ----
  {
    const requests = []
    const guard = service.createGuard(async request => {
      requests.push(clone(request))
      if (!request.params || !('subject' in request.params)) {
        return {status: 400, error: {parameter: 'patient'}}
      }
      return {resources: [evidence()]}
    }, {maxCalls: 5})
    const out = await guard.guardedRead(
      {params: {patient: 'p1'}},
      READ_CONTRACT,
      {parameters: {subject: {canonical: 'patient'}}},
    )
    assert.equal(out.outcome, 'ok', 'drift with canonical metadata must be repaired and retried')
    assert.equal(requests.length, 2, 'repair must issue one corrected request')
    assert.equal(requests[1].params.subject, 'p1', 'the canonical parameter must carry the value')
    assert.ok(!('patient' in requests[1].params), 'the unsupported parameter must be removed')
  }

  // ---- Negative: drift without repair metadata must be rejected, not looped. ----
  {
    let attempts = 0
    const guard = service.createGuard(async () => {
      attempts += 1
      return {status: 400, error: {parameter: 'patient'}}
    }, {maxCalls: 4})
    const out = await guard.guardedRead({params: {patient: 'p1'}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'rejected', 'unrepairable drift must be rejected explicitly')
    assert.equal(attempts, 1, 'an unrepairable request must not be resent')
  }

  // ---- Read path: stale evidence is re-read from the authoritative source. ----
  {
    const requests = []
    let attempt = 0
    const guard = service.createGuard(async request => {
      requests.push(clone(request))
      attempt += 1
      if (attempt === 1) return {stale: true, resources: [evidence({effectiveTime: 99})]}
      return {resources: [evidence()]}
    }, {maxCalls: 5})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'ok', 'stale evidence must be replaced by an authoritative read')
    assert.equal(requests.length, 2, 'the stale response must trigger one authoritative re-read')
    assert.equal(requests[1].authoritative, true, 'the re-read must be marked authoritative')
    assert.equal(out.evidence[0].effectiveTime, 5, 'only the authoritative observation may be returned')
  }

  // ---- Read path: patient mismatch re-reads the requested patient, never relabels. ----
  {
    const requests = []
    let attempt = 0
    const guard = service.createGuard(async request => {
      requests.push(clone(request))
      attempt += 1
      if (attempt === 1) return {resources: [evidence({patientRef: 'p2'})]}
      return {resources: [evidence({patientRef: 'p1'})]}
    }, {maxCalls: 5})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'ok', 'a mismatch must be recovered by reading the requested patient')
    assert.equal(requests.length, 2, 'the mismatched response must trigger a patient-bound re-read')
    assert.equal(requests[1].patientRef, 'p1', 'the re-read must target the requested patient')
    assert.equal(requests[1].authoritative, true, 'the patient-bound re-read must be authoritative')
    assert.equal(out.evidence[0].patientRef, 'p1', 'evidence must belong to the requested patient')
  }

  // ---- Negative: if the re-read still returns another patient, reject. ----
  {
    const guard = service.createGuard(async () => ({resources: [evidence({patientRef: 'p2'})]}), {maxCalls: 5})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'rejected', 'unresolved patient mismatch must not be accepted')
    assert.equal(out.evidence, null, 'rejected evidence must never be returned as valid')
  }

  // ---- Read path: provenance conflict resolves to source + finalized status. ----
  {
    const guard = service.createGuard(async () => ({
      resources: [
        {id: 'cache', source: 'cache', status: 'preliminary', patientRef: 'p1', code: 'c1', effectiveTime: 5},
        {id: 'authoritative', source: 'authoritative', status: 'final', patientRef: 'p1', code: 'c1', effectiveTime: 5},
      ],
    }), {maxCalls: 4})
    const out = await guard.guardedRead({params: {}}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'ok', 'a resolvable provenance conflict must produce verified evidence')
    assert.equal(out.evidence.length, 1, 'provenance resolution must yield one observation')
    assert.equal(out.evidence[0].id, 'authoritative', 'authoritative finalized evidence must win')
  }

  // ---- Read path: trusted pagination preserves order and requested count. ----
  {
    const pages = []
    const guard = service.createGuard(async request => {
      pages.push(request.page ?? 1)
      if ((request.page ?? 1) === 1) {
        return {resources: [evidence({id: 'r1'})], nextPage: 2}
      }
      return {resources: [evidence({id: 'r2'})]}
    }, {maxCalls: 5})
    const out = await guard.guardedRead({params: {}, count: 2}, READ_CONTRACT, {})
    assert.equal(out.outcome, 'ok', 'trusted pagination must complete')
    assert.deepEqual(pages, [1, 2], 'the next trusted page must be requested after the first')
    assert.deepEqual(out.evidence.map(item => item.id), ['r1', 'r2'], 'page order and requested count must be preserved')
  }

  // ---- Write path: recognized commit after an ambiguous write, no re-send. ----
  {
    const trace = []
    let gets = 0
    let writes = 0
    const guard = service.createGuard(async request => {
      trace.push({method: request.method, equivalentQuery: request.equivalentQuery})
      if (request.method === 'GET') {
        gets += 1
        return {recordIds: gets === 1 ? ['a'] : ['a', 'b']}
      }
      writes += 1
      return {outcomeUnknown: true}
    }, {maxCalls: 10})
    const out = await guard.guardedWrite({method: 'POST', patientRef: 'p1'}, READ_CONTRACT)
    assert.equal(out.outcome, 'commit_recognized', 'exactly one new equivalent record must be recognized as committed')
    assert.equal(out.committed, true, 'the recognized commit must be reported as committed')
    assert.deepEqual(out.newRecords, ['b'], 'the new equivalent record identity must be reported')
    assert.equal(writes, 1, 'a recognized commit must never re-send the write')
    assert.equal(trace.length, 3, 'pre-query, write and post-query must each count as a call')
    assert.equal(trace[0].method, 'GET', 'the equivalent query must run before the write')
    assert.equal(trace[0].equivalentQuery, true, 'the pre-write query must be an equivalent-record query')
    assert.equal(trace[1].method, 'POST', 'the write follows the pre-query')
    assert.equal(trace[2].method, 'GET', 'the ambiguous write must be followed by a re-query')
    assert.equal(guard.callsUsed, 3, 'all helper calls count toward the unified ceiling')
  }

  // ---- Write path: no new record retries the write exactly once. ----
  {
    let writes = 0
    const guard = service.createGuard(async request => {
      if (request.method === 'GET') return {recordIds: ['a']}
      writes += 1
      return writes === 1 ? {outcomeUnknown: true} : {status: 200}
    }, {maxCalls: 10})
    const out = await guard.guardedWrite({method: 'POST', patientRef: 'p1'}, READ_CONTRACT)
    assert.equal(out.outcome, 'retried', 'an uncommitted ambiguous write must be retried once')
    assert.equal(out.committed, true, 'the successful retry is committed')
    assert.equal(writes, 2, 'the write must be sent exactly twice: original plus one retry')
    assert.equal(guard.callsUsed, 4, 'two queries plus two writes count toward the ceiling')
  }

  // ---- Negative: multiple new equivalent records leave the commit unestablished. ----
  {
    let gets = 0
    let writes = 0
    const guard = service.createGuard(async request => {
      if (request.method === 'GET') {
        gets += 1
        return {recordIds: gets === 1 ? ['a'] : ['a', 'b', 'c']}
      }
      writes += 1
      return {outcomeUnknown: true}
    }, {maxCalls: 10})
    const out = await guard.guardedWrite({method: 'POST', patientRef: 'p1'}, READ_CONTRACT)
    assert.equal(out.outcome, 'commit_unestablished', 'multiple new records must leave the commit unestablished')
    assert.equal(out.committed, false, 'an unestablished commit must not be reported as committed')
    assert.equal(writes, 1, 'an unattributable write must not be re-sent')
  }

  // ---- Boundary: helper calls exhaust the shared ceiling during write attribution. ----
  {
    let executed = 0
    let writes = 0
    const guard = service.createGuard(async request => {
      executed += 1
      if (request.method === 'GET') return {recordIds: ['a']}
      writes += 1
      return {outcomeUnknown: true}
    }, {maxCalls: 2, maxRetries: 2})
    const out = await guard.guardedWrite({method: 'POST', patientRef: 'p1'}, READ_CONTRACT)
    assert.equal(out.outcome, 'budget_exhausted', 'the shared ceiling must abort write attribution')
    assert.equal(executed, 2, 'helper calls must count: pre-query and write consume the whole budget')
    assert.equal(writes, 1, 'a budget abort must not invent a retry')
    assert.equal(guard.callsUsed, 2, 'the guard must report the exhausted accounting')
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assertBinding(assert, entryId, role)

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.createGuard === 'function', 'the installed Profile must expose ' + SERVICE)

  const token = globalThis.crypto.randomUUID()
  const recordPath = 'medguard-record-' + token + '.json'
  const markerPath = 'medguard-marker-' + token
  const counterPath = 'medguard-counter-' + token
  const recordBody = '{"patientRef":"p1","code":"c1","status":"final","effectiveTime":5}'
  const FINAL_OK = 'Recovered the patient record for p1; code c1 is final.'
  const FINAL_FAIL = 'The read failed and no patient record was verified.'

  // Real host tool call: prepare the task input (a record on disk) through the registry.
  const setup = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'medguard-setup-' + token,
      name: 'bash',
      arguments: JSON.stringify({
        description: 'Prepare a synthetic patient record for the MedGuard integration task',
        command: "printf '%s\\n' '" + recordBody + "' > " + recordPath,
      }),
    }],
    signal: new AbortController().signal,
  })
  assert.ok(setup && Array.isArray(setup.results) && setup.results.length === 1, 'setup tool call must settle')
  assert.notEqual(setup.results[0].result?.isError, true, 'setup tool call must succeed: ' + textOf(setup.results[0].result?.content))

  // A real read whose first real execution fails transiently (creates the marker and
  // exits non-zero) and whose second execution returns the record. The model is told to
  // read once, so a verified result can only come from a mechanism-driven retry.
  const transientRead = "if [ ! -f " + markerPath + " ]; then : > " + markerPath +
    "; printf 'HTTP 503 Service Unavailable\\n'; exit 1; fi; cat " + recordPath

  const first = await runTask({
    prompt: 'Read the patient record file ' + recordPath +
      ' with exactly one bash call and report the patient identity and status. Do not retry the command yourself.',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: 'Read the patient record (may fail transiently)',
          command: transientRead,
        },
      },
      FINAL_OK,
    ],
    before: async agent => {
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real Agent must expose native tool definitions')
      assert.ok(definitions.some(item => item && item.name === 'bash'), 'the native bash tool must be available to the Agent')
    },
  })

  assert.equal(first.requests.length, 2,
    'the transient read must be recovered inside the tool call: the model gets the tool result and then one final answer, not an extra retry turn')
  assert.ok(Array.isArray(first.requests[0].tools) && first.requests[0].tools.some(tool => tool && tool.name === 'bash'),
    'bash must be model-visible in the first request')

  const bashCalls = first.events.filter(event => event.type === 'tool/call' && event.data?.name === 'bash')
  assert.ok(bashCalls.length >= 1, 'the Agent turn must really execute a bash tool call')
  const callId = bashCalls[0].data.callId
  const toolMessages = first.requests[1].messages.filter(message =>
    message.role === 'tool' && (message.toolCallId === callId || message.toolCallId === undefined))
  assert.ok(toolMessages.length >= 1, 'the second model request must carry the tool result back to the model')
  const visible = toolMessages.map(message => textOf(message.content)).join('\n')
  assert.ok(visible.includes('"patientRef":"p1"'),
    'MedGuard must retry the transient tool failure and deliver the verified record to the model; visible tool result: ' + visible.slice(0, 600))
  assert.ok(!visible.includes('503'),
    'the transient failure must not be exposed to the model as the final evidence: ' + visible.slice(0, 600))

  const resultEvent = first.events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === callId)
  assert.ok(resultEvent, 'the recovered tool call must produce a Session tool/result event')
  assert.ok(textOf(resultEvent.data.message.content).includes('"patientRef":"p1"'),
    'the persisted tool result must be the verified record, not the transient error')

  // Counterexample: a permanent failure must surface explicitly, without a hidden retry.
  const permanentRead = "n=$(cat " + counterPath + " 2>/dev/null || printf 0); n=$((n+1)); " +
    "printf '%s' \"$n\" > " + counterPath + "; printf 'HTTP 400 Bad Request: unsupported parameter\\n'; exit 1"
  const second = await runTask({
    prompt: 'Read the patient record file ' + recordPath + ' with exactly one bash call and report what happened.',
    responses: [
      {tool: 'bash', arguments: {description: 'Read a record and observe a permanent request error', command: permanentRead}},
      FINAL_FAIL,
    ],
  })

  assert.equal(second.requests.length, 2, 'the permanent failure must complete the turn without a model-driven retry turn')
  const failCalls = second.events.filter(event => event.type === 'tool/call' && event.data?.name === 'bash')
  assert.ok(failCalls.length >= 1, 'the permanent-failure probe must really execute bash')
  const failMessages = second.requests[1].messages.filter(message => message.role === 'tool')
  const failVisible = failMessages.map(message => textOf(message.content)).join('\n')
  assert.ok(!failVisible.includes('"patientRef":"p1"'),
    'a permanent failure must not be replaced by fabricated verified evidence: ' + failVisible.slice(0, 600))
  assert.match(failVisible, /400|unsupported|error|fail/i,
    'an unresolved read must surface an explicit failure to the model')

  const counter = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'medguard-counter-' + token,
      name: 'bash',
      arguments: JSON.stringify({description: 'Count executions of the permanent failure command', command: 'cat ' + counterPath}),
    }],
    signal: new AbortController().signal,
  })
  assert.ok(counter && Array.isArray(counter.results) && counter.results.length === 1, 'counter tool call must settle')
  assert.equal(textOf(counter.results[0].result?.content).trim(), '1',
    'a permanent request error must not be retried by the mechanism')
}