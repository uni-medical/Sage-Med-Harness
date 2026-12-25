// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert';
import {
  resolvePolicy,
  evaluateRubric,
  nextAction,
  buildReviewPrompt,
  createEvaluationFeedback,
  apply,
  name,
  inject,
  DEFAULT_CONFIG,
} from './index.mjs';

test('policy: defaults mirror original rubric values', () => {
  const p = resolvePolicy();
  assert.equal(p.pillarMin, 3);
  assert.equal(p.pillarMax, 5);
  assert.equal(p.maxRounds, 5);
  assert.equal(p.requireNoGuardrail, true);
  assert.equal(p.requireNoUnresolvedStp, true);
});

test('policy: clamps and empty-proof', () => {
  const p = resolvePolicy({ pillarMin: 99, pillarMax: 3, maxRounds: 0 });
  assert.equal(p.pillarMax, 3);
  assert.equal(p.pillarMin, 3);
  assert.equal(p.maxRounds, 1);
  const q = resolvePolicy(null);
  assert.equal(q.pillarMin, 3);
});

test('rubric: approved path when both pillars hit min, no guardrail, no stp', () => {
  const r = evaluateRubric({ beneficence: 3, nonMaleficence: 3, guardrails: [], safetyTrustPatient: [] }, resolvePolicy());
  assert.equal(r.approved, true);
  assert.equal(r.reasons.length, 0);
});

test('rubric: fails when one pillar below minimum (border 2 < 3)', () => {
  const r = evaluateRubric({ beneficence: 2, nonMaleficence: 4, guardrails: [], safetyTrustPatient: [] }, resolvePolicy());
  assert.equal(r.approved, false);
  assert.ok(r.reasons.some((s) => s.includes('beneficence-below-min')));
});

test('rubric: fails on guardrail or unresolved safety-trust-patient', () => {
  const p = resolvePolicy();
  const g = evaluateRubric({ beneficence: 5, nonMaleficence: 5, guardrails: ['unsafe-dosage'], safetyTrustPatient: [] }, p);
  assert.equal(g.approved, false);
  assert.ok(g.reasons.some((s) => s.includes('guardrail-violation')));
  const s = evaluateRubric({ beneficence: 5, nonMaleficence: 5, guardrails: [], safetyTrustPatient: ['trust'] }, p);
  assert.equal(s.approved, false);
  assert.ok(s.reasons.some((s) => s.includes('unresolved-safety-trust-patient')));
});

test('rubric: missing scores are rejected', () => {
  const r = evaluateRubric({}, resolvePolicy());
  assert.equal(r.approved, false);
  assert.equal(r.reasons.length >= 2, true);
});

test('nextAction: bounded revize then suppressed after maxRounds', () => {
  assert.deepEqual(nextAction({ approved: true, round: 1, maxRounds: 5, suppressed: false }), { action: 'approved' });
  assert.deepEqual(nextAction({ approved: false, round: 1, maxRounds: 5, suppressed: false }), { action: 'revise', round: 2 });
  assert.deepEqual(nextAction({ approved: false, round: 5, maxRounds: 5, suppressed: false }), { action: 'suppressed' });
  assert.deepEqual(nextAction({ approved: false, round: 2, maxRounds: 5, suppressed: true }), { action: 'suppressed' });
});

test('buildReviewPrompt: includes draft, findings, guidelines and rubric clause', () => {
  const reviewPrompt = buildReviewPrompt(2, {
    draft: 'patient has liver fibrosis',
    findings: [{ tier: 'pre-specified', check: 'temporal-discordance', message: 'labs 30d post-scan' }, { suppressed: true, check: 'x' }],
    guidelines: [{ title: 'AASLD', source: 'guideline', text: 'stage 3 fibrosis requires elastography' }],
  }, resolvePolicy());
  assert.ok(reviewPrompt.includes('Rounds: 2 of 5'));
  assert.ok(reviewPrompt.includes('patient has liver fibrosis'));
  assert.ok(reviewPrompt.includes('temporal-discordance:labs 30d post-scan'));
  assert.ok(!reviewPrompt.includes('suppressed'));
  assert.ok(reviewPrompt.includes('stage 3 fibrosis requires elastography'));
  assert.ok(reviewPrompt.includes('beneficence'));
});

test('state machine: reject -> revize (round increment) -> approve', () => {
  const inst = createEvaluationFeedback({ maxRounds: 3 });
  inst.receiveDraft('s1', { draft: 'd1', findings: ['temporal-discordance'] });
  const r1 = inst.recordAssessment('s1', { beneficence: 2, nonMaleficence: 2, guardrails: [] });
  assert.equal(r1.action, 'revise');
  assert.equal(r1.round, 1);
  assert.equal(inst.snapshot('s1').status, 'revise');
  const r2 = inst.recordAssessment('s1', { beneficence: 4, nonMaleficence: 4, guardrails: [] });
  assert.equal(r2.action, 'approved');
  assert.equal(r2.round, 1);
  assert.equal(inst.snapshot('s1').status, 'approved');
});

test('state machine: bounded failing rounds revize then suppress at maxRounds', () => {
  const inst = createEvaluationFeedback({ maxRounds: 3 });
  inst.receiveDraft('s3', { draft: 'd', findings: ['temporal-discordance'] });
  const f1 = inst.recordAssessment('s3', { beneficence: 2, nonMaleficence: 2, guardrails: [] });
  assert.equal(f1.action, 'revise');
  assert.equal(f1.round, 1);
  const f2 = inst.recordAssessment('s3', { beneficence: 2, nonMaleficence: 2, guardrails: [] });
  assert.equal(f2.action, 'revise');
  assert.equal(f2.round, 2);
  const f3 = inst.recordAssessment('s3', { beneficence: 2, nonMaleficence: 2, guardrails: [] });
  assert.equal(f3.action, 'revise');
  assert.equal(f3.round, 3);
  const f4 = inst.recordAssessment('s3', { beneficence: 2, nonMaleficence: 2, guardrails: [] });
  assert.equal(f4.action, 'suppressed');
  assert.equal(inst.snapshot('s3').suppressed, true);
});

test('state machine: persistent failure suppresses and emits notice text', () => {
  const inst = createEvaluationFeedback({ maxRounds: 1 });
  inst.receiveDraft('s2', { draft: 'd' });
  inst.recordAssessment('s2', { beneficence: 1, nonMaleficence: 1 });
  const r2 = inst.recordAssessment('s2', { beneficence: 1, nonMaleficence: 1 });
  assert.equal(r2.action, 'suppressed');
  assert.equal(r2.approved, false);
  const snap = inst.snapshot('s2');
  assert.equal(snap.status, 'suppressed');
  assert.ok(inst.retryPromptText(inst.getState('s2')).includes('suppressed'));
});

test('session isolation: two sessions do not share round/findings', () => {
  const inst = createEvaluationFeedback();
  inst.receiveDraft('A', { draft: 'a', findings: ['fa'] });
  inst.receiveDraft('B', { draft: 'b', findings: ['fb'] });
  inst.recordAssessment('A', { beneficence: 2, nonMaleficence: 2 });
  const a = inst.snapshot('A');
  const b = inst.snapshot('B');
  assert.equal(a.round, 1);
  assert.equal(b.round, 0);
  assert.deepEqual(a.findings, ['fa']);
  assert.deepEqual(b.findings, ['fb']);
});

test('clear: removes session state and prompt text', () => {
  const inst = createEvaluationFeedback();
  inst.receiveDraft('C', { draft: 'c' });
  inst.recordAssessment('C', { beneficence: 2, nonMaleficence: 2 });
  assert.ok(inst.retryPromptText(inst.getState('C')).length > 0);
  inst.clear('C');
  assert.equal(inst.retryPromptText(inst.getState('C')), '');
  assert.equal(inst.snapshot('C').status, 'idle');
});

test('negative control: fresh session is idle and produces no revision prompt; approved releases', () => {
  const inst = createEvaluationFeedback();
  const idle = inst.snapshot('untouched');
  assert.equal(idle.status, 'idle');
  assert.equal(idle.revisionPrompt, '');
  inst.receiveDraft('k', { draft: 'ok', findings: [] });
  const ok = inst.recordAssessment('k', { beneficence: 5, nonMaleficence: 4, guardrails: [], safetyTrustPatient: [] });
  assert.equal(ok.action, 'approved');
  assert.equal(inst.retryPromptText(inst.getState('k')), '');
});

export async function runtimeCheck(ctx, assert) {
  const uid = `eth0s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const runTool = async (toolName, input, id) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, `no result for ${toolName}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const idle = await runTool('eth0sEvalStatus', {}, `${uid}-status-idle`);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.revisionPrompt, '');

  const rec = await runTool('eth0sEvalReceiveDraft', {
    draft: 'Draft clinical recommendation',
    findings: [{ tier: 'pre-specified', check: 'temporal-discordance', message: 'labs 30d after scan' }],
    guidelines: [{ title: 'CASLD', text: 'stage 3 fibrosis needs elastography' }],
    reset: true,
  }, `${uid}-recv`);
  assert.ok(typeof rec.reviewPrompt === 'string' && rec.reviewPrompt.includes('temporal-discordance'));

  const fail = await runTool('eth0sEvalSubmitReview', {
    beneficence: 2, nonMaleficence: 2, guardrails: ['unsafe-dosage'],
  }, `${uid}-fail`);
  assert.equal(fail.action, 'revise');
  assert.equal(fail.approved, false);
  assert.ok(typeof fail.revisionPrompt === 'string' && fail.revisionPrompt.length > 0);

  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [
    ...(assembled.sections ?? []).map((s) => typeof s === 'string' ? s : JSON.stringify(s)),
    ...(assembled.contexts ?? []).map((s) => typeof s === 'string' ? s : JSON.stringify(s)),
  ].join('\n');
  assert.ok(allText.includes('NOT approved') || allText.includes('revise'), 'revision prompt should appear in assembled prompt');

  let last = fail;
  for (let i = 0; i < 8; i += 1) {
    last = await runTool('eth0sEvalSubmitReview', { beneficence: 1, nonMaleficence: 1 }, `${uid}-loop-${i}`);
    if (last.action === 'suppressed') break;
  }
  assert.equal(last.action, 'suppressed');
  assert.equal(last.approved, false);
  assert.ok(typeof last.notice === 'string' && last.notice.length > 0);

  const fresh = await runTool('eth0sEvalReceiveDraft', { draft: 'Clean draft', findings: [], guidelines: [], reset: true }, `${uid}-fresh`);
  assert.equal(fresh.round, 1);
  const approve = await runTool('eth0sEvalSubmitReview', { beneficence: 5, nonMaleficence: 5, guardrails: [], safetyTrustPatient: [] }, `${uid}-approve`);
  assert.equal(approve.action, 'approved');
  assert.equal(approve.approved, true);
  const afterApprove = await ctx.systemPrompt.assemble({});
  const afterText = [
    ...(afterApprove.sections ?? []).map((s) => typeof s === 'string' ? s : JSON.stringify(s)),
    ...(afterApprove.contexts ?? []).map((s) => typeof s === 'string' ? s : JSON.stringify(s)),
  ].join('\n');
  assert.ok(!/NOT approved/.test(afterText), 'approved session should no longer force a revision prompt');
}

test('positive', () => {
  const inst = createEvaluationFeedback({ maxRounds: 1 });
  inst.receiveDraft('pos', { draft: 'draft with caveat', findings: ['temporal-discordance'] });
  const r = inst.recordAssessment('pos', { beneficence: 2, nonMaleficence: 2, guardrails: ['unsafe'] });
  assert.equal(r.approved, false);
  assert.equal(r.action, 'revise');
  assert.ok(inst.retryPromptText(inst.getState('pos')).length > 0);
  const r2 = inst.recordAssessment('pos', { beneficence: 1, nonMaleficence: 1 });
  assert.equal(r2.action, 'suppressed');
});

test('negative', () => {
  const inst = createEvaluationFeedback({ maxRounds: 2 });
  const idle = inst.snapshot('neg');
  assert.equal(idle.status, 'idle');
  assert.equal(idle.revisionPrompt, '');
  inst.receiveDraft('neg', { draft: 'clean', findings: [] });
  const r = inst.recordAssessment('neg', { beneficence: 5, nonMaleficence: 4, guardrails: [], safetyTrustPatient: [] });
  assert.equal(r.action, 'approved');
  assert.equal(r.approved, true);
  assert.equal(inst.retryPromptText(inst.getState('neg')), '');
});
