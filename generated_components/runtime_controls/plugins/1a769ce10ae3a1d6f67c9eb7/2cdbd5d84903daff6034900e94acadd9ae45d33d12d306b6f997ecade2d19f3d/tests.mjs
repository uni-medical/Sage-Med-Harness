// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextThreshold, resolveThresholdFromEvent, apply } from './index.mjs';

const deepEqual = (actual, expect) => {
  assert.deepEqual(actual, expect, JSON.stringify(actual) + ' !== ' + JSON.stringify(expect));
};

test('positive', () => {
  const t0 = 0.5;
  const accepted = nextThreshold(t0, 0);
  assert.ok(accepted > t0, 'accepted feedback must increase theta: ' + accepted);
  const modified = nextThreshold(t0, 1);
  assert.ok(modified < t0, 'modified feedback must decrease theta: ' + modified);
  assert.equal(accepted, 0.501);
  assert.equal(modified, 0.499);
  const ev = resolveThresholdFromEvent({ data: { kind: 'clinician/approval/resolve', m: 0 } });
  deepEqual(ev, { m: 0 });
});

test('negative', () => {
  const ev = resolveThresholdFromEvent({ data: { kind: 'assistant/message', text: 'hello' } });
  assert.equal(ev, null);
  const ev2 = resolveThresholdFromEvent({ data: { kind: 'clinician/approval/resolve', m: 'garbage' } });
  assert.equal(ev2, null);
  assert.throws(() => nextThreshold(0.5, 'garbage'));
});

test('boundary clamping and step', () => {
  assert.equal(nextThreshold(0.9999, 0), 1);
  assert.equal(nextThreshold(0.0001, 1), 0);
  assert.equal(nextThreshold(0.5, true), 0.499);
  assert.equal(nextThreshold(0.5, 'modified'), 0.499);
  assert.equal(nextThreshold(0.5, false), 0.501);
});

test('event detection variants', () => {
  deepEqual(resolveThresholdFromEvent({ data: { kind: 'reset/event', type: 'approval/resolve', modified_by_clinician: 1 } }), { m: 1 });
  assert.equal(resolveThresholdFromEvent({ data: { kind: 'escalation/resolved', m: 0 } }).m, 0);
  assert.equal(resolveThresholdFromEvent(null), null);
  assert.equal(resolveThresholdFromEvent({ data: { kind: 'assistant/message' } }), null);
});

export async function runtimeCheck(ctx, assert) {
  const tools = ctx.tools;
  const defs = await tools.definitions();
  const hasTool = defs.some((d) => (d.name ?? d.tool?.name) === 'medFeedbackThreshold');
  assert.ok(hasTool, 'medFeedbackThreshold tool must be registered');
  const sid = 'runtime-check-' + Date.now() + '-' + Math.random();
  const r1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'g-' + sid, name: 'medFeedbackThreshold', arguments: JSON.stringify({ action: 'get', sessionId: sid }) }],
    signal: new AbortController().signal,
  });
  const h1 = r1.results.find((r) => r.callId === 'g-' + sid);
  assert.ok(h1);
  assert.equal(h1.result.isError, false);
  assert.equal(h1.result.value.theta, 0.5);
  const r2 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'f-' + sid, name: 'medFeedbackThreshold', arguments: JSON.stringify({ action: 'feedback', sessionId: sid, m: 0 }) }],
    signal: new AbortController().signal,
  });
  const h2 = r2.results.find((r) => r.callId === 'f-' + sid);
  assert.equal(h2.result.isError, false);
  assert.ok(h2.result.value.theta > 0.5, 'accepted feedback must raise theta');
  const r3 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'm-' + sid, name: 'medFeedbackThreshold', arguments: JSON.stringify({ action: 'feedback', sessionId: sid, m: 1 }) }],
    signal: new AbortController().signal,
  });
  const h3 = r3.results.find((r) => r.callId === 'm-' + sid);
  assert.equal(h3.result.value.theta, 0.5, 'one modified feedback returns theta to initial');
}