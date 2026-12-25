// LOCKED: false
export const name = 'validation-failure-feedback-control';
export const inject = ['tools'];
export const SERVICE_NAME = 'validationFailureFeedbackControl';
export const TOOL_NAME = 'reportValidationFailure';
export const PLANNER_RESTART_EVENT = 'validation-failure-feedback-control/planner-restart';
export const ESCALATION_EVENT = 'validation-failure-feedback-control/human-escalation';

const ACTION_NONE = 'none';
const ACTION_TO_PLANNER = 'trigger-planner';
const ACTION_ESCALATE = 'escalate-human';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isConstraintSet(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return false;
}

export function buildStructuredFeedbackReport(violations, round, maxRounds) {
  return { type: 'validation-feedback-report', violations: cloneJson(violations), round, maxRounds };
}

export function evaluateValidationFailure(input, active = true) {
  if (active === false) return { ok: true, action: ACTION_NONE, reason: 'control-disabled' };
  if (!isPlainObject(input)) return { ok: false, action: ACTION_NONE, error: 'validation-failure event must be an object' };
  if (input.totalScore !== 0 && input.totalScore !== 1) return { ok: false, action: ACTION_NONE, error: 'missing or invalid totalScore: expected 0 or 1' };
  if (input.totalScore === 1) return { ok: true, action: ACTION_NONE, reason: 'validation-passed' };
  if (!Number.isInteger(input.round) || input.round < 0) return { ok: false, action: ACTION_NONE, error: 'missing or invalid round: expected integer >= 0' };
  if (!Number.isInteger(input.maxRounds) || input.maxRounds < 0) return { ok: false, action: ACTION_NONE, error: 'missing or invalid maxRounds: expected integer >= 0' };
  if (input.round < input.maxRounds) {
    if (!isConstraintSet(input.violations)) return { ok: false, action: ACTION_NONE, error: 'missing or invalid violations: expected non-empty array or object' };
    const feedbackReport = buildStructuredFeedbackReport(input.violations, input.round, input.maxRounds);
    if (!isConstraintSet(feedbackReport.violations)) return { ok: false, action: ACTION_NONE, error: 'violations must be JSON-serializable' };
    return { ok: true, action: ACTION_TO_PLANNER, feedbackReport, round: input.round, maxRounds: input.maxRounds };
  }
  return { ok: true, action: ACTION_ESCALATE, manualReviewPending: true, stopReason: 'max-refinement-rounds-reached', round: input.round, maxRounds: input.maxRounds };
}

export function createValidationControlState() {
  return {
    halted: false,
    manualReviewPending: false,
    stopReason: null,
    lastCandidate: null,
    pendingFeedback: null,
    lastRound: null,
    maxRounds: null,
    dispatchCount: 0,
    lastDecision: ACTION_NONE
  };
}

function normalizeState(previous) {
  const base = createValidationControlState();
  if (!isPlainObject(previous)) return base;
  return { ...base, ...previous };
}

export function applyValidationEvent(previousState, event, active = true) {
  const state = normalizeState(previousState);
  const decision = evaluateValidationFailure(event, active);
  const emits = { emitPlannerRestart: false, emitHumanEscalation: false };
  if (!decision.ok) return { state, result: decision, emits };
  if (decision.action === ACTION_NONE) return { state, result: decision, emits };
  if (state.halted) {
    return {
      state,
      result: { ok: true, action: ACTION_NONE, reason: 'halted-manual-review', manualReviewPending: state.manualReviewPending, stopReason: state.stopReason },
      emits
    };
  }
  if (decision.action === ACTION_TO_PLANNER) {
    const next = { ...state, pendingFeedback: decision.feedbackReport, lastRound: event.round, maxRounds: event.maxRounds, lastDecision: ACTION_TO_PLANNER };
    emits.emitPlannerRestart = true;
    return { state: next, result: { ...decision, dispatch: 'turn-end' }, emits };
  }
  const lastCandidate = event.lastCandidate === undefined ? null : cloneJson(event.lastCandidate);
  const next = {
    ...state,
    halted: true,
    manualReviewPending: true,
    stopReason: decision.stopReason,
    lastCandidate,
    pendingFeedback: null,
    lastRound: event.round,
    maxRounds: event.maxRounds,
    lastDecision: ACTION_ESCALATE
  };
  emits.emitHumanEscalation = true;
  return { state: next, result: { ...decision, lastCandidate }, emits };
}

export function buildPlannerFeedbackPrompt(feedbackReport) {
  return [
    'Structured validation error report F_fb:',
    JSON.stringify(feedbackReport),
    'Re-evaluate the task context and re-initiate the full planning generation pipeline using this report. Do not locally patch the previous plan text.'
  ].join(' ');
}

function getAgentSessionId(agent) {
  const fromSession = agent?.session?.id;
  if (typeof fromSession === 'string' && fromSession.length > 0) return fromSession;
  const fromAgent = agent?.sessionId ?? agent?.id;
  if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
  return null;
}

function getSessionId(session) {
  const value = session?.id ?? session?.sessionId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function apply(ctx, config = {}) {
  const active = config?.active ?? true;
  if (typeof active !== 'boolean') throw new Error('validation-failure-feedback-control: config.active must be boolean');

  const sessions = new Map();
  const plannerAgents = new Map();

  function reportEvent(event, agent) {
    const agentSessionId = getAgentSessionId(agent);
    const explicitSessionId = isPlainObject(event) && typeof event.sessionId === 'string' && event.sessionId.length > 0 ? event.sessionId : null;
    if (explicitSessionId && agentSessionId && explicitSessionId !== agentSessionId) {
      return { ok: false, action: ACTION_NONE, error: 'sessionId does not match the supplied agent session' };
    }
    const sessionId = agentSessionId ?? explicitSessionId;
    if (!sessionId) return { ok: false, action: ACTION_NONE, error: 'missing session context: supply an agent or a non-empty sessionId' };

    const previous = sessions.get(sessionId) ?? null;
    const applied = applyValidationEvent(previous, event, active);
    const result = applied.result;

    if (result.ok && result.action === ACTION_TO_PLANNER) {
      sessions.set(sessionId, applied.state);
      if (agent) plannerAgents.set(sessionId, agent);
      ctx.emit(PLANNER_RESTART_EVENT, {
        sessionId,
        action: result.action,
        feedbackReport: applied.state.pendingFeedback,
        round: applied.state.lastRound,
        maxRounds: applied.state.maxRounds
      });
    } else if (result.ok && result.action === ACTION_ESCALATE) {
      sessions.set(sessionId, applied.state);
      plannerAgents.delete(sessionId);
      ctx.emit(ESCALATION_EVENT, {
        sessionId,
        action: result.action,
        manualReviewPending: applied.state.manualReviewPending,
        stopReason: applied.state.stopReason,
        lastCandidate: applied.state.lastCandidate,
        round: applied.state.lastRound,
        maxRounds: applied.state.maxRounds
      });
    }
    return result;
  }

  ctx.provide(SERVICE_NAME, {
    report: (event, agent) => reportEvent(event, agent),
    getSessionState: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      const state = sessions.get(sessionId);
      return state ? cloneJson(state) : null;
    },
    clearSession: (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
      const removedState = sessions.delete(sessionId);
      const removedAgent = plannerAgents.delete(sessionId);
      return removedState || removedAgent;
    }
  });

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    const sid = getAgentSessionId(agent);
    if (sid) plannerAgents.set(sid, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    const sid = getSessionId(session);
    if (!sid) return;
    const state = sessions.get(sid);
    if (!state || state.halted || !state.pendingFeedback) return;
    const agent = plannerAgents.get(sid);
    if (!agent) return;
    const feedbackReport = state.pendingFeedback;
    const next = {
      ...state,
      pendingFeedback: null,
      dispatchCount: (state.dispatchCount ?? 0) + 1,
      lastDecision: 'planner-feedback-dispatched'
    };
    sessions.set(sid, next);
    Promise.resolve().then(() => {
      try {
        agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: buildPlannerFeedbackPrompt(feedbackReport) }]
        });
      } catch (error) {
        sessions.set(sid, {
          ...(sessions.get(sid) ?? next),
          pendingFeedback: feedbackReport,
          lastDecision: 'planner-dispatch-failed',
          lastError: String(error?.message ?? error)
        });
      }
    });
  }, { global: true });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Report a candidate plan constraint-validation result to the validation feedback control. Inputs are abstract synthetic fields; this tool performs no clinical judgement and only drives feedback or human escalation control.',
    parameters: {
      type: 'object',
      properties: {
        totalScore: { type: 'number', enum: [0, 1], description: 'Composite validity score S_total: 0 failure, 1 pass.' },
        round: { type: 'integer', description: 'Round index t supplied by the host; no default.' },
        maxRounds: { type: 'integer', description: 'Allowed maximum T_max supplied by the host; no default.' },
        violations: { type: 'array', items: {}, description: 'Set V of violated constraints; may be empty when totalScore is 1.' },
        lastCandidate: { description: 'Optional opaque reference to the last candidate artifact, recorded on escalation.' }
      },
      required: ['totalScore', 'round', 'maxRounds', 'violations']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agent = exec?.agent;
      if (!agent) return { ok: false, action: ACTION_NONE, error: 'missing agent/session context: reportValidationFailure must run inside an agent session' };
      return reportEvent(args, agent);
    }
  });

  ctx.effect(() => () => {
    sessions.clear();
    plannerAgents.clear();
  });
}
