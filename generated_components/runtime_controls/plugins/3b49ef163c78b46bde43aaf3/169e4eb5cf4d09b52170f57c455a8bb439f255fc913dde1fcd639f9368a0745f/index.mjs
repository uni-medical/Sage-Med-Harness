// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'med-evidence-memory';
export const inject = ['systemPrompt', 'tools'];

const DEFAULT_RECENT_IMAGES = 3;
const DEFAULT_INJECT_CHAR = 3500;
const MAX_RECALL = 40;

export function normalizeKey(kind, rawKey) {
  const base = String(kind || '').trim().toLowerCase();
  if (!base) return '';
  let tail = String(rawKey ?? '').trim();
  if (!tail) return base;
  return `${base}:${tail}`;
}

export function nextSequenceId(store, kind) {
  const k = String(kind || 'item').trim().toLowerCase() || 'item';
  const n = (store.counters[k] || 0) + 1;
  store.counters[k] = n;
  const id = `${k}-${n}`;
  if (Array.isArray(store.historyLog)) store.historyLog.push({ id, kind: k });
  return id;
}

export function parseJsonishArg(value, fieldName) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    const t = value.trim();
    if (!t) return null;
    try {
      return JSON.parse(t);
    } catch {
      throw new Error(`${fieldName} 不是合法 JSON`);
    }
  }
  throw new Error(`${fieldName} 类型非法`);
}

export function createEmptyStore() {
  return {
    sessionId: null,
    counters: {},
    views: [],
    measurements: [],
    notes: [],
    findings: [],
    answers: [],
    handoffs: [],
    historyLog: []
  };
}

export function ensureStore(stores, sessionId, makeId) {
  const sid = String(sessionId || 'default-session');
  let s = stores.get(sid);
  if (!s) {
    s = createEmptyStore();
    s.sessionId = sid;
    stores.set(sid, s);
  }
  if (!s.handoffs.length) s.counters = s.counters || {};
  return s;
}

export function findRecord(store, id) {
  const list = [
    ...(store.views || []),
    ...(store.measurements || []),
    ...(store.notes || []),
    ...(store.findings || []),
    ...(store.answers || []),
    ...(store.handoffs || [])
  ];
  return list.find((x) => x && x.id === id) || null;
}

export function recordView(store, args) {
  const location = args.location ?? null;
  const viewingParameters = args.viewingParameters ?? null;
  const imageRef = args.imageRef ?? null;
  if (location === null && viewingParameters === null && imageRef === null) {
    throw new Error('view missing location/viewingParameters/imageRef');
  }
  const id = nextSequenceId(store, 'view');
  const entry = { id, kind: 'view', location, viewingParameters, imageRef, createdAt: Date.now(), note: args.note ? String(args.note) : '' };
  store.views.push(entry);
  return entry;
}

export function recordMeasurement(store, args) {
  const toolName = String(args.toolName || '').trim();
  if (!toolName) throw new Error('measurement missing toolName');
  let toolArgs = null;
  if (args.toolArgs !== undefined) {
    toolArgs = typeof args.toolArgs === 'string' ? (parseJsonishArg(args.toolArgs, 'toolArgs') ?? args.toolArgs) : parseJsonishArg(args.toolArgs, 'toolArgs');
  }
  let result = null;
  if (args.result !== undefined) {
    if (typeof args.result === 'string') result = args.result;
    else result = args.result;
  }
  if (result === null || result === undefined) throw new Error('measurement missing result');
  const id = nextSequenceId(store, 'measure');
  const entry = { id, kind: 'measurement', toolName, toolArgs, result, createdAt: Date.now() };
  store.measurements.push(entry);
  return entry;
}

export function recordNote(store, args) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('note missing text');
  const id = nextSequenceId(store, 'note');
  const entry = { id, kind: 'note', text, evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : [], createdAt: Date.now() };
  store.notes.push(entry);
  return entry;
}

export function recordFinding(store, args) {
  const desc = String(args.description || args.text || '').trim();
  if (!desc) throw new Error('finding missing description');
  const id = nextSequenceId(store, 'finding');
  const entry = {
    id, kind: 'finding', description: desc,
    location: args.location ?? null,
    measurementRefs: Array.isArray(args.measurementRefs) ? args.measurementRefs.map(String) : (Array.isArray(args.measurementRefs) ? args.measurementRefs.map(String) : []),
    confidence: args.confidence ?? null,
    createdAt: Date.now()
  };
  store.findings.push(entry);
  return entry;
}

export function recordAnswer(store, args) {
  const text = String(args.text || '').trim();
  if (!text) throw new Error('answer missing text');
  const id = nextSequenceId(store, 'answer');
  const entry = { id, kind: 'answer', text, evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : [], revision: (store.answers.length), createdAt: Date.now() };
  store.answers.push(entry);
  return entry;
}

export function recentViews(store, count) {
  const k = Number.isNaN(Number(count)) ? DEFAULT_RECENT_IMAGES : Math.max(0, Math.min(50, Number(count)));
}

export function clampRecent(count) {
  const c = Number(count);
  if (!Number.isFinite(c) || c < 0) return 0;
  return Math.min(Math.trunc(c), 50);
}

export function buildSummaryText(store, maxChars) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.trunc(Number(maxChars)) : DEFAULT_INJECT_CHAR;
  const parts = [];
  const push = (line) => { if (line) parts.push(line); };
  if (store.handoffs.length) {
    const h = store.handoffs[store.handoffs.length - 1];
    push('## Evidence Memory Handoff');
    push(h.text);
    push('');
  }
  if (store.notes.length) {
    push('### Working Notes');
    for (const n of store.notes) push(`- [${n.id}] ${n.text}`);
    push('');
  }
  if (store.findings.length) {
    push('### Findings');
    for (const f of store.findings) {
      const refs = f.measurementRefs.length ? ` refs=${f.measurementRefs.join(',')}` : '';
      push(`- [${f.id}] ${f.description}${f.location ? ` @${typeof f.location === 'string' ? f.location : JSON.stringify(f.location)}` : ''}${refs}`);
    }
    push('');
  }
  if (store.answers.length) {
    const a = store.answers[store.answers.length - 1];
    push('### Current Answer');
    push(`[${a.id}] ${a.text}`);
    push('');
  }
  if (store.views.length) {
    push('### Recent Images');
    const rv = clampRecent(DEFAULT_RECENT_IMAGES);
    const recent = rv > 0 ? store.views.slice(-rv) : store.views.slice(-DEFAULT_RECENT_IMAGES);
    for (const v of recent) push(`- [${v.id}] ${JSON.stringify({ location: v.location, viewingParameters: v.viewingParameters, imageRef: v.imageRef })}`);
    const older = store.views.length - recent.length;
    if (older > 0) push(`- (+${older} earlier view(s) retrievable by identifier)`);
    push('');
  }
  const total = parts.join('\n').trim();
  if (total.length <= cap) return total;
  return total.slice(0, cap) + '\n...(truncated; use medMemoryRecall with identifiers to retrieve the rest)';
}

export function makeSummaryTitle(store) {
  return `Evidence Memory (session ${store.sessionId})`;
}

export function handoffSummaryText(args, store) {
  const parts = [];
  if (args.progress) parts.push(`Progress: ${args.progress}`);
  if (args.remainingTasks) parts.push(`Remaining tasks: ${args.remainingTasks}`);
  if (args.summary) parts.push(`Summary: ${args.summary}`);
  if (!parts.length) parts.push(`Handoff recorded; ${store.notes.length} note(s), ${store.findings.length} finding(s), ${store.views.length} view(s) retained.`);
  return parts.join('\n');
}

export function apply(ctx, config = {}) {
  const recentImageCount = config?.recentImageCount ?? DEFAULT_RECENT_IMAGES;
  const injectChars = config?.injectChars ?? DEFAULT_INJECT_CHAR;
  const stores = new Map();
  let lastSessionId = null;
  const resolveSession = (exec) => {
    const a = exec?.agent;
    if (a && a.session && a.session.id) { lastSessionId = a.session.id; return a.session; }
    if (a && a.id) { lastSessionId = a.id; return null; }
    return null;
  };
  const sidOf = (exec) => {
    const s = resolveSession(exec);
    return (s && s.id) || lastSessionId || 'default-session';
  };
  const storeFor = (exec) => ensureStore(stores, sidOf(exec));

  ctx.systemPrompt.section({
    name: 'medMemory-context',
    order: 800,
    text: (assembleCtx) => {
      const sid = assembleCtx?.sessionId || assembleCtx?.session?.id || lastSessionId || 'default-session';
      const st = stores.get(String(sid));
      if (!st) return '';
      if (!st.handoffs.length && !st.notes.length && !st.findings.length && !st.answers.length && !st.views.length) return '';
      return buildSummaryText(st, injectChars);
    }
  });

  const register = (def) => ctx.tools.register({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    output: { schema: {}, render: (args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: def.execute
  });

  register({
    name: 'medMemoryView',
    description: 'Store an image view record (location + viewing parameters) with a unique identifier.',
    parameters: {
      type: 'object',
      properties: {
        location: { type: 'string', description: 'Location or description of the view.' },
        viewingParameters: { type: 'object', description: 'Viewing parameters (zoom, slice, window, etc.).' },
        imageRef: { type: 'string', description: 'Opaque image handle/reference if the host supports one.' },
        note: { type: 'string' }
      },
      required: []
    },
    execute: async (args, exec) => recordView(storeFor(exec), args || {})
  });

  register({
    name: 'medMemoryMeasure',
    description: 'Store a measurement result verbatim with the tool name and arguments used to obtain it.',
    parameters: {
      type: 'object',
      properties: {
        toolName: { type: 'string' },
        toolArgs: { type: 'string', description: 'JSON string or object of tool arguments.' },
        result: { type: 'object', description: 'Verbatim measurement result (object or JSON string).' }
      },
      required: ['toolName', 'result']
    },
    execute: async (args, exec) => recordMeasurement(storeFor(exec), args || {})
  });

  register({
    name: 'medMemoryNote',
    description: 'Record a working note: intermediate conclusions, evidence references, or pending checks.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        evidenceRefs: { type: 'array', item: { type: 'string' } }
      },
      required: ['text']
    },
    execute: async (args, exec) => recordNote(storeFor(exec), args || {})
  });

  register({
    name: 'medMemoryFinding',
    description: 'Record a finding, its location and linked measurement/view identifiers.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string' },
        location: {},
        measurementRefs: { type: 'array', item: { type: 'string' } },
        viewRefs: { type: 'array', item: { type: 'string' } },
        confidence: { type: 'number' }
      },
      required: ['description']
    },
    execute: async (args, exec) => {
      const a = args || {}; if (a.viewRefs && !a.measurementRefs) a.measurementRefs = a.viewRefs;
      return recordFinding(storeFor(exec), a);
    }
  });

  register({
    name: 'medMemoryAnswer',
    description: 'Store the current answer draft with supporting evidence identifiers.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        evidenceRefs: { type: 'array', item: { type: 'string' } }
      },
      required: ['text']
    },
    execute: async (args, exec) => recordAnswer(storeFor(exec), args || {})
  });

  register({
    name: 'medMemoryHistory',
    description: 'List stored records (views, measurems, notes, findings, answers, handoffs) with identifiers.',
    parameters: { type: 'object', properties: { kind: { type: 'string' } }, required: [] },
    execute: async (args, exec) => {
      const st = storeFor(exec);
      const kind = args?.kind ? String(args.kind).toLowerCase() : null;
      const out = { sessionId: st.sessionId, total: 0, records: [] };
      const buckets = {
        view: st.views, measure: st.measurements, note: st.notes,
        finding: st.findings, answer: st.answers, handoff: st.handoffs
      };
      if (kind && buckets[kind]) {
        out.records = buckets[kind].map((r) => ({ id: r.id, kind: r.kind }));
      } else {
        for (const k of Object.keys(buckets)) for (const r of buckets[k]) out.records.push({ id: r.id, kind: r.kind });
      }
      let logged = 0;
      const log = Array.isArray(st.historyLog) ? st.historyLog : [];
      for (const h of log) {
        if (!kind || h.kind === kind) logged += 1;
      }
      out.total = out.records.length + logged;
      return out;
    }
  });

  register({
    name: 'medMemoryRecall',
    description: 'Retrieve stored images (views) and measurement results by identifier. Multiple images may be retrieved together.',
    parameters: {
      type: 'object',
      properties: { ids: { type: 'array', item: { type: 'string' } }, id: { type: 'string' } },
      required: []
    },
    execute: async (args, exec) => {
      const st = storeFor(exec);
      let ids = [];
      if (Array.isArray(args?.ids)) ids = args.ids.map(String);
      else if (args?.id) ids = [String(args.id)];
      const found = []; const missing = [];
      const lim = Math.min(ids.length, MAX_RECALL);
      for (let i = 0; i < lim; i++) {
        const rec = findRecord(st, ids[i]);
        if (rec) found.push(rec); else missing.push(ids[i]);
      }
      return { found, missing };
    }
  });

  register({
    name: 'medMemoryHandoff',
    description: 'Generate a handoff summary of progress and remaining tasks; injects summary+notes+findings+recent images into the next context.',
    parameters: {
      type: 'object',
      properties: {
        progress: { type: 'string' },
        remainingTasks: { type: 'string' },
        summary: { type: 'string' }
      },
      required: []
    },
    execute: async (args, exec) => {
      const st = storeFor(exec);
      const entry = { id: nextSequenceId(st, 'handoff'), kind: 'handoff', text: handoffSummaryText(args || {}, st), createdAt: Date.now() };
      st.handoffs.push(entry);
      return { handoff: entry, injectedPreview: buildSummaryText(st, injectChars) };
    }
  });

  return void 0;
}
