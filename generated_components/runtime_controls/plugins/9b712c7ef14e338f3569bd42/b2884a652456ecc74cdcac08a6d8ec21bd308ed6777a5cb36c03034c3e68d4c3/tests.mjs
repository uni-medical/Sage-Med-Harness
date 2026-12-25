// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ori } from './index.mjs';

const initial = {
  n: 5,
  deltaN: 1,
  maxRollbacks: 3,
  rollbackCount: 0,
  pendingRollback: false,
  completed: false,
  exhausted: false
};

test('positive', () => {
  const first = ori({ ...initial }, []);
  assert.equal(first.decision, 'rollback');
  assert.equal(first.allowNext, false);
  assert.equal(first.state.n, 6);
  assert.equal(first.state.rollbackCount, 1);
  assert.equal(first.state.pendingRollback, true);
  assert.equal(first.state.completed, false);
  const second = ori(first.state, ['D1']);
  assert.equal(second.decision, 'proceed');
  assert.equal(second.allowNext, true);
  assert.equal(second.state.n, 6);
  assert.equal(second.state.rollbackCount, 1);
  assert.equal(second.state.pendingRollback, false);
  assert.equal(second.state.completed, true);
});

test('negative', () => {
  const result = ori({ ...initial }, [], false);
  assert.equal(result.decision, 'baseline');
  assert.equal(result.allowNext, true);
  assert.equal(result.state.n, 5);
  assert.equal(result.state.rollbackCount, 0);
  assert.equal(result.state.pendingRollback, false);
  assert.equal(result.state.completed, false);
});

test('nonempty candidates proceed without rollback', () => {
  const result = ori({ ...initial }, ['D1']);
  assert.equal(result.decision, 'proceed');
  assert.equal(result.allowNext, true);
  assert.equal(result.state.n, 5);
  assert.equal(result.state.rollbackCount, 0);
});

test('custom delta and safety cap halt instead of looping forever', () => {
  const start = { ...initial, deltaN: 2, maxRollbacks: 1 };
  const first = ori(start, []);
  assert.equal(first.decision, 'rollback');
  assert.equal(first.state.n, 7);
  assert.equal(first.state.rollbackCount, 1);
  const second = ori(first.state, []);
  assert.equal(second.decision, 'halt');
  assert.equal(second.allowNext, false);
  assert.equal(second.state.n, 7);
  assert.equal(second.state.rollbackCount, 1);
  assert.equal(second.state.pendingRollback, false);
  assert.equal(second.state.exhausted, true);
});

test('candidates must be an array', () => {
  assert.throws(() => ori({ ...initial }, null), /array/i);
});

export async function runtimeCheck(ctx, assert) {
  const sessionId = 'med-orch-rollback-check-' + globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('medOrchRollback');
  assert.ok(service, 'medOrchRollback service is registered');
  let created;
  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created?.agent, 'agent is created');
    assert.equal(service.getRun(sessionId), null, 'no run state before self-reflection');
    const signal = new AbortController().signal;
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'med-orch-rollback-step', arguments: JSON.stringify({ candidates: [] }) }],
      signal,
      agent: created.agent
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'tool call result exists');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.decision, 'rollback');
    assert.equal(item.value.allowNext, false);
    assert.equal(item.value.state.n, 6);
    assert.equal(item.value.state.pendingRollback, true);
    assert.equal(service.getRun(sessionId)?.state?.pendingRollback, true);
    const callId2 = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId2, name: 'med-orch-rollback-step', arguments: JSON.stringify({ candidates: ['candidate-A'] }) }],
      signal,
      agent: created.agent
    });
    const hit2 = batch2.results.find(r => r.callId === callId2);
    assert.ok(hit2, 'second tool call result exists');
    const item2 = hit2.result;
    assert.equal(item2.isError, false, item2.error?.message);
    assert.equal(item2.value.decision, 'proceed');
    assert.equal(item2.value.allowNext, true);
    assert.equal(item2.value.state.n, 6);
    assert.equal(service.getRun(sessionId), null, 'run state cleared after nonempty candidates');
  } finally {
    try { service?.clearRun?.(sessionId); } catch {}
    if (created && typeof created.dispose === 'function') {
      try { await created.dispose(); } catch {}
    }
  }
}
