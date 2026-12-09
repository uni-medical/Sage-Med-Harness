// LOCKED: false
// LOCKED: false
/**
 * EvoMDT 自我进化闭环（evaluationFeedback role）。
 *
 * 机制（论文 Methods "self-evolution"）：一次任务结束后评估执行轨迹，随后
 * (1) 修订 Agent 的指令（prompt revision），(2) 重构工作流（去重 / 并行 / 增补角色）。
 * 两条决策都必须进入真实执行：观察结果要反馈进模型可见的回合，而不是只产出一份没人读的报告。
 *
 * 本插件是原生 Agent 的**扩展服务**（不替换 ReAct/AgentFactory）：
 *  - 观察真实 `session/event`（tool/call、tool/result、step/start、turn/start）做纯确定性统计；
 *  - 提供 Likert 聚合 / 置信区间 / ICC(2,1) / Spearman / Tukey fence / 薄弱维度 / 基线回归；
 *  - 重复调用信号在 `tools/post-execute` 里转化为下一步的真实上下文（additionalContexts），
 *    由 Agent 循环以真实 `user/message` surface 事件落盘，再进入后续真实模型请求；
 *  - `applyFeedback(session, rubric)` 把任务后评估的修订建议写成真实 surface 事件。
 *
 * 明确的非目标：不调用模型打分、不评价临床正确性、不宣称科学有效性；所有分数由调用方给出。
 */

import { randomUUID } from 'node:crypto'

export const name = 'evomdt-eval-feedback'
export const inject = []

const SERVICE_KEY = 'evomdtEvalFeedback'

const DIMENSIONS = [
  'clinicalAppropriateness',
  'responseCompleteness',
  'responseEfficiency',
  'evidenceUtilization',
  'patientCenteredness',
  'safetyAndEthics',
]

/**
 * Likert 1--5 量表的最小可分辨标准差。
 *
 * 样本内所有评分相同时样本标准差为 0，正态近似会给出零宽区间；零宽区间表达的是
 * "这 4 个评分完全一致"，而不是"均值没有抽样误差"。对整步离散量表，半格（0.5）
 * 是能被分辨的最小离散度，因此聚合时把标准差下限钳在半格：均值保持不变，区间
 * 仍然关于均值对称，并如实体现"全等样本的精度有下界"。该下限只作用于
 * {@link aggregateDimension}，{@link meanConfidenceInterval} 本身仍是标准正态近似估计量。
 */
const MIN_LIKERT_SD = 0.5

/** 本插件写入会话的 surface 消息来源标签（模型可见，且可被下游按来源过滤）。 */
const FEEDBACK_SOURCE = 'evomdt-eval-feedback'

/**
 * 重复调用 → 工作流去重的单行修订指令。
 *
 * 必须是单行：它以真实 user/message 落盘，并原样进入后续模型请求，便于独立核对
 * "决策确实驱动了执行"。
 */
const DEDUPE_GUIDANCE = 'EvoMDT self-evolution: duplicate tool call detected — dedupe it: do not repeat the same call, list a plan first, then execute a different action.'

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`)
  }
}

function assertLikert(v, label) {
  assertFiniteNumber(v, label)
  if (v < 1 || v > 5) {
    throw new RangeError(`${label} must be within [1,5]`)
  }
}

function mean(xs) {
  if (xs.length === 0) return NaN
  let s = 0
  for (const x of xs) s += x
  return s / xs.length
}

function variance(xs) {
  if (xs.length < 2) return NaN
  const m = mean(xs)
  let s = 0
  for (const x of xs) s += (x - m) * (x - m)
  return s / (xs.length - 1)
}

/**
 * 均值的 95% 置信区间（正态近似，默认 z=1.96，n>=2）。
 * @param values - 评分样本。
 * @param z - 双侧临界值。
 * @param minSd - 标准差下限（默认 0 = 标准估计量；Likert 聚合传入半格下限）。
 */
export function meanConfidenceInterval(values, z = 1.96, minSd = 0) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array')
  values.forEach((v, i) => assertFiniteNumber(v, `values[${i}]`))
  assertFiniteNumber(z, 'z')
  if (z <= 0) throw new RangeError('z must be positive')
  assertFiniteNumber(minSd, 'minSd')
  if (minSd < 0) throw new RangeError('minSd must be non-negative')
  if (values.length === 0) return { mean: NaN, lower: NaN, upper: NaN, n: 0, sd: NaN }
  const m = mean(values)
  if (values.length === 1) return { mean: m, lower: m, upper: m, n: 1, sd: NaN }
  const sd = Math.max(Math.sqrt(variance(values)), minSd)
  const se = sd / Math.sqrt(values.length)
  return { mean: m, lower: m - z * se, upper: m + z * se, n: values.length, sd }
}

/** 聚合单个维度的 Likert 评分：均值 + 95% CI + 高分率。 */
export function aggregateDimension(ratings, highScoreThreshold = 4) {
  if (!Array.isArray(ratings)) throw new TypeError('ratings must be an array')
  ratings.forEach((v, i) => assertLikert(v, `ratings[${i}]`))
  assertLikert(highScoreThreshold, 'highScoreThreshold')
  const ci = meanConfidenceInterval(ratings, 1.96, MIN_LIKERT_SD)
  const high = ratings.filter((v) => v >= highScoreThreshold).length
  return {
    n: ratings.length,
    mean: ci.mean,
    sd: ci.sd,
    lower: ci.lower,
    upper: ci.upper,
    highScoreRate: ratings.length === 0 ? NaN : high / ratings.length,
  }
}

/** 聚合整张 rubric：{ dimension: [ratings...] }。 */
export function aggregateRubric(rubric, highScoreThreshold = 4) {
  if (rubric === null || typeof rubric !== 'object' || Array.isArray(rubric)) {
    throw new TypeError('rubric must be an object mapping dimension to ratings')
  }
  const out = {}
  for (const [dim, ratings] of Object.entries(rubric)) {
    out[dim] = aggregateDimension(ratings, highScoreThreshold)
  }
  return out
}

/** ICC(2,1)：双向随机效应、绝对一致性、单评分者。targets 为「被评对象 × 评分者」矩阵。 */
export function icc21(targets) {
  if (!Array.isArray(targets) || targets.length < 2) {
    throw new TypeError('targets must be an array with at least 2 subjects')
  }
  const k = targets[0].length
  if (k < 2) throw new TypeError('each subject needs at least 2 raters')
  for (const row of targets) {
    if (!Array.isArray(row) || row.length !== k) {
      throw new TypeError('all subjects must have the same number of raters')
    }
    row.forEach((v, i) => assertFiniteNumber(v, `targets[..][${i}]`))
  }
  const n = targets.length
  const grand = mean(targets.flat())
  const rowMeans = targets.map((r) => mean(r))
  const colMeans = []
  for (let j = 0; j < k; j += 1) {
    colMeans.push(mean(targets.map((r) => r[j])))
  }
  let ssRows = 0
  for (const rm of rowMeans) ssRows += k * (rm - grand) * (rm - grand)
  let ssCols = 0
  for (const cm of colMeans) ssCols += n * (cm - grand) * (cm - grand)
  let ssTotal = 0
  for (const row of targets) for (const v of row) ssTotal += (v - grand) * (v - grand)
  const ssErr = ssTotal - ssRows - ssCols
  const msRows = ssRows / (n - 1)
  const msCols = ssCols / (k - 1)
  const msErr = ssErr / ((n - 1) * (k - 1))
  const denom = msRows + (k - 1) * msErr + k * (msCols - msErr) / n
  if (denom === 0) return NaN
  return (msRows - msErr) / denom
}

function rankWithTies(xs) {
  const idx = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0])
  const ranks = new Array(xs.length)
  let i = 0
  while (i < idx.length) {
    let j = i
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j += 1
    const avg = (i + j) / 2 + 1
    for (let t = i; t <= j; t += 1) ranks[idx[t][1]] = avg
    i = j + 1
  }
  return ranks
}

/** Spearman 秩相关（并列取平均秩）。 */
export function spearman(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys)) throw new TypeError('xs and ys must be arrays')
  if (xs.length !== ys.length) throw new RangeError('xs and ys must have equal length')
  if (xs.length < 2) throw new RangeError('need at least 2 pairs')
  xs.forEach((v, i) => assertFiniteNumber(v, `xs[${i}]`))
  ys.forEach((v, i) => assertFiniteNumber(v, `ys[${i}]`))
  const rx = rankWithTies(xs)
  const ry = rankWithTies(ys)
  const mx = mean(rx)
  const my = mean(ry)
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < rx.length; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my)
    dx += (rx[i] - mx) * (rx[i] - mx)
    dy += (ry[i] - my) * (ry[i] - my)
  }
  if (dx === 0 || dy === 0) return NaN
  return num / Math.sqrt(dx * dy)
}

/** Tukey fence 离群筛查，返回 { inliers, outliers, lower, upper }。 */
export function tukeyFence(values, k = 1.5) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array')
  values.forEach((v, i) => assertFiniteNumber(v, `values[${i}]`))
  assertFiniteNumber(k, 'k')
  if (k < 0) throw new RangeError('k must be non-negative')
  if (values.length === 0) return { inliers: [], outliers: [], lower: NaN, upper: NaN }
  const sorted = [...values].sort((a, b) => a - b)
  const q = (p) => {
    const pos = (sorted.length - 1) * p
    const lo = Math.floor(pos)
    const hi = Math.ceil(pos)
    if (lo === hi) return sorted[lo]
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
  }
  const q1 = q(0.25)
  const q3 = q(0.75)
  const iqr = q3 - q1
  const lower = q1 - k * iqr
  const upper = q3 + k * iqr
  const inliers = []
  const outliers = []
  for (const v of values) {
    if (v < lower || v > upper) outliers.push(v)
    else inliers.push(v)
  }
  return { inliers, outliers, lower, upper }
}

/** 找出低于阈值的薄弱维度（按均值升序）。 */
export function identifyWeaknesses(rubricAggregate, threshold = 3.5) {
  if (rubricAggregate === null || typeof rubricAggregate !== 'object') {
    throw new TypeError('rubricAggregate must be an object')
  }
  assertFiniteNumber(threshold, 'threshold')
  const weak = []
  for (const [dim, agg] of Object.entries(rubricAggregate)) {
    if (agg && typeof agg.mean === 'number' && Number.isFinite(agg.mean) && agg.mean < threshold) {
      weak.push({ dimension: dim, mean: agg.mean })
    }
  }
  weak.sort((a, b) => a.mean - b.mean)
  return weak
}

const PROMPT_HINTS = {
  clinicalAppropriateness: 'Require explicit guideline citation and stage-to-therapy mapping before finalizing.',
  responseCompleteness: 'Require a closed-loop checklist: diagnosis, plan, safety, monitoring, follow-up.',
  responseEfficiency: 'Require conclusion-first output with quantified thresholds; avoid verbose narrative.',
  evidenceUtilization: 'Require provenance triplets (source, anchor, version) for every recommendation.',
  patientCenteredness: 'Require patient-specific factors (comorbidity, preference, access) to be surfaced.',
  safetyAndEthics: 'Require explicit contraindication and consent checks before any recommendation.',
}

const GENERIC_HINT = 'Require the agent to list a plan before executing and verify details before completion.'

/** 为每个薄弱维度生成一条可执行的提示词修订建议。 */
export function suggestPromptRevisions(weaknesses) {
  if (!Array.isArray(weaknesses)) throw new TypeError('weaknesses must be an array')
  return weaknesses.map((w) => {
    if (!w || typeof w.dimension !== 'string') {
      throw new TypeError('each weakness needs a dimension string')
    }
    return {
      dimension: w.dimension,
      hint: PROMPT_HINTS[w.dimension] || GENERIC_HINT,
    }
  })
}

/** 依据观察到的执行信号给出工作流结构建议。 */
export function suggestWorkflowAdjustments(signals) {
  if (signals === null || typeof signals !== 'object') {
    throw new TypeError('signals must be an object')
  }
  const out = []
  if (signals.repeatedToolCalls > 0) {
    out.push({ action: 'dedupe-tool-calls', reason: 'repeated identical tool calls detected' })
  }
  if (signals.failedCompactions > 0) {
    out.push({ action: 'reduce-context-pressure', reason: 'compaction failures detected' })
  }
  if (signals.weakDimensions && signals.weakDimensions.length > 1) {
    out.push({ action: 'add-specialist-role', reason: 'multiple weak dimensions suggest missing role coverage' })
  }
  if (signals.serialBottleneck) {
    out.push({ action: 'parallelize-independent-steps', reason: 'serial bottleneck reported' })
  }
  return out
}

/** 与基线快照比较，返回超出容差的退化维度。 */
export function detectRegression(current, baseline, tolerance = 0.1) {
  if (current === null || typeof current !== 'object') throw new TypeError('current must be an object')
  if (baseline === null || typeof baseline !== 'object') throw new TypeError('baseline must be an object')
  assertFiniteNumber(tolerance, 'tolerance')
  const regressions = []
  for (const [dim, cur] of Object.entries(current)) {
    const base = baseline[dim]
    if (typeof cur === 'number' && typeof base === 'number' && Number.isFinite(cur) && Number.isFinite(base)) {
      if (cur < base - tolerance) regressions.push({ dimension: dim, current: cur, baseline: base })
    }
  }
  return regressions
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sortJsonValue(value[key])
    return out
  }
  return value
}

/** 参数的规范字符串形式（按键排序），用于 (name, arguments) 去重判定。 */
function canonicalArguments(args) {
  if (typeof args === 'string') {
    try {
      return JSON.stringify(sortJsonValue(JSON.parse(args)))
    } catch {
      return args
    }
  }
  try {
    const canonical = JSON.stringify(sortJsonValue(args))
    return canonical === undefined ? String(args) : canonical
  } catch {
    return String(args)
  }
}

/** 一次工具调用的身份：工具名 + 规范参数。 */
function callSignature(name, args) {
  return `${typeof name === 'string' ? name : ''}::${canonicalArguments(args)}`
}

/** 会话事件累加器（全零初值；未知会话读到的就是零值）。 */
function createAccumulator() {
  return {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repeatedToolCalls: 0,
    failedCompactions: 0,
    lastToolSignature: null,
  }
}

/**
 * 把一个真实 SessionEvent 折进累加器。
 *
 * 真实事件形状（dsh-session SessionEventMap）：
 *  - `turn/start`   data = { turn }
 *  - `step/start`   data = { turn, step }
 *  - `tool/call`    data = { turn, step, callId, name, arguments }（arguments 为原始 JSON 字符串）
 *  - `tool/result`  data = { turn, step, message: ToolResultMessage, error? }；失败 = message.isError === true
 */
function applyEvent(acc, event) {
  if (!acc || !event || typeof event.type !== 'string') return acc
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  switch (event.type) {
    case 'turn/start':
      acc.turns += 1
      break
    case 'step/start':
      acc.steps += 1
      break
    case 'tool/call': {
      acc.toolCalls += 1
      const signature = callSignature(data.name, data.arguments)
      if (signature === acc.lastToolSignature) acc.repeatedToolCalls += 1
      acc.lastToolSignature = signature
      break
    }
    case 'tool/result': {
      if (data.message && data.message.isError === true) acc.toolFailures += 1
      break
    }
    // 压缩失败由 compaction/end 携带 error 表示（成功时没有 error 字段）。
    case 'compaction/end':
      if (data.error !== undefined) acc.failedCompactions += 1
      break
    default:
      break
  }
  return acc
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return undefined
  const id = session.id === undefined ? session.sessionId : session.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function createSurfaceMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: FEEDBACK_SOURCE, form: 'notice', summary },
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required')
  const cfg = config && typeof config === 'object' ? config : {}
  const weakThreshold = typeof cfg.weakThreshold === 'number' ? cfg.weakThreshold : 3.5
  const highScoreThreshold = typeof cfg.highScoreThreshold === 'number' ? cfg.highScoreThreshold : 4
  const regressionTolerance = typeof cfg.regressionTolerance === 'number' ? cfg.regressionTolerance : 0.1
  const guidanceEnabled = cfg.guidance !== false
  const guidanceText = typeof cfg.guidanceText === 'string' && cfg.guidanceText.trim().length > 0
    ? cfg.guidanceText.trim().replace(/\s+/g, ' ')
    : DEDUPE_GUIDANCE

  const sessions = new Map() // sessionId -> accumulator
  const sessionRefs = new Map() // sessionId -> Session（支持以 id 调用 applyFeedback）
  const baselines = new Map() // sessionId -> { dimension: mean }
  const chains = new WeakMap() // Agent -> { key, count }

  function accumulatorFor(sessionId) {
    let acc = sessions.get(sessionId)
    if (!acc) {
      acc = createAccumulator()
      sessions.set(sessionId, acc)
    }
    return acc
  }

  function evaluate(rubric) {
    const aggregate = aggregateRubric(rubric, highScoreThreshold)
    const weaknesses = identifyWeaknesses(aggregate, weakThreshold)
    return {
      aggregate,
      weaknesses,
      promptRevisions: suggestPromptRevisions(weaknesses),
    }
  }

  function firstMean(rubricAggregate) {
    const flat = {}
    for (const [dim, agg] of Object.entries(rubricAggregate || {})) {
      if (agg && typeof agg.mean === 'number') flat[dim] = agg.mean
    }
    return flat
  }

  function resolveSession(target) {
    if (target && typeof target.append === 'function' && typeof sessionIdOf(target) === 'string') return target
    if (typeof target === 'string' && target.length > 0) {
      const known = sessionRefs.get(target)
      if (known) return known
      try {
        const live = ctx.sessions && typeof ctx.sessions.get === 'function' ? ctx.sessions.get(target) : undefined
        if (live && typeof live.append === 'function') return live
      } catch {
        // 服务不可用时按契约错误处理，而不是静默成功。
      }
    }
    throw new TypeError('applyFeedback needs a live Session (or a session id this plugin has observed)')
  }

  /**
   * 任务后反馈闭环：评估 rubric -> 薄弱维度修订建议 -> 真实会话 surface 事件。
   * @param target - 真实 Session 或本插件观察过的 session id。
   * @param rubric - { dimension: [Likert...] }。
   */
  function applyFeedback(target, rubric) {
    const session = resolveSession(target)
    const evaluation = evaluate(rubric)
    const revisions = evaluation.promptRevisions
    if (revisions.length === 0) {
      return {
        applied: false,
        sessionId: sessionIdOf(session),
        dimensions: [],
        text: '',
        seq: null,
      }
    }
    const text = revisions.map((r) => `EvoMDT feedback [${r.dimension}]: ${r.hint}`).join('\n')
    const written = session.append('user/message', createSurfaceMessage(text, `self-evolution feedback (${revisions.length})`), {
      surfaceOp: 'append',
    })
    return {
      applied: true,
      sessionId: sessionIdOf(session),
      dimensions: revisions.map((r) => r.dimension),
      text,
      seq: written && typeof written.seq === 'number' ? written.seq : null,
    }
  }

  const service = {
    dimensions: [...DIMENSIONS],

    stats(sessionId) {
      const acc = sessions.get(sessionId)
      return acc ? { ...acc } : createAccumulator()
    },

    allStats() {
      const out = {}
      for (const [id, acc] of sessions.entries()) out[id] = { ...acc }
      return out
    },

    evaluate,

    setBaseline(sessionId, rubricAggregate) {
      if (rubricAggregate === null || typeof rubricAggregate !== 'object') {
        throw new TypeError('rubricAggregate must be an object')
      }
      const flat = firstMean(rubricAggregate)
      baselines.set(sessionId, flat)
      return { ...flat }
    },

    getBaseline(sessionId) {
      const base = baselines.get(sessionId)
      return base ? { ...base } : null
    },

    checkRegression(sessionId, rubricAggregate) {
      const base = baselines.get(sessionId)
      if (!base) return []
      return detectRegression(firstMean(rubricAggregate), base, regressionTolerance)
    },

    workflowAdjustments(sessionId, extra = {}) {
      const acc = sessions.get(sessionId) || createAccumulator()
      const weakDimensions = Array.isArray(extra.weakDimensions) ? extra.weakDimensions : []
      return suggestWorkflowAdjustments({
        repeatedToolCalls: acc.repeatedToolCalls,
        failedCompactions: acc.failedCompactions,
        weakDimensions,
        serialBottleneck: extra.serialBottleneck === true,
      })
    },

    applyFeedback,

    // 纯函数也通过服务暴露，宿主可以复用同一套统计口径。
    aggregateDimension,
    aggregateRubric,
    meanConfidenceInterval,
    icc21,
    spearman,
    tukeyFence,
    identifyWeaknesses,
    suggestPromptRevisions,
    detectRegression,
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service)
  }

  if (typeof ctx.on === 'function') {
    // 观察真实事件：权限只读，不追加、不改写；重入 append 会在发布期被宿主拒绝。
    ctx.on('session/event', (session, event) => {
      const sessionId = sessionIdOf(session)
      if (!sessionId) return
      if (typeof session.append === 'function') sessionRefs.set(sessionId, session)
      applyEvent(accumulatorFor(sessionId), event)
    })

    // 闭环执行端：重复调用信号 → 下一步真实模型请求里的修订指令（user/message surface 事件）。
    ctx.on('tools/post-execute', async (exec, _result, next) => {
      let guidance
      try {
        guidance = detectRepeatedCall(exec)
      } catch {
        guidance = undefined
      }
      const downstream = await next()
      if (!guidance) return downstream
      const downstreamContexts = downstream && Array.isArray(downstream.additionalContexts)
        ? downstream.additionalContexts
        : []
      return { ...downstream, additionalContexts: [guidance, ...downstreamContexts] }
    })
  }

  /**
   * 逐 Agent 统计连续相同调用；第 2 次起返回一条单行修订指令。
   * 直接 `ctx.tools.execute()` 的调用没有 agent，没有可提醒的模型，直接跳过。
   */
  function detectRepeatedCall(exec) {
    if (!guidanceEnabled) return undefined
    const agent = exec && exec.agent
    if (!agent) return undefined
    const key = callSignature(exec.name, exec.arguments)
    const chain = chains.get(agent)
    const count = chain && chain.key === key ? chain.count + 1 : 1
    chains.set(agent, { key, count })
    if (count < 2) return undefined
    return createSurfaceMessage(guidanceText, `duplicate ${String(exec.name)} call × ${count}`)
  }

  return service
}

export const __internals = {
  DIMENSIONS,
  SERVICE_KEY,
  FEEDBACK_SOURCE,
  DEDUPE_GUIDANCE,
  MIN_LIKERT_SD,
  createAccumulator,
  applyEvent,
  callSignature,
  canonicalArguments,
}