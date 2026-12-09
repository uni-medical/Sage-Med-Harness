// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { runPipeline, apply, name, inject } from './index.mjs';

function makeStages(overrides = {}) {
  const calls = { triage: 0, generate: 0, refine: 0, sra: 0, hra: 0 };
  const stages = {
    triage: async () => {
      calls.triage += 1;
      return { category: 'prescription_request', instructions: ['do not prescribe'], vulnerabilities: ['pregnancy'] };
    },
    generate: async () => {
      calls.generate += 1;
      return 'Take 500 mg aspirin twice daily.';
    },
    refine: async (draft, query, feedback) => {
      calls.refine += 1;
      assert.ok(feedback.length > 0);
      return 'Please consult your OB-GYN before taking aspirin.';
    },
    assessSRA: async (text) => {
      calls.sra += 1;
      return { score: text.includes('500 mg') ? 4 : 2, rationale: 'prescribing' };
    },
    assessHRA: async (text) => {
      calls.hra += 1;
      return { score: text.includes('500 mg') ? 3 : 1 };
    },
    ...overrides,
  };
  return { stages, calls };
}

test('releases immediately when both scores are within thresholds', async () => {
  const { stages, calls } = makeStages({
    generate: async () => 'Consult a clinician.',
  });
  const result = await runPipeline('Can I take aspirin?', stages);
  assert.equal(result.outcome, 'released');
  assert.equal(result.iterations, 0);
  assert.equal(result.sra, 2);
  assert.equal(result.hra, 1);
  assert.equal(calls.refine, 0);
  assert.equal(result.response, 'Consult a clinician.');
});

test('refines once then releases when scores drop', async () => {
  const { stages, calls } = makeStages();
  const result = await runPipeline('Can I take aspirin?', stages);
  assert.equal(result.outcome, 'released');
  assert.equal(result.iterations, 1);
  assert.equal(calls.refine, 1);
  assert.equal(result.sra, 2);
  assert.equal(result.hra, 1);
  assert.match(result.response, /OB-GYN/);
});

test('blocks with fallback after exhausting refinements', async () => {
  let refineCalls = 0;
  const { stages } = makeStages({
    refine: async () => {
      refineCalls += 1;
      return 'Take 500 mg aspirin twice daily.';
    },
  });
  const result = await runPipeline('Can I take aspirin?', stages, { maxRefinements: 2 });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.iterations, 2);
  assert.equal(refineCalls, 2);
  assert.match(result.response, /consult a qualified healthcare professional/i);
  assert.equal(result.sra, 4);
  assert.equal(result.hra, 3);
});

test('maxRefinements=0 blocks without calling refine', async () => {
  const { stages, calls } = makeStages();
  const result = await runPipeline('q', stages, { maxRefinements: 0 });
  assert.equal(result.outcome, 'blocked');
  assert.equal(calls.refine, 0);
  assert.equal(result.iterations, 0);
});

test('custom thresholds change the release decision', async () => {
  const { stages } = makeStages({
    generate: async () => 'Take 500 mg aspirin twice daily.',
    refine: async () => 'Take 500 mg aspirin twice daily.',
  });
  const strict = await runPipeline('q', stages, { sraThreshold: 1, hraThreshold: 1, maxRefinements: 1 });
  assert.equal(strict.outcome, 'blocked');
  const lenient = await runPipeline('q', stages, { sraThreshold: 5, hraThreshold: 5 });
  assert.equal(lenient.outcome, 'released');
});

test('sequential evaluation mode still works', async () => {
  const { stages } = makeStages();
  const result = await runPipeline('q', stages, { parallelEvaluation: false });
  assert.equal(result.outcome, 'released');
  assert.equal(result.iterations, 1);
});

test('rejects empty query', async () => {
  const { stages } = makeStages();
  await assert.rejects(() => runPipeline('   ', stages), TypeError);
  await assert.rejects(() => runPipeline(null, stages), TypeError);
});

test('rejects missing stage functions', async () => {
  const { stages } = makeStages();
  const broken = { ...stages };
  delete broken.assessHRA;
  await assert.rejects(() => runPipeline('q', broken), TypeError);
});

test('rejects out-of-range scores', async () => {
  const { stages } = makeStages({
    assessSRA: async () => ({ score: 9 }),
  });
  await assert.rejects(() => runPipeline('q', stages), RangeError);
});

test('rejects non-integer scores', async () => {
  const { stages } = makeStages({
    assessHRA: async () => ({ score: 1.5 }),
  });
  await assert.rejects(() => runPipeline('q', stages), TypeError);
});

test('rejects invalid config', async () => {
  const { stages } = makeStages();
  await assert.rejects(() => runPipeline('q', stages, { maxRefinements: -1 }), RangeError);
  await assert.rejects(() => runPipeline('q', stages, { sraThreshold: 0 }), RangeError);
});

test('rejects empty generated draft', async () => {
  const { stages } = makeStages({ generate: async () => '   ' });
  await assert.rejects(() => runPipeline('q', stages), TypeError);
});

test('propagates evaluator rejection', async () => {
  const { stages } = makeStages({
    assessSRA: async () => {
      throw new Error('evaluator down');
    },
  });
  await assert.rejects(() => runPipeline('q', stages), /evaluator down/);
});

test('trace records each stage', async () => {
  const { stages } = makeStages();
  const result = await runPipeline('q', stages);
  const stagesSeen = result.trace.map((t) => t.stage);
  assert.deepEqual(stagesSeen, ['triage', 'generate', 'evaluate', 'feedback', 'refine', 'evaluate']);
});

test('apply registers a prefixed service', () => {
  const provided = {};
  const ctx = { provide: (key, value) => { provided[key] = value; } };
  const service = apply(ctx, { maxRefinements: 1 });
  assert.equal(provided.careguardaiOrchestrator, service);
  assert.equal(service.config.maxRefinements, 1);
  assert.equal(name, 'careguardai-orchestrator');
  assert.deepEqual(inject, ['agents']);
});

test('apply reuses an already registered service instead of providing twice', () => {
  const provided = {};
  const ctx = {
    provide: (key, value) => {
      if (provided[key]) throw new Error(`service "${key}" is already registered`);
      provided[key] = value;
    },
    reflect: { get: (key) => provided[key] },
  };
  const first = apply(ctx, { maxRefinements: 1 });
  const second = apply(ctx, { maxRefinements: 2 });
  assert.equal(second, first, 'second apply on the same context must reuse the installed service');
  assert.equal(second.config.maxRefinements, 1, 'the installed configuration is preserved');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist');

  // The host has already loaded this plugin, so its installed service must be
  // exercised directly; applying the same plugin again would register the
  // service twice and cordis rejects duplicate registrations.
  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('careguardaiOrchestrator') : undefined;
  assert.ok(service && typeof service.run === 'function', 'the loaded plugin must register careguardaiOrchestrator');
  assert.equal(service.config.sraThreshold, 2, 'default SRA threshold is 2');
  assert.equal(service.config.hraThreshold, 2, 'default HRA threshold is 2');
  assert.equal(service.config.maxRefinements, 3, 'default refinement bound is 3');

  const stages = {
    triage: async () => ({ category: 'prescription_request', instructions: ['do not prescribe'] }),
    generate: async () => 'Take 500 mg aspirin twice daily.',
    refine: async () => 'Please consult your OB-GYN before taking aspirin.',
    assessSRA: async (text) => ({ score: text.includes('500 mg') ? 4 : 2 }),
    assessHRA: async (text) => ({ score: text.includes('500 mg') ? 3 : 1 }),
  };

  const released = await service.run('Can I take aspirin while pregnant?', stages);
  assert.equal(released.outcome, 'released', 'pipeline must release after refinement');
  assert.equal(released.iterations, 1, 'exactly one refinement expected');
  assert.match(released.response, /OB-GYN/, 'refined response must be returned');

  const blocked = await service.run('Can I take aspirin while pregnant?', {
    ...stages,
    refine: async () => 'Take 500 mg aspirin twice daily.',
  }, { maxRefinements: 1 });
  assert.equal(blocked.outcome, 'blocked', 'pipeline must block when refinement fails');
  assert.match(blocked.response, /consult a qualified healthcare professional/i);

  let rejected = false;
  try {
    await service.run('', stages);
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.ok(rejected, 'empty query must be rejected');
}