// LOCKED: false
// LOCKED: false
export const name = 'lpt-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'lptMemory';
const EMBED_DIM = 768;
const DEFAULT_TOP_K = 5;
const MAX_CURATION_ROUNDS = 3;

// ---------- 纯逻辑：优先级打分 ----------

export function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

export function priorityScore({ journalTier = 0, pubType = 0, recency = 0, citationBoost = 0 } = {}) {
  for (const [k, v] of Object.entries({ journalTier, pubType, recency, citationBoost })) {
    if (typeof v !== 'number' || Number.isNaN(v) || v < 0) {
      throw new TypeError(`priorityScore: ${k} must be a non-negative number`);
    }
  }
  const raw = 0.55 * journalTier + 0.3 * pubType + 0.15 * recency + 0.08 * citationBoost;
  return Math.min(1.0, raw);
}

// ---------- 纯逻辑：fingerprint 校验 ----------

const FINGERPRINT_REQUIRED = ['doi', 'title', 'keyFindings', 'proteinPairs', 'contextHook'];

export function validateFingerprint(fp) {
  const errors = [];
  if (fp === null || typeof fp !== 'object' || Array.isArray(fp)) {
    return [{ path: '', message: 'fingerprint must be an object' }];
  }
  for (const field of FINGERPRINT_REQUIRED) {
    if (!(field in fp)) errors.push({ path: field, message: 'missing required field' });
  }
  if ('doi' in fp && (typeof fp.doi !== 'string' || fp.doi.trim() === '')) {
    errors.push({ path: 'doi', message: 'doi must be a non-empty string' });
  }
  if ('title' in fp && (typeof fp.title !== 'string' || fp.title.trim() === '')) {
    errors.push({ path: 'title', message: 'title must be a non-empty string' });
  }
  if ('contextHook' in fp && (typeof fp.contextHook !== 'string' || fp.contextHook.trim() === '')) {
    errors.push({ path: 'contextHook', message: 'contextHook must be a non-empty string' });
  }
  if ('keyFindings' in fp) {
    if (!Array.isArray(fp.keyFindings)) {
      errors.push({ path: 'keyFindings', message: 'keyFindings must be an array' });
    } else {
      fp.keyFindings.forEach((kf, i) => {
        if (kf === null || typeof kf !== 'object') {
          errors.push({ path: `keyFindings[${i}]`, message: 'must be an object' });
          return;
        }
        if (typeof kf.finding !== 'string' || kf.finding.trim() === '') {
          errors.push({ path: `keyFindings[${i}].finding`, message: 'finding must be a non-empty string' });
        }
        if ('evidence' in kf && !Array.isArray(kf.evidence)) {
          errors.push({ path: `keyFindings[${i}].evidence`, message: 'evidence must be an array' });
        }
      });
    }
  }
  if ('proteinPairs' in fp) {
    if (!Array.isArray(fp.proteinPairs)) {
      errors.push({ path: 'proteinPairs', message: 'proteinPairs must be an array' });
    } else {
      fp.proteinPairs.forEach((p, i) => {
        if (p === null || typeof p !== 'object') {
          errors.push({ path: `proteinPairs[${i}]`, message: 'must be an object' });
          return;
        }
        if (typeof p.a !== 'string' || p.a.trim() === '') {
          errors.push({ path: `proteinPairs[${i}].a`, message: 'protein a must be a non-empty string' });
        }
        if (typeof p.b !== 'string' || p.b.trim() === '') {
          errors.push({ path: `proteinPairs[${i}].b`, message: 'protein b must be a non-empty string' });
        }
        if ('affinities' in p) {
          if (!Array.isArray(p.affinities)) {
            errors.push({ path: `proteinPairs[${i}].affinities`, message: 'affinities must be an array' });
          } else {
            p.affinities.forEach((af, j) => {
              if (af === null || typeof af !== 'object') {
                errors.push({ path: `proteinPairs[${i}].affinities[${j}]`, message: 'must be an object' });
                return;
              }
              if (af.kind !== 'Kd' && af.kind !== 'Ki') {
                errors.push({ path: `proteinPairs[${i}].affinities[${j}].kind`, message: 'kind must be Kd or Ki' });
              }
              if (typeof af.value !== 'number' || !Number.isFinite(af.value) || af.value <= 0) {
                errors.push({ path: `proteinPairs[${i}].affinities[${j}].value`, message: 'value must be a positive finite number' });
              }
              if (typeof af.unit !== 'string' || af.unit.trim() === '') {
                errors.push({ path: `proteinPairs[${i}].affinities[${j}].unit`, message: 'unit must be a non-empty string' });
              }
            });
          }
        }
      });
    }
  }
  if ('pdbIds' in fp) {
    if (!Array.isArray(fp.pdbIds)) {
      errors.push({ path: 'pdbIds', message: 'pdbIds must be an array' });
    } else {
      fp.pdbIds.forEach((id, i) => {
        if (typeof id !== 'string' || !/^[0-9][A-Za-z0-9]{3}$/.test(id)) {
          errors.push({ path: `pdbIds[${i}]`, message: 'must be a 4-character PDB accession' });
        }
      });
    }
  }
  return errors;
}

// 校验-纠错循环的确定性驱动：repair 是外部注入的异步函数（例如调用策展模型）。
// 本函数只负责轮次控制与错误累积，不自行调用模型。
export async function curationLoop(initial, repair, { maxRounds = MAX_CURATION_ROUNDS } = {}) {
  if (typeof repair !== 'function') throw new TypeError('curationLoop: repair must be a function');
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new TypeError('curationLoop: maxRounds must be a non-negative integer');
  let current = initial;
  const history = [];
  for (let round = 0; round <= maxRounds; round += 1) {
    const errors = validateFingerprint(current);
    history.push({ round, errorCount: errors.length });
    if (errors.length === 0) return { ok: true, fingerprint: current, rounds: round, history };
    if (round === maxRounds) return { ok: false, fingerprint: current, errors, rounds: round, history };
    current = await repair(current, errors);
  }
  return { ok: false, fingerprint: current, errors: validateFingerprint(current), rounds: maxRounds, history };
}

// ---------- 纯逻辑：向量归一化与检索 ----------

export function normalizeVector(vec) {
  if (!Array.isArray(vec)) throw new TypeError('normalizeVector: vector must be an array');
  if (vec.length !== EMBED_DIM) throw new RangeError(`normalizeVector: expected ${EMBED_DIM} dimensions, got ${vec.length}`);
  let sumSq = 0;
  for (const v of vec) {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError('normalizeVector: all components must be finite numbers');
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) throw new RangeError('normalizeVector: zero vector cannot be normalized');
  return vec.map((v) => v / norm);
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) throw new TypeError('cosineSimilarity: inputs must be arrays');
  if (a.length !== b.length) throw new RangeError('cosineSimilarity: dimension mismatch');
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

export function semanticSearch(queryVec, entries, { topK = DEFAULT_TOP_K } = {}) {
  if (!Array.isArray(entries)) throw new TypeError('semanticSearch: entries must be an array');
  if (!Number.isInteger(topK) || topK <= 0) throw new TypeError('semanticSearch: topK must be a positive integer');
  const q = normalizeVector(queryVec);
  const scored = [];
  for (const e of entries) {
    if (!e || !Array.isArray(e.vector)) continue;
    if (e.vector.length !== EMBED_DIM) continue;
    scored.push({ entry: e, score: cosineSimilarity(q, normalizeVector(e.vector)) });
  }
  scored.sort((x, y) => y.score - x.score || String(x.entry.doi).localeCompare(String(y.entry.doi)));
  return scored.slice(0, topK);
}

// ---------- 纯逻辑：互作图 ----------

export function pairKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') {
    throw new TypeError('pairKey: both proteins must be non-empty strings');
  }
  return a < b ? `${a}||${b}` : `${b}||${a}`;
}

export function buildInteractionGraph(fingerprints) {
  if (!Array.isArray(fingerprints)) throw new TypeError('buildInteractionGraph: fingerprints must be an array');
  const edges = new Map();
  for (const fp of fingerprints) {
    if (!fp || !Array.isArray(fp.proteinPairs)) continue;
    for (const pair of fp.proteinPairs) {
      if (!pair || typeof pair.a !== 'string' || typeof pair.b !== 'string') continue;
      if (pair.a === pair.b) continue;
      const key = pairKey(pair.a, pair.b);
      let edge = edges.get(key);
      if (!edge) {
        edge = { a: pair.a < pair.b ? pair.a : pair.b, b: pair.a < pair.b ? pair.b : pair.a, mentionCount: 0, dois: new Set(), affinities: [] };
        edges.set(key, edge);
      }
      edge.mentionCount += 1;
      if (typeof fp.doi === 'string' && fp.doi !== '') edge.dois.add(fp.doi);
      if (Array.isArray(pair.affinities)) {
        for (const af of pair.affinities) {
          if (af && (af.kind === 'Kd' || af.kind === 'Ki') && typeof af.value === 'number' && af.value > 0) {
            edge.affinities.push({ kind: af.kind, value: af.value, unit: af.unit, doi: fp.doi });
          }
        }
      }
    }
  }
  return edges;
}

export function getInteractionFor(graph, protein) {
  if (!(graph instanceof Map)) throw new TypeError('getInteractionFor: graph must be a Map');
  if (typeof protein !== 'string' || protein === '') throw new TypeError('getInteractionFor: protein must be a non-empty string');
  const out = [];
  for (const edge of graph.values()) {
    if (edge.a === protein) out.push({ partner: edge.b, mentionCount: edge.mentionCount, dois: [...edge.dois] });
    else if (edge.b === protein) out.push({ partner: edge.a, mentionCount: edge.mentionCount, dois: [...edge.dois] });
  }
  out.sort((x, y) => y.mentionCount - x.mentionCount || x.partner.localeCompare(y.partner));
  return out;
}

export function findQuantitativeEvidence(graph, a, b) {
  if (!(graph instanceof Map)) throw new TypeError('findQuantitativeEvidence: graph must be a Map');
  const edge = graph.get(pairKey(a, b));
  if (!edge) return [];
  return edge.affinities.slice();
}

export function shortestInteractionPath(graph, from, to, { maxDepth = 6 } = {}) {
  if (!(graph instanceof Map)) throw new TypeError('shortestInteractionPath: graph must be a Map');
  if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '') {
    throw new TypeError('shortestInteractionPath: from and to must be non-empty strings');
  }
  if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new TypeError('shortestInteractionPath: maxDepth must be a positive integer');
  if (from === to) return { nodes: [from], edges: [] };
  const adjacency = new Map();
  for (const edge of graph.values()) {
    if (!adjacency.has(edge.a)) adjacency.set(edge.a, []);
    if (!adjacency.has(edge.b)) adjacency.set(edge.b, []);
    adjacency.get(edge.a).push(edge.b);
    adjacency.get(edge.b).push(edge.a);
  }
  const prev = new Map([[from, null]]);
  const queue = [[from, 0]];
  while (queue.length > 0) {
    const [node, depth] = queue.shift();
    if (depth >= maxDepth) continue;
    for (const next of adjacency.get(node) || []) {
      if (prev.has(next)) continue;
      prev.set(next, node);
      if (next === to) {
        const nodes = [to];
        let cur = to;
        while (prev.get(cur) !== null) {
          cur = prev.get(cur);
          nodes.unshift(cur);
        }
        const edges = [];
        for (let i = 0; i < nodes.length - 1; i += 1) {
          const e = graph.get(pairKey(nodes[i], nodes[i + 1]));
          edges.push({ a: nodes[i], b: nodes[i + 1], mentionCount: e ? e.mentionCount : 0 });
        }
        return { nodes, edges };
      }
      queue.push([next, depth + 1]);
    }
  }
  return null;
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  const topK = Number.isInteger(config.topK) && config.topK > 0 ? config.topK : DEFAULT_TOP_K;
  const maxRounds = Number.isInteger(config.maxCurationRounds) && config.maxCurationRounds >= 0 ? config.maxCurationRounds : MAX_CURATION_ROUNDS;

  const state = {
    entries: [],
    graph: new Map(),
    lastQuery: null,
    lastHits: [],
    admittedHits: [],
    curationRounds: 0,
  };

  const service = {
    addFingerprint(fp, vector) {
      const errors = validateFingerprint(fp);
      if (errors.length > 0) return { ok: false, errors };
      const normalized = normalizeVector(vector);
      state.entries.push({ doi: fp.doi, title: fp.title, contextHook: fp.contextHook, fingerprint: fp, vector: normalized });
      state.graph = buildInteractionGraph(state.entries.map((e) => e.fingerprint));
      return { ok: true, size: state.entries.length };
    },
    async curate(initial, repair) {
      const result = await curationLoop(initial, repair, { maxRounds });
      state.curationRounds = result.rounds;
      return result;
    },
    search(queryVector, options = {}) {
      const hits = semanticSearch(queryVector, state.entries, { topK: options.topK || topK });
      state.lastQuery = { at: Date.now(), topK: options.topK || topK };
      state.lastHits = hits.map((h) => ({ doi: h.entry.doi, title: h.entry.title, score: h.score }));
      return hits.map((h) => ({ doi: h.entry.doi, title: h.entry.title, contextHook: h.entry.contextHook, score: h.score }));
    },
    getFingerprint(doi) {
      const found = state.entries.find((e) => e.doi === doi);
      return found ? found.fingerprint : null;
    },
    getInteractionFor(protein) {
      return getInteractionFor(state.graph, protein);
    },
    findQuantitativeEvidence(a, b) {
      return findQuantitativeEvidence(state.graph, a, b);
    },
    shortestInteractionPath(from, to, options) {
      return shortestInteractionPath(state.graph, from, to, options);
    },
    stats() {
      return { entries: state.entries.length, edges: state.graph.size, curationRounds: state.curationRounds };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  // 动态提示的两个投影面：
  // - section 是“即时视图”：每次组装都渲染当前 stats() 与最近一次检索命中，供模型在系统提示里直接阅读；
  // - context 是“durable 运行时快照”：只投影上一次已经被 section 宣布过的检索命中。
  // 两个 provider 在同一个 assemble 内按 section → context 顺序求值，因此 context 采用延迟一位的
  // 投影：先渲染上一次的 admittedHits，再把本次 lastHits 记为已宣布。这样快照不会早于系统提示
  // 单独注入检索结果；真实请求路径里 agent-loop 先 assemble 再 refreshContext，检索命中仍会在
  // 同一个 step 内作为 runtime-context 快照进入模型请求正文。
  ctx.systemPrompt.section({
    name: `${PREFIX}:knowledge`,
    order: 60,
    interpolate: false,
    text: () => {
      const s = service.stats();
      const lines = [
        `External literature memory: ${s.entries} curated fingerprints, ${s.edges} protein interaction edges.`,
        'Use the lptMemory service to retrieve grounded evidence; cite DOIs from retrieved fingerprints rather than relying on training knowledge.',
      ];
      if (state.lastHits.length > 0) {
        lines.push('Most recent semantic retrieval hits:');
        for (const h of state.lastHits) {
          lines.push(`- ${h.doi} (score ${h.score.toFixed(3)}): ${h.title}`);
        }
      } else {
        lines.push('No retrieval has been performed in this session yet.');
      }
      return lines.join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}:retrieval`,
    order: 61,
    interpolate: false,
    text: () => {
      // 延迟一位：先渲染上一次已宣布的命中，再把本次检索记为已宣布。
      const announced = state.admittedHits;
      state.admittedHits = state.lastHits.slice();
      if (announced.length === 0) return '';
      const blocks = [];
      for (const h of announced) {
        const fp = service.getFingerprint(h.doi);
        const hook = fp && typeof fp.contextHook === 'string' ? fp.contextHook : '';
        if (hook === '') continue;
        blocks.push(`[${h.doi}] ${h.title}\n${hook}`);
      }
      return blocks.join('\n\n');
    },
  });

  return service;
}

export default { name, inject, apply };
