// LOCKED: false
// LOCKED: false
// 指标驱动的实验反馈评估器（evaluationFeedback 扩展）。
// 论文依据：AutoDNA 的闭环 "design-experiment-optimize" 中，EPA 按用户声明的
// 多目标优先级判定继续/推进/停止；后续目标优化导致先前已达标目标劣化时停止。
// 这里只实现确定性的判定层，不调用模型、不驱动硬件、不替换原生 Agent 循环。

export const name = 'autodna-feedback-evaluator';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'autodnaFeedback';
const CONTEXT_NAME = 'autodna-feedback-evaluator:last-verdict';
const CONTEXT_PREFIX = 'autodna-feedback-evaluator:';
const OBSERVATION_EVENT = 'autodna-feedback/observation';

const DIRECTIONS = new Set(['maximize', 'minimize']);

// 论文中的默认优先级：先最大化产率，再最小化执行时间。
// 生成的 Profile 不传入 Entry 配置时使用这些声明的论文默认值，
// 因此 apply() 在没有配置的情况下也能激活。
export const DEFAULT_CONFIG = Object.freeze({
  objectives: Object.freeze([
    Object.freeze({ key: 'yield', direction: 'maximize', target: 98, tolerance: 0 }),
    Object.freeze({ key: 'time', direction: 'minimize', target: 60, tolerance: 0 }),
  ]),
  maxRounds: 10,
  regressionTolerance: 0,
});

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeObjectives(rawObjectives) {
  if (!Array.isArray(rawObjectives) || rawObjectives.length === 0) {
    throw new TypeError('objectives must be a non-empty array');
  }
  const seen = new Set();
  return rawObjectives.map((o, i) => {
    if (!o || typeof o !== 'object') {
      throw new TypeError(`objective[${i}] must be an object`);
    }
    const { key, direction, target } = o;
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError(`objective[${i}].key must be a non-empty string`);
    }
    if (seen.has(key)) {
      throw new TypeError(`duplicate objective key: ${key}`);
    }
    seen.add(key);
    if (!DIRECTIONS.has(direction)) {
      throw new TypeError(`objective[${i}].direction must be maximize or minimize`);
    }
    if (!isFiniteNumber(target)) {
      throw new TypeError(`objective[${i}].target must be a finite number`);
    }
    const tolerance = o.tolerance === undefined ? 0 : o.tolerance;
    if (!isFiniteNumber(tolerance) || tolerance < 0) {
      throw new TypeError(`objective[${i}].tolerance must be a non-negative finite number`);
    }
    return { key, direction, target, tolerance };
  });
}

function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const objectives = normalizeObjectives(cfg.objectives);
  const maxRounds = cfg.maxRounds === undefined ? DEFAULT_CONFIG.maxRounds : cfg.maxRounds;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) {
    throw new TypeError('maxRounds must be a positive integer');
  }
  const regressionTolerance = cfg.regressionTolerance === undefined
    ? DEFAULT_CONFIG.regressionTolerance
    : cfg.regressionTolerance;
  if (!isFiniteNumber(regressionTolerance) || regressionTolerance < 0) {
    throw new TypeError('regressionTolerance must be a non-negative finite number');
  }
  return { objectives, maxRounds, regressionTolerance };
}

// 把宿主传入的可选 Entry 配置与论文默认值合并。
// 未提供 objectives（生成的 Profile 不传配置）时使用 DEFAULT_CONFIG；
// 显式提供的非法配置仍然报错，不会把错误配置当成默认值悄悄接受。
export function resolveConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const hasObjectives = Array.isArray(cfg.objectives) && cfg.objectives.length > 0;
  return normalizeConfig({
    objectives: hasObjectives ? cfg.objectives : DEFAULT_CONFIG.objectives,
    maxRounds: cfg.maxRounds === undefined ? DEFAULT_CONFIG.maxRounds : cfg.maxRounds,
    regressionTolerance: cfg.regressionTolerance === undefined
      ? DEFAULT_CONFIG.regressionTolerance
      : cfg.regressionTolerance,
  });
}

// 判断单个目标是否达标。maximize: value >= target；minimize: value <= target。
export function meetsTarget(objective, value) {
  if (!objective || typeof objective !== 'object') {
    throw new TypeError('objective is required');
  }
  if (!isFiniteNumber(value)) {
    throw new TypeError('value must be a finite number');
  }
  if (objective.direction === 'maximize') return value >= objective.target;
  if (objective.direction === 'minimize') return value <= objective.target;
  throw new TypeError('objective.direction must be maximize or minimize');
}

// 计算劣化量：正值表示相对基线变差。
export function regressionAmount(objective, baseline, current) {
  if (!isFiniteNumber(baseline) || !isFiniteNumber(current)) {
    throw new TypeError('baseline and current must be finite numbers');
  }
  if (objective.direction === 'maximize') return baseline - current;
  if (objective.direction === 'minimize') return current - baseline;
  throw new TypeError('objective.direction must be maximize or minimize');
}

// 纯函数：给定配置、历史观测序列（按轮次）与当前轮次，产出判定。
// observations: [{ round, values: { key: number } }]，按 round 升序。
export function evaluateProgress(config, observations) {
  const cfg = normalizeConfig(config);
  if (!Array.isArray(observations)) {
    throw new TypeError('observations must be an array');
  }
  const { objectives, maxRounds, regressionTolerance } = cfg;

  if (observations.length === 0) {
    return {
      action: 'continue',
      activeObjective: objectives[0].key,
      round: 0,
      reason: 'no-observations',
      hypothesis: `collect first measurement for ${objectives[0].key}`,
      metObjectives: [],
      regressions: [],
    };
  }

  const last = observations[observations.length - 1];
  if (!last || typeof last !== 'object' || !last.values || typeof last.values !== 'object') {
    throw new TypeError('observation must have a values object');
  }
  const round = Number.isInteger(last.round) ? last.round : observations.length - 1;

  // 每个目标最近一次有值的观测
  const latest = new Map();
  for (const obs of observations) {
    if (!obs || typeof obs.values !== 'object' || obs.values === null) continue;
    for (const obj of objectives) {
      const v = obs.values[obj.key];
      if (isFiniteNumber(v)) latest.set(obj.key, v);
    }
  }

  const metObjectives = [];
  const unmetObjectives = [];
  for (const obj of objectives) {
    const v = latest.get(obj.key);
    if (v === undefined) {
      unmetObjectives.push(obj.key);
    } else if (meetsTarget(obj, v)) {
      metObjectives.push(obj.key);
    } else {
      unmetObjectives.push(obj.key);
    }
  }

  // 回退检测：当前活跃目标之前的目标若曾达标，现在劣化超过容差则停止。
  const activeIndex = objectives.findIndex((o) => unmetObjectives.includes(o.key));
  const regressions = [];
  if (activeIndex > 0) {
    for (let i = 0; i < activeIndex; i += 1) {
      const obj = objectives[i];
      const series = observations
        .map((o) => (o && o.values ? o.values[obj.key] : undefined))
        .filter((v) => isFiniteNumber(v));
      if (series.length < 2) continue;
      const best = obj.direction === 'maximize' ? Math.max(...series) : Math.min(...series);
      const current = series[series.length - 1];
      const drop = regressionAmount(obj, best, current);
      const allowed = obj.tolerance + regressionTolerance;
      if (drop > allowed) {
        regressions.push({ key: obj.key, best, current, drop, allowed });
      }
    }
  }

  if (regressions.length > 0) {
    const r = regressions[0];
    return {
      action: 'stop',
      activeObjective: objectives[activeIndex].key,
      round,
      reason: 'regression',
      hypothesis: null,
      metObjectives,
      regressions,
      detail: `${r.key} regressed from ${r.best} to ${r.current} (drop ${r.drop} > allowed ${r.allowed})`,
    };
  }

  if (unmetObjectives.length === 0) {
    return {
      action: 'stop',
      activeObjective: null,
      round,
      reason: 'all-targets-met',
      hypothesis: null,
      metObjectives,
      regressions: [],
    };
  }

  if (round >= maxRounds) {
    return {
      action: 'stop',
      activeObjective: objectives[activeIndex].key,
      round,
      reason: 'max-rounds',
      hypothesis: null,
      metObjectives,
      regressions: [],
    };
  }

  const active = objectives[activeIndex];
  const currentValue = latest.get(active.key);
  const gap = currentValue === undefined
    ? null
    : active.direction === 'maximize'
      ? active.target - currentValue
      : currentValue - active.target;

  return {
    action: activeIndex === 0 ? 'continue' : 'advance',
    activeObjective: active.key,
    round,
    reason: currentValue === undefined ? 'missing-measurement' : 'below-target',
    hypothesis: currentValue === undefined
      ? `measure ${active.key} before proposing changes`
      : `${active.key} is ${currentValue}, target ${active.target} (${active.direction}); gap ${gap}`,
    metObjectives,
    regressions: [],
    gap,
  };
}

// 最近一次判定的模型可见文本。前缀只出现一次，供宿主物化为 runtime-context 快照。
function verdictContextText(verdict) {
  if (!verdict || verdict.reason === 'no-observations') {
    return `${CONTEXT_PREFIX} no verdict yet`;
  }
  const parts = [
    `action=${verdict.action}`,
    `reason=${verdict.reason}`,
    `round=${verdict.round}`,
  ];
  if (verdict.activeObjective) parts.push(`active=${verdict.activeObjective}`);
  if (verdict.hypothesis) parts.push(`hypothesis=${verdict.hypothesis}`);
  if (Array.isArray(verdict.metObjectives) && verdict.metObjectives.length) {
    parts.push(`met=${verdict.metObjectives.join(',')}`);
  }
  if (Array.isArray(verdict.regressions) && verdict.regressions.length) {
    parts.push(`regressions=${verdict.regressions.map((r) => r.key).join(',')}`);
  }
  return `${CONTEXT_PREFIX} ${parts.join(' ')}`;
}

export function createEvaluator(config) {
  const cfg = resolveConfig(config);
  const observations = [];
  let lastVerdict = null;

  function record(values, round) {
    if (!values || typeof values !== 'object') {
      throw new TypeError('values must be an object');
    }
    const clean = {};
    for (const [k, v] of Object.entries(values)) {
      if (isFiniteNumber(v)) clean[k] = v;
    }
    if (Object.keys(clean).length === 0) {
      throw new TypeError('values must contain at least one finite number');
    }
    const r = Number.isInteger(round) ? round : observations.length;
    observations.push({ round: r, values: clean });
    lastVerdict = evaluateProgress(cfg, observations);
    return lastVerdict;
  }

  return {
    get config() {
      return cfg;
    },
    observe(values, round) {
      return record(values, round);
    },
    evaluate() {
      lastVerdict = evaluateProgress(cfg, observations);
      return lastVerdict;
    },
    snapshot() {
      return {
        objectives: cfg.objectives.map((o) => ({ ...o })),
        maxRounds: cfg.maxRounds,
        regressionTolerance: cfg.regressionTolerance,
        observations: observations.map((o) => ({ round: o.round, values: { ...o.values } })),
        lastVerdict: lastVerdict ? { ...lastVerdict } : null,
      };
    },
    reset() {
      observations.length = 0;
      // 清空后仍给出确定性的空状态判定（no-observations），
      // 不残留上一轮的 action，也不把“没有测量”说成进展。
      lastVerdict = evaluateProgress(cfg, []);
    },
  };
}

export function apply(ctx, config) {
  // 生成的 Profile 可能不提供 Entry 配置；resolveConfig 合并论文默认目标，
  // 使配置缺失时仍能激活，同时保留对显式非法配置的校验。
  const evaluator = createEvaluator(config);

  ctx.provide(SERVICE_KEY, evaluator);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      required: true,
      interpolate: false,
      text: () => verdictContextText(evaluator.snapshot().lastVerdict),
    });
  }

  if (typeof ctx.on === 'function') {
    // global: 事件由创建会话的 Profile 上下文发出，反馈服务需要观察真实会话事件，
    // 而不是只观察自己作用域内的会话。
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type !== OBSERVATION_EVENT) return;
      const payload = event.data && typeof event.data === 'object' ? event.data : event.payload;
      if (!payload || typeof payload !== 'object') return;
      const values = payload.values;
      if (!values || typeof values !== 'object') return;
      try {
        evaluator.observe(values, payload.round);
      } catch {
        // 非法观测被忽略，不中断会话，也不改变已记录状态。
      }
    }, { global: true });
  }

  return evaluator;
}