// LOCKED: false
/**
 * Independent acceptance for the evaluationFeedback entry (EvoMDT "self-evolution" loop).
 *
 * Control flow taken from the paper (Methods, "self-evolution"): after every task the system
 * evaluates its own trajectory, then (1) revises the agents' instructions and (2) restructures the
 * workflow (dedupe / parallelise / add a role). The paper states this loop is what decides the next
 * instructions, so the decisions must reach a real execution: the observation must feed back into a
 * model-visible turn and into the persisted session surface, not into a report nobody reads.
 *
 * The installed plugin is an *extension* of the native Agent (it does not replace ReAct/AgentFactory):
 *  - observes real session events (turn/start, step/start, tool/call, tool/result) deterministically;
 *  - exposes six-dimension Likert aggregation (mean / 95% CI / high-score rate), ICC(2,1), Spearman,
 *    Tukey fences, weak-dimension detection + prompt revisions, workflow-restructuring suggestions and
 *    baseline regression detection through the `evomdtEvalFeedback` service;
 *  - turns the duplicate-call signal in `tools/post-execute` into `additionalContexts`, which the real
 *    agent loop persists as a `user/message` surface event and re-sends in the next real model request;
 *  - `applyFeedback(session, rubric)` writes the post-task revision into the live Session surface.
 *
 * runtimeCheck asserts the service contract on real created sessions; integrationCheck asserts the
 * closed loop on a deterministic real Agent turn. No external model/network calls, no fake ctx, no
 * import from the plugin source tree.
 *
 * Repair note (repair-28): the previous frozen check called `normalize(requestText(...))` *before*
 * `split('\n')`, so `\s+` collapsing removed every newline: `evidence.line` degenerated into the whole
 * request body (system prompt + history + tool results) and assertion (d) then required a single
 * surface event to carry that whole request — unsatisfiable for any compliant plugin. Here the line is
 * taken from the raw text first and normalised afterwards, and the check explicitly guards that the
 * evidence is a single line and not the whole request. All substantive requirements (duplicate-call
 * counting, dedupe/plan feedback reaching a later real request, real surface persistence, post-task
 * weak-dimension feedback) are kept.
 */

const SERVICE_KEY = 'evomdtEvalFeedback'

/** Paper rubric dimensions (Clinical Appropriateness, Completeness, Efficiency, Evidence, Patient, Safety). */
const SIX_DIMENSIONS = [
  'clinicalAppropriateness',
  'responseCompleteness',
  'responseEfficiency',
  'evidenceUtilization',
  'patientCenteredness',
  'safetyAndEthics',
]

const FULL_RUBRIC = {
  clinicalAppropriateness: [4, 5, 4],
  responseCompleteness: [4, 4, 5],
  responseEfficiency: [3, 4, 3],
  evidenceUtilization: [4, 5, 4],
  patientCenteredness: [3, 4, 4],
  safetyAndEthics: [5, 5, 4],
}

/** clinicalAppropriateness mean 3 (< 3.5) is the only weak dimension; safetyAndEthics 4.75 is not weak. */
const WEAK_RUBRIC = {
  clinicalAppropriateness: [3, 3, 3, 3],
  safetyAndEthics: [5, 5, 4, 5],
}

/** All dimensions >= 3.5 -> no weakness, so no feedback may be written. */
const STRONG_RUBRIC = {
  clinicalAppropriateness: [4, 4, 4, 4],
  safetyAndEthics: [4, 4, 5, 4],
}

function resolveMethod(target, names, label) {
  for (const n of names) {
    if (target && typeof target[n] === 'function') return target[n].bind(target)
  }
  throw new Error(`${SERVICE_KEY} 缺少 ${label}；可接受名：${names.join(' / ')}`)
}

function blockText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/** Model-visible text of one raw DSH request: only text blocks of messages[].content, never the whole object. */
function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return ''
  return request.messages.map((m) => blockText(m.content)).filter(Boolean).join('\n')
}

/** Model-visible text of one persisted session event, per real event shape. */
function eventText(event) {
  const data = (event && event.data) || {}
  if (event.type === 'user/message') return blockText(data.content)
  if (event.type === 'developer/message') return blockText(data.message && data.message.content)
  if (event.type === 'assistant/message') return blockText(data.message && data.message.content)
  if (event.type === 'tool/result') return blockText(data.message && data.message.content)
  return ''
}

function normalize(s) {
  return String(s).replace(/\s+/g, ' ').trim()
}

function newEvents(session, previousCount) {
  const all = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
  return all.slice(previousCount)
}

function surfaceFeedback(events) {
  return events.filter((e) => e.type === 'user/message' || e.type === 'developer/message')
}

/** Call the feedback-application entry with a real Session, tolerating (session|sessionId). */
async function applyFeedbackOn(apply, session, payload, beforeCount, assert) {
  let firstError
  try {
    await apply(session, payload)
  } catch (error) {
    firstError = error
  }
  if (surfaceFeedback(newEvents(session, beforeCount)).length > 0) return
  let secondError
  try {
    await apply(session.id, payload)
  } catch (error) {
    secondError = error
  }
  const appended = surfaceFeedback(newEvents(session, beforeCount))
  assert.ok(
    appended.length > 0,
    'applyFeedback(session, rubric) 必须把反馈写成真实会话的 surface 事件（user/message 或 developer/message）。'
      + ` 首次错误：${firstError ? firstError.message : '无'}；以 sessionId 调用错误：${secondError ? secondError.message : '无'}`,
  )
}

/** A real tool/result event payload for a SessionEventMap tool/result (failed call). */
function failedToolResult(callId) {
  return {
    turn: 1,
    step: 1,
    message: {
      id: `check-result-${callId}`,
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: 'simulated failure' }],
      isError: true,
    },
  }
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', '本 Entry 声明的 harness role')
  assert.ok(ctx && typeof ctx.sessions?.create === 'function', '真实 ctx.sessions.create 必须可用')

  // Real service lookup (never enumerate the symbol-keyed reflect store).
  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc, `真实宿主必须已提供服务 ${SERVICE_KEY}（ctx.reflect.get）`)
  const stats = resolveMethod(svc, ['stats', 'getStats', 'statsFor'], 'stats(sessionId)')
  const allStats = resolveMethod(svc, ['allStats', 'statsAll', 'getAllStats'], 'allStats()')
  const evaluate = resolveMethod(svc, ['evaluate', 'evaluateRubric', 'aggregate'], 'evaluate(rubric)')
  const adjustments = resolveMethod(
    svc,
    ['workflowAdjustments', 'suggestWorkflowAdjustments', 'adjustments'],
    'workflowAdjustments(sessionId)',
  )
  const setBaseline = resolveMethod(svc, ['setBaseline', 'setBaselineSnapshot'], 'setBaseline(sessionId, rubricAggregate)')
  const getBaseline = resolveMethod(svc, ['getBaseline'], 'getBaseline(sessionId)')
  const checkRegression = resolveMethod(
    svc,
    ['checkRegression', 'detectRegressions', 'regression'],
    'checkRegression(sessionId, rubricAggregate)',
  )
  const applyFeedback = resolveMethod(
    svc,
    ['applyFeedback', 'applyEvaluationFeedback', 'applyEvalFeedback', 'injectFeedback'],
    'applyFeedback(session, rubric)',
  )
  const icc = resolveMethod(svc, ['icc21', 'icc'], 'icc21(targets)')
  const spearman = resolveMethod(svc, ['spearman'], 'spearman(xs, ys)')
  const tukey = resolveMethod(svc, ['tukeyFence', 'tukey'], 'tukeyFence(values, k)')

  // --- 1. Real session, real typed events -> per-session accumulation -------------
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, '会话必须有真实 id')
  assert.equal(session.header.cwd, process.cwd(), 'session.header.cwd 必须是真实工作目录')

  const dupArgs = JSON.stringify({ command: 'printf alpha', description: 'print alpha' })
  const otherArgs = JSON.stringify({ command: 'printf beta', description: 'print beta' })
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-1', name: 'bash', arguments: dupArgs })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-2', name: 'bash', arguments: dupArgs })
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-3', name: 'bash', arguments: otherArgs })
  // Non-consecutive repeat of the first signature must NOT be counted as a repeat.
  session.append('tool/call', { turn: 1, step: 1, callId: 'check-call-4', name: 'bash', arguments: dupArgs })
  // tool/result is a surface-eligible event type, so the real append contract requires a surfaceOp.
  session.append('tool/result', failedToolResult('check-call-1'), { surfaceOp: 'append' })

  const s1 = stats(session.id)
  assert.equal(s1.turns, 1, '真实 turn/start 应计 1 个回合')
  assert.equal(s1.steps, 1, '真实 step/start 应计 1 个步骤')
  assert.equal(s1.toolCalls, 4, '4 次真实 tool/call 必须计 4 次')
  assert.equal(s1.repeatedToolCalls, 1, '仅相邻重复的 (name,arguments) 计 1 次重复；隔一次后的同参调用不得计入')
  assert.equal(s1.toolFailures, 1, 'isError=true 的 tool/result 必须计 1 次工具失败')

  // Second session stays independent; unknown ids read as zero, not as the first session.
  const other = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } })
  other.append('turn/start', { turn: 1 })
  assert.equal(stats(other.id).turns, 1, '第二个会话独立累计')
  assert.equal(stats(other.id).toolCalls, 0, '第二个会话不得共享第一会话的工具计数')
  assert.equal(stats(other.id).toolFailures, 0, '第二个会话不得共享第一会话的失败计数')
  const unknown = stats('check/does-not-exist')
  assert.ok(unknown && unknown.turns === 0 && unknown.toolCalls === 0, '未知会话的统计必须为零值，而不是其他会话的数据')
  const all = allStats()
  assert.equal(all[session.id] && all[session.id].toolCalls, 4, 'allStats 必须按会话 id 暴露累计值')
  assert.equal(all[other.id] && all[other.id].turns, 1, 'allStats 必须分别暴露每个会话')

  // Workflow restructuring suggestions must be driven by the observed signals (paper: adjust team structure).
  const adjDedupe = adjustments(session.id)
  assert.ok(Array.isArray(adjDedupe), 'workflowAdjustments 必须返回列表')
  assert.ok(
    adjDedupe.some((a) => /dedupe|repeat|duplicate/i.test(JSON.stringify(a))),
    `观察到的重复调用必须产生去重建议，实际：${JSON.stringify(adjDedupe)}`,
  )
  const adjRole = adjustments(session.id, { weakDimensions: ['clinicalAppropriateness', 'responseEfficiency'] })
  assert.ok(
    adjRole.some((a) => /add-specialist-role/i.test(JSON.stringify(a))),
    `多个薄弱维度必须建议补角色，实际：${JSON.stringify(adjRole)}`,
  )
  const adjSerial = adjustments(session.id, { serialBottleneck: true })
  assert.ok(
    adjSerial.some((a) => /parallel/i.test(JSON.stringify(a))),
    `串行瓶颈信号必须建议并行化，实际：${JSON.stringify(adjSerial)}`,
  )
  assert.ok(
    !adjustments(other.id).some((a) => /dedupe|add-specialist-role|parallel/i.test(JSON.stringify(a))),
    '无信号的会话不得产生去重/补角色/并行化建议',
  )

  // --- 2. Six-dimension Likert aggregation -> weak dimension + prompt revision ----
  const full = evaluate(FULL_RUBRIC)
  assert.ok(full && full.aggregate, 'evaluate 必须返回六维聚合结果')
  const aggKeys = Object.keys(full.aggregate)
  assert.equal(aggKeys.length, SIX_DIMENSIONS.length, '聚合必须覆盖论文六维评分')
  for (const dim of SIX_DIMENSIONS) {
    const a = full.aggregate[dim]
    assert.ok(a && a.n === FULL_RUBRIC[dim].length, `${dim} 的样本数必须等于评分条数`)
    assert.ok(a.lower < a.mean && a.mean < a.upper, `${dim} 的 95% CI 必须包住均值（3 个样本）`)
    assert.ok(a.highScoreRate >= 0 && a.highScoreRate <= 1, `${dim} 的高分率必须在 [0,1]`)
  }
  // Independent arithmetic for the configured high-score threshold (>= 4): [3,4,3] -> 1/3.
  assert.ok(
    Math.abs(full.aggregate.responseEfficiency.highScoreRate - 1 / 3) < 1e-9,
    `高分率（>=4）对 [3,4,3] 应为 1/3，实际 ${full.aggregate.responseEfficiency.highScoreRate}`,
  )

  const evaluation = evaluate(WEAK_RUBRIC)
  const clinical = evaluation.aggregate.clinicalAppropriateness
  const safety = evaluation.aggregate.safetyAndEthics
  assert.ok(clinical && Math.abs(clinical.mean - 3) < 1e-9, 'clinicalAppropriateness 均值应为 3')
  assert.ok(safety && Math.abs(safety.mean - 4.75) < 1e-9, 'safetyAndEthics 均值应为 (5+5+4+5)/4 = 4.75')
  assert.ok(
    clinical.n === 4 && clinical.lower < clinical.mean && clinical.upper > clinical.mean,
    '95% CI 必须按样本计算并包住均值（4 个样本，CI 半宽 > 0）',
  )
  assert.ok(Math.abs(safety.highScoreRate - 1) < 1e-9, '高分率（>=4）对 safetyAndEthics 应为 4/4 = 1')
  assert.ok(Math.abs(clinical.highScoreRate - 0) < 1e-9, 'clinicalAppropriateness 无 >=4 分，高分率应为 0')

  const weakDims = (evaluation.weaknesses || []).map((w) => w && w.dimension)
  assert.deepEqual(weakDims, ['clinicalAppropriateness'], '仅均值 3.0 < 3.5 的维度应判为薄弱（4.75 不应判弱）')
  assert.ok(Array.isArray(evaluation.promptRevisions) && evaluation.promptRevisions.length === 1, '每个薄弱维度生成一条提示词修订建议')
  const hint = evaluation.promptRevisions[0] && evaluation.promptRevisions[0].hint
  assert.ok(typeof hint === 'string' && hint.trim().length > 0, '提示词修订建议必须有可执行的正文')

  // Boundary / negative: Likert outside [1,5] must be rejected by the real service.
  let rejected = false
  try {
    evaluate({ clinicalAppropriateness: [0] })
  } catch {
    rejected = true
  }
  assert.ok(rejected, '越界 Likert 分数（0）必须被拒绝，而不是静默聚合')

  // --- 3. Statistics contract: ICC(2,1), Spearman, Tukey fences ------------------
  const perfect = icc([[1, 1], [2, 2], [3, 3], [4, 4]])
  assert.ok(Math.abs(perfect - 1) < 1e-9, `两名评分者完全一致时 ICC(2,1) 应为 1，实际 ${perfect}`)
  const biased = icc([[1, 2], [2, 3], [3, 4], [4, 5]])
  assert.ok(biased > 0 && biased < 1, `仅评分者偏移（无交互）时绝对一致性 ICC(2,1) 应严格小于 1，实际 ${biased}`)
  let iccRejected = false
  try {
    icc([[1, 2]])
  } catch {
    iccRejected = true
  }
  assert.ok(iccRejected, '少于 2 个被评对象的 ICC 必须被拒绝')

  assert.ok(Math.abs(spearman([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9, '单调同向序列的 Spearman 应为 1')
  assert.ok(Math.abs(spearman([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]) + 1) < 1e-9, '单调反向序列的 Spearman 应为 -1')
  const tied = 4.5 / Math.sqrt(4.5 * 5)
  assert.ok(Math.abs(spearman([1, 2, 2, 3], [1, 2, 3, 4]) - tied) < 1e-9, `并列取平均秩的 Spearman 应为 ${tied}`)

  const fence = tukey([1, 1, 2, 2, 3, 3, 4, 4, 100], 1.5)
  assert.deepEqual(fence.outliers, [100], 'Tukey 1.5 IQR 下 100 必须是唯一离群值')
  assert.ok(fence.inliers.length === 8, '其余 8 个评分必须留在内点集')
  assert.ok(Math.abs(fence.lower - -1) < 1e-9 && Math.abs(fence.upper - 7) < 1e-9, 'Tukey 围栏应为 Q1-1.5IQR=-1、Q3+1.5IQR=7')

  // --- 4. Baseline snapshot -> regression (threshold = base - tolerance = 3.9) ---
  const baseline = { clinicalAppropriateness: { mean: 4.0 }, safetyAndEthics: { mean: 4.0 } }
  const stored = setBaseline(session.id, baseline)
  assert.ok(stored && Math.abs(stored.clinicalAppropriateness - 4) < 1e-9, 'setBaseline 必须保存每个维度的基线均值')
  const readBack = getBaseline(session.id)
  assert.ok(readBack && readBack.clinicalAppropriateness === 4, 'getBaseline 必须读回刚设置的基线')
  const regressions = checkRegression(session.id, {
    clinicalAppropriateness: { mean: 3.85 }, // 3.85 < 3.9 -> regression
    safetyAndEthics: { mean: 3.95 }, // 3.95 >= 3.9 -> within tolerance
  })
  assert.ok(Array.isArray(regressions), 'checkRegression 必须返回列表')
  assert.deepEqual(
    regressions.map((r) => r.dimension),
    ['clinicalAppropriateness'],
    '容差 0.1 下：3.85 < 3.9 退化，3.95 >= 3.9 不算退化',
  )

  // --- 5. Closed loop: feedback must be written into the live Session surface -----
  const beforeCount = session.snapshotEvents().length
  await applyFeedbackOn(applyFeedback, session, WEAK_RUBRIC, beforeCount, assert)
  const applied = surfaceFeedback(newEvents(session, beforeCount))
  assert.equal(applied.length, 1, '一次 applyFeedback 必须恰好追加 1 条 surface 事件')
  const appliedEvent = applied[0]
  assert.equal(appliedEvent.data && appliedEvent.data.role, 'user', '写入的 surface 事件 data 必须满足 UserMessage 契约（role=user）')
  assert.ok(
    Array.isArray(appliedEvent.data.content) && appliedEvent.data.content.some((b) => b && b.type === 'text'),
    '写入的 surface 事件必须携带文本内容块',
  )
  const appliedText = normalize(applied.map(eventText).join('\n'))
  assert.ok(appliedText.length > 0, '反馈事件必须携带模型可见文本')
  assert.ok(
    appliedText.includes(normalize(hint)),
    `应用后的 surface 事件必须包含刚生成的修订建议正文（期望包含：${normalize(hint)}；实际：${appliedText.slice(0, 200)}）`,
  )

  // Negative: no weak dimension -> nothing may be appended.
  const strongBefore = session.snapshotEvents().length
  const strongApplied = await applyFeedback(session, STRONG_RUBRIC)
  assert.equal(strongApplied && strongApplied.applied, false, '六维均 >= 3.5 时 applyFeedback 必须报告未应用')
  assert.equal(
    surfaceFeedback(newEvents(session, strongBefore)).length,
    0,
    '没有薄弱维度时不得向会话写入反馈事件',
  )

  // Entry id is informational only; a new version keeps the same mechanism.
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 由宿主提供')
}

export async function integrationCheck(ctx, assert, { role, runTask, entryId }) {
  assert.equal(role, 'evaluationFeedback', '本 Entry 声明的 harness role')
  const svc = ctx.reflect.get(SERVICE_KEY)
  assert.ok(svc, `真实宿主必须已提供服务 ${SERVICE_KEY}（ctx.reflect.get）`)
  const stats = resolveMethod(svc, ['stats', 'getStats', 'statsFor'], 'stats(sessionId)')
  const evaluate = resolveMethod(svc, ['evaluate', 'evaluateRubric', 'aggregate'], 'evaluate(rubric)')
  const adjustments = resolveMethod(
    svc,
    ['workflowAdjustments', 'suggestWorkflowAdjustments', 'adjustments'],
    'workflowAdjustments(sessionId)',
  )
  const applyFeedback = resolveMethod(
    svc,
    ['applyFeedback', 'applyEvaluationFeedback', 'applyEvalFeedback', 'injectFeedback'],
    'applyFeedback(session, rubric)',
  )

  const state = { postTurn: 'pending', error: null }
  let agentSession
  let bashShape
  const duplicateArgs = { command: 'printf alpha', description: 'print alpha' }
  const distinctArgs = { command: 'printf beta', description: 'print beta' }
  const duplicated = normalize(JSON.stringify(duplicateArgs))

  const result = await runTask({
    prompt: '执行两次完全相同的打印命令，然后执行一条不同的打印命令并结束。',
    responses: [
      { tool: 'bash', arguments: duplicateArgs },
      { tool: 'bash', arguments: duplicateArgs }, // identical repeat -> self-evolution signal
      { tool: 'bash', arguments: distinctArgs },
      '已完成。',
    ],
    before(agent) {
      agentSession = agent.session
      const defs = ctx.tools.definitions(agent)
      const bash = defs.find((d) => d && d.name === 'bash')
      assert.ok(bash, '真实 Agent 必须能看到 bash 工具')
      bashShape = JSON.stringify(bash)
      assert.ok(bashShape.includes('"command"'), 'bash 契约必须包含 command 参数')
      assert.ok(bashShape.includes('"description"'), 'bash 契约必须包含 description 参数（当前原生 bash 必填）')
    },
    async after(agent, { requests, events }) {
      try {
        const session = agent.session
        assert.ok(session && typeof session.id === 'string', '真实 Agent 必须持有真实 session')
        assert.ok(Array.isArray(requests) && requests.length >= 2, '多步工具回合必须产生至少 2 次真实模型请求')

        // (a) Real observation: the service counted the actual turn.
        const counts = stats(session.id)
        assert.equal(counts.turns, 1, '真实回合应计 1')
        assert.equal(counts.toolCalls, 3, '3 次真实 bash 调用必须计 3 次')
        assert.equal(counts.repeatedToolCalls, 1, '仅一次重复调用（第 2 次与第 1 次同名同参）应计 1')
        assert.equal(counts.toolFailures, 0, '三次 bash 均成功，失败计数必须为 0')

        // (b) Workflow restructuring suggestion driven by the observed repetition.
        const adj = adjustments(session.id)
        assert.ok(Array.isArray(adj), 'workflowAdjustments 必须返回列表')
        assert.ok(
          JSON.stringify(adj).match(/dedupe|repeat|duplicate|重复/i),
          `重复调用必须产生去重/结构调整建议，实际：${JSON.stringify(adj)}`,
        )

        // (c) The decision must drive the execution: guidance must reach a later real request.
        // Take the line from the RAW request text and normalise afterwards; normalising first would
        // collapse every newline and turn the evidence into the whole request body.
        const guidanceRe = /dedupe|duplicate|repeat|repeat-tool|重复|不要重复|去重|先列计划|计划再执行/i
        const firstText = normalize(requestText(requests[0]))
        assert.ok(firstText.includes('执行两次完全相同的打印命令'), '首个请求必须携带任务提示（对照基线）')
        let evidence = null
        for (let i = 1; i < requests.length && !evidence; i += 1) {
          const raw = requestText(requests[i])
          const candidates = raw
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 20 && guidanceRe.test(l))
            .map(normalize)
            .filter((l) => !firstText.includes(l))
          if (candidates.length > 0) evidence = { index: i, line: candidates[0] }
        }
        assert.ok(
          evidence,
          '重复调用后的修订指令必须进入后续真实模型请求（requests[1..] 的 messages[].content 文本块）；'
            + '未在任务提示之外的文本行中观察到去重/计划性指令',
        )
        // Guard the previous defect: the evidence must be a single instruction line, not the whole request.
        const wholeRequest = normalize(requestText(requests[evidence.index]))
        assert.ok(
          evidence.line.length > 20 && evidence.line.length < wholeRequest.length,
          `证据必须是请求中的单行修订指令，而不是整条请求正文（证据长度 ${evidence.line.length}，请求长度 ${wholeRequest.length}）`,
        )
        assert.ok(
          !firstText.includes(evidence.line),
          '基线请求（requests[0]）不得已经包含该修订指令，否则无法证明是插件注入的',
        )

        // (d) Feedback is persisted on the surface, not only in memory.
        const carriers = events.filter(
          (e) => (e.type === 'user/message' || e.type === 'developer/message')
            && normalize(eventText(e)).includes(evidence.line),
        )
        assert.ok(
          carriers.length > 0,
          `注入的修订指令必须以真实 user/message 或 developer/message 事件持久化（证据：${evidence.line}）`,
        )
        state.evidence = evidence.line

        // (e) Post-turn evaluation -> applied feedback on the live Agent session.
        const evaluation = evaluate(WEAK_RUBRIC)
        const weakDims = (evaluation.weaknesses || []).map((w) => w && w.dimension)
        assert.deepEqual(weakDims, ['clinicalAppropriateness'], '任务后评估必须识别出唯一的薄弱维度')
        const hint = normalize(evaluation.promptRevisions[0].hint)
        const beforeCount = session.snapshotEvents().length
        await applyFeedbackOn(applyFeedback, session, WEAK_RUBRIC, beforeCount, assert)
        const applied = surfaceFeedback(newEvents(session, beforeCount))
        const text = normalize(applied.map(eventText).join('\n'))
        assert.ok(text.includes(hint), `任务后反馈必须写入真实会话 surface（期望包含：${hint}）`)
        state.postTurn = 'ok'
      } catch (error) {
        state.postTurn = 'failed'
        state.error = error
        throw error
      }
    },
  })

  assert.ok(result && Array.isArray(result.requests), 'runTask 必须返回真实模型请求')
  assert.ok(Array.isArray(result.events), 'runTask 必须返回真实会话事件')
  assert.ok(
    result.requests.length >= 2 && result.requests[0].messages && result.requests[0].messages.length > 0,
    '真实请求必须保留原始 DSH 消息结构',
  )

  // Post-task readback through the service (independent of the after() closure).
  assert.ok(agentSession, 'before(agent) 必须提供真实 Agent（含 session）')
  assert.equal(
    state.postTurn,
    'ok',
    `任务后反馈阶段必须在真实 Agent 会话上完成（runTask 的 after 必须被等待）；状态：${state.postTurn}`
      + `${state.error ? `，错误：${state.error.message}` : ''}`,
  )
  const finalCounts = stats(agentSession.id)
  assert.equal(finalCounts.turns, 1, '任务结束后按会话 id 读取的回合数必须仍为 1')
  assert.ok(finalCounts.steps >= 3, '四次模型响应至少经历 3 个已进入的步骤')
  assert.ok(
    result.events.some((e) => e.type === 'tool/call' && normalize(String(e.data && e.data.arguments)) === duplicated),
    '重复调用的原始 arguments 必须出现在真实工具事件中（用于独立核对输入）',
  )
  // The same evidence line must be re-readable from the returned raw event stream, not only from the
  // after() closure: that is the persisted-surface proof for the whole task.
  assert.ok(state.evidence, 'after() 必须产出重复调用修订指令的证据行')
  assert.ok(
    result.events.some(
      (e) => (e.type === 'user/message' || e.type === 'developer/message')
        && normalize(eventText(e)).includes(state.evidence),
    ),
    `真实会话事件流中必须能读到插件的去重修订指令（surface 持久化证据：${state.evidence}）`,
  )
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId 由宿主提供')
}