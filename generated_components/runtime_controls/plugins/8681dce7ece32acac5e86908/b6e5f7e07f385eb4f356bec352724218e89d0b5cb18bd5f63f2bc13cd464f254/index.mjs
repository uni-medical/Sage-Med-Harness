// LOCKED: false
export const name = 'evidx-trajectory-memory';
export const inject = ['systemPrompt'];

const DEFAULT_SESSION = '__default__';

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function createTrajectory() {
  return { initial: null, pending: [], steps: [] };
}

function normalizeState(state) {
  if (!isObject(state)) return createTrajectory();
  return {
    initial: state.initial ?? null,
    pending: Array.isArray(state.pending) ? state.pending : [],
    steps: Array.isArray(state.steps) ? state.steps : []
  };
}

export function isTrajectoryEmpty(state) {
  const s = normalizeState(state);
  return s.initial === null && s.pending.length === 0 && s.steps.length === 0;
}

function eventType(event) {
  if (!isObject(event)) return '';
  const raw = event.type ?? event.event ?? event.kind;
  return typeof raw === 'string' ? raw.toLocaleLowerCase() : '';
}

function payloadView(event) {
  const root = isObject(event) ? event : {};
  let data = {};
  if (isObject(root.data)) data = root.data;
  else if (isObject(root.payload)) data = root.payload;
  else if (isObject(root.detail)) data = root.detail;
  return { ...root, ...data };
}

function compactType(type) {
  return type.split('/').join('').split('-').join('').split('_').join('');
}

function classify(type) {
  if (type === 'user/message') return 'input';
  const c = compactType(type);
  if (c === 'toolcall' || c === 'toolcallstart' || c === 'tooluse' || c === 'toolrequest') return 'action';
  if (c === 'toolresult' || c === 'toolresultend' || c === 'toolobservation' || c === 'toolreturn' || c === 'stepobservation' || c === 'sessionobservation' || c === 'observation' || c === 'feedback' || c === 'sessionfeedback') return 'observation';
  return 'ignore';
}

export function isSessionEndEvent(event) {
  const t = eventType(event);
  return t === 'session/end' || t === 'session/closed' || t === 'session/deleted';
}

function hasOwn(obj, key) {
  return isObject(obj) && Object.hasOwn(obj, key);
}

function firstPresent(payload, keys) {
  for (const key of keys) {
    if (hasOwn(payload, key) && payload[key] !== undefined) {
      return { found: true, value: payload[key] };
    }
  }
  return { found: false, value: undefined };
}

export function extractReadableText(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (depth > 5) return '';
  if (Array.isArray(value)) {
    const pieces = [];
    for (const item of value) {
      const piece = extractReadableText(item, depth + 1);
      if (piece !== '') pieces.push(piece);
    }
    return pieces.join('\n');
  }
  if (isObject(value)) {
    for (const key of ['text', 'content', 'message', 'body', 'prompt', 'input', 'value']) {
      if (hasOwn(value, key)) {
        const got = extractReadableText(value[key], depth + 1);
        if (got !== '') return got;
      }
    }
  }
  return '';
}

export function extractCallId(payload) {
  if (!isObject(payload)) return null;
  const direct = firstPresent(payload, ['callId', 'callID', 'toolCallId', 'tool_call_id']);
  if (direct.found && direct.value !== null) return String(direct.value);
  if (isObject(payload.call)) {
    const nested = firstPresent(payload.call, ['callId', 'id']);
    if (nested.found && nested.value !== null) return String(nested.value);
  }
  if (isObject(payload.tool)) {
    const nested = firstPresent(payload.tool, ['callId', 'id']);
    if (nested.found && nested.value !== null) return String(nested.value);
  }
  if (hasOwn(payload, 'id') && payload.id !== null) return String(payload.id);
  return null;
}

export function extractAction(payload) {
  if (!isObject(payload)) return null;
  for (const key of ['action', 'toolCall', 'tool_call']) {
    if (hasOwn(payload, key) && payload[key] !== undefined) return payload[key];
  }
  if (isObject(payload.call) && (hasOwn(payload.call, 'name') || hasOwn(payload.call, 'arguments') || hasOwn(payload.call, 'input'))) return payload.call;
  let name;
  for (const key of ['name', 'toolName', 'tool_name']) {
    if (hasOwn(payload, key) && payload[key] !== undefined) { name = payload[key]; break; }
  }
  if (name === undefined && isObject(payload.tool) && hasOwn(payload.tool, 'name')) name = payload.tool.name;
  if (name === undefined && isObject(payload.call) && hasOwn(payload.call, 'name')) name = payload.call.name;
  let args;
  for (const key of ['arguments', 'args', 'input', 'params']) {
    if (hasOwn(payload, key) && payload[key] !== undefined) { args = payload[key]; break; }
  }
  if (args === undefined && isObject(payload.tool) && hasOwn(payload.tool, 'arguments')) args = payload.tool.arguments;
  if (args === undefined && isObject(payload.call) && hasOwn(payload.call, 'arguments')) args = payload.call.arguments;
  if (name !== undefined) {
    if (args === undefined) return String(name);
    return { name: String(name), arguments: args };
  }
  if (args !== undefined) return { arguments: args };
  return null;
}

export function extractObservation(payload) {
  if (!isObject(payload)) return { found: false, value: null };
  for (const key of ['observation', 'result', 'output', 'feedback', 'returnValue', 'return_value', 'value', 'content', 'text']) {
    if (hasOwn(payload, key) && payload[key] !== undefined) {
      return { found: true, value: payload[key] };
    }
  }
  if (hasOwn(payload, 'error') && payload.error !== undefined) {
    return { found: true, value: { error: payload.error } };
  }
  if (hasOwn(payload, 'message') && payload.message !== undefined) {
    return { found: true, value: payload.message };
  }
  return { found: false, value: null };
}

export function ingestEvent(previous, event) {
  const state = normalizeState(previous);
  const type = eventType(event);
  const kind = classify(type);
  if (isSessionEndEvent(event)) return createTrajectory();
  if (kind === 'input') {
    if (state.initial !== null) return state;
    const payload = payloadView(event);
    const text = extractReadableText(payload.content ?? payload.message ?? payload.text ?? payload);
    if (text === '') return state;
    return { ...state, initial: text };
  }
  if (kind === 'action') {
    const payload = payloadView(event);
    const action = extractAction(payload);
    if (action === null) return state;
    const key = extractCallId(payload) ?? ('pending:' + String(state.pending.length));
    const pending = state.pending.filter(item => item.key !== key);
    pending.push({ key, action });
    return { ...state, pending };
  }
  if (kind === 'observation') {
    const payload = payloadView(event);
    const found = extractObservation(payload);
    if (!found.found) return state;
    const key = extractCallId(payload);
    let index = -1;
    if (key !== null) {
      for (let i = 0; i < state.pending.length; i += 1) {
        if (state.pending[i].key === key) { index = i; break; }
      }
    }
    if (index < 0 && key === null && state.pending.length > 0) index = 0;
    if (index < 0 && state.pending.length === 1) index = 0;
    let action = hasOwn(payload, 'action') ? payload.action : null;
    let pending = state.pending;
    if (index >= 0) {
      if (action === null) action = state.pending[index].action;
      pending = state.pending.filter((_, i) => i !== index);
    }
    const entry = { action, observation: found.value };
    return { ...state, pending, steps: state.steps.concat([entry]) };
  }
  return state;
}

function renderValue(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return String(value);
  return JSON.stringify(value);
}

export function formatTrajectory(state) {
  const s = normalizeState(state);
  const parts = [];
  if (s.initial !== null) {
    parts.push('初始输入 x0:');
    parts.push(renderValue(s.initial));
  }
  for (let i = 0; i < s.steps.length; i += 1) {
    const n = i + 1;
    const entry = s.steps[i];
    parts.push('轨迹步骤 ' + String(n) + ':');
    parts.push('动作 a_' + String(n) + ': ' + renderValue(entry.action));
    parts.push('观察 r_' + String(n) + ': ' + renderValue(entry.observation));
  }
  if (parts.length === 0) return '';
  return '【evidxTrajectory 累计轨迹】\n' + parts.join('\n');
}

function normalizeSessionKey(sessionId) {
  if (sessionId === null || sessionId === undefined) return DEFAULT_SESSION;
  if (typeof sessionId === 'string') return sessionId === '' ? DEFAULT_SESSION : sessionId;
  if (isObject(sessionId)) {
    const id = sessionId.id ?? sessionId.sessionId;
    if (id === null || id === undefined || String(id) === '') return DEFAULT_SESSION;
    return String(id);
  }
  return String(sessionId);
}

export function extractSessionId(session, event) {
  const candidates = [];
  if (typeof session === 'string') candidates.push(session);
  if (isObject(session)) candidates.push(session.id, session.sessionId);
  if (isObject(event)) {
    candidates.push(event.sessionId);
    if (isObject(event.session)) candidates.push(event.session.id, event.session.sessionId);
    if (isObject(event.data)) candidates.push(event.data.sessionId);
  }
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && String(candidate) !== '') return String(candidate);
  }
  return DEFAULT_SESSION;
}

export function sessionIdFromAssembly(assembleCtx) {
  if (!isObject(assembleCtx)) return DEFAULT_SESSION;
  const candidates = [
    assembleCtx.sessionId,
    typeof assembleCtx.session === 'string' ? assembleCtx.session : undefined,
    isObject(assembleCtx.session) ? assembleCtx.session.id : undefined,
    isObject(assembleCtx.session) ? assembleCtx.session.sessionId : undefined,
    assembleCtx.agent?.sessionId,
    assembleCtx.agent?.session?.id,
    assembleCtx.request?.sessionId
  ];
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && String(candidate) !== '') return String(candidate);
  }
  return DEFAULT_SESSION;
}

export function apply(ctx, config = {}) {
  const states = new Map();

  const commit = (sessionId, event) => {
    const sid = normalizeSessionKey(sessionId);
    if (isSessionEndEvent(event)) {
      states.delete(sid);
      return createTrajectory();
    }
    const before = states.get(sid) ?? createTrajectory();
    const after = ingestEvent(before, event);
    if (isTrajectoryEmpty(after)) {
      states.delete(sid);
    } else {
      states.set(sid, after);
    }
    return after;
  };

  ctx.systemPrompt.section({
    name: 'evidxTrajectory-memory',
    order: 720,
    text: (assembleCtx) => {
      const sid = sessionIdFromAssembly(assembleCtx);
      const state = states.get(sid);
      return state ? formatTrajectory(state) : '';
    }
  });

  ctx.provide('evidxTrajectoryMemory', {
    ingest(sessionId, event) {
      return commit(sessionId, event);
    },
    snapshot(sessionId) {
      return states.get(normalizeSessionKey(sessionId)) ?? createTrajectory();
    },
    reset(sessionId) {
      states.delete(normalizeSessionKey(sessionId));
    }
  });

  ctx.on('session/event', (...args) => {
    let session;
    let event;
    if (args.length >= 2) {
      session = args[0];
      event = args[1];
    } else {
      const only = args[0];
      if (isObject(only) && only.event !== undefined && (only.session !== undefined || only.sessionId !== undefined)) {
        session = only.session ?? only.sessionId;
        event = only.event;
      } else {
        event = only;
      }
    }
    if (!isObject(event)) return;
    const sid = extractSessionId(session, event);
    commit(sid, event);
  });

  ctx.effect(() => () => {
    states.clear();
  });
}