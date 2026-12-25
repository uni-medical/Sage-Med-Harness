// LOCKED: false
export const name = 'permissions-discovery-gate';
export const inject = ['tools'];

const DEFAULT_SESSION_ID = '__default__';

function hasMember(collection, item) {
  if (collection instanceof Set) return collection.has(item);
  if (Array.isArray(collection)) return collection.includes(item);
  return false;
}

export function parseArguments(args) {
  if (args == null) return {};
  if (typeof args === 'string') {
    const text = args.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return {};
    } catch {
      return {};
    }
  }
  if (typeof args === 'object' && !Array.isArray(args)) return args;
  return {};
}

export function extractTargetFromToolCall(rawArguments) {
  const obj = parseArguments(rawArguments);
  const keys = ['tool', 'toolName', 'tool_name', 'name', 'target', 'toolId', 'tool_id'];
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.name === 'string' && value.name.trim()) return value.name.trim();
  }
  return null;
}

export function normalizeGateConfig(config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  let gateActive = true;
  if (typeof cfg.hiddenExposure === 'boolean') {
    gateActive = cfg.hiddenExposure;
  } else if (typeof cfg.toolExposure === 'boolean') {
    gateActive = !cfg.toolExposure;
  } else {
    const raw = cfg.exposureMode ?? cfg.exposure ?? cfg.toolExposure;
    if (typeof raw === 'string') {
      const mode = raw.trim().toLowerCase();
      if (mode === 'direct' || mode === 'on' || mode === 'exposed' || mode === 'direct-exposed' || mode === 'direct_exposed') gateActive = false;
      else if (mode === 'hidden' || mode === 'off' || mode === 'search' || mode === 'discovery') gateActive = true;
    }
  }
  const directExposed = new Set(['update_plan']);
  if (Array.isArray(cfg.directExposedTools)) {
    for (const toolName of cfg.directExposedTools) {
      if (typeof toolName === 'string' && toolName.trim()) directExposed.add(toolName.trim());
    }
  }
  const discoveryTools = new Set(['tool_search', 'tool_describe']);
  if (Array.isArray(cfg.discoveryTools)) {
    for (const toolName of cfg.discoveryTools) {
      if (typeof toolName === 'string' && toolName.trim()) discoveryTools.add(toolName.trim());
    }
  }
  const toolCallName = typeof cfg.toolCallName === 'string' && cfg.toolCallName.trim() ? cfg.toolCallName.trim() : 'tool_call';
  return { gateActive, directExposed, discoveryTools, toolCallName };
}

export function evaluateToolCall(state = {}, call = {}) {
  const gateActive = state && state.gateActive !== false;
  if (!gateActive) return { allow: true, channel: 'direct-exposure', target: null, reason: null };
  const rawName = call && typeof call.name === 'string' ? call.name.trim() : '';
  if (!rawName) return { allow: false, channel: 'unknown', target: null, reason: 'Tool call rejected: missing tool name' };
  const directExposed = state ? state.directExposed : [];
  const discoveryTools = state && state.discoveryTools != null ? state.discoveryTools : ['tool_search', 'tool_describe'];
  const discovered = state ? state.discovered : [];
  const toolCallName = state && typeof state.toolCallName === 'string' && state.toolCallName ? state.toolCallName : 'tool_call';
  if (hasMember(discoveryTools, rawName)) return { allow: true, channel: 'discovery', target: rawName, reason: null };
  if (hasMember(directExposed, rawName)) return { allow: true, channel: 'direct-exposed', target: rawName, reason: null };
  const channelText = call && typeof call.channel === 'string' ? call.channel.trim().toLowerCase() : '';
  const routeIsToolCall = channelText === 'tool_call' || channelText === 'tool-call' || channelText === 'toolcall';
  if (rawName === toolCallName || routeIsToolCall) {
    let target = null;
    if (rawName === toolCallName) target = extractTargetFromToolCall(call ? call.arguments : null);
    else if (call && typeof call.target === 'string' && call.target.trim()) target = call.target.trim();
    else target = rawName;
    if (!target) return { allow: false, channel: 'tool_call', target: null, reason: 'Tool call rejected: tool_call did not identify a target tool' };
    if (hasMember(discoveryTools, target) || hasMember(directExposed, target)) return { allow: true, channel: 'tool_call', target, reason: null };
    if (hasMember(discovered, target)) return { allow: true, channel: 'tool_call', target, reason: null };
    return { allow: false, channel: 'tool_call', target, reason: `Tool call rejected: tool "${target}" has not been discovered in this session; discover it with tool_search or tool_describe, then call it through tool_call` };
  }
  if (hasMember(discovered, rawName)) {
    return { allow: false, channel: 'direct', target: rawName, reason: `Tool call rejected: discovered hidden tool "${rawName}" must be invoked through tool_call, not directly by name` };
  }
  return { allow: false, channel: 'direct', target: rawName, reason: `Tool call rejected: tool "${rawName}" is hidden and has not been discovered in this session` };
}

export function extractDiscoveredToolNames(interfaceToolName, result, requestArguments) {
  const names = new Set();
  const addName = (value) => {
    if (typeof value !== 'string') return;
    const t = value.trim();
    if (!t || t.length > 128 || /\s/.test(t)) return;
    names.add(t);
  };
  const visit = (value, depth, seen) => {
    if (depth > 6 || value == null) return;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text && (text.startsWith('{') || text.startsWith('['))) {
        try { visit(JSON.parse(text), depth + 1, seen); } catch {}
      }
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          const t = item.trim();
          if (/^[A-Za-z0-9_.:-]+$/.test(t)) addName(t);
        } else {
          visit(item, depth + 1, seen);
        }
      }
      return;
    }
    if (typeof value.name === 'string') addName(value.name);
    if (typeof value.toolName === 'string') addName(value.toolName);
    if (typeof value.tool_name === 'string') addName(value.tool_name);
    if (typeof value.tool === 'string') addName(value.tool);
    for (const key of Object.keys(value)) {
      if (key === 'description' || key === 'parameters' || key === 'parameterSchema' || key === 'inputSchema' || key === 'arguments') continue;
      visit(value[key], depth + 1, seen);
    }
  };
  visit(result, 0, new Set());
  if (names.size === 0) {
    const req = parseArguments(requestArguments);
    for (const key of ['tool', 'toolName', 'tool_name', 'name']) addName(req[key]);
  }
  return [...names];
}

function sessionIdOfSession(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.id === 'string' && session.id) return session.id;
  if (typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
  if (session.header && typeof session.header === 'object' && typeof session.header.id === 'string' && session.header.id) return session.header.id;
  return null;
}

function normalizeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId ? sessionId : DEFAULT_SESSION_ID;
}

function extractSessionAndEvent(args) {
  let session = null;
  let event = null;
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') continue;
    if (!session && (typeof arg.id === 'string' || arg.header) && !arg.type) session = arg;
    if (!event) {
      const typeVal = arg.type ?? arg.kind ?? arg.event;
      if (typeof typeVal === 'string') event = arg;
    }
  }
  if (!event) {
    for (const arg of args) {
      if (arg && typeof arg === 'object' && (arg.data || arg.payload || arg.result)) { event = arg; break; }
    }
  }
  if (!session) {
    for (const arg of args) {
      if (arg && typeof arg === 'object' && arg.session && typeof arg.session === 'object') { session = arg.session; break; }
    }
  }
  let sessionId = sessionIdOfSession(session);
  if (!sessionId && event) {
    sessionId = sessionIdOfSession(event.session);
    if (!sessionId && typeof event.sessionId === 'string' && event.sessionId) sessionId = event.sessionId;
    if (!sessionId && event.data && typeof event.data === 'object' && typeof event.data.sessionId === 'string' && event.data.sessionId) sessionId = event.data.sessionId;
  }
  return { sessionId: sessionId ?? null, event };
}

function isSessionEndEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const parts = [];
  for (const key of ['type', 'kind', 'event']) if (typeof event[key] === 'string') parts.push(event[key]);
  const text = parts.join(' ').toLowerCase();
  if (!text.includes('session')) return false;
  return text.includes('end') || text.includes('close') || text.includes('destroy') || text.includes('complete') || text.includes('done');
}

function findDiscoveryCandidates(root, config) {
  const found = [];
  const seen = new Set();
  const visit = (value, depth) => {
    if (depth > 7 || value == null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    let toolName = null;
    if (typeof value.toolName === 'string') toolName = value.toolName;
    else if (typeof value.name === 'string') toolName = value.name;
    else if (typeof value.tool === 'string') toolName = value.tool;
    const data = value.data && typeof value.data === 'object' ? value.data : null;
    if (!toolName && data) {
      if (typeof data.toolName === 'string') toolName = data.toolName;
      else if (typeof data.name === 'string') toolName = data.name;
    }
    const typeParts = [];
    if (typeof value.type === 'string') typeParts.push(value.type);
    if (typeof value.kind === 'string') typeParts.push(value.kind);
    if (typeof value.event === 'string') typeParts.push(value.event);
    const typeText = typeParts.join(' ').toLowerCase();
    const hasResult = ('result' in value) || ('value' in value) || ('content' in value) || ('isError' in value) || ('error' in value) || ('success' in value) || (data != null && (('result' in data) || ('value' in data) || ('content' in data) || ('isError' in data) || ('error' in data) || ('success' in data)));
    const typeLooksResult = typeText.includes('result') || typeText.includes('response') || typeText.includes('complete') || typeText.includes('done') || typeText.includes('end') || typeText.includes('error');
    if (toolName && hasMember(config.discoveryTools, toolName) && (hasResult || typeLooksResult)) {
      const payload = value.result ?? value.value ?? value.content ?? (data ? (data.result ?? data.value ?? data.content) : undefined);
      const requestArgs = value.arguments ?? value.args ?? (data ? (data.arguments ?? data.args) : undefined);
      const err = value.error ?? (data ? data.error : undefined);
      const isError = value.isError === true || (data != null && data.isError === true) || value.success === false || (data != null && data.success === false) || (err != null && err !== false);
      if (!isError) found.push({ toolName, payload, requestArgs });
    }
    for (const key of Object.keys(value)) {
      if (key === 'session' || key === 'agent') continue;
      visit(value[key], depth + 1);
    }
  };
  visit(root, 0);
  return found;
}

export function apply(ctx, config = {}) {
  const gateConfig = normalizeGateConfig(config);
  const sessions = new Map();
  const ensureSession = (sessionId) => {
    const sid = normalizeSessionId(sessionId);
    let state = sessions.get(sid);
    if (!state) {
      state = { discovered: new Set(), rejectedCalls: 0 };
      sessions.set(sid, state);
    }
    return state;
  };
  const applyDiscoveryResultToSession = (sessionId, interfaceToolName, result, requestArguments) => {
    const names = extractDiscoveredToolNames(interfaceToolName, result, requestArguments);
    if (names.length > 0) {
      const state = ensureSession(sessionId);
      for (const toolName of names) state.discovered.add(toolName);
    }
    return names;
  };
  const sessionIdOfExec = (exec) => {
    if (!exec || typeof exec !== 'object') return DEFAULT_SESSION_ID;
    const agent = exec.agent;
    if (agent && typeof agent === 'object') {
      const id = sessionIdOfSession(agent.session);
      if (id) return id;
      if (typeof agent.sessionId === 'string' && agent.sessionId) return agent.sessionId;
    }
    const direct = sessionIdOfSession(exec.session);
    if (direct) return direct;
    if (typeof exec.sessionId === 'string' && exec.sessionId) return exec.sessionId;
    return DEFAULT_SESSION_ID;
  };
  const makeEvaluationState = (sessionId) => {
    const state = ensureSession(sessionId);
    return {
      gateActive: gateConfig.gateActive,
      directExposed: gateConfig.directExposed,
      discoveryTools: gateConfig.discoveryTools,
      toolCallName: gateConfig.toolCallName,
      discovered: state.discovered
    };
  };
  const guardHandler = (exec) => {
    try {
      if (!gateConfig.gateActive) return undefined;
      if (!exec || typeof exec !== 'object') return 'Tool call rejected: missing execution context';
      const sessionId = sessionIdOfExec(exec);
      const call = {
        name: typeof exec.name === 'string' ? exec.name : '',
        arguments: exec.arguments
      };
      if (typeof exec.channel === 'string' && exec.channel.trim()) call.channel = exec.channel;
      else if (typeof exec.route === 'string' && exec.route.trim()) call.channel = exec.route;
      const decision = evaluateToolCall(makeEvaluationState(sessionId), call);
      if (!decision.allow) {
        ensureSession(sessionId).rejectedCalls += 1;
        return decision.reason || 'Tool call rejected by discovery gate';
      }
      return undefined;
    } catch {
      return 'Tool call rejected: discovery gate evaluation failed';
    }
  };
  const tools = ctx.tools;
  let guardMethod = null;
  if (tools && typeof tools['guard'] === 'function') guardMethod = tools['guard'];
  else if (tools && typeof tools['gurad'] === 'function') guardMethod = tools['gurad'];
  if (!guardMethod) throw new Error('permissions discovery gate requires ctx.tools.guard');
  const disposeGuard = guardMethod.call(tools, guardHandler);
  const gateService = {
    recordDiscovered(sessionId, toolName) {
      if (typeof toolName !== 'string' || !toolName.trim()) return false;
      ensureSession(sessionId).discovered.add(toolName.trim());
      return true;
    },
    recordDiscoveredMany(sessionId, toolNames) {
      if (!Array.isArray(toolNames)) return 0;
      const state = ensureSession(sessionId);
      let added = 0;
      for (const toolName of toolNames) {
        if (typeof toolName === 'string' && toolName.trim()) {
          const before = state.discovered.size;
          state.discovered.add(toolName.trim());
          if (state.discovered.size > before) added += 1;
        }
      }
      return added;
    },
    applyDiscoveryResult(sessionId, interfaceToolName, result, requestArguments) {
      return applyDiscoveryResultToSession(sessionId, interfaceToolName, result, requestArguments);
    },
    getDiscovered(sessionId) {
      return [...ensureSession(sessionId).discovered];
    },
    getRejectedCount(sessionId) {
      return ensureSession(sessionId).rejectedCalls;
    },
    getConfig() {
      return {
        gateActive: gateConfig.gateActive,
        directExposedTools: [...gateConfig.directExposed],
        discoveryTools: [...gateConfig.discoveryTools],
        toolCallName: gateConfig.toolCallName
      };
    },
    resetSession(sessionId) {
      sessions.delete(normalizeSessionId(sessionId));
    }
  };
  ctx.provide('permissionsDiscoveryGate', gateService);
  const sessionEventHandler = (...args) => {
    try {
      if (!gateConfig.gateActive) return;
      const { sessionId, event } = extractSessionAndEvent(args);
      if (!event) return;
      if (isSessionEndEvent(event)) {
        if (sessionId) sessions.delete(sessionId);
        return;
      }
      if (!sessionId) return;
      const candidates = findDiscoveryCandidates(event, gateConfig);
      for (const candidate of candidates) {
        applyDiscoveryResultToSession(sessionId, candidate.toolName, candidate.payload, candidate.requestArgs);
      }
    } catch {}
  };
  let disposeSessionListener = null;
  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', sessionEventHandler);
    if (typeof off === 'function') disposeSessionListener = off;
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      try { if (typeof disposeGuard === 'function') disposeGuard(); } catch {}
      try { if (typeof disposeSessionListener === 'function') disposeSessionListener(); } catch {}
      sessions.clear();
    });
  }
}