// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medkgent-two-stage-orchestrator';
export const inject = ['agents'];

export const RELATIONS = Object.freeze({
  Associate: 'bidirectional',
  Negative_Correlate: 'bidirectional',
  Positive_Correlate: 'bidirectional',
  Compare: 'bidirectional',
  Cotreat: 'bidirectional',
  Interact: 'bidirectional',
  Drug_Interact: 'bidirectional',
  Cause: 'unidirectional',
  Inhibit: 'unidirectional',
  Treat: 'unidirectional',
  Stimulate: 'unidirectional',
  Prevent: 'unidirectional',
});

export const DEFAULT_CONFIG = Object.freeze({
  confidenceThreshold: 0.6,
  confidenceQuantum: 0.05,
  sampleCount: 50,
  maxTriplesPerAbstract: 200,
  maxAbstractsPerDay: 100000,
  maxDays: 20000,
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function assertUnitInterval(v, label) {
  assertFiniteNumber(v, label);
  if (v < 0 || v > 1) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return v;
}

function assertDateString(v, label) {
  assertNonEmptyString(v, label);
  if (!DATE_RE.test(v)) {
    throw new TypeError(`${label} must be YYYY-MM-DD`);
  }
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new RangeError(`${label} is not a valid calendar date: ${v}`);
  }
  return v;
}

function assertPmid(v, label) {
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v <= 0) {
      throw new RangeError(`${label} must be a positive integer`);
    }
    return v;
  }
  if (typeof v === 'string') {
    if (!/^[1-9]\d*$/.test(v)) {
      throw new TypeError(`${label} must be a positive integer string`);
    }
    return Number(v);
  }
  throw new TypeError(`${label} must be a positive integer or numeric string`);
}

/** 向下取整到 quantum 的最近倍数，并夹到 [0,1]。 */
export function quantizeConfidence(value, quantum = DEFAULT_CONFIG.confidenceQuantum) {
  assertUnitInterval(value, 'confidence');
  assertFiniteNumber(quantum, 'quantum');
  if (quantum <= 0 || quantum > 1) {
    throw new RangeError('quantum must be within (0, 1]');
  }
  const steps = Math.floor(value / quantum + 1e-9);
  const q = steps * quantum;
  return Math.min(1, Math.max(0, Number(q.toFixed(10))));
}

/** 采样频率置信度：count / total，向下取整到 quantum。 */
export function samplingConfidence(count, total, quantum = DEFAULT_CONFIG.confidenceQuantum) {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative integer');
  }
  if (!Number.isInteger(total) || total <= 0) {
    throw new RangeError('total must be a positive integer');
  }
  if (count > total) {
    throw new RangeError('count must not exceed total');
  }
  return quantizeConfidence(count / total, quantum);
}

/** 证据累积强化函数 s = 1 - (1-s)(1-s0)。 */
export function reinforceConfidence(existing, incoming) {
  assertUnitInterval(existing, 'existing confidence');
  assertUnitInterval(incoming, 'incoming confidence');
  return Number((1 - (1 - existing) * (1 - incoming)).toFixed(10));
}

export function tripleKey(headId, relation, tailId) {
  assertNonEmptyString(headId, 'headId');
  assertNonEmptyString(relation, 'relation');
  assertNonEmptyString(tailId, 'tailId');
  return `${headId}\u0000${relation}\u0000${tailId}`;
}

export function entityPairKey(headId, tailId) {
  assertNonEmptyString(headId, 'headId');
  assertNonEmptyString(tailId, 'tailId');
  return `${headId}\u0000${tailId}`;
}

/** 校验并规范化一条候选三元组。 */
export function normalizeTriple(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('triple must be an object');
  }
  const headId = assertNonEmptyString(raw.headId, 'headId');
  const tailId = assertNonEmptyString(raw.tailId, 'tailId');
  const relation = assertNonEmptyString(raw.relation, 'relation');
  if (!Object.prototype.hasOwnProperty.call(RELATIONS, relation)) {
    throw new RangeError(`unknown relation type: ${relation}`);
  }
  const confidence = assertUnitInterval(raw.confidence, 'confidence');
  const pmid = assertPmid(raw.pmid, 'pmid');
  const timestamp = assertDateString(raw.timestamp, 'timestamp');
  return { headId, relation, tailId, confidence, pmid, timestamp };
}

/** 日内排序：按 PubMed ID 升序，同 ID 保持稳定顺序。 */
export function sortAbstractsForDay(abstracts) {
  if (!Array.isArray(abstracts)) {
    throw new TypeError('abstracts must be an array');
  }
  const decorated = abstracts.map((a, index) => {
    if (!isPlainObject(a)) {
      throw new TypeError('abstract entry must be an object');
    }
    const pmid = assertPmid(a.pmid, 'pmid');
    const date = assertDateString(a.date, 'date');
    return { item: a, pmid, date, index };
  });
  decorated.sort((x, y) => (x.pmid - y.pmid) || (x.index - y.index));
  return decorated.map((d) => d.item);
}

/** 按日期分组并升序排列日期，日内按 PMID 升序。 */
export function buildDailySchedule(abstracts) {
  if (!Array.isArray(abstracts)) {
    throw new TypeError('abstracts must be an array');
  }
  const byDate = new Map();
  for (const a of abstracts) {
    if (!isPlainObject(a)) {
      throw new TypeError('abstract entry must be an object');
    }
    const date = assertDateString(a.date, 'date');
    assertPmid(a.pmid, 'pmid');
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(a);
  }
  const dates = [...byDate.keys()].sort();
  return dates.map((date) => ({ date, abstracts: sortAbstractsForDay(byDate.get(date)) }));
}

/** 从 N 次采样输出中聚合三元组频率并计算置信度。 */
export function aggregateSamples(samples, options = {}) {
  if (!Array.isArray(samples)) {
    throw new TypeError('samples must be an array');
  }
  const quantum = options.quantum ?? DEFAULT_CONFIG.confidenceQuantum;
  const threshold = options.threshold ?? DEFAULT_CONFIG.confidenceThreshold;
  assertFiniteNumber(quantum, 'quantum');
  assertUnitInterval(threshold, 'threshold');
  const total = samples.length;
  if (total === 0) {
    return { total: 0, kept: [], dropped: [] };
  }
  const counts = new Map();
  for (const sample of samples) {
    if (!Array.isArray(sample)) {
      throw new TypeError('each sample must be an array of triples');
    }
    const seen = new Set();
    for (const t of sample) {
      if (!isPlainObject(t)) {
        throw new TypeError('sampled triple must be an object');
      }
      const key = tripleKey(
        assertNonEmptyString(t.headId, 'headId'),
        assertNonEmptyString(t.relation, 'relation'),
        assertNonEmptyString(t.tailId, 'tailId'),
      );
      if (seen.has(key)) continue;
      seen.add(key);
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { count: 1, headId: t.headId, relation: t.relation, tailId: t.tailId });
      }
    }
  }
  const kept = [];
  const dropped = [];
  for (const entry of counts.values()) {
    const confidence = samplingConfidence(entry.count, total, quantum);
    const record = {
      headId: entry.headId,
      relation: entry.relation,
      tailId: entry.tailId,
      count: entry.count,
      confidence,
    };
    if (confidence >= threshold) kept.push(record);
    else dropped.push(record);
  }
  kept.sort((a, b) => (b.confidence - a.confidence) || tripleKey(a.headId, a.relation, a.tailId).localeCompare(tripleKey(b.headId, b.relation, b.tailId)));
  dropped.sort((a, b) => (b.confidence - a.confidence) || tripleKey(a.headId, a.relation, a.tailId).localeCompare(tripleKey(b.headId, b.relation, b.tailId)));
  return { total, kept, dropped };
}

/** 内存图存储：实现 Constructor 所需的确定性写入语义。 */
export class InMemoryGraphStore {
  constructor() {
    this.nodes = new Map();
    this.edges = new Map();
    this.pairIndex = new Map();
  }

  hasNode(id) {
    return this.nodes.has(id);
  }

  upsertNode(id, attrs = {}) {
    assertNonEmptyString(id, 'node id');
    const prev = this.nodes.get(id) || {};
    this.nodes.set(id, { ...prev, ...attrs });
  }

  getEdge(headId, relation, tailId) {
    return this.edges.get(tripleKey(headId, relation, tailId)) || null;
  }

  edgesForPair(headId, tailId) {
    const keys = this.pairIndex.get(entityPairKey(headId, tailId));
    if (!keys) return [];
    return [...keys].map((k) => this.edges.get(k)).filter(Boolean);
  }

  putEdge(edge) {
    const key = tripleKey(edge.headId, edge.relation, edge.tailId);
    this.edges.set(key, edge);
    const pk = entityPairKey(edge.headId, edge.tailId);
    if (!this.pairIndex.has(pk)) this.pairIndex.set(pk, new Set());
    this.pairIndex.get(pk).add(key);
  }

  removeEdge(headId, relation, tailId) {
    const key = tripleKey(headId, relation, tailId);
    const existed = this.edges.delete(key);
    const pk = entityPairKey(headId, tailId);
    const set = this.pairIndex.get(pk);
    if (set) {
      set.delete(key);
      if (set.size === 0) this.pairIndex.delete(pk);
    }
    return existed;
  }

  stats() {
    return { nodes: this.nodes.size, edges: this.edges.size };
  }
}

/**
 * 两阶段编排器。
 * adapters: { extractEntities(abstract) -> Promise<entities[]>, extractRelations({abstract, entities, samples}) -> Promise<triples[][]>, resolveConflict({existing, incoming}) -> Promise<'existing'|'incoming'> }
 */
export class TwoStageOrchestrator {
  constructor(config = {}, adapters = {}, store = new InMemoryGraphStore()) {
    const merged = { ...DEFAULT_CONFIG, ...config };
    assertUnitInterval(merged.confidenceThreshold, 'confidenceThreshold');
    assertFiniteNumber(merged.confidenceQuantum, 'confidenceQuantum');
    if (merged.confidenceQuantum <= 0 || merged.confidenceQuantum > 1) {
      throw new RangeError('confidenceQuantum must be within (0, 1]');
    }
    if (!Number.isInteger(merged.sampleCount) || merged.sampleCount <= 0) {
      throw new RangeError('sampleCount must be a positive integer');
    }
    if (!Number.isInteger(merged.maxTriplesPerAbstract) || merged.maxTriplesPerAbstract <= 0) {
      throw new RangeError('maxTriplesPerAbstract must be a positive integer');
    }
    if (!Number.isInteger(merged.maxAbstractsPerDay) || merged.maxAbstractsPerDay <= 0) {
      throw new RangeError('maxAbstractsPerDay must be a positive integer');
    }
    if (!Number.isInteger(merged.maxDays) || merged.maxDays <= 0) {
      throw new RangeError('maxDays must be a positive integer');
    }
    this.config = merged;
    this.adapters = adapters;
    this.store = store;
    this.state = 'idle';
    this.processedAbstracts = 0;
    this.processedDays = 0;
    this.inserted = 0;
    this.reinforced = 0;
    this.conflictsResolved = 0;
    this.droppedLowConfidence = 0;
    this.failures = [];
  }

  getState() {
    return {
      state: this.state,
      processedAbstracts: this.processedAbstracts,
      processedDays: this.processedDays,
      inserted: this.inserted,
      reinforced: this.reinforced,
      conflictsResolved: this.conflictsResolved,
      droppedLowConfidence: this.droppedLowConfidence,
      failures: this.failures.slice(),
      graph: this.store.stats(),
    };
  }

  async runExtractor(abstract) {
    if (!isPlainObject(abstract)) {
      throw new TypeError('abstract must be an object');
    }
    const pmid = assertPmid(abstract.pmid, 'pmid');
    const date = assertDateString(abstract.date, 'date');
    const text = assertNonEmptyString(abstract.text, 'text');
    if (typeof this.adapters.extractEntities !== 'function') {
      throw new Error('adapter extractEntities is required');
    }
    if (typeof this.adapters.extractRelations !== 'function') {
      throw new Error('adapter extractRelations is required');
    }
    const entities = await this.adapters.extractEntities({ pmid, date, text });
    if (!Array.isArray(entities)) {
      throw new TypeError('extractEntities must return an array');
    }
    const samples = await this.adapters.extractRelations({
      pmid,
      date,
      text,
      entities,
      samples: this.config.sampleCount,
    });
    const aggregated = aggregateSamples(samples, {
      quantum: this.config.confidenceQuantum,
      threshold: this.config.confidenceThreshold,
    });
    this.droppedLowConfidence += aggregated.dropped.length;
    const kept = aggregated.kept.slice(0, this.config.maxTriplesPerAbstract);
    return kept.map((t) => ({
      headId: t.headId,
      relation: t.relation,
      tailId: t.tailId,
      confidence: t.confidence,
      pmid,
      timestamp: date,
    }));
  }

  async runConstructor(triples) {
    if (!Array.isArray(triples)) {
      throw new TypeError('triples must be an array');
    }
    const results = [];
    for (const raw of triples) {
      const t = normalizeTriple(raw);
      const existing = this.store.getEdge(t.headId, t.relation, t.tailId);
      if (existing) {
        const updated = {
          ...existing,
          confidence: reinforceConfidence(existing.confidence, t.confidence),
          pmids: existing.pmids.includes(t.pmid) ? existing.pmids.slice() : [...existing.pmids, t.pmid],
          timestamp: t.timestamp > existing.timestamp ? t.timestamp : existing.timestamp,
        };
        this.store.putEdge(updated);
        this.reinforced += 1;
        results.push({ action: 'reinforced', triple: updated });
        continue;
      }
      const rivals = this.store.edgesForPair(t.headId, t.tailId);
      if (rivals.length > 0) {
        if (typeof this.adapters.resolveConflict !== 'function') {
          throw new Error('adapter resolveConflict is required when relation conflicts occur');
        }
        const rival = rivals[0];
        const choice = await this.adapters.resolveConflict({ existing: rival, incoming: t });
        if (choice !== 'existing' && choice !== 'incoming') {
          throw new RangeError("resolveConflict must return 'existing' or 'incoming'");
        }
        this.conflictsResolved += 1;
        if (choice === 'existing') {
          results.push({ action: 'conflict-kept-existing', triple: rival });
          continue;
        }
        this.store.removeEdge(rival.headId, rival.relation, rival.tailId);
      }
      this.store.upsertNode(t.headId);
      this.store.upsertNode(t.tailId);
      const edge = {
        headId: t.headId,
        relation: t.relation,
        tailId: t.tailId,
        confidence: t.confidence,
        pmids: [t.pmid],
        timestamp: t.timestamp,
      };
      this.store.putEdge(edge);
      this.inserted += 1;
      results.push({ action: 'inserted', triple: edge });
    }
    return results;
  }

  async processAbstract(abstract) {
    const triples = await this.runExtractor(abstract);
    const writes = await this.runConstructor(triples);
    this.processedAbstracts += 1;
    return { pmid: abstract.pmid, triples, writes };
  }

  async run(abstracts) {
    if (this.state === 'running') {
      throw new Error('orchestrator is already running');
    }
    this.state = 'running';
    try {
      const schedule = buildDailySchedule(abstracts);
      if (schedule.length > this.config.maxDays) {
        throw new RangeError(`schedule exceeds maxDays (${this.config.maxDays})`);
      }
      const report = [];
      for (const day of schedule) {
        if (day.abstracts.length > this.config.maxAbstractsPerDay) {
          throw new RangeError(`day ${day.date} exceeds maxAbstractsPerDay (${this.config.maxAbstractsPerDay})`);
        }
        const dayResults = [];
        for (const abstract of day.abstracts) {
          try {
            dayResults.push(await this.processAbstract(abstract));
          } catch (err) {
            this.failures.push({ pmid: abstract.pmid, date: day.date, message: String(err && err.message ? err.message : err) });
            throw err;
          }
        }
        this.processedDays += 1;
        report.push({ date: day.date, results: dayResults });
      }
      this.state = 'completed';
      return { days: report, summary: this.getState() };
    } catch (err) {
      this.state = 'failed';
      throw err;
    }
  }
}

const SERVICE_KEY = 'medkgentTwoStageOrchestrator';

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const adapters = isPlainObject(cfg.adapters) ? cfg.adapters : {};
  const store = cfg.store instanceof InMemoryGraphStore ? cfg.store : new InMemoryGraphStore();
  const orchestrator = new TwoStageOrchestrator(cfg, adapters, store);
  const service = {
    id: SERVICE_KEY,
    orchestrator,
    store,
    run: (abstracts) => orchestrator.run(abstracts),
    processAbstract: (abstract) => orchestrator.processAbstract(abstract),
    getState: () => orchestrator.getState(),
    aggregateSamples,
    reinforceConfidence,
    quantizeConfidence,
    samplingConfidence,
    buildDailySchedule,
    sortAbstractsForDay,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      orchestrator.state = 'disposed';
    });
  }
  return service;
}

export default { name, inject, apply };
