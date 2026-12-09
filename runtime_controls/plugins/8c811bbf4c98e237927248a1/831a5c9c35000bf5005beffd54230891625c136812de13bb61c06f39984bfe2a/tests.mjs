// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  scoreAudit,
  compareAuditConditions,
  shouldFireReview,
  designReviewerPrompt,
  normalizeClaimId,
  validateVerdict,
} from './index.mjs';

const SERVICE = 'discoveryagentEvalFeedback';

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

test('normalizeClaimId accepts strings and finite numbers, rejects others', () => {
  assert.equal(normalizeClaimId('c1'), 'c1');
  assert.equal(normalizeClaimId(7), '7');
  assert.throws(() => normalizeClaimId(''), TypeError);
  assert.throws(() => normalizeClaimId(NaN), TypeError);
  assert.throws(() => normalizeClaimId(null), TypeError);
});

test('validateVerdict enforces the three-verdict vocabulary', () => {
  assert.equal(validateVerdict('supported'), 'supported');
  assert.equal(validateVerdict('misrepresented'), 'misrepresented');
  assert.equal(validateVerdict('uncertain'), 'uncertain');
  assert.throws(() => validateVerdict('corrupt'), TypeError);
});

test('scoreAudit computes exact precision/recall/F1 from id sets', () => {
  const result = scoreAudit({
    verdicts: [
      { claimId: 'a', verdict: 'misrepresented' },
      { claimId: 'b', verdict: 'misrepresented' },
      { claimId: 'c', verdict: 'supported' },
      { claimId: 'd', verdict: 'uncertain' },
    ],
    corruptedIds: ['a', 'c'],
  });
  assert.equal(result.truePositives, 1);
  assert.equal(result.falsePositives, 1);
  assert.equal(result.falseNegatives, 1);
  assert.equal(result.precision, 0.5);
  assert.equal(result.recall, 0.5);
  assert.equal(result.f1, 0.5);
});

test('scoreAudit handles empty flagged set and empty corruption set', () => {
  const none = scoreAudit({ verdicts: [{ claimId: 'a', verdict: 'supported' }], corruptedIds: ['a'] });
  assert.equal(none.f1, 0);
  assert.equal(none.recall, 0);
  const noCorruption = scoreAudit({ verdicts: [{ claimId: 'a', verdict: 'misrepresented' }], corruptedIds: [] });
  assert.equal(noCorruption.recall, 0);
  assert.equal(noCorruption.precision, 0);
});

test('scoreAudit rejects duplicate verdicts and bad input', () => {
  assert.throws(
    () => scoreAudit({ verdicts: [{ claimId: 'a', verdict: 'supported' }, { claimId: 'a', verdict: 'uncertain' }], corruptedIds: [] }),
    /duplicate/,
  );
  assert.throws(() => scoreAudit({ verdicts: 'x', corruptedIds: [] }), TypeError);
  assert.throws(() => scoreAudit({ verdicts: [], corruptedIds: 'x' }), TypeError);
});

test('compareAuditConditions reports a positive delta when trace helps', () => {
  const cmp = compareAuditConditions({
    withTrace: { verdicts: [{ claimId: 'a', verdict: 'misrepresented' }], corruptedIds: ['a'] },
    reportOnly: { verdicts: [{ claimId: 'a', verdict: 'supported' }], corruptedIds: ['a'] },
  });
  assert.equal(cmp.withTrace.f1, 1);
  assert.equal(cmp.reportOnly.f1, 0);
  assert.equal(cmp.f1Delta, 1);
});

test('shouldFireReview fires on multiples of frequency only', () => {
  assert.equal(shouldFireReview({ queryIndex: 0, frequency: 5 }), false);
  assert.equal(shouldFireReview({ queryIndex: 5, frequency: 5 }), true);
  assert.equal(shouldFireReview({ queryIndex: 6, frequency: 5 }), false);
  assert.equal(shouldFireReview({ queryIndex: 5, frequency: 5, enabled: false }), false);
  assert.throws(() => shouldFireReview({ queryIndex: -1, frequency: 5 }), TypeError);
  assert.throws(() => shouldFireReview({ queryIndex: 1, frequency: 0 }), TypeError);
});

test('designReviewerPrompt selects emphases from task cues', () => {
  const causal = designReviewerPrompt({
    datasetDescription: 'observational survey of households',
    task: 'estimate the causal effect of premiums on tenure',
  });
  assert.ok(causal.emphases.includes('causal rigor'));
  assert.ok(causal.text.includes('causal rigor'));
  const predictive = designReviewerPrompt({
    datasetDescription: 'light curves',
    task: 'build a classifier and report AUC',
  });
  assert.ok(predictive.emphases.includes('predictive validity and held-out evaluation'));
  const fallback = designReviewerPrompt({ datasetDescription: 'x', task: 'y' });
  assert.deepEqual(fallback.emphases, ['rigor and direction']);
  assert.throws(() => designReviewerPrompt({ datasetDescription: '', task: 'y' }), TypeError);
  assert.throws(() => designReviewerPrompt({ datasetDescription: 'x', task: '  ' }), TypeError);
});

// ---------- runtime check against a real DSH profile ----------

/**
 * Native contract: the install probe calls this with (ctx, assert, {}) while a
 * bound independent check may pass {entryId, role}. Role and Entry identity are
 * therefore only asserted when the caller actually supplies them; behavior is
 * always asserted against the real host services.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  const { entryId, role } = helpers ?? {};
  const roleName = typeof role === 'string'
    ? role
    : role && typeof role === 'object' && typeof role.role === 'string'
      ? role.role
      : undefined;
  if (roleName !== undefined) {
    assert.equal(roleName, 'evaluationFeedback', 'runtime check must run in the evaluationFeedback role');
  }
  if (entryId !== undefined) {
    assert.equal(typeof entryId, 'string', 'entryId must be a string when supplied');
    assert.ok(entryId.length > 0, 'entryId must not be empty when supplied');
  }

  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function',
    'runtime check needs the real DSH session store');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function',
    'runtime check needs the real DSH service accessor (ctx.reflect.get)');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `installed plugin must register ctx service ${SERVICE}`);
  assert.ok(Number.isInteger(service.reviewFrequency) && service.reviewFrequency >= 1,
    'reviewFrequency must be a positive integer');
  assert.equal(typeof service.reviewEnabled, 'boolean', 'reviewEnabled must be a boolean readback');

  // Create a real native session; events are published by the host, not synthesized.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && session.id, 'session must have an id');
  const sessionId = String(session.id);

  // Reviewer prompt design + checkpointed storage.
  const designed = service.designReviewerPrompt({
    datasetDescription: 'tabular assay measurements',
    task: 'predict variant effects and report Spearman correlation',
  });
  assert.ok(designed.text.includes('predictive validity'));
  const stored = service.setReviewerPrompt(sessionId, designed);
  assert.equal(stored.text, designed.text);
  assert.equal(service.getReviewerPrompt(sessionId).text, designed.text);
  assert.throws(() => service.setReviewerPrompt(sessionId, { emphases: ['x'] }), TypeError);

  // Drive real native events through the session so the observer sees them.
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('step/start', { turn: 0, step: 1 });
  session.append('step/end', { turn: 0, step: 1 });

  const snap = service.snapshot(sessionId);
  assert.ok(snap, 'snapshot must exist after real events');
  assert.ok(snap.events >= 4, `expected >=4 observed events, got ${snap.events}`);
  assert.equal(snap.queryIndex, 2, 'two completed steps must count as two queries');
  assert.equal(snap.reviewerPrompt.text, designed.text, 'snapshot must expose the checkpointed prompt');

  // Review scheduling and critique recording.
  const fired = service.recordQueryReport(sessionId, 'round report: model AUC 0.9');
  assert.equal(fired.queryIndex, 3);
  assert.equal(fired.reviewFired, false);
  assert.equal(fired.feedback, null, 'no critique exists before the first review');
  const review = service.submitReview(sessionId, 'Novelty low; tighten held-out protocol.');
  assert.equal(review.queryIndex, 3);
  assert.equal(review.reviewerPromptUsed, designed.text);
  assert.equal(service.latestReview(sessionId).critique, 'Novelty low; tighten held-out protocol.');
  assert.ok(service.cumulativeReport(sessionId).includes('AUC 0.9'));

  // One-shot feedback readback: the recorded critique reaches exactly the next query round.
  const pending = service.pendingFeedback(sessionId);
  assert.ok(pending, 'a recorded critique must be pending for the next round');
  assert.equal(pending.reviewId, review.id);
  assert.equal(pending.queryIndex, 3);
  assert.equal(pending.critique, review.critique);
  assert.equal(pending.reviewerPromptUsed, designed.text);
  const nextRound = service.recordQueryReport(sessionId, 'round report: next query planned');
  assert.equal(nextRound.queryIndex, 4);
  assert.ok(nextRound.feedback, 'the next query report must deliver the pending critique');
  assert.equal(nextRound.feedback.reviewId, review.id);
  assert.equal(nextRound.feedback.critique, review.critique);
  assert.equal(service.pendingFeedback(sessionId), null, 'feedback is delivered to one round only');

  // Audit verdicts and deterministic scoring.
  service.recordAuditVerdict(sessionId, 'claim-1', 'misrepresented');
  service.recordAuditVerdict(sessionId, 'claim-2', 'supported');
  const scored = service.scoreSessionAudit(sessionId, ['claim-1', 'claim-3']);
  assert.equal(scored.truePositives, 1);
  assert.equal(scored.falseNegatives, 1);
  assert.equal(scored.precision, 1);
  assert.equal(scored.recall, 0.5);

  // Rejection path: invalid verdict must throw and not be recorded.
  const before = service.auditVerdicts(sessionId).length;
  assert.throws(() => service.recordAuditVerdict(sessionId, 'claim-4', 'bogus'), TypeError);
  assert.equal(service.auditVerdicts(sessionId).length, before);

  // Rejection path: empty critique must throw and must not become pending feedback.
  assert.throws(() => service.submitReview(sessionId, '   '), TypeError);
  assert.equal(service.pendingFeedback(sessionId), null, 'a rejected critique must not become feedback');

  // Missing-input path: unknown session yields null snapshot, not a crash.
  assert.equal(service.snapshot('no-such-session'), null);
}