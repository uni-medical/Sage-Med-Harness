// LOCKED: false
// LOCKED: false
export const name = 'dsh-med-eval-feedback-aligned-filter';
export const inject = [];

const PREFIX = 'dshMedEvalAlignedFilter';

/* ------------------------------------------------------------------ */
/* 纯逻辑：数值与输入校验                                              */
/* ------------------------------------------------------------------ */

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertFiniteNumber(v, label) {
  if (!isFiniteNumber(v)) {
    throw new TypeError(`${label} must be a finite number, got ${String(v)}`);
  }
}

function assertBinaryLabel(v, label) {
  if (v !== 0 && v !== 1) {
    throw new TypeError(`${label} must be 0 or 1, got ${String(v)}`);
  }
}

/**
 * 校验并规范化训练样本。
 * 每条样本形如 { score: number, label: 0|1 }。
 * 返回新的数组，不修改入参。
 */
export function normalizeTrainingSamples(samples) {
  if (!Array.isArray(samples)) {
    throw new TypeError('samples must be an array');
  }
  if (samples.length === 0) {
    throw new RangeError('samples must not be empty');
  }
  return samples.map((s, i) => {
    if (s === null || typeof s !== 'object') {
      throw new TypeError(`samples[${i}] must be an object`);
    }
    assertFiniteNumber(s.score, `samples[${i}].score`);
    assertBinaryLabel(s.label, `samples[${i}].label`);
    return { score: s.score, label: s.label };
  });
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：单变量逻辑回归（牛顿-拉弗森 / IRLS）                        */
/* ------------------------------------------------------------------ */

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

/**
 * 用 IRLS 拟合 p(label=1 | score) = sigmoid(a + b * score)。
 * 返回 { intercept, slope, iterations, converged }。
 * 若样本全为同一标签，退化为常数模型（slope=0），并标记 degenerate。
 */
export function fitLogisticRegression(samples, options = {}) {
  const data = normalizeTrainingSamples(samples);
  const maxIterations = options.maxIterations ?? 100;
  const tolerance = options.tolerance ?? 1e-8;
  if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
    throw new RangeError('maxIterations must be a positive integer');
  }
  assertFiniteNumber(tolerance, 'tolerance');
  if (tolerance <= 0) {
    throw new RangeError('tolerance must be positive');
  }

  const n = data.length;
  const positives = data.reduce((acc, d) => acc + d.label, 0);
  if (positives === 0 || positives === n) {
    const p = positives / n;
    const intercept = p === 0 ? -30 : 30;
    return {
      intercept,
      slope: 0,
      iterations: 0,
      converged: true,
      degenerate: true,
      sampleCount: n,
    };
  }

  let a = 0;
  let b = 0;
  let converged = false;
  let iterations = 0;

  for (let iter = 0; iter < maxIterations; iter += 1) {
    iterations = iter + 1;
    let g0 = 0;
    let g1 = 0;
    let h00 = 0;
    let h01 = 0;
    let h11 = 0;

    for (const { score, label } of data) {
      const p = sigmoid(a + b * score);
      const w = p * (1 - p);
      const r = label - p;
      g0 += r;
      g1 += r * score;
      h00 += w;
      h01 += w * score;
      h11 += w * score * score;
    }

    // 牛顿步：delta = H^{-1} g，H 为 2x2 矩阵
    const det = h00 * h11 - h01 * h01;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
      // 数值退化，停止迭代，保留当前参数
      break;
    }
    const da = (h11 * g0 - h01 * g1) / det;
    const db = (h00 * g1 - h01 * g0) / det;

    a += da;
    b += db;

    if (Math.abs(da) < tolerance && Math.abs(db) < tolerance) {
      converged = true;
      break;
    }
  }

  return {
    intercept: a,
    slope: b,
    iterations,
    converged,
    degenerate: false,
    sampleCount: n,
  };
}

/**
 * 用已拟合模型预测单条分数为“有用”的概率。
 */
export function predictProbability(model, score) {
  if (model === null || typeof model !== 'object') {
    throw new TypeError('model must be an object');
  }
  assertFiniteNumber(model.intercept, 'model.intercept');
  assertFiniteNumber(model.slope, 'model.slope');
  assertFiniteNumber(score, 'score');
  return sigmoid(model.intercept + model.slope * score);
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：Cohen's kappa                                               */
/* ------------------------------------------------------------------ */

/**
 * 计算二分类 Cohen's kappa。
 * a、b 为等长数组，元素为 0/1。
 * 若期望一致率为 1（双方全同标签），kappa 定义为 1（完全一致）。
 */
export function cohenKappa(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('a and b must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('a and b must have the same length');
  }
  if (a.length === 0) {
    throw new RangeError('a and b must not be empty');
  }
  let n11 = 0;
  let n00 = 0;
  let n10 = 0;
  let n01 = 0;
  for (let i = 0; i < a.length; i += 1) {
    assertBinaryLabel(a[i], `a[${i}]`);
    assertBinaryLabel(b[i], `b[${i}]`);
    if (a[i] === 1 && b[i] === 1) n11 += 1;
    else if (a[i] === 0 && b[i] === 0) n00 += 1;
    else if (a[i] === 1 && b[i] === 0) n10 += 1;
    else n01 += 1;
  }
  const n = a.length;
  const po = (n11 + n00) / n;
  const pa1 = (n11 + n10) / n;
  const pb1 = (n11 + n01) / n;
  const pe = pa1 * pb1 + (1 - pa1) * (1 - pb1);
  if (Math.abs(1 - pe) < 1e-12) {
    return po === 1 ? 1 : 0;
  }
  return (po - pe) / (1 - pe);
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：阈值过滤与保留率评估                                        */
/* ------------------------------------------------------------------ */

/**
 * 按概率阈值过滤候选。
 * candidates: [{ id?, score }]，返回 { kept, dropped }，均为原对象引用。
 */
export function filterByThreshold(candidates, model, threshold) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  assertFiniteNumber(threshold, 'threshold');
  if (threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be within [0, 1]');
  }
  const kept = [];
  const dropped = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (c === null || typeof c !== 'object') {
      throw new TypeError(`candidates[${i}] must be an object`);
    }
    assertFiniteNumber(c.score, `candidates[${i}].score`);
    const p = predictProbability(model, c.score);
    if (p >= threshold) kept.push(c);
    else dropped.push(c);
  }
  return { kept, dropped };
}

/**
 * 评估过滤效果：给定候选及其专家二值标签，返回削减率与有用建议保留率。
 * items: [{ score, label }]。
 */
export function evaluateFilter(items, model, threshold) {
  const data = normalizeTrainingSamples(items);
  assertFiniteNumber(threshold, 'threshold');
  if (threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be within [0, 1]');
  }
  let totalUseful = 0;
  let keptUseful = 0;
  let keptTotal = 0;
  for (const { score, label } of data) {
    const p = predictProbability(model, score);
    const keep = p >= threshold;
    if (keep) keptTotal += 1;
    if (label === 1) {
      totalUseful += 1;
      if (keep) keptUseful += 1;
    }
  }
  const total = data.length;
  return {
    total,
    keptTotal,
    droppedTotal: total - keptTotal,
    reductionRate: total === 0 ? 0 : (total - keptTotal) / total,
    totalUseful,
    keptUseful,
    usefulRetentionRate: totalUseful === 0 ? null : keptUseful / totalUseful,
  };
}

/**
 * 在候选阈值网格上扫描，返回满足“有用保留率 >= minRetention”前提下削减率最大的阈值。
 * 若无阈值满足约束，返回 null。
 */
export function selectThreshold(items, model, options = {}) {
  const data = normalizeTrainingSamples(items);
  const minRetention = options.minRetention ?? 0.9;
  const step = options.step ?? 0.01;
  assertFiniteNumber(minRetention, 'minRetention');
  if (minRetention < 0 || minRetention > 1) {
    throw new RangeError('minRetention must be within [0, 1]');
  }
  assertFiniteNumber(step, 'step');
  if (step <= 0 || step > 1) {
    throw new RangeError('step must be within (0, 1]');
  }
  let best = null;
  const steps = Math.round(1 / step);
  for (let i = 0; i <= steps; i += 1) {
    const t = i * step;
    const ev = evaluateFilter(data, model, t);
    if (ev.usefulRetentionRate === null) continue;
    if (ev.usefulRetentionRate + 1e-12 < minRetention) continue;
    if (best === null || ev.reductionRate > best.evaluation.reductionRate) {
      best = { threshold: t, evaluation: ev };
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* 评价服务：把上述纯逻辑包装为可读服务，并接入真实 session 事件      */
/* ------------------------------------------------------------------ */

const OBSERVED_EVENT_TYPES = new Set(['turn/start', 'turn/end', 'step/start', 'step/end']);

/**
 * 从真实 session 事件中取出 turn/step 计数。
 * 会话事件的载荷位于 event.data（见 Session.append → createAppendEvent），
 * 事件对象本身只有 type/seq/time/data，不能从 event.turn 读取。
 */
function turnStepOf(event) {
  const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
  const turn = isFiniteNumber(data.turn) ? data.turn : null;
  const step = isFiniteNumber(data.step) ? data.step : null;
  return { turn, step };
}

function createEvaluationService() {
  const state = {
    model: null,
    threshold: null,
    trainingSampleCount: 0,
    lastEvaluation: null,
    observations: [],
  };

  const service = {
    /** 用专家标注样本训练过滤器。 */
    train(samples, options = {}) {
      const model = fitLogisticRegression(samples, options);
      state.model = model;
      state.trainingSampleCount = model.sampleCount;
      return model;
    },

    /** 设置推理阈值。 */
    setThreshold(threshold) {
      assertFiniteNumber(threshold, 'threshold');
      if (threshold < 0 || threshold > 1) {
        throw new RangeError('threshold must be within [0, 1]');
      }
      state.threshold = threshold;
      return threshold;
    },

    /** 对候选打分并过滤。 */
    filter(candidates) {
      if (state.model === null) {
        throw new Error('filter model is not trained');
      }
      if (state.threshold === null) {
        throw new Error('filter threshold is not set');
      }
      return filterByThreshold(candidates, state.model, state.threshold);
    },

    /** 用带标签数据评估当前过滤器。 */
    evaluate(items) {
      if (state.model === null) {
        throw new Error('filter model is not trained');
      }
      if (state.threshold === null) {
        throw new Error('filter threshold is not set');
      }
      const ev = evaluateFilter(items, state.model, state.threshold);
      state.lastEvaluation = ev;
      return ev;
    },

    /** 计算两组二值标签的 kappa。 */
    kappa(a, b) {
      return cohenKappa(a, b);
    },

    /** 只读快照，供宿主或上层 Agent 读取。 */
    snapshot() {
      return {
        model: state.model === null ? null : { ...state.model },
        threshold: state.threshold,
        trainingSampleCount: state.trainingSampleCount,
        lastEvaluation: state.lastEvaluation === null ? null : { ...state.lastEvaluation },
        observationCount: state.observations.length,
      };
    },

    /** 记录一次外部观测（例如上层 Agent 报告的对齐分数批次）。 */
    recordObservation(observation) {
      if (observation === null || typeof observation !== 'object') {
        throw new TypeError('observation must be an object');
      }
      state.observations.push({ ...observation, recordedAt: Date.now() });
      return state.observations.length;
    },

    /** 读取观测记录。 */
    observations() {
      return state.observations.map((o) => ({ ...o }));
    },
  };

  return service;
}

/* ------------------------------------------------------------------ */
/* 插件入口                                                            */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  if (config !== null && typeof config !== 'object') {
    throw new TypeError('config must be an object');
  }

  const service = createEvaluationService();

  // 若配置中提供了初始训练样本与阈值，则立即训练。
  if (Array.isArray(config.trainingSamples) && config.trainingSamples.length > 0) {
    service.train(config.trainingSamples, config.fitOptions ?? {});
  }
  if (isFiniteNumber(config.threshold)) {
    service.setThreshold(config.threshold);
  }

  ctx.provide(`${PREFIX}Service`, service);

  // 观察真实 session 事件，记录回合与步骤计数，作为评价反馈的可观察证据。
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (event === null || typeof event !== 'object') return;
      const type = event.type;
      if (!OBSERVED_EVENT_TYPES.has(type)) return;
      const { turn, step } = turnStepOf(event);
      service.recordObservation({
        sessionId: session && typeof session.id === 'string' ? session.id : null,
        eventType: type,
        turn,
        step,
      });
    });
  }

  return service;
}