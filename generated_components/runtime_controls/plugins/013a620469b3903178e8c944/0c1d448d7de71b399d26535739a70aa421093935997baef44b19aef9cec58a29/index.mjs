// LOCKED: false
export const name = 'agent-observation-feedback';
export const inject = ['tools'];
export const DEFAULT_SESSION_ID = '__agent_observation_feedback_bare_default__';
const SERVICE_NAME = 'agentObservationFeedbackControl';
const TOOL_NAME = 'agent-observation-feedback';

function normalizedName(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function assertObservation(observation) {
  if (observation === null || typeof observation !== 'object' || Array.isArray(observation)) {
    throw new Error('observation must be a plain object');
  }
  if (typeof observation.isError !== 'boolean') {
    throw new Error('observation.isError must be a boolean');
  }
}

function requireSessionId(sessionId) {
  const sid = normalizedName(sessionId);
  if (sid === null) throw new Error('sessionId must be a non-empty string');
  return sid;
}

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createState(sessionId, options = {}) {
  const sid = requireSessionId(sessionId);
  const cfg = options === null || typeof options !== 'object' ? {} : options;
  let enabled = true;
  if (cfg.enabled !== undefined) {
    if (typeof cfg.enabled !== 'boolean') throw new Error('options.enabled must be a boolean');
    enabled = cfg.enabled;
  }
  return {
    sessionId: sid,
    enabled,
    knowledge: {
      attempts: [],
      completed: [],
      failuers: [],
      lastOutcome: null
    },
    plan: {
      stepCount: 0,
      mode: 'await-observation',
      action: null,
      instructions: []
    }
  };
}

export function evaluateActionOutcome(observation) {
  assertObservation(observation);
  const callId = normalizedName(observation.callId);
  const toolName = normalizedName(observation.toolName) ?? 'unknown-action';
  return {
    callId,
    toolName,
    ok: observation.isError === false,
    outcom: observation.isError ? 'error' : 'ok'
  };
}

export function refinePlan(previousPlan, evaluation) {
  if (previousPlan === null || typeof previousPlan !== 'object' || typeof previousPlan.stepCount !== 'number') {
    throw new Error('previousPlan is invalid');
  }
  if (evaluation === null || typeof evaluation !== 'object' || typeof evaluation.ok !== 'boolean') {
    throw new Error('evaluation is invalid');
  }
  const succeeded = evaluation.ok;
  return {
    stepCount: previousPlan.stepCount + 1,
    mode: succeeded ? 'proceed' : 'adjust',
    action: evaluation.toolName,
    instructions: [
      succeeded
        ? 'Action ' + evaluation.toolName + ' succeeded; proceed to the next planned step.'
        : 'Action ' + evaluation.toolName + ' failed; check inputs again or choose an alternative before repeating it.'
    ]
  };
}

export function applyObservation(state, observation) {
  if (state === null || typeof state !== 'object' || !state.knowledge || !state.plan) {
    throw new Error('state is invalid');
  }
  assertObservation(observation);
  if (!state.enabled) return state;
  const evaluation = evaluateActionOutcome(observation);
  const previous = state.knowledge;
  const outcomRef = { callId: evaluation.callId, toolName: evaluation.toolName };
  const nextKnowledge = {
    attempts: previous.attempts.concat([{
      callId: evaluation.callId,
      toolName: evaluation.toolName,
      ok: evaluation.ok,
      outcom: evaluation.outcom
    }]),
    completed: evaluation.ok ? previous.completed.concat([outcomRef]) : previous.completed.slice(),
    failuers: evaluation.ok ? previous.failuers.slice() : previous.failuers.concat([outcomRef]),
    lastOutcome: evaluation
  };
  return {
    ...state,
    knowledge: nextKnowledge,
    plan: refinePlan(state.plan, evaluation)
  };
}

export function gateAction(state, proposedStep) {
  if (state === null || typeof state !== 'object' || !state.knowledge || !state.plan) {
    throw new Error('state is invalid');
  }
  const step = normalizedName(proposedStep);
  if (step === null) throw new Error('proposedStep must be a non-empty string');
  if (!state.enabled) {
    return { allowed: true, reason: 'feedback-disabled', proposedStep: step, plan: state.plan };
  }
  const last = state.knowledge.lastOutcome;
  if (!last) {
    return { allowed: true, reason: 'no-observation', proposedStep: step, plan: state.plan };
  }
  if (last.ok) {
    return { allowed: true, reason: 'last-action-succeeded', proposedStep: step, plan: state.plan };
  }
  if (last.toolName === step) {
    return { allowed: false, reason: 'repeat-after-failure', proposedStep: step, blockedAction: step, plan: state.plan };
  }
  return { allowed: true, reason: 'adjusted-action', proposedStep: step, plan: state.plan };
}

function resolveExecSessionId(exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : null;
  const session = agent && typeof agent === 'object' ? agent.session : null;
  if (session && typeof session.id === 'string' && session.id.trim().length > 0) return session.id.trim();
  if (agent && typeof agent.sessionId === 'string' && agent.sessionId.trim().length > 0) return agent.sessionId.trim();
  return DEFAULT_SESSION_ID;
}

export function apply(ctx, config = {}) {
  const cfg = config === null || typeof config !== 'object' ? {} : config;
  const configValue = cfg.enable !== undefined ? cfg.enable : cfg.enabled;
  if (configValue !== undefined && typeof configValue !== 'boolean') {
    throw new Error('config.enable must be a boolean');
  }
  const startEnabled = configValue === undefined ? true : configValue;
  const states = new Map();
  const pendingCalls = new Map();

  function ensureState(sid) {
    let state = states.get(sid);
    if (state === undefined) {
      state = createState(sid, { enabled: startEnabled });
      states.set(sid, state);
    }
    return state;
  }

  const control = {
    record: function (sessionId, observation) {
      const sid = requireSessionId(sessionId);
      const state = ensureState(sid);
      const next = applyObservation(state, observation);
      if (next !== state) states.set(sid, next);
      return cloneValue(next);
    },
    read: function (sessionId) {
      const sid = requireSessionId(sessionId);
      return cloneValue(ensureState(sid));
    },
    gate: function (sessionId, proposedStep) {
      const sid = requireSessionId(sessionId);
      const state = ensureState(sid);
      return cloneValue(gateAction(state, proposedStep));
    },
    setEnabled: function (sessionId, enabledFlag) {
      const sid = requireSessionId(sessionId);
      if (typeof enabledFlag !== 'boolean') throw new Error('enabledFlag must be a boolean');
      const state = ensureState(sid);
      const next = state.enabled === enabledFlag ? state : { ...state, enabled: enabledFlag };
      if (next !== state) states.set(sid, next);
      if (!enabledFlag) pendingCalls.delete(sid);
      return cloneValue(next);
    },
    clear: function (sessionId) {
      const sid = requireSessionId(sessionId);
      states.delete(sid);
      pendingCalls.delete(sid);
      return true;
    }
  };

  function handleSessionEvent(session, event) {
    if (event === null || typeof event !== 'object') return;
    const sid = normalizedName(session && typeof session === 'object' ? session.id : null);
    if (sid === null) return;
    const type = event.type;
    if (type !== 'tool/call' && type !== 'tool/result') return;
    const state = ensureState(sid);
    if (!state.enabled) return;
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
    if (type === 'tool/call') {
      const callId = normalizedName(data.callId);
      if (callId === null) return;
      const toolName = normalizedName(data.toolName) ?? normalizedName(data.name) ?? normalizedName(data.tool && data.tool.name) ?? normalizedName(data.action) ?? 'unknown-action';
      let calls = pendingCalls.get(sid);
      if (calls === undefined) {
        calls = new Map();
        pendingCalls.set(sid, calls);
      }
      calls.set(callId, toolName);
      return;
    }
    const message = data.message !== null && typeof data.message === 'object' ? data.message : data;
    const toolCallId = normalizedName(message.toolCallId) ?? normalizedName(data.toolCallId) ?? normalizedName(message.callId) ?? normalizedName(data.callId);
    const isError = message.isError;
    if (typeof isError !== 'boolean') return;
    let toolName = normalizedName(message.toolName) ?? normalizedName(data.toolName) ?? normalizedName(message.name) ?? normalizedName(data.name);
    const calls = pendingCalls.get(sid);
    if (calls !== undefined && toolCallId !== null) {
      if (toolName === null) toolName = calls.get(toolCallId) ?? null;
      calls.delete(toolCallId);
      if (calls.size === 0) pendingCalls.delete(sid);
    }
    control.record(sid, {
      callId: toolCallId,
      toolName: toolName ?? 'unknown-action',
      isError
    });
  }

  ctx.provide(SERVICE_NAME, control);
  ctx.on('session/event', handleSessionEvent);
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Read synthetic observation-feedback state for the current session, or gate a proposed next step; gate blocks repeating a failed action unchanged.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['read', 'gate'], description: 'read returns synthetic state; gate evaluates a proposed next step.' },
        proposedStep: { type: 'string', description: 'Proposed action name; required for gate.' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const operation = args && typeof args === 'object' ? args.operation : null;
      if (operation !== 'read' && operation !== 'gate') throw new Error('operation must be read or gate');
      const sessionId = resolveExecSessionId(exec);
      if (operation === 'read') return control.read(sessionId);
      const step = normalizedName(args.proposedStep);
      if (step === null) throw new Error('proposedStep must be a non-empty string for gate');
      return control.gate(sessionId, step);
    }
  });
  ctx.effect(() => () => {
    states.clear();
    pendingCalls.clear();
  });
}