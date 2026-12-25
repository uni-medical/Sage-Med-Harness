// LOCKED: false
export const name = 'hc-reccomendation-confirm-gate';
export const inject = [];
export const CONFIRM_QUESTION = 'Have we gathered enough context to move to a recommendation?';

export function createGateState() {
  return { stage: 'context-gathering', confirmed: false, confirmRequested: false };
}

function assertGateState(state) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('gate state must be an object');
  }
  if (state.stage !== 'context-gathering' && state.stage !== 'recommendation') {
    throw new TypeError('invalid gate stage');
  }
  if (typeof state.confirmed !== 'boolean') {
    throw new TypeError('gate confirmed must be boolean');
  }
  if (typeof state.confirmRequested !== 'boolean') {
    throw new TypeError('gate confirmRequested must be boolean');
  }
}

export function applyGateInput(state, input, options = {}) {
  assertGateState(state);
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('gate input must be an object');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('gate options must be an object');
  }
  const gateEnabled = options.gateEnabled === undefined ? true : options.gateEnabled;
  if (typeof gateEnabled !== 'boolean') {
    throw new TypeError('gateEnabled must be boolean');
  }
  const next = { ...state };
  if (input.kind === 'user-confirm') {
    if (typeof input.confirmed !== 'boolean') {
      throw new TypeError('confirmed must be boolean');
    }
    if (next.stage === 'recommendation') {
      return { state: next, outcome: { ok: true, action: 'confirmation-after-transition', confirmed: next.confirmed } };
    }
    next.confirmed = input.confirmed;
    return { state: next, outcome: { ok: true, action: input.confirmed ? 'confirmation-recorded' : 'confirmation-set-false', confirmed: next.confirmed } };
  }
  if (input.kind === 'decision') {
    if (next.stage === 'recommendation') {
      return { state: next, outcome: { allowed: true, action: 'already-in-recommendation', stage: next.stage, confirmRequest: null } };
    }
    if (!gateEnabled) {
      next.stage = 'recommendation';
      return { state: next, outcome: { allowed: true, action: 'direct-transition', stage: next.stage, confirmRequest: null } };
    }
    if (next.confirmed === true) {
      next.stage = 'recommendation';
      return { state: next, outcome: { allowed: true, action: 'transition', stage: next.stage, confirmRequest: null } };
    }
    next.confirmRequested = true;
    return { state: next, outcome: { allowed: false, action: 'confirm-request', stage: next.stage, confirmRequest: { question: CONFIRM_QUESTION } } };
  }
  throw new TypeError('unknown gate input kind');
}

export function gateInputFromEvent(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    return null;
  }
  const data = event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : null;
  const raw = data !== null && data.hcRecommendationConfirmGate !== null && typeof data.hcRecommendationConfirmGate === 'object'
    ? data.hcRecommendationConfirmGate
    : event.hcRecommendationConfirmGate;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  if (raw.kind !== 'user-confirm' || typeof raw.confirmed !== 'boolean') {
    return null;
  }
  return { kind: 'user-confirm', confirmed: raw.confirmed };
}

export function apply(ctx, config = {}) {
  const gateEnabled = config?.gateEnabled ?? true;
  if (typeof gateEnabled !== 'boolean') {
    throw new TypeError('gateEnabled must be boolean');
  }
  const states = new Map();
  const getState = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    const existing = states.get(sessionId);
    return existing === undefined ? createGateState() : { ...existing };
  };
  const run = (sessionId, input) => {
    const result = applyGateInput(getState(sessionId), input, { gateEnabled });
    states.set(sessionId, result.state);
    return result.outcome;
  };
  ctx.provide('hcRecommendationConfirmGate', {
    evaluate(sessionId) {
      return run(sessionId, { kind: 'decision' });
    },
    record(sessionId, input) {
      return run(sessionId, input);
    },
    inspect(sessionId) {
      return getState(sessionId);
    },
    reset(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      states.delete(sessionId);
    }
  });
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    const input = gateInputFromEvent(event);
    if (input === null) {
      return;
    }
    run(sessionId, input);
  }, { global: true });
  ctx.effect(() => () => {
    states.clear();
  });
  return;
}
