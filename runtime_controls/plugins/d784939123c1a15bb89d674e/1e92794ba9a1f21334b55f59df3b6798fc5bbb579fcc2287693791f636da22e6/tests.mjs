// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRng,
  normalizeComparison,
  enumeratePairs,
  fitBradleyTerry,
  initialFitnessScale,
  fitnessFromPi,
  anchorOffset,
  tournamentSelect,
  truncateTopMu,
  createEvaluationService,
  apply,
} from './index.mjs';

test('normalizeComparison accepts A, B, TIE and rejects bad input', () => {
  assert.deepEqual(normalizeComparison({ a: 'h1', b: 'h2', outcome: 'A' }), {
    a: 'h1', b: 'h2', outcome: 'A', winner: 'h1', loser: 'h2',
  });
  assert.equal(normalizeComparison({ a: 'h1', b: 'h2', outcome: 'b' }).winner, 'h2');
  assert.equal(normalizeComparison({ a: 'h1', b: 'h2', outcome: 'TIE' }).winner, null);
  assert.throws(() => normalizeComparison({ a: 'h1', b: 'h1', outcome: 'A' }), RangeError);
  assert.throws(() => normalizeComparison({ a: 'h1', b: 'h2', outcome: 'X' }), RangeError);
  assert.throws(() => normalizeComparison(null), TypeError);
});

test('enumeratePairs is deterministic and complete', () => {
  const pairs = enumeratePairs(['b', 'a', 'c']);
  assert.deepEqual(pairs, [['a', 'b'], ['a', 'c'], ['b', 'c']]);
  assert.throws(() => enumeratePairs(['a', 'a']), RangeError);
});

test('Bradley-Terry recovers a strict ordering from transitive wins', () => {
  const ids = ['h1', 'h2', 'h3'];
  const comparisons = [
    { a: 'h1', b: 'h2', outcome: 'A' },
    { a: 'h1', b: 'h3', outcome: 'A' },
    { a: 'h2', b: 'h3', outcome: 'A' },
  ];
  const fit = fitBradleyTerry(ids, comparisons);
  assert.ok(fit.pi[0] > fit.pi[1]);
  assert.ok(fit.pi[1] > fit.pi[2]);
  assert.equal(fit.ties, 0);
  assert.equal(fit.decisive, 3);
  const sum = fit.pi.reduce((s, v) => s + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9);
});

test('Bradley-Terry handles ties and unknown candidates', () => {
  const fit = fitBradleyTerry(['h1', 'h2'], [
    { a: 'h1', b: 'h2', outcome: 'TIE' },
  ]);
  assert.equal(fit.ties, 1);
  assert.ok(Math.abs(fit.pi[0] - fit.pi[1]) < 1e-9);
  assert.throws(
    () => fitBradleyTerry(['h1'], [{ a: 'h1', b: 'h9', outcome: 'A' }]),
    RangeError,
  );
});

test('initial fitness scale fixes mean 50 and spread 60', () => {
  const pi = [0.5, 0.3, 0.2];
  const scale = initialFitnessScale(pi);
  const fitness = fitnessFromPi(pi, scale);
  const mean = fitness.reduce((s, v) => s + v, 0) / fitness.length;
  const spread = Math.max(...fitness) - Math.min(...fitness);
  assert.ok(Math.abs(mean - 50) < 1e-9);
  assert.ok(Math.abs(spread - 60) < 1e-9);
});

test('anchorOffset keeps surviving mean fitness under a fixed multiplier', () => {
  const scale = { a: 10, b: 0 };
  const pi = [0.6, 0.4];
  const previous = [70, 30];
  const b = anchorOffset(pi, previous, scale);
  const fitness = fitnessFromPi(pi, { a: scale.a, b });
  const mean = (fitness[0] + fitness[1]) / 2;
  assert.ok(Math.abs(mean - 50) < 1e-9);
});

test('tournament selection favors higher fitness and is seed-reproducible', () => {
  const ids = ['h1', 'h2', 'h3'];
  const fitness = [10, 5, 1];
  const rngA = createRng(42);
  const rngB = createRng(42);
  const picksA = [];
  const picksB = [];
  for (let i = 0; i < 50; i += 1) {
    picksA.push(tournamentSelect(ids, fitness, rngA));
    picksB.push(tournamentSelect(ids, fitness, rngB));
  }
  assert.deepEqual(picksA, picksB);
  const h1Count = picksA.filter((x) => x === 'h1').length;
  assert.ok(h1Count > 20);
  assert.throws(() => tournamentSelect(['h1'], [1], createRng(1)), RangeError);
});

test('truncateTopMu keeps the best mu and is stable on ties', () => {
  const pool = ['a', 'b', 'c', 'd'];
  const fitness = [1, 9, 9, 3];
  assert.deepEqual(truncateTopMu(pool, fitness, 2), ['b', 'c']);
  assert.throws(() => truncateTopMu(pool, fitness, 5), RangeError);
  assert.throws(() => truncateTopMu(pool, fitness, 0), TypeError);
});

test('service keeps external scores out of fitness', () => {
  const svc = createEvaluationService({ populationSize: 2, seed: 7 });
  const ids = ['h1', 'h2'];
  const comparisons = [{ a: 'h1', b: 'h2', outcome: 'A' }];
  const first = svc.scorePool(ids, comparisons);
  svc.submitExternalScore('h1', 0.9);
  svc.submitExternalScore('h2', 0.1);
  const second = svc.scorePool(ids, comparisons, first.fitness);
  assert.deepEqual(second.fitness, first.fitness);
  const snap = svc.snapshot();
  assert.equal(snap.stats.externalUsedInFitness, 0);
  assert.equal(snap.stats.externalSubmissions, 2);
  assert.equal(svc.getExternalScore('h1'), 0.9);
  assert.equal(svc.getExternalScore('missing'), null);
});

test('service later fit re-anchors survivors to previous mean', () => {
  const svc = createEvaluationService({ populationSize: 2, seed: 3 });
  const ids = ['h1', 'h2'];
  const first = svc.scorePool(ids, [{ a: 'h1', b: 'h2', outcome: 'A' }]);
  const prevMean = (first.fitness[0] + first.fitness[1]) / 2;
  const second = svc.scorePool(ids, [{ a: 'h1', b: 'h2', outcome: 'B' }], first.fitness);
  const newMean = (second.fitness[0] + second.fitness[1]) / 2;
  assert.ok(Math.abs(newMean - prevMean) < 1e-9);
  assert.equal(second.scale.a, first.scale.a);
});

test('apply registers a prefixed service and rejects missing ctx', () => {
  const provided = new Map();
  const fakeCtx = {
    provide: (k, v) => provided.set(k, v),
    on: () => {},
  };
  const svc = apply(fakeCtx, { populationSize: 3, seed: 5 });
  assert.equal(provided.get('hypoevolveFitness'), svc);
  assert.equal(svc.populationSize, 3);
  assert.throws(() => apply(null), TypeError);
});

test('session/event subscription observes traffic without touching evaluation state', () => {
  const provided = new Map();
  const listeners = new Map();
  const fakeCtx = {
    provide: (k, v) => provided.set(k, v),
    on: (event, listener) => listeners.set(event, listener),
  };
  const svc = apply(fakeCtx, { populationSize: 2, seed: 11 });
  const first = svc.scorePool(['h1', 'h2'], [{ a: 'h1', b: 'h2', outcome: 'A' }]);
  const before = svc.snapshot();
  assert.equal(typeof listeners.get('session/event'), 'function');

  // Real host traffic carries (session, event); neither a user message nor an
  // assistant message may become a judgment or disturb the last fit.
  listeners.get('session/event')({ id: 's1' }, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: 'pairwise judgments recorded' }] },
  });
  listeners.get('session/event')({ id: 's1' }, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'ack' }] } },
  });

  const after = svc.snapshot();
  assert.deepEqual(after.fitness, before.fitness);
  assert.deepEqual(after.ids, before.ids);
  assert.deepEqual(after.pi, before.pi);
  assert.equal(after.scale.a, before.scale.a);
  assert.equal(after.stats.comparisons, before.stats.comparisons);
  assert.equal(after.stats.fits, before.stats.fits);
  assert.equal(after.stats.sessionEventsObserved, 2);

  // Still fully usable after real session traffic.
  const next = svc.scorePool(['h1', 'h2'], [{ a: 'h1', b: 'h2', outcome: 'B' }], first.fitness);
  assert.ok(next.fitness[1] > next.fitness[0]);
});

export async function runtimeCheck(ctx, assert) {
  // Services are registered through ctx.provide and read back through
  // ctx.reflect.get on the host; keep the property lookup as a fallback so the
  // same assertion runs on hosts that expose services directly.
  const reflected = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('hypoevolveFitness')
    : undefined;
  const service = reflected ?? ctx.hypoevolveFitness;
  assert.ok(service, 'hypoevolveFitness service must be provided');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });

  // Transitive chain cand-a > cand-b > cand-c. The third judgment must be
  // outcome 'A' so that cand-b beats cand-c; 'B' would mean cand-c wins and
  // would contradict the strict ordering asserted below.
  const ids = ['cand-a', 'cand-b', 'cand-c'];
  const comparisons = [
    { a: 'cand-a', b: 'cand-b', outcome: 'A' },
    { a: 'cand-a', b: 'cand-c', outcome: 'A' },
    { a: 'cand-b', b: 'cand-c', outcome: 'A' },
  ];
  const fit = service.scorePool(ids, comparisons);
  assert.equal(fit.ids.length, 3);
  assert.ok(fit.fitness[0] > fit.fitness[1]);
  assert.ok(fit.fitness[1] > fit.fitness[2]);
  const mean = fit.fitness.reduce((s, v) => s + v, 0) / fit.fitness.length;
  assert.ok(Math.abs(mean - 50) < 1e-6, 'initial population mean must be 50');
  const spread = Math.max(...fit.fitness) - Math.min(...fit.fitness);
  assert.ok(Math.abs(spread - 60) < 1e-6, 'initial spread must be 60');

  const parent = service.selectParent(fit.ids, fit.fitness);
  assert.ok(fit.ids.includes(parent));

  const kept = service.replace(fit.ids, fit.fitness, 2);
  assert.equal(kept.length, 2);
  assert.equal(kept[0], 'cand-a');

  service.submitExternalScore('cand-a', 0.42);
  const snap = service.snapshot();
  assert.equal(snap.stats.externalUsedInFitness, 0);
  assert.equal(snap.externalScores['cand-a'], 0.42);

  assert.throws(() => service.scorePool([], []), TypeError);
  assert.throws(
    () => service.scorePool(['x'], [{ a: 'x', b: 'y', outcome: 'A' }]),
    RangeError,
  );
}
