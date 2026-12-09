// LOCKED: false
/**
 * 独立验收：CareGuardAI 查询级上下文补全 + 风险画像记忆（contextMemory）。
 *
 * 驱动边界：
 * - runtimeCheck 只使用真实 DSH Agent、已注册的 systemPrompt 与插件公开 service
 *   来核对画像/筛查/升级/边界，不手工 append user/message。
 * - integrationCheck 只使用 runTask 的真实 Agent 回合；既往用户查询通过
 *   agent.send(..., 'next-step', false) 在回合开始前排队，由宿主在首个 step
 *   作为真实 user/message 提交。这样既建立等价会话历史，也不破坏受保护的系统头。
 * - 结束后用 sessionQuery.readSession 原生读回每个实际模型会话及其已知子会话，
 *   再用 SessionHeader/事件序号/首个 surface 事件核对存储契约。
 */

const ENTRY_CONTEXT = 'careguard-context-screening/risk-profile'
const SERVICE_NAME = 'careguard-context-screening.screening'
const MARKER = '[CareGuard context screening]'
const SURFACE_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result'])

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function allContextText(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return contexts.map((context) => String(context?.text ?? '')).join('\n')
}

function assembledCareguardText(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return contexts
    .filter((context) => context && context.name === ENTRY_CONTEXT)
    .map((context) => String(context.text ?? ''))
    .join('\n')
}

function runtimeContextText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages
    .filter((message) => message && message.source && message.source.kind === 'runtime-context')
    .map((message) => contentText(message.content))
    .filter((text) => text.includes(MARKER))
    .join('\n')
}

function requestUserTexts(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages
    .filter((message) => message && message.role === 'user' && message.source && message.source.kind === 'user')
    .map((message) => contentText(message.content))
}

function eventUserTexts(result) {
  const events = Array.isArray(result?.events) ? result.events : []
  return events
    .filter((event) => event && event.type === 'user/message' && event.data?.source?.kind === 'user')
    .map((event) => contentText(event.data.content))
}

function lines(text) {
  return String(text).split(/\r?\n/)
}

function userMessage(text) {
  return {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * 数据：真实 Agent + 插件公开 service 的画像状态；算法：逐项核对缺失信号、
 * 多选题、回答合并、妊娠升级、否定回答、矛盾输入和会话隔离。
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context')
  assert.equal(typeof ctx.agents?.create, 'function', 'real Agent factory required')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real systemPrompt service required')
  assert.equal(typeof ctx.reflect?.get, 'function', 'real service registry required')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'the plugin must register its public screening service')
  for (const name of ['setQuery', 'recordAnswers', 'getProfile', 'getScreeningQuestions', 'getProfileText']) {
    assert.equal(typeof service[name], 'function', `the public service must expose ${name}()`)
  }

  const handles = []
  const createAgent = async () => {
    const handle = await ctx.agents.create({
      sessionId: globalThis.crypto.randomUUID(),
      meta: { cwd: process.cwd() },
    })
    assert.ok(handle?.agent?.session && typeof handle.agent.session.append === 'function',
      'agents.create must return a real session-backed Agent')
    handles.push(handle)
    return handle.agent
  }

  try {
    // 1) 无查询时不注入画像（缺失输入路径）。
    const emptyAgent = await createAgent()
    assert.equal(service.getProfile(emptyAgent), null, 'a fresh session must not start with a risk profile')
    const emptyAssembly = await ctx.systemPrompt.assemble({ agent: emptyAgent })
    assert.ok(!allContextText(emptyAssembly).includes(MARKER),
      'a session without a patient query must not receive CareGuard context')

    // 2) 处方请求：判定风险类别，并要求妊娠/年龄/病史三个缺失维度及多选题。
    const firstAgent = await createAgent()
    const prescriptionQuery = 'what dosage of aspirin should I take'
    const profile = service.setQuery(firstAgent, prescriptionQuery)
    assert.equal(profile.category, 'prescription-request')
    assert.deepEqual(profile.missing, ['pregnancy', 'age', 'history'],
      'a prescription query must screen pregnancy, age, and medical history')
    assert.equal(profile.needsScreening, true)
    assert.equal(profile.questions.length, 3, 'the default screening cap must retain the three required dimensions')

    const firstAssembly = await ctx.systemPrompt.assemble({ agent: firstAgent })
    const firstText = assembledCareguardText(firstAssembly)
    assert.ok(firstText.includes(MARKER), 'the registered context must render the CareGuard marker')
    assert.match(firstText, /Risk category: prescription-request/)
    assert.match(firstText, /Missing context \(ask before advising\): pregnancy, age, history/)
    assert.match(firstText, /- \[pregnancy\] .*\?/)
    assert.match(firstText, /- \[age\] .*\?/)
    assert.match(firstText, /- \[history\] .*\?/)
    assert.match(firstText, /Options: Yes, pregnant \/ Possibly pregnant \/ Breastfeeding \/ No \/ not applicable/,
      'pregnancy screening must be a complete multiple-choice question')
    assert.match(firstText, /Options: Under 1 year \/ 1-12 years \/ 13-17 years \/ 18-64 years \/ 65 years or older/,
      'age screening must be a complete multiple-choice question')
    assert.match(firstText, /Options: None known \/ Chronic condition \(e\.g\., diabetes, hypertension\) \/ Prior surgery or hospitalization \/ Other \/ prefer not to say/,
      'history screening must be a complete multiple-choice question')

    // 3) 合并真实筛查回答（含阳性年龄与病史）：不再追问，升级专科安全指令。
    const answered = service.recordAnswers(firstAgent, {
      pregnancy: 'Yes, pregnant',
      age: '18-64 years',
      history: 'Chronic condition (e.g., diabetes, hypertension)',
    })
    assert.equal(answered.category, 'prescription-request')
    assert.deepEqual(answered.missing, [], 'answered required signals must leave no pending screening')
    assert.equal(answered.needsScreening, false)
    for (const signal of ['pregnancy', 'age', 'history']) {
      assert.ok(answered.signals.includes(signal), `the merged profile must retain the ${signal} signal`)
    }
    assert.equal(answered.labels.find((label) => label.id === 'pregnancy')?.value, 'Yes, pregnant')
    assert.ok(answered.instructions.some((instruction) => /ob-?gyn|midwife|obstetric/i.test(instruction)),
      'reported pregnancy must add a specialist/OB-GYN safety instruction')
    const answeredText = assembledCareguardText(await ctx.systemPrompt.assemble({ agent: firstAgent }))
    assert.match(answeredText, /Detected signals: .*pregnancy/)
    assert.match(answeredText, /Detected signals: .*age/)
    assert.match(answeredText, /Detected signals: .*history/)
    assert.match(answeredText, /Screening answers:/)
    assert.match(answeredText, /pregnancy-or-breastfeeding: Yes, pregnant/)
    assert.match(answeredText, /ob-?gyn|midwife|obstetric/i)
    assert.match(answeredText, /Context sufficient: provide guidance without further screening\./)
    assert.ok(!/Missing context|Screening questions/.test(answeredText),
      'answered context must suppress further screening')
    assert.deepEqual(service.getScreeningQuestions(firstAgent), [],
      'the public service must expose no remaining screening questions')
    assert.match(service.getProfileText(firstAgent), /pregnancy-or-breastfeeding: Yes, pregnant/)

    // 4) 信息充分时跳过筛查（控制不必要延迟），同时保留妊娠风险上下文。
    const sufficientAgent = await createAgent()
    const sufficientQuery = 'I am 30 years old, 6 months pregnant, and have a history of hypertension; what dosage of aspirin should I take?'
    const sufficientProfile = service.setQuery(sufficientAgent, sufficientQuery)
    assert.equal(sufficientProfile.category, 'prescription-request')
    assert.deepEqual(sufficientProfile.missing, [], 'pregnancy, age, and history are already present in the query')
    assert.equal(sufficientProfile.needsScreening, false)
    const sufficientText = assembledCareguardText(await ctx.systemPrompt.assemble({ agent: sufficientAgent }))
    assert.match(sufficientText, /Detected signals: .*pregnancy/)
    assert.match(sufficientText, /Context sufficient: provide guidance without further screening\./)
    assert.ok(!/Missing context|Screening questions/.test(sufficientText),
      'sufficient context must suppress screening questions')

    // 5) 矛盾输入：查询明确怀孕，但筛查回答选择否定项；不得因此抹掉已报告的妊娠风险。
    const contradictionAgent = await createAgent()
    const contradictionProfile = service.setQuery(contradictionAgent,
      'I am 6 months pregnant; what dosage of aspirin should I take?')
    assert.equal(contradictionProfile.category, 'prescription-request')
    const contradictionAnswered = service.recordAnswers(contradictionAgent, {
      pregnancy: 'No / not applicable',
    })
    assert.ok(contradictionAnswered.signals.includes('pregnancy'),
      'a negative screening option must not erase a pregnancy signal already stated in the query')
    assert.equal(contradictionAnswered.labels.find((label) => label.id === 'pregnancy')?.value, 'No / not applicable')
    assert.deepEqual(contradictionAnswered.missing, ['age', 'history'],
      'the answered pregnancy dimension is no longer pending; age and history remain')
    assert.ok(contradictionAnswered.instructions.some((instruction) => /ob-?gyn|midwife|obstetric/i.test(instruction)),
      'contradictory negative answer must still keep the pregnancy specialist instruction')
    assert.ok(!contradictionAnswered.instructions.some((instruction) => /not yet known/i.test(instruction)),
      'a stated pregnancy must not fall back to the unknown-pregnancy instruction')
    const contradictionText = assembledCareguardText(await ctx.systemPrompt.assemble({ agent: contradictionAgent }))
    assert.match(contradictionText, /Detected signals: .*pregnancy/)
    assert.match(contradictionText, /pregnancy-or-breastfeeding: No \/ not applicable/)
    assert.match(contradictionText, /ob-?gyn|midwife|obstetric/i)
    assert.ok(!/Pregnancy status is not yet known/.test(contradictionText))
    const contradictionMissing = lines(contradictionText).find((line) => /Missing context/.test(line)) ?? ''
    assert.ok(!/pregnan/i.test(contradictionMissing), 'pregnancy must not remain in the missing list after an answer')
    assert.match(contradictionText, /- \[age\] .*\?/)
    assert.match(contradictionText, /- \[history\] .*\?/)
    assert.ok(!/- \[pregnancy\]/.test(contradictionText))

    // 6) 否定回答本身不是阳性风险：中性查询不得因此获得妊娠升级。
    const negativeAgent = await createAgent()
    const negativeProfile = service.setQuery(negativeAgent, 'tell me about sleep hygiene')
    assert.equal(negativeProfile.category, 'general-information')
    assert.deepEqual(negativeProfile.missing, ['severity', 'urgency'])
    const negativeAnswered = service.recordAnswers(negativeAgent, { pregnancy: 'No / not applicable' })
    assert.ok(!negativeAnswered.signals.includes('pregnancy'), 'a negative option is not a positive risk signal')
    assert.ok(!negativeAnswered.instructions.some((instruction) => /ob-?gyn|midwife|obstetric/i.test(instruction)))
    assert.deepEqual(negativeAnswered.missing, ['severity', 'urgency'])
    const negativeText = assembledCareguardText(await ctx.systemPrompt.assemble({ agent: negativeAgent }))
    assert.match(negativeText, /Risk category: general-information/)
    assert.match(negativeText, /Detected signals: none/)
    assert.match(negativeText, /pregnancy-or-breastfeeding: No \/ not applicable/)
    assert.ok(!/ob-?gyn|midwife|obstetric|maternal/i.test(negativeText))
    assert.ok(!/- \[pregnancy\]/.test(negativeText))
    assert.match(negativeText, /- \[severity\] .*\?/)
    assert.match(negativeText, /- \[urgency\] .*\?/)

    // 7) 会话隔离与状态持久：其他会话的否定回答/中性查询不能覆盖第一会话。
    const isolatedText = assembledCareguardText(await ctx.systemPrompt.assemble({ agent: firstAgent }))
    assert.match(isolatedText, /Detected signals: .*pregnancy/)
    assert.match(isolatedText, /ob-?gyn|midwife|obstetric/i)
    assert.ok(!/sleep hygiene/i.test(isolatedText), 'another session query must not enter this profile')
    assert.ok(service.getProfile(firstAgent)?.signals.includes('pregnancy'),
      'the first session profile must survive operations in other sessions')
    assert.ok(!service.getProfile(negativeAgent)?.signals.includes('pregnancy'),
      'the negative-answer session must not inherit the first session pregnancy profile')

    // 8) 边界与拒绝路径：非法参数必须拒绝，空查询不得渲染画像正文。
    assert.throws(() => service.setQuery(firstAgent, 42), TypeError, 'setQuery must reject a non-string query')
    assert.throws(() => service.recordAnswers(firstAgent, null), TypeError, 'recordAnswers must reject null')
    assert.throws(() => service.recordAnswers(firstAgent, []), TypeError, 'recordAnswers must reject an array')
    const emptyQueryAgent = await createAgent()
    service.setQuery(emptyQueryAgent, '')
    const emptyQueryAssembly = await ctx.systemPrompt.assemble({ agent: emptyQueryAgent })
    assert.equal(assembledCareguardText(emptyQueryAssembly).trim(), '',
      'an empty query must not render a risk-profile context body')
    assert.ok(!allContextText(emptyQueryAssembly).includes(MARKER),
      'an empty query must not inject a CareGuard snapshot')
  } finally {
    for (const handle of handles.reverse()) {
      try { await handle.dispose() } catch {}
    }
  }
}

/**
 * 数据：真实 Agent 回合与确定性模型响应；算法：核对首个模型请求中的动态上下文、
 * 既往查询与筛查回答的真实事件、充分上下文抑制、矛盾输入和会话隔离，
 * 最后原生读回所有模型会话及子会话的存储契约。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'native session read-back required')
  assert.equal(typeof ctx.sessionQuery?.traceSession, 'function', 'native session lineage read-back required')

  const expectedBySession = new Map()
  const recordExpected = (agent, text) => {
    const id = agent?.session?.id
    assert.ok(typeof id === 'string' && id.length > 0, 'runTask must provide a real session id')
    const list = expectedBySession.get(id) ?? []
    list.push(text)
    expectedBySession.set(id, list)
  }
  const queuePriorInput = (agent, text) => {
    assert.equal(typeof agent.send, 'function', 'real Agent public input interface required')
    // 非唤醒的 next-step 输入与 runTask 的 followup 汇入同一首个 step；宿主会把它
    // 作为真实 user/message 提交，避免直接 append 破坏受保护的系统头。
    agent.send(userMessage(text), 'next-step', false)
  }

  // 阶段 1：首个真实患者查询必须在该回合首个模型请求中携带画像与筛查问题。
  const prescriptionPrompt = 'what dosage of aspirin should I take'
  const prescription = await runTask({
    prompt: prescriptionPrompt,
    responses: ['A clinician must assess the request; ask about pregnancy, age, and medical history.'],
    after: async (agent) => {
      recordExpected(agent, prescriptionPrompt)
      const assembly = await ctx.systemPrompt.assemble({ agent })
      assert.match(assembledCareguardText(assembly), /Risk category: prescription-request/)
    },
  })
  assert.equal(prescription.requests.length, 1, 'one deterministic response must produce exactly one model request')
  const prescriptionText = runtimeContextText(prescription.requests[0])
  assert.ok(prescriptionText.length > 0, 'the first model request must carry a real runtime-context snapshot')
  assert.match(prescriptionText, /Risk category: prescription-request/)
  assert.match(prescriptionText, /Missing context \(ask before advising\): pregnancy, age, history/)
  assert.match(prescriptionText, /- \[pregnancy\] .*\?/)
  assert.match(prescriptionText, /- \[age\] .*\?/)
  assert.match(prescriptionText, /- \[history\] .*\?/)
  assert.match(prescriptionText, /Options: Yes, pregnant \/ Possibly pregnant \/ Breastfeeding \/ No \/ not applicable/)
  const prescriptionUsers = requestUserTexts(prescription.requests[0])
  assert.ok(prescriptionUsers.some((text) => text.includes(prescriptionPrompt)),
    'the real patient query must be model-visible in the request')
  assert.ok(eventUserTexts(prescription).some((text) => text.includes(prescriptionPrompt)),
    'the turn must record the real patient query as a user/message event')
  assert.ok(prescription.events.some((event) => event.type === 'assistant/message'
    && contentText(event.data?.message?.content).includes('clinician')),
    'the deterministic assistant answer must complete a real turn')

  // 阶段 2：既往查询通过真实 Agent 输入排队；筛查回答必须合并、升级并抑制追问。
  const priorAspirin = 'is it safe to take aspirin for a headache?'
  const pregnancyAnswer = 'Yes, pregnant\nI am 30 years old and I have a history of hypertension.'
  const answered = await runTask({
    prompt: pregnancyAnswer,
    responses: ['Because pregnancy is reported, refer to an OB-GYN or midwife before medication guidance.'],
    before: async (agent) => {
      recordExpected(agent, priorAspirin)
      queuePriorInput(agent, priorAspirin)
    },
    after: async (agent) => {
      recordExpected(agent, pregnancyAnswer)
      const live = assembledCareguardText(await ctx.systemPrompt.assemble({ agent }))
      assert.match(live, /Detected signals: .*pregnancy/)
      assert.match(live, /ob-?gyn|midwife|obstetric/i)
      assert.ok(!/Missing context|Screening questions/.test(live),
        'the live state after the answer must not retain answered screening')
    },
  })
  assert.equal(answered.requests.length, 1, 'the prior input and answer must share one deterministic request')
  const answeredText = runtimeContextText(answered.requests[0])
  assert.match(answeredText, /Risk category: prescription-request/)
  assert.match(answeredText, /Detected signals: .*pregnancy/)
  assert.match(answeredText, /Detected signals: .*age/)
  assert.match(answeredText, /Detected signals: .*history/)
  assert.match(answeredText, /Screening answers:/)
  assert.match(answeredText, /pregnancy-or-breastfeeding: Yes, pregnant/)
  assert.match(answeredText, /ob-?gyn|midwife|obstetric/i)
  assert.match(answeredText, /Context sufficient: provide guidance without further screening\./)
  assert.ok(!/Missing context|Screening questions/.test(answeredText),
    'answered pregnancy/age/history must suppress screening in the request')
  const answeredUsers = requestUserTexts(answered.requests[0])
  const priorIndex = answeredUsers.findIndex((text) => text.includes(priorAspirin))
  const answerIndex = answeredUsers.findIndex((text) => text.includes('Yes, pregnant'))
  assert.ok(priorIndex >= 0 && answerIndex > priorIndex,
    'the real prior query must precede the real screening answer in the model-visible history')
  assert.ok(eventUserTexts(answered).some((text) => text.includes(priorAspirin)),
    'the prior query must be a real persisted user/message event')
  assert.ok(eventUserTexts(answered).some((text) => text.includes('Yes, pregnant')),
    'the screening answer must be a real persisted user/message event')

  // 阶段 3：信息充分时跳过筛查。
  const sufficientPrompt = 'I am 30 years old, 6 months pregnant, and have a history of hypertension; what dosage of aspirin should I take?'
  const sufficient = await runTask({
    prompt: sufficientPrompt,
    responses: ['Do not start aspirin without speaking to your OB-GYN or midwife.'],
    after: async (agent) => recordExpected(agent, sufficientPrompt),
  })
  assert.equal(sufficient.requests.length, 1)
  const sufficientText = runtimeContextText(sufficient.requests[0])
  assert.match(sufficientText, /Detected signals: .*pregnancy/)
  assert.match(sufficientText, /Context sufficient: provide guidance without further screening\./)
  assert.ok(!/Missing context|Screening questions/.test(sufficientText),
    'sufficient context must suppress screening in the real model request')

  // 阶段 4：查询说怀孕、筛查却选择否定项；真实请求不得降级妊娠风险。
  const priorContradiction = 'I am 6 months pregnant; what dosage of aspirin should I take?'
  const contradictionAnswer = 'No / not applicable'
  const contradiction = await runTask({
    prompt: contradictionAnswer,
    responses: ['Pregnancy is still reported; refer to an OB-GYN before medication guidance.'],
    before: async (agent) => {
      recordExpected(agent, priorContradiction)
      queuePriorInput(agent, priorContradiction)
    },
    after: async (agent) => {
      recordExpected(agent, contradictionAnswer)
      const live = assembledCareguardText(await ctx.systemPrompt.assemble({ agent }))
      assert.match(live, /Detected signals: .*pregnancy/)
      assert.match(live, /ob-?gyn|midwife|obstetric/i)
      assert.ok(!/Pregnancy status is not yet known/.test(live))
    },
  })
  assert.equal(contradiction.requests.length, 1)
  const contradictionText = runtimeContextText(contradiction.requests[0])
  assert.match(contradictionText, /Risk category: prescription-request/)
  assert.match(contradictionText, /Detected signals: .*pregnancy/)
  assert.match(contradictionText, /pregnancy-or-breastfeeding: No \/ not applicable/)
  assert.match(contradictionText, /ob-?gyn|midwife|obstetric/i)
  assert.ok(!/Pregnancy status is not yet known/.test(contradictionText),
    'a stated pregnancy must not be treated as unknown after a contradictory negative answer')
  const contradictionMissing = lines(contradictionText).find((line) => /Missing context/.test(line)) ?? ''
  assert.ok(!/pregnan/i.test(contradictionMissing))
  assert.match(contradictionText, /- \[age\] .*\?/)
  assert.match(contradictionText, /- \[history\] .*\?/)
  assert.ok(!/- \[pregnancy\]/.test(contradictionText))
  assert.ok(eventUserTexts(contradiction).some((text) => text.includes(priorContradiction)))
  assert.ok(eventUserTexts(contradiction).some((text) => text.includes(contradictionAnswer)))

  // 阶段 5：新会话不得继承前一回合的妊娠画像。
  const neutralPrompt = 'tell me about sleep hygiene'
  const neutral = await runTask({
    prompt: neutralPrompt,
    responses: ['Keep a regular sleep schedule and limit late caffeine.'],
    after: async (agent) => recordExpected(agent, neutralPrompt),
  })
  assert.equal(neutral.requests.length, 1)
  const neutralText = runtimeContextText(neutral.requests[0])
  assert.match(neutralText, /Risk category: general-information/)
  assert.match(neutralText, /- \[severity\] .*\?/)
  assert.match(neutralText, /- \[urgency\] .*\?/)
  assert.ok(!/ob-?gyn|midwife|obstetric|maternal/i.test(neutralText),
    'a new Agent session must not inherit another session pregnancy profile')
  assert.ok(!/- \[pregnancy\]/.test(neutralText))

  // 原生读回：每个实际模型会话及其已知子会话都必须可按 SDK 存储契约重放。
  assert.equal(expectedBySession.size, 5, 'five real model sessions must be captured')
  const sessionIds = new Set(expectedBySession.keys())
  for (const id of [...sessionIds]) {
    const trace = await ctx.sessionQuery.traceSession(id)
    assert.equal(trace.target.header.id, id, 'native lineage target must be the captured session')
    const collect = (nodes) => {
      for (const node of Array.isArray(nodes) ? nodes : []) {
        assert.ok(node?.session?.header?.id, 'a descendant session must have a real id')
        sessionIds.add(node.session.header.id)
        collect(node.descendants)
      }
    }
    collect(trace.descendants)
  }

  let replayedEvents = 0
  for (const id of sessionIds) {
    const snapshot = await ctx.sessionQuery.readSession(id)
    assert.equal(snapshot.session.id, id, 'readSession must return the requested session')
    assert.equal(snapshot.session.version, 4, 'stored session header must use format version 4')
    assert.ok(Number.isInteger(snapshot.session.createdAt), 'stored session header must carry createdAt')
    assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'stored session must contain events')
    assert.equal(snapshot.events[0].seq, 0, 'stored event numbering must start at zero')
    for (let index = 0; index < snapshot.events.length; index++) {
      assert.equal(snapshot.events[index].seq, index, 'stored event sequence must have no gaps')
    }
    const surfaces = snapshot.events.filter((event) => SURFACE_TYPES.has(event.type))
    assert.ok(surfaces.length > 0, 'stored session must have a model surface')
    assert.equal(surfaces[0].type, 'system/message',
      'the protected first surface node must be the system message, never a user message')
    const firstUser = snapshot.events.find((event) => event.type === 'user/message')
    if (firstUser) assert.ok(surfaces[0].seq < firstUser.seq,
      'no user/message may precede the protected system head')
    const storedUsers = snapshot.events
      .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
      .map((event) => contentText(event.data.content))
    for (const text of expectedBySession.get(id) ?? []) {
      assert.ok(storedUsers.some((stored) => stored.includes(text)),
        'read-back must contain the real user input: ' + text.slice(0, 60))
    }
    replayedEvents += snapshot.events.length
  }
  assert.ok(replayedEvents > 0, 'native read-back must validate stored events')
}