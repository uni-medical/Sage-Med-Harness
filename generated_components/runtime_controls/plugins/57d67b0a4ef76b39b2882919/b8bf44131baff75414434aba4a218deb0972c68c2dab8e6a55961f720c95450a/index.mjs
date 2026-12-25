// LOCKED: false
export const name = 'automl-periodic-hyperparameter-tuning';
export const inject = [];
export const ITERATION_PERIOD = 5;
export const TOP_FUNCTION_NUMBER = 3;
export const TRIALS_PER_FUNCTION = 24;
const CALL_EVENT = 'automlPeriodic/call';

export function validFunctionRecord(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record.id !== 'string' || record.id.trim().length === 0) return false;
  return Number.isFinite(record.score);
}

export function createState() {
  return { iteration: 0, enabled: false, functions: [] };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function cloneFunctionRecord(record) {
  if (!validFunctionRecord(record)) throw new TypeError('function record must have a non-empty string id and a finite numeric score');
  return cloneJson(record);
}

export function selectTopFunctions(functions) {
  if (!Array.isArray(functions)) throw new TypeError('functions must be an array');
  for (const record of functions) {
    if (!validFunctionRecord(record)) throw new TypeError('function record must have a non-empty string id and a finite numeric score');
  }
  if (functions.length < TOP_FUNCTION_NUMBER) return null;
  const ranked = functions.map((record, index) => ({ record, index }));
  ranked.sort((left, right) => {
    if (right.record.score !== left.record.score) return right.record.score - left.record.score;
    return left.index - right.index;
  });
  return ranked.slice(0, TOP_FUNCTION_NUMBER).map((item) => cloneJson(item.record));
}

export function stepIteration(state) {
  const base = state ?? createState();
  const previous = Number.isFinite(base.iteration) && base.iteration >= 0 ? base.iteration : 0;
  const iteration = previous + 1;
  const nextState = { ...base, iteration };
  if (base.enabled !== true) return { state: nextState, request: null, outcome: 'disabled' };
  if (iteration % ITERATION_PERIOD !== 0) return { state: nextState, request: null, outcome: 'off-period' };
  const selected = selectTopFunctions(base.functions ?? []);
  if (selected === null) return { state: nextState, request: null, outcome: 'insufficient-functions' };
  return {
    state: nextState,
    request: { type: 'automl-call', task: 'hyperparameter-tuning', iteration, trialsPerFunction: TRIALS_PER_FUNCTION, functions: selected },
    outcome: 'call'
  };
}

export function apply(ctx, config = {}) {
  const sessions = new Map();

  const requireSessionId = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) throw new TypeError('sessionId must be a non-empty string');
    return sessionId;
  };

  const ensureSession = (sessionId) => {
    let sessionState = sessions.get(sessionId);
    if (!sessionState) {
      sessionState = { ...createState(), lastCall: null };
      sessions.set(sessionId, sessionState);
    }
    return sessionState;
  };

  const advanceSession = (sessionId) => {
    const id = requireSessionId(sessionId);
    const before = ensureSession(id);
    const decision = stepIteration(before);
    const next = { ...decision.state, lastCall: before.lastCall };
    let call = null;
    if (decision.request !== null) {
      call = { ...decision.request, callId: globalThis.crypto.randomUUID(), sessionId: id };
      next.lastCall = call;
    }
    sessions.set(id, next);
    if (call !== null) ctx.emit(CALL_EVENT, cloneJson(call));
    return call === null ? null : cloneJson(call);
  };

  const readSnapshot = (sessionId) => {
    const id = requireSessionId(sessionId);
    const sessionState = sessions.get(id);
    if (!sessionState) return { ...createState(), lastCall: null };
    return {
      iteration: sessionState.iteration,
      enabled: sessionState.enabled,
      functions: cloneJson(sessionState.functions),
      lastCall: sessionState.lastCall === null ? null : cloneJson(sessionState.lastCall)
    };
  };

  const service = {
    setEnabled(sessionId, enabled) {
      const id = requireSessionId(sessionId);
      if (typeof enabled !== 'boolean') throw new TypeError('enable flag must be a boolean');
      const sessionState = ensureSession(id);
      sessions.set(id, { ...sessionState, enabled });
    },
    setFunctionBank(sessionId, functions) {
      const id = requireSessionId(sessionId);
      if (!Array.isArray(functions)) throw new TypeError('functions must be an array');
      const bank = functions.map((record) => cloneFunctionRecord(record));
      const sessionState = ensureSession(id);
      sessions.set(id, { ...sessionState, functions: bank });
    },
    addFunction(sessionId, record) {
      const id = requireSessionId(sessionId);
      const cloned = cloneFunctionRecord(record);
      const sessionState = ensureSession(id);
      sessions.set(id, { ...sessionState, functions: [...sessionState.functions, cloned] });
    },
    recordIteration(sessionId) {
      return advanceSession(sessionId);
    },
    getSnapshot(sessionId) {
      return readSnapshot(sessionId);
    },
    clearSession(sessionId) {
      const id = requireSessionId(sessionId);
      sessions.delete(id);
    }
  };

  ctx.provide('automlPeriodic', service);
  ctx.effect(() => () => {
    sessions.clear();
  });
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string') return;
    if (event?.type === 'session/end') {
      sessions.delete(sessionId);
      return;
    }
    if (event?.type !== 'turn/end') return;
    if (!sessions.has(sessionId)) return;
    advanceSession(sessionId);
  }, { global: true });
}
