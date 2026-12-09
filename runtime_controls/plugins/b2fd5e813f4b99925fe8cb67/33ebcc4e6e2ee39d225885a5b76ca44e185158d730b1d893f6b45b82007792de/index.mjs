// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'drugsage-cross-task-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'drugsage-memory';
const EPS = 1e-9;

// The host installs this Entry once per ctx; remember the applied instance so a
// repeated apply (probe or hot reload) reuses it instead of registering a
// duplicate prompt section, which DSH rejects.
export const SERVICE_NAME = `${PREFIX}-store`;
export const SECTION_NAME = `${PREFIX}-summary`;
const APPLIED = new WeakMap();

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function median(values) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function mad(values) {
  if (values.length === 0) return 0;
  const m = median(values);
  return median(values.map((v) => Math.abs(v - m)));
}

function sigmoid(x) {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

// Direction alignment: convert metric to higher-is-better.
export function alignDirection(rawScore, higherIsBetter) {
  if (!isFiniteNumber(rawScore)) throw new TypeError('rawScore must be a finite number');
  if (typeof higherIsBetter !== 'boolean') throw new TypeError('higherIsBetter must be boolean');
  return higherIsBetter ? rawScore : -rawScore;
}

// Robust within-task standardization to [-1, 1] via median/MAD + sigmoid.
export function standardizeScores(rawScores, higherIsBetter, epsilon = EPS) {
  if (!Array.isArray(rawScores) || rawScores.length === 0) {
    throw new TypeError('rawScores must be a non-empty array');
  }
  if (!isFiniteNumber(epsilon) || epsilon <= 0) throw new TypeError('epsilon must be positive');
  const aligned = rawScores.map((s) => alignDirection(s, higherIsBetter));
  const m = median(aligned);
  const scale = Math.max(mad(aligned), epsilon);
  return aligned.map((s) => 2 * sigmoid((s - m) / scale) - 1);
}

// Task-similarity weight w = wmetric * wtype * wsize * wemb.
export function taskSimilarityWeight(a, b, opts = {}) {
  assertObject(a, 'task a');
  assertObject(b, 'task b');
  const delta = isFiniteNumber(opts.metricFallback) ? opts.metricFallback : 0.1;
  const gamma = isFiniteNumber(opts.sizeDecay) ? opts.sizeDecay : 0.5;
  if (delta < 0) throw new TypeError('metricFallback must be >= 0');
  if (gamma < 0) throw new TypeError('sizeDecay must be >= 0');

  const wMetric = a.metric === b.metric ? 1 : delta;
  const wType = a.taskType === b.taskType ? 1 : 0;
  const sizeA = isFiniteNumber(a.size) && a.size > 0 ? a.size : 1;
  const sizeB = isFiniteNumber(b.size) && b.size > 0 ? b.size : 1;
  const wSize = Math.exp(-gamma * Math.abs(Math.log(sizeA) - Math.log(sizeB)));
  // w_emb = max(cos, 0) needs a description vector on both tasks. When a task
  // signature carries no usable description, similarity is undefined rather than
  // zero evidence, so the factor stays neutral (1); task-type mismatch still
  // removes the record through w_type = 0.
  const hasEmbedding = (t) => Array.isArray(t.embedding) && t.embedding.length > 0;
  const wEmb = hasEmbedding(a) && hasEmbedding(b) ? Math.max(cosineSimilarity(a.embedding, b.embedding), 0) : 1;
  return wMetric * wType * wSize * wEmb;
}

export function cosineSimilarity(u, v) {
  if (!Array.isArray(u) || !Array.isArray(v)) return 0;
  if (u.length === 0 || u.length !== v.length) return 0;
  let dot = 0;
  let nu = 0;
  let nv = 0;
  for (let i = 0; i < u.length; i += 1) {
    const x = u[i];
    const y = v[i];
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return 0;
    dot += x * y;
    nu += x * x;
    nv += y * y;
  }
  if (nu === 0 || nv === 0) return 0;
  return dot / (Math.sqrt(nu) * Math.sqrt(nv));
}

// Deterministic bag-of-words embedding for task descriptions (no model call).
export function describeEmbedding(text, dims = 64) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!Number.isInteger(dims) || dims <= 0) throw new TypeError('dims must be a positive integer');
  const vec = new Array(dims).fill(0);
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    const h = createHash('sha256').update(tok).digest();
    const idx = h.readUInt32BE(0) % dims;
    const sign = (h[4] & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  return vec;
}

// Family-level transfer: weighted average of standardized scores over historical tasks.
export function familyTransfer(family, targetTask, history, opts = {}) {
  assertNonEmptyString(family, 'family');
  assertObject(targetTask, 'targetTask');
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  let num = 0;
  let den = 0;
  for (const rec of history) {
    if (!rec || rec.family !== family) continue;
    if (!Array.isArray(rec.scores) || rec.scores.length === 0) continue;
    const std = standardizeScores(rec.scores, rec.higherIsBetter !== false);
    const mean = std.reduce((s, v) => s + v, 0) / std.length;
    const w = taskSimilarityWeight(rec.task, targetTask, opts);
    num += w * mean;
    den += w;
  }
  if (den <= 0) return 0;
  const t = num / den;
  return Math.max(-1, Math.min(1, t));
}

// Parent sampling weights: performance z-score * breadth penalty * (1 + lambda*transfer).
export function sampleParentWeights(nodes, opts = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('nodes must be a non-empty array');
  }
  const beta = isFiniteNumber(opts.beta) ? opts.beta : 1;
  const lambda = isFiniteNumber(opts.lambda) ? opts.lambda : 0.5;
  const epsilon = isFiniteNumber(opts.epsilon) && opts.epsilon > 0 ? opts.epsilon : EPS;
  const q = nodes.map((n) => {
    if (!isFiniteNumber(n.score)) throw new TypeError('node.score must be finite');
    return n.score;
  });
  const med = median(q);
  const scale = Math.max(mad(q), epsilon);
  const raw = nodes.map((n, i) => {
    const perf = sigmoid(beta * ((q[i] - med) / scale));
    const children = Number.isInteger(n.children) && n.children >= 0 ? n.children : 0;
    const breadth = 1 / (1 + children);
    const transfer = isFiniteNumber(n.transfer) ? Math.max(-1, Math.min(1, n.transfer)) : 0;
    return perf * breadth * (1 + lambda * transfer);
  });
  const total = raw.reduce((s, v) => s + v, 0);
  if (total <= 0) return raw.map(() => 1 / raw.length);
  return raw.map((v) => v / total);
}

// Error-signature matching for verified fixes.
export function matchFix(errorText, fixes) {
  if (typeof errorText !== 'string') throw new TypeError('errorText must be a string');
  if (!Array.isArray(fixes)) throw new TypeError('fixes must be an array');
  const hay = errorText.toLowerCase();
  let best = null;
  let bestLen = 0;
  for (const f of fixes) {
    if (!f || typeof f.signature !== 'string' || f.signature === '') continue;
    if (f.verified === false) continue;
    const sig = f.signature.toLowerCase();
    if (hay.includes(sig) && sig.length > bestLen) {
      best = f;
      bestLen = sig.length;
    }
  }
  return best;
}

// Zero-search routing: nearest analog task by signature, then best solution.
export function routeTask(targetTask, history, opts = {}) {
  assertObject(targetTask, 'targetTask');
  if (!Array.isArray(history)) throw new TypeError('history must be an array');
  let best = null;
  let bestW = 0;
  for (const rec of history) {
    if (!rec || !rec.task) continue;
    const w = taskSimilarityWeight(rec.task, targetTask, opts);
    if (w > bestW) {
      bestW = w;
      best = rec;
    }
  }
  if (!best) return null;
  const solutions = Array.isArray(best.solutions) ? best.solutions : [];
  if (solutions.length === 0) return null;
  const higher = best.higherIsBetter !== false;
  let top = solutions[0];
  for (const s of solutions) {
    if (!isFiniteNumber(s.score)) continue;
    if (higher ? s.score > top.score : s.score < top.score) top = s;
  }
  return { matchedTask: best.task.name ?? null, weight: bestW, solution: top };
}

// ---- Memory store ----
export function createMemoryStore() {
  const R = [];
  const H = [];
  const Q = [];
  return {
    addSolution(rec) {
      assertObject(rec, 'solution record');
      assertNonEmptyString(rec.family, 'solution.family');
      if (!isFiniteNumber(rec.score)) throw new TypeError('solution.score must be finite');
      R.push({ ...rec });
      return R.length;
    },
    addRefinement(rec) {
      assertObject(rec, 'refinement record');
      assertNonEmptyString(rec.parentId, 'refinement.parentId');
      assertNonEmptyString(rec.childId, 'refinement.childId');
      if (!isFiniteNumber(rec.delta)) throw new TypeError('refinement.delta must be finite');
      H.push({ ...rec });
      return H.length;
    },
    addExecution(rec) {
      assertObject(rec, 'execution record');
      assertNonEmptyString(rec.signature, 'execution.signature');
      Q.push({ ...rec });
      return Q.length;
    },
    snapshot() {
      return { R: R.map((r) => ({ ...r })), H: H.map((r) => ({ ...r })), Q: Q.map((r) => ({ ...r })) };
    },
    sizes() {
      return { R: R.length, H: H.length, Q: Q.length };
    },
    fixes() {
      return Q.filter((q) => q.fix && q.verified !== false).map((q) => ({ signature: q.signature, fix: q.fix, verified: q.verified !== false }));
    },
  };
}

function renderSummary(store) {
  const { R, H, Q } = store.snapshot();
  const lines = [];
  lines.push(`Cross-task memory Z=(R,H,Q): R=${R.length} solutions, H=${H.length} refinements, Q=${Q.length} executions.`);
  if (R.length > 0) {
    const fams = new Map();
    for (const r of R) {
      const cur = fams.get(r.family);
      if (!cur || r.score > cur) fams.set(r.family, r.score);
    }
    const top = [...fams.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    lines.push(`Best observed score per family: ${top.map(([f, s]) => `${f}=${s}`).join(', ')}.`);
  }
  if (H.length > 0) {
    const pos = H.filter((h) => h.delta > 0).length;
    lines.push(`Refinement edits: ${pos}/${H.length} improved validation performance.`);
  }
  if (Q.length > 0) {
    const verified = Q.filter((q) => q.fix && q.verified !== false).length;
    lines.push(`Execution memory: ${verified} verified fixes available for error-signature matching.`);
  }
  lines.push('Use this evidence to prioritize model families, parent solutions, and known fixes; it is prior evidence, not a guarantee.');
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const prior = APPLIED.get(ctx);
  if (prior) return prior;
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('ctx.systemPrompt.section is required');
  }
  const store = createMemoryStore();
  const order = isFiniteNumber(config.order) ? config.order : 40;

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text: () => renderSummary(store),
  });

  const service = {
    addSolution: store.addSolution,
    addRefinement: store.addRefinement,
    addExecution: store.addExecution,
    snapshot: store.snapshot,
    sizes: store.sizes,
    fixes: store.fixes,
    familyTransfer,
    sampleParentWeights,
    matchFix,
    routeTask,
    standardizeScores,
    taskSimilarityWeight,
    describeEmbedding,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  const record = { store, service, sectionName: SECTION_NAME, order };
  APPLIED.set(ctx, record);
  return record;
}
