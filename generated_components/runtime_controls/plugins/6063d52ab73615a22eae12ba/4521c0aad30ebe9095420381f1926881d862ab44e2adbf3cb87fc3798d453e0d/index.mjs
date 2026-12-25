// LOCKED: false
export const name = 'subtask-retry-routing-control';
export const inject = ['tools'];

const TOOL_NAME = 'subtask_retry_routing_submit';
const SERVICE_NAME = 'subtaskRetryRoutingControl';
const DEFAULT_KEY = '__default__';
const DECISIONS = ['continue', 'redo', 'fix', 'alter plan'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copyAction(action) {
  if (!isPlainObject(action)) return null;
  const copy = { ...action };
  if (Array.isArray(action.failureFeedback)) copy.failureFeedback = action.failureFeedback.slice();
  return copy;
}

function copyState(state) {
  const source = isPlainObject(state) ? state : {};
  return {
    currentSubtaskIndex: Number.isInteger(source.currentSubtaskIndex) ? source.currentSubtaskIndex : null,
    totalSubtasks: Number.isInteger(source.totalSubtasks) ? source.totalSubtasks : null,
    allSubtasksCompleted: source.allSubtasksCompleted === true,
    failureFeedback: Array.isArray(source.failureFeedback) ? source.failureFeedback.slice() : [],
    stopped: source.stopped === true,
    stopReason: typeof source.stopReason === 'string' ? source.stopReason : null,
    lastAction: copyAction(source.lastAction)
  };
}

export function createInitialRoutingState() {
  return {
    currentSubtaskIndex: null,
    totalSubtasks: null,
    allSubtasksCompleted: false,
    failureFeedback: [],
    stopped: false,
    stopReason: null,
    lastAction: null
  };
}

function blockedAction(code, reason, missingConfig) {
  const action = { kind: 'blocked', code, reason };
  if (missingConfig) action.missingConfig = missingConfig;
  return action;
}

export function reduceRouting(state, event, options = {}) {
  const base = isPlainObject(state) ? copyState(state) : createInitialRoutingState();
  if (!isPlainObject(event)) {
    return { state: base, action: blockedAction('invalid_event', 'event must be a JSON object') };
  }
  const conf = isPlainObject(options) ? options : {};
  if (event.reset !== undefined && typeof event.reset !== 'boolean') {
    return { state: base, action: blockedAction('invalid_reset_flag', 'reset must be a boolean') };
  }
  let working = event.reset === true ? createInitialRoutingState() : base;
  if (working.stopped === true) {
    return { state: base, action: blockedAction('terminal_stopped', 'routing has stopped; submit reset:true to start a new sequence') };
  }
  let current = working.currentSubtaskIndex;
  if (event.currentSubtaskIndex !== undefined) {
    if (!Number.isInteger(event.currentSubtaskIndex) || event.currentSubtaskIndex < 0) {
      return { state: base, action: blockedAction('invalid_subtask_state', 'currentSubtaskIndex must be a non-negative integer') };
    }
    current = event.currentSubtaskIndex;
  }
  let total = working.totalSubtasks;
  if (event.totalSubtasks !== undefined) {
    if (!Number.isInteger(event.totalSubtasks) || event.totalSubtasks < 1) {
      return { state: base, action: blockedAction('invalid_subtask_state', 'totalSubtasks must be a positive integer') };
    }
    total = event.totalSubtasks;
  }
  if (!Number.isInteger(current) || !Number.isInteger(total)) {
    return {
      state: base,
      action: blockedAction('missing_subtask_state', 'currentSubtaskIndex and totalSubtasks are required', Number.isInteger(total) ? 'currentSubtaskIndex' : 'totalSubtasks')
    };
  }
  if (current < 0 || total < 1) {
    return { state: base, action: blockedAction('invalid_subtask_state', 'currentSubtaskIndex must be >= 0 and totalSubtasks must be >= 1') };
  }
  if (current >= total) {
    return { state: base, action: blockedAction('subtask_index_out_of_range', 'currentSubtaskIndex must be less than totalSubtasks') };
  }
  let completed = working.allSubtasksCompleted === true;
  if (event.allSubtasksCompleted !== undefined) {
    if (typeof event.allSubtasksCompleted !== 'boolean') {
      return { state: base, action: blockedAction('invalid_all_subtasks_completed', 'allSubtasksCompleted must be a boolean') };
    }
    completed = event.allSubtasksCompleted;
  }
  let validationFailed = null;
  if (event.validationFailed !== undefined) {
    if (typeof event.validationFailed !== 'boolean') {
      return { state: base, action: blockedAction('invalid_validation_result', 'validationFailed must be a boolean') };
    }
    validationFailed = event.validationFailed;
  }
  let decision = null;
  if (event.routerDecision !== undefined && event.routerDecision !== null) {
    if (typeof event.routerDecision !== 'string' || !DECISIONS.includes(event.routerDecision)) {
      return { state: base, action: blockedAction('invalid_router_decision', 'routerDecision must be continue, redo, fix, or alter plan') };
    }
    decision = event.routerDecision;
  }
  let feedback = working.failureFeedback.slice();
  if (event.failureFeedback !== undefined) {
    if (Array.isArray(event.failureFeedback)) feedback = feedback.concat(event.failureFeedback);
    else feedback.push(event.failureFeedback);
  }
  const nextBase = {
    currentSubtaskIndex: current,
    totalSubtasks: total,
    allSubtasksCompleted: completed,
    failureFeedback: feedback,
    stopped: false,
    stopReason: null,
    lastAction: null
  };
  if (completed || decision === 'alter plan') {
    let reason = 'alter_plan';
    if (completed && decision === 'alter plan') reason = 'all_subtasks_completed_and_alter_plan';
    else if (completed) reason = 'all_subtasks_completed';
    const action = { kind: 'stop', reason, lastCompletedSubtaskIndex: current };
    return { state: { ...nextBase, stopped: true, stopReason: reason, lastAction: action }, action };
  }
  if (validationFailed === true) {
    if (decision === 'fix') {
      if (conf.conflictPriority !== 'redo' && conf.conflictPriority !== 'fix') {
        return {
          state: base,
          action: blockedAction('ambiguous_validation_failure_and_fix', 'validation failed while routerDecision is fix; set config.conflictPriority to redo or fix', 'conflictPriority')
        };
      }
      if (conf.conflictPriority === 'fix') {
        const action = { kind: 'fix', subtaskIndex: current, failureFeedback: feedback.slice(), reason: 'validation_failed_and_router_fix' };
        return { state: { ...nextBase, lastAction: action }, action };
      }
    }
    const action = { kind: 'redo', subtaskIndex: current, failureFeedback: feedback.slice(), reason: 'validation_failed' };
    return { state: { ...nextBase, lastAction: action }, action };
  }
  if (decision === 'redo') {
    const action = { kind: 'redo', subtaskIndex: current, failureFeedback: feedback.slice(), reason: 'router_redo' };
    return { state: { ...nextBase, lastAction: action }, action };
  }
  if (decision === 'fix') {
    if (validationFailed !== false) {
      return { state: base, action: blockedAction('missing_validation_result', 'R=fix requires validationFailed=false to rule out the validation-failure branch') };
    }
    const action = { kind: 'fix', subtaskIndex: current, failureFeedback: feedback.slice(), reason: 'router_fix' };
    return { state: { ...nextBase, lastAction: action }, action };
  }
  if (decision === 'continue') {
    if (validationFailed !== false) {
      return { state: base, action: blockedAction('missing_validation_result', 'R=continue requires validationFailed=false') };
    }
    const nextIndex = current + 1;
    if (nextIndex >= total) {
      return { state: base, action: blockedAction('no_next_subtask', 'no next subtask exists; all-subtask completion was not asserted') };
    }
    const action = { kind: 'continue', fromSubtaskIndex: current, nextSubtaskIndex: nextIndex, totalSubtasks: total };
    return { state: { ...nextBase, currentSubtaskIndex: nextIndex, failureFeedback: [], lastAction: action }, action };
  }
  return { state: base, action: blockedAction('missing_router_decision', 'routerDecision is required when no stop or validation-failure branch applies') };
}

function sessionIdOfAgent(agent) {
  const sid = agent?.session?.id;
  if (typeof sid === 'string' && sid.length > 0) return sid;
  const aid = agent?.id;
  if (typeof aid === 'string' && aid.length > 0) return aid;
  return null;
}

function formatRoutingInstruction(action) {
  if (action.kind === 'redo') {
    return `[subtask-routing] R=redo: redo subtask ${action.subtaskIndex}. Prior failure feedback: ${JSON.stringify(action.failureFeedback)}`;
  }
  if (action.kind === 'fix') {
    return `[subtask-routing] R=fix: fix subtask ${action.subtaskIndex}. Prior failure feedback: ${JSON.stringify(action.failureFeedback)}`;
  }
  if (action.kind === 'continue') {
    return `[subtask-routing] R=continue: proceed to subtask ${action.nextSubtaskIndex}.`;
  }
  if (action.kind === 'stop') {
    return `[subtask-routing] stop: ${action.reason}`;
  }
  return `[subtask-routing] ${action.kind}`;
}

export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const conflictPriority = cfg.conflictPriority;
  if (conflictPriority !== undefined && conflictPriority !== 'redo' && conflictPriority !== 'fix') {
    throw new Error('subtask-retry-routing-control: config.conflictPriority must be "redo" or "fix"');
  }
  if (cfg.autoDrive !== undefined && typeof cfg.autoDrive !== 'boolean') {
    throw new Error('subtask-retry-routing-control: config.autoDrive must be a boolean');
  }
  if (cfg.maxAutoTurns !== undefined && (!Number.isInteger(cfg.maxAutoTurns) || cfg.maxAutoTurns < 1)) {
    throw new Error('subtask-retry-routing-control: config.maxAutoTurns must be a positive integer');
  }
  const autoRequested = cfg.autoDrive === true;
  const maxAutoTurns = autoRequested && Number.isInteger(cfg.maxAutoTurns) && cfg.maxAutoTurns >= 1 ? cfg.maxAutoTurns : null;
  const autoEnabled = autoRequested && maxAutoTurns !== null;
  const missingAutoConfig = autoRequested && maxAutoTurns === null ? 'maxAutoTurns' : null;

  const states = new Map();
  const pending = new Map();
  const trackedAgents = new Map();
  const autoTurns = new Map();
  const autoErrors = new Map();

  const hostAutomationInfo = (key) => {
    if (!autoRequested) return { enabled: false };
    if (!autoEnabled) return { enabled: false, missingConfig: missingAutoConfig };
    const info = { enabled: true, autoTurns: autoTurns.get(key) ?? 0, maxAutoTurns };
    const error = autoErrors.get(key);
    if (error) info.lastError = error;
    return info;
  };

  const cleanTrackedAgent = (key) => {
    const agent = trackedAgents.get(key);
    trackedAgents.delete(key);
    if (!agent) return;
    const sid = agent?.session?.id;
    if (typeof sid === 'string' && sid.length > 0) trackedAgents.delete(sid);
    const aid = agent?.id;
    if (typeof aid === 'string' && aid.length > 0) trackedAgents.delete(aid);
  };

  const submitFor = (key, inputEvent) => {
    const previous = states.get(key) ?? createInitialRoutingState();
    const reduction = reduceRouting(previous, inputEvent, { conflictPriority });
    if (reduction.action.kind === 'blocked') {
      return { action: reduction.action, state: copyState(previous), hostAutomation: hostAutomationInfo(key) };
    }
    const nextState = reduction.state;
    states.set(key, nextState);
    if (isPlainObject(inputEvent) && inputEvent.reset === true) {
      autoTurns.delete(key);
      autoErrors.delete(key);
    }
    if (reduction.action.kind === 'stop') {
      pending.delete(key);
      autoTurns.delete(key);
      autoErrors.delete(key);
      cleanTrackedAgent(key);
    } else if (autoEnabled) {
      pending.set(key, reduction.action);
    } else {
      pending.delete(key);
    }
    return { action: reduction.action, state: copyState(nextState), hostAutomation: hostAutomationInfo(key) };
  };

  ctx.provide(SERVICE_NAME, {
    submit: (sessionId, event) => submitFor(typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_KEY, event),
    getState: (sessionId) => {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_KEY;
      const state = states.get(key);
      return state ? copyState(state) : null;
    },
    reset: (sessionId) => {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_KEY;
      states.delete(key);
      pending.delete(key);
      autoTurns.delete(key);
      autoErrors.delete(key);
      return true;
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Submit one synthetic subtask-routing event to the subtask-retry-routing-control state machine. Returns the selected routing command (redo, fix, continue, stop, or blocked).',
    parameters: {
      type: 'object',
      properties: {
        routerDecision: { type: 'string', enum: ['continue', 'redo', 'fix', 'alter plan'] },
        validationFailed: { type: 'boolean' },
        allSubtasksCompleted: { type: 'boolean' },
        currentSubtaskIndex: { type: 'integer', minimum: 0 },
        totalSubtasks: { type: 'integer', minimum: 1 },
        failureFeedback: {},
        reset: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agent = exec?.agent;
      const key = sessionIdOfAgent(agent) ?? DEFAULT_KEY;
      if (autoEnabled && agent && key !== DEFAULT_KEY) {
        trackedAgents.set(key, agent);
        const aid = agent?.id;
        if (typeof aid === 'string' && aid.length > 0) trackedAgents.set(aid, agent);
      }
      return submitFor(key, args);
    }
  });

  if (autoEnabled) {
    ctx.on('agent/created', (payload) => {
      const agent = payload?.agent;
      const sid = sessionIdOfAgent(agent);
      if (!sid) return;
      trackedAgents.set(sid, agent);
      const aid = agent?.id;
      if (typeof aid === 'string' && aid.length > 0) trackedAgents.set(aid, agent);
    }, { global: true });
  }

  ctx.on('session/event', (session, event) => {
    if (!autoEnabled) return;
    if (!event || event.type !== 'turn/end') return;
    const sid = typeof session?.id === 'string' && session.id.length > 0 ? session.id : null;
    if (!sid) return;
    const action = pending.get(sid);
    if (!action) return;
    pending.delete(sid);
    const agent = trackedAgents.get(sid);
    if (!agent || typeof agent.followup !== 'function') {
      autoErrors.set(sid, 'agent unavailable; cannot followup');
      return;
    }
    const used = autoTurns.get(sid) ?? 0;
    if (used >= maxAutoTurns) {
      autoErrors.set(sid, 'maxAutoTurns reached');
      return;
    }
    autoTurns.set(sid, used + 1);
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: formatRoutingInstruction(action) }]
      });
      autoErrors.delete(sid);
    } catch (error) {
      autoTurns.set(sid, used);
      autoErrors.set(sid, `followup failed: ${error?.message ?? String(error)}`);
    }
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    pending.clear();
    trackedAgents.clear();
    autoTurns.clear();
    autoErrors.clear();
  });
}
