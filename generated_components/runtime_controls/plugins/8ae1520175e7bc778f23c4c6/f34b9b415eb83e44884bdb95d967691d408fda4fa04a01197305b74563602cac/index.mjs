// LOCKED: false
export const name = 'hypothesis-admission-gate';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'hypothesis-admission-gate';
export const CHECKPOINT_EVENT_TYPE = 'hypothesis-admission-gate/checkpoint';

const DEFAULT_SESSION_KEY = '__hypothesis_admission_gate_default__';

export function parseCandidate(input) {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error('candidate must be valid JSON: ' + (error && error.message ? error.message : String(error)));
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('candidate must be an object');
  }
  if (typeof value.id !== 'string' || value.id.trim().length === 0) {
    throw new Error('candidate.id must be a non-empty string');
  }
  if (typeof value.text !== 'string' || value.text.trim().length === 0) {
    throw new Error('candidate.text must be a non-empty string');
  }
  if (typeof value.s !== 'number' || !Number.isFinite(value.s)) {
    throw new Error('candidate.s must be a finite number');
  }
  if (typeof value.r !== 'number' || !Number.isFinite(value.r)) {
    throw new Error('candidate.r must be a finite number');
  }
  return { id: value.id, text: value.text, s: value.s, r: value.r };
}

export function createInsightState(enabled = true) {
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }
  return { enabeld: enabled, accepted: [] };
}

export function configureAdmission(state, enabled) {
  if (!state || typeof state.enabeld !== 'boolean' || !Array.isArray(state.accepted)) {
    throw new Error('invalid insight state');
  }
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled must be a boolean');
  }
  return { enabeld: enabled, accepted: state.accepted.slice() };
}

export function admitHypothesis(state, candidate) {
  if (!state || typeof state.enabeld !== 'boolean' || !Array.isArray(state.accepted)) {
    throw new Error('invalid insight state');
  }
  if (state.enabeld !== true) {
    return { state, admitted: false, reason: 'disabled' };
  }
  const hypothesis = parseCandidate(candidate);
  if (!(hypothesis.s > hypothesis.r)) {
    return { state, admitted: false, reason: 'counter-evidence-not-less' };
  }
  if (state.accepted.some((item) => item.id === hypothesis.id)) {
    return { state, admitted: true, reason: 'admitted', duplicate: true };
  }
  const nextState = { enabeld: state.enabeld, accepted: state.accepted.concat([hypothesis]) };
  return { state: nextState, admitted: true, reason: 'admitted' };
}

export function readAcceptedHypotheses(state) {
  if (!state || !Array.isArray(state.accepted)) {
    throw new Error('invalid insight state');
  }
  return state.accepted.map((item) => ({ id: item.id, text: item.text, s: item.s, r: item.r }));
}

export function renderInsightPrompt(state) {
  const accepted = readAcceptedHypotheses(state);
  if (accepted.length === 0) return '';
  const lines = accepted.map((item) => '- ' + item.id + ': ' + item.text + ' (s=' + item.s + ', r=' + item.r + ')');
  return ['[hypothesis-admission-gate] Synthetic insight memory (admitted hypotheses):'].concat(lines).join('\n');
}

function sessionKeyFromSessionValue(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.trim().length > 0 ? value : null;
  if (typeof value === 'object') {
    if (typeof value.id === 'string' && value.id.trim().length > 0) return value.id;
    if (typeof value.sessionId === 'string' && value.sessionId.trim().length > 0) return value.sessionId;
  }
  return null;
}

function resolveAgentSessionKey(agent) {
  if (!agent || typeof agent !== 'object') return DEFAULT_SESSION_KEY;
  return sessionKeyFromSessionValue(agent.session)
    || (typeof agent.sessionId === 'string' && agent.sessionId.trim().length > 0 ? agent.sessionId : null)
    || DEFAULT_SESSION_KEY;
}

function resolveAssembleSessionKey(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_SESSION_KEY;
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId.trim().length > 0) return assembleCtx.sessionId;
  const direct = sessionKeyFromSessionValue(assembleCtx.session);
  if (direct) return direct;
  if (assembleCtx.agent && typeof assembleCtx.agent === 'object') {
    const agentDirect = sessionKeyFromSessionValue(assembleCtx.agent.session);
    if (agentDirect) return agentDirect;
    if (typeof assembleCtx.agent.sessionId === 'string' && assembleCtx.agent.sessionId.trim().length > 0) return assembleCtx.agent.sessionId;
  }
  return DEFAULT_SESSION_KEY;
}

export function extractCheckpointFromSessionEvent(a, b) {
  const sources = [a, b].filter((item) => item && typeof item === 'object');
  let event = null;
  for (const item of sources) {
    if (item.type === CHECKPOINT_EVENT_TYPE) {
      event = item;
      break;
    }
    if (item.event && typeof item.event === 'object' && item.event.type === CHECKPOINT_EVENT_TYPE) {
      event = item.event;
      break;
    }
  }
  if (!event) return null;
  let sessionKey = null;
  for (const item of sources) {
    if (item === event) continue;
    const direct = sessionKeyFromSessionValue(item);
    if (direct) {
      sessionKey = direct;
      break;
    }
    if (item.session) {
      const fromSession = sessionKeyFromSessionValue(item.session);
      if (fromSession) {
        sessionKey = fromSession;
        break;
      }
    }
  }
  if (!sessionKey) {
    if (typeof event.sessionId === 'string' && event.sessionId.trim().length > 0) sessionKey = event.sessionId;
    else sessionKey = sessionKeyFromSessionValue(event.session);
  }
  const data = event.data && typeof event.data === 'object' ? event.data : null;
  let rawCandidate = null;
  if (data) {
    if (data.candidate !== undefined) rawCandidate = data.candidate;
    else if ('s' in data || 'text' in data) rawCandidate = data;
  }
  if (rawCandidate === null && event.candidate !== undefined) rawCandidate = event.candidate;
  if (rawCandidate === null) return null;
  return { sessionKey: sessionKey || DEFAULT_SESSION_KEY, candidate: rawCandidate };
}

export function apply(ctx, config = {}) {
  const defaultEnabled = config?.enabeld !== false;
  const sessions = new Map();

  function getState(sessionKey) {
    let state = sessions.get(sessionKey);
    if (!state) {
      state = createInsightState(defaultEnabled);
      sessions.set(sessionKey, state);
    }
    return state;
  }

  function handleCandidate(sessionKey, candidate) {
    const current = getState(sessionKey);
    const result = admitHypothesis(current, candidate);
    if (result.state !== current) sessions.set(sessionKey, result.state);
    return {
      admitted: result.admitted,
      reason: result.reason,
      accepted: readAcceptedHypotheses(result.state)
    };
  }

  ctx.on('session/event', (a, b) => {
    const checkpoint = extractCheckpointFromSessionEvent(a, b);
    if (!checkpoint) return;
    let candidate;
    try {
      candidate = parseCandidate(checkpoint.candidate);
    } catch (error) {
      return;
    }
    handleCandidate(checkpoint.sessionKey, candidate);
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Synthetic insight-memory admission gate. Actions: submit a candidate hypothesis {id,text,s,r}; read admitted hypotheses; configure the per-session admission switch. A candidate is admitted only when the switch is enabled and s > r; otherwise it is rejected and state is unchanged. Not for clinical use.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['submit', 'read', 'configure'],
          description: 'Operation to perform.'
        },
        candidate: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Synthetic candidate identifier.' },
            text: { type: 'string', description: 'Synthetic candidate text.' },
            s: { type: 'number', description: 'Supporting score supplied by the host.' },
            r: { type: 'number', description: 'Counter-evidence score supplied by the host.' }
          },
          required: ['id', 'text', 's', 'r']
        },
        enabeld: {
          type: 'boolean',
          description: 'Admission switch to set when action is configure.'
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args || {};
      const sessionKey = resolveAgentSessionKey(exec?.agent);
      if (input.action === 'configure') {
        if (typeof input.enabeld !== 'boolean') {
          throw new Error('configure requires boolean enabeld');
        }
        const next = configureAdmission(getState(sessionKey), input.enabeld);
        sessions.set(sessionKey, next);
        return { enabeld: next.enabeld, accepted: readAcceptedHypotheses(next) };
      }
      if (input.action === 'read') {
        const state = getState(sessionKey);
        return { enabeld: state.enabeld, accepted: readAcceptedHypotheses(state) };
      }
      if (input.action === 'submit') {
        const candidate = parseCandidate(input.candidate);
        const result = handleCandidate(sessionKey, candidate);
        return { admitted: result.admitted, reason: result.reason, accepted: result.accepted };
      }
      throw new Error('unknown action: ' + String(input.action));
    }
  });

  ctx.systemPrompt.section({
    name: 'hypothesis-admission-gate/insight',
    order: 850,
    text: (assembleCtx) => {
      const sessionKey = resolveAssembleSessionKey(assembleCtx);
      const state = sessions.get(sessionKey);
      return state ? renderInsightPrompt(state) : '';
    }
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
}
