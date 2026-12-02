// LOCKED: false
// LOCKED: false
export const name = 'medkgent-eval-feedback';
export const inject = [];

const PREFIX = 'medkgentEval';
const SERVICE_NAME = PREFIX;
const VALID_THRESHOLD = 2.0;
const SCORE_LEVELS = Object.freeze([3.0, 2.0, 1.0, 0.0]);
const LEVEL_LABELS = Object.freeze({
  3: 'Correct',
  2: 'Likely Correct',
  1: 'Likely Incorrect',
  0: 'Incorrect',
});

/** 评估信封可携带的数组字段（与 buildEvaluationReport 的输入一致）。 */
const ENVELOPE_ARRAY_KEYS = Object.freeze([
  'ratings',
  'pairs',
  'raterA',
  'raterB',
  'qaOutcomes',
]);

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertScore(score, label) {
  if (!isFiniteNumber(score)) {
    throw new TypeError(`${label}: score must be a finite number, got ${String(score)}`);
  }
  if (!SCORE_LEVELS.includes(score)) {
    throw new RangeError(`${label}: score must be one of ${SCORE_LEVELS.join(', ')}, got ${score}`);
  }
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label}: expected non-empty string`);
  }
}

/** 四档量表：分数 -> 等级标签。 */
export function scoreToLabel(score) {
  assertScore(score, 'scoreToLabel');
  return LEVEL_LABELS[String(score)];
}

/** 单条评分是否有效（>= 2.0）。 */
export function isValidScore(score) {
  assertScore(score, 'isValidScore');
  return score >= VALID_THRESHOLD;
}

/**
 * 有效率：valid / total。
 * ratings: [{id, score}] 或 [score]。
 */
export function validityRate(ratings) {
  if (!Array.isArray(ratings)) {
    throw new TypeError('validityRate: ratings must be an array');
  }
  if (ratings.length === 0) {
    return { total: 0, valid: 0, rate: null };
  }
  let valid = 0;
  for (let i = 0; i < ratings.length; i += 1) {
    const r = ratings[i];
    const score = isFiniteNumber(r) ? r : r && r.score;
    assertScore(score, `validityRate[${i}]`);
    if (score >= VALID_THRESHOLD) valid += 1;
  }
  return { total: ratings.length, valid, rate: valid / ratings.length };
}

/**
 * 以参考（金标准）为准计算 precision/recall/F1。
 * pairs: [{id, predicted: score, reference: score}]，同一 id 一一对应。
 * 判定：predicted>=2.0 视为预测为 valid；reference>=2.0 视为金标准 valid。
 */
export function precisionRecallF1(pairs) {
  if (!Array.isArray(pairs)) {
    throw new TypeError('precisionRecallF1: pairs must be an array');
  }
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  const seen = new Set();
  for (let i = 0; i < pairs.length; i += 1) {
    const p = pairs[i];
    if (!p || typeof p !== 'object') {
      throw new TypeError(`precisionRecallF1[${i}]: expected object`);
    }
    assertNonEmptyString(p.id, `precisionRecallF1[${i}].id`);
    if (seen.has(p.id)) {
      throw new Error(`precisionRecallF1: duplicate id ${p.id}`);
    }
    seen.add(p.id);
    assertScore(p.predicted, `precisionRecallF1[${i}].predicted`);
    assertScore(p.reference, `precisionRecallF1[${i}].reference`);
    const pred = p.predicted >= VALID_THRESHOLD;
    const ref = p.reference >= VALID_THRESHOLD;
    if (pred && ref) tp += 1;
    else if (pred && !ref) fp += 1;
    else if (!pred && ref) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  let f1 = null;
  if (precision !== null && recall !== null && precision + recall > 0) {
    f1 = (2 * precision * recall) / (precision + recall);
  } else if (precision !== null && recall !== null) {
    f1 = 0;
  }
  return { tp, fp, fn, tn, precision, recall, f1, n: pairs.length };
}

/**
 * Cohen's kappa：两个评估者对同一批条目的等级评分。
 * a, b: 等长数组，元素为四档分数。
 */
export function cohensKappa(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cohensKappa: both raters must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError(`cohensKappa: length mismatch ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) {
    return { kappa: null, p0: null, pe: null, n: 0 };
  }
  const n = a.length;
  const countA = new Map();
  const countB = new Map();
  let agree = 0;
  for (let i = 0; i < n; i += 1) {
    assertScore(a[i], `cohensKappa.a[${i}]`);
    assertScore(b[i], `cohensKappa.b[${i}]`);
    if (a[i] === b[i]) agree += 1;
    countA.set(a[i], (countA.get(a[i]) || 0) + 1);
    countB.set(b[i], (countB.get(b[i]) || 0) + 1);
  }
  const p0 = agree / n;
  let pe = 0;
  for (const [score, ca] of countA) {
    const cb = countB.get(score) || 0;
    pe += (ca / n) * (cb / n);
  }
  if (pe === 1) {
    return { kappa: p0 === 1 ? 1 : null, p0, pe, n };
  }
  return { kappa: (p0 - pe) / (1 - pe), p0, pe, n };
}

/**
 * 下游 QA 准确率：correct / total。
 * outcomes: [boolean] 或 [{id, correct}]。
 */
export function qaAccuracy(outcomes) {
  if (!Array.isArray(outcomes)) {
    throw new TypeError('qaAccuracy: outcomes must be an array');
  }
  if (outcomes.length === 0) {
    return { total: 0, correct: 0, accuracy: null };
  }
  let correct = 0;
  for (let i = 0; i < outcomes.length; i += 1) {
    const o = outcomes[i];
    const c = typeof o === 'boolean' ? o : o && o.correct;
    if (typeof c !== 'boolean') {
      throw new TypeError(`qaAccuracy[${i}]: expected boolean correct flag`);
    }
    if (c) correct += 1;
  }
  return { total: outcomes.length, correct, accuracy: correct / outcomes.length };
}

/**
 * 配对 bootstrap：对同一批 QA 条目上两个系统的逐条正确性做配对重采样，
 * 估计准确率差的置信区间与双侧 p 值（H0: 差值=0）。
 * a, b: 等长布尔数组（系统 A / 系统 B 在相同条目上的正确性）。
 * 使用确定性 PRNG（seed），不依赖外部随机源。
 *
 * p 值以观测量为中心做 bootstrap 假设检验（H0 平移）：统计
 * |bootDiff - observedDiff| >= |observedDiff| 的重采样比例，并加一校正，
 * 这样 p 值与置信区间一致——全部条目都更优时 CI 不含 0，p 远小于 alpha。
 */
export function pairedBootstrap(a, b, options = {}) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('pairedBootstrap: a and b must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError(`pairedBootstrap: length mismatch ${a.length} vs ${b.length}`);
  }
  if (a.length === 0) {
    throw new RangeError('pairedBootstrap: empty sample');
  }
  for (let i = 0; i < a.length; i += 1) {
    if (typeof a[i] !== 'boolean' || typeof b[i] !== 'boolean') {
      throw new TypeError(`pairedBootstrap[${i}]: expected booleans`);
    }
  }
  const iterations = options.iterations === undefined ? 5000 : options.iterations;
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new RangeError('pairedBootstrap: iterations must be a positive integer');
  }
  const seed = options.seed === undefined ? 20260101 : options.seed;
  if (!Number.isInteger(seed)) {
    throw new RangeError('pairedBootstrap: seed must be an integer');
  }
  const alpha = options.alpha === undefined ? 0.05 : options.alpha;
  if (!isFiniteNumber(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError('pairedBootstrap: alpha must be in (0,1)');
  }

  const n = a.length;
  const diffs = new Array(n);
  let observedSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = (a[i] ? 1 : 0) - (b[i] ? 1 : 0);
    diffs[i] = d;
    observedSum += d;
  }
  const observedDiff = observedSum / n;

  // 确定性 PRNG：xorshift32，种子非零化。
  let state = (seed >>> 0) || 0x9e3779b9;
  const nextUint = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };

  const bootDiffs = new Array(iterations);
  for (let it = 0; it < iterations; it += 1) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) {
      const idx = nextUint() % n;
      sum += diffs[idx];
    }
    bootDiffs[it] = sum / n;
  }
  const sorted = bootDiffs.slice().sort((x, y) => x - y);
  const lowerIdx = Math.floor((alpha / 2) * iterations);
  const upperIdx = Math.min(iterations - 1, Math.ceil((1 - alpha / 2) * iterations) - 1);
  const ciLow = sorted[Math.max(0, lowerIdx)];
  const ciHigh = sorted[upperIdx];

  // 双侧 p 值：以观测量为中心平移 H0，统计与观测偏离至少同样极端的重采样比例。
  // 加一校正避免 p=0，同时保持"无差异 -> p=1"。
  const absObs = Math.abs(observedDiff);
  let extreme = 0;
  for (let it = 0; it < iterations; it += 1) {
    if (Math.abs(bootDiffs[it] - observedDiff) >= absObs) extreme += 1;
  }
  const pValue = (extreme + 1) / (iterations + 1);

  return {
    n,
    iterations,
    seed,
    alpha,
    observedDiff,
    ciLow,
    ciHigh,
    pValue,
    significant: pValue < alpha,
  };
}

/**
 * 自确认风险检查：评估器与构建器为同一模型时标记风险。
 */
export function selfConfirmationRisk(builderModel, evaluatorModels) {
  assertNonEmptyString(builderModel, 'selfConfirmationRisk.builderModel');
  if (!Array.isArray(evaluatorModels) || evaluatorModels.length === 0) {
    throw new TypeError('selfConfirmationRisk.evaluatorModels must be a non-empty array');
  }
  const normalizedBuilder = builderModel.trim().toLowerCase();
  const shared = [];
  for (let i = 0; i < evaluatorModels.length; i += 1) {
    assertNonEmptyString(evaluatorModels[i], `selfConfirmationRisk.evaluatorModels[${i}]`);
    if (evaluatorModels[i].trim().toLowerCase() === normalizedBuilder) {
      shared.push(evaluatorModels[i]);
    }
  }
  return {
    builderModel,
    evaluatorModels: evaluatorModels.slice(),
    sharedEvaluators: shared,
    atRisk: shared.length > 0,
  };
}

/**
 * 汇总一次评估：把评分、金标准对比、一致性、下游 QA 组合成报告。
 */
export function buildEvaluationReport(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('buildEvaluationReport: input must be an object');
  }
  const report = { generatedAt: null };
  if (input.ratings !== undefined) {
    report.validity = validityRate(input.ratings);
  }
  if (input.pairs !== undefined) {
    report.agreementWithReference = precisionRecallF1(input.pairs);
  }
  if (input.raterA !== undefined || input.raterB !== undefined) {
    if (!Array.isArray(input.raterA) || !Array.isArray(input.raterB)) {
      throw new TypeError('buildEvaluationReport: raterA and raterB must both be arrays');
    }
    report.interRater = cohensKappa(input.raterA, input.raterB);
  }
  if (input.qaOutcomes !== undefined) {
    report.downstreamQA = qaAccuracy(input.qaOutcomes);
  }
  if (input.qaComparison !== undefined) {
    const c = input.qaComparison;
    if (!c || typeof c !== 'object') {
      throw new TypeError('buildEvaluationReport: qaComparison must be an object');
    }
    report.downstreamComparison = pairedBootstrap(c.a, c.b, c.options || {});
  }
  if (input.builderModel !== undefined) {
    report.selfConfirmation = selfConfirmationRisk(
      input.builderModel,
      input.evaluatorModels || [],
    );
  }
  return report;
}

/**
 * 从会话事件中提取评估相关记录。事件形状由宿主决定，这里只做保守解析：
 * 识别 event.type 为 'medkgent/eval' 且 payload 含 ratings/pairs/raterA/raterB/qaOutcomes 的事件。
 */
export function collectFromEvents(events) {
  if (!Array.isArray(events)) {
    throw new TypeError('collectFromEvents: events must be an array');
  }
  const collected = { ratings: [], pairs: [], raterA: [], raterB: [], qaOutcomes: [] };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = ev.type || ev.kind;
    if (type !== 'medkgent/eval') continue;
    const payload = ev.payload || ev.data || {};
    if (Array.isArray(payload.ratings)) collected.ratings.push(...payload.ratings);
    if (Array.isArray(payload.pairs)) collected.pairs.push(...payload.pairs);
    if (Array.isArray(payload.raterA)) collected.raterA.push(...payload.raterA);
    if (Array.isArray(payload.raterB)) collected.raterB.push(...payload.raterB);
    if (Array.isArray(payload.qaOutcomes)) collected.qaOutcomes.push(...payload.qaOutcomes);
  }
  return collected;
}

/* ------------------------------------------------------------------ *
 * 真实会话事件观察：宿主 session/event 的 session 是真实 Session，
 * event 是已提交的 SessionEvent（{type, data, seq, ...}）。这里按真实
 * 事件形状读取数据，并把其中确实携带评估信封的载荷登记为评估记录。
 * ------------------------------------------------------------------ */

/** 读取宿主事件的类型；真实事件用 type，兼容 kind 回退。 */
function eventTypeOf(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type || event.kind;
  return typeof type === 'string' && type.length > 0 ? type : null;
}

/** 从消息 content 中只取 text 块，不递归收集元数据字符串。 */
function textBlocksOf(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const texts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  return texts;
}

/** 读取事件数据中的消息正文：assistant/message 用 data.message.content，其余用 data.content。 */
function messageContentOf(data) {
  if (!data || typeof data !== 'object') return undefined;
  if (data.message && typeof data.message === 'object' && data.message.content !== undefined) {
    return data.message.content;
  }
  if (data.content !== undefined) return data.content;
  return undefined;
}

/** 只保留评估输入字段，避免把任意会话载荷当成评估数据。 */
function envelopeFromObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ENVELOPE_ARRAY_KEYS) {
    if (Array.isArray(raw[key])) out[key] = raw[key];
  }
  const comparison = raw.qaComparison;
  if (
    comparison &&
    typeof comparison === 'object' &&
    Array.isArray(comparison.a) &&
    Array.isArray(comparison.b)
  ) {
    out.qaComparison = {
      a: comparison.a,
      b: comparison.b,
      options: comparison.options && typeof comparison.options === 'object' ? comparison.options : {},
    };
  }
  if (
    typeof raw.builderModel === 'string' &&
    Array.isArray(raw.evaluatorModels) &&
    raw.evaluatorModels.length > 0
  ) {
    out.builderModel = raw.builderModel;
    out.evaluatorModels = raw.evaluatorModels;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 尝试把 text 块解析成评估信封（例如宿主/编排写入的 JSON 评估载荷）。 */
function envelopeFromText(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length < 2 || trimmed.length > 200000) return null;
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return envelopeFromObject(parsed);
}

/**
 * 从真实 SessionEvent 中提取评估信封：
 *  - 事件 data / data.payload / data.evaluation 直接携带评估字段；
 *  - 或消息正文中的 JSON 评估载荷。
 * 返回 null 表示该事件只是普通会话流量（仍然计入观察计数）。
 */
export function evaluationEnvelopeOfEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const data = event.data;
  const candidates = [];
  if (data && typeof data === 'object') {
    candidates.push(data);
    if (data.payload && typeof data.payload === 'object') candidates.push(data.payload);
    if (data.evaluation && typeof data.evaluation === 'object') candidates.push(data.evaluation);
  }
  for (const candidate of candidates) {
    const envelope = envelopeFromObject(candidate);
    if (envelope) return envelope;
  }
  for (const text of textBlocksOf(messageContentOf(data))) {
    const envelope = envelopeFromText(text);
    if (envelope) return envelope;
  }
  return null;
}

/** 读取已注册服务：优先 reflect.get，其次直接属性访问。 */
function installedService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  try {
    if (typeof ctx.reflect?.get === 'function') {
      const found = ctx.reflect.get(SERVICE_NAME);
      if (found && typeof found === 'object') return found;
    }
  } catch {
    // reflect 尚未就绪时退回直接属性。
  }
  // Cordis 对未在 inject 中声明的服务属性访问会抛 AssertionError，
  // 这里退回属性访问只是为了重复 apply 时复用实例，必须容错。
  try {
    const direct = ctx[SERVICE_NAME];
    return direct && typeof direct === 'object' ? direct : undefined;
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }

  // 真实 Profile 中插件已注册时不要再次 provide：复用已安装的实例。
  const existing = installedService(ctx);
  if (existing && typeof existing.record === 'function') {
    return existing;
  }

  const cfg = config && typeof config === 'object' ? config : {};
  const maxEvents = Number.isInteger(cfg.maxEvents) && cfg.maxEvents > 0 ? cfg.maxEvents : 1000;

  const state = {
    events: [],
    lastReport: null,
    reportCount: 0,
    cursor: 0,
  };

  // 真实宿主会话观察计数（来自 ctx.on('session/event')，不是手工 record）。
  const observed = {
    total: 0,
    byType: Object.create(null),
    sessions: new Set(),
    ingested: 0,
    rejected: 0,
    lastType: null,
  };

  const pushRecord = (payload, sourceType) => {
    state.cursor += 1;
    state.events.push({
      type: 'medkgent/eval',
      payload,
      source: sourceType || 'record',
      seq: state.cursor,
    });
    if (state.events.length > maxEvents) {
      state.events.splice(0, state.events.length - maxEvents);
    }
    return state.cursor;
  };

  const ingestEvent = (event) => {
    const type = eventTypeOf(event);
    if (!type) return;
    observed.total += 1;
    observed.lastType = type;
    observed.byType[type] = (observed.byType[type] || 0) + 1;

    const envelope = evaluationEnvelopeOfEvent(event);
    if (!envelope) return;
    try {
      // 用同一套纯函数校验载荷；非法评分在入口被拒绝，不污染报告。
      buildEvaluationReport(envelope);
    } catch {
      observed.rejected += 1;
      return;
    }
    pushRecord(envelope, type);
    observed.ingested += 1;
  };

  const service = {
    /** 记录一条评估事件（供宿主或测试直接调用）。 */
    record(payload) {
      if (!payload || typeof payload !== 'object') {
        throw new TypeError(`${PREFIX}.record: payload must be an object`);
      }
      return pushRecord(payload, 'record');
    },
    /** 基于已记录事件生成报告。 */
    report(extra = {}) {
      const collected = collectFromEvents(state.events);
      const input = { ...collected, ...extra };
      const report = buildEvaluationReport(input);
      state.lastReport = report;
      state.reportCount += 1;
      return report;
    },
    /** 直接对给定输入计算报告（不依赖已记录事件）。 */
    evaluate(input) {
      const report = buildEvaluationReport(input);
      state.lastReport = report;
      state.reportCount += 1;
      return report;
    },
    lastReport() {
      return state.lastReport;
    },
    stats() {
      return {
        events: state.events.length,
        observedEvents: observed.total,
        sessionEvents: observed.total,
        eventTypes: { ...observed.byType },
        sessions: observed.sessions.size,
        ingested: observed.ingested,
        rejectedEvents: observed.rejected,
        lastEventType: observed.lastType,
        cursor: state.cursor,
        reportCount: state.reportCount,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      // 宿主契约是 (session, event)；兼容只传事件对象的调用形态。
      const sessionObject = session && typeof session === 'object' ? session : undefined;
      const hostEvent =
        event && typeof event === 'object'
          ? event
          : sessionObject && typeof sessionObject.type === 'string'
            ? sessionObject
            : undefined;
      if (!hostEvent) return;
      if (sessionObject && sessionObject !== hostEvent) {
        const id = sessionObject.id ?? sessionObject.header?.id;
        if (typeof id === 'string' && id.length > 0) observed.sessions.add(id);
      }
      ingestEvent(hostEvent);
    });
  }

  return service;
}

export default { name, inject, apply };