// LOCKED: false
/**
 * 独立验收：认知偏差多角色讨论编排扩展（orchestration，保留原生 Agent）。
 *
 * 论文依据：Ke et al., J Med Internet Res 2024;26:e59439 用 3/4/4-C 框架编排
 * initial → critique → expert-or-bias → summary → reconsider，第 5 个角色无法有效参与，
 * 因此上限 4 个角色；4-C 的第四角色由 Senior Doctor 显式检查认知偏差。
 *
 * 本 Entry 声明为扩展：注册角色表、确定性 planDiscussion、nextSpeaker、带前缀的
 * buildRolePrompt、summarizeTranscript、validatePlan，并通过 ctx.provide 暴露服务与
 * systemPrompt 协议段。检查因此验证：(1) 已安装插件在真实 ctx 中提供该服务；
 * (2) 服务对输入变化产生可断言的状态差异与上限/非法输入拒绝；(3) 协议段与角色提示
 * 真实进入真实 Agent 回合的模型上下文；(4) 规划驱动的 5 个真实回合事件被真实摘要器
 * 一致汇总。该 Entry 未声明替换 ReAct/AgentFactory，因此只按扩展验收，不伪造循环替换。
 */
const SERVICE = 'cognitiveBiasOrchestrator'
const PROTOCOL_SECTION = 'cognitiveBiasOrchestrator.protocol'
const CAP_TEXT = /(at most|maximum|max)[^.\n]{0,30}4/i

const PHASES = ['initial', 'critique', 'expertise-or-bias', 'summary', 'reconsider']
const INITIAL = 'initial-diagnostician'
const DEVIL = 'devil-advocate'
const EXPERT = 'expert'
const SENIOR = 'senior-doctor'
const RECORDER = 'recorder'
const ALL_ROLES = [INITIAL, DEVIL, EXPERT, SENIOR, RECORDER]

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    .map((block) => block.text)
    .join('\n')
}

/** 只读取所选请求 messages[].content 中的文本块；不递归整个请求对象。 */
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => textOfContent(message && message.content)).filter((text) => text.length > 0).join('\n')
}

/** assistant/message 的正文在 event.data.message.content，不是 event.data.content。 */
function assistantText(event) {
  const message = event && event.data && event.data.message
  return textOfContent(message && message.content)
}

function liveService(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'real DSH context required')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH reflection layer required')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', `installed plugin must provide ${SERVICE} through ctx.provide`)
  assert.equal(typeof service.planDiscussion, 'function', 'planDiscussion must be exposed on the live service')
  assert.equal(typeof service.buildRolePrompt, 'function', 'buildRolePrompt must be exposed on the live service')
  assert.equal(typeof service.validatePlan, 'function', 'validatePlan must be exposed on the live service')
  return service
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(typeof entryId, 'string', 'entryId must identify the installed entry')
  assert.equal(typeof role, 'string', 'role must name the registered capability role')

  // 阶段 1：真实服务与角色注册表。
  const service = liveService(ctx, assert)
  const roles = service.listRoles()
  assert.equal(roles.length, 5, 'paper frameworks need the five registered roles')
  assert.deepEqual(roles.map((r) => r.id).sort(), [...ALL_ROLES].sort())
  assert.equal(roles.filter((r) => r.id === SENIOR)[0].duty.includes('premature closure'), true, 'senior doctor duty must counter premature closure')
  assert.equal(roles.filter((r) => r.id === DEVIL)[0].duty.includes('alternative'), true, 'devil advocate duty must argue alternatives')
  assert.equal(roles.filter((r) => r.id === RECORDER)[0].duty.includes('differential'), true, 'recorder duty must summarize the differential')

  // 阶段 2：3/4/4-C 规划实际改变阶段与角色分配。
  const plan4c = service.planDiscussion({ framework: '4-C' })
  assert.equal(plan4c.framework, '4-C')
  assert.deepEqual(plan4c.phases.map((p) => p.phase), PHASES)
  assert.deepEqual(plan4c.phases.map((p) => p.speaker), [INITIAL, DEVIL, SENIOR, RECORDER, INITIAL])
  assert.deepEqual([...plan4c.roles].sort(), [INITIAL, DEVIL, SENIOR, RECORDER].sort())
  assert.equal(service.validatePlan(plan4c).ok, true, 'the 4-C plan must validate')

  const plan4 = service.planDiscussion({ framework: '4' })
  const plan3 = service.planDiscussion({ framework: '3' })
  assert.equal(plan4.phases[2].speaker, EXPERT)
  assert.equal(plan3.phases[2].speaker, DEVIL)
  assert.equal(plan4.roles.length, 4)
  assert.equal(plan3.roles.length, 3)
  assert.notEqual(plan4c.phases[2].speaker, plan4.phases[2].speaker)
  assert.notEqual(plan3.phases[2].speaker, plan4c.phases[2].speaker)
  assert.deepEqual(plan3.phases.map((p) => p.phase), PHASES)

  // 阶段 3：上限与非法输入必须被拒绝（第 5 个角色原文无法有效参与）。
  const fiveCheck = service.validatePlan({ roles: [INITIAL, DEVIL, EXPERT, SENIOR, RECORDER], phases: plan4c.phases })
  assert.equal(fiveCheck.ok, false, 'five speaking roles must be rejected')
  assert.ok(Array.isArray(fiveCheck.errors) && fiveCheck.errors.length > 0, 'the cap violation must carry error details')
  assert.equal(service.validatePlan({ roles: [INITIAL, RECORDER], phases: plan4c.phases }).ok, false, 'two roles must be rejected')
  assert.equal(service.validatePlan({ ...plan4c, roles: [INITIAL, INITIAL, RECORDER] }).ok, false, 'duplicate roles must be rejected')
  assert.throws(() => service.planDiscussion({ framework: '5' }), RangeError, 'unknown framework must be rejected')

  assert.equal(service.nextSpeaker(plan4c, 0), INITIAL)
  assert.equal(service.nextSpeaker(plan4c, 2), SENIOR)
  assert.equal(service.nextSpeaker(plan4c, 4), INITIAL)
  assert.equal(service.nextSpeaker(plan4c, 5), null, 'the plan must terminate after five phases')
  assert.throws(() => service.nextSpeaker(plan4c, -1), RangeError)
  assert.throws(() => service.nextSpeaker(null, 0), TypeError)

  // 阶段 4：角色提示带唯一前缀、区分论文方法与本任务改编，并接受/校验病例输入。
  const seniorPrompt = service.buildRolePrompt(SENIOR, { caseSummary: '62 岁，活动后气促、咳嗽，使用 infliximab' })
  assert.ok(seniorPrompt.includes(`[${SERVICE}]`), 'role prompt must carry the plugin prefix')
  assert.ok(seniorPrompt.includes('Senior Doctor'))
  assert.ok(seniorPrompt.includes('premature closure'))
  assert.ok(seniorPrompt.includes('not a reproduction'), 'role prompt must label itself as an adaptation')
  assert.ok(seniorPrompt.includes('Case material: 62 岁'), 'case summary must be appended when supplied')
  const barePrompt = service.buildRolePrompt(DEVIL)
  assert.ok(!barePrompt.includes('Case material'), 'case summary must be absent when omitted')
  assert.ok(barePrompt.includes("devil's advocate"))
  assert.throws(() => service.buildRolePrompt('nobody'), RangeError)
  assert.throws(() => service.buildRolePrompt(DEVIL, { caseSummary: '   ' }), TypeError)

  // 阶段 5：摘要器对真实形态的发言记录产生确定性状态变化。
  const summary = service.summarizeTranscript([
    { role: INITIAL, text: 'abcd' },
    { role: DEVIL, text: 'ef' },
    { role: INITIAL, text: 'gh' },
  ])
  assert.equal(summary.turns, 3)
  assert.deepEqual(summary.speakers, [INITIAL, DEVIL])
  assert.ok(summary.silentRoles.includes(RECORDER))
  assert.ok(!summary.silentRoles.includes(DEVIL))
  assert.throws(() => service.summarizeTranscript([{ role: 'ghost', text: 'x' }]), RangeError)
  assert.throws(() => service.summarizeTranscript([{ role: INITIAL, text: '' }]), TypeError)

  // 阶段 6：协议段注册进真实 systemPrompt，异步 assemble 必须 await。
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service required')
  const assembled = await ctx.systemPrompt.assemble({})
  const section = Array.isArray(assembled.sections) ? assembled.sections.find((s) => s.name === PROTOCOL_SECTION) : undefined
  assert.ok(section, `protocol section ${PROTOCOL_SECTION} must be registered`)
  assert.equal(typeof section.text, 'string')
  assert.match(section.text, /protocol/i)
  assert.match(section.text, CAP_TEXT, 'the protocol must state the 4-agent cap')
  assert.match(section.text, /Ke et al\./, 'protocol must attribute the adapted paper method')

  return { ok: true, entryId, role, service: SERVICE, phaseCount: plan4c.phases.length, roleCount: plan4c.roles.length }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(typeof entryId, 'string', 'entryId must identify the installed entry')
  assert.equal(typeof role, 'string', 'role must name the registered capability role')
  assert.equal(typeof runTask, 'function', 'runTask must drive a real Agent turn')

  // 阶段 1：真实服务生成规划与角色提示，真实 systemPrompt 提供协议段文本。
  const service = liveService(ctx, assert)
  const plan = service.planDiscussion({ framework: '4-C' })
  assert.equal(plan.phases.length, 5)
  assert.equal(plan.phases[2].speaker, SENIOR, '4-C middle phase must be the bias-aware senior doctor')
  const caseSummary = '62 岁女性，活动后气促与咳嗽，因类风湿关节炎长期使用 infliximab；初诊团队考虑心力衰竭。'
  const rolePrompts = plan.phases.map((phase) => {
    const prompt = service.buildRolePrompt(phase.speaker, { caseSummary })
    assert.ok(prompt.length > 100, `role prompt for ${phase.speaker} must contain the role instruction`)
    return prompt
  })
  assert.ok(rolePrompts[2].includes('Senior Doctor'))
  assert.ok(rolePrompts[3].includes('Recorder'))
  const assembled = await ctx.systemPrompt.assemble({})
  const protocol = Array.isArray(assembled.sections) ? assembled.sections.find((s) => s.name === PROTOCOL_SECTION) : undefined
  assert.ok(protocol && typeof protocol.text === 'string', 'plugin protocol section must be registered')
  assert.match(protocol.text, CAP_TEXT)

  const responses = [
    '初始诊断：心力衰竭，依据是呼吸困难、咳嗽与双下肢水肿，先按心衰处理。',
    '质疑：患者长期使用 infliximab，免疫抑制背景下的感染未排除；心力衰竭不能解释全部表现，应优先考虑感染性鉴别诊断。',
    '资深医生：初始诊断存在锚定偏差与过早闭合；病程中被忽略的免疫抑制与慢性消耗线索支持播散性感染，需要重新开放鉴别诊断。',
    '记录员：排序鉴别诊断：1. 播散性结核；2. 心力衰竭。关键学习点：免疫抑制病史与初始锚定偏差。',
    '修正诊断：最可能是播散性结核，备选心力衰竭；需补充相应检查确认。',
  ]

  // 阶段 2：按真实服务生成的规划驱动 5 个真实 Agent 回合。
  // 每个回合只接收对应阶段的角色提示；文本回复会结束本回合，所以必须逐阶段驱动。
  const turns = []
  for (let index = 0; index < plan.phases.length; index += 1) {
    const phase = plan.phases[index]
    const rolePrompt = rolePrompts[index]
    const prompt = [
      `临床病例：${caseSummary}`,
      `本回合你只作为该阶段角色发言：${phase.phase}。`,
      rolePrompt,
    ].join('\n')
    let beforeSawAgent = false
    const result = await runTask({
      prompt,
      responses: [responses[index]],
      before(agent) {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'runTask must hand a real Agent to before()')
        assert.equal(service.listRoles().length, 5, 'live role registry must be available during the real turn')
        beforeSawAgent = true
      },
      after(agent, turn) {
        assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'after() must receive the real Agent')
        const requests = Array.isArray(turn && turn.requests) ? turn.requests : []
        const events = Array.isArray(turn && turn.events) ? turn.events : []
        assert.ok(requests.length >= 1, `phase ${phase.phase} must produce a model request`)
        const text = requestText(requests[0])
        assert.ok(text.includes(protocol.text), `registered protocol section must reach the ${phase.phase} request`)
        assert.match(text, CAP_TEXT, 'the 4-agent cap must be visible to the model')
        assert.ok(text.includes(rolePrompt), `plugin-generated role prompt must reach the ${phase.phase} request`)
        const assistantEvents = events.filter((event) => event && event.type === 'assistant/message')
        assert.equal(assistantEvents.length, 1, `phase ${phase.phase} must persist exactly one assistant message`)
        assert.ok(assistantText(assistantEvents[0]).includes(responses[index]), `phase ${phase.phase} assistant text must persist`)
      },
    })
    assert.equal(beforeSawAgent, true)
    const assistantEvents = result.events.filter((event) => event && event.type === 'assistant/message')
    assert.equal(assistantEvents.length, 1)
    turns.push({ phase, role: phase.speaker, text: assistantText(assistantEvents[0]), requests: result.requests })
  }

  // 阶段 3：真实回合事件驱动真实摘要器，且 4-C 的 expert 必须沉默。
  assert.equal(turns.length, 5)
  const summary = service.summarizeTranscript(turns.map((turn) => ({ role: turn.role, text: turn.text })))
  assert.equal(summary.turns, 5)
  assert.deepEqual(summary.speakers, [INITIAL, DEVIL, SENIOR, RECORDER])
  assert.ok(summary.silentRoles.includes(EXPERT), 'the 4-C plan must leave the expert role silent')
  assert.ok(!summary.silentRoles.includes(SENIOR))

  // 阶段 4：同一真实服务的输入变化与上限反例，避免只验证单一框架。
  const three = service.planDiscussion({ framework: '3' })
  assert.equal(three.phases[2].speaker, DEVIL)
  assert.ok(!three.roles.includes(SENIOR))
  const four = service.planDiscussion({ framework: '4' })
  assert.equal(four.phases[2].speaker, EXPERT)
  assert.equal(service.validatePlan({ ...plan, roles: [...plan.roles, EXPERT] }).ok, false, 'a fifth role must not validate')
  assert.equal(service.nextSpeaker(plan, 5), null)

  return {
    ok: true,
    entryId,
    role,
    turns: turns.map((turn) => `${turn.phase}:${turn.role}`),
    modelRequests: turns.reduce((total, turn) => total + turn.requests.length, 0),
  }
}