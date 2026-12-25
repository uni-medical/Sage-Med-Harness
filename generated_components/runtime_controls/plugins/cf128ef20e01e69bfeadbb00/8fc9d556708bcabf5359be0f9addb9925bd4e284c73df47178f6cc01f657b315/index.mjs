// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biomaster-orchestration';
export const inject = ['agents'];

export const DEFAULT_MAX_DEBUG_ATTEMPTS = 5;
export const DEFAULT_MAX_AUTO_TURNS = 12;

const SESSIONS = new Map();
const AGENTS = new Set();

function sessionOf(agent) {
  return agent?.session ?? agent?.ctx?.session ?? agent?.id ?? 'unknown';
}
function stateFor(sessionId) {
  let st = SESSIONS.get(sessionId);
  if (!st) {
    st = { plans: new Map(), currentStep: null, autoTurns: 0 };
    SESSIONS.set(sessionId, st);
  }
  return st;
}

// 纯函数：初始化一份计划状态
export function initPlanState(plan) {
  const steps = Array.isArray(plan) ? plan : [];
  const state = new Map();
  steps.forEach((s, i) => {
    const id = typeof s === 'string' ? s : (s?.id ?? `step-${i}`);
    const step = {
      id,
      name: typeof s === 'string' ? s : (s?.name ?? id),
      status: 'pending',
      attempts: 0,
      output: null,
      error: null,
    };
    state.set(id, step);
  });
  return state;
}

// 纯函数：校验输出是否符合计划预期（存在且非空）
export function checkStepOutput(expected, output) {
  if (!output || typeof output !== 'object') {
    return { ok: false, reason: 'output missing' };
  }
  if (output.exists === false) return { ok: false, reason: 'output file missing' };
  if (output.empty === true || output.text === '' || output.size === 0) {
    return { ok: false, reason: 'output empty' };
  }
  if (expected?.name && output.name && output.name !== expected.name) {
    return { ok: false, reason: `output name mismatch: ${output.name}` };
  }
  return { ok: true, reason: 'ok' };
}

// 纯函数：处理某一步的输出，返回状态转移与下一步动作
export function stepTransition(planState, stepId, output, opts = {}) {
  const maxDebug = opts.maxDebugAttempts ?? DEFAULT_MAX_DEBUG_ATTEMPTS;
  const step = planState.get(stepId);
  if (!step) return { ok: false, action: 'error', reason: `unknown step ${stepId}` };
  const expected = opts.expected ?? null;
  const check = checkStepOutput(expected, output);
  let action;
  let nextStepId = null;
  if (check.ok) {
    step.status = 'succeeded';
    step.output = output;
    step.error = null;
    action = 'advance';
  } else {
    step.status = 'failed';
    step.error = check.reason;
    if (step.attempts < maxDebug) {
      step.attempts += 1;
      action = 'retry';
    } else {
      step.status = 'failed_final';
      action = 'terminate';
    }
  }
  if (action === 'advance' || action === 'terminate') {
    const ids = Array.from(planState.keys());
    const idx = ids.indexOf(stepId);
    nextStepId = idx >= 0 && idx + 1 < ids.length ? ids[idx + 1] : null;
  }
  return {
    ok: true,
    stepId,
    action,
    status: step.status,
    attempts: step.attempts,
    nextStepId,
    reason: check.reason,
  };
}

// 纯函数：推进到下一步并重置当前指针
export function advancePointer(planState, nextStepId) {
  const step = nextStepId ? planState.get(nextStepId) : null;
  if (step) step.status = 'working';
  return nextStepId;
}

// 纯函数：判断是否允许自动触发下一回合
export function canAutoTurn(state, maxAutoTurns = DEFAULT_MAX_AUTO_TURNS) {
  return (state?.autoTurns ?? 0) < maxAutoTurns;
}

// 纯函数：把 turn/end 事件转换为干预决策
export function decideOnTurnEnd(state, event, opts = {}) {
  const maxDebug = opts.maxDebugAttempts ?? DEFAULT_MAX_DEBUG_ATTEMPTS;
  const maxAutoTurns = opts.maxAutoTurns ?? DEFAULT_MAX_AUTO_TURNS;
  const stepId = state.currentStep;
  if (!stepId) return { action: 'none', reason: 'no active step' };
  const step = state.plans.get(stepId);
  if (!step) return { action: 'none', reason: 'step not in plan' };
  const output = event?.data?.output ?? event?.output ?? null;
  if (event?.type !== 'turn/end') {
    return { action: 'none', reason: 'not turn/end' };
  }
  const res = stepTransition(state.plans, stepId, output, {
    expected: step.expected ?? null,
    maxDebugAttempts: maxDebug,
  });
  if (res.action === 'retry') {
    if (!canAutoTurn(state, maxAutoTurns)) {
      return { action: 'stop', reason: 'autoturn limit reached', stepId, attempts: step.attempts };
    }
    state.autoTurns += 1;
    return { action: 'retry', stepId, attempts: step.attempts, prompt: makeDebugPrompt(step, res.reason) };
  }
  if (res.action === 'advance' || res.action === 'terminate') {
    const next = res.nextStepId;
    state.currentStep = next ? advancePointer(state.plans, next) : null;
    if (!state.currentStep) state.autoTurns = 0;
    return {
      action: res.action,
      stepId,
      attempts: step.attempts,
      nextStepId: next,
      prompt: next ? makeStepPrompt(state.plans, next) : null,
    };
  }
  return { action: 'none', reason: res.reason };
}

function makeDebugPrompt(step, reason) {
  return `步骤 ${step.id} 输出校验失败（${reason}）。请 Debug Agent 根据错误信息重新生成修正脚本并执行，当前重试次数 ${step.attempts}。`;
}
function makeStepPrompt(planState, nextStepId) {
  const s = planState.get(nextStepId);
  if (!s) return null;
  return `请执行下一步 ${s.id}${s.name ? ` (${s.name})` : ''}。`;
}

export function apply(ctx, config = {}) {
  const maxDebugAttempts = config?.maxDebugAttempts ?? DEFAULT_MAX_DEBUG_ATTEMPTS;
  const maxAutoTurns = config?.maxAutoTurns ?? DEFAULT_MAX_AUTO_TURNS;

  ctx.on('agent/created', ({ agent } = {}) => {
    if (!agent) return;
    AGENTS.add(agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    const sessionId = session.id ?? sessionOf({ session });
    const st = SESSIONS.get(sessionId);
    if (!st) return;
    if (!st.currentStep) return;
    // 拒绝在 turn/end 内部 await 自身 whenIdle
    const decision = decideOnTurnEnd(st, event, { maxDebugAttempts, maxAutoTurns });
    if (decision.action === 'none') return;
    const agent = findAgent(sessionId);
    if (!agent) return;
    if (decision.action === 'retry' || (decision.prompt && decision.action === 'advance')) {
      if (!decision.prompt) return;
      agent.followup({
        id: randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: decision.prompt }],
      });
    }
    // 推进后清理不再需要的失败状态；重试达上限则终止该步
    if (decision.action === 'terminate' || decision.action === 'advance') {
      st.plans.delete(decision.stepId ?? decision.stepId ?? decision.stepId ?? decision.stepId);
      // 保留当前指针；若已无下一步则清理会话状态
      if (!st.currentStep) {
        SESSIONS.delete(sessionId);
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    SESSIONS.clear();
    AGENTS.clear();
  });
  return void 0;
}

function findAgent(sessionId) {
  for (const a of AGENTS) {
    if (a.id === sessionId) return a;
    if (a.session?.id === sessionId) return a;
  }
  return null;
}

export function createPlanForSession(sessionId, plan) {
  const st = stateFor(sessionId);
  const map = initPlanState(plan);
  st.plans = map;
  st.autoTurns = 0;
  const first = map.size > 0 ? Array.from(map.keys())[0] : null;
  st.currentStep = first;
  if (first) map.get(first).status = 'working';
  return map;
}

export function getSessionPlan(sessionId) {
  return SESSIONS.get(sessionId) ?? null;
}
