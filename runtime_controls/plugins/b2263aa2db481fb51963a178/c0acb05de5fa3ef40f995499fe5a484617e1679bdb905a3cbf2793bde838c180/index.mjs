// LOCKED: false
// LOCKED: false
// pharmagent-round-orchestrator — DSH orchestration extension (role: orchestration)
// Implements the round-based external-state search loop described in PharmAgent
// (Algorithm 1 / Sec. 3.2-3.5) as a deterministic, testable orchestration service.
// It does NOT replace the native AgentFactory; it registers an orchestration service
// and a prompt context section so the host agent can drive the loop.
//
// Adapted from the paper: the paper binds SMILES/RDKit/ADMET-AI and a hosted LLM.
// Here the generator/evaluator/reviewer are injected async callbacks, and the
// constraint/objective math is pure. This is NOT a reproduction of the full paper.

export const name = 'pharmagent-round-orchestrator';

export const inject = ['systemPrompt'];

// ---------------------------------------------------------------------------
// Pure math helpers (exported for independent node:test assertions)
// ---------------------------------------------------------------------------

/**
 * Normalize a raw property value into a signed violation.
 * Upper bound (direction 'max'): violation = max(0, (value - threshold)/scale)
 * Lower bound (direction 'min'): violation = max(0, (threshold - value)/scale)
 * Returns 0 when satisfied.
 */
export function normalizedViolation(value, threshold, direction, scale) {
  if (!Number.isFinite(value) || !Number.isFinite(threshold)) {
    throw new TypeError('normalizedViolation: value and threshold must be finite numbers');
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new RangeError('normalizedViolation: scale must be a positive finite number');
  }
  if (direction !== 'max' && direction !== 'min') {
    throw new TypeError("normalizedViolation: direction must be 'max' or 'min'");
  }
  const raw = direction === 'max' ? value - threshold : threshold - value;
  return raw > 0 ? raw / scale : 0;
}

/**
 * Signed margin: positive means satisfied, negative means violated.
 * For 'max' bound: margin = threshold - value. For 'min' bound: margin = value - threshold.
 */
export function signedMargin(value, threshold, direction) {
  if (!Number.isFinite(value) || !Number.isFinite(threshold)) {
    throw new TypeError('signedMargin: value and threshold must be finite numbers');
  }
  if (direction !== 'max' && direction !== 'min') {
    throw new TypeError("signedMargin: direction must be 'max' or 'min'");
  }
  return direction === 'max' ? threshold - value : value - threshold;
}

/**
 * Stable recorded delta: property scores are decimal measurements, so raw
 * IEEE-754 subtraction can record -0.04999999999999999 for 0.3 - 0.35.
 * Archive transitions record the delta at 1e-12 precision so replayed reports
 * stay byte-stable and equal to the decimal difference they describe.
 */
export function stableDelta(value) {
  if (!Number.isFinite(value)) {
    throw new TypeError('stableDelta: value must be a finite number');
  }
  const rounded = Math.round(value * 1e12) / 1e12;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Lagrangian objective (Eq. 3):
 *   L(x) = f(x) - sum_i lambda_i * v_i(x) - (rho/2) * sum_i v_i(x)^2
 * over the active constraint set. Empty active set recovers f(x).
 * `violations` is a map constraintName -> normalized violation (>=0).
 */
export function lagrangianObjective(targetScore, violations, multipliers, rho, activeSet) {
  if (!Number.isFinite(targetScore)) {
    throw new TypeError('lagrangianObjective: targetScore must be finite');
  }
  if (!Number.isFinite(rho) || rho < 0) {
    throw new RangeError('lagrangianObjective: rho must be a non-negative finite number');
  }
  const active = Array.isArray(activeSet) ? activeSet : [];
  let linear = 0;
  let quadratic = 0;
  for (const key of active) {
    const v = violations[key];
    if (v === undefined) continue;
    if (!Number.isFinite(v) || v < 0) {
      throw new RangeError(`lagrangianObjective: violation for ${key} must be a non-negative finite number`);
    }
    const lam = multipliers[key] ?? 0;
    if (!Number.isFinite(lam) || lam < 0) {
      throw new RangeError(`lagrangianObjective: multiplier for ${key} must be a non-negative finite number`);
    }
    linear += lam * v;
    quadratic += v * v;
  }
  return targetScore - linear - (rho / 2) * quadratic;
}

/**
 * Acceptance rule (Eq. 4): accept candidate iff its current-objective value
 * strictly exceeds the incumbent's, both scored under the same active set,
 * multipliers and rho. Returns the accepted state object.
 */
export function acceptCandidate(incumbent, candidate, activeSet, multipliers, rho) {
  if (!incumbent || !candidate) {
    throw new TypeError('acceptCandidate: incumbent and candidate are required');
  }
  const incScore = lagrangianObjective(
    incumbent.targetScore, incumbent.violations, multipliers, rho, activeSet,
  );
  const candScore = lagrangianObjective(
    candidate.targetScore, candidate.violations, multipliers, rho, activeSet,
  );
  const accepted = candScore > incScore;
  return {
    accepted,
    state: accepted ? candidate : incumbent,
    incumbentObjective: incScore,
    candidateObjective: candScore,
  };
}

/**
 * Multiplier + penalty update (Eq. 5), applied to the accepted state.
 *   lambda_i <- lambda_i + rho * v_i(accepted)   for i in active set
 *   rho      <- min(gamma * rho, rhoMax) if total violation > 0 else rho
 * Inactive multipliers unchanged. Returns new {multipliers, rho, totalViolation}.
 */
export function updateMultipliers(multipliers, rho, acceptedState, activeSet, gamma, rhoMax) {
  if (!Number.isFinite(rho) || rho <= 0) {
    throw new RangeError('updateMultipliers: rho must be a positive finite number');
  }
  if (!Number.isFinite(gamma) || gamma < 1) {
    throw new RangeError('updateMultipliers: gamma must be a finite number >= 1');
  }
  if (!Number.isFinite(rhoMax) || rhoMax < rho) {
    throw new RangeError('updateMultipliers: rhoMax must be finite and >= rho');
  }
  const active = Array.isArray(activeSet) ? activeSet : [];
  const next = { ...multipliers };
  let totalViolation = 0;
  for (const key of active) {
    const v = acceptedState.violations[key] ?? 0;
    if (!Number.isFinite(v) || v < 0) {
      throw new RangeError(`updateMultipliers: violation for ${key} must be non-negative finite`);
    }
    totalViolation += v;
    next[key] = (next[key] ?? 0) + rho * v;
  }
  const nextRho = totalViolation > 0 ? Math.min(gamma * rho, rhoMax) : rho;
  return { multipliers: next, rho: nextRho, totalViolation };
}

/**
 * Curriculum: fixed round boundaries decide the active constraint set.
 * phase1End / phase2End are round indices; phase 1 = [0, phase1End),
 * phase 2 = [phase1End, phase2End), phase 3 = [phase2End, inf).
 * `schedule` maps phase -> array of constraint names.
 */
export function activeConstraintsForRound(round, schedule) {
  if (!Number.isInteger(round) || round < 0) {
    throw new RangeError('activeConstraintsForRound: round must be a non-negative integer');
  }
  if (!schedule || !Number.isInteger(schedule.phase1End) || !Number.isInteger(schedule.phase2End)) {
    throw new TypeError('activeConstraintsForRound: schedule.phase1End/phase2End must be integers');
  }
  if (schedule.phase1End < 0 || schedule.phase2End < schedule.phase1End) {
    throw new RangeError('activeConstraintsForRound: require 0 <= phase1End <= phase2End');
  }
  if (round < schedule.phase1End) return [...(schedule.phase1 ?? [])];
  if (round < schedule.phase2End) return [...(schedule.phase2 ?? [])];
  return [...(schedule.phase3 ?? [])];
}

/**
 * Deterministic structural-similarity proxy for Chemical-CER retrieval.
 * The paper uses Morgan fingerprints (radius 2, 2048 bits) + L2 distance.
 * Without RDKit we accept a caller-supplied fixed-length numeric feature vector
 * per molecule and compute L2 distance. This is a faithful *interface* to the
 * retrieval step, not a chemistry reimplementation.
 */
export function l2Distance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('l2Distance: both arguments must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('l2Distance: vectors must have equal length');
  }
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    if (!Number.isFinite(d)) {
      throw new TypeError('l2Distance: vector entries must be finite numbers');
    }
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/**
 * Retrieve up to k eligible transitions by source-structure proximity (Eq. 6).
 * `archive` entries: { sourceFeatures, targetFeatures, deltaTarget, deltaCombined, eligible }
 * `queryFeatures` is the incumbent's feature vector. Stable sort by ascending distance.
 */
export function retrieveExperiences(archive, queryFeatures, k) {
  if (!Array.isArray(archive)) {
    throw new TypeError('retrieveExperiences: archive must be an array');
  }
  if (!Number.isInteger(k) || k < 0) {
    throw new RangeError('retrieveExperiences: k must be a non-negative integer');
  }
  const eligible = archive.filter((e) => e && e.eligible === true);
  const scored = eligible.map((e, idx) => ({
    entry: e,
    distance: l2Distance(queryFeatures, e.sourceFeatures),
    idx,
  }));
  scored.sort((x, y) => (x.distance - y.distance) || (x.idx - y.idx));
  return scored.slice(0, k).map((s) => s.entry);
}

/**
 * Bounded recovery context: after `stagnationTrigger` consecutive non-improving
 * rounds within a phase, expose up to `maxAnchors` infeasible Pareto anchors.
 * Anchors are observations that strictly outperform the best feasible target
 * score; we pick highest-target and lowest-total-violation representatives.
 */
export function selectRecoveryAnchors(observations, bestFeasibleTarget, maxAnchors) {
  if (!Array.isArray(observations)) {
    throw new TypeError('selectRecoveryAnchors: observations must be an array');
  }
  if (!Number.isInteger(maxAnchors) || maxAnchors < 0) {
    throw new RangeError('selectRecoveryAnchors: maxAnchors must be a non-negative integer');
  }
  const candidates = observations.filter(
    (o) => o && !o.feasible && Number.isFinite(o.targetScore) && o.targetScore > bestFeasibleTarget,
  );
  if (candidates.length === 0 || maxAnchors === 0) return [];
  const byTarget = [...candidates].sort((a, b) => b.targetScore - a.targetScore);
  const byViolation = [...candidates].sort((a, b) => a.totalViolation - b.totalViolation);
  const picked = [];
  for (const o of [byTarget[0], byViolation[0]]) {
    if (o && !picked.includes(o)) picked.push(o);
    if (picked.length >= maxAnchors) break;
  }
  return picked.slice(0, maxAnchors);
}

/**
 * FIFO archive eviction at capacity (Appendix G).
 */
export function pushArchive(archive, entry, capacity) {
  if (!Array.isArray(archive)) {
    throw new TypeError('pushArchive: archive must be an array');
  }
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError('pushArchive: capacity must be a positive integer');
  }
  const next = archive.concat([entry]);
  while (next.length > capacity) next.shift();
  return next;
}

// ---------------------------------------------------------------------------
// Round loop (Algorithm 1) — pure orchestration over injected async callbacks
// ---------------------------------------------------------------------------

/**
 * Run the round-based external-state search loop.
 *
 * `deps` (all required, injected by the host):
 *   generate({round, incumbent, activeSet, experiences, feedback, anchors, repair})
 *       -> Promise<Array<{id, features, targetScore, violations, feasible}>>
 *   evaluate(candidates) -> Promise<Array<{id, features, targetScore, violations, feasible}>>
 *   review({round, incumbent, accepted, activeSet, multipliers}) -> Promise<object>
 *   isNovel(candidate, seenIds) -> boolean
 *   isValid(candidate) -> boolean
 *
 * `config`:
 *   budget, maxRounds, maxCandidatesPerRequest, schedule, rho0, gamma, rhoMax,
 *   retrievalK, archiveCapacity, stagnationTrigger, maxAnchors
 *
 * Returns { evaluations, acceptedTrajectory, dualHistory, archive, rounds }.
 */
export async function runSearchLoop(deps, config, seedPool) {
  if (!deps || typeof deps.generate !== 'function' || typeof deps.evaluate !== 'function'
      || typeof deps.review !== 'function' || typeof deps.isNovel !== 'function'
      || typeof deps.isValid !== 'function') {
    throw new TypeError('runSearchLoop: deps must provide generate/evaluate/review/isNovel/isValid');
  }
  if (!config || !Number.isInteger(config.budget) || config.budget <= 0) {
    throw new RangeError('runSearchLoop: config.budget must be a positive integer');
  }
  if (!Number.isInteger(config.maxRounds) || config.maxRounds < 0) {
    throw new RangeError('runSearchLoop: config.maxRounds must be a non-negative integer');
  }
  if (!Array.isArray(seedPool) || seedPool.length === 0) {
    throw new RangeError('runSearchLoop: seedPool must be a non-empty array');
  }

  const maxCand = config.maxCandidatesPerRequest ?? 5;
  const rho0 = config.rho0 ?? 1;
  const gamma = config.gamma ?? 1.5;
  const rhoMax = config.rhoMax ?? 100;
  const retrievalK = config.retrievalK ?? 5;
  const archiveCapacity = config.archiveCapacity ?? 1000;
  const stagnationTrigger = config.stagnationTrigger ?? 5;
  const maxAnchors = config.maxAnchors ?? 2;

  // 1. Score seed pool within budget; initialize incumbent, seen set, spent calls.
  const seedEvaluated = await deps.evaluate(seedPool.slice(0, config.budget));
  const evaluations = [...seedEvaluated];
  const seenIds = new Set(seedEvaluated.map((m) => m.id));
  let spent = seedEvaluated.length;
  let incumbent = seedEvaluated.reduce(
    (best, m) => (best === null || m.targetScore > best.targetScore ? m : best),
    null,
  );
  if (incumbent === null) {
    throw new Error('runSearchLoop: seed evaluation produced no molecules');
  }

  let multipliers = {};
  let rho = rho0;
  let archive = [];
  let feedback = null;
  let anchors = [];
  let nonImproving = 0;
  let lastPhase = -1;
  const acceptedTrajectory = [];
  const dualHistory = [];
  let rounds = 0;

  for (let t = 0; t < config.maxRounds && spent < config.budget; t += 1) {
    rounds = t + 1;
    // 3. Set active constraints; on expansion reset rho, retain multipliers.
    const activeSet = activeConstraintsForRound(t, config.schedule);
    const phase = t < config.schedule.phase1End ? 1
      : t < config.schedule.phase2End ? 2 : 3;
    if (phase !== lastPhase) {
      if (lastPhase !== -1) rho = rho0;
      lastPhase = phase;
    }

    // 4. Retrieve eligible transitions; assemble context.
    const experiences = retrieveExperiences(archive, incumbent.features, retrievalK);

    // 5. Generate at most maxCand candidates.
    let proposals = await deps.generate({
      round: t, incumbent, activeSet, experiences, feedback, anchors, repair: false,
    });
    proposals = (proposals ?? []).slice(0, maxCand);

    // 6. Verify validity and global novelty; one repair request if empty.
    let valid = proposals.filter((c) => deps.isValid(c) && deps.isNovel(c, seenIds));
    if (valid.length === 0) {
      let repaired = await deps.generate({
        round: t, incumbent, activeSet, experiences, feedback, anchors, repair: true,
      });
      repaired = (repaired ?? []).slice(0, maxCand);
      valid = repaired.filter((c) => deps.isValid(c) && deps.isNovel(c, seenIds));
    }
    if (valid.length === 0) {
      // Retain context and continue; empty rounds skip updates.
      dualHistory.push({ round: t, rho, multipliers: { ...multipliers }, skipped: true });
      continue;
    }

    // 7. Evaluate novel candidates within remaining budget.
    const remaining = config.budget - spent;
    const toEval = valid.slice(0, remaining);
    const scored = await deps.evaluate(toEval);
    for (const m of scored) seenIds.add(m.id);
    evaluations.push(...scored);
    spent += scored.length;
    if (scored.length === 0) {
      dualHistory.push({ round: t, rho, multipliers: { ...multipliers }, skipped: true });
      continue;
    }

    // Round-best candidate by current objective.
    const roundBest = scored.reduce((best, m) => {
      const s = lagrangianObjective(m.targetScore, m.violations, multipliers, rho, activeSet);
      const b = lagrangianObjective(best.targetScore, best.violations, multipliers, rho, activeSet);
      return s > b ? m : best;
    }, scored[0]);

    // 8. Accept by Eq. 4; invoke Reviewer on scored outcomes and accepted state.
    const decision = acceptCandidate(incumbent, roundBest, activeSet, multipliers, rho);
    const accepted = decision.state;
    feedback = await deps.review({
      round: t, incumbent, accepted, activeSet, multipliers: { ...multipliers },
    });

    // 9. Update multipliers from accepted state by Eq. 5.
    const upd = updateMultipliers(multipliers, rho, accepted, activeSet, gamma, rhoMax);
    multipliers = upd.multipliers;
    rho = upd.rho;

    // 10. Record evaluated transition (incumbent -> round-best); update replay.
    const deltaTarget = stableDelta(roundBest.targetScore - incumbent.targetScore);
    const deltaCombined = stableDelta(lagrangianObjective(
      roundBest.targetScore, roundBest.violations, multipliers, rho, activeSet,
    ) - lagrangianObjective(
      incumbent.targetScore, incumbent.violations, multipliers, rho, activeSet,
    ));
    const transition = {
      sourceFeatures: incumbent.features,
      targetFeatures: roundBest.features,
      deltaTarget,
      deltaCombined,
      eligible: deltaTarget > 0 || deltaCombined > 0,
    };
    archive = pushArchive(archive, transition, archiveCapacity);

    // Bounded recovery context.
    if (decision.accepted) {
      nonImproving = 0;
      anchors = [];
    } else {
      nonImproving += 1;
      if (nonImproving >= stagnationTrigger) {
        const bestFeasible = evaluations
          .filter((m) => m.feasible)
          .reduce((b, m) => (b === null || m.targetScore > b ? m.targetScore : b), -Infinity);
        anchors = selectRecoveryAnchors(evaluations, bestFeasible, maxAnchors);
      }
    }

    acceptedTrajectory.push({
      round: t, accepted: decision.accepted, state: accepted, activeSet: [...activeSet],
    });
    dualHistory.push({
      round: t, rho, multipliers: { ...multipliers }, totalViolation: upd.totalViolation,
    });

    // 11. Set incumbent for next round.
    incumbent = accepted;
  }

  return { evaluations, acceptedTrajectory, dualHistory, archive, rounds };
}

// ---------------------------------------------------------------------------
// DSH plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('apply: ctx.provide is required');
  }
  const service = {
    name,
    runSearchLoop,
    // pure helpers exposed for host-side use and inspection
    normalizedViolation,
    signedMargin,
    lagrangianObjective,
    acceptCandidate,
    updateMultipliers,
    activeConstraintsForRound,
    retrieveExperiences,
    selectRecoveryAnchors,
    pushArchive,
    l2Distance,
    config: { ...config },
  };
  ctx.provide('pharmagentRoundOrchestrator', service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: 'pharmagent-round-orchestrator/state',
      order: 50,
      text: () => {
        const c = service.config;
        return [
          'Round-based external-state search is available via the',
          'pharmagentRoundOrchestrator service. It maintains incumbent, active',
          'constraint set, Lagrange multipliers, penalty rho, replay archive and',
          'reviewer feedback across rounds. Use it for budgeted, constraint-aware',
          'iterative optimization; it does not call models itself.',
          `Defaults: rho0=${c.rho0 ?? 1}, gamma=${c.gamma ?? 1.5}, rhoMax=${c.rhoMax ?? 100},`,
          `retrievalK=${c.retrievalK ?? 5}, archiveCapacity=${c.archiveCapacity ?? 1000}.`,
        ].join(' ');
      },
    });
  }

  return service;
}
