// LOCKED: false
export const name = 'doctor-provider-loop-control';
export const inject = ['tools'];

const defaultRoundCap = 50;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new TypeError('sessionId must be a non-empty string');
  }
}

function assertPolicy(policy) {
  if (!isPlainObject(policy)) throw new TypeError('policy must be an object');
  if (!Number.isInteger(policy.roundCap) || policy.roundCap < 1) throw new TypeError('policy.roundCap must be a positive integer');
  if (typeof policy.roundCapEnabled !== 'boolean') throw new TypeError('policy.roundCapEnabled must be a boolean');
  if (typeof policy.loopGateEnabled !== 'boolean') throw new TypeError('policy.loopGateEnabled must be a boolean');
}

function assertState(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!Number.isInteger(state.roundCount) || state.roundCount < 0) throw new TypeError('state.roundCount must be a non-negative integer');
  if (state.status !== 'active' && state.status !== 'terminated' && state.status !== 'stage-report') throw new TypeError('state.status is invalid');
  if (state.nextStep !== null && state.nextStep !== 'next-query' && state.nextStep !== 'stage-report') throw new TypeError('state.nextStep is invalid');
}

export function createPolicy(config = {}) {
  const source = config === undefined || config === null ? {} : config;
  if (!isPlainObject(source)) throw new TypeError('config must be an object');
  const policy = {
    roundCap: source.roundCap === undefined ? defaultRoundCap : source.roundCap,
    roundCapEnabled: source.roundCapEnabled === undefined ? true : source.roundCapEnabled,
    loopGateEnabled: source.loopGateEnabled === undefined ? true : source.loopGateEnabled
  };
  assertPolicy(policy);
  return policy;
}

export function createSessionState() {
  return { roundCount: 0, status: 'active', nextStep: null };
}

export function evaluateDoctorQuery(state, policy) {
  assertState(state);
  assertPolicy(policy);
  if (state.status === 'terminated') {
    return { decision: 'terminate', allowed: false, reason: 'already-terminated', roundCount: state.roundCount, terminated: true, loopTerminated: false, state: { ...state } };
  }
  if (state.status === 'stage-report') {
    return { decision: 'terminate', allowed: false, reason: 'stage-report', roundCount: state.roundCount, terminated: false, loopTerminated: false, state: { ...state } };
  }
  if (policy.roundCapEnabled && state.roundCount >= policy.roundCap) {
    return { decision: 'terminate', allowed: false, reason: 'round-cap', roundCount: state.roundCount, terminated: true, loopTerminated: true, state: { ...state, status: 'terminated' } };
  }
  const nextRoundCount = state.roundCount + 1;
  return { decision: 'allow', allowed: true, reason: null, roundCount: nextRoundCount, terminated: false, loopTerminated: false, state: { ...state, roundCount: nextRoundCount, status: 'active' } };
}

export function evaluateProviderResponse(state, continueQuery, policy) {
  assertState(state);
  assertPolicy(policy);
  if (typeof continueQuery !== 'boolean') throw new TypeError('continueQuery must be a boolean');
  if (!policy.loopGateEnabled) {
    return { nextStep: null, gated: false, state: { ...state } };
  }
  if (continueQuery) {
    return { nextStep: 'next-query', gated: true, state: { ...state, nextStep: 'next-query' } };
  }
  const nextStatus = state.status === 'terminated' ? 'terminated' : 'stage-report';
  return { nextStep: 'stage-report', gated: true, state: { ...state, status: nextStatus, nextStep: 'stage-report' } };
}

export function parseLoopSessionEvent(event) {
  if (!isPlainObject(event)) return null;
  const eventType = typeof event.type === 'string' ? event.type : '';
  if (eventType === 'medDoctorProviderLoop/doctor-query') return { kind: 'doctor-query' };
  if (eventType === 'medDoctorProviderLoop/provider-response') {
    if (isPlainObject(event.data) && typeof event.data.continueQuery === 'boolean') {
      return { kind: 'provider-response', continueQuery: event.data.continueQuery };
    }
    return null;
  }
  let tag = null;
  if (isPlainObject(event.data) && isPlainObject(event.data.medDoctorProviderLoop)) {
    tag = event.data.medDoctorProviderLoop;
  } else if (isPlainObject(event.medDoctorProviderLoop)) {
    tag = event.medDoctorProviderLoop;
  }
  if (!tag) return null;
  const rawKind = tag.kind === 'doctor-query' || tag.kind === 'provider-response'
    ? tag.kind
    : (tag.type === 'doctor-query' || tag.type === 'provider-response' ? tag.type : null);
  if (!rawKind) return null;
  if (rawKind === 'provider-response') {
    if (typeof tag.continueQuery !== 'boolean') return null;
    return { kind: 'provider-response', continueQuery: tag.continueQuery };
  }
  return { kind: 'doctor-query' };
}

export function apply(ctx, config = {}) {
  const defaultPolicy = createPolicy(config);
  const sessions = new Map();

  function ensureSession(sessionId) {
    assertSessionId(sessionId);
    let entry = sessions.get(sessionId);
    if (!entry) {
      entry = { state: createSessionState(), policy: { ...defaultPolicy } };
      sessions.set(sessionId, entry);
    }
    return entry;
  }

  const service = {
    requestDoctorQuery(sessionId) {
      const entry = ensureSession(sessionId);
      const priorStatus = entry.state.status;
      const next = evaluateDoctorQuery(entry.state, entry.policy);
      entry.state = next.state;
      if (next.loopTerminated && priorStatus !== 'terminated') {
        try {
          ctx.emit('medDoctorProviderLoop/loop-terminated', { sessionId, roundCount: next.roundCount, reason: next.reason });
        } catch {}
      }
      return { decision: next.decision, allowed: next.allowed, roundCount: next.roundCount, reason: next.reason, terminated: next.terminated, loopTerminated: next.loopTerminated };
    },
    onProviderResponse(sessionId, continueQuery) {
      const entry = ensureSession(sessionId);
      const next = evaluateProviderResponse(entry.state, continueQuery, entry.policy);
      entry.state = next.state;
      return { nextStep: next.nextStep, gated: next.gated };
    },
    getState(sessionId) {
      assertSessionId(sessionId);
      const entry = sessions.get(sessionId);
      const state = entry ? entry.state : createSessionState();
      const policy = entry ? entry.policy : defaultPolicy;
      return { roundCount: state.roundCount, status: state.status, nextStep: state.nextStep, policy: { ...policy } };
    },
    configureSession(sessionId, options) {
      assertSessionId(sessionId);
      if (!isPlainObject(options)) throw new TypeError('options must be an object');
      const allowedKeys = ['roundCap', 'roundCapEnabled', 'loopGateEnabled'];
      for (const key of Object.keys(options)) {
        if (!allowedKeys.includes(key)) throw new TypeError('unknown session option: ' + key);
      }
      const entry = ensureSession(sessionId);
      const nextPolicy = { ...entry.policy };
      if (options.roundCap !== undefined) nextPolicy.roundCap = options.roundCap;
      if (options.roundCapEnabled !== undefined) nextPolicy.roundCapEnabled = options.roundCapEnabled;
      if (options.loopGateEnabled !== undefined) nextPolicy.loopGateEnabled = options.loopGateEnabled;
      assertPolicy(nextPolicy);
      entry.policy = nextPolicy;
      return { ...nextPolicy };
    },
    deleteSession(sessionId) {
      assertSessionId(sessionId);
      return sessions.delete(sessionId);
    }
  };

  ctx.provide('medDoctorProviderLoop', service);

  const renderValue = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  const resolveSessionId = (args, exec) => {
    const agentSession = exec && exec.agent && exec.agent.session;
    if (agentSession && typeof agentSession.id === 'string' && agentSession.id.length > 0) return agentSession.id;
    if (args && typeof args.sessionId === 'string' && args.sessionId.length > 0) return args.sessionId;
    throw new TypeError('sessionId must be provided');
  };

  ctx.tools.register({
    name: 'med-dpl-request-query',
    description: 'Consult the doctor-provider loop round cap before starting a doctor query.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Abstract session identifier used to isolate loop state.' }
      },
      required: ['sessionId']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => service.requestDoctorQuery(resolveSessionId(args, exec))
  });

  ctx.tools.register({
    name: 'med-dpl-provider-response',
    description: 'Apply the provider-response loop gate to continue querying or enter the stage report path.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Abstract session identifier used to isolate loop state.' },
        continueQuery: { type: 'boolean', description: 'Doctor decision whether further questioning is required.' }
      },
      required: ['sessionId', 'continueQuery']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => service.onProviderResponse(resolveSessionId(args, exec), args.continueQuery)
  });

  const onSessionEvent = (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    const evt = parseLoopSessionEvent(event);
    if (!evt) return;
    if (evt.kind === 'doctor-query') service.requestDoctorQuery(session.id);
    else if (evt.kind === 'provider-response') service.onProviderResponse(session.id, evt.continueQuery);
  };
  ctx.on('session/event', onSessionEvent, { global: true });

  ctx.effect(() => () => { sessions.clear(); });
}
