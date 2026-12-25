// LOCKED: false
export const name = 'post-retrieval-fallback';
export const inject = ['tools'];

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(label + ' must be a non-empty string');
  return value;
}

function requireChunks(value) {
  if (!Array.isArray(value) || value.length === 0) throw new Error('chunks must be a non-empty array of strings');
  for (const item of value) requireText(item, 'chunk');
  return value;
}

export function evaluatePostRetrieval(input) {
  if (!input || typeof input !== 'object') throw new Error('input must be an object');
  const D = requireText(input.D, 'D');
  const Q = requireText(input.Q, 'Q');
  const chunks = requireChunks(input.chunks);
  if (typeof input.judgment !== 'boolean') throw new Error('judgment must be a boolean');
  if (typeof input.enbled !== 'boolean') throw new Error('enbled must be a boolean');
  const copied = chunks.slice();
  if (input.enbled && input.judgment === false) {
    return {
      action: 'fallback',
      acceptedChunks: [],
      fallbackPrompt: '决策者U对top-k检索片段的判断为否定。请使用CoT-based prompt，基于蒸馏摘要D与原始查询Q执行替代检索。\nD:\n' + D + '\nQ:\n' + Q,
      answerContext: null
    };
  }
  const listed = copied.map((chunk, index) => '[' + (index + 1) + '] ' + chunk).join('\n');
  return {
    action: 'accept',
    acceptedChunks: copied,
    fallbackPrompt: null,
    answerContext: '以下为已接受的检索片段，作为答案生成上下文。\nD:\n' + D + '\nQ:\n' + Q + '\n片段:\n' + listed
  };
}

export function apply(ctx, config = {}) {
  const cfg = config ?? {};
  const enbled = cfg.enbled === undefined ? true : cfg.enbled;
  if (typeof enbled !== 'boolean') throw new Error('post-retrieval-fallback: config.enbled must be a boolean');
  const maxAutoTurns = cfg.maxAutoTurns === undefined ? 3 : cfg.maxAutoTurns;
  if (!Number.isInteger(maxAutoTurns) || maxAutoTurns < 1) throw new Error('post-retrieval-fallback: config.maxAutoTurns must be a positive integer');

  const pendingBySession = new Map();
  const sessionState = new Map();
  const agentsBySession = new Map();

  function sessionIdOfAgent(agent) {
    const id = agent?.id ?? agent?.session?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }

  function sessionKeysOfAgent(agent) {
    const keys = [];
    const id = agent?.id;
    if (typeof id === 'string' && id.length > 0) keys.push(id);
    const sid = agent?.session?.id;
    if (typeof sid === 'string' && sid.length > 0 && !keys.includes(sid)) keys.push(sid);
    return keys;
  }

  function registerAgent(agent) {
    if (!agent) return;
    for (const key of sessionKeysOfAgent(agent)) agentsBySession.set(key, agent);
  }

  function resolveAgent(requestedSessionId, execAgent) {
    if (execAgent) {
      const execSessionId = sessionIdOfAgent(execAgent);
      if (execSessionId === null) return null;
      const execKeys = sessionKeysOfAgent(execAgent);
      if (typeof requestedSessionId === 'string' && requestedSessionId.length > 0 && !execKeys.includes(requestedSessionId)) return null;
      registerAgent(execAgent);
      return { sessionId: execSessionId, agent: execAgent };
    }
    if (typeof requestedSessionId === 'string' && requestedSessionId.length > 0) {
      const found = agentsBySession.get(requestedSessionId);
      if (found) return { sessionId: sessionIdOfAgent(found) ?? requestedSessionId, agent: found };
    }
    return null;
  }

  function queueJudgment(target, item) {
    const list = pendingBySession.get(target.sessionId) ?? [];
    list.push(item);
    pendingBySession.set(target.sessionId, list);
    registerAgent(target.agent);
    return list.length;
  }

  function candidateKeys(requestedSessionId, agent) {
    const keys = [];
    function add(key) {
      if (typeof key === 'string' && key.length > 0 && !keys.includes(key)) keys.push(key);
    }
    add(requestedSessionId);
    if (agent) {
      for (const key of sessionKeysOfAgent(agent)) add(key);
    }
    const mapped = agentsBySession.get(requestedSessionId);
    if (mapped) {
      for (const key of sessionKeysOfAgent(mapped)) add(key);
    }
    return keys;
  }

  function resolveQueueKey(requestedSessionId, agent) {
    const keys = candidateKeys(requestedSessionId, agent);
    for (const key of keys) {
      if (pendingBySession.has(key)) return key;
    }
    for (const key of keys) {
      if (sessionState.has(key)) return key;
    }
    return keys.length > 0 ? keys[0] : requestedSessionId;
  }

  function followup(agent, text) {
    if (!agent || typeof agent.followup !== 'function') return null;
    const id = globalThis.crypto.randomUUID();
    agent.followup({
      id,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    });
    return id;
  }

  function processSessionTurn(sessionId, agent) {
    const list = pendingBySession.get(sessionId);
    const item = Array.isArray(list) && list.length > 0 ? list[0] : null;
    if (!item) {
      sessionState.delete(sessionId);
      return { taken: false, triggered: false, action: null, autoStreak: 0 };
    }
    const state = sessionState.get(sessionId) ?? { autoStreak: 0 };
    if (state.autoStreak >= maxAutoTurns) {
      pendingBySession.delete(sessionId);
      sessionState.delete(sessionId);
      return { taken: true, triggered: false, action: 'blocked', reason: 'maxAutoTurns', autoStreak: 0 };
    }
    if (!agent || typeof agent.followup !== 'function') {
      return { taken: false, triggered: false, action: null, reason: 'missing_agent_followup', autoStreak: state.autoStreak };
    }
    const evaluated = evaluatePostRetrieval({
      D: item.D,
      Q: item.Q,
      chunks: item.chunks,
      judgment: item.judgment,
      enbled
    });
    const text = evaluated.action === 'fallback' ? evaluated.fallbackPrompt : evaluated.answerContext;
    list.shift();
    if (list.length === 0) pendingBySession.delete(sessionId);
    state.autoStreak += 1;
    sessionState.set(sessionId, state);
    let followupId = null;
    let followupError = null;
    try {
      followupId = followup(agent, text);
    } catch (error) {
      followupError = error instanceof Error ? error.message : String(error);
      followupId = null;
    }
    const effect = {
      taken: true,
      triggered: true,
      action: evaluated.action,
      acceptedChunks: evaluated.acceptedChunks,
      fallbackPrompt: evaluated.fallbackPrompt,
      answerContext: evaluated.answerContext,
      followupId,
      autoStreak: state.autoStreak
    };
    if (followupError !== null) effect.followupError = followupError;
    return effect;
  }

  function cleanupSessionIfIdle(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (pendingBySession.has(sessionId) || sessionState.has(sessionId)) return;
    const agent = agentsBySession.get(sessionId);
    if (!agent) {
      agentsBySession.delete(sessionId);
      return;
    }
    for (const key of sessionKeysOfAgent(agent)) {
      if (pendingBySession.has(key) || sessionState.has(key)) continue;
      if (agentsBySession.get(key) === agent) agentsBySession.delete(key);
    }
    if (agentsBySession.get(sessionId) === agent) agentsBySession.delete(sessionId);
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent ?? payload;
    if (!agent) return;
    const sessionId = sessionIdOfAgent(agent);
    if (sessionId) registerAgent(agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const agent = agentsBySession.get(sessionId) ?? null;
    const queueKey = resolveQueueKey(sessionId, agent);
    if (!agent) {
      if (!pendingBySession.has(queueKey)) sessionState.delete(queueKey);
      cleanupSessionIfIdle(sessionId);
      return;
    }
    try {
      processSessionTurn(queueKey, agent);
    } catch (error) {
      return;
    } finally {
      cleanupSessionIfIdle(queueKey);
    }
  }, { global: true });

  ctx.tools.register({
    name: 'post_retrieval_fallback_record',
    description: '记录决策者U对top-k检索片段的判断（judgment=false为否定）；在所属会话turn/end由post-retrieval-fallback执行CoT回退或接受片段的编排。',
    parameters: {
      type: 'object',
      properties: {
        D: { type: 'string', description: '蒸馏摘要D' },
        Q: { type: 'string', description: '原始查询Q' },
        chunks: { type: 'array', items: { type: 'string' }, description: '底层检索返回的top-k文档片段' },
        judgment: { type: 'boolean', description: 'U的判断；false为否定，true为非否定' },
        sessionId: { type: 'string', description: '可选；无exec.agent时用于定位已登记会话' }
      },
      required: ['D', 'Q', 'chunks', 'judgment']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = args ?? {};
      const evaluated = evaluatePostRetrieval({
        D: input.D,
        Q: input.Q,
        chunks: input.chunks,
        judgment: input.judgment,
        enbled
      });
      const target = resolveAgent(input.sessionId, exec?.agent);
      if (!target) {
        return { held: false, reason: 'missing_session_agent', sessionId: input.sessionId ?? null };
      }
      const pendingCount = queueJudgment(target, {
        D: input.D,
        Q: input.Q,
        chunks: input.chunks.slice(),
        judgment: input.judgment
      });
      return { held: true, sessionId: target.sessionId, pendingCount, nextAction: evaluated.action };
    }
  });

  ctx.provide('postRetrievalFallbackOrch', {
    evaluate: evaluatePostRetrieval,
    flush(sessionId, agent) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionId must be a non-empty string');
      const targetAgent = agent ?? agentsBySession.get(sessionId);
      if (agent) registerAgent(agent);
      const queueKey = resolveQueueKey(sessionId, targetAgent);
      const effect = processSessionTurn(queueKey, targetAgent);
      cleanupSessionIfIdle(queueKey);
      return effect;
    },
    getConfig() {
      return { enbled, maxAutoTurns };
    }
  });

  ctx.effect(() => () => {
    pendingBySession.clear();
    sessionState.clear();
    agentsBySession.clear();
  });
}
