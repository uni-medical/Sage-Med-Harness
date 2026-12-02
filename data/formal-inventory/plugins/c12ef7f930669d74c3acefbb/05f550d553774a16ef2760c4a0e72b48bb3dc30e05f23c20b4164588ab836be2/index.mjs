// LOCKED: false
// LOCKED: false
/**
 * PlanningCopilot evaluationFeedback 机制扩展。
 *
 * 论文依据：PlanAct 把 TPS 产生的 DVH 指标转成结构化输入，Evaluator 逐项对照机构
 * 约束给出 pass/fail 与改进建议，Supervisor 独立复核数值解释与判定逻辑后才把报告
 * 交给 Planner；只有全部约束满足才停止迭代。
 *
 * 本插件只实现评价反馈组件（extension）：
 * - ctx.on('session/event') 从真实会话事件正文（user/message 的 data.content、
 *   assistant/message 的 data.message.content）解析 {"metrics":[...]} JSON；
 * - 按非空默认约束表（论文 Table 1 的 PTV/OAR DVH 目标）逐项判定，可被配置覆盖；
 * - 独立复核入口比较候选报告携带的 value/status 与原始记录，不一致时 disputed 并降级；
 * - 只有全部满足且复核一致才给出 terminate 建议；统计迭代/事件/失败数。
 * 不声明替换 ReAct 或 AgentFactory，也不自行终止 DSH 循环。
 */
import { randomUUID } from 'node:crypto';

export const name = 'planningcopilot-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'planningcopilotEvalFeedback';
const PREFIX = 'planningcopilotEvalFeedback';

const OPERATORS = new Set(['<=', '>=', '<', '>', '==']);

const USER_EVENT = 'user/message';
const ASSISTANT_EVENT = 'assistant/message';

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeOperator(op) {
  if (typeof op !== 'string') return null;
  const t = op.trim();
  return OPERATORS.has(t) ? t : null;
}

/**
 * 论文 Table 1 的机构剂量约束（Rx: 处方剂量）。默认表非空，可由 config.constraints 覆盖。
 * 每项的 suggestion 用于未满足时的改进建议。
 */
export const DEFAULT_CONSTRAINTS = [
  {
    id: 'ptv-d95',
    metric: 'D95%',
    structure: 'PTV',
    operator: '>=',
    threshold: 100,
    unit: '%Rx',
    suggestion: '提高 PTV 覆盖率：D95% 需达到 100% 处方剂量，可增加靶区权重或补量优化。',
  },
  {
    id: 'ptv-dmax',
    metric: 'D0.03cc',
    structure: 'PTV',
    operator: '<=',
    threshold: 110,
    unit: '%Rx',
    suggestion: '降低 PTV 热点：D0.03cc 需不超过 110% 处方剂量，可增加热点控制结构或调整归一化。',
  },
  {
    id: 'plan-dmax',
    metric: 'D0.03cc',
    structure: 'Plan (global)',
    operator: '<=',
    threshold: 110,
    unit: '%Rx',
    suggestion: '降低全局最大剂量：Plan D0.03cc 需不超过 110% 处方剂量，可添加剂量环或热点控制结构。',
  },
  {
    id: 'lungs-v20',
    metric: 'V20Gy',
    structure: 'Lungs',
    operator: '<=',
    threshold: 37,
    unit: '%',
    suggestion: '降低双肺 V20Gy：减少 20 Gy 以上受照体积，优先降低低剂量区外溢与入射角度。',
  },
  {
    id: 'lungs-dmean',
    metric: 'Dmean',
    structure: 'Lungs',
    operator: '<=',
    threshold: 2000,
    unit: 'cGy',
    suggestion: '降低双肺平均剂量：检查射束角度与低剂量区，减少肺组织受照。',
  },
  {
    id: 'heart-d50',
    metric: 'D50%',
    structure: 'Heart',
    operator: '<=',
    threshold: 3000,
    unit: 'cGy',
    suggestion: '降低心脏 D50%：增加心脏回避角度或收紧心脏剂量目标。',
  },
  {
    id: 'cord-dmax',
    metric: 'D0.03cc',
    structure: 'Spinal Cord',
    operator: '<=',
    threshold: 4500,
    unit: 'cGy',
    suggestion: '降低脊髓最大剂量：添加脊髓 PRV 或调整射束角度避免直穿。',
  },
  {
    id: 'esophagus-dmean',
    metric: 'Dmean',
    structure: 'Esophagus',
    operator: '<=',
    threshold: 3400,
    unit: 'cGy',
    suggestion: '降低食管平均剂量：优化射束角度或增加食管剂量目标权重。',
  },
  {
    id: 'esophagus-dmax',
    metric: 'D0.03cc',
    structure: 'Esophagus',
    operator: '<=',
    threshold: 6600,
    unit: 'cGy',
    suggestion: '降低食管最大剂量：检查热点位置并添加局部回避结构。',
  },
  {
    id: 'larynx-d3cc',
    metric: 'D3cc',
    structure: 'Larynx',
    operator: '<=',
    threshold: 4000,
    unit: 'cGy',
    suggestion: '降低喉 D3cc：调整射束角度或增加喉部剂量约束。',
  },
  {
    id: 'larynx-dmax',
    metric: 'D0.03cc',
    structure: 'Larynx',
    operator: '<=',
    threshold: 4600,
    unit: 'cGy',
    suggestion: '降低喉最大剂量：检查热点并添加局部回避结构。',
  },
];

/**
 * 校验并规范化约束表。非法输入抛错。
 * 约束项: { id, metric, operator, threshold, unit?, structure?, suggestion? }
 */
export function normalizeConstraints(rawConstraints) {
  if (!Array.isArray(rawConstraints)) {
    throw new TypeError('constraints must be an array');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawConstraints.length; i += 1) {
    const c = rawConstraints[i];
    if (c === null || typeof c !== 'object') {
      throw new TypeError(`constraint[${i}] must be an object`);
    }
    const id = typeof c.id === 'string' && c.id.trim() !== '' ? c.id.trim() : null;
    if (id === null) throw new TypeError(`constraint[${i}].id must be a non-empty string`);
    if (seen.has(id)) throw new TypeError(`duplicate constraint id: ${id}`);
    seen.add(id);
    const metric = typeof c.metric === 'string' && c.metric.trim() !== '' ? c.metric.trim() : null;
    if (metric === null) throw new TypeError(`constraint[${i}].metric must be a non-empty string`);
    const operator = normalizeOperator(c.operator);
    if (operator === null) throw new TypeError(`constraint[${i}].operator must be one of ${[...OPERATORS].join(',')}`);
    if (!isFiniteNumber(c.threshold)) throw new TypeError(`constraint[${i}].threshold must be a finite number`);
    const unit = c.unit === undefined ? null : c.unit;
    if (unit !== null && typeof unit !== 'string') throw new TypeError(`constraint[${i}].unit must be a string when provided`);
    const structure = c.structure === undefined ? null : c.structure;
    if (structure !== null && typeof structure !== 'string') throw new TypeError(`constraint[${i}].structure must be a string when provided`);
    const suggestion = c.suggestion === undefined ? null : c.suggestion;
    if (suggestion !== null && typeof suggestion !== 'string') throw new TypeError(`constraint[${i}].suggestion must be a string when provided`);
    out.push({ id, metric, operator, threshold: c.threshold, unit, structure, suggestion });
  }
  return out;
}

/**
 * 规范化指标记录。接受 { metric, value, structure? } 或 { metric, value, unit? }。
 * 非法记录抛错。
 */
export function normalizeMetricRecord(raw) {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('metric record must be an object');
  }
  const metric = typeof raw.metric === 'string' && raw.metric.trim() !== '' ? raw.metric.trim() : null;
  if (metric === null) throw new TypeError('metric record.metric must be a non-empty string');
  if (!isFiniteNumber(raw.value)) throw new TypeError(`metric record.value for ${metric} must be a finite number`);
  const structure = raw.structure === undefined || raw.structure === null ? null : raw.structure;
  if (structure !== null && typeof structure !== 'string') throw new TypeError('metric record.structure must be a string when provided');
  const unit = raw.unit === undefined || raw.unit === null ? null : raw.unit;
  if (unit !== null && typeof unit !== 'string') throw new TypeError('metric record.unit must be a string when provided');
  return { metric, value: raw.value, structure, unit };
}

/**
 * 从旧式结构化负载中提取指标记录数组（payload.metrics 或 payload.metric/value）。
 * 仅作为纯函数保留；真实会话事件走 extractMetricsFromText / ingestSessionEvent。
 */
export function extractMetrics(payload) {
  if (payload === null || typeof payload !== 'object') return [];
  const collected = [];
  if (Array.isArray(payload.metrics)) {
    for (const m of payload.metrics) {
      try {
        collected.push(normalizeMetricRecord(m));
      } catch {
        // 非法记录跳过，由调用方通过 rejected 计数感知
        collected.push(null);
      }
    }
  }
  if (typeof payload.metric === 'string' && payload.value !== undefined) {
    try {
      collected.push(normalizeMetricRecord({ metric: payload.metric, value: payload.value, structure: payload.structure, unit: payload.unit }));
    } catch {
      collected.push(null);
    }
  }
  return collected;
}

/** 从消息 content（字符串或文本块数组）读取模型可见文本。 */
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

/** 找到与 start 处 '{' 配对的 '}'，尊重 JSON 字符串转义。 */
function findMatchingBrace(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 从模型可见文本中解析 {"metrics":[{metric,structure,value,unit}]} 形式的 JSON。
 * 返回 { metrics, rejected }，非法条目计入 rejected。
 */
export function extractMetricsFromText(text) {
  const metrics = [];
  let rejected = 0;
  if (typeof text !== 'string' || text === '') return { metrics, rejected };
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor);
    if (start === -1) break;
    const end = findMatchingBrace(text, start);
    if (end === -1) {
      cursor = start + 1;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      cursor = start + 1;
      continue;
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.metrics)) {
      for (const item of parsed.metrics) {
        try {
          metrics.push(normalizeMetricRecord(item));
        } catch {
          rejected += 1;
        }
      }
      cursor = end + 1;
      continue;
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.metric === 'string' && parsed.value !== undefined) {
      try {
        metrics.push(normalizeMetricRecord(parsed));
      } catch {
        rejected += 1;
      }
      cursor = end + 1;
      continue;
    }
    cursor = start + 1;
  }
  return { metrics, rejected };
}

/**
 * 真实 SessionEvent 的正文提取：
 * - user/message: event.data 本身是 UserMessage，正文在 data.content；
 * - assistant/message: 正文在 data.message.content。
 * 宿主注入的 runtime-context 用户消息不计入真实用户输入。
 */
export function eventTexts(event) {
  if (!event || typeof event !== 'object') return [];
  const data = event.data;
  if (!data || typeof data !== 'object') return [];
  if (event.type === USER_EVENT) {
    const kind = data.source && typeof data.source === 'object' ? data.source.kind : undefined;
    if (kind !== undefined && kind !== 'user') return [];
    const text = textOfContent(data.content);
    return text === '' ? [] : [text];
  }
  if (event.type === ASSISTANT_EVENT) {
    if (!data.message || typeof data.message !== 'object') return [];
    const text = textOfContent(data.message.content);
    return text === '' ? [] : [text];
  }
  return [];
}

/** 从真实会话事件中提取指标；返回 { metrics, rejected }。 */
export function extractEventMetrics(event) {
  const metrics = [];
  let rejected = 0;
  for (const text of eventTexts(event)) {
    const extracted = extractMetricsFromText(text);
    metrics.push(...extracted.metrics);
    rejected += extracted.rejected;
  }
  return { metrics, rejected };
}

function compare(value, operator, threshold) {
  switch (operator) {
    case '<=': return value <= threshold;
    case '>=': return value >= threshold;
    case '<': return value < threshold;
    case '>': return value > threshold;
    case '==': return value === threshold;
    default: throw new TypeError(`unsupported operator: ${operator}`);
  }
}

function keyOf(structure, metric) {
  return `${structure === null || structure === undefined ? '' : structure}::${metric}`;
}

/**
 * 纯逻辑：按约束表判定指标记录。
 * 返回 { items, passed, failed, missing, allSatisfied }
 * items: [{ constraintId, metric, structure, value, operator, threshold, status, suggestion }]
 */
export function evaluateMetrics(constraints, records) {
  const cs = normalizeConstraints(constraints);
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const normalized = records.map((r) => normalizeMetricRecord(r));
  const byKey = new Map();
  for (const r of normalized) {
    const key = keyOf(r.structure, r.metric);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(r);
  }
  const items = [];
  let passed = 0;
  let failed = 0;
  let missing = 0;
  for (const c of cs) {
    const candidates = byKey.get(keyOf(c.structure, c.metric));
    if (!candidates || candidates.length === 0) {
      missing += 1;
      items.push({
        constraintId: c.id,
        metric: c.metric,
        structure: c.structure,
        value: null,
        operator: c.operator,
        threshold: c.threshold,
        status: 'missing',
        suggestion: c.suggestion,
      });
      continue;
    }
    // 同一约束对应多条记录时，全部满足才算通过（保守判定）
    let allOk = true;
    let lastValue = null;
    for (const rec of candidates) {
      lastValue = rec.value;
      if (!compare(rec.value, c.operator, c.threshold)) allOk = false;
    }
    if (allOk) {
      passed += 1;
      items.push({
        constraintId: c.id,
        metric: c.metric,
        structure: c.structure,
        value: lastValue,
        operator: c.operator,
        threshold: c.threshold,
        status: 'pass',
        suggestion: null,
      });
    } else {
      failed += 1;
      items.push({
        constraintId: c.id,
        metric: c.metric,
        structure: c.structure,
        value: lastValue,
        operator: c.operator,
        threshold: c.threshold,
        status: 'fail',
        suggestion: c.suggestion,
      });
    }
  }
  const effectiveFailed = failed + missing;
  return {
    items,
    passed,
    failed,
    missing,
    effectiveFailed,
    allSatisfied: failed === 0 && missing === 0 && items.length > 0,
  };
}

function sameValue(a, b) {
  if (a === null && b === null) return true;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return a === b;
}

/**
 * 独立复核：按原始记录重算并逐项比较候选报告的 status 与 value，
 * 不复用生成报告时的结论。返回 { consistent, mismatches, disputed, terminate, decision }。
 * 任一不一致时 disputed 包含对应 constraintId，并降级为 continue / terminate=false。
 */
export function reviewReport(constraints, records, report) {
  const candidate = report && Array.isArray(report.items) ? report : report && report.evaluation;
  if (!candidate || typeof candidate !== 'object' || !Array.isArray(candidate.items)) {
    throw new TypeError('report must be an object with items array');
  }
  const cs = normalizeConstraints(constraints);
  const recomputed = evaluateMetrics(cs, records);
  const recomputedById = new Map(recomputed.items.map((it) => [it.constraintId, it]));
  const reportedById = new Map();
  for (const it of candidate.items) {
    if (it && typeof it === 'object' && typeof it.constraintId === 'string') reportedById.set(it.constraintId, it);
  }
  const mismatches = [];
  for (const [constraintId, it] of reportedById.entries()) {
    const re = recomputedById.get(constraintId);
    if (!re) {
      mismatches.push({ constraintId, kind: 'unknown-constraint', reported: it.status, recomputed: 'absent' });
      continue;
    }
    if (re.status !== it.status) {
      mismatches.push({ constraintId, kind: 'status', reported: it.status, recomputed: re.status });
    }
    if (!sameValue(it.value, re.value)) {
      mismatches.push({
        constraintId,
        kind: 'value',
        reportedValue: it.value === undefined ? null : it.value,
        recomputedValue: re.value,
      });
    }
  }
  for (const re of recomputed.items) {
    if (!reportedById.has(re.constraintId)) {
      mismatches.push({ constraintId: re.constraintId, kind: 'absent', reported: 'absent', recomputed: re.status });
    }
  }
  const disputed = [...new Set(mismatches.map((m) => m.constraintId))];
  const consistent = mismatches.length === 0;
  const terminate = consistent && recomputed.allSatisfied;
  return {
    consistent,
    mismatches,
    disputed,
    terminate,
    decision: terminate ? 'terminate' : 'continue',
    recomputed,
  };
}

/**
 * 生成反馈报告：合并初次判定与复核结果，给出 terminate/continue 建议。
 */
export function buildFeedbackReport(constraints, records, options = {}) {
  const cs = normalizeConstraints(constraints);
  const evaluation = evaluateMetrics(cs, records);
  const review = reviewReport(cs, records, evaluation);
  const disputed = review.disputed.slice();
  const effectiveFailed = evaluation.failed + evaluation.missing + disputed.length;
  evaluation.effectiveFailed = effectiveFailed;
  const terminate = review.consistent && evaluation.allSatisfied;
  const suggestions = evaluation.items
    .filter((it) => it.status !== 'pass' && typeof it.suggestion === 'string' && it.suggestion.trim() !== '')
    .map((it) => ({ constraintId: it.constraintId, suggestion: it.suggestion }));
  return {
    iteration: isFiniteNumber(options.iteration) ? options.iteration : null,
    evaluation,
    review,
    disputed,
    effectiveFailed,
    terminate,
    decision: terminate ? 'terminate' : 'continue',
    suggestions,
  };
}

/**
 * 迭代统计器：记录每轮报告，统计迭代次数与失败判定数。
 */
export function createIterationTracker() {
  const rounds = [];
  return {
    record(report) {
      if (report === null || typeof report !== 'object') throw new TypeError('report must be an object');
      rounds.push({
        iteration: rounds.length,
        decision: report.decision,
        effectiveFailed: report.effectiveFailed,
        passed: report.evaluation ? report.evaluation.passed : 0,
        failed: report.evaluation ? report.evaluation.failed : 0,
        missing: report.evaluation ? report.evaluation.missing : 0,
      });
      return rounds.length;
    },
    summary() {
      const totalIterations = rounds.length;
      const failedRounds = rounds.filter((r) => r.decision !== 'terminate').length;
      const totalFailedConstraints = rounds.reduce((acc, r) => acc + r.effectiveFailed, 0);
      return { totalIterations, failedRounds, totalFailedConstraints, rounds: rounds.slice() };
    },
  };
}

function resolveConstraints(config) {
  if (config.constraints === undefined) {
    return normalizeConstraints(DEFAULT_CONSTRAINTS);
  }
  const constraints = normalizeConstraints(config.constraints);
  if (constraints.length === 0) {
    throw new TypeError(
      'constraints must not be empty: an empty table cannot produce pass/fail decisions or terminate',
    );
  }
  return constraints;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx.on is required');
  }
  const constraints = resolveConstraints(config);
  const state = {
    constraints,
    tracker: createIterationTracker(),
    lastReport: null,
    eventCount: 0,
    rejectedRecords: 0,
    reports: [],
  };

  function ingest(records) {
    const report = buildFeedbackReport(state.constraints, records, { iteration: state.reports.length });
    state.lastReport = report;
    state.reports.push(report);
    state.tracker.record(report);
    return report;
  }

  const service = {
    getConstraints() {
      return state.constraints.map((c) => ({ ...c }));
    },
    evaluate(records) {
      return ingest(records);
    },
    lastReport() {
      return state.lastReport;
    },
    summary() {
      return {
        ...state.tracker.summary(),
        eventCount: state.eventCount,
        rejectedRecords: state.rejectedRecords,
        reportCount: state.reports.length,
        constraintCount: state.constraints.length,
      };
    },
    reset() {
      state.lastReport = null;
      state.reports = [];
      state.eventCount = 0;
      state.rejectedRecords = 0;
      state.tracker = createIterationTracker();
    },
    /** 独立复核入口：接受候选报告（或 report.evaluation）与原始记录。 */
    review(candidateReport, records) {
      return reviewReport(state.constraints, records, candidateReport);
    },
  };
  // 同一复核入口的兼容别名，便于上层 Supervisor 消费。
  service.reviewReport = service.review;
  service.validateReport = service.review;

  ctx.provide(SERVICE_KEY, service);

  const off = ctx.on('session/event', (session, event) => {
    state.eventCount += 1;
    const extracted = extractEventMetrics(event);
    state.rejectedRecords += extracted.rejected;
    if (extracted.metrics.length === 0) return;
    ingest(extracted.metrics);
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof off === 'function') off();
    });
  }

  return service;
}

/** 构造 user/message 事件负载（真实 UserMessage 形状），供测试与检查使用。 */
export function createUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

export const __internal = {
  SERVICE_KEY,
  PREFIX,
  OPERATORS,
  USER_EVENT,
  ASSISTANT_EVENT,
  compare,
  keyOf,
};