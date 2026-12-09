// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'larc-judge-loop-orchestrator';
export const inject = ['agents'];

const PREFIX = 'larcJudgeLoop';
const DEFAULT_CONFIG = {
  lambda: 2,
  k: 5,
  ucbC: 4,
  maxExpansions: 500,
  maxEvaluations: 300,
  defaultScore: 5,
  scoreMin: 1,
  scoreMax: 5,
};

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFunction(v, label) {
  if (typeof v !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!isFiniteNumber(cfg.lambda) || cfg.lambda <= 0) {
    throw new RangeError('lambda must be a positive finite number');
  }
  if (!Number.isInteger(cfg.k) || cfg.k < 1) {
    throw new RangeError('k must be a positive integer');
  }
  if (!isFiniteNumber(cfg.ucbC) || cfg.ucbC < 0) {
    throw new RangeError('ucbC must be a non-negative finite number');
  }
  if (!Number.isInteger(cfg.maxExpansions) || cfg.maxExpansions < 0) {
    throw new RangeError('maxExpansions must be a non-negative integer');
  }
  if (!Number.isInteger(cfg.maxEvaluations) || cfg.maxEvaluations < 0) {
    throw new RangeError('maxEvaluations must be a non-negative integer');
  }
  if (!isFiniteNumber(cfg.scoreMin) || !isFiniteNumber(cfg.scoreMax) || cfg.scoreMax <= cfg.scoreMin) {
    throw new RangeError('scoreMin/scoreMax must be finite with scoreMax > scoreMin');
  }
  if (!isFiniteNumber(cfg.defaultScore) || cfg.defaultScore < cfg.scoreMin || cfg.defaultScore > cfg.scoreMax) {
    throw new RangeError('defaultScore must lie within [scoreMin, scoreMax]');
  }
  return cfg;
}

// Normalize a raw evaluator score in [scoreMin, scoreMax] to [0, 1].
export function normalizeScore(raw, cfg) {
  const c = normalizeConfig(cfg);
  if (!isFiniteNumber(raw)) {
    throw new TypeError('raw score must be a finite number');
  }
  const clamped = Math.min(c.scoreMax, Math.max(c.scoreMin, raw));
  return (clamped - c.scoreMin) / (c.scoreMax - c.scoreMin);
}

// Constraint-aware value: V'(m,R) = V(m,R) + lambda * sum_{r in R} S(r).
// Unscored reactions fall back to the optimistic default score.
export function constrainedValue(baseValue, route, scores, cfg) {
  const c = normalizeConfig(cfg);
  if (!isFiniteNumber(baseValue)) {
    throw new TypeError('baseValue must be a finite number');
  }
  if (!Array.isArray(route)) {
    throw new TypeError('route must be an array of reaction ids');
  }
  const table = scores instanceof Map ? scores : new Map(Object.entries(scores || {}));
  let sum = 0;
  for (const r of route) {
    assertNonEmptyString(r, 'reaction id');
    const raw = table.has(r) ? table.get(r) : c.defaultScore;
    sum += normalizeScore(raw, c);
  }
  return baseValue + c.lambda * sum;
}

// UCB term used by the MCTS simulation step.
export function ucbTerm(visits, parentVisits, c) {
  if (!Number.isInteger(visits) || visits < 0) {
    throw new RangeError('visits must be a non-negative integer');
  }
  if (!Number.isInteger(parentVisits) || parentVisits < 0) {
    throw new RangeError('parentVisits must be a non-negative integer');
  }
  if (!isFiniteNumber(c) || c < 0) {
    throw new RangeError('c must be a non-negative finite number');
  }
  if (visits === 0) return Infinity;
  return c * Math.sqrt(Math.log(Math.max(1, parentVisits)) / visits);
}

// MCTS simulation: from the tree, greedily walk down selecting the reaction that
// maximizes V'(m, R + r) until no producing reactions remain. Returns up to K
// candidate {molecule, route} pairs. Deterministic given the tree and scores.
export function mctsCandidates(tree, scores, cfg) {
  const c = normalizeConfig(cfg);
  if (!tree || typeof tree !== 'object') {
    throw new TypeError('tree must be an object');
  }
  const root = tree.root;
  assertNonEmptyString(root, 'tree.root');
  const producers = tree.producers || {};
  const baseValues = tree.baseValues || {};
  const visits = tree.visits || {};
  const table = scores instanceof Map ? scores : new Map(Object.entries(scores || {}));

  const candidates = [];
  for (let k = 0; k < c.k; k += 1) {
    let molecule = root;
    const route = [];
    const seen = new Set();
    for (;;) {
      if (seen.has(molecule)) break;
      seen.add(molecule);
      const options = producers[molecule];
      if (!Array.isArray(options) || options.length === 0) break;
      let best = null;
      let bestScore = -Infinity;
      for (const opt of options) {
        assertNonEmptyString(opt.reaction, 'reaction id');
        assertNonEmptyString(opt.precursor, 'precursor id');
        const base = isFiniteNumber(baseValues[opt.reaction]) ? baseValues[opt.reaction] : 0;
        const v = constrainedValue(base, [...route, opt.reaction], table, c);
        const u = ucbTerm(visits[opt.reaction] || 0, visits[molecule] || 1, c.ucbC);
        const total = v + (Number.isFinite(u) ? u : 0);
        if (total > bestScore) {
          bestScore = total;
          best = opt;
        }
      }
      if (!best) break;
      route.push(best.reaction);
      molecule = best.precursor;
    }
    candidates.push({ molecule, route });
  }
  return candidates;
}

// A* selection: pick the single candidate maximizing V'(m, R).
export function selectByAStar(candidates, scores, cfg) {
  const c = normalizeConfig(cfg);
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new TypeError('candidates must be a non-empty array');
  }
  const table = scores instanceof Map ? scores : new Map(Object.entries(scores || {}));
  let best = null;
  let bestScore = -Infinity;
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') {
      throw new TypeError('candidate must be an object');
    }
    assertNonEmptyString(cand.molecule, 'candidate.molecule');
    if (!Array.isArray(cand.route)) {
      throw new TypeError('candidate.route must be an array');
    }
    const base = isFiniteNumber(cand.baseValue) ? cand.baseValue : 0;
    const v = constrainedValue(base, cand.route, table, c);
    if (v > bestScore) {
      bestScore = v;
      best = cand;
    }
  }
  return best;
}

// Evaluation cache with a hard cap; beyond the cap, unscored reactions get the
// optimistic default score instead of a fresh evaluator call.
export function createEvaluationCache(cfg) {
  const c = normalizeConfig(cfg);
  const scores = new Map();
  let calls = 0;
  return {
    has(reaction) {
      return scores.has(reaction);
    },
    get(reaction) {
      return scores.has(reaction) ? scores.get(reaction) : c.defaultScore;
    },
    size() {
      return scores.size;
    },
    calls() {
      return calls;
    },
    async evaluate(reaction, evaluator) {
      assertNonEmptyString(reaction, 'reaction id');
      if (scores.has(reaction)) return scores.get(reaction);
      if (calls >= c.maxEvaluations) {
        scores.set(reaction, c.defaultScore);
        return c.defaultScore;
      }
      assertFunction(evaluator, 'evaluator');
      calls += 1;
      const raw = await evaluator(reaction);
      if (!isFiniteNumber(raw)) {
        throw new TypeError('evaluator must return a finite number');
      }
      const clamped = Math.min(c.scoreMax, Math.max(c.scoreMin, raw));
      scores.set(reaction, clamped);
      return clamped;
    },
    snapshot() {
      return new Map(scores);
    },
  };
}

// Core loop. All task-specific behavior is injected via callbacks so the
// orchestration logic stays deterministic and testable.
//   planEvaluator(constraint) -> evaluation instructions P (called once)
//   evaluator(reaction, plan) -> raw score
//   expand(molecule, route) -> { reactions: [{reaction, precursor}], complete?: boolean }
//   isComplete(route) -> boolean
export async function runJudgeLoop(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const c = normalizeConfig(options.config);
  assertNonEmptyString(options.target, 'target');
  assertNonEmptyString(options.constraint, 'constraint');
  assertFunction(options.planEvaluator, 'planEvaluator');
  assertFunction(options.evaluator, 'evaluator');
  assertFunction(options.expand, 'expand');
  assertFunction(options.isComplete, 'isComplete');

  const plan = await options.planEvaluator(options.constraint);
  const cache = createEvaluationCache(c);
  const tree = { root: options.target, producers: {}, baseValues: {}, visits: {} };
  let expansions = 0;
  let solution = null;

  while (!solution && expansions < c.maxExpansions) {
    const candidates = mctsCandidates(tree, cache.snapshot(), c);
    for (const cand of candidates) {
      for (const r of cand.route) {
        if (!cache.has(r)) {
          await cache.evaluate(r, (rid) => options.evaluator(rid, plan));
        }
      }
    }
    const chosen = selectByAStar(candidates, cache.snapshot(), c);
    const result = await options.expand(chosen.molecule, chosen.route);
    if (!result || !Array.isArray(result.reactions)) {
      throw new TypeError('expand must return { reactions: [...] }');
    }
    for (const r of result.reactions) {
      assertNonEmptyString(r.reaction, 'reaction id');
      assertNonEmptyString(r.precursor, 'precursor id');
      if (!tree.producers[chosen.molecule]) tree.producers[chosen.molecule] = [];
      tree.producers[chosen.molecule].push({ reaction: r.reaction, precursor: r.precursor });
      tree.visits[r.reaction] = (tree.visits[r.reaction] || 0) + 1;
    }
    tree.visits[chosen.molecule] = (tree.visits[chosen.molecule] || 0) + 1;
    expansions += 1;
    const extended = [...chosen.route, ...result.reactions.map((r) => r.reaction)];
    if (options.isComplete(extended) || result.complete === true) {
      solution = { route: extended, expansions, evaluations: cache.calls() };
    }
  }

  return {
    solution,
    expansions,
    evaluations: cache.calls(),
    terminatedBy: solution ? 'solution' : 'expansion-limit',
  };
}

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const service = {
    config: cfg,
    normalizeScore: (raw) => normalizeScore(raw, cfg),
    constrainedValue: (base, route, scores) => constrainedValue(base, route, scores, cfg),
    mctsCandidates: (tree, scores) => mctsCandidates(tree, scores, cfg),
    selectByAStar: (candidates, scores) => selectByAStar(candidates, scores, cfg),
    createEvaluationCache: () => createEvaluationCache(cfg),
    runJudgeLoop: (options) => runJudgeLoop({ ...options, config: cfg }),
  };
  ctx.provide(`${PREFIX}Orchestrator`, service);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {});
  }
  return service;
}
