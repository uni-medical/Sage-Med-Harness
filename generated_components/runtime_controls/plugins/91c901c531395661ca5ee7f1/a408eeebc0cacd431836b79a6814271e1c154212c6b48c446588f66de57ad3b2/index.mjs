// LOCKED: false
export const name = 'interaction-turn-budget-cap';
export const inject = ['tools'];
export const MAX_TURNS = 50;
export const SERVICE_NAME = 'interactionTurnBudgetCap';

const BUDGET_CODE = 'turn_budget_exhausted';
const ATTEMPT_CODE = 'turn_attempt_used';
const MARKER = 'interactionTurnBudgetCap';

function normalizeState(state) {
  if (state === null || state === undefined) {
    return { valid: true, state: { turns: 0, attempted: false } };
  }
  if (typeof state !== 'object') {
    return { valid: false, state: { turns: 0, attempted: false } };
  }
  const rawTurns = state.turns === undefined ? 0 : state.turns;
  const rawAttempted = state.attempted === undefined ? false : state.attempted;
  const validTurns = Number.isInteger(rawTurns) && rawTurns >= 0;
  const validAttempted = typeof rawAttempted === 'boolean';
  if (!validTurns || !validAttempted) {
    return {
      valid: false,
      state: {
        turns: validTurns ? rawTurns : 0,
        attempted: validAttempted ? rawAttempted : false
      }
    };
  }
  return { valid: true, state: { turns: rawTurns, attempted: rawAttempted } };
}

function reasonFor(code) {
  if (code === BUDGET_CODE) {
    return MARKER + ': 50-turn interaction budget exhausted; no further SQL/Python execution attempt or new interaction turn is accepted';
  }
  if (code === ATTEMPT_CODE) {
    return MARKER + ': this interaction turn has used its single SQL/Python execution attempt; wait for environment feedback before the next turn';
  }
  return MARKER + ': invalid interaction state; execution denied';
}

export function evaluateExecutionAttempt(state) {
  const normalized = normalizeState(state);
  if (!normalized.valid) {
    const invalidCode = 'invalid_state';
    return { allowed: false, code: invalidCode, reason: reasonFor(invalidCode), state: normalized.state };
  }
  const turns = normalized.state.turns;
  const attempted = normalized.state.attempted;
  if (turns >= MAX_TURNS) {
    return {
      allowed: false,
      code: BUDGET_CODE,
      reason: reasonFor(BUDGET_CODE),
      state: { turns: turns, attempted: attempted }
    };
  }
  if (attempted) {
    return {
      allowed: false,
      code: ATTEMPT_CODE,
      reason: reasonFor(ATTEMPT_CODE),
      state: { turns: turns, attempted: attempted }
    };
  }
  return {
    allowed: true,
    code: 'allowed',
    reason: null,
    state: { turns: turns + 1, attempted: true }
  };
}

export function beginNewTurn(state) {
  const normalized = normalizeState(state);
  if (!normalized.valid) {
    return { accepted: false, code: 'invalid_state', reason: reasonFor('invalid_state'), state: normalized.state };
  }
  if (normalized.state.turns >= MAX_TURNS) {
    return {
      accepted: false,
      code: BUDGET_CODE,
      reason: reasonFor(BUDGET_CODE),
      state: normalized.state
    };
  }
  return {
    accepted: true,
    code: 'accepted',
    reason: null,
    state: { turns: normalized.state.turns, attempted: false }
  };
}

function hasExecutionSignature(args) {
  let textValue = '';
  try {
    textValue = typeof args === 'string' ? args : JSON.stringify(args ?? '');
  } catch (_) {
    return false;
  }
  const text = String(textValue).toLowerCase();
  if (text.length === 0) return false;
  const sqlKeys = ['select ', 'insert into', 'update ', 'delete from', 'create table', 'drop table', 'alter table', 'pragma ', 'sqlite'];
  for (const key of sqlKeys) {
    if (text.includes(key)) return true;
  }
  const pythonKeys = ['python', 'import ', 'def ', 'print(', 'pandas', 'numpy'];
  for (const key of pythonKeys) {
    if (text.includes(key)) return true;
  }
  return false;
}

export function isExecutionTool(name, args, configToolList) {
  const toolName = typeof name === 'string' ? name.trim().toLowerCase() : '';
  if (toolName.length === 0) return false;
  if (Array.isArray(configToolList) && configToolList.length > 0) {
    return configToolList.some((item) => typeof item === 'string' && item.trim().toLowerCase() === toolName);
  }
  if (/(sql|sqlite|python|(^|[_-])py([_-]|$))/.test(toolName)) return true;
  const hasVerb = /(^|[_-])(exec|execute|run|shell|bash|sh|cmd|command|terminal|repl|sandbox|code|script|eval)([_-]|$)/.test(toolName);
  const readOnly = /(^|[_-])(read|write|edit|list|grep|glob|search|find|view|fetch|browser|web|stat|describ[ea-z]*|schema|metadata|http|curl|todo|memory|ask|info)([_-]|$)/.test(toolName);
  if (hasVerb) return true;
  if (readOnly) return false;
  if (toolName.includes('query')) {
    if (toolName.includes('web') || toolName.includes('search')) return false;
    return true;
  }
  if (hasExecutionSignature(args)) return true;
  return false;
}

function normalizeToolConfig(config) {
  const raw = config && typeof config === 'object' ? config.toolNames : undefined;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(MARKER + ': config.toolNames must be a non-empty array of tool names');
  }
  const names = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(MARKER + ': each config.toolNames entry must be a non-empty string');
    }
    names.push(item.trim());
  }
  return names;
}

function sessionKeyOf(session) {
  if (session === null || session === undefined || session === '') return '__default__';
  if (typeof session === 'string') return 'id:' + session;
  const id = session?.header?.id ?? session?.id ?? session?.sessionId ?? session?.header?.sessionId;
  if (typeof id === 'string' && id.length > 0) return 'id:' + id;
  return '__default__';
}

function eventTypeOf(event) {
  if (typeof event === 'string') return event;
  if (!event || typeof event !== 'object') return '';
  const value = event.type ?? event.kind ?? event.name ?? event.event ?? '';
  return typeof value === 'string' ? value : '';
}

function eventRoleOf(event) {
  if (!event || typeof event !== 'object') return '';
  const payload = event.data ?? event.payload ?? event.message ?? null;
  const role = event.role ?? payload?.role ?? payload?.message?.role ?? '';
  return typeof role === 'string' ? role.toLowerCase() : '';
}

function isTurnStartEvent(type, event) {
  const t = type.toLowerCase();
  if (t === 'user/message') return true;
  const role = eventRoleOf(event);
  const assistantRole = role.startsWith('assist') || role === 'model' || role === 'agent';
  if (t.includes('message') && (t.includes('ssist') || assistantRole || role === 'user')) return true;
  if (t.includes('ssist') && /(start|begin|init|open)/i.test(t)) return true;
  if (/(^|[^A-Za-z0-9])(step|turn|request)([^A-Za-z0-9])(start|begin|init|open)/i.test(t)) return true;
  if (/(^|[^A-Za-z0-9])(start|begin|init|open)([^A-Za-z0-9])(step|turn|request)/i.test(t)) return true;
  return false;
}

function isSessionCloseEvent(type) {
  const t = type.toLowerCase();
  return /(^|[^A-Za-z0-9])session([^A-Za-z0-9])(end|ended|close|closed|delete|deleted|archive|terminate|dispose)/i.test(t);
}

export function apply(ctx, config = {}) {
  const configToolList = normalizeToolConfig(config);
  const states = new Map();

  const readStateFor = (key) => {
    const current = states.get(key);
    return current === undefined ? { turns: 0, attempted: false } : current;
  };

  const startTurnForSession = (session) => {
    const key = sessionKeyOf(session);
    const outcome = beginNewTurn(readStateFor(key));
    if (!outcome.accepted) {
      const normalized = normalizeState(states.get(key));
      const s = normalized.valid ? normalized.state : { turns: 0, attempted: false };
      return {
        accepted: false,
        code: outcome.code,
        reason: outcome.reason,
        turns: s.turns,
        attempted: s.attempted,
        maxTurns: MAX_TURNS
      };
    }
    states.set(key, outcome.state);
    return {
      accepted: true,
      code: 'accepted',
      reason: null,
      turns: outcome.state.turns,
      attempted: outcome.state.attempted,
      maxTurns: MAX_TURNS
    };
  };

  const service = {
    startTurn(session) {
      return startTurnForSession(session);
    },
    getState(session) {
      const key = sessionKeyOf(session);
      const normalized = normalizeState(states.get(key));
      const s = normalized.valid ? normalized.state : { turns: 0, attempted: false };
      return {
        valid: normalized.valid,
        turns: s.turns,
        attempted: s.attempted,
        remaining: Math.max(0, MAX_TURNS - s.turns),
        closed: s.turns >= MAX_TURNS,
        maxTurns: MAX_TURNS
      };
    },
    release(session) {
      return states.delete(sessionKeyOf(session));
    }
  };

  const registerGuard = typeof ctx.tools.gurad === 'function'
    ? ctx.tools.gurad.bind(ctx.tools)
    : typeof ctx.tools.guard === 'function'
      ? ctx.tools.guard.bind(ctx.tools)
      : null;

  if (registerGuard === null) {
    throw new Error(MARKER + ': host tools guard API is unavailable');
  }

  const disposeGuard = registerGuard((exec) => {
    try {
      const toolName = String(exec?.name ?? '');
      const args = exec?.arguments ?? {};
      if (!isExecutionTool(toolName, args, configToolList)) return undefined;
      const session = exec?.agent?.session ?? exec?.session ?? null;
      const key = sessionKeyOf(session);
      const outcome = evaluateExecutionAttempt(readStateFor(key));
      if (!outcome.allowed) return outcome.reason;
      states.set(key, outcome.state);
      return undefined;
    } catch (error) {
      const message = error && error.message ? String(error.message) : String(error);
      return MARKER + ': guard failed closed: ' + message;
    }
  });

  let offEvent = null;
  if (typeof ctx.on === 'function') {
    offEvent = ctx.on('session/event', (session, event) => {
      try {
        const type = eventTypeOf(event);
        if (type.length === 0) return;
        if (isSessionCloseEvent(type)) {
          states.delete(sessionKeyOf(session));
          return;
        }
        if (isTurnStartEvent(type, event)) {
          startTurnForSession(session);
        }
      } catch (_) {
        return;
      }
    });
  }

  const disposeService = ctx.provide(SERVICE_NAME, service);

  const cleanup = () => {
    if (typeof offEvent === 'function') {
      try { offEvent(); } catch (_) {}
    } else if (offEvent && typeof offEvent.dispose === 'function') {
      try { offEvent.dispose(); } catch (_) {}
    }
    if (typeof disposeGuard === 'function') {
      try { disposeGuard(); } catch (_) {}
    } else if (disposeGuard && typeof disposeGuard.dispose === 'function') {
      try { disposeGuard.dispose(); } catch (_) {}
    }
    if (typeof disposeService === 'function') {
      try { disposeService(); } catch (_) {}
    } else if (disposeService && typeof disposeService.dispose === 'function') {
      try { disposeService.dispose(); } catch (_) {}
    }
    states.clear();
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  }
}
