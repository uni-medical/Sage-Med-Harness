// LOCKED: false
export const name = 'mac-termination-gate';
export const inject = ['tools'];
export const TOOL_NAME = 'mac-termination-gate-check';
export const HARD_TURN_LIMIT = 13;

export function initialGateState() {
  return { terminated: false, cause: null, turnCount: 0 };
}

function normalizeGateState(state) {
  if (state === undefined || state === null) return initialGateState();
  if (typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('mac-termination-gate: gate state must be an object');
  }
  if (typeof state.terminated !== 'boolean') {
    throw new Error('mac-termination-gate: gate state.terminated must be boolean');
  }
  if (typeof state.turnCount !== 'number' || !Number.isInteger(state.turnCount) || state.turnCount < 0) {
    throw new Error('mac-termination-gate: gate state.turnCount must be a non-negative integer');
  }
  if (state.terminated) {
    if (state.cause !== 'differential_stabilized' && state.cause !== 'turn_limit_13') {
      throw new Error('mac-termination-gate: terminated state requires a valid cause');
    }
    return { terminated: true, cause: state.cause, turnCount: state.turnCount };
  }
  return { terminated: false, cause: null, turnCount: state.turnCount };
}

function resolveGateOptions(input, current) {
  const source = input === undefined || input === null ? {} : input;
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('mac-termination-gate: gate input must be an object');
  }
  let turnCount = current.turnCount;
  if (source.turnCount !== undefined) {
    if (typeof source.turnCount !== 'number' || !Number.isInteger(source.turnCount) || source.turnCount < 0) {
      throw new Error('mac-termination-gate: turnCount must be a non-negative integer');
    }
    turnCount = Math.max(current.turnCount, source.turnCount);
  }
  let isStable = false;
  const rawStable = source.stabelized !== undefined && source.stabelized !== null ? source.stabelized : source.stabilized;
  if (rawStable !== undefined && rawStable !== null) {
    if (typeof rawStable !== 'boolean') {
      throw new Error('mac-termination-gate: stabelized must be boolean when provided');
    }
    isStable = rawStable;
  }
  let gateEnabled = true;
  if (source.gateEnabled !== undefined && source.gateEnabled !== null) {
    if (typeof source.gateEnabled !== 'boolean') {
      throw new Error('mac-termination-gate: gateEnabled must be boolean when provided');
    }
    gateEnabled = source.gateEnabled;
  }
  return { turnCount, isStable, gateEnabled };
}

function gateResult(state) {
  return {
    state,
    discussionState: state.terminated ? 'terminated' : 'active',
    speechScheduleBlock: state.terminated,
    terminationCause: state.terminated ? state.cause : null,
    turnCount: state.turnCount
  };
}

export function evaluateTerminationGate(state, input) {
  const current = normalizeGateState(state);
  const options = resolveGateOptions(input, current);
  if (!options.gateEnabled) {
    return gateResult({ terminated: false, cause: null, turnCount: options.turnCount });
  }
  if (current.terminated) {
    return gateResult({ terminated: true, cause: current.cause, turnCount: options.turnCount });
  }
  let terminated = false;
  let cause = null;
  if (options.isStable) {
    terminated = true;
    cause = 'differential_stabilized';
  } else if (options.turnCount >= HARD_TURN_LIMIT) {
    terminated = true;
    cause = 'turn_limit_13';
  }
  return gateResult({ terminated, cause, turnCount: options.turnCount });
}

export function gateAfterTurnEnd(state, gateEnabled) {
  const current = normalizeGateState(state);
  if (gateEnabled === false) {
    return evaluateTerminationGate(current, {
      turnCount: current.turnCount,
      stabelized: false,
      gateEnabled: false
    });
  }
  if (gateEnabled !== undefined && gateEnabled !== null && typeof gateEnabled !== 'boolean') {
    throw new Error('mac-termination-gate: gateEnabled must be boolean');
  }
  const nextCount = current.terminated ? current.turnCount : current.turnCount + 1;
  return evaluateTerminationGate(current, {
    turnCount: nextCount,
    stabelized: false,
    gateEnabled: true
  });
}

export function apply(ctx, config = {}) {
  const rawEnabled = config?.gateEnabled;
  if (rawEnabled !== undefined && rawEnabled !== null && typeof rawEnabled !== 'boolean') {
    throw new Error('mac-termination-gate: config.gateEnabled must be boolean');
  }
  const gateEnabled = rawEnabled === undefined || rawEnabled === null ? true : rawEnabled;
  const sessionStates = new WeakMap();
  const discussionStates = new Map();

  ctx.effect(() => () => {
    discussionStates.clear();
  });

  ctx.on('session/event', (session, event) => {
    if (!gateEnabled) return;
    if (!session || typeof session !== 'object') return;
    if (!event || event.type !== 'turn/end') return;
    const current = sessionStates.get(session) ?? initialGateState();
    if (current.terminated) return;
    const outcome = gateAfterTurnEnd(current, true);
    sessionStates.set(session, outcome.state);
  }, { global: true });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Termination gate for an abstract MAC case discussion. Reads current total conversation turn count and the supervisor-provided differential-stabilized judgment, then reports whether the next doctor turn is blocked by stabilization or the 13-turn hard limit. It does not make clinical judgments.',
    parameters: {
      type: 'object',
      properties: {
        discussionId: { type: 'string', minLength: 1 },
        turnCount: { type: 'integer', minimum: 0 },
        stabelized: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('mac-termination-gate: arguments must be an object');
      }
      const session = exec?.agent?.session;
      const useSession = session !== undefined && session !== null && typeof session === 'object';
      if (!useSession) {
        if (typeof args.discussionId !== 'string' || args.discussionId.length === 0) {
          throw new Error('mac-termination-gate: discussionId is required when no agent session is available');
        }
      } else if (args.discussionId !== undefined && (typeof args.discussionId !== 'string' || args.discussionId.length === 0)) {
        throw new Error('mac-termination-gate: discussionId must be a non-empty string when provided');
      }
      const current = useSession
        ? (sessionStates.get(session) ?? initialGateState())
        : (discussionStates.get(args.discussionId) ?? initialGateState());
      const outcome = evaluateTerminationGate(current, {
        turnCount: args.turnCount,
        stabelized: args.stabelized,
        gateEnabled
      });
      if (useSession) sessionStates.set(session, outcome.state);
      else discussionStates.set(args.discussionId, outcome.state);
      return {
        discussionId: useSession ? (session.id ?? args.discussionId ?? null) : args.discussionId,
        discussionState: outcome.discussionState,
        speechScheduleBlock: outcome.speechScheduleBlock,
        terminationCause: outcome.terminationCause,
        turnCount: outcome.turnCount
      };
    }
  });
}