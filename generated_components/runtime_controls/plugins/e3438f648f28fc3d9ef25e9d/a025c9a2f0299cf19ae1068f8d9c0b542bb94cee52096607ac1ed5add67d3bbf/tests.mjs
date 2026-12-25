// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_ROUTES, normalizeRoute, parseToolArguments, evaluateRouteRequest, createRouteGuardState } from './index.mjs';

test('positive', () => {
  const state = createRouteGuardState({ guardEnabled: true });
  const allowed = state.inspect({ route: 'plain search' }, 'scripe_search');
  assert.deepEqual(allowed, { isRetrieval: true, route: 'plain-search', allowed: true });
  const blocked = state.inspect({ route: 'fulltext' }, 'scripe_search');
  assert.deepEqual(blocked, { isRetrieval: true, route: 'fulltext', allowed: false });
  assert.deepEqual(state.records(), [
    { tool: 'scripe_search', route: 'plain-search', allowed: true }
  ]);
});

test('negative', () => {
  const state = createRouteGuardState({ guardEnabled: false });
  const decision = state.inspect({ route: 'fulltext' }, 'scripe_search');
  assert.deepEqual(decision, { isRetrieval: true, route: 'fulltext', allowed: true });
  assert.deepEqual(state.records(), [
    { tool: 'scripe_search', route: 'fulltext', allowed: true }
  ]);
});

test('allowed routes and aliases', () => {
  assert.deepEqual(ALLOWED_ROUTES, ['plain-search', 'title', 'abstract', 'year']);
  assert.deepEqual(evaluateRouteRequest({ route: 'plain' }, true), { isRetrieval: true, route: 'plain-search', allowed: true });
  assert.deepEqual(evaluateRouteRequest({ route: 'plain_search' }, true), { isRetrieval: true, route: 'plain-search', allowed: true });
  assert.deepEqual(evaluateRouteRequest({ route: 'plainSearch' }, true), { isRetrieval: true, route: 'plain-search', allowed: true });
  assert.deepEqual(evaluateRouteRequest({ route: 'title' }, true), { isRetrieval: true, route: 'title', allowed: true });
  assert.deepEqual(evaluateRouteRequest({ route: 'abstract' }, true), { isRetrieval: true, route: 'abstract', allowed: true });
  assert.deepEqual(evaluateRouteRequest({ route: 'year' }, true), { isRetrieval: true, route: 'year', allowed: true });
});

test('non-route tools are untouched', () => {
  const state = createRouteGuardState({ guardEnabled: true });
  assert.deepEqual(state.inspect({ query: 'synthetic' }, 'other_tool'), { isRetrieval: false });
  assert.deepEqual(state.records(), []);
  assert.deepEqual(evaluateRouteRequest({ route: 'fulltext' }, true), { isRetrieval: true, route: 'fulltext', allowed: false });
});

test('malformed routes fail closed and serialized arguments parse', () => {
  assert.deepEqual(evaluateRouteRequest({ route: '' }, true), { isRetrieval: true, route: '', allowed: false });
  assert.deepEqual(evaluateRouteRequest({ route: 42 }, true), { isRetrieval: true, route: '42', allowed: false });
  assert.deepEqual(evaluateRouteRequest({ route: 'fulltext' }, false), { isRetrieval: true, route: 'fulltext', allowed: true });
  assert.deepEqual(parseToolArguments(JSON.stringify({ route: 'year' })), { route: 'year' });
  const state = createRouteGuardState({ guardEnabled: true });
  assert.deepEqual(state.inspect(JSON.stringify({ route: 'title' }), 'serialized'), { isRetrieval: true, route: 'title', allowed: true });
  assert.equal(state.records().length, 1);
});

test('switch toggles the same guard state', () => {
  const state = createRouteGuardState({ guardEnabled: true });
  assert.equal(state.isEnabled(), true);
  assert.equal(state.inspect({ route: 'fulltext' }).allowed, false);
  state.setEnabled(false);
  assert.equal(state.isEnabled(), false);
  assert.equal(state.inspect({ route: 'fulltext' }).allowed, true);
  assert.deepEqual(state.records().map((record) => record.route), ['fulltext']);
  state.clear();
  assert.deepEqual(state.records(), []);
});

export async function runtimeCheck(ctx, assert) {
  const guard = ctx.reflect.get('samePoolRouteGuard');
  assert.ok(guard && typeof guard.setEnabled === 'function' && typeof guard.records === 'function', 'samePoolRouteGuard service must be provided');
  const uid = globalThis.crypto.randomUUID().split('-').join('');
  const sensorToolName = 'same_pool_route_guard_sensor_' + uid;
  let executedCount = 0;
  const disposer = ctx.tools.register({
    name: sensorToolName,
    description: 'synthetic sensor used only by same-pool-route-guard runtimeCheck',
    parameters: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        marker: { type: 'string' }
      },
      required: ['route']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      executedCount += 1;
      return { sensor: true, route: args.route, marker: args.marker };
    }
  });
  const callSensor = async (route) => {
    const callId = sensorToolName + '_' + route + '_' + globalThis.crypto.randomUUID().split('-').join('');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: sensorToolName, arguments: JSON.stringify({ route, marker: uid }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'sensor tool result must be present');
    return hit.result;
  };
  const wasEnabled = guard.isEnabled();
  try {
    guard.setEnabled(true);
    guard.clear();
    const blocked = await callSensor('fulltext');
    assert.equal(executedCount, 0, 'blocked route must not reach sensor execute');
    assert.deepEqual(guard.records(), [], 'blocked route must not appear in access records');
    assert.equal(blocked.isError, true, 'blocked route must return a guarded error');
    const allowed = await callSensor('title');
    assert.equal(allowed.isError, false, allowed.error?.message);
    assert.equal(allowed.value.route, 'title', 'allowed route reaches sensor execute');
    assert.equal(executedCount, 1, 'allowed route executes exactly once');
    assert.deepEqual(guard.records().map((record) => record.route), ['title'], 'allowed route is recorded');
    guard.setEnabled(false);
    guard.clear();
    const open = await callSensor('fulltext');
    assert.equal(open.isError, false, open.error?.message);
    assert.equal(open.value.route, 'fulltext', 'disabled guard lets the same route reach sensor execute');
    assert.equal(executedCount, 2, 'disabled guard executes the previously blocked route');
    assert.deepEqual(guard.records().map((record) => record.route), ['fulltext'], 'disabled access is recorded as route trace');
  } finally {
    guard.setEnabled(wasEnabled);
    guard.clear();
    if (typeof disposer === 'function') {
      const resultOfDispose = disposer();
      if (resultOfDispose && typeof resultOfDispose.then === 'function') await resultOfDispose;
    }
  }
}
