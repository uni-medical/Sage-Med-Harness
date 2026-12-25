// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createControlState,
  registerSyntheticSession,
  activateSyntheticSession,
  decideStopSignal,
  commitSessionInterrupted,
  sessionStatus
} from './index.mjs';

test('positive', () => {
  const initial = createControlState({ enabled: true, syntheticSessionIds: ['synthetic-pos'] });
  const active = activateSyntheticSession(initial, 'synthetic-pos');
  const before = sessionStatus(active, 'synthetic-pos');
  assert.equal(before.active, true);
  assert.equal(before.interrupted, false);
  const decision = decideStopSignal(active, 'synthetic-pos');
  assert.equal(decision.interrupt, true, decision.reason);
  const stopped = commitSessionInterrupted(active, 'synthetic-pos');
  const after = sessionStatus(stopped, 'synthetic-pos');
  assert.equal(after.interrupted, true);
  assert.equal(after.active, false);
  assert.equal(after.status, 'interrupted');
  assert.equal(stopped.activeSessionId, null);
});

test('negative', () => {
  const disabled = createControlState({ enabled: false, syntheticSessionIds: ['synthetic-neg'] });
  const active = activateSyntheticSession(disabled, 'synthetic-neg');
  const decision = decideStopSignal(active, 'synthetic-neg');
  assert.equal(decision.interrupt, false);
  assert.equal(decision.reason, 'control-disabled');
  const unchanged = decision.interrupt ? commitSessionInterrupted(active, 'synthetic-neg') : active;
  const status = sessionStatus(unchanged, 'synthetic-neg');
  assert.equal(status.enabled, false);
  assert.equal(status.active, true);
  assert.equal(status.interrupted, false);
});

test('registered session is not active until a synthetic session event', () => {
  const base = createControlState({ enabled: true });
  const registered = registerSyntheticSession(base, 'synthetic-waiting');
  assert.equal(sessionStatus(registered, 'synthetic-waiting').registered, true);
  assert.equal(sessionStatus(registered, 'synthetic-waiting').active, false);
  const decision = decideStopSignal(registered, 'synthetic-waiting');
  assert.equal(decision.interrupt, false);
  assert.equal(decision.reason, 'not-active-session');
});

test('only the active synthetic session is interrupted and other sessions stay unchanged', () => {
  let state = createControlState({ enabled: true, syntheticSessionIds: ['synthetic-a', 'synthetic-b'] });
  state = activateSyntheticSession(state, 'synthetic-a');
  state = activateSyntheticSession(state, 'synthetic-b');
  const decisionA = decideStopSignal(state, 'synthetic-a');
  assert.equal(decisionA.interrupt, false);
  assert.equal(decisionA.reason, 'not-active-session');
  const decisionB = decideStopSignal(state, 'synthetic-b');
  assert.equal(decisionB.interrupt, true);
  const after = commitSessionInterrupted(state, 'synthetic-b');
  const statusA = sessionStatus(after, 'synthetic-a');
  const statusB = sessionStatus(after, 'synthetic-b');
  assert.equal(statusA.interrupted, false);
  assert.equal(statusA.active, false);
  assert.equal(statusB.interrupted, true);
  assert.equal(statusB.active, false);
  assert.equal(after.activeSessionId, null);
});

test('interrupted session cannot be reactivated and repeated stop is ignored', () => {
  let state = createControlState({ enabled: true, syntheticSessionIds: ['synthetic-c'] });
  state = activateSyntheticSession(state, 'synthetic-c');
  state = commitSessionInterrupted(state, 'synthetic-c');
  const afterEvent = activateSyntheticSession(state, 'synthetic-c');
  assert.equal(afterEvent.activeSessionId, null);
  assert.equal(sessionStatus(afterEvent, 'synthetic-c').active, false);
  assert.equal(sessionStatus(afterEvent, 'synthetic-c').interrupted, true);
  const decision = decideStopSignal(afterEvent, 'synthetic-c');
  assert.equal(decision.interrupt, false);
  assert.equal(decision.reason, 'already-interrupted');
});

test('unregistered session is never interrupted', () => {
  const state = createControlState({ enabled: true, syntheticSessionIds: ['synthetic-known'] });
  const active = activateSyntheticSession(state, 'synthetic-known');
  const decision = decideStopSignal(active, 'synthetic-unknown');
  assert.equal(decision.interrupt, false);
  assert.equal(decision.reason, 'not-synthetic-session');
  assert.equal(sessionStatus(active, 'synthetic-unknown').registered, false);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx.tools?.execute === 'function', 'ctx.tools.execute is required');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create is required');
  const suffix = globalThis.crypto.randomUUID();
  const sessionId = `synthetic-control-${suffix}`;
  const signal = new AbortController().signal;

  const callTool = async (input, agent) => {
    const callId = `probe-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'sessionInterruptControl', arguments: JSON.stringify(input) }],
      ...(agent ? { agent } : {}),
      signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'sessionInterruptControl result is missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  let created = null;
  try {
    let result = await callTool({ action: 'setEnabled', enabled: false });
    assert.equal(result.ok, true);
    assert.equal(result.enabled, false);

    result = await callTool({ action: 'registerSession', sessionId });
    assert.equal(result.ok, true);
    assert.equal(result.registered, true);
    assert.equal(result.interrupted, false);

    created = await ctx.agents.create({ sessionId, meta: { synthetic: true } });
    assert.ok(created && created.agent, 'synthetic agent was not created');
    await Promise.resolve();

    result = await callTool({ action: 'status', sessionId });
    assert.equal(result.active, true, 'synthetic session should be active after host creation');
    assert.equal(result.interrupted, false);

    result = await callTool({ action: 'stop', sessionId }, created.agent);
    assert.equal(result.interrupted, false);
    assert.equal(result.reason, 'control-disabled');

    result = await callTool({ action: 'setEnabled', enabled: true });
    assert.equal(result.ok, true);
    assert.equal(result.enabled, true);

    result = await callTool({ action: 'stop', sessionId }, created.agent);
    assert.equal(result.interrupted, true);
    assert.equal(result.cancelled, true);
    assert.equal(result.control?.status, 'interrupted');

    result = await callTool({ action: 'status', sessionId });
    assert.equal(result.interrupted, true);
    assert.equal(result.active, false);
    assert.equal(result.status, 'interrupted');
  } finally {
    try { await callTool({ action: 'setEnabled', enabled: false }); } catch {}
    if (created && typeof created.dispose === 'function') {
      try { await Promise.resolve(created.dispose()); } catch {}
    }
  }
}
