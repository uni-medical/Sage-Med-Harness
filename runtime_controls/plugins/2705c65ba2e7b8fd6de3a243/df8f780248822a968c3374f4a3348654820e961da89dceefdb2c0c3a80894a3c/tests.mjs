// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planSteps,
  screenCandidates,
  compileSteps,
  scheduleExecution,
  evaluateOutcome,
  proposeHypotheses,
  name,
  inject,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'autodna-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('planSteps builds ordered pipeline', () => {
  const plan = planSteps({ text: 'synthesize oligo' }, {
    objectives: [{ metric: 'yield', direction: 'max', target: 0.9, priority: 0 }],
  });
  assert.deepEqual(plan.steps.map((s) => s.kind), [
    'plan', 'retrieve', 'checkResources', 'generateCode', 'execute', 'validate',
  ]);
  assert.equal(plan.iteration, 0);
  assert.equal(plan.objectives[0].metric, 'yield');
});

test('planSteps rejects empty goal', () => {
  assert.throws(() => planSteps({ text: '   ' }), TypeError);
  assert.throws(() => planSteps(null), TypeError);
});

test('planSteps rejects bad objective direction', () => {
  assert.throws(
    () => planSteps({ text: 'x' }, { objectives: [{ metric: 'y', direction: 'up' }] }),
    TypeError,
  );
});

test('screenCandidates rejects missing resources', () => {
  const plan = planSteps({ text: 'x' }, { requiredResources: ['pipette', 'heater'] });
  const res = screenCandidates(plan, { inventory: { pipette: 1 } });
  assert.equal(res.rejected.length, 1);
  assert.deepEqual(res.rejected[0].missing, ['heater']);
  assert.ok(res.kept.every((s) => s.kind !== 'checkResources'));
});

test('screenCandidates marks retrieve degraded without evidence', () => {
  const plan = planSteps({ text: 'x' });
  const res = screenCandidates(plan, { evidence: [] });
  const retrieve = res.kept.find((s) => s.kind === 'retrieve');
  assert.equal(retrieve.degraded, true);
});

test('compileSteps reports unmapped kinds', () => {
  const plan = planSteps({ text: 'x' });
  const { calls, errors } = compileSteps(plan, {
    services: { plan: { service: 'svc.plan' }, retrieve: { service: 'svc.retrieve' } },
  });
  assert.equal(calls.length, 2);
  assert.equal(errors.length, 4);
  assert.equal(errors[0].reason, 'no-service-mapping');
});

test('scheduleExecution serializes on single-capacity resource', () => {
  const calls = [
    { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
    { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
  ];
  const { schedule, makespan } = scheduleExecution(calls, {
    resources: { heater: { capacity: 1 } },
    durations: { execute: 100 },
  });
  assert.equal(schedule[0].start, 0);
  assert.equal(schedule[1].start, 100);
  assert.equal(makespan, 200);
});

test('scheduleExecution parallelizes on capacity 2', () => {
  const calls = [
    { stepId: 'a', kind: 'execute', args: { required: ['pipette'] } },
    { stepId: 'b', kind: 'execute', args: { required: ['pipette'] } },
  ];
  const { schedule, makespan } = scheduleExecution(calls, {
    resources: { pipette: { capacity: 2 } },
    durations: { execute: 50 },
  });
  assert.equal(schedule[0].start, 0);
  assert.equal(schedule[1].start, 0);
  assert.equal(makespan, 50);
});

test('scheduleExecution flags unknown resource', () => {
  const calls = [{ stepId: 'a', kind: 'execute', args: { required: ['ghost'] } }];
  const { conflicts } = scheduleExecution(calls, { resources: {} });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].reason, 'unknown-resource');
});

test('scheduleExecution reroutes contention to a free equivalent instrument', () => {
  const calls = [
    { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
    { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
  ];
  const { schedule, substitutions, makespan } = scheduleExecution(calls, {
    resources: {
      heater: { capacity: 1, equivalent: ['thermalCycler'] },
      thermalCycler: { capacity: 1 },
    },
    durations: { execute: 100 },
  });
  const b = schedule.find((s) => s.stepId === 'b');
  assert.ok(b.resources.includes('thermalCycler'));
  assert.ok(!b.resources.includes('heater'));
  assert.equal(b.start, 0);
  assert.ok(substitutions.some((s) => s.stepId === 'b' && s.from === 'heater' && s.to === 'thermalCycler'));
  assert.equal(makespan, 100);
});

test('scheduleExecution queues without an equivalent instrument', () => {
  const { schedule, makespan } = scheduleExecution(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
    ],
    { resources: { heater: { capacity: 1 } }, durations: { execute: 100 } },
  );
  assert.equal(schedule.find((s) => s.stepId === 'b').start, 100);
  assert.equal(makespan, 200);
});

test('evaluateOutcome satisfied when targets met', () => {
  const plan = planSteps({ text: 'x' }, {
    objectives: [{ metric: 'yield', direction: 'max', target: 0.9 }],
  });
  const r = evaluateOutcome(plan, { yield: 0.95 });
  assert.equal(r.decision, 'satisfied');
  assert.equal(r.unmet.length, 0);
});

test('evaluateOutcome continues when unmet', () => {
  const plan = planSteps({ text: 'x' }, {
    objectives: [{ metric: 'yield', direction: 'max', target: 0.9 }],
  });
  const r = evaluateOutcome(plan, { yield: 0.5 });
  assert.equal(r.decision, 'continue');
  assert.equal(r.unmet[0].metric, 'yield');
});

test('evaluateOutcome stops at budget', () => {
  const plan = planSteps({ text: 'x' }, {
    objectives: [{ metric: 'yield', direction: 'max', target: 0.9 }],
    limits: { maxIterations: 1 },
  });
  plan.iteration = 1;
  const r = evaluateOutcome(plan, { yield: 0.5 });
  assert.equal(r.decision, 'stop-budget');
});

test('evaluateOutcome reports missing result', () => {
  const plan = planSteps({ text: 'x' }, {
    objectives: [{ metric: 'yield', direction: 'max', target: 0.9 }],
  });
  const r = evaluateOutcome(plan, {});
  assert.equal(r.unmet[0].reason, 'missing-result');
});

test('proposeHypotheses maps yield to dimensions', () => {
  const h = proposeHypotheses([{ metric: 'yield' }]);
  assert.ok(h.length >= 2);
  assert.ok(h.every((x) => x.metric === 'yield'));
  assert.ok(h.some((x) => x.dimension === 'reagent-concentration'));
});

test('proposeHypotheses handles unknown metric', () => {
  const h = proposeHypotheses([{ metric: 'viscosity' }]);
  assert.equal(h[0].dimension, 'unspecified');
});

test('proposeHypotheses rejects non-array', () => {
  assert.throws(() => proposeHypotheses('x'), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 宿主自测路径不传 options（role 仅在提供时交叉核对）；服务必须来自已安装实例，
// 不能在检查里再次 apply 同一插件或构造假 ctx。
export async function runtimeCheck(ctx, assert, { role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host ctx must expose reflect.get()');

  const svc = ctx.reflect.get('autodnaOrchestratorService');
  assert.ok(svc, 'autodnaOrchestratorService must be provided by the installed plugin');
  for (const method of ['plan', 'screen', 'compile', 'schedule', 'evaluate', 'hypotheses', 'snapshot', 'advance']) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}()`);
  }

  const GOAL = 'enzymatic de novo DNA synthesis of 3-GTGTGTGT-5';
  const plan = svc.plan(
    { text: GOAL },
    {
      objectives: [
        { metric: 'yield', direction: 'max', target: 0.98, priority: 0 },
        { metric: 'time', direction: 'min', target: 120, priority: 1 },
      ],
      requiredResources: ['pipette', 'thermalCycler'],
    },
  );
  assert.equal(plan.steps.length, 6);
  assert.equal(plan.iteration, 0);

  const blocked = svc.screen([{ id: 'lit-1', supports: ['retrieve'], confidence: 0.8 }], { pipette: 1 });
  assert.equal(blocked.rejected.length, 1);
  assert.deepEqual(blocked.rejected[0].missing, ['thermalCycler']);

  const compiled = svc.compile({
    plan: { service: 'svc.plan' },
    retrieve: { service: 'svc.retrieve' },
    checkResources: { service: 'svc.check' },
    generateCode: { service: 'svc.code' },
    execute: { service: 'svc.exec' },
    validate: { service: 'svc.validate' },
  });
  assert.equal(compiled.calls.length, 6);
  assert.equal(compiled.errors.length, 0);

  const sched = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['thermalCycler'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['thermalCycler'] } },
    ],
    { resources: { thermalCycler: { capacity: 1 } } },
    { execute: 10 },
  );
  assert.equal(sched.makespan, 20);

  const reroute = svc.schedule(
    [
      { stepId: 'a', kind: 'execute', args: { required: ['heater'] } },
      { stepId: 'b', kind: 'execute', args: { required: ['heater'] } },
    ],
    {
      resources: {
        heater: { capacity: 1, equivalent: ['thermalCycler'] },
        thermalCycler: { capacity: 1 },
      },
    },
    { execute: 100 },
  );
  const rerouted = reroute.schedule.find((s) => s.stepId === 'b');
  assert.ok(rerouted.resources.includes('thermalCycler') && !rerouted.resources.includes('heater'));
  assert.equal(reroute.makespan, 100);
  assert.ok(reroute.substitutions.some((s) => s.stepId === 'b'));

  const evalRes = svc.evaluate({ yield: 0.5, time: 300 });
  assert.equal(evalRes.decision, 'continue');
  assert.deepEqual(evalRes.unmet.map((u) => u.metric).sort(), ['time', 'yield']);
  const hyps = svc.hypotheses();
  assert.ok(hyps.filter((h) => h.metric === 'yield').length >= 3);
  assert.ok(hyps.some((h) => h.metric === 'time'));

  // 迭代闭环：真实服务推进 iteration 后 stop-budget 可达。
  svc.plan(
    { text: 'iterative synthesis optimization' },
    { objectives: [{ metric: 'yield', direction: 'max', target: 0.99, priority: 0 }], limits: { maxIterations: 1 } },
  );
  assert.equal(svc.evaluate({ yield: 0.4 }).decision, 'continue');
  svc.advance();
  assert.equal(svc.snapshot().plan.iteration, 1);
  const stopped = svc.evaluate({ yield: 0.4 });
  assert.equal(stopped.decision, 'stop-budget');
  assert.equal(stopped.maxIterations, 1);

  // 拒绝路径：非法输入必须显式报错，未映射服务必须报告而不是伪造调用。
  assert.throws(() => svc.plan({ text: '   ' }), TypeError);
  assert.throws(() => svc.schedule('not-an-array'), TypeError);
  const unmapped = svc.compile({});
  assert.equal(unmapped.calls.length, 0);
  assert.equal(unmapped.errors.length, svc.snapshot().plan.steps.length);
  assert.ok(unmapped.errors.every((e) => e.reason === 'no-service-mapping'));

  // 真实 prompt 组装包含带前缀的上下文，并随计划/判定变化。
  assert.equal(typeof ctx.systemPrompt.assemble, 'function');
  const assembled = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
  const entry = contexts.find((c) => c.name === 'autodnaOrchestratorState');
  assert.ok(entry, 'orchestration context must appear in assembled prompt');
  assert.equal(typeof entry.text, 'string');
  assert.ok(entry.text.includes('iterative synthesis optimization'));
  assert.match(entry.text, /stop-budget/);
}