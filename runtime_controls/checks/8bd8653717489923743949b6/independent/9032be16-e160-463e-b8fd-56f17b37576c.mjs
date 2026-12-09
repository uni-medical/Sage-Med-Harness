// Independent acceptance file for the installed PathNavigate scan-state memory entry
// (declared role: {"role":"contextMemory"}).
//
// Paper basis (PathNavigate, arXiv:2605.23559v1, §3.1, App. B.1, Algorithm 1): every scanned slide owns a
// two-layer GELU reconstruction MLP M_theta: R^d -> R^d; a tile's surprise sigma_i is the PRE-UPDATE Huber
// reconstruction-loss gradient norm taken over ALL parameters theta = {W1,b1,W2,b2}; during the warm-up
// window (Tw tiles) every tile updates the memory; afterwards tau = mean(warmup sigma) + lambda*std(...)
// gates either one clipped SGD step (sigma > tau) or a multiplicative forgetting of every parameter;
// the state is exposed to the orchestrator as a compact Navigation Summary (running mean, std,
// high-surprise fraction, candidate count); per-ROI local memories warm up with
// min(max(Tw/5,5), |P_h(r)|) tiles.
//
// This file is an external acceptance probe. It imports nothing from the plugin source, hardcodes no
// entry id / version / install path, and recomputes every numeric expectation from live service state.
// It fails if the installed version stops publishing the service, changes the mechanism, or breaks the
// explicit gating / update rules above.

const DIM = 768;
const PREFIX = 'Shared online memory';

// ---------------------------------------------------------------- reference math

function gelu(x) {
  return 0.5 * x * (1 + Math.tanh(0.7978845608028654 * (x + 0.044715 * x * x * x)));
}

function geluDeriv(x) {
  const u = 0.7978845608028654 * (x + 0.044715 * x * x * x);
  const t = Math.tanh(u);
  const du = 0.7978845608028654 * (1 + 3 * 0.044715 * x * x);
  return 0.5 * (1 + t) + 0.5 * x * (1 - t * t) * du;
}

// Deterministic, bounded, zero-ish-mean feature vector; independent of any plugin helper.
function patternVec(dim, scale, mul, mod) {
  const v = new Float64Array(dim);
  for (let i = 0; i < dim; i += 1) v[i] = (((i * mul) % mod) / mod - 0.5) * scale;
  return v;
}

// Copies the four parameter blocks plus the reference-visible config. Returning a copy is deliberate:
// the gradient must be evaluated at the parameters that existed before the update, even if the live
// object is mutated later.
function snapshot(state) {
  return {
    W1: state.W1.slice(),
    b1: state.b1.slice(),
    W2: state.W2.slice(),
    b2: state.b2.slice(),
  };
}

function refConfig(state) {
  return { dim: state.cfg.dim, hidden: state.cfg.hidden, huberDelta: state.cfg.huberDelta };
}

// Explicit Frobenius norm over the concatenation of dW1, db1, dW2, db2. No factorization shortcut is
// assumed, so a "weights dropped" or "bias only" implementation cannot satisfy the equality below.
function gradient(params, cfg, z) {
  const d = cfg.dim;
  const h = cfg.hidden;
  const delta = cfg.huberDelta;
  const pre = new Float64Array(h);
  const act = new Float64Array(h);
  const out = new Float64Array(d);
  for (let j = 0; j < h; j += 1) {
    let s = params.b1[j];
    const base = j * d;
    for (let i = 0; i < d; i += 1) s += params.W1[base + i] * z[i];
    pre[j] = s;
    act[j] = gelu(s);
  }
  for (let i = 0; i < d; i += 1) {
    let s = params.b2[i];
    for (let j = 0; j < h; j += 1) s += params.W2[i * h + j] * act[j];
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
    for (let i = 0; i < d; i += 1) s += params.W2[i * h + j] * gOut[i];
    gAct[j] = s * geluDeriv(pre[j]);
  }
  const total = h * d + h + d * h + d;
  const flat = new Float64Array(total);
  let o = 0;
  for (let j = 0; j < h; j += 1) for (let i = 0; i < d; i += 1) flat[o++] = gAct[j] * z[i];
  for (let j = 0; j < h; j += 1) flat[o++] = gAct[j];
  for (let i = 0; i < d; i += 1) for (let j = 0; j < h; j += 1) flat[o++] = gOut[i] * act[j];
  for (let i = 0; i < d; i += 1) flat[o++] = gOut[i];
  let full2 = 0;
  for (let i = 0; i < total; i += 1) full2 += flat[i] * flat[i];
  let bias2 = 0;
  for (let j = 0; j < h; j += 1) {
    const g = flat[h * d + j];
    bias2 += g * g;
  }
  for (let i = 0; i < d; i += 1) {
    const g = flat[h * d + h + d * h + i];
    bias2 += g * g;
  }
  return { full: Math.sqrt(full2), bias: Math.sqrt(bias2), flat };
}

function clip(vec, maxNorm) {
  let n = 0;
  for (let i = 0; i < vec.length; i += 1) n += vec[i] * vec[i];
  n = Math.sqrt(n);
  if (n <= maxNorm || n === 0) return vec;
  const s = maxNorm / n;
  const out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] * s;
  return out;
}

// ---------------------------------------------------------------- generic helpers

function relClose(a, b, rel = 1e-9) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b), 1e-12);
}

function deltaNorm(before, after) {
  let s = 0;
  for (const key of ['W1', 'b1', 'W2', 'b2']) {
    const a = before[key];
    const b = after[key];
    for (let i = 0; i < a.length; i += 1) s += (b[i] - a[i]) * (b[i] - a[i]);
  }
  return Math.sqrt(s);
}

function meanStd(values) {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const ss = values.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return { mean, pop: Math.sqrt(ss / n), sample: Math.sqrt(ss / (n - 1)) };
}

// Applies the expected single clipped SGD step and compares every parameter of the four blocks.
function assertClippedStep(assert, state, before, flatGrad, lr, label) {
  const clipped = clip(flatGrad, state.cfg.clip);
  const d = state.cfg.dim;
  const h = state.cfg.hidden;
  const layout = [
    ['W1', 0, 'h*d'],
    ['b1', h * d, 'h'],
    ['W2', h * d + h, 'd*h'],
    ['b2', h * d + h + d * h, 'd'],
  ];
  let worst = 0;
  let bad = 0;
  for (const [key, offset, sizeSpec] of layout) {
    const size = sizeSpec === 'h*d' ? h * d : sizeSpec === 'd*h' ? d * h : sizeSpec === 'h' ? h : d;
    const param = state[key];
    const base = before[key];
    for (let i = 0; i < size; i += 1) {
      const expected = base[i] - lr * clipped[offset + i];
      const diff = Math.abs(param[i] - expected);
      if (diff > worst) worst = diff;
      if (diff > 1e-12 + 1e-9 * Math.abs(expected) && bad < 3) bad += 1;
    }
  }
  assert.ok(bad === 0, `${label}: every parameter must move by -lr*clip(grad); worst abs diff ${worst}`);
  assert.ok(worst <= 1e-12, `${label}: the single clipped SGD step must match exactly (worst ${worst})`);
}

function makeRunner(assert) {
  const failures = [];
  async function run(name, fn) {
    try {
      await fn();
    } catch (error) {
      failures.push(`${name}: ${error && error.message ? error.message : String(error)}`);
    }
  }
  function finish(label) {
    if (failures.length > 0) {
      throw new Error(`${label} failed (${failures.length}):\n- ${failures.join('\n- ')}`);
    }
  }
  return { run, finish };
}

function summaryOf(state) {
  return {
    mean: state.meanSurprise,
    std: state.stdSurprise,
    high: state.highSurpriseFraction,
    candidates: state.candidateCount,
    observed: state.observedTiles,
    threshold: state.threshold,
    updates: state.updates,
    decays: state.decays,
  };
}

function textOf(sectionOrContext) {
  if (!sectionOrContext) return '';
  const text = sectionOrContext.text;
  if (typeof text === 'string') return text;
  if (typeof text === 'function') {
    try {
      const value = sectionOrContext.text({});
      return typeof value === 'string' ? value : '';
    } catch (error) {
      return '';
    }
  }
  return '';
}

// ---------------------------------------------------------------- runtime check

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'contextMemory', 'this entry must be checked as a context-memory role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');

  const svc = ctx.reflect.get('pathnavigateOnlineMemory');
  if (!svc || typeof svc.create !== 'function' || typeof svc.observe !== 'function' || typeof svc.summary !== 'function') {
    throw new Error('the installed entry must publish the pathnavigateOnlineMemory service through ctx.provide');
  }

  const { run, finish } = makeRunner(assert);
  const A = 'audit-A';
  const DET = 'audit-det';
  const B = 'audit-B';
  const GATE = 'audit-gate';
  const Z1 = patternVec(DIM, 0.3, 73, 199);
  const Z2 = patternVec(DIM, 0.6, 37, 101);
  const ZW = patternVec(DIM, 0.3, 73, 199);
  const ZH = patternVec(DIM, 2.0, 41, 97);

  let st = null;
  let gate = null;
  let init = null;

  await run('fresh per-slide memory exposes the paper defaults', async () => {
    st = svc.create(A);
    init = snapshot(st);
    const det = svc.create(DET);
    assert.ok(st && typeof st === 'object', 'create(slideId) must return the memory state');
    assert.equal(st.cfg.dim, 768, 'feature width must be 768');
    assert.equal(st.cfg.hidden, 768, 'hidden width must be 768');
    assert.equal(st.cfg.lr, 0.05, 'SGD learning rate must be 0.05');
    assert.equal(st.cfg.clip, 5.0, 'gradient clip norm must be 5.0');
    assert.equal(st.cfg.forgetting, 0.999, 'forgetting factor must be 0.999');
    assert.equal(st.cfg.warmup, 100, 'warm-up window must be 100 tiles');
    assert.equal(st.cfg.lambda, 1.0, 'threshold lambda must be 1.0');
    assert.equal(st.cfg.huberDelta, 1.0, 'Huber delta must be 1.0');
    assert.ok(st.W1.length === 768 * 768 && st.W2.length === 768 * 768, 'both weight blocks must be 768x768');
    assert.ok(st.b1.length === 768 && st.b2.length === 768, 'both bias blocks must be 768');
    assert.equal(st.threshold, null, 'no threshold before the warm-up window is complete');
    assert.equal(st.seen, 0, 'a fresh slide has observed no tile');
    assert.equal(svc.get(A), st, 'get() must return the same live state');
    assert.ok(svc.slides().includes(A) && svc.slides().includes(DET), 'browsed slides must be listed');
    const fresh = svc.summary(A);
    assert.equal(fresh.observedTiles, 0, 'a fresh slide reports zero observed tiles');
    assert.equal(fresh.threshold, null, 'a fresh slide reports no threshold');
    // deterministic initialisation per slide (same seed => same starting parameters)
    assert.ok(det.W1[17] === st.W1[17] && det.b2[5] === st.b2[5], 'slides must start from the fixed seed');
    svc.reset(DET);
  });

  await run('surprise is the pre-update Huber gradient norm over all parameters', async () => {
    const before = snapshot(st);
    const expected = gradient(before, refConfig(st), Z1);
    assert.ok(expected.full > expected.bias * 1.05, 'the weight blocks must contribute to the gradient norm');
    const result = svc.observe(A, Z1);
    assert.ok(Number.isFinite(result.surprise), 'observe() must report a finite surprise');
    assert.ok(relClose(result.surprise, expected.full, 1e-9), `surprise ${result.surprise} must equal the full gradient norm ${expected.full}`);
    assert.ok(!relClose(result.surprise, expected.bias, 1e-6), 'a bias-only gradient norm must not satisfy the mechanism');
    assert.equal(result.updated, true, 'a warm-up tile must update the memory');
    assert.equal(st.threshold, null, 'the threshold must stay open during warm-up');
    const moved = deltaNorm(before, snapshot(st));
    assert.ok(moved > 0, 'the update must move the parameters');
    assert.ok(moved <= st.cfg.lr * st.cfg.clip + 1e-9, `the clipped step ${moved} must not exceed lr*clip`);
    const after = gradient(snapshot(st), refConfig(st), Z1);
    assert.ok(Math.abs(after.full - expected.full) / expected.full > 1e-6, 'the pre-update value must not be taken after the update');
  });

  await run('every warm-up tile updates and tau = mean + lambda*std', async () => {
    gate = svc.create(GATE);
    const warmup = gate.cfg.warmup;
    for (let k = 0; k < warmup; k += 1) {
      const result = svc.observe(GATE, ZW);
      assert.equal(result.updated, true, `warm-up tile ${k} must update the memory`);
      if (k < warmup - 1) {
        assert.equal(gate.threshold, null, `the threshold must stay open at warm-up tile ${k}`);
      } else {
        assert.ok(gate.threshold !== null, 'the threshold must be fixed by the last warm-up tile');
      }
    }
    assert.equal(gate.warmupScores.length, 100, 'every warm-up surprise must be recorded');
    assert.equal(gate.updates, 100, 'all 100 warm-up tiles must update');
    assert.equal(gate.decays, 0, 'no forgetting during warm-up');
    const stats = meanStd(gate.warmupScores);
    const lambda = gate.cfg.lambda;
    assert.ok(
      relClose(gate.threshold, stats.mean + lambda * stats.pop, 1e-12) ||
        relClose(gate.threshold, stats.mean + lambda * stats.sample, 1e-12),
      `tau ${gate.threshold} must equal mean ${stats.mean} + ${lambda}*std (${stats.pop} population / ${stats.sample} sample)`,
    );
  });

  await run('after warm-up tau gates one clipped SGD step against multiplicative forgetting', async () => {
    let decayed = 0;
    for (let k = 0; k < 3; k += 1) {
      const before = snapshot(gate);
      const result = svc.observe(GATE, ZW);
      assert.equal(result.updated, result.surprise > gate.threshold, 'the update decision must follow sigma > tau exactly');
      if (result.updated) continue;
      decayed += 1;
      const f = gate.cfg.forgetting;
      for (const [key, index] of [['W1', 0], ['W1', 12345], ['b1', 3], ['W2', 777], ['b2', 9]]) {
        assert.ok(relClose(gate[key][index], before[key][index] * f, 1e-15), `${key}[${index}] must be multiplied by the forgetting factor`);
      }
    }
    assert.ok(decayed >= 1, 'a same-distribution post-warm-up tile must be forgotten, not learned');
    const before = snapshot(gate);
    const grad = gradient(before, refConfig(gate), ZH);
    assert.ok(grad.full > gate.threshold, 'a high-amplitude tile must exceed the threshold');
    const step = svc.observe(GATE, ZH);
    assert.equal(step.updated, true, 'a tile above tau must update the memory');
    assert.equal(step.threshold, gate.threshold, 'observe() must report the fixed threshold');
    assertClippedStep(assert, gate, before, grad.flat, gate.cfg.lr, 'above tau');
  });

  await run('navigation summary is recomputed from the live running statistics', async () => {
    const history = gate.surpriseHistory;
    const summary = svc.summary(GATE);
    assert.equal(summary.observedTiles, history.length, 'observedTiles must equal the recorded history');
    const stats = meanStd(history);
    assert.ok(relClose(summary.meanSurprise, stats.mean, 1e-12), `running mean ${summary.meanSurprise} must equal ${stats.mean}`);
    assert.ok(relClose(summary.stdSurprise, stats.pop, 1e-12) || relClose(summary.stdSurprise, stats.sample, 1e-12), 'running std must match the history');
    assert.equal(summary.threshold, gate.threshold, 'the summary must expose the fixed threshold');
    assert.equal(summary.updates + summary.decays, history.length, 'updates + decays must account for every observed tile');
    let highAll = 0;
    let highPost = 0;
    for (let i = 0; i < history.length; i += 1) {
      if (history[i] > gate.threshold) {
        highAll += 1;
        if (i >= gate.cfg.warmup) highPost += 1;
      }
    }
    const wholeFraction = history.length > 0 ? highAll / history.length : 0;
    const postFraction = history.length > gate.cfg.warmup ? highPost / (history.length - gate.cfg.warmup) : 0;
    assert.ok(
      summary.candidateCount === highAll || summary.candidateCount === highPost,
      `candidate count ${summary.candidateCount} must equal the number of tiles above tau (whole ${highAll} / post-warm-up ${highPost})`,
    );
    const consistent = summary.candidateCount === highAll ? relClose(summary.highSurpriseFraction, wholeFraction, 1e-12) : relClose(summary.highSurpriseFraction, postFraction, 1e-12);
    assert.ok(consistent, `high-surprise fraction ${summary.highSurpriseFraction} must match the reported candidate convention`);
    assert.ok(summary.highSurpriseFraction >= 0 && summary.highSurpriseFraction <= 1, 'the fraction must be a proportion');
  });

  await run('slides keep independent memories', async () => {
    assert.equal(st.seen, 1, 'the other slide must not receive tiles');
    const fresh = svc.create('audit-probe');
    assert.ok(fresh.W2[3] === init.W2[3] && fresh.b1[9] === init.b1[9], 'an untouched slide must keep the initial parameters');
    const beforeA = JSON.stringify(summaryOf(svc.summary(A)));
    svc.observe(B, Z2);
    const afterA = JSON.stringify(summaryOf(svc.summary(A)));
    assert.equal(afterA, beforeA, 'observing one slide must not change another slide summary');
    assert.equal(st.seen, 1, 'observing slide B must not advance slide A');
    svc.reset(B);
    assert.equal(svc.get(B), null, 'reset() must remove the slide state');
    assert.equal(svc.summary(B), null, 'reset() must remove the slide summary');
    assert.ok(!svc.slides().includes(B), 'a reset slide must leave the listing');
    svc.reset('audit-probe');
  });

  await run('per-ROI local memories use min(max(Tw/5,5),|P|) warm-up', async () => {
    const many = svc.localMemory(50);
    const few = svc.localMemory(5);
    const tiny = svc.localMemory(3);
    const exact = svc.localMemory(12);
    const capped = svc.localMemory(1000);
    assert.equal(many.cfg.warmup, 20, 'local warm-up for 50 patches must be 20');
    assert.equal(few.cfg.warmup, 5, 'local warm-up for 5 patches must be 5');
    assert.equal(tiny.cfg.warmup, 3, 'local warm-up must clamp to the observed patch count');
    assert.equal(exact.cfg.warmup, 12, 'local warm-up must clamp to 12 patches');
    assert.equal(capped.cfg.warmup, 20, 'local warm-up must be capped at Tw/5');
    assert.equal(many.cfg.dim, 768, 'local memories must use the same feature width');
    assert.equal(many.seen, 0, 'a new local memory starts empty');
    assert.ok(many !== few && few !== tiny, 'each ROI must receive its own state');
    assert.ok(svc.slides().includes('audit-A') && !svc.slides().includes('local'), 'local memories must not be registered as slides');
  });

  await run('the shared memory reaches the system prompt as a live context section', async () => {
    for (const id of svc.slides()) svc.reset(id);
    assert.equal(svc.slides().length, 0, 'all scanned slides must be cleared for the empty-state probe');
    const probe = svc.create(A);
    svc.observe(A, Z1);
    svc.observe(A, Z2);
    const summary = svc.summary(A);
    assert.equal(summary.observedTiles, 2, 'the probe slide must report the observed tiles');
    assert.equal(probe.seen, 2, 'the probe state must count both tiles');

    const assembled = await ctx.systemPrompt.assemble({});
    assert.ok(Array.isArray(assembled.sections) && Array.isArray(assembled.contexts), 'assemble() must expose sections and contexts');
    const loaded = assembled.contexts.filter((entry) => textOf(entry).includes(PREFIX));
    assert.equal(loaded.length, 1, 'the shared memory must be injected as exactly one context');
    assert.equal(assembled.sections.some((entry) => textOf(entry).includes(PREFIX)), false, 'the memory must be a context, not a static section');
    const text = textOf(loaded[0]);
    assert.ok(text.includes(`[slide ${A}]`), 'the prompt context must name the scanned slide');
    assert.equal(text.split(`[slide ${A}]`).length - 1, 1, 'a slide must appear once in the prompt context');
    assert.ok(text.includes(`mean surprise ${summary.meanSurprise.toFixed(4)}`), 'the prompt context must carry the running surprise mean');
    assert.ok(text.includes(`standard deviation ${summary.stdSurprise.toFixed(4)}`), 'the prompt context must carry the running standard deviation');
    assert.ok(text.includes(`${summary.candidateCount} candidate regions`), 'the prompt context must carry the candidate count');

    svc.reset(A);
    assert.equal(svc.summary(A), null, 'reset() must drop the summary');
    const empty = await ctx.systemPrompt.assemble({});
    const emptyText = textOf(empty.contexts.find((entry) => textOf(entry).includes(PREFIX)) || {});
    assert.ok(emptyText.includes('no slide has been scanned yet in this session'), 'an empty scan state must still be announced');
    assert.equal(emptyText.includes('[slide '), false, 'an empty scan state must not claim a scanned slide');
  });

  await run('invalid tile input is rejected without corrupting the state', async () => {
    const BOUND = 'audit-bound';
    const st2 = svc.create(BOUND);
    svc.observe(BOUND, Z1);
    const before = JSON.stringify(summaryOf(svc.summary(BOUND)));
    let threw = false;
    try {
      svc.observe(BOUND, new Float64Array(DIM - 1));
    } catch (error) {
      threw = true;
    }
    assert.ok(threw, 'a tile with the wrong feature width must be rejected');
    threw = false;
    try {
      svc.observe(BOUND, new Float64Array(DIM).fill(Number.NaN));
    } catch (error) {
      threw = true;
    }
    assert.ok(threw, 'a non-finite tile must be rejected');
    assert.equal(JSON.stringify(summaryOf(svc.summary(BOUND))), before, 'a rejected tile must not change the state');
    assert.equal(st2.seen, 1, 'a rejected tile must not be counted');
    assert.equal(svc.get('never-observed'), null, 'unknown slides must resolve to null');
    assert.equal(svc.summary('never-observed'), null, 'unknown slides must have no summary');
    svc.reset('never-observed');
    // leave the shared service empty so that a later integration phase starts from a known state
    for (const id of svc.slides()) svc.reset(id);
    assert.equal(svc.slides().length, 0, 'the runtime probe must release every slide memory');
  });

  finish('runtimeCheck');
}

// ---------------------------------------------------------------- integration check

function messageText(message) {
  if (!message) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block === 'string' ? block : block && typeof block.text === 'string' ? block.text : ''))
      .join('\n');
  }
  return '';
}

function requestMessages(request) {
  return request && Array.isArray(request.messages) ? request.messages : [];
}

// Newest request body that carries the shared-memory context, newest message first.
function latestContextText(requests) {
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    const messages = requestMessages(requests[i]);
    for (let j = messages.length - 1; j >= 0; j -= 1) {
      const text = messageText(messages[j]);
      if (text.includes(PREFIX)) return text;
    }
  }
  return '';
}

function countOf(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function tileStream(scale, count) {
  const stream = [];
  for (let k = 0; k < count; k += 1) stream.push(patternVec(DIM, scale, 53 + k * 2, 191 + k));
  return stream;
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'contextMemory', 'this entry must be checked as a context-memory role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string');
  assert.ok(typeof runTask === 'function', 'the integration check needs the real runTask harness');

  const svc = ctx.reflect.get('pathnavigateOnlineMemory');
  if (!svc || typeof svc.observe !== 'function' || typeof svc.summary !== 'function') {
    throw new Error('the installed entry must publish the pathnavigateOnlineMemory service through ctx.provide');
  }

  const SLIDE = 'integration-slide';
  let phase1 = null;
  let phase2 = null;

  // Phase 1: a low-magnitude scan stream. The agent receives the live navigation summary.
  let captured1 = null;
  await runTask({
    prompt: 'Read the low-magnification scan statistics in your runtime context and state the numbers you see.',
    responses: ['Read the scan statistics from the runtime context.'],
    before: () => {
      svc.reset(SLIDE);
      for (const tile of tileStream(0.3, 6)) svc.observe(SLIDE, tile);
      phase1 = svc.summary(SLIDE);
      assert.equal(phase1.observedTiles, 6, 'phase 1 must scan six tiles');
      assert.ok(phase1.meanSurprise > 0, 'phase 1 must produce a positive running surprise mean');
      assert.equal(phase1.threshold, null, 'six tiles stay inside the 100-tile warm-up window');
    },
    after: (agent, { requests, events }) => {
      captured1 = { requests, events };
      assert.ok(requests.length >= 1, 'the real model request must be issued');
      const text = latestContextText(requests);
      assert.ok(text.includes(`[slide ${SLIDE}]`), 'the request body must contain the shared-memory context for the scanned slide');
      assert.ok(text.includes(`mean surprise ${phase1.meanSurprise.toFixed(4)}`), 'the model-visible context must carry the live surprise mean');
      assert.ok(text.includes(`${phase1.candidateCount} candidate regions`), 'the model-visible context must carry the live candidate count');
    },
  });
  assert.ok(captured1 && captured1.requests.length >= 1, 'phase 1 must return the real request body');
  const messages1 = captured1.requests[captured1.requests.length - 1].messages || [];
  assert.ok(messages1.some((message) => messageText(message).includes(phase1.meanSurprise.toFixed(4))), 'the summary numbers must reach the model request');
  const events1 = captured1.events.filter((event) => event && event.type === 'assistant/message');
  assert.ok(events1.some((event) => messageText(event.data && event.data.message).includes('Read the scan statistics')), 'the assistant turn must complete');
  const phase1Text = latestContextText(captured1.requests);
  assert.equal(countOf(phase1Text, `[slide ${SLIDE}]`), 1, 'one scanned slide must yield exactly one slide line per request body');

  // Phase 2: the same task after a much higher-amplitude scan stream. The visible context must follow the state.
  let captured2 = null;
  await runTask({
    prompt: 'Read the low-magnification scan statistics in your runtime context and state the numbers you see.',
    responses: ['Read the updated scan statistics from the runtime context.'],
    before: () => {
      svc.reset(SLIDE);
      for (const tile of tileStream(2.5, 6)) svc.observe(SLIDE, tile);
      phase2 = svc.summary(SLIDE);
      assert.equal(phase2.observedTiles, 6, 'phase 2 must scan six tiles');
      assert.ok(phase2.meanSurprise > phase1.meanSurprise, 'the higher-amplitude stream must raise the running surprise mean');
    },
    after: (agent, { requests, events }) => {
      captured2 = { requests, events };
      assert.ok(requests.length >= 1, 'the real model request must be issued');
      const text = latestContextText(requests);
      assert.ok(text.includes(`[slide ${SLIDE}]`), 'the request body must contain the shared-memory context for the scanned slide');
      assert.ok(text.includes(`mean surprise ${phase2.meanSurprise.toFixed(4)}`), 'the model-visible context must be refreshed from the live state');
      assert.ok(!text.includes(`mean surprise ${phase1.meanSurprise.toFixed(4)}`), 'the context must not replay the earlier scan numbers');
    },
  });
  assert.ok(captured2 && captured2.requests.length >= 1, 'phase 2 must return the real request body');
  const phase2Text = latestContextText(captured2.requests);
  assert.notEqual(phase2Text, phase1Text, 'the injected context must change with the scanned state');
  const events2 = captured2.events.filter((event) => event && event.type === 'assistant/message');
  assert.ok(events2.some((event) => messageText(event.data && event.data.message).includes('Read the updated scan statistics')), 'the assistant turn must complete');

  // Phase 3: no scan at all. The mechanism must announce an empty state instead of stale statistics.
  let captured3 = null;
  await runTask({
    prompt: 'Read the low-magnification scan statistics in your runtime context and state the numbers you see.',
    responses: ['No slide has been scanned in this session.'],
    before: () => {
      svc.reset(SLIDE);
      // The runtime probe and earlier phases share this service; release every slide so the
      // no-scan state is real and the empty-state prose is what the model actually receives.
      for (const id of svc.slides()) svc.reset(id);
      assert.equal(svc.summary(SLIDE), null, 'the scan state must be empty before phase 3');
      assert.equal(svc.slides().length, 0, 'no slide may remain registered in phase 3');
    },
    after: (agent, { requests, events }) => {
      captured3 = { requests, events };
      assert.ok(requests.length >= 1, 'the real model request must be issued');
      const text = latestContextText(requests);
      assert.ok(text.includes('no slide has been scanned yet in this session'), 'an empty scan state must be announced to the model');
      assert.equal(text.includes('[slide '), false, 'an empty scan state must not claim a scanned slide');
      assert.ok(text.includes(PREFIX), 'the context section must stay registered when the memory is empty');
    },
  });
  assert.ok(captured3 && captured3.requests.length >= 1, 'phase 3 must return the real request body');
  assert.ok(
    captured3.events.some((event) => event && event.type === 'user/message' && messageText(event.data).includes('low-magnification scan statistics')),
    'the real user prompt must be persisted on the session surface',
  );
}