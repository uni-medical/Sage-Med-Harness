// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  DEFAULT_CONFIG,
  estimateTokens,
  effectiveThreshold,
  planCompaction,
  truncToolOutput,
  renderSnippet
} from './index.mjs';

test('positive', () => {
  const history = [
    { id: 't1', tokens: 10000, isSummary: false },
    { id: 't2', tokens: 10000, isSummary: false },
    { id: 't3', tokens: 10000, isSummary: false },
    { id: 't4', tokens: 10000, isSummary: false },
    { id: 't5', tokens: 10000, isSummary: false },
    { id: 't6', tokens: 10000, isSummary: false }
  ];
  const plan = planCompaction(history, { inputBudget: 65536, reserveRatio: 0.05, summarizeThreshold: 0.8, recentTurns: 2 });
  assert.equal(plan.shouldSummarize, true, '60K tokens should exceed 80% of 65536 after 5% reserve');
  assert.deepEqual(plan.summarize, ['t1', 't2', 't3', 't4'], 'older turns scheduled for summarization');
  assert.deepEqual(plan.keepRecent, ['t5', 't6'], 'recent interactions retained raw');
});

test('negative', () => {
  const history = [
    { id: 't1', tokens: 5000, isSummary: false },
    { id: 't2', tokens: 5000, isSummary: false }
  ];
  const plan = planCompaction(history, { inputBudget: 65536, reserveRatio: 0.05, summarizeThreshold: 0.8, recentTurns: 2 });
  assert.equal(plan.shouldSummarize, false, 'low token history should not trigger summarization');
  assert.deepEqual(plan.summarize, [], 'nothing scheduled');
  assert.deepEqual(plan.keepRecent, ['t1', 't2'], 'all history kept raw');
});

test('threshold boundary', () => {
  const cfg = { inputBudget: 65536, reserveRatio: 0.05, summarizeThreshold: 0.8 };
  const threshold = effectiveThreshold(cfg);
  assert.equal(Math.round(threshold), 49807, 'effective threshold 65536*0.95*0.8=49807.36');
  const at = planCompaction([{ id: 'a', tokens: 49000, isSummary: false }], cfg);
  const below = planCompaction([{ id: 'a', tokens: 4900, isSummary: false }], cfg);
  assert.equal(at.shouldSummarize, false);
  assert.equal(below.shouldSummarize, false);
});

test('estimate tokens', () => {
  assert.equal(estimateTokens({ text: 'abcd' }), 1);
  assert.equal(estimateTokens({ text: 'a'.repeat(40) }), 10);
  assert.equal(estimateTokens({}), 0);
});

test('trunc tool output', () => {
  const short = truncToolOutput('hello', 100);
  assert.equal(short.truncated, false);
  assert.equal(short.text, 'hello');
  const long = truncToolOutput('x'.repeat(25000), 24000);
  assert.equal(long.truncated, true);
  assert.ok(long.text.startsWith('x'.repeat(100)), 'trucated text keeps prefix');
  assert.ok(long.text.includes('trunated'), 'marker present');
});

test('render snippet', () => {
  const txt = renderSnippet({ tokens: 60000, inputBudget: 65536, summaryThreshold: 0.8, summaries: ['turn t1: old'], recent: ['t5', 't6'] });
  assert.ok(txt.includes('60000'), 'shows tokens');
  assert.ok(txt.includes('turn t1: old'), 'shows summary');
  assert.ok(txt.includes('t5, t6'), 'shows recent');
});

export async function runtimeCheck(ctx, assert) {
  const id = 'parity-' + globalThis.crypto.randomUUID();
  const api = ctx.reflect.get('med-contex-memory');
  assert.ok(api, 'med-contex-memory service registered');
  const before = await ctx.systemPrompt.assemble({ session: { id }, sessionId: id });
  assert.ok(before, 'assemble returned object');
  const plan = api.update(id, [
    { id: 'turn-1', text: 'a'.repeat(120000) },
    { id: 'turn-2', text: 'b'.repeat(120000) },
    { id: 'turn-3', text: 'c'.repeat(120000) },
    { id: 'turn-4', text: 'd'.repeat(120000) },
    { id: 'turn-5', text: 'e'.repeat(120000) }
  ]);
  assert.equal(plan.shouldSummarize, true, 'large history should trigger summarization in runtime');
  const after = await ctx.systemPrompt.assemble({ session: { id }, sessionId: id });
  const text = JSON.stringify(after);
  assert.ok(text.includes('med-contex-memory'), 'assemble contains plugin contex');
  assert.notEqual(JSON.stringify(before), text, 'assemble output changed after update');
}
