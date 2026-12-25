// LOCKED: false
/**
 * DSH ESM plugin: async-state-refresh.
 * Periodically re-derives per-session abstract shared state through a
 * host-supplied asynchronous reasoner and exposes the latest revision via
 * systemPrompt and the plugin-owned asyncStateRefresh service.
 */

export const name = 'async-state-refresh';
export const inject = ['systemPrompt'];
export const DEFAULT_SESSION_ID = 'async-state-refresh:default';
const MAX_INTERVAL_MS = 2147483647;

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value - value === 0;
}

function isIntegerNumber(value) {
  return isFiniteNumber(value) && Math.floor(value) === value;
}

export function normalizeInterval(value) {
  if (!isIntegerNumber(value)) return null;
  if (value <= 0 || value > MAX_INTERVAL_MS) return null;
  return value;
}

function cloneJson(value) {
  const text = JSON.stringify(value);
  if (typeof text !== 'string') throw new Error('state is not JSON-serializable');
  return JSON.parse(text);
}

export function normalizeAbstractEvent(event, sequence) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null;
  const seq = isIntegerNumber(sequence) && sequence > 0 ? sequence : 1;
  const rawId = event.id ?? event.eventId;
  let id;
  if (typeof rawId === 'string' && rawId.length > 0) id = rawId;
  else if (isFiniteNumber(rawId)) id = String(rawId);
  else id = 'seq-' + seq;
  const rawType = event.type ?? event.kind ?? event.eventType;
  const type = typeof rawType === 'string' && rawType.length > 0 ? rawType : 'abstract';
  return { id: id, type: type, sequence: seq };
}

export function createStateRecord(sessionId) {
  return {
    sessionId: sessionId,
    events: [],
    current: null,
    previous: null,
    version: 0,
    appliedEventCount: 0,
    updatedAt: null,
    status: 'empty',
    lastError: null,
    timer: null,
    inFlight: false,
    generation: 0
  };
}

export function canRefresh(record, settings) {
  if (!record || typeof record !== 'object') return false;
  if (!settings || typeof settings !== 'object') return false;
  if (settings.disposed === true) return false;
  if (settings.active !== true) return false;
  if (normalizeInterval(settings.intervalMs) === null) return false;
  if (typeof settings.reasoner !== 'function') return false;
  if (record.inFlight === true) return false;
  if (!Array.isArray(record.events) || record.events.length === 0) return false;
  return true;
}

export function applyRevision(record, nextState, now) {
  if (!record || typeof record !== 'object') return { ok: false, error: 'record is required' };
  if (nextState === null || typeof nextState !== 'object' || Array.isArray(nextState)) {
    return { ok: false, error: 'reasoner must return a plain object state' };
  }
  let copied;
  try {
    copied = cloneJson(nextState);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (copedIsBad(copied)) return { ok: false, error: 'state must remain an object after serialization' };
  const oldVersion = isIntegerNumber(record.version) ? record.version : 0;
  record.previous = record.current;
  record.current = copied;
  record.version = oldVersion + 1;
  record.updatedAt = typeof now === 'string' ? now : null;
  record.lastError = null;
  record.status = 'ready';
  return { ok: true, version: record.version };
}

function copedIsBad(value) {
  return value === null || typeof value !== 'object' || Array.isArray(value);
}

export function renderSharedState(record) {
  if (!record || typeof record !== 'object') return '';
  if (!isIntegerNumber(record.version) || record.version < 1) return '';
  if (record.current === null || record.current === undefined) return '';
  let currentText;
  try {
    currentText = JSON.stringify(record.current);
  } catch (error) {
    return '';
  }
  if (typeof currentText !== 'string') return '';
  const updated = record.updatedAt === null || record.updatedAt === undefined ? 'unknown' : record.updatedAt;
  return `[async-state-refresh]
shared-state=${currentText}
version=${record.version}
updated-at=${updated}`;
}

export function extractPromptSessionId(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  const candidates = [
    assembleCtx.sessionId,
    assembleCtx.session,
    assembleCtx.session?.id,
    assembleCtx.session?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.session?.sessionId
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function eventLike(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return typeof value.type === 'string' || typeof value.kind === 'string' || typeof value.eventType === 'string';
}

function sessionIdOf(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!value || typeof value !== 'object') return null;
  const direct = value.sessionId ?? value.session_id;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  if (value.session && typeof value.session === 'object') {
    const nested = value.session.id ?? value.session.sessionId;
    if (typeof nested === 'string' && nested.length > 0) return nested;
  }
  if (typeof value.session === 'string' && value.session.length > 0) return value.session;
  if (!eventLike(value) && typeof value.id === 'string' && value.id.length > 0) return value.id;
  return null;
}

export function extractSessionEvent(first, second) {
  let event = null;
  let sessionId = null;
  if (eventLike(second) && !eventLike(first)) {
    event = second;
    sessionId = sessionIdOf(first) ?? sessionIdOf(second);
  } else if (eventLike(first)) {
    event = first;
    sessionId = sessionIdOf(first) ?? sessionIdOf(second);
  } else if (second && typeof second === 'object' && eventLike(second.event)) {
    event = second.event;
    sessionId = sessionIdOf(first) ?? sessionIdOf(second);
  } else if (first && typeof first === 'object' && eventLike(first.event)) {
    event = first.event;
    sessionId = sessionIdOf(first) ?? sessionIdOf(second);
  } else {
    return null;
  }
  if (!event || !sessionId) return null;
  return { sessionId: sessionId, event: event };
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt) throw new Error('async-state-refresh requires systemPrompt service');
  const sessions = new Map();
  let disposed = false;
  let configEpoch = 0;
  const engine = {
    active: config?.active !== false,
    intervalMs: normalizeInterval(config?.intervalMs),
    reasoner: typeof config?.reasoner === 'function' ? config.reasoner : null,
    configErrors: []
  };
  if (config && config.intervalMs !== undefined && config.intervalMs !== null && engine.intervalMs === null) {
    engine.configErrors.push('config.intervalMs must be a positive integer <= 2147483647');
  }
  if (config && config.reasoner !== undefined && config.reasoner !== null && typeof config.reasoner !== 'function') {
    engine.configErrors.push('config.reasoner must be a function');
  }
  if (config && config.active !== undefined && typeof config.active !== 'boolean') {
    engine.configErrors.push('config.active must be a boolean');
    engine.active = true;
  }

  function missingConfig() {
    const missing = [];
    if (engine.intervalMs === null) missing.push('intervalMs');
    if (typeof engine.reasoner !== 'function') missing.push('reasoner');
    return missing;
  }

  function currentSettings() {
    return {
      active: engine.active,
      intervalMs: engine.intervalMs,
      reasoner: engine.reasoner,
      disposed: disposed
    };
  }

  function copyState(value) {
    if (value === null || value === undefined) return null;
    try {
      return cloneJson(value);
    } catch (error) {
      return null;
    }
  }

  function stopTimer(record) {
    if (record && record.timer !== null) {
      clearInterval(record.timer);
      record.timer = null;
    }
  }

  function canSchedule(record) {
    if (disposed || !engine.active || engine.intervalMs === null) return false;
    if (typeof engine.reasoner !== 'function') return false;
    if (!record || !Array.isArray(record.events) || record.events.length === 0) return false;
    return true;
  }

  function startTimer(record) {
    if (disposed || !record || record.timer !== null) return;
    if (!canSchedule(record)) return;
    record.timer = setInterval(function () {
      void refreshRecord(record);
    }, engine.intervalMs);
    if (record.timer && typeof record.timer.unref === 'function') record.timer.unref();
  }

  function restartTimers() {
    for (const record of sessions.values()) stopTimer(record);
    if (disposed) return;
    for (const record of sessions.values()) startTimer(record);
  }

  function scheduledCount() {
    let count = 0;
    for (const record of sessions.values()) {
      if (record.timer !== null) count += 1;
    }
    return count;
  }

  async function refreshRecord(record) {
    if (!canRefresh(record, currentSettings())) return { ok: false, skipped: true, error: 'not ready' };
    if (record.appliedEventCount === record.events.length) {
      return { ok: false, skipped: true, error: 'no new events since last refresh' };
    }
    const epoch = configEpoch;
    const generation = record.generation;
    const events = record.events.map(function (event) {
      return { id: event.id, type: event.type, sequence: event.sequence };
    });
    const previousState = copyState(record.current);
    record.inFlight = true;
    try {
      const revised = await engine.reasoner({
        sessionId: record.sessionId,
        events: events,
        previousState: previousState,
        version: record.version
      });
      if (disposed || record.generation !== generation || configEpoch !== epoch || !engine.active) {
        return { ok: false, skipped: true, error: 'stale or inactive refresh discarded' };
      }
      const result = applyRevision(record, revised, new Date().toISOString());
      if (!result.ok) {
        record.lastError = result.error;
        record.status = 'error';
      } else {
        record.appliedEventCount = events.length;
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!disposed && record.generation === generation) {
        record.lastError = message;
        record.status = 'error';
      }
      return { ok: false, error: message };
    } finally {
      if (record.generation === generation) record.inFlight = false;
    }
  }

  function configure(options) {
    if (disposed) return { ok: false, error: 'plugin disposed', missing: missingConfig() };
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      return { ok: false, errors: ['options must be an object'], missing: missingConfig() };
    }
    const errors = [];
    let nextInterval = engine.intervalMs;
    let nextReasoner = engine.reasoner;
    let nextActive = engine.active;
    let touched = false;
    if ('intervalMs' in options) {
      touched = true;
      if (options.intervalMs === null || options.intervalMs === undefined) nextInterval = null;
      else {
        const valid = normalizeInterval(options.intervalMs);
        if (valid === null) errors.push('intervalMs must be a positive integer <= 2147483647');
        else nextInterval = valid;
      }
    }
    if ('reasoner' in options) {
      touched = true;
      if (options.reasoner === null || options.reasoner === undefined) nextReasoner = null;
      else if (typeof options.reasoner === 'function') nextReasoner = options.reasoner;
      else errors.push('reasoner must be a function or null');
    }
    if ('active' in options) {
      touched = true;
      if (typeof options.active === 'boolean') nextActive = options.active;
      else errors.push('active must be a boolean');
    }
    if (errors.length > 0) {
      return {
        ok: false,
        errors: errors,
        missing: missingConfig(),
        active: engine.active,
        intervalMs: engine.intervalMs,
        hasReasoner: typeof engine.reasoner === 'function'
      };
    }
    if (touched) {
      engine.intervalMs = nextInterval;
      engine.reasoner = nextReasoner;
      engine.active = nextActive;
      engine.configErrors = [];
      configEpoch += 1;
      restartTimers();
    }
    return {
      ok: true,
      active: engine.active,
      intervalMs: engine.intervalMs,
      hasReasoner: typeof engine.reasoner === 'function',
      missing: missingConfig(),
      scheduledSessions: scheduledCount()
    };
  }

  function recordEvent(sessionId, rawEvent) {
    if (disposed) return { ok: false, error: 'plugin disposed' };
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'sessionId must be a non-empty string' };
    }
    let record = sessions.get(sessionId);
    if (!record) record = createStateRecord(sessionId);
    const normalized = normalizeAbstractEvent(rawEvent, record.events.length + 1);
    if (normalized === null) return { ok: false, error: 'event must be an object' };
    if (!sessions.has(sessionId)) sessions.set(sessionId, record);
    record.events.push(normalized);
    if (record.version === 0) record.status = 'pending';
    startTimer(record);
    return {
      ok: true,
      sessionId: sessionId,
      event: normalized,
      version: record.version,
      scheduled: record.timer !== null,
      missing: missingConfig()
    };
  }

  function clearSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'sessionId must be a non-empty string' };
    }
    const record = sessions.get(sessionId);
    if (record) {
      record.generation += 1;
      stopTimer(record);
      sessions.delete(sessionId);
    }
    return { ok: true, sessionId: sessionId, cleared: Boolean(record) };
  }

  function readSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return { ok: false, error: 'sessionId must be a non-empty string' };
    }
    const record = sessions.get(sessionId);
    if (!record) {
      return {
        ok: true,
        sessionId: sessionId,
        exists: false,
        version: 0,
        current: null,
        previous: null,
        updatedAt: null,
        status: 'empty',
        lastError: null,
        eventCount: 0,
        scheduled: false
      };
    }
    return {
      ok: true,
      sessionId: sessionId,
      exists: true,
      version: record.version,
      current: copyState(record.current),
      previous: copyState(record.previous),
      updatedAt: record.updatedAt,
      status: record.status,
      lastError: record.lastError,
      eventCount: record.events.length,
      scheduled: record.timer !== null
    };
  }

  function getStatus() {
    return {
      active: engine.active,
      intervalMs: engine.intervalMs,
      hasReasoner: typeof engine.reasoner === 'function',
      missing: missingConfig(),
      configErrors: engine.configErrors.slice(),
      disposed: disposed,
      sessions: sessions.size,
      timers: scheduledCount()
    };
  }

  function disposeEngine() {
    if (disposed) return;
    disposed = true;
    configEpoch += 1;
    for (const record of sessions.values()) {
      record.generation += 1;
      stopTimer(record);
    }
    sessions.clear();
  }

  const service = {
    configure: configure,
    recordEvent: recordEvent,
    read: readSession,
    clear: clearSession,
    getStatus: getStatus
  };

  ctx.provide('asyncStateRefresh', service);
  ctx.systemPrompt.section({
    name: 'async-state-refresh-shared-state',
    order: 90,
    text: function (assembleCtx) {
      const sessionId = extractPromptSessionId(assembleCtx) ?? DEFAULT_SESSION_ID;
      return renderSharedState(sessions.get(sessionId));
    }
  });

  const off = typeof ctx.on === 'function' ? ctx.on('session/event', function (first, second) {
    const extracted = extractSessionEvent(first, second);
    if (!extracted) return;
    const event = extracted.event;
    const rawType = event.type ?? event.kind ?? event.eventType;
    const eventType = typeof rawType === 'string' ? rawType : '';
    if (eventType === 'session/end' || eventType === 'session/ended' || eventType === 'session/close' || eventType === 'session/closed' || eventType === 'session/dispose' || eventType === 'session/disposed' || eventType === 'session/deleted') {
      clearSession(extracted.sessionId);
      return;
    }
    recordEvent(extracted.sessionId, event);
  }) : null;

  ctx.effect(function () {
    return function () {
      if (typeof off === 'function') {
        try {
          off();
        } catch (error) {
          void error;
        }
      }
      disposeEngine();
    };
  });
}
