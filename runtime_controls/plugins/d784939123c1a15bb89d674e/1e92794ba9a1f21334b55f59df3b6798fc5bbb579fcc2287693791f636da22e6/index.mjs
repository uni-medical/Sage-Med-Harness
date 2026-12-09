// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hypoevolve-bradley-terry-fitness';
export const inject = ['sessions'];

const EPS = 1e-12;
const MAX_ITER = 500;
const TOL = 1e-10;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

/**
 * Deterministic 32-bit PRNG (mulberry32). Seeded so tournament selection is
 * reproducible and testable without touching global Math.random.
 */
export function createRng(seed) {
  if (!Number.isInteger(seed)) {
    throw new TypeError('seed must be an integer');
  }
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Normalize a single pairwise judgment.
 * outcome: 'A' | 'B' | 'TIE' (case-insensitive). Ties are recorded but carry
 * no Bradley-Terry weight, matching the paper's tie-allowed comparison.
 */
export function normalizeComparison(raw) {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('comparison must be an object');
  }
  const { a, b, outcome } = raw;
  assertNonEmptyString(a, 'comparison.a');
  assertNonEmptyString(b, 'comparison.b');
  if (a === b) {
    throw new RangeError('comparison requires two distinct candidates');
  }
  if (typeof outcome !== 'string') {
    throw new TypeError('comparison.outcome must be a string');
  }
  const up = outcome.trim().toUpperCase();
  if (up !== 'A' && up !== 'B' && up !== 'TIE') {
    throw new RangeError(`comparison.outcome must be A, B or TIE, got ${outcome}`);
  }
  const winner = up === 'TIE' ? null : up === 'A' ? a : b;
  const loser = up === 'TIE' ? null : up === 'A' ? b : a;
  return { a, b, outcome: up, winner, loser };
}

/**
 * Enumerate every unordered pair of candidate ids. Order is deterministic
 * (lexicographic by id) so fits are reproducible.
 */
export function enumeratePairs(ids) {
  if (!Array.isArray(ids)) {
    throw new TypeError('ids must be an array');
  }
  const seen = new Set();
  for (const id of ids) {
    assertNonEmptyString(id, 'candidate id');
    if (seen.has(id)) {
      throw new RangeError(`duplicate candidate id: ${id}`);
    }
    seen.add(id);
  }
  const sorted = [...ids].sort();
  const pairs = [];
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      pairs.push([sorted[i], sorted[j]]);
    }
  }
  return pairs;
}

/**
 * Bradley-Terry fit via MM iteration on win counts.
 * Returns positive latent strengths pi normalized to sum to 1.
 * Ties contribute 0.5 to each side (standard BT tie handling) but are also
 * reported separately so callers can audit tie rate.
 */
export function fitBradleyTerry(ids, comparisons) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new TypeError('ids must be a non-empty array');
  }
  const index = new Map();
  ids.forEach((id, i) => {
    assertNonEmptyString(id, 'candidate id');
    if (index.has(id)) {
      throw new RangeError(`duplicate candidate id: ${id}`);
    }
    index.set(id, i);
  });
  const n = ids.length;
  const wins = new Array(n).fill(0);
  const games = new Array(n).fill(0);
  let ties = 0;
  let decisive = 0;

  for (const raw of comparisons) {
    const c = normalizeComparison(raw);
    const ia = index.get(c.a);
    const ib = index.get(c.b);
    if (ia === undefined || ib === undefined) {
      throw new RangeError(`comparison references unknown candidate: ${c.a} vs ${c.b}`);
    }
    games[ia] += 1;
    games[ib] += 1;
    if (c.outcome === 'TIE') {
      ties += 1;
      wins[ia] += 0.5;
      wins[ib] += 0.5;
    } else {
      decisive += 1;
      const iw = index.get(c.winner);
      wins[iw] += 1;
    }
  }

  // Candidates with no games get a neutral strength so the fit stays defined.
  const pi = new Array(n).fill(1 / n);
  const active = [];
  for (let i = 0; i < n; i += 1) {
    if (games[i] > 0) active.push(i);
  }
  if (active.length === 0) {
    return { pi, ties, decisive, iterations: 0, converged: true, games, wins };
  }

  let converged = false;
  let iterations = 0;
  for (let iter = 0; iter < MAX_ITER; iter += 1) {
    iterations = iter + 1;
    const next = pi.slice();
    let maxDelta = 0;
    for (const i of active) {
      let denom = 0;
      for (const j of active) {
        if (i === j) continue;
        const pairGames = countPairGames(comparisons, ids[i], ids[j]);
        if (pairGames === 0) continue;
        denom += pairGames / (pi[i] + pi[j]);
      }
      if (denom <= 0) {
        next[i] = pi[i];
        continue;
      }
      const updated = wins[i] / denom;
      next[i] = updated > EPS ? updated : EPS;
      maxDelta = Math.max(maxDelta, Math.abs(next[i] - pi[i]));
    }
    let sum = 0;
    for (const i of active) sum += next[i];
    if (sum <= 0) break;
    for (const i of active) next[i] /= sum;
    for (let i = 0; i < n; i += 1) pi[i] = next[i];
    if (maxDelta < TOL) {
      converged = true;
      break;
    }
  }
  return { pi, ties, decisive, iterations, converged, games, wins };
}

function countPairGames(comparisons, a, b) {
  let count = 0;
  for (const raw of comparisons) {
    if ((raw.a === a && raw.b === b) || (raw.a === b && raw.b === a)) count += 1;
  }
  return count;
}

/**
 * Map latent strengths to fitness f = a*log(pi) + b.
 * Initial fit: choose a so that the population mean is 50 and the spread
 * (max - min) is 60 points. Later fits: keep a, solve b so that surviving
 * candidates keep their previous mean fitness (anchoring).
 */
export function initialFitnessScale(pi) {
  if (!Array.isArray(pi) || pi.length === 0) {
    throw new TypeError('pi must be a non-empty array');
  }
  for (const p of pi) {
    if (!isFiniteNumber(p) || p <= 0) {
      throw new RangeError('pi entries must be positive finite numbers');
    }
  }
  const logs = pi.map((p) => Math.log(p));
  const maxLog = Math.max(...logs);
  const minLog = Math.min(...logs);
  const spread = maxLog - minLog;
  // Degenerate population (all equal strengths): fall back to a fixed unit
  // multiplier so downstream arithmetic stays finite and deterministic.
  const a = spread > EPS ? 60 / spread : 1;
  const meanLog = logs.reduce((s, v) => s + v, 0) / logs.length;
  const b = 50 - a * meanLog;
  return { a, b };
}

export function fitnessFromPi(pi, scale) {
  if (!Array.isArray(pi) || pi.length === 0) {
    throw new TypeError('pi must be a non-empty array');
  }
  if (scale === null || typeof scale !== 'object') {
    throw new TypeError('scale must be an object with a and b');
  }
  const { a, b } = scale;
  if (!isFiniteNumber(a) || !isFiniteNumber(b)) {
    throw new TypeError('scale.a and scale.b must be finite numbers');
  }
  return pi.map((p) => {
    if (!isFiniteNumber(p) || p <= 0) {
      throw new RangeError('pi entries must be positive finite numbers');
    }
    return a * Math.log(p) + b;
  });
}

/**
 * Re-anchor a later fit: keep a, solve b so the mean fitness of the given
 * surviving candidates equals their previous mean fitness.
 */
export function anchorOffset(pi, previousFitness, scale) {
  if (!Array.isArray(pi) || pi.length === 0) {
    throw new TypeError('pi must be a non-empty array');
  }
  if (!Array.isArray(previousFitness) || previousFitness.length !== pi.length) {
    throw new TypeError('previousFitness must match pi length');
  }
  if (scale === null || typeof scale !== 'object' || !isFiniteNumber(scale.a)) {
    throw new TypeError('scale must carry a finite a');
  }
  const a = scale.a;
  const logs = pi.map((p) => {
    if (!isFiniteNumber(p) || p <= 0) {
      throw new RangeError('pi entries must be positive finite numbers');
    }
    return Math.log(p);
  });
  const prevMean = previousFitness.reduce((s, v) => {
    if (!isFiniteNumber(v)) throw new TypeError('previousFitness entries must be finite');
    return s + v;
  }, 0) / previousFitness.length;
  const meanLog = logs.reduce((s, v) => s + v, 0) / logs.length;
  return prevMean - a * meanLog;
}

/**
 * Size-2 tournament: sample two distinct candidates uniformly, return the one
 * with higher fitness. Ties in fitness are broken by the sampled order.
 */
export function tournamentSelect(ids, fitness, rng) {
  if (!Array.isArray(ids) || ids.length < 2) {
    throw new RangeError('tournament needs at least two candidates');
  }
  if (!Array.isArray(fitness) || fitness.length !== ids.length) {
    throw new TypeError('fitness must match ids length');
  }
  if (typeof rng !== 'function') {
    throw new TypeError('rng must be a function');
  }
  const i = Math.floor(rng() * ids.length);
  let j = Math.floor(rng() * (ids.length - 1));
  if (j >= i) j += 1;
  const fi = fitness[i];
  const fj = fitness[j];
  if (!isFiniteNumber(fi) || !isFiniteNumber(fj)) {
    throw new TypeError('fitness entries must be finite numbers');
  }
  return fi >= fj ? ids[i] : ids[j];
}

/**
 * (mu + lambda) truncation: pool parents and offspring, keep the top mu by
 * fitness. Stable on ties by preserving pool order.
 */
export function truncateTopMu(pool, fitness, mu) {
  if (!Array.isArray(pool) || pool.length === 0) {
    throw new TypeError('pool must be a non-empty array');
  }
  if (!Array.isArray(fitness) || fitness.length !== pool.length) {
    throw new TypeError('fitness must match pool length');
  }
  assertPositiveInt(mu, 'mu');
  if (mu > pool.length) {
    throw new RangeError('mu cannot exceed pool size');
  }
  const order = pool.map((id, i) => ({ id, f: fitness[i], i }));
  for (const o of order) {
    if (!isFiniteNumber(o.f)) throw new TypeError('fitness entries must be finite numbers');
  }
  order.sort((x, y) => (y.f - x.f) || (x.i - y.i));
  return order.slice(0, mu).map((o) => o.id);
}

/**
 * The evaluation service. It is the only stateful object; all math above is
 * pure. External validation scores are stored in a separate map that is never
 * read by fitness computation.
 */
export function createEvaluationService(options = {}) {
  const populationSize = options.populationSize ?? 6;
  assertPositiveInt(populationSize, 'populationSize');
  const seed = options.seed ?? 1;
  const rng = createRng(seed);

  let scale = null;
  let lastPi = null;
  let lastIds = null;
  let lastFitness = null;
  const externalScores = new Map();
  const stats = {
    comparisons: 0,
    ties: 0,
    fits: 0,
    tournaments: 0,
    truncations: 0,
    externalSubmissions: 0,
    externalUsedInFitness: 0,
    // Host session traffic observed by the read-only session/event
    // subscription. It is diagnostic only: evaluation state and the audit
    // counters below are changed exclusively by this service's own calls.
    sessionEventsObserved: 0,
  };

  function scorePool(ids, comparisons, previous = null) {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new TypeError('ids must be a non-empty array');
    }
    const fit = fitBradleyTerry(ids, comparisons);
    stats.comparisons += comparisons.length;
    stats.ties += fit.ties;
    stats.fits += 1;
    let nextScale;
    if (scale === null) {
      nextScale = initialFitnessScale(fit.pi);
    } else {
      const prev = previous ?? lastFitness;
      if (!Array.isArray(prev) || prev.length !== fit.pi.length) {
        throw new TypeError('later fits require previousFitness aligned with ids');
      }
      const b = anchorOffset(fit.pi, prev, scale);
      nextScale = { a: scale.a, b };
    }
    scale = nextScale;
    const fitness = fitnessFromPi(fit.pi, scale);
    lastPi = fit.pi;
    lastIds = ids.slice();
    lastFitness = fitness;
    return {
      ids: ids.slice(),
      pi: fit.pi.slice(),
      fitness,
      scale: { ...scale },
      ties: fit.ties,
      decisive: fit.decisive,
      converged: fit.converged,
      iterations: fit.iterations,
    };
  }

  function selectParent(ids, fitness) {
    stats.tournaments += 1;
    return tournamentSelect(ids, fitness, rng);
  }

  function replace(pool, fitness, mu = populationSize) {
    stats.truncations += 1;
    return truncateTopMu(pool, fitness, mu);
  }

  function submitExternalScore(candidateId, score) {
    assertNonEmptyString(candidateId, 'candidateId');
    if (!isFiniteNumber(score)) {
      throw new TypeError('external score must be a finite number');
    }
    externalScores.set(candidateId, score);
    stats.externalSubmissions += 1;
  }

  function getExternalScore(candidateId) {
    return externalScores.has(candidateId) ? externalScores.get(candidateId) : null;
  }

  /**
   * Read-only observer for real host session traffic. It never mutates the fit
   * state and never infers comparisons from arbitrary events, so a real user or
   * assistant message cannot corrupt the evaluation. Only an event object is
   * counted, which lets callers audit that the subscription is live.
   */
  function observeSessionEvent(event) {
    if (event === null || typeof event !== 'object') return;
    stats.sessionEventsObserved += 1;
  }

  function snapshot() {
    return {
      scale: scale ? { ...scale } : null,
      ids: lastIds ? lastIds.slice() : null,
      pi: lastPi ? lastPi.slice() : null,
      fitness: lastFitness ? lastFitness.slice() : null,
      externalScores: Object.fromEntries(externalScores),
      stats: { ...stats },
    };
  }

  return {
    scorePool,
    selectParent,
    replace,
    submitExternalScore,
    getExternalScore,
    observeSessionEvent,
    snapshot,
    get populationSize() {
      return populationSize;
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createEvaluationService({
    populationSize: config.populationSize,
    seed: config.seed,
  });
  ctx.provide('hypoevolveFitness', service);

  // Subscribe to the host's real session/event stream (signature:
  // (session, event), see the DSH session subsystem). The listener is a pure
  // observer: it is not a source of judgments or audit counters, and it cannot
  // change fitness. The search-audit counters are incremented only by the
  // service's own API calls.
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      service.observeSessionEvent(event);
    });
  }

  return service;
}
