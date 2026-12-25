// LOCKED: false
export const name = 'over-evidence-monitor';
export const inject = ['tools'];

const DEFAULT_MAX_STALLED = 3;

export function normalizeAnswer(text) {
  if (typeof text !== 'string') return '';
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.replace(/[.。!！]+$/u, '').trim();
}

export function extractAnswer(responseText) {
  if (typeof responseText !== 'string') return null;
  const lines = responseText.split(/\r?\n/);
  let candidate = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (!t) continue;
    if (/^[^>\-*0-9]+\)\s*$/.test(t) && candidate) continue;
    candidate = t;
    break;
  }
  return candidate.length ? candidate : null;
}

export function createMonitorState(maxStalled = DEFAULT_MAX_STALLED) {
  const limit = Number.isFinite(maxStalled) && maxStalled >= 0 ? Math.floor(maxStalled) : DEFAULT_MAX_STALLED;
  return { cachedAnswer: null, unupdatedTurns: 0, maxStalled: limit, terminated: false, finalAnswer: null };
}

export function stepMonitor(state, responseText, opts = {}) {
  if (!state || state.terminated) return state;
  const proposed = extractAnswer(responseText);
  const normNew = normalizeAnswer(proposed);
  const normCached = normalizeAnswer(state.cachedAnswer);
  const hasNew = normNew.length > 0;
  const unchanged = state.cachedAnswer === null
    ? false
    : (hasNew ? normNew === normCached : true);
  if (state.cachedAnswer === null) {
    if (hasNew) {
      state.cachedAnswer = proposed;
      state.unupdatedTurns = 0;
    }
  } else if (unchanged) {
    if (hasNew) state.cachedAnswer = proposed;
    state.unupdatedTurns = state.unupdatedTurns + 1;
  } else if (normCached.length > 0 && normNew.startsWith(normCached)) {
    state.unupdatedTurns = state.unupdatedTurns + 1;
  } else {
    state.cachedAnswer = proposed;
    state.unupdatedTurns = 0;
  }
  if (state.cachedAnswer !== null && state.unupdatedTurns > state.maxStalled) {
    state.terminated = true;
    state.finalAnswer = state.cachedAnswer;
  } else if (state.cachedAnswer === null && state.unupdatedTurns > state.maxStalled) {
    state.terminated = true;
    state.finalAnswer = null;
  }
  if (opts && opts.intent) state.intent = opts.intent;
  return state;
}

export function snapshotOf(state) {
  if (!state) return { cachedAnswer: null, unupdatedTurns: 0, terminated: false, finalAnswer: null };
  return {
    cachedAnswer: state.cachedAnswer,
    unupdatedTurns: state.unupdatedTurns,
    terminated: state.terminated === true,
    finalAnswer: state.finalAnswer ?? null,
  };
}

function cloneMonitorState(s) {
  return {
    cachedAnswer: s?.cachedAnswer ?? null,
    unupdatedTurns: s?.unupdatedTurns ?? 0,
    maxStalled: s?.maxStalled ?? DEFAULT_MAX_STALLED,
    terminated: s?.terminated === true,
    finalAnswer: s?.finalAnswer ?? null,
  };
}

function collectSessionId(event) {
  const s = event?.sessionId ?? event?.session?.id ?? event?.data?.sessionId ?? null;
  return typeof s === 'string' && s.length ? s : null;
}

export function apply(ctx, config = {}) {
  const maxStalled = config?.maxStalled ?? config?.maxStalledTurns ?? DEFAULT_MAX_STALLED;
  const sessions = new Map();
  const eventName = config?.eventType ?? 'step/end';

  if (ctx.effect) {
    ctx.effect(() => () => sessions.clear());
  }

  function getState(sessionId) {
    const sid = sessionId || '__default__';
    if (!sessions.has(sid)) sessions.set(sid, createMonitorState(maxStalled));
    return sessions.get(sid);
  }

  function handleEvent(session, event) {
    if (!event || typeof event !== 'object') return;
    const type = event.type;
    if (type !== eventName && type !== 'step/end' && type !== 'turn/end') return;
    const sid = (session && typeof session.id === 'string' && session.id.length ? session.id : null) ?? collectSessionId(event);
    if (!sid) return;
    const st = getState(sid);
    if (st.terminated) return;
    const responseText = event?.response ?? event?.text ?? event?.answer ?? event?.data?.response ?? event?.data?.text;
    if (typeof responseText !== 'string' || responseText.trim().length === 0) return;
    stepMonitor(st, responseText, { source: type });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (event && event.type === 'session/end') {
        const sid = session?.id;
        if (sid) sessions.delete(sid);
        return;
      }
      handleEvent(session, event);
    }, { global: true });
  }

  const definition = {
    name,
    description: 'Over-Evidence 监控：返回当前会话的缓存答案、连续未更新计数与终止状态。可传入 responseText 显式步进一次监控。',
    parameters: {
      type: 'object',
      properties: {
        responseText: { type: 'string', description: '可选。当前步模型响应文本，提供时步进监控状态。' },
        sessionId: { type: 'string', description: '可选。查询指定会话状态。' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = exec?.agent?.session?.id ?? args?.sessionId ?? null;
      const st = getState(sid);
      if (typeof args?.responseText === 'string') {
        stepMonitor(st, args.responseText, { source: 'tool' });
      }
      const snap = snapshotOf(st);
      return { sessionId: sid, ...snap };
    },
  };

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(definition);
  }

  if (typeof ctx.provide === 'function') {
    const monitorGetter = (sessionId) => {
      if (typeof sessionId !== 'string') return monitorGetter;
      return snapshotOf(sessions.get(sessionId || '__default__'));
    };
    ctx.provide('overEvidenceMonitor', monitorGetter);
  }

  return void 0;
}
