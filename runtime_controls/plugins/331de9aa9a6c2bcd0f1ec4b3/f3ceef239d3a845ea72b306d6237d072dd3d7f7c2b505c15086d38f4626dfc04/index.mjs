// LOCKED: false
// LOCKED: false
export const name = 'pgxai-eval-protocol';
export const inject = [];

/* ============================================================
 * 纯逻辑：基础统计工具
 * ============================================================ */

function assertFiniteNumber(x, label) {
  if (typeof x !== 'number' || !Number.isFinite(x)) {
    throw new TypeError(`${label} must be a finite number, got ${String(x)}`);
  }
}

function assertNonEmptyString(x, label) {
  if (typeof x !== 'string' || x.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/** 均值；空数组返回 null。 */
export function mean(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  if (values.length === 0) return null;
  let s = 0;
  for (const v of values) {
    assertFiniteNumber(v, 'value');
    s += v;
  }
  return s / values.length;
}

/** 中位数；空数组返回 null。 */
export function median(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  if (values.length === 0) return null;
  const sorted = values.map((v) => {
    assertFiniteNumber(v, 'value');
    return v;
  }).sort((a, b) => a - b);
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 样本标准差（n-1）；n<2 返回 null。 */
export function sampleStdDev(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  if (values.length < 2) return null;
  const m = mean(values);
  let acc = 0;
  for (const v of values) acc += (v - m) ** 2;
  return Math.sqrt(acc / (values.length - 1));
}

/** 均值的 95% 置信区间（正态近似，t 近似用 1.96）；n<2 返回 null。 */
export function meanConfidenceInterval95(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  if (values.length < 2) return null;
  const m = mean(values);
  const sd = sampleStdDev(values);
  const se = sd / Math.sqrt(values.length);
  const half = 1.96 * se;
  return { mean: m, lower: m - half, upper: m + half, n: values.length };
}

/* ============================================================
 * 纯逻辑：抽取评价（多标注者 × 多文章 × 多字段）
 * ============================================================ */

/**
 * 计算字段级准确率。
 * judgments: [{ articleId, field, annotatorId, correct: boolean }]
 * 返回 { total, correct, accuracy }；无判定返回 accuracy=null。
 */
export function fieldLevelAccuracy(judgments) {
  if (!Array.isArray(judgments)) throw new TypeError('judgments must be an array');
  let total = 0;
  let correct = 0;
  for (const j of judgments) {
    if (!j || typeof j !== 'object') throw new TypeError('judgment must be an object');
    assertNonEmptyString(j.articleId, 'articleId');
    assertNonEmptyString(j.field, 'field');
    assertNonEmptyString(j.annotatorId, 'annotatorId');
    if (typeof j.correct !== 'boolean') throw new TypeError('correct must be boolean');
    total += 1;
    if (j.correct) correct += 1;
  }
  return { total, correct, accuracy: total === 0 ? null : correct / total };
}

/**
 * 计算文章级准确率：每篇文章内 correct 比例。
 * 返回 [{ articleId, total, correct, accuracy }]，按 articleId 排序。
 */
export function perArticleAccuracy(judgments) {
  if (!Array.isArray(judgments)) throw new TypeError('judgments must be an array');
  const byArticle = new Map();
  for (const j of judgments) {
    if (!j || typeof j !== 'object') throw new TypeError('judgment must be an object');
    assertNonEmptyString(j.articleId, 'articleId');
    if (typeof j.correct !== 'boolean') throw new TypeError('correct must be boolean');
    let rec = byArticle.get(j.articleId);
    if (!rec) {
      rec = { articleId: j.articleId, total: 0, correct: 0 };
      byArticle.set(j.articleId, rec);
    }
    rec.total += 1;
    if (j.correct) rec.correct += 1;
  }
  return [...byArticle.values()]
    .map((r) => ({ ...r, accuracy: r.total === 0 ? null : r.correct / r.total }))
    .sort((a, b) => (a.articleId < b.articleId ? -1 : a.articleId > b.articleId ? 1 : 0));
}

/**
 * 多数专家共识一致率：对每个 (articleId, field)，取多数标注者的 correct 值，
 * 统计与多数一致的判定票数占「有多数条目的总判定票数」的比例。
 * 平票（无多数）的条目被排除，因此分母是判定票数而非条目数。
 * 返回 { items, decided, agreement }。
 */
export function majorityConsensusAgreement(judgments) {
  if (!Array.isArray(judgments)) throw new TypeError('judgments must be an array');
  const groups = new Map();
  for (const j of judgments) {
    if (!j || typeof j !== 'object') throw new TypeError('judgment must be an object');
    assertNonEmptyString(j.articleId, 'articleId');
    assertNonEmptyString(j.field, 'field');
    assertNonEmptyString(j.annotatorId, 'annotatorId');
    if (typeof j.correct !== 'boolean') throw new TypeError('correct must be boolean');
    const key = `${j.articleId}\u0000${j.field}`;
    let g = groups.get(key);
    if (!g) {
      g = { articleId: j.articleId, field: j.field, votes: [] };
      groups.set(key, g);
    }
    g.votes.push(j.correct);
  }
  let items = 0;
  let decided = 0;
  let decidedVotes = 0;
  let agree = 0;
  for (const g of groups.values()) {
    items += 1;
    const yes = g.votes.filter(Boolean).length;
    const no = g.votes.length - yes;
    if (yes === no) continue; // 平票，无多数
    decided += 1;
    decidedVotes += g.votes.length;
    const majority = yes > no;
    for (const v of g.votes) if (v === majority) agree += 1;
  }
  // 论文语义：一致率是「与多数标签一致的判定票数 / 有多数条目的总判定票数」，
  // 因此分母是判定票数而非条目数，结果始终落在 [0,1]。
  return {
    items,
    decided,
    agreement: decidedVotes === 0 ? null : agree / decidedVotes,
  };
}

/**
 * 两两 Cohen's kappa。
 * 输入 judgments 与两个 annotatorId；仅使用两人都判定过的 (articleId, field)。
 * 返回 { kappa, n, observed, expected }；n=0 或 expected=1 时 kappa=null。
 */
export function cohenKappa(judgments, annotatorA, annotatorB) {
  if (!Array.isArray(judgments)) throw new TypeError('judgments must be an array');
  assertNonEmptyString(annotatorA, 'annotatorA');
  assertNonEmptyString(annotatorB, 'annotatorB');
  if (annotatorA === annotatorB) throw new Error('annotators must differ');
  const mapA = new Map();
  const mapB = new Map();
  for (const j of judgments) {
    if (!j || typeof j !== 'object') throw new TypeError('judgment must be an object');
    assertNonEmptyString(j.articleId, 'articleId');
    assertNonEmptyString(j.field, 'field');
    assertNonEmptyString(j.annotatorId, 'annotatorId');
    if (typeof j.correct !== 'boolean') throw new TypeError('correct must be boolean');
    const key = `${j.articleId}\u0000${j.field}`;
    if (j.annotatorId === annotatorA) mapA.set(key, j.correct);
    else if (j.annotatorId === annotatorB) mapB.set(key, j.correct);
  }
  let n = 0;
  let agree = 0;
  let aYes = 0;
  let bYes = 0;
  for (const [key, va] of mapA) {
    if (!mapB.has(key)) continue;
    const vb = mapB.get(key);
    n += 1;
    if (va === vb) agree += 1;
    if (va) aYes += 1;
    if (vb) bYes += 1;
  }
  if (n === 0) return { kappa: null, n: 0, observed: null, expected: null };
  const observed = agree / n;
  const pA = aYes / n;
  const pB = bYes / n;
  const expected = pA * pB + (1 - pA) * (1 - pB);
  const kappa = expected === 1 ? null : (observed - expected) / (1 - expected);
  return { kappa, n, observed, expected };
}

/**
 * Fleiss' kappa（多标注者，允许每项标注者数不同）。
 * 输入 judgments: [{ articleId, field, annotatorId, correct }]。
 * 返回 { kappa, items, raters }；无法计算时 kappa=null。
 */
export function fleissKappa(judgments) {
  if (!Array.isArray(judgments)) throw new TypeError('judgments must be an array');
  const groups = new Map();
  const raters = new Set();
  for (const j of judgments) {
    if (!j || typeof j !== 'object') throw new TypeError('judgment must be an object');
    assertNonEmptyString(j.articleId, 'articleId');
    assertNonEmptyString(j.field, 'field');
    assertNonEmptyString(j.annotatorId, 'annotatorId');
    if (typeof j.correct !== 'boolean') throw new TypeError('correct must be boolean');
    raters.add(j.annotatorId);
    const key = `${j.articleId}\u0000${j.field}`;
    let g = groups.get(key);
    if (!g) {
      g = { yes: 0, no: 0, n: 0 };
      groups.set(key, g);
    }
    g.n += 1;
    if (j.correct) g.yes += 1;
    else g.no += 1;
  }
  const items = [...groups.values()].filter((g) => g.n >= 2);
  if (items.length === 0) return { kappa: null, items: 0, raters: raters.size };
  let pYes = 0;
  let pNo = 0;
  let totalVotes = 0;
  for (const g of items) {
    pYes += g.yes;
    pNo += g.no;
    totalVotes += g.n;
  }
  pYes /= totalVotes;
  pNo /= totalVotes;
  const pe = pYes * pYes + pNo * pNo;
  let pObs = 0;
  for (const g of items) {
    pObs += (g.yes * (g.yes - 1) + g.no * (g.no - 1)) / (g.n * (g.n - 1));
  }
  pObs /= items.length;
  const kappa = pe === 1 ? null : (pObs - pe) / (1 - pe);
  return { kappa, items: items.length, raters: raters.size };
}

/* ============================================================
 * 纯逻辑：推荐质量评价
 * ============================================================ */

/** 0–10 分段量表分级。 */
export function scoreBand(score) {
  assertFiniteNumber(score, 'score');
  if (score < 0 || score > 10) throw new RangeError('score must be within [0,10]');
  if (score <= 3) return 'incorrect-or-misleading';
  if (score <= 6) return 'partially-aligned';
  if (score <= 8) return 'guideline-concordant-minor-omissions';
  return 'indistinguishable-from-reference';
}

/**
 * 汇总专家评分：均值、中位数、95% CI、分段计数。
 * scores: number[]
 */
export function summarizeExpertScores(scores) {
  if (!Array.isArray(scores)) throw new TypeError('scores must be an array');
  for (const s of scores) {
    assertFiniteNumber(s, 'score');
    if (s < 0 || s > 10) throw new RangeError('score must be within [0,10]');
  }
  const bands = {
    'incorrect-or-misleading': 0,
    'partially-aligned': 0,
    'guideline-concordant-minor-omissions': 0,
    'indistinguishable-from-reference': 0,
  };
  for (const s of scores) bands[scoreBand(s)] += 1;
  return {
    n: scores.length,
    mean: mean(scores),
    median: median(scores),
    ci95: meanConfidenceInterval95(scores),
    bands,
  };
}

/**
 * 成对比较胜率：wins/(wins+losses)，平局从分母剔除。
 * comparisons: [{ winner: 'A'|'B'|'tie'|'neither' }]
 * 返回 { wins, losses, ties, neither, decisive, winRate }。
 */
export function pairwiseWinRate(comparisons) {
  if (!Array.isArray(comparisons)) throw new TypeError('comparisons must be an array');
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let neither = 0;
  for (const c of comparisons) {
    if (!c || typeof c !== 'object') throw new TypeError('comparison must be an object');
    const w = c.winner;
    if (w === 'A') wins += 1;
    else if (w === 'B') losses += 1;
    else if (w === 'tie') ties += 1;
    else if (w === 'neither') neither += 1;
    else throw new TypeError(`invalid winner: ${String(w)}`);
  }
  const decisive = wins + losses;
  return { wins, losses, ties, neither, decisive, winRate: decisive === 0 ? null : wins / decisive };
}

/* ============================================================
 * 纯逻辑：秩与符号秩检验
 * ============================================================ */

/** 平均秩（处理并列）。返回 { ranks: number[], ties: number }。 */
export function averageRanks(values) {
  if (!Array.isArray(values)) throw new TypeError('values must be an array');
  const n = values.length;
  const idx = values.map((v, i) => {
    assertFiniteNumber(v, 'value');
    return i;
  });
  idx.sort((a, b) => values[a] - values[b]);
  const ranks = new Array(n);
  let ties = 0;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && values[idx[j + 1]] === values[idx[i]]) j += 1;
    const avg = (i + j) / 2 + 1;
    if (j > i) ties += 1;
    for (let k = i; k <= j; k += 1) ranks[idx[k]] = avg;
    i = j + 1;
  }
  return { ranks, ties };
}

/** 标准正态分布 CDF（Abramowitz–Stegun 7.1.26 近似）。 */
export function normalCdf(z) {
  assertFiniteNumber(z, 'z');
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-(z * z) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

/**
 * Wilcoxon 符号秩检验（双侧，正态近似，含并列秩与零差处理）。
 * diffs: number[]（配对差值）。零差被丢弃。
 * 返回 { statistic, z, pValue, n, ties }；n=0 时 pValue=null。
 */
export function wilcoxonSignedRank(diffs) {
  if (!Array.isArray(diffs)) throw new TypeError('diffs must be an array');
  const nonzero = [];
  for (const d of diffs) {
    assertFiniteNumber(d, 'diff');
    if (d !== 0) nonzero.push(d);
  }
  const n = nonzero.length;
  if (n === 0) return { statistic: 0, z: null, pValue: null, n: 0, ties: 0 };
  const abs = nonzero.map((d) => Math.abs(d));
  const { ranks, ties } = averageRanks(abs);
  let wPlus = 0;
  for (let i = 0; i < n; i += 1) if (nonzero[i] > 0) wPlus += ranks[i];
  const wMinus = (n * (n + 1)) / 2 - wPlus;
  const statistic = Math.min(wPlus, wMinus);
  const mu = (n * (n + 1)) / 4;
  const sigma = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24);
  const z = sigma === 0 ? 0 : (statistic - mu) / sigma;
  const pValue = 2 * normalCdf(-Math.abs(z));
  return { statistic, z, pValue: Math.min(1, pValue), n, ties };
}

/**
 * Friedman 检验（基于秩，含并列校正）。
 * matrix: 行=模型，列=案例（或反之，只要一致）。
 * 返回 { statistic, df, pValue, n, k }；k<3 或 n<2 时 pValue=null。
 */
export function friedmanTest(matrix) {
  if (!Array.isArray(matrix)) throw new TypeError('matrix must be an array');
  const k = matrix.length;
  if (k === 0) throw new Error('matrix must not be empty');
  const n = matrix[0].length;
  for (const row of matrix) {
    if (!Array.isArray(row)) throw new TypeError('each row must be an array');
    if (row.length !== n) throw new Error('all rows must have equal length');
    for (const v of row) assertFiniteNumber(v, 'value');
  }
  if (n === 0) throw new Error('matrix rows must not be empty');
  const rankSums = new Array(k).fill(0);
  let tieCorrection = 0;
  for (let c = 0; c < n; c += 1) {
    const col = matrix.map((row) => row[c]);
    const { ranks, ties } = averageRanks(col);
    for (let r = 0; r < k; r += 1) rankSums[r] += ranks[r];
    if (ties > 0) {
      // 统计该列并列组大小
      const counts = new Map();
      for (const v of col) counts.set(v, (counts.get(v) || 0) + 1);
      for (const cnt of counts.values()) if (cnt > 1) tieCorrection += cnt ** 3 - cnt;
    }
  }
  const sumSq = rankSums.reduce((acc, s) => acc + s * s, 0);
  let statistic = (12 / (n * k * (k + 1))) * sumSq - 3 * n * (k + 1);
  if (tieCorrection > 0) {
    const denom = 1 - tieCorrection / (n * (k ** 3 - k));
    if (denom > 0) statistic /= denom;
  }
  const df = k - 1;
  const pValue = df >= 1 ? chiSquareUpperTail(statistic, df) : null;
  return { statistic, df, pValue, n, k };
}

/** 卡方分布上尾概率（Wilson–Hilferty 近似）。 */
export function chiSquareUpperTail(x, df) {
  assertFiniteNumber(x, 'x');
  assertFiniteNumber(df, 'df');
  if (df <= 0) throw new RangeError('df must be positive');
  if (x <= 0) return 1;
  const z = ((x / df) ** (1 / 3) - (1 - 2 / (9 * df))) / Math.sqrt(2 / (9 * df));
  return 1 - normalCdf(z);
}

/**
 * Holm 校正。
 * pValues: number[]；返回校正后的 p 值数组（保持原顺序）。
 */
export function holmCorrection(pValues) {
  if (!Array.isArray(pValues)) throw new TypeError('pValues must be an array');
  const m = pValues.length;
  if (m === 0) return [];
  for (const p of pValues) {
    assertFiniteNumber(p, 'pValue');
    if (p < 0 || p > 1) throw new RangeError('pValue must be within [0,1]');
  }
  const order = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const adjusted = new Array(m);
  let running = 0;
  for (let rank = 0; rank < m; rank += 1) {
    const { p, i } = order[rank];
    const val = Math.min(1, (m - rank) * p);
    running = Math.max(running, val);
    adjusted[i] = running;
  }
  return adjusted;
}

/**
 * 多模型两两 Wilcoxon + Holm 校正。
 * scoresByModel: { modelName: number[] }，所有数组等长（同一批案例）。
 * 返回 { pairs: [{ a, b, statistic, pValue, adjustedPValue }], friedman }。
 */
export function pairwiseWilcoxonHolm(scoresByModel) {
  if (!scoresByModel || typeof scoresByModel !== 'object') {
    throw new TypeError('scoresByModel must be an object');
  }
  const models = Object.keys(scoresByModel);
  if (models.length < 2) throw new Error('need at least two models');
  const n = scoresByModel[models[0]].length;
  for (const m of models) {
    if (!Array.isArray(scoresByModel[m])) throw new TypeError(`scores for ${m} must be an array`);
    if (scoresByModel[m].length !== n) throw new Error('all model score arrays must have equal length');
  }
  const pairs = [];
  const rawP = [];
  for (let i = 0; i < models.length; i += 1) {
    for (let j = i + 1; j < models.length; j += 1) {
      const a = models[i];
      const b = models[j];
      const diffs = [];
      for (let c = 0; c < n; c += 1) diffs.push(scoresByModel[a][c] - scoresByModel[b][c]);
      const res = wilcoxonSignedRank(diffs);
      pairs.push({ a, b, statistic: res.statistic, pValue: res.pValue });
      rawP.push(res.pValue === null ? 1 : res.pValue);
    }
  }
  const adjusted = holmCorrection(rawP);
  for (let i = 0; i < pairs.length; i += 1) pairs[i].adjustedPValue = adjusted[i];
  const matrix = models.map((m) => scoresByModel[m]);
  const friedman = friedmanTest(matrix);
  return { pairs, friedman };
}

/* ============================================================
 * 插件装配
 * ============================================================ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const prefix = 'pgxaiEval';
  const state = {
    sessionEvents: 0,
    lastEventType: null,
    extractionRuns: 0,
    recommendationRuns: 0,
  };

  const service = {
    /** 抽取评价：输入 judgments，返回字段级/文章级/共识/kappa 汇总。 */
    evaluateExtraction(judgments) {
      const field = fieldLevelAccuracy(judgments);
      const perArticle = perArticleAccuracy(judgments);
      const consensus = majorityConsensusAgreement(judgments);
      const annotators = [...new Set(judgments.map((j) => j.annotatorId))].sort();
      const pairwise = [];
      for (let i = 0; i < annotators.length; i += 1) {
        for (let j = i + 1; j < annotators.length; j += 1) {
          const k = cohenKappa(judgments, annotators[i], annotators[j]);
          pairwise.push({ a: annotators[i], b: annotators[j], ...k });
        }
      }
      const fleiss = fleissKappa(judgments);
      state.extractionRuns += 1;
      return { field, perArticle, consensus, pairwise, fleiss };
    },
    /** 推荐评价：专家评分汇总 + 成对胜率 + 多模型显著性。 */
    evaluateRecommendations({ scoresByModel, comparisonsByModel } = {}) {
      const summaries = {};
      if (scoresByModel) {
        for (const [m, scores] of Object.entries(scoresByModel)) {
          summaries[m] = summarizeExpertScores(scores);
        }
      }
      const winRates = {};
      if (comparisonsByModel) {
        for (const [m, comps] of Object.entries(comparisonsByModel)) {
          winRates[m] = pairwiseWinRate(comps);
        }
      }
      let significance = null;
      if (scoresByModel && Object.keys(scoresByModel).length >= 2) {
        significance = pairwiseWilcoxonHolm(scoresByModel);
      }
      state.recommendationRuns += 1;
      return { summaries, winRates, significance };
    },
    /** 只读状态快照。 */
    snapshot() {
      return { ...state };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(prefix, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      state.sessionEvents += 1;
      state.lastEventType = event && typeof event.type === 'string' ? event.type : null;
    });
  }

  return service;
}
