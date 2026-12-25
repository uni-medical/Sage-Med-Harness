// LOCKED: false
export const name = 'critic-feedback-round-limit';
export const inject = [];

function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('criticFeedbackRoundLimit: sessionId must be a non-empty string');
  }
}

export function normalizeConfig(input, defaults = {}) {
  const raw = input ?? {};
  const base = defaults ?? {};
  const limit = raw.limit ?? base.limit ?? 5;
  const enabled = raw.enabled ?? base.enabled ?? true;
  if (typeof limit !== 'number' || limit < 1 || limit % 1 !== 0) {
    throw new Error('criticFeedbackRoundLimit: limit must be a positive integer');
  }
  if (typeof enabled !== 'boolean') {
    throw new Error('criticFeedbackRoundLimit: enabled must be a boolean');
  }
  return { limit, enabled };
}

export function initState(sessionId, config = {}) {
  requireSessionId(sessionId);
  const cfg = normalizeConfig(config, { limit: 5, enabled: true });
  return {
    sessionId,
    round: 0,
    limit: cfg.limit,
    enabled: cfg.enabled,
    approved: false,
    forcedAccept: false,
    ended: false,
    reason: null,
    response: null,
    lastFeedback: null
  };
}

export function getDecision(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('criticFeedbackRoundLimit: state is required');
  }
  const accepted = state.approved || state.forcedAccept;
  return {
    sessionId: state.sessionId,
    round: state.round,
    limit: state.limit,
    enabled: state.enabled,
    approved: state.approved,
    forcedAccept: state.forcedAccept,
    ended: state.ended,
    accepted,
    action: state.forcedAccept ? 'force-accept' : state.approved ? 'accept' : 'revise',
    shouldRevise: !state.ended,
    shouldSubmitToCritic: !state.ended,
    reason: state.reason,
    acceptedResponse: accepted ? state.response : null
  };
}

export function recordAgentResponse(state, response) {
  if (!state || typeof state !== 'object') {
    throw new Error('criticFeedbackRoundLimit: state is required');
  }
  if (state.ended) {
    return { state, decision: getDecision(state) };
  }
  const next = { ...state, response };
  return { state: next, decision: getDecision(next) };
}

export function recordCriticFeedback(state, feedback) {
  if (!state || typeof state !== 'object') {
    throw new Error('criticFeedbackRoundLimit: state is required');
  }
  if (!feedback || typeof feedback !== 'object' || typeof feedback.approved !== 'boolean') {
    throw new Error('criticFeedbackRoundLimit: feedback.approved must be a boolean');
  }
  if (state.ended) {
    return { state, decision: getDecision(state) };
  }
  const round = state.round + 1;
  let next = { ...state, round, lastFeedback: { approved: feedback.approved } };
  if (feedback.approved) {
    next = { ...next, approved: true, ended: true, forcedAccept: false, reason: 'critic-approved' };
  } else if (state.enabled && round >= state.limit) {
    next = { ...next, forcedAccept: true, ended: true, reason: 'round-limit' };
  }
  return { state: next, decision: getDecision(next) };
}

export function apply(ctx, config = {}) {
  const defaults = normalizeConfig(config, { limit: 5, enabled: true });
  const decisionOf = getDecision;
  const recordResponse = recordAgentResponse;
  const recordFeedback = recordCriticFeedback;
  const sessions = new Map();
  const getOrCreate = (sessionId) => {
    const current = sessions.get(sessionId);
    if (current) return current;
    const created = initState(sessionId, defaults);
    sessions.set(sessionId, created);
    return created;
  };
  const reevaluateLimit = (state) => {
    if (!state.ended && !state.approved && state.enabled && state.round >= state.limit) {
      return { ...state, forcedAccept: true, ended: true, reason: 'round-limit' };
    }
    return state;
  };
  const service = {
    configure(sessionId, patch = {}) {
      requireSessionId(sessionId);
      const current = getOrCreate(sessionId);
      const cfg = normalizeConfig(patch, { limit: current.limit, enabled: current.enabled });
      let next = { ...current, limit: cfg.limit, enabled: cfg.enabled };
      next = reevaluateLimit(next);
      sessions.set(sessionId, next);
      return decisionOf(next);
    },
    recordAgentResponse(sessionId, response) {
      requireSessionId(sessionId);
      const current = getOrCreate(sessionId);
      const step = recordResponse(current, response);
      sessions.set(sessionId, step.state);
      return step.decision;
    },
    recordCriticFeedback(sessionId, feedback) {
      requireSessionId(sessionId);
      const current = getOrCreate(sessionId);
      const step = recordFeedback(current, feedback);
      sessions.set(sessionId, step.state);
      return step.decision;
    },
    getDecision(sessionId) {
      requireSessionId(sessionId);
      const current = sessions.get(sessionId);
      return decisionOf(current ?? initState(sessionId, defaults));
    },
    clear(sessionId) {
      requireSessionId(sessionId);
      return { cleared: sessions.delete(sessionId) };
    }
  };
  ctx.provide('criticFeedbackRoundLimit', service);
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    if (!event || typeof event !== 'object') return;
    const data = event.data ?? event.payload ?? event;
    if (!data || typeof data !== 'object') return;
    if (event.type === 'critic/feedback' && typeof data.approved === 'boolean') {
      service.recordCriticFeedback(session.id, { approved: data.approved });
    } else if (event.type === 'agent/response' && data.response !== undefined) {
      service.recordAgentResponse(session.id, data.response);
    }
  }, { global: true });
  ctx.effect(() => {
    return () => {
      sessions.clear();
    };
  });
}
