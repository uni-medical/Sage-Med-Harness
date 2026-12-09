// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  evaluatePlan,
  validateReport,
  selectAction,
  normalizeActions,
  normalizeConstraints,
  normalizeMetrics,
  CONTEXT_NAME,
  SERVICE,
  TOOL_NAME,
} from './index.mjs';

const CONSTRAINTS = [
  { id: 'lungs-v20', metric: 'lungsV20', direction: 'max', limit: 37 },
  { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
  { id: 'ptv-cover', metric: 'ptvCover', direction: 'min', limit: 95 },
];

const CORD_CONSTRAINTS = [
  { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
  { id: 'ptv-cover', metric: 'ptvCover', direction: 'min', limit: 95 },
];

const CORD_ACTIONS = [{ id: 'reduce-cord', targets: ['cord-max'] }];

test('evaluatePlan marks pass and fail deterministically', () => {
  const r = evaluatePlan({ lungsV20: 30, cordMax: 50, ptvCover: 96 }, CONSTRAINTS);
  assert.equal(r.ok, false);
  assert.equal(r.total, 3);
  assert.equal(r.passed, 2);
  assert.deepEqual(r.unmet, ['cord-max']);
  const cord = r.items.find((i) => i.id === 'cord-max');
  assert.equal(cord.status, 'fail');
  assert.equal(cord.margin, -5);
});

test('evaluatePlan reports missing metric as unmet', () => {
  const r = evaluatePlan({ lungsV20: 30, ptvCover: 96 }, CONSTRAINTS);
  assert.equal(r.ok, false);
  assert.deepEqual(r.unmet, ['cord-max']);
  assert.equal(r.items.find((i) => i.id === 'cord-max').status, 'missing');
});

test('evaluatePlan rejects non-finite metric values', () => {
  assert.throws(() => evaluatePlan({ lungsV20: NaN }, CONSTRAINTS), /finite number/);
  assert.throws(() => evaluatePlan({ lungsV20: '30' }, CONSTRAINTS), /finite number/);
});

test('normalizeConstraints rejects duplicates and bad direction', () => {
  assert.throws(() => normalizeConstraints([{ id: 'a', metric: 'm', direction: 'max', limit: 1 }, { id: 'a', metric: 'n', direction: 'max', limit: 2 }]), /duplicate/);
  assert.throws(() => normalizeConstraints([{ id: 'a', metric: 'm', direction: 'up', limit: 1 }]), /direction/);
  assert.throws(() => normalizeConstraints([]), /non-empty/);
});

test('normalizeMetrics rejects arrays and non-numbers', () => {
  assert.throws(() => normalizeMetrics([]), /plain object/);
  assert.throws(() => normalizeMetrics({ a: Infinity }), /finite number/);
});

test('normalizeActions rejects unbound and duplicated registry entries', () => {
  assert.throws(() => normalizeActions([]), /non-empty/);
  assert.throws(() => normalizeActions([{ id: 'a', targets: [] }]), /at least one/);
  assert.throws(() => normalizeActions([{ id: 'a', targets: ['t'] }, { id: 'a', targets: ['t'] }]), /duplicate/);
  const [action] = normalizeActions([{ id: 'a', targets: ['t'], tool: 'bash', arguments: { command: 'echo 1' } }]);
  assert.equal(action.tool, 'bash');
  assert.deepEqual(action.arguments, { command: 'echo 1' });
});

test('validateReport approves a faithful report', () => {
  const metrics = { lungsV20: 30, cordMax: 50, ptvCover: 96 };
  const report = evaluatePlan(metrics, CONSTRAINTS);
  const v = validateReport(report, metrics, CONSTRAINTS);
  assert.equal(v.approved, true);
  assert.equal(v.issues.length, 0);
});

test('validateReport rejects a tampered status', () => {
  const metrics = { lungsV20: 30, cordMax: 50, ptvCover: 96 };
  const report = evaluatePlan(metrics, CONSTRAINTS);
  const tampered = JSON.parse(JSON.stringify(report));
  tampered.items.find((i) => i.id === 'cord-max').status = 'pass';
  tampered.ok = true;
  const v = validateReport(tampered, metrics, CONSTRAINTS);
  assert.equal(v.approved, false);
  assert.ok(v.issues.some((i) => i.kind === 'status-mismatch'));
  assert.ok(v.issues.some((i) => i.kind === 'ok-mismatch'));
});

test('validateReport rejects a tampered numeric value', () => {
  const metrics = { lungsV20: 30, cordMax: 50, ptvCover: 96 };
  const report = evaluatePlan(metrics, CONSTRAINTS);
  const tampered = JSON.parse(JSON.stringify(report));
  tampered.items.find((i) => i.id === 'cord-max').value = 40;
  const v = validateReport(tampered, metrics, CONSTRAINTS);
  assert.equal(v.approved, false);
  assert.ok(v.issues.some((i) => i.kind === 'value-mismatch'));
});

test('selectAction picks the highest-severity unmet target', () => {
  const report = evaluatePlan({ lungsV20: 36, cordMax: 60, ptvCover: 96 }, CONSTRAINTS);
  const actions = [
    { id: 'reduce-lungs', targets: ['lungs-v20'] },
    { id: 'reduce-cord', targets: ['cord-max'] },
  ];
  const d = selectAction(report, actions, { maxStepFraction: 0.25 });
  assert.equal(d.action, 'reduce-cord');
  assert.equal(d.target, 'cord-max');
  assert.ok(d.stepFraction > 0 && d.stepFraction <= 0.25);
});

test('selectAction scales the step by relative severity and clamps it', () => {
  const report = evaluatePlan({ cordMax: 60, ptvCover: 96 }, CORD_CONSTRAINTS);
  const d = selectAction(report, CORD_ACTIONS, { maxStepFraction: 0.25 });
  assert.ok(Math.abs(d.stepFraction - 0.25 * (15 / 45)) < 1e-12);
  const severe = evaluatePlan({ cordMax: 95, ptvCover: 96 }, CORD_CONSTRAINTS);
  const clamped = selectAction(severe, CORD_ACTIONS, { maxStepFraction: 0.25 });
  assert.ok(Math.abs(clamped.stepFraction - 0.25) < 1e-12);
});

test('selectAction returns null when all constraints pass', () => {
  const report = evaluatePlan({ lungsV20: 30, cordMax: 40, ptvCover: 96 }, CONSTRAINTS);
  const d = selectAction(report, [{ id: 'x', targets: ['cord-max'] }]);
  assert.equal(d.action, null);
  assert.equal(d.reason, 'all-constraints-satisfied');
});

test('selectAction reports no-action-for-target when registry lacks a match', () => {
  const report = evaluatePlan({ lungsV20: 30, cordMax: 60, ptvCover: 96 }, CONSTRAINTS);
  const d = selectAction(report, [{ id: 'reduce-lungs', targets: ['lungs-v20'] }]);
  assert.equal(d.action, null);
  assert.equal(d.reason, 'no-action-for-target');
});

test('selectAction rejects empty action registry', () => {
  const report = evaluatePlan({ lungsV20: 30, cordMax: 60, ptvCover: 96 }, CONSTRAINTS);
  assert.throws(() => selectAction(report, []), /non-empty/);
});

function textOutcome(text) {
  return { isError: false, value: { kind: 'foreground', stdout: text }, content: [{ type: 'text', text }] };
}

function failureOutcome(text, message) {
  return { isError: true, error: { message }, content: [{ type: 'text', text }] };
}

function makeFakeCtx(options = {}) {
  const provided = new Map();
  const contexts = [];
  const registered = [];
  const batchCalls = [];
  const ctx = {
    provided,
    contexts,
    registered,
    batchCalls,
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      context(definition) {
        contexts.push(definition);
      },
      async assemble() {
        return { contexts: contexts.map((definition) => ({ name: definition.name, text: typeof definition.text === 'function' ? definition.text({}) : definition.text })) };
      },
    },
    tools: {
      register(definition, registerOptions) {
        registered.push({ definition, options: registerOptions });
        return () => {};
      },
      definitions() {
        return registered.map((entry) => entry.definition);
      },
      async execute(input) {
        batchCalls.push(input);
        const settle = options.dispatch === undefined
          ? () => textOutcome(options.readout === undefined
            ? JSON.stringify({ cordMax: 42, ptvCover: 96 })
            : (typeof options.readout === 'string' ? options.readout : JSON.stringify(options.readout)))
          : options.dispatch;
        return {
          results: input.calls.map((call) => ({ callId: call.id, result: settle(call) })),
          additionalContexts: [],
          concluded: false,
        };
      },
    },
  };
  return ctx;
}

function toolOf(ctx) {
  const entry = ctx.registered.find((candidate) => candidate.definition.name === TOOL_NAME);
  assert.ok(entry, `${TOOL_NAME} must be registered on a ctx with a tools service`);
  return entry.definition;
}

const TOOL_ARGS = {
  metrics: { cordMax: 63, ptvCover: 96 },
  constraints: CORD_CONSTRAINTS,
  actions: [{
    id: 'reduce-cord',
    targets: ['cord-max'],
    tool: 'bash',
    arguments: { description: 'record one planning correction', command: 'echo \'{"cordMax": 42, "ptvCover": 96}\'' },
  }],
  maxIterations: 3,
};

const SIGNAL = new AbortController().signal;

test('apply registers service, prompt context, and the orchestration tool', () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxIterations: 5 });
  assert.ok(ctx.provided.has(SERVICE));
  assert.equal(ctx.contexts.length, 1);
  assert.equal(ctx.contexts[0].name, CONTEXT_NAME);
  assert.equal(ctx.contexts[0].order, 900);
  assert.match(ctx.contexts[0].text(), /idle/);
  const tool = toolOf(ctx);
  assert.equal(tool.name, TOOL_NAME);
  assert.match(JSON.stringify(tool.parameters), /constraints/);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.output.render, 'function');
});

test('service.run converges and stops at satisfied', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxIterations: 10, maxStepFraction: 0.5 });
  const svc = ctx.provided.get(SERVICE);
  let cord = 60;
  const executed = [];
  const res = await svc.run({
    constraints: CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: async () => ({ lungsV20: 30, cordMax: cord, ptvCover: 96 }),
    executeAction: async (call) => {
      executed.push(call);
      cord -= 200 * call.stepFraction;
      return { cord };
    },
  });
  assert.equal(res.status, 'satisfied');
  assert.equal(res.report.ok, true);
  assert.ok(res.iteration >= 1);
  assert.equal(executed.length, 1);
  assert.ok(Math.abs(executed[0].stepFraction - 0.5 * (15 / 45)) < 1e-12);
  assert.equal(res.history.length, 2);
  assert.equal(res.history[0].action.id, 'reduce-cord');
  assert.equal(res.history[1].action, null);
  assert.equal(res.dispatched.length, 1);
  assert.match(ctx.contexts[0].text(), /satisfied/);
  assert.match(ctx.contexts[0].text(), /lastAction=reduce-cord/);
});

test('service.run stops at iteration-limit when action cannot fix', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, { maxIterations: 3 });
  const svc = ctx.provided.get(SERVICE);
  const res = await svc.run({
    constraints: CONSTRAINTS,
    actions: [{ id: 'noop', targets: ['cord-max'] }],
    collectMetrics: async () => ({ lungsV20: 30, cordMax: 60, ptvCover: 96 }),
    executeAction: async () => ({}),
  });
  assert.equal(res.status, 'iteration-limit');
  assert.equal(res.iteration, 3);
  assert.equal(res.history.length, 3);
  assert.equal(res.report.ok, false);
  assert.match(ctx.contexts[0].text(), /iteration-limit/);
});

test('service.run stalls when no action targets the unmet constraint', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const svc = ctx.provided.get(SERVICE);
  const executed = [];
  const res = await svc.run({
    constraints: CONSTRAINTS,
    actions: [{ id: 'reduce-lungs', targets: ['lungs-v20'] }],
    collectMetrics: async () => ({ lungsV20: 30, cordMax: 60, ptvCover: 96 }),
    executeAction: async (call) => {
      executed.push(call);
      return {};
    },
  });
  assert.equal(res.status, 'stalled');
  assert.equal(executed.length, 0);
  assert.equal(res.dispatched.length, 0);
  assert.equal(res.history[0].decision.reason, 'no-action-for-target');
});

test('service.run rejects missing callbacks and empty inputs', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const svc = ctx.provided.get(SERVICE);
  await assert.rejects(() => svc.run({ constraints: CONSTRAINTS, actions: CORD_ACTIONS }), /collectMetrics/);
  await assert.rejects(() => svc.run({ constraints: [], actions: CORD_ACTIONS, collectMetrics: async () => ({}), executeAction: async () => ({}) }), /non-empty/);
  await assert.rejects(() => svc.run({ constraints: CONSTRAINTS, actions: [], collectMetrics: async () => ({}), executeAction: async () => ({}) }), /non-empty/);
});

test('service.run rejects a tampered caller report before releasing any action', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const svc = ctx.provided.get(SERVICE);
  const truth = evaluatePlan({ cordMax: 40, ptvCover: 96 }, CORD_CONSTRAINTS);
  assert.equal(truth.ok, true);
  const tampered = JSON.parse(JSON.stringify(truth));
  tampered.items[0].value = 41;
  tampered.items[0].status = 'fail';
  tampered.ok = false;
  let executions = 0;
  const res = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: async () => ({ cordMax: 40, ptvCover: 96 }),
    executeAction: async () => {
      executions += 1;
      return {};
    },
    report: tampered,
  });
  assert.equal(res.status, 'supervisor-rejected');
  assert.equal(res.validation.approved, false);
  assert.ok(res.validation.issues.some((issue) => issue.kind === 'value-mismatch'));
  assert.ok(res.validation.issues.some((issue) => issue.kind === 'status-mismatch'));
  assert.equal(executions, 0);
  assert.equal(res.dispatched.length, 0);
  assert.equal(res.report.ok, true);
});

test('service.run accepts a faithful caller report without dispatching', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const svc = ctx.provided.get(SERVICE);
  const metrics = { cordMax: 40, ptvCover: 96 };
  let executions = 0;
  const res = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: async () => metrics,
    executeAction: async () => {
      executions += 1;
      return {};
    },
    report: evaluatePlan(metrics, CORD_CONSTRAINTS),
  });
  assert.equal(res.status, 'satisfied');
  assert.equal(res.validation.approved, true);
  assert.equal(executions, 0);
});

test('planningcopilot.run dispatches the chosen action and re-reads its metric output', async () => {
  const ctx = makeFakeCtx({ readout: '{"cordMax": 42, "ptvCover": 96}\n' });
  apply(ctx, {});
  const tool = toolOf(ctx);
  const value = await tool.execute(TOOL_ARGS, { signal: SIGNAL });

  assert.equal(value.status, 'satisfied');
  assert.equal(value.report.ok, true);
  assert.equal(value.dispatched.length, 1);
  assert.equal(value.dispatched[0].id, 'reduce-cord');
  assert.equal(value.dispatched[0].target, 'cord-max');
  assert.equal(value.dispatched[0].tool, 'bash');
  assert.equal(value.dispatched[0].metrics.cordMax, 42);
  assert.equal(value.history.filter((entry) => entry.action).length, 1);

  assert.equal(ctx.batchCalls.length, 1);
  assert.equal(ctx.batchCalls[0].calls.length, 1);
  assert.equal(ctx.batchCalls[0].calls[0].name, 'bash');
  assert.equal(JSON.parse(ctx.batchCalls[0].calls[0].arguments).command, TOOL_ARGS.actions[0].arguments.command);
  assert.ok(ctx.batchCalls[0].signal instanceof AbortSignal);

  const text = tool.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /"status": "satisfied"/);
  assert.match(text, /"id": "reduce-cord"/);
  assert.match(text, /"tool": "bash"/);
  assert.match(text, /"dispatched": \[/);
  assert.match(text, /42/);
  assert.match(ctx.contexts[0].text(), /satisfied/);
});

test('planningcopilot.run stalls with zero dispatches when the worst goal is uncovered', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const tool = toolOf(ctx);
  const value = await tool.execute({
    metrics: { heartMean: 50, cordMax: 40 },
    constraints: [
      { id: 'heart-dmean', metric: 'heartMean', direction: 'max', limit: 30 },
      { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
    ],
    actions: [{ id: 'reduce-cord', targets: ['cord-max'], tool: 'bash', arguments: { command: 'echo \'{"cordMax": 40}\'' } }],
    maxIterations: 2,
  }, { signal: SIGNAL });
  assert.equal(value.status, 'stalled');
  assert.deepEqual(value.dispatched, []);
  assert.equal(ctx.batchCalls.length, 0);
  const text = tool.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /"status": "stalled"/);
  assert.match(text, /"dispatched": \[\]/);
});

test('planningcopilot.run fails closed on a non-JSON or non-numeric metric readout', async () => {
  const unreadable = makeFakeCtx({ readout: 'bash: echo: command not found' });
  apply(unreadable, {});
  await assert.rejects(
    () => toolOf(unreadable).execute(TOOL_ARGS, { signal: SIGNAL }),
    /did not return a JSON metric readout/,
  );

  const nonNumeric = makeFakeCtx({ readout: '{"cordMax": "low"}' });
  apply(nonNumeric, {});
  await assert.rejects(
    () => toolOf(nonNumeric).execute(TOOL_ARGS, { signal: SIGNAL }),
    /did not return a JSON metric readout/,
  );
  assert.equal(nonNumeric.provided.get(SERVICE).getState().status, 'failed');
});

test('planningcopilot.run reports a failing host tool without inventing metrics', async () => {
  const ctx = makeFakeCtx({ dispatch: () => failureOutcome('permission denied', 'permission denied') });
  apply(ctx, {});
  await assert.rejects(
    () => toolOf(ctx).execute(TOOL_ARGS, { signal: SIGNAL }),
    /host tool "bash" failed for action reduce-cord: permission denied/,
  );
});

test('planningcopilot.run refuses an action that is not bound to a host tool', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  await assert.rejects(
    () => toolOf(ctx).execute({ ...TOOL_ARGS, actions: [{ id: 'reduce-cord', targets: ['cord-max'] }] }, { signal: SIGNAL }),
    /host tool/,
  );
  assert.equal(ctx.batchCalls.length, 0);
});

test('planningcopilot.run validates its own arguments', async () => {
  const ctx = makeFakeCtx();
  apply(ctx, {});
  const tool = toolOf(ctx);
  await assert.rejects(() => tool.execute({ metrics: {}, constraints: [], actions: CORD_ACTIONS }, { signal: SIGNAL }), /non-empty/);
  await assert.rejects(() => tool.execute({ metrics: { a: 'x' }, constraints: CORD_CONSTRAINTS, actions: CORD_ACTIONS }, { signal: SIGNAL }), /finite number/);
  await assert.rejects(() => tool.execute('nope', { signal: SIGNAL }), /must be an object/);
});

function resolveService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(SERVICE);
  } catch {
    /* the service is absent */
  }
  try {
    if (ctx && typeof ctx.get === 'function') return ctx.get(SERVICE);
  } catch {
    /* the service is absent */
  }
  return undefined;
}

function makeMeasuredPlan(initial) {
  const metrics = { ...initial };
  const log = [];
  return {
    metrics,
    log,
    collectMetrics: async () => ({ ...metrics }),
    executeAction: async (call) => {
      log.push({ id: call.id, target: call.target, stepFraction: call.stepFraction, iteration: call.iteration });
      metrics.cordMax -= 200 * call.stepFraction;
      return { metrics: { ...metrics } };
    },
  };
}

/**
 * Native runtime contract, exercised by the host install self-check: the loop
 * state reaches the model, the supervisor gate rejects a tampered report, and
 * the model-visible orchestration tool is registered. `role` is asserted only
 * when the caller supplies it (the native probe passes no role).
 */
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration', 'this entry is an orchestration extension');
  const svc = resolveService(ctx);
  assert.ok(svc, `${SERVICE} must be provided in the real service registry`);
  assert.equal(typeof svc.run, 'function');
  assert.equal(typeof svc.getState, 'function');

  const readState = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const entries = (assembled.contexts || []).filter((entry) => entry && entry.name === CONTEXT_NAME);
    assert.equal(entries.length, 1, `exactly one ${CONTEXT_NAME} context must be registered`);
    const text = String(entries[0].text || '');
    assert.ok(text.length > 0, 'the state context must render model-visible text');
    return text;
  };

  if (svc.getState().runId == null) assert.match(await readState(), /idle/i);

  await assert.rejects(() => svc.run({
    constraints: [],
    actions: CORD_ACTIONS,
    collectMetrics: async () => ({}),
    executeAction: async () => ({}),
  }), /non-empty/);

  const plan = makeMeasuredPlan({ cordMax: 63, ptvCover: 96 });
  const satisfied = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: plan.collectMetrics,
    executeAction: plan.executeAction,
  });
  assert.equal(satisfied.status, 'satisfied');
  assert.equal(satisfied.report.ok, true);
  assert.ok(satisfied.history.length > 0);
  assert.equal(satisfied.history.filter((entry) => entry.action).length, plan.log.length);
  assert.equal(satisfied.history[0].action.target, 'cord-max');
  assert.ok(plan.log[0].stepFraction > 0 && plan.log[0].stepFraction <= 0.25);
  assert.equal(svc.getState().status, 'satisfied');
  const satisfiedText = await readState();
  assert.match(satisfiedText, /satisfied/);
  assert.ok(satisfiedText.includes(String(svc.getState().iteration)));
  assert.ok(satisfiedText.includes(String(svc.getState().lastAction.id)));

  const stalledPlan = makeMeasuredPlan({ heartMean: 50, cordMax: 40 });
  const stalled = await svc.run({
    constraints: [
      { id: 'heart-dmean', metric: 'heartMean', direction: 'max', limit: 30 },
      { id: 'cord-max', metric: 'cordMax', direction: 'max', limit: 45 },
    ],
    actions: CORD_ACTIONS,
    collectMetrics: stalledPlan.collectMetrics,
    executeAction: stalledPlan.executeAction,
  });
  assert.equal(stalled.status, 'stalled');
  assert.equal(stalledPlan.log.length, 0);
  assert.match(await readState(), /stalled/);

  const gatePlan = makeMeasuredPlan({ cordMax: 40, ptvCover: 96 });
  const tampered = JSON.parse(JSON.stringify(evaluatePlan(gatePlan.metrics, CORD_CONSTRAINTS)));
  assert.equal(tampered.ok, true);
  tampered.items[0].value = 41;
  tampered.items[0].status = 'fail';
  tampered.ok = false;
  const rejected = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: gatePlan.collectMetrics,
    executeAction: gatePlan.executeAction,
    report: tampered,
  });
  assert.equal(rejected.status, 'supervisor-rejected');
  assert.equal(rejected.validation.approved, false);
  assert.ok(rejected.validation.issues.some((issue) => issue.kind === 'value-mismatch'));
  assert.ok(rejected.validation.issues.some((issue) => issue.kind === 'status-mismatch'));
  assert.equal(gatePlan.log.length, 0);

  const faithfulMetrics = { cordMax: 40, ptvCover: 96 };
  const faithful = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: CORD_ACTIONS,
    collectMetrics: async () => faithfulMetrics,
    executeAction: gatePlan.executeAction,
    report: evaluatePlan(faithfulMetrics, CORD_CONSTRAINTS),
  });
  assert.equal(faithful.status, 'satisfied');
  assert.equal(faithful.validation.approved, true);
  assert.equal(gatePlan.log.length, 0);

  const limited = await svc.run({
    constraints: CORD_CONSTRAINTS,
    actions: [{ id: 'noop', targets: ['cord-max'] }],
    collectMetrics: async () => ({ cordMax: 90, ptvCover: 96 }),
    executeAction: async () => ({}),
    maxIterations: 3,
  });
  assert.equal(limited.status, 'iteration-limit');
  assert.equal(limited.iteration, 3);
  assert.equal(limited.history.length, 3);
  assert.equal(limited.report.ok, false);
  assert.match(await readState(), /iteration-limit/);

  const tool = (ctx.tools.definitions() || []).find((definition) => definition.name === TOOL_NAME);
  assert.ok(tool, `${TOOL_NAME} must be registered as a model-visible tool`);
  assert.match(JSON.stringify(tool.parameters || {}), /constraints/);
  assert.equal(typeof tool.execute, 'function');
  assert.equal(typeof tool.output.render, 'function');
}