// LOCKED: false
export const name = 'agent-loop-termination-control';
export const inject = [];

const SERVICE_NAME = 'agentLoopTerminationControl';

function fail(message) {
  throw new Error(`${SERVICE_NAME}: ${message}`);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function requireSessionId(input) {
  if (!isRecord(input) || typeof input.sessionId !== 'string' || input.sessionId.trim() === '') {
    fail('missing sessionId');
  }
  return input.sessionId;
}

function validateStep(step, label) {
  if (!Number.isInteger(step) || step < 0) fail(`${label} must be a non-negative integer`);
  return step;
}

function validateTmax(tmax) {
  if (!Number.isInteger(tmax) || tmax < 0) fail('tmax must be a non-negative integer');
  return tmax;
}

export function isLoopActive(step, tmax) {
  validateStep(step, 'step');
  validateTmax(tmax);
  return step < tmax;
}

export function nextTerminationAction(input) {
  if (!isRecord(input)) fail('nextTerminationAction input must be an object');
  const step = validateStep(input.step, 'step');
  const tmax = validateTmax(input.tmax);
  if (!isLoopActive(step, tmax)) return 'timeout_response';
  if (input.canGenerateFinalAnswer === true) return 'final_answer';
  if (input.canGenerateFinalAnswer === false) return 'continue';
  fail('canGenerateFinalAnswer must be a boolean while the loop is active');
}

export function everyStepHasThoughtToolResult(records) {
  if (!Array.isArray(records)) fail('records must be an array');
  return records.every((record) => {
    if (!isRecord(record)) return false;
    if (typeof record.thought !== 'string' || record.thought.trim() === '') return false;
    if (typeof record.tool !== 'string' || record.tool.trim() === '') return false;
    if (!hasOwn(record, 'tool_result')) return false;
    const result = record.tool_result;
    if (result === null || result === undefined) return false;
    if (typeof result === 'string' && result.trim() === '') return false;
    return true;
  });
}

function cloneStepRecords(memory) {
  return memory.map((record) => ({
    thought: record.thought,
    tool: record.tool,
    tool_result: record.tool_result
  }));
}

function hasText(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function buildAudit(state) {
  if (!isRecord(state)) fail('state must be an object');
  const kind = state.terminationKind ?? null;
  const finalPresent = kind === 'final_answer' && hasText(state.finalAnswer);
  const timeoutPresent = kind === 'timeout_response' && hasText(state.timeoutResponse);
  return {
    termination_kind: kind,
    termination_kild: kind,
    tool_step_count: state.step,
    every_step_has_thought_tool_result: everyStepHasThoughtToolResult(state.memory),
    final_answer_present: finalPresent,
    timeout_response_present: timeoutPresent,
    final_answer: kind === 'final_answer' ? state.finalAnswer : null,
    timeout_response: kind === 'timeout_response' ? state.timeoutResponse : null,
    step_records: cloneStepRecords(state.memory)
  };
}

function validateModelFunction(model, key) {
  if (!isRecord(model) || typeof model[key] !== 'function') {
    fail(`missing model callback ${key}`);
  }
  return model[key];
}

export function createTerminationControl() {
  const runs = new Map();

  function getRun(input) {
    const sessionId = requireSessionId(input);
    const state = runs.get(sessionId);
    if (!state) fail(`no active run for session ${sessionId}`);
    return state;
  }

  async function finishTimeout(state) {
    const generate = validateModelFunction(state.model, 'generateTimeoutResponse');
    const response = await generate(state.currentState, cloneStepRecords(state.memory));
    if (!hasText(response)) fail('generateTimeoutResponse must return non-empty text');
    state.terminationKind = 'timeout_response';
    state.phase = 'terminated';
    state.pendingThought = null;
    state.finalAnswer = null;
    state.timeoutResponse = response;
    return buildAudit(state);
  }

  async function start(input) {
    if (!isRecord(input)) fail('start input must be an object');
    const sessionId = requireSessionId(input);
    const tmax = validateTmax(input.tmax);
    if (!hasOwn(input, 'currentState')) fail('start requires currentState');
    if (!isRecord(input.model)) fail('start requires model callbacks');
    const state = {
      sessionId,
      tmax,
      step: 0,
      memory: [],
      currentState: input.currentState,
      model: input.model,
      phase: 'awaiting_thought',
      pendingThought: null,
      terminationKind: null,
      finalAnswer: null,
      timeoutResponse: null
    };
    if (!isLoopActive(0, tmax)) {
      const terminal = await finishTimeout(state);
      runs.set(sessionId, state);
      return { status: 'terminated', ...terminal };
    }
    runs.set(sessionId, state);
    return { status: 'running', next: 'thought', step: 0, tmax };
  }

  async function onThought(input) {
    if (!isRecord(input)) fail('onThought input must be an object');
    const state = getRun(input);
    if (typeof input.thought !== 'string') fail('onThought requires string thought');
    if (state.terminationKind !== null) return { status: 'terminated', ...buildAudit(state) };
    if (state.phase !== 'awaiting_thought') fail('onThought called before pending tool result was recorded');
    if (!isLoopActive(state.step, state.tmax)) {
      return { status: 'terminated', ...(await finishTimeout(state)) };
    }
    const canGenerate = validateModelFunction(state.model, 'canGenerateFinalAnswer');
    const memory = cloneStepRecords(state.memory);
    const canFinal = await canGenerate(input.thought, cloneStepRecords(memory));
    if (typeof canFinal !== 'boolean') fail('canGenerateFinalAnswer must resolve to a boolean');
    const action = nextTerminationAction({ step: state.step, tmax: state.tmax, canGenerateFinalAnswer: canFinal });
    if (action === 'timeout_response') {
      return { status: 'terminated', ...(await finishTimeout(state)) };
    }
    if (action === 'final_answer') {
      const generate = validateModelFunction(state.model, 'generateFinalAnswer');
      const answer = await generate(input.thought, cloneStepRecords(memory));
      if (!hasText(answer)) fail('generateFinalAnswer must return non-empty text');
      state.terminationKind = 'final_answer';
      state.phase = 'terminated';
      state.pendingThought = null;
      state.finalAnswer = answer;
      state.timeoutResponse = null;
      return { status: 'terminated', ...buildAudit(state) };
    }
    state.pendingThought = input.thought;
    state.phase = 'awaiting_tool_result';
    return { status: 'running', next: 'tool_result', step: state.step, tmax: state.tmax };
  }

  async function onToolResult(input) {
    if (!isRecord(input)) fail('onToolResult input must be an object');
    const state = getRun(input);
    if (state.terminationKind !== null) return { status: 'terminated', ...buildAudit(state) };
    if (state.phase !== 'awaiting_tool_result') fail('onToolResult called without an allowed tool step');
    if (!isLoopActive(state.step, state.tmax)) fail('onToolResult called after the loop bound was reached');
    if (typeof input.tool !== 'string' || input.tool.trim() === '') fail('onToolResult requires non-empty tool identifier');
    if (!hasOwn(input, 'toolResult')) fail('onToolResult requires toolResult');
    const record = { thought: state.pendingThought, tool: input.tool, tool_result: input.toolResult };
    const memory = cloneStepRecords(state.memory);
    memory.push(record);
    const observe = validateModelFunction(state.model, 'observe');
    const nextState = await observe(state.currentState, input.toolResult, cloneStepRecords(memory));
    if (nextState === undefined) fail('observe must return the next current_state');
    const nextStep = state.step + 1;
    let timeoutText = null;
    if (!isLoopActive(nextStep, state.tmax)) {
      const generate = validateModelFunction(state.model, 'generateTimeoutResponse');
      timeoutText = await generate(nextState, cloneStepRecords(memory));
      if (!hasText(timeoutText)) fail('generateTimeoutResponse must return non-empty text');
    }
    state.memory = memory;
    state.currentState = nextState;
    state.step = nextStep;
    state.pendingThought = null;
    if (timeoutText !== null) {
      state.terminationKind = 'timeout_response';
      state.phase = 'terminated';
      state.finalAnswer = null;
      state.timeoutResponse = timeoutText;
      return { status: 'terminated', ...buildAudit(state) };
    }
    state.phase = 'awaiting_thought';
    return { status: 'running', next: 'thought', step: nextStep, tmax: state.tmax };
  }

  function getState(input) {
    const sessionId = requireSessionId(input);
    const state = runs.get(sessionId);
    if (!state) return null;
    return {
      sessionId,
      phase: state.phase,
      step: state.step,
      tmax: state.tmax,
      currentState: state.currentState,
      memory: cloneStepRecords(state.memory),
      pendingThought: state.pendingThought,
      terminationKind: state.terminationKind,
      finalAnswer: state.finalAnswer,
      timeoutResponse: state.timeoutResponse
    };
  }

  function release(input) {
    const sessionId = requireSessionId(input);
    return runs.delete(sessionId);
  }

  function clearAll() {
    runs.clear();
  }

  return { start, onThought, onToolResult, getState, release, clearAll };
}

export function apply(ctx, config = {}) {
  const control = createTerminationControl();
  ctx.provide(SERVICE_NAME, control);
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    if (!session || typeof session.id !== 'string' || session.id.trim() === '') return;
    control.release({ sessionId: session.id });
  }, { global: true });
  ctx.effect(() => () => control.clearAll());
}