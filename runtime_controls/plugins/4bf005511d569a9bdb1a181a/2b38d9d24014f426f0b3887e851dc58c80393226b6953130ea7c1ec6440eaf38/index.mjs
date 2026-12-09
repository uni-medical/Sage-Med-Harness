// LOCKED: false
// LOCKED: false

export const name = 'maddie-eval-feedback-gate';
export const inject = [];

const PREFIX = 'maddieEvalFeedback';
const POOL_P = 'P';
const POOL_S = 'S';
const DEFAULT_MAX_ACTIONS = 100;
const DEFAULT_SYNTH_TRIGGER_POOL = 50;
const DEFAULT_SYNTH_TRIGGER_REMAINING = 8;
const DEFAULT_MAX_OPTIMIZE_CANDIDATES = 40;
const DEFAULT_MAX_ANALOGS = 5;
const DEFAULT_MANY_FAILURE_THRESHOLD = 3;
const DEFAULT_ANCHOR_KEY = 'vina';

/**
 * The requirement set declared by the MADDIE paper (Table A3): six numeric
 * properties and the Lilly medicinal-chemistry filter. It is used when the
 * install supplies no requirement list, so that a fresh profile can activate
 * the gate without extra configuration. Callers may still override every
 * entry through `config.requirements`.
 */
export const DEFAULT_REQUIREMENTS = Object.freeze([
  Object.freeze({ key: 'vina', kind: 'property', direction: 'max', threshold: -6.53 }),
  Object.freeze({ key: 'qed', kind: 'property', direction: 'min', threshold: 0.36 }),
  Object.freeze({ key: 'sas', kind: 'property', direction: 'max', threshold: 5.35 }),
  Object.freeze({ key: 'mut', kind: 'property', direction: 'max', threshold: 0.51 }),
  Object.freeze({ key: 'ctx', kind: 'property', direction: 'max', threshold: 0.71 }),
  Object.freeze({ key: 'herg', kind: 'property', direction: 'max', threshold: 0.96 }),
  Object.freeze({ key: 'lilly', kind: 'filter' }),
]);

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

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

function assertPositiveInteger(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

/**
 * Normalize a requirement definition list.
 * Each requirement: { key, direction: 'max'|'min', threshold, kind?: 'property'|'filter' }
 *   direction 'max' means value must be <= threshold (e.g. hERG < 0.96)
 *   direction 'min' means value must be >= threshold (e.g. QED > 0.36)
 *   kind 'filter' means the value is boolean and must equal true.
 */
export function normalizeRequirements(requirements) {
  if (!Array.isArray(requirements) || requirements.length === 0) {
    throw new TypeError('requirements must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (const raw of requirements) {
    if (!isPlainObject(raw)) {
      throw new TypeError('each requirement must be an object');
    }
    const key = assertNonEmptyString(raw.key, 'requirement.key');
    if (seen.has(key)) {
      throw new TypeError(`duplicate requirement key: ${key}`);
    }
    seen.add(key);
    const kind = raw.kind === undefined ? 'property' : raw.kind;
    if (kind !== 'property' && kind !== 'filter') {
      throw new TypeError(`requirement.kind must be 'property' or 'filter' for ${key}`);
    }
    if (kind === 'filter') {
      out.push({ key, kind, direction: 'min', threshold: true });
      continue;
    }
    const direction = raw.direction;
    if (direction !== 'max' && direction !== 'min') {
      throw new TypeError(`requirement.direction must be 'max' or 'min' for ${key}`);
    }
    const threshold = assertFiniteNumber(raw.threshold, `requirement.threshold for ${key}`);
    out.push({ key, kind, direction, threshold });
  }
  return out;
}

/**
 * Evaluate a single molecule record against normalized requirements.
 * Returns { passes, failures: [{key, value, threshold, direction, kind}], values }
 */
export function evaluateMolecule(molecule, requirements) {
  if (!isPlainObject(molecule)) {
    throw new TypeError('molecule must be an object');
  }
  const id = assertNonEmptyString(molecule.id, 'molecule.id');
  const values = isPlainObject(molecule.values) ? molecule.values : {};
  const failures = [];
  for (const req of requirements) {
    const value = values[req.key];
    if (req.kind === 'filter') {
      if (value !== true) {
        failures.push({ key: req.key, value: value === undefined ? null : value, threshold: true, direction: 'min', kind: 'filter' });
      }
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      failures.push({ key: req.key, value: value === undefined ? null : value, threshold: req.threshold, direction: req.direction, kind: 'property', missing: true });
      continue;
    }
    const ok = req.direction === 'max' ? value <= req.threshold : value >= req.threshold;
    if (!ok) {
      failures.push({ key: req.key, value, threshold: req.threshold, direction: req.direction, kind: 'property' });
    }
  }
  return { id, passes: failures.length === 0, failures, values };
}

/**
 * Count how many molecules fail each requirement key.
 * Returns array sorted by count desc then key asc.
 */
export function countFailureModes(evaluations) {
  if (!Array.isArray(evaluations)) {
    throw new TypeError('evaluations must be an array');
  }
  const counts = new Map();
  for (const ev of evaluations) {
    if (!isPlainObject(ev) || !Array.isArray(ev.failures)) {
      throw new TypeError('each evaluation must have a failures array');
    }
    for (const f of ev.failures) {
      const key = assertNonEmptyString(f.key, 'failure.key');
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => (b.count - a.count) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Build directional optimization objectives from failure modes.
 * Only property requirements are optimizable; filters are excluded.
 */
export function buildOptimizationObjectives(failureModes, requirements, maxObjectives = 3) {
  if (!Array.isArray(failureModes)) {
    throw new TypeError('failureModes must be an array');
  }
  assertNonNegativeInteger(maxObjectives, 'maxObjectives');
  const byKey = new Map(requirements.map((r) => [r.key, r]));
  const objectives = [];
  for (const mode of failureModes) {
    if (objectives.length >= maxObjectives) break;
    const req = byKey.get(mode.key);
    if (!req || req.kind === 'filter') continue;
    const verb = req.direction === 'max' ? 'decrease' : 'increase';
    objectives.push({ key: req.key, verb, target: req.threshold, direction: req.direction });
  }
  return objectives;
}

/**
 * Select the molecules to send to the optimizer: those that pass the anchor
 * requirement (when an anchor is declared, typically docking) but fail one or
 * more other optimizable properties, without being many-failure molecules.
 * Passing the anchor is a hard precondition, so the result is always a subset
 * of the near-miss bucket produced by classifyBatch. Filters are never
 * optimizable, so a molecule that only fails a filter is not a candidate.
 * Sorted by fewest failures then by anchor value.
 *
 * `anchorKey` may be null when the campaign declares no anchor requirement.
 */
export function selectOptimizationCandidates(
  evaluations,
  anchorKey = null,
  limit = DEFAULT_MAX_OPTIMIZE_CANDIDATES,
  manyFailureThreshold = DEFAULT_MANY_FAILURE_THRESHOLD,
) {
  if (!Array.isArray(evaluations)) {
    throw new TypeError('evaluations must be an array');
  }
  if (anchorKey === undefined) anchorKey = null;
  if (anchorKey !== null) assertNonEmptyString(anchorKey, 'anchorKey');
  assertNonNegativeInteger(limit, 'limit');
  assertNonNegativeInteger(manyFailureThreshold, 'manyFailureThreshold');
  const eligible = [];
  for (const ev of evaluations) {
    if (!isPlainObject(ev) || !Array.isArray(ev.failures)) {
      throw new TypeError('each evaluation must have a failures array');
    }
    if (ev.passes) continue;
    if (anchorKey !== null && ev.failures.some((f) => f.key === anchorKey)) continue;
    const nonAnchorFailures = anchorKey === null ? ev.failures.slice() : ev.failures.filter((f) => f.key !== anchorKey);
    if (nonAnchorFailures.length === 0) continue;
    if (nonAnchorFailures.length >= manyFailureThreshold) continue;
    if (!nonAnchorFailures.some((f) => f.kind === 'property')) continue;
    const anchorValue = anchorKey !== null && isPlainObject(ev.values) && typeof ev.values[anchorKey] === 'number'
      ? ev.values[anchorKey]
      : Number.POSITIVE_INFINITY;
    eligible.push({ id: ev.id, failureCount: nonAnchorFailures.length, anchorValue });
  }
  eligible.sort((a, b) => (a.failureCount - b.failureCount) || (a.anchorValue - b.anchorValue) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return eligible.slice(0, limit).map((e) => e.id);
}

/**
 * Decide the next routing action given campaign state.
 * Returns { action, reason, ...payload }
 */
export function decideNextAction(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  };
  const targetCount = assertNonNegativeInteger(state.targetCount, 'state.targetCount');
  const actionsRemaining = assertNonNegativeInteger(state.actionsRemaining, 'state.actionsRemaining');
  const poolP = Array.isArray(state.poolP) ? state.poolP : [];
  const poolS = Array.isArray(state.poolS) ? state.poolS : [];
  const synthTriggerPool = state.synthTriggerPool === undefined ? DEFAULT_SYNTH_TRIGGER_POOL : assertNonNegativeInteger(state.synthTriggerPool, 'state.synthTriggerPool');
  const synthTriggerRemaining = state.synthTriggerRemaining === undefined ? DEFAULT_SYNTH_TRIGGER_REMAINING : assertNonNegativeInteger(state.synthTriggerRemaining, 'state.synthTriggerRemaining');

  if (poolS.length >= targetCount) {
    return { action: 'finish', reason: 'satisfied-pool-reached-target', poolS: poolS.length, targetCount };
  }
  if (actionsRemaining <= 0) {
    return { action: 'finish', reason: 'budget-exhausted', poolS: poolS.length, targetCount };
  }
  const gap = targetCount - poolS.length;
  const unsynthesizedP = poolP.filter((id) => !poolS.includes(id));
  if (unsynthesizedP.length >= gap || unsynthesizedP.length >= synthTriggerPool || actionsRemaining < synthTriggerRemaining) {
    return { action: 'synthesize', reason: 'synthesis-trigger', candidates: unsynthesizedP.slice(), gap };
  }
  if (Array.isArray(state.optimizationCandidates) && state.optimizationCandidates.length > 0) {
    return { action: 'optimize', reason: 'exploit-near-misses', candidates: state.optimizationCandidates.slice() };
  }
  return { action: 'generate', reason: 'explore-new-scaffolds', gap };
}

/**
 * Classify a batch of evaluations into routing buckets.
 */
export function classifyBatch(evaluations, options = {}) {
  if (!Array.isArray(evaluations)) {
    throw new TypeError('evaluations must be an array');
  }
  const anchorKey = options.anchorKey === undefined || options.anchorKey === null
    ? null
    : assertNonEmptyString(options.anchorKey, 'options.anchorKey');
  const manyFailureThreshold = options.manyFailureThreshold === undefined ? DEFAULT_MANY_FAILURE_THRESHOLD : assertPositiveInteger(options.manyFailureThreshold, 'options.manyFailureThreshold');
  const passed = [];
  const nearMiss = [];
  const manyFailures = [];
  for (const ev of evaluations) {
    if (!isPlainObject(ev) || !Array.isArray(ev.failures)) {
      throw new TypeError('each evaluation must have a failures array');
    }
    if (ev.passes) {
      passed.push(ev.id);
      continue;
    }
    const failsAnchor = anchorKey !== null && ev.failures.some((f) => f.key === anchorKey);
    const nonAnchor = anchorKey === null ? ev.failures.length : ev.failures.filter((f) => f.key !== anchorKey).length;
    if (!failsAnchor && nonAnchor > 0 && nonAnchor < manyFailureThreshold) {
      nearMiss.push(ev.id);
    } else {
      manyFailures.push(ev.id);
    }
  }
  return { passed, nearMiss, manyFailures };
}

/**
 * Admit synthesizability verdicts into the S pool.
 * verdicts: [{ id, decision: 'yes'|'no', analogs?: string[] }]
 * Returns { admitted: string[], analogsToEvaluate: string[], rejected: string[] }
 */
export function applySynthesisVerdicts(verdicts, poolP, poolS, maxAnalogs = DEFAULT_MAX_ANALOGS) {
  if (!Array.isArray(verdicts)) {
    throw new TypeError('verdicts must be an array');
  }
  if (!Array.isArray(poolP)) {
    throw new TypeError('poolP must be an array');
  }
  if (!Array.isArray(poolS)) {
    throw new TypeError('poolS must be an array');
  }
  assertNonNegativeInteger(maxAnalogs, 'maxAnalogs');
  const pSet = new Set(poolP);
  const sSet = new Set(poolS);
  const admitted = [];
  const analogsToEvaluate = [];
  const rejected = [];
  for (const v of verdicts) {
    if (!isPlainObject(v)) {
      throw new TypeError('each verdict must be an object');
    }
    const id = assertNonEmptyString(v.id, 'verdict.id');
    if (v.decision !== 'yes' && v.decision !== 'no') {
      throw new TypeError(`verdict.decision must be 'yes' or 'no' for ${id}`);
    }
    if (!pSet.has(id)) {
      rejected.push(id);
      continue;
    }
    if (v.decision === 'yes') {
      if (!sSet.has(id)) {
        sSet.add(id);
        admitted.push(id);
      }
      continue;
    }
    const analogs = Array.isArray(v.analogs) ? v.analogs : [];
    let taken = 0;
    for (const a of analogs) {
      if (taken >= maxAnalogs) break;
      if (typeof a !== 'string' || a.trim() === '') continue;
      if (pSet.has(a) || sSet.has(a)) continue;
      analogsToEvaluate.push(a);
      taken += 1;
    }
  }
  return { admitted, analogsToEvaluate, rejected };
}

/**
 * Create the campaign evaluation service.
 */
export function createEvaluationService(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }
  const requirements = normalizeRequirements(
    config.requirements === undefined ? DEFAULT_REQUIREMENTS : config.requirements,
  );
  const targetCount = config.targetCount === undefined ? 100 : assertPositiveInteger(config.targetCount, 'config.targetCount');
  const maxActions = config.maxActions === undefined ? DEFAULT_MAX_ACTIONS : assertPositiveInteger(config.maxActions, 'config.maxActions');
  const anchorKey = config.anchorKey === undefined
    ? (requirements.some((req) => req.key === DEFAULT_ANCHOR_KEY) ? DEFAULT_ANCHOR_KEY : null)
    : config.anchorKey === null
      ? null
      : assertNonEmptyString(config.anchorKey, 'config.anchorKey');
  const synthTriggerPool = config.synthTriggerPool === undefined ? DEFAULT_SYNTH_TRIGGER_POOL : assertNonNegativeInteger(config.synthTriggerPool, 'config.synthTriggerPool');
  const synthTriggerRemaining = config.synthTriggerRemaining === undefined ? DEFAULT_SYNTH_TRIGGER_REMAINING : assertNonNegativeInteger(config.synthTriggerRemaining, 'config.synthTriggerRemaining');
  const maxOptimizeCandidates = config.maxOptimizeCandidates === undefined ? DEFAULT_MAX_OPTIMIZE_CANDIDATES : assertNonNegativeInteger(config.maxOptimizeCandidates, 'config.maxOptimizeCandidates');
  const maxAnalogs = config.maxAnalogs === undefined ? DEFAULT_MAX_ANALOGS : assertNonNegativeInteger(config.maxAnalogs, 'config.maxAnalogs');
  const manyFailureThreshold = config.manyFailureThreshold === undefined ? DEFAULT_MANY_FAILURE_THRESHOLD : assertPositiveInteger(config.manyFailureThreshold, 'config.manyFailureThreshold');

  const poolP = [];
  const poolS = [];
  const seen = new Set();
  const history = [];
  let actionsUsed = 0;
  let finished = false;
  let finishReason = null;

  function remaining() {
    return Math.max(0, maxActions - actionsUsed);
  }

  function record(kind, payload) {
    history.push({ seq: history.length, kind, payload });
  }

  function submitBatch(molecules) {
    if (finished) {
      throw new Error('campaign already finished');
    }
    if (!Array.isArray(molecules) || molecules.length === 0) {
      throw new TypeError('molecules must be a non-empty array');
    }
    if (remaining() <= 0) {
      throw new Error('no actions remaining');
    }
    // Validate and evaluate before charging the budget or mutating the pools,
    // so a malformed batch cannot consume an action or leave partial state.
    const evaluations = molecules.map((m) => evaluateMolecule(m, requirements));
    actionsUsed += 1;
    for (const ev of evaluations) {
      if (ev.passes && !seen.has(ev.id)) {
        seen.add(ev.id);
        poolP.push(ev.id);
      }
    }
    const buckets = classifyBatch(evaluations, { anchorKey, manyFailureThreshold });
    const failureModes = countFailureModes(evaluations);
    const objectives = buildOptimizationObjectives(failureModes, requirements, 3);
    const optimizationCandidates = selectOptimizationCandidates(
      evaluations,
      anchorKey,
      maxOptimizeCandidates,
      manyFailureThreshold,
    );
    const decision = decideNextAction({
      targetCount,
      actionsRemaining: remaining(),
      poolP,
      poolS,
      synthTriggerPool,
      synthTriggerRemaining,
      optimizationCandidates,
    });
    const result = {
      evaluations,
      buckets,
      failureModes,
      objectives,
      optimizationCandidates,
      decision,
      poolP: poolP.slice(),
      poolS: poolS.slice(),
      actionsRemaining: remaining(),
    };
    record('batch', { count: molecules.length, passed: buckets.passed.length, decision: decision.action });
    if (decision.action === 'finish') {
      finished = true;
      finishReason = decision.reason;
    }
    return result;
  }

  function submitSynthesisVerdicts(verdicts) {
    if (finished) {
      throw new Error('campaign already finished');
    }
    if (remaining() <= 0) {
      throw new Error('no actions remaining');
    }
    // Validate the verdict payload before charging the budget, so a rejected
    // payload cannot consume an action.
    const applied = applySynthesisVerdicts(verdicts, poolP, poolS, maxAnalogs);
    actionsUsed += 1;
    for (const id of applied.admitted) {
      if (!poolS.includes(id)) poolS.push(id);
    }
    const decision = decideNextAction({
      targetCount,
      actionsRemaining: remaining(),
      poolP,
      poolS,
      synthTriggerPool,
      synthTriggerRemaining,
      optimizationCandidates: [],
    });
    const result = {
      admitted: applied.admitted,
      analogsToEvaluate: applied.analogsToEvaluate,
      rejected: applied.rejected,
      decision,
      poolP: poolP.slice(),
      poolS: poolS.slice(),
      actionsRemaining: remaining(),
    };
    record('synthesis', { admitted: applied.admitted.length, analogs: applied.analogsToEvaluate.length, decision: decision.action });
    if (decision.action === 'finish') {
      finished = true;
      finishReason = decision.reason;
    }
    return result;
  }

  function finalReport() {
    return {
      finished,
      finishReason,
      targetCount,
      poolP: poolP.slice(),
      poolS: poolS.slice(),
      actionsUsed,
      actionsRemaining: remaining(),
      history: history.slice(),
    };
  }

  return {
    requirements: requirements.map((req) => ({ ...req })),
    targetCount,
    maxActions,
    anchorKey,
    submitBatch,
    submitSynthesisVerdicts,
    finalReport,
    get poolP() { return poolP.slice(); },
    get poolS() { return poolS.slice(); },
    get actionsUsed() { return actionsUsed; },
    get actionsRemaining() { return remaining(); },
    get finished() { return finished; },
    get finishReason() { return finishReason; },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const service = createEvaluationService(config === null ? {} : config);
  const serviceName = `${PREFIX}Service`;
  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      const type = event.type;
      if (type === 'step/end' || type === 'turn/end') {
        service.__lastEvent = { type, sessionId: session && session.id ? session.id : null, seq: event.seq };
      }
    });
  }
  return service;
}

export default { name, inject, apply };
