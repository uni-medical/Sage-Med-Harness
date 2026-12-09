// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import plugin, {
  name,
  inject,
  apply,
  parseTaggedOutput,
  lcsLength,
  similarityRatio,
  splitSentences,
  alignToNote,
  resolveDetection,
  resolveLocalization,
  planOrchestration,
  buildDetectionArbitrationPrompt,
  buildLocalizationArbitrationPrompt,
  buildCorrectionPrompt,
  runStage,
} from './index.mjs';

const SERVICE = 'medguardsOrchestration.service';
const SECTION = 'medguardsOrchestration.protocol';

const DET_A = { decision: 1, reasoning: 'looks wrong', confidence: 91 };
const DET_B = { decision: 1, reasoning: 'looks wrong', confidence: 73 };
const DET_BAD = { decision: 0, reasoning: 'looks fine', confidence: 64 };
const LOC_A = { sentence: 'Patient has pneumonia.', reasoning: 'sounds wrong', confidence: 88 };
const LOC_B = { sentence: 'Patient has pneumonia.', reasoning: 'also wrong', confidence: 77 };

test('exports the plugin identity and required services inject', () => {
  assert.equal(name, 'medguards-orchestration');
  assert.deepEqual(inject, ['agents', 'systemPrompt']);
  assert.equal(plugin.name, name);
  assert.equal(plugin.apply, apply);
  assert.deepEqual(plugin.inject, ['agents', 'systemPrompt']);
});

test('parseTaggedOutput extracts reasoning, confidence and result', () => {
  const out = parseTaggedOutput(
    '\u003cthink\u003ethe note says fever so it is wrong\u003c/think\u003e<confidence>91</confidence><result>INCORRECT</result>',
  );
  assert.equal(out.reasoning, 'the note says fever so it is wrong');
  assert.equal(out.confidence, 91);
  assert.equal(out.result, 'INCORRECT');
  assert.equal(out.wellFormed, true);
});

test('parseTaggedOutput recovers reasoning after a bare thinking marker', () => {
  const out = parseTaggedOutput(
    'checking  thinkingthe antibiotic is wrong <confidence>87</confidence> <result>INCORRECT</result>',
  );
  assert.equal(out.reasoning, 'the antibiotic is wrong');
  assert.equal(out.confidence, 87);
  assert.equal(out.result, 'INCORRECT');
  assert.equal(out.wellFormed, true);
});

test('parseTaggedOutput accepts a reply that omits the optional thinking trace', () => {
  const out = parseTaggedOutput('<confidence>88</confidence><result>Patient has pneumonia.</result>');
  assert.equal(out.reasoning, null);
  assert.equal(out.confidence, 88);
  assert.equal(out.result, 'Patient has pneumonia.');
  assert.equal(out.wellFormed, true);
});

test('parseTaggedOutput reports out-of-range confidence instead of clamping it', () => {
  const out = parseTaggedOutput('<confidence>250</confidence><result>CORRECT</result>');
  assert.equal(out.confidence, null);
  assert.equal(out.wellFormed, false);
});

test('parseTaggedOutput reports partial output as not well formed', () => {
  const out = parseTaggedOutput('<result>CORRECT</result>');
  assert.equal(out.confidence, null);
  assert.equal(out.reasoning, null);
  assert.equal(out.result, 'CORRECT');
  assert.equal(out.wellFormed, false);
});

test('parseTaggedOutput rejects non-string input', () => {
  assert.throws(() => parseTaggedOutput(null), TypeError);
});

test('lcsLength and similarityRatio follow 2*M/(|a|+|b|)', () => {
  assert.equal(lcsLength('abcd', 'abxd'), 3);
  assert.equal(similarityRatio('abcd', 'abxd'), 0.75);
  assert.equal(similarityRatio('', 'abc'), 0);
  assert.equal(similarityRatio('abc', 'abc'), 1);
});

test('splitSentences splits on sentence boundaries', () => {
  assert.deepEqual(splitSentences('Patient has fever. Patient has pneumonia.'), [
    'Patient has fever.',
    'Patient has pneumonia.',
  ]);
});

test('alignToNote picks the most similar sentence exactly', () => {
  const aligned = alignToNote(
    'Patient has pneumonia',
    'Patient has fever. Patient has pneumonia. Patient has pneumonia history.',
  );
  assert.equal(aligned.sentence, 'Patient has pneumonia.');
  assert.equal(aligned.index, 1);
  assert.equal(aligned.score, 42 / 43);
});

test('alignToNote tolerates a note without sentence boundaries', () => {
  const aligned = alignToNote('pneumonia', 'pneumonia');
  assert.equal(aligned.sentence, 'pneumonia');
  assert.equal(aligned.index, 0);
  assert.equal(aligned.score, 1);
});

test('resolveDetection agrees without arbitration', () => {
  assert.deepEqual(resolveDetection(DET_A, DET_B), { decision: 1, arbitrated: false });
  assert.deepEqual(resolveDetection(DET_BAD, { ...DET_BAD }), { decision: 0, arbitrated: false });
});

test('resolveDetection disagrees and asks for arbitration', () => {
  assert.deepEqual(resolveDetection(DET_A, DET_BAD), { decision: null, arbitrated: true });
});

test('resolveLocalization agrees on the sentence', () => {
  assert.deepEqual(resolveLocalization(LOC_A, LOC_B), {
    sentence: 'Patient has pneumonia.',
    arbitrated: false,
  });
});

test('resolveLocalization disagrees', () => {
  assert.deepEqual(
    resolveLocalization(LOC_A, { sentence: 'Patient has fever.', reasoning: 'looks wrong', confidence: 80 }),
    { sentence: null, arbitrated: true },
  );
});

test('planOrchestration short-circuits on detection agreement of no error', () => {
  const plan = planOrchestration({
    note: 'A. B.',
    detectionA: { decision: 0, reasoning: 'r', confidence: 90 },
    detectionB: { decision: 0, reasoning: 'r', confidence: 90 },
    localizationA: { sentence: 'A.', reasoning: 'r', confidence: 90 },
    localizationB: { sentence: 'A.', reasoning: 'r', confidence: 90 },
  });
  assert.equal(plan.detection.arbitrated, false);
  assert.equal(plan.detection.decision, 0);
  assert.equal(plan.detection.arbitrationPrompt, null);
  assert.equal(plan.localization, null);
  assert.equal(plan.correction, null);
});

test('planOrchestration triggers detection arbitration', () => {
  const plan = planOrchestration({
    note: 'A. B.',
    detectionA: DET_A,
    detectionB: DET_BAD,
    localizationA: LOC_A,
    localizationB: LOC_B,
  });
  assert.equal(plan.detection.arbitrated, true);
  assert.match(plan.detection.arbitrationPrompt, /Reviewer 1/);
  assert.match(plan.detection.arbitrationPrompt, /decision=1/);
  assert.match(plan.detection.arbitrationPrompt, /decision=0/);
  assert.equal(plan.localization, null);
  assert.equal(plan.correction, null);
});

test('planOrchestration triggers localization arbitration', () => {
  const plan = planOrchestration({
    note: 'Patient has fever. Patient has pneumonia.',
    detectionA: DET_A,
    detectionB: DET_B,
    localizationA: LOC_A,
    localizationB: { sentence: 'Patient has fever.', reasoning: 'looks wrong', confidence: 70 },
  });
  assert.equal(plan.detection.arbitrated, false);
  assert.equal(plan.localization.arbitrated, true);
  assert.match(plan.localization.arbitrationPrompt, /sentence=Patient has pneumonia\./);
  assert.match(plan.localization.arbitrationPrompt, /sentence=Patient has fever\./);
  assert.equal(plan.correction, null);
});

test('planOrchestration produces correction prompt on full agreement', () => {
  const plan = planOrchestration({
    note: 'Patient has fever. Patient has pneumonia.',
    detectionA: DET_A,
    detectionB: DET_B,
    localizationA: LOC_A,
    localizationB: LOC_B,
  });
  assert.equal(plan.localization.arbitrated, false);
  assert.equal(plan.localization.aligned.sentence, 'Patient has pneumonia.');
  assert.match(plan.correction.prompt, /Patient has fever\. Patient has pneumonia\./);
  assert.match(plan.correction.prompt, /Predicted erroneous sentence:\nPatient has pneumonia\./);
});

test('buildDetectionArbitrationPrompt includes both reviewers and required fields', () => {
  const p = buildDetectionArbitrationPrompt('note', DET_A, DET_BAD);
  assert.match(p, /decision=1/);
  assert.match(p, /confidence=91/);
  assert.match(p, /looks wrong/);
  assert.match(p, /decision=0/);
  assert.match(p, /confidence=64/);
  assert.match(p, /looks fine/);
  assert.match(p, /note/);
});

test('buildLocalizationArbitrationPrompt includes both sentences and reasonings', () => {
  const p = buildLocalizationArbitrationPrompt('note', LOC_A, {
    sentence: 'Patient has fever.',
    reasoning: 'wrong sentence',
    confidence: 70,
  });
  assert.match(p, /sentence=Patient has pneumonia\./);
  assert.match(p, /sentence=Patient has fever\./);
  assert.match(p, /sounds wrong/);
  assert.match(p, /wrong sentence/);
});

test('buildCorrectionPrompt rejects empty sentence', () => {
  assert.throws(() => buildCorrectionPrompt('note', '   '), /non-empty/);
});

test('typed inputs are validated at the boundary', () => {
  assert.throws(() => resolveDetection({ decision: 2, reasoning: 'r', confidence: 50 }, DET_B), /decision/);
  assert.throws(
    () => buildDetectionArbitrationPrompt('note', { decision: 1, reasoning: 'r', confidence: 'high' }, DET_B),
    /confidence/,
  );
  assert.throws(
    () => resolveLocalization({ sentence: '   ', reasoning: 'r', confidence: 50 }, LOC_A),
    /non-empty/,
  );
});

test('runStage validates its arguments before touching the host', async () => {
  await assert.rejects(() => runStage(null, { prompt: 'x' }), /agents/);
  await assert.rejects(() => runStage({}, { prompt: '   ' }), /prompt/);
});

test('apply registers the service and the prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (n, s) => {
      provided[n] = s;
    },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(ctx, {});
  assert.equal(provided[SERVICE], svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION);
  assert.equal(sections[0].order, 900);
  assert.match(sections[0].text, /MedGuards orchestration protocol/);
  assert.equal(typeof svc.runStage, 'function');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');

  // Service lookup goes through the real service registry, not an internal map.
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, 'service must be registered on real ctx');
  for (const fn of [
    'planOrchestration',
    'resolveDetection',
    'resolveLocalization',
    'alignToNote',
    'similarityRatio',
    'lcsLength',
    'parseTaggedOutput',
    'buildDetectionArbitrationPrompt',
    'buildLocalizationArbitrationPrompt',
    'buildCorrectionPrompt',
    'runStage',
  ]) {
    assert.equal(typeof svc[fn], 'function', `service.${fn} must be a function`);
  }

  // The section really landed in the assembled system prompt.
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((s) => s.name === SECTION);
  assert.ok(section, 'prompt section must be assembled');
  for (const token of [
    'MedGuards orchestration protocol',
    'detection',
    'arbitration',
    'localization',
    'correction',
    '2*M/(|xi|+|s|)',
  ]) {
    assert.ok(section.text.includes(token), `prompt section must mention ${token}`);
  }

  // Deterministic orchestration on the real service instance.
  const note = 'Patient has fever. Patient has pneumonia.';
  const aligned = svc.alignToNote('Patient has pneumonia', note);
  assert.equal(aligned.sentence, 'Patient has pneumonia.');
  assert.equal(aligned.index, 1);
  assert.equal(aligned.score, 42 / 43);
  assert.equal(svc.similarityRatio('abcd', 'abxd'), 0.75);

  const consensus = svc.planOrchestration({
    note,
    detectionA: { decision: 1, reasoning: 'r', confidence: 90 },
    detectionB: { decision: 1, reasoning: 'r', confidence: 80 },
    localizationA: { sentence: 'Patient has pneumonia.', reasoning: 'r', confidence: 90 },
    localizationB: { sentence: 'Patient has pneumonia.', reasoning: 'r', confidence: 80 },
  });
  assert.equal(consensus.detection.arbitrated, false);
  assert.equal(consensus.detection.decision, 1);
  assert.equal(consensus.localization.aligned.sentence, 'Patient has pneumonia.');
  assert.ok(consensus.correction && consensus.correction.prompt.length > 0);

  const disagreement = svc.planOrchestration({
    note,
    detectionA: { decision: 1, reasoning: 'r', confidence: 90 },
    detectionB: { decision: 0, reasoning: 'r', confidence: 80 },
    localizationA: { sentence: 'Patient has pneumonia.', reasoning: 'r', confidence: 90 },
    localizationB: { sentence: 'Patient has fever.', reasoning: 'r', confidence: 80 },
  });
  assert.equal(disagreement.detection.arbitrated, true);
  assert.equal(disagreement.detection.decision, null);
  assert.equal(disagreement.localization, null);
  assert.equal(disagreement.correction, null);

  // Rejection path on the real ctx.
  assert.throws(
    () =>
      svc.planOrchestration({
        note: 'x',
        detectionA: { decision: 5, reasoning: '', confidence: 1 },
        detectionB: { decision: 0, reasoning: '', confidence: 1 },
        localizationA: { sentence: '', reasoning: '', confidence: 1 },
        localizationB: { sentence: '', reasoning: '', confidence: 1 },
      }),
    /decision/,
  );

}