// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  configureAssessmentState,
  setAssessmentEnabled,
  offerWindowToState,
  assesWindows,
  normaliseWindow,
  renderMemoryText
} from './index.mjs';

test('positive', () => {
  const state = createState({ kA: 3, enabled: true });
  const r1 = offerWindowToState(state, { id: 'pos-w1', work: { value: 10 }, trend: { signal: 1 } });
  const r2 = offerWindowToState(state, { id: 'pos-w2', work: { value: 11 }, trend: { signal: 2 } });
  assert.equal(r1.checkpoint, false);
  assert.equal(r2.checkpoint, false);
  assert.equal(r1.generated, false);
  assert.equal(r2.generated, false);
  assert.equal(state.trajMemory.length, 0);
  assert.equal(state.eventMemory.length, 0);
  const r3 = offerWindowToState(state, { id: 'pos-w3', work: { value: 12 }, trend: { signal: 1 } });
  assert.equal(r3.accepted, true);
  assert.equal(r3.checkpoint, true);
  assert.equal(r3.generated, true);
  assert.equal(r3.cycle, 1);
  assert.equal(state.trajMemory.length, 1);
  assert.equal(state.eventMemory.length, 1);
  assert.deepEqual(state.trajMemory[0].windowIds, ['pos-w1', 'pos-w2', 'pos-w3']);
  assert.equal(state.trajMemory[0].fromWindowId, 'pos-w1');
  assert.equal(state.trajMemory[0].toWindowId, 'pos-w3');
  assert.equal(state.trajMemory[0].windowCount, 3);
  assert.equal(state.trajMemory[0].cycle, 1);
  assert.deepEqual(state.trajMemory[0].trend.numeric.signal, { first: 1, last: 1, min: 1, max: 2, delta: 0, count: 3 });
  assert.deepEqual(state.trajMemory[0].work.numeric.value, { first: 10, last: 12, min: 10, max: 12, delta: 2, count: 3 });
  assert.deepEqual(state.eventMemory[0], {
    kind: 'trend-reversal',
    signal: 'signal',
    windowId: 'pos-w3',
    previousValue: 2,
    value: 1,
    cycle: 1
  });
});

test('negative', () => {
  const state = createState({ kA: 3, enabled: false });
  const r1 = offerWindowToState(state, { id: 'neg-w1', work: { value: 10 }, trend: { signal: 1 } });
  const r2 = offerWindowToState(state, { id: 'neg-w2', work: { value: 11 }, trend: { signal: 2 } });
  const r3 = offerWindowToState(state, { id: 'neg-w3', work: { value: 12 }, trend: { signal: 1 } });
  assert.equal(r1.checkpoint, false);
  assert.equal(r2.checkpoint, false);
  assert.equal(r3.accepted, true);
  assert.equal(r3.checkpoint, true);
  assert.equal(r3.generated, false);
  assert.equal(r3.reason, 'disabled');
  assert.equal(state.trajMemory.length, 0);
  assert.equal(state.eventMemory.length, 0);
  assert.equal(state.totalWindows, 3);
  assert.equal(state.cycleWindows.length, 0);
});

test('checkpoint-boundary', () => {
  const state = createState({ kA: 2, enabled: true });
  const first = offerWindowToState(state, { id: 'b1', work: { n: 1 }, trend: { t: 1 } });
  assert.equal(first.checkpoint, false);
  assert.equal(first.reason, 'not-checkpoint');
  assert.equal(state.trajMemory.length, 0);
  const second = offerWindowToState(state, { id: 'b2', work: { n: 2 }, trend: { t: 2 } });
  assert.equal(second.checkpoint, true);
  assert.equal(second.generated, true);
  assert.equal(state.trajMemory.length, 1);
  assert.equal(state.eventMemory.length, 0);
});

test('missing-kA-stops', () => {
  const state = createState({ enabled: true });
  const result = offerWindowToState(state, { work: { n: 1 }, trend: { t: 1 } });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'missing-kA');
  assert.equal(state.totalWindows, 0);
  assert.equal(state.trajMemory.length, 0);
});

test('re-enable-after-cycle', () => {
  const state = createState({ kA: 2, enabled: false });
  offerWindowToState(state, { id: 'd1', work: { n: 1 }, trend: { t: 1 } });
  offerWindowToState(state, { id: 'd2', work: { n: 2 }, trend: { t: 2 } });
  assert.equal(state.trajMemory.length, 0);
  setAssessmentEnabled(state, true);
  const r1 = offerWindowToState(state, { id: 'e1', work: { n: 3 }, trend: { t: 1 } });
  const r2 = offerWindowToState(state, { id: 'e2', work: { n: 4 }, trend: { t: 1 } });
  assert.equal(r1.checkpoint, false);
  assert.equal(r2.checkpoint, true);
  assert.equal(r2.generated, true);
  assert.equal(state.trajMemory.length, 1);
  assert.deepEqual(state.trajMemory[0].windowIds, ['e1', 'e2']);
});

test('configure-resets-cycle-keeps-memory', () => {
  const state = createState({ kA: 2, enabled: true });
  offerWindowToState(state, { id: 'c1', work: { n: 1 }, trend: { t: 1 } });
  offerWindowToState(state, { id: 'c2', work: { n: 2 }, trend: { t: 2 } });
  assert.equal(state.trajMemory.length, 1);
  configureAssessmentState(state, { kA: 3, enabled: true });
  assert.equal(state.totalWindows, 0);
  assert.equal(state.cycleWindows.length, 0);
  assert.equal(state.trajMemory.length, 1);
  const r1 = offerWindowToState(state, { id: 'c3', work: { n: 3 }, trend: { t: 3 } });
  const r2 = offerWindowToState(state, { id: 'c4', work: { n: 4 }, trend: { t: 4 } });
  const r3 = offerWindowToState(state, { id: 'c5', work: { n: 5 }, trend: { t: 5 } });
  assert.equal(r1.generated, false);
  assert.equal(r2.generated, false);
  assert.equal(r3.generated, true);
  assert.equal(state.trajMemory.length, 2);
});

test('window-normalisation', () => {
  const normalized = normaliseWindow('{"id":"j1","work":{"a":1},"trend":{"b":2}}');
  assert.deepEqual(normalized, { id: 'j1', work: { a: 1 }, trend: { b: 2 } });
  assert.deepEqual(normaliseWindow({ work: {}, trend: {} }), { id: null, work: {}, trend: {} });
  assert.throws(() => normaliseWindow({ work: { a: 1 } }));
  assert.throws(() => normaliseWindow([]));
  assert.throws(() => assesWindows([]));
});

test('assessment-pure-function', () => {
  const result = assesWindows([
    { id: 'a1', work: { m: 1 }, trend: { s: 1 } },
    { id: 'a2', work: { m: 2 }, trend: { s: 3 } },
    { id: 'a3', work: { m: 3 }, trend: { s: 2 } }
  ]);
  assert.equal(result.summary.windowCount, 3);
  assert.deepEqual(result.summary.windowIds, ['a1', 'a2', 'a3']);
  assert.deepEqual(result.summary.trend.numeric.s, { first: 1, last: 2, min: 1, max: 3, delta: 1, count: 3 });
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0], { kind: 'trend-reversal', signal: 's', windowId: 'a3', previousValue: 3, value: 2 });
});

test('memory-prompt-text', () => {
  const state = createState({ kA: 2, enabled: true });
  offerWindowToState(state, { id: 'm1', work: { n: 1 }, trend: { s: 1 } });
  offerWindowToState(state, { id: 'm2', work: { n: 2 }, trend: { s: 2 } });
  const text = renderMemoryText(state);
  assert.equal(text.includes('M_traj'), true);
  assert.equal(text.includes('M_event'), true);
  assert.equal(text.includes('m1'), true);
  assert.equal(text.includes('m2'), true);
  assert.equal(text.includes('trend-reversal'), false);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'assessment-window-append';
  const probeId = `rc-${globalThis.crypto.randomUUID()}`;
  let sequence = 0;

  const callTool = async (args) => {
    sequence += 1;
    const callId = `${probeId}-${sequence}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? 'tool call failed');
    assert.ok(item.value && typeof item.value === 'object', 'tool value must be an object');
    return item.value;
  };

  const readPrompt = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));
  const makeWindow = (suffix, value) => ({
    id: `${probeId}-${suffix}`,
    work: { marker: suffix, value },
    trend: { syntheticSignal: value }
  });

  const setup = await callTool({ operation: 'configure', kA: 3, enabled: true });
  assert.equal(setup.accepted, true);
  assert.equal(setup.kA, 3);
  assert.equal(setup.enabled, true);

  const p1 = makeWindow('p1', 1);
  const p2 = makeWindow('p2', 2);
  const p3 = makeWindow('p3', 1);
  assert.equal((await callTool({ operation: 'offer-window', window: p1 })).generated, false);
  assert.equal((await callTool({ operation: 'offer-window', window: p2 })).generated, false);
  const p3Result = await callTool({ operation: 'offer-window', window: p3 });
  assert.equal(p3Result.checkpoint, true);
  assert.equal(p3Result.generated, true);
  assert.equal(p3Result.summary?.windowCount, 3);
  assert.equal(p3Result.summary?.fromWindowId, p1.id);
  assert.equal(p3Result.summary?.toWindowId, p3.id);
  assert.equal(p3Result.summary?.trend?.numeric?.syntheticSignal?.max, 2);
  assert.equal(p3Result.events?.length, 1);
  assert.equal(p3Result.events && p3Result.events[0]?.kind, 'trend-reversal');

  const prompAfterPositive = await readPrompt();
  assert.ok(prompAfterPositive.includes(p1.id), 'system prompt must expose appended M_traj');
  assert.ok(prompAfterPositive.includes(p3.id), 'system prompt must expose summary bounds');
  assert.ok(prompAfterPositive.includes('M_traj'), 'system prompt must expose M_traj label');
  assert.ok(prompAfterPositive.includes('M_event'), 'system prompt must expose M_event label');

  const disabledSetup = await callTool({ operation: 'configure', kA: 3, enabled: false });
  assert.equal(disabledSetup.enabled, false);
  const d1 = makeWindow('d1', 5);
  const d2 = makeWindow('d2', 6);
  const d3 = makeWindow('d3', 7);
  assert.equal((await callTool({ operation: 'offer-window', window: d1 })).checkpoint, false);
  assert.equal((await callTool({ operation: 'offer-window', window: d2 })).checkpoint, false);
  const d3Result = await callTool({ operation: 'offer-window', window: d3 });
  assert.equal(d3Result.checkpoint, true);
  assert.equal(d3Result.generated, false);
  assert.equal(d3Result.reason, 'disabled');
  const prompAfterDisabled = await readPrompt();
  assert.equal(prompAfterDisabled.includes(d1.id), false, 'disabled windows must not enter M_traj/M_event');
  assert.equal(prompAfterDisabled.includes(d3.id), false, 'disabled windows must not enter M_traj/M_event');
  assert.ok(prompAfterDisabled.includes(p1.id), 'existing memories must remain unchanged');

  assert.equal((await callTool({ operation: 'set-enabled', enabled: true })).enabled, true);
  const n1 = makeWindow('n1', 7);
  const n2 = makeWindow('n2', 8);
  const n3 = makeWindow('n3', 9);
  const nonCheckpoint = await callTool({ operation: 'offer-window', window: n1 });
  assert.equal(nonCheckpoint.checkpoint, false);
  assert.equal(nonCheckpoint.generated, false);
  const prompAfterNonCheckpoint = await readPrompt();
  assert.equal(prompAfterNonCheckpoint.includes(n1.id), false, 'non-checkpoint window must not enter M_traj/M_event');

  await callTool({ operation: 'offer-window', window: n2 });
  const n3Result = await callTool({ operation: 'offer-window', window: n3 });
  assert.equal(n3Result.checkpoint, true);
  assert.equal(n3Result.generated, true);
  const prompAfterReenabled = await readPrompt();
  assert.ok(prompAfterReenabled.includes(n1.id), 'next enabled cycle must append new M_traj');
  assert.ok(prompAfterReenabled.includes(n3.id), 'next enabled cycle must append new summary bounds');

  await callTool({ operation: 'set-enabled', enabled: false });
}
