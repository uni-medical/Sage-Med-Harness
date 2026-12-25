// LOCKED: false
export const name = 'session-discovery-submission-gate';
export const inject = ['tools'];
const DEFAULT_SESSION = '__isolated_no_session__';
const candidateKeys = new Set(['candidate', 'candidates', 'candidateid', 'candidateids', 'code', 'codes', 'identifier', 'identifiers']);
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function trimName(value) { return typeof value === 'string' ? value.trim() : ''; }
function validateNameList(value, field) {
  if (!Array.isArray(value)) throw new TypeError(field + ' must be an array of non-empty strings');
  const names = new Set();
  for (const item of value) {
    const itemName = trimName(item);
    if (!itemName) throw new TypeError(field + ' must contain only non-empty strings');
    names.add(itemName);
  }
  return names;
}
function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!(text.startsWith('{') || text.startsWith('['))) return value;
  try { return JSON.parse(text); } catch { return value; }
}
function decodeResultValue(value) {
  if (Array.isArray(value) && value.length > 0 && typeof value[0]?.text === 'string') {
    return parseMaybeJson(value[0].text);
  }
  if (isObject(value)) {
    if (typeof value.content === 'string') return parseMaybeJson(value.content);
    if (Array.isArray(value.content) && value.content.length > 0 && typeof value.content[0]?.text === 'string') {
      return parseMaybeJson(value.content[0].text);
    }
  }
  return parseMaybeJson(value);
}
export function extractCandidateIds(value) {
  const out = new Set();
  const seen = new Set();
  function consume(v, depth) {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === 'string') {
      const text = v.trim();
      if (text) out.add(text);
      return;
    }
    if (typeof v !== 'object') return;
    if (Array.isArray(v)) {
      if (seen.has(v)) return;
      seen.add(v);
      for (const item of v) {
        if (typeof item === 'string') {
          const text = item.trim();
          if (text) out.add(text);
        } else {
          visit(item, depth + 1);
        }
      }
      return;
    }
    visit(v, depth + 1);
  }
  function visit(v, depth) {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v !== 'object') return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== null && typeof item === 'object') visit(item, depth + 1);
      }
      return;
    }
    for (const key of Object.keys(v)) {
      const child = v[key];
      if (candidateKeys.has(key.toLowerCase())) consume(child, depth + 1);
      else if (child !== null && typeof child === 'object') visit(child, depth + 1);
    }
  }
  const root = parseMaybeJson(value);
  visit(root, 0);
  return [...out].sort();
}
function sessionIdFromSession(value) {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    if (typeof value.id === 'string') return value.id;
    if (typeof value.sessionId === 'string') return value.sessionId;
  }
  return undefined;
}
function sessionIdFromExec(exec) {
  const agentId = typeof exec?.agent?.id === 'string' ? exec.agent.id.trim() : '';
  if (agentId) return agentId;
  const direct = sessionIdFromSession(exec?.agent?.session);
  if (direct !== undefined) return direct;
  const secondary = sessionIdFromSession(exec?.session);
  if (secondary !== undefined) return secondary;
  return typeof exec?.sessionId === 'string' ? exec.sessionId : undefined;
}
export function createDiscoveryGate(initial = {}) {
  let active = true;
  let submissionTools = new Set();
  let discoveryTools = new Set();
  const sessions = new Map();
  function resolveSessionKey(sessionId) {
    if (sessionId === undefined || sessionId === null) return DEFAULT_SESSION;
    if (typeof sessionId !== 'string') return null;
    const text = sessionId.trim();
    return text || DEFAULT_SESSION;
  }
  function status() {
    const missing = [];
    if (submissionTools.size === 0) missing.push('submissionTools');
    if (discoveryTools.size === 0) missing.push('discoveryTools');
    return {
      active,
      submissionTools: [...submissionTools].sort(),
      discoveryTools: [...discoveryTools].sort(),
      sessionCount: sessions.size,
      ready: missing.length === 0,
      missing
    };
  }
  function setConfig(next = {}) {
    if (next === null || typeof next !== 'object' || Array.isArray(next)) throw new TypeError('config must be an object');
    let nextActive = active;
    let nextSub = submissionTools;
    let nextDiscovery = discoveryTools;
    if (next.active !== undefined) {
      if (typeof next.active !== 'boolean') throw new TypeError('active must be a boolean');
      nextActive = next.active;
    }
    if (next.submissionTools !== undefined) nextSub = validateNameList(next.submissionTools, 'submissionTools');
    if (next.discoveryTools !== undefined) nextDiscovery = validateNameList(next.discoveryTools, 'discoveryTools');
    active = nextActive;
    submissionTools = nextSub;
    discoveryTools = nextDiscovery;
    return status();
  }
  function recordToolReturn(event) {
    if (!isObject(event)) return { accepted: false, reason: 'event must be an object' };
    const toolName = trimName(event.toolName);
    if (!toolName || !discoveryTools.has(toolName)) return { accepted: false, reason: 'tool is not a configured discovery tool' };
    const key = resolveSessionKey(event.sessionId);
    if (key === null) return { accepted: false, reason: 'sessionId must be a non-empty string' };
    const ids = extractCandidateIds(event.result);
    if (ids.length === 0) return { accepted: true, added: [] };
    let set = sessions.get(key);
    if (!set) {
      set = new Set();
      sessions.set(key, set);
    }
    const added = [];
    for (const id of ids) {
      if (!set.has(id)) {
        set.add(id);
        added.push(id);
      }
    }
    added.sort();
    return { accepted: true, added };
  }
  function checkToolCall(input = {}) {
    const toolName = trimName(input?.toolName);
    if (!toolName || !submissionTools.has(toolName)) return { allowed: true, gated: false };
    if (!active) return { allowed: true, gated: false };
    const key = resolveSessionKey(input?.sessionId);
    if (key === null) return { allowed: false, gated: true, reason: 'invalid session identifier' };
    let args = input?.args;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return { allowed: false, gated: true, reason: 'submission arguments are not valid JSON' }; }
    }
    if (args === null || typeof args !== 'object') return { allowed: false, gated: true, reason: 'submission arguments are missing' };
    const ids = extractCandidateIds(args);
    if (ids.length === 0) return { allowed: false, gated: true, reason: 'submission is missing a candidate identifier' };
    const set = sessions.get(key) ?? new Set();
    const missing = ids.filter((id) => !set.has(id));
    if (missing.length > 0) return { allowed: false, gated: true, reason: 'candidate not discovered in session: ' + missing.join(', ') };
    return { allowed: true, gated: true };
  }
  function isSubmissionTool(toolName) {
    const trimmed = trimName(toolName);
    return Boolean(trimmed && submissionTools.has(trimmed));
  }
  function getDiscovered(sessionId) {
    const key = resolveSessionKey(sessionId);
    if (key === null) return [];
    const set = sessions.get(key);
    return set ? [...set].sort() : [];
  }
  function clearSession(sessionId) {
    const key = resolveSessionKey(sessionId);
    if (key === null) return false;
    return sessions.delete(key);
  }
  function clearAll() { sessions.clear(); }
  setConfig(initial);
  return { setConfig, recordToolReturn, checkToolCall, isSubmissionTool, getDiscovered, clearSession, clearAll, status };
}
export function apply(ctx, config = {}) {
  const gate = createDiscoveryGate();
  let configError = null;
  const callNames = new Map();
  try {
    const initial = {};
    if (config?.active !== undefined) initial.active = config.active;
    if (config?.submissionTools !== undefined) initial.submissionTools = config.submissionTools;
    if (config?.discoveryTools !== undefined) initial.discoveryTools = config.discoveryTools;
    gate.setConfig(initial);
  } catch (err) {
    configError = err instanceof Error ? err.message : String(err);
  }
  function publicStatus() {
    const current = gate.status();
    return configError === null ? current : { ...current, configError };
  }
  const service = {
    configure(next) {
      try {
        gate.setConfig(next);
        configError = null;
      } catch (err) {
        configError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      return publicStatus();
    },
    reportToolReturn(event) { return gate.recordToolReturn(event); },
    getDiscovered(sessionId) { return gate.getDiscovered(sessionId); },
    clearSession(sessionId) { return gate.clearSession(sessionId); },
    status() { return publicStatus(); }
  };
  ctx.provide('sessionDiscoverySubmissionGate', service);
  function handleSessionEvent(...args) {
    try {
      let session = null;
      let event = null;
      if (args.length >= 2) {
        session = args[0];
        event = args[1];
      } else if (args.length === 1) {
        event = args[0];
        session = event?.session ?? null;
      }
      if (event === null || typeof event !== 'object') return;
      const type = String(event.type ?? event.kind ?? '').toLowerCase();
      if (!type.includes('tool')) return;
      const payload = event.payload ?? event.data ?? event;
      const data = payload !== null && typeof payload === 'object' ? payload : {};
      const eventSessionId = sessionIdFromSession(session) ?? sessionIdFromSession(event?.session);
      if (type.includes('call')) {
        const callId = typeof data.callId === 'string' ? data.callId : (typeof data.id === 'string' ? data.id : '');
        const name = data.name ?? data.toolName ?? data.tool?.name;
        if (callId && typeof name === 'string') callNames.set(callId, name);
        return;
      }
      if (!(type.includes('result') || type.includes('return') || type.includes('output'))) return;
      const message = data.message !== null && typeof data.message === 'object' ? data.message : null;
      const callId = message?.toolCallId ?? data.toolCallId ?? data.callId ?? event.callId;
      const cachedName = typeof callId === 'string' && callId ? callNames.get(callId) : undefined;
      if (message?.isError === true) {
        if (typeof callId === 'string' && callId) callNames.delete(callId);
        return;
      }
      const toolName = message?.name ?? data.toolName ?? data.tool?.name ?? event.toolName ?? event.tool?.name ?? cachedName ?? event.name ?? data.name;
      let result;
      if (message && 'content' in message) result = message.content;
      else if ('result' in event) result = event.result;
      else if ('value' in event) result = event.value;
      else if (isObject(data) && 'result' in data) result = data.result;
      else if (isObject(data) && 'value' in data) result = data.value;
      else result = undefined;
      if (typeof callId === 'string' && callId) callNames.delete(callId);
      gate.recordToolReturn({ sessionId: eventSessionId, toolName, result: decodeResultValue(result) });
    } catch { return; }
  }
  const runGuard = (exec) => {
    const toolName = exec?.name;
    try {
      const decision = gate.checkToolCall({ sessionId: sessionIdFromExec(exec), toolName, args: exec?.arguments });
      if (decision.allowed) return undefined;
      return 'sessionDiscoverySubmissionGate: ' + decision.reason;
    } catch {
      if (gate.isSubmissionTool(toolName)) return 'sessionDiscoverySubmissionGate: gate evaluation failed';
      return undefined;
    }
  };
  const disposeGuard = ctx.tools.guard(runGuard);
  const disposeEvent = ctx.on('session/event', handleSessionEvent);
  ctx.effect(() => () => {
    try { if (typeof disposeGuard === 'function') disposeGuard(); } catch {}
    try { if (typeof disposeEvent === 'function') disposeEvent(); } catch {}
    try { callNames.clear(); } catch {}
    gate.clearAll();
  });
}
