// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * GenoMAS 评价反馈机制 / evaluation-feedback loop for DSH sessions.
 *
 * 范围：维护每个步骤的评审状态机（生成 → 评审 → 批准/拒绝 → 修订 → …），
 * 并把“下一步该做什么”写入真实会话（agent.inject → 下一模型请求），
 * 让原生 ReAct 回合在拒绝后看到修订后的尝试、先前评审建议与“反馈可能有误”的提示；
 * 批准或轮数耗尽后，服务拒绝继续评审/提交尝试，并把终止指令写入会话。
 *
 * 限制：不调用模型、不执行代码、不计算 F1 等基准指标；评审结论由宿主或模型给出。
 * 观察：通过真实 `session/event` 观察会话边界；通过 `ctx.provide` 暴露只读服务
 * `genomasReviewLoop`。
 *
 * 持久化通道：机制自有的评价反馈状态（尝试、评审决策与轮次、专家线程）必须写成
 * 宿主可重放的 SDK plugin record ——
 * appendPluginRecord(session, 'plugin:genomas-review-loop/<kind>', payload)。
 * 该 SDK 路径会标记 ignorable=true 并分配真实 seq；不能用 session.append 追加
 * 裸 `genomas-review-loop/*` 自定义事件（validateStoredEvents 会拒绝整个会话日志）。
 * 记录写入失败必须向上抛出，不能静默丢失评审状态。
 */
import { randomUUID } from 'node:crypto';

export const name = 'genomas-review-loop';
export const inject = ['sessions', 'agents', 'loader'];

export const DEFAULTS = Object.freeze({
  maxReviewRounds: 3,
  maxSuggestions: 3,
  minSuggestions: 1,
  maxHistoryEntries: 200,
  maxCodeChars: 20000,
  maxFeedbackChars: 4000,
});

const SERVICE_KEY = 'genomasReviewLoop';
/** In-process event mirror for svc.events(); never appended to a session log. */
const EVENT_PREFIX = 'genomas-review-loop/';
/**
 * Durable plugin-record namespace. `appendPluginRecord` requires
 * `plugin:<package>/<kind>` with lowercase, slash-separated segments.
 */
export const PLUGIN_RECORD_PREFIX = 'plugin:genomas-review-loop';
const SESSION_SDK = '@deepseek-ai/dsh-session';
const DECISIONS = new Set(['approved', 'rejected']);
const CAVEAT =
  'Reviewer feedback is generally reliable but may occasionally be wrong or impractical; ' +
  'adopt the suggestions you agree with and retain the original code where you do not. ' +
  '（评审反馈可能有误或难以执行，请自行判断，不必盲从。）';

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function truncate(text, limit) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit) + '…[truncated ' + (text.length - limit) + ' chars]';
}

function oneLine(text) {
  if (typeof text !== 'string') return '';
  const line = text.split('\n')[0];
  return line.length > 160 ? line.slice(0, 160) + '…' : line;
}

function normalizeSuggestions(raw, cfg) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s) continue;
    out.push(truncate(s, cfg.maxFeedbackChars));
    if (out.length >= cfg.maxSuggestions) break;
  }
  return out;
}

function normalizeDecision(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'approved' || s === 'approve' || s === 'approval') return 'approved';
  if (s === 'rejected' || s === 'reject' || s === 'rejection') return 'rejected';
  return null;
}

export function normalizeConfig(raw) {
  const src = isPlainObject(raw) ? raw : {};
  return {
    maxReviewRounds: clampInt(src.maxReviewRounds, DEFAULTS.maxReviewRounds, 1, 20),
    maxSuggestions: clampInt(src.maxSuggestions, DEFAULTS.maxSuggestions, 1, 10),
    minSuggestions: clampInt(src.minSuggestions, DEFAULTS.minSuggestions, 0, 10),
    maxHistoryEntries: clampInt(src.maxHistoryEntries, DEFAULTS.maxHistoryEntries, 1, 5000),
    maxCodeChars: clampInt(src.maxCodeChars, DEFAULTS.maxCodeChars, 100, 200000),
    maxFeedbackChars: clampInt(src.maxFeedbackChars, DEFAULTS.maxFeedbackChars, 50, 50000),
  };
}

/**
 * Pure: create an empty per-step record.
 */
export function createStepRecord(stepId, actionUnit) {
  if (typeof stepId !== 'string' || !stepId) {
    throw new TypeError('createStepRecord: stepId must be a non-empty string');
  }
  return {
    stepId,
    actionUnit: typeof actionUnit === 'string' ? actionUnit : null,
    attempts: [],
    reviews: [],
    expertConsultations: [],
    expertThreadId: null,
    status: 'open',
    approvedAttempt: null,
    rounds: 0,
  };
}

/**
 * Pure: build the reviewer-visible context. Prior reviews at the SAME step are
 * excluded (context isolation); only the current attempt plus task history.
 */
export function buildReviewerContext(record, cfg) {
  if (!isPlainObject(record)) throw new TypeError('buildReviewerContext: record must be an object');
  const c = normalizeConfig(cfg);
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const current = attempts.length ? attempts[attempts.length - 1] : null;
  const history = attempts.slice(0, Math.max(0, attempts.length - 1));
  return {
    stepId: record.stepId,
    actionUnit: record.actionUnit,
    currentAttempt: current
      ? { attempt: current.attempt, code: truncate(current.code, c.maxCodeChars) }
      : null,
    taskHistory: history.slice(-c.maxHistoryEntries).map((a) => ({
      attempt: a.attempt,
      code: truncate(a.code, c.maxCodeChars),
      output: truncate(a.output, c.maxFeedbackChars),
      error: truncate(a.error, c.maxFeedbackChars),
    })),
    priorReviewsExcluded: true,
    maxSuggestions: c.maxSuggestions,
    minSuggestions: c.minSuggestions,
  };
}

/**
 * Pure: build the reviser-visible context. Full history INCLUDING all prior
 * reviews at this step, plus the explicit caveat that feedback may be wrong.
 */
export function buildReviserContext(record, cfg) {
  if (!isPlainObject(record)) throw new TypeError('buildReviserContext: record must be an object');
  const c = normalizeConfig(cfg);
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const reviews = Array.isArray(record.reviews) ? record.reviews : [];
  const current = attempts.length ? attempts[attempts.length - 1] : null;
  return {
    stepId: record.stepId,
    actionUnit: record.actionUnit,
    currentAttempt: current
      ? { attempt: current.attempt, code: truncate(current.code, c.maxCodeChars) }
      : null,
    attempts: attempts.slice(-c.maxHistoryEntries).map((a) => ({
      attempt: a.attempt,
      code: truncate(a.code, c.maxCodeChars),
      output: truncate(a.output, c.maxFeedbackChars),
      error: truncate(a.error, c.maxFeedbackChars),
    })),
    reviews: reviews.slice(-c.maxHistoryEntries).map((r) => ({
      attempt: r.attempt,
      round: r.round,
      decision: r.decision,
      suggestions: r.suggestions.slice(),
    })),
    feedbackCaveat: CAVEAT,
  };
}

/**
 * Pure: decide whether another review round is permitted.
 */
export function canReview(record, cfg) {
  if (!isPlainObject(record)) throw new TypeError('canReview: record must be an object');
  const c = normalizeConfig(cfg);
  if (record.status === 'approved') return { allowed: false, reason: 'already-approved' };
  if (record.status === 'exhausted') return { allowed: false, reason: 'rounds-exhausted' };
  const rounds = Number.isInteger(record.rounds) ? record.rounds : 0;
  if (rounds >= c.maxReviewRounds) return { allowed: false, reason: 'rounds-exhausted' };
  return { allowed: true, reason: 'ok', remaining: c.maxReviewRounds - rounds };
}

/**
 * Pure: apply a review decision to a record, returning a NEW record.
 */
export function applyReview(record, review, cfg) {
  if (!isPlainObject(record)) throw new TypeError('applyReview: record must be an object');
  if (!isPlainObject(review)) throw new TypeError('applyReview: review must be an object');
  const c = normalizeConfig(cfg);
  const decision = normalizeDecision(review.decision);
  if (!decision || !DECISIONS.has(decision)) {
    throw new TypeError('applyReview: decision must be approved or rejected');
  }
  const gate = canReview(record, c);
  if (!gate.allowed) {
    throw new Error('applyReview: review not permitted (' + gate.reason + ')');
  }
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  // A reviewer may reject a step plan before any code attempt exists, so an
  // empty attempt list is reviewable: the review is recorded against attempt 0
  // and still consumes one round, which keeps the round budget authoritative.
  const attemptNo = attempts.length ? attempts[attempts.length - 1].attempt : 0;
  const suggestions = normalizeSuggestions(review.suggestions, c);
  if (decision === 'rejected' && suggestions.length < c.minSuggestions) {
    throw new Error(
      'applyReview: rejection requires at least ' + c.minSuggestions + ' suggestion(s)',
    );
  }
  const entry = {
    attempt: attemptNo,
    decision,
    suggestions,
    round: (Number.isInteger(record.rounds) ? record.rounds : 0) + 1,
  };
  const next = {
    ...record,
    attempts: attempts.slice(),
    reviews: (Array.isArray(record.reviews) ? record.reviews : []).concat([entry]),
    expertConsultations: Array.isArray(record.expertConsultations)
      ? record.expertConsultations.slice()
      : [],
    rounds: entry.round,
  };
  if (decision === 'approved') {
    next.status = 'approved';
    next.approvedAttempt = attemptNo;
  } else if (next.rounds >= c.maxReviewRounds) {
    next.status = 'exhausted';
  } else {
    next.status = 'open';
  }
  return next;
}

/**
 * Pure: record a new code attempt on a record, returning a NEW record.
 * Terminal steps (approved / exhausted) refuse further attempts, which is what
 * blocks the loop after the review budget is spent.
 */
export function addAttempt(record, attempt, cfg) {
  if (!isPlainObject(record)) throw new TypeError('addAttempt: record must be an object');
  if (!isPlainObject(attempt)) throw new TypeError('addAttempt: attempt must be an object');
  const c = normalizeConfig(cfg);
  if (record.status === 'approved') {
    throw new Error('addAttempt: step already approved (terminal)');
  }
  if (record.status === 'exhausted') {
    throw new Error('addAttempt: step rounds-exhausted (terminal)');
  }
  const attempts = Array.isArray(record.attempts) ? record.attempts : [];
  const entry = {
    attempt: attempts.length + 1,
    code: truncate(typeof attempt.code === 'string' ? attempt.code : '', c.maxCodeChars),
    output: truncate(typeof attempt.output === 'string' ? attempt.output : '', c.maxFeedbackChars),
    error: truncate(typeof attempt.error === 'string' ? attempt.error : '', c.maxFeedbackChars),
    source: attempt.source === 'domain-expert' ? 'domain-expert' : 'programmer',
  };
  return {
    ...record,
    attempts: attempts.concat([entry]),
    reviews: Array.isArray(record.reviews) ? record.reviews.slice() : [],
    expertConsultations: Array.isArray(record.expertConsultations)
      ? record.expertConsultations.slice()
      : [],
    status: 'open',
  };
}

/**
 * Pure: record a domain-expert consultation, preserving continuity by routing
 * execution errors back to the same expert thread.
 */
export function addExpertConsultation(record, consultation) {
  if (!isPlainObject(record)) throw new TypeError('addExpertConsultation: record must be an object');
  if (!isPlainObject(consultation)) {
    throw new TypeError('addExpertConsultation: consultation must be an object');
  }
  const threadId =
    (typeof consultation.threadId === 'string' && consultation.threadId) ||
    (typeof record.expertThreadId === 'string' && record.expertThreadId) ||
    'expert-' + record.stepId;
  const list = Array.isArray(record.expertConsultations) ? record.expertConsultations : [];
  const entry = {
    threadId,
    phase: consultation.phase === 'debug' ? 'debug' : 'generate',
    error: typeof consultation.error === 'string' ? consultation.error : '',
  };
  return { ...record, expertThreadId: threadId, expertConsultations: list.concat([entry]) };
}

/**
 * Pure: summarize a record for the evaluation service.
 */
export function summarize(record) {
  if (!isPlainObject(record)) throw new TypeError('summarize: record must be an object');
  const reviews = Array.isArray(record.reviews) ? record.reviews : [];
  const rejections = reviews.filter((r) => r.decision === 'rejected').length;
  return {
    stepId: record.stepId,
    actionUnit: record.actionUnit,
    status: record.status,
    rounds: Number.isInteger(record.rounds) ? record.rounds : 0,
    attempts: Array.isArray(record.attempts) ? record.attempts.length : 0,
    rejections,
    approvedAttempt: record.approvedAttempt,
    expertConsultations: Array.isArray(record.expertConsultations)
      ? record.expertConsultations.length
      : 0,
  };
}

/** Model-visible reviewer packet: current attempt + task history, no same-step feedback. */
function reviewerPacket(record, cfg) {
  const view = buildReviewerContext(record, cfg);
  const lines = [];
  lines.push(
    '【' + name + '】评审请求 review request — step=' + record.stepId +
      (record.actionUnit ? ' unit=' + record.actionUnit : '') +
      ' round=' + (record.rounds + 1) + '/' + cfg.maxReviewRounds,
  );
  lines.push(
    '当前尝试 current attempt #' + (view.currentAttempt ? view.currentAttempt.attempt : 0) + '：',
  );
  lines.push('```');
  lines.push(view.currentAttempt ? view.currentAttempt.code : '(none)');
  lines.push('```');
  if (view.taskHistory.length) {
    lines.push('任务历史（先前尝试，仅代码/输出，不含同一步骤的评审反馈）：');
    for (const item of view.taskHistory) {
      lines.push('- #' + item.attempt + ': ' + oneLine(item.code));
    }
  } else {
    lines.push('任务历史：无。');
  }
  lines.push(
    '请评审当前尝试并给出 approved 或 rejected；rejected 时至少提供 ' +
      cfg.minSuggestions + ' 条 suggestions（最多 ' + cfg.maxSuggestions + ' 条）。',
  );
  lines.push(
    '[评审上下文隔离] 同一步骤此前的评审建议不会提供给评审者（priorReviewsExcluded=true）。',
  );
  return lines.join('\n');
}

/** Model-visible reviser packet: current attempt + prior feedback + caveat. */
function reviserPacket(record, cfg) {
  const view = buildReviserContext(record, cfg);
  const lines = [];
  lines.push(
    '【' + name + '】修订上下文 revision context — step=' + record.stepId +
      (record.actionUnit ? ' unit=' + record.actionUnit : '') +
      ' attempt #' + (view.currentAttempt ? view.currentAttempt.attempt : 0),
  );
  lines.push('当前尝试：');
  lines.push('```');
  lines.push(view.currentAttempt ? view.currentAttempt.code : '(none)');
  lines.push('```');
  const rejected = view.reviews.filter((r) => r.decision === 'rejected');
  if (rejected.length) {
    lines.push('先前评审反馈（按轮次）：');
    for (const review of rejected) {
      for (const suggestion of review.suggestions) {
        lines.push('- round ' + review.round + ' / attempt #' + review.attempt + ': ' + suggestion);
      }
    }
  } else {
    lines.push('先前评审反馈：无。');
  }
  lines.push(view.feedbackCaveat);
  lines.push('请据此修订当前尝试，并把修订后的代码作为新的 attempt 提交。');
  return lines.join('\n');
}

/** Model-visible expert packet: same thread for generate and debug phases. */
function expertPacket(record, consultation) {
  const lines = [];
  lines.push(
    '【' + name + '】领域专家咨询 expert consultation — step=' + record.stepId +
      ' thread=' + consultation.threadId + ' phase=' + consultation.phase,
  );
  if (consultation.error) {
    lines.push('执行错误正文：' + consultation.error);
    lines.push('该错误已路由回同一专家线程（threadId=' + consultation.threadId + '），请沿该线程继续。');
  } else {
    lines.push('生成阶段咨询：请在 threadId=' + consultation.threadId + ' 内继续。');
  }
  return lines.join('\n');
}

/** Model-visible terminal packet: blocks any further review or attempt. */
function closedPacket(record, cfg) {
  const lines = [];
  lines.push(
    '【' + name + '】循环终止 loop closed — step=' + record.stepId + ' status=' + record.status,
  );
  if (record.status === 'approved') {
    lines.push(
      '已批准 approved（attempt #' + record.approvedAttempt + '，rounds=' + record.rounds +
        '）。该步骤不得再提交尝试或评审。',
    );
  } else {
    lines.push(
      '评审轮数已耗尽 exhausted（rounds=' + record.rounds + '/' + cfg.maxReviewRounds +
        '，rejections=' + record.reviews.filter((r) => r.decision === 'rejected').length +
        '）。该步骤不得再提交尝试或评审。',
    );
  }
  return lines.join('\n');
}

function createStore(cfg) {
  const steps = new Map();
  const order = [];
  const events = [];
  const warnings = [];

  function ensure(stepId, actionUnit) {
    let rec = steps.get(stepId);
    if (!rec) {
      rec = createStepRecord(stepId, actionUnit);
      steps.set(stepId, rec);
      order.push(stepId);
    }
    return rec;
  }

  function record(type, data) {
    const full = typeof type === 'string' && type.startsWith(EVENT_PREFIX) ? type : EVENT_PREFIX + type;
    const ev = { type: full, data, at: Date.now() };
    events.push(ev);
    while (events.length > cfg.maxHistoryEntries) events.shift();
    return ev;
  }

  function warn(message) {
    warnings.push({ at: Date.now(), message });
    while (warnings.length > cfg.maxHistoryEntries) warnings.shift();
  }

  return {
    ensure,
    record,
    warn,
    get(stepId) {
      return steps.get(stepId) || null;
    },
    list() {
      return order.map((id) => summarize(steps.get(id)));
    },
    events() {
      return events.map((e) => ({ type: e.type, data: e.data }));
    },
    warnings() {
      return warnings.slice();
    },
    set(stepId, rec) {
      steps.set(stepId, rec);
      if (!order.includes(stepId)) order.push(stepId);
    },
  };
}

/** Read the service a previous apply already provided, if any. */
function existingService(ctx) {
  try {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(SERVICE_KEY);
      if (found) return found;
    }
  } catch {
    // A context without service reflection is a fresh registration target.
  }
  return undefined;
}

/**
 * Resolve the host's own `@deepseek-ai/dsh-session` entry point through the
 * cordis Loader service. `appendPluginRecord` is the SDK-owned path that
 * produces an ignorable, replayable record with a validated name and real seq;
 * a second copy of the package would not be the instance that owns the live
 * session, so there is deliberately no fallback import here.
 */
async function loadSessionSdk(ctx) {
  if (!ctx || !ctx.loader || typeof ctx.loader.import !== 'function') {
    throw new Error(name + ': ctx.loader.import is required to load ' + SESSION_SDK);
  }
  const sdk = await ctx.loader.import(SESSION_SDK);
  if (!sdk || typeof sdk.appendPluginRecord !== 'function') {
    throw new Error(name + ': ' + SESSION_SDK + ' must export appendPluginRecord');
  }
  return sdk;
}

export async function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  const existing = existingService(ctx);
  // An async apply must resolve to no effect: cordis collects a non-function
  // resolution as an invalid effect. The service is published via ctx.provide.
  if (existing) return undefined;

  const sdk = await loadSessionSdk(ctx);
  const appendRecord = sdk.appendPluginRecord;

  const cfg = normalizeConfig(config);
  const store = createStore(cfg);
  const delivered = new Set();
  let lastSession;

  function rememberSession(session) {
    if (session && typeof session.append === 'function') lastSession = session;
    return session || lastSession;
  }

  /**
   * Write one loop instruction onto the real model-visible surface.
   * `agent.inject` queues it for the next pre-step (native Agent extension);
   * a bare session receives a `user/message` event as the fallback.
   */
  function deliver(session, key, text) {
    if (typeof text !== 'string' || !text) return null;
    const dedupe = typeof key === 'string' && key;
    if (dedupe && delivered.has(dedupe)) return null;
    const target = rememberSession(session);
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    };
    let agent;
    try {
      if (target && ctx.agents && typeof ctx.agents.get === 'function') {
        agent = ctx.agents.get(target.id);
      }
    } catch {
      agent = undefined;
    }
    if (agent && typeof agent.inject === 'function') {
      try {
        agent.inject(message);
        if (dedupe) delivered.add(dedupe);
        return 'agent';
      } catch (error) {
        store.warn('agent.inject failed for ' + (target && target.id) + ': ' + String(error));
      }
    }
    if (target && typeof target.append === 'function') {
      try {
        target.append('user/message', message);
        if (dedupe) delivered.add(dedupe);
        return 'session';
      } catch (error) {
        store.warn('session.append(user/message) failed: ' + String(error));
      }
    }
    return null;
  }

  function publish(session, kind, data) {
    const payload = { ...data, at: Date.now() };
    const target = rememberSession(session);
    if (
      !target ||
      typeof target.append !== 'function' ||
      typeof target.id !== 'string' ||
      !target.id
    ) {
      throw new Error(
        name + ': cannot persist ' + kind + ' state: a real session is required for replayable plugin records',
      );
    }
    // SDK-owned durable channel: stamps `ignorable: true`, assigns a real seq
    // and validates the `plugin:` type. Deliberately not wrapped in try/catch:
    // a broken durable channel must surface instead of losing review state.
    appendRecord(target, PLUGIN_RECORD_PREFIX + '/' + kind, payload);
    // Mirror the committed record for svc.events(); this copy stays in-process.
    return store.record(kind, payload);
  }

  const service = {
    name,
    config: { ...cfg },
    beginStep(stepId, actionUnit) {
      const rec = store.ensure(stepId, actionUnit);
      return summarize(rec);
    },
    submitAttempt(stepId, attempt, session) {
      const rec = store.ensure(stepId);
      const next = addAttempt(rec, attempt, cfg);
      const entry = next.attempts[next.attempts.length - 1];
      publish(session, 'attempt', {
        stepId,
        attempt: entry.attempt,
        source: entry.source,
        code: entry.code,
      });
      store.set(stepId, next);
      deliver(session, 'review:' + stepId + ':' + entry.attempt, reviewerPacket(next, cfg));
      if (next.reviews.some((r) => r.decision === 'rejected')) {
        deliver(session, 'revise:' + stepId + ':' + entry.attempt, reviserPacket(next, cfg));
      }
      return summarize(next);
    },
    reviewerContext(stepId) {
      const rec = store.get(stepId);
      if (!rec) throw new Error('reviewerContext: unknown step ' + stepId);
      return buildReviewerContext(rec, cfg);
    },
    reviserContext(stepId) {
      const rec = store.get(stepId);
      if (!rec) throw new Error('reviserContext: unknown step ' + stepId);
      return buildReviserContext(rec, cfg);
    },
    submitReview(stepId, review, session) {
      const rec = store.get(stepId);
      if (!rec) throw new Error('submitReview: unknown step ' + stepId);
      const next = applyReview(rec, review, cfg);
      const last = next.reviews[next.reviews.length - 1];
      publish(session, 'review', {
        stepId,
        decision: last.decision,
        round: last.round,
        suggestions: last.suggestions.length,
        status: next.status,
        approvedAttempt: next.approvedAttempt,
      });
      store.set(stepId, next);
      if (last.decision === 'approved' || next.status === 'exhausted') {
        deliver(session, 'closed:' + stepId, closedPacket(next, cfg));
      } else {
        deliver(session, 'revise:' + stepId + ':' + last.round, reviserPacket(next, cfg));
      }
      return summarize(next);
    },
    /** Ask the host-facing loop to show the reviewer packet for the latest attempt. */
    requestReview(stepId, session) {
      const rec = store.get(stepId);
      if (!rec) throw new Error('requestReview: unknown step ' + stepId);
      const gate = canReview(rec, cfg);
      if (!gate.allowed) {
        throw new Error('requestReview: review not permitted (' + gate.reason + ')');
      }
      const attemptNo = rec.attempts.length ? rec.attempts[rec.attempts.length - 1].attempt : 0;
      deliver(session, 'review:' + stepId + ':' + attemptNo, reviewerPacket(rec, cfg));
      return summarize(rec);
    },
    consultExpert(stepId, consultation, session) {
      const rec = store.ensure(stepId);
      const next = addExpertConsultation(rec, consultation || {});
      const last = next.expertConsultations[next.expertConsultations.length - 1];
      publish(session, 'expert', {
        stepId,
        threadId: last.threadId,
        phase: last.phase,
        error: last.error,
      });
      store.set(stepId, next);
      deliver(
        session,
        'expert:' + stepId + ':' + last.phase,
        expertPacket(next, last),
      );
      return summarize(next);
    },
    canReview(stepId) {
      const rec = store.get(stepId);
      if (!rec) throw new Error('canReview: unknown step ' + stepId);
      return canReview(rec, cfg);
    },
    summary(stepId) {
      const rec = store.get(stepId);
      return rec ? summarize(rec) : null;
    },
    steps() {
      return store.list();
    },
    events() {
      return store.events();
    },
    warnings() {
      return store.warnings();
    },
  };

  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(SERVICE_KEY, service);
    } catch (error) {
      const fallback = existingService(ctx);
      if (fallback) return undefined;
      throw error;
    }
  }

  if (typeof ctx.on === 'function') {
    // Observe the real session boundary without re-entering an append publication.
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      if (event.type === 'step/end' && event.data && typeof event.data === 'object') {
        store.record('step-end', {
          turn: event.data.turn,
          step: event.data.step,
          openSteps: store
            .list()
            .filter((s) => s.status === 'open')
            .map((s) => s.stepId),
          at: Date.now(),
        });
      }
    });
  }

  // cordis collects the promise an async apply returns as an effect; resolving
  // to the service object would be rejected as a non-function effect.
  return undefined;
}

export default { name, inject, apply };