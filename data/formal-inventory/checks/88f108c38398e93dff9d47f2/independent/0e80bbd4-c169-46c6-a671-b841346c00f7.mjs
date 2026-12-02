// LOCKED: false
/**
 * 独立验收：PathLoop Persist Agent 的四层经验记忆 + DSH 动态上下文接入。
 *
 * 只调用真实 DSH 宿主服务（ctx.systemPrompt / ctx.reflect / ctx.provide 暴露的服务），
 * 不导入插件源码或自测，不构造假 ctx。契约（同时写入 review.json）：
 *   1. 通过 ctx.systemPrompt.context 注册带插件前缀（pathloop）的动态上下文；
 *   2. 通过 ctx.provide 暴露一个可调用的经验记忆服务（方法名允许别名）；
 *   3. WRITE 把一次决策蒸馏为 traj/tip/skill/tool 层级条目；
 *   4. SELECT 用 [prompt:image:gene] 拼接查询做余弦 TopK 并压缩成参考上下文；
 *   5. MANAGE 合并近重复（stale 淘汰为附加能力）；
 *   6. 信用分配 Â(m)=mean(o|检索到)-mean(o|未检索到)，必须接受分组结果。
 */
const LEVELS = new Set(['traj', 'tip', 'skill', 'tool'])

const OP_CANDIDATES = {
  write: ['write', 'writeMemory', 'remember', 'record', 'store', 'distill', 'distillMemory', 'add', 'append', 'save'],
  select: ['select', 'selectContext', 'retrieve', 'retrieveContext', 'recall', 'search', 'query', 'readContext', 'buildContext'],
  manage: ['manage', 'manageMemory', 'consolidate', 'compact', 'prune', 'maintain', 'dedupe', 'dedup'],
  credit: ['credit', 'applyCredit', 'reinforce', 'assignCredit', 'advantage'],
  snapshot: ['snapshot', 'entries', 'list', 'items', 'inspect', 'dump', 'state', 'memories'],
}

const OP_FALLBACK = {
  write: /(write|remember|record|store|distill|append)/i,
  select: /(select|retrieve|recall|search|query|context|read)/i,
  manage: /(manage|consolidat|compact|prune|maintain|dedup)/i,
  credit: /(credit|reinforc|advantage|assign)/i,
  snapshot: /(snapshot|entries|list|items|inspect|dump|memories)/i,
}

function keysOf(value) {
  try { return Object.keys(value ?? {}) } catch { return [] }
}

function methodNames(target) {
  const out = new Set()
  for (const key of keysOf(target)) {
    try { if (typeof target[key] === 'function') out.add(key) } catch { /* unavailable accessor */ }
  }
  let proto = target
  for (let depth = 0; depth < 5 && proto && proto !== Object.prototype; depth += 1) {
    try {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor') continue
        const descriptor = Object.getOwnPropertyDescriptor(proto, key)
        if (descriptor && typeof descriptor.value === 'function') out.add(key)
      }
    } catch { /* exotic prototype */ }
    try { proto = Object.getPrototypeOf(proto) } catch { proto = null }
  }
  return [...out]
}

function pickOps(target) {
  if (!target || typeof target !== 'object') return {}
  const names = methodNames(target)
  const byLower = new Map(names.map((name) => [name.toLowerCase(), name]))
  const ops = {}
  for (const [op, candidates] of Object.entries(OP_CANDIDATES)) {
    let chosen
    for (const candidate of candidates) {
      if (byLower.has(candidate.toLowerCase())) { chosen = byLower.get(candidate.toLowerCase()); break }
    }
    if (!chosen) chosen = names.find((name) => OP_FALLBACK[op].test(name) && !/^(set|put|on|emit|emitEvent)/i.test(name))
    if (chosen) ops[op] = chosen
  }
  return ops
}

function findMemoryServices(ctx) {
  const names = new Set([
    'pathloopMemoryStore', 'pathloopMemoryService', 'pathloopMemory', 'pathloopMemoryContext',
    'pathloopStore', 'pathloopExperience', 'pathloopMemoryBank',
  ])
  let reflect
  try { reflect = ctx.reflect } catch { reflect = undefined }
  if (reflect) {
    for (const name of keysOf(reflect.props)) names.add(name)
    try {
      for (const impl of Object.values(reflect.store ?? {})) {
        if (impl && typeof impl.name === 'string') names.add(impl.name)
      }
    } catch { /* store shape differs */ }
  }
  const found = []
  for (const name of names) {
    if (!/pathloop|memory|persist|experience|lesson/i.test(name)) continue
    if (/^(systemPrompt|llm|agents|sessions|tools|reflect|sandbox|fs|skills|jobs|skills)$/i.test(name)) continue
    let value
    try { value = ctx[name] } catch { continue }
    if (!value || typeof value !== 'object') continue
    const ops = pickOps(value)
    if (ops.write && ops.select) found.push({ name, value, ops })
  }
  found.sort((a, b) => {
    const prefix = Number(/pathloop/i.test(b.name)) - Number(/pathloop/i.test(a.name))
    return prefix !== 0 ? prefix : Object.keys(b.ops).length - Object.keys(a.ops).length
  })
  return found
}

function flattenEntries(raw) {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    const out = []
    for (const [level, value] of Object.entries(raw)) {
      if (!LEVELS.has(level) || !Array.isArray(value)) continue
      for (const item of value) {
        out.push(item && typeof item === 'object' ? { level: item.level ?? level, ...item } : { level, text: String(item) })
      }
    }
    if (out.length > 0) return out
    if (Array.isArray(raw.items)) return raw.items
    if (Array.isArray(raw.entries)) return raw.entries
  }
  return null
}

function readEntries(service, ops) {
  if (!ops.snapshot) return null
  let raw
  try { raw = service[ops.snapshot]() } catch { return null }
  return flattenEntries(raw)
}

function levelOf(item) { return item?.level ?? item?.layer ?? item?.kind ?? item?.type }
function textOf(item) { return String(item?.text ?? item?.content ?? item?.summary ?? item?.body ?? '') }
function idOf(item) {
  const value = item?.id ?? item?.key ?? item?.name
  return value === undefined || value === null ? null : String(value)
}

function findPluginContext(assembled) {
  const contexts = (assembled && assembled.contexts) || []
  return contexts.find((entry) => /pathloop/i.test(String(entry.name)))
    ?? contexts.find((entry) => /prior experience|reference only|参考/i.test(String(entry.text ?? '')))
}

function selectText(service, ops, query) {
  const output = service[ops.select](query)
  if (typeof output === 'string') return output
  if (output && typeof output.text === 'string') return output.text
  if (Array.isArray(output)) return output.map((item) => textOf(item)).join('\n')
  return null
}

function advantageOf(result) {
  if (typeof result === 'number' && Number.isFinite(result)) return result
  if (result && typeof result === 'object') {
    for (const key of ['advantage', 'aHat', 'a_hat', 'meanAdvantage', 'delta', 'credit', 'value']) {
      if (typeof result[key] === 'number' && Number.isFinite(result[key])) return result[key]
    }
  }
  return null
}

function orderOf(text, firstMarker, secondMarker) {
  const first = text.indexOf(firstMarker)
  const second = text.indexOf(secondMarker)
  if (first < 0) return { first, second }
  if (second < 0) return { first, second }
  return { first, second }
}

/** 数据：真实 ctx 与真实服务；算法：写入/检索/manage/信用分配的行为差分与边界。 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', '真实 DSH ctx 必须存在')
  if (typeof role === 'string') assert.equal(role, 'contextMemory', 'Entry 角色必须是 contextMemory')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', '必须有真实 ctx.systemPrompt 服务')

  const initial = await ctx.systemPrompt.assemble({})
  assert.ok(Array.isArray(initial.contexts), 'assemble 必须返回 contexts 数组')
  assert.ok(findPluginContext(initial), '插件必须通过 ctx.systemPrompt.context 注册带插件前缀的动态上下文')

  const services = findMemoryServices(ctx)
  assert.ok(services.length > 0,
    '插件必须通过 ctx.provide 暴露经验记忆服务（write + select 可调用）；可枚举服务：'
    + keysOf(ctx.reflect?.props ?? {}).filter((name) => /memory|persist|experience|pathloop/i.test(name)).join(','))
  const { name: serviceName, value: store, ops } = services[0]
  assert.equal(typeof store[ops.write], 'function', `服务 ${serviceName} 必须可写记忆`)
  assert.equal(typeof store[ops.select], 'function', `服务 ${serviceName} 必须可检索记忆`)

  // WRITE：一次决策蒸馏为带层级条目。
  store[ops.write]({
    prompt: 'shared clinical review', image: 'zqalphaimageone', gene: 'zqalphageneone',
    draft: 'finding ZQALPHA1 invasive ductal carcinoma with desmoplasia',
    groundTruth: 'invasive ductal carcinoma', runId: 1,
  })
  const afterFirstWrite = readEntries(store, ops)
  assert.ok(Array.isArray(afterFirstWrite) && afterFirstWrite.length > 0, 'WRITE 必须产生可观察的记忆条目')
  for (const item of afterFirstWrite) {
    assert.ok(LEVELS.has(levelOf(item)), '记忆条目层级必须属于 traj/tip/skill/tool，实际 ' + String(levelOf(item)))
  }
  assert.ok(afterFirstWrite.some((item) => textOf(item).includes('ZQALPHA1')), 'WRITE 蒸馏条目必须保留本次决策内容')
  assert.ok(afterFirstWrite.some((item) => levelOf(item) === 'traj'), 'WRITE 必须写入决策轨迹 traj 条目')

  // 动态上下文：写入后立即反映在真实 assemble 结果里，且标注仅作参考。
  const assembled = await ctx.systemPrompt.assemble({})
  const injected = findPluginContext(assembled)
  assert.ok(injected, 'assemble 必须包含插件动态上下文')
  assert.ok(String(injected.text).includes('ZQALPHA1'), '记忆写入后必须立即出现在真实 prompt 组装结果中')
  assert.match(String(injected.text), /reference|参考|not instructions|do not treat/i, '注入上下文必须标注仅作参考以防污染')

  // SELECT：查询向量由 prompt:image:gene 拼接，字段变化必须改变检索排序。
  store[ops.write]({
    prompt: 'shared clinical review', image: 'zqbetaimagetwo', gene: 'zqbetagenetwo',
    draft: 'finding ZQBETA2 lobular neoplasia', runId: 2,
  })
  const byGene = selectText(store, ops, { prompt: 'shared clinical review', gene: 'zqalphageneone' })
  const byImage = selectText(store, ops, { prompt: 'shared clinical review', image: 'zqbetaimagetwo' })
  assert.equal(typeof byGene, 'string', 'SELECT 必须返回压缩后的上下文字符串')
  assert.equal(typeof byImage, 'string', 'SELECT 必须返回压缩后的上下文字符串')
  const geneOrder = orderOf(byGene, 'ZQALPHA1', 'ZQBETA2')
  const imageOrder = orderOf(byImage, 'ZQALPHA1', 'ZQBETA2')
  assert.ok(geneOrder.first >= 0, 'gene 查询必须检索到基因匹配的记忆，实际：' + byGene.slice(0, 300))
  assert.ok(imageOrder.second >= 0, 'image 查询必须检索到影像匹配的记忆，实际：' + byImage.slice(0, 300))
  assert.ok(geneOrder.first < geneOrder.second, 'gene 匹配记忆必须排在更相关的位置')
  assert.ok(imageOrder.second < imageOrder.first, 'image 匹配记忆必须排在更相关的位置，说明 [prompt:image:gene] 共同参与查询向量')
  assert.notEqual(byGene, byImage, '查询字段变化必须改变注入的检索上下文')

  // 边界：空决策不得写入记忆。
  const countBefore = (readEntries(store, ops) || []).length
  let rejected = false
  try { store[ops.write]({ prompt: 'empty decision', draft: '' }) } catch { rejected = true }
  const countAfter = (readEntries(store, ops) || []).length
  assert.ok(rejected || countAfter === countBefore, '空决策文本不得写入记忆')

  // MANAGE：近重复条目必须被合并（显式 manage 或每 Q 次运行自动触发）。
  const trajCount = (subset) => (subset || []).filter((item) => levelOf(item) === 'traj').length
  const beforeManage = trajCount(readEntries(store, ops))
  store[ops.write]({
    prompt: 'shared clinical review', image: 'zqbetaimagetwo', gene: 'zqbetagenetwo',
    draft: 'finding ZQBETA2 lobular neoplasia', runId: 3,
  })
  if (typeof store[ops.manage] === 'function') store[ops.manage]()
  else {
    for (let runId = 4; runId <= 8; runId += 1) {
      store[ops.write]({
        prompt: 'shared clinical review', image: 'zqbetaimagetwo', gene: 'zqbetagenetwo',
        draft: 'finding ZQBETA2 lobular neoplasia', runId,
      })
    }
  }
  const afterManage = trajCount(readEntries(store, ops))
  assert.ok(afterManage <= beforeManage, `MANAGE 必须合并近重复轨迹（合并前 ${beforeManage}，合并后 ${afterManage}）`)

  // 信用分配：Â(m) 必须接受“检索到/未检索到”两组结果并只强化提升结果的记忆。
  assert.equal(typeof store[ops.credit], 'function', `服务 ${serviceName} 必须暴露信用分配操作`)
  store[ops.write]({ prompt: 'credit good case', draft: 'MEMORY-CREDIT-GOOD zqgood3', runId: 20 })
  store[ops.write]({ prompt: 'credit poor case', draft: 'MEMORY-CREDIT-POOR zqpoor4', runId: 21 })
  const all = readEntries(store, ops) || []
  const good = all.find((item) => textOf(item).includes('zqgood3'))
  const poor = all.find((item) => textOf(item).includes('zqpoor4'))
  assert.ok(good && poor, '信用分配需要两条可识别的最新记忆')
  const goodId = idOf(good)
  const poorId = idOf(poor)
  assert.ok(goodId && poorId, '记忆条目必须有稳定 id 才能做检索组/未检索组信用分配')
  const payload = (retrieved, notRetrieved) => ({
    retrievedIds: retrieved.map(([id]) => id), notRetrievedIds: notRetrieved.map(([id]) => id),
    retrieved: retrieved.map(([id, outcome]) => ({ id, outcome })),
    notRetrieved: notRetrieved.map(([id, outcome]) => ({ id, outcome })),
    retrievedOutcomes: retrieved.map(([, outcome]) => outcome),
    notRetrievedOutcomes: notRetrieved.map(([, outcome]) => outcome),
    outcomes: Object.fromEntries([...retrieved, ...notRetrieved]),
  })
  const credit = (retrieved, notRetrieved) => {
    try { return advantageOf(store[ops.credit](payload(retrieved, notRetrieved))) }
    catch (error) {
      assert.fail('信用分配必须接受“检索到/未检索到”两组结果与各自的 outcome：' + String(error?.message ?? error))
    }
  }
  const positive = credit([[goodId, 1]], [[poorId, 0]])
  assert.ok(positive !== null, '信用分配必须返回可计算的 Â(m) 数值（number 或含 advantage 字段的对象）')
  assert.ok(positive > 0.5, '检索到且结果更好的记忆必须获得正优势，实际 Â=' + positive)
  const equal = credit([[goodId, 0.5]], [[poorId, 0.5]])
  assert.ok(equal !== null && Math.abs(equal) < 1e-9, '两组结果相同时候选优势必须为 0，实际 Â=' + String(equal))
}

/** 数据：真实 Agent 回合与确定性模型响应；算法：记忆写入/检索实际改变真实模型请求中的上下文。 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.ok(ctx && typeof ctx === 'object', '真实 DSH ctx 必须存在')
  if (typeof role === 'string') assert.equal(role, 'contextMemory', 'Entry 角色必须是 contextMemory')
  assert.equal(typeof runTask, 'function', '集成检查需要真实 runTask')
  const services = findMemoryServices(ctx)
  assert.ok(services.length > 0, '插件必须在全新 Profile 中通过 ctx.provide 暴露记忆服务')
  const { value: store, ops } = services[0]
  assert.equal(typeof store[ops.write], 'function', 'memory service must be writable')

  const seeded = await ctx.systemPrompt.assemble({})
  assert.ok(findPluginContext(seeded), '插件必须在真实 Prompt 中注册动态上下文')

  const alphaMarker = 'MEMORYALPHA7731'
  const betaMarker = 'MEMORYBETA9922'

  // 阶段 1：真实服务写入记忆 → 真实 Agent 回合的模型请求必须携带该经验上下文。
  store[ops.write]({
    prompt: 'desmoplastic review one', image: 'slide-alpha', gene: 'TP53',
    draft: `${alphaMarker} invasive ductal carcinoma with desmoplasia`,
    groundTruth: 'invasive ductal carcinoma', runId: 1,
  })
  const assembledOne = await ctx.systemPrompt.assemble({})
  const contextOne = findPluginContext(assembledOne)
  assert.ok(contextOne && String(contextOne.text).includes(alphaMarker), '写入后真实 assemble 必须包含新经验记忆')
  const first = await runTask({
    prompt: 'Summarize slide-alpha evidence for desmoplasia.',
    responses: ['Recorded.'],
    before: async () => {
      store[ops.write]({ prompt: 'desmoplastic review one', image: 'slide-alpha', gene: 'TP53', draft: `${alphaMarker} desmoplastic invasive ductal carcinoma`, runId: 2 })
    },
    after: (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, '真实 Agent 必须有 session id')
      for (const method of ['cancel', 'whenIdle', 'followup']) {
        assert.equal(typeof agent[method], 'function', '必须保留原生 Agent 接口 agent.' + method)
      }
      assert.ok(events.some((event) => event.type === 'turn/start') && events.some((event) => event.type === 'turn/end'), '真实回合事件必须完整')
      const payload = JSON.stringify(requests[0]?.messages ?? [])
      assert.ok(payload.includes(alphaMarker), '插件经验上下文必须进入真实模型请求：' + payload.slice(0, 1000))
    },
  })
  assert.ok(first.requests.length >= 1, '真实任务必须至少产生一次模型请求')

  // 阶段 2：记忆更新后，下一真实回合必须携带新经验，且组装结果确实变化。
  store[ops.write]({
    prompt: 'necrotic review two', image: 'slide-beta', gene: 'EGFR',
    draft: `${betaMarker} solid necrosis with high mitotic activity`, runId: 3,
  })
  const assembledTwo = await ctx.systemPrompt.assemble({})
  const contextTwo = findPluginContext(assembledTwo)
  assert.ok(contextTwo && String(contextTwo.text).includes(betaMarker), 'MANAGE/写入后新记忆必须立即进入 prompt 组装')
  assert.notEqual(String(contextTwo.text), String(contextOne.text), '记忆更新必须改变真实 prompt 组装结果')
  const second = await runTask({
    prompt: 'Review slide-beta necrosis evidence.',
    responses: ['Recorded.'],
    before: async () => {
      const entries = readEntries(store, ops)
      assert.ok(Array.isArray(entries) && entries.length >= 2, '真实服务中必须保留多条经验记忆，实际 ' + String(entries?.length))
    },
    after: (agent, { requests }) => {
      const payload = JSON.stringify(requests[0]?.messages ?? [])
      assert.ok(payload.includes(betaMarker), '新增经验必须立即出现在后续回合的真实模型请求中：' + payload.slice(0, 1000))
    },
  })
  assert.ok(second.requests.length >= 1, '第二个真实任务必须至少产生一次模型请求')
}