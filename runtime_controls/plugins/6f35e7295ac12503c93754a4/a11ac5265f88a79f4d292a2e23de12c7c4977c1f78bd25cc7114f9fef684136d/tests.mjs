// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  listStages,
  substepsOf,
  nextStage,
  buildStagePlan,
  buildPipelinePlan,
  buildFanOutBatch,
  buildSummarizerInput,
  buildFeedbackRequest,
  evaluateFeedback,
  advanceStage,
  createOrchestrator,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'medchain-orchestrator');
  assert.deepEqual(inject, ['agents']);
});

test('normalizeConfig defaults', () => {
  assert.deepEqual(normalizeConfig(undefined), { specialistCount: 3, maxFeedbackRounds: 3 });
  assert.deepEqual(normalizeConfig({}), { specialistCount: 3, maxFeedbackRounds: 3 });
});

test('normalizeConfig rejects invalid values', () => {
  assert.throws(() => normalizeConfig({ specialistCount: 0 }), /specialistCount/);
  assert.throws(() => normalizeConfig({ specialistCount: 1.5 }), /specialistCount/);
  assert.throws(() => normalizeConfig({ maxFeedbackRounds: -1 }), /maxFeedbackRounds/);
});

test('listStages returns fixed order', () => {
  assert.deepEqual(listStages(), [
    'specialty-referral',
    'history-taking',
    'examination',
    'diagnosis',
    'treatment',
  ]);
});

test('substepsOf splits task1 and task2', () => {
  assert.deepEqual(substepsOf('specialty-referral'), ['primary-department', 'secondary-department']);
  assert.deepEqual(substepsOf('history-taking'), ['physical-examination', 'auxiliary-examination']);
  assert.deepEqual(substepsOf('diagnosis'), ['diagnosis']);
  assert.throws(() => substepsOf('unknown'), /unknown stage/);
});

test('nextStage walks pipeline and terminates', () => {
  assert.equal(nextStage(null), 'specialty-referral');
  assert.equal(nextStage('specialty-referral'), 'history-taking');
  assert.equal(nextStage('history-taking'), 'examination');
  assert.equal(nextStage('examination'), 'diagnosis');
  assert.equal(nextStage('diagnosis'), 'treatment');
  assert.equal(nextStage('treatment'), null);
  assert.throws(() => nextStage('bogus'), /unknown stage/);
});

test('buildStagePlan reflects config', () => {
  const plan = buildStagePlan('specialty-referral', { specialistCount: 2, maxFeedbackRounds: 1 });
  assert.equal(plan.stage, 'specialty-referral');
  assert.equal(plan.specialistCount, 2);
  assert.equal(plan.maxFeedbackRounds, 1);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].fanOut, 2);
  assert.equal(plan.steps[0].summarize, true);
  assert.equal(plan.steps[0].feedback, true);
});

test('buildPipelinePlan covers all stages', () => {
  const plan = buildPipelinePlan({});
  assert.equal(plan.stages.length, 5);
  assert.deepEqual(
    plan.stages.map((s) => s.stage),
    ['specialty-referral', 'history-taking', 'examination', 'diagnosis', 'treatment'],
  );
});

test('buildFanOutBatch creates specialists plus summarizer', () => {
  const batch = buildFanOutBatch('diagnosis', 'diagnosis', 'cardiology', { specialistCount: 3 });
  assert.equal(batch.tasks.length, 4);
  const specialists = batch.tasks.filter((t) => t.role === 'specialist');
  const summarizers = batch.tasks.filter((t) => t.role === 'summarizer');
  assert.equal(specialists.length, 3);
  assert.equal(summarizers.length, 1);
  assert.deepEqual(summarizers[0].dependsOn, specialists.map((t) => t.id));
  assert.ok(specialists.every((t) => t.department === 'cardiology'));
});

test('buildFanOutBatch rejects invalid input', () => {
  assert.throws(() => buildFanOutBatch('bogus', 'x', 'dept', {}), /unknown stage/);
  assert.throws(() => buildFanOutBatch('diagnosis', 'bogus', 'dept', {}), /not valid for stage/);
  assert.throws(() => buildFanOutBatch('diagnosis', 'diagnosis', '', {}), /department/);
});

test('buildSummarizerInput validates and normalizes', () => {
  const input = buildSummarizerInput([{ id: 'a', text: 'opinion A' }, { text: 'opinion B' }]);
  assert.equal(input.kind, 'summarize');
  assert.equal(input.inputs.length, 2);
  assert.equal(input.inputs[0].id, 'a');
  assert.equal(input.inputs[1].id, 'specialist-1');
  assert.throws(() => buildSummarizerInput([]), /non-empty/);
  assert.throws(() => buildSummarizerInput([{ text: '   ' }]), /non-empty string/);
  assert.throws(() => buildSummarizerInput([null]), /must be an object/);
});

test('buildFeedbackRequest validates', () => {
  const req = buildFeedbackRequest('diagnosis', 'diagnosis', 'pneumonia', 0, { maxFeedbackRounds: 2 });
  assert.equal(req.kind, 'feedback');
  assert.equal(req.maxRounds, 2);
  assert.throws(() => buildFeedbackRequest('bogus', 'x', 'd', 0, {}), /unknown stage/);
  assert.throws(() => buildFeedbackRequest('diagnosis', 'bogus', 'd', 0, {}), /not valid for stage/);
  assert.throws(() => buildFeedbackRequest('diagnosis', 'diagnosis', '', 0, {}), /decision/);
  assert.throws(() => buildFeedbackRequest('diagnosis', 'diagnosis', 'd', -1, {}), /round/);
});

test('evaluateFeedback advances on correct', () => {
  const res = evaluateFeedback({ verdict: 'correct' }, 0, { maxFeedbackRounds: 3 });
  assert.deepEqual(res, { action: 'advance', round: 0, reason: 'feedback-confirmed' });
});

test('evaluateFeedback revises then stops at max rounds', () => {
  const cfg = { maxFeedbackRounds: 2 };
  const r0 = evaluateFeedback({ verdict: 'incorrect' }, 0, cfg);
  assert.equal(r0.action, 'revise');
  assert.equal(r0.round, 1);
  const r1 = evaluateFeedback({ verdict: 'incorrect' }, 1, cfg);
  assert.equal(r1.action, 'stop');
  assert.equal(r1.reason, 'max-feedback-rounds-reached');
});

test('evaluateFeedback rejects invalid input', () => {
  assert.throws(() => evaluateFeedback(null, 0, {}), /must be an object/);
  assert.throws(() => evaluateFeedback({ verdict: 'maybe' }, 0, {}), /verdict/);
  assert.throws(() => evaluateFeedback({ verdict: 'correct' }, -1, {}), /round/);
});

test('advanceStage requires confirmed outcome', () => {
  assert.deepEqual(advanceStage('diagnosis', 'confirmed'), { nextStage: 'treatment', done: false });
  assert.deepEqual(advanceStage('treatment', 'confirmed'), { nextStage: null, done: true });
  assert.throws(() => advanceStage('diagnosis', 'pending'), /confirmed/);
});

test('createOrchestrator wires config', () => {
  const orch = createOrchestrator({ specialistCount: 2, maxFeedbackRounds: 1 });
  assert.equal(orch.config.specialistCount, 2);
  const batch = orch.buildFanOutBatch('examination', 'imaging-report', 'radiology');
  assert.equal(batch.tasks.filter((t) => t.role === 'specialist').length, 2);
});

test('apply provides prefixed service', () => {
  const provided = {};
  const ctx = { provide: (key, value) => { provided[key] = value; } };
  const orch = apply(ctx, { specialistCount: 3 });
  assert.ok(provided.medchainOrchestrator);
  assert.equal(provided.medchainOrchestrator, orch);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtimeCheck requires a real DSH context');
  assert.ok(ctx.agents, 'ctx.agents must be available');

  const service = ctx.medchainOrchestrator;
  assert.ok(service, 'medchainOrchestrator service must be provided by the plugin');

  const stages = service.listStages();
  assert.deepEqual(stages, [
    'specialty-referral',
    'history-taking',
    'examination',
    'diagnosis',
    'treatment',
  ]);

  const plan = service.buildPipelinePlan();
  assert.equal(plan.stages.length, 5);
  assert.equal(plan.stages[0].steps.length, 2);

  const batch = service.buildFanOutBatch('specialty-referral', 'primary-department', 'internal-medicine');
  assert.equal(batch.tasks.filter((t) => t.role === 'specialist').length, 3);
  assert.equal(batch.tasks.filter((t) => t.role === 'summarizer').length, 1);

  const summarizerInput = service.buildSummarizerInput([
    { id: 's0', text: 'opinion one' },
    { id: 's1', text: 'opinion two' },
    { id: 's2', text: 'opinion three' },
  ]);
  assert.equal(summarizerInput.inputs.length, 3);

  const feedbackReq = service.buildFeedbackRequest('specialty-referral', 'primary-department', 'cardiology', 0);
  assert.equal(feedbackReq.kind, 'feedback');

  const advance = service.evaluateFeedback({ verdict: 'correct' }, 0);
  assert.equal(advance.action, 'advance');

  const revise = service.evaluateFeedback({ verdict: 'incorrect' }, 0);
  assert.equal(revise.action, 'revise');

  const stop = service.evaluateFeedback({ verdict: 'incorrect' }, service.config.maxFeedbackRounds - 1);
  assert.equal(stop.action, 'stop');

  const advanced = service.advanceStage('specialty-referral', 'confirmed');
  assert.equal(advanced.nextStage, 'history-taking');
  assert.equal(advanced.done, false);

  const finalAdvance = service.advanceStage('treatment', 'confirmed');
  assert.equal(finalAdvance.nextStage, null);
  assert.equal(finalAdvance.done, true);

  let rejected = false;
  try {
    service.buildFanOutBatch('bogus-stage', 'x', 'dept');
  } catch (err) {
    rejected = true;
    assert.match(String(err.message), /unknown stage/);
  }
  assert.equal(rejected, true, 'invalid stage must be rejected');

  let rejectedEmpty = false;
  try {
    service.buildSummarizerInput([]);
  } catch (err) {
    rejectedEmpty = true;
    assert.match(String(err.message), /non-empty/);
  }
  assert.equal(rejectedEmpty, true, 'empty specialist outputs must be rejected');
}
