// LOCKED: false
// LOCKED: false
// LOCKED: false
// MDAgents 风格的多轮共识评价/反馈扩展：只观察真实 DSH 会话事件，
// 解析每轮各 agent 的立场、计算答案分布熵、生成确定性的 moderator 反馈，
// 并通过 mdagentsFeedbackEvaluator 服务暴露结果。
// 这是观察型（evaluation-only）扩展：不驱动 agent 循环、不追加模型回合、
// 不改写 assistant 消息，也不替代原生 AgentFactory。
export const name = 'mdagents-feedback-evaluator';
export const inject = [];

const SERVICE_KEY = 'mdagentsFeedbackEvaluator';
// DSH 会话存储契约：轮次标记必须由宿主/轮次驱动器用 SDK appendPluginRecord()
// 写成 plugin record（类型以 "plugin:" 开头、ignorable: true），重放时被保留并跳过。
// 旧版实现写裸 "mdagentsFeedback/*" 事件：既非已知类型又不可忽略，导致
// readSession 重放失败；本评价器只读记录，自身从不写入事件。
const RECORD_PREFIX = 'plugin:mdagents-feedback/';
// 只读兼容：早前版本的轮次标记命名（仅用于识别历史记录，不用于写入）。
const LEGACY_RECORD_PREFIX = 'mdagentsFeedback/';
const ROUND_EVENT_KINDS = new Set(['round/start', 'stance', 'round/end']);
const MAX_ROUNDS_DEFAULT = 5;
const CONSENSUS_THRESHOLD_DEFAULT = 0.75;
const MAX_TRACKED_SESSIONS = 256;
// 服务归属标记：同一进程内重复 apply 时用它区分“本模块已注册”与“他人占用”。
const SERVICE_BRAND = Symbol.for('dsh.mdagents-feedback-evaluator/service');

/* ------------------------------------------------------------------ */
/* 纯逻辑：立场解析                                                     */
/* ------------------------------------------------------------------ */

// 从一段 agent 文本中解析出结构化立场。
// 支持形如 "Answer: (C)" / "Answer: C" / "**Answer:**(C)" / "final answer is (C)" 等；
// 没有显式 answer 标记的自然语言段落一律拒绝，避免把推测文本伪造成立场。
// 返回 { ok:true, answer, confidence } 或 { ok:false, reason }。
export function parseStance(text, opts = {}) {
  if (typeof text !== 'string') {
    return { ok: false, reason: 'not-a-string' };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  const maxLen = Number.isInteger(opts.maxLength) && opts.maxLength > 0 ? opts.maxLength : 20000;
  const body = trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;

  // 显式 Answer 标记（`**Answer:**`、`Final answer is:` 等），按出现顺序记录候选起点。
  const markerRe = /(?:final\s+answer|answer)\b\s*(?:is\b)?[\s*:：]*/gi;
  const starts = [];
  let m;
  while ((m = markerRe.exec(body)) !== null) {
    if (m[0].length === 0) {
      markerRe.lastIndex += 1;
      continue;
    }
    starts.push(markerRe.lastIndex);
  }

  // 从最后一个标记往前找，取最后一次可解析的显式标记（最终结论通常在末尾）。
  let answer = null;
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const candidate = readAnswerToken(body.slice(starts[i]));
    if (candidate !== null) {
      answer = normalizeAnswer(candidate);
      break;
    }
  }
  if (answer === null || answer.length === 0) {
    // 退化路径：整段文本本身就是一个短选项（如 "(C)" 或 "C"）时直接采用。
    const bare = /^\(?\s*([A-Za-z0-9]{1,4})\s*\)?[.。]?$/.exec(body);
    if (bare) answer = normalizeAnswer(bare[1]);
  }
  if (answer === null || answer.length === 0) {
    return { ok: false, reason: 'no-answer-marker' };
  }

  const confidence = parseConfidence(body);
  return { ok: true, answer, confidence };
}

// 读取标记之后的答案片段：优先括号形式 "(A)"，否则只接受紧跟结束/标点/confidence
// 的单个 token；后面还接着自然语言时返回 null（不是明确结论）。
function readAnswerToken(rest) {
  const s = String(rest).replace(/^[\s*:：]+/, '');
  if (s.startsWith('(')) {
    const close = s.indexOf(')');
    if (close <= 0) return null;
    const inner = s.slice(1, close).trim();
    return inner.length > 0 ? inner : null;
  }
  const token = /^([A-Za-z0-9][A-Za-z0-9._-]{0,31})(?=$|[\s.,;:!?])/.exec(s);
  if (!token) return null;
  const tail = s.slice(token[0].length).replace(/^[\s.,;:!?)\]*]+/, '');
  if (tail.length > 0 && !/^confidence\b/i.test(tail)) return null;
  return token[1];
}

function normalizeAnswer(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  // 去掉包裹括号与尾部标点
  s = s.replace(/^[\(\[\{]+/, '').replace(/[\)\]\}]+$/, '');
  s = s.replace(/[*`"'\s]+$/g, '');
  s = s.replace(/[.,;:!?]+$/, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length === 0) return null;
  if (s.length > 40) return null;
  // 单字母选项统一大写
  if (/^[A-Za-z]$/.test(s)) return s.toUpperCase();
  return s.toLowerCase();
}

function parseConfidence(body) {
  const re = /confidence\s*[:：]?\s*(\d{1,3})(?:\s*%)?/i;
  const m = re.exec(body);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v < 0 || v > 100) return null;
  return v / 100;
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：熵与共识                                                     */
/* ------------------------------------------------------------------ */

// 答案分布熵 H = -sum p log2 p。输入为答案数组（可含重复）。
export function answerEntropy(answers) {
  if (!Array.isArray(answers)) {
    throw new TypeError('answerEntropy expects an array');
  }
  const counts = new Map();
  for (const a of answers) {
    if (typeof a !== 'string' || a.length === 0) {
      throw new TypeError('answerEntropy expects non-empty string answers');
    }
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  const n = answers.length;
  if (n === 0) return 0;
  let h = 0;
  for (const c of counts.values()) {
    const p = c / n;
    h -= p * Math.log2(p);
  }
  // 消除浮点噪声，保证 0 与整数边界稳定
  return Math.abs(h) < 1e-12 ? 0 : h;
}

// 共识判定：唯一答案占比 >= threshold 且至少有一个答案。
export function evaluateConsensus(answers, threshold = CONSENSUS_THRESHOLD_DEFAULT) {
  if (!Array.isArray(answers)) {
    throw new TypeError('evaluateConsensus expects an array');
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError('threshold must be in (0, 1]');
  }
  if (answers.length === 0) {
    return { consensus: false, majority: null, majorityShare: 0, entropy: 0, distribution: {} };
  }
  const counts = new Map();
  for (const a of answers) {
    if (typeof a !== 'string' || a.length === 0) {
      throw new TypeError('evaluateConsensus expects non-empty string answers');
    }
    counts.set(a, (counts.get(a) || 0) + 1);
  }
  let majority = null;
  let majorityCount = -1;
  for (const [k, v] of counts) {
    if (v > majorityCount) {
      majority = k;
      majorityCount = v;
    }
  }
  const majorityShare = majorityCount / answers.length;
  const distribution = {};
  for (const [k, v] of counts) distribution[k] = v;
  return {
    consensus: majorityShare >= threshold,
    majority,
    majorityShare,
    entropy: answerEntropy(answers),
    distribution,
  };
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：moderator 反馈生成                                           */
/* ------------------------------------------------------------------ */

// 基于本轮各 agent 立场生成确定性反馈。不调用模型。
// stances: [{ agentId, answer, confidence }]
// 返回 { consensus, majority, feedback: [{ agentId, kind, message }] }
export function buildModeratorFeedback(stances, opts = {}) {
  if (!Array.isArray(stances)) {
    throw new TypeError('buildModeratorFeedback expects an array');
  }
  const threshold = opts.threshold === undefined ? CONSENSUS_THRESHOLD_DEFAULT : opts.threshold;
  const answers = [];
  for (const s of stances) {
    if (!s || typeof s.agentId !== 'string' || typeof s.answer !== 'string') {
      throw new TypeError('each stance needs string agentId and answer');
    }
    answers.push(s.answer);
  }
  const verdict = evaluateConsensus(answers, threshold);
  const feedback = [];
  if (verdict.consensus) {
    return { consensus: true, majority: verdict.majority, majorityShare: verdict.majorityShare, entropy: verdict.entropy, feedback };
  }
  const dissenters = stances.filter((s) => s.answer !== verdict.majority);
  const supporters = stances.filter((s) => s.answer === verdict.majority);
  for (const s of dissenters) {
    const lowConf = typeof s.confidence === 'number' && s.confidence < 0.5;
    feedback.push({
      agentId: s.agentId,
      kind: lowConf ? 'reconsider-low-confidence' : 'reconcile-with-majority',
      message:
        `Your answer "${s.answer}" is held by ${dissenters.filter((d) => d.answer === s.answer).length}/${stances.length} agents; ` +
        `the plurality answer is "${verdict.majority}" (${supporters.length}/${stances.length}). ` +
        `Re-examine the evidence for "${s.answer}" versus "${verdict.majority}" and state your final answer explicitly.`,
    });
  }
  for (const s of supporters) {
    feedback.push({
      agentId: s.agentId,
      kind: 'justify-majority',
      message:
        `You support the plurality answer "${verdict.majority}" (${supporters.length}/${stances.length} agents). ` +
        `Provide the single strongest piece of evidence for it so dissenting agents ` +
        `(${dissenters.map((d) => d.agentId).join(', ') || 'none'}) can evaluate it.`,
    });
  }
  return { consensus: false, majority: verdict.majority, majorityShare: verdict.majorityShare, entropy: verdict.entropy, feedback };
}

/* ------------------------------------------------------------------ */
/* 纯逻辑：收敛轨迹与失败分类                                           */
/* ------------------------------------------------------------------ */

// 输入按轮次排列的熵数组，判断是否收敛。
// 收敛必须同时具备两个证据：最后一轮熵为 0，且最后一轮确实达成共识。
// 只有熵为 0 但没有共识（例如整轮文本无法解析出答案）不算收敛。
// opts.consensusSeries 与熵序列等长时逐轮使用；否则用 opts.lastConsensus 表示末轮共识。
export function analyzeConvergence(entropySeries, opts = {}) {
  if (!Array.isArray(entropySeries)) {
    throw new TypeError('analyzeConvergence expects an array');
  }
  for (const h of entropySeries) {
    if (typeof h !== 'number' || !Number.isFinite(h) || h < 0) {
      throw new TypeError('entropy values must be finite non-negative numbers');
    }
  }
  const maxRounds = Number.isInteger(opts.maxRounds) && opts.maxRounds > 0 ? opts.maxRounds : MAX_ROUNDS_DEFAULT;
  const consensusSeries =
    Array.isArray(opts.consensusSeries) && opts.consensusSeries.length === entropySeries.length
      ? opts.consensusSeries.map((v) => v === true)
      : null;
  const lastConsensus = consensusSeries
    ? consensusSeries[consensusSeries.length - 1] === true
    : opts.lastConsensus === true;
  if (entropySeries.length === 0) {
    return { converged: false, reason: 'no-rounds', delta: 0, rounds: 0 };
  }
  if (entropySeries.length === 1) {
    if (entropySeries[0] === 0) {
      return lastConsensus
        ? { converged: true, reason: 'single-round-consensus', delta: 0, rounds: 1 }
        : { converged: false, reason: 'zero-entropy-without-consensus', delta: 0, rounds: 1 };
    }
    return { converged: false, reason: 'insufficient-rounds', delta: 0, rounds: 1 };
  }
  const first = entropySeries[0];
  const last = entropySeries[entropySeries.length - 1];
  const delta = first - last;
  if (entropySeries.length >= maxRounds) {
    return { converged: false, reason: 'round-budget-exhausted', delta, rounds: entropySeries.length };
  }
  if (last === 0) {
    return lastConsensus
      ? { converged: true, reason: 'zero-entropy', delta, rounds: entropySeries.length }
      : { converged: false, reason: 'zero-entropy-without-consensus', delta, rounds: entropySeries.length };
  }
  if (delta > 0) {
    return { converged: false, reason: 'decreasing-but-not-zero', delta, rounds: entropySeries.length };
  }
  return { converged: false, reason: 'non-decreasing-entropy', delta, rounds: entropySeries.length };
}

// 失败分类：把一轮记录归类为可操作的诊断标签。
export function classifyRound(round) {
  if (!round || typeof round !== 'object') {
    throw new TypeError('classifyRound expects a round object');
  }
  const tags = [];
  const stances = Array.isArray(round.stances) ? round.stances : [];
  const parsed = stances.filter((s) => s && s.parsed === true);
  if (stances.length === 0) {
    tags.push('no-stances');
  } else if (parsed.length < stances.length) {
    tags.push('unparsed-stance');
  }
  if (round.consensus === true) {
    tags.push('consensus-reached');
  } else if (typeof round.entropy === 'number' && round.entropy === 0) {
    tags.push('zero-entropy-without-consensus');
  } else if (typeof round.entropy === 'number' && round.entropy > 0) {
    tags.push('disagreement');
  }
  if (round.roundIndex !== undefined && round.roundIndex >= (round.maxRounds ?? MAX_ROUNDS_DEFAULT)) {
    tags.push('round-budget-exhausted');
  }
  return tags;
}

/* ------------------------------------------------------------------ */
/* 运行时：会话事件观察 + 评价服务                                       */
/* ------------------------------------------------------------------ */

function makeSessionState(sessionId) {
  return {
    sessionId,
    rounds: [],
    current: null,
    entropySeries: [],
    lastVerdict: null,
    createdAt: Date.now(),
  };
}

// 把消息内容（字符串或多模态 block 数组）里的文本拼出来；没有文本返回 null。
function textOfContent(content) {
  if (typeof content === 'string') {
    return content.trim().length > 0 ? content : null;
  }
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type !== undefined && block.type !== 'text') continue;
    if (typeof block.text === 'string' && block.text.trim().length > 0) parts.push(block.text);
  }
  return parts.length > 0 ? parts.join('') : null;
}

// 真实事件载荷在 event.data（DSH session 契约），不是 event.payload。
// 兼容文本放在 data.text / data.content / data.message.content / data.output 的形态。
function extractText(event) {
  if (!event || typeof event !== 'object') return null;
  const raw = event.data !== undefined && event.data !== null ? event.data : event.payload ?? event;
  if (typeof raw === 'string') return raw.trim().length > 0 ? raw : null;
  if (!raw || typeof raw !== 'object') return null;
  for (const candidate of [textOfContent(raw.text), textOfContent(raw.content)]) {
    if (candidate !== null) return candidate;
  }
  if (raw.message && typeof raw.message === 'object') {
    const fromMessage = textOfContent(raw.message.content);
    if (fromMessage !== null) return fromMessage;
  }
  return textOfContent(raw.output);
}

function extractAgentId(event, fallback = 'agent') {
  const raw = event && typeof event === 'object' ? event.data ?? event.payload ?? event : null;
  if (raw && typeof raw === 'object') {
    for (const key of ['agentId', 'agent', 'role', 'author', 'speaker']) {
      const value = raw[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return fallback;
}

// 把 plugin record 的类型名映射为轮次协议动作；非轮次记录返回 null。
// 参数是已存储/已发布事件的 event.type，例如 "plugin:mdagents-feedback/stance"。
export function roundRecordKind(type) {
  if (typeof type !== 'string' || type.length === 0) return null;
  for (const prefix of [RECORD_PREFIX, LEGACY_RECORD_PREFIX]) {
    if (!type.startsWith(prefix)) continue;
    const kind = type.slice(prefix.length);
    return ROUND_EVENT_KINDS.has(kind) ? kind : null;
  }
  return null;
}

// 读取当前 ctx 上已经注册的服务；未注册或不可读时返回 undefined。
function getExistingService(ctx) {
  if (!ctx || typeof ctx !== 'object' || !ctx.reflect || typeof ctx.reflect.get !== 'function') return undefined;
  try {
    return ctx.reflect.get(SERVICE_KEY, false);
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new Error('mdagents-feedback-evaluator requires a DSH ctx with ctx.on');
  }
  // 幂等：真实 Profile 里本模块可能已被加载；重复 apply 不能再次 provide。
  const existing = getExistingService(ctx);
  if (existing && existing[SERVICE_BRAND] === true) {
    return existing;
  }
  if (existing) {
    throw new Error(`service "${SERVICE_KEY}" is already provided by another plugin`);
  }
  const threshold = typeof config.consensusThreshold === 'number' ? config.consensusThreshold : CONSENSUS_THRESHOLD_DEFAULT;
  if (!(threshold > 0 && threshold <= 1)) {
    throw new RangeError('consensusThreshold must be in (0, 1]');
  }
  const maxRounds = Number.isInteger(config.maxRounds) && config.maxRounds > 0 ? config.maxRounds : MAX_ROUNDS_DEFAULT;

  const sessions = new Map();

  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        sessions.delete(oldest);
      }
      s = makeSessionState(sessionId);
      sessions.set(sessionId, s);
    }
    return s;
  }

  function beginRound(state, roundIndex) {
    state.current = { roundIndex, stances: [], startedAt: Date.now() };
    return state.current;
  }

  function recordStance(state, agentId, text) {
    if (!state.current) beginRound(state, state.rounds.length);
    const parsed = parseStance(text);
    const stance = {
      agentId,
      parsed: parsed.ok,
      answer: parsed.ok ? parsed.answer : null,
      confidence: parsed.ok ? parsed.confidence : null,
      reason: parsed.ok ? null : parsed.reason,
    };
    state.current.stances.push(stance);
    return stance;
  }

  function closeRound(state) {
    if (!state.current) return null;
    const round = state.current;
    state.current = null;
    const parsedStances = round.stances.filter((s) => s.parsed);
    const answers = parsedStances.map((s) => s.answer);
    const verdict = evaluateConsensus(answers, threshold);
    const feedbackResult = buildModeratorFeedback(
      parsedStances.map((s) => ({ agentId: s.agentId, answer: s.answer, confidence: s.confidence })),
      { threshold },
    );
    const record = {
      roundIndex: round.roundIndex,
      maxRounds,
      stances: round.stances,
      consensus: verdict.consensus,
      majority: verdict.majority,
      majorityShare: verdict.majorityShare,
      entropy: verdict.entropy,
      distribution: verdict.distribution,
      feedback: feedbackResult.feedback,
      durationMs: Date.now() - round.startedAt,
    };
    record.tags = classifyRound(record);
    state.rounds.push(record);
    state.entropySeries.push(record.entropy);
    state.lastVerdict = verdict;
    return record;
  }

  // global: true —— 评价器需要观察 Profile 中所有真实会话（包括由 Agent 工厂在
  // 独立 scope 中创建的会话），不能只接收与自身 scope 同链的事件。
  ctx.on('session/event', (session, event) => {
    try {
      if (!session || typeof session !== 'object') return;
      const type = event && typeof event.type === 'string' ? event.type : '';
      if (type.length === 0) return;
      const sessionId = session.id ?? session.sessionId;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;

      // 真实 assistant 消息：文本自动归属当前轮次（没有显式轮次时开启一轮）。
      // DSH 契约：文本在 event.data.message.content 里。
      if (type === 'assistant/message') {
        const text = extractText(event);
        if (text === null) return;
        recordStance(stateFor(sessionId), extractAgentId(event, 'assistant'), text);
        return;
      }

      // 轮次协议：只认 plugin:mdagents-feedback/* 记录（旧命名仅作只读兼容）。
      const kind = roundRecordKind(type);
      if (kind === null) return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};

      if (kind === 'round/start') {
        const state = stateFor(sessionId);
        const idx = Number.isInteger(data.roundIndex) && data.roundIndex >= 0 ? data.roundIndex : state.rounds.length;
        beginRound(state, idx);
        return;
      }
      if (kind === 'stance') {
        const text = extractText(event);
        if (text === null) return;
        recordStance(stateFor(sessionId), extractAgentId(event), text);
        return;
      }
      closeRound(stateFor(sessionId));
    } catch {
      // 观察失败不得影响 agent 循环或事件写入。
    }
  }, { global: true });

  const service = {
    getSessionState(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return {
        sessionId: s.sessionId,
        rounds: s.rounds.map((r) => ({
          ...r,
          stances: r.stances.map((x) => ({ ...x })),
          feedback: r.feedback.map((f) => ({ ...f })),
          tags: r.tags.slice(),
        })),
        entropySeries: s.entropySeries.slice(),
        lastVerdict: s.lastVerdict
          ? { ...s.lastVerdict, distribution: { ...s.lastVerdict.distribution } }
          : null,
      };
    },
    listSessions() {
      return Array.from(sessions.keys());
    },
    convergence(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return { converged: false, reason: 'unknown-session', delta: 0, rounds: 0 };
      return analyzeConvergence(s.entropySeries, {
        maxRounds,
        consensusSeries: s.rounds.map((r) => r.consensus === true),
      });
    },
    latestFeedback(sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.rounds.length === 0) return [];
      return s.rounds[s.rounds.length - 1].feedback.map((f) => ({ ...f }));
    },
    classify(sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.rounds.length === 0) return ['no-rounds'];
      return s.rounds[s.rounds.length - 1].tags.slice();
    },
    reset(sessionId) {
      sessions.delete(sessionId);
    },
    config: { consensusThreshold: threshold, maxRounds },
  };
  Object.defineProperty(service, SERVICE_BRAND, { value: true, enumerable: false });

  ctx.provide(SERVICE_KEY, service);
  return service;
}

export default { name, inject, apply };