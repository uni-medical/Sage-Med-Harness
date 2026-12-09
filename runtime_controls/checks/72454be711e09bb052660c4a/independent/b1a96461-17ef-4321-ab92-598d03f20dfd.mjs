// LOCKED: false
/**
 * 独立验收（role = contextMemory）— 第 31 轮修复复核
 *
 * 论文依据（ASDAGENT, §3.1.1/§3.1.2/§3.2）：
 *  1) DoctorAgent 的 Think 需要回合级上下文：观察 Ot（儿童最新回应）、话题 T、
 *     对话历史 Ht 与本回合已执行策略 πpast（用于检测重复策略、阻止 Instruction Stacking）。
 *  2) ChildAgent 的回应类型分布由个性化-全局混合给出：
 *        θfinal(r) = (1-α)·θpersonal(r) + α·θglobal(r)          (Eq. 9)
 *     θpersonal 来自“该儿童自己的档案/观测”，θglobal 来自全部真实数据；
 *     因而**他人数据只改 θglobal，本儿童自己的数据同时改 θpersonal 与 θglobal**。
 *  3) 序贯依赖用 Pseq(r|s_{t-k:t}) 与 Plast(r|s_t)（Eq. 6/7），缺失时逐级回退。
 *  4) 回合内约束：上一策略为 Instruction 时下一策略必须为 Pause；且同一回合不得
 *     重复已执行策略（§3.1.2 Constraint）。
 *
 * 本检查只依赖 Entry 声明的真实服务 asdContextMemory 与真实 systemPrompt 装配：
 *  - recordTurn / beginTurn / recordTurnStrategy / snapshot / validateNextStrategy /
 *    estimateSequential；
 *  - snapshot(childId) 暴露 blended(θfinal)、sequential{source,distribution}、
 *    turnStrategies(πpast)、history、topic、lastChildResponse；
 *  - 两个上下文块经真实 systemPrompt.assemble 进入模型可见提示。
 * 所有数值均由检查方按论文公式独立重算（α 从分量反解并要求统一，不硬编码配置值），
 * 不导入插件纯函数、不扫描 user-inventory、不以旧版本 ID 限制触发。
 *
 * 本轮对旧检查（repair-16）第 8 步的修正：
 *  旧检查给 childB 追加了一条属于自己的 Relevant 观测，却继续用**旧的** personalB
 *  计算 childB 的期望，因此得到“实际 0.6167 vs 期望 0.5”的自相矛盾断言。
 *  按 Eq.9 与 θpersonal 的定义，childB 自己的观测必须改变 personalB（Relevant 由
 *  2/2 变为 3/3 中的 2/3 结构），而 childA 的 personal 不受 childB 数据影响。
 *  本检查分别用 personalA（未变）与 personalB2（已更新）重算，并显式验证这两个方向。
 *
 * 控制流：本 Entry 声明为 contextMemory——它不选择下一次模型/工具调用，而是把
 * O-T-A-C 所需的观察/πpast/分布先验注入原生 Agent 的模型请求；因此集成方式为
 * “扩展原生 Agent 的上下文”（systemPrompt section + runtime context），不替换 ReAct 循环。
 */

const RESPONSE_TYPES = ['Relevant', 'Irrelevant', 'Repetitive', 'UnResponsive']
const STRATEGIES = ['Instruction', 'Other', 'Full-Assistance', 'Half-Assistance', 'Reinforcement', 'Pause']

// ---------------------------------------------------------------- 通用工具

function emptyDist() {
  const d = {}
  for (const t of RESPONSE_TYPES) d[t] = 0
  return d
}

function sumDist(d) {
  let s = 0
  for (const t of RESPONSE_TYPES) s += d?.[t] ?? 0
  return s
}

function pickKey(obj, name) {
  if (!obj || typeof obj !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(obj, name)) return obj[name]
  const lower = name.toLowerCase()
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return obj[k]
  }
  return undefined
}

function pickDist(container, names) {
  for (const n of names) {
    const v = pickKey(container, n)
    if (v && typeof v === 'object') return v
  }
  return undefined
}

function assertDist(assert, value, label) {
  assert.ok(value && typeof value === 'object', `${label} 必须是分布对象，实际=${JSON.stringify(value)}`)
  const out = emptyDist()
  for (const t of RESPONSE_TYPES) {
    const v = pickKey(value, t)
    assert.ok(
      typeof v === 'number' && Number.isFinite(v),
      `${label}.${t} 必须是数值概率，实际=${JSON.stringify(value)}`,
    )
    out[t] = v
  }
  return out
}

function close(a, b, tol = 1e-9) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol
}

function joinParts(parts) {
  return parts.map((p) => p.text).join('\n')
}

function numbersIn(text) {
  const out = []
  for (const m of String(text).matchAll(/-?\d+(?:\.\d+)?/g)) out.push(Number(m[0]))
  return out
}

function hasNumberNear(text, value, tol) {
  return numbersIn(text).some((n) => Math.abs(n - value) <= tol)
}

function occurrences(text, needle) {
  if (!needle) return 0
  let count = 0
  let idx = text.indexOf(needle)
  while (idx !== -1) {
    count += 1
    idx = text.indexOf(needle, idx + needle.length)
  }
  return count
}

function textBlocks(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text !== 'string') continue
    if (block.type != null && block.type !== 'text') continue
    out.push(block.text)
  }
  return out
}

function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  return textBlocks(message.content).join('\n')
}

/** 只读所选请求 messages[].content 的文本块（不递归对象、不拼接元数据）。 */
function requestText(request) {
  const parts = []
  for (const message of request?.messages ?? []) parts.push(...textBlocks(message?.content))
  return parts.join('\n')
}

/** 宿主的上下文快照是 source.kind=runtime-context 的 user/message。 */
function runtimeContextMessages(request) {
  return (request?.messages ?? []).filter((m) => m?.source?.kind === 'runtime-context')
}

function newestRuntimeText(request) {
  const ms = runtimeContextMessages(request)
  if (ms.length === 0) return ''
  return messageText(ms[ms.length - 1])
}

/** 目标儿童在响应分布块中的 blended 行；顺序估计行紧随其后。 */
function targetDistributionLines(runtimeText, childId) {
  const lines = String(runtimeText).split('\n')
  const idx = lines.findIndex((l) => l.includes(`child=${childId}`) && l.includes('blended='))
  if (idx < 0) return { blendedLine: '', seqLine: '' }
  const seqLine = lines
    .slice(idx + 1, idx + 4)
    .find((l) => l.trimStart().startsWith('sequential(')) ?? ''
  return { blendedLine: lines[idx], seqLine }
}

/** 按 `Label=0.123` 解析渲染行，避免依赖插件内部的类型顺序。 */
function parseLabeled(line) {
  const out = {}
  for (const m of String(line).matchAll(/([A-Za-z]+)=(-?\d+\.\d+)/g)) out[m[1]] = Number(m[2])
  return out
}

function assistantText(events) {
  const parts = []
  for (const event of events ?? []) {
    if (event?.type !== 'assistant/message') continue
    parts.push(...textBlocks(event?.data?.message?.content))
  }
  return parts.join('\n')
}

async function assembleParts(ctx) {
  const assembly = await ctx.systemPrompt.assemble({})
  if (!assembly || typeof assembly !== 'object') throw new Error('systemPrompt.assemble 未返回装配结果')
  const parts = []
  for (const item of [...(assembly.sections ?? []), ...(assembly.contexts ?? [])]) {
    parts.push({ name: typeof item?.name === 'string' ? item.name : '', text: typeof item?.text === 'string' ? item.text : '' })
  }
  return parts
}

function resolveService(ctx, assert) {
  let service
  try {
    service = ctx.reflect?.get?.('asdContextMemory')
  } catch {
    service = undefined
  }
  if (service == null && typeof ctx.get === 'function') {
    service = ctx.get('asdContextMemory')
  }
  assert.ok(service && typeof service === 'object', '必须通过 ctx.reflect.get 暴露源码声明的 asdContextMemory 服务')
  return service
}

// ---------------------------------------------------- 独立重算（不信任服务输出）

function normalize(counts) {
  const total = sumDist(counts)
  if (!total) return null
  const out = emptyDist()
  for (const t of RESPONSE_TYPES) out[t] = counts[t] / total
  return out
}

function personalDist(observations) {
  const counts = emptyDist()
  for (const o of observations) counts[o.responseType] += 1
  return normalize(counts)
}

function globalDist(allObservations) {
  return personalDist(allObservations)
}

/** 按 N-gram(k) 独立重算 P(r | 最近 k 个策略)。 */
function conditionalAtLag(observations, k) {
  const key = observations.map((o) => o.strategy).slice(-k).join('|')
  const counts = emptyDist()
  let total = 0
  const replay = []
  for (const o of observations) {
    replay.push(o.strategy)
    if (replay.slice(-k).join('|') === key) {
      counts[o.responseType] += 1
      total += 1
    }
  }
  if (!total) return null
  for (const t of RESPONSE_TYPES) counts[t] /= total
  return counts
}

function matchesAny(observed, candidates, tol = 1e-6) {
  return candidates.some(
    (candidate) =>
      candidate != null && RESPONSE_TYPES.every((t) => Math.abs((observed[t] ?? 0) - candidate[t]) <= tol),
  )
}

/** 由单一分量反解 α：b = (1-α)p + αg。g===p 的分量无信息，跳过。 */
function solveAlphas(observed, personal, global) {
  const out = []
  for (const t of RESPONSE_TYPES) {
    const p = personal[t] ?? 0
    const g = global[t] ?? 0
    if (Math.abs(g - p) < 1e-12) continue
    out.push({ type: t, alpha: ((observed[t] ?? 0) - p) / (g - p) })
  }
  return out
}

function meanAlpha(alphas) {
  return alphas.reduce((s, a) => s + a.alpha, 0) / alphas.length
}

function predict(personal, global, alpha) {
  const out = emptyDist()
  for (const t of RESPONSE_TYPES) out[t] = (1 - alpha) * (personal[t] ?? 0) + alpha * (global[t] ?? 0)
  return out
}

// ------------------------------------------------------------------ 观测数据
// 两名儿童：A 的分布与 B 不同，用于验证个性化/全局混合与多用户隔离。
const OBS_A = [
  { strategy: 'Instruction', responseType: 'Relevant' },
  { strategy: 'Reinforcement', responseType: 'Irrelevant' },
  { strategy: 'Instruction', responseType: 'Irrelevant' },
  { strategy: 'Reinforcement', responseType: 'Relevant' },
  { strategy: 'Instruction', responseType: 'Repetitive' },
]
const OBS_B = [
  { strategy: 'Other', responseType: 'Relevant' },
  { strategy: 'Pause', responseType: 'UnResponsive' },
]

// ================================================================ runtimeCheck

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主在部分路径不注入 role（Entry 的 F1）；只在提供时校验，不能用调用签名代替行为判定。
  if (role !== undefined) assert.equal(role, 'contextMemory', '角色必须是 contextMemory')
  assert.ok(ctx && typeof ctx === 'object', '必须收到真实宿主 ctx')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '必须能调用真实 systemPrompt.assemble')

  const svc = resolveService(ctx, assert)
  for (const fn of ['recordTurn', 'beginTurn', 'recordTurnStrategy', 'snapshot', 'validateNextStrategy', 'estimateSequential']) {
    assert.equal(typeof svc[fn], 'function', `服务必须提供 ${fn}()`)
  }

  const nonce = Math.random().toString(36).slice(2, 8)
  const childA = `child-verify-a-${nonce}`
  const childB = `child-verify-b-${nonce}`
  const childFresh = `child-verify-fresh-${nonce}`
  const childBad = `child-verify-bad-${nonce}`
  const topicA = `topic-verify-fruit-${nonce}`
  const respA = `resp-verify-apple-${nonce}`
  const topicA2 = `topic-verify-second-${nonce}`
  const respA2 = `resp-verify-second-${nonce}`

  // -- 1. 空态：两个上下文块已注册且不凭空注入事实 --------------------
  const textBefore = joinParts(await assembleParts(ctx))
  assert.ok(textBefore.includes('ASD context memory'), '空态下也必须注册回合级上下文块（证明 apply 使用带枚举的 store）')
  assert.ok(!textBefore.includes(topicA), '尚未记录任何回合时，系统提示不得注入该话题')

  // -- 2. 非法观测必须被拒绝，且不得污染注入内容（F2） ----------------
  assert.throws(() => svc.recordTurn(childBad, { strategy: 'Bogus-Strategy', responseType: 'Relevant' }))
  assert.throws(() => svc.recordTurn(childBad, { strategy: 'Instruction', responseType: 'Bogus-Type' }))
  assert.throws(() => svc.recordTurn('', { strategy: 'Instruction', responseType: 'Relevant' }))
  const afterBad = joinParts(await assembleParts(ctx))
  assert.ok(!afterBad.includes(childBad), '被拒绝的观测不得把儿童加入注入枚举')

  // -- 3. 回合级上下文块 + 响应分布块经真实装配注入 --------------------
  for (const o of OBS_A) svc.recordTurn(childA, { ...o, topic: topicA, childResponse: respA })
  for (const o of OBS_B) svc.recordTurn(childB, { ...o })

  const snapA = svc.snapshot(childA)
  const snapB = svc.snapshot(childB)
  assert.equal(pickKey(snapA, 'topic'), topicA, 'snapshot 必须暴露当前话题')
  assert.equal(pickKey(snapA, 'lastChildResponse'), respA, 'snapshot 必须暴露儿童最新回应')
  assert.equal(pickKey(snapA, 'history')?.length, OBS_A.length, 'snapshot.history 必须反映个人观测序列')

  const parts = await assembleParts(ctx)
  const text = joinParts(parts)
  assert.ok(text.includes(childA), `回合级上下文必须含儿童标识 ${childA}`)
  assert.ok(text.includes(topicA), `回合级上下文必须含当前话题 ${topicA}`)
  assert.ok(text.includes(respA), `回合级上下文必须含儿童最新回应 ${respA}`)
  assert.ok(
    parts.filter((p) => p.text.includes(childA)).length >= 2,
    '角色声明要求两个独立上下文块（回合级 + 响应分布记忆）都渲染该儿童',
  )

  // -- 4. θfinal=(1-α)θpersonal+α·θglobal：反解 α 并逐分量验算 ---------
  const personalA = personalDist(OBS_A)
  const personalB = personalDist(OBS_B)
  const global1 = globalDist([...OBS_A, ...OBS_B])

  const blendedA = assertDist(assert, pickDist(snapA, ['blended', 'thetaFinal', 'final']), `snapshot(${childA}).blended`)
  const blendedB = assertDist(assert, pickDist(snapB, ['blended', 'thetaFinal', 'final']), `snapshot(${childB}).blended`)

  for (const [label, dist] of [[`θfinal(${childA})`, blendedA], [`θfinal(${childB})`, blendedB]]) {
    assert.ok(close(sumDist(dist), 1, 1e-9), `${label} 的概率和必须为 1，实际=${sumDist(dist)}`)
  }

  const alphas = [...solveAlphas(blendedA, personalA, global1), ...solveAlphas(blendedB, personalB, global1)]
  assert.ok(alphas.length >= 6, `可用于反解 α 的分量过少（${alphas.length}），无法验证混合权重`)
  for (const item of alphas) {
    assert.ok(item.alpha >= -1e-9 && item.alpha <= 1 + 1e-9, `混合权重 α 必须落在 [0,1]，分量 ${item.type} 反解为 ${item.alpha}`)
  }
  const alphaMin = Math.min(...alphas.map((a) => a.alpha))
  const alphaMax = Math.max(...alphas.map((a) => a.alpha))
  assert.ok(alphaMax - alphaMin <= 1e-6, `同一配置必须使用统一 α：${JSON.stringify(alphas.map((a) => [a.type, a.alpha]))}`)
  const alpha = meanAlpha(alphas)

  // 各儿童的 θpersonal 只能来自自己的观测（多用户隔离）。
  for (const [label, observed, personal] of [[childA, blendedA, personalA], [childB, blendedB, personalB]]) {
    const expected = predict(personal, global1, alpha)
    for (const t of RESPONSE_TYPES) {
      assert.ok(
        close(observed[t], expected[t], 1e-9),
        `${label}.${t} 与 θfinal=(1-α)θpersonal+αθglobal 不符：实际=${observed[t]}，期望=${expected[t]}（α=${alpha}）`,
      )
    }
  }

  // 注入的分布记忆必须渲染真实 θfinal 数值。
  assert.ok(
    hasNumberNear(text, blendedA.Relevant, 6e-3) && hasNumberNear(text, blendedA.Repetitive, 6e-3),
    `注入的分布记忆必须渲染 θfinal 数值（Relevant≈${blendedA.Relevant.toFixed(4)}, Repetitive≈${blendedA.Repetitive.toFixed(4)}）`,
  )

  // -- 5. Pseq/Plast：与新观测独立重算的 N-gram 条件分布比对 -----------
  const seqA = pickKey(snapA, 'sequential') ?? {}
  const seqDist = assertDist(assert, pickDist(seqA, ['distribution', 'dist', 'estimate']), `snapshot(${childA}).sequential.distribution`)
  const candidates = [1, 2, 3, 4].map((k) => conditionalAtLag(OBS_A, k)).filter(Boolean)
  assert.ok(
    matchesAny(seqDist, candidates),
    `Pseq 估计与按最近 k 个策略独立重算的条件分布不符：实际=${JSON.stringify(seqDist)}，候选=${JSON.stringify(candidates)}`,
  )
  const source = String(pickKey(seqA, 'source') ?? '')
  assert.ok(source === 'Pseq' || source === 'Plast', `顺序估计必须标明来源 Pseq/Plast，实际=${source || '(空)'}`)
  assert.ok(
    !RESPONSE_TYPES.every((t) => close(seqDist[t], global1[t], 1e-6)),
    '儿童已有个人观测时，顺序估计不应直接退化为全局分布',
  )

  // 回退链：命中 N-gram 用 Pseq；键缺失但上一策略有统计用 Plast。
  const counts = {
    k: 2,
    seq: { 'Instruction|Reinforcement': { Relevant: 1, Irrelevant: 0, UnResponsive: 0, Repetitive: 0 } },
    last: { Instruction: { Relevant: 0, Irrelevant: 3, UnResponsive: 0, Repetitive: 1 } },
    global: { Relevant: 1, Irrelevant: 1, UnResponsive: 1, Repetitive: 1 },
  }
  const pseq = svc.estimateSequential(counts, ['Instruction', 'Reinforcement'])
  assert.equal(pseq?.source, 'Pseq', '顺序 N-gram 命中时必须优先使用 Pseq')
  assert.ok(close(pseq.distribution?.Relevant, 1, 1e-9) && close(pseq.distribution?.Irrelevant, 0, 1e-9), 'Pseq 必须返回命中键的条件分布')
  const plast = svc.estimateSequential(counts, ['Other', 'Instruction'])
  assert.equal(plast?.source, 'Plast', 'N-gram 键缺失但上一策略有统计时必须回退 Plast')
  assert.ok(close(plast.distribution?.Irrelevant, 0.75, 1e-9), `Plast 必须返回上一策略的条件分布，实际=${JSON.stringify(plast?.distribution)}`)
  const pglobal = svc.estimateSequential(
    { k: 2, seq: {}, last: {}, global: { Relevant: 1, Irrelevant: 0, UnResponsive: 0, Repetitive: 0 } },
    ['Other'],
  )
  assert.equal(pglobal?.source, 'global', 'N-gram 与上一策略统计都缺失时必须回退全局分布')
  assert.ok(close(pglobal.distribution?.Relevant, 1, 1e-9), '全局回退必须返回全局条件分布')
  assert.throws(() => svc.estimateSequential(counts, ['Bogus-Strategy']), 'estimateSequential 必须拒绝非法策略')

  // -- 6. 无个人观测儿童退化为 θglobal --------------------------------
  const snapFresh = svc.snapshot(childFresh)
  const blendedFresh = assertDist(assert, pickDist(snapFresh, ['blended', 'thetaFinal', 'final']), `snapshot(${childFresh}).blended`)
  assert.ok(close(sumDist(blendedFresh), 1, 1e-9), '无个人观测时 θfinal 仍必须是概率分布')
  for (const t of RESPONSE_TYPES) {
    assert.ok(close(blendedFresh[t], global1[t], 1e-6), `无个人观测的儿童必须退化为 θglobal：${t} 实际=${blendedFresh[t]}，θglobal=${global1[t]}`)
  }

  // -- 7. 回合级 πpast 与策略约束 -------------------------------------
  assert.deepEqual(pickKey(snapA, 'turnStrategies'), [], '初始 πpast 必须为空')
  svc.beginTurn(childA)
  svc.recordTurnStrategy(childA, 'Instruction')
  let turn = pickKey(svc.snapshot(childA), 'turnStrategies')
  assert.ok(Array.isArray(turn), 'snapshot 必须暴露 turnStrategies（πpast）')
  assert.deepEqual(turn, ['Instruction'], 'πpast 必须实时反映 recordTurnStrategy')

  const stacking = svc.validateNextStrategy(turn, 'Reinforcement')
  assert.equal(stacking?.ok, false, '已执行 Instruction 时不得叠加 Reinforcement（指令堆叠）')
  assert.ok(typeof stacking?.reason === 'string' && stacking.reason.length > 0, '拒绝时必须给出可读原因')
  assert.equal(svc.validateNextStrategy(turn, 'Pause')?.ok, true, '指令堆叠约束下 Pause 必须被允许')

  svc.recordTurnStrategy(childA, 'Pause')
  turn = pickKey(svc.snapshot(childA), 'turnStrategies')
  assert.equal(svc.validateNextStrategy(turn, 'Pause')?.ok, false, '同一回合重复策略必须被拒绝')
  assert.equal(svc.validateNextStrategy([], 'Instruction')?.ok, true, '回合刚开始时 Instruction 必须被允许（约束不可恒假）')
  assert.throws(() => svc.validateNextStrategy(['Instruction'], 'Bogus-Strategy'), 'validateNextStrategy 必须拒绝非法策略')
  svc.beginTurn(childA)
  assert.deepEqual(pickKey(svc.snapshot(childA), 'turnStrategies'), [], 'beginTurn 必须重置 πpast')

  // -- 8. 增量累积（修正旧检查）：他人数据只改 θglobal；本人数据改 θpersonal --
  svc.recordTurn(childB, { strategy: 'Instruction', responseType: 'Relevant' })
  const OBS_B2 = [...OBS_B, { strategy: 'Instruction', responseType: 'Relevant' }]
  const personalB2 = personalDist(OBS_B2)
  const global2 = globalDist([...OBS_A, ...OBS_B2])

  // childA 的 θpersonal 必须稳定不变（他人数据只通过 θglobal 影响它）：
  // 下面用未变的 θpersonal(A) 重算；若服务把 B 的新观测混入 A 的 personal，数值会等于反例值。
  // childB 自己的观测必须进入它自己的 θpersonal。
  assert.ok(
    !RESPONSE_TYPES.every((t) => close(personalB2[t], personalB[t], 1e-12)),
    'childB 自己的新观测必须改变它自己的 θpersonal（旧检查用旧 personalB 计算是自相矛盾）',
  )
  assert.ok(global2.Relevant > global1.Relevant, '新观测必须提升 θglobal 的 Relevant 质量')

  const snapA2 = svc.snapshot(childA)
  const snapB2 = svc.snapshot(childB)
  const blendedA2 = assertDist(assert, pickDist(snapA2, ['blended', 'thetaFinal', 'final']), `snapshot(${childA}).blended(更新后)`)
  const blendedB2 = assertDist(assert, pickDist(snapB2, ['blended', 'thetaFinal', 'final']), `snapshot(${childB}).blended(更新后)`)

  for (const t of RESPONSE_TYPES) {
    const expA = (1 - alpha) * personalA[t] + alpha * global2[t]
    assert.ok(
      close(blendedA2[t], expA, 1e-9),
      `增量累积后 ${childA}.${t} 不符：实际=${blendedA2[t]}，期望=${expA}（用未变的 θpersonal(A) 与更新后的 θglobal）`,
    )
    const expB = (1 - alpha) * personalB2[t] + alpha * global2[t]
    assert.ok(
      close(blendedB2[t], expB, 1e-9),
      `增量累积后 ${childB}.${t} 不符：实际=${blendedB2[t]}，期望=${expB}（用本人更新后的 θpersonal(B) 与更新后的 θglobal）`,
    )
  }
  assert.ok(blendedA2.Relevant > blendedA.Relevant, 'θglobal 上移后 childA 的 θfinal 必须向 θglobal 移动')
  const wrongA = predict(personalDist([...OBS_A, { strategy: 'Instruction', responseType: 'Relevant' }]), global2, alpha)
  assert.ok(
    !close(blendedA2.Relevant, wrongA.Relevant, 1e-6),
    `childA 的 θfinal 不得把他人观测计入其 θpersonal（若混入将得到 ${wrongA.Relevant}）`,
  )
  assert.ok(blendedB2.Relevant > blendedB.Relevant, 'childB 自己的观测必须提升其 θfinal.Relevant')

  // -- 9. 新回合：顺序估计与上下文块随实时状态更新 ---------------------
  svc.recordTurn(childA, { strategy: 'Instruction', responseType: 'Relevant', topic: topicA2, childResponse: respA2 })
  const OBS_A2 = [...OBS_A, { strategy: 'Instruction', responseType: 'Relevant' }]
  const seqA2 = assertDist(
    assert,
    pickDist(pickKey(svc.snapshot(childA), 'sequential') ?? {}, ['distribution', 'dist', 'estimate']),
    `snapshot(${childA}).sequential.distribution(更新后)`,
  )
  const candidates2 = [1, 2, 3, 4].map((k) => conditionalAtLag(OBS_A2, k)).filter(Boolean)
  assert.ok(matchesAny(seqA2, candidates2), `新回合后 Pseq 估计未随 N-gram 计数更新：实际=${JSON.stringify(seqA2)}`)

  const global3 = globalDist([...OBS_A2, ...OBS_B2])
  const blendedA3 = assertDist(assert, pickDist(svc.snapshot(childA), ['blended', 'thetaFinal', 'final']), `snapshot(${childA}).blended(新回合后)`)
  const expectedA3 = predict(personalDist(OBS_A2), global3, alpha)
  for (const t of RESPONSE_TYPES) {
    assert.ok(close(blendedA3[t], expectedA3[t], 1e-9), `新回合累积后 ${t} 不符：实际=${blendedA3[t]}，期望=${expectedA3[t]}`)
  }

  const textAfter = joinParts(await assembleParts(ctx))
  assert.ok(textAfter.includes(topicA2), `注入的回合级上下文必须反映最新话题 ${topicA2}`)
  assert.ok(textAfter.includes(respA2), `注入的回合级上下文必须反映最新儿童回应 ${respA2}`)
  assert.ok(!textAfter.includes(topicA), '话题更新后不得继续注入上一话题（上下文块必须由实时状态驱动）')
  assert.ok(!textAfter.includes(childFresh), '只被读取过 snapshot 的儿童不应进入注入枚举')
}

// ============================================================ integrationCheck

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'contextMemory', '角色必须是 contextMemory')
  assert.equal(typeof runTask, 'function', '集成检查必须由宿主提供 runTask')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '必须能调用真实 systemPrompt.assemble')

  const svc = resolveService(ctx, assert)
  const nonce = Math.random().toString(36).slice(2, 8)
  const child = `child-int-${nonce}`
  const peer = `child-int-peer-${nonce}`
  const childBad = `child-int-bad-${nonce}`
  const topic1 = `topic-int-fruit-${nonce}`
  const resp1 = `resp-int-apple-${nonce}`
  const topicPeer = `topic-int-peer-${nonce}`
  const respPeer = `resp-int-peer-${nonce}`
  const topic2 = `topic-int-second-${nonce}`
  const resp2 = `resp-int-second-${nonce}`

  const alphaOf = (observed, personal, global) => {
    const solved = solveAlphas(observed, personal, global)
    assert.ok(solved.length >= 4, `集成阶段可用于反解 α 的分量过少（${solved.length}）`)
    for (const s of solved) assert.ok(s.alpha >= -1e-9 && s.alpha <= 1 + 1e-9, `α 必须落在 [0,1]：${s.type}=${s.alpha}`)
    const min = Math.min(...solved.map((s) => s.alpha))
    const max = Math.max(...solved.map((s) => s.alpha))
    assert.ok(max - min <= 1e-6, `同一配置必须使用统一 α：${JSON.stringify(solved.map((s) => [s.type, s.alpha]))}`)
    return meanAlpha(solved)
  }

  // ---------------------------------------------------------- 阶段 1：空记忆
  const prompt1 = '阶段一：这是一个新的干预回合，请说明你将依据哪些上下文信息选择下一个 ABA 策略。'
  const answer1 = '阶段一：尚无上下文记忆，按一般 ABA 流程选择策略。CONTEXT-MEMORY-P1'
  let phase1Text = ''
  const first = await runTask({
    prompt: prompt1,
    responses: [answer1],
    after: (agent, result) => {
      assert.ok(agent && typeof agent === 'object', 'after 必须收到真实 agent')
      const requests = result?.requests ?? []
      assert.ok(Array.isArray(requests) && requests.length >= 1, '阶段一必须产生真实模型请求')
      assert.ok(Array.isArray(result?.events), '阶段一必须产生真实会话事件')
      const req = requests[requests.length - 1]
      phase1Text = requestText(req)
      assert.ok(phase1Text.length > 0, '模型请求正文必须包含文本块')
      assert.ok(phase1Text.includes('ASD context memory'), '空态也必须注入本插件的上下文块（证明机制在真实回合中加载）')
      assert.ok(!phase1Text.includes(topic1), '尚未记录的回合事实不得出现在模型请求中')
      assert.ok(!phase1Text.includes(resp1), '尚未记录的儿童回应不得出现在模型请求中')
      assert.ok(assistantText(result.events).includes('CONTEXT-MEMORY-P1'), '真实回合必须产生对应的助手回应')
    },
  })
  assert.ok(Array.isArray(first?.requests) && first.requests.length >= 1, 'runTask 必须返回真实模型请求')

  const assembled0 = joinParts(await assembleParts(ctx))
  assert.ok(assembled0.includes('ASD context memory'), '空态装配必须含回合级上下文块')
  assert.ok(!assembled0.includes(topic1), '空记忆状态下系统提示不得注入未发生的话题')

  // ------------------------------------- 阶段 2：真实服务写入后进入模型请求
  const prompt2 = '阶段二：继续本回合，结合上下文记忆说明下一个策略，并遵守本回合已执行策略的约束。'
  const answer2 = '阶段二：已读取回合级上下文与 θfinal 分布记忆。CONTEXT-MEMORY-P2'
  let phase2Text = ''
  const second = await runTask({
    prompt: prompt2,
    responses: [answer2],
    before: (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 agent')
      for (const o of OBS_A) svc.recordTurn(child, { ...o, topic: topic1, childResponse: resp1 })
      for (const o of OBS_B) svc.recordTurn(peer, { ...o, topic: topicPeer, childResponse: respPeer })
      svc.beginTurn(child)
      svc.recordTurnStrategy(child, 'Instruction')
    },
    after: (agent, result) => {
      const requests = result?.requests ?? []
      assert.ok(requests.length >= 1, '阶段二必须产生真实模型请求')
      const req = requests[requests.length - 1]
      phase2Text = requestText(req)

      // 注入的回合级上下文必须真实进入模型可见文本。
      assert.ok(phase2Text.includes(`child=${child}`), `模型请求必须含儿童标识 ${child}`)
      assert.ok(phase2Text.includes(topic1), `模型请求必须含当前话题 ${topic1}`)
      assert.ok(phase2Text.includes(resp1), `模型请求必须含儿童最新回应 ${resp1}`)
      assert.ok(
        phase2Text.includes('history=Instruction->Relevant; Reinforcement->Irrelevant; Instruction->Irrelevant; Reinforcement->Relevant; Instruction->Repetitive'),
        '回合级上下文必须含该儿童完整的个人观测历史',
      )
      assert.ok(phase2Text.includes('turnStrategies=Instruction'), '模型请求必须含本回合已执行策略 πpast=Instruction')

      // 真实用户输入与宿主的 runtime-context 快照需区分；同一请求内事实不得重复注入。
      const realUser = (req.messages ?? []).filter(
        (m) => m?.source?.kind !== 'runtime-context' && messageText(m).includes(prompt2),
      )
      assert.ok(realUser.length >= 1, '真实用户输入必须保留在请求中，且不能与 runtime-context 混淆')
      assert.equal(occurrences(phase2Text, topic1), 1, `同一请求正文内话题不得重复注入（出现 ${occurrences(phase2Text, topic1)} 次）`)
      assert.equal(occurrences(phase2Text, resp1), 1, '同一请求正文内最新回应不得重复注入')

      // 响应分布记忆块（宿主 runtime-context 快照）必须渲染 θfinal 与 Pseq。
      const snapText = newestRuntimeText(req)
      assert.ok(snapText.length > 0, '真实请求中必须存在 source.kind=runtime-context 的上下文快照')
      assert.ok(snapText.includes(`child=${child}`), 'runtime-context 快照必须含本儿童的分布记忆')
      const { blendedLine, seqLine } = targetDistributionLines(snapText, child)
      assert.ok(blendedLine.includes('blended='), `分布记忆必须渲染 θfinal 行：${blendedLine || '(缺失)'}`)
      assert.ok(seqLine.includes('sequential('), `分布记忆必须渲染顺序估计行：${seqLine || '(缺失)'}`)

      // 独立重算 θfinal 与 α，再与真实请求中的渲染数值比对。
      const personal = personalDist(OBS_A)
      const global = globalDist([...OBS_A, ...OBS_B])
      const blended = assertDist(assert, pickDist(svc.snapshot(child), ['blended', 'thetaFinal', 'final']), 'snapshot(child).blended')
      const alpha = alphaOf(blended, personal, global)
      const predicted = predict(personal, global, alpha)
      const rendered = parseLabeled(blendedLine)
      for (const t of RESPONSE_TYPES) {
        assert.ok(
          typeof rendered[t] === 'number' && Math.abs(rendered[t] - predicted[t]) <= 6e-3,
          `runtime-context 中 θfinal.${t} 与 (1-α)θpersonal+αθglobal 不符：期望≈${predicted[t]}，行=${blendedLine}`,
        )
      }
      const sumRendered = RESPONSE_TYPES.reduce((s, t) => s + rendered[t], 0)
      assert.ok(Math.abs(sumRendered - 1) <= 3e-3, 'θfinal 渲染值之和必须为 1（允许三位小数舍入）')

      // Pseq 必须由本次观测序列独立重算命中。
      const candidates = [1, 2, 3, 4].map((k) => conditionalAtLag(OBS_A, k)).filter(Boolean)
      assert.ok(seqLine.includes('sequential(Pseq)'), `个人 N-gram 命中时必须渲染 Pseq 来源：${seqLine}`)
      const renderedSeq = parseLabeled(seqLine)
      assert.ok(
        candidates.some((c) => RESPONSE_TYPES.every((t) => Math.abs((renderedSeq[t] ?? -1) - c[t]) <= 6e-3)),
        `渲染的 Pseq 与独立重算的 N-gram 条件分布不符：${seqLine}`,
      )
    },
  })
  assert.ok(Array.isArray(second?.requests) && second.requests.length >= 1, '阶段二必须返回真实请求')

  const snap2 = svc.snapshot(child)
  assert.deepEqual(pickKey(snap2, 'turnStrategies'), ['Instruction'], '真实任务中的 πpast 必须反映已执行策略')
  assert.equal(svc.validateNextStrategy(pickKey(snap2, 'turnStrategies'), 'Reinforcement')?.ok, false, '集成阶段同样必须拒绝指令堆叠')
  assert.equal(svc.validateNextStrategy(pickKey(snap2, 'turnStrategies'), 'Pause')?.ok, true, '集成阶段 Pause 必须被允许')

  // --------------------------------- 阶段 3：回合中改写记忆，注入随状态更新
  const prompt3 = '阶段三：再继续一个回合，先复述当前话题与最新回应，再选择策略。'
  const answer3 = '阶段三：已按更新后的上下文记忆继续本回合。CONTEXT-MEMORY-P3'
  let phase3Text = ''
  let rejectedBad = false
  const third = await runTask({
    prompt: prompt3,
    responses: [answer3],
    before: (agent) => {
      assert.ok(agent && typeof agent === 'object', 'before 必须收到真实 agent')
      svc.beginTurn(child)
      svc.recordTurn(child, { strategy: 'Pause', responseType: 'Irrelevant', topic: topic2, childResponse: resp2 })
      svc.recordTurnStrategy(child, 'Instruction')
      try {
        svc.recordTurn(childBad, { strategy: 'Bogus-Strategy', responseType: 'Relevant' })
      } catch {
        rejectedBad = true
      }
    },
    after: (agent, result) => {
      assert.ok(rejectedBad, '阶段三：非法观测必须被真实服务拒绝')
      const requests = result?.requests ?? []
      assert.ok(requests.length >= 1, '阶段三必须产生真实模型请求')
      const req = requests[requests.length - 1]
      phase3Text = requestText(req)
      assert.ok(phase3Text.includes(topic2), `更新后的话题必须出现在该回合模型请求中 ${topic2}`)
      assert.ok(phase3Text.includes(resp2), `更新后的最新回应必须出现在该回合模型请求中 ${resp2}`)
      assert.ok(
        phase3Text.includes('Reinforcement->Relevant; Instruction->Repetitive; Pause->Irrelevant'),
        '回合级上下文必须反映刚追加的观测历史',
      )
      assert.equal(occurrences(phase3Text, topic2), 1, `同一请求正文内更新话题不得重复注入（出现 ${occurrences(phase3Text, topic2)} 次）`)
      assert.ok(phase3Text.includes('turnStrategies=Instruction'), '新回合的 πpast 必须反映 recordTurnStrategy')

      const snapText3 = newestRuntimeText(req)
      assert.ok(snapText3.length > 0, '阶段三请求必须含 runtime-context 快照')
      assert.ok(!snapText3.includes(childBad), '被拒绝的观测不得出现在 runtime-context 快照中')

      const { blendedLine } = targetDistributionLines(snapText3, child)
      assert.ok(blendedLine.includes('blended='), '阶段三分布记忆必须渲染 θfinal 行')
      const personal2 = personalDist([...OBS_A, { strategy: 'Pause', responseType: 'Irrelevant' }])
      const global2 = globalDist([...OBS_A, { strategy: 'Pause', responseType: 'Irrelevant' }, ...OBS_B])
      const observed2 = assertDist(assert, pickDist(svc.snapshot(child), ['blended', 'thetaFinal', 'final']), 'snapshot(child).blended(阶段三)')
      const alpha2 = alphaOf(observed2, personal2, global2)
      const predicted2 = predict(personal2, global2, alpha2)
      const rendered3 = parseLabeled(blendedLine)
      for (const t of RESPONSE_TYPES) {
        assert.ok(
          typeof rendered3[t] === 'number' && Math.abs(rendered3[t] - predicted2[t]) <= 6e-3,
          `阶段三 θfinal.${t} 渲染值与独立重算不符：期望≈${predicted2[t]}，行=${blendedLine}`,
        )
      }
      assert.ok(predicted2.Relevant < predict(personalDist(OBS_A), globalDist([...OBS_A, ...OBS_B]), alpha2).Relevant, '儿童本人新观测必须改变其 θpersonal，从而改变 θfinal')
      assert.ok(assistantText(result.events).includes('CONTEXT-MEMORY-P3'), '阶段三真实回合必须产生对应助手回应')
    },
  })
  assert.ok(Array.isArray(third?.requests) && third.requests.length >= 1, '阶段三必须返回真实请求')

  const assembled3 = joinParts(await assembleParts(ctx))
  assert.ok(assembled3.includes(topic2), '装配结果必须反映更新后的记忆')
  assert.ok(!assembled3.includes(topic1), '记忆更新后不得继续注入旧话题（上下文块必须实时装配）')
  assert.ok(!assembled3.includes(childBad), '非法观测被拒绝后不得进入注入枚举')
  assert.deepEqual(pickKey(svc.snapshot(child), 'turnStrategies'), ['Instruction'], 'beginTurn 后 πpast 必须只含新回合策略')
}