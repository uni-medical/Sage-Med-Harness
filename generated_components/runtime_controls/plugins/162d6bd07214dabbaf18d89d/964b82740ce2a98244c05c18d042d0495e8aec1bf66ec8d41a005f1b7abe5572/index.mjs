// LOCKED: false
export const name = 'single-request-per-turn';
export const inject = ['tools'];

const ANON_SESSION = '__single-request-per-turn:anonymous__';
const DEFAULT_PREFIX = 'med-info-request';
const DEFAULT_NAMES = ['med-info-request', 'clinical-info-request', 'request-clinical-info', 'requestClinicalInfo'];
const ERROR_PREFIX = 'single-request-per-turn';
const MAX_SESSIONS = 512;

function positiveId(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function normalizeGateConfig(config = {}) {
  const raw = config?.requestToolNames;
  const names = raw === undefined
    ? DEFAULT_NAMES
    : typeof raw === 'string'
      ? [raw]
      : Array.isArray(raw)
        ? raw.filter((item) => typeof item === 'string' && item.length > 0)
        : DEFAULT_NAMES;
  const prefix = typeof config?.requestToolPrefix === 'string' && config.requestToolPrefix.length > 0
    ? config.requestToolPrefix
    : DEFAULT_PREFIX;
  return {
    enabled: config?.enabled !== false,
    exactNames: new Set(names),
    requestToolPrefix: prefix,
  };
}

export function isGatedToolName(toolName, gateConfig) {
  if (typeof toolName !== 'string' || toolName.length === 0) return false;
  const gate = gateConfig && gateConfig.exactNames instanceof Set ? gateConfig : normalizeGateConfig({});
  if (gate.exactNames.has(toolName)) return true;
  return gate.requestToolPrefix.length > 0 && toolName.startsWith(gate.requestToolPrefix);
}

export function parseToolArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.length === 0) return {};
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('arguments JSON must be an object');
    }
    return value;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  throw new Error('arguments must be an object');
}

export function readRequestFromArgs(args, exec) {
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  let turnStateRaw = a.turnState;
  if (typeof turnStateRaw === 'string') {
    const text = turnStateRaw.trim();
    if (text.length === 0) {
      turnStateRaw = null;
    } else {
      try {
        const value = JSON.parse(text);
        turnStateRaw = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
      } catch {
        turnStateRaw = null;
      }
    }
  }
  const turnState = turnStateRaw && typeof turnStateRaw === 'object' && !Array.isArray(turnStateRaw) ? turnStateRaw : null;
  const sessionId = positiveId(exec?.agent?.session?.id) ?? positiveId(a.sessionId) ?? positiveId(a.session?.id) ?? positiveId(turnState?.sessionId) ?? ANON_SESSION;
  const turnId = positiveId(a.requestTurnId) ?? positiveId(a.turnId) ?? positiveId(a.requestTurn) ?? positiveId(a.turn) ?? positiveId(turnState?.requestTurnId) ?? positiveId(turnState?.turnId) ?? positiveId(turnState?.turn);
  const itemId = positiveId(a.itemId) ?? positiveId(a.entryId) ?? positiveId(a.caseItemId) ?? positiveId(a.item) ?? positiveId(a.item?.id) ?? positiveId(turnState?.itemId);
  return {
    sessionId,
    turnId,
    itemId,
    toolName: typeof exec?.name === 'string' ? exec.name : null,
  };
}

export function evaluateInfoRequest(state, request, enabled = true) {
  if (!(state instanceof Map)) throw new TypeError('state must be a Map');
  const sessionId = positiveId(request?.sessionId) ?? ANON_SESSION;
  const turnId = positiveId(request?.turnId);
  const itemId = positiveId(request?.itemId);
  const toolName = typeof request?.toolName === 'string' ? request.toolName : null;
  const active = enabled !== false;
  if (turnId === null) {
    return { allowed: false, enabled: active, sessionId, turnId: null, itemId, releasedItemId: null, reason: `${ERROR_PREFIX}:missing-request-turn` };
  }
  if (!active) {
    return { allowed: true, enabled: false, sessionId, turnId, itemId, releasedItemId: itemId, newTurn: null, priorRequest: null };
  }
  const existing = state.get(sessionId);
  if (existing && existing.turnId === turnId && existing.admitted) {
    return {
      allowed: false,
      enabled: true,
      sessionId,
      turnId,
      itemId,
      releasedItemId: null,
      reason: `${ERROR_PREFIX}:already-admitted:${existing.requestName ?? 'unknown'}:${existing.releasedItemId ?? 'no-item'}`,
      priorRequest: { requestName: existing.requestName, releasedItemId: existing.releasedItemId },
    };
  }
  const newTurn = !existing || existing.turnId !== turnId;
  state.delete(sessionId);
  state.set(sessionId, { turnId, admitted: true, requestName: toolName, releasedItemId: itemId });
  if (state.size > MAX_SESSIONS) {
    const first = state.keys().next();
    if (!first.done && first.value !== sessionId) state.delete(first.value);
  }
  return { allowed: true, enabled: true, sessionId, turnId, itemId, releasedItemId: itemId, newTurn, priorRequest: null };
}

export function apply(ctx, config = {}) {
  const gate = normalizeGateConfig(config);
  const state = new Map();
  let dispose = null;
  if (gate.enabled) {
    dispose = ctx.tools.guard((exec) => {
      try {
        if (!exec || !isGatedToolName(exec.name, gate)) return undefined;
        let args;
        try {
          args = parseToolArguments(exec.arguments);
        } catch (error) {
          return `${ERROR_PREFIX}:invalid-arguments:${error?.message ?? 'parse error'}`;
        }
        const request = readRequestFromArgs(args, exec);
        if (request.turnId === null) return `${ERROR_PREFIX}:missing-request-turn`;
        const decision = evaluateInfoRequest(state, request, true);
        return decision.allowed ? undefined : decision.reason;
      } catch (error) {
        return `${ERROR_PREFIX}:blocked:${error?.message ?? 'gate-error'}`;
      }
    });
  }
  ctx.effect(() => () => {
    try {
      if (typeof dispose === 'function') dispose();
    } catch {
    }
    state.clear();
  });
}
