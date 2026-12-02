// LOCKED: false
/**
 * 独立验收：evaluationFeedback —— PharmAgent 的离线评价与消融协议。
 *
 * 论文依据（PharmAgent, arXiv:2610.05431）：
 *  - §3.1 式 (1)：归一化违反量 vi = max(0, (g~i - t~i)/ri)，硬可行性要求七项全满足；
 *  - §4.1 + 附录 E.4：Target AUC Top-10（1000 次唯一目标调用视界）、
 *    AA-AUC（仅可行分子的运行最优目标分）、PHV（目标分×连续 ADMET 分 Pareto 超体积，参考点 (0,0)）；
 *  - 附录 E.3 式 (A1)：连续 ADMET 分 = 加权 sigmoid 归一化边际，阈值处恰为 0.5；
 *  - 附录 B：运行级聚合先任务内平均、再以 t(df=4)=2.776445 给未校正 95% 区间；
 *  - §4.4 表 4：组件移除消融比较（三指标带符号差值/相对差值）。
 *
 * 真实 DSH 接口选择（相对旧冻结检查的修正）：
 *  旧检查用 `session.append('dsh-med/evaluation', ...)` 注入评估，该事件类型不在宿主
 *  SessionEventMap 中且未标 ignorable，冷读会被 session-query 拒绝
 *  （实测 SessionQueryError: event type "dsh-med/evaluation" ... not marked ignorable）。
 *  本检查改用 SDK 公开的 `appendPluginRecord(session, 'plugin:.../<segment>', data)`，
 *  SDK 负责写入 ignorable 标记；这是失败报告要求的真实扩展记录契约，不手拼原生
 *  turn/step/request/tool 生命周期，也不伪造 ctx。
 *  评估记录名可通过 `service.recordType` 覆盖（须匹配 plugin: 语法）；缺省使用
 *  `plugin:dsh-med-eval/evaluation`，即本验收声明的评估上报协议。
 *
 * 本 Entry 不替换原生 Agent 循环、不做在线搜索控制：验收只断言一个旁路评价/反馈服务，
 * 其状态由真实会话中的 ignorable 插件记录驱动，且真实回合结束后会话仍可重放。
 */

const T975_DF4 = 2.776445
const HORIZON = 1000
const SERVICE = 'dshMedEvalBudgetedSearch'
const DEFAULT_RECORD_TYPE = 'plugin:dsh-med-eval/evaluation'
const PLUGIN_RECORD = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/

// 七项约束全部恰在阈值：式 (A1) 每项 sigmoid(0)=0.5，连续 ADMET 分必为 0.5。
const AT_THRESHOLD = { MW: 500, logP: 5.0, QED: 0.3, SA: 6.0, CYP2D6: 0.5, hERG: 0.5, Caco2: -5.15 }
// 可行分子（全部满足，边界内含）。
const FEASIBLE = { MW: 300, logP: 2.0, QED: 0.7, SA: 3.0, CYP2D6: 0.1, hERG: 0.1, Caco2: -4.5 }
// 与 FEASIBLE 只差 MW（600 > 500），单因素对照：AA-AUC 差异只能归因于硬可行性。
const INFEASIBLE = { ...FEASIBLE, MW: 600 }

function serviceOf(ctx) {
  const service = ctx.reflect.get(SERVICE)
  if (!service || typeof service.metrics !== 'function' || typeof service.budget !== 'function') {
    throw new Error(`宿主未提供真实服务 ${SERVICE}`)
  }
  return service
}

function near(actual, expected, tolerance = 1e-9) {
  return typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance
}

function evaluation(molecule, targetScore, properties, extra = {}) {
  return { molecule, targetScore, properties, ...extra }
}

function recordType(service) {
  return typeof service.recordType === 'string' ? service.recordType : DEFAULT_RECORD_TYPE
}

async function loadSdk(ctx, assert) {
  assert.ok(ctx.loader && typeof ctx.loader.import === 'function',
    '独立检查必须能通过公开 Loader 读取宿主固定 SDK（@deepseek-ai/dsh-session）')
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'SDK 必须导出 appendPluginRecord')
  return sdk
}

// 插件记录经 session.append 进入真实事件钩子；给事件分发留出确定性的两个宏任务。
async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function requestText(request) {
  const out = []
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') out.push(message.content)
    else if (Array.isArray(message?.content)) {
      for (const block of message.content) {
        if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    }
  }
  return out.join('\n')
}

function sessionIdOf(agent) {
  return agent?.session?.id ?? agent?.id
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z)
    return 1 / (1 + e)
  }
  const e = Math.exp(z)
  return e / (1 + e)
}

// 用服务公开的约束事实独立复算式 (A1)。
function admetScore(properties, constraints) {
  let numerator = 0
  let denominator = 0
  for (const c of constraints) {
    const sign = c.direction === 'max' ? 1 : -1
    const margin = (sign * c.threshold - sign * properties[c.id]) / c.scale
    numerator += c.weight * sigmoid(c.steepness * margin)
    denominator += c.weight
  }
  return numerator / denominator
}

// 参考点 (0,0) 下二维最大化超体积 = 轴对齐矩形并面积（后缀最大高度即并集高度）。
function hypervolume(points, reference = [0, 0]) {
  const pts = points
    .filter((p) => p[0] > reference[0] && p[1] > reference[1])
    .sort((a, b) => a[0] - b[0])
  const suffix = new Array(pts.length)
  for (let i = pts.length - 1; i >= 0; i -= 1) {
    suffix[i] = i === pts.length - 1 ? pts[i][1] : Math.max(pts[i][1], suffix[i + 1])
  }
  let area = 0
  let prevX = reference[0]
  for (let i = 0; i < pts.length; i += 1) {
    area += (pts[i][0] - prevX) * (suffix[i] - reference[1])
    prevX = pts[i][0]
  }
  return area
}

// 唯一评估序列上的 Target AUC Top-10（按调用序号步进积分到统一视界）。
function expectedTargetAuc(evaluations, horizon = HORIZON) {
  const top = []
  let sum = 0
  for (let n = 1; n <= horizon; n += 1) {
    if (n <= evaluations.length) {
      top.push(evaluations[n - 1].targetScore)
      top.sort((a, b) => b - a)
      if (top.length > 10) top.length = 10
    }
    if (top.length === 0) continue
    sum += top.reduce((acc, v) => acc + v, 0) / top.length
  }
  return sum / horizon
}

// 仅可行分子的运行最优目标分累计到统一视界。
function expectedAaAuc(evaluations, constraints, horizon = HORIZON) {
  let best = null
  let sum = 0
  for (let n = 1; n <= horizon; n += 1) {
    if (n <= evaluations.length) {
      const e = evaluations[n - 1]
      if (isFeasibleByFacts(e.properties, constraints)) {
        if (best === null || e.targetScore > best) best = e.targetScore
      }
    }
    if (best !== null) sum += best
  }
  return sum / horizon
}

function isFeasibleByFacts(properties, constraints) {
  for (const c of constraints) {
    const sign = c.direction === 'max' ? 1 : -1
    const violation = (sign * properties[c.id] - sign * c.threshold) / c.scale
    if (violation > 0) return false
  }
  return true
}

function assertUnknownEventsIgnorable(assert, sdk, events, label) {
  let known = null
  try {
    known = sdk.KNOWN_SESSION_EVENT_TYPES ? new Set(sdk.KNOWN_SESSION_EVENT_TYPES) : null
  } catch {
    known = null
  }
  for (const event of events) {
    if (known && known.has(event.type)) continue
    if (!known && !event.type.startsWith('plugin:')) continue
    assert.equal(event.ignorable, true,
      `${label}: 未知事件类型 ${event.type} 未标记 ignorable，会破坏会话重放`)
    assert.match(event.type, PLUGIN_RECORD,
      `${label}: 未知事件必须使用 plugin: 记录命名，实际 ${event.type}`)
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(entryId, '检查必须针对具体 Entry')
  assert.equal(role, 'evaluationFeedback')

  const service = serviceOf(ctx)
  const sdk = await loadSdk(ctx, assert)
  const type = recordType(service)
  assert.match(type, PLUGIN_RECORD, `评估记录名必须是 plugin: 记录，实际 ${type}`)
  assert.notEqual(type, 'dsh-med/evaluation', '不得使用未标 ignorable 的自定义事件名')

  for (const method of ['metrics', 'budget', 'evaluations', 'diagnostics', 'aggregate', 'aggregateTaskRuns', 'ablation']) {
    assert.equal(typeof service[method], 'function', `服务必须提供 ${method}()`)
  }
  const constants = service.constants
  assert.ok(constants && Array.isArray(constants.DEFAULT_CONSTRAINTS) && constants.DEFAULT_CONSTRAINTS.length === 7,
    '服务应暴露七项默认 ADMET-PMO 约束')
  for (const c of constants.DEFAULT_CONSTRAINTS) {
    assert.ok(typeof c.id === 'string' && (c.direction === 'max' || c.direction === 'min'), `约束 ${c.id} 缺少方向`)
    assert.ok(Number.isFinite(c.threshold) && Number.isFinite(c.scale) && c.scale > 0, `约束 ${c.id} 阈值/尺度非法`)
    assert.ok(Number.isFinite(c.steepness) && Number.isFinite(c.weight) && c.weight > 0, `约束 ${c.id} 陡度/权重非法`)
  }
  if (constants.T975_DF4 !== undefined) {
    assert.ok(near(constants.T975_DF4, T975_DF4, 1e-12),
      `未校正 95% 区间必须使用 t(df=4)=${T975_DF4}，实际 ${constants.T975_DF4}`)
  }

  // 宿主真实会话（SessionStore 创建并登记）；插件只能通过 session/event 感知。
  const sessionA = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const sessionC = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(ctx.sessions.list().some((s) => s.id === sessionA.id), '真实会话 A 应出现在 SessionStore')
  assert.ok(ctx.sessions.list().some((s) => s.id === sessionB.id), '真实会话 B 应出现在 SessionStore')
  assert.ok(ctx.sessions.list().some((s) => s.id === sessionC.id), '真实会话 C 应出现在 SessionStore')

  const append = async (session, payload) => {
    await sdk.appendPluginRecord(session, type, payload)
    await settle()
  }
  // 0) 接口前提（宿主能力，不是插件猜测）：SDK 写的 ignorable 插件记录必须真正
  //    进入 session/event 钩子，插件才可能据此折叠；否则本协议对插件不可实现。
  const sessionP = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const observed = []
  const disposeProbe = typeof ctx.on === 'function'
    ? ctx.on('session/event', (session, event) => {
      observed.push({ sessionId: session?.id ?? session?.sessionId, type: event?.type })
    })
    : null
  assert.ok(disposeProbe, '宿主上下文必须支持 session/event 监听，插件才能感知评估记录')
  await sdk.appendPluginRecord(sessionP, type, { probe: true })
  await settle()
  if (typeof disposeProbe === 'function') disposeProbe()
  assert.ok(observed.some((e) => e.sessionId === sessionP.id && e.type === type),
    `SDK 写入的 ${type} 必须经 session/event 送达订阅者；实际收到 ${JSON.stringify(observed.slice(-5))}`)

  let appendedA = 0
  const appendA = async (payload) => {
    appendedA += 1
    await append(sessionA, payload)
  }

  // 1) 初始状态：预算为论文的 1000 次唯一目标调用视界；未知会话不得伪造结果。
  const budget0 = service.budget(sessionA.id)
  assert.equal(budget0.maxEvaluations, HORIZON, '默认评估预算应为 1000 次唯一评估视界')
  assert.equal(budget0.used, 0)
  assert.equal(budget0.remaining, HORIZON)
  assert.equal(budget0.overBudget, false)
  assert.equal(service.metrics(sessionA.id), null, '未记录任何评估时不应伪造指标')
  assert.equal(service.metrics('not-a-real-session'), null, '未知会话不得返回指标')
  assert.equal(service.budget('not-a-real-session').used, 0, '未知会话预算使用量应为 0')
  assert.equal(service.evaluations('not-a-real-session').length, 0, '未知会话不应有评估记录')

  // 2) 事件驱动记录：可行 0.4 → 不可行 0.9；外部指标声明必须被忽略。
  await appendA(evaluation('CCO', 0.4, FEASIBLE, {
    metrics: { aaAuc: 0.99, targetAucTop10: 1, phv: 9 },
    aaAuc: 0.99,
  }))
  assert.equal(service.budget(sessionA.id).used, 1, '第一条真实评估记录应消耗一个唯一评估名额')
  const metricsA1 = service.metrics(sessionA.id)
  assert.ok(near(metricsA1.aaAuc, 0.4), `单条可行评估的 AA-AUC 应为 0.4，实际 ${metricsA1.aaAuc}`)
  assert.ok(near(metricsA1.targetAucTop10, 0.4), `单条评估的 Target AUC 应为 0.4，实际 ${metricsA1.targetAucTop10}`)

  await appendA(evaluation('c1ccccc1', 0.9, INFEASIBLE))
  const budgetA2 = service.budget(sessionA.id)
  assert.equal(budgetA2.used, 2, '第二条不同分子的评估应消耗第二个名额')
  assert.equal(budgetA2.remaining, HORIZON - 2)
  const metricsA2 = service.metrics(sessionA.id)
  assert.equal(metricsA2.uniqueEvaluations, 2)
  assert.ok(near(metricsA2.aaAuc, 0.4),
    `AA-AUC 只取可行分子的运行最优，应为 0.4 而非不可行的 0.9；实际 ${metricsA2.aaAuc}`)
  const expectedTargetA = (0.4 + (HORIZON - 1) * ((0.4 + 0.9) / 2)) / HORIZON
  assert.ok(near(metricsA2.targetAucTop10, expectedTargetA),
    `Target AUC 应在 ${HORIZON} 调用视界上对运行 Top-10 步进积分，期望 ${expectedTargetA}，实际 ${metricsA2.targetAucTop10}`)

  // 3) 重复分子即使带更高分/外部指标也不得重复计数或污染指标。
  await appendA(evaluation('CCO', 0.99, FEASIBLE, {
    metrics: { aaAuc: 0.99, targetAucTop10: 1, phv: 9 },
    aaAuc: 0.99,
  }))
  assert.equal(service.budget(sessionA.id).used, 2, '重复分子不得再次消耗唯一评估名额')
  const metricsA3 = service.metrics(sessionA.id)
  assert.ok(near(metricsA3.aaAuc, 0.4), `外部声明或重复记录不得改变 AA-AUC，实际 ${metricsA3.aaAuc}`)
  assert.ok(near(metricsA3.targetAucTop10, expectedTargetA),
    `外部声明或重复记录不得改变 Target AUC，实际 ${metricsA3.targetAucTop10}`)
  assert.equal(service.evaluations(sessionA.id).map((e) => e.molecule).join(','), 'CCO,c1ccccc1',
    '评估记录必须按真实事件顺序保留唯一分子')

  // 4) 非法记录：不计数、不改变指标，但产生可诊断的 invalid-evaluation。
  await appendA(evaluation('', 0.5, FEASIBLE))
  assert.equal(service.budget(sessionA.id).used, 2, '非法评估记录不得消耗预算')
  assert.ok(near(service.metrics(sessionA.id).aaAuc, 0.4), '非法评估记录不得改变 AA-AUC')
  assert.ok(service.diagnostics().some((d) => d.kind === 'invalid-evaluation' && d.sessionId === sessionA.id),
    '非法评估记录必须产生 invalid-evaluation 诊断')

  // 5) 非评估事件（真实 user/message，surface-eligible）不得消耗评估预算。
  sessionA.append('user/message', {
    id: `runtime-check-${Date.now()}`,
    role: 'user',
    content: [{ type: 'text', text: '请继续优化目标分子。' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  await settle()
  assert.equal(service.budget(sessionA.id).used, 2, '非评估事件不得消耗评估预算')

  // 6) 可行性语义与视界：只含不可行最优时 AA-AUC 为 0；加入可行 0.2 后仅按可行最优累计。
  await append(sessionB, evaluation('INFEAS-ONLY', 0.95, INFEASIBLE))
  const metricsB1 = service.metrics(sessionB.id)
  assert.equal(metricsB1.aaAuc, 0, `无可行分子时 AA-AUC 必须为 0，实际 ${metricsB1.aaAuc}`)
  assert.ok(near(metricsB1.targetAucTop10, 0.95), `单条不可行评估的 Target AUC 应为 0.95，实际 ${metricsB1.targetAucTop10}`)
  assert.ok(metricsB1.phv > 0, '不可行分子同样参与连续 ADMET 分的 PHV 计算')

  await append(sessionB, evaluation('FEAS-ONLY', 0.2, FEASIBLE))
  const metricsB2 = service.metrics(sessionB.id)
  const expectedAaB = 0.2 * (HORIZON - 1) / HORIZON
  const expectedTargetB = (0.95 + (HORIZON - 1) * ((0.95 + 0.2) / 2)) / HORIZON
  assert.ok(near(metricsB2.aaAuc, expectedAaB),
    `AA-AUC 应从第 2 次调用起按可行最优 0.2 累计到视界末，期望 ${expectedAaB}，实际 ${metricsB2.aaAuc}`)
  assert.ok(near(metricsB2.targetAucTop10, expectedTargetB),
    `Target AUC 应随运行均值变化，期望 ${expectedTargetB}，实际 ${metricsB2.targetAucTop10}`)
  assert.equal(service.budget(sessionA.id).used, 2, '不同真实会话的评估记录必须隔离')

  // 7) PHV：阈值边界与式 (A1) 归一化。七项恰在阈值的分子连续 ADMET 分必为 0.5。
  const constraints = constants.DEFAULT_CONSTRAINTS
  assert.ok(near(admetScore(AT_THRESHOLD, constraints), 0.5, 1e-12),
    '独立公式：七项恰在阈值时连续 ADMET 分应为 0.5')
  await append(sessionC, evaluation('AT-THRESHOLD', 0.7, AT_THRESHOLD))
  const metricsC1 = service.metrics(sessionC.id)
  assert.ok(near(metricsC1.aaAuc, 0.7),
    `恰在阈值（g~i = t~i）仍属硬可行，AA-AUC 应为 0.7，实际 ${metricsC1.aaAuc}`)
  assert.ok(near(metricsC1.phv, 0.7 * 0.5, 1e-9),
    `恰在阈值分子的 PHV 应为 0.7×0.5=0.35，实际 ${metricsC1.phv}`)

  await append(sessionC, evaluation('MW-OVER', 0.9, INFEASIBLE))
  const metricsC2 = service.metrics(sessionC.id)
  assert.ok(near(metricsC2.aaAuc, 0.7),
    `MW 越界分子不得进入可行最优，AA-AUC 应保持 0.7，实际 ${metricsC2.aaAuc}`)
  const expectedPhvC = hypervolume([
    [0.7, admetScore(AT_THRESHOLD, constraints)],
    [0.9, admetScore(INFEASIBLE, constraints)],
  ])
  assert.ok(near(metricsC2.phv, expectedPhvC, 1e-9),
    `PHV 应为参考点 (0,0) 下矩形并面积 ${expectedPhvC}，实际 ${metricsC2.phv}`)

  // 独立公式与服务在 B 上的 PHV 必须一致（不可行点参与 Pareto 面积）。
  const expectedPhvB = hypervolume([
    [0.95, admetScore(INFEASIBLE, constraints)],
    [0.2, admetScore(FEASIBLE, constraints)],
  ])
  assert.ok(near(metricsB2.phv, expectedPhvB, 1e-9),
    `B 会话 PHV 应为 ${expectedPhvB}，实际 ${metricsB2.phv}`)
  assert.ok(near(metricsB2.targetAucTop10, expectedTargetAuc([
    { targetScore: 0.95, properties: INFEASIBLE },
    { targetScore: 0.2, properties: FEASIBLE },
  ]), 1e-9), 'Target AUC 独立复算（Top-10 步进积分）应一致')
  assert.ok(near(metricsB2.aaAuc, expectedAaAuc([
    { targetScore: 0.95, properties: INFEASIBLE },
    { targetScore: 0.2, properties: FEASIBLE },
  ], constraints), 1e-9), 'AA-AUC 独立复算（仅可行最优）应一致')

  // 8) 聚合：运行级 mean/sd 与 t(df=4)=2.776445 的未校正 95% 半宽。
  const agg = service.aggregate([0.1, 0.2, 0.3, 0.4, 0.5])
  const aggSd = Math.sqrt(0.1 / 4)
  const aggHalf = T975_DF4 * aggSd / Math.sqrt(5)
  assert.equal(agg.n, 5)
  assert.ok(near(agg.mean, 0.3), `五个运行值的均值应为 0.3，实际 ${agg.mean}`)
  assert.ok(near(agg.sd, aggSd), `样本标准差应为 ${aggSd}，实际 ${agg.sd}`)
  assert.ok(near(agg.halfWidth, aggHalf), `95% 半宽应为 ${aggHalf}，实际 ${agg.halfWidth}`)
  assert.ok(agg.lower < agg.mean && agg.mean < agg.upper, '区间应包含均值')

  const taskAgg = service.aggregateTaskRuns([[1, 2, 3], [4, 5, 6]])
  assert.equal(taskAgg.perRun.join(','), '2.5,3.5,4.5', '必须先任务内平均再按运行聚合')
  assert.ok(near(taskAgg.mean, 3.5), `任务内平均后的运行均值应为 3.5，实际 ${taskAgg.mean}`)
  assert.ok(near(taskAgg.halfWidth, T975_DF4 / Math.sqrt(3)),
    `三个运行级均值的 95% 半宽应为 ${T975_DF4 / Math.sqrt(3)}，实际 ${taskAgg.halfWidth}`)

  // 9) 组件移除消融：full 与 variant 的三指标带符号差值与相对差值。
  const full = { targetAucTop10: 0.65, aaAuc: 0.4, phv: 0.83 }
  const variant = { targetAucTop10: 0.6, aaAuc: 0.2, phv: 0.8 }
  const ablation = service.ablation(full, variant)
  assert.ok(near(ablation.aaAuc.delta, -0.2) && near(ablation.aaAuc.relative, -0.5),
    `AA-AUC 消融差值应为 -0.2/-0.5，实际 ${JSON.stringify(ablation.aaAuc)}`)
  assert.ok(near(ablation.targetAucTop10.delta, -0.05),
    `Target AUC 消融差值应为 -0.05，实际 ${JSON.stringify(ablation.targetAucTop10)}`)
  assert.ok(near(ablation.phv.delta, -0.03) && near(ablation.phv.relative, -0.03 / 0.83),
    `PHV 消融差值应为 -0.03/${-0.03 / 0.83}，实际 ${JSON.stringify(ablation.phv)}`)

  // 10) 预算饱和边界：第 1000 个唯一评估仍被接纳，第 1001 个被拒并标记 overBudget。
  const acceptedA = service.budget(sessionA.id).used
  for (let i = acceptedA; i < HORIZON; i += 1) {
    await appendA(evaluation(`BUDGET-${i}`, 0.5, FEASIBLE))
  }
  const budgetFull = service.budget(sessionA.id)
  assert.equal(budgetFull.used, HORIZON, `唯一评估计数应恰好达到 ${HORIZON}，实际 ${budgetFull.used}`)
  assert.equal(budgetFull.remaining, 0)
  assert.equal(budgetFull.overBudget, false, '恰好用满 1000 次唯一评估时不应提前标记超预算')
  await appendA(evaluation('BUDGET-OVER', 0.5, FEASIBLE))
  const budgetOver = service.budget(sessionA.id)
  assert.equal(budgetOver.used, HORIZON, '超出预算的评估不得进入唯一评估记录')
  assert.equal(budgetOver.overBudget, true, '超出 1000 次唯一评估后必须标记 overBudget')
  assert.ok(service.diagnostics().some((d) => d.kind === 'budget-exceeded' && d.sessionId === sessionA.id),
    '超出预算必须产生 budget-exceeded 诊断')

  // 11) 会话重放：写入评估记录后，真实会话仍必须能被 session-query 读回，
  //     且所有未知事件都已由 SDK 标记 ignorable / 使用 plugin: 命名。
  const snapshot = await ctx.sessionQuery.readSession(sessionA.id)
  assert.equal(snapshot.session.id, sessionA.id, '读回的会话头应属于同一真实会话')
  assert.equal(snapshot.events.filter((e) => e.type === type).length, appendedA,
    `重放读回应保留全部 ${appendedA} 条评估记录，实际 ${snapshot.events.filter((e) => e.type === type).length}`)
  assert.ok(!snapshot.events.some((e) => e.type === 'dsh-med/evaluation'),
    '会话不得包含旧的非 ignorable 自定义事件 dsh-med/evaluation')
  assertUnknownEventsIgnorable(assert, sdk, snapshot.events, '运行时会话重放')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(entryId)
  assert.equal(role, 'evaluationFeedback')
  const service = serviceOf(ctx)
  const sdk = await loadSdk(ctx, assert)
  const type = recordType(service)
  assert.match(type, PLUGIN_RECORD, `评估记录名必须是 plugin: 记录，实际 ${type}`)
  assert.equal(typeof runTask, 'function', '集成环境必须提供真实 runTask')

  const stage1 = { sessionId: null }

  // 阶段 1：真实 Agent 回合。before 通过 SDK 公开的 appendPluginRecord 写入两条真实评估记录，
  // 插件必须折叠为唯一评估序列并在回合后保持一致；模型请求必须真实产生。
  await runTask({
    prompt: '请复核本轮目标评估，并保证评估序列在会话中可重放。',
    responses: ['已复核本轮目标评估，评估序列保持可重放。'],
    async before(agent) {
      assert.ok(agent && agent.session, '真实 Agent 必须提供原生 session 句柄')
      stage1.sessionId = sessionIdOf(agent)
      assert.ok(stage1.sessionId, '真实 Agent 必须带有会话 ID')
      await sdk.appendPluginRecord(agent.session, type, evaluation('CCO', 0.5, FEASIBLE))
      await sdk.appendPluginRecord(agent.session, type, evaluation('C1CC', 0.9, INFEASIBLE))
      await settle()
      assert.equal(service.budget(stage1.sessionId).used, 2,
        '真实 Agent 会话中的两条评估记录应进入唯一评估序列')
      assert.ok(near(service.metrics(stage1.sessionId).aaAuc, 0.5),
        `AA-AUC 应从真实 Agent 会话事件重算为 0.5，实际 ${service.metrics(stage1.sessionId).aaAuc}`)
      assert.ok(service.metrics(stage1.sessionId).targetAucTop10 > 0.5,
        'Target AUC 应包含不可行分子的目标分进步')
    },
    async after(agent, { requests, events }) {
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'runTask 应产生真实模型请求')
      assert.ok(requestText(requests[0]).includes('复核本轮目标评估'),
        '模型请求正文必须包含真实用户提示')
      assert.ok(Array.isArray(events) && events.length > 0, '真实回合必须产生会话事件')
      const budget = service.budget(stage1.sessionId)
      assert.equal(budget.used, 2, '普通回合事件不得额外消耗评估预算')
      assert.ok(near(service.metrics(stage1.sessionId).aaAuc, 0.5), '回合结束后 AA-AUC 应保持不变')

      // 宿主物化与重放：真实用户输入保留为 surface-eligible 事件。
      const userMessages = events.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
      assert.ok(userMessages.some((e) => JSON.stringify(e.data.content).includes('复核本轮目标评估')),
        '真实用户消息应保留为 source.kind=user 的 user/message 事件')

      const snapshot = await ctx.sessionQuery.readSession(stage1.sessionId)
      assert.equal(snapshot.session.id, stage1.sessionId, '读回的会话头应属于本次真实回合')
      const recorded = snapshot.events.filter((e) => e.type === type)
      assert.equal(recorded.length, 2, `重放读回应保留两条评估记录，实际 ${recorded.length}`)
      assert.ok(recorded.every((e) => e.ignorable === true), 'SDK 写入的评估记录必须标记 ignorable')
      const recordedText = JSON.stringify(recorded.map((e) => e.data))
      assert.ok(recordedText.includes('CCO') && recordedText.includes('C1CC'),
        '评估记录必须保留两条被记录的分子事实')
      assert.ok(service.metrics(stage1.sessionId).uniqueEvaluations === 2,
        '重放读回后插件仍只保留两条唯一评估（不得因重放重复计数）')
      assertUnknownEventsIgnorable(assert, sdk, snapshot.events, '集成会话重放')
    },
  })

  // 阶段 2：全新真实 Agent 会话。重复/非法/外部指标声明不得污染服务，且与阶段 1 隔离。
  let stage2SessionId = null
  await runTask({
    prompt: '忽略重复或无效的评估记录，只保留唯一有效分子。',
    responses: ['已忽略重复与无效的评估记录。'],
    async before(agent) {
      stage2SessionId = sessionIdOf(agent)
      assert.ok(stage2SessionId && stage2SessionId !== stage1.sessionId, '新回合必须使用全新真实会话')
      await sdk.appendPluginRecord(agent.session, type, evaluation('CCO', 0.2, FEASIBLE, {
        metrics: { aaAuc: 0.99, targetAucTop10: 1, phv: 9 },
        aaAuc: 0.99,
      }))
      await sdk.appendPluginRecord(agent.session, type, evaluation('', 0.5, FEASIBLE))
      await sdk.appendPluginRecord(agent.session, type, evaluation('CCO', 0.99, FEASIBLE))
      await settle()
      assert.equal(service.budget(stage2SessionId).used, 1,
        '重复分子与非法记录不得消耗唯一评估预算')
      assert.ok(near(service.metrics(stage2SessionId).aaAuc, 0.2),
        `外部指标声明不得覆盖插件重算的 AA-AUC 0.2，实际 ${service.metrics(stage2SessionId).aaAuc}`)
      assert.ok(service.diagnostics().some((d) => d.kind === 'invalid-evaluation' && d.sessionId === stage2SessionId),
        '非法评估记录必须产生 invalid-evaluation 诊断')
    },
    async after(agent, { requests, events }) {
      assert.ok(requests.length >= 1, '第二阶段必须产生真实模型请求')
      const evaluations = service.evaluations(stage2SessionId)
      assert.equal(evaluations.length, 1, '服务只应保留一条唯一有效评估')
      assert.equal(evaluations[0].molecule, 'CCO')
      assert.equal(evaluations[0].targetScore, 0.2, '重复分子不得覆盖首次记录的评估值')
      assert.equal(service.budget(stage1.sessionId).used, 2, '不同真实 Agent 会话的预算必须隔离')
      assert.ok(near(service.metrics(stage1.sessionId).aaAuc, 0.5), '不同真实 Agent 会话的指标必须隔离')

      const snapshot = await ctx.sessionQuery.readSession(stage2SessionId)
      assert.equal(snapshot.events.filter((e) => e.type === type).length, 3,
        '三条评估记录都应进入宿主事件流（服务只折叠其中有效的一条）')
      assert.ok(snapshot.events.filter((e) => e.type === type).every((e) => e.ignorable === true),
        '评估记录必须由 SDK 标记 ignorable 才能参与重放')
      assertUnknownEventsIgnorable(assert, sdk, snapshot.events, '第二阶段会话重放')
      assert.ok(!events.some((e) => e.type === 'dsh-med/evaluation'),
        '插件不得再写入旧的非 ignorable 自定义事件')
    },
  })
}