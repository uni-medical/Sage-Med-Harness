// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medzero-round-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'medzeroRoundOrchestrator';
const DEFAULT_CONFIG = {
  smin: 0.3,
  smax: 0.8,
  gamma: 0.5,
  maxRounds: 3,
  maxCurriculumItems: 10000,
  maxTriplets: 50000,
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizeConfig(config) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  if (!isFiniteNumber(cfg.smin) || !isFiniteNumber(cfg.smax)) {
    throw new TypeError('smin and smax must be finite numbers');
  }
  if (cfg.smin < 0 || cfg.smax > 1 || cfg.smin > cfg.smax) {
    throw new RangeError('require 0 <= smin <= smax <= 1');
  }
  if (!isFiniteNumber(cfg.gamma) || cfg.gamma <= 0 || cfg.gamma >= 1) {
    throw new RangeError('gamma must be in (0, 1)');
  }
  if (!Number.isInteger(cfg.maxRounds) || cfg.maxRounds < 1) {
    throw new RangeError('maxRounds must be a positive integer');
  }
  if (!Number.isInteger(cfg.maxCurriculumItems) || cfg.maxCurriculumItems < 1) {
    throw new RangeError('maxCurriculumItems must be a positive integer');
  }
  if (!Number.isInteger(cfg.maxTriplets) || cfg.maxTriplets < 1) {
    throw new RangeError('maxTriplets must be a positive integer');
  }
  return cfg;
}

// Option-level agreement score (paper Eq. 5-6).
// mappings: array of option ids or null (abstain). Returns {agreement, nValid, counts}.
export function optionAgreement(mappings) {
  if (!Array.isArray(mappings)) {
    throw new TypeError('mappings must be an array');
  }
  const counts = new Map();
  let nValid = 0;
  for (const m of mappings) {
    if (m === null || m === undefined) continue;
    if (typeof m !== 'string' || m.length === 0) {
      throw new TypeError('each mapping must be a non-empty string or null');
    }
    nValid += 1;
    counts.set(m, (counts.get(m) || 0) + 1);
  }
  if (nValid === 0) {
    return { agreement: 0, nValid: 0, counts };
  }
  let maxCount = 0;
  for (const c of counts.values()) {
    if (c > maxCount) maxCount = c;
  }
  return { agreement: maxCount / nValid, nValid, counts };
}

// Frontier reward (paper Eq. 7).
export function frontierReward(agreement, gamma) {
  if (!isFiniteNumber(agreement) || agreement < 0 || agreement > 1) {
    throw new RangeError('agreement must be in [0, 1]');
  }
  if (!isFiniteNumber(gamma) || gamma <= 0 || gamma >= 1) {
    throw new RangeError('gamma must be in (0, 1)');
  }
  // Normalise negative zero so that an exact-gamma reward is the finite 0
  // returned by the paper Eq. 7 formula, not -0.
  const delta = Math.abs(agreement - gamma);
  return delta === 0 ? 0 : -delta;
}

// Frontier-band admission (paper Eq. 11).
export function inFrontierBand(agreement, nValid, smin, smax) {
  if (!isFiniteNumber(agreement) || agreement < 0 || agreement > 1) {
    throw new RangeError('agreement must be in [0, 1]');
  }
  if (!Number.isInteger(nValid) || nValid < 0) {
    throw new RangeError('nValid must be a non-negative integer');
  }
  if (!isFiniteNumber(smin) || !isFiniteNumber(smax) || smin > smax) {
    throw new RangeError('require smin <= smax');
  }
  return nValid > 0 && agreement >= smin && agreement <= smax;
}

// Majority option (paper Eq. 15). Ties resolved by first-encountered option order.
export function majorityOption(mappings) {
  const { counts, nValid } = optionAgreement(mappings);
  if (nValid === 0) return null;
  let best = null;
  let bestCount = -1;
  for (const [opt, c] of counts) {
    if (c > bestCount) {
      best = opt;
      bestCount = c;
    }
  }
  return best;
}

// Majority-consistency reward per trajectory (paper Eq. 16).
export function majorityConsistencyRewards(mappings) {
  const star = majorityOption(mappings);
  if (star === null) {
    return mappings.map(() => 0);
  }
  return mappings.map((m) => (m === star ? 1 : 0));
}

// Causal visibility rule (paper Eq. 9): current step/batch triplets are not visible.
export function visibleTriplets({ base = [], persistent = [], temporary = [], currentBatch = [] } = {}) {
  for (const [label, arr] of [['base', base], ['persistent', persistent], ['temporary', temporary], ['currentBatch', currentBatch]]) {
    if (!Array.isArray(arr)) throw new TypeError(`${label} must be an array`);
  }
  const currentIds = new Set(currentBatch.map((t) => tripletKey(t)));
  const out = [];
  const seen = new Set();
  for (const t of [...base, ...persistent, ...temporary]) {
    const k = tripletKey(t);
    if (currentIds.has(k)) continue;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

function tripletKey(t) {
  if (t && typeof t === 'object') {
    const s = t.subject ?? t.s;
    const p = t.predicate ?? t.p;
    const o = t.object ?? t.o;
    if (typeof s === 'string' && typeof p === 'string' && typeof o === 'string') {
      return `${s}\u0000${p}\u0000${o}`;
    }
  }
  if (typeof t === 'string' && t.length > 0) return t;
  throw new TypeError('triplet must be a non-empty string or {subject,predicate,object}');
}

// Deduplicate triplets preserving first occurrence order (paper Eq. 12 Dedup).
export function dedupTriplets(triplets) {
  if (!Array.isArray(triplets)) throw new TypeError('triplets must be an array');
  const seen = new Set();
  const out = [];
  for (const t of triplets) {
    const k = tripletKey(t);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

// Build the Reasoner curriculum Dt from candidate samples (paper Eq. 11-12).
// sample: {id, question, options, triplets, mappings}
export function buildCurriculum(samples, cfg) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  const c = normalizeConfig(cfg);
  const retained = [];
  const rejected = [];
  for (const s of samples) {
    if (!s || typeof s !== 'object') throw new TypeError('each sample must be an object');
    const mappings = Array.isArray(s.mappings) ? s.mappings : [];
    const { agreement, nValid } = optionAgreement(mappings);
    if (inFrontierBand(agreement, nValid, c.smin, c.smax)) {
      retained.push({ ...s, agreement, nValid });
    } else {
      rejected.push({ id: s.id ?? null, agreement, nValid, reason: nValid === 0 ? 'no-valid-mapping' : 'out-of-band' });
    }
    if (retained.length >= c.maxCurriculumItems) break;
  }
  const triplets = [];
  for (const r of retained) {
    if (Array.isArray(r.triplets)) triplets.push(...r.triplets);
  }
  const deduped = dedupTriplets(triplets);
  return { retained, rejected, triplets: deduped };
}

// Merge deduped triplets into persistent KG (paper Eq. 12).
export function mergePersistent(persistent, newTriplets, cfg) {
  if (!Array.isArray(persistent)) throw new TypeError('persistent must be an array');
  if (!Array.isArray(newTriplets)) throw new TypeError('newTriplets must be an array');
  const c = normalizeConfig(cfg);
  const merged = dedupTriplets([...persistent, ...newTriplets]);
  if (merged.length > c.maxTriplets) {
    throw new RangeError(`persistent KG would exceed maxTriplets=${c.maxTriplets}`);
  }
  return merged;
}

// Phase plan for round t (paper Section 3.1).
export function roundPlan(round, cfg) {
  if (!Number.isInteger(round) || round < 1) throw new RangeError('round must be a positive integer');
  const c = normalizeConfig(cfg);
  if (round > c.maxRounds) throw new RangeError(`round exceeds maxRounds=${c.maxRounds}`);
  return [
    { phase: 'examiner-update', round, examiner: 'trainable', reasoner: 'frozen' },
    { phase: 'curriculum-curation', round, examiner: 'frozen', reasoner: 'frozen' },
    { phase: 'reasoner-update', round, examiner: 'frozen', reasoner: 'trainable' },
  ];
}

// Deterministic scheduler state machine.
export function createScheduler(config) {
  const cfg = normalizeConfig(config);
  let round = 0;
  let phaseIndex = -1;
  let persistent = [];
  let curriculum = [];
  let history = [];

  function currentPhase() {
    if (round === 0) return null;
    return roundPlan(round, cfg)[phaseIndex] || null;
  }

  return {
    get config() { return { ...cfg }; },
    get round() { return round; },
    get phase() { return currentPhase(); },
    get persistent() { return persistent.slice(); },
    get curriculum() { return curriculum.slice(); },
    get history() { return history.slice(); },

    startRound() {
      if (round >= cfg.maxRounds) {
        throw new RangeError(`maxRounds=${cfg.maxRounds} reached`);
      }
      round += 1;
      phaseIndex = 0;
      history.push({ round, event: 'round-start', phase: currentPhase() });
      return currentPhase();
    },

    advance() {
      if (round === 0) throw new Error('no active round');
      if (phaseIndex >= 2) throw new Error('round already complete');
      phaseIndex += 1;
      history.push({ round, event: 'phase-advance', phase: currentPhase() });
      return currentPhase();
    },

    // Called during curriculum-curation phase.
    curate(samples) {
      if (round === 0 || phaseIndex !== 1) {
        throw new Error('curate() only valid during curriculum-curation phase');
      }
      const result = buildCurriculum(samples, cfg);
      curriculum = result.retained;
      persistent = mergePersistent(persistent, result.triplets, cfg);
      history.push({
        round,
        event: 'curated',
        retained: result.retained.length,
        rejected: result.rejected.length,
        tripletsAdded: result.triplets.length,
        persistentSize: persistent.length,
      });
      return { ...result, persistentSize: persistent.length };
    },

    isComplete() {
      return round >= cfg.maxRounds && phaseIndex >= 2;
    },
  };
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);
  const scheduler = createScheduler(cfg);

  const service = {
    name: `${PREFIX}Service`,
    config: { ...cfg },
    startRound: () => scheduler.startRound(),
    advance: () => scheduler.advance(),
    curate: (samples) => scheduler.curate(samples),
    isComplete: () => scheduler.isComplete(),
    snapshot: () => ({
      round: scheduler.round,
      phase: scheduler.phase,
      persistentSize: scheduler.persistent.length,
      curriculumSize: scheduler.curriculum.length,
      history: scheduler.history,
    }),
    optionAgreement,
    frontierReward,
    inFrontierBand,
    majorityOption,
    majorityConsistencyRewards,
    visibleTriplets,
    dedupTriplets,
    buildCurriculum,
    mergePersistent,
    roundPlan,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}Status`,
      order: 900,
      text: () => {
        const snap = service.snapshot();
        const phase = snap.phase ? `${snap.phase.phase} (examiner=${snap.phase.examiner}, reasoner=${snap.phase.reasoner})` : 'idle';
        return [
          `MedZERO round orchestrator: round=${snap.round}/${cfg.maxRounds}, phase=${phase}.`,
          `Frontier band=[${cfg.smin}, ${cfg.smax}], gamma=${cfg.gamma}.`,
          `Persistent KG triplets=${snap.persistentSize}, curriculum items=${snap.curriculumSize}.`,
          'This orchestrator only plans and records rounds; it does not run model training.',
        ].join(' ');
      },
    });
  }

  return service;
}
