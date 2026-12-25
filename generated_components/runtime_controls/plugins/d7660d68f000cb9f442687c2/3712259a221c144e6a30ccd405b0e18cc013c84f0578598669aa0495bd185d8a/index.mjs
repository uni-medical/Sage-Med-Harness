// LOCKED: false
export const name = 'exam-phase-feedback-shield';
export const inject = ['tools'];

const controlToolName = 'examPhaseFeedbackShieldControl';
const routeToolName = 'examPhaseFeedbackShieldRouteOutput';

export function normalizePhase(value) {
  if (value === 'learning' || value === 'examination') return value;
  return null;
}

export function isPatientSource(sourceRole) {
  if (typeof sourceRole !== 'string') return false;
  const role = sourceRole.trim().toLowerCase();
  if (!role) return false;
  if (role === 'patient' || role === 'ai-sp-dialogue' || role === 'ai-standardized-patient-dialogue') return true;
  return role.includes('patient');
}

export function createSessionState() {
  return {
    phase: null,
    agents: [],
    examEnded: false,
    routedCount: 0,
    blockedCount: 0,
    finalEvaluations: []
  };
}

export function applySessionEvent(state, event) {
  const base = state && typeof state === 'object'
    ? {
        ...createSessionState(),
        ...state,
        agents: Array.isArray(state.agents) ? [...state.agents] : [],
        finalEvaluations: Array.isArray(state.finalEvaluations)
          ? state.finalEvaluations.map((record) => ({ ...record }))
          : []
      }
    : createSessionState();
  if (!event || typeof event !== 'object') throw new Error('event must be an object');
  const kind = event.kind || event.type;
  if (kind === 'set-phase' || kind === 'phase') {
    const phase = normalizePhase(event.phase);
    if (!phase) throw new Error('phase must be learning or examination');
    return { ...base, phase, examEnded: false };
  }
  if (kind === 'set-agents' || kind === 'agents') {
    if (!Array.isArray(event.agents) || event.agents.some((agent) => typeof agent !== 'string')) {
      throw new Error('agents must be an array of strings');
    }
    return { ...base, agents: [...event.agents] };
  }
  if (kind === 'exam-end') {
    if (base.phase !== 'examination') return { ...base, examEnded: false };
    return { ...base, examEnded: true };
  }
  throw new Error('unsupported session event');
}

export function shieldDecisionForOutput(state, sourceRole, gateEnabled = true) {
  const phase = state && typeof state === 'object' ? state.phase : null;
  if (gateEnabled === false || phase !== 'examination') {
    return { allowed: true, blocked: false, delivered: true, shield: false, path: 'existing', reason: null };
  }
  if (isPatientSource(sourceRole)) {
    return { allowed: true, blocked: false, delivered: true, shield: true, path: 'patient', reason: null };
  }
  const ended = state && state.examEnded === true;
  return {
    allowed: false,
    blocked: true,
    delivered: false,
    shield: true,
    path: 'blocked',
    reason: ended
      ? 'examination-ended: student-facing teaching/process/evaluation output is shielded and final evaluation is background-only'
      : 'examination: student-facing teaching/process/evaluation output is shielded; only patient dialogue is routed'
  };
}

export function routeStudentOutputPure(state, outputEvent, gateEnabled = true) {
  if (!outputEvent || typeof outputEvent !== 'object' || typeof outputEvent.sourceRole !== 'string') {
    throw new Error('student output event must include sourceRole string');
  }
  const decision = shieldDecisionForOutput(state, outputEvent.sourceRole, gateEnabled);
  if (decision.allowed) {
    return {
      decision,
      result: { delivered: true, path: decision.path, output: outputEvent.payload }
    };
  }
  return {
    decision,
    result: { delivered: false, blocked: true, path: 'blocked', reason: decision.reason }
  };
}

export function finalEvaluationDecision(state) {
  const phase = state && typeof state === 'object' ? state.phase : null;
  if (phase !== 'examination') {
    return { recorded: false, passthrough: true, background: false, visibleToStudent: false, reason: 'not-examination' };
  }
  if (state.examEnded !== true) {
    return { recorded: false, passthrough: false, background: false, visibleToStudent: false, reason: 'examination-not-ended' };
  }
  return { recorded: true, passthrough: false, background: true, visibleToStudent: false, reason: null };
}

export function apply(ctx, config = {}) {
  const states = new Map();

  function sessionIdFromSession(session) {
    if (!session || typeof session !== 'object') return null;
    const header = session.header;
    const id = (header && header.id) || session.id || session.sessionId || null;
    return typeof id === 'string' && id ? id : null;
  }

  function sessionIdFromAgent(agent) {
    if (!agent || typeof agent !== 'object') return null;
    const fromSession = sessionIdFromSession(agent.session);
    if (fromSession) return fromSession;
    return typeof agent.sessionId === 'string' && agent.sessionId ? agent.sessionId : null;
  }

  function ensureState(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = createSessionState();
      states.set(sessionId, state);
    }
    return state;
  }

  function viewState(sessionId, explicitState) {
    const state = explicitState || states.get(sessionId);
    if (!state) return null;
    const agents = [...state.agents];
    const studentVisibleRoles = state.phase === 'examination' ? agents.filter(isPatientSource) : agents;
    return {
      sessionId,
      phase: state.phase,
      examEnded: state.examEnded === true,
      agents,
      studentVisibleRoles,
      routedCount: state.routedCount,
      blockedCount: state.blockedCount,
      finalEvaluations: state.finalEvaluations.map((record) => ({ ...record }))
    };
  }

  function applyEventToSession(sessionId, event) {
    const current = states.get(sessionId) || createSessionState();
    const next = applySessionEvent(current, event);
    states.set(sessionId, next);
    return next;
  }

  function routeStudentOutputInternal(event) {
    if (!event || typeof event !== 'object' || typeof event.sessionId !== 'string' || !event.sessionId) {
      throw new Error('sessionId is required');
    }
    const state = ensureState(event.sessionId);
    const routed = routeStudentOutputPure(state, { sourceRole: event.sourceRole, payload: event.payload });
    if (routed.result.delivered) state.routedCount += 1;
    else state.blockedCount += 1;
    return routed.result;
  }

  function recordFinalEvaluationInternal(sessionId, evaluation) {
    if (!evaluation || typeof evaluation !== 'object' || Array.isArray(evaluation)) {
      throw new Error('evaluation must be a JSON object');
    }
    const state = ensureState(sessionId);
    const decision = finalEvaluationDecision(state);
    if (!decision.recorded) return { ...decision };
    const record = {
      recordId: globalThis.crypto.randomUUID(),
      sessionId,
      sourceRole: 'final-evaluator',
      generatedInBackground: true,
      visibleToStudent: false,
      evaluation
    };
    state.finalEvaluations.push(record);
    return { ...decision, record: { ...record } };
  }

  function handleEventPayload(rawEvent) {
    if (!rawEvent || typeof rawEvent !== 'object') throw new Error('event must be an object');
    const type = rawEvent.kind || rawEvent.type;
    const data = rawEvent.data && typeof rawEvent.data === 'object' ? rawEvent.data : rawEvent;
    const sessionId = rawEvent.sessionId || data.sessionId || null;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    let kind = null;
    if (type === 'set-phase' || type === 'phase' || type === 'examPhaseFeedbackShield/phase' || type === 'session/phase') kind = 'set-phase';
    else if (type === 'set-agents' || type === 'agents' || type === 'examPhaseFeedbackShield/agents' || type === 'session/agent-set') kind = 'set-agents';
    else if (type === 'exam-end' || type === 'examPhaseFeedbackShield/exam-end') kind = 'exam-end';
    else if (type === 'student-output' || type === 'examPhaseFeedbackShield/student-output') kind = 'student-output';
    else if (type === 'final-evaluation' || type === 'examPhaseFeedbackShield/final-evaluation') kind = 'final-evaluation';
    else if (type === 'clear' || type === 'clear-session' || type === 'examPhaseFeedbackShield/clear') kind = 'clear';
    else throw new Error('unsupported event');

    if (kind === 'set-phase') {
      const phase = normalizePhase(data.phase !== undefined ? data.phase : rawEvent.phase);
      if (!phase) throw new Error('phase must be learning or examination');
      const next = applyEventToSession(sessionId, { kind: 'set-phase', phase });
      return { ok: true, kind, state: viewState(sessionId, next) };
    }
    if (kind === 'set-agents') {
      const agents = data.agents !== undefined ? data.agents : rawEvent.agents;
      const next = applyEventToSession(sessionId, { kind: 'set-agents', agents });
      return { ok: true, kind, state: viewState(sessionId, next) };
    }
    if (kind === 'exam-end') {
      const current = states.get(sessionId) || createSessionState();
      if (current.phase !== 'examination') {
        return { ok: false, ended: false, kind, reason: 'not-examination', state: viewState(sessionId, current) };
      }
      const next = applyEventToSession(sessionId, { kind: 'exam-end' });
      return { ok: true, ended: true, kind, state: viewState(sessionId, next) };
    }
    if (kind === 'student-output') {
      const result = routeStudentOutputInternal({ sessionId, sourceRole: data.sourceRole, payload: data.payload });
      return { ok: true, kind, result };
    }
    if (kind === 'final-evaluation') {
      const evaluation = data.evaluation !== undefined ? data.evaluation : data.payload;
      return { ok: true, kind, ...recordFinalEvaluationInternal(sessionId, evaluation) };
    }
    const released = states.delete(sessionId);
    return { ok: true, kind, released };
  }

  const service = {
    pluginName: name,
    toolNames: { control: controlToolName, route: routeToolName },
    applyEvent: (event) => handleEventPayload(event),
    routeStudentOutput: (event) => {
      if (!event || typeof event !== 'object') throw new Error('event must be an object');
      return routeStudentOutputInternal({ sessionId: event.sessionId, sourceRole: event.sourceRole, payload: event.payload });
    },
    getSessionState: (sessionId) => viewState(sessionId),
    clearSession: (sessionId) => states.delete(sessionId)
  };
  ctx.provide('examPhaseFeedbackShield', service);

  function onSessionEvent(...args) {
    try {
      const session = args.length > 1 ? args[0] : null;
      const rawEvent = args.length > 1 ? args[1] : args[0];
      if (!rawEvent || typeof rawEvent !== 'object') return;
      const type = rawEvent.kind || rawEvent.type;
      if (typeof type !== 'string') return;
      const accepted = type.startsWith('examPhaseFeedbackShield/') || type === 'session/phase' || type === 'session/agent-set';
      if (!accepted) return;
      const data = rawEvent.data && typeof rawEvent.data === 'object' ? rawEvent.data : rawEvent;
      const sessionId = rawEvent.sessionId || data.sessionId || sessionIdFromSession(session);
      if (typeof sessionId !== 'string' || !sessionId) return;
      handleEventPayload({ ...rawEvent, sessionId, data });
    } catch (_error) {
      return;
    }
  }
  const offSessionEvent = ctx.on('session/event', onSessionEvent);

  async function controlExecute(args) {
    const action = args.action;
    const sessionId = args.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId is required');
    if (action === 'set-phase') {
      const phase = normalizePhase(args.phase);
      if (!phase) throw new Error('phase must be learning or examination');
      const next = applyEventToSession(sessionId, { kind: 'set-phase', phase });
      return { ok: true, state: viewState(sessionId, next) };
    }
    if (action === 'set-agents') {
      const next = applyEventToSession(sessionId, { kind: 'set-agents', agents: args.agents });
      return { ok: true, state: viewState(sessionId, next) };
    }
    if (action === 'exam-end') {
      const current = states.get(sessionId);
      if (!current || current.phase !== 'examination') {
        return { ok: false, ended: false, reason: 'not-examination', state: viewState(sessionId) };
      }
      const next = applyEventToSession(sessionId, { kind: 'exam-end' });
      return { ok: true, ended: true, state: viewState(sessionId, next) };
    }
    if (action === 'final-evaluation') {
      if (!args.evaluation || typeof args.evaluation !== 'object' || Array.isArray(args.evaluation)) {
        throw new Error('evaluation must be a JSON object');
      }
      return recordFinalEvaluationInternal(sessionId, args.evaluation);
    }
    if (action === 'get-state') {
      return { ok: true, sessionId, state: viewState(sessionId) };
    }
    if (action === 'clear-session') {
      return { ok: true, sessionId, released: states.delete(sessionId) };
    }
    throw new Error('unsupported action');
  }

  ctx.tools.register({
    name: controlToolName,
    description: 'Control synthetic exam-phase feedback shielding: set session phase, set available agent roles, end examination, submit the existing final evaluator output for post-encounter background recording, read state, or clear a synthetic session.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-phase', 'set-agents', 'exam-end', 'final-evaluation', 'get-state', 'clear-session'] },
        sessionId: { type: 'string' },
        phase: { type: 'string', enum: ['learning', 'examination'] },
        agents: { type: 'array', items: { type: 'string' } },
        evaluation: { type: 'object' }
      },
      required: ['action', 'sessionId']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => controlExecute(args)
  });

  ctx.tools.register({
    name: routeToolName,
    description: 'Route one synthetic student-facing output. During examination, only patient-agent output is allowed and preserved unchanged; tutor, process-monitoring and evaluator live output are blocked. During learning, normal existing routing applies.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sourceRole: { type: 'string' },
        outputKind: { type: 'string' },
        payload: {}
      },
      required: ['sessionId', 'sourceRole', 'payload']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => routeStudentOutputInternal({ sessionId: args.sessionId, sourceRole: args.sourceRole, payload: args.payload })
  });

  function guardExec(exec) {
    if (!exec || typeof exec !== 'object' || exec.name !== routeToolName) return undefined;
    let args = exec.arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch (_error) {
        return 'examPhaseFeedbackShield: malformed tool arguments';
      }
    }
    if (!args || typeof args !== 'object') return 'examPhaseFeedbackShield: missing tool arguments';
    const sessionId = typeof args.sessionId === 'string' && args.sessionId ? args.sessionId : sessionIdFromAgent(exec.agent);
    if (!sessionId) return 'examPhaseFeedbackShield: missing sessionId for student-facing output';
    if (typeof args.sourceRole !== 'string' || !args.sourceRole.trim()) {
      return 'examPhaseFeedbackShield: missing sourceRole for student-facing output';
    }
    const state = states.get(sessionId);
    if (!state) return undefined;
    const decision = shieldDecisionForOutput(state, args.sourceRole);
    return decision.allowed ? undefined : decision.reason;
  }
  const disposeGuard = ctx.tools.guard(guardExec);

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    if (typeof offSessionEvent === 'function') offSessionEvent();
    states.clear();
  });
}
