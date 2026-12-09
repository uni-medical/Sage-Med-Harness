// LOCKED: false
/**
 * 独立验收：AMAR-Net 两阶段混合编排路由器（DSH 编排扩展，不替换 AgentFactory）。
 *
 * 依据（论文 §III-C/§III-D/§III-E/§III-H/§III-I）：
 * - Stage 1：显式临床/影像请求走 O(N) 正则快速路径，带词数上限与置信度门槛，命中即直接派发，不进入神经路径。
 * - Stage 2：TLR 前向 z = W2·ReLU(W1x+b1)+b2 → s0 = cos(sigmoid(z)·2π) → L 个 tanh 残差块 → Wout → softmax。
 * - 训练辅助：Gumbel-Softmax（温度退火）与教师软标签 KL；奖励 r = α·U − λ·C；TV 距离效用上界。
 * - 执行：严格分层单向无环派发计划，拒绝协商/拍卖，并给出步数上界。
 *
 * runtimeCheck 只通过 ctx.reflect.get 取已安装插件在真实 DSH Profile 中发布的服务，不导入旧源码、不复用安装自测。
 * integrationCheck 要求该机制在真实 Agent 回合中实际改变模型可见上下文，且决策随输入变化。
 */

const SERVICE = 'amar-net-hybrid-router.router'

/** 论文明确点名的显式影像/多模态请求；至少一个必须在安装默认配置下命中快速路径。 */
const EXPLICIT_PROMPTS = [
  'Analyze this chest X-ray image for pneumonia.',
  'Read the CT scan image and describe the findings.',
  'Describe what you see in this radiology image.',
  '请分析这张胸部X光影像。',
  '请解读这张CT影像并给出影像学所见。',
]

/** 明确不含任何模态/意图关键词的歧义输入，必须落在 TLR 回退而不是快速路径。 */
const AMBIGUOUS = 'qwertyuiop zxcvbnm'

const ROUTING_MARKER = /(route|routing|dispatch|fast[- ]?path|tlr|orchestrat|编排|路由|派发|快速路径)/i

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 动作名可能含中文或连字符；ASCII 用词边界，避免 image 命中 imaging 之类。 */
function mentionsAction(line, action) {
  if (/[^\x00-\x7f]/.test(action)) return line.includes(action)
  return new RegExp('(^|[^\\w])' + escapeRegExp(action) + '([^\\w]|$)', 'i').test(line)
}

/**
 * 只读取所选请求 messages[].content 中的文本块；不递归收集对象字符串，
 * 也不把来源元数据或多轮历史重复算作插件注入。
 */
function modelVisibleText(messages) {
  const parts = []
  for (const message of messages || []) {
    const content = message && message.content
    if (typeof content === 'string') parts.push(content)
    if (!Array.isArray(content)) continue
    for (const block of content) if (block && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function routingEvidenceLines(messages, action) {
  return modelVisibleText(messages)
    .split(/\n+/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && ROUTING_MARKER.test(line) && mentionsAction(line, action))
}

/** 依服务自身 config 构造可控 TLR 权重；所有数值期望由本检查独立验算，不复制自测。 */
function controllableParams(cfg) {
  const dim = cfg.bottleneckDim
  const eye = Array.from({length: dim}, (_, i) => Array.from({length: dim}, (_, j) => (i === j ? 1 : 0)))
  const zeroMatrix = Array.from({length: dim}, () => new Array(dim).fill(0))
  const zeros = () => new Array(dim).fill(0)
  const residual = Array.from({length: cfg.residualBlocks}, () => ({
    W3: zeroMatrix.map(row => row.slice()),
    W4: zeroMatrix.map(row => row.slice()),
    b3: zeros(),
    b4: zeros(),
  }))
  const Wout = cfg.actions.map((_, a) => {
    const row = zeros()
    row[a % dim] = 1
    return row
  })
  return {
    W1: eye.map(row => row.slice()),
    b1: zeros(),
    W2: eye.map(row => row.slice()),
    b2: zeros(),
    residual,
    Wout,
    bout: new Array(cfg.actions.length).fill(0),
  }
}

function assertDistribution(assert, probs, label) {
  assert.ok(Array.isArray(probs) && probs.length > 0, label + ' 必须是非空概率向量')
  let sum = 0
  for (const p of probs) {
    assert.ok(typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1, label + ' 元素必须是 [0,1] 概率')
    sum += p
  }
  assert.ok(Math.abs(sum - 1) < 1e-9, label + ' 概率和必须为 1，实际 ' + sum)
}

function argmax(values) {
  let best = 0
  for (let i = 1; i < values.length; i += 1) if (values[i] > values[best]) best = i
  return best
}

export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'orchestration')

  // 真实宿主服务：必须由已安装插件通过 ctx.provide 发布，而不是检查内重建的对象。
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc === 'object', '已安装插件必须发布服务 ' + SERVICE)
  for (const method of ['route', 'fastPath', 'tlrForward', 'gumbelSoftmax', 'klDivergence', 'totalVariation', 'routingReward', 'utilityBound', 'buildDispatchPlan']) {
    assert.equal(typeof svc[method], 'function', '服务缺少机制方法 ' + method)
  }
  const cfg = svc.config
  assert.ok(cfg && Array.isArray(cfg.actions) && cfg.actions.length >= 2, '服务必须暴露注入后的 config.actions')
  assert.ok(Number.isInteger(cfg.bottleneckDim) && cfg.bottleneckDim > 0, 'config.bottleneckDim 必须是正整数')
  assert.ok(Number.isInteger(cfg.residualBlocks) && cfg.residualBlocks > 0, 'config.residualBlocks 必须是正整数')
  assert.ok(typeof cfg.alpha === 'number' && cfg.alpha > 0, 'config.alpha 必须为正的奖励权重')
  assert.ok(typeof cfg.lambda === 'number' && cfg.lambda >= 0, 'config.lambda 必须为非负成本权重')

  // Stage 1 边界：空输入与超过词数上限都必须拒绝，且不进入神经路径。
  const empty = svc.fastPath('')
  assert.equal(empty.hit, false, '空输入不得命中快速路径')
  assert.ok(String(empty.reason).includes('empty'), '空输入原因应指明 empty，实际 ' + empty.reason)
  const tooLong = svc.fastPath(new Array(cfg.fastPathMaxWords + 1).fill('token').join(' '))
  assert.equal(tooLong.hit, false, '超过词数上限的输入不得命中快速路径')
  assert.equal(tooLong.words, cfg.fastPathMaxWords + 1, '词数必须按空白分词真实计数')
  assert.ok(String(tooLong.reason).includes('word'), '超长输入原因应指明词数上限，实际 ' + tooLong.reason)

  // Stage 1 命中：若安装默认配置已带正则，则命中必须给出合法动作并直接派发（不提供向量也不进入 TLR）。
  const explicitHit = EXPLICIT_PROMPTS.map(prompt => ({prompt, decision: svc.fastPath(prompt)})).find(row => row.decision.hit)
  if (explicitHit) {
    assert.ok(cfg.actions.includes(explicitHit.decision.action), '快速路径动作必须属于 config.actions')
    assert.ok(explicitHit.decision.confidence >= cfg.fastPathMinConfidence, '快速路径命中必须满足置信度门槛')
    const routed = svc.route(explicitHit.prompt, undefined, undefined)
    assert.equal(routed.path, 'fast', '快速路径命中必须直接派发，不进入 TLR')
    assert.equal(routed.action, explicitHit.decision.action, 'route 与 fastPath 的派发动作必须一致')
    assert.equal(routed.plan.stages.length, 1, '快速路径只派发单个终端智能体')
    assert.equal(routed.plan.maxSteps, 1, '快速路径执行步数上界必须为 1')
  }

  // Stage 2：歧义输入走 TLR；零输入和单维强输入必须产生不同的确定性路由结果。
  assert.equal(svc.fastPath(AMBIGUOUS).hit, false, '歧义输入不得被快速路径误判')
  const params = controllableParams(cfg)
  const flat = new Array(cfg.bottleneckDim).fill(0)
  const peaked = flat.slice()
  peaked[0] = 12
  const uniformRoute = svc.route(AMBIGUOUS, flat, params)
  const peakedRoute = svc.route(AMBIGUOUS, peaked, params)
  assert.equal(uniformRoute.path, 'tlr', '无快速路径命中且提供向量时必须进入 TLR')
  assert.equal(peakedRoute.path, 'tlr', 'TLR 回退路径必须可重复执行')
  assertDistribution(assert, uniformRoute.probs, 'TLR 零输入分布')
  assertDistribution(assert, peakedRoute.probs, 'TLR 强输入分布')
  const uniform = 1 / cfg.actions.length
  for (const p of uniformRoute.probs) assert.ok(Math.abs(p - uniform) < 1e-9, '零输入的相位状态应得到均匀路由，实际 ' + p)
  assert.equal(peakedRoute.action, cfg.actions[0], '单维强输入必须驱动相位投影改变 argmax')
  assert.ok(peakedRoute.probs[0] > 0.55, '强输入应显著提高对应动作概率，实际 ' + peakedRoute.probs[0])
  assert.ok(Math.abs(peakedRoute.probs[0] - uniformRoute.probs[0]) > 0.1, '输入向量变化必须改变路由分布')
  for (const probs of [uniformRoute.probs, peakedRoute.probs]) {
    assert.equal(probs.length, cfg.actions.length, '概率维度必须等于动作数 K')
  }
  const replay = svc.route(AMBIGUOUS, peaked, params)
  assert.deepEqual(replay.probs, peakedRoute.probs, 'TLR 前向必须是确定性的（Dropout 推理期恒等）')

  // 派发计划：严格分层、单向、无环，去重并给出步数上界；未知动作必须拒绝。
  const plan = svc.buildDispatchPlan([cfg.actions[0], cfg.actions[0], cfg.actions[1]])
  assert.equal(plan.topology, 'hierarchical-feed-forward', '执行拓扑必须是分层前馈')
  assert.equal(plan.acyclic, true, '执行图必须无环')
  assert.equal(plan.negotiation, false, '必须拒绝协商/拍卖式分配')
  assert.equal(plan.stages.length, 2, '重复动作必须去重')
  assert.equal(plan.maxSteps, 2, '执行步数上界必须等于去重后的终端数')
  for (const stage of plan.stages) {
    assert.equal(stage.from, 'orchestrator', '只允许编排器向终端智能体单向传递')
    assert.equal(stage.mode, 'unidirectional', '派发必须是无协商的单向传递')
  }
  assert.equal(plan.stages[0].to, cfg.actions[0], '派发顺序必须保持选择顺序')
  assert.equal(plan.stages[1].to, cfg.actions[1], '第二个终端必须保持选择顺序')
  assert.throws(() => svc.buildDispatchPlan(['not-an-action']), RangeError)
  assert.equal(peakedRoute.plan.stages[0].to, peakedRoute.action, '路由结果必须携带同一动作的派发计划')

  // 无嵌入时必须显式回退，不得伪造路由决定。
  const fallback = svc.route(AMBIGUOUS, undefined, undefined)
  assert.equal(fallback.path, 'fallback', '没有输入向量时不得执行 TLR')
  assert.equal(fallback.action, null, '回退路径不得给出虚假动作')

  // Gumbel-Softmax：温度退火必须锐化分布；非法温度必须拒绝。
  const logits = cfg.actions.map((_, i) => (i === 0 ? 0.8 : i === 1 ? 0.4 : 0))
  const cold = svc.gumbelSoftmax(logits, 0.1, () => 0.5)
  const hot = svc.gumbelSoftmax(logits, 5, () => 0.5)
  assertDistribution(assert, cold, 'Gumbel 冷温度分布')
  assertDistribution(assert, hot, 'Gumbel 热温度分布')
  assert.ok(Math.max(...cold) > Math.max(...hot), '温度退火必须使低温度分布更尖锐')
  assert.throws(() => svc.gumbelSoftmax(logits, 0, () => 0.5), RangeError)

  // KL 蒸馏损失：一致为 0，单向为 ln2，学生零概率为无穷。
  assert.ok(Math.abs(svc.klDivergence([0.7, 0.3], [0.7, 0.3])) < 1e-12, '相同分布 KL 必须为 0')
  assert.ok(Math.abs(svc.klDivergence([1, 0], [0.5, 0.5]) - Math.LN2) < 1e-9, 'KL(δ||均匀) 必须为 ln2')
  assert.equal(svc.klDivergence([1, 0], [0.5, 0]), Infinity, '学生零概率必须得到无穷 KL')
  assert.throws(() => svc.klDivergence([0.5, 0.5], [1]), RangeError)

  // 奖励与 TV 效用上界：按 config 的 α、λ 独立验算。
  const rewardExpected = cfg.alpha * 2 - cfg.lambda * 3
  assert.ok(Math.abs(svc.routingReward(2, 3) - rewardExpected) < 1e-12, 'r 必须等于 α·U − λ·C')
  assert.ok(svc.routingReward(1, 5) < svc.routingReward(5, 1), '效用升高、成本降低必须提高奖励')
  assert.ok(Math.abs(svc.totalVariation([1, 0], [0, 1]) - 1) < 1e-12, '互斥分布 TV 距离必须为 1')
  assert.ok(Math.abs(svc.totalVariation([0.4, 0.6], [0.4, 0.6])) < 1e-12, '相同分布 TV 距离必须为 0')
  assert.ok(Math.abs(svc.utilityBound(0.4, 5) - 2) < 1e-12, '效用退化上界必须为 δTV·ΔUmax')
  assert.ok(svc.utilityBound(0.4, 5) <= 5, '效用退化上界不得超过最大效用差')
  assert.throws(() => svc.utilityBound(1.5, 1), RangeError)

  return {service: SERVICE, actions: cfg.actions.length, bottleneckDim: cfg.bottleneckDim, residualBlocks: cfg.residualBlocks}
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'orchestration')

  // 真实服务调用：决策必须来自本 Profile 已安装插件发布的服务。
  const svc = ctx.reflect.get(SERVICE)
  assert.ok(svc && typeof svc.fastPath === 'function' && typeof svc.route === 'function', '集成阶段必须能读取真实路由服务 ' + SERVICE)
  const cfg = svc.config
  assert.ok(cfg && Array.isArray(cfg.actions) && cfg.actions.length > 0, '真实服务必须暴露 config.actions')

  const explicit = EXPLICIT_PROMPTS.map(prompt => ({prompt, decision: svc.fastPath(prompt)})).find(row => row.decision.hit)
  assert.ok(
    explicit,
    '安装默认配置下，显式影像/多模态请求必须命中 Stage 1 快速路径；当前默认 fastPathRules 为空，路由机制在真实回合中不可达',
  )
  const action = explicit.decision.action
  assert.ok(cfg.actions.includes(action), '快速路径动作必须属于 config.actions')

  // 真实 Agent 回合 1：显式请求。判定块必须以真实服务同一动作进入第一个模型请求。
  const explicitRun = await runTask({prompt: explicit.prompt, responses: ['收到，已按路由决策处理。']})
  assert.ok(Array.isArray(explicitRun.requests) && explicitRun.requests.length >= 1, '显式请求必须产生真实模型请求')
  const decisionLines = routingEvidenceLines(explicitRun.requests[0].messages, action)
  assert.ok(
    decisionLines.length > 0,
    '该回合第一个模型请求必须包含快速路径决策（需同时出现 route/dispatch/fast-path/TLR 等标记与动作 ' + action + '）；' +
    '当前实现只发布服务，未把决策注入任何回合，机制未驱动执行',
  )

  // 真实 Agent 回合 2（反例）：歧义输入不得得到同一显式决策。
  const controlRun = await runTask({prompt: AMBIGUOUS, responses: ['收到。']})
  assert.ok(Array.isArray(controlRun.requests) && controlRun.requests.length >= 1, '反例回合必须产生真实模型请求')
  const controlLines = routingEvidenceLines(controlRun.requests[0].messages, action)
  assert.equal(controlLines.length, 0, '歧义输入不得复用显式影像请求的路由决策，决策必须随输入变化')

  // 机制状态必须与注入的决策一致，且两回合都是真实完成的 Agent 回合。
  assert.equal(svc.fastPath(explicit.prompt).action, action, '注入决策必须与真实服务对同一输入的决策一致')
  assert.equal(svc.fastPath(AMBIGUOUS).hit, false, '反例输入在真实服务中也不得命中快速路径')
  for (const run of [explicitRun, controlRun]) {
    const types = run.events.map(event => event.type)
    assert.ok(types.includes('turn/start') && types.includes('turn/end'), '集成任务必须包含完整真实回合')
  }
  assert.deepEqual(controlLines, [], '反例请求中不得出现同一路由决策')

  return {prompt: explicit.prompt, action, routedRequests: explicitRun.requests.length, controlRequests: controlRun.requests.length}
}