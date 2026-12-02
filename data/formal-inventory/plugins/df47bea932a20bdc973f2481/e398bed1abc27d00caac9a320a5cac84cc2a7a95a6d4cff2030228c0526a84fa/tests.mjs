// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planObjective,
  buildExecutionQueue,
  evaluateCheckpoints,
  admitTool,
  runOrchestrationLoop,
  detectRepeatedCalls,
  apply,
} from './index.mjs';

const MODULES = [
  { kind: 'candidate-molecule', id: 'mol', items: ['CEACAM6'] },
  { kind: 'reagent', id: 'rgt', items: ['NK cells'] },
  { kind: 'procedure', id: 'proc', items: ['co-culture'] },
  { kind: 'materials', id: 'mat', items: ['96-well plate'] },
  { kind: 'instrument-setting', id: 'inst', items: ['37C'] },
  { kind: 'qc-checkpoint', id: 'qc1', items: ['viability >= 0.8'] },
];

test('planObjective groups modules by kind and preserves order', () => {
  const plan = planObjective('NK resistance screen', MODULES);
  assert.equal(plan.objective, 'NK resistance screen');
  assert.deepEqual(plan.order, ['mol', 'rgt', 'proc', 'mat', 'inst', 'qc1']);
  assert.deepEqual(plan.byKind['candidate-molecule'], ['mol']);
  assert.deepEqual(plan.qcCheckpoints, ['qc1']);
});

test('planObjective rejects empty objective and unknown kind', () => {
  assert.throws(() => planObjective('', MODULES), TypeError);
  assert.throws(() => planObjective('x', [{ kind: 'bogus' }]), RangeError);
  assert.throws(() => planObjective('x', []), TypeError);
});

test('planObjective rejects duplicate module ids', () => {
  assert.throws(
    () => planObjective('x', [{ kind: 'reagent', id: 'a' }, { kind: 'procedure', id: 'a' }]),
    RangeError,
  );
});

test('buildExecutionQueue skips qc checkpoints', () => {
  const plan = planObjective('x', MODULES);
  const q = buildExecutionQueue(plan);
  assert.equal(q.total, 5);
  assert.ok(q.steps.every((s) => s.kind !== 'qc-checkpoint'));
  assert.equal(q.steps[0].stepId, 'step:mol');
});

test('evaluateCheckpoints accepts when all required pass', () => {
  const res = evaluateCheckpoints(
    [{ id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 }],
    { viability: 0.9 },
  );
  assert.equal(res.passed, true);
  assert.equal(res.decision, 'accept');
});

test('evaluateCheckpoints refines on failure and missing metric', () => {
  const res = evaluateCheckpoints(
    [
      { id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 },
      { id: 'c2', metric: 'signal', comparator: '>', threshold: 10 },
    ],
    { viability: 0.5 },
  );
  assert.equal(res.passed, false);
  assert.equal(res.decision, 'refine');
  assert.deepEqual(res.requiredFailures, ['c1', 'c2']);
});

test('evaluateCheckpoints ignores optional failures', () => {
  const res = evaluateCheckpoints(
    [{ id: 'c1', metric: 'x', comparator: '>=', threshold: 1, required: false }],
    { x: 0 },
  );
  assert.equal(res.passed, true);
});

test('evaluateCheckpoints rejects invalid comparator and threshold', () => {
  assert.throws(() => evaluateCheckpoints([{ id: 'c', metric: 'm', comparator: '~', threshold: 1 }], {}), RangeError);
  assert.throws(() => evaluateCheckpoints([{ id: 'c', metric: 'm', threshold: 'x' }], {}), TypeError);
});

test('admitTool adds a new tool and rejects duplicates', () => {
  const ocean = { tools: [] };
  const r1 = admitTool(ocean, { name: 'enrich', capability: 'pathway enrichment', inputs: ['genes'], outputs: ['terms'] });
  assert.equal(r1.admitted, true);
  assert.equal(r1.ocean.tools.length, 1);
  const r2 = admitTool(r1.ocean, { name: 'enrich', capability: 'dup', inputs: ['a'], outputs: ['b'] });
  assert.equal(r2.admitted, false);
  assert.equal(r2.ocean.tools.length, 1);
});

test('admitTool rejects missing inputs/outputs', () => {
  assert.throws(() => admitTool({ tools: [] }, { name: 't', capability: 'c', inputs: [], outputs: ['o'] }), TypeError);
  assert.throws(() => admitTool({ tools: [] }, { name: 't', capability: 'c', inputs: ['i'] }), TypeError);
});

test('runOrchestrationLoop accepts when checkpoints satisfied in round 0', () => {
  const plan = planObjective('x', MODULES);
  const loop = runOrchestrationLoop({
    plan,
    checkpoints: [{ id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 }],
    rounds: [{ results: { viability: 0.95 } }],
    maxRounds: 4,
  });
  assert.equal(loop.decision, 'accept');
  assert.equal(loop.roundsUsed, 1);
  assert.equal(loop.stoppedReason, 'checkpoints-satisfied');
});

test('runOrchestrationLoop refines across rounds and stops at maxRounds', () => {
  const plan = planObjective('x', MODULES);
  const loop = runOrchestrationLoop({
    plan,
    checkpoints: [{ id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 }],
    rounds: [{ results: { viability: 0.2 } }, { results: { viability: 0.4 } }],
    maxRounds: 2,
  });
  assert.equal(loop.decision, 'refine');
  assert.equal(loop.roundsUsed, 2);
  assert.equal(loop.stoppedReason, 'max-rounds-reached');
  assert.equal(loop.history.length, 2);
});

test('runOrchestrationLoop rejects invalid maxRounds', () => {
  const plan = planObjective('x', MODULES);
  assert.throws(() => runOrchestrationLoop({ plan, checkpoints: [], rounds: [], maxRounds: 0 }), RangeError);
  assert.throws(() => runOrchestrationLoop({ plan, checkpoints: [], rounds: [], maxRounds: 99 }), RangeError);
});

test('detectRepeatedCalls flags identical calls at threshold', () => {
  const r = detectRepeatedCalls(['a', 'a', 'a', 'b'], 3);
  assert.equal(r.hasRepeats, true);
  assert.equal(r.repeated[0].key, 'a');
  assert.equal(r.repeated[0].count, 3);
});

test('detectRepeatedCalls returns empty when below threshold', () => {
  const r = detectRepeatedCalls(['a', 'b'], 3);
  assert.equal(r.hasRepeats, false);
});

test('apply registers a prefixed service and prompt section', () => {
  const sections = [];
  const provided = {};
  const ctx = {
    provide(k, v) { provided[k] = v; },
    systemPrompt: { section(s) { sections.push(s); } },
  };
  const svc = apply(ctx, {});
  assert.ok(provided['labos-orchestrator.service']);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'labos-orchestrator.state');
  assert.equal(typeof sections[0].text, 'function');
  svc.plan('goal', MODULES);
  const text = sections[0].text();
  assert.match(text, /objective: goal/);
  assert.match(text, /tool ocean size: 0/);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  const svc = ctx['labos-orchestrator.service'];
  assert.ok(svc, 'orchestrator service must be provided on the real ctx');

  const plan = svc.plan('runtime goal', MODULES);
  assert.equal(plan.objective, 'runtime goal');
  assert.deepEqual(plan.qcCheckpoints, ['qc1']);

  const queue = svc.getQueue();
  assert.equal(queue.total, 5);

  const evalRes = svc.evaluate(
    [{ id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 }],
    { viability: 0.1 },
  );
  assert.equal(evalRes.decision, 'refine');

  const admitted = svc.admitTool({ name: 'rt-tool', capability: 'runtime check', inputs: ['x'], outputs: ['y'] });
  assert.equal(admitted.admitted, true);
  assert.equal(svc.getOcean().tools.length, 1);

  const dup = svc.admitTool({ name: 'rt-tool', capability: 'dup', inputs: ['x'], outputs: ['y'] });
  assert.equal(dup.admitted, false);

  const loop = svc.run({
    plan,
    checkpoints: [{ id: 'c1', metric: 'viability', comparator: '>=', threshold: 0.8 }],
    rounds: [{ results: { viability: 0.9 } }],
    maxRounds: 3,
  });
  assert.equal(loop.decision, 'accept');
  assert.equal(loop.roundsUsed, 1);

  assert.throws(() => svc.plan('', MODULES), TypeError);
  assert.throws(() => svc.evaluate([{ id: 'c', metric: 'm', comparator: '~', threshold: 1 }], {}), RangeError);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const texts = (assembled.sections || []).map((s) => (typeof s.text === 'string' ? s.text : '')).join('\n');
    assert.match(texts, /LabOS-style orchestration state/);
    assert.match(texts, /objective: runtime goal/);
  }
}
