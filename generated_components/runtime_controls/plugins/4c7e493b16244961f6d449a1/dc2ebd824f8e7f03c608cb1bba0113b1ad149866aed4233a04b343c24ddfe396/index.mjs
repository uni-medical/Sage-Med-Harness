// LOCKED: false
export const name = 'history-window-two-pairs';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'history_window_two_pairs_record';
export const SECTION_NAME = 'historyWindowTwoPairs.recentPairs';
export const WINDOW_SIZE = 2;

const DEFAULT_SESSION_KEY = 'default';

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function sessionKeyFromAssemble(assembleCtx) {
  return nonEmptyString(assembleCtx?.sessionId)
    ?? nonEmptyString(assembleCtx?.session)
    ?? nonEmptyString(assembleCtx?.session?.id)
    ?? nonEmptyString(assembleCtx?.session?.sessionId)
    ?? nonEmptyString(assembleCtx?.agent?.sessionId)
    ?? nonEmptyString(assembleCtx?.agent?.session)
    ?? nonEmptyString(assembleCtx?.agent?.session?.id)
    ?? nonEmptyString(assembleCtx?.agent?.session?.sessionId)
    ?? DEFAULT_SESSION_KEY;
}

export function sessionKeyFromExec(exec, explicitSessionId) {
  return nonEmptyString(exec?.sessionId)
    ?? nonEmptyString(exec?.session)
    ?? nonEmptyString(exec?.session?.id)
    ?? nonEmptyString(exec?.session?.sessionId)
    ?? nonEmptyString(exec?.agent?.sessionId)
    ?? nonEmptyString(exec?.agent?.session)
    ?? nonEmptyString(exec?.agent?.session?.id)
    ?? nonEmptyString(exec?.agent?.session?.sessionId)
    ?? nonEmptyString(explicitSessionId)
    ?? DEFAULT_SESSION_KEY;
}

export function validatePair(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('pair must be an object with string user and assistant fields');
  }
  if (typeof value.user !== 'string' || typeof value.assistant !== 'string') {
    throw new Error('pair.user and pair.assistant must be strings');
  }
  return { user: value.user, assistant: value.assistant };
}

export function appendPair(history, pair) {
  const nextPair = validatePair(pair);
  const base = Array.isArray(history) ? history : [];
  return base.concat([nextPair]).slice(-WINDOW_SIZE);
}

export function createWindowState() {
  const bySession = new Map();
  return {
    record(sessionKey, pair) {
      const key = nonEmptyString(sessionKey);
      if (!key) {
        throw new Error('session key must be a non-empty string');
      }
      const next = appendPair(bySession.get(key) ?? [], pair);
      bySession.set(key, next);
      return next.length;
    },
    get(sessionKey) {
      const key = nonEmptyString(sessionKey);
      if (!key) {
        return [];
      }
      const window = bySession.get(key);
      return window ? window.slice() : [];
    },
    clear() {
      bySession.clear();
    }
  };
}

export function renderWindowContext(history) {
  const pairs = Array.isArray(history) ? history.slice(-WINDOW_SIZE) : [];
  if (pairs.length === 0) {
    return '';
  }
  const lines = ['Recent interaction pairs (window size 2; older pairs excluded):'];
  for (let index = 0; index < pairs.length; index += 1) {
    const pair = pairs[index] ?? {};
    lines.push(`Pair ${index + 1}:`);
    lines.push(`User: ${typeof pair.user === 'string' ? pair.user : ''}`);
    lines.push(`Assistant: ${typeof pair.assistant === 'string' ? pair.assistant : ''}`);
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  const windows = createWindowState();

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 500,
    text: (assembleCtx) => renderWindowContext(windows.get(sessionKeyFromAssemble(assembleCtx)))
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Record one complete synthetic interaction pair for the current session and retain only the two most recent pairs.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        pair: {
          type: 'object',
          properties: {
            user: { type: 'string' },
            assistant: { type: 'string' }
          },
          required: ['user', 'assistant']
        }
      },
      required: ['pair']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const pair = validatePair(args?.pair);
      const sessionKey = sessionKeyFromExec(exec, args?.sessionId);
      const windowSize = windows.record(sessionKey, pair);
      return { recorded: true, windowSize };
    }
  });

  ctx.effect(() => () => {
    windows.clear();
  });
}
