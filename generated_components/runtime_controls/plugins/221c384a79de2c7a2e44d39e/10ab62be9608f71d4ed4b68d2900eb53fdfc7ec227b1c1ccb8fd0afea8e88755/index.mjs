// LOCKED: false
export const name = 'exec-failure-human-review';
export const inject = ['tools'];
export const reportToolName = 'exec_failure_human_review_report';
export const gateToolName = 'exec_failure_human_review_gate';
export const CDR_STAGE = 'cdr-execution';
export const ERROR_MESSAGE = 'CDR step failed. Manual intervention is required to verify the information processed in earlier steps; subsequent decision aggregation is paused until the review is completed.';

export function isCdrExecutionFailure(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.stage !== CDR_STAGE) return false;
  if (event.isError === true || event.failed === true) return true;
  return typeof event.error === 'string' && event.error.length > 0;
}

export function failureFromSessionEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  const data = event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : event;
  if (data.stage !== CDR_STAGE) return null;
  const error = typeof data.error === 'string' ? data.error : (typeof event.error === 'string' ? event.error : '');
  const signaled = data.isError === true || data.failed === true || event.isError === true || event.failed === true;
  if (!signaled && error.length === 0) return null;
  const eventId = typeof data.eventId === 'string' && data.eventId.length > 0
    ? data.eventId
    : (typeof event.id === 'string' && event.id.length > 0 ? event.id : null);
  return {
    eventId,
    stage: CDR_STAGE,
    error: error.length > 0 ? error : 'CDR step failure',
    isError: true
  };
}

export function applyFailureControl(previousState, event, active = true) {
  if (typeof active !== 'boolean') throw new Error('active must be boolean');
  const prior = previousState && typeof previousState === 'object' && !Array.isArray(previousState) && previousState.blocked === true
    ? previousState
    : null;
  if (!active) {
    return {
      state: prior,
      outcome: {
        action: 'pass-through',
        blocked: prior !== null,
        emitError: false,
        humanReviewRequired: prior !== null,
        decisionAllowed: prior === null,
        errorMessage: null
      }
    };
  }
  if (!isCdrExecutionFailure(event)) {
    return {
      state: prior,
      outcome: {
        action: 'pass-through',
        blocked: prior !== null,
        emitError: false,
        humanReviewRequired: prior !== null,
        decisionAllowed: prior === null,
        errorMessage: null
      }
    };
  }
  const nextState = prior ?? {
    blocked: true,
    route: 'human-review-required',
    reason: 'cdr-step-failure',
    eventId: typeof event.eventId === 'string' && event.eventId.length > 0 ? event.eventId : null,
    errorMessage: ERROR_MESSAGE,
    decisionAllowed: false
  };
  return {
    state: nextState,
    outcome: {
      action: 'human-review',
      blocked: true,
      emitError: true,
      humanReviewRequired: true,
      decisionAllowed: false,
      errorMessage: ERROR_MESSAGE,
      alreadyBlocked: prior !== null
    }
  };
}

export function canAggregateDecision(state) {
  return !(state && typeof state === 'object' && !Array.isArray(state) && state.blocked === true);
}

export function validateFailureReport(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('report arguments must be an object');
  if (typeof args.eventId !== 'string' || args.eventId.length === 0) throw new Error('eventId must be a non-empty string');
  if (typeof args.stage !== 'string' || args.stage.length === 0) throw new Error('stage must be a non-empty string');
  if (typeof args.error !== 'string') throw new Error('error must be a string');
  if (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || args.sessionId.length === 0)) {
    throw new Error('sessionId must be a non-empty string when provided');
  }
  if (args.priorState !== undefined) {
    if (args.priorState === null || typeof args.priorState !== 'object' || Array.isArray(args.priorState)) {
      throw new Error('priorState must be a synthetic object when provided');
    }
  }
  return {
    sessionId: typeof args.sessionId === 'string' ? args.sessionId : null,
    event: { eventId: args.eventId, stage: args.stage, error: args.error, isError: true }
  };
}

export function apply(ctx, config = {}) {
  const active = config?.enabled ?? true;
  if (typeof active !== 'boolean') throw new Error('exec-failure-human-review: active flag must be boolean');
  const states = new Map();

  function resolveSessionId(explicit, exec) {
    const fromAgent = exec?.agent?.session?.id;
    if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
    if (typeof explicit === 'string' && explicit.length > 0) return explicit;
    return '__default__';
  }

  function processFailure(sessionId, event) {
    const previous = states.get(sessionId) ?? null;
    const result = applyFailureControl(previous, event, active);
    if (result.state) states.set(sessionId, result.state);
    else states.delete(sessionId);
    if (result.outcome.action === 'human-review' && result.outcome.emitError) {
      const reportedEventId = typeof event.eventId === 'string' && event.eventId.length > 0
        ? event.eventId
        : result.state.eventId;
      const payload = {
        sessionId,
        eventId: reportedEventId,
        stage: CDR_STAGE,
        errorMessage: result.outcome.errorMessage,
        humanReviewRequired: true,
        decisionAllowed: false,
        route: result.state.route
      };
      ctx.emit('execFailureHumanReview/error', payload);
      ctx.emit('execFailureHumanReview/human-review-required', payload);
    }
    return result;
  }

  ctx.tools.register({
    name: reportToolName,
    description: 'Report an abstract CDR execution failure event and enter the human-review route when the failure is a marked cdr-execution failure.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Synthetic session identifier; ignored if an agent session is supplied by exec.' },
        eventId: { type: 'string', description: 'Unique identifier of this abstract failure event.' },
        stage: { type: 'string', description: 'Execution stage marker; only cdr-execution is intercepted.' },
        error: { type: 'string', description: 'Synthetic failure text; not interpreted.' },
        priorState: { type: 'object', description: 'Optional synthetic state from earlier steps; contents are not stored or interpreted.' }
      },
      required: ['eventId', 'stage', 'error']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const prepared = validateFailureReport(args);
      const sessionId = resolveSessionId(prepared.sessionId, exec);
      const result = processFailure(sessionId, prepared.event);
      const blocked = result.state?.blocked === true;
      return {
        sessionId,
        blocked,
        action: result.outcome.action,
        errorMessage: result.outcome.errorMessage,
        humanReviewRequired: result.outcome.humanReviewRequired,
        decisionAllowed: result.outcome.decisionAllowed,
        route: blocked ? result.state.route : 'decision-allowed',
        eventId: blocked ? result.state.eventId : null,
        priorStateProvided: args.priorState !== undefined
      };
    }
  });

  ctx.tools.register({
    name: gateToolName,
    description: 'Gate subsequent decision aggregation by reading the human-review route state of the current session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Synthetic session identifier; ignored if an agent session is supplied by exec.' }
      },
      required: []
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('gate arguments must be an object');
      if (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || args.sessionId.length === 0)) {
        throw new Error('sessionId must be a non-empty string when provided');
      }
      const sessionId = resolveSessionId(args.sessionId, exec);
      const state = states.get(sessionId) ?? null;
      const blocked = state?.blocked === true;
      return {
        sessionId,
        allowed: canAggregateDecision(state),
        blocked,
        route: blocked ? state.route : 'decision-allowed',
        eventId: blocked ? state.eventId : null,
        errorMessage: blocked ? state.errorMessage : null
      };
    }
  });

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event?.type === 'session/end') {
      states.delete(sessionId);
      return;
    }
    const failure = failureFromSessionEvent(event);
    if (!failure) return;
    processFailure(sessionId, failure);
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
