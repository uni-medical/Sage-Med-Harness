// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createState, hrRange, processWindow, resolvePendingReview, publicTrackingState, toolName } from './index.mjs';

const T0 = 1700000000000;
const normalEvent = (timestamp, extra = {}) => ({ timestamp, hrBpm: 70, af: false, ...extra });
const baseAction = (extra = {}) => ({ id: 'action-1', urgency: 'low', send: false, detRuleSatisfied: false, ...extra });

test('positive', () => {
  const action = baseAction();
  const first = processWindow(createState('positive'), normalEvent(T0), action, {}, {});
  assert.equal(first.decision.gate.triggered, false);
  assert.equal(first.decision.review, null);
  assert.equal(first.state.reviewRecords.length, 0);
  const secondWindow = normalEvent(T0 + 10000, { hrBpm: 120, af: false });
  const second = processWindow(first.state, secondWindow, action, {}, { reviewId: 'positive-review' });
  assert.equal(second.decision.gate.potentialAnomaly, true);
  assert.equal(second.decision.gate.triggered, true);
  assert.deepEqual(second.decision.gate.reasons, ['hr-range-change']);
  assert.equal(second.decision.review.status, 'pending');
  assert.equal(second.decision.action.send, false);
  assert.equal(second.state.reviewRecords.length, 1);
  assert.equal(second.state.reviewRecords[0].timestamp, secondWindow.timestamp);
  const resolved = resolvePendingReview(second.state, 'positive-review', { urgency: 'high', reason: 'synthetic review' }, { deliveryMap: { low: false, high: true } });
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.action.urgency, 'high');
  assert.equal(resolved.action.send, true);
  assert.equal(resolved.action.detRuleSatisfied, false);
  assert.equal(resolved.windowLabels.af, false);
  assert.equal(resolved.windowLabels.hrBpm, 120);
  assert.equal(resolved.state.reviewRecords[0].status, 'applied');
  assert.equal(resolved.state.reviewRecords[0].timestamp, secondWindow.timestamp);
  assert.equal(resolved.state.actionRecords[0].send, true);
  assert.equal(resolved.state.actionRecords[0].timestamp, secondWindow.timestamp);
  assert.equal(Object.prototype.hasOwnProperty.call(resolved.state.pendingReviews, 'positive-review'), false);
  assert.equal(secondWindow.af, false);
});

test('negative', () => {
  const action = baseAction();
  const first = processWindow(createState('negative-unmet'), normalEvent(T0), action, {}, {});
  const secondWindow = normalEvent(T0 + 10000, { hrBpm: 80, abnormal: true });
  const second = processWindow(first.state, secondWindow, action, {}, {});
  assert.equal(second.decision.gate.potentialAnomaly, true);
  assert.equal(second.decision.gate.triggered, false);
  assert.equal(second.decision.review, null);
  assert.equal(second.state.reviewRecords.length, 0);
  assert.equal(second.state.actionRecords.length, 0);
  assert.equal(second.decision.action.urgency, 'low');
  assert.equal(second.decision.action.send, false);
  const disabledFirst = processWindow(createState('negative-disabled'), normalEvent(T0), action, {}, {});
  const disabledSecond = processWindow(disabledFirst.state, normalEvent(T0 + 10000, { hrBpm: 120 }), action, {}, { reviewEnabled: false, reviewId: 'must-not-trigger' });
  assert.equal(disabledSecond.decision.gate.enabled, false);
  assert.equal(disabledSecond.decision.gate.triggered, false);
  assert.equal(disabledSecond.decision.review, null);
  assert.equal(disabledSecond.state.reviewRecords.length, 0);
  assert.equal(disabledSecond.state.actionRecords.length, 0);
  assert.equal(disabledSecond.decision.action.urgency, 'low');
  assert.equal(disabledSecond.decision.action.send, false);
  assert.equal(disabledSecond.state.currentHrRange, 'high');
});

test('hr range boundaries and anomaly gating', () => {
  assert.equal(hrRange(49, {}), 'low');
  assert.equal(hrRange(50, {}), 'normal');
  assert.equal(hrRange(100, {}), 'normal');
  assert.equal(hrRange(100.0001, {}), 'high');
  const action = baseAction();
  const first = processWindow(createState('boundary'), normalEvent(T0, { hrBpm: 120 }), action, {}, {});
  assert.equal(first.decision.gate.triggered, false);
  const second = processWindow(first.state, normalEvent(T0 + 10000, { hrBpm: 100 }), action, {}, {});
  assert.equal(second.decision.gate.hrRange.changed, true);
  assert.equal(second.decision.gate.potentialAnomaly, false);
  assert.equal(second.decision.gate.triggered, false);
  const normalFirst = processWindow(createState('boundary-101'), normalEvent(T0, { hrBpm: 100 }), action, {}, {});
  const normalSecond = processWindow(normalFirst.state, normalEvent(T0 + 10000, { hrBpm: 100 }), action, {}, {});
  assert.equal(normalSecond.decision.gate.hrRange.changed, false);
  const highSecond = processWindow(normalSecond.state, normalEvent(T0 + 20000, { hrBpm: 101 }), action, {}, { reviewId: 'boundary-101-review' });
  assert.equal(highSecond.decision.gate.hrRange.changed, true);
  assert.equal(highSecond.decision.gate.potentialAnomaly, true);
  assert.equal(highSecond.decision.gate.triggered, true);
});

test('af duration threshold and periodic re-review', () => {
  const action = baseAction();
  const afEvent = (timestamp) => ({ timestamp, hrBpm: 70, af: true });
  const step1 = processWindow(createState('af-periodic'), afEvent(T0), action, {}, {});
  assert.equal(step1.decision.gate.triggered, false);
  const step2 = processWindow(step1.state, afEvent(T0 + 10000), action, {}, {});
  assert.equal(step2.decision.gate.triggered, false);
  const step3 = processWindow(step2.state, afEvent(T0 + 20000), action, {}, { reviewId: 'af-review' });
  assert.equal(step3.decision.gate.triggered, true);
  assert.deepEqual(step3.decision.gate.reasons, ['af-duration-threshold']);
  assert.equal(step3.state.afDurationSec, 30);
  const near = processWindow(step3.state, afEvent(T0 + 219999), action, {}, {});
  assert.equal(near.decision.gate.triggered, false);
  const due = processWindow(near.state, afEvent(T0 + 220000), action, {}, { reviewId: 'af-periodic-review' });
  assert.equal(due.decision.gate.triggered, true);
  assert.deepEqual(due.decision.gate.reasons, ['periodic-re-review']);
});

test('tachy cumulative threshold in five minute sliding window', () => {
  const action = baseAction();
  const first = processWindow(createState('tachy'), normalEvent(T0), action, {}, {});
  let last = processWindow(first.state, normalEvent(T0 + 10000, { hrBpm: 120 }), action, {}, { reviewId: 'tachy-first' });
  assert.equal(last.decision.gate.triggered, true);
  assert.deepEqual(last.decision.gate.reasons, ['hr-range-change']);
  for (let index = 2; index <= 15; index += 1) {
    last = processWindow(last.state, normalEvent(T0 + index * 10000, { hrBpm: 120 }), action, {}, { reviewId: 'tachy-' + index });
    if (index === 14) {
      assert.equal(last.state.highWindowSec, 140);
      assert.equal(last.decision.gate.triggered, false);
    }
  }
  assert.equal(last.state.highWindowSec, 150);
  assert.equal(last.decision.gate.tachy.thresholdMet, true);
  assert.equal(last.decision.gate.triggered, true);
  assert.deepEqual(last.decision.gate.reasons, ['tachy-cumulative-threshold']);
});

test('deterministic action is not removed and missing delivery map blocks', () => {
  const detAction = baseAction({ detRuleSatisfied: true, send: true });
  const detFirst = processWindow(createState('det'), normalEvent(T0), detAction, {}, {});
  const detSecond = processWindow(detFirst.state, normalEvent(T0 + 10000, { hrBpm: 120 }), detAction, {}, { reviewId: 'det-review' });
  const detResolved = resolvePendingReview(detSecond.state, 'det-review', { urgency: 'high' }, { deliveryMap: { high: false } });
  assert.equal(detResolved.resolved, true);
  assert.equal(detResolved.action.urgency, 'high');
  assert.equal(detResolved.action.send, true);
  const plainAction = baseAction();
  const plainFirst = processWindow(createState('missing-map'), normalEvent(T0), plainAction, {}, {});
  const plainSecond = processWindow(plainFirst.state, normalEvent(T0 + 10000, { hrBpm: 120 }), plainAction, {}, { reviewId: 'missing-review' });
  const blocked = resolvePendingReview(plainSecond.state, 'missing-review', { urgency: 'high' }, {});
  assert.equal(blocked.resolved, false);
  assert.equal(blocked.review.status, 'blocked');
  assert.deepEqual(blocked.review.missingConfig, ['deliveryMap']);
  assert.equal(blocked.action.urgency, 'low');
  assert.equal(blocked.action.send, false);
  assert.ok(blocked.state.pendingReviews['missing-review']);
});

test('invalid inputs and unknown reviews are handled', () => {
  assert.throws(() => processWindow(createState('bad'), { timestamp: T0, af: false }, baseAction(), {}, {}));
  assert.throws(() => hrRange(-1, {}));
  const unknown = resolvePendingReview(createState('unknown'), 'none', { urgency: 'high' }, {});
  assert.equal(unknown.resolved, false);
  assert.equal(unknown.review.error, 'unknown-review-id');
  const tracking = publicTrackingState(createState('track'));
  assert.equal(tracking.currentHrRange, null);
  assert.equal(tracking.lastReviewAt, null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools, 'tools service is required');
  const unique = globalThis.crypto.randomUUID();
  const base = Date.now();
  async function call(callId, args) {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result');
    const result = hit.result;
    assert.equal(result.isError, false, result.error ? result.error.message : undefined);
    return result.value;
  }
  const stream = 'runtime-' + unique;
  const action = { id: 'action-' + unique, urgency: 'low', send: false, detRuleSatisfied: false };
  const first = await call(unique + '-c1', { phase: 'window', streamId: stream, window: { timestamp: base, hrBpm: 70, af: false }, pendingAction: action, reviewEnabled: true });
  assert.equal(first.phase, 'window');
  assert.equal(first.gateDecision.triggered, false);
  assert.equal(first.review, null);
  assert.equal(first.records.review.length, 0);
  assert.equal(first.action.send, false);
  const secondTime = base + 10000;
  const second = await call(unique + '-c2', { phase: 'window', streamId: stream, window: { timestamp: secondTime, hrBpm: 120, af: false }, pendingAction: action, reviewEnabled: true });
  assert.equal(second.gateDecision.potentialAnomaly, true);
  assert.equal(second.gateDecision.triggered, true);
  assert.equal(second.review.status, 'pending');
  assert.ok(second.review.reviewId, 'reviewId exists');
  assert.equal(second.windowLabels.af, false);
  assert.equal(second.records.review.length, 1);
  assert.equal(second.records.review[0].timestamp, secondTime);
  const third = await call(unique + '-c3', { phase: 'review', streamId: stream, reviewId: second.review.reviewId, reviewResult: { urgency: 'high', reason: 'runtime synthetic review' }, deliveryMap: { low: false, high: true } });
  assert.equal(third.phase, 'review');
  assert.equal(third.review.status, 'applied');
  assert.equal(third.action.urgency, 'high');
  assert.equal(third.action.send, true);
  assert.equal(third.action.detRuleSatisfied, false);
  assert.equal(third.windowLabels.af, false);
  assert.equal(third.records.review[0].status, 'applied');
  assert.equal(third.records.action[0].send, true);
  assert.equal(third.records.action[0].timestamp, secondTime);
  assert.equal(third.trackingState.lastReviewAt, secondTime);
  const unmetStream = 'runtime-unmet-' + unique;
  const unmetBase = base + 100000;
  const unmetFirst = await call(unique + '-c4', { phase: 'window', streamId: unmetStream, window: { timestamp: unmetBase, hrBpm: 70, af: false }, pendingAction: action, reviewEnabled: true });
  assert.equal(unmetFirst.gateDecision.triggered, false);
  const unmetSecond = await call(unique + '-c5', { phase: 'window', streamId: unmetStream, window: { timestamp: unmetBase + 10000, hrBpm: 80, af: false, abnormal: true }, pendingAction: action, reviewEnabled: true });
  assert.equal(unmetSecond.gateDecision.potentialAnomaly, true);
  assert.equal(unmetSecond.gateDecision.triggered, false);
  assert.equal(unmetSecond.review, null);
  assert.equal(unmetSecond.records.review.length, 0);
  assert.equal(unmetSecond.action.urgency, 'low');
  assert.equal(unmetSecond.action.send, false);
  const disabledStream = 'runtime-disabled-' + unique;
  const disabledBase = base + 200000;
  const disabledFirst = await call(unique + '-c6', { phase: 'window', streamId: disabledStream, window: { timestamp: disabledBase, hrBpm: 70, af: false }, pendingAction: action, reviewEnabled: true });
  assert.equal(disabledFirst.gateDecision.triggered, false);
  const disabledSecond = await call(unique + '-c7', { phase: 'window', streamId: disabledStream, window: { timestamp: disabledBase + 10000, hrBpm: 120, af: false }, pendingAction: action, reviewEnabled: false });
  assert.equal(disabledSecond.gateDecision.enabled, false);
  assert.equal(disabledSecond.gateDecision.triggered, false);
  assert.equal(disabledSecond.review, null);
  assert.equal(disabledSecond.records.review.length, 0);
  assert.equal(disabledSecond.action.urgency, 'low');
  assert.equal(disabledSecond.action.send, false);
  assert.equal(disabledSecond.trackingState.currentHrRange, 'high');
}