// LOCKED: false
// LOCKED: false
/**
 * MedChain 跨阶段反馈评审机制（evaluationFeedback 角色扩展）。
 *
 * 机制来源：论文把「后续阶段的评审组」作为反馈提供者，对当前阶段产出给出
 * Correct / Incorrect 裁决；Incorrect 时把「错误原因 + 改进建议」回送给当前阶段
 * 重新审议，直到一致或达到最大轮次（默认 3）后强制推进；同时记录各阶段轮次、
 * 最终裁决与是否因轮次耗尽被强制推进，并对科室准确率、IoU、Claim Recall、
 * 诊断 1–5 分做确定性校验与聚合。
 *
 * 实现说明（DSH 原生契约）：
 *  - 纯 ESM，不导入任何宿主包之外的模块；宿主服务通过 ctx 解析。
 *  - 服务以 ctx.provide('medchainEvalFeedbackService', ...) 注册，
 *    调用方用 ctx.reflect.get('medchainEvalFeedbackService') 解析。
 *  - 裁决从真实 assistant 消息文本里的 JSON 对象解析：
 *      {stage, verdict:'correct'|'incorrect', reason, suggestions[]}
 *  - 反馈/推进消息以真实用户消息的形式回灌给仍在运行的 Agent（agent.followup），
 *    从而驱动一次新的模型调用；不在 session/event 同步发布期间嵌套 append。
 *  - 观测（session/event）与回灌严格分离：计数与控制器状态在监听器内同步完成，
 *    回灌推迟到 microtask，且只在 Agent 真实存在时执行。
 */

export const name = 'medchain-eval-feedback';
export const inject = [];

const PREFIX = 'medchainEvalFeedback';
export const SERVICE_NAME = `${PREFIX}Service`;
export const DEFAULT_STAGES = ['specialtyReferral', 'historyTaking', 'examination', 'diagnosis', 'treatment'];
const DEFAULT_MAX_ROUNDS = 3;

// ---------- 纯逻辑：反馈控制器 ----------

export function createFeedbackController(options = {}) {
  const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : DEFAULT_MAX_ROUNDS;
  const stages = Array.isArray(options.stages) && options.stages.length > 0 ? options.stages.slice() : DEFAULT_STAGES.slice();
  const state = {
    maxRounds,
    stages,
    currentStageIndex: 0,
    rounds: {}, // stage -> round count
    decisions: {}, // stage -> 'correct' | 'incorrect' | 'forced'
    history: [], // {stage, round, verdict, reason, suggestions}
    finished: false,
  };
  for (const s of stages) { state.rounds[s] = 0; }

  function currentStage() {
    return state.finished ? null : state.stages[state.currentStageIndex];
  }

  function submitReview({ stage, verdict, reason, suggestions } = {}) {
    if (state.finished) throw new Error('controller already finished');
    const expected = currentStage();
    if (stage !== expected) throw new Error(`unexpected stage: ${stage}, expected ${expected}`);
    if (verdict !== 'correct' && verdict !== 'incorrect') throw new Error(`invalid verdict: ${verdict}`);
    state.rounds[stage] += 1;
    const round = state.rounds[stage];
    const normalizedSuggestions = Array.isArray(suggestions) ? suggestions.slice() : [];
    state.history.push({ stage, round, verdict, reason: reason || '', suggestions: normalizedSuggestions });
    if (verdict === 'correct') {
      state.decisions[stage] = 'correct';
      advance();
      return { action: 'advance', stage, round };
    }
    if (round >= state.maxRounds) {
      state.decisions[stage] = 'forced';
      advance();
      return { action: 'force-advance', stage, round, reason: reason || '', suggestions: normalizedSuggestions.slice() };
    }
    state.decisions[stage] = 'incorrect';
    return { action: 'revise', stage, round, reason: reason || '', suggestions: normalizedSuggestions.slice() };
  }

  function advance() {
    state.currentStageIndex += 1;
    if (state.currentStageIndex >= state.stages.length) {
      state.finished = true;
    }
  }

  function snapshot() {
    return {
      maxRounds: state.maxRounds,
      stages: state.stages.slice(),
      currentStage: currentStage(),
      rounds: { ...state.rounds },
      decisions: { ...state.decisions },
      history: state.history.map((h) => ({ ...h, suggestions: h.suggestions.slice() })),
      finished: state.finished,
    };
  }

  return { currentStage, submitReview, snapshot, maxRounds, stages: state.stages.slice() };
}

// ---------- 纯逻辑：评分器 ----------

export function accuracy(predicted, groundTruth) {
  if (typeof predicted !== 'string' || typeof groundTruth !== 'string') throw new Error('accuracy requires string inputs');
  return predicted.trim() === groundTruth.trim() ? 1 : 0;
}

export function iou(predicted, groundTruth) {
  if (!Array.isArray(predicted) || !Array.isArray(groundTruth)) throw new Error('iou requires array inputs');
  const p = new Set(predicted.map((x) => String(x).trim()).filter(Boolean));
  const g = new Set(groundTruth.map((x) => String(x).trim()).filter(Boolean));
  if (p.size === 0 && g.size === 0) return 1;
  let inter = 0;
  for (const x of p) if (g.has(x)) inter += 1;
  const union = p.size + g.size - inter;
  return union === 0 ? 1 : inter / union;
}

export function claimRecall(claims, entailmentResults) {
  if (!Array.isArray(claims) || !Array.isArray(entailmentResults)) throw new Error('claimRecall requires arrays');
  if (claims.length !== entailmentResults.length) throw new Error('claims and entailmentResults length mismatch');
  if (claims.length === 0) return 1;
  let hit = 0;
  for (const r of entailmentResults) {
    if (r !== 0 && r !== 1) throw new Error('entailmentResults must be 0 or 1');
    if (r === 1) hit += 1;
  }
  return hit / claims.length;
}

export function validateDiagnosisScore(score) {
  if (!Number.isInteger(score) || score < 1 || score > 5) throw new Error('diagnosis score must be integer 1..5');
  return score;
}

export function aggregateDiagnosisScores(scores) {
  if (!Array.isArray(scores) || scores.length === 0) throw new Error('scores must be non-empty array');
  const dist = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  let sum = 0;
  for (const s of scores) {
    validateDiagnosisScore(s);
    dist[s] += 1;
    sum += s;
  }
  return { mean: sum / scores.length, distribution: dist, count: scores.length };
}

// ---------- 纯逻辑：裁决解析与回灌文本 ----------

/** 从真实 assistant 消息事件中取出文本内容（只读 message.content 的 text 块）。 */
export function extractAssistantText(event) {
  const payload = event && typeof event === 'object' ? (event.data ?? event) : undefined;
  const message = payload && typeof payload === 'object' ? (payload.message ?? payload) : undefined;
  const content = message && Array.isArray(message.content) ? message.content : [];
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) parts.push(block.text);
  }
  return parts.join('\n');
}

/** 逐个产出文本中平衡的 {...} 片段，避免把说明文字当作裁决。 */
function* balancedJsonSlices(text) {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        yield text.slice(start, i + 1);
        start = -1;
      }
    }
  }
}

function normalizeReview(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.stage !== 'string' || value.stage.length === 0) return null;
  if (value.verdict !== 'correct' && value.verdict !== 'incorrect') return null;
  const suggestions = Array.isArray(value.suggestions) ? value.suggestions.filter((s) => typeof s === 'string') : [];
  return {
    stage: value.stage,
    verdict: value.verdict,
    reason: typeof value.reason === 'string' ? value.reason : '',
    suggestions,
  };
}

/** 解析 assistant 文本中的评审结论；没有合法 JSON 裁决时返回 null。 */
export function parseReviewVerdict(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > 20000) return null;
  for (const slice of balancedJsonSlices(text)) {
    let parsed;
    try { parsed = JSON.parse(slice); } catch { continue; }
    const review = normalizeReview(parsed);
    if (review) return review;
  }
  return null;
}

/** Incorrect 回灌：必须带「错误原因：」「改进建议：」结构，供后续阶段重新审议。 */
export function buildFeedbackText({ stage, round, maxRounds, reason, suggestions = [] } = {}) {
  const list = (Array.isArray(suggestions) ? suggestions : []).filter((s) => typeof s === 'string' && s.trim().length > 0);
  const lines = [
    `MedChain 跨阶段反馈（${stage}，第 ${round}/${maxRounds} 轮）：本轮评审未通过，请重新审议该阶段产出。`,
    `错误原因：${typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : '未给出具体原因'}`,
    '改进建议：',
  ];
  if (list.length === 0) lines.push('- 未给出具体建议，请按该阶段要求自行检查并补充。');
  else for (const s of list) lines.push(`- ${s.trim()}`);
  lines.push('请按上述原因与建议修改后重新提交评审。');
  return lines.join('\n');
}

/** Correct / 轮次耗尽后的推进指令：必须体现下一阶段名称。 */
export function buildStageDirective(nextStage) {
  return `阶段：${nextStage}\n上一阶段评审已通过，请进入下一阶段并给出该阶段的产出。`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  if (value === undefined) return undefined;
  try {
    return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function sessionIdOf(session) {
  if (typeof session === 'string' && session.length > 0) return session;
  if (!session || typeof session !== 'object') return undefined;
  if (typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId;
  return undefined;
}

// ---------- 插件 ----------

export function apply(ctx, config = {}) {
  const maxRounds = Number.isInteger(config?.maxRounds) && config.maxRounds > 0 ? config.maxRounds : DEFAULT_MAX_ROUNDS;
  const stages = Array.isArray(config?.stages) && config.stages.length > 0 ? config.stages.slice() : undefined;

  /** sessionId -> 会话状态（控制器、评分、已观测事件数、待回灌文本） */
  const sessions = new Map();

  function createState() {
    return {
      controller: createFeedbackController({ maxRounds, stages }),
      scores: [],
      observedEvents: 0,
      lastEventType: null,
      pending: [],
      handled: new WeakSet(),
      delivered: 0,
    };
  }

  function getState(session) {
    const id = sessionIdOf(session) ?? 'default';
    if (!sessions.has(id)) sessions.set(id, createState());
    return sessions.get(id);
  }

  function resolveAgent(sessionId) {
    // 本插件声明 inject: []，宿主会拒绝未声明的 ctx.<service> 属性访问
    // （实测报错：cannot get property "agents" without inject），因此先走
    // reflect.get 读取已注册服务，再退回属性访问，避免把两种错误混在一起。
    let agents;
    try {
      agents = typeof ctx?.reflect?.get === 'function' ? ctx.reflect.get('agents') : undefined;
    } catch {
      agents = undefined;
    }
    if (!agents) {
      try {
        agents = ctx?.agents;
      } catch {
        agents = undefined;
      }
    }
    if (!agents || typeof agents.get !== 'function') return undefined;
    try {
      const agent = agents.get(sessionId);
      return agent && typeof agent.followup === 'function' ? agent : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 回灌一条真实用户消息并唤醒 Agent：followup 只排队，回合结束后宿主会以
   * 新的模型请求消费它，因此不会在 session/event 同步发布期间嵌套 append。
   */
  function deliver(sessionId, text) {
    try {
      const agent = resolveAgent(sessionId);
      if (!agent) return false;
      const id = typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `inject-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      agent.followup({
        id,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      });
      return true;
    } catch {
      return false;
    }
  }

  function flushPending(session) {
    try {
      const id = sessionIdOf(session);
      if (!id) return;
      const state = sessions.get(id);
      if (!state || state.pending.length === 0) return;
      const queued = state.pending.splice(0, state.pending.length);
      queueMicrotask(() => {
        for (const text of queued) {
          if (deliver(id, text)) state.delivered += 1;
        }
      });
    } catch {
      // 观测/回灌失败不得影响会话事件发布
    }
  }

  function buildInjection(state, result, review) {
    const controller = state.controller;
    if (result.action === 'advance') {
      const next = controller.currentStage();
      return next ? buildStageDirective(next) : null; // 末阶段完成：结束回合，不再注入
    }
    if (result.action === 'revise') {
      return buildFeedbackText({
        stage: result.stage ?? review.stage,
        round: result.round,
        maxRounds: controller.maxRounds,
        reason: result.reason ?? review.reason,
        suggestions: result.suggestions ?? review.suggestions,
      });
    }
    if (result.action === 'force-advance') {
      // 轮次耗尽：只推进并给出下一阶段指令，不再占用下一轮评审响应
      const next = controller.currentStage();
      return next ? buildStageDirective(next) : null;
    }
    return null;
  }

  function observe(session, event) {
    if (!event || typeof event.type !== 'string') return;
    const id = sessionIdOf(session);
    if (!id) return;
    const state = getState(id);
    state.observedEvents += 1;
    state.lastEventType = event.type;

    if (event.type === 'step/end' || event.type === 'turn/end') {
      flushPending(session);
      return;
    }
    if (event.type !== 'assistant/message') return;
    if (state.handled.has(event)) return;
    state.handled.add(event);

    const review = parseReviewVerdict(extractAssistantText(event));
    if (!review) return;
    const controller = state.controller;
    if (controller.finished) return;
    // 裁决必须针对控制器当前阶段，避免历史消息或越序裁决干扰状态
    if (review.stage !== controller.currentStage()) return;

    const result = controller.submitReview(review);
    const injection = buildInjection(state, result, review);
    if (injection) state.pending.push(injection);
  }

  function statsOf(state) {
    const snap = state.controller.snapshot();
    return {
      events: state.observedEvents,
      reviews: snap.history.length,
      scores: state.scores.length,
      delivered: state.delivered,
      currentStage: snap.currentStage,
      finished: snap.finished,
      lastEventType: state.lastEventType,
    };
  }

  const service = {
    startSession(session, options = {}) {
      const id = sessionIdOf(session) ?? 'default';
      const state = getState(id);
      state.controller = createFeedbackController({
        maxRounds: Number.isInteger(options?.maxRounds) && options.maxRounds > 0 ? options.maxRounds : maxRounds,
        stages: Array.isArray(options?.stages) && options.stages.length > 0 ? options.stages.slice() : stages,
      });
      state.scores = [];
      state.pending = [];
      return state.controller.snapshot();
    },
    submitReview(session, review) {
      return getState(session).controller.submitReview(review);
    },
    snapshot(session) {
      const state = getState(session);
      const snap = state.controller.snapshot();
      return { ...snap, observedEvents: state.observedEvents };
    },
    recordScore(session, kind, value = {}) {
      const state = getState(session);
      let normalized;
      if (kind === 'accuracy') normalized = accuracy(value.predicted, value.groundTruth);
      else if (kind === 'iou') normalized = iou(value.predicted, value.groundTruth);
      else if (kind === 'claimRecall') normalized = claimRecall(value.claims, value.entailmentResults);
      else if (kind === 'diagnosis') normalized = validateDiagnosisScore(value.score);
      else throw new Error(`unknown score kind: ${kind}`);
      state.scores.push({ kind, value: normalized });
      return normalized;
    },
    scores(session) {
      return getState(session).scores.map((entry) => ({ ...entry }));
    },
    aggregateDiagnosis(session) {
      const values = getState(session).scores.filter((entry) => entry.kind === 'diagnosis').map((entry) => entry.value);
      if (values.length === 0) return { count: 0, mean: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } };
      return aggregateDiagnosisScores(values);
    },
    stats(session) {
      return statsOf(getState(session));
    },
  };

  ctx.provide(SERVICE_NAME, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        observe(session, event);
      } catch {
        // session/event 监听器必须保持静默，避免打断真实会话发布
      }
    }, { global: true });
  } else if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {}, 'medchainEvalFeedback:session-event');
  }

  return service;
}

export default { name, inject, apply };