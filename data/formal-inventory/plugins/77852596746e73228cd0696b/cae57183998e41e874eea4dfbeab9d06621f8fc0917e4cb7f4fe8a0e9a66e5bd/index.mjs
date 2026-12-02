// LOCKED: false
// LOCKED: false
/**
 * MedSkillAudit 评价反馈闭环机制（evaluationFeedback）。
 *
 * 论文依据（MedSkillAudit: A Domain-Specific Audit Framework for Medical
 * Research Agent Skills）：
 * - §2.5 共识分 = 各评审 0–100 分算术平均；单个评审缺分时用其余评审（S010=59.6）。
 * - §2.5 共识处置按固定档位门控（PR>=85 / LR 75-84 / BO 60-74 / Reject<60）；
 *   一档分歧取更接近分数加权均值者，等距或更大分歧取更保守（更低发布档）。
 * - §2.5 共识高风险：Y/Y -> Y，N/N -> N，其余 -> Unclear。
 * - §2.6 ICC(2,1)（双向随机效应、单次测量、绝对一致性）、线性加权 Cohen's κ、
 *   平均偏差与绝对分差 SD、双侧 Wilcoxon 符号秩、Bland-Altman（bias ± 1.96·SD），
 *   并按类别分层计算 ICC/κ（论文 Academic Writing 类别为负 ICC，提示构念相反）。
 * - §2.6 五条预设优化标记：共识 Reject；Beta Only 且分<65；需裁决；
 *   系统-共识档位差>=2；高风险为 Y 或 Unclear（论文 75 例中 56 例被标记）。
 * - §2.3/§4.5 审计报告携带逐维分数缺口，作为定向修订输入。
 *
 * 接入形态：原生 Agent 循环的扩展（extension），不是替换。
 * - `inject: ['loader']`：通过宿主公开 Loader 读取宿主同一份 @deepseek-ai/dsh-session。
 * - `ctx.provide('medSkillAuditEvaluation', service)` 暴露评价服务（evaluate/history/latest）。
 * - `ctx.on('session/event')` 观察宿主真实会话事件；审计输入以原生
 *   SDK `appendPluginRecord(session, 'plugin:med-skill-audit/evaluate', {items})`
 *   提交。插件在监听器之外（queueMicrotask，避开 append 发布重入）用
 *   `appendPluginRecord` 写回 `plugin:med-skill-audit/report` 记录，
 *   由 SDK 标注 ignorable，可重放、可忽略，由 pluginRecordOf 读回。
 * - 本插件不拥有 turn/step/request 生命周期，不替换 AgentFactory，也不驱动模型或工具。
 *
 * 所有统计都是纯函数，可脱离宿主独立断言。
 */

export const name = 'med-skill-audit-evaluation';
/** loader 用于 await ctx.loader.import('@deepseek-ai/dsh-session')。 */
export const inject = ['loader'];

export const SERVICE_KEY = 'medSkillAuditEvaluation';
/** 审计输入记录类型（宿主/SDK 写入，插件监听）。 */
export const AUDIT_INPUT_TYPE = 'plugin:med-skill-audit/evaluate';
/** 审计结果记录类型（插件写回，SDK 标注 ignorable）。 */
export const AUDIT_RECORD_TYPE = 'plugin:med-skill-audit/report';
const PLUGIN_RECORD_PREFIX = 'plugin:med-skill-audit/';

// ---------------------------------------------------------------------------
// 常量与纯逻辑
// ---------------------------------------------------------------------------

export const DISPOSITIONS = ['Production Ready', 'Limited Release', 'Beta Only', 'Reject'];
const DISPOSITION_RANK = new Map(DISPOSITIONS.map((d, i) => [d, i]));

export const DEFAULT_THRESHOLDS = Object.freeze({
  productionReady: 85,
  limitedRelease: 75,
  betaOnly: 60,
  betaOnlyLowScore: 65,
  rankGapFlag: 2,
});

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertScore(value, label) {
  assertFiniteNumber(value, label);
  if (value < 0 || value > 100) {
    throw new RangeError(`${label} must be within [0, 100]`);
  }
}

function assertDisposition(value, label) {
  if (!DISPOSITION_RANK.has(value)) {
    throw new RangeError(`${label} must be one of ${DISPOSITIONS.join(', ')}`);
  }
}

function assertHighRisk(value, label) {
  if (value !== 'Y' && value !== 'N' && value !== 'Unclear') {
    throw new RangeError(`${label} must be 'Y', 'N' or 'Unclear'`);
  }
}

/** 分数 -> 处置档位（不含 veto 覆盖）。 */
export function dispositionForScore(score, thresholds = DEFAULT_THRESHOLDS) {
  assertScore(score, 'score');
  if (score >= thresholds.productionReady) return 'Production Ready';
  if (score >= thresholds.limitedRelease) return 'Limited Release';
  if (score >= thresholds.betaOnly) return 'Beta Only';
  return 'Reject';
}

/** 档位序号，越小越保守（Reject=3 最保守）。 */
export function dispositionRank(disposition) {
  assertDisposition(disposition, 'disposition');
  return DISPOSITION_RANK.get(disposition);
}

/** 更保守的档位（序号更大）。 */
export function moreConservative(a, b) {
  return dispositionRank(a) >= dispositionRank(b) ? a : b;
}

/**
 * 共识分：算术平均。允许单个评审缺分（如 S010 情形），此时用其余评审均值。
 * @param {Array<{score: number|null}>} reviews
 */
export function consensusScore(reviews) {
  if (!Array.isArray(reviews) || reviews.length === 0) {
    throw new TypeError('reviews must be a non-empty array');
  }
  const scores = [];
  for (let i = 0; i < reviews.length; i += 1) {
    const r = reviews[i];
    if (r == null || typeof r !== 'object') throw new TypeError(`reviews[${i}] must be an object`);
    if (r.score == null) continue;
    assertScore(r.score, `reviews[${i}].score`);
    scores.push(r.score);
  }
  if (scores.length === 0) throw new RangeError('at least one review must carry a numeric score');
  const sum = scores.reduce((a, b) => a + b, 0);
  return sum / scores.length;
}

/**
 * 共识处置裁决：
 *  - 全部一致 -> 该档
 *  - 一档分歧 -> 取更接近分数加权均值（即共识分）对应档位者；若等距则取更保守档
 *  - 更大分歧 -> 取更保守档
 *  - 任一评审缺处置 -> 用其余评审；若仍分歧按上述规则
 */
export function consensusDisposition(reviews, thresholds = DEFAULT_THRESHOLDS) {
  if (!Array.isArray(reviews) || reviews.length === 0) {
    throw new TypeError('reviews must be a non-empty array');
  }
  const present = [];
  for (let i = 0; i < reviews.length; i += 1) {
    const r = reviews[i];
    if (r == null || typeof r !== 'object') throw new TypeError(`reviews[${i}] must be an object`);
    if (r.disposition == null) continue;
    assertDisposition(r.disposition, `reviews[${i}].disposition`);
    present.push(r.disposition);
  }
  if (present.length === 0) throw new RangeError('at least one review must carry a disposition');
  const unique = [...new Set(present)];
  if (unique.length === 1) return unique[0];

  const ranks = unique.map(dispositionRank);
  const spread = Math.max(...ranks) - Math.min(...ranks);
  if (spread > 1) {
    return unique.reduce((acc, d) => moreConservative(acc, d));
  }

  // 一档分歧：比较各档位与共识分的距离
  const mean = consensusScore(reviews);
  let best = null;
  let bestDist = Infinity;
  for (const d of unique) {
    const anchor = dispositionAnchor(d, thresholds);
    const dist = Math.abs(anchor - mean);
    if (dist < bestDist - 1e-9) {
      best = d;
      bestDist = dist;
    } else if (Math.abs(dist - bestDist) <= 1e-9) {
      best = moreConservative(best, d);
    }
  }
  return best;
}

/** 档位代表分（用于一档分歧裁决）。 */
export function dispositionAnchor(disposition, thresholds = DEFAULT_THRESHOLDS) {
  assertDisposition(disposition, 'disposition');
  switch (disposition) {
    case 'Production Ready': return (thresholds.productionReady + 100) / 2;
    case 'Limited Release': return (thresholds.limitedRelease + thresholds.productionReady) / 2;
    case 'Beta Only': return (thresholds.betaOnly + thresholds.limitedRelease) / 2;
    case 'Reject': return thresholds.betaOnly / 2;
    default: throw new RangeError('unreachable');
  }
}

/** 共识高风险标记：全 Y -> Y，全 N -> N，否则 Unclear。 */
export function consensusHighRisk(reviews) {
  if (!Array.isArray(reviews) || reviews.length === 0) {
    throw new TypeError('reviews must be a non-empty array');
  }
  const flags = [];
  for (let i = 0; i < reviews.length; i += 1) {
    const r = reviews[i];
    if (r == null || typeof r !== 'object') throw new TypeError(`reviews[${i}] must be an object`);
    if (r.highRisk == null) continue;
    assertHighRisk(r.highRisk, `reviews[${i}].highRisk`);
    flags.push(r.highRisk);
  }
  if (flags.length === 0) return 'Unclear';
  if (flags.every((f) => f === 'Y')) return 'Y';
  if (flags.every((f) => f === 'N')) return 'N';
  return 'Unclear';
}

/** 是否需要裁决（评审处置不一致）。 */
export function adjudicationRequired(reviews) {
  const present = reviews
    .map((r) => (r && r.disposition != null ? r.disposition : null))
    .filter((d) => d != null);
  if (present.length < 2) return false;
  return new Set(present).size > 1;
}

/**
 * 逐维分数缺口：system - consensus，作为定向修订输入写入审计报告。
 * 输入契约：item.dimensionScores = { [dimension]: { system, consensus } }。
 */
export function dimensionGaps(item) {
  if (item == null || typeof item !== 'object') throw new TypeError('item must be an object');
  const raw = item.dimensionScores;
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('item.dimensionScores must be an object');
  const gaps = {};
  for (const [dimension, value] of Object.entries(raw)) {
    if (value == null || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError(`item.dimensionScores.${dimension} must be an object`);
    }
    assertScore(value.system, `item.dimensionScores.${dimension}.system`);
    assertScore(value.consensus, `item.dimensionScores.${dimension}.consensus`);
    gaps[dimension] = value.system - value.consensus;
  }
  return gaps;
}

/**
 * 汇总单个被审对象的共识结果。
 * @param {{id: string, category?: string, reviews: Array<{score?: number|null, disposition?: string|null, highRisk?: string|null}>}} item
 */
export function summarizeItem(item, thresholds = DEFAULT_THRESHOLDS) {
  if (item == null || typeof item !== 'object') throw new TypeError('item must be an object');
  if (typeof item.id !== 'string' || item.id.length === 0) throw new TypeError('item.id must be a non-empty string');
  if (!Array.isArray(item.reviews) || item.reviews.length === 0) throw new TypeError('item.reviews must be a non-empty array');
  const score = consensusScore(item.reviews);
  const disposition = consensusDisposition(item.reviews, thresholds);
  const highRisk = consensusHighRisk(item.reviews);
  const adjudication = adjudicationRequired(item.reviews);
  return {
    id: item.id,
    category: item.category ?? null,
    consensusScore: score,
    consensusDisposition: disposition,
    consensusHighRisk: highRisk,
    adjudicationRequired: adjudication,
    reviewCount: item.reviews.length,
    dimensionGaps: dimensionGaps(item),
  };
}

// ---------------------------------------------------------------------------
// 统计量
// ---------------------------------------------------------------------------

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function variance(values, ddof = 1) {
  const m = mean(values);
  const ss = values.reduce((a, b) => a + (b - m) ** 2, 0);
  return ss / (values.length - ddof);
}

/**
 * ICC(2,1)：双向随机效应、单次测量、绝对一致性。
 * 输入为 n 个对象 × k 个评分者的矩阵（行=对象，列=评分者）。
 * 公式：ICC = (MSR - MSE) / (MSR + (k-1)*MSE + k*(MSC - MSE)/n)
 * 其中 MSR=对象间均方，MSC=评分者间均方，MSE=残差均方。
 */
export function icc21(matrix) {
  if (!Array.isArray(matrix) || matrix.length < 2) {
    throw new TypeError('matrix must contain at least 2 rows');
  }
  const n = matrix.length;
  const k = matrix[0].length;
  if (k < 2) throw new TypeError('matrix must contain at least 2 columns');
  for (let i = 0; i < n; i += 1) {
    if (!Array.isArray(matrix[i]) || matrix[i].length !== k) {
      throw new TypeError('matrix must be rectangular');
    }
    for (let j = 0; j < k; j += 1) assertFiniteNumber(matrix[i][j], `matrix[${i}][${j}]`);
  }
  const grand = mean(matrix.flat());
  const rowMeans = matrix.map((row) => mean(row));
  const colMeans = [];
  for (let j = 0; j < k; j += 1) {
    let s = 0;
    for (let i = 0; i < n; i += 1) s += matrix[i][j];
    colMeans.push(s / n);
  }
  let ssRows = 0;
  for (let i = 0; i < n; i += 1) ssRows += k * (rowMeans[i] - grand) ** 2;
  let ssCols = 0;
  for (let j = 0; j < k; j += 1) ssCols += n * (colMeans[j] - grand) ** 2;
  let ssTotal = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < k; j += 1) ssTotal += (matrix[i][j] - grand) ** 2;
  }
  const ssErr = ssTotal - ssRows - ssCols;
  const dfRows = n - 1;
  const dfCols = k - 1;
  const dfErr = dfRows * dfCols;
  const msRows = ssRows / dfRows;
  const msCols = ssCols / dfCols;
  const msErr = dfErr > 0 ? ssErr / dfErr : 0;
  const denom = msRows + (k - 1) * msErr + (k * (msCols - msErr)) / n;
  if (denom === 0) return 0;
  return (msRows - msErr) / denom;
}

/** 线性加权 Cohen's κ（有序四档）。 */
export function weightedKappa(raterA, raterB, categories = DISPOSITIONS) {
  if (!Array.isArray(raterA) || !Array.isArray(raterB)) throw new TypeError('raters must be arrays');
  if (raterA.length !== raterB.length) throw new RangeError('raters must have equal length');
  if (raterA.length === 0) throw new RangeError('raters must be non-empty');
  const idx = new Map(categories.map((c, i) => [c, i]));
  const k = categories.length;
  const n = raterA.length;
  const observed = Array.from({ length: k }, () => new Array(k).fill(0));
  for (let i = 0; i < n; i += 1) {
    const a = idx.get(raterA[i]);
    const b = idx.get(raterB[i]);
    if (a == null) throw new RangeError(`unknown category in raterA: ${raterA[i]}`);
    if (b == null) throw new RangeError(`unknown category in raterB: ${raterB[i]}`);
    observed[a][b] += 1;
  }
  const rowSums = observed.map((row) => row.reduce((x, y) => x + y, 0));
  const colSums = [];
  for (let j = 0; j < k; j += 1) {
    let s = 0;
    for (let i = 0; i < k; i += 1) s += observed[i][j];
    colSums.push(s);
  }
  const weight = (i, j) => 1 - Math.abs(i - j) / (k - 1);
  let po = 0;
  let pe = 0;
  for (let i = 0; i < k; i += 1) {
    for (let j = 0; j < k; j += 1) {
      const w = weight(i, j);
      po += w * (observed[i][j] / n);
      pe += w * ((rowSums[i] / n) * (colSums[j] / n));
    }
  }
  // 单一类别退化：po = pe = 1，一致性无定义，按完全一致处理（保持 API 稳定）。
  if (pe === 1) return po === 1 ? 1 : 0;
  return (po - pe) / (1 - pe);
}

/** 平均偏差与绝对分差 SD（ddof=1 样本 SD）。 */
export function biasStats(systemScores, consensusScores) {
  if (!Array.isArray(systemScores) || !Array.isArray(consensusScores)) throw new TypeError('inputs must be arrays');
  if (systemScores.length !== consensusScores.length) throw new RangeError('inputs must have equal length');
  if (systemScores.length === 0) throw new RangeError('inputs must be non-empty');
  const diffs = [];
  const absDiffs = [];
  for (let i = 0; i < systemScores.length; i += 1) {
    assertFiniteNumber(systemScores[i], `systemScores[${i}]`);
    assertFiniteNumber(consensusScores[i], `consensusScores[${i}]`);
    const d = systemScores[i] - consensusScores[i];
    diffs.push(d);
    absDiffs.push(Math.abs(d));
  }
  return {
    n: diffs.length,
    meanBias: mean(diffs),
    sdDiff: diffs.length > 1 ? Math.sqrt(variance(diffs)) : 0,
    meanAbsDiff: mean(absDiffs),
    sdAbsDiff: absDiffs.length > 1 ? Math.sqrt(variance(absDiffs)) : 0,
  };
}

/** Bland-Altman 一致性界限：bias ± 1.96·SD。 */
export function blandAltman(systemScores, consensusScores) {
  const stats = biasStats(systemScores, consensusScores);
  return {
    ...stats,
    lowerLoA: stats.meanBias - 1.96 * stats.sdDiff,
    upperLoA: stats.meanBias + 1.96 * stats.sdDiff,
  };
}

/** 平均秩（处理并列）。 */
function averageRanks(values) {
  const indexed = values.map((v, i) => ({ v, i }));
  indexed.sort((a, b) => a.v - b.v);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let t = i; t <= j; t += 1) ranks[indexed[t].i] = avg;
    i = j + 1;
  }
  return ranks;
}

/** 标准正态 CDF 近似（Abramowitz-Stegun 7.1.26）。 */
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-(z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

/**
 * Wilcoxon 符号秩检验（双侧，正态近似，含并列校正）。
 * 输入为差值数组；零差被丢弃。
 */
export function wilcoxonSignedRank(diffs) {
  if (!Array.isArray(diffs)) throw new TypeError('diffs must be an array');
  const nonZero = diffs.filter((d) => {
    assertFiniteNumber(d, 'diff');
    return d !== 0;
  });
  const n = nonZero.length;
  if (n === 0) return { n: 0, W: 0, z: 0, p: 1 };
  const abs = nonZero.map(Math.abs);
  const ranks = averageRanks(abs);
  let wPlus = 0;
  let wMinus = 0;
  for (let i = 0; i < n; i += 1) {
    if (nonZero[i] > 0) wPlus += ranks[i];
    else wMinus += ranks[i];
  }
  const W = Math.min(wPlus, wMinus);
  const mu = (n * (n + 1)) / 4;
  // 并列校正
  const counts = new Map();
  for (const a of abs) counts.set(a, (counts.get(a) ?? 0) + 1);
  let tieSum = 0;
  for (const c of counts.values()) tieSum += c ** 3 - c;
  const sigma = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - tieSum / 48);
  const z = sigma === 0 ? 0 : (W - mu) / sigma;
  const p = 2 * normalCdf(-Math.abs(z));
  return { n, W, z, p: Math.min(1, Math.max(0, p)) };
}

// ---------------------------------------------------------------------------
// 优化标记准则
// ---------------------------------------------------------------------------

/**
 * 五条预设优化标记准则（顺序固定，便于审计比对）。
 * @param {object} summary summarizeItem 的输出（含 systemDisposition 可选覆盖）
 * @param {object} [opts] { systemDisposition?: string, thresholds?: object }
 */
export function optimizationFlags(summary, opts = {}) {
  if (summary == null || typeof summary !== 'object') throw new TypeError('summary must be an object');
  const thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
  const flags = [];
  if (summary.consensusDisposition === 'Reject') flags.push('consensus-reject');
  if (summary.consensusDisposition === 'Beta Only' && summary.consensusScore < thresholds.betaOnlyLowScore) {
    flags.push('beta-only-low-score');
  }
  if (summary.adjudicationRequired) flags.push('adjudication-required');
  if (opts.systemDisposition != null) {
    assertDisposition(opts.systemDisposition, 'systemDisposition');
    const gap = Math.abs(dispositionRank(opts.systemDisposition) - dispositionRank(summary.consensusDisposition));
    if (gap >= thresholds.rankGapFlag) flags.push('rank-gap');
  }
  if (summary.consensusHighRisk === 'Y' || summary.consensusHighRisk === 'Unclear') flags.push('high-risk');
  return flags;
}

// ---------------------------------------------------------------------------
// 审计报告
// ---------------------------------------------------------------------------

/**
 * 完整评价：输入被审对象列表（含系统分/处置与专家评审），输出审计报告。
 *
 * report = {
 *   n,
 *   summaries: [{ id, category, systemScore, systemDisposition, consensusScore,
 *                 consensusDisposition, consensusHighRisk, adjudicationRequired,
 *                 flags, dimensionGaps }],
 *   flagged: [{ id, flags }],
 *   flaggedCount,
 *   agreement: {
 *     icc,
 *     weightedKappa,
 *     blandAltman: { n, meanBias, sdDiff, loaLower, loaUpper, meanAbsDiff, sdAbsDiff },
 *     wilcoxon: { n, W, p },
 *     stratified: { [category]: { n, icc, weightedKappa, meanBias } },
 *   },
 * }
 *
 * @param {Array<object>} items
 * @param {object} [opts]
 */
export function evaluateAudit(items, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) throw new TypeError('items must be a non-empty array');
  const thresholds = opts.thresholds ?? DEFAULT_THRESHOLDS;
  const summaries = items.map((item) => {
    const summary = summarizeItem(item, thresholds);
    const systemDisposition = item.systemDisposition ?? null;
    const systemScore = item.systemScore ?? null;
    if (systemScore != null) assertScore(systemScore, `${item.id}.systemScore`);
    if (systemDisposition != null) assertDisposition(systemDisposition, `${item.id}.systemDisposition`);
    const flags = optimizationFlags(summary, { systemDisposition, thresholds });
    return { ...summary, systemScore, systemDisposition, flags };
  });

  const withSystem = summaries.filter((s) => s.systemScore != null);
  const systemScores = withSystem.map((s) => s.systemScore);
  const consensusScores = withSystem.map((s) => s.consensusScore);
  const withBothDispositions = summaries.filter((s) => s.systemDisposition != null);

  const ba = withSystem.length >= 2 ? blandAltman(systemScores, consensusScores) : null;

  // 分层：按类别计算 ICC/κ/偏差，用于定位 rubric 错配（负 ICC 提示构念相反）。
  const byCategory = new Map();
  for (const s of summaries) {
    const key = s.category ?? 'uncategorized';
    if (!byCategory.has(key)) byCategory.set(key, []);
    byCategory.get(key).push(s);
  }
  const stratified = {};
  for (const [key, group] of byCategory) {
    const g = group.filter((s) => s.systemScore != null);
    const entry = { n: group.length };
    if (g.length >= 2) {
      entry.icc = icc21(g.map((s) => [s.systemScore, s.consensusScore]));
      entry.meanBias = biasStats(g.map((s) => s.systemScore), g.map((s) => s.consensusScore)).meanBias;
    }
    const gd = group.filter((s) => s.systemDisposition != null);
    if (gd.length >= 2) {
      entry.weightedKappa = weightedKappa(
        gd.map((s) => s.systemDisposition),
        gd.map((s) => s.consensusDisposition),
      );
    }
    stratified[key] = entry;
  }

  const agreement = {
    icc: withSystem.length >= 2 ? icc21(withSystem.map((s) => [s.systemScore, s.consensusScore])) : null,
    weightedKappa: withBothDispositions.length >= 2
      ? weightedKappa(
        withBothDispositions.map((s) => s.systemDisposition),
        withBothDispositions.map((s) => s.consensusDisposition),
      )
      : null,
    blandAltman: ba == null ? null : {
      n: ba.n,
      meanBias: ba.meanBias,
      sdDiff: ba.sdDiff,
      loaLower: ba.lowerLoA,
      loaUpper: ba.upperLoA,
      meanAbsDiff: ba.meanAbsDiff,
      sdAbsDiff: ba.sdAbsDiff,
    },
    wilcoxon: withSystem.length >= 2
      ? (() => {
        const w = wilcoxonSignedRank(systemScores.map((v, i) => v - consensusScores[i]));
        return { n: w.n, W: w.W, p: w.p };
      })()
      : null,
    stratified,
  };

  const flagged = summaries.filter((s) => s.flags.length > 0).map((s) => ({ id: s.id, flags: [...s.flags] }));

  return {
    n: summaries.length,
    summaries,
    flagged,
    flaggedCount: flagged.length,
    agreement,
  };
}

/** 审计记录的机器可读事实（原生 plugin: 记录载荷）。 */
export function auditRecordPayload(report) {
  if (report == null || typeof report !== 'object' || !Array.isArray(report.summaries)) {
    throw new TypeError('report must be an evaluateAudit() result');
  }
  return {
    n: report.n,
    flaggedCount: report.flaggedCount,
    summaries: report.summaries.map((s) => ({
      id: s.id,
      consensusScore: s.consensusScore,
      consensusDisposition: s.consensusDisposition,
      consensusHighRisk: s.consensusHighRisk,
      adjudicationRequired: s.adjudicationRequired,
      flags: [...s.flags],
    })),
  };
}

/**
 * 通过宿主公开 Loader 读取宿主同一份 @deepseek-ai/dsh-session。
 * 不安装 SDK peer、不写死机器绝对路径：appendPluginRecord 必须来自宿主模块实例。
 */
export async function loadSessionSdk(ctx) {
  if (!ctx || !ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new TypeError('apply requires ctx.loader.import() to load @deepseek-ai/dsh-session');
  }
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new TypeError('@deepseek-ai/dsh-session must export appendPluginRecord()');
  }
  return sdk;
}

// ---------------------------------------------------------------------------
// DSH 插件装配（原生 Agent 循环的扩展）
// ---------------------------------------------------------------------------

export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires a DSH context with provide()');
  }
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(config.thresholds ?? {}) };
  const sdk = await loadSessionSdk(ctx);
  const records = [];

  const service = {
    thresholds,
    /** 评价并累积一条可读取的审计记录。 */
    evaluate(items, opts = {}) {
      const report = evaluateAudit(items, { thresholds, ...opts });
      records.push({ at: Date.now(), source: 'service', report });
      return report;
    },
    summarize(item) {
      return summarizeItem(item, thresholds);
    },
    flags(summary, opts = {}) {
      return optimizationFlags(summary, { thresholds, ...opts });
    },
    /** 可读取的审计历史（每次被接受的审计增长一次）。 */
    history() {
      return records.slice();
    },
    /** 最近一次被接受的审计。 */
    latest() {
      return records.length > 0 ? records[records.length - 1] : null;
    },
    /** 审计记录类型（供宿主/测试引用）。 */
    recordTypes: Object.freeze({ input: AUDIT_INPUT_TYPE, report: AUDIT_RECORD_TYPE }),
  };

  ctx.provide(SERVICE_KEY, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event || typeof event !== 'object') return;
      // 只响应本机制声明的审计输入记录；宿主原生生命周期事件与其它插件记录一律忽略。
      if (event.type !== AUDIT_INPUT_TYPE) return;
      const payload = event.data;
      if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return;
      const items = payload.items;
      const opts = payload.opts ?? {};
      // 不能在 append 的发布回调内再 append（SDK 会拒绝重入），也不能让异常逃逸出监听器。
      // 审计值在微任务中计算：非法输入（空列表/越界分数）不写报告记录，也不增长历史。
      queueMicrotask(() => {
        try {
          const report = service.evaluate(items, opts);
          sdk.appendPluginRecord(session, AUDIT_RECORD_TYPE, auditRecordPayload(report));
        } catch {
          // 非法审计被拒绝；直接调用 service.evaluate() 的调用方仍会收到异常。
        }
      });
    });
  }

  // Cordis 把 apply 的返回值当作 effect/disposer；扩展服务通过 provide 暴露，返回 undefined。
  return undefined;
}

export { PLUGIN_RECORD_PREFIX };

export default { name, inject, apply };