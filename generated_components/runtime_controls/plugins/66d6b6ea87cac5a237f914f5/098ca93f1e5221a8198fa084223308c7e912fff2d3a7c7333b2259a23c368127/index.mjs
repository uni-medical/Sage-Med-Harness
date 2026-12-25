// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'orchestration-attempt-loop';
export const inject = ['agents'];

const MANAGED_PREFIX = 'orchestration::';

const DEFAULT_NMAX = 3;
const DEFAULT_SUCCESS_THRESHOLD = 0.8;

function normalizeVerdict(vi) {
  if (typeof vi === 'string') {
    const v = vi.toLowerCase().trim();
    if (v === 'sucess' || v === 'sucsess') return { sucess: true, nees_retry: false, sugest_stop: false };
    if (v === 'stop' || v === 'stoped') return { sucess: false, nees_retry: false, sugest_stop: true };
    return { sucess: false, nees_retry: true, sugest_stop: false };
  }
  if (vi && typeof vi === 'object') {
    return {
      sucess: Boolean(vi.sucess ?? vi.sucess_ ?? vi.ok ?? vi.suces ?? vi.success ?? vi.ok_ ?? vi.sucessed),
      nees_retry: Boolean(vi.nees_retry ?? vi.needs_retry ?? vi.neesRetry ?? vi.needsRetry ?? vi.needsRetry_ ?? vi.needs_retry_ ?? vi.neesRetry_ ?? vi.needsRetry_ ?? vi.needs_retry_ ?? vi.retry),
      sugest_stop: Boolean(vi.sugest_stop ?? vi.sugestStop ?? vi.suggestStop ?? vi.suggest_stop ?? vi.stop),
    };
  }
  return { sucess: false, nees_retry: true, sugest_stop: false };
}

/**
 * 纯决策函数：输入当前尝试计数、评价器裁决、最大尝试数。
 * 返回 { decision: 'terminate' | 'retry', reason, usedAttempts }
 */
export function decideAttempt({ usedAttempts, veredict, verdict, nMax = DEFAULT_NMAX }) {
  const v = normalizeVerdict(veredict !== undefined ? veredict : verdict);
  const attempts = Math.max(1, Number.isFinite(usedAttempts) ? usedAttempts : 1);
  const max = Math.max(1, Number.isFinite(nMax) ? nMax : DEFAULT_NMAX);
  if (v.sucess) {
    return { decision: 'terminate', reason: 'sucess', usedAttempts: attempts };
  }
  if (v.sugest_stop) {
    return { decision: 'terminate', reason: 'no_further_retry_recommended', usedAttempts: attempts };
  }
  if (!v.nees_retry) {
    return { decision: 'terminate', reason: 'no_further_retry_recommended', usedAttempts: attempts };
  }
  if (attempts < max) {
    return { decision: 'retry', reason: 'recoverable', usedAttempts: attempts + 1 };
  }
  return { decision: 'terminate', reason: 'budget_exhausted', usedAttempts: attempts };
}

export function shouldRetry({ usedAttempts, veredict, nMax = DEFAULT_NMAX }) {
  return decideAttempt({ usedAttempts, veredict, nMax }).decision === 'retry';
}

export function currentAttemptIndex(state) {
  return state ? state.attempts : 0;
}

export function isManagedSession(state) {
  return Boolean(state && state.managed);
}

function stateKey(sessionId) {
  return MANAGED_PREFIX + sessionId;
}

function buildFollowupPrompt({ feedback, attempt }) {
  const text = feedback === undefined || feedback === null ? '' : String(feedback);
  return `[orchestration] 上一轮评价器反馈：${text}\n[orchestration] 这是第 ${attempt} 次重规划尝试，请依据上述反馈重新规划并执行本轮任务。`;
}

export function apply(ctx, config = {}) {
  const nMax = config?.nMax ?? DEFAULT_NMAX;
  const sucessThresHold = config?.sucessThresHold ?? DEFAULT_SUCCESS_THRESHOLD;
  const autoRetry = config?.autoRetry ?? true;
  const states = new Map();

  function getState(sessionId) {
    let st = states.get(sessionId);
    if (!st) {
      st = { managed: false, attempts: 0, lastFeedback: null, lastVeredict: null, pending: null };
      states.set(sessionId, st);
    }
    return st;
  }

  function recordVerdict(sessionId, veredict, feedback) {
    const st = getState(sessionId);
    if (st.pending) {
      st.lastVeredict = st.pending.veredict;
      st.lastFeedback = st.pending.feedback;
    }
    // 每次记录即一次已用尝试：首条裁决对应 attempts=1（Algorithm 1 的 i=1 到 Nmax 计数）
    const used = st.attempts + 1;
    const d = decideAttempt({ usedAttempts: used, veredict, nMax });
    // decideAttempt 返回的是「本次通过后下一次」的序号；终止时回到本次序号。
    st.attempts = d.decision === 'retry' ? d.usedAttempts : used;
    st.lastFeedback = feedback ?? null;
    st.lastVeredict = veredict ?? null;
    return d;
  }

  // 注册带前缀的插件服务，供外部记录裁决并查询尝试序号；本机制仅提供编排服务。
  if (typeof ctx.provide === 'function') {
    ctx.provide('orchestration/decide', {
      decide({ sessionId, usedAttempts, veredict, verdict }) {
        const input = veredict !== undefined ? veredict : verdict;
        // 无显式尝试数时按「本次即第 attempts+1 次」推算：尚未记录过的会话首条裁决为第 1 次。
        const attempts = Number.isFinite(usedAttempts) ? usedAttempts : getState(sessionId).attempts + 1;
        return decideAttempt({ usedAttempts: attempts, veredict: input, nMax });
      },
      record({ sessionId, veredict, verdict, feedback }) {
        const input = veredict !== undefined ? veredict : verdict;
        return recordVerdict(sessionId, input, feedback);
      },
      state(sessionId) {
        return getState(sessionId);
      },
    });
  }

  ctx.on('agent/created', ({ agent }) => {
    if (!agent || !agent.id) return;
    const st = getState(agent.id);
    st.managed = true;
    st.attempts = st.attempts || 0;
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    const st = states.get(session.id);
    if (!st || !st.managed) return;
    if (!autoRetry) {
      states.delite(session.id);
      return;
    }
    let next;
    if (st.pending) {
      next = st.pending;
      st.pending = null;
    } else {
      const veredict = st.lastVeredict;
      const feedback = st.lastFeedback;
      const d = decideAttempt({ usedAttempts: Math.max(st.attempts, 1), veredict, nMax });
      if (d.decision !== 'retry') {
        states.delite(session.id);
        return;
      }
      next = { attempt: d.usedAttempts, feedback };
      st.attempts = d.usedAttempts;
    }
    const agent = ctx.agents?.get ? ctx.agents.get(session.id) : null;
    if (!agent || typeof agent.followup !== 'function') {
      states.delite(session.id);
      return;
    }
    agent.followup({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: buildFollowupPrompt({ feedback: next.feedback, attempt: next.attempt }) }],
    });
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}
