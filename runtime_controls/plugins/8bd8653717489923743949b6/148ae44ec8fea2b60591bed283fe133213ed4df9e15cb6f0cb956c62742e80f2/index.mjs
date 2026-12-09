// LOCKED: false
// Per-slide online reconstruction memory for pathology tile features (contextMemory role).
//
// Paper basis (PathNavigate, arXiv:2605.23559v1, §3.1 and App. B.1): each slide gets a fresh
// two-layer GELU reconstruction MLP M_theta: R^d -> R^d over frozen tile features. The surprise of a
// tile is the *pre-update* Huber reconstruction-loss gradient norm over all parameters
// theta = {W1, b1, W2, b2}. Every tile updates the memory during the warm-up window Tw; afterwards
// tau = mean(warmup scores) + lambda * std(warmup scores), a tile with sigma > tau takes exactly one
// clipped SGD step, otherwise every parameter is multiplied by the forgetting factor. A compact
// Navigation Summary (running mean, std, high-surprise fraction, candidate count) is exposed as a
// slide-level system-prompt context. Per-ROI local memories re-initialize with a shorter
// ROI-adaptive warm-up. All arithmetic is deterministic pure JS: no model calls, no I/O.

export const name = 'pathnavigate-online-memory';
export const inject = ['systemPrompt'];

const DEFAULTS = {
  dim: 768,
  hidden: 768,
  lr: 0.05,
  clip: 5.0,
  forgetting: 0.999,
  warmup: 100,
  lambda: 1.0,
  huberDelta: 1.0,
  seed: 1234567,
  sectionName: 'pathnavigate-online-memory',
  sectionOrder: 40,
};

const CONTEXT_PREFIX = 'Shared online memory';
const EMPTY_TEXT = `${CONTEXT_PREFIX}: no slide has been scanned yet in this session.`;

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertVector(v, dim, label) {
  if (!Array.isArray(v) && !(v instanceof Float64Array)) {
    throw new TypeError(`${label} must be an array of numbers`);
  }
  if (v.length !== dim) {
    throw new RangeError(`${label} must have length ${dim}, got ${v.length}`);
  }
  for (let i = 0; i < v.length; i += 1) {
    assertFiniteNumber(v[i], `${label}[${i}]`);
  }
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gelu(x) {
  // tanh approximation of GELU, deterministic
  const c = Math.sqrt(2 / Math.PI);
  return 0.5 * x * (1 + Math.tanh(c * (x + 0.044715 * x * x * x)));
}

function geluDeriv(x) {
  const c = Math.sqrt(2 / Math.PI);
  const t = Math.tanh(c * (x + 0.044715 * x * x * x));
  const inner = c * (1 + 3 * 0.044715 * x * x);
  return 0.5 * (1 + t) + 0.5 * x * (1 - t * t) * inner;
}

function huberLoss(pred, target, delta) {
  let loss = 0;
  for (let i = 0; i < pred.length; i += 1) {
    const r = pred[i] - target[i];
    const a = Math.abs(r);
    loss += a <= delta ? 0.5 * r * r : delta * (a - 0.5 * delta);
  }
  return loss / pred.length;
}

function huberGrad(pred, target, delta) {
  const g = new Float64Array(pred.length);
  for (let i = 0; i < pred.length; i += 1) {
    const r = pred[i] - target[i];
    const a = Math.abs(r);
    g[i] = (a <= delta ? r : delta * Math.sign(r)) / pred.length;
  }
  return g;
}

function meanStd(values) {
  if (values.length === 0) return { mean: 0, std: 0 };
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  let acc = 0;
  for (const v of values) {
    const d = v - mean;
    acc += d * d;
  }
  return { mean, std: Math.sqrt(acc / values.length) };
}

function clipNorm(vec, maxNorm) {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm <= maxNorm || norm === 0) return vec;
  const scale = maxNorm / norm;
  const out = new Float64Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] * scale;
  return out;
}

/**
 * Create a fresh online memory state. Deterministic given the seed.
 */
export function createMemory(config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  assertPositiveInt(cfg.dim, 'dim');
  assertPositiveInt(cfg.hidden, 'hidden');
  assertFiniteNumber(cfg.lr, 'lr');
  assertFiniteNumber(cfg.clip, 'clip');
  assertFiniteNumber(cfg.forgetting, 'forgetting');
  assertPositiveInt(cfg.warmup, 'warmup');
  assertFiniteNumber(cfg.lambda, 'lambda');
  assertFiniteNumber(cfg.huberDelta, 'huberDelta');
  if (cfg.lr <= 0) throw new RangeError('lr must be > 0');
  if (cfg.clip <= 0) throw new RangeError('clip must be > 0');
  if (!(cfg.forgetting > 0 && cfg.forgetting <= 1)) {
    throw new RangeError('forgetting must be in (0, 1]');
  }
  if (cfg.huberDelta <= 0) throw new RangeError('huberDelta must be > 0');

  const rand = mulberry32(cfg.seed);
  const d = cfg.dim;
  const h = cfg.hidden;
  const W1 = new Float64Array(h * d);
  const b1 = new Float64Array(h);
  const W2 = new Float64Array(d * h);
  const b2 = new Float64Array(d);
  const scale1 = Math.sqrt(2 / d);
  const scale2 = Math.sqrt(2 / h);
  for (let i = 0; i < W1.length; i += 1) W1[i] = (rand() * 2 - 1) * scale1;
  for (let i = 0; i < W2.length; i += 1) W2[i] = (rand() * 2 - 1) * scale2;

  const state = {
    cfg,
    W1,
    b1,
    W2,
    b2,
    warmupScores: [],
    surpriseHistory: [],
    threshold: null,
    updates: 0,
    decays: 0,
    seen: 0,
  };
  return state;
}

function forward(state, z) {
  const { W1, b1, W2, b2, cfg } = state;
  const d = cfg.dim;
  const h = cfg.hidden;
  const pre = new Float64Array(h);
  const act = new Float64Array(h);
  for (let j = 0; j < h; j += 1) {
    let s = b1[j];
    const base = j * d;
    for (let i = 0; i < d; i += 1) s += W1[base + i] * z[i];
    pre[j] = s;
    act[j] = gelu(s);
  }
  const out = new Float64Array(d);
  for (let i = 0; i < d; i += 1) {
    let s = b2[i];
    for (let j = 0; j < h; j += 1) s += W2[i * h + j] * act[j];
    out[i] = s;
  }
  return { pre, act, out };
}

/**
 * Reconstruction-loss gradient at the *current* state, over all parameters
 * theta = {W1, b1, W2, b2}. Pure: does not mutate state.
 *
 * The weight blocks are outer products, dW1 = gAct (x) z and dW2 = gOut (x) act, so their squared
 * Frobenius norms factor into ||gAct||^2 * ||z||^2 and ||gOut||^2 * ||act||^2. Together with the
 * bias blocks this is exactly ||grad_theta Huber||_F^2 (paper Eq. 3), the pre-update surprise.
 */
function reconstructionGradient(state, z) {
  const { pre, act, out } = forward(state, z);
  const gOut = huberGrad(out, z, state.cfg.huberDelta);
  const d = state.cfg.dim;
  const h = state.cfg.hidden;
  const gAct = new Float64Array(h);
  for (let j = 0; j < h; j += 1) {
    let s = 0;
    for (let i = 0; i < d; i += 1) s += state.W2[i * h + j] * gOut[i];
    gAct[j] = s * geluDeriv(pre[j]);
  }
  let gOut2 = 0;
  let gAct2 = 0;
  let z2 = 0;
  let act2 = 0;
  for (let i = 0; i < d; i += 1) {
    gOut2 += gOut[i] * gOut[i];
    z2 += z[i] * z[i];
  }
  for (let j = 0; j < h; j += 1) {
    gAct2 += gAct[j] * gAct[j];
    act2 += act[j] * act[j];
  }
  const full2 = gOut2 + gAct2 + gAct2 * z2 + gOut2 * act2;
  return { act, gOut, gAct, full2, loss: huberLoss(out, z, state.cfg.huberDelta) };
}

/**
 * Compute the pre-update surprise score: the Huber reconstruction-gradient norm over ALL
 * parameters (paper Eq. 3 / App. B.1). Pure: does not mutate state.
 */
export function surpriseScore(state, z) {
  if (!state || typeof state !== 'object') throw new TypeError('state is required');
  assertVector(z, state.cfg.dim, 'z');
  return Math.sqrt(reconstructionGradient(state, z).full2);
}

function applySgdStep(state, z, gOut, gAct, act) {
  const { cfg, W1, b1, W2, b2 } = state;
  const d = cfg.dim;
  const h = cfg.hidden;
  const dW2 = new Float64Array(d * h);
  const db2 = new Float64Array(d);
  for (let i = 0; i < d; i += 1) {
    db2[i] = gOut[i];
    for (let j = 0; j < h; j += 1) dW2[i * h + j] = gOut[i] * act[j];
  }
  const dW1 = new Float64Array(h * d);
  const db1 = new Float64Array(h);
  for (let j = 0; j < h; j += 1) {
    db1[j] = gAct[j];
    for (let i = 0; i < d; i += 1) dW1[j * d + i] = gAct[j] * z[i];
  }
  const flat = new Float64Array(dW1.length + db1.length + dW2.length + db2.length);
  let o = 0;
  flat.set(dW1, o); o += dW1.length;
  flat.set(db1, o); o += db1.length;
  flat.set(dW2, o); o += dW2.length;
  flat.set(db2, o);
  const clipped = clipNorm(flat, cfg.clip);
  let p = 0;
  for (let i = 0; i < W1.length; i += 1) W1[i] -= cfg.lr * clipped[p++];
  for (let i = 0; i < b1.length; i += 1) b1[i] -= cfg.lr * clipped[p++];
  for (let i = 0; i < W2.length; i += 1) W2[i] -= cfg.lr * clipped[p++];
  for (let i = 0; i < b2.length; i += 1) b2[i] -= cfg.lr * clipped[p++];
}

function decay(state) {
  const f = state.cfg.forgetting;
  const { W1, b1, W2, b2 } = state;
  for (let i = 0; i < W1.length; i += 1) W1[i] *= f;
  for (let i = 0; i < b1.length; i += 1) b1[i] *= f;
  for (let i = 0; i < W2.length; i += 1) W2[i] *= f;
  for (let i = 0; i < b2.length; i += 1) b2[i] *= f;
}

/**
 * Observe one tile feature: compute the pre-update surprise, then update or decay the memory.
 * Returns { surprise, updated, threshold }.
 */
export function observe(state, z) {
  if (!state || typeof state !== 'object') throw new TypeError('state is required');
  assertVector(z, state.cfg.dim, 'z');
  // Gradients are evaluated before this tile touches the parameters (paper Eq. 3).
  const grad = reconstructionGradient(state, z);
  const sigma = Math.sqrt(grad.full2);
  state.seen += 1;
  state.surpriseHistory.push(sigma);

  const inWarmup = state.warmupScores.length < state.cfg.warmup;
  if (inWarmup) {
    state.warmupScores.push(sigma);
    applySgdStep(state, z, grad.gOut, grad.gAct, grad.act);
    state.updates += 1;
    if (state.warmupScores.length === state.cfg.warmup) {
      const { mean, std } = meanStd(state.warmupScores);
      state.threshold = mean + state.cfg.lambda * std;
    }
    return { surprise: sigma, updated: true, threshold: state.threshold };
  }

  if (state.threshold === null) {
    const { mean, std } = meanStd(state.warmupScores);
    state.threshold = mean + state.cfg.lambda * std;
  }

  if (sigma > state.threshold) {
    applySgdStep(state, z, grad.gOut, grad.gAct, grad.act);
    state.updates += 1;
    return { surprise: sigma, updated: true, threshold: state.threshold };
  }

  decay(state);
  state.decays += 1;
  return { surprise: sigma, updated: false, threshold: state.threshold };
}

/**
 * Compact Navigation Summary readout of the same online state.
 *
 * tau is defined only once the warm-up window closes, so the threshold is applied post hoc to the
 * running surprise history: candidateCount is the number of observed tiles whose surprise exceeds
 * tau and highSurpriseFraction is that count over the observed tiles. Before tau exists no tile is
 * reported as a candidate and the fraction is 0.
 */
export function navigationSummary(state) {
  if (!state || typeof state !== 'object') throw new TypeError('state is required');
  const { mean, std } = meanStd(state.surpriseHistory);
  const threshold = state.threshold;
  const observed = state.surpriseHistory.length;
  let high = 0;
  if (threshold !== null) {
    for (const s of state.surpriseHistory) if (s > threshold) high += 1;
  }
  const fraction = observed === 0 ? 0 : high / observed;
  return {
    meanSurprise: mean,
    stdSurprise: std,
    highSurpriseFraction: fraction,
    candidateCount: high,
    observedTiles: observed,
    threshold,
    updates: state.updates,
    decays: state.decays,
  };
}

/**
 * ROI-adaptive local warm-up length: min(max(Tw/5, 5), |Ph(r)|).
 */
export function localWarmup(baseWarmup, patchCount) {
  assertPositiveInt(baseWarmup, 'baseWarmup');
  if (!Number.isInteger(patchCount) || patchCount < 0) {
    throw new TypeError('patchCount must be a non-negative integer');
  }
  const scaled = Math.floor(baseWarmup / 5);
  const lower = Math.max(scaled, 5);
  return Math.min(lower, patchCount);
}

/**
 * Create an independent local memory for one ROI.
 */
export function createLocalMemory(config, patchCount) {
  const warm = localWarmup(config?.warmup ?? DEFAULTS.warmup, patchCount);
  return createMemory({ ...config, warmup: Math.max(warm, 1) });
}

/**
 * Rank patches inside one ROI by local surprise, keep top T.
 */
export function selectTopPatches(localState, patches, topT) {
  if (!Array.isArray(patches)) throw new TypeError('patches must be an array');
  assertPositiveInt(topT, 'topT');
  const scored = patches.map((p, idx) => ({
    index: idx,
    surprise: surpriseScore(localState, p),
  }));
  scored.sort((a, b) => (b.surprise - a.surprise) || (a.index - b.index));
  return scored.slice(0, topT);
}

const CONTEXT_HEADER = `${CONTEXT_PREFIX} — Low-magnification scan statistics for every scanned slide:`;
const CONTEXT_FOOTER = 'Use this as slide-level context, but base the final answer on the regional evidence below.';

/**
 * One compact line per slide: mean, standard deviation, high-surprise fraction and the candidate
 * count read off the live surprise history. The header carries the shared label exactly once, so a
 * multi-slide request never duplicates the section prose.
 */
function formatSlideLine(slideId, summary) {
  const f = (x) => (Number.isFinite(x) ? x.toFixed(4) : 'n/a');
  return `[slide ${slideId}] mean surprise ${f(summary.meanSurprise)}, standard deviation ${f(summary.stdSurprise)}, high-surprise fraction ${f(summary.highSurpriseFraction)}, ${summary.candidateCount} candidate regions after thresholding.`;
}

function contextText(memories) {
  if (memories.size === 0) return EMPTY_TEXT;
  const lines = [];
  for (const [key, state] of memories.entries()) {
    lines.push(formatSlideLine(key, navigationSummary(state)));
  }
  return [CONTEXT_HEADER, ...lines, CONTEXT_FOOTER].join('\n');
}

// apply() is idempotent per host ctx: the same plugin instance may be applied by the profile boot
// and then inspected again by callers without double-registering the prompt context.
const installedByCtx = new WeakMap();

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (installedByCtx.has(ctx)) return installedByCtx.get(ctx);

  const cfg = { ...DEFAULTS, ...config };
  const sectionName = cfg.sectionName;
  const sectionOrder = cfg.sectionOrder;
  const memories = new Map();

  const service = {
    create(slideId) {
      const key = slideId === undefined ? '__default__' : String(slideId);
      const state = createMemory(cfg);
      memories.set(key, state);
      return state;
    },
    get(slideId) {
      const key = slideId === undefined ? '__default__' : String(slideId);
      return memories.get(key) ?? null;
    },
    observe(slideId, z) {
      const key = slideId === undefined ? '__default__' : String(slideId);
      let state = memories.get(key);
      if (!state) {
        state = createMemory(cfg);
        memories.set(key, state);
      }
      return observe(state, z);
    },
    summary(slideId) {
      const key = slideId === undefined ? '__default__' : String(slideId);
      const state = memories.get(key);
      if (!state) return null;
      return navigationSummary(state);
    },
    localMemory(patchCount) {
      return createLocalMemory(cfg, patchCount);
    },
    reset(slideId) {
      const key = slideId === undefined ? '__default__' : String(slideId);
      memories.delete(key);
    },
    /** Current live slide ids (order of first observation). */
    slides() {
      return [...memories.keys()];
    },
  };

  const text = () => contextText(memories);
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({ name: sectionName, order: sectionOrder, text });
  } else if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({ name: sectionName, order: sectionOrder, text });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide('pathnavigateOnlineMemory', service);
  }

  installedByCtx.set(ctx, service);
  return service;
}