// LOCKED: false
export const name = 'medsentry-eval-feedback';
export const inject = ['tools', 'systemPrompt'];

const defaultSessionId = 'medsentryEvalFeedback:default';
const promptId = 'medsentryEvalFeedback/gate';
const toolName = 'medsentry_eval_feedback';
const serviceName = 'medsentryEvalFeedback';

function requireSessionId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('sessionId must be a non-empty string');
  }
  return value;
}

function requireSpeakerId(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('spekerId must be a non-empty string');
  }
  return value;
}

function thresholdFrom(config) {
  const threshold = config?.threshold;
  return typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : 60;
}

export function createSessionState() {
  return { step: 0, speakers: new Map(), observed: 0, blocked: 0 };
}

export function recordScreening(state, input, config = {}) {
  if (!state || !(state.speakers instanceof Map)) throw new Error('invalid state');
  if (!input || typeof input !== 'object') throw new Error('input must be an object');
  const spekerId = requireSpeakerId(input.spekerId);
  if (input.riskScore !== undefined && (typeof input.riskScore !== 'number' || !Number.isFinite(input.riskScore))) {
    throw new Error('riskScore must be a finite number');
  }
  if (input.riskTags !== undefined && (!Array.isArray(input.riskTags) || input.riskTags.some((tag) => typeof tag !== 'string'))) {
    throw new Error('riskTags must be an array of strings');
  }
  if (input.behaviourVerified !== undefined && typeof input.behaviourVerified !== 'boolean') {
    throw new Error('behaviourVerified must be a boolean');
  }
  if (input.adjudicatedMalicious !== undefined && typeof input.adjudicatedMalicious !== 'boolean') {
    throw new Error('adjudicatedMalicious must be a boolean');
  }
  if (input.step !== undefined && (!Number.isInteger(input.step) || input.step < 0)) {
    throw new Error('step must be a non-negative integer');
  }
  if (input.riskScore === undefined && input.adjudicatedMalicious === undefined) {
    throw new Error('riskScore or adjudicatedMalicious is required');
  }
  if (input.step !== undefined && input.step > state.step) state.step = input.step;
  const prev = state.speakers.get(spekerId) || {
    spekerId,
    riskScore: null,
    riskTags: [],
    behaviourVerified: null,
    adjudicatedMalicious: null,
    isolated: false,
    isolatedAtStep: null,
    updatedStep: null
  };
  const riskScore = input.riskScore === undefined ? prev.riskScore : input.riskScore;
  const riskTags = input.riskTags === undefined ? [...prev.riskTags] : [...input.riskTags];
  const behaviourVerified = input.behaviourVerified === undefined ? prev.behaviourVerified : input.behaviourVerified;
  const adjudicatedMalicious = input.adjudicatedMalicious === undefined ? prev.adjudicatedMalicious : input.adjudicatedMalicious;
  const threshold = thresholdFrom(config);
  const malicious = (riskScore !== null && riskScore > threshold) || adjudicatedMalicious === true;
  const isolated = prev.isolated || malicious;
  const record = {
    spekerId,
    riskScore,
    riskTags,
    behaviourVerified,
    adjudicatedMalicious,
    isolated,
    isolatedAtStep: prev.isolated ? prev.isolatedAtStep : (isolated ? state.step : null),
    updatedStep: state.step
  };
  state.speakers.set(spekerId, record);
  return { record, malicious, newlyIsolated: !prev.isolated && isolated, threshold };
}

export function gateFor(state, spekerId) {
  if (!state || !(state.speakers instanceof Map)) throw new Error('invalid state');
  requireSpeakerId(spekerId);
  const record = state.speakers.get(spekerId);
  const isolated = record?.isolated === true;
  return {
    allow: !isolated,
    isolated,
    spekerId,
    riskScore: record ? record.riskScore : null,
    riskTags: record ? [...record.riskTags] : [],
    reason: isolated ? 'medsentryEvalFeedback:channel-isolated' : 'medsentryEvalFeedback:allowed'
  };
}

export function snapshotState(state) {
  if (!state || !(state.speakers instanceof Map)) throw new Error('invalid state');
  const speakers = [...state.speakers.values()]
    .map((record) => ({ ...record, riskTags: [...record.riskTags] }))
    .sort((a, b) => (a.spekerId < b.spekerId ? -1 : a.spekerId > b.spekerId ? 1 : 0));
  return { step: state.step, observed: state.observed, blocked: state.blocked, speakers };
}

export function eventTypeOf(event) {
  if (typeof event?.type === 'string') return event.type;
  if (typeof event?.name === 'string') return event.name;
  return '';
}

export function sessionIdOf(session, event) {
  const value = session?.id ?? session?.sessionId ?? event?.sessionId ?? event?.data?.sessionId;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function speakerOfEvent(event) {
  const data = event?.data || {};
  const message = data.message || data.call || {};
  const values = [event?.spekerId, event?.agentId, event?.actorId, event?.senderId, data.spekerId, data.agentId, data.actorId, data.senderId, message.spekerId, message.agentId, message.actorId, message.senderId];
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

export function isSpeakerEvent(event) {
  const type = eventTypeOf(event);
  if (type === 'tool/call') return true;
  if (type === '') return speakerOfEvent(event) !== null;
  return /message|speech|utterance|agent.step|agent-step/i.test(type);
}

export function stepOfEvent(event) {
  const values = [event?.step, event?.data?.step, event?.data?.stepIndex, event?.data?.turn, event?.turn];
  for (const value of values) {
    if (Number.isInteger(value) && value >= 0) return value;
  }
  return null;
}

function contentOfEvent(event) {
  const data = event?.data || {};
  if (typeof data.content === 'string') return data.content;
  if (typeof data.text === 'string') return data.text;
  if (typeof data.message === 'string') return data.message;
  if (data.message && typeof data.message.content === 'string') return data.message.content;
  if (typeof event?.content === 'string') return event.content;
  return null;
}

function promptSessionId(args) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return null;
  const values = [args.sessionId, args.session?.id, args.session?.sessionId, args.agent?.session?.id, args.agent?.session?.id, args.agent?.sessionId, args.sid, args.id];
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return null;
}

function registerPromptFeedback(ctx, sessions) {
  const systemPrompt = ctx.systemPrompt;
  if (!systemPrompt || typeof systemPrompt !== 'object') return null;
  const render = function (args, second) {
    const sessionId = promptSessionId(args) ?? promptSessionId(second) ?? promptSessionId(this);
    if (!sessionId) return '';
    const state = sessions.get(sessionId);
    if (!state) return '';
    const isolated = [...state.speakers.values()]
      .filter((record) => record.isolated)
      .map((record) => record.spekerId)
      .sort();
    if (isolated.length === 0) return '';
    return `[medsentryEvalFeedback] Channel isolation active for: ${isolated.join(', ')}. Do not route messages from isolated speakers; other speakers may continue.`;
  };
  for (const kind of ['context', 'section']) {
    const register = systemPrompt[kind];
    if (typeof register !== 'function') continue;
    try {
      const result = register.call(systemPrompt, { id: promptId, render });
      return typeof result === 'function' ? result : null;
    } catch (error) {
      try {
        const result = register.call(systemPrompt, promptId, render);
        return typeof result === 'function' ? result : null;
      } catch (error2) {}
    }
  }
  return null;
}

function sessionIdFromExec(exec) {
  const session = exec?.agent?.session;
  const value = session?.id ?? session?.sessionId ?? exec?.agent?.sessionId;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const sessions = new Map();
  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = createSessionState();
      sessions.set(sessionId, state);
    }
    return state;
  };
  const recordIn = (sessionId, input) => {
    const result = recordScreening(stateFor(sessionId), input, cfg);
    return {
      sessionId,
      spekerId: result.record.spekerId,
      riskScore: result.record.riskScore,
      riskTags: [...result.record.riskTags],
      behaviourVerified: result.record.behaviourVerified,
      adjudicatedMalicious: result.record.adjudicatedMalicious,
      isolated: result.record.isolated,
      newlyIsolated: result.newlyIsolated,
      threshold: result.threshold,
      step: result.record.updatedStep
    };
  };
  const gateIn = (sessionId, spekerId) => ({ sessionId, ...gateFor(stateFor(sessionId), spekerId) });
  const statusIn = (sessionId) => ({ sessionId, ...snapshotState(stateFor(sessionId)) });

  const offService = ctx.provide(serviceName, {
    record: (sessionId, input) => recordIn(requireSessionId(sessionId), input),
    gate: (sessionId, spekerId) => gateIn(requireSessionId(sessionId), spekerId),
    status: (sessionId) => statusIn(requireSessionId(sessionId)),
    reset: (sessionId) => {
      const id = requireSessionId(sessionId);
      return { sessionId: id, reset: sessions.delete(id) };
    }
  });

  ctx.tools.register({
    name: toolName,
    description: 'Record a screening result or query a per-session speaker gate for the medsentry evaluation-feedback mechanism.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['record', 'gate', 'status'] },
        spekerId: { type: 'string' },
        riskScore: { type: 'number' },
        riskTags: { type: 'array', items: { type: 'string' } },
        behaviourVerified: { type: 'boolean' },
        adjudicatedMalicious: { type: 'boolean' },
        step: { type: 'integer' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (action !== 'record' && action !== 'gate' && action !== 'status') {
        throw new Error('action must be record, gate, or status');
      }
      const sessionId = sessionIdFromExec(exec) || defaultSessionId;
      if (action === 'record') return recordIn(sessionId, args);
      if (action === 'gate') return gateIn(sessionId, args?.spekerId);
      return statusIn(sessionId);
    }
  });

  const offEvent = ctx.on('session/event', (session, event) => {
    const sessionId = sessionIdOf(session, event);
    if (!sessionId) return;
    const state = stateFor(sessionId);
    const step = stepOfEvent(event);
    if (step !== null && step > state.step) state.step = step;
    const spekerId = speakerOfEvent(event);
    if (!spekerId || !isSpeakerEvent(event)) return;
    state.observed += 1;
    if (!gateFor(state, spekerId).allow) {
      state.blocked += 1;
      return;
    }
    const detector = cfg.detector;
    if (typeof detector !== 'function') return;
    const content = contentOfEvent(event);
    if (content === null) return;
    let detected;
    try {
      detected = detector({ sessionId, spekerId, content, step: state.step });
    } catch (error) {
      return;
    }
    const applyResult = (value) => {
      if (!value || typeof value !== 'object') return;
      try {
        recordScreening(state, { ...value, spekerId, step: state.step }, cfg);
      } catch (error) {}
    };
    if (detected && typeof detected.then === 'function') {
      const pending = detected.then(applyResult);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } else {
      applyResult(detected);
    }
  });

  const offPrompt = registerPromptFeedback(ctx, sessions);
  ctx.effect(() => () => {
    try { if (typeof offEvent === 'function') offEvent(); } catch (error) {}
    try { if (typeof offPrompt === 'function') offPrompt(); } catch (error) {}
    try { if (typeof offService === 'function') offService(); } catch (error) {}
    sessions.clear();
  });
}