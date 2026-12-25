// LOCKED: false
export const name = 'openfda-vector-fallback';
export const inject = ['tools'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
}

export function readVectorQueryResult(value) {
  const parsed = parseMaybeJson(value);
  if (!isPlainObject(parsed)) return null;
  const marker = parsed.kind ?? parsed.type;
  if (marker !== 'vector-query-result') return null;
  const body = typeof parsed.hasRelevantInfo === 'boolean'
    ? parsed
    : (isPlainObject(parsed.data) ? parsed.data : parsed);
  if (typeof body.hasRelevantInfo !== 'boolean') return null;
  return {
    kind: 'vector-query-result',
    query: isNonEmptyString(body.query) ? body.query.trim() : '',
    hasRelevantInfo: body.hasRelevantInfo,
  };
}

function findVectorQueryResult(value, depth, seen) {
  if (depth > 12) return null;
  const direct = readVectorQueryResult(value);
  if (direct) return direct;
  if (typeof value === 'string') {
    const parsed = parseMaybeJson(value);
    if (parsed === null || parsed === value || typeof parsed === 'string') return null;
    return findVectorQueryResult(parsed, depth + 1, seen);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    for (const entry of value) {
      const found = findVectorQueryResult(entry, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value) || seen.has(value)) return null;
  seen.add(value);
  for (const key of ['data', 'payload', 'value', 'result', 'message', 'content', 'text', 'output']) {
    if (value[key] === undefined) continue;
    const found = findVectorQueryResult(value[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

export function extractVectorResultFromEvent(event) {
  if (!isPlainObject(event)) return null;
  return findVectorQueryResult(event, 0, new Set());
}

export function evaluateFallback(input = {}) {
  const hasRelevantInfo = input?.hasRelevantInfo;
  if (hasRelevantInfo === true) {
    return { action: 'none', path: 'vector', reason: 'relevant-info-present' };
  }
  if (hasRelevantInfo !== false) {
    return { action: 'none', path: 'vector', reason: 'invalid-vector-result' };
  }
  if (input?.fallbackEnabled !== true) {
    return { action: 'none', path: 'vector', reason: 'fallback-disabled' };
  }
  const toolName = isNonEmptyString(input?.openfdaToolName)
    ? input.openfdaToolName.trim()
    : null;
  if (!toolName) {
    return { action: 'none', path: 'vector', reason: 'openfda-tool-not-configured' };
  }
  if (input?.openfdaToolAvailable !== true) {
    return { action: 'none', path: 'vector', reason: 'openfda-tool-unavailable' };
  }
  const query = isNonEmptyString(input?.query) ? input.query.trim() : null;
  if (!query) {
    return { action: 'none', path: 'vector', reason: 'query-missing' };
  }
  return {
    action: 'call-openfda',
    path: 'openfda',
    toolName,
    query,
  };
}

function toolNameOf(definition) {
  if (typeof definition === 'string') return definition;
  if (!isPlainObject(definition)) return null;
  const candidates = [
    definition.name,
    definition.toolName,
    definition.tool?.name,
    definition.definition?.name,
    definition.id,
  ];
  for (const candidate of candidates) {
    if (isNonEmptyString(candidate)) return candidate;
  }
  return null;
}

function isToolRegistered(ctx, toolName) {
  try {
    const definitions = ctx.tools.definitions(undefined);
    if (!Array.isArray(definitions)) return false;
    return definitions.some((definition) => toolNameOf(definition) === toolName);
  } catch (error) {
    return false;
  }
}

export function apply(ctx, config = {}) {
  const base = {
    fallbackEnabled: config?.fallbackEnabled === true,
    openfdaToolName: isNonEmptyString(config?.openfdaToolName)
      ? config.openfdaToolName.trim()
      : null,
  };
  const states = new Map();

  function sessionKey(value) {
    return isNonEmptyString(value) ? value : null;
  }

  function stateFor(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = {
        fallbackEnabled: base.fallbackEnabled,
        openfdaToolName: base.openfdaToolName,
      };
      states.set(sessionId, state);
    }
    return state;
  }

  function configure(sessionId, patch = {}) {
    const sid = sessionKey(sessionId);
    if (!sid) return { ok: false, reason: 'session-id-missing' };
    if (!isPlainObject(patch)) return { ok: false, reason: 'invalid-config-patch' };
    const keys = Object.keys(patch);
    const hasEnabled = keys.includes('fallbackEnabled');
    const hasTool = keys.includes('openfdaToolName');
    if (hasEnabled && typeof patch.fallbackEnabled !== 'boolean') {
      return { ok: false, reason: 'invalid-fallback-switch' };
    }
    if (hasTool && patch.openfdaToolName !== null && !isNonEmptyString(patch.openfdaToolName)) {
      return { ok: false, reason: 'invalid-openfda-tool-name' };
    }
    const state = stateFor(sid);
    if (hasEnabled) state.fallbackEnabled = patch.fallbackEnabled;
    if (hasTool) {
      state.openfdaToolName = patch.openfdaToolName === null
        ? null
        : patch.openfdaToolName.trim();
    }
    return {
      ok: true,
      fallbackEnabled: state.fallbackEnabled,
      openfdaToolName: state.openfdaToolName,
    };
  }

  async function reportVectorResult(sessionId, input) {
    const sid = sessionKey(sessionId);
    if (!sid) {
      return { action: 'none', path: 'vector', invoked: false, reason: 'session-id-missing' };
    }
    const result = readVectorQueryResult(input);
    if (!result) {
      return {
        action: 'none',
        path: 'vector',
        invoked: false,
        reason: 'invalid-vector-result',
        sessionId: sid,
      };
    }
    const state = stateFor(sid);
    const available = isNonEmptyString(state.openfdaToolName)
      ? isToolRegistered(ctx, state.openfdaToolName)
      : false;
    const decision = evaluateFallback({
      hasRelevantInfo: result.hasRelevantInfo,
      fallbackEnabled: state.fallbackEnabled,
      openfdaToolName: state.openfdaToolName,
      openfdaToolAvailable: available,
      query: result.query,
    });
    if (decision.action !== 'call-openfda') {
      return { ...decision, invoked: false, sessionId: sid };
    }
    const callId = globalThis.crypto.randomUUID();
    try {
      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: callId,
            name: decision.toolName,
            arguments: JSON.stringify({ query: decision.query }),
          },
        ],
        signal: new AbortController().signal,
      });
      const hit = Array.isArray(batch?.results)
        ? batch.results.find((entry) => entry?.callId === callId)
        : null;
      if (!hit || !hit.result) {
        return {
          action: 'call-openfda',
          path: 'vector',
          invoked: false,
          reason: 'tool-call-no-result',
          toolName: decision.toolName,
          callId,
          sessionId: sid,
        };
      }
      const item = hit.result;
      const isError = item?.isError === true;
      return {
        action: 'call-openfda',
        path: 'openfda',
        invoked: true,
        toolName: decision.toolName,
        callId,
        sessionId: sid,
        isError,
        error: isError ? (item?.error?.message ?? 'openfda-tool-error') : null,
      };
    } catch (error) {
      return {
        action: 'call-openfda',
        path: 'vector',
        invoked: false,
        reason: 'tool-execute-failed',
        toolName: decision.toolName,
        callId,
        sessionId: sid,
        error: error?.message ?? 'tool-execute-failed',
      };
    }
  }

  function readState(sessionId) {
    const sid = sessionKey(sessionId);
    if (!sid) return null;
    const state = states.get(sid);
    return state
      ? {
          fallbackEnabled: state.fallbackEnabled,
          openfdaToolName: state.openfdaToolName,
        }
      : null;
  }

  function clear(sessionId) {
    const sid = sessionKey(sessionId);
    if (!sid) return false;
    return states.delete(sid);
  }

  ctx.provide('openfdaVectorFallback', {
    configure,
    reportVectorResult,
    readState,
    clear,
  });

  ctx.on('session/event', (session, event) => {
    const sid = isPlainObject(session) && isNonEmptyString(session.id)
      ? session.id
      : null;
    if (!sid || !isPlainObject(event)) return;
    if (
      event.type === 'session/end' ||
      event.type === 'session/closed' ||
      event.type === 'session/deleted'
    ) {
      states.delete(sid);
      return;
    }
    const vectorResult = extractVectorResultFromEvent(event);
    if (!vectorResult) return;
    return reportVectorResult(sid, vectorResult).catch(() => undefined);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
