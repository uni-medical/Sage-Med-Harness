// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';
test('positive', () => {
  const state = plugin.buildHistoryState({
    candidates: ['candidate-low', 'candidate-high', 'candidate-mid'],
    scores: [0.1, 0.9, 0.4],
    isEnabled: true
  });
  assert.equal(state.isEnabled, true);
  assert.deepEqual(state.history.map(item => item.text), ['candidate-high', 'candidate-mid', 'candidate-low']);
  assert.deepEqual(state.history.map(item => item.score), [0.9, 0.4, 0.1]);
  const text = plugin.formatHistoryContext(state.history);
  const marker = '<<history-rank-refresh:ranked-history>>';
  assert.equal(text.startsWith(marker), true);
  const highAt = text.indexOf('candidate-high');
  const midAt = text.indexOf('candidate-mid');
  const lowAt = text.indexOf('candidate-low');
  assert.ok(highAt >= 0 && midAt > highAt && lowAt > midAt);
});
test('negative', () => {
  const state = plugin.buildHistoryState({
    candidates: ['candidate-low', 'candidate-high', 'candidate-mid'],
    scores: [0.1, 0.9, 0.4],
    isEnabled: false
  });
  assert.equal(state.isEnabled, false);
  assert.deepEqual(state.history, []);
  assert.equal(plugin.formatHistoryContext(state.history), '');
});
test('stable-tie-order', () => {
  const state = plugin.buildHistoryState({ candidates: ['a', 'b', 'c'], scores: [1, 1, 0.5], isEnabled: true });
  assert.deepEqual(state.history.map(item => item.text), ['a', 'b', 'c']);
  assert.deepEqual(state.history.map(item => item.originalIndex), [0, 1, 2]);
});
test('disabled-path-needs-no-scores', () => {
  assert.deepEqual(plugin.buildHistoryState({ isEnabled: false }), { isEnabled: false, history: [] });
  assert.deepEqual(plugin.buildHistoryState({ candidates: ['a'], isEnabled: false }), { isEnabled: false, history: [] });
});
test('invalid-input-on', () => {
  assert.throws(() => plugin.buildHistoryState({ candidates: ['a'], isEnabled: true }), /scores/);
  assert.throws(() => plugin.buildHistoryState({ scores: [1], isEnabled: true }), /candidates/);
  assert.throws(() => plugin.buildHistoryState({ candidates: ['a'], scores: [1, 2], isEnabled: true }), /match/);
  assert.throws(() => plugin.buildHistoryState({ candidates: ['a'], scores: [NaN], isEnabled: true }), /finite/);
  assert.throws(() => plugin.buildHistoryState({ candidates: ['a'], scores: ['1'], isEnabled: true }), /finite/);
  assert.throws(() => plugin.buildHistoryState({ candidates: [1], scores: [1], isEnabled: true }), /strings/);
  assert.throws(() => plugin.buildHistoryState({ candidates: ['a'], scores: [1], isEnabled: 'yes' }), /boolean/);
  assert.throws(() => plugin.buildHistoryState(null), /input object/);
});
export async function runtimeCheck(ctx, assert) {
  const serviceName = 'historyRankRefresh';
  const marker = '<<history-rank-refresh:ranked-history>>';
  let svc;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    svc = ctx.reflect.get(serviceName);
  }
  if (!svc) svc = ctx[serviceName];
  assert.ok(svc && typeof svc.refresh === 'function', 'historyRankRefresh service must be registered');
  const uid = globalThis.crypto.randomUUID();
  const candLow = `candidate-low-${uid}`;
  const candHigh = `candidate-high-${uid}`;
  const candMid = `candidate-mid-${uid}`;
  const candidates = [candLow, candHigh, candMid];
  const scores = [0.1, 0.9, 0.4];
  const NL = String.fromCharCode(10);
  const textOf = (item) => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return '';
    if (Array.isArray(item)) return item.map(textOf).join(NL);
    for (const key of ['text', 'content', 'value', 'body']) {
      const value = item[key];
      if (typeof value === 'string') return value;
      if (value && typeof value === 'object') {
        const nested = textOf(value);
        if (nested) return nested;
      }
    }
    return '';
  };
  const assembledText = (assembled) => {
    const parts = [];
    if (assembled && typeof assembled === 'object') {
      for (const key of ['sections', 'contexts']) {
        const value = assembled[key];
        if (Array.isArray(value)) {
          for (const item of value) parts.push(textOf(item));
        } else if (value && typeof value === 'object') {
          for (const keyName of Object.keys(value)) parts.push(textOf(value[keyName]));
        } else if (value) {
          parts.push(textOf(value));
        }
      }
    }
    return parts.join(NL);
  };
  try {
    const on = svc.refresh({ candidates, scores, isEnabled: true });
    assert.equal(on.isEnabled, true);
    assert.deepEqual(on.history, [candHigh, candMid, candLow]);
    const assembledOn = await ctx.systemPrompt.assemble({});
    const textOn = assembledText(assembledOn);
    assert.ok(textOn.includes(marker), 'enabled refresh must inject ranked history into systemPrompt');
    const atHigh = textOn.indexOf(candHigh);
    const atMid = textOn.indexOf(candMid);
    const atLow = textOn.indexOf(candLow);
    assert.ok(atHigh >= 0 && atMid > atHigh && atLow > atMid, 'systemPrompt history order must follow descending Q');
    const off = svc.refresh({ candidates, scores, isEnabled: false });
    assert.equal(off.isEnabled, false);
    assert.deepEqual(off.history, []);
    const assembledOff = await ctx.systemPrompt.assemble({});
    const textOff = assembledText(assembledOff);
    assert.equal(textOff.includes(marker), false, 'disabled refresh must not inject ranked history');
    assert.equal(textOff.includes(candHigh), false, 'disabled refresh must not retain previous ranked candidates');
    assert.equal(textOff.includes(candMid), false);
    assert.equal(textOff.includes(candLow), false);
  } finally {
    try {
      svc.refresh({ isEnabled: false });
    } catch (err) {
      void err;
    }
  }
}