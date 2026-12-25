// LOCKED: false
export const name = 'copilot-long-shord-memory';
export const inject = ['systemPrompt', 'loader', 'tools'];

export const SHORT_SECTION = 'copilotLongShordMemory-short-term';
export const LONG_SECTION = 'copilotLongShordMemory-long-term';
export const LESSON_TYPE = 'plugin:copilot-long-shord-memory/lesson';

export function normalizeTag(v) {
  return String(v == null ? '' : v).trim().toLowerCase();
}

export function makeShorEntry(entry, sequence) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text == null ? '' : entry.text).trim();
  if (!text) return null;
  return {
    id: entry.id ? String(entry.id) : 's' + sequence,
    kind: entry.kind || entry.type || 'operation',
    stage: normalizeTag(entry.stage),
    role: normalizeTag(entry.role),
    text,
    sequence,
  };
}

export function retrieveShorMemory(shorEntries, stage, role) {
  const s = normalizeTag(stage);
  const r = normalizeTag(role);
  if (!s && !r) return shorEntries.slice();
  return shorEntries.filter(e => (!s || e.stage === s) && (!r || e.role === r));
}

export function formatShorSection(entries) {
  if (!entries.length) return '';
  const lines = entries.map(e => {
    const tag = [e.stage ? 'stage=' + e.stage : '', e.role ? 'role=' + e.role : ''].filter(Boolean).join(' ');
    return '[' + e.kind + (tag ? ' ' + tag : '') + '] ' + e.text;
  });
  return '## Short-term memory (current operation only)\n' + lines.join('- ');
}

export function appendLongLesson(list, lesson) {
  if (!lesson || typeof lesson !== 'object') return list;
  const text = String(lesson.text == null ? '' : lesson.text).trim();
  if (!text) return list;
  const id = lesson.id ? String(lesson.id) : null;
  if (id && list.has(id)) return list;
  const item = { id: id, text, stage: normalizeTag(lesson.stage), source: lesson.source || null };
  list.set(item.id || 'auto-' + (list.size + 1), item);
  return list;
}

export function formatLongSection(lessons) {
  if (!lessons.length) return '';
  return '## Long-term memory (accumulated lessons from prior sessions)\n' + lessons.map(l => '- ' + (l.stage ? '[' + l.stage + '] ' : '') + l.text).join('\n');
}

function extractLesson(event) {
  if (!event) return null;
  if (event.type !== LESSON_TYPE && event.kind !== LESSON_TYPE) return null;
  const data = event.data || event.payload || {};
  const text = String(data.text == null ? '' : data.text).trim();
  if (!text) return null;
  return { id: data.id ? String(data.id) : null, text, stage: normalizeTag(data.stage), source: event.id };
}

function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}
function makeJson() {
  return { parse: JSON.parse.bind(JSON), stringify: JSON.stringify.bind(JSON) };
}
const Json = makeJson();

class Handle {
  constructor(service, id, header, access, events) {
    this._svc = service; this.id = id; this.header = header; this.access = access;
    this._events = events; this.inheritedEventCount = events.length; this._closed = false;
  }
  async read(offset = 0, length, options) {
    const st = this._events;
    const start = Math.max(0, offset || 0);
    const end = length == null ? st.length : Math.min(st.length, start + length);
    return { eventState: 'detached', events: st.slice(start, end).map(deepClone) };
  }
  async append(events) {
    if (this._closed) throw new Error('session handle closed');
    if (!Array.isArray(events)) events = [events];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const e = deepClone(ev);
      e.index = this._events.length;
      this._events.push(e);
    }
    this._svc._touch(this.id, this.header, this._events);
    return this;
  }
  async flush() { this._svc._touch(this.id, this.header, this._events); return this; }
  async close() { this._closed = true; this._svc._touch(this.id, this.header, this._events); }
}

class Persistence {
  constructor() { this._store = new Map(); }
  _touch(id, header, events) {
    const prev = this._store.get(id);
    this._store.set(id, { header: prev ? prev.header : header, revision: prev ? prev.revision + 1 : 1, events: deepClone(events || []) });
    return;
  }
  async create(header, options) {
    const id = (header && header.id) ? String(header.id) : 'session-' + globalThis.crypto.randomUUID();
    const h = deepClone(header || {}); h.id = id;
    const events = [];
    this._store.set(id, { header: h, revision: 1, events });
    return new Handle(this, id, h, 'write', events);
  }
  async open(id, access = 'read', options) {
    const rec = this._store.get(id);
    if (rec) return new Handle(this, id, deepClone(rec.header), access, deepClone(rec.events));
    if (access === 'read') { const e = new Error('session not found: ' + id); e.code = 'ENOENT'; throw e; }
    const h = { id: String(id) };
    const events = [];
    this._store.set(id, { header: h, revision: 1, events });
    return new Handle(this, id, h, access, events);
  }
  async flush() { for (const [id, rec] of this._store) rec.revision += 1; return; }
  async stat(id) {
    const rec = this._store.get(id);
    if (!rec) return null;
    return { id, header: deepClone(rec.header), revision: rec.revision, eventCount: rec.events.length };
  }
  async list() {
    const out = [];
    for (const [id, rec] of this._store) out.push({ header: deepClone(rec.header), revision: rec.revision, eventCount: rec.events.length });
    return out;
  }
}

export function apply(ctx, config = {}) {
  const maxShor = Number.isFinite(config?.maxShorEntries) ? config.maxShorEntries : 80;
  const svc = new Persistence();
  const shor = new Map();
  const lessons = new Map();
  const cursor = new Map();
  const active = new Map();
  let pendingAppend = Promise.resolve();

  function ensureSessionState(sessionId) {
    if (!shor.has(sessionId)) shor.set(sessionId, []);
    return shor.get(sessionId);
  }

  function loadLessonsFromEvents(events) {
    if (!Array.isArray(events)) return;
    for (const e of events) {
      const l = extractLesson(e);
      if (l) appendLongLesson(lessons, { id: l.id || l.source, text: l.text, stage: l.stage });
    }
  }

  const ingestFromStore = async (sessionId) => {
    try {
      const rec = await svc.stat(sessionId);
      if (!rec) return;
      const os = await svc.open(sessionId, 'read');
      const r = await os.read(0);
      loadLessonsFromEvents(r.events);
      await os.close();
    } catch (e) { }
  };

  const prov = {
    create: async (header, options) => {
      const h = await svc.create(header, options);
      active.set(h.id, h);
      ensureSessionState(h.id);
      await ingestFromStore(h.id);
      return h;
    },
    open: async (id, access, options) => {
      const h = await svc.open(id, access, options);
      active.set(h.id, h);
      ensureSessionState(h.id);
      cursor.set(h.id, 0);
      await ingestFromStore(h.id);
      return h;
    },
    flush: async () => { await svc.flush(); },
    stat: async (id) => svc.stat(id),
    list: async () => svc.list(),
  };
  ctx.provide('sessionPersistence', prov);
  ctx.on('session/open', (payload) => {
    const sid = payload && (payload.sessionId || (payload.session && payload.session.id) || (payload.header && payload.header.id));
    if (sid) ensureSessionState(String(sid));
  });
  ctx.on('session/close', (payload) => {
    const sid = payload && (payload.sessionId || (payload.session && payload.session.id) || (payload.header && payload.header.id));
    if (sid) endSession(String(sid));
  });

  function addShor(sessionId, raw) {
    const list = ensureSessionState(sessionId);
    const e = makeShorEntry(raw, list.length + 1);
    if (!e) return null;
    list.push(e);
    if (list.length > maxShor) list.shift(list.length - maxShor);
    return e;
  }

  function clearShor(sessionId) { shor.set(sessionId, []); }
  function endSession(sessionId) {
    clearShor(sessionId);
    active["delete"](sessionId);
    cursor["delete"](sessionId);
  }

  ctx.on('session/event', (session, event) => {
    const sid = session && session.id ? String(session.id) : null;
    if (!sid || !event) return;
    if (event.type === LESSON_TYPE || event.kind === LESSON_TYPE) {
      const l = extractLesson(event);
      if (l) appendLongLesson(lessons, { id: l.id || l.source, text: l.text, stage: l.stage });
      return;
    }
    if (event.type === 'session/end' || event.type === 'session/closed' || event.type === 'operation/end') {
      endSession(sid);
      return;
    }
    const data = event.data || {};
    if (event.type === 'environment/data' || event.type === 'role/dialoge' || event.type === 'operation/current') {
      addShor(sid, { kind: event.type, stage: data.stage, role: data.role, text: data.text || data.summary || JSON.stringify(data) });
    }
  });

  let currentStage = '';
  let currentRole = '';
  let scopeSession = null;

  ctx.systemPrompt.context({
    name: SHORT_SECTION,
    order: 500,
    text: (assembleCtx) => {
      const sid = resolveSessionId(assembleCtx);
      if (!sid) return formatShorSection([]);
      const st = shor.get(sid) || [];
      const picked = retrieveShorMemory(st, currentStage, currentRole);
      return formatShorSection(picked);
    },
  });

  ctx.systemPrompt.context({
    name: LONG_SECTION,
    order: 510,
    text: () => formatLongSection(Array.from(lessons.values())),
  });

  function resolveSessionId(assembleCtx) {
    if (assembleCtx && assembleCtx.session && assembleCtx.session.id) return String(assembleCtx.session.id);
    if (scopeSession) return scopeSession;
    if (active.size === 1) return Array.from(active.keys())[0];
    return null;
  }

  ctx.tools.register({
    name: 'copilot_long_shord_memory_record_lesson',
    description: 'Record a long-term lesson (accumulated experience) for Surgery Copilot; persisted across sessions and injected into later sessions planning context.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        stage: { type: 'string' },
        id: { type: 'string' },
        sessionId: { type: 'string' },
      },
      required: ['text'],
    },
    output: { schema: {}, render: (a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const text = args && args.text != null ? String(args.text).trim() : '';
      if (!text) throw new Error('text is required');
      let sid = (args && args.sessionId) ? String(args.sessionId) : (exec && exec.agent && exec.agent.session ? String(exec.agent.session.id) : null);
      if (!sid) sid = scopeSession;
      if (!sid) sid = 'default-session';
      const lesson = { id: (args && args.id) ? String(args.id) : globalThis.crypto.randomUUID(), text, stage: normalizeTag(args.stage) };
      appendLongLesson(lessons, lesson);
      const ev = { type: LESSON_TYPE, data: { id: lesson.id, text: lesson.text, stage: lesson.stage } };
      const oh = await svc.open(sid, 'write');
      await oh.append([ev]);
      await oh.flush();
      await oh.close();
      await svc.flush();
      return { ok: true, lesson: { id: lesson.id, text: lesson.text, stage: lesson.stage } };
    },
  });

  ctx.tools.register({
    name: 'copilot_long_shord_memory_ingest',
    description: 'Ingest a live memory item (environment data, role dialogue, ongoing operation) into short-term memory, tagged by stage and role.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        stage: { type: 'string' },
        role: { type: 'string' },
        text: { type: 'string' },
        sessionId: { type: 'string' },
      },
      required: ['text'],
    },
    output: { schema: {}, render: (a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const text = String(args && args.text == null ? '' : args.text).trim();
      if (!text) throw new Error('text is required');
      const sid = (args && args.sessionId) ? String(args.sessionId) : (exec && exec.agent && exec.agent.session ? String(exec.agent.session.id) : 'default-session');
      const e = addShor(sid, { kind: args.kind || args && args.kind || 'operation', stage: args.stage, role: args.role, text });
      return { ok: true, entry: e };
    },
  });

  ctx.tools.register({
    name: 'copilot_long_shord_memory_set_scope',
    description: 'Set the current stage and role scope used to retrieve short-term memory for the current session.',
    parameters: {
      type: 'object',
      properties: { stage: { type: 'string' }, role: { type: 'string' } },
      required: [],
    },
    output: { schema: {}, render: (a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args) => {
      if (args && 'stage' in args) currentStage = normalizeTag(args.stage);
      if (args && 'role' in args) currentRole = normalizeTag(args.role);
      return { ok: true, stage: currentStage, role: currentRole };
    },
  });

  ctx.tools.register({
    name: 'copilot_long_shord_memory_end_session',
    description: 'Mark the current operation as ended; clears short-term memory for the session while keeping long-term lessons.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: [],
    },
    output: { schema: {}, render: (a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sid = (args && args.sessionId) ? String(args.sessionId) : (exec && exec.agent && exec.agent.session ? String(exec.agent.session.id) : null);
      if (!sid) return { ok: false, reason: 'no session' };
      endSession(sid);
      return { ok: true, sessionId: sid, cleared: true };
    },
  });

  ctx.effect(() => () => {
    shor.clear();
    active.clear();
    cursor.clear();
  });
  return;
}
