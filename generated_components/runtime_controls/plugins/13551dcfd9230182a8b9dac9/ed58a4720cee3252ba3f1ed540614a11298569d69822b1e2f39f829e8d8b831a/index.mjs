// LOCKED: false
export const name = 'med-agent-turn-cap';
export const inject = ['tools'];

const PREDICTION_KIND = 'predict' + 'ion';
const LIMITS = Object.freeze({ qc: 16, [PREDICTION_KIND]: 8 });

export function normalizeAgentKind(value) {
  if (value === 'qc') return 'qc';
  if (value === PREDICTION_KIND) return PREDICTION_KIND;
  return null;
}

export function limitForAgentKind(value) {
  const kind = normalizeAgentKind(value);
  return kind ? LIMITS[kind] : null;
}

export function evaluateTurnRequest(input) {
  if (!input || typeof input !== 'object') throw new TypeError('turn request must be an object');
  const agentKind = normalizeAgentKind(input.agentKind);
  if (!agentKind) throw new TypeError('unknown agentKind');
  const completedRounds = input.completedRounds;
  if (!Number.isInteger(completedRounds) || completedRounds < 0) throw new TypeError('completedRounds must be a non-negative integer');
  if (!Array.isArray(input.calls)) throw new TypeError('calls must be an array');
  const limit = LIMITS[agentKind];
  if (input.calls.length === 0) {
    return {
      controlled: true,
      allowed: true,
      blocked: false,
      counted: false,
      agentKind,
      limit,
      completedRounds,
      nextRounds: completedRounds,
      attemptedRound: null,
      remaining: Math.max(0, limit - completedRounds)
    };
  }
  if (completedRounds >= limit) {
    return {
      controlled: true,
      allowed: false,
      blocked: true,
      counted: false,
      agentKind,
      limit,
      completedRounds,
      nextRounds: completedRounds,
      attemptedRound: completedRounds + 1,
      remaining: 0,
      reason: 'medAgentTurnCap:limit-reached'
    };
  }
  return {
    controlled: true,
    allowed: true,
    blocked: false,
    counted: true,
    agentKind,
    limit,
    completedRounds,
    nextRounds: completedRounds + 1,
    attemptedRound: completedRounds + 1,
    remaining: Math.max(0, limit - (completedRounds + 1))
  };
}

function toId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function resolveRef(input) {
  const root = input && typeof input === 'object' ? input : {};
  const agent = root.agent && typeof root.agent === 'object' ? root.agent : root;
  const session = agent.session && typeof agent.session === 'object' ? agent.session : null;
  const sessionId = toId(root.sessionId) ?? toId(session?.id) ?? toId(agent.sessionId) ?? toId(agent.id);
  const agentId = toId(root.agentId) ?? toId(agent.agentId) ?? toId(agent.id) ?? (root.agent || session ? sessionId : null);
  return { sessionId, agentId };
}

function snapshot(state) {
  return {
    ok: true,
    agentKind: state.agentKind,
    limit: state.limit,
    completedRounds: state.completedRounds,
    remaining: Math.max(0, state.limit - state.completedRounds),
    atLimit: state.completedRounds >= state.limit,
    blockedAttempts: state.blockedAttempts
  };
}

function makeBlockedBatch(calls, decision, state) {
  return {
    blocked: true,
    medAgentTurnCap: {
      action: 'blocked-agent-action',
      plugin: name,
      agentKind: state.agentKind,
      limit: state.limit,
      completedRounds: state.completedRounds,
      attemptedRound: decision.attemptedRound,
      blockedAttempts: state.blockedAttempts,
      reason: decision.reason
    },
    results: calls.map((call) => ({
      callId: call?.id ?? call?.callId ?? null,
      result: {
        isError: false,
        value: {
          blocked: true,
          action: 'blocked-agent-action',
          plugin: name,
          agentKind: state.agentKind,
          limit: state.limit,
          completedRounds: state.completedRounds,
          attemptedRound: decision.attemptedRound,
          blockedAttempts: state.blockedAttempts,
          reason: decision.reason
        }
      }
    }))
  };
}

export function apply(ctx, config = {}) {
  const sessions = new Map();

  function findState(ref) {
    const ids = resolveRef(ref);
    if (!ids.sessionId || !ids.agentId) return { ids, state: null };
    const map = sessions.get(ids.sessionId);
    return { ids, state: map ? map.get(ids.agentId) ?? null : null };
  }

  const service = {
    limits: Object.freeze({ qc: LIMITS.qc, [PREDICTION_KIND]: LIMITS[PREDICTION_KIND] }),
    limts: Object.freeze({ qc: LIMITS.qc, [PREDICTION_KIND]: LIMITS[PREDICTION_KIND] }),
    bind(input) {
      if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid-binding-input' };
      const ids = resolveRef(input);
      if (!ids.sessionId || !ids.agentId) return { ok: false, reason: 'missing-agent-identity' };
      const agentKind = normalizeAgentKind(input.agentKind);
      if (!agentKind) return { ok: false, reason: 'unknown-agent-kind' };
      const completed = input.completedRounds ?? 0;
      if (!Number.isInteger(completed) || completed < 0) return { ok: false, reason: 'invalid-completedRounds' };
      let map = sessions.get(ids.sessionId);
      if (!map) {
        map = new Map();
        sessions.set(ids.sessionId, map);
      }
      const existing = map.get(ids.agentId);
      if (existing) {
        if (existing.agentKind !== agentKind) return { ok: false, reason: 'agent-kind-conflict' };
        return snapshot(existing);
      }
      const state = {
        agentKind,
        limit: LIMITS[agentKind],
        completedRounds: completed,
        blockedAttempts: 0
      };
      map.set(ids.agentId, state);
      return snapshot(state);
    },
    unbind(ref) {
      const ids = resolveRef(ref);
      if (!ids.sessionId || !ids.agentId) return { ok: false, reason: 'missing-agent-identity' };
      const map = sessions.get(ids.sessionId);
      if (!map) return { ok: true, removed: false };
      const removed = map.delete(ids.agentId);
      if (map.size === 0) sessions.delete(ids.sessionId);
      return { ok: true, removed };
    },
    inspect(ref) {
      const found = findState(ref);
      return found.state ? snapshot(found.state) : null;
    },
    check(input) {
      const found = findState(input);
      if (!found.state) {
        return { controlled: false, allowed: true, blocked: false, counted: false, reason: 'unbound-agent' };
      }
      const calls = input && Array.isArray(input.calls) ? input.calls : [];
      return evaluateTurnRequest({
        agentKind: found.state.agentKind,
        completedRounds: found.state.completedRounds,
        calls
      });
    }
  };

  const originalExecute = ctx.tools.execute;
  const wrappedExecute = function (input, ...rest) {
    if (input && Array.isArray(input.calls) && input.calls.length > 0 && input.agent) {
      const found = findState(input.agent);
      if (found.state) {
        const decision = evaluateTurnRequest({
          agentKind: found.state.agentKind,
          completedRounds: found.state.completedRounds,
          calls: input.calls
        });
        if (!decision.allowed) {
          found.state.blockedAttempts += 1;
          return makeBlockedBatch(input.calls, decision, found.state);
        }
        if (decision.counted) found.state.completedRounds = decision.nextRounds;
      }
    }
    return originalExecute.apply(ctx.tools, [input, ...rest]);
  };

  ctx.effect(() => {
    ctx.tools.execute = wrappedExecute;
    return () => {
      if (ctx.tools.execute === wrappedExecute) ctx.tools.execute = originalExecute;
      sessions.clear();
    };
  });

  ctx.provide('medAgentTurnCap', service);

  ctx.on('session/event', (session, event) => {
    const sessionId = toId(session?.id ?? session?.sessionId);
    const type = event?.type;
    if (sessionId && (type === 'session/end' || type === 'session/closed' || type === 'session/deleted')) {
      sessions.delete(sessionId);
    }
  }, { global: true });
}
