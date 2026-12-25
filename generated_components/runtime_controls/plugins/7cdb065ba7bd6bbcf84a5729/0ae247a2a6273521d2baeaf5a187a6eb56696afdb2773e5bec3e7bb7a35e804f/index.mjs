// LOCKED: false
export const name = 'selective-retry-runtime-controller';
export const inject = [];
export const SERVICE_NAME = 'selectiveRetryRuntimeController';

const NO_TOOLS_NOTICE = 'No tools available to use, directly output the current response:\n';
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function invalidArg(field, message) {
  return {ok: false, code: 'invalid-argument', field, message: message || field + ' is invalid'};
}

function parseLimit(value) {
  if (value === undefined || value === null) return {ok: true, limit: null};
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value) || value <= 0) {
    return {ok: false, code: 'invalid-config', field: 'retryLimit', message: 'retryLimit must be a positive safe integer'};
  }
  return {ok: true, limit: value};
}

function readBoolean(raw, camel, snake) {
  const hasCamel = hasOwn(raw, camel);
  const hasSnake = hasOwn(raw, snake);
  if (!hasCamel && !hasSnake) throw new TypeError('missing ' + camel);
  if (hasCamel && hasSnake && raw[camel] !== raw[snake]) throw new TypeError('conflicting ' + camel + ' and ' + snake);
  const value = hasCamel ? raw[camel] : raw[snake];
  if (typeof value !== 'boolean') throw new TypeError(camel + ' must be boolean');
  return value;
}

function readStringArray(raw, keys, required, label) {
  let foundKey = null;
  for (let index = 0; index < keys.length; index += 1) {
    if (hasOwn(raw, keys[index])) {
      foundKey = keys[index];
      break;
    }
  }
  if (foundKey === null) {
    if (required) throw new TypeError('missing ' + label);
    return undefined;
  }
  const value = raw[foundKey];
  if (!Array.isArray(value)) throw new TypeError(label + ' must be an array of non-empty strings');
  for (let index = 0; index < value.length; index += 1) {
    if (typeof value[index] !== 'string' || value[index].length === 0) {
      throw new TypeError(label + ' must contain only non-empty strings');
    }
  }
  return value.slice();
}

function normalizeEvent(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('event must be an object');
  const isCorrect = readBoolean(raw, 'isCorrect', 'is_correct');
  const isComplete = readBoolean(raw, 'isComplete', 'is_complete');
  const isFollowed = readBoolean(raw, 'isFollowed', 'is_followed');
  const D = readStringArray(raw, ['D'], true, 'D');
  const S = readStringArray(raw, ['S'], false, 'S');
  const T = readStringArray(raw, ['T'], false, 'T');
  const missing = readStringArray(raw, ['missing'], false, 'missing');
  const relatedTools = readStringArray(raw, ['relatedTools', 'related_tools'], false, 'relatedTools');
  let eventId = null;
  if (hasOwn(raw, 'eventId') && raw.eventId !== null && raw.eventId !== undefined) {
    if (typeof raw.eventId !== 'string' || raw.eventId.length === 0) throw new TypeError('eventId must be a non-empty string');
    eventId = raw.eventId;
  }
  let ragCtx = null;
  if (hasOwn(raw, 'ragCtx')) ragCtx = raw.ragCtx;
  else if (hasOwn(raw, 'rag_ctx')) ragCtx = raw.rag_ctx;
  const feedback = hasOwn(raw, 'feedback') ? raw.feedback : null;
  const results = hasOwn(raw, 'results') ? raw.results : null;
  return {eventId, isCorrect, isComplete, isFollowed, feedback, results, ragCtx, D, S, T, missing, relatedTools};
}

function makeContext(event) {
  return {
    S: event.S === undefined ? null : event.S.slice(),
    T: event.T === undefined ? null : event.T.slice(),
    D: event.D.slice(),
    results: event.results === undefined ? null : event.results,
    ragCtx: event.ragCtx === undefined ? null : event.ragCtx,
    feedback: event.feedback === undefined ? null : event.feedback,
    missing: event.missing === undefined ? null : event.missing.slice(),
    relatedTools: event.relatedTools === undefined ? null : event.relatedTools.slice()
  };
}

function configMissing(retryCount) {
  return {ok: false, code: 'config-missing', missing: 'retryLimit', message: 'retryLimit must be configured', retryCount, retryLimit: null};
}

function stopAtLimit(event, retryCount, retryLimit, context) {
  return {
    ok: true,
    action: 'stop-retry-limit',
    terminal: true,
    stop: true,
    reason: 'retry-limit-reached',
    retryCount,
    retryLimit,
    D: event.D.slice(),
    eventId: event.eventId,
    context,
    nextState: {retryCount}
  };
}

/** Pure Algorithm 1 control step. @param {object} runtimeState @param {object} rawEvent @param {object} config @returns {object} */
export function stepControl(runtimeState, rawEvent, config = {}) {
  const state = runtimeState === undefined || runtimeState === null ? {} : runtimeState;
  if (typeof state !== 'object' || Array.isArray(state)) {
    return {ok: false, code: 'invalid-state', field: 'runtimeState', message: 'runtimeState must be an object'};
  }
  let retryCount = state.retryCount;
  if (retryCount === undefined) retryCount = 0;
  if (!Number.isSafeInteger(retryCount) || retryCount < 0) {
    return {ok: false, code: 'invalid-state', field: 'retryCount', message: 'retryCount must be a non-negative safe integer'};
  }
  const cfg = config === undefined || config === null ? {} : config;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) {
    return {ok: false, code: 'invalid-config', field: 'config', message: 'config must be an object', retryCount, retryLimit: null};
  }
  if (hasOwn(cfg, 'active') && cfg.active !== undefined && typeof cfg.active !== 'boolean') {
    return {ok: false, code: 'invalid-config', field: 'active', message: 'active must be boolean', retryCount, retryLimit: null};
  }
  if (cfg.active === false) {
    return {ok: true, action: 'disabled', terminal: false, retryCount, retryLimit: null, nextState: {retryCount}};
  }
  const limitInfo = parseLimit(cfg.retryLimit);
  if (!limitInfo.ok) return {ok: false, code: limitInfo.code, field: limitInfo.field, message: limitInfo.message, retryCount, retryLimit: null};
  const retryLimit = limitInfo.limit;
  let event;
  try {
    event = normalizeEvent(rawEvent);
  } catch (error) {
    return {ok: false, code: 'invalid-event', message: String(error && error.message ? error.message : error), retryCount, retryLimit};
  }
  const context = makeContext(event);
  if (!event.isFollowed) {
    if (retryLimit === null) return configMissing(retryCount);
    if (retryCount >= retryLimit) return stopAtLimit(event, retryCount, retryLimit, context);
    const retryScope = event.relatedTools !== undefined && event.relatedTools.length > 0 ? event.relatedTools.slice() : event.D.slice();
    return {
      ok: true,
      action: 'reroute-selection',
      terminal: false,
      route: 'selection-and-order',
      retryCount: retryCount + 1,
      retryCountBefore: retryCount,
      retryLimit,
      retryScope,
      D: event.D.slice(),
      eventId: event.eventId,
      context,
      nextState: {retryCount: retryCount + 1}
    };
  }
  if (event.isCorrect && event.isComplete) {
    return {
      ok: true,
      action: 'generate-final-response',
      terminal: true,
      mode: 'final',
      retryCount,
      retryLimit,
      D: event.D.slice(),
      eventId: event.eventId,
      context,
      nextState: {retryCount}
    };
  }
  if (event.missing === undefined) {
    return {ok: false, code: 'invalid-event', field: 'missing', message: 'missing is required after a correctness or completeness failure', retryCount, retryLimit};
  }
  if (event.missing.length === 0) {
    return {
      ok: true,
      action: 'output-current-response',
      terminal: true,
      mode: 'current',
      noToolsNotice: NO_TOOLS_NOTICE,
      retryCount,
      retryLimit,
      D: event.D.slice(),
      eventId: event.eventId,
      context,
      nextState: {retryCount}
    };
  }
  if (retryLimit === null) return configMissing(retryCount);
  if (retryCount >= retryLimit) return stopAtLimit(event, retryCount, retryLimit, context);
  return {
    ok: true,
    action: 'delegate-missing-append',
    terminal: false,
    delegate: true,
    handoff: 'existing-cli',
    retryCount: retryCount + 1,
    retryCountBefore: retryCount,
    retryLimit,
    D: event.D.slice(),
    missing: event.missing.slice(),
    eventId: event.eventId,
    context,
    nextState: {retryCount: retryCount + 1}
  };
}

/** Build an isolated controller instance with per-session state and host callbacks. */
export function createController(config = {}) {
  const cfg = config === undefined || config === null ? {} : config;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) throw new TypeError('config must be an object');
  if (hasOwn(cfg, 'active') && cfg.active !== undefined && typeof cfg.active !== 'boolean') throw new TypeError('active must be boolean');
  const initialLimitInfo = parseLimit(cfg.retryLimit);
  if (!initialLimitInfo.ok) throw new TypeError(initialLimitInfo.message);
  let active = cfg.active === undefined ? true : cfg.active;
  const defaultLimit = initialLimitInfo.limit;
  const sessions = new Map();

  function validSessionId(value) {
    return typeof value === 'string' && value.length > 0;
  }

  function ensureSession(sessionId) {
    let entry = sessions.get(sessionId);
    if (!entry) {
      entry = {retryCount: 0, retryLimit: null, callbacks: {}};
      sessions.set(sessionId, entry);
    }
    return entry;
  }

  function configure(sessionId, options) {
    if (!validSessionId(sessionId)) return invalidArg('sessionId');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) return invalidArg('options');
    const limitInfo = parseLimit(options.retryLimit);
    if (!limitInfo.ok) return {ok: false, code: limitInfo.code, field: limitInfo.field, message: limitInfo.message};
    if (limitInfo.limit === null) return invalidArg('retryLimit', 'retryLimit is required and must be a positive safe integer');
    ensureSession(sessionId).retryLimit = limitInfo.limit;
    return {ok: true, sessionId, retryLimit: limitInfo.limit};
  }

  function register(sessionId, callbacks) {
    if (!validSessionId(sessionId)) return invalidArg('sessionId');
    if (callbacks === null || typeof callbacks !== 'object' || Array.isArray(callbacks)) return invalidArg('callbacks');
    const names = Object.keys(callbacks);
    for (let index = 0; index < names.length; index += 1) {
      const key = names[index];
      if (key !== 'rerouteSelection' && key !== 'generateResponse' && key !== 'stopLoop') return invalidArg('callbacks.' + key, 'unknown callback ' + key);
      if (typeof callbacks[key] !== 'function') return invalidArg('callbacks.' + key, 'callback ' + key + ' must be a function');
    }
    const entry = ensureSession(sessionId);
    for (let index = 0; index < names.length; index += 1) entry.callbacks[names[index]] = callbacks[names[index]];
    return {ok: true, sessionId, callbacks: names.slice()};
  }

  function unregister(sessionId) {
    if (!validSessionId(sessionId)) return invalidArg('sessionId');
    const removed = sessions.delete(sessionId);
    return {ok: true, sessionId, removed};
  }

  function setActive(value) {
    if (typeof value !== 'boolean') return invalidArg('active', 'active must be boolean');
    active = value;
    return {ok: true, active};
  }

  function isActive() {
    return active;
  }

  function dispose() {
    sessions.clear();
  }

  async function submit(sessionId, rawEvent) {
    if (!validSessionId(sessionId)) return invalidArg('sessionId');
    if (!active) {
      const current = sessions.get(sessionId);
      return {ok: true, action: 'disabled', terminal: false, acted: false, retryCount: current ? current.retryCount : 0};
    }
    const entry = ensureSession(sessionId);
    const currentLimit = entry.retryLimit === null ? defaultLimit : entry.retryLimit;
    const step = stepControl({retryCount: entry.retryCount}, rawEvent, {active: true, retryLimit: currentLimit});
    if (!step.ok) return step;
    if (step.action === 'disabled') return {ok: true, action: 'disabled', terminal: false, acted: false, retryCount: entry.retryCount};
    let requiredCallback = null;
    if (step.action === 'reroute-selection') requiredCallback = 'rerouteSelection';
    else if (step.action === 'generate-final-response' || step.action === 'output-current-response') requiredCallback = 'generateResponse';
    if (requiredCallback !== null && typeof entry.callbacks[requiredCallback] !== 'function') {
      return {ok: false, code: 'callbacks-missing', missing: 'callbacks.' + requiredCallback, action: step.action, message: 'callback ' + requiredCallback + ' is required', retryCount: entry.retryCount, retryLimit: step.retryLimit};
    }
    if (step.nextState) entry.retryCount = step.nextState.retryCount;
    let acted = false;
    let stopCallbackCalled = false;
    try {
      if (step.action === 'reroute-selection') {
        await entry.callbacks.rerouteSelection({
          eventId: step.eventId,
          retryScope: step.retryScope.slice(),
          feedback: step.context.feedback,
          retryCount: step.retryCount,
          retryLimit: step.retryLimit,
          D: step.D.slice(),
          context: step.context
        });
        acted = true;
      } else if (step.action === 'generate-final-response' || step.action === 'output-current-response') {
        const payload = {eventId: step.eventId, mode: step.mode, D: step.D.slice(), context: step.context};
        if (step.action === 'output-current-response') payload.noToolsNotice = step.noToolsNotice;
        await entry.callbacks.generateResponse(payload);
        acted = true;
      } else if (step.action === 'stop-retry-limit') {
        if (typeof entry.callbacks.stopLoop === 'function') {
          await entry.callbacks.stopLoop({
            eventId: step.eventId,
            reason: 'retry-limit-reached',
            retryCount: step.retryCount,
            retryLimit: step.retryLimit,
            D: step.D.slice(),
            context: step.context
          });
          stopCallbackCalled = true;
        }
        acted = true;
      }
    } catch (error) {
      return {ok: false, code: 'callback-failed', action: step.action, acted: false, error: String(error && error.message ? error.message : error), retryCount: step.retryCount, retryLimit: step.retryLimit};
    } finally {
      if (step.terminal) sessions.delete(sessionId);
    }
    const result = {ok: true, action: step.action, terminal: step.terminal, acted, retryCount: step.retryCount, retryLimit: step.retryLimit, D: step.D.slice()};
    if (step.retryScope !== undefined) result.retryScope = step.retryScope.slice();
    if (step.missing !== undefined) result.missing = step.missing.slice();
    if (step.delegate === true) {
      result.delegate = true;
      result.handoff = step.handoff;
    }
    if (stopCallbackCalled) result.stopCallbackCalled = true;
    return result;
  }

  return {serviceName: SERVICE_NAME, configure, register, unregister, submit, setActive, isActive, dispose};
}

/** Mount the orchestration service, session/event validation hook, and disposal effect. */
export function apply(ctx, config = {}) {
  const cfg = config === undefined || config === null ? {} : config;
  const controller = createController(cfg);
  ctx.provide(SERVICE_NAME, controller);
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== name + '/validation') return;
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    const payload = event.data ?? event.payload ?? event.value;
    if (payload === undefined) return;
    controller.submit(session.id, payload).catch(() => {});
  }, {global: true});
  ctx.effect(() => () => {
    controller.dispose();
  });
  return undefined;
}
