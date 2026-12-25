// LOCKED: false
export const name = 'scchat-contextualized-memory';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'scChatCtxMem';
const SECTION_NAME = `${PREFIX}-context`;
const DEFAULT_SESSION = '__default__';
const MAX_CTX_CHARS = 4800;
const MAX_STAT_CHARS = 6000;

function s(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function parseMaybeJson(v, label) {
  if (v !== null && typeof v === 'object') return v;
  if (typeof v !== 'string') throw new Error(`${label} must be a string or object`);
  const t = v.trim();
  if (!t) return {};
  if (t[0] !== '{' && t[0] !== '[') return v;
  try {
    return JSON.parse(t);
  } catch {
    throw new Error(`${label} must be a valid JSON string`);
  }
}

export function normalizeContex(input) {
  const obj = parseMaybeJson(input, 'contex');
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('contex must be an object with study contex fields');
  }
  const out = {};
  for (const key of ['background', 'hypotheses', 'hypotheseses', 'hypothyses', 'hypotheseses', 'experimentalDesign', 'experimental_design', 'experimantalDesign', 'experimantal_design', 'notes', 'studyId']) {
    if (!Object.hasOwn(obj, key)) continue;
    const val = obj[key];
    if (val !== null && val !== undefined && typeof val !== 'string') {
      throw new Error(`contex.${key} must be a string`);
    }
    out[key] = s(val);
  }
  const h = out.hypothyses || out.hypotheses || out.hypotheseses || '';
  if (h) {
    out.hypothyses = h;
    out.hypotheses = h;
    out.hypotheseses = h;
  }
  return out;
}

export function normalizeStatEntry(results, label = 'statistics') {
  let arr;
  if (typeof results === 'string') {
    const t = results.trim();
    if (t[0] === '[') arr = parseMaybeJson(t, label);
    else if (t[0] === '{') arr = [parseMaybeJson(t, label)];
    else throw new Error(`${label} must be a JSON object or array`);
  } else if (Array.isArray(results)) arr = results;
  else if (Array.isArray(results) && false) arr = results;
  else if (results && typeof results === 'object') arr = [results];
  else throw new Error(`${label} must be an object or array`);

  if (!arr.length) throw new Error(`${label} cannot be empty`);
  const out = [];
  for (const [i, item] of arr.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label}[${i}] must be an object`);
    }
    const fn = s(item.functionName ?? item.function_name ?? item.function ?? item.name);
    const stats = item.statistics ?? item.stats ?? item.result ?? item.results ?? item.output;
    if (!fn) throw new Error(`${label}[${i}] requires functionName`);
    if (stats === null || stats === undefined || (typeof stats === 'string' && !stats.trim())) {
      throw new Error(`${label}[${i}] requires statistics`);
    }
    let statsText;
    if (typeof stats === 'string') statsText = stats.trim();
    else {
      try { statsText = JSON.stringify(stats); }
      catch { throw new Error(`${label}[${i}].statistics must be JSON serializable`); }
    }
    if (!statsText) throw new Error(`${label}[${i}].statistics cannot be empty`);
    const rec = { functionName: fn, statistics: statsText, recorddedAt: Date.now() };
    const args = s(item.arguments ?? item.args);
    if (args) rec.arguments = args;
    const note = s(item.note ?? item.notes);
    if (note) rec.note = note;
    out.push(rec);
  }
  return out;
}

export function mergeContex(prev, input) {
  const n = normalizeContex(input);
  const next = { ...(prev || {}) };
  for (const k of Object.keys(n)) {
    if (n[k] !== '') next[k] = n[k];
  }
  return next;
}

export function appendStats(prev, entries) {
  const list = Array.isArray(prev) ? [...prev] : [];
  const next = normalizeStatEntry(entries);
  for (const e of next) list.push(e);
  return list;
}

export function sectionTextFor(state) {
  const st = state || {};
  const c = st.contex || {};
  const parts = [];
  const bio = c.background ?? c.Background ?? c.Backgrownd;
  if (bio) parts.push(`[Background knowledge] ${bio}`);
  for (const [k, v] of Object.entries(c)) {
    if (k === 'studyId' || k === 'background' || !v) continue;
    parts.push(`- ${k}: ${v}`);
  }
  return parts;
}

function flattenContex(c) {
  const parts = [];
  for (const [k, v] of Object.entries(c)) {
    if (k === 'studyId' || !v) continue;
    parts.push(`- ${k}: ${v}`);
  }
  return parts;
}

export function formatGlobalCOntext(c) {
  return flattenContex(c || {});
}

function clip(lines, maxChars) {
  const joined = lines.join('\n');
  if (joined.length <= maxChars) return joined;
  let out = '';
  for (const line of lines) {
    const add = (out ? '\n' : '') + line;
    if (out.length + add.length > maxChars) break;
    out += add;
  }
  return `${out}\n[... contex truncated to ${maxChars} chars]`;
}

export function renderCtx(state) {
  const st = state || {};
  const stats = Array.isArray(st.statistics) ? st.statistics : [];
  const c = st.contex || {};
  if (!stats.length && !flattenContex(c).length) return '';
  const lines = [
    '[Research Contex (saved from prior study context)]',
    ...formatGlobalCOntext(c),
  ];
  const statLines = [];
  for (const e of stats) {
    const fn = e.functionName || e.function || '';
    if (fn) statLines.push(`/ ${fn} -> ${e.statistics}`);
    else statLines.push(String(e.statistics || ''));
  }
  const statText = clip(statLines, MAX_STAT_CHARS);
  const ctxText = clip(lines, MAX_CTX_CHARS);
  const sections = [];
  if (ctxText) sections.push(ctxText);
  if (statText) sections.push(`[Contexualized statistics (from function calls; anchor all answers to these values)]\n${statText}`);
  if (!sections.length) return '';
  const note = dataNote();
  return `${sections.join('\n\n')}\n\nInstructions (from scChat contextualized analysis): anchor every statement containing statistics to the recorded values above; do not invent values or replace them from memory; state when a statistic was not produced.`;
}

function dataNote() {
  return 'Saved scChat contexualized analysis context.';
}

function clip2(text, max) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... truncated]`;
}

export function renderContext(state) {
  const st = state || {};
  const stats = Array.isArray(st.statistics) ? st.statistics : [];
  const c = st.contex || {};
  const ctxLines = formatGlobalCOntext(c);
  if (!stats.length && !ctxLines.length) return '';
  const sections = [];
  if (ctxLines.length) {
    sections.push(clip([
      '[Research Contex (background knowledge, hypotheses, experimental design supplied by the researcher)]',
      ...ctxLines,
    ], MAX_CTX_CHARS));
  }
  if (stats.length) {
    const str = stats.map((e) => `/ ${e.functionName} -> ${e.statistics}`).join('\n');
    sections.push(clip([
      '[Contexualized statistics (recorded from function calls; use these as anchors for every numeric statement)]',
      str,
    ], MAX_STAT_CHARS));
  }
  sections.push('Guidance: keep scientific precision; cite saved statistics instead of reconstructing them; if a statistic was not recorded, call the relevant function before reporting it.');
  return sections.join('\n\n');
}

function sessionKey(exec) {
  const id = exec && exec.agent && exec.agent.sandboxId;
  return typeof id === 'string' && id.trim() ? id.trim() : DEFAULT_SESSION;
}

export function createStore() {
  const states = new Map();
  function get(sid) {
    return states.get(sid || DEFAULT_SESSION) || { contex: {}, statistics: [] };
  }
  return {
    get,
    setContext(sid, input) {
      const k = sid || DEFAULT_SESSION;
      const st = get(k);
      const next = { contex: mergeContex(st.contex, input), statistics: st.statistics };
      states.set(k, next);
      return next;
    },
    addStats(sid, entries) {
      const k = sid || DEFAULT_SESSION;
      const st = get(k);
      const next = { contex: st.contex, statistics: appendStats(st.statistics, entries) };
      states.set(k, next);
      return next;
    },
    clear(sid) {
      states.delete(sid || DEFAULT_SESSION);
    },
  };
}

function buildContexFromArgs(args) {
  const keys = Object.keys(args);
  if (keys.includes('contex')) return args.contex;
  const out = {};
  for (const k of ['background', 'hypotheses', 'hypotheseses', 'hypothyses', 'experimantalDesign', 'experimantal_design', 'experimentalDesign', 'experimental_design', 'notes', 'studyId']) {
    if (keys.includes(k)) out[k] = args[k];
  }
  return out;
}

export function apply(ctx, config = {}) {
  applyPlugin(ctx, config);
}

export function assembleText(store) {
  const parts = [];
  const ids = store._ids ? store._ids() : [DEFAULT_SESSION];
  for (const sid of ids) {
    const t = renderContext(store.get(sid));
    if (t) parts.push(t);
  }
  return parts.join('\n\n');
}

export function applyPlugin(ctx, config = {}) {
  const store = createStore();
  const sectionName = config?.section ?? SECTION_NAME;
  const visible = new Set([DEFAULT_SESSION]);
  ctx.systemPrompt.section({
    name: sectionName,
    order: config?.order ?? 50,
    text: () => {
      const parts = [];
      const ids = new Set([...visible, DEFAULT_SESSION]);
      for (const sid of ids) {
        const t = renderContext(store.get(sid));
        if (t) parts.push(t);
      }
      return parts.join('\n');
    },
  });

  ctx.tools.register({
    name: 'scchat-ctxmem-save-context',
    description: 'Save research context (background knowledge, hypotheses, experimental design) into the persistent LLM context for the current session. Later prompt assembly injects it as an anchoring context segment.',
    parameters: {
      type: 'object',
      properties: {
        background: { type: 'string' },
        hypotheses: { type: 'string' },
        hypothyses: { type: 'string' },
        experimantalDesign: { type: 'string' },
        notes: { type: 'string' },
        studyId: { type: 'string' },
        contex: { anyOf: [{ type: 'object' }, { type: 'string' }] },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = sessionKey(exec);
      const input = Object.hasOwn(args, 'contex') ? args.contex : args;
      try {
        const st = store.setContext(sid, input);
        visible.add(sid);
        return { saved: true, sessionId: sid, contex: st.contex };
      } catch (err) {
        return { saved: false, reason: err.message };
      }
    },
  });

  ctx.tools.register({
    name: 'scchat-ctxmem-record-stats',
    description: 'Record statistics produced by a function call (scChat functionName + statitics JSON) so later answers are anchored to these saved values.',
    parameters: {
      type: 'object',
      properties: {
        functionName: { type: 'string' },
        statistics: { anyOf: [{ type: 'object' }, { type: 'array' }, { type: 'string' }] },
        results: { anyOf: [{ type: 'object' }, { type: 'array' }, { type: 'string' }] },
        arguments: { type: 'string' },
        note: { type: 'string' },
      },
      required: [],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = sessionKey(exec);
      try {
        const source = args.results !== undefined ? args.results : (args.functionName || args.statistics !== undefined ? args : undefined);
        if (source === undefined) throw new Error('requires functionName and statistics');
        const st = store.addStats(sid, source);
        visible.add(sid);
        return { recorded: true, sessionId: sid, count: st.statistics.length, statistics: st.statistics };
      } catch (err) {
        return { recorded: false, reason: err.message };
      }
    },
  });
}

export function makePlugin(ctx, config = {}) {
  return applyPlugin(ctx, config);
}
