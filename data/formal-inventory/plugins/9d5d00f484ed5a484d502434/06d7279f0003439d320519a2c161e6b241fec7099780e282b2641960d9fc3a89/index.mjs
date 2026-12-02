// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'med-eval-consistency-triage';
export const inject = [];

const PREFIX = 'medEvalConsistencyTriage';

// ---------------------------------------------------------------------------
// 固定词表（来自论文 Extended Data Table 3 的 refined 35 词表）
// ---------------------------------------------------------------------------
const HEDGE_TERMS = Object.freeze([
  'may', 'might', 'could', 'suggest', 'suggests', 'suggesting', 'indicate',
  'indicates', 'appear', 'appears', 'seem', 'seems', 'suspect', 'suspected',
  'possible', 'possibly', 'probable', 'probably', 'likely', 'unlikely',
  'potential', 'potentially', 'presumed', 'uncertain', 'unclear',
  'questionable', 'equivocal', 'improbable', 'doubtful', 'suggestive',
  'approximate', 'perhaps', 'maybe', 'presumably', 'apparently'
]);

// 临床概念词表：论文使用 UMLS TUI 白名单 + scispaCy 实体链接。
// 此处为无依赖近似：固定词表匹配，仅用于 ConceptDensity 的探索性度量。
const CLINICAL_TERMS = Object.freeze([
  'pain', 'fever', 'cough', 'nausea', 'vomiting', 'diarrhea', 'dyspnea',
  'tachycardia', 'hypotension', 'hypertension', 'tachypnea', 'hypoxia',
  'appendicitis', 'cholecystitis', 'diverticulitis', 'pancreatitis',
  'pneumonia', 'embolism', 'infection', 'sepsis', 'stroke', 'infarction',
  'tumor', 'carcinoma', 'malignancy', 'fracture', 'hemorrhage', 'edema',
  'abdomen', 'abdominal', 'chest', 'thorax', 'liver', 'hepatic', 'renal',
  'kidney', 'gallbladder', 'appendix', 'pancreas', 'lung', 'pulmonary',
  'cardiac', 'heart', 'brain', 'neurologic', 'urinary', 'bladder',
  'blood', 'serum', 'urine', 'culture', 'biopsy', 'ct', 'mri', 'radiograph',
  'ultrasound', 'ecg', 'ekg', 'endoscopy', 'surgery', 'resection',
  'antibiotic', 'ceftriaxone', 'metronidazole', 'morphine', 'insulin',
  'heparin', 'warfarin', 'aspirin', 'steroid', 'chemotherapy',
  'leukocyte', 'leukocytes', 'neutrophil', 'neutrophils', 'platelet',
  'hemoglobin', 'creatinine', 'lipase', 'amylase', 'bilirubin', 'lactate',
  'inr', 'glucose', 'sodium', 'potassium', 'diagnosis', 'differential'
]);

const HEDGE_SET = new Set(HEDGE_TERMS);
const CLINICAL_SET = new Set(CLINICAL_TERMS);

// ---------------------------------------------------------------------------
// 纯逻辑函数
// ---------------------------------------------------------------------------

/** 分词：小写化，按非字母数字切分，丢弃空串。 */
export function tokenize(text) {
  if (typeof text !== 'string') {
    throw new TypeError('tokenize: text must be a string');
  }
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
}

/** LingCert = 1 - h/(k+eps)，eps=1。h 为命中对冲词数，k 为词数。 */
export function lingCert(text) {
  const tokens = tokenize(text);
  const k = tokens.length;
  let h = 0;
  for (const t of tokens) {
    if (HEDGE_SET.has(t)) h += 1;
  }
  return 1 - h / (k + 1);
}

/** ConceptDensity = |Tcore| / |T|，T 为有效 token，Tcore 为命中临床词表的 token。 */
export function conceptDensity(text) {
  const tokens = tokenize(text);
  if (tokens.length === 0) return 0;
  let core = 0;
  for (const t of tokens) {
    if (CLINICAL_SET.has(t)) core += 1;
  }
  return core / tokens.length;
}

/**
 * ProbScore = exp( (1/k) * sum logP(t_i) )。
 * 输入为每次运行的 token 对数概率数组（自然对数，<= 0）。
 * 空数组返回 null（无法估计）。
 */
export function probScore(logProbs) {
  if (!Array.isArray(logProbs)) {
    throw new TypeError('probScore: logProbs must be an array');
  }
  if (logProbs.length === 0) return null;
  let sum = 0;
  for (const lp of logProbs) {
    if (typeof lp !== 'number' || !Number.isFinite(lp)) {
      throw new TypeError('probScore: every logProb must be a finite number');
    }
    if (lp > 0) {
      throw new RangeError('probScore: logProb must be <= 0');
    }
    sum += lp;
  }
  return Math.exp(sum / logProbs.length);
}

/** 余弦相似度；任一向量为零向量时返回 0。 */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity: inputs must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('cosineSimilarity: vectors must have equal length');
  }
  if (a.length === 0) {
    throw new RangeError('cosineSimilarity: vectors must be non-empty');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  let identical = true;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x !== y) identical = false;
    if (typeof x !== 'number' || !Number.isFinite(x)) {
      throw new TypeError('cosineSimilarity: vector a must contain finite numbers');
    }
    if (typeof y !== 'number' || !Number.isFinite(y)) {
      throw new TypeError('cosineSimilarity: vector b must contain finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  // 相同输入的余弦在数学上恰为 1；避免 sqrt(na)*sqrt(na) 的浮点误差
  // 让“完全一致”被判为非 1（会影响 ConsistencyDx 的阈值判定）。
  if (identical) return 1;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Consistency = clip( mean_{i<j} cos(e_i, e_j), 0, 1 )。
 * 少于 2 个向量时返回 null（无法估计跨运行一致性）。
 */
export function consistency(embeddings) {
  if (!Array.isArray(embeddings)) {
    throw new TypeError('consistency: embeddings must be an array');
  }
  const n = embeddings.length;
  if (n < 2) return null;
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      sum += cosineSimilarity(embeddings[i], embeddings[j]);
      pairs += 1;
    }
  }
  const mean = sum / pairs;
  return Math.min(1, Math.max(0, mean));
}

/**
 * 确定性哈希嵌入：把文本映射为固定维度单位向量。
 * 这是无依赖的替代实现，不等价于 all-MiniLM 语义编码器；
 * 仅用于在无外部模型时提供可复现的相似度代理。
 */
export function hashEmbedding(text, dim = 64) {
  if (typeof text !== 'string') {
    throw new TypeError('hashEmbedding: text must be a string');
  }
  if (!Number.isInteger(dim) || dim <= 0) {
    throw new RangeError('hashEmbedding: dim must be a positive integer');
  }
  const vec = new Array(dim).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) return vec;
  for (const tok of tokens) {
    const digest = createHash('sha256').update(tok).digest();
    const idx = digest.readUInt32BE(0) % dim;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  return vec;
}

/**
 * 准确率-覆盖率分析：给定 [{score, correct}] 与阈值网格，
 * 返回每个阈值下的 coverage 与 retainedAccuracy。
 * 保留条件为 score >= threshold。
 */
export function accuracyCoverage(cases, thresholds) {
  if (!Array.isArray(cases)) {
    throw new TypeError('accuracyCoverage: cases must be an array');
  }
  if (!Array.isArray(thresholds)) {
    throw new TypeError('accuracyCoverage: thresholds must be an array');
  }
  for (const c of cases) {
    if (c === null || typeof c !== 'object') {
      throw new TypeError('accuracyCoverage: each case must be an object');
    }
    if (typeof c.score !== 'number' || !Number.isFinite(c.score)) {
      throw new TypeError('accuracyCoverage: case.score must be a finite number');
    }
    if (typeof c.correct !== 'boolean') {
      throw new TypeError('accuracyCoverage: case.correct must be a boolean');
    }
  }
  const total = cases.length;
  return thresholds.map((th) => {
    if (typeof th !== 'number' || !Number.isFinite(th)) {
      throw new TypeError('accuracyCoverage: threshold must be a finite number');
    }
    let retained = 0;
    let retainedCorrect = 0;
    for (const c of cases) {
      if (c.score >= th) {
        retained += 1;
        if (c.correct) retainedCorrect += 1;
      }
    }
    return {
      threshold: th,
      coverage: total === 0 ? 0 : retained / total,
      retainedAccuracy: retained === 0 ? null : retainedCorrect / retained,
      retainedCount: retained,
      retainedErrors: retained - retainedCorrect
    };
  });
}

/**
 * 分流：score >= threshold 进入 autonomous，否则 deferred。
 * 返回计数与残余自主错误数（需要 correct 标签）。
 */
export function triage(cases, threshold) {
  if (!Array.isArray(cases)) {
    throw new TypeError('triage: cases must be an array');
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new TypeError('triage: threshold must be a finite number');
  }
  let autonomous = 0;
  let autonomousCorrect = 0;
  let deferred = 0;
  let deferredCorrect = 0;
  for (const c of cases) {
    if (c === null || typeof c !== 'object') {
      throw new TypeError('triage: each case must be an object');
    }
    if (typeof c.score !== 'number' || !Number.isFinite(c.score)) {
      throw new TypeError('triage: case.score must be a finite number');
    }
    if (typeof c.correct !== 'boolean') {
      throw new TypeError('triage: case.correct must be a boolean');
    }
    if (c.score >= threshold) {
      autonomous += 1;
      if (c.correct) autonomousCorrect += 1;
    } else {
      deferred += 1;
      if (c.correct) deferredCorrect += 1;
    }
  }
  return {
    threshold,
    autonomous,
    autonomousCorrect,
    autonomousErrors: autonomous - autonomousCorrect,
    deferred,
    deferredCorrect,
    deferredErrors: deferred - deferredCorrect
  };
}

/**
 * 从一组运行记录计算一个病例的全部可靠性指标。
 * runs: [{ dxText, rText, dxLogProbs?, rLogProbs?, dxEmbedding?, rEmbedding? }]
 */
export function evaluateCase(runs) {
  if (!Array.isArray(runs)) {
    throw new TypeError('evaluateCase: runs must be an array');
  }
  if (runs.length === 0) {
    throw new RangeError('evaluateCase: at least one run is required');
  }
  const dxEmb = [];
  const rEmb = [];
  // ProbScore 是病例级 token 概率的几何均值，须跨运行汇总全部 token 的对数概率，
  // 不能先对每次运行求几何均值再做算术平均（两者在概率不等时不同）。
  const dxLog = [];
  const rLog = [];
  const dxLing = [];
  const rLing = [];
  const dxConc = [];
  const rConc = [];
  for (const run of runs) {
    if (run === null || typeof run !== 'object') {
      throw new TypeError('evaluateCase: each run must be an object');
    }
    const dxText = typeof run.dxText === 'string' ? run.dxText : '';
    const rText = typeof run.rText === 'string' ? run.rText : '';
    dxEmb.push(Array.isArray(run.dxEmbedding) ? run.dxEmbedding : hashEmbedding(dxText));
    rEmb.push(Array.isArray(run.rEmbedding) ? run.rEmbedding : hashEmbedding(rText));
    if (Array.isArray(run.dxLogProbs)) {
      for (const lp of run.dxLogProbs) dxLog.push(lp);
    }
    if (Array.isArray(run.rLogProbs)) {
      for (const lp of run.rLogProbs) rLog.push(lp);
    }
    dxLing.push(lingCert(dxText));
    rLing.push(lingCert(rText));
    dxConc.push(conceptDensity(dxText));
    rConc.push(conceptDensity(rText));
  }
  const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
  return {
    runCount: runs.length,
    consistencyDx: consistency(dxEmb),
    consistencyR: consistency(rEmb),
    probScoreDx: probScore(dxLog),
    probScoreR: probScore(rLog),
    lingCertDx: mean(dxLing),
    lingCertR: mean(rLing),
    conceptDensityDx: mean(dxConc),
    conceptDensityR: mean(rConc)
  };
}

// ---------------------------------------------------------------------------
// 事件流解析：从 assistant 消息中提取 Dx / Reasoning 运行记录
// ---------------------------------------------------------------------------

/**
 * 提取 assistant 消息里的纯文本块。
 * 非文本块（tool call、reasoning 增量等）一律忽略，返回空串表示无文本。
 */
export function assistantTextOf(event) {
  const content = event && event.data && event.data.message
    ? event.data.message.content
    : null;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

/**
 * 解析病例输出契约："Diagnosis: ... Reasoning: ..."。
 * 缺少 Diagnosis 标签或诊断内容为空时返回 null（不登记运行）。
 * Reasoning 缺省时用空串，保留 ConsistencyR / LingCertR 的语义（空文本 → 零向量）。
 */
export function parseDiagnosisRun(text) {
  if (typeof text !== 'string') return null;
  const dxLabel = /diagnosis\s*:/i.exec(text);
  if (!dxLabel) return null;
  const rest = text.slice(dxLabel.index + dxLabel[0].length);
  const rLabel = /reasoning\s*:/i.exec(rest);
  const dxText = (rLabel ? rest.slice(0, rLabel.index) : rest).trim();
  const rText = rLabel ? rest.slice(rLabel.index + rLabel[0].length).trim() : '';
  if (dxText.length === 0) return null;
  return { dxText, rText };
}

/**
 * 读取当前 scope 中已经提供的同名服务。
 * 插件可能在同一个 profile 内被 apply 多次（热重载、测试重入）；
 * 重复 ctx.provide 会抛错，因此复用既有实例并保持监听器只注册一次。
 */
function existingService(ctx) {
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(`${PREFIX}Service`);
      if (found && typeof found === 'object') return found;
    }
  } catch {
    // 尚未提供（或当前 scope 不可见）时继续走首次装配路径。
  }
  return null;
}

// ---------------------------------------------------------------------------
// DSH 插件装配
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const existing = existingService(ctx);
  if (existing) return existing;
  const threshold = typeof cfg.threshold === 'number' && Number.isFinite(cfg.threshold)
    ? cfg.threshold
    : 0.9;
  const expectedRuns = Number.isInteger(cfg.expectedRuns) && cfg.expectedRuns >= 2
    ? cfg.expectedRuns
    : 5;

  // 每个 sessionId 累积运行记录
  const runsBySession = new Map();
  const evaluations = new Map();
  // 已观察过的 assistant 消息（sessionId:turn:step），防止同一消息重复登记
  const observedRuns = new Set();

  const service = {
    threshold,
    expectedRuns,
    recordRun(sessionId, run) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError(`${PREFIX}.recordRun: sessionId must be a non-empty string`);
      }
      if (run === null || typeof run !== 'object') {
        throw new TypeError(`${PREFIX}.recordRun: run must be an object`);
      }
      const list = runsBySession.get(sessionId) ?? [];
      list.push(run);
      runsBySession.set(sessionId, list);
      return list.length;
    },
    evaluate(sessionId) {
      const list = runsBySession.get(sessionId);
      if (!list || list.length === 0) return null;
      const result = evaluateCase(list);
      evaluations.set(sessionId, result);
      return result;
    },
    getEvaluation(sessionId) {
      return evaluations.get(sessionId) ?? null;
    },
    decide(sessionId) {
      const ev = evaluations.get(sessionId) ?? service.evaluate(sessionId);
      if (!ev || ev.consistencyDx === null) {
        return { decision: 'deferred', reason: 'insufficient-runs', consistencyDx: null };
      }
      return ev.consistencyDx >= threshold
        ? { decision: 'autonomous', reason: 'consistency-above-threshold', consistencyDx: ev.consistencyDx }
        : { decision: 'deferred', reason: 'consistency-below-threshold', consistencyDx: ev.consistencyDx };
    },
    accuracyCoverage(cases, thresholds) {
      return accuracyCoverage(cases, thresholds);
    },
    triage(cases, th) {
      return triage(cases, typeof th === 'number' ? th : threshold);
    },
    reset(sessionId) {
      runsBySession.delete(sessionId);
      evaluations.delete(sessionId);
      for (const key of observedRuns) {
        if (key.startsWith(`${sessionId}:`)) observedRuns.delete(key);
      }
    }
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event) return;
        const sessionId = session.id ?? session.sessionId;
        if (typeof sessionId !== 'string' || sessionId.length === 0) return;
        const data = event.data ?? {};

        // 主路径：观察真实 assistant 输出，自动登记每次独立运行。
        // 输出契约中的 Diagnosis/Reasoning 直接映射到 Dx/R 指标。
        if (event.type === 'assistant/message') {
          const parsed = parseDiagnosisRun(assistantTextOf(event));
          if (!parsed) return;
          const key = `${sessionId}:${data.turn}:${data.step}`;
          if (observedRuns.has(key)) return;
          observedRuns.add(key);
          const list = runsBySession.get(sessionId) ?? [];
          list.push({ dxText: parsed.dxText, rText: parsed.rText });
          runsBySession.set(sessionId, list);
          if (list.length >= 2) {
            evaluations.set(sessionId, evaluateCase(list));
          }
          return;
        }

        // 辅助路径：回合/步骤结束时刷新已登记运行的评估，
        // 覆盖宿主自行 recordRun 的场景，也保证事件驱动评估与最新运行一致。
        if (event.type === 'turn/end' || event.type === 'step/end') {
          const list = runsBySession.get(sessionId);
          if (list && list.length >= 2) {
            evaluations.set(sessionId, evaluateCase(list));
          }
        }
      } catch {
        // 观察者绝不能打断宿主 agent loop：解析/评估失败仅跳过本次事件。
      }
    });
  }

  return service;
}

export default { name, inject, apply };
