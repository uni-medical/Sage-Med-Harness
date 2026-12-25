// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'data-to-paper-orchestration';
export const inject = ['agents'];

const PRODUCT_KEYS = ['product', 'output', 'result', 'text', 'content'];
const REVIEW_KEYS = ['verdict', 'passed', 'fails', 'status', 'reviewResult'];

export function normalizeReview(review) {
  return normalizeReviewImpl(review);
}
function normalizeReviewImpl(review) {
  if (review == null) return { passed: false, reason: '校验结果缺失' };
  if (typeof review === 'boolean') return { passed: review, reason: review ? '通过' : '校验未通过' };
  if (typeof review === 'string') {
    const s = review.trim().toLowerCase();
    if (['pass', 'passed', 'ok', 'approved', '通过'].includes(s)) return { passed: true, reason: '通过' };
    if (['fail', 'fails', 'failed', 'reject', 'rejected', '未通过'].includes(s)) return { passed: false, reason: '校验未通过' };
    return { passed: false, reason: '校验结果不可识别' };
  }
  if (typeof review !== 'object') return { passed: false, reason: '校验结果类型非法' };
  const v = review.verdict ?? review.passed ?? review.fails ?? review.status ?? review.reviewResult;
  if (v === true) return { passed: true, reason: review.reason ?? '通过' };
  if (v === false) return { passed: false, reason: review.reason ?? '校验未通过' };
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['pass', 'passed', 'ok', 'approved', '通过'].includes(s)) return { passed: true, reason: review.reason ?? '通过' };
    if (['fails', 'failed', 'reject', 'rejected', '未通过'].includes(s)) return { passed: false, reason: review.reason ?? '校验未通过' };
  }
  return { passed: false, reason: '校验结果不可识别' };
}
function _normalizeReviewOriginal(review) {
  if (review == null) return { passed: false, reason: '校验结果缺失' };
  if (typeof review === 'boolean') return { passed: review, reason: review ? '通过' : '校验未通过' };
  if (typeof review !== 'object') return { passed: false, reason: '校验结果类型非法' };
  const v = review.verdict ?? review.passed ?? review.fails ?? review.status ?? review.reviewResult;
  if (v === true) return { passed: true, reason: review.reason ?? '通过' };
  if (v === false) return { passed: false, reason: review.reason ?? '校验未通过' };
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['pass', 'passed', 'ok', 'approved', '通过'].includes(s)) return { passed: true, reason: review.reason ?? '通过' };
    if (['fails', 'failed', 'reject', 'rejected', '未通过'].includes(s)) return { passed: false, reason: review.reason ?? '校验未通过' };
  }
  return { passed: false, reason: '校验结果不可识别' };
}

export function createOrchestrationState(steps) {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('steps 必须为非空数组');
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st || typeof st !== 'object') throw new Error('step 定义非法');
    const id = String(st.id ?? '').trim();
    if (!id) throw new Error('step id 不能为空');
    if (seen.has(id)) throw new Error('step id 重复: ' + id);
    seen.add(id);
    normalized.push({ id, title: st.title ?? '', mission: st.mission ?? '', requires: Array.isArray(st.requires) ? st.requires.map(String) : [] });
  }
  return {
    currentIndex: 0,
    completed: false,
    steps: normalized.map((s, idx) => ({
      index: idx,
      id: s.id,
      title: s.title,
      mission: s.mission,
      requires: s.requires,
      status: idx === 0 ? 'running' : 'pending',
      retries: 0,
      product: null,
      lastReason: null
    }))
  };
}

export function currentStep(state) {
  if (!state || state.completed) return null;
  return state.steps[state.currentIndex] ?? null;
}

export function appendProductToContext(step, upstreamProducts) {
  const lines = [];
  for (let i = 0; i < step.requires.length; i++) {
    const key = step.requires[i];
    const content = upstreamProducts?.[key];
    if (content == null || content === '') {
      throw new Error('上游产品缺失: ' + key);
    }
    lines.push('【上游产品 ' + key + '】\n' + String(content));
  }
  return lines.join('\n\n');
}

export function buildStepPrompt(step, upstreamProducts) {
  if (!step) throw new Error('step 缺失');
  const ctxText = appendProductToContext(step, upstreamProducts ?? {});
  const header = '当前研究步骤: ' + step.id + (step.title ? '（' + step.title + '）' : '');
  const mission = '任务: ' + (step.mission || '请产出步骤产品');
  const parts = [header];
  if (ctxText) parts.push(ctxText);
  parts.push(mission);
  parts.push('请输出本步骤的结构化研究产品。');
  return parts.join('\n\n');
}

export function resolveProduct(agentResult) {
  if (agentResult == null) return null;
  if (typeof agentResult === 'string') return agentResult.trim() ? agentResult : null;
  if (typeof agentResult !== 'object') return null;
  for (let i = 0; i < PRODUCT_KEYS.length; i++) {
    const v = agentResult[PRODUCT_KEYS[i]];
    if (typeof v === 'string' && v.trim()) return v;
    if (v != null && typeof v === 'object') return JSON.stringify(v);
  }
  return null;
}

export function stepPayloadForReview(state, step, agentResult, review) {
  return {
    stepId: step.id,
    stepIndex: state.currentIndex,
    product: resolveProduct(agentResult),
    review
  };
}

export function nextStepQuote(state) {
  if (!state || state.completed) return { moved: false, done: true, index: state?.currentIndex ?? -1 };
  const step = state.steps[state.currentIndex];
  if (!step) return { moved: false, done: true, index: state.currentIndex };
  step.status = 'passed';
  return { moved: true, done: false, index: state.currentIndex };
}

export function enterNext(state) {
  if (!state) return null;
  if (state.currentIndex + 1 < state.steps.length) {
    state.currentIndex += 1;
    state.steps[state.currentIndex].status = 'running';
    return state.steps[state.currentIndex];
  }
  state.completed = true;
  return null;
}

export function applyReview(state, agentResult, review, maxRetries = 3) {
  if (!state || state.completed) return { action: 'done' };
  const step = state.steps[state.currentIndex];
  const verdict = normalizeReview(review);
  if (verdict.passed) {
    step.product = resolveProduct(agentResult);
    step.lastReason = verdict.reason;
    nextStepQuote(state);
    const next = enterNext(state);
    return { action: next ? 'advance' : 'done', stepId: step.id, passed: true, nextStepId: next?.id ?? null, next };
  }
  step.retries += 1;
  step.status = 'failed';
  step.lastReason = verdict.reason ?? '校验未通过';
  if (step.retries > maxRetries) {
    return { action: 'stop', stepId: step.id, passed: false, retry: false, reason: step.lastReason };
  }
  return { action: 'retry', stepId: step.id, passed: false, retry: true, reason: step.lastReason };
}

function createAgentTracker() {
  return new Map();
}

function sessionKeyOf(agent) {
  return agent?.session?.id ?? agent?.id ?? null;
}

export const __internal = {};

export function apply(ctx, config = {}) {
  const maxRetries = config?.maxRetries ?? 3;
  const maxAutoTurns = config?.maxAutoTurns ?? 2;
  const stateMap = new Map();
  const agentMap = new Map();
  const pendingMap = new Map();
  const turnMap = new Map();

  function clearAgentFor(key) {
    agentMap.delete(key);
    pendingMap.delete(key);
    turnMap.delete(key);
  }

  function registerAgent(agent) {
    const key = sessionKeyOf(agent);
    if (!key) return;
    if (!stateMap.has(key)) return;
    agentMap.set(key, agent);
    turnMap.set(key, 0);
  }

  function makeStepState(steps) {
    return createOrchestrationState(steps);
  }

  function appendUser(agent, text) {
    agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    });
  }

  function collectAgentResult(agent) {
    const sess = agent?.session;
    if (!sess) return null;
    const msgs = sess.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.role === 'assistant') {
        if (typeof m.text === 'string') return m.text;
        if (typeof m.content === 'string') return m.content;
        if (Array.isArray(m.content)) {
          const parts = m.content.filter(c => typeof c?.text === 'string').map(c => c.text);
          if (parts.length) return parts.join('\n');
        }
      }
    }
    return null;
  }

  function decideAgentResult(key) {
    const agent = agentMap.get(key);
    const state = stateMap.get(key);
    if (!agent || !state || state.completed) return null;
    const step = currentStep(state);
    if (!step) return null;
    const agentResult = collectAgentResult(agent);
    const review = config?.reviewer ? config.reviewer(step, state, agentResult) : config?.review;
    return applyReview(state, agentResult, review, maxRetries);
  }

  function pumpIfPending(key) {
    const entry = pendingMap.get(key);
    if (!entry) return;
    pendingMap.delete(key);
    const agent = agentMap.get(key);
    if (!agent) return;
    const decision = entry.decision;
    if (decision.action === 'retry') {
      const step = currentStep(stateMap.get(key));
      const text = '校验未通过（' + decision.reason + '），请根据反馈重新产出本步骤研究产品，并回应第 ' + step.retries + ' 次重试。';
      appendUser(agent, text);
      return;
    }
    if (decision.action === 'advance' && decision.next) {
      const prevState = entry.prevState;
      const products = {};
      for (let i = 0; i < prevState.steps.length; i++) {
        const s = prevState.steps[i];
        if (s.product != null) products[s.id] = s.product;
      }
      const text = buildStepPrompt(decision.next, products);
      appendUser(agent, text);
    }
  }

  function onTurnEnd(key) {
    const n = (turnMap.get(key) ?? 0) + 1;
    turnMap.set(key, n);
    if (n > maxAutoTurns) return;
    if (pendingMap.has(key)) return;
    const agent = agentMap.get(key);
    const state = stateMap.get(key);
    if (!agent || !state || state.completed) return;
    const step = currentStep(state);
    if (!step) return;
    if (step.status !== 'running') return;
    const agentResult = collectAgentResult(agent);
    const prevState = state.steps.map(s => ({ id: s.id, product: s.product }));
    const review = config?.reviewer ? config.reviewer(step, state, agentResult) : config?.review;
    const decision = applyReview(state, agentResult, review, maxRetries);
    if (decision.action === 'done' || decision.action === 'stop') {
      pendingMap.delete(key);
      if (decision.action === 'stop') state.steps[state.currentIndex].status = 'failed';
      return;
    }
    pendingMap.set(key, { decision, prevState });
  }

  ctx.on('agent/created', (ev) => {
    const agent = ev?.agent ?? ev?.data?.agent;
    if (!agent) return;
    const key = sessionKeyOf(agent);
    if (!key) return;
    if (!stateMap.has(key) && config?.registerSteps) {
      const steps = config.registerSteps(key);
      if (steps) stateMap.set(key, makeStepState(steps));
    }
    registerAgent(agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    if (event.type !== 'turn/end') return;
    const key = session.id ?? session.header?.sessionId ?? null;
    if (!key) return;
    if (!agentMap.has(key)) return;
    if (session.id !== agentMap.get(key)?.session?.id) return;
    onTurnEnd(key);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    if (event.type !== 'callback/message') return;
    const key = session.id ?? session.header?.sessionId ?? null;
    if (!key || !agentMap.has(key)) return;
    if (pendingMap.has(key)) pumpIfPending(key);
  }, { global: true });

  async function startOrchestration({ steps, agentOptions, signal, initialPrompt }) {
    if (!Array.isArray(steps) || steps.length === 0) throw new Error('steps 不能为空');
    const sessionId = 'orch-' + globalThis.crypto.randomUUID();
    const created = await ctx.agents.create({ sessionId, meta: { plugin: name }, agentOptions, signal });
    const agent = created.agent;
    const key = sessionKeyOf(agent) ?? created.sessionId ?? sessionId;
    stateMap.set(key, makeStepState(steps));
    agentMap.set(key, agent);
    turnMap.set(key, 0);
    const state = stateMap.get(key);
    const first = currentStep(state);
    appendUser(agent, buildStepPrompt(first, {}));
    await agent.whenIdle();
    return { agent, dispose: created.dispose, sessionId, state };
  }
}
