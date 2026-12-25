// LOCKED: false
export const name = 'context-overflow-fallback';
export const inject = ['systemPrompt', 'tools'];
export const toolName = 'ctxoverflow-report';
const SECTION_NAME = 'ctxoverflow-fallback-context';
const states = new Map();

export function initialFallbackState() {
  return { retained: [], active: false, terminated: false, fallbackCount: 0 };
}

export function isProviderOverflowEvent(event) {
  return Boolean(event && typeof event === 'object' && event.kind === 'provider-overflow');
}

export function trimForOverflow(history) {
  if (!Array.isArray(history)) return null;
  let lastUserIndex = -1;
  for (let i = 0; i < history.length; i += 1) {
    const message = history[i];
    if (message && typeof message === 'object' && message.role === 'user') lastUserIndex = i;
  }
  const limit = lastUserIndex >= 0 ? lastUserIndex : history.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const message = history[i];
    const role = message && typeof message === 'object' ? message.role : undefined;
    if (role === 'system' || role === 'developer') continue;
    return {
      history: [...history.slice(0, i), ...history.slice(i + 1)],
      removedIndex: i
    };
  }
  return null;
}

export function processProviderOverflow(state, input, options = {}) {
  const previous = state && typeof state === 'object' ? state : initialFallbackState();
  const event = input && typeof input === 'object' ? input.event : undefined;
  if (!isProviderOverflowEvent(event)) {
    return { state: previous, decision: 'pass', fallback: false, reason: 'not-provider-overflow' };
  }
  if (options && options.fallbackEnabled === false) {
    return { state: previous, decision: 'terminate', fallback: false, reason: 'fallback-disabled' };
  }
  const trimmed = trimForOverflow(input ? input.history : undefined);
  if (!trimmed) {
    return {
      state: { ...previous, retained: [], active: false, terminated: true },
      decision: 'terminate',
      fallback: false,
      reason: 'no-retreatable-history'
    };
  }
  const count = Number.isInteger(previous.fallbackCount) ? previous.fallbackCount : 0;
  const next = {
    retained: trimmed.history,
    active: true,
    terminated: false,
    fallbackCount: count + 1
  };
  return {
    state: next,
    decision: 'continue',
    fallback: true,
    removed: 1,
    removedIndex: trimmed.removedIndex,
    history: trimmed.history
  };
}

export function formatFallbackContext(history) {
  if (!Array.isArray(history)) return '';
  return history.map((message) => {
    const role = message && typeof message === 'object' && typeof message.role === 'string' ? message.role : 'unknown';
    const content = message && typeof message === 'object' && message.content !== undefined
      ? (typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
      : '';
    return role + ': ' + content;
  }).join('\n');
}

function extractSessionId(value) {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (!value || typeof value !== 'object') return null;
  if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId;
  if (typeof value.session === 'string' && value.session.length > 0) return value.session;
  if (value.session && typeof value.session === 'object') {
    const nested = extractSessionId(value.session);
    if (nested) return nested;
  }
  if (value.agent && typeof value.agent === 'object') {
    const nested = extractSessionId(value.agent);
    if (nested) return nested;
  }
  return null;
}

function keyForAssemble(assembleCtx, exec) {
  const fromExec = extractSessionId(exec);
  if (fromExec) return fromExec;
  const fromAssemble = extractSessionId(assembleCtx);
  if (fromAssemble) return fromAssemble;
  return 'default';
}

function keyForTool(args, exec) {
  if (typeof args.sessionId === 'string' && args.sessionId.length > 0) return args.sessionId;
  return extractSessionId(exec) ?? 'default';
}

export function apply(ctx, config = {}) {
  const fallbackEnabled = config?.fallbackEnabled !== false;
  ctx.effect(() => () => {
    states.clear();
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    text: (assembleCtx, exec) => {
      if (!fallbackEnabled) return '';
      const state = states.get(keyForAssemble(assembleCtx, exec));
      if (!state || !state.active || state.terminated) return '';
      return '[ctxoverflow fallback context]\n' + formatFallbackContext(state.retained);
    }
  });
  ctx.tools.register({
    name: toolName,
    description: 'Report a provider context-overflow event and obtain the reactive history fallback decision for the current session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional explicit session id; defaults to the executing agent session or the isolated default state.' },
        event: {
          type: 'object',
          properties: {
            kind: { type: 'string', description: 'Use provider-overflow only when the model call returned a provider context-window overflow error.' },
            message: { type: 'string' }
          },
          required: ['kind']
        },
        history: {
          type: 'array',
          items: { type: 'object' },
          description: 'Current accumulated conversation history supplied by the host.'
        }
      },
      required: ['event', 'history']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || !args.event || typeof args.event !== 'object' || typeof args.event.kind !== 'string') {
        throw new Error('event.kind must be a string');
      }
      if (!Array.isArray(args.history)) throw new Error('history must be an array');
      if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('sessionId must be a string');
      const key = keyForTool(args, exec);
      const previous = states.get(key) ?? initialFallbackState();
      const out = processProviderOverflow(previous, { event: args.event, history: args.history }, { fallbackEnabled });
      states.set(key, out.state);
      const result = { decision: out.decision, fallback: out.fallback };
      if (out.reason) result.reason = out.reason;
      if (out.fallback) {
        result.removed = out.removed;
        result.retainedCount = out.history.length;
        result.history = out.history;
      }
      return result;
    }
  });
}
