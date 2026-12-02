// LOCKED: false
/**
 * 独立行为验收：CXRAgent 风格「追加式、带来源标注的推理记忆」（contextMemory 角色）。
 *
 * 论文依据：CXRAgent 的 Tool Invocation 阶段以 ReAct 记录 Log_i ← Log_{i-1} ∪ Obs_i，
 * 下一轮 Thought_i = Plan(Log_{i-1}, I, q) 读取该日志；Diagnostic Planning 与
 * Collaborative Decision-Making 复用同一记忆（含 EDV 置信度、冲突结论与团队分析）。
 * 本 Entry 声明：有序追加日志、阶段/来源/置信度/证据标注、确定性查询（过滤/最新/
 * 计数/冲突/摘要）、通过动态 ctx.systemPrompt.section 在每次 assemble 暴露给模型、
 * 并注册前缀服务 cxragentMemory。
 *
 * 本文件不导入插件源码或自测，只使用真实 ctx 能力与真实 Agent 回合。
 */

const SECTION = 'cxragent-memory-reasoning-log'
const SERVICE = 'cxragentMemory'
const PHASES = ['tool-observation', 'edv-validation', 'plan', 'team-analysis', 'final-synthesis']

/** 模型可见文本：只收集 requests[].messages[].content 中的文本块。 */
function modelVisibleText(requests) {
  const chunks = []
  for (const request of requests || []) {
    for (const message of (request && request.messages) || []) {
      const content = message && message.content
      if (typeof content === 'string') chunks.push(content)
      else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === 'text' && typeof block.text === 'string') chunks.push(block.text)
        }
      }
    }
  }
  return chunks.join('\n')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let index = haystack.indexOf(needle)
  while (index >= 0) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}

/** 从 renderSummary 输出里取出某个阶段分组（header 行 + 组内行）。 */
function phaseGroup(summary, phase) {
  const lines = String(summary).split('\n')
  const start = lines.findIndex((line) => line.startsWith(`[${phase}]`))
  if (start < 0) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('[')) { end = i; break }
  }
  return { header: lines[start], lines: lines.slice(start + 1, end) }
}

function mem(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function',
    '真实 ctx.reflect.get 必须可用，否则无法读取已注册服务')
  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object',
    `已安装插件必须注册可读取的服务 "${SERVICE}"（ctx.reflect.get("${SERVICE}")）`)
  for (const method of ['append', 'all', 'filter', 'latest', 'countByPhase', 'countByConfidence', 'conflicts', 'summary']) {
    assert.equal(typeof service[method], 'function',
      `服务 "${SERVICE}.${method}" 必须是可调用函数`)
  }
  return service
}

/**
 * 运行时检查：真实部署 Profile 中已加载的插件 + 真实 systemPrompt.assemble。
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', '本 Entry 必须以 contextMemory 角色验收')
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    '真实 ctx.systemPrompt.assemble 必须可用')
  assert.ok(entryId, '检查必须由 CLI 传入 entryId')

  const beforeAssembly = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(beforeAssembly.sections), 'assemble 必须返回 sections 数组')
  const beforeHits = beforeAssembly.sections.filter((section) => section.name === SECTION)
  assert.equal(beforeHits.length, 1,
    `已安装插件必须在一次 assemble 中恰好注册一个 "${SECTION}" 段落（实际 ${beforeHits.length}）`)
  const beforeText = beforeHits[0].text
  assert.equal(typeof beforeText, 'string', 'assemble 必须把动态 text 函数解析为字符串')
  assert.match(beforeText, /append-only reasoning memory/i,
    '记忆段落必须自我介绍为追加式推理记忆（论文 Log_i 累积日志）')

  const service = mem(ctx, assert)

  const start = {
    all: service.all().length,
    obs: service.filter({ phase: 'tool-observation' }).length,
    edv: service.filter({ phase: 'edv-validation' }).length,
    plan: service.filter({ phase: 'plan' }).length,
    team: service.filter({ phase: 'team-analysis' }).length,
    high: service.countByConfidence().high,
    low: service.countByConfidence().low,
    unrated: service.countByConfidence().unrated,
  }

  const initialIds = service.all().map((entry) => entry.id)
  const tag = `indep${start.all}`
  const M_OBS = `${tag} observation: right upper lobe hyperinflation reported by MedGemma`
  const M_EDV = `${tag} edv: hyperinflation not well supported by visual evidence`
  const M_CONCL = `${tag} conclusion: right upper lobe hyperinflation`
  const M_SUPPORT = `${tag} supportive: increased lucency`
  const M_REFUTE = `${tag} refuting: no diaphragmatic flattening`
  const M_HIGH = `${tag} high validation: hyperinflation plausible`
  const M_PLAN = `${tag} plan: choose Dispatch collaboration`

  // 1) 追加式日志：每次 append 追加一条不可变记录，seq 单调递增。
  const obs = service.append({ phase: 'tool-observation', source: `obs-${tag}`, text: M_OBS })
  assert.ok(Object.isFrozen(obs), '追加的记忆记录必须不可变（append-only）')
  assert.equal(obs.seq, start.all + 1, 'seq 必须按追加顺序递增')
  assert.equal(typeof obs.id, 'string', '记录必须带唯一 id')
  const low = service.append({
    phase: 'edv-validation',
    source: `edv-${tag}`,
    text: M_EDV,
    confidence: 'low',
    conclusion: M_CONCL,
    supportiveEvidence: [M_SUPPORT],
    refutingEvidence: [M_REFUTE],
  })
  const plan = service.append({ phase: 'plan', source: `plan-${tag}`, text: M_PLAN })
  assert.equal(service.all().length, start.all + 3, 'append 必须使日志长度 +1/次')
  assert.deepEqual(service.all().slice(0, start.all).map((entry) => entry.id), initialIds,
    '既有记录必须保持原位（追加而非重排）')

  // 2) 动态暴露：下一次 assemble 才出现新条目，且置信度/证据被渲染。
  const afterAssembly = await ctx.systemPrompt.assemble({})
  const afterHits = afterAssembly.sections.filter((section) => section.name === SECTION)
  assert.equal(afterHits.length, 1, '追加后一次 assemble 仍只能有一个记忆段落（不得重复注入）')
  const afterText = afterHits[0].text
  assert.notEqual(afterText, beforeText, '追加后装配文本必须变化（动态 text 函数）')
  for (const marker of [M_OBS, M_EDV, M_PLAN]) {
    assert.ok(!beforeText.includes(marker), `装配前的提示不得包含未追加条目: ${marker}`)
    assert.ok(afterText.includes(marker), `追加的条目必须出现在下一次装配的提示中: ${marker}`)
  }
  assert.match(afterText, /confidence=low/, '低置信度必须渲染进提示，供 Director 判断可信度')
  assert.ok(afterText.includes(M_REFUTE), 'refuting evidence 必须渲染进提示（EDV 冲突信号）')
  assert.ok(afterText.includes('[plan]'), '摘要必须按阶段分组暴露 plan 阶段')

  // 3) 冲突检测：同一结论同时被 high 与 low 支持。
  const high = service.append({
    phase: 'edv-validation',
    source: `chexagent-${tag}`,
    text: M_HIGH,
    confidence: 'high',
    conclusion: M_CONCL,
  })
  const conflicts = service.conflicts()
  const conflict = conflicts.find((item) => item.conclusion === M_CONCL)
  assert.ok(conflict, '同一结论被 high 与 low 同时支持时必须报告冲突')
  assert.deepEqual(conflict.high, [high.id], '冲突的 high 侧必须引用真实记录 id')
  assert.deepEqual(conflict.low, [low.id], '冲突的 low 侧必须引用真实记录 id')
  const conflictAssembly = await ctx.systemPrompt.assemble({})
  const conflictText = conflictAssembly.sections.find((s) => s.name === SECTION).text
  assert.match(conflictText, /conflicting conclusions/i, '冲突结论必须出现在下一次装配的提示中')
  assert.notEqual(conflictText, afterText, '冲突出现后装配文本必须再次变化')
  assert.equal(service.conflicts().filter((item) => item.conclusion === M_CONCL).length, 1,
    '冲突列表必须恰好报告一条该结论的 high/low 冲突')
  for (const item of service.conflicts()) {
    assert.ok(item.high.length > 0 && item.low.length > 0, '每条冲突都必须同时引用 high 与 low 记录')
    assert.ok(item.high.every((id) => service.all().some((entry) => entry.id === id)), '冲突 high 侧必须引用真实记录 id')
    assert.ok(item.low.every((id) => service.all().some((entry) => entry.id === id)), '冲突 low 侧必须引用真实记录 id')
  }

  // 4) 确定性查询：过滤 / 最新 / 计数。
  assert.equal(service.filter({ phase: 'tool-observation', source: `obs-${tag}` }).length, 1, '按阶段+来源过滤必须精确命中一条')
  assert.equal(service.filter({ conclusion: M_CONCL }).length, 2, '按结论过滤必须同时命中 high 与 low 校验')
  assert.equal(service.filter({ source: `plan-${tag}` }).length, 1, '按来源过滤必须命中 plan 条目')
  assert.equal(service.latest({ phase: 'plan', source: `plan-${tag}` }).text, M_PLAN, 'latest 必须返回该阶段/来源的最新条目')
  assert.equal(service.latest({ phase: 'team-analysis', source: `team-${tag}` }), null, '无匹配时 latest 必须返回 null')

  const byPhase = service.countByPhase()
  for (const phase of PHASES) {
    assert.equal(typeof byPhase[phase], 'number', `countByPhase 必须包含阶段 ${phase}（零值默认）`)
  }
  assert.equal(byPhase['tool-observation'], start.obs + 1, 'tool-observation 计数必须 +1')
  assert.equal(byPhase['edv-validation'], start.edv + 2, 'edv-validation 计数必须 +2')
  assert.equal(byPhase.plan, start.plan + 1, 'plan 计数必须 +1')
  assert.equal(byPhase['team-analysis'], start.team, '未追加的阶段计数必须保持不变')

  const byConfidence = service.countByConfidence()
  assert.equal(byConfidence.high, start.high + 1, 'high 置信度计数必须 +1')
  assert.equal(byConfidence.low, start.low + 1, 'low 置信度计数必须 +1')
  assert.equal(byConfidence.unrated, start.unrated + 2, '无置信度条目必须计入 unrated')

  // 5) 负例：非法输入必须在服务边界被拒绝，且不改变日志。
  const beforeRejects = service.all().length
  const rejectCases = [
    [{ phase: 'observation', source: 'x', text: 'y' }, /phase/, '未知阶段'],
    [{ phase: 'plan', source: `bad-${tag}` }, /text/, '缺少 text'],
    [{ phase: 'plan', source: `bad-${tag}`, text: 'y', confidence: 'certain' }, /confidence/, '非法置信度'],
    [{ phase: 'plan', source: `bad-${tag}`, text: 'y', supportiveEvidence: 'nope' }, /array/, 'evidence 非数组'],
  ]
  for (const [input, pattern, label] of rejectCases) {
    let error = null
    try { service.append(input) } catch (err) { error = err }
    assert.ok(error, `${label} 必须被服务拒绝`)
    assert.match(String(error && error.message), pattern, `${label} 的拒绝原因必须说明字段`)
  }
  assert.equal(service.all().length, beforeRejects, '被拒绝的 append 不得改变日志')

  // 6) 边界：摘要必须紧凑（按上限截断）且截断数值自洽。
  for (let i = 1; i <= 7; i += 1) {
    service.append({ phase: 'tool-observation', source: `tool-${tag}`, text: `${tag} series observation #${i} marker` })
  }
  const totalObs = service.filter({ phase: 'tool-observation' }).length
  assert.equal(totalObs, start.obs + 8, '7 次追加后 tool-observation 总数必须为 +8')
  const summary = service.summary()
  const group = phaseGroup(summary, 'tool-observation')
  assert.ok(group, '摘要必须按阶段分组输出 [tool-observation] 小节')
  assert.equal(group.header, `[tool-observation] (${totalObs})`, '分组标题计数必须等于真实日志条数')
  const rendered = group.lines.filter((line) => /^\s+- #\d+ /.test(line)).length
  const omittedLine = group.lines.find((line) => /earlier entr/.test(line))
  assert.ok(rendered >= 1, '摘要必须至少渲染一条最新条目')
  assert.ok(rendered < totalObs, `摘要必须紧凑：${totalObs} 条中不得全量渲染（受每阶段上限约束）`)
  if (omittedLine) {
    const omitted = Number(/\.\.\. (\d+) earlier entr/.exec(omittedLine)[1])
    assert.equal(rendered + omitted, totalObs, '省略条数 + 渲染条数必须等于真实总条数')
  }
  assert.ok(summary.includes(`${tag} series observation #7 marker`), '摘要必须保留最新条目（截断保留最近）')
  assert.ok(!summary.includes(M_OBS), '超出上限的最旧条目必须被省略（不得全量注入）')

  const finalAssembly = await ctx.systemPrompt.assemble({})
  const finalText = finalAssembly.sections.find((section) => section.name === SECTION).text
  assert.ok(finalText.includes(`${tag} series observation #7 marker`), '最新追加必须再次出现在装配提示中')
  assert.notEqual(finalText, conflictText, '每次追加后装配文本必须持续更新（不是静态提示）')
}

/**
 * 集成检查：全新真实 DSH Profile 中由 runTask 驱动真实 Agent 回合，
 * 验证记忆的追加/校验/冲突状态实际改变模型可见提示，并真正驱动下一轮。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', '本 Entry 必须以 contextMemory 角色验收')
  assert.ok(entryId, '检查必须由 CLI 传入 entryId')
  assert.equal(typeof runTask, 'function', '必须使用真实 runTask 驱动 Agent 回合')

  const service = mem(ctx, assert)
  const startAll = service.all().length
  const startPlan = service.countByPhase().plan
  const tag = `int${startAll}`
  const M_OBS = `${tag} observation: right lower lobe hazy opacity reported by MedGemma`
  const M_EDV = `${tag} edv: opacity only partly supported by visual evidence`
  const M_CONCL = `${tag} conclusion: right lower lobe pneumonia`
  const M_SUPPORT = `${tag} supportive: focal opacity`
  const M_REFUTE = `${tag} refuting: no air bronchogram`
  const M_BOGUS = `${tag} rejected: this entry must never reach the model`
  const M_HIGH = `${tag} high validation: pneumonia plausible`
  const M_PLAN = `${tag} plan: dispatch cardiologist and pulmonologist`

  // 第 1 回合：空记忆基线，模型真实收到的提示不得含尚未追加的条目。
  const firstTurn = await runTask({
    prompt: '第一轮：CXR 判读开始前先读取推理记忆，不要调用工具。',
    responses: ['第一轮：推理记忆为空，尚无可用的工具观察或 EDV 校验。'],
  })
  const firstText = modelVisibleText(firstTurn.requests)
  assert.ok(firstText.length > 0, '真实回合必须产生模型请求')
  assert.match(firstText, /append-only reasoning memory/i, '记忆段落必须进入真实组装的提示')
  assert.ok(!firstText.includes(M_OBS), '尚未追加的条目不得出现在提示中')
  assert.ok(!firstText.includes(`${tag} conclusion`), '尚未追加的结论不得出现在提示中')

  // 第 2 回合：在回合开始前用真实服务追加工具观察 + 低置信度 EDV 校验，并尝试非法追加。
  const rejections = []
  const secondTurn = await runTask({
    prompt: '第二轮：依据刚记录的工具观察与 EDV 校验，决定下一轮是否换用其他工具。',
    responses: ['第二轮：低置信度校验需要换用其他 CXR 工具交叉核对。'],
    before() {
      service.append({ phase: 'tool-observation', source: `medgemma-${tag}`, text: M_OBS })
      service.append({
        phase: 'edv-validation',
        source: `edv-${tag}`,
        text: M_EDV,
        confidence: 'low',
        conclusion: M_CONCL,
        supportiveEvidence: [M_SUPPORT],
        refutingEvidence: [M_REFUTE],
      })
      try {
        service.append({ phase: 'observation', source: `bad-${tag}`, text: M_BOGUS })
        rejections.push(false)
      } catch (err) {
        rejections.push(/phase/.test(String(err && err.message)))
      }
    },
  })
  const secondText = modelVisibleText(secondTurn.requests)
  assert.ok(secondText.includes(M_OBS), '回合前追加的工具观察必须进入本轮模型提示')
  assert.ok(secondText.includes(M_EDV), '回合前追加的 EDV 校验必须进入本轮模型提示')
  assert.ok(secondText.includes(M_REFUTE), 'refuting evidence 必须进入模型提示供 Director 决策')
  assert.match(secondText, /confidence=low/, '低置信度必须进入模型提示')
  assert.ok(!secondText.includes(M_BOGUS), '被服务拒绝的条目绝不能进入模型提示')
  assert.deepEqual(rejections, [true], '真实任务中非法阶段追加必须被服务拒绝')
  assert.ok(!/conflicting conclusions/i.test(secondText), '只有单侧 low 校验时不得报告冲突')
  assert.notEqual(secondText, firstText, '追加后模型可见提示必须变化')

  // 第 3 回合：追加相反的高置信度结论 + 计划，冲突与计划必须驱动下一轮提示。
  const thirdTurn = await runTask({
    prompt: '第三轮：读取最新推理记忆，处理互相冲突的结论并给出下一阶段计划。',
    responses: ['第三轮：已记录高/低置信度冲突，计划派团队复核该结论。'],
    before() {
      service.append({
        phase: 'edv-validation',
        source: `chexagent-${tag}`,
        text: M_HIGH,
        confidence: 'high',
        conclusion: M_CONCL,
      })
      service.append({ phase: 'plan', source: `director-${tag}`, text: M_PLAN })
    },
  })
  const thirdText = modelVisibleText(thirdTurn.requests)
  assert.ok(thirdText.includes(M_PLAN), '回合前追加的 plan 条目必须进入下一轮模型提示')
  assert.ok(thirdText.includes(M_HIGH), '回合前追加的高置信度校验必须进入下一轮模型提示')
  assert.match(thirdText, /conflicting conclusions/i, 'high vs low 同结论冲突必须进入下一轮提示（驱动重决策）')
  assert.ok(!/conflicting conclusions/i.test(secondText), '冲突只在矛盾条目真实存在后才出现')

  // 单请求内去重：同一条记忆在一次真实请求正文中只能出现一次。
  const lastRequest = thirdTurn.requests[thirdTurn.requests.length - 1]
  const lastText = modelVisibleText([lastRequest])
  assert.equal(countOccurrences(lastText, M_OBS), 1, '同一请求正文中工具观察只能注入一次（无重复注入）')
  assert.equal(countOccurrences(lastText, M_PLAN), 1, '同一请求正文中 plan 条目只能注入一次')

  // 与真实服务状态独立核对（不能只依赖提示文本）。
  const conflicts = service.conflicts().filter((item) => item.conclusion === M_CONCL)
  assert.equal(conflicts.length, 1, '服务必须报告该结论的 high/low 冲突')
  assert.equal(conflicts[0].high.length, 1, '冲突 high 侧必须恰有一条真实记录')
  assert.equal(conflicts[0].low.length, 1, '冲突 low 侧必须恰有一条真实记录')
  assert.equal(service.filter({ conclusion: M_CONCL }).length, 2, '该结论必须恰有两条相反置信度的校验记录')
  assert.equal(service.latest({ phase: 'plan', source: `director-${tag}` }).text, M_PLAN, '最新 plan 必须可由服务检索')
  assert.equal(service.all().length, startAll + 4, '被拒绝的追加不得计入日志（4 条合法追加）')
  assert.equal(service.countByPhase().plan, startPlan + 1, 'plan 阶段计数必须 +1（只计合法追加）')
  assert.equal(service.filter({ phase: 'plan', source: `director-${tag}` }).length, 1, 'plan 条目必须可按阶段+来源检索')
}