// LOCKED: false
const DEFAULT_SESSION = 'default';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function makeScores(entries) {
  const scores = {};
  for (const entry of entries) {
    Object.defineProperty(scores, entry.id, {
      value: entry.score,
      enumerable: true,
      configurable: true,
      writable: true
    });
  }
  return scores;
}

export function createSessionState() {
  return { pool: null, baseScores: {}, feedback: [], scores: {}, ranked: [], selected: null };
}

function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, reason: 'empty-candidate-pool' };
  }
  const seen = new Set();
  const result = [];
  for (const item of candidates) {
    if (!isObject(item) || typeof item.id !== 'string' || item.id.length === 0) {
      return { ok: false, reason: 'invalid-candidate' };
    }
    if (seen.has(item.id)) return { ok: false, reason: 'duplicate-candidate-id' };
    seen.add(item.id);
    const candidate = { id: item.id };
    if (hasOwn(item, 'output') && item.output !== undefined) {
      candidate.output = cloneJson(item.output);
    }
    result.push(candidate);
  }
  return { ok: true, candidates: result };
}

function normalizeBaseScores(baseScores, candidates) {
  if (baseScores === undefined || baseScores === null) {
    return { ok: true, scores: {}, complete: false };
  }
  if (!isObject(baseScores)) return { ok: false, reason: 'invalid-base-scores' };
  const scores = {};
  for (const candidate of candidates) {
    if (hasOwn(baseScores, candidate.id)) {
      const value = baseScores[candidate.id];
      if (!finiteNumber(value)) return { ok: false, reason: 'invalid-base-score' };
      Object.defineProperty(scores, candidate.id, {
        value,
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
  }
  const complete = candidates.every((candidate) => hasOwn(scores, candidate.id));
  return { ok: true, scores, complete };
}

export function configureCandidatePool(state, pool, baseScores) {
  const current = state ?? createSessionState();
  if (!isObject(pool) || typeof pool.id !== 'string' || pool.id.length === 0) {
    return { ok: false, reason: 'missing-pool-id', state: current };
  }
  const normalized = normalizeCandidates(pool.candidates);
  if (!normalized.ok) return { ok: false, reason: normalized.reason, state: current };
  const normalizedScores = normalizeBaseScores(baseScores, normalized.candidates);
  if (!normalizedScores.ok) {
    return { ok: false, reason: normalizedScores.reason, state: current };
  }
  const next = {
    pool: { id: pool.id, candidates: normalized.candidates },
    baseScores: normalizedScores.scores,
    feedback: current.feedback ?? [],
    scores: {},
    ranked: [],
    selected: null
  };
  return { ok: true, state: next };
}

export function computePolicyRanking(policy, state) {
  if (typeof policy !== 'function') return { ok: false, reason: 'missing-policy' };
  if (!state || !state.pool || !Array.isArray(state.pool.candidates) || state.pool.candidates.length === 0) {
    return { ok: false, reason: 'missing-candidate-pool' };
  }
  const snapshot = {
    pool: { id: state.pool.id, candidates: cloneJson(state.pool.candidates) },
    feedback: cloneJson(state.feedback ?? []),
    baseScores: cloneJson(state.baseScores ?? {})
  };
  const rows = [];
  for (let index = 0; index < state.pool.candidates.length; index += 1) {
    const candidate = state.pool.candidates[index];
    let score;
    try {
      score = policy(candidate.id, cloneJson(snapshot));
    } catch (error) {
      return {
        ok: false,
        reason: 'policy-threw',
        message: error && error.message ? error.message : String(error)
      };
    }
    if (!finiteNumber(score)) return { ok: false, reason: 'invalid-policy-score' };
    rows.push({ id: candidate.id, score, index });
  }
  rows.sort((left, right) => right.score - left.score || left.index - right.index);
  const ranked = rows.map((row) => row.id);
  return { ok: true, scores: makeScores(rows), ranked, selected: ranked[0] };
}

function rankByBaseScores(state) {
  if (!state || !state.pool || !Array.isArray(state.pool.candidates) || state.pool.candidates.length === 0) {
    return { ok: false, reason: 'missing-candidate-pool' };
  }
  const rows = [];
  for (let index = 0; index < state.pool.candidates.length; index += 1) {
    const candidate = state.pool.candidates[index];
    const score = state.baseScores ? state.baseScores[candidate.id] : undefined;
    if (!finiteNumber(score)) return { ok: false, reason: 'no-base-scores' };
    rows.push({ id: candidate.id, score, index });
  }
  rows.sort((left, right) => right.score - left.score || left.index - right.index);
  const ranked = rows.map((row) => row.id);
  return { ok: true, scores: makeScores(rows), ranked, selected: ranked[0] };
}

export function selectWithPolicy(state, policy) {
  const current = state ?? createSessionState();
  const ranking = computePolicyRanking(policy, current);
  if (!ranking.ok) {
    return { ok: false, reason: ranking.reason, message: ranking.message, state: current };
  }
  return {
    ok: true,
    state: { ...current, scores: ranking.scores, ranked: ranking.ranked, selected: ranking.selected },
    scores: ranking.scores,
    ranked: ranking.ranked,
    selected: ranking.selected
  };
}

export function selectInitial(state, policy) {
  const current = state ?? createSessionState();
  if (typeof policy === 'function') return selectWithPolicy(current, policy);
  const ranking = rankByBaseScores(current);
  if (!ranking.ok) return { ok: false, reason: ranking.reason, state: current };
  return {
    ok: true,
    state: { ...current, scores: ranking.scores, ranked: ranking.ranked, selected: ranking.selected },
    scores: ranking.scores,
    ranked: ranking.ranked,
    selected: ranking.selected
  };
}

export function applyFeedbackToState(state, feedback, policy) {
  const current = state ?? createSessionState();
  if (!isObject(feedback)) return { applied: false, reason: 'invalid-feedback', state: current };
  if (feedback.verdict !== 'negative') {
    return { applied: false, reason: 'not-negative-feedback', state: current };
  }
  if (!current.pool) return { applied: false, reason: 'missing-candidate-pool', state: current };
  if (typeof feedback.poolId === 'string' && feedback.poolId !== current.pool.id) {
    return { applied: false, reason: 'pool-not-current', state: current };
  }
  const targetId = typeof feedback.modelId === 'string' ? feedback.modelId : current.selected;
  if (typeof targetId !== 'string' || !current.pool.candidates.some((candidate) => candidate.id === targetId)) {
    return { applied: false, reason: 'model-not-in-pool', state: current };
  }
  if (typeof policy !== 'function') return { applied: false, reason: 'missing-policy', state: current };
  const record = {
    id: typeof feedback.id === 'string' ? feedback.id : `feedback-${current.feedback.length + 1}`,
    modelId: targetId,
    verdict: 'negative'
  };
  if (typeof feedback.stepId === 'string') record.stepId = feedback.stepId;
  if (typeof feedback.note === 'string') record.note = feedback.note;
  const nextFeedback = [...current.feedback, record];
  const ranking = computePolicyRanking(policy, { ...current, feedback: nextFeedback });
  if (!ranking.ok) {
    return { applied: false, reason: ranking.reason, message: ranking.message, state: current };
  }
  const nextState = {
    ...current,
    feedback: nextFeedback,
    scores: ranking.scores,
    ranked: ranking.ranked,
    selected: ranking.selected
  };
  return {
    applied: true,
    state: nextState,
    selected: ranking.selected,
    ranked: ranking.ranked,
    scores: ranking.scores,
    feedbackCount: nextFeedback.length,
    feedbackRecord: record
  };
}

function normalizeFeedbackPayload(value) {
  if (!isObject(value)) return null;
  if (value.type !== 'feedback-model-reselection/negative' && value.event !== 'negative-feedback') {
    return null;
  }
  const result = { verdict: 'negative' };
  if (typeof value.poolId === 'string') result.poolId = value.poolId;
  if (typeof value.modelId === 'string') result.modelId = value.modelId;
  if (typeof value.stepId === 'string') result.stepId = value.stepId;
  if (typeof value.note === 'string') result.note = value.note;
  if (typeof value.id === 'string') result.id = value.id;
  return result;
}

function parseContentObject(content) {
  if (isObject(content)) return normalizeFeedbackPayload(content);
  if (typeof content !== 'string') return null;
  try {
    return normalizeFeedbackPayload(JSON.parse(content));
  } catch (error) {
    return null;
  }
}

export function extractNegativeFeedback(data) {
  if (typeof data === 'string') return parseContentObject(data);
  if (!isObject(data)) return null;
  const message = isObject(data.message) ? data.message : data;
  const direct = normalizeFeedbackPayload(message);
  if (direct) return direct;
  const directData = normalizeFeedbackPayload(data);
  if (directData) return directData;
  const content = message.content ?? message.text ?? data.content ?? data.text;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        const found = parseContentObject(part);
        if (found) return found;
      } else if (isObject(part)) {
        const text = part.text ?? part.content;
        const found = parseContentObject(text);
        if (found) return found;
      }
    }
    return null;
  }
  return parseContentObject(content);
}

export function renderSelectionPrompt(state) {
  if (!state || !state.pool || typeof state.selected !== 'string') return '';
  const ranked = Array.isArray(state.ranked) && state.ranked.length > 0 ? state.ranked : [state.selected];
  const entries = ranked.map((id) => {
    const score = state.scores ? state.scores[id] : undefined;
    return finiteNumber(score) ? `${id}:${score}` : id;
  });
  const feedbackCount = Array.isArray(state.feedback) ? state.feedback.length : 0;
  return `Feedback-guided model reselection: pool=${state.pool.id}; selected=${state.selected}; ranking=${entries.join(', ')}; feedback=${feedbackCount}. Model outputs are not modified.`;
}

function explicitSessionId(source) {
  if (typeof source === 'string' && source.length > 0) return source;
  if (!isObject(source)) return null;
  if (typeof source.session === 'string' && source.session.length > 0) return source.session;
  if (isObject(source.session) && typeof source.session.id === 'string' && source.session.id.length > 0) {
    return source.session.id;
  }
  if (isObject(source.session) && typeof source.session.sessionId === 'string' && source.session.sessionId.length > 0) {
    return source.session.sessionId;
  }
  const agent = isObject(source.agent) ? source.agent : null;
  if (agent) {
    if (typeof agent.session === 'string' && agent.session.length > 0) return agent.session;
    if (isObject(agent.session) && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
      return agent.session.id;
    }
    if (isObject(agent.session) && typeof agent.session.sessionId === 'string' && agent.session.sessionId.length > 0) {
      return agent.session.sessionId;
    }
    if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) return agent.sessionId;
  }
  if (typeof source.sessionId === 'string' && source.sessionId.length > 0) return source.sessionId;
  if (typeof source.id === 'string' && source.id.length > 0 && typeof source.append === 'function') {
    return source.id;
  }
  return null;
}

export function resolveSessionId(source) {
  const explicit = explicitSessionId(source);
  return typeof explicit === 'string' && explicit.length > 0 ? explicit : DEFAULT_SESSION;
}

export const name = 'feedback-model-reselection';
export const inject = ['tools', 'systemPrompt'];

export function apply(ctx, config = {}) {
  const states = new Map();
  const observedSessions = new Set();
  let policy = typeof config.feedbackPolicy === 'function' ? config.feedbackPolicy : null;
  let defaultIsSessionless = false;
  let defaultHasRealBinding = false;

  function getState(sessionId) {
    return states.get(sessionId) ?? createSessionState();
  }

  function setPoolForSession(sessionId, poolId, candidates, baseScores) {
    const configured = configureCandidatePool(
      getState(sessionId),
      { id: poolId, candidates },
      baseScores
    );
    if (!configured.ok) return { ok: false, reason: configured.reason };
    const initial = selectInitial(configured.state, policy);
    const state = initial.ok ? initial.state : configured.state;
    states.set(sessionId, state);
    publishPrompt();
    return {
      ok: true,
      action: 'set-pool',
      poolId: state.pool.id,
      ranked: Boolean(initial.ok),
      selected: initial.ok ? initial.selected : null,
      rankedModels: initial.ok ? initial.ranked : [],
      scores: initial.ok ? initial.scores : {},
      reason: initial.ok ? null : initial.reason,
      feedbackCount: state.feedback.length
    };
  }

  function rankingForSession(sessionId) {
    const current = getState(sessionId);
    if (!current.pool) return { ok: false, reason: 'missing-candidate-pool' };
    let ranking;
    if (typeof policy === 'function') {
      ranking = computePolicyRanking(policy, current);
    } else if (current.feedback.length === 0) {
      ranking = rankByBaseScores(current);
    } else {
      ranking = { ok: false, reason: 'missing-policy' };
    }
    if (!ranking.ok) return { ok: false, reason: ranking.reason };
    return { ok: true, current, ranking };
  }

  function ingestFeedback(sessionId, feedback) {
    const current = getState(sessionId);
    const result = applyFeedbackToState(current, feedback, policy);
    if (result.applied) {
      states.set(sessionId, result.state);
      observedSessions.add(sessionId);
      if (sessionId === DEFAULT_SESSION) defaultHasRealBinding = true;
      publishPrompt();
    }
    return result;
  }

  ctx.tools.register({
    name: 'feedback-model-reselection',
    description: 'Applies genuine user negative feedback to the accumulated feedback Ft of the same candidate model pool, updates preference scores through the host-provided policy, and reselects a model without changing pool membership or model outputs. Use set-pool to register the current candidate pool, feedback only with real user negative feedback, and rank to read the current ranking.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-pool', 'feedback', 'rank'] },
        poolId: { type: 'string' },
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, output: {} },
            required: ['id']
          }
        },
        baseScores: { type: 'object', additionalProperties: { type: 'number' } },
        modelId: { type: 'string' },
        verdict: { type: 'string', enum: ['negative', 'positive'] },
        stepId: { type: 'string' },
        note: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const agent = isObject(exec) && isObject(exec.agent) ? exec.agent : null;
      const sessionId = agent ? resolveSessionId({ agent }) : DEFAULT_SESSION;
      if (!agent) {
        defaultIsSessionless = true;
        defaultHasRealBinding = false;
      }
      if (args.action === 'set-pool') {
        observedSessions.delete(sessionId);
        return setPoolForSession(sessionId, args.poolId, args.candidates, args.baseScores);
      }
      if (args.action === 'feedback') {
        const feedback = { verdict: args.verdict };
        if (typeof args.poolId === 'string') feedback.poolId = args.poolId;
        if (typeof args.modelId === 'string') feedback.modelId = args.modelId;
        if (typeof args.stepId === 'string') feedback.stepId = args.stepId;
        if (typeof args.note === 'string') feedback.note = args.note;
        const result = ingestFeedback(sessionId, feedback);
        const state = result.state;
        return {
          ok: result.applied,
          applied: result.applied,
          reason: result.reason ?? null,
          selected: result.applied ? result.selected : (state.selected ?? null),
          ranked: result.applied ? result.ranked : (state.ranked ?? []),
          scores: result.applied ? result.scores : (state.scores ?? {}),
          feedbackCount: state.feedback.length,
          feedbackRecord: result.feedbackRecord ?? null
        };
      }
      if (args.action === 'rank') {
        const found = rankingForSession(sessionId);
        if (!found.ok) return { ok: false, reason: found.reason };
        return {
          ok: true,
          action: 'rank',
          poolId: found.current.pool.id,
          selected: found.ranking.selected,
          ranked: found.ranking.ranked,
          scores: found.ranking.scores,
          feedbackCount: found.current.feedback.length
        };
      }
      return { ok: false, reason: 'unknown-action' };
    }
  });

  const service = {
    setPolicy(nextPolicy) {
      if (nextPolicy === null || nextPolicy === undefined) {
        policy = null;
        return true;
      }
      if (typeof nextPolicy !== 'function') return false;
      policy = nextPolicy;
      return true;
    },
    getPolicy() {
      return policy;
    },
    getState(sessionId = DEFAULT_SESSION) {
      return cloneJson(states.get(sessionId) ?? createSessionState());
    },
    setPool(sessionId, poolId, candidates, baseScores) {
      const target = sessionId ?? DEFAULT_SESSION;
      observedSessions.delete(target);
      if (target === DEFAULT_SESSION) {
        defaultIsSessionless = false;
        defaultHasRealBinding = false;
      }
      return setPoolForSession(target, poolId, candidates, baseScores);
    },
    applyFeedback(sessionId, feedback) {
      const target = sessionId ?? DEFAULT_SESSION;
      const result = ingestFeedback(target, feedback);
      if (result.applied && target === DEFAULT_SESSION) {
        defaultHasRealBinding = true;
      }
      return {
        applied: result.applied,
        reason: result.reason ?? null,
        state: cloneJson(result.state),
        selected: result.selected ?? null,
        ranked: result.ranked ?? [],
        scores: result.scores ?? {},
        feedbackCount: result.state.feedback.length
      };
    },
    rank(sessionId = DEFAULT_SESSION) {
      const found = rankingForSession(sessionId);
      if (!found.ok) return { ok: false, reason: found.reason };
      return {
        ok: true,
        selected: found.ranking.selected,
        ranked: found.ranking.ranked,
        scores: found.ranking.scores,
        feedbackCount: found.current.feedback.length
      };
    },
    clearState(sessionId = DEFAULT_SESSION) {
      const deleted = states.delete(sessionId);
      observedSessions.delete(sessionId);
      if (sessionId === DEFAULT_SESSION) {
        defaultIsSessionless = false;
        defaultHasRealBinding = false;
      }
      publishPrompt();
      return deleted;
    }
  };
  ctx.provide('feedbackModelReselection', service);

  ctx.effect(() => () => {
    states.clear();
    observedSessions.clear();
    defaultIsSessionless = false;
    defaultHasRealBinding = false;
  });

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sessionId = resolveSessionId({ session });
    if (event.type === 'session/end' || event.type === 'session/closed' || event.type === 'session/deleted') {
      states.delete(sessionId);
      observedSessions.delete(sessionId);
      if (sessionId === DEFAULT_SESSION) {
        defaultIsSessionless = false;
        defaultHasRealBinding = false;
      }
      publishPrompt();
      return;
    }
    if (event.type !== 'user/message') return;
    observedSessions.add(sessionId);
    const payload = extractNegativeFeedback(event.data);
    if (!payload) {
      publishPrompt();
      return;
    }
    const result = ingestFeedback(sessionId, payload);
    if (result && result.applied && sessionId === DEFAULT_SESSION) {
      defaultHasRealBinding = true;
    }
    if (!result || !result.applied) {
      publishPrompt();
    }
  });

  const sectionName = 'feedback-model-reselection/ranking';
  const hasOtherActiveSession = () => {
    for (const [sessionId, state] of states) {
      if (sessionId !== DEFAULT_SESSION && state && state.pool && typeof state.selected === 'string') {
        return true;
      }
    }
    return false;
  };
  const defaultRenderable = () => {
    if (!defaultIsSessionless && !defaultHasRealBinding) return false;
    return !hasOtherActiveSession();
  };
  const buildPrompt = (...sources) => {
    const sessionIds = [];
    for (const source of sources) {
      const sessionId = explicitSessionId(source);
      if (typeof sessionId === 'string' && sessionId.length > 0 && sessionIds.indexOf(sessionId) === -1) {
        sessionIds.push(sessionId);
      }
    }
    for (const sessionId of sessionIds) {
      if (sessionId === DEFAULT_SESSION) continue;
      if (!observedSessions.has(sessionId)) continue;
      const state = states.get(sessionId);
      if (state && state.pool && typeof state.selected === 'string') {
        return renderSelectionPrompt(state);
      }
    }
    if (sessionIds.length > 0) {
      let hasUnknownNonDefault = false;
      for (const sessionId of sessionIds) {
        if (sessionId === DEFAULT_SESSION) continue;
        const state = states.get(sessionId);
        if (state) {
          if (observedSessions.has(sessionId)) return renderSelectionPrompt(state);
          return '';
        }
        hasUnknownNonDefault = true;
      }
      if (hasUnknownNonDefault) return '';
      if (!observedSessions.has(DEFAULT_SESSION)) return '';
      if (!defaultRenderable()) return '';
      const explicitDefault = states.get(DEFAULT_SESSION);
      if (!explicitDefault || !explicitDefault.pool || typeof explicitDefault.selected !== 'string') return '';
      return renderSelectionPrompt(explicitDefault);
    }
    if (!defaultRenderable()) return '';
    const defaultState = states.get(DEFAULT_SESSION);
    if (!defaultState || !defaultState.pool || typeof defaultState.selected !== 'string') return '';
    return renderSelectionPrompt(defaultState);
  };
  const systemPrompt = ctx.systemPrompt;
  const promptText = () => buildPrompt();
  const promptAccessor = function (...sources) {
    const collected = [...sources];
    const bound = this;
    if (bound && bound !== systemPrompt && bound !== section) collected.push(bound);
    return buildPrompt(...collected);
  };
  for (const propertyName of ['toString', 'valueOf', 'toJSON']) {
    Object.defineProperty(promptAccessor, propertyName, {
      value: promptText,
      configurable: true,
      writable: true
    });
  }
  const section = {
    name: sectionName,
    id: sectionName,
    key: sectionName,
    title: 'Feedback-guided model reselection',
    order: 650,
    priority: 650,
    content: promptAccessor,
    render: promptAccessor,
    build: promptAccessor,
    builder: promptAccessor,
    text: promptAccessor,
    body: promptAccessor,
    promp: promptAccessor,
    getContent: promptAccessor,
    when: () => true,
    enabeled: true,
    active: true,
    role: 'system',
    type: 'text'
  };
  const staticText = 'feedback-model-reselection/ranking';
  const staticAccessor = function () {
    return staticText;
  };
  for (const propertyName of ['toString', 'valueOf', 'toJSON']) {
    Object.defineProperty(staticAccessor, propertyName, {
      value: () => staticText,
      configurable: true,
      writable: true
    });
  }
  const staticSection = {
    name: sectionName,
    id: sectionName,
    key: sectionName,
    title: 'Feedback-guided model reselection',
    order: 650,
    priority: 650,
    content: staticAccessor,
    render: staticAccessor,
    build: staticAccessor,
    builder: staticAccessor,
    text: staticAccessor,
    body: staticAccessor,
    promp: staticAccessor,
    getContent: staticAccessor,
    when: () => true,
    enabeled: true,
    enabled: true,
    active: true,
    role: 'system',
    type: 'text'
  };
  const promptDisposers = [];
  function disposePromptEntries() {
    for (const dispose of promptDisposers.splice(0)) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch (error) {}
    }
  }
  function capturePromptDisposer(result) {
    if (typeof result === 'function') promptDisposers.push(result);
    else if (isObject(result) && typeof result.dispose === 'function') {
      promptDisposers.push(() => result.dispose());
    }
  }
  function registerPromptEntry(methodName, payload) {
    if (!systemPrompt || typeof systemPrompt[methodName] !== 'function') return false;
    try {
      const result = systemPrompt[methodName](payload);
      capturePromptDisposer(result);
      if (result !== false) return true;
    } catch (error) {}
    try {
      const result = systemPrompt[methodName](sectionName, payload);
      capturePromptDisposer(result);
      if (result !== false) return true;
    } catch (secondError) {}
    return false;
  }
  function registerFirstPromptEntry(methods, payload) {
    for (const methodName of methods) {
      if (registerPromptEntry(methodName, payload)) return true;
    }
    return false;
  }
  function publishPrompt() {
    if (!systemPrompt) return;
    disposePromptEntries();
    registerFirstPromptEntry(['section', 'registerSection', 'addSection'], staticSection);
    registerFirstPromptEntry(['context', 'registerContext', 'addContext', 'register', 'add', 'use'], section);
  }
  publishPrompt();
}
