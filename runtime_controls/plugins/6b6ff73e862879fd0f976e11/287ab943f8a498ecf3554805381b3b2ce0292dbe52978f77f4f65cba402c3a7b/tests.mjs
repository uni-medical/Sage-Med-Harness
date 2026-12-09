// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  screenSource,
  credibilityScore,
  createYieldTracker,
  qualifyRecord,
  planRecovery,
  apply,
  name,
  inject,
  CREDIBILITY_WEIGHTS,
  RISK_PENALTIES,
  MAX_ACTIONS_PER_PASS,
  MAX_ATTEMPTS_PER_ACTION,
} from './index.mjs';

const SERVICE = 'evalFeedbackPublicHealthService';

function near(actual, expected, label) {
  assert.ok(
    typeof actual === 'number' && Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-9,
    `${label}: expected ${expected}, received ${String(actual)}`,
  );
}

test('screenSource: high confidence agreement passes', () => {
  const r = screenSource({ screenConfidence: 0.9, criticConfidence: 0.8, screenDecision: 'relevant', criticDecision: 'relevant' });
  near(r.meanConfidence, 0.85, 'screening mean confidence');
  assert.equal(r.review, false);
  assert.equal(r.excluded, false);
});

test('screenSource: low mean triggers review', () => {
  const r = screenSource({ screenConfidence: 0.4, criticConfidence: 0.4, screenDecision: 'relevant', criticDecision: 'relevant' });
  assert.equal(r.review, true);
});

test('screenSource: disagreement triggers review', () => {
  const r = screenSource({ screenConfidence: 0.9, criticConfidence: 0.9, screenDecision: 'relevant', criticDecision: 'irrelevant' });
  assert.equal(r.excluded, true);
  assert.equal(r.review, false);
});

test('screenSource: boundary 0.50 not below threshold', () => {
  const r = screenSource({ screenConfidence: 0.5, criticConfidence: 0.5, screenDecision: 'relevant', criticDecision: 'relevant' });
  assert.equal(r.review, false);
});

test('credibilityScore: weights sum to 1', () => {
  const sum = CREDIBILITY_WEIGHTS.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test('credibilityScore: perfect components no risk = 1', () => {
  const r = credibilityScore([1,1,1,1,1,1,1,1,1], []);
  near(r.score, 1, 'perfect credibility reaches the clipped upper bound');
  assert.equal(r.penalty, 0);
});

test('credibilityScore: penalty applied', () => {
  const r = credibilityScore([1,1,1,1,1,1,1,1,1], ['low_authority', 'secondary_news']);
  assert.ok(Math.abs(r.penalty - 0.10) < 1e-9);
  assert.ok(Math.abs(r.score - 0.90) < 1e-9);
});

test('credibilityScore: penalty capped at 0.45', () => {
  const r = credibilityScore([1,1,1,1,1,1,1,1,1], Object.keys(RISK_PENALTIES));
  assert.equal(r.penalty, 0.45);
  assert.ok(Math.abs(r.score - 0.55) < 1e-9);
});

test('credibilityScore: rejects wrong length', () => {
  assert.throws(() => credibilityScore([1,1,1], []));
});

test('credibilityScore: rejects out of range', () => {
  assert.throws(() => credibilityScore([1,1,1,1,1,1,1,1,2], []));
});

test('yieldTracker: below window no skip', () => {
  const t = createYieldTracker();
  t.record(0, 10);
  assert.equal(t.shouldSkip({}), false);
});

test('yieldTracker: low yield after window triggers skip', () => {
  const t = createYieldTracker();
  for (let i = 0; i < 4; i++) t.record(0, 10);
  assert.equal(t.calls(), 40);
  assert.equal(t.yield(), 0);
  assert.equal(t.shouldSkip({}), true);
});

test('yieldTracker: strong signal prevents skip', () => {
  const t = createYieldTracker();
  for (let i = 0; i < 4; i++) t.record(0, 10);
  assert.equal(t.shouldSkip({ strongSignal: true }), false);
});

test('yieldTracker: high yield no skip', () => {
  const t = createYieldTracker();
  for (let i = 0; i < 4; i++) t.record(1, 10);
  assert.equal(t.shouldSkip({}), false);
});

test('qualifyRecord: complete record qualified', () => {
  const r = qualifyRecord({ disease: 'x', sourceUrl: 'u', evidenceQuote: 'q', geography: 'g', numericObservation: true, period: 'p' });
  assert.equal(r.qualified, true);
  assert.equal(r.kind, 'aggregate');
});

test('qualifyRecord: missing required field', () => {
  const r = qualifyRecord({ disease: 'x', geography: 'g' });
  assert.equal(r.qualified, false);
  assert.ok(r.unmet.includes('missing:sourceUrl'));
});

test('qualifyRecord: unsupported field', () => {
  const r = qualifyRecord({ disease: 'x', sourceUrl: 'u', evidenceQuote: 'q', geography: 'g', fields: { cases: { value: 5 } } });
  assert.equal(r.qualified, false);
  assert.ok(r.unmet.includes('unsupported:cases'));
});

test('qualifyRecord: individual case with patient id', () => {
  const r = qualifyRecord({ disease: 'x', sourceUrl: 'u', evidenceQuote: 'q', geography: 'g' }, { hasPatientId: true });
  assert.equal(r.kind, 'individual-case');
});

test('planRecovery: provider restricted', () => {
  const r = planRecovery({ gaps: [{ action: 'a' }], budgetRemaining: 5, providerAvailable: false });
  assert.equal(r.stopReason, 'provider-restricted');
  assert.equal(r.actions.length, 0);
});

test('planRecovery: no gaps = requirements met', () => {
  const r = planRecovery({ gaps: [], budgetRemaining: 5 });
  assert.equal(r.stopReason, 'requirements-met');
});

test('planRecovery: budget exhausted', () => {
  const r = planRecovery({ gaps: [{ action: 'a' }], budgetRemaining: 0 });
  assert.equal(r.stopReason, 'budget-exhausted');
});

test('planRecovery: caps at 8 actions', () => {
  const gaps = Array.from({ length: 12 }, (_, i) => ({ action: `a${i}` }));
  const r = planRecovery({ gaps, budgetRemaining: 100 });
  assert.equal(r.actions.length, MAX_ACTIONS_PER_PASS);
});

test('planRecovery: failed action excluded after 2 attempts', () => {
  const r = planRecovery({
    gaps: [{ action: 'a' }, { action: 'b' }],
    budgetRemaining: 10,
    actionHistory: [{ action: 'a' }, { action: 'a' }],
  });
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0].action, 'b');
});

test('planRecovery: all actions exhausted = no-action', () => {
  const r = planRecovery({
    gaps: [{ action: 'a' }],
    budgetRemaining: 10,
    actionHistory: [{ action: 'a' }, { action: 'a' }],
  });
  assert.equal(r.stopReason, 'no-action');
});

test('plugin exports', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

export async function runtimeCheck(ctx, assert) {
  // The host already loaded the Plugin; reuse the registered instance instead
  // of applying it a second time.
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service, `the host Profile must expose ${SERVICE}`);
  for (const method of [
    'recordScreen',
    'recordCredibility',
    'recordExtraction',
    'shouldSkipSpan',
    'recordQuality',
    'planRecovery',
    'summary',
    'globalStats',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'the host must create a real session');
  const sid = session.id;
  const statsBefore = service.globalStats();

  const screen = service.recordScreen(sid, {
    screenConfidence: 0.3,
    criticConfidence: 0.3,
    screenDecision: 'relevant',
    criticDecision: 'relevant',
  });
  assert.equal(screen.review, true, 'low confidence flagged for review');

  const cred = service.recordCredibility(sid, [1,1,1,1,1,1,1,1,1], ['low_authority']);
  assert.ok(Math.abs(cred.score - 0.94) < 1e-9, 'credibility penalty applied');

  service.recordExtraction(sid, 0, 10);
  service.recordExtraction(sid, 0, 10);
  service.recordExtraction(sid, 0, 10);
  service.recordExtraction(sid, 0, 10);
  assert.equal(service.shouldSkipSpan(sid, {}), true, 'low yield triggers skip');

  const q = service.recordQuality(sid, { disease: 'x', geography: 'g' });
  assert.equal(q.qualified, false, 'incomplete record not qualified');

  const rec = service.planRecovery(sid, { gaps: [{ action: 'a' }], budgetRemaining: 0 });
  assert.equal(rec.stopReason, 'budget-exhausted', 'budget stop reason recorded');

  const sum = service.summary(sid);
  assert.ok(sum, 'summary available');
  assert.equal(sum.sessionId, sid, 'summary belongs to the real session');
  assert.equal(sum.reviewFlagged, 1);
  assert.equal(sum.qualified, 0);
  assert.equal(sum.lastStopReason, 'budget-exhausted');

  // Real event projection: a genuine user/message appended through the host
  // Session API must reach the evaluation-feedback projection.
  const { createUserMessage } = await ctx.loader.import('@deepseek-ai/dsh-llm');
  const message = createUserMessage({
    content: [{ type: 'text', text: '复核：请检查来源筛选与恢复停止原因。' }],
    source: { kind: 'user' },
  });
  session.append('user/message', message, { surfaceOp: 'append' });

  const statsAfter = service.globalStats();
  assert.equal(
    statsAfter.events,
    statsBefore.events + 1,
    `the real user/message event must be projected into feedback state (before=${statsBefore.events}, after=${statsAfter.events})`,
  );
  assert.ok(
    statsAfter.lastEvent && statsAfter.lastEvent.type === 'user/message' && statsAfter.lastEvent.sessionId === sid,
    `the projection must record the last real event (received ${JSON.stringify(statsAfter.lastEvent)})`,
  );
  assert.equal(service.summary(sid).eventCount, 1, 'the projected session must count its one real event');

  assert.throws(() => credibilityScore([1,1,1], []), 'invalid input rejected');
}