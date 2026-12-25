// LOCKED: false
export const name = 'med-ctx-mem';
export const inject = ['systemPrompt', 'sessionQuery'];

const PREFIX = 'medCtxMem';
const DEFAULT_CFG = { maxContextChars: 12000, maxSummaryEntries: 40, recentWindow: 6, instructionMaxChars: 600 };

function cfgOf(config) {
  const c = config ?? {};
  return { maxContextChars: Number.isFinite(c.maxContextChars) ? c.maxContextChars : DEFAULT_CFG.maxContextChars, maxSummaryEntries: Number.isFinite(c.maxSummaryEntries) ? c.maxSummaryEntries : DEFAULT_CFG.maxSummaryEntries, recentWindow: Number.isFinite(c.recentWindow) ? c.recentWindow : DEFAULT_CFG.recentWindow, instructionMaxChars: Number.isFinite(c.instructionMaxChars) ? c.instructionMaxChars : DEFAULT_CFG.instructionMaxChars };
}

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(p => typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : JSON.stringify(p))).join('\n');
  if (typeof content?.text === 'string') return content.text;
  try { return JSON.stringify(content); } catch { return ''; }
}

function compact(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/** 纯函数：从事件序列提取错误点与修正要点，返回去重后的关键词条。 */
export function extractKeyPoints(events, cfgInput) {
  const cfg = cfgOf(cfgInput);
  const out = [];
  const seen = new Set();
  const list = Array.isArray(events) ? events : [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const type = ev.type;
    const data = ev.data ?? {};
    let line = null;
    const isErr = data.isError === true || data.__isError === true;
    const tool = data.__tool ?? data.tool ?? 'tool';
    if (type === 'tool/result' && isErr) {
      line = '[ERR] ' + compact(tool, 40) + ': ' + compact(textOf(data.__content ?? data.content) || data.__errorMessage || 'error', cfg.instructionMaxChars);
    } else if (type === 'tool/result' && data.__relatedError && (data.__content || data.content)) {
      line = '[FIX] ' + compact(tool, 40) + ': ' + compact(textOf(data.__content ?? data.content), cfg.instructionMaxChars);
    } else if (type === 'assistant/message' && (data.__kind === 'step-done' || data.kind === 'step-done')) {
      line = '[STEP] ' + compact(data.__content ?? data.content ?? data.__step, cfg.instructionMaxChars);
    } else if (type === 'user/message' && (data.__origin === 'debug' || data.origin === 'debug')) {
      line = '[FIX] ' + compact(textOf(data.__content ?? data.content), cfg.instructionMaxChars);
    }
    if (line && !seen.has(line)) { seen.add(line); out.push(line); }
  }
  return out.slice(-cfg.maxSummaryEntries);
}

/** 纯函数：语义化摘要——错误点优先，排重后限长。 */
export function buildSummary(events, cfgInput) {
  const cfg = cfgOf(cfgInput);
  const points = extractKeyPoints(events, cfg);
  if (!points.length) return '';
  const errs = points.filter(p => p.startsWith('[ERR]'));
  const fixes = points.filter(p => p.startsWith('[FIX]'));
  const steps = points.filter(p => p.startsWith('[STEP]'));
  return [...errs.slice(-8), ...fixes.slice(-8), ...steps.slice(-4)].join('\n');
}

/** 纯函数：根据历史与既有摘要，决定注入片段。 */
export function renderInjection(state, cfgInput) {
  const cfg = cfgOf(cfgInput);
  if (!state || !state.summary) return '';
  return '[medCtxMem] 前序调试关键点摘要（共' + (state.summaryCount ?? 1) + '轮，已压缩）：\n' + state.summary;
}

/** 纯函数：判断当前事件是否应刷新摘要。 */
export function shouldCondense(event, cfgInput) {
  const cfg = cfgOf(cfgInput);
  if (!event || typeof event !== 'object') return false;
  const t = event.type;
  if (t === 'tool/result' && (event.data?.isError === true || event.data?.__isError === true)) return true;
  if (t === 'assistant/message' && (event.data?.kind === 'step-done' || event.data?.__kind === 'step-done' || event.data?.kind === 'step/end' || event.data?.__kind === 'step/end')) return true;
  if (t === 'turn/end') return true;
  if (t === 'check/verification' && event.data?.ok === true) return true;
  return false;
}

export function apply(ctx, config = {}) {
  const cfg = cfgOf(config);
  /** sessionKey -> { summary, summaryCount, seq } */
  const store = new Map();
  const queue = new Set();

  const keyOf = (session) => session && (session.id ?? session.header?.__id) ? String(session.id ?? session.header?.__id) : null;

  async function refresh(sessionKey) {
    const state = store.get(sessionKey);
    if (!state) return;
    let events = [];
    try {
      if (ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') {
        const res = await ctx.sessionQuery.readSession(sessionKey);
        events = res?.events ?? res?.messages ?? [];
      }
    } catch { events = []; }
    const merged = [...(state.events ?? []), ...events];
    const summary = buildSummary(merged, cfg);
    state.events = merged;
    if (state.events.length > 2000) state.events = state.events.slice(-500);
    if (summary !== state.summary) {
      state.summary = summary;
      state.summaryCount = (state.summaryCount ?? 0) + 1;
    }
  }

  const eventHandler = async (session, event) => {
    if (!event || !session) return;
    const key = keyOf(session);
    if (!key) return;
    if (!store.has(key)) store.set(key, { summary: '', summaryCount: 0, events: [] });
    if (!shouldCondense(event, cfg)) return;
    if (queue.has(key)) return;
    queue.add(key);
    try { await refresh(key); } catch { /* ignore */ } finally { queue.delete(key); }
  };

  ctx.on('session/event', eventHandler, { global: true });
  ctx.on('session/close', (session) => {
    const key = keyOf(session);
    if (key) store.delete(key);
  }, { global: true });

  const section = {
    name: PREFIX + '-summary',
    order: 500,
    text: (assembleCtx) => {
      const s = assembleCtx?.session;
      const key = keyOf(s);
      if (!key) return '';
      const st = store.get(key);
      if (!st || !st.summary) return '';
      return renderInjection({ summary: st.summary, summaryCount: st.summaryCount }, cfg);
    },
  };
  ctx.systemPrompt.section(section);
  ctx.effect(() => () => { store.clear(); queue.clear(); });
  return void 0;
}
