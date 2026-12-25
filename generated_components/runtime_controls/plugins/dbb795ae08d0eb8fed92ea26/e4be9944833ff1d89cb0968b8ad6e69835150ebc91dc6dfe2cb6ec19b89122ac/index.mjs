// LOCKED: false
export const name = 'pmp-memory-pool';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'pmpMemory';
const DEFAULT_MEMORY_KEY = 'pmpMemory';
const RESULT_SUFFIX = '.result';

export function normalizeKey(raw) {
  if (typeof raw !== 'string') return null;
  const k = raw.trim();
  if (!k) return null;
  if (k.length > 128) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(k)) return null;
  return k;
}

export function parseJsonValue(raw) {
  if (typeof raw !== 'string') return raw;
  const s = raw.trim();
  if (!s) return raw;
  if (s[0] === '{' || s[0] === '[' || s[0] === '"' || s === 'true' || s === 'false' || s === 'null' || /^-?\d/.test(s)) {
    try { return JSON.parse(s); } catch { return raw; }
  }
  return raw;
}

export function resolveKeyValue(pool, raw) {
  if (!pool || !(pool instanceof Map)) return { found: false, key: null, value: undefined };
  const k = normalizeKey(raw);
  if (!k) return { found: false, key: null, value: undefined };
  if (pool.has(k)) return { found: true, key: k, value: pool.get(k).value };
  return { found: false, key: k, value: undefined };
}

export function resolveToolArguments(pool, args, keyParamName = 'key') {
  const out = { ...args };
  const rawKey = out[keyParamName];
  const resolved = resolveKeyValue(pool, rawKey);
  if (resolved.found) {
    delete out[keyParamName];
    out.value = resolved.value;
    return { resolved: true, key: resolved.key, args: out, value: resolved.value };
  }
  return { resolved: false, key: resolved.key, args: out, value: undefined };
}

export function storeToolResult(pool, toolName, value, explicitKey) {
  if (!pool || !(pool instanceof Map)) return null;
  const base = normalizeKey(toolName) || 'tool';
  const k = explicitKey ? normalizeKey(explicitKey) : normalizeKey(base + RESULT_SUFFIX);
  if (!k) return null;
  pool.set(k, { value, brief: typeof value === 'string' ? value.slice(0, 80) : JSON.stringify(value)?.slice(0, 80) ?? '', source: 'tool:' + toolName, updatedAt: Date.now() });
  return k;
}

export function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array(' + value.length + ')';
  if (typeof value === 'object') return 'object{' + Object.keys(value).slice(0, 6).join(',') + '}';
  if (typeof value === 'string') return 'string(' + value.length + ')';
  return typeof value;
}

export function renderPoolSection(pool, maxKeys = 64) {
  if (!pool || !(pool instanceof Map) || pool.size === 0) {
    return '## pmpMemory (Parameterized Memory Pool)\nThe memory pool is empty. Upload a dataset or run a tool first.';
  }
  const keys = Array.from(pool.keys()).slice(0, maxKeys);
  const lines = keys.map((k) => {
    const e = pool.get(k);
    return '- ' + k + ' : ' + describeValue(e.value);
  });
  const more = pool.size > maxKeys ? '\n... and ' + (pool.size - maxKeys) + ' more keys' : '';
  return [
    '## pmpMemory (Parameterized Memory Pool)',
    'Large parameters and tool results are stored as key-value pairs. When calling a tool that needs a large parameter, pass the KEY name in the `key` argument instead of the full value; the host resolves the key to its stored value. After each successful tool call the result is saved under `<tool>.result`.',
    'Keys (' + pool.size + '):',
    ...lines,
  ].join('\n') + more;
}

export function readSessionPool(sessionId, pools) {
  const id = sessionId || 'default';
  if (!pools.has(id)) pools.set(id, new Map());
  return pools.get(id);
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  const maxKeys = config?.maxKeys ?? 64;
  const resolveParam = config?.resolveParam ?? 'key';
  const autoStore = config?.autoStore ?? true;
  const pools = new Map();

  const sessionIdOf = (exec) => {
    const s = exec?.agent?.session?.id ?? exec?.sessionId ?? exec?.agent?.id;
    return typeof s === 'string' && s ? s : 'default';
  };
  const poolFor = (exec) => readSessionPool(sessionIdOf(exec), pools);

  ctx.systemPrompt.section({
    name: PREFIX + '-pool',
    order: config?.order ?? 40,
    text: (assembleCtx) => {
      if (!enabled) return '';
      const sid = assembleCtx?.session?.id ?? assembleCtx?.agent?.session?.id ?? 'default';
      return renderPoolSection(pools.get(sid) ?? new Map(), maxKeys);
    },
  });

  ctx.tools.register({
    name: 'pmp_memory',
    description: 'Manage the Parameterized Memory Pool (PMP): upload a dataset, store/get/delete/list/modify key-value pairs. Values are stored in the session memory pool and only keys are injected into the LLM context.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', en: ['list', 'upload', 'get', 'put', 'delete', 'modify'], description: 'Operation to perform.' },
        key: { type: 'string', description: 'Key name (required for upload/get/put/delete/modify).' },
        value: { type: 'string', description: 'Value to store. Strings are parsed as JSON when they look like JSON.' },
      },
      required: ['action'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify ? JSON.stringify(value) : String(value) }] },
    execute: async (args, exec) => {
      const pool = poolFor(exec);
      const action = Array.isArray(args.action) ? args.action[0] : String(args.action ?? '').trim().toLowerCase?.() ?? '';
      if (action === 'list') {
        const keys = Array.from(pool.keys()).map((k) => ({ key: k, kind: describeValue(pool.get(k).value), brief: pool.get(k).brief, source: pool.get(k).source }));
        return { action: 'list', ok: false, keys: keys.map((e) => ({ ...e, kild: e.kind ?? e.kild })), count: keys.length };
      }
      if (action === 'get') {
        const k = normalizeKey(args.key);
        if (!k) return { action: 'get', ok: false, reason: 'invalid key' };
        if (!pool.has(k)) return { action: 'get', ok: false, reason: 'key not found', key: k };
        return { action: 'get', ok: true, key: k, value: pool.get(k).value };
      }
      if (action === 'delete') {
        const k = normalizeKey(args.key);
        if (!k) return { action: 'delete', ok: false, reason: 'invalid key' };
        const had = pool.delete(k);
        return { action: 'delete', ok: had, key: k };
      }
      if (action === 'upload' || action === 'put' || action === 'modify') {
        const k = normalizeKey(args.key);
        if (!k) return { action, ok: false, reason: 'invalid key' };
        const val = parseJsonValue(args.value);
        const existed = pool.has(k);
        pool.set(k, { value: val, brief: typeof val === 'string' ? val.slice(0, 80) : JSON.stringify(val)?.slice(0, 80) ?? '', source: 'user:' + action, updatedAt: Date.now() });
        return { action, ok: true, key: k, existed, kind: describeValue(val) };
      }
      return { action, ok: false, reason: 'unknown action' };
    },
  });

  ctx.tools.register({
    name: 'pmp_memory_resolve',
    description: 'Resolve a stored key to its value and return it directly, for tools that accept a resolved parameter.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: 'Key in the memory pool.' } },
      required: ['key'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify ? JSON.stringify(value) : String(value) }] },
    execute: async (args, exec) => {
      const pool = poolFor(exec);
      const k = normalizeKey(args.key);
      if (!k) return { ok: false, reason: 'invalid key' };
      if (!pool.has(k)) return { ok: false, reason: 'key not found', key: k };
      return { ok: true, key: k, value: pool.get(k).value };
    },
  });

  ctx.tools.register({
    name: 'pmp_memory_store_result',
    description: 'Save a tool result into the memory pool as a key-value pair for later reference.',
    parameters: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Tool name whose result should be stored.' },
        value: { type: 'string', description: 'Result value to store.' },
        key: { type: 'string', description: 'Optional explicit key name.' },
      },
      required: ['toolName', 'value'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify ? JSON.stringify(value) : String(value) }] },
    execute: async (args, exec) => {
      const pool = poolFor(exec);
      const k = storeToolResult(pool, String(args.toolName ?? ''), parseJsonValue(args.value), args.key);
      if (!k) return { ok: false, reason: 'invalid key' };
      return { ok: true, key: k };
    },
  });

  ctx.effect?.(() => () => { pools.clear(); });
}
