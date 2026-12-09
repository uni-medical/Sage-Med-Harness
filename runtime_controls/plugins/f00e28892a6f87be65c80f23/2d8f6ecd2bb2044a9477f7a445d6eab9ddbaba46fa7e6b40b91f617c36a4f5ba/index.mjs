// LOCKED: false
// LOCKED: false
export const name = 'ed-chain-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'edChainMemory';
const DEFAULT_TOP_K = 5;
const DEFAULT_MAX_CHAINS = 256;

/* ---------------- 纯逻辑：文本规范化与向量化 ---------------- */

export function normalizeTaskName(taskName) {
  if (typeof taskName !== 'string') {
    throw new TypeError('taskName must be a string');
  }
  const collapsed = taskName.trim().replace(/\s+/g, ' ').toLowerCase();
  if (collapsed.length === 0) {
    throw new RangeError('taskName must be non-empty');
  }
  return collapsed;
}

/**
 * Deterministic bag-of-words tokenizer: latin letters, digit runs and single
 * CJK characters are separate tokens, so alphanumeric labels such as `2x`,
 * `7d` or `30d` decompose into their letter/digit parts.
 */
export function tokenize(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const lowered = text.toLowerCase();
  const tokens = lowered.match(/[a-z]+|[0-9]+|[\u4e00-\u9fff]/g);
  return tokens === null ? [] : tokens;
}

export function termFrequency(text) {
  const tf = new Map();
  for (const token of tokenize(text)) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

export function l2Norm(vector) {
  if (!(vector instanceof Map)) {
    throw new TypeError('vector must be a Map');
  }
  let sum = 0;
  for (const value of vector.values()) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('vector values must be finite numbers');
    }
    sum += value * value;
  }
  return Math.sqrt(sum);
}

function sameVector(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

export function cosineSimilarity(a, b) {
  if (!(a instanceof Map) || !(b instanceof Map)) {
    throw new TypeError('cosineSimilarity expects two Maps');
  }
  const na = l2Norm(a);
  const nb = l2Norm(b);
  if (na === 0 || nb === 0) return 0;
  // The cosine of identical vectors is exactly 1; returning the closed-form
  // value keeps the ranking contract exact despite floating-point norms.
  if (sameVector(a, b)) return 1;
  let dot = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [key, value] of small) {
    const other = large.get(key);
    if (other !== undefined) dot += value * other;
  }
  const score = dot / (na * nb);
  return Math.max(-1, Math.min(1, score));
}

/* ---------------- 纯逻辑：知识块检索 ---------------- */

export function validateKnowledgeBlocks(blocks) {
  if (!Array.isArray(blocks)) {
    throw new TypeError('knowledgeBlocks must be an array');
  }
  return blocks.map((block, index) => {
    if (block === null || typeof block !== 'object') {
      throw new TypeError(`knowledgeBlocks[${index}] must be an object`);
    }
    const { id, text } = block;
    if (typeof id !== 'string' || id.length === 0) {
      throw new TypeError(`knowledgeBlocks[${index}].id must be a non-empty string`);
    }
    if (typeof text !== 'string') {
      throw new TypeError(`knowledgeBlocks[${index}].text must be a string`);
    }
    return { id, text };
  });
}

export function retrieveTopK(taskName, knowledgeBlocks, k = DEFAULT_TOP_K) {
  if (!Number.isInteger(k) || k < 0) {
    throw new RangeError('k must be a non-negative integer');
  }
  const normalized = normalizeTaskName(taskName);
  const blocks = validateKnowledgeBlocks(knowledgeBlocks);
  const queryVector = termFrequency(normalized);
  const scored = blocks.map((block, index) => ({
    id: block.id,
    text: block.text,
    index,
    score: cosineSimilarity(queryVector, termFrequency(block.text)),
  }));
  scored.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    return x.index - y.index;
  });
  return scored.slice(0, k).map(({ id, text, score }) => ({ id, text, score }));
}

/* ---------------- 纯逻辑：执行链缓存 ---------------- */

export function validateChain(chain) {
  if (chain === null || typeof chain !== 'object') {
    throw new TypeError('chain must be an object');
  }
  const { graph, tool, steps } = chain;
  if (typeof graph !== 'string' || graph.length === 0) {
    throw new TypeError('chain.graph must be a non-empty string');
  }
  if (typeof tool !== 'string' || tool.length === 0) {
    throw new TypeError('chain.tool must be a non-empty string');
  }
  if (!Array.isArray(steps)) {
    throw new TypeError('chain.steps must be an array');
  }
  const normalizedSteps = steps.map((step, index) => {
    if (step === null || typeof step !== 'object') {
      throw new TypeError(`chain.steps[${index}] must be an object`);
    }
    if (typeof step.tool !== 'string' || step.tool.length === 0) {
      throw new TypeError(`chain.steps[${index}].tool must be a non-empty string`);
    }
    return { tool: step.tool, input: step.input ?? null, output: step.output ?? null };
  });
  return { graph, tool, steps: normalizedSteps };
}

export function createChainStore({ maxChains = DEFAULT_MAX_CHAINS } = {}) {
  if (!Number.isInteger(maxChains) || maxChains <= 0) {
    throw new RangeError('maxChains must be a positive integer');
  }
  const entries = new Map();
  return {
    get size() {
      return entries.size;
    },
    has(taskName) {
      return entries.has(normalizeTaskName(taskName));
    },
    get(taskName) {
      const key = normalizeTaskName(taskName);
      const hit = entries.get(key);
      if (hit === undefined) return null;
      // 命中即刷新 LRU 顺序
      entries.delete(key);
      entries.set(key, hit);
      return { taskName: key, chain: hit.chain, storedAt: hit.storedAt, reused: true };
    },
    put(taskName, chain, now = 0) {
      const key = normalizeTaskName(taskName);
      const validated = validateChain(chain);
      if (entries.has(key)) entries.delete(key);
      entries.set(key, { chain: validated, storedAt: now });
      while (entries.size > maxChains) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      return { taskName: key, chain: validated, storedAt: now, reused: false };
    },
    keys() {
      return [...entries.keys()];
    },
  };
}

/* ---------------- 插件装配 ---------------- */

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const topK = config.topK ?? DEFAULT_TOP_K;
  if (!Number.isInteger(topK) || topK < 0) {
    throw new RangeError('config.topK must be a non-negative integer');
  }
  const maxChains = config.maxChains ?? DEFAULT_MAX_CHAINS;
  const knowledgeBlocks = validateKnowledgeBlocks(config.knowledgeBlocks ?? []);
  const store = createChainStore({ maxChains });

  const state = {
    lastTaskName: null,
    lastRetrieved: [],
    lastChain: null,
  };

  const service = {
    topK,
    knowledgeBlockCount: knowledgeBlocks.length,
    rememberChain(taskName, chain, now = Date.now()) {
      const record = store.put(taskName, chain, now);
      state.lastTaskName = record.taskName;
      state.lastChain = record.chain;
      return record;
    },
    recallChain(taskName) {
      const record = store.get(taskName);
      if (record !== null) {
        state.lastTaskName = record.taskName;
        state.lastChain = record.chain;
      }
      return record;
    },
    retrieve(taskName) {
      const hits = retrieveTopK(taskName, knowledgeBlocks, topK);
      state.lastTaskName = normalizeTaskName(taskName);
      state.lastRetrieved = hits;
      return hits;
    },
    snapshot() {
      return {
        lastTaskName: state.lastTaskName,
        lastRetrieved: state.lastRetrieved.map((hit) => ({ ...hit })),
        lastChain: state.lastChain === null ? null : JSON.parse(JSON.stringify(state.lastChain)),
        chainCount: store.size,
      };
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  const renderContext = () => {
    const lines = [];
    lines.push('ED chain memory (deterministic, no model call):');
    if (state.lastTaskName === null) {
      lines.push('- no task observed yet');
    } else {
      lines.push(`- task: ${state.lastTaskName}`);
      if (state.lastChain !== null) {
        lines.push(`- cached chain: graph=${state.lastChain.graph} tool=${state.lastChain.tool} steps=${state.lastChain.steps.length}`);
      } else {
        lines.push('- cached chain: none');
      }
      if (state.lastRetrieved.length === 0) {
        lines.push('- retrieved knowledge: none');
      } else {
        lines.push(`- retrieved knowledge (top ${state.lastRetrieved.length}):`);
        for (const hit of state.lastRetrieved) {
          lines.push(`  * [${hit.id}] score=${hit.score.toFixed(4)} ${hit.text}`);
        }
      }
    }
    return lines.join('\n');
  };

  ctx.systemPrompt.context({
    name: `${PREFIX}:taskContext`,
    order: 40,
    // 逐次 assemble 时重新求值，记忆更新立即反映到真实系统提示中。
    text: () => renderContext(),
    // 检索文本与执行链原样注入，不做提示变量插值。
    interpolate: false,
  });

  return service;
}

export default { name, inject, apply };