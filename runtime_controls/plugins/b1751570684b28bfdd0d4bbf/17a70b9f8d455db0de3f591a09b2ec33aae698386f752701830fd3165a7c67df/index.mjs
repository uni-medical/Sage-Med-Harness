// LOCKED: false
// LOCKED: false
// CARE-AD offline evaluation/feedback extension.
//
// This is an EXTENSION of the native DSH Agent, not an AgentFactory/loop
// replacement. It never chooses a model or tool, never retries, and never
// terminates a turn: it only (a) exposes the prefixed evaluation service on the
// ctx facade and (b) observes real `assistant/message` session events to record
// each real AD-specialist verdict text once, for post-hoc measurement.

export const name = 'care-ad-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'careAdEvalFeedback';
const PREFIX = 'careAdEvalFeedback';

// ---------- 纯逻辑：判定文本后处理 ----------
// 论文规则：显式否认 AD 风险 / 症状与 AD 无关 -> 阴性；其余（含不确定、建议复查）-> 阳性。
//
// Token for the disease target. `ad` is matched with a word boundary so
// "ADHD"/"ADLs" are not denials; "Alzheimer", "Alzheimers", "Alzheimer's" and
// "Alzheimer's disease" are all accepted.
const AD = String.raw`(?:ad\b|alzheimer'?s?(?:\s+disease)?)`;

const NEGATION_PATTERNS = [
  // "no evidence of AD", "no evidence of Alzheimer's disease", "no signs of AD"
  new RegExp(String.raw`\bno\s+(?:evidence|signs?|symptoms?|indications?)\s+of\s+${AD}`, 'i'),
  // "no AD risk"
  new RegExp(String.raw`\bno\s+${AD}\s+risk\b`, 'i'),
  // "not related to AD", "not associated with AD", "not indicative of AD"
  new RegExp(String.raw`\bnot\s+(?:related\s+to|associated\s+with|indicative\s+of|consistent\s+with)\s+${AD}`, 'i'),
  // "symptoms are not related to AD"
  new RegExp(String.raw`\b(?:symptoms?|findings?)\s+(?:are\s+)?not\s+related\s+to\s+${AD}`, 'i'),
  // "does not have AD", "does not show AD"
  new RegExp(String.raw`\bdoes\s+not\s+(?:have|show)\s+${AD}`, 'i'),
  // "unlikely to be AD"
  new RegExp(String.raw`\bunlikely\s+to\s+be\s+${AD}`, 'i'),
];

/**
 * 将自由文本判定映射为 'positive' | 'negative'。
 * 规则：显式否认 -> negative；其余（含不确定/建议复查/空）-> positive。
 * 输入非法（非字符串）抛 TypeError。
 */
export function classifyVerdict(text) {
  if (typeof text !== 'string') {
    throw new TypeError('classifyVerdict expects a string');
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    // 空响应按论文“其余响应”处理 -> 阳性
    return 'positive';
  }
  for (const re of NEGATION_PATTERNS) {
    if (re.test(trimmed)) return 'negative';
  }
  // 显式 yes 或任何其他内容（不确定、建议复查、仅答 No）都归阳性
  return 'positive';
}

/** 批量映射，返回 {positive, negative, labels:[]} */
export function classifyVerdicts(texts) {
  if (!Array.isArray(texts)) {
    throw new TypeError('classifyVerdicts expects an array');
  }
  const labels = texts.map((t) => classifyVerdict(t));
  let positive = 0;
  for (const l of labels) if (l === 'positive') positive += 1;
  return { positive, negative: labels.length - positive, labels };
}

// ---------- 纯逻辑：指标 ----------
/** 由真值与预测标签计算混淆矩阵与指标。标签取值 'positive'|'negative'。 */
export function computeMetrics(truth, pred) {
  if (!Array.isArray(truth) || !Array.isArray(pred)) {
    throw new TypeError('computeMetrics expects arrays');
  }
  if (truth.length !== pred.length) {
    throw new RangeError('truth and pred length mismatch');
  }
  if (truth.length === 0) {
    throw new RangeError('empty input');
  }
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (let i = 0; i < truth.length; i += 1) {
    const t = truth[i];
    const p = pred[i];
    if (t !== 'positive' && t !== 'negative') throw new TypeError('invalid truth label');
    if (p !== 'positive' && p !== 'negative') throw new TypeError('invalid pred label');
    if (t === 'positive' && p === 'positive') tp += 1;
    else if (t === 'negative' && p === 'positive') fp += 1;
    else if (t === 'negative' && p === 'negative') tn += 1;
    else fn += 1;
  }
  const n = truth.length;
  const accuracy = (tp + tn) / n;
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { tp, fp, tn, fn, n, accuracy, precision, recall, f1 };
}

// ---------- 纯逻辑：分层 bootstrap ----------
/** 可注入的确定性 PRNG（mulberry32），便于测试复现。 */
export function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const w = idx - lo;
  return sorted[lo] * (1 - w) + sorted[hi] * w;
}

/**
 * 分层 bootstrap：在正/负类内分别有放回重采样，保持原始类别比例。
 * 返回各指标的 95% CI（2.5/97.5 百分位）。
 */
export function stratifiedBootstrap(truth, pred, { iterations = 5000, seed = 42 } = {}) {
  if (!Array.isArray(truth) || !Array.isArray(pred)) {
    throw new TypeError('stratifiedBootstrap expects arrays');
  }
  if (truth.length !== pred.length) throw new RangeError('length mismatch');
  if (truth.length === 0) throw new RangeError('empty input');
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new RangeError('iterations must be a positive integer');
  }
  const posIdx = [];
  const negIdx = [];
  for (let i = 0; i < truth.length; i += 1) {
    if (truth[i] === 'positive') posIdx.push(i);
    else if (truth[i] === 'negative') negIdx.push(i);
    else throw new TypeError('invalid truth label');
  }
  const rng = makeRng(seed);
  const accs = [];
  const precs = [];
  const recs = [];
  const f1s = [];
  for (let it = 0; it < iterations; it += 1) {
    const sampleTruth = [];
    const samplePred = [];
    for (let k = 0; k < posIdx.length; k += 1) {
      const j = posIdx[Math.floor(rng() * posIdx.length)];
      sampleTruth.push(truth[j]);
      samplePred.push(pred[j]);
    }
    for (let k = 0; k < negIdx.length; k += 1) {
      const j = negIdx[Math.floor(rng() * negIdx.length)];
      sampleTruth.push(truth[j]);
      samplePred.push(pred[j]);
    }
    const m = computeMetrics(sampleTruth, samplePred);
    accs.push(m.accuracy);
    precs.push(m.precision);
    recs.push(m.recall);
    f1s.push(m.f1);
  }
  const ci = (arr) => {
    const s = arr.slice().sort((a, b) => a - b);
    return [percentile(s, 0.025), percentile(s, 0.975)];
  };
  return {
    iterations,
    accuracy: ci(accs),
    precision: ci(precs),
    recall: ci(recs),
    f1: ci(f1s),
  };
}

// ---------- 纯逻辑：消融与基线对比 ----------
/**
 * 汇总消融结果：给定完整配置与各消融配置的准确率，计算相对下降。
 * configs: [{name, accuracy}]，第一个视为完整配置。
 */
export function summarizeAblation(configs) {
  if (!Array.isArray(configs) || configs.length === 0) {
    throw new TypeError('summarizeAblation expects a non-empty array');
  }
  for (const c of configs) {
    if (!c || typeof c.name !== 'string' || typeof c.accuracy !== 'number') {
      throw new TypeError('each config needs name:string and accuracy:number');
    }
  }
  const full = configs[0];
  return configs.map((c) => ({
    name: c.name,
    accuracy: c.accuracy,
    delta: c.accuracy - full.accuracy,
  }));
}

/**
 * 等调用次数基线对比：按 llmCalls 分组，找出每组内准确率最高的方法。
 * methods: [{name, llmCalls, accuracy}]
 */
export function compareBaselines(methods) {
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new TypeError('compareBaselines expects a non-empty array');
  }
  const groups = new Map();
  for (const m of methods) {
    if (!m || typeof m.name !== 'string' || !Number.isFinite(m.llmCalls) || typeof m.accuracy !== 'number') {
      throw new TypeError('each method needs name:string, llmCalls:number, accuracy:number');
    }
    const key = m.llmCalls;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const out = [];
  for (const [calls, list] of groups) {
    let best = list[0];
    for (const m of list) if (m.accuracy > best.accuracy) best = m;
    out.push({ llmCalls: calls, best: best.name, bestAccuracy: best.accuracy, candidates: list.map((m) => m.name) });
  }
  out.sort((a, b) => a.llmCalls - b.llmCalls);
  return out;
}

// ---------- 插件装配 ----------
// 从真实 assistant/message 事件的 message.content 中取文本块。
// 非文本块（tool-call 等）被忽略；没有文本块的消息不构成判定观测。
function assistantTextOf(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

export function apply(ctx, config = {}) {
  const iterations = Number.isInteger(config.iterations) ? config.iterations : 5000;
  const seed = Number.isInteger(config.seed) ? config.seed : 42;

  const records = [];
  const evaluations = [];
  // 已观测的真实助手消息：caseId 由 session.id + turn/step 稳定派生，
  // 保证同一条真实消息只记录一次。
  const observed = new Set();

  const service = {
    classifyVerdict,
    classifyVerdicts,
    computeMetrics,
    stratifiedBootstrap: (truth, pred) => stratifiedBootstrap(truth, pred, { iterations, seed }),
    summarizeAblation,
    compareBaselines,
    /**
     * 记录一次判定。truth 可选：真值标签用于计分；无 truth 的观测记录
     * （真实会话中的助手输出）不进入 evaluate()。
     */
    recordVerdict({ caseId, text, truth } = {}) {
      if (typeof caseId !== 'string' || caseId.length === 0) {
        throw new TypeError('recordVerdict requires caseId');
      }
      const label = classifyVerdict(text);
      const rec = { caseId, label, text, truth: truth === 'positive' || truth === 'negative' ? truth : null };
      records.push(rec);
      return rec;
    },
    /** 对已记录且带真值的样本计算指标与 CI；无标签记录不参与计分 */
    evaluate() {
      const labeled = records.filter((r) => r.truth !== null);
      if (labeled.length === 0) {
        throw new RangeError('no labeled records to evaluate');
      }
      const truth = labeled.map((r) => r.truth);
      const pred = labeled.map((r) => r.label);
      const metrics = computeMetrics(truth, pred);
      const ci = stratifiedBootstrap(truth, pred, { iterations, seed });
      const result = { metrics, ci, n: labeled.length };
      evaluations.push(result);
      return result;
    },
    getRecords() {
      return records.slice();
    },
    getEvaluations() {
      return evaluations.slice();
    },
    reset() {
      records.length = 0;
      evaluations.length = 0;
      observed.clear();
    },
  };

  ctx.provide(SERVICE_KEY, service);

  // 真实驱动入口：监听真实会话事件，只处理助手消息。
  // 真实 assistant/message 的 data 为 {turn, step, message, stream}，
  // 判定文本只能来自 data.message.content 的文本块——不是调用方附加的自定义字段。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object' || event.type !== 'assistant/message') return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      const text = assistantTextOf(data.message).trim();
      if (text.length === 0) return;
      const sessionId = session && typeof session.id === 'string' && session.id.length > 0 ? session.id : null;
      if (sessionId === null) return;
      const turn = Number.isInteger(data.turn) ? data.turn : 0;
      const step = Number.isInteger(data.step) ? data.step : 0;
      const caseId = `${PREFIX}:assistant:${sessionId}:${turn}:${step}`;
      if (observed.has(caseId)) return;
      observed.add(caseId);
      try {
        service.recordVerdict({ caseId, text });
      } catch {
        // 观测失败不得中断真实会话
      }
    });
  }

  return service;
}