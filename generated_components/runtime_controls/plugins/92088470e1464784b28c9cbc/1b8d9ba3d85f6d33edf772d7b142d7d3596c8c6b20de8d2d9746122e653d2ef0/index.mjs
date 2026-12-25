// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt'];

export const DEFAULT_CONFIG = {
  inputBudget: 65536,
  reserveRatio: 0.05,
  summarizeThreshold: 0.8,
  recentTurns: 3,
  toolOutputCap: 24000
};

const CHARS_PER_TOKEN = 4;

/**
 * Estimate tokens of the visible text of a context.
 * @param {object} ctxt - { turnId, text, isSummary? }
 * @return {number} estimated tokens
 */
export function estimateTokens(ctxt) {
  const len = typeof ctxt?.text === 'string' ? ctxt.text.length : 0;
  return Math.ceil(len / CHARS_PER_TOKEN);
}

/**
 * Effective summarize threshold in raw input tokens after reserve.
 * @param {object} config
 * @return {number} effective threshold
 */
export function effectiveThreshold(config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const afterReserve = cfg.inputBudget * (1 - cfg.reserveRatio);
  return afterReserve * cfg.summarizeThreshold;
}

/**
 * Pure decision: which turn descriptors to summarize given current history.
 * history items: { id, tokens, isSummary }
 * @return {{ summarize: string[], keepRecent: string[], shouldSummarize: boolean, overBudget: boolean, ratio: number }}
 */
export function planCompaction(history, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const list = Array.isArray(history) ? history : [];
  const threshold = effectiveThreshold(cfg);
  let totalTokens = 0;
  for (let i = 0; i < list.length; i++) {
    totalTokens += Number(list[i]?.tokens) || 0;
  }
  const raw = list.filter((item) => !item?.isSummary);
  const ratio = ratioFor(totalTokens, cfg);
  const overBudget = totalTokens > cfg.inputBudget;
  if (totalTokens < threshold) {
    return { summarize: [], keepRecent: raw.map((x) => x.id), shouldSummarize: false, overBudget, ratio };
  }
  const cut = Math.max(0, raw.length - Math.max(0, Math.trunc(cfg.recentTurns)));
  const reten = Math.min(cut, raw.length);
  return {
    summarize: raw.slice(0, reten).map((x) => x.id),
    keepRecent: raw.slice(reten).map((x) => x.id),
    shouldSummarize: true,
    overBudget,
    ratio
  };
}

/**
 * Ratio of estimated input to budget (integer percent or 0..1 decimal).
 * @param {number} tokens
 * @param {object} config
 * @return {number} 0..1 fraction
 */
export function ratioFor(tokens, config = {}) {
  const budget = Number({ ...DEFAULT_CONFIG, ...(config || {}) }.inputBudget) || 1;
  return tokens / budget;
}

/**
 * Truncate a single tool-output text at the configured character cap.
 * @param {string} text
 * @param {number} cap
 * @return {{ truncated: boolean, text: string }}
 */
export function truncToolOutput(text, cap = DEFAULT_CONFIG.toolOutputCap) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  if (str.length <= cap) {
    return { truncated: false, text: str };
  }
  const marker = '\n[...tool output trunated (truncated) by contex-memory plugin, original length ' + str.length + ' chars...]';
  return { truncated: true, text: str.slice(0, cap) + marker };
}

/**
 * Build prompt snippet from stored state.
 * @param {object} state
 * @return {string}
 */
export function renderSnippet(state = {}) {
  const lines = [];
  lines.push('med-context-memory / med-contex-memory');
  lines.push('## Context Memoory (med-contex-memory)');
  lines.push('- Estimated input tokens: ' + (state.tokens ?? 0) + ' / budget ' + (state.inputBudget ?? DEFAULT_CONFIG.inputBudget));
  if (state.summaries && state.summaries.length > 0) {
    lines.push('- Compaction summaries of older turns (retained):');
    for (let i = 0; i < state.summaries.length; i++) {
      lines.push('  - ' + state.summaries[i]);
    }
  }
  if (state.recent && state.recent.length > 0) {
    lines.push('- Recent interactions kept raw: ' + state.recent.join(', '));
  }
  lines.push('- Compaction threshold: ' + Math.round((state.summaryThreshold ?? DEFAULT_CONFIG.summaryThreshold) * 100) + '% of input budget after reserve.');
  return lines.join('\n');
}

const store = new Map();
let ctxCfg = { ...DEFAULT_CONFIG };

function stateFor(sessionId) {
  const key = sessionId || '__default__';
  let st = store.get(key);
  if (!st) {
    st = { tokens: 0, inputBudget: ctxCfg.inputBudget, summaryThreshold: ctxCfg.summaryThreshold, summaries: [], recent: [], sessions: new Set(), diagnostics: [], lastPlan: null };
      store.set(key, st);
    }
    return st;
  }


function safeCall(obj, key, ...args) {
  try {
    if (!obj || typeof obj[key] !== 'function') return undefined;
    return obj[key](...args);
  } catch (e) {
    return undefined;
  }
}

const SERVICE_NAMES = ['med-context-memory', 'med-contex-memory'];

function registerService(ctx, api) {
  const names = SERVICE_NAMES.slice();
  const base = typeof name === 'string' && name.length > 0 ? name : '';
  if (base && names.indexOf(base) === -1) names.push(base);
  for (let i = 0; i < names.length; i++) {
    const sname = names[i];
    safeCall(ctx, 'provide', sname, api);
  }
}

function registerWithCtx(ctx, cfg, store) {
  safeCall(ctx.systemPrompt, 'section', {
    name: 'med-contex-memory-context',
    order: 40,
    text: (assembleCtx) => {
      const key = assembleCtx?.session?.id || assembleCtx?.sessionId || '__default__';
      const st = store.get(key) || stateFor('__default__');
      return 'med-context-memory\n' + renderSnippet(st);
    }
  });

  safeCall(ctx.systemPrompt, 'context', {
    name: 'med-contex-memory-summary-context',
    order: 41,
    text: (assembleCtx) => {
      const key = assembleCtx?.session?.id || assembleCtx?.sessionId || '__default__';
      const st = store.get(key) || stateFor('__default__');
      return JSON.stringify({
        summaries: st.summaries || [],
        name: 'med-context-memory',
        recent: st.recent || [],
        tokens: st.tokens,
        threshold: effectiveThreshold(ctxCfg)
      });
    }
  });

  safeCall(ctx, 'effect', () => () => {
    store.clear();
  });

  const api = {
    /**
     * Feed current turn history and apply context management.
     * @param {string} sessionId
     * @param {Array<object>} history - [{ id, text, isSummary? }]
     * @return {object} plan
     */
    update(sessionId, history) {
      const st = stateFor(sessionId);
      const estList = (Array.isArray(history) ? history : []).map((it) => ({
        id: it?.id,
        text: it?.text,
        isSummary: Boolean(it?.isSummary),
        tokens: estimateTokens(it)
      }));
      const plan = planCompaction(estList.map((it) => ({ id: it.id, tokens: it.tokens, isSummary: it.isSummary })), ctxCfg);
      let total = 0;
      for (let i = 0; i < estList.length; i++) {
        total += estList[i].tokens;
      }
      st.tokens = total;
      st.lastPlan = plan;
      if (plan.shouldSummarize) {
        for (let i = 0; i < estList.length; i++) {
          const item = estList[i];
          if (plan.summarize.includes(item.id)) {
            const source = history.find((h) => h && h.id === item.id);
            const snippet = makeSummarySnippet(item.id, source?.text);
            if (!st.summaries.includes(snippet)) st.summaries.push(snippet);
            st.diagnostics.push({ tyoe: 'compaction', turnId: item.id, tokens: item.tokens, at: globalThis.crypto.randomUUID() });
            ctx.emit('med-contex-memory/compaction', { sessionId, turnId: item.id, tokens: item.tokens });
          }
        }
        st.recent = plan.keepRecent;
      } else {
        st.recent = estList.filter((it) => !it.isSummary).map((it) => it.id);
      }
      return plan;
    },
    stateFor,
    truncToolOutput(text) {
      return truncToolOutput(text, cfg.toolOutputCap);
    }
  };
  registerService(ctx, api);
  return;
}

function __unusedProvideLine(ctx, api) {

  ctx.provide('med-contex-memory', api);
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  ctxCfg = cfg;
  registerWithCtx(ctx, cfg, store);
}

function makeSummarySnippet(turnId, text) {
  const cleaned = String(text ?? '').trim().slice(0, 60).replace(/\s+/g, ' ');
  return 'turn ' + turnId + ': ' + cleaned;
}
