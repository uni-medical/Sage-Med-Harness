// LOCKED: false
export const name = 'verifier-recovery-controller';
export const inject = ['tools'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cloneState(state) {
  return {
    enabled: state.enabled,
    phase: state.phase,
    stationarity: state.stationarity,
    history: Array.isArray(state.history) ? state.history.slice() : [],
    recoveryActionId: state.recoveryActionId,
    navigationInstruction: state.navigationInstruction,
    recoveryCount: state.recoveryCount,
    loopActive: state.loopActive,
    outcode: state.outcode,
    lastEvents: Array.isArray(state.lastEvents) ? state.lastEvents.map((entry) => ({ ...entry })) : []
  };
}

function bindParameters(state, actionId, instruction) {
  let nextAction = state.recoveryActionId;
  let nextInstruction = state.navigationInstruction;
  if (actionId !== undefined && actionId !== null) {
    if (!isNonEmptyString(actionId)) return { error: 'invalid-recovery-action-id' };
    if (nextAction !== null && nextAction !== actionId) return { error: 'recovery-action-mismatch' };
    nextAction = actionId;
  }
  if (instruction !== undefined && instruction !== null) {
    if (!isNonEmptyString(instruction)) return { error: 'invalid-navigation-instruction' };
    if (nextInstruction !== null && nextInstruction !== instruction) return { error: 'navigation-instruction-mismatch' };
    nextInstruction = instruction;
  }
  state.recoveryActionId = nextAction;
  state.navigationInstruction = nextInstruction;
  return { error: null };
}

export function createControllerState(enabled = true) {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
  return {
    enabled,
    phase: 'search',
    stationarity: false,
    history: [],
    recoveryActionId: null,
    navigationInstruction: null,
    recoveryCount: 0,
    loopActive: false,
    outcode: null,
    lastEvents: []
  };
}

export function setControllerEnabled(state, enabled) {
  if (!state || typeof state !== 'object') throw new TypeError('invalid controller state');
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
  const next = cloneState(state);
  next.enabled = enabled;
  return next;
}

export function normalizeVerificationOutcome(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === 'UNCERTAIN' || text === 'REJECT' || text === 'NOT VERIFIED' || text === 'NOT_VERIFIED' || text === 'NOTVERIFIED') {
    return 'NOT VERIFIED';
  }
  if (text === 'ACCEPTED' || text === 'ACCEPT' || text === 'ACCEPTANCE' || text === 'VERIFIED') {
    return 'ACCEPTED';
  }
  return null;
}

export function reduceController(state, input) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.history)) {
    throw new TypeError('invalid controller state');
  }
  const next = cloneState(state);
  const events = [];
  if (!input || typeof input !== 'object') {
    return { state: next, applied: false, reason: 'invalid-input', events: [], missingConfig: [] };
  }
  if (!next.enabled) {
    return { state: next, applied: false, reason: 'controller-disabled', events: [], missingConfig: [] };
  }

  if (input.kind === 'begin-verification') {
    if (next.phase === 'verification') {
      return { state: next, applied: false, reason: 'already-verifying', events: [], missingConfig: [] };
    }
    if (next.phase === 'accepted' || next.phase === 'error' || next.phase === 'terminated') {
      return { state: next, applied: false, reason: 'loop-ended', events: [], missingConfig: [] };
    }
    if (input.stationarity !== true) {
      return { state: next, applied: false, reason: 'not-stationary', events: [], missingConfig: [] };
    }
    let history = next.history;
    if (input.history !== undefined) {
      if (!Array.isArray(input.history) || input.history.some((entry) => typeof entry !== 'string')) {
        return { state: next, applied: false, reason: 'invalid-navigation-history', events: [], missingConfig: [] };
      }
      history = input.history.slice();
    }
    const bound = bindParameters(next, input.actionId, input.instruction);
    if (bound.error) {
      return { state: next, applied: false, reason: bound.error, events: [], missingConfig: [] };
    }
    next.history = history;
    next.phase = 'verification';
    next.stationarity = true;
    next.outcode = null;
    next.lastEvents = [];
    return { state: next, applied: true, reason: 'verification-entered', events: [], missingConfig: [] };
  }

  if (input.kind === 'outcome') {
    if (next.phase !== 'verification') {
      return { state: next, applied: false, reason: 'not-verifying', events: [], missingConfig: [] };
    }
    const normalized = normalizeVerificationOutcome(input.outcode);
    if (normalized === null) {
      return { state: next, applied: false, reason: 'invalid-outcome', events: [], missingConfig: [] };
    }
    if (normalized === 'ACCEPTED') {
      const wasLoop = next.loopActive;
      next.phase = 'accepted';
      next.loopActive = false;
      next.outcode = 'ACCEPTED';
      if (wasLoop) {
        events.push({ type: 'recovery-loop-exit', reason: 'candidate-accepted' });
      }
      next.lastEvents = events.slice();
      return {
        state: next,
        applied: true,
        reason: wasLoop ? 'loop-exited' : 'candidate-accepted',
        events,
        missingConfig: []
      };
    }

    const bound = bindParameters(next, input.actionId, input.instruction);
    if (bound.error) {
      return { state: next, applied: false, reason: bound.error, events: [], missingConfig: [] };
    }
    const missing = [];
    if (!isNonEmptyString(next.recoveryActionId)) missing.push('recoveryActionId');
    if (!isNonEmptyString(next.navigationInstruction)) missing.push('navigationInstruction');
    if (missing.length > 0) {
      return { state: next, applied: false, reason: 'missing-recovery-config', events: [], missingConfig: missing };
    }
    const before = next.history.length;
    next.history = [];
    next.phase = 'search';
    next.loopActive = true;
    next.recoveryCount += 1;
    next.outcode = 'NOT VERIFIED';
    events.push({ type: 'recovery-action', actionId: next.recoveryActionId, recoveryIndex: next.recoveryCount });
    events.push({ type: 'history-clear', previousEntryCount: before });
    events.push({ type: 'navigation-restart', instruction: next.navigationInstruction, recoveryIndex: next.recoveryCount });
    next.lastEvents = events.slice();
    return { state: next, applied: true, reason: 'recovery-cycle', events, missingConfig: [] };
  }

  if (input.kind === 'non-recoverable-error') {
    if (next.phase === 'accepted' || next.phase === 'error' || next.phase === 'terminated') {
      return { state: next, applied: false, reason: 'loop-ended', events: [], missingConfig: [] };
    }
    const wasLoop = next.loopActive;
    next.phase = 'error';
    next.loopActive = false;
    next.outcode = null;
    if (wasLoop) {
      events.push({ type: 'recovery-loop-exit', reason: 'non-recoverable-error' });
    }
    next.lastEvents = events.slice();
    return {
      state: next,
      applied: true,
      reason: wasLoop ? 'loop-exited' : 'non-recoverable-error',
      events,
      missingConfig: []
    };
  }

  if (input.kind === 'mission-terminated') {
    if (next.phase === 'accepted' || next.phase === 'error' || next.phase === 'terminated') {
      return { state: next, applied: false, reason: 'loop-ended', events: [], missingConfig: [] };
    }
    const wasLoop = next.loopActive;
    next.phase = 'terminated';
    next.loopActive = false;
    next.outcode = null;
    if (wasLoop) {
      events.push({ type: 'recovery-loop-exit', reason: 'mission-terminated' });
    }
    next.lastEvents = events.slice();
    return {
      state: next,
      applied: true,
      reason: wasLoop ? 'loop-exited' : 'mission-terminated',
      events,
      missingConfig: []
    };
  }

  return { state: next, applied: false, reason: 'unknown-signal', events: [], missingConfig: [] };
}

export function requestMotionCommand(state, command) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.history)) {
    throw new TypeError('invalid controller state');
  }
  const next = cloneState(state);
  if (!isNonEmptyString(command)) {
    return { issued: false, suppressed: false, reason: 'invalid-command', command: null, state: next };
  }
  if (!next.enabled) {
    return { issued: true, suppressed: false, reason: 'controller-disabled', command, state: next };
  }
  if (next.phase === 'verification') {
    return { issued: false, suppressed: true, reason: 'stationary-verification', command, state: next };
  }
  if (next.phase !== 'search') {
    return { issued: true, suppressed: false, reason: 'loop-ended', command, state: next };
  }
  next.history.push(command);
  next.stationarity = false;
  return { issued: true, suppressed: false, reason: 'motion-issued', command, state: next };
}

function toControllerInput(args) {
  if (!args || typeof args !== 'object') return null;
  if (args.signal === 'begin-verification') {
    return {
      kind: 'begin-verification',
      stationarity: args.stationarity,
      history: args.navigationHistory,
      actionId: args.recoveryActionId,
      instruction: args.navigationInstruction
    };
  }
  if (args.signal === 'outcome') {
    return {
      kind: 'outcome',
      outcode: args.outcode,
      actionId: args.recoveryActionId,
      instruction: args.navigationInstruction
    };
  }
  if (args.signal === 'non-recoverable-error') return { kind: 'non-recoverable-error' };
  if (args.signal === 'mission-terminated') return { kind: 'mission-terminated' };
  return null;
}

function resolveStateKey(exec, args) {
  const sessionId = exec?.agent?.session?.id;
  if (typeof sessionId === 'string' && sessionId.length > 0) return 'session:' + sessionId;
  const scope = args?.scope;
  if (typeof scope === 'string' && scope.trim().length > 0) return 'isolated:' + scope;
  return 'isolated:default';
}

export function apply(ctx, config = {}) {
  const rawEnabled = config?.enabled;
  if (rawEnabled !== undefined && typeof rawEnabled !== 'boolean') {
    throw new TypeError('config.enabled must be boolean');
  }
  const defaultEnabled = rawEnabled ?? true;
  const states = new Map();

  const getState = (key) => {
    let state = states.get(key);
    if (!state) {
      state = createControllerState(defaultEnabled);
      states.set(key, state);
    }
    return state;
  };
  const storeState = (key, state) => {
    states.set(key, state);
  };
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  ctx.effect(() => () => {
    states.clear();
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'verifierRecovery/input') return;
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const input = toControllerInput(event.data);
    if (!input) return;
    const key = 'session:' + sessionId;
    const out = reduceController(getState(key), input);
    storeState(key, out.state);
  }, { global: true });

  ctx.tools.register({
    name: 'verifierRecoverySignal',
    description: 'Feed a verification begin, verification outcome, non-recoverable error, or mission termination signal to the recovery controller.',
    parameters: {
      type: 'object',
      properties: {
        signal: {
          type: 'string',
          enum: ['begin-verification', 'outcome', 'non-recoverable-error', 'mission-terminated']
        },
        outcode: { type: 'string' },
        stationarity: { type: 'boolean' },
        recoveryActionId: { type: 'string' },
        navigationInstruction: { type: 'string' },
        navigationHistory: { type: 'array', items: { type: 'string' } },
        scope: { type: 'string' }
      },
      required: ['signal']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      const key = resolveStateKey(exec, args);
      const input = toControllerInput(args);
      if (!input) {
        return { applied: false, reason: 'unknown-signal', events: [], missingConfig: [], state: getState(key) };
      }
      const out = reduceController(getState(key), input);
      storeState(key, out.state);
      return out;
    }
  });

  ctx.tools.register({
    name: 'verifierRecoveryCommand',
    description: 'Request an abstract motion command; the controller suppresses it during an enabled verification window.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        scope: { type: 'string' }
      },
      required: ['command']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      const key = resolveStateKey(exec, args);
      const out = requestMotionCommand(getState(key), args.command);
      storeState(key, out.state);
      return out;
    }
  });

  ctx.tools.register({
    name: 'verifierRecoveryStatus',
    description: 'Read the current verifier recovery controller state for this session or isolated scope.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string' }
      }
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      const key = resolveStateKey(exec, args);
      return { state: getState(key) };
    }
  });

  ctx.tools.register({
    name: 'verifierRecoveryEnabled',
    description: 'Explicitly enable or disable the recovery controller for this session or isolated scope.',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        scope: { type: 'string' }
      },
      required: ['enabled']
    },
    output: { schema: {}, render },
    execute: async (args, exec) => {
      if (typeof args.enabled !== 'boolean') throw new TypeError('enabled must be boolean');
      const key = resolveStateKey(exec, args);
      const next = setControllerEnabled(getState(key), args.enabled);
      storeState(key, next);
      return { enabled: next.enabled, state: next };
    }
  });
}
