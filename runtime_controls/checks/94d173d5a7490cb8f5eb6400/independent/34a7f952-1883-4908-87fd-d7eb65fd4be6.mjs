// LOCKED: false
/**
 * 独立验收：BioMaster 启发的角色隔离记忆 / 全局知识库 / 确定性压缩（contextMemory 扩展）。
 *
 * 论文依据：2.3 每个角色独享 local memory 与 local knowledge，所有角色共享 global
 * knowledge repository（工作流上下文、输入文件、期望输出）；2.6 在迭代调试中把历史
 * 交互确定性折叠为摘要以节省 token。该机制只塑造每步注入模型的上下文，不决定下一次
 * 模型/工具调用、重试或终止，因此以原生 systemPrompt section + runtime-context 的
 * 方式扩展原生 Agent 循环，不替换 ReAct。
 *
 * 相对旧冻结检查的修正：旧检查在 setGlobal 之前把 svc.render(...) 的不可变字符串缓存
 * 到 planRender/debugRender，随后在循环里要求这些历史字符串必须包含新写入的全局上下文；
 * 字符串快照不会原地改写，该期望自相矛盾、不可能通过。本检查改为在对应时点重新渲染/
 * 重新组装，并单独断言历史快照保持原样、新渲染反映新状态。
 *
 * 全部行为通过当前 Profile 中已安装插件注册的真实服务与真实 Agent 回合验证，不导入旧源码。
 */
const SECTION = 'biomaster-role-memory'
const CONTEXT = 'biomaster-role-memory-global'
const SERVICE = 'biomasterRoleMemory'

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function literal(value) {
  return new RegExp(escapeRegExp(value))
}

function textOf(message) {
  if (!message || !Array.isArray(message.content)) return []
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
}

function requestText(request) {
  return (request?.messages ?? []).flatMap(textOf).join('\n')
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

function hasFullService(svc) {
  return Boolean(
    svc &&
      typeof svc.append === 'function' &&
      typeof svc.render === 'function' &&
      typeof svc.readMemory === 'function' &&
      typeof svc.readKnowledge === 'function' &&
      typeof svc.readGlobal === 'function' &&
      typeof svc.setGlobal === 'function' &&
      typeof svc.addKnowledge === 'function' &&
      typeof svc.renderGlobal === 'function',
  )
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory')
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', '真实宿主 ctx 必须提供 reflect.get')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    '真实宿主必须提供异步 systemPrompt.assemble')
  assert.equal(typeof entryId, 'string')

  const svc = ctx.reflect.get(SERVICE)
  assert.ok(hasFullService(svc), '插件未在真实宿主中注册完整服务 ' + SERVICE + '（插件加载失败）')
  const configured = svc.role
  assert.ok(typeof configured === 'string' && configured.trim(), '插件必须声明其配置角色')

  const planRole = 'rc-plan-role'
  const debugRole = 'rc-debug-role'
  const emptyRole = 'rc-empty-role'
  const thirdRole = 'rc-third-role'
  const compactRole = 'rc-compact-role'
  for (const fixtureRole of [planRole, debugRole, emptyRole, thirdRole, compactRole]) {
    assert.notEqual(configured, fixtureRole, '夹具角色不得与配置角色重名')
  }

  const PLAN_MEM = 'rc-plan-memory-alpha'
  const DEBUG_MEM = 'rc-debug-memory-beta'
  const LOCAL_KNOW = 'rc-local-knowledge-gamma'
  const GLOBAL_CTX = 'rc-global-workflow'
  const GLOBAL_IN = 'rc-input.fastq'
  const GLOBAL_OUT = 'rc-output.bam'
  const CONFIG_MEM_A = 'rc-configured-memory-delta'
  const CONFIG_MEM_B = 'rc-configured-memory-epsilon'

  // 1) 空上下文：未写全局知识前，全局与未写角色的本地 section 都为空。
  const emptyRender = svc.render(emptyRole)
  assert.ok(emptyRender.includes('role=' + emptyRole), '空角色仍必须渲染角色头')
  assert.doesNotMatch(emptyRender, /local-memory:/)
  assert.doesNotMatch(emptyRender, /local-knowledge:/)
  assert.doesNotMatch(emptyRender, /global-knowledge:/)
  assert.deepEqual(svc.readGlobal(), { context: [], inputs: [], expectedOutputs: [] },
    '全局知识库初始必须为空')

  // 2) 角色局部隔离：本地记忆/知识互不共享，阶段(step)与成功标记(ok)随条目保留。
  const planBaseline = svc.readMemory(planRole).length
  svc.append({ role: planRole, summary: PLAN_MEM, step: 0, ok: true })
  svc.append({ role: debugRole, summary: DEBUG_MEM, step: 1, ok: false })
  const planMemory = svc.readMemory(planRole)
  const debugMemory = svc.readMemory(debugRole)
  assert.equal(planMemory.length, planBaseline + 1, 'rc-plan-role 必须只新增自己的记忆')
  assert.equal(planMemory[planMemory.length - 1].summary, PLAN_MEM)
  assert.equal(planMemory[planMemory.length - 1].step, 0)
  assert.equal(planMemory[planMemory.length - 1].ok, true)
  assert.equal(debugMemory.length, 1, 'rc-debug-role 只应有一条记忆')
  assert.equal(debugMemory[0].step, 1)
  assert.equal(debugMemory[0].ok, false)
  assert.equal(svc.readMemory(emptyRole).length, 0, '未写入角色不得看到别人的记忆')
  assert.ok(!JSON.stringify(planMemory).includes(DEBUG_MEM), '计划角色不得包含调试角色记忆')
  assert.ok(!JSON.stringify(debugMemory).includes(PLAN_MEM), '调试角色不得包含计划角色记忆')

  // 3) 历史渲染快照：写入时的字符串不会包含之后才写入的状态。
  const planRenderEarly = svc.render(planRole)
  assert.ok(planRenderEarly.includes(PLAN_MEM))
  assert.ok(planRenderEarly.includes('step=0'), '阶段必须投影进渲染文本')
  assert.ok(planRenderEarly.includes('ok=true'), '成功/失败标记必须投影进渲染文本')
  assert.ok(!planRenderEarly.includes(DEBUG_MEM))
  const debugRenderEarly = svc.render(debugRole)
  assert.ok(debugRenderEarly.includes(DEBUG_MEM))
  assert.ok(debugRenderEarly.includes('step=1'))
  assert.ok(debugRenderEarly.includes('ok=false'))
  assert.ok(!debugRenderEarly.includes(PLAN_MEM))

  // 4) 本地知识只属于配置角色。
  const knowledgeBaseline = svc.readKnowledge(configured).length
  svc.addKnowledge(LOCAL_KNOW)
  assert.equal(svc.readKnowledge(configured).length, knowledgeBaseline + 1)
  assert.ok(svc.readKnowledge(configured).includes(LOCAL_KNOW), '配置角色必须读到本地知识')
  assert.deepEqual(svc.readKnowledge(planRole), [], '本地知识不得泄漏到其他角色')
  assert.ok(!svc.render(planRole).includes(LOCAL_KNOW))

  // 5) 读取结果是副本：外部改写不改变真实状态（快照不变）。
  const planCopy = svc.readMemory(planRole)
  const planLen = planCopy.length
  planCopy[planLen - 1].summary = 'rc-mutated-memory'
  planCopy.push({ role: planRole, kind: 'action', summary: 'rc-injected-memory' })
  assert.equal(svc.readMemory(planRole).length, planLen, '外部 push 不得改变真实记忆长度')
  assert.equal(svc.readMemory(planRole)[planLen - 1].summary, PLAN_MEM,
    '外部改写不得改变真实记忆内容')

  // 6) 全局知识库：写入后所有角色在“新的渲染时点”读到；只读副本不可篡改。
  svc.setGlobal({ context: [GLOBAL_CTX], inputs: [GLOBAL_IN], expectedOutputs: [GLOBAL_OUT] })
  const global = svc.readGlobal()
  assert.deepEqual(global.context, [GLOBAL_CTX])
  assert.deepEqual(global.inputs, [GLOBAL_IN])
  assert.deepEqual(global.expectedOutputs, [GLOBAL_OUT])
  const globalCopy = svc.readGlobal()
  globalCopy.context.push('rc-mutated-global')
  assert.deepEqual(svc.readGlobal().context, [GLOBAL_CTX], '全局知识读取副本不得反写')
  assert.ok(!planRenderEarly.includes(GLOBAL_CTX),
    '历史渲染快照不得被后续全局写入原地改写（旧检查在此误判）')
  const planRender = svc.render(planRole)
  const debugRenderNow = svc.render(debugRole)
  const thirdRender = svc.render(thirdRole)
  for (const [label, rendered] of [
    ['plan', planRender],
    ['debug', debugRenderNow],
    ['third', thirdRender],
  ]) {
    assert.ok(rendered.includes(GLOBAL_CTX), label + ' 角色必须看到全局工作流上下文')
    assert.ok(rendered.includes(GLOBAL_IN), label + ' 角色必须看到全局输入文件')
    assert.ok(rendered.includes(GLOBAL_OUT), label + ' 角色必须看到全局期望输出')
  }
  assert.ok(planRender.includes(PLAN_MEM))
  assert.ok(!planRender.includes(DEBUG_MEM))
  assert.ok(debugRenderNow.includes(DEBUG_MEM))
  assert.ok(!debugRenderNow.includes(PLAN_MEM))
  assert.ok(!thirdRender.includes(PLAN_MEM))
  assert.ok(!thirdRender.includes(DEBUG_MEM))
  assert.ok(svc.renderGlobal().includes(GLOBAL_CTX))
  assert.ok(!svc.renderGlobal().includes(PLAN_MEM), '全局上下文不得包含角色本地记忆')
  assert.ok(!svc.renderGlobal().includes(LOCAL_KNOW), '全局上下文不得包含角色本地知识')

  // 7) 输入校验反例：空摘要、非法全局补丁、空角色必须失败。
  assert.throws(() => svc.append({ summary: '' }), TypeError)
  assert.throws(() => svc.setGlobal({ context: 'not-an-array' }), TypeError)
  assert.throws(() => svc.readMemory('   '), TypeError)

  // 8) 确定性压缩：预算超限后折叠旧条目为摘要，保留最近条目；计数按独立公式验算。
  const summaries = []
  let foldAt = 0
  for (let i = 0; i < 40; i += 1) {
    const summary = 'rc-compact-' + i + '-entry'
    summaries.push(summary)
    svc.append({ role: compactRole, summary, step: i, ok: i % 2 === 0 })
    const memory = svc.readMemory(compactRole)
    if (memory.length > 0 && memory[0].kind === 'summary') {
      foldAt = i + 1
      break
    }
  }
  assert.ok(foldAt > 0, '角色记忆超过声明预算后必须发生折叠（40 条内未触发）')
  const compacted = svc.readMemory(compactRole)
  assert.equal(compacted[0].kind, 'summary', '折叠后第一条必须是摘要条目')
  const folded = /folded=(\d+)/.exec(compacted[0].summary)
  assert.ok(folded, '摘要条目必须包含 folded 计数')
  const retained = compacted.length - 1
  const foldedCount = Number(folded[1])
  assert.ok(retained >= 1, '折叠必须保留最近条目')
  assert.equal(foldedCount, foldAt - retained, '摘要折叠数必须等于折叠前条目数减保留条目数')
  assert.match(compacted[0].summary, new RegExp('kinds=action:' + foldedCount + '\\b'))
  const foldedOriginals = summaries.slice(0, foldedCount)
  const expectOk = foldedOriginals.filter((_, index) => index % 2 === 0).length
  const expectFail = foldedOriginals.length - expectOk
  assert.match(compacted[0].summary, new RegExp('ok=' + expectOk + '\\b'),
    '摘要中的成功计数必须等于被折叠条目的实际成功数')
  assert.match(compacted[0].summary, new RegExp('fail=' + expectFail + '\\b'),
    '摘要中的失败计数必须等于被折叠条目的实际失败数')
  assert.match(compacted[0].summary, new RegExp('steps=0-' + (foldedOriginals.length - 1) + '\\b'))
  for (let j = 0; j < retained; j += 1) {
    assert.equal(compacted[j + 1].summary, summaries[foldedCount + j],
      '保留条目必须是最近的原始条目')
  }
  assert.ok(compacted.length < foldAt, '折叠必须减少保留的注入条目数')
  const compactRender = svc.render(compactRole)
  assert.ok(!compactRender.includes(summaries[0]), '最旧条目已折叠，不得再以原文注入')
  assert.match(compactRender, /folded=/)
  assert.ok(compactRender.includes(summaries[foldAt - 1]))
  const compactSnapshot = compactRender
  svc.append({ role: compactRole, summary: 'rc-compact-late-entry', step: 99, ok: true })
  assert.ok(!compactSnapshot.includes('rc-compact-late-entry'),
    '已有渲染快照不得被后续记忆原地改写')
  const compactRenderLate = svc.render(compactRole)
  assert.ok(compactRenderLate.includes('rc-compact-late-entry'),
    '新渲染必须立即反映最新记忆')

  // 9) 真实 systemPrompt 组装：唯一名称、当前状态、动态重投影。
  svc.append({ summary: CONFIG_MEM_A })
  const first = await ctx.systemPrompt.assemble({})
  assert.ok(first && Array.isArray(first.sections) && Array.isArray(first.contexts),
    'assemble 必须返回 sections/contexts')
  const sections = first.sections.filter((item) => item && item.name === SECTION)
  const contexts = first.contexts.filter((item) => item && item.name === CONTEXT)
  assert.equal(sections.length, 1, '角色上下文 section 必须以唯一名称注册')
  assert.equal(contexts.length, 1, '全局知识 context 必须以唯一名称注册')
  assert.ok(sections[0].text.includes('role=' + configured), 'section 必须声明当前配置角色')
  assert.ok(sections[0].text.includes(CONFIG_MEM_A), 'section 必须包含新写入的配置角色记忆')
  assert.ok(sections[0].text.includes(LOCAL_KNOW), 'section 必须包含配置角色本地知识')
  assert.ok(sections[0].text.includes(GLOBAL_CTX), 'section 必须包含全局工作流上下文')
  assert.ok(!sections[0].text.includes(DEBUG_MEM), 'section 不得泄漏其他角色记忆')
  assert.ok(contexts[0].text.includes(GLOBAL_CTX))
  assert.ok(contexts[0].text.includes(GLOBAL_IN))
  assert.ok(contexts[0].text.includes(GLOBAL_OUT))
  assert.ok(!contexts[0].text.includes(LOCAL_KNOW), '全局 context 不得包含角色本地知识')
  assert.ok(!contexts[0].text.includes(CONFIG_MEM_A), '全局 context 不得包含角色本地记忆')
  const firstSectionText = sections[0].text

  svc.append({ summary: CONFIG_MEM_B })
  const second = await ctx.systemPrompt.assemble({})
  assert.equal(second.sections.filter((item) => item && item.name === SECTION).length, 1,
    '重新组装不得重复注册 section')
  assert.equal(second.contexts.filter((item) => item && item.name === CONTEXT).length, 1,
    '重新组装不得重复注册 context')
  const nextSection = second.sections.find((item) => item && item.name === SECTION)
  assert.ok(nextSection, '重新组装后 section 必须仍存在')
  assert.ok(nextSection.text.includes(CONFIG_MEM_B), '重新组装必须投影新记忆')
  assert.ok(nextSection.text.includes(CONFIG_MEM_A), '重新组装必须保留既有记忆')
  assert.ok(!firstSectionText.includes(CONFIG_MEM_B),
    '历史组装结果保持原样；不得要求历史快照被原地重写')
  assert.ok(nextSection.text.length > firstSectionText.length, '新增记忆后注入文本必须增长')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory')
  assert.equal(typeof entryId, 'string')
  assert.ok(typeof runTask === 'function', '必须提供真实 runTask')
  assert.ok(ctx && typeof ctx.reflect?.get === 'function', '真实宿主 ctx 必须提供 reflect.get')
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(hasFullService(svc), '插件未在真实宿主中注册完整服务 ' + SERVICE + '（插件加载失败）')
  const configured = svc.role
  assert.ok(typeof configured === 'string' && configured.trim(), '插件必须声明其配置角色')

  const LOCAL = 'im-local-knowledge-' + configured
  const OTHER = 'im-other-role-secret'
  const GLOBAL = 'im-global-workflow'
  const GLOBAL_IN = 'im-input.fastq'
  const GLOBAL_OUT = 'im-output.bam'
  const LATE = 'im-late-memory'

  // 任务输入全部通过真实服务写入；全局知识在回合开始前写入，确保 runtime-context 快照可见。
  svc.addKnowledge(LOCAL)
  svc.setGlobal({ context: [GLOBAL], inputs: [GLOBAL_IN], expectedOutputs: [GLOBAL_OUT] })
  svc.append({ role: 'im-other-role', summary: OTHER })
  let latest = ''
  let folded = false
  for (let i = 0; i < 40; i += 1) {
    latest = 'im-memory-' + i
    svc.append({ summary: latest, step: i, ok: i % 2 === 0 })
    const memory = svc.readMemory(configured)
    if (memory.length > 0 && memory[0].kind === 'summary') {
      folded = true
      break
    }
  }
  assert.ok(folded, '配置角色记忆必须在真实回合前完成压缩（40 条内未触发）')
  const prepared = svc.render(configured)
  assert.ok(prepared.includes(LOCAL), '配置角色上下文必须包含本地知识')
  assert.ok(prepared.includes(GLOBAL), '配置角色上下文必须包含全局流程知识')
  assert.ok(prepared.includes('folded='), '配置角色上下文必须包含压缩摘要')
  assert.ok(prepared.includes(latest), '配置角色上下文必须包含最新记忆')
  assert.ok(!prepared.includes(OTHER), '配置角色上下文不得包含其他角色记忆')

  let turn1Visible = []
  const before = (agent) => {
    assert.ok(agent && typeof agent.id === 'string' && agent.session &&
      typeof agent.session.append === 'function', 'runTask 必须提供真实 session-backed Agent')
    const text = svc.render(configured)
    assert.ok(text.includes(LOCAL))
    assert.ok(text.includes(GLOBAL))
    assert.ok(!text.includes(OTHER))
  }

  const first = await runTask({
    prompt: '根据当前角色记忆与全局知识库，继续执行当前分析步骤。',
    responses: ['已结合角色记忆与全局知识库完成当前步骤。'],
    before,
    after: (agent, result) => {
      assert.ok(agent && typeof agent.session?.append === 'function', 'runTask 必须提供真实 Agent')
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1,
        '真实 Agent 回合必须产生模型请求')
      assert.ok(Array.isArray(result.events) && result.events.some((event) => event.type === 'turn/start'))
      assert.ok(result.events.some((event) => event.type === 'turn/end'))
      turn1Visible = result.requests.map(requestText)
      for (const visible of turn1Visible) {
        assert.ok(visible.includes('[' + SECTION + '] role='),
          '模型请求必须包含角色记忆 section')
        assert.ok(visible.includes(LOCAL), '本地知识必须进入模型请求')
        assert.ok(visible.includes(latest), '最新角色记忆必须进入模型请求')
        assert.match(visible, /folded=\d+/, '压缩摘要必须进入模型请求')
        assert.ok(visible.includes('kinds=action'))
        assert.ok(visible.includes(GLOBAL), '全局知识库必须进入模型请求')
        assert.ok(visible.includes(GLOBAL_IN))
        assert.ok(visible.includes(GLOBAL_OUT))
        assert.ok(!visible.includes(OTHER), '其他角色记忆不得泄漏进模型请求')
        assert.ok(!visible.includes(LATE), '尚未写入的记忆不得出现在请求中')
      }
      // 去重：首个请求中本地知识只注入一次（不跨请求或来源元数据重复计数）。
      assert.equal(countOccurrences(turn1Visible[0], LOCAL), 1,
        '首个请求中本地知识只能注入一次')
      // 全局知识 context 通过宿主 durable runtime-context 用户消息落地。
      const runtimeContexts = result.events.filter((event) =>
        event.type === 'user/message' && event.data && event.data.source &&
        event.data.source.kind === 'runtime-context')
      assert.ok(runtimeContexts.length >= 1, '全局知识 context 必须以 runtime-context 用户消息落地')
      const contextText = runtimeContexts.flatMap((event) => textOf(event.data)).join('\n')
      assert.ok(contextText.includes('global-knowledge'))
      assert.ok(contextText.includes(GLOBAL))
      assert.ok(contextText.includes(GLOBAL_IN))
      assert.ok(contextText.includes(GLOBAL_OUT))
      assert.ok(!contextText.includes(LOCAL), '全局 context 不得包含角色本地知识')
      assert.ok(!contextText.includes(latest), '全局 context 不得包含角色本地记忆')
      assert.ok(!contextText.includes(OTHER))
    },
  })
  assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1)
  assert.equal(turn1Visible.length, first.requests.length)

  // 因果性：真实服务状态在两次真实回合之间变化，下一回合请求必须随之变化。
  svc.append({ summary: LATE })
  assert.ok(svc.render(configured).includes(LATE))
  assert.ok(turn1Visible.every((visible) => !visible.includes(LATE)),
    '状态变化前的请求不得包含尚未写入的记忆')

  const second = await runTask({
    prompt: '复核新增的记忆条目是否已经影响当前步骤的上下文。',
    responses: ['已确认新增记忆进入当前上下文。'],
    after: (agent, result) => {
      assert.ok(agent && typeof agent.session?.append === 'function')
      assert.ok(Array.isArray(result.requests) && result.requests.length >= 1)
      assert.ok(result.events.some((event) => event.type === 'turn/end'))
      const turn2Visible = result.requests.map(requestText)
      for (const visible of turn2Visible) {
        assert.ok(visible.includes(LATE), '真实服务状态变化必须投影到下一回合模型请求')
        assert.ok(visible.includes(LOCAL), '本地知识必须继续进入下一回合请求')
        assert.ok(visible.includes(GLOBAL), '全局知识必须继续进入下一回合请求')
        assert.match(visible, /folded=\d+/, '压缩摘要必须继续进入下一回合请求')
        assert.ok(!visible.includes(OTHER))
      }
    },
  })
  return second
}