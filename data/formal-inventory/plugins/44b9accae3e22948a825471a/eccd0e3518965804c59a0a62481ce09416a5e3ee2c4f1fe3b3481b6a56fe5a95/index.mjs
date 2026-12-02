// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'wsi-agents-verification-log-memory';
export const inject = ['systemPrompt'];

export const AGENT_TYPES = Object.freeze(['logic', 'fact', 'consensus']);
export const DEFAULT_WEIGHTS = Object.freeze({ logic: 1, fact: 1, consensus: 1 });
export const CONTEXT_NAME = 'wsi-agents.verification-log';
export const SERVICE_NAME = 'wsiAgentsVerificationLog';
export const MAX_ENTRIES_PER_SESSION = 500;
export const MAX_TEXT_LENGTH = 2000;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertScore(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  if (value < 0 || value > 1) {
    throw new RangeError(`${label} must be within [0, 1]`);
  }
  return value;
}

function normalizeEvidence(evidence) {
  if (evidence === undefined || evidence === null) return Object.freeze([]);
  if (!Array.isArray(evidence)) {
    throw new TypeError('evidence must be an array of non-negative integers');
  }
  const seen = new Set();
  const out = [];
  for (const item of evidence) {
    if (!Number.isInteger(item) || item < 0) {
      throw new TypeError('evidence entries must be non-negative integers');
    }
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  out.sort((a, b) => a - b);
  return Object.freeze(out);
}

function normalizeNote(note) {
  if (note === undefined || note === null) return '';
  if (typeof note !== 'string') {
    throw new TypeError('note must be a string');
  }
  const trimmed = note.trim();
  if (trimmed.length > MAX_TEXT_LENGTH) {
    throw new RangeError(`note must be at most ${MAX_TEXT_LENGTH} characters`);
  }
  return trimmed;
}

/**
 * 纯函数：校验并规范化一条验证日志记录。
 * 返回冻结的新对象，不修改输入。
 */
export function normalizeLogEntry(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('log entry must be a plain object');
  }
  const responseId = assertNonEmptyString(input.responseId, 'responseId');
  const agentType = assertNonEmptyString(input.agentType, 'agentType');
  if (!AGENT_TYPES.includes(agentType)) {
    throw new RangeError(`agentType must be one of ${AGENT_TYPES.join(', ')}`);
  }
  const score = assertScore(input.score, 'score');
  const evidence = normalizeEvidence(input.evidence);
  const note = normalizeNote(input.note);
  const id = input.id === undefined || input.id === null
    ? randomUUID()
    : assertNonEmptyString(input.id, 'id');
  return Object.freeze({ id, responseId, agentType, score, evidence, note });
}

/**
 * 纯函数：按响应聚合加权总分。
 * 同一响应同一智能体类型出现多次时取算术平均，再按权重加权求和。
 * 缺失的智能体类型按 0 计入（权重仍生效），返回 { responseId, scores, total }。
 */
export function aggregateByResponse(entries, weights = DEFAULT_WEIGHTS) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  if (!isPlainObject(weights)) {
    throw new TypeError('weights must be a plain object');
  }
  const resolvedWeights = {};
  for (const type of AGENT_TYPES) {
    const w = weights[type] === undefined ? DEFAULT_WEIGHTS[type] : weights[type];
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) {
      throw new RangeError(`weight for ${type} must be a non-negative finite number`);
    }
    resolvedWeights[type] = w;
  }

  const buckets = new Map();
  for (const entry of entries) {
    if (!isPlainObject(entry)) {
      throw new TypeError('each entry must be an object');
    }
    const responseId = assertNonEmptyString(entry.responseId, 'responseId');
    const agentType = assertNonEmptyString(entry.agentType, 'agentType');
    if (!AGENT_TYPES.includes(agentType)) {
      throw new RangeError(`agentType must be one of ${AGENT_TYPES.join(', ')}`);
    }
    const score = assertScore(entry.score, 'score');
    if (!buckets.has(responseId)) {
      buckets.set(responseId, { logic: [], fact: [], consensus: [] });
    }
    buckets.get(responseId)[agentType].push(score);
  }

  const results = [];
  for (const [responseId, groups] of buckets) {
    const scores = {};
    let total = 0;
    for (const type of AGENT_TYPES) {
      const values = groups[type];
      const mean = values.length === 0
        ? 0
        : values.reduce((a, b) => a + b, 0) / values.length;
      scores[type] = mean;
      total += mean * resolvedWeights[type];
    }
    results.push(Object.freeze({ responseId, scores: Object.freeze(scores), total }));
  }
  results.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    return a.responseId < b.responseId ? -1 : a.responseId > b.responseId ? 1 : 0;
  });
  return Object.freeze(results);
}

/**
 * 纯函数：把日志渲染为 prompt 文本。空日志返回明确的空状态说明。
 */
export function renderLogText(entries, weights = DEFAULT_WEIGHTS) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  if (entries.length === 0) {
    return 'Verification log: no verification scores recorded for this session yet.';
  }
  const lines = [];
  lines.push('Verification log (structured scores from logic/fact/consensus verifiers):');
  const ordered = [...entries].sort((a, b) => {
    if (a.responseId !== b.responseId) return a.responseId < b.responseId ? -1 : 1;
    const ai = AGENT_TYPES.indexOf(a.agentType);
    const bi = AGENT_TYPES.indexOf(b.agentType);
    if (ai !== bi) return ai - bi;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (const entry of ordered) {
    const evidence = entry.evidence.length === 0 ? '-' : entry.evidence.join(',');
    const note = entry.note.length === 0 ? '' : ` | note: ${entry.note}`;
    lines.push(
      `- response=${entry.responseId} verifier=${entry.agentType} score=${entry.score.toFixed(3)} evidence=[${evidence}]${note}`,
    );
  }
  const aggregates = aggregateByResponse(entries, weights);
  lines.push('Aggregated verification totals (higher is better):');
  for (const agg of aggregates) {
    lines.push(
      `- response=${agg.responseId} logic=${agg.scores.logic.toFixed(3)} fact=${agg.scores.fact.toFixed(3)} consensus=${agg.scores.consensus.toFixed(3)} total=${agg.total.toFixed(3)}`,
    );
  }
  return lines.join('\n');
}

function createStore(weights) {
  const sessions = new Map();

  function bucketFor(sessionId) {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, []);
    }
    return sessions.get(sessionId);
  }

  return {
    append(sessionId, input) {
      assertNonEmptyString(sessionId, 'sessionId');
      const entry = normalizeLogEntry(input);
      const bucket = bucketFor(sessionId);
      if (bucket.length >= MAX_ENTRIES_PER_SESSION) {
        throw new RangeError(`session log exceeds ${MAX_ENTRIES_PER_SESSION} entries`);
      }
      bucket.push(entry);
      return entry;
    },
    list(sessionId, filter = {}) {
      assertNonEmptyString(sessionId, 'sessionId');
      if (!isPlainObject(filter)) {
        throw new TypeError('filter must be a plain object');
      }
      const bucket = sessions.get(sessionId) ?? [];
      return bucket.filter((entry) => {
        if (filter.responseId !== undefined && entry.responseId !== filter.responseId) return false;
        if (filter.agentType !== undefined && entry.agentType !== filter.agentType) return false;
        return true;
      });
    },
    summary(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      return aggregateByResponse(sessions.get(sessionId) ?? [], weights);
    },
    render(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      return renderLogText(sessions.get(sessionId) ?? [], weights);
    },
    clear(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      const existed = sessions.delete(sessionId);
      return existed;
    },
    size(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      return (sessions.get(sessionId) ?? []).length;
    },
  };
}

function resolveSessionId(session) {
  if (session === undefined || session === null) return undefined;
  if (typeof session === 'string') return session;
  if (typeof session === 'object') {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId;
    if (session.header && typeof session.header.id === 'string' && session.header.id.length > 0) {
      return session.header.id;
    }
  }
  return undefined;
}

/**
 * 从真实 prompt 组装上下文解析会话 ID。
 * 宿主 @deepseek-ai/dsh-agent 的 assembleContextFor(agent) 传入
 * { agent, scope: agent, signal }：会话挂在完整 Agent 的 .session 上，
 * 组装上下文本身没有 session 字段。显式传入的 session（旧契约/诊断）仍兼容。
 */
export function resolveAssemblySessionId(assembleContext) {
  if (assembleContext === undefined || assembleContext === null) return undefined;
  if (typeof assembleContext === 'string') return resolveSessionId(assembleContext);
  if (typeof assembleContext !== 'object') return undefined;
  const fromAgent = resolveSessionId(assembleContext.agent && assembleContext.agent.session);
  if (fromAgent !== undefined) return fromAgent;
  const explicit = resolveSessionId(assembleContext.session);
  if (explicit !== undefined) return explicit;
  const fromScope = resolveSessionId(assembleContext.scope && assembleContext.scope.session);
  if (fromScope !== undefined) return fromScope;
  // 诊断路径可能直接传入 Session 本身（带 header 的真实会话对象）。
  if (assembleContext.header && typeof assembleContext.header === 'object') {
    return resolveSessionId(assembleContext);
  }
  return undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be a plain object');
  }
  const weights = {};
  for (const type of AGENT_TYPES) {
    const w = config.weights && config.weights[type] !== undefined
      ? config.weights[type]
      : DEFAULT_WEIGHTS[type];
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0) {
      throw new RangeError(`config.weights.${type} must be a non-negative finite number`);
    }
    weights[type] = w;
  }
  const order = typeof config.order === 'number' && Number.isFinite(config.order)
    ? config.order
    : 40;

  const store = createStore(weights);

  const service = Object.freeze({
    append(session, input) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('append requires a session or session id');
      }
      return store.append(sessionId, input);
    },
    list(session, filter) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('list requires a session or session id');
      }
      return store.list(sessionId, filter);
    },
    summary(session) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('summary requires a session or session id');
      }
      return store.summary(sessionId);
    },
    render(session) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('render requires a session or session id');
      }
      return store.render(sessionId);
    },
    clear(session) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('clear requires a session or session id');
      }
      return store.clear(sessionId);
    },
    size(session) {
      const sessionId = resolveSessionId(session);
      if (sessionId === undefined) {
        throw new TypeError('size requires a session or session id');
      }
      return store.size(sessionId);
    },
    weights: Object.freeze({ ...weights }),
  });

  ctx.provide(SERVICE_NAME, service);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order,
    text: (assembleContext) => {
      const sessionId = resolveAssemblySessionId(assembleContext);
      if (sessionId === undefined) {
        return 'Verification log: no active session bound to this prompt assembly.';
      }
      return store.render(sessionId);
    },
  });

  return service;
}

export default { name, inject, apply };
