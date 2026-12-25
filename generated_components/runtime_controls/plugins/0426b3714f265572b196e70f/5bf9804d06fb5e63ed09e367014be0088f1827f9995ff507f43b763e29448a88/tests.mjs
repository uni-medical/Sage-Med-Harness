// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, evaluateStopOnCompletion, isCompletionRecord, name, inject } from './index.mjs';

test('evaluateStopOnCompletion: enabled and sufficiently equipped stops', () => {
  assert.deepEqual(evaluateStopOnCompletion({ enabled: true, sufficientlyEquipped: true }), { stop: true, reason: 'sufficiently-equipped' });
});

test('evaluateStopOnCompletion: disabled does not stop', () => {
  assert.deepEqual(evaluateStopOnCompletion({ enabled: false, sufficientlyEquipped: true }), { stop: false, reason: 'disabled' });
});

test('evaluateStopOnCompletion: not sufficiently equipped does not stop', () => {
  assert.deepEqual(evaluateStopOnCompletion({ enabled: true, sufficientlyEquipped: false }), { stop: false, reason: 'not-sufficiency-confirmed' });
});

test('evaluateStopOnCompletion: default enabled when omitted', () => {
  assert.deepEqual(evaluateStopOnCompletion({ sufficientlyEquipped: true }), { stop: true, reason: 'sufficiently-equipped' });
});

test('isCompletionRecord recognizes only true flag', () => {
  assert.equal(isCompletionRecord({ sufficientlyEquipped: true }), true);
  assert.equal(isCompletionRecord({ sufficientlyEquipped: false }), false);
  assert.equal(isCompletionRecord(null), false);
  assert.equal(isCompletionRecord('x'), false);
});

test('plugin metadata', () => {
  assert.equal(name, 'equipped-session-stop');
  assert.deepEqual(inject, ['agents', 'tools', 'sessionQuery']);
});

// positive: enabled completion tool records stop and cancels agent
test('positive', async () => {
  const registered = [];
  const events = [];
  const guards = [];
  const cancelled = [];
  const ctx = {
    agents: { get: () => undefined },
    tools: {
      register: (def) => registered.push(def),
      guard: (fn) => { guards.push(fn); return () => {}; },
    },
    sessionQuery: { readSession: async () => [] },
    on: (type, handler) => { events.push({ type, handler }); },
    effect: (fn) => { fn(); },
  };
  apply(ctx, { enabled: true });
  const tool = registered.find((d) => d.name === 'equippedSessionStop/report-completion');
  assert.ok(tool);
  const agent = { id: 'sess-pos', cancel: () => cancelled.push('cancel'), steer: () => cancelled.push('steer') };
  const result = await tool.execute({ sufficientlyEquipped: true }, { agent });
  assert.equal(result.stopped, true);
  assert.equal(result.recorded, true);
  assert.equal(result.sessionId, 'sess-pos');
  assert.ok(cancelled.includes('cancel'));
  const guard = guards[0];
  assert.equal(typeof guard({ agent, name: 'any' }), 'string');
});

// negative: disabled completion tool records nothing and does not cancel
test('negative', async () => {
  const registered = [];
  const cancelled = [];
  const ctx = {
    agents: { get: () => undefined },
    tools: { register: (def) => registered.push(def), guard: () => () => {} },
    sessionQuery: { readSession: async () => [] },
    on: () => {},
    effect: (fn) => { fn(); },
  };
  apply(ctx, { enabled: false });
  const tool = registered.find((d) => d.name === 'equippedSessionStop/report-completion');
  const agent = { id: 'sess-neg', cancel: () => cancelled.push('cancel'), steer: () => cancelled.push('steer') };
  const result = await tool.execute({ sufficientlyEquipped: true }, { agent });
  assert.equal(result.stopped, false);
  assert.equal(result.recorded, false);
  assert.equal(cancelled.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'equippedSessionStop/report-completion';
  const handle = await ctx.agents.create({ sessionId: `equipped-stop-probe-${globalThis.crypto.randomUUID()}` });
  let negativeHandle;
  try {
    const agent = handle.agent;
    const defs = ctx.tools.definitions();
    const def = defs.find((d) => d.name === toolName);
    assert.ok(def, 'completion tool should be registered');
    const id = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: true }) }],
      signal: new AbortController().signal,
      agent,
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.stopped, true);
    assert.equal(item.value.sessionId, agent.id);
    negativeHandle = await ctx.agents.create({ sessionId: `equipped-stop-probe-${globalThis.crypto.randomUUID()}` });
    const negativeAgent = negativeHandle.agent;
    const negativeId = globalThis.crypto.randomUUID();
    const nextBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: negativeId, name: toolName, arguments: JSON.stringify({ sufficientlyEquipped: false }) }],
      signal: new AbortController().signal,
      agent: negativeAgent,
    });
    const hit2 = nextBatch.results.find((r) => r.callId === negativeId);
    assert.ok(hit2);
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
    assert.equal(hit2.result.value.stopped, false);
  } finally {
    await handle.dispose();
    if (negativeHandle) await negativeHandle.dispose();
  }
}
