// LOCKED: false
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  applyResult, auditDirections, buildSummary, emptyState, evaluateEvent, extractDirection,
  extoractResult, name, normState, rankQueue, recordExperiment
} from './index.mjs';

function fresh(team = 'default') { return emptyState(team); }

function evFail(callId = 'c1', dir = 'lr-1e-3') {
  return [{ type: 'tool/call', data: { callId, name: 'experiment', arguments: JSON.stringify({ direction: dir }) } }];
}

test('positive', () => {
  const s = fresh();
  const r1 = applyResult(s, { id: 'e1', direction: 'wide-lr', ok: false, effect: 0, summary: 'validation failed' });
  assert.equal(r1.deadEnds.includes('wide-lr'), true);
  const r2 = recordExperiment(r1, { id: 'e2', direction: 'readme', ok: true, effect: 2.5, summary: 'effect size 2.5' });
  const ranked = rankQueue(r2);
  assert.ok(ranked.queue.every(q => q.direction !== 'wide-lr'));
  assert.deepEqual(ranked.deadEnds, ['wide-lr']);
  const withQueue = normState(ranked);
  withQueue.queue.push({ id: 'p1', direction: 'deep-depth', source: 'me', effect: 1, priority: 0 });
  withQueue.queue.push({ id: 'p2', direction: 'wide-lr', source: 'me', effect: 5, priority: 0 });
  const final = rankQueue(withQueue);
  assert.ok(final.queue.some(q => q.direction === 'deep-depth'));
  const text = buildSummary(final);
  assert.ok(text.includes('死路登记表 Dk：wide-lr'));
  assert.ok(text.includes('deep-depth'));
});

test('negative', () => {
  const s = fresh();
  const r1 = recordExperiment(s, { id: 'e1', direction: 'alpha', ok: true, effect: 0.5, summary: 'ok' });
  const r2 = recordExperiment(r1, { id: 'e2', direction: 'beta', ok: true, effect: 1.5, summary: 'ok' });
  const base = normState(r2);
  assert.deepEqual(base.deadEnds, []);
  assert.equal(base.L.length, 2);
  const withQ = normState(base);
  withQ.queue.push({ id: 'q1', direction: 'alpha', source: 'me', effect: null, priority: 0 });
  const sorted = rankQueue(withQ);
  assert.equal(sorted.queue[0].direction, 'alpha');
  const fail = applyResult(fresh(), { id: 'e3', direction: 'gamma', ok: true, effect: 1, summary: 'success' });
  assert.deepEqual(fail.deadEnds, []);
  assert.ok(fail.queue.every(q => q.direction !== 'gamma'));
});

test('evaluate tool result failure enters deadends', () => {
  let s = fresh();
  let out = evaluateEvent(s, { type: 'tool/call', data: { callId: 'x1', name: 'experiment', arguments: JSON.stringify({ direction: 'lr-1e-3' }) } });
  s = out.s;
  out = evaluateEvent(s, { type: 'tool/result', data: { message: { toolCallId: 'x1', content: [{ type: 'text', text: 'failed: diverged' }], isError: false } } });
  s = out.s;
  assert.deepEqual(s.deadEnds, ['lr-1e-3']);
  assert.equal(s.L.length, 1);
  assert.equal(s.L[0].ok, false);
});

test('audit adds fresh direction and skips tested one', () => {
  let s = fresh();
  s = recordExperiment(s, { id: 'e1', direction: 'a', ok: true, effect: 1.2, summary: 'ok' });
  s = rankQueue(s);
  const aud = auditDirections(s, [{ direction: 'a' }, { direction: 'b' }, { direction: 'c' }, { direction: 'b' }]);
  assert.deepEqual(aud.audited, ['b', 'c']);
  assert.deepEqual(aud.queue.map(q => q.direction), ['b', 'c']);
  assert.equal(aud.queue[0].source, 'analyst');
});

test('extoract result and direction parsing', () => {
  const outcome = extoractResult('Error: diverged, effect size: -1.5', {});
  assert.equal(outcome.ok, false);
  assert.equal(outcome.effect, -1.5);
  const ok = extoractResult('training finished, effect size: 2.0', {});
  assert.equal(ok.ok, true);
  assert.equal(ok.effect, 2);
  assert.equal(extractDirection('experiment::lr-1e-3', null), 'lr-1e-3');
  assert.equal(extractDirection('write', '{"direction":"ddd"}'), 'ddd');
});

test('name is evaluation-feedback', () => {
  assert.equal(name, 'evaluation-feedback');
});

export async function runtimeCheck(ctx, assert) {
  const before = await ctx.systemPrompt.assemble({});
  assert.ok(before && typeof before === 'object', 'assemble returned');
  const text = typeof before === 'string' ? before : JSON.stringify(before);
  assert.ok(text.includes('evaluation-feedback'), 'evaluation-feedback section is injected');
  assert.ok(text.includes('死路登记表 Dk'), 'shared state summary is present');
}