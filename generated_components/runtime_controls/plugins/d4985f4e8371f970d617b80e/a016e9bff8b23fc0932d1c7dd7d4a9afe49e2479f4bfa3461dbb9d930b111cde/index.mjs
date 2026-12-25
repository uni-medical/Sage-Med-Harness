// LOCKED: false
export const name = 'state-aware-dialogue-control';
export const inject = [];

export const PHASES = Object.freeze(['history-taking', 'ddx-management', 'follow-up-questions']);
export const ACTION_TYPES = Object.freeze(['targeted-inquiry', 'request-multimodal-data', 'generate-internal-summary-ddx', 'provide-explanation']);

const SERVICE_NAME = 'stateAwareDialogueControl';
const TRANSITION_EVENT = 'stateAwareDialogueControl/phase-transition';
const REJECTED_EVENT = 'stateAwareDialogueControl/rejected';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeControlInput(input) {
  if (!isRecord(input)) throw new Error('invalid input: object required');
  if (typeof input.phase !== 'string' || !PHASES.includes(input.phase)) {
    throw new Error('missing or invalid phase: expected one of ' + PHASES.join(', '));
  }
  const internal = input.internalState;
  if (!isRecord(internal)) throw new Error('missing or invalid internalState: object required');
  if (typeof internal.phaseGoalSatisfied !== 'boolean') {
    throw new Error('missing or invalid internalState.phaseGoalSatisfied: host boolean evaluation signal required');
  }
  const actionType = internal.actionType;
  if (typeof actionType !== 'string' || !ACTION_TYPES.includes(actionType)) {
    throw new Error('missing or invalid internalState.actionType: expected one of ' + ACTION_TYPES.join(', '));
  }
  return {
    phase: input.phase,
    internalState: {
      phaseGoalSatisfied: internal.phaseGoalSatisfied,
      actionType,
    },
  };
}

export function computeControlStep(prevState, input) {
  const normalized = normalizeControlInput(input);
  let phase = normalized.phase;
  if (prevState !== null && prevState !== undefined) {
    if (!isRecord(prevState) || typeof prevState.phase !== 'string' || !PHASES.includes(prevState.phase)) {
      throw new Error('invalid previous state.phase: expected one of ' + PHASES.join(', '));
    }
    phase = prevState.phase;
  }
  const phaseIndex = PHASES.indexOf(phase);
  const goalSatisfied = normalized.internalState.phaseGoalSatisfied;
  let nextPhase = phase;
  let transitioned = false;
  let transitionSignal = null;
  if (goalSatisfied && phaseIndex < PHASES.length - 1) {
    nextPhase = PHASES[phaseIndex + 1];
    transitioned = true;
    transitionSignal = { type: 'phase-transition', fromPhase: phase, toPhase: nextPhase };
  }
  const actionType = normalized.internalState.actionType;
  return {
    state: {
      phase: nextPhase,
      lastActionType: actionType,
      lastTransitionSignal: transitionSignal,
      lastPhaseGoalSatisfied: goalSatisfied,
    },
    output: {
      phase: nextPhase,
      transitioned,
      transitionSignal,
      actionType,
    },
  };
}

function isControlInputCandidate(value) {
  return value !== null && typeof value === 'object' && typeof value.phase === 'string' && value.internalState !== undefined;
}

function extractEventInput(event) {
  const wrapped = event?.data?.stateAwareDialogueControl;
  if (wrapped !== undefined) return wrapped;
  const direct = event?.stateAwareDialogueControl;
  if (direct !== undefined) return direct;
  if (isControlInputCandidate(event?.data)) return event.data;
  if (isControlInputCandidate(event)) return event;
  return undefined;
}

export function apply(ctx, config = {}) {
  const sessions = new Map();
  const pending = new Map();

  function requireSessionId(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('missing sessionId: non-empty string required');
    }
  }

  function applyInput(sessionId, input) {
    requireSessionId(sessionId);
    const previous = sessions.get(sessionId) ?? null;
    const result = computeControlStep(previous, input);
    pending.delete(sessionId);
    sessions.set(sessionId, result.state);
    if (result.output.transitionSignal) {
      try {
        ctx.emit(TRANSITION_EVENT, { ...result.output.transitionSignal, sessionId });
      } catch {}
    }
    return result.output;
  }

  function stageInput(sessionId, input) {
    requireSessionId(sessionId);
    pending.set(sessionId, normalizeControlInput(input));
    return { staged: true };
  }

  function getState(sessionId) {
    requireSessionId(sessionId);
    const state = sessions.get(sessionId);
    if (!state) return null;
    return {
      phase: state.phase,
      lastActionType: state.lastActionType,
      lastPhaseGoalSatisfied: state.lastPhaseGoalSatisfied,
      lastTransitionSignal: state.lastTransitionSignal ? { ...state.lastTransitionSignal } : null,
    };
  }

  function clear(sessionId) {
    requireSessionId(sessionId);
    pending.delete(sessionId);
    return sessions.delete(sessionId);
  }

  const api = { apply: applyInput, stage: stageInput, getState, clear };
  ctx.provide(SERVICE_NAME, api);

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event?.type === 'session/end' || event?.type === 'session/closed') {
      sessions.delete(sessionId);
      pending.delete(sessionId);
      return;
    }
    let input;
    if (pending.has(sessionId)) {
      input = pending.get(sessionId);
      pending.delete(sessionId);
    } else {
      input = extractEventInput(event);
    }
    if (input === undefined) return;
    try {
      applyInput(sessionId, input);
    } catch (error) {
      try {
        ctx.emit(REJECTED_EVENT, {
          sessionId,
          message: error instanceof Error ? error.message : String(error),
        });
      } catch {}
    }
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
    pending.clear();
  });
}
