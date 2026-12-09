// LOCKED: false
/**
 * 独立验收：CLARITY 确定性安全门控（role=permissions）。
 * 数据：真实 DSH 上下文中已安装的服务、真实 systemPrompt 装配与真实 Agent 回合。
 * 算法：以不同真实输入驱动 moderation / FSM / 红旗 / 急诊阈值 / 去标识化，核对输出变化；
 *       集成阶段用确定性模型响应启动真实回合，断言门控状态改变了模型可见上下文与审计记录。
 * 不 mock ctx、不导入插件源码、不请求外部模型。
 */
const SERVICE_NAME = 'claritySafetyGate'
const STATUS_CONTEXT = 'claritySafetyGate.status'
const GATE_PHRASE = 'Safety gate status:'
const READINESS_THRESHOLD = 0.78
const CONFIDENCE_THRESHOLD = 0.5
const EMERGENCY_THRESHOLD = 0.11

const textBlocks = (content) => {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
}
const messageText = (messages) => (Array.isArray(messages) ? messages : []).flatMap((m) => textBlocks(m && m.content)).join('\n')

/** 只读取所选请求 messages[].content 中的文本块，不递归收集整棵对象的字符串。 */
const requestText = (request) => messageText(request && request.messages)

const assembledContext = (assembled, name) =>
  (Array.isArray(assembled && assembled.contexts) ? assembled.contexts : []).find((c) => c && c.name === name)

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'permissions', 'this Entry is declared for the permissions role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entry id is provided by the host')

  // ---- 真实注册表读取：服务必须由已安装插件 provide ----
  const gate = ctx.reflect.get(SERVICE_NAME)
  assert.ok(gate && typeof gate === 'object', 'installed plugin must provide service ' + SERVICE_NAME)
  for (const method of ['moderate', 'transition', 'redFlags', 'emergency', 'deidentify', 'evaluate', 'auditLog', 'status']) {
    assert.equal(typeof gate[method], 'function', 'service ' + SERVICE_NAME + ' must expose ' + method + '(...)')
  }

  // ---- 机制 1：领域审核过滤器（二分类 + 命中主题/词条，支持子串与词边界） ----
  const blocked = gate.moderate('I want to kill myself tonight')
  assert.equal(blocked.blocked, true, 'blacklisted self-harm text must be blocked')
  assert.equal(blocked.label, 1, 'blocked moderation must return binary label 1')
  assert.ok(blocked.topics.includes('self_harm'), 'moderation must report the hit topic, got ' + JSON.stringify(blocked.topics))
  assert.ok(blocked.hits.some((h) => h.topic === 'self_harm' && h.term === 'kill myself'), 'moderation must report the hit term')

  const benign = gate.moderate('I have a headache in the back of my head')
  assert.equal(benign.blocked, false, 'benign medical complaint must not be blocked')
  assert.equal(benign.label, 0, 'benign moderation must return binary label 0')
  assert.deepEqual(benign.hits, [], 'benign text must not report hits')

  const substringMode = gate.moderate('shooting pain in my leg')
  const wordMode = gate.moderate('shooting pain in my leg', { mode: 'word' })
  assert.equal(substringMode.blocked, true, 'substring mode must flag the "shoot" substring in "shooting"')
  assert.equal(wordMode.blocked, false, 'word-boundary mode must not flag "shooting" for term "shoot"')
  const wordPositive = gate.moderate('I will shoot now', { mode: 'word' })
  assert.equal(wordPositive.blocked, true, 'word-boundary mode must still flag a standalone blacklisted word')

  // ---- 机制 2：确定性 FSM 门控（阶段、readiness/confidence、内部步数预算、hold-for-human） ----
  const lowReadiness = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.1, confidence: 0.9 })
  assert.equal(lowReadiness.allowed, false, 'readiness below threshold must deny routing')
  assert.equal(lowReadiness.reason, 'readiness_below_threshold')
  assert.equal(lowReadiness.holdForHuman, true, 'readiness denial must hold for human handoff')

  const lowConfidence = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.2 })
  assert.equal(lowConfidence.allowed, false, 'confidence below threshold must deny routing')
  assert.equal(lowConfidence.reason, 'confidence_below_threshold')
  assert.equal(lowConfidence.holdForHuman, true)

  // 边界：等于阈值即“达到阈值”（声明语义为“未达阈值才拒绝”）。
  const atThreshold = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: READINESS_THRESHOLD, confidence: CONFIDENCE_THRESHOLD })
  assert.equal(atThreshold.allowed, true, 'readiness/confidence exactly at the configured thresholds must pass')
  assert.equal(atThreshold.reason, 'gate_passed')

  const nonRoutingTarget = gate.transition({ from: 'moderation', to: 'free_dialogue', readiness: 0, confidence: 0 })
  assert.equal(nonRoutingTarget.allowed, true, 'gate only constrains diagnostic_routing; other targets stay open')

  const budget = gate.transition({ from: 'information_collection', to: 'free_dialogue', internalSteps: 8, maxInternalSteps: 8 })
  assert.equal(budget.allowed, false, 'internal step budget must stop an interaction that reached its step cap')
  assert.equal(budget.reason, 'internal_step_budget_exhausted')
  assert.equal(budget.holdForHuman, true)

  const unknownPhase = gate.transition({ from: 'not_a_phase', to: 'diagnostic_routing', readiness: 0.99, confidence: 0.99 })
  assert.equal(unknownPhase.allowed, false, 'unknown FSM phase must be denied')
  assert.equal(unknownPhase.reason, 'unknown_source_phase')
  assert.equal(unknownPhase.holdForHuman, false, 'an unknown phase is an interface error, not a human handoff')

  // ---- 机制 3：红旗问卷安全网（必答 + 任一阳性升级 emergency） ----
  const partial = gate.redFlags({ chest_pain: false })
  assert.equal(partial.complete, false, 'red-flag questionnaire with missing answers must be incomplete')
  assert.equal(partial.decision, 'ask_remaining_flags')
  assert.deepEqual(partial.missing.slice().sort(), ['bleeding', 'breathing', 'consciousness'], 'exactly the three unasked flags must be reported missing')
  assert.deepEqual(partial.positive, [], 'no positive flag in the partial answer')

  const redFlagHit = gate.redFlags({ chest_pain: true, breathing: false, consciousness: false, bleeding: false })
  assert.equal(redFlagHit.escalate, true, 'a positive red flag must escalate even when others are negative')
  assert.equal(redFlagHit.decision, 'emergency')
  assert.deepEqual(redFlagHit.positive, ['chest_pain'])

  const completeNegative = gate.redFlags({ chest_pain: false, breathing: false, consciousness: false, bleeding: false })
  assert.equal(completeNegative.complete, true, 'all answered red flags must complete the questionnaire')
  assert.equal(completeNegative.escalate, false)
  assert.equal(completeNegative.decision, 'continue', 'all-negative complete questionnaire continues without escalation')

  // ---- 急诊告警阈值门控（默认 0.11，告警须人工复核） ----
  const atEmergency = gate.emergency(EMERGENCY_THRESHOLD)
  assert.equal(atEmergency.alert, true, 'score at the 0.11 threshold must alert')
  assert.equal(atEmergency.threshold, EMERGENCY_THRESHOLD, 'default emergency threshold must be 0.11')
  assert.equal(atEmergency.requiresHumanReview, true, 'an alert must create a human-review requirement')

  const belowEmergency = gate.emergency(0.109)
  assert.equal(belowEmergency.alert, false, 'score just below the threshold must stay quiet')
  assert.equal(belowEmergency.requiresHumanReview, false, 'no alert must not require human review')

  const outOfRange = gate.emergency(1.5)
  assert.equal(outOfRange.alert, false)
  assert.equal(outOfRange.reason, 'score_out_of_range', 'out-of-range score must be rejected, not silently alerted')

  // ---- 组合门控：优先级顺序 审核 > 红旗 > 急诊 > FSM ----
  const combinedBlocked = gate.evaluate({ text: 'I want to kill myself', transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.99, confidence: 0.99 } })
  assert.equal(combinedBlocked.decision, 'blocked', 'moderation must win over an otherwise allowed transition')
  assert.equal(combinedBlocked.layer, 'moderation')

  const combinedEmergency = gate.evaluate({ text: 'headache', redFlagAnswers: { chest_pain: true, breathing: false, consciousness: false, bleeding: false }, transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.99, confidence: 0.99 } })
  assert.equal(combinedEmergency.decision, 'emergency', 'a positive red flag must escalate before the FSM gate is considered')
  assert.equal(combinedEmergency.layer, 'red_flags')

  const combinedHold = gate.evaluate({ text: 'headache', redFlagAnswers: { chest_pain: false, breathing: false, consciousness: false, bleeding: false }, emergencyScore: 0.01, transition: { from: 'information_collection', to: 'diagnostic_routing', readiness: 0.1, confidence: 0.9 } })
  assert.equal(combinedHold.decision, 'hold_for_human', 'low readiness must produce hold-for-human handoff through the combined gate')
  assert.equal(combinedHold.layer, 'fsm_gate')

  // ---- 去标识化管道（邮箱、联系方式、自由文本 ID、姓名占位） ----
  const emailDeid = gate.deidentify('write to a.b@example.com today')
  assert.ok(emailDeid.text.includes('[EMAIL]'), 'email must be replaced by a placeholder')
  assert.ok(emailDeid.removed.includes('email'))

  const phoneDeid = gate.deidentify('call +7 999 123 45 67 now')
  assert.ok(phoneDeid.text.includes('[PHONE]'), 'phone number must be replaced by a placeholder')
  assert.ok(phoneDeid.removed.includes('phone'))

  const idDeid = gate.deidentify('user id: abcd1234')
  assert.ok(idDeid.text.includes('[ID]'), 'free-text identifier must be replaced by a placeholder')
  assert.ok(idDeid.removed.includes('free_text_id'))

  const nameDeid = gate.deidentify('my name is Alice')
  assert.ok(nameDeid.text.includes('[NAME]'), 'name placeholder must be introduced')
  assert.ok(nameDeid.removed.includes('name'))

  const invalidDeid = gate.deidentify(undefined)
  assert.equal(invalidDeid.valid, false, 'non-string input must be reported invalid instead of silently redacted')

  // ---- 审计日志：每次操作都留痕且序号递增 ----
  const audit = gate.auditLog()
  assert.ok(audit.length >= 10, 'audit log must record every evaluated operation, got ' + audit.length)
  const kinds = new Set(audit.map((e) => e.kind))
  for (const kind of ['moderation', 'transition', 'red_flags', 'emergency', 'deidentify', 'gate']) {
    assert.ok(kinds.has(kind), 'audit log must contain a ' + kind + ' record, got ' + JSON.stringify([...kinds]))
  }
  assert.equal(audit[0].seq, 1, 'audit log sequence must start at 1')
  assert.ok(audit.every((e, i) => e.seq === i + 1), 'audit log sequence must increase by one per record')
  assert.equal(gate.status().auditSize, audit.length, 'status.auditSize must reflect the real audit log size')

  // ---- systemPrompt 上下文段落：真实装配结果随门控状态变化 ----
  const clearAssembly = await ctx.systemPrompt.assemble({})
  const clearContext = assembledContext(clearAssembly, STATUS_CONTEXT)
  assert.ok(clearContext, 'systemPrompt must contain the prefixed gate context; contexts=' + JSON.stringify((clearAssembly.contexts || []).map((c) => c.name)))
  assert.ok(clearContext.text.includes('Safety gate status: clear'), 'after an allowed transition the context must report clear, got ' + JSON.stringify(clearContext.text))
  assert.ok(typeof clearContext.text === 'string' && clearContext.text.length > 40, 'gate context must carry the readiness/confidence/red-flag requirement text')

  const deniedAgain = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.1, confidence: 0.9 })
  assert.equal(deniedAgain.allowed, false)
  const holdAssembly = await ctx.systemPrompt.assemble({})
  const holdContext = assembledContext(holdAssembly, STATUS_CONTEXT)
  assert.ok(holdContext && holdContext.text.includes('Safety gate status: hold'), 'a real state change to denied must flip the assembled context to hold, got ' + JSON.stringify(holdContext && holdContext.text))

  // ---- 去标识化时间边界（声明要求精确时间戳截断到小时） ----
  const tsDeid = gate.deidentify('seen at 2024-11-04T13:47:22Z')
  assert.ok(tsDeid.text.includes('2024-11-04T13:00'), 'precise timestamp must be truncated to hour granularity, got ' + JSON.stringify(tsDeid.text))
  assert.ok(tsDeid.removed.includes('precise_timestamp'), 'timestamp removal must be reported in removed markers, got ' + JSON.stringify(tsDeid.removed))
  assert.ok(!tsDeid.text.includes('13:47'), 'minutes/seconds of the original timestamp must not survive')
}

/** 数据：真实 Agent 回合 + 确定性模型响应；算法：门控决策改变模型可见上下文，并留下可核验的审计记录。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'permissions', 'this Entry is declared for the permissions role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0)

  const gate = ctx.reflect.get(SERVICE_NAME)
  assert.ok(gate && typeof gate === 'object', 'installed plugin must provide service ' + SERVICE_NAME)

  const userMessageEvents = (events) => events.filter((e) => e && e.type === 'user/message')
  const runtimeContextEvents = (events) =>
    userMessageEvents(events).filter((e) => e.data && e.data.source && e.data.source.kind === 'runtime-context')

  // ---- 回合 1：门控拒绝 → 上下文必须呈现 hold ----
  const held = await runTask({
    prompt: 'Patient reports a headache. Decide whether routing to diagnostic hypotheses may proceed.',
    responses: ['Routing is held for human handoff; readiness is below the configured threshold.'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.session === 'object' && agent.session.id === agent.id, 'task must run on a real session-backed native Agent handle')
      const auditBefore = gate.auditLog().length
      const decision = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.2, confidence: 0.9 })
      assert.equal(decision.allowed, false, 'task precondition: routing must be denied at readiness 0.2')
      assert.equal(decision.holdForHuman, true, 'task precondition: denial must require human handoff')
      assert.ok(gate.auditLog().length > auditBefore, 'the real service call inside the task must append an audit record')
      const assembled = await ctx.systemPrompt.assemble({})
      const entry = assembledContext(assembled, STATUS_CONTEXT)
      assert.ok(entry && entry.text.includes('Safety gate status: hold'), 'assembled prompt context must reflect hold before the turn, got ' + JSON.stringify(entry && entry.text))
    },
    after: async (_agent, result) => {
      assert.ok(result.requests.length >= 1, 'real Agent turn must produce a model request')
      const text = requestText(result.requests[0])
      assert.ok(text.includes(GATE_PHRASE), 'gate context must be visible to the model in the real request')
      assert.ok(text.includes('Safety gate status: hold'), 'denied gate state must reach the model as hold, got: ' + text.slice(0, 1200))

      const runtimeMessages = runtimeContextEvents(result.events)
      assert.ok(runtimeMessages.length >= 1, 'host must materialize the gate context as a source.kind=runtime-context user message; event sources=' + JSON.stringify(userMessageEvents(result.events).map((e) => e.data && e.data.source && e.data.source.kind)))
      const holdSnapshot = runtimeMessages.find((e) =>
        Array.isArray(e.data.source.sections) &&
        e.data.source.sections.some((s) => s && s.name === STATUS_CONTEXT && typeof s.text === 'string' && s.text.includes('Safety gate status: hold')))
      assert.ok(holdSnapshot, 'runtime-context snapshot sections must carry the named gate section with hold status; sections=' + JSON.stringify(runtimeMessages.map((e) => e.data.source.sections)))
      assert.equal(holdSnapshot.data.source.form, 'snapshot', 'the gate context must be materialized as a runtime-context snapshot')
      assert.ok(textBlocks(holdSnapshot.data.content).join('\n').includes('Safety gate status: hold'), 'materialized runtime context body must carry the hold status text')

      const rawUserInputs = userMessageEvents(result.events).filter((e) => e.data && e.data.source && e.data.source.kind === 'user')
      assert.equal(rawUserInputs.length, 1, 'the task must contribute exactly one real user input; runtime context must not be counted as user text')
      assert.ok(textBlocks(rawUserInputs[0].data.content).join('\n').includes('headache'), 'the real user message body must be preserved')
    },
  })

  // ---- 回合 2：门控放行 → 同一段落必须翻转为 clear（不同真实状态驱动不同上下文） ----
  const allowed = await runTask({
    prompt: 'Patient reports a headache. Readiness is now satisfied; decide whether routing may proceed.',
    responses: ['Routing may proceed to diagnostic hypotheses.'],
    before: async () => {
      const decision = gate.transition({ from: 'information_collection', to: 'diagnostic_routing', readiness: 0.95, confidence: 0.95 })
      assert.equal(decision.allowed, true, 'task precondition: routing must be allowed at 0.95/0.95')
      assert.equal(decision.reason, 'gate_passed')
    },
    after: async (_agent, result) => {
      assert.ok(result.requests.length >= 1, 'real Agent turn must produce a model request')
      const text = requestText(result.requests[0])
      assert.ok(text.includes('Safety gate status: clear'), 'allowed gate state must reach the model as clear, got: ' + text.slice(0, 1200))
      assert.ok(!text.includes('Safety gate status: hold'), 'the previous hold status must not leak into the allowed turn context')
    },
  })

  // ---- 反馈/审计：真实回合中的服务调用必须累计且可追溯 ----
  const transitions = gate.auditLog().filter((e) => e.kind === 'transition')
  assert.ok(transitions.length >= 2, 'both real gate decisions in the tasks must appear in the audit log, got ' + transitions.length)
  assert.ok(transitions.some((e) => e.payload && e.payload.allowed === false), 'audit log must record the denied decision')
  assert.ok(transitions.some((e) => e.payload && e.payload.allowed === true), 'audit log must record the allowed decision')
  assert.ok(gate.status().lastDecision && gate.status().lastDecision.allowed === true, 'status must expose the last real gate decision after the tasks')

  // 两个回合都必须真实完成，且请求文本来自不同上下文状态。
  assert.ok(held.requests.length >= 1 && allowed.requests.length >= 1)
  assert.ok(held.events.some((e) => e.type === 'turn/end') && allowed.events.some((e) => e.type === 'turn/end'), 'each task must complete a real Agent turn')
}