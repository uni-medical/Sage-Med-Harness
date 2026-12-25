// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as mod from './index.mjs';

const { verifyIdentity, mergeTasks, removeExpiredTasks, shouldSummarize, summarizeDialogue, buildPrimaryPrompt, processTurn, initialState, apply } = mod;

test('positive', () => {
  let st = initialState({ phis: ['PATIENT: Jane Doe, DOB 1990'] });
  st = { ...st, identity: { verified: false, retries: 0, terminated: false } };
  const before = buildPrimaryPrompt(st, {});
  assert.ok(!before.includes('Jane Doe'), 'PHI must not appear before verification');
  const v = verifyIdentity(st, { name: 'Jane Doe' }, { name: 'Jane Doe' }, { maxIdentityRetries: 3 });
  assert.equal(v.verified, true);
  const after = buildPrimaryPrompt({ ...st, identity: { verified: true, retries: 0, terminated: false } }, {});
  assert.ok(after.includes('Jane Doe'), 'PHI appears after verification');
  const res = mergeTasks({ tasks: { completed: [], pending: [{ id: 't1', text: 'ask', priority: 1 }] } }, [{ id: 't1', text: 'urgent human', priority: 'human-intervention' }], 'checklist', 1, 2);
  const winner = res.pending.find(t => t.id === 't1');
  assert.ok(winner, 'conflicted task should remain pending after merge');
  assert.equal(winner.priority, 'human-intervention');
  const summ = summarizeDialogue([{ from: 'patient', text: 'hello' }, { from: 'agent', text: 'follow-up: re-schedule' }], 100, null);
  assert.equal(summ.followUp.length, 1);
});

test('negative', () => {
  const st = initialState({ phis: ['SSN: 123-45-6789'], tasks: { completed: [], pending: [{ id: 't1', text: 'confirm', priority: 1, expiresAt: 5 }] } });
  assert.equal(buildPrimaryPrompt(st, {}).includes('123-45-6789'), false);
  const res = mergeTasks(st, [{ id: 't1', text: 'confirm', priority: 1, expiresAt: 5 }], 'checklist', 1, 2);
  assert.equal(res.pending.length, 1);
  assert.equal(res.removed.length, 0);
  const r = processTurn(initialState({}), null, {});
  assert.equal(r.state.terminated, false);
  assert.equal(r.state.identity.verified, false);
  assert.equal(shouldSummarize([{ text: 'short' }], 100), false);
});

test('identity retry termination', () => {
  let st = initialState({});
  let v;
  for (let i = 0; i < 3; i++) {
    v = verifyIdentity(st, { name: 'Wrong' }, { name: 'Jane Doe' }, { maxIdentityRetries: 3 });
    st = { ...st, identity: { ...st.identity, verified: v.verified, retries: v.retries, terminated: v.terminated } };
    assert.equal(v.response.includes('Jane Doe'), false, 'response must be non-PHI');
  }
  assert.equal(v.terminated, true);
});

test('task expiry', () => {
  const r = removeExpiredTasks([{ id: 'a', expiresAt: 1 }, { id: 'b', expiresAt: 9 }], 5, 2);
  assert.equal(r.removed.length, 1);
  assert.equal(r.keep.length, 1);
});

test('summary length bounded', () => {
  const summ = summarizeDialogue([{ from: 'patient', text: 'x'.repeat(500) }], 100, null);
  assert.ok(summ.text.length <= 100);
  assert.ok(Array.isArray(summ.followUp));
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'pol-runtime-' + Math.random().toString(36).slice(2);
  const defs = ctx.tools.definitions ? ctx.tools.definitions() : [];
  assert.ok(defs.some(d => d.name === 'polArisTurn'), 'tool registered');
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: 'c1', name: 'polArisTurn', arguments: JSON.stringify({ sessionId: sid, text: 'hi', role: 'user', tasks: [{ id: 'k1', text: 'confirm date' }] }) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(r => r.callId === 'c1');
  assert.ok(hit);
  assert.equal(hit.result.isError, false, hit.result.error && hit.result.error.message);
  const value = hit.result.value;
  assert.equal(value.turn, 1);
  assert.ok(value.pending.includes('k1'));
  assert.ok(!value.prompt.includes('PHI'), 'no PHI before verification');
  const svc = ctx.reflect.get('polArisOrchestration');
  assert.ok(svc, 'service available');
  const st = svc.getState(sid);
  assert.equal(st.turn, 1);
  svc.reset(sid);
}
