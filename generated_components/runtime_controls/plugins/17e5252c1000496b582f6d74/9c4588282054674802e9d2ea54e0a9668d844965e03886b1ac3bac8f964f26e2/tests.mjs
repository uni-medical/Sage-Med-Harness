// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bm25,
  topK,
  updateMemory,
  mergeExperience,
  assemblePromptFragment,
  sessionIdOf,
} from './index.mjs';

test('positive', () => {
  let s = updateMemory(undefined, { X: { q: 'headache' }, C2: 'try MedRAG then Finich', y: 'A', yC2: 'A' });
  let s2 = topK('headache', s.M, 1);
  assert.equal(s2.length, 1);
  assert.equal(s2[0].C2, 'try MedRAG then Finich');
  s = mergeExperience(s, 'EPlan', 'use MedRAG first');
  assert.equal(s.E.EPlan[0], 'use MedRAG first');
  const fragment = assemblePromptFragment(s, 'headache', 1);
  assert.ok(fragment.includes('try MedRAG then Finich'));
  assert.ok(fragment.includes('use MedRAG first'));
  assert.ok(bm25('headache', 'headache case') > 0);
});

test('negative', () => {
  // 未运行优化阶段 / w/o Memory：状态为空
  const s = updateMemory({ M: [], E: {}, seq: 0 }, { y: 'A', yC2: 'B', X: { q: 'headache' }, C2: 'wrong' });
  assert.equal(s.M.length, 0);
  assert.equal(assemblePromptFragment(s, 'headache', 1), '');
  assert.equal(topK('headache', s.M, 1).length, 0);
  assert.equal(s.E.EPlan, undefined);
});

// 额外单元：BM25 排序与单条件边界
test('bm25ty ', () => {
  assert.equal(bm25('x', 'x'), 1);
  let s = updateMemory(undefined, { X: { q: 'aa' }, C2: 'text with x', y: 'A', yC2: 'A' });
  s = updateMemory(s, { X: { q: 'bb' }, C2: 'hello world', y: 'A', yC2: 'A' });
  const r = topK('world', s.M, 1);
  assert.equal(r.length, 1);
  assert.equal(r[0].X.q, 'bb');
  // 仅修改 yC2 使不相等时不应写入
  const s2 = updateMemory(undefined, { X: { q: 'cc' }, C2: 'text', y: 'A', yC2: 'C' });
  assert.equal(s2.M.length, 0);
  assert.equal(sessionIdOf({ agent: { session: { id: 's1' } } }), 's1');
  assert.equal(sessionIdOf({}), 'default');
});

export async function runtimeCheck(ctx, assertLib) {
  const tag = `rt-${globalThis.crypto.randomUUID()}`;
  const { results } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `id-${tag}`, name: 'reflec-memory-record', arguments: JSON.stringify({ y: 'A', yC2: 'A', X: { q: `pain-${tag}` }, C2: `case-${tag}` }) }],
    signal: new AbortController().signal,
  });
  const hit = results.find(r => r.callId === `id-${tag}`);
  assertLib.ok(hit, 'record call missing');
  const item = hit.result;
  assertLib.equal(item.isError, false, item.error?.message);
  assertLib.equal(item.value?.stored, true);
  const { results: r2 } = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: `id2-${tag}`, name: 'reflec-memory-recall', arguments: JSON.stringify({ q: `pain-${tag}`, k: 1 }) }],
    signal: new AbortController().signal,
  });
  const hit2 = r2.find(r => r.callId === `id2-${tag}`);
  assertLib.ok(hit2);
  assertLib.equal(hit2.result.isError, false, hit2.result.error?.message);
  assertLib.equal(hit2.result.value.cases.length, 1);
  assertLib.equal(hit2.result.value.cases[0].C2, `case-${tag}`);
  const assembled = await ctx.systemPrompt.assemble({});
  assertLib.ok(assembled && Array.isArray(assembled.sections));
}
