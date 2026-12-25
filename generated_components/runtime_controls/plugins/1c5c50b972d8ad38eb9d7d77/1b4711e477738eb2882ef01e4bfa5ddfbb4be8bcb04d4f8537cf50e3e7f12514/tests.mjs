// LOCKED: false
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createReviewFeedbackState,
  shouldFireReview,
  buildReviewerPrompt,
  applyReportStatus,
  recordReviewCritique,
  consumeCritique,
  formatCritiqueContext,
  apply,
} from './index.mjs';

test('positive', () => {
  const s = createReviewFeedbackState();
  s.sessionId = 's-pos';
  applyReportStatus(s, 'round 1: experiment A failed');
  applyReportStatus(s, 'round 2: pattern found');
  applyReportStatus(s, 'round 3: direction validated');
  applyReportStatus(s, 'round 4: ready for review');
  assert.equal(shouldFireReview(s, 4), true);
  recordReviewCritique(s, 'Critique: novelty is weak; sharpen direction toward B.');
  assert.equal(s.reviewCount, 1);
  assert.equal(s.queriesSinceLastReview, 0);
  assert.equal(s.pendingCritique, 'Critique: novelty is weak; sharpen direction toward B.');
  const fed = consumeCritique(s);
  assert.equal(fed, 'Critique: novelty is weak; sharpen direction toward B.');
  assert.equal(s.pendingCritique, null);
  const ctxText = formatCritiqueContext(fed);
  assert.ok(ctxText.includes('Prior round review critque'));
  assert.ok(ctxText.includes('novelty is weak'));
});

test('negative', () => {
  const s = createReviewFeedbackState();
  s.sessionId = 's-neg';
  applyReportStatus(s, 'round 1: partial');
  applyReportStatus(s, 'round 2: partial');
  assert.equal(shouldFireReview(s, 4), false);
  assert.equal(s.queriesSinceLastReview, 2);
  assert.equal(s.pendingCritique, null);
  assert.equal(recordReviewCritique(s, ''), s);
  assert.equal(consumeCritique(s), null);
  assert.equal(formatCritiqueContext(null), '');
});

test('interval boundary', () => {
  const s = createReviewFeedbackState();
  applyReportStatus(s, 'a');
  applyReportStatus(s, 'b');
  applyReportStatus(s, 'c');
  assert.equal(shouldFireReview(s, 4), false);
  applyReportStatus(s, 'd');
  assert.equal(shouldFireReview(s, 4), true);
  assert.equal(shouldFireReview(s, 0), false);
  assert.equal(shouldFireReview(s, -1), false);
  assert.equal(shouldFireReview(null, 4), false);
});

test('cumulative report concatenation', () => {
  const s = createReviewFeedbackState();
  applyReportStatus(s, 'first');
  applyReportStatus(s, 'second');
  assert.equal(s.cumulativeReport, 'first\n\nsecond');
  assert.equal(s.queriesSinceLastReview, 2);
});

test('reviewer prompt binding goal', () => {
  const s = createReviewFeedbackState();
  applyReportStatus(s, 'data X');
  const p = buildReviewerPrompt(s, 'test goal');
  assert.ok(p.includes('Research goal: test goal'));
  assert.ok(p.includes('data X'));
  assert.ok(p.includes('novelty'));
});

test('implementation wiring', async () => {
  let fired = 0;
  let lastPrompt = '';
  const handlers = [];
  const providers = {};
  const ctx = {
    on: (ev, fn) => handlers.push([ev, fn]),
    provide: (k, v) => { providers[k] = v; },
  };
  apply(ctx, {
    reviewInterval: 2,
    researchGoal: 'g',
    reviewer: async ({ prompt }) => { fired += 1; lastPrompt = prompt; return 'crit-1'; },
  });
  const onSessionEvent = handlers.find(([e]) => e === 'session/event')[1];
  const session = { id: 'w1' };
  await onSessionEvent(session, { type: 'query/report', data: { report: 'r1' } });
  await onSessionEvent(session, { type: 'query/report', data: { report: 'r2' } });
  await onSessionEvent(session, { type: 'query/end', data: {} });
  assert.equal(fired, 1);
  assert.ok(lastPrompt.includes('r1'));
  const st = providers.evaluationFeedback.getReviewState('w1');
  assert.equal(st.pendingCritique, 'crit-1');
  const ev2 = { type: 'query/start', data: {} };
  await onSessionEvent(session, ev2);
  assert.equal(ev2.data.reviewCritique, 'crit-1');
  assert.ok(ev2.data.systemPromptAppend.includes('crit-1'));
  assert.ok(ev2.data.systemPromptAppend.includes('Prior round review critque'));
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  const sid = 'ef-check-' + randomUUID();
  const okKey = 'evaluationFeedback';
  assert.ok(typeof ctx.reflect.get(okKey) === 'object' || typeof ctx.reflect.get(okKey) === 'function' || ctx.reflect.get(okKey) != null, 'evaluation-feedback service exposed');
  assert.ok(ctx.reflect.get(okKey)?.getReviewState, 'review state accessor exposed');
}
