// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'esm-rag-context';
export const inject = ['systemPrompt'];

const PREFIX = 'esmRagContext';
const DEFAULT_TOP_K = 4;
const DEFAULT_MAX_FEEDBACK = 32;
const DEFAULT_MAX_CHARS = 6000;

// ---------- 纯逻辑：分词与嵌入 ----------

export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('tokenize: text must be a string');
  const lower = text.toLowerCase();
  const words = lower.match(/[a-z0-9]+/g) || [];
  const grams = [];
  for (const w of words) {
    if (w.length <= 3) { grams.push(w); continue; }
    for (let i = 0; i + 3 <= w.length; i++) grams.push(w.slice(i, i + 3));
  }
  return grams;
}

export function embed(text) {
  const grams = tokenize(text);
  const vec = new Map();
  for (const g of grams) vec.set(g, (vec.get(g) || 0) + 1);
  let norm = 0;
  for (const v of vec.values()) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm > 0) for (const [k, v] of vec) vec.set(k, v / norm);
  return vec;
}

export function cosine(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) throw new TypeError('cosine: inputs must be Maps');
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) {
    const w = large.get(k);
    if (w !== undefined) dot += v * w;
  }
  return dot;
}

// ---------- 纯逻辑：向量索引 ----------

export function createIndex() {
  const docs = new Map();
  return {
    add(id, text, meta = {}) {
      if (typeof id !== 'string' || id.length === 0) throw new TypeError('index.add: id must be non-empty string');
      if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('index.add: text must be non-empty string');
      docs.set(id, { id, text, meta, vec: embed(text) });
      return id;
    },
    remove(id) { return docs.delete(id); },
    size() { return docs.size; },
    has(id) { return docs.has(id); },
    search(query, topK = DEFAULT_TOP_K) {
      if (typeof query !== 'string') throw new TypeError('index.search: query must be a string');
      if (!Number.isInteger(topK) || topK < 0) throw new TypeError('index.search: topK must be non-negative integer');
      const qv = embed(query);
      const scored = [];
      for (const d of docs.values()) {
        const score = cosine(qv, d.vec);
        if (score > 0) scored.push({ id: d.id, text: d.text, meta: d.meta, score });
      }
      scored.sort((x, y) => (y.score - x.score) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      return scored.slice(0, topK);
    },
  };
}

// ---------- 纯逻辑：反馈累积 ----------

export function classifyFeedback(text) {
  const t = String(text).toLowerCase();
  if (/transition|compartment|flow|graph|waning|vaccin|immune|structure/.test(t)) return 'structural';
  // nan/inf 用词边界匹配：避免把流行病学词汇 infections 误判为执行类故障
  if (/\bnan\b|\binf\b|shape|tensor|runtime|crash|error|exception|solver/.test(t)) return 'execution';
  if (/scenario|ordering|projection|plausib|fidelity|monoton|conserv/.test(t)) return 'validation';
  return 'other';
}

export function createFeedbackLog({ maxEntries = DEFAULT_MAX_FEEDBACK } = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new TypeError('createFeedbackLog: maxEntries must be positive integer');
  const entries = [];
  const seen = new Set();
  // 单调递增计数器：容量溢出丢弃最旧条目后 seq 仍唯一且递增，
  // 保证 Algorithm 1 第 7 行「按时间顺序追加」的历史在提示中可读。
  let counter = 0;
  const keyOf = (text) => createHash('sha256').update(text.trim()).digest('hex');
  return {
    append(text, meta = {}) {
      if (typeof text !== 'string' || text.trim().length === 0) throw new TypeError('feedback.append: text must be non-empty string');
      const key = keyOf(text);
      if (seen.has(key)) return { added: false, reason: 'duplicate' };
      seen.add(key);
      const entry = { seq: ++counter, kind: classifyFeedback(text), text: text.trim(), meta };
      entries.push(entry);
      while (entries.length > maxEntries) {
        const dropped = entries.shift();
        seen.delete(keyOf(dropped.text));
      }
      return { added: true, entry };
    },
    list() { return entries.map(e => ({ ...e })); },
    size() { return entries.length; },
    clear() { entries.length = 0; seen.clear(); counter = 0; },
  };
}

// ---------- 纯逻辑：提示组装 ----------

export function assemblePrompt({ scenario, constraints = [], retrieved = [], feedback = [], maxChars = DEFAULT_MAX_CHARS } = {}) {
  if (typeof scenario !== 'string' || scenario.trim().length === 0) throw new TypeError('assemblePrompt: scenario must be non-empty string');
  if (!Array.isArray(constraints)) throw new TypeError('assemblePrompt: constraints must be array');
  if (!Array.isArray(retrieved)) throw new TypeError('assemblePrompt: retrieved must be array');
  if (!Array.isArray(feedback)) throw new TypeError('assemblePrompt: feedback must be array');
  if (!Number.isInteger(maxChars) || maxChars < 1) throw new TypeError('assemblePrompt: maxChars must be positive integer');

  const parts = [];
  parts.push('## Scenario');
  parts.push(scenario.trim());

  if (constraints.length > 0) {
    parts.push('## Constraints');
    for (const c of constraints) parts.push('- ' + String(c));
  }

  if (retrieved.length > 0) {
    parts.push('## Retrieved Domain Knowledge');
    for (const r of retrieved) {
      const score = typeof r.score === 'number' ? r.score.toFixed(3) : 'n/a';
      parts.push(`- [${r.id} score=${score}] ${String(r.text).trim()}`);
    }
  }

  if (feedback.length > 0) {
    parts.push('## Accumulated Verification Feedback');
    for (const f of feedback) {
      parts.push(`- (#${f.seq} ${f.kind}) ${String(f.text).trim()}`);
    }
  }

  let out = parts.join('\n');
  if (out.length > maxChars) {
    out = out.slice(0, maxChars - 20) + '\n...[truncated]';
  }
  return out;
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('apply: ctx.systemPrompt.context unavailable; inject=[systemPrompt] required');
  }

  const topK = Number.isInteger(config.topK) ? config.topK : DEFAULT_TOP_K;
  const maxFeedback = Number.isInteger(config.maxFeedback) ? config.maxFeedback : DEFAULT_MAX_FEEDBACK;
  const maxChars = Number.isInteger(config.maxChars) ? config.maxChars : DEFAULT_MAX_CHARS;

  const index = createIndex();
  const feedback = createFeedbackLog({ maxEntries: maxFeedback });
  const state = { scenario: '', constraints: [] };

  const service = {
    setScenario(text) {
      if (typeof text !== 'string') throw new TypeError('setScenario: text must be string');
      state.scenario = text;
    },
    setConstraints(list) {
      if (!Array.isArray(list)) throw new TypeError('setConstraints: list must be array');
      state.constraints = list.map(String);
    },
    addKnowledge(id, text, meta) { return index.add(id, text, meta); },
    removeKnowledge(id) { return index.remove(id); },
    searchKnowledge(query, k) { return index.search(query, k === undefined ? topK : k); },
    addFeedback(text, meta) { return feedback.append(text, meta); },
    listFeedback() { return feedback.list(); },
    clearFeedback() { feedback.clear(); },
    buildPrompt() {
      const retrieved = state.scenario ? index.search(state.scenario, topK) : [];
      return assemblePrompt({
        scenario: state.scenario || '(no scenario set)',
        constraints: state.constraints,
        retrieved,
        feedback: feedback.list(),
        maxChars,
      });
    },
    stats() { return { knowledge: index.size(), feedback: feedback.size() }; },
  };

  ctx.provide(PREFIX, service);

  ctx.systemPrompt.context({
    name: PREFIX + ':prompt',
    order: 50,
    text: () => service.buildPrompt(),
  });

  return service;
}