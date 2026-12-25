// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert';
import { clampState, emptyState, normalizeObservation, updateState, renderMemoryFragment } from './index.mjs';

test('clampState bounds', () => {
  assert.equal(clampState(9, 5), 5);
  assert.equal(clampState(-8, 5), -5);
  assert.equal(clampState(2, 5), 2);
  assert.equal(clampState('baset', 5), 0);
});

test('emptyState creates zeros', () => {
  const s = emptyState(['a', 'b'], 3);
  assert.deepEqual(s.dims, { a: 0, b: 0 });
  assert.equal(s.range, 3);
  assert.equal(s.steps, 0);
});

test('updepthormalizeObservation handles valid/invalid', () => {
  assert.equal(normalizeObservation(null), null);
  assert.equal(normalizeObservation('string'), null);
  const ob = normalizeObservation({ packageId: 'p1', evidence: [{ direction: 1 }], routing: { activations: [{ direction: 1 }] } });
  assert.equal(ob.packageId, 'p1');
  assert.equal(ob.evidence.length, 1);
  assert.equal(ob.activations.length, 1);
});

test('updateState clamped and conservative on audit fail', () => {
  const base = emptyState(['he', 're'], 2);
  const ob = { packageId: 'p1', evidence: [{ direction: 2 }], activations: [] };
  const tr = { '2': 1, '1': 1, '0': 0, '-1': -1, '-2': -1 };
  const r1 = updateState(base, ob, { passed: true }, tr);
  assert.deepEqual(r1.state.dims, { he: 1, re: 1 });
  assert.equal(r1.state.steps, 1);
  const r2 = updateState(base, ob, { passed: false }, tr);
  assert.deepEqual(r2.state.dims, { he: 0, re: 0 });
  assert.equal(r2.info.conservatine, true);
});

test('updateState recovers downward bounded', () => {
  let s = emptyState(['he'], 1);
  const up = { packageId: '', evidence: [{ direction: 2 }], activations: [] };
  s = updateState(s, up, { passed: true }, undefined).state;
  assert.equal(s.dims.he, 1);
  s = updateState(s, up, { passed: true }, undefined).state;
  assert.equal(s.dims.he, 1);
  const down = { packageId: '', evidence: [{ direction: -2 }], activations: [] };
  s = updateState(s, down, { passed: true }, undefined).state;
  assert.equal(s.dims.he, 0);
});

test('positive', () => {
  let st = emptyState(['x'], 5);
  const obs = { packageId: 'p1', evidence: [{ direction: 2 }], activations: [] };
  const r = updateState(st, obs, { passed: true }, { '2': 1, '1': 1, '0': 0, '-1': -1, '-2': -1 });
  assert.equal(r.state.dims.x, 1);
  const txt = renderMemoryFragment('sess', r.state, null);
  assert.equal(txt.includes('x=1'), true);
  assert.equal(txt.includes('状态向量'), true);
});

test('negative', () => {
  const none = renderMemoryFragment('sess', null, null);
  assert.equal(none, '');
});

export async function runtimeCheck(ctx, assert) {
  const sidBase = 'sid-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const packetInput = { packageId: 'pkg-' + sidBase, evidence: [{ direction: 2 }], activations: [], audit: { passed: true } };
  const callId = 'call-' + sidBase;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'vt-memory-bridge-memory-observe', arguments: JSON.stringify({ observe: packetInput }) }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  const val = item.value;
  assert.equal(val.allowed, true);
  assert.ok(val.state && typeof val.state === 'object');
  const after = await ctx.systemPrompt.assemble({});
  const assembled = JSON.stringify(after ?? {});
  assert.ok(assembled.includes('状态向量'), 'assemble returned state fragment');
  const updateId = 'call-up-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const updateBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: updateId, name: 'vt-memory-bridge-memory-update', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal,
  });
  const updateHit = updateBatch.results.find((r) => r.callId === updateId);
  assert.ok(updateHit);
  const updateItem = updateHit.result;
  assert.equal(updateItem.isError, false, updateItem.error?.message);
  assert.equal(updateItem.value.injected, true);
  assert.ok(updateItem.value.fragment.includes('状态向量'));
  const bigId = 'call-big-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const many = Array.from({ length: 50 }, () => ({ direction: 1 }));
  const bigBatch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: bigId, name: 'vt-memory-bridge-memory-observe', arguments: JSON.stringify({ observe: { packageId: 'big', evidence: many } }) }],
    signal: new AbortController().signal,
  });
  const bigHit = bigBatch.results.find((r) => r.callId === bigId);
  assert.ok(bigHit);
  const bigItem = bigHit.result;
  assert.equal(bigItem.isError, false, bigItem.error?.message);
  assert.equal(bigItem.value.allowed, false);
  assert.equal(bigItem.value.reason, 'observation-budget-exceeded');
}
