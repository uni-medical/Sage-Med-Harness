// LOCKED: false
// LOCKED: false
/**
 * AMD evidence-context extension (harness.role = contextMemory).
 *
 * Deterministic evidence pipeline: clean + recursive chunking (300/40 by default) with
 * document/page/source/chunk provenance, bounded graph retrieval (<=2 hops, <=6 facts)
 * used as query-decomposition hints, dense candidate retrieval (top 40 per sub-query),
 * content-fingerprint deduplication, cross-encoder-style reranking and a top-8 cited
 * evidence context. Online chunks take the same path. The pipeline only decides which
 * evidence text reaches the model prompt; it does not drive the agent loop.
 *
 * Lifecycle contract:
 * - apply() registers one read-only service (amdEvidenceContext) and one unique
 *   dynamic prompt section (amdEvidenceContext/evidence).
 * - apply() is idempotent per context: applying the already loaded plugin again returns
 *   the live service instead of registering a second service/section. Runtime checks
 *   must use ctx.reflect.get('amdEvidenceContext') on the installed host.
 * - graphRetrieve() rejects seeds that are not graph nodes instead of silently
 *   returning no facts.
 */
import { createHash } from 'node:crypto';

export const name = 'amd-evidence-context';
export const inject = ['systemPrompt'];

const PREFIX = 'amdEvidenceContext';
const PLUGIN_MARKER = Symbol.for('dsh-med.amd-evidence-context.service');
export const DEFAULTS = {
  chunkSize: 300,
  chunkOverlap: 40,
  maxGraphHops: 2,
  maxGraphFacts: 6,
  denseTopK: 40,
  finalTopK: 8,
  maxSubQueries: 6,
  maxContextChars: 12000,
};

const EMPTY_STATE_TEXT = 'Evidence context: no question registered; do not fabricate citations.';

function assertPositiveInt(value, label, { allowZero = false } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(`${label} must be an integer`);
  }
  if (allowZero ? value < 0 : value <= 0) {
    throw new RangeError(`${label} must be ${allowZero ? 'non-negative' : 'positive'}`);
  }
  return value;
}

function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('config must be a plain object');
  }
  const out = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  assertPositiveInt(out.chunkSize, 'chunkSize');
  assertPositiveInt(out.chunkOverlap, 'chunkOverlap', { allowZero: true });
  if (out.chunkOverlap >= out.chunkSize) {
    throw new RangeError('chunkOverlap must be smaller than chunkSize');
  }
  assertPositiveInt(out.maxGraphHops, 'maxGraphHops');
  assertPositiveInt(out.maxGraphFacts, 'maxGraphFacts');
  assertPositiveInt(out.denseTopK, 'denseTopK');
  assertPositiveInt(out.finalTopK, 'finalTopK');
  assertPositiveInt(out.maxSubQueries, 'maxSubQueries');
  assertPositiveInt(out.maxContextChars, 'maxContextChars');
  if (out.finalTopK > out.denseTopK) {
    throw new RangeError('finalTopK must not exceed denseTopK');
  }
  if (config.reranker !== undefined && typeof config.reranker !== 'function') {
    throw new TypeError('reranker must be a function when provided');
  }
  if (config.embedder !== undefined && typeof config.embedder !== 'function') {
    throw new TypeError('embedder must be a function when provided');
  }
  out.reranker = config.reranker;
  out.embedder = config.embedder;
  return out;
}

// ---------- 文本清洗与分块 ----------

export function cleanText(raw) {
  if (typeof raw !== 'string') throw new TypeError('raw text must be a string');
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function fingerprint(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 递归字符分块：优先在段落、句子、空格边界切分，保证块长不超过 chunkSize，
 * 相邻块保留 chunkOverlap 字符重叠。
 */
export function chunkText(text, options = {}) {
  const { chunkSize = DEFAULTS.chunkSize, chunkOverlap = DEFAULTS.chunkOverlap } = options;
  assertPositiveInt(chunkSize, 'chunkSize');
  assertPositiveInt(chunkOverlap, 'chunkOverlap', { allowZero: true });
  if (chunkOverlap >= chunkSize) throw new RangeError('chunkOverlap must be smaller than chunkSize');
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const cleaned = cleanText(text);
  if (cleaned.length === 0) return [];
  if (cleaned.length <= chunkSize) return [cleaned];

  const separators = ['\n\n', '\n', '。', '. ', ' ', ''];
  const chunks = [];
  let start = 0;
  while (start < cleaned.length) {
    const hardEnd = Math.min(start + chunkSize, cleaned.length);
    let end = hardEnd;
    if (hardEnd < cleaned.length) {
      for (const sep of separators) {
        if (sep === '') break;
        const idx = cleaned.lastIndexOf(sep, hardEnd);
        if (idx > start + Math.floor(chunkSize / 2)) {
          end = idx + sep.length;
          break;
        }
      }
    }
    const piece = cleaned.slice(start, end).trim();
    if (piece.length > 0) chunks.push(piece);
    if (end >= cleaned.length) break;
    const next = end - chunkOverlap;
    start = next > start ? next : end;
  }
  return chunks;
}

/**
 * 把文档注册为带溯源元数据的块。
 * doc: { id, text, source?, page?, title? }
 */
export function buildChunks(doc, options = {}) {
  if (!doc || typeof doc !== 'object') throw new TypeError('doc must be an object');
  if (typeof doc.id !== 'string' || doc.id.length === 0) throw new TypeError('doc.id must be a non-empty string');
  if (typeof doc.text !== 'string') throw new TypeError('doc.text must be a string');
  const pieces = chunkText(doc.text, options);
  return pieces.map((text, index) => ({
    chunkId: `${doc.id}#${index}`,
    docId: doc.id,
    index,
    page: doc.page ?? null,
    source: doc.source ?? null,
    title: doc.title ?? null,
    text,
    fingerprint: fingerprint(text),
  }));
}

// ---------- 图关系检索 ----------

/**
 * graph: { nodes: [{id,label}], edges: [{from,to,relation}] }
 * 从种子节点出发做有界广度优先遍历，返回不超过 maxFacts 条结构化事实。
 * 种子必须是图中存在的节点；未知种子抛 TypeError，避免静默返回空事实。
 */
export function graphRetrieve(graph, seedIds, options = {}) {
  const { maxGraphHops = DEFAULTS.maxGraphHops, maxGraphFacts = DEFAULTS.maxGraphFacts } = options;
  assertPositiveInt(maxGraphHops, 'maxGraphHops');
  assertPositiveInt(maxGraphFacts, 'maxGraphFacts');
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new TypeError('graph must have nodes and edges arrays');
  }
  if (!Array.isArray(seedIds) || seedIds.length === 0) {
    throw new TypeError('seedIds must be a non-empty array');
  }
  const labels = new Map();
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== 'string') throw new TypeError('graph node requires string id');
    labels.set(node.id, node.label ?? node.id);
  }
  const adjacency = new Map();
  for (const edge of graph.edges) {
    if (!edge || typeof edge.from !== 'string' || typeof edge.to !== 'string' || typeof edge.relation !== 'string') {
      throw new TypeError('graph edge requires from, to, relation strings');
    }
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    adjacency.get(edge.from).push(edge);
  }

  const facts = [];
  const seenEdges = new Set();
  const visited = new Set();
  const seeds = [];
  for (const id of seedIds) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('seedIds must contain non-empty strings');
    if (!labels.has(id)) throw new TypeError(`seedIds must reference graph nodes, got ${JSON.stringify(id)}`);
    if (visited.has(id)) continue;
    visited.add(id);
    seeds.push(id);
  }
  let frontier = seeds;

  for (let hop = 1; hop <= maxGraphHops && frontier.length > 0 && facts.length < maxGraphFacts; hop += 1) {
    const next = [];
    for (const nodeId of frontier) {
      const edges = adjacency.get(nodeId) ?? [];
      for (const edge of edges) {
        const key = `${edge.from}|${edge.relation}|${edge.to}`;
        if (seenEdges.has(key)) continue;
        seenEdges.add(key);
        facts.push({
          hop,
          from: edge.from,
          fromLabel: labels.get(edge.from) ?? edge.from,
          relation: edge.relation,
          to: edge.to,
          toLabel: labels.get(edge.to) ?? edge.to,
        });
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          next.push(edge.to);
        }
        if (facts.length >= maxGraphFacts) break;
      }
      if (facts.length >= maxGraphFacts) break;
    }
    frontier = next;
  }
  return facts;
}

/**
 * 用图事实把问题分解为子查询；无事实时退化为原问题。
 */
export function decomposeQuery(question, facts, options = {}) {
  const { maxSubQueries = DEFAULTS.maxSubQueries } = options;
  assertPositiveInt(maxSubQueries, 'maxSubQueries');
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  if (!Array.isArray(facts)) throw new TypeError('facts must be an array');
  const base = question.trim();
  const subQueries = [base];
  for (const fact of facts) {
    if (subQueries.length >= maxSubQueries) break;
    const hint = `${fact.fromLabel} ${fact.relation} ${fact.toLabel}`;
    const candidate = `${base} ${hint}`.trim();
    if (!subQueries.includes(candidate)) subQueries.push(candidate);
  }
  return subQueries;
}

// ---------- 稠密检索、去重、重排 ----------

function tokenize(text) {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** 默认确定性打分：词项重叠（Jaccard 变体），可被 config.embedder 替换。 */
export function defaultScore(query, text) {
  const q = new Set(tokenize(query));
  const t = new Set(tokenize(text));
  if (q.size === 0 || t.size === 0) return 0;
  let hit = 0;
  for (const term of q) if (t.has(term)) hit += 1;
  return hit / Math.sqrt(q.size * t.size);
}

export function denseRetrieve(chunks, subQueries, options = {}) {
  const { denseTopK = DEFAULTS.denseTopK, embedder } = options;
  assertPositiveInt(denseTopK, 'denseTopK');
  if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array');
  if (!Array.isArray(subQueries) || subQueries.length === 0) {
    throw new TypeError('subQueries must be a non-empty array');
  }
  const score = typeof embedder === 'function' ? embedder : defaultScore;
  const scored = [];
  for (const chunk of chunks) {
    if (!chunk || typeof chunk.text !== 'string') throw new TypeError('chunk requires text');
    let best = 0;
    for (const q of subQueries) {
      const s = score(q, chunk.text);
      if (typeof s !== 'number' || !Number.isFinite(s)) throw new TypeError('embedder must return a finite number');
      if (s > best) best = s;
    }
    scored.push({ chunk, score: best });
  }
  scored.sort((a, b) => b.score - a.score || a.chunk.chunkId.localeCompare(b.chunk.chunkId));
  return scored.slice(0, denseTopK);
}

export function dedupeCandidates(candidates) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    const fp = item.chunk.fingerprint ?? fingerprint(item.chunk.text);
    if (seen.has(fp)) continue;
    seen.add(fp);
    out.push(item);
  }
  return out;
}

/** 默认重排：查询-块词项覆盖度；可被 config.reranker 替换为 cross-encoder 风格打分。 */
export function defaultRerank(query, text) {
  const q = tokenize(query);
  if (q.length === 0) return 0;
  const t = new Set(tokenize(text));
  let hit = 0;
  for (const term of q) if (t.has(term)) hit += 1;
  return hit / q.length;
}

export function rerankCandidates(candidates, query, options = {}) {
  const { finalTopK = DEFAULTS.finalTopK, reranker } = options;
  assertPositiveInt(finalTopK, 'finalTopK');
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (typeof query !== 'string') throw new TypeError('query must be a string');
  const score = typeof reranker === 'function' ? reranker : defaultRerank;
  const rescored = candidates.map((item) => {
    const s = score(query, item.chunk.text);
    if (typeof s !== 'number' || !Number.isFinite(s)) throw new TypeError('reranker must return a finite number');
    return { ...item, rerankScore: s };
  });
  rescored.sort((a, b) => b.rerankScore - a.rerankScore || a.chunk.chunkId.localeCompare(b.chunk.chunkId));
  return rescored.slice(0, finalTopK);
}

// ---------- 端到端管线 ----------

export function runEvidencePipeline(input, config = {}) {
  const cfg = normalizeConfig(config);
  if (!input || typeof input !== 'object') throw new TypeError('input must be an object');
  const { question, chunks = [], graph = null, seedIds = [], onlineChunks = [] } = input;
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array');
  if (!Array.isArray(onlineChunks)) throw new TypeError('onlineChunks must be an array');

  const facts = graph && seedIds.length > 0
    ? graphRetrieve(graph, seedIds, { maxGraphHops: cfg.maxGraphHops, maxGraphFacts: cfg.maxGraphFacts })
    : [];
  const subQueries = decomposeQuery(question, facts, { maxSubQueries: cfg.maxSubQueries });

  const pool = [...chunks, ...onlineChunks];
  const dense = denseRetrieve(pool, subQueries, { denseTopK: cfg.denseTopK, embedder: cfg.embedder });
  const unique = dedupeCandidates(dense);
  const ranked = rerankCandidates(unique, question, { finalTopK: cfg.finalTopK, reranker: cfg.reranker });

  const citations = ranked.map((item, i) => ({
    ref: `[E${i + 1}]`,
    chunkId: item.chunk.chunkId,
    docId: item.chunk.docId,
    page: item.chunk.page,
    source: item.chunk.source,
    score: Number(item.rerankScore.toFixed(6)),
  }));

  return { question, facts, subQueries, citations, passages: ranked.map((r) => r.chunk) };
}

export function formatEvidenceContext(result, options = {}) {
  const { maxContextChars = DEFAULTS.maxContextChars } = options;
  assertPositiveInt(maxContextChars, 'maxContextChars');
  if (!result || typeof result !== 'object') throw new TypeError('result must be an object');
  const lines = [];
  lines.push('Evidence context (deterministic retrieval; verify before clinical use):');
  if (Array.isArray(result.facts) && result.facts.length > 0) {
    lines.push('Graph hints:');
    for (const f of result.facts) {
      lines.push(`- (hop ${f.hop}) ${f.fromLabel} --${f.relation}--> ${f.toLabel}`);
    }
  }
  if (!Array.isArray(result.citations) || result.citations.length === 0) {
    lines.push('No retrieved passages. Report insufficient evidence rather than inferring.');
  } else {
    lines.push('Cited passages:');
    result.citations.forEach((c, i) => {
      const passage = result.passages[i];
      const meta = [c.docId, c.page === null ? null : `p.${c.page}`, c.source].filter(Boolean).join(' | ');
      lines.push(`${c.ref} (${meta}) ${passage.text}`);
    });
  }
  let text = lines.join('\n');
  if (text.length > maxContextChars) text = `${text.slice(0, maxContextChars)}\n[truncated]`;
  return text;
}

// ---------- DSH 插件装配 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const cfg = normalizeConfig(config);

  // Idempotent lifecycle: a second apply() on the same context must not register a
  // duplicate service or section; runtime checks use the live instance instead.
  const existing = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(PREFIX) : undefined;
  if (existing && typeof existing === 'object' && existing[PLUGIN_MARKER] === true) return existing;

  const state = {
    question: '',
    chunks: [],
    graph: null,
    seedIds: [],
    onlineChunks: [],
    lastResult: null,
  };

  const service = {
    setQuestion(question) {
      if (typeof question !== 'string') throw new TypeError('question must be a string');
      state.question = question;
      state.lastResult = null;
    },
    registerDocuments(docs) {
      if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
      const built = [];
      for (const doc of docs) built.push(...buildChunks(doc, cfg));
      state.chunks = built;
      state.lastResult = null;
      return built.length;
    },
    addOnlineChunks(docs) {
      if (!Array.isArray(docs)) throw new TypeError('docs must be an array');
      const built = [];
      for (const doc of docs) built.push(...buildChunks(doc, cfg));
      state.onlineChunks = built;
      state.lastResult = null;
      return built.length;
    },
    setGraph(graph, seedIds = []) {
      if (graph !== null && (typeof graph !== 'object' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges))) {
        throw new TypeError('graph must be null or {nodes, edges}');
      }
      if (!Array.isArray(seedIds)) throw new TypeError('seedIds must be an array');
      state.graph = graph;
      state.seedIds = seedIds;
      state.lastResult = null;
    },
    retrieve() {
      if (state.question.trim().length === 0) {
        throw new Error('question is not set; call setQuestion first');
      }
      const result = runEvidencePipeline(
        {
          question: state.question,
          chunks: state.chunks,
          graph: state.graph,
          seedIds: state.seedIds,
          onlineChunks: state.onlineChunks,
        },
        cfg,
      );
      state.lastResult = result;
      return result;
    },
    lastResult() {
      return state.lastResult;
    },
    config: { ...cfg },
  };
  Object.defineProperty(service, PLUGIN_MARKER, { value: true, enumerable: false });

  if (typeof ctx.provide === 'function') ctx.provide(PREFIX, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}/evidence`,
      order: 60,
      // Evidence text is verbatim document content: never interpret `{{name}}`.
      interpolate: false,
      text: () => {
        if (state.question.trim().length === 0) return EMPTY_STATE_TEXT;
        try {
          const result = state.lastResult ?? service.retrieve();
          return formatEvidenceContext(result, cfg);
        } catch (error) {
          const message = error && error.message ? error.message : String(error);
          return `Evidence context: retrieval unavailable (${message}); do not fabricate citations.`;
        }
      },
    });
  }

  return service;
}

export default { name, inject, apply };