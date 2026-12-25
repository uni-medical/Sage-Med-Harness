// LOCKED: false
export const name = 'ten-iteration-stop-export';
export const inject = [];

export const TEN_ITERATIONS = 10;
export const SERVICE_NAME = 'tenIterationStopExport';

export function isPlanObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createSessionState(sessionId) {
  return {
    sessionId,
    completedIterations: 0,
    status: 'active',
    stopReason: null,
    latestPlan: null,
    pendingPlan: null,
    exportedPlan: null,
    exportStatus: 'not-ready',
    awaitingTurnCompletion: false,
  };
}

export function stageSessionPlan(state, plan) {
  if (state === null || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!isPlanObject(plan)) {
    throw new TypeError('plan must be a JSON object');
  }
  if (state.status === 'stopped') {
    return state;
  }
  return { ...state, pendingPlan: plan };
}

export function recordIterationCompletion(state, plan) {
  if (state === null || typeof state !== 'object' || typeof state.completedIterations !== 'number') {
    throw new TypeError('state must be an iteration state');
  }
  if (plan !== undefined && plan !== null && !isPlanObject(plan)) {
    throw new TypeError('plan must be a JSON object or null');
  }
  if (state.status === 'stopped') {
    return state;
  }
  const effectivePlan = plan === undefined ? state.pendingPlan : plan;
  if (effectivePlan !== undefined && effectivePlan !== null && !isPlanObject(effectivePlan)) {
    throw new TypeError('pending plan must be a JSON object or null');
  }
  const completedIterations = state.completedIterations + 1;
  const latestPlan = effectivePlan === undefined || effectivePlan === null ? state.latestPlan : effectivePlan;
  const terminated = completedIterations >= TEN_ITERATIONS;
  return {
    ...state,
    completedIterations,
    awaitingTurnCompletion: false,
    pendingPlan: null,
    status: terminated ? 'stopped' : 'active',
    stopReason: terminated ? 'iteration-limit' : null,
    latestPlan,
    exportedPlan: terminated ? latestPlan : null,
    exportStatus: terminated ? (latestPlan === null ? 'missing-plan' : 'ready') : 'not-ready',
  };
}

export function nextRoundDecision(state) {
  if (state === null || typeof state !== 'object') {
    return { allow: false, reason: 'unknown-session', termination: null };
  }
  const atLimit = state.status === 'stopped' || state.completedIterations >= TEN_ITERATIONS;
  if (!atLimit) {
    return { allow: true, reason: 'below-iteration-limit', termination: null };
  }
  return {
    allow: false,
    reason: state.stopReason ?? 'iteration-limit',
    termination: {
      terminated: true,
      completedIterations: state.completedIterations,
      stopReason: state.stopReason ?? 'iteration-limit',
      exportedPlan: state.exportedPlan ?? null,
      exportStatus: state.exportStatus ?? 'unknown',
    },
  };
}

export function publicSessionState(state) {
  if (state === null || typeof state !== 'object') {
    return null;
  }
  const decision = nextRoundDecision(state);
  return {
    sessionId: state.sessionId,
    completedIterations: state.completedIterations,
    status: state.status,
    stopReason: state.stopReason,
    exportedPlan: state.exportedPlan,
    exportStatus: state.exportStatus,
    allowNextRound: decision.allow,
    awaitingTurnCompletion: state.awaitingTurnCompletion,
  };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function resolveSessionId(input) {
  if (isNonEmptyString(input)) {
    return input;
  }
  if (input === null || typeof input !== 'object') {
    return null;
  }
  if (isNonEmptyString(input.sessionId)) {
    return input.sessionId;
  }
  const agent = input.agent;
  if (isNonEmptyString(agent?.id)) {
    return agent.id;
  }
  if (isNonEmptyString(agent?.session?.id)) {
    return agent.session.id;
  }
  return null;
}

function extractEventPlan(event) {
  const candidates = [event?.plan, event?.data?.plan];
  for (const candidate of candidates) {
    if (isPlanObject(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  const sessions = new Map();

  function readSession(sessionId) {
    return sessions.get(sessionId);
  }

  function completeIteration(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, error: 'missing-session-id' };
    }
    const plan = input.plan;
    if (plan !== undefined && plan !== null && !isPlanObject(plan)) {
      return { ok: false, error: 'invalid-plan', sessionId };
    }
    const current = readSession(sessionId) ?? createSessionState(sessionId);
    const next = recordIterationCompletion(current, plan);
    sessions.set(sessionId, next);
    return {
      ok: true,
      ...publicSessionState(next),
      terminated: next.status === 'stopped',
    };
  }

  function stagePlan(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, error: 'missing-session-id' };
    }
    if (!isPlanObject(input.plan)) {
      return { ok: false, error: 'invalid-plan', sessionId };
    }
    const current = readSession(sessionId) ?? createSessionState(sessionId);
    if (current.status === 'stopped') {
      return { ok: false, error: 'session-stopped', ...publicSessionState(current) };
    }
    const next = stageSessionPlan(current, input.plan);
    sessions.set(sessionId, next);
    return {
      ok: true,
      sessionId,
      status: next.status,
      completedIterations: next.completedIterations,
      pending: true,
    };
  }

  function requestNextRound(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, startedRound: false, error: 'missing-session-id' };
    }
    const current = readSession(sessionId) ?? createSessionState(sessionId);
    const decision = nextRoundDecision(current);
    if (!decision.allow) {
      return {
        ok: true,
        sessionId,
        startedRound: false,
        terminated: true,
        reason: decision.reason,
        ...publicSessionState(current),
      };
    }
    const agent = input.agent;
    if (agent === null || typeof agent !== 'object' || typeof agent.followup !== 'function') {
      return { ok: false, sessionId, startedRound: false, error: 'missing-agent' };
    }
    if (!isNonEmptyString(input.prompt)) {
      return { ok: false, sessionId, startedRound: false, error: 'missing-prompt' };
    }
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: input.prompt }],
      });
    } catch (error) {
      return {
        ok: false,
        sessionId,
        startedRound: false,
        error: 'followup-failed',
        message: error && error.message ? String(error.message) : String(error),
      };
    }
    const next = { ...current, awaitingTurnCompletion: true };
    sessions.set(sessionId, next);
    return {
      ok: true,
      sessionId,
      startedRound: true,
      terminated: false,
      completedIterations: next.completedIterations,
      status: next.status,
      allowNextRound: true,
    };
  }

  function getState(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, error: 'missing-session-id' };
    }
    const state = readSession(sessionId);
    if (state === undefined) {
      return { ok: false, error: 'unknown-session', sessionId };
    }
    return { ok: true, ...publicSessionState(state) };
  }

  function getExportedPlan(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, error: 'missing-session-id' };
    }
    const state = readSession(sessionId);
    if (state === undefined) {
      return { ok: false, error: 'unknown-session', sessionId };
    }
    if (state.status !== 'stopped' || state.exportStatus !== 'ready') {
      return {
        ok: false,
        sessionId,
        error: state.status === 'stopped' ? 'missing-plan' : 'not-ready',
        ...publicSessionState(state),
      };
    }
    return {
      ok: true,
      sessionId,
      terminated: true,
      completedIterations: state.completedIterations,
      exportedPlan: state.exportedPlan,
      exportStatus: state.exportStatus,
      stopReason: state.stopReason,
    };
  }

  function clearSession(input = {}) {
    const sessionId = resolveSessionId(input);
    if (sessionId === null) {
      return { ok: false, error: 'missing-session-id' };
    }
    return { ok: true, sessionId, cleared: sessions.delete(sessionId) };
  }

  ctx.on('session/event', (session, event) => {
    if (session === null || typeof session !== 'object' || event === null || typeof event !== 'object') {
      return;
    }
    if (event.type !== 'turn/end') {
      return;
    }
    const sessionId = session.id;
    if (!isNonEmptyString(sessionId)) {
      return;
    }
    const current = readSession(sessionId);
    if (current === undefined || current.status === 'stopped' || current.awaitingTurnCompletion !== true) {
      return;
    }
    const eventPlan = extractEventPlan(event);
    let next;
    try {
      next = recordIterationCompletion(current, eventPlan);
    } catch (error) {
      return;
    }
    sessions.set(sessionId, next);
  }, { global: true });

  ctx.provide(SERVICE_NAME, {
    completeIteration,
    stagePlan,
    requestNextRound,
    getState,
    getExportedPlan,
    clearSession,
  });

  ctx.effect(() => () => {
    sessions.clear();
  });
}
