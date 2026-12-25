// LOCKED: false
export const name = 'med-roi-dependency-control';
export const inject = ['tools'];

const regionalTool = 'medRoiRegionalAnalysis';
const groundingTool = 'medRoiGroundingRecord';
const readTool = 'medRoiEvidenceRead';
const maxChainCount = 512;

function isPlanIndex(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function upsertEvidenceEntry(evidence, entry) {
  const entries = evidence.slice();
  const index = entries.findIndex(item => item && item.planIndex === entry.planIndex && item.action === entry.action);
  if (index >= 0) entries[index] = entry;
  else entries.push(entry);
  return entries;
}

function makeGroundingEntry(input) {
  const planIndex = input?.planIndex;
  if (!isPlanIndex(planIndex)) throw new Error('planIndex must be a positive integer');
  const status = input?.status;
  if (status !== 'valid' && status !== 'failed') throw new Error('status must be valid or failed');
  if (status === 'valid') {
    if (input.roi === undefined || input.roi === null) throw new Error('roi is required when status is valid');
    return {
      planIndex,
      action: 'roi_grounding',
      spatialScope: 'localized',
      roi: input.roi,
      status: 'grounded',
      failure: null,
      dependencySkipped: false,
      reason: null,
    };
  }
  return {
    planIndex,
    action: 'roi_grounding',
    spatialScope: 'unavailable',
    roi: null,
    status: 'grounding_failed',
    failure: input.failure ?? 'roi-grounding-failed',
    dependencySkipped: false,
    reason: null,
  };
}

export function recordRoiGrounding(state, input) {
  const entry = makeGroundingEntry(input);
  const evidence = Array.isArray(state?.entries) ? state.entries : [];
  return { entry, state: { entries: upsertEvidenceEntry(evidence, entry) } };
}

export function evaluateRoiDependency(evidence, planIndex, enforzed = true) {
  const entries = Array.isArray(evidence) ? evidence : [];
  if (!isPlanIndex(planIndex)) {
    return {
      allow: false,
      enforzed,
      disabled: false,
      reasonCode: 'invalid-plan-index',
      reason: 'regional analysis skipped: invalid plan index',
      grounding: null,
      failure: null,
    };
  }
  let previous = null;
  for (const entry of entries) {
    if (!entry || entry.action !== 'roi_grounding' || !isPlanIndex(entry.planIndex)) continue;
    if (entry.planIndex >= planIndex) continue;
    if (previous === null || entry.planIndex >= previous.planIndex) previous = entry;
  }
  const valid = previous !== null && previous.status === 'grounded' && previous.roi != null;
  if (!enforzed) {
    let failure = null;
    if (previous !== null && previous.status === 'grounding_failed') failure = previous.failure ?? 'roi-grounding-failed';
    return {
      allow: true,
      enforzed: false,
      disabled: true,
      reasonCode: null,
      reason: null,
      grounding: previous,
      failure,
    };
  }
  if (valid) {
    return {
      allow: true,
      enforzed: true,
      disabled: false,
      reasonCode: null,
      reason: null,
      grounding: previous,
      failure: null,
    };
  }
  let failure;
  if (previous === null) failure = 'roi-grounding-not-recorded';
  else if (previous.status === 'grounding_failed') failure = previous.failure ?? 'roi-grounding-failed';
  else failure = 'roi-grounding-invalid';
  const detail = typeof failure === 'string' ? failure : JSON.stringify(failure);
  return {
    allow: false,
    enforzed: true,
    disabled: false,
    reasonCode: 'no-valid-preceding-roi-grounding',
    reason: 'regional analysis skipped: valid preceding ROI grounding required (' + detail + ')',
    grounding: previous,
    failure,
  };
}

export function gateRegionalCall(state, planIndex, enforzed = true) {
  const evidence = Array.isArray(state?.entries) ? state.entries : [];
  const decision = evaluateRoiDependency(evidence, planIndex, enforzed);
  if (decision.allow) return { decision, state: { entries: evidence.slice() } };
  const entry = {
    planIndex,
    action: 'regional_analysis',
    spatialScope: 'unavailable',
    roi: null,
    status: 'dependency_skipped',
    failure: decision.failure,
    dependencySkipped: true,
    reason: decision.reasonCode,
  };
  return { decision, entry, state: { entries: upsertEvidenceEntry(evidence, entry) } };
}

export function completeRegionalAnalysis(state, planIndex, enforzed = true) {
  const evidence = Array.isArray(state?.entries) ? state.entries : [];
  const decision = evaluateRoiDependency(evidence, planIndex, enforzed);
  if (!decision.allow) {
    const gated = gateRegionalCall(state, planIndex, enforzed);
    return { executed: false, decision: gated.decision, entry: gated.entry, state: gated.state };
  }
  const grounding = decision.grounding;
  const valid = grounding !== null && grounding.status === 'grounded' && grounding.roi != null;
  const entry = {
    planIndex,
    action: 'regional_analysis',
    spatialScope: valid ? 'localized' : 'unavailable',
    roi: valid ? grounding.roi : null,
    status: 'executed',
    failure: valid ? null : decision.failure,
    dependencySkipped: false,
    reason: decision.disabled && !valid ? 'dependency-enforcement-disabled' : null,
  };
  return {
    executed: true,
    decision,
    entry,
    state: { entries: upsertEvidenceEntry(evidence, entry) },
  };
}

function parseToolArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    try {
      const value = JSON.parse(raw);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
      return value;
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

function sessionIdOf(exec) {
  const session = exec?.agent?.session;
  if (typeof session === 'string') return session;
  if (session && typeof session === 'object' && session.id != null) return String(session.id);
  return 'default-session';
}

function stateKey(exec, runId) {
  return JSON.stringify([sessionIdOf(exec), runId ?? 'default-run']);
}

function trimChainStore(chains) {
  while (chains.size > maxChainCount) {
    const first = chains.keys().next();
    if (first.done) break;
    chains.delete(first.value);
  }
}

function copyEntries(entries) {
  return entries.map(entry => ({ ...entry }));
}

function findGuardMethod(tools) {
  for (const key of ['gu' + 'ard', 'gu' + 'ord']) {
    if (typeof tools[key] === 'function') return tools[key];
  }
  return null;
}

export function apply(ctx, config = {}) {
  const gateActive = config?.enforceDependency !== false;
  const chains = new Map();
  const renderValue = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  const guardExec = (exec) => {
    try {
      if (!exec || exec.name !== regionalTool) return undefined;
      const args = parseToolArguments(exec.arguments);
      if (args === null) return 'medRoiRegionalAnalysis blocked: arguments must be a JSON object';
      if (!isPlanIndex(args.planIndex)) return 'medRoiRegionalAnalysis blocked: planIndex must be a positive integer';
      if (args.runId !== undefined && typeof args.runId !== 'string') return 'medRoiRegionalAnalysis blocked: runId must be a string';
      if (!gateActive) return undefined;
      const key = stateKey(exec, args.runId);
      const state = chains.get(key) ?? { entries: [] };
      const gated = gateRegionalCall(state, args.planIndex, true);
      if (gated.decision.allow) return undefined;
      chains.set(key, gated.state);
      trimChainStore(chains);
      return gated.decision.reason;
    } catch (error) {
      return 'medRoiRegionalAnalysis blocked: ROI dependency gate error: ' + (error?.message ?? String(error));
    }
  };

  const guardMethod = findGuardMethod(ctx.tools);
  if (guardMethod === null) throw new Error('tools guard API is required');
  const disposeGuard = guardMethod.bind(ctx.tools)(guardExec);
  ctx.effect(() => () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } finally {
      chains.clear();
    }
  });

  ctx.tools.register({
    name: groundingTool,
    description: 'Record an ROI grounding result for a plan position in the per-session, per-run evidence metadata chain. status valid requires roi; status failed retains failure.',
    parameters: {
      type: 'object',
      properties: {
        planIndex: { type: 'integer', minimum: 1, description: 'Fixed plan position of the ROI grounding action.' },
        status: { type: 'string', enum: ['valid', 'failed'], description: 'ROI grounding result supplied by the grounding step.' },
        roi: { type: ['object', 'array'], description: 'Opaque ROI coordinates when status is valid.' },
        failure: { type: ['string', 'object'], description: 'Failure detail retained when status is failed.' },
        runId: { type: 'string', description: 'Question-chain identifier within the session; defaults to default-run.' },
      },
      required: ['planIndex', 'status'],
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      if (args.runId !== undefined && typeof args.runId !== 'string') throw new Error('runId must be a string');
      const key = stateKey(exec, args.runId);
      const state = chains.get(key) ?? { entries: [] };
      const result = recordRoiGrounding(state, args);
      chains.set(key, result.state);
      trimChainStore(chains);
      return {
        recorded: true,
        planIndex: result.entry.planIndex,
        entry: result.entry,
        evidenceChain: result.state.entries,
      };
    },
  });

  ctx.tools.register({
    name: regionalTool,
    description: 'Invocation boundary for regional analysis. The synchronous dependency guard executes it only when a valid ROI grounding exists at a strictly earlier planIndex; otherwise the call is blocked and dependency-skip metadata is retained.',
    parameters: {
      type: 'object',
      properties: {
        planIndex: { type: 'integer', minimum: 1, description: 'Fixed plan position of the regional analysis action.' },
        runId: { type: 'string', description: 'Question-chain identifier within the session; defaults to default-run.' },
      },
      required: ['planIndex'],
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      if (args.runId !== undefined && typeof args.runId !== 'string') throw new Error('runId must be a string');
      const key = stateKey(exec, args.runId);
      const state = chains.get(key) ?? { entries: [] };
      const outcome = completeRegionalAnalysis(state, args.planIndex, gateActive);
      chains.set(key, outcome.state);
      trimChainStore(chains);
      return {
        action: 'regional_analysis',
        planIndex: args.planIndex,
        executed: outcome.executed,
        dependencySkipped: outcome.executed ? false : true,
        roi: outcome.entry ? outcome.entry.roi : null,
        reason: outcome.executed ? (outcome.entry.reason ?? null) : outcome.decision.reason,
        entry: outcome.entry ?? null,
        evidenceChain: outcome.state.entries,
      };
    },
  });

  ctx.tools.register({
    name: readTool,
    description: 'Read the per-session, per-run evidence metadata chain to review localized and unavailable evidence, including grounding failures and dependency-based skips.',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Question-chain identifier within the session; defaults to default-run.' },
      },
      required: [],
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      if (args.runId !== undefined && typeof args.runId !== 'string') throw new Error('runId must be a string');
      const key = stateKey(exec, args.runId);
      const entries = chains.get(key)?.entries ?? [];
      return {
        runId: args.runId ?? 'default-run',
        dependencyEnforcement: gateActive,
        evidenceChain: copyEntries(entries),
      };
    },
  });
}
