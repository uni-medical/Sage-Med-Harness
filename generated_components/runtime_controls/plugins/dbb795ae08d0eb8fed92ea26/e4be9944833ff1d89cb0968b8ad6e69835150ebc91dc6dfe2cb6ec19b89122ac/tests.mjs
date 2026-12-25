// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { normalizeKey, parseJsonValue, resolveKeyValue, resolveToolArguments, storeToolResult, describeValue, renderPoolSection, readSessionPool } from './index.mjs';

test('positive', () => {
  const pool = new Map();
  const k = storeToolResult(pool, 'drug_property', { smiles: 'CCO', score: 0.9 }, null);
  assert.equal(k, 'drug_property.result');
  assert.equal(pool.size, 1);
  const resolved = resolveToolArguments(pool, { key: 'drug_property.result', other: 1 });
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.key, 'drug_property.result');
  assert.deepEqual(resolved.value, { smiles: 'CCO', score: 0.9 });
  assert.equal(resolved.args.key, undefined);
  assert.deepEqual(resolved.args.value, { smiles: 'CCO', score: 0.9 });
  assert.equal(resolved.args.other, 1);
  const section = renderPoolSection(pool);
  assert.ok(section.includes('drug_property.result'));
  assert.ok(!section.includes('CCO'));
});

test('negative', () => {
  const pool = new Map();
  const resolved = resolveToolArguments(pool, { key: 'missing.key', other: 1 });
  assert.equal(resolved.resolved, false);
  assert.equal(resolved.key, 'missing.key');
  assert.equal(resolved.args.key, 'missing.key');
  assert.equal(resolved.args.value, undefined);
  assert.equal(renderPoolSection(pool).includes('## pmpMemory'), true);
  assert.ok(renderPoolSection(pool).includes('empty'));
});

test('normalizeKey 边界', () => {
  assert.equal(normalizeKey(' a.b_1-2 '), 'a.b_1-2');
  assert.equal(normalizeKey(''), null);
  assert.equal(normalizeKey('   '), null);
  assert.equal(normalizeKey('bad key'), null);
  assert.equal(normalizeKey('a/b'), null);
  assert.equal(normalizeKey(null), null);
  assert.equal(normalizeKey('x'.repeat(129)), null);
});

test('parseJsonValue 正常与边界', () => {
  assert.deepEqual(parseJsonValue('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonValue('[1,2]'), [1, 2]);
  assert.equal(parseJsonValue('true'), true);
  assert.equal(parseJsonValue('42'), 42);
  assert.equal(parseJsonValue('plain text'), 'plain text');
  assert.equal(parseJsonValue('{bad'), '{bad');
  assert.deepEqual(parseJsonValue({ x: 1 }), { x: 1 });
});

test('resolveToolArguments 正常、未命中与边界', () => {
  const pool = new Map([['k1', { value: 7 }]]);
  const hit = resolveToolArguments(pool, { key: 'k1', p: 'x' });
  assert.equal(hit.resolved, true);
  assert.equal(hit.value, 7);
  assert.equal(hit.args.value, 7);
  assert.equal(hit.args.p, 'x');
  const miss = resolveToolArguments(pool, { key: 'nope' });
  assert.equal(miss.resolved, false);
  assert.equal(miss.args.key, 'nope');
  const invaly = resolveToolArguments(pool, { key: 'bad key' });
  assert.equal(invaly.resolved, false);
});

test('storeToolResult 与 describeValue', () => {
  const pool = new Map();
  assert.equal(storeToolResult(pool, 'tool_a', { s: 1 }, null), 'tool_a.result');
  assert.equal(storeToolResult(pool, 'tool_a', 'v', 'custom.key'), 'custom.key');
  assert.equal(pool.size, 2);
  assert.equal(describeValue([1, 2, 3]), 'array(3)');
  assert.equal(describeValue({ a: 1, b: 2 }), 'object{a,b}');
  assert.equal(describeValue('abc'), 'string(3)');
  assert.equal(describeValue(5), 'number');
  assert.equal(describeValue(null), 'null');
});

test('readSessionPool 会话隔离', () => {
  const pools = new Map();
  const a = readSessionPool('s1', pools);
  const b = readSessionPool('s2', pools);
  assert.ok(a !== b);
  a.set('x', { value: 1 });
  assert.equal(b.has('x'), false);
  assert.equal(pools.size, 2);
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'pmp-runtime-' + Math.random().toString(36).slice(2);
  const upload = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'u1', name: 'pmp_memory', arguments: JSON.stringify({ action: 'upload', key: sid + '.data', value: JSON.stringify({ rows: [1, 2, 3], label: 'big' }) }) }],
    signal: new AbortController().signal,
  });
  const upHit = upload.results.find((r) => r.callId === 'u1');
  assert.ok(upHit);
  assert.equal(upHit.result.isError, false, upHit.result.error?.message);
  assert.equal(upHit.result.value.ok, true);
  const before = await ctx.systemPrompt.assemble({});
  const list = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'l1', name: 'pmp_memory', arguments: JSON.stringify({ action: 'list' }) }],
    signal: new AbortController().signal,
  });
  const lHit = list.results.find((r) => r.callId === 'l1');
  assert.ok(lHit);
  assert.equal(lHit.result.isError, false, lHit.result.error?.message);
  assert.ok(lHit.result.value.count >= 1);
  const res = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'r1', name: 'pmp_memory_resolve', arguments: JSON.stringify({ key: sid + '.data' }) }],
    signal: new AbortController().signal,
  });
  const rHit = res.results.find((r) => r.callId === 'r1');
  assert.ok(rHit);
  assert.equal(rHit.result.isError, false, rHit.result.error?.message);
  assert.equal(rHit.result.value.ok, true);
  assert.deepEqual(rHit.result.value.value, { rows: [1, 2, 3], label: 'big' });
  const del = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'd1', name: 'pmp_memory', arguments: JSON.stringify({ action: 'delete', key: sid + '.data' }) }],
    signal: new AbortController().signal,
  });
  const dHit = del.results.find((r) => r.callId === 'd1');
  assert.ok(dHit);
  assert.equal(hitOk(dHit), true);
  const miss = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'r2', name: 'pmp_memory_resolve', arguments: JSON.stringify({ key: sid + '.missing' }) }],
    signal: new AbortController().signal,
  });
  const mHit = miss.results.find((r) => r.callId === 'r2');
  assert.ok(mHit);
  assert.equal(mHit.result.isError, false, mHit.result.error?.message);
  assert.equal(mHit.result.value.ok, false);
  const after = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(before?.sections) || Array.isArray(before?.contexts));
  assert.ok(Array.isArray(after?.sections) || Array.isArray(after?.contexts));
}

function hitOk(h) {
  return h?.result?.value?.ok === true;
}
