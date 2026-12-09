// 独立验收：contextMemory —— AMAR-Net LSR 检索记忆 + KV-cache 量化预算注入。
// 只经当前已安装插件在真实 DSH Profile 中注册的服务、systemPrompt 与真实 Agent 回合验证机制；
// 不导入插件源码、不复制自测、不构造 fake ctx、不调用外部模型。

const LSR_RE = /(lsr|statevector|retriev)/i
const KV_RE = /(kv[\s_-]*cache|quantiz|bit[\s_-]*channel)/i

/** 已解析的上下文/章节贡献（text 为真实字符串时才计入）。 */
function assembledParts(assembled) {
  const out = []
  for (const group of ['contexts', 'sections']) {
    if (!Array.isArray(assembled?.[group])) continue
    for (const part of assembled[group]) {
      if (part && typeof part.name === 'string' && typeof part.text === 'string') out.push(part)
    }
  }
  return out
}

/** 插件注入的 LSR/KV 记忆贡献。 */
function memoryParts(assembled) {
  return assembledParts(assembled).filter((part) => LSR_RE.test(part.text) || KV_RE.test(part.text))
}

function memoryText(assembled) {
  return memoryParts(assembled)
    .map((part) => String(part.text))
    .join('\n')
}

/** 只抽取模型请求 messages[].content 中的文本块，不递归整个请求对象。 */
function requestText(request) {
  const blocks = []
  for (const message of request?.messages || []) {
    if (typeof message?.content === 'string') {
      blocks.push(message.content)
      continue
    }
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (typeof block === 'string') blocks.push(block)
      else if (block && block.type === 'text' && typeof block.text === 'string') blocks.push(block.text)
    }
  }
  return blocks
}

function occurrences(hay, needle) {
  return String(hay).split(String(needle)).length - 1
}

/** 量化预算摘要必须是带计算数字的行。 */
function hasNumericBudgetLine(text) {
  return String(text)
    .split('\n')
    .some((line) => KV_RE.test(line) && /\d/.test(line))
}

/** 任一消息块文本（含 assistant/message 事件）拼接，用于事件侧断言。 */
function eventMessageText(event) {
  const content = event?.type === 'user/message' ? event?.data?.content : event?.data?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : block && block.type === 'text' ? block.text || '' : ''))
    .join('\n')
}

/**
 * 从真实注册的动态上下文名前缀推导服务名，经 ctx.reflect.get 读取已安装实例的服务。
 * 不枚举 reflect.store（键为 Symbol），也不重新 apply 插件。
 */
function driverOf(ctx, assembled) {
  const candidates = []
  for (const part of memoryParts(assembled)) {
    const name = String(part.name || '')
    const prefix = name.includes('.') ? name.split('.')[0] : ''
    if (prefix) candidates.push(prefix + 'Service', prefix)
  }
  candidates.push('contextMemoryService')
  const seen = new Set()
  for (const name of candidates) {
    if (!name || seen.has(name)) continue
    seen.add(name)
    let value
    try {
      value = ctx.reflect.get(name)
    } catch {
      continue
    }
    if (
      value &&
      typeof value.retrieve === 'function' &&
      typeof value.budget === 'function' &&
      typeof value.snapshot === 'function'
    ) {
      return {name, service: value}
    }
  }
  return undefined
}

const FIXTURE_DOCS = [
  {id: 'aligned-x', vector: [1, 0, 0, 0]},
  {id: 'aligned-y', vector: [0, 1, 0, 0]},
  {id: 'blend-a', vector: [0.6, 0.8, 0, 0]},
  {id: 'blend-b', vector: [0.8, 0.6, 0, 0]},
]

/** 结构预测：LSR 的真实状态必须经已安装实例写入，并立即重渲染进下一次真实 assemble。 */
export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory')

  // ---- 阶段 1：真实注册面 + 服务发现 ----
  const assembledBefore = await ctx.systemPrompt.assemble({})
  const parts = memoryParts(assembledBefore)
  assert.equal(
    parts.length,
    1,
    'systemPrompt.assemble({}) must expose exactly one plugin memory context; got ' +
      JSON.stringify(assembledParts(assembledBefore).map((part) => part.name))
  )
  assert.match(
    String(parts[0].name),
    /^[A-Za-z][\w-]*\./,
    'dynamic memory context must carry a plugin name prefix: ' + String(parts[0].name)
  )
  const initialText = memoryText(assembledBefore)
  assert.ok(initialText.trim().length > 0, 'dynamic memory context must render its state')

  const driver = driverOf(ctx, assembledBefore)
  assert.ok(
    driver,
    'plugin must expose its memory state through a real registered DSH service ' +
      '(retrieve/budget/snapshot); none readable via ctx.reflect.get'
  )
  const service = driver.service
  const snapshotBefore = await service.snapshot()
  assert.ok(
    snapshotBefore && Number.isInteger(snapshotBefore.retrievals),
    'snapshot() must expose an integer retrieval counter'
  )

  // ---- 阶段 2：LSR 重排 —— 确定性 PCA 投影 + L2 归一化 + 平方内积 top-K ----
  let calls = 0
  const hitsX = await service.retrieve([1, 0, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 2})
  calls += 1
  assert.ok(Array.isArray(hitsX), 'retrieve must return ranked hits')
  assert.equal(hitsX.length, 2, 'topK=2 must return exactly 2 hits')
  assert.equal(hitsX[0].id, 'aligned-x', 'query aligned with x must rank aligned-x first')
  assert.deepEqual(hitsX.map((hit) => hit.rank), [1, 2], 'ranks must be 1..topK')
  assert.ok(hitsX[0].score >= hitsX[1].score, 'fidelity scores must be non-increasing')
  assert.ok(
    Math.abs(hitsX[0].score - 1) < 1e-9,
    'a document collinear with the query must reach fidelity 1 (L2 normalized, squared inner product); got ' +
      hitsX[0].score
  )

  const hitsXRepeat = await service.retrieve([1, 0, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 2})
  calls += 1
  assert.deepEqual(
    hitsXRepeat.map((hit) => [hit.id, hit.score]),
    hitsX.map((hit) => [hit.id, hit.score]),
    'LSR ranking must be deterministic for identical inputs (fixed seed)'
  )

  const hitsY = await service.retrieve([0, 1, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 2})
  calls += 1
  assert.equal(hitsY[0].id, 'aligned-y', 'query aligned with y must rank aligned-y first')
  assert.ok(Math.abs(hitsY[0].score - 1) < 1e-9, 'orthonormal axis query must still reach fidelity 1')
  assert.notEqual(hitsY[0].id, hitsX[0].id, 'top-1 must change when the query changes')

  let dimRejected = false
  try {
    await service.retrieve([1, 0], FIXTURE_DOCS)
  } catch {
    dimRejected = true
  }
  assert.ok(dimRejected, 'retrieve must reject candidates whose dimension differs from the query')

  let topKRejected = false
  try {
    await service.retrieve([1, 0, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 0})
  } catch {
    topKRejected = true
  }
  assert.ok(topKRejected, 'retrieve must reject a non-positive topK')

  // PCA 投影 + 余弦对候选顺序不变：先以逆序候选检索，再以原序检索同样的候选集。
  const reversed = await service.retrieve([1, 0, 0, 0], [...FIXTURE_DOCS].reverse(), {dim: 2, topK: 10})
  calls += 1

  // 独立数学核对：候选集去均值后只张成 x-y 平面，dim=2 覆盖该子空间，
  // 故每个文档的平方余弦与所选正交基无关，可独立算出期望值。
  // 这里最后一次检索即阶段 4 观察的最新状态。
  const wide = await service.retrieve([1, 0, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 10})
  calls += 1
  assert.deepEqual(
    wide.map((hit) => hit.id),
    ['aligned-x', 'aligned-y', 'blend-a', 'blend-b'],
    'fidelity ordering must follow the hand-computed squared cosines of the centered vectors'
  )
  const expectedFidelity = {'aligned-x': 1, 'aligned-y': 144 / 169, 'blend-a': 9 / 13, 'blend-b': 4 / 13}
  for (const hit of wide) {
    assert.ok(
      Math.abs(hit.score - expectedFidelity[hit.id]) < 1e-6,
      `${hit.id} fidelity must equal the independently derived squared cosine; got ${hit.score}, expected ${expectedFidelity[hit.id]}`
    )
    assert.ok(hit.score >= 0 && hit.score <= 1 + 1e-9, 'squared cosine on the unit sphere is within [0,1]')
  }
  assert.equal(wide.length, FIXTURE_DOCS.length, 'topK above candidate count must clamp, not overrun')

  assert.deepEqual(reversed.map((hit) => hit.id), wide.map((hit) => hit.id), 'LSR ordering must not depend on candidate order')
  for (const hit of reversed) {
    const reference = wide.find((candidate) => candidate.id === hit.id)
    assert.ok(
      reference && Math.abs(hit.score - reference.score) < 1e-9,
      `${hit.id} fidelity must be invariant to candidate order`
    )
  }

  // ---- 阶段 3：KV-cache 量化预算（独立算盘，channels = K+V） ----
  const spec = {tokens: 1024, layers: 4, heads: 8, headDim: 64, bitsPerChannel: 3}
  const channels = spec.tokens * spec.layers * spec.heads * spec.headDim * 2
  const expectedFp16 = channels * 2
  const expectedQuant = Math.ceil((channels * spec.bitsPerChannel) / 8)
  const budget = await service.budget(spec)
  assert.equal(budget.channels, channels, 'K and V channels must be tokens*layers*heads*headDim*2')
  assert.equal(budget.fp16Bytes, expectedFp16, 'fp16 footprint must be channels*2 bytes')
  assert.equal(budget.quantBytes, expectedQuant, 'quantized footprint must be ceil(channels*bits/8) bytes')
  assert.ok(Math.abs(budget.ratio - expectedFp16 / expectedQuant) < 1e-9, 'compression ratio must be fp16/quant')
  assert.equal(budget.bitsPerChannel, 3)

  const low = await service.budget({...spec, bitsPerChannel: 2.5})
  const high = await service.budget({...spec, bitsPerChannel: 3.5})
  assert.equal(low.bitsPerChannel, 2.5, 'fractional 2.5 bit/channel target (paper range) must be accepted')
  assert.equal(high.bitsPerChannel, 3.5, 'fractional 3.5 bit/channel target (paper range) must be accepted')
  assert.equal(low.quantBytes, Math.ceil((channels * 2.5) / 8), '2.5-bit footprint must follow the same ceil formula')
  assert.equal(high.quantBytes, Math.ceil((channels * 3.5) / 8), '3.5-bit footprint must follow the same ceil formula')
  assert.ok(low.quantBytes < high.quantBytes, 'fewer bits/channel must need fewer bytes')
  assert.ok(low.ratio > high.ratio, 'fewer bits/channel must yield a larger compression ratio')

  let tokensRejected = false
  try {
    await service.budget({tokens: 0, layers: 1, heads: 1, headDim: 1})
  } catch {
    tokensRejected = true
  }
  assert.ok(tokensRejected, 'budget must reject a non-positive token count')

  let bitsRejected = false
  try {
    await service.budget({tokens: 1, layers: 1, heads: 1, headDim: 1, bitsPerChannel: 0})
  } catch {
    bitsRejected = true
  }
  assert.ok(bitsRejected, 'budget must reject a non-positive bits/channel target')

  // ---- 阶段 4：状态 → 上下文 的前后对照（按真实调用顺序，不制造虚假差异） ----
  const retrievalText = memoryText(await ctx.systemPrompt.assemble({}))
  const latestId = wide[0].id
  assert.ok(retrievalText.includes(latestId), 'latest retrieval hits must appear in the assembled context')
  assert.equal(occurrences(retrievalText, latestId), 1, 'each latest hit must be rendered exactly once')
  for (const hit of wide) {
    assert.equal(occurrences(retrievalText, `id=${hit.id}`), 1, `every clamped hit must render once: ${hit.id}`)
  }
  assert.ok(hasNumericBudgetLine(retrievalText), 'assembled context must carry a numeric quantization budget summary')
  assert.ok(retrievalText.includes(String(high.quantBytes)), 'the latest 3.5-bit footprint must be rendered')

  // 无状态变更的两次 assemble 必须给出相同文本（旧检查此处要求不同，前提自相矛盾）。
  const stableText = memoryText(await ctx.systemPrompt.assemble({}))
  assert.equal(
    stableText,
    retrievalText,
    'assembling twice without a service call must not change the rendered memory text'
  )

  // 真正的前后对照：先有一次预算状态变更，再一次 assemble。
  const nextSpec = {tokens: 512, layers: 2, heads: 4, headDim: 32, bitsPerChannel: 2.5}
  const nextChannels = nextSpec.tokens * nextSpec.layers * nextSpec.heads * nextSpec.headDim * 2
  const nextBudget = await service.budget(nextSpec)
  assert.equal(nextBudget.channels, nextChannels, 'refreshed budget must recompute channels from the new spec')
  assert.equal(nextBudget.quantBytes, Math.ceil((nextChannels * 2.5) / 8))
  const budgetText = memoryText(await ctx.systemPrompt.assemble({}))
  assert.notEqual(
    budgetText,
    retrievalText,
    'computing a new budget must change the assembled context'
  )
  assert.ok(budgetText.includes(String(nextBudget.quantBytes)), 'the refreshed footprint must be rendered')
  assert.ok(
    !budgetText.includes(`quant=${high.quantBytes}B`),
    'the superseded budget line must not survive the refresh'
  )
  assert.equal(budgetText, memoryText(await ctx.systemPrompt.assemble({})), 'the refreshed rendering must be stable')

  // 最新检索同样替换而非累积。
  const refreshed = await service.retrieve([0, 1, 0, 0], FIXTURE_DOCS, {dim: 2, topK: 1})
  calls += 1
  assert.equal(refreshed.length, 1, 'topK=1 must return one hit')
  const refreshedText = memoryText(await ctx.systemPrompt.assemble({}))
  assert.notEqual(refreshedText, budgetText, 'a new retrieval must change the assembled context')
  assert.ok(refreshedText.includes('id=aligned-y'), 'the refreshed hit must be rendered')
  assert.equal(occurrences(refreshedText, 'id=aligned-y'), 1, 'the refreshed hit must render exactly once')
  assert.ok(
    !refreshedText.includes('id=aligned-x'),
    'superseded retrieval hits must not remain in the rendered context'
  )

  // ---- 阶段 5：真实状态快照与计数 ----
  const snapshot = await service.snapshot()
  assert.equal(
    snapshot.retrievals,
    snapshotBefore.retrievals + calls,
    'snapshot must count exactly the successful retrievals (rejected calls must not count)'
  )
  assert.ok(Array.isArray(snapshot.lastRetrieval?.hits), 'snapshot must persist the last retrieval state')
  assert.equal(snapshot.lastRetrieval.hits[0]?.id, 'aligned-y', 'snapshot must retain the latest ranking')
  assert.equal(snapshot.lastBudget?.quantBytes, nextBudget.quantBytes, 'snapshot must persist the latest budget')
}

/** 全新真实 Profile：宿主驱动记忆状态后，机制必须改变真实 Agent 回合的模型可见上下文。 */
export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory')

  const assembled = await ctx.systemPrompt.assemble({})
  const driver = driverOf(ctx, assembled)
  assert.ok(driver, 'real memory service must be registered and readable via ctx.reflect.get')
  const service = driver.service

  const tag = 'c' + Date.now().toString(36).slice(-6)
  const controlId = 'ctl-doc-' + tag
  const taskId = 'task-doc-' + tag
  const refreshedId = 'next-doc-' + tag
  const docsFor = (hitId, prefix) => [
    {id: hitId, vector: [0, 1, 0, 0]},
    {id: prefix + '-x', vector: [1, 0, 0, 0]},
    {id: prefix + '-a', vector: [0.6, 0.8, 0, 0]},
    {id: prefix + '-b', vector: [0.8, 0.6, 0, 0]},
  ]

  // ---- 阶段 1：先经真实服务写入对照状态，并确认它进入真实 Prompt 组装 ----
  const controlHits = await service.retrieve([0, 1, 0, 0], docsFor(controlId, 'ctl-noise'), {dim: 2, topK: 1})
  assert.equal(controlHits[0].id, controlId, 'control retrieval must rank the aligned control document first')
  const controlText = memoryText(await ctx.systemPrompt.assemble({}))
  assert.ok(controlText.includes(controlId), 'host-driven retrieval state must be re-rendered by systemPrompt.assemble')

  // ---- 阶段 2：真实 Agent 回合；before 经真实服务写入任务记忆状态 ----
  let plan1
  const first = await runTask({
    prompt: 'Summarize the current session memory state for the clinical question.',
    responses: ['Session memory state recorded.'],
    async before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before() must receive a real native agent')
      for (const method of ['cancel', 'whenIdle', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', 'native agent handle must expose ' + method + '()')
      }
      const hits = await service.retrieve([0, 1, 0, 0], docsFor(taskId, 'task-noise'), {dim: 2, topK: 1})
      assert.equal(hits[0].id, taskId, 'task retrieval must rank the y-aligned task document first')
      plan1 = await service.budget({tokens: 2048, layers: 8, heads: 4, headDim: 32, bitsPerChannel: 2.5})
      const channels = 2048 * 8 * 4 * 32 * 2
      assert.equal(plan1.channels, channels, 'task budget channels must be computed independently')
      assert.equal(plan1.quantBytes, Math.ceil((channels * 2.5) / 8), 'task budget bytes must match the paper formula')
      assert.ok(plan1.ratio > 5, '2.5 bit/channel must still compress the fp16 cache substantially')
      const snapshot = await service.snapshot()
      assert.equal(snapshot.lastRetrieval.hits[0]?.id, taskId, 'the real service must retain the task retrieval state')
    },
    async after(agent, result) {
      assert.ok(result.requests.length >= 1, 'the integration task must issue a real model request')
      const body = requestText(result.requests[0]).join('\n')
      assert.ok(body.includes(taskId), 'model-visible context must carry the retrieval hit set by before()')
      assert.equal(occurrences(body, taskId), 1, 'the hit must appear exactly once in one model request body')
      assert.ok(!body.includes(controlId), 'the superseded control retrieval must not remain in the task prompt')
      assert.ok(LSR_RE.test(body), 'the LSR retrieval summary must reach the model')
      assert.ok(KV_RE.test(body), 'the KV-cache budget summary must reach the model')
      assert.ok(hasNumericBudgetLine(body), 'the model must see computed quantization numbers, not a placeholder')
      assert.ok(body.includes(String(plan1.quantBytes)), 'the computed quantized footprint set in before() must reach the model')
      const assistant = result.events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistant.length >= 1, 'the turn must persist an assistant message')
      assert.ok(
        assistant.some((event) => eventMessageText(event).includes('Session memory state recorded.')),
        'the persisted assistant message must be the deterministic response'
      )
      const snapshot = await service.snapshot()
      assert.equal(typeof snapshot.lastBudget?.ratio, 'number', 'the real service must retain the budget it injected')
      assert.equal(snapshot.lastBudget.quantBytes, plan1.quantBytes, 'the injected budget must be the service budget')
    },
  })

  // ---- 阶段 3：刷新记忆后，另一个真实回合必须看到新状态而非旧状态 ----
  let plan2
  const second = await runTask({
    prompt: 'Summarize it again after the refresh.',
    responses: ['Refreshed memory state recorded.'],
    async before(agent) {
      const hits = await service.retrieve([0, 1, 0, 0], docsFor(refreshedId, 'next-noise'), {dim: 2, topK: 1})
      assert.equal(hits[0].id, refreshedId, 'refresh retrieval must rank the new document first')
      plan2 = await service.budget({tokens: 1024, layers: 4, heads: 8, headDim: 64, bitsPerChannel: 3.5})
      assert.equal(plan2.quantBytes, Math.ceil((1024 * 4 * 8 * 64 * 2 * 3.5) / 8), 'refresh budget must match the formula')
      assert.ok(plan2.ratio < plan1.ratio, 'more bits per channel must lower the compression ratio')
      assert.ok(agent && typeof agent.whenIdle === 'function', 'before() must receive a native SDK agent handle')
    },
    async after(agent, result) {
      assert.ok(result.requests.length >= 1, 'the refresh task must issue a real model request')
      const body = requestText(result.requests[0]).join('\n')
      assert.ok(body.includes(refreshedId), 'the refreshed context must reach the second real turn')
      assert.equal(occurrences(body, refreshedId), 1, 'the refreshed hit must appear exactly once')
      assert.ok(!body.includes(taskId), 'the previous retrieval hit must be superseded in the second turn')
      assert.ok(body.includes(String(plan2.quantBytes)), 'the refreshed budget numbers must reach the second turn')
      assert.ok(hasNumericBudgetLine(body), 'the second turn must still carry a computed budget line')
      const snapshot = await service.snapshot()
      assert.equal(snapshot.lastBudget.quantBytes, plan2.quantBytes, 'the refreshed budget must be the service state')
    },
  })

  assert.equal(first.events.some((event) => event.type === 'turn/end'), true, 'first task must end a real turn')
  assert.equal(second.events.some((event) => event.type === 'turn/end'), true, 'second task must end a real turn')
}