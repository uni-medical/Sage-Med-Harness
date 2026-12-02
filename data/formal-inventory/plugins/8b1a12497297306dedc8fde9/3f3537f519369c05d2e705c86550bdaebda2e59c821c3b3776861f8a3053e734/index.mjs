// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biolab-hierarchical-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'biolabMemory';
const DEFAULT_STM_CAPACITY = 32;
const DEFAULT_TOP_K = 5;
const DEFAULT_UPDATE_THRESHOLD = 0.6;
const DEFAULT_DELETE_THRESHOLD = 0.85;
/**
 * Relevance floor for consolidation. Two cases sit below `updateThreshold`:
 *
 * - similarity at or below the floor means the candidate and the best neighbour
 *   share only a stray token (a common term among many unseen tokens). Such an
 *   overlap is vocabulary noise, not a duplicate and not a refinement, so the
 *   consolidation is a NOOP and the stored fact is left untouched.
 * - similarity above the floor but below `updateThreshold` means the candidate is
 *   related yet distinct knowledge, so it is ADDed as its own fact. Suppressing
 *   these candidates (the pre-repair behaviour) silently dropped related facts.
 *
 * A candidate with no overlapping neighbour at all is novel and is ADDed.
 */
const DEFAULT_MIN_NEIGHBOUR_SCORE = 0.1;
/**
 * Prompt budget for the STM summary. The full window stays in the buffer and
 * `recordCount` always reports its real length, but only the most recent items are
 * inlined into the prompt so the injected block stays compact once the window fills.
 */
const MAX_SUMMARY_ITEMS = 12;
const DEFAULT_RETRIEVAL_WEIGHT = 1;
const DEFAULT_TOOL_CONFIDENCE = 0.5;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are',
  'was', 'were', 'be', 'been', 'by', 'as', 'at', 'it', 'its', 'this', 'that', 'from',
]);

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertUnitInterval(value, label) {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 1) {
    throw new TypeError(`${label} must be a number in [0, 1]`);
  }
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/** Deterministic tokenisation: lowercase, split on non-alphanumeric, drop stopwords. */
export function tokenize(text) {
  assertNonEmptyString(text, 'text');
  const raw = text.toLowerCase().split(/[^a-z0-9]+/);
  const out = [];
  for (const token of raw) {
    if (token.length === 0) continue;
    if (STOPWORDS.has(token)) continue;
    out.push(token);
  }
  return out;
}

/** Deterministic Jaccard similarity over token sets. Returns 0..1. */
export function similarity(a, b) {
  assertNonEmptyString(a, 'a');
  assertNonEmptyString(b, 'b');
  const setA = new Set(tokenize(a));
  const setB = new Set(tokenize(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const token of setA) {
    if (setB.has(token)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  if (union === 0) return 0;
  return inter / union;
}

/**
 * Short-term memory: fixed-capacity FIFO buffer of annotated records.
 */
export class ShortTermMemory {
  constructor(capacity = DEFAULT_STM_CAPACITY) {
    assertPositiveInteger(capacity, 'capacity');
    this.capacity = capacity;
    this.records = [];
    this.evicted = 0;
  }

  push({ sourceAgent, artifactType, content, timestamp } = {}) {
    assertNonEmptyString(sourceAgent, 'sourceAgent');
    assertNonEmptyString(artifactType, 'artifactType');
    assertNonEmptyString(content, 'content');
    const ts = timestamp === undefined ? Date.now() : timestamp;
    if (typeof ts !== 'number' || Number.isNaN(ts)) {
      throw new TypeError('timestamp must be a number');
    }
    const record = Object.freeze({
      id: randomUUID(),
      timestamp: ts,
      sourceAgent,
      artifactType,
      content,
    });
    this.records.push(record);
    while (this.records.length > this.capacity) {
      this.records.shift();
      this.evicted += 1;
    }
    return record;
  }

  size() {
    return this.records.length;
  }

  snapshot() {
    return this.records.slice();
  }

  clear() {
    const n = this.records.length;
    this.records = [];
    return n;
  }

  /**
   * Summarise the session log into salient facts and decisions.
   * Deterministic: groups by artifactType, keeps the most recent content per type,
   * inlines only the newest MAX_SUMMARY_ITEMS facts/decisions (a compact prompt
   * budget; the full window stays queryable through the buffer), and records the
   * set of contributing agents.
   */
  summarize() {
    const byType = new Map();
    const agents = new Set();
    for (const record of this.records) {
      agents.add(record.sourceAgent);
      byType.set(record.artifactType, record.content);
    }
    const facts = [];
    const decisions = [];
    for (const [artifactType, content] of byType.entries()) {
      if (artifactType === 'decision') {
        decisions.push(content);
      } else {
        facts.push({ artifactType, content });
      }
    }
    return {
      recordCount: this.records.length,
      evictedCount: this.evicted,
      agents: Array.from(agents).sort(),
      facts: facts.length > MAX_SUMMARY_ITEMS ? facts.slice(-MAX_SUMMARY_ITEMS) : facts,
      decisions: decisions.length > MAX_SUMMARY_ITEMS ? decisions.slice(-MAX_SUMMARY_ITEMS) : decisions,
    };
  }
}

/**
 * Long-term memory: user-profile key-value store plus factual store with
 * deterministic similarity retrieval and transactional audit log.
 */
export class LongTermMemory {
  constructor({
    topK = DEFAULT_TOP_K,
    updateThreshold = DEFAULT_UPDATE_THRESHOLD,
    deleteThreshold = DEFAULT_DELETE_THRESHOLD,
    minNeighbourScore = DEFAULT_MIN_NEIGHBOUR_SCORE,
  } = {}) {
    assertPositiveInteger(topK, 'topK');
    assertUnitInterval(updateThreshold, 'updateThreshold');
    assertUnitInterval(deleteThreshold, 'deleteThreshold');
    assertUnitInterval(minNeighbourScore, 'minNeighbourScore');
    if (deleteThreshold < updateThreshold) {
      throw new RangeError('deleteThreshold must be >= updateThreshold');
    }
    if (minNeighbourScore >= updateThreshold) {
      throw new RangeError('minNeighbourScore must be < updateThreshold');
    }
    this.topK = topK;
    this.updateThreshold = updateThreshold;
    this.deleteThreshold = deleteThreshold;
    this.minNeighbourScore = minNeighbourScore;
    this.profiles = new Map();
    this.facts = [];
    this.audit = [];
    this.retrievalWeight = DEFAULT_RETRIEVAL_WEIGHT;
    this.toolConfidence = new Map();
  }

  setProfile(userId, key, value) {
    assertNonEmptyString(userId, 'userId');
    assertNonEmptyString(key, 'key');
    let bucket = this.profiles.get(userId);
    if (!bucket) {
      bucket = new Map();
      this.profiles.set(userId, bucket);
    }
    bucket.set(key, value);
    return value;
  }

  getProfile(userId, key) {
    assertNonEmptyString(userId, 'userId');
    assertNonEmptyString(key, 'key');
    const bucket = this.profiles.get(userId);
    if (!bucket) return undefined;
    return bucket.get(key);
  }

  listProfile(userId) {
    assertNonEmptyString(userId, 'userId');
    const bucket = this.profiles.get(userId);
    if (!bucket) return {};
    const out = {};
    for (const [k, v] of bucket.entries()) out[k] = v;
    return out;
  }

  /**
   * Retrieve top-k facts by deterministic similarity, weighted by retrievalWeight.
   */
  retrieve(query, k = this.topK) {
    assertNonEmptyString(query, 'query');
    assertPositiveInteger(k, 'k');
    const scored = [];
    for (const fact of this.facts) {
      const base = similarity(query, fact.content);
      const score = base * this.retrievalWeight;
      if (score > 0) scored.push({ fact, score });
    }
    scored.sort((x, y) => {
      if (y.score !== x.score) return y.score - x.score;
      return x.fact.id < y.fact.id ? -1 : x.fact.id > y.fact.id ? 1 : 0;
    });
    return scored.slice(0, k).map((entry) => ({ ...entry.fact, score: entry.score }));
  }

  /**
   * Consolidate a candidate memory against the factual store.
   * Emits ADD / UPDATE / DELETE / NOOP with an audit record containing
   * pre/post states and rationale.
   */
  consolidate({ content, source = 'consolidation', rationale } = {}) {
    assertNonEmptyString(content, 'content');
    assertNonEmptyString(source, 'source');
    const neighbours = this.retrieve(content, this.topK);
    const best = neighbours.length > 0 ? neighbours[0] : null;
    let operation;
    let pre = null;
    let post = null;
    let reason;

    if (!best) {
      operation = 'ADD';
      reason = 'no neighbour above similarity floor';
    } else if (best.score >= this.deleteThreshold) {
      operation = 'DELETE';
      reason = `neighbour ${best.id} similarity ${best.score.toFixed(4)} >= deleteThreshold ${this.deleteThreshold}`;
    } else if (best.score >= this.updateThreshold) {
      operation = 'UPDATE';
      reason = `neighbour ${best.id} similarity ${best.score.toFixed(4)} >= updateThreshold ${this.updateThreshold}`;
    } else if (best.score <= this.minNeighbourScore) {
      operation = 'NOOP';
      reason = `best neighbour ${best.id} similarity ${best.score.toFixed(4)} at or below relevance floor ${this.minNeighbourScore}; only a stray token is shared, nothing to consolidate`;
    } else {
      operation = 'ADD';
      reason = `best neighbour ${best.id} similarity ${best.score.toFixed(4)} above relevance floor ${this.minNeighbourScore} but below updateThreshold ${this.updateThreshold}; related but distinct, store as a new fact`;
    }

    if (operation === 'ADD') {
      const fact = Object.freeze({
        id: randomUUID(),
        content,
        source,
        createdAt: Date.now(),
        revisions: 0,
      });
      this.facts.push(fact);
      post = fact;
    } else if (operation === 'UPDATE') {
      const index = this.facts.findIndex((f) => f.id === best.id);
      pre = this.facts[index];
      const updated = Object.freeze({
        ...pre,
        content,
        source,
        updatedAt: Date.now(),
        revisions: pre.revisions + 1,
      });
      this.facts[index] = updated;
      post = updated;
    } else if (operation === 'DELETE') {
      const index = this.facts.findIndex((f) => f.id === best.id);
      pre = this.facts[index];
      this.facts.splice(index, 1);
    }

    const auditRecord = Object.freeze({
      id: randomUUID(),
      operation,
      candidate: content,
      source,
      neighbours: neighbours.map((n) => ({ id: n.id, score: n.score })),
      pre,
      post,
      rationale: rationale === undefined ? reason : `${reason}; ${rationale}`,
      timestamp: Date.now(),
    });
    this.audit.push(auditRecord);
    return auditRecord;
  }

  /**
   * Ingest user feedback on retrieval quality or tool performance.
   * Feedback becomes a factual entry and adjusts retrieval weight / tool confidence.
   */
  ingestFeedback({ userId, kind, target, score, comment } = {}) {
    assertNonEmptyString(userId, 'userId');
    assertNonEmptyString(kind, 'kind');
    if (kind !== 'retrieval' && kind !== 'tool') {
      throw new TypeError("kind must be 'retrieval' or 'tool'");
    }
    assertNonEmptyString(target, 'target');
    assertUnitInterval(score, 'score');
    const text = comment === undefined
      ? `user feedback ${kind} on ${target} score ${score}`
      : `user feedback ${kind} on ${target} score ${score}: ${comment}`;
    const auditRecord = this.consolidate({ content: text, source: `feedback:${userId}` });

    if (kind === 'retrieval') {
      const delta = (score - 0.5) * 0.2;
      this.retrievalWeight = Math.min(2, Math.max(0.5, this.retrievalWeight + delta));
    } else {
      const previous = this.toolConfidence.has(target) ? this.toolConfidence.get(target) : DEFAULT_TOOL_CONFIDENCE;
      const next = Math.min(1, Math.max(0, previous + (score - previous) * 0.3));
      this.toolConfidence.set(target, next);
    }
    return auditRecord;
  }

  getToolConfidence(toolName) {
    assertNonEmptyString(toolName, 'toolName');
    return this.toolConfidence.has(toolName) ? this.toolConfidence.get(toolName) : DEFAULT_TOOL_CONFIDENCE;
  }

  getRetrievalWeight() {
    return this.retrievalWeight;
  }

  auditLog() {
    return this.audit.slice();
  }
}

/**
 * Render the memory state into a prompt section text.
 */
export function renderMemoryContext({ stmSummary, profile, facts, retrievalWeight, toolConfidence } = {}) {
  const lines = [];
  lines.push('Hierarchical agent memory (STM + LTM).');
  if (stmSummary) {
    lines.push(`STM records: ${stmSummary.recordCount} (evicted ${stmSummary.evictedCount}); agents: ${stmSummary.agents.join(', ') || 'none'}`);
    if (stmSummary.decisions.length > 0) {
      lines.push('STM decisions:');
      for (const d of stmSummary.decisions) lines.push(`- ${d}`);
    }
    if (stmSummary.facts.length > 0) {
      lines.push('STM salient facts:');
      for (const f of stmSummary.facts) lines.push(`- [${f.artifactType}] ${f.content}`);
    }
  }
  if (profile && Object.keys(profile).length > 0) {
    lines.push('LTM user profile:');
    for (const key of Object.keys(profile).sort()) {
      lines.push(`- ${key}: ${String(profile[key])}`);
    }
  }
  if (Array.isArray(facts) && facts.length > 0) {
    lines.push('LTM retrieved facts:');
    for (const f of facts) lines.push(`- (${f.score.toFixed(3)}) ${f.content}`);
  }
  if (typeof retrievalWeight === 'number') {
    lines.push(`Retrieval weight: ${retrievalWeight.toFixed(3)}`);
  }
  if (toolConfidence && toolConfidence.size > 0) {
    lines.push('Tool confidence:');
    for (const [tool, value] of Array.from(toolConfidence.entries()).sort()) {
      lines.push(`- ${tool}: ${value.toFixed(3)}`);
    }
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  assertPlainObject(config, 'config');
  const stmCapacity = config.stmCapacity === undefined ? DEFAULT_STM_CAPACITY : config.stmCapacity;
  const topK = config.topK === undefined ? DEFAULT_TOP_K : config.topK;
  const updateThreshold = config.updateThreshold === undefined ? DEFAULT_UPDATE_THRESHOLD : config.updateThreshold;
  const deleteThreshold = config.deleteThreshold === undefined ? DEFAULT_DELETE_THRESHOLD : config.deleteThreshold;
  const minNeighbourScore = config.minNeighbourScore === undefined ? DEFAULT_MIN_NEIGHBOUR_SCORE : config.minNeighbourScore;
  const userId = config.userId === undefined ? 'default' : config.userId;
  assertNonEmptyString(userId, 'config.userId');

  const stm = new ShortTermMemory(stmCapacity);
  const ltm = new LongTermMemory({ topK, updateThreshold, deleteThreshold, minNeighbourScore });

  const service = {
    stm,
    ltm,
    userId,
    record(entry) {
      return stm.push(entry);
    },
    summarize() {
      return stm.summarize();
    },
    retrieve(query, k) {
      return ltm.retrieve(query, k === undefined ? topK : k);
    },
    consolidate(candidate) {
      return ltm.consolidate(candidate);
    },
    feedback(payload) {
      return ltm.ingestFeedback({ userId, ...payload });
    },
    setProfile(key, value) {
      return ltm.setProfile(userId, key, value);
    },
    getProfile(key) {
      return ltm.getProfile(userId, key);
    },
    auditLog() {
      return ltm.auditLog();
    },
    render() {
      return renderMemoryContext({
        stmSummary: stm.summarize(),
        profile: ltm.listProfile(userId),
        facts: ltm.retrieve('memory', topK),
        retrievalWeight: ltm.getRetrievalWeight(),
        toolConfidence: ltm.toolConfidence,
      });
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.state`,
      order: 900,
      text: () => service.render(),
    });
  }

  return service;
}

export default { name, inject, apply };
