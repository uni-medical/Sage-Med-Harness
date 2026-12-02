// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeToolSpecs,
  validateToolCall,
  buildPlan,
  planBatches,
  resolveChainInputs,
  scheduleCalls,
  decomposeSubqueries,
  dedupePassages,
  formatRetrievedContext,
  buildAnswerSkeleton,
  createOrchestrator,
  apply,
  inject,
  SERVICE_NAME,
  POLICY_SECTION_NAME,
} from './index.mjs';

const SPECS = [
  { name: 'segment_lesion', description: 'segment a lesion', parameters: { required: ['image', 'bbox'], properties: { image: {}, bbox: {} } } },
  { name: 'calculator', description: 'arithmetic', parameters: { required: ['expression'], properties: { expression: {} } } },
  { name: 'check_mutations', description: 'predict MSI/KRAS/BRAF', parameters: { required: ['targets'], properties: { targets: {} } } },
];

test('normalizeToolSpecs accepts valid specs and rejects duplicates', () => {
  const specs = normalizeToolSpecs(SPECS);
  assert.equal(specs.length, 3);
  assert.deepEqual(specs[0].required, ['image', 'bbox']);
  assert.throws(() => normalizeToolSpecs([SPECS[0], SPECS[0]]), /duplicate tool name/);
  assert.throws(() => normalizeToolSpecs('nope'), /must be an array/);
  assert.throws(() => normalizeToolSpecs([{ name: '' }]), /non-empty string name/);
});

test('validateToolCall enforces required args', () => {
  const specs = normalizeToolSpecs(SPECS);
  assert.equal(validateToolCall({ tool: 'calculator', args: { expression: '518/133' } }, specs).ok, true);
  const missing = validateToolCall({ tool: 'calculator', args: {} }, specs);
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /missing required arg: expression/);
  assert.equal(validateToolCall({ tool: 'unknown', args: {} }, specs).ok, false);
  const nullCall = validateToolCall(null, specs);
  assert.equal(nullCall.ok, false);
  assert.match(nullCall.reason, /call must be an object/);
});

test('buildPlan rejects empty context and negative budget', () => {
  const plan = buildPlan({ patientContext: 'case text', question: 'did it grow?' });
  assert.equal(plan.maxToolCalls, 10);
  assert.equal(plan.steps.length, 5);
  assert.deepEqual(plan.steps.map((s) => s.kind), ['context', 'tool-selection', 'tool-loop', 'rag', 'generate']);
  assert.throws(() => buildPlan({ patientContext: '', question: 'q' }), /patientContext/);
  assert.throws(() => buildPlan({ patientContext: 'c', question: 'q', maxToolCalls: -1 }), /maxToolCalls/);
});

test('planBatches splits parallel and sequential and enforces cap', () => {
  const calls = [
    { tool: 'segment_lesion', args: { image: 'a', bbox: [1, 2, 3, 4] } },
    { tool: 'check_mutations', args: { targets: ['MSI'] } },
    { tool: 'calculator', args: { expression: '1+1' }, dependsOn: ['segment_lesion'] },
  ];
  const b = planBatches(calls, { maxToolCalls: 2 });
  assert.equal(b.parallel.length, 2);
  assert.equal(b.sequential.length, 0);
  assert.equal(b.rejected.length, 1);
  assert.match(b.rejected[0].reason, /maxToolCalls/);
});

test('resolveChainInputs injects upstream results', () => {
  const ok = resolveChainInputs({ tool: 'calculator', args: { expression: 'x' }, dependsOn: ['segment_lesion'] }, { segment_lesion: { area: 518 } });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.args.upstream, { segment_lesion: { area: 518 } });
  const bad = resolveChainInputs({ dependsOn: ['missing'] }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /missing dependency/);
});

test('scheduleCalls injects recorded upstream output and rejects unknown dependencies', () => {
  const specs = normalizeToolSpecs(SPECS);
  const scheduled = scheduleCalls(
    [{ tool: 'calculator', args: { expression: 'area_ratio' }, dependsOn: ['segment_lesion'] }],
    specs,
    { segment_lesion: { summary: 'area 518 square units', area: 518 } },
  );
  assert.equal(scheduled.parallel.length, 0);
  assert.equal(scheduled.sequential.length, 1);
  assert.match(JSON.stringify(scheduled.sequential[0]), /518/);
  assert.deepEqual(scheduled.sequential[0].dependsOn, ['segment_lesion']);

  const missing = scheduleCalls(
    [{ tool: 'calculator', args: { expression: 'ratio' }, dependsOn: ['missing_tool'] }],
    specs,
    {},
  );
  assert.equal(missing.sequential.length, 0);
  assert.equal(missing.invalid.length, 1);
  assert.match(missing.invalid[0].reason, /missing dependency/);

  const badArgs = scheduleCalls([{ tool: 'calculator', args: {} }], specs, {});
  assert.equal(badArgs.invalid.length, 1);
  assert.match(badArgs.invalid[0].reason, /missing required arg: expression/);
});

test('orchestrator retains skip, invalid and failure reasons in the run record', () => {
  const service = createOrchestrator({ maxToolCalls: 2 });
  const run = service.startRun({ patientContext: 'case', question: 'did it grow?', toolSpecs: SPECS });
  const overflow = service.submitCalls(run.runId, [
    { tool: 'check_mutations', args: { targets: ['MSI'] } },
    { tool: 'check_mutations', args: { targets: ['KRAS'] } },
    { tool: 'check_mutations', args: { targets: ['BRAF'] } },
    { tool: 'calculator', args: {} },
  ]);
  assert.equal(overflow.parallel.length + overflow.sequential.length, 2);
  assert.equal(overflow.rejected.length, 1);
  assert.match(overflow.rejected[0].reason, /maxToolCalls/);
  assert.equal(overflow.invalid.length, 1);

  service.recordResult(run.runId, 'segment_lesion', { summary: 'area 518' }, { status: 'failed', reason: 'segmentation service unavailable' });
  const recorded = service.getRun(run.runId);
  assert.match(JSON.stringify(recorded), /maxToolCalls/);
  assert.match(JSON.stringify(recorded), /missing required arg: expression/);
  assert.match(JSON.stringify(recorded), /segmentation service unavailable/);
  assert.equal(recorded.callCount, 2);
});

test('decomposeSubqueries dedupes and caps', () => {
  const qs = decomposeSubqueries('Did it grow? What treatment? Did it grow?', { segment_lesion: { summary: 'area 518' } }, { maxSubqueries: 3 });
  assert.equal(qs.length, 3);
  assert.equal(qs[0], 'Did it grow');
  assert.throws(() => decomposeSubqueries('', {}), /question/);
});

test('dedupePassages and formatRetrievedContext', () => {
  const p = dedupePassages([
    { source: 'ASCO', text: 'FOLFOX is recommended' },
    { source: 'ESMO', text: 'FOLFOX is recommended' },
    { source: 'ESMO', text: 'Pembrolizumab for MSI-H' },
    { source: 'malformed', text: '   ' },
  ], { keep: 5 });
  assert.equal(p.length, 2);
  const ctx = formatRetrievedContext(p);
  assert.match(ctx, /Source \[1\] \(ASCO\)/);
  assert.match(ctx, /Source \[2\] \(ESMO\)/);
  assert.ok(!ctx.includes('Source [3]'));
});

test('buildAnswerSkeleton marks evidence sources', () => {
  const s = buildAnswerSkeleton({ question: 'q', toolResults: { check_mutations: {} }, passages: [{ source: 'a', text: 'b' }] });
  assert.equal(s.toolCount, 1);
  assert.equal(s.sourceCount, 1);
  assert.equal(s.sections.find((x) => x.heading === 'Molecular profile').evidence, 'tool results');
  assert.throws(() => buildAnswerSkeleton({ question: '' }), /question/);
});

test('apply registers prefixed service and prompt section with systemPrompt inject', () => {
  assert.ok(inject.includes('systemPrompt'), 'apply reads ctx.systemPrompt, so systemPrompt must be injected');
  const provided = {};
  const sections = [];
  const fakeCtx = {
    provide: (k, v) => { provided[k] = v; },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const svc = apply(fakeCtx, { maxToolCalls: 3 });
  assert.ok(provided[SERVICE_NAME]);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, POLICY_SECTION_NAME);
  const text = typeof sections[0].text === 'function' ? sections[0].text() : sections[0].text;
  assert.match(text, /first build an action plan/);
  assert.match(text, /Never exceed the configured tool-call budget/);
  assert.match(text, /3 calls per invocation/);
  const started = svc.startRun({ patientContext: 'case', question: 'q', toolSpecs: SPECS });
  assert.equal(started.toolNames.length, 3);
  assert.throws(() => apply({ provide: () => {} }), /systemPrompt/);
});

/**
 * 在传入的真实宿主上做行为断言：服务必须由 ctx.provide 注册并可通过 ctx.reflect.get 读取，
 * 策略段必须出现在真实装配的系统提示中。不创建假 ctx、不重复 apply 本插件。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'runtimeCheck needs a real host context');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `orchestrator service must be registered through ctx.provide as ${SERVICE_NAME}`);
  for (const method of ['startRun', 'submitCalls', 'recordResult', 'prepareRetrieval', 'finalize', 'getRun']) {
    assert.equal(typeof service[method], 'function', `orchestrator must expose ${method}`);
  }

  const assembled = await ctx.systemPrompt.assemble({});
  const policy = assembled.sections.find((section) => section.name === POLICY_SECTION_NAME);
  assert.ok(policy, 'orchestration policy must be contributed to the real system prompt');
  assert.match(policy.text, /first build an action plan/);
  assert.match(policy.text, /Never exceed the configured tool-call budget/);

  const patient = 'Patient X: liver metastasis area 133 on 09/2023 and 518 on 02/2024; MSI-H, BRAF V600E.';
  const question = 'Did the metastasis grow? What targeted treatment options exist? Did the metastasis grow?';
  const run = service.startRun({ patientContext: patient, question, toolSpecs: SPECS });
  assert.ok(run.runId);
  assert.equal(run.plan.stage, 'plan');
  assert.equal(run.plan.maxToolCalls, 10);
  assert.deepEqual(run.plan.steps.map((step) => step.kind), ['context', 'tool-selection', 'tool-loop', 'rag', 'generate']);
  assert.deepEqual([...run.toolNames].sort(), ['calculator', 'check_mutations', 'segment_lesion']);
  const repeated = service.startRun({ patientContext: patient, question, toolSpecs: SPECS });
  assert.deepEqual(repeated.plan.steps, run.plan.steps);

  const overflow = [];
  for (let index = 0; index < 11; index += 1) overflow.push({ tool: 'check_mutations', args: { targets: ['MSI'] } });
  overflow.push({ tool: 'calculator', args: {} });
  const capped = service.submitCalls(run.runId, overflow);
  assert.equal(capped.parallel.length + capped.sequential.length, 10);
  assert.equal(capped.rejected.length, 1);
  assert.match(capped.rejected[0].reason, /maxToolCalls/);
  assert.equal(capped.invalid.length, 1);
  assert.match(capped.invalid[0].reason, /missing required arg: expression/);
  assert.match(JSON.stringify(service.getRun(run.runId)), /maxToolCalls/);

  const chainedRun = service.startRun({ patientContext: patient, question, toolSpecs: SPECS });
  const parallel = service.submitCalls(chainedRun.runId, [
    { tool: 'segment_lesion', args: { image: 'Feb2024.png', bbox: [455, 270, 505, 320] } },
    { tool: 'check_mutations', args: { targets: ['MSI', 'KRAS', 'BRAF'] } },
  ]);
  assert.equal(parallel.parallel.length, 2);
  assert.equal(parallel.sequential.length, 0);
  service.recordResult(chainedRun.runId, 'segment_lesion', { summary: 'area 518 square units', area: 518 });
  service.recordResult(chainedRun.runId, 'check_mutations', { summary: 'MSS, BRAF mutant, KRAS wild type' });

  const chained = service.submitCalls(chainedRun.runId, [
    { tool: 'calculator', args: { expression: 'area_ratio' }, dependsOn: ['segment_lesion'] },
  ]);
  assert.equal(chained.sequential.length, 1);
  assert.match(JSON.stringify(chained.sequential[0]), /518/);

  const missingDependency = service.submitCalls(chainedRun.runId, [
    { tool: 'calculator', args: { expression: 'ratio' }, dependsOn: ['missing_tool'] },
  ]);
  assert.equal(missingDependency.sequential.length, 0);
  assert.equal(missingDependency.invalid.length, 1);
  assert.match(missingDependency.invalid[0].reason, /missing dependency/);

  const invalidCall = service.submitCalls(chainedRun.runId, [{ tool: 'calculator', args: {} }]);
  assert.equal(invalidCall.invalid.length, 1);
  assert.match(JSON.stringify(service.getRun(chainedRun.runId)), /missing required arg: expression/);
  assert.match(JSON.stringify(service.getRun(chainedRun.runId)), /missing dependency/);

  for (let index = 1; index <= 15; index += 1) {
    service.recordResult(chainedRun.runId, 'auxiliary_' + index, { summary: 'auxiliary finding ' + index });
  }
  const retrieval = service.prepareRetrieval(chainedRun.runId);
  assert.equal(retrieval.topK, 40);
  assert.equal(retrieval.keep, 10);
  assert.equal(retrieval.subqueries.length, 12);
  assert.equal(new Set(retrieval.subqueries).size, retrieval.subqueries.length);
  assert.ok(retrieval.subqueries.some((query) => query.includes('Did the metastasis grow')));
  assert.ok(retrieval.subqueries.some((query) => query.includes('segment_lesion: area 518 square units')));

  const finalized = service.finalize(chainedRun.runId, [
    { source: 'ASCO', text: 'FOLFOX is recommended after progression' },
    { source: 'ESMO', text: 'FOLFOX is recommended after progression' },
    { source: 'ESMO', text: 'Pembrolizumab is indicated for MSI-H tumors' },
    { source: 'malformed', text: '   ' },
  ]);
  assert.equal(finalized.passageCount, 2);
  assert.match(finalized.context, /Source \[1\] \(ASCO\): FOLFOX is recommended after progression/);
  assert.match(finalized.context, /Source \[2\] \(ESMO\): Pembrolizumab is indicated for MSI-H tumors/);
  assert.ok(!finalized.context.includes('Source [3]'));

  const unique = Array.from({ length: 12 }, (_, index) => ({ source: 'src' + index, text: 'passage ' + index }));
  const cappedPassages = service.finalize(chainedRun.runId, unique);
  assert.equal(cappedPassages.passageCount, 10);
  assert.equal(cappedPassages.skeleton.citationRequired, true);
  assert.equal(cappedPassages.skeleton.maxSentencesPerCitation, 2);
  assert.equal(cappedPassages.skeleton.toolCount, 17);
  assert.equal(cappedPassages.skeleton.sourceCount, 10);
  const headings = cappedPassages.skeleton.sections.map((section) => section.heading);
  for (const heading of ['Current disease state', 'Molecular profile', 'Treatment options', 'Missing information']) {
    assert.ok(headings.includes(heading));
  }
  assert.equal(service.getRun(chainedRun.runId).status, 'ready-to-generate');

  assert.throws(() => service.submitCalls('not-a-run', []), /unknown run/);
  assert.throws(() => service.startRun({ patientContext: '', question: 'q', toolSpecs: SPECS }), /patientContext/);
}