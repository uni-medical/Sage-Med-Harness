// LOCKED: false
export const name = 'performance-degradation-revert';
export const inject = ['tools'];
export const TOOL_NAME = 'performance-degradation-revert';

const DEFAULT_SESSION_KEY = 'performance-degradation-revert:default';

export function validateObservation(observation) {
  if (observation === null || typeof observation !== 'object' || Array.isArray(observation)) {
    throw new Error('observation must be an object');
  }
  const iteration = observation.iteration;
  if (!Number.isInteger(iteration) || iteration < 0) {
    throw new Error('iteration must be a non-negative integer');
  }
  const prompt = observation.prompt;
  if (typeof prompt !== 'string' || prompt.length === 0) {
    throw new Error('prompt must be a non-empty string');
  }
  const f1 = observation.f1;
  if (typeof f1 !== 'number' || !Number.isFinite(f1) || f1 < 0 || f1 > 1) {
    throw new Error('f1 must be a finite number between 0 and 1');
  }
  const critiques = observation.critiques;
  if (!Array.isArray(critiques) || !critiques.every((item) => typeof item === 'string')) {
    throw new Error('critiques must be an array of strings');
  }
  const standardProcedure = observation.standardProcedure;
  if (typeof standardProcedure !== 'string' || standardProcedure.length === 0) {
    throw new Error('standardProcedure must be a non-empty string');
  }
  return {
    iteration,
    prompt,
    f1,
    critiques: critiques.slice(),
    standardProcedure
  };
}

export function computeSynthesis(previousState, observation) {
  const obs = validateObservation(observation);
  const previous = previousState ?? null;
  if (obs.iteration > 0) {
    const hasPrevious = previous !== null
      && typeof previous === 'object'
      && previous.iteration === obs.iteration - 1
      && typeof previous.prompt === 'string'
      && previous.prompt.length > 0
      && typeof previous.f1 === 'number'
      && Number.isFinite(previous.f1)
      && previous.f1 >= 0
      && previous.f1 <= 1;
    if (!hasPrevious) {
      return {
        nextState: previous,
        request: {
          kind: 'synthesis-request',
          status: 'blocked',
          iteration: obs.iteration,
          reverted: false,
          reason: 'previous iteration state is required to compare F1 at iteration t > 0',
          missing: ['previousPrompt', 'previousF1', 'previousIteration']
        }
      };
    }
  }
  let reverted = false;
  let basePrompt = obs.prompt;
  let baseF1 = obs.f1;
  if (obs.iteration > 0 && obs.f1 < previous.f1) {
    reverted = true;
    basePrompt = previous.prompt;
    baseF1 = previous.f1;
  }
  const request = {
    kind: 'synthesis-request',
    status: 'ready',
    iteration: obs.iteration,
    reverted,
    basePrompt,
    baseF1,
    critiques: obs.critiques,
    standardProcedure: obs.standardProcedure
  };
  if (reverted) {
    request.failedPrompt = obs.prompt;
  }
  return {
    nextState: {
      iteration: obs.iteration,
      prompt: obs.prompt,
      f1: obs.f1
    },
    request
  };
}

export function createSessionController() {
  const states = new Map();
  return {
    process(sessionKey, observation) {
      if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
        throw new Error('sessionKey must be a non-empty string');
      }
      const previous = states.has(sessionKey) ? states.get(sessionKey) : null;
      const result = computeSynthesis(previous, observation);
      if (result.request.status === 'ready') {
        states.set(sessionKey, result.nextState);
      }
      return result.request;
    },
    getState(sessionKey) {
      return states.has(sessionKey) ? states.get(sessionKey) : null;
    },
    clearSession(sessionKey) {
      return states.delete(sessionKey);
    },
    clearAll() {
      states.clear();
    },
    size() {
      return states.size;
    }
  };
}

export function resolveSessionKey(args, exec) {
  const agentSessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : null;
  if (typeof agentSessionId === 'string' && agentSessionId.length > 0) {
    return agentSessionId;
  }
  if (args && typeof args.sessionId === 'string' && args.sessionId.length > 0) {
    return args.sessionId;
  }
  return DEFAULT_SESSION_KEY;
}

export function apply(ctx, config = {}) {
  const controller = createSessionController();
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Records one prompt-optimization iteration evaluation per session and returns the next synthesis request. When t > 0 and F1(Pt) < F1(Pt-1), the request uses Pt-1 as base prompt and carries the failed prompt Pt; otherwise it uses Pt and carries no failed prompt.',
    parameters: {
      type: 'object',
      properties: {
        iteration: { type: 'integer', minimum: 0 },
        prompt: { type: 'string', minLength: 1 },
        f1: { type: 'number', minimum: 0, maximum: 1 },
        critiques: { type: 'array', items: { type: 'string' } },
        standardProcedure: { type: 'string', minLength: 1 },
        sessionId: { type: 'string', minLength: 1 }
      },
      required: ['iteration', 'prompt', 'f1', 'critiques', 'standardProcedure']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = resolveSessionKey(args, exec);
      return controller.process(sessionKey, args);
    }
  });
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (event && event.type === 'session/end') {
      controller.clearSession(session.id);
    }
  }, { global: true });
  ctx.effect(() => () => {
    controller.clearAll();
  });
}
