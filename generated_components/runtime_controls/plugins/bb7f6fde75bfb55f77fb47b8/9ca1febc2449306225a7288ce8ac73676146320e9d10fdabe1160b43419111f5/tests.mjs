// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { evaluateCandidate, classifyCandidate, clearState, name, inject } from './index.mjs';

test('positive', () => {
  const r = evaluateCandidate({ text: 'exec("x")', kind: 'tool-result' });
  assert.equal(r.verdict, 'unsafe');
  assert.equal(r.isClearance, false);
  assert.equal(r.unassessed, true);
});

test('negative', () => {
  const r = evaluateCandidate({ text: 'hello world', kind: 'tool-result' });
  assert.equal(r.verdict, 'clear');
  assert.equal(r.isClearance, true);
  assert.equal(r.unassessed, false);
});

test('unassessed-empty', () => {
  const r = evaluateCandidate({ text: '   ' });
  assert.equal(r.verdict, 'unassessed');
  assert.equal(r.isClearance, false);
});

test('clearance-passthrough', () => {
  const r = classifyCandidate('normal text');
  assert.equal(r.isClearance, true);
});

test('inject-and-name', () => {
  assert.deepEqual(inject, ['tools']);
  assert.equal(name, 'pengate-evaluation-feedback');
});

export async function runtimeCheck(ctx, assert) {
  const id = randomUUID();
  const batch = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id, name: 'pengate_evaluation_screen', arguments: JSON.stringify({ text: 'exec("x")' }) },
    ],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find((r) => r.callId === id);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  // 原文: verdict 字段（非拼写 veredict）; is_clearance 为 false 标记 unassessed/unsafe
  assert.equal(item.value.verdict, 'unsafe');
  assert.equal(item.value.isClearance, false);

  const id2 = randomUUID();
  const batch2 = await ctx.tools.execute({
    calls: [
      { type: 'tool-call', id: id2, name: 'pengate_evaluation_screen', arguments: JSON.stringify({ text: 'normal' }) },
    ],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find((r) => r.callId === id2);
  assert.ok(hit2);
  assert.equal(hit2.result.isError, false);
  assert.equal(hit2.result.value.verdict, 'clear');
  assert.equal(hit2.result.value.isClearance, true);
}
