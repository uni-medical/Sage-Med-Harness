// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeFeedback,
  linkOutcome,
  pairwiseAgreement,
  meanAgreement,
  calibrationGap,
  stratifiedCalibration,
  cusum,
  histogram,
  totalVariationDistance,
  detectDrift,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'medlog-eval-feedback');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
});

test('normalizeFeedback accepts rating only', () => {
  const fb = normalizeFeedback({ eventId: 'e1', rating: 4 });
  assert.deepEqual(fb, { eventId: 'e1', rating: 4, comment: null });
});

test('normalizeFeedback accepts comment only', () => {
  const fb = normalizeFeedback({ eventId: 'e1', comment: 'wrong dose' });
  assert.deepEqual(fb, { eventId: 'e1', rating: null, comment: 'wrong dose' });
});

test('normalizeFeedback rejects out-of-range rating', () => {
  assert.throws(() => normalizeFeedback({ eventId: 'e1', rating: 6 }), RangeError);
  assert.throws(() => normalizeFeedback({ eventId: 'e1', rating: 0 }), RangeError);
  assert.throws(() => normalizeFeedback({ eventId: 'e1', rating: 3.5 }), RangeError);
});

test('normalizeFeedback rejects empty payload', () => {
  assert.throws(() => normalizeFeedback({ eventId: 'e1' }), TypeError);
  assert.throws(() => normalizeFeedback({ rating: 3 }), TypeError);
  assert.throws(() => normalizeFeedback(null), TypeError);
});

test('linkOutcome validates method and strength', () => {
  const ok = linkOutcome({ eventId: 'e1', method: 'temporal-proximity', strength: 'moderate', outcome: 'lab ordered' });
  assert.equal(ok.method, 'temporal-proximity');
  assert.throws(() => linkOutcome({ eventId: 'e1', method: 'guess', strength: 'weak', outcome: 1 }), RangeError);
  assert.throws(() => linkOutcome({ eventId: 'e1', method: 'attestation', strength: 'certain', outcome: 1 }), RangeError);
  assert.throws(() => linkOutcome({ eventId: 'e1', method: 'attestation', strength: 'weak' }), TypeError);
});

test('pairwiseAgreement computes unordered pair fraction', () => {
  // 3 samples: A,A,B -> pairs (A,A)=agree,(A,B)=no,(A,B)=no -> 1/3
  assert.equal(pairwiseAgreement(['A', 'A', 'B']), 1 / 3);
  assert.equal(pairwiseAgreement(['A', 'A', 'A']), 1);
  assert.equal(pairwiseAgreement(['A', 'B']), 0);
});

test('pairwiseAgreement rejects too few samples', () => {
  assert.throws(() => pairwiseAgreement(['A']), RangeError);
  assert.throws(() => pairwiseAgreement('A'), TypeError);
});

test('meanAgreement averages runs', () => {
  const v = meanAgreement([['A', 'A'], ['A', 'B']]);
  assert.equal(v, 0.5);
  assert.throws(() => meanAgreement([]), RangeError);
});

test('calibrationGap computes mean predicted vs observed', () => {
  const r = calibrationGap([
    { predicted: 0.2, observed: 0 },
    { predicted: 0.4, observed: 1 },
  ]);
  assert.equal(r.n, 2);
  assert.equal(r.meanPredicted, 0.30000000000000004);
  assert.equal(r.observedRate, 0.5);
  assert.ok(Math.abs(r.gapPp - (-20)) < 1e-9);
});

test('calibrationGap rejects invalid records', () => {
  assert.throws(() => calibrationGap([]), RangeError);
  assert.throws(() => calibrationGap([{ predicted: 1.5, observed: 1 }]), RangeError);
  assert.throws(() => calibrationGap([{ predicted: 0.5, observed: 2 }]), RangeError);
});

test('stratifiedCalibration groups by key', () => {
  const recs = [
    { predicted: 0.5, observed: 1, ctx: 'day' },
    { predicted: 0.5, observed: 0, ctx: 'day' },
    { predicted: 0.9, observed: 1, ctx: 'night' },
  ];
  const out = stratifiedCalibration(recs, (r) => r.ctx);
  assert.equal(out.day.n, 2);
  assert.equal(out.day.observedRate, 0.5);
  assert.equal(out.night.n, 1);
  assert.equal(out.night.observedRate, 1);
});

test('cusum detects a shift after baseline', () => {
  const values = [0.1, 0.1, 0.1, 0.1, 0.9, 0.9, 0.9];
  const r = cusum(values, { baselineCount: 4, allowanceFactor: 0.5, warningFactor: 4 });
  assert.ok(r.baselineMean > 0.09 && r.baselineMean < 0.11);
  assert.equal(r.warned, true);
  assert.ok(r.firstWarningIndex >= 4);
});

test('cusum stays quiet on flat series', () => {
  const values = [0.5, 0.5, 0.5, 0.5, 0.5, 0.5];
  const r = cusum(values, { baselineCount: 3 });
  assert.equal(r.warned, false);
  assert.equal(r.firstWarningIndex, -1);
});

test('cusum rejects bad baselineCount', () => {
  assert.throws(() => cusum([1, 2, 3], { baselineCount: 0 }), RangeError);
  assert.throws(() => cusum([1, 2, 3], { baselineCount: 3 }), RangeError);
  assert.throws(() => cusum([], {}), RangeError);
});

test('histogram counts into bins', () => {
  const h = histogram([0, 1, 2, 3, 4], [0, 2, 4, 6]);
  assert.deepEqual(h.counts, [2, 2, 1]);
  assert.equal(h.total, 5);
});

test('totalVariationDistance is symmetric and bounded', () => {
  const a = [0.5, 0.5];
  const b = [1, 0];
  assert.equal(totalVariationDistance(a, b), 0.5);
  assert.equal(totalVariationDistance(b, a), 0.5);
  assert.equal(totalVariationDistance(a, a), 0);
  assert.throws(() => totalVariationDistance([1], [1, 2]), RangeError);
});

test('detectDrift flags a shifted distribution', () => {
  const ref = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
  const cur = [9, 9, 9, 9, 9, 9, 9, 9, 9, 9];
  const r = detectDrift(ref, cur, { binCount: 5, threshold: 0.1 });
  assert.equal(r.drifted, true);
  assert.ok(r.tvd > 0.1);
});

test('detectDrift does not flag identical distributions', () => {
  const ref = [1, 2, 3, 4, 5];
  const r = detectDrift(ref, ref.slice(), { binCount: 5, threshold: 0.1 });
  assert.equal(r.drifted, false);
  assert.equal(r.tvd, 0);
});

test('apply registers service and records feedback/outcomes', () => {
  const provided = {};
  const handlers = [];
  const fakeCtx = {
    provide(k, v) { provided[k] = v; },
    on(evt, fn) { handlers.push({ evt, fn }); },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided['medlogEvalFeedbackService']);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  svc.recordFeedback({ eventId: 'e1', rating: 5 });
  svc.recordOutcome({ eventId: 'e1', method: 'attestation', strength: 'strong', outcome: 'signed' });
  const rec = svc.getRecord('e1');
  assert.equal(rec.feedback.length, 1);
  assert.equal(rec.outcomes.length, 1);
  assert.equal(svc.getRecord('missing'), null);
});

test('apply evicts oldest records past maxRecords', () => {
  const fakeCtx = { provide() {}, on() {} };
  const svc = apply(fakeCtx, { maxRecords: 2 });
  svc.recordFeedback({ eventId: 'a', rating: 1 });
  svc.recordFeedback({ eventId: 'b', rating: 2 });
  svc.recordFeedback({ eventId: 'c', rating: 3 });
  assert.equal(svc.size(), 2);
  assert.equal(svc.getRecord('a'), null);
  assert.ok(svc.getRecord('c'));
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.medlogEvalFeedbackService;
  assert.ok(svc, 'medlogEvalFeedbackService must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  const ids = svc.listEventIds();
  assert.ok(ids.length > 0, 'session events must be projected into records');

  const target = ids[ids.length - 1];
  const fb = svc.recordFeedback({ eventId: target, rating: 4, comment: 'helpful' });
  assert.equal(fb.rating, 4);
  const link = svc.recordOutcome({
    eventId: target,
    method: 'temporal-proximity',
    strength: 'moderate',
    outcome: 'lab ordered within 4h',
  });
  assert.equal(link.strength, 'moderate');

  const rec = svc.getRecord(target);
  assert.equal(rec.feedback.length, 1);
  assert.equal(rec.outcomes.length, 1);

  assert.throws(() => svc.recordFeedback({ eventId: target, rating: 9 }), RangeError);
  assert.throws(() => svc.recordOutcome({ eventId: target, method: 'nope', strength: 'weak', outcome: 1 }), RangeError);

  const agree = svc.pairwiseAgreement(['Y', 'Y', 'N']);
  assert.equal(agree, 1 / 3);

  const cal = svc.calibrationGap([
    { predicted: 0.2, observed: 0 },
    { predicted: 0.8, observed: 1 },
  ]);
  assert.equal(cal.n, 2);
  assert.ok(Math.abs(cal.gapPp) < 1e-9);

  const c = svc.cusum([0.1, 0.1, 0.1, 0.1, 0.9, 0.9], { baselineCount: 4 });
  assert.equal(c.warned, true);

  const d = svc.detectDrift([1, 1, 1, 1], [9, 9, 9, 9], { binCount: 4, threshold: 0.1 });
  assert.equal(d.drifted, true);
}
