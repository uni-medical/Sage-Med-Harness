// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'confagents-context-pipeline';
export const inject = ['systemPrompt'];

const PREFIX = 'confagents-context-pipeline';
const SERVICE = `${PREFIX}:service`;
const SECTION = `${PREFIX}:context`;

/* ------------------------- 纯逻辑：分词与相似度 ------------------------- */

export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('tokenize: text must be a string');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export function termFrequency(text) {
  const tf = new Map();
  for (const t of tokenize(text)) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

export function cosineSimilarity(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    throw new TypeError('cosineSimilarity: inputs must be strings');
  }
  const ta = termFrequency(a);
  const tb = termFrequency(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let dot = 0;
  for (const [term, count] of ta) {
    const other = tb.get(term);
    if (other) dot += count * other;
  }
  let na = 0;
  for (const c of ta.values()) na += c * c;
  let nb = 0;
  for (const c of tb.values()) nb += c * c;
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/* --------------------- 纯逻辑：校准集选择与 CP 阈值 --------------------- */

export function selectCalibrationSet(query, pool, n) {
  if (typeof query !== 'string') throw new TypeError('selectCalibrationSet: query must be a string');
  if (!Array.isArray(pool)) throw new TypeError('selectCalibrationSet: pool must be an array');
  if (!Number.isInteger(n) || n <= 0) throw new RangeError('selectCalibrationSet: n must be a positive integer');
  const scored = [];
  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i];
    if (!item || typeof item.text !== 'string') {
      throw new TypeError(`selectCalibrationSet: pool[${i}].text must be a string`);
    }
    scored.push({ index: i, item, score: cosineSimilarity(query, item.text) });
  }
  scored.sort((x, y) => (y.score - x.score) || (x.index - y.index));
  return scored.slice(0, Math.min(n, scored.length)).map((s) => ({ ...s.item, similarity: s.score }));
}

export function nonConformityScores(calibrationSet, probabilities) {
  if (!Array.isArray(calibrationSet)) throw new TypeError('nonConformityScores: calibrationSet must be an array');
  if (!probabilities || typeof probabilities !== 'object') {
    throw new TypeError('nonConformityScores: probabilities must be an object');
  }
  const scores = [];
  for (let i = 0; i < calibrationSet.length; i += 1) {
    const item = calibrationSet[i];
    if (!item || typeof item.label !== 'string') {
      throw new TypeError(`nonConformityScores: calibrationSet[${i}].label must be a string`);
    }
    const p = probabilities[item.label];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      throw new RangeError(`nonConformityScores: missing or invalid probability for label ${item.label}`);
    }
    scores.push(1 - p);
  }
  return scores;
}

export function conformalQuantile(scores, alpha) {
  if (!Array.isArray(scores)) throw new TypeError('conformalQuantile: scores must be an array');
  if (scores.length === 0) throw new RangeError('conformalQuantile: scores must be non-empty');
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError('conformalQuantile: alpha must be in (0,1)');
  }
  for (const s of scores) {
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new TypeError('conformalQuantile: scores must be finite numbers');
    }
  }
  const sorted = [...scores].sort((a, b) => a - b);
  const n = sorted.length;
  const rank = Math.ceil((n + 1) * (1 - alpha));
  const clamped = Math.min(Math.max(rank, 1), n);
  return sorted[clamped - 1];
}

export function predictionSet(probabilities, tau) {
  if (!probabilities || typeof probabilities !== 'object') {
    throw new TypeError('predictionSet: probabilities must be an object');
  }
  if (typeof tau !== 'number' || !Number.isFinite(tau)) {
    throw new TypeError('predictionSet: tau must be a finite number');
  }
  const labels = Object.keys(probabilities).sort();
  const included = [];
  for (const label of labels) {
    const p = probabilities[label];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) {
      throw new RangeError(`predictionSet: invalid probability for label ${label}`);
    }
    if (1 - p <= tau) included.push(label);
  }
  return included;
}

export function triageDecision(probabilities, calibrationSet, alpha) {
  const scores = nonConformityScores(calibrationSet, probabilities);
  const tau = conformalQuantile(scores, alpha);
  const set = predictionSet(probabilities, tau);
  const labels = Object.keys(probabilities).sort();
  let best = null;
  for (const label of labels) {
    if (best === null || probabilities[label] > probabilities[best]) best = label;
  }
  return {
    tau,
    predictionSet: set,
    setSize: set.length,
    initialAnswer: best,
    needsCollaboration: set.length > 1,
    calibrationSize: calibrationSet.length,
  };
}

/* --------------------- 纯逻辑：检索与证据报告合成 --------------------- */

export function retrieveTopK(query, documents, k) {
  if (typeof query !== 'string') throw new TypeError('retrieveTopK: query must be a string');
  if (!Array.isArray(documents)) throw new TypeError('retrieveTopK: documents must be an array');
  if (!Number.isInteger(k) || k <= 0) throw new RangeError('retrieveTopK: k must be a positive integer');
  const scored = [];
  for (let i = 0; i < documents.length; i += 1) {
    const doc = documents[i];
    if (!doc || typeof doc.text !== 'string') {
      throw new TypeError(`retrieveTopK: documents[${i}].text must be a string`);
    }
    scored.push({ index: i, doc, score: cosineSimilarity(query, doc.text) });
  }
  scored.sort((x, y) => (y.score - x.score) || (x.index - y.index));
  return scored.slice(0, Math.min(k, scored.length)).map((s) => ({ ...s.doc, score: s.score }));
}

export function extractSalientSentences(text, query, limit) {
  if (typeof text !== 'string') throw new TypeError('extractSalientSentences: text must be a string');
  if (typeof query !== 'string') throw new TypeError('extractSalientSentences: query must be a string');
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError('extractSalientSentences: limit must be a positive integer');
  }
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const scored = sentences.map((s, i) => ({ i, s, score: cosineSimilarity(query, s) }));
  scored.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  return scored.slice(0, Math.min(limit, scored.length)).map((x) => x.s);
}

export function synthesizeEvidenceReport({ agent, subQuestions, retrieved, salientLimit, minScore }) {
  if (typeof agent !== 'string' || agent.length === 0) {
    throw new TypeError('synthesizeEvidenceReport: agent must be a non-empty string');
  }
  if (!Array.isArray(subQuestions)) {
    throw new TypeError('synthesizeEvidenceReport: subQuestions must be an array');
  }
  if (!Array.isArray(retrieved)) {
    throw new TypeError('synthesizeEvidenceReport: retrieved must be an array');
  }
  if (!Number.isInteger(salientLimit) || salientLimit <= 0) {
    throw new RangeError('synthesizeEvidenceReport: salientLimit must be a positive integer');
  }
  const threshold = typeof minScore === 'number' && Number.isFinite(minScore) ? minScore : 0;
  const kept = retrieved.filter((d) => typeof d.score === 'number' && d.score >= threshold);
  const salient = [];
  for (const doc of kept) {
    const query = subQuestions.length > 0 ? subQuestions.join(' ') : '';
    for (const s of extractSalientSentences(doc.text, query, salientLimit)) {
      if (!salient.includes(s)) salient.push(s);
    }
  }
  return {
    agent,
    subQuestions: [...subQuestions],
    documentsUsed: kept.length,
    documentsDropped: retrieved.length - kept.length,
    salient,
  };
}

export function renderEvidenceReport(report) {
  if (!report || typeof report.agent !== 'string') {
    throw new TypeError('renderEvidenceReport: report.agent must be a string');
  }
  const lines = [`[${report.agent}] documents used: ${report.documentsUsed}, dropped: ${report.documentsDropped}`];
  if (report.subQuestions.length > 0) {
    lines.push(`sub-questions: ${report.subQuestions.join(' | ')}`);
  }
  if (report.salient.length === 0) {
    lines.push('salient evidence: (none above threshold)');
  } else {
    for (const s of report.salient) lines.push(`- ${s}`);
  }
  return lines.join('\n');
}

export function renderContextBlock(state) {
  if (!state || typeof state !== 'object') throw new TypeError('renderContextBlock: state must be an object');
  const parts = [];
  parts.push('Dynamic context assembled by confagents-context-pipeline (adapted from ConfAgents; not a reproduction).');
  if (state.query) parts.push(`Query: ${state.query}`);
  if (state.triage) {
    const t = state.triage;
    parts.push(
      `Calibration: n=${t.calibrationSize}, tau=${t.tau.toFixed(4)}, prediction set=[${t.predictionSet.join(', ')}], ` +
        `size=${t.setSize}, initial=${t.initialAnswer ?? 'n/a'}, collaboration=${t.needsCollaboration ? 'required' : 'not required'}`,
    );
  } else {
    parts.push('Calibration: not computed (no calibration pool or probabilities supplied).');
  }
  const reports = Array.isArray(state.reports) ? state.reports : [];
  if (reports.length > 0) {
    // 跨代理块按代理名排序拼接，写入顺序不应决定模型看到的顺序。
    const ordered = reports
      .map((report, index) => ({ report, index }))
      .sort((a, b) => {
        const left = String(a.report && a.report.agent);
        const right = String(b.report && b.report.agent);
        if (left < right) return -1;
        if (left > right) return 1;
        return a.index - b.index;
      })
      .map((entry) => entry.report);
    parts.push('Evidence reports:');
    for (const r of ordered) parts.push(renderEvidenceReport(r));
  } else {
    parts.push('Evidence reports: none supplied.');
  }
  return parts.join('\n');
}

/* ------------------------------ 插件装配 ------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx is required');
  const options = {
    calibrationSize: Number.isInteger(config.calibrationSize) ? config.calibrationSize : 8,
    alpha: typeof config.alpha === 'number' ? config.alpha : 0.05,
    topK: Number.isInteger(config.topK) ? config.topK : 3,
    salientLimit: Number.isInteger(config.salientLimit) ? config.salientLimit : 2,
    minScore: typeof config.minScore === 'number' ? config.minScore : 0,
  };
  if (!(options.alpha > 0 && options.alpha < 1)) {
    throw new RangeError('apply: config.alpha must be in (0,1)');
  }

  const state = {
    query: '',
    calibrationPool: [],
    probabilities: null,
    subQuestions: [],
    documents: [],
    reports: [],
    lastTriage: null,
    lastRetrieved: [],
  };

  const service = {
    setQuery(q) {
      if (typeof q !== 'string') throw new TypeError('setQuery: query must be a string');
      state.query = q;
    },
    setCalibrationPool(pool) {
      if (!Array.isArray(pool)) throw new TypeError('setCalibrationPool: pool must be an array');
      state.calibrationPool = pool.map((p, i) => {
        if (!p || typeof p.text !== 'string' || typeof p.label !== 'string') {
          throw new TypeError(`setCalibrationPool: pool[${i}] needs text and label strings`);
        }
        return { text: p.text, label: p.label };
      });
    },
    setProbabilities(probs) {
      if (probs !== null && (typeof probs !== 'object' || Array.isArray(probs))) {
        throw new TypeError('setProbabilities: probabilities must be an object or null');
      }
      state.probabilities = probs;
    },
    setSubQuestions(list) {
      if (!Array.isArray(list) || list.some((s) => typeof s !== 'string')) {
        throw new TypeError('setSubQuestions: must be an array of strings');
      }
      state.subQuestions = [...list];
    },
    setDocuments(docs) {
      if (!Array.isArray(docs)) throw new TypeError('setDocuments: documents must be an array');
      state.documents = docs.map((d, i) => {
        if (!d || typeof d.text !== 'string') {
          throw new TypeError(`setDocuments: documents[${i}].text must be a string`);
        }
        return { id: typeof d.id === 'string' ? d.id : `doc-${i}`, text: d.text };
      });
    },
    addReport(report) {
      if (!report || typeof report.agent !== 'string') {
        throw new TypeError('addReport: report.agent must be a string');
      }
      state.reports.push(report);
    },
    clearReports() {
      state.reports = [];
    },
    runPipeline() {
      const calibration = state.query && state.calibrationPool.length > 0
        ? selectCalibrationSet(state.query, state.calibrationPool, options.calibrationSize)
        : [];
      let triage = null;
      if (calibration.length > 0 && state.probabilities) {
        triage = triageDecision(state.probabilities, calibration, options.alpha);
      }
      const retrieved = state.subQuestions.length > 0 && state.documents.length > 0
        ? retrieveTopK(state.subQuestions.join(' '), state.documents, options.topK)
        : [];
      state.lastTriage = triage;
      state.lastRetrieved = retrieved;
      return { calibration, triage, retrieved };
    },
    snapshot() {
      return {
        query: state.query,
        triage: state.lastTriage,
        retrieved: state.lastRetrieved,
        reports: [...state.reports],
      };
    },
  };

  ctx.provide(SERVICE, service);

  ctx.systemPrompt.context({
    name: SECTION,
    order: 40,
    text: () => {
      service.runPipeline();
      return renderContextBlock(service.snapshot());
    },
  });

  return service;
}
