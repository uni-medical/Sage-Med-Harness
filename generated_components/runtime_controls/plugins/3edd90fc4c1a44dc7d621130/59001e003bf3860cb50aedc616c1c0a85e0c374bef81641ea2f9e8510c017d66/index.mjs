// LOCKED: false
export const name = 'med-orchestration-step-gate';
export const inject = ['agents'];

const TERMINATION_TYPES = [
  'termination',
  'terminate',
  'termination-action',
  'final',
  'final-answer',
  'answer',
];

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function createInitialState() {
  return { running: true, finalAnswer: undefined };
}

export function isTerminationAction(action, flag) {
  if (flag === true) return true;
  if (flag === false) return false;
  if (typeof flag === 'string') {
    const normalized = flag.trim().toLowerCase();
    if (TERMINATION_TYPES.includes(normalized)) return true;
  }
  if (!action || typeof action !== 'object') return false;
  const direct = firstDefined(
    action.isTermination,
    action.isTerminationAction,
    action.termination,
    action.terminated,
    action.isFinal,
    action.final === true ? true : undefined,
  );
  if (direct === true) return true;
  if (direct === false) return false;
  const types = [action.type, action.kind, action.name];
  for (const type of types) {
    if (typeof type === 'string' && TERMINATION_TYPES.includes(type.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function isStepEndEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const raw = firstDefined(event.type, event.kind);
  if (typeof raw !== 'string') return false;
  const type = raw.trim().toLowerCase();
  return type === 'step'
    || type === 'step/end'
    || type === 'step/completed'
    || type === 'step/complete'
    || type === 'step/after'
    || type === 'agent/step'
    || type === 'agent/step/end';
}

export function isTurnEndEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const raw = firstDefined(event.type, event.kind);
  if (typeof raw !== 'string') return false;
  const type = raw.trim().toLowerCase();
  return type === 'turn/end'
    || type === 'turn/ended'
    || type === 'turn/complete'
    || type === 'turn/completed'
    || type === 'agent/turn/end';
}

export function isTurnStartEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const raw = firstDefined(event.type, event.kind);
  if (typeof raw !== 'string') return false;
  const type = raw.trim().toLowerCase();
  return type === 'turn/start'
    || type === 'turn/begin'
    || type === 'agent/turn/start';
}

export function isTurnActivityEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const raw = firstDefined(event.type, event.kind);
  if (typeof raw !== 'string') return false;
  const type = raw.trim().toLowerCase();
  if (type === 'turn/start' || type === 'turn/begin' || type === 'agent/turn/start') return false;
  if (isTurnEndEvent(event)) return false;
  return type.includes('request')
    || type.includes('step')
    || type.includes('tool')
    || type.includes('message')
    || type.includes('assistant')
    || type.includes('user');
}

function readTurnEndFinalAnswer(event) {
  if (!event || typeof event !== 'object') return undefined;
  const payload = event.data && typeof event.data === 'object'
    ? event.data
    : (event.payload && typeof event.payload === 'object' ? event.payload : event);
  const turn = event.turn && typeof event.turn === 'object' ? event.turn : undefined;
  const payloadTurn = payload.turn && typeof payload.turn === 'object' ? payload.turn : undefined;
  return firstDefined(
    event.finalAnswer,
    event.Y,
    payload.finalAnswer,
    payload.Y,
    payload.answer,
    turn ? turn.finalAnswer : undefined,
    turn ? turn.Y : undefined,
    turn ? turn.answer : undefined,
    payloadTurn ? payloadTurn.finalAnswer : undefined,
    payloadTurn ? payloadTurn.Y : undefined,
    payloadTurn ? payloadTurn.answer : undefined,
  );
}

function extractTurnEndInput(event) {
  const finalAnswer = readTurnEndFinalAnswer(event);
  let action;
  let hasAction = false;
  let isTermination = finalAnswer !== undefined;
  try {
    const stepInput = extractStepInput(event);
    action = stepInput.action;
    hasAction = true;
    if (stepInput.isTermination) isTermination = true;
  } catch (error) {
    action = undefined;
  }
  if (!isTermination && !hasAction) {
    const payload = event && typeof event === 'object'
      ? (event.data && typeof event.data === 'object'
        ? event.data
        : (event.payload && typeof event.payload === 'object' ? event.payload : event))
      : undefined;
    const rawFlag = payload
      ? firstDefined(
        event.isTermination,
        event.isTerminationAction,
        event.termination,
        event.terminated,
        event.isFinal,
        payload.isTermination,
        payload.isTerminationAction,
        payload.termination,
        payload.terminated,
        payload.isFinal,
      )
      : undefined;
    if (isTerminationAction(undefined, rawFlag)) isTermination = true;
  }
  if (!isTermination && !hasAction) return undefined;
  return {
    action: action ?? { type: 'termination' },
    isTermination: true,
    history: undefined,
    finalAnswer,
  };
}

export function extractStepInput(event) {
  if (!event || typeof event !== 'object') {
    throw new TypeError('step event must be an object');
  }
  const payload = event.data && typeof event.data === 'object'
    ? event.data
    : (event.payload && typeof event.payload === 'object' ? event.payload : event);
  const turn = event.turn && typeof event.turn === 'object' ? event.turn : undefined;
  const payloadTurn = payload.turn && typeof payload.turn === 'object' ? payload.turn : undefined;
  const step = firstDefined(
    event.step,
    payload.step,
    turn ? turn.step : undefined,
    payloadTurn ? payloadTurn.step : undefined,
  );
  const stepObj = step && typeof step === 'object' ? step : undefined;
  const action = firstDefined(
    event.action,
    event.ai,
    payload.action,
    payload.ai,
    stepObj ? stepObj.action : undefined,
    stepObj ? stepObj.ai : undefined,
    event.message,
    stepObj ? stepObj.message : undefined,
    payload.message,
  );
  if (action === undefined || action === null) {
    throw new TypeError('step event must carry the current action');
  }
  const rawFlag = firstDefined(
    event.isTermination,
    event.isTerminationAction,
    event.termination,
    event.terminated,
    event.isFinal,
    payload.isTermination,
    payload.isTerminationAction,
    payload.termination,
    payload.terminated,
    payload.isFinal,
    stepObj ? stepObj.isTermination : undefined,
    stepObj ? stepObj.isTerminationAction : undefined,
    stepObj ? stepObj.termination : undefined,
    stepObj ? stepObj.terminated : undefined,
    stepObj ? stepObj.isFinal : undefined,
    action && typeof action === 'object' ? action.isTermination : undefined,
    action && typeof action === 'object' ? action.isTerminationAction : undefined,
    action && typeof action === 'object' ? action.termination : undefined,
    action && typeof action === 'object' ? action.terminated : undefined,
  );
  const history = firstDefined(
    event.history,
    event.Hi,
    event.H_i,
    payload.history,
    payload.Hi,
    payload.H_i,
    stepObj ? stepObj.history : undefined,
    stepObj ? stepObj.Hi : undefined,
    stepObj ? stepObj.H_i : undefined,
  );
  const finalAnswer = firstDefined(
    event.finalAnswer,
    event.Y,
    payload.finalAnswer,
    payload.Y,
    stepObj ? stepObj.finalAnswer : undefined,
    stepObj ? stepObj.Y : undefined,
    action && typeof action === 'object' ? action.finalAnswer : undefined,
    action && typeof action === 'object' ? action.Y : undefined,
  );
  return {
    action,
    isTermination: isTerminationAction(action, rawFlag),
    history,
    finalAnswer,
  };
}

export function evaluateStep(state, input) {
  if (state !== undefined && state !== null) {
    if (typeof state !== 'object' || typeof state.running !== 'boolean') {
      throw new TypeError('state must carry a boolean running field');
    }
  }
  if (!input || typeof input !== 'object') {
    throw new TypeError('step input must be an object');
  }
  if (input.action === undefined || input.action === null) {
    throw new TypeError('step input must carry the current action');
  }
  if (typeof input.isTermination !== 'boolean') {
    throw new TypeError('step input must carry a boolean termination marker');
  }
  const current = state ?? createInitialState();
  if (current.running === false) {
    return {
      continue: false,
      alreadyTerminated: true,
      finalAnswer: current.finalAnswer,
      state: current,
    };
  }
  if (input.isTermination) {
    const next = { running: false, finalAnswer: input.finalAnswer };
    return {
      continue: false,
      alreadyTerminated: false,
      finalAnswer: input.finalAnswer,
      state: next,
    };
  }
  return { continue: true, state: current };
}

function stopAgent(agent) {
  try {
    const pending = agent.cancel();
    if (pending && typeof pending.then === 'function') {
      pending.then(undefined, () => {});
    }
  } catch (error) {
    return;
  }
}

export function apply(ctx, config = {}) {
  const sessions = new Map();
  const agents = new Map();
  const activeTurns = new Map();

  const runStep = (sessionId, input, cancelOnTermination = true) => {
    const before = sessions.get(sessionId) ?? createInitialState();
    const result = evaluateStep(before, input);
    sessions.set(sessionId, result.state);
    if (cancelOnTermination && result.continue === false && result.alreadyTerminated === false) {
      const agent = agents.get(sessionId);
      if (agent && typeof agent.cancel === 'function') {
        stopAgent(agent);
      }
    }
    return result;
  };

  ctx.provide('medOrchStepGate', {
    applyStep(sessionId, input) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      return runStep(sessionId, input);
    },
    applyEvent(sessionId, event) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      if (isStepEndEvent(event)) return runStep(sessionId, extractStepInput(event));
      if (isTurnEndEvent(event)) {
        const input = extractTurnEndInput(event);
        if (input === undefined) return undefined;
        return runStep(sessionId, input, false);
      }
      return undefined;
    },
    getState(sessionId) {
      return sessions.get(sessionId) ?? createInitialState();
    },
    isTerminated(sessionId) {
      return (sessions.get(sessionId) ?? createInitialState()).running === false;
    },
    tracksAgent(sessionId) {
      return agents.has(sessionId);
    },
    reset(sessionId) {
      sessions.delete(sessionId);
      agents.delete(sessionId);
      activeTurns.delete(sessionId);
    },
  });

  const onAgentCreated = (payload) => {
    const agent = payload && typeof payload === 'object' && payload.agent ? payload.agent : payload;
    if (!agent || typeof agent !== 'object' || typeof agent.id !== 'string') return;
    agents.set(agent.id, agent);
    if (!sessions.has(agent.id)) sessions.set(agent.id, createInitialState());
  };

  const onSessionEvent = (session, event) => {
    if (!session || typeof session.id !== 'string') return undefined;
    if (isTurnStartEvent(event)) {
      activeTurns.set(session.id, false);
      return undefined;
    }
    const isStep = isStepEndEvent(event);
    const isTurn = !isStep && isTurnEndEvent(event);
    if (!isStep && !isTurn) {
      if (isTurnActivityEvent(event)) activeTurns.set(session.id, true);
      return undefined;
    }
    const eventAgent = event && typeof event === 'object' && event.agent ? event.agent : undefined;
    if (eventAgent && typeof eventAgent === 'object' && typeof eventAgent.cancel === 'function') {
      agents.set(session.id, eventAgent);
    }
    let input;
    let hadActivity = false;
    if (isStep) {
      activeTurns.set(session.id, true);
      try {
        input = extractStepInput(event);
      } catch (error) {
        return undefined;
      }
    } else {
      hadActivity = activeTurns.get(session.id) === true;
      activeTurns.delete(session.id);
      input = extractTurnEndInput(event);
      if (input === undefined) {
        if (!hadActivity) return undefined;
        input = {
          action: { type: 'termination' },
          isTermination: true,
          history: undefined,
          finalAnswer: readTurnEndFinalAnswer(event),
        };
      }
    }
    return runStep(session.id, input, isStep);
  };

  const offAgent = ctx.on('agent/created', onAgentCreated, { global: true });
  const offEvent = ctx.on('session/event', onSessionEvent, { global: true });

  ctx.effect(() => () => {
    if (typeof offAgent === 'function') offAgent();
    if (typeof offEvent === 'function') offEvent();
    sessions.clear();
    agents.clear();
    activeTurns.clear();
  });
}
