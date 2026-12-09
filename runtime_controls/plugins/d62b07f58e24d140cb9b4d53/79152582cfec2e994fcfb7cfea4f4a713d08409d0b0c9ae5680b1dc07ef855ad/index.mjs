// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'ed-task-graph-tool-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'edTgtOrchestrator';
const DEFAULT_TOP_K = 5;
const GRAPH_IDS = ['EMKG', 'DCDG', 'HG'];

function fail(msg) {
  throw new Error(`[${PREFIX}] ${msg}`);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function tokenize(text) {
  const norm = normalizeText(text);
  if (norm === '') return [];
  return norm.split(' ').filter((t) => t.length > 0);
}

// Deterministic bag-of-words embedding: hashed token counts into fixed dims.
export function embedText(text, dims = 64) {
  if (typeof text !== 'string') fail('embedText expects a string');
  if (!Number.isInteger(dims) || dims <= 0) fail('dims must be a positive integer');
  const vec = new Array(dims).fill(0);
  for (const tok of tokenize(text)) {
    const h = createHash('sha256').update(tok).digest();
    const idx = h.readUInt32BE(0) % dims;
    vec[idx] += 1;
  }
  return vec;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) fail('cosineSimilarity expects arrays');
  if (a.length !== b.length) fail('vectors must have equal length');
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      fail('vectors must contain finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// RAG retrieval: top-k knowledge blocks by cosine similarity to task name.
export function retrieveKnowledge(taskName, knowledgeBase, k = DEFAULT_TOP_K) {
  assertNonEmptyString(taskName, 'taskName');
  if (!Array.isArray(knowledgeBase)) fail('knowledgeBase must be an array');
  if (!Number.isInteger(k) || k <= 0) fail('k must be a positive integer');
  const q = embedText(taskName);
  const scored = knowledgeBase.map((block, i) => {
    if (!block || typeof block.text !== 'string') fail(`knowledgeBase[${i}] must have a text string`);
    return {
      id: typeof block.id === 'string' && block.id !== '' ? block.id : `kb-${i}`,
      text: block.text,
      score: cosineSimilarity(q, embedText(block.text)),
    };
  });
  scored.sort((x, y) => (y.score - x.score) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return scored.slice(0, k);
}

// Deterministic graph selector: score graph descriptions against task context.
export function selectGraph(taskContext, graphLibrary) {
  assertNonEmptyString(taskContext, 'taskContext');
  if (!Array.isArray(graphLibrary) || graphLibrary.length === 0) fail('graphLibrary must be a non-empty array');
  const q = embedText(taskContext);
  let best = null;
  for (const g of graphLibrary) {
    if (!g || typeof g.id !== 'string' || typeof g.description !== 'string') {
      fail('each graph entry needs id and description strings');
    }
    const score = cosineSimilarity(q, embedText(`${g.id} ${g.description}`));
    if (best === null || score > best.score || (score === best.score && g.id < best.id)) {
      best = { id: g.id, score };
    }
  }
  return best;
}

// Deterministic tool selector: score tool descriptions against task + graph.
export function selectTool(taskContext, graphId, toolLibrary) {
  assertNonEmptyString(taskContext, 'taskContext');
  assertNonEmptyString(graphId, 'graphId');
  if (!Array.isArray(toolLibrary) || toolLibrary.length === 0) fail('toolLibrary must be a non-empty array');
  const q = embedText(`${taskContext} ${graphId}`);
  let best = null;
  for (const t of toolLibrary) {
    if (!t || typeof t.id !== 'string' || typeof t.description !== 'string') {
      fail('each tool entry needs id and description strings');
    }
    const score = cosineSimilarity(q, embedText(`${t.id} ${t.description}`));
    if (best === null || score > best.score || (score === best.score && t.id < best.id)) {
      best = { id: t.id, score };
    }
  }
  return best;
}

function memoryKey(taskName) {
  return normalizeText(taskName);
}

// Build (or reuse) the Task-Graph-Tool execution chain.
//
// The task memory is an explicit seam (`options.memory`), owned by the caller so that
// "memory search first, reuse, otherwise build and store" is observable across calls.
// `apply()` owns one Map per installed plugin instance and passes it on every call; a
// bare call without `memory` gets a fresh per-call Map, i.e. no cross-call reuse.
export function buildExecutionChain(taskName, input, options = {}) {
  assertNonEmptyString(taskName, 'taskName');
  if (input === undefined || input === null) fail('input is required');
  const {
    knowledgeBase = [],
    graphLibrary = [],
    toolLibrary = [],
    memory = new Map(),
    k = DEFAULT_TOP_K,
    graphSelector = selectGraph,
    toolSelector = selectTool,
  } = options;

  const key = memoryKey(taskName);
  if (memory.has(key)) {
    const cached = memory.get(key);
    return { reused: true, chain: cached.chain, retrieved: cached.retrieved };
  }

  const retrieved = retrieveKnowledge(taskName, knowledgeBase, k);
  const taskContext = [taskName, ...retrieved.map((r) => r.text)].join(' ');
  const graph = graphSelector(taskContext, graphLibrary);
  if (!graph || typeof graph.id !== 'string') fail('graphSelector returned no graph');
  const tool = toolSelector(taskContext, graph.id, toolLibrary);
  if (!tool || typeof tool.id !== 'string') fail('toolSelector returned no tool');

  const chain = {
    task: taskName,
    graph: graph.id,
    actions: [
      { toolName: 'dataMapping', input: { task: taskName, payload: input }, output: null },
      { toolName: 'graphRetrieval', input: { graph: graph.id, task: taskName }, output: null },
      { toolName: tool.id, input: { task: taskName, graph: graph.id }, output: null },
    ],
  };
  memory.set(key, { chain, retrieved });
  return { reused: false, chain, retrieved };
}

// Execute the chain sequentially with injected tool implementations.
export async function executeChain(chain, toolImpls) {
  if (!chain || !Array.isArray(chain.actions)) fail('chain with actions array is required');
  if (!toolImpls || typeof toolImpls !== 'object') fail('toolImpls map is required');
  const trace = [];
  let carry = null;
  for (const action of chain.actions) {
    const impl = toolImpls[action.toolName];
    if (typeof impl !== 'function') fail(`missing tool implementation: ${action.toolName}`);
    const output = await impl({ ...action.input, previous: carry });
    carry = output;
    trace.push({ toolName: action.toolName, input: action.input, output });
  }
  return { graph: chain.graph, trace, result: carry };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  const topK = Number.isInteger(config.topK) && config.topK > 0 ? config.topK : DEFAULT_TOP_K;
  const memory = new Map();

  const service = {
    topK,
    buildChain(taskName, input, extra = {}) {
      return buildExecutionChain(taskName, input, { ...extra, memory, k: topK });
    },
    execute(chain, toolImpls) {
      return executeChain(chain, toolImpls);
    },
    memorySize() {
      return memory.size;
    },
    clearMemory() {
      memory.clear();
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}-chain`,
      order: 40,
      text:
        `Task-Graph-Tool orchestration is available via ${PREFIX}Service: ` +
        `buildChain(taskName, input) reuses a memorized chain or retrieves top-${topK} knowledge blocks, ` +
        `selects one of ${GRAPH_IDS.join('/')} and a downstream tool, then execute(chain, toolImpls) runs the actions in order.`,
    });
  }

  return service;
}

export default { name, inject, apply };