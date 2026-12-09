// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  apply, createService, name,
  softmax2, parseClipCall, parseDiagnosisAnswer,
  buildScreeningPrompt, buildDiagnosisPrompt, buildRefinementPrompt,
  runPipeline, DEFAULT_THRESHOLD,
} from './index.mjs';

// Stage detection mirrors the mechanism contract: prompts must be recognizable by the
// markers the paper defines (CLIP call syntax / diagnosis answer sentence / No Finding).
const stageOf = prompt => {
  const text = String(prompt);
  if (/Does the patient have|Therefore, my answer is/i.test(text)) return 'diagnosis';
  if (/No Finding/i.test(text)) return 'refinement';
  if (/CLIP/i.test(text)) return 'screening';
  return 'unknown';
};

const makeInjections = ({clip, scores, diagnosis}) => {
  const log = {prompts: [], vlms: 0, screening: 0};
  const llm = async prompt => {
    const stage = stageOf(prompt);
    log.prompts.push({stage, prompt: String(prompt)});
    if (stage === 'screening') {
      const index = log.screening++;
      return index % 2 === 0 ? clip(index / 2) : 'All listed findings screened.';
    }
    if (stage === 'diagnosis') {
      return `Guideline reasoning follows the findings. Therefore, my answer is: ${diagnosis}.`;
    }
    return 'Cross-disease reasoning reviewed. Therefore, my answer is: yes.';
  };
  const vlm = async () => {
    const value = scores(log.vlms++);
    return {pos: value[0], neg: value[1]};
  };
  return {log, llm, vlm};
};

const stagesOf = log => log.prompts.map(item => item.stage);

test('softmax2 separates positive and negative, sums to one', () => {
  const [p, n] = softmax2(1, 0);
  assert.ok(p > n);
  assert.ok(Math.abs(p + n - 1) < 1e-9);
});

test('softmax2 equal similarities give an exact tie at 0.5', () => {
  const [p, n] = softmax2(0.5, 0.5);
  assert.ok(Math.abs(p - 0.5) < 1e-9);
  assert.ok(Math.abs(n - 0.5) < 1e-9);
});

test('softmax2 rejects non-finite similarities', () => {
  assert.throws(() => softmax2(NaN, 0));
  assert.throws(() => softmax2(0, Infinity));
  assert.throws(() => softmax2('1', 0));
});

test('parseClipCall extracts positive and negative descriptions', () => {
  const r = parseClipCall('CLIP: [abnormal contour] / [normal contour] ->');
  assert.equal(r.positive, 'abnormal contour');
  assert.equal(r.negative, 'normal contour');
  assert.equal(r.raw, 'CLIP: [abnormal contour] / [normal contour] ->');
});

test('parseClipCall ignores text without a tool call', () => {
  assert.equal(parseClipCall('no call here'), null);
  assert.equal(parseClipCall(''), null);
  assert.equal(parseClipCall(null), null);
  assert.equal(parseClipCall('CLIP: [] / [] ->'), null);
});

test('parseDiagnosisAnswer parses yes with reasoning', () => {
  const r = parseDiagnosisAnswer('reasoning... Therefore, my answer is: yes.');
  assert.equal(r.answer, true);
  assert.ok(r.reasoning.includes('reasoning'));
});

test('parseDiagnosisAnswer parses no', () => {
  assert.equal(parseDiagnosisAnswer('Therefore, my answer is: no.').answer, false);
});

test('parseDiagnosisAnswer rejects text without the contract sentence', () => {
  assert.equal(parseDiagnosisAnswer('no answer'), null);
  assert.equal(parseDiagnosisAnswer('Therefore, my answer is maybe.'), null);
  assert.equal(parseDiagnosisAnswer(undefined), null);
});

test('screening prompt carries disease, findings and tool syntax', () => {
  const p = buildScreeningPrompt('Pneumonia', ['consolidation', 'effusion']);
  assert.ok(p.includes('Pneumonia'));
  assert.ok(p.includes('consolidation'));
  assert.ok(p.includes('CLIP:'));
  assert.equal(stageOf(p), 'screening');
});

test('diagnosis prompt asks the disease question and the answer sentence', () => {
  const p = buildDiagnosisPrompt('Pneumonia', [{finding: 'consolidation', verdict: 'Positive'}]);
  assert.ok(p.includes('Pneumonia'));
  assert.ok(p.includes('consolidation'));
  assert.ok(p.includes('Positive'));
  assert.ok(p.includes('Therefore, my answer is:'));
  assert.equal(stageOf(p), 'diagnosis');
});

test('refinement prompt carries positives, No Finding and is not a diagnosis prompt', () => {
  const p = buildRefinementPrompt([{disease: 'Pneumonia', reasoning: 'r'}]);
  assert.ok(p.includes('Pneumonia'));
  assert.ok(p.includes('No Finding'));
  assert.equal(stageOf(p), 'refinement');
});

test('screening backfills the verdict and continues generation from it', async () => {
  const prompts = [];
  let turn = 0;
  const llm = async prompt => {
    prompts.push(prompt);
    turn += 1;
    if (/Does the patient have/i.test(prompt)) return 'Therefore, my answer is: yes.';
    return turn === 1 ? 'CLIP: [consolidation] / [no consolidation] ->' : 'done.';
  };
  const vlm = async () => ({pos: 4, neg: -4});
  const out = await runPipeline({diseases: ['Pneumonia'], guidelines: {Pneumonia: ['consolidation']}, llm, vlm});
  assert.equal(out.findings.Pneumonia.length, 1);
  assert.equal(out.findings.Pneumonia[0].verdict, 'Positive');
  assert.ok(prompts[1].includes('Positive'), 'second screening turn must be generated after backfilling the verdict');
});

test('runPipeline runs Screening -> Diagnosis -> Refinement in order', async () => {
  const injected = makeInjections({
    clip: index => (index === 0 ? 'CLIP: [consolidation] / [no consolidation] ->' : 'CLIP: [cardiomegaly] / [no cardiomegaly] ->'),
    scores: index => (index === 0 ? [0.9, 0.1] : [0.1, 0.9]),
    diagnosis: 'yes',
  });
  const out = await runPipeline({
    diseases: ['Pneumonia', 'Cardiomegaly'],
    guidelines: {Pneumonia: ['consolidation'], Cardiomegaly: ['cardiomegaly']},
    llm: injected.llm,
    vlm: injected.vlm,
  });
  const stages = stagesOf(injected.log);
  assert.ok(stages.lastIndexOf('screening') < stages.indexOf('diagnosis'), 'Screening must finish before Diagnosis: ' + stages);
  assert.ok(stages.lastIndexOf('diagnosis') < stages.indexOf('refinement'), 'Diagnosis must finish before Refinement: ' + stages);
  assert.equal(injected.log.vlms, 2, 'every CLIP call is scored exactly once');
  assert.equal(out.predictions.Pneumonia, true);
  assert.equal(out.predictions.Cardiomegaly, true);
  assert.equal(out.noFinding, false);
  assert.ok(JSON.stringify(out).includes('Positive'));
  assert.ok(JSON.stringify(out).includes('Negative'));
});

test('a softmax tie of 0.5 stays below psi and aggregates to No Finding', async () => {
  const injected = makeInjections({
    clip: () => 'CLIP: [effusion] / [no effusion] ->',
    scores: () => [0.5, 0.5],
    diagnosis: 'no',
  });
  const out = await runPipeline({
    diseases: ['Pleural Effusion'],
    guidelines: {'Pleural Effusion': ['effusion']},
    llm: injected.llm,
    vlm: injected.vlm,
  });
  assert.equal(out.findings['Pleural Effusion'][0].verdict, 'Negative');
  assert.equal(out.findings['Pleural Effusion'][0].positiveProbability, 0.5);
  assert.equal(out.predictions['Pleural Effusion'], false);
  assert.equal(out.noFinding, true);
  assert.equal(out.refinement.evaluated.length, 0, 'no refinement without a positive prediction');
  assert.ok(!stagesOf(injected.log).includes('refinement'));
  assert.ok(!JSON.stringify(out).includes('Positive'));
});

test('flipping VLM scores flips the finding verdict', async () => {
  const make = scores => makeInjections({clip: () => 'CLIP: [consolidation] / [no consolidation] ->', scores, diagnosis: 'no'});
  const high = make(() => [0.05, 0.95]);
  const out = await runPipeline({diseases: ['Pneumonia'], guidelines: {Pneumonia: ['consolidation']}, llm: high.llm, vlm: high.vlm});
  assert.equal(out.findings.Pneumonia[0].verdict, 'Negative');
  assert.equal(out.predictions.Pneumonia, false);
  assert.ok(!JSON.stringify(out).includes('Positive'));
});

test('threshold psi is strict: exactly 0.55 positive probability is Negative', async () => {
  const injected = makeInjections({clip: () => 'CLIP: [x] / [no x] ->', scores: () => [0.55, 0.55], diagnosis: 'no'});
  const out = await runPipeline(
    {diseases: ['A'], guidelines: {A: ['x']}, llm: injected.llm, vlm: injected.vlm},
    {threshold: DEFAULT_THRESHOLD},
  );
  assert.equal(out.findings.A[0].verdict, 'Negative');
  assert.equal(out.threshold, 0.55);
});

test('refinement only re-examines positive predictions', async () => {
  const refinementPrompts = [];
  let screening = 0;
  const llm = async prompt => {
    const text = String(prompt);
    if (/Does the patient have B/i.test(text)) return 'Therefore, my answer is: no.';
    if (/Does the patient have A/i.test(text)) return 'Therefore, my answer is: yes.';
    if (/No Finding/i.test(text)) {
      refinementPrompts.push(text);
      return 'Therefore, my answer is: yes.';
    }
    screening += 1;
    return screening % 2 === 1 ? (screening === 1 ? 'CLIP: [a] / [no a] ->' : 'CLIP: [b] / [no b] ->') : 'done.';
  };
  const out = await runPipeline({
    diseases: ['A', 'B'],
    guidelines: {A: ['a'], B: ['b']},
    llm,
    vlm: async () => ({pos: 9, neg: -9}),
  });
  assert.deepEqual(out.refinement.evaluated, ['A']);
  assert.equal(refinementPrompts.length, 1, 'refinement runs once per positive prediction');
  assert.ok(!refinementPrompts[0].includes('B:'), 'refinement prompt must not carry the negative disease reasoning list');
  assert.equal(out.predictions.A, true);
  assert.equal(out.predictions.B, false);
});

test('runPipeline rejects invalid input instead of returning an empty result', async () => {
  await assert.rejects(() => runPipeline({}));
  await assert.rejects(() => runPipeline({diseases: [], guidelines: {}, llm: async () => '', vlm: async () => ({pos: 1, neg: 0})}));
  await assert.rejects(() => runPipeline({diseases: ['A'], guidelines: {}, llm: async () => '', vlm: async () => ({pos: 1, neg: 0})}));
  await assert.rejects(() => runPipeline({diseases: ['A'], guidelines: {A: ['x']}, vlm: async () => ({pos: 1, neg: 0})}));
  await assert.rejects(() => runPipeline({diseases: ['A'], guidelines: {A: ['x']}, llm: async () => ''}));
  await assert.rejects(() => runPipeline(
    {diseases: ['A'], guidelines: {A: ['x']}, llm: async () => '', vlm: async () => ({pos: 1, neg: 0})},
    {threshold: 1},
  ));
});

test('unparseable diagnosis output is an error, not a silent prediction', async () => {
  const llm = async prompt => (String(prompt).includes('CLIP:') ? 'nothing to screen' : 'I have no idea.');
  const vlm = async () => ({pos: 1, neg: 0});
  await assert.rejects(() => runPipeline({diseases: ['A'], guidelines: {A: ['x']}, llm, vlm}));
});

test('apply registers the service under the magda key (unit stub ctx)', () => {
  const provided = {};
  const ctx = {provide: (key, value) => { provided[key] = value; }};
  const svc = apply(ctx, {threshold: 0.6});
  assert.equal(provided.magdaPipeline, svc);
  assert.equal(svc.threshold, 0.6);
  assert.equal(name, 'magda-orchestration');
});

test('createService falls back to the paper threshold', () => {
  assert.equal(createService().threshold, 0.55);
  assert.throws(() => createService({threshold: 2}));
});

/**
 * Self runtime check against a real host: resolves the registered service through the
 * host reflector and exercises the deterministic three-stage kernel with injected
 * llm/vlm functions. No fake ctx is constructed here.
 */
export async function runtimeCheck(ctx, assert, {role} = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');
  const service = ctx.reflect.get('magdaPipeline');
  assert.ok(service, 'real host registry must expose magdaPipeline');
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.threshold, 'number');
  assert.ok(service.threshold > 0.5 && service.threshold < 1);

  const injected = makeInjections({
    clip: index => (index === 0 ? 'CLIP: [consolidation] / [no consolidation] ->' : 'CLIP: [cardiomegaly] / [no cardiomegaly] ->'),
    scores: index => (index === 0 ? [0.9, 0.1] : [0.1, 0.9]),
    diagnosis: 'yes',
  });
  const out = await service.run({
    diseases: ['Pneumonia', 'Cardiomegaly'],
    guidelines: {Pneumonia: ['consolidation'], Cardiomegaly: ['cardiomegaly']},
    llm: injected.llm,
    vlm: injected.vlm,
  });
  assert.equal(injected.log.vlms, 2);
  assert.deepEqual(stagesOf(injected.log).filter(stage => stage === 'screening').length, 4);
  assert.equal(out.predictions.Pneumonia, true);
  assert.equal(out.noFinding, false);

  const tie = makeInjections({clip: () => 'CLIP: [effusion] / [no effusion] ->', scores: () => [0.5, 0.5], diagnosis: 'no'});
  const tieOut = await service.run({
    diseases: ['Pleural Effusion'],
    guidelines: {'Pleural Effusion': ['effusion']},
    llm: tie.llm,
    vlm: tie.vlm,
  });
  assert.equal(tieOut.findings['Pleural Effusion'][0].verdict, 'Negative');
  assert.equal(tieOut.noFinding, true);

  await assert.rejects(() => service.run({}));
}