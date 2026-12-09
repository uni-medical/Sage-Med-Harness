// LOCKED: false
/**
 * 独立验收：Virtual Biotech 分层编排（角色 orchestration）。
 *
 * 论文依据（Figure 1C / Extended Methods "Virtual Biotech Orchestration"）：
 *   intake -> 并行(意图澄清 || Chief-of-Staff 简报) -> 任务分解并按领域路由
 *   -> 并行/串行调度子智能体并记录跨部门信息流 -> 科学评审
 *   -> 有缺口则携带评审反馈重新委派（有界迭代），否则综合 -> 终止。
 *   编排者只路由与综合，不直接执行数据工具。
 *
 * 本 Entry 声明的是“扩展原生 Agent”的编排服务：注册真实服务 + 通过
 * ctx.systemPrompt.section 把状态注入真实 DSH 提示组装。因此验收分两层：
 *   runtimeCheck     : 真实 Profile 中的服务注册、阶段转移、并行/串行波次、
 *                      依赖顺序、有界迭代停止条件、反例与边界，以及提示随状态变化。
 *   integrationCheck : 真实确定性 Agent 回合中，不同实际状态改变模型请求正文，
 *                      并核对评审反馈在重新委派后是否仍被携带、预算耗尽后是否停止。
 * 纯函数（routeDivision 等）由安装自测负责，这里不导入旧源码。
 *
 * 注意（记录给修复者）：状态目前只能由外部代码调用服务推进，服务没有工具、
 * 也没有 AgentFactory/循环挂钩，因此“下一次模型/工具调用”并非由状态机直接驱动；
 * 本检查只验证已声明的提示物化与状态机行为，不把人工调用伪装成自主调度。
 */

const SERVICE_NAME = 'virtualBiotechOrchestrator'
const SECTION_NAME = 'virtualBiotechOrchestrator:state'

function findStateSection(assembly) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  return sections.find(section => section.name === SECTION_NAME)
    ?? sections.find(section => typeof section.text === 'string' && section.text.includes('Orchestration phase:'))
}

function requestText(request) {
  const lines = []
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') {
      lines.push(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') lines.push(block.text)
    }
  }
  return lines.join('\n')
}

function lineCount(text, needle) {
  return text.split('\n').filter(line => line.includes(needle)).length
}

function phasePlan() {
  return {
    query: 'Assess B7-H3 (CD276) as a therapeutic target in lung cancer',
    subtasks: [
      {id: 'genetics', division: 'target-identification', question: 'Germline GWAS support at the B7-H3 locus'},
      {id: 'safety', division: 'target-safety', question: 'On/off-target safety liabilities of B7-H3'},
      {id: 'modality', division: 'modality-selection', question: 'ADC versus small molecule tractability', mode: 'sequential'},
      {id: 'spatial', division: 'target-identification', question: 'Spatial immune-exclusion evidence', dependsOn: ['genetics']},
    ],
  }
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', `真实服务 ${SERVICE_NAME} 必须已注册到宿主`)
  for (const method of ['start', 'getState', 'orient', 'decompose', 'handoff', 'review', 'advance', 'render', 'subscribe']) {
    assert.equal(typeof service[method], 'function', `真实服务缺少声明方法 ${method}`)
  }

  const problems = []
  const check = (label, predicate) => {
    try {
      const value = predicate()
      if (value === false) problems.push(label)
    } catch (error) {
      problems.push(`${label}: ${error?.message ?? String(error)}`)
    }
  }

  // 1. 空闲态：真实提示组装必须带编排状态段。
  const idleAssembly = await ctx.systemPrompt.assemble({})
  const idleSection = findStateSection(idleAssembly)
  check('idle: 真实提示中没有编排状态段', () => Boolean(idleSection))
  if (idleSection) check('idle: 状态段应说明无活动查询', () => /idle/.test(idleSection.text))

  // 2. 无缺口路径：orientation -> decomposition -> delegation -> review -> synthesis -> done。
  const started = service.start(phasePlan().query)
  check('start: 初始阶段应为 intake', () => started.phase === 'intake')

  const oriented = service.orient({
    clarification: 'Focus on LUAD and SCLC, and include ADC options.',
    briefing: 'CELLxGENE LUAD/SCLC atlases and TCGA LUAD survival cohort are available.',
  })
  check('orient: 并行澄清/简报后应为 orientation', () => oriented.phase === 'orientation')

  const orientAssembly = await ctx.systemPrompt.assemble({})
  const orientSection = findStateSection(orientAssembly)
  check('orient: 提示应反映 orientation 阶段', () => Boolean(orientSection) && orientSection.text.includes('Orchestration phase: orientation'))
  check('orient: 提示应携带 Chief-of-Staff 简报', () => Boolean(orientSection) && orientSection.text.includes('CELLxGENE LUAD/SCLC atlases'))
  check('orient: 提示应携带澄清后的意图', () => Boolean(orientSection) && orientSection.text.includes('Focus on LUAD and SCLC'))

  // 3. 分解 + 并行/串行波次 + 依赖顺序 + 领域路由标签。
  const decomposed = service.decompose(phasePlan())
  check('decompose: 阶段应为 decomposition', () => decomposed.phase === 'decomposition')
  check('decompose: 波次应为 串行(modality) -> 并行(genetics,safety) -> 依赖(spatial)', () =>
    JSON.stringify(decomposed.waves) === JSON.stringify([['modality'], ['genetics', 'safety'], ['spatial']]))

  const decompAssembly = await ctx.systemPrompt.assemble({})
  const decompSection = findStateSection(decompAssembly)
  check('decompose: 提示应反映 decomposition 阶段', () => Boolean(decompSection) && decompSection.text.includes('Orchestration phase: decomposition'))
  check('decompose: 提示应给出真实波次调度', () =>
    Boolean(decompSection) && decompSection.text.includes('Execution waves: (modality) -> (genetics, safety) -> (spatial)'))
  check('decompose: 提示应把子任务路由到各自领域', () =>
    Boolean(decompSection) && decompSection.text.includes('[target-safety] safety: On/off-target safety liabilities of B7-H3'))

  service.handoff({subtaskId: 'genetics', division: 'target-identification', summary: 'No germline association; regulatory activity present.'})
  service.handoff({subtaskId: 'safety', division: 'target-safety', summary: 'No disqualifying on-target liability identified.'})
  const reviewNone = service.review({gaps: []})
  check('review: 无缺口时阶段应为 review', () => reviewNone.phase === 'review' && reviewNone.reviewRounds === 1)
  const reviewedAssembly = await ctx.systemPrompt.assemble({})
  const reviewedSection = findStateSection(reviewedAssembly)
  check('review: 提示应显示评审轮次', () => Boolean(reviewedSection) && reviewedSection.text.includes('Review rounds: 1/2'))
  check('review: 提示应记录跨部门信息流', () =>
    Boolean(reviewedSection) && reviewedSection.text.includes('genetics -> target-identification'))

  const synthesized = service.advance()
  check('review(无缺口): 应直接进入 synthesis', () => synthesized.phase === 'synthesis')
  const done = service.advance()
  check('synthesis: 下一步应为 done', () => done.phase === 'done')

  // 4. 有缺口路径：重新委派、评审反馈携带、有界迭代停止。
  service.start(phasePlan().query)
  service.orient({clarification: 'Focus on LUAD.', briefing: 'Single-cell and spatial data available.'})
  service.decompose(phasePlan())
  service.handoff({subtaskId: 'genetics', division: 'target-identification', summary: 'Weak germline signal.'})
  const reviewOne = service.review({gaps: ['Spatial immune-exclusion validation is missing.']})
  check('review(有缺口): 第一轮应记录缺口', () => reviewOne.phase === 'review' && reviewOne.reviewRounds === 1)

  const redelegated = service.advance()
  check('review(有缺口, 预算未耗尽): 应重新委派到 delegation', () => redelegated.phase === 'delegation')
  const redelegatedAssembly = await ctx.systemPrompt.assemble({})
  const redelegatedSection = findStateSection(redelegatedAssembly)
  check('重新委派: 提示应处于 delegation 阶段', () =>
    Boolean(redelegatedSection) && redelegatedSection.text.includes('Orchestration phase: delegation'))
  // 论文/声明的核心：重新委派必须携带评审反馈，否则子智能体看不到要补的缺口。
  check('重新委派: 必须携带科学评审的缺口反馈', () =>
    Boolean(redelegatedSection) && redelegatedSection.text.includes('Spatial immune-exclusion validation is missing.'))

  service.handoff({subtaskId: 'spatial', division: 'target-identification', summary: 'Immune-excluded niche confirmed.'})
  const reviewTwo = service.review({gaps: ['Survival association still unverified.']})
  check('review(有缺口): 第二轮应累计轮次', () => reviewTwo.phase === 'review' && reviewTwo.reviewRounds === 2)
  const boundedStop = service.advance()
  check('review(预算耗尽): 即使仍有缺口也必须停止迭代进入 synthesis', () => boundedStop.phase === 'synthesis')
  const finalAssembly = await ctx.systemPrompt.assemble({})
  const finalSection = findStateSection(finalAssembly)
  check('synthesis: 提示应反映终止阶段', () => Boolean(finalSection) && finalSection.text.includes('Orchestration phase: synthesis'))
  check('synthesis: 提示应显示轮次预算已用尽', () => Boolean(finalSection) && finalSection.text.includes('Review rounds: 2/2'))

  // 5. 反例与边界：非法计划/未知领域不得改变真实状态。
  const beforeInvalid = service.getState()
  let rejectedUnknownDivision = false
  try {
    service.getState().phase === 'synthesis'
    service.start('boundary')
    service.orient({})
    service.decompose({query: 'boundary', subtasks: [{id: 'x', division: 'not-a-division', question: 'q'}]})
  } catch {
    rejectedUnknownDivision = true
  }
  check('边界: 未知领域必须被拒绝', () => rejectedUnknownDivision)
  check('边界: 拒绝后阶段仍为 orientation', () => service.getState().phase === 'orientation')

  const beforeCycle = service.getState()
  let rejectedCycle = false
  try {
    service.decompose({
      query: beforeCycle.query,
      subtasks: [
        {id: 'a', division: 'target-safety', question: 'a', dependsOn: ['b']},
        {id: 'b', division: 'target-safety', question: 'b', dependsOn: ['a']},
      ],
    })
  } catch {
    rejectedCycle = true
  }
  check('边界: 依赖环必须被拒绝且状态保持不变', () =>
    rejectedCycle && JSON.stringify(service.getState()) === JSON.stringify(beforeCycle))

  const oversized = []
  for (let i = 0; i < 33; i += 1) oversized.push({id: `s${i}`, division: 'target-safety', question: `q${i}`})
  let rejectedOversized = false
  try {
    service.decompose({query: 'boundary', subtasks: oversized})
  } catch {
    rejectedOversized = true
  }
  check('边界: 超过 maxSubtasks 的计划必须被拒绝', () => rejectedOversized)

  // 6. 编排者边界：状态机只记录路由/综合，不注册数据工具。
  const definitions = ctx.tools.definitions()
  const orchestrationTools = definitions.filter(definition => /virtualBiotech|orchestrat/i.test(definition?.name ?? ''))
  check('边界: 编排服务不应注册数据工具', () => orchestrationTools.length === 0)

  assert.equal(problems.length, 0, `runtime acceptance failures:\n- ${problems.join('\n- ')}`)
  return {section: SECTION_NAME, transitions: 6, boundedReviewRounds: 2}
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'orchestration')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId is required')
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service.start === 'function', `真实服务 ${SERVICE_NAME} 必须已注册到宿主`)

  // 真实服务先把机制推进到“评审发现缺口”的实际状态。
  const started = service.start('Assess B7-H3 (CD276) as a lung cancer target')
  assert.equal(started.phase, 'intake')
  service.orient({
    clarification: 'Focus on LUAD and SCLC.',
    briefing: 'CELLxGENE single-cell atlases and TCGA LUAD survival data are available.',
  })
  service.decompose({
    query: started.query,
    subtasks: [
      {id: 'genetics', division: 'target-identification', question: 'Germline GWAS support at the B7-H3 locus'},
      {id: 'safety', division: 'target-safety', question: 'On/off-target safety liabilities'},
      {id: 'modality', division: 'modality-selection', question: 'ADC versus small molecule tractability', dependsOn: ['genetics', 'safety']},
    ],
  })
  service.handoff({subtaskId: 'genetics', division: 'target-identification', summary: 'No germline association; regulatory activity present.'})
  service.handoff({subtaskId: 'safety', division: 'target-safety', summary: 'No disqualifying on-target liability.'})
  const reviewOne = service.review({gaps: ['Spatial immune-exclusion validation is missing.']})
  assert.equal(reviewOne.phase, 'review')
  assert.equal(reviewOne.reviewRounds, 1)

  // 直接核对真实提示组装：同一个机制状态进入 DSH 的提示组装结果。
  const assembling = await ctx.systemPrompt.assemble({})
  const assembledSection = findStateSection(assembling)
  assert.ok(assembledSection, '真实提示组装中应包含编排状态段')
  assert.ok(assembledSection.text.includes('Orchestration phase: review'))

  const turns = []

  // 回合 1：评审态。真实模型请求的正文必须随机制状态变化。
  await runTask({
    prompt: 'Report the current Virtual Biotech orchestration state before synthesis.',
    responses: ['Current state acknowledged: review gap recorded.'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before 必须收到真实 Agent')
      assert.equal(typeof agent.whenIdle, 'function')
      assert.equal(service.getState().phase, 'review')
    },
    after(agent, result) {
      turns.push({phase: 'review', text: requestText(result.requests[0]), events: result.events})
    },
  })

  // 回合 2：重新委派态。before 中推进真实状态机，after 中核对模型请求正文。
  await runTask({
    prompt: 'Re-delegate the missing work to the responsible scientists.',
    responses: ['Re-delegated the missing spatial validation.'],
    before() {
      assert.equal(service.advance().phase, 'delegation')
    },
    after(agent, result) {
      turns.push({phase: 'delegation', text: requestText(result.requests[0]), events: result.events})
    },
  })

  // 回合 3：预算耗尽后的综合态。before 中完成第二轮评审并停止迭代。
  await runTask({
    prompt: 'Synthesize the evidence into the final Virtual Biotech report.',
    responses: ['Synthesized the reviewed evidence.'],
    before() {
      service.handoff({subtaskId: 'spatial', division: 'target-identification', summary: 'Immune-excluded niche confirmed.'})
      assert.equal(service.review({gaps: ['Survival association still unverified.']}).reviewRounds, 2)
      assert.equal(service.advance().phase, 'synthesis')
    },
    after(agent, result) {
      turns.push({phase: 'synthesis', text: requestText(result.requests[0]), events: result.events})
    },
  })

  assert.equal(turns.length, 3, '三个真实状态回合都必须完成')
  const [reviewTurn, delegationTurn, synthesisTurn] = turns

  // 回合 1：真实模型请求正文携带真实评审态、路由与波次，且单请求内只出现一次。
  assert.ok(reviewTurn.text.includes('Orchestration phase: review'), '回合 1 模型请求应携带 review 状态')
  assert.ok(reviewTurn.text.includes('[target-safety] safety: On/off-target safety liabilities'), '回合 1 模型请求应携带领域路由')
  assert.ok(reviewTurn.text.includes('Execution waves: (genetics, safety) -> (modality)'), '回合 1 模型请求应携带真实波次调度')
  assert.ok(reviewTurn.text.includes('Spatial immune-exclusion validation is missing.'), '回合 1 模型请求应携带评审缺口')
  assert.equal(lineCount(reviewTurn.text, 'Orchestration phase: review'), 1, '单个请求正文中编排状态不应重复注入')

  // 回合 2：状态确实改变了下一次模型请求；重新委派必须携带评审反馈。
  assert.ok(delegationTurn.text.includes('Orchestration phase: delegation'), '回合 2 模型请求应携带 delegation 状态')
  assert.equal(lineCount(delegationTurn.text, 'Orchestration phase: delegation'), 1, '单个请求正文中委派状态不应重复注入')
  assert.ok(delegationTurn.text.includes('Spatial immune-exclusion validation is missing.'), '重新委派给子智能体时必须携带评审反馈')

  // 回合 3：预算耗尽后的真实停止条件与终止上下文。
  assert.ok(synthesisTurn.text.includes('Orchestration phase: synthesis'), '回合 3 模型请求应携带 synthesis 状态')
  assert.ok(synthesisTurn.text.includes('Review rounds: 2/2'), '回合 3 模型请求应显示评审预算已用尽')
  assert.equal(lineCount(synthesisTurn.text, 'Open review gaps:'), 0, '预算耗尽后不应继续暴露未处理的评审缺口')

  for (const turn of turns) {
    assert.ok(turn.events.some(event => event.type === 'turn/start'), '每个回合都应有真实 turn/start')
    assert.ok(turn.events.some(event => event.type === 'turn/end'), '每个回合都应有真实 turn/end')
    assert.ok(!turn.events.some(event => event.type === 'tool/call'), '编排状态驱动本身不应触发工具调用')
  }

  return {turns: 3, phases: ['review', 'delegation', 'synthesis'], section: SECTION_NAME}
}