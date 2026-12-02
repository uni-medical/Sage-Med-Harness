// Independent behavior/integration acceptance for the RareAgents Algorithm 1
// orchestration replacement (role "orchestration"). No plugin source import, no
// synthetic DSH context: every assertion below runs against the installed profile.
const SERVICE_KEY = 'rareagentsMdtOrchestrator'
const PROTOCOL_SECTION = 'rareagents-mdt:protocol'

// ---------------------------------------------------------------------------
// Helpers over real request/session payloads. The DSH request messages are the
// raw model messages; only role/content text is read (never headers or metadata
// that the host does not promise).
// ---------------------------------------------------------------------------

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block && block.type === 'tool-result' && typeof block.content === 'string') parts.push(block.content)
  }
  return parts.join('\n')
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((message) => contentText(message && message.content)).filter(Boolean).join('\n')
}

function eventMessageText(event) {
  const data = event && event.data
  if (!data) return ''
  if (data.message && typeof data.message === 'object') {
    const text = contentText(data.message.content)
    if (text) return text
  }
  return contentText(data.content)
}

function eventsOfType(snapshot, type) {
  return (snapshot.events || [])
    .map((event, index) => ({ event, index }))
    .filter((entry) => entry.event && entry.event.type === type)
}

function onlyOne(assert, snapshot, type, label) {
  const found = eventsOfType(snapshot, type)
  assert.equal(found.length, 1, `${label}: expected exactly one ${type} event, got ${found.length}`)
  return found[0]
}

function assertNativeLifecycle(assert, snapshot, label, expectedAnswer) {
  assert.ok(snapshot && Array.isArray(snapshot.events), `${label}: readSession must return a replay-validated event list`)
  assert.ok(snapshot.events.length > 0, `${label}: session must contain the turn's events`)
  assert.ok(Number.isInteger(snapshot.inheritedEventCount) && snapshot.inheritedEventCount >= 0,
    `${label}: readSession must report the inherited event count`)

  const turnStart = onlyOne(assert, snapshot, 'turn/start', label)
  const turnEnd = onlyOne(assert, snapshot, 'turn/end', label)
  const stepStart = onlyOne(assert, snapshot, 'step/start', label)
  const stepEnd = onlyOne(assert, snapshot, 'step/end', label)
  const assistant = onlyOne(assert, snapshot, 'assistant/message', label)

  const turnNumber = turnStart.event.data && turnStart.event.data.turn
  assert.ok(Number.isInteger(turnNumber) && turnNumber >= 1, `${label}: turn/start must open a positive native turn`)
  assert.equal(turnEnd.event.data && turnEnd.event.data.turn, turnNumber, `${label}: turn/end must close the opened turn`)
  assert.equal(turnEnd.event.data && turnEnd.event.data.reason && turnEnd.event.data.reason.kind, 'completed',
    `${label}: the turn must complete without a lifecycle error`)
  assert.equal(stepStart.event.data && stepStart.event.data.turn, turnNumber, `${label}: step/start belongs to the turn`)
  assert.ok(Number.isInteger(stepStart.event.data && stepStart.event.data.step), `${label}: step/start records a step`)
  assert.equal(stepEnd.event.data && stepEnd.event.data.turn, turnNumber, `${label}: step/end belongs to the turn`)
  assert.equal(stepEnd.event.data && stepEnd.event.data.step, stepStart.event.data.step,
    `${label}: step/end closes the opened step`)

  assert.ok(turnStart.index < stepStart.index, `${label}: turn/start precedes step/start`)
  assert.ok(stepStart.index < assistant.index, `${label}: step/start precedes assistant/message`)
  assert.ok(assistant.index < stepEnd.index, `${label}: assistant/message precedes step/end`)
  assert.ok(stepEnd.index < turnEnd.index, `${label}: step/end precedes turn/end`)

  const assistantBody = assistant.event.data && assistant.event.data.message
  assert.ok(assistantBody && assistantBody.role === 'assistant', `${label}: assistant/message must carry an assistant body`)
  assert.equal(assistantBody.source && assistantBody.source.kind, 'model', `${label}: assistant body is model-authored`)
  assert.ok(contentText(assistantBody.content).includes(expectedAnswer),
    `${label}: persisted assistant body must contain the model's final answer`)

  const turnEnds = eventsOfType(snapshot, 'turn/end')
  assert.equal(turnEnds.length, 1, `${label}: exactly one turn boundary`)
  const stepEnds = eventsOfType(snapshot, 'step/end')
  assert.equal(stepEnds.length, 1, `${label}: exactly one step boundary`)
}

function assertUserInput(assert, snapshot, label, prompt) {
  const users = eventsOfType(snapshot, 'user/message')
  assert.ok(users.length >= 1, `${label}: the native user message must be persisted`)
  const real = users.filter((entry) => contentText(entry.event.data && entry.event.data.content).includes(prompt))
  assert.equal(real.length, 1, `${label}: exactly one user message must carry the real task input`)
  const body = real[0].event.data
  assert.equal(body.role, 'user', `${label}: user/message body role`)
  assert.ok(typeof body.id === 'string' && body.id.length > 0, `${label}: user message needs a native id`)
  assert.ok(body.source && body.source.kind !== 'runtime-context',
    `${label}: the task input is real user input, not a runtime-context injection`)
}

// ---------------------------------------------------------------------------
// Runtime contract: installed service, coordinator math, MEETING, round
// scheduling, memory bound, protocol prompt. These are real host service calls.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'orchestration', 'this replacement must occupy the orchestration role')

  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service && typeof service === 'object', `real host must expose the ${SERVICE_KEY} service`)
  for (const method of ['selectSpecialists', 'scoreRoleRelevance', 'mergeMeetingRound', 'parseSpecialistDelta', 'runOrchestration', 'runOrchestrationAsync', 'updateMemories']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`)
  }
  assert.equal(service.name, 'rareagents-mdt')
  assert.ok(Array.isArray(service.rolePool) && service.rolePool.length >= 3, 'the specialist pool must be installed')
  const poolIds = new Set()
  for (const member of service.rolePool) {
    assert.ok(member && typeof member.id === 'string' && member.id.length > 0, 'each pooled role needs an id')
    assert.ok(typeof member.description === 'string' && member.description.trim().length > 0, `role ${member.id} needs a description`)
    assert.ok(typeof member.systemMessage === 'string' && member.systemMessage.trim().length > 0, `role ${member.id} needs a system message`)
    assert.ok(!poolIds.has(member.id), `duplicate pooled role id: ${member.id}`)
    poolIds.add(member.id)
  }
  assert.ok(poolIds.has('cardiology'), 'the default pool must contain cardiology (the task domain used below)')

  const config = service.defaults
  assert.ok(config && Number.isInteger(config.maxRounds) && config.maxRounds >= 1, 'maxRounds default must be a positive integer')
  assert.ok(Number.isInteger(config.maxSpecialists) && config.maxSpecialists >= 1, 'maxSpecialists default must be a positive integer')
  assert.ok(Number.isInteger(config.maxMemoryEntries) && config.maxMemoryEntries >= 1, 'maxMemoryEntries default must be a positive integer')

  // The apply-time system-prompt registration is a real host service state.
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(assembled && Array.isArray(assembled.sections), 'systemPrompt.assemble must return sections')
  const protocol = assembled.sections.find((section) => section && section.name === PROTOCOL_SECTION)
  assert.ok(protocol, `the ${PROTOCOL_SECTION} section must be registered in the live prompt`)
  assert.ok(typeof protocol.text === 'string' && protocol.text.includes('RareAgents Algorithm 1'),
    'the protocol section must state the Algorithm 1 contract')
  assert.ok(protocol.text.includes(`maxRounds=${config.maxRounds}`), 'the protocol section must expose the live maxRounds default')
  assert.ok(protocol.text.includes('multidisciplinary'), 'the protocol section must require multidisciplinary team formation')

  // Controlled coordinator pool: pure selection behavior with known descriptions.
  const POOL = [
    { id: 'cardio', description: '心内科：心悸、晕厥、胸痛、心电图ST段改变、心律失常、心力衰竭、高血压', systemMessage: 'cardio system' },
    { id: 'renal', description: '肾内科：水肿、肾功能异常、尿检异常、透析、电解质紊乱、肾小球疾病', systemMessage: 'renal system' },
    { id: 'dental', description: '口腔科：龋齿、牙龈出血、牙周炎、口腔溃疡、牙齿疼痛', systemMessage: 'dental system' },
  ]
  const cardiacTask = '反复心悸伴晕厥，心电图ST段抬高'
  const selected = service.selectSpecialists(cardiacTask, POOL)
  assert.deepEqual(selected.map((member) => member.id), ['cardio'],
    'a cardiac-only task must convene exactly the matching specialty')
  assert.ok(service.scoreRoleRelevance(cardiacTask, POOL[0].description) > 0, 'cardiology must score positively')
  assert.equal(service.scoreRoleRelevance(cardiacTask, POOL[1].description), 0, 'unrelated nephrology must score zero')
  assert.equal(service.scoreRoleRelevance(cardiacTask, POOL[2].description), 0, 'unrelated dentistry must score zero')
  assert.deepEqual(service.selectSpecialists('天文、量子计算与黑洞', POOL), [],
    'a task outside the pool must not invent specialists')

  const mixedTask = '心悸 晕厥 水肿 透析 牙龈 龋齿'
  const fullRanking = service.selectSpecialists(mixedTask, POOL)
  const capped = service.selectSpecialists(mixedTask, POOL, { maxSpecialists: 2 })
  assert.equal(capped.length, 2, 'maxSpecialists must cap the convened team')
  assert.deepEqual(capped.map((member) => member.id), fullRanking.slice(0, 2).map((member) => member.id),
    'the cap must keep the highest-ranked specialists')
  assert.ok(capped.every((member) => service.scoreRoleRelevance(mixedTask, POOL.find((role) => role.id === member.id).description) > 0),
    'every convened specialist must have positive relevance')
  const cappedScores = capped.map((member) => service.scoreRoleRelevance(mixedTask, POOL.find((role) => role.id === member.id).description))
  assert.ok(cappedScores[0] >= cappedScores[1], 'capped specialists must be ordered by descending relevance')
  const cappedAgain = service.selectSpecialists(mixedTask, POOL, { maxSpecialists: 2 })
  assert.deepEqual(cappedAgain.map((member) => member.id), capped.map((member) => member.id),
    'selection order must be deterministic (score, then pool order)')

  const TIE_POOL = [
    { id: 'second', description: '心悸 晕厥 心电图', systemMessage: 's' },
    { id: 'first', description: '心悸 晕厥 心电图', systemMessage: 'f' },
  ]
  assert.deepEqual(service.selectSpecialists('心悸 晕厥 心电图', TIE_POOL).map((member) => member.id), ['second', 'first'],
    'equal scores must preserve pool order')

  assert.throws(() => service.selectSpecialists('x', []), /non-empty array/, 'an empty pool must be rejected')
  assert.throws(() => service.selectSpecialists('x', [POOL[0], POOL[0]]), /duplicate role id/, 'duplicate roles must be rejected')
  assert.throws(() => service.selectSpecialists('x', [{ id: 'x', description: ' ' }]), /description/, 'a role without a description must be rejected')
  assert.throws(() => service.selectSpecialists('x', POOL, { maxSpecialists: 0 }), /positive integer/, 'a zero cap must be rejected')

  // MEETING: empty DeltaO resolves and joins the opinion set; non-empty continues.
  const meeting = service.mergeMeetingRound([
    { roleId: 'cardio', opinion: 'O-cardio', delta: ['q1', 'q2'] },
    { roleId: 'renal', opinion: 'O-renal', delta: [] },
  ])
  assert.equal(meeting.converged, false, 'a round with pending questions must not converge')
  assert.deepEqual(meeting.nextDelta, [{ roleId: 'cardio', delta: ['q1', 'q2'] }])
  assert.deepEqual(meeting.resolved, [{ roleId: 'renal', opinion: 'O-renal' }])
  const allResolved = service.mergeMeetingRound([{ roleId: 'dental', opinion: 'O-dental', delta: [] }])
  assert.equal(allResolved.converged, true, 'all-empty DeltaO must converge')
  assert.deepEqual(allResolved.resolved, [{ roleId: 'dental', opinion: 'O-dental' }])
  assert.throws(() => service.mergeMeetingRound({}), /array/, 'MEETING input must be an array')
  assert.throws(() => service.mergeMeetingRound([
    { roleId: 'a', delta: [] }, { roleId: 'a', delta: [] },
  ]), /duplicate opinion/, 'one opinion per specialist per round')

  // Specialist protocol parsing: explicit markers drive the next DeltaO.
  assert.deepEqual(service.parseSpecialistDelta('无待处理意见。建议心内科随访。'), [],
    'the resolved marker must produce an empty DeltaO')
  assert.deepEqual(service.parseSpecialistDelta('无新增意见。结论：随访。'), [],
    'the alternative resolved marker must also resolve')
  assert.deepEqual(service.parseSpecialistDelta('待处理意见：补充动态心电图；评估电生理。'),
    ['补充动态心电图', '评估电生理。'], 'explicit pending items must become the next DeltaO')
  assert.deepEqual(service.parseSpecialistDelta('首先考虑心律失常。后续补充。'), ['首先考虑心律失常'],
    'a marker-free opinion keeps its first conclusion open')
  const many = '待处理意见：' + Array.from({ length: 12 }, (_, index) => `问题${index}`).join('；')
  assert.equal(service.parseSpecialistDelta(many).length, 8, 'DeltaO items must be capped at 8')

  // Algorithm 1 round scheduling: one opinion per unfinished specialist per round,
  // DeltaO starts as R, the MEETING feeds the next round, consensus stops the loop.
  const calls = []
  const run = service.runOrchestration({
    taskText: cardiacTask,
    rolePool: POOL,
    generator: (step) => {
      calls.push({ roleId: step.role.id, round: step.round, delta: step.delta.slice() })
      if (step.round === 0) return { opinion: `O0-${step.role.id}`, delta: ['需补充动态心电图', '需评估电生理'] }
      return { opinion: `O1-${step.role.id}`, delta: [] }
    },
  })
  assert.deepEqual(run.team.map((member) => member.id), ['cardio'])
  assert.equal(run.rounds, 2, 'a consensus after round 2 must stop at two rounds')
  assert.equal(run.converged, true)
  assert.deepEqual(run.opinions, [{ roleId: 'cardio', opinion: 'O1-cardio' }])
  assert.equal(run.trace.length, 2)
  assert.equal(run.trace[0].converged, false)
  assert.equal(run.trace[1].converged, true)
  assert.deepEqual(calls.map((call) => [call.roleId, call.round]), [['cardio', 0], ['cardio', 1]])
  assert.deepEqual(calls[0].delta, [cardiacTask], 'DeltaO must start as the task R')
  assert.deepEqual(calls[1].delta, ['需补充动态心电图', '需评估电生理'], 'the MEETING must feed unresolved items into the next round')

  const cappedRun = service.runOrchestration({
    taskText: cardiacTask,
    rolePool: POOL,
    maxRounds: 2,
    generator: (step) => ({ opinion: `pending-${step.round}`, delta: ['仍需澄清'] }),
  })
  assert.equal(cappedRun.rounds, 2, 'maxRounds must terminate an unresolved consultation')
  assert.equal(cappedRun.converged, false)
  assert.deepEqual(cappedRun.opinions, [], 'no opinion may be collected while DeltaO is non-empty')
  assert.equal(cappedRun.trace.length, 2)
  assert.ok(cappedRun.trace.every((round) => round.converged === false))

  const fallbackRun = service.runOrchestration({
    taskText: '天文、量子计算与黑洞',
    rolePool: POOL,
    maxSpecialists: 2,
    maxRounds: 1,
    generator: (step) => ({ opinion: 'fallback', delta: step.round === 0 ? ['p'] : [] }),
  })
  assert.deepEqual(fallbackRun.team.map((member) => member.id), ['cardio', 'renal'],
    'the pure orchestration API keeps its documented pool-order fallback when no role matches')

  const asyncRounds = []
  const asyncRun = await service.runOrchestrationAsync({
    taskText: cardiacTask,
    rolePool: POOL,
    generator: async (step) => {
      await Promise.resolve()
      asyncRounds.push(step.round)
      return { opinion: `A-${step.round}`, delta: step.round === 0 ? ['q'] : [] }
    },
  })
  assert.deepEqual(asyncRounds, [0, 1], 'the async driver must await one opinion per pending slot')
  assert.equal(asyncRun.converged, true)
  assert.throws(
    () => service.runOrchestration({ taskText: cardiacTask, rolePool: POOL, generator: () => ({ then() {} }) }),
    /synchronous/,
    'the synchronous driver must reject a thenable opinion',
  )

  // Memory update is bounded and keeps the latest (R, A) pairs.
  let memories = { cardio: [] }
  const totalMemoryWrites = config.maxMemoryEntries + 5
  for (let index = 0; index < totalMemoryWrites; index += 1) {
    memories = service.updateMemories(memories, `task-${index}`, `decision-${index}`)
  }
  assert.equal(memories.cardio.length, config.maxMemoryEntries, 'memory must be bounded by maxMemoryEntries')
  assert.equal(memories.cardio[memories.cardio.length - 1].taskText, `task-${totalMemoryWrites - 1}`,
    'memory must retain the newest task')
  assert.equal(memories.cardio[memories.cardio.length - 1].decision, `decision-${totalMemoryWrites - 1}`,
    'memory must retain the final decision')
  assert.throws(() => service.updateMemories({}, '', 'd'), /taskText/, 'memory needs a non-empty task')
  assert.throws(() => service.updateMemories([], 't', 'd'), /object/, 'memory must be keyed by role id')
}

// ---------------------------------------------------------------------------
// Integration: real Agent turns through the installed factory. Deterministic
// model responses are inputs only; every expectation is read back from the real
// request stream and from the replay-validated session.
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(typeof entryId, 'string')
  assert.equal(role, 'orchestration', 'integration must run in the orchestration role')
  assert.equal(typeof runTask, 'function')

  const service = ctx.reflect.get(SERVICE_KEY)
  assert.ok(service, `the ${SERVICE_KEY} service must be live during integration`)
  const config = service.defaults
  const pool = service.rolePool

  const TASK = '患者主诉心悸、晕厥，心电图ST段抬高，请组织多学科会诊给出诊断与后续处置。'
  const selected = service.selectSpecialists(TASK, pool)
  assert.equal(selected.length, 1, 'fixture requires exactly one cardiology specialist for this task')
  assert.equal(selected[0].id, 'cardiology', 'the cardiac task must convene cardiology')
  const teamIds = selected.map((member) => member.id)
  const teamSize = selected.length

  async function assertAgentSurface(agent, label) {
    assert.ok(agent && agent.session, `${label}: the factory must return a real SDK Agent with a session`)
    assert.equal(typeof agent.session.id, 'string')
    assert.equal(agent.id, agent.session.id, `${label}: agent id must be the session id`)
    for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
      assert.equal(typeof agent[method], 'function', `${label}: Agent.${method} must exist`)
    }
    assert.ok(agent.session.header && agent.session.header.id === agent.id,
      `${label}: the session header must carry the agent identity`)
    assert.equal(ctx.agents.get(agent.id), agent, `${label}: the factory must publish the agent in the real registry`)
    const route = agent.model.current()
    assert.ok(route && typeof route.provider === 'string' && typeof route.model === 'string',
      `${label}: the agent must expose a real model route`)

    const snapshot = await ctx.sessionQuery.readSession(agent.session.id)
    return snapshot
  }

  // ---- Turn 1: one specialist, one pending question, consensus in round 2 ----
  const round0Opinion = '待处理意见：cardiology需补充动态心电图；cardiology需心内科电生理评估。'
  const resolvedOpinion = '无新增意见。cardiology共识意见：建议动态心电图与心内科随访。'
  const DR = 'DR-TOKEN：MDT 汇总已达成共识，建议动态心电图与心内科随访。'
  const FINAL = 'A-TOKEN：最终决策为动态心电图与心内科随访，须人工复核。'
  const expectedConsensusRequests = teamSize * 2 + 2
  let consensusAgent = null
  let consensusSnapshot = null

  const consensus = await runTask({
    prompt: TASK,
    responses: [round0Opinion, resolvedOpinion, DR, FINAL],
    before(agent) {
      consensusAgent = agent
    },
    async after(agent, { requests, events }) {
      assert.ok(Array.isArray(events) && events.length > 0, 'a real turn must emit native session events')
      consensusSnapshot = await assertAgentSurface(agent, 'consensus turn')
      assertNativeLifecycle(assert, consensusSnapshot, 'consensus turn', FINAL)
      assertUserInput(assert, consensusSnapshot, 'consensus turn', TASK)
      assert.ok(Array.isArray(requests), 'after must receive the real request stream')
    },
  })

  assert.ok(consensusAgent !== null, 'runTask must pass the real agent to before()')
  assert.equal(consensusSnapshot !== null, true, 'runTask must await the after() lifecycle assertions')
  assert.equal(consensus.requests.length, expectedConsensusRequests,
    `Algorithm 1 must issue ${expectedConsensusRequests} real model requests for ${teamSize} specialist(s), 2 rounds, report and decision`)

  const r0 = requestText(consensus.requests[0])
  assert.ok(r0.includes('【MDT 多学科会诊 · 第 1 轮 · cardiology】'), 'first request must open round 1 for the selected specialist')
  assert.ok(r0.includes('会诊任务 R：' + TASK), 'specialist must receive the real task R')
  assert.ok(r0.includes('DeltaO：') && r0.includes('- ' + TASK), 'first DeltaO must be the task R')
  assert.ok(!r0.includes('第 2 轮'), 'round 1 must not leak into the first request')

  const r1 = requestText(consensus.requests[1])
  assert.ok(r1.includes('第 2 轮 · cardiology'), 'second request must be round 2 for the same specialist')
  assert.ok(r1.includes('需补充动态心电图'), 'the MEETING must pass the unresolved item into round 2')
  assert.ok(!r1.includes('DeltaO：（无）'), 'the second round must carry a non-empty DeltaO')

  const report = requestText(consensus.requests[2])
  assert.ok(report.includes('【MDT 报告汇总】'), 'a dedicated report request must follow the rounds')
  assert.ok(report.includes('共识状态：已达成共识'), 'report must state the consensus reached by the MEETING')
  assert.ok(report.includes('执行轮数：2'), 'report must state the real round count')
  assert.ok(report.includes('共识意见'), 'report must include the resolved specialist opinion')

  const decision = requestText(consensus.requests[3])
  assert.ok(decision.includes('【最终决策】'), 'the decision request must be distinct from the report')
  assert.ok(decision.includes('报告 DR：' + DR), 'the decision must receive the model-authored report DR')
  assert.ok(decision.includes('MDT 专家意见数：1'), 'the decision must receive the opinion count')
  assert.ok(decision.includes('执行轮数：2') && decision.includes('共识：是'), 'the decision must receive the termination state')

  const consensusAssistant = contentText(
    (eventsOfType(consensusSnapshot, 'assistant/message')[0].event.data.message || {}).content,
  )
  assert.ok(consensusAssistant.includes(FINAL), 'the final decision A must become the persisted assistant answer')

  // ---- Turn 2: unresolved at every round, terminated by maxRounds ----
  const pending = (round) => `待处理意见：R${round}-A；R${round}-B。`
  const DR2 = 'DR2-TOKEN：未达成共识，汇总分歧。'
  const FINAL2 = 'A2-TOKEN：暂不形成处置决策，需人工复核。'
  let capSnapshot = null
  let capAgent = null
  const capOpinions = Array.from({ length: config.maxRounds }, (_, index) => pending(index))
  const cappedTurn = await runTask({
    prompt: TASK,
    responses: [...capOpinions, DR2, FINAL2],
    before(agent) {
      capAgent = agent
    },
    async after(agent) {
      capSnapshot = await assertAgentSurface(agent, 'maxRounds turn')
      assertNativeLifecycle(assert, capSnapshot, 'maxRounds turn', FINAL2)
    },
  })
  assert.ok(capAgent !== null)
  assert.equal(capSnapshot !== null, true, 'runTask must await the maxRounds after() assertions')
  assert.equal(cappedTurn.requests.length, teamSize * config.maxRounds + 2,
    `an unresolved consultation must still stop at maxRounds=${config.maxRounds}`)

  for (let index = 0; index < config.maxRounds; index += 1) {
    const text = requestText(cappedTurn.requests[index])
    assert.ok(text.includes(`第 ${index + 1} 轮 · cardiology`), `request ${index} must be round ${index + 1}`)
    if (index > 0) {
      assert.ok(text.includes(`R${index - 1}-A`), `round ${index + 1} must receive the previous round's DeltaO`)
      assert.ok(!text.includes(`R${index}-A`), `round ${index + 1} must not contain its own not-yet-produced answer`)
    }
  }
  const capReport = requestText(cappedTurn.requests[teamSize * config.maxRounds])
  assert.ok(capReport.includes('【MDT 报告汇总】'), 'maxRounds still produces a report')
  assert.ok(capReport.includes(`未达成共识（已达最大轮数 ${config.maxRounds}）`), 'report must name the maxRounds termination')
  assert.ok(capReport.includes('（无专家在本轮达成收敛）'), 'no opinion may be reported as converged')
  const capDecision = requestText(cappedTurn.requests[teamSize * config.maxRounds + 1])
  assert.ok(capDecision.includes('【最终决策】') && capDecision.includes('共识：否'), 'decision must carry the non-consensus state')
  assert.ok(capDecision.includes('报告 DR：' + DR2), 'decision must use the report produced after maxRounds')

  // ---- Turn 3: out-of-domain task answers directly, no invented MDT ----
  const PLAIN = '请直接回答：十七加二十五等于多少？'
  assert.deepEqual(service.selectSpecialists(PLAIN, pool), [],
    'the plain-turn fixture must be outside the specialist pool')
  let plainSnapshot = null
  const plain = await runTask({
    prompt: PLAIN,
    responses: ['PLAIN-OK'],
    async after(agent) {
      plainSnapshot = await assertAgentSurface(agent, 'plain turn')
      assertNativeLifecycle(assert, plainSnapshot, 'plain turn', 'PLAIN-OK')
      assertUserInput(assert, plainSnapshot, 'plain turn', PLAIN)
    },
  })
  assert.equal(plainSnapshot !== null, true, 'runTask must await the plain-turn after() assertions')
  assert.equal(plain.requests.length, 1, 'an out-of-domain task must be answered in one direct model request')
  const plainText = requestText(plain.requests[0])
  assert.ok(!plainText.includes('【MDT 多学科会诊'), 'an out-of-domain task must not convene specialists')
  assert.ok(!plainText.includes('DeltaO：'), 'an out-of-domain task must not enter the MDT protocol')
  assert.ok(plainText.includes(PLAIN), 'the direct request must carry the real user task')
}