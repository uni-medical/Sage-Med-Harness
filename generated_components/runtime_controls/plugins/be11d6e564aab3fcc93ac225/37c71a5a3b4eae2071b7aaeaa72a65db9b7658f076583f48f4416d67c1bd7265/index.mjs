// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt', 'tools'];
export function createState() {
  return { entries: [] };
}
export function normalizeTools(tools) {
  const result = [];
  if (!Array.isArray(tools)) return result;
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const toolName = typeof tool.name === 'string' ? tool.name : '';
    if (toolName.length === 0) continue;
    const description = typeof tool.description === 'string' ? tool.description : '';
    result.push({ name: toolName, description });
  }
  return result;
}
export function normalizeStacks(stacks) {
  const result = [];
  if (!Array.isArray(stacks)) return result;
  for (const stack of stacks) {
    if (!stack || typeof stack !== 'object') continue;
    const stackName = typeof stack.name === 'string' && stack.name.length > 0 ? stack.name : 'stack';
    const tools = Array.isArray(stack.tools) ? normalizeTools(stack.tools) : [];
    result.push({ name: stackName, tools });
  }
  return result;
}
export function flattenStackTools(stacks) {
  const result = [];
  const normalized = normalizeStacks(stacks);
  for (const stack of normalized) {
    for (const tool of stack.tools) {
      result.push({ name: tool.name, description: tool.description, stack: stack.name });
    }
  }
  return result;
}
export function normalizeDisplayedFile(value) {
  if (typeof value === 'string') return value.trim().length > 0 ? value.trim() : null;
  if (!value || typeof value !== 'object') return null;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const fileName = typeof value.name === 'string' ? value.name.trim() : '';
  const filePath = typeof value.path === 'string' ? value.path.trim() : '';
  const parts = [];
  if (id.length > 0) parts.push(id === fileName || id === filePath ? id : 'id=' + id);
  if (fileName.length > 0 && fileName !== id) parts.push('name=' + fileName);
  if (filePath.length > 0 && filePath !== id && filePath !== fileName) parts.push('path=' + filePath);
  return parts.length > 0 ? parts.join(' ') : null;
}
export function formatToolResult(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch (err) {
    return String(value);
  }
}
export function appendWorkspaceRequest(state, input) {
  const base = state && Array.isArray(state.entries) ? state : createState();
  if (!input || typeof input !== 'object') return { ok: false, error: 'missing request input', state: base };
  if (typeof input.request !== 'string' || input.request.trim().length === 0) return { ok: false, error: 'missing request', state: base };
  const rawFile = input.displayedFile !== undefined ? input.displayedFile : input.file;
  const file = normalizeDisplayedFile(rawFile);
  const entry = { kind: 'user', text: input.request };
  if (file !== null) entry.file = file;
  return { ok: true, state: { entries: base.entries.concat([entry]) } };
}
export function appendToolResult(state, input) {
  const base = state && Array.isArray(state.entries) ? state : createState();
  if (!input || typeof input !== 'object') return { ok: false, error: 'missing tool result input', state: base };
  if (typeof input.tool !== 'string' || input.tool.trim().length === 0) return { ok: false, error: 'missing tool name', state: base };
  if (!('result' in input)) return { ok: false, error: 'missing tool result', state: base };
  const entry = { kind: 'tool', tool: input.tool, text: formatToolResult(input.result) };
  return { ok: true, state: { entries: base.entries.concat([entry]) } };
}
export function renderContext(state, tools) {
  const entries = state && Array.isArray(state.entries) ? state.entries : [];
  const toolList = Array.isArray(tools) ? tools : [];
  if (entries.length === 0 && toolList.length === 0) return '';
  const lines = ['[medContextMemory]'];
  if (entries.length > 0) {
    lines.push('Conversation context:');
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.kind === 'user') {
        lines.push('User: ' + String(entry.text ?? ''));
        if (typeof entry.file === 'string' && entry.file.length > 0) lines.push('Currently displayed file: ' + entry.file);
      } else if (entry.kind === 'tool') {
        lines.push('Tool result (' + String(entry.tool ?? '') + '): ' + String(entry.text ?? ''));
      }
    }
  }
  if (toolList.length > 0) {
    lines.push('Tools currently exposed by installed stacks:');
    for (const tool of toolList) {
      if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') continue;
      const description = typeof tool.description === 'string' && tool.description.length > 0 ? ': ' + tool.description : '';
      lines.push('- ' + tool.name + description);
    }
  }
  return lines.join('\n');
}
export function resolveSessionKey(value) {
  if (typeof value === 'string') return value.length > 0 ? value : 'default';
  if (value && typeof value === 'object') {
    if (typeof value.sessionId === 'string' && value.sessionId.length > 0) return value.sessionId;
    if (typeof value.session === 'string' && value.session.length > 0) return value.session;
    if (value.session && typeof value.session === 'object' && typeof value.session.id === 'string' && value.session.id.length > 0) return value.session.id;
    if (value.agent && typeof value.agent === 'object' && value.agent.session && typeof value.agent.session.id === 'string' && value.agent.session.id.length > 0) return value.agent.session.id;
    if (value.kind === 'session' && typeof value.id === 'string' && value.id.length > 0) return value.id;
  }
  return 'default';
}
function readHostTools(ctx, assembleCtx) {
  const agent = assembleCtx && typeof assembleCtx === 'object' ? assembleCtx.agent : undefined;
  try {
    const defs = ctx.tools.definitions(agent);
    if (Array.isArray(defs)) return normalizeTools(defs);
  } catch (err) {}
  try {
    const defs = ctx.tools.definitions();
    if (Array.isArray(defs)) return normalizeTools(defs);
  } catch (err) {}
  return [];
}
export function apply(ctx, config = {}) {
  const sessions = new Map();
  let installedStacks = [];
  ctx.provide('medContextMemory', {
    recordWorkspaceRequest(sessionId, input) {
      const key = resolveSessionKey(sessionId);
      const current = sessions.get(key) ?? createState();
      const result = appendWorkspaceRequest(current, input);
      if (!result.ok) return { ok: false, error: result.error };
      sessions.set(key, result.state);
      return { ok: true };
    },
    recordToolResult(sessionId, input) {
      const key = resolveSessionKey(sessionId);
      const current = sessions.get(key) ?? createState();
      const result = appendToolResult(current, input);
      if (!result.ok) return { ok: false, error: result.error };
      sessions.set(key, result.state);
      return { ok: true };
    },
    setInstalledStacks(stacks) {
      if (!Array.isArray(stacks)) return { ok: false, error: 'stacks must be an array' };
      installedStacks = normalizeStacks(stacks);
      return { ok: true };
    },
    resetSession(sessionId) {
      sessions.delete(resolveSessionKey(sessionId));
      return { ok: true };
    }
  });
  ctx.systemPrompt.section({
    name: 'medContextMemory-context',
    order: 700,
    text: (assembleCtx) => {
      const key = resolveSessionKey(assembleCtx);
      const state = sessions.get(key) ?? createState();
      let tools = flattenStackTools(installedStacks);
      if (tools.length === 0) tools = readHostTools(ctx, assembleCtx);
      return renderContext(state, tools);
    }
  });
  ctx.effect(() => () => {
    sessions.clear();
    installedStacks = [];
  });
  return;
}