// LOCKED: false
export const name = 'reuse-standard-dispatch';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'reuse-standard-dispatch';
export const DEFAULT_SESSION_KEY = 'no-session';
const LINE_BREAK = String.fromCharCode(10);
const SEP = LINE_BREAK + LINE_BREAK;
function normalizeIdentifier(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(label + ' must be a non-empty string');
  }
  return value.trim();
}
export function createDispatchState() {
  return { sessions: {} };
}
export function makeStepKey(phase, stepId) {
  return JSON.stringify([phase, stepId]);
}
export function buildDispatchInstruction(phase, stepId, dispatchRequest) {
  const p = normalizeIdentifier(phase, 'phase');
  const s = normalizeIdentifier(stepId, 'stepId');
  if (typeof dispatchRequest !== 'string' || dispatchRequest.trim() === '') {
    throw new Error('dispatchRequest must be a non-empty string');
  }
  return 'canonical-dispatch:v1 phase=' + p + ' step=' + s + ' :: ' + dispatchRequest.trim();
}
export function composePrompt(basePrompt, instruction) {
  if (typeof basePrompt !== 'string') {
    throw new Error('basePrompt must be a string');
  }
  if (!instruction) {
    return basePrompt;
  }
  if (basePrompt === '') {
    return instruction;
  }
  return basePrompt + SEP + instruction;
}
export function readActiveInstruction(state, sessionKey) {
  if (!state || !state.sessions) {
    return '';
  }
  const sk = typeof sessionKey === 'string' && sessionKey !== '' ? sessionKey : DEFAULT_SESSION_KEY;
  const session = state.sessions[sk];
  if (!session || !session.activeStepKey) {
    return '';
  }
  const record = session.steps[session.activeStepKey];
  return record && typeof record.dispatchInstruction === 'string' ? record.dispatchInstruction : '';
}
export function sessionKeyFromAssemble(assembleCtx) {
  const id = assembleCtx?.sessionId ?? assembleCtx?.session?.id ?? assembleCtx?.agent?.session?.id;
  if (id === undefined || id === null || id === '') {
    return DEFAULT_SESSION_KEY;
  }
  return 'session:' + String(id);
}
function sessionKeyFromExec(exec) {
  const id = exec?.agent?.session?.id ?? exec?.session?.id;
  if (id === undefined || id === null || id === '') {
    return DEFAULT_SESSION_KEY;
  }
  return 'session:' + String(id);
}
function replaceSession(state, sessionKey, session) {
  return { sessions: { ...state.sessions, [sessionKey]: session } };
}
function recordResult(mode, record, basePrompt, reused, created) {
  return {
    mode,
    phase: record.phase,
    stepId: record.stepId,
    stepKey: record.stepKey,
    promp: composePrompt(basePrompt, record.dispatchInstruction),
    dispatchInstruction: record.dispatchInstruction,
    reused,
    created,
    recordFound: true,
    recordVersion: record.version
  };
}
function defaultResult(mode, phase, stepId, stepKey, basePrompt, recordFound, recordVersion) {
  return {
    mode,
    phase,
    stepId,
    stepKey,
    promp: basePrompt,
    dispatchInstruction: null,
    reused: false,
    created: false,
    recordFound,
    recordVersion
  };
}
export function applyDispatchEvent(state, sessionKey, event, options = {}) {
  const current = state && typeof state === 'object' && state.sessions && typeof state.sessions === 'object'
    ? state
    : createDispatchState();
  const sk = typeof sessionKey === 'string' && sessionKey !== '' ? sessionKey : DEFAULT_SESSION_KEY;
  if (!event || typeof event !== 'object') {
    throw new Error('event must be an object');
  }
  const mode = event.mode;
  if (mode !== 'dispatch' && mode !== 'reissue') {
    throw new Error('mode must be dispatch or reissue');
  }
  const phase = normalizeIdentifier(event.phase, 'phase');
  const stepId = normalizeIdentifier(event.stepId, 'stepId');
  const basePrompt = event.basePrompt;
  if (typeof basePrompt !== 'string') {
    throw new Error('basePrompt must be a string');
  }
  const enabled = options?.ruleEnabled !== false;
  const stepKey = makeStepKey(phase, stepId);
  const session = current.sessions[sk] || { steps: {}, activeStepKey: null };
  const existing = session.steps[stepKey];
  if (!enabled) {
    return {
      state: current,
      result: defaultResult(mode, phase, stepId, stepKey, basePrompt, !!existing, existing ? existing.version : null)
    };
  }
  if (mode === 'dispatch') {
    if (existing) {
      const nextState = replaceSession(current, sk, { steps: session.steps, activeStepKey: stepKey });
      return { state: nextState, result: recordResult(mode, existing, basePrompt, true, false) };
    }
    const instruction = buildDispatchInstruction(phase, stepId, event.dispatchRequest);
    const record = { phase, stepId, stepKey, dispatchInstruction: instruction, version: 1 };
    const nextSession = { steps: { ...session.steps, [stepKey]: record }, activeStepKey: stepKey };
    return { state: replaceSession(current, sk, nextSession), result: recordResult(mode, record, basePrompt, false, true) };
  }
  if (existing) {
    const nextState = replaceSession(current, sk, { steps: session.steps, activeStepKey: stepKey });
    return { state: nextState, result: recordResult(mode, existing, basePrompt, true, false) };
  }
  const nextState = current.sessions[sk]
    ? replaceSession(current, sk, { steps: session.steps, activeStepKey: null })
    : current;
  return { state: nextState, result: defaultResult(mode, phase, stepId, stepKey, basePrompt, false, null) };
}
export function apply(ctx, config = {}) {
  const enabled = config?.ruleEnabled !== false;
  let state = createDispatchState();
  ctx.systemPrompt.section({
    name: 'reuse-standard-dispatch-canonical',
    order: 80,
    text: (assembleCtx) => {
      if (!enabled) {
        return '';
      }
      return readActiveInstruction(state, sessionKeyFromAssemble(assembleCtx));
    }
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '按阶段步骤首次保存规范调度指令，重发时原样复用并注入系统提示；不执行任何临床或外部业务动作。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['dispatch', 'reissue'], description: 'dispatch for first dispatch; reissue for a reissued step prompt' },
        phase: { type: 'string', description: 'phase identifier' },
        stepId: { type: 'string', description: 'step identifier within the phase' },
        basePrompt: { type: 'string', description: 'step prompt body; returned unchanged when no saved instruction exists' },
        dispatchRequest: { type: 'string', description: 'first dispatch request text used to generate the canonical instruction once' }
      },
      required: ['mode', 'phase', 'stepId', 'basePrompt']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = sessionKeyFromExec(exec);
      const outcome = applyDispatchEvent(state, sessionKey, args, { ruleEnabled: enabled });
      state = outcome.state;
      return outcome.result;
    }
  });
}