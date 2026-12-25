// LOCKED: false
export const name = 'med-tools-scope-filter';
export const inject = ['systemPrompt', 'tools'];

const defaultKey = 'default';
const toolName = 'medToolsFilter_publish';

export function normalizeList(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return value.length > 0 ? [value] : [];
  if (!Array.isArray(value)) throw new Error('expected an array of strings');
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('expected string items');
    out.push(item);
  }
  return out;
}

function coerceStringArray(value, label) {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.charAt(0) === '[') {
      let parsed;
      try { parsed = JSON.parse(text); } catch (_err) { throw new Error(label + ' must be a JSON string array'); }
      if (!Array.isArray(parsed)) throw new Error(label + ' must be a string array');
      return normalizeList(parsed);
    }
    return normalizeList(value);
  }
  return normalizeList(value);
}

function coerceServerLists(value) {
  let parsed = value;
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value); } catch (_err) { throw new Error('serverLists must be valid JSON'); }
  }
  if (!Array.isArray(parsed)) throw new Error('serverLists must be an array or JSON array string');
  const out = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('each serverLists item must be an object');
    const server = typeof entry.server === 'string' ? entry.server : '';
    let tools = entry.tools;
    if (typeof tools === 'string') {
      try { tools = JSON.parse(tools); } catch (_err) { throw new Error('serverLists item tools must be valid JSON'); }
    }
    if (tools !== null && typeof tools === 'object' && !Array.isArray(tools)) tools = [tools];
    if (!Array.isArray(tools)) throw new Error('serverLists item tools must be an array');
    const safeTools = [];
    for (const tool of tools) {
      if (tool === null || typeof tool !== 'object' || Array.isArray(tool)) throw new Error('tool metadata must be an object');
      safeTools.push(tool);
    }
    out.push({ server, tools: safeTools });
  }
  return out;
}

export function toolAllowed(tool, agent) {
  const grantedRoles = new Set(normalizeList(agent?.roles));
  const grantedScopes = new Set(normalizeList(agent?.scopes));
  for (const role of normalizeList(tool?.roles)) {
    if (!grantedRoles.has(role)) return false;
  }
  for (const scope of normalizeList(tool?.scopes)) {
    if (!grantedScopes.has(scope)) return false;
  }
  return true;
}

export function buildAvailableToolsContext(agent, serverLists, options = {}) {
  const lists = coerceServerLists(serverLists);
  const filterByScope = options?.filterByScope !== false;
  const policy = { roles: normalizeList(agent?.roles), scopes: normalizeList(agent?.scopes) };
  const tools = [];
  for (const serverList of lists) {
    for (const tool of serverList.tools) {
      if (!filterByScope || toolAllowed(tool, policy)) {
        const nameValue = typeof tool.name === 'string' ? tool.name : '';
        const descriptionValue = typeof tool.description === 'string' ? tool.description : '';
        tools.push({ server: serverList.server, name: nameValue, description: descriptionValue });
      }
    }
  }
  const heading = filterByScope
    ? 'Available capabilities (filtered by current roles and scopes):'
    : 'Available capabilities (unfiltered baseline):';
  const text = heading + '\n' + JSON.stringify(tools);
  return { tools, text, filterByScope };
}

function agentKeyFrom(value) {
  if (value === undefined || value === null) return defaultKey;
  if (typeof value === 'string') return value.length > 0 ? value : defaultKey;
  if (typeof value === 'object') {
    const id = value.id ?? value.agentId ?? value.name;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return defaultKey;
}

function assembleAgentKey(assembleCtx) {
  if (assembleCtx?.agent !== undefined && assembleCtx?.agent !== null) return agentKeyFrom(assembleCtx.agent);
  if (typeof assembleCtx?.agentId === 'string' && assembleCtx.agentId.length > 0) return assembleCtx.agentId;
  return defaultKey;
}

function livePolicyValue(assembleCtx, field, fallback) {
  const agent = assembleCtx?.agent;
  if (agent !== undefined && agent !== null && typeof agent === 'object' && Array.isArray(agent[field])) {
    return normalizeList(agent[field]);
  }
  if (assembleCtx !== undefined && assembleCtx !== null && typeof assembleCtx === 'object' && Array.isArray(assembleCtx[field])) {
    return normalizeList(assembleCtx[field]);
  }
  return fallback;
}

export function apply(ctx, config = {}) {
  const filterByScope = config?.filterByScope !== false;
  const contextOrder = config?.contextOrder ?? 50;
  const store = new Map();

  ctx.tools.register({
    name: toolName,
    description: 'Host ingestion point for MCP server tool lists in the availability identification phase. Stores serverLists and optional roles/scopes under agentId (or calling agent), then returns a filtered preview. Use action clear with empty serverLists to remove stored state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['publish', 'clear'], description: 'publish stores received MCP server lists; clear removes stored state.' },
        agentId: { type: 'string', description: 'Agent identity key; defaults to exec.agent.id when available, otherwise default.' },
        roles: { type: 'array', items: { type: 'string' }, description: 'Current agent roles for this task.' },
        scopes: { type: 'array', items: { type: 'string' }, description: 'Current agent scopes for this task.' },
        serverLists: {
          type: 'array',
          description: 'Tool lists returned by connected MCP servers for this availability pass. Send empty array when action is clear.',
          items: {
            type: 'object',
            properties: {
              server: { type: 'string' },
              tools: { type: 'array', items: { type: 'object' } }
            },
            required: ['server', 'tools']
          }
        }
      },
      required: ['serverLists']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action ?? 'publish';
      if (action !== 'publish' && action !== 'clear') throw new Error('unsupported action');
      const explicitKey = typeof args?.agentId === 'string' && args.agentId.length > 0 ? args.agentId : undefined;
      const key = explicitKey ?? agentKeyFrom(exec?.agent);
      if (action === 'clear') {
        const cleared = store.delete(key);
        return { action: 'clear', agentKey: key, cleared };
      }
      const roles = coerceStringArray(args?.roles ?? exec?.agent?.roles, 'roles');
      const scopes = coerceStringArray(args?.scopes ?? exec?.agent?.scopes, 'scopes');
      const serverLists = coerceServerLists(args?.serverLists);
      store.set(key, { serverLists, roles, scopes });
      const built = buildAvailableToolsContext({ roles, scopes }, serverLists, { filterByScope });
      let receivedToolCount = 0;
      for (const item of serverLists) receivedToolCount += item.tools.length;
      return {
        action: 'publish',
        agentKey: key,
        serverCount: serverLists.length,
        receivedToolCount,
        availableToolCount: built.tools.length,
        contextText: built.text
      };
    }
  });

  ctx.systemPrompt.context({
    name: 'medToolsFilter_availableTools',
    order: contextOrder,
    text: (assembleCtx) => {
      const key = assembleAgentKey(assembleCtx);
      const entry = store.get(key);
      if (!entry) return '';
      const roles = livePolicyValue(assembleCtx, 'roles', entry.roles);
      const scopes = livePolicyValue(assembleCtx, 'scopes', entry.scopes);
      return buildAvailableToolsContext({ roles, scopes }, entry.serverLists, { filterByScope }).text;
    }
  });
}
