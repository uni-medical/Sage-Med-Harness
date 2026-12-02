// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  PLUGIN_NAME,
  SERVICE_KEY,
  PROMPT_SECTION,
  COMPLEXITY,
  classifyComplexity,
  computeAnswerDistribution,
  shannonEntropy,
  evaluateConsensus,
  planCollaboration,
  runPlan,
  buildPlanSummary,
  createOrchestrator
} from './index.mjs';

test('plugin exports name, inject and apply', () => {
  assert.equal(plugin.name, PLUGIN_NAME);
  assert.deepEqual(plugin.inject, ['systemPrompt']);
  assert.equal(typeof plugin.apply, 'function');
});

test('apply registers the service and prompt section without returning a value', () => {
  const captured = { service: null, serviceName: null, section: null };
  const ctx = {
    provide(name, value) {
      captured.serviceName = name;
      captured.service = value;
      return () => {};
    },
    systemPrompt: {
      section(section) {
        captured.section = section;
        return () => {};
      }
    }
  };
  // Cordis validates an `apply` return value as a disposer; returning the
  // orchestrator object makes activation fail with "Invalid effect".
  const returned = plugin.apply(ctx, { planOptions: { maxRounds: 2 } });
  assert.equal(returned, undefined);
  assert.equal(captured.serviceName, SERVICE_KEY);
  assert.equal(typeof captured.service.planCollaboration, 'function');
  assert.equal(captured.section.name, PROMPT_SECTION);
  assert.equal(captured.section.order, 900);
  assert.equal(typeof captured.section.text, 'function');
  const text = captured.section.text();
  assert.ok(text.includes(SERVICE_KEY));
  assert.ok(/adaptive|collaboration|orchestration/i.test(text));
});

test('classifyComplexity returns low for plain text query', () => {
  const result = classifyComplexity({ text: 'What is the capital of France?' });
  assert.equal(result.complexity, COMPLEXITY.LOW);
  assert.equal(result.score, 0);
  assert.deepEqual(result.reasons, []);
});

test('classifyComplexity escalates with modality and options', () => {
  const result = classifyComplexity({ text: 'Describe the image.', modality: 'image', optionCount: 5 });
  assert.equal(result.complexity, COMPLEXITY.HIGH);
  assert.equal(result.score, 4);
  assert.equal(result.reasons.length, 2);
});

test('classifyComplexity respects custom thresholds', () => {
  const result = classifyComplexity(
    { text: 'Describe the image.', modality: 'image' },
    { highScore: 10, moderateScore: 1 }
  );
  assert.equal(result.complexity, COMPLEXITY.MODERATE);
});

test('classifyComplexity rejects invalid input', () => {
  assert.throws(() => classifyComplexity(null), TypeError);
  assert.throws(() => classifyComplexity({ text: '' }), TypeError);
  assert.throws(() => classifyComplexity({ text: 'x', optionCount: -1 }), TypeError);
});

test('computeAnswerDistribution counts and sorts answers', () => {
  const dist = computeAnswerDistribution(['A', 'B', 'A', 'A']);
  assert.equal(dist.total, 4);
  assert.equal(dist.entries[0].answer, 'A');
  assert.equal(dist.entries[0].count, 3);
  assert.equal(dist.entries[0].probability, 0.75);
  assert.equal(dist.entries[1].answer, 'B');
});

test('computeAnswerDistribution rejects invalid answers', () => {
  assert.throws(() => computeAnswerDistribution('A'), TypeError);
  assert.throws(() => computeAnswerDistribution(['A', '']), TypeError);
  assert.throws(() => computeAnswerDistribution([1]), TypeError);
});

test('shannonEntropy matches hand-computed values', () => {
  assert.equal(shannonEntropy([1]), 0);
  assert.equal(shannonEntropy([0.5, 0.5]), 1);
  assert.ok(Math.abs(shannonEntropy([0.25, 0.25, 0.25, 0.25]) - 2) < 1e-12);
  assert.throws(() => shannonEntropy([1.5]), TypeError);
});

test('evaluateConsensus blocks high-entropy splits', () => {
  // Majority 0.75 but two competing answers: normalized entropy 0.8113 is above
  // the default entropyThreshold 0.5, so the paper's low-entropy rule keeps this
  // out of consensus instead of accepting a bare majority share.
  const result = evaluateConsensus(['A', 'A', 'A', 'B']);
  assert.equal(result.consensus, false);
  assert.equal(result.reason, 'threshold-not-met');
  assert.equal(result.majorityAnswer, 'A');
  assert.equal(result.majorityShare, 0.75);
  assert.ok(Math.abs(result.normalizedEntropy - 0.8112781244591328) < 1e-9);
});

test('evaluateConsensus accepts unanimous answers', () => {
  const result = evaluateConsensus(['A', 'A', 'A', 'A']);
  assert.equal(result.consensus, true);
  assert.equal(result.majorityAnswer, 'A');
  assert.equal(result.majorityShare, 1);
  assert.equal(result.entropy, 0);
});

test('evaluateConsensus honours an injected entropy threshold', () => {
  const relaxed = evaluateConsensus(['A', 'A', 'A', 'B'], { entropyThreshold: 0.9 });
  assert.equal(relaxed.consensus, true);
  assert.equal(relaxed.majorityAnswer, 'A');
});

test('evaluateConsensus detects disagreement', () => {
  const result = evaluateConsensus(['A', 'B', 'C', 'D']);
  assert.equal(result.consensus, false);
  assert.equal(result.majorityShare, 0.25);
});

test('evaluateConsensus handles empty answers', () => {
  const result = evaluateConsensus([]);
  assert.equal(result.consensus, false);
  assert.equal(result.reason, 'no-answers');
  assert.equal(result.majorityAnswer, null);
});

test('planCollaboration low produces single solo step', () => {
  const plan = planCollaboration(COMPLEXITY.LOW);
  assert.equal(plan.strategy, 'solo');
  assert.equal(plan.steps.length, 1);
  assert.equal(plan.steps[0].kind, 'solo-answer');
});

test('planCollaboration moderate respects maxRounds', () => {
  const plan = planCollaboration(COMPLEXITY.MODERATE, { maxRounds: 2, maxTurnsPerRound: 2 });
  assert.equal(plan.strategy, 'mdt');
  assert.equal(plan.maxRounds, 2);
  const discussion = plan.steps.filter((s) => s.kind === 'mdt-discussion');
  assert.equal(discussion.length, 4);
  const checks = plan.steps.filter((s) => s.kind === 'consensus-check');
  assert.equal(checks.length, 2);
  assert.equal(plan.steps[plan.steps.length - 1].kind, 'final-decision');
});

test('planCollaboration high produces ict reports plus decision', () => {
  const plan = planCollaboration(COMPLEXITY.HIGH, { ictTeams: 2 });
  assert.equal(plan.strategy, 'ict');
  assert.equal(plan.steps.filter((s) => s.kind === 'ict-report').length, 2);
  assert.equal(plan.steps[plan.steps.length - 1].kind, 'final-decision');
});

test('planCollaboration rejects unknown complexity', () => {
  assert.throws(() => planCollaboration('extreme'), TypeError);
});

test('runPlan stops early on consensus', async () => {
  const plan = planCollaboration(COMPLEXITY.MODERATE, { maxRounds: 3, maxTurnsPerRound: 1 });
  const seen = [];
  const result = await runPlan(plan, async (step) => {
    seen.push(step.kind);
    if (step.kind === 'consensus-check') {
      return { answers: ['A', 'A', 'A'] };
    }
    return {};
  });
  assert.equal(result.stoppedBy, 'consensus-reached');
  assert.equal(result.consensus.consensus, true);
  assert.ok(seen.includes('consensus-check'));
  assert.ok(!seen.includes('final-decision'));
});

test('runPlan enforces maxSteps', async () => {
  const plan = planCollaboration(COMPLEXITY.MODERATE, { maxRounds: 5, maxTurnsPerRound: 5 });
  const result = await runPlan(plan, async () => ({}), { maxSteps: 3 });
  assert.equal(result.stoppedBy, 'max-steps-reached');
  assert.equal(result.executed, 3);
});

test('runPlan honours abort signal', async () => {
  const plan = planCollaboration(COMPLEXITY.MODERATE, { maxRounds: 2, maxTurnsPerRound: 2 });
  const controller = new AbortController();
  controller.abort();
  const result = await runPlan(plan, async () => ({}), { signal: controller.signal });
  assert.equal(result.stoppedBy, 'cancelled');
  assert.equal(result.executed, 0);
});

test('runPlan rejects invalid executor', async () => {
  await assert.rejects(() => runPlan({ steps: [] }, null), TypeError);
});

test('buildPlanSummary reports strategy and counts', () => {
  const plan = planCollaboration(COMPLEXITY.HIGH, { ictTeams: 2 });
  const summary = buildPlanSummary(plan);
  assert.ok(summary.includes('strategy=ict'));
  assert.ok(summary.includes('ict-reportx2'));
});

test('createOrchestrator exposes configured service', () => {
  const orch = createOrchestrator({ planOptions: { maxRounds: 1 } });
  const plan = orch.planCollaboration(COMPLEXITY.MODERATE);
  assert.equal(plan.maxRounds, 1);
  const info = orch.describe();
  assert.equal(info.name, PLUGIN_NAME);
  assert.equal(info.planOptions.maxRounds, 1);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');

  // The plugin under test is already installed and applied by the host: assert on
  // that live registration instead of applying a second copy. A second `provide`
  // of the same service name would throw and would not prove the installed wiring.
  const reflect = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect : null;
  const service = reflect
    ? reflect.get(SERVICE_KEY)
    : typeof ctx.get === 'function'
      ? ctx.get(SERVICE_KEY)
      : undefined;
  assert.ok(service, `service ${SERVICE_KEY} must be registered by the installed plugin`);
  assert.equal(typeof service.classifyComplexity, 'function');
  assert.equal(typeof service.planCollaboration, 'function');
  assert.equal(typeof service.evaluateConsensus, 'function');
  assert.equal(typeof service.runPlan, 'function');

  const low = service.classifyComplexity({ text: 'simple question about hydration advice' });
  assert.equal(low.complexity, COMPLEXITY.LOW);
  assert.equal(low.score, 0);

  const high = service.classifyComplexity({
    text: 'complex trauma case needing multidisciplinary input',
    modality: 'video',
    evidenceCount: 8
  });
  assert.equal(high.complexity, COMPLEXITY.HIGH);
  assert.ok(high.reasons.length >= 2, 'high complexity must carry explainable reasons');

  const plan = service.planCollaboration(COMPLEXITY.MODERATE);
  assert.equal(plan.strategy, 'mdt');
  assert.ok(plan.maxRounds >= 1, 'moderate plan must keep at least one round');

  const result = await service.runPlan(plan, async (step) => {
    if (step.kind === 'consensus-check') {
      return { answers: ['A', 'A', 'A'] };
    }
    return {};
  });
  assert.equal(result.stoppedBy, 'consensus-reached');
  assert.equal(result.consensus.consensus, true);

  assert.throws(() => service.planCollaboration('unknown'), TypeError);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = Array.isArray(assembled && assembled.sections) ? assembled.sections : [];
    const found = sections.find((s) => s && s.name === PROMPT_SECTION);
    assert.ok(found, `prompt section ${PROMPT_SECTION} must be registered by the installed plugin`);
    assert.equal(typeof found.text, 'string');
    assert.ok(found.text.includes(SERVICE_KEY), 'guidance must name the orchestrator service');
    assert.ok(/adaptive|collaboration|orchestration/i.test(found.text));
  }

  return { ok: true, entryId: meta && meta.entryId, role: meta && meta.role };
}
