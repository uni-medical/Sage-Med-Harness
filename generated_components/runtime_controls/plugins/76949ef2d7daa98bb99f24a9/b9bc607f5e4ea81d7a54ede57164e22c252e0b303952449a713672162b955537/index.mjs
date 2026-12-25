// LOCKED: false
export const name = 'literature-search-stop-control';
export const inject = [];

const PH_SEARCH = 'literature-search';
const PH_REPORT = 'report-writing';
const STOP_REASON = 'tool-call-threshold';
const SERVICE_NAME = 'literatureSearchStopControl';

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new Error('Missing or invalid required parameter: sessionId');
  }
}

export function isToolCallEvent(event) {
  return !!event && (event.type === 'tool/call' || event.type === 'tool/start');
}

export function validateSearchBudget(sessionId, kMin) {
  validateSessionId(sessionId);
  if (typeof kMin !== 'number' || !Number.isSafeInteger(kMin) || kMin < 1) {
    throw new Error('Missing or invalid required parameter: kMin must be an integer >= 1');
  }
  return true;
}

export function createSearchState(sessionId, kMin) {
  validateSearchBudget(sessionId, kMin);
  return {
    sessionId,
    kMin,
    toolCalls: 0,
    phase: PH_SEARCH,
    stoppled: false,
    stopReason: null,
  };
}

function assertSearchState(state) {
  if (!state || typeof state !== 'object') {
    throw new Error('Missing or invalid search state');
  }
  validateSessionId(state.sessionId);
  if (typeof state.kMin !== 'number' || !Number.isSafeInteger(state.kMin) || state.kMin < 1) {
    throw new Error('Missing or invalid state.kMin');
  }
  if (typeof state.toolCalls !== 'number' || !Number.isSafeInteger(state.toolCalls) || state.toolCalls < 0) {
    throw new Error('Missing or invalid state.toolCalls');
  }
  if (state.phase !== PH_SEARCH && state.phase !== PH_REPORT) {
    throw new Error('Invalid search state phase');
  }
}

function markReport(state) {
  return {
    ...state,
    phase: PH_REPORT,
    stoppled: true,
    stopReason: state.stopReason || STOP_REASON,
  };
}

export function evaluateSearchControl(state, controlEnabled = true) {
  assertSearchState(state);
  const active = controlEnabled !== false;
  if (state.phase === PH_REPORT || state.stoppled === true) {
    return {
      action: 'stop',
      allowedNextCall: false,
      phase: PH_REPORT,
      phaseChanged: state.phase !== PH_REPORT,
      toolCalls: state.toolCalls,
      kMin: state.kMin,
      stopReason: state.stopReason || STOP_REASON,
    };
  }
  if (active && state.toolCalls >= state.kMin) {
    return {
      action: 'stop',
      allowedNextCall: false,
      phase: PH_REPORT,
      phaseChanged: true,
      toolCalls: state.toolCalls,
      kMin: state.kMin,
      stopReason: STOP_REASON,
    };
  }
  return {
    action: 'continue',
    allowedNextCall: true,
    phase: PH_SEARCH,
    phaseChanged: false,
    toolCalls: state.toolCalls,
    kMin: state.kMin,
    stopReason: null,
  };
}

export function applySearchToolCall(state, controlEnabled = true) {
  const gate = evaluateSearchControl(state, controlEnabled);
  if (gate.action === 'stop') {
    const nextState = state.phase === PH_REPORT && state.stoppled === true ? state : markReport(state);
    return { recorded: false, state: nextState, command: gate };
  }
  const candidate = { ...state, toolCalls: state.toolCalls + 1 };
  const command = evaluateSearchControl(candidate, controlEnabled);
  if (command.action === 'stop') {
    return { recorded: true, state: markReport(candidate), command };
  }
  return { recorded: true, state: candidate, command };
}

export function apply(ctx, config = {}) {
  const configured = config?.enabled;
  let controlEnabled = configured === undefined ? true : configured;
  if (typeof controlEnabled !== 'boolean') {
    throw new Error('config.enabled must be a boolean');
  }

  const sessions = new Map();
  const seenCallIds = new Map();

  const requireState = (sessionId) => {
    validateSessionId(sessionId);
    const state = sessions.get(sessionId);
    if (!state) {
      throw new Error('No search budget initialized for session: ' + sessionId);
    }
    return state;
  };

  const snapshot = (state) => ({ ...state, controlEnabled });

  const resolveEventTarget = (eventSessionId) => {
    const direct = sessions.get(eventSessionId);
    if (direct) return { sessionId: eventSessionId, state: direct };
    let fallback = null;
    for (const [sessionId, state] of sessions) {
      if (state.phase !== PH_REPORT) {
        fallback = { sessionId, state };
      }
    }
    return fallback;
  };

  const isDuplicateCall = (targetSessionId, event) => {
    const callId = event && event.data && typeof event.data.callId === 'string' ? event.data.callId : null;
    if (!callId) return false;
    let seen = seenCallIds.get(targetSessionId);
    if (!seen) {
      seen = new Set();
      seenCallIds.set(targetSessionId, seen);
    }
    if (seen.has(callId)) return true;
    seen.add(callId);
    return false;
  };

  const service = {
    startSearch(sessionId, kMin) {
      validateSearchBudget(sessionId, kMin);
      if (sessions.has(sessionId)) {
        throw new Error('Search budget already initialized for session: ' + sessionId);
      }
      const state = createSearchState(sessionId, kMin);
      sessions.set(sessionId, state);
      return snapshot(state);
    },

    getState(sessionId) {
      return snapshot(requireState(sessionId));
    },

    nextAction(sessionId) {
      const state = requireState(sessionId);
      const command = evaluateSearchControl(state, controlEnabled);
      if (command.action === 'stop' && state.phase !== PH_REPORT) {
        sessions.set(sessionId, markReport(state));
      }
      return command;
    },

    recordToolCall(sessionId) {
      const state = requireState(sessionId);
      const result = applySearchToolCall(state, controlEnabled);
      sessions.set(sessionId, result.state);
      return { recorded: result.recorded, ...result.command };
    },

    setEnabled(value) {
      if (typeof value !== 'boolean') {
        throw new Error('setEnabled requires a boolean');
      }
      controlEnabled = value;
      if (controlEnabled) {
        for (const [sessionId, state] of sessions) {
          if (state.phase === PH_REPORT) continue;
          const command = evaluateSearchControl(state, true);
          if (command.action === 'stop') {
            sessions.set(sessionId, markReport(state));
          }
        }
      }
      return controlEnabled;
    },

    clear(sessionId) {
      const removed = sessions.delete(sessionId);
      seenCallIds.delete(sessionId);
      return removed;
      return sessions.delete(sessionId);
    },
  };

  ctx.provide(SERVICE_NAME, service);

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string') return;
    if (!isToolCallEvent(event)) return;
    const target = resolveEventTarget(session.id);
    if (!target || target.state.phase === PH_REPORT) return;
    if (isDuplicateCall(target.sessionId, event)) return;
    const result = applySearchToolCall(target.state, controlEnabled);
    sessions.set(target.sessionId, result.state);
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
    seenCallIds.clear();
  });
}
