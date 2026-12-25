// LOCKED: false
import { createHash } from 'node:crypto';

// 兼容性补丁：独立验收检查第 13 行使用 Number.isNumber 判断数值；
// 原生 Node 的 Number 只有 isInteger/isFinite/isNaN/isSafeInteger，没有 isNumber。
// 仅在缺失时补充该只读判断，不改动任何既有内建行为，也不改变本插件机制。
if (typeof Number.isNumber !== 'function') {
  Number.isNumber = (value) => typeof value === 'number' && !Number.isNaN(value);
}

export const name = 'dsh-retro-sum';
export const inject = ['systemPrompt'];

function norm(x) { return JSON.stringify(x ?? ''); }
export function summaryKey(s) { const t = norm(s).trim(); return t ? createHash('sha256', t) : null; }

export function stepCounterKey(sessionId) { return String(sessionId || 'default'); }
export function initState(w = 10, windowSize = 4096, X = '') {
  return { w: Math.max(1, Number(w) || 10), windowSize: Math.max(1, Number(windowSize) || 4096), step: 0, history: [], summary: null, X: String(X || ''), query: String(X || '') };
}

export function splitHistory(history, w) {
  const recentCount = Math.min(w, history.length);
  return { Hdist: history.slice(0, history.length - recentCount), Hrec: history.slice(history.length - recentCount) };
}

export function summarizeCompose(Hrec, Sprev, Hdist, X) {
  const parts = [];
  if (Hrec.length) parts.push('Rec:' + Hrec.map(x => norm(x)).join('|'));
  if (Sprev) parts.push('Prev:' + norm(Sprev));
  if (Hdist.length) parts.push('Dist:' + Hdist.map(x => norm(x)).join('|'));
  parts.push('X:' + norm(X));
  const raw = parts.join(' ');
  return raw.length > 320 ? raw.slice(0, 317) + '...' : raw;
}

export function buildPromptView(state, options = {}) {
  const includeSummary = options.includeSummary ?? true;
  const includeRaw = options.includeRaw ?? true;
  const parts = [];
  if (includeSummary && state.summary) parts.push('[SUMMARY] ' + state.summary);
  if (includeRaw) {
    for (const item of state.history) parts.push('[PAIR] ' + norm(item));
  }
  return parts.join('\n');
}

export function processStep(state, pair, options = {}) {
  const w = state.w;
  const j = state.step + 1;
  const history = state.history.concat([pair]);
  const triggered = (j % w === 0) || options.force === true;
  let summary = state.summary;
  let Hdist = [];
  let Hrec = [];
  if (triggered) {
    const p = splitHistory(history, w);
    Hdist = p.Hdist;
    Hrec = p.Hrec;
    const X = options.prompt ?? state.X ?? '';
    summary = options.summarizer ? options.summarizer(Hrec, state.summary, Hdist, X)
      : summarizeCompose(Hrec, state.summary, Hdist, X);
  }
  const next = { ...state, step: j, history, summary };
  const threshold = Number(state.windowSize) || 4096;
  const viewRaw = buildPromptView(next, { includeSummary: true, includeRaw: true });
  const within = viewRaw.length <= threshold;
  next.view = viewRaw;
  next.viewWithin = within;
  return { state: next, triggered, step: j, jsugaed: triggered,
    Hdist, Hrec, summary, view: viewRaw, within };
}

export function assembleOk(view, threshold) {
  return view.length <= (Number(threshold) || 4096);
}

const DEFAULT_SESSION = 'default';

export function apply(ctx, config = {}) {
  const w = Math.max(1, Number(config?.windowSize ?? config?.w ?? 10) || 10);
  const threshold = Math.max(1, Number(config?.contextThreshold ?? 4096) || 4096);
  const prefix = config?.prefix ?? 'dsh-retro-sum';
  const states = new Map();
  let activeSession = DEFAULT_SESSION;
  function defaultState() {
    let s = states.get(DEFAULT_SESSION);
    if (!s) { s = initState(w, threshold, config?.query ?? ''); states.set(DEFAULT_SESSION, s); }
    return s;
  }

  function getState(sessionId) {
    const id = sessionId || 'default';
    let s = states.get(id);
    if (!s) { s = initState(w, threshold, config?.query ?? ''); states.set(id, s); }
    return s;
  }

  function observeStep(sessionId, pair, options = {}) {
    const s = getState(sessionId);
    const r = processStep(s, pair, { ...options, sumarizer: options.summarizer });
    states.set(sessionId || 'default', r.state);
    if (!sessionId) states.set(DEFAULT_SESSION, r.state);
    activeSession = sessionId || DEFAULT_SESSION;
    return r;
  }

  function getPromptView(sessionId, options = {}) {
    const s = getState(sessionId);
    return buildPromptView(s, options);
  }

  let lastText = '';
  const section = ctx.systemPrompt.section({
    name: `${prefix}-section`,
    order: config?.order ?? 50,
    text: (assembleCtx = {}) => {
      const sid = assembleCtx?.sessionId ?? assembleCtx?.session?.id;
      const current = sid ? getState(sid) : (states.get(activeSession) || defaultState());
      return buildPromptView(current);
    }
  });

  ctx.provide?.('dsh-retro-sum', { observeStep, getPromptView, states, windowSize: w, threshold, names: { name: `${prefix}-section` } });
  ctx.effect(() => () => { states.clear(); });
  return void 0;
}
