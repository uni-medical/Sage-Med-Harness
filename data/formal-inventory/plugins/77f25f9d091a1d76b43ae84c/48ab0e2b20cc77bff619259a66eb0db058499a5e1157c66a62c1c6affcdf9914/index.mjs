// LOCKED: false
// LOCKED: false
export const name = 'medkgent-evidence-memory';
export const inject = ['systemPrompt'];

export const PREFIX = 'medkgentEvidenceMemory';

const DEFAULT_QUANTUM = 0.05;
const DEFAULT_MIN_CONFIDENCE = 0.6;
const EPS = 1e-9;

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeQuantum(quantum) {
  assertFiniteNumber(quantum, 'quantum');
  if (quantum <= 0 || quantum > 1) {
    throw new RangeError('quantum must be in (0, 1]');
  }
  return quantum;
}

function normalizeMinConfidence(minConfidence) {
  assertFiniteNumber(minConfidence, 'minConfidence');
  if (minConfidence < 0 || minConfidence > 1) {
    throw new RangeError('minConfidence must be in [0, 1]');
  }
  return minConfidence;
}

/** Normalize a PubMed identifier to a trimmed non-empty string, or null. */
function normalizePmid(pmid) {
  if (pmid === undefined || pmid === null) return null;
  if (typeof pmid === 'number') {
    if (!Number.isFinite(pmid)) throw new RangeError('pmid must be a finite number or string');
    if (!Number.isInteger(pmid) || pmid <= 0) throw new RangeError('pmid must be a positive integer');
    return String(pmid);
  }
  if (typeof pmid !== 'string') throw new TypeError('pmid must be a string or number');
  const trimmed = pmid.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) throw new RangeError('pmid must contain digits only');
  return trimmed;
}

/** Normalize a publication timestamp to an ISO string, or null when absent. */
function normalizeTimestamp(timestamp) {
  if (timestamp === undefined || timestamp === null) return null;
  if (typeof timestamp !== 'string' && typeof timestamp !== 'number' && !(timestamp instanceof Date)) {
    throw new TypeError('timestamp must be a date string, Date, or number');
  }
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) throw new TypeError('timestamp must be a valid date');
  return date.toISOString();
}

/**
 * Floor a raw frequency to the nearest lower multiple of `quantum`.
 * 0.9 with quantum 0.05 -> 0.9 ; 0.87 -> 0.85 ; 0.999 -> 0.95
 */
export function floorToQuantum(frequency, quantum = DEFAULT_QUANTUM) {
  assertFiniteNumber(frequency, 'frequency');
  if (frequency < 0 || frequency > 1) {
    throw new RangeError('frequency must be in [0, 1]');
  }
  const q = normalizeQuantum(quantum);
  const steps = Math.floor(frequency / q + EPS);
  const floored = steps * q;
  // Guard against floating point drift above 1.
  return Math.min(1, Math.round(floored * 1e6) / 1e6);
}

/**
 * Canonical key for a triple. Relation is case-insensitive and trimmed.
 */
export function tripleKey(head, relation, tail) {
  assertNonEmptyString(head, 'head');
  assertNonEmptyString(relation, 'relation');
  assertNonEmptyString(tail, 'tail');
  return `${head.trim()}\u0000${relation.trim().toLowerCase()}\u0000${tail.trim()}`;
}

/**
 * Entity-pair key. MedKGent keeps exactly one relation per entity pair, so the
 * pair key deliberately ignores the relation label.
 */
export function pairKey(head, tail) {
  assertNonEmptyString(head, 'head');
  assertNonEmptyString(tail, 'tail');
  return `${head.trim()}\u0000${tail.trim()}`;
}

/**
 * Sampling-based self-consistency confidence estimation.
 *
 * @param {Array<Array<{head:string,relation:string,tail:string}>>} samples
 *        One array of triples per independent inference run.
 * @param {{quantum?:number,minConfidence?:number}} [options]
 * @returns {{kept: Array<{head:string,relation:string,tail:string,confidence:number,count:number}>, dropped: Array<{head:string,relation:string,tail:string,confidence:number,count:number}>}}
 */
export function estimateConfidence(samples, options = {}) {
  if (!Array.isArray(samples)) {
    throw new TypeError('samples must be an array of inference runs');
  }
  const quantum = options.quantum === undefined ? DEFAULT_QUANTUM : normalizeQuantum(options.quantum);
  const minConfidence =
    options.minConfidence === undefined
      ? DEFAULT_MIN_CONFIDENCE
      : normalizeMinConfidence(options.minConfidence);
  if (samples.length === 0) {
    return { kept: [], dropped: [] };
  }

  const counts = new Map();
  const representatives = new Map();
  for (const run of samples) {
    if (!Array.isArray(run)) {
      throw new TypeError('each inference run must be an array of triples');
    }
    const seenInRun = new Set();
    for (const triple of run) {
      if (!triple || typeof triple !== 'object') {
        throw new TypeError('each triple must be an object');
      }
      const key = tripleKey(triple.head, triple.relation, triple.tail);
      // Repeated mentions inside one run count once: the run either produced the
      // triple or it did not.
      if (seenInRun.has(key)) continue;
      seenInRun.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!representatives.has(key)) {
        representatives.set(key, {
          head: triple.head.trim(),
          relation: triple.relation.trim(),
          tail: triple.tail.trim(),
        });
      }
    }
  }

  const totalRuns = samples.length;
  const kept = [];
  const dropped = [];
  for (const [key, count] of counts) {
    const confidence = floorToQuantum(count / totalRuns, quantum);
    const record = { ...representatives.get(key), confidence, count };
    // The threshold is inclusive: 0.6 survives the default filter.
    if (confidence + EPS >= minConfidence) kept.push(record);
    else dropped.push(record);
  }
  kept.sort((a, b) => b.count - a.count);
  dropped.sort((a, b) => b.count - a.count);
  return { kept, dropped };
}

/**
 * MedKGent reinforcement: s = 1 - (1 - s)(1 - s0). Monotonic in both
 * arguments, so even weak additional evidence can only raise the confidence.
 */
export function accumulateConfidence(confidence, observed) {
  assertFiniteNumber(confidence, 'confidence');
  assertFiniteNumber(observed, 'observed');
  if (confidence < 0 || confidence > 1) {
    throw new RangeError('confidence must be in [0, 1]');
  }
  if (observed < 0 || observed > 1) {
    throw new RangeError('observed must be in [0, 1]');
  }
  return Math.min(1, Math.round((1 - (1 - confidence) * (1 - observed)) * 1e6) / 1e6);
}

function copyEdge(edge) {
  return {
    head: edge.head,
    relation: edge.relation,
    tail: edge.tail,
    confidence: edge.confidence,
    pmids: [...edge.pmids],
    hasProvenance: edge.pmids.length > 0,
    timestamp: edge.timestamp,
    observations: edge.observations,
  };
}

function copyRecord(record) {
  return copyEdge(record);
}

function formatSide(record) {
  const suffix = record.timestamp === null ? 'unknown' : record.timestamp;
  return `${record.relation} (s=${record.confidence.toFixed(3)}, t=${suffix})`;
}

/**
 * In-memory temporal evidence store. One live relation per entity pair; a
 * differing relation is held as a pending conflict until an upper layer
 * adjudicates it.
 */
export class EvidenceMemory {
  constructor(options = {}) {
    this.quantum = options.quantum === undefined ? DEFAULT_QUANTUM : normalizeQuantum(options.quantum);
    this.minConfidence =
      options.minConfidence === undefined
        ? DEFAULT_MIN_CONFIDENCE
        : normalizeMinConfidence(options.minConfidence);
    /** @type {Map<string, {head:string,relation:string,tail:string,confidence:number,pmids:string[],timestamp:string|null,observations:number}>} */
    this.edges = new Map();
    /** @type {Map<string, Set<string>>} live triple keys per entity pair */
    this.pairs = new Map();
    /** @type {Map<string, {pair:string,head:string,tail:string,incoming:Map<string, object>}>} */
    this.pending = new Map();
    this.observations = 0;
    this.reinforcements = 0;
    this.discarded = 0;
    this.conflictsObserved = 0;
    this.conflictsResolved = 0;
  }

  size() {
    return this.edges.size;
  }

  liveEdgesForPair(pk) {
    const keys = this.pairs.get(pk);
    if (!keys) return [];
    const out = [];
    for (const key of keys) {
      const edge = this.edges.get(key);
      if (edge) out.push(edge);
    }
    return out;
  }

  get(head, relation, tail) {
    const key = tripleKey(head, relation, tail);
    const edge = this.edges.get(key);
    return edge ? copyEdge(edge) : null;
  }

  /**
   * Apply one extracted observation.
   *
   * @returns {{status:'inserted'|'reinforced'|'discarded'|'conflict', key:string, confidence:number, conflict?:object}}
   */
  observe(observation) {
    if (!observation || typeof observation !== 'object') {
      throw new TypeError('observation must be an object');
    }
    const head = observation.head;
    const relation = observation.relation;
    const tail = observation.tail;
    const key = tripleKey(head, relation, tail);
    const confidence = observation.confidence;
    assertFiniteNumber(confidence, 'confidence');
    if (confidence < 0 || confidence > 1) {
      throw new RangeError('confidence must be in [0, 1]');
    }
    // Timestamp and provenance are validated before the threshold filter so that
    // a malformed observation is rejected instead of silently discarded.
    const pmid = normalizePmid(observation.pmid);
    const timestamp = normalizeTimestamp(observation.timestamp);
    const trimmedHead = head.trim();
    const trimmedRelation = relation.trim();
    const trimmedTail = tail.trim();

    this.observations += 1;

    // The confidence filter guards what enters the store. Re-observing a triple
    // that is already known is reinforcement, not a new candidate: MedKGent's
    // s = 1-(1-s)(1-s0) update is monotonic in the observed evidence.
    const existing = this.edges.get(key);
    if (existing) {
      existing.confidence = accumulateConfidence(existing.confidence, confidence);
      if (pmid !== null && !existing.pmids.includes(pmid)) existing.pmids.push(pmid);
      if (timestamp !== null && (existing.timestamp === null || timestamp > existing.timestamp)) {
        existing.timestamp = timestamp;
      }
      existing.observations += 1;
      this.reinforcements += 1;
      return { status: 'reinforced', key, confidence: existing.confidence };
    }

    const pk = pairKey(head, tail);
    const pendingEntry = this.pending.get(pk);
    const pendingCandidate = pendingEntry ? pendingEntry.incoming.get(key) : undefined;
    if (pendingCandidate) {
      // Repeated evidence for an already-recorded conflicting candidate
      // strengthens that side of the pending conflict without committing it.
      const merged = this.mergePending(pk, trimmedHead, trimmedRelation, trimmedTail, confidence, pmid, timestamp);
      this.conflictsObserved += 1;
      return {
        status: 'conflict',
        key,
        confidence: merged.confidence,
        conflict: {
          pair: pk,
          head: merged.head,
          tail: merged.tail,
          incoming: copyRecord(merged),
          existing: this.liveEdgesForPair(pk).map(copyEdge),
        },
      };
    }

    // New candidate below the confidence threshold: dropped. Exactly 0.6 is
    // retained because the threshold comparison is inclusive.
    if (confidence + EPS < this.minConfidence) {
      this.discarded += 1;
      return { status: 'discarded', key, confidence };
    }

    const rivals = this.liveEdgesForPair(pk);
    if (rivals.length > 0) {
      const incoming = this.mergePending(pk, trimmedHead, trimmedRelation, trimmedTail, confidence, pmid, timestamp);
      this.conflictsObserved += 1;
      return {
        status: 'conflict',
        key,
        confidence,
        conflict: {
          pair: pk,
          head: trimmedHead,
          tail: trimmedTail,
          incoming: copyRecord(incoming),
          existing: rivals.map(copyEdge),
        },
      };
    }

    // No live rival: the conflicting candidate store cannot outlive its rival.
    this.pending.delete(pk);
    const edge = {
      head: trimmedHead,
      relation: trimmedRelation,
      tail: trimmedTail,
      confidence,
      pmids: pmid === null ? [] : [pmid],
      timestamp,
      observations: 1,
    };
    this.edges.set(key, edge);
    if (!this.pairs.has(pk)) this.pairs.set(pk, new Set());
    this.pairs.get(pk).add(key);
    return { status: 'inserted', key, confidence };
  }

  mergePending(pk, head, relation, tail, confidence, pmid, timestamp) {
    let entry = this.pending.get(pk);
    if (!entry) {
      entry = { pair: pk, head, tail, incoming: new Map() };
      this.pending.set(pk, entry);
    }
    const key = tripleKey(head, relation, tail);
    const prior = entry.incoming.get(key);
    if (prior) {
      // Repeated conflicting evidence strengthens the candidate, exactly like a
      // recurrence of a committed relation, but it is still not committed.
      prior.confidence = accumulateConfidence(prior.confidence, confidence);
      if (pmid !== null && !prior.pmids.includes(pmid)) prior.pmids.push(pmid);
      if (timestamp !== null && (prior.timestamp === null || timestamp > prior.timestamp)) {
        prior.timestamp = timestamp;
      }
      prior.observations += 1;
      return prior;
    }
    const record = {
      head,
      relation,
      tail,
      confidence,
      pmids: pmid === null ? [] : [pmid],
      timestamp,
      observations: 1,
    };
    entry.incoming.set(key, record);
    return record;
  }

  /** Pending conflicts that still have at least one live relation and a rival candidate. */
  pendingConflicts() {
    const out = [];
    for (const [pk, entry] of this.pending) {
      const existing = this.liveEdgesForPair(pk);
      const incoming = [...entry.incoming.values()].map(copyRecord);
      if (existing.length === 0 || incoming.length === 0) continue;
      out.push({
        pair: pk,
        head: entry.head,
        tail: entry.tail,
        existing: existing.map(copyEdge),
        incoming,
      });
    }
    return out;
  }

  /**
   * Upper-layer adjudication. Either keep the existing relation unchanged, or
   * commit the incoming relation and drop the existing one.
   */
  resolveConflict(head, tail, winningRelation) {
    assertNonEmptyString(winningRelation, 'winningRelation');
    const pk = pairKey(head, tail);
    const pendingEntry = this.pending.get(pk);
    const live = this.liveEdgesForPair(pk);
    const winnerKey = tripleKey(head, winningRelation, tail);
    const incomingWinner = pendingEntry ? pendingEntry.incoming.get(winnerKey) : undefined;
    const liveWinner = this.edges.get(winnerKey);

    if (!incomingWinner && !liveWinner) {
      if (!pendingEntry && live.length <= 1) {
        throw new Error(`no conflict recorded for pair ${pk}`);
      }
      throw new Error(`relation ${winningRelation} is not part of the pending conflict for pair ${pk}`);
    }

    const removed = [];
    if (incomingWinner) {
      const pmids = [];
      let observations = 0;
      let timestamp = incomingWinner.timestamp;
      for (const edge of live) {
        for (const pmid of edge.pmids) {
          if (!pmids.includes(pmid)) pmids.push(pmid);
        }
        observations += edge.observations;
        if (edge.timestamp !== null && (timestamp === null || edge.timestamp > timestamp)) {
          timestamp = edge.timestamp;
        }
        removed.push({
          head: edge.head,
          relation: edge.relation,
          tail: edge.tail,
          confidence: edge.confidence,
          timestamp: edge.timestamp,
        });
        const rivalKey = tripleKey(edge.head, edge.relation, edge.tail);
        this.edges.delete(rivalKey);
        const keys = this.pairs.get(pk);
        if (keys) keys.delete(rivalKey);
      }
      // Provenance of the replaced relation is historical support for the entity
      // pair, so it is preserved ahead of the incoming identifiers.
      for (const pmid of incomingWinner.pmids) {
        if (!pmids.includes(pmid)) pmids.push(pmid);
      }
      const committed = {
        head: incomingWinner.head,
        relation: incomingWinner.relation,
        tail: incomingWinner.tail,
        confidence: incomingWinner.confidence,
        pmids,
        timestamp,
        observations: observations + incomingWinner.observations,
      };
      this.edges.set(winnerKey, committed);
      if (!this.pairs.has(pk)) this.pairs.set(pk, new Set());
      this.pairs.get(pk).add(winnerKey);
      this.pending.delete(pk);
      this.conflictsResolved += 1;
      return { kept: copyEdge(committed), removed };
    }

    // Keep the existing relation: its confidence and timestamps are unchanged,
    // and the incoming candidates are discarded.
    if (pendingEntry) {
      for (const [key, record] of pendingEntry.incoming) {
        if (key === winnerKey) continue;
        removed.push({
          head: record.head,
          relation: record.relation,
          tail: record.tail,
          confidence: record.confidence,
          timestamp: record.timestamp,
        });
      }
      this.pending.delete(pk);
    }
    this.conflictsResolved += 1;
    return { kept: copyEdge(liveWinner), removed };
  }

  stats() {
    let confidenceSum = 0;
    let edgesWithProvenance = 0;
    for (const edge of this.edges.values()) {
      confidenceSum += edge.confidence;
      if (edge.pmids.length > 0) edgesWithProvenance += 1;
    }
    return {
      edges: this.edges.size,
      observations: this.observations,
      reinforcements: this.reinforcements,
      discarded: this.discarded,
      conflictsObserved: this.conflictsObserved,
      conflictsResolved: this.conflictsResolved,
      pendingConflicts: this.pendingConflicts().length,
      edgesWithProvenance,
      meanConfidence: this.edges.size === 0 ? 0 : Math.round((confidenceSum / this.edges.size) * 1e6) / 1e6,
    };
  }

  /**
   * Render the live memory for the dynamic system-prompt context. The summary is
   * re-derived from current state on every call, so updates are visible in the
   * next assembled prompt without a restart.
   */
  renderSummary(limit = 5) {
    const stats = this.stats();
    const max = Number.isInteger(limit) && limit > 0 ? limit : 1;
    const lines = [
      `Evidence memory: ${stats.edges} relation edges, ${stats.observations} observations, ` +
        `${stats.reinforcements} reinforcements, ${stats.discarded} discarded below threshold.`,
      `Mean accumulated confidence: ${stats.meanConfidence.toFixed(3)}; ` +
        `edges with PubMed provenance: ${stats.edgesWithProvenance}.`,
    ];

    // Strongest committed relations first; ties keep insertion order.
    const strongest = [...this.edges.values()]
      .sort((a, b) => b.confidence - a.confidence)
      .slice(0, max);
    for (const edge of strongest) {
      const provenance = edge.pmids.length > 0 ? edge.pmids.join(',') : 'none';
      lines.push(
        `- ${edge.head} | ${edge.relation} | ${edge.tail} ` +
          `(s=${edge.confidence.toFixed(3)}, t=${edge.timestamp ?? 'unknown'}, pmids=${provenance})`,
      );
    }

    const conflicts = this.pendingConflicts();
    if (conflicts.length > 0) {
      lines.push(`Pending relation conflicts: ${conflicts.length}.`);
      for (const conflict of conflicts.slice(0, max)) {
        const sides = [
          ...conflict.existing.map(formatSide),
          ...conflict.incoming.map((record) => `${formatSide(record)} [incoming]`),
        ];
        lines.push(`- ${conflict.head} | ${conflict.tail}: ${sides.join(' vs ')}`);
      }
    }
    return lines.join('\n');
  }
}

/**
 * Register the temporal evidence memory: one dynamic system-prompt context plus
 * the adjudication/inspection service the upper layer calls.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required; declare inject=["systemPrompt"]');
  }

  const memory = new EvidenceMemory({
    quantum: config.quantum,
    minConfidence: config.minConfidence,
  });
  const order = typeof config.order === 'number' ? config.order : 40;
  const limit = Number.isInteger(config.conflictLimit) && config.conflictLimit > 0 ? config.conflictLimit : 5;

  const service = {
    memory,
    observe: (observation) => memory.observe(observation),
    estimateConfidence: (samples, options) => estimateConfidence(samples, options),
    resolveConflict: (head, tail, relation) => memory.resolveConflict(head, tail, relation),
    pendingConflicts: () => memory.pendingConflicts(),
    stats: () => memory.stats(),
    renderSummary: (n) => memory.renderSummary(n === undefined ? limit : n),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  // The provider is re-evaluated on every assembly, so live memory state reaches
  // the real model request and the host persists it as a runtime-context snapshot.
  const handle = ctx.systemPrompt.context({
    name: `${PREFIX}.evidence`,
    order,
    text: () => memory.renderSummary(limit),
  });
  if (handle && typeof handle.dispose === 'function' && typeof ctx.effect === 'function') {
    ctx.effect(() => () => handle.dispose());
  }

  return service;
}

export default { name, inject, apply };