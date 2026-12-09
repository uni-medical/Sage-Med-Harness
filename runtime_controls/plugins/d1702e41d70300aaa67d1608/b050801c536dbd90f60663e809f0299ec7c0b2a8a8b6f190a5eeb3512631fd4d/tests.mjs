// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeRuleCall,
  ruleCallsIdentical,
  compareRuleSets,
  diagnosticEquivalent,
  compareFinalClassification,
  binaryMetrics,
  replicateAgreement,
  classifyFailure,
  isMisclassified,
  summarizeEvaluation,
  summarizeReanalysis,
  buildFeedbackReport,
  projectEvent,
  FAILURE_REASONS
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'acmg-eval-feedback');
  assert.deepEqual(inject, ['sessions']);
});

test('normalizeRuleCall accepts valid and rejects invalid', () => {
  assert.deepEqual(normalizeRuleCall({ rule: 'PS3', strength: 'strong', score: 0.5 }), {
    rule: 'PS3', strength: 'Strong', score: 0.5
  });
  assert.equal(normalizeRuleCall(null), null);
  assert.equal(normalizeRuleCall({}), null);
  assert.equal(normalizeRuleCall({ rule: '  ' }), null);
  assert.equal(normalizeRuleCall({ rule: 'PS3', strength: 'bogus' }).strength, null);
  assert.equal(normalizeRuleCall({ rule: 'PS3', score: Number.NaN }).score, null);
});

test('ruleCallsIdentical requires same rule, strength and score', () => {
  const a = { rule: 'PP1', strength: 'Moderate', score: 0.25 };
  assert.equal(ruleCallsIdentical(a, { ...a }), true);
  assert.equal(ruleCallsIdentical(a, { ...a, strength: 'Strong' }), false);
  assert.equal(ruleCallsIdentical(a, { ...a, score: 0.26 }), false);
  assert.equal(ruleCallsIdentical(a, { rule: 'PP4', strength: 'Moderate', score: 0.25 }), false);
  assert.equal(ruleCallsIdentical(null, a), false);
});

test('compareRuleSets counts identical, missing and extra', () => {
  const gold = [
    { rule: 'PS3', strength: 'Supporting', score: 0.2 },
    { rule: 'PM3', strength: 'Supporting', score: 1 }
  ];
  const pred = [
    { rule: 'PS3', strength: 'Supporting', score: 0.2 },
    { rule: 'PP4', strength: 'Supporting', score: 0.9 }
  ];
  const r = compareRuleSets(pred, gold);
  assert.equal(r.identical, 1);
  assert.equal(r.wrongCount, 2);
  assert.equal(r.missing.length, 1);
  assert.equal(r.missing[0].rule, 'PM3');
  assert.equal(r.extra.length, 1);
  assert.equal(r.extra[0].rule, 'PP4');
});

test('compareRuleSets handles empty and invalid input', () => {
  assert.deepEqual(compareRuleSets([], []), { identical: 0, wrongCount: 0, missing: [], extra: [] });
  assert.equal(compareRuleSets(null, null).wrongCount, 0);
  assert.equal(compareRuleSets([{ rule: 'PS3' }], []).wrongCount, 1);
});

test('diagnosticEquivalent merges P and LP only', () => {
  assert.equal(diagnosticEquivalent('P', 'LP'), true);
  assert.equal(diagnosticEquivalent('LP', 'P'), true);
  assert.equal(diagnosticEquivalent('P', 'VUS'), false);
  assert.equal(diagnosticEquivalent('LB', 'B'), false);
  assert.equal(diagnosticEquivalent('P', 'bogus'), false);
});

test('compareFinalClassification reports exact and diagnostic', () => {
  assert.deepEqual(compareFinalClassification('P', 'LP'), { exact: false, diagnostic: true, valid: true });
  assert.deepEqual(compareFinalClassification('VUS', 'VUS'), { exact: true, diagnostic: true, valid: true });
  assert.deepEqual(compareFinalClassification('VUS', 'P'), { exact: false, diagnostic: false, valid: true });
  assert.equal(compareFinalClassification('x', 'P').valid, false);
});

test('binaryMetrics computes sensitivity and specificity', () => {
  const m = binaryMetrics([
    { gold: true, predicted: true },
    { gold: true, predicted: false },
    { gold: false, predicted: false },
    { gold: false, predicted: false }
  ]);
  assert.equal(m.tp, 1);
  assert.equal(m.fn, 1);
  assert.equal(m.tn, 2);
  assert.equal(m.fp, 0);
  assert.equal(m.sensitivity, 0.5);
  assert.equal(m.specificity, 1);
  assert.equal(m.accuracy, 0.75);
});

test('binaryMetrics returns null rates for empty input', () => {
  const m = binaryMetrics([]);
  assert.equal(m.sensitivity, null);
  assert.equal(m.specificity, null);
  assert.equal(m.accuracy, null);
});

test('replicateAgreement detects unanimity', () => {
  assert.deepEqual(replicateAgreement(['P', 'P']), { runs: 2, unanimous: true, distinct: 1 });
  assert.deepEqual(replicateAgreement(['P', 'LP']), { runs: 2, unanimous: false, distinct: 2 });
  assert.deepEqual(replicateAgreement([]), { runs: 0, unanimous: false, distinct: 0 });
});

test('classifyFailure maps causes', () => {
  assert.equal(classifyFailure({ reason: 'proband-count-error' }), FAILURE_REASONS.PROBAND_COUNT);
  assert.equal(classifyFailure({ missing: [{ rule: 'PM3' }] }), FAILURE_REASONS.RULE_MISSING);
  assert.equal(classifyFailure({ extra: [{ rule: 'PP4' }] }), FAILURE_REASONS.RULE_EXTRA);
  assert.equal(classifyFailure({ wrongCount: 1 }), FAILURE_REASONS.RULE_STRENGTH);
  assert.equal(classifyFailure(null), FAILURE_REASONS.UNKNOWN);
});

test('summarizeEvaluation aggregates rule and final levels', () => {
  const records = [
    {
      variant: 'v1',
      predictedRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.2 }],
      goldRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.2 }],
      predictedClass: 'LP',
      goldClass: 'P'
    },
    {
      variant: 'v2',
      predictedRules: [{ rule: 'PM3', strength: 'Supporting', score: 1 }],
      goldRules: [{ rule: 'PM3', strength: 'Moderate', score: 2 }],
      predictedClass: 'VUS',
      goldClass: 'LP'
    }
  ];
  const s = summarizeEvaluation(records);
  assert.equal(s.variants, 2);
  assert.equal(s.ruleLevel.identical, 1);
  assert.equal(s.ruleLevel.wrongDistribution[0], 1);
  assert.equal(s.ruleLevel.wrongDistribution[2], 1);
  assert.equal(s.finalLevel.exact, 0);
  assert.equal(s.finalLevel.diagnostic, 1);
  assert.equal(s.failures.length, 1);
  assert.equal(s.failures[0].variant, 'v2');
});

test('diagnostic-equivalent P/LP with identical rules is not a failure', () => {
  const s = summarizeEvaluation([
    {
      variant: 'foxn1',
      predictedRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.18 }],
      goldRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.18 }],
      predictedClass: 'LP',
      goldClass: 'P'
    }
  ]);
  assert.equal(s.finalLevel.exact, 0, 'LP 与 P 不是字面一致');
  assert.equal(s.finalLevel.diagnostic, 1, 'LP 与 P 在诊断上等价');
  assert.equal(s.failures.length, 0, '诊断等价且规则一致不得计为错分');
  const text = buildFeedbackReport(s);
  assert.equal(text.includes('failure '), false, '反馈报告不得为诊断等价记录输出错分原因');
});

test('diagnosis-affecting final mismatch without rule difference is classified', () => {
  const s = summarizeEvaluation([
    {
      variant: 'v-final',
      predictedRules: [],
      goldRules: [],
      predictedClass: 'VUS',
      goldClass: 'LP'
    }
  ]);
  assert.equal(s.failures.length, 1, '诊断不等价必须计为错分');
  assert.equal(s.failures[0].reason, FAILURE_REASONS.CLASSIFICATION);
  const text = buildFeedbackReport(s);
  assert.equal(text.includes('failure final-classification-mismatch: 1'), true);
});

test('isMisclassified requires rule difference or diagnosis-affecting mismatch', () => {
  assert.equal(isMisclassified(0, { valid: true, exact: false, diagnostic: true }), false);
  assert.equal(isMisclassified(0, { valid: true, exact: false, diagnostic: false }), true);
  assert.equal(isMisclassified(2, { valid: true, exact: true, diagnostic: true }), true);
  assert.equal(isMisclassified(0, { valid: false, exact: false, diagnostic: false }), false);
});

test('summarizeEvaluation handles empty input', () => {
  const s = summarizeEvaluation([]);
  assert.equal(s.variants, 0);
  assert.equal(s.ruleLevel.identicalRate, null);
  assert.equal(s.finalLevel.exactRate, null);
});

test('summarizeReanalysis counts resolution and concordance', () => {
  const s = summarizeReanalysis([
    { beforeClass: 'VUS', predictedClass: 'LP', goldClass: 'P' },
    { beforeClass: 'VUS', predictedClass: 'VUS', goldClass: 'VUS' },
    { beforeClass: 'VUS', predictedClass: 'B', goldClass: 'LB' }
  ]);
  assert.equal(s.total, 3);
  assert.equal(s.resolved, 2);
  assert.equal(s.upgraded, 1);
  assert.equal(s.concordant, 2);
});

test('buildFeedbackReport renders summary lines', () => {
  const s = summarizeEvaluation([
    {
      variant: 'v1',
      predictedRules: [],
      goldRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.2 }],
      predictedClass: 'VUS',
      goldClass: 'P'
    }
  ]);
  const text = buildFeedbackReport(s);
  assert.match(text, /variants=1/);
  assert.match(text, /final-diagnostic=0\/1/);
  assert.match(text, /failure rule-not-applied: 1/);
});

test('projectEvent records acmgEval events', () => {
  const state = { records: [], replicates: new Map(), events: 0 };
  const rec = projectEvent(state, {
    type: 'acmgEval/record',
    data: { variant: 'v1', predictedClass: 'LP', goldClass: 'P' }
  });
  assert.equal(rec.variant, 'v1');
  assert.equal(state.records.length, 1);
  const rep = projectEvent(state, {
    type: 'acmgEval/replicate',
    data: { variant: 'v1', classification: 'LP' }
  });
  assert.equal(rep.classification, 'LP');
  assert.equal(state.replicates.get('v1').length, 1);
  assert.equal(projectEvent(state, { type: 'other/event' }), null);
  assert.equal(projectEvent(state, null), null);
});

test('apply provides service and records via API', () => {
  const provided = new Map();
  const handlers = [];
  const ctx = {
    provide(k, v) { provided.set(k, v); },
    on(evt, fn) { handlers.push({ evt, fn }); }
  };
  const svc = apply(ctx, {});
  assert.equal(provided.get('acmgEvalService'), svc);
  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].evt, 'session/event');
  svc.record({ variant: 'v1', predictedClass: 'P', goldClass: 'LP' });
  const s = svc.summarize();
  assert.equal(s.variants, 1);
  assert.equal(s.finalLevel.diagnostic, 1);
  assert.equal(s.finalLevel.exact, 0);
  assert.throws(() => svc.record(null), TypeError);
  assert.throws(() => svc.recordReplicate('v1', 'bogus'), TypeError);
  svc.reset();
  assert.equal(svc.summarize().variants, 0);
});

export async function runtimeCheck(ctx, assert) {
  const reflected = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('acmgEvalService') : undefined;
  const svc = reflected || ctx.acmgEvalService;
  assert.ok(svc, 'acmgEvalService must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'session created');

  session.append('acmgEval/record', {
    variant: 'NM_TEST:c.1A>G',
    predictedRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.2 }],
    goldRules: [{ rule: 'PS3', strength: 'Supporting', score: 0.2 }],
    predictedClass: 'LP',
    goldClass: 'P'
  });
  session.append('acmgEval/replicate', { variant: 'NM_TEST:c.1A>G', classification: 'LP' });
  session.append('acmgEval/replicate', { variant: 'NM_TEST:c.1A>G', classification: 'LP' });

  await new Promise((resolve) => setTimeout(resolve, 20));

  const snap = svc.snapshot();
  assert.ok(snap.events >= 3, 'session events observed');
  assert.equal(snap.records.length, 1, 'record projected from real session event');
  assert.equal(snap.records[0].variant, 'NM_TEST:c.1A>G');

  const summary = svc.summarize();
  assert.equal(summary.variants, 1);
  assert.equal(summary.ruleLevel.identical, 1);
  assert.equal(summary.finalLevel.exact, 0);
  assert.equal(summary.finalLevel.diagnostic, 1);
  assert.equal(summary.failures.length, 0,
    '规则完全一致且 P/LP 诊断等价的记录不得计入错分原因');

  const rep = svc.replicateAgreement('NM_TEST:c.1A>G');
  assert.equal(rep.runs, 2);
  assert.equal(rep.unanimous, true);

  assert.throws(() => svc.record(null), TypeError);
  assert.throws(() => svc.recordReplicate('x', 'not-a-class'), TypeError);

  const empty = svc.replicateAgreement('missing-variant');
  assert.equal(empty.runs, 0);
  assert.equal(empty.unanimous, false);
}
