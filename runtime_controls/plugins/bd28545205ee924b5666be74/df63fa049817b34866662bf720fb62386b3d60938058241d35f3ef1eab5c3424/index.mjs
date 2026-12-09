// LOCKED: false
// LOCKED: false
/**
 * Y-KNOT 离线人工评价反馈（evaluationFeedback 角色）。
 *
 * 论文依据：Kim et al., JMIR Med Inform 2025;13:e76848, Table 1。
 * - consistency / coherence / fluency / relevance / safety / satisfaction 为 1-5；
 * - usability 为 1-4；
 * - impact on decision-making 为 positive / no-impact / negative 三级，
 *   且只用于 preanesthetic assessment。
 * 每类文档按 2 名医师、100 对样本设计；报告对除 impact 外的指标取均值，
 * impact 取三级比例。
 *
 * 本插件装配方式是「扩展」：通过 ctx.provide() 注册带插件前缀的服务，
 * 并通过原生 ctx.on('session/event') 观察真实会话里的 user/message 评分正文。
 * 它不替换 Agent 循环 / ReAct / AgentFactory，不调用模型，不生成临床内容。
 */

export const name = 'y-knot-offline-human-eval';
export const inject = [];

// ---- 纯逻辑：量表定义（来自原文 Table 1） ----
export const METRIC_SPECS = Object.freeze({
  consistency: { min: 1, max: 5, kind: 'likert' },
  coherence: { min: 1, max: 5, kind: 'likert' },
  fluency: { min: 1, max: 5, kind: 'likert' },
  relevance: { min: 1, max: 5, kind: 'likert' },
  safety: { min: 1, max: 5, kind: 'likert' },
  satisfaction: { min: 1, max: 5, kind: 'likert' },
  usability: { min: 1, max: 4, kind: 'likert' },
});

export const IMPACT_LEVELS = Object.freeze(['positive', 'no-impact', 'negative']);

// 文档类型 -> 是否要求决策影响评分（原文：仅麻醉评估评决策影响）
export const DOCUMENT_TYPES = Object.freeze({
  'ed-discharge-summary': { requiresImpact: false },
  'preanesthetic-assessment': { requiresImpact: true },
});

export const SERVICE_NAME = 'y-knot-offline-human-eval';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验单条评分记录。
 * record = { documentType, pairId, raterId, scores: {metric: number}, impact?: string }
 * 返回 { ok: true } 或 { ok: false, errors: string[] }
 */
export function validateRatingRecord(record) {
  const errors = [];
  if (!isPlainObject(record)) {
    return { ok: false, errors: ['record must be an object'] };
  }
  const { documentType, pairId, raterId, scores, impact } = record;

  if (typeof documentType !== 'string' || !(documentType in DOCUMENT_TYPES)) {
    errors.push(`unknown documentType: ${String(documentType)}`);
  }
  if (typeof pairId !== 'string' || pairId.length === 0) {
    errors.push('pairId must be a non-empty string');
  }
  if (typeof raterId !== 'string' || raterId.length === 0) {
    errors.push('raterId must be a non-empty string');
  }
  if (!isPlainObject(scores)) {
    errors.push('scores must be an object');
  } else {
    for (const [metric, spec] of Object.entries(METRIC_SPECS)) {
      const value = scores[metric];
      if (value === undefined) {
        errors.push(`missing metric: ${metric}`);
        continue;
      }
      if (!isFiniteNumber(value)) {
        errors.push(`metric ${metric} must be a finite number`);
        continue;
      }
      if (!Number.isInteger(value)) {
        errors.push(`metric ${metric} must be an integer`);
        continue;
      }
      if (value < spec.min || value > spec.max) {
        errors.push(`metric ${metric} out of range [${spec.min},${spec.max}]: ${value}`);
      }
    }
    for (const key of Object.keys(scores)) {
      if (!(key in METRIC_SPECS)) {
        errors.push(`unknown metric: ${key}`);
      }
    }
  }

  const requiresImpact = typeof documentType === 'string' && documentType in DOCUMENT_TYPES
    ? DOCUMENT_TYPES[documentType].requiresImpact
    : false;
  if (requiresImpact) {
    if (impact === undefined) {
      errors.push('impact is required for this documentType');
    } else if (!IMPACT_LEVELS.includes(impact)) {
      errors.push(`impact must be one of ${IMPACT_LEVELS.join('|')}: ${String(impact)}`);
    }
  } else if (impact !== undefined) {
    errors.push('impact is not applicable for this documentType');
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function mean(values) {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * 汇总一组评分记录。
 * 返回按 documentType 分组的统计：
 * { ok, errors, byDocumentType: { [type]: { count, raters, pairs, metrics: {metric: {mean, n}}, impact?: {positive, no-impact, negative, total, proportions} } } }
 */
export function summarizeRatings(records) {
  if (!Array.isArray(records)) {
    return { ok: false, errors: ['records must be an array'], byDocumentType: {} };
  }
  const errors = [];
  const byDocumentType = {};

  records.forEach((record, index) => {
    const check = validateRatingRecord(record);
    if (!check.ok) {
      for (const e of check.errors) errors.push(`record[${index}]: ${e}`);
      return;
    }
    const { documentType, pairId, raterId, scores, impact } = record;
    if (!byDocumentType[documentType]) {
      byDocumentType[documentType] = {
        count: 0,
        raters: new Set(),
        pairs: new Set(),
        metricValues: {},
        impactCounts: { positive: 0, 'no-impact': 0, negative: 0 },
      };
    }
    const bucket = byDocumentType[documentType];
    bucket.count += 1;
    bucket.raters.add(raterId);
    bucket.pairs.add(pairId);
    for (const metric of Object.keys(METRIC_SPECS)) {
      if (!bucket.metricValues[metric]) bucket.metricValues[metric] = [];
      bucket.metricValues[metric].push(scores[metric]);
    }
    if (impact !== undefined) {
      bucket.impactCounts[impact] += 1;
    }
  });

  const result = {};
  for (const [type, bucket] of Object.entries(byDocumentType)) {
    const metrics = {};
    for (const metric of Object.keys(METRIC_SPECS)) {
      const values = bucket.metricValues[metric] || [];
      metrics[metric] = { mean: mean(values), n: values.length };
    }
    const entry = {
      count: bucket.count,
      raters: bucket.raters.size,
      pairs: bucket.pairs.size,
      metrics,
    };
    if (DOCUMENT_TYPES[type] && DOCUMENT_TYPES[type].requiresImpact) {
      const total = bucket.impactCounts.positive + bucket.impactCounts['no-impact'] + bucket.impactCounts.negative;
      const proportions = {};
      for (const level of IMPACT_LEVELS) {
        proportions[level] = total === 0 ? null : bucket.impactCounts[level] / total;
      }
      entry.impact = { ...bucket.impactCounts, total, proportions };
    }
    result[type] = entry;
  }

  return { ok: errors.length === 0, errors, byDocumentType: result };
}

/**
 * 校验评价设计是否满足原文的最小要求：每类文档至少 2 名评分者、至少 1 对样本。
 * 返回 { ok, errors }
 */
export function validateEvaluationDesign(summary, options = {}) {
  const minRaters = Number.isInteger(options.minRaters) ? options.minRaters : 2;
  const minPairs = Number.isInteger(options.minPairs) ? options.minPairs : 1;
  const errors = [];
  if (!isPlainObject(summary) || !isPlainObject(summary.byDocumentType)) {
    return { ok: false, errors: ['summary must be a summarizeRatings result'] };
  }
  const types = Object.keys(summary.byDocumentType);
  if (types.length === 0) {
    errors.push('no document types present');
  }
  for (const type of types) {
    const entry = summary.byDocumentType[type];
    if (entry.raters < minRaters) {
      errors.push(`${type}: raters ${entry.raters} < required ${minRaters}`);
    }
    if (entry.pairs < minPairs) {
      errors.push(`${type}: pairs ${entry.pairs} < required ${minPairs}`);
    }
  }
  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

// ---- 真实会话事件读取：user/message 的正文文本块 ----
/** 只读取消息的 text 内容块，不递归整个对象。 */
export function messageTextBlocks(message) {
  if (!message || typeof message !== 'object') return [];
  const content = message.content;
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  return texts;
}

/**
 * 从一条会话事件中提取可能的评分记录。
 * - 只看 user/message（评分由人在真实会话中提交；assistant/system/developer 不收集）；
 * - 正文必须是单个 text 块里的 JSON 对象；普通文本返回 []；
 * - 返回候选对象数组，是否合法由 validateRatingRecord 判定。
 */
export function candidateRatingsFromEvent(event) {
  if (!event || event.type !== 'user/message') return [];
  const candidates = [];
  for (const text of messageTextBlocks(event.data)) {
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed[0] !== '{') continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isPlainObject(parsed)) candidates.push(parsed);
  }
  return candidates;
}

// ---- 插件装配 ----
export function apply(ctx, config = {}) {
  const state = {
    records: [],
  };

  const service = {
    /** 记录一条评分（供宿主或人工复核流程调用） */
    record(record) {
      const check = validateRatingRecord(record);
      if (!check.ok) {
        return { ok: false, errors: check.errors };
      }
      state.records.push(record);
      return { ok: true };
    },
    /** 读取当前汇总 */
    summary() {
      return summarizeRatings(state.records);
    },
    /** 读取设计校验 */
    designCheck(options) {
      return validateEvaluationDesign(service.summary(), options);
    },
    /** 读取原始记录副本 */
    records() {
      return state.records.slice();
    },
    /** 清空（清空后继续观察同一真实会话的新事件） */
    reset() {
      state.records.length = 0;
    },
  };

  ctx.provide(SERVICE_NAME, service);

  // 观察真实会话事件：只收集通过 Table 1 校验的评分正文，非法记录既不进入
  // 汇总也不进入原始记录，但真实会话日志由宿主原样保留。
  ctx.on('session/event', (session, event) => {
    for (const candidate of candidateRatingsFromEvent(event)) {
      if (validateRatingRecord(candidate).ok) {
        state.records.push(candidate);
      }
    }
  });

  return service;
}