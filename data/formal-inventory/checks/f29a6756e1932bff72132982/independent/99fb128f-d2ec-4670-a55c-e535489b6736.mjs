// LOCKED: false
/**
 * 独立验收：DiscoveryAgent director 编排（Entry 声明为扩展，不替换 agent-loop）。
 *
 * 论文依据（Methods 4.2 / 4.4）：
 *  - director 每步输出一段自然语言理由 + 恰好一个 <agent>query</agent> 派发；
 *  - per-round query budget 决定本轮还能否继续派发；
 *  - 保留信号 <<STOP>> 触发提前终止（在预算耗尽之前）；
 *  - director 上下文压缩：超过阈值或遇到 context-overflow 错误时，用保留
 *    hypothesis / 已有结果 / 待办步骤的摘要替换较早轮次；
 *  - 外层轮次计划：每轮重置轮内对话，并重新注入累积经验记忆与已选假设。
 *
 * 这些决策直接决定“下一次工具调用 / 是否续接 / 是否终止”，因此集成阶段必须
 * 证明真实 DSH 回合中：派发触发真实工具执行、执行结果回写进下一次模型请求、
 * 多重派发被拒并反馈、预算与早停信号真的截断执行。
 *
 * 契约（本检查冻结，修复者按此实现）：`<agent>bash>...</agent>` 的 query 作为
 * 真实 bash 工具的 command 执行；工具必须来自 ctx.tools.definitions(agent)。
 */

const SERVICE = 'discoveryagentOrchestration'
const SECTION = 'discoveryagentOrchestration.director'
const STOP = '<<STOP>>'
const BASH = 'bash'

const textOfContent = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
}

/** 只读取所选请求 messages[].content 的文本块，不递归收集整个对象。 */
const requestText = (request) => {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => textOfContent(message && message.content)).join('\n')
}

const eventJson = (events, type) =>
  (Array.isArray(events) ? events : [])
    .filter((event) => event && event.type === type)
    .map((event) => JSON.stringify(event.data))

const turnEnded = (events) =>
  (Array.isArray(events) ? events : []).some(
    (event) => event && event.type === 'turn/end' && event.data && event.data.reason && event.data.reason.kind === 'completed',
  )

/** 真实工具契约：本检查只用 bash，先按 definitions 核对参数结构。 */
const assertBashContract = async (ctx, assert) => {
  const check = (agent) => {
    assert.ok(agent && typeof agent.id === 'string', 'before(agent) 必须收到真实 Agent')
    const definitions = ctx.tools.definitions(agent)
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回工具定义数组')
    const definition = definitions.find((item) => item && item.name === BASH)
    assert.ok(definition, '真实宿主必须注册 bash 工具')
    const parameters = definition.parameters
    assert.equal(parameters && parameters.type, 'object', 'bash parameters 必须是 JSON Schema 对象')
    assert.ok(parameters.properties && parameters.properties.command, 'bash 需要 command 属性')
    assert.ok(parameters.properties && parameters.properties.description, 'bash 需要 description 属性')
    assert.ok(Array.isArray(parameters.required), 'bash 必须在顶层声明 required 数组')
    assert.ok(parameters.required.includes('command'), 'bash 的 command 必填')
    assert.ok(parameters.required.includes('description'), 'bash 的 description 必填')
    return definition
  }
  return check
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration', '本检查只适用于 orchestration 角色')
  assert.ok(ctx, 'runtimeCheck 需要真实 DSH Context')
  assert.ok(ctx.systemPrompt, 'runtimeCheck 需要真实 systemPrompt 服务')

  // 1) 真实已安装服务 + 真实提示组装
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', '必须注册 ' + SERVICE + ' 服务')
  for (const method of [
    'parseDirectorTurn',
    'decideRoundStep',
    'shouldCompact',
    'compactTurns',
    'buildCompactionSummary',
    'planRounds',
    'buildDirectorPrompt',
    'newRoundState',
    'recordTurn',
  ]) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' 必须可调用')
  }

  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(assembled.sections), 'systemPrompt.assemble 必须返回 sections')
  const section = assembled.sections.find((item) => item && item.name === SECTION)
  assert.ok(section, 'director 提示段落必须出现在真实组装提示中')
  assert.equal(typeof section.text, 'string')

  const budget = service.config.queryBudgetPerRound
  const threshold = service.config.compactionThresholdChars
  const keep = service.config.keepRecentTurns
  assert.equal(budget, 10, '声明的每轮查询预算默认值')
  assert.equal(threshold, 24000, '声明的压缩阈值默认值')
  assert.equal(keep, 2, '声明的保留最近轮次数默认值')
  assert.equal(service.config.maxRounds, 8, '声明的最大轮次默认值')
  assert.ok(section.text.includes(String(budget)), '提示段落必须写入当前预算')
  assert.ok(section.text.includes(STOP), '提示段落必须写入保留早停信号')
  assert.ok(section.text.includes('<agent>'), '提示段落必须写入派发格式')

  // 2) 派发解析：单个 / 多个 / 停止 / 非字符串 / 空字段
  const single = service.parseDirectorTurn('先确认工作目录。 <agent>execution>列出目录并计数</agent>')
  assert.equal(single.error, null)
  assert.equal(single.agent, 'execution')
  assert.equal(single.query, '列出目录并计数')
  assert.equal(single.stop, false)
  assert.ok(single.rationale.includes('先确认工作目录'), '理由必须被保留')

  const multiple = service.parseDirectorTurn('<agent>a>q1</agent><agent>b>q2</agent>')
  assert.equal(multiple.error, 'multiple dispatches', '一次只允许一个派发')
  assert.equal(multiple.agent, null)

  assert.equal(service.parseDirectorTurn('只有理由，没有派发。').error, 'no dispatch')
  assert.equal(service.parseDirectorTurn(null).error, 'non-string input')
  assert.equal(service.parseDirectorTurn('<agent>a></agent>').error, 'empty agent or query')
  assert.equal(service.parseDirectorTurn('<agent>>q</agent>').error, 'empty agent or query')

  const stopTurn = service.parseDirectorTurn('证据已经足够。 ' + STOP)
  assert.equal(stopTurn.stop, true)
  assert.equal(stopTurn.error, null, '停止轮不需要派发')

  // 3) 预算边界：B-1 可派发，B 拒绝；停止信号优先于预算耗尽
  const atB = (used) => ({ queriesUsed: used, queryBudget: budget })
  assert.equal(service.decideRoundStep(atB(budget - 1), '<agent>execution>继续</agent>').action, 'dispatch')
  assert.equal(service.decideRoundStep(atB(budget), '<agent>execution>继续</agent>').action, 'budget-exhausted')
  assert.equal(service.decideRoundStep(atB(budget), STOP).action, 'stop', '停止信号优先于预算耗尽')
  assert.equal(service.decideRoundStep({ queriesUsed: 0, queryBudget: 3 }, '没有派发').action, 'invalid')
  assert.equal(
    service.decideRoundStep({ queriesUsed: 0, queryBudget: 3 }, '<agent>a>x</agent><agent>b>y</agent>').action,
    'invalid',
  )

  const stopWithDispatch = service.decideRoundStep({ queriesUsed: 0, queryBudget: budget }, '停 ' + STOP + ' <agent>execution>再跑一次</agent>')
  assert.equal(stopWithDispatch.action, 'stop', '停止信号与派发同现时必须终止，不能继续派发')

  // 4) 上下文压缩：阈值边界 + 溢出回退 + 保留/丢弃计数 + 摘要内容
  assert.equal(service.shouldCompact({ contextChars: threshold - 1, thresholdChars: threshold }).compact, false)
  assert.equal(service.shouldCompact({ contextChars: threshold, thresholdChars: threshold }).compact, true)
  const overflow = service.shouldCompact({ contextChars: 0, thresholdChars: threshold, overflowError: true })
  assert.equal(overflow.compact, true)
  assert.equal(overflow.reason, 'context-overflow fallback')

  const turns = [
    { agent: 'execution', report: '结果A：OR=2.44' },
    { agent: 'web', report: '结果B：文献支持' },
    { agent: 'execution', report: '结果C：PID OR=11.66' },
    { agent: 'execution', report: '结果D：约束分析' },
    { agent: 'review', report: '结果E：质疑混杂' },
  ]
  const compacted = service.compactTurns({
    hypothesis: 'H-继电器基因在自身免疫 GWAS 中富集',
    turns,
    keepRecentTurns: keep,
    nextSteps: ['下一步：做 in-degree 匹配对照'],
  })
  assert.equal(compacted.droppedCount, turns.length - keep, '丢弃数量必须等于较早轮次数')
  assert.equal(compacted.keptTurns.length, keep, '保留数量必须等于 keepRecentTurns')
  assert.equal(compacted.keptTurns[keep - 1].report, '结果E：质疑混杂', '必须保留最近轮次')
  assert.ok(compacted.summary.includes('H-继电器基因在自身免疫 GWAS 中富集'), '摘要必须保留假设')
  assert.ok(compacted.summary.includes('结果A：OR=2.44'), '摘要必须保留早期结果')
  assert.ok(compacted.summary.includes('结果C：PID OR=11.66'), '摘要必须保留全部被替换结果')
  assert.ok(compacted.summary.includes('下一步：做 in-degree 匹配对照'), '摘要必须保留待办步骤')
  assert.ok(!compacted.summary.includes('结果E：质疑混杂'), '未被替换的最近轮次不应重复进摘要')

  const keepNone = service.compactTurns({ hypothesis: 'H', turns, keepRecentTurns: 0 })
  assert.equal(keepNone.keptTurns.length, 0)
  assert.equal(keepNone.droppedCount, turns.length)

  const keepAll = service.compactTurns({ hypothesis: 'H', turns, keepRecentTurns: turns.length })
  assert.equal(keepAll.droppedCount, 0)
  assert.equal(keepAll.keptTurns.length, turns.length)
  assert.ok(keepAll.summary.includes('(no results recorded)'), '无早期轮次时摘要必须显式留空')

  // 5) 外层轮次计划：每轮重置对话、重注入记忆与已选假设
  const rounds = service.planRounds({
    rounds: 3,
    memory: '经验记忆 M：Round1 发现 Florida 保费上升 57%',
    hypotheses: ['H0：继电器基因富集', 'H1：PID 基因富集'],
  })
  assert.equal(rounds.length, 3, '轮次数量必须等于请求的轮次数')
  for (let index = 0; index < rounds.length; index += 1) {
    assert.equal(rounds[index].resetConversation, true, '每轮必须重置轮内对话')
    assert.ok(rounds[index].memory.includes('Round1 发现 Florida 保费上升 57%'), '每轮必须重注入经验记忆')
  }
  assert.equal(rounds[0].hypothesis, 'H0：继电器基因富集')
  assert.equal(rounds[1].hypothesis, 'H1：PID 基因富集')
  assert.equal(rounds[2].hypothesis, null, '未提供假设的轮次必须留空而不是复用上一轮')
  assert.equal(service.planRounds({}).length, service.config.maxRounds, '缺省轮次数必须等于 maxRounds')

  // 6) 轮内状态机：计数、停止不计数、非法轮记录错误且不计数
  let state = service.newRoundState(0)
  assert.equal(state.queriesUsed, 0)
  assert.equal(state.queryBudget, budget, '新轮次必须使用配置预算')
  for (let index = 0; index < budget; index += 1) {
    state = service.recordTurn(state, '<agent>execution>q' + (index + 1) + '</agent>')
    assert.equal(state.queriesUsed, index + 1, '每次有效派发计数加一')
  }
  const exhausted = service.decideRoundStep(state, '<agent>execution>over</agent>')
  assert.equal(exhausted.action, 'budget-exhausted', '计满预算后必须拒绝继续派发')

  const stopped = service.recordTurn(service.newRoundState(1), '够了 ' + STOP)
  assert.equal(stopped.stopped, true)
  assert.equal(stopped.queriesUsed, 0, '停止信号不消耗查询预算')

  const invalid = service.recordTurn(service.newRoundState(2), '没有派发')
  assert.equal(invalid.queriesUsed, 0)
  assert.equal(invalid.lastError, 'no dispatch')
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要真实 runTask')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service, '集成 Profile 中必须已安装编排服务')
  const budget = service.config.queryBudgetPerRound
  assert.equal(budget, 10, '真实安装必须使用声明的每轮查询预算')
  const assembled = await ctx.systemPrompt.assemble({})
  assert.ok(
    (assembled.sections || []).some((item) => item && item.name === SECTION),
    '集成 Profile 中 director 提示段落必须真实物化',
  )

  const before = await assertBashContract(ctx, assert)

  // 场景 A：单个派发必须驱动真实工具执行，结果回写进下一次模型请求，STOP 结束本轮。
  const taskA = await runTask({
    prompt: '第 1 轮：用执行代理验证假设。',
    responses: [
      '先确认工作目录。 <agent>bash>echo DA_PROBE_ONE | tr A-Z a-z</agent>',
      '证据足够，结束本轮。 ' + STOP,
    ],
    before,
  })
  assert.ok(taskA.requests.length >= 2, '派发后必须继续真实回合（原生文本回合会直接结束）：' + taskA.requests.length + ' 次模型请求')
  assert.ok(turnEnded(taskA.events), '场景 A 的回合必须正常完成')
  assert.ok(requestText(taskA.requests[0]).includes(STOP), 'director 段落必须进入模型可见上下文')
  assert.ok(requestText(taskA.requests[0]).includes('<agent>'), '模型可见上下文必须包含派发格式说明')

  const callsA = eventJson(taskA.events, 'tool/call')
  const resultsA = eventJson(taskA.events, 'tool/result')
  assert.equal(callsA.length, 1, '单个派发只能产生一次真实工具调用，实际：' + callsA.length)
  assert.equal(resultsA.length, 1, '单个派发只能产生一次工具结果')
  assert.ok(callsA[0].includes('DA_PROBE_ONE'), '工具调用必须携带派发查询作为命令')
  assert.ok(resultsA[0].includes('da_probe_one'), '真实 bash 必须执行并返回命令输出（小写输出来自 tr，而不是命令原文）')
  assert.ok(requestText(taskA.requests[1]).includes('da_probe_one'), '工具报告必须回写进下一次模型请求')
  assert.equal(taskA.requests.length, 2, 'STOP 之后不得再发起模型请求')

  // 场景 B：多重派发必须整体拒绝（不执行任何工具），并把纠正反馈给模型后才能继续。
  const taskB = await runTask({
    prompt: '第 2 轮：并行派发应被拒绝。',
    responses: [
      '<agent>bash>echo MULTI_A | tr A-Z a-z</agent><agent>bash>echo MULTI_B | tr A-Z a-z</agent>',
      '改为单次派发。 <agent>bash>echo MULTI_C | tr A-Z a-z</agent>',
      '结束本轮。 ' + STOP,
    ],
    before,
  })
  assert.ok(turnEnded(taskB.events), '场景 B 的回合必须正常完成')
  const resultsB = eventJson(taskB.events, 'tool/result').join('\n')
  assert.ok(!resultsB.includes('multi_a'), '多重派发中的第一个查询不得执行')
  assert.ok(!resultsB.includes('multi_b'), '多重派发中的第二个查询不得执行')
  assert.ok(resultsB.includes('multi_c'), '被拒绝后的单次派发必须真实执行')
  assert.equal(eventJson(taskB.events, 'tool/call').length, 1, '多重派发最多只能执行一个工具')
  assert.ok(taskB.requests.length >= 2, '非法派发必须产生反馈并继续回合')

  const invalidIndex = (taskB.requests[1].messages || []).findIndex((message) =>
    textOfContent(message && message.content).includes('<agent>bash>echo MULTI_A'),
  )
  assert.ok(invalidIndex >= 0, '下一次请求必须保留模型的非法输出，便于定位反馈')
  const feedback = (taskB.requests[1].messages || [])
    .slice(invalidIndex + 1)
    .map((message) => textOfContent(message && message.content))
    .join('\n')
  assert.match(feedback, /dispatch|invalid|exactly one/i, '非法派发必须向模型追加可读的纠正反馈，而不能静默吞掉')

  // 场景 C：每轮查询预算必须截断真实执行（默认 10 -> 只执行 10 次，第 11 次不得执行）。
  const budgetResponses = []
  for (let index = 1; index <= budget + 2; index += 1) {
    budgetResponses.push('继续探索。 <agent>bash>echo BUDGET_' + index + ' | tr A-Z a-z</agent>')
  }
  const taskC = await runTask({
    prompt: '第 3 轮：在查询预算内持续探索。',
    responses: budgetResponses,
    before,
  })
  assert.ok(turnEnded(taskC.events), '预算耗尽必须干净结束本轮，而不是挂起或报错')
  const resultsC = eventJson(taskC.events, 'tool/result').join('\n')
  const executed = new Set((resultsC.match(/budget_\d+/g) || []).map((item) => item.replace('budget_', '')))
  assert.equal(executed.size, budget, '必须真实执行恰好 ' + budget + ' 次查询，实际：' + executed.size)
  assert.ok(!resultsC.includes('budget_' + (budget + 1)), '超出预算的第 ' + (budget + 1) + ' 次派发不得执行')
  assert.equal(eventJson(taskC.events, 'tool/call').length, budget, '工具调用数量必须受预算限制')
  assert.ok(taskC.requests.length <= budget + 1, '预算耗尽后不得无限续接模型请求')

  // 场景 D：<<STOP>> 必须在预算耗尽之前截断后续派发。
  const taskD = await runTask({
    prompt: '第 4 轮：按早停信号结束。',
    responses: [
      '先验证基础。 <agent>bash>echo STOP_A | tr A-Z a-z</agent>',
      '再验证边界。 <agent>bash>echo STOP_B | tr A-Z a-z</agent>',
      '证据充分。 ' + STOP,
      '不应执行。 <agent>bash>echo STOP_C | tr A-Z a-z</agent>',
    ],
    before,
  })
  assert.ok(turnEnded(taskD.events), '场景 D 的回合必须正常完成')
  const resultsD = eventJson(taskD.events, 'tool/result').join('\n')
  assert.ok(resultsD.includes('stop_a'), '停止前的派发必须真实执行')
  assert.ok(resultsD.includes('stop_b'), '停止前的第二次派发必须真实执行')
  assert.ok(!resultsD.includes('stop_c'), 'STOP 之后不得再执行任何派发')
  assert.equal(eventJson(taskD.events, 'tool/call').length, 2, 'STOP 必须截断后续工具调用')
  assert.equal(taskD.requests.length, 3, 'STOP 之后不得再发起模型请求')

  // 场景 E：已安装服务在本 Profile 中与真实 Agent 同时可用，且配置一致。
  assert.equal(service.config.compactionThresholdChars, 24000)
  assert.equal(service.config.keepRecentTurns, 2)
}