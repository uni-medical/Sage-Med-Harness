// LOCKED: false
export const name = 'max-round-forced-conclusion';
export const inject = [];

export function validateConfig(config = {}) {
  const src = config ?? {};
  const errors = [];
  const rawMax = src.maxInteractionRounds;
  const rawPrompt = src.conclusionPrompt;
  let max = null;
  let prompt = null;
  if (rawMax === undefined || rawMax === null) {
    errors.push('missing:maxInteractionRounds');
  } else if (!Number.isInteger(rawMax) || rawMax < 1) {
    errors.push('invalid:maxInteractionRounds');
  } else {
    max = rawMax;
  }
  if (rawPrompt === undefined || rawPrompt === null) {
    errors.push('missing:conclusionPrompt');
  } else if (typeof rawPrompt !== 'string' || rawPrompt.trim().length === 0) {
    errors.push('invalid:conclusionPrompt');
  } else {
    prompt = rawPrompt;
  }
  return { ok: errors.length === 0, maxInteractionRounds: max, conclusionPrompt: prompt, errors };
}

function assertSessionState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('session state must be an object');
  }
  if (!Number.isInteger(state.round) || state.round < 0) {
    throw new TypeError('session state round must be a non-negative integer');
  }
  if (typeof state.conclusive !== 'boolean') {
    throw new TypeError('session state conclusive must be a boolean');
  }
  if (state.phase !== 'running' && state.phase !== 'forcing' && state.phase !== 'ended') {
    throw new TypeError('session state phase is invalid');
  }
}

function assertMaxInteractionRounds(maxInteractionRounds) {
  if (!Number.isInteger(maxInteractionRounds) || maxInteractionRounds < 1) {
    throw new TypeError('maxInteractionRounds must be a positive integer');
  }
}

export function makeSessionState() {
  return { round: 0, conclusive: false, phase: 'running' };
}

export function reduceTurnEnd(state, maxInteractionRounds) {
  assertSessionState(state);
  assertMaxInteractionRounds(maxInteractionRounds);
  if (state.phase === 'ended') {
    return { state, action: 'none' };
  }
  if (state.phase === 'forcing') {
    return { state: { ...state, phase: 'ended' }, action: 'end' };
  }
  const round = state.round + 1;
  if (!state.conclusive && round >= maxInteractionRounds) {
    return { state: { ...state, round, phase: 'forcing' }, action: 'force' };
  }
  return { state: { ...state, round }, action: 'none' };
}

export function setConclusiveStatus(state, conclusive = true) {
  assertSessionState(state);
  if (typeof conclusive !== 'boolean') {
    throw new TypeError('conclusive must be a boolean');
  }
  return { ...state, conclusive };
}

function resolveSessionId(session, agent) {
  if (session && typeof session.id === 'string' && session.id.length > 0) {
    return session.id;
  }
  if (agent && agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
    return agent.id;
  }
  return null;
}

function errorText(err) {
  if (err && typeof err.message === 'string') {
    return err.message;
  }
  return String(err);
}

function isInteractionEvent(type) {
  return typeof type === 'string' && (
    type.indexOf('request') !== -1 ||
    type.indexOf('step') !== -1 ||
    type.indexOf('tool') !== -1
  );
}

export function apply(ctx, config = {}) {
  let cfg = validateConfig(config);
  const states = new Map();
  const agents = new Map();
  const sources = new Map();
  const errors = new Map();
  const activity = new Map();
  const promptSent = new Map();
  const wrappedAgents = new Set();

  function requireSessionId(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string');
    }
  }

  function clearTrackedSession(sessionId) {
    const trackedAgent = agents.get(sessionId);
    activity.delete(sessionId);
    promptSent.delete(sessionId);
    if (trackedAgent) {
      wrappedAgents.delete(trackedAgent);
    }
    states.delete(sessionId);
    agents.delete(sessionId);
    sources.delete(sessionId);
    errors.delete(sessionId);
  }

  function enqueueFinalPrompt(agent, prompt) {
    if (!agent || typeof agent.followup !== 'function') {
      throw new Error('host agent does not expose followup');
    }
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }]
    });
  }

  function endAgent(agent, sessionId) {
    if (!agent || typeof agent.cancel !== 'function') {
      errors.set(sessionId, 'agent.cancel unavailable');
      return false;
    }
    try {
      const result = agent.cancel();
      if (result && typeof result.then === 'function' && typeof result.catch === 'function') {
        result.catch((err) => {
          if (states.has(sessionId)) {
            errors.set(sessionId, 'cancel: ' + errorText(err));
          }
        });
      }
      return true;
    } catch (err) {
      errors.set(sessionId, 'cancel: ' + errorText(err));
      return false;
    }
  }

  function advanceSession(sessionId, defferPrompt = false) {
    if (!cfg.ok) {
      return { sessionId, action: 'none', reason: 'config-invalid', configErrors: cfg.errors.slice() };
    }
    const state = states.get(sessionId);
    const agent = agents.get(sessionId);
    if (!state || !agent) {
      return { sessionId, action: 'none', reason: 'not-tracked' };
    }
    if (state.phase === 'forcing' && promptSent.get(sessionId) !== true) {
      return { sessionId, action: 'none', reason: 'prompt-pending', phase: state.phase, round: state.round };
    }
    let reduced;
    try {
      reduced = reduceTurnEnd(state, cfg.maxInteractionRounds);
    } catch (err) {
      const msg = errorText(err);
      errors.set(sessionId, msg);
      return { sessionId, action: 'none', reason: 'state-error', error: msg };
    }
    states.set(sessionId, reduced.state);
    if (reduced.action === 'force') {
      if (promptSent.get(sessionId) === true) {
        return { sessionId, action: 'force', phase: reduced.state.phase, round: reduced.state.round };
      }
      const promt = cfg.conclusionPrompt;
      const inject = () => {
        activity.delete(sessionId);
        promptSent.set(sessionId, true);
        try {
          enqueueFinalPrompt(agent, promt);
        } catch (err) {
          const latest = states.get(sessionId);
          if (!latest) {
            return;
          }
          promptSent.set(sessionId, false);
          errors.set(sessionId, errorText(err));
          states.set(sessionId, { ...latest, phase: 'running' });
        }
      };
      if (defferPrompt) {
        const injectWhenIdle = () => {
          const current = states.get(sessionId);
          if (!current || current.phase !== 'forcing' || promptSent.get(sessionId) === true) {
            return;
          }
          inject();
        };
        let idleWait = null;
        try {
          if (typeof agent.whenIdle === 'function') {
            idleWait = agent.whenIdle();
          }
        } catch (err) {
          errors.set(sessionId, 'whenIdle: ' + errorText(err));
        }
        if (idleWait && typeof idleWait.then === 'function') {
          idleWait.then(injectWhenIdle, (err) => {
            errors.set(sessionId, 'whenIdle: ' + errorText(err));
          });
        } else {
          Promise.resolve().then(injectWhenIdle);
        }
        return { sessionId, action: 'force', phase: reduced.state.phase, round: reduced.state.round };
      }
      try {
        activity.delete(sessionId);
        promptSent.set(sessionId, true);
        enqueueFinalPrompt(agent, promt);
        return { sessionId, action: 'force', phase: reduced.state.phase, round: reduced.state.round };
      } catch (err) {
        promptSent.set(sessionId, false);
        const msg = errorText(err);
        errors.set(sessionId, msg);
        states.set(sessionId, { ...state, round: reduced.state.round });
        return {
          sessionId,
          action: 'none',
          reason: 'prompt-failed',
          error: msg,
          phase: state.phase,
          round: reduced.state.round
        };
      }
    }
    if (reduced.action === 'end') {
      const ended = endAgent(agent, sessionId);
      if (ended) {
        clearTrackedSession(sessionId);
        return { sessionId, action: 'end', ended: true, phase: 'ended', round: reduced.state.round };
      }
      return {
        sessionId,
        action: 'end',
        ended: false,
        reason: 'cancel-failed',
        phase: 'ended',
        round: reduced.state.round
      };
    }
    return { sessionId, action: 'none', phase: reduced.state.phase, round: reduced.state.round };
  }

  function scheduleTerminalPrompt(sessionId) {
    if (!cfg.ok || promptSent.get(sessionId) === true) {
      return false;
    }
    const current = states.get(sessionId);
    const agent = agents.get(sessionId);
    if (
      !current ||
      !agent ||
      current.phase !== 'running' ||
      current.conclusive ||
      sources.get(sessionId) === 'service' ||
      current.round + 1 < cfg.maxInteractionRounds
    ) {
      return false;
    }
    promptSent.set(sessionId, true);
    Promise.resolve().then(() => {
      const latest = states.get(sessionId);
      const tracked = agents.get(sessionId);
      if (
        !latest ||
        !tracked ||
        latest.conclusive ||
        promptSent.get(sessionId) !== true ||
        (latest.phase !== 'running' && latest.phase !== 'forcing')
      ) {
        return;
      }
      try {
        enqueueFinalPrompt(tracked, cfg.conclusionPrompt);
      } catch (err) {
        promptSent.set(sessionId, false);
        errors.set(sessionId, errorText(err));
      }
    });
    return true;
  }

  function reportInteractionRound(sessionId) {
    requireSessionId(sessionId);
    if (!cfg.ok) {
      return { sessionId, action: 'none', reason: 'config-invalid', configErrors: cfg.errors.slice() };
    }
    const source = sources.get(sessionId);
    if (source === 'event') {
      return { sessionId, action: 'none', reason: 'event-driven' };
    }
    if (!states.has(sessionId) || !agents.has(sessionId)) {
      return { sessionId, action: 'none', reason: 'not-tracked' };
    }
    if (!source) {
      sources.set(sessionId, 'service');
    }
    return advanceSession(sessionId);
  }

  function markConclusive(sessionId, conclusive = true) {
    requireSessionId(sessionId);
    if (typeof conclusive !== 'boolean') {
      throw new TypeError('conclusive must be a boolean');
    }
    const state = states.get(sessionId);
    if (!state) {
      return { sessionId, found: false, conclusive, tracked: false, action: 'none', reason: 'not-tracked' };
    }
    if (state.phase === 'forcing') {
      const next = setConclusiveStatus(state, conclusive);
      states.set(sessionId, next);
      return { sessionId, found: true, conclusive, tracked: true, phase: next.phase, action: 'none' };
    }
    if (conclusive) {
      clearTrackedSession(sessionId);
      return { sessionId, found: false, conclusive: true, tracked: false, action: 'none' };
    }
    const next = setConclusiveStatus(state, false);
    states.set(sessionId, next);
    return { sessionId, found: true, conclusive: false, tracked: true, phase: next.phase, action: 'none' };
  }

  function getState(sessionId) {
    requireSessionId(sessionId);
    const state = states.get(sessionId);
    if (!state) {
      return { sessionId, found: false };
    }
    return {
      sessionId,
      found: true,
      round: state.round,
      conclusive: state.conclusive,
      phase: state.phase,
      hasAgent: agents.has(sessionId),
      source: sources.get(sessionId) ?? null,
      lastError: errors.get(sessionId) ?? null
    };
  }

  function clearSession(sessionId) {
    requireSessionId(sessionId);
    const cleared = states.has(sessionId) || agents.has(sessionId) || sources.has(sessionId) || errors.has(sessionId);
    clearTrackedSession(sessionId);
    return { sessionId, cleared };
  }

  function configure(nextConfig) {
    cfg = validateConfig(nextConfig);
    return {
      ok: cfg.ok,
      errors: cfg.errors.slice(),
      maxInteractionRounds: cfg.maxInteractionRounds,
      hasPrompt: cfg.conclusionPrompt !== null
    };
  }

  function getStatus() {
    return {
      plugin: name,
      ready: cfg.ok,
      errors: cfg.errors.slice(),
      maxInteractionRounds: cfg.maxInteractionRounds,
      hasPrompt: cfg.conclusionPrompt !== null,
      activeSessions: states.size
    };
  }

  const api = {
    reportInteractionRound,
    markConclusive,
    getState,
    clearSession,
    configure,
    getStatus
  };

  ctx.provide('maxRoundForcedConclusion', api);

  ctx.on('agent/created', (payload = {}) => {
    const agent = payload ? payload.agent : null;
    if (!agent) {
      return;
    }
    const sessionId = resolveSessionId(agent.session, agent);
    if (!sessionId) {
      return;
    }
    if (!states.has(sessionId)) {
      states.set(sessionId, makeSessionState());
    }
    agents.set(sessionId, agent);
    if (activity.get(sessionId) === true) {
      scheduleTerminalPrompt(sessionId);
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') {
      return;
    }
    const sessionId = resolveSessionId(session, null);
    if (!sessionId) {
      return;
    }
    if (event.type !== 'turn/end') {
      if (cfg.ok && isInteractionEvent(event.type)) {
        activity.set(sessionId, true);
        if (typeof event.type === 'string' && event.type.indexOf('request') !== -1) {
          scheduleTerminalPrompt(sessionId);
        }
      }
      return;
    }
    const hadActivity = activity.delete(sessionId) === true;
    if (!hadActivity || !cfg.ok || !states.has(sessionId)) {
      return;
    }
    const source = sources.get(sessionId);
    if (source === 'service') {
      return;
    }
    if (!source) {
      sources.set(sessionId, 'event');
    }
    advanceSession(sessionId, true);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agents.clear();
    sources.clear();
    errors.clear();
    activity.clear();
    promptSent.clear();
    wrappedAgents.clear();
  });
}
