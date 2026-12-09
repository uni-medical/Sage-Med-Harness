// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'ctxmem-planner-auditor-twin';
export const inject = ['systemPrompt'];

const PREFIX = 'ctxmem-patwin';
const SECTION_NAME = PREFIX + ':memory';
const CONTEXT_NAME = PREFIX + ':memory-state';
const DEFAULT_BUFFER_CAPACITY = 64;
const DEFAULT_TOP_K = 3;
const HIGH_CONFIDENCE_THRESHOLD = 0.8;

// ---------- 纯逻辑：确定性摘要 ----------

const RESOURCE_ORDER = ['Patient', 'Encounter', 'Condition', 'MedicationRequest', 'Observation', 'Procedure'];

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function resourceSortKey(resource) {
  const id = typeof resource?.id === 'string' ? resource.id : '';
  return id;
}

function normalizeBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') {
    throw new TypeError('bundle must be an object');
  }
  const entries = Array.isArray(bundle.entry) ? bundle.entry : [];
  const byType = new Map();
  for (const entry of entries) {
    const resource = entry && typeof entry === 'object' ? entry.resource : undefined;
    if (!resource || typeof resource !== 'object') continue;
    const type = typeof resource.resourceType === 'string' ? resource.resourceType : 'Unknown';
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type).push(resource);
  }
  const ordered = [];
  const seen = new Set();
  for (const type of RESOURCE_ORDER) {
    if (!byType.has(type)) continue;
    seen.add(type);
    const list = byType.get(type).slice().sort((a, b) => {
      const ka = resourceSortKey(a);
      const kb = resourceSortKey(b);
      if (ka < kb) return -1;
      if (ka > kb) return 1;
      return stableStringify(a) < stableStringify(b) ? -1 : stableStringify(a) > stableStringify(b) ? 1 : 0;
    });
    ordered.push([type, list]);
  }
  const rest = [...byType.keys()].filter((t) => !seen.has(t)).sort();
  for (const type of rest) {
    const list = byType.get(type).slice().sort((a, b) => {
      const ka = resourceSortKey(a);
      const kb = resourceSortKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    ordered.push([type, list]);
  }
  return ordered;
}

function describeResource(resource) {
  const parts = [];
  if (typeof resource.id === 'string' && resource.id.length > 0) parts.push('id=' + resource.id);
  if (typeof resource.status === 'string') parts.push('status=' + resource.status);
  if (typeof resource.code === 'object' && resource.code !== null) {
    const text = typeof resource.code.text === 'string' ? resource.code.text : undefined;
    if (text) parts.push('code=' + text);
  }
  if (typeof resource.medicationCodeableConcept === 'object' && resource.medicationCodeableConcept !== null) {
    const text = typeof resource.medicationCodeableConcept.text === 'string' ? resource.medicationCodeableConcept.text : undefined;
    if (text) parts.push('medication=' + text);
  }
  if (typeof resource.valueQuantity === 'object' && resource.valueQuantity !== null) {
    const v = resource.valueQuantity.value;
    const u = resource.valueQuantity.unit;
    if (v !== undefined) parts.push('value=' + String(v) + (typeof u === 'string' ? u : ''));
  }
  if (typeof resource.effectiveDateTime === 'string') parts.push('effective=' + resource.effectiveDateTime);
  if (typeof resource.authoredOn === 'string') parts.push('authoredOn=' + resource.authoredOn);
  return parts.join(' ');
}

export function summarizeBundle(bundle) {
  const ordered = normalizeBundle(bundle);
  const lines = [];
  const structured = {};
  for (const [type, list] of ordered) {
    structured[type] = list.map((r) => ({ id: typeof r.id === 'string' ? r.id : null, status: typeof r.status === 'string' ? r.status : null }));
    lines.push(type + ' (' + list.length + '):');
    for (const resource of list) {
      lines.push('  - ' + describeResource(resource));
    }
  }
  const text = lines.join('\n');
  const digest = createHash('sha256').update(text).digest('hex');
  return { text, structured, digest, counts: Object.fromEntries(ordered.map(([t, l]) => [t, l.length])) };
}

// ---------- 纯逻辑：内存指南索引 ----------

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 0);
}

function termFrequency(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (const [, v] of a) na += v * v;
  for (const [, v] of b) nb += v * v;
  for (const [k, v] of a) {
    const w = b.get(k);
    if (w !== undefined) dot += v * w;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function createGuidelineIndex(chunks) {
  const list = Array.isArray(chunks) ? chunks : [];
  const docs = [];
  for (let i = 0; i < list.length; i += 1) {
    const chunk = list[i];
    if (!chunk || typeof chunk !== 'object') continue;
    const id = typeof chunk.id === 'string' && chunk.id.length > 0 ? chunk.id : 'chunk-' + i;
    const text = typeof chunk.text === 'string' ? chunk.text : '';
    docs.push({ id, text, tf: termFrequency(tokenize(text)) });
  }
  docs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    size: docs.length,
    query(queryText, topK) {
      const k = Number.isInteger(topK) && topK > 0 ? topK : DEFAULT_TOP_K;
      if (docs.length === 0) return [];
      const qtf = termFrequency(tokenize(queryText));
      if (qtf.size === 0) return [];
      const scored = docs.map((d) => ({ id: d.id, text: d.text, score: cosine(qtf, d.tf) }));
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      return scored.filter((s) => s.score > 0).slice(0, k);
    },
  };
}

// ---------- 纯逻辑：跨 episode 缓存与差异缓冲 ----------

export function createEpisodeMemory(options = {}) {
  const capacity = Number.isInteger(options.bufferCapacity) && options.bufferCapacity >= 0 ? options.bufferCapacity : DEFAULT_BUFFER_CAPACITY;
  const cache = new Map();
  const buffer = [];
  const stats = { cacheHits: 0, cacheMisses: 0, buffered: 0, evicted: 0, rejected: 0 };

  function cacheKey(patientId, digest) {
    if (typeof patientId !== 'string' || patientId.length === 0) throw new TypeError('patientId must be a non-empty string');
    if (typeof digest !== 'string' || digest.length === 0) throw new TypeError('digest must be a non-empty string');
    return patientId + '::' + digest;
  }

  return {
    get capacity() {
      return capacity;
    },
    get stats() {
      return { ...stats };
    },
    get bufferSize() {
      return buffer.length;
    },
    remember(patientId, digest, payload) {
      const key = cacheKey(patientId, digest);
      cache.set(key, payload);
      return key;
    },
    recall(patientId, digest) {
      const key = cacheKey(patientId, digest);
      if (cache.has(key)) {
        stats.cacheHits += 1;
        return { hit: true, value: cache.get(key) };
      }
      stats.cacheMisses += 1;
      return { hit: false, value: undefined };
    },
    offerDiscrepancy(record) {
      if (!record || typeof record !== 'object') {
        stats.rejected += 1;
        return { buffered: false, reason: 'invalid-record' };
      }
      const confidence = record.confidence;
      const coverageGate = record.coverage_gate;
      if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
        stats.rejected += 1;
        return { buffered: false, reason: 'invalid-confidence' };
      }
      if (typeof coverageGate !== 'boolean') {
        stats.rejected += 1;
        return { buffered: false, reason: 'invalid-coverage-gate' };
      }
      if (!(confidence >= HIGH_CONFIDENCE_THRESHOLD && coverageGate === false)) {
        stats.rejected += 1;
        return { buffered: false, reason: 'below-threshold' };
      }
      if (capacity === 0) {
        stats.rejected += 1;
        return { buffered: false, reason: 'capacity-zero' };
      }
      const entry = {
        patientId: typeof record.patientId === 'string' ? record.patientId : null,
        confidence,
        coverage_gate: false,
        buffer_flag: true,
      };
      buffer.push(entry);
      stats.buffered += 1;
      while (buffer.length > capacity) {
        buffer.shift();
        stats.evicted += 1;
      }
      return { buffered: true, size: buffer.length };
    },
    drainBuffer() {
      const out = buffer.slice();
      buffer.length = 0;
      return out;
    },
    peekBuffer() {
      return buffer.slice();
    },
  };
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const topK = Number.isInteger(cfg.topK) && cfg.topK > 0 ? cfg.topK : DEFAULT_TOP_K;
  const bufferCapacity = Number.isInteger(cfg.bufferCapacity) && cfg.bufferCapacity >= 0 ? cfg.bufferCapacity : DEFAULT_BUFFER_CAPACITY;
  const guidelineChunks = Array.isArray(cfg.guidelineChunks) ? cfg.guidelineChunks : [];

  const index = createGuidelineIndex(guidelineChunks);
  const memory = createEpisodeMemory({ bufferCapacity });
  const state = {
    snapshot: null,
    guidelineHits: [],
    lastQuery: '',
  };

  const service = {
    summarize(bundle) {
      const summary = summarizeBundle(bundle);
      // 空 bundle 不携带可记忆内容：返回摘要，但不覆盖上一次非空快照。
      if (summary.text.length > 0) state.snapshot = summary;
      return summary;
    },
    queryGuidelines(queryText) {
      state.lastQuery = typeof queryText === 'string' ? queryText : '';
      state.guidelineHits = index.query(state.lastQuery, topK);
      return state.guidelineHits.slice();
    },
    rememberEpisode(patientId, digest, payload) {
      return memory.remember(patientId, digest, payload);
    },
    recallEpisode(patientId, digest) {
      return memory.recall(patientId, digest);
    },
    offerDiscrepancy(record) {
      return memory.offerDiscrepancy(record);
    },
    drainBuffer() {
      return memory.drainBuffer();
    },
    peekBuffer() {
      return memory.peekBuffer();
    },
    stats() {
      return { ...memory.stats, guidelineIndexSize: index.size, bufferCapacity: memory.capacity };
    },
    state() {
      return {
        hasSnapshot: state.snapshot !== null,
        snapshotDigest: state.snapshot ? state.snapshot.digest : null,
        guidelineHits: state.guidelineHits.map((h) => h.id),
        lastQuery: state.lastQuery,
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX + ':memory', service);
  }

  const renderSection = () => {
    const lines = [];
    lines.push('Deterministic patient context (template-flattened, no inference):');
    lines.push('Snapshot digest: ' + (state.snapshot ? state.snapshot.digest : '(none)'));
    if (state.snapshot) {
      lines.push(state.snapshot.text);
    } else {
      lines.push('(no patient snapshot loaded)');
    }
    lines.push('');
    lines.push('Guideline memory (top-' + topK + ', index size ' + index.size + '):');
    if (state.guidelineHits.length === 0) {
      lines.push('(no guideline snippets retrieved; patient context only)');
    } else {
      for (const hit of state.guidelineHits) {
        lines.push('- [' + hit.id + '] ' + hit.text);
      }
    }
    return lines.join('\n');
  };

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 40,
    text: renderSection,
  });

  if (typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      text: () => {
        const s = service.state();
        const st = service.stats();
        return JSON.stringify({
          snapshotDigest: s.snapshotDigest,
          snapshotText: state.snapshot ? state.snapshot.text : '',
          guidelineHits: s.guidelineHits,
          cacheHits: st.cacheHits,
          cacheMisses: st.cacheMisses,
          buffered: st.buffered,
          evicted: st.evicted,
          bufferSize: memory.bufferSize,
        });
      },
    });
  }

  return service;
}
