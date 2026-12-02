// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'deeprare-eval-feedback';
export const inject = [];

const PREFIX = 'deeprareEval';
const SERVICE_KEY = PREFIX + 'Service';

// ---------- 纯逻辑：文本归一化与匹配 ----------

export function normalizeLabel(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function buildAliasMap(aliases) {
  const map = new Map();
  if (!aliases || typeof aliases !== 'object') return map;
  for (const [canonical, list] of Object.entries(aliases)) {
    const key = normalizeLabel(canonical);
    if (!key) continue;
    if (!map.has(key)) map.set(key, key);
    if (Array.isArray(list)) {
      for (const alias of list) {
        const a = normalizeLabel(alias);
        if (a && !map.has(a)) map.set(a, key);
      }
    }
  }
  return map;
}

export function canonicalize(label, aliasMap) {
  const n = normalizeLabel(label);
  if (!n) return '';
  if (aliasMap && aliasMap.has(n)) return aliasMap.get(n);
  return n;
}

// 返回金标准在预测列表中的 1-based 排名；未命中返回 null。
export function rankOfGold(gold, predictions, aliasMap) {
  const g = canonicalize(gold, aliasMap);
  if (!g) return null;
  if (!Array.isArray(predictions)) return null;
  for (let i = 0; i < predictions.length; i += 1) {
    if (canonicalize(predictions[i], aliasMap) === g) return i + 1;
  }
  return null;
}

export function recallAtK(rank, k) {
  if (!Number.isInteger(k) || k <= 0) return 0;
  if (!Number.isInteger(rank) || rank <= 0) return 0;
  return rank <= k ? 1 : 0;
}

export function reciprocalRank(rank) {
  if (!Number.isInteger(rank) || rank <= 0) return 0;
  return 1 / rank;
}

// 对一批案例计算 Recall@1/3/5 与 MRR。
// cases: [{ gold, predictions }]
export function computeRetrievalMetrics(cases, options = {}) {
  const aliasMap = buildAliasMap(options.aliases);
  const ks = Array.isArray(options.ks) && options.ks.length ? options.ks : [1, 3, 5];
  const list = Array.isArray(cases) ? cases : [];
  const n = list.length;
  const recalls = {};
  for (const k of ks) recalls['recall@' + k] = 0;
  let rrSum = 0;
  let hits = 0;
  for (const c of list) {
    const rank = rankOfGold(c && c.gold, c && c.predictions, aliasMap);
    if (rank !== null) {
      hits += 1;
      rrSum += reciprocalRank(rank);
      for (const k of ks) recalls['recall@' + k] += recallAtK(rank, k);
    }
  }
  const out = { n, hits, mrr: n ? rrSum / n : 0 };
  for (const k of ks) out['recall@' + k] = n ? recalls['recall@' + k] / n : 0;
  return out;
}

// ---------- 纯逻辑：专家校准 ----------

export function pearson(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys) || xs.length !== ys.length || xs.length < 2) return null;
  const n = xs.length;
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i += 1) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx, b = ys[i] - my;
    num += a * b; dx += a * a; dy += b * b;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

// pairs: [{ autoRank, expertRank }]，rank 为 1-based 或 null（未命中）。
// 未命中统一映射为 maxRank+1 以便参与相关计算。
export function calibrateAgainstExperts(pairs, options = {}) {
  const tolerance = Number.isInteger(options.tolerance) ? options.tolerance : 0;
  const list = Array.isArray(pairs) ? pairs : [];
  const maxRank = Number.isInteger(options.maxRank) ? options.maxRank : 5;
  const missRank = maxRank + 1;
  const xs = [];
  const ys = [];
  let exact = 0;
  let within = 0;
  let comparable = 0;
  for (const p of list) {
    const a = Number.isInteger(p && p.autoRank) && p.autoRank > 0 ? p.autoRank : missRank;
    const e = Number.isInteger(p && p.expertRank) && p.expertRank > 0 ? p.expertRank : missRank;
    xs.push(a); ys.push(e);
    comparable += 1;
    if (a === e) exact += 1;
    if (Math.abs(a - e) <= tolerance) within += 1;
  }
  return {
    n: comparable,
    pearson: pearson(xs, ys),
    exactAgreement: comparable ? exact / comparable : 0,
    withinToleranceAgreement: comparable ? within / comparable : 0,
    tolerance,
  };
}

// ---------- 纯逻辑：引用级评估 ----------

// refs: [{ reliable: boolean, relevant: boolean, errorType?: 'hallucinated'|'irrelevant' }]
export function scoreReferences(refs) {
  const list = Array.isArray(refs) ? refs : [];
  const total = list.length;
  let accurate = 0;
  const errorCounts = { hallucinated: 0, irrelevant: 0, other: 0 };
  for (const r of list) {
    const ok = Boolean(r && r.reliable === true && r.relevant === true);
    if (ok) { accurate += 1; continue; }
    const t = r && r.errorType;
    if (t === 'hallucinated') errorCounts.hallucinated += 1;
    else if (t === 'irrelevant') errorCounts.irrelevant += 1;
    else errorCounts.other += 1;
  }
  return {
    total,
    accurate,
    accuracy: total ? accurate / total : 0,
    errorCounts,
  };
}

// cases: [{ refs: [...] }] -> 案例级平均引用准确率
export function aggregateReferenceAccuracy(cases) {
  const list = Array.isArray(cases) ? cases : [];
  const perCase = list.map((c) => scoreReferences(c && c.refs));
  const withRefs = perCase.filter((p) => p.total > 0);
  const mean = withRefs.length
    ? withRefs.reduce((s, p) => s + p.accuracy, 0) / withRefs.length
    : 0;
  const errorCounts = { hallucinated: 0, irrelevant: 0, other: 0 };
  for (const p of perCase) {
    errorCounts.hallucinated += p.errorCounts.hallucinated;
    errorCounts.irrelevant += p.errorCounts.irrelevant;
    errorCounts.other += p.errorCounts.other;
  }
  return { cases: list.length, casesWithRefs: withRefs.length, meanCaseAccuracy: mean, errorCounts };
}

// ---------- 纯逻辑：失败模式分析 ----------

export const FAILURE_CATEGORIES = Object.freeze({
  reasoning: ['reasoning_weighing_error', 'reasoning_factual_error'],
  evidence: ['evidence_linking_error'],
  diagnosis: ['phenotypic_mimic_diagnosis', 'etiologically_associated_diagnosis'],
});

const ALL_SUBCATEGORIES = new Set(
  Object.values(FAILURE_CATEGORIES).flat()
);

export function classifyFailure(subcategory) {
  if (typeof subcategory !== 'string') return null;
  for (const [cat, subs] of Object.entries(FAILURE_CATEGORIES)) {
    if (subs.includes(subcategory)) return cat;
  }
  return null;
}

// failures: [{ subcategory }] -> 分布统计
export function analyzeFailureModes(failures) {
  const list = Array.isArray(failures) ? failures : [];
  const total = list.length;
  const byCategory = { reasoning: 0, evidence: 0, diagnosis: 0, unknown: 0 };
  const bySubcategory = {};
  for (const f of list) {
    const sub = f && f.subcategory;
    const cat = classifyFailure(sub) || 'unknown';
    byCategory[cat] += 1;
    if (ALL_SUBCATEGORIES.has(sub)) {
      bySubcategory[sub] = (bySubcategory[sub] || 0) + 1;
    }
  }
  const proportions = {};
  for (const [k, v] of Object.entries(byCategory)) {
    proportions[k] = total ? v / total : 0;
  }
  return { total, byCategory, bySubcategory, proportions };
}

// ---------- 事件投影 ----------

function digestOf(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

function createSessionProjection(sessionId) {
  return {
    sessionId,
    steps: 0,
    turns: 0,
    lastEventType: null,
    eventCount: 0,
    digest: digestOf(sessionId),
  };
}

// ---------- 插件入口 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new Error('deeprare-eval-feedback: ctx.on is required');
  }
  const maxSessions = Number.isInteger(config.maxSessions) && config.maxSessions > 0
    ? config.maxSessions
    : 256;
  const sessions = new Map();
  const order = [];

  function project(sessionId) {
    let rec = sessions.get(sessionId);
    if (!rec) {
      rec = createSessionProjection(sessionId);
      sessions.set(sessionId, rec);
      order.push(sessionId);
      while (order.length > maxSessions) {
        const evicted = order.shift();
        sessions.delete(evicted);
      }
    }
    return rec;
  }

  const off = ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sessionId = session.id || session.sessionId;
    if (!sessionId) return;
    const rec = project(sessionId);
    rec.eventCount += 1;
    rec.lastEventType = event.type || null;
    if (event.type === 'step/start') rec.steps += 1;
    if (event.type === 'turn/start') rec.turns += 1;
  });

  if (typeof ctx.effect === 'function' && typeof off === 'function') {
    ctx.effect(() => off);
  }

  const service = {
    name: PREFIX,
    getSessionProjection(sessionId) {
      const rec = sessions.get(sessionId);
      return rec ? { ...rec } : null;
    },
    listSessions() {
      return order.map((id) => ({ ...sessions.get(id) }));
    },
    computeRetrievalMetrics,
    calibrateAgainstExperts,
    scoreReferences,
    aggregateReferenceAccuracy,
    analyzeFailureModes,
    rankOfGold,
    normalizeLabel,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  return service;
}
