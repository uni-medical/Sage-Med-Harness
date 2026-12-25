// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  computeLegalActionKeys,
  buildDistribution,
  sampleDistribution,
  selectLegalAction
} from './index.mjs';

const FIXTURE = {
  state: { currentContainer: 'v1' },
  edges: [{ from: 'v1', to: 'v2' }],
  weights: [
    { action: { container: 'v2', tool: 'lab' }, weight: 50 },
    { action: { container: 'v2', tool: 'scan' }, weight: 30 },
    { action: { container: 'v9', tool: 'external' }, weight: 20 },
    { action: { earlyExit: true }, weight: 10 }
  ]
};

function near(actual, expected) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 1e-12, `expected ${expected}, got ${actual}`);
}

function isMemberOfLegalSet(action) {
  if (action && action.earlyExit === true) return true;
  return action && action.container === 'v2' && (action.tool === 'lab' || action.tool === 'scan');
}

test('plugin interface', () => {
  assert.equal(name, 'mask-legal-action-sampling');
  assert.ok(inject.includes('tools'));
  assert.ok(inject.includes('agents'));
  assert.equal(typeof apply, 'function');
});

test('positive', () => {
  const selected = selectLegalAction({ ...FIXTURE, draw: 0.8 });
  assert.deepEqual(selected.action, { container: 'v2', tool: 'scan' });
  near(selected.probability, 30 / 90);
  assert.equal(selected.distribution[2].probability, 0);
  near(selected.distribution[0].probability, 50 / 90);
  near(selected.distribution[1].probability, 30 / 90);
  near(selected.distribution[3].probability, 10 / 90);
  for (let step = 0; step < 100; step += 1) {
    const drawn = selectLegalAction({ ...FIXTURE, draw: step / 100 });
    assert.ok(isMemberOfLegalSet(drawn.action), `sampled infeasible action at draw ${step / 100}`);
    assert.ok(drawn.probability > 0);
  }
  assert.ok(Math.abs(selected.distribution.reduce((sum, row) => sum + row.probability, 0) - 1) < 1e-12);
});

test('negative', () => {
  const selected = selectLegalAction({ ...FIXTURE, draw: 0.8, maskEnabled: false });
  assert.deepEqual(selected.action, { container: 'v9', tool: 'external' });
  near(selected.probability, 20 / 110);
  assert.ok(selected.distribution[2].probability > 0);
  near(selected.distribution[2].probability, 20 / 110);
});

test('early exit remains legal without outgoing edges', () => {
  const selected = selectLegalAction({
    state: { currentContainer: 'v1' },
    edges: [],
    weights: [
      { action: { container: 'v2', tool: 'lab' }, weight: 100 },
      { action: { earlyExit: true }, weight: 1 }
    ],
    draw: 0.5
  });
  assert.deepEqual(selected.action, { earlyExit: true });
  assert.equal(selected.distribution[0].probability, 0);
  near(selected.probability, 1);
});

test('custom early-exit identifier is legal', () => {
  const selected = selectLegalAction({
    state: { currentContainer: 'v1' },
    edges: [],
    weights: [
      { action: { kind: 'STOP' }, weight: 1 },
      { action: { container: 'v9', tool: 'external' }, weight: 100 }
    ],
    earlyExitAction: { kind: 'STOP' },
    draw: 0
  });
  assert.deepEqual(selected.action, { kind: 'STOP' });
  near(selected.probability, 1);
});

test('legal-key construction and unmasked baseline', () => {
  const keys = computeLegalActionKeys(FIXTURE.state, FIXTURE.edges, FIXTURE.weights);
  assert.equal(keys.length, 3);
  const baseline = buildDistribution(FIXTURE.weights, [], false);
  assert.ok(baseline[2].probability > 0);
  const sampled = sampleDistribution([
    { action: { container: 'v2', tool: 'a' }, probability: 0 },
    { action: { container: 'v2', tool: 'b' }, probability: 0.5 },
    { action: { container: 'v2', tool: 'c' }, probability: 0.5 }
  ], () => 0.5);
  assert.deepEqual(sampled.action, { container: 'v2', tool: 'c' });
});

test('invalid inputs and impossible legal distributions are rejected', () => {
  assert.throws(() => selectLegalAction({ state: { currentContainer: '' }, edges: [], weights: [{ action: { earlyExit: true }, weight: 1 }], draw: 0 }));
  assert.throws(() => selectLegalAction({ state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { earlyExit: true }, weight: -1 }], draw: 0 }));
  assert.throws(() => selectLegalAction({ state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { container: 'v2', tool: 'x' }, weight: 1 }], draw: 0 }));
  assert.throws(() => selectLegalAction({ state: { currentContainer: 'v1' }, edges: [], weights: [{ action: { earlyExit: true }, weight: 1 }, { action: { earlyExit: true }, weight: 1 }], draw: 0 }));
  assert.throws(() => selectLegalAction({ ...FIXTURE, draw: 1 }));
  assert.throws(() => sampleDistribution([{ action: { earlyExit: true }, probability: 1 }], () => 1));
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('maskLegalAction');
  assert.ok(service && typeof service.select === 'function', 'maskLegalAction service must be registered');

  const input = {
    state: { currentContainer: 'v1' },
    edges: [{ from: 'v1', to: 'v2' }],
    weights: [
      { action: { container: 'v2', tool: 'lab' }, weight: 50 },
      { action: { container: 'v2', tool: 'scan' }, weight: 30 },
      { action: { container: 'v9', tool: 'external' }, weight: 20 },
      { action: { earlyExit: true }, weight: 10 }
    ],
    draw: 0.8
  };

  const serviceSelected = service.select(input);
  assert.deepEqual(serviceSelected.action, { container: 'v2', tool: 'scan' });
  assert.equal(serviceSelected.distribution[2].probability, 0);
  const unmaskedSelected = service.select({ ...input, maskEnabled: false });
  assert.deepEqual(unmaskedSelected.action, { container: 'v9', tool: 'external' });
  assert.ok(unmaskedSelected.distribution[2].probability > 0);

  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: 'mask_legal_action_sample', arguments: JSON.stringify(input) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool call result missing');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.deepEqual(item.value.action, { container: 'v2', tool: 'scan' });
  assert.equal(item.value.distribution[2].probability, 0);

  const baseline = buildDistribution(input.weights, [], false);
  assert.ok(baseline[2].probability > 0, 'unmasked baseline must give the infeasible transition positive probability');

  let created = null;
  try {
    const sessionId = `mask-legal-action-${globalThis.crypto.randomUUID()}`;
    created = await ctx.agents.create({ sessionId, signal: new AbortController().signal });
    assert.ok(created && created.agent, 'ctx.agents.create must return an agent');
    assert.equal(typeof created.agent.maskLegalActionSample, 'function');
    const hooked = created.agent.maskLegalActionSample(input);
    assert.deepEqual(hooked.action, { container: 'v2', tool: 'scan' });
    assert.equal(hooked.distribution[2].probability, 0);
  } finally {
    if (created && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}