// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dxd-step-loop';
export const inject = ['systemPrompt'];

export const STEP_KIND = Object.freeze({ LLM: 'LLM', EXTERNAL: 'EXTERNAL' });
export const LOOP_STATUS = Object.freeze({
  RUNNING: 'running',
  AWAITING_EXTERNAL: 'awaiting-external',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
});

const MAX_STEPS_DEFAULT = 12;
const MAX_REPEAT_DEFAULT = 2;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeText(v) {
  return String(v).trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * 纯逻辑：对一个问题分类。
 * 规则：显式 kind 优先；否则按 externalHints 关键词命中判定为 EXTERNAL。
 * 返回 { kind, reason }。非法输入抛错。
 */
export function classifyQuestion(question, options = {}) {
  if (!isNonEmptyString(question)) {
    throw new TypeError('classifyQuestion: question must be a non-empty string');
  }
  const { kind, externalHints = [] } = options;
  if (kind !== undefined) {
    if (kind !== STEP_KIND.LLM && kind !== STEP_KIND.EXTERNAL) {
      throw new TypeError(`classifyQuestion: invalid kind ${String(kind)}`);
    }
    return { kind, reason: 'explicit-kind' };
  }
  if (!Array.isArray(externalHints)) {
    throw new TypeError('classifyQuestion: externalHints must be an array');
  }
  const q = normalizeText(question);
  for (const hint of externalHints) {
    if (!isNonEmptyString(hint)) continue;
    if (q.includes(normalizeText(hint))) {
      return { kind: STEP_KIND.EXTERNAL, reason: `hint:${hint}` };
    }
  }
  return { kind: STEP_KIND.LLM, reason: 'default-llm' };
}

/**
 * 纯逻辑：最小化外部介入的策略评分。
 * 同等正确性下外部请求越少分越高；不正确直接 0。
 * 返回数值，非法输入抛错。
 */
export function scoreStrategy({ correct, externalRequests, gamma = 10 } = {}) {
  if (typeof correct !== 'boolean') {
    throw new TypeError('scoreStrategy: correct must be boolean');
  }
  if (!Number.isInteger(externalRequests) || externalRequests < 0) {
    throw new TypeError('scoreStrategy: externalRequests must be a non-negative integer');
  }
  if (typeof gamma !== 'number' || !Number.isFinite(gamma) || gamma <= 1) {
    throw new TypeError('scoreStrategy: gamma must be a finite number > 1');
  }
  if (!correct) return 0;
  return gamma ** -externalRequests;
}

/**
 * 纯逻辑：比较两个策略，返回更优者索引（0 或 1）。
 * 分数相同则返回 -1 表示并列。
 */
export function pickBetterStrategy(a, b) {
  const sa = scoreStrategy(a);
  const sb = scoreStrategy(b);
  if (sa === sb) return -1;
  return sa > sb ? 0 : 1;
}

/**
 * 纯逻辑：从步骤列表汇总最终结论，带步骤编号。
 * steps: [{ index, kind, question, answer }]
 */
export function summarizeSteps(steps) {
  if (!Array.isArray(steps)) {
    throw new TypeError('summarizeSteps: steps must be an array');
  }
  const lines = [];
  for (const s of steps) {
    if (!s || typeof s !== 'object') {
      throw new TypeError('summarizeSteps: each step must be an object');
    }
    const idx = Number.isInteger(s.index) ? s.index : lines.length + 1;
    const kind = s.kind === STEP_KIND.EXTERNAL ? 'EXTERNAL' : 'LLM';
    const q = isNonEmptyString(s.question) ? s.question.trim() : '(no question)';
    const a = isNonEmptyString(s.answer) ? s.answer.trim() : '(unanswered)';
    lines.push(`[Step ${idx}][${kind}] Q: ${q} | A: ${a}`);
  }
  return lines.join('\n');
}

/**
 * 纯逻辑：判断是否应停止循环。
 * 传入 nextQuestion 时按“即将执行的这一步”前瞻计数，
 * 保证第 maxRepeat+1 次重复提问在任何状态变更之前被拒绝。
 * 返回 { stop: boolean, reason }。
 */
export function shouldStop(state, limits = {}, nextQuestion) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('shouldStop: state must be an object');
  }
  const maxSteps = Number.isInteger(limits.maxSteps) ? limits.maxSteps : MAX_STEPS_DEFAULT;
  const maxRepeat = Number.isInteger(limits.maxRepeat) ? limits.maxRepeat : MAX_REPEAT_DEFAULT;
  if (state.status === LOOP_STATUS.COMPLETED) return { stop: true, reason: 'completed' };
  if (state.status === LOOP_STATUS.ABORTED) return { stop: true, reason: 'aborted' };
  if (state.steps.length >= maxSteps) return { stop: true, reason: 'max-steps' };
  const counts = new Map();
  for (const s of state.steps) {
    const key = normalizeText((s && s.question) || '');
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  if (isNonEmptyString(nextQuestion)) {
    const key = normalizeText(nextQuestion);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  for (const count of counts.values()) {
    if (count > maxRepeat) return { stop: true, reason: 'repeated-question' };
  }
  return { stop: false, reason: 'continue' };
}

/**
 * 创建步进循环状态机（纯逻辑，不依赖 ctx）。
 */
export function createStepLoop(options = {}) {
  const {
    goal = '',
    externalHints = [],
    maxSteps = MAX_STEPS_DEFAULT,
    maxRepeat = MAX_REPEAT_DEFAULT,
  } = options;
  if (!isNonEmptyString(goal)) {
    throw new TypeError('createStepLoop: goal must be a non-empty string');
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new TypeError('createStepLoop: maxSteps must be an integer >= 1');
  }
  if (!Number.isInteger(maxRepeat) || maxRepeat < 1) {
    throw new TypeError('createStepLoop: maxRepeat must be an integer >= 1');
  }
  const state = {
    id: randomUUID(),
    goal: goal.trim(),
    status: LOOP_STATUS.RUNNING,
    steps: [],
    pendingExternal: null,
    finalSummary: null,
    diagnostics: [],
  };
  const limits = { maxSteps, maxRepeat };

  function pushDiagnostic(code, detail) {
    state.diagnostics.push({ code, detail, at: state.steps.length });
  }

  function beginStep({ thinking, question, kind } = {}) {
    if (state.status !== LOOP_STATUS.RUNNING) {
      throw new Error(`beginStep: loop is ${state.status}`);
    }
    if (!isNonEmptyString(thinking)) {
      throw new TypeError('beginStep: thinking must be a non-empty string');
    }
    if (!isNonEmptyString(question)) {
      throw new TypeError('beginStep: question must be a non-empty string');
    }
    const last = state.steps[state.steps.length - 1];
    if (last && last.answer === null) {
      throw new Error('beginStep: loop already has an unanswered step');
    }
    const stop = shouldStop(state, limits, question);
    if (stop.stop) {
      pushDiagnostic('stop-before-step', stop.reason);
      throw new Error(`beginStep: loop should stop (${stop.reason})`);
    }
    const cls = classifyQuestion(question, { kind, externalHints });
    const step = {
      index: state.steps.length + 1,
      thinking: thinking.trim(),
      question: question.trim(),
      kind: cls.kind,
      classifyReason: cls.reason,
      answer: null,
      externalRequest: null,
    };
    state.steps.push(step);
    if (cls.kind === STEP_KIND.EXTERNAL) {
      step.externalRequest = {
        id: randomUUID(),
        question: step.question,
        status: 'pending',
      };
      state.pendingExternal = step.externalRequest;
      state.status = LOOP_STATUS.AWAITING_EXTERNAL;
    }
    return { ...step };
  }

  function answerLlm({ answer } = {}) {
    if (state.status !== LOOP_STATUS.RUNNING) {
      throw new Error(`answerLlm: loop is ${state.status}`);
    }
    const step = state.steps[state.steps.length - 1];
    if (!step) throw new Error('answerLlm: no active step');
    if (step.kind !== STEP_KIND.LLM) {
      throw new Error('answerLlm: active step is not an LLM step');
    }
    if (step.answer !== null) throw new Error('answerLlm: step already answered');
    if (!isNonEmptyString(answer)) {
      throw new TypeError('answerLlm: answer must be a non-empty string');
    }
    step.answer = answer.trim();
    return { ...step };
  }

  function resolveExternal({ requestId, result } = {}) {
    if (state.status !== LOOP_STATUS.AWAITING_EXTERNAL) {
      throw new Error(`resolveExternal: loop is ${state.status}`);
    }
    const pending = state.pendingExternal;
    if (!pending) throw new Error('resolveExternal: no pending external request');
    if (requestId !== undefined && requestId !== pending.id) {
      throw new Error('resolveExternal: requestId mismatch');
    }
    if (!isNonEmptyString(result)) {
      throw new TypeError('resolveExternal: result must be a non-empty string');
    }
    const step = state.steps[state.steps.length - 1];
    step.answer = result.trim();
    pending.status = 'resolved';
    state.pendingExternal = null;
    state.status = LOOP_STATUS.RUNNING;
    return { ...step };
  }

  function complete({ summary } = {}) {
    if (state.status === LOOP_STATUS.COMPLETED) {
      throw new Error('complete: already completed');
    }
    if (state.status === LOOP_STATUS.AWAITING_EXTERNAL) {
      throw new Error('complete: cannot complete while awaiting external result');
    }
    const unanswered = state.steps.filter((s) => s.answer === null);
    if (unanswered.length > 0) {
      throw new Error('complete: there are unanswered steps');
    }
    const body = isNonEmptyString(summary) ? summary.trim() : summarizeSteps(state.steps);
    state.finalSummary = body;
    state.status = LOOP_STATUS.COMPLETED;
    return { summary: body, steps: state.steps.length };
  }

  function abort({ reason } = {}) {
    if (state.status === LOOP_STATUS.COMPLETED) {
      throw new Error('abort: already completed');
    }
    state.status = LOOP_STATUS.ABORTED;
    pushDiagnostic('aborted', isNonEmptyString(reason) ? reason.trim() : 'unspecified');
    return { status: state.status };
  }

  function snapshot() {
    return {
      id: state.id,
      goal: state.goal,
      status: state.status,
      stepCount: state.steps.length,
      pendingExternal: state.pendingExternal ? { ...state.pendingExternal } : null,
      finalSummary: state.finalSummary,
      diagnostics: state.diagnostics.map((d) => ({ ...d })),
      steps: state.steps.map((s) => ({ ...s })),
    };
  }

  return { beginStep, answerLlm, resolveExternal, complete, abort, snapshot, limits };
}

/**
 * 渲染当前循环状态为 prompt 文本（纯逻辑）。
 */
export function renderLoopContext(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new TypeError('renderLoopContext: snapshot must be an object');
  }
  const lines = [
    `Goal: ${snapshot.goal}`,
    `Status: ${snapshot.status}`,
    `Steps taken: ${snapshot.stepCount}`,
  ];
  if (snapshot.pendingExternal) {
    lines.push(`Pending external request: ${snapshot.pendingExternal.question}`);
  }
  if (snapshot.finalSummary) {
    lines.push('Final summary:', snapshot.finalSummary);
  }
  if (snapshot.diagnostics.length > 0) {
    lines.push('Diagnostics:', ...snapshot.diagnostics.map((d) => `- ${d.code}: ${d.detail}`));
  }
  return lines.join('\n');
}

/**
 * 插件入口：注册编排扩展服务与 prompt section。
 * 不替换 AgentFactory，不注册第二个 agent-loop。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply: ctx is required');
  }
  const externalHints = Array.isArray(config.externalHints) ? config.externalHints : [];
  const maxSteps = Number.isInteger(config.maxSteps) ? config.maxSteps : MAX_STEPS_DEFAULT;
  const maxRepeat = Number.isInteger(config.maxRepeat) ? config.maxRepeat : MAX_REPEAT_DEFAULT;

  const loops = new Map();

  const service = {
    create({ goal } = {}) {
      const loop = createStepLoop({ goal, externalHints, maxSteps, maxRepeat });
      loops.set(loop.snapshot().id, loop);
      return loop;
    },
    get(id) {
      return loops.get(id) || null;
    },
    list() {
      return [...loops.values()].map((l) => l.snapshot());
    },
    classify(question, options = {}) {
      return classifyQuestion(question, { externalHints, ...options });
    },
    score: scoreStrategy,
    summarize: summarizeSteps,
    render: renderLoopContext,
  };

  ctx.provide('dxdStepLoop', service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'dxd-step-loop',
      order: 60,
      text: () => {
        const active = [...loops.values()]
          .map((l) => l.snapshot())
          .filter((s) => s.status !== LOOP_STATUS.COMPLETED && s.status !== LOOP_STATUS.ABORTED);
        if (active.length === 0) {
          return 'Step-loop orchestration: no active loop. When driving a multi-step task, record deep thinking, then one question per step; classify as LLM (answer yourself) or EXTERNAL (request tool/approval), and minimize external requests.';
        }
        return [
          'Step-loop orchestration (active loops):',
          ...active.map((s) => renderLoopContext(s)),
        ].join('\n');
      },
    });
  }

  return service;
}

export default { name, inject, apply };
