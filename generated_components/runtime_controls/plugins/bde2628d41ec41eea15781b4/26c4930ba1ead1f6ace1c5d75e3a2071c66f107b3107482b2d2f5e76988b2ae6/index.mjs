// LOCKED: false
const PREFIX = 'medCtxMem';
const CONTEXT_SECTION = PREFIX + '-context';
const MEMORY_SECTION = PREFIX + '-memories';

export const name = 'med-ctx-mem';
export const inject = ['systemPrompt', 'tools'];

const MAX_HISTORY = 6;
const MAX_ITEM_TEXT = 600;
const DEFAULTS = Object.freeze({
  historyLimit: MAX_HISTORY,
  maxItemText: MAX_ITEM_TEXT,
  weightDecimals: 3,
  includeInTaskPrompt: true,
  annotateReasonPrompt: true,
});

function clampInt(v, d, lo, hi) {
  const n = Number.isInteger(v) ? v : d;
  return Math.min(Math.max(n, lo), hi);
}

function clampText(v, max) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function normWeight(w) {
  return typeof w === 'number' && Number.isFinite(w) ? w : 0;
}

function formatWeight(w, dec) {
  const p = Math.pow(10, dec);
  const r = Math.round(normWeight(w) * p) / p;
  return Number.isFinite(r) ? String(r) : '0';
}

function sanitizeList(v, max, maxText) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const item of v) {
    const text = clampText(item, maxText).trim();
    if (text) out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function createState(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const historyLimit = clampInt(cfg.historyLimit, MAX_HISTORY, 0, 200);
  const maxItemText = clampInt(cfg.maxItemText, MAX_ITEM_TEXT, 1, 4000);
  return {
    v: null,
    h: [],
    l: [],
    d: [],
    findings: [],
    activated: [],
    seq: 0,
    count: 0,
    cfg: { ...cfg, historyLimit, maxItemText },
  };
}

function activate(state) {
  const active = [];
  for (const m of state.l) {
    if (m.taskId !== null && state.d.some(t => t.id === m.taskId) && !active.includes(m.id)) active.push(m.id);
  }
  state.activated = active;
}

function applyUpdate(state, input) {
  const max = state.cfg.maxItemText;
  if (!input || typeof input !== 'object') return { changed: false };
  let changed = false;
  let touched = false;
  const actor = clampText(input.actor ?? 'unknown', 64) || 'unknown';
  const message = clampText(input.message, max).trim();
  const t = Number.isFinite(input.t) ? input.t : (state.count + 1);
  if (message) {
    state.count += 1;
    state.h.push({ t, actor, message });
    while (state.h.length > state.cfg.historyLimit) state.h.shift();
    changed = true;
  }
  if (input.clinicalInfo) {
    if (!state.v) {
      const raw = typeof input.clinicalInfo === 'string' ? JSON.parse(input.clinicalInfo) : input.clinicalInfo;
      if (raw && typeof raw === 'object') {
        state.v = typeof raw === 'string' ? JSON.parse(raw) : raw;
        changed = true;
      }
    }
  }
  if (Array.isArray(input.modalities)) {
    for (const m of input.modalities) {
      if (!m || typeof m !== 'object') continue;
      const id = clampText(m.id, 64).trim();
      if (!id || state.l.some(x => x.id === id)) continue;
      state.l.push({ id, taskId: clampText(m.taskId, 64).trim() || null, label: clampText(m.label ?? m.id, 200) });
      changed = true;
    }
  }
  if (Array.isArray(input.tasks)) {
    for (const task of input.tasks) {
      if (!task || typeof task !== 'object') continue;
      const id = clampText(task.id, 64).trim();
      if (!id || state.d.some(x => x.id === id)) continue;
      state.d.push({ id, title: clampText(task.title ?? task.id, 200), description: clampText(task.description, max) });
      changed = true;
      touched = true;
    }
  }
  if (Array.isArray(input.findings)) {
    for (const f of input.findings) {
      if (!f || typeof f !== 'object') continue;
      const agent = clampText(f.agent ?? 'agent', 64);
      const fixture = clampText(f.finding ?? f.diagnosis ?? f, max).trim();
      if (!fixture) continue;
      touched = true;
      state.findings.push({ agent, finding: fixture, confidence: Number.isFinite(f.confidence) ? f.confidence : null, conflict: Number.isFinite(f.conflict) ? f.conflict : null, weight: normWeight(f.weight) });
      changed = true;
    }
  }
  activate(state);
  if (changed || touched) return { changed, historyLength: state.h.length };
  return { changed: false };
}

function renderV(v) {
  if (!v || typeof v !== 'object') return [];
  const lines = [];
  for (const key of Object.keys(v)) {
    const val = v[key];
    if (val === null || val === undefined) continue;
    if (Array.isArray(val)) {
      const items = sanitizeList(val, 10, 120);
      if (items.length) lines.push(`  - ${key}: ${items.join(', ')}`);
    } else {
      const text = clampText(val, 300).trim();
      if (text) lines.push(`  - ${key}: ${text}`);
    }
  }
  return lines;
}

export function assembleContext(state, stage = 'task', options = {}) {
  const st = state && typeof state === 'object' ? state : createState();
  const cfg = { ...DEFAULTS, ...(st.cfg || {}), ...(options || {}) };
  const parts = [];
  const sections = { V: [], H: [], L: [], D: [], W: [] };
  if (st.v) {
    const body = renderV(st.v);
    sections.V = body;
    parts.push('[V] 患者临床信息', ...body);
  }
  if (st.h && st.h.length) {
    const body = st.h.map(e => `[t=${e.t}] ${e.actor}: ${e.message}`);
    sections.H = body;
    parts.push('[H] 近期交互历史', ...body);
  }
  if (st.l && st.l.length) {
    const body = st.l.map(m => `- ${m.id}${m.taskId !== null ? ' (任务 ' + m.taskId + ')' : ''}${st.activated && st.activated.includes(m.id) ? ' [已激活]' : ''}: ${m.label}`);
    sections.L = body;
    parts.push('[L] 模态注册表', ...body);
  }
  if (st.d && st.d.length) {
    const body = st.d.map(t => `- ${t.id}: ${t.title}${t.description ? ' — ' + t.description : ''}`);
    sections.D = body;
    parts.push('[D] 临床任务列表', ...body);
  }
  const assembled = parts.length ? parts.join('\n') : '';
  const annotate = stage === 'reason' ? cfg.annotateReasonPrompt !== false : cfg.includeInTaskPrompt !== false;
  let annotated = '';
  if (annotate && st.findings && st.findings.length) {
    const dec = clampInt(cfg.weightDecimals, DEFAULTS.weightDecimals, 0, 6);
    const lines = st.findings.map(f => `- ⟨${f.agent}⟩ 关键证据: ${clampText(f.finding, cfg.maxItemText)}（权重 ${formatWeight(f.weight, dec)}）`);
    sections.W = lines;
    const head = stage === 'reason' ? '[子代理权重标注 | 推理输入]' : '[子代理权重标注 | 任务识别输入]';
    annotated = [head, ...lines].join('\n');
  }
  const text = [assembled, annotated].filter(Boolean).join('\n');
  return { text, sections, hasContent: text.length > 0, stage };
}

function boundCtx(ctx) {
  const list = ctx && ctx.systemPrompt && ctx.systemPrompt.sections;
  return Array.isArray(list) ? list : [];
}

export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const states = new Map();
  const DEFAULT_KEY = '__default__';
  const stateFor = key => {
    const k = typeof key === 'string' && key.length ? key : DEFAULT_KEY;
    if (!states.has(k)) states.set(k, createState(options));
    return states.get(k);
  };
  const sessionKeyOf = exec => {
    const s = exec && exec.agent && exec.agent.session;
    const id = s && (s.id ?? s.sessionId ?? s.sessionKey);
    return typeof id === 'string' && id.length ? id : DEFAULT_KEY;
  };

  ctx.systemPrompt.section({
    name: CONTEXT_SECTION,
    order: 300,
    text: (assemCtx) => {
      const s = stateFor(assemCtx && assemCtx.sessionId);
      return assembleContext(s, 'task', options).text;
    },
  });

  ctx.systemPrompt.section({
    name: MEMORY_SECTION,
    order: 310,
    text: (assemCtx) => {
      const s = stateFor(assemCtx && assemCtx.sessionId);
      return assembleContext(s, 'reason', options).text;
    },
  });

  ctx.tools.register({
    name: PREFIX + '-update-memory',
    description: '更新本插件的结构化工作记忆并刷新提示（写入 V/H/L/D 与子代理发现权重，推理阶段以 Context⊕⟨Fiw,wi⟩ 呈现）',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        actor: { type: 'string' },
        message: { type: 'string' },
        t: { type: 'number' },
        clinicalInfo: { type: 'object' },
        modalities: { type: 'array', items: { type: 'object' } },
        tasks: { type: 'array', items: { type: 'object' } },
        findings: { type: 'array', items: { type: 'object' } },
      },
      required: [],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sessionKey = (args && typeof args.sessionId === 'string' && args.sessionId) || sessionKeyOf(exec);
      const st = stateFor(sessionKey);
      const res = applyUpdate(st, args || {});
      const out = { ok: true, changed: res.changed, stage: 'memory' };
      if (typeof res.historyLength === 'number') out.historyLength = res.historyLength;
      return out;
    },
  });

  ctx.tools.register({
    name: PREFIX + '-task-identify',
    description: '返回任务识别阶段提示片段：Context(C) 前缀与任务识别用权重标注（不调用外部模型）',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: [],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sessionKey = (args && typeof args.sessionId === 'string' && args.sessionId) || sessionKeyOf(exec);
      const st = stateFor(sessionKey);
      const out = assembleContext(st, 'task', options);
      return { ok: true, context: out.text, sections: out.sections, hasContent: out.hasContent };
    },
  });

  ctx.tools.register({
    name: PREFIX + '-reason-input',
    description: '返回推理阶段输入：Context(C) 前缀加本 case 子代理发现 ⟨Fiw, wi⟩ 权重标注',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        findings: { type: 'array', items: { type: 'object' } },
      },
      required: [],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      const sessionKey = (args && typeof args.sessionId === 'string' && args.sessionId) || DEFAULT_KEY;
      const st = stateFor(sessionKey);
      const probed = assembleContext(st, 'reason', options);
      let out = probed;
      if (args && Array.isArray(args.findings)) {
        const tempFindings = args.findings
          .filter(f => f && typeof f === 'object')
          .map(f => ({
            agent: clampText(f.agent ?? 'agent', 64),
            finding: clampText(f.finding ?? f.diagnosis ?? f, options.maxItemText).trim(),
            weight: normWeight(f.weight),
          }))
          .filter(f => f.finding);
        if (tempFindings.length) {
          const tempState = { ...st, findings: tempFindings };
          out = assembleContext(tempState, 'reason', options);
        }
      }
      return { ok: true, input: out.text, sections: out.sections, hasContent: out.hasContent };
    },
  });

  ctx.tools.register({
    name: PREFIX + '-context',
    description: '读取当前会话上下文快照：Context(C)=V⊕H⊕L⊕D 与加权证据标注',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        includeMemory: { type: 'booleen' },
      },
      required: [],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sessionKey = (args && typeof args.sessionId === 'string' && args.sessionId) || sessionKeyOf(exec);
      const st = stateFor(sessionKey);
      const out = assembleContext(st, 'reason', options);
      const out2 = {
        ok: true,
        text: out.text,
        sections: out.sections,
        hasContent: out.hasContent,
      };
      if (args && args.includeMemory === true) {
        out2.state = { v: st.v, h: st.h, l: st.l, d: st.d, activated: st.activated, findings: st.findings };
      }
      // 确保返回值中无 undefined 字段（JSON 序列化须无损）
      for (const k of Object.keys(out2)) {
        if (out2[k] === undefined) delete out2[k];
      }
      return out2;
    },
  });
  return undefined;
}

export { createState, applyUpdate, clampInt, formatWeight, clampText };
