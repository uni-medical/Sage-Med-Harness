// LOCKED: false
export const name = 'equipped-session-stop';
export const inject = ['agents', 'tools', 'sessionQuery'];
const COMPLETION_RECORD_TYPE = 'plugin:equipped-session-stop/completion';
const completedSessions = new Set();
const completionTurns = new Map();
const activeTurns = new Map();

export function evaluateStopOnCompletion(state) {
  const enabled = state?.enabled !== false;
  if (!enabled) return { stop: false, reason: 'disabled' };
  if (!state?.sufficientlyEquipped) return { stop: false, reason: 'not-sufficiency-confirmed' };
  return { stop: true, reason: 'sufficiently-equipped' };
}

export function isCompletionRecord(record) {
  return isPlainObject(record) && record.sufficientlyEquipped === true;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function notifyAndStop(agent) {
  if (!agent || typeof agent !== 'object') return;
  const message = { id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'system' }, content: [{ type: 'text', text: 'equipped-session-stop: completion determined; conversation concludes.' }] };
  if (typeof agent.steer === 'function') {
    try { agent.steer(message); } catch {}
  }
  if (typeof agent.cancel === 'function') {
    try { agent.cancel(); } catch {}
  }
}

async function readCompletionRecord(ctx, sessionId) {
  if (!ctx.sessionQuery || typeof ctx.sessionQuery.readSession !== 'function') return false;
  try {
    const history = await ctx.sessionQuery.readSession(sessionId);
    const events = Array.isArray(history) ? history : history?.events;
    if (!Array.isArray(events)) return false;
    return events.some((event) => event && event.type === COMPLETION_RECORD_TYPE && isCompletionRecord(event.data));
  } catch {
    return false;
  }
}

function isCompleted(ctx, sessionId) {
  return typeof sessionId === 'string' && completedSessions.has(sessionId);
}

export function apply(ctx, config = {}) {
  const defaultState = { enabled: config?.enabled !== false };

  const completionTool = {
    name: 'equippedSessionStop/report-completion',
    description: 'Record the Strategy Execution Agent conclusion that the user has been sufficiently equipped with the necessary tools to overcome the identified barrier; the conversation then concludes.',
    parameters: {
      type: 'object',
      properties: {
        sufficientlyEquipped: { type: 'boolean', description: 'true when the agent has determined the user is sufficiently equipped' },
        summary: { type: 'string', description: 'optional short note; no personal data' },
      },
      required: ['sufficientlyEquipped'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const state = { enabled: defaultState.enabled, sufficientlyEquipped: args?.sufficientlyEquipped === true };
      const evaluation = evaluateStopOnCompletion(state);
      if (!evaluation.stop) return { recorded: false, stopped: false, reason: evaluation.reason, sessionId: exec?.agent?.id ?? null };
      const sessionId = exec?.agent?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { recorded: false, stopped: false, reason: 'missing-real-agent', sessionId: null };
      }
      completedSessions.add(sessionId);
      const completedTurn = activeTurns.get(sessionId);
      if (typeof completedTurn === 'number') completionTurns.set(sessionId, completedTurn);
      const completionAgent = exec?.agent;
      if (completionAgent && typeof completionAgent.whenIdle === 'function') {
        Promise.resolve()
          .then(() => completionAgent.whenIdle())
          .then(() => {
            if (typeof completionAgent.cancel === 'function') {
              try { completionAgent.cancel(); } catch {}
            }
          })
          .catch(() => {});
      } else {
        notifyAndStop(completionAgent);
      }
      return { recorded: true, stopped: true, reason: evaluation.reason, sessionId };
    },
  };
  ctx.tools.register(completionTool);

  ctx.on('session/event', (session, event) => {
    if (!defaultState.enabled) return;
    if (!event || typeof event !== 'object') return;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event.type === 'turn/end') {
      if (isCompleted(ctx, sessionId)) return;
      const pending = readCompletionRecord(ctx, sessionId).then((has) => {
        if (!has) return false;
        const evaluation = evaluateStopOnCompletion({ enabled: defaultState.enabled, sufficientlyEquipped: true });
        if (!evaluation.stop) return false;
        completedSessions.add(sessionId);
        const recordedTurn = activeTurns.get(sessionId);
        if (typeof recordedTurn === 'number') completionTurns.set(sessionId, recordedTurn);
        try {
          const agent = ctx.agents?.get?.(sessionId);
          if (agent) notifyAndStop(agent);
        } catch {}
        return true;
      }).catch(() => false);
      void pending;
      return;
    }
    if (event.type === 'turn/start') {
      if (!completedSessions.has(sessionId)) return;
      try {
        const agent = ctx.agents?.get?.(sessionId);
        if (agent && typeof agent.cancel === 'function') agent.cancel();
      } catch {}
    }
  }, { global: true });

  ctx.on('agent/pre-step', (payload, next) => {
    if (!defaultState.enabled) return next();
    const agent = payload?.agent;
    const sessionId = agent?.id;
    if (typeof sessionId !== 'string') return next();
    const turn = typeof payload?.turn === 'number' ? payload.turn : null;
    if (turn !== null) activeTurns.set(sessionId, turn);
    if (!completedSessions.has(sessionId)) return next();
    const completedTurn = completionTurns.get(sessionId);
    if (typeof completedTurn === 'number' && turn !== null) {
      if (turn > completedTurn) {
        return Promise.reject(new Error('equipped-session-stop: conversation already concluded after sufficient-equipping determination'));
      }
      return next();
    }
    if (payload?.step === 1) {
      return Promise.reject(new Error('equipped-session-stop: conversation already concluded after sufficient-equipping determination'));
    }
    return next();
  });

  ctx.on('agent/disposed', ({ agent }) => {
    const sessionId = agent?.id;
    if (typeof sessionId === 'string') {
      completedSessions.delete(sessionId);
      completionTurns.delete(sessionId);
      activeTurns.delete(sessionId);
    }
  });

  const disposeGuard = ctx.tools.guard((exec) => {
    if (!defaultState.enabled) return undefined;
    const sessionId = exec?.agent?.id;
    if (typeof sessionId === 'string' && completedSessions.has(sessionId)) {
      return 'equipped-session-stop: session concluded'; 
    }
    return undefined;
  });
  ctx.effect(() => () => { if (typeof disposeGuard === 'function') disposeGuard(); });

  ctx.effect(() => () => {
    completedSessions.clear();
    completionTurns.clear();
    activeTurns.clear();
  });
}
