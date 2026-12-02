// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeScore,
  constrainedValue,
  ucbTerm,
  mctsCandidates,
  selectByAStar,
  createEvaluationCache,
  runJudgeLoop,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'larc-judge-loop-orchestrator');
  assert.deepEqual(inject, ['agents']);
});

test('normalizeScore maps bounds and clamps', () => {
  assert.equal(normalizeScore(1, {}), 0);
  assert.equal(normalizeScore(5, {}), 1);
  assert.equal(normalizeScore(3, {}), 0.5);
  assert.equal(normalizeScore(0, {}), 0);
  assert.equal(normalizeScore(9, {}), 1);
  assert.throws(() => normalizeScore(NaN, {}), TypeError);
});

test('constrainedValue sums normalized scores with lambda', () => {
  const scores = new Map([['r1', 5], ['r2', 1]]);
  // base 0.2 + 2 * (1 + 0) = 2.2
  assert.equal(constrainedValue(0.2, ['r1', 'r2'], scores, {}), 2.2);
  // unscored reaction uses default 5 -> normalized 1
  assert.equal(constrainedValue(0, ['r3'], scores, {}), 2);
  assert.throws(() => constrainedValue(0, ['r1'], scores, { lambda: 0 }), RangeError);
  assert.throws(() => constrainedValue(0, 'r1', scores, {}), TypeError);
});

test('ucbTerm is infinite for unvisited and finite otherwise', () => {
  assert.equal(ucbTerm(0, 10, 4), Infinity);
  assert.ok(ucbTerm(2, 10, 4) > 0);
  assert.throws(() => ucbTerm(-1, 10, 4), RangeError);
});

test('mctsCandidates walks producers and respects k', () => {
  const tree = {
    root: 'P',
    producers: {
      P: [{ reaction: 'r1', precursor: 'A' }],
      A: [{ reaction: 'r2', precursor: 'B' }],
    },
    baseValues: { r1: 0.1, r2: 0.1 },
    visits: { P: 1, r1: 1, A: 1, r2: 1 },
  };
  const cands = mctsCandidates(tree, new Map(), { k: 2 });
  assert.equal(cands.length, 2);
  assert.deepEqual(cands[0].route, ['r1', 'r2']);
  assert.equal(cands[0].molecule, 'B');
  assert.throws(() => mctsCandidates(null, new Map(), {}), TypeError);
});

test('selectByAStar picks highest constrained value', () => {
  const scores = new Map([['r1', 5], ['r2', 1]]);
  const cands = [
    { molecule: 'A', route: ['r2'] },
    { molecule: 'B', route: ['r1'] },
  ];
  const best = selectByAStar(cands, scores, {});
  assert.equal(best.molecule, 'B');
  assert.throws(() => selectByAStar([], scores, {}), TypeError);
});

test('evaluation cache caps calls and falls back to default', async () => {
  const cache = createEvaluationCache({ maxEvaluations: 1, defaultScore: 5 });
  let calls = 0;
  const evaluator = async () => {
    calls += 1;
    return 1;
  };
  assert.equal(await cache.evaluate('r1', evaluator), 1);
  assert.equal(await cache.evaluate('r2', evaluator), 5);
  assert.equal(calls, 1);
  assert.equal(cache.calls(), 1);
  assert.equal(cache.get('r2'), 5);
});

test('runJudgeLoop terminates on solution', async () => {
  const result = await runJudgeLoop({
    target: 'P',
    constraint: 'avoid X',
    config: { maxExpansions: 10, k: 1 },
    planEvaluator: async () => 'plan',
    evaluator: async () => 5,
    expand: async () => ({ reactions: [{ reaction: 'r1', precursor: 'A' }], complete: true }),
    isComplete: () => false,
  });
  assert.equal(result.terminatedBy, 'solution');
  assert.deepEqual(result.solution.route, ['r1']);
  assert.equal(result.expansions, 1);
});

test('runJudgeLoop stops at expansion limit', async () => {
  const result = await runJudgeLoop({
    target: 'P',
    constraint: 'avoid X',
    config: { maxExpansions: 2, k: 1 },
    planEvaluator: async () => 'plan',
    evaluator: async () => 3,
    expand: async () => ({ reactions: [{ reaction: 'r1', precursor: 'A' }] }),
    isComplete: () => false,
  });
  assert.equal(result.terminatedBy, 'expansion-limit');
  assert.equal(result.solution, null);
  assert.equal(result.expansions, 2);
});

test('runJudgeLoop rejects missing callbacks', async () => {
  await assert.rejects(
    () => runJudgeLoop({ target: 'P', constraint: 'c' }),
    TypeError,
  );
});

test('apply registers prefixed service', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: () => {} };
  const svc = apply(ctx, { k: 3 });
  assert.ok(provided.larcJudgeLoopOrchestrator);
  assert.equal(provided.larcJudgeLoopOrchestrator.config.k, 3);
  assert.equal(typeof svc.runJudgeLoop, 'function');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  const provided = {};
  const fakeCtx = {
    provide: (k, v) => { provided[k] = v; },
    effect: (fn) => { if (typeof fn === 'function') fn(); },
  };
  apply(fakeCtx, { k: 2, maxExpansions: 3 });
  const svc = provided.larcJudgeLoopOrchestrator;
  assert.ok(svc, 'service must be provided');

  const result = await svc.runJudgeLoop({
    target: 'T',
    constraint: 'avoid hazard',
    planEvaluator: async () => 'P',
    evaluator: async () => 5,
    expand: async () => ({ reactions: [{ reaction: 'rx', precursor: 'M' }], complete: true }),
    isComplete: () => false,
  });
  assert.equal(result.terminatedBy, 'solution');
  assert.deepEqual(result.solution.route, ['rx']);

  let rejected = false;
  try {
    await svc.runJudgeLoop({ target: 'T', constraint: 'c' });
  } catch (err) {
    rejected = err instanceof TypeError;
  }
  assert.ok(rejected, 'missing callbacks must be rejected');
}
