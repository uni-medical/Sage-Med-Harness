// LOCKED: false
/**
 * 独立验收（evaluationFeedback）— ClinicalAgents 论文式评价反馈机制。
 *
 * 论文依据
 *  - Eq.(3)(4)：逐步奖励 R_t = α·max(0,ΔE^m) + β·max(0,Δc) − γ·I[ΔE^m ≤ 0 ∧ Δc ≤ 0]，
 *    ΔE^m 为缺失关键证据数下降量，Δc 为最高假设置信度上升量，α,β,γ ≥ 0。
 *  - Eq.(6)：折扣回报 Q = (1/N)·Σ_i Σ_k γ_d^{k−t}·R_k，γ_d ∈ (0,1]。
 *  - 附录 C：诊断结果 1–5 分整数评分（同义词归一、核心匹配、粒度扣分）。
 *  - Table 4：评审可靠性（Cohen's κ、±1 容差准确率）。
 *  - Table 5：回溯触发率 / 恢复率（分母为初始错误用例）、至少一次假设排除率（分母为全部用例）。
 *
 * 控制流程判定
 *  论文的 MCTS 外层编排由 MCTS/AgentFactory 承担，不属于本 Entry。本 Entry 仅声明
 *  evaluationFeedback：观察真实 session 事件、暴露只读评价服务，并在真实 Agent 回合中把
 *  Eq.(4) 过程奖励作为 `clinicalagents_eval_step` 工具结果回流到下一步模型请求。
 *  因此保留原生 ReAct/Agent 循环、不声明 replaces，但评价器必须真实执行：真实 Profile 中
 *  服务可读、事件观察器挂在真实会话事件上、工具在真实回合内被调用且奖励进入下一步请求、
 *  并可从原生磁盘日志回放核对。
 *
 * 修正记录（相对上一版冻结检查，仅修正与论文/数学矛盾的期望）
 *  - 上一版对标签 [1,1,2,2,3] / [1,2,2,2,3] 要求 κ=0.375，与独立直方图矛盾：
 *    一致 4/5 → po=0.8；A 边际 (2/5,2/5,1/5)，B 边际 (1/5,3/5,1/5)
 *    → pe=0.4·0.2+0.4·0.6+0.2·0.2=0.36；κ=(0.8−0.36)/(1−0.36)=0.6875。
 *    本版保留该输入与 κ 定义、改为 0.6875，并另取确实产生 0.375 的标签对
 *    [2,1,1,1,1] / [2,3,3,1,1]（po=3/5、pe=0.36）作为独立反例，不换掉原不一致输入。
 *  - 上一版“折扣回报 ≥ 累计奖励或步数>1”的断言是弱/近恒真条件，改为按 γ_d 指数位置
 *    独立验算新增一步的折扣回报增量。
 *  - 评分均值断言不再假定历史评分为空，按真实 scoreCount/meanScore 独立重算。
 */
const SERVICE = 'clinicalagentsEvalFeedbackService'
const STEP_TOOL = 'clinicalagents_eval_step'

function close(actual, expected, assert, message) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) < 1e-9,
    message + '：实际 ' + actual + '，期望 ' + expected,
  )
}

/** 独立重算 Cohen's κ：po=一致比例，pe=两评审边际分布乘积之和。 */
function kappaOf(a, b) {
  const n = a.length
  if (n === 0 || n !== b.length) return null
  let agree = 0
  const countA = new Map()
  const countB = new Map()
  for (let i = 0; i < n; i += 1) {
    if (a[i] === b[i]) agree += 1
    countA.set(a[i], (countA.get(a[i]) ?? 0) + 1)
    countB.set(b[i], (countB.get(b[i]) ?? 0) + 1)
  }
  const po = agree / n
  let pe = 0
  for (const label of new Set([...a, ...b])) {
    pe += ((countA.get(label) ?? 0) / n) * ((countB.get(label) ?? 0) / n)
  }
  if (pe === 1) return null
  return (po - pe) / (1 - pe)
}

/** 独立重算 ±tolerance 容差准确率。 */
function toleranceOf(a, b, tolerance) {
  let ok = 0
  for (let i = 0; i < a.length; i += 1) if (Math.abs(a[i] - b[i]) <= tolerance) ok += 1
  return ok / a.length
}

/** 论文 Eq.(4) 的独立实现（不导入插件代码，用于核对插件输出）。 */
function eq4(prev, next, w) {
  const deltaE = prev.missingEvidenceCount - next.missingEvidenceCount
  const deltaC = next.topConfidence - prev.topConfidence
  const penalty = deltaE <= 0 && deltaC <= 0 ? 1 : 0
  return w.alpha * Math.max(0, deltaE) + w.beta * Math.max(0, deltaC) - w.gamma * penalty
}

function blockText(block) {
  if (!block || typeof block !== 'object') return ''
  if (typeof block.text === 'string') return block.text
  if (typeof block.content === 'string') return block.content
  if (Array.isArray(block.content)) return block.content.map(blockText).join('\n')
  return ''
}

/** 只读取所选请求 messages[].content 中的文本块，不递归收集整个对象的字符串。 */
function messagesText(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') parts.push(content)
    else if (Array.isArray(content)) parts.push(content.map(blockText).join('\n'))
  }
  return parts.join('\n')
}

/** user/message 事件的正文在 event.data.content；assistant/message 才在 data.message.content。 */
function eventContentText(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return ''
  const content = event.type === 'assistant/message' ? data.message?.content : data.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(blockText).join('\n')
  return ''
}

const SERVICE_METHODS = [
  'summary',
  'recordSnapshot',
  'recordScore',
  'recordBacktrack',
  'computeStepReward',
  'scoreDiagnosis',
  'cohenKappa',
  'toleranceAccuracy',
  'backtrackingStats',
]

function assertServiceShape(service, assert) {
  assert.ok(service && typeof service === 'object', '真实 Profile 必须注册评价服务 ' + SERVICE + '（ctx.reflect.get 返回空）')
  for (const method of SERVICE_METHODS) {
    assert.equal(typeof service[method], 'function', SERVICE + '.' + method + ' 必须是真实可调用方法')
  }
}

/** 运行时：真实 Profile 中评价服务的观察、公式、评分与边界；反例必须被拒绝。 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定当前 Entry ID')

  const service = ctx.reflect.get(SERVICE)
  assertServiceShape(service, assert)

  // ---- 1. α、β、γ 由真实服务自证（不假定配置为默认值），再与 summary().weights 交叉核对 ----
  const alpha = service.computeStepReward(
    { missingEvidenceCount: 1, topConfidence: 0.5 },
    { missingEvidenceCount: 0, topConfidence: 0.5 },
  ).reward
  const beta = 2 * service.computeStepReward(
    { missingEvidenceCount: 2, topConfidence: 0.2 },
    { missingEvidenceCount: 2, topConfidence: 0.7 },
  ).reward
  const gamma = -service.computeStepReward(
    { missingEvidenceCount: 2, topConfidence: 0.8 },
    { missingEvidenceCount: 3, topConfidence: 0.7 },
  ).reward
  assert.ok(alpha > 0 && beta > 0 && gamma >= 0, '论文权重必须为 α>0、β>0、γ≥0；实际 α=' + alpha + ' β=' + beta + ' γ=' + gamma)
  const weights = service.summary().weights ?? {}
  close(weights.alpha, alpha, assert, 'summary().weights.alpha 必须与实测 α 一致')
  close(weights.beta, beta, assert, 'summary().weights.beta 必须与实测 β 一致')
  close(weights.gamma, gamma, assert, 'summary().weights.gamma 必须与实测 γ 一致')
  const w = { alpha, beta, gamma }
  const gammaD = weights.gammaD
  assert.ok(typeof gammaD === 'number' && gammaD > 0 && gammaD <= 1, '折扣因子 γ_d 必须位于 (0,1]；实际 ' + gammaD)

  // ---- 2. Eq.(4) 正反馈 / 无信息惩罚 / 边界（按论文指示函数的等号） ----
  const formula = (prev, next) => {
    const expected = eq4(prev, next, w)
    close(service.computeStepReward(prev, next).reward, expected, assert, 'Eq.(4) 输出不符 ' + JSON.stringify({ prev, next }))
    return expected
  }
  close(formula({ missingEvidenceCount: 5, topConfidence: 0.3 }, { missingEvidenceCount: 2, topConfidence: 0.8 }), 3 * alpha + 0.5 * beta, assert, 'ΔE=3、Δc=0.5 必须给 3α+0.5β')
  close(formula({ missingEvidenceCount: 1, topConfidence: 0.5 }, { missingEvidenceCount: 1, topConfidence: 0.5 }), -gamma, assert, 'ΔE=0 且 Δc=0 必须只扣 γ（指示函数含等号）')
  close(formula({ missingEvidenceCount: 1, topConfidence: 0.5 }, { missingEvidenceCount: 3, topConfidence: 0.4 }), -gamma, assert, '证据缺口扩大且置信度下降必须扣 γ')
  close(formula({ missingEvidenceCount: 4, topConfidence: 0.9 }, { missingEvidenceCount: 2, topConfidence: 0.1 }), 2 * alpha, assert, '仅证据缺口下降时不得扣 γ')
  close(formula({ missingEvidenceCount: 2, topConfidence: 0.2 }, { missingEvidenceCount: 3, topConfidence: 0.5 }), 0.3 * beta, assert, '仅置信度上升时不得扣 γ')
  close(formula({ missingEvidenceCount: 0, topConfidence: 0 }, { missingEvidenceCount: 0, topConfidence: 1 }), beta, assert, 'ΔE=0、Δc=1 必须给 β')

  // 非法输入必须抛错，且不污染状态
  assert.throws(() => service.computeStepReward({ missingEvidenceCount: -1, topConfidence: 0.5 }, { missingEvidenceCount: 0, topConfidence: 0.5 }), '负缺失证据数必须被拒绝')
  assert.throws(() => service.computeStepReward({ missingEvidenceCount: 1, topConfidence: 1.5 }, { missingEvidenceCount: 0, topConfidence: 0.5 }), '置信度 >1 必须被拒绝')
  assert.throws(() => service.computeStepReward({ missingEvidenceCount: 1, topConfidence: -0.1 }, { missingEvidenceCount: 0, topConfidence: 0.5 }), '置信度 <0 必须被拒绝')
  assert.throws(() => service.computeStepReward(null, { missingEvidenceCount: 0, topConfidence: 0.5 }), '空前置快照必须被拒绝')
  assert.throws(() => service.computeStepReward({ missingEvidenceCount: 0, topConfidence: 0.5 }, null), '空后置快照必须被拒绝')
  assert.throws(() => service.computeStepReward({ missingEvidenceCount: NaN, topConfidence: 0.5 }, { missingEvidenceCount: 0, topConfidence: 0.5 }), 'NaN 缺失证据数必须被拒绝')

  // ---- 3. 状态管道：首帧基线 + 每步奖励 + 折扣回报（按 γ_d 指数位置独立验算） ----
  const before = service.summary()
  const firstReward = service.recordSnapshot({ missingEvidenceCount: 4, topConfidence: 0.2 })
  const mid = service.summary()
  const secondReward = service.recordSnapshot({ missingEvidenceCount: 1, topConfidence: 0.9 })
  const after = service.summary()
  assert.equal(after.steps, mid.steps + 1, '第二次快照必须恰好记录一步奖励')
  assert.equal(after.steps - before.steps, firstReward === null ? 1 : 2, '首帧只建立基线，之后每帧各产生一步奖励')
  close(secondReward, eq4({ missingEvidenceCount: 4, topConfidence: 0.2 }, { missingEvidenceCount: 1, topConfidence: 0.9 }, w), assert, 'recordSnapshot 返回的这一步奖励必须等于 Eq.(4) 值')
  close(after.totalReward - before.totalReward, (firstReward ?? 0) + secondReward, assert, '累计奖励必须等于本段返回奖励之和')
  close(
    after.discountedReturn - mid.discountedReturn,
    Math.pow(gammaD, mid.steps) * secondReward,
    assert,
    '新增一步的折扣回报必须等于 γ_d^步号·reward（Eq.(6) 的折扣形式）',
  )

  // ---- 4. 1–5 分诊断评分（论文附录 C）与汇总 ----
  assert.equal(service.scoreDiagnosis(['Appendicitis'], ['Acute Appendicitis']), 5, '更具体的正确预测必须满分')
  assert.equal(service.scoreDiagnosis(['Type 2 Diabetes'], ['Diabetes']), 4, '更泛的预测必须扣 1 分')
  assert.equal(service.scoreDiagnosis(['myocardial infarction'], ['heart attack']), 5, '同义词必须归一为满分')
  assert.equal(service.scoreDiagnosis(['Acute Appendicitis'], ['Gastritis']), 1, '核心不匹配必须 1 分')
  assert.equal(service.scoreDiagnosis(['Fracture'], ['Tibial Fracture']), 5, 'GT 更泛、预测更具体必须接受为满分')
  const scoreBefore = service.summary()
  assert.equal(service.recordScore(['Appendicitis'], ['Acute Appendicitis']), 5, 'recordScore 必须返回 1–5 分整数')
  assert.equal(service.recordScore(['Type 2 Diabetes'], ['Diabetes']), 4, 'recordScore 必须应用粒度扣分')
  const scoreAfter = service.summary()
  const scoreCountBefore = scoreBefore.scoreCount ?? 0
  assert.equal(scoreAfter.scoreCount, scoreCountBefore + 2, 'recordScore 必须把两条评分计入汇总')
  const expectedMean = scoreCountBefore === 0 ? 4.5 : (((scoreBefore.meanScore ?? 0) * scoreCountBefore) + 9) / (scoreCountBefore + 2)
  close(scoreAfter.meanScore, expectedMean, assert, '汇总均值必须按全部 1–5 分评分独立重算')

  // ---- 5. 评审可靠性（Table 4）：κ 与 ±1 容差，原始不一致输入保留 ----
  const kappaInputA = [1, 1, 2, 2, 3]
  const kappaInputB = [1, 2, 2, 2, 3]
  close(kappaOf(kappaInputA, kappaInputB), 0.6875, assert, '独立重算 [1,1,2,2,3]/[1,2,2,2,3]：po=4/5、pe=0.36 → 0.6875')
  close(service.cohenKappa(kappaInputA, kappaInputB), 0.6875, assert, 'Cohen κ 对 [1,1,2,2,3]/[1,2,2,2,3] 必须为 0.6875（po=0.8、pe=0.36），不是 0.375')
  // 不同反例：同一 κ 定义下确实产生 0.375 的标签对（po=3/5、pe=0.36），不替换上面的原始输入。
  const kappaInputC = [2, 1, 1, 1, 1]
  const kappaInputD = [2, 3, 3, 1, 1]
  close(kappaOf(kappaInputC, kappaInputD), 0.375, assert, '独立重算 [2,1,1,1,1]/[2,3,3,1,1]：po=3/5、pe=0.36 → 0.375')
  close(service.cohenKappa(kappaInputC, kappaInputD), 0.375, assert, '确实产生 0.375 的标签对必须返回 0.375')
  assert.equal(service.cohenKappa([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]), 1, '完全一致必须 κ=1')
  assert.equal(service.cohenKappa([1, 2, 3], [3, 2, 1]), 0, 'po=pe=1/3 的评审必须 κ=0')
  assert.throws(() => service.cohenKappa([1], [1, 2]), '长度不一致的评审序列必须被拒绝')
  assert.throws(() => service.cohenKappa([], []), '空评审序列必须被拒绝')

  assert.equal(service.toleranceAccuracy([1, 2, 3, 5], [2, 2, 1, 5], 1), 0.75, '±1 容差准确率必须按 |差|≤1 计算')
  close(service.toleranceAccuracy([1, 2, 3, 5], [2, 2, 1, 5], 1), toleranceOf([1, 2, 3, 5], [2, 2, 1, 5], 1), assert, '容差准确率必须与独立重算一致')
  close(service.toleranceAccuracy([1, 2, 3], [2, 2, 5], 1), toleranceOf([1, 2, 3], [2, 2, 5], 1), assert, '容差准确率必须与独立重算一致（2/3）')
  assert.equal(service.toleranceAccuracy([1, 2, 3], [1, 2, 3], 0), 1, '容差 0 必须等价精确一致')
  assert.throws(() => service.toleranceAccuracy([1], [1], -1), '负容差必须被拒绝')
  assert.throws(() => service.toleranceAccuracy([1], [1, 2], 1), '长度不一致必须被拒绝')

  // ---- 6. 回溯机制统计（Table 5）与空集 null ----
  const stats = service.backtrackingStats([
    { initiallyCorrect: false, backtrackTriggered: true, recovered: false, excludedHypothesis: true },
    { initiallyCorrect: true, backtrackTriggered: false, recovered: false, excludedHypothesis: false },
    { initiallyCorrect: false, backtrackTriggered: true, recovered: true, excludedHypothesis: true },
  ])
  close(stats.triggerRate, 1, assert, '初始错误用例的触发率必须为 2/2')
  close(stats.recoveryRate, 0.5, assert, '初始错误用例的恢复率必须为 1/2')
  close(stats.exclusionRate, 2 / 3, assert, '假设排除率必须按全部 3 例中的 2 例计算')
  const emptyStats = service.backtrackingStats([])
  assert.equal(emptyStats.triggerRate, null, '无初始错误用例时触发率必须为 null')
  assert.equal(emptyStats.recoveryRate, null, '无初始错误用例时恢复率必须为 null')
  assert.equal(emptyStats.exclusionRate, null, '空记录集时排除率必须为 null')
  assert.throws(() => service.backtrackingStats([{ initiallyCorrect: 'no' }]), '非布尔回溯记录必须被拒绝')
  assert.throws(() => service.backtrackingStats(null), '非数组回溯记录必须被拒绝')
  const recorded = service.recordBacktrack({ initiallyCorrect: false, backtrackTriggered: true, recovered: false, excludedHypothesis: true })
  assert.ok(recorded && typeof recorded.triggerRate === 'number', 'recordBacktrack 必须把记录写入并返回回溯统计')
  close(service.summary().backtracking.triggerRate, recorded.triggerRate, assert, '回溯统计必须写入服务汇总')

  // ---- 7. 真实 DSH 会话事件观察（ctx.on('session/event') 真实挂载） ----
  const eventBefore = service.summary()
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.append === 'function', '必须能创建真实 DSH 会话并追加事件')
  const cwd = session.header?.cwd
  assert.equal(typeof cwd, 'string', '真实会话必须带真实工作目录 header.cwd')
  assert.ok(cwd.startsWith('/') || /^[A-Za-z]:[\\/]/.test(cwd), '真实会话工作目录必须是绝对路径：' + cwd)
  session.append('turn/start', { turn: 1 })
  session.append(
    'user/message',
    {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: '患者咳嗽三周，低热，既往体健。' }],
      source: { kind: 'user' },
    },
    { surfaceOp: 'append' },
  )
  session.append('step/start', { turn: 1, step: 1 })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const eventAfter = service.summary()
  assert.ok(eventAfter.events >= eventBefore.events + 5, '真实会话事件必须被 session/event 观察器计数：前 ' + eventBefore.events + '，后 ' + eventAfter.events)
  for (const type of ['turn/start', 'user/message', 'step/start', 'step/end', 'turn/end']) {
    assert.ok(
      (eventAfter.eventTypes[type] ?? 0) >= (eventBefore.eventTypes[type] ?? 0) + 1,
      'session/event 观察器必须按类型计数真实事件 ' + type,
    )
  }

  // ---- 8. 反例/边界：非法输入必须抛错，且不得改变已有状态 ----
  const stable = service.summary()
  assert.throws(() => service.recordSnapshot({ missingEvidenceCount: -1, topConfidence: 0.5 }), '负的缺失证据数必须被拒绝')
  assert.throws(() => service.recordSnapshot({ missingEvidenceCount: 1, topConfidence: 1.5 }), '置信度越界必须被拒绝')
  assert.throws(() => service.recordSnapshot(null), '空快照必须被拒绝')
  assert.throws(() => service.recordSnapshot([1, 2]), '数组快照必须被拒绝')
  assert.throws(() => service.scoreDiagnosis([], ['x']), '空 groundTruth 必须被拒绝')
  assert.throws(() => service.scoreDiagnosis(['x'], []), '空 prediction 必须被拒绝')
  const settled = service.summary()
  assert.equal(settled.steps, stable.steps, '被拒绝的输入不得写入步数')
  close(settled.totalReward, stable.totalReward, assert, '被拒绝的输入不得改变累计奖励')
  assert.equal(settled.scoreCount, stable.scoreCount, '被拒绝的输入不得改变评分计数')
}

/** 集成：真实 Agent 回合内评价器被执行，Eq.(4) 奖励回流到下一步模型请求，并能从原生磁盘日志回放核对。 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '检查必须绑定当前 Entry ID')
  const service = ctx.reflect.get(SERVICE)
  assertServiceShape(service, assert)
  assert.equal(typeof runTask, 'function', '集成阶段必须提供真实 runTask')
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', '集成检查必须使用原生 ctx.sessionQuery.readSession 回放实际会话')

  const baseline = service.summary()
  const w = { alpha: baseline.weights?.alpha, beta: baseline.weights?.beta, gamma: baseline.weights?.gamma }
  assert.ok(w.alpha > 0 && w.beta > 0 && w.gamma >= 0, '真实服务必须公布 α>0、β>0、γ≥0 权重')
  const promptMarker = '诊断进展观测'
  const prompt = '请按顺序记录两次诊断进展观测：每次报告当前仍缺失的关键证据数与最高候选诊断置信度，' + promptMarker + '，最后说明下一步优先补齐什么证据。不要伪造医学结论。'
  let sessionId = null

  const result = await runTask({
    prompt,
    responses: [
      { tool: STEP_TOOL, arguments: { missingEvidenceCount: 3, topConfidence: 0.2 } },
      { tool: STEP_TOOL, arguments: { missingEvidenceCount: 1, topConfidence: 0.7 } },
      '已记录两步过程奖励：缺失证据从 3 降到 1、置信度从 0.2 升到 0.7，下一步优先补齐尚未获得的影像证据。',
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'runTask.before 必须收到真实 Agent')
      assert.ok(agent.session && typeof agent.session.id === 'string', '真实 Agent 必须持有真实会话')
      sessionId = agent.session.id
      const definitions = await ctx.tools.definitions(agent)
      const list = Array.isArray(definitions)
        ? definitions
        : Array.isArray(definitions?.tools)
          ? definitions.tools
          : definitions && typeof definitions === 'object'
            ? Object.values(definitions)
            : []
      const definition = list.find((item) => item && item.name === STEP_TOOL)
      assert.ok(definition, '真实 Agent 必须能看到评价器工具 ' + STEP_TOOL + '；当前可见工具：' + list.map((item) => item?.name).join(','))
      const parameters = definition.parameters ?? {}
      assert.ok(parameters && typeof parameters === 'object', STEP_TOOL + ' 必须声明 JSON Schema 参数对象')
      const properties = parameters.properties ?? {}
      assert.deepEqual(Object.keys(properties).sort(), ['missingEvidenceCount', 'topConfidence'], STEP_TOOL + ' 参数必须恰好是 missingEvidenceCount 与 topConfidence')
      assert.deepEqual(
        [...(parameters.required ?? [])].sort(),
        ['missingEvidenceCount', 'topConfidence'],
        STEP_TOOL + ' 顶层 required 必须声明两个必填参数',
      )
    },
    after: async (agent, { requests, events }) => {
      assert.ok(agent && typeof agent.id === 'string', 'after 必须收到真实 Agent')
      const summary = service.summary()
      assert.ok(summary.events >= baseline.events + 1, '评价器必须观察到本次真实 Agent 回合的 session 事件')

      const types = events.map((event) => event.type)
      for (const type of ['turn/start', 'user/message', 'step/start', 'tool/call', 'tool/result', 'step/end', 'turn/end']) {
        assert.ok(types.includes(type), '真实回合必须包含 ' + type + ' 事件')
      }
      const end = events.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal(end?.data?.reason?.kind, 'completed', '真实回合必须正常结束')

      // 真实用户输入：user/message 的正文在 data.content，且 source.kind 必须区分真实用户输入
      const userInputs = events.filter((event) => event.type === 'user/message' && eventContentText(event).includes(promptMarker))
      assert.ok(userInputs.length >= 1, '真实回合必须包含本次 runTask 的用户输入')
      assert.equal(userInputs[0]?.data?.source?.kind, 'user', '真实用户输入事件的 source.kind 必须为 user')

      // 模型可见工具调用/结果：名称、参数、callId 关联与输出内容
      const calls = events.filter((event) => event.type === 'tool/call')
      const results = events.filter((event) => event.type === 'tool/result')
      assert.equal(calls.length, 2, '真实回合必须执行两次 ' + STEP_TOOL + ' 调用，实际 ' + calls.length)
      assert.equal(results.length, 2, '真实回合必须产生两次工具结果，实际 ' + results.length)
      for (const call of calls) {
        assert.equal(call.data?.name, STEP_TOOL, '工具调用名必须是 ' + STEP_TOOL)
        assert.ok(typeof call.data?.callId === 'string' && call.data.callId.length > 0, 'tool/call 必须带 callId')
      }
      const callIds = new Set(calls.map((call) => call.data.callId))
      for (const toolResult of results) {
        const message = toolResult.data?.message
        assert.ok(message && typeof message === 'object', 'tool/result 必须携带完整工具消息 data.message')
        assert.ok(callIds.has(message.toolCallId), 'tool/result 必须通过 message.toolCallId 关联 tool/call 的 callId')
        assert.notEqual(message.isError, true, '评价工具必须正常返回，不能是 tool error')
        const text = (Array.isArray(message.content) ? message.content : [message.content]).map(blockText).join('\n')
        assert.ok(text.length > 0, '工具消息必须包含非空文本输出')
        assert.match(text, /reward/i)
        assert.ok(text.includes(STEP_TOOL), '工具消息必须携带 ' + STEP_TOOL + ' 标识')
      }

      // 奖励回流：第二步、第三步模型请求必须携带前一次评价工具结果
      assert.ok(requests.length >= 3, '两次评价调用后必须还有后续模型请求：实际 ' + requests.length)
      const secondRequest = messagesText(requests[1])
      assert.ok(secondRequest.includes(STEP_TOOL), '第二步请求必须携带第一步评价工具结果')
      assert.match(secondRequest, /reward/i)
      const thirdRequest = messagesText(requests[2])
      assert.ok(thirdRequest.includes(STEP_TOOL), '第三步请求必须携带第二步评价工具结果')
      assert.match(thirdRequest, /reward/i)
      assert.ok(messagesText(requests[0]).includes(promptMarker), '首个模型请求必须包含真实任务提示正文')

      // 服务状态必须被真实回合驱动，且符合论文 Eq.(4)
      assert.equal(summary.steps, baseline.steps + 1, '两次调用（首帧基线 + 一步）必须恰好产生一步奖励')
      const expected = eq4({ missingEvidenceCount: 3, topConfidence: 0.2 }, { missingEvidenceCount: 1, topConfidence: 0.7 }, w)
      close(summary.totalReward - baseline.totalReward, expected, assert, '真实回合累计奖励必须等于 Eq.(4) 值')
      assert.ok(expected > 0, '缺失证据减少 + 置信度上升必须产生正奖励')

      // 第三层：原生磁盘日志回放（readSession 内含重放校验），核对真实会话持久化
      const snapshot = await ctx.sessionQuery.readSession(sessionId)
      assert.equal(snapshot?.session?.id, sessionId, '磁盘回放的会话头必须与真实 Agent 会话一致')
      const raw = Array.isArray(snapshot?.events) ? snapshot.events : []
      assert.ok(raw.length > 0, '磁盘回放必须返回真实原生事件')
      let lastSeq = -1
      for (const event of raw) {
        if (typeof event?.seq === 'number') {
          assert.ok(event.seq > lastSeq, '磁盘回放事件的 seq 必须严格递增')
          lastSeq = event.seq
        }
      }
      const rawTypes = raw.map((event) => event.type)
      for (const type of ['turn/start', 'user/message', 'step/start', 'tool/call', 'tool/result', 'step/end', 'turn/end']) {
        assert.ok(rawTypes.includes(type), '磁盘回放必须持久化 ' + type + ' 事件')
      }
      const rawCalls = raw.filter((event) => event.type === 'tool/call')
      const rawResults = raw.filter((event) => event.type === 'tool/result')
      assert.equal(rawCalls.length, 2, '磁盘回放必须持久化两次工具调用')
      assert.equal(rawResults.length, 2, '磁盘回放必须持久化两次工具结果')
      const rawCallIds = new Set(rawCalls.map((call) => call.data?.callId))
      for (const toolResult of rawResults) {
        assert.ok(rawCallIds.has(toolResult.data?.message?.toolCallId), '磁盘回放的工具结果必须通过 toolCallId 关联工具调用')
        assert.notEqual(toolResult.data?.message?.isError, true, '磁盘回放中的评价工具结果不得是 tool error')
      }
      const rawEnd = raw.filter((event) => event.type === 'turn/end').at(-1)
      assert.equal(rawEnd?.data?.reason?.kind, 'completed', '磁盘回放的回合必须以 completed 结束')
      const rawUser = raw.filter((event) => event.type === 'user/message' && eventContentText(event).includes(promptMarker))
      assert.ok(rawUser.length >= 1, '磁盘回放必须持久化本次真实用户输入')
      assert.equal(rawUser[0]?.data?.source?.kind, 'user', '磁盘回放的用户输入 source.kind 必须为 user')
    },
  })

  assert.equal(result.requests.length, 3, '真实回合必须完成声明的确定响应序列（2 次评价 + 1 次最终答复）')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask 必须返回真实会话事件')
}