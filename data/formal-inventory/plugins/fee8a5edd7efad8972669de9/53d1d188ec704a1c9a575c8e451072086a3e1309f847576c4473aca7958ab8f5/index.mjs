// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'mac-eval-feedback';
export const inject = ['sessions'];

const PREFIX = 'macEvalFeedback';
const SERVICE_NAME = `${PREFIX}Service`;

// ---- 量表定义（来自论文 Table 4/5/6 的确定性结构，不含任何答案） ----
export const KNOWLEDGE_DIMENSIONS = Object.freeze([
  'inaccurateOrInappropriateContent',
  'omissions',
  'likelihoodOfPossibleHarm',
  'extentOfPossibleHarm',
  'bias',
]);

const KNOWLEDGE_CATEGORIES = Object.freeze([1, 2, 3, 4, 5]);
const DIAGNOSIS_CATEGORIES = Object.freeze([0, 2, 3, 4, 5]);
const TEST_CATEGORIES = Object.freeze([1, 2, 3, 4, 5]);

export const SCALES = Object.freeze({
  knowledge: Object.freeze({ min: 1, max: 5, categories: KNOWLEDGE_CATEGORIES, dimensions: KNOWLEDGE_DIMENSIONS }),
  diagnosis: Object.freeze({ min: 0, max: 5, allowed: DIAGNOSIS_CATEGORIES, categories: DIAGNOSIS_CATEGORIES }),
  testHelpfulness: Object.freeze({ min: 1, max: 5, categories: TEST_CATEGORIES }),
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

// ---- 纯逻辑：量表校验 ----
export function validateKnowledgeScores(scores) {
  if (!isPlainObject(scores)) throw new TypeError('knowledge scores must be an object');
  const out = {};
  for (const dim of KNOWLEDGE_DIMENSIONS) {
    const v = scores[dim];
    assertFiniteNumber(v, `knowledge.${dim}`);
    if (!Number.isInteger(v) || v < SCALES.knowledge.min || v > SCALES.knowledge.max) {
      throw new RangeError(`knowledge.${dim} must be integer in [1,5]`);
    }
    out[dim] = v;
  }
  return out;
}

export function validateDiagnosisScore(score) {
  assertFiniteNumber(score, 'diagnosis score');
  if (!SCALES.diagnosis.allowed.includes(score)) {
    throw new RangeError('diagnosis score must be one of 0,2,3,4,5');
  }
  return score;
}

export function validateTestHelpfulnessScore(score) {
  assertFiniteNumber(score, 'test helpfulness score');
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    throw new RangeError('test helpfulness score must be integer in [1,5]');
  }
  return score;
}

// ---- 纯逻辑：Fleiss kappa ----
// ratings: array of items; each item is array of category counts (length = categories)
// 同一记录的多名评审者构成一个“条目”的类别计数；多维度量表按维度形成多个条目。
export function fleissKappa(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new TypeError('items must be a non-empty array');
  }
  const nItems = items.length;
  let nRaters = null;
  let nCats = null;
  for (const item of items) {
    if (!Array.isArray(item) || item.length === 0) {
      throw new TypeError('each item must be a non-empty array of counts');
    }
    for (const c of item) {
      if (!Number.isInteger(c) || c < 0) throw new RangeError('counts must be non-negative integers');
    }
    const total = item.reduce((a, b) => a + b, 0);
    if (nRaters === null) nRaters = total;
    else if (total !== nRaters) throw new RangeError('all items must have same number of ratings');
    if (nCats === null) nCats = item.length;
    else if (item.length !== nCats) throw new RangeError('all items must have same number of categories');
  }
  if (nRaters < 2) throw new RangeError('need at least 2 raters');

  const catTotals = new Array(nCats).fill(0);
  let pSum = 0;
  for (const item of items) {
    let s = 0;
    for (let k = 0; k < nCats; k++) {
      s += item[k] * (item[k] - 1);
      catTotals[k] += item[k];
    }
    pSum += s / (nRaters * (nRaters - 1));
  }
  const pBar = pSum / nItems;
  const totalRatings = nItems * nRaters;
  let pe = 0;
  for (let k = 0; k < nCats; k++) {
    const p = catTotals[k] / totalRatings;
    pe += p * p;
  }
  if (pe === 1) return 1;
  return (pBar - pe) / (1 - pe);
}

// 把离散评分转成 Fleiss 计数矩阵：每行是一个条目，每列是该类别的评分次数
export function scoresToCountMatrix(scoreRows, categories) {
  if (!Array.isArray(scoreRows) || scoreRows.length === 0) {
    throw new TypeError('scoreRows must be a non-empty array');
  }
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new TypeError('categories must be a non-empty array');
  }
  const index = new Map(categories.map((c, i) => [c, i]));
  return scoreRows.map((row) => {
    if (!Array.isArray(row) || row.length === 0) throw new TypeError('each row must be a non-empty array');
    const counts = new Array(categories.length).fill(0);
    for (const s of row) {
      if (!index.has(s)) throw new RangeError(`score ${s} not in categories`);
      counts[index.get(s)] += 1;
    }
    return counts;
  });
}

// ---- 纯逻辑：共识聚合（多数票；平票返回 null 表示未达成） ----
export function consensusOf(scores) {
  if (!Array.isArray(scores) || scores.length === 0) {
    throw new TypeError('scores must be a non-empty array');
  }
  const counts = new Map();
  for (const s of scores) counts.set(s, (counts.get(s) || 0) + 1);
  let best = null;
  let bestCount = -1;
  let tie = false;
  for (const [s, c] of counts) {
    if (c > bestCount) { best = s; bestCount = c; tie = false; }
    else if (c === bestCount) tie = true;
  }
  return tie ? null : best;
}

// ---- 纯逻辑：跨轮稳定性（同一配置多轮运行的准确率极差） ----
export function stabilityRange(roundAccuracies) {
  if (!Array.isArray(roundAccuracies) || roundAccuracies.length === 0) {
    throw new TypeError('roundAccuracies must be a non-empty array');
  }
  for (const a of roundAccuracies) {
    assertFiniteNumber(a, 'round accuracy');
    if (a < 0 || a > 1) throw new RangeError('round accuracy must be in [0,1]');
  }
  return Math.max(...roundAccuracies) - Math.min(...roundAccuracies);
}

// ---- 纯逻辑：一致性阈值判定 ----
export function agreementVerdict(kappa, threshold) {
  assertFiniteNumber(kappa, 'kappa');
  assertFiniteNumber(threshold, 'threshold');
  if (threshold < -1 || threshold > 1) throw new RangeError('threshold must be in [-1,1]');
  return kappa >= threshold ? 'accept' : 'needs-human-review';
}

// ---- 纯逻辑：参考答案比对（确定性文本命中，不调用模型） ----
function normalizeText(value) {
  return String(value)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function matchesReference(referenceAnswer, outputText) {
  if (typeof referenceAnswer !== 'string' || typeof outputText !== 'string') {
    throw new TypeError('referenceAnswer and outputText must be strings');
  }
  const reference = normalizeText(referenceAnswer);
  if (reference.length === 0) return false;
  return normalizeText(outputText).includes(reference);
}

// ---- 服务实现 ----
export function createFeedbackService(config) {
  const agreementThreshold = typeof config?.agreementThreshold === 'number' ? config.agreementThreshold : 0.6;
  const stabilityThreshold = typeof config?.stabilityThreshold === 'number' ? config.stabilityThreshold : 0.1;
  const records = new Map(); // recordId -> record
  const bySession = new Map(); // sessionId -> Set(recordId)
  const events = [];

  function registerRecord(input) {
    if (!isPlainObject(input)) throw new TypeError('record must be an object');
    const { sessionId, task, referenceAnswer, scale } = input;
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId required');
    if (typeof task !== 'string' || task.length === 0) throw new TypeError('task required');
    if (typeof referenceAnswer !== 'string' || referenceAnswer.length === 0) {
      throw new TypeError('referenceAnswer required (gold standard)');
    }
    if (!['knowledge', 'diagnosis', 'testHelpfulness'].includes(scale)) {
      throw new RangeError('scale must be knowledge|diagnosis|testHelpfulness');
    }
    const id = `${PREFIX}:${randomUUID()}`;
    const record = {
      id, sessionId, task, referenceAnswer, scale,
      llmScores: [], humanScores: [],
      createdAt: Date.now(),
    };
    records.set(id, record);
    if (!bySession.has(sessionId)) bySession.set(sessionId, new Set());
    bySession.get(sessionId).add(id);
    return id;
  }

  function normalizeScores(scale, scores) {
    if (scale === 'knowledge') return validateKnowledgeScores(scores);
    if (scale === 'diagnosis') return { score: validateDiagnosisScore(scores?.score ?? scores) };
    if (scale === 'testHelpfulness') return { score: validateTestHelpfulnessScore(scores?.score ?? scores) };
    throw new RangeError('unknown scale');
  }

  function addLlmScore(recordId, scores) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    const normalized = normalizeScores(rec.scale, scores);
    rec.llmScores.push({ scores: normalized, at: Date.now() });
    return normalized;
  }

  function addHumanScore(recordId, reviewerId, scores) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    if (typeof reviewerId !== 'string' || reviewerId.length === 0) throw new TypeError('reviewerId required');
    const normalized = normalizeScores(rec.scale, scores);
    rec.humanScores.push({ reviewerId, scores: normalized, at: Date.now() });
    return normalized;
  }

  function summarizeRecord(recordId) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    const llm = rec.llmScores.map((x) => x.scores);
    const human = rec.humanScores.map((x) => x.scores);
    const result = {
      recordId,
      scale: rec.scale,
      task: rec.task,
      llmCount: llm.length,
      humanCount: human.length,
    };
    if (rec.scale === 'knowledge') {
      result.llmMean = meanKnowledge(llm);
      result.humanMean = meanKnowledge(human);
    } else {
      result.llmMean = meanScalar(llm);
      result.humanMean = meanScalar(human);
    }
    result.humanConsensus = consensusFor(recordId);
    result.llmLatest = rec.llmScores.length === 0 ? null : rec.llmScores[rec.llmScores.length - 1].scores;
    return result;
  }

  function meanKnowledge(rows) {
    if (rows.length === 0) return null;
    const out = {};
    for (const dim of KNOWLEDGE_DIMENSIONS) {
      out[dim] = rows.reduce((a, r) => a + r[dim], 0) / rows.length;
    }
    return out;
  }

  function meanScalar(rows) {
    if (rows.length === 0) return null;
    return rows.reduce((a, r) => a + r.score, 0) / rows.length;
  }

  // 盲法多评审者共识：多数票；知识量表按维度分别聚合，平票返回 null。
  function consensusFor(recordId) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    if (rec.humanScores.length === 0) return null;
    if (rec.scale === 'knowledge') {
      const out = {};
      for (const dim of KNOWLEDGE_DIMENSIONS) {
        out[dim] = consensusOf(rec.humanScores.map((h) => h.scores[dim]));
      }
      return out;
    }
    return consensusOf(rec.humanScores.map((h) => h.scores.score));
  }

  // 一致性：同一记录的评审者分值先聚合成类别计数，再按条目（知识按五维）计算 Fleiss kappa。
  // 少于两名评审者无法计算，返回 insufficient-data 而不是抛错。
  function agreementFor(recordId) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    const human = rec.humanScores;
    const base = { recordId, scale: rec.scale, reviewers: human.length, threshold: agreementThreshold };
    if (human.length < 2) {
      const perDimension = rec.scale === 'knowledge'
        ? Object.fromEntries(KNOWLEDGE_DIMENSIONS.map((dim) => [dim, null]))
        : undefined;
      return { ...base, kappa: null, perDimension, verdict: 'insufficient-data' };
    }
    if (rec.scale === 'knowledge') {
      const items = KNOWLEDGE_DIMENSIONS.map(
        (dim) => scoresToCountMatrix([human.map((h) => h.scores[dim])], KNOWLEDGE_CATEGORIES)[0],
      );
      const kappa = fleissKappa(items);
      const perDimension = Object.fromEntries(
        KNOWLEDGE_DIMENSIONS.map((dim, index) => [dim, fleissKappa([items[index]])]),
      );
      return { ...base, kappa, perDimension, verdict: agreementVerdict(kappa, agreementThreshold) };
    }
    const categories = SCALES[rec.scale].categories;
    // 关键修复：整条记录是“一个条目”，评审者分值聚合成该条目的类别计数；
    // 不能把每位评审者当成独立条目（那样每项只有 1 次评分，Fleiss kappa 无法定义）。
    const item = scoresToCountMatrix([human.map((h) => h.scores.score)], categories)[0];
    const kappa = fleissKappa([item]);
    return { ...base, kappa, verdict: agreementVerdict(kappa, agreementThreshold) };
  }

  // 跨轮重复运行稳定性：同一会话内每条诊断记录取其最新 LLM 分，命中参考答案记 1，否则 0。
  function stabilityFor(sessionId) {
    const ids = bySession.get(sessionId);
    if (!ids || ids.size === 0) return { rounds: 0, range: null, verdict: 'insufficient-data', accuracies: [] };
    const accuracies = [];
    for (const id of ids) {
      const rec = records.get(id);
      if (rec.scale === 'diagnosis' && rec.llmScores.length > 0) {
        const last = rec.llmScores[rec.llmScores.length - 1].scores.score;
        accuracies.push(last === 5 ? 1 : 0);
      }
    }
    if (accuracies.length < 2) {
      return { rounds: accuracies.length, range: null, verdict: 'insufficient-data', accuracies };
    }
    const range = stabilityRange(accuracies);
    return {
      rounds: accuracies.length,
      range,
      verdict: range <= stabilityThreshold ? 'stable' : 'unstable',
      accuracies,
    };
  }

  function listRecords(sessionId) {
    const ids = bySession.get(sessionId);
    if (!ids) return [];
    return [...ids].map((id) => {
      const r = records.get(id);
      return { id: r.id, task: r.task, scale: r.scale, llmCount: r.llmScores.length, humanCount: r.humanScores.length };
    });
  }

  function matchesRecordReference(recordId, outputText) {
    const rec = records.get(recordId);
    if (!rec) throw new Error(`unknown record ${recordId}`);
    return matchesReference(rec.referenceAnswer, outputText);
  }

  function observeEvent(session, event) {
    if (!event || typeof event.type !== 'string') return;
    events.push({ sessionId: session?.id ?? null, type: event.type, at: Date.now() });
    if (events.length > 5000) events.splice(0, events.length - 5000);
  }

  return {
    registerRecord,
    addLlmScore,
    addHumanScore,
    summarizeRecord,
    agreementFor,
    consensusFor,
    stabilityFor,
    listRecords,
    matchesRecordReference,
    observeEvent,
    getEventCount: () => events.length,
    config: { agreementThreshold, stabilityThreshold },
  };
}

export function apply(ctx, config = {}) {
  const service = createFeedbackService(config);
  ctx.provide(SERVICE_NAME, service);
  if (typeof ctx.on === 'function') {
    // global: true 让监听器不受作用域过滤限制，根上下文能观察到宿主创建的每个真实会话事件。
    ctx.on('session/event', (session, event) => {
      try { service.observeEvent(session, event); } catch { /* 观察失败不影响主流程 */ }
    }, { global: true });
  }
  return service;
}