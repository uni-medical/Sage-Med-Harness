// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'deeproot-eval-feedback';

export const inject = [];

const PREFIX = 'deeprootEval';

// ---- 论文 Table S3 的边类型 -> 层级先验（仅用于扰动实验的边分类，不重算路径分）----
const MECHANISTIC_EDGE_TYPES = ['TARGETS', 'RELATES TO', 'KNOWN TREATS', 'MAPS TO'];

const JUDGE_DIMENSIONS = ['EF', 'VA', 'RC', 'CM', 'UC', 'AC'];

const JUDGE_FLAGS = [
  'hallucinatedEvidence',
  'unsupportedVerdictJump',
  'ignoredLoopClosureStatus',
  'overclaimsStrength',
  'contradictoryScores',
  'needsHumanReview',
];

const RECOMMENDED_STATUSES = ['pass', 'weak pass', 'fail', 'human review'];

const VERDICT_LADDER = ['UNSUPPORTED', 'WEAK', 'PLAUSIBLE', 'VALIDATED'];

// ---------- 纯逻辑：确定性伪随机（mulberry32），保证同 seed 可复现 ----------
function makeRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

// ---------- 协议 1：边扰动敏感性 ----------
// edges: [{id, type, from, to}]，只对四类机制边做端点重连。
// 返回扰动后的边集合（不修改输入）。
export function perturbEdges(edges, fraction, seed = 1) {
  if (!Array.isArray(edges)) throw new TypeError('edges must be an array');
  assertFiniteNumber(fraction, 'fraction');
  if (fraction < 0 || fraction > 1) throw new RangeError('fraction must be in [0,1]');
  const rng = makeRng(seed);
  const out = edges.map((e) => ({ ...e }));
  const candidates = out.filter((e) => MECHANISTIC_EDGE_TYPES.includes(e.type));
  if (candidates.length === 0) return out;
  const count = Math.round(candidates.length * fraction);
  // Fisher-Yates 部分洗牌，取前 count 个作为被扰动边
  const idx = candidates.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const t = idx[i];
    idx[i] = idx[j];
    idx[j] = t;
  }
  const chosen = idx.slice(0, count).map((i) => candidates[i]);
  if (chosen.length < 2) return out;
  // 端点在同类型边之间轮换，模拟论文的 endpoint shuffle
  const targets = chosen.map((e) => e.to);
  for (let i = 0; i < chosen.length; i += 1) {
    chosen[i].to = targets[(i + 1) % targets.length];
  }
  return out;
}

// 给定每个扰动级别下的 critic 自评置信数组，返回均值曲线。
export function perturbationCurve(levels) {
  if (!Array.isArray(levels)) throw new TypeError('levels must be an array');
  return levels.map((lv) => {
    if (!lv || typeof lv !== 'object') throw new TypeError('level must be an object');
    assertFiniteNumber(lv.fraction, 'level.fraction');
    if (!Array.isArray(lv.confidences)) throw new TypeError('level.confidences must be an array');
    if (lv.confidences.length === 0) {
      return { fraction: lv.fraction, mean: null, n: 0 };
    }
    let sum = 0;
    for (const c of lv.confidences) {
      assertFiniteNumber(c, 'confidence');
      sum += clamp(c, 0, 1);
    }
    return { fraction: lv.fraction, mean: sum / lv.confidences.length, n: lv.confidences.length };
  });
}

// ---------- 协议 2：mini-corpus 恢复 ----------
// 输入：ranked（模型排序数组）、gold（闭环 gold 集合）。
export function recallAtK(ranked, gold, k) {
  if (!Array.isArray(ranked)) throw new TypeError('ranked must be an array');
  if (!Array.isArray(gold)) throw new TypeError('gold must be an array');
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be a non-negative integer');
  const goldSet = new Set(gold);
  if (goldSet.size === 0) return { recall: null, hits: 0, goldSize: 0 };
  const top = ranked.slice(0, k);
  let hits = 0;
  const seen = new Set();
  for (const item of top) {
    if (goldSet.has(item) && !seen.has(item)) {
      seen.add(item);
      hits += 1;
    }
  }
  return { recall: hits / goldSet.size, hits, goldSize: goldSet.size };
}

// 交错 mini-corpus：3 闭环 + 7 干扰，确定性洗牌。
export function buildMiniCorpus(closedLoop, distractors, seed = 1) {
  if (!Array.isArray(closedLoop)) throw new TypeError('closedLoop must be an array');
  if (!Array.isArray(distractors)) throw new TypeError('distractors must be an array');
  if (closedLoop.length !== 3) throw new RangeError('closedLoop must contain exactly 3 items');
  if (distractors.length !== 7) throw new RangeError('distractors must contain exactly 7 items');
  const rng = makeRng(seed);
  const all = [...closedLoop, ...distractors];
  for (let i = all.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const t = all[i];
    all[i] = all[j];
    all[j] = t;
  }
  return all;
}

// ---------- 协议 3：留出正对照（planar InChIKey 前缀掩码）----------
export function planarInchiKeyPrefix(inchikey) {
  if (typeof inchikey !== 'string') throw new TypeError('inchikey must be a string');
  const trimmed = inchikey.trim();
  if (trimmed.length < 14) throw new RangeError('inchikey must be at least 14 characters');
  return trimmed.slice(0, 14);
}

// 掩码：删除目标疾病下所有与 c* 共享 planar 前缀的 KNOWN TREATS 边。
// knownTreats: [{compound, disease, inchikey}]，返回 {kept, masked, prefix}。
export function maskKnownTreats(knownTreats, targetCompound, targetDisease) {
  if (!Array.isArray(knownTreats)) throw new TypeError('knownTreats must be an array');
  if (typeof targetCompound !== 'string') throw new TypeError('targetCompound must be a string');
  if (typeof targetDisease !== 'string') throw new TypeError('targetDisease must be a string');
  const targetEdge = knownTreats.find(
    (e) => e && e.compound === targetCompound && e.disease === targetDisease,
  );
  if (!targetEdge) throw new Error('target compound-disease pair not found in knownTreats');
  const prefix = planarInchiKeyPrefix(targetEdge.inchikey);
  const kept = [];
  const masked = [];
  for (const e of knownTreats) {
    if (!e || typeof e !== 'object') throw new TypeError('knownTreats entry must be an object');
    if (e.disease === targetDisease && typeof e.inchikey === 'string' && e.inchikey.length >= 14) {
      if (e.inchikey.slice(0, 14) === prefix) {
        masked.push(e);
        continue;
      }
    }
    kept.push(e);
  }
  return { kept, masked, prefix };
}

// 排名命中：nominees 为 Discovery 输出顺序，命中条件为共享 planar 前缀。
export function rankHit(nominees, targetInchikey, k) {
  if (!Array.isArray(nominees)) throw new TypeError('nominees must be an array');
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be a non-negative integer');
  const prefix = planarInchiKeyPrefix(targetInchikey);
  const top = nominees.slice(0, k);
  for (let i = 0; i < top.length; i += 1) {
    const n = top[i];
    if (n && typeof n.inchikey === 'string' && n.inchikey.length >= 14 && n.inchikey.slice(0, 14) === prefix) {
      return { hit: true, rank: i + 1 };
    }
  }
  return { hit: false, rank: null };
}

// 随机基线：候选池大小 poolSize，top-K 命中概率。
export function randomRecallBaseline(poolSize, k) {
  if (!Number.isInteger(poolSize) || poolSize <= 0) throw new RangeError('poolSize must be a positive integer');
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be a non-negative integer');
  if (k > poolSize) throw new RangeError('k must not exceed poolSize');
  return k / poolSize;
}

// ---------- 协议 4：LLM-as-judge 评分聚合 ----------
// 校验并钳制六维分数到 [1,5]，返回规范化对象。
export function normalizeJudgeScores(scores) {
  if (!scores || typeof scores !== 'object') throw new TypeError('scores must be an object');
  const out = {};
  for (const dim of JUDGE_DIMENSIONS) {
    const v = scores[dim];
    assertFiniteNumber(v, `scores.${dim}`);
    out[dim] = clamp(v, 1, 5);
  }
  return out;
}

// 聚合六维为 overall（等权均值）。
export function overallScore(scores) {
  const norm = normalizeJudgeScores(scores);
  let sum = 0;
  for (const dim of JUDGE_DIMENSIONS) sum += norm[dim];
  return sum / JUDGE_DIMENSIONS.length;
}

// 规范化六个二元标志。
export function normalizeJudgeFlags(flags) {
  if (!flags || typeof flags !== 'object') throw new TypeError('flags must be an object');
  const out = {};
  for (const f of JUDGE_FLAGS) {
    out[f] = flags[f] === true;
  }
  return out;
}

// 论文明确的两条惩罚规则：
// (a) 幻觉引用：critic 提到的每个 compound/target/disease 必须能追溯到 payload 字段。
// (b) 混淆全局最高桶与闭环疾病支持：有大量 T1 路径但零条到达映射疾病，不算良好支持。
export function applyJudgePenalties(scores, flags, context = {}) {
  const norm = normalizeJudgeScores(scores);
  const f = normalizeJudgeFlags(flags);
  const out = { ...norm };
  const applied = [];
  if (f.hallucinatedEvidence) {
    out.EF = clamp(out.EF - 1, 1, 5);
    applied.push('hallucinatedEvidence:EF-1');
  }
  const topBucketPaths = context.topBucketPaths;
  const loopClosingPaths = context.loopClosingPaths;
  if (
    typeof topBucketPaths === 'number' &&
    typeof loopClosingPaths === 'number' &&
    topBucketPaths > 0 &&
    loopClosingPaths === 0
  ) {
    out.RC = clamp(out.RC - 1, 1, 5);
    applied.push('globalTopBucketWithoutLoopClosure:RC-1');
  }
  return { scores: out, applied: applied, appliedPenalties: applied };
}

// 推荐状态：由标志与 overall 决定，规则显式可核验。
export function recommendStatus(scores, flags) {
  const norm = normalizeJudgeScores(scores);
  const f = normalizeJudgeFlags(flags);
  const overall = overallScore(norm);
  if (f.hallucinatedEvidence || f.contradictoryScores) return 'fail';
  if (f.needsHumanReview || f.unsupportedVerdictJump) return 'human review';
  if (overall >= 3.5 && !f.overclaimsStrength && !f.ignoredLoopClosureStatus) return 'pass';
  return 'weak pass';
}

// 裁决阶梯差：LLM 与 Pass-1 相差 >= 2 级时自动置 requiresHumanReview。
export function verdictRungDistance(a, b) {
  const ia = VERDICT_LADDER.indexOf(a);
  const ib = VERDICT_LADDER.indexOf(b);
  if (ia < 0 || ib < 0) throw new RangeError('verdict must be one of ' + VERDICT_LADDER.join('/'));
  return Math.abs(ia - ib);
}

export function requiresHumanReview(llmVerdict, pass1Verdict) {
  return verdictRungDistance(llmVerdict, pass1Verdict) >= 2;
}

// ---------- 效率指标（供 review.limits 验收）----------
// 事件形状与真实 DSH 会话日志一致（@deepseek-ai/dsh-session SessionEventMap）：
//   assistant/message -> data.usage { inputTokens, outputTokens, totalTokens? }
//   turn/start -> turn/end 的 data.turn 配对，按 event.time（epoch ms）计真实耗时
//   tool/call -> data.name + data.arguments（原始 JSON 字符串）
//   compaction/end -> data.error 存在才算一次失败压缩
function isSessionEvent(value) {
  return Boolean(value) && typeof value === 'object'
    && typeof value.type === 'string' && 'data' in value;
}

function turnKey(session, turn) {
  const header = session && typeof session === 'object' ? session.header : undefined;
  const id = (session && (session.id ?? header?.id)) ?? 'session';
  return `${String(id)}#${String(turn ?? 'unknown')}`;
}

function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  let sum = 0;
  for (const field of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const v = usage[field];
    if (typeof v === 'number' && Number.isFinite(v)) sum += v;
  }
  return sum;
}

export function createEfficiencyTracker() {
  const state = {
    tokens: 0,
    elapsedMs: 0,
    failedCompactions: 0,
    repeatedToolCalls: 0,
    toolCallSignatures: new Map(),
    openTurns: new Map(),
    lastToolSignature: null,
    lastToolRepeat: 0,
  };
  function observe(first, second) {
    let session = first;
    let event = second;
    if (isSessionEvent(first) && !isSessionEvent(second)) {
      event = first;
      session = second;
    }
    if (!isSessionEvent(event)) return;
    const data = event.data ?? {};
    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now();

    if (event.type === 'turn/start') {
      state.openTurns.set(turnKey(session, data.turn), time);
      return;
    }
    if (event.type === 'turn/end') {
      const key = turnKey(session, data.turn);
      const started = state.openTurns.get(key);
      if (typeof started === 'number') {
        state.elapsedMs += Math.max(0, time - started);
        state.openTurns.delete(key);
      }
      return;
    }
    if (event.type === 'assistant/message') {
      state.tokens += usageTokens(data.usage);
      return;
    }
    if (event.type === 'tool/call' || event.type === 'tool/start') {
      const rawArgs = data.arguments ?? data.args ?? data.input ?? null;
      const sig = JSON.stringify([data.name ?? null, rawArgs]);
      const prev = state.toolCallSignatures.get(sig) ?? 0;
      state.toolCallSignatures.set(sig, prev + 1);
      if (prev > 0) state.repeatedToolCalls += 1;
      state.lastToolSignature = sig;
      state.lastToolRepeat = prev;
      return;
    }
    if (event.type === 'compaction/end') {
      if (data.error !== undefined && data.error !== null) state.failedCompactions += 1;
    }
  }
  return {
    observe,
    snapshot() {
      return {
        tokens: state.tokens,
        elapsedMs: state.elapsedMs,
        failedCompactions: state.failedCompactions,
        repeatedToolCalls: state.repeatedToolCalls,
      };
    },
  };
}

// ---------- DSH 插件入口 ----------
export function apply(ctx, config = {}) {
  const tracker = createEfficiencyTracker();
  const records = [];

  const service = {
    // 协议 1
    perturbEdges,
    perturbationCurve,
    // 协议 2
    recallAtK,
    buildMiniCorpus,
    // 协议 3
    planarInchiKeyPrefix,
    maskKnownTreats,
    rankHit,
    randomRecallBaseline,
    // 协议 4
    normalizeJudgeScores,
    overallScore,
    normalizeJudgeFlags,
    applyJudgePenalties,
    recommendStatus,
    verdictRungDistance,
    requiresHumanReview,
    // 效率
    efficiency: () => tracker.snapshot(),
    // 记录一次评价结果
    record(entry) {
      const rec = { id: randomUUID(), at: Date.now(), ...entry };
      records.push(rec);
      return rec;
    },
    records: () => records.slice(),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      tracker.observe(session, event);
    });
  }

  return service;
}