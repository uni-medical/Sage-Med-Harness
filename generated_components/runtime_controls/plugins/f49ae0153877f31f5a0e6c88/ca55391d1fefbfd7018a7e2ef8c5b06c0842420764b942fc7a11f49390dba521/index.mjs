// LOCKED: false
export const name = 'med-agentic-loop-control';
export const inject = ['tools'];

const BARE_SESSION = '__med_agentic_loop_bare_session__';
const OVERLAY_MARKER = '__med_agentic_mask__';
const TOOL_NAME = 'medAgenticLoopControl';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPlainImagePixel(value) {
  return typeof value === 'string' || isFiniteNumber(value);
}

function validateImage(image) {
  if (!isPlainObject(image)) return { ok: false, reason: 'invalid_image' };
  if (typeof image.id !== 'string' || image.id.length === 0) return { ok: false, reason: 'invalid_image_id' };
  if (!Number.isInteger(image.width) || image.width < 1) return { ok: false, reason: 'invalid_image_width' };
  if (!Number.isInteger(image.height) || image.height < 1) return { ok: false, reason: 'invalid_image_height' };
  if (!Array.isArray(image.pixels) || image.pixels.length !== image.width * image.height) return { ok: false, reason: 'invalid_image_pixels' };
  for (let index = 0; index < image.pixels.length; index++) {
    if (!isPlainImagePixel(image.pixels[index])) return { ok: false, reason: 'invalid_image_pixels' };
  }
  return { ok: true, image: { id: image.id, width: image.width, height: image.height, pixels: image.pixels.slice() } };
}

function validateMask(mask, width, height) {
  if (!Array.isArray(mask) || mask.length !== width * height) return { ok: false, reason: 'invalid_mask' };
  const copy = [];
  for (let index = 0; index < mask.length; index++) {
    const value = mask[index];
    if (value !== 0 && value !== 1) return { ok: false, reason: 'invalid_mask' };
    copy.push(value);
  }
  return { ok: true, mask: copy };
}

export function buildVisualPrompt(image, mask) {
  const encodedTokens = [];
  for (let index = 0; index < image.pixels.length; index++) {
    encodedTokens.push(mask[index] === 1 ? OVERLAY_MARKER : image.pixels[index]);
  }
  return {
    kind: 'med-agentic/visual-prompt',
    version: 1,
    imageId: image.id,
    width: image.width,
    height: image.height,
    encodedTokens,
    mask: mask.slice()
  };
}

function normalizeMax(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (!Number.isInteger(value) || value < 1) return { ok: false };
  return { ok: true, value };
}

export function resolveMaxToolCalls(configMax, runMax) {
  const configCheck = normalizeMax(configMax);
  if (!configCheck.ok) return { ok: false, reason: 'invalid_config:maxToolCalls' };
  const runCheck = normalizeMax(runMax);
  if (!runCheck.ok) return { ok: false, reason: 'invalid_argument:maxToolCalls' };
  if (configCheck.value === null && runCheck.value === null) return { ok: false, reason: 'missing_config:maxToolCalls' };
  if (configCheck.value === null) return { ok: true, value: runCheck.value };
  if (runCheck.value === null) return { ok: true, value: configCheck.value };
  return { ok: true, value: Math.min(configCheck.value, runCheck.value) };
}

export function beginRun(input, settings = {}) {
  const data = input ?? {};
  if (typeof data.runId !== 'string' || data.runId.length === 0) return { ok: false, reason: 'invalid_runId' };
  const imageCheck = validateImage(data.image);
  if (!imageCheck.ok) return imageCheck;
  const initialRollout = data.initialRollout === undefined ? [] : data.initialRollout;
  if (!Array.isArray(initialRollout)) return { ok: false, reason: 'invalid_initialRollout' };
  let previousObservation = null;
  if (data.initialObservation !== undefined && data.initialObservation !== null) {
    const maskCheck = validateMask(data.initialObservation, imageCheck.image.width, imageCheck.image.height);
    if (!maskCheck.ok) return { ok: false, reason: 'invalid_initialObservation' };
    previousObservation = maskCheck.mask;
  }
  const maxCheck = resolveMaxToolCalls(settings?.maxToolCalls, data.maxToolCalls);
  if (!maxCheck.ok) return maxCheck;
  return {
    ok: true,
    state: {
      runId: data.runId,
      image: imageCheck.image,
      rollout: cloneJson(initialRollout),
      previousObservation,
      visualPrompt: null,
      toolCalls: 0,
      maxToolCalls: maxCheck.value,
      status: 'active',
      terminationReason: null,
      finalMask: null
    }
  };
}

export function applyLoopStep(state, input, settings = {}) {
  if (!isPlainObject(state) || typeof state.runId !== 'string' || !isPlainObject(state.image) || !Array.isArray(state.rollout) || !Number.isInteger(state.toolCalls) || state.toolCalls < 0 || !Number.isInteger(state.maxToolCalls) || state.maxToolCalls < 1) {
    return { ok: false, reason: 'invalid_state', applied: false, intervented: false, proceed: false, terminated: false, state };
  }
  if (state.status === 'terminated') {
    return { ok: false, reason: 'terminated', applied: false, intervented: false, proceed: false, terminated: true, terminationReason: state.terminationReason, state };
  }
  const action = input?.action;
  if (!isPlainObject(action) || (action.kind !== 'tool' && action.kind !== 'stop')) {
    return { ok: false, reason: 'invalid_action', applied: false, intervented: false, proceed: false, terminated: false, state };
  }
  if (settings?.controlEnabled === false) {
    return { ok: true, applied: false, intervented: false, proceed: true, terminated: false, terminationReason: null, state };
  }
  if (action.kind === 'stop') {
    if (!Array.isArray(state.previousObservation)) {
      return { ok: false, reason: 'missing_previous_observation', applied: false, intervented: false, proceed: false, terminated: false, state };
    }
    const previousCheck = validateMask(state.previousObservation, state.image.width, state.image.height);
    if (!previousCheck.ok) {
      return { ok: false, reason: 'invalid_previous_observation', applied: false, intervented: false, proceed: false, terminated: false, state };
    }
    const finalMask = previousCheck.mask.slice();
    const nextState = { ...state, status: 'terminated', terminationReason: 'stop_action', finalMask };
    return {
      ok: true, applied: true, intervented: true, proceed: false, terminated: true,
      terminationReason: 'stop_action', toolCallAllowed: false, toolCalls: state.toolCalls,
      observationInherited: true, finalMask: finalMask.slice(), state: nextState
    };
  }
  const maskCheck = validateMask(input?.mask, state.image.width, state.image.height);
  if (!maskCheck.ok) {
    return { ok: false, reason: 'invalid_tool_mask', applied: false, intervented: false, proceed: false, terminated: false, toolCallAllowed: false, state };
  }
  if (state.toolCalls >= state.maxToolCalls) {
    const limitedState = { ...state, status: 'terminated', terminationReason: 'max_tool_calls', finalMask: null };
    return {
      ok: false, reason: 'tool_limit_reached', applied: false, intervented: false, proceed: false,
      terminated: true, terminationReason: 'max_tool_calls', toolCallAllowed: false,
      toolCalls: state.toolCalls, state: limitedState
    };
  }
  const observation = maskCheck.mask;
  const nextToolCalls = state.toolCalls + 1;
  const obsToken = { type: 'observation', toolCall: nextToolCalls, mask: observation.slice() };
  const rollout = state.rollout.concat([obsToken]);
  const visualPrompt = buildVisualPrompt(state.image, observation);
  const reachedMax = nextToolCalls >= state.maxToolCalls;
  const nextState = {
    ...state,
    rollout,
    previousObservation: observation,
    visualPrompt,
    toolCalls: nextToolCalls,
    maxToolCalls: state.maxToolCalls,
    status: reachedMax ? 'terminated' : 'active',
    terminationReason: reachedMax ? 'max_tool_calls' : null,
    finalMask: null
  };
  return {
    ok: true, applied: true, intervented: true, proceed: !reachedMax, terminated: reachedMax,
    terminationReason: reachedMax ? 'max_tool_calls' : null, toolCallAllowed: true,
    toolCallCounted: true, toolCalls: nextToolCalls, observation: observation.slice(),
    obsToken: cloneJson(obsToken), visualPrompt: cloneJson(visualPrompt), state: nextState
  };
}

function toPublicState(state) {
  return cloneJson(state);
}

function getSessionRuns(allRuns, exec) {
  const sessionId = exec?.agent?.session?.id ?? BARE_SESSION;
  let sessionRuns = allRuns.get(sessionId);
  if (!sessionRuns) {
    sessionRuns = new Map();
    allRuns.set(sessionId, sessionRuns);
  }
  return sessionRuns;
}

function executeControl(args, exec, allRuns, settings) {
  const op = args?.op;
  if (op === 'begin') {
    const runId = args?.runId;
    if (typeof runId !== 'string' || runId.length === 0) return { ok: false, reason: 'missing_runId' };
    const sessionRuns = getSessionRuns(allRuns, exec);
    if (sessionRuns.has(runId)) return { ok: false, reason: 'run_exists' };
    const started = beginRun({
      runId,
      image: args?.image,
      initialRollout: args?.initialRollout,
      initialObservation: args?.initialObservation,
      maxToolCalls: args?.maxToolCalls
    }, { maxToolCalls: settings.maxToolCalls });
    if (!started.ok) return started;
    sessionRuns.set(runId, started.state);
    return { ok: true, runId, maxToolCalls: started.state.maxToolCalls, state: toPublicState(started.state) };
  }
  if (op === 'step') {
    const runId = args?.runId;
    if (typeof runId !== 'string' || runId.length === 0) return { ok: false, reason: 'missing_runId' };
    const sessionRuns = getSessionRuns(allRuns, exec);
    const current = sessionRuns.get(runId);
    if (!current) return { ok: false, reason: 'unknown_run' };
    const result = applyLoopStep(current, { action: args?.action, mask: args?.mask }, { controlEnabled: settings.controlEnabled });
    if (result.applied === true || result.reason === 'tool_limit_reached') sessionRuns.set(runId, result.state);
    return { ...result, state: toPublicState(result.state) };
  }
  if (op === 'status') {
    const runId = args?.runId;
    if (typeof runId !== 'string' || runId.length === 0) return { ok: false, reason: 'missing_runId' };
    const sessionRuns = getSessionRuns(allRuns, exec);
    const current = sessionRuns.get(runId);
    if (!current) return { ok: false, reason: 'unknown_run' };
    return { ok: true, run: toPublicState(current) };
  }
  if (op === 'dispose') {
    const runId = args?.runId;
    if (typeof runId !== 'string' || runId.length === 0) return { ok: false, reason: 'missing_runId' };
    const sessionRuns = getSessionRuns(allRuns, exec);
    return { ok: true, disposed: sessionRuns.delete(runId) };
  }
  return { ok: false, reason: 'unknown_op' };
}

export function apply(ctx, config = {}) {
  const settings = {
    controlEnabled: config?.controlEnabled !== false,
    maxToolCalls: config?.maxToolCalls
  };
  const allRuns = new Map();
  ctx.effect(() => () => {
    allRuns.clear();
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '合成交错策略循环的状态控制门：非停止动作追加观测并更新叠加视觉提示，停止动作继承上一轮掩码并终止，工具调用达到上限立即终止。仅处理抽象合成数据。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string' },
        runId: { type: 'string' },
        maxToolCalls: { type: 'integer' },
        image: { type: 'object' },
        initialRollout: { type: 'array' },
        initialObservation: { type: 'array' },
        action: { type: 'object' },
        mask: { type: 'array' }
      },
      required: ['op']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => executeControl(args, exec, allRuns, settings)
  });
}