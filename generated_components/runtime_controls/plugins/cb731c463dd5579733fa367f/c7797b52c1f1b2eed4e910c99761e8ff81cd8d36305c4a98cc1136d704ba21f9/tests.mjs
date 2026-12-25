// LOCKED: false
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildWindowStates,
  normalizeWindows,
  resolveSessionKey,
  renderWindowContext,
  selectActiveState
} from './index.mjs';

const windows = [
  { windowId: 'w1', order: 1, launchHistory: ['truth-1'] },
  { windowId: 'w2', order: 2, launchHistory: ['truth-2'] },
  { windowId: 'w3', order: 3, launchHistory: ['truth-3'] }
];
const predictions = { w1: ['model-1'], w2: ['model-2'] };

test('positive', () => {
  const states = buildWindowStates(windows, predictions, 'autoregressive');
  assert.deepEqual(states.map((state) => state.launchHistory), [[], ['model-1'], ['model-1', 'model-2']]);
  assert.equal(states[2].historySource, 'autoregressive-predicted');
  assert.equal(states[2].launchHistory.includes('truth-2'), false);
  const active = selectActiveState(states, 'w3');
  assert.deepEqual(active.launchHistory, ['model-1', 'model-2']);
  const contextText = renderWindowContext(active);
  assert.equal(contextText.includes('model-2'), true);
  assert.equal(contextText.includes('truth-3'), false);
});

test('negative', () => {
  const states = buildWindowStates(windows, predictions, 'static');
  assert.deepEqual(states.map((state) => state.launchHistory), [['truth-1'], ['truth-2'], ['truth-3']]);
  assert.equal(states[2].historySource, 'static-truth');
  assert.equal(states[2].launchHistory.includes('model-1'), false);
  const noPredictions = buildWindowStates(windows, {}, 'autoregressive');
  assert.deepEqual(noPredictions[1].launchHistory, []);
  assert.equal(noPredictions[1].launchHistory.includes('truth-1'), false);
});

test('sorting-and-ties', () => {
  const sorted = normalizeWindows([
    { windowId: 'b', order: 2, launchHistory: ['tb'] },
    { windowId: 'a', order: 1, launchHistory: ['ta'] },
    { windowId: 'c', order: 2, launchHistory: ['tc'] }
  ]);
  assert.deepEqual(sorted.map((window) => window.windowId), ['a', 'b', 'c']);
});

test('boundary-current-window-prediction-not-in-own-history', () => {
  const states = buildWindowStates([
    { windowId: 'a', order: 1, launchHistory: ['ta'] },
    { windowId: 'b', order: 2, launchHistory: ['tb'] }
  ], { b: ['pb'] }, 'autoregressive');
  assert.deepEqual(states[0].launchHistory, []);
  assert.deepEqual(states[1].launchHistory, []);
});

test('invalid-inputs', () => {
  assert.throws(() => normalizeWindows([
    { windowId: 'a', order: 1, launchHistory: [] },
    { windowId: 'a', order: 2, launchHistory: [] }
  ]));
  assert.throws(() => buildWindowStates(windows, { missing: ['x'] }, 'autoregressive'));
  assert.throws(() => buildWindowStates(windows, {}, 'sideways'));
});

test('session-keys-are-isolated', () => {
  const first = resolveSessionKey({ agent: { session: { id: 'session-a' } } });
  const second = resolveSessionKey({ sessionId: 'session-b' });
  assert.equal(first, 'session:session-a');
  assert.equal(second, 'session:session-b');
  assert.equal(resolveSessionKey({}), 'default');
  assert.equal(resolveSessionKey(null), 'default');
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const tool = 'autoregressiveHistoryState';
  const ids = { one: 'w1-' + tag, two: 'w2-' + tag, three: 'w3-' + tag };
  const truth = { one: 'truth-1-' + tag, two: 'truth-2-' + tag, three: 'truth-3-' + tag };
  const launches = ['model-1-' + tag, 'model-2-' + tag];
  const call = async (args) => {
    const callId = 'ah-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const promptText = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));
  try {
    const before = await promptText();
    assert.equal(before.includes(launches[0]), false);
    await call({ action: 'clear' });
    const loaded = await call({ action: 'set-sequence', windows: [
      { windowId: ids.one, order: 1, launchHistory: [truth.one] },
      { windowId: ids.two, order: 2, launchHistory: [truth.two] },
      { windowId: ids.three, order: 3, launchHistory: [truth.three] }
    ], activeWindowId: ids.three });
    assert.deepEqual(loaded.states[2].launchHistory, []);
    const first = await call({ action: 'record-launches', windowId: ids.one, predictedLaunches: [launches[0]] });
    assert.deepEqual(first.states[2].launchHistory, [launches[0]]);
    const second = await call({ action: 'record-launches', windowId: ids.two, predictedLaunches: [launches[1]] });
    assert.deepEqual(second.states[2].launchHistory, [launches[0], launches[1]]);
    assert.equal(second.states[2].launchHistory.includes(truth.two), false);
    const after = await promptText();
    assert.equal(after.includes(launches[0]), true);
    assert.equal(after.includes(launches[1]), true);
    assert.equal(after.includes(truth.one), false);
    assert.equal(after.includes(truth.three), false);
    await call({ action: 'focus-window', windowId: ids.one });
    const focusedFirst = await promptText();
    assert.equal(focusedFirst.includes(launches[0]), false);
    await call({ action: 'focus-window', windowId: ids.two });
    const focusedSecond = await promptText();
    assert.equal(focusedSecond.includes(launches[0]), true);
    assert.equal(focusedSecond.includes(launches[1]), false);
    const oracle = await call({ action: 'read', mode: 'static' });
    assert.deepEqual(oracle.activeState.launchHistory, [truth.two]);
  } finally {
    await call({ action: 'clear' }).catch(() => {});
  }
}