// LOCKED: false
// LOCKED: false

export const name = 'bioresearcher-eval-feedback';
export const inject = [];

const PREFIX = 'bioresearcherEvalFeedback';
const MAX_EVENTS_PER_SESSION = 5000;
const MAX_ERRORS_PER_SESSION = 50;
const MAX_SESSIONS = 200;

// ---------- 纯逻辑：协议质量五维指标 ----------
// 完整性：sum(existingSteps) / sum(necessarySteps)，necessarySteps 必须 >= existingSteps
export function completenessScore(sections) {
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new TypeError('sections must be a non-empty array');
  }
  let existing = 0;
  let necessary = 0;
  for (const s of sections) {
    if (!s || typeof s !== 'object') throw new TypeError('section must be an object');
    const e = s.existingSteps;
    const n = s.necessarySteps;
    if (!Number.isInteger(e) || e < 0) throw new TypeError('existingSteps must be a non-negative integer');
    if (!Number.isInteger(n) || n < 0) throw new TypeError('necessarySteps must be a non-negative integer');
    if (n < e) throw new RangeError('necessarySteps must be >= existingSteps');
    existing += e;
    necessary += n;
  }
  if (necessary === 0) return 1;
  return existing / necessary;
}

// 正确性：BP * correctSteps / totalSteps，BP 下限 0.5，L 为参考平均句数
export function brevityPenalty(avgSentencesPerStep, referenceLength = 4.42) {
  if (typeof avgSentencesPerStep !== 'number' || !Number.isFinite(avgSentencesPerStep) || avgSentencesPerStep < 0) {
    throw new TypeError('avgSentencesPerStep must be a non-negative finite number');
  }
  if (typeof referenceLength !== 'number' || !Number.isFinite(referenceLength) || referenceLength <= 0) {
    throw new TypeError('referenceLength must be a positive finite number');
  }
  if (avgSentencesPerStep > referenceLength) return 1;
  const raw = Math.exp(1 - referenceLength / Math.max(avgSentencesPerStep, 1e-9));
  return Math.max(raw, 0.5);
}

export function correctnessScore({ correctSteps, totalSteps, avgSentencesPerStep, referenceLength = 4.42 }) {
  if (!Number.isInteger(totalSteps) || totalSteps < 0) throw new TypeError('totalSteps must be a non-negative integer');
  if (!Number.isInteger(correctSteps) || correctSteps < 0) throw new TypeError('correctSteps must be a non-negative integer');
  if (correctSteps > totalSteps) throw new RangeError('correctSteps must be <= totalSteps');
  if (totalSteps === 0) return 1;
  const bp = brevityPenalty(avgSentencesPerStep, referenceLength);
  return bp * (correctSteps / totalSteps);
}

// 逻辑合理性：合理步骤占比
export function logicalSoundnessScore({ reasonableSteps, totalSteps }) {
  if (!Number.isInteger(totalSteps) || totalSteps < 0) throw new TypeError('totalSteps must be a non-negative integer');
  if (!Number.isInteger(reasonableSteps) || reasonableSteps < 0) throw new TypeError('reasonableSteps must be a non-negative integer');
  if (reasonableSteps > totalSteps) throw new RangeError('reasonableSteps must be <= totalSteps');
  if (totalSteps === 0) return 1;
  return reasonableSteps / totalSteps;
}

// 直接评分维度（细节度、结构合理性）需在 [0,1]
export function boundedScore(value, label = 'score') {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label} must be a finite number`);
  if (value < 0 || value > 1) throw new RangeError(`${label} must be within [0,1]`);
  return value;
}

export function protocolOverallScore(parts) {
  if (!parts || typeof parts !== 'object') throw new TypeError('parts must be an object');
  const c = boundedScore(parts.completeness, 'completeness');
  const d = boundedScore(parts.detail, 'detail');
  const k = boundedScore(parts.correctness, 'correctness');
  const l = boundedScore(parts.logicalSoundness, 'logicalSoundness');
  const s = boundedScore(parts.structure, 'structure');
  return c + d + k + l + s;
}

// ---------- 纯逻辑：代码执行错误分级 ----------
const ERROR_LEVEL_RULES = [
  { level: 1, patterns: [/file not found/i, /no such file/i, /cannot open/i, /could not find function/i, /there is no package/i, /network/i, /timeout/i, /could not resolve host/i] },
  { level: 2, patterns: [/syntax error/i, /unexpected symbol/i, /unexpected '\}'/i, /unexpected end of input/i, /object '.*' not found/i, /could not find function/i, /non-numeric argument/i, /invalid type/i] },
  { level: 3, patterns: [/subscript out of bounds/i, /invalid index/i, /cannot allocate vector/i, /out of memory/i, /argument .* matched by multiple/i, /unused argument/i] },
  { level: 4, patterns: [/algorithm/i, /logic error/i, /missing key/i, /not implemented/i] }
];

export function classifyExecutionError(message) {
  if (message === null || message === undefined) return 0;
  if (typeof message !== 'string') throw new TypeError('message must be a string or null');
  const text = message.trim();
  if (text.length === 0) return 0;
  for (const rule of ERROR_LEVEL_RULES) {
    for (const p of rule.patterns) {
      if (p.test(text)) return rule.level;
    }
  }
  return 2;
}

export function executionSuccessRate(results) {
  if (!Array.isArray(results) || results.length === 0) throw new TypeError('results must be a non-empty array');
  let ok = 0;
  for (const r of results) {
    if (!r || typeof r !== 'object') throw new TypeError('result must be an object');
    if (typeof r.success !== 'boolean') throw new TypeError('result.success must be boolean');
    if (r.success) ok += 1;
  }
  return ok / results.length;
}

export function errorLevelDistribution(results) {
  if (!Array.isArray(results)) throw new TypeError('results must be an array');
  const dist = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const r of results) {
    if (!r || typeof r !== 'object') throw new TypeError('result must be an object');
    const lvl = r.success ? 0 : classifyExecutionError(r.error ?? null);
    dist[lvl] += 1;
  }
  return dist;
}

// ---------- 纯逻辑：审稿循环决策 ----------
// 依据评分与阈值决定 accept / revise / exhaust
export function reviewerDecision({ score, threshold = 4, round = 0, maxRounds = 6 }) {
  if (typeof score !== 'number' || !Number.isFinite(score)) throw new TypeError('score must be a finite number');
  if (score < 1 || score > 5) throw new RangeError('score must be within [1,5]');
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) throw new TypeError('threshold must be a finite number');
  if (threshold < 1 || threshold > 5) throw new RangeError('threshold must be within [1,5]');
  if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new TypeError('maxRounds must be a non-negative integer');
  if (score >= threshold) return 'accept';
  if (round >= maxRounds) return 'exhaust';
  return 'revise';
}

// ---------- 运行时：事件采集与反馈服务 ----------
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 稳定序列化，保证同名工具的等价 arguments 得到同一签名，不同参数得到不同签名。 */
function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function canonicalToolArguments(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return '';
    try {
      return canonicalJson(JSON.parse(trimmed));
    } catch {
      return trimmed;
    }
  }
  if (raw === undefined) return '';
  if (typeof raw === 'object') {
    try {
      return canonicalJson(raw);
    } catch {
      return String(raw);
    }
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return String(raw);
  }
}

/** 真实 tool/call 的参数位于 data.arguments（原始 JSON 字符串）；兼容旧形状。 */
function toolArgumentsOf(data, event) {
  for (const candidate of [data?.arguments, data?.args, data?.input, event?.arguments, event?.args, event?.input]) {
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function toolNameOf(data, event) {
  for (const candidate of [data?.name, data?.toolName, event?.name, event?.toolName]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return '';
}

function finiteTokenCount(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    const n = Number(value);
    return n >= 0 ? n : null;
  }
  return null;
}

/** 真实 assistant/message 的 usage 在 data.usage；兼容 message.usage 与旧位置。 */
function usageOf(data, event) {
  for (const candidate of [data?.usage, event?.usage, data?.message?.usage, event?.data?.usage]) {
    if (isObject(candidate)) return candidate;
  }
  return null;
}

function accumulateUsage(record, usage) {
  if (!isObject(usage)) return;
  const input = finiteTokenCount(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens);
  const output = finiteTokenCount(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens);
  const total = finiteTokenCount(usage.totalTokens ?? usage.total_tokens);
  if (input !== null) record.inputTokens += input;
  if (output !== null) record.outputTokens += output;
  // 事件给出权威 total 时使用 total；否则按本事件已上报的 input+output 累加。
  if (total !== null) record.totalTokens += total;
  else record.totalTokens += (input ?? 0) + (output ?? 0);
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        if (block.length > 0) parts.push(block);
      } else if (isObject(block)) {
        if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text);
        else if (typeof block.content === 'string' && block.content.length > 0) parts.push(block.content);
      }
    }
    return parts.join('\n');
  }
  if (isObject(content)) {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
  }
  return '';
}

/** 真实 tool/result 的模型可见正文在 data.message.content；失败原因可能同时在 data.error。 */
function toolResultText(data, event) {
  const parts = [];
  const message = data?.message;
  if (isObject(message)) {
    parts.push(textOfContent(message.content));
    if (typeof message.text === 'string') parts.push(message.text);
  }
  parts.push(textOfContent(data?.content));
  if (typeof data?.text === 'string') parts.push(data.text);
  if (isObject(data?.error)) {
    if (typeof data.error.reason === 'string') parts.push(data.error.reason);
    if (typeof data.error.message === 'string') parts.push(data.error.message);
  }
  if (typeof event?.error?.reason === 'string') parts.push(event.error.reason);
  if (typeof event?.error?.message === 'string') parts.push(event.error.message);
  return parts.filter((part) => typeof part === 'string' && part.trim().length > 0).join('\n');
}

/** bash 以非零退出码结束时不置 isError，只在正文追加 [exit code: N]。 */
function nonzeroExitCode(text) {
  const match = /\bexit code:\s*([1-9]\d*)\b/i.exec(text);
  return match ? Number(match[1]) : null;
}

function failureLevel(message) {
  const level = classifyExecutionError(message);
  return level >= 1 && level <= 4 ? level : 2;
}

function createSessionRecord(sessionId) {
  const now = Date.now();
  return {
    sessionId,
    createdAt: now,
    updatedAt: now,
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    repeatedToolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    errors: [],
    toolSignatures: new Map(),
    eventsSeen: 0
  };
}

function getRecord(sessions, sessionId) {
  let record = sessions.get(sessionId);
  if (!record) {
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    record = createSessionRecord(sessionId);
    sessions.set(sessionId, record);
  }
  return record;
}

function recordFailure(record, message, source) {
  const text = typeof message === 'string' && message.trim().length > 0 ? message.trim() : 'tool invocation failed';
  record.toolFailures += 1;
  if (record.errors.length < MAX_ERRORS_PER_SESSION) {
    record.errors.push({
      type: 'tool-failure',
      source,
      message: text.length > 1000 ? `${text.slice(0, 1000)}…` : text,
      level: failureLevel(text)
    });
  }
}

function recordEvent(record, event) {
  if (!isObject(event)) return;
  if (record.eventsSeen >= MAX_EVENTS_PER_SESSION) return;
  record.eventsSeen += 1;
  record.updatedAt = Date.now();

  const type = typeof event.type === 'string' ? event.type : '';
  const data = isObject(event.data) ? event.data : {};

  accumulateUsage(record, usageOf(data, event));

  switch (type) {
    case 'turn/start':
      record.turns += 1;
      break;
    case 'step/start':
      record.steps += 1;
      break;
    case 'tool/call': {
      record.toolCalls += 1;
      const signature = `${toolNameOf(data, event)}::${canonicalToolArguments(toolArgumentsOf(data, event))}`;
      const seen = record.toolSignatures.get(signature) ?? 0;
      if (seen > 0) record.repeatedToolCalls += 1;
      record.toolSignatures.set(signature, seen + 1);
      break;
    }
    case 'tool/result': {
      // 真实失败：message.isError=true；bash 非零退出：isError=false 但正文含 [exit code: N]。
      const isError = data?.message?.isError === true || event.isError === true;
      const text = toolResultText(data, event);
      const exitCode = nonzeroExitCode(text);
      if (isError || exitCode !== null) {
        recordFailure(record, text || (exitCode !== null ? `command exited with code ${exitCode}` : 'tool invocation failed'), 'tool/result');
      }
      break;
    }
    case 'tool/error':
    case 'tool/failure':
    case 'tool/exception': {
      const text = toolResultText(data, event) || (typeof data?.message === 'string' ? data.message : '');
      recordFailure(record, text, type);
      break;
    }
    default:
      break;
  }
}

function suggestionsFor(record) {
  const suggestions = [];
  if (record.repeatedToolCalls > 0) {
    suggestions.push({
      code: 'repeated-tool-calls',
      message: `检测到 ${record.repeatedToolCalls} 次重复工具调用（工具名与参数相同），建议合并或复用结果。`
    });
  }
  if (record.toolFailures > 0) {
    suggestions.push({
      code: 'tool-failures',
      message: `检测到 ${record.toolFailures} 次工具执行失败，建议检查命令、路径与运行环境后重试。`
    });
  }
  return suggestions;
}

function summarize(record) {
  return {
    sessionId: record.sessionId,
    turns: record.turns,
    steps: record.steps,
    toolCalls: record.toolCalls,
    toolFailures: record.toolFailures,
    repeatedToolCalls: record.repeatedToolCalls,
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    totalTokens: record.totalTokens,
    elapsedMs: Math.max(0, record.updatedAt - record.createdAt),
    errors: record.errors.map((error) => ({ ...error })),
    suggestions: suggestionsFor(record)
  };
}

function sessionIdOf(session) {
  if (!session || typeof session !== 'object') return null;
  const id = session.id ?? session.sessionId ?? session.header?.id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function apply(ctx, config = {}) {
  const serviceName = `${PREFIX}.service`;
  const threshold = config.threshold ?? config.reviewThreshold ?? 4;
  const maxRounds = config.maxRounds ?? 6;
  // 校验配置，避免服务暴露不可用的决策阈值。
  reviewerDecision({ score: 1, threshold, round: 0, maxRounds });
  const sessions = new Map();

  const service = {
    name: serviceName,
    threshold,
    maxRounds,
    record(sessionId, event) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
      recordEvent(getRecord(sessions, sessionId), event);
    },
    report(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
      const record = sessions.get(sessionId);
      if (!record) return null;
      return summarize(record);
    },
    reports() {
      return Array.from(sessions.values()).map(summarize);
    },
    decide({ score, round = 0 }) {
      return reviewerDecision({ score, threshold, round, maxRounds });
    },
    classifyExecutionError,
    executionSuccessRate,
    errorLevelDistribution,
    completenessScore,
    brevityPenalty,
    correctnessScore,
    logicalSoundnessScore,
    boundedScore,
    protocolOverallScore,
    reviewerDecision
  };

  const disposeService = typeof ctx.provide === 'function' ? ctx.provide(serviceName, service) : undefined;
  const off = ctx.on('session/event', (session, event) => {
    try {
      const sessionId = sessionIdOf(session);
      if (!sessionId) return;
      recordEvent(getRecord(sessions, sessionId), event);
    } catch {
      // 采集失败不得影响宿主会话
    }
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      if (typeof off === 'function') off();
      if (typeof disposeService === 'function') disposeService();
      sessions.clear();
    });
  }

  return service;
}