// LOCKED: false
/**
 * 独立验收：RareAgents 动态记忆插件（role=contextMemory）。
 *
 * 数据：真实 DSH 上下文中由 apply() 注册的提示上下文与记忆服务；算法：先用真实
 * systemPrompt.assemble 证明插件已加载，再通过服务写入/检索并核对组装出的提示文本，
 * 最后用真实确定性 Agent 回合证明检索结果进入模型实际请求。
 *
 * 本文件不导入插件源码或自测，不构造假 ctx，不调用 apply，不检查文件名/哈希。
 */

const CONTEXT_NAME = 'rareagents-dynamic-memory:retrieved-memory'
// apply() 返回值不会被 DSH 注册为服务；插件必须用 ctx.provide 暴露以下名称之一。
const SERVICE_NAMES = ['rareagents-dynamic-memory', 'rareagentsDynamicMemory']
const MEMORY_PREFIX = 'Retrieved long-term memory (advisory context only; verify before use):'

function memoryService(ctx, assert) {
  for (const name of SERVICE_NAMES) {
    const service = ctx.reflect.get(name)
    if (service && typeof service === 'object') return service
  }
  assert.fail(
    'role=contextMemory 未暴露可从真实 ctx 访问的记忆服务：apply() 只 return 服务对象不会注册服务；' +
    '必须调用 ctx.provide("rareagents-dynamic-memory", service)（或 ctx.provide("rareagentsDynamicMemory", service)）。',
  )
}

function contextText(assembly) {
  const contexts = Array.isArray(assembly?.contexts) ? assembly.contexts : []
  return contexts
    .filter((entry) => entry?.name === CONTEXT_NAME)
    .map((entry) => (typeof entry.text === 'string' ? entry.text : ''))
    .join('\n')
}

function registeredContext(assembly, assert) {
  const matches = (Array.isArray(assembly?.contexts) ? assembly.contexts : [])
    .filter((entry) => entry?.name === CONTEXT_NAME)
  assert.equal(matches.length, 1, `真实提示上下文中应恰好有一个 ${CONTEXT_NAME}`)
  assert.equal(typeof matches[0].text, 'string', `${CONTEXT_NAME} 必须提供字符串 text`)
  return matches[0]
}

function requestText(request) {
  const parts = []
  for (const message of Array.isArray(request?.messages) ? request.messages : []) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function countOccurrences(text, needle) {
  let count = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(needle, from)
    if (index < 0) return count
    count += 1
    from = index + needle.length
  }
}

function assistantText(events) {
  const event = [...(Array.isArray(events) ? events : [])]
    .reverse()
    .find((item) => item?.type === 'assistant/message')
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 运行时：真实服务状态 + 真实 assemble 文本，覆盖声明的全部记忆机制与输入拒绝。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory', '该 Entry 的 role 必须是 contextMemory')

  const initial = await ctx.systemPrompt.assemble({})
  registeredContext(initial, assert)
  assert.equal(contextText(initial), '', '插件刚加载且没有检索结果时，动态记忆上下文必须为空')

  const memory = memoryService(ctx, assert)
  for (const method of [
    'addCase', 'retrieveDiagnosis', 'addVisit', 'retrieveTreatment',
    'recordDecision', 'peekPending', 'clearPending', 'stats',
  ]) {
    assert.equal(typeof memory[method], 'function', `记忆服务必须提供 ${method}()`)
  }

  const tag = globalThis.crypto.randomUUID().slice(0, 8)

  // 诊断检索：Top-K、余弦排序、同分 id 决定顺序、默认 k=5、待注入状态与真实提示文本。
  const diagNs = `acceptance-diag-${tag}`
  const cases = [
    ['c1', [1, 0], 'Brugada syndrome'],
    ['c2', [0.8, 0.2], 'Long QT syndrome'],
    ['a', [0.6, 0.8], 'Sarcoidosis'],
    ['b', [0.6, 0.8], 'Amyloidosis'],
    ['z', [0.2, 0.8], 'Myocarditis'],
    ['c3', [0, 1], 'Healthy control'],
  ]
  for (const [id, vector, diagnosis] of cases) {
    assert.equal(memory.addCase(diagNs, {id, vector, diagnosis}), true, `addCase(${id}) 应写入`)
  }
  assert.equal(
    memory.addCase(diagNs, {id: 'c1', vector: [1, 0], diagnosis: 'Brugada syndrome'}),
    false,
    '同一 (id, diagnosis) 再次写入必须被判为重复',
  )

  const hits = memory.retrieveDiagnosis(diagNs, [1, 0])
  assert.deepEqual(
    hits.map((hit) => hit.id),
    ['c1', 'c2', 'a', 'b', 'z'],
    '默认 Top-5 必须按余弦相似度降序，同分按 id 升序，并排除最低分病例',
  )
  assert.equal(hits[0].score, 1, '与查询向量完全一致的病例相似度应为 1')
  assert.equal(hits[0].entry.diagnosis, 'Brugada syndrome')
  assert.equal(memory.peekPending(diagNs).diagnosis.length, 5, '检索结果必须登记为待注入上下文')

  const diagText = contextText(await ctx.systemPrompt.assemble({}))
  assert.ok(diagText.startsWith(MEMORY_PREFIX), '非空检索结果必须生成带“仅作参考”声明的动态记忆块')
  assert.ok(diagText.includes(`[${diagNs}] similar prior cases:`), '动态记忆块必须包含命名空间与机制标签')
  assert.ok(
    diagText.includes('1. [c1] diagnosis: Brugada syndrome (similarity 1.0000)'),
    '动态提示文本必须包含真实检索到的病例及相似度',
  )
  assert.ok(diagText.includes('[c2] diagnosis: Long QT syndrome'))
  assert.ok(!diagText.includes('[c3]'), 'Top-5 之外的病例不得进入提示文本')

  memory.clearPending(diagNs)
  assert.deepEqual(memory.peekPending(diagNs), {}, 'clearPending 必须清空待注入状态')
  assert.equal(contextText(await ctx.systemPrompt.assemble({})), '', '清空待注入状态后动态记忆上下文必须为空')
  assert.equal(memory.stats(diagNs).cases, 6, 'clearPending 只清待注入状态，不得删除病例')

  // 治疗检索：第 n 次之前的纵向切片、既往用药去重、真实提示文本。
  const txNs = `acceptance-tx-${tag}`
  assert.equal(memory.addVisit(txNs, 'p1', {
    visitId: 'v1', diagnoses: ['Lupus nephritis'], medications: ['Heparin', 'Aspirin'],
  }), 1)
  assert.equal(memory.addVisit(txNs, 'p1', {
    visitId: 'v2', diagnoses: ['Lupus nephritis'], medications: ['Aspirin', 'Insulin'],
  }), 2)
  assert.equal(memory.addVisit(txNs, 'p1', {
    visitId: 'v3', diagnoses: ['Rheumatoid arthritis'], medications: ['Methotrexate'],
  }), 3)

  const treatment = memory.retrieveTreatment(txNs, 'p1', 3)
  assert.deepEqual(treatment.priorVisits.map((visit) => visit.visitId), ['v1', 'v2'], '第 3 次就诊只能注入前两次')
  assert.deepEqual(treatment.priorMeds, ['Heparin', 'Aspirin', 'Insulin'], '既往用药必须去重并保持首次出现顺序')

  const txText = contextText(await ctx.systemPrompt.assemble({}))
  assert.ok(txText.includes(`[${txNs}] longitudinal history:`), '纵向病史必须进入动态记忆块')
  assert.ok(txText.includes('prior visits: 2'))
  assert.ok(txText.includes('- v1: Lupus nephritis'))
  assert.ok(txText.includes('prior medications: Heparin, Aspirin, Insulin'))
  assert.ok(!txText.includes('- v3:'), '当前就诊不得出现在既往病史中')
  assert.ok(!txText.includes('Methotrexate'), '当前就诊的用药不得出现在既往用药中')

  const single = memory.retrieveTreatment(txNs, 'p1', 1)
  assert.deepEqual(single.priorVisits, [], '第 1 次就诊没有既往记录')
  assert.deepEqual(single.priorMeds, [], '第 1 次就诊没有既往用药')
  assert.equal(contextText(await ctx.systemPrompt.assemble({})), '', '空纵向检索不得生成提示块')
  memory.clearPending(txNs)

  // 决策写回：真实服务去重、容量上限、最近写入保留、无向量决策不破坏既有检索。
  const capNs = `acceptance-cap-${tag}`
  assert.equal(memory.recordDecision(capNs, 'R0', 'A0', {vector: [1, 0]}), true)
  assert.equal(memory.recordDecision(capNs, 'R0', 'A0', {vector: [1, 0]}), false, '同一 (R, A) 必须判重')
  assert.equal(memory.recordDecision(capNs, 'R0', 'A0-other', {vector: [1, 0]}), true, '同一输入的不同决策必须可写回')
  for (let index = 1; index <= 500; index += 1) {
    assert.equal(
      memory.recordDecision(capNs, `R${index}`, `A${index}`, {vector: [0.001, 1 + index / 1e6]}),
      true,
    )
  }
  assert.equal(memory.stats(capNs).cases, 500, '声明默认容量上限 500：写入 502 条后必须裁剪到 500')
  const newest = memory.retrieveDiagnosis(capNs, [0.001, 1.0005], 5)
  assert.equal(newest[0].label, 'R500', '容量裁剪必须保留最近写入的决策')
  const oldest = memory.retrieveDiagnosis(capNs, [1, 0], 5)
  assert.ok(oldest.every((hit) => hit.label !== 'R0'), '容量裁剪必须移除最早写入的决策')

  const noVectorNs = `acceptance-novec-${tag}`
  assert.equal(memory.addCase(noVectorNs, {id: 'valid', vector: [1, 0], diagnosis: 'Valid case'}), true)
  assert.equal(memory.recordDecision(noVectorNs, 'R', 'A'), true, '未带向量的 (R, A) 决策也必须允许写回')
  const resilient = memory.retrieveDiagnosis(noVectorNs, [1, 0])
  assert.deepEqual(resilient.map((hit) => hit.id), ['valid'], '无向量的决策条目不得让既有诊断检索抛错或消失')

  // 输入拒绝：真实服务边界，不依赖自测。
  assert.throws(() => memory.retrieveDiagnosis(diagNs, []), RangeError, '空向量查询必须拒绝')
  assert.throws(() => memory.retrieveDiagnosis(diagNs, [1, 0, 0]), RangeError, '维度不匹配的查询必须拒绝')
  assert.throws(() => memory.addCase(diagNs, {id: 'zero', vector: [0, 0]}), RangeError, '全零向量必须拒绝')
  assert.throws(() => memory.retrieveTreatment(txNs, '', 1), TypeError, '空 patientId 必须拒绝')
  assert.throws(() => memory.retrieveTreatment(txNs, 'p1', 0), RangeError, 'n 必须从 1 开始')
  assert.throws(() => memory.addVisit(txNs, '', {}), TypeError, '空 patientId 必须拒绝')
  assert.throws(() => memory.addCase('', {id: 'x', vector: [1, 0]}), TypeError, '空 namespace 必须拒绝')
}

/** 集成：真实 Agent 回合中，动态记忆必须改变模型实际收到的请求文本。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory', '该 Entry 的 role 必须是 contextMemory')
  assert.equal(typeof runTask, 'function', '集成检查必须由真实 runTask 驱动')

  const initial = await ctx.systemPrompt.assemble({})
  registeredContext(initial, assert)
  assert.equal(contextText(initial), '', '集成起点应为空记忆上下文')

  const memory = memoryService(ctx, assert)
  const tag = globalThis.crypto.randomUUID().slice(0, 8)
  const diagNs = `integration-diag-${tag}`
  const firstPrompt = '患者反复晕厥，心电图提示右束支传导阻滞。请结合既往病例给出最可能的诊断。'
  const firstDecision = 'Brugada syndrome'
  let firstText = ''

  // 1) 有检索结果：真实 Agent 请求中必须出现病例与“仅作参考”声明，且只出现一次。
  const first = await runTask({
    prompt: firstPrompt,
    responses: [firstDecision],
    before: () => {
      assert.equal(memory.addCase(diagNs, {
        id: 'case-A', vector: [1, 0], diagnosis: firstDecision, label: 'Brugada prior case',
      }), true)
      const hits = memory.retrieveDiagnosis(diagNs, [1, 0], 1)
      assert.equal(hits.length, 1)
      assert.equal(hits[0].entry.label, 'Brugada prior case')
    },
    after: (_agent, {requests, events}) => {
      assert.ok(requests.length > 0, '真实 Agent 回合必须发出模型请求')
      firstText = requestText(requests[0])
      assert.ok(firstText.includes(MEMORY_PREFIX), '病例检索结果必须进入模型实际请求')
      assert.ok(firstText.includes('Brugada prior case'), '模型请求必须包含真实病例标签')
      assert.ok(firstText.includes('diagnosis: Brugada syndrome'), '模型请求必须包含真实病例诊断')
      assert.equal(
        countOccurrences(firstText, 'Retrieved long-term memory'),
        1,
        '单个模型请求中动态记忆块只能出现一次，不能递归或重复注入',
      )
      assert.equal(assistantText(events).trim(), firstDecision, '真实 Agent 回合应产出确定性决策正文')
      assert.equal(memory.peekPending(diagNs).diagnosis.length, 1)

      // 从真实回合的决策正文写回 (R, A)，随后验证写回记忆可再次被检索。
      assert.equal(memory.recordDecision(diagNs, firstPrompt, firstDecision, {vector: [1, 0]}), true)
      assert.equal(memory.recordDecision(diagNs, firstPrompt, firstDecision, {vector: [1, 0]}), false, '重复决策不得二次写回')
      assert.equal(memory.stats(diagNs).cases, 2, '病例与决策各一条记忆')
    },
  })
  assert.ok(first.requests.length > 0)

  // 2) 清空后：同一真实 ctx 中的新一轮请求不得再带旧记忆，证明文本随状态动态生成。
  await runTask({
    prompt: '请用一句话说明当前是否有可用的长期记忆。',
    responses: ['当前没有可用的长期记忆。'],
    before: () => {
      memory.clearPending(diagNs)
      assert.deepEqual(memory.peekPending(diagNs), {})
    },
    after: (_agent, {requests}) => {
      const text = requestText(requests[0])
      assert.ok(!text.includes('Retrieved long-term memory'), '清空后模型请求不得残留动态记忆块')
      assert.ok(!text.includes('Brugada prior case'), '清空后模型请求不得残留旧病例')
    },
  })

  // 3) 写回的决策参与下一次检索：模型请求必须同时看到原病例与 (R, A) 决策。
  await runTask({
    prompt: '请再次给出最可能的诊断。',
    responses: [firstDecision],
    before: () => {
      const hits = memory.retrieveDiagnosis(diagNs, [1, 0], 5)
      assert.equal(hits.length, 2, '病例与写回的决策都应参与检索')
      assert.ok(hits.some((hit) => hit.entry.label === 'Brugada prior case'))
      assert.ok(hits.some((hit) => hit.entry.label === firstPrompt), '写回决策必须携带真实输入 R')
    },
    after: (_agent, {requests}) => {
      const text = requestText(requests[0])
      assert.ok(text.includes(MEMORY_PREFIX))
      assert.ok(text.includes('Brugada prior case'))
      assert.ok(text.includes(firstPrompt), '模型请求必须包含写回决策的输入 R')
      assert.ok(text.includes(firstDecision), '模型请求必须包含写回决策 A')
      assert.equal(countOccurrences(text, 'Retrieved long-term memory'), 1)
    },
  })

  // 4) 治疗检索：真实请求中只出现前两次就诊与去重后的既往用药。
  const txNs = `integration-tx-${tag}`
  await runTask({
    prompt: '患者本次为第 3 次就诊，请结合既往史给出治疗建议。',
    responses: ['继续既往方案，并监测不良反应。'],
    before: () => {
      memory.clearPending(diagNs)
      assert.equal(memory.addVisit(txNs, 'pat-1', {
        visitId: 'visit-1', diagnoses: ['Lupus nephritis'], medications: ['Heparin', 'Aspirin'],
      }), 1)
      assert.equal(memory.addVisit(txNs, 'pat-1', {
        visitId: 'visit-2', diagnoses: ['Lupus nephritis'], medications: ['Aspirin', 'Insulin'],
      }), 2)
      assert.equal(memory.addVisit(txNs, 'pat-1', {
        visitId: 'visit-3', diagnoses: ['Rheumatoid arthritis'], medications: ['Methotrexate'],
      }), 3)
      const retrieved = memory.retrieveTreatment(txNs, 'pat-1', 3)
      assert.deepEqual(retrieved.priorVisits.map((visit) => visit.visitId), ['visit-1', 'visit-2'])
    },
    after: (_agent, {requests}) => {
      const text = requestText(requests[0])
      assert.ok(text.includes('longitudinal history'), '纵向病史必须进入模型实际请求')
      assert.ok(text.includes('prior visits: 2'))
      assert.ok(text.includes('visit-1') && text.includes('visit-2'))
      assert.ok(text.includes('prior medications: Heparin, Aspirin, Insulin'))
      assert.ok(!text.includes('visit-3'), '当前就诊不得进入既往病史')
      assert.ok(!text.includes('Methotrexate'), '当前用药不得进入既往用药')
      assert.ok(!text.includes('Brugada'), '不同命名空间的旧记忆不得泄漏到该请求')
    },
  })
}