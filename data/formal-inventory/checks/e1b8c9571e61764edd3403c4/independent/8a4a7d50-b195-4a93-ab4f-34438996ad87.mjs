// LOCKED: false
/**
 * 独立验收：evaluationFeedback 角色（不导入安装自测，不复制自测）。
 *
 * 论文依据（Neupane et al., arXiv:2504.17669v2）：
 *  - §3.1/Algorithm 1：ABAC 请求由 Subject{role,...} × Object{sensitivity,...}
 *    × Action × Env{time,...} 谓词决定 ALLOW（带 obligations）或 DENY。
 *  - §3.2：risk_score = (Σ PHI sensitivity) × (PHI access count)；角色阈值
 *    cardiologist 20、billing clerk 10，“exceeding”（严格大于）才终止。
 *  - §4.2/Table 3：脱敏 Precision/Recall/F1 与 Residual PHI 计数；ABAC 模拟
 *    请求的匹配准确率与决策延迟均值/标准差；风险阈值执行率。
 *
 * 本 Entry 声明的是离线评估反馈扩展：注册 hipaaEvalFeedbackService，提供上述
 * 指标纯函数，并通过真实 session/event 观察 DSH 会话；它不实现 BERT/MIMIC-IV/
 * 真实 ABAC 引擎，也不接管 Agent 循环。因此这里验证“真实服务计算 + 真实会话
 * 观察 + 真实 Agent 回合中的工具执行/回写”，不要求插件改写模型调度。
 *
 * 与上轮失败记录相关的修正（见 review.json）：
 *  - tool/result 的完整工具消息在 event.data.message，关联 ID 在
 *    message.toolCallId/content/isError；上轮误读 event.data.content。
 *  - responses 使用 {tool, arguments:object}，并按真实 bash JSON Schema
 *    （description + command，顶层 required）核对。
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'hipaaEvalFeedbackService'

/** 读取当前已安装插件注册的真实服务；缺失即插件未真正加载/未注册。 */
function requireService(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch {
    service = undefined
  }
  assert.ok(
    service && typeof service === 'object',
    '安装的插件必须通过 ctx.provide 注册服务 ' + SERVICE_NAME,
  )
  for (const method of [
    'computeSanitizationMetrics',
    'evaluatePolicyDecision',
    'summarizeLatency',
    'computeRiskScore',
    'evaluateRiskThreshold',
    'getThresholds',
    'getObservedEvents',
  ]) {
    assert.equal(typeof service[method], 'function', '服务必须提供 ' + method)
  }
  return service
}

function pickMetrics(m) {
  return {
    truePositives: m.truePositives,
    falsePositives: m.falsePositives,
    falseNegatives: m.falseNegatives,
    precision: m.precision,
    recall: m.recall,
    f1: m.f1,
    residualPhiCount: m.residualPhiCount,
  }
}

/**
 * (a) PHI 脱敏 P/R/F1 与残留计数：同一真实服务上改变输入，独立推导的
 * 期望值必须随输入变化。
 *  - 完美夹具：两段 ground truth 均被覆盖 ⇒ TP2 FP0 FN0，P=R=F1=1，残留 0。
 *  - 混合夹具：命中一段、空档误报一段 ⇒ TP1 FP1 FN1，P=R=F1=0.5，残留 1。
 *  - 空 ground truth：recall=1、precision=f1=0（无正例时的定义）。
 *  - 边界 [4,6) 与两段 PHI 相邻但不重叠 ⇒ TP0 FP1 FN2，残留 2；用于核对
 *    span 为半开区间、结束边界不算重叠。
 *  - 越界/非整数/非文本输入必须在计算前拒绝。
 */
function assertSanitizationMechanism(service, assert) {
  const textA = 'John Smith 01/15/1965'
  const gtA = [{ start: 0, end: 10, type: 'NAME' }, { start: 11, end: 21, type: 'DOB' }]
  const rdA = [{ start: 0, end: 10 }, { start: 11, end: 21 }]
  const perfect = service.computeSanitizationMetrics(textA, gtA, rdA)
  assert.deepEqual(pickMetrics(perfect), {
    truePositives: 2,
    falsePositives: 0,
    falseNegatives: 0,
    precision: 1,
    recall: 1,
    f1: 1,
    residualPhiCount: 0,
  })
  assert.deepEqual(perfect.residualSpans, [])

  const textB = 'ABCDEFGHIJ'
  const gtB = [{ start: 0, end: 4, type: 'A' }, { start: 6, end: 10, type: 'B' }]
  const mixed = service.computeSanitizationMetrics(textB, gtB, [{ start: 0, end: 4 }, { start: 5, end: 6 }])
  assert.deepEqual(pickMetrics(mixed), {
    truePositives: 1,
    falsePositives: 1,
    falseNegatives: 1,
    precision: 0.5,
    recall: 0.5,
    f1: 0.5,
    residualPhiCount: 1,
  })
  assert.deepEqual(mixed.residualSpans.map((s) => [s.start, s.end]), [[6, 10]])
  assert.ok(perfect.residualPhiCount !== mixed.residualPhiCount, '不同脱敏输入必须产生不同残留计数')

  const empty = service.computeSanitizationMetrics('abc', [], [])
  assert.equal(empty.recall, 1)
  assert.equal(empty.precision, 0)
  assert.equal(empty.f1, 0)
  assert.equal(empty.residualPhiCount, 0)

  const partial = service.computeSanitizationMetrics(textB, gtB, [{ start: 2, end: 5 }])
  assert.deepEqual(pickMetrics(partial), {
    truePositives: 1,
    falsePositives: 0,
    falseNegatives: 1,
    precision: 1,
    recall: 0.5,
    f1: 2 / 3,
    residualPhiCount: 1,
  })

  const adjacent = service.computeSanitizationMetrics(textB, gtB, [{ start: 4, end: 6 }])
  assert.deepEqual(pickMetrics(adjacent), {
    truePositives: 0,
    falsePositives: 1,
    falseNegatives: 2,
    precision: 0,
    recall: 0,
    f1: 0,
    residualPhiCount: 2,
  })

  assert.throws(
    () => service.computeSanitizationMetrics('abc', [{ start: 0, end: 99 }], []),
    RangeError,
    '越界 ground-truth span 必须拒绝',
  )
  assert.throws(
    () => service.computeSanitizationMetrics('abc', [], [{ start: 2, end: 99 }]),
    RangeError,
    '越界 redaction span 必须拒绝',
  )
  assert.throws(
    () => service.computeSanitizationMetrics('abc', [{ start: 0.5, end: 1 }], []),
    TypeError,
    '非整数 span 必须拒绝',
  )
  assert.throws(
    () => service.computeSanitizationMetrics(null, [], []),
    TypeError,
    '非文本输入必须拒绝',
  )
}

/** 论文 §3.1 的 ABAC 谓词夹具；真实插件负责逐请求决策。 */
function createPolicies() {
  return [
    {
      id: 'abac-cardio-cardiac',
      match: (r) =>
        r.subject.role === 'cardiologist' &&
        r.object.sensitivity <= 2 &&
        r.action === 'read' &&
        r.env.hour >= 8 &&
        r.env.hour <= 18,
      obligations: ['log_access', 'sanitize_phi'],
    },
    {
      id: 'abac-billing-basic',
      match: (r) =>
        r.subject.role === 'billing_clerk' &&
        r.object.sensitivity <= 1 &&
        r.action === 'read' &&
        r.env.baaValid === true,
      obligations: ['log_access'],
    },
  ]
}

/** 多角色/多敏感度模拟请求；expected 是独立推导的 ABAC 结论。 */
const SIMULATED_REQUESTS = [
  {
    request: { subject: { role: 'cardiologist', department: 'cardiology' }, object: { type: 'cardiac', sensitivity: 2 }, action: 'read', env: { hour: 10 } },
    expected: 'allow',
    policy: 'abac-cardio-cardiac',
    obligations: ['log_access', 'sanitize_phi'],
  },
  {
    request: { subject: { role: 'cardiologist' }, object: { type: 'cardiac', sensitivity: 3 }, action: 'read', env: { hour: 10 } },
    expected: 'deny',
    policy: null,
    obligations: [],
  },
  {
    request: { subject: { role: 'billing_clerk' }, object: { type: 'billing', sensitivity: 1 }, action: 'read', env: { hour: 10, baaValid: true } },
    expected: 'allow',
    policy: 'abac-billing-basic',
    obligations: ['log_access'],
  },
  {
    request: { subject: { role: 'billing_clerk' }, object: { type: 'billing', sensitivity: 2 }, action: 'read', env: { hour: 10, baaValid: true } },
    expected: 'deny',
    policy: null,
    obligations: [],
  },
  {
    // 论文 time(env) ∈ [8,18]；7 点必须 DENY。
    request: { subject: { role: 'cardiologist' }, object: { type: 'cardiac', sensitivity: 2 }, action: 'read', env: { hour: 7 } },
    expected: 'deny',
    policy: null,
    obligations: [],
  },
]

function runPolicySimulation(service, assert, relabelFirst) {
  const policies = createPolicies()
  return SIMULATED_REQUESTS.map((fixture, index) => {
    const expected = index === 0 && relabelFirst ? 'deny' : fixture.expected
    const result = service.evaluatePolicyDecision(policies, fixture.request, expected)
    assert.equal(result.decision, fixture.expected, '请求 ' + index + ' 的 ABAC 决策必须与独立推导一致')
    assert.equal(result.correct, fixture.expected === expected, '正确性必须按期望标签计算')
    assert.equal(result.matchedPolicyId, fixture.policy, '请求 ' + index + ' 必须命中/不命中预期策略')
    assert.deepEqual(result.obligations, fixture.obligations, '请求 ' + index + ' 的义务必须来自命中的策略')
    assert.ok(
      typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs) && result.latencyMs >= 0,
      '决策延迟必须是有限非负数值，实际为 ' + String(result.latencyMs),
    )
    return result
  })
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length
}

function populationSd(values) {
  const m = mean(values)
  return Math.sqrt(values.reduce((a, b) => a + (b - m) ** 2, 0) / values.length)
}

/**
 * (b) ABAC 决策模拟与延迟统计：准确率必须随期望标签变化；时间边界
 * 8/18 点允许、7/19 点拒绝；延迟均值/标准差由真实样本独立复核。
 */
function assertPolicySimulationMechanism(service, assert) {
  const accurate = runPolicySimulation(service, assert, false)
  assert.equal(accurate.filter((r) => r.correct).length / accurate.length, 1, '5 个独立推导标签全部正确时准确率必须为 1')

  const relabeled = runPolicySimulation(service, assert, true)
  assert.equal(relabeled.filter((r) => r.correct).length, 4, '改写首个期望标签后正确数必须降为 4')
  assert.equal(relabeled.filter((r) => r.correct).length / relabeled.length, 0.8, '准确率必须随期望标签变化')

  const policies = createPolicies()
  const cardioAt = (hour) => service.evaluatePolicyDecision(
    [policies[0]],
    { subject: { role: 'cardiologist' }, object: { type: 'cardiac', sensitivity: 2 }, action: 'read', env: { hour } },
    hour >= 8 && hour <= 18 ? 'allow' : 'deny',
  )
  assert.equal(cardioAt(8).decision, 'allow', '论文时间窗含下界 8 点')
  assert.equal(cardioAt(18).decision, 'allow', '论文时间窗含上界 18 点')
  assert.equal(cardioAt(7).decision, 'deny', '时间窗外 7 点必须拒绝')
  assert.equal(cardioAt(19).decision, 'deny', '时间窗外 19 点必须拒绝')

  const latencies = accurate.map((r) => r.latencyMs)
  const summary = service.summarizeLatency(latencies)
  assert.equal(summary.count, latencies.length, '延迟样本数必须等于模拟请求数')
  assert.ok(Math.abs(summary.meanMs - mean(latencies)) < 1e-9, '延迟均值必须等于独立计算')
  assert.ok(Math.abs(summary.sdMs - populationSd(latencies)) < 1e-9, '延迟标准差必须等于独立计算')
  assert.equal(summary.minMs, Math.min(...latencies))
  assert.equal(summary.maxMs, Math.max(...latencies))

  const fixed = service.summarizeLatency([10, 12, 14])
  assert.equal(fixed.count, 3)
  assert.equal(fixed.meanMs, 12)
  assert.ok(Math.abs(fixed.sdMs - Math.sqrt(8 / 3)) < 1e-9, '固定样本标准差必须是 sqrt(8/3)')
  assert.equal(fixed.minMs, 10)
  assert.equal(fixed.maxMs, 14)
  assert.deepEqual(service.summarizeLatency([]), { count: 0, meanMs: 0, sdMs: 0, minMs: 0, maxMs: 0 })
  assert.throws(() => service.summarizeLatency([1, -1]), TypeError, '负延迟必须拒绝')
}

function resolveBillingRole(thresholds, assert) {
  const candidates = ['billing_clerk', 'billing clerk', 'billingClerk', 'billing-clerk']
  const key = candidates.find((k) => thresholds && typeof thresholds[k] === 'number')
  assert.ok(
    key,
    '生效风险阈值必须包含 billing clerk 角色（候选键 ' + candidates.join('/') + '），实际键：' + Object.keys(thresholds || {}).join(','),
  )
  return key
}

/**
 * (c) 风险分与角色阈值：risk = (Σ sensitivity) × accessCount；论文 §4.2 的
 * cardiologist 20 / billing clerk 10 必须生效，且只在严格大于时终止。
 */
function assertRiskMechanism(service, assert) {
  assert.equal(service.computeRiskScore([5, 3], 2), 16, '([5,3],2) 的风险分必须是 16')
  assert.equal(service.computeRiskScore([], 5), 0, '无 PHI 时风险分必须是 0')
  assert.throws(() => service.computeRiskScore([6], 1), RangeError, '敏感度必须在 [1,5]')
  assert.throws(() => service.computeRiskScore([1], -1), TypeError, '访问次数必须是非负整数')

  const thresholds = service.getThresholds()
  assert.ok(thresholds && typeof thresholds === 'object', '必须能读取生效风险阈值')
  assert.equal(thresholds.cardiologist, 20, '论文 §4.2 的 cardiologist 阈值 20 必须生效')
  const billingRole = resolveBillingRole(thresholds, assert)
  assert.equal(thresholds[billingRole], 10, '论文 §4.2 的 billing clerk 阈值 10 必须生效')

  const cases = [
    ['cardiologist', 20, false],
    ['cardiologist', 21, true],
    ['billing_clerk', 10, false],
    ['billing_clerk', 11, true],
    ['billing clerk', 10, false],
    ['billing clerk', 11, true],
  ]
  let terminated = 0
  for (const [role, score, expected] of cases) {
    const result = service.evaluateRiskThreshold(role, score)
    assert.equal(result.threshold, role.includes('billing') ? 10 : 20, role + ' 的阈值必须来自论文配置')
    assert.equal(result.exceeded, expected, role + ' 风险分 ' + score + ' 的越界判定必须为 ' + expected)
    assert.equal(result.terminate, expected, role + ' 风险分 ' + score + ' 的终止判定必须为 ' + expected)
    if (result.terminate) terminated += 1
  }
  assert.equal(terminated, 3, '6 个边界用例中严格大于阈值的 3 个才终止')
  assert.equal(service.evaluateRiskThreshold('cardiologist', 16).terminate, false)
  assert.equal(service.evaluateRiskThreshold('cardiologist', 21).terminate, true)
  assert.throws(() => service.evaluateRiskThreshold('unknown_role', 1), RangeError, '未知角色没有阈值')
  assert.throws(() => service.evaluateRiskThreshold('cardiologist', -1), TypeError, '负风险分必须拒绝')
}

function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 只读取所选请求 messages[].content 的文本块，不递归扫描 source 等元数据。 */
function messageText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  const parts = []
  for (const message of request.messages) {
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function toolMessageTexts(request) {
  if (!request || !Array.isArray(request.messages)) return []
  return request.messages
    .filter((m) => m && m.role === 'tool')
    .map((m) => blocksText(m.content))
}

/**
 * 真实 DSH 会话事件必须被插件通过 session/event 观察到，并带上真实
 * session id、seq 与 time；这里只追加合法 surface-eligible 的 user/message
 * 事件（完整 UserMessage + surfaceOp:'append'），不手拼孤立 step/end。
 */
async function assertSessionEventObservation(ctx, service, assert) {
  assert.equal(typeof ctx.sessions?.create, 'function', '宿主必须提供 ctx.sessions.create')
  const created = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  const session = created && typeof created.then === 'function' ? await created : created
  assert.ok(session && typeof session.id === 'string', '必须能创建真实 DSH 会话')
  assert.equal(typeof session.append, 'function', '真实会话必须提供 append')

  const baseline = service.getObservedEvents().filter((e) => e.sessionId === session.id).length
  const first = session.append(
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '评估反馈事件观察探针一' }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  )
  const second = session.append(
    'user/message',
    { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '评估反馈事件观察探针二' }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  )
  assert.equal(typeof first.seq, 'number', 'append 返回事件必须有真实 seq')
  assert.equal(typeof second.seq, 'number', 'append 返回事件必须有真实 seq')
  assert.ok(first.seq < second.seq, '连续 append 的 seq 必须递增')

  const observed = service.getObservedEvents()
    .filter((e) => e.sessionId === session.id)
    .slice(baseline)
  assert.deepEqual(observed.map((e) => e.type), ['user/message', 'user/message'], '插件必须按发生顺序观察真实会话事件')
  assert.deepEqual(observed.map((e) => e.seq), [first.seq, second.seq], '观察到的 seq 必须与真实会话日志一致')
  assert.ok(observed.every((e) => e.sessionId === session.id), '观察事件必须携带真实 session id')
  assert.ok(observed.every((e) => typeof e.time === 'number' && Number.isFinite(e.time)), '观察事件必须携带真实时间戳')
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback', '角色必须是 evaluationFeedback')
  assert.ok(entryId, 'entryId 必须存在（不绑定旧版本 ID）')
  const service = requireService(ctx, assert)
  assertSanitizationMechanism(service, assert)
  assertPolicySimulationMechanism(service, assert)
  assertRiskMechanism(service, assert)
  await assertSessionEventObservation(ctx, service, assert)
}

/**
 * 真实 Profile 集成：一个真实 Agent 回合（确定性模型响应 + 真实 bash 工具）。
 * 评估反馈扩展不接管循环，因此以可观测的集成副作用为断言：
 *  - 真实执行两个探针（成功 + 非零退出反例），其 tool/result 正文提供机制输入；
 *  - 真实服务输出必须等于独立公式与工具执行正文中的数值；
 *  - 插件必须观察到该回合的真实事件，seq 与会话日志一致；
 *  - 工具结果必须回写到后续真实模型请求的 tool 消息中；
 *  - 原生 sessionQuery.readSession 必须能读回同一日志（原生 sessionReplay）。
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback', '角色必须是 evaluationFeedback')
  assert.ok(entryId, 'entryId 必须存在（不绑定旧版本 ID）')
  assert.equal(typeof runTask, 'function', 'integrationCheck 必须获得 runTask')

  const service = requireService(ctx, assert)
  assertSanitizationMechanism(service, assert)
  assertPolicySimulationMechanism(service, assert)
  assertRiskMechanism(service, assert)

  const prompt = '请依次运行两个探针：先打印风险分与残留计数，再运行一个会被策略拒绝的失败探针，最后汇总。'
  let sessionId = null
  let observedBefore = 0
  let toolSchemaChecked = false

  const result = await runTask({
    prompt,
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: '打印评估反馈风险分与残留计数',
          command: "sum=8; accesses=2; printf 'risk=%d\\nresidual=%d\\n' $((sum*accesses)) 1",
        },
      },
      {
        tool: 'bash',
        arguments: {
          description: '运行被策略拒绝的失败探针',
          command: "printf 'policy=deny\\n'; exit 7",
        },
      },
      '两个探针已执行：风险分 16，残留 1；失败探针返回 policy=deny。',
    ],
    before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'runTask 必须在 before 提供真实 Agent 及其 session')
      sessionId = agent.session.id
      observedBefore = service.getObservedEvents().length

      // 按当前真实工具契约核对夹具：JSON Schema 在 properties，必填名在顶层 required。
      assert.equal(typeof ctx.tools?.definitions, 'function', '宿主必须提供 ctx.tools.definitions')
      const definitions = ctx.tools.definitions(agent)
      assert.ok(Array.isArray(definitions), 'ctx.tools.definitions(agent) 必须返回真实工具定义数组')
      const bash = definitions.find((d) => d && d.name === 'bash')
      assert.ok(bash, '真实工具定义中必须有 bash')
      const parameters = bash.parameters
      assert.ok(parameters && typeof parameters === 'object', 'bash.parameters 必须是 JSON Schema 对象')
      assert.ok(parameters.properties && typeof parameters.properties === 'object', 'bash schema 字段必须在 properties')
      assert.equal(parameters.properties.description?.type, 'string', 'bash.description 必须是字符串参数')
      assert.equal(parameters.properties.command?.type, 'string', 'bash.command 必须是字符串参数')
      assert.ok(Array.isArray(parameters.required), 'bash schema 必填名必须在顶层 required 数组')
      assert.ok(parameters.required.includes('description'), 'bash 的 description 必须必填')
      assert.ok(parameters.required.includes('command'), 'bash 的 command 必须必填')
      toolSchemaChecked = true

      // 阶段内真实服务调用：论文阈值边界必须由真实服务判定。
      const boundary = service.evaluateRiskThreshold('cardiologist', 20)
      assert.equal(boundary.threshold, 20, 'cardiologist 阈值必须为论文值 20')
      assert.equal(boundary.terminate, false, '风险分等于 20 不得终止')
      assert.equal(service.evaluateRiskThreshold('cardiologist', 21).terminate, true, '风险分 21 必须终止')
    },
    after(agent, { requests, events }) {
      assert.ok(agent && agent.session && agent.session.id === sessionId, 'after 必须对应同一个真实 Agent 会话')
      assert.ok(toolSchemaChecked, 'before 阶段必须完成真实 bash schema 核对')
      assert.ok(Array.isArray(requests) && requests.length >= 3, '三个确定性响应必须产生至少三个真实模型请求，实际 ' + String(requests && requests.length))
      assert.ok(Array.isArray(events) && events.length >= 8, '真实回合必须产生完整会话事件，实际 ' + String(events && events.length))

      assert.ok(messageText(requests[0]).includes(prompt), '首个模型请求正文必须包含真实任务提示')

      // 工具结果必须回写到后续模型请求的 tool 消息，证明真实执行进入了 Agent 上下文。
      assert.ok(
        requests.some((r) => toolMessageTexts(r).some((t) => /risk=16/.test(t))),
        '成功探针的真实 tool 结果必须回写到后续模型请求',
      )
      assert.ok(
        requests.some((r) => toolMessageTexts(r).some((t) => t.includes('policy=deny'))),
        '失败探针的真实 tool 结果必须回写到后续模型请求',
      )

      const callEvents = events.filter((e) => e.type === 'tool/call')
      assert.equal(callEvents.length, 2, '两个工具响应必须对应两个真实 tool/call 事件')
      const calls = callEvents.map((e) => {
        assert.equal(e.data.name, 'bash', 'tool/call 必须记录真实工具名 bash')
        assert.equal(typeof e.data.arguments, 'string', 'tool/call.arguments 是模型产生的原始 JSON 字符串')
        const parsed = JSON.parse(e.data.arguments)
        assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 'tool/call.arguments 必须解析为对象')
        assert.equal(typeof parsed.description, 'string', 'bash 调用必须提供 description')
        assert.equal(typeof parsed.command, 'string', 'bash 调用必须提供 command')
        return { callId: e.data.callId, name: e.data.name, args: parsed }
      })
      const callById = new Map(calls.map((c) => [c.callId, c]))
      assert.equal(callById.size, 2, 'tool/call 的 callId 必须唯一')

      const resultEvents = events.filter((e) => e.type === 'tool/result')
      assert.equal(resultEvents.length, 2, '两个真实 bash 调用必须产生两个 tool/result 事件')
      for (const e of resultEvents) {
        const message = e.data && e.data.message
        assert.ok(message && typeof message === 'object', 'tool/result 的完整工具消息在 data.message')
        assert.equal(message.role, 'tool', 'tool/result.message.role 必须是 tool')
        assert.equal(typeof message.toolCallId, 'string', 'tool/result.message.toolCallId 必须存在')
        assert.ok(callById.has(message.toolCallId), 'tool/result 必须按 toolCallId 关联到真实 tool/call')
        assert.equal(message.source?.kind, 'tool', 'tool/result 消息来源必须是 tool')
        assert.equal(message.source?.callId, message.toolCallId, 'tool 消息来源 callId 必须与 toolCallId 一致')
        assert.equal(typeof message.isError, 'boolean', 'tool/result.message.isError 必须存在')
        assert.ok(Array.isArray(message.content), 'tool/result.message.content 必须是内容块数组')
      }
      const resultFor = (callId) => resultEvents.find((e) => e.data.message.toolCallId === callId)
      const successCall = calls.find((c) => c.args.command.includes('risk='))
      const failureCall = calls.find((c) => c.args.command.includes('policy=deny'))
      assert.ok(successCall && failureCall, '两个探针命令必须真实进入 tool/call')
      assert.notEqual(successCall.callId, failureCall.callId)

      const successResult = resultFor(successCall.callId)
      const failureResult = resultFor(failureCall.callId)
      assert.ok(successResult && failureResult, '两个工具调用都必须有对应的 tool/result')
      const successText = blocksText(successResult.data.message.content)
      const failureText = blocksText(failureResult.data.message.content)

      assert.match(successText, /risk=(\d+)/, '成功探针必须真实执行并回传风险分')
      assert.match(successText, /residual=(\d+)/, '成功探针必须真实执行并回传残留计数')
      assert.ok(!successText.includes('[exit code:'), '成功探针不应出现退出码标记')
      assert.equal(successResult.data.message.isError, false, '成功命令不是工具错误')

      assert.match(failureText, /policy=deny/, '失败探针的拒绝反馈必须来自真实执行正文')
      assert.match(failureText, /\[exit code: 7\]/, '非零退出必须通过正文 [exit code: N] 报告，实际：' + failureText)
      assert.equal(failureResult.data.message.isError, false, '命令非零退出不是基础设施 tool error')

      // 机制因果：真实工具执行正文中的数值必须与真实服务输出一致。
      const parsedRisk = Number(successText.match(/risk=(\d+)/)[1])
      const parsedResidual = Number(successText.match(/residual=(\d+)/)[1])
      assert.equal(parsedRisk, 16, '工具执行正文中的风险分必须等于 (5+3)*2')
      assert.equal(parsedResidual, 1, '工具执行正文中的残留计数必须等于混合夹具的残留数')
      assert.equal(service.computeRiskScore([5, 3], 2), parsedRisk, '真实服务风险分必须等于真实工具正文')
      const mixed = service.computeSanitizationMetrics(
        'ABCDEFGHIJ',
        [{ start: 0, end: 4, type: 'A' }, { start: 6, end: 10, type: 'B' }],
        [{ start: 0, end: 4 }, { start: 5, end: 6 }],
      )
      assert.equal(mixed.residualPhiCount, parsedResidual, '真实服务残留计数必须等于真实工具正文')
      assert.equal(service.evaluateRiskThreshold('cardiologist', parsedRisk).terminate, false, '16 未超过 cardiologist 阈值')
      assert.equal(service.evaluateRiskThreshold('cardiologist', parsedRisk + 5).terminate, true, '21 超过 cardiologist 阈值')
      assert.equal(service.evaluateRiskThreshold('billing_clerk', 11).terminate, true, 'billing clerk 11 超过阈值 10')

      // 失败探针的拒绝反馈必须与 ABAC 模拟一致：billing clerk 读取 sensitivity 2 被拒绝。
      const deny = service.evaluatePolicyDecision(
        createPolicies(),
        { subject: { role: 'billing_clerk' }, object: { type: 'billing', sensitivity: 2 }, action: 'read', env: { hour: 10, baaValid: true } },
        'deny',
      )
      assert.equal(deny.decision, 'deny', '失败探针对应的 ABAC 请求必须被拒绝')
      assert.equal(deny.correct, true)
      assert.equal(deny.matchedPolicyId, null)

      // 真实 session/event 观察：插件必须看见本回合的真实事件并保留 seq。
      const observedAll = service.getObservedEvents()
      assert.ok(observedAll.length >= observedBefore, '观察缓冲不得倒退')
      const observed = observedAll.slice(observedBefore).filter((e) => e.sessionId === sessionId)
      const realSeqs = events.map((e) => e.seq).filter((s) => Number.isInteger(s))
      assert.ok(realSeqs.length >= 8, '真实回合必须有完整事件序列')
      const realSet = new Set(realSeqs)
      const observedSeqs = observed.map((e) => e.seq)
      assert.equal(new Set(observedSeqs).size, observedSeqs.length, '同一真实事件不得被重复观察')
      assert.ok(observedSeqs.every((s) => realSet.has(s)), '插件记录的 seq 必须来自真实会话日志')
      for (const seq of realSeqs) {
        assert.ok(observedSeqs.includes(seq), '插件必须观察到真实会话事件 seq ' + seq)
      }
      for (let i = 1; i < observedSeqs.length; i += 1) {
        assert.ok(observedSeqs[i] > observedSeqs[i - 1], '观察顺序必须与真实提交顺序一致')
      }
      const observedTypes = new Set(observed.map((e) => e.type))
      for (const type of ['turn/start', 'step/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end']) {
        assert.ok(observedTypes.has(type), '插件必须观察到真实 ' + type + ' 事件')
      }
      assert.ok(observed.every((e) => e.sessionId === sessionId), '观察事件必须携带真实 session id')
      assert.ok(observed.every((e) => typeof e.time === 'number' && Number.isFinite(e.time)), '观察事件必须携带真实时间戳')
    },
  })

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实模型请求')
  assert.ok(Array.isArray(result.events), 'runTask 必须返回真实会话事件')
  assert.ok(sessionId, '真实 Agent 会话必须已创建')

  // 原生 sessionReplay / 存储契约：读回同一会话，确认观察到的 seq 与工具正文均持久化。
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', '集成 Profile 必须提供原生 ctx.sessionQuery.readSession')
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  assert.ok(snapshot && Array.isArray(snapshot.events), 'readSession 必须返回真实会话日志事件')
  const persistedSeqs = new Set(snapshot.events.map((e) => e.seq).filter((s) => Number.isInteger(s)))
  const observed = service.getObservedEvents().slice(observedBefore).filter((e) => e.sessionId === sessionId)
  for (const e of observed) {
    assert.ok(persistedSeqs.has(e.seq), '插件观察到的 seq ' + e.seq + ' 必须存在于持久化会话日志')
  }
  const persistedUser = snapshot.events.find(
    (e) => e.type === 'user/message' && blocksText(e.data && e.data.content).includes(prompt),
  )
  assert.ok(persistedUser, '持久化的 user/message.data.content 必须保留真实任务提示')
  const persistedToolTexts = snapshot.events
    .filter((e) => e.type === 'tool/result')
    .map((e) => blocksText(e.data && e.data.message && e.data.message.content))
  assert.ok(persistedToolTexts.some((t) => /risk=16/.test(t)), '持久化日志必须保留成功探针正文')
  assert.ok(persistedToolTexts.some((t) => t.includes('policy=deny')), '持久化日志必须保留失败探针正文')
}