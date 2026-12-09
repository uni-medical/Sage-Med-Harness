// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medcase-rag-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'medcaseRagMemory';
const FEATURE_KEYS = [
  'age',
  'sex',
  'chiefComplaint',
  'symptoms',
  'medicalHistory',
  'physicalExam',
  'labTests',
  'imagingReport',
  'diagnosis',
  'treatmentPlan',
  'primaryDepartment',
  'secondaryDepartment',
];
const CONTEXT_NAME = `${PREFIX}.retrievedCases`;
const EMBED_DIM = 64;
const DEFAULT_TOP_K = 3;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_CONTEXT_CHARS = 4000;
const DEFAULT_SYMPTOM_CHARS = 70;
const WRITE_BACK_SOURCE = 'turn/end';
const CASE_CONTENT_KEYS = [
  'chiefComplaint',
  'symptoms',
  'medicalHistory',
  'physicalExam',
  'labTests',
  'imagingReport',
  'diagnosis',
  'treatmentPlan',
];

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
}

function normalizeText(value) {
  return String(value)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

function tokenize(text) {
  const normalized = normalizeText(text);
  if (normalized.length === 0) return [];
  const tokens = [];
  const latin = normalized.match(/[a-z0-9]+/g);
  if (latin) tokens.push(...latin);
  const cjk = normalized.match(/[\u4e00-\u9fff]/g);
  if (cjk) {
    for (let i = 0; i < cjk.length; i += 1) {
      tokens.push(cjk[i]);
      if (i + 1 < cjk.length) tokens.push(cjk[i] + cjk[i + 1]);
    }
  }
  return tokens;
}

/**
 * Deterministic bag-of-tokens embedding. Not a semantic model; it is a
 * reproducible stand-in for the paper's text-embedding-ada-002 step.
 */
export function embedText(text, dim = EMBED_DIM) {
  assertString(text, 'text');
  if (!Number.isInteger(dim) || dim <= 0) {
    throw new RangeError('dim must be a positive integer');
  }
  const vector = new Array(dim).fill(0);
  const tokens = tokenize(text);
  for (const token of tokens) {
    const digest = createHash('sha256').update(token, 'utf8').digest();
    const index = digest.readUInt32BE(0) % dim;
    const sign = digest[4] % 2 === 0 ? 1 : -1;
    vector[index] += sign;
  }
  return vector;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity expects two arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('vectors must have equal length');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new TypeError('vector components must be finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Truncate a symptom description to the paper's ~70 character retrieval key.
 */
export function symptomKey(text, maxChars = DEFAULT_SYMPTOM_CHARS) {
  assertString(text, 'text');
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError('maxChars must be a positive integer');
  }
  const normalized = normalizeText(text);
  const chars = Array.from(normalized);
  return chars.slice(0, maxChars).join('');
}

/**
 * Normalize a raw case record into the 12 named features.
 */
export function normalizeCase(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('case must be a plain object');
  }
  const features = {};
  for (const key of FEATURE_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) {
      features[key] = '';
    } else if (typeof value === 'string') {
      features[key] = value;
    } else if (Array.isArray(value)) {
      features[key] = value.map((v) => String(v)).join(', ');
    } else {
      features[key] = String(value);
    }
  }
  if (features.primaryDepartment.trim() === '') {
    throw new Error('case.primaryDepartment is required for partitioning');
  }
  return features;
}

function buildRetrievalText(features) {
  const parts = [features.symptoms, features.chiefComplaint, features.medicalHistory];
  return parts.filter((p) => p && p.trim() !== '').join(' ');
}

function makeEntry(features, { verified, source }) {
  const retrievalText = symptomKey(buildRetrievalText(features));
  return {
    id: createHash('sha256')
      .update(JSON.stringify(features) + '|' + String(verified) + '|' + String(source))
      .digest('hex')
      .slice(0, 16),
    features,
    retrievalText,
    vector: embedText(retrievalText),
    verified: Boolean(verified),
    source: source || 'unknown',
    createdAt: Date.now(),
  };
}

/**
 * Read-only projection of a stored case.
 *
 * `features` is an accessor, not a data property: every read materializes a
 * fresh copy of the 12 named features. A caller that mutates the record it
 * received therefore cannot corrupt the library, and the same projection can
 * be re-read (by the renderer, by `lastResults`, or by a later `assemble`)
 * without ever observing a caller-side edit.
 */
export function makeResult(entry, score) {
  return {
    id: entry.id,
    score,
    verified: Boolean(entry.verified),
    source: entry.source,
    get features() {
      return { ...entry.features };
    },
  };
}

/**
 * In-memory partitioned case store. Pure logic, no I/O.
 */
export function createCaseStore(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0
    ? options.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const partitions = new Map();
  let total = 0;

  function partitionOf(dept) {
    const key = normalizeText(dept);
    if (!partitions.has(key)) partitions.set(key, []);
    return partitions.get(key);
  }

  function evictIfNeeded() {
    while (total > maxEntries) {
      let oldest = null;
      let oldestBucket = null;
      for (const bucket of partitions.values()) {
        for (const entry of bucket) {
          if (!entry.verified && (oldest === null || entry.createdAt < oldest.createdAt)) {
            oldest = entry;
            oldestBucket = bucket;
          }
        }
      }
      if (oldest === null) {
        for (const bucket of partitions.values()) {
          for (const entry of bucket) {
            if (oldest === null || entry.createdAt < oldest.createdAt) {
              oldest = entry;
              oldestBucket = bucket;
            }
          }
        }
      }
      if (oldest === null) break;
      const idx = oldestBucket.indexOf(oldest);
      if (idx >= 0) oldestBucket.splice(idx, 1);
      total -= 1;
    }
  }

  return {
    add(rawCase, meta = {}) {
      const features = normalizeCase(rawCase);
      const entry = makeEntry(features, {
        verified: meta.verified === true,
        source: meta.source,
      });
      const bucket = partitionOf(features.primaryDepartment);
      if (bucket.some((e) => e.id === entry.id)) {
        return { added: false, id: entry.id };
      }
      bucket.push(entry);
      total += 1;
      evictIfNeeded();
      return { added: true, id: entry.id };
    },
    search(queryText, { primaryDepartment, topK = DEFAULT_TOP_K } = {}) {
      assertString(queryText, 'queryText');
      if (!Number.isInteger(topK) || topK <= 0) {
        throw new RangeError('topK must be a positive integer');
      }
      const key = normalizeText(primaryDepartment || '');
      const bucket = key === '' ? [] : (partitions.get(key) || []);
      const queryVector = embedText(symptomKey(queryText));
      const scored = bucket.map((entry) => ({
        entry,
        score: cosineSimilarity(queryVector, entry.vector),
      }));
      scored.sort((a, b) => {
        if (a.entry.verified !== b.entry.verified) return a.entry.verified ? -1 : 1;
        if (b.score !== a.score) return b.score - a.score;
        return a.entry.createdAt - b.entry.createdAt;
      });
      return scored.slice(0, topK).map(({ entry, score }) => makeResult(entry, score));
    },
    stats() {
      const byDepartment = {};
      let verified = 0;
      let pseudo = 0;
      for (const [dept, bucket] of partitions.entries()) {
        byDepartment[dept] = bucket.length;
        for (const entry of bucket) {
          if (entry.verified) verified += 1;
          else pseudo += 1;
        }
      }
      return { total, verified, pseudo, byDepartment };
    },
    clear() {
      partitions.clear();
      total = 0;
    },
  };
}

function renderContext(results, maxChars) {
  if (!Array.isArray(results) || results.length === 0) {
    return 'No similar prior cases were retrieved for the current department.';
  }
  const lines = [];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    const tag = r.verified ? 'verified' : 'pseudo';
    lines.push(
      `Case ${i + 1} [${tag}, similarity=${r.score.toFixed(3)}]: ` +
        `chiefComplaint=${r.features.chiefComplaint || 'n/a'}; ` +
        `symptoms=${r.features.symptoms || 'n/a'}; ` +
        `diagnosis=${r.features.diagnosis || 'n/a'}; ` +
        `treatmentPlan=${r.features.treatmentPlan || 'n/a'}`
    );
  }
  let text = lines.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars);
  return text;
}

const WRITE_BACK_FIELD = new RegExp(
  '^[\\s>*\\u2022#-]*(' + FEATURE_KEYS.join('|') + ')\\s*[:\\uFF1A]\\s*(.+?)\\s*$',
  'i'
);

/**
 * Strip decorative markdown/punctuation that wraps a value written in a real
 * chat message, without changing the clinical text itself.
 */
function cleanFieldValue(value) {
  return String(value)
    .replace(/^[`"'*>\u201c\u201d]+/, '')
    .replace(/[`"'*>\u201c\u201d]+$/, '')
    .trim();
}

/**
 * Read the named case features out of free-form turn text. Only `key: value`
 * lines whose key is one of the 12 named features are consumed, so ordinary
 * prose (including the rendered memory context) never fabricates a case.
 */
export function extractCaseFields(text) {
  const fields = {};
  if (typeof text !== 'string' || text.trim() === '') return fields;
  const canonical = new Map(FEATURE_KEYS.map((key) => [key.toLowerCase(), key]));
  for (const line of text.split(/\r?\n/)) {
    const match = WRITE_BACK_FIELD.exec(line);
    if (!match) continue;
    const key = canonical.get(match[1].toLowerCase());
    if (key === undefined) continue;
    const value = cleanFieldValue(match[2]);
    if (value === '') continue;
    fields[key] = value;
  }
  return fields;
}

/**
 * Derive the case completed by one turn from its real user/assistant text.
 * The user's case summary is authoritative; the assistant reply only fills
 * fields the user did not state. No department (or no case content at all)
 * means the turn did not complete a case and nothing is written back.
 */
export function deriveCaseWriteBack(userText, assistantText) {
  const fromUser = extractCaseFields(userText);
  const fromAssistant = extractCaseFields(assistantText);
  const fields = { ...fromAssistant, ...fromUser };
  const department = typeof fields.primaryDepartment === 'string'
    ? fields.primaryDepartment.trim()
    : '';
  if (department === '') return null;
  const hasCaseContent = CASE_CONTENT_KEYS.some(
    (key) => typeof fields[key] === 'string' && fields[key].trim() !== ''
  );
  if (!hasCaseContent) return null;
  return { ...fields, primaryDepartment: department };
}

/** Flatten a message content value (string or text blocks) into plain text. */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object' && typeof block.text === 'string') {
      if (block.type === undefined || block.type === 'text') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('contextMemory plugin requires ctx.systemPrompt.context');
  }
  const topK = Number.isInteger(config.topK) && config.topK > 0 ? config.topK : DEFAULT_TOP_K;
  const maxEntries = Number.isInteger(config.maxEntries) && config.maxEntries > 0
    ? config.maxEntries
    : DEFAULT_MAX_ENTRIES;
  const maxContextChars = Number.isInteger(config.maxContextChars) && config.maxContextChars > 0
    ? config.maxContextChars
    : DEFAULT_MAX_CONTEXT_CHARS;

  const store = createCaseStore({ maxEntries });
  const state = {
    department: '',
    queryText: '',
    lastResults: [],
  };

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    required: true,
    text: () => {
      if (!state.department) {
        return 'MedCase-RAG memory: no department selected yet; no prior cases retrieved.';
      }
      const results = store.search(state.queryText, {
        primaryDepartment: state.department,
        topK,
      });
      state.lastResults = results.map((r) => ({
        id: r.id,
        verified: r.verified,
        source: r.source,
        score: r.score,
        features: { ...r.features },
      }));
      return (
        `MedCase-RAG memory (department=${state.department}, topK=${topK}):\n` +
        renderContext(results, maxContextChars)
      );
    },
  });

  const service = {
    setQuery({ primaryDepartment, queryText } = {}) {
      if (primaryDepartment !== undefined) {
        assertString(primaryDepartment, 'primaryDepartment');
        state.department = primaryDepartment;
      }
      if (queryText !== undefined) {
        assertString(queryText, 'queryText');
        state.queryText = queryText;
      }
      return { department: state.department, queryText: state.queryText };
    },
    addVerifiedCase(rawCase) {
      return store.add(rawCase, { verified: true, source: 'verified' });
    },
    addPseudoCase(rawCase) {
      return store.add(rawCase, { verified: false, source: 'pseudo' });
    },
    search(queryText, primaryDepartment) {
      return store.search(queryText, { primaryDepartment, topK });
    },
    stats() {
      return store.stats();
    },
    lastResults() {
      return state.lastResults.map((snapshot) => makeResult(snapshot, snapshot.score));
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }

  if (typeof ctx.on === 'function') {
    // Per-session buffer of the real turn text: `turn/end` data carries only
    // `{turn, reason}`, so the completed case is derived from the messages the
    // host actually committed during this turn.
    const pendingTurns = new WeakMap();
    const turnOf = (session) => {
      let pending = pendingTurns.get(session);
      if (pending === undefined) {
        pending = { user: [], assistant: [] };
        pendingTurns.set(session, pending);
      }
      return pending;
    };
    ctx.on('session/event', (session, event) => {
      if (session === null || typeof session !== 'object') return;
      if (!event || typeof event !== 'object') return;
      if (event.type === 'user/message') {
        const text = messageText(event.data && event.data.content);
        if (text.trim() !== '') turnOf(session).user.push(text);
        return;
      }
      if (event.type === 'assistant/message') {
        const message = event.data && event.data.message;
        const text = messageText(message && message.content);
        if (text.trim() !== '') turnOf(session).assistant.push(text);
        return;
      }
      if (event.type !== 'turn/end') return;
      const pending = pendingTurns.get(session);
      pendingTurns.delete(session);
      if (pending === undefined) return;
      const completedCase = deriveCaseWriteBack(
        pending.user.join('\n'),
        pending.assistant.join('\n')
      );
      if (completedCase === null) return;
      try {
        store.add(completedCase, { verified: false, source: WRITE_BACK_SOURCE });
      } catch {
        // A malformed completed case must never break the real session.
      }
    }, { global: true });
  }

  return service;
}

export default { name, inject, apply };