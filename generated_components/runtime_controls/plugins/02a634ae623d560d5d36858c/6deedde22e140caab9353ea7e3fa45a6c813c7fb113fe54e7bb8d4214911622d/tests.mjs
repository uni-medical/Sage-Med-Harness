// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideCacheRoute,
  makeCacheKey,
  resolveCacheEnabled,
  routeWithCache,
  validateRouteInput
} from './index.mjs';

function dependencyDouble(calls) {
  return async (toolName, args) => {
    calls.push({ toolName, args });
    if (toolName === 'mappingTool') {
      return { ok: true, value: { ontologyCode: 'M:' + args.conceptKey + '|' + args.ontologyTarget } };
    }
    if (toolName === 'categorizerTool') {
      return { ok: true, value: { labels: ['C:' + args.mapping.ontologyCode] } };
    }
    return { ok: false, error: 'unknown tool: ' + toolName };
  };
}

test('positive', async () => {
  const store = new Map();
  const calls = [];
  const base = {
    cache: store,
    conceptKey: 'abstract-positive-1',
    ontologyTarget: 'onto:A',
    mappingTool: 'mappingTool',
    categorizerTool: 'categorizerTool',
    executeTool: dependencyDouble(calls)
  };
  const first = await routeWithCache({ ...base, cacheEnabled: true });
  assert.equal(first.status, 'ok');
  assert.equal(first.cacheEnabled, true);
  assert.equal(first.cacheHit, false);
  assert.equal(first.bypassed, false);
  assert.equal(first.cacheWritten, true);
  assert.equal(first.cacheKey === '[' + first.conceptKey + ']', false);
  assert.deepEqual(first.mapping, { ontologyCode: 'M:abstract-positive-1|onto:A' });
  assert.deepEqual(first.categorization, { labels: ['C:M:abstract-positive-1|onto:A'] });
  assert.equal(store.size, 1);
  assert.deepEqual(calls.map((entry) => entry.toolName), ['mappingTool', 'categorizerTool']);
  assert.deepEqual(calls[1].args.mapping, { ontologyCode: 'M:abstract-positive-1|onto:A' });

  const second = await routeWithCache({ ...base, cacheEnabled: true });
  assert.equal(second.status, 'ok');
  assert.equal(second.cacheHit, true);
  assert.equal(second.bypassed, true);
  assert.equal(second.cacheWritten, false);
  assert.equal(second.cacheKey, first.cacheKey);
  assert.deepEqual(second.mapping, first.mapping);
  assert.deepEqual(second.categorization, first.categorization);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((entry) => entry.toolName), ['mappingTool', 'categorizerTool']);
});

test('negative', async () => {
  const store = new Map();
  const ops = { has: 0, get: 0, set: 0 };
  const cache = {
    has(key) { ops.has += 1; return store.has(key); },
    get(key) { ops.get += 1; return store.get(key); },
    set(key, value) { ops.set += 1; store.set(key, value); }
  };
  const calls = [];
  const base = {
    cache,
    conceptKey: 'abstract-negative-1',
    ontologyTarget: 'onto:N',
    mappingTool: 'mappingTool',
    categorizerTool: 'categorizerTool',
    executeTool: dependencyDouble(calls)
  };

  const seeded = await routeWithCache({ ...base, cacheEnabled: true });
  assert.equal(seeded.cacheWritten, true);
  assert.equal(store.size, 1);
  ops.has = 0;
  ops.get = 0;
  ops.set = 0;
  calls.length = 0;

  const disabled = await routeWithCache({ ...base, cacheEnabled: false });
  assert.equal(disabled.status, 'ok');
  assert.equal(disabled.cacheEnabled, false);
  assert.equal(disabled.cacheHit, false);
  assert.equal(disabled.bypassed, false);
  assert.equal(disabled.cacheWritten, false);
  assert.deepEqual(disabled.mapping, { ontologyCode: 'M:abstract-negative-1|onto:N' });
  assert.deepEqual(calls.map((entry) => entry.toolName), ['mappingTool', 'categorizerTool']);
  assert.equal(ops.has, 0);
  assert.equal(ops.get, 0);
  assert.equal(ops.set, 0);
  assert.equal(store.size, 1);

  const freshDisabled = await routeWithCache({ ...base, conceptKey: 'abstract-negative-2', cacheEnabled: false });
  assert.equal(freshDisabled.cacheHit, false);
  assert.equal(freshDisabled.cacheWritten, false);
  assert.equal(store.size, 1);
  assert.equal(ops.has, 0);
  assert.equal(ops.get, 0);
  assert.equal(ops.set, 0);
  assert.deepEqual(calls.map((entry) => entry.toolName), ['mappingTool', 'categorizerTool', 'mappingTool', 'categorizerTool']);
});

test('cache-decision, key and validation', () => {
  const key = makeCacheKey('item', 'onto', 'map', 'cat');
  const other = makeCacheKey('item', 'onto', 'map', 'cat2');
  assert.equal(key === other, false);
  const store = new Map();
  const miss = decideCacheRoute({ cache: store, cacheKey: key, cacheEnabled: true });
  assert.deepEqual(miss, { action: 'invoke', hit: false, bypassed: false, entry: null });
  store.set(key, { mapping: { code: 1 }, categorization: { labels: ['A'] } });
  const hit = decideCacheRoute({ cache: store, cacheKey: key, cacheEnabled: true });
  assert.equal(hit.action, 'reuse');
  assert.equal(hit.hit, true);
  assert.equal(hit.bypassed, true);
  assert.deepEqual(hit.entry, { mapping: { code: 1 }, categorization: { labels: ['A'] } });
  const off = decideCacheRoute({ cache: store, cacheKey: key, cacheEnabled: false });
  assert.deepEqual(off, { action: 'invoke', hit: false, bypassed: false, entry: null });

  assert.equal(resolveCacheEnabled(false, true), false);
  assert.equal(resolveCacheEnabled(undefined, false), false);
  assert.equal(resolveCacheEnabled(undefined, undefined), true);
  assert.throws(() => resolveCacheEnabled('false', undefined));
  assert.throws(() => makeCacheKey('', 'onto', 'map', 'cat'));
  assert.throws(() => validateRouteInput({ conceptKey: 'item', ontologyTarget: 'onto', mappingTool: 'map' }, {}));
  const input = validateRouteInput({
    conceptKey: 'item',
    ontologyTarget: 'onto',
    mappingTool: 'map',
    categorizerTool: 'cat',
    cacheEnabled: false
  }, { cacheEnabled: true });
  assert.deepEqual(input, {
    conceptKey: 'item',
    ontologyTarget: 'onto',
    mappingTool: 'map',
    categorizerTool: 'cat',
    cacheEnabled: false
  });
});

export async function runtimeCheck(ctx, assert) {
  const tools = ctx?.tools;
  assert.ok(tools && typeof tools.register === 'function' && typeof tools.execute === 'function', 'ctx.tools is required');
  const suffix = String(globalThis.crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const mapTool = 'medpaoRcMap' + suffix;
  const catTool = 'medpaoRcCat' + suffix;
  let mappingCalls = 0;
  let categorizerCalls = 0;

  tools.register({
    name: mapTool,
    description: 'runtimeCheck synthetic abstract mapping dependency for the concept-cache router probe',
    parameters: {
      type: 'object',
      properties: {
        conceptKey: { type: 'string' },
        ontologyTarget: { type: 'string' }
      },
      required: ['conceptKey', 'ontologyTarget']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      mappingCalls += 1;
      return {
        mappedCode: 'map:' + args.conceptKey + ':' + args.ontologyTarget,
        invocation: mappingCalls
      };
    }
  });

  tools.register({
    name: catTool,
    description: 'runtimeCheck synthetic abstract categorizer dependency for the concept-cache router probe',
    parameters: {
      type: 'object',
      properties: {
        conceptKey: { type: 'string' },
        ontologyTarget: { type: 'string' },
        mapping: { type: 'object' }
      },
      required: ['conceptKey', 'ontologyTarget', 'mapping']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      categorizerCalls += 1;
      return {
        category: 'cat:' + String(args.mapping?.mappedCode ?? 'none'),
        invocation: categorizerCalls
      };
    }
  });

  const routeTool = 'medpaoDynamicConceptCacheControlRoute';
  async function callRoute(routeArgs) {
    const id = globalThis.crypto.randomUUID();
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id, name: routeTool, arguments: JSON.stringify(routeArgs) }],
      signal: new AbortController().signal
    });
    assert.ok(Array.isArray(batch?.results), 'tool batch results must be an array');
    const hit = batch.results.find((entry) => entry.callId === id);
    assert.ok(hit, 'route tool result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const target = 'abstractTarget' + suffix;
  const positiveItem = 'abstractItemPositive' + suffix;
  let mappingBefore = mappingCalls;
  let categorizerBefore = categorizerCalls;
  const first = await callRoute({
    conceptKey: positiveItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: true
  });
  assert.equal(first.status, 'ok');
  assert.equal(first.cacheHit, false);
  assert.equal(first.bypassed, false);
  assert.equal(first.cacheWritten, true);
  assert.equal(mappingCalls, mappingBefore + 1);
  assert.equal(categorizerCalls, categorizerBefore + 1);
  assert.equal(first.mapping.mappedCode, 'map:' + positiveItem + ':' + target);

  const second = await callRoute({
    conceptKey: positiveItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: true
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.cacheHit, true);
  assert.equal(second.bypassed, true);
  assert.equal(second.cacheWritten, false);
  assert.equal(second.mapping.invocation, first.mapping.invocation);
  assert.equal(second.categorization.invocation, first.categorization.invocation);
  assert.equal(mappingCalls, mappingBefore + 1);
  assert.equal(categorizerCalls, categorizerBefore + 1);

  const negativeItem = 'abstractItemNegative' + suffix;
  mappingBefore = mappingCalls;
  categorizerBefore = categorizerCalls;
  const disabledFresh = await callRoute({
    conceptKey: negativeItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: false
  });
  assert.equal(disabledFresh.status, 'ok');
  assert.equal(disabledFresh.cacheEnabled, false);
  assert.equal(disabledFresh.cacheHit, false);
  assert.equal(disabledFresh.bypassed, false);
  assert.equal(disabledFresh.cacheWritten, false);
  assert.equal(mappingCalls, mappingBefore + 1);
  assert.equal(categorizerCalls, categorizerBefore + 1);

  mappingBefore = mappingCalls;
  categorizerBefore = categorizerCalls;
  const enabledAfterDisabled = await callRoute({
    conceptKey: negativeItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: true
  });
  assert.equal(enabledAfterDisabled.cacheHit, false);
  assert.equal(enabledAfterDisabled.cacheWritten, true);
  assert.equal(mappingCalls, mappingBefore + 1);
  assert.equal(categorizerCalls, categorizerBefore + 1);

  mappingBefore = mappingCalls;
  categorizerBefore = categorizerCalls;
  const disabledWithCache = await callRoute({
    conceptKey: negativeItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: false
  });
  assert.equal(disabledWithCache.cacheHit, false);
  assert.equal(disabledWithCache.cacheWritten, false);
  assert.equal(disabledWithCache.bypassed, false);
  assert.equal(mappingCalls, mappingBefore + 1);
  assert.equal(categorizerCalls, categorizerBefore + 1);

  mappingBefore = mappingCalls;
  categorizerBefore = categorizerCalls;
  const rehit = await callRoute({
    conceptKey: negativeItem,
    ontologyTarget: target,
    mappingTool: mapTool,
    categorizerTool: catTool,
    cacheEnabled: true
  });
  assert.equal(rehit.cacheHit, true);
  assert.equal(rehit.bypassed, true);
  assert.equal(rehit.mapping.invocation, enabledAfterDisabled.mapping.invocation);
  assert.equal(rehit.categorization.invocation, enabledAfterDisabled.categorization.invocation);
  assert.equal(mappingCalls, mappingBefore);
  assert.equal(categorizerCalls, categorizerBefore);
}