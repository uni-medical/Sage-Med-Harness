// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractQueryString,
  callIdentityOf,
  evaluateDuplicateQuery,
  createSessionQueryStore,
} from './index.mjs';

test('positive', () => {
  const history = new Set();
  const first = evaluateDuplicateQuery(history, 'retrieve-records', { query: 'same query' });
  assert.equal(first.blocked, false);
  assert.equal(first.recorded, true);
  assert.equal(first.notice, null);
  const second = evaluateDuplicateQuery(history, 'retrieve-records', { query: 'same query' });
  assert.equal(second.blocked, true);
  assert.equal(second.recorded, false);
  assert.ok(second.notice.includes('medDuplicateQueryBlock'));
  assert.equal(history.size, 1);
});

test('negative', () => {
  const history = new Set();
  const first = evaluateDuplicateQuery(history, 'retrieve-records', { query: 'query one' });
  const differentQuery = evaluateDuplicateQuery(history, 'retrieve-records', { query: 'query two' });
  const differentTool = evaluateDuplicateQuery(history, 'search-labs', { query: 'query one' });
  assert.equal(first.blocked, false);
  assert.equal(differentQuery.blocked, false);
  assert.equal(differentTool.blocked, false);
  assert.equal(first.notice, null);
  assert.equal(differentQuery.notice, null);
  assert.equal(differentTool.notice, null);
});

test('argument extraction and non-query calls', () => {
  assert.equal(extractQueryString('{"query":"abc"}'), 'abc');
  assert.equal(extractQueryString(''), null);
  assert.equal(extractQueryString({ query: 'abc' }), 'abc');
  assert.equal(extractQueryString({ query: 7 }), null);
  assert.equal(extractQueryString({ q: 'abc' }), null);
  assert.throws(() => extractQueryString('not-json'));
  assert.equal(callIdentityOf('t', { query: '' }), '["t",""]');
  assert.equal(callIdentityOf('', { query: 'abc' }), null);
  const history = new Set();
  const noQuery = evaluateDuplicateQuery(history, 'read-file', { path: 'x' });
  assert.equal(noQuery.blocked, false);
  assert.equal(noQuery.recorded, false);
  assert.equal(history.size, 0);
});

test('session separation and clearing', () => {
  const store = createSessionQueryStore(2);
  const execA = { agent: { session: { id: 'session-a' } } };
  const execB = { agent: { session: { id: 'session-b' } } };
  const aFirst = evaluateDuplicateQuery(store.historyForExec(execA), 'retrieve-records', { query: 'shared' });
  const bFirst = evaluateDuplicateQuery(store.historyForExec(execB), 'retrieve-records', { query: 'shared' });
  const defaultFirst = evaluateDuplicateQuery(store.historyForExec({}), 'retrieve-records', { query: 'shared' });
  assert.equal(aFirst.blocked, false);
  assert.equal(bFirst.blocked, false);
  assert.equal(defaultFirst.blocked, false);
  const aSecond = evaluateDuplicateQuery(store.historyForExec(execA), 'retrieve-records', { query: 'shared' });
  assert.equal(aSecond.blocked, true);
  store.clear();
  const aAfterClear = evaluateDuplicateQuery(store.historyForExec(execA), 'retrieve-records', { query: 'shared' });
  assert.equal(aAfterClear.blocked, false);
});

test('invalid call history is rejected', () => {
  assert.throws(() => evaluateDuplicateQuery(null, 'retrieve-records', { query: 'q' }));
});

function toolNameOf(def) {
  if (typeof def === 'string') return def;
  if (def && typeof def.name === 'string' && def.name.length > 0) return def.name;
  if (def && def.tool && typeof def.tool.name === 'string' && def.tool.name.length > 0) return def.tool.name;
  if (def && def.definition && typeof def.definition.name === 'string' && def.definition.name.length > 0) {
    return def.definition.name;
  }
  return null;
}

function toolParametersOf(def) {
  if (!def || typeof def !== 'object') return null;
  let candidate = def.parameters;
  if (candidate === undefined) candidate = def.inputSchema;
  if (candidate === undefined) candidate = def.parameterSchema;
  if (candidate === undefined) candidate = def.schema;
  if (candidate === undefined && def.tool && typeof def.tool === 'object') {
    candidate = def.tool.parameters;
    if (candidate === undefined) candidate = def.tool.inputSchema;
  }
  if (candidate === undefined && def.definition && typeof def.definition === 'object') {
    candidate = def.definition.parameters;
    if (candidate === undefined) candidate = def.definition.inputSchema;
  }
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return candidate;
}

function definitionListOf(defs) {
  if (Array.isArray(defs)) return defs;
  if (defs && typeof defs === 'object') {
    if (Array.isArray(defs.tools)) return defs.tools;
    if (Array.isArray(defs.definitions)) return defs.definitions;
    const names = Object.keys(defs);
    if (names.length > 0) return names.map(key => defs[key]);
  }
  return [];
}

function pickQueryProbeTool(defs) {
  const tools = definitionListOf(defs);
  if (tools.length === 0) return null;
  const danger = /(?:shell|bash|exec|terminal|write|edit|delete|remove|upload|send|email|mail|fetch|http|install|kill|deploy|commit|patch|web|network|download|request|api|browse|crawl)/i;
  const preferred = /(?:echo|ping|no[-_]?op|probe|test)/i;
  const queryHint = /(?:query|search|retriev|lookup|find|read|list|skill|echo|ping|test)/i;
  let best = null;
  for (const def of tools) {
    const toolName = toolNameOf(def);
    if (!toolName || danger.test(toolName)) continue;
    const parameters = toolParametersOf(def);
    let rawProperties = parameters ? parameters.properties : null;
    if (typeof rawProperties === 'string') {
      try { rawProperties = JSON.parse(rawProperties); } catch { rawProperties = null; }
    }
    let properties = rawProperties && typeof rawProperties === 'object' ? rawProperties : null;
    if (!properties && parameters && Object.keys(parameters).includes('query')) properties = parameters;
    const required = parameters && Array.isArray(parameters.required) ? parameters.required : [];
    if (required.some(field => field !== 'query')) continue;
    let score = -1;
    const hasQuery = !!properties && Object.keys(properties).includes('query');
    if (hasQuery) {
      let querySchema = properties.query;
      if (typeof querySchema === 'string') {
        try { querySchema = JSON.parse(querySchema); } catch { querySchema = null; }
      }
      const queryType = querySchema && typeof querySchema === 'object' ? querySchema.type : undefined;
      const typeList = Array.isArray(queryType) ? queryType : [queryType];
      const acceptsString = queryType === undefined || typeList.includes('string');
      if (acceptsString) score = 100;
    }
    if (score < 0) continue;
    if (preferred.test(toolName)) score += 20;
    if (queryHint.test(toolName)) score += 10;
    if (!best || score > best.score) best = { name: toolName, score };
  }
  return best ? best.name : null;
}

function runtimeUniqueId() {
  if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `med-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function errorTextOf(item) {
  const error = item && item.error;
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  if (error !== undefined) {
    try { return JSON.stringify(error); } catch { return String(error); }
  }
  return '';
}

function isDuplicateBlocked(item) {
  if (!item || item.isError !== true) return false;
  return errorTextOf(item).includes('medDuplicateQueryBlock');
}

async function executeProbeCall(ctx, assert, toolName, callId, input) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch did not return results');
  const hit = batch.results.find(item => item.callId === callId);
  assert.ok(hit, 'tool batch did not return the requested call');
  return hit.result;
}

export async function runtimeCheck(ctx, assert) {
  const defs = await ctx.tools.definitions();
  const base = runtimeUniqueId();
  let toolName = pickQueryProbeTool(defs);
  let disposeProbeTool = null;
  if (!toolName && ctx.tools && typeof ctx.tools.register === 'function') {
    toolName = `medDuplicateQueryBlockProbe-${base}`;
    const registered = await ctx.tools.register({
      name: toolName,
      description: 'Temporary local probe tool for duplicate-query verification.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async args => ({ query: args.query }),
    });
    if (typeof registered === 'function') disposeProbeTool = registered;
  }
  assert.ok(toolName, 'no safe registered tool with a query parameter was found for the duplicate-query probe');
  const query = `med-dq-${base}`;
  const idFirst = `${base}-first`;
  const idDuplicate = `${base}-duplicate`;
  const idDifferent = `${base}-different`;
  try {
    const first = await executeProbeCall(ctx, assert, toolName, idFirst, { query });
    assert.equal(isDuplicateBlocked(first), false, 'the first probe call was blocked as a duplicate: ' + errorTextOf(first));
    assert.equal(first.isError, false, first.error && first.error.message);
    const duplicate = await executeProbeCall(ctx, assert, toolName, idDuplicate, { query });
    assert.equal(duplicate.isError, true, 'the duplicate probe call was not rejected');
    assert.ok(errorTextOf(duplicate).includes('medDuplicateQueryBlock'),
      'duplicate rejection notice missing: ' + errorTextOf(duplicate));
    const different = await executeProbeCall(ctx, assert, toolName, idDifferent, { query: `${query}-other` });
    assert.equal(isDuplicateBlocked(different), false, 'a call with a different query was unexpectedly blocked');
    assert.equal(different.isError, false, different.error && different.error.message);
  } finally {
    if (typeof disposeProbeTool === 'function') disposeProbeTool();
  }
}
