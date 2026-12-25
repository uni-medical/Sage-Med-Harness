// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { capResourceQueryResult, parseSourceArguments, CAP_TOOL_NAME, RUNTIME_GET_ITEM_CAP } from './index.mjs';

function makeItems(count, prefix = 'item') {
  const items = [];
  for (let index = 0; index < count; index += 1) {
    items.push({ id: prefix + '-' + index, resourceType: 'Observation', seq: index });
  }
  return items;
}

function expectThrow(fn) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  return threw;
}

test('positive', () => {
  const raw = makeItems(250, 'positive');
  const executionVisible = capResourceQueryResult(raw);
  assert.equal(Array.isArray(executionVisible), true);
  assert.equal(executionVisible.length, 200);
  assert.equal(executionVisible[0].id, 'positive-0');
  assert.equal(executionVisible[199].id, 'positive-199');
  assert.equal(raw.length, 250);
  const evaluationVisible = raw;
  assert.equal(evaluationVisible.length, 250);
  assert.equal(evaluationVisible[249].id, 'positive-249');
});

test('negative', () => {
  const atCap = makeItems(200, 'negative-boundary');
  const boundaryVisible = capResourceQueryResult(atCap);
  assert.equal(boundaryVisible.length, 200);
  assert.equal(boundaryVisible[199].id, 'negative-boundary-199');
  const raw = makeItems(250, 'negative');
  assert.equal(raw.length, 250);
  assert.equal(raw[249].id, 'negative-249');
});

test('cap-boundaries', () => {
  assert.equal(RUNTIME_GET_ITEM_CAP, 200);
  const counts = [0, 1, 199, 200, 201, 5001];
  const expected = [0, 1, 199, 200, 200, 200];
  for (let index = 0; index < counts.length; index += 1) {
    const capped = capResourceQueryResult(makeItems(counts[index], 'boundary'));
    assert.equal(capped.length, expected[index]);
  }
});

test('cap-bundle-entry', () => {
  const entry = makeItems(205, 'bundle');
  const bundle = { resourceType: 'Bundle', type: 'searchset', total: 205, entry };
  const capped = capResourceQueryResult(bundle);
  assert.equal(capped.entry.length, 200);
  assert.equal(capped.total, 205);
  assert.equal(capped.resourceType, 'Bundle');
  assert.equal(bundle.entry.length, 205);
  assert.equal(capped.entry[199].seq, 199);
});

test('cap-generic-items', () => {
  const raw = { items: makeItems(203, 'generic'), meta: 'synthetic' };
  const capped = capResourceQueryResult(raw);
  assert.equal(capped.items.length, 200);
  assert.equal(capped.meta, 'synthetic');
  assert.equal(raw.items.length, 203);
  const single = { resourceType: 'Patient', id: 'synthetic-single' };
  assert.deepEqual(capResourceQueryResult(single), single);
});

test('parse-source-arguments', () => {
  assert.deepEqual(parseSourceArguments(undefined), {});
  assert.deepEqual(parseSourceArguments(null), {});
  const objectArguments = { count: 5000 };
  assert.equal(parseSourceArguments(objectArguments), objectArguments);
  const serializedArguments = JSON.stringify({ count: 5000 });
  assert.deepEqual(parseSourceArguments(serializedArguments), { count: 5000 });
  assert.equal(expectThrow(() => parseSourceArguments('[1,2]')), true);
  assert.equal(expectThrow(() => parseSourceArguments('{broken')), true);
  assert.equal(expectThrow(() => parseSourceArguments(42)), true);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx?.tools && typeof ctx.tools.definitions === 'function' && typeof ctx.tools.execute === 'function', '缺少 tools 服务');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tools.definitions 未返回数组');
  assert.ok(definitions.some((definition) => definition.name === CAP_TOOL_NAME), 'runtimeGetItemCapQuery 未注册');

  const raw = makeItems(250, 'runtime');
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: CAP_TOOL_NAME, arguments: JSON.stringify({ items: raw }) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), '工具批次缺少 results');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, '未找到工具批次结果');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const value = item.value;
  assert.ok(Array.isArray(value), '执行侧返回值应为条目数组');
  assert.equal(value.length, 200);
  assert.equal(value[0].id, raw[0].id);
  assert.equal(value[199].id, raw[199].id);
  assert.equal(raw.length, 250, '评测侧完整数据不得被改写');
  assert.equal(raw[249].id, 'runtime-249');

  const capId = globalThis.crypto.randomUUID();
  const capBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: capId, name: CAP_TOOL_NAME, arguments: JSON.stringify({ items: makeItems(200, 'runtime-cap') }) }],
    signal: new AbortController().signal
  });
  const capHit = capBatch.results.find((entry) => entry.callId === capId);
  assert.ok(capHit, '未找到边界调用结果');
  assert.equal(capHit.result.isError, false, capHit.result.error?.message);
  assert.equal(capHit.result.value.length, 200);

  const badId = globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: badId, name: CAP_TOOL_NAME, arguments: JSON.stringify({}) }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((entry) => entry.callId === badId);
  assert.ok(badHit, '未找到拒绝路径调用结果');
  assert.equal(badHit.result.isError, true, '缺少查询输入应返回参数错误');
  assert.ok(String(badHit.result.error?.message ?? '').includes('sourceTool'), '错误应指出缺少查询输入');
}