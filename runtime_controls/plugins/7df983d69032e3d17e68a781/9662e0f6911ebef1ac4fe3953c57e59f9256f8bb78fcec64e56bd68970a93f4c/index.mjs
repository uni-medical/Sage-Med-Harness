// LOCKED: false
// LOCKED: false
/**
 * RhoAgent 双环评价反馈（RhoAgent dual-loop evaluation feedback）。
 *
 * 机制来源：RhoAgent 论文的“内环 critic + 外环 planner”评价反馈回路。
 * 本插件把该回路实现为宿主内可执行的服务与三个模型可见工具：
 *  - rhoagent_dual_loop_critic：提交本子步骤候选，真实执行内环 critic，返回
 *    needsReexecution 决策；该决策作为真实 tool/result 进入下一次模型请求。
 *  - rhoagent_dual_loop_resample：对高分父候选做确定性受控噪声重采样，为重执行
 *    提供可复现的邻域种子。
 *  - rhoagent_dual_loop_end_round：把本轮统计（含可选 experimentalFeedback）交给
 *    外环 planner，确定性调整权重/约束，并给出下一轮种子。
 *
 * 边界（不得夸大）：全部为纯数值启发式，不含结构预测、分子生成、湿实验验证或
 * 任何模型/网络调用；experimentalFeedback 只接受调用方提供的归一化测量值，仅做
 * 有界聚合（低支持度时小幅提高 motifPreservation 权重），不代表实验结论。
 */

export const name = 'rhoagent-dual-loop-feedback';
/** 工具与系统提示都是模型可见入口，等待两个宿主服务就绪后再装配。 */
export const inject = ['tools', 'systemPrompt'];

const PREFIX = 'rhoagentDualLoop';
const SERVICE_NAME = `${PREFIX}Feedback`;
const TOOL_PREFIX = 'rhoagent_dual_loop';
const CRITIC_TOOL = `${TOOL_PREFIX}_critic`;
const RESAMPLE_TOOL = `${TOOL_PREFIX}_resample`;
const ROUND_TOOL = `${TOOL_PREFIX}_end_round`;
const PROMPT_SECTION = 'rhoagent:dual-loop-feedback-protocol';

const DEFAULT_WEIGHTS = Object.freeze({
  geometry: 0.25,
  baseInteraction: 0.25,
  structureConsistency: 0.3,
  motifPreservation: 0.2,
});
const DEFAULT_CONSTRAINTS = Object.freeze({
  minStructureConsistency: 0.5,
  minMotifPreservation: 0.8,
  minValidCandidates: 3,
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function normalizeWeights(weights) {
  const keys = Object.keys(DEFAULT_WEIGHTS);
  const raw = {};
  let sum = 0;
  for (const k of keys) {
    const v = Number(weights?.[k]);
    const w = Number.isFinite(v) && v >= 0 ? v : 0;
    raw[k] = w;
    sum += w;
  }
  if (sum <= 0) return { ...DEFAULT_WEIGHTS };
  const out = {};
  for (const k of keys) out[k] = raw[k] / sum;
  return out;
}

/**
 * 复合评分：对单个候选的四个指标做加权求和。
 * 指标缺失或非法按 0 计，权重自动归一化。
 */
export function scoreCandidate(candidate, weights = DEFAULT_WEIGHTS) {
  if (!isPlainObject(candidate)) {
    throw new TypeError('candidate must be a plain object');
  }
  const w = normalizeWeights(weights);
  const parts = {
    geometry: clamp01(Number(candidate.geometry)),
    baseInteraction: clamp01(Number(candidate.baseInteraction)),
    structureConsistency: clamp01(Number(candidate.structureConsistency)),
    motifPreservation: clamp01(Number(candidate.motifPreservation)),
  };
  let score = 0;
  for (const k of Object.keys(w)) score += w[k] * parts[k];
  return { score, parts, weights: w };
}

/**
 * 内环 critic：判断候选是否满足约束，并给出该子步骤是否需要重执行。
 * 返回 { validCount, total, validIds, failedIds, needsReexecution, reasons }。
 */
export function criticCheck(candidates, constraints = DEFAULT_CONSTRAINTS) {
  if (!Array.isArray(candidates)) {
    throw new TypeError('candidates must be an array');
  }
  const c = {
    minStructureConsistency: Number.isFinite(Number(constraints?.minStructureConsistency))
      ? clamp01(Number(constraints.minStructureConsistency))
      : DEFAULT_CONSTRAINTS.minStructureConsistency,
    minMotifPreservation: Number.isFinite(Number(constraints?.minMotifPreservation))
      ? clamp01(Number(constraints.minMotifPreservation))
      : DEFAULT_CONSTRAINTS.minMotifPreservation,
    minValidCandidates: Number.isInteger(constraints?.minValidCandidates) && constraints.minValidCandidates >= 0
      ? constraints.minValidCandidates
      : DEFAULT_CONSTRAINTS.minValidCandidates,
  };
  const validIds = [];
  const failedIds = [];
  const reasons = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    const id = isPlainObject(cand) && typeof cand.id === 'string' ? cand.id : `idx:${i}`;
    if (!isPlainObject(cand)) {
      failedIds.push(id);
      reasons.push({ id, reason: 'not-an-object' });
      continue;
    }
    const sc = clamp01(Number(cand.structureConsistency));
    const mp = clamp01(Number(cand.motifPreservation));
    const ok = sc >= c.minStructureConsistency && mp >= c.minMotifPreservation;
    if (ok) {
      validIds.push(id);
    } else {
      failedIds.push(id);
      reasons.push({
        id,
        reason: sc < c.minStructureConsistency ? 'structure-consistency-below-threshold' : 'motif-preservation-below-threshold',
      });
    }
  }
  const needsReexecution = validIds.length < c.minValidCandidates;
  return {
    validCount: validIds.length,
    total: candidates.length,
    validIds,
    failedIds,
    needsReexecution,
    reasons,
    constraints: c,
  };
}

/**
 * 有界聚合调用方提供的 experimentalFeedback（归一化测量值）。
 * 只做窗口截断、类型过滤与均值统计；不是实验结论，也不做任何预测。
 */
export function summarizeExperimentalFeedback(feedback, limit = 200) {
  const summary = { count: 0, measured: 0, mean: null, lowSupport: false, ignored: 0 };
  if (!Array.isArray(feedback)) {
    if (feedback !== undefined) summary.ignored = 1;
    return summary;
  }
  summary.count = feedback.length;
  const window = feedback.slice(0, Number.isInteger(limit) && limit > 0 ? limit : 200);
  summary.ignored = feedback.length - window.length;
  const values = [];
  for (const entry of window) {
    const value = isPlainObject(entry) ? Number(entry.measurement) : NaN;
    if (Number.isFinite(value)) values.push(clamp01(value));
    else summary.ignored += 1;
  }
  summary.measured = values.length;
  if (values.length === 0) return summary;
  summary.mean = values.reduce((a, b) => a + b, 0) / values.length;
  summary.lowSupport = summary.mean < 0.5;
  return summary;
}

/**
 * 外环 planner：根据本轮统计调整权重与约束。
 * 规则（确定性、启发式）：
 *  - 结构一致性均值 < 0.5 或存在结构塌陷标记 -> 提高 structureConsistency 权重并收紧其阈值
 *  - 有效候选比例 < 0.5 -> 放宽 motifPreservation 阈值（最多到 0.5）
 *  - 序列多样性（平均两两汉明距离归一化）< 0.2 -> 提高 baseInteraction 权重
 *  - experimentalFeedback 均值 < 0.5 -> 有界提高 motifPreservation 权重（+0.05，上限 1）
 *  - 否则保持
 */
export function plannerUpdate(roundStats, current = {}) {
  if (!isPlainObject(roundStats)) {
    throw new TypeError('roundStats must be a plain object');
  }
  const weights = normalizeWeights(current.weights ?? DEFAULT_WEIGHTS);
  const constraints = {
    minStructureConsistency: Number.isFinite(Number(current.constraints?.minStructureConsistency))
      ? clamp01(Number(current.constraints.minStructureConsistency))
      : DEFAULT_CONSTRAINTS.minStructureConsistency,
    minMotifPreservation: Number.isFinite(Number(current.constraints?.minMotifPreservation))
      ? clamp01(Number(current.constraints.minMotifPreservation))
      : DEFAULT_CONSTRAINTS.minMotifPreservation,
    minValidCandidates: Number.isInteger(current.constraints?.minValidCandidates)
      ? current.constraints.minValidCandidates
      : DEFAULT_CONSTRAINTS.minValidCandidates,
  };
  const nextWeights = { ...weights };
  const nextConstraints = { ...constraints };
  const actions = [];

  const meanSc = Number(roundStats.meanStructureConsistency);
  const collapse = roundStats.structuralCollapse === true;
  if (collapse || (Number.isFinite(meanSc) && meanSc < 0.5)) {
    nextWeights.structureConsistency = weights.structureConsistency + 0.1;
    nextConstraints.minStructureConsistency = clamp01(constraints.minStructureConsistency + 0.05);
    actions.push('tighten-structure-consistency');
  }

  const total = Number(roundStats.totalCandidates);
  const valid = Number(roundStats.validCandidates);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(valid)) {
    const ratio = valid / total;
    if (ratio < 0.5) {
      nextConstraints.minMotifPreservation = Math.max(0.5, constraints.minMotifPreservation - 0.05);
      actions.push('relax-motif-preservation');
    }
  }

  const diversity = Number(roundStats.meanPairwiseDiversity);
  if (Number.isFinite(diversity) && diversity < 0.2) {
    nextWeights.baseInteraction = weights.baseInteraction + 0.1;
    actions.push('raise-base-interaction-weight');
  }

  const experimental = summarizeExperimentalFeedback(roundStats.experimentalFeedback);
  if (experimental.lowSupport) {
    nextWeights.motifPreservation = Math.min(1, weights.motifPreservation + 0.05);
    actions.push('weigh-experimental-support');
  }

  return {
    weights: normalizeWeights(nextWeights),
    constraints: nextConstraints,
    actions,
    experimental,
  };
}

/**
 * 确定性 PRNG（mulberry32），用于可复现的受控噪声。
 */
export function makeRng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 受控噪声重采样：对高分候选的数值向量加高斯噪声，再按衰减系数向原值回拉。
 * 模拟“加噪到中间时间步再反向扩散”的邻域探索，纯数值、可复现。
 */
export function resampleNeighborhood(candidate, options = {}) {
  if (!isPlainObject(candidate) || !Array.isArray(candidate.vector)) {
    throw new TypeError('candidate.vector must be an array');
  }
  const sigma = Number.isFinite(Number(options.sigma)) && Number(options.sigma) >= 0 ? Number(options.sigma) : 0.1;
  const steps = Number.isInteger(options.steps) && options.steps > 0 ? options.steps : 5;
  const seed = Number.isFinite(Number(options.seed)) ? Number(options.seed) : 1;
  const rng = makeRng(seed);
  const base = candidate.vector.map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  let cur = base.map((v) => v + gaussian(rng) * sigma);
  for (let s = 1; s < steps; s += 1) {
    const decay = 1 - s / steps;
    cur = cur.map((v, i) => v * decay + base[i] * (1 - decay) + gaussian(rng) * sigma * decay);
  }
  return {
    id: typeof candidate.id === 'string' ? `${candidate.id}~rs${seed}` : `rs${seed}`,
    vector: cur,
    parentId: typeof candidate.id === 'string' ? candidate.id : null,
    sigma,
    steps,
    seed,
  };
}

function gaussian(rng) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * 从会话事件中提取可评价信号。纯函数，便于单测。
 */
export function classifyEvent(event) {
  if (!isPlainObject(event) || typeof event.type !== 'string') {
    return { kind: 'unknown' };
  }
  const t = event.type;
  if (t === 'step/start') return { kind: 'step-start' };
  if (t === 'step/end') return { kind: 'step-end' };
  if (t === 'turn/start') return { kind: 'turn-start' };
  if (t === 'turn/end') return { kind: 'turn-end' };
  if (t === 'tool/call') return { kind: 'tool-call' };
  if (t === 'tool/result') return { kind: 'tool-result' };
  if (t === 'error') return { kind: 'error' };
  return { kind: 'other' };
}

/** 受限的错误摘要：只保留可进入工具结果的短字段，避免把候选向量写进会话。 */
function boundedReasons(reasons, limit = 20) {
  if (!Array.isArray(reasons)) return [];
  return reasons.slice(0, limit).map((entry) => ({
    id: typeof entry?.id === 'string' ? entry.id : 'unknown',
    reason: typeof entry?.reason === 'string' ? entry.reason : 'unknown',
  }));
}

function textBlocks(value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function normalizeSeeds(seeds) {
  if (!Array.isArray(seeds)) return [];
  const out = [];
  for (const seed of seeds) {
    if (Number.isFinite(Number(seed))) out.push(Number(seed));
    if (out.length >= 8) break;
  }
  return out;
}

/** 工具参数的 JSON Schema（宿主支持的子集：type/properties/required/additionalProperties/items/enum/const + 注解）。 */
const CANDIDATES_SCHEMA = {
  type: 'array',
  description: '本子步骤的全部候选；每项至少含 id 与 structureConsistency、motifPreservation 指标。',
};

const CRITIC_PARAMETERS = {
  type: 'object',
  properties: {
    candidates: CANDIDATES_SCHEMA,
    round: { type: 'integer', description: '轮次序号（可选，仅用于回显）。' },
    step: { type: 'integer', description: '子步骤序号（可选，仅用于回显）。' },
  },
  required: ['candidates'],
  additionalProperties: false,
};

const CRITIC_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    evaluator: { type: 'string' },
    stage: { type: 'string' },
    round: { type: 'integer' },
    step: { type: 'integer' },
    needsReexecution: { type: 'boolean' },
    validCount: { type: 'integer' },
    total: { type: 'integer' },
    validIds: { type: 'array' },
    failedIds: { type: 'array' },
    reasons: { type: 'array' },
    constraints: { type: 'object' },
    decision: { type: 'string' },
    guidance: { type: 'string' },
  },
  required: ['needsReexecution', 'validCount', 'total', 'decision'],
};

const RESAMPLE_PARAMETERS = {
  type: 'object',
  properties: {
    parent: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        vector: { type: 'array', description: '父候选的数值向量。' },
      },
      additionalProperties: true,
    },
    sigma: { type: 'number', description: '噪声强度，默认 0.1；调用方应保持同一量纲。' },
    steps: { type: 'integer', description: '衰减步数，默认 5。' },
    seed: { type: 'integer', description: '随机种子；相同种子必须得到相同结果。' },
    seeds: { type: 'array', description: '一次生成多个种子对应的变体（最多 8 个）。' },
  },
  required: ['parent'],
  additionalProperties: false,
};

const RESAMPLE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    evaluator: { type: 'string' },
    stage: { type: 'string' },
    sigma: { type: 'number' },
    steps: { type: 'integer' },
    variants: { type: 'array' },
    guidance: { type: 'string' },
  },
  required: ['variants'],
};

const ROUND_PARAMETERS = {
  type: 'object',
  properties: {
    roundStats: {
      type: 'object',
      properties: {
        meanStructureConsistency: { type: 'number' },
        structuralCollapse: { type: 'boolean' },
        totalCandidates: { type: 'integer' },
        validCandidates: { type: 'integer' },
        meanPairwiseDiversity: { type: 'number' },
        experimentalFeedback: {
          type: 'array',
          description: '可选：归一化实验测量（{candidateId, measurement}），只做有界聚合。',
        },
      },
      additionalProperties: true,
    },
    parent: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        vector: { type: 'array' },
      },
      additionalProperties: true,
    },
    seeds: { type: 'array' },
    sigma: { type: 'number' },
    steps: { type: 'integer' },
  },
  required: ['roundStats'],
  additionalProperties: false,
};

const ROUND_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    evaluator: { type: 'string' },
    stage: { type: 'string' },
    round: { type: 'integer' },
    actions: { type: 'array' },
    weights: { type: 'object' },
    constraints: { type: 'object' },
    experimentalSummary: { type: 'object' },
    nextRoundSeeds: { type: 'array' },
    guidance: { type: 'string' },
  },
  required: ['actions', 'weights', 'constraints', 'round'],
};

/**
 * 注册三个模型可见工具。critic 必须先注册：它是内环控制决策入口，
 * 检索引擎按注册顺序列出可见工具。
 */
function registerTools(ctx, service, state) {
  const names = [];

  ctx.tools.register({
    name: CRITIC_TOOL,
    description:
      '内环 critic：提交当前子步骤的全部候选，宿主内真实执行阈值评价，并返回该子步骤是否需要重执行。'
      + ' 若结果中的 needsReexecution 为 true，必须重执行该子步骤（可先用 resample 工具生成邻域种子），不得直接继续下一子步骤。',
    parameters: CRITIC_PARAMETERS,
    output: {
      schema: CRITIC_OUTPUT_SCHEMA,
      render(_args, value) {
        return textBlocks(value);
      },
    },
    execute(args) {
      const input = isPlainObject(args) ? args : {};
      if (!Array.isArray(input.candidates)) {
        throw new TypeError('candidates must be an array');
      }
      const result = service.critic(input.candidates);
      const round = Number.isInteger(input.round) ? input.round : state.rounds.length;
      const step = Number.isInteger(input.step) ? input.step : 0;
      const value = {
        needsReexecution: result.needsReexecution,
        validCount: result.validCount,
        total: result.total,
        decision: result.needsReexecution ? 'reexecute-substep' : 'continue-substep',
        evaluator: 'rhoagent-dual-loop-feedback',
        stage: 'inner-loop-critic',
        round,
        step,
        validIds: result.validIds.slice(0, 200),
        failedIds: result.failedIds.slice(0, 200),
        reasons: boundedReasons(result.reasons),
        constraints: result.constraints,
        guidance: result.needsReexecution
          ? '有效候选数不足：停止推进，重执行本子步骤的生成（可调用 ' + RESAMPLE_TOOL
            + ' 从高质量父候选生成邻域向量），随后再次提交 critic。'
          : '有效候选数已达标：继续下一子步骤；本轮结束时调用 ' + ROUND_TOOL + ' 汇总统计。',
      };
      return value;
    },
  });
  names.push(CRITIC_TOOL);

  ctx.tools.register({
    name: RESAMPLE_TOOL,
    description:
      '确定性受控噪声重采样：对父候选向量加高斯噪声并按步衰减回拉，返回可复现的邻域变体，'
      + '用于 critic 判定需要重执行时探索新的候选种子。相同 seed 必须得到相同结果。',
    parameters: RESAMPLE_PARAMETERS,
    output: {
      schema: RESAMPLE_OUTPUT_SCHEMA,
      render(_args, value) {
        return textBlocks(value);
      },
    },
    execute(args) {
      const input = isPlainObject(args) ? args : {};
      if (!isPlainObject(input.parent)) {
        throw new TypeError('parent must be a plain object with a vector array');
      }
      const sigma = Number.isFinite(Number(input.sigma)) && Number(input.sigma) >= 0 ? Number(input.sigma) : 0.1;
      const steps = Number.isInteger(input.steps) && input.steps > 0 ? input.steps : 5;
      const seeds = normalizeSeeds(input.seeds);
      const baseSeed = Number.isFinite(Number(input.seed)) ? Number(input.seed) : 1;
      const effectiveSeeds = seeds.length > 0 ? seeds : [baseSeed];
      const variants = effectiveSeeds.map((seed) => service.resample(input.parent, { sigma, steps, seed }));
      return {
        evaluator: 'rhoagent-dual-loop-feedback',
        stage: 'controlled-noise-resample',
        sigma,
        steps,
        variants,
        guidance: '把这些邻域向量作为下一批候选的父向量重新生成，并在提交前再次调用 ' + CRITIC_TOOL + '。',
      };
    },
  });
  names.push(RESAMPLE_TOOL);

  ctx.tools.register({
    name: ROUND_TOOL,
    description:
      '外环 planner：提交本轮统计（结构一致性均值、有效比例、多样性、可选 experimentalFeedback），'
      + '宿主内真实更新权重与约束、记录轮次，并返回下一轮可用的重采样种子。',
    parameters: ROUND_PARAMETERS,
    output: {
      schema: ROUND_OUTPUT_SCHEMA,
      render(_args, value) {
        return textBlocks(value);
      },
    },
    execute(args) {
      const input = isPlainObject(args) ? args : {};
      if (!isPlainObject(input.roundStats)) {
        throw new TypeError('roundStats must be a plain object');
      }
      const update = service.endRound(input.roundStats);
      const round = state.rounds.length;
      const sigma = Number.isFinite(Number(input.sigma)) && Number(input.sigma) >= 0 ? Number(input.sigma) : 0.1;
      const steps = Number.isInteger(input.steps) && input.steps > 0 ? input.steps : 5;
      const seeds = normalizeSeeds(input.seeds);
      const parent = isPlainObject(input.parent) && Array.isArray(input.parent.vector) ? input.parent : null;
      const nextRoundSeeds = parent
        ? (seeds.length > 0 ? seeds : [1, 2, 3]).map((seed) => service.resample(parent, { sigma, steps, seed }))
        : [];
      return {
        evaluator: 'rhoagent-dual-loop-feedback',
        stage: 'outer-loop-planner',
        round,
        actions: update.actions,
        weights: update.weights,
        constraints: update.constraints,
        experimentalSummary: update.experimental,
        nextRoundSeeds,
        guidance: nextRoundSeeds.length > 0
          ? '按更新后的权重/约束生成下一轮候选；可用 nextRoundSeeds 作为父向量，并在每步结束后再次调用 '
            + CRITIC_TOOL + '。'
          : '按更新后的权重/约束生成下一轮候选，并在每步结束后再次调用 ' + CRITIC_TOOL
            + '；如需邻域种子，请提供 parent.vector 或调用 ' + RESAMPLE_TOOL + '。',
      };
    },
  });
  names.push(ROUND_TOOL);

  return names;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('ctx.on is required');
  }
  const state = {
    weights: normalizeWeights(config.weights ?? DEFAULT_WEIGHTS),
    constraints: {
      minStructureConsistency: Number.isFinite(Number(config.constraints?.minStructureConsistency))
        ? clamp01(Number(config.constraints.minStructureConsistency))
        : DEFAULT_CONSTRAINTS.minStructureConsistency,
      minMotifPreservation: Number.isFinite(Number(config.constraints?.minMotifPreservation))
        ? clamp01(Number(config.constraints.minMotifPreservation))
        : DEFAULT_CONSTRAINTS.minMotifPreservation,
      minValidCandidates: Number.isInteger(config.constraints?.minValidCandidates)
        ? config.constraints.minValidCandidates
        : DEFAULT_CONSTRAINTS.minValidCandidates,
    },
    rounds: [],
    events: [],
    toolNames: [],
    lastCritic: null,
    lastPlanner: null,
  };

  /** 最近一次 critic 结果的状态快照：工具与服务共享同一实例。 */
  const service = {
    getWeights() {
      return { ...state.weights };
    },
    getConstraints() {
      return { ...state.constraints };
    },
    score(candidate) {
      return scoreCandidate(candidate, state.weights);
    },
    critic(candidates) {
      const r = criticCheck(candidates, state.constraints);
      state.lastCritic = r;
      return r;
    },
    endRound(roundStats) {
      const upd = plannerUpdate(roundStats, { weights: state.weights, constraints: state.constraints });
      state.weights = upd.weights;
      state.constraints = upd.constraints;
      state.lastPlanner = upd;
      state.rounds.push({ roundStats, update: upd, at: Date.now() });
      return upd;
    },
    resample(candidate, options) {
      return resampleNeighborhood(candidate, options);
    },
    getRounds() {
      return state.rounds.map((r) => ({ ...r }));
    },
    getEventSummary() {
      const counts = {};
      for (const e of state.events) {
        const k = classifyEvent(e).kind;
        counts[k] = (counts[k] ?? 0) + 1;
      }
      return { total: state.events.length, counts };
    },
    getLastCritic() {
      return state.lastCritic;
    },
    getLastPlanner() {
      return state.lastPlanner;
    },
    getToolNames() {
      return [...state.toolNames];
    },
  };

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    state.events.push({ type: event.type, sessionId: session?.id ?? null, at: Date.now() });
    if (state.events.length > 2000) state.events.splice(0, state.events.length - 2000);
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    state.toolNames = registerTools(ctx, service, state);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 620,
      interpolate: false,
      text:
        '评价反馈协议（rhoagent dual-loop）：每个候选子步骤结束前，调用 ' + CRITIC_TOOL
        + ' 提交该子步骤的全部候选；工具结果给出 needsReexecution。若为 true，必须重执行该子步骤'
        + '（可先调用 ' + RESAMPLE_TOOL + ' 从高质量父候选得到邻域种子），重新生成并再次评价；'
        + '若为 false，继续下一子步骤。每轮结束时调用 ' + ROUND_TOOL
        + ' 提交本轮统计，应用返回的权重与约束，并用返回的 nextRoundSeeds 作为下一轮父向量。',
    });
  }
  return service;
}