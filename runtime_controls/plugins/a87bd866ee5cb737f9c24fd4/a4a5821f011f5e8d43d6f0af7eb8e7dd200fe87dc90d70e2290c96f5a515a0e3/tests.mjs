// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  confusionMatrix,
  classificationMetrics,
  ablationDelta,
  agreementStats,
  driftSignal,
  timingSummary,
  completeMatchAccuracy,
  krippendorffAlphaOrdinal,
  editAudit,
  apply,
  name,
  inject,
  __internal,
} from './index.mjs';

const SERVICE_KEY = __internal.SERVICE_KEY;

/* ---------------------------- unit tests ---------------------------- */

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

test('confusionMatrix counts pairs', () => {
  const cm = confusionMatrix([
    { gold: 'a', pred: 'a' },
    { gold: 'a', pred: 'b' },
    { gold: 'b', pred: 'b' },
  ]);
  assert.equal(cm.total, 3);
  assert.deepEqual(cm.labels, ['a', 'b']);
  assert.equal(cm.matrix.get('a').get('a'), 1);
  assert.equal(cm.matrix.get('a').get('b'), 1);
  assert.equal(cm.matrix.get('b').get('b'), 1);
});

test('confusionMatrix rejects non-array', () => {
  assert.throws(() => confusionMatrix(null), TypeError);
  assert.throws(() => confusionMatrix([{ gold: 1, pred: 'a' }]), TypeError);
});

test('classificationMetrics computes precision/recall/F1', () => {
  const m = classificationMetrics([
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
    { gold: 'neg', pred: 'pos' },
  ]);
  assert.equal(m.total, 5);
  assert.equal(m.perLabel.pos.precision, 2 / 3);
  assert.equal(m.perLabel.pos.recall, 2 / 3);
  assert.equal(m.perLabel.pos.f1, 2 / 3);
  assert.equal(m.perLabel.neg.precision, 1 / 2);
  assert.equal(m.perLabel.neg.recall, 1 / 2);
  assert.equal(m.accuracy, 3 / 5);
});

test('classificationMetrics handles empty input', () => {
  const m = classificationMetrics([]);
  assert.equal(m.total, 0);
  assert.equal(m.macro.f1, 0);
  assert.equal(m.accuracy, 0);
});

test('ablationDelta reports consensus minus baseline', () => {
  const baseline = [
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
  ];
  const consensus = [
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'pos' },
    { gold: 'neg', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
  ];
  const d = ablationDelta(baseline, consensus);
  assert.ok(d.macroDeltaF1 > 0);
  assert.equal(d.perLabel.pos.deltaF1, d.perLabel.pos.consensusF1 - d.perLabel.pos.baselineF1);
});

test('agreementStats computes agreement and override rates', () => {
  const s = agreementStats([
    { label: 'grade', model: '2', human: '2' },
    { label: 'grade', model: '2', human: '3' },
    { label: 'attr', model: 'yes', human: 'yes' },
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.agreementRate, 2 / 3);
  assert.equal(s.overrideRate, 1 / 3);
  assert.equal(s.perLabel.grade.agreementRate, 1 / 2);
  assert.equal(s.perLabel.attr.agreementRate, 1);
});

test('agreementStats rejects malformed records', () => {
  assert.throws(() => agreementStats([{ label: 'x', model: 1, human: 'a' }]), TypeError);
  assert.throws(() => agreementStats('nope'), TypeError);
});

test('driftSignal flags drop above threshold', () => {
  const baseline = agreementStats([
    { label: 'g', model: '1', human: '1' },
    { label: 'g', model: '1', human: '1' },
  ]);
  const current = agreementStats([
    { label: 'g', model: '1', human: '2' },
    { label: 'g', model: '1', human: '1' },
  ]);
  const d = driftSignal(baseline, current, 0.1);
  assert.equal(d.perLabel.g.drop, 0.5);
  assert.equal(d.drifted, true);
  const d2 = driftSignal(baseline, baseline, 0.1);
  assert.equal(d2.drifted, false);
});

test('driftSignal rejects bad threshold', () => {
  assert.throws(() => driftSignal({}, {}, -1), TypeError);
  assert.throws(() => driftSignal({}, {}, NaN), TypeError);
});

test('timingSummary computes medians and paired delta', () => {
  const t = timingSummary([
    { participant: 'p1', condition: 'manual', seconds: 400 },
    { participant: 'p1', condition: 'assisted', seconds: 200 },
    { participant: 'p2', condition: 'manual', seconds: 600 },
    { participant: 'p2', condition: 'assisted', seconds: 300 },
  ]);
  assert.equal(t.manual.median, 500);
  assert.equal(t.assisted.median, 250);
  assert.equal(t.pairedParticipants, 2);
  assert.equal(t.pairedMeanDeltaSeconds, -250);
});

test('timingSummary rejects negative seconds', () => {
  assert.throws(() => timingSummary([{ participant: 'p', condition: 'manual', seconds: -1 }]), TypeError);
});

test('completeMatchAccuracy requires all labels to match', () => {
  const r = completeMatchAccuracy([
    { noteId: 'n1', gold: { a: '1', b: '2' }, pred: { a: '1', b: '2' } },
    { noteId: 'n2', gold: { a: '1', b: '2' }, pred: { a: '1', b: '3' } },
  ]);
  assert.equal(r.total, 2);
  assert.equal(r.matches, 1);
  assert.equal(r.accuracy, 0.5);
});

test('krippendorffAlphaOrdinal is 1 for perfect agreement', () => {
  const r = krippendorffAlphaOrdinal([[1, 1], [2, 2], [3, 3]]);
  assert.equal(r.alpha, 1);
});

test('krippendorffAlphaOrdinal is below 1 for disagreement', () => {
  const r = krippendorffAlphaOrdinal([[1, 3], [2, 2], [3, 1]]);
  assert.ok(r.alpha < 1);
});

test('krippendorffAlphaOrdinal rejects non-numeric ratings', () => {
  assert.throws(() => krippendorffAlphaOrdinal([['a', 'b']]), TypeError);
});

test('editAudit summarizes change rate', () => {
  const a = editAudit([
    { label: 'grade', suggested: '2', final: '3' },
    { label: 'grade', suggested: '2', final: '2' },
    { label: 'attr', suggested: 'yes', final: 'no' },
  ]);
  assert.equal(a.total, 3);
  assert.equal(a.changed, 2);
  assert.equal(a.perLabel.grade.changeRate, 0.5);
  assert.equal(a.perLabel.attr.changeRate, 1);
});

test('apply registers service and observes events', () => {
  const provided = {};
  const handlers = {};
  const fakeCtx = {
    provide(key, value) { provided[key] = value; },
    on(evt, fn) { handlers[evt] = fn; },
  };
  const svc = apply(fakeCtx, { driftThreshold: 0.2 });
  assert.ok(provided.aegisEvalFeedback);
  assert.equal(typeof handlers['session/event'], 'function');
  handlers['session/event']({}, { type: 'step/start' });
  assert.equal(svc.eventCount(), 1);
  const { stats, drift } = svc.recordAgreement([
    { label: 'g', model: '1', human: '1' },
    { label: 'g', model: '1', human: '2' },
  ]);
  assert.equal(stats.agreementRate, 0.5);
  assert.equal(drift.drifted, false);
});

/* --------------------------- runtimeCheck --------------------------- */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined && role !== null) assert.equal(role, 'evaluationFeedback');
  assert.ok(ctx, 'ctx is required');

  // 1. The plugin must be applied by the host; locate its service through
  //    the host service registry rather than a bare ctx property.
  const service = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_KEY)
    : ctx[SERVICE_KEY];
  assert.ok(service, 'aegisEvalFeedback service must be provided by the host');

  // 2. Create a real session and append real events; the native session
  //    publishes session/event, which the plugin observes.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session must be created');
  const before = service.eventCount();
  session.append('user/message', {
    id: 'runtime-check-user-message',
    role: 'user',
    content: [{ type: 'text', text: 'runtime check: human adjudication submitted' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' });
  const after = service.eventCount();
  assert.ok(after > before, 'plugin must observe real session events');
  assert.equal(service.snapshot().eventCount, after, 'snapshot must report the observed tally');

  // 3. Real evaluation behaviour: ablation must show a non-zero delta
  //    when consensus fixes a baseline error.
  const baseline = [
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
  ];
  const consensus = [
    { gold: 'pos', pred: 'pos' },
    { gold: 'pos', pred: 'pos' },
    { gold: 'neg', pred: 'neg' },
    { gold: 'neg', pred: 'neg' },
  ];
  const ablation = service.runAblation(baseline, consensus);
  assert.ok(ablation.macroDeltaF1 > 0, 'consensus must improve macro F1 in this fixture');

  // 4. Drift detection must fire on a real agreement drop.
  const first = service.recordAgreement([
    { label: 'grade', model: '2', human: '2' },
    { label: 'grade', model: '2', human: '2' },
  ]);
  assert.equal(first.drift.drifted, false);
  service.freezeBaseline();
  const second = service.recordAgreement([
    { label: 'grade', model: '2', human: '3' },
    { label: 'grade', model: '2', human: '3' },
  ]);
  assert.equal(second.drift.drifted, true, 'drift must be flagged after agreement collapse');

  // 5. Rejection path: malformed input must throw, not silently pass.
  let threw = false;
  try {
    service.recordAgreement([{ label: 'x', model: 1, human: 'a' }]);
  } catch (e) {
    threw = e instanceof TypeError;
  }
  assert.equal(threw, true, 'malformed agreement records must be rejected');

  // 6. Human-in-the-loop accounting must produce a real paired delta.
  const timing = service.recordTiming([
    { participant: 'p1', condition: 'manual', seconds: 400 },
    { participant: 'p1', condition: 'assisted', seconds: 200 },
  ]);
  assert.equal(timing.pairedMeanDeltaSeconds, -200);

  const alpha = service.recordAlpha([[1, 1], [2, 2], [3, 3]]);
  assert.equal(alpha.alpha, 1);

  const cm = service.recordCompleteMatch([
    { noteId: 'n1', gold: { a: '1' }, pred: { a: '1' } },
    { noteId: 'n2', gold: { a: '1' }, pred: { a: '2' } },
  ]);
  assert.equal(cm.accuracy, 0.5);

  const audit = service.recordEdits([
    { label: 'grade', suggested: '2', final: '3' },
    { label: 'grade', suggested: '2', final: '2' },
  ]);
  assert.equal(audit.changeRate, 0.5);

  const snap = service.snapshot();
  assert.ok(snap.lastDrift && snap.lastDrift.drifted === true);
  assert.ok(snap.lastAblation && snap.lastAblation.macroDeltaF1 > 0);

  return { entryId, role, ok: true };
}
