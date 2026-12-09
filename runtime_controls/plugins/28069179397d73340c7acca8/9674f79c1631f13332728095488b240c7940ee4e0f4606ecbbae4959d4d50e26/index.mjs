// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'rareagents-dynamic-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'rareagents-dynamic-memory';
const DEFAULT_TOP_K = 5;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_CONTEXT_CHARS = 4000;

/* ----------------------------- 纯逻辑函数 ----------------------------- */

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

/** 校验并归一化向量；返回新数组，不修改入参。 */
export function normalizeVector(vec) {
  if (!Array.isArray(vec)) throw new TypeError('vector must be an array');
  if (vec.length === 0) throw new RangeError('vector must not be empty');
  const out = new Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i];
    assertFiniteNumber(v, `vector[${i}]`);
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) throw new RangeError('vector must not be all zeros');
  for (let i = 0; i < out.length; i += 1) out[i] /= norm;
  return out;
}

/** 余弦相似度；两向量须同维且非零。 */
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new TypeError('vectors must be arrays');
  if (a.length !== b.length) throw new RangeError('vectors must have equal length');
  if (a.length === 0) throw new RangeError('vectors must not be empty');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    assertFiniteNumber(a[i], `a[${i}]`);
    assertFiniteNumber(b[i], `b[${i}]`);
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) throw new RangeError('vectors must not be all zeros');
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Top-K 最近邻检索。
 * entries: [{ id, vector, ... }]
 * 返回 [{ id, label, score, exact, entry }]，按 score 降序；同分按 id 字典序升序保证确定性。
 * label 是 entry.label 的扁平副本，便于调用方直接展示；嵌套 entry 保留完整记忆。
 * 与查询向量逐分量完全相同的记忆视为精确命中并优先于近似同分项：近邻余弦在双精度下
 * 可能无法区分（差值低于 1e-16），若不显式优先精确命中，排序会退化为 id 噪声。
 * 没有向量数组的记忆条目（例如未带 embedding 写回的决策）不是向量检索候选，
 * 直接跳过；它们仍保留在记忆库中，不能使已有有效病例的检索整体失败。
 */
export function topKSimilar(queryVector, entries, k = DEFAULT_TOP_K) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be a non-negative integer');
  const q = normalizeVector(queryVector);
  const scored = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new TypeError('entry.id must be a non-empty string');
    }
    if (!Array.isArray(entry.vector)) continue;
    if (entry.vector.length !== q.length) {
      throw new RangeError(`entry ${entry.id} vector dimension mismatch`);
    }
    const v = normalizeVector(entry.vector);
    let dot = 0;
    for (let i = 0; i < q.length; i += 1) dot += q[i] * v[i];
    const exact = v.every((component, i) => component === q[i]);
    scored.push({ id: entry.id, label: entry.label, score: dot, exact, entry });
  }
  scored.sort((x, y) => (Number(y.exact) - Number(x.exact))
    || (y.score - x.score)
    || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return scored.slice(0, k);
}

/**
 * 纵向检索：给定按时间升序的就诊记录，返回第 n 次就诊之前的全部记录。
 * visits: [{ visitId, ... }]，n 为 1-based 当前就诊序号。
 */
export function longitudinalHistory(visits, n) {
  if (!Array.isArray(visits)) throw new TypeError('visits must be an array');
  if (!Number.isInteger(n) || n < 1) throw new RangeError('n must be a positive integer');
  const prior = visits.slice(0, Math.min(n - 1, visits.length));
  return prior.map((v) => ({ ...v }));
}

/** 从既往就诊记录中汇总去重后的用药集合（保持首次出现顺序）。 */
export function collectPriorMedications(visits) {
  if (!Array.isArray(visits)) throw new TypeError('visits must be an array');
  const seen = new Set();
  const out = [];
  for (const visit of visits) {
    if (!visit || typeof visit !== 'object') throw new TypeError('visit must be an object');
    const meds = visit.medications;
    if (meds === undefined) continue;
    if (!Array.isArray(meds)) throw new TypeError('visit.medications must be an array');
    for (const m of meds) {
      if (typeof m !== 'string' || m.length === 0) throw new TypeError('medication must be a non-empty string');
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
  }
  return out;
}

/** 生成去重键：同一输入与同一决策视为重复写入。 */
export function dedupeKey(inputKey, decisionKey) {
  if (typeof inputKey !== 'string' || inputKey.length === 0) throw new TypeError('inputKey must be a non-empty string');
  if (typeof decisionKey !== 'string' || decisionKey.length === 0) throw new TypeError('decisionKey must be a non-empty string');
  return `${inputKey}\u0000${decisionKey}`;
}

/** 容量裁剪：保留最近写入的 maxEntries 条（数组尾部为最新）。 */
export function trimToCapacity(entries, maxEntries) {
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  if (!Number.isInteger(maxEntries) || maxEntries < 0) throw new RangeError('maxEntries must be a non-negative integer');
  if (entries.length <= maxEntries) return entries.slice();
  return entries.slice(entries.length - maxEntries);
}

/** 将检索结果渲染为提示文本，超长时截断并标注。 */
export function renderDiagnosisContext(hits, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  if (!Array.isArray(hits)) throw new TypeError('hits must be an array');
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new RangeError('maxChars must be a non-negative integer');
  if (hits.length === 0) return '';
  const lines = hits.map((h, i) => {
    const label = h.entry && typeof h.entry.label === 'string' ? h.entry.label : h.id;
    const dx = h.entry && typeof h.entry.diagnosis === 'string' ? h.entry.diagnosis : 'unknown';
    return `${i + 1}. [${label}] diagnosis: ${dx} (similarity ${h.score.toFixed(4)})`;
  });
  const text = lines.join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 20))}\n...[truncated]`;
}

/** 将纵向病史渲染为提示文本。 */
export function renderTreatmentContext(priorVisits, priorMeds, maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  if (!Array.isArray(priorVisits)) throw new TypeError('priorVisits must be an array');
  if (!Array.isArray(priorMeds)) throw new TypeError('priorMeds must be an array');
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new RangeError('maxChars must be a non-negative integer');
  if (priorVisits.length === 0 && priorMeds.length === 0) return '';
  const parts = [];
  if (priorVisits.length > 0) {
    parts.push(`prior visits: ${priorVisits.length}`);
    for (const v of priorVisits) {
      const id = typeof v.visitId === 'string' ? v.visitId : 'unknown';
      const dx = Array.isArray(v.diagnoses) ? v.diagnoses.join('; ') : '';
      parts.push(`- ${id}: ${dx}`);
    }
  }
  if (priorMeds.length > 0) parts.push(`prior medications: ${priorMeds.join(', ')}`);
  const text = parts.join('\n');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 20))}\n...[truncated]`;
}

/* ----------------------------- 记忆库 ----------------------------- */

function createStore() {
  return new Map(); // namespace -> { cases: [], visits: Map<patientId, []>, seen: Set }
}

function getBucket(store, namespace) {
  if (typeof namespace !== 'string' || namespace.length === 0) {
    throw new TypeError('namespace must be a non-empty string');
  }
  let bucket = store.get(namespace);
  if (!bucket) {
    bucket = { cases: [], visits: new Map(), seen: new Set() };
    store.set(namespace, bucket);
  }
  return bucket;
}

/* ----------------------------- 插件入口 ----------------------------- */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required to expose the memory service');
  }

  const topK = config.topK === undefined ? DEFAULT_TOP_K : config.topK;
  if (!Number.isInteger(topK) || topK < 0) throw new RangeError('config.topK must be a non-negative integer');
  const maxEntries = config.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : config.maxEntries;
  if (!Number.isInteger(maxEntries) || maxEntries < 0) throw new RangeError('config.maxEntries must be a non-negative integer');
  const maxContextChars = config.maxContextChars === undefined ? DEFAULT_MAX_CONTEXT_CHARS : config.maxContextChars;
  if (!Number.isInteger(maxContextChars) || maxContextChars < 0) throw new RangeError('config.maxContextChars must be a non-negative integer');

  const store = createStore();
  const pending = new Map(); // namespace -> { diagnosis?: hits, treatment?: {visits, meds} }

  function setPending(namespace, patch) {
    const cur = pending.get(namespace) || {};
    pending.set(namespace, { ...cur, ...patch });
  }

  const service = {
    /** 写入一条带向量的病例记忆。 */
    addCase(namespace, entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
      if (typeof entry.id !== 'string' || entry.id.length === 0) throw new TypeError('entry.id must be a non-empty string');
      const vector = normalizeVector(entry.vector);
      const bucket = getBucket(store, namespace);
      const key = dedupeKey(entry.id, typeof entry.diagnosis === 'string' ? entry.diagnosis : '');
      if (bucket.seen.has(key)) return false;
      bucket.seen.add(key);
      bucket.cases.push({ ...entry, vector });
      bucket.cases = trimToCapacity(bucket.cases, maxEntries);
      return true;
    },

    /** 诊断检索：Top-K 相似病例，并登记为待注入上下文。 */
    retrieveDiagnosis(namespace, queryVector, k = topK) {
      const bucket = getBucket(store, namespace);
      const hits = topKSimilar(queryVector, bucket.cases, k);
      setPending(namespace, { diagnosis: hits });
      return hits;
    },

    /** 追加一次就诊记录（按患者 ID 归档）。 */
    addVisit(namespace, patientId, visit) {
      if (typeof patientId !== 'string' || patientId.length === 0) throw new TypeError('patientId must be a non-empty string');
      if (!visit || typeof visit !== 'object') throw new TypeError('visit must be an object');
      const bucket = getBucket(store, namespace);
      const list = bucket.visits.get(patientId) || [];
      list.push({ ...visit });
      bucket.visits.set(patientId, trimToCapacity(list, maxEntries));
      return list.length;
    },

    /** 治疗检索：取第 n 次就诊之前的记录与既往用药，并登记为待注入上下文。 */
    retrieveTreatment(namespace, patientId, n) {
      if (typeof patientId !== 'string' || patientId.length === 0) throw new TypeError('patientId must be a non-empty string');
      const bucket = getBucket(store, namespace);
      const all = bucket.visits.get(patientId) || [];
      const priorVisits = longitudinalHistory(all, n);
      const priorMeds = collectPriorMedications(priorVisits);
      setPending(namespace, { treatment: { visits: priorVisits, meds: priorMeds } });
      return { priorVisits, priorMeds };
    },

    /** 决策后写回：以 (输入 R, 决策 A) 追加记忆。 */
    recordDecision(namespace, inputKey, decisionKey, extra = {}) {
      const key = dedupeKey(inputKey, decisionKey);
      const bucket = getBucket(store, namespace);
      if (bucket.seen.has(key)) return false;
      bucket.seen.add(key);
      bucket.cases.push({
        id: `decision-${randomUUID()}`,
        label: inputKey,
        diagnosis: decisionKey,
        // 未提供 embedding 的决策仍然保留为记忆，但不参与向量 Top-K（见 topKSimilar）。
        vector: Array.isArray(extra.vector) ? normalizeVector(extra.vector) : null,
        recordedAt: Date.now(),
      });
      bucket.cases = trimToCapacity(bucket.cases, maxEntries);
      return true;
    },

    /** 读取当前待注入上下文（不修改状态）。 */
    peekPending(namespace) {
      return pending.get(namespace) || {};
    },

    /** 清空待注入上下文。 */
    clearPending(namespace) {
      pending.delete(namespace);
    },

    stats(namespace) {
      const bucket = store.get(namespace);
      if (!bucket) return { cases: 0, patients: 0 };
      return { cases: bucket.cases.length, patients: bucket.visits.size };
    },
  };

  // 宿主代码必须能通过 ctx.reflect.get('rareagents-dynamic-memory') 取到该服务；
  // 只 return 服务对象不会注册服务，随 fiber 卸载自动注销。
  ctx.provide(PREFIX, service);

  ctx.systemPrompt.context({
    name: `${PREFIX}:retrieved-memory`,
    order: 40,
    text: () => {
      const blocks = [];
      for (const [namespace, p] of pending.entries()) {
        if (p.diagnosis && p.diagnosis.length > 0) {
          const body = renderDiagnosisContext(p.diagnosis, maxContextChars);
          if (body) blocks.push(`[${namespace}] similar prior cases:\n${body}`);
        }
        if (p.treatment) {
          const body = renderTreatmentContext(p.treatment.visits, p.treatment.meds, maxContextChars);
          if (body) blocks.push(`[${namespace}] longitudinal history:\n${body}`);
        }
      }
      if (blocks.length === 0) return '';
      return `Retrieved long-term memory (advisory context only; verify before use):\n${blocks.join('\n\n')}`;
    },
  });

  return service;
}

export default { name, inject, apply };