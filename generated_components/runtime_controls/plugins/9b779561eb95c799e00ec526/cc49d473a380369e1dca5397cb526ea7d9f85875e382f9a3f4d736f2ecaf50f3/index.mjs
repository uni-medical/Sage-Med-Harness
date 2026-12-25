// LOCKED: false
export const name = 'med-pipe-memory';
export const inject = ['systemPrompt', 'tools'];
export const PIPE_PROMPT_HEADER = '[medPipeMemory] intermediate Data Pipe keys:';
export const PIPE_PROMPT_END = '[/medPipeMemory]';
export const RECORD_TOOL_NAME = 'medPipeMemoryRecordResult';
const NL = String.fromCodePoint(10);
export function createPipeState() {
  return { sessions: new Map() };
}
function normalizeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.trim() ? sessionId : 'default';
}
export function resolveSessionId(source) {
  if (!source || typeof source !== 'object') return 'default';
  const direct = source.sessionId ?? source.exec?.sessionId;
  if (typeof direct === 'string' && direct.trim()) return direct;
  const agent = source.agent ?? source.exec?.agent;
  const session = source.session ?? agent?.session ?? source.context?.session ?? source.exec?.session;
  if (typeof session === 'string' && session.trim()) return session;
  const id = session?.id ?? session?.sessionId ?? agent?.sessionId;
  if (typeof id === 'string' && id.trim()) return id;
  return 'default';
}
export function validateRecordArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('record args must be a plain object');
  }
  if (typeof args.taskId !== 'string' || args.taskId.trim().length === 0) {
    throw new Error('taskId must be a non-empty string');
  }
  if (typeof args.intermediate !== 'boolean') {
    throw new Error('intermediate must be a boolean');
  }
  if (!Object.hasOwn(args, 'result')) {
    throw new Error('result is required');
  }
  return { taskId: args.taskId, intermediate: args.intermediate, result: args.result };
}
export function applyTaskResult(state, input, makeKey) {
  if (!state || !(state.sessions instanceof Map)) {
    throw new Error('invalid Data Pipe state');
  }
  const args = validateRecordArgs(input);
  const sessionId = normalizeSessionId(input.sessionId);
  if (!args.intermediate) {
    return { state, outcome: { stored: false, key: null } };
  }
  if (typeof makeKey !== 'function') {
    throw new Error('key factory is required');
  }
  const existing = state.sessions.get(sessionId);
  const byKey = new Map(existing ? existing.byKey : []);
  const order = existing ? existing.order.slice() : [];
  const key = makeKey();
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new Error('generated key must be a non-empty string');
  }
  if (byKey.has(key)) {
    throw new Error('duplicate Data Pipe key');
  }
  byKey.set(key, { key, taskId: args.taskId, result: args.result });
  order.push(key);
  const sessions = new Map(state.sessions);
  sessions.set(sessionId, { byKey, order });
  return { state: { sessions }, outcome: { stored: true, key } };
}
export function getSessionKeys(state, sessionId) {
  const bucket = state?.sessions?.get(normalizeSessionId(sessionId));
  return bucket ? bucket.order.slice() : [];
}
export function readPipeEntry(state, sessionId, key) {
  const bucket = state?.sessions?.get(normalizeSessionId(sessionId));
  return bucket ? bucket.byKey.get(key) ?? null : null;
}
export function renderPipeSection(state, sessionId) {
  const keys = getSessionKeys(state, sessionId);
  if (keys.length === 0) return '';
  return PIPE_PROMPT_HEADER + NL + keys.map((key) => '- ' + key).join(NL) + NL + PIPE_PROMPT_END;
}
export function extractPipeKeys(assembled) {
  const texts = [];
  const seen = new WeakMap();
  const walk = (value, depth) => {
    if (typeof value === 'string') {
      texts.push(value);
      return;
    }
    if (!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return;
    seen.set(value, true);
    for (const key of Object.keys(value)) {
      walk(value[key], depth + 1);
    }
  };
  walk(assembled, 0);
  const found = new Set();
  for (const text of texts) {
    let from = 0;
    while (true) {
      const start = text.indexOf(PIPE_PROMPT_HEADER, from);
      if (start < 0) break;
      const bodyStart = start + PIPE_PROMPT_HEADER.length;
      const end = text.indexOf(PIPE_PROMPT_END, bodyStart);
      const body = text.slice(bodyStart, end < 0 ? text.length : end);
      for (const line of body.split(NL)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('- ')) {
          const key = trimmed.slice(2).trim();
          if (key) found.add(key);
        }
      }
      from = end < 0 ? text.length : end + PIPE_PROMPT_END.length;
    }
  }
  return Array.from(found);
}
export function apply(ctx, config = {}) {
  let state = createPipeState();
  let sequence = 0;
  const nextKey = () => {
    const g = typeof globalThis !== 'undefined' ? globalThis : null;
    const c = g?.crypto;
    if (c && typeof c.randomUUID === 'function') {
      const key = c.randomUUID();
      if (typeof key === 'string' && key.length > 0) return key;
    }
    sequence += 1;
    return 'medPipeMemory-' + Date.now().toString(36) + '-' + sequence.toString(36);
  };
  ctx.effect(() => () => {
    state = createPipeState();
  });
  ctx.systemPrompt.section({
    name: 'medPipeMemory:data-pipe-keys',
    order: 500,
    text: (assembleCtx) => renderPipeSection(state, resolveSessionId(assembleCtx))
  });
  ctx.tools.register({
    name: RECORD_TOOL_NAME,
    description: 'Record one Task Executor result. When intermediate is true, save it in this session in-memory Data Pipe and return its unique key for Task Planner prompt injection; when false, do not store or generate a key.',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        intermediate: { type: 'boolean' },
        result: {}
      },
      required: ['taskId', 'intermediate', 'result']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const input = validateRecordArgs(args);
      const sessionId = resolveSessionId(exec);
      const next = applyTaskResult(
        state,
        { sessionId, taskId: input.taskId, intermediate: input.intermediate, result: input.result },
        nextKey
      );
      state = next.state;
      return next.outcome;
    }
  });
}