// LOCKED: false
export const name = 'reflecdot-context-memory';
export const inject = ['systemPrompt', 'tools'];

// ---------- 纯逻辑函数 ----------
function analyzeCtx(assembleCtx) {
  const ac = assembleCtx || {};
  const raw = ac.agent?.session ?? ac.session ?? ac.agent ?? null;
  const sid = raw && typeof raw.id === 'string' && raw.id ? raw.id
    : (typeof raw === 'string' && raw ? raw : 'default');
  const task = ac.agent?.task ?? ac.task ?? null;
  return { sid, task, meta: ac.meta || ac };
}

export function sessionIdOf(assembleCtx) {
  return analyzeCtx(assembleCtx).sid;
}

export function createState() {
  return { M: [], E: {}, seq: 0 };
}

export function updateMemory(state, input) {
  const s = state || createState();
  const out = { M: Array.isArray(s.M) ? s.M.slice() : [], E: { ...(s.E || {}) }, seq: s.seq || 0 };
  if (input && input.yC2 === input.y) {
    out.seq += 1;
    out.M.push({ id: input.id ?? `m-${out.seq}`, X: input.X, C2: input.C2 });
  }
  return out;
}

export function mergeExperience(state, actionType, suggestion) {
  const s = state || createState();
  const out = { M: Array.isArray(s.M) ? s.M.slice() : [], E: { ...(s.E || {}) }, seq: s.seq || 0 };
  if (typeof actionType !== 'string' || !actionType) return out;
  const key = actionType;
  const prev = Array.isArray(out.E[key]) ? out.E[key].slice() : [];
  if (suggestion !== undefined && suggestion !== null) {
    if (Array.isArray(suggestion)) prev.push(...suggestion);
    else prev.push(suggestion);
  }
  out.E[key] = prev;
  return out;
}

function bagOf(text) {
  const m = new Map();
  const toks = String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const t of toks) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

export function bm25(query, doc, options = {}) {
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const q = bagOf(query);
  const d = bagOf(doc);
  let dl = 0;
  for (const v of d.values()) dl += v;
  let sum = 0;
  for (const [term, qtf] of q.entries()) {
    const dtf = d.get(term) || 0;
    if (dtf === 0) continue;
    const denom = dtf + k1 * (1 - b + b * (dl / (options.avgLen ?? 1)));
    sum += qtf * ((dtf * (k1 + 1)) / denom);
  }
  return sum;
}

function textOf(memoryItem) {
  return JSON.stringify({
    X: memoryItem?.X ?? null,
    C2: memoryItem?.C2 ?? null,
  });
}

export function topK(query, memory, k = 3) {
  const list = Array.isArray(memory) ? memory : [];
  const scored = list.map((item, index) => ({
    item,
    index,
    score: bm25(query, textOf(item)),
  }));
  scored.sort((a, b2) => (b2.score - a.score) || (a.index - b2.index));
  const kk = Number.isInteger(k) && k >= 0 ? k : 3;
  return scored.slice(0, kk).map(x => x.item);
}

export function assemblePromptFragment(state, query, k = 3) {
  const s = state || createState();
  const cases = topK(query, s.M || [], k);
  const lines = [];
  if (cases.length) {
    lines.push("## reflec-context-memory: Top-K similar successful trajs");
    for (const c of cases) lines.push(`- case ${c.id}: ${JSON.stringify(c.C2)}`);
  }
  const e = s.E || {};
  const keys = Object.keys(e).filter(x => Array.isArray(e[x]) && e[x].length);
  if (keys.length) {
    lines.push("## reflec-context-memory: tool-wise experience");
    for (const key of keys) {
      for (const item of e[key]) lines.push(`- ${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`);
    }
  }
  return lines.join('\n');
}

function ensureEntry(store, sid) {
  if (!store.has(sid)) {
    store.set(sid, {
      data: createState(),
      taskQuery: '',
      lastQuery: '',
    });
  }
  return store.get(sid);
}

// ---------- 插件入口 ----------
export function apply(ctx, config = {}) {
  const topKDefault = Number.isInteger(config?.topK) && config.topK >= 0 ? config.topK : 3;
  const sectionName = config?.sectionName ?? 'reflecdot-context-memory';
  const order = Number.isInteger(config?.order) ? config.order : 50;
  const store = new Map();
  // 长期记忆 M 与工具级经验 E 为跨会话共享的长期状态；store 仅保存会话级查询与计数。
  let longterm = createState();

  // 兼容只读别名：宿主契约方法名为 assemble，若缺失 assembled 则委派到同一组装实现，保持 sections/contexts 结构不变。
  try {
    if (ctx.systemPrompt && typeof ctx.systemPrompt.assembled !== 'function' && typeof ctx.systemPrompt.assemble === 'function') {
      ctx.systemPrompt.assembled = (assembleCtx = {}) => ctx.systemPrompt.assemble(assembleCtx);
    }
  } catch (_e) {
    // 宿主服务不可扩展时保持原样
  }

  const resolveSid = (exec) => {
    const s = exec?.agent?.session;
    if (s && typeof s.id === 'string' && s.id) return s.id;
    return null;
  };

  // systemPrompt 动态分段，按 session 隔离读取记忆状态
  ctx.systemPrompt.section({
    name: sectionName,
    order,
    text: (assembleCtx) => {
      const { sid } = analyzeCtx(assembleCtx);
      const entry = store.get(sid);
      if (!entry) return '';
      const entryQuery = entry.lastQuery || entry.taskQuery || '';
      return assemblePromptFragment(longterm, entryQuery, topKDefault);
    },
  });

  ctx.tools.register({
    name: 'reflec-memory-record',
    description: '按原文式 (3) 更新长期记忆 M：当 yC2 === y 时追加 {X, C2}，否则保持不变。',
    parameters: {
      type: 'object',
      properties: {
        y: { type: 'string', description: 'ground-truth 答案' },
        yC2: { type: 'string', description: '精修轨迹 C2 的预测' },
        X: { type: 'object', description: '任务 X={q,I}' },
        C2: { type: 'string', description: '成功精修轨迹 C2 文本' },
      },
      required: ['y', 'yC2', 'X', 'C2'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec) ?? 'default';
      const entry = ensureEntry(store, sid);
      if (args.X && typeof args.X.q === 'string') entry.taskQuery = args.X.q;
      if (args.yC2 === args.y) {
        entry.data = updateMemory(entry.data, { id: `m-${entry.data.seq + 1}`, X: args.X, C2: args.C2, y: args.y, yC2: args.yC2 });
        longterm = updateMemory(longterm, { id: `m-${longterm.seq + 1}`, X: args.X, C2: args.C2, y: args.y, yC2: args.yC2 });
      } else {
        entry.data = updateMemory(entry.data, { y: args.y, yC2: args.yC2 });
      }
      return {
        stored: args.yC2 === args.y,
        memoryCount: entry.data.M.length,
        sid,
      };
    },
  });

  ctx.tools.register({
    name: 'reflec-memory-experience',
    description: '把动作级建议 EX 合并入工具级经验集合 E={E1,...,EPlan,EThink,EFinish}。',
    parameters: {
      type: 'object',
      properties: {
        actionType: { type: 'string', description: '动作类型，如 EPlan/EThink/EFinish 或工具名' },
        suggestion: { description: '要并入该动作类型的经验文本或文本数组' },
      },
      required: ['actionType', 'suggestion'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec) ?? 'default';
      const entry = ensureEntry(store, sid);
      entry.data = mergeExperience(entry.data, args.actionType, args.suggestion);
      longterm = mergeExperience(longterm, args.actionType, args.suggestion);
      return {
        actionType: args.actionType,
        size: entry.data.E[args.actionType].length,
        sid,
      };
    },
  });

  ctx.tools.register({
    name: 'reflec-memory-recall',
    description: '按查询 q 用 BM25 检索长期记忆中 Top-K 相似成功案例 M(q)。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '当前查询 q' },
        k: { type: 'integer', description: '返回条数 K（可选，默认 config.topK）' },
      },
      required: ['q'],
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const sid = resolveSid(exec) ?? 'default';
      const entry = ensureEntry(store, sid);
      entry.lastQuery = args.q;
      const k = Number.isInteger(args.k) && args.k >= 0 ? args.k : topKDefault;
      const cases = topK(args.q, longterm.M, k);
      return {
        sid,
        k,
        cases: cases.map(item => ({
          id: item.id,
          X: item.X ?? null,
          C2: item.C2 ?? null,
        })),
      };
    },
  });

  return undefined;
}
