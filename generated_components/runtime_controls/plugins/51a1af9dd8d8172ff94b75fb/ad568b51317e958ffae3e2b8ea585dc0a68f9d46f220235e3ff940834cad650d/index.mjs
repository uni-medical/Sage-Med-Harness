// LOCKED: false
export const name = 'med-verifier-retry-loop-control';
export const inject = ['tools'];

export const MAX_ITERATIONS = 3;
export const DIFF_EVENT_TYPE = 'med-verifier-retry/verifier-diff';
export const PASE_EVENT_TYPE = 'med-verifier-retry/verifier-pass';

function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function hasErrorFeedback(feedback) {
  if (typeof feedback === 'string') {
    return feedback.trim().length > 0;
  }
  if (feedback !== null && typeof feedback === 'object') {
    if (Array.isArray(feedback)) {
      return feedback.length > 0;
    }
    return Object.keys(feedback).length > 0;
  }
  return false;
}

function isValidLoopState(state) {
  if (state === null || typeof state !== 'object') return false;
  const statusOk = state.status === 'pending' || state.status === 'accepted';
  const verifierOk = state.verifierStatus === 'pending' || state.verifierStatus === 'pass' || state.verifierStatus === 'diff' || state.verifierStatus === 'disabled';
  return typeof state.sessionId === 'string' && state.sessionId.length > 0 &&
    typeof state.loopId === 'string' && state.loopId.length > 0 &&
    typeof state.enabled === 'boolean' &&
    isInteger(state.iteration) && state.iteration >= 0 && state.iteration <= MAX_ITERATIONS &&
    statusOk && verifierOk &&
    typeof state.accepted === 'boolean' &&
    (state.acceptReason === null || typeof state.acceptReason === 'string') &&
    (state.acceptedVersion === null || (isInteger(state.acceptedVersion) && state.acceptedVersion >= 0)) &&
    !(state.enabled === false && state.accepted === false);
}

export function createLoopState(input = {}) {
  const { sessionId, loopId, enabled } = input ?? {};
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string');
  }
  if (typeof loopId !== 'string' || loopId.length === 0) {
    throw new TypeError('loopId must be a non-empty string');
  }
  if (typeof enabled !== 'boolean') {
    throw new TypeError('enabled must be a boolean');
  }
  return {
    sessionId,
    loopId,
    enabled,
    iteration: 0,
    status: enabled ? 'pending' : 'accepted',
    accepted: !enabled,
    acceptReason: enabled ? null : 'disabled',
    verifierStatus: enabled ? 'pending' : 'disabled',
    acceptedVersion: enabled ? null : 0,
    lastFeedback: null
  };
}

export function applyVerifierResult(state, result) {
  if (!isValidLoopState(state)) {
    return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-loop-state', state: null };
  }
  const type = result?.type;
  if (type !== 'diff' && type !== 'pass') {
    return { ok: false, action: 'invalid', regenerate: false, accepted: state.accepted, iteration: state.iteration, reason: 'invalid-verifier-event', state };
  }
  if (state.accepted) {
    return { ok: true, action: 'accept', regenerate: false, accepted: true, iteration: state.iteration, reason: state.acceptReason ?? 'accepted', state };
  }
  if (type === 'pass') {
    const next = { ...state, status: 'accepted', accepted: true, acceptReason: 'verified', verifierStatus: 'pass', acceptedVersion: state.iteration };
    return { ok: true, action: 'accept', regenerate: false, accepted: true, iteration: next.iteration, reason: 'verified', state: next };
  }
  const feedback = result?.feedback;
  if (!hasErrorFeedback(feedback)) {
    return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: state.iteration, reason: 'missing-error-feedback', state };
  }
  if (state.iteration >= MAX_ITERATIONS) {
    const next = { ...state, status: 'accepted', accepted: true, acceptReason: 'max-iterations', verifierStatus: 'diff', acceptedVersion: state.iteration, lastFeedback: feedback };
    return { ok: true, action: 'accept', regenerate: false, accepted: true, iteration: state.iteration, reason: 'max-iterations', state: next };
  }
  const nextCount = state.iteration + 1;
  const reachedLimit = nextCount >= MAX_ITERATIONS;
  const next = {
    ...state,
    iteration: nextCount,
    status: reachedLimit ? 'accepted' : state.status,
    accepted: reachedLimit ? true : false,
    acceptReason: reachedLimit ? 'max-iterations' : null,
    verifierStatus: 'diff',
    acceptedVersion: reachedLimit ? nextCount : state.acceptedVersion,
    lastFeedback: feedback
  };
  return {
    ok: true,
    action: 'regenerate',
    regenerate: true,
    accepted: next.accepted,
    iteration: nextCount,
    reason: reachedLimit ? 'max-iterations' : 'verifier-error-feedback',
    state: next
  };
}

export function parseSessionEvent(session, event) {
  if (event === null || typeof event !== 'object') return null;
  const type = event.type;
  const isDiff = type === DIFF_EVENT_TYPE;
  const isPass = type === PASE_EVENT_TYPE;
  if (!isDiff && !isPass) return null;
  const rawData = event.data !== null && typeof event.data === 'object'
    ? event.data
    : (event.payload !== null && typeof event.payload === 'object' ? event.payload : event);
  const sessionFromContext = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null;
  const sessionInData = typeof rawData.sessionId === 'string' && rawData.sessionId.length > 0 ? rawData.sessionId : null;
  if (sessionFromContext !== null && sessionInData !== null && sessionFromContext !== sessionInData) return null;
  const sessionId = sessionFromContext ?? sessionInData;
  const loopId = typeof rawData.loopId === 'string' && rawData.loopId.length > 0 ? rawData.loopId : null;
  if (sessionId === null || loopId === null) return null;
  const feedback = rawData.feedback !== undefined ? rawData.feedback : rawData.error;
  return { type: isDiff ? 'diff' : 'pass', sessionId, loopId, feedback };
}

export function apply(ctx, config = {}) {
  const loops = new Map();
  const generators = new Map();
  const rawConfigEnabled = config?.enebled ?? true;
  const configEnabled = typeof rawConfigEnabled === 'boolean' ? rawConfigEnabled : null;
  const configError = configEnabled === null;

  const configFailure = () => ({
    ok: false,
    action: 'invalid',
    regenerate: false,
    accepted: false,
    iteration: null,
    reason: 'invalid-config',
    configName: 'enabled'
  });

  const publicState = (state) => ({
    sessionId: state.sessionId,
    loopId: state.loopId,
    enabled: state.enabled,
    iteration: state.iteration,
    status: state.status,
    accepted: state.accepted,
    acceptReason: state.acceptReason,
    verifierStatus: state.verifierStatus,
    acceptedVersion: state.acceptedVersion,
    lastFeedback: state.lastFeedback
  });

  const makeKey = (sessionId, loopId) => JSON.stringify([sessionId, loopId]);
  const validIds = (sessionId, loopId) => typeof sessionId === 'string' && sessionId.length > 0 && typeof loopId === 'string' && loopId.length > 0;

  const clearSession = (sessionId) => {
    for (const [key, state] of loops) {
      if (state.sessionId === sessionId) {
        loops.delete(key);
        generators.delete(key);
      }
    }
  };

  const triggerRegeneration = (state, feedback) => {
    const key = makeKey(state.sessionId, state.loopId);
    const agent = generators.get(key);
    if (!agent) {
      return { attempted: false, delivered: false, pending: true, target: 'candidate-generator' };
    }
    const message = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            type: 'med-verifier-retry/feedback',
            sessionId: state.sessionId,
            loopId: state.loopId,
            iteration: state.iteration,
            feedback
          })
        }
      ]
    };
    try {
      agent.followup(message);
      return { attempted: true, delivered: true, pending: false, target: 'candidate-generator' };
    } catch (error) {
      return {
        attempted: true,
        delivered: false,
        pending: true,
        target: 'candidate-generator',
        error: error?.message ?? String(error)
      };
    }
  };

  const startLoop = (input = {}) => {
    if (configError) return configFailure();
    const sessionId = input?.sessionId;
    const loopId = input?.loopId;
    if (!validIds(sessionId, loopId)) {
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-session-or-loop' };
    }
    const requested = input?.enebled;
    if (requested !== undefined && typeof requested !== 'boolean') {
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-enabled', configName: 'enabled' };
    }
    const effective = configEnabled === true && (requested === undefined ? true : requested);
    const state = createLoopState({ sessionId, loopId, enabled: effective });
    const key = makeKey(sessionId, loopId);
    loops.set(key, state);
    generators.delete(key);
    return {
      ok: true,
      action: 'start',
      regenerate: false,
      accepted: state.accepted,
      iteration: state.iteration,
      reason: state.accepted ? 'disabled' : 'pending',
      sessionId,
      loopId,
      enabled: state.enabled,
      state: publicState(state)
    };
  };

  const bindGenerator = (input = {}) => {
    const sessionId = input?.sessionId;
    const loopId = input?.loopId;
    if (!validIds(sessionId, loopId)) {
      return { ok: false, bound: false, reason: 'invalid-session-or-loop' };
    }
    const key = makeKey(sessionId, loopId);
    if (!loops.has(key)) {
      return { ok: false, bound: false, reason: 'loop-not-found', sessionId, loopId };
    }
    const agent = input?.agent;
    if (agent === null || agent === undefined || typeof agent.followup !== 'function') {
      return { ok: false, bound: false, reason: 'invalid-generator', sessionId, loopId };
    }
    const agentSessionId = typeof agent.id === 'string'
      ? agent.id
      : (typeof agent.session?.id === 'string' ? agent.session.id : null);
    if (agentSessionId !== sessionId) {
      return { ok: false, bound: false, reason: 'generator-session-mismatch', sessionId, loopId };
    }
    generators.set(key, agent);
    return { ok: true, bound: true, sessionId, loopId };
  };

  const processVerifier = (input = {}) => {
    if (configError) return configFailure();
    const sessionId = input?.sessionId;
    const loopId = input?.loopId;
    if (!validIds(sessionId, loopId)) {
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-session-or-loop' };
    }
    const type = input?.type;
    if (type !== 'diff' && type !== 'pass') {
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-verifier-event', sessionId, loopId };
    }
    const key = makeKey(sessionId, loopId);
    const state = loops.get(key);
    if (!state) {
      return { ok: false, action: 'not-found', regenerate: false, accepted: false, iteration: null, reason: 'loop-not-found', sessionId, loopId };
    }
    const decision = applyVerifierResult(state, { type, feedback: input?.feedback });
    const out = {
      ok: decision.ok,
      action: decision.action,
      regenerate: decision.regenerate,
      accepted: decision.accepted,
      iteration: decision.iteration,
      reason: decision.reason,
      sessionId,
      loopId,
      enabled: state.enabled,
      state: publicState(state)
    };
    if (decision.ok) {
      loops.set(key, decision.state);
      out.state = publicState(decision.state);
      if (decision.regenerate) {
        out.hostCall = triggerRegeneration(decision.state, input?.feedback);
      }
    }
    return out;
  };

  const getLoop = (input = {}) => {
    const sessionId = input?.sessionId;
    const loopId = input?.loopId;
    if (!validIds(sessionId, loopId)) {
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-session-or-loop' };
    }
    const state = loops.get(makeKey(sessionId, loopId));
    if (!state) {
      return { ok: false, action: 'not-found', regenerate: false, accepted: false, iteration: null, reason: 'loop-not-found', sessionId, loopId };
    }
    return {
      ok: true,
      action: 'state',
      regenerate: false,
      accepted: state.accepted,
      iteration: state.iteration,
      reason: state.accepted ? (state.acceptReason ?? 'accepted') : 'pending',
      sessionId,
      loopId,
      enabled: state.enabled,
      state: publicState(state)
    };
  };

  const dropLoop = (input = {}) => {
    const sessionId = input?.sessionId;
    const loopId = input?.loopId;
    if (!validIds(sessionId, loopId)) {
      return { ok: false, action: 'invalid', dropped: false, reason: 'invalid-session-or-loop' };
    }
    const key = makeKey(sessionId, loopId);
    const existed = loops.delete(key);
    generators.delete(key);
    return { ok: true, action: 'drop', dropped: existed, regenerate: false, accepted: false, iteration: null, reason: 'dropped', sessionId, loopId };
  };

  ctx.tools.register({
    name: 'med_verifier_retry_control',
    description: '控制抽象验证回环的启停、迭代计数与接受状态；只处理合成状态和抽象差异反馈。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'verifier-diff', 'verifier-pass', 'state', 'drop'] },
        sessionId: { type: 'string', minLength: 1 },
        loopId: { type: 'string', minLength: 1 },
        enebled: { type: 'boolean' },
        feedback: { type: 'string' }
      },
      required: ['action', 'sessionId', 'loopId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('arguments must be an object');
      }
      const action = args.action;
      if (action !== 'start' && action !== 'verifier-diff' && action !== 'verifier-pass' && action !== 'state' && action !== 'drop') {
        throw new Error('action must be one of start, verifier-diff, verifier-pass, state, drop');
      }
      if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
        throw new Error('sessionId must be a non-empty string');
      }
      if (typeof args.loopId !== 'string' || args.loopId.length === 0) {
        throw new Error('loopId must be a non-empty string');
      }
      if (args.enebled !== undefined && typeof args.enebled !== 'boolean') {
        throw new Error('enebled must be a boolean');
      }
      if (args.feedback !== undefined && typeof args.feedback !== 'string') {
        throw new Error('feedback must be a string');
      }
      if (action === 'start') return startLoop(args);
      if (action === 'verifier-diff') return processVerifier({ sessionId: args?.sessionId, loopId: args?.loopId, feedback: args?.feedback, type: 'diff' });
      if (action === 'verifier-pass') return processVerifier({ sessionId: args?.sessionId, loopId: args?.loopId, type: 'pass' });
      if (action === 'state') return getLoop(args ?? {});
      if (action === 'drop') return dropLoop(args ?? {});
      return { ok: false, action: 'invalid', regenerate: false, accepted: false, iteration: null, reason: 'invalid-action' };
    }
  });

  ctx.provide('medVerifierRetryLoop', {
    start: (input = {}) => startLoop(input),
    verifierDiff: (input = {}) => processVerifier({ sessionId: input?.sessionId, loopId: input?.loopId, feedback: input?.feedback, type: 'diff' }),
    verifierPass: (input = {}) => processVerifier({ sessionId: input?.sessionId, loopId: input?.loopId, type: 'pass' }),
    getState: (input = {}) => getLoop(input),
    drop: (input = {}) => dropLoop(input),
    bindGenerator: (input = {}) => bindGenerator(input)
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/end' || event?.type === 'session/closed') {
      const endedSessionId = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null;
      if (endedSessionId !== null) clearSession(endedSessionId);
      return;
    }
    const parsed = parseSessionEvent(session, event);
    if (!parsed) return;
    processVerifier({ sessionId: parsed.sessionId, loopId: parsed.loopId, type: parsed.type, feedback: parsed.feedback });
  }, { global: true });

  ctx.effect(() => () => {
    loops.clear();
    generators.clear();
  });
}
