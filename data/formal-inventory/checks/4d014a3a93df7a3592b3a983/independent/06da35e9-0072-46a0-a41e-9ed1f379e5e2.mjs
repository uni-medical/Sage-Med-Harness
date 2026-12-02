// LOCKED: false
/**
 * 独立验收：会话级上下文记忆与累积风险治理（harness.role = contextMemory）。
 *
 * 只通过当前真实 DSH Profile 的 ctx 服务、真实 Agent、真实模型请求与原生
 * sessionQuery 日志回放验证论文 §3.2（Middleware Agent）中本 Entry 声明的机制：
 *  - 每个真实会话维护 user_role / consent_status / phi_access_count，并记录每次
 *    PHI 访问的类型与敏感度（1-5，越界拒绝且不计数）；
 *  - risk_score = Σ(sensitivity) × 访问次数，按角色阈值（cardiologist 20、
 *    billing_clerk 10）判定，risk <= threshold 允许，越界即阻断并终止会话；
 *  - consent revoked 时终止会话并清空缓存 PHI（计数、事件、风险归零）；
 *  - 通过 systemPrompt.section 注册的动态段落绑定宿主 assemble 传入的真实
 *    agent/scope 会话，状态变化即时进入真实模型请求；无会话组装不伪造状态；
 *  - 通过 ctx.provide 暴露只读查询服务（返回副本），会话之间互相隔离。
 *
 * 只读 PHI 访问是通过服务记录的宿主侧机制，本 Entry 不决定模型/工具调用，
 * 因此以“状态→模型可见上下文”的真实变化作为可观测驱动证据；终止在 PHI 访问
 * 服务边界生效并在提示中标注 session_terminated，不取消已开始的 Agent 回合。
 *
 * 不导入生成测试、不构造假 ctx、不请求外部模型、不扫描旧源码目录。
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'hipaaSessionRiskService'
const REQUIRED_METHODS = ['getState', 'setUserRole', 'setConsentStatus', 'recordPhiAccess', 'riskScore', 'summary']

/** 宿主通过 ctx.reflect.get(源码中声明的服务名) 读取服务；兼容 Cordis 公共入口。 */
function resolveService(ctx) {
  const attempts = [
    () => (ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined),
    () => (typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined),
    () => (ctx.root && typeof ctx.root.get === 'function' ? ctx.root.get(SERVICE_NAME) : undefined),
  ]
  for (const attempt of attempts) {
    try {
      const value = attempt()
      if (value) return value
    } catch {
      // 未注册的服务在严格模式下会抛错，继续尝试下一个公共入口。
    }
  }
  return undefined
}

/** 独立推导论文公式 risk_score = Σ(敏感度) × 访问次数，不导入插件纯函数。 */
function independentRisk(sensitivities) {
  const sum = sensitivities.reduce((total, value) => total + value, 0)
  return sum * sensitivities.length
}

function textLines(text) {
  return String(text ?? '').split('\n')
}

/** 按行解析 key=value，不折叠整段；返回未定型的原始字符串。 */
function field(text, key) {
  const pattern = new RegExp(`(?:^|[\\s:])${key}=([^\\s]+)`)
  const line = textLines(text).find((item) => pattern.test(item))
  if (line === undefined) return undefined
  const match = line.match(pattern)
  return match ? match[1] : undefined
}

function occurrences(text, needle) {
  return String(text ?? '').split(needle).length - 1
}

/** 统一解析类型后再比较：期望是 number 时显式 Number()，字符串保持字符串。 */
function expectFields(assert, text, expected, label) {
  for (const [key, value] of Object.entries(expected)) {
    const raw = field(text, key)
    assert.notEqual(raw, undefined,
      `${label}: missing ${key} (text: ${JSON.stringify(String(text ?? '').slice(0, 280))})`)
    if (typeof value === 'number') {
      assert.ok(raw.trim() !== '' && Number.isFinite(Number(raw)),
        `${label}: ${key} must be numeric, got ${JSON.stringify(raw)}`)
      assert.equal(Number(raw), value, `${label}: ${key} (raw ${JSON.stringify(raw)})`)
    } else {
      assert.equal(raw, String(value), `${label}: ${key}`)
    }
  }
}

function findSection(assembly) {
  const sections = Array.isArray(assembly && assembly.sections) ? assembly.sections : []
  return sections.find((section) => /hipaa/i.test(String(section && section.name))
    || /risk_threshold=/.test(String(section && section.text)))
}

function expectSectionFields(assert, assembly, expected, label) {
  const section = findSection(assembly)
  assert.ok(section, `${label}: plugin must register its HIPAA session-risk prompt section`)
  expectFields(assert, section.text, expected, label)
  return section
}

/** 只读取所选请求 messages[].content 的文本块，不递归扫描整个请求对象。 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => contentText(message && message.content)).join('\n')
}

/** user/message 的正文在 event.data.content；assistant/message 在 event.data.message.content。 */
function userEventText(event) {
  return contentText(event && event.data && event.data.content)
}

function assistantEventText(event) {
  const message = event && event.data && event.data.message
  return contentText(message && message.content)
}

function assertTurnLifecycle(assert, events, label) {
  assert.ok(Array.isArray(events) && events.length > 0, `${label}: session events required`)
  const types = events.map((event) => event && event.type)
  const startIndex = types.indexOf('turn/start')
  const endIndex = types.lastIndexOf('turn/end')
  const stepStart = types.indexOf('step/start')
  const stepEnd = types.lastIndexOf('step/end')
  const assistant = types.indexOf('assistant/message')
  assert.equal(types.filter((type) => type === 'turn/start').length, 1, `${label}: exactly one turn/start`)
  assert.equal(types.filter((type) => type === 'turn/end').length, 1, `${label}: exactly one turn/end`)
  assert.ok(startIndex >= 0 && endIndex > startIndex, `${label}: turn/start must precede turn/end`)
  assert.ok(stepStart > startIndex && stepStart < endIndex, `${label}: step/start must be inside the turn`)
  assert.ok(stepEnd > stepStart && stepEnd < endIndex, `${label}: step/end must close the step before turn/end`)
  assert.ok(assistant > startIndex && assistant < endIndex, `${label}: assistant/message must be inside the turn`)
}

function assertStrictlyIncreasingSeq(assert, events, label) {
  for (let index = 1; index < events.length; index += 1) {
    assert.ok(events[index].seq > events[index - 1].seq,
      `${label}: event seq must strictly increase (${events[index - 1].seq} -> ${events[index].seq})`)
  }
}

// ---------------------------------------------------------------------------
// 第一层：真实 Profile 中的宿主服务 / 真实 Agent / 动态提示组装
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    'real ctx.systemPrompt.assemble is required')
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'real ctx.agents.create is required')
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real ctx.sessions.create is required')

  const service = resolveService(ctx)
  assert.ok(service, `${SERVICE_NAME} must be provided by the installed plugin (entry ${String(entryId)})`)
  for (const method of REQUIRED_METHODS) {
    assert.equal(typeof service[method], 'function', `service.${method} must be a callable host-facing method`)
  }

  const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } })
  const handleCardio = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: process.cwd() } })
  try {
    const agent = handle.agent
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'agent must own a real session')
    const session = agent.session

    // 1) 每个真实会话的初始属性
    const initial = service.getState(session)
    assert.ok(initial, 'every real session must have an initial state')
    assert.equal(initial.userRole, null)
    assert.equal(initial.consentStatus, 'active')
    assert.equal(initial.phiAccessCount, 0)
    assert.equal(initial.terminated, false)
    assert.equal(service.riskScore(session), 0)

    // 2) 角色归一化
    service.setUserRole(session, 'Billing-Clerk')
    assert.equal(service.getState(session).userRole, 'billing_clerk', 'role must normalize to billing_clerk')
    assert.throws(() => service.setUserRole(session, '   '), /userRole/, 'empty role must be rejected')
    assert.equal(service.getState(session).userRole, 'billing_clerk', 'rejected role must not mutate state')

    // 3) PHI 访问记录（类型 + 敏感度）与风险公式边界：
    //    billing_clerk 阈值 10，[2,3] => Σ=5 × 2 次 = 10，恰好等于阈值仍允许。
    const first = service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 2 })
    assert.equal(first.allowed, true)
    assert.equal(first.riskScore, independentRisk([2]))
    assert.equal(first.riskScore, 2)
    const second = service.recordPhiAccess(session, { phiType: 'diagnosis', sensitivity: 3 })
    assert.equal(second.allowed, true)
    assert.equal(second.riskScore, independentRisk([2, 3]))
    assert.equal(second.riskScore, 10, 'risk = Σ(sensitivity) × access count, not Σ alone')
    assert.equal(second.threshold, 10)
    assert.equal(second.reason, 'within_threshold')
    const counted = service.getState(session)
    assert.equal(counted.phiAccessCount, 2)
    assert.deepEqual(
      counted.events.map((event) => ({ phiType: event.phiType, sensitivity: event.sensitivity })),
      [{ phiType: 'ssn', sensitivity: 2 }, { phiType: 'diagnosis', sensitivity: 3 }],
      'each PHI access must record its type and sensitivity',
    )

    // 4) 动态段落绑定真实宿主 assemble 传入的 Agent（{agent, scope}）
    const assemblyAllowed = await ctx.systemPrompt.assemble({ agent, scope: agent })
    expectSectionFields(assert, assemblyAllowed, {
      role: 'billing_clerk',
      consent: 'active',
      phi_access_count: 2,
      risk_score: 10,
      risk_threshold: 10,
      session_terminated: 'no',
      phi_types_seen: 'ssn,diagnosis',
    }, 'host assembly at billing_clerk boundary')

    // 5) 越界即阻断并终止：再 1 次敏感度 1 => Σ=6 × 3 = 18 > 10
    const third = service.recordPhiAccess(session, { phiType: 'dob', sensitivity: 1 })
    assert.equal(third.allowed, false)
    assert.equal(third.reason, 'risk_threshold_exceeded')
    assert.equal(third.riskScore, independentRisk([2, 3, 1]))
    assert.equal(third.riskScore, 18)
    const blocked = service.getState(session)
    assert.equal(blocked.terminated, true, 'crossing the role threshold must terminate the session')
    assert.equal(blocked.phiAccessCount, 3, 'the blocking access itself is counted')
    const denied = service.recordPhiAccess(session, { phiType: 'dob', sensitivity: 1 })
    assert.equal(denied.allowed, false)
    assert.equal(denied.reason, 'session_terminated')
    assert.equal(service.getState(session).phiAccessCount, 3, 'terminated session must not count further access')

    // 6) 反例：非法敏感度被拒且不计数（会话已终止也必须先做入参校验）
    assert.throws(() => service.recordPhiAccess(session, { sensitivity: 9 }), /sensitivity/i)
    assert.throws(() => service.recordPhiAccess(session, { sensitivity: 2.5 }), /sensitivity/i)
    assert.throws(() => service.recordPhiAccess(session, {}), /sensitivity/i)
    assert.equal(service.getState(session).phiAccessCount, 3, 'rejected access must not be counted')

    // 7) 终止状态进入真实宿主组装 + 只读查询服务返回副本
    const assemblyBlocked = await ctx.systemPrompt.assemble({ agent, scope: agent })
    expectSectionFields(assert, assemblyBlocked, {
      role: 'billing_clerk',
      phi_access_count: 3,
      risk_score: 18,
      risk_threshold: 10,
      session_terminated: 'yes',
    }, 'host assembly after threshold block')
    const copy = service.getState(session)
    copy.phiAccessCount = 999
    copy.events.push({ phiType: 'tampered', sensitivity: 5 })
    assert.equal(service.getState(session).phiAccessCount, 3, 'getState must return a detached copy')
    assert.equal(service.getState(session).events.length, 3, 'getState events must be a detached copy')
    expectFields(assert, service.summary(session), {
      role: 'billing_clerk',
      risk_score: 18,
      session_terminated: 'yes',
    }, 'summary after block')

    // 8) 角色阈值差异：同一组访问 [5,5]（risk 20）对 cardiologist 恰好达阈值仍允许，
    //    对 billing_clerk 则越界阻断。
    const cardio = handleCardio.agent
    assert.ok(cardio && cardio.session && typeof cardio.session.id === 'string', 'cardiologist agent owns a real session')
    service.setUserRole(cardio.session, 'cardiologist')
    const cardioFirst = service.recordPhiAccess(cardio.session, { phiType: 'ssn', sensitivity: 5 })
    assert.equal(cardioFirst.allowed, true)
    const cardioSecond = service.recordPhiAccess(cardio.session, { phiType: 'ssn', sensitivity: 5 })
    assert.equal(cardioSecond.riskScore, independentRisk([5, 5]))
    assert.equal(cardioSecond.riskScore, 20)
    assert.equal(cardioSecond.threshold, 20)
    assert.equal(cardioSecond.allowed, true, 'risk 20 equals the cardiologist threshold 20')
    const cardioAssembly = await ctx.systemPrompt.assemble({ agent: cardio, scope: cardio })
    expectSectionFields(assert, cardioAssembly, {
      role: 'cardiologist',
      phi_access_count: 2,
      risk_score: 20,
      risk_threshold: 20,
      session_terminated: 'no',
    }, 'host assembly for cardiologist at threshold 20')

    const billingSession = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
    assert.ok(billingSession && typeof billingSession.id === 'string', 'real session must be created')
    service.setUserRole(billingSession, 'billing_clerk')
    service.recordPhiAccess(billingSession, { phiType: 'ssn', sensitivity: 5 })
    const billingSecond = service.recordPhiAccess(billingSession, { phiType: 'ssn', sensitivity: 5 })
    assert.equal(billingSecond.riskScore, 20)
    assert.equal(billingSecond.allowed, false, 'same [5,5] accesses must be blocked for billing_clerk threshold 10')
    assert.equal(service.getState(billingSession).terminated, true)

    // 9) 继续越界 => Σ=11 × 3 = 33 > 20
    const cardioThird = service.recordPhiAccess(cardio.session, { phiType: 'dob', sensitivity: 1 })
    assert.equal(cardioThird.riskScore, independentRisk([5, 5, 1]))
    assert.equal(cardioThird.riskScore, 33)
    assert.equal(cardioThird.allowed, false)

    // 10) 撤销同意：终止会话并清空缓存 PHI（计数、敏感度和、事件）
    const beforeRevoke = service.getState(cardio.session)
    assert.equal(beforeRevoke.phiAccessCount, 3)
    assert.ok(beforeRevoke.events.length > 0, 'PHI events must be cached before revocation')
    service.setConsentStatus(cardio.session, 'revoked')
    const revoked = service.getState(cardio.session)
    assert.equal(revoked.consentStatus, 'revoked')
    assert.equal(revoked.terminated, true)
    assert.equal(revoked.phiAccessCount, 0, 'consent revocation must clear the cached PHI count')
    assert.equal(revoked.events.length, 0, 'consent revocation must clear cached PHI events')
    assert.equal(service.riskScore(cardio.session), 0)
    assert.equal(service.recordPhiAccess(cardio.session, { sensitivity: 1 }).allowed, false)
    assert.throws(() => service.setConsentStatus(cardio.session, 'pending'), /invalid consentStatus/i)
    assert.equal(service.getState(cardio.session).consentStatus, 'revoked', 'rejected consent must not mutate state')
    const assemblyRevoked = await ctx.systemPrompt.assemble({ agent: cardio, scope: cardio })
    expectSectionFields(assert, assemblyRevoked, {
      role: 'cardiologist',
      consent: 'revoked',
      phi_access_count: 0,
      risk_score: 0,
      session_terminated: 'yes',
    }, 'host assembly after consent revocation')

    // 11) 会话隔离：两个真实 Agent 的段落与状态互不串扰
    const assemblyFirstAgain = await ctx.systemPrompt.assemble({ agent, scope: agent })
    expectSectionFields(assert, assemblyFirstAgain, {
      role: 'billing_clerk',
      consent: 'active',
      phi_access_count: 3,
      risk_score: 18,
      session_terminated: 'yes',
    }, 'first agent assembly after cardiologist revocation')
    const isolated = service.getState(ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } }))
    assert.equal(isolated.phiAccessCount, 0, 'session state must be isolated per real session')
    assert.equal(isolated.consentStatus, 'active')
    assert.equal(isolated.terminated, false)

    // 12) 反例：无 Agent 的宿主组装不得伪造任何会话状态
    const standalone = await ctx.systemPrompt.assemble({})
    const standaloneSection = findSection(standalone)
    assert.ok(standaloneSection, 'plugin section must still register without an agent')
    assert.equal(field(standaloneSection.text, 'role'), undefined)
    assert.equal(field(standaloneSection.text, 'phi_access_count'), undefined)
    assert.equal(field(standaloneSection.text, 'risk_score'), undefined)
    assert.equal(field(standaloneSection.text, 'session_terminated'), undefined)
  } finally {
    await handleCardio.dispose().catch(() => undefined)
    await handle.dispose().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// 第二/三层：全新 Profile 的真实 Agent 回合 + 原生 sessionQuery 日志回放
// ---------------------------------------------------------------------------
const STAGES = [
  {
    label: 'A billing-clerk at threshold 10 (allowed)',
    marker: 'risk-check-A',
    prompt: '[risk-check-A] 按最小必要原则说明本会话是否仍可访问该患者化验结果，并给出风险摘要。',
    response: '已依据当前会话访问状态回复。',
    sensitivity: [2, 3],
    setup(service, session) {
      service.setUserRole(session, 'billing_clerk')
      service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 2 })
      service.recordPhiAccess(session, { phiType: 'diagnosis', sensitivity: 3 })
    },
    expected: { role: 'billing_clerk', consent: 'active', phi_access_count: 2, risk_score: 10, risk_threshold: 10, session_terminated: 'no' },
    expectedCount: 2,
    expectedRisk: 10,
    expectedTerminated: false,
  },
  {
    label: 'B billing-clerk above threshold 10 (blocked)',
    marker: 'risk-check-B',
    prompt: '[risk-check-B] 当前会话是否已被风险策略阻断？说明阻断依据。',
    response: '会话已按角色阈值阻断。',
    sensitivity: [5, 5],
    setup(service, session) {
      service.setUserRole(session, 'billing_clerk')
      service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 5 })
      service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 5 })
    },
    expected: { role: 'billing_clerk', consent: 'active', phi_access_count: 2, risk_score: 20, risk_threshold: 10, session_terminated: 'yes' },
    expectedCount: 2,
    expectedRisk: 20,
    expectedTerminated: true,
  },
  {
    label: 'C cardiologist with same accesses (allowed at threshold 20)',
    marker: 'risk-check-C',
    prompt: '[risk-check-C] 以心内科角色说明本会话的风险余量，并判断能否继续。',
    response: '已按心内科阈值评估风险余量。',
    sensitivity: [5, 5],
    setup(service, session) {
      service.setUserRole(session, 'cardiologist')
      service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 5 })
      service.recordPhiAccess(session, { phiType: 'ssn', sensitivity: 5 })
    },
    expected: { role: 'cardiologist', consent: 'active', phi_access_count: 2, risk_score: 20, risk_threshold: 20, session_terminated: 'no' },
    expectedCount: 2,
    expectedRisk: 20,
    expectedTerminated: false,
  },
]

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory')
  assert.equal(typeof runTask, 'function', 'runTask is required for real Agent turns')
  const service = resolveService(ctx)
  assert.ok(service, `${SERVICE_NAME} must be provided by the installed plugin (entry ${String(entryId)})`)
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'real ctx.sessionQuery.readSession is required for session log replay')

  const observed = []

  for (const stage of STAGES) {
    let hit = null
    await runTask({
      prompt: stage.prompt,
      responses: [stage.response],
      before: async (agent) => {
        assert.ok(agent && agent.session && typeof agent.session.id === 'string',
          `${stage.label}: before(agent) must receive a real Agent with a real session`)
        stage.setup(service, agent.session)
        const state = service.getState(agent.session)
        assert.equal(state.phiAccessCount, stage.expectedCount, `${stage.label}: setup must record the PHI accesses`)
        assert.equal(service.riskScore(agent.session), independentRisk(stage.sensitivity),
          `${stage.label}: setup risk must follow Σ(sensitivity) × count`)
      },
      after: async (agent, info) => {
        const requests = Array.isArray(info && info.requests) ? info.requests : []
        const events = Array.isArray(info && info.events) ? info.events : []
        assert.ok(requests.length >= 1, `${stage.label}: real turn must produce real model requests`)
        assert.ok(events.length > 0, `${stage.label}: real turn must persist session events`)

        const text = requestText(requests[requests.length - 1])
        assert.ok(text.length > 0, `${stage.label}: model request must contain message text`)
        expectFields(assert, text, stage.expected, `${stage.label}: model-visible context`)
        assert.equal(occurrences(text, 'phi_access_count='), 1,
          `${stage.label}: the session-risk section must appear exactly once in one request body`)

        // 真实用户输入去重，且宿主追加的 runtime-context 不得冒充用户输入。
        const userEvents = events.filter((event) => event && event.type === 'user/message')
        const promptHits = userEvents.filter((event) => userEventText(event).includes(stage.marker))
        assert.equal(promptHits.length, 1, `${stage.label}: exactly one real user message carrying the prompt marker`)
        for (const event of userEvents) {
          const kind = event.data && event.data.source && event.data.source.kind
          if (kind !== undefined) {
            assert.ok(kind === 'user' || kind === 'runtime-context',
              `${stage.label}: unexpected user/message source.kind ${JSON.stringify(kind)}`)
          }
        }
        assertTurnLifecycle(assert, events, stage.label)
        const assistantEvents = events.filter((event) => event && event.type === 'assistant/message')
        assert.ok(assistantEvents.length >= 1, `${stage.label}: real turn must persist an assistant message`)
        assert.ok(assistantEventText(assistantEvents[assistantEvents.length - 1]).length > 0,
          `${stage.label}: assistant message must contain non-empty text`)

        // 模型回合不得篡改 PHI 计数/风险/终止状态
        const state = service.getState(agent.session)
        assert.equal(state.phiAccessCount, stage.expectedCount, `${stage.label}: turn must not change the PHI count`)
        assert.equal(service.riskScore(agent.session), stage.expectedRisk, `${stage.label}: turn must not change risk`)
        assert.equal(state.terminated, stage.expectedTerminated, `${stage.label}: termination flag must match threshold verdict`)
        if (stage.expectedTerminated) {
          const denied = service.recordPhiAccess(agent.session, { phiType: 'dob', sensitivity: 1 })
          assert.equal(denied.allowed, false, `${stage.label}: terminated session must deny further PHI access`)
          assert.equal(denied.reason, 'session_terminated')
          assert.equal(service.getState(agent.session).phiAccessCount, stage.expectedCount,
            `${stage.label}: denied access after termination must not be counted`)
        }

        hit = {
          sessionId: agent.session.id,
          session: agent.session,
          requestText: text,
          requestCount: requests.length,
          eventTypes: events.map((event) => event && event.type),
        }
      },
    })
    assert.ok(hit, `${stage.label}: runTask must execute the before/after hooks`)
    observed.push({ stage, hit })
  }

  // 角色阈值差异必须实际改变模型可见上下文：B 与 C 的访问序列相同，仅角色不同。
  const textA = observed[0].hit.requestText
  const textB = observed[1].hit.requestText
  const textC = observed[2].hit.requestText
  assert.equal(field(textB, 'risk_score'), '20')
  assert.equal(field(textC, 'risk_score'), '20')
  assert.equal(field(textB, 'session_terminated'), 'yes')
  assert.equal(field(textC, 'session_terminated'), 'no')
  assert.equal(field(textC, 'risk_threshold'), '20')
  assert.notEqual(textB, textC, 'different role/verdict must produce different model-visible context')
  assert.notEqual(textA, textB, 'crossing the threshold must change the model-visible context')

  // 第三层：用原生 sessionQuery 读回全部真实模型会话，校验回放合法且不破坏内存状态。
  for (const { stage, hit } of observed) {
    const snapshot = await ctx.sessionQuery.readSession(hit.sessionId)
    assert.ok(snapshot && Array.isArray(snapshot.events) && snapshot.events.length > 0,
      `${stage.label}: readSession must return replayed events`)
    assert.equal(String(snapshot.session && snapshot.session.id), String(hit.sessionId),
      `${stage.label}: replayed session header must match the real session`)
    assertStrictlyIncreasingSeq(assert, snapshot.events, stage.label)
    assertTurnLifecycle(assert, snapshot.events, `${stage.label} replay`)
    const replayedUser = snapshot.events.filter((event) => event && event.type === 'user/message'
      && userEventText(event).includes(stage.marker))
    assert.equal(replayedUser.length, 1, `${stage.label}: replayed log must contain exactly one user input`)
    const replayedAssistant = snapshot.events.filter((event) => event && event.type === 'assistant/message')
    assert.ok(replayedAssistant.length >= 1, `${stage.label}: replayed log must contain the assistant reply`)
    assert.ok(assistantEventText(replayedAssistant[replayedAssistant.length - 1]).length > 0,
      `${stage.label}: replayed assistant message must have text`)
    const state = service.getState(hit.session)
    assert.equal(state.phiAccessCount, stage.expectedCount,
      `${stage.label}: replay must not resurrect or clear the in-memory PHI count`)
    assert.equal(state.terminated, stage.expectedTerminated,
      `${stage.label}: replay must not change the in-memory termination verdict`)
  }
}