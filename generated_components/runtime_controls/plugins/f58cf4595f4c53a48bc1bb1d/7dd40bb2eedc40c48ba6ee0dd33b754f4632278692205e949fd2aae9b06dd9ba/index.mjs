// LOCKED: false
export const name = 'bounded-retry-loop-control';
export const inject = ['tools'];
export const DEFAULT_MAX_RETRIES = 3;
const RETRY_EVENT = 'bounded-retry-loop-control/retry-control-signal';
const NO_SESSION_KEY = 'bounded-retry-loop-control:no-session';
export function validateMaxRetries(value) {
  if (value === undefined || value === null) {
    return { ok: true, value: DEFAULT_MAX_RETRIES };
  }
  if (!Number.isInteger(value) || value < 0 || value > DEFAULT_MAX_RETRIES) {
    return { ok: false, error: 'maxRetries must be an integer from 0 to 3' };
  }
  return { ok: true, value };
}
function readLoopState(currentState) {
  if (!currentState || typeof currentState !== 'object') {
    return { retryCount: 0, passed: false };
  }
  const retryCount = Number.isInteger(currentState.retryCount) && currentState.retryCount >= 0
    ? currentState.retryCount
    : 0;
  return { retryCount, passed: currentState.passed === true };
}
export function applyBoundedRetry(currentState, gateEvent, control = {}) {
  const state = readLoopState(currentState);
  const limitCheck = validateMaxRetries(control?.maxRetries);
  if (!limitCheck.ok) {
    return {
      accepted: false,
      action: 'no-control-signal',
      reason: 'invalid-limit',
      nextState: null,
      retryCount: state.retryCount,
      limit: null
    };
  }
  const limit = limitCheck.value;
  if (typeof control?.isEnabled !== 'boolean') {
    return {
      accepted: false,
      action: 'no-control-signal',
      reason: 'invalid-switch',
      nextState: null,
      retryCount: state.retryCount,
      limit
    };
  }
  if (!control.isEnabled) {
    return {
      accepted: false,
      action: 'no-control-signal',
      reason: 'disabled',
      nextState: null,
      retryCount: state.retryCount,
      limit
    };
  }
  const loopId = gateEvent?.loopId;
  if (typeof loopId !== 'string' || loopId.trim().length === 0) {
    return {
      accepted: false,
      action: 'no-control-signal',
      reason: 'missing-loop-id',
      nextState: null,
      retryCount: state.retryCount,
      limit
    };
  }
  const gateResult = gateEvent?.gateResult;
  if (gateResult !== 'pass' && gateResult !== 'fail') {
    return {
      accepted: false,
      action: 'no-control-signal',
      reason: 'invalid-gate-result',
      nextState: null,
      retryCount: state.retryCount,
      limit
    };
  }
  if (state.passed) {
    return {
      accepted: true,
      action: 'no-control-signal',
      reason: 'loop-passed',
      nextState: { retryCount: state.retryCount, passed: true },
      retryCount: state.retryCount,
      limit
    };
  }
  if (gateResult === 'pass') {
    return {
      accepted: true,
      action: 'no-control-signal',
      reason: 'passed',
      nextState: { retryCount: state.retryCount, passed: true },
      retryCount: state.retryCount,
      limit
    };
  }
  if (state.retryCount >= limit) {
    return {
      accepted: true,
      action: 'no-control-signal',
      reason: 'limit-reached',
      nextState: { retryCount: state.retryCount, passed: false },
      retryCount: state.retryCount,
      limit
    };
  }
  const retryCount = state.retryCount + 1;
  return {
    accepted: true,
    action: 'retry-control-signal',
    reason: 'retry',
    nextState: { retryCount, passed: false },
    retryCount,
    limit,
    signal: { loopId, retryCount, limit }
  };
}
export function apply(ctx, config = {}) {
  const limitCheck = validateMaxRetries(config?.maxRetries);
  if (!limitCheck.ok) {
    throw new Error('bounded-retry-loop-control: ' + limitCheck.error);
  }
  const maxRetries = limitCheck.value;
  let isEnabled = true;
  if (config?.isEnabled !== undefined) {
    if (typeof config.isEnabled !== 'boolean') {
      throw new Error('bounded-retry-loop-control: isEnabled must be a boolean');
    }
    isEnabled = config.isEnabled;
  }
  const loopsByScope = new Map();
  function getLoopState(scopeId, loopId) {
    const bucket = loopsByScope.get(scopeId);
    return bucket ? bucket.get(loopId) ?? null : null;
  }
  function saveLoopState(scopeId, loopId, state) {
    let bucket = loopsByScope.get(scopeId);
    if (!bucket) {
      bucket = new Map();
      loopsByScope.set(scopeId, bucket);
    }
    bucket.set(loopId, state);
  }
  function handleGateResult(scopeId, gateEvent) {
    const loopId = gateEvent && typeof gateEvent === 'object' ? gateEvent.loopId : undefined;
    const hasLoopId = typeof loopId === 'string' && loopId.trim().length > 0;
    const prior = hasLoopId ? getLoopState(scopeId, loopId) : null;
    const decision = applyBoundedRetry(prior, gateEvent, { isEnabled, maxRetries });
    if (hasLoopId && decision.nextState) {
      saveLoopState(scopeId, loopId, decision.nextState);
    }
    let signal = null;
    if (decision.action === 'retry-control-signal' && decision.signal) {
      signal = {
        loopId: decision.signal.loopId,
        retryCount: decision.signal.retryCount,
        limit: decision.signal.limit,
        scopeId,
        signalId: globalThis.crypto.randomUUID()
      };
      ctx.emit(RETRY_EVENT, signal);
    }
    const output = {
      accepted: decision.accepted,
      action: decision.action,
      reason: decision.reason,
      retryCount: decision.retryCount,
      limit: decision.limit
    };
    if (signal) {
      output.signal = signal;
    }
    return output;
  }
  ctx.tools.register({
    name: 'bounded-retry-loop-control-set-enabled',
    description: 'Enable or disable the bounded retry loop controller globally.',
    parameters: {
      type: 'object',
      properties: {
        isEnabled: {
          type: 'boolean',
          description: 'Whether the controller may issue retry control signals.'
        }
      },
      required: ['isEnabled']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (!args || typeof args !== 'object') {
        throw new Error('arguments must be a JSON object');
      }
      if (typeof args.isEnabled !== 'boolean') {
        throw new Error('isEnabled must be a boolean');
      }
      const previous = isEnabled;
      isEnabled = args.isEnabled;
      return { isEnabled, previous };
    }
  });
  ctx.tools.register({
    name: 'bounded-retry-loop-control-gate-event',
    description: 'Pass an abstract gate result event to the bounded retry controller.',
    parameters: {
      type: 'object',
      properties: {
        loopId: {
          type: 'string',
          description: 'Identifier of the retry loop.'
        },
        gateResult: {
          type: 'string',
          enum: ['pass', 'fail'],
          description: 'Abstract gate outcome.'
        }
      },
      required: ['loopId', 'gateResult']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object') {
        throw new Error('arguments must be a JSON object');
      }
      if (typeof args.loopId !== 'string' || args.loopId.trim().length === 0) {
        throw new Error('loopId must be a non-empty string');
      }
      if (args.gateResult !== 'pass' && args.gateResult !== 'fail') {
        throw new Error('gateResult must be pass or fail');
      }
      const sessionId = exec?.agent?.session?.id;
      const scopeId = typeof sessionId === 'string' && sessionId.length > 0
        ? sessionId
        : NO_SESSION_KEY;
      return handleGateResult(scopeId, {
        loopId: args.loopId,
        gateResult: args.gateResult
      });
    }
  });
  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) {
      return;
    }
    if (event && typeof event === 'object' && event.type === 'session/end') {
      loopsByScope.delete(session.id);
      return;
    }
    if (!event || typeof event !== 'object') {
      return;
    }
    if (event.type === 'bounded-retry-loop-control/gate-event') {
      handleGateResult(session.id, event);
      return;
    }
    const wrapped = event.boundedRetryGate;
    if (wrapped && typeof wrapped === 'object') {
      handleGateResult(session.id, wrapped);
    }
  }, { global: true });
  ctx.effect(() => () => {
    loopsByScope.clear();
  });
}