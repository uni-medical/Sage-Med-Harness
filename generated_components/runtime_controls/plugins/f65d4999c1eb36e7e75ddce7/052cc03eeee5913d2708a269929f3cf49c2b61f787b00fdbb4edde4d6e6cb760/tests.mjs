// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
if (typeof globalThis === 'undefined') globalThis = {};
import {
  evaluateOutputs,
  derivePlanAdjustment,
  recordCheckResult,
  summarizeCheckState,
  normalizeExpectation,
  name,
  inject,
  apply,
} from './index.mjs';

test('positive', () => {
  const expect = [{ file: 'out.txt', nonEmpty: true, naming: 'out', format: 'txt' }];
  const actual = [{ name: 'out.txt', size: 10, format: 'txt' }];
  const res = evaluateOutputs(expect, actual);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.failures, []);
});

test('negative', () => {
  const expect = [{ file: 'out.txt', nonEmpty: true, naming: 'out', format: 'txt' }];
  const actual = [{ name: 'out.txt', size: 0, format: 'txt' }];
  const res = evaluateOutputs(expect, actual);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.deepEqual(res.failures.map(f => f.kind), ['empty']);
  const adj = derivePlanAdjustment('s1', res);
  assert.equal(adj.needAdjust, true);
  assert.deepEqual(adj.adjustments.map(a => a.action), ['hold-downstream']);
});

test('missing-file', () => {
  const res = evaluateOutputs([{ file: 'a.csv', nonEmpty: true }], []);
  assert.deepEqual(res.failures.map(f => f.kind), ['missing']);
});

test('naming-format', () => {
  const expect = [{ file: 'r.tsv', nonEmpty: true, naming: 'res', format: 'tsv' }];
  const actual = [{ name: 'r.tsv', size: 5, format: 'cpu' }];
  assert.deepEqual(evaluateOutputs(expect, actual).failures.map(f => f.kind), ['naming']);
});

test('state-record-summarize', () => {
  let st = recordCheckResult({}, 's1', { ok: true, failures: [] });
  st = recordCheckResult(st, 's2', { ok: false, failures: [{ kind: 'missing', file: 'x' }] });
  const sum = summarizeCheckState(st);
  assert.equal(sum.totalSteps, 2);
  assert.equal(sum.passed, 1);
  assert.equal(sum.failed, 1);
  assert.equal(sum.devations, 1);
});

test('exports-and-types', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
  assert.deepEqual(normalizeExpectation({ file: 'x' }), { file: 'x', nonEmpty: true, format: null, naming: null });
});

export async function runtimeCheck(ctx, assert) {
  const tools = await ctx.tools.definitions(undefined);
  const tool = tools.find(t => t.name === 'evalFeedbackCheck');
  assert.ok(tool, 'evalFeedbackCheck tool not registered');
  const id1 = 'rc-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id1,
      name: 'evalFeedbackCheck',
      arguments: JSON.stringify({ stepId: 'rc-step', outputs: [{ name: 'out.txt', size: 10, format: 'txt' }] }),
    }],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === id1);
  assert.ok(hit, 'no result for evalFeedbackCheck');
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  assert.equal(typeof hit.result.value, 'object');
}
