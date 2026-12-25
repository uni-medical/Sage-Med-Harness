// LOCKED: false
export const name = 'verify-threshold-feedback';
export const inject = ['tools'];
export const THRESHOLD = 0.90;
const TOOL_PREFIX = 'verify-threshold-feedback-';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function normalizeCandidateEvaluation(input) {
  if (!isPlainObject(input)) throw new Error('candidate evaluation must be an object');
  const candidateId = input.candidateId;
  if (typeof candidateId !== 'string' || candidateId.trim().length === 0) throw new Error('candidateId must be a non-empty string');
  const accuracy = input.accuracy;
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1) throw new Error('accuracy must be a finite number in [0,1]');
  const errorTraces = input.errorTraces;
  if (!Array.isArray(errorTraces)) throw new Error('errorTraces must be an array');
  return { candidateId: candidateId, accuracy: accuracy, errorTraces: cloneJson(errorTraces) };
}

export function thresholdDecision(input) {
  const evaluation = normalizeCandidateEvaluation(input);
  if (evaluation.accuracy > THRESHOLD) return { accepted: true, action: 'accept', evaluation: evaluation };
  return { accepted: false, action: 'feedback', evaluation: evaluation };
}

export function buildErrorFeedback(input) {
  const evaluation = normalizeCandidateEvaluation(input);
  return {
    type: 'verify-threshold-feedback',
    action: 'feedback',
    candidateId: evaluation.candidateId,
    accuracy: evaluation.accuracy,
    threshold: THRESHOLD,
    errorTraces: cloneJson(evaluation.errorTraces)
  };
}

export function createEvaluationState() {
  return { library: [], pendingFeedback: [] };
}

export function applyCandidateDecision(state, input) {
  if (!isPlainObject(state) || !Array.isArray(state.library) || !Array.isArray(state.pendingFeedback)) throw new Error('invalid evaluation state');
  const evaluation = normalizeCandidateEvaluation(input);
  if (evaluation.accuracy > THRESHOLD) {
    const entry = { candidateId: evaluation.candidateId, accuracy: evaluation.accuracy };
    let found = -1;
    for (let index = 0; index < state.library.length; index += 1) {
      if (state.library[index].candidateId === entry.candidateId) { found = index; break; }
    }
    if (found >= 0) state.library[found] = entry; else state.library.push(entry);
    return { accepted: true, action: 'accept', candidateId: entry.candidateId, accuracy: entry.accuracy, libraryEntry: cloneJson(entry) };
  }
  const feedback = buildErrorFeedback(evaluation);
  let found = -1;
  for (let index = 0; index < state.pendingFeedback.length; index += 1) {
    if (state.pendingFeedback[index].candidateId === feedback.candidateId) { found = index; break; }
  }
  if (found >= 0) state.pendingFeedback[found] = feedback; else state.pendingFeedback.push(feedback);
  return { accepted: false, action: 'feedback', candidateId: feedback.candidateId, accuracy: feedback.accuracy, feedback: cloneJson(feedback) };
}

export function takeNextInputFeedback(state, candidateId) {
  if (!isPlainObject(state) || !Array.isArray(state.pendingFeedback)) throw new Error('invalid evaluation state');
  const filter = typeof candidateId === 'string' && candidateId.length > 0 ? candidateId : null;
  const removed = [];
  const kept = [];
  for (const item of state.pendingFeedback) {
    if (!filter || item.candidateId === filter) removed.push(cloneJson(item)); else kept.push(item);
  }
  state.pendingFeedback = kept;
  return removed;
}

export function parseCandidateEvaluationValue(value) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try { candidate = JSON.parse(candidate); } catch (error) { return null; }
  }
  if (isPlainObject(candidate) && isPlainObject(candidate.value)) candidate = candidate.value;
  if (isPlainObject(candidate) && isPlainObject(candidate.evaluation)) candidate = candidate.evaluation;
  if (isPlainObject(candidate) && isPlainObject(candidate.candidateEvaluation)) candidate = candidate.candidateEvaluation;
  if (!isPlainObject(candidate)) return null;
  if (typeof candidate.candidateId !== 'string' || typeof candidate.accuracy !== 'number' || !Array.isArray(candidate.errorTraces)) return null;
  return candidate;
}

function eventContentToValue(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let joined = '';
    for (const part of content) {
      if (typeof part === 'string') joined += part;
      else if (isPlainObject(part) && typeof part.text === 'string') joined += part.text;
    }
    return joined;
  }
  return content;
}

export function extractCandidateEvaluationFromEvent(event) {
  if (!isPlainObject(event)) return null;
  if (event.type === 'tool/call') return null;
  if (event.type === 'tool/result') {
    const data = event.data;
    if (!isPlainObject(data)) return null;
    const message = isPlainObject(data.message) ? data.message : null;
    if (message && message.isError === true) return null;
    const content = message ? message.content : data.content;
    return parseCandidateEvaluationValue(eventContentToValue(content));
  }
  const data = event.data;
  if (!isPlainObject(data)) return null;
  const tries = [data.evaluation, data.candidateEvaluation, data];
  for (const item of tries) {
    if (item !== undefined) {
      const parsed = parseCandidateEvaluationValue(item);
      if (parsed) return parsed;
    }
  }
  return null;
}

export function createStateStore() {
  return { byId: new Map(), byObject: new WeakMap(), defaultState: createEvaluationState() };
}

export function stateForSession(store, session) {
  if (!isPlainObject(store)) throw new Error('invalid state store');
  const id = session && (session.id ?? session.sessionId);
  if (typeof id === 'string' && id.length > 0) {
    let state = store.byId.get(id);
    if (!state) { state = createEvaluationState(); store.byId.set(id, state); }
    return state;
  }
  if (session && (typeof session === 'object' || typeof session === 'function')) {
    let state = store.byObject.get(session);
    if (!state) { state = createEvaluationState(); store.byObject.set(session, state); }
    return state;
  }
  return store.defaultState;
}

async function appendFeedback(session, feedback) {
  if (!session || typeof session.append !== 'function') return;
  const text = JSON.stringify(feedback);
  const messageId = globalThis.crypto.randomUUID();
  const sessionIdValue = session && (session.id ?? session.sessionId);
  const sessionId = typeof sessionIdValue === 'string' && sessionIdValue.length > 0 ? sessionIdValue : messageId;
  const source = {
    type: 'user',
    kind: 'user',
    role: 'user',
    name: 'user',
    id: messageId,
    messageId: messageId,
    userId: messageId,
    sessionId: sessionId,
    agentId: sessionId
  };
  const content = [{ type: 'text', text: text }];
  const message = { id: messageId, messageId: messageId, role: 'user', source: source, text: text, content: content };
  const payload = { id: messageId, messageId: messageId, role: 'user', source: source, text: text, content: content, message: message };
  await session.append('user/message', payload, { surfaceOp: 'append' });
}

export function apply(ctx, config = {}) {
  const store = createStateStore();
  const toolCalls = new Map();
  const renderOutcome = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];

  async function handleSessionEvent(session, event) {
    if (!isPlainObject(event)) return;
    if (event.type === 'tool/call') {
      const data = event.data;
      if (!isPlainObject(data)) return;
      const callId = data.callId;
      let callName = typeof data.name === 'string' ? data.name : undefined;
      if (!callName && typeof data.toolName === 'string') callName = data.toolName;
      if (callId !== undefined && callName) {
        toolCalls.set(callId, callName);
        if (toolCalls.size > 256) {
          const oldest = toolCalls.keys().next();
          if (!oldest.done) toolCalls.delete(oldest.value);
        }
      }
      return;
    }
    if (event.type === 'tool/result') {
      const data = event.data;
      const message = isPlainObject(data) && isPlainObject(data.message) ? data.message : null;
      const callId = message && message.toolCallId !== undefined ? message.toolCallId : (isPlainObject(data) ? data.callId : undefined);
      let toolName = isPlainObject(data) && typeof data.name === 'string' ? data.name : undefined;
      if (!toolName && isPlainObject(data) && typeof data.toolName === 'string') toolName = data.toolName;
      if (!toolName && message && typeof message.name === 'string') toolName = message.name;
      if (!toolName && callId !== undefined) toolName = toolCalls.get(callId);
      if (callId !== undefined) toolCalls.delete(callId);
      if (typeof toolName === 'string' && toolName.startsWith(TOOL_PREFIX)) return;
    }
    const evaluation = extractCandidateEvaluationFromEvent(event);
    if (!evaluation) return;
    let result;
    try {
      result = applyCandidateDecision(stateForSession(store, session), evaluation);
    } catch (error) {
      return;
    }
    if (!result.accepted && result.feedback) {
      await appendFeedback(session, result.feedback);
    }
  }

  ctx.on('session/event', (session, event) => handleSessionEvent(session, event));

  ctx.tools.register({
    name: TOOL_PREFIX + 'evaluate',
    description: 'Apply the paper threshold (accuracy strictly > 0.90) to one already-verified candidate: accept into the shared library, or queue per-question error traces for the next iteration. Does not run verification.',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string' },
        accuracy: { type: 'number' },
        errorTraces: { type: 'array' }
      },
      required: ['candidateId', 'accuracy', 'errorTraces']
    },
    output: { schema: {}, render: renderOutcome },
    execute: async (args, exec) => {
      const session = exec && exec.agent ? exec.agent.session : undefined;
      const state = stateForSession(store, session);
      const result = applyCandidateDecision(state, args);
      if (!result.accepted && result.feedback) {
        await appendFeedback(session, result.feedback);
      }
      return result;
    }
  });

  ctx.tools.register({
    name: TOOL_PREFIX + 'read',
    description: 'Read session-scoped shared library entries and pending per-question error feedback for verification.',
    parameters: {
      type: 'object',
      properties: { candidateId: { type: 'string' } },
      required: []
    },
    output: { schema: {}, render: renderOutcome },
    execute: async (args, exec) => {
      const session = exec && exec.agent ? exec.agent.session : undefined;
      const state = stateForSession(store, session);
      const argsObject = isPlainObject(args) ? args : {};
      const filter = typeof argsObject.candidateId === 'string' && argsObject.candidateId.length > 0 ? argsObject.candidateId : null;
      const library = [];
      for (const entry of state.library) {
        if (!filter || entry.candidateId === filter) library.push(cloneJson(entry));
      }
      const pendingFeedback = [];
      for (const item of state.pendingFeedback) {
        if (!filter || item.candidateId === filter) pendingFeedback.push(cloneJson(item));
      }
      return { library: library, pendingFeedback: pendingFeedback };
    }
  });

  ctx.tools.register({
    name: TOOL_PREFIX + 'next-input',
    description: 'Gate for the next autoformalization iteration: returns and consumes pending structured error feedback so it becomes part of the next-round input.',
    parameters: {
      type: 'object',
      properties: { candidateId: { type: 'string' } },
      required: []
    },
    output: { schema: {}, render: renderOutcome },
    execute: async (args, exec) => {
      const session = exec && exec.agent ? exec.agent.session : undefined;
      const state = stateForSession(store, session);
      const candidateId = isPlainObject(args) && typeof args.candidateId === 'string' ? args.candidateId : undefined;
      return { feedback: takeNextInputFeedback(state, candidateId) };
    }
  });

  ctx.effect(() => () => {
    store.byId.clear();
    store.byObject = new WeakMap();
    store.defaultState = createEvaluationState();
    toolCalls.clear();
  });
}
