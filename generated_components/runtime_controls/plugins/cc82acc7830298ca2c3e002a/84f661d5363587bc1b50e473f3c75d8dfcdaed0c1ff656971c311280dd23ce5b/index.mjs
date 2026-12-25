// LOCKED: false
export const name = 'med-stop-on-final-answer-or-tmax';
export const inject = ['agents'];
export const gatingServiceName = 'medStopOnFinalAnswerOrTmaxGate';

const DEFAULT_ENVIRONMENT = 'continuous-tool-calling';
const FINAL_TURN = 'assistant';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return object !== null && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);
}

function hasReadable(object, key) {
  return object !== null && typeof object === 'object' && key in object;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeRead(object, key) {
  try {
    if (hasReadable(object, key)) return { ok: true, value: object[key] };
  } catch (_error) {}
  return { ok: false, value: null };
}

function isMapLike(value) {
  if (!isObject(value)) return false;
  try {
    return typeof value.get === 'function' && typeof value.keys === 'function';
  } catch (_error) {
    return false;
  }
}

export function isValidTmaxLimit(value) {
  return Number.isInteger(value) && value >= 1;
}

function environmentKey(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function paperTmaxForEnvironment(environment) {
  if (!isNonEmptyString(environment)) return null;
  const key = environmentKey(environment);
  if (key.includes('continuoustool')) return 4;
  if (key.includes('image') && (key.includes('text') || key.includes('interleav'))) return 6;
  if (key.includes('multiagent') || key.includes('collab')) return 12;
  if (key.includes('clinical') || key.includes('simulation')) return 12;
  return null;
}

function lookupEnvironmentLimit(map, environment) {
  if (!isObject(map) || !isNonEmptyString(environment)) {
    return { present: false, valid: false, value: null };
  }
  const wanted = environmentKey(environment);
  for (const key of Object.keys(map)) {
    if (environmentKey(key) === wanted) {
      const raw = map[key];
      const valid = isValidTmaxLimit(raw);
      return { present: true, valid, value: valid ? raw : null };
    }
  }
  return { present: false, valid: false, value: null };
}

export function extractTmaxLimit(value) {
  if (!isObject(value)) return { present: false, valid: false, value: null };
  const keys = ['tmax', 'tmaxLimit', 'tmax_limit'];
  for (const key of keys) {
    const read = safeRead(value, key);
    if (read.ok && typeof read.value !== 'undefined') {
      const valid = isValidTmaxLimit(read.value);
      return { present: true, valid, value: valid ? read.value : null };
    }
  }
  if (isMapLike(value)) {
    for (const key of keys) {
      try {
        const hasKey = typeof value.has === 'function' ? value.has(key) : true;
        if (hasKey) {
          const raw = value.get(key);
          if (typeof raw !== 'undefined') {
            const valid = isValidTmaxLimit(raw);
            return { present: true, valid, value: valid ? raw : null };
          }
        }
      } catch (_error) {}
    }
  }
  return { present: false, valid: false, value: null };
}

export function extractEnvironment(value) {
  if (!isObject(value)) return null;
  for (const key of ['environment', 'env']) {
    const read = safeRead(value, key);
    if (read.ok && isNonEmptyString(read.value)) return read.value.trim();
  }
  if (isMapLike(value)) {
    for (const key of ['environment', 'env']) {
      try {
        const hasKey = typeof value.has === 'function' ? value.has(key) : true;
        if (hasKey) {
          const raw = value.get(key);
          if (isNonEmptyString(raw)) return raw.trim();
        }
      } catch (_error) {}
    }
  }
  return null;
}

export function resolveGateOptions(config = {}) {
  const cfg = isObject(config) ? config : {};
  const environmentProvided = isNonEmptyString(cfg.environment);
  const environment = environmentProvided ? cfg.environment.trim() : DEFAULT_ENVIRONMENT;
  let tmax = null;
  let configError = null;
  if (hasOwn(cfg, 'tmax')) {
    if (isValidTmaxLimit(cfg.tmax)) tmax = cfg.tmax;
    else configError = 'tmax';
  } else if (hasOwn(cfg, 'tmaxLimit')) {
    if (isValidTmaxLimit(cfg.tmaxLimit)) tmax = cfg.tmaxLimit;
    else configError = 'tmaxLimit';
  }
  if (hasOwn(cfg, 'tmaxByEnvironment') && !isObject(cfg.tmaxByEnvironment)) {
    configError = configError ?? 'tmaxByEnvironment';
  }
  const tmaxByEnvironment = isObject(cfg.tmaxByEnvironment) ? { ...cfg.tmaxByEnvironment } : {};
  return {
    environment,
    environmentExplicit: environmentProvided,
    tmax,
    configError,
    tmaxByEnvironment,
    stopOnFinalAnswer: cfg.stopOnFinalAnswer !== false,
    stopOnTmax: cfg.stopOnTmax !== false,
  };
}

export function resolveGateLimit(options, agentMetadata, eventMetadata) {
  const opt = isObject(options) ? options : resolveGateOptions({});
  const agentMeta = isObject(agentMetadata) ? agentMetadata : {};
  const eventMeta = isObject(eventMetadata) ? eventMetadata : {};
  const eventEnvironment = extractEnvironment(eventMeta);
  const agentEnvironment = extractEnvironment(agentMeta);
  const environment = isNonEmptyString(eventEnvironment)
    ? eventEnvironment
    : isNonEmptyString(agentEnvironment)
      ? agentEnvironment
      : isNonEmptyString(opt.environment) ? opt.environment : DEFAULT_ENVIRONMENT;
  const eventLimit = extractTmaxLimit(eventMeta);
  if (eventLimit.present) {
    if (eventLimit.valid) return { environment, tmax: eventLimit.value, tmaxSource: 'event', missingConfig: null };
    return { environment, tmax: null, tmaxSource: 'event-invalid', missingConfig: 'tmax' };
  }
  const agentLimit = extractTmaxLimit(agentMeta);
  if (agentLimit.present) {
    if (agentLimit.valid) return { environment, tmax: agentLimit.value, tmaxSource: 'agent', missingConfig: null };
    return { environment, tmax: null, tmaxSource: 'agent-invalid', missingConfig: 'tmax' };
  }
  if (isValidTmaxLimit(opt.tmax)) {
    return { environment, tmax: opt.tmax, tmaxSource: 'config', missingConfig: null };
  }
  if (isNonEmptyString(opt.configError)) {
    return { environment, tmax: null, tmaxSource: 'config-invalid', missingConfig: opt.configError };
  }
  const mapped = lookupEnvironmentLimit(opt.tmaxByEnvironment, environment);
  if (mapped.present) {
    if (mapped.valid) return { environment, tmax: mapped.value, tmaxSource: 'tmaxByEnvironment', missingConfig: null };
    return { environment, tmax: null, tmaxSource: 'tmaxByEnvironment-invalid', missingConfig: 'tmaxByEnvironment' };
  }
  const paperLimit = paperTmaxForEnvironment(environment);
  if (paperLimit !== null) {
    return { environment, tmax: paperLimit, tmaxSource: 'paper', missingConfig: null };
  }
  return { environment, tmax: null, tmaxSource: 'missing', missingConfig: 'environment/tmax' };
}

export function createGateState(initial = {}) {
  const init = isObject(initial) ? initial : {};
  const tmax = isValidTmaxLimit(init.tmax) ? init.tmax : null;
  return {
    steps: Number.isInteger(init.steps) && init.steps >= 0 ? init.steps : 0,
    pendingCall: init.pendingCall === true,
    stopped: false,
    reason: null,
    lastTurn: null,
    tmax,
    environment: isNonEmptyString(init.environment) ? init.environment.trim() : DEFAULT_ENVIRONMENT,
    tmaxSource: isNonEmptyString(init.tmaxSource) ? init.tmaxSource : 'none',
    stopOnFinalAnswer: init.stopOnFinalAnswer !== false,
    stopOnTmax: init.stopOnTmax !== false,
    missingConfig: tmax === null ? (isNonEmptyString(init.missingConfig) ? init.missingConfig : 'tmax') : null,
  };
}

export function evaluateGate(state, turnType) {
  if (turnType !== 'call' && turnType !== FINAL_TURN) {
    throw new Error('med stop gate: turnType must be call or assitant');
  }
  const gate = isObject(state) ? state : {};
  const stopFinal = gate.stopOnFinalAnswer !== false;
  const stopTmax = gate.stopOnTmax !== false;
  if (turnType === FINAL_TURN && stopFinal) {
    return { decision: 'stop', reason: 'final-answer', missingConfig: null };
  }
  if (stopTmax) {
    if (!isValidTmaxLimit(gate.tmax)) {
      const missing = isNonEmptyString(gate.missingConfig) ? gate.missingConfig : 'tmax';
      if (turnType === 'call') return { decision: 'stop', reason: 'missing-tmax', missingConfig: missing };
      return { decision: 'continue', reason: null, missingConfig: missing };
    }
    const steps = Number.isInteger(gate.steps) && gate.steps >= 0 ? gate.steps : 0;
    if (steps >= gate.tmax) return { decision: 'stop', reason: 'tmax', missingConfig: null };
  }
  return { decision: 'continue', reason: null, missingConfig: null };
}

export function resetGateState(state = {}) {
  const gate = isObject(state) ? state : {};
  return { ...gate, steps: 0, pendingCall: false, stopped: false, reason: null, lastTurn: null };
}

export function advangeGate(state, input = {}) {
  const gate = isObject(state) ? state : createGateState({});
  const kind = isObject(input) && isNonEmptyString(input.kind) ? input.kind : 'ignore';
  if (kind === 'reset' || kind === 'turn-end') {
    return { state: resetGateState(gate), action: 'ignore', reason: null };
  }
  if (kind === 'session-end' || kind === 'ignore') {
    return { state: gate, action: 'ignore', reason: gate.reason ?? null };
  }
  if (gate.stopped === true) return { state: gate, action: 'ignore', reason: gate.reason ?? null };
  if (kind === 'model-call' || kind === 'tool-call') {
    if (gate.pendingCall === true) return { state: gate, action: 'ignore', reason: null };
    const verdict = evaluateGate(gate, 'call');
    if (verdict.decision === 'stop') {
      return {
        state: { ...gate, stopped: true, reason: verdict.reason, lastTurn: 'call', pendingCall: false, missingConfig: verdict.missingConfig ?? gate.missingConfig ?? null },
        action: 'stop',
        reason: verdict.reason,
      };
    }
    return { state: { ...gate, pendingCall: true, lastTurn: 'call' }, action: 'continue', reason: null };
  }
  if (kind === 'model-final') {
    const verdict = evaluateGate(gate, FINAL_TURN);
    if (verdict.decision === 'stop') {
      return {
        state: { ...gate, stopped: true, reason: verdict.reason, lastTurn: FINAL_TURN, pendingCall: false, missingConfig: verdict.missingConfig ?? gate.missingConfig ?? null },
        action: 'stop',
        reason: verdict.reason,
      };
    }
    return {
      state: { ...gate, lastTurn: FINAL_TURN, pendingCall: false, missingConfig: verdict.missingConfig ?? gate.missingConfig ?? null },
      action: 'continue',
      reason: null,
    };
  }
  if (kind === 'observation') {
    if (gate.pendingCall !== true) return { state: gate, action: 'ignore', reason: null };
    const next = { ...gate, steps: (Number.isInteger(gate.steps) && gate.steps >= 0 ? gate.steps : 0) + 1, pendingCall: false };
    if (next.stopOnTmax !== false) {
      const verdict = evaluateGate(next, 'call');
      if (verdict.decision === 'stop') {
        return {
          state: { ...next, stopped: true, reason: verdict.reason, lastTurn: 'call', missingConfig: verdict.missingConfig ?? next.missingConfig ?? null },
          action: 'stop',
          reason: verdict.reason,
        };
      }
    }
    return { state: next, action: 'continue', reason: null };
  }
  return { state: gate, action: 'ignore', reason: null };
}

function collectLayers(root) {
  const layers = [];
  const queue = [root];
  for (let guard = 0; queue.length > 0 && guard < 20; guard += 1) {
    const current = queue.shift();
    if (!isObject(current)) continue;
    layers.push(current);
    for (const key of ['data', 'message', 'output', 'response']) {
      if (isObject(current[key])) queue.push(current[key]);
    }
  }
  return layers;
}

function getRole(layers) {
  for (const layer of layers) {
    for (const key of ['role', 'author', 'sender']) {
      const raw = layer[key];
      if (isNonEmptyString(raw)) {
        const role = raw.toLowerCase();
        if (role.includes('assistant') || role === 'model') return FINAL_TURN;
        if (role === 'tool' || role === 'user') return role;
      }
    }
  }
  return '';
}

function textHasToolCall(text) {
  const value = text.toLowerCase();
  return value.includes('<|call|>') || value.includes('tool_call') || value.includes('toolcall');
}

function partHasToolCall(part, depth) {
  if (depth > 6) return false;
  if (typeof part === 'string') return textHasToolCall(part);
  if (Array.isArray(part)) {
    for (const item of part) if (partHasToolCall(item, depth + 1)) return true;
    return false;
  }
  if (!isObject(part)) return false;
  const type = typeof part.type === 'string' ? part.type.toLowerCase() : '';
  if (typeof part.text === 'string' && textHasToolCall(part.text)) return true;
  if ((type.includes('tool') || type.includes('function')) && (type.includes('call') || type.includes('use') || type.includes('function') || type.includes('invoke'))) return true;
  for (const key of ['toolCall', 'tool_call', 'functionCall', 'function_call']) {
    if (hasOwn(part, key) && part[key] !== null && part[key] !== undefined && part[key] !== false) return true;
  }
  if (hasOwn(part, 'content') && partHasToolCall(part.content, depth + 1)) return true;
  if (isNonEmptyString(part.name) && (hasOwn(part, 'input') || hasOwn(part, 'arguments')) && (type.includes('tool') || type.includes('function') || type === '')) return true;
  return false;
}

function hasNonEmptyValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return value !== null && value !== undefined && value !== false && value !== '';
}

function layerHasToolCall(layer) {
  for (const key of ['toolCalls', 'tool_calls', 'toolCall', 'tool_call', 'functionCalls', 'function_calls']) {
    if (hasOwn(layer, key) && hasNonEmptyValue(layer[key])) return true;
  }
  if (hasOwn(layer, 'content') && partHasToolCall(layer.content, 0)) return true;
  for (const key of Object.keys(layer)) {
    if (key.toLowerCase().includes('reason') && isNonEmptyString(layer[key])) {
      const value = layer[key].toLowerCase();
      if (value.includes('tool') || value.includes('call')) return true;
    }
  }
  return false;
}

function hasToolCall(layers) {
  for (const layer of layers) if (layerHasToolCall(layer)) return true;
  return false;
}

export function normalizeSessionEvent(event) {
  if (!isObject(event)) return { kind: 'ignore' };
  const type = typeof event.type === 'string' ? event.type.toLowerCase() : '';
  const layers = collectLayers(event);
  const role = getRole(layers);
  if (type.includes('session/end') || type.includes('session/closed') || type.includes('session/disposed') || type.includes('session/dispose') || type === 'session-end') {
    return { kind: 'session-end' };
  }
  if (type === 'turn/start' || type === 'turn_start' || type === 'session/start' || type === 'session_start' || type === 'user/message' || type === 'user-message' || type === 'user_message') {
    return { kind: 'reset' };
  }
  if (type === 'turn/end' || type === 'turn_end') return { kind: 'turn-end' };
  if (type.includes('delta') || type.includes('chunk') || type.includes('partial')) return { kind: 'ignore' };
  const toolType = type.includes('tool');
  const resultLike = type.includes('result') || type.includes('observation') || type.includes('output') || type.includes('return') || type.includes('error') || type.endsWith('/end') || type.endsWith('/finish');
  if (type.includes('observation') || (toolType && resultLike) || (role === 'tool' && (type.includes('message') || type.includes('response') || type.includes('result') || type === ''))) {
    return { kind: 'observation' };
  }
  if (toolType && (type.includes('call') || type.includes('use') || type.includes('invoke'))) return { kind: 'tool-call' };
  const assistantType = type.includes(FINAL_TURN) || type.includes('model/output') || type.includes('llm/output') || type.includes('model/turn') || type.includes('llm/turn');
  const assistantRole = (role === FINAL_TURN || role === 'model') && (type.includes('message') || type.includes('turn') || type.includes('response') || type.includes('output') || type === '');
  if (assistantType || assistantRole) {
    if (type.endsWith('/start') || type.endsWith('-start')) return { kind: 'ignore' };
    if (hasToolCall(layers)) return { kind: 'model-call' };
    return { kind: 'model-final' };
  }
  return { kind: 'ignore' };
}

function pickMetadata(...sources) {
  const out = {};
  for (const source of sources) {
    if (!isObject(source)) continue;
    for (const key of ['tmax', 'tmaxLimit', 'tmax_limit', 'environment', 'env']) {
      if (hasOwn(out, key)) continue;
      const read = safeRead(source, key);
      if (read.ok && typeof read.value !== 'undefined') {
        out[key] = read.value;
        continue;
      }
      if (isMapLike(source)) {
        try {
          const hasKey = typeof source.has === 'function' ? source.has(key) : true;
          if (hasKey) {
            const raw = source.get(key);
            if (typeof raw !== 'undefined') out[key] = raw;
          }
        } catch (_error) {}
      }
    }
  }
  return out;
}

function eventMetadata(event) {
  const data = isObject(event?.data) ? event.data : {};
  return pickMetadata(event, data, event?.message, data.message, event?.meta, data.meta);
}

function agentMetadata(agent, payload, extraArgs = []) {
  const extra = Array.isArray(extraArgs) ? extraArgs : [];
  const roots = [agent, payload, ...extra].filter((value) => isObject(value));
  const visited = new Set();
  const queue = roots.map((node) => ({ node, inMeta: false, depth: 0 }));
  const metaLayers = [];
  const plainLayers = [];
  const metaKeys = new Set(['meta', 'metadata', 'agentMeta', 'agentMetadata', 'sessionMeta', 'createMeta', 'creationMeta', 'initialMeta']);
  const childKeys = [
    'meta', 'metadata', 'agentMeta', 'agentMetadata', 'sessionMeta', 'createMeta', 'creationMeta', 'initialMeta',
    'options', 'agentOptions', 'creationOptions', 'createOptions',
    'agent', 'session', 'data', 'message', 'payload', 'config', 'settings',
    'request', 'input', 'args', 'state', 'info', 'details', 'properties', 'attributes'
  ];
  const blockedKeys = new Set(['ctx', 'context', 'tools', 'agents', 'loader', 'reflect', 'systemPrompt', 'sessionQuery', 'logger', 'model', 'inbox', 'signal', 'then', 'constructor', '__proto__', 'prototype', 'ownerCtx', 'owner', 'service', 'services']);
  const addChild = (node, key, inMeta, depth) => {
    if (blockedKeys.has(key)) return;
    const read = safeRead(node, key);
    if (!read.ok || !isObject(read.value)) return;
    queue.push({ node: read.value, inMeta: inMeta || metaKeys.has(key), depth: depth + 1 });
  };
  const collectKeys = (node) => {
    const keys = new Set(childKeys);
    try {
      for (const key of Object.getOwnPropertyNames(node)) if (typeof key === 'string' && keys.size < 128) keys.add(key);
    } catch (_error) {}
    try {
      for (const key in node) if (typeof key === 'string' && keys.size < 144) keys.add(key);
    } catch (_error) {}
    try {
      let proto = Object.getPrototypeOf(node);
      for (let level = 0; proto && proto !== Object.prototype && level < 2; level += 1) {
        for (const key of Object.getOwnPropertyNames(proto)) if (typeof key === 'string' && keys.size < 160) keys.add(key);
        proto = Object.getPrototypeOf(proto);
      }
    } catch (_error) {}
    return keys;
  };
  for (let guard = 0; queue.length > 0 && guard < 300; guard += 1) {
    const item = queue.shift();
    const node = item.node;
    if (!isObject(node) || visited.has(node) || item.depth > 7) continue;
    visited.add(node);
    if (item.inMeta) metaLayers.push(node);
    else plainLayers.push(node);
    if (isMapLike(node)) {
      try {
        for (const key of node.keys()) {
          const raw = node.get(key);
          if (isObject(raw)) queue.push({ node: raw, inMeta: item.inMeta || (typeof key === 'string' && metaKeys.has(key)), depth: item.depth + 1 });
        }
      } catch (_error) {}
    }
    for (const key of collectKeys(node)) addChild(node, key, item.inMeta, item.depth);
  }
  return pickMetadata(...metaLayers, ...plainLayers);
}

export function apply(ctx, config = {}) {
  const options = resolveGateOptions(config ?? {});
  const sessions = new Map();
  const agents = new Map();
  const aliasKeys = new Map();
  const observedAgents = new Set();
  const agentSources = new Map();
  const creationMeta = new Map();
  let restreCreate = null;
  const resolveSessionKey = (sessionId) => {
    let current = sessionId;
    for (let guard = 0; guard < 16; guard += 1) {
      const next = aliasKeys.get(current);
      if (!isNonEmptyString(next) || next === current) return current;
      current = next;
    }
    return current;
  };
  const observe = (candidate, sources = []) => {
    if (!isObject(candidate)) return;
    observedAgents.add(candidate);
    const list = agentSources.get(candidate) ?? [];
    for (const source of sources) {
      if (isObject(source) && !list.includes(source)) list.push(source);
    }
    agentSources.set(candidate, list);
  };
  const idsOf = (object, depth = 0) => {
    const ids = [];
    const add = (value) => {
      if (isNonEmptyString(value) && !ids.includes(value)) ids.push(value);
    };
    if (!isObject(object) || depth > 2) return ids;
    const sessionRead = safeRead(object, 'session');
    const session = sessionRead.ok ? sessionRead.value : null;
    if (isObject(session)) {
      for (const key of ['id', 'sessionId', 'agentId']) {
        const read = safeRead(session, key);
        if (read.ok) add(read.value);
      }
    }
    for (const key of ['sessionId', 'id', 'agentId']) {
      const read = safeRead(object, key);
      if (read.ok) add(read.value);
    }
    const nestedRead = safeRead(object, 'agent');
    if (nestedRead.ok && isObject(nestedRead.value)) {
      for (const id of idsOf(nestedRead.value, depth + 1)) add(id);
    }
    return ids;
  };
  const idsForAgent = (candidate) => {
    const ids = idsOf(candidate);
    for (const source of agentSources.get(candidate) ?? []) {
      for (const id of idsOf(source)) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  };
  const creationMetaFor = (ids) => {
    const list = Array.isArray(ids) ? ids : [ids];
    for (const id of list) {
      if (!isNonEmptyString(id)) continue;
      const found = creationMeta.get(id);
      if (isObject(found)) return found;
    }
    return null;
  };
  const mergeAgentMeta = (ids, primaryMeta) => {
    const sources = [];
    const created = creationMetaFor(ids);
    if (isObject(created)) sources.push(created);
    if (isObject(primaryMeta)) sources.push(primaryMeta);
    if (sources.length === 0) return {};
    if (sources.length === 1) return sources[0];
    const merged = {};
    for (const source of sources) {
      for (const key of Object.keys(source)) {
        if (!hasOwn(merged, key)) merged[key] = source[key];
      }
    }
    return merged;
  };
  const rememberCreationMeta = (args) => {
    const first = isObject(args[0]) ? args[0] : {};
    const ids = [];
    const addId = (value) => {
      if (isNonEmptyString(value) && !ids.includes(value)) ids.push(value);
    };
    const sidRead = safeRead(first, 'sessionId');
    if (sidRead.ok) addId(sidRead.value);
    const sessionRead = safeRead(first, 'session');
    if (sessionRead.ok && isObject(sessionRead.value)) {
      for (const key of ['id', 'sessionId']) {
        const read = safeRead(sessionRead.value, key);
        if (read.ok) addId(read.value);
      }
    }
    const parts = [];
    for (const key of ['meta', 'metadata', 'agentMeta']) {
      const read = safeRead(first, key);
      if (read.ok && isObject(read.value)) parts.push(read.value);
    }
    const optionsRead = safeRead(first, 'agentOptions');
    if (optionsRead.ok && isObject(optionsRead.value)) {
      for (const key of ['meta', 'metadata']) {
        const read = safeRead(optionsRead.value, key);
        if (read.ok && isObject(read.value)) parts.push(read.value);
      }
      for (const key of ['tmax', 'tmaxLimit', 'tmax_limit', 'environment', 'env']) {
        const read = safeRead(optionsRead.value, key);
        if (read.ok && typeof read.value !== 'undefined') {
          const wrapper = {};
          wrapper[key] = read.value;
          parts.push(wrapper);
        }
      }
    }
    for (const key of ['tmax', 'tmaxLimit', 'tmax_limit', 'environment', 'env']) {
      const read = safeRead(first, key);
      if (read.ok && typeof read.value !== 'undefined') {
        const wrapper = {};
        wrapper[key] = read.value;
        parts.push(wrapper);
      }
    }
    if (ids.length === 0 || parts.length === 0) return null;
    const merged = {};
    for (const part of parts) {
      for (const key of Object.keys(part)) {
        if (!hasOwn(merged, key)) merged[key] = part[key];
      }
    }
    for (const id of ids) creationMeta.set(id, merged);
    return { ids, meta: merged };
  };
  const pickAgent = (args) => {
    const objects = Array.isArray(args) ? args : [args];
    for (const object of objects) {
      if (!isObject(object)) continue;
      const cancelRead = safeRead(object, 'cancel');
      const followRead = safeRead(object, 'followup');
      const idleRead = safeRead(object, 'whenIdle');
      if ((cancelRead.ok && typeof cancelRead.value === 'function') ||
          (followRead.ok && typeof followRead.value === 'function') ||
          (idleRead.ok && typeof idleRead.value === 'function')) return object;
    }
    for (const object of objects) {
      if (!isObject(object)) continue;
      const sessionRead = safeRead(object, 'session');
      if (sessionRead.ok && isObject(sessionRead.value)) return object;
    }
    for (const object of objects) {
      if (!isObject(object)) continue;
      const nestedRead = safeRead(object, 'agent');
      if (nestedRead.ok && isObject(nestedRead.value)) return nestedRead.value;
    }
    for (const object of objects) if (isObject(object)) return object;
    return null;
  };
  const syncAgent = (candidate, sources = []) => {
    if (!isObject(candidate)) return null;
    observe(candidate, sources);
    const ids = idsForAgent(candidate);
    if (ids.length === 0) return null;
    const primary = ids[0];
    const oldKeys = new Set();
    for (const id of ids) {
      oldKeys.add(id);
      oldKeys.add(resolveSessionKey(id));
    }
    for (const id of ids) {
      agents.set(id, candidate);
      aliasKeys.set(id, primary);
    }
    aliasKeys.set(primary, primary);
    let state = null;
    for (const key of oldKeys) {
      const found = sessions.get(key);
      if (!found) continue;
      if (!state || (found.tmaxSource === 'service' && state.tmaxSource !== 'service')) state = found;
    }
    const extra = agentSources.get(candidate) ?? [];
    if (!state) {
      const meta = mergeAgentMeta(ids, agentMetadata(candidate, null, extra));
      const limit = resolveGateLimit(options, meta, {});
      state = createGateState({ ...limit, stopOnFinalAnswer: options.stopOnFinalAnswer, stopOnTmax: options.stopOnTmax });
    } else {
      state = refreshAgentLimit(state, candidate, null, extra, ids);
    }
    sessions.set(primary, state);
    for (const key of [...sessions.keys()]) {
      if (key === primary) continue;
      if (oldKeys.has(key) || ids.includes(key) || resolveSessionKey(key) === primary) sessions.delete(key);
    }
    return state;
  };
  const findAgent = (rawSid, extras = []) => {
    const target = resolveSessionKey(rawSid);
    const direct = agents.get(rawSid) ?? agents.get(target) ?? null;
    const candidates = [];
    if (isObject(direct)) candidates.push(direct);
    for (const extra of extras) if (isObject(extra) && !candidates.includes(extra)) candidates.push(extra);
    for (const observed of observedAgents) if (!candidates.includes(observed)) candidates.push(observed);
    for (const candidate of candidates) {
      if (candidate !== direct) {
        const ids = idsForAgent(candidate);
        const matched = ids.some((id) => id === rawSid || resolveSessionKey(id) === target);
        if (!matched) continue;
      }
      const synced = syncAgent(candidate, []);
      if (synced) {
        const ids = idsForAgent(candidate);
        if (ids.length > 0) aliasKeys.set(rawSid, ids[0]);
        return { agent: candidate, state: synced };
      }
    }
    return { agent: direct, state: null };
  };
  const ensureState = (sessionId, agent, event, payload = null, extraArgs = []) => {
    const key = resolveSessionKey(sessionId);
    let state = sessions.get(key);
    if (state) return state;
    const meta = mergeAgentMeta([sessionId, key], agentMetadata(agent, payload, extraArgs));
    const limit = resolveGateLimit(options, meta, eventMetadata(event));
    state = createGateState({ ...limit, stopOnFinalAnswer: options.stopOnFinalAnswer, stopOnTmax: options.stopOnTmax });
    sessions.set(key, state);
    return state;
  };
  const refreshLimitFromMeta = (state, meta) => {
    if (!state) return state;
    if (state.tmaxSource === 'service') return state;
    if (!isObject(meta)) return state;
    const explicit = extractTmaxLimit(meta);
    const environment = extractEnvironment(meta);
    if (!explicit.present && !isNonEmptyString(environment)) return state;
    if (state.tmaxSource === 'event' && !(explicit.present && explicit.valid)) return state;
    if (!explicit.present && (state.tmaxSource === 'agent' || state.tmaxSource === 'config' || state.tmaxSource === 'tmaxByEnvironment' || state.tmaxSource === 'event')) {
      return state;
    }
    const limit = resolveGateLimit(options, meta, {});
    return {
      ...state,
      tmax: limit.tmax,
      environment: limit.environment,
      tmaxSource: limit.tmaxSource,
      missingConfig: limit.missingConfig,
    };
  };
  const refreshAgentLimit = (state, agent, payload, extraArgs = [], extraIds = []) => {
    if (!state || state.tmaxSource === 'service') return state;
    const ids = [];
    const addId = (value) => {
      if (isNonEmptyString(value) && !ids.includes(value)) ids.push(value);
    };
    if (isObject(agent)) {
      for (const id of idsForAgent(agent)) addId(id);
    }
    if (Array.isArray(extraIds)) {
      for (const id of extraIds) addId(id);
    }
    const direct = isObject(agent) ? agentMetadata(agent, payload, extraArgs) : {};
    const meta = mergeAgentMeta(ids, direct);
    return refreshLimitFromMeta(state, meta);
  };
  const syncEventLimit = (state, event) => {
    const limit = extractTmaxLimit(eventMetadata(event));
    if (!limit.present) return state;
    if (limit.valid) return { ...state, tmax: limit.value, tmaxSource: 'event', missingConfig: null };
    return { ...state, tmax: null, tmaxSource: 'event-invalid', missingConfig: 'tmax' };
  };
  try {
    const rawAgents = ctx.agents;
    const agentsService = rawAgents && (typeof rawAgents === 'object' || typeof rawAgents === 'function') ? rawAgents : null;
    const createRead = agentsService ? safeRead(agentsService, 'create') : { ok: false, value: null };
    const originalCreate = createRead.ok ? createRead.value : null;
    if (agentsService && typeof originalCreate === 'function') {
      const wrappedCreate = function (...args) {
        let recorded = null;
        try { recorded = rememberCreationMeta(args); } catch (_error) {}
        const result = originalCreate.apply(this, args);
        try {
          if (result && typeof result.then === 'function') {
            result.then((created) => {
              try {
                const direct = isObject(created) ? created : null;
                const agentRead = direct ? safeRead(direct, 'agent') : { ok: false, value: null };
                const createdAgent = agentRead.ok && isObject(agentRead.value) ? agentRead.value : direct;
                if (!isObject(createdAgent)) return;
                const ids = idsForAgent(createdAgent);
                const recordedIds = recorded && Array.isArray(recorded.ids) ? recorded.ids : [];
                const meta = recorded && isObject(recorded.meta) ? recorded.meta : mergeAgentMeta(ids, {});
                if (!isObject(meta) || Object.keys(meta).length === 0) return;
                const targetIds = [];
                for (const id of [...ids, ...recordedIds]) {
                  if (isNonEmptyString(id) && !targetIds.includes(id)) targetIds.push(id);
                }
                for (const id of targetIds) creationMeta.set(id, meta);
              } catch (_error) {}
            }, () => {});
          }
        } catch (_error) {}
        return result;
      };
      agentsService.create = wrappedCreate;
      restreCreate = () => {
        try {
          if (agentsService.create === wrappedCreate) agentsService.create = originalCreate;
        } catch (_error) {}
      };
    }
  } catch (_error) {}
  const service = {
    getState(sessionId) {
      if (!isNonEmptyString(sessionId)) return null;
      const found = findAgent(sessionId, []);
      const key = resolveSessionKey(sessionId);
      let state = found.state ?? sessions.get(key) ?? null;
      const agent = found.agent ?? agents.get(sessionId) ?? agents.get(key) ?? null;
      if (!state) {
        const created = creationMetaFor([sessionId, key]);
        if (!agent && !created) return null;
        state = ensureState(key, agent, null);
      }
      if (agent) {
        const updated = refreshAgentLimit(state, agent, null, [], [sessionId, key]);
        if (updated !== state) {
          sessions.set(key, updated);
          state = updated;
        }
      } else {
        const created = creationMetaFor([sessionId, key]);
        if (created) {
          const updated = refreshLimitFromMeta(state, created);
          if (updated !== state) {
            sessions.set(key, updated);
            state = updated;
          }
        }
      }
      return {
        steps: state.steps,
        pendingCall: state.pendingCall,
        stopped: state.stopped,
        reason: state.reason,
        lastTurn: state.lastTurn,
        tmax: state.tmax,
        environment: state.environment,
        tmaxSource: state.tmaxSource,
        stopOnFinalAnswer: state.stopOnFinalAnswer,
        stopOnTmax: state.stopOnTmax,
        missingConfig: state.missingConfig,
      };
    },
    setTmax(sessionId, tmax) {
      if (!isNonEmptyString(sessionId)) return { ok: false, error: 'sessionId must be a non-empty string' };
      if (!isValidTmaxLimit(tmax)) return { ok: false, error: 'tmax must be a positive integer' };
      const key = resolveSessionKey(sessionId);
      let state = sessions.get(key);
      if (!state) state = createGateState({ tmax, environment: options.environment, stopOnFinalAnswer: options.stopOnFinalAnswer, stopOnTmax: options.stopOnTmax });
      state = { ...state, tmax, tmaxSource: 'service', missingConfig: null };
      sessions.set(key, state);
      return { ok: true, tmax };
    },
  };
  ctx.provide(gatingServiceName, service);
  ctx.effect(() => () => {
    sessions.clear();
    agents.clear();
    creationMeta.clear();
    if (restreCreate) {
      try { restreCreate(); } catch (_error) {}
    }
  });
  ctx.on('agent/created', (...args) => {
    const sources = args.filter((value) => isObject(value));
    const candidate = pickAgent(args);
    if (isObject(candidate)) syncAgent(candidate, sources);
    for (const source of sources) {
      const nested = safeRead(source, 'agent');
      if (nested.ok && isObject(nested.value) && nested.value !== candidate) syncAgent(nested.value, sources);
    }
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    const info = normalizeSessionEvent(event);
    const rawSid = [session?.id, event?.sessionId, event?.session?.id].find((value) => isNonEmptyString(value));
    if (!rawSid) return;
    const eventAgentRead = isObject(event) ? safeRead(event, 'agent') : { ok: false, value: null };
    const sessionAgentRead = isObject(session) ? safeRead(session, 'agent') : { ok: false, value: null };
    const extras = [];
    if (eventAgentRead.ok && isObject(eventAgentRead.value)) extras.push(eventAgentRead.value);
    if (sessionAgentRead.ok && isObject(sessionAgentRead.value)) extras.push(sessionAgentRead.value);
    const found = findAgent(rawSid, extras);
    if (isObject(found.agent)) {
      for (const id of idsForAgent(found.agent)) agents.set(id, found.agent);
    }
    const sid = resolveSessionKey(rawSid);
    const agent = found.agent ?? agents.get(sid) ?? null;
    if (info.kind === 'session-end') {
      const agentIds = agent ? idsForAgent(agent) : [];
      const targets = new Set([rawSid, sid, ...agentIds]);
      if (agent) {
        observedAgents.delete(agent);
        agentSources.delete(agent);
      }
      for (const key of [...aliasKeys.keys()]) {
        if (targets.has(key) || targets.has(aliasKeys.get(key))) {
          sessions.delete(key);
          agents.delete(key);
          aliasKeys.delete(key);
          creationMeta.delete(key);
        }
      }
      for (const key of targets) {
        sessions.delete(key);
        agents.delete(key);
        aliasKeys.delete(key);
        creationMeta.delete(key);
      }
      return;
    }
    if (info.kind === 'ignore') {
      const existing = sessions.get(sid) ?? sessions.get(rawSid);
      if (existing) sessions.set(sid, syncEventLimit(existing, event));
      return;
    }
    let state = found.state ?? sessions.get(sid) ?? sessions.get(rawSid) ?? null;
    if (!state) state = ensureState(sid, agent, event, null, []);
    state = syncEventLimit(state, event);
    if (agent) {
      state = refreshAgentLimit(state, agent, null, [], [rawSid, sid]);
    } else {
      const created = creationMetaFor([rawSid, sid]);
      if (created) state = refreshLimitFromMeta(state, created);
    }
    const result = advangeGate(state, info);
    sessions.set(sid, result.state);
    if (result.action === 'stop') {
      const fallbackRead = isObject(event) ? safeRead(event, 'agent') : { ok: false, value: null };
      const fallbackAgent = fallbackRead.ok && isObject(fallbackRead.value) ? fallbackRead.value : null;
      const target = agent ?? fallbackAgent;
      const cancelRead = isObject(target) ? safeRead(target, 'cancel') : { ok: false, value: null };
      if (cancelRead.ok && typeof cancelRead.value === 'function') {
        try {
          const maybe = target.cancel();
          if (maybe && typeof maybe.catch === 'function') maybe.catch(() => {});
        } catch (_error) {}
      }
    }
  }, { global: true });
}
