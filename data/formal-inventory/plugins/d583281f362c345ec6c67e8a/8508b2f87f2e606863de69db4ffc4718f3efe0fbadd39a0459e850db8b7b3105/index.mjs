// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'skemex-utility-valuation';
export const inject = [];

const PREFIX = 'skemexUtilityValuation';
const EPS = 1e-9;

const DEFAULTS = Object.freeze({
  alpha: 0.2,
  lambdaPlus: 1.0,
  lambdaMinus: 0.1,
  lambdaHarm: 0.5,
  epsilon: 0.05,
  baseLearningRate: 0.05,
  maxLearningRate: 0.2,
  warmupSteps: 5,
  decaySteps: 20,
  minSamplesForBaseline: 3,
  defaultBaseline: 0.5,
  initialUtility: 0.5,
  utilityMin: 0,
  utilityMax: 1,
  windowSize: 30,
});

const BRANCHES = Object.freeze(['general', 'task_level', 'action_level']);
const ADOPTION_STATUSES = Object.freeze(['ADOPTED_POSITIVE', 'ADOPTED_NEGATIVE', 'IGNORED']);

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function assertFiniteNumber(v, label) {
  if (!isFiniteNumber(v)) {
    throw new TypeError(`${label} must be a finite number, received ${String(v)}`);
  }
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string, received ${String(v)}`);
  }
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer, received ${String(v)}`);
  }
}

/**
 * Normalize a raw reward into [0,1].
 * Binary correctness (0/1) and rubric scores already in [0,1] pass through unchanged;
 * out-of-range finite values are clamped so a single bad sample cannot dominate utility.
 */
export function normalizeReward(raw) {
  assertFiniteNumber(raw, 'reward');
  return clamp(raw, 0, 1);
}

/**
 * Cosine warmup-then-decay learning rate schedule keyed on cumulative adoption count.
 * Returns baseLearningRate at count 0, rises to maxLearningRate at warmupSteps,
 * then decays back toward baseLearningRate over decaySteps.
 */
export function cosineWarmupRate(adoptionCount, config = {}) {
  assertNonNegativeInteger(adoptionCount, 'adoptionCount');
  const cfg = { ...DEFAULTS, ...config };
  const base = cfg.baseLearningRate;
  const max = cfg.maxLearningRate;
  const warmup = cfg.warmupSteps;
  const decay = cfg.decaySteps;
  assertFiniteNumber(base, 'baseLearningRate');
  assertFiniteNumber(max, 'maxLearningRate');
  assertNonNegativeInteger(warmup, 'warmupSteps');
  assertNonNegativeInteger(decay, 'decaySteps');
  if (max < base) {
    throw new RangeError('maxLearningRate must be >= baseLearningRate');
  }
  if (warmup === 0) {
    return max;
  }
  if (adoptionCount < warmup) {
    const progress = adoptionCount / warmup;
    return base + (max - base) * (1 - Math.cos(Math.PI * progress)) / 2;
  }
  if (decay === 0) {
    return max;
  }
  const over = adoptionCount - warmup;
  if (over >= decay) {
    return base;
  }
  const progress = over / decay;
  return base + (max - base) * (1 + Math.cos(Math.PI * progress)) / 2;
}

/**
 * Exponential moving average update for a category reward baseline.
 * The first observation seeds the baseline directly; later observations blend with alpha.
 */
export function updateCategoryBaseline(state, category, reward, config = {}) {
  assertNonEmptyString(category, 'category');
  const r = normalizeReward(reward);
  const cfg = { ...DEFAULTS, ...config };
  const alpha = cfg.alpha;
  assertFiniteNumber(alpha, 'alpha');
  if (alpha <= 0 || alpha > 1) {
    throw new RangeError('alpha must be in (0, 1]');
  }
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!state.baselines || typeof state.baselines !== 'object') {
    state.baselines = Object.create(null);
  }
  const prev = state.baselines[category];
  if (!prev) {
    state.baselines[category] = { mean: r, count: 1 };
  } else {
    const nextMean = prev.mean + alpha * (r - prev.mean);
    state.baselines[category] = { mean: nextMean, count: prev.count + 1 };
  }
  return state.baselines[category];
}

/**
 * Baseline used for advantage computation. Falls back to defaultBaseline until the
 * category has accumulated minSamplesForBaseline observations.
 */
export function baselineFor(state, category, config = {}) {
  assertNonEmptyString(category, 'category');
  const cfg = { ...DEFAULTS, ...config };
  const entry = state && state.baselines ? state.baselines[category] : undefined;
  if (!entry || entry.count < cfg.minSamplesForBaseline) {
    return cfg.defaultBaseline;
  }
  return entry.mean;
}

/**
 * Relative advantage of a trajectory against its clinical-category baseline.
 */
export function computeAdvantage(state, category, reward, config = {}) {
  const r = normalizeReward(reward);
  const baseline = baselineFor(state, category, config);
  return r - baseline;
}

/**
 * Contribution of a single adoption event to a skill's utility.
 * Positive adoption scales the advantage; negative adoption applies a base penalty plus
 * a harm-scaled penalty when the advantage is negative, minus a risk regularizer
 * proportional to the skill's current utility. Ignored adoptions contribute nothing.
 */
export function contributionFor(status, advantage, currentUtility, config = {}) {
  if (!ADOPTION_STATUSES.includes(status)) {
    throw new RangeError(`unknown adoption status: ${String(status)}`);
  }
  assertFiniteNumber(advantage, 'advantage');
  assertFiniteNumber(currentUtility, 'currentUtility');
  const cfg = { ...DEFAULTS, ...config };
  if (status === 'IGNORED') {
    return 0;
  }
  if (status === 'ADOPTED_POSITIVE') {
    return cfg.lambdaPlus * advantage;
  }
  const harm = cfg.lambdaHarm * Math.max(0, -advantage);
  const risk = cfg.epsilon * currentUtility;
  return -(cfg.lambdaMinus + harm) - risk;
}

/**
 * Aggregate per-event contributions into a single utility delta.
 * Returns 0 when there are no events so callers can skip the update entirely.
 */
export function aggregateContribution(contributions) {
  if (!Array.isArray(contributions)) {
    throw new TypeError('contributions must be an array');
  }
  if (contributions.length === 0) {
    return 0;
  }
  let sum = 0;
  for (const c of contributions) {
    assertFiniteNumber(c, 'contribution');
    sum += c;
  }
  return sum / contributions.length;
}

/**
 * Apply a utility update: u' = clip(u + eta * mean(contributions)).
 */
export function applyUtilityUpdate(currentUtility, meanContribution, learningRate, config = {}) {
  assertFiniteNumber(currentUtility, 'currentUtility');
  assertFiniteNumber(meanContribution, 'meanContribution');
  assertFiniteNumber(learningRate, 'learningRate');
  const cfg = { ...DEFAULTS, ...config };
  const next = currentUtility + learningRate * meanContribution;
  return clamp(next, cfg.utilityMin, cfg.utilityMax);
}

/**
 * Utility key for a skill. General-branch skills are valued per clinical category;
 * task-level and action-level skills share a single global utility.
 */
export function utilityKey(branch, skillId, category) {
  assertNonEmptyString(skillId, 'skillId');
  if (!BRANCHES.includes(branch)) {
    throw new RangeError(`unknown branch: ${String(branch)}`);
  }
  if (branch === 'general') {
    assertNonEmptyString(category, 'category');
    return `general::${category}::${skillId}`;
  }
  return `${branch}::global::${skillId}`;
}

/**
 * Pure window-level valuation over a batch of trajectories.
 * Each trajectory carries a category, a reward, and adoption events for injected skills.
 * Returns the updated utility table plus per-trajectory advantages for auditing.
 *
 * `persistent` is the cross-window carrier (`{ baselines, adoptionCounts }`). Callers that
 * process several windows must pass the same object so EMA history, sample counts, and
 * cumulative adoption counts accumulate; when omitted a fresh, window-local carrier is used.
 */
export function valuateWindow(utilities, trajectories, config = {}, persistent) {
  const cfg = { ...DEFAULTS, ...config };
  if (!Array.isArray(trajectories)) {
    throw new TypeError('trajectories must be an array');
  }
  const table = utilities && typeof utilities === 'object' ? { ...utilities } : Object.create(null);
  const carrier = persistent && typeof persistent === 'object' ? persistent : {};
  if (!carrier.baselines || typeof carrier.baselines !== 'object') {
    carrier.baselines = Object.create(null);
  }
  if (!carrier.adoptionCounts || typeof carrier.adoptionCounts !== 'object') {
    carrier.adoptionCounts = Object.create(null);
  }
  const baselines = carrier.baselines;
  const baselineState = { baselines };
  const adoptionCounts = carrier.adoptionCounts;
  const advantages = [];

  // First pass: update category baselines and compute per-trajectory advantages.
  const prepared = [];
  for (const traj of trajectories) {
    if (!traj || typeof traj !== 'object') {
      throw new TypeError('trajectory must be an object');
    }
    assertNonEmptyString(traj.category, 'trajectory.category');
    const reward = normalizeReward(traj.reward);
    const advantage = computeAdvantage(baselineState, traj.category, reward, cfg);
    updateCategoryBaseline(baselineState, traj.category, reward, cfg);
    advantages.push({ category: traj.category, reward, advantage });
    prepared.push({ traj, advantage });
  }

  // Second pass: accumulate contributions per utility key.
  const buckets = new Map();
  for (const { traj, advantage } of prepared) {
    const events = Array.isArray(traj.adoptions) ? traj.adoptions : [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') {
        throw new TypeError('adoption event must be an object');
      }
      assertNonEmptyString(ev.skillId, 'adoption.skillId');
      if (!BRANCHES.includes(ev.branch)) {
        throw new RangeError(`unknown branch: ${String(ev.branch)}`);
      }
      if (!ADOPTION_STATUSES.includes(ev.status)) {
        throw new RangeError(`unknown adoption status: ${String(ev.status)}`);
      }
      const key = utilityKey(ev.branch, ev.skillId, traj.category);
      const current = isFiniteNumber(table[key]) ? table[key] : cfg.initialUtility;
      const contribution = contributionFor(ev.status, advantage, current, cfg);
      if (!buckets.has(key)) {
        buckets.set(key, { contributions: [], count: 0 });
      }
      const bucket = buckets.get(key);
      bucket.contributions.push(contribution);
      bucket.count += 1;
    }
  }

  // Third pass: apply averaged contributions with the warmup-scheduled learning rate.
  // eta_i is keyed on the skill's cumulative adoption count (paper Eq. 8), so the count must
  // carry across windows instead of restarting from each window's local event count.
  for (const [key, bucket] of buckets) {
    const current = isFiniteNumber(table[key]) ? table[key] : cfg.initialUtility;
    const mean = aggregateContribution(bucket.contributions);
    const seen = isFiniteNumber(adoptionCounts[key]) ? adoptionCounts[key] : 0;
    const cumulativeAdoptions = seen + bucket.count;
    adoptionCounts[key] = cumulativeAdoptions;
    const rate = cosineWarmupRate(cumulativeAdoptions, cfg);
    table[key] = applyUtilityUpdate(current, mean, rate, cfg);
  }

  return { utilities: table, advantages, baselines };
}

/**
 * Project a raw session event into a trajectory outcome, or null when the event is not
 * a terminal signal. Only turn/end and step/end carry reward-bearing outcomes here.
 */
export function projectEvent(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  const type = event.type;
  if (type !== 'turn/end' && type !== 'step/end') {
    return null;
  }
  // Real host sessions deliver the appended payload as `event.data` (see
  // SessionEvent/createAppendEvent); some emitters still expose `payload`, so accept both.
  const data = event.data && typeof event.data === 'object' && isFiniteNumber(event.data.reward)
    ? event.data
    : null;
  const payload = data
    || (event.payload && typeof event.payload === 'object' ? event.payload : {});
  const reward = payload.reward;
  if (!isFiniteNumber(reward)) {
    return null;
  }
  const category = typeof payload.category === 'string' && payload.category.length > 0
    ? payload.category
    : 'uncategorized';
  const adoptions = Array.isArray(payload.adoptions) ? payload.adoptions : [];
  return { type, category, reward, adoptions };
}

/**
 * Create the valuation service. Keeps an in-memory utility table, a rolling window of
 * projected trajectories, and an append-only event log for host inspection.
 */
export function createValuationService(config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const state = {
    utilities: Object.create(null),
    baselines: Object.create(null),
    adoptionCounts: Object.create(null),
    window: [],
    log: [],
    windowsProcessed: 0,
  };

  function record(trajectory) {
    if (!trajectory || typeof trajectory !== 'object') {
      throw new TypeError('trajectory must be an object');
    }
    assertNonEmptyString(trajectory.category, 'trajectory.category');
    const reward = normalizeReward(trajectory.reward);
    const adoptions = Array.isArray(trajectory.adoptions) ? trajectory.adoptions : [];
    state.window.push({ category: trajectory.category, reward, adoptions });
    state.log.push({ kind: 'trajectory', category: trajectory.category, reward, adoptions: adoptions.length });
    if (state.window.length >= cfg.windowSize) {
      flush();
    }
    return state.window.length;
  }

  function flush() {
    if (state.window.length === 0) {
      return { utilities: { ...state.utilities }, advantages: [], baselines: { ...state.baselines } };
    }
    const result = valuateWindow(state.utilities, state.window, cfg, {
      baselines: state.baselines,
      adoptionCounts: state.adoptionCounts,
    });
    state.utilities = result.utilities;
    // Carry baselines and adoption counts forward: EMA history and the eta warmup accumulate.
    state.baselines = result.baselines;
    state.windowsProcessed += 1;
    state.log.push({
      kind: 'window',
      size: state.window.length,
      advantages: result.advantages.map((a) => ({ category: a.category, advantage: a.advantage })),
    });
    state.window = [];
    return result;
  }

  function utilityOf(branch, skillId, category) {
    const key = utilityKey(branch, skillId, category);
    return isFiniteNumber(state.utilities[key]) ? state.utilities[key] : cfg.initialUtility;
  }

  function snapshot() {
    return {
      utilities: { ...state.utilities },
      baselines: { ...state.baselines },
      pendingWindow: state.window.length,
      windowsProcessed: state.windowsProcessed,
      logLength: state.log.length,
    };
  }

  return { record, flush, utilityOf, snapshot, config: cfg };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const cfg = { ...DEFAULTS, ...config };
  const service = createValuationService(cfg);

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const projected = projectEvent(event);
      if (!projected) {
        return;
      }
      try {
        service.record(projected);
      } catch (err) {
        // Malformed payloads must not break the host event loop.
        service.log.push({ kind: 'error', message: String(err && err.message ? err.message : err) });
      }
    });
  }

  return service;
}
