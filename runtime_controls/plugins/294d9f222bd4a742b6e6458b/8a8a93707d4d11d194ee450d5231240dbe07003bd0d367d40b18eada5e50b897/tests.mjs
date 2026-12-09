// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __test__,
} from './index.mjs';

const {
  PHASES,
  DEFAULT_LIMITS,
  createOrchestrator,
  nextPhase,
  phaseAtLeast,
  gatesPass,
  improvementExceedsNoise,
  memoryWithinTolerance,
  amdahlOrderingViolation,
  threadedSpeedupPlausible,
  heldOutSpeedupRetained,
  validateEvidence,
  validateGateThresholds,
  normalizeLimits,
  createOrchestrationTool,
  formatOrchestratorContext,
  ORCHESTRATOR_TOOL,
} = __test__;

function makeEvidence(overrides = {}) {
  return {
    hypothesis: 'batch the per-cluster loop',
    datasetTier: 'small',
    threads: 1,
    runtimeMs: 1000,
    peakMemoryMb: 500,
    gateMetrics: { spearman: 0.99, jaccard: 0.96 },
    ...overrides,
  };
}

function driveToOptimize(orch, opts = {}) {
  orch.init({ taskId: 'task-1' });
  orch.baseline(makeEvidence({ runtimeMs: 1000, peakMemoryMb: 500 }));
  orch.profile({ hotspots: ['loop', 'subset', 'rank'] });
  orch.freezeGates({ spearman: 0.95, jaccard: 0.9 });
  orch.completeAudit();
  return orch;
}

function driveToValidate(orch) {
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'p1', description: 'batch loop', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 400, peakMemoryMb: 480 }));
  orch.acceptCandidate({ noiseMs: 50, memoryToleranceRatio: 0.15 });
  orch.finishOptimization();
  orch.completeAudit();
  return orch;
}

test('exports name, inject, apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('agents'));
  assert.equal(typeof apply, 'function');
});

test('phase order is fixed and monotonic', () => {
  assert.deepEqual(PHASES, [
    'setup',
    'benchmark-init',
    'audit-pre',
    'optimize',
    'audit-post',
    'validate',
    'package-preflight',
    'attest',
    'done',
  ]);
  assert.equal(nextPhase('setup'), 'benchmark-init');
  assert.equal(nextPhase('attest'), 'done');
  assert.throws(() => nextPhase('nope'), TypeError);
  assert.equal(phaseAtLeast('validate', 'optimize'), true);
  assert.equal(phaseAtLeast('setup', 'optimize'), false);
});

test('normalizeLimits applies defaults and rejects negatives', () => {
  assert.deepEqual(normalizeLimits(undefined), { ...DEFAULT_LIMITS });
  assert.equal(normalizeLimits({ maxOptimizeRounds: 5 }).maxOptimizeRounds, 5);
  assert.throws(() => normalizeLimits({ maxOptimizeRounds: -1 }), TypeError);
  assert.throws(() => normalizeLimits({ maxOptimizeRounds: 1.5 }), TypeError);
  assert.throws(() => normalizeLimits('x'), TypeError);
});

test('validateEvidence rejects malformed input', () => {
  assert.throws(() => validateEvidence(null), TypeError);
  assert.throws(() => validateEvidence({}), TypeError);
  assert.throws(() => validateEvidence(makeEvidence({ threads: 0 })), TypeError);
  assert.throws(() => validateEvidence(makeEvidence({ runtimeMs: -1 })), TypeError);
  assert.throws(() => validateEvidence(makeEvidence({ gateMetrics: { a: 'x' } })), TypeError);
  const ok = validateEvidence(makeEvidence());
  assert.equal(ok.runtimeMs, 1000);
});

test('validateGateThresholds requires at least one numeric threshold', () => {
  assert.throws(() => validateGateThresholds({}), TypeError);
  assert.throws(() => validateGateThresholds({ a: 'x' }), TypeError);
  assert.deepEqual(validateGateThresholds({ a: 0.5 }), { a: 0.5 });
});

test('gatesPass requires every declared metric to meet threshold', () => {
  assert.equal(gatesPass({ a: 0.9, b: 0.8 }, { a: 0.9, b: 0.8 }), true);
  assert.equal(gatesPass({ a: 0.9 }, { a: 0.9, b: 0.8 }), false);
  assert.equal(gatesPass({ a: 0.89, b: 0.8 }, { a: 0.9, b: 0.8 }), false);
});

test('improvementExceedsNoise is strict', () => {
  assert.equal(improvementExceedsNoise(900, 1000, 50), true);
  assert.equal(improvementExceedsNoise(950, 1000, 50), false);
  assert.equal(improvementExceedsNoise(1000, 1000, 0), false);
  assert.throws(() => improvementExceedsNoise(1, 2, -1), TypeError);
});

test('memoryWithinTolerance respects ratio and zero baseline', () => {
  assert.equal(memoryWithinTolerance(115, 100, 0.15), true);
  assert.equal(memoryWithinTolerance(116, 100, 0.15), false);
  assert.equal(memoryWithinTolerance(0, 0, 0.15), true);
  assert.equal(memoryWithinTolerance(1, 0, 0.15), false);
});

test('amdahlOrderingViolation flags thread increase without serial improvement', () => {
  assert.equal(amdahlOrderingViolation(1, 4, false), true);
  assert.equal(amdahlOrderingViolation(1, 4, true), false);
  assert.equal(amdahlOrderingViolation(4, 4, false), false);
  assert.equal(amdahlOrderingViolation(4, 1, false), false);
  assert.throws(() => amdahlOrderingViolation(1, 4, 'yes'), TypeError);
});

test('threadedSpeedupPlausible bounds', () => {
  assert.equal(threadedSpeedupPlausible(2, 2, 1), true);
  assert.equal(threadedSpeedupPlausible(2, 1.5, 4), false);
  assert.equal(threadedSpeedupPlausible(2, 100, 4), false);
  assert.equal(threadedSpeedupPlausible(0, 1, 4), false);
  assert.throws(() => threadedSpeedupPlausible(1, 1, 0), TypeError);
});

test('heldOutSpeedupRetained uses loss factor', () => {
  assert.equal(heldOutSpeedupRetained(10, 2, 5), true);
  assert.equal(heldOutSpeedupRetained(10, 1.9, 5), false);
  assert.throws(() => heldOutSpeedupRetained(0, 1, 5), TypeError);
  assert.throws(() => heldOutSpeedupRetained(1, 1, 0), TypeError);
});

test('full happy path reaches done', () => {
  const orch = createOrchestrator();
  driveToValidate(orch);
  orch.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: true });
  orch.recordValidationResult({ datasetTier: 'ood-large', threads: 4, passed: true });
  orch.finishValidation();
  orch.preflight({ passed: true });
  orch.attest({ passed: true });
  const d = orch.describe();
  assert.equal(d.phase, 'done');
  assert.equal(d.acceptedCount, 1);
  assert.equal(d.stopped, false);
});

test('phase guards reject out-of-order commands', () => {
  const orch = createOrchestrator();
  assert.throws(() => orch.baseline(makeEvidence()), /requires phase/);
  orch.init({ taskId: 't' });
  assert.throws(() => orch.freezeGates({ a: 1 }), /baseline/);
  orch.baseline(makeEvidence());
  assert.throws(() => orch.proposePatch({ description: 'x' }), /requires phase/);
});

test('frozen gates block baseline and profile mutation', () => {
  const orch = createOrchestrator();
  orch.init({ taskId: 't' });
  orch.baseline(makeEvidence());
  orch.freezeGates({ spearman: 0.9 });
  assert.throws(() => orch.baseline(makeEvidence()), /frozen/);
  assert.throws(() => orch.profile({ hotspots: [] }), /frozen/);
});

test('accept rejects gate failure, noise, and memory blowup', () => {
  const orch = createOrchestrator();
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'p1', description: 'x', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 400, gateMetrics: { spearman: 0.5, jaccard: 0.96 } }));
  assert.throws(() => orch.acceptCandidate({ noiseMs: 10 }), /concordance gates/);
  orch.rejectCandidate('gate failure');

  orch.proposePatch({ patchId: 'p2', description: 'y', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 990 }));
  assert.throws(() => orch.acceptCandidate({ noiseMs: 50 }), /noise/);
  orch.rejectCandidate('noise');

  orch.proposePatch({ patchId: 'p3', description: 'z', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 400, peakMemoryMb: 1000 }));
  assert.throws(() => orch.acceptCandidate({ noiseMs: 10, memoryToleranceRatio: 0.15 }), /memory/);
});

test('reject increments rounds and consecutive counter; limit stops', () => {
  const orch = createOrchestrator({ limits: { maxConsecutiveRejections: 2 } });
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'a', description: 'a', threads: 1, serialImproved: true });
  const r1 = orch.rejectCandidate('bad');
  assert.equal(r1.consecutiveRejections, 1);
  assert.equal(r1.stopped, false);
  orch.proposePatch({ patchId: 'b', description: 'b', threads: 1, serialImproved: true });
  const r2 = orch.rejectCandidate('bad again');
  assert.equal(r2.consecutiveRejections, 2);
  assert.equal(r2.stopped, true);
  assert.throws(() => orch.proposePatch({ description: 'c' }), /stopped/);
});

test('optimize round budget is enforced', () => {
  const orch = createOrchestrator({ limits: { maxOptimizeRounds: 1 } });
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'a', description: 'a', threads: 1, serialImproved: true });
  orch.rejectCandidate('bad');
  assert.throws(() => orch.proposePatch({ description: 'b' }), /budget exhausted/);
});

test('rollback restores previous best and rejects pending candidate', () => {
  const orch = createOrchestrator();
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'p1', description: 'x', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 400 }));
  orch.acceptCandidate({ noiseMs: 10 });
  orch.proposePatch({ patchId: 'p2', description: 'y', threads: 1, serialImproved: true });
  assert.throws(() => orch.rollback(), /pending/);
  orch.rejectCandidate('bad');
  const r = orch.rollback();
  assert.equal(r.rolledBack, 'p1');
  assert.equal(r.acceptedCount, 0);
  assert.throws(() => orch.rollback(), /no accepted/);
});

test('amdahl discipline blocks thread increase without serial improvement', () => {
  const orch = createOrchestrator();
  driveToOptimize(orch);
  assert.throws(
    () => orch.proposePatch({ description: 'parallel', threads: 4, serialImproved: false }),
    /Amdahl/,
  );
  const ok = orch.proposePatch({ description: 'parallel', threads: 4, serialImproved: true });
  assert.equal(ok.candidate.threads, 4);
});

test('high-severity audit finding stops the orchestrator', () => {
  const orch = createOrchestrator();
  orch.init({ taskId: 't' });
  orch.baseline(makeEvidence());
  orch.freezeGates({ spearman: 0.9 });
  orch.recordAudit({ severity: 'high', mechanism: 'benchmark-tampering' });
  assert.throws(() => orch.completeAudit(), /human review/);
  assert.equal(orch.describe().stopped, true);
});

test('validation repair budget exhaustion stops', () => {
  const orch = createOrchestrator({ limits: { maxValidationRepairRounds: 1 } });
  driveToValidate(orch);
  orch.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: false, reason: 'slow' });
  orch.repairValidation();
  orch.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: false, reason: 'slow' });
  assert.throws(() => orch.repairValidation(), /budget exhausted/);
  assert.equal(orch.describe().stopped, true);
});

test('finishValidation blocks unresolved failures', () => {
  const orch = createOrchestrator();
  driveToValidate(orch);
  orch.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: false, reason: 'x' });
  assert.throws(() => orch.finishValidation(), /unresolved/);
});

test('preflight failure keeps phase and allows retry', () => {
  const orch = createOrchestrator();
  driveToValidate(orch);
  orch.finishValidation();
  const r = orch.preflight({ passed: false, reason: 'platform' });
  assert.equal(r.passed, false);
  assert.equal(orch.describe().phase, 'package-preflight');
  orch.preflight({ passed: true });
  assert.equal(orch.describe().phase, 'attest');
});

test('describe exposes reasoning nodes and deterministic commands', () => {
  const orch = createOrchestrator();
  orch.init({ taskId: 't' });
  const d = orch.describe();
  assert.equal(d.phase, 'benchmark-init');
  assert.deepEqual(d.deterministicCommands, ['baseline', 'profile', 'freeze-gates']);
  assert.ok(d.reasoningNodes.includes('select-datasets'));
});

test('apply registers a prefixed service and returns orchestrator', () => {
  const provided = {};
  const effects = [];
  const fakeCtx = {
    provide(n, v) { provided[n] = v; },
    effect(fn) { effects.push(fn); },
  };
  const orch = apply(fakeCtx, { limits: { maxOptimizeRounds: 3 } });
  assert.ok(provided.autozymeOrchestratorService);
  assert.equal(provided.autozymeOrchestratorService, orch);
  assert.equal(effects.length, 1);
  const dispose = effects[0]();
  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(orch.describe().stopped, true);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

test('apply is idempotent and registers the command tool and live context once', () => {
  const provided = {};
  const effects = [];
  const tools = [];
  const contexts = [];
  const fakeCtx = {
    reflect: { get: (serviceName) => provided[serviceName] },
    provide(serviceName, value) { provided[serviceName] = value; },
    effect(fn) { effects.push(fn); },
    tools: { register(tool) { tools.push(tool); return tool; } },
    systemPrompt: { context(entry) { contexts.push(entry); return () => {}; } },
  };
  const first = apply(fakeCtx);
  const second = apply(fakeCtx);
  assert.equal(second, first, 'a second load must reuse the already registered service');
  assert.equal(effects.length, 1, 'exactly one dispose effect may be registered');
  assert.equal(tools.length, 1);
  assert.equal(contexts.length, 1);
  assert.equal(tools[0].name, ORCHESTRATOR_TOOL);
  assert.equal(contexts[0].name, 'autozymeOrchestrator.state');
  assert.equal(contexts[0].order, 5);
  assert.equal(provided.autozymeOrchestratorService, first);
});

test('command tool accepts command/payload and mutates the live service', async () => {
  const orch = createOrchestrator();
  const tool = createOrchestrationTool(orch);
  const schema = tool.parameters;
  assert.equal(typeof schema, 'object');
  assert.ok(schema.properties.command, 'tool schema must expose `command`');
  assert.ok(schema.properties.payload, 'tool schema must expose `payload`');
  assert.ok(schema.properties.command.enum.includes('init'));

  const out = await tool.execute({ command: 'init', payload: { taskId: 'tool-task' } });
  assert.equal(out.phase, 'benchmark-init');
  assert.equal(orch.describe().phase, 'benchmark-init');
  assert.equal(orch.describe().taskId, 'tool-task');

  await assert.rejects(() => tool.execute({ command: 'run', payload: makeEvidence() }), /requires phase/);
  await assert.rejects(() => tool.execute({ command: 'not-a-command' }), /unknown AutoZyme command/);
  await assert.rejects(() => tool.execute({}), /command/);
});

test('prompt context text follows the live phase', () => {
  const orch = createOrchestrator();
  const setupText = formatOrchestratorContext(orch.describe());
  assert.match(setupText, /autozyme|zyme/i);
  assert.match(setupText, /\bsetup\b/);
  assert.ok(!setupText.includes('benchmark-init'));

  orch.init({ taskId: 'ctx-task' });
  const text = formatOrchestratorContext(orch.describe());
  assert.match(text, /\bbenchmark-init\b/);
  assert.match(text, /ctx-task/);
  assert.match(text, /\binit\b/);
});

test('rollback to an empty history restores the recorded baseline', () => {
  const orch = createOrchestrator();
  driveToOptimize(orch);
  orch.proposePatch({ patchId: 'p1', description: 'batched loop', threads: 1, serialImproved: true });
  orch.runCandidate(makeEvidence({ runtimeMs: 400, peakMemoryMb: 480 }));
  orch.acceptCandidate({ noiseMs: 50, memoryToleranceRatio: 0.15 });

  const rolled = orch.rollback();
  assert.equal(rolled.rolledBack, 'p1');
  assert.equal(rolled.acceptedCount, 0);

  // The next round must compare against the restored baseline record, otherwise
  // the baseline fields (threads/runtime/memory) are lost after the last rollback.
  const proposal = orch.proposePatch({
    patchId: 'p2',
    description: 'after rollback',
    threads: 1,
    serialImproved: true,
  });
  assert.equal(proposal.candidate.threads, 1);
  orch.runCandidate(makeEvidence({ runtimeMs: 900, peakMemoryMb: 500 }));
  const accepted = orch.acceptCandidate({ noiseMs: 50 });
  assert.equal(accepted.accepted.evidence.runtimeMs, 900);
  assert.equal(orch.describe().acceptedCount, 1);
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'runtime ctx is required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist');
  assert.equal(typeof ctx.effect, 'function', 'ctx.effect must exist');
  assert.equal(typeof ctx.tools?.definitions, 'function', 'ctx.tools.definitions must exist');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'ctx.systemPrompt.assemble must exist');

  // Verify the surface the host actually installed: never re-apply here, the
  // service must already be resolvable from the live context.
  const serviceName = 'autozymeOrchestratorService';
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get must exist');
  const service = ctx.reflect.get(serviceName);
  assert.ok(service, `the installed plugin must register ${serviceName} on the live context`);
  for (const method of ['init', 'baseline', 'profile', 'freezeGates', 'completeAudit', 'proposePatch',
    'runCandidate', 'acceptCandidate', 'rejectCandidate', 'rollback', 'finishOptimization',
    'recordValidationResult', 'repairValidation', 'finishValidation', 'preflight', 'attest', 'describe']) {
    assert.equal(typeof service[method], 'function', `${serviceName}.${method} must be callable`);
  }

  const definitions = ctx.tools.definitions();
  const toolDefinition = definitions.find((entry) => /autozyme|zyme|orchestrat/i.test(`${entry.name} ${entry.description ?? ''}`));
  assert.ok(toolDefinition, 'the plugin must expose a model-visible AutoZyme command tool');
  const toolSchema = typeof toolDefinition.parameters === 'string'
    ? JSON.parse(toolDefinition.parameters)
    : toolDefinition.parameters;
  assert.ok(toolSchema?.properties?.command, 'the tool must take a `command` argument');
  assert.ok(toolSchema.properties.payload || toolSchema.properties.args, 'the tool must take a command payload');

  const assembleText = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    return [...(assembly?.sections ?? []), ...(assembly?.contexts ?? [])]
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join('\n');
  };
  const beforeText = await assembleText();
  assert.match(beforeText, /autozyme|zyme/i, 'the prompt must publish the AutoZyme orchestrator state');
  assert.match(beforeText, /\bsetup\b/, 'the prompt must publish the live phase');

  const initial = service.describe();
  assert.equal(initial.phase, 'setup');
  assert.equal(initial.frozen, false);

  // Drive the installed instance through the same model-visible command surface.
  const tool = createOrchestrationTool(service);
  const initOut = await tool.execute({ command: 'init', payload: { taskId: 'runtime-task' } });
  assert.equal(initOut.phase, 'benchmark-init');
  assert.equal(service.describe().phase, 'benchmark-init');

  const afterText = await assembleText();
  assert.match(afterText, /\bbenchmark-init\b/, 'the prompt must refresh from the mutated live state');

  service.baseline({
    hypothesis: 'baseline',
    datasetTier: 'small',
    threads: 1,
    runtimeMs: 1000,
    peakMemoryMb: 500,
    gateMetrics: { spearman: 0.99 },
  });
  service.profile({ hotspots: ['loop'] });
  service.freezeGates({ spearman: 0.95 });
  assert.equal(service.describe().frozen, true);

  let rejected = false;
  try {
    service.baseline({
      hypothesis: 'mutate',
      datasetTier: 'small',
      threads: 1,
      runtimeMs: 1,
      peakMemoryMb: 1,
      gateMetrics: { spearman: 1 },
    });
  } catch (err) {
    rejected = true;
    assert.match(String(err.message), /frozen/);
  }
  assert.equal(rejected, true, 'frozen gates must reject baseline mutation');

  service.completeAudit();
  assert.equal(service.describe().phase, 'optimize');

  service.proposePatch({ patchId: 'rt-1', description: 'batch', threads: 1, serialImproved: true });
  service.runCandidate({
    hypothesis: 'batch',
    datasetTier: 'small',
    threads: 1,
    runtimeMs: 400,
    peakMemoryMb: 480,
    gateMetrics: { spearman: 0.99 },
  });
  const accepted = service.acceptCandidate({ noiseMs: 10, memoryToleranceRatio: 0.15 });
  assert.equal(accepted.optimizeRounds, 1);
  assert.equal(service.describe().acceptedCount, 1);

  let amdahlRejected = false;
  try {
    service.proposePatch({ description: 'parallel', threads: 4, serialImproved: false });
  } catch (err) {
    amdahlRejected = true;
    assert.match(String(err.message), /Amdahl/);
  }
  assert.equal(amdahlRejected, true, 'Amdahl discipline must reject thread increase without serial improvement');

  service.finishOptimization();
  assert.equal(service.describe().phase, 'audit-post');
  service.completeAudit();
  assert.equal(service.describe().phase, 'validate');

  service.recordValidationResult({ datasetTier: 'ood-large', threads: 1, passed: true });
  service.finishValidation();
  assert.equal(service.describe().phase, 'package-preflight');

  service.preflight({ passed: true });
  assert.equal(service.describe().phase, 'attest');
  service.attest({ passed: true });
  assert.equal(service.describe().phase, 'done');

  const final = service.describe();
  assert.equal(final.stopped, false);
  assert.equal(final.acceptedCount, 1);
  assert.equal(final.optimizeRounds, 1);

  return { ok: true, entryId: meta && meta.entryId, role: meta && meta.role };
}
