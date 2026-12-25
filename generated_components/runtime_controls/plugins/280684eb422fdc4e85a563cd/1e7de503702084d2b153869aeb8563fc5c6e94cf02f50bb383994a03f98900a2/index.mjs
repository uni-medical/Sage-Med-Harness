// LOCKED: false
export const name = 'failure-nonblocking';
export const inject = ['tools'];

const queueToolName = 'failureNonblockingQueue';
const workToolName = 'failureNonblockingWork';
const failureEventType = 'failure-nonblocking/item-failure';
const defaultSessionKey = '__no-session__';

export function normalizeQueueItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error('items must be a non-empty array');
  }
  const seen = new Set();
  const items = [];
  for (const rawItem of rawItems) {
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error('each queue item must be an object');
    }
    if (typeof rawItem.id !== 'string' || rawItem.id.length === 0) {
      throw new Error('each queue item requires a non-empty string id');
    }
    if (seen.has(rawItem.id)) {
      throw new Error('repeated queue item id: ' + rawItem.id);
    }
    if (typeof rawItem.tool !== 'string' || rawItem.tool.length === 0) {
      throw new Error('each queue item requires a non-empty string tool');
    }
    if (rawItem.tool === queueToolName) {
      throw new Error('queue items cannot call the queue control tool itself');
    }
    const rawArgs = rawItem.arguments === undefined ? {} : rawItem.arguments;
    if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      throw new Error('queue item arguments must be an object when provided');
    }
    seen.add(rawItem.id);
    items.push({ id: rawItem.id, tool: rawItem.tool, arguments: { ...rawArgs } });
  }
  return items;
}

export function createQueueState(input) {
  const queueId = input?.queueId;
  const sessionKey = input?.sessionKey;
  const items = input?.items;
  if (typeof queueId !== 'string' || queueId.length === 0) {
    throw new Error('queueId must be a non-empty string');
  }
  if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
    throw new Error('sessionKey must be a non-empty string');
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('items must be a non-empty array');
  }
  const itemsCopy = items.map((item) => ({
    id: item.id,
    tool: item.tool,
    arguments: { ...(item.arguments ?? {}) }
  }));
  return {
    queueId,
    sessionKey,
    status: 'running',
    items: itemsCopy,
    index: 0,
    currentId: itemsCopy[0].id,
    processed: [],
    failureRecords: []
  };
}

export function reduceOutcome(state, itemId, outcome) {
  if (!state || state.status !== 'running') return state;
  if (state.currentId !== itemId) return state;
  if (!outcome || typeof outcome !== 'object' || typeof outcome.ok !== 'boolean') return state;
  const currentIndex = state.index;
  const item = state.items[currentIndex];
  if (!item || item.id !== itemId) return state;
  const remainingItemIds = state.items.slice(currentIndex + 1).map((entry) => entry.id);
  let code = 'ITEM_FAILED';
  let message = 'Item processing failed';
  if (!outcome.ok) {
    if (typeof outcome.code === 'string' && outcome.code.length > 0) code = outcome.code;
    if (typeof outcome.message === 'string' && outcome.message.length > 0) message = outcome.message;
  }
  const outcomeEntry = outcome.ok
    ? { itemId, ok: true, value: outcome.value }
    : { itemId, ok: false, code };
  const failureRecords = outcome.ok
    ? state.failureRecords
    : [
        ...state.failureRecords,
        {
          queueId: state.queueId,
          itemId,
          tool: item.tool,
          position: currentIndex,
          code,
          message,
          remainingItemIds
        }
      ];
  const nextIndex = currentIndex + 1;
  const nextItem = state.items[nextIndex] ?? null;
  return {
    ...state,
    index: nextIndex,
    currentId: nextItem ? nextItem.id : null,
    status: nextItem ? 'running' : 'completed',
    processed: [...state.processed, outcomeEntry],
    failureRecords
  };
}

async function dispatchRemaining(ctx, state, signal) {
  let current = state;
  while (current.status === 'running') {
    const item = current.items[current.index];
    if (!item) {
      return { ...current, status: 'completed', currentId: null };
    }
    const callId = globalThis.crypto.randomUUID();
    let outcom;
    try {
      const batch = await ctx.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: callId,
            name: item.tool,
            arguments: JSON.stringify(item.arguments)
          }
        ],
        signal
      });
      const hit = batch?.results?.find((entry) => entry.callId === callId);
      const result = hit?.result;
      if (!result) {
        outcom = { ok: false, code: 'TOOL_RESULT_MISSING', message: 'No result returned for item ' + item.id };
      } else if (result.isError === true) {
        const reason = typeof result.error === 'string' ? result.error : result.error?.message;
        outcom = { ok: false, code: 'TOOL_ERROR', message: typeof reason === 'string' && reason.length > 0 ? reason : 'Host tool returned an error' };
      } else {
        outcom = { ok: true, value: result.value };
      }
    } catch (error) {
      outcom = { ok: false, code: 'TOOL_CALL_FAILED', message: error instanceof Error ? error.message : String(error) };
    }
    const next = reduceOutcome(current, item.id, outcom);
    if (next === current) {
      return { ...current, status: 'completed', currentId: null };
    }
    current = next;
  }
  return current;
}

function sessionKeyForExec(exec) {
  const session = exec?.agent?.session;
  if (session && typeof session.id === 'string' && session.id.length > 0) {
    return session.id;
  }
  return defaultSessionKey;
}

async function handleReport(ctx, runs, sessionKey, input, signal) {
  if (typeof input?.queueId !== 'string' || input.queueId.length === 0 || typeof input?.itemId !== 'string' || input.itemId.length === 0) {
    return { accepted: false, reason: 'invalid-failure-event' };
  }
  const sessionMap = runs.get(sessionKey);
  const state = sessionMap?.get(input.queueId);
  if (!state) {
    return { accepted: false, reason: 'queue-not-found', queueId: input.queueId };
  }
  if (state.status !== 'running') {
    return { accepted: false, reason: 'queue-not-running', queueId: input.queueId };
  }
  if (state.currentId !== input.itemId) {
    return { accepted: false, reason: 'item-not-current', queueId: input.queueId };
  }
  const code = typeof input.code === 'string' && input.code.length > 0 ? input.code : 'ITEM_FAILED';
  const message = typeof input.message === 'string' && input.message.length > 0 ? input.message : 'Item processing failed';
  const failed = reduceOutcome(state, input.itemId, { ok: false, code, message });
  if (failed === state) {
    return { accepted: false, reason: 'failure-not-applied', queueId: input.queueId };
  }
  sessionMap.set(input.queueId, failed);
  const effectiveSignal = signal ?? new AbortController().signal;
  const completed = await dispatchRemaining(ctx, failed, effectiveSignal);
  sessionMap.set(input.queueId, completed);
  return { accepted: true, queueId: input.queueId, state: completed };
}

export function apply(ctx, config = {}) {
  const runs = new Map();

  ctx.effect(() => () => {
    runs.clear();
  });

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== failureEventType) return;
    const payload = event.data && typeof event.data === 'object' ? event.data : event;
    if (typeof payload.queueId !== 'string' || typeof payload.itemId !== 'string') return;
    const sessionKey = typeof session?.id === 'string' && session.id.length > 0 ? session.id : defaultSessionKey;
    let signal;
    try {
      signal = new AbortController().signal;
    } catch {
      return;
    }
    void handleReport(ctx, runs, sessionKey, {
      queueId: payload.queueId,
      itemId: payload.itemId,
      code: payload.code,
      message: payload.message
    }, signal).catch(() => {});
  }, { global: true });

  ctx.tools.register({
    name: queueToolName,
    description: 'Manage a synthetic queue with failure isolation. Actions: enqueue creates a per-session queue without executing its first item; report records a current-item failure and executes all remaining host tool calls with continued isolation; inspect returns the stored queue state and structured failure records.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['enqueue', 'report', 'inspect'] },
        queueId: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              tool: { type: 'string' },
              arguments: { type: 'object' }
            },
            required: ['id', 'tool']
          }
        },
        itemId: { type: 'string' },
        code: { type: 'string' },
        message: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionKey = sessionKeyForExec(exec);
      if (args.action === 'enqueue') {
        if (args.queueId !== undefined && (typeof args.queueId !== 'string' || args.queueId.length === 0)) {
          throw new Error('queueId must be a non-empty string when provided');
        }
        const queueId = args.queueId ?? globalThis.crypto.randomUUID();
        const normalized = normalizeQueueItems(args.items);
        let sessionMap = runs.get(sessionKey);
        if (!sessionMap) {
          sessionMap = new Map();
          runs.set(sessionKey, sessionMap);
        }
        if (sessionMap.has(queueId)) {
          return { accepted: false, reason: 'queue-id-taken', queueId };
        }
        const state = createQueueState({ queueId, sessionKey, items: normalized });
        sessionMap.set(queueId, state);
        return { accepted: true, queueId, state };
      }
      if (args.action === 'report') {
        if (typeof args.queueId !== 'string' || args.queueId.length === 0 || typeof args.itemId !== 'string' || args.itemId.length === 0) {
          throw new Error('report requires non-empty queueId and itemId');
        }
        return await handleReport(ctx, runs, sessionKey, { queueId: args.queueId, itemId: args.itemId, code: args.code, message: args.message }, exec?.signal);
      }
      if (args.action === 'inspect') {
        if (typeof args.queueId !== 'string' || args.queueId.length === 0) {
          throw new Error('inspect requires a non-empty queueId');
        }
        const state = runs.get(sessionKey)?.get(args.queueId);
        return state ? { found: true, state } : { found: false, queueId: args.queueId };
      }
      throw new Error('unknown action: ' + String(args.action));
    }
  });

  ctx.tools.register({
    name: workToolName,
    description: 'Synthetic no-business work step used as a queue item target to verify real host tool execution and failure isolation.',
    parameters: {
      type: 'object',
      properties: {
        value: { type: 'string' }
      },
      required: ['value']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => ({ done: true, value: args.value })
  });
}