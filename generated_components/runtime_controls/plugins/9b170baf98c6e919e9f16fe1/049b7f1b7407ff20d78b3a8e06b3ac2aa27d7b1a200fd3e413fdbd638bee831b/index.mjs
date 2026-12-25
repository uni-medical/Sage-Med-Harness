// LOCKED: false
export const name = 'medguards-localize-gate-on-detection';
export const inject = ['tools'];

export function createGateState(gateEnabled = true) {
  if (typeof gateEnabled !== 'boolean') {
    throw new TypeError('gateEnabled must be a boolean');
  }
  return { gateEnabled, d: null, pending: false, initCount: 0, lastGateSignal: 0, lastReason: 'not-evaluated' };
}

function assertBinaryD(d) {
  if (d !== 0 && d !== 1) {
    throw new RangeError('d must be binary 0 or 1');
  }
}

export function evaluateLocalizationGate(d, gateEnabled) {
  assertBinaryD(d);
  if (typeof gateEnabled !== 'boolean') {
    throw new TypeError('gateEnabled must be a boolean');
  }
  if (!gateEnabled) {
    return { allowed: true, initializeLocalization: true, gateSignal: 1, reason: 'gate-disabled-allow' };
  }
  if (d === 1) {
    return { allowed: true, initializeLocalization: true, gateSignal: 1, reason: 'd-equals-1' };
  }
  return { allowed: false, initializeLocalization: false, gateSignal: 0, reason: 'd-equals-0' };
}

export function recordDetection(state, d) {
  assertBinaryD(d);
  return { ...state, d, pending: true, lastGateSignal: 0, lastReason: 'd-recorded' };
}

export function setGateEnabled(state, gateEnabled) {
  if (typeof gateEnabled !== 'boolean') {
    throw new TypeError('gateEnabled must be a boolean');
  }
  return { ...state, gateEnabled };
}

export function attemptLocalization(state) {
  if (!state || !state.pending || (state.d !== 0 && state.d !== 1)) {
    return {
      state,
      allowed: false,
      initialized: false,
      gateSignal: 0,
      reason: state && state.pending ? 'missing-d' : 'no-pending-detection'
    };
  }
  const decision = evaluateLocalizationGate(state.d, state.gateEnabled);
  const initialized = decision.initializeLocalization;
  const nextState = {
    ...state,
    pending: false,
    initCount: state.initCount + (initialized ? 1 : 0),
    lastGateSignal: decision.gateSignal,
    lastReason: decision.reason
  };
  return {
    state: nextState,
    allowed: decision.allowed,
    initialized,
    gateSignal: decision.gateSignal,
    reason: decision.reason
  };
}

export function apply(ctx, config = {}) {
  const defaultEnabled = config?.gateEnabled ?? true;
  if (typeof defaultEnabled !== 'boolean') {
    throw new TypeError('medguards-localize-gate-on-detection: config.gateEnabled must be a boolean');
  }
  const states = new Map();

  function resolveScope(args, exec) {
    const sessionId = exec?.agent?.session?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      return { key: 'session:' + sessionId, scopeId: sessionId };
    }
    if (typeof args.scopeId === 'string' && args.scopeId.length > 0) {
      return { key: 'local:' + args.scopeId, scopeId: args.scopeId };
    }
    if (args.scopeId !== undefined) {
      throw new TypeError('scopeId must be a non-empty string');
    }
    return { key: 'local:__default__', scopeId: '__default__' };
  }

  function loadState(key) {
    const found = states.get(key);
    return found === undefined ? createGateState(defaultEnabled) : found;
  }

  function snapshot(scopeId, state) {
    return {
      scopeId,
      gateEnabled: state.gateEnabled,
      d: state.d,
      pending: state.pending,
      initCount: state.initCount,
      lastGateSignal: state.lastGateSignal,
      lastReason: state.lastReason
    };
  }

  ctx.tools.register({
    name,
    description: '错误定位入口门控：读取检测阶段产出的合成 d；门控启用时仅 d=1 放行并初始化定位一次，d=0 跳过；门控停用时不再由 d=0 阻止。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['report-detection', 'enter-localization', 'set-gate-enabled', 'status', 'clear'],
          description: '操作类型'
        },
        scopeId: {
          type: 'string',
          description: '无会话裸调时用于隔离的本地状态域标识'
        },
        d: {
          type: 'integer',
          enum: [0, 1],
          description: '检测阶段已经产出的合成检测状态 d'
        },
        gateEnabled: {
          type: 'boolean',
          description: '门控启停状态'
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args ?? {};
      const action = input.action;
      if (typeof action !== 'string') {
        throw new TypeError('action must be a string');
      }
      if (!['report-detection', 'enter-localization', 'set-gate-enabled', 'status', 'clear'].includes(action)) {
        throw new RangeError('unsupported action: ' + action);
      }
      const scope = resolveScope(input, exec);
      const key = scope.key;
      const scopeId = scope.scopeId;

      if (action === 'report-detection') {
        if (input.d === undefined) {
          throw new TypeError('d is required for report-detection');
        }
        const next = recordDetection(loadState(key), input.d);
        states.set(key, next);
        return { action, ...snapshot(scopeId, next), accepted: true };
      }

      if (action === 'enter-localization') {
        const existing = states.get(key);
        const base = existing === undefined ? createGateState(defaultEnabled) : existing;
        const out = attemptLocalization(base);
        if (existing !== undefined) {
          states.set(key, out.state);
        }
        return {
          action,
          ...snapshot(scopeId, out.state),
          allowed: out.allowed,
          initialized: out.initialized,
          gateSignal: out.gateSignal,
          reason: out.reason
        };
      }

      if (action === 'set-gate-enabled') {
        if (input.gateEnabled === undefined) {
          throw new TypeError('gateEnabled is required for set-gate-enabled');
        }
        const next = setGateEnabled(loadState(key), input.gateEnabled);
        states.set(key, next);
        return { action, ...snapshot(scopeId, next), accepted: true };
      }

      if (action === 'status') {
        return { action, ...snapshot(scopeId, loadState(key)) };
      }

      states.delete(key);
      return { action, scopeId, cleared: true };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') {
      return;
    }
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    const key = 'session:' + sessionId;
    const current = states.get(key);
    if (current === undefined || !current.pending) {
      return;
    }
    const out = attemptLocalization(current);
    states.set(key, out.state);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
