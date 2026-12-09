// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'autozyme-orchestrator';
export const inject = ['agents', 'tools', 'systemPrompt'];

const PREFIX = 'autozymeOrchestrator';

const PHASES = Object.freeze([
  'setup',
  'benchmark-init',
  'audit-pre',
  'optimize',
  'audit-post',
  'validate',
  'package-preflight',
  'attest',
  'done',
]);

const PHASE_INDEX = Object.freeze(
  PHASES.reduce((acc, p, i) => {
    acc[p] = i;
    return acc;
  }, {}),
);

const DEFAULT_LIMITS = Object.freeze({
  maxOptimizeRounds: 50,
  maxValidationRepairRounds: 30,
  maxConsecutiveRejections: 10,
});

const REASONING_NODES = Object.freeze({
  'benchmark-init': ['select-datasets', 'define-concordance-gates', 'propose-candidates'],
  optimize: ['propose-patch', 'judge-candidate'],
  'audit-pre': ['audit-review'],
  'audit-post': ['audit-review'],
  validate: ['diagnose-validation-failure'],
  'package-preflight': ['resolve-portability'],
});

const DETERMINISTIC_COMMANDS = Object.freeze({
  setup: ['init'],
  'benchmark-init': ['baseline', 'profile', 'freeze-gates'],
  optimize: ['propose', 'run', 'accept', 'reject', 'rollback', 'finish-optimization'],
  'audit-pre': ['record-audit', 'complete-audit'],
  'audit-post': ['record-audit', 'complete-audit'],
  validate: ['record-validation', 'repair-validation', 'finish-validation'],
  'package-preflight': ['preflight'],
  attest: ['attest'],
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return v;
}

function normalizeLimits(raw) {
  const limits = { ...DEFAULT_LIMITS };
  if (raw === undefined || raw === null) return limits;
  if (!isPlainObject(raw)) throw new TypeError('limits must be an object');
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (raw[key] !== undefined) {
      limits[key] = assertNonNegativeInteger(raw[key], `limits.${key}`);
    }
  }
  return limits;
}

function nextPhase(phase) {
  const idx = PHASE_INDEX[phase];
  if (idx === undefined) throw new TypeError(`unknown phase: ${phase}`);
  if (idx >= PHASES.length - 1) return 'done';
  return PHASES[idx + 1];
}

function phaseAtLeast(phase, target) {
  return PHASE_INDEX[phase] >= PHASE_INDEX[target];
}

function createState(limits) {
  return {
    phase: 'setup',
    limits,
    frozen: false,
    frozenAt: null,
    optimizeRounds: 0,
    acceptedPatches: [],
    rejectedPatches: [],
    consecutiveRejections: 0,
    validationRepairRounds: 0,
    validationFailures: [],
    currentBest: null,
    baselineEvidence: null,
    gates: null,
    profile: null,
    taskId: null,
    frozenAt: null,
    history: [],
    pendingCandidate: null,
    auditFindings: [],
    attestation: null,
    stopped: false,
    stopReason: null,
  };
}

function cloneState(state) {
  return {
    ...state,
    limits: { ...state.limits },
    acceptedPatches: state.acceptedPatches.map((p) => ({ ...p })),
    rejectedPatches: state.rejectedPatches.map((p) => ({ ...p })),
    validationFailures: state.validationFailures.map((f) => ({ ...f })),
    history: state.history.map((h) => ({ ...h })),
    pendingCandidate: state.pendingCandidate ? { ...state.pendingCandidate } : null,
    auditFindings: state.auditFindings.map((f) => ({ ...f })),
    attestation: state.attestation ? { ...state.attestation } : null,
    currentBest: state.currentBest ? { ...state.currentBest } : null,
    baselineEvidence: state.baselineEvidence ? { ...state.baselineEvidence } : null,
    gates: state.gates ? { ...state.gates } : null,
    profile: state.profile ? { hotspots: [...state.profile.hotspots] } : null,
    pendingCandidate: state.pendingCandidate
      ? { ...state.pendingCandidate, evidence: state.pendingCandidate.evidence ? { ...state.pendingCandidate.evidence } : undefined }
      : null,
  };
}

function record(state, entry) {
  state.history.push({ at: new Date().toISOString(), ...entry });
}

function requirePhase(state, expected) {
  if (state.phase !== expected) {
    throw new Error(`command requires phase '${expected}', current phase is '${state.phase}'`);
  }
}

function requireNotStopped(state) {
  if (state.stopped) {
    throw new Error(`orchestrator stopped: ${state.stopReason}`);
  }
}

function requireFrozen(state) {
  if (!state.frozen) {
    throw new Error('benchmark gates are not frozen; run freezeGates before optimization');
  }
}

function requireNotFrozen(state) {
  if (state.frozen) {
    throw new Error('benchmark gates are frozen; this operation is not permitted');
  }
}

function validateEvidence(evidence) {
  if (!isPlainObject(evidence)) throw new TypeError('evidence must be an object');
  assertNonEmptyString(evidence.hypothesis, 'evidence.hypothesis');
  assertNonEmptyString(evidence.datasetTier, 'evidence.datasetTier');
  assertNonNegativeInteger(evidence.threads, 'evidence.threads');
  if (evidence.threads < 1) throw new TypeError('evidence.threads must be >= 1');
  assertFiniteNumber(evidence.runtimeMs, 'evidence.runtimeMs');
  if (evidence.runtimeMs < 0) throw new TypeError('evidence.runtimeMs must be >= 0');
  assertFiniteNumber(evidence.peakMemoryMb, 'evidence.peakMemoryMb');
  if (evidence.peakMemoryMb < 0) throw new TypeError('evidence.peakMemoryMb must be >= 0');
  if (!isPlainObject(evidence.gateMetrics)) {
    throw new TypeError('evidence.gateMetrics must be an object');
  }
  for (const [k, v] of Object.entries(evidence.gateMetrics)) {
    assertFiniteNumber(v, `evidence.gateMetrics.${k}`);
  }
  return {
    hypothesis: evidence.hypothesis,
    datasetTier: evidence.datasetTier,
    threads: evidence.threads,
    runtimeMs: evidence.runtimeMs,
    peakMemoryMb: evidence.peakMemoryMb,
    gateMetrics: { ...evidence.gateMetrics },
  };
}

function validateGateThresholds(gates) {
  if (!isPlainObject(gates)) throw new TypeError('gates must be an object');
  const out = {};
  for (const [k, v] of Object.entries(gates)) {
    assertFiniteNumber(v, `gates.${k}`);
    out[k] = v;
  }
  if (Object.keys(out).length === 0) {
    throw new TypeError('gates must declare at least one threshold');
  }
  return out;
}

function gatesPass(gateMetrics, gates) {
  for (const [k, threshold] of Object.entries(gates)) {
    if (!(k in gateMetrics)) return false;
    if (gateMetrics[k] < threshold) return false;
  }
  return true;
}

function improvementExceedsNoise(candidateRuntimeMs, currentBestRuntimeMs, noiseMs) {
  assertFiniteNumber(candidateRuntimeMs, 'candidateRuntimeMs');
  assertFiniteNumber(currentBestRuntimeMs, 'currentBestRuntimeMs');
  assertFiniteNumber(noiseMs, 'noiseMs');
  if (noiseMs < 0) throw new TypeError('noiseMs must be >= 0');
  return currentBestRuntimeMs - candidateRuntimeMs > noiseMs;
}

function memoryWithinTolerance(candidatePeakMb, currentBestPeakMb, toleranceRatio) {
  assertFiniteNumber(candidatePeakMb, 'candidatePeakMb');
  assertFiniteNumber(currentBestPeakMb, 'currentBestPeakMb');
  assertFiniteNumber(toleranceRatio, 'toleranceRatio');
  if (toleranceRatio < 0) throw new TypeError('toleranceRatio must be >= 0');
  if (currentBestPeakMb === 0) return candidatePeakMb === 0;
  // Tolerance is inclusive: 100 MB + 15% accepts exactly 115 MB. The additive form
  // plus a tiny epsilon avoids float artifacts (100 * 1.15 === 114.99999999999999).
  const allowedPeakMb = currentBestPeakMb + currentBestPeakMb * toleranceRatio;
  return candidatePeakMb <= allowedPeakMb + 1e-9;
}

function amdahlOrderingViolation(previousThreads, nextThreads, serialImproved) {
  assertNonNegativeInteger(previousThreads, 'previousThreads');
  assertNonNegativeInteger(nextThreads, 'nextThreads');
  if (typeof serialImproved !== 'boolean') {
    throw new TypeError('serialImproved must be a boolean');
  }
  if (nextThreads > previousThreads && !serialImproved) return true;
  return false;
}

function threadedSpeedupPlausible(oneThreadSpeedup, nThreadSpeedup, threads) {
  assertFiniteNumber(oneThreadSpeedup, 'oneThreadSpeedup');
  assertFiniteNumber(nThreadSpeedup, 'nThreadSpeedup');
  assertNonNegativeInteger(threads, 'threads');
  if (threads < 1) throw new TypeError('threads must be >= 1');
  if (oneThreadSpeedup <= 0) return false;
  if (nThreadSpeedup < oneThreadSpeedup) return false;
  if (nThreadSpeedup > 1.5 * threads * oneThreadSpeedup) return false;
  return true;
}

function heldOutSpeedupRetained(developmentSpeedup, heldOutSpeedup, maxLossFactor) {
  assertFiniteNumber(developmentSpeedup, 'developmentSpeedup');
  assertFiniteNumber(heldOutSpeedup, 'heldOutSpeedup');
  assertFiniteNumber(maxLossFactor, 'maxLossFactor');
  if (developmentSpeedup <= 0) throw new TypeError('developmentSpeedup must be > 0');
  if (maxLossFactor <= 0) throw new TypeError('maxLossFactor must be > 0');
  return heldOutSpeedup * maxLossFactor >= developmentSpeedup;
}

function createOrchestrator(config = {}) {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const limits = normalizeLimits(config.limits);
  const state = createState(limits);

  function snapshot() {
    return cloneState(state);
  }

  function advanceTo(target) {
    if (PHASE_INDEX[target] === undefined) throw new TypeError(`unknown phase: ${target}`);
    if (PHASE_INDEX[target] < PHASE_INDEX[state.phase]) {
      throw new Error(`cannot move backwards from '${state.phase}' to '${target}'`);
    }
    state.phase = target;
    record(state, { type: 'phase', phase: target });
  }

  function init(meta = {}) {
    requireNotStopped(state);
    requirePhase(state, 'setup');
    if (!isPlainObject(meta)) throw new TypeError('meta must be an object');
    const taskId = meta.taskId === undefined ? randomUUID() : assertNonEmptyString(meta.taskId, 'meta.taskId');
    state.taskId = taskId;
    record(state, { type: 'init', taskId });
    advanceTo('benchmark-init');
    return { taskId, phase: state.phase };
  }

  function baseline(measurement) {
    requireNotStopped(state);
    // Frozen-gate protection must be observable regardless of the phase guard:
    // once gates are frozen, benchmark metadata can never be redefined.
    requireNotFrozen(state);
    requirePhase(state, 'benchmark-init');
    const ev = validateEvidence(measurement);
    state.baselineEvidence = { ...ev };
    state.currentBest = { ...ev, kind: 'baseline' };
    record(state, { type: 'baseline', evidence: ev });
    return { phase: state.phase, currentBest: { ...state.currentBest } };
  }

  function profile(report) {
    requireNotStopped(state);
    requireNotFrozen(state);
    requirePhase(state, 'benchmark-init');
    if (!isPlainObject(report)) throw new TypeError('report must be an object');
    if (!Array.isArray(report.hotspots)) throw new TypeError('report.hotspots must be an array');
    if (report.hotspots.length > 3) {
      throw new TypeError('report.hotspots must contain at most three entries');
    }
    for (const h of report.hotspots) assertNonEmptyString(h, 'report.hotspots entry');
    state.profile = { hotspots: [...report.hotspots] };
    record(state, { type: 'profile', hotspots: [...report.hotspots] });
    return { phase: state.phase, hotspots: [...report.hotspots] };
  }

  function freezeGates(gates) {
    requireNotStopped(state);
    requireNotFrozen(state);
    requirePhase(state, 'benchmark-init');
    if (!state.currentBest) {
      throw new Error('cannot freeze gates before a baseline measurement is recorded');
    }
    const normalized = validateGateThresholds(gates);
    state.gates = normalized;
    state.frozen = true;
    state.frozenAt = new Date().toISOString();
    record(state, { type: 'freeze-gates', gates: { ...normalized } });
    advanceTo('audit-pre');
    return { phase: state.phase, gates: { ...normalized } };
  }

  function recordAudit(finding) {
    requireNotStopped(state);
    if (state.phase !== 'audit-pre' && state.phase !== 'audit-post') {
      throw new Error(`audit requires phase 'audit-pre' or 'audit-post', current phase is '${state.phase}'`);
    }
    if (!isPlainObject(finding)) throw new TypeError('finding must be an object');
    const severity = assertNonEmptyString(finding.severity, 'finding.severity');
    if (!['low', 'medium', 'high'].includes(severity)) {
      throw new TypeError("finding.severity must be one of 'low', 'medium', 'high'");
    }
    const mechanism = assertNonEmptyString(finding.mechanism, 'finding.mechanism');
    const entry = { severity, mechanism, phase: state.phase };
    state.auditFindings.push(entry);
    record(state, { type: 'audit-finding', finding: entry });
    return { phase: state.phase, finding: { ...entry } };
  }

  function completeAudit() {
    requireNotStopped(state);
    if (state.phase === 'audit-pre') {
      const high = state.auditFindings.some(
        (f) => f.phase === 'audit-pre' && f.severity === 'high',
      );
      if (high) {
        state.stopped = true;
        state.stopReason = 'high-severity audit finding requires human review';
        record(state, { type: 'stop', reason: state.stopReason });
        throw new Error(state.stopReason);
      }
      advanceTo('optimize');
      return { phase: state.phase };
    }
    if (state.phase === 'audit-post') {
      const high = state.auditFindings.some(
        (f) => f.phase === 'audit-post' && f.severity === 'high',
      );
      if (high) {
        state.stopped = true;
        state.stopReason = 'high-severity audit finding requires human review';
        record(state, { type: 'stop', reason: state.stopReason });
        throw new Error(state.stopReason);
      }
      advanceTo('validate');
      return { phase: state.phase };
    }
    throw new Error(`completeAudit requires an audit phase, current phase is '${state.phase}'`);
  }

  function proposePatch(proposal) {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (state.pendingCandidate) {
      throw new Error('a candidate is already pending; accept or reject it first');
    }
    if (state.optimizeRounds >= state.limits.maxOptimizeRounds) {
      throw new Error(`optimize round budget exhausted (${state.limits.maxOptimizeRounds})`);
    }
    if (!isPlainObject(proposal)) throw new TypeError('proposal must be an object');
    const patchId = proposal.patchId === undefined
      ? randomUUID()
      : assertNonEmptyString(proposal.patchId, 'proposal.patchId');
    const description = assertNonEmptyString(proposal.description, 'proposal.description');
    const threads = proposal.threads === undefined ? 1 : assertNonNegativeInteger(proposal.threads, 'proposal.threads');
    if (threads < 1) throw new TypeError('proposal.threads must be >= 1');
    const serialImproved = proposal.serialImproved === undefined ? false : proposal.serialImproved;
    if (typeof serialImproved !== 'boolean') {
      throw new TypeError('proposal.serialImproved must be a boolean');
    }
    const previousThreads = state.currentBest ? state.currentBest.threads : 1;
    if (amdahlOrderingViolation(previousThreads, threads, serialImproved)) {
      throw new Error(
        'Amdahl-first discipline violated: adding threads requires a prior serial-path improvement',
      );
    }
    state.pendingCandidate = { patchId, description, threads, serialImproved };
    record(state, { type: 'propose', patchId, description, threads, serialImproved });
    return { phase: state.phase, candidate: { ...state.pendingCandidate } };
  }

  function runCandidate(measurement) {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (!state.pendingCandidate) {
      throw new Error('no pending candidate; call proposePatch first');
    }
    const ev = validateEvidence(measurement);
    state.pendingCandidate.evidence = ev;
    record(state, { type: 'run', patchId: state.pendingCandidate.patchId, evidence: ev });
    return { phase: state.phase, evidence: { ...ev } };
  }

  function acceptCandidate(options = {}) {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (!state.pendingCandidate) throw new Error('no pending candidate to accept');
    if (!state.pendingCandidate.evidence) {
      throw new Error('candidate has no run evidence; call runCandidate first');
    }
    if (!isPlainObject(options)) throw new TypeError('options must be an object');
    const noiseMs = options.noiseMs === undefined ? 0 : assertFiniteNumber(options.noiseMs, 'options.noiseMs');
    const memoryToleranceRatio = options.memoryToleranceRatio === undefined
      ? 0.15
      : assertFiniteNumber(options.memoryToleranceRatio, 'options.memoryToleranceRatio');
    const ev = state.pendingCandidate.evidence;
    if (!gatesPass(ev.gateMetrics, state.gates)) {
      throw new Error('candidate fails frozen concordance gates');
    }
    if (!state.currentBest) throw new Error('no current best implementation to compare against');
    if (!improvementExceedsNoise(ev.runtimeMs, state.currentBest.runtimeMs, noiseMs)) {
      throw new Error('candidate runtime improvement does not exceed measurement noise');
    }
    if (!memoryWithinTolerance(ev.peakMemoryMb, state.currentBest.peakMemoryMb, memoryToleranceRatio)) {
      throw new Error('candidate peak memory exceeds tolerance relative to current best');
    }
    const accepted = {
      patchId: state.pendingCandidate.patchId,
      description: state.pendingCandidate.description,
      threads: state.pendingCandidate.threads,
      serialImproved: state.pendingCandidate.serialImproved,
      evidence: { ...ev },
      round: state.optimizeRounds + 1,
    };
    state.acceptedPatches.push(accepted);
    state.currentBest = { ...ev, kind: 'optimized', patchId: accepted.patchId };
    state.optimizeRounds += 1;
    state.consecutiveRejections = 0;
    state.pendingCandidate = null;
    record(state, { type: 'accept', patchId: accepted.patchId, round: accepted.round });
    return { phase: state.phase, accepted: { ...accepted }, optimizeRounds: state.optimizeRounds };
  }

  function rejectCandidate(reason) {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (!state.pendingCandidate) throw new Error('no pending candidate to reject');
    const why = assertNonEmptyString(reason, 'reason');
    const rejected = {
      patchId: state.pendingCandidate.patchId,
      description: state.pendingCandidate.description,
      reason: why,
      round: state.optimizeRounds + 1,
    };
    state.rejectedPatches.push(rejected);
    state.optimizeRounds += 1;
    state.consecutiveRejections += 1;
    state.pendingCandidate = null;
    record(state, { type: 'reject', patchId: rejected.patchId, reason: why });
    if (state.consecutiveRejections >= state.limits.maxConsecutiveRejections) {
      state.stopped = true;
      state.stopReason = `consecutive rejection limit reached (${state.limits.maxConsecutiveRejections})`;
      record(state, { type: 'stop', reason: state.stopReason });
    }
    return {
      phase: state.phase,
      rejected: { ...rejected },
      consecutiveRejections: state.consecutiveRejections,
      stopped: state.stopped,
    };
  }

  function rollback() {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (state.pendingCandidate) {
      throw new Error('cannot rollback while a candidate is pending; reject it first');
    }
    if (state.acceptedPatches.length === 0) {
      throw new Error('no accepted patches to roll back');
    }
    const removed = state.acceptedPatches.pop();
    if (state.acceptedPatches.length > 0) {
      const best = state.acceptedPatches[state.acceptedPatches.length - 1];
      state.currentBest = { ...best.evidence, kind: 'optimized', patchId: best.patchId };
    } else {
      if (!state.baselineEvidence) {
        throw new Error('cannot restore the recorded baseline: baseline evidence is missing');
      }
      state.currentBest = { ...state.baselineEvidence, kind: 'baseline' };
    }
    record(state, { type: 'rollback', patchId: removed.patchId });
    return { phase: state.phase, rolledBack: removed.patchId, acceptedCount: state.acceptedPatches.length };
  }

  function finishOptimization() {
    requireNotStopped(state);
    requirePhase(state, 'optimize');
    requireFrozen(state);
    if (state.pendingCandidate) {
      throw new Error('cannot finish optimization with a pending candidate');
    }
    if (state.acceptedPatches.length === 0) {
      throw new Error('cannot finish optimization without at least one accepted patch');
    }
    advanceTo('audit-post');
    return { phase: state.phase, acceptedCount: state.acceptedPatches.length };
  }

  function recordValidationResult(result) {
    requireNotStopped(state);
    requirePhase(state, 'validate');
    if (!isPlainObject(result)) throw new TypeError('result must be an object');
    const datasetTier = assertNonEmptyString(result.datasetTier, 'result.datasetTier');
    const threads = assertNonNegativeInteger(result.threads, 'result.threads');
    if (threads < 1) throw new TypeError('result.threads must be >= 1');
    const passed = result.passed;
    if (typeof passed !== 'boolean') throw new TypeError('result.passed must be a boolean');
    const entry = { datasetTier, threads, passed };
    if (!passed) {
      const reason = assertNonEmptyString(result.reason, 'result.reason');
      entry.reason = reason;
      state.validationFailures.push(entry);
    }
    record(state, { type: 'validation-result', result: entry });
    return { phase: state.phase, result: { ...entry } };
  }

  function repairValidation() {
    requireNotStopped(state);
    requirePhase(state, 'validate');
    if (state.validationFailures.length === 0) {
      throw new Error('no validation failures to repair');
    }
    if (state.validationRepairRounds >= state.limits.maxValidationRepairRounds) {
      state.stopped = true;
      state.stopReason = `validation repair budget exhausted (${state.limits.maxValidationRepairRounds})`;
      record(state, { type: 'stop', reason: state.stopReason });
      throw new Error(state.stopReason);
    }
    state.validationRepairRounds += 1;
    state.validationFailures = [];
    record(state, { type: 'validation-repair', round: state.validationRepairRounds });
    return { phase: state.phase, repairRound: state.validationRepairRounds };
  }

  function finishValidation() {
    requireNotStopped(state);
    requirePhase(state, 'validate');
    if (state.validationFailures.length > 0) {
      throw new Error('cannot finish validation with unresolved failures');
    }
    advanceTo('package-preflight');
    return { phase: state.phase };
  }

  function preflight(result) {
    requireNotStopped(state);
    requirePhase(state, 'package-preflight');
    if (!isPlainObject(result)) throw new TypeError('result must be an object');
    const passed = result.passed;
    if (typeof passed !== 'boolean') throw new TypeError('result.passed must be a boolean');
    if (!passed) {
      const reason = assertNonEmptyString(result.reason, 'result.reason');
      record(state, { type: 'preflight-failed', reason });
      return { phase: state.phase, passed: false, reason };
    }
    record(state, { type: 'preflight-passed' });
    advanceTo('attest');
    return { phase: state.phase, passed: true };
  }

  function attest(result) {
    requireNotStopped(state);
    requirePhase(state, 'attest');
    if (!isPlainObject(result)) throw new TypeError('result must be an object');
    const passed = result.passed;
    if (typeof passed !== 'boolean') throw new TypeError('result.passed must be a boolean');
    if (!passed) {
      const reason = assertNonEmptyString(result.reason, 'result.reason');
      record(state, { type: 'attest-failed', reason });
      return { phase: state.phase, passed: false, reason };
    }
    state.attestation = { passed: true, at: new Date().toISOString() };
    record(state, { type: 'attest-passed' });
    advanceTo('done');
    return { phase: state.phase, passed: true };
  }

  function stop(reason) {
    const why = assertNonEmptyString(reason, 'reason');
    if (state.stopped) return { stopped: true, stopReason: state.stopReason };
    state.stopped = true;
    state.stopReason = why;
    record(state, { type: 'stop', reason: why });
    return { stopped: true, stopReason: why };
  }

  function reasoningNodesFor(phase) {
    return REASONING_NODES[phase] ? [...REASONING_NODES[phase]] : [];
  }

  function deterministicCommandsFor(phase) {
    return DETERMINISTIC_COMMANDS[phase] ? [...DETERMINISTIC_COMMANDS[phase]] : [];
  }

  function describe() {
    return {
      phase: state.phase,
      taskId: state.taskId,
      frozen: state.frozen,
      frozenAt: state.frozenAt,
      gates: state.gates ? { ...state.gates } : null,
      hotspots: state.profile ? [...state.profile.hotspots] : [],
      stopped: state.stopped,
      stopReason: state.stopReason,
      optimizeRounds: state.optimizeRounds,
      maxOptimizeRounds: state.limits.maxOptimizeRounds,
      acceptedCount: state.acceptedPatches.length,
      rejectedCount: state.rejectedPatches.length,
      pendingPatchId: state.pendingCandidate ? state.pendingCandidate.patchId : null,
      validationRepairRounds: state.validationRepairRounds,
      maxValidationRepairRounds: state.limits.maxValidationRepairRounds,
      reasoningNodes: reasoningNodesFor(state.phase),
      deterministicCommands: deterministicCommandsFor(state.phase),
    };
  }

  return {
    init,
    baseline,
    profile,
    freezeGates,
    recordAudit,
    completeAudit,
    proposePatch,
    runCandidate,
    acceptCandidate,
    rejectCandidate,
    rollback,
    finishOptimization,
    recordValidationResult,
    repairValidation,
    finishValidation,
    preflight,
    attest,
    stop,
    describe,
    snapshot,
    reasoningNodesFor,
    deterministicCommandsFor,
  };
}

const ORCHESTRATOR_TOOL = 'autozyme_orchestrator';

const TOOL_COMMANDS = Object.freeze([
  'init',
  'baseline',
  'profile',
  'freeze-gates',
  'record-audit',
  'complete-audit',
  'propose',
  'run',
  'accept',
  'reject',
  'rollback',
  'finish-optimization',
  'record-validation',
  'repair-validation',
  'finish-validation',
  'preflight',
  'attest',
  'describe',
]);

const COMMAND_HANDLERS = Object.freeze({
  init: (service, payload) => service.init(payload),
  baseline: (service, payload) => service.baseline(payload),
  profile: (service, payload) => service.profile(payload),
  'freeze-gates': (service, payload) => service.freezeGates(payload),
  'record-audit': (service, payload) => service.recordAudit(payload),
  'complete-audit': (service) => service.completeAudit(),
  propose: (service, payload) => service.proposePatch(payload),
  run: (service, payload) => service.runCandidate(payload),
  accept: (service, payload) => service.acceptCandidate(payload),
  reject: (service, payload) => service.rejectCandidate(payload.reason),
  rollback: (service) => service.rollback(),
  'finish-optimization': (service) => service.finishOptimization(),
  'record-validation': (service, payload) => service.recordValidationResult(payload),
  'repair-validation': (service) => service.repairValidation(),
  'finish-validation': (service) => service.finishValidation(),
  preflight: (service, payload) => service.preflight(payload),
  attest: (service, payload) => service.attest(payload),
  describe: (service) => service.describe(),
});

function orchestratorToolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      command: {
        type: 'string',
        enum: [...TOOL_COMMANDS],
        description:
          'Deterministic command to run against the AutoZyme state machine. The phase machine rejects '
          + 'out-of-order commands, frozen benchmark metadata mutations, gate failures, noise-level '
          + 'improvements, memory regressions, Amdahl violations and exhausted iteration budgets.',
      },
      payload: {
        type: 'object',
        additionalProperties: true,
        description:
          'Command arguments as data: {taskId} for init; benchmark evidence (hypothesis, datasetTier, '
          + 'threads, runtimeMs, peakMemoryMb, gateMetrics) for baseline/run; {hotspots} for profile; '
          + 'gate thresholds for freeze-gates; {severity, mechanism} for record-audit; a patch proposal '
          + '(patchId, description, threads, serialImproved) for propose; {noiseMs, memoryToleranceRatio} '
          + 'for accept; {reason} for reject; a validation result (datasetTier, threads, passed, reason) '
          + 'for record-validation; {passed, reason} for preflight/attest. Omit for parameterless commands.',
      },
    },
    required: ['command'],
  };
}

/**
 * Model-visible command tool. Every command mutates the same live orchestrator
 * instance the host resolves as the registered service; nothing here simulates
 * the state machine.
 */
export function createOrchestrationTool(service) {
  if (!service || typeof service.describe !== 'function') {
    throw new TypeError('createOrchestrationTool requires the orchestrator service');
  }
  return {
    name: ORCHESTRATOR_TOOL,
    description:
      'AutoZyme (zyme) deterministic orchestration state machine: run the closed pipeline setup -> '
      + 'benchmark-init -> audit-pre -> optimize -> audit-post -> validate -> package-preflight -> attest, '
      + 'with frozen concordance gates, explicit accept/reject/rollback, per-round evidence, Amdahl-first '
      + 'parallelism and bounded optimize/repair budgets. Use this tool to advance the pipeline instead of '
      + 'editing benchmark or gate metadata.',
    parameters: orchestratorToolParameters(),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args = {}) {
      if (!isPlainObject(args)) throw new TypeError('tool arguments must be an object');
      const command = args.command;
      if (typeof command !== 'string' || command === '') {
        throw new TypeError('tool argument `command` must be a non-empty string');
      }
      const handler = COMMAND_HANDLERS[command];
      if (!handler) {
        throw new TypeError(`unknown AutoZyme command: ${command}`);
      }
      const payload = args.payload === undefined ? {} : args.payload;
      if (!isPlainObject(payload)) throw new TypeError('tool argument `payload` must be an object');
      const result = handler(service, payload);
      const state = service.describe();
      return { command, phase: state.phase, stopped: state.stopped, stopReason: state.stopReason, result };
    },
  };
}

/** Model-visible live state, derived from the registered orchestrator instance. */
export function formatOrchestratorContext(state) {
  const lines = [
    'AutoZyme (zyme) orchestration state - deterministic optimization pipeline driven by commands '
    + '(native agent reasoning is preserved; the machine is an extension service, not a replacement loop).',
    `Current phase: ${state.phase}.`,
    `Concordance gates frozen: ${state.frozen ? 'yes' : 'no'}.`,
    `Optimize rounds: ${state.optimizeRounds}/${state.maxOptimizeRounds} accepted ${state.acceptedCount}, rejected ${state.rejectedCount}.`,
    `Validation repair rounds: ${state.validationRepairRounds}/${state.maxValidationRepairRounds}.`,
  ];
  if (state.taskId) lines.push(`Task: ${state.taskId}.`);
  if (state.gates) {
    lines.push(`Gate thresholds: ${Object.entries(state.gates).map(([key, value]) => `${key}>=${value}`).join(', ')}.`);
  }
  if (state.hotspots && state.hotspots.length > 0) {
    lines.push(`Profiled hotspots: ${state.hotspots.join(', ')}.`);
  }
  if (state.pendingPatchId) lines.push(`Pending candidate: ${state.pendingPatchId}.`);
  if (state.stopped) lines.push(`Orchestrator stopped: ${state.stopReason}.`);
  lines.push(`Deterministic commands available now: ${state.deterministicCommands.join(', ') || 'none'}.`);
  lines.push(
    state.reasoningNodes.length > 0
      ? `Reasoning requested now: ${state.reasoningNodes.join(', ')}.`
      : 'No reasoning node is requested in this phase; every transition here is deterministic.',
  );
  lines.push(`Advance the pipeline only through the ${ORCHESTRATOR_TOOL} tool with {command, payload}.`);
  return lines.join('\n');
}

function registeredService(ctx, serviceName) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const existing = ctx.reflect.get(serviceName);
      if (existing) return existing;
    }
  } catch {
    // Some hosts throw when the service is not registered yet.
  }
  return undefined;
}

function registerOrchestratorTool(ctx, orchestrator) {
  if (!ctx.tools || typeof ctx.tools.register !== 'function') return null;
  return ctx.tools.register(createOrchestrationTool(orchestrator));
}

function registerOrchestratorContext(ctx, orchestrator, serviceName) {
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') return null;
  return ctx.systemPrompt.context({
    name: `${PREFIX}.state`,
    order: 5,
    text: () => formatOrchestratorContext((registeredService(ctx, serviceName) || orchestrator).describe()),
  });
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const serviceName = `${PREFIX}Service`;
  // Idempotent: a second load in the same context reuses the live orchestrator
  // instead of throwing on a duplicate ctx.provide.
  const existing = registeredService(ctx, serviceName);
  if (existing) return existing;
  const orchestrator = createOrchestrator(config);
  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(serviceName, orchestrator);
    } catch (err) {
      const alreadyRegistered = registeredService(ctx, serviceName);
      if (alreadyRegistered) return alreadyRegistered;
      throw err;
    }
  }
  registerOrchestratorTool(ctx, orchestrator);
  registerOrchestratorContext(ctx, orchestrator, serviceName);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      orchestrator.stop('plugin disposed');
    });
  }
  return orchestrator;
}

export const __test__ = {
  PHASES,
  DEFAULT_LIMITS,
  REASONING_NODES,
  DETERMINISTIC_COMMANDS,
  TOOL_COMMANDS,
  ORCHESTRATOR_TOOL,
  createOrchestrator,
  createOrchestrationTool,
  formatOrchestratorContext,
  nextPhase,
  phaseAtLeast,
  gatesPass,
  improvementExceedsNoise,
  memoryWithinTolerance,
  amdahlOrderingViolation,
  threadedSpeedupPlausible,
  heldOutSpeedupRetained,
  validateEvidence,
  validateGateThresholds,
  normalizeLimits,
};
