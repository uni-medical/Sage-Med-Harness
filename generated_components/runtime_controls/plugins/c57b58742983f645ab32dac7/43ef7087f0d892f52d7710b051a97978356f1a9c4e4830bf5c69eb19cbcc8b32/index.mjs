// LOCKED: false
export const name = 'instruction-pacing-wait-control';
export const inject = ['tools'];
export const PACING_TOOL_NAME = 'instruction-pacing-control';
export const PACING_SESSION_EVENT_TYPE = 'medPacingControl/abstract-event';
export const PACING_EVENT_TYPES = {
  monitoringConfirmed: 'monitoring-confirmed-completion',
  timeExpired: 'completion-time-expired'
};

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseObject(value, fieldName) {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (error) {
      throw new Error(fieldName + ' must be valid JSON: ' + error.message);
    }
  }
  if (!isObject(parsed)) {
    throw new Error(fieldName + ' must be an object');
  }
  return parsed;
}

function isValidTimeLimit(value) {
  return (typeof value === 'string' && value.length > 0)
    || (typeof value === 'number' && value === value && value >= 0);
}

function normalizeInstructionState(value) {
  const raw = parseObject(value, 'instructionState');
  const list = raw.instructions;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('instructionState.instructions must be a non-empty array');
  }
  const instructions = [];
  const ids = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (!isObject(item)) {
      throw new Error('instructionState.instructions[' + index + '] must be an object');
    }
    if (typeof item.id !== 'string' || item.id.length === 0) {
      throw new Error('instructionState.instructions[' + index + '].id must be a non-empty string');
    }
    if (ids.has(item.id)) {
      throw new Error('instructionState.instructions has duplicate id: ' + item.id);
    }
    if (!isValidTimeLimit(item.timeLimit)) {
      throw new Error('instructionState.instructions[' + index + '].timeLimit must be a non-empty string or a non-negative number');
    }
    ids.add(item.id);
    instructions.push({ id: item.id, timeLimit: item.timeLimit });
  }
  const currentIndex = raw.currentIndex;
  if (typeof currentIndex !== 'number' || currentIndex !== currentIndex || Math.floor(currentIndex) !== currentIndex || currentIndex < 0 || currentIndex >= instructions.length) {
    throw new Error('instructionState.currentIndex must be an integer within the instructions range');
  }
  return { instructions: instructions, currentIndex: currentIndex };
}

function normalizeAbstractEvent(value) {
  const raw = parseObject(value, 'abstractEvent');
  if (raw.type !== PACING_EVENT_TYPES.monitoringConfirmed && raw.type !== PACING_EVENT_TYPES.timeExpired) {
    throw new Error('abstractEvent.type must be monitoring-confirmed-completion or completion-time-expired');
  }
  if (typeof raw.instructionId !== 'string' || raw.instructionId.length === 0) {
    throw new Error('abstractEvent.instructionId must be a non-empty string');
  }
  return { type: raw.type, instructionId: raw.instructionId };
}

function normalizeControlSwitch(value) {
  const raw = parseObject(value, 'controlSwitch');
  if (typeof raw.active !== 'boolean') {
    throw new Error('controlSwitch.active must be a boolean');
  }
  return { active: raw.active };
}

function makeAction(state, control, intervened, progressed, mayHostProgress, reason) {
  const instructions = state !== null && Array.isArray(state.instructions) ? state.instructions : null;
  const completed = instructions !== null && state.currentIndex >= instructions.length;
  const current = instructions !== null && !completed ? instructions[state.currentIndex] : null;
  return {
    control: control,
    intervened: intervened,
    progressed: progressed,
    mayHostProgress: mayHostProgress,
    currentIndex: instructions === null ? null : state.currentIndex,
    currentInstructionId: current !== null ? current.id : null,
    timeLimit: current !== null ? current.timeLimit : null,
    reason: reason
  };
}

export function reducePacingInput(state = null, input = {}, defaultActive = false) {
  const rawInput = parseObject(input, 'input');
  let nextState = state === undefined ? null : state;
  let switchValue = null;
  let snapshot = null;
  let event = null;
  if (rawInput.controlSwitch !== undefined) {
    switchValue = normalizeControlSwitch(rawInput.controlSwitch);
  }
  if (rawInput.instructionState !== undefined) {
    snapshot = normalizeInstructionState(rawInput.instructionState);
  }
  if (rawInput.abstractEvent !== undefined) {
    event = normalizeAbstractEvent(rawInput.abstractEvent);
  }

  if (snapshot !== null) {
    const active = switchValue !== null
      ? switchValue.active
      : (nextState !== null && typeof nextState.active === 'boolean' ? nextState.active : defaultActive === true);
    nextState = { instructions: snapshot.instructions, currentIndex: snapshot.currentIndex, active: active };
  } else if (nextState !== null) {
    if (switchValue !== null) {
      nextState = { instructions: nextState.instructions, currentIndex: nextState.currentIndex, active: switchValue.active };
    }
  } else if (switchValue !== null) {
    nextState = { instructions: null, currentIndex: 0, active: switchValue.active };
  }

  if (nextState === null || !Array.isArray(nextState.instructions)) {
    return { state: nextState, action: makeAction(nextState, 'no-state', false, false, true, 'instruction-state-required') };
  }
  const instructions = nextState.instructions;
  if (!nextState.active) {
    return { state: nextState, action: makeAction(nextState, 'disabled', false, false, true, 'control-disabled') };
  }
  if (nextState.currentIndex >= instructions.length) {
    return { state: nextState, action: makeAction(nextState, 'hold', true, false, false, 'all-complete') };
  }
  if (event === null) {
    return { state: nextState, action: makeAction(nextState, 'hold', true, false, false, 'waiting-for-release-event') };
  }
  const current = instructions[nextState.currentIndex];
  if (event.instructionId !== current.id) {
    return { state: nextState, action: makeAction(nextState, 'hold', true, false, false, 'event-for-other-id') };
  }
  const nextIndex = nextState.currentIndex + 1;
  const updated = { instructions: instructions, currentIndex: nextIndex, active: true };
  const finished = nextIndex >= instructions.length;
  return {
    state: updated,
    action: makeAction(updated, finished ? 'complete' : 'progress', true, true, false, 'trigger:' + event.type)
  };
}

export function apply(ctx, config = {}) {
  const defaultActive = config?.active === true;
  const sessionStates = new Map();

  function sessionKey(sessionId) {
    return typeof sessionId === 'string' && sessionId.length > 0 ? 'session:' + sessionId : 'default';
  }

  ctx.on('session/event', (session, event) => {
    if (!isObject(event) || typeof event.type !== 'string') {
      return;
    }
    const key = sessionKey(session?.id);
    if (event.type === 'session/end' || event.type === 'session/ended' || event.type === 'session/closed' || event.type === 'session/close') {
      if (key !== 'default') {
        sessionStates.delete(key);
      }
      return;
    }
    if (event.type !== PACING_SESSION_EVENT_TYPE) {
      return;
    }
    const payload = isObject(event.data) ? event.data : (isObject(event.input) ? event.input : null);
    if (payload === null) {
      return;
    }
    try {
      const current = sessionStates.has(key) ? sessionStates.get(key) : null;
      const outcome = reducePacingInput(current, payload, defaultActive);
      if (outcome.state !== null) {
        sessionStates.set(key, outcome.state);
      }
    } catch (error) {
      return;
    }
  }, { global: true });

  ctx.tools.register({
    name: PACING_TOOL_NAME,
    description: '抽象指令等待门控。提交合成 instructionState { instructions:[{id,timeLimit}], currentIndex }、抽象事件 abstractEvent { type, instructionId } 或开关 controlSwitch { active }；启用时在完成事件出现前返回 hold 并保持当前指令，只有 monitoring-confirmed-completion 或 completion-time-expired 且 id 匹配当前指令时才返回 progress 或 complete。不处理临床文本。',
    parameters: {
      type: 'object',
      properties: {
        instructionState: {
          type: ['object', 'string'],
          description: '合成指令状态：{ instructions:[{id,timeLimit}], currentIndex }；timeLimit 由宿主给定，本插件不计算默认值。'
        },
        abstractEvent: {
          type: ['object', 'string'],
          description: '抽象事件：{ type: monitoring-confirmed-completion 或 completion-time-expired, instructionId }。'
        },
        controlSwitch: {
          type: ['object', 'string'],
          description: '等待控制开关：{ active:boolean }；缺省时使用插件 config.active，默认停用。'
        }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = sessionKey(exec?.agent?.session?.id);
      const current = sessionStates.has(key) ? sessionStates.get(key) : null;
      const outcome = reducePacingInput(current, args ?? {}, defaultActive);
      if (outcome.state !== null) {
        sessionStates.set(key, outcome.state);
      }
      return outcome.action;
    }
  });

  ctx.effect(() => () => {
    sessionStates.clear();
  });
}
