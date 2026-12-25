// LOCKED: false
export const name = 'decision-time-escalation-routing-control';
export const inject = ['tools'];
export const SERVICE_NAME = 'medEscalationRoutingControl';
export const TOOL_NAME = 'medRouteControl';
export const STRATEGIES = ['always_single', 'always_multi', 'heuristic_a', 'heuristic_b', 'learned_logistic', 'hindsight_oracle'];

const PIPELINER_STAGES = ['extraction', 'radiological_formulation', 'internal_medicine_formulation', 'synthesis'];

function routeError(code, message, missingConfig, missingFields) {
  const err = new Error(message);
  err.code = code;
  err.missingConfig = Array.isArray(missingConfig) ? missingConfig : [];
  err.missingFields = Array.isArray(missingFields) ? missingFields : [];
  return err;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value) {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= 0;
}

function cloneJsonValue(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

export function hasZeroPartialMatchOverlap(predictedLabels, groundTruthLabels) {
  if (!Array.isArray(predictedLabels) || !Array.isArray(groundTruthLabels)) {
    throw routeError('invalid-state', 'predictedLabels and groundTruthLabels must be arrays', [], ['predictedLabels', 'groundTruthLabels']);
  }
  for (const label of predictedLabels) {
    if (typeof label !== 'string' || label.length === 0) {
      throw routeError('invalid-state', 'predictedLabels must contain non-empty strings', [], ['predictedLabels']);
    }
  }
  for (const label of groundTruthLabels) {
    if (typeof label !== 'string' || label.length === 0) {
      throw routeError('invalid-state', 'groundTruthLabels must contain non-empty strings', [], ['groundTruthLabels']);
    }
  }
  const predictedSet = new Set(predictedLabels);
  for (const label of groundTruthLabels) {
    if (predictedSet.has(label)) return false;
  }
  return true;
}

export function deriveTrainingLabel(history) {
  if (!isRecord(history) || !isFiniteNumber(history.singleMacroF1) || !isFiniteNumber(history.multiMacroF1)) {
    throw routeError('invalid-history', 'singleMacroF1 and multiMacroF1 must be finite numbers', [], ['singleMacroF1', 'multiMacroF1']);
  }
  return history.multiMacroF1 > history.singleMacroF1;
}

export function buildLearnedFeatures(routingState) {
  if (!isRecord(routingState)) {
    throw routeError('invalid-state', 'routingState must be an object', [], ['routingState']);
  }
  const missing = [];
  if (routingState.normality !== 'Normal' && routingState.normality !== 'Abnormal') missing.push('normality');
  if (!isNonNegativeInteger(routingState.predictedLabelCount) && !isNonNegativeInteger(routingState.predicatedLabelCount)) missing.push('predictedLabelCount');
  if (!isNonNegativeInteger(routingState.tokenCount)) missing.push('tokenCount');
  if (!isNonNegativeInteger(routingState.severityLevel)) missing.push('severityLevel');
  if (!Array.isArray(routingState.partialMatchFlags)) {
    missing.push('partialMatchFlags');
  } else {
    for (const flag of routingState.partialMatchFlags) {
      if (!(typeof flag === 'boolean' || isFiniteNumber(flag))) {
        missing.push('partialMatchFlags');
        break;
      }
    }
  }
  if (missing.length > 0) {
    throw routeError('invalid-state', 'Invalid or missing routing state field(s): ' + missing.join(', '), [], missing);
  }
  return {
    ...(routingState.predictedLabelCount !== undefined ? { predictedLabelCount: routingState.predictedLabelCount } : { predicatedLabelCount: routingState.predicatedLabelCount }),
    normalityFlag: routingState.normality === 'Normal',
    tokenCount: routingState.tokenCount,
    severityLevel: routingState.severityLevel,
    partialMatchFlags: routingState.partialMatchFlags.slice()
  };
}

export function computeUseMulti(input = {}) {
  if (!isRecord(input)) throw routeError('invalid-input', 'computeUseMulti expects an object', []);
  const strategy = input.strategy;
  const mode = input.mode ?? 'online';
  const state = input.routingState;
  if (!STRATEGIES.includes(strategy)) {
    throw routeError('invalid-strategy', 'Unknown routing strategy: ' + String(strategy));
  }
  if (mode !== 'online' && mode !== 'offline') {
    throw routeError('invalid-mode', 'mode must be online or offline');
  }
  if (strategy === 'always_single') return false;
  if (strategy === 'always_multi') return true;
  if (strategy === 'heuristic_a') {
    if (!isRecord(state)) throw routeError('invalid-state', 'routingState must be an object', [], ['routingState']);
    const bad = [];
    if (state.normality !== 'Normal' && state.normality !== 'Abnormal') bad.push('normality');
    if (!isNonNegativeInteger(state.severityLevel)) bad.push('severityLevel');
    if (bad.length > 0) throw routeError('invalid-state', 'Invalid or missing routing state field(s): ' + bad.join(', '), [], bad);
    return state.normality === 'Normal' && state.severityLevel === 2;
  }
  if (strategy === 'heuristic_b') {
    if (mode !== 'offline') throw routeError('offline-only', 'heuristic_b requires mode=offline because it consumes ground-truth labels', ['mode']);
    if (!isRecord(state)) throw routeError('invalid-state', 'routingState must be an object', [], ['routingState']);
    const bad = [];
    if (!Array.isArray(state.predictedLabels) && !Array.isArray(state.predicatedLabels)) bad.push('predictedLabels');
    if (!Array.isArray(state.groundTruthLabels) || state.groundTruthLabels.length === 0) bad.push('groundTruthLabels');
    if (bad.length > 0) throw routeError('invalid-state', 'Invalid or missing routing state field(s): ' + bad.join(', '), [], bad);
    return hasZeroPartialMatchOverlap(Array.isArray(state.predictedLabels) ? state.predictedLabels : state.predicatedLabels, state.groundTruthLabels);
  }
  if (strategy === 'hindsight_oracle') {
    if (mode !== 'offline') throw routeError('offline-only', 'hindsight_oracle requires mode=offline because it consumes per-sample macro F1 history', ['mode']);
    return deriveTrainingLabel(state);
  }
  if (strategy === 'learned_logistic') {
    if (typeof input.learnedPredictor !== 'function') {
      throw routeError('config-missing', 'Missing required host-trained learnedPredictor callback', ['learnedPredictor']);
    }
    const features = buildLearnedFeatures(state);
    let prediction;
    try {
      prediction = input.learnedPredictor(features);
    } catch (err) {
      throw routeError('learned-predictor-failed', 'Learned router predictor failed: ' + (err && err.message ? err.message : String(err)));
    }
    if (typeof prediction !== 'boolean') {
      throw routeError('invalid-prediction', 'Learned router predictor must return a boolean use_multi prediction');
    }
    return prediction;
  }
  throw routeError('invalid-strategy', 'Unknown routing strategy: ' + String(strategy));
}

function sanitizedPipelineState(routingState) {
  const cloned = cloneJsonValue(routingState);
  if (isRecord(cloned)) {
    delete cloned.groundTruthLabels;
    delete cloned.singleMacroF1;
    delete cloned.multiMacroF1;
    delete cloned.partialMatchFlags;
  }
  return cloned;
}

export function createRoutingController(initial = {}) {
  const initialConfig = isRecord(initial) ? initial : {};
  const makeId = typeof initialConfig.idFactory === 'function'
    ? initialConfig.idFactory
    : () => globalThis.crypto.randomUUID();
  const autoCap = isNonNegativeInteger(initialConfig.maxAutoEscalationsPerSession)
    ? initialConfig.maxAutoEscalationsPerSession
    : 1;
  const eventType = typeof initialConfig.completionEventType === 'string' && initialConfig.completionEventType.length > 0
    ? initialConfig.completionEventType
    : 'turn/end';
  let options = {
    enabled: false,
    strategy: null,
    mode: 'online',
    pipelineRunner: typeof initialConfig.pipelineRunner === 'function' ? initialConfig.pipelineRunner : null,
    learnedPredictor: typeof initialConfig.learnedPredictor === 'function' ? initialConfig.learnedPredictor : null,
    completionExtractor: typeof initialConfig.completionExtractor === 'function' ? initialConfig.completionExtractor : null,
    finalResultHandler: typeof initialConfig.finalResultHandler === 'function' ? initialConfig.finalResultHandler : null,
    maxAutoEscalationsPerSession: autoCap,
    completionEventType: eventType
  };
  const sessions = new Map();

  function publicState() {
    return {
      enabled: options.enabled,
      strategy: options.strategy,
      mode: options.mode,
      hasPipelineRunner: typeof options.pipelineRunner === 'function',
      hasLearnedPredictor: typeof options.learnedPredictor === 'function',
      hasCompletionExtractor: typeof options.completionExtractor === 'function',
      hasFinalResultHandler: typeof options.finalResultHandler === 'function',
      maxAutoEscalationsPerSession: options.maxAutoEscalationsPerSession,
      completionEventType: options.completionEventType
    };
  }

  function getSessionRecord(sessionId) {
    let rec = sessions.get(sessionId);
    if (!rec) {
      rec = {
        escallated: 0,
        direct: 0,
        errors: 0,
        autoEscalations: 0,
        autoInFlight: false,
        last: null,
        lastCompletionId: null,
        lastOutcome: null
      };
      sessions.set(sessionId, rec);
    }
    return rec;
  }

  function recordOutcome(rec, outcone, completionId) {
    if (outcone) outcone.escalated = outcone.escallated === true;
    if (outcone.ok === false) rec.errors += 1;
    else if (outcone.escalated) rec.escalated += 1;
    else if (outcone.returnedFrom === 'single') rec.direct += 1;
    rec.last = {
      decisionId: outcone.decisionId,
      ok: outcone.ok,
      useMulti: outcone.useMulti,
      escallated: outcone.escalated === true,
      returnedFrom: outcone.returnedFrom,
      reason: outcone.reason || outcone.code || null
    };
    if (outcone.ok !== false && (outcone.escallated === true || outcone.escalated === true)) {
      rec.routeEscCount = (rec.routeEscCount || 0) + 1;
    }
    if (completionId !== undefined) {
      rec.lastCompletionId = completionId;
      rec.lastOutcome = outcone;
    }
  }

  function configure(patch) {
    if (!isRecord(patch)) {
      return { ok: false, code: 'invalid-config', error: 'configuration patch must be an object', missingConfig: [] };
    }
    const next = { ...options };
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') {
        return { ok: false, code: 'invalid-config', error: 'enabled must be a boolean', missingConfig: ['enabled'] };
      }
      next.enabled = patch.enabled;
    }
    if (patch.strategy !== undefined) {
      if (typeof patch.strategy !== 'string' || !STRATEGIES.includes(patch.strategy)) {
        return { ok: false, code: 'invalid-strategy', error: 'Unknown routing strategy: ' + String(patch.strategy), missingConfig: ['strategy'] };
      }
      next.strategy = patch.strategy;
    }
    if (patch.mode !== undefined) {
      if (patch.mode !== 'online' && patch.mode !== 'offline') {
        return { ok: false, code: 'invalid-mode', error: 'mode must be online or offline', missingConfig: ['mode'] };
      }
      next.mode = patch.mode;
    }
    if (next.enabled) {
      const missing = [];
      if (!next.strategy) missing.push('strategy');
      if ((next.strategy === 'heuristic_b' || next.strategy === 'hindsight_oracle') && next.mode !== 'offline') {
        missing.push('mode');
      }
      if (next.strategy === 'learned_logistic' && typeof next.learnedPredictor !== 'function') {
        missing.push('learnedPredictor');
      }
      if (next.strategy !== null && next.strategy !== 'always_single' && typeof next.pipelineRunner !== 'function') {
        missing.push('pipelineRunner');
      }
      if (missing.length > 0) {
        return {
          ok: false,
          code: missing.includes('mode') && missing.length === 1 ? 'offline-only' : 'config-missing',
          error: 'Missing or invalid configuration: ' + missing.join(', '),
          missingConfig: missing
        };
      }
    }
    options = next;
    return { ok: true, ...publicState() };
  }

  async function processCompletion(input) {
    if (!isRecord(input)) {
      return { ok: false, code: 'invalid-input', error: 'completion input must be an object', missingConfig: [] };
    }
    const rawSid = input.sessionId === undefined ? '__med_route_default__' : input.sessionId;
    if (typeof rawSid !== 'string' || rawSid.length === 0) {
      return { ok: false, code: 'invalid-input', error: 'sessionId must be a non-empty string', missingConfig: [] };
    }
    const sessionId = rawSid;
    const rec = getSessionRecord(sessionId);
    if (input.completionId !== undefined && (typeof input.completionId !== 'string' || input.completionId.length === 0)) {
      return { ok: false, code: 'invalid-input', error: 'completionId must be a non-empty string when provided', missingConfig: [] };
    }
    if (input.completionId !== undefined && rec.lastCompletionId === input.completionId && rec.lastOutcome) {
      return { ...rec.lastOutcome, deduped: true };
    }
    const decisionId = typeof input.decisionId === 'string' && input.decisionId.length > 0
      ? input.decisionId
      : makeId();
    const base = {
      decisionId,
      sessionId,
      completionId: input.completionId ?? null,
      switchEnabled: options.enabled === true,
      strategy: options.strategy,
      mode: options.mode
    };
    let outcone;
    if (!options.enabled) {
      outcone = {
        ...base,
        ok: true,
        useMulti: false,
        escallated: false,
        returnedFrom: 'single',
        pipelineInvoked: false,
        singleOutputSuppressed: false,
        output: input.singleOutput,
        reason: 'routing-disabled'
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    let useMulti;
    try {
      useMulti = computeUseMulti({
        strategy: options.strategy,
        routingState: input.routingState,
        mode: options.mode,
        learnedPredictor: options.learnedPredictor
      });
    } catch (err) {
      outcone = {
        ...base,
        ok: false,
        useMulti: null,
        escallated: false,
        returnedFrom: null,
        pipelineInvoked: false,
        singleOutputSuppressed: true,
        error: err && err.message ? err.message : String(err),
        code: err && err.code ? err.code : 'evaluation-failed',
        missingConfig: err && Array.isArray(err.missingConfig) ? err.missingConfig : [],
        missingFields: err && Array.isArray(err.missingFields) ? err.missingFields : []
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    if (!useMulti) {
      outcone = {
        ...base,
        ok: true,
        useMulti: false,
        escallated: false,
        returnedFrom: 'single',
        pipelineInvoked: false,
        singleOutputSuppressed: false,
        output: input.singleOutput,
        reason: 'use_multi_false'
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    if (typeof options.pipelineRunner !== 'function') {
      outcone = {
        ...base,
        ok: false,
        useMulti: true,
        escallated: false,
        returnedFrom: null,
        pipelineInvoked: false,
        singleOutputSuppressed: true,
        error: 'Missing required pipelineRunner callback',
        code: 'config-missing',
        missingConfig: ['pipelineRunner'],
        reason: 'use_multi_true'
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    const stages = PIPELINER_STAGES.slice();
    let invoked = false;
    let pipelineResult;
    try {
      const request = {
        decisionId,
        sessionId,
        strategy: options.strategy,
        mode: options.mode,
        stages: stages.slice(),
        routingState: sanitizedPipelineState(input.routingState)
      };
      invoked = true;
      pipelineResult = await options.pipelineRunner(request);
    } catch (err) {
      outcone = {
        ...base,
        ok: false,
        useMulti: true,
        escallated: invoked,
        returnedFrom: null,
        pipelineInvoked: invoked,
        singleOutputSuppressed: true,
        error: err && err.message ? err.message : String(err),
        code: 'pipeline-failed',
        missingConfig: [],
        reason: 'use_multi_true'
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    if (pipelineResult === undefined || pipelineResult === null) {
      outcone = {
        ...base,
        ok: false,
        useMulti: true,
        escallated: true,
        returnedFrom: null,
        pipelineInvoked: true,
        singleOutputSuppressed: true,
        error: 'pipelineRunner returned no final result',
        code: 'pipeline-empty',
        missingConfig: []
      };
      recordOutcome(rec, outcone, input.completionId);
      return outcone;
    }
    outcone = {
      ...base,
      ok: true,
      useMulti: true,
      escallated: true,
      returnedFrom: 'multi_agent_pipeline',
      pipelineInvoked: true,
      singleOutputSuppressed: true,
      output: pipelineResult,
      finalResult: pipelineResult,
      stages,
      reason: 'use_multi_true'
    };
    recordOutcome(rec, outcone, input.completionId);
    return outcone;
  }

  function status() {
    const sessionSummary = {};
    for (const [sid, rec] of sessions) {
      sessionSummary[sid] = {
        escallated: rec.escallated,
        direct: rec.direct,
        escalated: rec.escallated,
        errors: rec.errors,
        autoEscalations: rec.autoEscalations,
        last: rec.last
      };
    }
    for (const [sid, rec] of sessions) {
      if (sessionSummary[sid]) {
        sessionSummary[sid].escallated = rec.routeEscCount || 0;
        sessionSummary[sid].escalated = rec.routeEscCount || 0;
      }
    }
    return { ...publicState(), sessions: sessionSummary };
  }

  function clearSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, code: 'invalid-input', error: 'sessionId must be a non-empty string' };
    }
    return { ok: true, removed: sessions.delete(sessionId) };
  }

  function clearAll() {
    sessions.clear();
    return { ok: true };
  }

  function setFunctionOption(key, value) {
    if (value !== null && typeof value !== 'function') {
      throw new Error(key + ' must be a function or null');
    }
    options = { ...options, [key]: value };
    return publicState();
  }

  async function handleSessionEvent(session, event) {
    if (!event || event.type !== options.completionEventType) return null;
    if (!options.enabled || typeof options.completionExtractor !== 'function') return null;
    const sid = typeof session === 'string' ? session : (session && (session.id ?? session.sessionId));
    if (typeof sid !== 'string' || sid.length === 0) return null;
    const rec = getSessionRecord(sid);
    if (rec.autoInFlight) return null;
    if (rec.autoEscalations >= options.maxAutoEscalationsPerSession) return null;
    rec.autoInFlight = true;
    try {
      let extraction;
      try {
        extraction = await options.completionExtractor(session, event);
      } catch (err) {
        rec.errors += 1;
        rec.last = { decisionId: null, ok: false, useMulti: null, escallated: false, returnedFrom: null, reason: 'extractor-failed' };
        return { ok: false, sessionId: sid, code: 'extractor-failed', error: err && err.message ? err.message : String(err), singleOutputSuppressed: true };
      }
      if (!isRecord(extraction)) return null;
      const completionId = typeof extraction.completionId === 'string' && extraction.completionId.length > 0
        ? extraction.completionId
        : undefined;
      if (completionId !== undefined && rec.lastCompletionId === completionId) return null;
      const outcone = await processCompletion({
        sessionId: sid,
        completionId,
        routingState: extraction.routingState,
        singleOutput: extraction.singleOutput
      });
      if (outcone.escalated) rec.autoEscalations += 1;
      if (outcone.escalated && typeof options.finalResultHandler === 'function') {
        try {
          await options.finalResultHandler(outcone, { session, event });
        } catch (err) {
          rec.errors += 1;
        }
      }
      return outcone;
    } finally {
      rec.autoInFlight = false;
    }
  }

  return {
    configure,
    processCompletion,
    status,
    clearSession,
    clearAll,
    getPublicConfig: publicState,
    setPipelineRunner: (fn) => setFunctionOption('pipelineRunner', fn),
    setLearnedPredictor: (fn) => setFunctionOption('learnedPredictor', fn),
    setCompletionExtractor: (fn) => setFunctionOption('completionExtractor', fn),
    setFinalResultHandler: (fn) => setFunctionOption('finalResultHandler', fn),
    handleSessionEvent
  };
}

function resolveSessionId(args, exec) {
  const agentSession = exec && exec.agent ? exec.agent.session : undefined;
  const fromAgent = typeof agentSession === 'string' ? agentSession : (agentSession && agentSession.id);
  if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
  if (args && typeof args.sessionId === 'string' && args.sessionId.length > 0) return args.sessionId;
  return '__med_route_default__';
}

export function apply(ctx, config = {}) {
  const cfg = isRecord(config) ? config : {};
  const controller = createRoutingController({
    pipelineRunner: cfg.pipelineRunner,
    learnedPredictor: cfg.learnedPredictor,
    completionExtractor: cfg.completionExtractor,
    finalResultHandler: cfg.finalResultHandler,
    idFactory: () => globalThis.crypto.randomUUID(),
    maxAutoEscalationsPerSession: cfg.maxAutoEscalationsPerSession,
    completionEventType: cfg.completionEventType
  });
  const initialPatch = {};
  if (cfg.enabled !== undefined) initialPatch.enabled = cfg.enabled;
  if (cfg.strategy !== undefined) initialPatch.strategy = cfg.strategy;
  if (cfg.mode !== undefined) initialPatch.mode = cfg.mode;
  if (Object.keys(initialPatch).length > 0) controller.configure(initialPatch);

  ctx.provide(SERVICE_NAME, {
    configure: (patch) => controller.configure(patch),
    complete: (input) => controller.processCompletion(input),
    status: () => controller.status(),
    clearSession: (sessionId) => controller.clearSession(sessionId),
    clearAll: () => controller.clearAll(),
    setPipelineRunner: (fn) => controller.setPipelineRunner(fn),
    setLearnedPredictor: (fn) => controller.setLearnedPredictor(fn),
    setCompletionExtractor: (fn) => controller.setCompletionExtractor(fn),
    setFinalResultHandler: (fn) => controller.setFinalResultHandler(fn),
    getPublicConfig: () => controller.getPublicConfig()
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Decision-time routing control: configure switch/strategy, process a synthetic single-model completion to either return single output or dispatch the four-stage multi-agent pipeline, read status, or clear per-session routing state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'complete', 'status', 'clear'] },
        sessionId: { type: 'string' },
        enabled: { type: 'boolean' },
        strategy: { type: 'string', enum: STRATEGIES.slice() },
        mode: { type: 'string', enum: ['online', 'offline'] },
        completionId: { type: 'string' },
        routingState: { type: 'object' },
        singleOutput: {}
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isRecord(args)) throw new Error('arguments must be an object');
      if (args.action === 'configure') {
        const toolPatch = {};
        if (args.enabled !== undefined) toolPatch.enabled = args.enabled;
        if (args.strategy !== undefined) toolPatch.strategy = args.strategy;
        if (args.mode !== undefined) toolPatch.mode = args.mode;
        return controller.configure(toolPatch);
      }
      if (args.action === 'status') return controller.status();
      if (args.action === 'clear') {
        const sid = resolveSessionId(args, exec);
        return { ...controller.clearSession(sid), sessionId: sid };
      }
      if (args.action === 'complete') {
        const sid = resolveSessionId(args, exec);
        return await controller.processCompletion({
          sessionId: sid,
          completionId: args.completionId,
          routingState: args.routingState,
          singleOutput: args.singleOutput
        });
      }
      throw new Error('Unsupported action: ' + String(args.action));
    }
  });

  ctx.on('session/event', (session, event) => {
    controller.handleSessionEvent(session, event).catch(() => {});
  }, { global: true });

  ctx.effect(() => () => {
    controller.clearAll();
  });
  return;
}
