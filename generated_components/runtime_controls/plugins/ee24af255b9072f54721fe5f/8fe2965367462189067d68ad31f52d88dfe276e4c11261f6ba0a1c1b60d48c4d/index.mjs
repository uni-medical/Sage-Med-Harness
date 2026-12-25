// LOCKED: false
/**
 * ReAct iteration termination control.
 * Watches each session event and calls cancel() on the live agent when the
 * caller supplied maximum rounds is exceeded or a final answer is produced.
 * Missing maxRounds is reported and never replaced by a fixed default.
 */

const FINAL_BOOLEAN_KEYS = Object.freeze([
  'finalAnswerProduced',
  'final_answer_produced',
  'hasFinalAnswer',
  'has_final_answer',
  'finalAnswerReady',
  'final_answer_ready',
  'isFinalAnswer',
  'is_final_answer',
  'isFinal',
  'final'
]);
const FINAL_CONTENT_KEYS = Object.freeze(['finalAnswer', 'final_answer']);
const ROUND_KEYS = Object.freeze([
  'round',
  'roundNumber',
  'round_number',
  'roundIndex',
  'round_index',
  'roundCount',
  'round_count',
  'iteration',
  'iterationIndex',
  'iteration_index',
  'iterationCount',
  'iteration_count'
]);
const MAX_ROUND_KEYS = Object.freeze([
  'maxRounds',
  'max_rounds',
  'maxRound',
  'max_round',
  'maxRoundCount',
  'max_round_count',
  'maxRoundsLimit',
  'maxIterations',
  'maxIteration',
  'maxIterationCount',
  'iterationLimit',
  'iteration_limit',
  'roundLimit',
  'round_limit'
]);
const CONTENER_KEYS = Object.freeze([
  'data',
  'payload',
  'meta',
  'state',
  'context',
  'detail',
  'details'
]);
const FINAL_EVENT_TYPES = Object.freeze([
  'final-answer',
  'final/answer',
  'answer/final',
  'agent/final-answer'
]);
const CLOSING_EVENT_TYPES = Object.freeze([
  'session/end',
  'session/closed',
  'session/close',
  'session/deleted',
  'agent/dispose',
  'agent/disposed'
]);

function isFinalEventType(type) {
  return typeof type === 'string' && FINAL_EVENT_TYPES.includes(type);
}

function isClosingEventType(type) {
  return typeof type === 'string' && CLOSING_EVENT_TYPES.includes(type);
}

function collectEventSources(event) {
  const sources = [];
  const seen = new Set();
  const pending = [{ value: event, depth: 0 }];
  while (pending.length > 0) {
    const item = pending.shift();
    const value = item.value;
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    sources.push(value);
    if (item.depth >= 2) continue;
    for (const key of CONTENER_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const child = value[key];
        if (child && typeof child === 'object') {
          pending.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
  }
  return sources;
}

function readField(sources, keys) {
  for (const source of sources) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        const value = source[key];
        if (value !== undefined) return { found: true, value };
      }
    }
  }
  return { found: false, value: undefined };
}

function readFinalAnswerProduced(sources, event) {
  const booleanField = readField(sources, FINAL_BOOLEAN_KEYS);
  if (booleanField.found) return { found: true, value: booleanField.value };
  const contentField = readField(sources, FINAL_CONTENT_KEYS);
  if (contentField.found) {
    const value = contentField.value;
    if (value === null || value === false || value === '') return { found: true, value: false };
    if (typeof value === 'string' || typeof value === 'object' || value === true) return { found: true, value: true };
    return { found: true, value };
  }
  if (isFinalEventType(event?.type)) return { found: true, value: true };
  return { found: false, value: undefined };
}

/**
 * Extracts the iteration facts carried by one session event.
 * @param {object} event
 * @returns {object|null}
 */
export function extractIterationState(event) {
  if (!event || typeof event !== 'object') return null;
  const sources = collectEventSources(event);
  const finalField = readFinalAnswerProduced(sources, event);
  const roundField = readField(sources, ROUND_KEYS);
  const maxField = readField(sources, MAX_ROUND_KEYS);
  if (!finalField.found && !roundField.found && !maxField.found) return null;
  const state = {};
  if (finalField.found) state.finalAnswerProduced = finalField.value;
  if (roundField.found) state.round = roundField.value;
  if (maxField.found) state.maxRounds = maxField.value;
  return state;
}

/**
 * Pure iteration termination decision.
 * @param {object} state
 * @returns {object}
 */
export function evaluateIteration(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('iteration state must be a plain object');
  }
  const finalAnswerProduced = state.finalAnswerProduced;
  if (finalAnswerProduced !== undefined && finalAnswerProduced !== null && typeof finalAnswerProduced !== 'boolean') {
    throw new TypeError('finalAnswerProduced must be a boolean when provided');
  }
  if (finalAnswerProduced === true) {
    return { terminate: true, reason: 'final-answer' };
  }
  const maxRounds = state.maxRounds;
  if (maxRounds === undefined || maxRounds === null) {
    return { terminate: false, reason: 'max-rounds-missing', missing: ['maxRounds'] };
  }
  if (!Number.isInteger(maxRounds) || maxRounds < 0) {
    throw new TypeError('maxRounds must be a non-negative integer');
  }
  const round = state.round;
  if (round === undefined || round === null) {
    return { terminate: false, reason: 'round-missing', missing: ['round'] };
  }
  if (!Number.isInteger(round) || round < 0) {
    throw new TypeError('round must be a non-negative integer');
  }
  if (round > maxRounds) {
    return { terminate: true, reason: 'max-rounds-exceeded', round, maxRounds };
  }
  return { terminate: false, reason: 'continue', round, maxRounds };
}

export const name = 'react-iteration-termination';
export const inject = [];

/**
 * Applies the global session/event iteration control.
 * @param {object} ctx
 * @param {object} [config]
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  if (config?.enabled === false || config?.enabled === false || config?.disabled === true) return;
  const agentsBySession = new Map();

  function rememberAgent(agent) {
    if (!agent || typeof agent !== 'object') return;
    const id = agent.id ?? agent.sessionId ?? agent.session?.id;
    if (typeof id === 'string' && id.length > 0) {
      agentsBySession.set(id, agent);
    }
  }

  function applyIntervention(sessionId, state) {
    let decision;
    try {
      decision = evaluateIteration(state);
    } catch (error) {
      return {
        decision: {
          terminate: false,
          reason: 'invalid-iteration-state',
          error: String(error?.message ?? error)
        },
        intervented: false
      };
    }
    if (!decision.terminate) return { decision, intervented: false };
    const agent = agentsBySession.get(sessionId);
    if (!agent || typeof agent.cancel !== 'function') return { decision, intervented: false };
    let invoked = false;
    try {
      invoked = true;
      const result = agent.cancel();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (error) {
      return {
        decision,
        intervented: invoked,
        error: String(error?.message ?? error)
      };
    }
    return { decision, intervented: true };
  }

  ctx.provide('reactIterationTermination', {
    evaluate: evaluateIteration,
    intervene: applyIntervention
  });

  ctx.on('agent/created', (payload) => {
    rememberAgent(payload?.agent ?? payload);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const sessionId = typeof session?.id === 'string'
      ? session.id
      : (typeof event?.sessionId === 'string' ? event.sessionId : null);
    if (sessionId && isClosingEventType(event?.type)) {
      agentsBySession.delete(sessionId);
      return;
    }
    if (!sessionId) return;
    const inlineAgent = event?.agent ?? session?.agent;
    if (inlineAgent) rememberAgent(inlineAgent);
    const state = extractIterationState(event);
    if (!state) return;
    applyIntervention(sessionId, state);
  }, { global: true });

  ctx.effect(() => () => {
    agentsBySession.clear();
  });
  return undefined;
}
