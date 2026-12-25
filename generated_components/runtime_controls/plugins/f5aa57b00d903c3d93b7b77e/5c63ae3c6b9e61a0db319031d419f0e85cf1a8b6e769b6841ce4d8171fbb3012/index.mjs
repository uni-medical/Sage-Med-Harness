// LOCKED: false
export const name = 'episode-termination-control';
export const inject = ['agents', 'tools'];

export function parseMaxInteractions(value) {
  if (value === undefined || value === null) {
    return { hasMaxInteractions: false, maxInteractions: null, missingConfig: 'maxInteractions' };
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error('config.maxInteractions must be a positive integer when provided');
  }
  return { hasMaxInteractions: true, maxInteractions: value, missingConfig: null };
}

export function evaluateTermination(input = {}) {
  if (input === null || typeof input !== 'object') {
    throw new Error('input must be an object');
  }
  const { terminated = false, taskCompleted = false, stepsExecuted = 0, maxInteractions = null } = input;
  if (typeof terminated !== 'boolean' || typeof taskCompleted !== 'boolean') {
    throw new Error('terminated and taskCompleted must be booleans');
  }
  if (!Number.isInteger(stepsExecuted) || stepsExecuted < 0) {
    throw new Error('stepsExecuted must be a non-negative integer');
  }
  if (maxInteractions !== null && (!Number.isInteger(maxInteractions) || maxInteractions <= 0)) {
    throw new Error('maxInteractions must be null or a positive integer');
  }
  if (terminated) {
    return { terminated: true, trigger: 'already-terminated', reason: 'episode already terminated' };
  }
  if (taskCompleted) {
    return { terminated: true, trigger: 'task-completion', reason: 'task completion event observed' };
  }
  if (maxInteractions !== null && stepsExecuted >= maxInteractions) {
    return { terminated: true, trigger: 'interaction-budget', reason: `stepsExecuted ${stepsExecuted} reached maxInteractions ${maxInteractions}` };
  }
  return { terminated: false, trigger: null, reason: 'neither task completion nor interaction budget reached' };
}

export function transitionEpisodeState(state, event, options = {}) {
  if (state !== null && state !== undefined && typeof state !== 'object') {
    throw new Error('state must be an object or null/undefined');
  }
  if (event === null || typeof event !== 'object') {
    throw new Error('event must be an object');
  }
  const maxInteractions = options?.maxInteractions ?? null;
  if (maxInteractions !== null && (!Number.isInteger(maxInteractions) || maxInteractions <= 0)) {
    throw new Error('options.maxInteractions must be null or a positive integer');
  }
  const type = event.type;
  if (type === 'reset') {
    return { sessionId: state?.sessionId ?? event.sessionId ?? null, terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  }
  if (type !== 'task-completed' && type !== 'step') {
    throw new Error(`unknown episode event type: ${String(type)}`);
  }
  let delta = null;
  if (type === 'step') {
    delta = event.delta === undefined ? 1 : event.delta;
    if (!Number.isInteger(delta) || delta < 1) {
      throw new Error('step delta must be a positive integer');
    }
  }
  const base = {
    ...(state && typeof state === 'object' ? state : {}),
    sessionId: state?.sessionId ?? event.sessionId ?? null,
    terminated: state?.terminated === true,
    taskCompleted: state?.taskCompleted === true,
    stepsExecuted: Number.isInteger(state?.stepsExecuted) ? state.stepsExecuted : 0,
    trigger: state?.trigger ?? null,
    reason: state?.reason ?? null,
  };
  if (base.terminated) {
    return base;
  }
  if (type === 'task-completed') {
    base.taskCompleted = true;
  } else {
    base.stepsExecuted += delta;
  }
  const decision = evaluateTermination({ terminated: base.terminated, taskCompleted: base.taskCompleted, stepsExecuted: base.stepsExecuted, maxInteractions });
  if (decision.terminated) {
    base.terminated = true;
    base.trigger = decision.trigger;
    base.reason = decision.reason;
  } else {
    base.trigger = null;
    base.reason = null;
  }
  return base;
}

export function apply(ctx, config = {}) {
  const parsed = parseMaxInteractions(config?.maxInteractions);
  const episodes = new Map();
  const agents = new Map();

  function makeState(sessionId) {
    return { sessionId, terminated: false, taskCompleted: false, stepsExecuted: 0, trigger: null, reason: null };
  }

  function ensureEpisode(sessionId) {
    let state = episodes.get(sessionId);
    if (state === undefined) {
      state = makeState(sessionId);
      episodes.set(sessionId, state);
    }
    return state;
  }

  function cancelAgent(sessionId) {
    const entry = agents.get(sessionId);
    if (entry === undefined || typeof entry.agent?.cancel !== 'function') {
      return;
    }
    try {
      const result = entry.agent.cancel();
      if (result && typeof result.then === 'function') {
        result.then(() => {}, () => {});
      }
      entry.cancelRequested = true;
      entry.cancelError = null;
    } catch (error) {
      entry.cancelRequested = false;
      entry.cancelError = String(error?.message ?? error);
    }
  }

  function statusFor(sessionId) {
    const state = episodes.get(sessionId) ?? makeState(sessionId);
    const entry = agents.get(sessionId);
    return {
      sessionId,
      terminated: state.terminated === true,
      taskCompleted: state.taskCompleted === true,
      stepsExecuted: state.stepsExecuted,
      trigger: state.trigger,
      reason: state.reason,
      maxInteractions: parsed.maxInteractions,
      hasMaxInteractions: parsed.hasMaxInteractions,
      missingConfig: parsed.missingConfig,
      agentBound: Boolean(entry?.agent),
      cancelRequested: entry?.cancelRequested === true,
      cancelError: entry?.cancelError ?? null,
    };
  }

  function report(sessionId, eventType, stepDelta) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId must be a non-empty string');
    }
    if (eventType !== 'task-completed' && eventType !== 'step' && eventType !== 'reset') {
      throw new Error('event must be one of: task-completed, step, reset');
    }
    if (stepDelta !== undefined && (!Number.isInteger(stepDelta) || stepDelta < 1)) {
      throw new Error('stepDelta must be a positive integer when provided');
    }
    const previous = ensureEpisode(sessionId);
    const event = { type: eventType };
    if (eventType === 'step' && stepDelta !== undefined) {
      event.delta = stepDelta;
    }
    const next = transitionEpisodeState(previous, event, { maxInteractions: parsed.maxInteractions });
    episodes.set(sessionId, next);
    if (next.terminated === true && previous.terminated !== true) {
      cancelAgent(sessionId);
    } else if (eventType === 'reset') {
      const entry = agents.get(sessionId);
      if (entry !== undefined) {
        entry.cancelRequested = false;
        entry.cancelError = null;
      }
    }
    return statusFor(sessionId);
  }

  function guardAgent(agent, sessionId) {
    if (agent === null || typeof agent !== 'object' || agent.__episodeTerminationControlGuarded === true) {
      return;
    }
    const originalFollowup = agent.followup;
    if (typeof originalFollowup !== 'function') {
      return;
    }
    try {
      Object.defineProperty(agent, '__episodeTerminationControlGuarded', { value: true, enumerable: false, configurable: true });
      agent.followup = function (...args) {
        const state = episodes.get(sessionId);
        if (state?.terminated === true) {
          return undefined;
        }
        return originalFollowup.apply(this, args);
      };
    } catch {}
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    const episodeId = agent?.id ?? payload?.sessionId;
    if (agent === null || typeof agent !== 'object' || typeof episodeId !== 'string' || episodeId.length === 0) {
      return;
    }
    ensureEpisode(episodeId);
    agents.set(episodeId, { agent, cancelRequested: false, cancelError: null });
    guardAgent(agent, episodeId);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const sessionId = typeof session?.id === 'string' ? session.id : (typeof event?.sessionId === 'string' ? event.sessionId : null);
    if (sessionId === null || event === null || typeof event !== 'object' || typeof event.type !== 'string') {
      return;
    }
    if (event.type === 'session/end' || event.type === 'session/deleted') {
      episodes.delete(sessionId);
      agents.delete(sessionId);
      return;
    }
    const state = episodes.get(sessionId);
    if (state === undefined) {
      return;
    }
    if (event.type === 'turn/start' || event.type === 'step/start') {
      if (state.terminated === true) {
        cancelAgent(sessionId);
      }
      return;
    }
    if (event.type === 'step/end') {
      if (state.terminated === true) {
        return;
      }
      const next = transitionEpisodeState(state, { type: 'step' }, { maxInteractions: parsed.maxInteractions });
      episodes.set(sessionId, next);
      if (next.terminated === true && state.terminated !== true) {
        cancelAgent(sessionId);
      }
    }
  }, { global: true });

  ctx.provide('episodeTerminationControl', {
    report: (sessionId, eventType, stepDelta) => report(sessionId, eventType, stepDelta),
    status: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sessionId must be a non-empty string');
      }
      return statusFor(sessionId);
    },
    reset: (sessionId) => report(sessionId, 'reset'),
    remove: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sessionId must be a non-empty string');
      }
      episodes.delete(sessionId);
      agents.delete(sessionId);
      return { sessionId, removed: true };
    },
    config: () => ({ maxInteractions: parsed.maxInteractions, hasMaxInteractions: parsed.hasMaxInteractions, missingConfig: parsed.missingConfig }),
  });

  ctx.tools.register({
    name: 'episodeTerminationControl_report',
    description: 'Synthetic episode progress input for episode termination control. Event task-completed terminates the current episode and cancels its host agent; event step counts executed interaction steps and terminates when the host-configured maxInteractions budget is reached; event reset clears the episode state.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session/agent identifier of the current episode' },
        event: { type: 'string', enum: ['task-completed', 'step', 'reset'], description: 'Synthetic episode progress event type' },
        stepDelta: { type: 'integer', description: 'Positive step increment for event step; defaults to 1 when omitted' },
      },
      required: ['sessionId', 'event'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, _exec) => {
      if (args === null || typeof args !== 'object') {
        throw new Error('arguments must be an object');
      }
      if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
        throw new Error('sessionId must be a non-empty string');
      }
      if (args.event !== 'task-completed' && args.event !== 'step' && args.event !== 'reset') {
        throw new Error('event must be one of: task-completed, step, reset');
      }
      if (args.stepDelta !== undefined && (!Number.isInteger(args.stepDelta) || args.stepDelta < 1)) {
        throw new Error('stepDelta must be a positive integer when provided');
      }
      return report(args.sessionId, args.event, args.stepDelta);
    },
  });

  ctx.effect(() => () => {
    episodes.clear();
    agents.clear();
  });
}