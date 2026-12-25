// LOCKED: false
export const name = 'terminate-run-on-step-completion';
export const inject = [];
export const SERVICE_NAME = 'terminateRunOnStepCompletion';

export function normalizeRequiredSteps(requiredSteps) {
  if (!Array.isArray(requiredSteps) || requiredSteps.length === 0) {
    throw new TypeError('requiredSteps must be a non-empty array of step ids');
  }
  const seen = new Set();
  const normalized = [];
  for (const step of requiredSteps) {
    if (typeof step !== 'string' || step.trim().length === 0) {
      throw new TypeError('each required step id must be a non-empty string');
    }
    if (seen.has(step)) {
      throw new TypeError('required step ids must be unique');
    }
    seen.add(step);
    normalized.push(step);
  }
  return normalized;
}

export function createRunState(sessionId, requiredSteps) {
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
    throw new TypeError('sessionId must be a non-empty string');
  }
  return {
    sessionId,
    requiredSteps: normalizeRequiredSteps(requiredSteps),
    completedSteps: [],
    terminated: false,
    cancellationRequested: false,
  };
}

export function allStepsCompleted(state) {
  if (!state || !Array.isArray(state.requiredSteps) || state.requiredSteps.length === 0 || !Array.isArray(state.completedSteps)) {
    return false;
  }
  const completed = new Set(state.completedSteps);
  for (const step of state.requiredSteps) {
    if (!completed.has(step)) return false;
  }
  return true;
}

export function canNavigate(state) {
  return !(state && state.terminated === true);
}

export function applyStepCompletion(state, stepId) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.requiredSteps) || state.requiredSteps.length === 0 || !Array.isArray(state.completedSteps) || typeof state.terminated !== 'boolean') {
    throw new TypeError('state must be a configured run state');
  }
  if (typeof stepId !== 'string' || stepId.trim().length === 0) {
    throw new TypeError('stepId must be a non-empty string');
  }
  if (!state.requiredSteps.includes(stepId)) {
    throw new TypeError('stepId is not prescribed: ' + stepId);
  }
  if (state.terminated) {
    return { state, triggered: false };
  }
  const completedSteps = state.completedSteps.includes(stepId) ? state.completedSteps : [...state.completedSteps, stepId];
  const candidate = { ...state, completedSteps };
  if (!allStepsCompleted(candidate)) {
    return { state: candidate, triggered: false };
  }
  return { state: { ...candidate, terminated: true }, triggered: true };
}

function agentSessionId(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
  if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) return agent.session.id;
  return null;
}

export function apply(ctx, config = {}) {
  const runStates = new Map();
  const agents = new Map();
  const cancelGates = new Map();

  function snapshotOf(sessionId) {
    const state = runStates.get(sessionId);
    if (!state) return null;
    const agent = agents.get(sessionId);
    const attached = agent !== undefined;
    return {
      sessionId,
      requiredSteps: state.requiredSteps.slice(),
      completedSteps: state.completedSteps.slice(),
      terminated: state.terminated,
      navigationBlocked: state.terminated,
      agentAttached: attached,
      cancellationRequested: attached && state.cancellationRequested === true,
    };
  }

  function restoreCancelGate(sessionId) {
    const gate = cancelGates.get(sessionId);
    if (!gate) return;
    cancelGates.delete(sessionId);
    try {
      if (gate.agent && gate.agent.cancel === gate.wrapper) {
        gate.agent.cancel = gate.raw;
      }
    } catch (error) {
      return;
    }
  }

  function installCancelGate(sessionId, agent) {
    const existing = cancelGates.get(sessionId);
    if (existing && existing.agent === agent) return existing;
    if (existing) restoreCancelGate(sessionId);
    const raw = agent.cancel;
    const gate = { agent, raw, wrapper: null, allow: false, done: false, lastResult: undefined };
    const wrapper = function (...args) {
      if (gate.allow !== true || gate.done === true) return gate.lastResult;
      gate.allow = false;
      gate.done = true;
      const result = raw.apply(this, args);
      gate.lastResult = result;
      return result;
    };
    gate.wrapper = wrapper;
    try {
      agent.cancel = wrapper;
    } catch (error) {
      return null;
    }
    cancelGates.set(sessionId, gate);
    return gate;
  }

  function enforceTermination(sessionId) {
    const state = runStates.get(sessionId);
    if (!state || state.terminated !== true) return false;
    if (state.cancellationRequested === true) return false;
    const agent = agents.get(sessionId);
    if (!agent || typeof agent.cancel !== 'function') return false;
    const gate = installCancelGate(sessionId, agent);
    state.cancellationRequested = true;
    try {
      if (gate) {
        gate.allow = true;
        agent.cancel();
        return true;
      }
      agent.cancel();
      return true;
    } catch (error) {
      return false;
    } finally {
      if (gate) gate.allow = false;
    }
  }

  const service = {
    startRun(sessionId, requiredSteps) {
      runStates.set(sessionId, createRunState(sessionId, requiredSteps));
      return snapshotOf(sessionId);
    },
    completeStep(sessionId, stepId) {
      const current = runStates.get(sessionId);
      if (!current) {
        throw new Error('requiredSteps is not configured for session: ' + String(sessionId));
      }
      const stepResult = applyStepCompletion(current, stepId);
      runStates.set(sessionId, stepResult.state);
      if (stepResult.triggered) enforceTermination(sessionId);
      return snapshotOf(sessionId);
    },
    readRunState(sessionId) {
      return snapshotOf(sessionId);
    },
    isNavigationBlocked(sessionId) {
      const state = runStates.get(sessionId);
      return state ? state.terminated : false;
    },
    clearRun(sessionId) {
      runStates.delete(sessionId);
      restoreCancelGate(sessionId);
      agents.delete(sessionId);
    },
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.on('agent/created', (payload) => {
    const agent = payload ? payload.agent : null;
    const sessionId = agentSessionId(agent);
    if (!sessionId) return;
    agents.set(sessionId, agent);
    enforceTermination(sessionId);
  }, { global: true });

  ctx.on('session/event', (session) => {
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    if (!sessionId) return;
    if (!runStates.has(sessionId)) return;
    enforceTermination(sessionId);
  }, { global: true });

  ctx.effect(() => () => {
    for (const sessionId of [...cancelGates.keys()]) {
      restoreCancelGate(sessionId);
    }
    runStates.clear();
    agents.clear();
  });
}
