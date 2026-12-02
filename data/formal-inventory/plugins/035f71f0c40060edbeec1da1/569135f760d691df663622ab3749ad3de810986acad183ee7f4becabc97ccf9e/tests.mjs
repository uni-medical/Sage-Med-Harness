// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import plugin, {
  OrchestrationError,
  apply,
  checkStepOutputs,
  createOrchestrationTool,
  createRunState,
  createService,
  currentStep,
  nextAction,
  normalizePlan,
  PROMPT_SECTION,
  SERVICE_KEY,
  TOOL_NAME,
} from './index.mjs';

function twoStepPlan() {
  return {
    goal: 'measure alignment quality for the chosen panel',
    steps: [
      {
        id: 'align',
        description: 'align reads to the reference panel',
        tools: ['samtools'],
        inputs: ['reads.fastq'],
        expectedOutputs: ['align.out.bai', 'align.out.bam'],
      },
      {
        id: 'pairs',
        description: 'summarise alignment pairs',
        tools: ['samtools'],
        inputs: ['align.out.bam'],
        expectedOutputs: ['pairs.tsv'],
      },
    ],
  };
}

function completeOutputs(step) {
  return step.expectedOutputs.map((path) => ({ path, size: 128 }));
}

/* ------------------------------------------------------------------ */
/* pure plan normalisation                                             */
/* ------------------------------------------------------------------ */

test('normalizePlan keeps the plan semantics and fills missing ids', () => {
  const plan = normalizePlan(twoStepPlan());
  assert.equal(plan.goal, 'measure alignment quality for the chosen panel');
  assert.deepEqual(plan.steps.map((step) => step.id), ['align', 'pairs']);
  assert.deepEqual(plan.steps[0].expectedOutputs, ['align.out.bai', 'align.out.bam']);
  assert.deepEqual(plan.steps[1].inputs, ['align.out.bam']);
});

test('normalizePlan defaults ids to step positions', () => {
  const plan = normalizePlan({
    goal: 'g',
    steps: [{ description: 'only step', tools: ['t'], expectedOutputs: ['out.txt'] }],
  });
  assert.equal(plan.steps[0].id, 'step-1');
});

test('normalizePlan rejects empty goals, empty steps and duplicate ids', () => {
  assert.throws(() => normalizePlan({ goal: '', steps: [] }), (error) => error.code === 'INVALID_PLAN');
  assert.throws(() => normalizePlan({ goal: 'g', steps: [] }), (error) => error.code === 'INVALID_PLAN');
  assert.throws(
    () => normalizePlan({
      goal: 'g',
      steps: [
        { id: 'same', description: 'a', tools: ['t'], expectedOutputs: ['a.txt'] },
        { id: 'same', description: 'b', tools: ['t'], expectedOutputs: ['b.txt'] },
      ],
    }),
    (error) => error.code === 'INVALID_PLAN' && /duplicate/.test(error.message),
  );
  assert.throws(
    () => normalizePlan({ goal: 'g', steps: [{ description: 'a', tools: [], expectedOutputs: ['a.txt'] }] }),
    (error) => error.code === 'INVALID_PLAN',
  );
});

/* ------------------------------------------------------------------ */
/* deterministic output checking                                       */
/* ------------------------------------------------------------------ */

test('checkStepOutputs reports empty and missing planned outputs', () => {
  const step = normalizePlan(twoStepPlan()).steps[0];
  assert.deepEqual(checkStepOutputs(step, completeOutputs(step)), { ok: true, problems: [] });

  const empty = checkStepOutputs(step, [
    { path: 'align.out.bai', size: 0 },
    { path: 'align.out.bam', size: 64 },
  ]);
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.problems, [{ code: 'EMPTY_OUTPUT', path: 'align.out.bai' }]);

  const missing = checkStepOutputs(step, [{ path: 'align.out.bai', size: 12 }]);
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.problems, [{ code: 'MISSING_OUTPUT', path: 'align.out.bam' }]);
});

/* ------------------------------------------------------------------ */
/* bounded Task -> Debug -> Check machine                              */
/* ------------------------------------------------------------------ */

test('nextAction advances, retries and terminates deterministically', () => {
  assert.deepEqual(nextAction({ phase: 'task', debugAttempts: 0 }, { success: true }), { action: 'debug', debugAttempts: 0 });
  assert.deepEqual(nextAction({ phase: 'debug', debugAttempts: 0 }, { success: true }), { action: 'check', debugAttempts: 0 });
  assert.deepEqual(
    nextAction({ phase: 'check', debugAttempts: 0 }, { success: true, checkOk: true }),
    { action: 'advance', debugAttempts: 0 },
  );
  assert.deepEqual(
    nextAction({ phase: 'check', debugAttempts: 0 }, { success: true, checkOk: false }),
    { action: 'debug', debugAttempts: 1 },
  );
  assert.equal(
    nextAction({ phase: 'debug', debugAttempts: 5 }, { success: false }, { maxDebugAttempts: 5 }).action,
    'fail',
  );
});

test('advance walks both steps and completes the run', () => {
  let state = createRunState(twoStepPlan(), { runId: 'r1' });
  assert.equal(state.phase, 'task');
  state = advanceStep(state, { success: true });
  assert.equal(state.phase, 'debug');
  state = advanceStep(state, { success: true });
  assert.equal(state.phase, 'check');
  state = advanceStep(state, { success: true, checkOk: true });
  assert.equal(state.stepIndex, 1);
  assert.equal(state.phase, 'task');
  assert.equal(currentStep(state).id, 'pairs');
  state = advanceStep(state, { success: true });
  state = advanceStep(state, { success: true });
  state = advanceStep(state, { success: true, checkOk: true });
  assert.equal(state.status, 'completed');
  assert.equal(state.events.length, 6);
  assert.deepEqual(state.events.map((event) => event.action), ['debug', 'check', 'advance', 'debug', 'check', 'advance']);
  assert.equal(currentStep(state), null);
});

function advanceStep(state, outcome) {
  const step = currentStep(state);
  return applyOutcomePure(state, outcome, step);
}

/** Local mirror of the service transition, used to keep the pure tests independent. */
function applyOutcomePure(state, outcome) {
  const decision = nextAction(
    { phase: state.phase, debugAttempts: state.debugAttempts },
    outcome,
    { maxDebugAttempts: state.maxDebugAttempts },
  );
  const events = state.events.concat([{ phase: state.phase, action: decision.action }]);
  if (decision.action === 'fail') return { ...state, status: 'failed', failure: { reason: decision.reason }, events };
  if (decision.action === 'advance') {
    const nextIndex = state.stepIndex + 1;
    if (nextIndex >= state.steps.length) {
      return { ...state, status: 'completed', stepIndex: nextIndex, phase: 'done', debugAttempts: 0, events };
    }
    return { ...state, stepIndex: nextIndex, phase: 'task', debugAttempts: 0, events };
  }
  return { ...state, phase: decision.action, debugAttempts: decision.debugAttempts, events };
}

/* ------------------------------------------------------------------ */
/* service + tool (host-independent contracts)                         */
/* ------------------------------------------------------------------ */

test('service rejects unknown runs and invalid plans without mutating state', () => {
  const service = createService();
  assert.throws(() => service.start({ goal: '', steps: [] }), (error) => error.code === 'INVALID_PLAN');
  assert.throws(() => service.step('missing-run', { success: true }), (error) => error.code === 'UNKNOWN_RUN');
  assert.equal(service.list().length, 0);

  const state = service.start(twoStepPlan(), { agentId: 'agent-a' });
  assert.equal(state.runId, service.resolveRunId(undefined, 'agent-a'));
  assert.equal(service.list().length, 1);
  assert.throws(() => service.checkOutputs('nope', []), (error) => error.code === 'UNKNOWN_RUN');
  assert.equal(service.list().length, 1);
});

test('service exhausts the debug budget and reports the failure reason', () => {
  const service = createService();
  const started = service.start(twoStepPlan());
  assert.equal(service.maxDebugAttempts, 5);
  let state = started;
  let failures = 0;
  while (state.status === 'running') {
    state = service.step(started.runId, { success: false });
    failures += 1;
    assert.ok(failures <= 10, 'debug budget must terminate the run');
  }
  assert.equal(state.status, 'failed');
  assert.match(state.failure.reason, /DEBUG|EXHAUST|ATTEMPT/i);
  assert.equal(failures, service.maxDebugAttempts + 1);
  assert.equal(state.events.length, failures);
  assert.throws(() => service.step(started.runId, { success: true }), (error) => error.code === 'RUN_FINISHED');
  assert.equal(state.events.length, failures);
});

test('tool creates a run, surfaces check problems and advances the plan', async () => {
  const service = createService();
  const tool = createOrchestrationTool(service);
  const exec = { agent: { id: 'agent-tool' } };

  const planned = await tool.execute({ plan: twoStepPlan() }, exec);
  assert.equal(planned.runId, service.list()[0].runId);
  assert.equal(planned.phase, 'task');
  assert.equal(planned.stepId, 'align');

  const taskOk = await tool.execute({ outcome: { success: true } }, exec);
  assert.equal(taskOk.phase, 'debug');
  const debugOk = await tool.execute({ outcome: { success: true } }, exec);
  assert.equal(debugOk.phase, 'check');
  const firstIssues = await tool.execute({
    outcome: { success: true, checkOk: true },
    observed: [{ path: 'align.out.bai', size: 0 }, { path: 'align.out.bam', size: 32 }],
  }, exec);
  assert.deepEqual(firstIssues.problems.map((problem) => problem.code), ['EMPTY_OUTPUT']);
  assert.match(firstIssues.problems[0].path, /align\.out\.bai/);
  assert.match(firstIssues.repairInstructions[0], /non-empty/);
  assert.equal(firstIssues.phase, 'debug');
  assert.equal(firstIssues.debugAttempts, 1);

  const outcomes = [
    { success: true },
    { success: true, checkOk: true },
    { success: true },
    { success: true },
    { success: true, checkOk: true },
  ];
  const observations = [
    undefined,
    [{ path: 'align.out.bai', size: 10 }, { path: 'align.out.bam', size: 20 }],
    undefined,
    undefined,
    [{ path: 'pairs.tsv', size: 5 }],
  ];
  let last = firstIssues;
  for (let index = 0; index < outcomes.length; index += 1) {
    const args = { outcome: outcomes[index], runId: planned.runId };
    if (observations[index]) args.observed = observations[index];
    last = await tool.execute(args, exec);
  }
  assert.equal(last.status, 'completed');
  assert.equal(last.action, 'advance');
  assert.deepEqual(
    service.get(planned.runId).events.map((event) => event.action),
    ['debug', 'check', 'debug', 'check', 'advance', 'debug', 'check', 'advance'],
  );
  assert.equal(service.list().length, 1);

  const rejected = await tool.execute({ plan: { goal: '', steps: [] } }, exec).then(
    () => null,
    (error) => error,
  );
  assert.ok(rejected instanceof OrchestrationError);
  assert.equal(rejected.code, 'INVALID_PLAN');
  assert.equal(service.list().length, 1);
});

test('tool rejects a stage outcome without an existing run', async () => {
  const service = createService();
  const tool = createOrchestrationTool(service);
  const error = await tool.execute({ outcome: { success: true } }, { agent: { id: 'fresh' } }).then(
    () => null,
    (thrown) => thrown,
  );
  assert.ok(error instanceof OrchestrationError);
  assert.equal(error.code, 'UNKNOWN_RUN');
  assert.equal(service.list().length, 0);
});

test('plugin declares the services it uses and exposes one protocol section', () => {
  assert.equal(plugin.name, 'biomaster-orchestrator');
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt']);
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(TOOL_NAME, 'biomaster_orchestrate');
  assert.match(PROMPT_SECTION, /biomaster/i);
});

/* ------------------------------------------------------------------ */
/* real host runtime check                                             */
/* ------------------------------------------------------------------ */

function findLiveService(ctx) {
  const direct = ctx[SERVICE_KEY];
  if (direct && typeof direct.start === 'function') return direct;
  for (const method of ['get', 'resolve']) {
    const reflect = ctx.reflect;
    if (!reflect || typeof reflect[method] !== 'function') continue;
    const value = reflect[method](SERVICE_KEY, false);
    if (value && typeof value.start === 'function') return value;
  }
  return null;
}

/**
 * Executed by the DSH plugin probe against the *real* host context (after
 * apply), so the service registration, the model-visible tool and the prompt
 * section are all observed on the host instead of a hand written fake.
 */
export async function runtimeCheck(ctx, assert, options = {}) {
  const service = findLiveService(ctx);
  assert.ok(service, 'host must expose the registered biomasterOrchestrator service');
  for (const method of ['start', 'step', 'get', 'checkOutputs', 'list']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  assert.equal(service.maxDebugAttempts, 5, 'default debug budget must be 5');

  const definitions = typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions() : null;
  assert.ok(Array.isArray(definitions), 'host must expose tool definitions');
  const toolDefinition = definitions.find((definition) => definition && definition.name === TOOL_NAME);
  assert.ok(toolDefinition, `model-visible tool ${TOOL_NAME} must be registered`);
  assert.equal(typeof toolDefinition.execute, 'function', 'tool must be executable');
  const parameterText = JSON.stringify(toolDefinition.parameters || {});
  for (const field of ['plan', 'outcome', 'observed', 'runId']) {
    assert.ok(parameterText.includes(field), `tool parameters must expose ${field}`);
  }

  const assembled = await ctx.systemPrompt.assemble({});
  const section = (assembled.sections || []).find((entry) => entry.name === PROMPT_SECTION);
  assert.ok(section, 'orchestration protocol prompt section must be assembled');
  assert.match(section.text, /biomaster_orchestrate/);

  const baseline = service.list().length;
  const exec = { agent: { id: 'runtime-check' }, signal: typeof AbortSignal !== 'undefined' ? new AbortController().signal : undefined };

  const planned = await toolDefinition.execute({ plan: twoStepPlan() }, exec);
  assert.equal(typeof planned.runId, 'string');
  assert.equal(service.list().length, baseline + 1);
  const run = service.get(planned.runId);
  assert.equal(run.status, 'running');
  assert.equal(run.stepIndex, 0);
  assert.equal(run.phase, 'task');
  assert.equal(run.debugAttempts, 0);
  assert.deepEqual(run.steps.map((step) => step.id), ['align', 'pairs']);

  let last = await toolDefinition.execute({ outcome: { success: true }, runId: planned.runId }, exec);
  assert.equal(last.phase, 'debug');
  last = await toolDefinition.execute({ outcome: { success: true }, runId: planned.runId }, exec);
  assert.equal(last.phase, 'check');
  last = await toolDefinition.execute({
    outcome: { success: true, checkOk: true },
    observed: [{ path: 'align.out.bai', size: 0 }, { path: 'align.out.bam', size: 64 }],
    runId: planned.runId,
  }, exec);
  assert.equal(last.phase, 'debug');
  assert.ok(Array.isArray(last.problems) && last.problems.length > 0, 'failed check must report problems');
  assert.match(JSON.stringify(last.problems), /EMPTY_OUTPUT/);

  last = await toolDefinition.execute({ outcome: { success: true }, runId: planned.runId }, exec);
  assert.equal(last.phase, 'check');
  last = await toolDefinition.execute({
    outcome: { success: true, checkOk: true },
    observed: completeOutputs(run.steps[0]),
    runId: planned.runId,
  }, exec);
  assert.equal(last.action, 'advance');
  assert.equal(last.stepId, 'pairs');
  assert.equal(last.stepIndex, 1);
  assert.equal(last.debugAttempts, 0);
  last = await toolDefinition.execute({ outcome: { success: true }, runId: planned.runId }, exec);
  last = await toolDefinition.execute({ outcome: { success: true }, runId: planned.runId }, exec);
  last = await toolDefinition.execute({
    outcome: { success: true, checkOk: true },
    observed: completeOutputs(run.steps[1]),
    runId: planned.runId,
  }, exec);
  assert.equal(last.status, 'completed');

  const finishedRuns = service.list().length;
  const invalidPlan = await toolDefinition.execute({ plan: { goal: '', steps: [] } }, exec).then(
    () => null,
    (thrown) => thrown,
  );
  assert.ok(invalidPlan, 'invalid plan must be rejected');
  assert.equal(service.list().length, finishedRuns, 'invalid plan must not create a run');

  const unknownRun = await toolDefinition.execute({ outcome: { success: true }, runId: 'does-not-exist' }, exec).then(
    () => null,
    (thrown) => thrown,
  );
  assert.ok(unknownRun, 'unknown run must be rejected');

  const exhaustProbe = service.start(twoStepPlan());
  let failures = 0;
  let state = service.get(exhaustProbe.runId);
  while (state.status === 'running' && failures <= 10) {
    state = service.step(exhaustProbe.runId, { success: false });
    failures += 1;
  }
  assert.equal(state.status, 'failed');
  assert.match(state.failure.reason, /DEBUG|EXHAUST|ATTEMPT/i);
  assert.equal(failures, service.maxDebugAttempts + 1);

  if (options && options.assert) {
    // allow extra host-side assertions supplied by the probe
    options.assert({ runId: planned.runId, status: state.status });
  }
}