// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, TOOL_NAME, createCoordinationState, applyCoordinationEvent } from './index.mjs';

function step(state, event) {
  const out = applyCoordinationEvent(state, event);
  assert.equal(out.ok, true, out.reason || 'event rejected');
  return out;
}

test('positive', () => {
  let state = createCoordinationState({ coordinationId: 'pos', switchOn: true, chairId: 'mod', panel: ['p1', 'p2'] });
  const rec = step(state, { type: 'recruit', agents: ['s1'] });
  assert.equal(rec.state.channels.s1, 'shared');
  state = rec.state;
  const brief = step(state, { type: 'brief', briefId: 'Bt-pos', content: 'synthetic evidence brief alpha' });
  state = brief.state;
  assert.equal(state.channels.s1, 'auxiliary');
  assert.deepEqual(brief.routes.map((d) => d.to), ['mod', 'p1', 'p2']);
  assert.equal(brief.routes.some((d) => d.to === 's1'), false);
  const traceBeforeAux = JSON.stringify(state.sharedTrace);
  const aux = step(state, { type: 'message', from: 's1', content: 'synthetic auxiliary assessment' });
  state = aux.state;
  assert.deepEqual(aux.routes, [{ to: 'mod', kind: 'auxiliary-assessment', from: 's1', briefId: null, includesBrief: false }]);
  assert.equal(JSON.stringify(state.sharedTrace), traceBeforeAux);
  assert.deepEqual(state.auxiliaryInputs, [{ from: 's1', content: 'synthetic auxiliary assessment', to: 'mod' }]);
  const shared = step(state, { type: 'message', from: 'p1', content: 'synthetic shared discussion during positive' });
  state = shared.state;
  assert.deepEqual(shared.routes.map((d) => d.to), ['mod', 'p2']);
  assert.equal(shared.routes.some((d) => d.to === 's1'), false);
  assert.deepEqual(state.sharedTrace, [
    { seq: 1, kind: 'evidence-brief', from: null, briefId: 'Bt-pos', content: 'synthetic evidence brief alpha' },
    { seq: 2, kind: 'discussion', from: 'p1', briefId: 'Bt-pos', content: 'synthetic shared discussion during positive' }
  ]);
  assert.equal(state.routes.some((d) => d.to === 's1'), false);
});

test('negative', () => {
  let state = createCoordinationState({ coordinationId: 'neg', switchOn: false, chairId: 'mod', panel: ['p1', 'p2'] });
  const rec = step(state, { type: 'recruit', agents: ['s1'] });
  assert.equal(rec.state.channels.s1, 'shared');
  state = rec.state;
  const brief = step(state, { type: 'brief', briefId: 'Bt-neg', content: 'synthetic evidence brief beta' });
  state = brief.state;
  assert.equal(state.channels.s1, 'shared');
  assert.deepEqual(brief.routes.map((d) => d.to), ['mod', 'p1', 'p2', 's1']);
  assert.equal(brief.routes.some((d) => d.to === 's1' && d.includesBrief === true), true);
  const msg = step(state, { type: 'message', from: 's1', content: 'synthetic specialist discussion while naive' });
  state = msg.state;
  assert.deepEqual(msg.routes.map((d) => d.to), ['mod', 'p1', 'p2']);
  assert.deepEqual(state.auxiliaryInputs, []);
  assert.equal(state.sharedTrace.some((e) => e.kind === 'discussion' && e.from === 's1'), true);
  const panelMsg = step(state, { type: 'message', from: 'p1', content: 'synthetic panel reply while naive' });
  assert.deepEqual(panelMsg.routes.map((d) => d.to), ['mod', 'p2', 's1']);
  assert.equal(panelMsg.routes.some((d) => d.to === 's1'), true);
});

test('switch-must-be-explicit', () => {
  const state = createCoordinationState({ coordinationId: 'cfg' });
  const noSwitch = applyCoordinationEvent(state, { type: 'configure', chairId: 'mod', panel: ['p1'] });
  assert.equal(noSwitch.ok, false);
  assert.equal(noSwitch.reason, 'missing required config: switchOn');
  const noRoute = applyCoordinationEvent(state, { type: 'recruit', agents: ['s1'] });
  assert.equal(noRoute.ok, false);
  assert.equal(noRoute.reason, 'missing required config: switchOn');
  const cfg = step(state, { type: 'configure', switchOn: false, chairId: 'mod', panel: ['p1'] });
  assert.equal(cfg.state.switchOn, false);
});

test('no-brief-keeps-naive', () => {
  let state = createCoordinationState({ coordinationId: 'nobrief', switchOn: true, chairId: 'mod', panel: ['p1'] });
  const rec = step(state, { type: 'recruit', agents: ['s1'] });
  state = rec.state;
  assert.equal(state.channels.s1, 'shared');
  const msg = step(state, { type: 'message', from: 's1', content: 'synthetic no-brief specialist message' });
  assert.deepEqual(msg.routes.map((d) => d.to), ['mod', 'p1']);
  assert.equal(msg.routes.every((d) => d.includesBrief === false && d.briefId === null), true);
  assert.deepEqual(msg.state.auxiliaryInputs, []);
  assert.equal(msg.state.sharedTrace.some((e) => e.from === 's1' && e.kind === 'discussion'), true);
});

test('turn-end-resets-new-recruits', () => {
  let state = createCoordinationState({ coordinationId: 'turn', switchOn: true, chairId: 'mod', panel: ['p1'] });
  state = step(state, { type: 'recruit', agents: ['s1'] }).state;
  const ended = step(state, { type: 'turn/end' });
  state = ended.state;
  assert.deepEqual(state.recruitsThisTurn, []);
  assert.equal(state.channels.s1, 'shared');
  const brief = step(state, { type: 'brief', briefId: 'Bt-turn', content: 'synthetic brief after turn end' });
  state = brief.state;
  assert.deepEqual(brief.routes.map((d) => d.to), ['mod', 'p1', 's1']);
  assert.equal(state.channels.s1, 'shared');
  const msg = step(state, { type: 'message', from: 's1', content: 'synthetic specialist message after naive brief' });
  assert.deepEqual(msg.routes.map((d) => d.to), ['mod', 'p1']);
  assert.equal(msg.state.sharedTrace.some((e) => e.from === 's1'), true);
});

test('recruit-after-brief-is-isolated-when-enabled', () => {
  let state = createCoordinationState({ coordinationId: 'after', switchOn: true, chairId: 'mod', panel: ['p1'] });
  state = step(state, { type: 'brief', briefId: 'Bt-before', content: 'synthetic brief before recruit' }).state;
  const rec = step(state, { type: 'recruit', agents: ['s1'] });
  state = rec.state;
  assert.equal(state.channels.s1, 'auxiliary');
  assert.deepEqual(rec.routes, []);
  const aux = step(state, { type: 'message', from: 's1', content: 'synthetic late aux' });
  assert.deepEqual(aux.routes, [{ to: 'mod', kind: 'auxiliary-assessment', from: 's1', briefId: null, includesBrief: false }]);
});

test('recruit-after-brief-gets-brief-when-disabled', () => {
  let state = createCoordinationState({ coordinationId: 'after-off', switchOn: false, chairId: 'mod', panel: ['p1'] });
  state = step(state, { type: 'brief', briefId: 'Bt-naive', content: 'synthetic naive prior brief' }).state;
  const rec = step(state, { type: 'recruit', agents: ['s1'] });
  assert.equal(rec.state.channels.s1, 'shared');
  assert.deepEqual(rec.routes, [{ to: 's1', kind: 'evidence-brief', from: null, briefId: 'Bt-naive', includesBrief: true }]);
});

test('switch-toggle-before-brief-changes-route', () => {
  let on = createCoordinationState({ coordinationId: 'toggle-on', switchOn: false, chairId: 'mod', panel: ['p1'] });
  on = step(on, { type: 'recruit', agents: ['s1'] }).state;
  const cfgOn = step(on, { type: 'configure', switchOn: true });
  const nextOn = step(cfgOn.state, { type: 'brief', briefId: 'Bt-on', content: 'synthetic toggled on brief' });
  assert.equal(nextOn.state.channels.s1, 'auxiliary');
  assert.equal(nextOn.routes.some((d) => d.to === 's1'), false);

  let off = createCoordinationState({ coordinationId: 'toggle-off', switchOn: true, chairId: 'mod', panel: ['p1'] });
  off = step(off, { type: 'recruit', agents: ['s1'] }).state;
  const cfgOff = step(off, { type: 'configure', switchOn: false });
  const nextOff = step(cfgOff.state, { type: 'brief', briefId: 'Bt-off', content: 'synthetic toggled off brief' });
  assert.equal(nextOff.state.channels.s1, 'shared');
  assert.equal(nextOff.routes.some((d) => d.to === 's1'), true);
});

test('missing-chair-stops-auxiliary-delivery', () => {
  let state = createCoordinationState({ coordinationId: 'nochair', switchOn: true, panel: ['p1'] });
  state = step(state, { type: 'recruit', agents: ['s1'] }).state;
  const brief = step(state, { type: 'brief', briefId: 'Bt-nochair', content: 'synthetic brief without chair' });
  state = brief.state;
  assert.deepEqual(brief.routes.map((d) => d.to), ['p1']);
  const rejected = applyCoordinationEvent(state, { type: 'message', from: 's1', content: 'synthetic assessment without chair' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'missing required config: chairId');
  assert.deepEqual(rejected.state.auxiliaryInputs, []);
});

test('invalid-input-rejected', () => {
  let state = createCoordinationState({ coordinationId: 'invalid', switchOn: true, chairId: 'mod', panel: ['p1'] });
  state = step(state, { type: 'recruit', agents: ['s1'] }).state;
  const unknown = applyCoordinationEvent(state, { type: 'message', from: 'xg', content: 'synthetic unknown agent message' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'unknown agent: xg');
  assert.equal(unknown.state.routes.length, state.routes.length);
  assert.throws(() => applyCoordinationEvent(state, { type: 'brief', content: 'missing brief id' }), Error);
  assert.throws(() => applyCoordinationEvent(state, { type: 'recruit', agents: 's2' }), Error);
  assert.throws(() => createCoordinationState({ switchOn: 'yes' }), Error);
  assert.throws(() => createCoordinationState({ switchOn: true, panel: ['p1', ''] }), Error);
});

test('plugin-exports', () => {
  assert.equal(name, 'med-indep-channel-coordination');
  assert.equal(Array.isArray(inject), true);
  assert.equal(inject.includes('tools'), true);
  assert.equal(TOOL_NAME, 'medIndepChannelRoute');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'tools service unavailable');
  const newId = () => globalThis.crypto.randomUUID();
  const callTool = async (args) => {
    const callId = newId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message);
    return item.value;
  };

  const missingId = 'rc-missing-' + newId();
  const missing = await callTool({ action: 'configure', coordinationId: missingId, chairId: 'rmod', panel: ['rp1'] });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing required config: switchOn');

  const posId = 'rc-pos-' + newId();
  const posCfg = await callTool({ action: 'configure', coordinationId: posId, switchOn: true, chairId: 'rmod', panel: ['rp1', 'rp2'] });
  assert.equal(posCfg.ok, true, posCfg.reason);
  const posRec = await callTool({ action: 'recruit', coordinationId: posId, agents: ['rs1'] });
  assert.equal(posRec.ok, true, posRec.reason);
  const posBrief = await callTool({ action: 'brief', coordinationId: posId, briefId: 'rBt-pos', content: 'synthetic runtime positive brief' });
  assert.equal(posBrief.ok, true, posBrief.reason);
  assert.equal(posBrief.routes.map((d) => d.to).join(','), 'rmod,rp1,rp2');
  assert.equal(posBrief.routes.some((d) => d.to === 'rs1'), false);
  const posAux = await callTool({ action: 'message', coordinationId: posId, from: 'rs1', content: 'synthetic runtime auxiliary assessment' });
  assert.equal(posAux.ok, true, posAux.reason);
  assert.equal(posAux.routes.length, 1);
  assert.equal(posAux.routes[0].to, 'rmod');
  assert.equal(posAux.routes[0].kind, 'auxiliary-assessment');
  assert.equal(posAux.state.sharedTrace.some((e) => e.from === 'rs1'), false);
  assert.equal(posAux.state.auxiliaryInputs.length, 1);
  const posShared = await callTool({ action: 'message', coordinationId: posId, from: 'rp1', content: 'synthetic runtime shared message' });
  assert.equal(posShared.ok, true, posShared.reason);
  assert.equal(posShared.routes.map((d) => d.to).join(','), 'rmod,rp2');
  assert.equal(posShared.routes.some((d) => d.to === 'rs1'), false);
  const posSnap = await callTool({ action: 'snapshot', coordinationId: posId });
  assert.equal(posSnap.exists, true);
  assert.equal(posSnap.state.routes.some((d) => d.to === 'rs1'), false);

  const negId = 'rc-neg-' + newId();
  const negCfg = await callTool({ action: 'configure', coordinationId: negId, switchOn: false, chairId: 'rmod', panel: ['rp1', 'rp2'] });
  assert.equal(negCfg.ok, true, negCfg.reason);
  await callTool({ action: 'recruit', coordinationId: negId, agents: ['rs1'] });
  const negBrief = await callTool({ action: 'brief', coordinationId: negId, briefId: 'rBt-neg', content: 'synthetic runtime negative brief' });
  assert.equal(negBrief.ok, true, negBrief.reason);
  assert.equal(negBrief.routes.map((d) => d.to).join(','), 'rmod,rp1,rp2,rs1');
  const negMsg = await callTool({ action: 'message', coordinationId: negId, from: 'rs1', content: 'synthetic runtime naive discussion' });
  assert.equal(negMsg.ok, true, negMsg.reason);
  assert.equal(negMsg.routes.map((d) => d.to).join(','), 'rmod,rp1,rp2');
  assert.equal(negMsg.state.auxiliaryInputs.length, 0);
  assert.equal(negMsg.state.sharedTrace.some((e) => e.from === 'rs1'), true);
  const negPanel = await callTool({ action: 'message', coordinationId: negId, from: 'rp1', content: 'synthetic runtime naive reply' });
  assert.equal(negPanel.routes.some((d) => d.to === 'rs1'), true);

  const turnId = 'rc-turn-' + newId();
  await callTool({ action: 'configure', coordinationId: turnId, switchOn: true, chairId: 'rmod', panel: ['rp1'] });
  await callTool({ action: 'recruit', coordinationId: turnId, agents: ['rs1'] });
  const turnEnd = await callTool({ action: 'turnEnd', coordinationId: turnId });
  assert.equal(turnEnd.ok, true, turnEnd.reason);
  assert.equal(turnEnd.state.recruitsThisTurn.length, 0);
  const turnBrief = await callTool({ action: 'brief', coordinationId: turnId, briefId: 'rBt-turn', content: 'synthetic runtime turn brief' });
  assert.equal(turnBrief.routes.some((d) => d.to === 'rs1'), true);
}