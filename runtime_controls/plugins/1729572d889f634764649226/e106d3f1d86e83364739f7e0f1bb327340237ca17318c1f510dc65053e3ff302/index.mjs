// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medagent-zero-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'medagent-zero-memory';
const DEFAULT_DIM = 256;
const DEFAULT_TOP_CASES = 3;
const DEFAULT_TOP_RULES = 4;
const DEFAULT_MIN_SIMILARITY = 0;
const TASKS = ['examination', 'diagnosis', 'treatment'];

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertTask(task) {
  if (!TASKS.includes(task)) {
    throw new TypeError(`task must be one of ${TASKS.join(', ')}`);
  }
}

// Deterministic bag-of-words hashing embedder. No network, no model.
export function tokenize(text) {
  assertNonEmptyString(text, 'text');
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((t) => t.length > 0);
}

export function embed(text, dim = DEFAULT_DIM) {
  assertNonEmptyString(text, 'text');
  assertPositiveInt(dim, 'dim');
  const vec = new Array(dim).fill(0);
  const tokens = tokenize(text);
  if (tokens.length === 0) {
    return vec;
  }
  for (const token of tokens) {
    const digest = createHash('sha256').update(token).digest();
    const idx = digest.readUInt32BE(0) % dim;
    const sign = (digest[4] & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  // L2 normalize so cosine == dot product.
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) vec[i] /= norm;
  }
  return vec;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity requires two arrays');
  }
  if (a.length !== b.length) {
    throw new TypeError('vectors must have equal length');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function createMemoryStore(options = {}) {
  const dim = options.dim ?? DEFAULT_DIM;
  assertPositiveInt(dim, 'dim');
  const cases = new Map();
  const rules = new Map();
  for (const task of TASKS) {
    cases.set(task, []);
    rules.set(task, []);
  }

  function addCase(task, question, answer) {
    assertTask(task);
    assertNonEmptyString(question, 'question');
    assertNonEmptyString(answer, 'answer');
    const entry = { question, answer, embedding: embed(question, dim) };
    cases.get(task).push(entry);
    return entry;
  }

  function addRule(task, rule, question) {
    assertTask(task);
    assertNonEmptyString(rule, 'rule');
    assertNonEmptyString(question, 'question');
    const entry = { rule, question, embedding: embed(question, dim) };
    rules.get(task).push(entry);
    return entry;
  }

  function retrieveCases(task, query, topN = DEFAULT_TOP_CASES, minSimilarity = DEFAULT_MIN_SIMILARITY) {
    assertTask(task);
    assertNonEmptyString(query, 'query');
    assertPositiveInt(topN, 'topN');
    const q = embed(query, dim);
    return cases
      .get(task)
      .map((entry) => ({ entry, score: cosineSimilarity(q, entry.embedding) }))
      .filter((x) => x.score >= minSimilarity)
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  }

  function retrieveRules(task, query, topK = DEFAULT_TOP_RULES, minSimilarity = DEFAULT_MIN_SIMILARITY) {
    assertTask(task);
    assertNonEmptyString(query, 'query');
    assertPositiveInt(topK, 'topK');
    const q = embed(query, dim);
    return rules
      .get(task)
      .map((entry) => ({ entry, score: cosineSimilarity(q, entry.embedding) }))
      .filter((x) => x.score >= minSimilarity)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  function stats() {
    const out = {};
    for (const task of TASKS) {
      out[task] = { cases: cases.get(task).length, rules: rules.get(task).length };
    }
    return out;
  }

  return { dim, addCase, addRule, retrieveCases, retrieveRules, stats };
}

export function renderMemoryPrompt({ task, instruction, patientInfo, candidates, cases, rules }) {
  assertTask(task);
  const lines = [];
  lines.push(`[${PREFIX}] task=${task}`);
  if (instruction) lines.push(`Instruction: ${instruction}`);
  if (patientInfo) lines.push(`Patient Information: ${patientInfo}`);
  if (Array.isArray(candidates) && candidates.length > 0) {
    lines.push(`Candidate Choices: ${candidates.join(' | ')}`);
  }
  if (Array.isArray(cases) && cases.length > 0) {
    lines.push('Retrieved Medical Cases:');
    cases.forEach((c, i) => {
      lines.push(`  [CASE ${i + 1}] Q: ${c.entry.question} A: ${c.entry.answer}`);
    });
  }
  if (Array.isArray(rules) && rules.length > 0) {
    lines.push('Retrieved Experience:');
    rules.forEach((r, i) => {
      lines.push(`  [EXP ${i + 1}] ${r.entry.rule}`);
    });
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const dim = config.dim ?? DEFAULT_DIM;
  const topCases = config.topCases ?? DEFAULT_TOP_CASES;
  const topRules = config.topRules ?? DEFAULT_TOP_RULES;
  const minSimilarity = config.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  assertPositiveInt(dim, 'config.dim');
  assertPositiveInt(topCases, 'config.topCases');
  assertPositiveInt(topRules, 'config.topRules');
  if (typeof minSimilarity !== 'number' || Number.isNaN(minSimilarity)) {
    throw new TypeError('config.minSimilarity must be a number');
  }

  const store = createMemoryStore({ dim });
  const state = { task: 'diagnosis', instruction: '', patientInfo: '', candidates: [], query: '' };

  const service = {
    store,
    setContext(next = {}) {
      if (next.task !== undefined) {
        assertTask(next.task);
        state.task = next.task;
      }
      if (next.instruction !== undefined) state.instruction = String(next.instruction);
      if (next.patientInfo !== undefined) state.patientInfo = String(next.patientInfo);
      if (next.candidates !== undefined) {
        if (!Array.isArray(next.candidates)) throw new TypeError('candidates must be an array');
        state.candidates = next.candidates.map(String);
      }
      if (next.query !== undefined) state.query = String(next.query);
      return { ...state };
    },
    getContext() {
      return { ...state, candidates: [...state.candidates] };
    },
    recordSuccess(task, question, answer) {
      return store.addCase(task, question, answer);
    },
    recordValidatedRule(task, rule, question) {
      return store.addRule(task, rule, question);
    },
    retrieve(query) {
      const q = query ?? state.query;
      if (typeof q !== 'string' || q.trim() === '') {
        return { cases: [], rules: [] };
      }
      return {
        cases: store.retrieveCases(state.task, q, topCases, minSimilarity),
        rules: store.retrieveRules(state.task, q, topRules, minSimilarity),
      };
    },
    render() {
      const { cases, rules } = service.retrieve();
      return renderMemoryPrompt({
        task: state.task,
        instruction: state.instruction,
        patientInfo: state.patientInfo,
        candidates: state.candidates,
        cases,
        rules,
      });
    },
  };

  ctx.provide(`${PREFIX}/memory`, service);

  // The retrieved memory is a prompt section, not a runtime-context snapshot:
  // only a section reaches the model as part of the leading system message.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}/retrieved-memory`,
      order: 40,
      interpolate: false,
      text: () => service.render(),
    });
  }

  return service;
}

export default { name, inject, apply };