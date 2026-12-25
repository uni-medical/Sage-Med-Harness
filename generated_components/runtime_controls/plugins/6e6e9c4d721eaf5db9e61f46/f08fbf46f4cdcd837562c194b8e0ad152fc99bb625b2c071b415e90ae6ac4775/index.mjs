// LOCKED: false
export const name = 'residual-context-window-control';
export const inject = ['systemPrompt', 'tools'];
export const SIX_CATEGORIES = Object.freeze(['Consistency', 'Conflict', 'Independence', 'Integration', 'Tools Usage', 'Long-Term Memory']);
export const INGEST_TOOL = 'residual-context-window-control-ingest';
export const RESET_TOOL = 'residual-context-window-control-reset';
const DEFAULT_KEY = '__residual-context-window-control-default__';
const EVENT_TYPE = 'residual-context-window-control/round-summary';
const SECTION_NAME = 'residual-context-window-control-specialist-window';

export function createResidualState() {
  return { queue: [] };
}

export function normalizeSummary(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (error) {
      throw new Error('summary must be a JSON object string');
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('summary must be an object');
  }
  const normalized = {};
  for (let index = 0; index < SIX_CATEGORIES.length; index += 1) {
    const category = SIX_CATEGORIES[index];
    if (!Object.keys(raw).includes(category)) {
      throw new Error('summary missing category: ' + category);
    }
    let text;
    try {
      text = JSON.stringify(raw[category]);
    } catch (error) {
      throw new Error('summary category is not JSON-serializable: ' + category);
    }
    if (text === undefined) {
      throw new Error('summary category is not JSON-serializable: ' + category);
    }
    normalized[category] = JSON.parse(text);
  }
  return normalized;
}

export function ingestsRoundSummary(state, round, summary) {
  if (!Number.isInteger(round) || round < 1) {
    throw new Error('round must be a positive integer');
  }
  const normalized = normalizeSummary(summary);
  const currentQueue = Array.isArray(state?.queue) ? state.queue : [];
  const byRound = new Map();
  for (const entry of currentQueue) {
    if (entry && Number.isInteger(entry.round) && entry.round !== round) {
      byRound.set(entry.round, entry);
    }
  }
  byRound.set(round, { round, summary: normalized });
  const queue = Array.from(byRound.values()).sort((left, right) => left.round - right.round).slice(-2);
  return { queue };
}

export function nextRoundOf(state) {
  const queue = Array.isArray(state?.queue) ? state.queue : [];
  let latest = 0;
  for (const entry of queue) {
    if (entry && Number.isInteger(entry.round) && entry.round > latest) {
      latest = entry.round;
    }
  }
  return latest + 1;
}

export function visibleSummaryEntries(state, currentRound) {
  const queue = Array.isArray(state?.queue) ? state.queue : [];
  const round = Number.isInteger(currentRound) ? currentRound : nextRoundOf(state);
  const visible = [];
  for (const entry of queue) {
    if (!entry || !Number.isInteger(entry.round)) continue;
    if (entry.round < round && entry.round >= round - 2) visible.push(entry);
  }
  visible.sort((left, right) => left.round - right.round);
  return visible.slice(-2);
}

export function formatWindowSection(state) {
  const currentRound = nextRoundOf(state);
  const visible = visibleSummaryEntries(state, currentRound);
  if (visible.length === 0) return '';
  const lines = ['Residual Context window for specialist round ' + currentRound + ' (visible summaries: ' + visible.length + '):'];
  for (const entry of visible) {
    lines.push('S_' + entry.round + '^6: ' + JSON.stringify(entry.summary));
  }
  return lines.join('\n');
}

function sessionIdFromExec(exec) {
  const session = exec?.agent?.session;
  if (typeof session === 'string' && session) return session;
  if (session && typeof session.id === 'string' && session.id) return session.id;
  if (session && typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
  const fallback = exec?.agent?.sessionId;
  return typeof fallback === 'string' && fallback ? fallback : null;
}

function sessionIdFromAssembly(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return null;
  const session = assembleCtx.session;
  if (typeof session === 'string' && session) return session;
  if (session && typeof session.id === 'string' && session.id) return session.id;
  if (session && typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId) return assembleCtx.sessionId;
  const agent = assembleCtx.agent;
  if (agent) {
    const agentSession = agent.session;
    if (typeof agentSession === 'string' && agentSession) return agentSession;
    if (agentSession && typeof agentSession.id === 'string' && agentSession.id) return agentSession.id;
    if (typeof agent.sessionId === 'string' && agent.sessionId) return agent.sessionId;
  }
  return null;
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const renderOutput = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
  const getState = (scope) => {
    if (!states.has(scope)) states.set(scope, createResidualState());
    return states.get(scope);
  };
  const storeRound = (scope, round, summary) => {
    const nextState = ingestsRoundSummary(getState(scope), round, summary);
    states.set(scope, nextState);
    return nextState;
  };

  ctx.tools.register({
    name: INGEST_TOOL,
    description: 'Store the Lead Physician-produced six-category round summary in Residual Context and keep only the two most recent rounds.',
    parameters: {
      type: 'object',
      properties: {
        round: { type: 'integer', minimum: 1, description: 'Completed consultation round number that produced the summary.' },
        summary: { description: 'Object with the six categories Consistency, Conflict, Independence, Integration, Tools Usage, Long-Term Memory, or that object serialized as JSON.' }
      },
      required: ['round', 'summary']
    },
    output: { schema: {}, render: renderOutput },
    execute: async (args, exec) => {
      const round = args?.round;
      if (!Number.isInteger(round) || round < 1) {
        throw new Error('round must be a positive integer');
      }
      const summary = normalizeSummary(args?.summary);
      const scope = sessionIdFromExec(exec) ?? DEFAULT_KEY;
      const nextState = storeRound(scope, round, summary);
      const nextRound = nextRoundOf(nextState);
      return {
        ok: true,
        round,
        storedRounds: nextState.queue.map(entry => entry.round),
        nextRound,
        visibleRounds: visibleSummaryEntries(nextState, nextRound).map(entry => entry.round)
      };
    }
  });

  ctx.tools.register({
    name: RESET_TOOL,
    description: 'Clear the Residual Context queue for the current session or for the isolated default un-sessioned state.',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: renderOutput },
    execute: async (_args, exec) => {
      const scope = sessionIdFromExec(exec) ?? DEFAULT_KEY;
      states.delete(scope);
      return { ok: true, cleared: true };
    }
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 500,
    text: (assembleCtx) => {
      const scope = sessionIdFromAssembly(assembleCtx) ?? DEFAULT_KEY;
      return formatWindowSection(getState(scope));
    }
  });

  ctx.on('session/event', (session, event) => {
    const payload = event?.residualContextWindowControl;
    const isRoundEvent = event?.type === EVENT_TYPE;
    if (!payload && !isRoundEvent) return;
    const source = payload && typeof payload === 'object' ? payload : event;
    const round = source?.round;
    if (!Number.isInteger(round) || round < 1) return;
    let scope = DEFAULT_KEY;
    if (session && typeof session === 'string') scope = session;
    if (session && typeof session.id === 'string' && session.id) scope = session.id;
    if (event && typeof event.sessionId === 'string' && event.sessionId) scope = event.sessionId;
    try {
      storeRound(scope, round, source?.summary);
    } catch (error) {
      return;
    }
  });
}
