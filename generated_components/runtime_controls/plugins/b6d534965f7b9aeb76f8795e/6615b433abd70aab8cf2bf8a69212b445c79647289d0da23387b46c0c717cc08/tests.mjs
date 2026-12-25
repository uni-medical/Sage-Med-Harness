// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileWorkflow, SERVICE_NAME } from './index.mjs';

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const makeConstraints = () => ({
  allowedTools: ['collect', 'transform', 'publish'],
  requiredOutputs: ['report'],
  interfaces: {
    collect: { requiredArgs: ['kind'], defaults: { kind: 'raw', verbose: true }, outputFields: ['items'] },
    transform: { requiredArgs: ['source', 'mode'], defaults: { mode: 'safe' }, outputFields: ['items'] },
    publish: { requiredArgs: ['items'], outputFields: ['report'] }
  },
  dependencies: [
    { toStep: 'transform', arg: 'source', fromStep: 'ingest', field: 'items' },
    { toStep: 'publish', arg: 'items', fromStep: 'transform', field: 'items' }
  ]
});

test('positive', () => {
  const plan = {
    steps: [
      { id: 'ingest', tool: 'collect', args: { existingValue: 'kept' } },
      { id: 'transform', tool: 'transform' },
      { id: 'publish', tool: 'publish' }
    ]
  };
  const constraints = makeConstraints();
  const before = JSON.stringify(plan);
  const graph = compileWorkflow({ plan, constraints });

  assert.equal(graph.runnable, true);
  assert.equal(graph.issues.length, 0);
  assert.deepEqual(graph.filledDefaults, [
    { stepId: 'ingest', arg: 'kind', value: 'raw' },
    { stepId: 'transform', arg: 'mode', value: 'safe' }
  ]);
  assert.deepEqual(graph.filledLinks, [
    { from: 'ingest', to: 'transform', arg: 'source', field: 'items' },
    { from: 'transform', to: 'publish', arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(graph.nodes[0].args, { existingValue: 'kept', kind: 'raw' });
  assert.equal(has(graph.nodes[0].args, 'verbose'), false);
  assert.deepEqual(graph.nodes[1].args, { mode: 'safe' });
  assert.deepEqual(graph.nodes[1].deps, [{ from: 'ingest', arg: 'source', field: 'items' }]);
  assert.deepEqual(graph.nodes[2].deps, [{ from: 'transform', arg: 'items', field: 'items' }]);
  assert.equal(has(graph.nodes[2], 'args'), false);
  assert.deepEqual(graph.edges, [
    { from: 'ingest', to: 'transform', arg: 'source', field: 'items' },
    { from: 'transform', to: 'publish', arg: 'items', field: 'items' }
  ]);
  assert.deepEqual(graph.bounds, {
    allowedTools: ['collect', 'transform', 'publish'],
    requiredOutputs: ['report']
  });
  assert.equal(JSON.stringify(plan), before);
});

test('negative', () => {
  const plan = {
    steps: [
      { id: 'ingest', tool: 'collect', args: { kind: 'manual' } },
      { id: 'transform', tool: 'transform', args: { source: 'preset', mode: 'manual' } },
      { id: 'publish', tool: 'publish', args: { items: 'preset' } }
    ]
  };
  const constraints = makeConstraints();
  const graph = compileWorkflow({ plan, constraints });

  assert.equal(graph.runnable, true);
  assert.equal(graph.issues.length, 0);
  assert.equal(graph.filledDefaults.length, 0);
  assert.equal(graph.filledLinks.length, 0);
  assert.equal(graph.edges.length, 0);
  assert.deepEqual(graph.nodes[0].args, { kind: 'manual' });
  assert.equal(has(graph.nodes[0].args, 'verbose'), false);
  assert.deepEqual(graph.nodes[1].args, { source: 'preset', mode: 'manual' });
  assert.equal(has(graph.nodes[1], 'deps'), false);
  assert.deepEqual(graph.nodes[2].args, { items: 'preset' });
  assert.equal(has(graph.nodes[2], 'deps'), false);
});

test('unambiguous tool rule fills link', () => {
  const plan = {
    steps: [
      { id: 'a1', tool: 'collect' },
      { id: 'b1', tool: 'transform' }
    ]
  };
  const constraints = {
    interfaces: {
      collect: { requiredArgs: [], outputFields: ['items'] },
      transform: { requiredArgs: ['source', 'mode'], defaults: { mode: 'auto' }, outputFields: ['done'] }
    },
    dependencies: [
      { toTool: 'transform', arg: 'source', fromTool: 'collect', field: 'items' }
    ]
  };
  const graph = compileWorkflow({ plan, constraints });

  assert.equal(graph.runnable, true);
  assert.equal(graph.filledLinks.length, 1);
  assert.equal(graph.filledLinks[0].from, 'a1');
  assert.equal(graph.filledLinks[0].to, 'b1');
  assert.equal(graph.filledLinks[0].arg, 'source');
  assert.deepEqual(graph.nodes[1].deps, [{ from: 'a1', arg: 'source', field: 'items' }]);
  assert.deepEqual(graph.nodes[1].args, { mode: 'auto' });
  assert.equal(has(graph.nodes[0], 'args'), false);
});

test('ambiguous link stays unfilled', () => {
  const plan = {
    steps: [
      { id: 'a', tool: 'collect' },
      { id: 'b', tool: 'collect' },
      { id: 'c', tool: 'transform', args: { mode: 'manual' } }
    ]
  };
  const constraints = {
    interfaces: {
      collect: { requiredArgs: [], outputFields: ['items'] },
      transform: { requiredArgs: ['source', 'mode'], defaults: { mode: 'auto' }, outputFields: ['done'] }
    },
    dependencies: [
      { toStep: 'c', arg: 'source', fromTool: 'collect', field: 'items' }
    ]
  };
  const graph = compileWorkflow({ plan, constraints });

  assert.equal(graph.runnable, false);
  assert.equal(graph.issues.length, 1);
  assert.equal(graph.issues[0].reason, 'ambiguousLink');
  assert.equal(graph.filledLinks.length, 0);
  assert.equal(graph.filledDefaults.length, 0);
  assert.equal(has(graph.nodes[2], 'deps'), false);
  assert.deepEqual(graph.nodes[2].args, { mode: 'manual' });
});

test('missing required arg without default is reported', () => {
  const graph = compileWorkflow({
    plan: { steps: [{ id: 's', tool: 't', args: {} }] },
    constraints: { interfaces: { t: { requiredArgs: ['x'] } } }
  });

  assert.equal(graph.runnable, false);
  assert.equal(graph.filledDefaults.length, 0);
  assert.deepEqual(graph.nodes[0].args, {});
  assert.equal(graph.issues.some(i => i.reason === 'missingRequiredArg'), true);
});

test('dependency cycle is not runnable', () => {
  const plan = {
    steps: [
      { id: 'a', tool: 'a', args: { v: 1 }, deps: [{ from: 'b', arg: 'in', field: 'out' }] },
      { id: 'b', tool: 'b', args: { v: 2 }, deps: [{ from: 'a', arg: 'in', field: 'out' }] }
    ]
  };
  const constraints = {
    interfaces: {
      a: { requiredArgs: ['in'], outputFields: ['out'] },
      b: { requiredArgs: ['in'], outputFields: ['out'] }
    }
  };
  const graph = compileWorkflow({ plan, constraints });

  assert.equal(graph.runnable, false);
  assert.equal(graph.issues.some(i => i.reason === 'dependencyCycle'), true);
});

test('invalid input returns not runnable', () => {
  const g1 = compileWorkflow(null);
  assert.equal(g1.runnable, false);
  assert.equal(g1.issues.some(i => i.reason === 'invalidPlan'), true);

  const g2 = compileWorkflow({ plan: { steps: [] }, constraints: null });
  assert.equal(g2.runnable, false);
  assert.equal(g2.issues.some(i => i.reason === 'invalidConstraints'), true);

  const g3 = compileWorkflow({
    plan: { steps: [{ id: 'x', tool: 't', args: [] }] },
    constraints: { interfaces: { t: { requiredArgs: [] } } }
  });
  assert.equal(g3.runnable, false);
  assert.equal(g3.issues.some(i => i.reason === 'invalidArgs'), true);
});

export async function runtimeCheck(ctx, assert) {
  const compiler = ctx.reflect.get(SERVICE_NAME);
  assert.ok(compiler);
  assert.equal(typeof compiler.compile, 'function');

  const rid = globalThis.crypto.randomUUID();
  const s1 = 'rt-in-' + rid;
  const s2 = 'rt-use-' + rid;
  const plan = {
    steps: [
      { id: s1, tool: 'norm', args: {} },
      { id: s2, tool: 'sum' }
    ]
  };
  const constraints = {
    allowedTools: ['norm', 'sum'],
    interfaces: {
      norm: { requiredArgs: ['mode'], defaults: { mode: 'rtDefault' }, outputFields: ['out'] },
      sum: { requiredArgs: ['source'], outputFields: ['done'] }
    },
    dependencies: [
      { toStep: s2, arg: 'source', fromStep: s1, field: 'out' }
    ]
  };
  const before = JSON.stringify(plan);
  const out = compiler.compile({ plan, constraints });

  assert.equal(out.runnable, true);
  assert.equal(out.issues.length, 0);
  assert.equal(out.filledDefaults.length, 1);
  assert.equal(out.filledDefaults[0].stepId, s1);
  assert.equal(out.filledDefaults[0].arg, 'mode');
  assert.equal(out.nodes[0].args.mode, 'rtDefault');
  assert.equal(out.filledLinks.length, 1);
  assert.equal(out.filledLinks[0].from, s1);
  assert.equal(out.filledLinks[0].to, s2);
  assert.equal(out.nodes[1].deps[0].from, s1);
  assert.equal(out.nodes[1].deps[0].field, 'out');
  assert.equal(JSON.stringify(plan), before);

  const b1 = 'rt-base-' + rid;
  const b2 = 'rt-base2-' + rid;
  const baselinePlan = {
    steps: [
      { id: b1, tool: 'norm', args: { mode: 'manual' } },
      { id: b2, tool: 'sum', args: { source: 'preset' } }
    ]
  };
  const baselineConstraints = {
    allowedTools: ['norm', 'sum'],
    interfaces: constraints.interfaces,
    dependencies: [
      { toStep: b2, arg: 'source', fromStep: b1, field: 'out' }
    ]
  };
  const baseline = compiler.compile({ plan: baselinePlan, constraints: baselineConstraints });
  assert.equal(baseline.runnable, true);
  assert.equal(baseline.issues.length, 0);
  assert.equal(baseline.filledDefaults.length, 0);
  assert.equal(baseline.filledLinks.length, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(baseline.nodes[1], 'deps'), false);
  assert.equal(baseline.nodes[1].args.source, 'preset');
}