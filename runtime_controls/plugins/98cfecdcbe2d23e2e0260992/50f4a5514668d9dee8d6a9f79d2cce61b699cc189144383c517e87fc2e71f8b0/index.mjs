// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'pathnavigate-scan-search-readout';
export const inject = [];

const DEFAULTS = {
  dim: 768,
  hidden: 768,
  lr: 0.05,
  gradClip: 5.0,
  forget: 0.999,
  warmup: 100,
  lambda: 1.0,
  huberDelta: 1.0,
  alpha: 0.5,
  k0: 10,
  poolMin: 30,
  rmax: 1,
  topT: 2,
  vmax: 15,
  eps: 1e-12,
  seed: 12345,
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertFiniteArray(arr, len, label) {
  if (!Array.isArray(arr)) throw new TypeError(label + ' must be an array');
  if (arr.length !== len) throw new RangeError(label + ' length mismatch: ' + arr.length + ' != ' + len);
  for (let i = 0; i < len; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(label + '[' + i + '] not finite');
  }
}

function gelu(x) {
  return 0.5 * x * (1 + Math.tanh(Math.sqrt(2 / Math.PI) * (x + 0.044715 * x * x * x)));
}

function geluGrad(x) {
  const c = Math.sqrt(2 / Math.PI);
  const t = Math.tanh(c * (x + 0.044715 * x * x * x));
  const dt = c * (1 + 3 * 0.044715 * x * x) * (1 - t * t);
  return 0.5 * (1 + t) + 0.5 * x * dt;
}

function huberGrad(pred, target, delta) {
  const d = pred - target;
  if (Math.abs(d) <= delta) return d;
  return delta * Math.sign(d);
}

function huberLoss(pred, target, delta) {
  const d = Math.abs(pred - target);
  if (d <= delta) return 0.5 * d * d;
  return delta * (d - 0.5 * delta);
}

export function createMemory(cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const d = c.dim;
  const h = c.hidden;
  if (!Number.isInteger(d) || d <= 0) throw new RangeError('dim must be positive integer');
  if (!Number.isInteger(h) || h <= 0) throw new RangeError('hidden must be positive integer');
  const rnd = mulberry32(c.seed);
  const scale1 = Math.sqrt(2 / d);
  const scale2 = Math.sqrt(2 / h);
  const W1 = new Float64Array(h * d);
  for (let i = 0; i < W1.length; i++) W1[i] = (rnd() * 2 - 1) * scale1;
  const b1 = new Float64Array(h);
  const W2 = new Float64Array(d * h);
  for (let i = 0; i < W2.length; i++) W2[i] = (rnd() * 2 - 1) * scale2;
  const b2 = new Float64Array(d);
  return { cfg: c, W1, b1, W2, b2, d, h };
}

function forward(mem, z) {
  const { W1, b1, W2, b2, d, h } = mem;
  const pre = new Float64Array(h);
  const act = new Float64Array(h);
  for (let i = 0; i < h; i++) {
    let s = b1[i];
    const off = i * d;
    for (let j = 0; j < d; j++) s += W1[off + j] * z[j];
    pre[i] = s;
    act[i] = gelu(s);
  }
  const out = new Float64Array(d);
  for (let k = 0; k < d; k++) {
    let s = b2[k];
    const off = k * h;
    for (let i = 0; i < h; i++) s += W2[off + i] * act[i];
    out[k] = s;
  }
  return { pre, act, out };
}

function gradNorm(mem, z) {
  const { W1, b1, W2, b2, d, h, cfg } = mem;
  const { pre, act, out } = forward(mem, z);
  const dOut = new Float64Array(d);
  for (let k = 0; k < d; k++) dOut[k] = huberGrad(out[k], z[k], cfg.huberDelta);
  const dAct = new Float64Array(h);
  for (let i = 0; i < h; i++) {
    let s = 0;
    for (let k = 0; k < d; k++) s += mem.W2[k * h + i] * dOut[k];
    dAct[i] = s * geluGrad(pre[i]);
  }
  let sq = 0;
  for (let i = 0; i < h; i++) {
    const g = dAct[i];
    sq += g * g;
    const off = i * d;
    for (let j = 0; j < d; j++) {
      const gw = g * z[j];
      sq += gw * gw;
    }
  }
  for (let k = 0; k < d; k++) {
    const g = dOut[k];
    sq += g * g;
    const off = k * h;
    for (let i = 0; i < h; i++) {
      const gw = g * act[i];
      sq += gw * gw;
    }
  }
  return { norm: Math.sqrt(sq), dOut, dAct, pre, act, out };
}

// Warm-up initialization updates memory with an unclipped SGD step; the
// gradient clip only bounds the surprise-triggered update after the warm-up
// window (see scanTiles).
function sgdStep(mem, z, grads, clip = true) {
  const { W1, b1, W2, b2, d, h, cfg } = mem;
  const { dOut, dAct, act } = grads;
  const lr = cfg.lr;
  const gW1 = new Float64Array(h * d);
  const gb1 = new Float64Array(h);
  const gW2 = new Float64Array(d * h);
  const gb2 = new Float64Array(d);
  for (let i = 0; i < h; i++) {
    gb1[i] = dAct[i];
    const off = i * d;
    for (let j = 0; j < d; j++) gW1[off + j] = dAct[i] * z[j];
  }
  for (let k = 0; k < d; k++) {
    gb2[k] = dOut[k];
    const off = k * h;
    for (let i = 0; i < h; i++) gW2[off + i] = dOut[k] * act[i];
  }
  let sq = 0;
  for (let i = 0; i < gW1.length; i++) sq += gW1[i] * gW1[i];
  for (let i = 0; i < gb1.length; i++) sq += gb1[i] * gb1[i];
  for (let i = 0; i < gW2.length; i++) sq += gW2[i] * gW2[i];
  for (let i = 0; i < gb2.length; i++) sq += gb2[i] * gb2[i];
  const norm = Math.sqrt(sq);
  const scale = clip && norm > cfg.gradClip ? cfg.gradClip / norm : 1;
  for (let i = 0; i < W1.length; i++) W1[i] -= lr * scale * gW1[i];
  for (let i = 0; i < b1.length; i++) b1[i] -= lr * scale * gb1[i];
  for (let i = 0; i < W2.length; i++) W2[i] -= lr * scale * gW2[i];
  for (let i = 0; i < b2.length; i++) b2[i] -= lr * scale * gb2[i];
}

function decay(mem) {
  const f = mem.cfg.forget;
  for (let i = 0; i < mem.W1.length; i++) mem.W1[i] *= f;
  for (let i = 0; i < mem.b1.length; i++) mem.b1[i] *= f;
  for (let i = 0; i < mem.W2.length; i++) mem.W2[i] *= f;
  for (let i = 0; i < mem.b2.length; i++) mem.b2[i] *= f;
}

export function scanTiles(features, cfg = {}) {
  if (!Array.isArray(features) || features.length === 0) throw new TypeError('features must be non-empty array');
  const c = { ...DEFAULTS, ...cfg };
  const dim = c.dim;
  for (let i = 0; i < features.length; i++) assertFiniteArray(features[i], dim, 'features[' + i + ']');
  const mem = createMemory(c);
  const scores = new Float64Array(features.length);
  const warm = Math.min(c.warmup, features.length);
  const warmScores = [];
  for (let i = 0; i < features.length; i++) {
    const g = gradNorm(mem, features[i]);
    scores[i] = g.norm;
    if (i < warm) {
      warmScores.push(g.norm);
      sgdStep(mem, features[i], g, false);
      continue;
    }
    let tau = Infinity;
    if (warmScores.length > 0) {
      const mean = warmScores.reduce((a, b) => a + b, 0) / warmScores.length;
      const varr = warmScores.reduce((a, b) => a + (b - mean) * (b - mean), 0) / warmScores.length;
      const std = Math.sqrt(varr);
      tau = mean + c.lambda * std;
    }
    // After the warm-up window a surprising tile takes one clipped SGD step;
    // tiles that stay below the threshold only decay memory.
    if (g.norm > tau) sgdStep(mem, features[i], g, true);
    else decay(mem);
  }
  return { scores: Array.from(scores), memory: mem };
}

export function routeQuestion(question) {
  if (typeof question !== 'string') throw new TypeError('question must be string');
  const q = question.toLowerCase();
  const morph = ['nuclear', 'grade', 'grading', 'mitosis', 'mitotic', 'pleomorphism', 'tubule', 'architecture', 'morphology', 'histologic', 'ductal', 'lobular', 'necrosis', 'atypia'];
  const clin = ['stage', 'prognosis', 'survival', 'treatment', 'therapy', 'receptor', 'er ', 'pr ', 'her2', 'molecular', 'subtype', 'clinical', 'risk'];
  let m = 0;
  let cl = 0;
  for (const w of morph) if (q.includes(w)) m++;
  for (const w of clin) if (q.includes(w)) cl++;
  if (m > cl) return 'morphology';
  if (cl > m) return 'clinical';
  return 'other';
}

export function routeBudget(question, cfg = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const kind = routeQuestion(question);
  let ksearch = c.k0;
  let rho;
  if (kind === 'morphology') {
    ksearch = c.k0 + 2;
    rho = Math.max(c.dmin ?? 4096, 4096);
  } else if (kind === 'clinical') {
    ksearch = c.k0 + 3;
    rho = Math.max(c.dmin ?? 20480, 20480);
  } else {
    // The generic route's spacing is derived from the slide diagonal; without
    // either a diagonal or an explicit minimum spacing the request is
    // under-specified, so fail instead of silently disabling NMS with rho=0.
    if (c.dmin === undefined && c.diag === undefined) {
      throw new RangeError('other route requires cfg.diag or cfg.dmin for NMS spacing');
    }
    if (c.diag !== undefined && (typeof c.diag !== 'number' || !Number.isFinite(c.diag) || c.diag < 0)) {
      throw new TypeError('cfg.diag must be a non-negative finite number');
    }
    if (c.dmin !== undefined && (typeof c.dmin !== 'number' || !Number.isFinite(c.dmin) || c.dmin < 0)) {
      throw new TypeError('cfg.dmin must be a non-negative finite number');
    }
    const base = c.diag === undefined ? 0 : 0.08 * c.diag;
    rho = Math.max(c.dmin ?? base, base);
  }
  const kpool = Math.max(c.poolMin, Math.ceil(ksearch * c.rmax));
  return { kind, ksearch, rho, kpool };
}

export function distanceNms(points, rho) {
  if (!Array.isArray(points)) throw new TypeError('points must be array');
  if (typeof rho !== 'number' || !Number.isFinite(rho) || rho < 0) throw new RangeError('rho must be non-negative finite');
  const sorted = points
    .map((p, pos) => {
      if (!p || typeof p !== 'object') throw new TypeError('point must be object');
      const { x, y, score } = p;
      if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError('point.x not finite');
      if (typeof y !== 'number' || !Number.isFinite(y)) throw new TypeError('point.y not finite');
      if (typeof score !== 'number' || !Number.isFinite(score)) throw new TypeError('point.score not finite');
      // Preserve the caller's tile index: the pipeline threshold field is
      // filtered, so the position in `points` is not the tile position. Only
      // fall back to the array position when no index is supplied.
      const idx = p.idx === undefined ? pos : p.idx;
      if (!Number.isInteger(idx) || idx < 0) throw new RangeError('point.idx must be a non-negative integer');
      return { x, y, score, idx };
    })
    .sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  const kept = [];
  for (const p of sorted) {
    let ok = true;
    for (const k of kept) {
      const dx = p.x - k.x;
      const dy = p.y - k.y;
      if (Math.sqrt(dx * dx + dy * dy) < rho) { ok = false; break; }
    }
    if (ok) kept.push(p);
  }
  return kept.map((p) => ({ x: p.x, y: p.y, score: p.score, idx: p.idx }));
}

export function thresholdField(scores, tau) {
  if (!Array.isArray(scores)) throw new TypeError('scores must be array');
  if (typeof tau !== 'number' || !Number.isFinite(tau)) throw new TypeError('tau must be finite');
  const out = [];
  for (let i = 0; i < scores.length; i++) {
    const s = scores[i];
    if (typeof s !== 'number' || !Number.isFinite(s)) throw new TypeError('scores[' + i + '] not finite');
    if (s > tau) out.push(i);
  }
  return out;
}

export function minMaxNormalize(values, eps = DEFAULTS.eps) {
  if (!Array.isArray(values) || values.length === 0) throw new TypeError('values must be non-empty array');
  let mn = Infinity;
  let mx = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('values[' + i + '] not finite');
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const span = mx - mn + eps;
  return values.map((v) => (v - mn) / span);
}

export function fuseScores(surprise, plip, alpha = DEFAULTS.alpha, eps = DEFAULTS.eps) {
  if (!Array.isArray(surprise) || !Array.isArray(plip)) throw new TypeError('surprise and plip must be arrays');
  if (surprise.length !== plip.length) throw new RangeError('length mismatch');
  if (surprise.length === 0) throw new RangeError('empty arrays');
  if (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha < 0 || alpha > 1) throw new RangeError('alpha must be in [0,1]');
  const sN = minMaxNormalize(surprise, eps);
  const pN = minMaxNormalize(plip, eps);
  return sN.map((s, i) => alpha * pN[i] + (1 - alpha) * s);
}

export function selectTargets(pool, fused, k) {
  if (!Array.isArray(pool) || !Array.isArray(fused)) throw new TypeError('pool and fused must be arrays');
  if (pool.length !== fused.length) throw new RangeError('length mismatch');
  if (!Number.isInteger(k) || k < 0) throw new RangeError('k must be non-negative integer');
  const order = fused.map((v, i) => ({ v, i })).sort((a, b) => (b.v - a.v) || (a.i - b.i));
  return order.slice(0, Math.min(k, order.length)).map((o) => ({ ...pool[o.i], fused: o.v, poolIndex: o.i }));
}

export function localReadout(features, cfg = {}) {
  if (!Array.isArray(features) || features.length === 0) throw new TypeError('features must be non-empty array');
  const c = { ...DEFAULTS, ...cfg };
  const warm = Math.min(Math.max(Math.floor(c.warmup / 5), 5), features.length);
  const res = scanTiles(features, { ...c, warmup: warm });
  const order = res.scores.map((v, i) => ({ v, i })).sort((a, b) => (b.v - a.v) || (a.i - b.i));
  const topT = Math.min(c.topT, order.length);
  return order.slice(0, topT).map((o) => ({ index: o.i, score: o.v }));
}

export function navigationSummary(scores, candidateCount) {
  if (!Array.isArray(scores) || scores.length === 0) throw new TypeError('scores must be non-empty array');
  if (!Number.isInteger(candidateCount) || candidateCount < 0) throw new RangeError('candidateCount must be non-negative integer');
  let sum = 0;
  for (let i = 0; i < scores.length; i++) {
    const v = scores[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('scores[' + i + '] not finite');
    sum += v;
  }
  const mean = sum / scores.length;
  let varr = 0;
  for (let i = 0; i < scores.length; i++) varr += (scores[i] - mean) * (scores[i] - mean);
  const std = Math.sqrt(varr / scores.length);
  const tau = mean + std;
  let high = 0;
  for (let i = 0; i < scores.length; i++) if (scores[i] > tau) high++;
  return {
    mean,
    std,
    highSurpriseFraction: high / scores.length,
    candidateCount,
  };
}

export function runPipeline(input, cfg = {}) {
  if (!input || typeof input !== 'object') throw new TypeError('input must be object');
  const { question, lowFeatures, lowCoords, plipScores, highFeaturesByTarget } = input;
  if (typeof question !== 'string') throw new TypeError('question must be string');
  if (!Array.isArray(lowFeatures) || lowFeatures.length === 0) throw new TypeError('lowFeatures must be non-empty array');
  if (!Array.isArray(lowCoords) || lowCoords.length !== lowFeatures.length) throw new RangeError('lowCoords length mismatch');
  if (!Array.isArray(plipScores) || plipScores.length !== lowFeatures.length) throw new RangeError('plipScores length mismatch');
  const c = { ...DEFAULTS, ...cfg };
  const scan = scanTiles(lowFeatures, c);
  const scores = scan.scores;
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const varr = scores.reduce((a, b) => a + (b - mean) * (b - mean), 0) / scores.length;
  const tau = mean + c.lambda * Math.sqrt(varr);
  const above = thresholdField(scores, tau);
  const points = above.map((i) => ({ x: lowCoords[i].x, y: lowCoords[i].y, score: scores[i], idx: i }));
  const budget = routeBudget(question, c);
  const kept = distanceNms(points, budget.rho);
  const pool = kept.slice(0, budget.kpool);
  if (pool.length === 0) {
    return { stage: 'empty-pool', scores, budget, pool: [], targets: [], evidence: [], summary: navigationSummary(scores, 0) };
  }
  const poolSurprise = pool.map((p) => p.score);
  const poolPlip = pool.map((p) => plipScores[p.idx]);
  const fused = fuseScores(poolSurprise, poolPlip, c.alpha, c.eps);
  const targets = selectTargets(pool, fused, budget.ksearch);
  const evidence = [];
  let perceptorCalls = 0;
  for (const t of targets) {
    const remaining = c.vmax - perceptorCalls;
    if (remaining <= 0) break;
    const feats = highFeaturesByTarget && highFeaturesByTarget[t.idx];
    if (!Array.isArray(feats) || feats.length === 0) {
      evidence.push({ target: t, patches: [{ index: -1, score: t.score, fallback: true }] });
      perceptorCalls += 1;
      continue;
    }
    // The Top-T readout is the only perceptor budget consumer, so it must be
    // truncated by the *global* remaining budget rather than only checked at
    // the start of each target.
    const top = localReadout(feats, c).slice(0, remaining);
    evidence.push({ target: t, patches: top });
    perceptorCalls += top.length;
  }
  const summary = navigationSummary(scores, pool.length);
  return { stage: 'complete', scores, budget, pool, targets, evidence, summary };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const cfg = { ...DEFAULTS, ...config };
  const service = {
    name: 'pathnavigate-scan-search-readout',
    scanTiles: (features, over) => scanTiles(features, { ...cfg, ...over }),
    routeQuestion,
    routeBudget: (q, over) => routeBudget(q, { ...cfg, ...over }),
    distanceNms,
    thresholdField,
    minMaxNormalize,
    fuseScores,
    selectTargets,
    localReadout: (features, over) => localReadout(features, { ...cfg, ...over }),
    navigationSummary,
    runPipeline: (input, over) => runPipeline(input, { ...cfg, ...over }),
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide('pathnavigateScanSearchReadout', service);
  }
  return service;
}