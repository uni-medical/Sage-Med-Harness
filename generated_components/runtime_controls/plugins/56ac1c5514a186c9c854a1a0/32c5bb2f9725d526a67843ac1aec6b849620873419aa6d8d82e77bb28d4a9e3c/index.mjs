// LOCKED: false
export const name = 'assessment-window-append';
export const inject = ['tools', 'systemPrompt'];
export const DEFAULT_SESSION_ID = 'assessment-window-append:default';

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function createState(config = {}) {
  return {
    kA: isPositiveInteger(config?.kA) ? config.kA : null,
    enabled: config?.enabled === true,
    totalWindows: 0,
    windowSeq: 0,
    cycleWindows: [],
    trajMemory: [],
    eventMemory: []
  };
}

export function configureAssessmentState(state, options) {
  if (!isPositiveInteger(options?.kA)) throw new Error('kA must be a positive integer');
  if (typeof options?.enabled !== 'boolean') throw new Error('enabled must be a boolean');
  state.kA = options.kA;
  state.enabled = options.enabled;
  state.totalWindows = 0;
  state.cycleWindows = [];
  return state;
}

export function setAssessmentEnabled(state, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');
  state.enabled = enabled;
  return state;
}

export function normaliseWindow(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error('window must be valid JSON');
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('window must be an object');
  }
  if (!hasOwn(value, 'work')) throw new Error('window.work is required');
  if (!hasOwn(value, 'trend')) throw new Error('window.trend is required');
  if (value.work === undefined || value.trend === undefined) {
    throw new Error('window.work and window.trend must be JSON values');
  }
  if (value.id !== undefined && value.id !== null && typeof value.id !== 'string' && typeof value.id !== 'number') {
    throw new Error('window.id must be a string or number');
  }
  try {
    return cloneJson({ id: value.id ?? null, work: value.work, trend: value.trend });
  } catch (error) {
    throw new Error('window must be JSON serializable');
  }
}

function numberMap(value) {
  const fields = {};
  function walk(node, prefix) {
    if (typeof node === 'number' && Number.isFinite(node)) {
      fields[prefix || '$'] = node;
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, prefix ? `${prefix}.${index}` : String(index)));
      return;
    }
    if (node && typeof node === 'object') {
      for (const key of Object.keys(node).sort()) {
        walk(node[key], prefix ? `${prefix}.${key}` : key);
      }
    }
  }
  walk(value, '');
  return fields;
}

function statsFor(maps) {
  const keySet = new Set();
  for (const map of maps) {
    for (const key of Object.keys(map)) keySet.add(key);
  }
  const fields = {};
  for (const key of Array.from(keySet).sort()) {
    let first;
    let last;
    let min;
    let max;
    let count = 0;
    for (const map of maps) {
      if (!hasOwn(map, key)) continue;
      const value = map[key];
      count += 1;
      if (count === 1) {
        first = value;
        min = value;
        max = value;
      }
      last = value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    fields[key] = { first, last, min, max, delta: last - first, count };
  }
  return fields;
}

export function assesWindows(windows) {
  if (!Array.isArray(windows) || windows.length === 0) {
    throw new Error('windows must be a non-empty array');
  }
  const workMaps = windows.map((window) => numberMap(window.work));
  const trendMaps = windows.map((window) => numberMap(window.trend));
  const events = [];
  const trendKeys = new Set();
  for (const map of trendMaps) {
    for (const key of Object.keys(map)) trendKeys.add(key);
  }
  for (const key of Array.from(trendKeys).sort()) {
    let previous;
    let previousChange;
    for (let index = 0; index < windows.length; index += 1) {
      const map = trendMaps[index];
      if (!hasOwn(map, key)) {
        previous = undefined;
        previousChange = undefined;
        continue;
      }
      const value = map[key];
      if (previous !== undefined) {
        const change = value - previous;
        if (change !== 0 && previousChange !== undefined && previousChange !== 0 && ((change > 0) !== (previousChange > 0))) {
          events.push({
            kind: 'trend-reversal',
            signal: key,
            windowId: windows[index].id,
            previousValue: previous,
            value
          });
        }
        previousChange = change;
      } else {
        previousChange = undefined;
      }
      previous = value;
    }
  }
  const firstWindow = windows[0];
  const lastWindow = windows[windows.length - 1];
  const summary = {
    kind: 'synthetic-trajectory-summary',
    windowCount: windows.length,
    windowIds: windows.map((window) => window.id),
    fromWindowId: firstWindow.id,
    toWindowId: lastWindow.id,
    work: { last: cloneJson(lastWindow.work), numeric: statsFor(workMaps) },
    trend: { last: cloneJson(lastWindow.trend), numeric: statsFor(trendMaps) }
  };
  return { summary, events };
}

export function offerWindowToState(state, rawWindow) {
  if (state.kA === null) return { accepted: false, reason: 'missing-kA' };
  const window = normaliseWindow(rawWindow);
  if (window.id === null) {
    state.windowSeq += 1;
    window.id = `window-${state.windowSeq}`;
  }
  state.totalWindows += 1;
  state.cycleWindows.push(window);
  if (state.cycleWindows.length < state.kA) {
    return {
      accepted: true,
      checkpoint: false,
      generated: false,
      reason: 'not-checkpoint',
      totalWindows: state.totalWindows,
      cycleWindowCount: state.cycleWindows.length
    };
  }
  const windows = state.cycleWindows;
  state.cycleWindows = [];
  const cycle = state.totalWindows / state.kA;
  if (!state.enabled) {
    return {
      accepted: true,
      checkpoint: true,
      generated: false,
      reason: 'disabled',
      totalWindows: state.totalWindows,
      cycle,
      cycleWindowCount: 0
    };
  }
  const { summary, events } = assesWindows(windows);
  summary.cycle = cycle;
  state.trajMemory.push(summary);
  const recordedEvents = events.map((event) => ({ ...event, cycle }));
  for (const event of recordedEvents) state.eventMemory.push(event);
  return {
    accepted: true,
    checkpoint: true,
    generated: true,
    totalWindows: state.totalWindows,
    cycle,
    cycleWindowCount: 0,
    summary,
    events: recordedEvents,
    trajCount: state.trajMemory.length,
    eventCount: state.eventMemory.length
  };
}

export function renderMemoryText(state) {
  return [
    '[assessment-window-append]',
    'scope: synthetic abstract memory only; no clinical judgment',
    `status: ${state.kA === null ? 'missing-kA' : 'ready'}`,
    `switch: ${state.enabled ? 'on' : 'off'}`,
    `kA: ${state.kA === null ? 'missing' : String(state.kA)}`,
    `observedWindows: ${state.totalWindows}`,
    `M_traj: ${JSON.stringify(state.trajMemory)}`,
    `M_event: ${JSON.stringify(state.eventMemory)}`
  ].join('\n');
}

function getSessionId(session) {
  if (!session) return null;
  if (typeof session === 'string') return session;
  return session.id ?? session.sessionId ?? null;
}

function contextSessionId(assembleCtx) {
  const session = assembleCtx?.session;
  const agentSession = assembleCtx?.agent?.session;
  const id = (typeof session === 'string' ? session : session?.id)
    ?? assembleCtx?.sessionId
    ?? (typeof agentSession === 'string' ? agentSession : agentSession?.id)
    ?? null;
  return id || DEFAULT_SESSION_ID;
}

function extractAssessmentWindow(event) {
  if (!event || typeof event !== 'object') return null;
  for (const box of [event.data, event.payload, event]) {
    if (box && typeof box === 'object' && hasOwn(box, 'assessmentWindow')) {
      return box.assessmentWindow;
    }
  }
  return null;
}

export function apply(ctx, config = {}) {
  const mountConfig = { kA: config?.kA, enabled: config?.enabled };
  const sessions = new Map();
  const getState = (sessionId) => {
    const key = sessionId || DEFAULT_SESSION_ID;
    let state = sessions.get(key);
    if (!state) {
      state = createState(mountConfig);
      sessions.set(key, state);
    }
    return state;
  };

  ctx.effect(() => () => {
    sessions.clear();
  });

  ctx.systemPrompt.section({
    name: 'assessment-window-append-memory',
    order: 640,
    text: (assembleCtx) => renderMemoryText(getState(contextSessionId(assembleCtx)))
  });

  ctx.on('session/event', (first, second) => {
    const session = second === undefined ? (first?.session ?? null) : first;
    const event = second === undefined ? first : second;
    const sessionId = getSessionId(session) ?? event?.sessionId ?? event?.session?.id;
    if (!sessionId) return;
    if (event?.type === 'session/end' || event?.type === 'session/close' || event?.type === 'session/closed') {
      sessions.delete(sessionId);
      return;
    }
    const raw = extractAssessmentWindow(event);
    if (raw === undefined || raw === null) return;
    const state = getState(sessionId);
    try {
      if (Array.isArray(raw)) {
        for (const item of raw) offerWindowToState(state, item);
      } else {
        offerWindowToState(state, raw);
      }
    } catch (error) {
    }
  });

  ctx.tools.register({
    name: 'assessment-window-append',
    description: 'Periodic assessment memory control. Operations: configure {kA,enabled}, set-enabled {enabled}, offer-window {window:{id?,work,trend}}. Window work/trend are abstract JSON values; every kA windows with switch on appends a synthetic trajectory summary and trend-reversal events to session memory exposed in system prompt.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['configure', 'set-enabled', 'offer-window'], description: 'Control operation.' },
        kA: { type: 'integer', minimum: 1, description: 'Positive assessment period in windows.' },
        enabled: { type: 'boolean', description: 'Assessment switch state.' },
        window: { type: ['object', 'string'], description: 'Abstract {id?, work, trend} window object or serialized JSON string.' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agentSession = exec?.agent?.session;
      const sessionId = (typeof agentSession === 'string' ? agentSession : agentSession?.id)
        ?? exec?.sessionId
        ?? DEFAULT_SESSION_ID;
      const operation = args?.operation;
      if (operation === 'configure') {
        if (!isPositiveInteger(args.kA)) throw new Error('kA must be a positive integer');
        if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        const state = getState(sessionId);
        configureAssessmentState(state, { kA: args.kA, enabled: args.enabled });
        return {
          accepted: true,
          operation,
          sessionId,
          kA: state.kA,
          enabled: state.enabled,
          totalWindows: state.totalWindows,
          trajCount: state.trajMemory.length,
          eventCount: state.eventMemory.length
        };
      }
      if (operation === 'set-enabled') {
        if (typeof args.enabled !== 'boolean') throw new Error('enabled must be a boolean');
        const state = getState(sessionId);
        setAssessmentEnabled(state, args.enabled);
        return {
          accepted: true,
          operation,
          sessionId,
          enabled: state.enabled,
          totalWindows: state.totalWindows,
          trajCount: state.trajMemory.length,
          eventCount: state.eventMemory.length
        };
      }
      if (operation === 'offer-window') {
        if (args.window === undefined) throw new Error('window is required');
        const state = getState(sessionId);
        const receipt = offerWindowToState(state, args.window);
        return { ...receipt, operation, sessionId };
      }
      return { accepted: false, reason: 'unknown-operation', operation: operation ?? null };
    }
  });
}
