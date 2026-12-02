// LOCKED: false
// LOCKED: false
// DeepEvidence evaluation-feedback extension (pure extension service, inject = []).
// It never replaces the native AgentFactory/agent-loop: it only observes real
// `session/event` records and exposes deterministic evaluation helpers through
// the DSH service registry.
//
// Repair notes (this revision only changes real interfaces/data flow, never the
// mechanism itself):
//  - Drop the unresolvable `import { definePlugin } from 'dsh'` (the plugin
//    contract is a plain ESM module; no `dsh` package exists at runtime).
//  - `pathPolarities` now walks the signed network in both directions. Pathway
//    records may encode the disease endpoint upstream (disease -> gene), and the
//    candidate-vs-disease effect is the product of association signs along the
//    chain regardless of which side the arrow starts from. Reversing an
//    association does not flip its sign.
//  - `deterministicSample` always performs the seeded Fisher-Yates shuffle, so
//    option order (and the answer letter) genuinely varies between seeds even
//    when the requested size equals the population size.
//  - `evidenceGapTruth` is a real set difference (deduplicates newer PMIDs).
//  - `summarizeEvents` reads the real DSH `session/event` envelope
//    (`{type, data}`, `data.arguments`, `data.error`/`data.message.isError`)
//    while keeping the legacy flat shape working for older records.

export const name = 'deepevidence-eval-feedback';
export const inject = [];

const PREFIX = 'deepevidenceEval';
const SERVICE_NAME = `${PREFIX}Service`;

// ---------- 纯逻辑：基准筛选 ----------

export function filterBenchmarkItems(items, criteria = {}) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const { subject, difficulty, taskType, requireImage, limit, seed = 1 } = criteria;
  let out = items.filter((it) => {
    if (!it || typeof it !== 'object') return false;
    if (subject != null && it.subject !== subject) return false;
    if (difficulty != null && it.difficulty !== difficulty) return false;
    if (taskType != null && it.taskType !== taskType) return false;
    if (requireImage === false && it.requiresImage === true) return false;
    if (requireImage === true && it.requiresImage !== true) return false;
    return true;
  });
  if (typeof limit === 'number' && limit >= 0 && out.length > limit) {
    out = deterministicSample(out, limit, seed);
  }
  return out;
}

export function deterministicSample(items, k, seed = 1) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  if (!Number.isInteger(k) || k < 0) throw new TypeError('k must be a non-negative integer');
  const idx = items.map((_, i) => i);
  let s = (seed >>> 0) || 1;
  // Seeded Fisher-Yates over the full population. When k >= items.length this
  // is still a permutation, never the original order: callers (notably
  // buildNumericOptions) rely on the shuffle even for a complete sample.
  for (let i = idx.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    const t = idx[i]; idx[i] = idx[j]; idx[j] = t;
  }
  return idx.slice(0, Math.min(k, items.length)).map((i) => items[i]);
}

export function stripAbstracts(items, field = 'abstract') {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  return items.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const copy = { ...it };
    delete copy[field];
    return copy;
  });
}

// ---------- 纯逻辑：拓扑 gain 打分 ----------

const NON_DRUGGABLE = ['RPL', 'RPS', 'MRPL', 'MRPS', 'ACTB', 'ACTG', 'TUBB', 'TUBA', 'KRT'];

export function isDruggableBySymbol(symbol) {
  if (typeof symbol !== 'string' || symbol.length === 0) return false;
  const up = symbol.toUpperCase();
  return !NON_DRUGGABLE.some((p) => up.startsWith(p));
}

// 无向符号邻接表：同一条边两个方向都可走，weight 表示关联极性（激活/抑制），
// 反向通过不翻转符号。
function buildAdjacency(edges) {
  const adj = new Map();
  const add = (from, to, weight) => {
    if (!adj.has(from)) adj.set(from, []);
    adj.get(from).push({ to, weight });
  };
  for (const e of edges) {
    if (!e || typeof e !== 'object') continue;
    const w = e.weight === -1 ? -1 : 1;
    add(e.from, e.to, w);
    add(e.to, e.from, w);
  }
  return adj;
}

// 枚举 from 与任一 endpoint 之间的简单路径，返回每条路径的极性乘积。
// 路径在第一次到达 endpoint 处结束，因此 endpoint 之外的节点不会被继续展开。
export function pathPolarities(edges, from, endpoints, maxDepth = 8) {
  if (!Array.isArray(edges)) throw new TypeError('edges must be an array');
  if (typeof from !== 'string') throw new TypeError('from must be a string');
  if (!Array.isArray(endpoints)) throw new TypeError('endpoints must be an array');
  const ends = new Set(endpoints);
  const adj = buildAdjacency(edges);
  const results = [];
  const stack = [{ node: from, product: 1, visited: new Set([from]), depth: 0 }];
  while (stack.length) {
    const cur = stack.pop();
    if (cur.depth > 0 && ends.has(cur.node)) {
      results.push(cur.product);
      continue;
    }
    if (cur.depth >= maxDepth) continue;
    const nexts = adj.get(cur.node) || [];
    for (const nx of nexts) {
      if (cur.visited.has(nx.to)) continue;
      const visited = new Set(cur.visited);
      visited.add(nx.to);
      stack.push({ node: nx.to, product: cur.product * nx.weight, visited, depth: cur.depth + 1 });
    }
  }
  return results;
}

export function averagePolarity(edges, from, endpoints, maxDepth = 8) {
  const ps = pathPolarities(edges, from, endpoints, maxDepth);
  if (ps.length === 0) return 0;
  return ps.reduce((a, b) => a + b, 0) / ps.length;
}

// 无向介数中心性（Brandes，无权）
export function betweennessCentrality(nodes, edges) {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) throw new TypeError('nodes/edges must be arrays');
  const adj = new Map(nodes.map((n) => [n, []]));
  for (const e of edges) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    if (!adj.has(e.to)) adj.set(e.to, []);
    adj.get(e.from).push(e.to);
    adj.get(e.to).push(e.from);
  }
  const cb = new Map(nodes.map((n) => [n, 0]));
  for (const s of nodes) {
    const S = [];
    const P = new Map(nodes.map((n) => [n, []]));
    const sigma = new Map(nodes.map((n) => [n, 0]));
    sigma.set(s, 1);
    const d = new Map(nodes.map((n) => [n, -1]));
    d.set(s, 0);
    const Q = [s];
    while (Q.length) {
      const v = Q.shift();
      S.push(v);
      for (const w of adj.get(v) || []) {
        if (d.get(w) < 0) { d.set(w, d.get(v) + 1); Q.push(w); }
        if (d.get(w) === d.get(v) + 1) {
          sigma.set(w, sigma.get(w) + sigma.get(v));
          P.get(w).push(v);
        }
      }
    }
    const delta = new Map(nodes.map((n) => [n, 0]));
    while (S.length) {
      const w = S.pop();
      for (const v of P.get(w)) {
        delta.set(v, delta.get(v) + (sigma.get(v) / sigma.get(w)) * (1 + delta.get(w)));
      }
      if (w !== s) cb.set(w, cb.get(w) + delta.get(w));
    }
  }
  for (const n of nodes) cb.set(n, cb.get(n) / 2);
  return cb;
}

export function computeTargetGains({ nodes, edges, endpoints, candidates, centralityTopFraction = 0.1 }) {
  if (!Array.isArray(nodes) || !Array.isArray(edges) || !Array.isArray(endpoints) || !Array.isArray(candidates)) {
    throw new TypeError('nodes/edges/endpoints/candidates must be arrays');
  }
  const cb = betweennessCentrality(nodes, edges);
  const sorted = [...cb.entries()].sort((a, b) => b[1] - a[1]);
  const topN = Math.max(1, Math.ceil(sorted.length * centralityTopFraction));
  const topSet = new Set(sorted.slice(0, topN).map(([n]) => n));
  const gains = new Map();
  for (const c of candidates) {
    const symbol = typeof c === 'string' ? c : c.symbol;
    if (typeof symbol !== 'string') throw new TypeError('candidate must have symbol');
    if (!isDruggableBySymbol(symbol)) { gains.set(symbol, 0); continue; }
    const pol = averagePolarity(edges, symbol, endpoints);
    if (pol <= 0) { gains.set(symbol, 0); continue; }
    gains.set(symbol, pol > 0.5 || topSet.has(symbol) ? 2 : 1);
  }
  return gains;
}

export function correctTargets(gains) {
  const out = [];
  for (const [k, v] of gains.entries()) if (v === 2) out.push(k);
  return out.sort();
}

// ---------- 纯逻辑：数值干扰项 ----------

export function generateNumericDistractors(trueValue, { count = 4, minRatio = 0.25, maxRatio = 4.0, min = 1, max = 100000, seed = 7 } = {}) {
  if (!Number.isFinite(trueValue) || trueValue <= 0) throw new TypeError('trueValue must be positive finite');
  if (!Number.isInteger(count) || count < 1) throw new TypeError('count must be positive integer');
  if (!(minRatio > 0) || !(maxRatio > minRatio)) throw new TypeError('invalid ratio range');
  const out = new Set();
  let s = (seed >>> 0) || 1;
  let guard = 0;
  while (out.size < count && guard < count * 200) {
    guard++;
    s = (s * 1664525 + 1013904223) >>> 0;
    const r = minRatio + ((s % 100000) / 100000) * (maxRatio - minRatio);
    const v = Math.round(trueValue * r);
    if (v < min || v > max) continue;
    if (v === Math.round(trueValue)) continue;
    out.add(v);
  }
  return [...out].sort((a, b) => a - b);
}

export function buildNumericOptions(trueValue, opts = {}) {
  const distractors = generateNumericDistractors(trueValue, opts);
  const rounded = Math.round(trueValue);
  const all = [rounded, ...distractors];
  const shuffled = deterministicSample(all, all.length, opts.seed ?? 7);
  const letters = 'ABCDEFGHIJ';
  const options = shuffled.map((v, i) => ({ letter: letters[i], value: v }));
  const answer = options.find((o) => o.value === rounded).letter;
  return { options, answer };
}

// ---------- 纯逻辑：证据缺口指标 ----------

export function evidenceGapTruth(newerPmids, olderPmids) {
  if (!Array.isArray(newerPmids) || !Array.isArray(olderPmids)) throw new TypeError('pmid lists must be arrays');
  const older = new Set(olderPmids.map(String));
  const out = [];
  const seen = new Set();
  for (const raw of newerPmids) {
    const p = String(raw);
    if (older.has(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export function gapDetectionRate(predictedTop, truth) {
  if (!Array.isArray(predictedTop) || !Array.isArray(truth)) throw new TypeError('lists must be arrays');
  const t = new Set(truth.map(String));
  const top = predictedTop.slice(0, 30).map(String);
  return top.some((p) => t.has(p)) ? 1 : 0;
}

export function topKRecall(predictedTop, truth, k = 30) {
  if (!Array.isArray(predictedTop) || !Array.isArray(truth)) throw new TypeError('lists must be arrays');
  if (!Number.isInteger(k) || k < 1) throw new TypeError('k must be positive integer');
  const t = new Set(truth.map(String));
  if (t.size === 0) return 0;
  const top = predictedTop.slice(0, k).map(String);
  let hit = 0;
  const seen = new Set();
  for (const p of top) {
    if (t.has(p) && !seen.has(p)) { seen.add(p); hit++; }
  }
  return hit / t.size;
}

// ---------- 纯逻辑：事件统计 ----------

function eventTypeOf(ev) {
  if (!ev || typeof ev !== 'object') return undefined;
  if (typeof ev.type === 'string') return ev.type;
  if (typeof ev.kind === 'string') return ev.kind;
  return undefined;
}

function eventDataOf(ev) {
  return ev && typeof ev.data === 'object' && ev.data !== null ? ev.data : undefined;
}

function toolArgumentsOf(ev) {
  const data = eventDataOf(ev);
  if (data && data.arguments !== undefined) return data.arguments;
  if (data && data.input !== undefined) return data.input;
  if (ev.args !== undefined) return ev.args;
  if (ev.input !== undefined) return ev.input;
  return null;
}

function isFailedToolResult(ev) {
  const data = eventDataOf(ev) || ev;
  if (data.error !== undefined && data.error !== null) return true;
  const message = data.message && typeof data.message === 'object' ? data.message : undefined;
  return Boolean(message && message.isError === true);
}

function argumentKey(value) {
  if (typeof value === 'string') return 's:' + value;
  try {
    return 'j:' + JSON.stringify(value === undefined ? null : value);
  } catch {
    return 'u:' + String(value);
  }
}

export function summarizeEvents(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  let toolCalls = 0;
  let failed = 0;
  let repeated = 0;
  const seen = new Map();
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = eventTypeOf(ev);
    if (type === 'tool/call' || type === 'tool_call') {
      toolCalls++;
      const key = argumentKey(toolArgumentsOf(ev));
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n > 1) repeated++;
      continue;
    }
    if (type === 'tool/result') {
      // Real DSH failed results carry `data.error` (and message.isError); count
      // the record once even when both markers are present.
      if (isFailedToolResult(ev)) failed++;
      continue;
    }
    if (type === 'tool/error' || type === 'tool_error') {
      failed++;
      continue;
    }
    // Legacy records without a known type may still expose a top-level error.
    if (ev.error != null) failed++;
  }
  return { toolCalls, failed, repeated };
}

// ---------- 插件 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('deepevidence-eval-feedback: ctx.provide is required');
  }

  const state = { events: [], sessions: new Map() };

  const service = {
    record(sessionId, event) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      state.events.push({ sessionId, event });
      const s = state.sessions.get(sessionId) || { events: [] };
      s.events.push(event);
      state.sessions.set(sessionId, s);
    },
    summary(sessionId) {
      const s = state.sessions.get(sessionId);
      return summarizeEvents(s ? s.events : []);
    },
    allEvents() { return state.events.slice(); },
    filterBenchmarkItems,
    stripAbstracts,
    computeTargetGains,
    correctTargets,
    buildNumericOptions,
    evidenceGapTruth,
    gapDetectionRate,
    topKRecall,
  };

  ctx.provide(SERVICE_NAME, service);

  if (typeof ctx.on === 'function') {
    // 会话事件在子 scope 中发布：global 监听保证所有真实会话都冒泡到本服务。
    ctx.on('session/event', (session, event) => {
      if (!session || typeof session.id !== 'string') return;
      if (!event || typeof event.type !== 'string') return;
      service.record(session.id, event);
    }, { global: true });
  }

  return service;
}

export default { name, inject, apply };