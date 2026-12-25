// LOCKED: false
export const name = 'discussion-round-limit-stop';
export const inject = [];

const SERVICE_NAME = 'discussionRoundLimitStop';
const DEFAULT_CONTINUE_PROMPT = '进入下一轮专家讨论（第 {round} 轮），请从各自领域给出新的观点与依据，不要直接回答原始问题。';

function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('sessionId 必须是非空字符串');
  }
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new Error(`${field} 必须是布尔值`);
  }
  return value;
}

function requireLimit(value, field) {
  if (!isInteger(value) || value < 1) {
    throw new Error(`缺少或无效配置: ${field}`);
  }
  return value;
}

function requireDeclines(declines) {
  if (!Array.isArray(declines) || declines.some((item) => typeof item !== 'boolean')) {
    throw new Error('declines 必须是布尔数组');
  }
  return declines;
}

function evaluateInternal(facts) {
  if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
    throw new Error('facts 必须是对象');
  }
  const { roundCount, declines = [], enabled = true } = facts;
  if (!isInteger(roundCount) || roundCount < 0) {
    throw new Error('roundCount 必须是非负整数');
  }
  requireDeclines(declines);
  requireBoolean(enabled, 'enabled');
  if (!enabled) {
    return { stop: false, allDeclined: false, reason: 'disabled' };
  }
  const maxRounds = requireLimit(facts.maxRounds, 'maxRounds');
  const allDeclined = declines.length > 0 && declines.every((value) => value === true);
  if (roundCount >= maxRounds) {
    return { stop: true, allDeclined, reason: 'max-rounds' };
  }
  if (allDeclined) {
    return { stop: true, allDeclined: true, reason: 'all-declined' };
  }
  return { stop: false, allDeclined, reason: 'continue' };
}

export function shouldStopDiscussion(facts) {
  return evaluateInternal(facts).stop;
}

export function evaluateDiscussionRound(facts) {
  const result = evaluateInternal(facts);
  return {
    stop: shouldStopDiscussion(facts),
    allDeclined: result.allDeclined,
    reason: result.reason
  };
}

export function apply(ctx, config = {}) {
  const cfg = config !== null && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const configuredGlobalLimit = cfg.maxRounds !== undefined ? cfg.maxRounds : cfg.m;
  const globalLimit = configuredGlobalLimit === undefined ? undefined : requireLimit(configuredGlobalLimit, 'maxRounds');
  const globalEnabled = cfg.enabled === undefined ? true : requireBoolean(cfg.enabled, 'enabled');
  let globalAutoContinue = true;
  if (cfg.autoContinue !== undefined) {
    globalAutoContinue = requireBoolean(cfg.autoContinue, 'autoContinue');
  }
  let globalMaxAutoRounds;
  let globalContinuePrompt = DEFAULT_CONTINUE_PROMPT;
  if (cfg.maxAutoRounds !== undefined) {
    globalMaxAutoRounds = requireLimit(cfg.maxAutoRounds, 'maxAutoRounds');
  }
  if (cfg.continuePrompt !== undefined) {
    if (typeof cfg.continuePrompt !== 'string' || cfg.continuePrompt.length === 0) {
      throw new Error('无效配置: continuePrompt');
    }
    globalContinuePrompt = cfg.continuePrompt;
  }

  const states = new Map();
  const agentsBySession = new Map();

  function createState(sessionId) {
    return {
      sessionId,
      agent: null,
      attached: false,
      roundCount: 0,
      declines: [],
      stopped: false,
      maxRounds: globalLimit,
      enabled: globalEnabled,
      error: null,
      autoContinue: globalAutoContinue,
      maxAutoRounds: globalMaxAutoRounds,
      continuePrompt: globalContinuePrompt,
      autoRounds: 0,
      lastEventId: undefined,
      lastDecision: null,
      inTurn: false,
      preEnqueued: false
    };
  }

  function applyOptions(state, options) {
    if (options === undefined) {
      return;
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('options 必须是对象');
    }
    const configuredMaxRounds = options.maxRounds !== undefined ? options.maxRounds : options.m;
    if (configuredMaxRounds !== undefined) {
      state.maxRounds = requireLimit(configuredMaxRounds, 'maxRounds');
    }
    if (options.declines !== undefined) {
      state.declines = requireDeclines(options.declines).slice();
    }
    if (options.enabled !== undefined) {
      state.enabled = requireBoolean(options.enabled, 'enabled');
    }
    if (options.autoContinue !== undefined) {
      state.autoContinue = requireBoolean(options.autoContinue, 'autoContinue');
    }
    if (state.autoContinue) {
      if (options.maxAutoRounds !== undefined) {
        state.maxAutoRounds = requireLimit(options.maxAutoRounds, 'maxAutoRounds');
      }
      if (options.continuePrompt !== undefined) {
        if (typeof options.continuePrompt !== 'string' || options.continuePrompt.length === 0) {
          throw new Error('无效配置: continuePrompt');
        }
        state.continuePrompt = options.continuePrompt;
      }
      if (typeof state.continuePrompt !== 'string' || state.continuePrompt.length === 0) {
        state.continuePrompt = DEFAULT_CONTINUE_PROMPT;
      }
    }
  }

  function snapshot(state) {
    return {
      sessionId: state.sessionId,
      attached: state.attached,
      roundCount: state.roundCount,
      maxRounds: state.maxRounds === undefined ? null : state.maxRounds,
      enabled: state.enabled,
      stopped: state.stopped,
      error: state.error,
      autoContinue: state.autoContinue,
      autoRounds: state.autoRounds,
      maxAutoRounds: state.maxAutoRounds === undefined ? null : state.maxAutoRounds,
      lastDecision: state.lastDecision,
      declines: Array.from(state.declines)
    };
  }

  function attachAgent(agent, options = {}) {
    const sessionId = agent !== null && typeof agent === 'object' ? (agent.id ?? agent.session?.id) : undefined;
    requireSessionId(sessionId);
    let state = states.get(sessionId);
    if (state === undefined) {
      state = createState(sessionId);
    }
    applyOptions(state, options);
    state.agent = agent;
    state.attached = true;
    states.set(sessionId, state);
    return snapshot(state);
  }

  function configureSession(sessionId, options = {}) {
    requireSessionId(sessionId);
    let state = states.get(sessionId);
    if (state === undefined) {
      state = createState(sessionId);
    }
    applyOptions(state, options);
    states.set(sessionId, state);
    const knownAgent = agentsBySession.get(sessionId);
    if (knownAgent !== undefined && state.agent === null) {
      state.agent = knownAgent;
      state.attached = true;
    }
    return snapshot(state);
  }

  function reportDeclines(sessionId, declines) {
    requireSessionId(sessionId);
    requireDeclines(declines);
    const state = states.get(sessionId);
    if (state === undefined) {
      throw new Error('会话尚未注册: ' + sessionId);
    }
    state.declines = declines.slice();
    return snapshot(state);
  }

  function cancelAgent(state) {
    const agent = state.agent;
    if (agent === null || typeof agent.cancel !== 'function') {
      return;
    }
    try {
      agent.cancel();
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  }

  function enqueueNextRound(state, nextRound) {
    if (!state.autoContinue || state.agent === null || typeof state.agent.followup !== 'function') {
      return false;
    }
    const cap = state.maxAutoRounds !== undefined ? state.maxAutoRounds : state.maxRounds;
    if (!isInteger(cap) || state.autoRounds >= cap) {
      return false;
    }
    const template = typeof state.continuePrompt === 'string' && state.continuePrompt.length > 0 ? state.continuePrompt : DEFAULT_CONTINUE_PROMPT;
    const roundNumber = isInteger(nextRound) ? nextRound : state.roundCount + 1;
    const text = template.split('{round}').join(String(roundNumber));
    const message = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    };
    state.autoRounds += 1;
    try {
      state.agent.followup(message);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    }
    return true;
  }

  function preEnqueueNextRound(state) {
    if (state.stopped || state.preEnqueued) {
      return false;
    }
    if (!state.autoContinue) {
      return false;
    }
    const predictedRound = state.roundCount + 1;
    if (state.enabled) {
      if (!isInteger(state.maxRounds) || state.maxRounds < 1) {
        return false;
      }
      const preview = evaluateDiscussionRound({
        roundCount: predictedRound,
        maxRounds: state.maxRounds,
        declines: state.declines,
        enabled: true
      });
      if (preview.stop) {
        return false;
      }
    }
    const ok = enqueueNextRound(state, predictedRound + 1);
    if (ok) {
      state.preEnqueued = true;
    }
    return ok;
  }

  function handleRoundEnd(sessionId, facts = {}) {
    requireSessionId(sessionId);
    if (facts === null || typeof facts !== 'object' || Array.isArray(facts)) {
      throw new Error('facts 必须是对象');
    }
    const state = states.get(sessionId);
    if (state === undefined) {
      throw new Error('会话尚未注册: ' + sessionId);
    }
    let enabled = state.enabled;
    if (facts.enabled !== undefined) {
      enabled = requireBoolean(facts.enabled, 'enabled');
    }
    let maxRounds = state.maxRounds;
    const configuredFactsMaxRounds = facts.maxRounds !== undefined ? facts.maxRounds : facts.m;
    if (configuredFactsMaxRounds !== undefined) {
      maxRounds = requireLimit(configuredFactsMaxRounds, 'maxRounds');
    }
    let roundCount;
    if (facts.roundCount !== undefined) {
      if (!isInteger(facts.roundCount) || facts.roundCount < 0) {
        throw new Error('roundCount 必须是非负整数');
      }
      roundCount = facts.roundCount;
    } else {
      roundCount = state.roundCount + 1;
    }
    let declines;
    if (facts.declines !== undefined) {
      declines = requireDeclines(facts.declines);
    } else {
      declines = state.declines;
    }
    const base = {
      sessionId,
      roundCount,
      maxRounds: enabled && isInteger(maxRounds) ? maxRounds : null,
      enabled
    };
    if (state.stopped) {
      const out = { ...base, roundCount: state.roundCount, stop: true, continue: false, allDeclined: false, reason: 'already-stopped', stopped: true, autoContinued: false, error: null };
      return out;
    }
    state.roundCount = roundCount;
    if (enabled && (!isInteger(maxRounds) || maxRounds < 1)) {
      state.preEnqueued = false;
      const out = { ...base, stop: null, continue: null, allDeclined: false, reason: 'config-missing', stopped: false, autoContinued: false, error: '缺少配置: maxRounds' };
      state.error = out.error;
      state.lastDecision = out;
      return out;
    }
    const evalFacts = { roundCount, maxRounds, declines, enabled };
    const decision = evaluateDiscussionRound(evalFacts);
    state.error = null;
    let autoContinued = false;
    if (decision.stop) {
      state.stopped = true;
      state.preEnqueued = false;
      cancelAgent(state);
    } else {
      state.declines = [];
      if (state.preEnqueued) {
        autoContinued = true;
        state.preEnqueued = false;
      } else {
        autoContinued = enqueueNextRound(state);
      }
    }
    const out = {
      ...base,
      stop: decision.stop,
      continue: !decision.stop,
      allDeclined: decision.allDeclined,
      reason: decision.reason,
      stopped: state.stopped,
      autoContinued,
      error: state.error
    };
    state.lastDecision = out;
    return out;
  }

  function getState(sessionId) {
    requireSessionId(sessionId);
    const state = states.get(sessionId);
    return state === undefined ? null : snapshot(state);
  }

  function releaseSession(sessionId) {
    requireSessionId(sessionId);
    return states.delete(sessionId);
  }

  const service = {
    attachAgent,
    configureSession,
    reportDeclines,
    handleRoundEnd,
    getState,
    releaseSession
  };

  ctx.provide(SERVICE_NAME, service);

  function resolveTurnStoppingAgent(payload) {
    if (payload === null || typeof payload !== 'object') {
      return null;
    }
    if (payload.agent !== null && typeof payload.agent === 'object') {
      return payload.agent;
    }
    if (typeof payload.id === 'string' && (typeof payload.followup === 'function' || typeof payload.cancel === 'function' || payload.session !== undefined)) {
      return payload;
    }
    const sessionId = payload.agentId ?? payload.sessionId ?? payload.session?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      const state = states.get(sessionId);
      if (state !== undefined && state.agent !== null) {
        return state.agent;
      }
    }
    return null;
  }

  ctx.on('agent/turn-stopping', (payload = {}) => {
    const agent = resolveTurnStoppingAgent(payload);
    if (agent === null || typeof agent !== 'object') {
      return;
    }
    const sessionId = agent.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      return;
    }
    const state = states.get(sessionId);
    if (state === undefined || !state.attached || state.agent !== agent || !state.inTurn) {
      return;
    }
    try {
      preEnqueueNextRound(state);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  }, { global: true });

  ctx.on('agent/created', (payload = {}) => {
    const agent = payload?.agent;
    const knownSessionId = agent?.id;
    if (typeof knownSessionId === 'string' && knownSessionId.length > 0) {
      agentsBySession.set(knownSessionId, agent);
    }
    const meta = agent?.meta ?? agent?.options?.meta ?? agent?.session?.meta;
    const tag = meta?.discussionRoundLimitStop;
    if (tag === undefined || tag === null || tag === false) {
      if (typeof knownSessionId === 'string') {
        const existing = states.get(knownSessionId);
        if (existing !== undefined && (existing.agent === null || !existing.attached)) {
          existing.agent = agent;
          existing.attached = true;
        }
      }
      return;
    }
    const options = tag === true ? {} : (typeof tag === 'object' && !Array.isArray(tag) ? tag : (typeof tag === 'number' ? { maxRounds: tag } : {}));
    try {
      attachAgent(agent, options);
    } catch (error) {
      const sessionId = agent?.id ?? agent?.session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return;
      }
      let state = states.get(sessionId);
      if (state === undefined) {
        state = createState(sessionId);
      }
      state.agent = agent;
      state.attached = true;
      state.error = error instanceof Error ? error.message : String(error);
      states.set(sessionId, state);
    }
  }, { global: true });

  ctx.on('agent/disposed', (payload = {}) => {
    const agent = payload?.agent;
    const sessionId = agent?.id;
    if (typeof sessionId !== 'string') {
      return;
    }
    agentsBySession.delete(sessionId);
    const state = states.get(sessionId);
    if (state !== undefined) {
      state.agent = null;
      state.attached = false;
      state.inTurn = false;
      state.preEnqueued = false;
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (event === null || typeof event !== 'object') {
      return;
    }
    const sessionId = session?.id;
    if (typeof sessionId !== 'string') {
      return;
    }
    const state = states.get(sessionId);
    if (state === undefined || !state.attached) {
      return;
    }
    if (event.type === 'turn/start') {
      state.inTurn = true;
      state.preEnqueued = false;
      return;
    }
    if (event.type !== 'turn/end') {
      return;
    }
    if (event.id !== undefined && event.id !== null) {
      if (state.lastEventId === event.id) {
        return;
      }
      state.lastEventId = event.id;
    }
    state.inTurn = false;
    try {
      handleRoundEnd(sessionId);
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agentsBySession.clear();
  });
}
