// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotationToLabel,
  buildWeakLabels,
  stratifiedTemporalSplit,
  shouldFineTune,
  distillationLossWeight,
  selectLeastConfidentSegments,
  computeEventMetrics,
  falseAlarmsPerHour,
  computeAuroc,
  extractUsage,
  classifyFailure,
} from './index.mjs';

const SERVICE_NAME = 'epilepsyFeedbackService';
const SECTION_NAME = 'epilepsyFeedbackContext';

test('annotationToLabel maps yes/no/uncertain', () => {
  assert.equal(annotationToLabel('yes'), 1);
  assert.equal(annotationToLabel('YES'), 1);
  assert.equal(annotationToLabel('no'), 0);
  assert.equal(annotationToLabel('uncertain'), Number.NaN);
  assert.ok(Number.isNaN(annotationToLabel('uncertain')));
});

test('annotationToLabel rejects unknown', () => {
  assert.throws(() => annotationToLabel('maybe'), RangeError);
  assert.throws(() => annotationToLabel(42), TypeError);
});

test('buildWeakLabels separates excluded', () => {
  const result = buildWeakLabels([
    { alertId: 'a', annotation: 'yes', timestampMs: 1 },
    { alertId: 'b', annotation: 'uncertain', timestampMs: 2 },
    { alertId: 'c', annotation: 'no', timestampMs: 3 },
  ]);
  assert.equal(result.labels.length, 2);
  assert.deepEqual(result.excluded, ['b']);
  assert.equal(result.labels[0].label, 1);
  assert.equal(result.labels[1].label, 0);
});

test('buildWeakLabels rejects malformed items', () => {
  assert.throws(() => buildWeakLabels([{ alertId: '', annotation: 'yes', timestampMs: 1 }]), TypeError);
  assert.throws(() => buildWeakLabels([{ alertId: 'a', annotation: 'yes', timestampMs: 'x' }]), TypeError);
});

test('stratifiedTemporalSplit keeps ratio per class', () => {
  const samples = [];
  for (let i = 0; i < 10; i += 1) samples.push({ id: `p${i}`, label: 1, timestampMs: i });
  for (let i = 0; i < 10; i += 1) samples.push({ id: `n${i}`, label: 0, timestampMs: 100 + i });
  const { train, validation } = stratifiedTemporalSplit(samples, 0.85);
  assert.equal(train.filter((s) => s.label === 1).length, 8);
  assert.equal(train.filter((s) => s.label === 0).length, 8);
  assert.equal(validation.filter((s) => s.label === 1).length, 2);
  assert.equal(validation.filter((s) => s.label === 0).length, 2);
});

test('stratifiedTemporalSplit rejects bad ratio', () => {
  assert.throws(() => stratifiedTemporalSplit([], 0), TypeError);
  assert.throws(() => stratifiedTemporalSplit([], 1), TypeError);
});

test('shouldFineTune respects interval and auroc gates', () => {
  const cfg = { fineTuneIntervalMs: 1000, trainRatio: 0.85, distillationWeight: 0.5, unfrozenLayerCount: 2, aurocUpperSkip: 0.98, aurocLowerSkip: 0.5, activeLearningSegmentCount: 10, activeLearningSegmentMs: 90000, maxRecordedEvents: 100 };
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 4500, validLabelCount: 3, validationAuroc: null }, cfg).run, false);
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 0, validationAuroc: null }, cfg).run, false);
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.99 }, cfg).run, false);
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.4 }, cfg).run, false);
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.7 }, cfg).run, true);
});

test('shouldFineTune reports why a round is skipped', () => {
  const cfg = { fineTuneIntervalMs: 1000, trainRatio: 0.85, distillationWeight: 0.5, unfrozenLayerCount: 2, aurocUpperSkip: 0.98, aurocLowerSkip: 0.5, activeLearningSegmentCount: 10, activeLearningSegmentMs: 90000, maxRecordedEvents: 100 };
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: null, validLabelCount: 0, validationAuroc: null }, cfg).reason, 'no-valid-labels');
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 4500, validLabelCount: 3, validationAuroc: 0.72 }, cfg).reason, 'interval-not-elapsed');
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.99 }, cfg).reason, 'auroc-too-high');
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.4 }, cfg).reason, 'auroc-too-low');
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.98 }, cfg).reason, 'eligible');
  assert.equal(shouldFineTune({ nowMs: 5000, lastFineTuneMs: 1000, validLabelCount: 3, validationAuroc: 0.5 }, cfg).reason, 'eligible');
});

test('distillationLossWeight zero when no layers unfrozen', () => {
  assert.equal(distillationLossWeight(0.5, 0), 0);
  assert.equal(distillationLossWeight(0.5, 2), 0.5);
  assert.throws(() => distillationLossWeight(-1, 2), TypeError);
});

test('selectLeastConfidentSegments picks lowest confidence', () => {
  const preds = [
    { segmentId: 'a', startMs: 0, endMs: 90000, confidence: 0.9 },
    { segmentId: 'b', startMs: 90000, endMs: 180000, confidence: 0.1 },
    { segmentId: 'c', startMs: 180000, endMs: 270000, confidence: 0.5 },
  ];
  const selected = selectLeastConfidentSegments(preds, 2, 90000);
  assert.deepEqual(selected.map((s) => s.segmentId), ['b', 'c']);
});

test('selectLeastConfidentSegments orders by ascending confidence then start', () => {
  const confidences = [0.9, 0.1, 0.5, 0.35, 0.8, 0.2, 0.65, 0.05, 0.99, 0.45, 0.55, 0.75];
  const preds = confidences.map((confidence, index) => ({
    segmentId: `seg-${index + 1}`,
    startMs: index * 90000,
    endMs: (index + 1) * 90000,
    confidence,
  }));
  const selected = selectLeastConfidentSegments(preds, 10, 90000);
  assert.deepEqual(
    selected.map((s) => s.segmentId),
    ['seg-8', 'seg-2', 'seg-6', 'seg-4', 'seg-10', 'seg-3', 'seg-11', 'seg-7', 'seg-12', 'seg-5'],
  );
});

test('selectLeastConfidentSegments rejects wrong duration', () => {
  assert.throws(() => selectLeastConfidentSegments([{ segmentId: 'a', startMs: 0, endMs: 1000, confidence: 0.5 }], 1, 90000), RangeError);
});

test('computeEventMetrics counts overlaps with tolerance', () => {
  const truths = [{ startMs: 100000, endMs: 160000 }];
  const preds = [{ startMs: 50000, endMs: 90000 }];
  const metrics = computeEventMetrics(preds, truths, { preToleranceMs: 30000, postToleranceMs: 60000 });
  assert.equal(metrics.truePositives, 1);
  assert.equal(metrics.falsePositives, 0);
  assert.equal(metrics.sensitivity, 1);
});

test('computeEventMetrics handles no truths', () => {
  const metrics = computeEventMetrics([{ startMs: 0, endMs: 1000 }], []);
  assert.equal(metrics.sensitivity, null);
  assert.equal(metrics.falsePositives, 1);
});

test('falseAlarmsPerHour computes rate', () => {
  assert.equal(falseAlarmsPerHour(2, 3600000), 2);
  assert.throws(() => falseAlarmsPerHour(-1, 3600000), TypeError);
  assert.throws(() => falseAlarmsPerHour(1, 0), TypeError);
});

test('computeAuroc handles ties and separation', () => {
  assert.equal(computeAuroc([{ score: 0.9, label: 1 }, { score: 0.1, label: 0 }]), 1);
  assert.equal(computeAuroc([{ score: 0.5, label: 1 }, { score: 0.5, label: 0 }]), 0.5);
  assert.equal(computeAuroc([{ score: 0.1, label: 1 }, { score: 0.9, label: 0 }]), 0);
  assert.equal(computeAuroc([{ score: 0.1, label: 1 }]), null);
});

test('extractUsage reads token accounting from assistant/message', () => {
  const usage = extractUsage({
    type: 'assistant/message',
    data: { turn: 3, step: 1, usage: { inputTokens: 120, outputTokens: 45 } },
  });
  assert.deepEqual(usage, { source: 'assistant/message', turn: 3, input: 120, output: 45 });
  assert.equal(extractUsage({ type: 'assistant/message', data: { turn: 0, step: 0 } }), null);
  assert.equal(extractUsage({ type: 'turn/start', data: { turn: 0 } }), null);
  assert.equal(extractUsage(null), null);
});

test('classifyFailure uses real turn/end reasons and tool results', () => {
  assert.equal(classifyFailure({ type: 'turn/end', data: { turn: 0, reason: { kind: 'completed' } } }), null);
  assert.equal(classifyFailure({ type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'x', code: 'UNKNOWN' } } } }), 'turn:error');
  assert.equal(classifyFailure({ type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: 'user' } } }), 'turn:aborted');
  assert.equal(classifyFailure({ type: 'turn/end', data: { turn: 3, reason: { kind: 'max-tokens' } } }), 'turn:max-tokens');
  assert.equal(classifyFailure({ type: 'tool/result', data: { turn: 0, step: 0, message: { isError: true } } }), 'tool:error');
  assert.equal(classifyFailure({ type: 'tool/result', data: { turn: 0, step: 0, message: { isError: false } } }), null);
  assert.equal(classifyFailure({ type: 'tool/result', data: { turn: 0, step: 0, message: { isError: false }, error: { name: 'Bash', code: 'ENOENT' } } }), 'tool:error');
  assert.equal(classifyFailure({ type: 'assistant/message', data: { turn: 0, step: 0 } }), null);
});

async function readSection(ctx, name) {
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
  const section = sections.find((entry) => entry && entry.name === name);
  if (!section) return null;
  const text = typeof section.text === 'function' ? await section.text() : section.text;
  return typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text);
}

/**
 * Runs against the plugin instance the host already installed in `ctx`.
 * It must never call `apply()` again: the service is registered once by the host.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.reflect.get, 'function', 'runtimeCheck needs the host reflect registry');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `${SERVICE_NAME} must be provided by the installed plugin`);
  assert.equal(ctx.reflect.get(SERVICE_NAME), service, 'the service instance must be stable');

  for (const method of ['recordEvent', 'recordAnnotation', 'recordAnnotations', 'evaluateFineTuneRound', 'planActiveLearning', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must exist`);
  }

  const start = service.snapshot();
  assert.equal(start.config.fineTuneIntervalMs, 3 * 60 * 60 * 1000, 'three-hour fine-tune window');
  assert.equal(start.config.trainRatio, 0.85);
  assert.equal(start.config.activeLearningSegmentMs, 90 * 1000);
  assert.equal(start.config.activeLearningSegmentCount, 10);
  assert.equal(typeof start.eventCount, 'number');
  assert.equal(typeof start.tokenTotals.input, 'number');
  assert.equal(typeof start.tokenTotals.output, 'number');
  assert.equal(typeof start.failureCounts, 'object');

  // Real event recording: append a legal turn lifecycle to a real session.
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const beforeEvents = service.snapshot();
  await session.append('turn/start', { turn: 0 });
  await session.append('step/start', { turn: 0, step: 0 });
  await session.append('step/end', { turn: 0, step: 0 });
  await session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  await new Promise((resolve) => setImmediate(resolve));
  const afterEvents = service.snapshot();
  assert.equal(afterEvents.eventCount - beforeEvents.eventCount, 4, 'every real session event must be recorded');
  assert.equal(afterEvents.failureCounts['turn:completed'], undefined, 'a completed turn is not a failure');

  await session.append('turn/start', { turn: 1 });
  await session.append('turn/end', { turn: 1, reason: { kind: 'max-tokens' } });
  await new Promise((resolve) => setImmediate(resolve));
  const afterFailure = service.snapshot();
  assert.equal(afterFailure.failureCounts['turn:max-tokens'], 1, 'a truncated turn must be counted as a failure');

  // Weak labels: yes/no are kept, uncertain is excluded from training.
  const annotations = service.recordAnnotations([
    { alertId: 'alert-1', annotation: 'yes', timestampMs: 1000 },
    { alertId: 'alert-2', annotation: 'uncertain', timestampMs: 2000 },
    { alertId: 'alert-3', annotation: 'no', timestampMs: 3000 },
  ]);
  assert.equal(annotations.labels.length, 2);
  assert.deepEqual(annotations.excluded, ['alert-2']);
  const afterLabels = service.snapshot();
  assert.equal(afterLabels.labelCount - start.labelCount, 2, 'two weak labels must be stored');
  assert.equal(afterLabels.excludedCount - start.excludedCount, 1, 'the uncertain annotation must be excluded');
  assert.throws(() => service.recordAnnotation('alert-x', 'maybe', 4000), RangeError, 'unknown annotations are rejected');
  assert.equal(service.snapshot().labelCount, afterLabels.labelCount, 'a rejected annotation must not be stored');

  // Fine-tune gate: labels exist, three-hour window honoured.
  const T0 = 4_000_000_000_000;
  const first = service.evaluateFineTuneRound({ nowMs: T0, validationAuroc: null });
  assert.equal(first.run, true, 'an elapsed window with valid labels must fine-tune');
  const roundsAfter = service.snapshot().fineTuneRounds;
  assert.equal(roundsAfter.length - start.fineTuneRounds.length, 1, 'the fine-tune round must be recorded');
  assert.equal(roundsAfter[roundsAfter.length - 1].labelCount, afterLabels.labelCount, 'the round records the labels used');
  const tooSoon = service.evaluateFineTuneRound({ nowMs: T0 + 60 * 60 * 1000, validationAuroc: null });
  assert.equal(tooSoon.run, false, 'a second round inside the window must not run');
  assert.equal(tooSoon.reason, 'interval-not-elapsed');
  const tooGood = service.evaluateFineTuneRound({ nowMs: T0 + 3 * 60 * 60 * 1000, validationAuroc: 0.99 });
  assert.equal(tooGood.run, false, 'a saturated validation AUROC must skip the round');
  const tooLow = service.evaluateFineTuneRound({ nowMs: T0 + 6 * 60 * 60 * 1000, validationAuroc: 0.4 });
  assert.equal(tooLow.run, false, 'a broken validation AUROC must skip the round');

  // Active learning: ten least-confident 90 s segments.
  const confidences = [0.9, 0.1, 0.5, 0.35, 0.8, 0.2, 0.65, 0.05, 0.99, 0.45, 0.55, 0.75];
  const predictions = confidences.map((confidence, index) => ({
    segmentId: `seg-${index + 1}`,
    startMs: index * 90000,
    endMs: (index + 1) * 90000,
    confidence,
  }));
  const roundsBefore = service.snapshot().activeLearningRounds.length;
  const selected = service.planActiveLearning(predictions);
  assert.equal(selected.length, 10, 'active learning targets ten segments');
  assert.deepEqual(
    selected.map((item) => item.segmentId),
    ['seg-8', 'seg-2', 'seg-6', 'seg-4', 'seg-10', 'seg-3', 'seg-11', 'seg-7', 'seg-12', 'seg-5'],
    'segments are ordered by ascending confidence',
  );
  const activeRounds = service.snapshot().activeLearningRounds;
  assert.equal(activeRounds.length - roundsBefore, 1, 'the active-learning round must be recorded');
  assert.deepEqual(activeRounds[activeRounds.length - 1].selectedIds, selected.map((item) => item.segmentId));
  assert.throws(
    () => service.planActiveLearning([{ segmentId: 'bad', startMs: 0, endMs: 60 * 1000, confidence: 0.2 }]),
    RangeError,
    'only 90 s segments are accepted',
  );
  assert.equal(service.snapshot().activeLearningRounds.length, activeRounds.length, 'a rejected plan must not be recorded');

  // The model-visible section reflects the live state.
  const promptText = await readSection(ctx, SECTION_NAME);
  assert.ok(promptText, `${SECTION_NAME} must be registered on the system prompt`);
  const snap = service.snapshot();
  assert.ok(promptText.includes('- recorded events: '), 'the section must expose the recorded event count');
  assert.ok(promptText.includes(`- weak labels: ${snap.labelCount} (excluded uncertain: ${snap.excludedCount})`), 'the section must expose weak labels');
  assert.ok(promptText.includes(`- fine-tune rounds: ${snap.fineTuneRounds.length}`), 'the section must expose fine-tune rounds');
  assert.ok(promptText.includes(`- active-learning rounds: ${snap.activeLearningRounds.length}`), 'the section must expose active-learning rounds');

  service.recordAnnotation('alert-4', 'yes', 5000);
  const promptTextAfter = await readSection(ctx, SECTION_NAME);
  assert.ok(promptTextAfter && promptTextAfter !== promptText, 'the section must follow the live service state');
  assert.ok(promptTextAfter.includes(`- weak labels: ${service.snapshot().labelCount} `), 'the new label must be visible to the model');

  assert.ok(service.snapshot().eventCount > start.eventCount, 'recorded events must accumulate across the check');
}