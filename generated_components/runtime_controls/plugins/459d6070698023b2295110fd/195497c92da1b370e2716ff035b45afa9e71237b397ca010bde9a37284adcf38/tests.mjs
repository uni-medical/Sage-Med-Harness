// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  MIN_EXCHANGES,
  normalizeSessionId,
  normalizeGuideLabel,
  isWrapUpCandidate,
  filterGuideCandidates,
  exchangeEventAction,
  applyExchangeEvent
} from './index.mjs';

test('exports', () => {
  assert.equal(name, 'med-wrap-up-exchange-gate');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
  assert.equal(MIN_EXCHANGES, 3);
});

test('positive', () => {
  const raw = [
    'Ask for Elaboration',
    { id: 'wrap-up', label: 'Wrap Up' },
    'Extend Topic'
  ];
  const blocked = filterGuideCandidates(raw, 2);
  assert.equal(blocked.wrapUpBlocked, true);
  assert.deepEqual(blocked.candidates, ['Ask for Elaboration', 'Extend Topic']);
  const allowed = filterGuideCandidates(raw, 3);
  assert.equal(allowed.wrapUpBlocked, false);
  assert.deepEqual(allowed.candidates, raw);
});

test('negative', () => {
  const raw = [
    'Ask for Elaboration',
    { id: 'wrap-up', label: 'Wrap Up' },
    'Extend Topic'
  ];
  const ungated = filterGuideCandidates(raw, 2, false);
  assert.equal(ungated.wrapUpBlocked, false);
  assert.deepEqual(ungated.candidates, raw);
});

test('candidate-and-id-normalization', () => {
  assert.equal(isWrapUpCandidate('Wrap Up'), true);
  assert.equal(isWrapUpCandidate('wrap-up'), true);
  assert.equal(isWrapUpCandidate({ guideType: 'Wrap Up' }), true);
  assert.equal(isWrapUpCandidate({ id: 'wrap-up' }), true);
  assert.equal(isWrapUpCandidate('Wrap Up example'), false);
  assert.equal(isWrapUpCandidate({ label: 'Ask for Elaboration' }), false);
  assert.equal(isWrapUpCandidate(null), false);
  assert.equal(isWrapUpCandidate({ label: 42 }), false);
  assert.equal(normalizeGuideLabel('  Wrap-Up! '), 'wrapup');
  assert.equal(normalizeSessionId('  abc  '), 'abc');
  assert.equal(normalizeSessionId({ sessionId: ' s-2 ' }), 's-2');
  assert.equal(normalizeSessionId({ id: 42, sessionId: ' fallback ' }), 'fallback');
  assert.equal(normalizeSessionId({}), '');
  assert.equal(normalizeSessionId(42), '');
});

test('event-classification', () => {
  assert.equal(exchangeEventAction('turn/end'), 'exchange');
  assert.equal(exchangeEventAction({ type: 'exchange/completed' }), 'exchange');
  assert.equal(exchangeEventAction({ kind: 'session/end' }), 'clear');
  assert.equal(exchangeEventAction({ type: 'user/message' }), 'ignore');
  assert.equal(exchangeEventAction(null), 'ignore');
});

test('exchange-state-transition', () => {
  const state = new Map();
  assert.deepEqual(
    applyExchangeEvent(state, 's1', { type: 'user/message' }),
    { sessionId: 's1', action: 'ignore', count: 0 }
  );
  assert.deepEqual(
    applyExchangeEvent(state, 's1', { type: 'turn/end' }),
    { sessionId: 's1', action: 'exchange', count: 1 }
  );
  assert.deepEqual(
    applyExchangeEvent(state, 's1', { type: 'exchange/end' }),
    { sessionId: 's1', action: 'exchange', count: 2 }
  );
  assert.deepEqual(
    applyExchangeEvent(state, 's2', { type: 'turn/end' }),
    { sessionId: 's2', action: 'exchange', count: 1 }
  );
  assert.equal(state.get('s1'), 2);
  assert.deepEqual(
    applyExchangeEvent(state, 's1', { type: 'session/end' }),
    { sessionId: 's1', action: 'clear', count: 0 }
  );
  assert.equal(state.get('s1') ?? 0, 0);
  assert.equal(state.get('s2'), 1);
});

test('invalid-inputs', () => {
  assert.throws(() => filterGuideCandidates('not-array', 0), TypeError);
  assert.throws(() => filterGuideCandidates([], -1), TypeError);
  assert.throws(() => filterGuideCandidates([], 1.5), TypeError);
  assert.throws(() => applyExchangeEvent({}, 's1', { type: 'turn/end' }), TypeError);
  assert.deepEqual(
    applyExchangeEvent(new Map(), '   ', { type: 'turn/end' }),
    { sessionId: '', action: 'ignore', count: 0 }
  );
  assert.deepEqual(filterGuideCandidates([], 0), { candidates: [], wrapUpBlocked: false });
});

export async function runtimeCheck(ctx, assert) {
  const gate = ctx.reflect.get('medWrapUpExchangeGate');
  assert.ok(gate, 'medWrapUpExchangeGate 服务未注册');
  assert.equal(typeof gate.filterCandidates, 'function', '服务缺少 filterCandidates');

  const raw = [
    'Ask for Elaboration',
    { id: 'wrap-up', label: 'Wrap Up' },
    'Extend Topic'
  ];
  const sidA = 'rt-wrapup-' + globalThis.crypto.randomUUID();
  const sidB = 'rt-wrapup-' + globalThis.crypto.randomUUID();

  try {
    const atZero = gate.filterCandidates(sidA, raw);
    assert.equal(atZero.allowed, true);
    assert.equal(atZero.exchangeCount, 0);
    assert.equal(atZero.wrapUpBlocked, true);
    assert.deepEqual(atZero.candidates, ['Ask for Elaboration', 'Extend Topic']);

    assert.equal(gate.recordExchange(sidA).allowed, true);
    assert.equal(gate.recordExchange(sidA).allowed, true);
    const atTwo = gate.filterCandidates(sidA, raw);
    assert.equal(atTwo.exchangeCount, 2);
    assert.equal(atTwo.wrapUpBlocked, true, '2 次交换仍应拦截 Wrap Up');
    assert.deepEqual(atTwo.candidates, ['Ask for Elaboration', 'Extend Topic']);

    assert.equal(gate.recordExchange(sidA).exchangeCount, 3);
    const atThree = gate.filterCandidates(sidA, raw);
    assert.equal(atThree.exchangeCount, 3);
    assert.equal(atThree.wrapUpBlocked, false, '3 次交换应允许 Wrap Up 进入候选');
    assert.deepEqual(atThree.candidates, raw);

    const isolated = gate.filterCandidates(sidB, raw);
    assert.equal(isolated.exchangeCount, 0);
    assert.equal(isolated.wrapUpBlocked, true);

    const denied = gate.filterCandidates('', raw);
    assert.equal(denied.allowed, false);
    assert.equal(denied.candidates.length, 0);

    assert.equal(gate.clearSession(sidA).allowed, true);
    const afterClear = gate.filterCandidates(sidA, raw);
    assert.equal(afterClear.exchangeCount, 0);
    assert.equal(afterClear.wrapUpBlocked, true);
  } finally {
    gate.clearSession(sidA);
    gate.clearSession(sidB);
  }
}
