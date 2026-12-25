// LOCKED: false
/** @typedef {{ sessionId: string, startedAt: number|null, finalSubmitted: boolean, timeout: boolean, retryActive: boolean, retryCount: number, lastErrorKind: string|null, lastErrorAt: number|null, updatedAt: number|null }} RetryState */
export const name = 'self-correction-timeout';
export const inject = [];
export const RETRY_WINDOW_MS = 100000;
export const ERROR_TYPES = Object.freeze({
  SCRIPT: 'script-execution-error',
  INPUT: 'input-validation-error'
});
export const SERVICE_NAME = 'selfCorrectionTimeoutRuntime';

function normText(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function eventType(event) {
  return normText(event && typeof event === 'object' ? (event.type ?? event.eventType) : '');
}

function sessionIdOf(event, state) {
  const candidate = event && typeof event === 'object'
    ? (event.sessionId ?? (event.session && event.session.id) ?? (state && state.sessionId))
    : (state && state.sessionId);
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : 'default';
}

function startFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const keys = ['startedAt', 'runStartedAt', 'timerStart', 'startAt'];
  for (const key of keys) {
    const found = finiteOrNull(event[key]);
    if (found !== null) return found;
  }
  return null;
}

function timestampOf(event, fallback) {
  const raw = event && typeof event === 'object'
    ? (event.at ?? event.timestamp ?? event.ts ?? event.time)
    : undefined;
  const asNumber = finiteOrNull(raw);
  if (asNumber !== null) return asNumber;
  if (raw && typeof raw.getTime === 'function') {
    const asDate = finiteOrNull(raw.getTime());
    if (asDate !== null) return asDate;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function createRetryState(sessionId, startedAt) {
  const start = finiteOrNull(startedAt);
  return {
    sessionId: typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : 'default',
    startedAt: start,
    finalSubmitted: false,
    timeout: false,
    retryActive: false,
    retryCount: 0,
    lastErrorKind: null,
    lastErrorAt: null,
    updatedAt: start
  };
}

export function classifyToolError(event) {
  if (!event || typeof event !== 'object') return null;
  const result = event.result && typeof event.result === 'object'
    ? event.result
    : (event.toolResult && typeof event.toolResult === 'object' ? event.toolResult : null);
  const errObj = event.error && typeof event.error === 'object'
    ? event.error
    : (result && result.error && typeof result.error === 'object' ? result.error : null);
  const type = eventType(event);
  const status = normText(event.status);
  const resultStatus = normText(result && result.status);
  const errorFlag = event.isError === true
    || (result && result.isError === true)
    || status === 'error' || status === 'failed'
    || resultStatus === 'error' || resultStatus === 'failed'
    || type.includes('error');
  if (!errorFlag) return null;
  const rawMessage = typeof event.error === 'string'
    ? event.error
    : (errObj && typeof errObj.message === 'string'
      ? errObj.message
      : (result && typeof result.error === 'string' ? result.error : ''));
  const tokens = [
    event.type, event.eventType, event.errorKind, event.errorType, event.kind, event.code,
    result ? result.errorKind : '', result ? result.errorType : '',
    errObj ? errObj.kind : '', errObj ? errObj.name : '', errObj ? errObj.code : '',
    rawMessage
  ].map(normText).join(' ');
  if (!tokens) return null;
  if (tokens.includes('validation') || tokens.includes('pydantic')
    || tokens.includes('invalid input') || tokens.includes('invalid-input')
    || (tokens.includes('input') && tokens.includes('valid'))) {
    return ERROR_TYPES.INPUT;
  }
  if (tokens.includes('script') || tokens.includes('code interpreter')
    || tokens.includes('code-interpreter') || tokens.includes('interpreter')
    || tokens.includes('python') || tokens.includes('sandbox')
    || tokens.includes('syntaxerror') || tokens.includes('syntax error')
    || tokens.includes('traceback') || tokens.includes('runtimeerror')) {
    return ERROR_TYPES.SCRIPT;
  }
  return null;
}

export function isFinalAnswerEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (event.finalAnswerSubmitted === true || event.finalAnswer === true) return true;
  const type = eventType(event);
  if (type.includes('final-answer') || type.includes('final_answer')
    || type.includes('answer-submitted') || type.includes('answer/submitted')
    || type === 'response/submitted' || type === 'final/response'
    || type === 'response' || type === 'agent/response'
    || type === 'final/answer') {
    return true;
  }
  const result = event.result && typeof event.result === 'object' ? event.result : null;
  const isErr = event.isError === true || Boolean(result && result.isError === true);
  const toolName = normText(event.toolName ?? (event.tool && event.tool.name) ?? event.name);
  const isToolResult = type.includes('tool/result') || type === 'tool-result';
  if (isToolResult && !isErr
    && (toolName === 'response' || toolName === 'final-answer'
      || toolName === 'final_answer' || toolName === 'finalresponse')) {
    return true;
  }
  return false;
}

export function isRunStartEvent(event) {
  const type = eventType(event);
  return type === 'run/start' || type === 'trial/start'
    || type === 'agent/created' || type === 'agent/start'
    || type === 'turn/start';
}

export function buildCorrectionNudge(kind) {
  const prefix = kind === ERROR_TYPES.INPUT
    ? 'The previous calculation tool input failed validation.'
    : 'The previous calculation script failed.';
  const fix = kind === ERROR_TYPES.INPUT ? 'input' : 'script';
  return `${prefix} Correct the ${fix} and re-attempt the same calculation. Submit a final answer when ready.`;
}

function noChange(state, reason) {
  return { state, intervention: { action: 'none', reason } };
}

export function stepRunControl(state, event, at) {
  if (!event || typeof event !== 'object' || !Number.isFinite(at)) {
    return noChange(state, 'invalid-input');
  }
  const type = eventType(event);
  if (isRunStartEvent(event)) {
    const explicit = type !== 'turn/start';
    if (explicit || !state || state.finalSubmitted) {
      const sid = sessionIdOf(event, state);
      return {
        state: createRetryState(sid, at),
        intervention: { action: 'start-run', sessionId: sid, startedAt: at }
      };
    }
    return noChange(state, 'run-active');
  }
  if (isFinalAnswerEvent(event)) {
    if (!state) {
      return { state: null, intervention: { action: 'stop-retry', reason: 'final-answer-submitted' } };
    }
    return {
      state: { ...state, finalSubmitted: true, retryActive: false, updatedAt: at },
      intervention: { action: 'stop-retry', reason: 'final-answer-submitted' }
    };
  }
  const kind = classifyToolError(event);
  if (kind) {
    let current = state;
    if (!current) {
      const start = startFromEvent(event);
      if (start === null) {
        return { state: null, intervention: { action: 'none', reason: 'missing-timer-start' } };
      }
      current = createRetryState(sessionIdOf(event, null), start);
    }
    if (!Number.isFinite(current.startedAt)) {
      return noChange(current, 'missing-timer-start');
    }
    if (current.finalSubmitted) {
      return noChange(current, 'final-answer-submitted');
    }
    if (current.timeout || at - current.startedAt >= RETRY_WINDOW_MS) {
      return {
        state: {
          ...current,
          timeout: true,
          retryActive: false,
          lastErrorKind: kind,
          lastErrorAt: at,
          updatedAt: at
        },
        intervention: { action: 'stop-retry', reason: 'timeout', kind }
      };
    }
    const retryCount = (Number.isFinite(current.retryCount) ? current.retryCount : 0) + 1;
    return {
      state: {
        ...current,
        retryActive: true,
        retryCount,
        lastErrorKind: kind,
        lastErrorAt: at,
        updatedAt: at
      },
      intervention: {
        action: 'allow-retry',
        reason: 'retry-allowed',
        kind,
        retryCount,
        limitAt: current.startedAt + RETRY_WINDOW_MS,
        nudge: buildCorrectionNudge(kind)
      }
    };
  }
  return noChange(state, 'no-match');
}

export function apply(ctx, config = {}) {
  const sessions = new Map();
  const agents = new Map();
  const timers = new Map();

  function clearTimer(sessionId) {
    const entry = timers.get(sessionId);
    if (!entry) return;
    clearTimeout(entry.handle);
    timers.delete(sessionId);
  }

  function cleanSession(sessionId) {
    const sid = String(sessionId);
    clearTimer(sid);
    sessions.delete(sid);
    agents.delete(sid);
  }

  function scheduleTimer(sessionId, state) {
    const entry = timers.get(sessionId);
    if (!state || state.finalSubmitted || state.timeout || !Number.isFinite(state.startedAt)) {
      clearTimer(sessionId);
      return;
    }
    if (entry && entry.startedAt === state.startedAt) return;
    clearTimer(sessionId);
    const startedAt = state.startedAt;
    const delay = Math.max(0, startedAt + RETRY_WINDOW_MS - Date.now());
    const handle = setTimeout(() => {
      const current = sessions.get(sessionId);
      if (!current || current.startedAt !== startedAt || current.finalSubmitted || current.timeout) {
        timers.delete(sessionId);
        return;
      }
      const now = Date.now();
      if (now - startedAt >= RETRY_WINDOW_MS) {
        sessions.set(sessionId, {
          ...current,
          timeout: true,
          retryActive: false,
          updatedAt: now
        });
      }
      timers.delete(sessionId);
    }, delay);
    if (handle && typeof handle.unref === 'function') handle.unref();
    timers.set(sessionId, { handle, startedAt });
  }

  function dispatch(sessionId, intervention) {
    const agent = agents.get(sessionId);
    if (!agent || typeof agent.followup !== 'function') {
      intervention.followupSent = false;
      return;
    }
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: intervention.nudge }]
      });
      intervention.followupSent = true;
    } catch (_error) {
      intervention.followupSent = false;
    }
  }

  function ingest(rawEvent, forcedSessionId) {
    const event = rawEvent && typeof rawEvent === 'object' ? rawEvent : null;
    if (!event) return { action: 'none', reason: 'invalid-input' };
    const candidate = forcedSessionId ?? event.sessionId ?? (event.session && event.session.id);
    if (typeof candidate !== 'string' || candidate.length === 0) {
      return { action: 'none', reason: 'missing-session-id' };
    }
    const at = timestampOf(event, Date.now());
    const normalized = event.sessionId === candidate ? event : { ...event, sessionId: candidate };
    const previous = sessions.get(candidate) ?? null;
    const result = stepRunControl(previous, normalized, at);
    if (result.state) {
      sessions.set(candidate, result.state);
      scheduleTimer(candidate, result.state);
    }
    const intervention = result.intervention;
    if (intervention.action === 'allow-retry') {
      dispatch(candidate, intervention);
    } else if (intervention.action === 'stop-retry') {
      clearTimer(candidate);
    }
    return intervention;
  }

  const api = {
    receiveEvent(event) {
      return ingest(event);
    },
    snapshot(sessionId) {
      const state = sessions.get(String(sessionId));
      return state ? { ...state } : null;
    },
    clearSession(sessionId) {
      cleanSession(sessionId);
    },
    windowMs() {
      return RETRY_WINDOW_MS;
    }
  };

  ctx.provide(SERVICE_NAME, api);

  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent ? payload.agent : payload;
    if (agent && typeof agent.id === 'string' && agent.id.length > 0) {
      agents.set(agent.id, agent);
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    const type = eventType(event);
    if (type === 'session/end' || type === 'session/closed' || type === 'session/close') {
      cleanSession(session.id);
      return;
    }
    ingest(event, session.id);
  }, { global: true });

  ctx.effect(() => () => {
    for (const entry of timers.values()) clearTimeout(entry.handle);
    timers.clear();
    sessions.clear();
    agents.clear();
  });
}
