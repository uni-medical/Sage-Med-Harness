// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_TOOL_NAME,
  createCacheState,
  handleRecordBatch,
  handleRecordNeed,
  setCacheEnabled,
  buildCachePrompt,
  resolveSessionId,
  makeSyntheticBatch,
} from './index.mjs';

test('positive', () => {
  const initial = createCacheState(true);
  const records = [{ recordId: 'synthetic-positive-1', kind: 'synthetic-record', synthetic: true }];
  const saved = handleRecordBatch(initial, { batchId: 'positive-batch', records });
  assert.equal(saved.cached, true);
  assert.equal(saved.state.externalFetchCalls, 0);
  assert.deepEqual(saved.state.order, ['positive-batch']);
  const first = handleRecordNeed(saved.state, { batchId: 'positive-batch' });
  assert.equal(first.hit, true);
  assert.equal(first.injected, true);
  assert.equal(first.calledExternal, false);
  assert.equal(first.state.externalFetchCalls, 0);
  assert.deepEqual(first.batch, { batchId: 'positive-batch', records });
  const contextText = buildCachePrompt(first.state);
  assert.ok(contextText.includes('positive-batch'));
  assert.ok(contextText.includes('synthetic-positive-1'));
  const second = handleRecordNeed(first.state, { batchId: 'positive-batch' });
  assert.equal(second.hit, true);
  assert.equal(second.state.externalFetchCalls, 0);
  assert.deepEqual(second.state.order, ['positive-batch']);
});

test('negative', () => {
  const withCache = handleRecordBatch(createCacheState(true), {
    batchId: 'negative-off-batch',
    records: [{ recordId: 'synthetic-negative-1', kind: 'synthetic-record', synthetic: true }],
  }).state;
  assert.ok(buildCachePrompt(withCache).includes('negative-off-batch'));
  const switchedOff = setCacheEnabled(withCache, false);
  assert.equal(buildCachePrompt(switchedOff), '');
  const offNeed = handleRecordNeed(switchedOff, { batchId: 'negative-off-batch' });
  assert.equal(offNeed.hit, false);
  assert.equal(offNeed.injected, false);
  assert.equal(offNeed.calledExternal, true);
  assert.equal(offNeed.cached, false);
  assert.equal(offNeed.state.externalFetchCalls, 1);
  assert.deepEqual(offNeed.batch, makeSyntheticBatch('negative-off-batch', 1));
  const empty = createCacheState(true);
  assert.equal(buildCachePrompt(empty), '');
  const miss = handleRecordNeed(empty, { batchId: 'negative-empty-batch' });
  assert.equal(miss.hit, false);
  assert.equal(miss.injected, false);
  assert.equal(miss.calledExternal, true);
  assert.equal(miss.cached, true);
  assert.equal(miss.state.externalFetchCalls, 1);
  assert.deepEqual(miss.batch, makeSyntheticBatch('negative-empty-batch', 1));
});

test('disabled cache does not store or inject', () => {
  const disabled = createCacheState(false);
  const saved = handleRecordBatch(disabled, { batchId: 'off-batch', records: [{ recordId: 'synthetic-off-1', kind: 'synthetic-record', synthetic: true }] });
  assert.equal(saved.cached, false);
  assert.deepEqual(saved.state.order, []);
  assert.deepEqual(saved.state.batches, {});
  const first = handleRecordNeed(saved.state, { batchId: 'off-batch' });
  assert.equal(first.hit, false);
  assert.equal(first.injected, false);
  assert.equal(first.calledExternal, true);
  assert.equal(first.cached, false);
  assert.equal(first.state.externalFetchCalls, 1);
  const second = handleRecordNeed(first.state, { batchId: 'off-batch' });
  assert.equal(second.hit, false);
  assert.equal(second.state.externalFetchCalls, 2);
  assert.equal(buildCachePrompt(second.state), '');
});

test('state is session local and extracts session identifiers', () => {
  const sessionA = handleRecordBatch(createCacheState(true), { batchId: 'session-a-batch', records: [{ recordId: 'synthetic-a-1' }] }).state;
  const sessionB = createCacheState(true);
  assert.ok(buildCachePrompt(sessionA).includes('session-a-batch'));
  assert.equal(buildCachePrompt(sessionB), '');
  assert.equal(resolveSessionId({ sessionId: 'alpha' }), 'alpha');
  assert.equal(resolveSessionId({ agent: { session: { id: 'beta' } } }), 'beta');
  assert.equal(resolveSessionId({ session: 'gamma' }), 'gamma');
  assert.equal(resolveSessionId({}), 'default');
});

test('synthetic stub is deterministic', () => {
  assert.deepEqual(makeSyntheticBatch('batch-x', 2), { batchId: 'batch-x', records: [{ recordId: 'batch-x:synthetic:2', kind: 'synthetic-record', synthetic: true }] });
});

test('invalid inputs are rejected', () => {
  assert.throws(() => createCacheState('true'));
  assert.throws(() => handleRecordBatch(createCacheState(true), { batchId: '', records: [] }));
  assert.throws(() => handleRecordBatch(createCacheState(true), { batchId: 'x', records: 'not-an-array' }));
  assert.throws(() => handleRecordNeed(createCacheState(true), { batchId: '' }));
  assert.throws(() => setCacheEnabled(createCacheState(true), 'false'));
  assert.throws(() => handleRecordBatch(createCacheState(true), { batchId: '__proto__', records: [] }));
});

function containsText(value, needle, seen = new WeakSet(), depth = 0) {
  if (typeof value === 'string') return value.includes(needle);
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsText(item, needle, seen, depth + 1));
  return Object.keys(value).some((key) => containsText(value[key], needle, seen, depth + 1));
}

async function executeCacheTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: CACHE_TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  return item.value;
}

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const positiveBatchId = `runtime-positive-${unique}`;
  const disabledBatchId = `runtime-disabled-${unique}`;
  const emptyBatchId = `runtime-empty-${unique}`;
  const positiveRecords = [{ recordId: 'synthetic-runtime-positive-1', kind: 'synthetic-record', synthetic: true }];
  try {
    let result = await executeCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    assert.equal(result.cacheEnabled, true);
    result = await executeCacheTool(ctx, assert, { action: 'store-batch', batchId: positiveBatchId, records: positiveRecords });
    assert.equal(result.cached, true);
    const baseline = result.externalFetchCalls;
    result = await executeCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(result.hit, true);
    assert.equal(result.injected, true);
    assert.equal(result.calledExternal, false);
    assert.equal(result.externalFetchCalls, baseline);
    assert.deepEqual(result.batch.records, positiveRecords);
    const second = await executeCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(second.hit, true);
    assert.equal(second.externalFetchCalls, baseline);
    const enabledAssembly = await ctx.systemPrompt.assemble({});
    assert.ok(containsText(enabledAssembly, '[sessionRecordCacheControl]'), 'enabled cache section must appear in assembled context');
    assert.ok(containsText(enabledAssembly, positiveBatchId), 'cached batch must appear in assembled context');
    assert.ok(containsText(enabledAssembly, 'synthetic-runtime-positive-1'), 'cached record must appear in assembled context');
    result = await executeCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: false });
    assert.equal(result.cacheEnabled, false);
    const disabledAssembly = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(disabledAssembly, '[sessionRecordCacheControl]'), false, 'disabled cache must not inject cached records');
    const beforeDisabledNeed = result.externalFetchCalls;
    result = await executeCacheTool(ctx, assert, { action: 'need-records', batchId: positiveBatchId });
    assert.equal(result.hit, false);
    assert.equal(result.injected, false);
    assert.equal(result.calledExternal, true);
    assert.equal(result.externalFetchCalls, beforeDisabledNeed + 1);
    result = await executeCacheTool(ctx, assert, { action: 'store-batch', batchId: disabledBatchId, records: [{ recordId: 'synthetic-runtime-disabled-1', kind: 'synthetic-record', synthetic: true }] });
    assert.equal(result.cached, false);
    const disabledAssembly2 = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(disabledAssembly2, disabledBatchId), false);
    result = await executeCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    assert.equal(result.cacheEnabled, true);
    const beforeEmptyNeed = result.externalFetchCalls;
    const beforeEmptyAssembly = await ctx.systemPrompt.assemble({});
    assert.equal(containsText(beforeEmptyAssembly, emptyBatchId), false, 'unknown batch must not be injected before retrieval');
    result = await executeCacheTool(ctx, assert, { action: 'need-records', batchId: emptyBatchId });
    assert.equal(result.hit, false);
    assert.equal(result.injected, false);
    assert.equal(result.calledExternal, true);
    assert.equal(result.externalFetchCalls, beforeEmptyNeed + 1);
    assert.deepEqual(result.batch.records, [{ recordId: `${emptyBatchId}:synthetic:${beforeEmptyNeed + 1}`, kind: 'synthetic-record', synthetic: true }]);
    const afterEmptyHit = await executeCacheTool(ctx, assert, { action: 'need-records', batchId: emptyBatchId });
    assert.equal(afterEmptyHit.hit, true);
    assert.equal(afterEmptyHit.externalFetchCalls, beforeEmptyNeed + 1);
  } finally {
    try {
      await executeCacheTool(ctx, assert, { action: 'set-switch', cacheEnabled: true });
    } catch (_error) {}
  }
}