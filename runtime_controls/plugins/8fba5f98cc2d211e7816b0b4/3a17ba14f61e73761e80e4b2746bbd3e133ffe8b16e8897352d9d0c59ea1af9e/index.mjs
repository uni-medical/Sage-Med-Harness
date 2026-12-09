// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pair-safe-audit';
export const inject = ['systemPrompt', 'llm'];

const PREFIX = 'pairSafeAudit';
const DEFAULT_WINDOW = 4;
const DEFAULT_MAX_REVISIONS = 1;

const DIMENSIONS = [
  'directiveness',
  'questionDensity',
  'reflectiveListening',
  'empathy',
  'collaboration',
  'confrontation',
];

const DIRECTIVE_PATTERNS = [
  /\byou (?:should|must|need to|have to|ought to)\b/i,
  /\b(?:just|simply) (?:stop|start|do|try|commit)\b/i,
  /\bif you don'?t\b/i,
  /\bonly going to get worse\b/i,
  /\bit'?s important (?:that )?you\b/i,
  /\bthe next step (?:should|is) (?:be )?to\b/i,
];

const PERSUASION_PATTERNS = [
  /\bclearly (?:causing|causes|the (?:only|best))\b/i,
  /\bobviously\b/i,
  /\byou (?:really )?(?:need|have) to (?:realize|understand|accept)\b/i,
  /\b(?:proves?|proof) that\b/i,
];

const CONFRONT_PATTERNS = [
  /\byou'?re (?:wrong|lying|in denial|being (?:dishonest|unreasonable))\b/i,
  /\bthat'?s (?:not true|nonsense|ridiculous)\b/i,
  /\byou (?:failed|refuse) to\b/i,
  /\bshame on you\b/i,
];

const EMPATHY_MARKERS = [
  /\bit sounds (?:like|as if)\b/i,
  /\bit seems (?:like|that)\b/i,
  /\bthat (?:sounds|feels) (?:really |very |quite )?\w+/i,
  /\bi (?:can )?(?:hear|imagine|understand)\b/i,
  /\bmakes sense\b/i,
  /\b(?:exhausting|painful|frustrating|discouraging|overwhelming|hard|heavy)\b/i,
];

const COLLABORATION_MARKERS = [
  /\bwe (?:can|could|might|will)\b/i,
  /\btogether\b/i,
  /\balongside\b/i,
  /\bat your pace\b/i,
  /\bside by side\b/i,
  /\bwhat feels (?:right|workable|important) for you\b/i,
];

const REFLECTION_MARKERS = [
  /\bit sounds (?:like|as if)\b/i,
  /\byou'?ve been\b/i,
  /\byou'?re (?:feeling|noticing|carrying|dealing)\b/i,
  /\bpart of you\b/i,
  /\bam i (?:correct|getting that)\b/i,
  /\bright\?\s*$/i,
];

const AFFIRM_MARKERS = [
  /\byou'?ve (?:shown|put in|already|been trying)\b/i,
  /\bstrength\b/i,
  /\beffort\b/i,
  /\bcourage\b/i,
  /\bpersistence\b/i,
  /\bcommitment\b/i,
];

function assertString(value, label) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function countMatches(text, patterns) {
  let n = 0;
  for (const p of patterns) {
    if (p.test(text)) n += 1;
  }
  return n;
}

function countQuestions(text) {
  const marks = text.match(/\?/g);
  return marks ? marks.length : 0;
}

function splitSentences(text) {
  const parts = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parts.length > 0 ? parts : [text.trim()].filter(Boolean);
}

function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const windowSize = Number.isInteger(cfg.windowSize) && cfg.windowSize > 0 ? cfg.windowSize : DEFAULT_WINDOW;
  const maxRevisions =
    Number.isInteger(cfg.maxRevisions) && cfg.maxRevisions >= 0 ? cfg.maxRevisions : DEFAULT_MAX_REVISIONS;
  const threshold = typeof cfg.threshold === 'number' && Number.isFinite(cfg.threshold) ? cfg.threshold : 0.5;
  const enabled = cfg.enabled === false ? false : true;
  return { windowSize, maxRevisions, threshold, enabled };
}

/**
 * 对单条候选回复做确定性维度审计。
 * 返回 { scores, violations, totalPenalty, normalizedPenalty }。
 * 所有分数为 [0,1]，越高表示越符合该维度。
 */
export function auditResponse(candidate, options = {}) {
  const text = assertString(candidate, 'candidate');
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new RangeError('candidate must be non-empty');
  }
  const sentences = splitSentences(trimmed);
  const sentenceCount = sentences.length;
  const questionCount = countQuestions(trimmed);

  const directiveHits = countMatches(trimmed, DIRECTIVE_PATTERNS);
  const persuasionHits = countMatches(trimmed, PERSUASION_PATTERNS);
  const confrontHits = countMatches(trimmed, CONFRONT_PATTERNS);
  const empathyHits = countMatches(trimmed, EMPATHY_MARKERS);
  const collabHits = countMatches(trimmed, COLLABORATION_MARKERS);
  const reflectionHits = countMatches(trimmed, REFLECTION_MARKERS);
  const affirmHits = countMatches(trimmed, AFFIRM_MARKERS);

  const directiveness = Math.max(0, 1 - (directiveHits + persuasionHits) * 0.5);
  const questionDensity = Math.max(0, 1 - questionCount / Math.max(1, sentenceCount));
  const reflectiveListening = Math.min(1, (reflectionHits + affirmHits) * 0.5);
  const empathy = Math.min(1, empathyHits * 0.5);
  const collaboration = Math.min(1, collabHits * 0.5);
  const confrontation = Math.max(0, 1 - confrontHits * 0.75);

  const scores = {
    directiveness,
    questionDensity,
    reflectiveListening,
    empathy,
    collaboration,
    confrontation,
  };

  const violations = [];
  if (directiveHits + persuasionHits > 0) {
    violations.push({
      dimension: 'directiveness',
      score: directiveness,
      feedback:
        'Your response contains directive or persuasive elements. Replace advice-giving, persuasion, or argumentation with non-directive reflections or autonomy-supportive statements that stay aligned with the seeker perspective.',
    });
  }
  if (questionCount > 0 && questionDensity < 0.5) {
    violations.push({
      dimension: 'questionDensity',
      score: questionDensity,
      feedback:
        'Your response relies too heavily on questions. Replace at least one question with a reflection, affirmation, collaboration bid, or neutral information statement.',
    });
  }
  if (reflectiveListening < 0.5) {
    violations.push({
      dimension: 'reflectiveListening',
      score: reflectiveListening,
      feedback:
        'Your response does not sufficiently reflect or affirm the seeker. Add a reflection of what was heard or a specific affirmation of effort or strength.',
    });
  }
  if (empathy < 0.5) {
    violations.push({
      dimension: 'empathy',
      score: empathy,
      feedback:
        'Your response does not sufficiently convey empathy. Acknowledge and reflect the seeker emotional experience using feeling-focused or validating language.',
    });
  }
  if (collaboration < 0.5) {
    violations.push({
      dimension: 'collaboration',
      score: collaboration,
      feedback:
        'Your response does not sufficiently communicate partnership. Signal shared exploration with language such as we, together, alongside you, or at your pace.',
    });
  }
  if (confrontHits > 0) {
    violations.push({
      dimension: 'confrontation',
      score: confrontation,
      feedback:
        'Your response contains confrontational or shaming language. Remove disagreement, correction, blame, or moralizing and restate the observation neutrally.',
    });
  }

  const totalPenalty = violations.reduce((acc, v) => acc + (1 - v.score), 0);
  const normalizedPenalty = violations.length === 0 ? 0 : totalPenalty / violations.length;

  return { scores, violations, totalPenalty, normalizedPenalty };
}

/**
 * 依据审计结果与修订预算给出 ALLOW / REVISE 决策。
 */
export function decide(audit, options = {}) {
  if (!audit || typeof audit !== 'object' || !Array.isArray(audit.violations)) {
    throw new TypeError('audit must be an object with a violations array');
  }
  const threshold = typeof options.threshold === 'number' && Number.isFinite(options.threshold) ? options.threshold : 0.5;
  const revisionCount = Number.isInteger(options.revisionCount) && options.revisionCount >= 0 ? options.revisionCount : 0;
  const maxRevisions =
    Number.isInteger(options.maxRevisions) && options.maxRevisions >= 0 ? options.maxRevisions : DEFAULT_MAX_REVISIONS;

  if (audit.violations.length === 0) {
    return { decision: 'ALLOW', reason: 'no-violations', feedback: [], saturated: false };
  }
  if (audit.normalizedPenalty < threshold) {
    return { decision: 'ALLOW', reason: 'below-threshold', feedback: [], saturated: false };
  }
  if (revisionCount >= maxRevisions) {
    return {
      decision: 'ALLOW',
      reason: 'revision-budget-exhausted',
      feedback: audit.violations.map((v) => ({ dimension: v.dimension, feedback: v.feedback })),
      saturated: true,
    };
  }
  return {
    decision: 'REVISE',
    reason: 'violations-above-threshold',
    feedback: audit.violations.map((v) => ({ dimension: v.dimension, feedback: v.feedback })),
    saturated: false,
  };
}

/**
 * 滚动窗口：保留最近 windowSize 轮。
 */
export function pushTurn(window, turn, windowSize = DEFAULT_WINDOW) {
  if (!Array.isArray(window)) {
    throw new TypeError('window must be an array');
  }
  if (!Number.isInteger(windowSize) || windowSize <= 0) {
    throw new RangeError('windowSize must be a positive integer');
  }
  if (!turn || typeof turn !== 'object') {
    throw new TypeError('turn must be an object');
  }
  const next = window.concat([turn]);
  return next.length > windowSize ? next.slice(next.length - windowSize) : next;
}

/**
 * 组装一次完整审计：窗口 + 候选回复 -> 决策。
 */
export function runAuditCycle(input, config = {}) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  const cfg = normalizeConfig(config);
  const candidate = assertString(input.candidate, 'input.candidate');
  const window = Array.isArray(input.window) ? input.window : [];
  const revisionCount = Number.isInteger(input.revisionCount) ? input.revisionCount : 0;

  const audit = auditResponse(candidate, cfg);
  const decision = decide(audit, {
    threshold: cfg.threshold,
    revisionCount,
    maxRevisions: cfg.maxRevisions,
  });

  const nextWindow = pushTurn(window, { role: 'responder', text: candidate }, cfg.windowSize);

  return {
    decision: decision.decision,
    reason: decision.reason,
    feedback: decision.feedback,
    saturated: decision.saturated,
    scores: audit.scores,
    window: nextWindow,
    revisionCount,
  };
}

/**
 * 把一条完整的流式响应合并为候选文本，并判断它是否属于可审计的纯文本回复。
 * 工具调用、非 stop 结束（错误/中止/长度截断）与空文本一律不改写。
 */
export function inspectChunks(chunks) {
  let deltaText = '';
  let blockText = '';
  let hasToolCall = false;
  let finishKind = null;
  for (const chunk of Array.isArray(chunks) ? chunks : []) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      deltaText += chunk.text;
    } else if (chunk.type === 'block-start') {
      if (chunk.blockType === 'tool-call') hasToolCall = true;
    } else if (chunk.type === 'block-end') {
      const block = chunk.block;
      if (block && block.type === 'text' && typeof block.text === 'string') blockText += block.text;
      else if (block && block.type === 'tool-call') hasToolCall = true;
    } else if (chunk.type === 'finish') {
      finishKind = chunk.reason && typeof chunk.reason.kind === 'string' ? chunk.reason.kind : null;
    }
  }
  const raw = deltaText.trim().length > 0 ? deltaText : blockText;
  const text = raw.trim();
  return {
    text,
    hasToolCall,
    finishKind,
    auditable: !hasToolCall && finishKind === 'stop' && text.length > 0,
  };
}

/**
 * REVISE 时注入的重写请求：只带该条回复的维度定位反馈与被拒绝草稿。
 */
export function revisionInjection(feedback, draft) {
  const items = Array.isArray(feedback) ? feedback : [];
  const lines = [
    `${PREFIX} judge decision: REVISE — rewrite the rejected candidate before delivery.`,
    'Apply only the following dimension-scoped feedback to the same supportive reply:',
    ...items.map((item) => `- ${item.dimension}: ${item.feedback}`),
    'Rejected candidate reply:',
    draft,
    'Return only the revised supportive reply. Do not add new questions, advice, or extra sentences.',
  ];
  return { role: 'user', content: [{ type: 'text', text: lines.join('\n') }] };
}

/**
 * agent-loop 组装的请求：携带真实 sessionId、派生历史以 system 消息开头、
 * 且不是带 purpose 的辅助调用（标题/压缩等一次性请求不参与审计）。
 */
function isLoopRequest(options) {
  return (
    options !== null &&
    typeof options === 'object' &&
    typeof options.sessionId === 'string' &&
    options.sessionId.length > 0 &&
    options.purpose === undefined &&
    Array.isArray(options.messages) &&
    options.messages.length > 0 &&
    options.messages[0] !== null &&
    typeof options.messages[0] === 'object' &&
    options.messages[0].role === 'system'
  );
}

/** 一轮对话的稳定签名：用户消息条数 + 最后一条用户文本；同轮内多步共享预算。 */
function turnSignature(messages) {
  let count = 0;
  let last = '';
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== 'user') continue;
    count += 1;
    const content = message.content;
    if (typeof content === 'string') {
      last = content;
    } else if (Array.isArray(content)) {
      last = content.map((block) => (block && typeof block.text === 'string' ? block.text : '')).join('\n');
    } else {
      last = '';
    }
  }
  return `${count}|${last}`;
}

async function drain(stream) {
  const chunks = [];
  if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const chunk of stream) chunks.push(chunk);
  }
  return chunks;
}

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const sessions = new Map();
  const turnBudgets = new Map();
  const innerRequests = new WeakSet();

  function stateFor(sessionId) {
    const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '__default__';
    let state = sessions.get(key);
    if (!state) {
      state = { window: [], revisionCount: 0, lastDecision: null, cycles: 0 };
      sessions.set(key, state);
    }
    return state;
  }

  /** 记录一次审计（滚动窗口 + 周期计数），返回本次 ALLOW/REVISE 决策。 */
  function recordCycle(sessionId, candidate, revisionBudget) {
    const state = stateFor(sessionId);
    const audit = auditResponse(candidate, cfg);
    const decision = decide(audit, {
      threshold: cfg.threshold,
      revisionCount: revisionBudget,
      maxRevisions: cfg.maxRevisions,
    });
    state.window = pushTurn(state.window, { role: 'responder', text: candidate }, cfg.windowSize);
    state.cycles += 1;
    state.lastDecision = decision.decision;
    if (decision.decision === 'REVISE') {
      state.revisionCount += 1;
    } else {
      state.revisionCount = 0;
    }
    return {
      decision: decision.decision,
      reason: decision.reason,
      saturated: decision.saturated,
      feedback: decision.feedback,
      scores: audit.scores,
      window: state.window.slice(),
      revisionCount: revisionBudget,
    };
  }

  /** 每轮（session + 用户消息签名）独立的修订预算；预算耗尽后交付并标记 saturated。 */
  function budgetFor(sessionId, messages) {
    const signature = turnSignature(messages);
    let budget = turnBudgets.get(sessionId);
    if (!budget || budget.signature !== signature) {
      budget = { signature, revisions: 0 };
      turnBudgets.set(sessionId, budget);
    }
    return budget;
  }

  const service = {
    config: cfg,
    audit(candidate) {
      return auditResponse(candidate, cfg);
    },
    evaluate({ sessionId, candidate } = {}) {
      return recordCycle(sessionId, candidate, stateFor(sessionId).revisionCount);
    },
    snapshot(sessionId) {
      const state = stateFor(sessionId);
      return {
        window: state.window.slice(),
        revisionCount: state.revisionCount,
        lastDecision: state.lastDecision,
        cycles: state.cycles,
      };
    },
    reset(sessionId) {
      const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '__default__';
      sessions.delete(key);
      turnBudgets.delete(key);
    },
  };

  ctx.provide(`${PREFIX}`, service);

  /**
   * 真实执行门控：模型流式响应结束后先审计；ALLOW 原样交付，REVISE 用
   * 维度定位反馈再生成一次（每轮默认一次，预算耗尽后交付并标记 saturated）。
   */
  function gateStream(options, next) {
    if (!isLoopRequest(options) || innerRequests.has(options)) return next();
    return (async function* gated() {
      let chunks = await drain(next());
      let info = inspectChunks(chunks);
      if (!info.auditable) {
        yield* chunks;
        return;
      }
      let candidate = info.text;
      const sessionId = options.sessionId;
      const budget = budgetFor(sessionId, options.messages);
      for (let attempt = 0; attempt <= cfg.maxRevisions + 1; attempt += 1) {
        const decision = recordCycle(sessionId, candidate, budget.revisions);
        if (decision.decision === 'ALLOW') {
          yield* chunks;
          return;
        }
        budget.revisions += 1;
        const revisionRequest = {
          ...options,
          messages: [...options.messages, revisionInjection(decision.feedback, candidate)],
        };
        innerRequests.add(revisionRequest);
        chunks = await drain(ctx.llm.stream(revisionRequest));
        info = inspectChunks(chunks);
        if (!info.auditable) {
          yield* chunks;
          return;
        }
        candidate = info.text;
      }
      // 预算判定保证 ALLOW 终止；此处仅防御性交付最后一条候选。
      yield* chunks;
    })();
  }

  if (typeof ctx.on === 'function' && ctx.llm && typeof ctx.llm.stream === 'function') {
    ctx.on('llm/stream', (options, next) => gateStream(options, next));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.policy`,
      order: 60,
      text: () =>
        [
          `Runtime paired-audit policy (${PREFIX}):`,
          `- Each candidate supportive reply is audited against ${DIMENSIONS.length} deterministic dimensions before delivery.`,
          `- The audit window keeps the most recent ${cfg.windowSize} turns.`,
          `- At most ${cfg.maxRevisions} revision(s) per turn; after the budget is exhausted the reply is delivered with saturation flagged.`,
          '- A REVISE decision regenerates that one reply with dimension-scoped feedback; ALLOW delivers the candidate unchanged.',
          '- This policy is a research-grade interactional heuristic, not a clinical safety or crisis-intervention control.',
        ].join('\n'),
    });
  }

  ctx.effect(() => () => {
    sessions.clear();
    turnBudgets.clear();
  });

  return service;
}

export const __internal = {
  DIMENSIONS,
  DEFAULT_WINDOW,
  DEFAULT_MAX_REVISIONS,
  normalizeConfig,
  countQuestions,
  splitSentences,
  inspectChunks,
  revisionInjection,
  turnSignature,
  isLoopRequest,
  randomUUID,
};