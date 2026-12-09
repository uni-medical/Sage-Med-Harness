// LOCKED: false
/**
 * 独立验收：AMIE 风格共享 agent state 记忆层（角色 contextMemory）。
 * 只调用当前 Profile 中已加载插件的真实服务与真实 systemPrompt 注册表；
 * 不导入旧源码纯函数、不伪造 ctx、不发起外部模型请求。
 * 覆盖核心机制：三字段状态、确定性合并/去重、版本与引用标记、未解析引用冲突、
 * 带前缀 systemPrompt section 的动态渲染、按预算裁剪的长上下文文档 context。
 */

/** 只抽取请求 messages 中真正的文本块，不递归收集来源元数据。 */
function modelText(requests) {
  const parts = []
  for (const request of requests ?? []) {
    for (const message of request?.messages ?? []) {
      if (typeof message?.content === 'string') {
        parts.push(message.content)
        continue
      }
      if (!Array.isArray(message?.content)) continue
      for (const block of message.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

/** 真实宿主服务；字符串键由插件 apply 通过 ctx.provide 声明。 */
function stateService(ctx, assert) {
  const service = ctx.reflect.get('amieMxStateState')
  assert.ok(service && typeof service === 'object', '已安装插件必须发布 amieMxStateState 服务')
  return service
}

function findSection(assembly, name) {
  return assembly.sections.find((section) => section.name === name)
}

function findContext(assembly, name) {
  return assembly.contexts.find((context) => context.name === name)
}

/** 真实 DSH 宿主：核验 systemPrompt 注册与真实服务状态变化之间的可观测对应。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), '必须提供真实 Entry 身份')
  const service = stateService(ctx, assert)
  for (const method of ['getState', 'update', 'setDocuments', 'getDocuments', 'selection', 'missing', 'citations', 'unresolved', 'render']) {
    assert.equal(typeof service[method], 'function', 'amieMxStateState.' + method + ' 必须是可调用服务方法')
  }

  const empty = await ctx.systemPrompt.assemble({})
  const emptySection = findSection(empty, 'amieMxState.state')
  assert.ok(emptySection, 'systemPrompt 必须注册带插件前缀的 amieMxState.state 段落')
  assert.ok(emptySection.text.includes('[amieMxState]'), '状态段落必须带插件前缀')
  assert.match(emptySection.text, /patientSummary: \(empty\)/)
  assert.match(emptySection.text, /gaps: patientSummary, differentialDiagnosis, managementPlan/)
  const emptyDocuments = findContext(empty, 'amieMxState.documents')
  assert.ok(emptyDocuments, '长上下文文档必须注册为真实 systemPrompt context')
  const budgetMatch = /budget (\d+) chars/.exec(emptyDocuments.text)
  assert.ok(budgetMatch, '文档 context 必须报告真实字符预算')
  const budget = Number(budgetMatch[1])
  assert.ok(Number.isInteger(budget) && budget > 0, '字符预算必须是正整数')

  // 访视推进 + 三字段写入：第一次有效补丁必须只增加一个版本。
  const first = service.update({
    visit: 2,
    patientSummary: 'Visit 2 summary: exertional dyspnea, stable',
    differentialDiagnosis: ['Heart failure', 'COPD'],
    managementPlan: [{action: 'Order BNP', citations: ['doc-bnp']}],
  })
  assert.equal(first.visit, 2)
  assert.equal(first.revision, 1, '首次有效补丁必须把 revision 从 0 增到 1')

  const docSmall = 'BNP measurement guidance'
  const docTail = 'Heart failure follow-up'
  assert.equal(service.setDocuments([
    {id: 'doc-bnp', text: docSmall},
    {id: 'doc-big', text: 'x'.repeat(budget + 1)},
    {id: 'doc-hf', text: docTail},
  ]), 3)

  const filled = await ctx.systemPrompt.assemble({})
  const filledSection = findSection(filled, 'amieMxState.state')
  assert.ok(filledSection, 'assemble 后必须保留状态段落')
  assert.notEqual(filledSection.text, emptySection.text, '状态变化必须改变组装后的段落文本')
  assert.ok(filledSection.text.includes('visit: 2'))
  assert.ok(filledSection.text.includes('revision: 1'))
  assert.ok(filledSection.text.includes('Visit 2 summary: exertional dyspnea, stable'))
  assert.ok(filledSection.text.includes('  - Heart failure'))
  assert.ok(filledSection.text.includes('Order BNP [doc-bnp]'))
  assert.match(filledSection.text, /gaps: none/)
  assert.ok(filledSection.text.includes(service.render()), '注入文本必须逐行渲染当前服务状态，而不是陈旧快照')
  assert.deepEqual(service.missing(), [])

  const used = docSmall.length + docTail.length
  assert.ok(used <= budget)
  const filledDocuments = findContext(filled, 'amieMxState.documents')
  assert.ok(filledDocuments, 'assemble 后必须保留文档 context')
  const counts = '2 selected, 1 dropped, ' + used + '/' + budget + ' chars'
  assert.ok(filledDocuments.text.includes(counts), '预算裁剪必须按真实长度计数并报告：期望 ' + counts)
  assert.ok(filledDocuments.text.includes('<<<doc id="doc-bnp">>>'))
  assert.ok(filledDocuments.text.includes('<<<doc id="doc-hf">>>'))
  assert.equal(filledDocuments.text.includes('doc-big'), false, '超预算文档不得注入 context')

  // 修订合并：大小写去重、引用并集、无变化补丁不增版本。
  const merged = service.update({differentialDiagnosis: ['copd', 'Pneumonia']}, {mode: 'merge'})
  assert.deepEqual(merged.differentialDiagnosis, ['Heart failure', 'COPD', 'Pneumonia'])
  const unchanged = service.update({patientSummary: 'Visit 2 summary: exertional dyspnea, stable'})
  assert.equal(unchanged.revision, merged.revision, '无实际变化的修订不得增加版本')
  const planMerged = service.update({
    managementPlan: [{action: 'order bnp', citations: ['doc-bnp', 'doc-absent']}],
  }, {mode: 'merge'})
  assert.deepEqual(planMerged.managementPlan, [{action: 'Order BNP', citations: ['doc-bnp', 'doc-absent']}])
  assert.deepEqual(service.citations(), ['doc-bnp', 'doc-absent'])
  assert.deepEqual(service.unresolved(), ['doc-absent'], '未解析引用必须按真实文档 id 报告冲突')

  const mergedAssembly = await ctx.systemPrompt.assemble({})
  const mergedSection = findSection(mergedAssembly, 'amieMxState.state')
  assert.ok(mergedSection, '第二次 assemble 必须保留状态段落')
  assert.ok(mergedSection.text.includes('  - Pneumonia'), '合并结果必须进入下一次组装的提示文本')
  assert.equal(
    mergedSection.text.split('\n').filter((line) => line === '  - COPD').length,
    1,
    '同一诊断在合并后只能出现一次（大小写不敏感去重）',
  )
  assert.ok(mergedSection.text.includes('Order BNP [doc-bnp; doc-absent]'), '计划引用的并集必须出现在提示文本')
  assert.ok(mergedSection.text.includes('revision: 3'), '三次实际修订后的版本号必须是 3')

  // 反例/边界：访视回退、空摘要、错误类型、缺字段文档都必须被拒绝，且不污染状态。
  assert.throws(() => service.update({visit: 1}), RangeError)
  assert.throws(() => service.update({patientSummary: '   '}), TypeError)
  assert.throws(() => service.update({differentialDiagnosis: 'COPD'}), TypeError)
  assert.throws(() => service.setDocuments([{id: 'doc-no-text'}]), TypeError)
  const stable = service.getState()
  assert.equal(stable.visit, 2, '被拒绝的访视回退不得改变状态')
  assert.equal(stable.revision, 3, '被拒绝的补丁不得改变版本')
  assert.deepEqual(stable.differentialDiagnosis, ['Heart failure', 'COPD', 'Pneumonia'])
  assert.equal(service.getDocuments().length, 3, '被拒绝的文档写入不得清空已加载文档')
}

/** 确定性模型驱动的真实 Agent 回合：状态在回合前写入，必须改变该回合模型可见上下文。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.ok(typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'), '必须提供真实 Entry 身份')
  const service = stateService(ctx, assert)
  const baseline = await ctx.systemPrompt.assemble({})
  assert.ok(findSection(baseline, 'amieMxState.state'), '集成 Profile 中必须装载状态段落')
  assert.ok(findContext(baseline, 'amieMxState.documents'), '集成 Profile 中必须装载文档 context')

  const seen = {}
  await runTask({
    prompt: 'Visit 2 follow-up. Summarise the persistent state and the next management step.',
    responses: ['Visit 2 state acknowledged.'],
    before() {
      service.update({
        visit: 2,
        patientSummary: 'INTEG-V2 summary: 58-year-old with exertional dyspnea',
        differentialDiagnosis: ['Heart failure', 'COPD'],
        managementPlan: [{action: 'Order BNP', citations: ['int-doc-bnp']}],
      })
      service.setDocuments([{id: 'int-doc-bnp', text: 'INTEG-DOC BNP guidance body'}])
      seen.visitBeforeTurn1 = service.getState().visit
    },
    after(agent, result) {
      const text = modelText(result.requests)
      seen.turn1 = text
      seen.turn1Requests = result.requests.length
      seen.turn1Events = result.events.map((event) => event.type)
      assert.ok(text.includes('[amieMxState]'), '真实模型请求必须包含插件前缀的状态段落')
      assert.ok(text.includes('INTEG-V2 summary: 58-year-old with exertional dyspnea'), '回合前写入的患者摘要必须进入模型上下文')
      assert.ok(text.includes('visit: 2'), '真实回合必须看到当前访视号')
      assert.ok(text.includes('  - Heart failure'), '回合前写入的鉴别诊断必须进入模型上下文')
      assert.ok(text.includes('Order BNP [int-doc-bnp]'), '回合前写入的管理计划必须进入模型上下文')
      assert.ok(text.includes('<<<doc id="int-doc-bnp">>>'), '预算内的引用文档必须作为 context 注入真实请求')
      assert.ok(seen.turn1Events.includes('turn/start') && seen.turn1Events.includes('turn/end'))
    },
  })
  assert.equal(seen.visitBeforeTurn1, 2)

  await runTask({
    prompt: 'Visit 3: revise the shared state and report the merged differential diagnosis.',
    responses: ['Visit 3 merged state acknowledged.'],
    before() {
      seen.visitPersisted = service.getState().visit
      seen.revisionPersisted = service.getState().revision
      service.update({visit: 3, differentialDiagnosis: ['copd', 'Pneumonia']}, {mode: 'merge'})
    },
    after(agent, result) {
      const text = modelText(result.requests)
      seen.turn2 = text
      seen.turn2Requests = result.requests.length
      assert.ok(text.includes('visit: 3'), '状态推进后新的真实回合必须看到新访视号')
      assert.ok(text.includes('  - Pneumonia'), '合并后的诊断必须进入新的真实回合上下文')
      assert.equal(
        text.split('\n').filter((line) => line === '  - COPD').length,
        1,
        '跨回合合并后不得重复注入同一诊断',
      )
      assert.ok(text.includes('INTEG-V2 summary: 58-year-old with exertional dyspnea'), '患者摘要必须跨真实回合持久保留')
      assert.ok(text.includes('<<<doc id="int-doc-bnp">>>'), '已注册的引用文档必须跨真实回合保留')
      assert.ok(result.events.some((event) => event.type === 'turn/end'))
    },
  })

  assert.equal(seen.visitPersisted, 2, '状态必须跨真实 Agent 回合持久，而不是每次 assemble 重建')
  assert.equal(seen.revisionPersisted, 1, '跨回合保留的版本号必须与首次写入一致')
  assert.ok(seen.turn1Requests >= 1 && seen.turn2Requests >= 1)
  assert.notEqual(seen.turn1, seen.turn2, '不同真实状态必须产生不同的模型可见上下文')
  assert.equal(seen.turn1.includes('Pneumonia'), false, '访视 2 的上下文不得提前包含后续修订内容')
  assert.deepEqual(service.getState().differentialDiagnosis, ['Heart failure', 'COPD', 'Pneumonia'])
  assert.equal(service.getState().visit, 3)
}