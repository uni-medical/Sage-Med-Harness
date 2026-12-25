// LOCKED: false
export const name = 'evaluation-failure-fail-fast';
export const inject = ['tools'];
export const TOOL_NAME = 'evaluationFailFastControl';
export const FAULT_KINDS = ['infrastructure', 'judge'];

export function isEvaluationFaultKind(kind) {
  return FAULT_KINDS.includes(kind);
}

export function createEvaluationState() {
  return { faults: [], scores: [], denom: [], reported: false };
}

function isValidEvaluationState(state) {
  return state !== null && typeof state === 'object' && Array.isArray(state.faults) && Array.isArray(state.scores) && Array.isArray(state.denom) && typeof state.reported === 'boolean';
}

export function cloneEvaluationState(state) {
  if (!isValidEvaluationState(state)) throw new Error('Invalid evaluation state');
  return {
    faults: state.faults.map((fault) => ({ id: fault.id, kind: fault.kind, taskId: fault.taskId })),
    scores: state.scores.map((score) => ({ taskId: score.taskId, success: score.success, score: score.score })),
    denom: state.denom.slice(),
    reported: state.reported === true
  };
}

export function evaluationSessionKey(session) {
  const id = session && (session.id ?? session.sessionId);
  return typeof id === 'string' && id.length > 0 ? 'session:' + id : null;
}

function idOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function dataOf(event) {
  return event && event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
}

function taskIdOf(event, data) {
  return idOf(data.taskId) ?? idOf(event.taskId);
}

function addTask(denom, taskId) {
  if (taskId !== null && !denom.includes(taskId)) denom.push(taskId);
}

function blockError(operation, faults) {
  const list = faults.map((fault) => fault.kind + ':' + fault.id).join(', ');
  return 'evaluation-failure-fail-fast: unresolved infrastructure or judge fault(s) [' + list + '] block ' + operation + '; evaluation aborted without a zero-success score record or denominator removal.';
}

export function applyEvaluationEvent(state, event) {
  if (!isValidEvaluationState(state)) throw new Error('Invalid evaluation state');
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
    return { state, decision: { action: 'ignore', blocked: false, aborted: false, error: null } };
  }
  const data = dataOf(event);
  const taskId = taskIdOf(event, data);
  if (event.type === 'evaluation/task') {
    const next = cloneEvaluationState(state);
    addTask(next.denom, taskId);
    return { state: next, decision: { action: 'task-registered', blocked: false, aborted: false, error: null, taskId } };
  }
  if (event.type === 'evaluation/fault') {
    const kind = data.kind;
    if (!isEvaluationFaultKind(kind)) {
      return { state, decision: { action: 'ignore', blocked: false, aborted: false, error: null } };
    }
    const next = cloneEvaluationState(state);
    addTask(next.denom, taskId);
    const faultId = idOf(data.faultId) ?? idOf(event.faultId) ?? idOf(event.id) ?? 'unidentified';
    if (!next.faults.some((fault) => fault.id === faultId)) {
      next.faults.push({ id: faultId, kind, taskId });
    }
    return { state: next, decision: { action: 'fault-recorded', blocked: false, aborted: false, error: null, faultId, unresolvedFaultIds: next.faults.map((fault) => fault.id) } };
  }
  if (event.type === 'evaluation/fault-resolved') {
    const faultId = idOf(data.faultId) ?? idOf(event.faultId) ?? idOf(event.id);
    if (faultId === null) {
      return { state, decision: { action: 'ignore', blocked: false, aborted: false, error: null } };
    }
    const next = cloneEvaluationState(state);
    next.faults = next.faults.filter((fault) => fault.id !== faultId);
    return { state: next, decision: { action: 'fault-resolved', blocked: false, aborted: false, error: null, faultId, unresolvedFaultIds: next.faults.map((fault) => fault.id) } };
  }
  if (event.type === 'evaluation/score' || event.type === 'evaluation/report') {
    const next = cloneEvaluationState(state);
    addTask(next.denom, taskId);
    if (next.faults.length > 0) {
      const operation = event.type === 'evaluation/report' ? 'evaluation report' : 'evaluation score';
      return {
        state: next,
        decision: {
          action: event.type === 'evaluation/report' ? 'blocked-report' : 'blocked-score',
          blocked: true,
          aborted: true,
          error: blockError(operation, next.faults),
          taskId,
          unresolvedFaultIds: next.faults.map((fault) => fault.id)
        }
      };
    }
    if (event.type === 'evaluation/report') {
      next.reported = true;
      return { state: next, decision: { action: 'report-allowed', blocked: false, aborted: false, error: null, taskId } };
    }
    if (taskId !== null) {
      const record = {
        taskId,
        success: typeof data.success === 'boolean' ? data.success : null,
        score: typeof data.score === 'number' ? data.score : null
      };
      const index = next.scores.findIndex((score) => score.taskId === taskId);
      if (index >= 0) next.scores[index] = record;
      else next.scores.push(record);
    }
    return { state: next, decision: { action: taskId !== null ? 'score-recorded' : 'score-allowed', blocked: false, aborted: false, error: null, taskId } };
  }
  return { state, decision: { action: 'ignore', blocked: false, aborted: false, error: null } };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const noSessionKey = 'session:__no_session__';
  const keyFor = (session) => evaluationSessionKey(session) ?? noSessionKey;
  const getState = (key) => states.get(key) ?? createEvaluationState();
  const processEvent = (key, event) => {
    const state = getState(key);
    const result = applyEvaluationEvent(state, event);
    if (result.state !== state) states.set(key, result.state);
    return result.decision;
  };
  ctx.on('session/event', (session, event) => {
    if (event && (event.type === 'session/end' || event.type === 'session/closed')) {
      const key = evaluationSessionKey(session);
      if (key !== null) states.delete(key);
      return;
    }
    const decision = processEvent(keyFor(session), event);
    if (decision.aborted) throw new Error(decision.error);
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Apply abstract evaluation fault and scoring events for fail-fast handling. Uses synthetic state only.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['apply-event', 'reset-state'] },
        event: { type: 'object' },
        eventJson: { type: 'string' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const operation = args && typeof args.operation === 'string' ? args.operation : '';
      if (operation !== 'apply-event' && operation !== 'reset-state') throw new Error('Invalid operation');
      const session = exec && exec.agent ? exec.agent.session : null;
      const key = keyFor(session);
      if (operation === 'reset-state') {
        const fresh = createEvaluationState();
        states.set(key, fresh);
        return { reset: true, state: cloneEvaluationState(fresh) };
      }
      let event = args.event;
      if (!event || typeof event !== 'object' || Array.isArray(event)) {
        if (typeof args.eventJson === 'string') {
          try {
            event = JSON.parse(args.eventJson);
          } catch (error) {
            throw new Error('eventJson must be valid JSON');
          }
        } else {
          throw new Error('event or eventJson is required');
        }
      }
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('event must be an object');
      const decision = processEvent(key, event);
      return { decision, state: cloneEvaluationState(getState(key)) };
    }
  });
  ctx.effect(() => () => {
    states.clear();
  });
}