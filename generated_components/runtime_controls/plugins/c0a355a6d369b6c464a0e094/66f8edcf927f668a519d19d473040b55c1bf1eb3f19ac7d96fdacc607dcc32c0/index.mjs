// LOCKED: false
export const name = 'reasoning-step-limit-stop';
export const inject = [];

const STEP_END_TYPES = new Set(['step/end', 'step/complete', 'step/completed', 'step/finished']);

export function validateMaxSteps(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 20) {
    throw new Error('reasoning-step-limit-stop: maxReasoningSteps must be an integer from 1 to 20');
  }
  return value;
}

export function createRunState(options = {}) {
  const rawMax = options.maxSteps !== undefined ? options.maxSteps : options.maxReasoningSteps;
  const hasMax = rawMax !== undefined && rawMax !== null;
  const state = {
    count: 0,
    maxSteps: hasMax ? validateMaxSteps(rawMax) : null,
    isEnabled: options.isEnabled !== false && options.enabled !== false,
    hasAnswer: options.hasAnswer === true,
    answer: typeof options.answer === 'string' && options.answer.length > 0 ? options.answer : null,
    stopped: false,
    status: hasMax ? 'running' : 'missing-config',
    missingConfig: hasMax ? null : 'maxReasoningSteps'
  };
  if (state.answer !== null) state.hasAnswer = true;
  return state;
}

export function applyReasoningStep(previousState, input = {}) {
  if (!previousState || typeof previousState !== 'object') {
    throw new Error('reasoning-step-limit-stop: previousState is required');
  }
  if (previousState.stopped) {
    return {
      state: { ...previousState },
      decision: {
        allowed: false,
        stop: true,
        reason: 'already-stopped',
        status: previousState.status,
        count: previousState.count,
        maxSteps: previousState.maxSteps,
        preservedAnswer: previousState.answer
      }
    };
  }
  const next = { ...previousState, count: previousState.count + 1 };
  if (input.hasAnswer === true) next.hasAnswer = true;
  if (typeof input.answer === 'string' && input.answer.length > 0) {
    next.answer = input.answer;
    next.hasAnswer = true;
  }
  if (next.maxSteps === null || next.maxSteps === undefined) {
    next.status = 'missing-config';
    next.missingConfig = 'maxReasoningSteps';
    return {
      state: next,
      decision: {
        allowed: true,
        stop: false,
        reason: 'missing-config',
        status: next.status,
        count: next.count,
        maxSteps: null,
        preservedAnswer: next.answer
      }
    };
  }
  next.missingConfig = null;
  if (next.isEnabled === false) {
    next.status = 'running';
    return {
      state: next,
      decision: {
        allowed: true,
        stop: false,
        reason: 'disabled',
        status: next.status,
        count: next.count,
        maxSteps: next.maxSteps,
        preservedAnswer: next.answer
      }
    };
  }
  if (next.count >= next.maxSteps) {
    next.stopped = true;
    next.status = next.hasAnswer ? 'stopped-with-answer' : 'no-answer';
    return {
      state: next,
      decision: {
        allowed: false,
        stop: true,
        reason: next.hasAnswer ? 'limit-with-answer' : 'limit-without-answer',
        status: next.status,
        count: next.count,
        maxSteps: next.maxSteps,
        preservedAnswer: next.answer
      }
    };
  }
  next.status = 'running';
  return {
    state: next,
    decision: {
      allowed: true,
      stop: false,
      reason: 'below-limit',
      status: next.status,
      count: next.count,
      maxSteps: next.maxSteps,
      preservedAnswer: next.answer
    }
  };
}

export function extractStepInput(event) {
  const result = { hasAnswer: false, answer: null, maxSteps: undefined, isEnabled: undefined };
  const layers = [event, event?.data, event?.payload];
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    if (typeof layer.hasAnswer === 'boolean') result.hasAnswer = layer.hasAnswer;
    if (typeof layer.answer === 'string' && layer.answer.length > 0) result.answer = layer.answer;
    const candidateMax = layer.maxReasoningSteps !== undefined ? layer.maxReasoningSteps : layer.maxSteps;
    if (candidateMax !== undefined) result.maxSteps = candidateMax;
    if (typeof layer.isEnabled === 'boolean') result.isEnabled = layer.isEnabled;
    else if (typeof layer.enabled === 'boolean') result.isEnabled = layer.enabled;
  }
  return result;
}

export function isStepEndEvent(event) {
  return Boolean(event && STEP_END_TYPES.has(event.type));
}

export function apply(ctx, config = {}) {
  const defaultMax = config?.maxReasoningSteps !== undefined ? validateMaxSteps(config.maxReasoningSteps) : null;
  const defaultEnabled = config?.isEnabled !== false && config?.enabled !== false;
  const states = new Map();
  const agents = new Map();

  const snapshot = (state) => (state ? { ...state } : null);

  function requireSessionId(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('reasoning-step-limit-stop: sessionId must be a non-empty string');
    }
  }

  function rememberAgent(sessionId, agent) {
    if (typeof sessionId === 'string' && sessionId.length > 0 && agent && typeof agent === 'object') {
      agents.set(sessionId, agent);
    }
  }

  function requestCancel(sessionId) {
    const agent = agents.get(sessionId);
    if (!agent || typeof agent.cancel !== 'function') return false;
    try {
      const pending = agent.cancel();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      return true;
    } catch (error) {
      return false;
    }
  }

  function ensure(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = createRunState({ maxSteps: defaultMax ?? undefined, isEnabled: defaultEnabled });
      states.set(sessionId, state);
    }
    return state;
  }

  function configureRun(sessionId, options = {}) {
    requireSessionId(sessionId);
    const current = ensure(sessionId);
    const next = { ...current };
    if (options.maxSteps !== undefined || options.maxReasoningSteps !== undefined) {
      next.maxSteps = validateMaxSteps(options.maxSteps !== undefined ? options.maxSteps : options.maxReasoningSteps);
    }
    if (typeof options.isEnabled === 'boolean') next.isEnabled = options.isEnabled;
    else if (typeof options.enabled === 'boolean') next.isEnabled = options.enabled;
    if (typeof options.hasAnswer === 'boolean') next.hasAnswer = options.hasAnswer;
    if (typeof options.answer === 'string' && options.answer.length > 0) {
      next.answer = options.answer;
      next.hasAnswer = true;
    }
    if (next.maxSteps === null || next.maxSteps === undefined) {
      next.status = 'missing-config';
      next.missingConfig = 'maxReasoningSteps';
    } else if (!next.stopped) {
      next.status = 'running';
      next.missingConfig = null;
    }
    states.set(sessionId, next);
    return snapshot(next);
  }

  function recordStep(sessionId, input = {}) {
    requireSessionId(sessionId);
    const state = ensure(sessionId);
    const result = applyReasoningStep(state, input);
    states.set(sessionId, result.state);
    const cancelRequested = result.decision.stop ? requestCancel(sessionId) : false;
    return {
      ...snapshot(result.state),
      decision: { ...result.decision, cancelRequested }
    };
  }

  function getRun(sessionId) {
    return snapshot(states.get(sessionId));
  }

  function clearRun(sessionId) {
    states.delete(sessionId);
    return true;
  }

  ctx.on('agent/created', ({ agent } = {}) => {
    const id = agent?.id ?? agent?.session?.id;
    rememberAgent(id, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0 || !event) return;
    if (event.agent) rememberAgent(sessionId, event.agent);
    if (!isStepEndEvent(event)) return;
    const input = extractStepInput(event);
    if (input.maxSteps !== undefined || typeof input.isEnabled === 'boolean') {
      try {
        configureRun(sessionId, input);
      } catch (error) {
        const state = ensure(sessionId);
        states.set(sessionId, {
          ...state,
          status: 'invalid-config',
          missingConfig: 'maxReasoningSteps',
          stopped: false
        });
        return;
      }
    }
    recordStep(sessionId, input);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agents.clear();
  });

  ctx.provide('reasoningStepLimitStop', {
    configureRun,
    recordStep,
    getRun,
    clearRun
  });
}
