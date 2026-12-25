// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, gateDecision, parseVerdict, extractVerdict, executeGate } from './index.mjs';

test('positive', async () => {
  const calls = [];
  const agent = { cancel: () => { calls.push('cancel'); } };
  const result = await executeGate(agent, 'Reflect[right]', true);
  assert.equal(result.action, 'stop');
  assert.equal(result.stopRequested, true);
  assert.deepEqual(calls, ['cancel']);
});

test('negative', async () => {
  const calls = [];
  const agent = { cancel: () => { calls.push('cancel'); } };
  const disabled = await executeGate(agent, 'Reflect[right]', false);
  assert.equal(disabled.action, 'continue');
  assert.equal(disabled.stopRequested, false);
  assert.equal(disabled.gated, false);
  assert.deepEqual(calls, []);
  const wrong = await executeGate(agent, 'Reflect[wrong]', true);
  assert.equal(wrong.action, 'continue');
  assert.equal(wrong.stopRequested, false);
  assert.deepEqual(calls, []);
});

test('parse-verdict', () => {
  assert.equal(parseVerdict('Reflect[right]'), 'right');
  assert.equal(parseVerdict('Reflect[wrong]'), 'wrong');
  assert.equal(parseVerdict(' right '), 'right');
  assert.equal(parseVerdict('Reflect[maybe]'), null);
  assert.equal(parseVerdict('Reflect[right] extra'), null);
  assert.equal(parseVerdict(null), null);
});

test('gate-decision', () => {
  assert.equal(gateDecision('Reflect[right]', true).action, 'stop');
  assert.equal(gateDecision('Reflect[wrong]', true).action, 'continue');
  assert.equal(gateDecision('Reflect[right]', false).action, 'continue');
  assert.equal(gateDecision('Reflect[unknown]', true).accepted, false);
});

test('extract-verdict', () => {
  assert.equal(extractVerdict({ type: 'review/verdict', data: { verdict: 'Reflect[right]' } }), 'Reflect[right]');
  assert.equal(extractVerdict({ type: 'review/verdict', data: { content: [{ type: 'text', text: 'Reflect[wrong]' }] } }), 'Reflect[wrong]');
  assert.equal(extractVerdict({ type: 'session/event', verdict: 'Reflect[right]' }), 'Reflect[right]');
  assert.equal(extractVerdict({ type: 'user/message', data: { content: 'Reflect[right]' } }), null);
  assert.equal(extractVerdict(null), null);
});

test('invalid-verdict-does-not-stop', async () => {
  const calls = [];
  const result = await executeGate({ cancel: () => { calls.push('cancel'); } }, 'Reflect[maybe]', true);
  assert.equal(result.accepted, false);
  assert.equal(result.action, 'continue');
  assert.equal(result.stopRequested, false);
  assert.deepEqual(calls, []);
});

test('missing-agent-does-not-claim-stop', async () => {
  const result = await executeGate(null, 'Reflect[right]', true);
  assert.equal(result.action, 'stop');
  assert.equal(result.stopRequested, false);
  assert.equal(result.stopError, 'no-active-agent');
});

test('cancel-failure-does-not-claim-stop', async () => {
  const result = await executeGate({ cancel: async () => { throw new Error('cancel failed'); } }, 'Reflect[right]', true);
  assert.equal(result.action, 'stop');
  assert.equal(result.stopRequested, false);
  assert.equal(result.stopError, 'cancel failed');
});

export async function runtimeCheck(ctx, assert) {
  const held = [];
  const prefix = globalThis.crypto.randomUUID();
  try {
    const make = async (label) => {
      const sessionId = 'reviewer-verdict-gate-' + prefix + '-' + label;
      const created = await ctx.agents.create({ sessionId });
      held.push(created);
      assert.ok(created && created.agent, 'agent created');
      return created.agent;
    };
    const rightAgent = await make('right');
    const defs = ctx.tools.definitions(rightAgent);
    assert.ok(Array.isArray(defs), 'definitions returns array');
    assert.ok(defs.some((item) => item && item.name === name), 'gate tool is registered');
    assert.equal(typeof rightAgent.cancel, 'function', 'agent exposes cancel');
    const rightCallId = 'right-' + prefix;
    const rightBatch = await ctx.tools.execute({
      agent: rightAgent,
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: rightCallId, name, arguments: JSON.stringify({ verdict: 'Reflect[right]' }) }]
    });
    const rightHit = rightBatch.results.find((entry) => entry.callId === rightCallId);
    assert.ok(rightHit, 'right result exists');
    assert.equal(rightHit.result.isError, false, rightHit.result.error?.message);
    assert.equal(rightHit.result.value.action, 'stop');
    assert.equal(rightHit.result.value.stopRequested, true);
    const wrongAgent = await make('wrong');
    const wrongCallId = 'wrong-' + prefix;
    const wrongBatch = await ctx.tools.execute({
      agent: wrongAgent,
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: wrongCallId, name, arguments: JSON.stringify({ verdict: 'Reflect[wrong]' }) }]
    });
    const wrongHit = wrongBatch.results.find((entry) => entry.callId === wrongCallId);
    assert.ok(wrongHit, 'wrong result exists');
    assert.equal(wrongHit.result.isError, false, wrongHit.result.error?.message);
    assert.equal(wrongHit.result.value.action, 'continue');
    assert.equal(wrongHit.result.value.stopRequested, false);
    const off = gateDecision('Reflect[right]', false);
    assert.equal(off.action, 'continue');
  } finally {
    for (const item of held) {
      try { if (item && typeof item.dispose === 'function') await item.dispose(); } catch {}
    }
  }
}