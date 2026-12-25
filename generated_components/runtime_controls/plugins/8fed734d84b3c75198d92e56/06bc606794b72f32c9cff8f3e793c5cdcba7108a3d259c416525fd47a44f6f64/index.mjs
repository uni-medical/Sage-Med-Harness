// LOCKED: false
export const name = 'track-action-space-gate';
export const inject = ['tools'];

export const TRACKS = ['viewer-native', 'main-systems'];
export const ACTION_KINDS = ['viewer-native', 'advanced'];

const DEFAULT_SESSION_ID = 'track-action-space-gate:default-session';
const CALL_TOOL = 'trackActionSpaceGate.callAction';
const CONTROL_TOOLS = new Set([
  'trackActionSpaceGate.setTrack',
  'trackActionSpaceGate.defineAction',
  'trackActionSpaceGate.listAllowedActions',
  'trackActionSpaceGate.clearSession'
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeName(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isSessionState(state) {
  return !!state && typeof state === 'object' && state.actions instanceof Map;
}

export function createSessionState() {
  return { track: null, actions: new Map() };
}

export function setTrack(state, track) {
  if (!isSessionState(state)) return { ok: false, error: 'invalid-session-state' };
  if (!TRACKS.includes(track)) return { ok: false, error: 'invalid-track' };
  state.track = track;
  return { ok: true, track, allowedActions: getAllowedActions(state) };
}

export function defineAction(state, name, kind) {
  if (!isSessionState(state)) return { ok: false, error: 'invalid-session-state' };
  const actionName = normalizeName(name);
  if (!actionName) return { ok: false, error: 'invalid-action-name' };
  if (!ACTION_KINDS.includes(kind)) return { ok: false, error: 'invalid-action-kind' };
  const previous = state.actions.get(actionName);
  if (previous && previous !== kind) return { ok: false, error: 'action-kind-conflict' };
  state.actions.set(actionName, kind);
  return { ok: true, name: actionName, kind };
}

export function getAllowedActions(state) {
  if (!isSessionState(state) || !TRACKS.includes(state.track)) return [];
  const result = [];
  for (const [actionName, kind] of state.actions.entries()) {
    if (kind === 'viewer-native') result.push(actionName);
    else if (kind === 'advanced' && state.track === 'main-systems') result.push(actionName);
  }
  result.sort();
  return result;
}

export function getAllowedList(state) {
  const track = isSessionState(state) && TRACKS.includes(state.track) ? state.track : null;
  return { track, trackKnown: track !== null, allowedActions: getAllowedActions(state) };
}

export function deciceActionCall(state, actionName) {
  const track = isSessionState(state) && TRACKS.includes(state.track) ? state.track : null;
  if (!track) return { allowed: false, reason: 'track-not-configured', track: null };
  const normalized = normalizeName(actionName);
  if (!normalized) return { allowed: false, reason: 'invalid-action-name', track };
  const kind = state.actions.get(normalized);
  if (!kind) return { allowed: false, reason: 'action-not-defined', track, action: normalized };
  if (kind === 'viewer-native') {
    return { allowed: true, reason: null, track, action: normalized, kind };
  }
  if (kind === 'advanced') {
    if (track === 'main-systems') {
      return { allowed: true, reason: null, track, action: normalized, kind };
    }
    return { allowed: false, reason: 'advanced-operation-excluded-in-viewer-native', track, action: normalized, kind };
  }
  return { allowed: false, reason: 'action-kind-unknown', track, action: normalized };
}

export function guardDecision(state, actionName) {
  const decision = deciceActionCall(state, actionName);
  return decision.allowed ? undefined : decision.reason;
}

export function parseCallArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_error) {
      return null;
    }
  }
  return null;
}

function resolveSessionId(exec, args) {
  const fromAgent = exec && exec.agent && exec.agent.session && exec.agent.session.id;
  if (isNonEmptyString(fromAgent)) return fromAgent.trim();
  if (args && isNonEmptyString(args.sessionId)) return args.sessionId.trim();
  return DEFAULT_SESSION_ID;
}

function renderResult(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function' || typeof ctx.tools.guard !== 'function') {
    throw new Error('track-action-space-gate requires the tools service');
  }

  const states = new Map();
  const knownActionNames = new Set();
  const gatedTools = new Map();
  const configuredGated = config && Array.isArray(config.gatedTools) ? config.gatedTools : [];

  for (const entry of configuredGated) {
    if (typeof entry === 'string' && entry.trim()) {
      gatedTools.set(entry.trim(), entry.trim());
    } else if (entry && typeof entry.tool === 'string' && entry.tool.trim()) {
      const toolName = entry.tool.trim();
      const actionName = typeof entry.action === 'string' && entry.action.trim() ? entry.action.trim() : toolName;
      gatedTools.set(toolName, actionName);
    }
  }

  const getState = sessionId => {
    let state = states.get(sessionId);
    if (!state) {
      state = createSessionState();
      states.set(sessionId, state);
    }
    return state;
  };

  const dispose = ctx.tools.guard(exec => {
    try {
      if (!exec || typeof exec.name !== 'string') return undefined;
      if (CONTROL_TOOLS.has(exec.name)) return undefined;
      const args = parseCallArguments(exec.arguments);
      let actionName = null;
      if (exec.name === CALL_TOOL) {
        actionName = args && typeof args.action === 'string' ? args.action : '';
        if (!normalizeName(actionName)) return 'invalid-action-name';
      } else if (gatedTools.has(exec.name)) {
        actionName = gatedTools.get(exec.name);
      } else if (knownActionNames.has(exec.name)) {
        actionName = exec.name;
      } else {
        return undefined;
      }
      const sessionId = resolveSessionId(exec, args);
      const state = states.get(sessionId) || createSessionState();
      return guardDecision(state, actionName);
    } catch (_error) {
      return 'track-action-space-gate-evaluation-error';
    }
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try {
        if (typeof dispose === 'function') dispose();
      } catch (_error) {}
      states.clear();
    });
  }

  ctx.tools.register({
    name: 'trackActionSpaceGate.setTrack',
    description: 'Set the session track to viewer-native or main-systems, then return the current allowed action list.',
    parameters: {
      type: 'object',
      properties: {
        track: { type: 'string', enum: TRACKS },
        sessionId: { type: 'string' }
      },
      required: ['track']
    },
    output: { schema: {}, render: renderResult },
    execute: (args, exec) => {
      const sessionId = resolveSessionId(exec, args);
      const state = getState(sessionId);
      const result = setTrack(state, args.track);
      return { sessionId, ...result };
    }
  });

  ctx.tools.register({
    name: 'trackActionSpaceGate.defineAction',
    description: 'Declare an abstract action for a session as viewer-native or advanced; undefined actions are never allowed.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        kind: { type: 'string', enum: ACTION_KINDS },
        sessionId: { type: 'string' }
      },
      required: ['name', 'kind']
    },
    output: { schema: {}, render: renderResult },
    execute: (args, exec) => {
      const sessionId = resolveSessionId(exec, args);
      const state = getState(sessionId);
      const result = defineAction(state, args.name, args.kind);
      if (result.ok) knownActionNames.add(result.name);
      return { sessionId, ...result };
    }
  });

  ctx.tools.register({
    name: 'trackActionSpaceGate.listAllowedActions',
    description: 'Read the current allowed action list for a session track.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' }
      },
      required: []
    },
    output: { schema: {}, render: renderResult },
    execute: (args, exec) => {
      const sessionId = resolveSessionId(exec, args);
      const state = states.get(sessionId) || createSessionState();
      return { sessionId, ...getAllowedList(state) };
    }
  });

  ctx.tools.register({
    name: 'trackActionSpaceGate.clearSession',
    description: 'Forget the track and action definitions stored for one session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' }
      },
      required: []
    },
    output: { schema: {}, render: renderResult },
    execute: (args, exec) => {
      const sessionId = resolveSessionId(exec, args);
      return { sessionId, cleared: states.delete(sessionId) };
    }
  });

  ctx.tools.register({
    name: 'trackActionSpaceGate.callAction',
    description: 'Abstract action call entry. The tool guard admits or rejects it by the session track and defined action set before this body runs.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        sessionId: { type: 'string' }
      },
      required: ['action']
    },
    output: { schema: {}, render: renderResult },
    execute: (args, exec) => {
      const sessionId = resolveSessionId(exec, args);
      const action = normalizeName(args.action);
      const state = states.get(sessionId);
      const kind = state && state.actions.has(action) ? state.actions.get(action) : null;
      const track = state && TRACKS.includes(state.track) ? state.track : null;
      return { sessionId, admitted: true, action, track, kind };
    }
  });
}
