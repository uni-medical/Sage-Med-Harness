// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  name,
  inject,
  SERVICE_KEY,
  normalizeConfig,
  buildTaskContext,
  detectRisks,
  profileTask,
  memoryEligible,
  scoreMemory,
  retrieveMemories,
  normalizeVerdict,
  isAccepted,
  shouldStop,
  buildPlanRequest,
  outcomeClass,
  permissibleMemoryTypes,
  applyLifecycle,
  reflect,
  createOrchestrator,
} from './index.mjs';

const CTX = {
  taskFamily: 'predictive_modeling',
  datasetSignature: 'mimic-iv-demo',
  schemaTags: ['patient_id', 'admission_time', 'target_outcome'],
  riskTags: ['target_leakage'],
};

const MEMORIES = [
  {
    id: 'saf-leak',
    type: 'safeguard',
    routingCategory: 'preprocessing',
    applicabilityScope: 'task',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: ['target_leakage'],
    confidence: 0.9,
  },
  {
    id: 'saf-leak-old',
    type: 'safeguard',
    routingCategory: 'preprocessing',
    applicabilityScope: 'task',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: ['target_leakage'],
    confidence: 0.4,
  },
  {
    id: 'saf-other',
    type: 'safeguard',
    routingCategory: 'cohort',
    applicabilityScope: 'task',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: ['target_leakage'],
    confidence: 0.5,
  },
  {
    id: 'wf-1',
    type: 'workflow',
    routingCategory: 'pipeline',
    applicabilityScope: 'task',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: [],
    confidence: 0.7,
  },
  {
    id: 'anchor-1',
    type: 'dataset_anchor',
    routingCategory: 'schema',
    applicabilityScope: 'dataset',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: [],
    confidence: 0.8,
  },
  {
    id: 'anchor-wrong-dataset',
    type: 'dataset_anchor',
    routingCategory: 'schema',
    applicabilityScope: 'dataset',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'tjh',
    schemaTags: ['patient_id'],
    riskTags: [],
    confidence: 1,
  },
  {
    id: 'code-1',
    type: 'code_snippet',
    routingCategory: 'feature',
    applicabilityScope: 'operation',
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['admission_time'],
    riskTags: [],
    confidence: 0.6,
  },
  {
    id: 'wf-other-family',
    type: 'workflow',
    routingCategory: 'pipeline',
    applicabilityScope: 'task',
    taskFamily: 'phenotyping',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id'],
    riskTags: [],
    confidence: 1,
  },
];

test('plugin exports name, inject and apply', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

test('normalizeConfig applies defaults and clamps threshold', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.maxAttempts, 3);
  assert.equal(cfg.successThreshold, 0.8);
  assert.equal(cfg.retrievalBudget, 6);
  assert.equal(cfg.perTypeBudget, 2);
  const clamped = normalizeConfig({ successThreshold: 5, maxAttempts: 0, retrievalBudget: -1 });
  assert.equal(clamped.successThreshold, 1);
  assert.equal(clamped.maxAttempts, 3);
  assert.equal(clamped.retrievalBudget, 6);
});

test('normalizeConfig normalizes weights to sum one', () => {
  const cfg = normalizeConfig({ weights: { task: 2, dataset: 2, schema: 2, risk: 2, conf: 2 } });
  const sum = Object.values(cfg.weights).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(Math.abs(cfg.weights.task - 0.2) < 1e-9);
});

test('buildTaskContext rejects missing taskFamily', () => {
  assert.throws(() => buildTaskContext({}), TypeError);
  assert.throws(() => buildTaskContext(null), TypeError);
});

test('buildTaskContext keeps only string tags', () => {
  const ctx = buildTaskContext({ taskFamily: 'x', schemaTags: ['a', 3, null, 'b'], riskTags: 'nope' });
  assert.deepEqual(ctx.schemaTags, ['a', 'b']);
  assert.deepEqual(ctx.riskTags, []);
  assert.equal(ctx.datasetSignature, null);
});

test('detectRisks derives leakage and split risks from schema tags', () => {
  const risks = detectRisks({ schemaTags: ['patient_id', 'admission_time', 'target_outcome'], riskTags: [] });
  const tags = risks.map((r) => r.tag).sort();
  assert.deepEqual(tags, ['patient_level_split', 'target_leakage']);
  assert.ok(risks.every((r) => r.source === 'derived'));
});

test('detectRisks does not duplicate declared risks', () => {
  const risks = detectRisks({ schemaTags: ['admission_time', 'target_outcome'], riskTags: ['target_leakage'] });
  const leakage = risks.filter((r) => r.tag === 'target_leakage');
  assert.equal(leakage.length, 1);
  assert.equal(leakage[0].source, 'declared');
});

test('profileTask merges derived risks into riskTags', () => {
  const profile = profileTask({ taskFamily: 'predictive_modeling', schemaTags: ['patient_id', 'admission_time', 'target_outcome'] });
  assert.equal(profile.taskFamily, 'predictive_modeling');
  assert.ok(profile.riskTags.includes('target_leakage'));
  assert.ok(profile.riskTags.includes('patient_level_split'));
});

test('memoryEligible enforces per-type gates', () => {
  const ctx = buildTaskContext(CTX);
  assert.equal(memoryEligible(MEMORIES[0], ctx), true);
  assert.equal(memoryEligible(MEMORIES[5], ctx), false);
  assert.equal(memoryEligible(MEMORIES[7], ctx), false);
  assert.equal(memoryEligible({ type: 'unknown' }, ctx), false);
  assert.equal(memoryEligible(null, ctx), false);
});

test('scoreMemory is bounded and prefers higher confidence', () => {
  const ctx = buildTaskContext(CTX);
  const high = scoreMemory(MEMORIES[0], ctx, undefined);
  const low = scoreMemory(MEMORIES[1], ctx, undefined);
  assert.ok(high > low);
  assert.ok(high <= 1 && high >= 0);
  assert.ok(low <= 1 && low >= 0);
});

test('retrieveMemories resolves conflicts and respects budgets', () => {
  const ctx = buildTaskContext(CTX);
  const selected = retrieveMemories(MEMORIES, ctx, { retrievalBudget: 6, perTypeBudget: 2 });
  const ids = selected.map((s) => s.id);
  assert.ok(ids.includes('saf-leak'));
  assert.ok(!ids.includes('saf-leak-old'));
  assert.ok(ids.includes('saf-other'));
  assert.ok(ids.includes('wf-1'));
  assert.ok(ids.includes('anchor-1'));
  assert.ok(!ids.includes('anchor-wrong-dataset'));
  assert.ok(!ids.includes('wf-other-family'));
  assert.ok(selected.length <= 6);
});

test('retrieveMemories honors per-type budget', () => {
  const ctx = buildTaskContext(CTX);
  const selected = retrieveMemories(MEMORIES, ctx, { retrievalBudget: 6, perTypeBudget: 1 });
  const counts = {};
  for (const s of selected) counts[s.type] = (counts[s.type] ?? 0) + 1;
  for (const type of Object.keys(counts)) assert.ok(counts[type] <= 1);
});

test('retrieveMemories rejects non-array input', () => {
  assert.throws(() => retrieveMemories(null, buildTaskContext(CTX)), TypeError);
});

test('normalizeVerdict rejects unknown status', () => {
  assert.throws(() => normalizeVerdict({ status: 'maybe' }), TypeError);
  assert.throws(() => normalizeVerdict(null), TypeError);
});

test('isAccepted requires success status and threshold', () => {
  assert.equal(isAccepted({ status: 'success', score: 0.9 }, 0.8), true);
  assert.equal(isAccepted({ status: 'success', score: 0.5 }, 0.8), false);
  assert.equal(isAccepted({ status: 'needs_retry', score: 0.95 }, 0.8), false);
});

test('shouldStop covers stop, accepted and budget exhaustion', () => {
  assert.deepEqual(shouldStop({ status: 'stop', score: 0 }, 0, {}), { stop: true, reason: 'evaluator-stop' });
  assert.deepEqual(shouldStop({ status: 'success', score: 0.9 }, 0, {}), { stop: true, reason: 'accepted' });
  assert.deepEqual(shouldStop({ status: 'needs_retry', score: 0.1 }, 2, { maxAttempts: 3 }), {
    stop: true,
    reason: 'attempt-budget-exhausted',
  });
  assert.deepEqual(shouldStop({ status: 'needs_retry', score: 0.1 }, 0, { maxAttempts: 3 }), {
    stop: false,
    reason: 'retry',
  });
});

test('buildPlanRequest promotes safeguards to constraints', () => {
  const ctx = buildTaskContext(CTX);
  const retrieved = retrieveMemories(MEMORIES, ctx, {});
  const req = buildPlanRequest({
    task: { id: 't1' },
    context: ctx,
    retrieved,
    previousFeedback: { status: 'needs_retry', score: 0.2, repairInstructions: ['train-only scaling'] },
    attemptIndex: 1,
  });
  assert.equal(req.attemptIndex, 1);
  assert.ok(req.constraints.includes('saf-leak'));
  assert.deepEqual(req.previousFeedback.repairInstructions, ['train-only scaling']);
});

test('buildPlanRequest rejects missing task', () => {
  assert.throws(() => buildPlanRequest({ context: buildTaskContext(CTX) }), TypeError);
});

test('permissibleMemoryTypes follows outcome-aware writeback rule', () => {
  assert.deepEqual(permissibleMemoryTypes('success'), ['workflow', 'dataset_anchor', 'code_snippet']);
  assert.deepEqual(permissibleMemoryTypes('failed'), ['safeguard']);
  assert.deepEqual(permissibleMemoryTypes('recovered', true), ['safeguard', 'workflow', 'code_snippet']);
  assert.deepEqual(permissibleMemoryTypes('recovered', false), ['safeguard', 'workflow', 'code_snippet']);
  assert.throws(() => permissibleMemoryTypes('unknown'), TypeError);
});

test('outcomeClass maps verdicts', () => {
  assert.equal(outcomeClass({ status: 'success', score: 0.9 }), 'success');
  assert.equal(outcomeClass({ status: 'success', score: 0.9 }, true), 'recovered');
  assert.equal(outcomeClass({ status: 'needs_retry', score: 0.1 }), 'failed');
  assert.equal(outcomeClass({ status: 'stop', score: 0.1 }), 'failed');
});

test('applyLifecycle retires and adjusts confidence', () => {
  const result = applyLifecycle(MEMORIES, [
    { id: 'saf-leak-old', action: 'retire' },
    { id: 'saf-leak', action: 'strengthen' },
    { id: 'wf-1', action: 'weaken' },
  ]);
  const ids = result.map((m) => m.id);
  assert.ok(!ids.includes('saf-leak-old'));
  const strengthened = result.find((m) => m.id === 'saf-leak');
  assert.ok(Math.abs(strengthened.confidence - 1) < 1e-9);
  const weakened = result.find((m) => m.id === 'wf-1');
  assert.ok(Math.abs(weakened.confidence - 0.6) < 1e-9);
});

test('reflect filters new memories by outcome class', () => {
  const out = reflect({
    trajectory: [{}, {}],
    terminalVerdict: { status: 'needs_retry', score: 0.1 },
    recovered: false,
    newMemories: [
      { id: 'n1', type: 'safeguard' },
      { id: 'n2', type: 'workflow' },
    ],
    updates: [{ id: 'saf-leak', action: 'strengthen' }],
  });
  assert.equal(out.outcome, 'failed');
  assert.deepEqual(out.accepted.map((m) => m.id), ['n1']);
  assert.deepEqual(out.rejected.map((m) => m.id), ['n2']);
  assert.equal(out.trajectoryLength, 2);
});

test('orchestrator stops after maxAttempts retries', () => {
  const orch = createOrchestrator({ maxAttempts: 2 });
  const first = orch.recordAttempt({ plan: 'p1', verdict: { status: 'needs_retry', score: 0.2 } });
  assert.equal(first.stop, false);
  const second = orch.recordAttempt({ plan: 'p2', verdict: { status: 'needs_retry', score: 0.3 } });
  assert.equal(second.stop, true);
  assert.equal(second.reason, 'attempt-budget-exhausted');
  assert.equal(orch.state.attempts.length, 2);
  assert.equal(orch.state.terminalVerdict.status, 'needs_retry');
});

test('orchestrator stops on accepted verdict', () => {
  const orch = createOrchestrator({});
  const decision = orch.recordAttempt({ plan: 'p1', verdict: { status: 'success', score: 0.85 } });
  assert.equal(decision.stop, true);
  assert.equal(decision.reason, 'accepted');
  assert.equal(orch.state.stopReason, 'accepted');
});

test('apply registers the orchestration service under a prefixed key', () => {
  const provided = new Map();
  const ctx = { provide: (key, value) => provided.set(key, value) };
  const orch = apply(ctx, { maxAttempts: 2 });
  assert.ok(provided.has(SERVICE_KEY));
  assert.equal(provided.get(SERVICE_KEY), orch);
  assert.equal(orch.config.maxAttempts, 2);
});

test('apply rejects a missing context', () => {
  assert.throws(() => apply(null, {}), TypeError);
});

function findLiveService(ctx) {
  const candidates = [];
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      candidates.push(ctx.reflect.get(SERVICE_KEY, false));
    } catch {
      // Fall through to the remaining discovery paths.
    }
    const props = ctx.reflect.props;
    if (props && typeof props === 'object') {
      const entries = props instanceof Map ? props.entries() : Object.entries(props);
      for (const [key, value] of entries) {
        if (/^healthflow/i.test(String(key))) candidates.push(value);
      }
    }
  }
  candidates.push(ctx[SERVICE_KEY]);
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue;
    seen.add(candidate);
    if (typeof candidate.profileTask === 'function' && typeof candidate.retrieve === 'function') {
      return candidate;
    }
  }
  return null;
}

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH plugin context');

  const service = findLiveService(ctx);
  assert.ok(service, 'the applied plugin must register a discoverable healthflow service');
  for (const method of ['profileTask', 'retrieve', 'planRequest', 'recordAttempt', 'reflect', 'applyLifecycle', 'createOrchestrator']) {
    assert.equal(typeof service[method], 'function', 'service must expose ' + method);
  }
  assert.equal(typeof service.config, 'object', 'service config must be inspectable');
  assert.equal(service.config.maxAttempts, 3);
  assert.equal(service.config.successThreshold, 0.8);
  assert.equal(service.config.retrievalBudget, 6);
  assert.equal(service.config.perTypeBudget, 2);

  const profile = service.profileTask({
    taskFamily: 'predictive_modeling',
    datasetSignature: 'mimic-iv-demo',
    schemaTags: ['patient_id', 'admission_time', 'target_outcome'],
    riskTags: [],
  });
  assert.ok(profile.riskTags.includes('target_leakage'), 'derived leakage risk must appear in the real profile');
  assert.ok(profile.riskTags.includes('patient_level_split'), 'derived split risk must appear in the real profile');

  const retrieved = service.retrieve(MEMORIES, profile);
  const ids = retrieved.map((item) => item.id);
  assert.equal(retrieved.length, 5, 'default retrieval must fill every eligible type slot in this pool');
  assert.ok(ids.includes('saf-leak'));
  assert.ok(ids.includes('saf-other'));
  assert.ok(ids.includes('wf-1'));
  assert.ok(ids.includes('anchor-1'));
  assert.ok(ids.includes('code-1'));
  assert.ok(!ids.includes('saf-leak-old'), 'conflict resolution must pick the higher-confidence safeguard');
  assert.ok(!ids.includes('anchor-wrong-dataset'), 'dataset anchors must require exact dataset match');
  assert.ok(!ids.includes('wf-other-family'), 'workflow memories must match the task family');
  const typeCounts = {};
  for (const item of retrieved) typeCounts[item.type] = (typeCounts[item.type] ?? 0) + 1;
  for (const type of Object.keys(typeCounts)) {
    assert.ok(typeCounts[type] <= 2, 'per-type budget must be enforced on the real service');
  }

  const tight = service.createOrchestrator({ retrievalBudget: 3, perTypeBudget: 2 });
  assert.deepEqual(tight.retrieve(MEMORIES, profile).map((item) => item.id), ['saf-leak', 'saf-other', 'anchor-1']);
  const narrow = service.createOrchestrator({ retrievalBudget: 4, perTypeBudget: 1 });
  assert.deepEqual(narrow.retrieve(MEMORIES, profile).map((item) => item.id), ['saf-leak', 'anchor-1', 'wf-1', 'code-1']);

  const planRequest = service.planRequest({
    task: { id: 'runtime-task' },
    context: profile,
    retrieved,
    previousFeedback: { status: 'needs_retry', score: 0.4, repairInstructions: ['fit imputer on train only'] },
    attemptIndex: 1,
  });
  assert.equal(planRequest.attemptIndex, 1);
  assert.deepEqual(planRequest.constraints, ['saf-leak', 'saf-other']);
  assert.deepEqual(planRequest.previousFeedback.repairInstructions, ['fit imputer on train only']);

  const loop = service.createOrchestrator({ maxAttempts: 2, successThreshold: 0.8 });
  const first = loop.recordAttempt({ plan: 'p1', verdict: { status: 'needs_retry', score: 0.2 } });
  assert.equal(first.stop, false, 'first retryable verdict must not stop the loop');
  const second = loop.recordAttempt({ plan: 'p2', verdict: { status: 'needs_retry', score: 0.3 } });
  assert.equal(second.stop, true, 'attempt budget must terminate the loop');
  assert.equal(second.reason, 'attempt-budget-exhausted');
  assert.equal(loop.state.attempts.length, 2, 'both attempts must be retained');
  assert.equal(loop.state.terminalVerdict.status, 'needs_retry');

  const reflection = service.reflect({
    trajectory: [{ attempt: 0 }, { attempt: 1 }],
    terminalVerdict: loop.state.terminalVerdict,
    recovered: false,
    newMemories: [
      { id: 'rt-saf', type: 'safeguard' },
      { id: 'rt-wf', type: 'workflow' },
    ],
    updates: [{ id: 'saf-leak', action: 'strengthen' }],
  });
  assert.equal(reflection.outcome, 'failed');
  assert.deepEqual(reflection.accepted.map((memory) => memory.id), ['rt-saf']);
  assert.deepEqual(reflection.rejected.map((memory) => memory.id), ['rt-wf']);
  assert.equal(reflection.trajectoryLength, 2);

  const recoveredReflection = service.reflect({
    trajectory: [{ attempt: 0 }],
    terminalVerdict: { status: 'success', score: 0.9 },
    recovered: true,
    newMemories: [
      { id: 'rec-saf', type: 'safeguard' },
      { id: 'rec-wf', type: 'workflow' },
      { id: 'rec-code', type: 'code_snippet' },
      { id: 'rec-anchor', type: 'dataset_anchor' },
    ],
    updates: [],
  });
  assert.equal(recoveredReflection.outcome, 'recovered');
  assert.deepEqual(recoveredReflection.accepted.map((memory) => memory.id), ['rec-saf', 'rec-wf', 'rec-code']);
  assert.deepEqual(recoveredReflection.rejected.map((memory) => memory.id), ['rec-anchor']);

  const kept = service.applyLifecycle(MEMORIES, [
    { id: 'saf-leak-old', action: 'retire' },
    { id: 'saf-leak', action: 'strengthen' },
    { id: 'wf-1', action: 'weaken' },
  ]);
  const keptIds = kept.map((memory) => memory.id);
  assert.ok(!keptIds.includes('saf-leak-old'), 'retirement must remove the memory');
  assert.ok(Math.abs(kept.find((memory) => memory.id === 'saf-leak').confidence - 1) < 1e-9);
  assert.ok(Math.abs(kept.find((memory) => memory.id === 'wf-1').confidence - 0.6) < 1e-9);

  let rejected = false;
  try {
    loop.recordAttempt({ plan: 'bad', verdict: { status: 'unknown' } });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.equal(rejected, true, 'invalid verdict must be rejected by the real service');
  assert.equal(loop.state.attempts.length, 2, 'invalid verdict must not corrupt the retained trace');

  let missingTaskRejected = false;
  try {
    service.planRequest({ context: profile });
  } catch (err) {
    missingTaskRejected = err instanceof TypeError;
  }
  assert.equal(missingTaskRejected, true, 'missing task must be rejected');

  const toolsService = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('tools', false) : ctx.tools;
  assert.ok(toolsService && typeof toolsService.definitions === 'function', 'host tools service must be discoverable');
  const healthflowTools = toolsService.definitions().filter((definition) => /healthflow/i.test(definition.name ?? ''));
  assert.equal(healthflowTools.length, 1, 'exactly one model-visible healthflow tool must be registered');
  const tool = healthflowTools[0];
  assert.equal(tool.name, 'healthflow_orchestrate');
  assert.equal(typeof tool.execute, 'function');
  assert.ok(tool.parameters && tool.parameters.type === 'object');
  assert.ok(tool.output && tool.output.schema, 'tool must declare an output schema');

  const toolValue = await tool.execute({
    task: {
      taskFamily: 'predictive_modeling',
      datasetSignature: 'mimic-iv-demo',
      schemaTags: ['patient_id', 'admission_time', 'target_outcome'],
      riskTags: [],
      failureModes: ['leakage'],
    },
    memories: MEMORIES,
    previousFeedback: {
      status: 'needs_retry',
      score: 0.4,
      failureType: 'leakage',
      repairInstructions: ['fit imputer on train only'],
    },
    attemptIndex: 1,
  });
  const toolText = JSON.stringify(toolValue);
  assert.match(toolText, /saf-leak/);
  assert.match(toolText, /target_leakage/);
  assert.match(toolText, /patient_level_split/);
  assert.match(toolText, /fit imputer on train only/);
  assert.ok(!toolText.includes('saf-leak-old'), 'tool output must not leak ineligible memory ids');
  assert.ok(!toolText.includes('anchor-wrong-dataset'), 'tool output must not leak dataset-mismatched ids');
  assert.ok(!toolText.includes('wf-other-family'), 'tool output must not leak task-mismatched ids');

  if (meta && meta.entryId) {
    assert.equal(typeof meta.entryId, 'string');
  }
  return { ok: true, service: SERVICE_KEY, tool: tool.name, attempts: loop.state.attempts.length };
}
