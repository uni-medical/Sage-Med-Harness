// LOCKED: false
export const name = 'session-record-cache-control';
export const inject = ['systemPrompt', 'tools'];
export const CACHE_TOOL_NAME = 'sessionRecordCacheControl';

export function createCacheState(enabled = true) {
  if (typeof enabled !== 'boolean') throw new Error('cacheEnabled must be a boolean');
  return { enabled, batches: {}, order: [], externalFetchCalls: 0 };
}

function copyState(state) {
  return { enabled: state.enabled, batches: { ...state.batches }, order: state.order.slice(), externalFetchCalls: state.externalFetchCalls };
}

function requireState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state) || typeof state.enabled !== 'boolean' || !state.batches || typeof state.batches !== 'object' || Array.isArray(state.batches) || !Array.isArray(state.order) || typeof state.externalFetchCalls !== 'number') {
    throw new Error('invalid cache state');
  }
}

const FORBIDDEN_BATCH_IDS = new Set(['__proto__', 'constructor', 'prototype']);

function requireBatchId(batchId) {
  if (typeof batchId !== 'string' || batchId.length === 0) throw new Error('batchId must be a non-empty string');
  if (FORBIDDEN_BATCH_IDS.has(batchId)) throw new Error('batchId is reserved');
}

export function setCacheEnabled(state, enabled) {
  requireState(state);
  if (typeof enabled !== 'boolean') throw new Error('cacheEnabled must be a boolean');
  const next = copyState(state);
  next.enabled = enabled;
  return next;
}

export function makeSyntheticBatch(batchId, callNumber) {
  requireBatchId(batchId);
  const n = Number.isFinite(callNumber) && callNumber > 0 ? Math.trunc(callNumber) : 1;
  return { batchId, records: [{ recordId: `${batchId}:synthetic:${n}`, kind: 'synthetic-record', synthetic: true }] };
}

export function handleRecordBatch(state, event) {
  requireState(state);
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('record batch event must be an object');
  requireBatchId(event.batchId);
  if (!Array.isArray(event.records)) throw new Error('records must be an array');
  const next = copyState(state);
  if (!next.enabled) return { state: next, cached: false, batch: null };
  const batch = { batchId: event.batchId, records: event.records.slice() };
  next.batches[event.batchId] = batch;
  if (!next.order.includes(event.batchId)) next.order.push(event.batchId);
  return { state: next, cached: true, batch };
}

export function handleRecordNeed(state, event) {
  requireState(state);
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('record need event must be an object');
  requireBatchId(event.batchId);
  const batchId = event.batchId;
  const next = copyState(state);
  if (next.enabled && Object.hasOwn(next.batches, batchId)) {
    return { state: next, hit: true, injected: true, calledExternal: false, cached: false, batch: next.batches[batchId] };
  }
  next.externalFetchCalls += 1;
  const retrieved = makeSyntheticBatch(batchId, next.externalFetchCalls);
  let cached = false;
  if (next.enabled) {
    next.batches[batchId] = { batchId, records: retrieved.records.slice() };
    if (!next.order.includes(batchId)) next.order.push(batchId);
    cached = true;
  }
  return { state: next, hit: false, injected: false, calledExternal: true, cached, batch: retrieved };
}

export function buildCachePrompt(state) {
  requireState(state);
  if (!state.enabled) return '';
  const ids = state.order.filter((batchId) => Object.hasOwn(state.batches, batchId));
  if (ids.length === 0) return '';
  const lines = ['[sessionRecordCacheControl] Cached synthetic record batches for this session:'];
  for (const batchId of ids) {
    const batch = state.batches[batchId];
    const items = batch.records.map((record) => {
      const text = JSON.stringify(record);
      return text === undefined ? String(record) : text;
    }).join(', ');
    lines.push(`- ${batch.batchId}: ${items}`);
  }
  return lines.join('\n');
}

export function resolveSessionId(source) {
  if (!source || typeof source !== 'object') return 'default';
  const candidates = [source.sessionId, source.session, source.session?.id, source.session?.sessionId, source.agent?.session, source.agent?.session?.id, source.agent?.sessionId, source.exec?.agent?.session?.id, source.exec?.agent?.sessionId, source.assembly?.sessionId, source.context?.sessionId, source.request?.sessionId];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return 'default';
}

export function apply(ctx, config = {}) {
  const initialEnabled = config?.cacheEnabled ?? true;
  if (typeof initialEnabled !== 'boolean') throw new Error('session-record-cache-control: config.cacheEnabled must be a boolean');
  const sessions = new Map();
  function getOrCreate(sessionKey) {
    let state = sessions.get(sessionKey);
    if (!state) { state = createCacheState(initialEnabled); sessions.set(sessionKey, state); }
    return state;
  }
  ctx.effect(() => () => { sessions.clear(); });
  ctx.systemPrompt.section({
    name: 'session-record-cache-control-cache',
    order: 700,
    text: (assembleCtx) => {
      const sessionKey = resolveSessionId(assembleCtx);
      const state = sessions.get(sessionKey);
      return state ? buildCachePrompt(state) : '';
    },
  });
  ctx.tools.register({
    name: CACHE_TOOL_NAME,
    description: 'Session-local synthetic record cache control. set-switch toggles the session cache switch; store-batch consumes a synthetic record-batch event; need-records reuses a cached batch without calling the synthetic retrieval stub when enabled, otherwise calls the stub once; inspect reads state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set-switch', 'store-batch', 'need-records', 'inspect'] },
        batchId: { type: 'string' },
        records: { type: 'array', items: { type: 'object' } },
        cacheEnabled: { type: 'boolean' },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('args must be an object');
      const action = args.action;
      const sessionKey = resolveSessionId(exec);
      let state = getOrCreate(sessionKey);
      if (action === 'set-switch') {
        if (typeof args.cacheEnabled !== 'boolean') throw new Error('cacheEnabled boolean is required for set-switch');
        state = setCacheEnabled(state, args.cacheEnabled);
        sessions.set(sessionKey, state);
        return { ok: true, action, sessionKey, cacheEnabled: state.enabled, cached: false, hit: false, injected: false, calledExternal: false, batch: null, externalFetchCalls: state.externalFetchCalls, cachedBatchIds: state.order.slice() };
      }
      if (action === 'store-batch') {
        if (typeof args.batchId !== 'string' || args.batchId.length === 0) throw new Error('batchId is required for store-batch');
        if (!Array.isArray(args.records)) throw new Error('records array is required for store-batch');
        const result = handleRecordBatch(state, { batchId: args.batchId, records: args.records });
        sessions.set(sessionKey, result.state);
        return { ok: true, action, sessionKey, cacheEnabled: result.state.enabled, cached: result.cached, hit: false, injected: false, calledExternal: false, batch: result.batch, externalFetchCalls: result.state.externalFetchCalls, cachedBatchIds: result.state.order.slice() };
      }
      if (action === 'need-records') {
        if (typeof args.batchId !== 'string' || args.batchId.length === 0) throw new Error('batchId is required for need-records');
        const result = handleRecordNeed(state, { batchId: args.batchId });
        sessions.set(sessionKey, result.state);
        return { ok: true, action, sessionKey, cacheEnabled: result.state.enabled, cached: result.cached, hit: result.hit, injected: result.injected, calledExternal: result.calledExternal, batch: result.batch, externalFetchCalls: result.state.externalFetchCalls, cachedBatchIds: result.state.order.slice() };
      }
      if (action === 'inspect') {
        return { ok: true, action, sessionKey, cacheEnabled: state.enabled, cached: false, hit: false, injected: false, calledExternal: false, batch: null, externalFetchCalls: state.externalFetchCalls, cachedBatchIds: state.order.slice() };
      }
      throw new Error(`unknown action: ${String(action)}`);
    },
  });
}