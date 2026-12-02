// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  prepareMarkerList,
  validateAnnotation,
  nextStage,
  shouldBoost,
  boostStep,
  detectMixed,
  consensusSimilarity,
  selectFormattingHistory,
  formattingMode,
  latestFeedback,
  STAGES,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'cassia-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('prepareMarkerList truncates, dedupes, drops blanks', () => {
  const out = prepareMarkerList(['CD3D', ' cd3d ', '', 'MS4A1', 42, 'CD3D', 'LYZ'], 3);
  assert.deepEqual(out, ['CD3D', 'MS4A1', 'LYZ']);
});

test('prepareMarkerList rejects non-array and bad max', () => {
  assert.throws(() => prepareMarkerList('CD3D'), TypeError);
  assert.throws(() => prepareMarkerList(['A'], 0), TypeError);
  assert.throws(() => prepareMarkerList(['A'], 1.5), TypeError);
});

test('validateAnnotation passes on consistent input', () => {
  const res = validateAnnotation({ label: 'T cell', keyMarkers: ['CD3D'] }, ['CD3D', 'MS4A1']);
  assert.equal(res.ok, true);
  assert.deepEqual(res.reasons, []);
});

test('validateAnnotation flags missing markers and empty label', () => {
  const res = validateAnnotation({ label: '', keyMarkers: ['CD3D', 'NOPE'] }, ['CD3D']);
  assert.equal(res.ok, false);
  assert.deepEqual(res.reasons, [
    'missing annotation label',
    'key markers absent from input list: NOPE',
  ]);
  const noMarkers = validateAnnotation({ label: 'T cell', keyMarkers: [] }, ['CD3D']);
  assert.equal(noMarkers.ok, false);
  assert.deepEqual(noMarkers.reasons, ['no key markers cited']);
});

test('validateAnnotation rejects non-object annotation', () => {
  assert.throws(() => validateAnnotation(null, []), TypeError);
  assert.throws(() => validateAnnotation({}, 'x'), TypeError);
});

test('nextStage follows the sequential pipeline', () => {
  assert.equal(nextStage({ stage: 'annotate' }), 'validate');
  assert.equal(nextStage({ stage: 'validate', validationPassed: true }), 'format');
  assert.equal(nextStage({ stage: 'validate', validationPassed: false, validationIterations: 1 }), 'annotate');
  assert.equal(nextStage({ stage: 'validate', validationPassed: false, validationIterations: 3 }), 'format');
  assert.equal(nextStage({ stage: 'format' }), 'score');
  assert.equal(nextStage({ stage: 'score' }), 'report');
  assert.equal(nextStage({ stage: 'report' }), 'done');
});

test('nextStage rejects unknown stage and bad counters', () => {
  assert.throws(() => nextStage({ stage: 'bogus' }), TypeError);
  assert.throws(() => nextStage({ stage: 'validate', validationIterations: -1 }), TypeError);
});

test('shouldBoost gates on threshold', () => {
  assert.equal(shouldBoost(74), true);
  assert.equal(shouldBoost(75), false);
  assert.equal(shouldBoost(90, 95), true);
  assert.throws(() => shouldBoost(-1), RangeError);
  assert.throws(() => shouldBoost(101), RangeError);
  assert.throws(() => shouldBoost('x'), TypeError);
});

test('boostStep cycles hypothesize->query->verify and stops at max', () => {
  assert.equal(boostStep({ phase: 'hypothesize', iterations: 0 }), 'query');
  assert.equal(boostStep({ phase: 'query', iterations: 0 }), 'verify');
  assert.equal(boostStep({ phase: 'verify', iterations: 0 }), 'hypothesize');
  assert.equal(boostStep({ phase: 'verify', iterations: 5 }), 'done');
  assert.equal(boostStep({ phase: 'verify', iterations: 1, converged: true }), 'done');
  assert.throws(() => boostStep({ phase: 'nope' }), TypeError);
});

test('detectMixed identifies distinct labels', () => {
  assert.deepEqual(detectMixed(['T cell', 'B cell']), { mixed: true, distinctCount: 2 });
  assert.deepEqual(detectMixed(['T-Cell', 't cell']), { mixed: false, distinctCount: 1 });
  assert.deepEqual(detectMixed([]), { mixed: false, distinctCount: 0 });
  assert.throws(() => detectMixed('x'), TypeError);
});

test('consensusSimilarity is 1 for unanimous runs', () => {
  const runs = [
    { general: 'T cell', subtype: 'CD8 T cell' },
    { general: 'T cell', subtype: 'CD8 T cell' },
    { general: 'T cell', subtype: 'CD8 T cell' },
  ];
  assert.equal(consensusSimilarity(runs), 1);
});

test('consensusSimilarity penalizes disagreement', () => {
  const runs = [
    { general: 'T cell', subtype: 'CD8 T cell' },
    { general: 'B cell', subtype: 'plasma cell' },
  ];
  const score = consensusSimilarity(runs);
  assert.ok(score < 1);
  assert.ok(score >= 0);
});

test('consensusSimilarity rejects empty and bad weights', () => {
  assert.throws(() => consensusSimilarity([]), TypeError);
  assert.throws(() => consensusSimilarity([{ general: 'a' }], { general: 0, subtype: 0 }), RangeError);
});

test('selectFormattingHistory keeps final exchange on success', () => {
  const conv = [{ role: 'a' }, { role: 'b' }, { role: 'c' }];
  assert.deepEqual(selectFormattingHistory(conv, true), [{ role: 'c' }]);
  assert.deepEqual(selectFormattingHistory(conv, false), conv);
  assert.throws(() => selectFormattingHistory('x', true), TypeError);
});

test('formattingMode names both paper states', () => {
  assert.equal(formattingMode(true), 'validated-exchange');
  assert.equal(formattingMode(false), 'full-conversation');
});

test('latestFeedback returns the newest validator feedback', () => {
  const run = {
    conversation: [
      { role: 'annotator', annotation: {} },
      { role: 'validator', passed: false, feedback: 'first' },
      { role: 'validator', passed: false, feedback: ' ' },
      { role: 'validator', passed: true, feedback: '' },
    ],
  };
  assert.equal(latestFeedback(run), 'first');
  assert.equal(latestFeedback(null), '');
});

test('pipeline service drives a full successful run', () => {
  const service = apply({}, {});
  const run = service.startRun({ species: 'human', tissue: 'blood', markers: ['CD3D', 'MS4A1'] });
  assert.equal(run.stage, 'annotate');
  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const v = service.recordValidation(run.id, { passed: true });
  assert.equal(v.stage, 'format');
  service.recordFormatting(run.id, { label: 'T cell' });
  service.recordScore(run.id, 92);
  const done = service.recordReport(run.id, { summary: 'ok' });
  assert.equal(done.stage, 'done');
  assert.equal(done.finished, true);
});

test('pipeline service iterates on validation failure up to the cap', () => {
  const service = apply({}, { maxValidationIterations: 2 });
  const run = service.startRun({ markers: ['CD3D'] });
  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const v1 = service.recordValidation(run.id, { passed: false, feedback: 'mismatch' });
  assert.equal(v1.stage, 'annotate');
  assert.equal(v1.validationIterations, 1);
  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const v2 = service.recordValidation(run.id, { passed: false });
  assert.equal(v2.stage, 'format');
  assert.equal(v2.validationIterations, 2);
});

test('pipeline service rejects out-of-order calls', () => {
  const service = apply({}, {});
  const run = service.startRun({ markers: [] });
  assert.throws(() => service.recordScore(run.id, 50), /stage/);
  assert.throws(() => service.recordValidation('missing', {}), /unknown run/);
});

test('formatting snapshot exposes the selected history', () => {
  const service = apply({}, {});
  const passed = service.startRun({ markers: ['CD3D'] });
  service.recordAnnotation(passed.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  service.recordValidation(passed.id, { passed: true });
  const okSnapshot = service.recordFormatting(passed.id, {});
  assert.deepEqual(okSnapshot.formatting, { mode: 'validated-exchange', historyLength: 1 });

  const failed = service.startRun({ markers: ['CD3D'] });
  service.recordAnnotation(failed.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const firstFailure = service.recordValidation(failed.id, { passed: false, feedback: 'weak reasoning' });
  assert.equal(firstFailure.stage, 'annotate');
  // Default cap is three iterations; the third failure forwards the run to formatting.
  for (const feedback of ['still weak', 'third failure']) {
    service.recordAnnotation(failed.id, { label: 'T cell', keyMarkers: ['CD3D'] });
    const verdict = service.recordValidation(failed.id, { passed: false, feedback });
    assert.equal(verdict.validationIterations, feedback === 'still weak' ? 2 : 3);
  }
  const failedSnapshot = service.recordFormatting(failed.id, {});
  assert.equal(failedSnapshot.formatting.mode, 'full-conversation');
  assert.ok(failedSnapshot.formatting.historyLength > 1);
  assert.equal(service.describe(failed.id).formatting.historyLength, failedSnapshot.formatting.historyLength);
});

test('boost loop only starts below threshold and terminates', () => {
  const service = apply({}, { lowQualityThreshold: 75, maxBoostIterations: 2 });
  const run = service.startRun({ markers: ['A'] });
  service.recordAnnotation(run.id, { label: 'X', keyMarkers: ['A'] });
  service.recordValidation(run.id, { passed: true });
  service.recordFormatting(run.id, {});
  service.recordScore(run.id, 90);
  assert.deepEqual(service.startBoost(run.id), { started: false, reason: 'score above low-quality threshold' });

  const run2 = service.startRun({ markers: ['A'] });
  service.recordAnnotation(run2.id, { label: 'X', keyMarkers: ['A'] });
  service.recordValidation(run2.id, { passed: true });
  service.recordFormatting(run2.id, {});
  service.recordScore(run2.id, 60);
  assert.equal(service.startBoost(run2.id).started, true);
  let phase = 'hypothesize';
  let guard = 0;
  while (phase !== 'done' && guard < 20) {
    phase = service.advanceBoost(run2.id, {}).phase;
    guard += 1;
  }
  assert.equal(phase, 'done');
  assert.ok(guard <= 8);
});

test('renderPromptSection follows live run state', () => {
  const sections = [];
  const fakeCtx = { provide() {}, systemPrompt: { section: (entry) => sections.push(entry) } };
  const service = apply(fakeCtx, {});
  assert.equal(sections.length, 1);

  const idle = sections[0].text({});
  assert.match(idle, /CASSIA-style sequential multi-agent pipeline/);
  assert.match(idle, /Pipeline state: idle/);

  const run = service.startRun({ species: 'human', tissue: 'lung', markers: ['CD3D', 'NKG7'] });
  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  service.recordValidation(run.id, { passed: false, feedback: 'NKG7 is not supported' });

  const live = sections[0].text({});
  assert.match(live, /^Pipeline stage: annotate$/m);
  assert.match(live, /^Validation iteration: 1\/3$/m);
  assert.match(live, /Latest validator feedback: NKG7 is not supported/);

  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  service.recordValidation(run.id, { passed: true });
  const formatted = sections[0].text({});
  assert.match(formatted, /^Pipeline stage: format$/m);
  assert.ok(!formatted.includes('NKG7 is not supported'), 'a passing validation must not keep stale feedback');
});

test('current run tracks the latest started run', () => {
  const service = apply({}, {});
  assert.equal(service.current(), null);
  const first = service.startRun({ markers: ['A'] });
  const second = service.startRun({ markers: ['B'] });
  assert.equal(service.current().id, second.id);
  assert.equal(service.activateRun(first.id).id, first.id);
  assert.equal(service.current().id, first.id);
  assert.throws(() => service.activateRun('missing'), /unknown run/);
});

test('STAGES is the documented order', () => {
  assert.deepEqual([...STAGES], ['annotate', 'validate', 'format', 'score', 'report']);
});

/**
 * Behavioural check inside a real installed DSH host.
 * The host calls this as runtimeCheck(ctx, assert, helpers); helpers carry
 * entryId/role only when the caller supplies them.
 */
export async function runtimeCheck(ctx, assert, helpers = {}) {
  assert.ok(ctx, 'ctx is required');
  if (helpers.role !== undefined) assert.equal(helpers.role, 'orchestration');

  const sectionOf = (assembly) => (assembly?.sections ?? [])
    .filter((section) => typeof section.name === 'string' && section.name.startsWith('cassiaPipeline'));

  const baseline = sectionOf(await ctx.systemPrompt.assemble({}));
  assert.equal(baseline.length, 1, 'exactly one cassiaPipeline section must be registered');
  assert.ok(typeof baseline[0].text === 'string' && baseline[0].text.length > 0, 'section must carry text');

  const service = ctx.reflect.get('cassiaPipeline');
  assert.ok(service && typeof service === 'object', 'the installed host must expose the cassiaPipeline service');
  for (const method of ['startRun', 'recordAnnotation', 'recordValidation', 'recordFormatting', 'recordScore', 'recordReport', 'startBoost', 'advanceBoost', 'describe']) {
    assert.equal(typeof service[method], 'function', 'cassiaPipeline.' + method + ' must be callable');
  }
  assert.equal(service.config.maxValidationIterations, 3);
  assert.equal(service.config.lowQualityThreshold, 75);
  assert.equal(service.config.maxBoostIterations, 5);
  assert.equal(service.config.maxMarkers, 50);

  const run = service.startRun({ species: 'human', tissue: 'lung', markers: ['CD3D', 'MS4A1', 'CD3D'] });
  assert.equal(run.stage, 'annotate');
  assert.equal(run.markerCount, 2);

  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const rejected = service.recordValidation(run.id, { passed: false, feedback: 'cited marker CD3D does not support the claimed subtype' });
  assert.equal(rejected.stage, 'annotate');
  assert.equal(rejected.validationIterations, 1);

  const live = sectionOf(await ctx.systemPrompt.assemble({}))[0];
  const liveLines = live.text.split('\n');
  assert.ok(liveLines.some((line) => /stage/i.test(line) && /annotate/i.test(line)),
    'the assembled prompt must name the live stage; got: ' + JSON.stringify(liveLines.filter((line) => /stage/i.test(line))));
  assert.ok(liveLines.some((line) => /iteration/i.test(line) && /\b1\b/.test(line)),
    'the assembled prompt must expose the live iteration count');
  assert.ok(live.text.includes('cited marker CD3D does not support the claimed subtype'),
    'the assembled prompt must return validator feedback to the annotator');

  service.recordAnnotation(run.id, { label: 'T cell', keyMarkers: ['CD3D'] });
  const accepted = service.recordValidation(run.id, { passed: true });
  assert.equal(accepted.stage, 'format');
  const afterPass = sectionOf(await ctx.systemPrompt.assemble({}))[0].text;
  assert.ok(afterPass.split('\n').some((line) => /stage/i.test(line) && /format/i.test(line)),
    'a passing validation must move the model-visible stage to formatting');
  assert.ok(!afterPass.includes('cited marker CD3D does not support the claimed subtype'),
    'a passing validation must not re-send stale feedback');

  service.recordFormatting(run.id, { label: 'T cell' });
  assert.deepEqual(service.describe(run.id).formatting, { mode: 'validated-exchange', historyLength: 1 });
  service.recordScore(run.id, 88);
  const done = service.recordReport(run.id, { summary: 'complete' });
  assert.equal(done.finished, true);
  assert.equal(done.score, 88);

  assert.throws(() => service.recordScore(run.id, 10), /stage/);
  assert.throws(() => service.describe('no-such-run'), /unknown run/);

  const text = sectionOf(await ctx.systemPrompt.assemble({}))[0].text;
  assert.match(text, /Maximum validation iterations: 3/);
  assert.match(text, /Scores below 75/);
  assert.match(text, /at most 5 iterations/i);
}