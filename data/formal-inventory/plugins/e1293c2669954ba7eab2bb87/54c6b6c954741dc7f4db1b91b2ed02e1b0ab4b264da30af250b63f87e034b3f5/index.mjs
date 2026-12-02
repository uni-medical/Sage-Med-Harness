// LOCKED: false
// LOCKED: false
// AutoZyme evaluation-feedback service.
//
// The plugin is a pure extension of the native DSH agent loop: it never creates
// an Agent, never replaces the model driver, and only contributes the
// deterministic evaluator rules extracted from the AutoZyme paper:
//   * baseline noise estimate -> frozen concordance gates,
//   * noise-aware accept/reject with a borderline remeasure decision and a peak
//     memory ceiling,
//   * held-out speedup judgement (>5x fails, 1.5x-5x for OOD-large and 2x-5x for
//     OOD-xlarge warn only with a documented cause),
//   * thread-scaling plausibility bounds,
//   * the 30-round repair budget and the 3-rerun stability check.
//
// Every judgement that the host may want to observe is recorded on the real
// `context.sessions` log through the host session SDK's `appendPluginRecord`
// helper. That helper commits the decision as an ignorable `plugin:` record, so
// persistence/fork/resume and `sessionQuery.readSession` keep interpreting the
// log instead of rejecting an unknown event type.

export const name = 'autozyme-eval-feedback';
export const inject = ['loader'];

const PREFIX = 'autozymeEval';
/** Log-only plugin record type: decisions never enter the model-visible surface. */
const DECISION_EVENT = 'plugin:autozyme/decision';
const OBSERVATION_LIMIT = 1000;

const DEFAULT_CONFIG = {
  noiseMultiplier: 3,
  memoryIncreaseLimit: 0.15,
  borderlineNoiseFactor: 1.5,
  oodFailRatio: 5,
  oodWarnRatioLarge: 1.5,
  oodWarnRatioXLarge: 2,
  threadUpperFactor: 1.5,
  repairBudget: 30,
  stabilityRepeats: 3,
  minCorrelation: 0.99,
  maxDriftP99: 0.02,
  minJaccard: 0.95,
  minRecall: 0.97,
};

/**
 * Host session SDK recorder, installed by `apply` from
 * `ctx.loader.import('@deepseek-ai/dsh-session')`.
 *
 * `appendPluginRecord` is the only SDK-supported way to add a plugin-owned
 * event: it validates the `plugin:<namespace>/<name>` grammar, snapshots the
 * payload, marks the event `ignorable`, and commits it to the append-only log.
 * A raw `session.append('plugin:...')` event is not ignorable and makes the
 * persisted log unreadable for hosts that do not know the type.
 */
let appendPluginRecord = null;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertFiniteArray(values, label) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError(`${label} must be a non-empty array of finite numbers`);
  }
  for (const v of values) {
    if (!isFiniteNumber(v)) {
      throw new TypeError(`${label} must contain only finite numbers`);
    }
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function quantile(values, q) {
  if (!isFiniteNumber(q) || q < 0 || q > 1) {
    throw new RangeError('quantile q must be within [0,1]');
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Estimate measurement noise from repeated baseline runs.
 * Returns absolute MAD-based noise and relative noise (noise / median).
 */
export function estimateNoise(samples) {
  assertFiniteArray(samples, 'samples');
  const med = median(samples);
  const deviations = samples.map((v) => Math.abs(v - med));
  const mad = median(deviations);
  const relative = med === 0 ? (mad === 0 ? 0 : Infinity) : mad / Math.abs(med);
  return { median: med, mad, relative, count: samples.length };
}

/**
 * Derive frozen concordance gate thresholds from baseline noise.
 * Continuous gates: correlation floor + 99th-percentile drift ceiling.
 * Decision gates: Jaccard and recall floors.
 */
export function deriveGates(noise, config = {}) {
  if (!noise || !isFiniteNumber(noise.mad) || !isFiniteNumber(noise.relative)) {
    throw new TypeError('noise must be an object with finite mad and relative');
  }
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const driftCeiling = Math.max(cfg.maxDriftP99, noise.mad * cfg.noiseMultiplier);
  const correlationFloor = Math.min(cfg.minCorrelation, Math.max(0, 1 - noise.relative * cfg.noiseMultiplier));
  return Object.freeze({
    continuous: Object.freeze({
      minCorrelation: correlationFloor,
      maxDriftP99: driftCeiling,
    }),
    decision: Object.freeze({
      minJaccard: cfg.minJaccard,
      minRecall: cfg.minRecall,
    }),
    noise: Object.freeze({ mad: noise.mad, relative: noise.relative, median: noise.median }),
    frozenAt: new Date().toISOString(),
  });
}

/**
 * Evaluate a candidate against frozen gates.
 * metrics: { correlation?, driftP99?, jaccard?, recall? }
 */
export function checkGates(gates, metrics) {
  if (!gates || !gates.continuous || !gates.decision) {
    throw new TypeError('gates must be a frozen gate record');
  }
  if (!metrics || typeof metrics !== 'object') {
    throw new TypeError('metrics must be an object');
  }
  const failures = [];
  if (isFiniteNumber(metrics.correlation) && metrics.correlation < gates.continuous.minCorrelation) {
    failures.push(`correlation ${metrics.correlation} < ${gates.continuous.minCorrelation}`);
  }
  if (isFiniteNumber(metrics.driftP99) && metrics.driftP99 > gates.continuous.maxDriftP99) {
    failures.push(`driftP99 ${metrics.driftP99} > ${gates.continuous.maxDriftP99}`);
  }
  if (isFiniteNumber(metrics.jaccard) && metrics.jaccard < gates.decision.minJaccard) {
    failures.push(`jaccard ${metrics.jaccard} < ${gates.decision.minJaccard}`);
  }
  if (isFiniteNumber(metrics.recall) && metrics.recall < gates.decision.minRecall) {
    failures.push(`recall ${metrics.recall} < ${gates.decision.minRecall}`);
  }
  return { passed: failures.length === 0, failures };
}

/**
 * Convert a judgement into a JSON-safe payload for the session log.
 *
 * Judgements can carry non-finite ratios (an unmeasurable held-out speedup is
 * `Infinity`); the SDK rejects a payload it cannot snapshot, so such numbers
 * are recorded as their explicit string form instead of silently dropping the
 * evidence.
 */
function jsonSafe(value, seen = new WeakSet()) {
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'number') {
    if (!Number.isFinite(value)) return String(value);
    return Object.is(value, -0) ? 0 : value;
  }
  if (kind === 'string' || kind === 'boolean') return value;
  if (kind === 'bigint') return String(value);
  if (kind !== 'object') return undefined;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    out = value.map((item) => {
      const safe = jsonSafe(item, seen);
      return safe === undefined ? null : safe;
    });
  } else {
    out = {};
    for (const [key, item] of Object.entries(value)) {
      const safe = jsonSafe(item, seen);
      if (safe !== undefined) out[key] = safe;
    }
  }
  seen.delete(value);
  return out;
}

/**
 * Append one decision record to the session log the host can read.
 *
 * The record is committed with the host SDK's `appendPluginRecord`, so it is an
 * ignorable `plugin:` record: never model-visible, but part of the append-only
 * log, so persistence, fork, resume and `sessionQuery.readSession` all carry it.
 *
 * A judgement made without a session stays pure and appends nothing. When a
 * session is supplied the audit record is mandatory: if the host SDK is not
 * available or the write fails, the real error is raised instead of returning
 * `false`, because an unrecorded decision would silently break the audit trail.
 *
 * @param session live DSH Session (optional).
 * @param kind judgement family: acceptance | held-out | thread-scaling.
 * @param decision the judgement object returned to the caller.
 * @returns whether the record was appended (false only when no session was given).
 */
export function recordDecision(session, kind, decision) {
  if (!session) return false;
  if (typeof appendPluginRecord !== 'function') {
    throw new Error(
      'autozymeEval cannot record a decision: the host session SDK (@deepseek-ai/dsh-session) was not loaded during activation',
    );
  }
  const value = decision && typeof decision === 'object' ? decision : {};
  const payload = jsonSafe({
    kind,
    at: new Date().toISOString(),
    reason: typeof value.reason === 'string' ? value.reason : null,
    status: typeof value.status === 'string' ? value.status : null,
    accepted: typeof value.accepted === 'boolean' ? value.accepted : null,
    needsRemeasure: typeof value.needsRemeasure === 'boolean' ? value.needsRemeasure : null,
    decision: { ...value },
  });
  appendPluginRecord(session, DECISION_EVENT, payload);
  return true;
}

/** Record `decision` for `session` and return it unchanged. */
function recorded(session, kind, decision) {
  recordDecision(session, kind, decision);
  return decision;
}

/**
 * Noise-aware acceptance decision for one optimization round.
 * candidate: { runtime, peakMemory, metrics }
 * currentBest: { runtime, peakMemory }
 * session: optional DSH session that receives the decision record.
 */
export function decideAcceptance({ candidate, currentBest, gates, noise, config = {}, session } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!candidate || !isFiniteNumber(candidate.runtime) || candidate.runtime <= 0) {
    throw new TypeError('candidate.runtime must be a positive finite number');
  }
  if (!currentBest || !isFiniteNumber(currentBest.runtime) || currentBest.runtime <= 0) {
    throw new TypeError('currentBest.runtime must be a positive finite number');
  }
  if (!noise || !isFiniteNumber(noise.mad)) {
    throw new TypeError('noise must include finite mad');
  }
  const gateResult = checkGates(gates, candidate.metrics || {});
  if (!gateResult.passed) {
    return recorded(session, 'acceptance', {
      accepted: false,
      reason: 'gate-failure',
      failures: gateResult.failures,
      needsRemeasure: false,
    });
  }
  const improvement = currentBest.runtime - candidate.runtime;
  const noiseBand = noise.mad * cfg.noiseMultiplier;
  if (improvement <= 0) {
    return recorded(session, 'acceptance', { accepted: false, reason: 'no-improvement', improvement, needsRemeasure: false });
  }
  if (improvement <= noiseBand) {
    return recorded(session, 'acceptance', {
      accepted: false,
      reason: 'within-noise',
      improvement,
      noiseBand,
      needsRemeasure: improvement * cfg.borderlineNoiseFactor >= noiseBand,
    });
  }
  if (isFiniteNumber(candidate.peakMemory) && isFiniteNumber(currentBest.peakMemory) && currentBest.peakMemory > 0) {
    const memIncrease = (candidate.peakMemory - currentBest.peakMemory) / currentBest.peakMemory;
    if (memIncrease > cfg.memoryIncreaseLimit) {
      return recorded(session, 'acceptance', { accepted: false, reason: 'memory-increase', memIncrease, needsRemeasure: false });
    }
  }
  return recorded(session, 'acceptance', { accepted: true, reason: 'accepted', improvement, noiseBand, needsRemeasure: false });
}

/**
 * Held-out validation judgement.
 * devSpeedup: speedup measured during development.
 * oodSpeedup: speedup on held-out dataset at same thread count.
 * documentedCause: optional string explaining a hardware/scale limit.
 * session: optional DSH session that receives the decision record.
 */
export function judgeHeldOut({ devSpeedup, oodSpeedup, tier = 'ood-large', documentedCause = null, config = {}, session } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!isFiniteNumber(devSpeedup) || devSpeedup <= 0) {
    throw new TypeError('devSpeedup must be a positive finite number');
  }
  if (!isFiniteNumber(oodSpeedup) || oodSpeedup < 0) {
    throw new TypeError('oodSpeedup must be a non-negative finite number');
  }
  if (tier !== 'ood-large' && tier !== 'ood-xlarge') {
    throw new RangeError("tier must be 'ood-large' or 'ood-xlarge'");
  }
  const ratio = oodSpeedup === 0 ? Infinity : devSpeedup / oodSpeedup;
  if (ratio > cfg.oodFailRatio) {
    return recorded(session, 'held-out', { status: 'fail', ratio, reason: 'speedup-loss-exceeds-5x' });
  }
  const warnThreshold = tier === 'ood-large' ? cfg.oodWarnRatioLarge : cfg.oodWarnRatioXLarge;
  if (ratio >= warnThreshold) {
    if (typeof documentedCause === 'string' && documentedCause.trim().length > 0) {
      return recorded(session, 'held-out', { status: 'warn-documented', ratio, reason: 'speedup-loss-with-documented-cause' });
    }
    return recorded(session, 'held-out', { status: 'fail', ratio, reason: 'speedup-loss-without-documented-cause' });
  }
  return recorded(session, 'held-out', { status: 'pass', ratio });
}

/**
 * Threaded speedup plausibility check.
 * oneThreadSpeedup: speedup at 1 thread.
 * nThreadSpeedup: speedup at N threads.
 * session: optional DSH session that receives the decision record.
 */
export function judgeThreadScaling({ oneThreadSpeedup, nThreadSpeedup, threads, config = {}, session } = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!isFiniteNumber(oneThreadSpeedup) || oneThreadSpeedup <= 0) {
    throw new TypeError('oneThreadSpeedup must be a positive finite number');
  }
  if (!isFiniteNumber(nThreadSpeedup) || nThreadSpeedup <= 0) {
    throw new TypeError('nThreadSpeedup must be a positive finite number');
  }
  if (!Number.isInteger(threads) || threads < 1) {
    throw new RangeError('threads must be a positive integer');
  }
  if (nThreadSpeedup < oneThreadSpeedup) {
    return recorded(session, 'thread-scaling', {
      status: 'fail',
      reason: 'threaded-speedup-below-single-thread',
      nThreadSpeedup,
      oneThreadSpeedup,
    });
  }
  const upper = cfg.threadUpperFactor * threads * oneThreadSpeedup;
  if (nThreadSpeedup > upper) {
    return recorded(session, 'thread-scaling', { status: 'fail', reason: 'threaded-speedup-implausibly-high', nThreadSpeedup, upper });
  }
  return recorded(session, 'thread-scaling', { status: 'pass', nThreadSpeedup, upper });
}

/**
 * Stability check across repeated runs.
 */
export function checkStability(runs, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  assertFiniteArray(runs, 'runs');
  if (runs.length < cfg.stabilityRepeats) {
    return { stable: false, reason: 'insufficient-repeats', count: runs.length, required: cfg.stabilityRepeats };
  }
  const noise = estimateNoise(runs);
  const spread = Math.max(...runs) - Math.min(...runs);
  const stable = spread <= Math.max(noise.mad * cfg.noiseMultiplier, noise.median * 0.05);
  return { stable, spread, noise, count: runs.length };
}

/**
 * Repair loop budget tracker.
 */
export function createRepairLoop(budget = DEFAULT_CONFIG.repairBudget) {
  if (!Number.isInteger(budget) || budget < 0) {
    throw new RangeError('budget must be a non-negative integer');
  }
  let used = 0;
  return {
    get remaining() {
      return budget - used;
    },
    get exhausted() {
      return used >= budget;
    },
    attempt() {
      if (used >= budget) return { allowed: false, remaining: 0 };
      used += 1;
      return { allowed: true, remaining: budget - used };
    },
  };
}

// ---------------------------------------------------------------------------
// Host integration
//
// A generated entry can be activated more than once in one isolate (the loader
// may replay a patch, and the check harness boots the profile twice). The
// service and the observation buffer are therefore module-level singletons, and
// registration is guarded: a duplicate `ctx.provide` must never fail activation.
// ---------------------------------------------------------------------------

/** Observation buffer shared by every activation in this process. */
const observations = [];
let observationListenerInstalled = false;

/** The one service object every activation returns (stable identity). */
let serviceSingleton = null;

function buildService(cfg) {
  const service = {
    name: `${PREFIX}.service`,
    estimateNoise,
    deriveGates: (noise) => deriveGates(noise, cfg),
    checkGates,
    decideAcceptance: (args) => decideAcceptance({ ...args, config: cfg }),
    judgeHeldOut: (args) => judgeHeldOut({ ...args, config: cfg }),
    judgeThreadScaling: (args) => judgeThreadScaling({ ...args, config: cfg }),
    checkStability: (runs) => checkStability(runs, cfg),
    createRepairLoop: (budget) => createRepairLoop(budget === undefined ? cfg.repairBudget : budget),
    observations: () => observations.map((entry) => ({ ...entry })),
    config: Object.freeze({ ...cfg }),
  };
  return service;
}

function observe(session, event) {
  if (!event || typeof event.type !== 'string') return;
  if (event.type !== 'step/end' && event.type !== 'turn/end') return;
  observations.push({
    sessionId: session && session.id ? session.id : null,
    type: event.type,
    at: Date.now(),
  });
  while (observations.length > OBSERVATION_LIMIT) observations.shift();
}

function readProvided(ctx, name) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  try {
    return reflect.get(name, false) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Register the service, tolerating an isolate that already holds it.
 *
 * @returns the service to use; identical to the already-registered value when
 *   another activation got there first.
 */
function registerService(ctx, cfg) {
  const service = serviceSingleton ?? (serviceSingleton = buildService({ ...cfg }));
  try {
    ctx.provide(PREFIX, service);
    return service;
  } catch (error) {
    const message = error && typeof error.message === 'string' ? error.message : String(error);
    if (!/has been registered/i.test(message)) throw error;
    // Another fiber of this plugin already provides the service in this
    // isolate. Reuse it instead of failing the whole activation.
    return readProvided(ctx, PREFIX) ?? service;
  }
}

/** Load the host's fixed session SDK and install its plugin-record writer. */
async function loadSessionSdk(ctx) {
  if (!ctx || !ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new Error('autozymeEval requires the host loader to import @deepseek-ai/dsh-session');
  }
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new Error('@deepseek-ai/dsh-session does not expose appendPluginRecord');
  }
  appendPluginRecord = sdk.appendPluginRecord;
  return sdk;
}

export async function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  // Activation is complete only after the host SDK is loaded: no judgement may
  // be accepted before the plugin can commit its audit record.
  await loadSessionSdk(ctx);
  registerService(ctx, cfg);

  if (!observationListenerInstalled) {
    observationListenerInstalled = true;
    ctx.on('session/event', observe);
    // Release the guard when this fiber unloads so a later activation can
    // re-attach the listener instead of silently observing nothing.
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        observationListenerInstalled = false;
      });
    }
  }

  // cordis collects the promise an async apply returns: a promise resolving to
  // anything but a function (or null/undefined) is rejected as an invalid
  // effect, so activation resolves to nothing and publishes the service
  // through ctx.provide instead.
  return undefined;
}