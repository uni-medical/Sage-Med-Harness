// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  SERVICE_NAME,
  SECTION_NAME,
  alignDirection,
  standardizeScores,
  taskSimilarityWeight,
  cosineSimilarity,
  describeEmbedding,
  familyTransfer,
  sampleParentWeights,
  matchFix,
  routeTask,
  createMemoryStore,
} from './index.mjs';

const MEMORY_MARKER = 'Z=(R,H,Q)';

function countOccurrences(hay, needle) {
  let count = 0;
  let at = 0;
  while ((at = hay.indexOf(needle, at)) !== -1) {
    count += 1;
    at += needle.length;
  }
  return count;
}

function shownCount(text, letter, n) {
  return new RegExp(`\\b${letter}\\s*[=:]\\s*${n}\\b`).test(text);
}

// Read the single live memory section that the installed Entry contributes to the
// real system prompt; the text is resolved at assemble time from the live store.
async function readMemorySection(ctx, assert) {
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble required');
  const assembled = await ctx.systemPrompt.assemble({});
  const hits = (assembled.sections || []).filter((s) => s && s.name === SECTION_NAME);
  assert.equal(hits.length, 1, 'the Entry must register exactly one ' + SECTION_NAME + ' section');
  assert.equal(typeof hits[0].text, 'string', 'the memory section must resolve to text');
  return hits[0].text;
}

test('exports name and inject', () => {
  assert.equal(name, 'drugsage-cross-task-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('alignDirection flips lower-is-better', () => {
  assert.equal(alignDirection(0.5, true), 0.5);
  assert.equal(alignDirection(0.5, false), -0.5);
  assert.throws(() => alignDirection('x', true), TypeError);
  assert.throws(() => alignDirection(1, 'yes'), TypeError);
});

test('standardizeScores is bounded and monotone', () => {
  const out = standardizeScores([1, 2, 3, 4, 5], true);
  assert.equal(out.length, 5);
  for (const v of out) {
    assert.ok(v >= -1 && v <= 1);
  }
  for (let i = 1; i < out.length; i += 1) {
    assert.ok(out[i] > out[i - 1]);
  }
  assert.throws(() => standardizeScores([], true), TypeError);
});

test('standardizeScores handles identical scores without NaN', () => {
  const out = standardizeScores([3, 3, 3], true);
  for (const v of out) assert.equal(v, 0);
});

test('cosineSimilarity basic and degenerate', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([1, 2], [1]), 0);
});

test('describeEmbedding is deterministic', () => {
  const a = describeEmbedding('solubility regression task', 32);
  const b = describeEmbedding('solubility regression task', 32);
  assert.deepEqual(a, b);
  assert.equal(a.length, 32);
  assert.throws(() => describeEmbedding(1), TypeError);
});

test('taskSimilarityWeight rewards metric and type match', () => {
  const a = { metric: 'AUROC', taskType: 'classification', size: 1000, embedding: [1, 0] };
  const b = { metric: 'AUROC', taskType: 'classification', size: 1000, embedding: [1, 0] };
  const c = { metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] };
  assert.ok(taskSimilarityWeight(a, b) > taskSimilarityWeight(a, c));
  assert.equal(taskSimilarityWeight(a, c), 0);
});

test('familyTransfer aggregates weighted standardized scores', () => {
  const target = { metric: 'AUROC', taskType: 'classification', size: 1000, embedding: [1, 0] };
  const history = [
    { family: 'gnn', task: target, scores: [0.7, 0.8, 0.9], higherIsBetter: true },
    { family: 'gnn', task: { ...target, metric: 'MAE', taskType: 'regression' }, scores: [1, 2, 3], higherIsBetter: false },
  ];
  const t = familyTransfer('gnn', target, history);
  assert.ok(t >= -1 && t <= 1);
  assert.equal(familyTransfer('missing', target, history), 0);
});

test('sampleParentWeights sums to one and penalizes breadth', () => {
  const nodes = [
    { score: 0.9, children: 0, transfer: 0.5 },
    { score: 0.9, children: 5, transfer: 0.5 },
    { score: 0.5, children: 0, transfer: 0 },
  ];
  const w = sampleParentWeights(nodes);
  const sum = w.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(w[0] > w[1]);
  assert.throws(() => sampleParentWeights([]), TypeError);
});

test('matchFix picks longest verified signature', () => {
  const fixes = [
    { signature: 'nan', fix: 'a', verified: true },
    { signature: 'np.nan_to_num', fix: 'b', verified: true },
    { signature: 'module_not_found', fix: 'c', verified: false },
  ];
  const hit = matchFix('Error: np.nan_to_num failed', fixes);
  assert.equal(hit.fix, 'b');
  assert.equal(matchFix('module_not_found_error', fixes), null);
  assert.equal(matchFix('nothing', fixes), null);
});

test('routeTask returns best solution of nearest analog', () => {
  const target = { name: 'sol', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] };
  const history = [
    {
      task: { name: 'lipo', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] },
      higherIsBetter: false,
      solutions: [{ id: 's1', score: 0.7 }, { id: 's2', score: 0.5 }],
    },
  ];
  const r = routeTask(target, history);
  assert.equal(r.matchedTask, 'lipo');
  assert.equal(r.solution.id, 's2');
  assert.equal(routeTask(target, []), null);
});

test('memory store validates and records', () => {
  const s = createMemoryStore();
  assert.equal(s.addSolution({ family: 'gnn', score: 0.8 }), 1);
  assert.equal(s.addRefinement({ parentId: 'a', childId: 'b', delta: 0.1 }), 1);
  assert.equal(s.addExecution({ signature: 'nan', fix: 'x', verified: true }), 1);
  assert.deepEqual(s.sizes(), { R: 1, H: 1, Q: 1 });
  assert.equal(s.fixes().length, 1);
  assert.throws(() => s.addSolution({ family: '', score: 1 }), TypeError);
  assert.throws(() => s.addSolution({ family: 'x', score: NaN }), TypeError);
});

test('apply registers a prefixed dynamic prompt section', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
    },
    provide() {},
  };
  const { store } = apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'drugsage-memory-summary');
  const before = sections[0].text();
  assert.ok(before.includes('R=0'));
  store.addSolution({ family: 'gnn', score: 0.9 });
  const after = sections[0].text();
  assert.ok(after.includes('R=1'));
  assert.ok(after.includes('gnn=0.9'));
});

test('apply is idempotent per host context and publishes the service once', () => {
  const sections = [];
  const provided = [];
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
    },
    provide(name, value) {
      provided.push({ name, value });
    },
  };
  const first = apply(fakeCtx, {});
  const second = apply(fakeCtx, {});
  assert.equal(second, first, 'a repeated apply on the same ctx must reuse the instance');
  assert.equal(sections.length, 1, 'a repeated apply must not register a duplicate prompt section');
  assert.equal(provided.length, 1, 'a repeated apply must not provide the service twice');
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(provided[0].name, SERVICE_NAME);
  const service = provided[0].value;
  for (const key of ['addSolution', 'addRefinement', 'addExecution', 'snapshot', 'sizes', 'fixes', 'familyTransfer', 'sampleParentWeights', 'matchFix', 'routeTask']) {
    assert.equal(typeof service[key], 'function', 'service must expose ' + key);
  }
  assert.deepEqual(service.sizes(), { R: 0, H: 0, Q: 0 });
  assert.equal(service.addSolution({ family: 'gnn', score: 0.8 }), 1);
  assert.ok(sections[0].text().includes('gnn=0.8'), 'the published service must drive the same live store');
});

test('task similarity treats a missing description embedding as neutral evidence', () => {
  const target = { metric: 'MAE', taskType: 'regression', size: 1000 };
  assert.ok(taskSimilarityWeight({ ...target }, target) > 0, 'no description on either side must not veto the record');
  assert.equal(taskSimilarityWeight({ ...target, taskType: 'classification' }, target), 0, 'task-type mismatch still vetoes');
  const metricMismatch = taskSimilarityWeight({ ...target, metric: 'AUROC' }, target);
  assert.ok(Math.abs(metricMismatch - 0.1) < 1e-12, 'metric mismatch keeps the documented fallback weight');
  assert.equal(
    taskSimilarityWeight({ ...target, embedding: [1, 0] }, { ...target, embedding: [0, 1] }),
    0,
    'orthogonal descriptions must still veto the record',
  );
});

test('familyTransfer standardizes bare historic signatures', () => {
  const target = { name: 'target-reg', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] };
  const history = [
    {
      family: 'gnn',
      task: { name: 'hist-reg', metric: 'MAE', taskType: 'regression', size: 900 },
      scores: [0.2, 0.5, 0.6],
      higherIsBetter: false,
    },
  ];
  const expected = standardizeScores([0.2, 0.5, 0.6], false).reduce((s, v) => s + v, 0) / 3;
  const transfer = familyTransfer('gnn', target, history);
  assert.ok(Math.abs(transfer - expected) < 1e-12, 'a single weighted record must reproduce its standardized mean');
  assert.ok(transfer > 0, 'lower-is-better MAE history must transfer positively');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  // The host installs the Entry before calling this probe, so the live service and
  // the registered prompt section already exist. Calling apply() again would
  // register a duplicate section, which DSH rejects; reuse the host instance.
  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  assert.ok(service && typeof service === 'object', 'the installed Entry must provide ' + SERVICE_NAME);
  for (const key of [
    'addSolution',
    'addRefinement',
    'addExecution',
    'sizes',
    'fixes',
    'familyTransfer',
    'sampleParentWeights',
    'matchFix',
    'routeTask',
  ]) {
    assert.equal(typeof service[key], 'function', 'memory service must expose ' + key);
  }

  const beforeText = await readMemorySection(ctx, assert);
  const before = service.sizes();
  assert.ok(
    shownCount(beforeText, 'R', before.R) && shownCount(beforeText, 'H', before.H) && shownCount(beforeText, 'Q', before.Q),
    'summary must report the live store sizes: ' + beforeText,
  );
  assert.equal(countOccurrences(beforeText, MEMORY_MARKER), 1, 'the memory marker must appear exactly once');

  assert.equal(service.addSolution({ family: 'gnn', score: 0.91, task: 'demo' }), before.R + 1);
  assert.equal(service.addExecution({ signature: 'np.nan_to_num', fix: 'replace nan with zero', verified: true }), before.Q + 1);

  const afterText = await readMemorySection(ctx, assert);
  const after = service.sizes();
  assert.equal(after.R, before.R + 1, 'the solution layer must grow by one');
  assert.equal(after.Q, before.Q + 1, 'the execution layer must grow by one');
  assert.notEqual(afterText, beforeText, 'writing memory must change the assembled prompt');
  assert.ok(
    shownCount(afterText, 'R', after.R) && shownCount(afterText, 'H', after.H) && shownCount(afterText, 'Q', after.Q),
    'summary must reflect the updated counts: ' + afterText,
  );
  assert.ok(afterText.includes('gnn=0.91'), 'the verified family score must be rendered');
  assert.match(
    afterText,
    new RegExp(`\\b${service.fixes().length}\\s+verified\\s+fix`, 'i'),
    'the verified fix count must be rendered',
  );
  assert.equal(countOccurrences(afterText, MEMORY_MARKER), 1, 'writes must not duplicate the marker');

  const frozen = service.sizes();
  assert.throws(() => service.addSolution({ family: '', score: 1 }), TypeError);
  assert.throws(() => service.addSolution({ family: 'gnn', score: Number.NaN }), TypeError);
  assert.throws(() => service.addRefinement({ parentId: 'p', delta: 0.1 }), TypeError);
  assert.deepEqual(service.sizes(), frozen, 'rejected writes must not mutate the store');

  const hit = service.matchFix('RuntimeError: np.nan_to_num failed', service.fixes());
  assert.ok(hit && hit.fix === 'replace nan with zero', 'fix matching must use the live verified fixes');
  assert.equal(service.matchFix('unrelated runtime error', service.fixes()), null);

  const target = { name: 'target', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] };
  const history = [
    { family: 'gnn', task: { metric: 'MAE', taskType: 'regression', size: 900 }, scores: [0.2, 0.5, 0.6], higherIsBetter: false },
  ];
  const transfer = service.familyTransfer('gnn', target, history);
  assert.ok(transfer > 0 && transfer <= 1, 'a better historical family must transfer positively');
  assert.equal(service.familyTransfer('absent', target, history), 0, 'unknown families must transfer 0');
  assert.equal(
    service.familyTransfer('gnn', target, [{ ...history[0], task: { ...history[0].task, taskType: 'classification' } }]),
    0,
    'task-type mismatch must transfer 0',
  );

  const routed = service.routeTask(target, [
    {
      task: { name: 'analog', metric: 'MAE', taskType: 'regression', size: 1000, embedding: [1, 0] },
      higherIsBetter: false,
      solutions: [
        { id: 'a', score: 0.9 },
        { id: 'b', score: 0.4 },
      ],
    },
  ]);
  assert.equal(routed?.matchedTask, 'analog');
  assert.equal(routed?.solution?.id, 'b', 'lower-is-better metrics must pick the minimum score');
  assert.equal(service.routeTask(target, []), null, 'empty memory must not invent a solution');
}
