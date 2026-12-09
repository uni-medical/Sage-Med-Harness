// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import {
  LITERATURE_RULES,
  LITERATURE_INDEPENDENT_RULES,
  aggregateClassification,
  apply,
  classifyAlleleFrequency,
  classifyInFrameChange,
  classifyMissenseConstraint,
  classifyPs4ProbandCount,
  classifyRevel,
  classifySpliceAi,
  createOrchestrator,
  renderProtocolText,
  summarizeCosegregation,
  summarizeDeNovo,
  summarizeFunctionalEvidence,
  summarizeInTrans,
  summarizePhenotypeSpecificity,
  summarizeRnaEvidence,
} from './index.mjs';

function uniqueVariant(label) {
  return `${label}-${randomUUID()}`;
}

function protocolLine(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const matched = lines.filter((line) => /^Round: \d+\. Planned units: \d+\. Completed units: \d+\.$/.test(line));
  return matched[matched.length - 1];
}

function counts(orchestrator) {
  const snap = orchestrator.snapshot();
  return {
    round: snap.round,
    planned: snap.units.filter((unit) => unit.status === 'planned').length,
    completed: snap.units.filter((unit) => unit.status === 'completed').length,
  };
}

test('literature-dependent rules stay seven single-decision units', () => {
  assert.equal(LITERATURE_RULES.length, 7);
  assert.deepEqual([...LITERATURE_RULES], ['PVS1_RNA', 'PS2_PM6', 'PS3', 'PS4', 'PM3', 'PP1', 'PP4']);
  assert.equal(LITERATURE_INDEPENDENT_RULES.length, 8);
});

test('plan -> record -> duplicate guard', () => {
  const orchestrator = createOrchestrator();
  const variantId = uniqueVariant('plan');
  const planned = orchestrator.planUnits({ variantId });
  assert.equal(planned.length, 7);
  assert.equal(new Set(planned.map((unit) => unit.id)).size, 7);
  assert.deepEqual(planned.map((unit) => unit.rule), [...LITERATURE_RULES]);
  assert.ok(planned.every((unit) => unit.status === 'planned'));

  const recorded = orchestrator.recordResult({
    unitId: planned[0].id,
    reasoningTrace: 'splice evidence reviewed',
    output: { applied: true, rule: 'PVS1_RNA' },
  });
  assert.equal(recorded.status, 'completed');
  assert.equal(counts(orchestrator).completed, 1);
  assert.equal(counts(orchestrator).planned, 6);

  assert.throws(
    () => orchestrator.recordResult({ unitId: planned[0].id, output: { applied: false } }),
    /already completed/,
  );
  assert.throws(
    () => orchestrator.recordResult({ unitId: 'nope', output: { applied: false } }),
    /unknown unit/,
  );
  assert.throws(() => orchestrator.planUnits({ variantId, rules: ['NOT_A_RULE'] }), RangeError);
  assert.throws(() => orchestrator.planUnits({ variantId }), /already planned/);
});

test('single-decision guard rejects cross-rule and multi-rule outputs', () => {
  const orchestrator = createOrchestrator();
  const [unit] = orchestrator.planUnits({ variantId: uniqueVariant('single'), rules: ['PS3'] });
  assert.throws(
    () => orchestrator.recordResult({ unitId: unit.id, output: { rule: 'PS4', applied: true } }),
    /single-decision/,
  );
  assert.throws(
    () => orchestrator.recordResult({ unitId: unit.id, output: { rule: 'PS3', applied: true, decisions: [1, 2] } }),
    /exactly one rule decision/,
  );
  assert.throws(() => orchestrator.recordResult({ unitId: unit.id, output: 'applied=true' }), /must be an object/);
});

test('allele frequency thresholds follow the paper strict inequalities', () => {
  assert.deepEqual(classifyAlleleFrequency(0.06), { rule: 'BA1', strength: 'StandAlone' });
  assert.deepEqual(classifyAlleleFrequency(0.051), { rule: 'BA1', strength: 'StandAlone' });
  assert.deepEqual(classifyAlleleFrequency(0.05), { rule: 'BS1', strength: 'Strong' });
  assert.deepEqual(classifyAlleleFrequency(0.02), { rule: 'BS1', strength: 'Strong' });
  assert.deepEqual(classifyAlleleFrequency(0.005), { rule: 'PM2_Supporting', strength: 'Supporting' });
  assert.equal(classifyAlleleFrequency(0.01), null);
  assert.throws(() => classifyAlleleFrequency(-0.1), RangeError);
});

test('REVEL calibrated bands keep the ClinGen PP3/BP4 boundaries', () => {
  assert.deepEqual(classifyRevel(0.003), { rule: 'BP4', strength: 'VeryStrong' });
  assert.deepEqual(classifyRevel(0.004), { rule: 'BP4', strength: 'Strong' });
  assert.deepEqual(classifyRevel(0.016), { rule: 'BP4', strength: 'Strong' });
  assert.deepEqual(classifyRevel(0.017), { rule: 'BP4', strength: 'Moderate' });
  assert.deepEqual(classifyRevel(0.2), { rule: 'BP4', strength: 'Supporting' });
  assert.equal(classifyRevel(0.5), null);
  assert.deepEqual(classifyRevel(0.644), { rule: 'PP3', strength: 'Supporting' });
  assert.deepEqual(classifyRevel(0.773), { rule: 'PP3', strength: 'Moderate' });
  assert.deepEqual(classifyRevel(0.931), { rule: 'PP3', strength: 'Moderate' });
  assert.deepEqual(classifyRevel(0.932), { rule: 'PP3', strength: 'Strong' });
});

test('splice, constraint and in-frame thresholds', () => {
  assert.deepEqual(classifySpliceAi({ score: 0.2 }), { rule: 'PP3', strength: 'Supporting' });
  assert.equal(classifySpliceAi({ score: 0.1 }), null);
  assert.deepEqual(classifySpliceAi({ score: 0.1, isExonicSynonymous: true }), { rule: 'BP7', strength: 'Supporting' });
  assert.deepEqual(classifyMissenseConstraint({ missenseZ: 3.09, isMissense: true }), { rule: 'PP2', strength: 'Supporting' });
  assert.equal(classifyMissenseConstraint({ missenseZ: 3.08, isMissense: true }), null);
  assert.deepEqual(classifyInFrameChange({ isInFrameLengthChange: true }), { rule: 'PM4', strength: 'Moderate' });
  assert.equal(classifyInFrameChange({ isInFrameLengthChange: false }), null);
});

test('PS4 keeps both sensitivity and specificity tables', () => {
  assert.deepEqual(classifyPs4ProbandCount(1), { rule: 'PS4', strength: 'Supporting' });
  assert.deepEqual(classifyPs4ProbandCount(2), { rule: 'PS4', strength: 'Moderate' });
  assert.deepEqual(classifyPs4ProbandCount(4), { rule: 'PS4', strength: 'Strong' });
  assert.equal(classifyPs4ProbandCount(1, { profile: 'specific' }), null);
  assert.deepEqual(classifyPs4ProbandCount(2, { profile: 'specific' }), { rule: 'PS4', strength: 'Supporting' });
  assert.deepEqual(classifyPs4ProbandCount(4, { profile: 'specific' }), { rule: 'PS4', strength: 'Moderate' });
  assert.deepEqual(classifyPs4ProbandCount(16, { profile: 'specific' }), { rule: 'PS4', strength: 'Strong' });
  assert.throws(() => classifyPs4ProbandCount(1, { profile: 'unknown' }), RangeError);
});

test('anti-hallucination guards come from the paper failure analysis', () => {
  assert.deepEqual(
    summarizeDeNovo({ genotypeTested: false, isDeNovo: true, confirmedParentage: true }),
    { eligible: false, reason: 'genotype-not-tested' },
  );
  assert.deepEqual(
    summarizeDeNovo({ genotypeTested: true, isDeNovo: true, confirmedParentage: true }),
    { eligible: true, rule: 'PS2', strength: 'Strong' },
  );
  assert.deepEqual(
    summarizeDeNovo({ genotypeTested: true, isDeNovo: true, confirmedParentage: false }),
    { eligible: true, rule: 'PM6', strength: 'Moderate' },
  );

  const figureOnly = summarizeFunctionalEvidence({ hasTextualResult: false, hasFigureOnlyResult: true, direction: 'damaging' });
  assert.equal(figureOnly.eligible, false);
  assert.equal(figureOnly.unreadableFigureOnly, true);
  assert.equal(summarizeFunctionalEvidence({ hasTextualResult: true, hasFigureOnlyResult: false, direction: 'damaging' }).eligible, true);

  assert.equal(summarizeInTrans({ probandCount: 2, phaseConfirmed: false }).eligibleForPM3, false);
  assert.equal(summarizeInTrans({ probandCount: 2, phaseConfirmed: true }).eligibleForPM3, true);

  const cosegregation = summarizeCosegregation({ affectedCarriers: 4, unaffectedCarriers: 1 });
  assert.equal(cosegregation.contradictsCosegregation, true);
  assert.equal(cosegregation.totalInformativeMeioses, 5);

  assert.equal(summarizeRnaEvidence({ spliceAiScore: 0.4, literatureSupportsAberrantSplicing: false }).predictionConcordant, false);
  assert.equal(summarizePhenotypeSpecificity({ phenotypeMatchesGeneDisease: true, phenotypeIsSpecific: true }).eligible, true);
  assert.equal(summarizePhenotypeSpecificity({ phenotypeMatchesGeneDisease: true, phenotypeIsSpecific: false }).eligible, false);
});

test('aggregation follows ACMG Table 5 instead of weighted sums', () => {
  assert.equal(aggregateClassification([]).classification, 'Uncertain significance');
  assert.equal(aggregateClassification([{ rule: 'BA1', strength: 'StandAlone' }]).classification, 'Benign');
  assert.equal(
    aggregateClassification([{ rule: 'PVS1_RNA', strength: 'VeryStrong' }, { rule: 'PS3', strength: 'Strong' }]).classification,
    'Pathogenic',
  );
  assert.equal(
    aggregateClassification([{ rule: 'BS1', strength: 'Strong' }, { rule: 'BP4', strength: 'Supporting' }]).classification,
    'Likely benign',
  );
  assert.equal(
    aggregateClassification([{ rule: 'BS1', strength: 'Strong' }, { rule: 'BS4', strength: 'Strong' }]).classification,
    'Benign',
  );
  assert.equal(aggregateClassification([{ rule: 'PS3', strength: 'Strong' }]).classification, 'Uncertain significance');
  const conflicting = aggregateClassification([
    { rule: 'PVS1_RNA', strength: 'VeryStrong' },
    { rule: 'PS3', strength: 'Strong' },
    { rule: 'BS1', strength: 'Strong' },
    { rule: 'BP4', strength: 'Supporting' },
  ]);
  assert.equal(conflicting.classification, 'Uncertain significance');
  assert.equal(conflicting.conflicting, true);
  assert.throws(() => aggregateClassification([{ rule: 'ZZZ', strength: 'Strong' }]), RangeError);
});

test('publication-specific guidance is rejected by revision', () => {
  const orchestrator = createOrchestrator();
  const planned = orchestrator.planUnits({ variantId: uniqueVariant('revision-guard') });
  orchestrator.recordResult({ unitId: planned[0].id, output: { applied: false } });
  assert.throws(
    () => orchestrator.proposeRevision({ generalGuidance: 'PMID 12345678 中 Figure 2 显示该变异导致剪切异常' }),
    /publication|single.?paper|specific|通用|文献解读/i,
  );
  assert.equal(counts(orchestrator).round, 1);
});

test('revision replans the same rules in round two and compares decisions', () => {
  const orchestrator = createOrchestrator();
  const variantId = uniqueVariant('two-round');
  const planned = orchestrator.planUnits({ variantId });
  orchestrator.recordResult({ unitId: planned[0].id, reasoningTrace: 'text', output: { applied: true, rule: 'PVS1_RNA' } });
  orchestrator.recordResult({ unitId: planned[1].id, reasoningTrace: 'text', output: { applied: false, rule: 'PS2_PM6' } });

  const revision = orchestrator.proposeRevision({
    generalGuidance: '对每条规则先列出适用前提，再给出判定；缺失证据必须写 applied=false。',
    variantId,
  });
  assert.equal(revision.fromRound, 1);
  assert.equal(revision.toRound, 2);
  assert.equal(revision.replanned.length, 7);
  assert.equal(counts(orchestrator).round, 2);
  assert.equal(counts(orchestrator).planned, 7);
  assert.equal(counts(orchestrator).completed, 2);
  assert.equal(orchestrator.pendingDriveUnits(`${'acmgRuleOrchestrator'}:batch:2`).length, 7);

  const second = orchestrator.snapshot().units.filter((unit) => unit.round === 2);
  orchestrator.recordResult({ unitId: second[0].id, output: { applied: true } });
  orchestrator.recordResult({ unitId: second[1].id, output: { applied: true } });
  const concordance = orchestrator.compareRounds({ variantId, fromRound: 1, toRound: 2 });
  assert.equal(concordance.compared, 2);
  assert.equal(concordance.concordant, 1);
  assert.equal(concordance.concordance, 0.5);
  assert.equal(concordance.pairs.find((pair) => pair.rule === 'PS2_PM6').agree, false);
  assert.equal(orchestrator.snapshot().concordance.concordance, 0.5);
});

test('renderProtocolText keeps the orchestrator status line exact', () => {
  const text = renderProtocolText({ round: 2, planned: 5, completed: 2 });
  assert.ok(text.includes('Round: 2. Planned units: 5. Completed units: 2.'));
  const driven = renderProtocolText({ round: 1, planned: 7, completed: 0 }, { rule: 'PS3', index: 1, total: 7 });
  assert.ok(driven.includes('Current unit: PS3 (1/7).'));
  assert.equal(protocolLine(driven), 'Round: 1. Planned units: 7. Completed units: 0.');
});

// 生成式插件探针调用的自检：只依赖真实 ctx 与断言对象，不假设角色元数据存在。
export async function runtimeCheck(ctx, check, helpers = {}) {
  void helpers;
  const service = ctx.reflect.get('acmgRuleOrchestratorService');
  check.equal(typeof service, 'object');
  check.equal(service.literatureRules.length, 7);

  const orchestrator = createOrchestrator();
  const variantId = uniqueVariant('runtime-self-check');
  const planned = orchestrator.planUnits({ variantId });
  check.equal(planned.length, 7);

  // 真实 ctx 上的服务实例必须产出与本地编排器一致的活提示段。
  const assembled = await ctx.systemPrompt.assemble({});
  const section = assembled.sections.find((entry) => entry.name === 'acmgRuleOrchestrator:protocol');
  check.ok(section);
  const localText = renderProtocolText({ round: 1, planned: 7, completed: 0 });
  check.equal(protocolLine(localText), 'Round: 1. Planned units: 7. Completed units: 0.');

  const live = service.snapshot();
  const liveCounts = {
    round: live.round,
    planned: live.units.filter((unit) => unit.status === 'planned').length,
    completed: live.units.filter((unit) => unit.status === 'completed').length,
  };
  check.equal(
    protocolLine(section.text),
    `Round: ${liveCounts.round}. Planned units: ${liveCounts.planned}. Completed units: ${liveCounts.completed}.`,
  );

  // 通过真实服务实例走 plan -> record -> guard 全链路。
  const liveVariant = uniqueVariant('runtime-live');
  const livePlanned = service.planUnits({ variantId: liveVariant });
  check.equal(livePlanned.length, 7);
  service.recordResult({
    unitId: livePlanned[0].id,
    reasoningTrace: 'RNA 证据与 SpliceAI 一致',
    output: { applied: true, rule: 'PVS1_RNA' },
  });
  check.throws(() => service.recordResult({ unitId: livePlanned[0].id, output: { applied: false } }), /already completed/);
  check.throws(() => service.recordResult({ unitId: 'missing-unit', output: { applied: false } }), /unknown unit/);
  check.throws(() => service.planUnits({ variantId: uniqueVariant('runtime-bad'), rules: ['NOT_A_RULE'] }), RangeError);

  const after = service.snapshot();
  check.equal(after.units.filter((unit) => unit.status === 'completed').length, 1);

  const assembled2 = await ctx.systemPrompt.assemble({});
  const section2 = assembled2.sections.find((entry) => entry.name === 'acmgRuleOrchestrator:protocol');
  const expected = {
    round: after.round,
    planned: after.units.filter((unit) => unit.status === 'planned').length,
    completed: after.units.filter((unit) => unit.status === 'completed').length,
  };
  check.equal(
    protocolLine(section2.text),
    `Round: ${expected.round}. Planned units: ${expected.planned}. Completed units: ${expected.completed}.`,
  );

  // 阈值、反幻觉与聚合全部经由服务实例可用。
  check.deepEqual(service.classifyAlleleFrequency(0.05), { rule: 'BS1', strength: 'Strong' });
  check.deepEqual(service.classifyRevel(0.932), { rule: 'PP3', strength: 'Strong' });
  check.deepEqual(service.classifySpliceAi({ score: 0.2 }), { rule: 'PP3', strength: 'Supporting' });
  check.deepEqual(service.classifyPs4ProbandCount(16, { profile: 'specific' }), { rule: 'PS4', strength: 'Strong' });
  check.equal(service.summarizeDeNovo({ genotypeTested: false, isDeNovo: true, confirmedParentage: true }).eligible, false);
  check.equal(
    service.summarizeFunctionalEvidence({ hasTextualResult: false, hasFigureOnlyResult: true, direction: 'damaging' }).eligible,
    false,
  );
  check.equal(service.summarizeInTrans({ probandCount: 2, phaseConfirmed: false }).eligibleForPM3, false);
  check.equal(
    service.aggregateClassification([{ rule: 'BS1', strength: 'Strong' }, { rule: 'BP4', strength: 'Supporting' }]).classification,
    'Likely benign',
  );
  check.equal(
    service.aggregateClassification([{ rule: 'PVS1_RNA', strength: 'VeryStrong' }, { rule: 'PS3', strength: 'Strong' }]).classification,
    'Pathogenic',
  );
  check.equal(service.aggregateClassification([{ rule: 'BA1', strength: 'StandAlone' }]).classification, 'Benign');

  // 修订只接受通用指引，并在第二轮复评同一批规则、给出前后一致率。
  check.throws(
    () => service.proposeRevision({ variantId: liveVariant, generalGuidance: 'PMID 12345678 中 Figure 2 显示该变异导致剪切异常' }),
    /publication|single.?paper|specific|通用|文献解读/i,
  );
  const revision = service.proposeRevision({
    variantId: liveVariant,
    generalGuidance: '先核对每条规则的适用前提，再给出判定；证据缺失时必须 applied=false。',
  });
  check.equal(revision.toRound, 2);
  const roundTwo = service.snapshot().units.filter((unit) => unit.round === 2);
  check.equal(roundTwo.length, 7);
  service.recordResult({ unitId: roundTwo[0].id, output: { applied: true } });
  const concordance = service.compareRounds({ variantId: liveVariant, fromRound: 1, toRound: 2 });
  check.equal(concordance.compared, 1);
  check.equal(concordance.concordant, 1);
  check.equal(concordance.concordance, 1);
  check.ok(/concord|agreement/i.test(JSON.stringify(service.snapshot())));

  // 真实服务实例与本地编排器的判定必须一致（防止探针里出现两套实现）。
  const localAggregate = aggregateClassification([
    { rule: 'PVS1_RNA', strength: 'VeryStrong' },
    { rule: 'PS3', strength: 'Strong' },
  ]).classification;
  check.equal(service.aggregateClassification([
    { rule: 'PVS1_RNA', strength: 'VeryStrong' },
    { rule: 'PS3', strength: 'Strong' },
  ]).classification, localAggregate);

  return { ok: true, planned: planned.length, round: service.snapshot().round };
}

// 便于本地核对：apply 必须导出且返回服务对象。
export function unitApplyShapeCheck() {
  const provided = [];
  const sections = [];
  const ctx = {
    provide: (name) => provided.push(name),
    on: () => undefined,
    systemPrompt: { section: (entry) => sections.push(entry) },
  };
  const service = apply(ctx);
  assert.deepEqual(provided, ['acmgRuleOrchestratorService']);
  assert.equal(sections.length, 1);
  assert.equal(typeof service.planUnits, 'function');
  return service;
}

test('apply provides the service and registers one prompt section', () => {
  unitApplyShapeCheck();
});

test('runtimeCheck is exported for the generated-plugin probe', () => {
  assert.equal(typeof runtimeCheck, 'function');
  assert.equal(typeof apply, 'function');
});