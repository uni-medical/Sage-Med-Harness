// LOCKED: false
/**
 * MedGuards · 关键词优先纠正评分（KPCS）评估反馈插件。
 *
 * 论文：MedGuards（arXiv:2606.25651v2）。本插件只实现论文改版流程中的
 * “确定性评估反馈”这一维度：
 *
 *   K    = n / m，参考句标注关键词在纠正句中的精确命中比例（无关键词时 K=0）
 *   M    = (ROUGE-1 + BERTScore + BLEURT) / 3
 *   KPCS = α·K + (1-α)·M，α 默认 0.5（论文设置）
 *
 * 自一致性率按阶段（detection / localization）统计：
 *   rate = consensus / (consensus + arbitration)
 * 另外单独计数 vote / debate 两类比较记录，不进入该分母。
 *
 * 不改写原生 ReAct 循环、不替换 AgentFactory：插件通过两个模型可见工具
 * （medguards_kpcs_score / medguards_stage_consensus）加一段系统提示上下文，
 * 把评估反馈接到真实 Agent 的可达面上；评估结果是确定性文本度量，不构成
 * 诊断、治疗或临床结论。
 *
 * BERTScore / BLEURT 在无外部模型的前提下用确定性词汇代理（词向量余弦、
 * 字符 4-gram Dice）实现，可通过 createEvaluator({ scorers }) 注入真实模型
 * 打分器覆盖；这一点在 manifest 说明中如实标注为近似。
 */

export const name = 'medguards-kpcs-eval'
export const inject = ['tools', 'systemPrompt']

export const SERVICE_NAME = 'medguardsKpcsEvaluator'
export const TOOL_NAMES = Object.freeze({
  score: 'medguards_kpcs_score',
  stage: 'medguards_stage_consensus',
})
export const PROMPT_SECTION_NAME = 'medguards-kpcs-feedback'
export const STAGES = Object.freeze(['detection', 'localization'])
export const DEFAULT_ALPHA = 0.5

const EVENT_KINDS = Object.freeze({
  'medguards/consensus': 'consensus',
  'medguards/arbitration': 'arbitration',
  'medguards/vote': 'vote',
  'medguards/debate': 'debate',
})

/* ------------------------------------------------------------------ *
 * 纯函数：文本归一化与三项指标
 * ------------------------------------------------------------------ */

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 小写、压缩空白；非字符串一律视为空串，保证评分入口对脏输入是总函数。 */
export function normalizeText(value) {
  if (typeof value !== 'string') return ''
  return value.toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 归一化关键词集合：去空白、去重且保持首次出现顺序。 */
export function normalizeKeywords(keywords) {
  if (!Array.isArray(keywords)) return []
  const seen = new Set()
  const result = []
  for (const raw of keywords) {
    if (typeof raw !== 'string') continue
    const keyword = normalizeText(raw)
    if (!keyword || seen.has(keyword)) continue
    seen.add(keyword)
    result.push(keyword)
  }
  return result
}

/**
 * 关键词是否整词出现在句子中。允许首尾标点（“drip.” 命中 “drip”），
 * 但要求关键词两侧不是字母数字，避免 “heparin” 误命中 “heparinoid”。
 */
export function containsKeyword(sentence, keyword) {
  const text = normalizeText(sentence)
  const target = normalizeText(keyword)
  if (!text || !target) return false
  const body = escapeRegExp(target).replace(/\s+/g, '\\s+')
  return new RegExp(`(^|[^a-z0-9])${body}([^a-z0-9]|$)`).test(text)
}

/**
 * 关键词覆盖 K = n / m（论文式 (1)）。m 是参考句标注关键词数，n 是其中在
 * 纠正句中精确命中的数量；空关键词集合或空纠正句时 K=0（与论文一致：
 * 没有标注关键词即无关键词证据可用）。
 */
export function keywordCoverage(corrected, keywords) {
  const list = normalizeKeywords(keywords)
  const m = list.length
  if (m === 0) return { hits: 0, m: 0, k: 0, keywords: list }
  const hitKeywords = list.filter((keyword) => containsKeyword(corrected, keyword))
  return {
    hits: hitKeywords.length,
    m,
    k: hitKeywords.length / m,
    keywords: hitKeywords,
  }
}

/** 词级 token：小写，按非字母数字切分，丢弃空 token。 */
export function tokenize(value) {
  return normalizeText(value).split(/[^a-z0-9]+/).filter(Boolean)
}

/**
 * ROUGE-1（单字召回）：纠正句的 unigram 在参考句中的带重数命中比例，
 * 分母是参考句 token 数。
 */
export function rouge1(corrected, reference) {
  const referenceTokens = tokenize(reference)
  if (referenceTokens.length === 0) return 0
  const pool = new Map()
  for (const token of referenceTokens) pool.set(token, (pool.get(token) ?? 0) + 1)
  let matched = 0
  for (const token of tokenize(corrected)) {
    const remaining = pool.get(token) ?? 0
    if (remaining > 0) {
      matched += 1
      pool.set(token, remaining - 1)
    }
  }
  return matched / referenceTokens.length
}

/** BERTScore 的确定性代词：词频向量的余弦相似度，取 [0,1]。 */
export function bertScoreProxy(corrected, reference) {
  const a = tokenize(corrected)
  const b = tokenize(reference)
  if (a.length === 0 || b.length === 0) return 0
  const counts = (tokens) => {
    const map = new Map()
    for (const token of tokens) map.set(token, (map.get(token) ?? 0) + 1)
    return map
  }
  const ca = counts(a)
  const cb = counts(b)
  let dot = 0
  for (const [token, count] of ca) dot += count * (cb.get(token) ?? 0)
  const norm = (map) => Math.sqrt([...map.values()].reduce((sum, count) => sum + count * count, 0))
  const na = norm(ca)
  const nb = norm(cb)
  if (na === 0 || nb === 0) return 0
  return Math.min(1, Math.max(0, dot / (na * nb)))
}

/** BLEURT 的确定性代词：字符 4-gram Dice 系数，取 [0,1]。 */
export function bleurtProxy(corrected, reference) {
  const grams = (value) => {
    const text = ` ${normalizeText(value)} `
    const set = new Map()
    if (text.length < 5) {
      set.set(text, 1)
      return set
    }
    for (let index = 0; index + 4 <= text.length; index += 1) {
      const gram = text.slice(index, index + 4)
      set.set(gram, (set.get(gram) ?? 0) + 1)
    }
    return set
  }
  const a = grams(corrected)
  const b = grams(reference)
  if (a.size === 0 || b.size === 0) return 0
  let overlap = 0
  for (const [gram, count] of a) overlap += Math.min(count, b.get(gram) ?? 0)
  const total = [...a.values()].reduce((sum, count) => sum + count, 0)
    + [...b.values()].reduce((sum, count) => sum + count, 0)
  if (total === 0) return 0
  return Math.min(1, Math.max(0, (2 * overlap) / total))
}

/** α 必须是 [0,1] 内的有限数，否则拒绝而不是静默改写。 */
export function normalizeAlpha(value) {
  if (value === undefined || value === null) return DEFAULT_ALPHA
  const alpha = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
    throw new TypeError(`alpha must be a finite number in [0,1], received ${String(value)}`)
  }
  return alpha
}

/** KPCS = α·K + (1-α)·M（论文式 (2)）。 */
export function computeKpcs(keywordCoverageRate, metricScore, alpha = DEFAULT_ALPHA) {
  const k = Number.isFinite(keywordCoverageRate) ? keywordCoverageRate : 0
  const m = Number.isFinite(metricScore) ? metricScore : 0
  const a = normalizeAlpha(alpha)
  return a * k + (1 - a) * m
}

/* ------------------------------------------------------------------ *
 * 自一致性统计：按会话、按阶段隔离
 * ------------------------------------------------------------------ */

function emptyBucket() {
  return { consensus: 0, arbitration: 0, votes: 0, debates: 0 }
}

function addToBucket(bucket, kind) {
  if (kind === 'consensus') bucket.consensus += 1
  else if (kind === 'arbitration') bucket.arbitration += 1
  else if (kind === 'vote') bucket.votes += 1
  else if (kind === 'debate') bucket.debates += 1
}

function bucketStats(bucket) {
  const total = bucket.consensus + bucket.arbitration
  return {
    consensus: bucket.consensus,
    arbitration: bucket.arbitration,
    votes: bucket.votes,
    debates: bucket.debates,
    total,
    selfConsistencyRate: total > 0 ? bucket.consensus / total : null,
    arbitrationRate: total > 0 ? bucket.arbitration / total : null,
  }
}

function normalizeStage(stage) {
  if (typeof stage !== 'string') return 'detection'
  const value = stage.trim().toLowerCase()
  if (STAGES.includes(value)) return value
  return value || 'detection'
}

function sessionKey(session) {
  if (typeof session === 'string') return session
  if (!session || typeof session !== 'object') return 'unscoped-session'
  return String(session.id ?? session.sessionId ?? 'unscoped-session')
}

/**
 * 评估服务。会话内计数与阶段分桶都是纯本地状态；每次调用都显式返回
 * 该会话的快照视图，避免调用方共享可变对象。
 */
export function createEvaluator(options = {}) {
  const alpha = normalizeAlpha(options.alpha)
  const bertScore = typeof options.scorers?.bertScore === 'function' ? options.scorers.bertScore : bertScoreProxy
  const bleurt = typeof options.scorers?.bleurt === 'function' ? options.scorers.bleurt : bleurtProxy
  const records = new Map()

  function recordFor(key) {
    let record = records.get(key)
    if (!record) {
      record = { total: emptyBucket(), stages: {} }
      records.set(key, record)
    }
    return record
  }

  function stageRecord(record, stage) {
    const key = normalizeStage(stage)
    let bucket = record.stages[key]
    if (!bucket) {
      bucket = emptyBucket()
      record.stages[key] = bucket
    }
    return bucket
  }

  function stats(sessionId) {
    const keys = sessionId === undefined || sessionId === null
      ? [...records.keys()]
      : [sessionKey(sessionId)]
    const total = emptyBucket()
    const stages = {}
    for (const key of keys) {
      const record = records.get(key)
      if (!record) continue
      total.consensus += record.total.consensus
      total.arbitration += record.total.arbitration
      total.votes += record.total.votes
      total.debates += record.total.debates
      for (const [stage, bucket] of Object.entries(record.stages)) {
        const target = stages[stage] ?? (stages[stage] = emptyBucket())
        target.consensus += bucket.consensus
        target.arbitration += bucket.arbitration
        target.votes += bucket.votes
        target.debates += bucket.debates
      }
    }
    const stageStats = {}
    for (const stage of STAGES) {
      stageStats[stage] = bucketStats(stages[stage] ?? emptyBucket())
    }
    for (const [stage, bucket] of Object.entries(stages)) {
      if (!stageStats[stage]) stageStats[stage] = bucketStats(bucket)
    }
    const aggregate = bucketStats(total)
    return {
      ...aggregate,
      stages: stageStats,
      byStage: stageStats,
    }
  }

  return {
    alpha,
    serviceName: SERVICE_NAME,

    /**
     * 评估一条纠正句：corrected 为模型/代理给出的纠正文本，reference 为
     * 金标准参考句，keywords 为参考句的标注关键词集合。
     */
    score(corrected, reference, keywords) {
      const coverage = keywordCoverage(corrected, keywords)
      const rouge = rouge1(corrected, reference)
      const bert = clampUnit(bertScore(corrected, reference))
      const bleu = clampUnit(bleurt(corrected, reference))
      const metric = (rouge + bert + bleu) / 3
      const kpcs = computeKpcs(coverage.k, metric, alpha)
      return {
        alpha,
        k: coverage.k,
        m: metric,
        kpcs,
        rouge1: rouge,
        bertscore: bert,
        bleurt: bleu,
        components: { rouge1: rouge, bertscore: bert, bleurt: bleu },
        hits: coverage.hits,
        keywordCount: coverage.m,
        matchedKeywords: [...coverage.keywords],
      }
    },

    /**
     * 记录一条阶段记录。既接受 SessionEvent（{type,data:{stage}}）也接受
     * 显式记录（{type,stage}），因此工具内联调用与事件回放走同一条路径。
     */
    observe(session, event) {
      const kind = EVENT_KINDS[event?.type]
      if (!kind) return null
      const stage = normalizeStage(event?.data?.stage ?? event?.stage)
      const record = recordFor(sessionKey(session))
      addToBucket(record.total, kind)
      addToBucket(stageRecord(record, stage), kind)
      return { kind, stage, sessionId: sessionKey(session) }
    },

    /** 记录一次两个判定的比较结果：一致=consensus，冲突=arbitration。 */
    recordComparison(session, stage, kind) {
      if (EVENT_KINDS[`medguards/${kind}`] !== kind) {
        throw new TypeError(`unknown comparison kind: ${String(kind)}`)
      }
      const record = recordFor(sessionKey(session))
      addToBucket(record.total, kind)
      addToBucket(stageRecord(record, stage), kind)
      return { kind, stage: normalizeStage(stage), sessionId: sessionKey(session) }
    },

    stats,

    reset(sessionId) {
      if (sessionId === undefined || sessionId === null) records.clear()
      else records.delete(sessionKey(sessionId))
      return stats(sessionId)
    },

    snapshot() {
      const result = {}
      for (const key of records.keys()) result[key] = stats(key)
      return result
    },
  }
}

function clampUnit(value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/* ------------------------------------------------------------------ *
 * 模型可见工具
 * ------------------------------------------------------------------ */

function formatNumber(value) {
  return Number.isFinite(value) ? value.toFixed(6) : 'NaN'
}

function renderScore(value) {
  return [
    `KPCS=${formatNumber(value.kpcs)} (alpha=${formatNumber(value.alpha)}, K=${formatNumber(value.k)}, M=${formatNumber(value.m)})`,
    `K=${formatNumber(value.k)} (annotated keywords hit: ${value.hits}/${value.keywordCount})`,
    `ROUGE-1=${formatNumber(value.rouge1)} BERTScore=${formatNumber(value.bertscore)} BLEURT=${formatNumber(value.bleurt)}`,
    `matched keywords: ${value.matchedKeywords.length > 0 ? value.matchedKeywords.join(', ') : '(none)'}`,
  ].join('\n')
}

function normalizeScoreArguments(args) {
  const reference = typeof args?.reference === 'string' ? args.reference : ''
  const corrected = typeof args?.corrected === 'string' ? args.corrected : ''
  if (!reference.trim()) throw new TypeError('reference must be a non-empty string')
  if (!Array.isArray(args?.keywords)) throw new TypeError('keywords must be an array of strings')
  return { reference, corrected, keywords: normalizeKeywords(args.keywords) }
}

/** 比较两个代理判定：归一化后相等视为共识，否则视为需要仲裁的分歧。 */
export function compareVerdicts(first, second) {
  const a = normalizeText(typeof first === 'string' ? first : '')
  const b = normalizeText(typeof second === 'string' ? second : '')
  if (!a || !b) throw new TypeError('both verdicts must be non-empty strings')
  return a === b ? 'consensus' : 'arbitration'
}

export function createScoreTool(evaluator) {
  if (!evaluator || typeof evaluator.score !== 'function') {
    throw new TypeError('createScoreTool requires the KPCS evaluator service')
  }
  return {
    name: TOOL_NAMES.score,
    description:
      'Score a corrected medical sentence with the MedGuards KPCS evaluator: keyword coverage K=n/m over the '
      + "reference's annotated keywords, metric M = mean(ROUGE-1, BERTScore, BLEURT), and KPCS = alpha*K + (1-alpha)*M "
      + 'with alpha=0.5. Deterministic local computation; no model call, no diagnosis.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reference: {
          type: 'string',
          description: 'Gold-standard reference medical sentence (the annotated keyword source).',
        },
        corrected: {
          type: 'string',
          description: 'Corrected sentence produced by the agent/verifier, scored against the reference.',
        },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: "Annotated keywords of the reference sentence; coverage counts exact keyword hits.",
        },
      },
      required: ['reference', 'corrected', 'keywords'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: renderScore(value) }],
    },
    async execute(args) {
      const { reference, corrected, keywords } = normalizeScoreArguments(args)
      return evaluator.score(corrected, reference, keywords)
    },
  }
}

export function createStageTool(evaluator) {
  if (!evaluator || typeof evaluator.recordComparison !== 'function') {
    throw new TypeError('createStageTool requires the KPCS evaluator service')
  }
  return {
    name: TOOL_NAMES.stage,
    description:
      'Record one MedGuards self-check comparison for the calling agent session: compare two agent/verifier '
      + 'verdicts on the same correction (agree => consensus, disagree => arbitration) at a stage (detection or '
      + 'localization) and return the updated per-stage self-consistency rate. Deterministic local bookkeeping.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stage: {
          type: 'string',
          enum: [...STAGES],
          description: 'Self-check stage to attribute the comparison to; defaults to detection.',
        },
        agent1: {
          type: 'string',
          description: 'Verdict of the first (primary) agent or verifier, e.g. the correction text.',
        },
        agent2: {
          type: 'string',
          description: 'Verdict of the second (peer/partner) agent or verifier for the same case.',
        },
        note: {
          type: 'string',
          description: 'Optional free-form note kept out of the counters.',
        },
      },
      required: ['agent1', 'agent2'],
    },
    output: {
      schema: {},
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            `stage=${value.stage} decision=${value.decision}`,
            `self-consistency: consensus=${value.stats.consensus} arbitration=${value.stats.arbitration} rate=${value.stats.selfConsistencyRate === null ? 'n/a' : formatNumber(value.stats.selfConsistencyRate)}`,
          ].join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const first = typeof args?.agent1 === 'string' ? args.agent1 : ''
      const second = typeof args?.agent2 === 'string' ? args.agent2 : ''
      const decision = compareVerdicts(first, second)
      const stage = normalizeStage(args?.stage)
      const session = exec?.agent?.session?.id ?? exec?.agent?.session ?? 'unscoped-session'
      evaluator.recordComparison(session, stage, decision)
      return {
        stage,
        decision,
        note: typeof args?.note === 'string' ? args.note : '',
        stats: evaluator.stats(session),
      }
    },
  }
}

/* ------------------------------------------------------------------ *
 * DSH 插件入口
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required')
  const evaluator = createEvaluator(config)
  const disposers = []

  if (typeof ctx.provide === 'function') ctx.provide(SERVICE_NAME, evaluator)

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createScoreTool(evaluator)))
    disposers.push(ctx.tools.register(createStageTool(evaluator)))
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION_NAME,
      order: 45,
      text: () => [
        '## MedGuards KPCS evaluation feedback',
        `Call ${TOOL_NAMES.score} with reference/corrected/keywords to obtain the deterministic KPCS feedback`,
        '(K = annotated-keyword coverage, M = mean of ROUGE-1, BERTScore and BLEURT, KPCS = 0.5*K + 0.5*M).',
        `Call ${TOOL_NAMES.stage} with stage/agent1/agent2 after a detection or localization self-check to record`,
        'whether the two verdicts agreed (consensus) or conflicted (arbitration) and to read the per-stage',
        'self-consistency rate. These scores are text metrics only; they are not a diagnosis or treatment advice.',
      ].join('\n'),
    })
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        evaluator.observe(session, event)
      } catch {
        // 统计失败不得中断会话事件链
      }
    })
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          if (typeof dispose === 'function') dispose()
        } catch {
          // best-effort unregistration
        }
      }
    })
  }

  return evaluator
}

export default { name, inject, apply }