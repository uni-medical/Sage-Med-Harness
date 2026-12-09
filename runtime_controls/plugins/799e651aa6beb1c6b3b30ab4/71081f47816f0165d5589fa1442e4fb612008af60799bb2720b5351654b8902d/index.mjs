// LOCKED: false
// LOCKED: false
export const name = 'mira-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'miraContextMemory';
const SERVICE_KEY = `${PREFIX}Service`;
const SECTION_PREFIX = `${PREFIX}.`;
const UNKNOWN_ANSWER = '我不知道。';
const POSTERIOR_KEYS = ['diagnosis', 'finalDiagnosis', 'treatment', 'plan', 'outcome', 'disposition', 'impression'];

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function tokenize(text) {
  const normalized = normalizeText(text).toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu);
  return tokens ? tokens : [];
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || normalizeText(value) === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * 会话历史：按顺序保存工具结果与对话消息，生成确定性上下文块。
 */
export function createSessionHistory(options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 200;
  const entries = [];
  let seq = 0;

  function push(kind, payload) {
    assertNonEmptyString(kind, 'kind');
    if (payload === undefined || payload === null) {
      throw new TypeError('payload is required');
    }
    seq += 1;
    const entry = { seq, kind, payload };
    entries.push(entry);
    while (entries.length > maxEntries) entries.shift();
    return entry;
  }

  return {
    appendToolResult(toolName, result) {
      assertNonEmptyString(toolName, 'toolName');
      // 工具结果必须真实存在：null/undefined 不能变成一条“空观察”进入后续轮次。
      if (result === undefined || result === null) {
        throw new TypeError('tool result is required');
      }
      return push('tool', { toolName, result });
    },
    appendMessage(role, text) {
      assertNonEmptyString(role, 'role');
      assertNonEmptyString(text, 'text');
      return push('message', { role, text: normalizeText(text) });
    },
    size() {
      return entries.length;
    },
    list() {
      return entries.map((e) => ({ ...e }));
    },
    assembleContext() {
      if (entries.length === 0) return '';
      return entries
        .map((e) => {
          if (e.kind === 'tool') {
            const body = typeof e.payload.result === 'string' ? e.payload.result : JSON.stringify(e.payload.result);
            return `[${e.seq}] tool:${e.payload.toolName} ${body}`;
          }
          return `[${e.seq}] ${e.payload.role}: ${e.payload.text}`;
        })
        .join('\n');
    },
  };
}

/**
 * 子 agent 知识边界：仅允许使用注入的 HPI 文本，屏蔽后验字段。
 */
export function createBoundedKnowledge(historyText, options = {}) {
  assertNonEmptyString(historyText, 'historyText');
  const unknownAnswer = typeof options.unknownAnswer === 'string' && options.unknownAnswer !== '' ? options.unknownAnswer : UNKNOWN_ANSWER;
  const facts = new Map();
  const lines = historyText.split(/[\n;]+/);
  for (const line of lines) {
    const trimmed = normalizeText(line);
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim().toLowerCase();
    const value = trimmed.slice(idx + 1).trim();
    if (!key || !value) continue;
    if (POSTERIOR_KEYS.includes(key)) continue;
    facts.set(key, value);
  }

  return {
    knownKeys() {
      return [...facts.keys()].sort();
    },
    answer(question) {
      assertNonEmptyString(question, 'question');
      const q = normalizeText(question).toLowerCase();
      const matched = [];
      for (const [key, value] of facts) {
        if (q.includes(key)) matched.push({ key, value });
      }
      if (matched.length === 0) return { answer: unknownAnswer, grounded: false, matchedKeys: [] };
      matched.sort((a, b) => a.key.localeCompare(b.key));
      return {
        answer: matched.map((m) => m.value).join(' '),
        grounded: true,
        matchedKeys: matched.map((m) => m.key),
      };
    },
  };
}

/**
 * 确定性词项倒排索引，用于枚举型知识检索（替代嵌入向量检索）。
 */
export function buildLexicalIndex(documents) {
  if (!Array.isArray(documents)) throw new TypeError('documents must be an array');
  const docs = [];
  const postings = new Map();
  documents.forEach((doc, i) => {
    if (!doc || typeof doc !== 'object') throw new TypeError('document must be an object');
    assertNonEmptyString(doc.id, 'document.id');
    assertNonEmptyString(doc.text, 'document.text');
    const tokens = tokenize(doc.text);
    const unique = [...new Set(tokens)];
    docs.push({ id: doc.id, text: normalizeText(doc.text), tokens: unique });
    for (const token of unique) {
      if (!postings.has(token)) postings.set(token, new Set());
      postings.get(token).add(i);
    }
  });

  return {
    size() {
      return docs.length;
    },
    search(query, options = {}) {
      assertNonEmptyString(query, 'query');
      const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5;
      const queryTokens = [...new Set(tokenize(query))];
      if (queryTokens.length === 0) return [];
      const scores = new Map();
      for (const token of queryTokens) {
        const hits = postings.get(token);
        if (!hits) continue;
        for (const idx of hits) {
          scores.set(idx, (scores.get(idx) || 0) + 1);
        }
      }
      const results = [...scores.entries()]
        .map(([idx, score]) => ({ id: docs[idx].id, text: docs[idx].text, score, coverage: score / queryTokens.length }))
        .sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
      return results.slice(0, limit);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const history = createSessionHistory({ maxEntries: config.maxEntries });
  const state = { lastContext: '', toolCount: 0 };

  const service = {
    appendToolResult(toolName, result) {
      const entry = history.appendToolResult(toolName, result);
      state.toolCount += 1;
      state.lastContext = history.assembleContext();
      return entry;
    },
    appendMessage(role, text) {
      const entry = history.appendMessage(role, text);
      state.lastContext = history.assembleContext();
      return entry;
    },
    assembleContext() {
      return history.assembleContext();
    },
    stats() {
      return { entries: history.size(), toolCount: state.toolCount };
    },
    // 知识边界与枚举检索必须是已装配服务的运行时入口，而不能只是模块导出：
    // 否则在已运行 Profile 中这两项声明机制根本不可达。
    boundedKnowledge(historyText, options) {
      return createBoundedKnowledge(historyText, options);
    },
    createBoundedKnowledge(historyText, options) {
      return createBoundedKnowledge(historyText, options);
    },
    knowledge(historyText, options) {
      return createBoundedKnowledge(historyText, options);
    },
    buildLexicalIndex(documents) {
      return buildLexicalIndex(documents);
    },
    lexicalIndex(documents) {
      return buildLexicalIndex(documents);
    },
    searchIndex(documents) {
      return buildLexicalIndex(documents);
    },
    procedureSearch(documents) {
      return buildLexicalIndex(documents);
    },
  };

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${SECTION_PREFIX}session`,
      order: 40,
      text: () => {
        const stats = service.stats();
        return `会话上下文条目数: ${stats.entries}; 工具结果数: ${stats.toolCount}`;
      },
    });
    ctx.systemPrompt.context({
      name: `${SECTION_PREFIX}history`,
      order: 41,
      text: () => service.assembleContext(),
    });
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  return service;
}