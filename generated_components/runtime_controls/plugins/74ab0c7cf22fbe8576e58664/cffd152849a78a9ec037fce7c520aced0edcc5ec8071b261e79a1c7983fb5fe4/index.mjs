// LOCKED: false
export const name = 'session-state-restore-control';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'sessionStateRestoreControl';
export const SECTION_NAME = 'sessionStateRestore-prompt';
export const DEFAULT_SESSION_KEY = 'default';
export function resolveSessionKey(source) {
  if (typeof source === 'string') return source.trim() || DEFAULT_SESSION_KEY;
  if (!source || typeof source !== 'object') return DEFAULT_SESSION_KEY;
  const candidates = [source.sessionId, source.session?.id, source.agent?.session?.id, source.agent?.sessionId, source.context?.sessionId, source.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return DEFAULT_SESSION_KEY;
}
export function createSessionState(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
  return { enabled, exchanges: [], pending: null };
}
export function isRestoreEnabled(record, initialEnabled) {
  if (typeof initialEnabled !== 'boolean') throw new Error('initialEnabled must be boolean');
  return record && typeof record.enabled === 'boolean' ? record.enabled : initialEnabled;
}
export function appendExchange(record, initialEnabled, exchange) {
  if (typeof initialEnabled !== 'boolean') throw new Error('initialEnabled must be boolean');
  if (!exchange || typeof exchange !== 'object' || Array.isArray(exchange)) throw new Error('exchange must be an object');
  const id = typeof exchange.id === 'string' ? exchange.id.trim() : '';
  const text = typeof exchange.text === 'string' ? exchange.text : '';
  if (!id || /^[^{}\s]+$/.test(id) === false) throw new Error('exchange.id must be a non-empty token without spaces or braces');
  if (!text.trim()) throw new Error('exchange.text must be a non-empty string');
  const normalized = { id, text };
  if (exchange.role !== undefined) {
    if (typeof exchange.role !== 'string') throw new Error('exchange.role must be a string');
    normalized.role = exchange.role;
  }
  if (!isRestoreEnabled(record, initialEnabled)) {
    return { record, result: { saved: false, reason: 'restore-disabled' } };
  }
  const base = record ?? createSessionState(initialEnabled);
  const exchanges = Array.isArray(base.exchanges) ? [...base.exchanges, normalized] : [normalized];
  const next = { ...base, exchanges, pending: null };
  return { record: next, result: { saved: true, exchange: normalized, exchangeCount: exchanges.length } };
}
export function setRestoreEnabled(record, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('restoreEnabled must be boolean');
  const base = record ?? createSessionState(enabled);
  const exchanges = Array.isArray(base.exchanges) ? [...base.exchanges] : [];
  return { ...base, enabled, exchanges, pending: null };
}
export function resolveReferents(exchanges, query) {
  if (!Array.isArray(exchanges)) throw new Error('exchanges must be an array');
  if (typeof query !== 'string') throw new Error('query must be a string');
  let resolvedCount = 0;
  const unresolved = [];
  const resolvedQuery = query.replace(/\{\{ref:([^{}]+)\}\}/g, (token, rawId) => {
    const id = rawId.trim();
    const matches = exchanges.filter((item) => item && item.id === id);
    if (matches.length === 1) {
      resolvedCount += 1;
      return matches[0].text;
    }
    unresolved.push(id);
    return token;
  });
  return { resolvedQuery, resolvedCount, unresolved };
}
export function followUpRequest(record, initialEnabled, query) {
  if (typeof initialEnabled !== 'boolean') throw new Error('initialEnabled must be boolean');
  if (typeof query !== 'string' || !query.trim()) throw new Error('query must be a non-empty string');
  if (!isRestoreEnabled(record, initialEnabled)) {
    return { record, result: { restored: false, reason: 'restore-disabled', resolved: false, resolvedQuery: query, context: null } };
  }
  if (!record || !Array.isArray(record.exchanges) || record.exchanges.length === 0) {
    return { record, result: { restored: false, reason: 'no-saved-state', resolved: false, resolvedQuery: query, context: null } };
  }
  const { resolvedQuery, resolvedCount, unresolved } = resolveReferents(record.exchanges, query);
  const lines = ['Earlier synthetic exchanges:'];
  for (const item of record.exchanges) lines.push(`[${item.id}] ${item.text}`);
  lines.push(`Resolved follow-up query: ${resolvedQuery}`);
  const context = lines.join('\n');
  const result = { restored: true, resolved: resolvedCount > 0 && unresolved.length === 0, resolvedQuery, context, resolvedCount, unresolved };
  return { record: { ...record, pending: { query, resolvedQuery, context, resolvedCount, unresolved } }, result };
}
export function buildRestorePrompt(record, initialEnabled) {
  if (typeof initialEnabled !== 'boolean') throw new Error('initialEnabled must be boolean');
  if (!record || !isRestoreEnabled(record, initialEnabled)) return '';
  const exchanges = Array.isArray(record.exchanges) ? record.exchanges : [];
  if (exchanges.length === 0) return '';
  const lines = ['[sessionStateRestore] Restored synthetic session state:'];
  for (const item of exchanges) lines.push(`[${item.id}] ${item.text}`);
  if (record.pending && typeof record.pending.resolvedQuery === 'string' && record.pending.resolvedQuery) {
    lines.push(`Resolved follow-up query: ${record.pending.resolvedQuery}`);
  }
  return lines.join('\n');
}
export function apply(ctx, config = {}) {
  const initialEnabled = config?.restoreEnabled ?? true;
  if (typeof initialEnabled !== 'boolean') throw new Error('restoreEnabled must be boolean');
  const store = new Map();
  const keyForTool = (args, exec) => exec?.agent?.session ? resolveSessionKey(exec.agent.session) : resolveSessionKey(args?.sessionId);
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 100,
    text: (assembleCtx) => buildRestorePrompt(store.get(resolveSessionKey(assembleCtx)), initialEnabled),
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: '保存合成会话状态并在后续请求中恢复和解析显式指代；仅处理抽象会话事件，不作临床判断。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['update', 'followup', 'set-enabled', 'clear'] },
        sessionId: { type: 'string' },
        exchange: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            text: { type: 'string' },
            role: { type: 'string' },
          },
          required: ['id', 'text'],
        },
        query: { type: 'string' },
        restoresEnabled: { type: 'boolean' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const key = keyForTool(args, exec);
      if (args.action === 'update') {
        const { record, result } = appendExchange(store.get(key), initialEnabled, args.exchange);
        if (result.saved) store.set(key, record);
        return { ...result, sessionKey: key };
      }
      if (args.action === 'followup') {
        const previous = store.get(key);
        const { record, result } = followUpRequest(previous, initialEnabled, args.query);
        if (record !== previous) {
          if (record) store.set(key, record);
          else store.delete(key);
        }
        return { ...result, sessionKey: key };
      }
      if (args.action === 'set-enabled') {
        const next = setRestoreEnabled(store.get(key), args.restoresEnabled);
        store.set(key, next);
        return { enabled: next.enabled, sessionKey: key };
      }
      if (args.action === 'clear') {
        store.delete(key);
        return { done: true, sessionKey: key };
      }
      throw new Error('unsupported action');
    },
  });
}
