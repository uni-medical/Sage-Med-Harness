// LOCKED: false
export const name = 'med-wrap-up-exchange-gate';
export const inject = [];

export const MIN_EXCHANGES = 3;

const wrapUpLabel = 'wrapup';
const exchangeEndEventTypes = new Set([
  'turn/end',
  'turn/completed',
  'exchange/end',
  'exchange/completed',
  'child/turn-end',
  'child/turn/end'
]);
const clearSessionEventTypes = new Set([
  'session/start',
  'session/end',
  'session/close',
  'session/closed',
  'session/archive',
  'session/delete',
  'session/reset'
]);

export function normalizeSessionId(value) {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const raw = value.id ?? value.sessionId;
  if (typeof raw === 'string') return raw.trim();
  const fallback = value.sessionId;
  return typeof fallback === 'string' ? fallback.trim() : '';
}

export function normalizeGuideLabel(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function isWrapUpCandidate(candidate) {
  if (typeof candidate === 'string') return normalizeGuideLabel(candidate) === wrapUpLabel;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
  const keys = [
    'id',
    'name',
    'label',
    'title',
    'type',
    'direction',
    'guideType',
    'guideDirection',
    'guide',
    'directionId',
    'guideId'
  ];
  for (const key of keys) {
    if (normalizeGuideLabel(candidate[key]) === wrapUpLabel) return true;
  }
  return false;
}

export function filterGuideCandidates(rawCandidates, exchangeCount, gateOn = true) {
  if (!Array.isArray(rawCandidates)) throw new TypeError('rawCandidates must be an array');
  if (typeof exchangeCount !== 'number' || exchangeCount !== exchangeCount || exchangeCount < 0 || exchangeCount % 1 !== 0) {
    throw new TypeError('exchangeCount must be a non-negative integer');
  }
  if (!gateOn || exchangeCount >= MIN_EXCHANGES) {
    return { candidates: rawCandidates.slice(), wrapUpBlocked: false };
  }
  const candidates = [];
  let wrapUpBlocked = false;
  for (const candidate of rawCandidates) {
    if (isWrapUpCandidate(candidate)) {
      wrapUpBlocked = true;
      continue;
    }
    candidates.push(candidate);
  }
  return { candidates, wrapUpBlocked };
}

function eventTypeOf(event) {
  if (typeof event === 'string') return event.trim().toLowerCase();
  if (!event || typeof event !== 'object') return '';
  const raw = event.type ?? event.kind ?? event.eventType ?? event.name ?? event.payload?.type ?? '';
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function exchangeEventAction(event) {
  const type = eventTypeOf(event);
  if (!type) return 'ignore';
  if (clearSessionEventTypes.has(type)) return 'clear';
  if (exchangeEndEventTypes.has(type)) return 'exchange';
  return 'ignore';
}

export function applyExchangeEvent(state, sessionId, event) {
  if (!(state instanceof Map)) throw new TypeError('state must be a Map');
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { sessionId: '', action: 'ignore', count: 0 };
  const action = exchangeEventAction(event);
  if (action === 'clear') {
    state.delete(sid);
    return { sessionId: sid, action, count: 0 };
  }
  if (action === 'exchange') {
    const count = (state.get(sid) ?? 0) + 1;
    state.set(sid, count);
    return { sessionId: sid, action, count };
  }
  return { sessionId: sid, action: 'ignore', count: state.get(sid) ?? 0 };
}

export function apply(ctx, config = {}) {
  const gateOn = config?.gateOn !== false;
  const exchangeCounts = new Map();

  const recordExchange = (sessionId) => {
    const sid = normalizeSessionId(sessionId);
    if (!sid) return { allowed: false, reason: '缺少有效会话标识，拒绝更新交换次数' };
    const count = (exchangeCounts.get(sid) ?? 0) + 1;
    exchangeCounts.set(sid, count);
    return { allowed: true, sessionId: sid, exchangeCount: count };
  };

  const clearSession = (sessionId) => {
    const sid = normalizeSessionId(sessionId);
    if (!sid) return { allowed: false, reason: '缺少有效会话标识，拒绝清理会话交换次数' };
    exchangeCounts.delete(sid);
    return { allowed: true, sessionId: sid, exchangeCount: 0 };
  };

  const filterCandidates = (sessionId, rawCandidates) => {
    try {
      const sid = normalizeSessionId(sessionId);
      if (!sid) return { allowed: false, reason: '缺少有效会话标识，拒绝形成引导候选', candidates: [] };
      if (!Array.isArray(rawCandidates)) return { allowed: false, reason: '引导候选必须为数组，拒绝形成引导候选', candidates: [] };
      const count = exchangeCounts.get(sid) ?? 0;
      const filtered = filterGuideCandidates(rawCandidates, count, gateOn);
      return {
        allowed: true,
        sessionId: sid,
        exchangeCount: count,
        candidates: filtered.candidates,
        wrapUpBlocked: filtered.wrapUpBlocked
      };
    } catch (error) {
      return {
        allowed: false,
        reason: '交换次数门控执行失败，按拒绝处理：' + String(error?.message ?? error),
        candidates: []
      };
    }
  };

  ctx.provide('medWrapUpExchangeGate', { recordExchange, clearSession, filterCandidates });

  const off = ctx.on('session/event', (session, event) => {
    const activeEvent = event ?? session;
    const activeSession = event ? session : (session?.session ?? null);
    const sid = normalizeSessionId(activeSession)
      || normalizeSessionId(activeEvent?.session)
      || normalizeSessionId(activeEvent?.sessionId);
    if (!sid) return;
    const action = exchangeEventAction(activeEvent);
    if (action === 'clear') clearSession(sid);
    else if (action === 'exchange') recordExchange(sid);
  });

  ctx.effect(() => () => {
    exchangeCounts.clear();
    if (typeof off === 'function') off();
  });
}
