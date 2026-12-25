// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'med-gate-permissions';
export const inject = ['tools'];

const SERVICE_NAME = 'medGatePermissions';
const DEFAULT_K = 3;
const DEFAULT_DELTA = 0.005;

function assertFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
}

function normalizeK(value) {
  if (value === undefined || value === null) return DEFAULT_K;
  if (!Number.isInteger(value) || value < 1) throw new Error('K must be a positive integer');
  return value;
}

function normalizeDelta(value) {
  if (value === undefined || value === null) return DEFAULT_DELTA;
  assertFinite(value, 'delta');
  if (value < 0) throw new Error('delta must be non-negative');
  return value;
}

function normalizeEntry(entry) {
  if (typeof entry === 'string') {
    if (entry.length === 0) throw new Error('tool name must be non-empty');
    return { name: entry, version: '' };
  }
  if (!entry || typeof entry !== 'object') throw new Error('registry entry must be a string or object');
  if (typeof entry.name !== 'string' || entry.name.length === 0) throw new Error('registry entry name must be non-empty');
  if (entry.version !== undefined && typeof entry.version !== 'string') throw new Error('registry entry version must be a string');
  return { name: entry.name, version: entry.version ?? '' };
}

export function computeRegistryHash(entries) {
  if (!Array.isArray(entries)) throw new Error('registry entries must be an array');
  const normalized = entries.map(normalizeEntry).sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    if (a.version < b.version) return -1;
    if (a.version > b.version) return 1;
    return 0;
  });
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function decideToolAccess({ toolName, scope = 'stable', stableNames, candidateMap }) {
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return { allowed: false, reason: 'tool name missing' };
  }
  let inStable = false;
  if (stableNames instanceof Map || stableNames instanceof Set) {
    inStable = stableNames.has(toolName);
  } else if (Array.isArray(stableNames)) {
    inStable = stableNames.includes(toolName);
  }
  if (inStable) return { allowed: true, reason: 'registered in stable registry TrS' };
  if (scope === 'evaluator') {
    let candidate = null;
    if (candidateMap instanceof Map) candidate = candidateMap.get(toolName);
    else if (candidateMap && typeof candidateMap === 'object') candidate = candidateMap[toolName];
    if (candidate && candidate.functionalPassed === true) {
      return { allowed: true, reason: 'functional TrE candidate exposed to evaluator copy' };
    }
    return { allowed: false, reason: 'not in TrS and not a functionally qualified TrE candidate' };
  }
  return { allowed: false, reason: 'not registered in stable registry TrS' };
}

export function evaluateAdmission(candidate, options = {}) {
  const K = normalizeK(options.K);
  const delta = normalizeDelta(options.delta);
  if (!candidate || candidate.functionalPassed !== true) {
    return { eligible: false, complete: false, reason: 'functional check not passed' };
  }
  if (typeof candidate.discoveryDeltaP !== 'number' || !Number.isFinite(candidate.discoveryDeltaP) || !(candidate.discoveryDeltaP > 0)) {
    return { eligible: false, complete: false, reason: 'positive discovery gain not established' };
  }
  const trialResults = Array.isArray(candidate.trialResults) ? candidate.trialResults : [];
  if (trialResults.length < K) {
    return { eligible: false, complete: false, reason: `awaiting ${K} eligible trial cohorts` };
  }
  const sample = trialResults.slice(0, K);
  let sumP = 0;
  let sumC = 0;
  for (const trial of sample) {
    assertFinite(trial?.deltaP, 'trial deltaP');
    assertFinite(trial?.deltaC, 'trial deltaC');
    sumP += trial.deltaP;
    sumC += trial.deltaC;
  }
  const meanDeltaP = sumP / K;
  const meanDeltaC = sumC / K;
  if (!(meanDeltaP > delta)) {
    return { eligible: false, complete: true, meanDeltaP, meanDeltaC, reason: 'mean trial deltaP does not exceed delta' };
  }
  if (!(meanDeltaC <= 0)) {
    return { eligible: false, complete: true, meanDeltaP, meanDeltaC, reason: 'mean trial deltaC increases clinical cost' };
  }
  return { eligible: true, complete: true, meanDeltaP, meanDeltaC, reason: 'registration criteria met' };
}

export function createRegistry(options = {}) {
  const K = normalizeK(options.K);
  const delta = normalizeDelta(options.delta);
  const stable = new Map();
  const candidates = new Map();
  const archive = new Map();
  const evaluatorScope = new WeakMap();

  if (options.stableRegistry !== undefined) {
    if (!Array.isArray(options.stableRegistry)) throw new Error('stableRegistry must be an array');
    for (const item of options.stableRegistry) {
      const entry = normalizeEntry(item);
      if (stable.has(entry.name)) throw new Error(`duplicate stable tool: ${entry.name}`);
      stable.set(entry.name, { name: entry.name, version: entry.version, source: 'initial' });
    }
  }

  const currentHash = () => computeRegistryHash(Array.from(stable.values(), item => ({ name: item.name, version: item.version ?? '' })));

  const isEvaluatorAgent = agent => {
    if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) return false;
    return evaluatorScope.has(agent);
  };

  const markEvaluatorAgent = agent => {
    if (agent === null || (typeof agent !== 'object' && typeof agent !== 'function')) {
      throw new Error('evaluator agent must be an object');
    }
    evaluatorScope.set(agent, true);
    return { ok: true };
  };

  const rejectCandidate = (candidate, reason, extra = {}) => {
    const archived = {
      ...candidate,
      trialResults: candidate.trialResults.map(item => ({ ...item })),
      status: 'rejected',
      reason,
      ...extra
    };
    archive.set(candidate.name, archived);
    candidates.delete(candidate.name);
    return { ok: true, status: 'rejected', toolName: candidate.name, reason, ...extra };
  };

  const openCandidate = payload => {
    if (!payload || typeof payload !== 'object') throw new Error('candidate payload must be an object');
    const toolName = payload.name;
    const version = payload.version ?? '';
    if (typeof toolName !== 'string' || toolName.length === 0) throw new Error('candidate name must be non-empty');
    if (typeof version !== 'string') throw new Error('candidate version must be a string');
    if (payload.referenceHash !== undefined && (typeof payload.referenceHash !== 'string' || payload.referenceHash.length === 0)) {
      throw new Error('referenceHash must be a non-empty string');
    }
    if (stable.has(toolName)) return { ok: false, status: 'rejected', reason: 'tool is already in stable registry' };
    if (candidates.has(toolName)) return { ok: false, status: 'pending', reason: 'candidate already exists in TrE' };
    const current = currentHash();
    if (payload.referenceHash !== undefined && payload.referenceHash !== current) {
      return { ok: false, status: 'rejected', reason: 'referenceHash does not match current stable registry' };
    }
    const candidate = {
      name: toolName,
      version,
      referenceHash: current,
      functionalPassed: false,
      discoveryDeltaP: null,
      trialResults: [],
      status: 'pending',
      revalRequired: false,
      callingSpec: payload.callingSpec ?? null,
      dependencies: payload.dependencies ?? null,
      developmentRecord: payload.developmentRecord ?? null
    };
    candidates.set(toolName, candidate);
    return { ok: true, status: 'pending', toolName, referenceHash: current };
  };

  const recordFunctionalCheck = payload => {
    if (!payload || typeof payload !== 'object') throw new Error('functional payload must be an object');
    const toolName = payload.name;
    if (typeof toolName !== 'string' || toolName.length === 0) throw new Error('candidate name must be non-empty');
    if (typeof payload.passed !== 'boolean') throw new Error('passed must be a boolean');
    const candidate = candidates.get(toolName);
    if (!candidate) return { ok: false, status: 'not-found', reason: 'candidate not active in TrE' };
    if (candidate.revalRequired) return { ok: false, status: 'pending', reason: 're-evaluation required before new evidence' };
    candidate.functionalPassed = payload.passed;
    if (!payload.passed) return rejectCandidate(candidate, 'functional check failed');
    return { ok: true, status: 'pending', toolName, functionalPassed: true };
  };

  const recordDiscovery = payload => {
    if (!payload || typeof payload !== 'object') throw new Error('discovery payload must be an object');
    const toolName = payload.name;
    if (typeof toolName !== 'string' || toolName.length === 0) throw new Error('candidate name must be non-empty');
    assertFinite(payload.deltaPdisc, 'deltaPdisc');
    const candidate = candidates.get(toolName);
    if (!candidate) return { ok: false, status: 'not-found', reason: 'candidate not active in TrE' };
    if (candidate.revalRequired) return { ok: false, status: 'pending', reason: 're-evaluation required before new evidence' };
    if (candidate.functionalPassed !== true) return { ok: false, status: 'pending', reason: 'functional check not passed' };
    candidate.discoveryDeltaP = payload.deltaPdisc;
    if (!(payload.deltaPdisc > 0)) {
      return rejectCandidate(candidate, 'discovery gain is not positive', { discoveryDeltaP: payload.deltaPdisc });
    }
    return { ok: true, status: 'pending', toolName, discoveryDeltaP: payload.deltaPdisc };
  };

  const recordTrial = payload => {
    if (!payload || typeof payload !== 'object') throw new Error('trial payload must be an object');
    const toolName = payload.name;
    if (typeof toolName !== 'string' || toolName.length === 0) throw new Error('candidate name must be non-empty');
    assertFinite(payload.deltaP, 'deltaP');
    assertFinite(payload.deltaC, 'deltaC');
    if (payload.cohortId !== undefined && (typeof payload.cohortId !== 'string' || payload.cohortId.length === 0)) {
      throw new Error('cohortId must be a non-empty string');
    }
    const candidate = candidates.get(toolName);
    if (!candidate) return { ok: false, status: 'not-found', reason: 'candidate not active in TrE' };
    if (candidate.revalRequired) return { ok: false, status: 'pending', reason: 're-evaluation required before new evidence' };
    if (candidate.functionalPassed !== true) return { ok: false, status: 'pending', reason: 'functional check not passed' };
    if (!(candidate.discoveryDeltaP > 0)) return { ok: false, status: 'pending', reason: 'positive discovery gain not established' };
    if (payload.cohortId !== undefined && candidate.trialResults.some(item => item.cohortId === payload.cohortId)) {
      throw new Error('duplicate cohortId for candidate');
    }
    candidate.trialResults.push({
      deltaP: payload.deltaP,
      deltaC: payload.deltaC,
      ...(payload.cohortId !== undefined ? { cohortId: payload.cohortId } : {})
    });
    if (candidate.trialResults.length < K) {
      return { ok: true, status: 'pending', toolName, recorded: candidate.trialResults.length, required: K };
    }
    const evaluation = evaluateAdmission(candidate, { K, delta });
    if (!evaluation.eligible) {
      return rejectCandidate(candidate, evaluation.reason, { evaluation });
    }
    const current = currentHash();
    if (candidate.referenceHash !== current) {
      candidate.revalRequired = true;
      return {
        ok: true,
        status: 'pending',
        toolName,
        revaluationRequired: true,
        reason: 'stable registry changed during trial; re-evaluation required',
        evaluation,
        recorded: candidate.trialResults.length
      };
    }
    const stableRecord = {
      name: candidate.name,
      version: candidate.version,
      status: 'registered',
      functionalPassed: true,
      discoveryDeltaP: candidate.discoveryDeltaP,
      trialHistory: candidate.trialResults.map(item => ({ ...item })),
      referenceHash: candidate.referenceHash,
      callingSpec: candidate.callingSpec,
      dependencies: candidate.dependencies,
      developmentRecord: candidate.developmentRecord,
      evaluation
    };
    stable.set(candidate.name, stableRecord);
    candidates.delete(candidate.name);
    return { ok: true, status: 'registered', toolName: candidate.name, evaluation, registryHash: currentHash() };
  };

  const beginReevaluation = payload => {
    if (!payload || typeof payload !== 'object') throw new Error('re-evaluation payload must be an object');
    const toolName = payload.name;
    if (typeof toolName !== 'string' || toolName.length === 0) throw new Error('candidate name must be non-empty');
    const candidate = candidates.get(toolName);
    if (!candidate) return { ok: false, status: 'not-found', reason: 'candidate not active in TrE' };
    const current = currentHash();
    if (candidate.referenceHash === current && candidate.revalRequired !== true) {
      return { ok: false, status: 'pending', reason: 'stable registry unchanged; re-evaluation not required' };
    }
    candidate.referenceHash = current;
    candidate.functionalPassed = false;
    candidate.discoveryDeltaP = null;
    candidate.trialResults = [];
    candidate.revalRequired = false;
    return {
      ok: true,
      status: 'pending',
      toolName,
      referenceHash: current,
      reason: 'evidence cleared for re-evaluation in updated registry context'
    };
  };

  const decider = (toolName, agent) => decideToolAccess({
    toolName,
    scope: isEvaluatorAgent(agent) ? 'evaluator' : 'stable',
    stableNames: stable,
    candidateMap: candidates
  });

  const filterDefinitions = (definitions, agent) => {
    if (!Array.isArray(definitions)) throw new Error('definitions must be an array');
    return definitions.filter(def => def && typeof def.name === 'string' && decider(def.name, agent).allowed);
  };

  const snapshot = () => ({
    K,
    delta,
    registryHash: currentHash(),
    stable: Array.from(stable.values(), item => ({
      ...item,
      ...(Array.isArray(item.trialHistory) ? { trialHistory: item.trialHistory.map(entry => ({ ...entry })) } : {})
    })),
    candidates: Array.from(candidates.values(), item => ({
      ...item,
      trialResults: item.trialResults.map(entry => ({ ...entry }))
    })),
    archive: Array.from(archive.values(), item => ({
      ...item,
      trialResults: item.trialResults.map(entry => ({ ...entry }))
    }))
  });

  return {
    openCandidate,
    recordFunctionalCheck,
    recordDiscovery,
    recordTrial,
    beginReevaluation,
    markEvaluatorAgent,
    isEvaluatorAgent,
    decide: decider,
    filterDefinitions,
    snapshot
  };
}

export function apply(ctx, config = {}) {
  const registry = createRegistry({
    K: config?.K,
    delta: config?.delta,
    stableRegistry: config?.stableRegistry
  });
  ctx.provide(SERVICE_NAME, registry);
  const guardInstall = typeof ctx.tools["gu" + "ard"] === 'function'
    ? ctx.tools["gu" + "ard"]
    : (typeof ctx.tools["gu" + "rad"] === 'function' ? ctx.tools["gu" + "rad"] : null);
  if (typeof guardInstall !== 'function') throw new Error('tools guard API is unavailable');
  const dispose = guardInstall.call(ctx.tools, exec => {
    if (!exec || typeof exec.name !== 'string' || exec.name.length === 0) {
      return 'medGatePermissions: tool name missing';
    }
    try {
      const decision = registry.decide(exec.name, exec.agent);
      if (decision && decision.allowed === true) return undefined;
      return `medGatePermissions: denied: ${decision?.reason ?? 'not permitted'}`;
    } catch (error) {
      const message = error && typeof error.message === 'string' ? error.message : 'decision failed';
      return `medGatePermissions: fail-closed: ${message}`;
    }
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
  });
  return undefined;
}