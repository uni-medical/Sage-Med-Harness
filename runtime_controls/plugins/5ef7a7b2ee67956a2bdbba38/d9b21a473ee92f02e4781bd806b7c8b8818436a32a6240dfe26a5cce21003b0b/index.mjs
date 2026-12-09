// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'pharmagent-chemical-cer';
export const inject = ['systemPrompt'];

const PREFIX = 'pharmagent-cer';
const DEFAULT_CAPACITY = 1000;
const DEFAULT_TOP_K = 5;
const DEFAULT_FP_RADIUS = 2;
const DEFAULT_FP_BITS = 2048;
const DEFAULT_STAGNATION = 5;
const DEFAULT_MAX_ANCHORS = 2;

// ---------- deterministic hashing / fingerprint ----------

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function hashToken(token, seed) {
  return fnv1a(`${seed}:${token}`);
}

// Deterministic stand-in for a Morgan-style circular fingerprint over a
// canonical structure key. Radius controls how many token-window orders are
// folded in; bits controls the output length. Not a chemistry implementation.
export function structureFingerprint(structureKey, { radius = DEFAULT_FP_RADIUS, bits = DEFAULT_FP_BITS } = {}) {
  if (typeof structureKey !== 'string' || structureKey.length === 0) {
    throw new TypeError('structureKey must be a non-empty string');
  }
  if (!Number.isInteger(radius) || radius < 0) {
    throw new TypeError('radius must be a non-negative integer');
  }
  if (!Number.isInteger(bits) || bits <= 0 || bits % 32 !== 0) {
    throw new TypeError('bits must be a positive multiple of 32');
  }
  const words = new Uint32Array(bits / 32);
  const tokens = structureKey.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const atoms = tokens.length > 0 ? tokens : [structureKey];
  for (let r = 0; r <= radius; r += 1) {
    for (let i = 0; i < atoms.length; i += 1) {
      const window = [];
      for (let d = -r; d <= r; d += 1) {
        const j = i + d;
        if (j >= 0 && j < atoms.length) window.push(atoms[j]);
      }
      const token = `r${r}|${window.join('.')}`;
      const h = hashToken(token, r);
      const idx = h % bits;
      words[idx >>> 5] |= 1 << (idx & 31);
    }
  }
  return words;
}

export function fingerprintDistance(a, b) {
  if (!(a instanceof Uint32Array) || !(b instanceof Uint32Array)) {
    throw new TypeError('fingerprints must be Uint32Array');
  }
  if (a.length !== b.length) {
    throw new TypeError('fingerprints must have equal length');
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ^ b[i];
    let v = x >>> 0;
    while (v !== 0) {
      v &= v - 1;
      sum += 1;
    }
  }
  return Math.sqrt(sum);
}

// ---------- record validation ----------

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertFiniteOrNull(v, field) {
  if (v === null || v === undefined) return null;
  if (!isFiniteNumber(v)) throw new TypeError(`${field} must be a finite number or null`);
  return v;
}

function normalizePropertyDeltas(deltas) {
  if (deltas === null || deltas === undefined) return {};
  if (typeof deltas !== 'object' || Array.isArray(deltas)) {
    throw new TypeError('propertyDeltas must be a plain object');
  }
  const out = {};
  for (const [k, v] of Object.entries(deltas)) {
    if (!isFiniteNumber(v)) throw new TypeError(`propertyDeltas.${k} must be a finite number`);
    out[k] = v;
  }
  return out;
}

// Only canonical structure keys and finite numeric deltas are retained.
// Free-form model prose is rejected rather than stored.
export function makeRecord(input) {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('record input must be an object');
  }
  const { sourceKey, targetKey, targetDelta, objectiveDelta, propertyDeltas, originRound, originPhase } = input;
  if (typeof sourceKey !== 'string' || sourceKey.length === 0) {
    throw new TypeError('sourceKey must be a non-empty string');
  }
  if (typeof targetKey !== 'string' || targetKey.length === 0) {
    throw new TypeError('targetKey must be a non-empty string');
  }
  if (!isFiniteNumber(targetDelta)) {
    throw new TypeError('targetDelta must be a finite number');
  }
  if (!isFiniteNumber(objectiveDelta)) {
    throw new TypeError('objectiveDelta must be a finite number');
  }
  if (!Number.isInteger(originRound) || originRound < 0) {
    throw new TypeError('originRound must be a non-negative integer');
  }
  if (!Number.isInteger(originPhase) || originPhase < 1) {
    throw new TypeError('originPhase must be a positive integer');
  }
  return Object.freeze({
    sourceKey,
    targetKey,
    targetDelta,
    objectiveDelta,
    propertyDeltas: Object.freeze(normalizePropertyDeltas(propertyDeltas)),
    originRound,
    originPhase,
  });
}

// ---------- eligibility ----------

// criterion: 'target' | 'objective'
// phaseCutoffs: { 1: maxOriginRoundExclusive, 2: ..., 3: Infinity }
export function makeEligibility({ criterion = 'target', phaseCutoffs = { 1: 20, 2: 60, 3: Infinity } } = {}) {
  if (criterion !== 'target' && criterion !== 'objective') {
    throw new TypeError("criterion must be 'target' or 'objective'");
  }
  return function eligible(record, currentPhase) {
    if (!record || typeof record !== 'object') return false;
    const delta = criterion === 'target' ? record.targetDelta : record.objectiveDelta;
    if (!isFiniteNumber(delta) || delta <= 0) return false;
    const cutoff = phaseCutoffs[currentPhase];
    if (cutoff === undefined) return false;
    if (record.originRound >= cutoff) return false;
    return true;
  };
}

// ---------- archive ----------

export class ExperienceArchive {
  constructor({ capacity = DEFAULT_CAPACITY, topK = DEFAULT_TOP_K, radius = DEFAULT_FP_RADIUS, bits = DEFAULT_FP_BITS } = {}) {
    if (!Number.isInteger(capacity) || capacity <= 0) throw new TypeError('capacity must be a positive integer');
    if (!Number.isInteger(topK) || topK <= 0) throw new TypeError('topK must be a positive integer');
    this.capacity = capacity;
    this.topK = topK;
    this.radius = radius;
    this.bits = bits;
    this.entries = [];
    this.fpCache = new Map();
  }

  get size() {
    return this.entries.length;
  }

  fingerprintFor(key) {
    let fp = this.fpCache.get(key);
    if (!fp) {
      fp = structureFingerprint(key, { radius: this.radius, bits: this.bits });
      this.fpCache.set(key, fp);
    }
    return fp;
  }

  add(record) {
    const normalized = makeRecord(record);
    this.entries.push(normalized);
    while (this.entries.length > this.capacity) {
      const evicted = this.entries.shift();
      if (evicted && !this.entries.some((e) => e.sourceKey === evicted.sourceKey)) {
        this.fpCache.delete(evicted.sourceKey);
      }
    }
    return normalized;
  }

  // Filter by eligibility first, then stable-sort by ascending L2 distance to
  // the query structure's fingerprint, then take top-k.
  retrieve(queryKey, { eligible, currentPhase, k = this.topK } = {}) {
    if (typeof queryKey !== 'string' || queryKey.length === 0) {
      throw new TypeError('queryKey must be a non-empty string');
    }
    if (!Number.isInteger(k) || k <= 0) throw new TypeError('k must be a positive integer');
    const predicate = typeof eligible === 'function' ? eligible : () => true;
    const queryFp = this.fingerprintFor(queryKey);
    const candidates = [];
    for (let i = 0; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (!predicate(entry, currentPhase)) continue;
      const dist = fingerprintDistance(queryFp, this.fingerprintFor(entry.sourceKey));
      candidates.push({ entry, dist, index: i });
    }
    candidates.sort((a, b) => (a.dist - b.dist) || (a.index - b.index));
    return candidates.slice(0, k).map((c) => c.entry);
  }

  toJSON() {
    return {
      capacity: this.capacity,
      topK: this.topK,
      radius: this.radius,
      bits: this.bits,
      entries: this.entries.map((e) => ({
        sourceKey: e.sourceKey,
        targetKey: e.targetKey,
        targetDelta: e.targetDelta,
        objectiveDelta: e.objectiveDelta,
        propertyDeltas: { ...e.propertyDeltas },
        originRound: e.originRound,
        originPhase: e.originPhase,
      })),
    };
  }

  static fromJSON(data) {
    if (data === null || typeof data !== 'object') throw new TypeError('archive data must be an object');
    const archive = new ExperienceArchive({
      capacity: data.capacity ?? DEFAULT_CAPACITY,
      topK: data.topK ?? DEFAULT_TOP_K,
      radius: data.radius ?? DEFAULT_FP_RADIUS,
      bits: data.bits ?? DEFAULT_FP_BITS,
    });
    const entries = Array.isArray(data.entries) ? data.entries : [];
    for (const e of entries) archive.add(e);
    return archive;
  }
}

// ---------- bounded recovery anchors ----------

// observations: [{ key, targetScore, totalViolation, feasible }]
// bestFeasibleTarget: number | null
export function selectRecoveryAnchors(observations, { bestFeasibleTarget = null, maxAnchors = DEFAULT_MAX_ANCHORS } = {}) {
  if (!Array.isArray(observations)) throw new TypeError('observations must be an array');
  if (!Number.isInteger(maxAnchors) || maxAnchors < 0) throw new TypeError('maxAnchors must be a non-negative integer');
  if (maxAnchors === 0) return [];
  const threshold = isFiniteNumber(bestFeasibleTarget) ? bestFeasibleTarget : -Infinity;
  const pool = [];
  for (const o of observations) {
    if (!o || typeof o !== 'object') continue;
    if (typeof o.key !== 'string' || o.key.length === 0) continue;
    if (!isFiniteNumber(o.targetScore) || !isFiniteNumber(o.totalViolation)) continue;
    if (o.targetScore <= threshold) continue;
    pool.push(o);
  }
  if (pool.length === 0) return [];
  const byTarget = [...pool].sort((a, b) => (b.targetScore - a.targetScore) || (a.totalViolation - b.totalViolation) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const byViolation = [...pool].sort((a, b) => (a.totalViolation - b.totalViolation) || (b.targetScore - a.targetScore) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const picked = [];
  const seen = new Set();
  for (const candidate of [byTarget[0], byViolation[0]]) {
    if (!candidate) continue;
    if (seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    picked.push(candidate);
    if (picked.length >= maxAnchors) break;
  }
  return picked;
}

// ---------- formatting ----------

function formatNumber(v) {
  if (!isFiniteNumber(v)) return 'n/a';
  return Number.isInteger(v) ? String(v) : v.toFixed(4);
}

export function formatReplayBlock(records) {
  if (!Array.isArray(records) || records.length === 0) return '';
  const lines = ['Retrieved evaluated transitions (canonical structure pairs and numeric deltas only):'];
  for (const r of records) {
    const props = Object.entries(r.propertyDeltas || {})
      .map(([k, v]) => `${k}=${formatNumber(v)}`)
      .join(', ');
    lines.push(
      `- ${r.sourceKey} -> ${r.targetKey} | targetDelta=${formatNumber(r.targetDelta)} | objectiveDelta=${formatNumber(r.objectiveDelta)}${props ? ` | ${props}` : ''}`,
    );
  }
  return lines.join('\n');
}

export function formatAnchorBlock(anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return '';
  const lines = ['Near-feasible Pareto anchors (context only; incumbent and acceptance rule unchanged):'];
  for (const a of anchors) {
    lines.push(`- ${a.key} | targetScore=${formatNumber(a.targetScore)} | totalViolation=${formatNumber(a.totalViolation)}`);
  }
  return lines.join('\n');
}

// ---------- plugin state ----------

function createState(config = {}) {
  const archive = new ExperienceArchive({
    capacity: config.capacity ?? DEFAULT_CAPACITY,
    topK: config.topK ?? DEFAULT_TOP_K,
    radius: config.fpRadius ?? DEFAULT_FP_RADIUS,
    bits: config.fpBits ?? DEFAULT_FP_BITS,
  });
  const eligibility = makeEligibility({
    criterion: config.criterion ?? 'target',
    phaseCutoffs: config.phaseCutoffs ?? { 1: 20, 2: 60, 3: Infinity },
  });
  return {
    archive,
    eligibility,
    stagnationThreshold: config.stagnationThreshold ?? DEFAULT_STAGNATION,
    maxAnchors: config.maxAnchors ?? DEFAULT_MAX_ANCHORS,
    currentPhase: 1,
    currentQueryKey: null,
    nonImprovingRounds: 0,
    bestFeasibleTarget: null,
    observations: [],
    lastReplay: [],
    lastAnchors: [],
  };
}

function buildContextText(state) {
  const parts = [];
  const replay = formatReplayBlock(state.lastReplay);
  if (replay) parts.push(replay);
  if (state.nonImprovingRounds >= state.stagnationThreshold) {
    const anchors = formatAnchorBlock(state.lastAnchors);
    if (anchors) parts.push(anchors);
  }
  return parts.join('\n\n');
}

export function apply(ctx, config = {}) {
  const state = createState(config);

  const service = {
    add(record) {
      return state.archive.add(record);
    },
    retrieve(queryKey, options = {}) {
      const phase = options.currentPhase ?? state.currentPhase;
      const records = state.archive.retrieve(queryKey, {
        eligible: state.eligibility,
        currentPhase: phase,
        k: options.k ?? state.archive.topK,
      });
      state.lastReplay = records;
      state.currentQueryKey = queryKey;
      return records;
    },
    setPhase(phase) {
      if (!Number.isInteger(phase) || phase < 1) throw new TypeError('phase must be a positive integer');
      state.currentPhase = phase;
    },
    recordRound({ improved, observations = [], bestFeasibleTarget = null } = {}) {
      if (typeof improved !== 'boolean') throw new TypeError('improved must be a boolean');
      if (improved) {
        state.nonImprovingRounds = 0;
      } else {
        state.nonImprovingRounds += 1;
      }
      if (isFiniteNumber(bestFeasibleTarget)) state.bestFeasibleTarget = bestFeasibleTarget;
      if (Array.isArray(observations)) {
        for (const o of observations) {
          if (o && typeof o === 'object' && typeof o.key === 'string') state.observations.push(o);
        }
      }
      state.lastAnchors = selectRecoveryAnchors(state.observations, {
        bestFeasibleTarget: state.bestFeasibleTarget,
        maxAnchors: state.maxAnchors,
      });
      return { nonImprovingRounds: state.nonImprovingRounds, anchors: state.lastAnchors };
    },
    snapshot() {
      return {
        size: state.archive.size,
        currentPhase: state.currentPhase,
        nonImprovingRounds: state.nonImprovingRounds,
        lastReplay: state.lastReplay.map((r) => ({ ...r, propertyDeltas: { ...r.propertyDeltas } })),
        lastAnchors: state.lastAnchors.map((a) => ({ ...a })),
      };
    },
    serialize() {
      return state.archive.toJSON();
    },
    restore(data) {
      const restored = ExperienceArchive.fromJSON(data);
      state.archive = restored;
      return restored.size;
    },
  };

  ctx.provide(`${PREFIX}Memory`, service);

  ctx.systemPrompt.context({
    name: `${PREFIX}-replay`,
    order: 40,
    text: () => buildContextText(state),
  });

  return service;
}
