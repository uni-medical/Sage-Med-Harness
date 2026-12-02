// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'evomdt-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'evomdtContextMemory';
const SECTION_NAME = `${PREFIX}.evidence`;
const CONTEXT_NAME = `${PREFIX}.trace`;
const DEFAULT_SEMANTIC_WEIGHT = 0.8;
const DEFAULT_KEYWORD_WEIGHT = 0.2;
const DEFAULT_TOP_K = 5;
const DEFAULT_MIN_SCORE = 0;
const MAX_TEXT_LENGTH = 4000;
const MAX_ANCHOR_LENGTH = 256;
const MAX_ID_LENGTH = 128;
const MAX_VERSION_LENGTH = 64;
const MAX_EVIDENCE_PER_ROLE = 32;
const MAX_ROLES = 16;
const MAX_TRACE_ENTRIES = 64;
const MAX_LIST_ITEMS = 32;
const MAX_ITEM_LENGTH = 512;
const MAX_CONFIDENCE = 1;
const MIN_CONFIDENCE = 0;
const CONFLICT_TYPES = new Set(['semantic', 'risk', 'implementation', 'none']);
const DECISIONS = new Set(['accepted', 'rejected']);

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonEmptyString(value, label, maxLength) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(`${label} exceeds max length ${maxLength}`);
  }
  return trimmed;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertConfidence(value, label) {
  const n = assertFiniteNumber(value, label);
  if (n < MIN_CONFIDENCE || n > MAX_CONFIDENCE) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return n;
}

function normalizeWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function tokenize(text) {
  const normalized = normalizeWhitespace(text).toLowerCase();
  if (normalized.length === 0) return [];
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  return tokens === null ? [] : tokens;
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

function cosineFromTermVectors(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [term, count] of a) {
    normA += count * count;
    const other = b.get(term);
    if (other !== undefined) dot += count * other;
  }
  for (const count of b.values()) {
    normB += count * count;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function bm25Score(queryTokens, docTokens, docFreq, docCount, avgDocLength, k1 = 1.5, b = 0.75) {
  if (queryTokens.length === 0 || docTokens.length === 0) return 0;
  const tf = termFrequency(docTokens);
  const docLength = docTokens.length;
  let score = 0;
  for (const term of new Set(queryTokens)) {
    const freq = tf.get(term);
    if (freq === undefined) continue;
    const df = docFreq.get(term) ?? 0;
    const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
    const denom = freq + k1 * (1 - b + b * (docLength / (avgDocLength || 1)));
    score += idf * ((freq * (k1 + 1)) / denom);
  }
  return score;
}

function normalizeScores(scores) {
  if (scores.length === 0) return [];
  let max = 0;
  for (const s of scores) {
    if (s > max) max = s;
  }
  if (max <= 0) return scores.map(() => 0);
  return scores.map((s) => s / max);
}

function hashContent(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function validateRule(rule, index) {
  assertPlainObject(rule, `rules[${index}]`);
  const sourceId = assertNonEmptyString(rule.sourceId, `rules[${index}].sourceId`, MAX_ID_LENGTH);
  const anchor = assertNonEmptyString(rule.anchor, `rules[${index}].anchor`, MAX_ANCHOR_LENGTH);
  const version = assertNonEmptyString(rule.version, `rules[${index}].version`, MAX_VERSION_LENGTH);
  const text = assertNonEmptyString(rule.text, `rules[${index}].text`, MAX_TEXT_LENGTH);
  const declaredHash = rule.hash === undefined ? undefined : assertNonEmptyString(rule.hash, `rules[${index}].hash`, 128);
  const computedHash = hashContent(`${sourceId}\u0000${anchor}\u0000${version}\u0000${text}`);
  if (declaredHash !== undefined && declaredHash !== computedHash) {
    throw new RangeError(`rules[${index}].hash does not match content hash`);
  }
  return { sourceId, anchor, version, text, hash: computedHash };
}

function buildIndex(rules) {
  const docs = rules.map((rule) => {
    const tokens = tokenize(rule.text);
    return { rule, tokens, tf: termFrequency(tokens) };
  });
  const docFreq = new Map();
  for (const doc of docs) {
    for (const term of new Set(doc.tokens)) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  const totalLength = docs.reduce((acc, doc) => acc + doc.tokens.length, 0);
  const avgDocLength = docs.length === 0 ? 0 : totalLength / docs.length;
  return { docs, docFreq, docCount: docs.length, avgDocLength };
}

function dedupeKey(rule) {
  return `${rule.sourceId}\u0000${rule.anchor}\u0000${rule.version}`;
}

function retrieve(index, query, options = {}) {
  const queryText = assertNonEmptyString(query, 'query', MAX_TEXT_LENGTH);
  const semanticWeight = options.semanticWeight === undefined
    ? DEFAULT_SEMANTIC_WEIGHT
    : assertFiniteNumber(options.semanticWeight, 'semanticWeight');
  const keywordWeight = options.keywordWeight === undefined
    ? DEFAULT_KEYWORD_WEIGHT
    : assertFiniteNumber(options.keywordWeight, 'keywordWeight');
  if (semanticWeight < 0 || keywordWeight < 0) {
    throw new RangeError('weights must be non-negative');
  }
  if (semanticWeight + keywordWeight <= 0) {
    throw new RangeError('at least one weight must be positive');
  }
  const topK = options.topK === undefined ? DEFAULT_TOP_K : options.topK;
  if (!Number.isInteger(topK) || topK <= 0) {
    throw new RangeError('topK must be a positive integer');
  }
  const minScore = options.minScore === undefined
    ? DEFAULT_MIN_SCORE
    : assertFiniteNumber(options.minScore, 'minScore');

  const queryTokens = tokenize(queryText);
  const queryTf = termFrequency(queryTokens);

  const semanticRaw = index.docs.map((doc) => cosineFromTermVectors(queryTf, doc.tf));
  const keywordRaw = index.docs.map((doc) =>
    bm25Score(queryTokens, doc.tokens, index.docFreq, index.docCount, index.avgDocLength),
  );
  const semanticNorm = normalizeScores(semanticRaw);
  const keywordNorm = normalizeScores(keywordRaw);
  const weightSum = semanticWeight + keywordWeight;

  const scored = index.docs.map((doc, i) => {
    const score = (semanticWeight * semanticNorm[i] + keywordWeight * keywordNorm[i]) / weightSum;
    return {
      sourceId: doc.rule.sourceId,
      anchor: doc.rule.anchor,
      version: doc.rule.version,
      hash: doc.rule.hash,
      text: doc.rule.text,
      score,
      semanticScore: semanticNorm[i],
      keywordScore: keywordNorm[i],
    };
  });

  const seen = new Set();
  const deduped = [];
  for (const item of scored) {
    const key = `${item.sourceId}\u0000${item.anchor}\u0000${item.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  deduped.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
    if (a.anchor !== b.anchor) return a.anchor < b.anchor ? -1 : 1;
    return a.version < b.version ? -1 : a.version > b.version ? 1 : 0;
  });

  return deduped.filter((item) => item.score >= minScore).slice(0, topK);
}

function validateEvidenceItem(item, label) {
  assertPlainObject(item, label);
  return {
    sourceId: assertNonEmptyString(item.sourceId, `${label}.sourceId`, MAX_ID_LENGTH),
    anchor: assertNonEmptyString(item.anchor, `${label}.anchor`, MAX_ANCHOR_LENGTH),
    version: assertNonEmptyString(item.version, `${label}.version`, MAX_VERSION_LENGTH),
  };
}

function validateRoleOutput(output, label) {
  assertPlainObject(output, label);
  const role = assertNonEmptyString(output.role, `${label}.role`, MAX_ID_LENGTH);
  const conclusion = assertNonEmptyString(output.conclusion, `${label}.conclusion`, MAX_TEXT_LENGTH);
  const confidence = assertConfidence(output.confidence, `${label}.confidence`);
  if (!Array.isArray(output.evidence)) {
    throw new TypeError(`${label}.evidence must be an array`);
  }
  if (output.evidence.length > MAX_EVIDENCE_PER_ROLE) {
    throw new RangeError(`${label}.evidence exceeds max length ${MAX_EVIDENCE_PER_ROLE}`);
  }
  const evidence = output.evidence.map((item, i) => validateEvidenceItem(item, `${label}.evidence[${i}]`));
  return { role, conclusion, confidence, evidence };
}

function validateTraceEntry(entry, label) {
  assertPlainObject(entry, label);
  const conflictType = assertNonEmptyString(entry.conflictType, `${label}.conflictType`, 32);
  if (!CONFLICT_TYPES.has(conflictType)) {
    throw new RangeError(`${label}.conflictType must be one of ${[...CONFLICT_TYPES].join(', ')}`);
  }
  const rationale = assertNonEmptyString(entry.rationale, `${label}.rationale`, MAX_TEXT_LENGTH);
  const accepted = entry.accepted === undefined ? [] : entry.accepted;
  const rejected = entry.rejected === undefined ? [] : entry.rejected;
  if (!Array.isArray(accepted) || !Array.isArray(rejected)) {
    throw new TypeError(`${label}.accepted and ${label}.rejected must be arrays`);
  }
  if (accepted.length > MAX_LIST_ITEMS || rejected.length > MAX_LIST_ITEMS) {
    throw new RangeError(`${label} list exceeds max length ${MAX_LIST_ITEMS}`);
  }
  const normalizeList = (list, listLabel) => list.map((item, i) => {
    const value = assertNonEmptyString(item, `${listLabel}[${i}]`, MAX_ITEM_LENGTH);
    return value;
  });
  return {
    conflictType,
    rationale,
    accepted: normalizeList(accepted, `${label}.accepted`),
    rejected: normalizeList(rejected, `${label}.rejected`),
  };
}

function createStore() {
  return {
    rules: [],
    index: buildIndex([]),
    roles: new Map(),
    trace: [],
    lastQuery: null,
    lastResults: [],
  };
}

function serializeState(store) {
  const roles = [];
  for (const [role, output] of store.roles) {
    roles.push({ role, ...output });
  }
  return {
    rules: store.rules.map((rule) => ({
      sourceId: rule.sourceId,
      anchor: rule.anchor,
      version: rule.version,
      hash: rule.hash,
    })),
    lastQuery: store.lastQuery,
    lastResults: store.lastResults.map((item) => ({
      sourceId: item.sourceId,
      anchor: item.anchor,
      version: item.version,
      hash: item.hash,
      score: Number(item.score.toFixed(6)),
    })),
    roles,
    trace: store.trace,
  };
}

function renderSectionText(store) {
  const state = serializeState(store);
  const lines = [];
  lines.push('EvoMDT context-memory evidence layer (deterministic, no model calls).');
  lines.push(`Knowledge base rules: ${state.rules.length}.`);
  if (state.lastQuery !== null) {
    lines.push(`Last retrieval query: ${JSON.stringify(state.lastQuery)}`);
    if (state.lastResults.length === 0) {
      lines.push('Last retrieval returned no snippets.');
    } else {
      lines.push('Last retrieval snippets (ranked, deduplicated, with provenance triplets):');
      for (const item of state.lastResults) {
        lines.push(`- (${item.sourceId} | ${item.anchor} | ${item.version}) score=${item.score} hash=${item.hash.slice(0, 12)}`);
      }
    }
  } else {
    lines.push('No retrieval has been performed in this session yet.');
  }
  if (state.roles.length === 0) {
    lines.push('No role intermediate conclusions registered yet.');
  } else {
    lines.push('Role intermediate conclusions (structured JSON):');
    for (const role of state.roles) {
      lines.push(JSON.stringify({
        role: role.role,
        conclusion: role.conclusion,
        confidence: role.confidence,
        evidence: role.evidence,
      }));
    }
  }
  if (state.trace.length === 0) {
    lines.push('No coordinator trace entries recorded yet.');
  } else {
    lines.push('Coordinator decision trace (accepted/rejected, conflict type, rationale):');
    for (const entry of state.trace) {
      lines.push(JSON.stringify(entry));
    }
  }
  return lines.join('\n');
}

function renderContextText(store) {
  return JSON.stringify(serializeState(store));
}

export function createContextMemoryService(config = {}) {
  assertPlainObject(config, 'config');
  const store = createStore();
  const initialRules = config.rules === undefined ? [] : config.rules;
  if (!Array.isArray(initialRules)) {
    throw new TypeError('config.rules must be an array');
  }
  const validated = initialRules.map((rule, i) => validateRule(rule, i));
  store.rules = validated;
  store.index = buildIndex(validated);

  const defaultSemanticWeight = config.semanticWeight === undefined
    ? DEFAULT_SEMANTIC_WEIGHT
    : assertFiniteNumber(config.semanticWeight, 'config.semanticWeight');
  const defaultKeywordWeight = config.keywordWeight === undefined
    ? DEFAULT_KEYWORD_WEIGHT
    : assertFiniteNumber(config.keywordWeight, 'config.keywordWeight');
  if (defaultSemanticWeight < 0 || defaultKeywordWeight < 0) {
    throw new RangeError('config weights must be non-negative');
  }
  if (defaultSemanticWeight + defaultKeywordWeight <= 0) {
    throw new RangeError('config weights must not both be zero');
  }
  const defaultTopK = config.topK === undefined ? DEFAULT_TOP_K : config.topK;
  if (!Number.isInteger(defaultTopK) || defaultTopK <= 0) {
    throw new RangeError('config.topK must be a positive integer');
  }

  return {
    addRules(rules) {
      if (!Array.isArray(rules)) {
        throw new TypeError('rules must be an array');
      }
      const validatedRules = rules.map((rule, i) => validateRule(rule, i));
      const existing = new Set(store.rules.map(dedupeKey));
      const added = [];
      for (const rule of validatedRules) {
        const key = dedupeKey(rule);
        if (existing.has(key)) continue;
        existing.add(key);
        added.push(rule);
      }
      store.rules = store.rules.concat(added);
      store.index = buildIndex(store.rules);
      return added.length;
    },
    search(query, options = {}) {
      const merged = {
        semanticWeight: options.semanticWeight === undefined ? defaultSemanticWeight : options.semanticWeight,
        keywordWeight: options.keywordWeight === undefined ? defaultKeywordWeight : options.keywordWeight,
        topK: options.topK === undefined ? defaultTopK : options.topK,
        minScore: options.minScore,
      };
      const results = retrieve(store.index, query, merged);
      store.lastQuery = query;
      store.lastResults = results;
      return results.map((item) => ({
        sourceId: item.sourceId,
        anchor: item.anchor,
        version: item.version,
        hash: item.hash,
        text: item.text,
        score: item.score,
      }));
    },
    registerRoleOutput(output) {
      const validated = validateRoleOutput(output, 'roleOutput');
      if (!store.roles.has(validated.role) && store.roles.size >= MAX_ROLES) {
        throw new RangeError(`role count exceeds max ${MAX_ROLES}`);
      }
      store.roles.set(validated.role, validated);
      return { ...validated };
    },
    recordTrace(entry) {
      const validated = validateTraceEntry(entry, 'traceEntry');
      if (store.trace.length >= MAX_TRACE_ENTRIES) {
        throw new RangeError(`trace entries exceed max ${MAX_TRACE_ENTRIES}`);
      }
      store.trace.push(validated);
      return { ...validated };
    },
    snapshot() {
      return serializeState(store);
    },
    renderSectionText() {
      return renderSectionText(store);
    },
    renderContextText() {
      return renderContextText(store);
    },
    ruleCount() {
      return store.rules.length;
    },
  };
}

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  if (ctx.systemPrompt === null || typeof ctx.systemPrompt !== 'object') {
    throw new TypeError('ctx.systemPrompt is required for contextMemory role');
  }
  const service = createContextMemoryService(config);
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: () => service.renderSectionText(),
  });
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => service.renderContextText(),
  });
  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }
  return service;
}

export const __internal = {
  tokenize,
  termFrequency,
  cosineFromTermVectors,
  bm25Score,
  normalizeScores,
  hashContent,
  validateRule,
  buildIndex,
  retrieve,
  validateRoleOutput,
  validateTraceEntry,
  serializeState,
  renderSectionText,
  renderContextText,
  SECTION_NAME,
  CONTEXT_NAME,
  PREFIX,
};
