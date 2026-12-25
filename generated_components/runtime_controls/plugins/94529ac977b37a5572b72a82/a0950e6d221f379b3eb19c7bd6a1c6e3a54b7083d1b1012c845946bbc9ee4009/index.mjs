// LOCKED: false
export const name = 'early-stop-on-success';
export const inject = [];
export const SERVICE_NAME = 'earlyStopOnSuccessController';
export const TRANSITION_EVENT = 'earlyStopOnSuccess/training-transition';
export const MAX_TRIALS = 2;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

export function createInitialState(options = {}) {
  return { earlyStopEnabled: options?.earlyStopEnabled !== false, queue: [], variants: new Map() };
}

function reject(state, reason, extra = {}) {
  return { state, result: { accepted: false, schedule: null, reason, ...extra } };
}

function cloneState(state) {
  return { earlyStopEnabled: state.earlyStopEnabled, queue: state.queue.slice(), variants: new Map(state.variants) };
}

function cloneVariant(variant) {
  return { ...variant, active: variant.active ? { ...variant.active } : null };
}

function findActiveVariant(state, trialSessionId) {
  for (const [variantId, variant] of state.variants) {
    if (variant.active && variant.active.sessionId === trialSessionId) return { variantId, variant };
  }
  return null;
}

function resolveTrial(state, variantId, variant) {
  const active = variant.active;
  const remainingAfter = Math.max(0, MAX_TRIALS - variant.used);
  let schedule;
  let reason;
  let transition = null;
  if (active.validationSuccess === true && state.earlyStopEnabled) {
    variant.status = 'stopped';
    variant.remaining = 0;
    variant.active = null;
    schedule = 'cancel';
    reason = 'early-stop-on-success';
    const nextRunId = state.queue.length > 0 ? state.queue.shift() : null;
    transition = { type: 'training-transition', variantId, trialSessionId: active.sessionId, reason, nextRunId };
  } else if (remainingAfter > 0) {
    variant.status = 'active';
    variant.remaining = remainingAfter;
    variant.active = null;
    schedule = 'next';
    reason = active.validationSuccess === true ? 'success-but-disabled' : 'trial-failed-next-trial';
  } else {
    variant.status = 'exhausted';
    variant.remaining = 0;
    variant.active = null;
    schedule = 'cancel';
    reason = 'trial-limit-reached';
  }
  return { accepted: true, pending: false, schedule, reason, variantId, trialSessionId: active.sessionId, remaining: variant.remaining, status: variant.status, transition };
}

export function reduceTrainingState(state, action) {
  if (!action || typeof action !== 'object') return reject(state, 'invalid-action');
  if (action.type === 'begin-trial') {
    const variantId = action.variantId;
    const trialSessionId = action.trialSessionId;
    if (!isNonEmptyString(variantId)) return reject(state, 'invalid-variant-id');
    if (!isNonEmptyString(trialSessionId)) return reject(state, 'invalid-trial-session-id');
    if (findActiveVariant(state, trialSessionId)) return reject(state, 'trial-session-already-active', { schedule: 'cancel' });
    const existing = state.variants.get(variantId);
    if (existing && existing.status !== 'active') return reject(state, 'variant-' + existing.status, { schedule: 'cancel' });
    if (existing && existing.active) return reject(state, 'trial-already-active', { schedule: 'cancel' });
    if (existing && existing.used >= MAX_TRIALS) return reject(state, 'trial-limit-reached', { schedule: 'cancel' });
    const nextState = cloneState(state);
    const variant = existing ? cloneVariant(existing) : { variantId, used: 0, remaining: MAX_TRIALS, status: 'active', active: null };
    variant.used += 1;
    variant.remaining = Math.max(0, MAX_TRIALS - variant.used);
    variant.status = 'active';
    variant.active = { sessionId: trialSessionId, trialNumber: variant.used, ended: false, validationSuccess: null };
    nextState.variants.set(variantId, variant);
    return { state: nextState, result: { accepted: true, pending: false, schedule: 'next', reason: 'trial-started', variantId, trialSessionId, trialNumber: variant.used, remaining: variant.remaining } };
  }
  if (action.type === 'validation-outcome') {
    const variantId = action.variantId;
    const trialSessionId = action.trialSessionId;
    const success = action.success;
    if (!isNonEmptyString(variantId)) return reject(state, 'invalid-variant-id');
    if (!isNonEmptyString(trialSessionId)) return reject(state, 'invalid-trial-session-id');
    if (typeof success !== 'boolean') return reject(state, 'invalid-validation-outcome');
    const existing = state.variants.get(variantId);
    if (!existing) return reject(state, 'unknown-variant');
    if (!existing.active || existing.active.sessionId !== trialSessionId) return reject(state, 'trial-session-not-matching', { schedule: 'cancel' });
    if (existing.active.validationSuccess !== null) return reject(state, 'validation-already-reported', { schedule: 'cancel' });
    const nextState = cloneState(state);
    const variant = cloneVariant(existing);
    variant.active.validationSuccess = success;
    if (!variant.active.ended) {
      nextState.variants.set(variantId, variant);
      return { state: nextState, result: { accepted: true, pending: true, schedule: null, reason: 'awaiting-trial-end', variantId, trialSessionId } };
    }
    const result = resolveTrial(nextState, variantId, variant);
    nextState.variants.set(variantId, variant);
    return { state: nextState, result };
  }
  if (action.type === 'trial-ended') {
    const trialSessionId = action.trialSessionId;
    if (!isNonEmptyString(trialSessionId)) return reject(state, 'invalid-trial-session-id');
    const found = findActiveVariant(state, trialSessionId);
    if (!found) return reject(state, 'unknown-trial-session');
    if (found.variant.active.ended) return reject(state, 'trial-already-ended');
    const nextState = cloneState(state);
    const variant = cloneVariant(found.variant);
    variant.active.ended = true;
    if (variant.active.validationSuccess === null) {
      nextState.variants.set(found.variantId, variant);
      return { state: nextState, result: { accepted: true, pending: true, schedule: null, reason: 'awaiting-validation', variantId: found.variantId, trialSessionId } };
    }
    const result = resolveTrial(nextState, found.variantId, variant);
    nextState.variants.set(found.variantId, variant);
    return { state: nextState, result };
  }
  if (action.type === 'add-next-run') {
    if (!isNonEmptyString(action.runId)) return reject(state, 'invalid-run-id');
    const nextState = cloneState(state);
    nextState.queue.push(action.runId);
    return { state: nextState, result: { accepted: true, schedule: null, reason: 'run-added', queueLength: nextState.queue.length } };
  }
  if (action.type === 'set-enabled') {
    if (typeof action.earlyStopEnabled !== 'boolean') return reject(state, 'invalid-early-stop-enabled');
    const nextState = cloneState(state);
    nextState.earlyStopEnabled = action.earlyStopEnabled;
    return { state: nextState, result: { accepted: true, schedule: null, reason: 'enable-flag-set', earlyStopEnabled: nextState.earlyStopEnabled } };
  }
  return reject(state, 'unknown-action');
}

export function apply(ctx, config = {}) {
  let state = createInitialState({ earlyStopEnabled: config?.enableEarlyStop !== false });
  const commit = (action) => {
    const reduced = reduceTrainingState(state, action);
    state = reduced.state;
    if (reduced.result && reduced.result.transition) ctx.emit(TRANSITION_EVENT, reduced.result.transition);
    return reduced.result;
  };
  const service = {
    startTrial(args) { return commit({ type: 'begin-trial', variantId: args?.variantId, trialSessionId: args?.trialSessionId }); },
    reportValidation(args) { return commit({ type: 'validation-outcome', variantId: args?.variantId, trialSessionId: args?.trialSessionId, success: args?.success }); },
    reportTrialResult(args) {
      const validation = commit({ type: 'validation-outcome', variantId: args?.variantId, trialSessionId: args?.trialSessionId, success: args?.success });
      if (!validation.accepted || validation.pending !== true) return validation;
      return commit({ type: 'trial-ended', trialSessionId: args?.trialSessionId });
    },
    queueNextRun(runId) { return commit({ type: 'add-next-run', runId }); },
    setEnabled(earlyStopEnabled) { return commit({ type: 'set-enabled', earlyStopEnabled }); },
    isEnabled() { return state.earlyStopEnabled; },
    getVariantState(variantId) {
      if (!isNonEmptyString(variantId)) return null;
      const variant = state.variants.get(variantId);
      return variant ? { ...variant, active: variant.active ? { ...variant.active } : null } : null;
    }
  };
  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    if (typeof session.id !== 'string' || session.id.length === 0) return;
    commit({ type: 'trial-ended', trialSessionId: session.id });
  }, { global: true });
  ctx.provide(SERVICE_NAME, service);
}