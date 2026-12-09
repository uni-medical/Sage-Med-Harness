// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugagent-idea-space-orchestration';

export const inject = ['systemPrompt'];

const SERVICE_KEY = 'drugagentIdeaSpace';
const SECTION_NAME = 'drugagent-idea-space';

const DEFAULT_MAX_ITERATIONS = 8;
const DEFAULT_K = 5;
const DEFAULT_STRATEGY = 'untried-first';
const VALID_STRATEGIES = new Set(['sequential', 'best-first', 'untried-first']);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function normalizeIdea(raw, index) {
  if (typeof raw === 'string') {
    assertNonEmptyString(raw, `ideas[${index}]`);
    return { id: `idea-${index}`, text: raw.trim(), status: 'pending', score: null, attempts: 0, failureReason: null };
  }
  if (!isPlainObject(raw)) {
    throw new TypeError(`ideas[${index}] must be a string or object`);
  }
  assertNonEmptyString(raw.text, `ideas[${index}].text`);
  const id = raw.id === undefined ? `idea-${index}` : raw.id;
  assertNonEmptyString(id, `ideas[${index}].id`);
  return {
    id,
    text: raw.text.trim(),
    status: 'pending',
    score: null,
    attempts: 0,
    failureReason: null,
  };
}

/**
 * 创建一次 idea-space 搜索会话状态。纯函数，不修改入参。
 */
export function createIdeaSpace({ taskDescription, ideas, k = DEFAULT_K, maxIterations = DEFAULT_MAX_ITERATIONS, strategy = DEFAULT_STRATEGY } = {}) {
  assertNonEmptyString(taskDescription, 'taskDescription');
  if (!Array.isArray(ideas) || ideas.length === 0) {
    throw new TypeError('ideas must be a non-empty array');
  }
  assertNonNegativeInt(k, 'k');
  if (k === 0) {
    throw new RangeError('k must be >= 1');
  }
  assertNonNegativeInt(maxIterations, 'maxIterations');
  if (maxIterations === 0) {
    throw new RangeError('maxIterations must be >= 1');
  }
  if (!VALID_STRATEGIES.has(strategy)) {
    throw new RangeError(`strategy must be one of ${[...VALID_STRATEGIES].join(', ')}`);
  }

  const normalized = ideas.map(normalizeIdea);
  const seen = new Set();
  for (const idea of normalized) {
    if (seen.has(idea.id)) {
      throw new RangeError(`duplicate idea id: ${idea.id}`);
    }
    seen.add(idea.id);
  }

  const capped = normalized.slice(0, k);

  return {
    sessionId: randomUUID(),
    taskDescription: taskDescription.trim(),
    k,
    maxIterations,
    strategy,
    iteration: 0,
    ideas: capped,
    history: [],
    finished: false,
    finalIdeaId: null,
  };
}

function cloneState(state) {
  return {
    ...state,
    ideas: state.ideas.map((i) => ({ ...i })),
    history: state.history.map((h) => ({ ...h })),
  };
}

function pickCandidate(state) {
  const pending = state.ideas.filter((i) => i.status === 'pending');
  if (pending.length === 0) return null;
  if (state.strategy === 'sequential') {
    return pending[0];
  }
  if (state.strategy === 'best-first') {
    const scored = pending.filter((i) => typeof i.score === 'number');
    if (scored.length > 0) {
      return scored.reduce((a, b) => (b.score > a.score ? b : a));
    }
    return pending[0];
  }
  // untried-first: 优先尝试 attempts 最少的想法，平局按原顺序
  return pending.reduce((a, b) => (b.attempts < a.attempts ? b : a));
}

/**
 * 选择下一个要交给 Instructor 的想法。返回 {done:true, reason} 或 {done:false, idea}。
 */
export function selectNextIdea(state) {
  if (!isPlainObject(state) || !Array.isArray(state.ideas)) {
    throw new TypeError('state must be an idea-space state');
  }
  if (state.finished) {
    return { done: true, reason: 'finished' };
  }
  if (state.iteration >= state.maxIterations) {
    return { done: true, reason: 'max-iterations' };
  }
  const candidate = pickCandidate(state);
  if (!candidate) {
    return { done: true, reason: 'no-pending-ideas' };
  }
  return { done: false, idea: { ...candidate } };
}

/**
 * 应用一次 Instructor 报告，返回新的状态（不修改入参）。
 * report: { ideaId, success:boolean, score?:number, failureReason?:string }
 */
export function applyReport(state, report) {
  if (!isPlainObject(state) || !Array.isArray(state.ideas)) {
    throw new TypeError('state must be an idea-space state');
  }
  if (state.finished) {
    throw new Error('cannot apply report to a finished idea-space');
  }
  if (!isPlainObject(report)) {
    throw new TypeError('report must be an object');
  }
  assertNonEmptyString(report.ideaId, 'report.ideaId');
  if (typeof report.success !== 'boolean') {
    throw new TypeError('report.success must be a boolean');
  }
  if (report.score !== undefined && report.score !== null) {
    if (typeof report.score !== 'number' || Number.isNaN(report.score)) {
      throw new TypeError('report.score must be a finite number when provided');
    }
  }
  if (report.failureReason !== undefined && report.failureReason !== null) {
    assertNonEmptyString(report.failureReason, 'report.failureReason');
  }

  const next = cloneState(state);
  const idea = next.ideas.find((i) => i.id === report.ideaId);
  if (!idea) {
    throw new RangeError(`unknown idea id: ${report.ideaId}`);
  }
  if (idea.status !== 'pending') {
    throw new Error(`idea ${report.ideaId} is not pending (status=${idea.status})`);
  }

  idea.attempts += 1;
  if (report.success) {
    idea.status = 'succeeded';
    idea.score = typeof report.score === 'number' ? report.score : null;
    idea.failureReason = null;
  } else {
    idea.status = 'failed';
    idea.score = null;
    idea.failureReason = report.failureReason ? report.failureReason.trim() : 'unspecified';
  }

  next.iteration += 1;
  next.history.push({
    iteration: next.iteration,
    ideaId: idea.id,
    success: report.success,
    score: idea.score,
    failureReason: idea.failureReason,
  });

  if (next.iteration >= next.maxIterations) {
    next.finished = true;
    next.finalIdeaId = pickBestIdeaId(next);
  } else if (next.ideas.every((i) => i.status !== 'pending')) {
    next.finished = true;
    next.finalIdeaId = pickBestIdeaId(next);
  }

  return next;
}

/**
 * 选出最优想法：优先成功且有分数者中分数最高；否则第一个成功者；否则 null。
 */
export function pickBestIdeaId(state) {
  if (!isPlainObject(state) || !Array.isArray(state.ideas)) {
    throw new TypeError('state must be an idea-space state');
  }
  const succeeded = state.ideas.filter((i) => i.status === 'succeeded');
  if (succeeded.length === 0) return null;
  const scored = succeeded.filter((i) => typeof i.score === 'number');
  if (scored.length > 0) {
    return scored.reduce((a, b) => (b.score > a.score ? b : a)).id;
  }
  return succeeded[0].id;
}

/**
 * 汇总一次搜索的最终结果。
 */
export function summarize(state) {
  if (!isPlainObject(state) || !Array.isArray(state.ideas)) {
    throw new TypeError('state must be an idea-space state');
  }
  const bestId = state.finalIdeaId ?? pickBestIdeaId(state);
  const best = bestId ? state.ideas.find((i) => i.id === bestId) ?? null : null;
  return {
    sessionId: state.sessionId,
    finished: state.finished,
    iterations: state.iteration,
    maxIterations: state.maxIterations,
    strategy: state.strategy,
    counts: {
      pending: state.ideas.filter((i) => i.status === 'pending').length,
      succeeded: state.ideas.filter((i) => i.status === 'succeeded').length,
      failed: state.ideas.filter((i) => i.status === 'failed').length,
    },
    finalIdea: best ? { id: best.id, text: best.text, score: best.score } : null,
    history: state.history.map((h) => ({ ...h })),
  };
}

/**
 * 驱动一次完整循环：executor 为 async (idea, ctx) => report。
 * 返回最终状态。executor 抛错时按失败报告处理（failureReason 取错误消息）。
 */
export async function runIdeaSpace(state, executor, { signal } = {}) {
  if (typeof executor !== 'function') {
    throw new TypeError('executor must be a function');
  }
  let current = state;
  while (true) {
    if (signal && signal.aborted) {
      throw new Error('idea-space run aborted');
    }
    const next = selectNextIdea(current);
    if (next.done) {
      if (!current.finished) {
        current = { ...cloneState(current), finished: true, finalIdeaId: pickBestIdeaId(current) };
      }
      return current;
    }
    let report;
    try {
      report = await executor(next.idea, current);
    } catch (err) {
      report = { ideaId: next.idea.id, success: false, failureReason: err && err.message ? String(err.message) : 'executor-error' };
    }
    if (!isPlainObject(report) || report.ideaId !== next.idea.id) {
      report = { ideaId: next.idea.id, success: false, failureReason: 'invalid-report' };
    }
    current = applyReport(current, report);
  }
}

function renderPromptSection(state) {
  const lines = [
    'Idea-space orchestration is active (DrugAgent-style planner/instructor loop, deterministic adaptation).',
    `Task: ${state.taskDescription}`,
    `Strategy: ${state.strategy}; iteration ${state.iteration}/${state.maxIterations}; K=${state.k}`,
    'Candidate ideas:',
  ];
  for (const idea of state.ideas) {
    const score = typeof idea.score === 'number' ? ` score=${idea.score}` : '';
    const reason = idea.failureReason ? ` reason=${idea.failureReason}` : '';
    lines.push(`- [${idea.status}] ${idea.id}: ${idea.text}${score}${reason}`);
  }
  const next = selectNextIdea(state);
  if (next.done) {
    const best = state.finalIdeaId ?? pickBestIdeaId(state);
    lines.push(`Search complete (${next.reason}). Final idea: ${best ?? 'none'}.`);
  } else {
    lines.push(`Next idea to evaluate: ${next.idea.id} — ${next.idea.text}`);
  }
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const defaultK = cfg.k === undefined ? DEFAULT_K : cfg.k;
  const defaultMaxIterations = cfg.maxIterations === undefined ? DEFAULT_MAX_ITERATIONS : cfg.maxIterations;
  const defaultStrategy = cfg.strategy === undefined ? DEFAULT_STRATEGY : cfg.strategy;

  // 校验配置，避免运行期才暴露错误
  assertNonNegativeInt(defaultK, 'config.k');
  if (defaultK === 0) throw new RangeError('config.k must be >= 1');
  assertNonNegativeInt(defaultMaxIterations, 'config.maxIterations');
  if (defaultMaxIterations === 0) throw new RangeError('config.maxIterations must be >= 1');
  if (!VALID_STRATEGIES.has(defaultStrategy)) {
    throw new RangeError(`config.strategy must be one of ${[...VALID_STRATEGIES].join(', ')}`);
  }

  const sessions = new Map();

  const service = {
    create(input = {}) {
      const state = createIdeaSpace({
        taskDescription: input.taskDescription,
        ideas: input.ideas,
        k: input.k === undefined ? defaultK : input.k,
        maxIterations: input.maxIterations === undefined ? defaultMaxIterations : input.maxIterations,
        strategy: input.strategy === undefined ? defaultStrategy : input.strategy,
      });
      sessions.set(state.sessionId, state);
      return summarize(state);
    },
    get(sessionId) {
      const state = sessions.get(sessionId);
      return state ? summarize(state) : null;
    },
    next(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) throw new RangeError(`unknown idea-space session: ${sessionId}`);
      return selectNextIdea(state);
    },
    report(sessionId, report) {
      const state = sessions.get(sessionId);
      if (!state) throw new RangeError(`unknown idea-space session: ${sessionId}`);
      const next = applyReport(state, report);
      sessions.set(sessionId, next);
      return summarize(next);
    },
    async run(sessionId, executor, options) {
      const state = sessions.get(sessionId);
      if (!state) throw new RangeError(`unknown idea-space session: ${sessionId}`);
      const final = await runIdeaSpace(state, executor, options);
      sessions.set(sessionId, final);
      return summarize(final);
    },
    promptSection(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) throw new RangeError(`unknown idea-space session: ${sessionId}`);
      return renderPromptSection(state);
    },
    dispose(sessionId) {
      return sessions.delete(sessionId);
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: SECTION_NAME,
      order: 40,
      text: () => {
        const active = [...sessions.values()].filter((s) => !s.finished);
        if (active.length === 0) return '';
        return active.map((s) => renderPromptSection(s)).join('\n\n');
      },
    });
  }

  return service;
}

export default { name, inject, apply };
