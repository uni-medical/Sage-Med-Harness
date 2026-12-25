// LOCKED: false
export const name = 'medctx-memory';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_SESSION = '__default__';

function normalizeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId ? sessionId : DEFAULT_SESSION;
}

export function sessionKey(session) {
  return session && typeof session.id === 'string' && session.id ? session.id : DEFAULT_SESSION;
}

export function assembleSessionKey(assembleCtx) {
  if (!assembleCtx || typeof assembleCtx !== 'object') return DEFAULT_SESSION;
  if (typeof assembleCtx.sessionId === 'string' && assembleCtx.sessionId) return assembleCtx.sessionId;
  const session = assembleCtx.session ?? (assembleCtx.agent && assembleCtx.agent.session);
  return sessionKey(session);
}

export function createSessionMemory() {
  return { phi: new Map(), context: '' };
}

export function getSessionMemory(store, sessionId) {
  if (!(store instanceof Map)) throw new Error('session memory store must be a Map');
  const key = normalizeSessionId(sessionId);
  let mem = store.get(key);
  if (!mem) {
    mem = createSessionMemory();
    store.set(key, mem);
  }
  return mem;
}

function makeMark(text, index) {
  let mark = '@@medctx-mark-' + index + '-@@';
  while (text.includes(mark)) mark += 'x';
  return mark;
}

export function pseudonymizeWithPhi(text, entities, phi) {
  if (typeof text !== 'string') throw new Error('text must be a string');
  if (!(phi instanceof Map)) throw new Error('phi must be a Map');
  if (!Array.isArray(entities)) throw new Error('entities must be an array');
  const present = [];
  const seen = new Set();
  for (const entity of entities) {
    if (!entity || typeof entity.id !== 'string' || !entity.id || typeof entity.surrogate !== 'string' || !entity.surrogate) {
      throw new Error('each entity needs a non-empty string id and surrogate');
    }
    if (seen.has(entity.id)) continue;
    seen.add(entity.id);
    if (text.includes(entity.id)) present.push({ id: entity.id, surrogate: entity.surrogate });
  }
  present.sort((a, b) => b.id.length - a.id.length);
  const marks = [];
  let marked = text;
  for (let i = 0; i < present.length; i += 1) {
    const mark = makeMark(marked, i);
    marked = marked.split(present[i].id).join(mark);
    marks.push({ mark, entity: present[i] });
  }
  const added = [];
  let out = marked;
  for (const item of marks) {
    let surrogate = phi.get(item.entity.id);
    if (surrogate === undefined) {
      surrogate = item.entity.surrogate;
      phi.set(item.entity.id, surrogate);
      added.push([item.entity.id, surrogate]);
    }
    out = out.split(item.mark).join(surrogate);
  }
  return { text: out, added };
}

export function undoWithPhi(text, phi) {
  if (typeof text !== 'string') throw new Error('text must be a string');
  if (!(phi instanceof Map)) throw new Error('phi must be a Map');
  const entries = [];
  for (const [original, surrogate] of phi.entries()) {
    if (typeof surrogate === 'string' && surrogate && text.includes(surrogate)) entries.push({ original, surrogate });
  }
  entries.sort((a, b) => b.surrogate.length - a.surrogate.length);
  const marks = [];
  let marked = text;
  let replaced = 0;
  for (let i = 0; i < entries.length; i += 1) {
    const pieces = marked.split(entries[i].surrogate);
    if (pieces.length > 1) {
      replaced += pieces.length - 1;
      const mark = makeMark(marked, i);
      marked = pieces.join(mark);
      marks.push({ mark, original: entries[i].original });
    }
  }
  let out = marked;
  for (const item of marks) out = out.split(item.mark).join(item.original);
  return { text: out, replaced };
}

export function pseudonymizeInSession(store, sessionId, text, entities) {
  const key = normalizeSessionId(sessionId);
  const mem = getSessionMemory(store, key);
  const result = pseudonymizeWithPhi(text, entities, mem.phi);
  mem.context = result.text;
  return { sessionId: key, text: result.text, added: result.added };
}

export function undoInSession(store, sessionId, text) {
  if (!(store instanceof Map)) throw new Error('session memory store must be a Map');
  if (typeof text !== 'string') throw new Error('text must be a string');
  const key = normalizeSessionId(sessionId);
  const mem = store.get(key);
  if (!mem) return { sessionId: key, text, replaced: 0 };
  const result = undoWithPhi(text, mem.phi);
  return { sessionId: key, text: result.text, replaced: result.replaced };
}

export function readSessionContext(store, sessionId) {
  if (!(store instanceof Map)) throw new Error('session memory store must be a Map');
  const mem = store.get(normalizeSessionId(sessionId));
  return mem ? mem.context : '';
}

export function apply(ctx, config = {}) {
  const store = new Map();
  const toolOutput = () => ({
    schema: {},
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
  });
  ctx.systemPrompt.section({
    name: 'medctx-memory-context',
    order: config?.sectionOrder ?? 700,
    text: (assembleCtx) => readSessionContext(store, assembleSessionKey(assembleCtx))
  });
  ctx.tools.register({
    name: 'medctx-memory-pseudonymize',
    description: 'Replaces supplied identifiers in context text with supplied surrogates and saves the session mapping phi.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Context text to pseudonymize.' },
        entities: {
          type: 'array',
          description: 'PHI tokens with their semantic surrogates; omit or pass empty to leave text unchanged.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Original PHI identifier token.' },
              surrogate: { type: 'string', description: 'Semantic surrogate token.' }
            },
            required: ['id', 'surrogate']
          }
        }
      },
      required: ['text']
    },
    output: toolOutput(),
    execute: async (args, exec) => {
      if (typeof args?.text !== 'string') throw new Error('text must be a string');
      if (args.entities !== undefined && !Array.isArray(args.entities)) throw new Error('entities must be an array');
      const result = pseudonymizeInSession(store, sessionKey(exec?.agent?.session), args.text, args.entities ?? []);
      return { sessionId: result.sessionId, text: result.text, mappedCount: result.added.length };
    }
  });
  ctx.tools.register({
    name: 'medctx-memory-restore',
    description: 'Maps surrogate tokens in a response back through the saved session mapping phi.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Response text whose surrogates should be mapped back.' }
      },
      required: ['text']
    },
    output: toolOutput(),
    execute: async (args, exec) => {
      if (typeof args?.text !== 'string') throw new Error('text must be a string');
      return undoInSession(store, sessionKey(exec?.agent?.session), args.text);
    }
  });
  ctx.effect(() => () => {
    store.clear();
  });
}