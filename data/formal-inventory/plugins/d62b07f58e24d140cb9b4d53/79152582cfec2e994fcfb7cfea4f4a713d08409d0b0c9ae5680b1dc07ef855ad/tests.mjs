// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  embedText,
  cosineSimilarity,
  retrieveKnowledge,
  selectGraph,
  selectTool,
  buildExecutionChain,
  executeChain,
  apply,
} from './index.mjs';

test('embedText is deterministic and dimension-bounded', () => {
  const a = embedText('chest pain dyspnea');
  const b = embedText('chest pain dyspnea');
  assert.deepEqual(a, b);
  assert.equal(a.length, 64);
  assert.ok(a.some((v) => v > 0));
});

test('embedText rejects non-string and bad dims', () => {
  assert.throws(() => embedText(42));
  assert.throws(() => embedText('x', 0));
});

test('cosineSimilarity basic values', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
  assert.throws(() => cosineSimilarity([1], [1, 2]));
});

test('retrieveKnowledge returns top-k sorted by score', () => {
  const kb = [
    { id: 'a', text: 'emergency triage vital signs' },
    { id: 'b', text: 'medication recommendation drug' },
    { id: 'c', text: 'triage triage triage' },
  ];
  const out = retrieveKnowledge('triage', kb, 2);
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'c');
  assert.ok(out[0].score >= out[1].score);
});

test('retrieveKnowledge rejects bad input', () => {
  assert.throws(() => retrieveKnowledge('', []));
  assert.throws(() => retrieveKnowledge('x', 'nope'));
  assert.throws(() => retrieveKnowledge('x', [], 0));
});

test('selectGraph picks best matching graph deterministically', () => {
  const lib = [
    { id: 'EMKG', description: 'authoritative guideline drug knowledge' },
    { id: 'DCDG', description: 'dynamic clinical patient trajectory' },
    { id: 'HG', description: 'hybrid guideline and dynamic clinical data' },
  ];
  const g = selectGraph('hybrid guideline dynamic clinical data', lib);
  assert.equal(g.id, 'HG');
  assert.throws(() => selectGraph('x', []));
});

test('selectTool picks best matching tool', () => {
  const lib = [
    { id: 'LightGBM', description: 'gradient boosting tabular triage' },
    { id: 'MLP', description: 'dense embedding drug pair interaction' },
  ];
  const t = selectTool('drug pair interaction embedding', 'HG', lib);
  assert.equal(t.id, 'MLP');
  assert.throws(() => selectTool('x', 'HG', []));
});

test('buildExecutionChain builds then reuses chain through the shared memory seam', () => {
  // Task memory is caller-owned (options.memory); apply() passes the plugin instance Map.
  const memory = new Map();
  const opts = {
    memory,
    knowledgeBase: [{ id: 'k1', text: 'triage vital signs' }],
    graphLibrary: [
      { id: 'EMKG', description: 'guideline' },
      { id: 'HG', description: 'triage vital signs hybrid' },
    ],
    toolLibrary: [{ id: 'LightGBM', description: 'triage classifier' }],
  };
  const first = buildExecutionChain('triage', { age: 40 }, opts);
  assert.equal(first.reused, false);
  assert.equal(first.chain.graph, 'HG');
  assert.equal(first.chain.actions.length, 3);
  assert.equal(first.chain.actions[2].toolName, 'LightGBM');
  assert.equal(memory.size, 1);
  const second = buildExecutionChain('triage', { age: 41 }, opts);
  assert.equal(second.reused, true);
  assert.equal(second.chain, first.chain);
  assert.deepEqual(second.chain.actions[0].input.payload, { age: 40 }, 'reuse keeps the stored plan input');
  assert.equal(memory.size, 1, 'reuse must not add a memory entry');
});

test('buildExecutionChain without a shared memory Map does not reuse across calls', () => {
  // Documents the per-call default: only an explicit memory seam makes reuse reachable.
  const opts = {
    knowledgeBase: [{ id: 'k1', text: 'triage vital signs' }],
    graphLibrary: [{ id: 'HG', description: 'triage vital signs hybrid' }],
    toolLibrary: [{ id: 'LightGBM', description: 'triage classifier' }],
  };
  const first = buildExecutionChain('triage', { age: 40 }, opts);
  const second = buildExecutionChain('triage', { age: 41 }, opts);
  assert.equal(first.reused, false);
  assert.equal(second.reused, false);
  assert.notEqual(second.chain, first.chain);
});

test('buildExecutionChain rejects missing input', () => {
  assert.throws(() => buildExecutionChain('', {}));
  assert.throws(() => buildExecutionChain('triage', null));
});

test('executeChain runs actions in order and threads output', async () => {
  const chain = {
    graph: 'HG',
    actions: [
      { toolName: 'a', input: { v: 1 }, output: null },
      { toolName: 'b', input: { v: 2 }, output: null },
    ],
  };
  const seen = [];
  const out = await executeChain(chain, {
    a: (i) => { seen.push('a'); return i.v + 1; },
    b: (i) => { seen.push('b'); return i.previous * 10; },
  });
  assert.deepEqual(seen, ['a', 'b']);
  assert.equal(out.result, 20);
  assert.equal(out.trace.length, 2);
});

test('executeChain rejects missing implementation', async () => {
  await assert.rejects(() => executeChain({ actions: [{ toolName: 'x', input: {} }] }, {}));
});

test('apply registers prefixed service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const ctx = {
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: { context: (c) => contexts.push(c) },
  };
  const svc = apply(ctx, { topK: 3 });
  assert.equal(svc.topK, 3);
  assert.ok(provided.edTgtOrchestratorService);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'edTgtOrchestrator-chain');
  assert.equal(typeof contexts[0].text, 'string');
  assert.ok(contexts[0].text.includes('buildChain(taskName, input)'));
  assert.ok(contexts[0].text.includes('execute(chain, toolImpls)'));
  assert.ok(contexts[0].text.includes('EMKG/DCDG/HG'));
  assert.ok(contexts[0].text.includes('top-3'));
});

export async function runtimeCheck(ctx, assert) {
  const svc =
    (ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('edTgtOrchestratorService')
      : undefined) || ctx.edTgtOrchestratorService;
  assert.ok(svc, 'orchestrator service must be provided on real ctx');
  assert.equal(svc.topK, 5);

  svc.clearMemory();
  assert.equal(svc.memorySize(), 0);

  const built = svc.buildChain('emergency triage', { age: 55 }, {
    knowledgeBase: [{ id: 'k1', text: 'emergency triage vital signs' }],
    graphLibrary: [
      { id: 'EMKG', description: 'authoritative guideline drug knowledge' },
      { id: 'HG', description: 'emergency triage vital signs hybrid' },
    ],
    toolLibrary: [{ id: 'LightGBM', description: 'triage classifier' }],
  });
  assert.equal(built.reused, false);
  assert.equal(built.chain.graph, 'HG');
  assert.equal(svc.memorySize(), 1);

  const reused = svc.buildChain('emergency triage', { age: 56 }, {
    knowledgeBase: [],
    graphLibrary: [],
    toolLibrary: [],
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.chain, built.chain);
  assert.equal(svc.memorySize(), 1);

  const ran = await svc.execute(built.chain, {
    dataMapping: (i) => ({ mapped: i.payload }),
    graphRetrieval: (i) => ({ graph: i.graph, nodes: 3 }),
    LightGBM: (i) => ({ level: 2, from: i.previous.graph }),
  });
  assert.equal(ran.result.level, 2);
  assert.equal(ran.trace.length, 3);

  let rejected = false;
  try {
    svc.buildChain('', {});
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, 'empty task name must be rejected');
  assert.equal(svc.memorySize(), 1, 'rejected calls must not write memory');
}