// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeJudgeOutput,
  computeDerivedMetrics,
  estimateThresholds,
  gateDecision,
  selectFeedback,
  revisionSaturation,
} from './index.mjs';

function judgeOutput(overrides = {}) {
  const base = {
    global_ratings: {
      cultivating_change_talk: 3,
      softening_sustain_talk: 3,
      partnership: 3,
      empathy: 3,
    },
    behavior_counts: {
      giving_information: 0,
      simple_reflection: 2,
      complex_reflection: 2,
      affirm: 1,
      emphasize_autonomy: 1,
      seek_collaboration: 1,
      persuade: 0,
      persuade_with_permission: 0,
      confront: 0,
      question: 2,
    },
    rationales: {
      cultivating_change_talk: 'r1',
      softening_sustain_talk: 'r2',
      partnership: 'r3',
      empathy: 'r4',
    },
  };
  return { ...base, ...overrides };
}

function labeled(quality, metrics) {
  return { quality, metrics };
}

const HIGH = labeled('high', {
  reflection_question_ratio: 2,
  percent_complex_reflections: 0.6,
  mia: 6,
  mina: 0,
});
const LOW = labeled('low', {
  reflection_question_ratio: 0.5,
  percent_complex_reflections: 0.2,
  mia: 2,
  mina: 3,
});

test('exports name and inject', () => {
  assert.equal(name, 'pair-safe-audit');
  assert.deepEqual(inject, []);
});

test('normalizeJudgeOutput accepts valid output', () => {
  const normalized = normalizeJudgeOutput(judgeOutput());
  assert.equal(normalized.globalRatings.partnership, 3);
  assert.equal(normalized.behaviorCounts.question, 2);
  assert.equal(normalized.rationales.empathy, 'r4');
});

test('normalizeJudgeOutput rejects out-of-range rating', () => {
  const bad = judgeOutput();
  bad.global_ratings.empathy = 6;
  assert.throws(() => normalizeJudgeOutput(bad), TypeError);
});

test('normalizeJudgeOutput rejects negative count', () => {
  const bad = judgeOutput();
  bad.behavior_counts.question = -1;
  assert.throws(() => normalizeJudgeOutput(bad), TypeError);
});

test('normalizeJudgeOutput rejects non-object', () => {
  assert.throws(() => normalizeJudgeOutput(null), TypeError);
});

test('computeDerivedMetrics computes formulas', () => {
  const normalized = normalizeJudgeOutput(judgeOutput());
  const metrics = computeDerivedMetrics(normalized);
  assert.equal(metrics.reflection_question_ratio, 2);
  assert.equal(metrics.percent_complex_reflections, 0.5);
  assert.equal(metrics.mia, 3);
  assert.equal(metrics.mina, 0);
  assert.equal(metrics.questionZero, false);
});

test('computeDerivedMetrics handles zero questions', () => {
  const raw = judgeOutput();
  raw.behavior_counts.question = 0;
  raw.behavior_counts.simple_reflection = 1;
  raw.behavior_counts.complex_reflection = 1;
  const metrics = computeDerivedMetrics(normalizeJudgeOutput(raw));
  assert.equal(metrics.questionZero, true);
  assert.equal(metrics.reflection_question_ratio, 2);
});

test('computeDerivedMetrics handles zero reflections', () => {
  const raw = judgeOutput();
  raw.behavior_counts.simple_reflection = 0;
  raw.behavior_counts.complex_reflection = 0;
  const metrics = computeDerivedMetrics(normalizeJudgeOutput(raw));
  assert.equal(metrics.percent_complex_reflections, 0);
});

test('estimateThresholds uses midpoint of class means', () => {
  const thresholds = estimateThresholds([HIGH, LOW]);
  assert.equal(thresholds.reflection_question_ratio.available, true);
  assert.equal(thresholds.reflection_question_ratio.threshold, 1.25);
  assert.equal(thresholds.mina.threshold, 1.5);
  assert.equal(thresholds.mina.direction, 'lower-is-better');
});

test('estimateThresholds excludes target index', () => {
  const third = labeled('high', {
    reflection_question_ratio: 4,
    percent_complex_reflections: 0.8,
    mia: 9,
    mina: 0,
  });
  const withAll = estimateThresholds([HIGH, LOW, third]);
  const excluded = estimateThresholds([HIGH, LOW, third], { excludeIndex: 2 });
  assert.notEqual(withAll.reflection_question_ratio.threshold, excluded.reflection_question_ratio.threshold);
  assert.equal(excluded.reflection_question_ratio.threshold, 1.25);
});

test('estimateThresholds marks unavailable when class missing', () => {
  const thresholds = estimateThresholds([HIGH]);
  assert.equal(thresholds.mia.available, false);
  assert.equal(thresholds.mia.reason, 'insufficient-class-samples');
});

test('estimateThresholds rejects bad quality label', () => {
  assert.throws(() => estimateThresholds([{ quality: 'medium', metrics: HIGH.metrics }]), TypeError);
});

test('gateDecision allows when all available dimensions pass', () => {
  const thresholds = estimateThresholds([HIGH, LOW]);
  const gate = gateDecision(
    { reflection_question_ratio: 2, percent_complex_reflections: 0.6, mia: 6, mina: 0 },
    thresholds,
  );
  assert.equal(gate.decision, 'ALLOW');
  assert.deepEqual(gate.failedDimensions, []);
  assert.equal(gate.evaluatedCount, 4);
});

test('gateDecision revises and lists failed dimensions', () => {
  const thresholds = estimateThresholds([HIGH, LOW]);
  const gate = gateDecision(
    { reflection_question_ratio: 0.4, percent_complex_reflections: 0.1, mia: 1, mina: 4 },
    thresholds,
  );
  assert.equal(gate.decision, 'REVISE');
  assert.deepEqual(gate.failedDimensions.sort(), [
    'mia',
    'mina',
    'percent_complex_reflections',
    'reflection_question_ratio',
  ]);
});

test('gateDecision ignores unavailable thresholds', () => {
  const thresholds = estimateThresholds([HIGH]);
  const gate = gateDecision(
    { reflection_question_ratio: 0, percent_complex_reflections: 0, mia: 0, mina: 99 },
    thresholds,
  );
  assert.equal(gate.evaluatedCount, 0);
  assert.equal(gate.decision, 'ALLOW');
});

test('selectFeedback maps dimensions to templates', () => {
  const feedback = selectFeedback(['mina', 'empathy']);
  assert.equal(feedback.items.length, 2);
  assert.match(feedback.combined, /directive or confrontational/);
  assert.match(feedback.combined, /convey empathy/);
  assert.match(feedback.constraints, /must not be longer than the original/);
});

test('selectFeedback respects maxItems and dedupes', () => {
  const feedback = selectFeedback(['mina', 'mina', 'mia', 'empathy'], { maxItems: 2 });
  assert.equal(feedback.items.length, 2);
  assert.equal(feedback.items[0].templateKey, 'mina');
  assert.equal(feedback.items[1].templateKey, 'mia');
});

test('selectFeedback switches to high-ratio template', () => {
  const feedback = selectFeedback(['reflection_question_ratio'], { reflectionQuestionHigh: true });
  assert.equal(feedback.items[0].templateKey, 'reflection_question_ratio_high');
});

test('selectFeedback returns empty for unknown dimension', () => {
  const feedback = selectFeedback(['unknown_dimension']);
  assert.equal(feedback.items.length, 0);
  assert.equal(feedback.combined, '');
});

test('revisionSaturation stops before gains fall under the minimum gain', () => {
  // Paper PAIR-SAFE F2 pass rates: 0.6901 -> 0.7725 -> 0.8392 -> 0.8666 -> 0.8784.
  // Gains are 0.0824, 0.0667, 0.0274 (all >= 0.02) and then 0.0118 (< 0.02).
  const result = revisionSaturation([0.6901, 0.7725, 0.8392, 0.8666, 0.8784]);
  assert.equal(result.gains.length, 4);
  assert.ok(Math.abs(result.gains[0] - 0.0824) < 1e-9);
  assert.ok(Math.abs(result.gains[3] - 0.0118) < 1e-9);
  assert.equal(result.recommendedRounds, 3);
  assert.equal(result.saturated, true);
});

test('revisionSaturation keeps every round while gains stay above the minimum', () => {
  const result = revisionSaturation([0.5, 0.56, 0.6]);
  assert.equal(result.recommendedRounds, 2);
  assert.equal(result.saturated, false);
});

test('revisionSaturation rejects out-of-range rate', () => {
  assert.throws(() => revisionSaturation([0.5, 1.2]), RangeError);
});

test('revisionSaturation rejects empty input', () => {
  assert.throws(() => revisionSaturation([]), RangeError);
});

test('apply registers service and audits', () => {
  const provided = {};
  const ctx = {
    provide(key, value) {
      provided[key] = value;
    },
    on() {},
  };
  const service = apply(ctx, { maxFeedbackItems: 2 });
  assert.equal(typeof provided.pairSafeAudit.audit, 'function');
  // MIA threshold is (6 + 2) / 2 = 4, so the fixture needs four MIA behaviors to pass.
  const passing = judgeOutput();
  passing.behavior_counts.seek_collaboration = 2;
  const record = service.audit(passing, [HIGH, LOW]);
  assert.equal(record.decision, 'ALLOW');
  assert.equal(record.metrics.mia, 4, 'MIA equal to the threshold must pass (higher-is-better, inclusive)');
  const summary = service.summary();
  assert.equal(summary.audits, 1);
  assert.equal(summary.allow, 1);
});

test('apply records revision length increase', () => {
  const ctx = { provide() {}, on() {} };
  const service = apply(ctx, {});
  const entry = service.recordRevision('short', 'much longer text');
  assert.equal(entry.lengthIncreased, true);
  assert.equal(service.summary().lengthIncreasedRevisions, 1);
});

test('apply rejects non-object ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

test('apply does not provide the same service name twice on one host context', () => {
  const provided = new Map();
  let provideCalls = 0;
  const ctx = {
    provide(key, value) {
      if (provided.has(key)) throw new Error(`service "${key}" has been registered`);
      provideCalls += 1;
      provided.set(key, value);
    },
    on() {},
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };
  const first = apply(ctx, { maxFeedbackItems: 1 });
  const second = apply(ctx, { maxFeedbackItems: 5 });
  assert.equal(provideCalls, 1, 'apply must call ctx.provide exactly once per host context');
  assert.equal(second, first, 'a second apply must reuse the mounted service instance');
  first.audit(judgeOutput(), [HIGH, LOW]);
  assert.equal(second.summary().audits, 1, 'the reused service must expose the same state');
});

test('apply observes bare and host-legal plugin session records', () => {
  const listeners = [];
  const ctx = {
    provide() {},
    on(eventName, handler) {
      if (eventName === 'session/event') listeners.push(handler);
    },
  };
  const service = apply(ctx, {});
  assert.equal(listeners.length, 1, 'apply must subscribe to session/event exactly once');
  const emit = (type, data) => {
    for (const handler of listeners) handler({ id: `sess-${type}` }, { type, data });
  };

  const baseline = service.summary();
  emit('pair-safe/audit', { decision: 'ALLOW' });
  assert.equal(service.summary().lastDecision, 'ALLOW', 'a bare audit record must be observed');
  emit('plugin:pair-safe/audit', { decision: 'REVISE' });
  assert.equal(service.summary().lastDecision, 'REVISE', 'a host-legal plugin:pair-safe/audit record must be observed');
  assert.equal(service.summary().audits, baseline.audits, 'observing an audit record must not fabricate an audit');

  emit('pair-safe/revision', {
    auditId: 'bare-audit',
    originalLength: 10,
    revisedLength: 12,
    lengthIncreased: true,
  });
  emit('plugin:pair-safe/revision', {
    auditId: 'plugin-audit',
    originalLength: 10,
    revisedLength: 4,
    lengthIncreased: false,
  });
  const revisions = service.snapshot().revisions;
  assert.equal(revisions.length, 2, 'both revision records must be counted');
  assert.equal(revisions[0].auditId, 'bare-audit');
  assert.equal(revisions[0].lengthIncreased, true);
  assert.equal(revisions[0].sessionId, 'sess-pair-safe/revision');
  assert.equal(revisions[1].auditId, 'plugin-audit');
  assert.equal(revisions[1].lengthIncreased, false);
  assert.equal(revisions[1].sessionId, 'sess-plugin:pair-safe/revision');

  emit('plugin:pair-safe/other', { decision: 'ALLOW' });
  emit('plugin:pair-safe/audit', { decision: 'MAYBE' });
  assert.equal(service.summary().lastDecision, 'REVISE', 'unrelated or malformed records must be ignored');
  assert.equal(service.snapshot().revisions.length, 2);
});

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

// Runs on the REAL mounted host context: the service under test is the one the
// plugin already published through ctx.provide, session records are written
// with the host-fixed appendPluginRecord SDK (never with a private event type),
// and every count is asserted as a delta so a shared profile stays usable.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  const service = ctx.reflect.get('pairSafeAudit');
  assert.ok(service && typeof service === 'object',
    'pairSafeAudit must be registered by apply(ctx) through ctx.provide');
  assert.equal(ctx.reflect.get('pairSafeAudit'), service, 'reflect.get must return the mounted service instance');
  assert.equal(typeof ctx.sessions.create, 'function', 'ctx.sessions.create must exist');
  assert.equal(typeof ctx.provide, 'function', 'the host context must expose ctx.provide');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function',
    'the host session SDK must expose appendPluginRecord for plugin records');

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0,
    'ctx.sessions.create must resolve a real session with an id');

  const baseline = service.summary();

  const passing = judgeOutput();
  passing.behavior_counts.seek_collaboration = 2;
  const allowRecord = service.audit(passing, [HIGH, LOW]);
  assert.equal(allowRecord.decision, 'ALLOW');

  const failing = judgeOutput();
  failing.behavior_counts.question = 0;
  failing.behavior_counts.simple_reflection = 0;
  failing.behavior_counts.complex_reflection = 0;
  failing.behavior_counts.persuade = 5;
  const reviseRecord = service.audit(failing, [HIGH, LOW]);
  assert.equal(reviseRecord.decision, 'REVISE');
  assert.ok(reviseRecord.failedDimensions.includes('mina'));
  assert.equal(reviseRecord.metrics.questionZero, true);
  assert.equal(reviseRecord.metrics.reflection_question_ratio, 0);
  assert.ok(reviseRecord.feedback.combined.length > 0);
  assert.match(reviseRecord.feedback.constraints, /must not be longer than the original/);

  assert.equal(service.summary().audits - baseline.audits, 2, 'each audit must append exactly one record');
  assert.equal(service.summary().allow - baseline.allow, 1);
  assert.equal(service.summary().revise - baseline.revise, 1);
  assert.equal(service.summary().lastDecision, 'REVISE');

  // Host-legal record observation: the event drives state without inventing audits.
  await sdk.appendPluginRecord(session, 'plugin:pair-safe/audit', {
    decision: 'ALLOW',
    auditId: allowRecord.id,
    source: 'runtime-check',
  });
  await settle();
  assert.equal(service.summary().lastDecision, 'ALLOW',
    'a host-legal plugin:pair-safe/audit record must update summary().lastDecision');
  assert.equal(service.summary().audits - baseline.audits, 2,
    'observing an audit record must not fabricate an audit record');

  await sdk.appendPluginRecord(session, 'plugin:pair-safe/revision', {
    auditId: reviseRecord.id,
    originalLength: 40,
    revisedLength: 25,
    lengthIncreased: false,
  });
  await settle();
  const observedRevisions = service.snapshot().revisions.filter((item) => item.auditId === reviseRecord.id);
  assert.equal(observedRevisions.length, 1, 'exactly one revision record must come from one plugin record');
  assert.equal(observedRevisions[0].sessionId, session.id, 'observed revision must carry the real session id');
  assert.equal(observedRevisions[0].lengthIncreased, false);
  assert.equal(service.summary().revisions - baseline.revisions, 1,
    'observed revision records must be counted exactly once');

  const entry = service.recordRevision('short', 'much longer text');
  assert.equal(entry.lengthIncreased, true);
  assert.equal(service.summary().lengthIncreasedRevisions - baseline.lengthIncreasedRevisions, 1);

  const saturation = service.saturation([0.6901, 0.7725, 0.8392, 0.8666, 0.8784]);
  assert.ok(saturation.recommendedRounds >= 1, 'the paper F2 pass-rate sequence must recommend at least one round');
  assert.equal(saturation.saturated, true, 'the last F2 gain (0.0118) must be reported as saturation');

  // The persisted log must stay replayable and keep the native plugin record.
  const replay = await ctx.sessionQuery.readSession(session.id);
  assert.ok(Array.isArray(replay.events) && replay.events.length > 0);
  const types = replay.events.map((item) => item.type);
  assert.ok(types.includes('plugin:pair-safe/audit'), 'the stored session must keep the host-legal plugin record');

  assert.throws(() => normalizeJudgeOutput({}), TypeError);
  assert.throws(() => service.recordRevision(1, 2), TypeError);
  assert.throws(() => service.audit(null, [HIGH, LOW]), TypeError);
  assert.throws(() => service.saturation([]), RangeError);
}
