// LOCKED: false
export const name = 'session-interrupt-control';
export const inject = ['tools'];

function isSessionId(value) {
  return typeof value === 'string' && value.length > 0;
}

function agentSessionId(agent) {
  if (!agent) return null;
  const id = agent.session?.id ?? agent.id ?? null;
  return isSessionId(id) ? id : null;
}

export function createControlState(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const synthetic = {};
  const sessions = {};
  if (Array.isArray(opts.syntheticSessionIds)) {
    for (const raw of opts.syntheticSessionIds) {
      if (!isSessionId(raw)) continue;
      synthetic[raw] = true;
      if (!sessions[raw]) sessions[raw] = { active: false, interrupted: false };
    }
  }
  return {
    enabled: opts.enabled === true,
    synthetic,
    sessions,
    activeSessionId: null
  };
}

export function registerSyntheticSession(state, sessionId) {
  if (!state || !isSessionId(sessionId)) return state;
  if (state.synthetic?.[sessionId] === true) return state;
  const existing = state.sessions?.[sessionId] ?? { active: false, interrupted: false };
  return {
    ...state,
    synthetic: { ...(state.synthetic ?? {}), [sessionId]: true },
    sessions: { ...(state.sessions ?? {}), [sessionId]: existing }
  };
}

export function activateSyntheticSession(state, sessionId) {
  if (!state || !isSessionId(sessionId)) return state;
  if (state.synthetic?.[sessionId] !== true) return state;
  const record = state.sessions?.[sessionId];
  if (!record || record.interrupted === true) return state;
  if (state.activeSessionId === sessionId && record.active === true) return state;
  const sessions = { ...(state.sessions ?? {}) };
  const previousId = state.activeSessionId;
  if (previousId && previousId !== sessionId && sessions[previousId]) {
    sessions[previousId] = { ...sessions[previousId], active: false };
  }
  sessions[sessionId] = { ...record, active: true };
  return { ...state, activeSessionId: sessionId, sessions };
}

export function decideStopSignal(state, sessionId) {
  if (!state || !isSessionId(sessionId)) {
    return { interrupt: false, reason: 'invalid-session', sessionId: isSessionId(sessionId) ? sessionId : null };
  }
  if (state.enabled !== true) return { interrupt: false, reason: 'control-disabled', sessionId };
  if (state.synthetic?.[sessionId] !== true) return { interrupt: false, reason: 'not-synthetic-session', sessionId };
  const record = state.sessions?.[sessionId];
  if (!record) return { interrupt: false, reason: 'unknown-session', sessionId };
  if (record.interrupted === true) return { interrupt: false, reason: 'already-interrupted', sessionId };
  if (state.activeSessionId !== sessionId || record.active !== true) {
    return { interrupt: false, reason: 'not-active-session', sessionId };
  }
  return { interrupt: true, reason: 'stop-signal-matched', sessionId };
}

export function commitSessionInterrupted(state, sessionId) {
  if (!state || !isSessionId(sessionId)) return state;
  const record = state.sessions?.[sessionId];
  if (!record || record.interrupted === true) return state;
  const sessions = {
    ...(state.sessions ?? {}),
    [sessionId]: { ...record, active: false, interrupted: true }
  };
  return {
    ...state,
    activeSessionId: state.activeSessionId === sessionId ? null : state.activeSessionId,
    sessions
  };
}

export function sessionStatus(state, sessionId) {
  const id = isSessionId(sessionId) ? sessionId : null;
  const registered = id ? state?.synthetic?.[id] === true : false;
  const record = id ? state?.sessions?.[id] : undefined;
  const active = Boolean(registered && record && record.active === true && state?.activeSessionId === id);
  const interrupted = Boolean(record && record.interrupted === true);
  let status = 'unregistered';
  if (interrupted) status = 'interrupted';
  else if (active) status = 'active';
  else if (registered) status = 'registered';
  return {
    enabled: state?.enabled === true,
    activeSessionId: state?.activeSessionId ?? null,
    sessionId: id,
    registered,
    active,
    interrupted,
    status
  };
}

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  let state = createControlState({
    enabled: cfg.enabled === true,
    syntheticSessionIds: Array.isArray(cfg.syntheticSessionIds) ? cfg.syntheticSessionIds : []
  });
  const stopEventType = typeof cfg.stopEventType === 'string' && cfg.stopEventType.length > 0 ? cfg.stopEventType : null;
  const agents = new Map();

  async function executeStop(sessionId, agent) {
    const decision = decideStopSignal(state, sessionId);
    if (!decision.interrupt) {
      return { interrupted: false, sessionId, reason: decision.reason, control: sessionStatus(state, sessionId) };
    }
    const previousState = state;
    state = commitSessionInterrupted(state, sessionId);
    if (agent) {
      if (typeof agent.cancel !== 'function') {
        state = previousState;
        return { interrupted: false, sessionId, reason: 'cancel-unavailable', control: sessionStatus(state, sessionId) };
      }
      try {
        await Promise.resolve(agent.cancel());
      } catch (err) {
        state = previousState;
        return {
          interrupted: false,
          sessionId,
          reason: 'cancel-failed',
          message: String(err?.message ?? err),
          control: sessionStatus(state, sessionId)
        };
      }
    }
    return {
      interrupted: true,
      sessionId,
      cancelled: Boolean(agent),
      control: sessionStatus(state, sessionId)
    };
  }

  ctx.tools.register({
    name: 'sessionInterruptControl',
    description: 'Generic synthetic-session runtime control. Actions: setEnabled, registerSession, stop, status. It only handles explicit abstract stop signals for registered synthetic sessions; it performs no clinical judgement.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['setEnabled', 'registerSession', 'stop', 'status'] },
        enabled: { type: 'boolean' },
        sessionId: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args && typeof args === 'object' ? args : {};
      const action = input.action;
      if (action === 'setEnabled') {
        if (input.enabled === undefined) return { ok: false, reason: 'missing-enabled' };
        if (typeof input.enabled !== 'boolean') throw new Error('sessionInterruptControl: enabled must be boolean');
        state = { ...state, enabled: input.enabled };
        const summary = sessionStatus(state, null);
        return { ok: true, enabled: summary.enabled, activeSessionId: summary.activeSessionId };
      }
      if (action === 'registerSession') {
        const sessionId = input.sessionId;
        if (!isSessionId(sessionId)) return { ok: false, reason: 'missing-session-id' };
        state = registerSyntheticSession(state, sessionId);
        const execAgent = exec?.agent ?? null;
        const execSessionId = agentSessionId(execAgent);
        let knownAgent = agents.get(sessionId) ?? null;
        if (!knownAgent && execSessionId === sessionId) knownAgent = execAgent;
        if (knownAgent && state.sessions?.[sessionId]?.interrupted !== true) {
          state = activateSyntheticSession(state, sessionId);
        }
        return { ok: true, ...sessionStatus(state, sessionId) };
      }
      if (action === 'stop') {
        const sessionId = input.sessionId;
        if (!isSessionId(sessionId)) return { interrupted: false, sessionId: null, reason: 'missing-session-id' };
        const execAgent = exec?.agent ?? null;
        const execSessionId = agentSessionId(execAgent);
        if (execSessionId && execSessionId !== sessionId) {
          return { interrupted: false, sessionId, reason: 'agent-session-mismatch' };
        }
        const agent = (execSessionId === sessionId ? execAgent : null) ?? agents.get(sessionId) ?? null;
        return await executeStop(sessionId, agent);
      }
      if (action === 'status') {
        if (input.sessionId !== undefined && typeof input.sessionId !== 'string') {
          throw new Error('sessionInterruptControl: sessionId must be string');
        }
        return { ok: true, ...sessionStatus(state, input.sessionId) };
      }
      throw new Error('sessionInterruptControl: invalid action');
    }
  });

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id ?? event?.sessionId ?? event?.session?.id ?? null;
    if (!isSessionId(sessionId)) return;
    const type = event?.type;
    if (stopEventType !== null && type === stopEventType) {
      const targetId = isSessionId(event?.sessionId) ? event.sessionId : sessionId;
      const agent = agents.get(targetId) ?? null;
      void executeStop(targetId, agent).catch(() => {});
      return;
    }
    state = activateSyntheticSession(state, sessionId);
  }, { global: true });

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? null;
    if (!agent) return;
    const sessionId = agentSessionId(agent);
    if (!sessionId) return;
    agents.set(sessionId, agent);
    const record = state.sessions?.[sessionId];
    if (record?.interrupted === true) {
      if (typeof agent.cancel === 'function') {
        try {
          const result = agent.cancel();
          if (result && typeof result.then === 'function') result.catch(() => {});
        } catch {}
      }
      return;
    }
    if (state.synthetic?.[sessionId] === true) {
      state = activateSyntheticSession(state, sessionId);
    }
  }, { global: true });
}
