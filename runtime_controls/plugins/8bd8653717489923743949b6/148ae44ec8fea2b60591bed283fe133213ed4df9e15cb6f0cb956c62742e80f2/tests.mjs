// LOCKED: false
// Self-tests for the PathNavigate per-slide online reconstruction memory (contextMemory role).
//
// The node:test cases cover the mechanism as pure functions plus the registration contract of
// apply(). runtimeCheck() is the native-contract probe executed inside a REAL DSH host: it never
// calls apply() itself, it asserts on the service instance the host already installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemory,
  surpriseScore,
  observe,
  navigationSummary,
  localWarmup,
  createLocalMemory,
  selectTopPatches,
  apply,
  name,
  inject,
} from './index.mjs';

function vec(dim, fill) {
  const v = new Float64Array(dim);
  for (let i = 0; i < dim; i += 1) v[i] = typeof fill === 'function' ? fill(i) : fill;
  return v;
}

const SMALL = { dim: 8, hidden: 8, warmup: 3, seed: 42 };

const GELU = (x) => {
  const c = Math.sqrt(2 / Math.PI);
  return 0.5 * x * (1 + Math.tanh(c * (x + 0.044715 * x * x * x)));
};

const GELU_DERIV = (x) => {
  const c = Math.sqrt(2 / Math.PI);
  const t = Math.tanh(c * (x + 0.044715 * x * x * x));
  return 0.5 * (1 + t) + 0.5 * x * (1 - t * t) * c * (1 + 3 * 0.044715 * x * x);
};

// Independent reference: explicit Frobenius norm of the Huber reconstruction gradient over the
// parameter blocks theta = {W1, b1, W2, b2}, built as real matrices (no factorisation shortcuts).
function referenceGradientNorm(state, z) {
  const { dim: d, hidden: h, huberDelta: delta } = state.cfg;
  const pre = new Float64Array(h);
  const act = new Float64Array(h);
  for (let j = 0; j < h; j += 1) {
    let s = state.b1[j];
    for (let i = 0; i < d; i += 1) s += state.W1[j * d + i] * z[i];
    pre[j] = s;
    act[j] = GELU(s);
  }
  const out = new Float64Array(d);
  for (let i = 0; i < d; i += 1) {
    let s = state.b2[i];
    for (let j = 0; j < h; j += 1) s += state.W2[i * h + j] * act[j];
    out[i] = s;
  }
  const gOut = new Float64Array(d);
  for (let i = 0; i < d; i += 1) {
    const r = out[i] - z[i];
    const a = Math.abs(r);
    gOut[i] = (a <= delta ? r : delta * Math.sign(r)) / d;
  }
  const gAct = new Float64Array(h);
  for (let j = 0; j < h; j += 1) {
    let s = 0;
    for (let i = 0; i < d; i += 1) s += state.W2[i * h + j] * gOut[i];
    gAct[j] = s * GELU_DERIV(pre[j]);
  }
  let acc = 0;
  for (let j = 0; j < h; j += 1) {
    for (let i = 0; i < d; i += 1) {
      const w1 = gAct[j] * z[i];
      const w2 = gOut[i] * act[j];
      acc += w1 * w1 + w2 * w2;
    }
  }
  for (let i = 0; i < d; i += 1) acc += gOut[i] * gOut[i];
  for (let j = 0; j < h; j += 1) acc += gAct[j] * gAct[j];
  return Math.sqrt(acc);
}

function paramSnapshot(state) {
  return {
    W1: state.W1.slice(),
    b1: state.b1.slice(),
    W2: state.W2.slice(),
    b2: state.b2.slice(),
  };
}

function deltaNorm(a, b) {
  let acc = 0;
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    for (let i = 0; i < a[key].length; i += 1) {
      const d = b[key][i] - a[key][i];
      acc += d * d;
    }
  }
  return Math.sqrt(acc);
}

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createMemory rejects invalid dim', () => {
  assert.throws(() => createMemory({ dim: 0 }), /dim/);
  assert.throws(() => createMemory({ dim: -3 }), /dim/);
  assert.throws(() => createMemory({ dim: 1.5 }), /dim/);
});

test('createMemory rejects invalid hyperparameters', () => {
  assert.throws(() => createMemory({ lr: 0 }), /lr/);
  assert.throws(() => createMemory({ clip: -1 }), /clip/);
  assert.throws(() => createMemory({ forgetting: 0 }), /forgetting/);
  assert.throws(() => createMemory({ forgetting: 1.5 }), /forgetting/);
  assert.throws(() => createMemory({ huberDelta: 0 }), /huberDelta/);
});

test('createMemory uses the paper defaults and is deterministic for a fixed seed', () => {
  const a = createMemory();
  assert.equal(a.cfg.dim, 768);
  assert.equal(a.cfg.hidden, 768);
  assert.equal(a.cfg.warmup, 100);
  assert.equal(a.cfg.lambda, 1.0);
  assert.equal(a.cfg.lr, 0.05);
  assert.equal(a.cfg.clip, 5.0);
  assert.equal(a.cfg.forgetting, 0.999);
  assert.equal(a.cfg.huberDelta, 1.0);
  assert.equal(a.W1.length, 768 * 768);
  const b = createMemory();
  assert.deepEqual(Array.from(a.W1.slice(0, 64)), Array.from(b.W1.slice(0, 64)));
  assert.deepEqual(Array.from(a.W2.slice(0, 64)), Array.from(b.W2.slice(0, 64)));
});

test('surpriseScore rejects wrong-length vector', () => {
  const m = createMemory(SMALL);
  assert.throws(() => surpriseScore(m, vec(7, 0.1)), /length/);
  assert.throws(() => surpriseScore(m, [1, 2, 3]), /length/);
});

test('surpriseScore rejects non-finite entries', () => {
  const m = createMemory(SMALL);
  const z = vec(8, 0.1);
  z[3] = Number.NaN;
  assert.throws(() => surpriseScore(m, z), /finite/);
});

test('surpriseScore is the pre-update gradient norm over all parameter blocks', () => {
  for (const cfg of [
    { dim: 8, hidden: 8, seed: 42 },
    { dim: 6, hidden: 4, seed: 7, huberDelta: 0.25 },
    { dim: 5, hidden: 3, seed: 11, huberDelta: 1.0 },
  ]) {
    const m = createMemory(cfg);
    const z = vec(cfg.dim, (i) => Math.sin(i * 0.7) * 0.9);
    const expected = referenceGradientNorm(m, z);
    const s = surpriseScore(m, z);
    assert.ok(Math.abs(s - expected) <= 1e-12 * Math.max(1, expected), `surprise ${s} != reference ${expected}`);
  }
  // The weight-gradient blocks carry a strictly positive share of the norm, so a bias-only score
  // would be too small: this guards against regressing to a partial-parameter norm.
  const m = createMemory(SMALL);
  const z = vec(8, (i) => (i % 2 === 0 ? 0.5 : -0.5));
  assert.ok(surpriseScore(m, z) > 1e-6);
});

test('surpriseScore is non-negative and does not mutate state', () => {
  const m = createMemory(SMALL);
  const before = Array.from(m.W1);
  const s = surpriseScore(m, vec(8, (i) => (i % 2 === 0 ? 0.5 : -0.5)));
  assert.ok(s >= 0);
  assert.deepEqual(Array.from(m.W1), before);
  assert.equal(m.seen, 0);
});

test('surpriseScore is zero at a perfect reconstruction fixed point', () => {
  // A memory whose output equals its input has zero Huber gradient.
  const m = createMemory({ dim: 4, hidden: 4, seed: 7 });
  m.W1.fill(0);
  m.b1.fill(0);
  m.W2.fill(0);
  m.b2.fill(0);
  // With all-zero weights, output is b2 = 0; feed the zero vector.
  const s = surpriseScore(m, vec(4, 0));
  assert.equal(s, 0);
});

test('warm-up updates every tile and sets a threshold afterwards', () => {
  const m = createMemory(SMALL);
  const r1 = observe(m, vec(8, 0.2));
  assert.equal(r1.updated, true);
  assert.equal(r1.surprise, m.warmupScores[0]);
  assert.equal(m.threshold, null);
  observe(m, vec(8, 0.4));
  const r3 = observe(m, vec(8, 0.6));
  assert.equal(r3.updated, true);
  assert.equal(m.warmupScores.length, 3);
  assert.equal(typeof m.threshold, 'number');
  assert.ok(Number.isFinite(m.threshold));
  const { mean, std } = { mean: m.warmupScores.reduce((a, b) => a + b, 0) / 3, std: 0 };
  let acc = 0;
  for (const v of m.warmupScores) acc += (v - mean) * (v - mean);
  const pop = Math.sqrt(acc / 3);
  assert.ok(Math.abs(m.threshold - (mean + m.cfg.lambda * pop)) < 1e-15);
  assert.ok(Number.isFinite(std));
});

test('post-warmup low-surprise tiles decay instead of updating', () => {
  const m = createMemory({ ...SMALL, warmup: 2, lambda: 1000 });
  observe(m, vec(8, 0.1));
  observe(m, vec(8, 0.1));
  const threshold = m.threshold;
  assert.ok(threshold > 0);
  const w1Before = Array.from(m.W1);
  const r = observe(m, vec(8, 0.1));
  assert.equal(r.updated, false);
  assert.equal(m.decays, 1);
  // decay multiplies by forgetting factor
  for (let i = 0; i < m.W1.length; i += 1) {
    assert.ok(Math.abs(m.W1[i] - w1Before[i] * m.cfg.forgetting) < 1e-12);
  }
});

test('post-warmup high-surprise tiles trigger one clipped update', () => {
  const m = createMemory({ ...SMALL, warmup: 2, lambda: 0 });
  observe(m, vec(8, 0.01));
  observe(m, vec(8, 0.01));
  const updatesBefore = m.updates;
  const before = paramSnapshot(m);
  const r = observe(m, vec(8, 5.0));
  assert.equal(r.updated, true);
  assert.equal(m.updates, updatesBefore + 1);
  const step = deltaNorm(before, paramSnapshot(m));
  assert.ok(step > 0);
  assert.ok(step <= m.cfg.lr * m.cfg.clip + 1e-12, `clipped step ${step} must stay within lr*clip`);
});

test('navigationSummary reports mean, std, fraction and count', () => {
  const m = createMemory({ ...SMALL, warmup: 2, lambda: 0 });
  observe(m, vec(8, 0.01));
  observe(m, vec(8, 0.01));
  observe(m, vec(8, 5.0));
  const s = navigationSummary(m);
  assert.equal(s.observedTiles, 3);
  assert.ok(s.meanSurprise > 0);
  assert.ok(s.stdSurprise >= 0);
  assert.ok(s.highSurpriseFraction >= 0 && s.highSurpriseFraction <= 1);
  // tau exists once warm-up closed, so the readout counts the observed tiles above tau (the same
  // threshold applied post hoc to the running surprise history); the injected fraction is that
  // share of observed tiles.
  const expectedCandidates = m.surpriseHistory.filter((v) => v > m.threshold).length;
  assert.equal(s.candidateCount, expectedCandidates);
  assert.ok(expectedCandidates >= 1, 'the obviously surprising tile must be a candidate');
  assert.equal(s.highSurpriseFraction, s.candidateCount / s.observedTiles);
  assert.equal(s.threshold, m.threshold);
});

test('navigationSummary on empty memory is all zeros', () => {
  const m = createMemory(SMALL);
  const s = navigationSummary(m);
  assert.equal(s.meanSurprise, 0);
  assert.equal(s.stdSurprise, 0);
  assert.equal(s.highSurpriseFraction, 0);
  assert.equal(s.candidateCount, 0);
  assert.equal(s.threshold, null);
});

test('localWarmup follows min(max(Tw/5,5),|P|)', () => {
  assert.equal(localWarmup(100, 50), 20);
  assert.equal(localWarmup(100, 10), 10);
  assert.equal(localWarmup(10, 100), 5);
  assert.equal(localWarmup(100, 0), 0);
  assert.throws(() => localWarmup(0, 5), /baseWarmup/);
  assert.throws(() => localWarmup(100, -1), /patchCount/);
});

test('createLocalMemory uses the ROI-adaptive warm-up', () => {
  const lm = createLocalMemory({ dim: 8, hidden: 8, warmup: 100, seed: 1 }, 12);
  assert.equal(lm.cfg.warmup, 12);
});

test('local memory and slide memory keep independent parameters', () => {
  const slide = createMemory({ dim: 8, hidden: 8, warmup: 100, seed: 3 });
  const local = createLocalMemory({ dim: 8, hidden: 8, warmup: 100, seed: 3 }, 30);
  assert.equal(local.cfg.warmup, 20);
  assert.notEqual(local.W1, slide.W1);
  observe(local, vec(8, 0.4));
  assert.equal(local.seen, 1);
  assert.equal(slide.seen, 0);
});

test('selectTopPatches ranks by surprise and keeps top T', () => {
  const m = createMemory({ dim: 4, hidden: 4, seed: 3 });
  const patches = [vec(4, 0.01), vec(4, 9.0), vec(4, 0.02)];
  const top = selectTopPatches(m, patches, 2);
  assert.equal(top.length, 2);
  assert.equal(top[0].index, 1);
  assert.ok(top[0].surprise >= top[1].surprise);
  assert.throws(() => selectTopPatches(m, patches, 0), /topT/);
  assert.throws(() => selectTopPatches(m, 'nope', 1), /patches/);
});

test('apply registers one prefixed context and a service, and is idempotent per ctx', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  const svc = apply(fakeCtx, { dim: 8, hidden: 8, warmup: 2, seed: 5 });
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'pathnavigate-online-memory');
  assert.equal(contexts[0].order, 40);
  assert.equal(typeof contexts[0].text, 'function');
  assert.ok(provided.pathnavigateOnlineMemory);
  assert.equal(typeof svc.observe, 'function');
  const empty = contexts[0].text();
  assert.match(empty, /no slide has been scanned/);
  svc.observe('slideA', vec(8, 0.3));
  const filled = contexts[0].text();
  assert.match(filled, /^Shared online memory/);
  assert.match(filled, /\[slide slideA\] mean surprise/);
  assert.match(filled, /mean surprise/);
  assert.match(filled, /candidate regions/);
  assert.equal(filled.split('[slide slideA]').length - 1, 1);
  // The shared label must appear exactly once even with several slides in one request body.
  assert.equal(filled.split('Low-magnification scan statistics').length - 1, 1);
  svc.observe('slide-audit-det', vec(8, 0.5));
  const multi = contexts[0].text();
  assert.equal(multi.split('Low-magnification scan statistics').length - 1, 1, 'summary label must not be duplicated per slide');
  assert.equal(multi.split('[slide slide-audit-det]').length - 1, 1);
  // Re-applying on the same host ctx must not double-register the prompt context.
  const again = apply(fakeCtx, { dim: 8, hidden: 8, warmup: 2, seed: 5 });
  assert.equal(contexts.length, 1);
  assert.equal(again, svc);
  assert.equal(svc.summary('slideA').observedTiles, 1);
});

test('apply rejects a missing ctx', () => {
  assert.throws(() => apply(null), /ctx/);
});

// Native contract probe: runs against the service the real host already installed. It never
// applies the plugin itself, so no duplicate prompt-context registration can occur.
export async function runtimeCheck(ctx, assertFn) {
  const assert = assertFn ?? assert;
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'runtime ctx must expose reflect.get');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');

  const svc = ctx.reflect.get('pathnavigateOnlineMemory');
  assert.ok(svc, 'the installed plugin must publish the pathnavigateOnlineMemory service');
  for (const method of ['create', 'get', 'observe', 'summary', 'localMemory', 'reset']) {
    assert.equal(typeof svc[method], 'function', `service.${method} must be available`);
  }

  const A = 'native-probe-a';
  const DET = 'native-probe-det';
  const dim = 768;
  const tile = (mul, mod, scale) => {
    const v = new Float64Array(dim);
    for (let i = 0; i < dim; i += 1) v[i] = (((i * mul) % mod) / mod - 0.5) * scale;
    return v;
  };

  try {
    const st = svc.create(A);
    assert.ok(st && typeof st === 'object', 'create must return the live memory state');
    assert.equal(st.cfg.dim, 768, 'memory width must default to 768');
    assert.equal(st.cfg.hidden, 768, 'hidden width must default to 768');
    assert.equal(st.cfg.warmup, 100, 'warm-up window must default to 100 tiles');
    assert.equal(st.cfg.lambda, 1.0);
    assert.equal(st.cfg.lr, 0.05);
    assert.equal(st.cfg.clip, 5.0);
    assert.equal(st.cfg.forgetting, 0.999);
    assert.equal(st.cfg.huberDelta, 1.0);
    assert.equal(st.threshold, null, 'tau must not exist before warm-up closes');
    assert.equal(st.warmupScores.length, 0);
    assert.equal(st.W1.length, 768 * 768);
    assert.equal(st.W2.length, 768 * 768);

    const det = svc.create(DET);
    for (let i = 0; i < 16; i += 1) {
      assert.equal(det.W1[i], st.W1[i], 'a fresh per-slide memory must be deterministically re-initialized');
    }

    // Pre-update surprise must be the Huber gradient norm over ALL parameter blocks, so it has to
    // match an independent explicit Frobenius recomputation on the pre-update state.
    const z = tile(73, 199, 0.3);
    const before = paramSnapshot(st);
    const expected = referenceGradientNorm(st, z);
    const r = svc.observe(A, z);
    assert.ok(Number.isFinite(r.surprise) && r.surprise > 0, 'observe must report the surprise score');
    assert.ok(
      Math.abs(r.surprise - expected) <= 1e-9 * Math.max(1, expected),
      `surprise ${r.surprise} must equal the full-parameter gradient norm ${expected}`,
    );
    assert.equal(r.updated, true, 'warm-up tiles must update the memory');
    const moved = deltaNorm(before, paramSnapshot(st));
    assert.ok(moved > 0 && moved <= st.cfg.lr * st.cfg.clip + 1e-9, 'warm-up steps are clipped');

    const r2 = svc.observe(A, tile(37, 101, 0.6));
    assert.equal(r2.updated, true);
    assert.equal(st.threshold, null);
    assert.equal(st.seen, 2);
    assert.equal(st.warmupScores.length, 2);
    assert.deepEqual(Array.from(st.warmupScores), [r.surprise, r2.surprise]);

    // Navigation Summary must be read off the live history, not a template.
    const summary = svc.summary(A);
    const mean = st.surpriseHistory.reduce((a, b) => a + b, 0) / st.surpriseHistory.length;
    assert.ok(Math.abs(summary.meanSurprise - mean) < 1e-15);
    assert.equal(summary.observedTiles, 2);
    assert.equal(summary.threshold, null);
    assert.equal(summary.candidateCount, 0, 'no candidate exists before tau is defined');
    assert.equal(summary.highSurpriseFraction, 0);

    // The live state must be reachable at answer time through the system-prompt context layer.
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = assembled.contexts ?? [];
    const sections = assembled.sections ?? [];
    const entry = contexts.find((c) => c.name === 'pathnavigate-online-memory');
    assert.ok(entry, 'the prompt context contribution must be present in real assembly');
    assert.ok(
      !sections.some((s) => s.name === 'pathnavigate-online-memory'),
      'contextMemory must not register a static prompt section',
    );
    const text = typeof entry.text === 'function' ? entry.text() : entry.text;
    assert.equal(typeof text, 'string');
    assert.ok(text.startsWith('Shared online memory'), 'context must carry the declared prefix');
    const line = text.split('\n').find((l) => l.startsWith(`[slide ${A}]`));
    assert.ok(line, 'the served slide summary must be readable');
    const tuple = /mean surprise (-?\d+\.\d+), standard deviation (-?\d+\.\d+), high-surprise fraction (-?\d+\.\d+), (\d+) candidate regions/.exec(line);
    assert.ok(tuple, `summary line must carry the four-tuple: ${line}`);
    assert.equal(tuple[1], summary.meanSurprise.toFixed(4));
    assert.equal(tuple[2], summary.stdSurprise.toFixed(4));
    assert.equal(tuple[3], summary.highSurpriseFraction.toFixed(4));
    assert.equal(Number(tuple[4]), summary.candidateCount);
    assert.equal(text.split(`[slide ${A}]`).length - 1, 1, 'one slide contributes exactly one line');

    // Invalid tile features are rejected without destroying the live state.
    let rejected = false;
    try {
      svc.observe(A, new Float64Array(3));
    } catch {
      rejected = true;
    }
    assert.ok(rejected, 'wrong-length feature must be rejected');
    rejected = false;
    const bad = tile(11, 53, 0.2);
    bad[7] = Number.NaN;
    try {
      svc.observe(A, bad);
    } catch {
      rejected = true;
    }
    assert.ok(rejected, 'non-finite feature must be rejected');
    assert.equal(svc.summary(A).observedTiles, 2, 'rejected input must not advance the slide state');

    // Per-ROI local memory: independent state with the ROI-adaptive warm-up.
    const lm50 = svc.localMemory(50);
    const lm5 = svc.localMemory(5);
    const lm12 = svc.localMemory(12);
    assert.equal(lm50.cfg.warmup, 20);
    assert.equal(lm5.cfg.warmup, 5);
    assert.equal(lm12.cfg.warmup, 12);
    assert.equal(lm50.cfg.dim, 768);
    assert.equal(lm50.threshold, null);
    assert.notEqual(lm50.W1, st.W1, 'local memory must not alias the slide state');
    assert.equal(svc.summary(A).observedTiles, 2, 'creating local memories must not disturb the slide stream');

    // Driving the local memory shows the shorter warm-up closes on its own schedule.
    const localScores = [];
    for (let k = 0; k < lm5.cfg.warmup; k += 1) {
      const o = observe(lm5, tile(29, 61, 0.4));
      assert.equal(o.updated, true, 'local warm-up tiles update');
      localScores.push(o.surprise);
    }
    assert.equal(typeof lm5.threshold, 'number', 'local tau is defined after its adaptive warm-up');
    const lmean = localScores.reduce((a, b) => a + b, 0) / localScores.length;
    let acc = 0;
    for (const v of localScores) acc += (v - lmean) * (v - lmean);
    assert.ok(Math.abs(lm5.threshold - (lmean + lm5.cfg.lambda * Math.sqrt(acc / localScores.length))) < 1e-15);
    assert.equal(lm50.seen, 0, 'the other local memory must stay untouched');

    // reset clears the slide state and the readout.
    assert.equal(svc.reset(A), undefined);
    assert.equal(svc.get(A), null);
    assert.equal(svc.summary(A), null);
    const afterReset = await ctx.systemPrompt.assemble({});
    const resetEntry = (afterReset.contexts ?? []).find((c) => c.name === 'pathnavigate-online-memory');
    const resetText = typeof resetEntry.text === 'function' ? resetEntry.text() : resetEntry.text;
    assert.equal(resetText.includes(`[slide ${A}]`), false, 'reset slide must disappear from the readout');
    const recreated = svc.observe(A, z);
    assert.equal(recreated.updated, true, 'a reset slide is re-created on the next tile');
    assert.equal(svc.summary(A).observedTiles, 1);
  } finally {
    svc.reset(A);
    svc.reset(DET);
  }
}