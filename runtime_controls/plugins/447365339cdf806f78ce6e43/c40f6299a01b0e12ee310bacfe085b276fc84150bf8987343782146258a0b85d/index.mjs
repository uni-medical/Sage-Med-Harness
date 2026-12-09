// LOCKED: false
// LOCKED: false
//
// Co-Scientist Supervisor —— 编排扩展服务（role: orchestration）。
//
// 依据论文 Methods：Supervisor 周期性汇总统计（已生成/待评审假设数、锦标赛进度、
// 各生成策略有效性），据此对各 worker 角色加权采样并分配算力，判定是否到达终止
// 状态，并把完整状态写入 context memory 以支持故障后重启。本模块把这些编排逻辑
// 实现为纯函数 + 一个唯一命名的宿主服务（`coScientistSupervisor`），并通过
// systemPrompt 段把当前调度状态注入真实的 prompt 装配。
//
// 边界声明（不夸大能力）：
// - 这是扩展服务，不替换宿主 Agent 循环 / AgentFactory；原生 agents 创建路径照常使用。
// - worker 队列是“登记台账”（id/role/status），本扩展不内置异步执行器去 dispatcher
//   运行 handler；worker 的实际执行仍由宿主 Agent 循环承担。
// - 不包含任何模型调用、文献检索或实验验证；不构成科学或临床有效性证据。

import { randomUUID } from 'node:crypto';

export const name = 'co-scientist-supervisor';
export const inject = ['systemPrompt'];

export const ROLES = ['generation', 'reflection', 'ranking', 'evolution', 'proximity', 'meta-review'];
const DEFAULT_ELO = 1200;
const DEFAULT_WEIGHTS = {
  generation: 1,
  reflection: 1,
  ranking: 1,
  evolution: 1,
  proximity: 0.5,
  'meta-review': 0.5,
};

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function emptyStats() {
  return {
    hypothesesGenerated: 0,
    hypothesesPendingReview: 0,
    tournamentMatches: 0,
    topRankedCount: 0,
    strategyEffectiveness: {},
  };
}

/** 把来自快照/外部的统计对象规整为完整、合法的统计结构（未知键不会泄漏进状态）。 */
function sanitizeStats(raw) {
  const out = emptyStats();
  if (!raw || typeof raw !== 'object') return out;
  if (Number.isInteger(raw.hypothesesGenerated) && raw.hypothesesGenerated >= 0) {
    out.hypothesesGenerated = raw.hypothesesGenerated;
  }
  if (Number.isInteger(raw.hypothesesPendingReview) && raw.hypothesesPendingReview >= 0) {
    out.hypothesesPendingReview = raw.hypothesesPendingReview;
  }
  if (Number.isInteger(raw.tournamentMatches) && raw.tournamentMatches >= 0) {
    out.tournamentMatches = raw.tournamentMatches;
  }
  if (Number.isInteger(raw.topRankedCount) && raw.topRankedCount >= 0) {
    out.topRankedCount = raw.topRankedCount;
  }
  if (raw.strategyEffectiveness && typeof raw.strategyEffectiveness === 'object') {
    for (const [key, value] of Object.entries(raw.strategyEffectiveness)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out.strategyEffectiveness[key] = value;
      }
    }
  }
  return out;
}

/** Elo 期望胜率。 */
export function expectedScore(ratingA, ratingB) {
  assertFiniteNumber(ratingA, 'ratingA');
  assertFiniteNumber(ratingB, 'ratingB');
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
}

/** 单场 Elo 更新，返回新评分（不修改入参）。score 为 A 的实际得分 0/0.5/1。 */
export function updateElo(ratingA, ratingB, score, k = 32) {
  assertFiniteNumber(ratingA, 'ratingA');
  assertFiniteNumber(ratingB, 'ratingB');
  assertFiniteNumber(score, 'score');
  assertFiniteNumber(k, 'k');
  if (score < 0 || score > 1) throw new RangeError('score must be within [0,1]');
  if (k <= 0) throw new RangeError('k must be positive');
  const exp = expectedScore(ratingA, ratingB);
  return ratingA + k * (score - exp);
}

/** 归一化权重表，非法/缺失角色回退到默认权重。 */
export function normalizeWeights(weights) {
  const out = {};
  for (const role of ROLES) {
    const raw = weights && Object.prototype.hasOwnProperty.call(weights, role) ? weights[role] : DEFAULT_WEIGHTS[role];
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
      throw new TypeError(`weight for ${role} must be a non-negative finite number`);
    }
    out[role] = raw;
  }
  return out;
}

/**
 * 依据统计信息计算有效权重：
 * - 待评审积压提升 reflection 权重
 * - 假设数量不足提升 generation 权重
 * - 锦标赛进度落后提升 ranking 权重
 * - 有高排名假设时提升 evolution 权重
 * 结果做归一化，总和为 1（全零时回退均匀分布）。
 */
export function computeEffectiveWeights(baseWeights, stats) {
  const base = normalizeWeights(baseWeights);
  if (!stats || typeof stats !== 'object') throw new TypeError('stats must be an object');
  const generated = Number.isInteger(stats.hypothesesGenerated) ? stats.hypothesesGenerated : 0;
  const pending = Number.isInteger(stats.hypothesesPendingReview) ? stats.hypothesesPendingReview : 0;
  const matches = Number.isInteger(stats.tournamentMatches) ? stats.tournamentMatches : 0;
  const top = Number.isInteger(stats.topRankedCount) ? stats.topRankedCount : 0;

  const eff = { ...base };
  if (pending > 0) eff.reflection *= 1 + Math.min(pending, 10) / 10;
  if (generated < 4) eff.generation *= 1.5;
  if (generated > 0 && matches < generated) eff.ranking *= 1.25;
  if (top > 0) eff.evolution *= 1.25;

  const total = ROLES.reduce((s, r) => s + eff[r], 0);
  if (total <= 0) {
    const uniform = 1 / ROLES.length;
    for (const r of ROLES) eff[r] = uniform;
    return eff;
  }
  for (const r of ROLES) eff[r] = eff[r] / total;
  return eff;
}

/** 确定性加权采样：u ∈ [0,1) 由调用方提供，便于测试。 */
export function pickWeighted(weights, u) {
  const norm = normalizeWeights(weights);
  assertFiniteNumber(u, 'u');
  if (u < 0 || u >= 1) throw new RangeError('u must be within [0,1)');
  const total = ROLES.reduce((s, r) => s + norm[r], 0);
  if (total <= 0) throw new RangeError('weights sum must be positive');
  let acc = 0;
  const target = u * total;
  for (const r of ROLES) {
    acc += norm[r];
    if (target < acc) return r;
  }
  return ROLES[ROLES.length - 1];
}

/**
 * 终止判定：达到最大轮次，或达到目标假设数且没有待评审积压。
 * rounds 与统计同属 Supervisor 状态，调用方必须传入真实轮次（服务内由 termination()
 * 合并 state.rounds 后传入），否则 max-rounds 分支不可达。
 */
export function shouldTerminate(stats, limits) {
  if (!stats || typeof stats !== 'object') throw new TypeError('stats must be an object');
  if (!limits || typeof limits !== 'object') throw new TypeError('limits must be an object');
  const maxRounds = limits.maxRounds;
  const targetHypotheses = limits.targetHypotheses;
  assertNonNegativeInt(maxRounds, 'limits.maxRounds');
  assertNonNegativeInt(targetHypotheses, 'limits.targetHypotheses');
  const rounds = Number.isInteger(stats.rounds) ? stats.rounds : 0;
  const generated = Number.isInteger(stats.hypothesesGenerated) ? stats.hypothesesGenerated : 0;
  const pending = Number.isInteger(stats.hypothesesPendingReview) ? stats.hypothesesPendingReview : 0;
  if (rounds >= maxRounds) return { terminate: true, reason: 'max-rounds' };
  if (generated >= targetHypotheses && pending === 0) {
    return { terminate: true, reason: 'target-reached' };
  }
  return { terminate: false, reason: null };
}

/** 快照序列化/反序列化，用于故障后重启。rounds 是快照的一部分。 */
export function serializeSnapshot(state) {
  if (!state || typeof state !== 'object') throw new TypeError('state must be an object');
  return JSON.stringify({
    version: 1,
    rounds: state.rounds,
    stats: state.stats,
    ratings: state.ratings,
    queue: state.queue,
  });
}

export function deserializeSnapshot(text) {
  if (typeof text !== 'string') throw new TypeError('snapshot must be a string');
  const parsed = JSON.parse(text);
  if (!parsed || parsed.version !== 1) throw new Error('unsupported snapshot version');
  return {
    rounds: Number.isInteger(parsed.rounds) && parsed.rounds >= 0 ? parsed.rounds : 0,
    stats: parsed.stats && typeof parsed.stats === 'object' ? parsed.stats : {},
    ratings: parsed.ratings && typeof parsed.ratings === 'object' ? parsed.ratings : {},
    queue: Array.isArray(parsed.queue) ? parsed.queue : [],
  };
}

function createSupervisor(config = {}) {
  const limits = {
    maxRounds: Number.isInteger(config.maxRounds) ? config.maxRounds : 20,
    targetHypotheses: Number.isInteger(config.targetHypotheses) ? config.targetHypotheses : 10,
  };
  const baseWeights = normalizeWeights(config.weights);
  const state = {
    rounds: 0,
    stats: emptyStats(),
    ratings: {},
    queue: [],
  };

  function snapshot() {
    return serializeSnapshot(state);
  }

  function restore(text) {
    const restored = deserializeSnapshot(text);
    state.rounds = restored.rounds;
    state.stats = sanitizeStats(restored.stats);
    state.ratings = { ...restored.ratings };
    state.queue = restored.queue.map((entry) => ({ ...entry }));
    return snapshot();
  }

  /**
   * 登记一个待执行 worker 条目（id/role/status）。仅做登记与校验：
   * 本扩展不内置异步执行器，handler 只用于确认调用方具备可执行单元，
   * 不会被持久化（快照中不包含函数），也不会被这里调度执行。
   */
  function registerWorker(role, handler) {
    if (!ROLES.includes(role)) throw new RangeError(`unknown worker role: ${role}`);
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    const entry = { id: randomUUID(), role, status: 'idle' };
    state.queue.push(entry);
    return entry.id;
  }

  function recordHypothesis(strategy) {
    state.stats.hypothesesGenerated += 1;
    state.stats.hypothesesPendingReview += 1;
    if (typeof strategy === 'string' && strategy.length > 0) {
      const cur = state.stats.strategyEffectiveness[strategy] || 0;
      state.stats.strategyEffectiveness[strategy] = cur + 1;
    }
  }

  function recordReview() {
    if (state.stats.hypothesesPendingReview > 0) state.stats.hypothesesPendingReview -= 1;
  }

  function recordMatch(winnerId, loserId) {
    state.stats.tournamentMatches += 1;
    const a = state.ratings[winnerId] ?? DEFAULT_ELO;
    const b = state.ratings[loserId] ?? DEFAULT_ELO;
    state.ratings[winnerId] = updateElo(a, b, 1);
    state.ratings[loserId] = updateElo(b, a, 0);
  }

  function setTopRanked(count) {
    assertNonNegativeInt(count, 'count');
    state.stats.topRankedCount = count;
  }

  function effectiveWeights() {
    return computeEffectiveWeights(baseWeights, state.stats);
  }

  function nextRole(u) {
    return pickWeighted(effectiveWeights(), u);
  }

  function advanceRound() {
    state.rounds += 1;
    return state.rounds;
  }

  /** 终止判定：把真实轮次与统计合并后交给纯函数，保证与 summary() 一致。 */
  function termination() {
    return shouldTerminate({ ...state.stats, rounds: state.rounds }, limits);
  }

  function summary() {
    const eff = effectiveWeights();
    const parts = [
      `rounds=${state.rounds}/${limits.maxRounds}`,
      `generated=${state.stats.hypothesesGenerated}`,
      `pendingReview=${state.stats.hypothesesPendingReview}`,
      `matches=${state.stats.tournamentMatches}`,
      `topRanked=${state.stats.topRankedCount}`,
    ];
    const weights = ROLES.map((r) => `${r}:${eff[r].toFixed(3)}`).join(',');
    return `[co-scientist-supervisor] ${parts.join(' ')} weights={${weights}}`;
  }

  return {
    roles: ROLES.slice(),
    limits: { ...limits },
    registerWorker,
    recordHypothesis,
    recordReview,
    recordMatch,
    setTopRanked,
    nextRole,
    advanceRound,
    termination,
    summary,
    snapshot,
    restore,
    getStats: () => ({ ...state.stats, strategyEffectiveness: { ...state.stats.strategyEffectiveness } }),
    getRatings: () => ({ ...state.ratings }),
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const supervisor = createSupervisor(config);
  ctx.provide('coScientistSupervisor', supervisor);
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'co-scientist-supervisor-state',
      order: 900,
      text: () => supervisor.summary(),
    });
  }
  return supervisor;
}