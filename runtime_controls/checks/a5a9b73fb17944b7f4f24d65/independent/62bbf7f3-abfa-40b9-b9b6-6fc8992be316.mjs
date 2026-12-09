// LOCKED: false
// Independent admission check for the Agent Hospital event-driven hospital
// orchestration Entry (role "orchestration"), repair-08.
//
// Access-shape decision (also written to review.json)
// ---------------------------------------------------
// This Entry is an orchestration *extension*, not a complete AgentFactory. The
// paper describes an event-driven hospital simulacrum (8 care events + doctor
// "Reading Books", 16 functional areas, stage-scoped patient visibility,
// priority/FIFO scheduling with per-role/per-area concurrency bounds, retry and
// drop, a care-cycle cap and a doctor reading event). Nothing in the paper asks
// for a replacement of the DSH Agent loop. The correct integration is therefore
// one uniquely-named runtime service (`medagentzero.orchestrator`) plus one
// model-visible tool (`medagentzero_orchestrate`) that drive the same in-memory
// state machine, while the native `ctx.agents` factory keeps creating agents.
// A plugin that claims to replace agent-loop must instead return a complete SDK
// Agent (session, registry publication, cancel/whenIdle/runMaintenance/send/
// followup/steer/inject); this Entry must not need that, so the check only
// requires that the native service still works.
//
// Corrections against the prior repair-03 check (basis in review.json)
// --------------------------------------------------------------------
// 1. The documented/conserved recovery contract is `nextEvent(type, {recovered})`:
//    the terminal care event needs an explicit boolean outcome. The paper's
//    closed cycle only closes when the patient recovered; an unrecovered patient
//    re-enters. The old walk called `nextEvent(cursor)` with no outcome and then
//    demanded termination, which contradicted the implementation. Here the walk
//    passes `recovered: true` and termination, re-entry (`false`) and rejection
//    of a missing/ill-typed outcome are asserted separately.
// 2. Services are read with `ctx.reflect.get(name)` (the real registry API).
//    `ctx[NAME]` is not a service accessor in DSH; the old fallback was removed.
// 3. Version ids change; the old `/^dsh-plugin:user\/added\/[a-f0-9]{24}$/`
//    pattern would tie the check to one frozen version. Only the entry id prefix
//    is asserted now, so the check triggers for the repaired version.
// 4. Queue checks now compute every threshold from the installed configuration
//    (role cap, area cap, retry budget, care-cycle cap) and add a per-role /
//    per-area independence case, instead of trusting a hard-coded number.
//
// The module imports nothing: DSH injects the real context, a counting assert
// and runTask. All fixtures are synthetic.

const SERVICE = 'medagentzero.orchestrator'
const TOOL = 'medagentzero_orchestrate'

// Paper facts restated independently of the implementation.
const CARE_CYCLE = Object.freeze([
  'disease_onset',
  'triage',
  'registration',
  'consultation',
  'examination',
  'diagnosis',
  'dispensary',
  'convalescence',
])

const EVENT_ROLE = Object.freeze({
  disease_onset: 'patient',
  triage: 'nurse',
  registration: 'nurse',
  consultation: 'doctor',
  examination: 'nurse',
  diagnosis: 'doctor',
  dispensary: 'nurse',
  convalescence: 'patient',
  reading_books: 'doctor',
})

const EVENT_AREA = Object.freeze({
  disease_onset: 'home',
  triage: 'triage_station',
  registration: 'registration_desk',
  consultation: 'consultation_room',
  examination: 'examination_room',
  diagnosis: 'consultation_room',
  dispensary: 'pharmacy',
  convalescence: 'home',
  reading_books: 'library',
})

// Named explicitly by the paper; the total is fixed at 16.
const NAMED_AREAS = Object.freeze([
  'triage_station',
  'registration_desk',
  'waiting_area',
  'consultation_room',
  'examination_room',
  'pharmacy',
  'follow_up_room',
])

function textOf(content) {
  // Only real text blocks of the selected message body. Metadata elsewhere in
  // the request may repeat the same context and is deliberately ignored.
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text
    if (Array.isArray(content.parts)) return textOf(content.parts)
  }
  return ''
}

function readToolValue(message) {
  if (!message || typeof message !== 'object') return null
  if (message.value !== undefined) return message.value
  const text = textOf(message.content)
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function serviceOf(ctx, assert) {
  let svc
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') svc = ctx.reflect.get(SERVICE)
  } catch {
    svc = undefined
  }
  if (svc === undefined || svc === null) {
    try {
      if (typeof ctx.get === 'function') svc = ctx.get(SERVICE, false)
    } catch {
      svc = undefined
    }
  }
  assert.ok(svc && typeof svc === 'object', `installed Profile must register the service ${SERVICE}`)
  return svc
}

function countOf(snap, key) {
  const value = snap && snap.stats ? snap.stats[key] : undefined
  return typeof value === 'number' ? value : 0
}

function drainAll(svc, assert) {
  for (let i = 0; i < 200; i += 1) {
    const task = svc.dequeue()
    if (!task) break
    svc.complete(task.id, { ok: true, recovered: true })
  }
  const snap = svc.snapshot()
  assert.equal(snap.queued, 0, 'queue must drain after completing tasks')
  assert.equal(snap.running, 0, 'no task may stay running after drain')
  return snap
}

function assertEntryShape(entryId, role, assert) {
  assert.equal(typeof entryId, 'string')
  assert.ok(entryId.startsWith('dsh-plugin:'), 'entryId must be a catalog entry id')
  assert.equal(role, 'orchestration')
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assertEntryShape(entryId, role, assert)

  // The native Agent service must stay available: this Entry extends the
  // orchestration layer, it does not replace the Agent loop.
  assert.ok(ctx && ctx.agents && typeof ctx.agents.create === 'function',
    'native agents.create must remain available')
  assert.equal(typeof ctx.agents.resume, 'function', 'native agents.resume must remain available')
  assert.ok(ctx.tools && typeof ctx.tools.register === 'function', 'the host tool registry must remain available')

  const svc = serviceOf(ctx, assert)
  assert.equal(svc.name, SERVICE)
  for (const method of ['enqueue', 'dequeue', 'complete', 'snapshot', 'projectPatientView', 'nextEvent', 'shouldReadBooks']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} must be callable`)
  }

  // --- 8-event closed care cycle; reading_books stays outside it -----------
  const walked = []
  let cursor = 'disease_onset'
  while (cursor && walked.length <= CARE_CYCLE.length + 1) {
    walked.push(cursor)
    cursor = svc.nextEvent(cursor, { recovered: true })
  }
  assert.equal(cursor, null, 'the care cycle must terminate after convalescence')
  assert.deepEqual(walked, [...CARE_CYCLE], 'care events must follow the paper order')
  assert.equal(walked.length, 8, 'the paper defines exactly eight care events')
  assert.equal(new Set(walked).size, 8, 'care events must be distinct')

  // Recovery semantics come from the paper: recovered closes the loop,
  // unrecovered re-enters it, and a missing/ill-typed outcome is rejected.
  assert.equal(svc.nextEvent('convalescence', { recovered: false }), 'disease_onset',
    'an unrecovered patient must re-enter the closed cycle')
  assert.equal(svc.nextEvent('disease_onset'), 'triage', 'the re-entered cycle restarts at triage')
  assert.throws(() => svc.nextEvent('convalescence'), TypeError, 'the recovery outcome is required')
  assert.throws(() => svc.nextEvent('convalescence', { recovered: 'yes' }), TypeError,
    'the recovery outcome must be boolean')

  const events = [...svc.eventTypes]
  assert.equal(events.length, 9, 'exactly 8 care events plus reading_books')
  for (const careEvent of CARE_CYCLE) assert.ok(events.includes(careEvent), `missing care event ${careEvent}`)
  assert.ok(events.includes('reading_books'), 'reading_books must be a separate event')
  assert.equal(svc.nextEvent('reading_books'), null, 'reading_books is not part of the closed cycle')

  // --- roles, areas, 16 functional areas ----------------------------------
  assert.equal(svc.areas.length, 16, 'the paper defines 16 functional areas')
  assert.equal(new Set(svc.areas).size, 16, 'functional areas must be distinct')
  for (const area of NAMED_AREAS) assert.ok(svc.areas.includes(area), `missing paper area ${area}`)
  for (const name of events) {
    assert.equal(svc.eventRole[name], EVENT_ROLE[name], `role of ${name}`)
    assert.equal(svc.eventArea[name], EVENT_AREA[name], `area of ${name}`)
    assert.ok(svc.areas.includes(svc.eventArea[name]), `area of ${name} must exist`)
  }

  // --- stage-scoped patient visibility ------------------------------------
  const patient = {
    basicInfo: { age: 55, gender: 'male', name: 'Kenneth Morgan' },
    medicalHistory: ['chickenpox'],
    symptoms: ['blisters', 'pain', 'rash'],
    examinationReports: { pcr: 'VZV positive', blood: 'VZV antibodies' },
    diagnosis: 'herpes zoster',
  }
  const consultation = svc.projectPatientView('consultation', patient)
  assert.deepEqual(Object.keys(consultation).sort(), ['basicInfo', 'medicalHistory', 'symptoms'],
    'consultation sees only basic information, history and symptoms')
  assert.equal(consultation.examinationReports, undefined, 'consultation must not see reports')
  assert.equal(consultation.diagnosis, undefined, 'ground-truth diagnosis must stay hidden')

  const examination = svc.projectPatientView('examination', patient)
  assert.deepEqual(Object.keys(examination).sort(), ['basicInfo', 'medicalHistory', 'symptoms'],
    'examination selection happens before any report exists')
  assert.equal(examination.examinationReports, undefined, 'reports are not readable before diagnosis')

  const diagnosis = svc.projectPatientView('diagnosis', patient)
  assert.deepEqual(
    Object.keys(diagnosis).sort(),
    ['basicInfo', 'examinationReports', 'medicalHistory', 'symptoms'],
    'diagnosis sees the reports on top of the visible medical record',
  )
  assert.equal(diagnosis.examinationReports.pcr, 'VZV positive')
  assert.equal(diagnosis.diagnosis, undefined, 'ground-truth diagnosis must not leak into the diagnosis view')

  assert.deepEqual(svc.projectPatientView('triage', patient), {}, 'triage view carries no medical decision fields')
  assert.equal(Object.keys(patient).length, 5, 'projection must not mutate the patient record')
  assert.throws(() => svc.projectPatientView('consultation', null), TypeError)

  // --- the extra doctor "Reading Books" schedule --------------------------
  assert.equal(svc.shouldReadBooks({ onDuty: true, treatedCount: 10, interval: 5 }), false,
    'on-duty doctors do not read books')
  assert.equal(svc.shouldReadBooks({ onDuty: false, treatedCount: 10, interval: 5 }), true,
    '10 is a multiple of the configured interval')
  assert.equal(svc.shouldReadBooks({ onDuty: false, treatedCount: 7, interval: 5 }), false,
    '7 is not a multiple of the configured interval')
  assert.equal(svc.shouldReadBooks({ onDuty: false, treatedCount: 0, interval: 5 }), false,
    'a doctor who treated nobody has no reading trigger')
  assert.equal(svc.shouldReadBooks({ onDuty: false, treatedCount: 10, interval: 0 }), false,
    'zero interval disables reading')
  assert.throws(() => svc.shouldReadBooks({ onDuty: 'no', treatedCount: 1, interval: 1 }), TypeError)

  // --- queue discipline: priority first, FIFO within equal priority --------
  const q0 = drainAll(svc, assert)
  svc.enqueue({ type: 'consultation', patientId: 'q-p1', priority: 0 })
  svc.enqueue({ type: 'triage', patientId: 'q-p2', priority: 5 })
  svc.enqueue({ type: 'dispensary', patientId: 'q-p3', priority: 0 })

  const first = svc.dequeue()
  assert.ok(first, 'a queued task must be dispatchable')
  assert.equal(first.patientId, 'q-p2', 'the higher priority must be dispatched first')
  assert.equal(first.type, 'triage')
  assert.equal(first.priority, 5)
  assert.equal(first.role, 'nurse')
  assert.equal(first.area, 'triage_station')
  svc.complete(first.id, { ok: true })

  const second = svc.dequeue()
  assert.equal(second.patientId, 'q-p1', 'equal priority stays FIFO (first enqueued wins)')
  svc.complete(second.id, { ok: true })
  const third = svc.dequeue()
  assert.equal(third.patientId, 'q-p3', 'the remaining equal-priority task follows')
  svc.complete(third.id, { ok: true })

  const q1 = svc.snapshot()
  assert.equal(q1.queued, 0, 'all three dispatched tasks left the queue')
  assert.equal(countOf(q1, 'enqueued') - countOf(q0, 'enqueued'), 3)
  assert.equal(countOf(q1, 'started') - countOf(q0, 'started'), 3)
  assert.equal(countOf(q1, 'completed') - countOf(q0, 'completed'), 3)

  // --- concurrency bounds, every number derived from the installed config --
  const cfg = q1.config
  assert.ok(Number.isInteger(cfg.maxConcurrentPerRole) && cfg.maxConcurrentPerRole >= 1,
    'the role concurrency cap must be a positive integer')
  assert.ok(Number.isInteger(cfg.maxConcurrentPerArea) && cfg.maxConcurrentPerArea >= 1,
    'the area concurrency cap must be a positive integer')
  const effectiveCap = Math.min(cfg.maxConcurrentPerRole, cfg.maxConcurrentPerArea)

  for (let i = 0; i <= effectiveCap; i += 1) svc.enqueue({ type: 'triage', patientId: `cap-p${i}` })
  const dispatched = []
  for (let i = 0; i < effectiveCap; i += 1) {
    const task = svc.dequeue()
    assert.ok(task, `dispatch ${i + 1} of ${effectiveCap} must succeed under both caps`)
    dispatched.push(task)
  }
  assert.equal(svc.dequeue(), null, 'one more dispatch must be blocked by the shared role/area bound')
  const capped = svc.snapshot()
  assert.equal(capped.roleLoad.nurse, effectiveCap, 'the nurse role must carry exactly the allowed load')
  assert.equal(capped.areaLoad.triage_station, effectiveCap, 'the triage station must carry exactly the allowed load')
  assert.equal(capped.running, effectiveCap)

  // The bound is per role and per area, not a global stop: a doctor in the
  // consultation room must still be dispatchable while nurse/triage is full.
  svc.enqueue({ type: 'consultation', patientId: 'cap-doctor' })
  const otherRole = svc.dequeue()
  assert.ok(otherRole, 'a full nurse/triage bound must not block a different role and area')
  assert.equal(otherRole.role, 'doctor')
  assert.equal(otherRole.area, 'consultation_room')
  const capped2 = svc.snapshot()
  assert.equal(capped2.roleLoad.nurse, effectiveCap, 'the nurse load is unchanged by the doctor task')
  assert.equal(capped2.areaLoad.triage_station, effectiveCap, 'the triage-station load is unchanged')
  assert.equal(capped2.roleLoad.doctor, 1)

  svc.complete(dispatched[0].id, { ok: true })
  const afterRelease = svc.dequeue()
  assert.ok(afterRelease, 'releasing one slot must allow the blocked nurse task to dispatch')
  assert.equal(afterRelease.area, 'triage_station')
  for (const task of dispatched.slice(1)) svc.complete(task.id, { ok: true })
  svc.complete(afterRelease.id, { ok: true })
  svc.complete(otherRole.id, { ok: true })
  drainAll(svc, assert)

  // --- retry then drop, with the budget taken from the config -------------
  const r0 = svc.snapshot()
  svc.enqueue({ type: 'examination', patientId: 'retry-p1' })
  let retryTaskId
  for (let attempt = 0; attempt <= cfg.maxRetries; attempt += 1) {
    const task = svc.dequeue()
    assert.ok(task, `retry attempt ${attempt} must be dispatchable`)
    assert.equal(task.attempts, attempt, 'the attempt counter must increase monotonically')
    if (retryTaskId === undefined) retryTaskId = task.id
    assert.equal(task.id, retryTaskId, 'a retried task keeps its identity')
    const result = svc.complete(task.id, { ok: false })
    if (attempt < cfg.maxRetries) {
      assert.equal(result.status, 'retrying', 'a failure below the budget must retry')
      assert.equal(result.nextType, undefined, 'a retried task has no successor event')
    } else {
      assert.equal(result.status, 'dropped', 'a failure at the budget must drop the task')
    }
  }
  const r1 = svc.snapshot()
  assert.equal(countOf(r1, 'retried') - countOf(r0, 'retried'), cfg.maxRetries,
    'exactly maxRetries retries happen')
  assert.equal(countOf(r1, 'dropped') - countOf(r0, 'dropped'), 1, 'exactly one drop happens')
  assert.equal(countOf(r1, 'failed') - countOf(r0, 'failed'), 1, 'exactly one failure is recorded')
  assert.equal(r1.queued, 0, 'a dropped task must not stay queued')
  assert.equal(r1.running, 0, 'a dropped task must not stay running')

  // --- care-cycle cap and recovery closure --------------------------------
  assert.ok(Number.isInteger(cfg.maxCareCycles) && cfg.maxCareCycles >= 1,
    'the care-cycle cap must be a positive integer')
  svc.enqueue({ type: 'convalescence', patientId: 'cycle-p1', cycle: 0 })
  const reentries = []
  for (let round = 1; round <= cfg.maxCareCycles; round += 1) {
    const task = svc.dequeue()
    assert.ok(task, `care cycle round ${round} of ${cfg.maxCareCycles} must run`)
    const result = svc.complete(task.id, { ok: true, recovered: false })
    if (round < cfg.maxCareCycles) {
      assert.equal(result.nextType, 'disease_onset', 'an unrecovered patient re-enters the cycle')
      assert.notEqual(result.exhausted, true, `round ${round} must not be exhausted yet`)
      reentries.push(result.nextType)
      svc.enqueue({ type: 'convalescence', patientId: 'cycle-p1', cycle: result.cycle ?? round })
    } else {
      assert.equal(result.nextType, null, `round ${cfg.maxCareCycles} must hit the configured cap and close`)
      assert.equal(result.exhausted, true, 'exhaustion must be reported explicitly')
    }
  }
  assert.equal(reentries.length, cfg.maxCareCycles - 1,
    'an unrecovered patient is allowed exactly maxCareCycles - 1 re-entries')

  svc.enqueue({ type: 'convalescence', patientId: 'cycle-p2', cycle: 0 })
  const recoveredTask = svc.dequeue()
  const recoveredResult = svc.complete(recoveredTask.id, { ok: true, recovered: true })
  assert.equal(recoveredResult.nextType, null, 'a recovered patient closes the loop')
  assert.notEqual(recoveredResult.exhausted, true, 'recovery is not exhaustion')

  const c0 = svc.snapshot()
  svc.enqueue({ type: 'convalescence', patientId: 'cycle-p3', cycle: 0 })
  const malformed = svc.dequeue()
  assert.throws(() => svc.complete(malformed.id, { ok: true }), TypeError,
    'a convalescence outcome without a recovery result must be rejected')
  const c1 = svc.snapshot()
  assert.equal(c1.running, 0, 'a rejected outcome must not leave a hanging running task')
  assert.equal(c1.queued, 0, 'a rejected outcome must not re-queue the task')
  assert.equal(countOf(c1, 'completed') - countOf(c0, 'completed'), 0, 'a rejected outcome is not a completion')

  // --- reading_books task and its statistics ------------------------------
  const b0 = svc.snapshot()
  svc.enqueue({ type: 'reading_books', patientId: 'book-p1' })
  const bookTask = svc.dequeue()
  assert.ok(bookTask, 'the reading event must be dispatchable')
  assert.equal(bookTask.role, 'doctor')
  assert.equal(bookTask.area, 'library')
  const bookResult = svc.complete(bookTask.id, { ok: true })
  assert.equal(bookResult.nextType, null, 'reading_books has no successor event')
  const b1 = svc.snapshot()
  assert.equal(countOf(b1, 'readingBooks') - countOf(b0, 'readingBooks'), 1,
    'the reading event must be counted once')

  // --- invalid input is rejected, not silently accepted -------------------
  assert.throws(() => svc.enqueue({ type: 'not_an_event', patientId: 'x' }), TypeError)
  assert.throws(() => svc.enqueue({ type: 'triage' }), TypeError, 'a patient identity is required')
  assert.throws(() => svc.enqueue({ type: 'triage', patientId: 'x', priority: 1.5 }), TypeError,
    'priority must be an integer')
  assert.throws(() => svc.complete('missing-task-id', { ok: true }))

  const done = svc.snapshot()
  assert.equal(done.queued, 0, 'no task may remain queued')
  assert.equal(done.running, 0, 'no task may remain running')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assertEntryShape(entryId, role, assert)
  assert.ok(ctx && ctx.agents && typeof ctx.agents.create === 'function',
    'native agents.create must remain available')
  assert.equal(typeof ctx.agents.resume, 'function', 'native agents.resume must remain available')
  assert.equal(typeof runTask, 'function', 'the harness must provide a real runTask')

  const svc = serviceOf(ctx, assert)

  // The orchestration must be model-visible through a real registered tool.
  let definition
  try {
    definition = ctx.tools.get(TOOL)
  } catch {
    definition = undefined
  }
  assert.ok(definition, `the orchestrator must register the model-visible tool ${TOOL}`)
  assert.equal(typeof definition.execute, 'function', `${TOOL}.execute must be callable`)
  const schemas = ctx.tools.schemas()
  const schema = schemas.find(item => item && item.name === TOOL)
  assert.ok(schema, `${TOOL} must appear in the model-visible tool schemas`)
  assert.equal(schema.parameters.type, 'object')
  assert.ok(Array.isArray(schema.parameters.required) && schema.parameters.required.includes('action'),
    'the action argument must be required')
  assert.ok(schema.parameters.properties && schema.parameters.properties.action,
    'the action argument must be declared')

  const MARK = 'SYNTHETIC-HOSPITAL-ORCHESTRATION-2026-11-23'
  const PROMPT = [
    MARK,
    'Drive the Agent Hospital event queue with the medagentzero_orchestrate tool:',
    'dequeue the next runnable task, take a snapshot, enqueue a triage for synthetic-turn-triage at',
    'priority 5, then take a final snapshot and report the dispatched event.',
  ].join('\n')
  const FINAL_TEXT = 'Synthetic orchestration turn complete: examination dispatched for synthetic-pre-exam.'

  // Shared-state setup through the real service before the turn: the tool must
  // drive exactly this queue, not a private copy.
  const seeded = { consulted: null, examined: null, base: null }
  const result = await runTask({
    prompt: PROMPT,
    responses: [
      { tool: TOOL, arguments: { action: 'dequeue' } },
      { tool: TOOL, arguments: { action: 'snapshot' } },
      { tool: TOOL, arguments: { action: 'enqueue', event: 'triage', patientId: 'synthetic-turn-triage', priority: 5 } },
      { tool: TOOL, arguments: { action: 'snapshot' } },
      FINAL_TEXT,
    ],
    before(agent) {
      assert.ok(agent, 'runTask must hand the real Agent to before()')
      drainAll(svc, assert)
      seeded.base = svc.snapshot()
      seeded.consulted = svc.enqueue({ type: 'consultation', patientId: 'synthetic-pre-consult', priority: 1 })
      seeded.examined = svc.enqueue({ type: 'examination', patientId: 'synthetic-pre-exam', priority: 9 })
    },
  })

  assert.ok(seeded.base, 'the before() hook must have seeded the shared queue')
  const base = seeded.base
  const requests = result && Array.isArray(result.requests) ? result.requests : []
  const events = result && Array.isArray(result.events) ? result.events : []
  assert.ok(requests.length >= 5, 'one model request per deterministic response')

  // The tool travels through the real model context of the first request.
  const firstRequest = requests[0]
  assert.ok(Array.isArray(firstRequest.messages), 'model requests must carry messages')
  const firstBody = firstRequest.messages.map(message => textOf(message.content)).join('\n')
  assert.ok(firstBody.includes(MARK), 'the task prompt must reach the model')
  assert.ok(Array.isArray(firstRequest.tools) && firstRequest.tools.some(tool => tool && tool.name === TOOL),
    `the first model request must expose ${TOOL}`)

  // Collect the real tool calls and their settled results.
  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 4, 'the Agent turn must execute four orchestration tool calls')
  for (const call of calls) assert.equal(call.data.name, TOOL)

  const values = []
  for (const call of calls) {
    const settled = events.find(event => event.type === 'tool/result' && event.data && event.data.message
      && event.data.message.toolCallId === call.data.callId)
    assert.ok(settled, `missing tool result for ${call.data.callId}`)
    assert.notEqual(settled.data.message.isError, true, 'orchestration tool calls must not fail')
    const value = readToolValue(settled.data.message)
    assert.ok(value && typeof value === 'object', 'tool results must be JSON objects')
    values.push(value)
  }
  const [dequeueValue, snapBefore, enqueueValue, snapAfter] = values

  // The dispatched task must be the seeded examination (priority 9 > 1), so the
  // tool provably drove the service state created before the turn.
  assert.equal(dequeueValue.action, 'dequeue')
  assert.ok(dequeueValue.task && typeof dequeueValue.task === 'object', 'dequeue must return the dispatched task')
  assert.equal(dequeueValue.task.type, 'examination')
  assert.equal(dequeueValue.task.patientId, 'synthetic-pre-exam', 'priority 9 must win over priority 1')
  assert.equal(dequeueValue.task.id, seeded.examined, 'the dispatched task must be the seeded service task')
  assert.equal(dequeueValue.task.role, 'nurse')
  assert.equal(dequeueValue.task.area, 'examination_room')
  assert.equal(dequeueValue.queued, 1, 'the lower-priority consultation stays queued')
  assert.equal(dequeueValue.running, 1, 'exactly the dispatched examination is running')

  assert.equal(snapBefore.action, 'snapshot')
  assert.equal(snapBefore.queued, 1)
  assert.equal(snapBefore.running, 1)

  assert.equal(enqueueValue.action, 'enqueue')
  assert.equal(typeof enqueueValue.taskId, 'string')
  assert.equal(enqueueValue.task.type, 'triage')
  assert.equal(enqueueValue.task.patientId, 'synthetic-turn-triage')
  assert.equal(enqueueValue.task.priority, 5)
  assert.equal(enqueueValue.task.role, 'nurse')
  assert.equal(enqueueValue.task.area, 'triage_station')
  assert.notEqual(enqueueValue.taskId, dequeueValue.task.id)

  assert.equal(snapAfter.action, 'snapshot')
  assert.equal(snapAfter.queued, 2, 'the consultation and the new triage are queued')
  assert.equal(snapAfter.running, 1)

  // The service state independently confirms the model-visible numbers.
  const after = svc.snapshot()
  assert.equal(after.stats.enqueued - base.stats.enqueued, 3, 'two seeded + one tool enqueue')
  assert.equal(after.stats.started - base.stats.started, 1, 'exactly one task was dispatched in the turn')
  assert.equal(after.stats.completed - base.stats.completed, 0, 'no task was completed during the turn')
  assert.equal(after.queued, 2, 'the service holds the same two queued tasks')
  assert.equal(after.running, 1, 'the service holds the same running examination')
  assert.equal(snapAfter.stats.enqueued, after.stats.enqueued)
  assert.equal(snapAfter.stats.started, after.stats.started)

  // The model-visible result must travel back into the model context, once per
  // call: count within the single last request body.
  const lastRequest = requests[requests.length - 1]
  const toolMessages = lastRequest.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 4, 'the last model request must carry each of the four tool results once')
  const modelVisible = toolMessages.map(message => textOf(message.content)).join('\n')
  assert.ok(modelVisible.includes('synthetic-pre-exam'), 'the model must see the dispatched patient')
  assert.ok(modelVisible.includes('examination_room'), 'the model must see the dispatched area')
  assert.ok(modelVisible.includes('synthetic-turn-triage'), 'the model must see the enqueued triage task')

  // Continue the same real state machine outside the turn: the examination
  // completes, then the priority order dispatches triage before consultation.
  const examResult = svc.complete(dequeueValue.task.id, { ok: true })
  assert.equal(examResult.nextType, 'diagnosis', 'examination advances to diagnosis')
  const nextTriage = svc.dequeue()
  assert.ok(nextTriage, 'the queued triage must dispatch once the slot is free')
  assert.equal(nextTriage.patientId, 'synthetic-turn-triage', 'priority 5 dispatches before priority 1')
  assert.equal(nextTriage.type, 'triage')
  assert.equal(svc.complete(nextTriage.id, { ok: true }).nextType, 'registration')
  const nextConsult = svc.dequeue()
  assert.ok(nextConsult, 'the queued consultation must dispatch')
  assert.equal(nextConsult.patientId, 'synthetic-pre-consult')
  assert.equal(nextConsult.type, 'consultation')
  assert.equal(svc.complete(nextConsult.id, { ok: true }).nextType, 'examination')

  const end = svc.snapshot()
  assert.equal(end.queued, 0, 'the shared queue must be drained')
  assert.equal(end.running, 0, 'no task may be left running')

  const assistant = events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistant, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT,
    'the final answer must be the deterministic model response')

  // Native Agent creation still works in this Profile: the extension did not
  // take over the AgentFactory. Create a real agent and release the handle.
  const cwd = ctx.session && ctx.session.header && typeof ctx.session.header.cwd === 'string'
    ? ctx.session.header.cwd
    : undefined
  let handle
  try {
    handle = await ctx.agents.create({
      sessionId: `medagentzero-check-${Date.now().toString(36)}`,
      ...(cwd ? { meta: { cwd } } : {}),
    })
  } catch (error) {
    assert.ok(false, `native agents.create must still mint a real Agent: ${error && error.message}`)
  }
  assert.ok(handle && handle.agent, 'agents.create must return an Agent handle')
  for (const method of ['cancel', 'whenIdle', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof handle.agent[method], 'function', `the native Agent must expose ${method}`)
  }
  assert.equal(typeof handle.dispose, 'function', 'the Agent handle must be disposable')
  await handle.dispose()
}