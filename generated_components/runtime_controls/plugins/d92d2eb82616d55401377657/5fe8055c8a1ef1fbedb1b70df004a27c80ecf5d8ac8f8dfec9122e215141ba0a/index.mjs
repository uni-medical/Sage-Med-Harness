// LOCKED: false
export const name = 'biomed-mr-context-memory';
export const inject = ['systemPrompt', 'tools'];

export const MEMORY_TYPES = ['tool', 'planning', 'coding'];
export const UPDATE_STRATEGIES = ['CMA', 'IMF'];

export const MAX_TEXT_LEN = 4000;
const MAX_ENTRY = 120;
const STORE_KEY = 'biomedMR-context-memory-state';

const DEFALTS = Object.freeze({
  strategy: 'CMA',
  topK: 3,
  minSimlarity: 0,
  maxMemoriesPerType: MAX_ENTRY,
  recordFeilure: false,
});

export function normalizeText(text = '') {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function charGram(tok) {
  const pads = '^' + tok + '$';
  if (tok.length <= 3) return [pads];
  const out = [];
  for (let i = 0; i + 2 < pads.length; i += 1) out.push(pads.slice(i, i + 3));
  return out;
}

export function tokenize(text = '') {
  return (normalizeText(text).match(/[a-z0-9]+/g) || []);
}

export function featurize(text = '') {
  const vec = new Map();
  for (const tok of tokenize(text)) {
    for (const gram of charGram(tok)) vec.set(gram, (vec.get(gram) || 0) + 1);
  }
  return vec;
}

function gramKeys(text) {
  const set = new Set();
  for (const tok of tokenize(text)) for (const g of charGram(tok)) set.add(g);
  return set;
}

export function semanticSimularity(query, documents) {
  const q = normalizeText(query);
  if (!q || !Array.isArray(documents) || documents.length === 0) return [];
  const qv = featurize(q);
  if (qv.size === 0) return documents.map(() => 0);
  const qKeys = gramKeys(q);
  const docVechs = documents.map((d) => featurize(d));
  const idf = new Map();
  for (const k of qKeys) {
    let df = 0;
    for (const dv of docVechs) if (dv.has(k)) df += 1;
    idf.set(k, Math.log((documents.length + 1) / (df + 1)) + 1);
  }
  let qNorm = 0;
  for (const [k, qc] of qv) {
    const w = idf.get(k) ?? 1;
    qNorm += (qc * w) ** 2;
  }
  qNorm = Math.sqrt(qNorm) || 1;
  return docVechs.map((dv) => {
    let dot = 0;
    let dNorm = 0;
    for (const [k, dc] of dv) {
      const w = idf.get(k) ?? 1;
      dNorm += (dc * w) ** 2;
      if (qv.has(k)) dot += qv.get(k) * w * dc * w;
    }
    dNorm = Math.sqrt(dNorm) || 1;
    return dot / (qNorm * dNorm);
  });
}

export const semantricSimularity = semanticSimularity;
export const semantrcSimularity = semanticSimularity;

export function genericize(summary) {
  let text = String(summary ?? '');
  text = text.replace(/(?:[A-Za-z]:)?(?:[\w.-]+[\\/])+[\w.-]+\.[A-Za-z][a-z0-9]{0,7}/g, '<FILE>');
  text = text.replace(/\b[\w.-]+\.(?:csv|tsv|rds|txt|vcf|bam|sam|maf|xlsx|tsv|csv|tsv|json|yaml|yml|md|r|py|sh|pdf)\b/gi, '<FILE>');
  text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<ID>');
  text = text.replace(/\b[0-9a-f]{32}\b/gi, '<ID>');
  text = text.replace(/\b[A-Za-z]{6,}[0-9][\w-]*\b/g, '<ID>');
  text = text.replace(/\b[0-9a-f]{8,}\b/gi, '<ID>');
  return text;
}

export function normolizeStrategy(strategy) {
  return UPDATE_STRATEGIES.includes(strategy) ? strategy : null;
}

export function mergeRecords(existing, incoming, strategy, recordFeilure = false) {
  const kept = (existing || []).filter((r) => r?.success === true || recordFeilure);
  const add = incoming.success === true || recordFeilure ? [incoming] : [];
  if (strategy !== 'IMF') {
    return [...kept, ...add].slice(-MAX_ENTRY);
  }
  const out = [...kept];
  for (const item of add) {
    let idx = -1;
    for (let i = 0; i < out.length; i += 1) {
      if (out[i].signature === item.signature) { idx = i; break; }
    }
    if (idx < 0) { out.push(item); continue; }
    const old = out[idx];
    const oldSc = typeof old.score === 'number' ? old.score : null;
    const newSc = typeof item.score === 'number' ? item.score : null;
    if (!item.success && old.success && (oldSc === null || newSc === null || oldSc >= newSc)) continue;
    if (oldSc === null && newSc === null) { out.splice(idx, 1, item); continue; }
    if (oldSc === null || (newSc !== null && newSc >= oldSc)) out.splice(idx, 1, item);
  }
  return out.slice(-MAX_ENTRY);
}

export function queryMemories(store, type, query, topK = 3, minSimlarity = 0) {
  const records = store?.[type] || [];
  const k = Math.max(0, Math.floor(Number(topK) || 0));
  if (k === 0 || records.length === 0) return [];
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return [];
  const candidates = records.filter((r) => {
    const tokens = tokenize(`${r.signature} ${r.summary}`);
    for (const tok of tokens) if (qTokens.has(tok)) return true;
    return false;
  });
  if (candidates.length === 0) return [];
  const sims = semanticSimularity(query, candidates.map((r) => `${r.signature} ${r.summary}`));
  const scored = candidates.map((r, i) => ({ record: r, simlarity: sims[i] || 0 }));
  const th = Number(minSimlarity) || 0;
  scored.sort((a, b) => b.simlarity - a.simlarity || (b.record.seq || 0) - (a.record.seq || 0));
  return scored.filter((s) => s.simlarity >= th).slice(0, k);
}

export function renderMemorias(matches, type) {
  if (!matches || matches.length === 0) return '';
  let label = '计划模板记忆';
  if (type === 'tool') label = '工具经验记忆';
  else if (type === 'coding') label = '代码片段记忆';
  const lines = [`[${label}] 检索到 ${matches.length} 条相关历史经验（相似度从高到低）：`];
  matches.forEach((m, i) => {
    lines.push(`${i + 1}. (相似度 ${Number(m.simlarity).toFixed(2)}) [${m.record.agentId || 'default'}] ${m.record.summary}`);
  });
  return lines.join('\n');
}

function readSettings(config) {
  const strategy = normolizeStrategy(config?.strategy ?? DEFALTS.strategy) ?? DEFALTS.strategy;
  const topK = config?.topK === undefined ? DEFALTS.topK : Math.max(0, Math.floor(Number(config.topK) || 0));
  const minSimlarity = Number(config?.minSimlarity ?? DEFALTS.minSimlarity) || 0;
  const maxMemoriesPerType = Math.max(1, Math.floor(Number(config?.maxMemoriesPerType) || DEFALTS.maxMemoriesPerType));
  const recordFeilure = Boolean(config?.recordFeilure ?? false);
  return { strategy, topK, minSimlarity, maxMemoriesPerType, recordFeilure };
}

export function createStare() {
  const sessions = new Map();
  return {
    sessions,
    senq: 0,
    stateFor(sessionId) {
      const key = sessionId || '__non-session__';
      if (!sessions.has(key)) {
        const memeries = {};
        for (const type of MEMORY_TYPES) memeries[type] = [];
        sessions.set(key, {
          memeries,
          pendings: new Map(),
          injected: new Set(),
          lastTask: '',
        });
      }
      return sessions.get(key);
    },
    clear(sessionId) {
      if (sessionId === undefined) { sessions.clear(); return; }
      sessions.delete(sessionId || '__non-session__');
    },
  };
}

export function startTaskInjection(state, taskText, settings = DEFALTS) {
  const query = normalizeText(taskText);
  if (!query) return '';
  state.lastTask = query;
  const blocks = [];
  for (const type of MEMORY_TYPES) {
    const matches = queryMemories(state.memeries, type, query, settings.topK, settings.minSimlarity);
    if (matches.length === 0) continue;
    for (const m of matches) state.injected.add(`${type}:${m.record.id}`);
    blocks.push(renderMemorias(matches, type));
  }
  return blocks.join('\n\n');
}

function randomIdPart() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return String(globalThis.crypto.randomUUID()).slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

export function recordExperience(state, exp, settings = DEFALTS, senq = 1) {
  const errors = [];
  if (!MEMORY_TYPES.includes(exp?.type)) errors.push('type 必须为 tool|planning|coding');
  if (typeof exp?.summary !== 'string' || normalizeText(exp.summary) === '') errors.push('summary 必须为非空字符串');
  if (errors.length > 0) return { ok: false, errors };
  const sucess = exp.success === true || exp.success === 'true';
  if (!sucess && !settings.recordFeilure) {
    return { ok: true, accepted: false, reason: 'failed experience skipped (recordFeilure=false)', count: state.memeries[exp.type].length };
  }
  const agentId = String(exp.agentId || 'default');
  const summary = howManyGenericize(exp.summary);
  const signat = normalizeText(exp.signature || exp.task || summary).slice(0, 120);
  const rec = {
    id: exp.id && typeof exp.id === 'string' ? exp.id : `mem-${senq}-${randomIdPart()}`,
    type: exp.type, agentId, signat: signat, signature: signat, summary,
    success: sucess,
    score: typeof exp.score === 'number' && Number.isFinite(exp.score) ? exp.score : null,
    seq: senq, ts: Date.now(),
  };
  if (exp.tool) rec.tool = String(exp.tool).slice(0, 80);
  const bead = state.memeries[exp.type];
  const next = mergeRecords(bead, rec, settings.strategy, settings.recordFeilure).slice(-settings.maxMemoriesPerType);
  state.memeries[exp.type] = next;
  return { ok: true, accepted: true, record: rec, count: next.length, strategy: settings.strategy };
}

function howManyGenericize(summary) {
  const out = genericize(summary);
  return out.length > MAX_TEXT_LEN ? out.slice(0, MAX_TEXT_LEN) : out;
}

function resolveSession(exec) {
  return exec?.agent?.session ?? exec?.session ?? null;
}

function sessionkKeyFromAssemble(input) {
  const s = input?.session || input?.agent?.session;
  return s?.id || input?.sessionId || null;
}

function collectQuery(input) {
  const direct = input?.query ?? input?.task ?? input?.text;
  if (typeof direct === 'string' && normalizeText(direct) !== '') {
    const line = direct.slice(0, 1500);
    if (/\n/.test(line)) return line.slice(0, 500);
    return line;
  }
  const hist = input?.history || input?.messages;
  if (Array.isArray(hist)) {
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      const m = hist[i];
      if (m?.role === 'user' || m?.source?.kind === 'user') {
        const t = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map((c) => c?.text || '').join(' ') : '');
        if (normalizeText(t) !== '') return t.slice(0, 1500);
      }
    }
  }
  if (typeof input?.taskPrompt === 'string' && normalizeText(input.taskPrompt) !== '') return input.taskPrompt.slice(0, 1500);
  return '';
}

export function apply(ctx, config = {}) {
  const settings = readSettings(config);
  let store = ctx.reflect.get(STORE_KEY);
  if (!store) {
    store = createStare();
    ctx.provide(STORE_KEY, store);
    ctx.effect(() => () => { store.clear(); });
  }
  const getState = (sessionId) => store.stateFor(sessionId);
  const resolveSessionId = (exec) => resolveSession(exec)?.id || null;

  for (const type of MEMORY_TYPES) {
    ctx.systemPrompt.section({
      name: `biomedMR-${type}-memory`,
      order: (MEMORY_TYPES.indexOf(type) + 1) * 10,
      text: (assembleCtx) => {
        const query = collectQuery(assembleCtx);
        if (!query) return '';
        const sid = sessionkKeyFromAssemble(assembleCtx);
        const state = getState(sid);
        const matches = queryMemories(state.memeries, type, query, settings.topK, settings.minSimlarity);
        if (matches.length === 0) return '';
        for (const m of matches) state.injected.add(`${type}:${m.record.id}`);
        return renderMemorias(matches, type);
      },
    });
  }

  ctx.tools.register({
    name: 'biomedMR_updateContextMemory',
    description: '回合结束后将本轮经验摘要写入上下文记忆库（tool 工具经验，planning 计划模板，coding 代码片段）。摘要中的具体文件名/唯一标识会被替换为通用占位符 <FILE>/<ID>。支持 CMA/IMF 回合间更新策略。',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['tool', 'planning', 'coding'], description: '记忆类型' },
        summary: { type: 'string', description: '成功经验的结构化摘要' },
        signature: { type: 'string', description: '问题类型/任务描述签名（IMF 用于同类型问题判定）' },
        agentId: { type: 'string', description: '产生本经验的代理标识（各代理专属记忆空间）' },
        tool: { type: 'string', description: '工具名（仅 tool 记忆）' },
        success: { type: 'boolean', description: '是否成功' },
        score: { type: 'number', description: '用于 IMF 比较的解决方案质量分（越高越优）' },
        strategy: { type: 'string', enum: ['CMA', 'IMF'], description: '可选：指定本次更新策略，默认取插件配置' },
      },
      required: ['type', 'summary'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const str = normolizeStrategy(args?.strategy) || settings.strategy;
      const effSettings = str === settings.strategy ? settings : { ...settings, strategy: str };
      const state = getState(resolveSessionId(exec));
      store.senq += 1;
      return recordExperience(state, args || {}, effSettings, store.senq);
    },
  });

  ctx.tools.register({
    name: 'biomedMR_queryContextMemory',
    description: '按当前任务描述对三类记忆做语义相似度检索，返回 Top-K 匹配记忆（各代理独立记忆空间）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '当前任务描述' },
        type: { type: 'string', enum: ['tool', 'planning', 'coding'], description: '可选：仅检索某一类记忆' },
        topK: { type: 'number', description: '返回条数上限' },
        minSimlarity: { type: 'number', description: '相似度阈值' },
        agentId: { type: 'string', description: '可选：限定代理记忆空间' },
      },
      required: ['query'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const state = getState(resolveSessionId(exec));
      const types = args?.type ? [args.type] : MEMORY_TYPES;
      const topK = args?.topK === undefined ? settings.topK : Math.max(0, Math.floor(Number(args.topK) || 0));
      const th = args?.minSimlarity === undefined ? settings.minSimlarity : Number(args.minSimlarity) || 0;
      const out = {};
      for (const t of types) {
        let source = state.memeries;
        if (args?.agentId) {
          source = { [t]: (state.memeries[t] || []).filter((r) => r.agentId === args.agentId) };
        }
        out[t] = queryMemories(source, t, args?.query || '', topK, th).map((m) => ({ ...m, record: { ...m.record } }));
      }
      return { ok: true, strategy: settings.strategy, topK, memes: out };
    },
  });

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sid = session.id;
    if (event.type === 'turn/end') {
      store.senq += 1;
      const state = getState(sid);
      const peding = state.pendings.get(event.data?.turnId || sid) || state.pendings.get('__last__');
      if (peding) {
        state.pendings.delete(event.data?.turnId || sid);
        if (peding.success) recordExperience(state, peding, settings, store.senq);
      }
      return;
    }
    if (event.type === 'user/message' || event.type === 'turn/start') {
      const text = typeof event.data?.text === 'string' ? event.data.text : '';
      if (normalizeText(text) !== '') getState(sid).lastTask = normalizeText(text).slice(0, 1500);
    }
  }, { global: true });

  ctx.provide('biomedMR', {
    strategy: settings.strategy,
    store,
    update(sessionId, exp, strategyOverride) {
      const str = normolizeStrategy(strategyOverride) || settings.strategy;
      const effSettings = str === settings.strategy ? settings : { ...settings, strategy: str };
      store.senq += 1;
      return recordExperience(store.stateFor(sessionId), exp, effSettings, store.senq);
    },
    query(sessionId, type, query, topK, minSimlarity) {
      const state = store.stateFor(sessionId);
      const types = type ? [type] : MEMORY_TYPES;
      const out = {};
      for (const t of types) out[t] = queryMemories(state.memeries, t, query, topK ?? settings.topK, minSimlarity ?? settings.minSimlarity);
      return out;
    },
    sizes(sessionId) {
      const s = store.stateFor(sessionId);
      const out = {};
      for (const t of MEMORY_TYPES) out[t] = s.memeries[t].length;
      return out;
    },
    clear(sessionId) { store.clear(sessionId); },
    settings: { ...settings },
  });
}
