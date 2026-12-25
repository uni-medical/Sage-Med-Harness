// LOCKED: false
export const name = 'scratch-memory-reinject';
export const inject = ['systemPrompt', 'tools'];

const SCRATCH_SECTION_ORDER = 700;
const SCRATCH_WRITE_TOOL = 'scratchMemoryWrite';

export function createScratchStore() {
  return new Map();
}

export function resolveSessionId(source) {
  if (typeof source === 'string') return source.length > 0 ? source : null;
  if (!source || typeof source !== 'object') return null;
  const candidates = [
    source.sessionId,
    source.session?.sessionId,
    source.session?.id,
    source.agent?.sessionId,
    source.agent?.session?.sessionId,
    source.agent?.session?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

function normalizeSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

export function appendScratch(store, sessionId, information) {
  if (!(store instanceof Map)) throw new Error('scratch store must be a Map');
  if (typeof information !== 'string' || information.trim().length === 0) {
    throw new Error('information must be a non-empty string');
  }
  const key = normalizeSessionId(sessionId);
  const entries = store.get(key) ?? [];
  const entry = { index: entries.length + 1, information };
  entries.push(entry);
  store.set(key, entries);
  return entry;
}

export function readScratch(store, sessionId) {
  if (!(store instanceof Map)) throw new Error('scratch store must be a Map');
  return (store.get(normalizeSessionId(sessionId)) ?? []).slice();
}

export function renderScratch(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const lines = entries.map((entry) => `${entry.index}. ${entry.information}`);
  return [
    '[Scratch memory: task-relevant information written in earlier steps]',
    ...lines,
    '[/Scratch memory]',
  ].join('\n');
}

export function renderScratchPrompt(store, source) {
  return renderScratch(readScratch(store, resolveSessionId(source)));
}

export function apply(ctx, config = {}) {
  const store = createScratchStore();
  ctx.systemPrompt.section({
    name: `${name}.memory`,
    order: SCRATCH_SECTION_ORDER,
    text: (assembleCtx) => renderScratchPrompt(store, assembleCtx),
  });
  ctx.tools.register({
    name: SCRATCH_WRITE_TOOL,
    description: 'Write synthetic task-relevant information to the persistent scratch memory; later steps receive it back through the dynamic prompt section.',
    parameters: {
      type: 'object',
      properties: {
        information: {
          type: 'string',
          description: 'Synthetic task-relevant information to persist and reinject in later steps.',
        },
      },
      required: ['information'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const information = args?.information;
      if (typeof information !== 'string' || information.trim().length === 0) {
        throw new Error('information must be a non-empty string');
      }
      const sessionId = resolveSessionId(exec);
      const entry = appendScratch(store, sessionId, information);
      return { written: true, index: entry.index, entries: readScratch(store, sessionId).length };
    },
  });
}
