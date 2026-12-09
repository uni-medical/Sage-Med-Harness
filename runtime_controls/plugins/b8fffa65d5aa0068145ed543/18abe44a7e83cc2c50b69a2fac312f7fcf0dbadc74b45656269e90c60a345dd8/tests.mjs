// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeStep,
  compileFlow,
  readySteps,
  validateProduct,
  RunLog,
  StepGraphOrchestrator,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE = 'dsh-orchestration-stepgraph:orchestrator';
const SECTION = 'dsh-orchestration-stepgraph:instructions';
const CONTEXT = 'dsh-orchestration-stepgraph:scheduled-step';

const FLOW = {
  externalProducts: ['dataset', 'goal'],
  steps: [
    {
      id: 'explore',
      title: 'Data exploration',
      inputs: ['dataset'],
      outputs: ['data-description'],
      outputTypes: { 'data-description': 'free-text' },
      executor: 'llm-performer',
    },
    {
      id: 'goal',
      title: 'Research goal',
      inputs: ['data-description'],
      outputs: ['research-goal'],
      outputTypes: { 'research-goal': 'free-text' },
      executor: 'llm-performer',
      goalDetermining: true,
    },
    {
      id: 'code',
      title: 'Analysis code',
      inputs: ['research-goal', 'dataset'],
      outputs: ['analysis-code'],
      outputTypes: { 'analysis-code': 'python-code' },
      executor: 'llm-performer',
    },
    {
      id: 'run',
      title: 'Run code',
      inputs: ['analysis-code'],
      outputs: ['results-table'],
      outputTypes: { 'results-table': 'numerical-data' },
      executor: 'rule-based-tool',
    },
  ],
};

/** Minimal stand-in for the native host context used by `apply`. */
function makeHost() {
  const sections = [];
  const contexts = [];
  const tools = [];
  const provided = new Map();
  const ctx = {
    provide(serviceName, value) {
      provided.set(serviceName, value);
    },
    effect(callback) {
      const disposer = callback();
      return typeof disposer === 'function' ? disposer : () => {};
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition);
        return () => {};
      },
      context(definition) {
        contexts.push(definition);
        return () => {};
      },
    },
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
  };
  return { ctx, sections, contexts, tools, provided };
}

function serviceOf(host) {
  return host.provided.get(SERVICE);
}

test('normalizeStep rejects missing id', () => {
  assert.throws(() => normalizeStep({ title: 'x', outputs: ['a'], outputTypes: { a: 'free-text' }, executor: 'llm-performer' }), /step.id/);
});

test('normalizeStep rejects invalid product type', () => {
  assert.throws(
    () => normalizeStep({ id: 's', title: 't', outputs: ['a'], outputTypes: { a: 'bogus' }, executor: 'llm-performer' }),
    /invalid product type/,
  );
});

test('normalizeStep rejects invalid executor', () => {
  assert.throws(
    () => normalizeStep({ id: 's', title: 't', outputs: ['a'], outputTypes: { a: 'free-text' }, executor: 'magic' }),
    /invalid executor/,
  );
});

test('normalizeStep rejects zero outputs', () => {
  assert.throws(
    () => normalizeStep({ id: 's', title: 't', outputs: [], outputTypes: {}, executor: 'llm-performer' }),
    /at least one output/,
  );
});

test('compileFlow produces topological order', () => {
  const c = compileFlow(FLOW);
  assert.deepEqual(c.order, ['explore', 'goal', 'code', 'run']);
  assert.equal(c.producers.get('analysis-code'), 'code');
});

test('compileFlow rejects duplicate product', () => {
  const bad = {
    steps: [
      { id: 'a', title: 'a', outputs: ['p'], outputTypes: { p: 'free-text' }, executor: 'llm-performer' },
      { id: 'b', title: 'b', outputs: ['p'], outputTypes: { p: 'free-text' }, executor: 'llm-performer' },
    ],
  };
  assert.throws(() => compileFlow(bad), /produced by both/);
});

test('compileFlow rejects unknown input', () => {
  const bad = {
    steps: [{ id: 'a', title: 'a', inputs: ['nope'], outputs: ['p'], outputTypes: { p: 'free-text' }, executor: 'llm-performer' }],
  };
  assert.throws(() => compileFlow(bad), /unknown product/);
});

test('compileFlow rejects cycle', () => {
  const bad = {
    steps: [
      { id: 'a', title: 'a', inputs: ['pb'], outputs: ['pa'], outputTypes: { pa: 'free-text' }, executor: 'llm-performer' },
      { id: 'b', title: 'b', inputs: ['pa'], outputs: ['pb'], outputTypes: { pb: 'free-text' }, executor: 'llm-performer' },
    ],
  };
  assert.throws(() => compileFlow(bad), /cycle/);
});

test('readySteps respects inputs', () => {
  const c = compileFlow(FLOW);
  const statuses = new Map(c.steps.map((s) => [s.id, 'pending']));
  assert.deepEqual(readySteps(c, new Set(['dataset']), statuses), ['explore']);
  assert.deepEqual(readySteps(c, new Set(['dataset', 'data-description']), statuses), ['explore', 'goal']);
});

test('validateProduct accepts and rejects by type', () => {
  assert.equal(validateProduct('free-text', 'hello'), true);
  assert.equal(validateProduct('free-text', ''), false);
  assert.equal(validateProduct('binary-decision', 1), true);
  assert.equal(validateProduct('binary-decision', 2), false);
  assert.equal(validateProduct('citations', [{ id: 'x' }]), true);
  assert.equal(validateProduct('citations', [{ title: 'x' }]), false);
  assert.equal(validateProduct('numerical-data', { a: 1 }), true);
  assert.equal(validateProduct('numerical-data', 'str'), false);
  assert.equal(validateProduct('unknown', 'x'), false);
});

test('RunLog hash chain verifies and detects tampering', () => {
  const log = new RunLog();
  log.append({ kind: 'a' });
  log.append({ kind: 'b' });
  assert.equal(log.verify(), true);
  log.entries[0] = { ...log.entries[0], kind: 'tampered' };
  assert.equal(log.verify(), false);
});

test('orchestrator runs steps in order and validates outputs', async () => {
  const orch = new StepGraphOrchestrator(FLOW);
  orch.provide('dataset', { rows: 10 });
  const exec = async (step, inputs) => {
    if (step.id === 'explore') return { outputs: { 'data-description': 'desc' } };
    if (step.id === 'goal') return { outputs: { 'research-goal': 'goal' } };
    if (step.id === 'code') return { outputs: { 'analysis-code': 'print(1)' } };
    if (step.id === 'run') return { outputs: { 'results-table': { a: 1 } } };
    throw new Error('unexpected');
  };
  for (const id of ['explore', 'goal', 'code', 'run']) {
    await orch.runStep(id, exec);
  }
  assert.equal(orch.isComplete(), true);
  assert.equal(orch.log.verify(), true);
});

test('orchestrator rejects wrong product type', async () => {
  const orch = new StepGraphOrchestrator(FLOW);
  orch.provide('dataset', {});
  await assert.rejects(
    () => orch.runStep('explore', async () => ({ outputs: { 'data-description': 42 } })),
    /does not match type/,
  );
});

test('orchestrator rejects missing input', async () => {
  const orch = new StepGraphOrchestrator(FLOW);
  await assert.rejects(() => orch.runStep('explore', async () => ({ outputs: {} })), /missing inputs/);
});

test('fixed-goal mode skips goal-determining steps', () => {
  const orch = new StepGraphOrchestrator(FLOW, { mode: 'fixed-goal' });
  const skipped = orch.applyFixedGoal();
  assert.deepEqual(skipped, ['goal']);
  assert.equal(orch.statuses.get('goal'), 'skipped');
});

test('orchestrator reports attempt budget, retryability, and stop state', async () => {
  const flow = {
    steps: [{ id: 'only', title: 'Only', outputs: ['p'], outputTypes: { p: 'free-text' }, executor: 'llm-performer', maxAttempts: 2 }],
  };
  const orch = new StepGraphOrchestrator(flow);
  assert.equal(orch.attemptsUsed('only'), 0);
  assert.equal(orch.retryBudget('only'), 2);
  assert.equal(orch.mayRetry('only'), false);
  assert.equal(orch.isStopped(), false);
  await assert.rejects(() => orch.runStep('only', async () => ({ outputs: { p: 1 } })), /does not match type/);
  assert.equal(orch.statuses.get('only'), 'failed');
  assert.equal(orch.retryBudget('only'), 1);
  assert.equal(orch.mayRetry('only'), true);
  assert.equal(orch.isStopped(), false);
  await assert.rejects(() => orch.runStep('only', async () => ({ outputs: { p: 2 } })), /does not match type/);
  assert.equal(orch.retryBudget('only'), 0);
  assert.equal(orch.mayRetry('only'), false);
  assert.equal(orch.isStopped(), true);
  assert.equal(orch.log.verify(), true);
});

test('apply registers the prefixed service and returns it', () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  assert.equal(name, 'dsh-orchestration-stepgraph');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
  assert.equal(serviceOf(host), svc);
  assert.equal(typeof svc.createOrchestrator, 'function');
  assert.deepEqual(svc.productTypes, [
    'free-text', 'latex', 'structured-text', 'binary-decision', 'citations', 'python-code', 'numerical-data',
  ]);
  assert.deepEqual(svc.executorKinds, ['llm-performer', 'rule-based-tool']);
});

test('apply still works on a host without prompt or tool services', () => {
  const provided = {};
  const ctx = { provide: (key, value) => { provided[key] = value; }, effect: () => {} };
  const svc = apply(ctx, {});
  assert.equal(provided[SERVICE], svc);
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', { rows: 1 });
  assert.deepEqual(orch.nextReady(), ['explore']);
});

test('apply injects nothing into the turn before a run exists', () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  assert.equal(svc.activeRunId(), undefined);
  assert.equal(svc.scheduledStep(), undefined);
  assert.equal(host.contexts.length, 1);
  assert.equal(host.sections.length, 1);
  assert.equal(host.contexts[0].name, CONTEXT);
  assert.equal(host.contexts[0].required, true);
  assert.equal(host.contexts[0].text({}), '');
  assert.equal(host.sections[0].text({}), '');
});

test('the scheduled step reaches the model with its declared contract', () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', { rows: 4 });
  const text = host.contexts[0].text({});
  assert.match(text, /<step-graph-orchestration run="run-1" mode="open-goal">/);
  assert.match(text, /- step "explore" - Data exploration/);
  assert.match(text, /executor: llm-performer/);
  assert.match(text, /- dataset \(external\) = \{"rows":4\}/);
  assert.match(text, /- data-description: free-text/);
  assert.match(text, /attempts: 0 used, maxAttempts=1/);
  assert.doesNotMatch(text, /- step "goal"|analysis-code|research-goal/, 'a not-yet-ready step must not be presented as scheduled');
  const instructions = host.sections[0].text({});
  assert.match(instructions, /orchestration_step_submit/);
  assert.match(instructions, /only that scheduled step/);
});

test('the newest created run is the one put in front of the model', () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const first = svc.createOrchestrator(FLOW);
  first.provide('dataset', { rows: 1 });
  const second = svc.createOrchestrator(FLOW, { mode: 'fixed-goal' });
  second.provide('dataset', { rows: 2 });
  assert.equal(svc.activeRunId(), 'run-2');
  assert.deepEqual(svc.scheduledStep(), {
    runId: 'run-2',
    mode: 'fixed-goal',
    ready: ['explore'],
    complete: false,
    stopped: false,
  });
  assert.equal(svc.listRuns().length, 2);
  const text = host.contexts[0].text({});
  assert.match(text, /run="run-2" mode="fixed-goal"/);
  assert.match(text, /dataset \(external\) = \{"rows":2\}/);
  assert.equal(svc.activateRun('run-1'), 'run-1');
  assert.match(host.contexts[0].text({}), /run="run-1" mode="open-goal"/);
  assert.throws(() => svc.activateRun('run-404'), /unknown step-graph run/);
});

test('the registered tool declares a typed write-back contract', () => {
  const host = makeHost();
  apply(host.ctx, {});
  assert.equal(host.tools.length, 1);
  const tool = host.tools[0];
  assert.equal(tool.name, 'orchestration_step_submit');
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['stepId', 'products']);
  assert.equal(tool.parameters.properties.stepId.type, 'string');
  assert.equal(tool.output.schema.type, 'object');
  assert.deepEqual(tool.output.schema.required, [
    'runId', 'stepId', 'status', 'produced', 'nextReady', 'complete', 'attempts',
  ]);
  const rendered = tool.output.render({}, {
    runId: 'run-1',
    stepId: 'explore',
    status: 'done',
    produced: ['data-description'],
    nextReady: ['goal'],
    complete: false,
    attempts: 1,
  });
  assert.equal(rendered[0].type, 'text');
  assert.match(rendered[0].text, /Step explore done/);
  assert.match(rendered[0].text, /Next ready: goal/);
});

test('submitting the model product advances the scheduler through the tool', async () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', { rows: 4 });
  const tool = host.tools[0];
  const result = await tool.execute({
    stepId: 'explore',
    products: { 'data-description': 'the dataset has 4 rows' },
  });
  assert.equal(result.runId, 'run-1');
  assert.equal(result.stepId, 'explore');
  assert.equal(result.status, 'done');
  assert.deepEqual(result.produced, ['data-description']);
  assert.deepEqual(result.nextReady, ['goal']);
  assert.equal(result.complete, false);
  assert.equal(result.attempts, 1);
  assert.equal(orch.statuses.get('explore'), 'done');
  assert.equal(orch.produced.get('data-description'), 'the dataset has 4 rows');
  assert.equal(orch.log.verify(), true);
  assert.match(host.contexts[0].text({}), /- step "goal" - Research goal/);
  assert.match(host.contexts[0].text({}), /data-description \(free-text\) = the dataset has 4 rows/);
});

test('a wrong product type fails the attempt, is logged, and stops a maxAttempts=1 step', async () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', {});
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'explore', products: { 'data-description': 42 } }),
    /does not match type/,
  );
  assert.equal(orch.statuses.get('explore'), 'failed');
  assert.equal(orch.attemptsUsed('explore'), 1);
  assert.equal(orch.isStopped(), true);
  const errors = orch.log.entries.filter((entry) => entry.kind === 'step/error');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /invalid product data-description for type free-text/);
  assert.equal(orch.log.verify(), true);
  assert.match(host.contexts[0].text({}), /run is stopped at step "explore"/);
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'explore', products: { 'data-description': 'late' } }),
    /exhausted its attempt budget/,
  );
  assert.equal(orch.attemptsUsed('explore'), 1);
});

test('a declared retry budget allows the failed step to be submitted again', async () => {
  const flow = {
    steps: [{ id: 'only', title: 'Only', outputs: ['p'], outputTypes: { p: 'free-text' }, executor: 'llm-performer', maxAttempts: 2 }],
  };
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(flow);
  await assert.rejects(() => svc.submitProducts({ stepId: 'only', products: { p: 7 } }), /does not match type/);
  assert.equal(orch.mayRetry('only'), true);
  assert.match(host.contexts[0].text({}), /may be retried/);
  const result = await svc.submitProducts({ stepId: 'only', products: { p: 'ok' } });
  assert.equal(result.status, 'done');
  assert.equal(result.complete, true);
  assert.equal(orch.attemptsUsed('only'), 2);
  assert.equal(orch.log.verify(), true);
});

test('submission is refused for a step the graph does not schedule now', async () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', {});
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'code', products: { 'analysis-code': 'print(1)' } }),
    /not scheduled now/,
  );
  await assert.rejects(() => svc.submitProducts({ stepId: 'code', products: {} }), /not scheduled now/);
  await assert.rejects(() => svc.submitProducts({ products: {} }), /stepId/);
  await assert.rejects(() => svc.submitProducts({ stepId: 'explore', products: [] }), /plain object/);
  assert.equal(orch.attemptsUsed('code'), 0);
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'explore', products: { 'data-description': 'ok', extra: 1 } }),
    /unexpected product/,
  );
  assert.equal(orch.attemptsUsed('explore'), 0);
  assert.equal(orch.log.verify(), true);
});

test('products must come from the active run only', async () => {
  const host = makeHost();
  const svc = apply(host.ctx, {});
  await assert.rejects(() => svc.submitProducts({ stepId: 'explore', products: { 'data-description': 'x' } }), /no active step-graph run/);
  const orch = svc.createOrchestrator(FLOW);
  orch.provide('dataset', {});
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'explore', products: { 'data-description': 'x', 'analysis-code': 'print(1)' } }),
    /unexpected product/,
  );
});

test('fixed-goal run presents the downstream step and completes through submissions', async () => {
  const planFlow = {
    externalProducts: ['dataset'],
    steps: [
      {
        id: 'plan',
        title: 'Mission',
        inputs: ['dataset'],
        outputs: ['goal'],
        outputTypes: { goal: 'free-text' },
        executor: 'llm-performer',
        goalDetermining: true,
      },
      {
        id: 'draft',
        title: 'Draft',
        inputs: ['goal'],
        outputs: ['brief'],
        outputTypes: { brief: 'free-text' },
        executor: 'llm-performer',
      },
      {
        id: 'review',
        title: 'Review',
        inputs: ['brief'],
        outputs: ['review'],
        outputTypes: { review: 'free-text' },
        executor: 'llm-performer',
      },
    ],
  };
  const host = makeHost();
  const svc = apply(host.ctx, {});
  const orch = svc.createOrchestrator(planFlow, { mode: 'fixed-goal' });
  orch.provide('dataset', { rows: 2 });
  orch.applyFixedGoal();
  orch.provide('goal', 'human supplied goal');
  const text = host.contexts[0].text({});
  assert.match(text, /- step "draft" - Draft/);
  assert.match(text, /goal \(free-text\) = human supplied goal/);
  assert.doesNotMatch(text, /- step "plan"/);
  const first = await svc.submitProducts({ stepId: 'draft', products: { brief: 'a brief' } });
  assert.deepEqual(first.nextReady, ['review']);
  assert.equal(first.complete, false);
  const second = await svc.submitProducts({ stepId: 'review', products: { review: 'looks fine' } });
  assert.equal(second.complete, true);
  assert.deepEqual(second.nextReady, []);
  assert.match(host.contexts[0].text({}), /The run is complete/);
  assert.equal(orch.log.verify(), true);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, 'orchestrator service must be provided by apply');
  assert.equal(typeof svc.createOrchestrator, 'function');
  assert.equal(typeof svc.submitProducts, 'function');
  assert.deepEqual(svc.productTypes, [
    'free-text', 'latex', 'structured-text', 'binary-decision', 'citations', 'python-code', 'numerical-data',
  ]);
  assert.deepEqual(svc.executorKinds, ['llm-performer', 'rule-based-tool']);

  // The real host must have registered the dynamic prompt contributions.
  const contexts = ctx.systemPrompt.layers.merge(undefined, (layer) => layer.contexts);
  const sections = ctx.systemPrompt.layers.merge(undefined, (layer) => layer.sections);
  const scheduled = contexts.get(CONTEXT);
  const instructions = sections.get(SECTION);
  assert.ok(scheduled, 'the scheduled-step runtime context must be registered on the real host');
  assert.ok(instructions, 'the orchestration instruction section must be registered on the real host');
  assert.equal(scheduled.required, true);
  assert.equal(scheduled.text({}), '', 'no scheduled step may be injected without an active run');

  const flow = {
    externalProducts: ['dataset'],
    steps: [
      {
        id: 'explore',
        title: 'explore',
        inputs: ['dataset'],
        outputs: ['desc'],
        outputTypes: { desc: 'free-text' },
        executor: 'llm-performer',
      },
      {
        id: 'run',
        title: 'run',
        inputs: ['desc'],
        outputs: ['table'],
        outputTypes: { table: 'numerical-data' },
        executor: 'rule-based-tool',
      },
    ],
  };
  const orch = svc.createOrchestrator(flow);
  orch.provide('dataset', { rows: 3 });
  assert.deepEqual(orch.nextReady(), ['explore']);
  assert.deepEqual(svc.scheduledStep(), {
    runId: svc.activeRunId(),
    mode: 'open-goal',
    ready: ['explore'],
    complete: false,
    stopped: false,
  });
  const stepText = scheduled.text({});
  assert.match(stepText, /- step "explore" - explore/);
  assert.match(stepText, /desc: free-text/);
  assert.match(instructions.text({}), /orchestration_step_submit/);

  // The model-facing tool must be registered with a typed write-back contract.
  const tool = ctx.tools.definitions().find((definition) => definition.name === 'orchestration_step_submit');
  assert.ok(tool, 'the write-back tool must be registered on the real host');
  assert.deepEqual(tool.parameters.required, ['stepId', 'products']);
  const first = await tool.execute({ stepId: 'explore', products: { desc: 'ok' } });
  assert.equal(first.status, 'done');
  assert.deepEqual(first.nextReady, ['run']);
  assert.equal(orch.log.verify(), true);
  const second = await tool.execute({ stepId: 'run', products: { table: { n: 3 } } });
  assert.equal(second.complete, true);
  assert.equal(orch.log.verify(), true);

  // Rejection path: invalid product type fails the attempt and is logged.
  const bad = svc.createOrchestrator(flow);
  bad.provide('dataset', {});
  await assert.rejects(
    () => svc.submitProducts({ stepId: 'explore', products: { desc: 123 } }),
    /does not match type/,
  );
  assert.equal(bad.statuses.get('explore'), 'failed');
  assert.equal(bad.isStopped(), true);
  assert.equal(bad.log.verify(), true);

  // Missing-input rejection path.
  const missing = svc.createOrchestrator(flow);
  await assert.rejects(missing.runStep('explore', async () => ({ outputs: { desc: 'x' } })), /missing inputs/);
}