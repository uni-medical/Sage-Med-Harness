// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'scbasecount-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'scbasecount-memory';

/* ------------------------------------------------------------------ */
/* 纯逻辑：分词与向量化（确定性，无外部依赖）                          */
/* ------------------------------------------------------------------ */

export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('tokenize: text must be a string');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length > 0);
}

function hashBucket(token, dim) {
  const h = createHash('sha256').update(token).digest();
  // 取前 4 字节作为无符号整数
  const v = h.readUInt32BE(0);
  return v % dim;
}

export function embedText(text, dim = 256) {
  if (!Number.isInteger(dim) || dim <= 0) throw new RangeError('embedText: dim must be a positive integer');
  const vec = new Float64Array(dim);
  const tokens = tokenize(text);
  for (const t of tokens) {
    vec[hashBucket(t, dim)] += 1;
  }
  let norm = 0;
  for (let i = 0; i < dim; i += 1) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dim; i += 1) vec[i] /= norm;
  }
  return vec;
}

export function cosine(a, b) {
  if (!a || !b) throw new TypeError('cosine: vectors required');
  if (a.length !== b.length) throw new RangeError('cosine: dimension mismatch');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：本体图（父子层级）                                          */
/* ------------------------------------------------------------------ */

export function createOntology(nodes = []) {
  const byId = new Map();
  const children = new Map();
  const parents = new Map();
  for (const n of nodes) {
    if (!n || typeof n.id !== 'string' || n.id.length === 0) {
      throw new TypeError('createOntology: node.id must be a non-empty string');
    }
    if (byId.has(n.id)) throw new Error(`createOntology: duplicate node id ${n.id}`);
    byId.set(n.id, { id: n.id, label: typeof n.label === 'string' ? n.label : n.id });
    children.set(n.id, new Set());
    parents.set(n.id, new Set());
  }
  for (const n of nodes) {
    const ps = Array.isArray(n.parents) ? n.parents : [];
    for (const p of ps) {
      if (!byId.has(p)) throw new Error(`createOntology: unknown parent ${p} for ${n.id}`);
      parents.get(n.id).add(p);
      children.get(p).add(n.id);
    }
  }
  return {
    has: (id) => byId.has(id),
    get: (id) => byId.get(id) ?? null,
    size: () => byId.size,
    ids: () => [...byId.keys()],
    parentsOf: (id) => [...(parents.get(id) ?? [])],
    childrenOf: (id) => [...(children.get(id) ?? [])],
    neighborsOf(id, depth = 1) {
      if (!byId.has(id)) return [];
      if (!Number.isInteger(depth) || depth < 0) throw new RangeError('neighborsOf: depth must be a non-negative integer');
      const seen = new Set([id]);
      let frontier = [id];
      for (let d = 0; d < depth; d += 1) {
        const next = [];
        for (const cur of frontier) {
          for (const nb of [...(parents.get(cur) ?? []), ...(children.get(cur) ?? [])]) {
            if (!seen.has(nb)) {
              seen.add(nb);
              next.push(nb);
            }
          }
        }
        frontier = next;
      }
      seen.delete(id);
      return [...seen];
    },
  };
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：向量索引 + 语义检索 + 层级扩展 + 多值消歧                  */
/* ------------------------------------------------------------------ */

export function createVectorIndex({ dim = 256 } = {}) {
  if (!Number.isInteger(dim) || dim <= 0) throw new RangeError('createVectorIndex: dim must be a positive integer');
  const entries = [];
  return {
    dim,
    add(id, text) {
      if (typeof id !== 'string' || id.length === 0) throw new TypeError('add: id must be a non-empty string');
      if (typeof text !== 'string') throw new TypeError('add: text must be a string');
      const idx = entries.findIndex((e) => e.id === id);
      const rec = { id, text, vec: embedText(text, dim) };
      if (idx >= 0) entries[idx] = rec;
      else entries.push(rec);
      return rec;
    },
    size: () => entries.length,
    search(query, { topK = 5, minScore = 0 } = {}) {
      if (typeof query !== 'string') throw new TypeError('search: query must be a string');
      if (!Number.isInteger(topK) || topK <= 0) throw new RangeError('search: topK must be a positive integer');
      if (typeof minScore !== 'number' || Number.isNaN(minScore)) throw new TypeError('search: minScore must be a number');
      const q = embedText(query, dim);
      const scored = entries.map((e) => ({ id: e.id, text: e.text, score: cosine(q, e.vec) }));
      scored.sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return scored.filter((s) => s.score >= minScore).slice(0, topK);
    },
  };
}

/**
 * 语义检索 + 本体层级扩展 + 可选外部校验 + 多值消歧。
 * 返回 { selected: string[], candidates: [{id,score,source}], ambiguous: boolean }
 */
export async function resolveLabels({
  query,
  index,
  ontology,
  topK = 5,
  minScore = 0.15,
  expandDepth = 1,
  ambiguityMargin = 0.05,
  maxSelected = 3,
  validator = null,
} = {}) {
  if (typeof query !== 'string' || query.length === 0) throw new TypeError('resolveLabels: query must be a non-empty string');
  if (!index || typeof index.search !== 'function') throw new TypeError('resolveLabels: index required');
  if (!ontology || typeof ontology.has !== 'function') throw new TypeError('resolveLabels: ontology required');
  if (!Number.isInteger(maxSelected) || maxSelected <= 0) throw new RangeError('resolveLabels: maxSelected must be a positive integer');

  const direct = index.search(query, { topK, minScore });
  const candidateMap = new Map();
  for (const d of direct) {
    if (ontology.has(d.id)) candidateMap.set(d.id, { id: d.id, score: d.score, source: 'direct' });
  }
  for (const d of direct) {
    if (!ontology.has(d.id)) continue;
    for (const nb of ontology.neighborsOf(d.id, expandDepth)) {
      if (!candidateMap.has(nb)) {
        candidateMap.set(nb, { id: nb, score: d.score * 0.5, source: 'neighbor' });
      }
    }
  }
  let candidates = [...candidateMap.values()].sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : 1));

  if (typeof validator === 'function' && candidates.length > 0) {
    const checked = [];
    for (const c of candidates) {
      let ok = false;
      try {
        ok = await validator(c.id, query);
      } catch {
        ok = false;
      }
      if (ok) checked.push({ ...c, source: c.source === 'direct' ? 'direct+validated' : 'neighbor+validated' });
    }
    if (checked.length > 0) candidates = checked;
  }

  if (candidates.length === 0) {
    return { selected: [], candidates: [], ambiguous: false };
  }

  const best = candidates[0].score;
  const selected = candidates
    .filter((c) => best - c.score <= ambiguityMargin)
    .slice(0, maxSelected)
    .map((c) => c.id);

  return { selected, candidates, ambiguous: selected.length > 1 };
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：图剪枝 + 加权邻接 + 确定性谱式聚类                          */
/* ------------------------------------------------------------------ */

export function pruneGraph(nodes, edges, { minWeight = 1 } = {}) {
  if (!Array.isArray(nodes)) throw new TypeError('pruneGraph: nodes must be an array');
  if (!Array.isArray(edges)) throw new TypeError('pruneGraph: edges must be an array');
  if (typeof minWeight !== 'number' || Number.isNaN(minWeight)) throw new TypeError('pruneGraph: minWeight must be a number');
  const keep = new Set(nodes);
  const kept = [];
  for (const e of edges) {
    if (!e || typeof e.from !== 'string' || typeof e.to !== 'string') {
      throw new TypeError('pruneGraph: edge requires from/to strings');
    }
    const w = typeof e.weight === 'number' ? e.weight : 1;
    if (keep.has(e.from) && keep.has(e.to) && w >= minWeight) {
      kept.push({ from: e.from, to: e.to, weight: w });
    }
  }
  return { nodes: [...keep], edges: kept };
}

export function buildWeightedAdjacency(nodes, edges) {
  const idx = new Map(nodes.map((n, i) => [n, i]));
  const n = nodes.length;
  const W = Array.from({ length: n }, () => new Float64Array(n));
  for (const e of edges) {
    const i = idx.get(e.from);
    const j = idx.get(e.to);
    if (i === undefined || j === undefined) continue;
    const w = typeof e.weight === 'number' ? e.weight : 1;
    W[i][j] += w;
    W[j][i] += w;
  }
  return W;
}

function normalizeRows(M) {
  const n = M.length;
  const out = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) s += M[i][j];
    if (s === 0) {
      out[i][i] = 1;
    } else {
      for (let j = 0; j < n; j += 1) out[i][j] = M[i][j] / s;
    }
  }
  return out;
}

function matVec(M, v) {
  const n = M.length;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    let s = 0;
    for (let j = 0; j < n; j += 1) s += M[i][j] * v[j];
    out[i] = s;
  }
  return out;
}

function normalizeVec(v) {
  let s = 0;
  for (let i = 0; i < v.length; i += 1) s += v[i] * v[i];
  s = Math.sqrt(s);
  if (s === 0) return v;
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i += 1) out[i] = v[i] / s;
  return out;
}

/**
 * 确定性谱式聚类：对归一化加权邻接矩阵做幂迭代求主特征向量，
 * 再按主特征向量符号/分位切分为 k 个簇（k>=2 时用递归二分）。
 * 返回每个节点的簇编号数组。
 */
export function spectralCluster(nodes, edges, { k = 2, iterations = 100 } = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) throw new TypeError('spectralCluster: nodes must be a non-empty array');
  if (!Number.isInteger(k) || k < 1) throw new RangeError('spectralCluster: k must be a positive integer');
  if (!Number.isInteger(iterations) || iterations <= 0) throw new RangeError('spectralCluster: iterations must be a positive integer');
  const n = nodes.length;
  if (k === 1 || n === 1) return new Array(n).fill(0);
  const W = buildWeightedAdjacency(nodes, edges);
  const P = normalizeRows(W);

  const assign = new Array(n).fill(0);
  const groups = [{ members: nodes.map((_, i) => i), cluster: 0 }];
  let nextCluster = 1;
  while (groups.length < k) {
    // 选最大组继续分裂
    groups.sort((a, b) => b.members.length - a.members.length || a.cluster - b.cluster);
    const g = groups.shift();
    if (!g || g.members.length < 2) {
      groups.push(g);
      break;
    }
    const sub = g.members;
    const m = sub.length;
    const subP = Array.from({ length: m }, () => new Float64Array(m));
    for (let i = 0; i < m; i += 1) {
      for (let j = 0; j < m; j += 1) subP[i][j] = P[sub[i]][sub[j]];
    }
    let v = new Float64Array(m).fill(1 / Math.sqrt(m));
    for (let it = 0; it < iterations; it += 1) {
      v = normalizeVec(matVec(subP, v));
    }
    const order = sub.map((_, i) => i).sort((a, b) => v[a] - v[b] || a - b);
    const half = Math.floor(m / 2);
    const left = order.slice(0, half);
    const right = order.slice(half);
    const cA = g.cluster;
    const cB = nextCluster;
    nextCluster += 1;
    for (const i of left) assign[sub[i]] = cA;
    for (const i of right) assign[sub[i]] = cB;
    groups.push({ members: left.map((i) => sub[i]), cluster: cA });
    groups.push({ members: right.map((i) => sub[i]), cluster: cB });
  }
  return assign;
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：结构化记录库（长期记忆）                                    */
/* ------------------------------------------------------------------ */

export function createRecordStore() {
  const records = [];
  let seq = 0;
  return {
    put(record) {
      if (!record || typeof record !== 'object') throw new TypeError('put: record must be an object');
      if (typeof record.key !== 'string' || record.key.length === 0) {
        throw new TypeError('put: record.key must be a non-empty string');
      }
      seq += 1;
      const stored = { ...record, seq };
      records.push(stored);
      return stored;
    },
    all: () => records.slice(),
    size: () => records.length,
    byKey(key) {
      if (typeof key !== 'string') throw new TypeError('byKey: key must be a string');
      return records.filter((r) => r.key === key);
    },
    latest(key) {
      const hits = this.byKey(key);
      return hits.length ? hits[hits.length - 1] : null;
    },
    clear() {
      records.length = 0;
      seq = 0;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 插件装配                                                            */
/* ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error('apply: ctx.systemPrompt.context is required (inject systemPrompt)');
  }

  const dim = Number.isInteger(config.dim) ? config.dim : 256;
  const topK = Number.isInteger(config.topK) ? config.topK : 5;
  const minScore = typeof config.minScore === 'number' ? config.minScore : 0.15;
  const expandDepth = Number.isInteger(config.expandDepth) ? config.expandDepth : 1;
  const ambiguityMargin = typeof config.ambiguityMargin === 'number' ? config.ambiguityMargin : 0.05;
  const maxSelected = Number.isInteger(config.maxSelected) ? config.maxSelected : 3;
  const maxPromptRecords = Number.isInteger(config.maxPromptRecords) ? config.maxPromptRecords : 8;

  const store = createRecordStore();
  const index = createVectorIndex({ dim });
  let ontology = createOntology([]);
  let validator = null;
  const lastResolutions = [];

  const service = {
    putRecord(record) {
      return store.put(record);
    },
    records: () => store.all(),
    recordCount: () => store.size(),
    latestRecord: (key) => store.latest(key),
    setOntology(nodes) {
      ontology = createOntology(nodes);
      return ontology.size();
    },
    ontologySize: () => ontology.size(),
    indexNode(id, text) {
      if (!ontology.has(id)) throw new Error(`indexNode: unknown ontology node ${id}`);
      return index.add(id, text);
    },
    indexSize: () => index.size(),
    setValidator(fn) {
      if (fn !== null && typeof fn !== 'function') throw new TypeError('setValidator: fn must be a function or null');
      validator = fn;
    },
    async resolve(query, overrides = {}) {
      const result = await resolveLabels({
        query,
        index,
        ontology,
        topK: overrides.topK ?? topK,
        minScore: overrides.minScore ?? minScore,
        expandDepth: overrides.expandDepth ?? expandDepth,
        ambiguityMargin: overrides.ambiguityMargin ?? ambiguityMargin,
        maxSelected: overrides.maxSelected ?? maxSelected,
        validator,
      });
      lastResolutions.push({ query, ...result });
      if (lastResolutions.length > 50) lastResolutions.shift();
      return result;
    },
    lastResolutions: () => lastResolutions.slice(),
    pruneAndCluster(nodes, edges, opts = {}) {
      const pruned = pruneGraph(nodes, edges, opts);
      const labels = spectralCluster(pruned.nodes, pruned.edges, { k: opts.k ?? 2, iterations: opts.iterations ?? 100 });
      return { pruned, labels };
    },
  };

  ctx.provide(`${PREFIX}.service`, service);

  ctx.systemPrompt.context({
    name: `${PREFIX}.memory`,
    order: 40,
    text: () => {
      const lines = [];
      lines.push('## External memory (scbasecount-memory)');
      lines.push(`Stored records: ${store.size()}; indexed ontology nodes: ${index.size()}; ontology nodes: ${ontology.size()}.`);
      const recent = store.all().slice(-maxPromptRecords);
      if (recent.length > 0) {
        lines.push('Recent structured records:');
        for (const r of recent) {
          const payload = Object.entries(r)
            .filter(([k]) => k !== 'seq')
            .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
            .join(' ');
          lines.push(`- ${payload}`);
        }
      }
      const last = lastResolutions[lastResolutions.length - 1];
      if (last) {
        lines.push(`Last label resolution for query "${last.query}": selected=[${last.selected.join(', ')}] ambiguous=${last.ambiguous}`);
      }
      return lines.join('\n');
    },
  });

  return service;
}
