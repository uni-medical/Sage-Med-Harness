// LOCKED: false
export const name = 'interactive-info-withholding-plugin';
export const inject = ['systemPrompt'];

const SERVICE_NAME = 'interactiveInfoWithholding';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function copyJson(value) {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

export function createStageState(init) {
  if (!init || !isNonEmptyString(init.stageId)) {
    throw new Error('createStageState: missing stageId');
  }
  if (!isNonEmptyString(init.sessionId)) {
    throw new Error('createStageState: missing sessionId');
  }
  if (init.clinicalEvents !== undefined && !Array.isArray(init.clinicalEvents)) {
    throw new Error('createStageState: clinicalEvents must be an array');
  }
  const clinicalEvents = init.clinicalEvents === undefined
    ? []
    : init.clinicalEvents.map((event) => copyJson(event));
  return {
    stageId: init.stageId,
    sessionId: init.sessionId,
    clinicalEvents,
    callEntries: new Map(),
    pendingBySeq: new Map(),
    nextCallSeq: 0,
    nextCommitSeq: 0,
    pairs: []
  };
}

export function observationForStage(state) {
  if (!state || !Array.isArray(state.pairs)) return [];
  return state.pairs.map((pair) => ({
    query: copyJson(pair.query),
    response: copyJson(pair.response)
  }));
}

export function recordToolCall(state, event) {
  if (!state || !(state.callEntries instanceof Map)) {
    return { ok: false, reason: 'invalid stage state' };
  }
  if (!event || !isNonEmptyString(event.callId)) {
    return { ok: false, reason: 'missing callId' };
  }
  if (event.query === undefined) {
    return { ok: false, reason: 'missing query' };
  }
  if (state.callEntries.has(event.callId)) {
    return { ok: false, reason: 'duplicate tool call' };
  }
  const seq = state.nextCallSeq;
  state.nextCallSeq += 1;
  state.callEntries.set(event.callId, {
    seq,
    query: copyJson(event.query),
    response: undefined,
    hasResponse: false
  });
  state.pendingBySeq.set(seq, event.callId);
  return { ok: true, seq, observation: observationForStage(state) };
}

export function recordToolResponse(state, event) {
  if (!state || !(state.callEntries instanceof Map)) {
    return { ok: false, reason: 'invalid stage state' };
  }
  if (!event || !isNonEmptyString(event.callId)) {
    return { ok: false, reason: 'missing callId' };
  }
  if (event.response === undefined) {
    return { ok: false, reason: 'missing response' };
  }
  const entry = state.callEntries.get(event.callId);
  if (!entry) {
    return { ok: false, reason: 'unknown callId' };
  }
  if (entry.hasResponse) {
    return { ok: false, reason: 'duplicate tool response' };
  }
  entry.response = copyJson(event.response);
  entry.hasResponse = true;
  let committed = 0;
  while (true) {
    const callId = state.pendingBySeq.get(state.nextCommitSeq);
    if (callId === undefined) break;
    const current = state.callEntries.get(callId);
    if (!current || !current.hasResponse) break;
    state.pairs.push({
      query: copyJson(current.query),
      response: copyJson(current.response)
    });
    state.pendingBySeq.delete(state.nextCommitSeq);
    state.nextCommitSeq += 1;
    committed += 1;
  }
  return { ok: true, committed, observation: observationForStage(state) };
}

export function renderStageObservation(state, mode = 'withhold') {
  if (mode === 'withhold') {
    return 'interactive_observation=' + JSON.stringify(observationForStage(state));
  }
  if (mode === 'direct') {
    const events = state && Array.isArray(state.clinicalEvents) ? state.clinicalEvents : [];
    return 'interactive_observation_direct=' + JSON.stringify(events);
  }
  throw new Error('renderStageObservation: unknown mode ' + mode);
}

export function apply(ctx, config = {}) {
  const stageStates = new Map();
  const activeBySession = new Map();
  let activeStageId = null;

  function openStage(input) {
    let state;
    try {
      state = createStageState(input);
    } catch (error) {
      return { ok: false, reason: error && error.message ? error.message : 'invalid stage input' };
    }
    stageStates.set(state.stageId, state);
    activeBySession.set(state.sessionId, state.stageId);
    activeStageId = state.stageId;
    return { ok: true, stageId: state.stageId, observation: observationForStage(state) };
  }

  function recordCall(input) {
    if (!input || !isNonEmptyString(input.stageId)) {
      return { ok: false, reason: 'missing stageId' };
    }
    const state = stageStates.get(input.stageId);
    if (!state) return { ok: false, reason: 'unknown stageId' };
    return recordToolCall(state, { callId: input.callId, query: input.query });
  }

  function recordResponse(input) {
    if (!input || !isNonEmptyString(input.stageId)) {
      return { ok: false, reason: 'missing stageId' };
    }
    const state = stageStates.get(input.stageId);
    if (!state) return { ok: false, reason: 'unknown stageId' };
    return recordToolResponse(state, { callId: input.callId, response: input.response });
  }

  function getObservation(input) {
    if (!input || !isNonEmptyString(input.stageId)) {
      return { ok: false, reason: 'missing stageId' };
    }
    const state = stageStates.get(input.stageId);
    if (!state) return { ok: false, reason: 'unknown stageId' };
    return {
      ok: true,
      observation: observationForStage(state),
      rendered: renderStageObservation(state, 'withhold')
    };
  }

  function activateStage(input) {
    if (!input || !isNonEmptyString(input.stageId)) {
      return { ok: false, reason: 'missing stageId' };
    }
    const state = stageStates.get(input.stageId);
    if (!state) return { ok: false, reason: 'unknown stageId' };
    activeBySession.set(state.sessionId, state.stageId);
    activeStageId = state.stageId;
    return { ok: true, stageId: state.stageId };
  }

  function closeStage(input) {
    if (!input || !isNonEmptyString(input.stageId)) {
      return { ok: false, reason: 'missing stageId' };
    }
    const removed = stageStates.delete(input.stageId);
    for (const pair of activeBySession) {
      if (pair[1] === input.stageId) activeBySession.delete(pair[0]);
    }
    if (activeStageId === input.stageId) activeStageId = null;
    return removed ? { ok: true } : { ok: false, reason: 'unknown stageId' };
  }

  ctx.provide(SERVICE_NAME, {
    openStage,
    recordToolCall: recordCall,
    recordToolResponse: recordResponse,
    getObservation,
    activateStage,
    closeStage
  });

  ctx.systemPrompt.section({
    name: 'interactive-info-withholding-observation',
    order: 900,
    text: (assembleCtx) => {
      const sessionId = assembleCtx?.session?.id
        ?? assembleCtx?.sessionId
        ?? assembleCtx?.agent?.session?.id
        ?? assembleCtx?.agent?.sessionId
        ?? null;
      let state = null;
      if (isNonEmptyString(sessionId)) {
        const mapped = activeBySession.get(sessionId);
        state = mapped ? (stageStates.get(mapped) ?? null) : null;
      } else if (isNonEmptyString(activeStageId)) {
        state = stageStates.get(activeStageId) ?? null;
      }
      return state ? renderStageObservation(state, 'withhold') : '';
    }
  });

  ctx.effect(() => () => {
    stageStates.clear();
    activeBySession.clear();
    activeStageId = null;
  });
}
