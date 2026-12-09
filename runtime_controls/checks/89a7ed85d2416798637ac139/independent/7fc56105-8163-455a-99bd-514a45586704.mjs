// LOCKED: false
/**
 * 独立验收：cacm-set-audit-feedback（role = evaluationFeedback）。
 *
 * 论文依据（CACM，集合级协议审计）：需求元组 (f, alpha, op, b)；
 * 集合级观测 o = alpha(f, S)，带符号残差对本集合为
 *   op in {>=, >}  : residual = o - b
 *   op in {<=, <}  : residual = b - o
 *   op ==          : residual = -|o - b|
 * 违反个数为 requirement 级硬门控；主导违反取 |residual| 最大者（同幅按 id 稳定）；
 * 动作偏置只由主导违反的聚合类型决定（cardinality -> generate, set -> screen, 其他 -> optimize），
 * 全部满足时偏置为 stop。候选池大小是集合级观测，min/max 分别取池内最差一侧。
 *
 * 控制流口径：本 Entry 是 feedback/context 扩展，不替换 ReAct 循环，也不外包编排。
 * 真正驱动入口是真实 session/event 累积（plugin:cacm/* 扩展记录）+ systemPrompt
 * 动态上下文注入；集成层用真实 Agent 回合证明审计状态确实改变模型可见反馈。
 *
 * 数据全部为合成分子性质，不含任何任务答案；持久化夹具只经 SDK
 * appendPluginRecord 写入（由 SDK 标记 ignorable），不手拼原生 turn/step 事件。
 */

const ROLE = 'evaluationFeedback'
const SERVICE = 'cacmSetAuditFeedback'
const SECTION = 'cacmSetAuditFeedback:audit'
const REQUIREMENTS_EVENT = 'plugin:cacm/requirements'
const CANDIDATES_EVENT = 'plugin:cacm/candidates'
const AUDIT_EVENT = 'plugin:cacm/audit'

/** 失败协议：4 条需求，其中 size/qed/sas 违反，dvs 满足。 */
export const FAIL_REQUIREMENTS = [
  { id: 'size', field: 'size', aggregation: 'cardinality', operator: '>=', threshold: 4 },
  { id: 'qed', field: 'qed', aggregation: 'min', operator: '>=', threshold: 0.5 },
  { id: 'sas', field: 'sas', aggregation: 'max', operator: '<=', threshold: 3.0 },
  { id: 'dvs', field: 'dvs', aggregation: 'set', operator: '>=', threshold: 0.8 },
]

/** 只有两个候选分子：size 与 qed 不足，sas 超上限；dvs 在池内一致。 */
export const FAIL_CANDIDATES = [
  { id: 'm1', properties: { qed: 0.62, sas: 2.0, dvs: 0.85 } },
  { id: 'm2', properties: { qed: 0.41, sas: 5.5, dvs: 0.85 } },
]

/** 满足同一协议的四个候选分子（size 达标，最差侧均在阈值内）。 */
export const PASS_CANDIDATES = [
  { id: 'p1', properties: { qed: 0.8, sas: 1.0, dvs: 0.9 } },
  { id: 'p2', properties: { qed: 0.7, sas: 2.9, dvs: 0.9 } },
  { id: 'p3', properties: { qed: 0.6, sas: 2.5, dvs: 0.9 } },
  { id: 'p4', properties: { qed: 0.55, sas: 2.2, dvs: 0.9 } },
]

/** 边界夹具：观测恰好等于阈值；严格 > 必须判违反且残差为 0。 */
export const BOUNDARY_REQUIREMENT = { id: 'qed-strict', field: 'qed', aggregation: 'min', operator: '>', threshold: 0.5 }
export const BOUNDARY_CANDIDATES = [{ id: 'b1', properties: { qed: 0.5 } }]

/** 独立预检（fixtures-precheck.mjs）据此从夹具重算并核对，检查文件只消费这些期望值。 */
export const EXPECTATIONS = {
  fail: {
    passed: false,
    observations: { size: 2, qed: 0.41, sas: 5.5, dvs: 0.85 },
    residuals: { size: -2, qed: -0.09, sas: -2.5, dvs: 0.05 },
    violated: ['size', 'qed', 'sas'],
    dominant: 'sas',
    dominantSeverity: 2.5,
    bias: 'optimize',
  },
  pass: {
    passed: true,
    observations: { size: 4, qed: 0.55, sas: 2.9, dvs: 0.9 },
    residuals: { size: 0, qed: 0.05, sas: 0.1, dvs: 0.1 },
    violated: [],
    dominant: null,
    bias: 'stop',
  },
  boundary: { strictPassed: false, strictResidual: 0, inclusivePassed: true },
}

function close(assert, actual, expected, label, tolerance = 1e-9) {
  assert.equal(typeof actual, 'number', label + ' must be a number')
  assert.ok(Math.abs(actual - expected) <= tolerance, label + ' expected ' + expected + ' got ' + actual)
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function blockText(block) {
  if (typeof block === 'string') return block
  if (block && typeof block === 'object' && typeof block.text === 'string') return block.text
  return ''
}

function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(blockText).filter((text) => text.length > 0).join('\n')
  return ''
}

function requestText(request) {
  return Array.isArray(request && request.messages) ? request.messages.map(messageText).join('\n') : ''
}

/**
 * 动态上下文注册（systemPrompt.context）在宿主 assemble 结果中位于 contexts，
 * 而不是静态 section 的 sections；两者都按 name 稳定命名。
 */
function assembledContext(assembled) {
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : []
  return contexts.find((entry) => entry && entry.name === SECTION)
}

function latestRuntimeContext(request) {
  if (!request || !Array.isArray(request.messages)) return undefined
  return request.messages.filter((message) => message && message.source && message.source.kind === 'runtime-context').pop()
}

function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

function pluginRecords(events) {
  return (Array.isArray(events) ? events : []).filter((event) => typeof event.type === 'string' && event.type.startsWith('plugin:cacm/'))
}

function assertPluginRecordsLegal(assert, events, expectedTypes, label) {
  const records = pluginRecords(events)
  assert.equal(
    records.map((event) => event.type).join(','),
    expectedTypes.join(','),
    label + ': plugin record sequence must match the real inputs',
  )
  for (const record of records) {
    assert.equal(record.ignorable, true, label + ': SDK plugin record ' + record.type + ' must be marked ignorable for replay')
    assert.ok(Number.isInteger(record.seq) && record.seq >= 0, label + ': plugin record seq must be a natural number')
  }
  return records
}

/** 运行时层：真实服务的确定性数学、真实 session/event 累积、状态隔离与持久化重放安全。 */
export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, ROLE)
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real host context')

  // 服务必须由宿主 reflect 提供；旧检查用属性直取，会把“未注册”误报成“行为失败”。
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, 'plugin service ' + SERVICE + ' must be registered in the real context')
  for (const method of ['audit', 'record', 'snapshot', 'lastAudit', 'reset']) {
    assert.equal(typeof service[method], 'function', 'service.' + method + ' must be callable')
  }

  // 1) 确定性审计数学：集合级观测、带符号残差、硬门控、主导违反、动作偏置。
  const failAudit = service.audit({ requirements: FAIL_REQUIREMENTS, candidates: FAIL_CANDIDATES })
  assert.equal(failAudit.ok, true, 'valid audit input must be accepted')
  assert.equal(failAudit.passed, EXPECTATIONS.fail.passed, 'fail pool must violate the protocol gate')
  const failObservations = Object.fromEntries(failAudit.observations.map((entry) => [entry.id, entry.observation]))
  for (const [id, expected] of Object.entries(EXPECTATIONS.fail.observations)) {
    close(assert, failObservations[id], expected, 'fail observation ' + id)
  }
  assert.equal(failAudit.violations.map((v) => v.id).join(','), EXPECTATIONS.fail.violated.join(','), 'only the lowest qed, highest sas and set size may violate')
  const failResiduals = Object.fromEntries(failAudit.residuals.map((entry) => [entry.id, entry.residual]))
  for (const [id, expected] of Object.entries(EXPECTATIONS.fail.residuals)) {
    close(assert, failResiduals[id], expected, 'fail residual ' + id)
  }
  assert.equal(failAudit.dominant.id, EXPECTATIONS.fail.dominant, 'largest |residual| must be the dominant violation')
  close(assert, failAudit.dominant.severity, EXPECTATIONS.fail.dominantSeverity, 'dominant severity')
  assert.equal(failAudit.actionBias, EXPECTATIONS.fail.bias, 'max-aggregation violation drives optimize bias')
  assert.ok(failAudit.repairHint.includes('dominant violation sas'), 'repair hint must name the dominant requirement')
  assert.ok(failAudit.repairHint.includes('also unmet: size, qed'), 'repair hint must list the other unmet requirements')

  const passAudit = service.audit({ requirements: FAIL_REQUIREMENTS, candidates: PASS_CANDIDATES })
  assert.equal(passAudit.ok, true)
  assert.equal(passAudit.passed, EXPECTATIONS.pass.passed, 'pass pool must satisfy every requirement')
  assert.equal(passAudit.violations.length, 0)
  assert.equal(passAudit.dominant, null)
  assert.equal(passAudit.actionBias, EXPECTATIONS.pass.bias, 'satisfied protocol must recommend stop')
  const passObservations = Object.fromEntries(passAudit.observations.map((entry) => [entry.id, entry.observation]))
  for (const [id, expected] of Object.entries(EXPECTATIONS.pass.observations)) {
    close(assert, passObservations[id], expected, 'pass observation ' + id)
  }

  // 2) 边界：严格 > 在相等时违反且残差为 0；>= 在相等时通过。
  const strict = service.audit({ requirements: [BOUNDARY_REQUIREMENT], candidates: BOUNDARY_CANDIDATES })
  assert.equal(strict.ok, true)
  assert.equal(strict.passed, false, 'strict > must reject an observation equal to the threshold')
  close(assert, strict.violations[0].residual, 0, 'boundary strict residual')
  assert.equal(strict.violations[0].severity, 0)
  const inclusive = service.audit({
    requirements: [{ ...BOUNDARY_REQUIREMENT, id: 'qed-inclusive', operator: '>=' }],
    candidates: BOUNDARY_CANDIDATES,
  })
  assert.equal(inclusive.ok, true)
  assert.equal(inclusive.passed, true, 'inclusive >= must accept an observation equal to the threshold')

  // 3) 非法输入返回结构化 ok:false，且不让审计状态被污染。
  const invalidCases = [
    ['empty requirements', { requirements: [], candidates: FAIL_CANDIDATES }],
    ['unsupported aggregation', { requirements: [{ id: 'x', field: 'qed', aggregation: 'median', operator: '>=', threshold: 0.5 }], candidates: FAIL_CANDIDATES }],
    ['non-finite threshold', { requirements: [{ id: 'x', field: 'qed', aggregation: 'min', operator: '>=', threshold: Number.NaN }], candidates: FAIL_CANDIDATES }],
    ['non-object candidate', { requirements: FAIL_REQUIREMENTS, candidates: [null] }],
    ['non-numeric property', { requirements: FAIL_REQUIREMENTS, candidates: [{ id: 'm', properties: { qed: '0.62', sas: 1, dvs: 0.9 } }] }],
  ]
  for (const [label, input] of invalidCases) {
    const result = service.audit(input)
    assert.equal(result.ok, false, label + ' must be rejected')
    assert.equal(typeof result.error, 'string', label + ' must explain the rejection')
    assert.ok(result.error.length > 0, label + ' error must not be empty')
  }

  // 4) 真实会话事件驱动：SDK 扩展记录 -> 服务状态 -> 覆盖式最近审计。
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'host SDK must expose appendPluginRecord')
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real session id is required')
  const append = (type, data) => sdk.appendPluginRecord(session, type, data)

  append(REQUIREMENTS_EVENT, { requirements: FAIL_REQUIREMENTS })
  append(CANDIDATES_EVENT, { candidates: FAIL_CANDIDATES })
  append(AUDIT_EVENT, {})
  const first = service.lastAudit(session.id)
  assert.ok(first, 'audit record must produce service state for the real session id')
  assert.equal(first.passed, false)
  assert.equal(first.dominant.id, 'sas')
  assert.equal(service.snapshot(session.id).auditCount, 1)

  append(CANDIDATES_EVENT, { candidates: PASS_CANDIDATES })
  append(AUDIT_EVENT, {})
  const second = service.lastAudit(session.id)
  assert.equal(second.passed, true, 'a later candidates + audit event must replace the earlier verdict')
  assert.equal(second.actionBias, 'stop')
  assert.equal(service.snapshot(session.id).auditCount, 2)

  append(AUDIT_EVENT, { requirements: [{ id: 'bad', field: 'qed', aggregation: 'median', operator: '>=', threshold: 0.5 }] })
  const rejected = service.lastAudit(session.id)
  assert.equal(rejected.ok, false, 'invalid audit input must be recorded as unavailable, not thrown')
  assert.equal(typeof rejected.error, 'string')
  assert.equal(service.snapshot(session.id).auditCount, 2, 'rejected audits must not increment the accepted audit count')

  append(CANDIDATES_EVENT, { candidates: 'not-an-array' })
  assert.equal(service.snapshot(session.id).auditCount, 2, 'malformed records must be ignored')

  // 5) 会话隔离：另一条真实会话没有任何审计，且不继承前一条会话的结论。
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.equal(service.lastAudit(other.id), undefined, 'a session without audits must have no verdict')
  assert.equal(service.snapshot(other.id).auditCount, 0)
  assert.equal(service.lastAudit(session.id).ok, false, 'the audited session keeps its own last verdict')

  // 6) 持久化重放安全：flush 后按原生 sessionQuery.readSession 读回，扩展记录必须可被解释。
  await ctx.sessions.flush(session)
  const replay = await ctx.sessionQuery.readSession(session.id)
  assert.equal(replay.session.id, session.id)
  const expectedTypes = [REQUIREMENTS_EVENT, CANDIDATES_EVENT, AUDIT_EVENT, CANDIDATES_EVENT, AUDIT_EVENT, AUDIT_EVENT, CANDIDATES_EVENT]
  const records = assertPluginRecordsLegal(assert, replay.events, expectedTypes, 'runtime replay')
  assert.ok(sameJson(records[0].data.requirements, FAIL_REQUIREMENTS), 'replay must preserve the requirements payload')
  assert.ok(sameJson(records[1].data.candidates, FAIL_CANDIDATES), 'replay must preserve the candidates payload')
  for (let index = 0; index < replay.events.length; index += 1) {
    assert.equal(replay.events[index].seq, index, 'replayed log must be contiguous from seq 0')
  }

  // 7) 无状态服务实例不共享：reset 只影响指定会话。
  service.reset(other.id)
  assert.equal(service.lastAudit(session.id).ok, false, 'reset must be session scoped')
  return { sessions: [session.id, other.id], lastAudit: service.lastAudit(session.id) }
}

/** 集成层：真实 Agent 回合，两个不同审计状态必须产生不同的模型可见协议反馈。 */
export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, ROLE)
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.lastAudit === 'function', 'plugin service must be registered in the integration profile')

  const ids = {}
  const failAssembled = []
  const failTask = await runTask({
    prompt: '对当前候选分子集合执行 CACM 协议审计，并给出下一步动作。',
    responses: ['已根据协议审计反馈继续优化候选集合。'],
    before: async (agent) => {
      ids.fail = agent.id
      sdk.appendPluginRecord(agent.session, REQUIREMENTS_EVENT, { requirements: FAIL_REQUIREMENTS })
      sdk.appendPluginRecord(agent.session, CANDIDATES_EVENT, { candidates: FAIL_CANDIDATES })
      sdk.appendPluginRecord(agent.session, AUDIT_EVENT, {})
      const audit = service.lastAudit(agent.id)
      assert.ok(audit, 'before(agent) must drive the real service through the agent session')
      assert.equal(audit.passed, false)
      const assembled = await ctx.systemPrompt.assemble({ agent })
      const contribution = assembledContext(assembled)
      assert.ok(contribution, 'real system prompt assembly must contain the plugin dynamic context')
      assert.ok(String(contribution.text).includes('CACM protocol audit: FAILED'), 'assembled context must carry the failed audit')
      failAssembled.push(String(contribution.text))
    },
    after: (agent, result) => {
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'a real model request is required')
      const request = result.requests[result.requests.length - 1]
      const text = requestText(request)
      assert.ok(text.includes('CACM protocol audit: FAILED'), 'model-visible request must include the failed protocol audit')
      assert.ok(text.includes('Dominant violation: sas'), 'model-visible request must name the dominant violation')
      assert.ok(text.includes('Recommended action bias: optimize'), 'model-visible request must carry the repair bias')
      assert.ok(text.includes('Unmet constraints:'), 'model-visible request must list unmet constraints')
      assert.equal(countOccurrences(text, 'CACM protocol audit: FAILED'), 1, 'the audit context must be injected once per request body')

      const runtimeContext = latestRuntimeContext(request)
      assert.ok(runtimeContext, 'the request must retain a real runtime-context snapshot message')
      assert.equal(runtimeContext.source.form, 'snapshot')
      const section = (runtimeContext.source.sections || []).find((entry) => entry.name === SECTION)
      assert.ok(section, 'the snapshot must carry the plugin section by name')
      assert.ok(String(section.text).includes('CACM protocol audit: FAILED'))
      assert.ok(messageText(runtimeContext).includes('CACM protocol audit: FAILED'))

      const contextEvents = result.events.filter((event) =>
        event.type === 'user/message' && event.data && event.data.source && event.data.source.kind === 'runtime-context')
      assert.ok(contextEvents.length >= 1, 'the real session log must contain a runtime-context user message')
      const latest = contextEvents[contextEvents.length - 1]
      const loggedSection = (latest.data.source.sections || []).find((entry) => entry.name === SECTION)
      assert.ok(loggedSection, 'the logged snapshot must carry the plugin section')
      assert.ok(String(loggedSection.text).includes('CACM protocol audit: FAILED'))
      assert.equal(latest.data.source.form, 'snapshot')

      assertPluginRecordsLegal(assert, result.events, [REQUIREMENTS_EVENT, CANDIDATES_EVENT, AUDIT_EVENT], 'fail turn')
      assert.ok(result.events.some((event) => event.type === 'turn/start') && result.events.some((event) => event.type === 'turn/end'), 'native turn lifecycle must be complete')
      assert.ok(result.events.some((event) => event.type === 'assistant/message'), 'the real turn must produce an assistant message')
      assert.equal(service.lastAudit(agent.id).passed, false)
    },
  })

  const passAssembled = []
  const passTask = await runTask({
    prompt: '候选集合已更新，请重新审计协议是否满足。',
    responses: ['协议已满足，停止继续优化。'],
    before: async (agent) => {
      ids.pass = agent.id
      sdk.appendPluginRecord(agent.session, REQUIREMENTS_EVENT, { requirements: FAIL_REQUIREMENTS })
      sdk.appendPluginRecord(agent.session, CANDIDATES_EVENT, { candidates: PASS_CANDIDATES })
      sdk.appendPluginRecord(agent.session, AUDIT_EVENT, {})
      const audit = service.lastAudit(agent.id)
      assert.ok(audit && audit.passed === true)
      const assembled = await ctx.systemPrompt.assemble({ agent })
      const contribution = assembledContext(assembled)
      assert.ok(contribution, 'pass session must also get the plugin dynamic context')
      assert.ok(String(contribution.text).includes('CACM protocol audit: PASSED'), 'assembled context must reflect the pass verdict')
      assert.ok(!String(contribution.text).includes('FAILED'), 'a pass verdict must not leak the failure text')
      passAssembled.push(String(contribution.text))
    },
    after: (agent, result) => {
      const request = result.requests[result.requests.length - 1]
      const runtimeContext = latestRuntimeContext(request)
      assert.ok(runtimeContext, 'pass turn must carry a runtime-context snapshot')
      const section = (runtimeContext.source.sections || []).find((entry) => entry.name === SECTION)
      assert.ok(section, 'pass snapshot must carry the plugin section')
      assert.ok(String(section.text).includes('CACM protocol audit: PASSED'))
      assert.ok(!String(section.text).includes('CACM protocol audit: FAILED'), 'the latest injected verdict must be the pass verdict')
      assert.ok(messageText(runtimeContext).includes('Recommended action bias: stop'), 'pass verdict must recommend stop')
      assert.ok(!String(section.text).includes('Dominant violation'), 'pass verdict must not carry a dominant violation')
      assert.equal(countOccurrences(requestText(request), 'CACM protocol audit: PASSED'), 1, 'the pass context must be injected once per request body')

      assertPluginRecordsLegal(assert, result.events, [REQUIREMENTS_EVENT, CANDIDATES_EVENT, AUDIT_EVENT], 'pass turn')
      assert.equal(service.lastAudit(agent.id).passed, true)
      assert.equal(service.lastAudit(agent.id).actionBias, 'stop')
      // 两条真实会话的状态互不覆盖：上一回合的失败结论仍在自己的会话下。
      assert.equal(service.lastAudit(ids.fail).passed, false, 'the earlier session verdict must remain isolated')
    },
  })

  // 无审计会话：没有候选/需求记录时不得继承其他会话的协议反馈。
  const emptyTask = await runTask({
    prompt: '当前会话没有协议审计记录，请说明状态。',
    responses: ['当前会话没有协议审计记录。'],
    after: (agent, result) => {
      ids.empty = agent.id
      assert.equal(service.lastAudit(agent.id), undefined, 'a session without audit records must not inherit another session verdict')
      const request = result.requests[result.requests.length - 1]
      const runtimeContext = latestRuntimeContext(request)
      if (runtimeContext) {
        assert.ok(!messageText(runtimeContext).includes('CACM protocol audit'), 'no-audit session must not receive protocol feedback')
      }
      assert.equal(pluginRecords(result.events).length, 0)
      assert.ok(result.events.some((event) => event.type === 'turn/end'))
    },
  })

  // 回合结束后 runTask 已释放 Agent；原生 sessionQuery.readSession 走冷重放，
  // 必须能解释所有扩展记录并保留完整 turn/step 生命周期。
  const replays = []
  for (const [label, id] of [['fail', ids.fail], ['pass', ids.pass], ['empty', ids.empty]]) {
    const replay = await ctx.sessionQuery.readSession(id)
    assert.equal(replay.session.id, id)
    for (let index = 0; index < replay.events.length; index += 1) {
      assert.equal(replay.events[index].seq, index, label + ' replay must be contiguous from seq 0')
    }
    const expected = label === 'empty' ? [] : [REQUIREMENTS_EVENT, CANDIDATES_EVENT, AUDIT_EVENT]
    assertPluginRecordsLegal(assert, replay.events, expected, label + ' cold replay')
    const turnStarts = replay.events.filter((event) => event.type === 'turn/start')
    const turnEnds = replay.events.filter((event) => event.type === 'turn/end')
    assert.equal(turnStarts.length, 1, label + ' replay must contain exactly one real turn start')
    assert.equal(turnEnds.length, 1, label + ' replay must contain exactly one real turn end')
    assert.ok(turnEnds[0].seq > turnStarts[0].seq, label + ' turn end must follow turn start')
    assert.equal(turnEnds[0].data.reason.kind, 'completed', label + ' turn must be closed as completed')
    const stepStarts = replay.events.filter((event) => event.type === 'step/start')
    const stepEnds = replay.events.filter((event) => event.type === 'step/end')
    assert.equal(stepStarts.length, stepEnds.length, label + ' every step must be closed')
    for (let index = 0; index < stepStarts.length; index += 1) {
      assert.ok(stepEnds[index].seq > stepStarts[index].seq, label + ' step end must follow step start')
    }
    assert.ok(replay.events.some((event) => event.type === 'assistant/message'), label + ' replay must retain the assistant message')
    replays.push({ label, id, events: replay.events.length })
  }

  return {
    sessions: { ...ids },
    failRequestHasFeedback: /CACM protocol audit: FAILED/.test(requestText(failTask.requests[failTask.requests.length - 1])),
    passRequestHasFeedback: /CACM protocol audit: PASSED/.test(requestText(passTask.requests[passTask.requests.length - 1])),
    emptyRequests: emptyTask.requests.length,
    assembled: { fail: failAssembled.length, pass: passAssembled.length },
    replays,
  }
}