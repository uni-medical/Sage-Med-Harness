// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'amar-net-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'amarNetCtx';

// ---------- 确定性伪随机 ----------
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

function seedFromString(s) {
  const h = createHash('sha256').update(String(s)).digest();
  return h.readUInt32BE(0);
}

// ---------- 向量工具 ----------
export function dot(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new TypeError('dot: vectors required');
  if (a.length !== b.length) throw new RangeError('dot: dimension mismatch');
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) throw new TypeError('dot: non-finite component');
    s += a[i] * b[i];
  }
  return s;
}

export function l2normalize(v) {
  if (!Array.isArray(v) || v.length === 0) throw new TypeError('l2normalize: non-empty vector required');
  let n = 0;
  for (const x of v) {
    if (!Number.isFinite(x)) throw new TypeError('l2normalize: non-finite component');
    n += x * x;
  }
  n = Math.sqrt(n);
  if (n === 0) throw new RangeError('l2normalize: zero vector');
  return v.map((x) => x / n);
}

// ---------- PCA（幂迭代，确定性） ----------
// 输入矩阵 rows: number[][]，返回 {components: number[][], mean: number[]}
export function pcaComponents(rows, dim, { seed = 12345, iters = 200 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) throw new TypeError('pcaComponents: rows required');
  if (!Number.isInteger(dim) || dim <= 0) throw new RangeError('pcaComponents: dim must be positive integer');
  const n = rows.length;
  const d = rows[0].length;
  if (d === 0) throw new RangeError('pcaComponents: empty feature dimension');
  for (const r of rows) {
    if (!Array.isArray(r) || r.length !== d) throw new RangeError('pcaComponents: ragged rows');
    for (const x of r) if (!Number.isFinite(x)) throw new TypeError('pcaComponents: non-finite value');
  }
  if (dim > d) throw new RangeError('pcaComponents: dim exceeds feature dimension');

  const mean = new Array(d).fill(0);
  for (const r of rows) for (let j = 0; j < d; j++) mean[j] += r[j];
  for (let j = 0; j < d; j++) mean[j] /= n;

  const centered = rows.map((r) => r.map((x, j) => x - mean[j]));

  const rand = mulberry32(seed);
  const components = [];
  const deflated = centered.map((r) => r.slice());

  for (let c = 0; c < dim; c++) {
    let v = new Array(d);
    for (let j = 0; j < d; j++) v[j] = rand() * 2 - 1;
    let vn = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    if (vn === 0) v = new Array(d).fill(1 / Math.sqrt(d));
    else v = v.map((x) => x / vn);

    for (let it = 0; it < iters; it++) {
      const w = new Array(d).fill(0);
      for (const r of deflated) {
        const p = dot(r, v);
        for (let j = 0; j < d; j++) w[j] += p * r[j];
      }
      const wn = Math.sqrt(w.reduce((s, x) => s + x * x, 0));
      if (wn === 0) break;
      v = w.map((x) => x / wn);
    }

    // 符号规范化：使最大绝对值分量为正，保证确定性
    let maxAbs = 0;
    let maxIdx = 0;
    for (let j = 0; j < d; j++) {
      const a = Math.abs(v[j]);
      if (a > maxAbs) {
        maxAbs = a;
        maxIdx = j;
      }
    }
    if (v[maxIdx] < 0) v = v.map((x) => -x);

    components.push(v);

    // 收缩
    for (const r of deflated) {
      const p = dot(r, v);
      for (let j = 0; j < d; j++) r[j] -= p * v[j];
    }
  }

  return { components, mean };
}

export function projectWithPca(vec, model) {
  if (!Array.isArray(vec)) throw new TypeError('projectWithPca: vector required');
  if (!model || !Array.isArray(model.components) || !Array.isArray(model.mean)) {
    throw new TypeError('projectWithPca: invalid PCA model');
  }
  if (vec.length !== model.mean.length) throw new RangeError('projectWithPca: dimension mismatch');
  const centered = vec.map((x, j) => x - model.mean[j]);
  return model.components.map((c) => dot(centered, c));
}

// ---------- LSR 检索 ----------
// docs: [{id, vector:number[]}], query:number[], 返回 [{id, score, rank}]
export function lsrRerank(query, docs, { dim = 16, topK = 5, seed = 12345 } = {}) {
  if (!Array.isArray(query) || query.length === 0) throw new TypeError('lsrRerank: query vector required');
  if (!Array.isArray(docs) || docs.length === 0) throw new TypeError('lsrRerank: docs required');
  if (!Number.isInteger(topK) || topK <= 0) throw new RangeError('lsrRerank: topK must be positive integer');
  if (!Number.isInteger(dim) || dim <= 0) throw new RangeError('lsrRerank: dim must be positive integer');

  const d = query.length;
  for (const doc of docs) {
    if (!doc || !Array.isArray(doc.vector) || doc.vector.length !== d) {
      throw new RangeError('lsrRerank: doc vector dimension mismatch');
    }
  }

  const effectiveDim = Math.min(dim, d, docs.length);
  const rows = docs.map((x) => x.vector);
  const model = pcaComponents(rows, effectiveDim, { seed });

  const qProj = l2normalize(projectWithPca(query, model));
  const scored = docs.map((doc) => {
    const dProj = l2normalize(projectWithPca(doc.vector, model));
    const inner = dot(qProj, dProj);
    return { id: doc.id, score: inner * inner };
  });

  scored.sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)));
  return scored.slice(0, Math.min(topK, scored.length)).map((s, i) => ({ ...s, rank: i + 1 }));
}

// ---------- KV cache 量化预算 ----------
export function kvCacheBudget({ tokens, layers, heads, headDim, bitsPerChannel = 3 }) {
  if (!Number.isInteger(tokens) || tokens <= 0) throw new RangeError('kvCacheBudget: tokens must be positive integer');
  if (!Number.isInteger(layers) || layers <= 0) throw new RangeError('kvCacheBudget: layers must be positive integer');
  if (!Number.isInteger(heads) || heads <= 0) throw new RangeError('kvCacheBudget: heads must be positive integer');
  if (!Number.isInteger(headDim) || headDim <= 0) throw new RangeError('kvCacheBudget: headDim must be positive integer');
  if (!Number.isFinite(bitsPerChannel) || bitsPerChannel <= 0) throw new RangeError('kvCacheBudget: bitsPerChannel must be positive');

  const channels = tokens * layers * heads * headDim * 2; // K 与 V
  const fp16Bytes = channels * 2;
  const quantBytes = Math.ceil((channels * bitsPerChannel) / 8);
  return {
    channels,
    fp16Bytes,
    quantBytes,
    ratio: fp16Bytes / quantBytes,
    bitsPerChannel,
  };
}

// ---------- 随机正交旋转（Givens 旋转序列，确定性） ----------
export function randomRotation(dim, seed = 12345) {
  if (!Number.isInteger(dim) || dim <= 0) throw new RangeError('randomRotation: dim must be positive integer');
  const rand = mulberry32(seed);
  const m = [];
  for (let i = 0; i < dim; i++) {
    const row = new Array(dim).fill(0);
    row[i] = 1;
    m.push(row);
  }
  const pairs = Math.min(dim * 2, 64);
  for (let p = 0; p < pairs; p++) {
    const i = Math.floor(rand() * dim);
    const j = Math.floor(rand() * dim);
    if (i === j) continue;
    const theta = rand() * Math.PI * 2;
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    for (let k = 0; k < dim; k++) {
      const a = m[i][k];
      const b = m[j][k];
      m[i][k] = c * a + s * b;
      m[j][k] = -s * a + c * b;
    }
  }
  return m;
}

export function applyMatrix(m, v) {
  if (!Array.isArray(m) || !Array.isArray(v)) throw new TypeError('applyMatrix: matrix and vector required');
  if (m.length !== v.length) throw new RangeError('applyMatrix: dimension mismatch');
  return m.map((row) => dot(row, v));
}

// 标量量化：对称均匀量化到 bits 位，返回 {codes, scale}
export function scalarQuantize(vec, bits) {
  if (!Array.isArray(vec) || vec.length === 0) throw new TypeError('scalarQuantize: non-empty vector required');
  if (!Number.isInteger(bits) || bits < 1 || bits > 16) throw new RangeError('scalarQuantize: bits must be integer in [1,16]');
  let maxAbs = 0;
  for (const x of vec) {
    if (!Number.isFinite(x)) throw new TypeError('scalarQuantize: non-finite component');
    const a = Math.abs(x);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) return { codes: vec.map(() => 0), scale: 0 };
  const levels = (1 << (bits - 1)) - 1;
  const scale = maxAbs / levels;
  const codes = vec.map((x) => Math.max(-levels, Math.min(levels, Math.round(x / scale))));
  return { codes, scale };
}

export function scalarDequantize(codes, scale) {
  if (!Array.isArray(codes)) throw new TypeError('scalarDequantize: codes required');
  if (!Number.isFinite(scale) || scale < 0) throw new RangeError('scalarDequantize: scale must be non-negative finite');
  return codes.map((c) => c * scale);
}

// 量化内积相对误差（用于报告，不用于断言期望值）
export function quantizedInnerProductError(x, y, bits) {
  if (!Array.isArray(x) || !Array.isArray(y)) throw new TypeError('quantizedInnerProductError: vectors required');
  if (x.length !== y.length) throw new RangeError('quantizedInnerProductError: dimension mismatch');
  const exact = dot(x, y);
  const { codes, scale } = scalarQuantize(x, bits);
  const approx = dot(y, scalarDequantize(codes, scale));
  const denom = Math.abs(exact) > 1e-12 ? Math.abs(exact) : 1e-12;
  return { exact, approx, relativeError: Math.abs(approx - exact) / denom };
}

// ---------- 插件状态 ----------
function createState() {
  return {
    lastRetrieval: null,
    lastBudget: null,
    retrievals: 0,
  };
}

function formatContext(state) {
  const lines = [];
  if (state.lastRetrieval) {
    const r = state.lastRetrieval;
    lines.push(`LSR retrieval: ${r.hits.length} hit(s) from ${r.candidates} candidate(s), dim=${r.dim}, topK=${r.topK}.`);
    for (const h of r.hits) {
      lines.push(`  #${h.rank} id=${h.id} fidelity=${h.score.toFixed(6)}`);
    }
  } else {
    lines.push('LSR retrieval: no retrieval performed yet.');
  }
  if (state.lastBudget) {
    const b = state.lastBudget;
    lines.push(
      `KV cache budget: ${b.channels} channel(s), fp16=${b.fp16Bytes}B, quant=${b.quantBytes}B, ratio=${b.ratio.toFixed(2)}x at ${b.bitsPerChannel} bit/channel.`
    );
  } else {
    lines.push('KV cache budget: not computed yet.');
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  const state = createState();
  const defaultDim = Number.isInteger(config.dim) ? config.dim : 16;
  const defaultTopK = Number.isInteger(config.topK) ? config.topK : 5;
  const defaultBits = Number.isFinite(config.bitsPerChannel) ? config.bitsPerChannel : 3;
  const seed = Number.isInteger(config.seed) ? config.seed : 12345;

  const service = {
    retrieve(query, docs, opts = {}) {
      const dim = Number.isInteger(opts.dim) ? opts.dim : defaultDim;
      const topK = Number.isInteger(opts.topK) ? opts.topK : defaultTopK;
      const hits = lsrRerank(query, docs, { dim, topK, seed });
      state.lastRetrieval = { hits, candidates: docs.length, dim, topK };
      state.retrievals += 1;
      return hits;
    },
    budget(spec = {}) {
      const bitsPerChannel = Number.isFinite(spec.bitsPerChannel) ? spec.bitsPerChannel : defaultBits;
      const b = kvCacheBudget({ ...spec, bitsPerChannel });
      state.lastBudget = b;
      return b;
    },
    snapshot() {
      return {
        retrievals: state.retrievals,
        lastRetrieval: state.lastRetrieval,
        lastBudget: state.lastBudget,
      };
    },
  };

  if (ctx.provide) ctx.provide(`${PREFIX}Service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.memory`,
      order: 50,
      text: () => formatContext(state),
    });
  }

  return service;
}

export default { name, inject, apply };
