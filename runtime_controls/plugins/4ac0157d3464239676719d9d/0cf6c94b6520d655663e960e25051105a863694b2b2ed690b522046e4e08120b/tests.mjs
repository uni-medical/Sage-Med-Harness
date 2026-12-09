// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  retrieveMemories,
  buildPlan,
  executePlan,
  judgeDraft,
  persistMemory,
  runCycle,
  name,
  inject,
  apply,
} from './index.mjs';

function createHost(config) {
  const provided = {};
  const contexts = [];
  const fakeCtx = {
    provide(key, value) {
      provided[key] = value;
    },
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
  };
  const service = apply(fakeCtx, config);
  return { service, provided, contexts };
}

test('name and inject are declared', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('retrieveMemories returns top-K by lexical overlap', () => {
  const memories = [
    { id: 'a', level: 'traj', text: 'breast invasive ductal carcinoma' },
    { id: 'b', level: 'traj', text: 'lung adenocarcinoma' },
    { id: 'c', level: 'traj', text: 'breast lobular carcinoma' },
  ];
  const hits = retrieveMemories({ query: 'breast carcinoma', memories, level: 'traj', topK: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'a');
});

test('retrieveMemories rejects empty query', () => {
  assert.throws(() => retrieveMemories({ query: '', memories: [], level: 'traj' }), TypeError);
});

test('retrieveMemories rejects non-array memories', () => {
  assert.throws(() => retrieveMemories({ query: 'x', memories: null, level: 'traj' }), TypeError);
});

test('buildPlan includes slide and patch steps for wsi', () => {
  const plan = buildPlan({ query: 'q', modalities: ['wsi'], retrieved: [] });
  const keys = plan.map((s) => s.key);
  assert.ok(keys.includes('slide_level_scan'));
  assert.ok(keys.includes('patch_level_screen'));
  assert.ok(keys.includes('draft_report'));
});

test('buildPlan includes omics intent when omics present', () => {
  const plan = buildPlan({ query: 'q', modalities: ['wsi', 'omics'], retrieved: [] });
  const keys = plan.map((s) => s.key);
  assert.ok(keys.includes('omics_intent'));
  assert.ok(keys.includes('cross_modal_intersection'));
});

test('buildPlan respects maxSteps', () => {
  const plan = buildPlan({ query: 'q', modalities: ['wsi', 'omics'], retrieved: [], maxSteps: 2 });
  assert.equal(plan.length, 2);
});

test('executePlan records planned status without executor', () => {
  const records = executePlan({ plan: [{ key: 'a', value: 'b' }] });
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'planned');
});

test('executePlan records done and failed statuses', () => {
  const records = executePlan({
    plan: [{ key: 'a', value: 'b' }, { key: 'c', value: 'd' }],
    stepExecutor: (step) => {
      if (step.key === 'c') throw new Error('boom');
      return { text: 'ok' };
    },
  });
  assert.equal(records[0].status, 'done');
  assert.equal(records[1].status, 'failed');
});

test('executePlan rejects non-array plan', () => {
  assert.throws(() => executePlan({ plan: null }), TypeError);
});

test('judgeDraft passes on strong name match', () => {
  const kb = [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: ['desmoplasia'] }];
  const result = judgeDraft({ draft: 'invasive ductal carcinoma with desmoplasia', knowledgeBase: kb });
  assert.equal(result.verdict, 'pass');
  assert.equal(result.matchedId, 'idc');
});

test('judgeDraft revises on weak match', () => {
  const kb = [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }];
  const result = judgeDraft({ draft: 'unrelated tissue sample', knowledgeBase: kb });
  assert.equal(result.verdict, 'revise');
});

test('judgeDraft revises on empty knowledge base', () => {
  const result = judgeDraft({ draft: 'anything', knowledgeBase: [] });
  assert.equal(result.verdict, 'revise');
  assert.equal(result.matchedId, null);
});

test('judgeDraft rejects non-string draft', () => {
  assert.throws(() => judgeDraft({ draft: 42, knowledgeBase: [] }), TypeError);
});

test('persistMemory appends a record', () => {
  const next = persistMemory({ memories: [], record: { level: 'tip', text: 'check margins' } });
  assert.equal(next.length, 1);
  assert.equal(next[0].level, 'tip');
});

test('persistMemory rejects missing text', () => {
  assert.throws(() => persistMemory({ memories: [], record: { level: 'tip' } }), TypeError);
});

test('runCycle terminates within maxIterations', () => {
  const result = runCycle({
    query: 'breast carcinoma',
    modalities: ['wsi'],
    memories: [],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 2,
    stepExecutor: () => ({ text: 'invasive ductal carcinoma' }),
  });
  assert.ok(result.iterations <= 2);
  assert.equal(result.verdict, 'pass');
});

test('runCycle delegates one execution pass per iteration', () => {
  let calls = 0;
  const result = runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    memories: [],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 2,
    stepExecutor: () => {
      calls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(result.verdict, 'revise');
  assert.equal(calls, 3);
  assert.equal(result.history.length, 3);
});

test('runCycle persists a trajectory memory', () => {
  const result = runCycle({
    query: 'q',
    modalities: ['wsi'],
    memories: [],
    knowledgeBase: [],
    maxIterations: 0,
    stepExecutor: () => ({ text: 'draft' }),
  });
  assert.equal(result.memories.length, 1);
  assert.equal(result.memories[0].level, 'traj');
});

test('runCycle rejects empty query', () => {
  assert.throws(() => runCycle({ query: '', modalities: [] }), TypeError);
});

test('apply registers a prefixed service and prompt context', () => {
  const { service, provided, contexts } = createHost({ maxIterations: 1 });
  assert.ok(provided['pathloop-orchestrator']);
  assert.equal(contexts.length, 1);
  assert.ok(contexts[0].name.startsWith('pathloop-orchestrator'));
  assert.equal(typeof service.runCycle, 'function');
});

test('apply exposes the orchestrator on the root context for real Agent scopes', () => {
  const rootProvided = {};
  const cleanups = [];
  const fakeCtx = {
    root: {
      provide(key, value) {
        rootProvided[key] = value;
        return () => {
          delete rootProvided[key];
        };
      },
    },
    effect(fn) {
      cleanups.push(fn());
      return () => {};
    },
    systemPrompt: {
      context() {},
    },
  };
  const service = apply(fakeCtx, {});
  assert.equal(rootProvided['pathloop-orchestrator'], service);
  assert.equal(cleanups.length, 1);
  assert.equal(typeof cleanups[0], 'function');
  cleanups[0]();
  assert.equal(rootProvided['pathloop-orchestrator'], undefined);
});

test('service runCycle honors the caller maxIterations over the config default', () => {
  const { service } = createHost({ maxIterations: 3, topK: 3 });
  let calls = 0;
  const result = service.runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 2,
    stepExecutor: () => {
      calls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(result.verdict, 'revise');
  assert.equal(calls, 3, 'L=2 must allow one draft plus two revise re-executions');
  assert.equal(result.history.length, 3);
});

test('service runCycle preserves a caller maxIterations of 0', () => {
  const { service } = createHost({ maxIterations: 3 });
  let calls = 0;
  const result = service.runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 0,
    stepExecutor: () => {
      calls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(result.verdict, 'revise');
  assert.equal(calls, 1, 'L=0 must allow exactly one execution');
  assert.equal(result.history.length, 1);
});

test('service runCycle falls back to the configured cap when maxIterations is absent', () => {
  const { service } = createHost({ maxIterations: 1 });
  let calls = 0;
  const result = service.runCycle({
    query: 'unmatched tissue',
    modalities: ['wsi'],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    stepExecutor: () => {
      calls += 1;
      return { text: 'unrelated tissue sample' };
    },
  });
  assert.equal(result.verdict, 'revise');
  assert.equal(calls, 2, 'the configured cap must apply only when the input omits L');
});

test('service runCycle uses configured topK only as a fallback', () => {
  const memories = [
    { id: 'a', level: 'traj', text: 'breast carcinoma one' },
    { id: 'b', level: 'traj', text: 'breast carcinoma two' },
  ];
  const knowledgeBase = [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }];
  const executor = () => ({ text: 'unrelated tissue sample' });
  const { service } = createHost({ maxIterations: 0, topK: 1 });

  const viaConfig = service.runCycle({ query: 'breast carcinoma', modalities: ['wsi'], memories, knowledgeBase, stepExecutor: executor });
  assert.equal(viaConfig.retrieved.length, 1);

  const viaInput = service.runCycle({ query: 'breast carcinoma', modalities: ['wsi'], memories, knowledgeBase, topK: 2, stepExecutor: executor });
  assert.equal(viaInput.retrieved.length, 2);
});

export async function runtimeCheck(ctx, assert, harness = {}) {
  const { role } = harness ?? {};
  if (typeof role === 'string') {
    assert.equal(role, 'orchestration');
  }
  const service = ctx['pathloop-orchestrator'];
  assert.ok(service, 'service must be provided on real ctx');
  assert.equal(typeof service.runCycle, 'function');

  const result = service.runCycle({
    query: 'breast carcinoma',
    modalities: ['wsi', 'omics'],
    memories: [{ id: 'm1', level: 'traj', text: 'prior breast case' }],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 1,
    stepExecutor: () => ({ text: 'invasive ductal carcinoma' }),
  });
  assert.equal(result.verdict, 'pass');
  assert.ok(result.iterations <= 1);
  assert.ok(result.plan.length > 0);
  assert.ok(result.memories.length >= 1);

  const reviseResult = service.runCycle({
    query: 'unknown tissue',
    modalities: ['wsi'],
    memories: [],
    knowledgeBase: [{ id: 'idc', name: 'invasive ductal carcinoma', organ: 'breast', terms: [] }],
    maxIterations: 0,
    stepExecutor: () => ({ text: 'unrelated sample' }),
  });
  assert.equal(reviseResult.verdict, 'revise');

  assert.throws(() => service.runCycle({ query: '', modalities: [] }), TypeError);

  const description = service.describe();
  assert.equal(typeof description, 'string');
  assert.ok(description.length > 0);
}