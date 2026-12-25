// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt', 'tools'];

const TOOL_NAME = 'medContextMemory_endSession';
const SECTION_NAME = 'medContextMemory-crossSession';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function cleanTextList(value) {
  if (!Array.isArray(value)) return { ok: false, reason: 'must be an array of non-empty strings' };
  const out = [];
  for (const item of value) {
    const text = cleanText(item);
    if (text === null) return { ok: false, reason: 'each item must be a non-empty string' };
    out.push(text);
  }
  return { ok: true, value: out };
}

function copyMemory(memory) {
  return {
    clientId: memory.clientId,
    sessionId: memory.sessionId,
    turnCount: memory.turnCount,
    summary: memory.summary,
    clientState: memory.clientState,
    goals: memory.goals.slice(),
    unresolvedThemes: memory.unresolvedThemes.slice()
  };
}

export function createMemoryStore() {
  return { byClient: new Map(), sessionToClient: new Map() };
}

export function writeSessionMemory(store, input) {
  if (!store || !(store.byClient instanceof Map) || !(store.sessionToClient instanceof Map)) {
    return { ok: false, reason: 'invalid memory store' };
  }
  if (!isObject(input)) return { ok: false, reason: 'input must be an object' };
  const clientId = cleanText(input.clientId);
  if (clientId === null) return { ok: false, reason: 'clientId must be a non-empty string' };
  let sessionId = null;
  if (input.sessionId !== undefined && input.sessionId !== null) {
    sessionId = cleanText(input.sessionId);
    if (sessionId === null) return { ok: false, reason: 'sessionId must be a non-empty string when provided' };
  }
  if (!Array.isArray(input.turns) || input.turns.length === 0) {
    return { ok: false, reason: 'turns must contain the realized session record' };
  }
  if (!isObject(input.memory)) return { ok: false, reason: 'memory must be an object' };
  const summary = cleanText(input.memory.summary);
  if (summary === null) return { ok: false, reason: 'memory.summary must be a non-empty string' };
  const clientState = cleanText(input.memory.clientState);
  if (clientState === null) return { ok: false, reason: 'memory.clientState must be a non-empty string' };
  const goals = cleanTextList(input.memory.goals);
  if (!goals.ok) return { ok: false, reason: 'memory.goals ' + goals.reason };
  const unresolvedThemes = cleanTextList(input.memory.unresolvedThemes);
  if (!unresolvedThemes.ok) return { ok: false, reason: 'memory.unresolvedThemes ' + unresolvedThemes.reason };
  const memory = {
    clientId,
    sessionId,
    turnCount: input.turns.length,
    summary,
    clientState,
    goals: goals.value,
    unresolvedThemes: unresolvedThemes.value
  };
  store.byClient.set(clientId, memory);
  if (sessionId !== null) store.sessionToClient.set(sessionId, clientId);
  return { ok: true, memory: copyMemory(memory) };
}

export function resolveClientId(store, assembleCtx) {
  if (!store || !(store.sessionToClient instanceof Map)) return null;
  const context = isObject(assembleCtx) ? assembleCtx : {};
  const direct = cleanText(context.clientId)
    ?? cleanText(context.metadata?.clientId)
    ?? cleanText(context.session?.metadata?.clientId)
    ?? cleanText(context.session?.clientId)
    ?? cleanText(context.agent?.session?.metadata?.clientId)
    ?? cleanText(context.agent?.session?.clientId);
  if (direct !== null) return direct;
  const sessionId = cleanText(context.sessionId)
    ?? (typeof context.session === 'string' ? cleanText(context.session) : null)
    ?? cleanText(context.session?.id)
    ?? cleanText(context.agent?.session?.id);
  if (sessionId === null) return null;
  return store.sessionToClient.get(sessionId) ?? null;
}

export function buildMemoryPrompt(store, clientId) {
  if (!store || !(store.byClient instanceof Map)) return '';
  const id = cleanText(clientId);
  if (id === null) return '';
  const memory = store.byClient.get(id);
  if (!memory) return '';
  const goals = memory.goals.length > 0 ? memory.goals.map((item) => '- ' + item).join('\n') : '(none)';
  const themes = memory.unresolvedThemes.length > 0 ? memory.unresolvedThemes.map((item) => '- ' + item).join('\n') : '(none)';
  const sessionLabel = memory.sessionId === null ? '(none)' : memory.sessionId;
  return [
    '[medContextMemory:Mu]',
    'clientId: ' + memory.clientId,
    'sessionId: ' + sessionLabel,
    'realizedTurnCount: ' + memory.turnCount,
    'summary: ' + memory.summary,
    'clientState: ' + memory.clientState,
    'goals:',
    goals,
    'unresolvedThemes:',
    themes,
    '[/medContextMemory:Mu]'
  ].join('\n');
}

export function apply(ctx, config = {}) {
  const store = createMemoryStore();
  const order = typeof config?.order === 'number' ? config.order : 60;
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Session-boundary memory update: store per-client Mu from the realized session turns plus summary, client state, goals, and unresolved themes.',
    parameters: {
      type: 'object',
      properties: {
        clientId: { type: 'string' },
        sessionId: { type: 'string' },
        turns: { type: 'array' },
        memory: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            clientState: { type: 'string' },
            goals: { type: 'array', items: { type: 'string' } },
            unresolvedThemes: { type: 'array', items: { type: 'string' } }
          },
          required: ['summary', 'clientState', 'goals', 'unresolvedThemes']
        }
      },
      required: ['clientId', 'turns', 'memory']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => writeSessionMemory(store, args)
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: (assembleCtx) => {
      const clientId = resolveClientId(store, assembleCtx);
      if (clientId === null) return '';
      return buildMemoryPrompt(store, clientId);
    }
  });
}