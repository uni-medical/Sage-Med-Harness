// LOCKED: false
export const name = 'autoregressive-history-substitution';
export const inject = ['tools', 'systemPrompt'];

const toolName = 'autoregressiveHistoryState';
const sectionName = 'autoregressive-history-substitution-window';
const AUREG = 'autoregressive';
const STATIC = 'static';

function arrayArg(value, field) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error(field + ' must be a JSON array string or an array');
    }
  }
  if (!Array.isArray(value)) throw new Error(field + ' must be an array');
  return value;
}

function textArg(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(field + ' must be a non-empty string');
  return value;
}

export function normalizeWindows(windows) {
  const list = arrayArg(windows, 'windows');
  const seen = new Set();
  const decorated = list.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error('window at index ' + index + ' must be an object');
    const windowId = textArg(item.windowId, 'windowId');
    if (typeof item.order !== 'number' || !Number.isFinite(item.order)) throw new Error('window.order must be a finite number');
    if (seen.has(windowId)) throw new Error('windowId must be unique: ' + windowId);
    seen.add(windowId);
    const truth = arrayArg(item.launchHistory, 'launchHistory');
    return { index, windowId, order: item.order, launchHistory: truth.slice() };
  });
  decorated.sort((left, right) => (left.order - right.order) || (left.index - right.index));
  return decorated.map((item) => ({ windowId: item.windowId, order: item.order, launchHistory: item.launchHistory }));
}

export function normalizePredictedLaunches(value) {
  const list = arrayArg(value, 'predictedLaunches');
  for (const item of list) {
    if (item === undefined) throw new Error('predicted launch must not be undefined');
  }
  return list.slice();
}

function normalizePredictionMap(byWindow, windows) {
  if (byWindow === undefined || byWindow === null) return {};
  if (typeof byWindow !== 'object' || Array.isArray(byWindow)) throw new Error('predictions must be an object keyed by windowId');
  const known = new Set(windows.map((window) => window.windowId));
  const out = {};
  for (const key of Object.keys(byWindow)) {
    if (!known.has(key)) throw new Error('prediction refers to unknown windowId: ' + key);
    out[key] = normalizePredictedLaunches(byWindow[key]);
  }
  return out;
}

export function buildWindowStates(windows, predictionsByWindow = {}, mode = AUREG) {
  if (mode !== AUREG && mode !== STATIC) throw new Error('mode must be autoregressive or static');
  const sorted = normalizeWindows(windows);
  const chunkByWindow = normalizePredictionMap(predictionsByWindow, sorted);
  const own = [];
  const result = [];
  for (const window of sorted) {
    const history = mode === STATIC ? window.launchHistory.slice() : own.slice();
    result.push({
      windowId: window.windowId,
      order: window.order,
      launchHistory: history,
      historySource: mode === STATIC ? 'static-truth' : 'autoregressive-predicted'
    });
    if (mode === AUREG) {
      const chunk = chunkByWindow[window.windowId];
      if (chunk) {
        for (const launch of chunk) own.push(launch);
      }
    }
  }
  return result;
}

export function selectActiveState(states, activeWindowId) {
  for (const state of states) {
    if (state.windowId === activeWindowId) return state;
  }
  return null;
}

export function resolveSessionKey(source) {
  if (typeof source === 'string' && source.trim() !== '') return 'session:' + source;
  if (source === null || typeof source !== 'object') return 'default';
  const direct = source.agent && source.agent.session;
  if (typeof direct === 'string' && direct.trim() !== '') return 'session:' + direct;
  if (direct && typeof direct === 'object' && typeof direct.id === 'string' && direct.id.trim() !== '') return 'session:' + direct.id;
  const session = source.session;
  if (typeof session === 'string' && session.trim() !== '') return 'session:' + session;
  if (session && typeof session === 'object' && typeof session.id === 'string' && session.id.trim() !== '') return 'session:' + session.id;
  const id = source.sessionId || (source.agent && source.agent.sessionId);
  if (typeof id === 'string' && id.trim() !== '') return 'session:' + id;
  return 'default';
}

export function renderWindowContext(state) {
  if (state === null || typeof state !== 'object') return '';
  return [
    '<autoregressive-history-substitution>',
    'windowId: ' + state.windowId,
    'order: ' + state.order,
    'launchHistory: ' + JSON.stringify(state.launchHistory),
    'historySource: ' + state.historySource,
    '</autoregressive-history-substitution>'
  ].join(String.fromCharCode(10));
}

export function apply(ctx, config = {}) {
  const sessionStates = new Map();
  ctx.systemPrompt.section({
    name: sectionName,
    order: config?.sectionOrder ?? 900,
    text: (assembleCtx) => {
      const key = resolveSessionKey(assembleCtx);
      const state = sessionStates.get(key);
      if (!state || state.windows.length === 0 || !state.activeWindowId) return '';
      const states = buildWindowStates(state.windows, state.launchesByWindow, AUREG);
      const active = selectActiveState(states, state.activeWindowId);
      return active ? renderWindowContext(active) : '';
    }
  });
  ctx.tools.register({
    name: toolName,
    description: 'Maintains synthetic ordered decision windows. Caller-supplied model launches recorded for earlier windows replace oracle launch history in later window states exposed to the prompt. Does not predict, score, or create clinical actions.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-sequence', 'record-launches', 'focus-window', 'read', 'clear'] },
        windows: { oneOf: [{ type: 'array' }, { type: 'string' }] },
        activeWindowId: { type: 'string' },
        windowId: { type: 'string' },
        predictedLaunches: { oneOf: [{ type: 'array' }, { type: 'string' }] },
        mode: { type: 'string', enum: [AUREG, STATIC] }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object') throw new Error('arguments must be an object');
      const action = args.action;
      const key = resolveSessionKey(exec);
      let state = sessionStates.get(key) || null;
      if (action === 'clear') {
        sessionStates.delete(key);
        return { ok: true, action, cleared: true };
      }
      if (action === 'set-sequence') {
        const windows = normalizeWindows(args.windows);
        if (windows.length === 0) throw new Error('windows must not be empty');
        const activeWindowId = args.activeWindowId === undefined ? windows[0].windowId : textArg(args.activeWindowId, 'activeWindowId');
        if (!windows.some((window) => window.windowId === activeWindowId)) throw new Error('activeWindowId is not in windows');
        state = { windows, launchesByWindow: {}, activeWindowId, version: ((state && state.version) || 0) + 1 };
        sessionStates.set(key, state);
        const states = buildWindowStates(state.windows, state.launchesByWindow, AUREG);
        return { ok: true, action, version: state.version, activeWindowId, states };
      }
      if (!state || state.windows.length === 0) throw new Error('no window sequence for this session; run set-sequence first');
      if (action === 'record-launches') {
        const windowId = textArg(args.windowId, 'windowId');
        if (!state.windows.some((window) => window.windowId === windowId)) throw new Error('windowId is not in the loaded sequence');
        const preds = normalizePredictedLaunches(args.predictedLaunches);
        const launchesByWindow = { ...state.launchesByWindow, [windowId]: preds };
        state = { windows: state.windows, launchesByWindow, activeWindowId: state.activeWindowId, version: state.version + 1 };
        sessionStates.set(key, state);
        const states = buildWindowStates(state.windows, state.launchesByWindow, AUREG);
        return { ok: true, action, version: state.version, windowId, activeWindowId: state.activeWindowId, states };
      }
      if (action === 'focus-window') {
        const windowId = textArg(args.windowId, 'windowId');
        if (!state.windows.some((window) => window.windowId === windowId)) throw new Error('windowId is not in the loaded sequence');
        state = { windows: state.windows, launchesByWindow: state.launchesByWindow, activeWindowId: windowId, version: state.version + 1 };
        sessionStates.set(key, state);
        const states = buildWindowStates(state.windows, state.launchesByWindow, AUREG);
        return { ok: true, action, version: state.version, activeWindowId: windowId, activeState: selectActiveState(states, windowId), states };
      }
      if (action === 'read') {
        const mode = args.mode === undefined ? AUREG : args.mode;
        if (mode !== AUREG && mode !== STATIC) throw new Error('mode must be autoregressive or static');
        const states = buildWindowStates(state.windows, state.launchesByWindow, mode);
        return { ok: true, action, mode, version: state.version, activeWindowId: state.activeWindowId, activeState: selectActiveState(states, state.activeWindowId), states };
      }
      throw new Error('unknown action: ' + action);
    }
  });
  ctx.effect(() => () => { sessionStates.clear(); });
}