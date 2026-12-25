// LOCKED: false
export const name = 'debate-consensus-round-control';
export const inject = ['tools'];
export const TOOL_NAME = 'debate-round-gate';
export const SERVICE_NAME = 'debateConsensusRoundControl';
const defaultScope = 'default';

function isNumeric(value) {
  return typeof value === 'number' && value - value === 0;
}

function isPositiveInteger(value) {
  return isNumeric(value) && value >= 1 && value % 1 === 0;
}

export function averageAgentScores(agentScores) {
  if (agentScores === null || typeof agentScores !== 'object' || Array.isArray(agentScores)) return null;
  const keys = Object.keys(agentScores);
  if (keys.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const value = agentScores[keys[i]];
    if (!isNumeric(value)) return null;
    sum += value;
  }
  if (!isNumeric(sum)) return null;
  const mean = sum / keys.length;
  return isNumeric(mean) ? mean : null;
}

function cloneRecord(state) {
  if (state === null || state === undefined) return null;
  return {
    sampleId: state.sampleId,
    maxRounds: state.maxRounds ?? null,
    lastRound: state.lastRound,
    stopped: state.stopped === true,
    stopRound: state.stopRound ?? null,
    stopReason: state.stopReason ?? null,
    finalResult: state.finalResult ?? null
  };
}

function normalizeConfig(config) {
  if (config === undefined || config === null) return { ok: true, enabled: true, maxRounds: undefined };
  if (typeof config !== 'object' || Array.isArray(config)) return { ok: false, message: 'config must be an object' };
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') return { ok: false, message: 'config.enabled must be a boolean' };
  if (config.maxRounds !== undefined && !isPositiveInteger(config.maxRounds)) return { ok: false, message: 'config.maxRounds must be a positive integer' };
  return { ok: true, enabled: config.enabled !== false, maxRounds: config.maxRounds };
}

function rejectResult(state, reason, missing, message) {
  const decision = {
    ok: false,
    action: 'rejected',
    reason,
    stop: null,
    finalResult: null,
    nextRound: null,
    record: cloneRecord(state)
  };
  if (Array.isArray(missing) && missing.length > 0) decision.missing = missing;
  if (typeof message === 'string' && message.length > 0) decision.message = message;
  return { decision, nextState: state };
}

export function applyRoundGate(state, input, config) {
  const prior = state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  const configInfo = normalizeConfig(config);
  if (!configInfo.ok) return rejectResult(prior, 'invalid-config', [], configInfo.message);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return rejectResult(prior, 'invalid-input', ['input'], 'round event must be an object');
  }
  if (typeof input.sampleId !== 'string' || input.sampleId.length === 0) {
    return rejectResult(prior, 'invalid-input', ['sampleId'], 'sampleId must be a non-empty string');
  }
  if (!isPositiveInteger(input.round)) {
    return rejectResult(prior, 'invalid-input', ['round'], 'round must be a positive integer');
  }
  if (typeof input.consensus !== 'boolean') {
    return rejectResult(prior, 'invalid-input', ['consensus'], 'consensus must be a boolean');
  }
  if (configInfo.enabled === false || input.enabled === false) {
    return {
      decision: { ok: true, action: 'control-disabled', stop: false, finalResult: null, nextRound: null, record: null },
      nextState: prior
    };
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    return rejectResult(prior, 'invalid-input', ['enabled'], 'enabled must be a boolean');
  }
  if (prior && prior.sampleId !== input.sampleId) {
    return rejectResult(prior, 'sample-id-conflict', ['sampleId'], 'state sampleId does not match input sampleId');
  }
  if (prior && prior.stopped === true) {
    const record = cloneRecord(prior);
    return {
      decision: { ok: true, action: 'already-stopped', stop: true, finalResult: record.finalResult, nextRound: null, record },
      nextState: prior
    };
  }
  if (prior && input.round <= prior.lastRound) {
    return rejectResult(prior, 'round-not-increasing', ['round'], 'round must be larger than the last processed round');
  }
  if (input.maxRounds !== undefined && !isPositiveInteger(input.maxRounds)) {
    return rejectResult(prior, 'invalid-input', ['maxRounds'], 'maxRounds must be a positive integer');
  }
  if (prior && input.maxRounds !== undefined && input.maxRounds !== prior.maxRounds) {
    return rejectResult(prior, 'max-rounds-conflict', ['maxRounds'], 'maxRounds differs from the active run configuration');
  }
  const maxRounds = prior
    ? prior.maxRounds
    : (input.maxRounds !== undefined ? input.maxRounds : (configInfo.maxRounds !== undefined ? configInfo.maxRounds : null));
  if (input.consensus === true) {
    if (!isNumeric(input.consensusValue)) {
      return rejectResult(prior, input.consensusValue === undefined ? 'missing-consensus-value' : 'invalid-consensus-value', ['consensusValue'], 'consensusValue must be a finite number when consensus is reached');
    }
    const nextState = {
      sampleId: input.sampleId,
      maxRounds,
      lastRound: input.round,
      stopped: true,
      stopRound: input.round,
      stopReason: 'consensus',
      finalResult: input.consensusValue
    };
    const record = cloneRecord(nextState);
    return {
      decision: { ok: true, action: 'stop-consensus', stop: true, finalResult: record.finalResult, nextRound: null, record },
      nextState
    };
  }
  if (maxRounds === null) {
    return rejectResult(prior, 'missing-max-rounds', ['maxRounds'], 'maxRounds must be supplied in run input or plugin config');
  }
  if (input.round >= maxRounds) {
    const mean = averageAgentScores(input.agentScores);
    if (mean === null) {
      return rejectResult(prior, input.agentScores === undefined ? 'missing-agent-scores' : 'invalid-agent-scores', ['agentScores'], 'agentScores must be a non-empty map of finite numbers at MAX rounds without consensus');
    }
    const nextState = {
      sampleId: input.sampleId,
      maxRounds,
      lastRound: input.round,
      stopped: true,
      stopRound: input.round,
      stopReason: 'max-rounds',
      finalResult: mean
    };
    const record = cloneRecord(nextState);
    return {
      decision: { ok: true, action: 'stop-max-average', stop: true, finalResult: record.finalResult, nextRound: null, record },
      nextState
    };
  }
  const nextState = {
    sampleId: input.sampleId,
    maxRounds,
    lastRound: input.round,
    stopped: false,
    stopRound: null,
    stopReason: null,
    finalResult: null
  };
  const record = cloneRecord(nextState);
  return {
    decision: { ok: true, action: 'continue', stop: false, finalResult: null, nextRound: input.round + 1, record },
    nextState
  };
}

export function extractRoundInput(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null;
  const direct = event.debateRound;
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  const data = event.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const marked = data.debateRound;
    if (marked && typeof marked === 'object' && !Array.isArray(marked)) return marked;
    if (event.type === 'debate/round-end') return data;
  }
  if (event.type === 'debate/round-end' && event.sampleId !== undefined && event.round !== undefined) return event;
  return null;
}

export function apply(ctx, config = {}) {
  const runtimeConfig = config ?? {};
  const stores = new Map();

  function scopeOf(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : defaultScope;
  }

  function processForScope(sessionId, input) {
    const scope = scopeOf(sessionId);
    const store = stores.get(scope);
    const sampleId = input && typeof input === 'object' && typeof input.sampleId === 'string' ? input.sampleId : null;
    const prior = store && sampleId !== null ? (store.get(sampleId) ?? null) : null;
    const gate = applyRoundGate(prior, input, runtimeConfig);
    if (sampleId !== null && gate.nextState) {
      let target = stores.get(scope);
      if (!target) {
        target = new Map();
        stores.set(scope, target);
      }
      target.set(sampleId, gate.nextState);
    }
    return gate.decision;
  }

  const service = {
    processRound(sessionId, input) {
      return processForScope(sessionId, input);
    },
    getRecord(sessionId, sampleId) {
      const store = stores.get(scopeOf(sessionId));
      if (!store || typeof sampleId !== 'string' || sampleId.length === 0) return null;
      return cloneRecord(store.get(sampleId) ?? null);
    },
    clearSession(sessionId) {
      return stores.delete(scopeOf(sessionId));
    }
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Record one abstract debate round and enforce consensus or MAX-round stopping: stop on consensus with the agreed value, otherwise at MAX stop with the arithmetic mean of agent scores, otherwise continue. maxRounds must come from input or plugin config; enabled=false or config.enabled=false turns the gate off.',
    parameters: {
      type: 'object',
      properties: {
        sampleId: { type: 'string', minLength: 1 },
        round: { type: 'integer', minimum: 1 },
        consensus: { type: 'boolean' },
        consensusValue: { type: 'number' },
        consensus: { type: 'boolean' },
        consensuseValue: { type: 'number' },
        agentScores: { type: 'object', additionalProperties: { type: 'number' } },
        maxRounds: { type: 'integer', minimum: 1 },
        enabled: { type: 'boolean' }
      },
      required: ['sampleId', 'round', 'consensus']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const session = exec?.agent?.session;
      const sessionId = typeof session === 'string' ? session : session?.id;
      return processForScope(sessionId, args);
    }
  });

  ctx.on('session/event', (session, event) => {
    const roundInput = extractRoundInput(event);
    if (!roundInput) return;
    processForScope(session?.id, roundInput);
  }, { global: true });

  ctx.effect(() => () => {
    stores.clear();
  });
}