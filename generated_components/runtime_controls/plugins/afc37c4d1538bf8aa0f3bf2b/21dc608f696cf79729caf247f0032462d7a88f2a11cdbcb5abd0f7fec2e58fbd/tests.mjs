// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGateState,
  evaluateGateEntry,
  registerWindow,
  recordVerdict,
  setGateActive,
  acceptWindow,
  readGateState,
  FPWG_TOOLS
} from './index.mjs';

test('positive', () => {
  const state = createGateState({ active: true });
  registerWindow(state, { windowId: 'pos-w-fp', frames: ['pos-f-fp'], boxes: ['pos-b-fp'], masks: ['pos-m-fp'] });
  recordVerdict(state, 'pos-w-fp', 'false-positive', 'auto-filter');
  registerWindow(state, { windowId: 'pos-w-pass', frames: ['pos-f-pass'], boxes: ['pos-b-pass'], masks: ['pos-m-pass'] });
  recordVerdict(state, 'pos-w-pass', 'pass', 'human-review');

  const decision = evaluateGateEntry(state, 'pos-w-fp');
  assert.equal(decision.allowed, false);
  assert.ok(String(decision.reason).includes('false-positive'));

  const blockedStage = acceptWindow(state, 'pos-w-fp', 'stage');
  const blockedFinal = acceptWindow(state, 'pos-w-fp', 'dataset');
  assert.equal(blockedStage.accepted, false);
  assert.equal(blockedFinal.accepted, false);

  assert.equal(evaluateGateEntry(state, 'pos-w-pass').allowed, true);
  assert.equal(acceptWindow(state, 'pos-w-pass', 'stage').accepted, true);
  assert.equal(acceptWindow(state, 'pos-w-pass', 'dataset').accepted, true);

  const snapshot = readGateState(state);
  assert.equal(snapshot.advanced.length, 1);
  assert.equal(snapshot.advanced[0].windowId, 'pos-w-pass');
  assert.equal(snapshot.finalSet.length, 1);
  assert.equal(snapshot.finalSet[0].windowId, 'pos-w-pass');
  assert.ok(!snapshot.advancedAnnotations.frames.includes('pos-f-fp'));
  assert.ok(!snapshot.advancedAnnotations.boxes.includes('pos-b-fp'));
  assert.ok(!snapshot.finalSetAnnotations.masks.includes('pos-m-fp'));
  assert.equal(snapshot.advancedAnnotations.frames[0], 'pos-f-pass');
  assert.equal(snapshot.finalSetAnnotations.masks[0], 'pos-m-pass');
});

test('negative', () => {
  const state = createGateState({ active: true });
  registerWindow(state, { windowId: 'neg-w-fp', frames: ['neg-f-fp'], boxes: ['neg-b-fp'], masks: ['neg-m-fp'] });
  recordVerdict(state, 'neg-w-fp', 'false-positive', 'human-review');
  setGateActive(state, false);

  assert.equal(evaluateGateEntry(state, 'neg-w-fp').allowed, true);
  assert.equal(acceptWindow(state, 'neg-w-fp', 'stage').accepted, true);
  assert.equal(acceptWindow(state, 'neg-w-fp', 'dataset').accepted, true);

  const snapshot = readGateState(state);
  assert.equal(snapshot.active, false);
  assert.equal(snapshot.advanced.length, 1);
  assert.equal(snapshot.advanced[0].windowId, 'neg-w-fp');
  assert.equal(snapshot.finalSet.length, 1);
  assert.equal(snapshot.finalSet[0].windowId, 'neg-w-fp');
  assert.equal(snapshot.advancedAnnotations.frames[0], 'neg-f-fp');
  assert.equal(snapshot.finalSetAnnotations.boxes[0], 'neg-b-fp');
  assert.equal(snapshot.finalSetAnnotations.masks[0], 'neg-m-fp');
});

test('missing verdict fails closed', () => {
  const state = createGateState({ active: true });
  registerWindow(state, { windowId: 'missing-w', frames: ['missing-f'], boxes: ['missing-b'], masks: ['missing-m'] });
  const decision = evaluateGateEntry(state, 'missing-w');
  assert.equal(decision.allowed, false);
  assert.ok(String(decision.reason).includes('missing verdict'));
  const accepted = acceptWindow(state, 'missing-w', 'stage');
  assert.equal(accepted.accepted, false);
  const snapshot = readGateState(state);
  assert.equal(snapshot.advanced.length, 0);
  assert.equal(snapshot.verdicts.length, 0);
});

test('false-positive is irreversible over pass', () => {
  const state = createGateState({ active: true });
  registerWindow(state, { windowId: 'prec-w', frames: ['prec-f'], boxes: ['prec-b'], masks: ['prec-m'] });
  recordVerdict(state, 'prec-w', 'pass', 'auto-filter');
  recordVerdict(state, 'prec-w', 'false-positive', 'human-review');
  recordVerdict(state, 'prec-w', 'pass', 'auto-filter');
  const snapshot = readGateState(state);
  assert.equal(snapshot.verdicts.length, 1);
  assert.equal(snapshot.verdicts[0].verdict, 'false-positive');
  assert.equal(evaluateGateEntry(state, 'prec-w').allowed, false);
});

test('unregistered window fails closed', () => {
  const state = createGateState({ active: true });
  const decision = evaluateGateEntry(state, 'unknown-w');
  assert.equal(decision.allowed, false);
  assert.ok(String(decision.reason).includes('not registered'));
});

test('invalid input is rejected', () => {
  assert.throws(() => createGateState({ active: 'yes' }), Error);
  const state = createGateState({ active: true });
  assert.throws(() => registerWindow(state, { windowId: 'bad-w', frames: 'bad', boxes: [], masks: [] }), Error);
  assert.throws(() => recordVerdict(state, 'absent-w', 'pass', 'auto-filter'), Error);
  assert.throws(() => setGateActive(state, 'off'), Error);
});

export async function runtimeCheck(ctx, assert) {
  const base = globalThis.crypto.randomUUID();
  let seq = 0;
  const callTool = async (name, input) => {
    const callId = `${base}-${++seq}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results unavailable');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `tool result missing for ${callId}`);
    return hit.result;
  };

  const assertBlocked = (item, reasonPart) => {
    assert.equal(item.isError, true, `expected guard rejection, got ${JSON.stringify(item.value)}`);
    const text = String(item.error?.message ?? JSON.stringify(item.error) ?? '');
    assert.ok(text.includes(reasonPart), `guard rejection must include ${reasonPart}`);
  };

  const fpId = base + '-fp';
  const passId = base + '-pass';
  const offId = base + '-off-fp';

  const configureOn = await callTool(FPWG_TOOLS.manage, { action: 'configure', active: true });
  assert.equal(configureOn.isError, false, configureOn.error?.message);
  assert.equal(configureOn.value.active, true);

  const regFp = await callTool(FPWG_TOOLS.manage, {
    action: 'register-window',
    windowId: fpId,
    frames: [fpId + '-f'],
    boxes: [fpId + '-b'],
    masks: [fpId + '-m']
  });
  assert.equal(regFp.isError, false, regFp.error?.message);

  const verdictFp = await callTool(FPWG_TOOLS.manage, {
    action: 'record-verdict',
    windowId: fpId,
    verdict: 'false-positive',
    source: 'human-review'
  });
  assert.equal(verdictFp.isError, false, verdictFp.error?.message);
  assert.equal(verdictFp.value.verdict, 'false-positive');

  const regPass = await callTool(FPWG_TOOLS.manage, {
    action: 'register-window',
    windowId: passId,
    frames: [passId + '-f'],
    boxes: [passId + '-b'],
    masks: [passId + '-m']
  });
  assert.equal(regPass.isError, false, regPass.error?.message);

  const verdictPass = await callTool(FPWG_TOOLS.manage, {
    action: 'record-verdict',
    windowId: passId,
    verdict: 'pass',
    source: 'auto-filter'
  });
  assert.equal(verdictPass.isError, false, verdictPass.error?.message);
  assert.equal(verdictPass.value.verdict, 'pass');

  const blockedStage = await callTool(FPWG_TOOLS.stage, { windowId: fpId });
  assertBlocked(blockedStage, 'false-positive');
  const blockedFinal = await callTool(FPWG_TOOLS.final, { windowId: fpId });
  assertBlocked(blockedFinal, 'false-positive');

  const passStage = await callTool(FPWG_TOOLS.stage, { windowId: passId });
  assert.equal(passStage.isError, false, passStage.error?.message);
  assert.equal(passStage.value.accepted, true);
  assert.equal(passStage.value.windowId, passId);
  assert.equal(passStage.value.target, 'stage');

  const passFinal = await callTool(FPWG_TOOLS.final, { windowId: passId });
  assert.equal(passFinal.isError, false, passFinal.error?.message);
  assert.equal(passFinal.value.accepted, true);
  assert.equal(passFinal.value.windowId, passId);
  assert.equal(passFinal.value.target, 'dataset');

  const readOn = await callTool(FPWG_TOOLS.manage, { action: 'read' });
  assert.equal(readOn.isError, false, readOn.error?.message);
  const snapOn = readOn.value;
  assert.equal(snapOn.active, true);
  const advancedIdsOn = snapOn.advanced.map((w) => w.windowId);
  const finalIdsOn = snapOn.finalSet.map((w) => w.windowId);
  assert.ok(!advancedIdsOn.includes(fpId), 'false-positive entered next stage');
  assert.ok(!finalIdsOn.includes(fpId), 'false-positive entered final set');
  assert.ok(advancedIdsOn.includes(passId), 'pass window missing from next stage');
  assert.ok(finalIdsOn.includes(passId), 'pass window missing from final set');
  assert.ok(!snapOn.advancedAnnotations.frames.includes(fpId + '-f'));
  assert.ok(!snapOn.advancedAnnotations.boxes.includes(fpId + '-b'));
  assert.ok(!snapOn.finalSetAnnotations.masks.includes(fpId + '-m'));
  assert.ok(snapOn.advancedAnnotations.frames.includes(passId + '-f'));
  assert.ok(snapOn.finalSetAnnotations.masks.includes(passId + '-m'));

  const configureOff = await callTool(FPWG_TOOLS.manage, { action: 'configure', active: false });
  assert.equal(configureOff.isError, false, configureOff.error?.message);
  assert.equal(configureOff.value.active, false);

  const regOff = await callTool(FPWG_TOOLS.manage, {
    action: 'register-window',
    windowId: offId,
    frames: [offId + '-f'],
    boxes: [offId + '-b'],
    masks: [offId + '-m']
  });
  assert.equal(regOff.isError, false, regOff.error?.message);

  const verdictOff = await callTool(FPWG_TOOLS.manage, {
    action: 'record-verdict',
    windowId: offId,
    verdict: 'false-positive',
    source: 'auto-filter'
  });
  assert.equal(verdictOff.isError, false, verdictOff.error?.message);

  const offStage = await callTool(FPWG_TOOLS.stage, { windowId: offId });
  assert.equal(offStage.isError, false, offStage.error?.message);
  assert.equal(offStage.value.accepted, true);

  const offFinal = await callTool(FPWG_TOOLS.final, { windowId: offId });
  assert.equal(offFinal.isError, false, offFinal.error?.message);
  assert.equal(offFinal.value.accepted, true);

  const readOff = await callTool(FPWG_TOOLS.manage, { action: 'read' });
  assert.equal(readOff.isError, false, readOff.error?.message);
  const snapOff = readOff.value;
  assert.equal(snapOff.active, false);
  assert.ok(snapOff.advanced.map((w) => w.windowId).includes(offId), 'disabled gate must keep false-positive in next stage');
  assert.ok(snapOff.finalSet.map((w) => w.windowId).includes(offId), 'disabled gate must keep false-positive in final set');
  assert.ok(snapOff.advancedAnnotations.frames.includes(offId + '-f'));
  assert.ok(snapOff.finalSetAnnotations.masks.includes(offId + '-m'));

  const restore = await callTool(FPWG_TOOLS.manage, { action: 'configure', active: true });
  assert.equal(restore.isError, false, restore.error?.message);
  assert.equal(restore.value.active, true);
}
