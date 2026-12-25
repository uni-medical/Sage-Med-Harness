// LOCKED: false
export const name = 'episode-termination-control';
export const inject = [];

const DEFAULT_MAX_TURNS = 6;

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 1;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function normalizeConfig(config = {}) {
  const source = config && typeof config === 'object' ? config : {};
  if (source.active !== undefined && typeof source.active !== 'boolean') {
    throw new Error('episode-termination-control: active must be a boolean');
  }
  const active = source.active !== false;
  const maxTurns = source.maxTurns === undefined ? DEFAULT_MAX_TURNS : source.maxTurns;
  if (!isPositiveInteger(maxTurns)) {
    throw new Error('episode-termination-control: maxTurns must be a positive integer');
  }
  const rawMaxTokens = source.maxTokens;
  let maxTokens = null;
  if (rawMaxTokens !== undefined && rawMaxTokens !== null) {
    if (typeof rawMaxTokens !== 'number' || !Number.isFinite(rawMaxTokens) || rawMaxTokens <= 0) {
      throw new Error('episode-termination-control: maxTokens must be a positive finite number when provided');
    }
    maxTokens = rawMaxTokens;
  }
  return { active, maxTurns, maxTokens, missing: maxTokens === null ? ['maxTokens'] : [] };
}

export function createEpisodeState(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('episode-termination-control: sessionId must be a non-empty string');
  }
  return { sessionId, turns: 0, tokens: 0, terminated: false, reason: null, answer: null, blockedToolCalls: 0 };
}

function termReasonForBudget(state, config) {
  if (config.maxTokens !== null && state.tokens > config.maxTokens) return 'token-budget';
  if (state.turns > config.maxTurns) return 'turn-budget';
  return null;
}

export function ingestEpisode(state, input, config = {}) {
  if (!state || typeof state !== 'object' || typeof state.sessionId !== 'string') {
    throw new Error('episode-termination-control: a valid episode state is required');
  }
  const cfg = normalizeConfig(config);
  if (!input || typeof input !== 'object' || typeof input.kind !== 'string') {
    throw new Error('episode-termination-control: input.kind is required');
  }
  const kind = input.kind;
  if (kind !== 'tool-call' && kind !== 'final-answer' && kind !== 'finish' && kind !== 'token-usage') {
    throw new Error('episode-termination-control: unsupported input.kind');
  }
  if (input.tokens !== undefined && !isNonNegativeNumber(input.tokens)) {
    throw new Error('episode-termination-control: tokens must be a non-negative finite number');
  }
  if (kind === 'token-usage' && input.tokens === undefined) {
    throw new Error('episode-termination-control: token-usage requires tokens');
  }
  const finalized = kind === 'final-answer' || kind === 'finish';
  if (finalized && typeof input.answer !== 'string') {
    throw new Error('episode-termination-control: final answer requires a string answer');
  }
  const next = { ...state };
  const wasTerminated = state.terminated === true;
  if (wasTerminated) {
    if (kind === 'tool-call') next.blockedToolCalls = (next.blockedToolCalls ?? 0) + 1;
    if (finalized && next.answer === null) next.answer = input.answer;
    return { state: next, terminated: true, allowToolCall: false, reason: next.reason, freshTermination: false };
  }
  if (input.tokens !== undefined) next.tokens = (next.tokens ?? 0) + input.tokens;
  if (kind === 'tool-call' || finalized) next.turns = (next.turns ?? 0) + 1;
  if (finalized) {
    next.answer = input.answer;
    if (!cfg.active) {
      return { state: next, terminated: false, allowToolCall: true, reason: null, freshTermination: false };
    }
    next.terminated = true;
    next.reason = kind;
    return { state: next, terminated: true, allowToolCall: false, reason: kind, freshTermination: true };
  }
  const breach = cfg.active ? termReasonForBudget(next, cfg) : null;
  if (breach) {
    next.terminated = true;
    next.reason = breach;
    if (kind === 'tool-call') next.blockedToolCalls = (next.blockedToolCalls ?? 0) + 1;
    return { state: next, terminated: true, allowToolCall: false, reason: breach, freshTermination: true };
  }
  return { state: next, terminated: false, allowToolCall: true, reason: null, freshTermination: false };
}

export function createEpisodeTerminationController(config = {}, hooks = {}) {
  const cfg = normalizeConfig(config);
  const states = new Map();
  const stateFor = (sessionId) => {
    let current = states.get(sessionId);
    if (!current) {
      current = createEpisodeState(sessionId);
      states.set(sessionId, current);
    }
    return current;
  };
  return {
    get active() { return cfg.active; },
    get config() { return { active: cfg.active, maxTurns: cfg.maxTurns, maxTokens: cfg.maxTokens, missing: [...cfg.missing] }; },
    get missing() { return [...cfg.missing]; },
    stateOf(sessionId) {
      const current = states.get(sessionId);
      return current ? { ...current } : null;
    },
    ingest(sessionId, input) {
      const previous = stateFor(sessionId);
      const result = ingestEpisode(previous, input, cfg);
      states.set(sessionId, result.state);
      if (result.freshTermination && cfg.active && typeof hooks.onTerminated === 'function') {
        hooks.onTerminated(sessionId, { ...result.state });
      }
      return { ...result, state: { ...result.state } };
    },
    resetSession(sessionId) { states.delete(sessionId); },
    clearAll() { states.clear(); },
  };
}

function eventData(event) {
  if (event && typeof event === 'object') {
    if (event.data && typeof event.data === 'object') return event.data;
    if (event.payload && typeof event.payload === 'object') return event.payload;
  }
  return event;
}

function extractTokens(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (value && typeof value === 'object') {
      for (const key of ['totalTokens', 'total_tokens', 'tokens']) {
        const amount = value[key];
        if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) return amount;
      }
    }
  }
  return undefined;
}

function hasToolCallContent(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasToolCallContent(item)) return true;
    }
    return false;
  }
  const kind = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  if (kind === 'tool-call' || kind === 'tool_call' || kind === 'tool-call-content' || kind === 'tool_use' || kind === 'tool-use' || kind === 'toolcall') return true;
  for (const key of ['toolCalls', 'tool_calls', 'toolUses', 'tool_uses']) {
    if (Array.isArray(value[key]) && value[key].length > 0) return true;
  }
  for (const key of ['message', 'content', 'parts', 'blocks']) {
    const child = value[key];
    if (child && typeof child === 'object' && hasToolCallContent(child)) return true;
  }
  return false;
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    let text = '';
    for (const item of value) {
      const part = textOf(item);
      if (typeof part === 'string') text += part;
    }
    return text.length > 0 ? text : undefined;
  }
  if (value && typeof value === 'object') {
    for (const key of ['text', 'delta', 'answer', 'finalAnswer']) {
      if (typeof value[key] === 'string' && value[key].length > 0) return value[key];
    }
    for (const key of ['message', 'content', 'parts', 'blocks', 'response', 'output', 'assistant']) {
      if (value[key] !== undefined && value[key] !== value) {
        const part = textOf(value[key]);
        if (typeof part === 'string' && part.length > 0) return part;
      }
    }
    if (typeof value.text === 'string') return value.text;
  }
  return undefined;
}

export function eventToInput(event) {
  if (!event || typeof event !== 'object') return null;
  const type = typeof event.type === 'string' ? event.type : '';
  const lowerType = type.toLowerCase();
  const data = eventData(event);
  const usage = data?.usage ?? event.usage;
  const tokenValue = extractTokens(data?.tokens, event.tokens, usage);
  const hasTokens = tokenValue !== undefined;

  if (lowerType === 'tool/call' || lowerType === 'tool/call/start' || lowerType === 'tool_call') {
    const rawName = data?.name ?? data?.toolName ?? data?.tool?.name ?? event.name ?? event.toolName;
    const leaf = typeof rawName === 'string' ? rawName.toLowerCase().split(/[.:/_-]/).pop() : '';
    if (leaf === 'finish') {
      let args = data?.arguments ?? data?.args;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch (error) { args = undefined; }
      }
      const answer = textOf(data?.answer) ?? textOf(data?.text) ?? textOf(data?.content) ?? textOf(data?.message) ?? (args && typeof args === 'object' ? textOf(args.answer) ?? textOf(args.text) : undefined) ?? '';
      const finishInput = { kind: 'finish', answer };
      if (hasTokens) finishInput.tokens = tokenValue;
      return finishInput;
    }
    const toolInput = { kind: 'tool-call' };
    if (hasTokens) toolInput.tokens = tokenValue;
    return toolInput;
  }

  const streamingType = lowerType.includes('delta') || lowerType.includes('chunk') || lowerType.includes('stream') || lowerType.includes('thinking') || lowerType.includes('reason');
  const dataFinal = data !== event && (data.final === true || data.isFinal === true || data.is_final === true || typeof data.finalAnswer === 'string');
  const eventFinal = event.final === true || event.isFinal === true || event.is_final === true || typeof event.finalAnswer === 'string';
  const typeFinal = !streamingType && (lowerType === 'final-answer' || lowerType === 'assistant/final' || lowerType === 'assistant/final-answer' || lowerType === 'final/answer' || lowerType.includes('final-answer') || lowerType.includes('final_answer') || lowerType.endsWith('/final') || lowerType === 'final' || lowerType === 'assistant/answer' || lowerType === 'assistant/complete' || lowerType === 'assistant/completion');
  if (dataFinal || eventFinal || typeFinal) {
    const answer = textOf(data?.finalAnswer) ?? textOf(data?.answer) ?? textOf(data?.text) ?? textOf(data?.message) ?? textOf(data?.content) ?? textOf(event.finalAnswer) ?? textOf(event.answer) ?? textOf(event.text) ?? textOf(event.message) ?? textOf(event.content) ?? textOf(data) ?? '';
    const finalInput = { kind: 'final-answer', answer };
    if (hasTokens) finalInput.tokens = tokenValue;
    return finalInput;
  }

  const assistantMessageType = !streamingType && ((lowerType.startsWith('assistant/') && (lowerType.includes('message') || lowerType.includes('response') || lowerType.includes('reply') || lowerType.includes('output') || lowerType.includes('answer') || lowerType === 'assistant/content' || lowerType === 'assistant/text')) || lowerType === 'message/assistant');
  if (assistantMessageType && !hasToolCallContent(data) && !hasToolCallContent(event)) {
    const answer = textOf(data?.message) ?? textOf(data?.content) ?? textOf(data?.text) ?? textOf(data?.answer) ?? textOf(data) ?? '';
    if (typeof answer === 'string' && answer.length > 0) {
      const finalInput = { kind: 'final-answer', answer };
      if (hasTokens) finalInput.tokens = tokenValue;
      return finalInput;
    }
  }

  if (lowerType === 'turn/end' || lowerType === 'turn/complete') {
    const answer = textOf(data?.finalAnswer) ?? textOf(data?.answer) ?? textOf(data?.message) ?? textOf(data?.response) ?? textOf(data?.output);
    if (typeof answer === 'string' && answer.length > 0) {
      const finalInput = { kind: 'final-answer', answer };
      if (hasTokens) finalInput.tokens = tokenValue;
      return finalInput;
    }
  }

  if (lowerType.includes('usage') || lowerType.includes('token') || (hasTokens && (lowerType.includes('turn/') || lowerType.includes('step/') || lowerType.includes('request/') || lowerType.includes('llm/')))) {
    if (!hasTokens) return null;
    return { kind: 'token-usage', tokens: tokenValue };
  }
  return null;
}

function readSessionId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (!value || typeof value !== 'object') return null;
  for (const key of ['sessionId', 'session_id']) {
    if (typeof value[key] === 'string' && value[key].length > 0) return value[key];
  }
  if (typeof value.session === 'string' && value.session.length > 0) return value.session;
  if (value.session && typeof value.session === 'object') {
    for (const key of ['id', 'sessionId', 'session_id']) {
      if (typeof value.session[key] === 'string' && value.session[key].length > 0) return value.session[key];
    }
  }
  if (typeof value.type !== 'string' && typeof value.id === 'string' && value.id.length > 0) return value.id;
  return null;
}

function resolveSessionId(session, event) {
  if (typeof session === 'string' && session.length > 0) return session;
  if (session && typeof session === 'object' && typeof session.id === 'string' && session.id.length > 0 && typeof session.type !== 'string') return session.id;
  for (const source of [event, event?.data, event?.payload, session, session?.data, session?.payload]) {
    const candidate = readSessionId(source);
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

function agentSessionIds(agent, payload) {
  const ids = [];
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value);
  };
  add(agent?.session?.id);
  add(agent?.sessionId);
  add(agent?.id);
  add(payload?.sessionId);
  add(payload?.session?.id);
  return ids;
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const agentsBySession = new Map();
  const cancelAgentFor = (sessionId) => {
    const agent = agentsBySession.get(sessionId);
    if (!agent || typeof agent.cancel !== 'function') return false;
    try {
      const pending = agent.cancel();
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      return true;
    } catch (error) {
      return false;
    }
  };
  const controller = createEpisodeTerminationController(cfg, {
    onTerminated: (sessionId) => { cancelAgentFor(sessionId); },
  });
  const api = {
    get active() { return controller.active; },
    get config() { return controller.config; },
    get missing() { return controller.missing; },
    ingest(sessionId, input, agent) {
      if (agent && typeof sessionId === 'string') {
        agentsBySession.set(sessionId, agent);
        for (const id of agentSessionIds(agent, null)) agentsBySession.set(id, agent);
      }
      return controller.ingest(sessionId, input);
    },
    stateOf(sessionId) { return controller.stateOf(sessionId); },
    resetSession(sessionId) {
      controller.resetSession(sessionId);
      agentsBySession.delete(sessionId);
    },
  };
  ctx.provide('episodeTerminationControl', api);
  if (cfg.active) {
    const release = (handle) => {
      if (typeof handle === 'function') handle();
      else if (handle && typeof handle.dispose === 'function') handle.dispose();
    };
    const offAgent = ctx.on('agent/created', (payload) => {
      const agent = payload?.agent ?? payload?.session?.agent ?? payload;
      if (!agent || typeof agent !== 'object') return;
      const ids = agentSessionIds(agent, payload);
      for (const id of ids) agentsBySession.set(id, agent);
      for (const id of ids) {
        const current = controller.stateOf(id);
        if (current?.terminated) {
          cancelAgentFor(id);
          break;
        }
      }
    }, { global: true });
    const offSession = ctx.on('session/event', (session, event) => {
      let currentSession = session;
      let currentEvent = event;
      if (currentSession && typeof currentSession.type === 'string' && !(currentEvent && typeof currentEvent.type === 'string')) {
        const swapped = currentSession;
        currentSession = currentEvent;
        currentEvent = swapped;
      }
      const sessionId = resolveSessionId(currentSession, currentEvent);
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const type = typeof currentEvent?.type === 'string' ? currentEvent.type : '';
      const lowerType = type.toLowerCase();
      if (lowerType === 'session/end' || lowerType === 'session/close' || lowerType === 'session/disposed') {
        const current = controller.stateOf(sessionId);
        if (!current || current.terminated !== true) controller.resetSession(sessionId);
        agentsBySession.delete(sessionId);
        return;
      }
      const input = eventToInput(currentEvent);
      if (input === null) return;
      controller.ingest(sessionId, input);
    }, { global: true });
    ctx.effect(() => () => {
      release(offAgent);
      release(offSession);
      controller.clearAll();
      agentsBySession.clear();
    });
  }
}
