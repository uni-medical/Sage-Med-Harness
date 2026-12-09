// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * HetMedAgent 评价反馈机制（evaluationFeedback 角色）：
 *  - Eq.(10) 复合不确定性 U = λconf·Uconf + λconflict·Uconflict + λcoherence·Ucoherence，
 *    等权 λ=1/3，缺失分量在可用分量上重新归一化，无可用分量时 U 为 null；
 *  - Eq.(11) 阈值路由：U <= theta 自主，U > theta 升级临床医生复核；
 *  - Eq.(12) 反馈校准：theta <- theta + step·(1 - 2m)，仅当被复核的病例确实是升级到
 *    临床医生的病例时应用；对自主病例的“复核”被显式拒绝，不改变 theta、reviews 或
 *    modifications 计数（与 handleSessionEvent 的 pendingEscalation 语义一致）；
 *  - Eq.(13) AIR = F1_autonomous / F1_intervention。
 *
 * 该 Entry 是评价反馈服务扩展，不替换 Agent/ReAct 循环：它观察真实 DSH 会话事件，
 * 提供 ctx.provide('hetmedEvalFeedback') 供宿主读取路由与校准后的阈值，由宿主把反馈
 * 带入下一次真实模型请求。它不直接控制工具调用、重试或终止，也不评价临床有效性。
 */
import { randomUUID } from 'node:crypto';

export const name = 'hetmed-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'hetmedEvalFeedback';
const DEFAULT_THRESHOLD = 0.5;
const DEFAULT_STEP = 0.001;
const DEFAULT_MIN = 0;
// 论文只规定初值 theta=0.5 与步长 0.001，未规定钳制区间。上界取 0.75 而非 1：
// theta=1 会使 U<=1 恒成立，等于永久关闭 Eq.(11) 的临床医生升级通道；0.75 保留
// “高不确定性病例（U>0.75）始终可升级”的安全前提，同时仍是可配置参数。
const DEFAULT_MAX = 0.75;
const DEFAULT_LAMBDAS = { conf: 1 / 3, conflict: 1 / 3, coherence: 1 / 3 };

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return null;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/**
 * 置信度缺口分量：Uconf = 1 - max_i(c_i)。
 * confidences 为空或含非法值时返回 null（表示该分量结构上不可用）。
 */
export function confidenceUncertainty(confidences) {
  if (!Array.isArray(confidences) || confidences.length === 0) return null;
  let max = -Infinity;
  for (const c of confidences) {
    if (!isFiniteNumber(c) || c < 0 || c > 1) return null;
    if (c > max) max = c;
  }
  return clamp01(1 - max);
}

/**
 * 冲突分量：Uconflict = (1/k) * sum_i delta_i。
 * 单专家（k=1）时结构上不可用，返回 null。
 */
export function conflictUncertainty(conflictScores) {
  if (!Array.isArray(conflictScores) || conflictScores.length < 2) return null;
  let sum = 0;
  for (const d of conflictScores) {
    if (!isFiniteNumber(d) || d < 0 || d > 1) return null;
    sum += d;
  }
  return clamp01(sum / conflictScores.length);
}

/**
 * 推理链连贯性分量：Ucoherence = 1 - mean_t sim(s_t, s_{t+1})。
 * 没有任何相邻步骤相似度时结构上不可用，返回 null。
 */
export function coherenceUncertainty(stepSimilarities) {
  if (!Array.isArray(stepSimilarities) || stepSimilarities.length < 1) return null;
  let sum = 0;
  for (const s of stepSimilarities) {
    if (!isFiniteNumber(s) || s < -1 || s > 1) return null;
    sum += s;
  }
  const mean = sum / stepSimilarities.length;
  return clamp01(1 - mean);
}

/**
 * 复合不确定性：对可用分量按给定 lambda 重新归一化后加权求和。
 * components: { conf, conflict, coherence } 中为 null 的视为缺失。
 * lambdas: { conf, conflict, coherence } 非负权重。
 * 返回 { value, usedComponents, weights }；无可用分量时 value 为 null。
 */
export function compositeUncertainty(components, lambdas = DEFAULT_LAMBDAS) {
  const keys = ['conf', 'conflict', 'coherence'];
  const used = [];
  let weightSum = 0;
  for (const k of keys) {
    const v = components ? components[k] : null;
    if (v === null || v === undefined) continue;
    if (!isFiniteNumber(v) || v < 0 || v > 1) {
      throw new Error(`invalid uncertainty component ${k}: ${v}`);
    }
    const lam = lambdas && isFiniteNumber(lambdas[k]) ? lambdas[k] : 0;
    if (lam < 0) throw new Error(`invalid lambda for ${k}: ${lam}`);
    if (lam === 0) continue;
    used.push({ key: k, value: v, lambda: lam });
    weightSum += lam;
  }
  if (used.length === 0 || weightSum <= 0) {
    return { value: null, usedComponents: [], weights: {} };
  }
  let acc = 0;
  const weights = {};
  for (const u of used) {
    const w = u.lambda / weightSum;
    weights[u.key] = w;
    acc += w * u.value;
  }
  return { value: clamp01(acc), usedComponents: used.map((u) => u.key), weights };
}

/**
 * 路由决策（Eq.11）：U <= theta 时自主，否则升级临床医生复核。
 */
export function routeDecision(uncertainty, threshold) {
  if (!isFiniteNumber(uncertainty) || uncertainty < 0 || uncertainty > 1) {
    throw new Error(`invalid uncertainty: ${uncertainty}`);
  }
  if (!isFiniteNumber(threshold) || threshold < 0 || threshold > 1) {
    throw new Error(`invalid threshold: ${threshold}`);
  }
  return uncertainty <= threshold ? 'autonomous' : 'escalate';
}

/**
 * 阈值自适应校准（Eq.12）：theta <- theta + step * (1 - 2m)，m=1 表示临床医生修改了决策。
 * 结果钳制在 [min, max]。
 */
export function calibrateThreshold(theta, modified, options = {}) {
  if (!isFiniteNumber(theta) || theta < 0 || theta > 1) {
    throw new Error(`invalid theta: ${theta}`);
  }
  if (modified !== 0 && modified !== 1 && modified !== true && modified !== false) {
    throw new Error(`invalid modified flag: ${modified}`);
  }
  const step = isFiniteNumber(options.step) && options.step >= 0 ? options.step : DEFAULT_STEP;
  const min = isFiniteNumber(options.min) ? options.min : DEFAULT_MIN;
  const max = isFiniteNumber(options.max) ? options.max : DEFAULT_MAX;
  if (min > max) throw new Error('min must be <= max');
  const m = modified === 1 || modified === true ? 1 : 0;
  const next = theta + step * (1 - 2 * m);
  return Math.min(max, Math.max(min, next));
}

/**
 * AIR（Eq.13）= F1_autonomous / F1_intervention。分母为 0、负数或非数值时返回 null。
 */
export function autonomousInterventionRatio(f1Auto, f1Inter) {
  if (!isFiniteNumber(f1Auto) || f1Auto < 0) return null;
  if (!isFiniteNumber(f1Inter) || f1Inter <= 0) return null;
  return f1Auto / f1Inter;
}

/**
 * 从会话事件中提取评价所需字段。事件名约定：
 *  - 'hetmed/eval/observation'：{ confidences?, conflictScores?, stepSimilarities?, lambdas? }
 *  - 'hetmed/eval/review'：{ modified: 0|1 }
 * 其他事件返回 null（忽略）。
 */
export function extractObservation(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type || event.name;
  if (type !== 'hetmed/eval/observation') return null;
  const data = event.data || event.payload || {};
  return {
    confidences: Array.isArray(data.confidences) ? data.confidences : [],
    conflictScores: Array.isArray(data.conflictScores) ? data.conflictScores : [],
    stepSimilarities: Array.isArray(data.stepSimilarities) ? data.stepSimilarities : [],
    lambdas: data.lambdas && typeof data.lambdas === 'object' ? data.lambdas : undefined,
  };
}

export function extractReview(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type || event.name;
  if (type !== 'hetmed/eval/review') return null;
  const data = event.data || event.payload || {};
  const modified = data.modified;
  if (modified !== 0 && modified !== 1 && modified !== true && modified !== false) return null;
  return { modified: modified === 1 || modified === true ? 1 : 0 };
}

/**
 * 创建评价服务实例（纯逻辑，便于单测）。
 */
export function createEvaluator(config = {}) {
  const state = {
    threshold: isFiniteNumber(config.threshold) ? config.threshold : DEFAULT_THRESHOLD,
    step: isFiniteNumber(config.step) && config.step >= 0 ? config.step : DEFAULT_STEP,
    min: isFiniteNumber(config.min) ? config.min : DEFAULT_MIN,
    max: isFiniteNumber(config.max) ? config.max : DEFAULT_MAX,
    lambdas: { ...DEFAULT_LAMBDAS, ...(config.lambdas || {}) },
    records: [],
    autonomous: 0,
    escalations: 0,
    reviews: 0,
    modifications: 0,
  };

  function evaluate(observation) {
    const data = observation || {};
    const conf = confidenceUncertainty(data.confidences);
    const conflict = conflictUncertainty(data.conflictScores);
    const coherence = coherenceUncertainty(data.stepSimilarities);
    const composite = compositeUncertainty(
      { conf, conflict, coherence },
      data.lambdas || state.lambdas,
    );
    const route = composite.value === null ? 'escalate' : routeDecision(composite.value, state.threshold);
    const record = {
      id: randomUUID(),
      components: { conf, conflict, coherence },
      uncertainty: composite.value,
      usedComponents: composite.usedComponents,
      weights: composite.weights,
      threshold: state.threshold,
      route,
      reviewed: false,
      modified: null,
    };
    state.records.push(record);
    if (route === 'autonomous') state.autonomous += 1;
    else state.escalations += 1;
    return record;
  }

  /**
   * 临床医生复核（Eq.12）：只有“升级到临床医生并被解决”的病例才校准阈值。
   * 复核自主（未升级）病例属于协议违约，显式拒绝且不改变任何状态——否则阈值会
   * 在未经复核的高置信病例上漂移，使自主/升级边界失去论文含义。
   */
  function applyReview(recordId, modified) {
    if (modified !== 0 && modified !== 1 && modified !== true && modified !== false) {
      throw new Error(`invalid modified flag: ${modified}`);
    }
    const record = state.records.find((r) => r.id === recordId);
    if (!record) throw new Error(`unknown record: ${recordId}`);
    if (record.reviewed) throw new Error(`record already reviewed: ${recordId}`);
    if (record.route !== 'escalate') {
      throw new Error(`record was routed autonomously and cannot be reviewed: ${recordId}`);
    }
    const m = modified === 1 || modified === true ? 1 : 0;
    record.reviewed = true;
    record.modified = m;
    state.reviews += 1;
    if (m === 1) state.modifications += 1;
    state.threshold = calibrateThreshold(state.threshold, m, {
      step: state.step,
      min: state.min,
      max: state.max,
    });
    return { record, threshold: state.threshold };
  }

  function pendingEscalation() {
    for (let i = state.records.length - 1; i >= 0; i -= 1) {
      const record = state.records[i];
      if (!record.reviewed && record.route === 'escalate') return record;
    }
    return undefined;
  }

  function snapshot() {
    return {
      threshold: state.threshold,
      step: state.step,
      min: state.min,
      max: state.max,
      lambdas: { ...state.lambdas },
      counts: {
        total: state.records.length,
        autonomous: state.autonomous,
        escalations: state.escalations,
        reviews: state.reviews,
        modifications: state.modifications,
      },
      records: state.records.map((r) => ({
        ...r,
        components: { ...r.components },
        usedComponents: [...r.usedComponents],
        weights: { ...r.weights },
      })),
    };
  }

  function air(f1Auto, f1Inter) {
    return autonomousInterventionRatio(f1Auto, f1Inter);
  }

  return {
    evaluate,
    applyReview,
    pendingEscalation,
    snapshot,
    air,
    get threshold() { return state.threshold; },
  };
}

/**
 * 单个会话事件 -> 服务状态。返回被记录的结果或 null（忽略/拒绝）。
 * 论文 Eq.(12) 只在“升级到临床医生的病例被解决后”更新阈值，因此 review 事件仅在
 * 存在待复核升级记录时应用；否则不改变任何计数或阈值。
 */
export function handleSessionEvent(evaluator, event) {
  const observation = extractObservation(event);
  if (observation) {
    try {
      return { kind: 'observation', record: evaluator.evaluate(observation) };
    } catch {
      return null;
    }
  }
  const review = extractReview(event);
  if (!review) return null;
  const pending = evaluator.pendingEscalation();
  if (!pending) return null;
  try {
    const applied = evaluator.applyReview(pending.id, review.modified);
    return { kind: 'review', recordId: pending.id, threshold: applied.threshold };
  } catch {
    return null;
  }
}

/** 在真实 ctx 上注册 session/event 观察者；全局注册以覆盖宿主创建的 Agent 会话。 */
function observeSessions(ctx, handler) {
  const attempts = [() => ctx.on('session/event', handler, { global: true }), () => ctx.on('session/event', handler)];
  for (const attempt of attempts) {
    try {
      const dispose = attempt();
      if (typeof dispose === 'function') return dispose;
    } catch {
      /* 尝试下一个注册形式 */
    }
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new Error('hetmed-eval-feedback: ctx.provide is required');
  }
  const evaluator = createEvaluator(config);

  const service = {
    evaluate: (observation) => evaluator.evaluate(observation),
    applyReview: (recordId, modified) => evaluator.applyReview(recordId, modified),
    snapshot: () => evaluator.snapshot(),
    air: (f1Auto, f1Inter) => evaluator.air(f1Auto, f1Inter),
    get threshold() { return evaluator.threshold; },
  };
  ctx.provide(SERVICE_KEY, service);

  const dispose = observeSessions(ctx, (session, event) => {
    handleSessionEvent(evaluator, event);
  });

  return { evaluator, service, dispose };
}