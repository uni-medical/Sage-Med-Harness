// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __internals,
} from './index.mjs';

const {
  CAPABILITY_CATEGORIES,
  OBJECT_KINDS,
  createObjectStore,
  createRegistry,
  createOrchestrator,
  selectNextOperation,
  requirementsSatisfied,
  scoreOperation,
  normalizeGoal,
  normalizeOperation,
} = __internals;

const SERVICE_KEY = 'drugharnessOrchestration';

function makeOp(overrides = {}) {
  return {
    name: 'op-a',
    category: 'molecular-processing-and-property-assessment',
    description: 'compute property',
    contract: { inputs: ['smiles'], outputs: ['property'] },
    requires: [],
    produces: [],
    cost: 1,
    run: async () => ({ objects: [] }),
    ...overrides,
  };
}

// Services are read through the host reflection layer; a minimal test ctx that
// only implements provide() is still supported through the plain property.
function readService(ctx, key) {
  const reflected = ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(key) : undefined;
  return reflected ?? (ctx ? ctx[key] : undefined);
}

test('plugin exports name, inject and apply', () => {
  assert.equal(name, 'drugharness-orchestration');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('capability categories are the ten documented groups', () => {
  assert.equal(CAPABILITY_CATEGORIES.length, 10);
  // Category ids are a public contract for callers registering operations, so
  // the exact spelling of all ten is pinned here.
  assert.deepEqual([...CAPABILITY_CATEGORIES], [
    'biomedical-evidence-retrieval',
    'target-identity-and-structural-data',
    'receptor-ligand-and-pocket-preparation',
    'interaction-and-pharmacophore-analysis',
    'compound-sources-and-activity-evidence',
    'molecular-generation-and-fragment-linking',
    'docking-rescoring-and-binding-prediction',
    'molecular-processing-and-property-assessment',
    'molecular-editing-and-optimization-proposals',
    'retrosynthetic-analysis',
  ]);
  assert.ok(CAPABILITY_CATEGORIES.includes('docking-rescoring-and-binding-prediction'));
  assert.ok(CAPABILITY_CATEGORIES.includes('retrosynthetic-analysis'));
});

test('object store registers, gets and lists by kind and tag', () => {
  const store = createObjectStore();
  const a = store.register('candidate', { smiles: 'CCO' }, { tags: ['input'] });
  const b = store.register('prediction', { qed: 0.5 }, { tags: ['input', 'score'] });
  assert.equal(store.size(), 2);
  assert.equal(store.get(a.id).payload.smiles, 'CCO');
  assert.deepEqual(store.list({ kind: 'prediction' }).map((r) => r.id), [b.id]);
  assert.deepEqual(store.list({ tag: 'input' }).map((r) => r.id), [a.id, b.id]);
  assert.equal(store.has(a.id), true);
  assert.equal(store.has('missing'), false);
});

test('object store rejects duplicate ids and unknown kinds', () => {
  const store = createObjectStore();
  store.register('candidate', { smiles: 'CCO' }, { id: 'fixed' });
  assert.throws(() => store.register('candidate', { smiles: 'CCC' }, { id: 'fixed' }), /already registered/);
  assert.throws(() => store.register('not-a-kind', {}), /object kind must be one of/);
  assert.throws(() => store.get('nope'), /unknown object id/);
});

test('registry rejects unknown categories and duplicate names', () => {
  const registry = createRegistry();
  registry.add(makeOp());
  assert.throws(() => registry.add(makeOp()), /already registered/);
  assert.throws(() => registry.add(makeOp({ name: 'op-b', category: 'nope' })), /operation.category must be one of/);
  assert.throws(() => registry.add(makeOp({ name: 'op-c', run: undefined })), /run must be a function/);
});

test('normalizeOperation rejects empty contract', () => {
  assert.throws(
    () => normalizeOperation(makeOp({ contract: { inputs: [], outputs: [] } })),
    /at least one input or output/,
  );
});

test('normalizeGoal validates maxSteps', () => {
  assert.deepEqual(normalizeGoal({ objective: 'optimize qed' }), {
    objective: 'optimize qed',
    constraints: [],
    maxSteps: 8,
  });
  assert.throws(() => normalizeGoal({ objective: 'x', maxSteps: 0 }), /positive integer/);
  assert.throws(() => normalizeGoal({ objective: '' }), /non-empty string/);
});

test('requirementsSatisfied checks store membership', () => {
  const store = createObjectStore();
  const op = normalizeOperation(makeOp({ requires: ['a', 'b'] }));
  assert.equal(requirementsSatisfied(op, store), false);
  store.register('candidate', {}, { id: 'a' });
  assert.equal(requirementsSatisfied(op, store), false);
  store.register('candidate', {}, { id: 'b' });
  assert.equal(requirementsSatisfied(op, store), true);
});

test('scoreOperation prefers objective keyword matches and penalizes already-produced outputs', () => {
  const store = createObjectStore();
  // A single shared objective token keeps keyword credit equal (one match for
  // the docking operation, none for the unrelated one), so the -3 penalty for
  // an already-produced output is what must decide both orderings below.
  const goal = normalizeGoal({ objective: 'docking', constraints: [] });
  const docking = normalizeOperation(makeOp({
    name: 'dock',
    category: 'docking-rescoring-and-binding-prediction',
    description: 'docking score prediction',
    produces: ['pose'],
  }));
  const unrelated = normalizeOperation(makeOp({ name: 'retro', category: 'retrosynthetic-analysis', description: 'routes' }));
  const before = scoreOperation(docking, goal, store);
  const unrelatedBefore = scoreOperation(unrelated, goal, store);
  assert.ok(before > unrelatedBefore, 'the objective keyword match must raise the score');
  store.register('prediction', {}, { id: 'pose' });
  const after = scoreOperation(docking, goal, store);
  assert.ok(after < scoreOperation(unrelated, goal, store), 'an already-produced output must be penalized below the unrelated operation');
  assert.equal(before - after, 3, 'the already-produced output penalty is the documented -3');
});

test('selectNextOperation returns null when nothing is applicable', () => {
  const registry = createRegistry();
  registry.add(makeOp({ requires: ['missing'] }));
  const store = createObjectStore();
  const goal = normalizeGoal({ objective: 'x' });
  assert.equal(selectNextOperation(registry, goal, store, new Set()), null);
});

test('runGoal executes operations, registers outputs and records trajectory', async () => {
  const orchestrator = createOrchestrator();
  orchestrator.registry.add(makeOp({
    name: 'seed',
    category: 'compound-sources-and-activity-evidence',
    description: 'seed candidate',
    contract: { inputs: [], outputs: ['candidate'] },
    produces: ['seed-candidate'],
    run: async () => ({
      objects: [{ kind: 'candidate', id: 'seed-candidate', payload: { smiles: 'CCO' }, tags: ['seed'] }],
    }),
  }));
  orchestrator.registry.add(makeOp({
    name: 'score',
    category: 'molecular-processing-and-property-assessment',
    description: 'score candidate',
    contract: { inputs: ['candidate'], outputs: ['prediction'] },
    requires: ['seed-candidate'],
    run: async ({ inputs }) => ({
      objects: [{ kind: 'prediction', id: 'seed-score', payload: { qed: 0.42, from: inputs[0].id } }],
    }),
  }));
  orchestrator.registry.add(makeOp({
    name: 'deliver',
    category: 'molecular-editing-and-optimization-proposals',
    description: 'deliver',
    contract: { inputs: ['prediction'], outputs: ['deliverable'] },
    requires: ['seed-score'],
    run: async () => ({ objects: [{ kind: 'deliverable', id: 'final', payload: { ok: true } }] }),
  }));
  const trajectory = await orchestrator.runGoal({ objective: 'score candidate', maxSteps: 5 });
  // Every registered operation ran and was not re-selected; the budget was not
  // reached, so the loop ends because the operation set is exhausted.
  assert.equal(trajectory.stopReason, 'no-applicable-operation');
  assert.equal(trajectory.steps.length, 3);
  assert.deepEqual(trajectory.steps.map((s) => s.operation), ['seed', 'score', 'deliver']);
  assert.ok(trajectory.steps.every((s) => s.status === 'ok'));
  assert.deepEqual(trajectory.steps[1].inputIds, ['seed-candidate']);
  assert.deepEqual(trajectory.steps[1].registeredIds, ['seed-score']);
  assert.deepEqual(trajectory.deliverableIds, ['final']);
  assert.equal(orchestrator.store.get('seed-score').payload.from, 'seed-candidate');
  assert.equal(orchestrator.store.get('seed-score').source, 'score');
  assert.equal(orchestrator.store.get('seed-score').createdAtStep, 1);
  assert.equal(orchestrator.trajectories().length, 1);
});

test('runGoal reports max-steps only when the step budget is exhausted', async () => {
  const orchestrator = createOrchestrator();
  // Two applicable operations, but a one-step budget: the loop must report
  // max-steps rather than the no-applicable-operation reason it uses once the
  // operation set is exhausted.
  orchestrator.registry.add(makeOp({
    name: 'only',
    contract: { inputs: [], outputs: ['candidate'] },
    run: async () => ({ objects: [] }),
  }));
  orchestrator.registry.add(makeOp({
    name: 'second',
    contract: { inputs: [], outputs: ['candidate'] },
    run: async () => ({ objects: [] }),
  }));
  const trajectory = await orchestrator.runGoal({ objective: 'x', maxSteps: 1 });
  assert.equal(trajectory.steps.length, 1);
  assert.equal(trajectory.steps[0].operation, 'only');
  assert.equal(trajectory.stopReason, 'max-steps');
  // The unused operation was still applicable; only the budget blocked it.
  const next = selectNextOperation(orchestrator.registry, trajectory.goal, orchestrator.store, new Set(['only']));
  assert.equal(next?.name, 'second');
});

test('runGoal stops on operation error and records it', async () => {
  const orchestrator = createOrchestrator();
  orchestrator.registry.add(makeOp({
    name: 'boom',
    run: async () => {
      throw new Error('tool failed');
    },
  }));
  const trajectory = await orchestrator.runGoal({ objective: 'x', maxSteps: 3 });
  assert.equal(trajectory.stopReason, 'operation-error');
  assert.equal(trajectory.steps[0].status, 'error');
  assert.match(trajectory.steps[0].observation.error, /tool failed/);
});

test('runGoal stops when no applicable operation remains', async () => {
  const orchestrator = createOrchestrator();
  orchestrator.registry.add(makeOp({ name: 'only', requires: ['missing'] }));
  const trajectory = await orchestrator.runGoal({ objective: 'x', maxSteps: 3 });
  assert.equal(trajectory.stopReason, 'no-applicable-operation');
  assert.equal(trajectory.steps.length, 0);
});

test('apply registers service and prompt context on a minimal ctx', () => {
  const provided = new Map();
  const contexts = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: {
      context: (spec) => contexts.push(spec),
    },
  };
  const orchestrator = apply(ctx, { operations: [makeOp()] });
  assert.equal(provided.get(SERVICE_KEY), orchestrator);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'drugharness-orchestration-state');
  assert.equal(typeof contexts[0].text, 'function');
  assert.match(contexts[0].text(), /operations=1/);
  // The context provider is live: registering another operation changes the text.
  orchestrator.registry.add(makeOp({ name: 'op-b' }));
  assert.match(contexts[0].text(), /operations=2/);
  assert.equal(contexts[0].text(), orchestrator.describeState());
});

test('apply rejects non-object config', () => {
  assert.throws(() => apply({}, null), /config must be an object/);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'runtime ctx is required');
  const service = readService(ctx, SERVICE_KEY);
  assert.ok(service, 'drugharnessOrchestration service must be provided');
  assert.equal(typeof service.runGoal, 'function');
  assert.equal(typeof service.describeState, 'function');
  assert.equal(typeof service.trajectories, 'function');

  // Real host prompt registry: the registered context must expose the live state.
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'runtimeCheck needs the real systemPrompt service');
  const assemblyBefore = await ctx.systemPrompt.assemble({});
  const contextBefore = (assemblyBefore.contexts ?? []).find((entry) => entry.name === 'drugharness-orchestration-state');
  assert.ok(contextBefore, 'prompt context must be registered in the real host');
  assert.equal(contextBefore.text, service.describeState(), 'prompt context must equal the live orchestrator state');

  const before = service.store.size();
  service.registry.add({
    name: 'runtime-seed',
    category: 'compound-sources-and-activity-evidence',
    description: 'runtime seed candidate',
    contract: { inputs: [], outputs: ['candidate'] },
    produces: ['runtime-candidate'],
    run: async () => ({
      objects: [{ kind: 'candidate', id: 'runtime-candidate', payload: { smiles: 'CCO' }, tags: ['runtime'] }],
    }),
  });
  service.registry.add({
    name: 'runtime-score',
    category: 'molecular-processing-and-property-assessment',
    description: 'runtime score candidate',
    contract: { inputs: ['candidate'], outputs: ['prediction'] },
    requires: ['runtime-candidate'],
    run: async ({ inputs }) => ({
      objects: [{ kind: 'prediction', id: 'runtime-score', payload: { from: inputs[0].id } }],
    }),
  });

  const trajectory = await service.runGoal({ objective: 'runtime seed candidate', maxSteps: 4 });
  assert.equal(trajectory.steps.length, 2);
  assert.deepEqual(trajectory.steps.map((s) => s.operation), ['runtime-seed', 'runtime-score']);
  assert.equal(service.store.size(), before + 2);
  assert.equal(service.store.get('runtime-score').payload.from, 'runtime-candidate');

  assert.throws(() => service.store.get('runtime-missing'), /unknown object id/);
  assert.throws(
    () => service.registry.add({ name: 'bad', category: 'not-a-category', contract: { inputs: ['x'] }, run: async () => ({}) }),
    /operation.category must be one of/,
  );

  const promptText = service.describeState();
  assert.match(promptText, /runtime-candidate/);
  assert.match(promptText, /lastTrajectory steps=2/);

  // State changed after the goal, so the live context must follow it.
  const assemblyAfter = await ctx.systemPrompt.assemble({});
  const contextAfter = (assemblyAfter.contexts ?? []).find((entry) => entry.name === 'drugharness-orchestration-state');
  assert.ok(contextAfter, 'prompt context must stay registered after state changes');
  assert.equal(contextAfter.text, service.describeState());
  assert.match(contextAfter.text, /runtime-candidate/);
  assert.match(contextAfter.text, /lastTrajectory steps=2/);
}