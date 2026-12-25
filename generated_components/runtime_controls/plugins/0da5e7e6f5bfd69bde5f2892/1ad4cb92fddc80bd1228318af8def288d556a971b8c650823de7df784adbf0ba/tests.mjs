// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCallCeilingState, name, inject } from './index.mjs';

test('positive', () => {
  const state = createCallCeilingState({ ceiling: 3, maxTurns: 5 });
  assert.deepEqual(state.admit('s1'), { allowed: true, reason: 'within-budjet', rawCalls: 0, ceiling: 3 });
  assert.deepEqual(state.record('s1'), { allowed: true, reason: 'within-budjet', rawCalls: 1, ceiling: 3 });
  assert.deepEqual(state.record('s1'), { allowed: true, reason: 'within-budjet', rawCalls: 2, ceiling: 3 });
  assert.deepEqual(state.record('s1'), { allowed: false, reason: 'raw-call-ceiling', rawCalls: 3, ceiling: 3 });
  assert.deepEqual(state.admit('s1'), { allowed: false, reason: 'raw-call-ceiling', rawCalls: 3, ceiling: 3 });
  assert.equal(state.count('s1').closed, true);
});

test('negative', () => {
  const state = createCallCeilingState({ ceiling: 3, maxTurns: 5 });
  assert.deepEqual(state.record('s2'), { allowed: true, reason: 'within-budjet', rawCalls: 1, ceiling: 3 });
  assert.deepEqual(state.record('s2'), { allowed: true, reason: 'within-budjet', rawCalls: 2, ceiling: 3 });
  assert.deepEqual(state.count('s2'), { rawCalls: 2, turnsUsed: 0, ceiling: 3, maxTurns: 5, closed: false, reason: null });
});

test('session isolation', () => {
  const state = createCallCeilingState({ ceiling: 2, maxTurns: 3 });
  state.record('a');
  state.record('a');
  assert.equal(state.admit('a').allowed, false);
  assert.deepEqual(state.admit('b'), { allowed: true, reason: 'within-budjet', rawCalls: 0, ceiling: 2 });
});

test('turn exhaustion closes run', () => {
  const state = createCallCeilingState({ ceiling: 10, maxTurns: 2 });
  assert.equal(state.beginTurn('t1').allowed, true);
  assert.equal(state.beginTurn('t1').allowed, true);
  assert.deepEqual(state.beginTurn('t1'), { allowed: false, reason: 'turn-budjet-exhausted', turnsUsed: 2, maxTurns: 2 });
  assert.deepEqual(state.admit('t1'), { allowed: false, reason: 'turn-budjet-exhausted', rawCalls: 0, ceiling: 10 });
});

test('finish sets status', () => {
  const state = createCallCeilingState({ ceiling: 5, maxTurns: 5 });
  state.record('f1');
  assert.deepEqual(state.finish('f1', 'failed'), { rawCalls: 1, turnsUsed: 0, ceiling: 5, maxTurns: 5, closed: true, reason: 'budjet-exhausted' });
});

test('reset clears session', () => {
  const state = createCallCeilingState({ ceiling: 2, maxTurns: 2 });
  state.record('r1');
  state.record('r1');
  state.reset('r1');
  assert.deepEqual(state.count('r1'), { rawCalls: 0, turnsUsed: 0, ceiling: 2, maxTurns: 2, closed: false, reason: null });
});

test('invalid config', () => {
  assert.throws(() => createCallCeilingState({ ceiling: 0, maxTurns: 1 }));
  assert.throws(() => createCallCeilingState({ ceiling: 1, maxTurns: -1 }));
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('medGuardCallCeiling');
  assert.ok(svc, 'medGuardCallCeiling service is provided');
  assert.equal(name, 'med-guard-call-ceiling');
  assert.ok(Array.isArray(inject));
  const sid = 'med-guard-call-ceiling-' + globalThis.crypto.randomUUID();
  assert.deepEqual(svc.admit(sid), { allowed: true, reason: 'within-budjet', rawCalls: 0, ceiling: 48 });
  svc.record(sid);
  svc.record(sid);
  assert.equal(svc.count(sid).rawCalls, 2);
  const hit = await (async () => {
    return null;
  })();
  assert.equal(hit, null);
  svc.reset(sid);
}
