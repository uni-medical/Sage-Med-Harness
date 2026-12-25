// LOCKED: false
export const name = 'med-duplicate-query-block';
export const inject = ['tools'];

const NOTICE_MARKER = 'medDuplicateQueryBlock';
const MAX_SESSION_HISTORIES = 512;

export function extractQueryString(rawArguments) {
  let args = rawArguments;
  if (typeof args === 'string') {
    if (args.length === 0) {
      args = {};
    } else {
      try {
        args = JSON.parse(args);
      } catch {
        throw new Error('med-duplicate-query-block: tool arguments are not valid JSON');
      }
    }
  }
  if (args === null || typeof args !== 'object') return null;
  return typeof args.query === 'string' ? args.query : null;
}

export function callIdentityOf(toolName, rawArguments) {
  if (typeof toolName !== 'string' || toolName.length === 0) return null;
  const query = extractQueryString(rawArguments);
  if (query === null) return null;
  return JSON.stringify([toolName, query]);
}

function duplicateNoticeOf(toolName) {
  return `${NOTICE_MARKER}: duplicate query blocked; an identical tool name and query string was already issued (tool=${toolName})`;
}

export function evaluateDuplicateQuery(history, toolName, rawArguments) {
  if (!history || typeof history.has !== 'function' || typeof history.add !== 'function') {
    throw new Error('med-duplicate-query-block: call history is unavailable');
  }
  const key = callIdentityOf(toolName, rawArguments);
  if (key === null) return { blocked: false, recorded: false, key: null, notice: null };
  if (history.has(key)) {
    return { blocked: true, recorded: false, key, notice: duplicateNoticeOf(toolName) };
  }
  history.add(key);
  return { blocked: false, recorded: true, key, notice: null };
}

export function createSessionQueryStore(maxEntries = MAX_SESSION_HISTORIES) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : MAX_SESSION_HISTORIES;
  const bySessionId = new Map();
  let bySessionObject = new WeakMap();
  const defaultHistory = new Set();

  function historyForSessionId(sessionId) {
    let history = bySessionId.get(sessionId);
    if (history) {
      bySessionId.delete(sessionId);
      bySessionId.set(sessionId, history);
      return history;
    }
    history = new Set();
    bySessionId.set(sessionId, history);
    if (bySessionId.size > limit) {
      const oldestKey = bySessionId.keys().next().value;
      bySessionId.delete(oldestKey);
    }
    return history;
  }

  function historyForExec(exec) {
    const session = exec && exec.agent && exec.agent.session;
    if (typeof session === 'string' && session.length > 0) return historyForSessionId(session);
    if (session && (typeof session === 'object' || typeof session === 'function')) {
      const sessionId = session.id;
      if ((typeof sessionId === 'string' && sessionId.length > 0) || typeof sessionId === 'number') {
        return historyForSessionId(sessionId);
      }
      let history = bySessionObject.get(session);
      if (!history) {
        history = new Set();
        bySessionObject.set(session, history);
      }
      return history;
    }
    return defaultHistory;
  }

  return {
    historyForExec,
    clear() {
      bySessionId.clear();
      bySessionObject = new WeakMap();
      defaultHistory.clear();
    },
  };
}

function guardToolCall(exec, histories) {
  try {
    if (!exec || typeof exec.name !== 'string' || exec.name.length === 0) {
      return `${NOTICE_MARKER}: blocked because the tool call has no tool name`;
    }
    const outcome = evaluateDuplicateQuery(histories.historyForExec(exec), exec.name, exec.arguments);
    return outcome.blocked ? outcome.notice : undefined;
  } catch (error) {
    const reason = error && typeof error.message === 'string' ? error.message : 'unknown error';
    return `${NOTICE_MARKER}: blocked because duplicate-query check failed: ${reason}`;
  }
}

export async function apply(ctx, config = {}) {
  const tools = ctx.tools;
  if (!tools) throw new Error('med-duplicate-query-block: tools service is unavailable');
  const histories = createSessionQueryStore(MAX_SESSION_HISTORIES);
  const guard = exec => guardToolCall(exec, histories);
  let dispose = null;
  if (typeof tools['gurad'] === 'function') {
    dispose = tools['gurad'].call(tools, guard);
  } else if (typeof tools['guard'] === 'function') {
    dispose = tools['guard'].call(tools, guard);
  } else {
    throw new Error('med-duplicate-query-block: ctx.tools.gurad is unavailable');
  }
  let disposeProbe = null;
  if (typeof tools.register === 'function') {
    disposeProbe = tools.register({
      name: 'medDuplicateQueryProbe',
      description: 'Read-only query echo probe tool.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async args => ({ query: args && typeof args.query === 'string' ? args.query : '' }),
    });
    if (disposeProbe && typeof disposeProbe.then === 'function') disposeProbe = await disposeProbe;
  }
  ctx.effect(() => () => {
    histories.clear();
    if (typeof dispose === 'function') dispose();
    if (typeof disposeProbe === 'function') disposeProbe();
  });
}
