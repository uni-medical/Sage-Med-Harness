// LOCKED: false
export const name = 'candidate-revision-promotion-control';
export const inject = ['tools'];
export const TOOLS = {
  init: 'candidateRevisionPromotionControl_init',
  evaluate: 'candidateRevisionPromotionControl_evaluate',
  updateSteps: 'candidateRevisionPromotionControl_updateSteps',
  gate: 'candidateRevisionPromotionControl_gate',
  status: 'candidateRevisionPromotionControl_status'
};
const MARKER = 'candidateRevisionPromotionControl/evaluate-submit';
const DEFAULT_SESSION_KEY = '__default__';
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('invalid ' + field);
  }
  return value;
}
function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new Error('invalid ' + field);
  }
  return value;
}
function requireNumber(value, field) {
  if (!isFiniteNumber(value)) {
    throw new Error('invalid ' + field);
  }
  return value;
}
function requireSteps(value, field) {
  requireNumber(value, field);
  if (value < 0) {
    throw new Error('invalid ' + field);
  }
  return value;
}
function assertState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('invalid state');
  }
  requireNonEmptyString(state.currentImplementation, 'state.currentImplementation');
  requireNonEmptyString(state.validationSetId, 'state.validationSetId');
  requireNumber(state.validationPerformance, 'state.validationPerformance');
  requireSteps(state.remainingSteps, 'state.remainingSteps');
  requireBoolean(state.loopActive, 'state.loopActive');
  if (!Array.isArray(state.history)) {
    throw new Error('invalid state.history');
  }
  for (const record of state.history) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('invalid history record');
    }
    requireNonEmptyString(record.finding, 'history.finding');
    requireNonEmptyString(record.change, 'history.change');
    requireNumber(record.before, 'history.before');
    requireNumber(record.after, 'history.after');
  }
  return state;
}
export function assertCandidateEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new Error('invalid candidate event');
  }
  requireNonEmptyString(event.candidateImplementation, 'candidateImplementation');
  requireBoolean(event.executedOk, 'executedOk');
  requireBoolean(event.predefinedRulesOk, 'predefinedRulesOk');
  requireNonEmptyString(event.validationSetId, 'validationSetId');
  if (event.validationPerformance !== null && !isFiniteNumber(event.validationPerformance)) {
    throw new Error('invalid validationPerformance');
  }
  if (event.executedOk === true && !isFiniteNumber(event.validationPerformance)) {
    throw new Error('invalid validationPerformance');
  }
  requireNonEmptyString(event.finding, 'finding');
  requireNonEmptyString(event.change, 'change');
  return true;
}
export function createInitialState(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid initial state input');
  }
  if (!Array.isArray(input.history)) {
    throw new Error('invalid history');
  }
  const state = {
    currentImplementation: requireNonEmptyString(input.currentImplementation, 'currentImplementation'),
    validationSetId: requireNonEmptyString(input.validationSetId, 'validationSetId'),
    validationPerformance: requireNumber(input.validationPerformance, 'validationPerformance'),
    remainingSteps: requireSteps(input.remainingSteps, 'remainingSteps'),
    loopActive: requireBoolean(input.loopActive, 'loopActive'),
    history: input.history.map((record) => ({ ...record }))
  };
  return assertState(state);
}
function rejectState(state, reason) {
  return {
    decision: {
      accepted: false,
      loopTerminated: true,
      loopActive: false,
      reason
    },
    state: { ...state, loopActive: false }
  };
}
export function applyCandidateEvaluation(state, event, options = {}) {
  if (options && options.enabled === false) {
    return {
      decision: {
        accepted: false,
        loopTerminated: false,
        loopActive: state?.loopActive === true,
        reason: 'plugin-disabled'
      },
      state
    };
  }
  assertState(state);
  assertCandidateEvent(event);
  if (event.validationSetId !== state.validationSetId) {
    return {
      decision: {
        accepted: false,
        loopTerminated: false,
        loopActive: state.loopActive,
        reason: 'different-validation-set'
      },
      state
    };
  }
  if (state.loopActive !== true) {
    return {
      decision: {
        accepted: false,
        loopTerminated: true,
        loopActive: false,
        reason: 'loop-not-active'
      },
      state
    };
  }
  if (event.executedOk !== true) {
    return rejectState(state, 'program-execution-failed');
  }
  if (event.predefinedRulesOk !== true) {
    return rejectState(state, 'predefined-rules-failed');
  }
  if (!(event.validationPerformance > state.validationPerformance)) {
    return rejectState(state, 'not-strictly-better');
  }
  const record = {
    finding: event.finding,
    change: event.change,
    before: state.validationPerformance,
    after: event.validationPerformance
  };
  const stepsExhausted = state.remainingSteps <= 0;
  const nextActive = !stepsExhausted;
  const nextState = {
    ...state,
    currentImplementation: event.candidateImplementation,
    validationPerformance: event.validationPerformance,
    history: [...state.history, record],
    loopActive: nextActive
  };
  return {
    decision: {
      accepted: true,
      loopTerminated: stepsExhausted,
      loopActive: nextActive,
      reason: stepsExhausted ? 'remaining-steps-exhausted' : 'accepted-next-iteration',
      record
    },
    state: nextState
  };
}
export function applyStepsUpdate(state, remainingSteps) {
  assertState(state);
  requireSteps(remainingSteps, 'remainingSteps');
  const loopActive = remainingSteps > 0 ? state.loopActive === true : false;
  return { ...state, remainingSteps, loopActive };
}
function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}
function sessionKeyOfSession(session) {
  if (session && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id.length > 0) {
      return session.id;
    }
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) {
      return session.sessionId;
    }
  }
  return null;
}
function sessionKeyOfExec(exec) {
  if (exec && exec.agent) {
    const session = exec.agent.session;
    const fromSession = sessionKeyOfSession(session);
    if (fromSession !== null) {
      return fromSession;
    }
    if (typeof exec.agent.sessionId === 'string' && exec.agent.sessionId.length > 0) {
      return exec.agent.sessionId;
    }
  }
  return DEFAULT_SESSION_KEY;
}
function readMarker(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  if (value.marker === MARKER && typeof value.submissionId === 'string') {
    return value.submissionId;
  }
  if (value.value && typeof value.value === 'object') {
    const found = readMarker(value.value);
    if (found !== null) {
      return found;
    }
  }
  if (value.result && typeof value.result === 'object') {
    const found = readMarker(value.result);
    if (found !== null) {
      return found;
    }
  }
  return null;
}
function extractSubmissionId(content, depth = 0) {
  if (depth > 6) {
    return null;
  }
  if (typeof content === 'string') {
    const parsed = JSON.parse(content);
    if (parsed === content) {
      return null;
    }
    return extractSubmissionId(parsed, depth + 1);
  }
  if (Array.isArray(content)) {
    for (const item of content) {
      const found = extractSubmissionId(item, depth + 1);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  if (content && typeof content === 'object') {
    const direct = readMarker(content);
    if (direct !== null) {
      return direct;
    }
    if (typeof content.text === 'string') {
      const found = extractSubmissionId(content.text, depth + 1);
      if (found !== null) {
        return found;
      }
    }
    if (content.content !== undefined) {
      const found = extractSubmissionId(content.content, depth + 1);
      if (found !== null) {
        return found;
      }
    }
    if (content.value !== undefined) {
      const found = extractSubmissionId(content.value, depth + 1);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}
export function apply(ctx, config = {}) {
  const sessionData = new Map();
  const pendingById = new Map();
  const pendingBySession = new Map();

  function snapshotState(state) {
    return { ...state, history: state.history.map((record) => ({ ...record })) };
  }

  function snapshotDecision(decision) {
    if (!decision) {
      return null;
    }
    const copy = { ...decision };
    if (copy.record && typeof copy.record === 'object') {
      copy.record = { ...copy.record };
    }
    return copy;
  }

  function clearSessionPending(key) {
    const ids = pendingBySession.get(key);
    if (ids) {
      for (const id of ids) {
        pendingById.delete(id);
      }
      pendingBySession.delete(key);
    }
  }

  function processEntry(entry) {
    if (!pendingById.has(entry.submissionId)) {
      return;
    }
    pendingById.delete(entry.submissionId);
    const ids = pendingBySession.get(entry.sessionKey);
    if (ids) {
      const position = ids.indexOf(entry.submissionId);
      if (position >= 0) {
        ids.splice(position, 1);
      }
      if (ids.length === 0) {
        pendingBySession.delete(entry.sessionKey);
      }
    }
    const data = sessionData.get(entry.sessionKey);
    if (!data) {
      return;
    }
    const outcome = applyCandidateEvaluation(data.state, entry.event, { enabled: true });
    data.state = outcome.state;
    data.lastDecision = { submissionId: entry.submissionId, ...outcome.decision };
  }

  function flushSession(key) {
    const ids = pendingBySession.get(key);
    if (!ids) {
      return;
    }
    for (const id of ids.slice()) {
      const entry = pendingById.get(id);
      if (entry) {
        processEntry(entry);
      }
    }
  }

  ctx.tools.register({
    name: TOOLS.init,
    description: '初始化本会话的候选修订晋升与细化循环控制状态；所有状态值由调用方显式提供，插件不设默认预算或性能。',
    parameters: {
      type: 'object',
      properties: {
        currentImplementation: { type: 'string' },
        validationSetId: { type: 'string' },
        validationPerformance: { type: 'number' },
        remainingSteps: { type: 'number' },
        loopActive: { type: 'boolean' },
        history: { type: 'array' }
      },
      required: ['currentImplementation', 'validationSetId', 'validationPerformance', 'remainingSteps', 'loopActive', 'history']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      const key = sessionKeyOfExec(exec);
      const state = createInitialState(args);
      clearSessionPending(key);
      sessionData.set(key, { state, lastDecision: null });
      return { initialized: true, state: snapshotState(state) };
    }
  });

  ctx.tools.register({
    name: TOOLS.evaluate,
    description: '提交一次候选评估抽象事件；宿主 tool/result 事件到达时触发晋升判断与状态更新，调用方可用 status/gate 读取结果。',
    parameters: {
      type: 'object',
      properties: {
        candidateImplementation: { type: 'string' },
        executedOk: { type: 'boolean' },
        predefinedRulesOk: { type: 'boolean' },
        validationSetId: { type: 'string' },
        validationPerformance: { type: ['number', 'null'] },
        finding: { type: 'string' },
        change: { type: 'string' }
      },
      required: ['candidateImplementation', 'executedOk', 'predefinedRulesOk', 'validationSetId', 'validationPerformance', 'finding', 'change']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      const key = sessionKeyOfExec(exec);
      const data = sessionData.get(key);
      if (!data) {
        throw new Error('candidateRevisionPromotionControl: missing state initialization');
      }
      assertCandidateEvent(args);
      const submissionId = globalThis.crypto.randomUUID();
      const event = {
        candidateImplementation: args.candidateImplementation,
        executedOk: args.executedOk,
        predefinedRulesOk: args.predefinedRulesOk,
        validationSetId: args.validationSetId,
        validationPerformance: args.validationPerformance,
        finding: args.finding,
        change: args.change
      };
      const entry = { submissionId, sessionKey: key, event };
      pendingById.set(submissionId, entry);
      let ids = pendingBySession.get(key);
      if (!ids) {
        ids = [];
        pendingBySession.set(key, ids);
      }
      ids.push(submissionId);
      return { submitted: true, submissionId, marker: MARKER };
    }
  });

  ctx.tools.register({
    name: TOOLS.updateSteps,
    description: '由宿主更新细化剩余步数；计数方式由宿主决定，插件仅在计数为 0 时关闭活动循环且不会重新打开已终止循环。',
    parameters: {
      type: 'object',
      properties: {
        remainingSteps: { type: 'number' }
      },
      required: ['remainingSteps']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args, exec) => {
      const key = sessionKeyOfExec(exec);
      const data = sessionData.get(key);
      if (!data) {
        throw new Error('candidateRevisionPromotionControl: missing state initialization');
      }
      flushSession(key);
      const nextState = applyStepsUpdate(data.state, args.remainingSteps);
      data.state = nextState;
      return { updated: true, state: snapshotState(nextState) };
    }
  });

  ctx.tools.register({
    name: TOOLS.gate,
    description: '在发起新的候选生成与评估前查询门控；循环终止或无剩余步数时拒绝。',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    output: { schema: {}, render: renderValue },
    execute: async (_args, exec) => {
      const key = sessionKeyOfExec(exec);
      flushSession(key);
      const data = sessionData.get(key);
      if (!data) {
        return { allowed: false, reason: 'state-not-initialized' };
      }
      const stepsAvailable = data.state.remainingSteps > 0;
      const allowed = data.state.loopActive === true && stepsAvailable;
      let reason = 'next-iteration-allowed';
      if (!allowed) {
        reason = !stepsAvailable ? 'remaining-steps-exhausted' : 'loop-terminated';
      }
      return {
        allowed,
        reason,
        loopActive: data.state.loopActive,
        remainingSteps: data.state.remainingSteps,
        currentImplementation: data.state.currentImplementation,
        validationPerformance: data.state.validationPerformance
      };
    }
  });

  ctx.tools.register({
    name: TOOLS.status,
    description: '读取本会话的当前实现、验证性能、循环状态、晋升历史与最近一次评估决定。',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    output: { schema: {}, render: renderValue },
    execute: async (_args, exec) => {
      const key = sessionKeyOfExec(exec);
      flushSession(key);
      const data = sessionData.get(key);
      if (!data) {
        return { initialized: false, state: null, lastDecision: null };
      }
      return {
        initialized: true,
        state: snapshotState(data.state),
        lastDecision: snapshotDecision(data.lastDecision)
      };
    }
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'tool/result') {
      return;
    }
    const message = event.data ? event.data.message : null;
    if (!message || message.isError === true) {
      return;
    }
    const submissionId = extractSubmissionId(message.content);
    if (submissionId === null) {
      return;
    }
    const entry = pendingById.get(submissionId);
    if (!entry) {
      return;
    }
    let sid = sessionKeyOfSession(session);
    if (sid === null && typeof event.sessionId === 'string' && event.sessionId.length > 0) {
      sid = event.sessionId;
    }
    if (sid !== null && sid !== entry.sessionKey) {
      return;
    }
    processEntry(entry);
  });

  ctx.effect(() => () => {
    sessionData.clear();
    pendingById.clear();
    pendingBySession.clear();
  });
}