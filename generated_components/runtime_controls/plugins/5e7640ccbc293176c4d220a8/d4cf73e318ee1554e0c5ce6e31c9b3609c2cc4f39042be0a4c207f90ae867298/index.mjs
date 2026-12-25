// LOCKED: false
export const name = 'stage-episode-termination-plugin';
export const inject = [];

export const MAX_TURNS = 60;
export const FINALIZE_TOOL_NAME = 'finalize_decision';
export const TERMINATION_EVENT = 'stageEpisodeTermination/terminated';
export const SERVICE_NAME = 'stageEpisodeTerminationRuntime';

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function extractToolName(raw) {
  return firstString(
    raw.toolName,
    raw.tool_name,
    raw.tool?.name,
    raw.tool?.toolName,
    raw.tool?.tool_name,
    raw.call?.name,
    raw.call?.toolName,
    raw.call?.tool_name,
    raw.data?.toolName,
    raw.data?.tool_name,
    raw.data?.tool?.name,
    raw.data?.tool?.toolName,
    raw.data?.name,
    raw.payload?.toolName,
    raw.payload?.tool_name,
    raw.payload?.tool?.name,
    raw.payload?.name,
    raw.name
  );
}

export function normalizeStageEvent(rawEvent, sessionIdOverride, fallbackStageId) {
  const raw = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const type = firstString(raw.type, raw.eventType, raw.event_type, raw.kind) ?? '';
  const sessionId = firstString(
    sessionIdOverride,
    raw.sessionId,
    raw.session_id,
    raw.session?.id,
    raw.data?.sessionId,
    raw.payload?.sessionId
  );
  const stageId = firstString(
    raw.stageId,
    raw.stage_id,
    raw.stage?.id,
    raw.data?.stageId,
    raw.data?.stage?.id,
    raw.payload?.stageId,
    raw.episodeId,
    raw.data?.episodeId,
    fallbackStageId
  ) ?? 'default';
  const toolName = extractToolName(raw);
  const lower = type.toLowerCase();
  const parts = lower.split(/[\/.:_-]+/).filter((part) => part.length > 0);
  const isEnd = parts.includes('end') || parts.includes('ended') || parts.includes('closed') || parts.includes('disposed') || parts.includes('deleted');
  const isStart = parts.includes('start') || parts.includes('started') || parts.includes('begin');
  const hasSession = parts.includes('session');
  const hasStage = parts.includes('stage') || parts.includes('episode');
  const hasTurn = parts.includes('turn') || lower.includes('turn');
  const hasTool = parts.includes('tool') || parts.includes('tools') || parts.includes('call') || parts.includes('function') || lower.includes('tool');
  const isFinalize = toolName !== null && toolName.toLowerCase() === FINALIZE_TOOL_NAME;
  let kind = 'other';
  if (hasSession && isEnd) kind = 'session-end';
  else if (hasStage && isStart) kind = 'stage-start';
  else if (hasTurn && isEnd) kind = isFinalize ? 'finalize' : 'turn-end';
  else if (hasTool) kind = isFinalize ? 'finalize' : 'tool-call';
  else if (isFinalize) kind = 'finalize';
  return { type, sessionId, stageId, toolName, kind };
}

export function createStageEpisode(fields = {}) {
  const sessionId = firstString(fields?.sessionId) ?? null;
  const stageId = firstString(fields?.stageId) ?? 'default';
  return { sessionId, stageId, active: true, terminated: false, turnCount: 0, reason: null };
}

export function makeTerminationSignal(state) {
  if (!state || state.terminated !== true) return null;
  return {
    type: 'stage-episode-terminated',
    sessionId: state.sessionId,
    stageId: state.stageId,
    reason: state.reason,
    turnCount: state.turnCount,
    queryAllowed: false
  };
}

export function queryGateForEpisode(state, enabled = true) {
  const terminated = state?.terminated === true;
  const active = enabled !== false;
  return {
    allowed: active ? !terminated : true,
    terminated,
    reason: terminated ? state.reason : null,
    turnCount: state?.turnCount ?? 0
  };
}

export function stepStageEpisode(state, hostEvent, options = {}) {
  const enabled = options?.enabled ?? true;
  const maxTurns = options?.maxTurns ?? MAX_TURNS;
  if (!hostEvent || typeof hostEvent !== 'object' || typeof hostEvent.sessionId !== 'string' || hostEvent.sessionId.length === 0) {
    throw new Error('stage-episode-termination-plugin: stage event sessionId is required');
  }
  if (enabled === false) {
    return { state: state ?? null, signal: null, event: hostEvent, changed: false };
  }
  if (hostEvent.kind === 'session-end') {
    return { state: null, signal: null, event: hostEvent, changed: true, cleanup: true };
  }
  if (hostEvent.kind === 'stage-start') {
    const fresh = createStageEpisode({ sessionId: hostEvent.sessionId, stageId: hostEvent.stageId });
    return { state: fresh, signal: null, event: hostEvent, changed: true };
  }
  let current = state ?? null;
  let changed = false;
  if (!current) {
    if (hostEvent.kind === 'turn-end' || hostEvent.kind === 'finalize' || hostEvent.kind === 'tool-call') {
      current = createStageEpisode({ sessionId: hostEvent.sessionId, stageId: hostEvent.stageId });
      changed = true;
    } else {
      return { state: state ?? null, signal: null, event: hostEvent, changed: false };
    }
  }
  if (current.terminated === true || current.active === false) {
    return { state: current, signal: null, event: hostEvent, changed };
  }
  if (hostEvent.kind === 'finalize') {
    const turnCount = Math.min((current.turnCount ?? 0) + 1, maxTurns);
    const next = { ...current, active: false, terminated: true, turnCount, reason: 'finalize_decision' };
    return { state: next, signal: makeTerminationSignal(next), event: hostEvent, changed: true };
  }
  if (hostEvent.kind === 'turn-end') {
    const nextCount = (current.turnCount ?? 0) + 1;
    if (nextCount >= maxTurns) {
      const next = { ...current, active: false, terminated: true, turnCount: maxTurns, reason: 'max_turns' };
      return { state: next, signal: makeTerminationSignal(next), event: hostEvent, changed: true };
    }
    return { state: { ...current, turnCount: nextCount }, signal: null, event: hostEvent, changed: true };
  }
  return { state: current, signal: null, event: hostEvent, changed };
}

export function processStageEpisodeEvent(state, rawEvent, options = {}) {
  const event = normalizeStageEvent(rawEvent, options?.sessionId, state?.stageId);
  if (!event.sessionId && state?.sessionId) event.sessionId = state.sessionId;
  if (!event.sessionId) throw new Error('stage-episode-termination-plugin: stage event sessionId is required');
  return stepStageEpisode(state, event, options);
}

export function apply(ctx, config = {}) {
  const rawConfig = config ?? {};
  if (rawConfig.enabled !== undefined && typeof rawConfig.enabled !== 'boolean') {
    throw new Error('stage-episode-termination-plugin: config.enabled must be boolean');
  }
  const enabled = rawConfig.enabled !== false;
  const episodes = new Map();
  const keysBySession = new Map();
  const latestKeyBySession = new Map();
  const keyOf = (sessionId, stageId) => JSON.stringify([sessionId, stageId]);

  function remember(sessionId, key) {
    let keys = keysBySession.get(sessionId);
    if (!keys) {
      keys = new Set();
      keysBySession.set(sessionId, keys);
    }
    keys.add(key);
    latestKeyBySession.set(sessionId, key);
  }

  function clearSession(sessionId) {
    const keys = keysBySession.get(sessionId);
    if (keys) {
      for (const key of keys) episodes.delete(key);
    }
    keysBySession.delete(sessionId);
    latestKeyBySession.delete(sessionId);
  }

  function findKey(sessionId, stageId) {
    if (typeof stageId === 'string' && stageId.length > 0) return keyOf(sessionId, stageId);
    return latestKeyBySession.get(sessionId) ?? null;
  }

  function processEvent(sessionId, rawEvent) {
    if (!enabled) return { state: null, signal: null, ignored: true };
    const raw = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
    const event = normalizeStageEvent(raw, sessionId);
    if (!event.sessionId) throw new Error('stage-episode-termination-plugin: stage event sessionId is required');
    if (event.kind === 'session-end') {
      clearSession(event.sessionId);
      return { state: null, signal: null, cleanup: true };
    }
    const key = keyOf(event.sessionId, event.stageId);
    const current = episodes.get(key) ?? null;
    const result = stepStageEpisode(current, event, { enabled: true, maxTurns: MAX_TURNS });
    if (result.state) {
      episodes.set(key, result.state);
      if (result.changed) remember(event.sessionId, key);
    }
    if (result.signal) ctx.emit(TERMINATION_EVENT, { ...result.signal });
    return result;
  }

  const runtime = {
    handleStageEvent(input) {
      if (!input || typeof input !== 'object') throw new Error('stage-episode-termination-plugin: event object is required');
      const sessionId = firstString(
        input.sessionId,
        input.session_id,
        input.session?.id,
        input.data?.sessionId,
        input.payload?.sessionId
      );
      if (!sessionId) throw new Error('stage-episode-termination-plugin: stage event sessionId is required');
      return processEvent(sessionId, input);
    },
    queryGate(sessionId, stageId) {
      const sid = firstString(sessionId);
      if (!sid) throw new Error('stage-episode-termination-plugin: queryGate sessionId is required');
      const key = findKey(sid, typeof stageId === 'string' && stageId.length > 0 ? stageId : null);
      const state = key ? episodes.get(key) ?? null : null;
      const gate = queryGateForEpisode(state, enabled);
      return { ...gate, sessionId: sid, stageId: state?.stageId ?? (typeof stageId === 'string' ? stageId : null) };
    },
    getEpisode(sessionId, stageId) {
      const sid = firstString(sessionId);
      if (!sid) throw new Error('stage-episode-termination-plugin: getEpisode sessionId is required');
      const key = findKey(sid, typeof stageId === 'string' && stageId.length > 0 ? stageId : null);
      const state = key ? episodes.get(key) ?? null : null;
      return state ? { ...state } : null;
    }
  };

  ctx.on('session/event', (session, event) => {
    if (!enabled) return;
    const raw = event && typeof event === 'object' ? event : {};
    const sessionId = firstString(
      session?.id,
      session?.sessionId,
      raw.sessionId,
      raw.session_id,
      raw.session?.id,
      raw.data?.sessionId,
      raw.payload?.sessionId
    );
    if (!sessionId) return;
    processEvent(sessionId, raw);
  }, { global: true });

  ctx.provide(SERVICE_NAME, runtime);
  ctx.effect(() => () => {
    episodes.clear();
    keysBySession.clear();
    latestKeyBySession.clear();
  });
}
