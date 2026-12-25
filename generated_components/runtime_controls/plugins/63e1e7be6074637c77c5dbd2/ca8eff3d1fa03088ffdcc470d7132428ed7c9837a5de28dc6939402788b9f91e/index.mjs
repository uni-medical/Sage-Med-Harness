// LOCKED: false
export const name = 'failure-stop-or-replan';
export const inject = ['tools'];
export const SERVICE_NAME = 'failureStopOrReplanService';
export const TOOL_NAME = 'failureStopOrReplan';
export const SESSION_EVENT_TYPE = 'failure-stop-or-replan/synthetic';
export const DEFAULT_SESSION_ID = '__failureStopOrReplan_default__';
const triggerKinds = new Set(['tool-failure', 'execution-condition-violation']);
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function asNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
function readWorkflowId(event, workflowState) {
  return asNonEmptyString(event?.workflowId) ?? asNonEmptyString(workflowState?.workflowId);
}
function readStepId(event, workflowState) {
  return asNonEmptyString(event?.stepId) ?? asNonEmptyString(workflowState?.currentStepId);
}
function snapshot(value) {
  return value === null || typeof value === 'undefined' ? null : JSON.parse(JSON.stringify(value));
}
function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
}
function parseJsonObject(value, field) {
  if (typeof value === 'string') {
    let parsed;
    try { parsed = JSON.parse(value); } catch { throw new TypeError(`${field} must be an object or JSON object string`); }
    if (!isPlainObject(parsed)) throw new TypeError(`${field} must be an object`);
    return parsed;
  }
  if (!isPlainObject(value)) throw new TypeError(`${field} must be an object`);
  return value;
}
export function isFailureStopOrReplanTrigger(event) {
  return isPlainObject(event) && typeof event.kind === 'string' && triggerKinds.has(event.kind);
}
export function decideFailureDisposition(input) {
  if (!isPlainObject(input)) throw new TypeError('input must be an object');
  const { event, workflowState, alternativeStepAvailable } = input;
  if (!isPlainObject(event)) throw new TypeError('event must be an object');
  if (typeof event.kind !== 'string' || event.kind.length === 0) throw new TypeError('event.kind must be a non-empty string');
  if (!isPlainObject(workflowState)) throw new TypeError('workflowState must be an object');
  if (typeof alternativeStepAvailable !== 'boolean') throw new TypeError('alternativeStepAvailable must be a boolean');
  const trigger = event.kind;
  const workflowId = readWorkflowId(event, workflowState);
  const stepId = readStepId(event, workflowState);
  if (!triggerKinds.has(trigger)) {
    return {
      triggered: false,
      disposition: 'no-action',
      trigger,
      workflowId,
      stepId,
      continueOriginalStep: null,
      originalStepBlocked: workflowState.originalStepBlocked === true,
      stopDiagnostic: null,
      revysedPlan: null,
      workflowState: { ...workflowState }
    };
  }
  if (alternativeStepAvailable) {
    return {
      triggered: true,
      disposition: 'revise-plan',
      trigger,
      workflowId,
      stepId,
      continueOriginalStep: false,
      originalStepBlocked: true,
      stopDiagnostic: null,
      revysedPlan: {
        kind: 'revised-plan',
        status: 'replan-requested',
        workflowId,
        fromStepId: stepId,
        trigger,
        originalStepBlocked: true
      },
      workflowState: {
        ...workflowState,
        status: 'replan-requested',
        originalStepBlocked: true,
        lastDisposition: 'revise-plan',
        lastTrigger: trigger,
        lastStepId: stepId,
        revisionFromStepId: stepId
      }
    };
  }
  const toolName = asNonEmptyString(event.toolName);
  const detail = asNonEmptyString(event.message) ?? (trigger === 'tool-failure' ? 'tool execution failed' : 'execution condition violated');
  const location = stepId ? ` at step ${stepId}` : '';
  const toolPart = toolName ? ` in tool ${toolName}` : '';
  const diagnostic = {
    kind: 'stop-diagnostic',
    code: trigger,
    workflowId,
    stepId,
    toolName,
    message: `Workflow stopped: ${trigger}${toolPart}${location}: ${detail}`
  };
  return {
    triggered: true,
    disposition: 'stop',
    trigger,
    workflowId,
    stepId,
    continueOriginalStep: false,
    originalStepBlocked: true,
    stopDiagnostic: diagnostic,
    revysedPlan: null,
    workflowState: {
      ...workflowState,
      status: 'stopped',
      originalStepBlocked: true,
      lastDisposition: 'stop',
      lastTrigger: trigger,
      lastStepId: stepId
    }
  };
}
export function extractSessionEventTrigger(event) {
  if (!isPlainObject(event) || event.type !== SESSION_EVENT_TYPE) return null;
  let payload = event.payload;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return null; }
  }
  if (!isPlainObject(payload)) payload = event;
  const eventObject = isPlainObject(payload.event) ? payload.event : payload;
  if (!isPlainObject(eventObject) || typeof eventObject.kind !== 'string' || eventObject.kind.length === 0) return null;
  if (!isPlainObject(payload.workflowState)) return null;
  if (typeof payload.alternativeStepAvailable !== 'boolean') return null;
  return {
    event: eventObject,
    workflowState: payload.workflowState,
    alternativeStepAvailable: payload.alternativeStepAvailable
  };
}
export function apply(ctx, config = {}) {
  const sessionStates = new Map();
  function submit(sessionId, input) {
    requireSessionId(sessionId);
    const result = decideFailureDisposition(input);
    if (result.triggered) sessionStates.set(sessionId, snapshot(result));
    return result;
  }
  function getLast(sessionId) {
    requireSessionId(sessionId);
    const stored = sessionStates.get(sessionId);
    return stored ? snapshot(stored) : null;
  }
  function getWorkflowState(sessionId) {
    const last = getLast(sessionId);
    return last ? last.workflowState : null;
  }
  function clearSession(sessionId) {
    requireSessionId(sessionId);
    return sessionStates.delete(sessionId);
  }
  const service = { submit, getLast, getWorkflowState, clear: clearSession };
  ctx.provide(SERVICE_NAME, service);
  ctx.tools.register({
    name: TOOL_NAME,
    description: '提交合成工作流失败或执行条件违反事件，返回停止诊断或计划修订触发结果；不执行真实工作流。',
    parameters: {
      type: 'object',
      properties: {
        event: { type: 'object', description: '合成工具失败或执行条件违反事件' },
        workflowState: { type: 'object', description: '合成工作流状态' },
        alternativeStepAvailable: { type: 'boolean', description: '是否存在替代有效步骤的合成标志' }
      },
      required: ['event', 'workflowState', 'alternativeStepAvailable']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) throw new TypeError('arguments must be an object');
      const event = parseJsonObject(args.event, 'event');
      const workflowState = parseJsonObject(args.workflowState, 'workflowState');
      if (typeof args.alternativeStepAvailable !== 'boolean') throw new TypeError('alternativeStepAvailable must be a boolean');
      const sessionId = asNonEmptyString(exec?.agent?.session?.id) ?? DEFAULT_SESSION_ID;
      return submit(sessionId, { event, workflowState, alternativeStepAvailable: args.alternativeStepAvailable });
    }
  });
  ctx.on('session/event', (session, event) => {
    const sessionId = asNonEmptyString(session?.id);
    if (!sessionId) return;
    const input = extractSessionEventTrigger(event);
    if (!input) return;
    try {
      submit(sessionId, input);
    } catch {
    }
  }, { global: true });
  ctx.effect(() => () => {
    sessionStates.clear();
  });
}
