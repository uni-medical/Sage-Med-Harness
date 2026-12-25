// LOCKED: false
export const name = 'false-positive-window-gate';
export const inject = ['tools'];

export const FPWG_TOOLS = {
  manage: 'fpWindowGateManage',
  stage: 'fpWindowGateStage',
  final: 'fpWindowGateDataset'
};

function requireState(state) {
  if (!state || typeof state !== 'object' || !(state.windows instanceof Map) || !(state.verdicts instanceof Map) || !(state.advanced instanceof Map) || !(state.finalSet instanceof Map)) {
    throw new Error('fpWindowGate: invalid gate state');
  }
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`fpWindowGate: ${label} must be a non-empty string`);
  }
}

function requireStringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new Error(`fpWindowGate: ${label} must be an array of non-empty strings`);
  }
}

function cloneWindow(window) {
  return {
    windowId: window.windowId,
    frames: window.frames.slice(),
    boxes: window.boxes.slice(),
    masks: window.masks.slice()
  };
}

export function createGateState(options = {}) {
  const active = options?.active ?? true;
  if (typeof active !== 'boolean') throw new Error('fpWindowGate: active must be boolean');
  return {
    active,
    windows: new Map(),
    verdicts: new Map(),
    advanced: new Map(),
    finalSet: new Map()
  };
}

export function setGateActive(state, active) {
  requireState(state);
  if (typeof active !== 'boolean') throw new Error('fpWindowGate: active must be boolean');
  state.active = active;
  return state.active;
}

export function registerWindow(state, window) {
  requireState(state);
  if (!window || typeof window !== 'object') throw new Error('fpWindowGate: window must be an object');
  requireNonEmptyString(window.windowId, 'windowId');
  requireStringArray(window.frames, 'frames');
  requireStringArray(window.boxes, 'boxes');
  requireStringArray(window.masks, 'masks');
  if (state.windows.has(window.windowId)) {
    throw new Error(`fpWindowGate: window already registered: ${window.windowId}`);
  }
  const record = {
    windowId: window.windowId,
    frames: window.frames.slice(),
    boxes: window.boxes.slice(),
    masks: window.masks.slice()
  };
  state.windows.set(window.windowId, record);
  return cloneWindow(record);
}

export function recordVerdict(state, windowId, verdict, source) {
  requireState(state);
  requireNonEmptyString(windowId, 'windowId');
  if (verdict !== 'false-positive' && verdict !== 'pass') throw new Error('fpWindowGate: verdict must be false-positive or pass');
  if (source !== 'auto-filter' && source !== 'human-review') throw new Error('fpWindowGate: source must be auto-filter or human-review');
  if (!state.windows.has(windowId)) throw new Error(`fpWindowGate: window not registered: ${windowId}`);
  const existing = state.verdicts.get(windowId);
  if (!existing) {
    const next = { verdict, source };
    state.verdicts.set(windowId, next);
    return { windowId, verdict: next.verdict, source: next.source };
  }
  if (existing.verdict === 'false-positive') {
    return { windowId, verdict: existing.verdict, source: existing.source };
  }
  if (verdict === 'false-positive') {
    const next = { verdict, source };
    state.verdicts.set(windowId, next);
    return { windowId, verdict: next.verdict, source: next.source };
  }
  return { windowId, verdict: existing.verdict, source: existing.source };
}

export function evaluateGateEntry(state, windowId) {
  if (!state || typeof state !== 'object' || !(state.windows instanceof Map) || !(state.verdicts instanceof Map)) {
    return { allowed: false, reason: 'fpWindowGate: gate state unavailable' };
  }
  if (typeof windowId !== 'string' || windowId.length === 0) {
    return { allowed: false, reason: 'fpWindowGate: missing windowId' };
  }
  if (state.active === false) return { allowed: true };
  if (!state.windows.has(windowId)) {
    return { allowed: false, reason: `fpWindowGate: window not registered: ${windowId}` };
  }
  const verdict = state.verdicts.get(windowId);
  if (!verdict) {
    return { allowed: false, reason: `fpWindowGate: missing verdict for window: ${windowId}` };
  }
  if (verdict.verdict === 'pass') return { allowed: true };
  if (verdict.verdict === 'false-positive') {
    return { allowed: false, reason: `fpWindowGate: false-positive window blocked: ${windowId}` };
  }
  return { allowed: false, reason: `fpWindowGate: unknown verdict for window: ${windowId}` };
}

export function acceptWindow(state, windowId, target) {
  requireState(state);
  requireNonEmptyString(windowId, 'windowId');
  if (target !== 'stage' && target !== 'dataset') throw new Error('fpWindowGate: target must be stage or dataset');
  const decision = evaluateGateEntry(state, windowId);
  if (!decision.allowed) {
    return { accepted: false, windowId, target, reason: decision.reason };
  }
  const window = state.windows.get(windowId);
  if (!window) throw new Error(`fpWindowGate: window not registered: ${windowId}`);
  const snapshot = cloneWindow(window);
  if (target === 'stage') state.advanced.set(windowId, snapshot);
  else state.finalSet.set(windowId, snapshot);
  return { accepted: true, windowId, target, window: cloneWindow(snapshot) };
}

function aggregateAnnotations(records) {
  const frames = [];
  const boxes = [];
  const masks = [];
  for (const window of records.values()) {
    frames.push(...window.frames);
    boxes.push(...window.boxes);
    masks.push(...window.masks);
  }
  return { frames, boxes, masks };
}

export function readGateState(state) {
  requireState(state);
  return {
    active: state.active,
    windows: Array.from(state.windows.values(), (window) => cloneWindow(window)),
    verdicts: Array.from(state.verdicts.entries(), ([windowId, verdict]) => ({
      windowId,
      verdict: verdict.verdict,
      source: verdict.source
    })),
    advanced: Array.from(state.advanced.values(), (window) => cloneWindow(window)),
    finalSet: Array.from(state.finalSet.values(), (window) => cloneWindow(window)),
    advancedAnnotations: aggregateAnnotations(state.advanced),
    finalSetAnnotations: aggregateAnnotations(state.finalSet)
  };
}

function parseToolArguments(raw) {
  if (typeof raw === 'string') {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return null;
}

export function apply(ctx, config = {}) {
  const initialActive = config?.active ?? true;
  if (typeof initialActive !== 'boolean') throw new Error('fpWindowGate: config.active must be boolean');
  const gateState = createGateState({ active: initialActive });

  const guard = typeof ctx.tools['gurad'] === 'function'
    ? ctx.tools['gurad']
    : (typeof ctx.tools['guard'] === 'function' ? ctx.tools['guard'] : null);
  if (guard === null) throw new Error('fpWindowGate: tools guard unavailable');

  const disposeGuard = guard.call(ctx.tools, (exec) => {
    try {
      if (!exec || (exec.name !== FPWG_TOOLS.stage && exec.name !== FPWG_TOOLS.final)) return undefined;
      const args = parseToolArguments(exec.arguments);
      if (!args || typeof args.windowId !== 'string' || args.windowId.length === 0) {
        return 'fpWindowGate: missing windowId';
      }
      const decision = evaluateGateEntry(gateState, args.windowId);
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      return `fpWindowGate: gate evaluation failed: ${error?.message ?? 'unknown error'}`;
    }
  });

  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  ctx.tools.register({
    name: FPWG_TOOLS.manage,
    description: 'Maintain or read the synthetic false-positive window gate state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'register-window', 'record-verdict', 'read'] },
        active: { type: 'boolean' },
        windowId: { type: 'string' },
        frames: { type: 'array', items: { type: 'string' } },
        boxes: { type: 'array', items: { type: 'string' } },
        masks: { type: 'array', items: { type: 'string' } },
        verdict: { type: 'string', enum: ['false-positive', 'pass'] },
        source: { type: 'string', enum: ['auto-filter', 'human-review'] }
      },
      required: ['action']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (!args || typeof args !== 'object') throw new Error('fpWindowGate: arguments must be an object');
      if (args.action === 'configure') {
        if (typeof args.active !== 'boolean') throw new Error('fpWindowGate: active must be boolean');
        setGateActive(gateState, args.active);
        return { active: gateState.active };
      }
      if (args.action === 'register-window') {
        const registered = registerWindow(gateState, {
          windowId: args.windowId,
          frames: args.frames,
          boxes: args.boxes,
          masks: args.masks
        });
        return { registered };
      }
      if (args.action === 'record-verdict') {
        return recordVerdict(gateState, args.windowId, args.verdict, args.source);
      }
      if (args.action === 'read') return readGateState(gateState);
      throw new Error('fpWindowGate: unknown action');
    }
  });

  ctx.tools.register({
    name: FPWG_TOOLS.stage,
    description: 'Attempt to admit a synthetic candidate window into the next processing stage.',
    parameters: {
      type: 'object',
      properties: { windowId: { type: 'string' } },
      required: ['windowId']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (!args || typeof args !== 'object') throw new Error('fpWindowGate: arguments must be an object');
      return acceptWindow(gateState, args.windowId, 'stage');
    }
  });

  ctx.tools.register({
    name: FPWG_TOOLS.final,
    description: 'Attempt to admit a synthetic candidate window into the final dataset.',
    parameters: {
      type: 'object',
      properties: { windowId: { type: 'string' } },
      required: ['windowId']
    },
    output: { schema: {}, render },
    execute: async (args) => {
      if (!args || typeof args !== 'object') throw new Error('fpWindowGate: arguments must be an object');
      return acceptWindow(gateState, args.windowId, 'dataset');
    }
  });

  ctx.effect(() => () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } catch {}
    gateState.windows.clear();
    gateState.verdicts.clear();
    gateState.advanced.clear();
    gateState.finalSet.clear();
  });

  return undefined;
}
