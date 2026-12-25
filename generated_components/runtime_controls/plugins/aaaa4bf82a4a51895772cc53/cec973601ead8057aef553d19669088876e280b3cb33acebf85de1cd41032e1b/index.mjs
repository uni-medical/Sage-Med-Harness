// LOCKED: false
export const name = 'orchestration-step-budget';
export const inject = ['agents'];

const DEFAULT_MAX_STEPS = 15;

function nextId() {
  return globalThis.crypto.randomUUID();
}

export function validateMaxSteps(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError('maxSteps must be a positive integer');
  }
  return value;
}

export function initialStepState() {
  return { steps: 0, terminated: false, finalRequested: false, lastStepKey: null };
}

function normalizeStepState(state) {
  if (state === null || state === undefined) {
    return initialStepState();
  }
  if (typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('step state must be an object');
  }
  if (!Number.isInteger(state.steps) || state.steps < 0) {
    throw new RangeError('step state steps must be a non-negative integer');
  }
  if (typeof state.terminated !== 'boolean') {
    throw new TypeError('step state terminated must be a boolean');
  }
  if (typeof state.finalRequested !== 'boolean') {
    throw new TypeError('step state finalRequested must be a boolean');
  }
  if (state.lastStepKey !== null && state.lastStepKey !== undefined && typeof state.lastStepKey !== 'number') {
    throw new TypeError('step state lastStepKey must be a number or null');
  }
  return {
    steps: state.steps,
    terminated: state.terminated,
    finalRequested: state.finalRequested,
    lastStepKey: state.lastStepKey === undefined ? null : state.lastStepKey
  };
}

export function isStepCompletionEvent(event) {
  if (event === null || typeof event !== 'object') {
    return false;
  }
  const type = event.type;
  if (typeof type !== 'string') {
    return false;
  }
  if (type === 'step/end' || type === 'step/complete' || type === 'step/completed' || type === 'step/finished') {
    return true;
  }
  if (type === 'step') {
    const phase = event.phase === undefined ? event.stage : event.phase;
    return phase !== 'start' && phase !== 'begin' && phase !== 'started';
  }
  if (type.startsWith('step/')) {
    const suffix = type.slice(5).toLowerCase();
    return suffix === 'end' || suffix === 'complete' || suffix === 'completed' || suffix === 'finished';
  }
  return false;
}

function stepKeyOf(event) {
  const values = [
    event.step,
    event.stepIndex,
    event.index,
    event.payload === null || event.payload === undefined ? null : event.payload.step,
    event.payload === null || event.payload === undefined ? null : event.payload.stepIndex,
    event.data === null || event.data === undefined ? null : event.data.step,
    event.data === null || event.data === undefined ? null : event.data.stepIndex
  ];
  for (const value of values) {
    if (Number.isInteger(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

export function beginTurn(state = null) {
  const current = normalizeStepState(state);
  return {
    steps: 0,
    terminated: false,
    finalRequested: current.finalRequested,
    lastStepKey: null
  };
}

export function evaluateStep(state, event, maxSteps = 15) {
  validateMaxSteps(maxSteps);
  const current = normalizeStepState(state);
  if (!isStepCompletionEvent(event) || current.terminated) {
    return { state: current, counted: false, terminate: false };
  }
  const key = stepKeyOf(event);
  if (key !== null && current.lastStepKey === key) {
    return { state: current, counted: false, terminate: false };
  }
  const steps = current.steps + 1;
  const terminate = steps >= maxSteps;
  return {
    state: {
      steps,
      terminated: current.terminated || terminate,
      finalRequested: current.finalRequested,
      lastStepKey: key
    },
    counted: true,
    terminate
  };
}

export function resolveTurnEnd(state) {
  if (state === null || state === undefined) {
    return { state: null, action: 'clear' };
  }
  const current = normalizeStepState(state);
  if (current.terminated && !current.finalRequested) {
    return { state: { ...current, finalRequested: true }, action: 'request-final' };
  }
  return { state: null, action: 'clear' };
}

function safeCancel(agent) {
  if (agent === null || agent === undefined || typeof agent.cancel !== 'function') {
    return;
  }
  try {
    const result = agent.cancel();
    if (result !== null && result !== undefined && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch (error) {
    return;
  }
}

function sendFinalAnswerRequest(agent) {
  if (agent === null || agent === undefined || typeof agent.followup !== 'function') {
    return false;
  }
  try {
    agent.followup({
      id: nextId(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'The execution step limit has been reached. Do not call any more tools. Provide the final answer now using only the information already gathered.' }]
    });
    return true;
  } catch (error) {
    return false;
  }
}

function isAgentLike(value) {
  if (value === null || value === undefined) {
    return false;
  }
  const kind = typeof value;
  if (kind !== 'object' && kind !== 'function') {
    return false;
  }
  try {
    return typeof value.followup === 'function' ||
      typeof value.cancel === 'function' ||
      typeof value.whenIdle === 'function' ||
      typeof value.steer === 'function' ||
      typeof value.send === 'function' ||
      typeof value.inject === 'function' ||
      typeof value.runMaintenance === 'function';
  } catch (error) {
    return false;
  }
}

function findAgent(value, depth, seen) {
  if (value === null || value === undefined) {
    return null;
  }
  const kind = typeof value;
  if (kind !== 'object' && kind !== 'function') {
    return null;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (kind === 'object') {
    let direct = null;
    try {
      direct = value.agent;
    } catch (error) {
      direct = null;
    }
    if (direct !== null && direct !== undefined && direct !== value &&
        (typeof direct === 'object' || typeof direct === 'function')) {
      if (isAgentLike(direct)) {
        return direct;
      }
      const nested = findAgent(direct, depth - 1, seen);
      if (nested !== null) {
        return nested;
      }
      return direct;
    }
  }
  if (isAgentLike(value)) {
    return value;
  }
  if (depth <= 0) {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findAgent(item, depth - 1, seen);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  const keys = ['agent', 'args', 'data', 'payload', 'event', 'value', 'result', 'item', 'context', 'session', 'options'];
  for (const key of keys) {
    let next = null;
    try {
      next = value[key];
    } catch (error) {
      next = null;
    }
    const found = findAgent(next, depth - 1, seen);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function addSessionId(target, value) {
  if (typeof value === 'string' && value.length > 0 && !target.includes(value)) {
    target.push(value);
  }
}

function collectSessionIds(node, target, depth, seen) {
  if (node === null || node === undefined) {
    return;
  }
  const kind = typeof node;
  if ((kind !== 'object' && kind !== 'function') || seen.has(node)) {
    return;
  }
  seen.add(node);
  try {
    addSessionId(target, node.sessionId);
    if (typeof node.append === 'function') {
      addSessionId(target, node.id);
    }
    if (node.session !== null && node.session !== undefined) {
      addSessionId(target, node.session.id);
      addSessionId(target, node.session.sessionId);
    }
    if (node.options !== null && node.options !== undefined) {
      addSessionId(target, node.options.sessionId);
      addSessionId(target, node.options.session?.id);
    }
  } catch (error) {}
  if (isAgentLike(node)) {
    try {
      addSessionId(target, node.id);
    } catch (error) {}
  }
  if (depth <= 0) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSessionIds(item, target, depth - 1, seen);
    }
    return;
  }
  const keys = ['agent', 'args', 'data', 'payload', 'event', 'value', 'result', 'item', 'context', 'session', 'options'];
  for (const key of keys) {
    let next = null;
    try {
      next = node[key];
    } catch (error) {
      next = null;
    }
    collectSessionIds(next, target, depth - 1, seen);
  }
}

export function apply(ctx, config = {}) {
  const maxSteps = validateMaxSteps(config?.maxSteps ?? DEFAULT_MAX_STEPS);
  const agents = new Map();
  const states = new Map();
  const engaged = new Set();
  const closed = new Set();

  function ensureState(id) {
    let current = states.get(id);
    if (current === undefined) {
      current = initialStepState();
      states.set(id, current);
    }
    return current;
  }

  function bindAgent(agent, roots, forcedId) {
    if (agent === null || agent === undefined) {
      return;
    }
    const ids = [];
    if (typeof forcedId === 'string' && forcedId.length > 0) {
      addSessionId(ids, forcedId);
    }
    try {
      addSessionId(ids, agent.sessionId);
      addSessionId(ids, agent.session?.id);
      addSessionId(ids, agent.session?.sessionId);
      addSessionId(ids, agent.options?.sessionId);
      addSessionId(ids, agent.options?.session?.id);
      addSessionId(ids, agent.id);
    } catch (error) {}
    collectSessionIds(agent, ids, 3, new Set());
    for (const root of roots) {
      collectSessionIds(root, ids, 3, new Set());
    }
    for (const id of ids) {
      agents.set(id, agent);
      ensureState(id);
    }
  }

  ctx.provide('orchestrationStepBudget', {
    snapshot(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return null;
      }
      if (closed.has(sessionId)) {
        return null;
      }
      const current = states.get(sessionId);
      const bound = agents.has(sessionId);
      if (current === undefined) {
        if (!bound) {
          return null;
        }
        return {
          sessionId,
          steps: 0,
          maxSteps,
          terminated: false,
          finalRequested: false,
          agentBound: true
        };
      }
      return {
        sessionId,
        steps: current.steps,
        maxSteps,
        terminated: current.terminated,
        finalRequested: current.finalRequested,
        agentBound: bound
      };
    }
  });

  function onAgentCreated(...args) {
    const agent = findAgent(args, 3, new Set());
    if (agent === null) {
      return;
    }
    bindAgent(agent, args, null);
  }

  try {
    ctx.on('agent/created', onAgentCreated, { global: true });
  } catch (error) {}
  try {
    ctx.on('agent/created', onAgentCreated);
  } catch (error) {}

  ctx.on('session/event', (session, event) => {
    const id = session === null || session === undefined ? null : session.id;
    if (typeof id !== 'string' || id.length === 0) {
      return;
    }
    let eventAgent = findAgent(event, 3, new Set());
    if (eventAgent === null) {
      eventAgent = findAgent(session, 3, new Set());
    }
    if (eventAgent !== null) {
      bindAgent(eventAgent, [session, event], id);
    }
    const type = event === null || event === undefined ? null : event.type;
    if (typeof type === 'string' && type !== 'turn/start' && type !== 'turn/end') {
      const lowerType = type.toLowerCase();
      if (lowerType.includes('message') || lowerType.startsWith('step') || lowerType.startsWith('tool')) {
        engaged.add(id);
      }
    }
    if (type === 'turn/start') {
      closed.delete(id);
      const current = ensureState(id);
      states.set(id, beginTurn(current));
      return;
    }
    if (isStepCompletionEvent(event)) {
      const current = ensureState(id);
      const result = evaluateStep(current, event, maxSteps);
      states.set(id, result.state);
      if (result.terminate) {
        const agent = agents.get(id);
        if (agent !== undefined) {
          safeCancel(agent);
        }
      }
      return;
    }
    if (type === 'turn/end') {
      const current = states.get(id);
      if (current === undefined) {
        return;
      }
      const result = resolveTurnEnd(current);
      if (result.action === 'request-final') {
        states.set(id, result.state);
        const agent = agents.get(id);
        if (agent === undefined) {
          states.delete(id);
          if (engaged.has(id)) {
            closed.add(id);
          }
          return;
        }
        const requested = sendFinalAnswerRequest(agent);
        if (!requested) {
          states.delete(id);
          if (engaged.has(id)) {
            closed.add(id);
          }
        }
        return;
      }
      states.delete(id);
      if (engaged.has(id)) {
        closed.add(id);
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    agents.clear();
    states.clear();
    engaged.clear();
    closed.clear();
  });
}
