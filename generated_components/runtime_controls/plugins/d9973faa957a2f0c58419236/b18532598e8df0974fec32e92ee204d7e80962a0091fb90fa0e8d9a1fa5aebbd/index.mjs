// LOCKED: false
export const name = 'dialog-topic-rotation-gate';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'dialog_topic_rotation_gate';
const TEN_TURN_WINDOW = 10;
const TOPIC_TURN_THRESHOLD = 3;
const COOLDOWN_TURNS = 3;
function assertTopicState(state) {
  if (!state || typeof state !== 'object') throw new TypeError('topic state must be an object');
  if (typeof state.sessionId !== 'string' || state.sessionId.length === 0) throw new TypeError('state.sessionId must be a non-empty string');
  if (typeof state.currentTopic !== 'string' || state.currentTopic.length === 0) throw new TypeError('state.currentTopic must be a non-empty string');
  if (!Array.isArray(state.topicList) || state.topicList.length === 0 || state.topicList.some(t => typeof t !== 'string' || t.length === 0)) throw new TypeError('state.topicList must be an array of non-empty strings');
  if (!Number.isInteger(state.sessionTurn) || state.sessionTurn < 0) throw new TypeError('state.sessionTurn must be a non-negative integer');
  if (!Number.isInteger(state.topicTurns) || state.topicTurns < 0) throw new TypeError('state.topicTurns must be a non-negative integer');
  if (state.lastTopicUpdateTurn !== null && (!Number.isInteger(state.lastTopicUpdateTurn) || state.lastTopicUpdateTurn < 1)) throw new TypeError('state.lastTopicUpdateTurn must be null or a positive integer');
  if (state.pendingRedirect !== null && typeof state.pendingRedirect !== 'string') throw new TypeError('state.pendingRedirect must be null or a string');
}
function cloneTopicState(state) {
  return { ...state, topicList: state.topicList.slice() };
}
export function createTopicState(input) {
  if (!input || typeof input !== 'object') throw new TypeError('topic state input must be an object');
  const sessionId = input.sessionId;
  const currentTopic = input.currentTopic;
  const topicList = input.topicList;
  const sessionTurn = input.sessionTurn ?? 0;
  const topicTurns = input.topicTurns ?? 0;
  const lastTopicUpdateTurn = input.lastTopicUpdateTurn ?? null;
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0) throw new TypeError('sessionId must be a non-empty string');
  if (typeof currentTopic !== 'string' || currentTopic.trim().length === 0) throw new TypeError('currentTopic must be a non-empty string');
  if (!Array.isArray(topicList) || topicList.length === 0 || topicList.some(t => typeof t !== 'string' || t.trim().length === 0)) throw new TypeError('topicList must be a non-empty array of non-empty strings');
  if (!Number.isInteger(sessionTurn) || sessionTurn < 0) throw new TypeError('sessionTurn must be a non-negative integer');
  if (!Number.isInteger(topicTurns) || topicTurns < 0 || topicTurns > sessionTurn) throw new TypeError('topicTurns must be an integer between 0 and sessionTurn');
  if (lastTopicUpdateTurn !== null && (!Number.isInteger(lastTopicUpdateTurn) || lastTopicUpdateTurn < 1 || lastTopicUpdateTurn > sessionTurn)) throw new TypeError('lastTopicUpdateTurn must be null or an integer between 1 and sessionTurn');
  return { sessionId: sessionId, currentTopic: currentTopic, topicList: topicList.slice(), topicTurns: topicTurns, sessionTurn: sessionTurn, lastTopicUpdateTurn: lastTopicUpdateTurn, pendingRedirect: null };
}
export function recordTopicTurn(state) {
  assertTopicState(state);
  const next = cloneTopicState(state);
  next.sessionTurn = state.sessionTurn + 1;
  next.topicTurns = state.topicTurns + 1;
  next.pendingRedirect = null;
  return next;
}
export function evaluateTopicRotation(state, input) {
  assertTopicState(state);
  if (!input || typeof input !== 'object') throw new TypeError('signal input must be an object');
  const resolution = input.resolution;
  const selectedTopic = input.selectedTopic;
  if (resolution !== undefined && typeof resolution !== 'boolean') throw new TypeError('resolution must be a boolean when provided');
  if (selectedTopic !== undefined && typeof selectedTopic !== 'string') throw new TypeError('selectedTopic must be a string when provided');
  const noop = (reason, missing) => {
    const out = { state: cloneTopicState(state), topicChanged: false, reason: reason, redirectMessage: null };
    if (missing !== undefined) out.missing = missing;
    return out;
  };
  if (state.sessionTurn < 1) return noop('session-turn-not-started');
  if (state.sessionTurn > TEN_TURN_WINDOW) return noop('outside-ten-turn-window');
  if (state.topicTurns <= TOPIC_TURN_THRESHOLD) return noop('topic-not-past-three-turns');
  if (resolution === undefined) return noop('missing-resolution', 'resolution');
  if (resolution === false) return noop('topic-unresolved');
  if (state.lastTopicUpdateTurn !== null && state.lastTopicUpdateTurn <= TEN_TURN_WINDOW && state.sessionTurn - state.lastTopicUpdateTurn <= COOLDOWN_TURNS) return noop('topic-change-cooldown');
  if (selectedTopic === undefined || selectedTopic.trim().length === 0) return noop('missing-selected-topic', 'selectedTopic');
  if (!state.topicList.includes(selectedTopic)) return noop('selected-topic-not-in-list');
  if (selectedTopic === state.currentTopic) return noop('selected-topic-not-new');
  const redirectMessage = 'Current topic ' + state.currentTopic + ' is fully addressed. Guide the conversation naturally to the relevant new topic from the predefined list: ' + selectedTopic + '.';
  const next = cloneTopicState(state);
  next.currentTopic = selectedTopic;
  next.topicTurns = 0;
  next.lastTopicUpdateTurn = state.sessionTurn;
  next.pendingRedirect = redirectMessage;
  return { state: next, topicChanged: true, reason: 'topic-redirected', redirectMessage: redirectMessage };
}
export function stepTopicTurn(state, input) {
  assertTopicState(state);
  const advanced = recordTopicTurn(state);
  if (input === undefined || input === null) {
    return { state: advanced, topicChanged: false, reason: 'missing-resolution', missing: 'resolution', redirectMessage: null };
  }
  return evaluateTopicRotation(advanced, input);
}
export function renderTopicPrompt(state) {
  if (!state) return '';
  assertTopicState(state);
  const lines = ['[dialog-topic-rotation-gate] Current topic: ' + state.currentTopic];
  if (state.pendingRedirect) lines.push(state.pendingRedirect);
  return lines.join(String.fromCharCode(10));
}
function publicTopicState(state) {
  return {
    sessionId: state.sessionId,
    currentTopic: state.currentTopic,
    topicList: state.topicList.slice(),
    topicTurns: state.topicTurns,
    sessionTurn: state.sessionTurn,
    lastTopicUpdateTurn: state.lastTopicUpdateTurn,
    inTenTurnWindow: state.sessionTurn >= 1 && state.sessionTurn <= TEN_TURN_WINDOW,
    turnsSinceLastTopicUpdate: state.lastTopicUpdateTurn === null ? null : state.sessionTurn - state.lastTopicUpdateTurn,
    pendingRedirect: state.pendingRedirect
  };
}
function firstPresent(obj, keys) {
  for (const key of keys) {
    if (obj !== null && obj !== undefined && obj[key] !== undefined) return obj[key];
  }
  return undefined;
}
function readEventSignal(event) {
  const sources = [event, event && event.data, event && event.payload];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const rawResolution = firstPresent(source, ['topicResolution', 'resolution', 'resolved', 'topicResolved', 'isTopicResolved']);
    const rawTopic = firstPresent(source, ['selectedTopic', 'nextTopic', 'relevantTopic', 'topicSelection', 'newTopic']);
    const resolution = typeof rawResolution === 'boolean' ? rawResolution : undefined;
    const selectedTopic = typeof rawTopic === 'string' ? rawTopic : undefined;
    if (resolution !== undefined || selectedTopic !== undefined) return { resolution: resolution, selectedTopic: selectedTopic };
  }
  return null;
}
function readEventType(event) {
  if (!event || typeof event !== 'object') return '';
  const value = event.type ?? event.kind ?? event.name ?? '';
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function isUserMessageEvent(event) {
  const t = readEventType(event);
  return t === 'user/message' || t === 'message/user' || t === 'user-message';
}
function sessionObjectId(value) {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (!value || typeof value !== 'object') return null;
  const id = value.sessionId ?? value.id ?? value.session?.id ?? value.session?.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
function contextSessionId(value) {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (!value || typeof value !== 'object') return null;
  const id = value.sessionId ?? value.session?.id ?? value.session?.sessionId ?? value.agent?.session?.id ?? value.agent?.session?.sessionId ?? value.agent?.sessionId ?? value.agentSessionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
function execSessionId(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const id = exec.agent?.session?.id ?? exec.agent?.session?.sessionId ?? exec.agent?.sessionId ?? exec.session?.id ?? exec.sessionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
function resolveToolSessionId(args, exec) {
  const fromExec = execSessionId(exec);
  const fromArgs = typeof args.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : null;
  if (fromExec && fromArgs && fromExec !== fromArgs) throw new Error('sessionId does not match the agent session');
  return fromExec ?? fromArgs;
}
function executeControl(args, exec, states) {
  if (!args || typeof args !== 'object') throw new TypeError('arguments must be an object');
  const action = args.action;
  if (action !== 'configure' && action !== 'signal' && action !== 'clear') throw new TypeError('action must be configure, signal, or clear');
  if (args.sessionId !== undefined && (typeof args.sessionId !== 'string' || args.sessionId.length === 0)) throw new TypeError('sessionId must be a non-empty string when provided');
  if (args.resolution !== undefined && typeof args.resolution !== 'boolean') throw new TypeError('resolution must be a boolean when provided');
  if (args.selectedTopic !== undefined && typeof args.selectedTopic !== 'string') throw new TypeError('selectedTopic must be a string when provided');
  const sid = resolveToolSessionId(args, exec);
  if (!sid) return { accepted: false, action: action, sessionId: null, topicChanged: false, reason: 'missing-session-id', state: null, redirectMessage: null };
  if (action === 'configure') {
    if (args.currentTopic === undefined) throw new TypeError('currentTopic is required for configure');
    if (args.topicList === undefined) throw new TypeError('topicList is required for configure');
    const state = createTopicState({ sessionId: sid, currentTopic: args.currentTopic, topicList: args.topicList, sessionTurn: args.sessionTurn, topicTurns: args.topicTurns, lastTopicUpdateTurn: args.lastTopicUpdateTurn });
    states.set(sid, state);
    return { accepted: true, action: action, sessionId: sid, topicChanged: false, reason: null, state: publicTopicState(state), redirectMessage: null };
  }
  if (action === 'signal') {
    const existing = states.get(sid);
    if (!existing) return { accepted: false, action: action, sessionId: sid, topicChanged: false, reason: 'topic-state-not-configured', state: null, redirectMessage: null };
    const result = evaluateTopicRotation(existing, { resolution: args.resolution, selectedTopic: args.selectedTopic });
    states.set(sid, result.state);
    return { accepted: true, action: action, sessionId: sid, topicChanged: result.topicChanged, reason: result.reason, missing: result.missing ?? null, state: publicTopicState(result.state), redirectMessage: result.redirectMessage };
  }
  const cleared = states.delete(sid);
  return { accepted: true, action: action, sessionId: sid, topicChanged: false, reason: cleared ? 'state-cleared' : 'no-state-to-clear', state: null, redirectMessage: null };
}
export function apply(ctx, config = {}) {
  const states = new Map();
  ctx.on('session/event', (first, second) => {
    let session;
    let event;
    if (second !== undefined) {
      session = first;
      event = second;
    } else if (first && typeof first === 'object' && first.event && typeof first.event === 'object') {
      session = first.session;
      event = first.event;
    } else {
      session = first && typeof first === 'object' ? first.session : undefined;
      event = first;
    }
    let sid = sessionObjectId(session);
    if (!sid) sid = contextSessionId(event);
    if (!sid) return;
    const t = readEventType(event);
    if (t === 'session/end' || t === 'session/ended' || t === 'session/closed') {
      states.delete(sid);
      return;
    }
    if (!isUserMessageEvent(event)) return;
    const state = states.get(sid);
    if (!state) return;
    const signal = readEventSignal(event);
    if (signal) {
      states.set(sid, stepTopicTurn(state, signal).state);
    } else {
      states.set(sid, recordTopicTurn(state));
    }
  });
  ctx.systemPrompt.section({
    name: 'dialog-topic-rotation-gate.prompt',
    order: 650,
    text: (assembleCtx) => {
      const sid = contextSessionId(assembleCtx);
      if (sid) {
        const state = states.get(sid);
        return state ? renderTopicPrompt(state) : '';
      }
      if (states.size === 1) {
        const only = states.values().next().value;
        return renderTopicPrompt(only);
      }
      return '';
    }
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '维护跨轮话题状态并按外部输入执行话题转向门控。action=configure 初始化或替换会话话题状态（currentTopic、topicList、sessionTurn、topicTurns、可选 lastTopicUpdateTurn）；action=signal 提交 resolution 布尔值与外部选择且必须位于 topicList 内的 selectedTopic，返回是否换题、更新后的状态与转向指令；action=clear 清除该会话状态。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'signal', 'clear'] },
        sessionId: { type: 'string' },
        currentTopic: { type: 'string' },
        topicList: { type: 'array', items: { type: 'string' } },
        sessionTurn: { type: 'integer', minimum: 0 },
        topicTurns: { type: 'integer', minimum: 0 },
        lastTopicUpdateTurn: { type: 'integer', minimum: 1 },
        resolution: { type: 'boolean' },
        selectedTopic: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => executeControl(args, exec, states)
  });
  ctx.effect(() => () => {
    states.clear();
  });
}