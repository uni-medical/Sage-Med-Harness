// LOCKED: false
// Independent acceptance for the fracture-rehabilitation contextMemory entry.
// The paper's mechanism for this entry is Eq. (3): s_{t+1} = update(s_t, u_t, y_t), with the
// per-session state s_t injected into the model context. This role EXTENDS the native Agent:
// it injects state, it does not select tools or drive the ReAct loop. The checks therefore assert
// (a) the installed plugin service deterministically advances per-session state, and
// (b) real DSH turns/session assemblies actually carry that state for the right session.
const SERVICE_NAME = 'fractureStateMemory'
const STATE_MARKER = 'Patient rehabilitation state'

const U1 = 'My NRS is 7. It has been 32 days since injury. Tibial plateau fracture, ORIF. Early mobilization. Completed 2 exercise sessions. I have numbness and tingling in the foot.'
const R1 = 'Noted.'
const U2 = 'Pain score 4 today, ROM 90 degrees, completed 1 exercise session, burning sensation'
const R2 = 'ok'
const U3 = 'I am just checking in today, nothing new. No pain score to report.'
const R3 = 'Understood. Keep up your routine.'
const U4 = 'My NRS is 11 and ROM 400 degrees'
const R4 = 'Noted.'

function stateEntries(assembled) {
  const all = [...(assembled?.sections ?? []), ...(assembled?.contexts ?? [])]
  return all.filter((entry) => entry && typeof entry.text === 'string' && entry.text.includes(STATE_MARKER))
}

function stateText(assembled) {
  return stateEntries(assembled).map((entry) => entry.text).join('\n\n')
}

async function assembleFor(ctx, agent) {
  // The host calls assembleContextFor(agent) = {agent, scope: agent}; mirror that real shape.
  return await ctx.systemPrompt.assemble({agent, scope: agent})
}

// Only selected message text blocks, never a recursive sweep of the whole raw request object.
function messageText(messages) {
  return (messages ?? []).map((message) => {
    if (!message || typeof message !== 'object') return ''
    const content = message.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
  }).join('\n')
}

function visibleRequestText(requests) {
  return requests.map((request) => messageText(request.messages)).join('\n--- request ---\n')
}

// The clinical trajectory must be reproducible; extra implementation metadata (ids, timestamps)
// must not be part of that comparison.
function clinicalProjection(state) {
  return {
    turnCount: state.turnCount,
    fractureType: state.fractureType ?? null,
    surgeryStatus: state.surgeryStatus ?? null,
    daysSinceInjury: state.daysSinceInjury ?? null,
    phase: state.phase ?? null,
    nrsHistory: [...(state.nrsHistory ?? [])],
    romMeasurements: JSON.parse(JSON.stringify(state.romMeasurements ?? [])),
    completedExerciseSessions: state.completedExerciseSessions ?? 0,
    complicationFlags: [...(state.complicationFlags ?? [])]
  }
}

async function createAgent(ctx) {
  return await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}})
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry id must be provided')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service.update === 'function' && typeof service.getState === 'function' && typeof service.history === 'function',
    'the installed profile must register the real ' + SERVICE_NAME + ' service')

  const handleA = await createAgent(ctx)
  const handleC = await createAgent(ctx)
  try {
    const sessionA = handleA.agent.session
    const empty = service.getState(sessionA)
    assert.equal(empty.turnCount, 0, 'a fresh session starts at turn 0')
    assert.equal(empty.fractureType, null)
    assert.equal(empty.phase, null)
    assert.equal(empty.daysSinceInjury, null)
    assert.deepEqual(empty.nrsHistory, [])
    assert.deepEqual(empty.romMeasurements, [])
    assert.equal(empty.completedExerciseSessions, 0)
    assert.deepEqual(empty.complicationFlags, [])
    assert.equal(empty.surgeryStatus, null, 'surgery status starts unset')

    const s1 = service.update(sessionA, U1, R1)
    assert.deepEqual(s1.nrsHistory, [7])
    assert.equal(s1.daysSinceInjury, 32)
    assert.equal(s1.fractureType, 'tibial_plateau')
    assert.equal(s1.surgeryStatus, 'operative')
    assert.equal(s1.phase, 'early_mobilization')
    assert.equal(s1.completedExerciseSessions, 2)
    assert.ok(s1.complicationFlags.includes('numbness') && s1.complicationFlags.includes('tingling'))
    assert.equal(s1.turnCount, 1)
    assert.equal(s1.romMeasurements.length, 0)

    const snapshotAfterFirstTurn = service.getState(sessionA)
    assert.deepEqual(snapshotAfterFirstTurn.nrsHistory, [7])
    assert.equal(snapshotAfterFirstTurn.turnCount, 1)

    const s2 = service.update(sessionA, U2, R2)
    assert.deepEqual(s2.nrsHistory, [7, 4], 'NRS history appends in observation order')
    assert.equal(s2.romMeasurements.length, 1)
    assert.ok(JSON.stringify(s2.romMeasurements).includes('90'), 'the ROM measurement is stored as degrees')
    assert.equal(s2.completedExerciseSessions, 3, 'completed sessions accumulate across turns')
    assert.ok(s2.complicationFlags.includes('burning'))
    assert.equal(s2.daysSinceInjury, 32, 'unmentioned fields are preserved')
    assert.equal(s2.phase, 'early_mobilization')
    assert.equal(s2.turnCount, 2)
    assert.equal(snapshotAfterFirstTurn.turnCount, 1, 'later updates must not mutate a returned snapshot')
    assert.deepEqual(snapshotAfterFirstTurn.nrsHistory, [7])

    const s3 = service.update(sessionA, U3, R3)
    assert.deepEqual(s3.nrsHistory, [7, 4], 'ambiguous text must not invent an NRS score')
    assert.equal(s3.romMeasurements.length, 1)
    assert.equal(s3.completedExerciseSessions, 3)
    assert.equal(s3.complicationFlags.length, 3)
    assert.equal(s3.phase, 'early_mobilization')
    assert.equal(s3.fractureType, 'tibial_plateau')
    assert.equal(s3.turnCount, 3)

    const s4 = service.update(sessionA, U4, R4)
    assert.deepEqual(s4.nrsHistory, [7, 4], 'out-of-range NRS 11 must be ignored')
    assert.equal(s4.romMeasurements.length, 1, 'out-of-range ROM 400 must be ignored')
    assert.equal(s4.turnCount, 4)

    const historyA = service.history(sessionA)
    assert.ok(Array.isArray(historyA) && historyA.length >= 4, 'the in-memory update log records each update')
    assert.ok(JSON.stringify(historyA).includes('NRS is 7'), 'the update log preserves the utterance for reproducibility')
    assert.ok(JSON.stringify(historyA).includes('Pain score 4'), 'the update log preserves later utterances')

    // Same observations, independent session: the trajectory must be reproducible from logs.
    const sessionB = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}})
    for (const [utterance, reply] of [[U1, R1], [U2, R2], [U3, R3], [U4, R4]]) service.update(sessionB, utterance, reply)
    assert.deepEqual(clinicalProjection(service.getState(sessionB)), clinicalProjection(service.getState(sessionA)),
      'replaying the same utterances must yield the identical clinical trajectory')

    // A fresh real Agent's assembly must not see another session's observations.
    const baselineC = stateText(await assembleFor(ctx, handleC.agent))
    assert.ok(baselineC.includes(STATE_MARKER), 'the state block must be part of the real system-prompt assembly')
    assert.match(baselineC, /Turn: 0/, 'a fresh session renders an empty state')
    assert.match(baselineC, /NRS pain history/, 'the rendered state exposes the NRS history field')
    assert.match(baselineC, /Body part/, 'the rendered state exposes the anatomical-location field')

    const sC = service.update(handleC.agent.session, 'NRS 2, ankle fracture', 'ok')
    assert.deepEqual(sC.nrsHistory, [2])
    assert.equal(sC.fractureType, 'ankle')
    assert.deepEqual(service.getState(sessionA).nrsHistory, [7, 4], 'session states are isolated')

    const entriesA = stateEntries(await assembleFor(ctx, handleA.agent))
    assert.ok(entriesA.length > 0, 'state must render into the assembled prompt for session A')
    assert.ok(entriesA.some((entry) => String(entry.name ?? '').startsWith('fracture-state-memory')),
      'the state block carries the plugin prefix')
    const textA = entriesA.map((entry) => entry.text).join('\n\n')
    assert.match(textA, /Turn: 4/)
    assert.match(textA, /NRS pain history:[^\n]*7[^\n]*4/, 'assembly must reflect the latest NRS history')
    assert.ok(textA.includes('tibial_plateau'), 'assembly must reflect the fracture type')
    assert.match(textA, /Completed exercise sessions:[^\n]*3/, 'assembly must reflect accumulated sessions')
    assert.match(textA, /ROM[^\n]*90/, 'assembly must reflect the ROM measurement')
    assert.ok(textA.includes('numbness'), 'assembly must reflect complication flags')
    assert.doesNotMatch(textA, /NRS pain history:[^\n]*2/, 'session A assembly must not include session C observations')
    assert.doesNotMatch(textA, /Fracture type:[^\n]*ankle/, 'session A assembly must not include session C fracture type')

    const textC = stateText(await assembleFor(ctx, handleC.agent))
    assert.match(textC, /NRS pain history:[^\n]*2/, 'session C assembly reflects its own observation')
    assert.match(textC, /Fracture type:[^\n]*ankle/)

    const renderedA = service.render(sessionA)
    assert.ok(typeof renderedA === 'string' && /NRS pain history:[^\n]*7[^\n]*4/.test(renderedA))
  } finally {
    await handleA.dispose()
    await handleC.dispose()
  }
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry id must be provided')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service.update === 'function' && typeof service.getState === 'function',
    'the fresh integration profile must register the real ' + SERVICE_NAME + ' service')

  let priorState
  const observed = await runTask({
    prompt: 'My NRS is 9 now. It has been 40 days since injury. Tibial plateau fracture, ORIF. I have numbness in my foot.',
    responses: ['Recorded. Keep monitoring the numbness and report any worsening.'],
    before: async (agent) => {
      // Task input from a prior turn, through the real installed service, on this real Agent's session.
      priorState = service.update(agent.session, 'NRS 3, ankle fracture, 20 days since injury', 'Prior turn noted.')
      const text = stateText(await assembleFor(ctx, agent))
      assert.match(text, /NRS pain history:[^\n]*3/, 'prior state must render for this real Agent session')
      assert.match(text, /Fracture type:[^\n]*ankle/, 'prior state fracture type must render without cross-session leakage')
    },
    after: async (agent, {requests, events}) => {
      const visible = visibleRequestText(requests)
      assert.match(visible, /NRS pain history:[^\n]*3/, 'the injected memory must reach the real model request')
      assert.match(visible, /Fracture type:[^\n]*ankle/, 'the real model request must see the prior fracture type')

      const state = service.getState(agent.session)
      assert.ok(state.nrsHistory.includes(9), 'the real turn utterance must advance patient state')
      assert.ok(state.nrsHistory.includes(3), 'prior observations remain in the history')
      assert.equal(state.daysSinceInjury, 40, 'days since injury must advance from the real turn')
      assert.equal(state.fractureType, 'tibial_plateau', 'the real turn must update the fracture type')
      assert.equal(state.surgeryStatus, 'operative', 'the real turn must update surgery status')
      assert.ok(state.complicationFlags.includes('numbness'), 'the real turn must record the complication keyword')
      assert.ok(state.turnCount > priorState.turnCount, 'a real turn must advance the per-session state counter')

      const nextText = stateText(await assembleFor(ctx, agent))
      assert.match(nextText, /NRS pain history:[^\n]*9/, 'the latest observation must render in the next assembly')
      assert.ok(nextText.includes('tibial_plateau'), 'the next assembly reflects the updated fracture type')

      const history = service.history(agent.session)
      assert.ok(Array.isArray(history) && history.length >= 1, 'the in-memory update log records the turn')
      assert.ok(JSON.stringify(history).includes('NRS is 9'), 'the update log preserves the real turn utterance')

      const userEvents = events.filter((event) => event.type === 'user/message')
      assert.ok(userEvents.length >= 1, 'the real turn has a user/message event')
      assert.ok(userEvents.some((event) => JSON.stringify(event.data?.content ?? event.data).includes('NRS is 9')),
        'the user/message event carries the observed utterance')
      assert.ok(events.some((event) => event.type === 'assistant/message'), 'the real turn produced an assistant message')
    }
  })
  assert.ok(observed.requests.length >= 1, 'the task must produce at least one real model request')

  let negativePrior
  const neutral = await runTask({
    prompt: 'I am just checking in today. No pain score to report and no new symptoms.',
    responses: ['Understood. Keep up your routine.'],
    before: async (agent) => {
      negativePrior = service.update(agent.session, 'NRS 4, ankle fracture, 20 days since injury', 'Prior turn noted.')
      assert.match(stateText(await assembleFor(ctx, agent)), /NRS pain history:[^\n]*4/)
    },
    after: async (agent, {requests}) => {
      const visible = visibleRequestText(requests)
      assert.match(visible, /NRS pain history:[^\n]*4/, 'the negative task must start from its own prior state')
      assert.doesNotMatch(visible, /NRS pain history:[^\n]*3/, 'no cross-session state may leak into the negative task')

      const state = service.getState(agent.session)
      assert.deepEqual(state.nrsHistory, [4], 'ambiguous text must not invent an NRS observation')
      assert.equal(state.fractureType, 'ankle', 'unmentioned fracture type is preserved')
      assert.equal(state.phase, null, 'ambiguous text must not invent a rehabilitation phase')
      assert.equal(state.completedExerciseSessions, 0, 'ambiguous text must not invent completed sessions')
      assert.deepEqual(state.complicationFlags, [], 'ambiguous text must not invent complication flags')
      assert.ok(state.turnCount > negativePrior.turnCount, 'the neutral real turn still advances the turn counter')
    }
  })
  assert.ok(neutral.requests.length >= 1, 'the negative task must produce at least one real model request')
}