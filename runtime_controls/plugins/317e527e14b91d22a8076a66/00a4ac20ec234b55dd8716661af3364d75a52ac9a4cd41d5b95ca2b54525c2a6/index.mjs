// LOCKED: false
// LOCKED: false
export const name = 'march-retrieval-context';
export const inject = ['systemPrompt'];

const PREFIX = 'marchRetrievalContext';
const DEFAULT_TOP_K = 3;
const DEFAULT_MAX_EVIDENCE_CHARS = 1200;

/* ---------------- 纯逻辑：分词与相似度 ---------------- */

export function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

export function termFrequency(tokens) {
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  return tf;
}

export function cosineSimilarity(aTokens, bTokens) {
  const a = termFrequency(aTokens);
  const b = termFrequency(bTokens);
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  for (const [term, count] of a) {
    const other = b.get(term);
    if (other) dot += count * other;
  }
  let na = 0;
  for (const c of a.values()) na += c * c;
  let nb = 0;
  for (const c of b.values()) nb += c * c;
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 从知识库中检索 top-k 相似案例。
 * @param {string} query 查询文本（如初始报告或影像描述）
 * @param {Array<{id?:string,text:string}>} corpus 知识库条目
 * @param {{topK?:number, minScore?:number}} [options]
 * @returns {Array<{id:string,text:string,score:number}>}
 */
export function retrieveTopK(query, corpus, options = {}) {
  const topK = Number.isInteger(options.topK) && options.topK > 0 ? options.topK : DEFAULT_TOP_K;
  const minScore = typeof options.minScore === 'number' ? options.minScore : 0;
  if (typeof query !== 'string') throw new TypeError('query must be a string');
  if (!Array.isArray(corpus)) throw new TypeError('corpus must be an array');
  const qTokens = tokenize(query);
  const scored = [];
  for (let i = 0; i < corpus.length; i += 1) {
    const item = corpus[i];
    if (!item || typeof item.text !== 'string') continue;
    const score = cosineSimilarity(qTokens, tokenize(item.text));
    if (score <= 0 || score < minScore) continue;
    scored.push({ id: typeof item.id === 'string' ? item.id : `case-${i}`, text: item.text, score });
  }
  scored.sort((x, y) => (y.score - x.score) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return scored.slice(0, topK);
}

/**
 * 将检索结果拼接为结构化证据块 R。
 */
export function formatEvidenceBlock(cases, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars
    : DEFAULT_MAX_EVIDENCE_CHARS;
  if (!Array.isArray(cases)) throw new TypeError('cases must be an array');
  if (cases.length === 0) return '';
  const lines = ['[RETRIEVED EVIDENCE]'];
  let used = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    const text = typeof c.text === 'string' ? c.text.trim() : '';
    if (!text) continue;
    const score = typeof c.score === 'number' ? c.score.toFixed(3) : 'n/a';
    const header = `#${i + 1} (id=${c.id ?? 'unknown'}, score=${score})`;
    const remaining = maxChars - used;
    if (remaining <= header.length + 1) break;
    const body = text.length > remaining - header.length - 1
      ? `${text.slice(0, Math.max(0, remaining - header.length - 4))}...`
      : text;
    lines.push(header);
    lines.push(body);
    used += header.length + body.length + 2;
  }
  lines.push('[/RETRIEVED EVIDENCE]');
  return lines.join('\n');
}

/**
 * 构造多轮讨论上下文：当前共识 T(t) 与该 agent 上一轮报告 Ti'。
 */
export function formatRoundContext({ consensus, previousReport, round }) {
  const parts = [];
  if (Number.isInteger(round) && round >= 0) parts.push(`[ROUND ${round}]`);
  if (typeof consensus === 'string' && consensus.trim()) {
    parts.push('[CURRENT CONSENSUS T(t)]');
    parts.push(consensus.trim());
    parts.push('[/CURRENT CONSENSUS T(t)]');
  }
  if (typeof previousReport === 'string' && previousReport.trim()) {
    parts.push("[YOUR PREVIOUS REPORT Ti']");
    parts.push(previousReport.trim());
    parts.push("[/YOUR PREVIOUS REPORT Ti']");
  }
  return parts.join('\n');
}

/**
 * 校验并规范化证据库语料。config.corpus、setCorpus(cases)、setQuery(..., cases)
 * 共用同一规则，保证运行时注入的语料与配置语料等价。
 */
export function normalizeCorpus(cases, label = 'corpus') {
  if (!Array.isArray(cases)) throw new TypeError(`${label} must be an array`);
  return cases.map((item, i) => {
    if (!item || typeof item.text !== 'string') {
      throw new TypeError(`${label}[${i}].text must be a string`);
    }
    return { id: typeof item.id === 'string' ? item.id : `case-${i}`, text: item.text };
  });
}

/**
 * 校验并规范化配置。
 */
export function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('config must be an object');
  }
  const topK = config.topK === undefined ? DEFAULT_TOP_K : config.topK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 50) {
    throw new RangeError('config.topK must be an integer in [1, 50]');
  }
  const maxEvidenceChars = config.maxEvidenceChars === undefined
    ? DEFAULT_MAX_EVIDENCE_CHARS
    : config.maxEvidenceChars;
  if (!Number.isInteger(maxEvidenceChars) || maxEvidenceChars < 64) {
    throw new RangeError('config.maxEvidenceChars must be an integer >= 64');
  }
  const corpus = config.corpus === undefined ? [] : config.corpus;
  const normalizedCorpus = normalizeCorpus(corpus, 'config.corpus');
  return { topK, maxEvidenceChars, corpus: normalizedCorpus };
}

/* ---------------- 会话状态 ---------------- */

function createSessionState() {
  return {
    query: '',
    evidence: '',
    consensus: '',
    previousReport: '',
    round: 0,
    retrievedIds: [],
  };
}

/**
 * 会话键：只接受真实会话 id。无法解析时返回 null（绝不回退到共享的 'default' 桶）。
 */
export function sessionKey(session) {
  if (!session || (typeof session !== 'object' && typeof session !== 'function')) return null;
  const id = session.id ?? session.sessionId ?? session.header?.id;
  return typeof id === 'string' && id ? id : null;
}

/**
 * 从 systemPrompt.assemble 的 AssembleContext 解析会话键。
 *
 * 原生 agent-loop 传入的是 assembleContextFor(agent, signal) => {agent, scope: agent, signal}，
 * 不再传 session；因此按 agent.session 优先、scope.session 次之解析，session/ctx.session
 * 仅用于直接调用方兼容。
 */
export function resolveSessionKey(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  const candidates = [
    assembleContext.agent?.session,
    assembleContext.scope?.session,
    assembleContext.session,
    assembleContext.ctx?.session,
  ];
  for (const candidate of candidates) {
    const key = sessionKey(candidate);
    if (key) return key;
  }
  return null;
}

/* ---------------- 插件入口 ---------------- */

const installed = new WeakMap();

function existingService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(PREFIX);
      if (found && typeof found.setQuery === 'function') return found;
    }
  } catch {
    // 宿主没有 reflect 或服务未注册：继续正常注册流程。
  }
  return null;
}

export function apply(ctx, config = {}) {
  // 先校验配置，非法配置即使重复 apply 也必须抛错。
  const cfg = normalizeConfig(config);

  // 幂等：同一真实 ctx 上重复 apply 复用已注册实例，避免重复注册服务/同名 context。
  const cached = installed.get(ctx) ?? existingService(ctx);
  if (cached) {
    installed.set(ctx, cached);
    return cached;
  }

  const states = new Map();
  // 证据库语料：配置只是初始值，已安装条目没有 config，因此运行时入口
  // setCorpus(cases) 与 setQuery(session, query, cases) 必须可用。
  let corpus = cfg.corpus;

  const requireKey = (session, method) => {
    const key = sessionKey(session);
    if (!key) throw new TypeError(`${method} requires a session with a stable id`);
    return key;
  };

  const getState = (key) => {
    let s = states.get(key);
    if (!s) {
      s = createSessionState();
      states.set(key, s);
    }
    return s;
  };

  const service = {
    /**
     * 替换运行时证据库语料（已安装条目没有 config，这是主要的语料入口）。
     * 规则与 config.corpus 相同，默认 top-k 仍为 3。
     */
    setCorpus(cases) {
      corpus = normalizeCorpus(cases, 'setCorpus cases');
      return { size: corpus.length };
    },
    /**
     * 设置检索查询并立即执行检索，结果进入下一次 assemble 的上下文。
     * 第三参 cases 可选：显式传入语料（等价于先 setCorpus 再检索）。
     */
    setQuery(session, query, cases) {
      if (typeof query !== 'string') throw new TypeError('query must be a string');
      const key = requireKey(session, 'setQuery');
      if (cases !== undefined) corpus = normalizeCorpus(cases, 'setQuery cases');
      const s = getState(key);
      s.query = query;
      const hits = retrieveTopK(query, corpus, { topK: cfg.topK });
      s.retrievedIds = hits.map((h) => h.id);
      s.evidence = formatEvidenceBlock(hits, { maxChars: cfg.maxEvidenceChars });
      return { retrievedIds: s.retrievedIds.slice(), evidence: s.evidence };
    },
    /**
     * 设置多轮讨论状态。
     */
    setRound(session, { consensus, previousReport, round } = {}) {
      const key = requireKey(session, 'setRound');
      // 先全部校验，再写入，避免非法输入留下半更新状态。
      if (consensus !== undefined && typeof consensus !== 'string') {
        throw new TypeError('consensus must be a string');
      }
      if (previousReport !== undefined && typeof previousReport !== 'string') {
        throw new TypeError('previousReport must be a string');
      }
      if (round !== undefined && (!Number.isInteger(round) || round < 0)) {
        throw new RangeError('round must be a non-negative integer');
      }
      const s = getState(key);
      if (consensus !== undefined) s.consensus = consensus;
      if (previousReport !== undefined) s.previousReport = previousReport;
      if (round !== undefined) s.round = round;
      return { round: s.round };
    },
    /**
     * 读取当前会话状态快照（只读副本）。
     */
    snapshot(session) {
      const key = requireKey(session, 'snapshot');
      const s = getState(key);
      return {
        query: s.query,
        evidence: s.evidence,
        consensus: s.consensus,
        previousReport: s.previousReport,
        round: s.round,
        retrievedIds: s.retrievedIds.slice(),
      };
    },
    /**
     * 清空本会话状态；其他会话不受影响。
     */
    reset(session) {
      const key = requireKey(session, 'reset');
      states.set(key, createSessionState());
    },
  };

  ctx.provide(`${PREFIX}`, service);

  ctx.systemPrompt.context({
    name: `${PREFIX}.evidence`,
    order: 40,
    text: (assembleContext) => {
      const key = resolveSessionKey(assembleContext);
      if (!key) return '';
      const s = states.get(key);
      return s?.evidence || '';
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.round`,
    order: 41,
    text: (assembleContext) => {
      const key = resolveSessionKey(assembleContext);
      if (!key) return '';
      const s = states.get(key);
      if (!s || (!s.consensus && !s.previousReport)) return '';
      return formatRoundContext({
        consensus: s.consensus,
        previousReport: s.previousReport,
        round: s.round,
      });
    },
  });

  installed.set(ctx, service);
  return service;
}

export default { name, inject, apply };