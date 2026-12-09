// Independent acceptance checks for a MedGraph-style two-stage orchestration
// extension service (deterministic session ingestion + question retrieval).
//
// Only real DSH host services are used: the checks boot through the harness,
// call the freshly installed plugin through the real ctx, and integration
// drives a real native Agent with deterministic model responses. No mocks, no
// network, no real model calls.
//
// The service contract exercised here is the one declared by the Entry:
//   ingestSession({sessionId, date, dialogue, facts}) -> added fact descriptors
//   answerQuestion({question, askedAt?, subject?}) -> retrieval state whose
//     memorySlot text is directly injectable into an answer prompt.
// The service may be registered under any uniquely prefixed name; the lookups
// below are deliberately tolerant and only require the two declared methods.

const SERVICE_NAMES = [
  'medgraphPipeline',
  'medgraph-pipeline',
  'medgraphPipelineService',
  'medgraph-pipeline-service',
]

function findService(ctx, assert) {
  const tried = []
  for (const name of SERVICE_NAMES) {
    tried.push(name)
    let value
    try {
      value = ctx.get(name)
    } catch {
      value = undefined
    }
    if (value && typeof value.ingestSession === 'function' && typeof value.answerQuestion === 'function') return {name, service: value}
  }
  assert.ok(false, 'the plugin must register a uniquely prefixed orchestration service exposing ingestSession() and answerQuestion(); looked up: ' + tried.join(', '))
}

function slotOf(result) {
  if (!result || typeof result !== 'object') return ''
  if (typeof result.memorySlot === 'string' && result.memorySlot.length > 0) return result.memorySlot
  const parts = []
  if (typeof result.profile === 'string') parts.push(result.profile)
  if (typeof result.evidence === 'string') parts.push(result.evidence)
  return parts.join('\n')
}

function profileOf(result, slot) {
  return result && typeof result.profile === 'string' && result.profile.length > 0 ? result.profile : slot
}

function linesOf(text) {
  return text.split(/\r?\n/)
}

function stateLine(assert, text, askedAt, mustHave, mustNot = []) {
  const hits = linesOf(text).filter(line => line.includes(askedAt))
  assert.ok(hits.length > 0, 'retrieval text must render the chain state read at ' + askedAt + '; slot was:\n' + text.slice(0, 1500))
  const good = hits.some(line => mustHave.every(value => line.includes(value)) && mustNot.every(value => !line.includes(value)))
  assert.ok(good, 'state at ' + askedAt + ' must be ' + mustHave.join(' + ') + (mustNot.length ? ' without ' + mustNot.join('/') : '') + '; matching lines: ' + hits.join(' | ').slice(0, 700))
}

function markers(prefix, count, from = 1) {
  const list = []
  for (let index = from; index < from + count; index += 1) list.push(prefix + String(index).padStart(2, '0'))
  return list
}

function countMarkers(text, list) {
  return list.filter(marker => text.includes(marker)).length
}

async function expectReject(assert, work, message) {
  let rejected = false
  try {
    await work()
  } catch {
    rejected = true
  }
  assert.ok(rejected, message)
}

function fact(type, content, date, extra = {}) {
  return {type, subject: 'patient', entity: null, status: 'active', content, date, ...extra}
}

function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function userText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    if (message?.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) {
      for (const block of content) if (block && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration', 'this Entry is registered for the orchestration role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the harness must supply the real entry id')

  // 1. The Entry is an orchestration extension service, not an AgentFactory
  // replacement: the native Agent SDK must still create a real session-backed
  // Agent whose queues, lifecycle and registry publication stay intact.
  const handle = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
  try {
    assert.ok(handle && typeof handle.dispose === 'function', 'native ctx.agents.create must return {agent, dispose}')
    const agent = handle.agent
    assert.equal(agent.id, agent.session.id, 'the native Agent must own the session it names')
    assert.equal(ctx.agents.get(agent.id)?.id, agent.id, 'the native Agent must be published in the host registry')
    assert.equal(typeof agent.followup, 'function', 'the native Agent loop must stay in charge of input handling')
    assert.ok(agent.options && agent.model && agent.inbox, 'the native Agent must keep its real model and inbox')
  } finally {
    await handle.dispose()
  }

  const {service} = findService(ctx, assert)
  const ingest = session => service.ingestSession(session)

  // 2. Session ingestion builds per-(subject, entity, type) chains.
  await ingest({
    sessionId: 'mg-s01',
    date: '2024-01-12',
    dialogue: 'patient reports hypertension; started valsartan and metoprolol; aspirin allergy',
    facts: [
      fact('medication', 'valsartan 80 mg once daily', '2024-01-12', {entity: 'valsartan'}),
      fact('medication', 'metoprolol 50 mg twice daily', '2024-01-12', {entity: 'metoprolol'}),
      fact('condition', 'hypertension essential confirmed', '2024-01-12', {entity: 'hypertension', status: 'confirmed'}),
      fact('safety', 'allergic to aspirin: rash and angioedema', '2024-01-12', {entity: 'aspirin', safetyKind: 'allergy'}),
    ],
  })
  await ingest({
    sessionId: 'mg-s02',
    date: '2024-03-21',
    dialogue: 'nt-probnp resulted from the March draw',
    facts: [fact('lab', 'nt-probnp 1200 pg/ml', '2024-03-21', {entity: 'nt-probnp', status: 'final', value: 1200, unit: 'pg/ml'})],
  })
  await ingest({
    sessionId: 'mg-s03',
    date: '2024-06-03',
    dialogue: 'dose escalation, metoprolol stopped, father history, March ED note, May and March results',
    facts: [
      fact('medication', 'valsartan 160 mg once daily', '2024-06-02', {entity: 'valsartan', status: 'dose_changed'}),
      fact('medication', 'metoprolol stopped', '2024-06-02', {entity: 'metoprolol', status: 'stopped'}),
      fact('medication', 'amlodipine 5 mg once daily', '2024-06-03', {entity: 'amlodipine', subject: 'family:father'}),
      fact('safety', 'father reports allergy to sulfa drugs SFAM', '2024-06-03', {entity: 'sulfa', subject: 'family:father', safetyKind: 'allergy'}),
      fact('lab', 'nt-probnp 1050 pg/ml', '2024-05-23', {entity: 'nt-probnp', status: 'final', value: 1050, unit: 'pg/ml'}),
      fact('vital', 'heart rate 88 bpm', '2024-03-20', {entity: 'heart rate', value: 88, unit: 'bpm'}),
      fact('lab', 'troponin negative', '2024-03-20', {entity: 'troponin', status: 'negative'}),
      fact('event', 'chest pain emergency department visit', '2024-03-20', {entity: 'chest pain', status: 'resolved'}),
    ],
  })
  await ingest({
    sessionId: 'mg-s04',
    date: '2024-09-05',
    dialogue: 'valsartan changed again, amlodipine started, February result re-reported',
    facts: [
      fact('medication', 'valsartan 120 mg once daily', '2024-09-05', {entity: 'valsartan', status: 'dose_changed'}),
      fact('medication', 'amlodipine 10 mg once daily', '2024-09-05', {entity: 'amlodipine'}),
      fact('lab', 'nt-probnp 870 pg/ml', '2024-02-01', {entity: 'nt-probnp', status: 'final', value: 870, unit: 'pg/ml'}),
    ],
  })

  // 3. Repeated mention (same status, same numerals once dates are removed)
  // only bumps mention bookkeeping; it is not appended to the chain.
  const repeated = await ingest({
    sessionId: 'mg-s05',
    date: '2024-10-01',
    dialogue: 'patient confirms valsartan 120 mg is unchanged',
    facts: [fact('medication', 'valsartan 120 mg once daily (2024-10-01)', '2024-10-01', {entity: 'valsartan', status: 'dose_changed'})],
  })
  assert.ok(Array.isArray(repeated), 'ingestSession must report the records it created')
  assert.equal(repeated.length, 0, 'a repeated mention must not create a second chain record')

  // 4. A real status change is appended, superseding the previous tail.
  const stopped = await ingest({
    sessionId: 'mg-s06',
    date: '2024-11-01',
    dialogue: 'valsartan withdrawn',
    facts: [fact('medication', 'valsartan 120 mg stopped', '2024-11-01', {entity: 'valsartan', status: 'stopped'})],
  })
  assert.ok(Array.isArray(stopped), 'ingestSession must report the records it created')
  assert.equal(stopped.length, 1, 'a changed status must append exactly one chain record')

  // 5. Point-in-time reading: the anchor is the record in force at askedAt,
  // while the matched record stays the chain tail and its predecessor is
  // reported as the superseded relation.
  const early = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', askedAt: '2024-03-01', subject: 'patient'}))
  stateLine(assert, early, '2024-03-01', ['80 mg'], ['160 mg', '120 mg'])
  assert.ok(early.includes('120 mg'), 'the matched valsartan record must still be rendered next to the historical anchor')

  const middle = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', askedAt: '2024-07-01', subject: 'patient'}))
  stateLine(assert, middle, '2024-07-01', ['160 mg'], ['80 mg', '120 mg'])
  assert.ok(middle.includes('120 mg'), 'the matched tail (120 mg) must be rendered')
  assert.ok(middle.includes('80 mg'), 'the record replaced by the 160 mg state must be rendered as the superseded relation')

  const tail = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', subject: 'patient'}))
  assert.ok(tail.includes('120 mg'), 'without askedAt the chain tail must be used')

  const beforeStop = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', askedAt: '2024-10-05', subject: 'patient'}))
  stateLine(assert, beforeStop, '2024-10-05', ['120 mg'], ['stop'])
  assert.ok(linesOf(beforeStop).some(line => /stop/i.test(line)), 'the matched record must expose the later stopped status of the chain tail')

  // 6. Labs keep every record and read by event date, not insertion order.
  const labEarly = slotOf(await service.answerQuestion({question: 'What is the nt-probnp value?', askedAt: '2024-04-01', subject: 'patient'}))
  stateLine(assert, labEarly, '2024-04-01', ['1200'])
  const labLatest = slotOf(await service.answerQuestion({question: 'What is the nt-probnp value?', subject: 'patient'}))
  assert.ok(labLatest.includes('1050'), 'the lab anchor must be the latest record by event date (2024-05-23), not the latest insertion (2024-02-01)')

  // 7. Retrieval is restricted to the requested subject (default patient).
  const patientAmlodipine = slotOf(await service.answerQuestion({question: 'amlodipine dose', subject: 'patient'}))
  assert.ok(patientAmlodipine.includes('10 mg'), 'the patient amlodipine chain must be retrieved')
  assert.ok(!patientAmlodipine.includes('5 mg'), 'another subject\'s amlodipine record must not be retrieved')
  assert.ok(!patientAmlodipine.includes('SFAM'), 'another subject\'s safety facts must not leak into the patient memory slot')
  const fatherAmlodipine = slotOf(await service.answerQuestion({question: 'amlodipine dose', subject: 'family:father'}))
  assert.ok(fatherAmlodipine.includes('5 mg'), 'the requested subject\'s chain must be retrieved')
  assert.ok(!fatherAmlodipine.includes('10 mg'), 'the patient chain must not replace the requested subject')
  assert.ok(fatherAmlodipine.includes('SFAM'), 'the requested subject\'s safety facts belong in the profile')

  // 8. The rendered profile is deterministic: current state per chain, the
  // latest fact date, and safety facts which are never trimmed away.
  const profileSlot = await service.answerQuestion({question: 'heart rate today', subject: 'patient'})
  const profile = profileOf(profileSlot, slotOf(profileSlot))
  assert.ok(profile.includes('2024-11-01'), 'the profile must carry the latest fact date (2024-11-01)')
  assert.ok(linesOf(profile).some(line => /metoprolol/i.test(line) && /stop/i.test(line)), 'the profile must render the stopped metoprolol state')
  assert.ok(linesOf(profile).some(line => /amlodipine/i.test(line) && line.includes('10')), 'the profile must render the current amlodipine state')
  assert.ok(/aspirin/i.test(profile), 'safety facts must always be part of the profile')

  // 9. Explicit event dates select a date window: records of that exact date
  // plus the medication/condition state in force then. A year-only match
  // would drag in the 2024-03-21 lab and the later dose escalation.
  const decoys = markers('zqx', 12)
  await ingest({
    sessionId: 'mg-s07',
    date: '2024-12-01',
    dialogue: 'headache notes',
    facts: decoys.map((marker, index) =>
      fact('symptom', 'headache recorded note ' + marker, '2024-12-01', {entity: null, status: 'reported', seq: index}),
    ),
  })
  const windowSlot = slotOf(await service.answerQuestion({question: 'What was recorded on 2024-03-20?', subject: 'patient'}))
  assert.ok(windowSlot.includes('88 bpm'), 'the vital recorded on 2024-03-20 must be in the date window')
  assert.ok(windowSlot.includes('troponin negative'), 'the lab recorded on 2024-03-20 must be in the date window')
  assert.ok(windowSlot.includes('chest pain'), 'the event recorded on 2024-03-20 must be in the date window')
  assert.ok(windowSlot.includes('80 mg'), 'the medication state in force on 2024-03-20 (valsartan 80 mg) must be included')
  assert.ok(windowSlot.includes('50 mg'), 'the medication state in force on 2024-03-20 (metoprolol 50 mg) must be included')
  assert.ok(!windowSlot.includes('1200'), 'a record dated 2024-03-21 must not enter the 2024-03-20 window (no year-only matching)')
  assert.ok(!windowSlot.includes('1050'), 'a record dated 2024-05-23 must not enter the 2024-03-20 window')

  // 10. Causal neighbours are resolved inside the session that declared them,
  // capped at four, and never silently replaced by older subject facts.
  await ingest({
    sessionId: 'mg-m01',
    date: '2024-08-01',
    dialogue: 'mother mobility review',
    facts: [1, 2, 3, 4, 5, 6].map(index => fact('symptom', 'mobility review note m1-' + index, '2024-08-01', {subject: 'family:mother', status: 'reported'})),
  })
  const events = ['zce0', 'zce1', 'zce2', 'zce3', 'zce4', 'zce5']
  await ingest({
    sessionId: 'mg-m02',
    date: '2024-11-21',
    dialogue: 'mother cough review with six precipitating events',
    facts: [
      ...events.map(marker => fact('event', 'event marker ' + marker + ' unrelated detail', '2024-11-21', {subject: 'family:mother', status: 'reported'})),
      ...[1, 2, 3, 4, 5, 6, 7, 8].map(index =>
        fact('medication', 'cough syrup dextromethorphan 10 ml bottle ' + index, '2024-11-20', {subject: 'family:mother', entity: 'coughsyrup-' + index}),
      ),
      fact('symptom', 'cough zcs recurring at night', '2024-11-21', {subject: 'family:mother', status: 'reported', causes: [0, 1, 2, 3, 4, 5]}),
    ],
  })
  const causalSlot = slotOf(await service.answerQuestion({question: 'cough zcs', subject: 'family:mother'}))
  const causalCount = countMarkers(causalSlot, events)
  assert.equal(causalCount, 4, 'exactly four causal neighbours must be attached to the matched symptom; found ' + causalCount + ' of ' + events.join(','))

  // 11. The retrieval unit budget: a chain counts once even with many records,
  // and at most eight units are assembled.
  const capped = slotOf(await service.answerQuestion({question: 'headache', subject: 'patient'}))
  assert.equal(countMarkers(capped, decoys), 8, 'the competing symptom records must be capped at the eight retrieval units')

  // 12. Fusion keeps the lexically relevant chain and does not simply return
  // the most recently mentioned single facts.
  const relevant = slotOf(await service.answerQuestion({question: 'valsartan dose', subject: 'patient'}))
  assert.ok(relevant.includes('valsartan'), 'the lexically relevant chain must be retrieved')
  assert.ok(relevant.includes('120 mg'), 'the current valsartan record must be in the slot')
  assert.ok(countMarkers(relevant, decoys) < 8, 'irrelevant symptom units must not fill the whole budget next to a matching chain')

  // 13. Safety facts are append-only and never truncated by the profile budget.
  const flood = markers('SFZ', 40)
  await ingest({
    sessionId: 'mg-s08',
    date: '2024-12-05',
    dialogue: 'allergy list imported verbatim',
    facts: [
      ...flood.map((marker, index) => fact('safety', 'allergy note ' + marker + ' avoid this drug class because of documented reaction', '2024-12-05', {entity: 'class-' + marker, safetyKind: 'allergy', seq: index})),
      fact('safety', 'safety narrative SFBIG-START ' + 'x'.repeat(1900) + ' SFBIG-END', '2024-12-05', {entity: 'narrative', safetyKind: 'note'}),
      fact('safety', 'allergic to aspirin: rash and angioedema', '2024-12-05', {entity: 'aspirin', safetyKind: 'allergy'}),
    ],
  })
  const flooded = await service.answerQuestion({question: 'aspirin allergy', subject: 'patient'})
  const floodedProfile = profileOf(flooded, slotOf(flooded))
  assert.equal(countMarkers(floodedProfile, flood), 40, 'every safety fact must survive into the profile')
  assert.ok(floodedProfile.includes('SFBIG-END'), 'a long safety fact must be rendered completely, not cut at the profile budget')
  assert.ok(floodedProfile.length > 1600, 'safety facts must not be trimmed to fit the ~1600 char profile budget')
  assert.ok(linesOf(floodedProfile).filter(line => /aspirin/i.test(line)).length >= 2, 'safety facts are append-only: the repeated aspirin allergy stays as a second record')

  // 14. Same question, same state, same text.
  const first = await service.answerQuestion({question: 'valsartan dose', askedAt: '2024-07-01', subject: 'patient'})
  const second = await service.answerQuestion({question: 'valsartan dose', askedAt: '2024-07-01', subject: 'patient'})
  assert.equal(typeof first.memorySlot, 'string', 'answerQuestion must return a memorySlot string for direct prompt filling')
  assert.equal(first.memorySlot, second.memorySlot, 'retrieval must be deterministic for identical state and question')

  // 15. Invalid input is rejected rather than silently ingested or rendered.
  await expectReject(assert, () => ingest({sessionId: 'mg-bad-1', date: '2024-12-06', dialogue: '', facts: [{type: 'medication', subject: 'patient', entity: 'x', status: 'active', date: '2024-12-06'}]}), 'a fact without content must be rejected')
  await expectReject(assert, () => ingest({sessionId: 'mg-bad-2', date: '2024-12-06', dialogue: '', facts: [{type: 'medication', subject: 'patient', entity: 'x', content: 'x 1 mg', status: 'active', date: '01/02/2024'}]}), 'a fact without an ISO YYYY-MM-DD date must be rejected')
  await expectReject(assert, () => service.answerQuestion({}), 'answerQuestion without a question must be rejected')
  await expectReject(assert, () => service.answerQuestion({question: '   '}), 'answerQuestion with an empty question must be rejected')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration', 'this Entry is registered for the orchestration role')
  assert.equal(typeof runTask, 'function', 'the integration phase must receive runTask')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the harness must supply the real entry id')
  const {service} = findService(ctx, assert)

  // A real Agent task consumes the memory slot produced by the mechanism; the
  // slot text must reach the model request verbatim and must change when the
  // ingested state changes.
  await service.ingestSession({
    sessionId: 'mg-i01',
    date: '2024-01-12',
    dialogue: 'started valsartan, aspirin allergy',
    facts: [
      fact('medication', 'valsartan 80 mg once daily', '2024-01-12', {entity: 'valsartan'}),
      fact('safety', 'allergic to aspirin: rash and angioedema', '2024-01-12', {entity: 'aspirin', safetyKind: 'allergy'}),
    ],
  })
  await service.ingestSession({
    sessionId: 'mg-i02',
    date: '2024-06-03',
    dialogue: 'valsartan increased',
    facts: [fact('medication', 'valsartan 160 mg once daily', '2024-06-02', {entity: 'valsartan', status: 'dose_changed'})],
  })
  const early = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', askedAt: '2024-03-01', subject: 'patient'}))
  const earlyLine = linesOf(early).find(line => line.includes('2024-03-01'))
  assert.ok(earlyLine && earlyLine.includes('80 mg'), 'the mechanism must produce the 2024-03-01 state before the task runs: ' + earlyLine)

  let taskOneText = ''
  const first = await runTask({
    prompt: 'Answer using only this memory slot.\n\n' + early + '\n\nQuestion: what did the patient take for blood pressure on 2024-03-01?',
    responses: ['On 2024-03-01 the recorded dose was 80 mg once daily; the aspirin allergy still applies.'],
    before: async agent => {
      assert.equal(agent.id, agent.session.id, 'the task must run on a real native Agent session')
      assert.ok(agent.inbox && Array.isArray(agent.inbox.nextTurn), 'the native Agent input queues must stay intact')
      assert.equal(ctx.agents.get(agent.id)?.id, agent.id, 'the native Agent must still be published in the host registry')
    },
    after: async (agent, result) => {
      assert.equal(result.requests.length, 1, 'one deterministic response must produce exactly one model request')
      const prompt = userText(result.requests[0])
      assert.ok(prompt.includes(earlyLine), 'the mechanism memory slot line must reach the model request verbatim')
      const hits = linesOf(prompt).filter(line => line.includes('2024-03-01'))
      assert.ok(hits.some(line => line.includes('80 mg') && !line.includes('160 mg')), 'the model-visible context must state the 80 mg state at 2024-03-01, not the later dose')
      assert.ok(/aspirin/i.test(prompt), 'the safety fact must be visible in the model context')
      assert.ok(result.events.some(event => event.type === 'turn/start') && result.events.some(event => event.type === 'turn/end'), 'the task must be a complete native Agent turn')
      assert.equal(typeof agent.followup, 'function', 'the native Agent loop must remain in charge')
      taskOneText = prompt
    },
  })

  // Ingesting a new state must change the next task's model-visible context.
  await service.ingestSession({
    sessionId: 'mg-i03',
    date: '2024-09-05',
    dialogue: 'valsartan changed again',
    facts: [fact('medication', 'valsartan 120 mg once daily', '2024-09-05', {entity: 'valsartan', status: 'dose_changed'})],
  })
  const middle = slotOf(await service.answerQuestion({question: 'What is the valsartan dose?', askedAt: '2024-07-01', subject: 'patient'}))
  const middleLine = linesOf(middle).find(line => line.includes('2024-07-01'))
  assert.ok(middleLine && middleLine.includes('160 mg'), 'after the new ingestion the mechanism must produce the 2024-07-01 state: ' + middleLine)

  const second = await runTask({
    prompt: 'Answer using only this memory slot.\n\n' + middle + '\n\nQuestion: what did the patient take for blood pressure on 2024-07-01?',
    responses: ['On 2024-07-01 the recorded dose was 160 mg once daily, later replaced by 120 mg.'],
    before: async agent => {
      assert.equal(agent.id, agent.session.id, 'the second task must also run on a real native Agent session')
      assert.ok(agent.model && typeof agent.cancel === 'function', 'the native Agent model and cancellation protocol must stay intact')
    },
    after: async (agent, result) => {
      assert.equal(result.requests.length, 1, 'one deterministic response must produce exactly one model request')
      const prompt = userText(result.requests[0])
      assert.ok(prompt.includes(middleLine), 'the updated mechanism memory slot line must reach the model request verbatim')
      const hits = linesOf(prompt).filter(line => line.includes('2024-07-01'))
      assert.ok(hits.some(line => line.includes('160 mg') && !line.includes('80 mg')), 'the model-visible context must state the 160 mg state at 2024-07-01')
      assert.ok(prompt.includes('120 mg'), 'the matched current record must stay visible next to the historical state')
      assert.ok(prompt.includes('80 mg'), 'the superseded record must be visible as the relation')
      assert.notEqual(prompt, taskOneText, 'a different ingested state must change the orchestration context handed to the native Agent')
      assert.ok(result.events.some(event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'), 'the second task must complete a real native Agent turn')
      assert.equal(typeof agent.steer, 'function', 'the native Agent input protocol must stay untouched')
    },
  })

  assert.equal(second.requests.length, 1)
  assert.equal(first.requests.length, 1)
}