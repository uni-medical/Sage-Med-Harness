// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createMemory,
  scanTiles,
  routeQuestion,
  routeBudget,
  distanceNms,
  thresholdField,
  minMaxNormalize,
  fuseScores,
  selectTargets,
  localReadout,
  navigationSummary,
  runPipeline,
} from './index.mjs';

function vec(seed, dim = 8) {
  const out = new Array(dim);
  let s = seed >>> 0;
  for (let i = 0; i < dim; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = (s / 4294967296) * 2 - 1;
  }
  return out;
}

function scale(v, k) {
  return v.map((x) => x * k);
}

function maxDiff(x, y) {
  let m = 0;
  for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - y[i]));
  return m;
}

// Eight low-magnification tiles; tiles 2 and 5 carry high-magnitude features so
// they are the only threshold/NMS survivors.
function slide(outlierIdx, dim = 6) {
  const lowFeatures = [];
  const lowCoords = [];
  const plipScores = [];
  for (let i = 0; i < 8; i++) {
    lowFeatures.push(scale(vec(i + 1, dim), outlierIdx.includes(i) ? 60 : 0.02));
    lowCoords.push({ x: i * 3000, y: 0 });
    plipScores.push((i - 3.5) / 7);
  }
  const highFeaturesByTarget = {};
  for (let i = 0; i < 8; i++) {
    highFeaturesByTarget[i] = [vec(i + 100, dim), vec(i + 200, dim), vec(i + 300, dim)];
  }
  return { question: 'nuclear grade pleomorphism', lowFeatures, lowCoords, plipScores, highFeaturesByTarget };
}

const PIPE = { dim: 6, hidden: 5, warmup: 2, lambda: 0, k0: 2, poolMin: 3, topT: 2, vmax: 15 };

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
});

test('routeQuestion classifies morphology', () => {
  assert.equal(routeQuestion('What is the nuclear grade of the invasive ductal carcinoma?'), 'morphology');
});

test('routeQuestion classifies clinical', () => {
  assert.equal(routeQuestion('What is the HER2 receptor status and molecular subtype?'), 'clinical');
});

test('routeQuestion falls back to other', () => {
  assert.equal(routeQuestion('Describe the slide.'), 'other');
});

test('routeQuestion rejects non-string', () => {
  assert.throws(() => routeQuestion(42), TypeError);
});

test('routeBudget morphology uses 4096 spacing and k0+2', () => {
  const b = routeBudget('nuclear grade pleomorphism', { k0: 10, poolMin: 30, rmax: 1 });
  assert.equal(b.kind, 'morphology');
  assert.equal(b.ksearch, 12);
  assert.equal(b.rho, 4096);
  assert.equal(b.kpool, 30);
});

test('routeBudget clinical uses 20480 spacing and k0+3', () => {
  const b = routeBudget('survival prognosis treatment', { k0: 10, poolMin: 30, rmax: 1 });
  assert.equal(b.kind, 'clinical');
  assert.equal(b.ksearch, 13);
  assert.equal(b.rho, 20480);
});

test('routeBudget other uses 0.08*diag', () => {
  const b = routeBudget('describe slide', { k0: 10, poolMin: 30, rmax: 1, diag: 100000 });
  assert.equal(b.kind, 'other');
  assert.equal(b.ksearch, 10);
  assert.equal(b.rho, 8000);
});

test('routeBudget other prefers an explicit minimum spacing', () => {
  const b = routeBudget('describe slide', { diag: 100000, dmin: 9000 });
  assert.equal(b.rho, 9000);
});

test('routeBudget other rejects requests without a spacing source', () => {
  assert.throws(() => routeBudget('describe slide'), RangeError);
});

test('distanceNms keeps highest score and enforces spacing', () => {
  const pts = [
    { x: 0, y: 0, score: 1.0 },
    { x: 100, y: 0, score: 0.9 },
    { x: 5000, y: 0, score: 0.8 },
  ];
  const kept = distanceNms(pts, 4096);
  assert.equal(kept.length, 2);
  assert.equal(kept[0].score, 1.0);
  assert.equal(kept[1].score, 0.8);
});

test('distanceNms preserves the supplied tile index', () => {
  const kept = distanceNms(
    [
      { x: 0, y: 0, score: 2, idx: 7 },
      { x: 9000, y: 0, score: 1, idx: 3 },
    ],
    4096,
  );
  assert.deepEqual(kept.map((p) => p.idx), [7, 3]);
});

test('distanceNms rejects negative rho', () => {
  assert.throws(() => distanceNms([], -1), RangeError);
});

test('distanceNms rejects non-finite coordinate', () => {
  assert.throws(() => distanceNms([{ x: NaN, y: 0, score: 1 }], 1), TypeError);
});

test('thresholdField keeps strictly greater', () => {
  assert.deepEqual(thresholdField([1, 2, 3, 2], 2), [2]);
});

test('minMaxNormalize maps to [0,1]', () => {
  const out = minMaxNormalize([1, 2, 3], 0);
  assert.equal(out[0], 0);
  assert.equal(out[2], 1);
  assert.ok(out[1] > 0 && out[1] < 1);
});

test('minMaxNormalize handles ties with eps', () => {
  const out = minMaxNormalize([5, 5, 5], 1e-12);
  for (const v of out) assert.equal(v, 0);
});

test('fuseScores alpha=0 returns surprise normalized', () => {
  const out = fuseScores([1, 2, 3], [10, 20, 30], 0, 0);
  assert.equal(out[0], 0);
  assert.equal(out[2], 1);
});

test('fuseScores alpha=1 returns plip normalized', () => {
  const out = fuseScores([1, 2, 3], [10, 20, 30], 1, 0);
  assert.equal(out[0], 0);
  assert.equal(out[2], 1);
});

test('fuseScores rejects alpha out of range', () => {
  assert.throws(() => fuseScores([1], [1], 1.5), RangeError);
});

test('selectTargets returns top-k by fused score', () => {
  const pool = [{ x: 0, y: 0, score: 1 }, { x: 1, y: 1, score: 2 }, { x: 2, y: 2, score: 3 }];
  const fused = [0.1, 0.9, 0.5];
  const t = selectTargets(pool, fused, 2);
  assert.equal(t.length, 2);
  assert.equal(t[0].poolIndex, 1);
  assert.equal(t[1].poolIndex, 2);
});

test('selectTargets rejects negative k', () => {
  assert.throws(() => selectTargets([], [], -1), RangeError);
});

test('navigationSummary computes mean/std/fraction', () => {
  const s = navigationSummary([1, 2, 3, 4], 2);
  assert.equal(s.mean, 2.5);
  assert.ok(Math.abs(s.std - Math.sqrt(1.25)) < 1e-9);
  assert.equal(s.candidateCount, 2);
  assert.ok(s.highSurpriseFraction >= 0 && s.highSurpriseFraction <= 1);
});

test('navigationSummary rejects empty', () => {
  assert.throws(() => navigationSummary([], 0), TypeError);
});

test('scanTiles produces finite scores and updates memory', () => {
  const feats = [vec(1), vec(2), vec(3), vec(4), vec(5)];
  const res = scanTiles(feats, { dim: 8, hidden: 8, warmup: 2, lr: 0.01 });
  assert.equal(res.scores.length, 5);
  for (const s of res.scores) assert.ok(Number.isFinite(s) && s >= 0);
  assert.ok(res.memory.W1.length === 64);
});

test('scanTiles warm-up updates do not depend on the gradient clip', () => {
  const cfg = { dim: 4, hidden: 3, warmup: 2, lr: 0.05, huberDelta: 1e6, lambda: 1 };
  const a = scale(vec(11, 4), 0.02);
  const b = scale(vec(22, 4), 60);
  const loose = scanTiles([a, b], { ...cfg, gradClip: 5 });
  const tight = scanTiles([a, b], { ...cfg, gradClip: 1e-6 });
  assert.deepEqual(Array.from(tight.memory.W1), Array.from(loose.memory.W1));
  assert.deepEqual(tight.scores, loose.scores);
});

test('scanTiles decays a non-surprising post-warm tile by the forget factor', () => {
  const cfg = { dim: 4, hidden: 3, warmup: 1, lr: 0, forget: 0.5, lambda: 1, huberDelta: 1e6 };
  const a = scale(vec(11, 4), 0.02);
  const init = scanTiles([a], { ...cfg, lr: 0, forget: 0.999 });
  const pair = scanTiles([a, a], cfg);
  assert.equal(pair.scores[1], pair.scores[0]);
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    const expected = Array.from(init.memory[key]).map((v) => 0.5 * v);
    assert.ok(maxDiff(Array.from(pair.memory[key]), expected) < 1e-12, 'decay only (' + key + ')');
  }
});

test('scanTiles clips the surprise-triggered step without changing surprise', () => {
  const cfg = { dim: 4, hidden: 3, warmup: 1, lr: 0.05, forget: 1, lambda: 1, huberDelta: 1e6 };
  const a = scale(vec(11, 4), 0.02);
  const big = scale(vec(22, 4), 60);
  const warm = scanTiles([a], cfg);
  const strong = scanTiles([a, big], { ...cfg, gradClip: 5 });
  const clipped = scanTiles([a, big], { ...cfg, gradClip: 1e-6 });
  assert.deepEqual(clipped.scores, strong.scores);
  const strongDiff = maxDiff(Array.from(strong.memory.b2), Array.from(warm.memory.b2));
  const clippedDiff = maxDiff(Array.from(clipped.memory.b2), Array.from(warm.memory.b2));
  assert.ok(clippedDiff < strongDiff, 'clip must bound the surprise-triggered step');
});

test('scanTiles rejects mismatched dim', () => {
  assert.throws(() => scanTiles([vec(1, 4)], { dim: 8 }), RangeError);
});

test('scanTiles rejects non-finite feature', () => {
  const bad = vec(1);
  bad[0] = NaN;
  assert.throws(() => scanTiles([bad], { dim: 8 }), TypeError);
});

test('localReadout returns top-T indices', () => {
  const feats = [vec(1), vec(2), vec(3), vec(4)];
  const top = localReadout(feats, { dim: 8, hidden: 8, topT: 2, warmup: 10 });
  assert.equal(top.length, 2);
  assert.ok(top[0].score >= top[1].score);
});

test('runPipeline end-to-end produces targets and evidence', () => {
  const lowFeatures = [];
  const lowCoords = [];
  const plipScores = [];
  for (let i = 0; i < 20; i++) {
    lowFeatures.push(vec(i + 1));
    lowCoords.push({ x: i * 5000, y: 0 });
    plipScores.push((i % 5) / 5);
  }
  const highFeaturesByTarget = {};
  for (let i = 0; i < 20; i++) highFeaturesByTarget[i] = [vec(i + 100), vec(i + 200)];
  const out = runPipeline({
    question: 'nuclear grade pleomorphism',
    lowFeatures,
    lowCoords,
    plipScores,
    highFeaturesByTarget,
  }, { dim: 8, hidden: 8, warmup: 5, k0: 3, poolMin: 5, topT: 1, vmax: 5 });
  assert.equal(out.stage, 'complete');
  assert.ok(out.pool.length > 0);
  assert.ok(out.targets.length > 0);
  assert.ok(out.evidence.length > 0);
  assert.ok(out.summary.candidateCount === out.pool.length);
});

test('runPipeline keeps the original tile indices through NMS', () => {
  const input = slide([2, 5]);
  const out = runPipeline(input, PIPE);
  assert.equal(out.stage, 'complete');
  assert.deepEqual(out.pool.map((p) => p.idx), [2, 5]);
  for (const ev of out.evidence) {
    assert.ok(out.targets.some((t) => t.idx === ev.target.idx));
  }
});

test('runPipeline caps the total readout patches at Vmax', () => {
  const input = slide([2, 5]);
  const out = runPipeline(input, { ...PIPE, vmax: 3 });
  assert.equal(out.stage, 'complete');
  assert.equal(out.targets.length, 2);
  const patches = out.evidence.reduce((n, ev) => n + ev.patches.length, 0);
  assert.equal(patches, 3);
  assert.deepEqual(out.evidence.map((ev) => ev.patches.length), [2, 1]);
});

test('runPipeline falls back to the target when a ROI has no features', () => {
  const input = slide([2, 5]);
  delete input.highFeaturesByTarget[2];
  delete input.highFeaturesByTarget[5];
  const out = runPipeline(input, PIPE);
  assert.equal(out.evidence.length, out.targets.length);
  for (const ev of out.evidence) {
    assert.deepEqual(ev.patches, [{ index: -1, score: ev.target.score, fallback: true }]);
  }
});

test('runPipeline rejects mismatched plip length', () => {
  assert.throws(() => runPipeline({
    question: 'x',
    lowFeatures: [vec(1)],
    lowCoords: [{ x: 0, y: 0 }],
    plipScores: [],
  }, { dim: 8 }), RangeError);
});

test('apply registers service via ctx.provide', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; } };
  const svc = apply(ctx, { dim: 8, hidden: 8 });
  assert.ok(provided.pathnavigateScanSearchReadout);
  assert.equal(typeof svc.runPipeline, 'function');
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
});

// Native contract: the host has already loaded and applied this plugin, so the
// check must read the registered service from the real ctx. Calling apply again
// would register the same service name twice and fail the host.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  const svc = ctx.reflect.get('pathnavigateScanSearchReadout');
  assert.ok(svc && typeof svc === 'object', 'host must expose pathnavigateScanSearchReadout');
  assert.equal(typeof svc.runPipeline, 'function', 'service must expose runPipeline');
  assert.equal(typeof svc.scanTiles, 'function', 'service must expose scanTiles');

  const input = slide([2, 5]);
  const out = svc.runPipeline(input, PIPE);
  assert.equal(out.stage, 'complete', 'pipeline completes on the host service');
  assert.deepEqual(out.pool.map((p) => p.idx), [2, 5], 'pool preserves tile indices');
  assert.ok(out.targets.length > 0, 'targets non-empty');
  assert.equal(out.summary.candidateCount, out.pool.length, 'summary counts the pool');
  const patches = out.evidence.reduce((n, ev) => n + ev.patches.length, 0);
  assert.ok(patches <= PIPE.vmax, 'Vmax caps the total readout patches, saw ' + patches);
  assert.equal(svc.routeBudget('nuclear grade pleomorphism').ksearch, 12, 'morphology budget');
  assert.throws(() => svc.routeBudget('describe slide'), (e) => e instanceof RangeError, 'other route needs spacing');
  assert.throws(
    () => svc.runPipeline({ question: 'x', lowFeatures: [vec(1, 6)], lowCoords: [{ x: 0, y: 0 }], plipScores: [] }, PIPE),
    (e) => e instanceof RangeError,
    'mismatched input rejected',
  );
}