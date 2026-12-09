// LOCKED: false
// LOCKED: false
/**
 * MAGDA evaluation-feedback extension (arXiv:2409.06351).
 *
 * Extension service, not an orchestration replacement: it observes real
 * `session/event` traffic and exposes deterministic evaluation helpers under
 * the `magdaEval` service. It never calls a model, reads the environment,
 * performs network or subprocess work, or decides the next agent action.
 */
export const name = 'magda-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'magdaEval';
const PREFIX = 'magdaEval';
const DEFAULT_PSI = 0.55;

// ---------- 纯逻辑：softmax 与发现判定 ----------

export function softmax2(posSim, negSim) {
  if (typeof posSim !== 'number' || typeof negSim !== 'number') {
    throw new TypeError('softmax2 requires numeric similarities');
  }
  if (!Number.isFinite(posSim) || !Number.isFinite(negSim)) {
    throw new TypeError('softmax2 requires finite similarities');
  }
  const m = Math.max(posSim, negSim);
  const ep = Math.exp(posSim - m);
  const en = Math.exp(negSim - m);
  const denom = ep + en;
  if (denom === 0) throw new RangeError('softmax2 denominator is zero');
  return { positive: ep / denom, negative: en / denom };
}

export function classifyFinding({ positiveDescription, negativeDescription, posSim, negSim, psi = DEFAULT_PSI } = {}) {
  if (typeof positiveDescription !== 'string' || positiveDescription.trim() === '') {
    throw new TypeError('positiveDescription must be a non-empty string');
  }
  if (typeof negativeDescription !== 'string' || negativeDescription.trim() === '') {
    throw new TypeError('negativeDescription must be a non-empty string');
  }
  if (typeof psi !== 'number' || !Number.isFinite(psi) || psi < 0 || psi > 1) {
    throw new RangeError('psi must be a finite number in [0,1]');
  }
  const probs = softmax2(posSim, negSim);
  const positive = probs.positive > psi;
  return {
    positiveDescription,
    negativeDescription,
    positiveProbability: probs.positive,
    negativeProbability: probs.negative,
    psi,
    label: positive ? 'Positive' : 'Negative',
    suppressedByThreshold: !positive && probs.positive > 0.5,
  };
}

// ---------- 纯逻辑：否定描述质量 ----------

const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'in', 'on', 'within', 'there', 'is', 'are', 'and', 'or', 'to', 'with']);

function contentTokens(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0 && !STOPWORDS.has(t));
}

export function scoreNegation(positiveDescription, negativeDescription) {
  if (typeof positiveDescription !== 'string' || positiveDescription.trim() === '') {
    throw new TypeError('positiveDescription must be a non-empty string');
  }
  if (typeof negativeDescription !== 'string' || negativeDescription.trim() === '') {
    throw new TypeError('negativeDescription must be a non-empty string');
  }
  const posTokens = contentTokens(positiveDescription);
  const negTokens = contentTokens(negativeDescription);
  const posSet = new Set(posTokens);
  const negSet = new Set(negTokens);
  let overlap = 0;
  for (const t of posSet) if (negSet.has(t)) overlap += 1;
  const union = new Set([...posSet, ...negSet]).size;
  const jaccard = union === 0 ? 0 : overlap / union;
  const naive = /^\s*no\b/i.test(negativeDescription.trim());
  const negated = /\b(no|not|without|absent|negative|normal|unremarkable)\b/i.test(negativeDescription);
  const empty = negTokens.length === 0;
  const duplicate = positiveDescription.trim().toLowerCase() === negativeDescription.trim().toLowerCase();
  let score = 0;
  if (!empty) score += 0.3;
  if (negated) score += 0.3;
  if (jaccard >= 0.2) score += 0.2;
  if (!naive) score += 0.2;
  if (duplicate) score = 0;
  return {
    positiveDescription,
    negativeDescription,
    naivePrefix: naive,
    containsNegation: negated,
    contentOverlap: jaccard,
    duplicate,
    score: Math.round(score * 1000) / 1000,
  };
}

export function compareNegationStrategies(samples) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  let naiveSum = 0;
  let llmSum = 0;
  let n = 0;
  for (const s of samples) {
    if (!s || typeof s !== 'object') throw new TypeError('each sample must be an object');
    const naive = scoreNegation(s.positiveDescription, s.naiveNegative);
    const llm = scoreNegation(s.positiveDescription, s.llmNegative);
    naiveSum += naive.score;
    llmSum += llm.score;
    n += 1;
  }
  return {
    count: n,
    naiveMeanScore: n === 0 ? 0 : Math.round((naiveSum / n) * 1000) / 1000,
    llmMeanScore: n === 0 ? 0 : Math.round((llmSum / n) * 1000) / 1000,
    llmBetter: n > 0 && llmSum > naiveSum,
  };
}

// ---------- 纯逻辑：推理质量与自精炼 ----------

const CONCLUSION_RE = /therefore,?\s*my answer is:?\s*(yes|no)/i;

export function evaluateReasoning({ disease, reasoning, findings = [], dependencies = [] } = {}) {
  if (typeof disease !== 'string' || disease.trim() === '') {
    throw new TypeError('disease must be a non-empty string');
  }
  if (typeof reasoning !== 'string') throw new TypeError('reasoning must be a string');
  const text = reasoning.trim();
  const hasConclusion = CONCLUSION_RE.test(text);
  const lengthOk = text.length >= 40;
  const citedFindings = (text.match(/#\d+/g) || []).length;
  const citesFindings = citedFindings > 0;
  const positiveFindings = findings.filter((f) => f && f.label === 'Positive');
  const negativeFindings = findings.filter((f) => f && f.label === 'Negative');
  const mentionsPositive = positiveFindings.some((f) => text.toLowerCase().includes(String(f.positiveDescription || '').toLowerCase().slice(0, 20)));
  const mentionsNegative = negativeFindings.some((f) => text.toLowerCase().includes(String(f.positiveDescription || '').toLowerCase().slice(0, 20)));
  const depHits = dependencies.filter((d) => d && typeof d.from === 'string' && text.toLowerCase().includes(d.from.toLowerCase()));
  let score = 0;
  if (hasConclusion) score += 0.35;
  if (lengthOk) score += 0.2;
  if (citesFindings) score += 0.2;
  if (mentionsPositive || mentionsNegative) score += 0.15;
  if (depHits.length > 0) score += 0.1;
  return {
    disease,
    hasConclusion,
    lengthOk,
    citedFindings,
    mentionsPositive,
    mentionsNegative,
    dependencyMentions: depHits.map((d) => d.from),
    score: Math.round(score * 1000) / 1000,
  };
}

export function refinePredictions({ predictions = [], dependencies = [], minReasoningScore = 0.5 } = {}) {
  if (!Array.isArray(predictions)) throw new TypeError('predictions must be an array');
  if (!Array.isArray(dependencies)) throw new TypeError('dependencies must be an array');
  const positive = predictions.filter((p) => p && p.prediction === 'yes');
  const evaluations = [];
  const final = [];
  for (const p of predictions) {
    if (!p || typeof p.disease !== 'string') throw new TypeError('each prediction needs a disease');
    const ev = evaluateReasoning({ disease: p.disease, reasoning: p.reasoning || '', findings: p.findings || [], dependencies });
    evaluations.push(ev);
    let keep = p.prediction === 'yes';
    if (keep && ev.score < minReasoningScore) keep = false;
    final.push({ disease: p.disease, prediction: keep ? 'yes' : 'no', reasoningScore: ev.score });
  }
  // 疾病依赖：若某阳性疾病的依赖源全部为阴性，则降级
  for (const f of final) {
    if (f.prediction !== 'yes') continue;
    const deps = dependencies.filter((d) => d && d.to === f.disease);
    if (deps.length === 0) continue;
    const anySourcePositive = deps.some((d) => final.some((x) => x.disease === d.from && x.prediction === 'yes'));
    if (!anySourcePositive) f.prediction = 'no';
  }
  const anyPositive = final.some((f) => f.prediction === 'yes');
  return {
    positiveInputCount: positive.length,
    evaluations,
    final,
    noFinding: !anyPositive,
  };
}

// ---------- 会话事件评价服务 ----------

/**
 * Real `tool/call` events carry `{turn, step, callId, name, arguments}` in
 * `event.data`; `arguments` is the raw JSON string produced by the model.
 * Identity is name + raw arguments so two identical calls collapse and any
 * different call stays distinct. No `payload`/`data` object fallback: keying on
 * the whole data object would collapse every call into one key.
 */
function toolCallIdentity(data) {
  const name = data && typeof data.name === 'string' ? data.name : '';
  let args;
  if (data && typeof data.arguments === 'string') {
    args = data.arguments;
  } else if (data && data.arguments !== undefined && data.arguments !== null) {
    try {
      args = JSON.stringify(data.arguments);
    } catch {
      args = String(data.arguments);
    }
  } else {
    args = '';
  }
  return `${name}\u0000${args}`;
}

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = Array.isArray(message.content) ? message.content : [message.content];
  return content
    .filter((block) => block && typeof block === 'object' && typeof block.text === 'string')
    .map((block) => block.text)
    .join(' ')
    .slice(0, 500);
}

/** Failure classification read from the real `tool/result` signal: `message.isError === true`. */
function classifyFailure(data) {
  const error = data && data.error && typeof data.error === 'object' ? data.error : null;
  const code = error && typeof error.code === 'string' && error.code !== '' ? error.code : null;
  const failureName = error && typeof error.name === 'string' && error.name !== '' ? error.name : null;
  return {
    category: code || 'tool/isError',
    name: failureName,
    reason: error && typeof error.reason === 'string' ? error.reason : null,
    callId: data && typeof data.callId === 'string' ? data.callId : null,
    detail: messageText(data && data.message),
  };
}

function createService() {
  const state = {
    events: 0,
    toolCalls: new Map(),
    failures: [],
    findings: [],
    predictions: [],
    refinements: [],
  };
  return {
    recordEvent(event) {
      state.events += 1;
      const type = event && event.type;
      const data = event && event.data && typeof event.data === 'object' ? event.data : {};
      if (type === 'tool/call') {
        const key = toolCallIdentity(data);
        state.toolCalls.set(key, (state.toolCalls.get(key) || 0) + 1);
      }
      if (type === 'tool/result') {
        const message = data.message;
        if (message && typeof message === 'object' && message.isError === true) {
          state.failures.push({ type, at: state.events, ...classifyFailure(data) });
        }
      }
      // 兼容显式错误事件（当前 dsh-session 不产生它们，但保留确定性分类入口）
      if (type === 'error' || type === 'turn/error') {
        state.failures.push({ type, at: state.events, category: type, name: null, reason: null, callId: null, detail: '' });
      }
      return this;
    },
    recordFinding(finding) {
      const r = classifyFinding(finding);
      state.findings.push(r);
      return r;
    },
    recordPrediction(pred) {
      state.predictions.push(pred);
      return pred;
    },
    refine(input) {
      const r = refinePredictions(input);
      state.refinements.push(r);
      return r;
    },
    // 论文 Table 4 的 naive vs LLM negation 消融必须能通过真实服务读取。
    scoreNegation(positiveDescription, negativeDescription) {
      return scoreNegation(positiveDescription, negativeDescription);
    },
    compareNegationStrategies(samples) {
      const cmp = compareNegationStrategies(samples);
      return { ...cmp, prefix: PREFIX };
    },
    summary() {
      let repeated = 0;
      let totalToolCalls = 0;
      for (const v of state.toolCalls.values()) {
        totalToolCalls += v;
        if (v > 1) repeated += v - 1;
      }
      const failuresByCategory = {};
      for (const f of state.failures) {
        const key = f && typeof f.category === 'string' ? f.category : 'unknown';
        failuresByCategory[key] = (failuresByCategory[key] || 0) + 1;
      }
      return {
        events: state.events,
        repeatedToolCalls: repeated,
        totalToolCalls,
        failures: state.failures.length,
        failuresByCategory,
        findings: state.findings.length,
        positiveFindings: state.findings.filter((f) => f.label === 'Positive').length,
        suppressedByThreshold: state.findings.filter((f) => f.suppressedByThreshold).length,
        predictions: state.predictions.length,
        refinements: state.refinements.length,
      };
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const psi = typeof config.psi === 'number' ? config.psi : DEFAULT_PSI;
  if (!Number.isFinite(psi) || psi < 0 || psi > 1) throw new RangeError('config.psi must be in [0,1]');
  const service = createService();
  service.psi = psi;
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      service.recordEvent(event);
    });
  }
  return service;
}

export default { name, inject, apply };