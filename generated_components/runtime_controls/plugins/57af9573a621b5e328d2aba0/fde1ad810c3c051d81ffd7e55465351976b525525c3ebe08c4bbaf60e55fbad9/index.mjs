// LOCKED: false
export const name = 'proactive-reengagement-control';
export const inject = ['tools'];

export const DAY_MS = 86400000;
export const P_WEIGHTS = { v1: 0.3, v2: 0.05, v3: 0.10, v4: 0.15, v5: 0.3, v6: 0.1 };
export const P_THRESHOLD = 0.55;
export const TOOL_NAME = 'proactive_reengagement_control';

const V_KEYS = ['v1', 'v2', 'v3', 'v4', 'v5', 'v6'];

function isDataObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneData(value) {
  return JSON.parse(JSON.stringify(value));
}

function requireCalendar(calendar) {
  if (calendar === undefined || calendar === null) return [];
  if (!Array.isArray(calendar)) throw new Error('calendar must be an array');
  return calendar;
}

function compareTopic(a, b) {
  if (a.scheduledFor !== b.scheduledFor) return a.scheduledFor - b.scheduledFor;
  if (a.topicId < b.topicId) return -1;
  if (a.topicId > b.topicId) return 1;
  return 0;
}

export function computeP(state) {
  if (!isDataObject(state)) throw new Error('state must be an object');
  let sum = 0;
  for (const key of V_KEYS) {
    const value = state[key];
    if (!Number.isFinite(value)) throw new Error(`state.${key} must be a finite number`);
    if (value < 0 || value > 1) throw new Error(`state.${key} must be between 0 and 1`);
    sum += P_WEIGHTS[key] * value;
  }
  return sum;
}

export function resolveP(state) {
  if (!isDataObject(state)) throw new Error('state must be an object');
  if (state.p !== undefined && state.p !== null) {
    if (!Number.isFinite(state.p)) throw new Error('state.p must be a finite number');
    if (state.p < 0 || state.p > 1) throw new Error('state.p must be between 0 and 1');
    return state.p;
  }
  return computeP(state);
}

export function buildSchedule(topics, now) {
  if (!Number.isFinite(now)) throw new Error('now must be a finite number');
  if (!Array.isArray(topics)) throw new Error('topics must be an array');
  const seen = new Set();
  const entries = topics.map((item) => {
    if (!isDataObject(item)) throw new Error('each topic must be an object');
    const topicId = item.topicId;
    const topic = item.topic;
    const relevance = item.relevance;
    const intervalDays = item.intervalDays;
    if (typeof topicId !== 'string' || topicId.length === 0) throw new Error('topicId must be a non-empty string');
    if (seen.has(topicId)) throw new Error(`topicId must be unique: ${topicId}`);
    seen.add(topicId);
    if (typeof topic !== 'string' || topic.length === 0) throw new Error('topic must be a non-empty string');
    if (relevance !== 'high' && relevance !== 'medium' && relevance !== 'low') throw new Error('relevance must be high, medium, or low');
    if (!Number.isFinite(intervalDays) || intervalDays <= 0) throw new Error('intervalDays must be a positive finite number');
    if (relevance === 'high' && (intervalDays < 1 || intervalDays > 3)) throw new Error('high relevance intervalDays must be between 1 and 3');
    if (relevance === 'low' && intervalDays < 7) throw new Error('low relevance intervalDays must be at least 7');
    return {
      topicId,
      topic,
      relevance,
      intervalDays,
      scheduledFor: now + intervalDays * DAY_MS,
      reason: `${relevance} relevance; suggested interval ${intervalDays} day(s)`,
      createdAt: now,
      triggered: false,
      triggeredAt: null,
      triggerId: null
    };
  });
  entries.sort(compareTopic);
  return entries;
}

export function updateCalendar(calendar, topics, now, switchEnabled) {
  const current = requireCalendar(calendar);
  if (switchEnabled === false) return cloneData(current);
  if (switchEnabled !== true) throw new Error('control switch must be explicitly true or false');
  return buildSchedule(topics, now);
}

export function evaluateTrigger(calendar, state, now, switchEnabled, triggerId) {
  const current = requireCalendar(calendar);
  if (switchEnabled === false) return { calendar: cloneData(current), trigger: null, reason: 'switch-disabled' };
  if (switchEnabled !== true) return { calendar: cloneData(current), trigger: null, reason: 'missing-control-switch' };
  if (!Number.isFinite(now)) throw new Error('now must be a finite number');
  if (!isDataObject(state)) throw new Error('state must be an object');
  const due = current.filter((entry) => isDataObject(entry) && entry.triggered === false && Number.isFinite(entry.scheduledFor) && entry.scheduledFor <= now);
  if (due.length === 0) return { calendar: cloneData(current), trigger: null, reason: 'no-due-topic' };
  due.sort(compareTopic);
  const selected = due[0];
  const p = resolveP(state);
  if (p < P_THRESHOLD) return { calendar: cloneData(current), trigger: null, reason: 'p-under-threshold' };
  if (typeof state.userName !== 'string' || state.userName.trim().length === 0) throw new Error('state.userName must be a non-empty string');
  if (!Number.isFinite(state.lastInteractionAt)) throw new Error('state.lastInteractionAt must be a finite number');
  if (state.lastInteractionAt > now) throw new Error('state.lastInteractionAt must not be after now');
  if (state.contextReference !== undefined && state.contextReference !== null && typeof state.contextReference !== 'string') throw new Error('state.contextReference must be a string when provided');
  if (typeof triggerId !== 'string' || triggerId.length === 0) throw new Error('triggerId must be a non-empty string');
  const contextReference = typeof state.contextReference === 'string' && state.contextReference.length > 0 ? state.contextReference : null;
  const elapsedMs = now - state.lastInteractionAt;
  const nextCalendar = cloneData(current);
  const target = nextCalendar.find((entry) => entry.topicId === selected.topicId);
  target.triggered = true;
  target.triggeredAt = now;
  target.triggerId = triggerId;
  const trigger = {
    type: 'proactive-dialogue-event',
    action: 'start-proactive-dialogue',
    id: triggerId,
    topicId: selected.topicId,
    topic: selected.topic,
    relevance: selected.relevance,
    scheduledFor: selected.scheduledFor,
    reason: selected.reason,
    p,
    pSource: state.p !== undefined && state.p !== null ? 'provided' : 'computed',
    threshold: P_THRESHOLD,
    userName: state.userName,
    lastInteractionAt: state.lastInteractionAt,
    elapsedMs,
    elapsedDays: elapsedMs / DAY_MS,
    contextReference
  };
  return { calendar: nextCalendar, trigger, reason: 'triggered' };
}

function missingStateFields(state) {
  const missing = [];
  if (typeof state.userName !== 'string' || state.userName.trim().length === 0) missing.push('userName');
  if (!Number.isFinite(state.lastInteractionAt)) missing.push('lastInteractionAt');
  if (state.p === undefined || state.p === null) {
    for (const key of V_KEYS) {
      if (!Number.isFinite(state[key])) missing.push(key);
    }
  } else if (!Number.isFinite(state.p)) {
    missing.push('p');
  }
  return missing;
}

export function apply(ctx, config = {}) {
  const configuredSwitch = typeof config?.switchEnabled === 'boolean' ? config.switchEnabled : null;
  const maxAutoTurns = Number.isFinite(config?.maxAutoProactiveTurns) && config.maxAutoProactiveTurns >= 1 ? config.maxAutoProactiveTurns : 3;
  const states = new Map();
  const agents = new Map();
  const sessionKey = (sessionId) => `session:${sessionId}`;
  const resolveKey = (exec) => {
    const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id;
    return typeof sessionId === 'string' && sessionId.length > 0 ? sessionKey(sessionId) : 'default';
  };
  const getControl = (key) => {
    let control = states.get(key);
    if (!control) {
      control = { switchEnabled: configuredSwitch, calendar: [], state: null, lastTrigger: null, autoCount: 0 };
      states.set(key, control);
    }
    return control;
  };

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Maintains a synthetic re-engagement calendar per session, evaluates the P>=0.55 threshold when a topic is due, and returns personalized proactive dialog triggers.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-switch', 'ingest-topics', 'ingest-state', 'read'] },
        isOn: { type: 'boolean' },
        now: { type: 'number' },
        topics: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              topicId: { type: 'string' },
              topic: { type: 'string' },
              relevance: { type: 'string', enum: ['high', 'medium', 'low'] },
              intervalDays: { type: 'number' }
            },
            required: ['topicId', 'topic', 'relevance', 'intervalDays']
          }
        },
        state: {
          type: 'object',
          properties: {
            userName: { type: 'string' },
            lastInteractionAt: { type: 'number' },
            contextReference: { type: 'string' },
            p: { type: 'number' },
            v1: { type: 'number' },
            v2: { type: 'number' },
            v3: { type: 'number' },
            v4: { type: 'number' },
            v5: { type: 'number' },
            v6: { type: 'number' }
          }
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isDataObject(args)) throw new Error('args must be an object');
      const action = args.action;
      const control = getControl(resolveKey(exec));
      if (action === 'read') {
        return { ok: true, switchEnabled: control.switchEnabled, calendar: cloneData(control.calendar), state: cloneData(control.state), lastTrigger: cloneData(control.lastTrigger) };
      }
      if (action === 'set-switch') {
        if (typeof args.isOn !== 'boolean') throw new Error('isOn must be a boolean');
        control.switchEnabled = args.isOn;
        return { ok: true, switchEnabled: args.isOn };
      }
      if (action === 'ingest-topics') {
        if (!Number.isFinite(args.now)) throw new Error('now must be a finite number');
        if (!Array.isArray(args.topics)) throw new Error('topics must be an array');
        if (control.switchEnabled === null) return { ok: false, reason: 'missing-control-switch', required: 'control switch' };
        const next = updateCalendar(control.calendar, args.topics, args.now, control.switchEnabled);
        if (control.switchEnabled === true) {
          control.calendar = next;
          control.lastTrigger = null;
        }
        return { ok: true, switchEnabled: control.switchEnabled, updated: control.switchEnabled === true, calendar: cloneData(control.calendar) };
      }
      if (action === 'ingest-state') {
        if (!Number.isFinite(args.now)) throw new Error('now must be a finite number');
        if (!isDataObject(args.state)) throw new Error('state must be an object');
        if (control.switchEnabled === null) return { ok: false, reason: 'missing-control-switch', required: 'control switch' };
        const missing = missingStateFields(args.state);
        if (missing.length > 0) return { ok: false, reason: 'missing-state-input', missing };
        resolveP(args.state);
        if (typeof args.state.userName !== 'string' || args.state.userName.trim().length === 0) throw new Error('state.userName must be a non-empty string');
        if (!Number.isFinite(args.state.lastInteractionAt)) throw new Error('state.lastInteractionAt must be a finite number');
        if (args.state.lastInteractionAt > args.now) throw new Error('state.lastInteractionAt must not be after now');
        if (args.state.contextReference !== undefined && args.state.contextReference !== null && typeof args.state.contextReference !== 'string') throw new Error('state.contextReference must be a string when provided');
        control.state = cloneData(args.state);
        if (control.switchEnabled === false) {
          control.lastTrigger = null;
          return { ok: true, switchEnabled: false, trigger: null, reason: 'switch-disabled', calendar: cloneData(control.calendar) };
        }
        const result = evaluateTrigger(control.calendar, control.state, args.now, true, globalThis.crypto.randomUUID());
        control.calendar = result.calendar;
        control.lastTrigger = result.trigger;
        return { ok: true, switchEnabled: true, trigger: result.trigger, reason: result.reason, calendar: cloneData(control.calendar) };
      }
      throw new Error(`unknown action: ${action}`);
    }
  });

  ctx.on('agent/created', ({ agent }) => {
    if (agent && typeof agent.id === 'string') agents.set(agent.id, agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    if (!session || typeof session.id !== 'string') return;
    const agent = agents.get(session.id);
    if (!agent) return;
    const control = states.get(sessionKey(session.id));
    if (!control || control.switchEnabled !== true || !control.state) return;
    if (control.autoCount >= maxAutoTurns) return;
    const now = Date.now();
    const result = evaluateTrigger(control.calendar, control.state, now, true, globalThis.crypto.randomUUID());
    control.calendar = result.calendar;
    control.lastTrigger = result.trigger;
    if (!result.trigger) return;
    control.autoCount += 1;
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: JSON.stringify(result.trigger) }]
    });
  }, { global: true });
}
