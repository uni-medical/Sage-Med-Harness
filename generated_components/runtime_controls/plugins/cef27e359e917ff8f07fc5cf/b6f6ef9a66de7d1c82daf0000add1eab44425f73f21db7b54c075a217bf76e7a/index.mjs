// LOCKED: false
export const name = 'end-intent-termination';
export const inject = ['tools'];
export const TOOL_NAME = 'end_intent_observation';
export const COUNSELLOR_INSTRUCTION = 'Please provide a summary of the conversation so far (a typical MI practice) and ask the client whether they wish to continue.';

const VALID_STATUSES = new Set(['active', 'pending-client-reply', 'ended']);

export function createInitialSessionState() {
  return { status: 'active' };
}

function normalizeState(state) {
  if (state && typeof state === 'object' && VALID_STATUSES.has(state.status)) {
    return state;
  }
  return createInitialSessionState();
}

function toObservation(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  if (value.kind === 'utterance') {
    if ((value.role === 'counsellor' || value.role === 'client') && typeof value.endIntent === 'boolean') {
      return { kind: 'utterance', role: value.role, endIntent: value.endIntent };
    }
    return null;
  }
  if (value.kind === 'reply') {
    if (value.role === 'client' && typeof value.wishesContinue === 'boolean') {
      return { kind: 'reply', role: 'client', wishesContinue: value.wishesContinue };
    }
    return null;
  }
  return null;
}

export function processEndIntentEvent(state, event) {
  const current = normalizeState(state);
  if (current.status === 'ended') {
    return { state: current, action: null, changed: false };
  }
  const observation = toObservation(event);
  if (!observation) {
    return { state: current, action: null, changed: false };
  }
  if (current.status === 'active') {
    if (observation.kind === 'utterance' && observation.endIntent === true) {
      return {
        state: { status: 'pending-client-reply' },
        action: {
          type: 'send-summary-prompt',
          instruction: COUNSELLOR_INSTRUCTION,
          cause: { role: observation.role, endIntent: true }
        },
        changed: true
      };
    }
    return { state: current, action: null, changed: false };
  }
  if (observation.kind === 'reply' && observation.role === 'client' && typeof observation.wishesContinue === 'boolean') {
    if (observation.wishesContinue === true) {
      return {
        state: { status: 'active' },
        action: { type: 'activate-session', cause: { wishesContinue: true } },
        changed: true
      };
    }
    return {
      state: { status: 'ended' },
      action: { type: 'mark-session-ended', cause: { wishesContinue: false } },
      changed: true
    };
  }
  return { state: current, action: null, changed: false };
}

function sendCounsellorPrompt(agent, instruction) {
  if (!agent || typeof agent.followup !== 'function') {
    return false;
  }
  try {
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: instruction }]
    });
    return true;
  } catch (error) {
    return false;
  }
}

function observationFromEvent(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  const candidates = [event];
  if (event.data && typeof event.data === 'object') {
    candidates.push(event.data);
  }
  if (event.payload && typeof event.payload === 'object') {
    candidates.push(event.payload);
  }
  for (const candidate of candidates) {
    const observation = toObservation(candidate);
    if (observation) {
      return observation;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const sessions = new Map();
  const agents = new Map();
  const chains = new Map();

  const applyObservation = (sessionId, observation) => {
    const current = sessions.get(sessionId) ?? createInitialSessionState();
    const result = processEndIntentEvent(current, observation);
    let action = result.action;
    if (result.state.status === 'active') {
      sessions.delete(sessionId);
    } else {
      sessions.set(sessionId, result.state);
      if (result.state.status === 'ended') {
        agents.delete(sessionId);
      }
    }
    if (action && action.type === 'send-summary-prompt') {
      const agent = agents.get(sessionId);
      action = { ...action, delivered: sendCounsellorPrompt(agent, action.instruction) };
    }
    return {
      accepted: true,
      sessionId,
      status: result.state.status,
      action: action ?? null,
      changed: result.changed
    };
  };

  const enqueue = (sessionId, task) => {
    const previous = chains.get(sessionId) ?? Promise.resolve();
    const current = previous.then(task).catch(() => {});
    chains.set(sessionId, current);
    current.then(() => {
      if (chains.get(sessionId) === current) {
        chains.delete(sessionId);
      }
    });
  };

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? (payload && typeof payload.followup === 'function' ? payload : null);
    const sessionId = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      agents.set(sessionId, agent);
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id ?? event?.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    enqueue(sessionId, async () => {
      const explicit = observationFromEvent(event);
      if (explicit) {
        applyObservation(sessionId, explicit);
        return;
      }
      const classify = config?.classifyEvent;
      if (typeof classify !== 'function') {
        return;
      }
      const current = sessions.get(sessionId) ?? createInitialSessionState();
      const observed = await classify({ sessionId, event, status: current.status });
      const observation = toObservation(observed);
      if (observation) {
        applyObservation(sessionId, observation);
      }
    });
  }, { global: true });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Submit a host-classified end-intent or client-reply observation for an abstract synthetic counselling session and receive the resulting orchestration state and optional control action. The plugin does not classify text itself.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', minLength: 1, description: 'Session state key for synthetic state isolation.' },
        kind: { type: 'string', enum: ['utterance', 'reply'], description: 'utterance carries the external end-intent decision; reply carries the client continue decision.' },
        role: { type: 'string', enum: ['counsellor', 'client'], description: 'Party who produced the observation; reply must be client.' },
        endIntent: { type: 'boolean', description: 'External classifier result for an utterance.' },
        wishesContinue: { type: 'boolean', description: 'External client reply result while a continue question is pending.' }
      },
      required: ['sessionId', 'kind', 'role']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      const sessionId = args && typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
      if (sessionId.length === 0) {
        return { accepted: false, sessionId: null, reason: 'invalid-session-id', status: null, action: null, changed: false };
      }
      const observation = toObservation(args);
      if (!observation) {
        return { accepted: false, sessionId, reason: 'invalid-observation', status: null, action: null, changed: false };
      }
      return applyObservation(sessionId, observation);
    }
  });

  ctx.effect(() => () => {
    sessions.clear();
    agents.clear();
    chains.clear();
  });
}
