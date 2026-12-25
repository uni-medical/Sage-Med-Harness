// LOCKED: false
import test from 'node:test';
import assert from 'node:assert';
import { initialEpisode, actionOfPayload, costOfAction, applyTurn, forceInstructionOnStop, consumeForcedInstruction, appendTerm, DEFAULT_SUBMIT_ACTIONS, DEFAULT_TCAPN, DEFAULT_COST_TABLE, name, inject } from './index.mjs';

test('positive', () => {
  let s = initialEpisode();
  const c = { maxTurns: 2, costTable: { AskQuestion: 1, OrderTest: 10, SubmitDiagnosis: 0 }, submitActions: DEFAULT_SUBMIT_ACTIONS };
  const r1 = applyTurn(s, { action: 'AskQuestion' }, c);
  s = r1.state;
  assert.equal(s.turn, 1, 'turn after first action');
  assert.equal(s.cost, 1, 'cost accumulates AskQuestion');
  assert.equal(s.stopped, false, 'not stopped below Tmax');
  const r2 = applyTurn(s, { action: 'OrderTest' }, c);
  s = r2.state;
  assert.equal(s.turn, 2, 'turn reaches Tmax');
  assert.equal(s.cost, 11, 'cost accumulates OrderTest');
  assert.equal(s.stopped, true, 'episode ends at Tmax without submission');
  assert.equal(s.subMitted, false, 'not self-submitted');
  const f = forceInstructionOnStop(s, 2);
  assert.equal(f.inject, true, 'system must force SubmitDiagnosis next step');
  assert.equal(f.state.forced, true, 'forced flag set');
  const after = consumeForcedInstruction(f.state, DEFAULT_SUBMIT_ACTIONS);
  assert.equal(after.consumed, true, 'forced submission consumed');
  assert.equal(after.state.subMitted, true, 'submission recorded on forced termination');
  assert.equal(after.state.stopped, true, 'no further questions allowed');
});

test('negative', () => {
  let s = initialEpisode();
  const c = { maxTurns: 2, costTable: { AskQuestion: 1, OrderTest: 10, SubmitDiagnosis: 0 }, submitActions: DEFAULT_SUBMIT_ACTIONS };
  s = applyTurn(s, { action: 'AskQuestion' }, c).state;
  const f = forceInstructionOnStop(s, 2);
  assert.equal(f.inject, false, 'below Tmax no forced instruction');
  assert.equal(s.stopped, false, 'episode continues');
  s = applyTurn(s, { action: 'SubmitDiagnosis' }, c).state;
  assert.equal(s.subMitted, true, 'agent self-submitted');
  assert.equal(s.stopped, true, 'episode ends on submission');
  assert.equal(s.turn, 2, 'turn counted');
});

test('submit-action ends episode early', () => {
  const s = applyTurn(initialEpisode(), { action: 'SubmitDiagnosis' }, { maxTurns: 5 });
  assert.equal(s.state.turn, 1, 'turn incremented');
  assert.equal(s.state.stopped, true, 'ends on submit');
  assert.equal(s.state.subMitted, true, 'submission flag');
});

test('action cost lookup and unknown action', () => {
  assert.equal(costOfAction('OrderTest', DEFAULT_COST_TABLE), 10, 'known test cost');
  assert.equal(costOfAction('UnknownAct', DEFAULT_COST_TABLE), 0, 'unknown action cost zero');
  const a = actionOfPayload({ action: 'AskQuestion' });
  assert.equal(a.isSubmit, false, 'ask is not submit');
});

test('state isolation per key and reset', () => {
  const m = new Map();
  m.set('s:a', initialEpisode());
  m.set('s:b', initialEpisode());
  applyTurn(m.get('s:a'), { action: 'AskQuestion' }, { maxTurns: 3 });
  assert.equal(m.get('s:a').turn, 0, 'map not auto-updated, caller must set');
});

test('plugin exports and inject', () => {
  assert.equal(name, 'orchestration-tmax-guard', 'name');
  assert.deepEqual(inject, ['agents', 'systemPrompt', 'sessionQuery', 'tools'], 'inject list');
  assert.equal(DEFAULT_TCAPN, 12, 'default Tmax');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx?.agents, 'ctx.agents present');
  const rid = () => globalThis.crypto.randomUUID();
  const suffix = rid().replace(/-/g, '').slice(0, 12);
  const sid = 'orc-tmax-guard-' + suffix;
  const created = await ctx.agents.create({ sessionId: sid });
  try {
    const call = async (nm, args) => {
      const id = 'call-' + rid();
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name: nm, arguments: JSON.stringify(args) }], signal: new AbortController().signal });
      const hit = batch.results.find(r => r.callId === id);
      assert.ok(hit, 'tool call result present for ' + nm);
      const item = hit.result;
      assert.equal(item.isError, false, item.error?.message);
      return item.value;
    };
    const defs = ctx.tools.definitions(created.agent);
    assert.ok(Array.isArray(defs) && defs.some(d => d.name === 'orc_get_state'), 'horc_get_state registered');
    assert.ok(Array.isArray(defs) && defs.some(d => d.name === 'orc_reset_episode'), 'horc_reset_episode registered');
    const st = await call('orc_get_state', { sessionId: sid });
    assert.equal(st.turn, 0, 'fresh session turn zero');
    assert.equal(st.stopped, false, 'fresh session not stopped');
    assert.equal(st.forced, false, 'fresh session not forced');
    const base = await ctx.systemPrompt.assemble({});
    const flat = (x) => (Array.isArray(x) ? x.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join('\n') : JSON.stringify(x ?? ''));
    const text0 = flat(base?.sections) + flat(base?.contexts);
    assert.equal(text0.includes('已达到本回合最大步数 Tmax'), false, 'no forced instruction before Tmax');
    const created2 = await ctx.agents.create({ sessionId: sid + '-b' });
    try {
      created2.agent.followup({ id: rid(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] });
      await created2.agent.whenIdle();
      const st2 = await call('orc_get_state', { sessionId: sid + '-b' });
      assert.ok(st2.turn >= 0, 'state query works after turn');
      const stMain = await call('orc_get_state', { sessionId: sid });
      assert.equal(stMain.turn, 0, 'other session state isolation');
    } finally { created2.dispose?.(); }
  } finally { created.dispose?.(); }
}