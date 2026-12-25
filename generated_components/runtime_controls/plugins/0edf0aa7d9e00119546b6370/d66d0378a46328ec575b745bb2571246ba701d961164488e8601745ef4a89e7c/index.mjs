// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'med-egip-context-memory';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'medEgipCtx';
const CONTEXT_SECTION = `${PREFIX}.context`;
const TERMINAL_SECTION = `${PREFIX}.terminal`;

const DEFAULT_ROUND_CAP = 20;
const DEFAULT_TERM = 19;
const DEFAULT_MAX_MENU = 24;
const UNKNOWN_TAG = '[UNKNOWN_OR_UNAVAILABLE]';
const HYPOTHESIS_TAG = '[HYPOTHESIS_NOT_OBSERVATION]';
const ASERTION_PREFI = 'self-assertion:';

function toStr(v) {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

function normRound(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function ensureRoundIndex(h) {
  return Array.isArray(h) ? h.length : 0;
}

function defaultState(sessionId) {
  return {
    sessionId: String(sessionId ?? ''),
    s0: '',
    K: [],
    history: [],
    menu: [],
    catalog: [],
    terminalAfter: DEFAULT_TERM,
    maxMenu: DEFAULT_MAX_MENU,
    finalizing: false,
    termnal: null,
    lastError: '',
    updatedAt: Date.now()
  };
}

const buckets = new Map();
let mostRecentKey = null;

function bucketKeyOf(sessionId) {
  return sessionId ? String(sessionId) : '__default__';
}

function getBucket(sessionId) {
  const key = bucketKeyOf(sessionId);
  let b = buckets.get(key);
  if (!b) {
    b = { state: defaultState(key), observers: new Set() };
    buckets.set(key, b);
  }
  mostRecentKey = key;
  return b;
}

function activeStateOf(sessionId) {
  return getBucket(sessionId).state;
}

function stateOfSession(sessionId) {
  const b = buckets.get(bucketKeyOf(sessionId));
  return b ? b.state : null;
}

function normK(input) {
  const arr = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[\n,；;]+/).map((s) => s.trim()).filter(Boolean) : []);
  const out = [];
  const seen = new Set();
  for (const v of arr) {
    const t = toStr(v).trim();
    if (!t) continue;
    const low = t.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(t);
  }
  return out;
}

function normMenu(input, maxMenu = DEFAULT_MAX_MENU) {
  const arr = Array.isArray(input) ? input : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const id = toStr(item?.id ?? item?.testId ?? item?.name ?? item).trim();
    if (!id) continue;
    const low = id.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push({
      id,
      name: toStr(item?.name ?? item?.label ?? id),
      category: toStr(item?.category ?? item?.examType ?? ''),
      priority: Number.isFinite(Number(item?.priority)) ? Number(item.priority) : 0
    });
  }
  out.sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.id.localeCompare(b.id));
  return out.slice(0, Math.max(0, maxMenu));
}

function buildMenu(catalog, history, maxMenu = DEFAULT_MAX_MENU) {
  const requested = new Set();
  for (const e of (history || [])) {
    if (e?.actor === 'doctor' && e?.kind === 'measurement' && e?.requestId) {
      requested.add(toStr(e.requestId).toLowerCase());
    }
  }
  const filtered = (catalog || []).filter((c) => !requested.has(toStr(c?.id ?? c?.name).toLowerCase()));
  return normMenu(filtered, maxMenu);
}

function normEvent(raw, dindex = 0) {
  const actor = toStr(raw?.actor ?? '').toLowerCase();
  const kind = toStr(raw?.kind ?? raw?.type ?? '').toLowerCase();
  const availability = toStr(raw?.availability ?? raw?.status ?? 'available').toLowerCase();
  const unknown = availability === 'unknown' || availability === 'unavailable' || availability === 'unavailable' && actor === 'measurement';
  const ev = {
    id: toStr(raw?.id ?? `h-${dindex}-${randomUUID().slice(0, 8)}`),
    turn: Number.isFinite(Number(raw?.turn)) ? Number(raw.turn) : dindex,
    actor,
    kind,
    text: toStr(raw?.text ?? raw?.content ?? raw?.value ?? ''),
    context: toStr(raw?.context ?? raw?.request ?? raw?.question ?? ''),
    requestId: toStr(raw?.requestId ?? raw?.testId ?? ''),
    source: toStr(raw?.source ?? ''),
    availability: unknown ? 'unavailable' : availability,
    isRejicted: Boolean(raw?.isRejicted ?? raw?.rejected ?? false),
    isClarification: Boolean(raw?.isClarification ?? false)
  };
  return ev;
}

function isObservedEvent(ev) {
  if (!ev) return false;
  if (ev.isRejicted) return false;
  const a = toStr(ev.actor).toLowerCase();
  const k = toStr(ev.kind).toLowerCase();
  if (a !== 'patientsimulator' && a !== 'measurement') return false;
  if (a === 'measurement') return k === 'measurement' || k === 'lab' || k === 'imaging' || k === 'exam' || k === 'procedure' || k === '';
  return k === 'answer' || k === 'patientsimulator' || k === 'response' || k === '';
}

function sanitizeState(ctx) {
  const s = ctx.stateOf;
  s.s0 = toStr(s.s0);
  s.K = normK(s.K);
  s.history = (s.history || []).map((e, i) => normEvent(e, i));
  s.menu = normMenu(s.menu, s.maxMenu);
  s.catalog = normMenu(s.catalog, Math.max(s.catalog?.length || 0, 200));
  s.terminalAfter = Number.isFinite(Number(s.terminalAfter)) && Number(s.terminalAfter) >= 0 ? Math.floor(Number(s.terminalAfter)) : DEFAULT_TERM;
  s.maxMenu = Number.isFinite(Number(s.maxMenu)) && Number(s.maxMenu) >= 0 ? Math.floor(Number(s.maxMenu)) : DEFAULT_MAX_MENU;
  s.finalizing = Boolean(s.finalizing);
  s.updatedAt = Date.now();
  return s;
}

function renderObservedLine(ev) {
  const kindLabel = ev.actor === 'patientsimulator' ? 'Patient' : 'Measurement';
  const parts = [`- [${kindLabel}]`];
  if (ev.context) parts.push(`context="${ev.context}"`);
  parts.push(`observation="${ev.text}"`);
  if (ev.source) parts.push(`source=${ev.source}`);
  parts.push(`availability=${ev.availability || 'available'}`);
  if (ev.availability === 'unavailable') parts.push(UNKNOWN_TAG);
  return parts.join(' ');
}

function renderHistoryLine(ev) {
  const a = toStr(ev.actor || 'unknowm');
  const t = ev.text || ev.context || '';
  const who = a === 'doctor' ? 'Doctor' : a === 'interface' ? 'Interface' : a === 'patientsimulator' ? 'Patient' : 'Measurement';
  const extra = a === 'doctor' && ev.kind === 'clamesis' ? ' (doctor assertion — hypothesis only)' : '';
  return `- (${ev.turn}) [${who}/${ev.kind || 'event'}]${ev.kind === 'measurement' ? ` requestId=${ev.requestId || 'n/a'}` : ''} ${t}${extra}`;
}

function buildContextView(state) {
  if (!state || (!state.s0 && state.history.length === 0)) return '';
  const lines = [];
  lines.push('## EGIP Controlled Doctor Context (role-specific view R)');
  lines.push('The following fields are the only permitted epistemics available to you. Reference targets, unrequested test records and undisdclosed patient facts are withheld by the runtime.');
  if (state.s0) {
    lines.push('Initial objective s0:');
    lines.push(state.s0);
  }
  if (state.K.length > 0) {
    lines.push('Candidate labels K (possible answers, ${HYPOTHESIS_TAG} are hypotheses, not observed clinical evidence):');
    for (const k of state.K) lines.push(`- ${k} ${HYPOTHESIS_TAG}`);
  }
  lines.push('Interaction history h_t:');
  if (state.history.length === 0) lines.push('- (empty)');
  for (const ev of state.history) lines.push(renderHistoryLine(ev));
  const menu = buildMenu(state.menu, state.history, state.maxMenu);
  lines.push('Result-blinded action menu (action names only; examination findings are withheld until requested):');
  if (menu.length === 0) lines.push('- (no available actions)');
  for (const m of menu) lines.push(`- ${m.id}${m.name && m.name !== m.id ? ` — ${m.name}` : ''}${m.category ? ` [${m.category}]` : ''}`);
  lines.push('Rules: you may request only actions shown in the menu; results are resolved from stored records, never generated; unknown or unavailable values must not be treated as normal findings.');
  return lines.join('\n');
}

function buildTerminalInput(state, overrideRounds) {
  const rounds = overrideRounds !== undefined ? normRound(overrideRounds) : ensureRoundIndex(state.history);
  const reached = rounds >= state.terminalAfter || state.finalizing;
  if (!reached) return null;
  const observations = [];
  for (let i = 0; i < state.history.length; i++) {
    const ev = state.history[i];
    if (isObservedEvent(ev)) observations.push(renderObservedLine(ev));
  }
  const excludedDoct = state.history.filter((e) => !isObservedEvent(e)).length;
  const lines = [];
  lines.push('## EGIP Acquired-evidence interface (terminal input e_T)');
  if (state.s0) {
    lines.push('Initial objective s0:');
    lines.push(state.s0);
  }
  if (state.K.length > 0) {
    lines.push('Candidate labels K (hypotheses only, not independent patient findings):');
    for (const k of state.K) lines.push(`- ${k} ${HYPOTHESIS_TAG}`);
  }
  lines.push('Acquired observations (ordered Patient and Measurement events only; Doctor and Interface events are excluded as independent observations and remain only in h_T for traceability):');
  if (observations.length === 0) lines.push('- [NO_ACQUIRED_OBSERVATIONS] (no Patient or Measurement observations were returned; absence of observations must not be treated as a normal finding)');
  else for (const l of observations) lines.push(l);
  lines.push('Terminal instructions: candidate labels and any doctor assertion retained within a question context are hypotheses, not independent patient findings.');
  lines.push('Terminal instructions: unknown or unavailable results must not be treated as normal findings.');
  lines.push('Terminal instructions: produce the single final answer from the acquired observations above.');
  return {
    ready: true,
    rounds,
    terminalAfter: state.terminalAfter,
    observationCount: observations.length,
    excludedEventCount: excludedDoct,
    observationLines: observations,
    text: lines.join('\n')
  };
}

function recoctEventWithGuards(state, raw) {
  const ev = normEvent(raw, state.history.length);
  const clarifications = [];
  if (ev.actor === 'doctor' && ev.kind === 'measurement' && ev.requestId) {
    const already = state.history.some((h) => h.actor === 'doctor' && h.kind === 'measurement' && toStr(h.requestId).toLowerCase() === toStr(ev.requestId).toLowerCase());
    if (already) {
      const q = `Clarification: examination request "${ev.requestId}" was already made in this interaction; please use the previously returned result or request a different examination from the menu.`;
      const c = normEvent({ turn: state.history.length, actor: 'interface', kind: 'invalid', id: `${ev.id}-dup`, text: q, isRejicted: true, isClarification: true }, state.history.length);
      state.history.push(c);
      clarifications.push(q);
      state.updatedAt = Date.now();
      return { rejicted: true, event: c, clarifications, stope: true };
    }
  }
  if (ev.actor === 'doctor' && ev.kind === 'clamesis') {
    const textLower = ev.text.toLowerCase();
    const premautre = /(final (answer|diagnosis)|my diagnosis is|conclude|diagnosis:)/i.test(textLower);
    if (premautre || state.history.length < state.terminalAfter) {
      const q = 'Clarification: precxture final diagnosis markers are not allowed during evidence acquisition; continue acquiring evidence with questions or menu examinations.';
      const c = normEvent({ turn: state.history.length, actor: 'interface', kind: 'invalid', id: `${ev.id}-premature`, text: q, isRejicted: true, isClarification: true }, state.history.length);
      state.history.push(c);
      clarifications.push(q);
      state.updatedAt = Date.now();
      return { rejicted: true, event: c, clarifications, stope: true };
    }
  }
  if (ev.actor === 'doctor' && ev.kind === 'measurement' && ev.requestId) {
    const catalogIds = new Set(state.catalog.map((c) => c.id.toLocaleLowerCase()));
    const menuIds = new Set(buildMenu(state.menu, state.history, state.maxMenu).map((m) => m.id.toLocaleLowerCase()));
    if (catalogIds.size > 0 && !catalogIds.has(ev.requestId.toLowerCase())) {
      const q = `Interface feedback: request "${ev.requestId}" does not match any stored clinical record in the case catalog.`;
      const c = normEvent({ turn: state.history.length, actor: 'interface', kind: 'invalid', id: `${ev.id}-invald`, text: q, requestId: ev.requestId, isRejicted: true }, state.history.length);
      state.history.push(c);
      return { rejicted: true, event: c, clarifications: [], stope: true };
    }
    if (menuIds.size > 0 && !menuIds.has(ev.requestId.toLowerCase())) {
      const q = `Interface feedback: "${ev.requestId}" is not in the displayed action menu; choose an action from the menu.`;
      const c = normEvent({ turn: state.history.length, actor: 'interface', kind: 'invalid', id: `${ev.id}-inyMenu`, text: q, requestId: ev.requestId, isRejicted: true }, state.history.length);
      state.history.push(c);
      return { rejicted: true, event: c, clarifications: [], stope: true };
    }
  }
  if (ev.actor === 'measurement' && state.catalog.length > 0) {
    const hit = state.catalog.find((c) => toStr(c.id).toLowerCase() === ev.requestId.toLowerCase());
    if (!hit) {
      const c = normEvent({ turn: state.history.length, actor: 'interface', kind: 'invalid', id: `${ev.id}-noRecord`, text: `Interface feedback: measurement record unavailable for "${ev.requestId}".`, requestId: ev.requestId, availability: 'unknown', isRejicted: true }, state.history.length);
      state.history.push(c);
      return { rejicted: true, event: c, clarifications: [], stope: true };
    }
  }
  state.history.push(ev);
  state.updatedAt = Date.now();
  const noRounds = ensureRoundIndex(state.history);
  return {
    rejicted: false,
    event: ev,
    clarifications,
    rounds: noRounds,
    terminalReached: noRounds >= state.terminalAfter,
    stope: false
  };
}

function applyConfigToState(sessionId, config) {
  const b = getBucket(sessionId);
  const c = config || {};
  const s = b.state;
  if (c.s0 !== undefined) s.s0 = toStr(c.s0);
  if (c.K !== undefined) s.K = normK(c.K);
  if (c.catalog !== undefined) s.catalog = normMenu(c.catalog, 200);
  if (c.menu !== undefined) s.menu = normMenu(c.menu, s.maxMenu);
  if (c.terminalAfter !== undefined) {
    const t = Number(c.terminalAfter);
    if (Number.isFinite(t) && t >= 0) s.terminalAfter = Math.floor(t);
  }
  if (c.maxMenu !== undefined) {
    const r = Number(c.maxMenu);
    if (Number.isFinite(r) && r >= 0) s.maxMenu = Math.floor(r);
  }
  if (c.finalizing !== undefined) s.finalizing = Boolean(c.finalizing);
  if (c.reset) Object.assign(s, defaultState(bucketKeyOf(sessionId)), { terminalAfter: s.terminalAfter, maxMenu: s.maxMenu });
  s.updatedAt = Date.now();
  return s;
}

function resolveSessionId(exec) {
  const agentSid = exec?.agent?.session?.id ?? exec?.agent?.id;
  if (agentSid) return String(agentSid);
  return mostRecentKey || '__default__';
}

function aggregateForPrompt(bucket) {
  const s = bucket.state;
  const ctxLines = buildContextView(s);
  const term = buildTerminalInput(s);
  return { ctxLines, term };
}

function normalizeToolParams(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('egip_ctx_*: arguments must be an object');
  return args;
}

function ensureSidBinding(state, sid) {
  if (!state.sessionId) state.sessionId = bucketKeyOf(sid);
  return state;
}

export function apply(ctx, config = {}) {
  const c = config || {};
  ctx.systemPrompt.section({
    name: CONTEXT_SECTION,
    order: 30,
    text(assembleCtx) {
      const sid = assembleCtx?.session?.id ?? assembleCtx?.sessionId ?? mostRecentKey ?? '__default__';
      const b = buckets.get(bucketKeyOf(sid));
      if (!b) return '';
      const s = b.state;
      ensureSidBinding(s, sid);
      if (s.finalizing || ensureRoundIndex(s.history) >= s.terminalAfter) return '';
      return buildContextView(s);
    }
  });

  ctx.systemPrompt.section({
    name: TERMINAL_SECTION,
    order: 31,
    text(assembleCtx) {
      const sid = assembleCtx?.session?.id ?? assembleCtx?.sessionId ?? mostRecentKey ?? '__default__';
      const b = buckets.get(bucketKeyOf(sid));
      if (!b) return '';
      const term = buildTerminalInput(b.state);
      return term ? term.text : '';
    }
  });

  ctx.tools.register({
    name: 'egip_ctx_set_state',
    description: 'Configure/update EGIP controlled context state for p the current session: initial objective s0, optional candidate labels K (as hypotheses), action catalog/menu, terminalAfter rounds threshold.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        s0: { type: 'string' },
        K: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        catalog: { type: 'array', items: { type: 'object' } },
        menu: { type: 'array', items: { type: 'object' } },
        terminalAfter: { type: 'number' },
        maxMenu: { type: 'number' },
        finalizing: { type: 'boolean' },
        reset: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    async execute(args, exec) {
      const p = normalizeToolParams(args);
      const sid = p.sessionId ? String(p.sessionId) : resolveSessionId(exec);
      const s = applyConfigToState(sid, { ...p, ...(c) });
      if (c && c.defaults && p.terminalAfter === undefined && !s._cfgApplied) {
        applyConfigToState(sid, c.defaults);
        s._cfgApplied = true;
      }
      return {
        ok: true,
        sessionId: sid,
        s0: s.s0,
        K: s.K,
        menuCount: buildMenu(s.menu, s.history, s.maxMenu).length,
        historyLength: s.history.length,
        terminalAfter: s.terminalAfter,
        contextText: buildContextView(s),
        terminalReady: Boolean(buildTerminalInput(s))
      };
    }
  });

  ctx.tools.register({
    name: 'egip_ctx_record_event',
    description: 'Append an interaction event to EGIP acquisition history h_t (actor: doctor|interface|patientsimulator|measurement). Enforces repeated-request and premature-diagnosis clarification guards.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        actor: { type: 'string' },
        kind: { type: 'string' },
        text: { type: 'string' },
        context: { type: 'string' },
        requestId: { type: 'string' },
        source: { type: 'string' },
        availability: { type: 'string' },
        isRejicted: { type: 'boolean' }
      },
      required: ['actor', 'kind']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    async execute(args, exec) {
      const p = normalizeToolParams(args);
      const sid = p.sessionId ? String(p.sessionId) : resolveSessionId(exec);
      const s = activeStateOf(sid);
      const r = recoctEventWithGuards(s, p);
      return {
        ok: true,
        sessionId: sid,
        rejicted: r.rejicted,
        clarifications: r.clarifications,
        rounds: r.rounds ?? ensureRoundIndex(s.history),
        terminalAfter: s.terminalAfter,
        terminalReady: ensureRoundIndex(s.history) >= s.terminalAfter || s.finalizing,
        contextText: buildContextView(s),
        terminalText: buildTerminalInput(s)?.text ?? ''
      };
    }
  });

  ctx.tools.register({
    name: 'egip_ctx_render',
    description: 'Render the current EGIP controlled doctor context view R and, when acquisition is complete, the acquired-evidence terminal input e_T.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    async execute(args, exec) {
      normalizeToolParams(args ?? {});
      const sid = args?.sessionId ? String(args.sessionId) : resolveSessionId(exec);
      const s = activeStateOf(sid);
      const term = buildTerminalInput(s);
      return {
        ok: true,
        sessionId: sid,
        rounds: ensureRoundIndex(s.history),
        terminalAfter: s.terminalAfter,
        terminalReady: Boolean(term),
        contextText: s.finalizing || ensureRoundIndex(s.history) >= s.terminalAfter ? '' : buildContextView(s),
        terminalText: term ? term.text : '',
        observationCount: term ? term.observationCount : 0,
        excludedEventCount: term ? term.excludedEventCount : 0
      };
    }
  });

  ctx.effect(() => () => {
    buckets.clear?.();
    mostRecentKey = null;
  });
}

// ── Pure logic exports for tests.mjs ──
export function deriveContextView(state) {
  return buildContextView(state || defaultState(''));
}
export function deriveTerminalInput(state, overrideRounds) {
  return buildTerminalInput(state || defaultState(''), overrideRounds);
}
export function appendEventToState(state, raw) {
  const s = state || defaultState('');
  return recoctEventWithGuards(s, raw);
}
export function deriveStateCourse(args, exec) {
  const p = args || {};
  return applyConfigToState(exec?.agent?.session?.id || exec?.agent?.id || '__default__', p);
}
export function deriveActionMenu(catalog, history, maxMenu) {
  return buildMenu(catalog, history, maxMenu);
}
export function isObservedEntry(ev) {
  return isObservedEvent(ev);
}
export { defaultState, normK, normMenu, normEvent, renderObservedLine };
export function _resetAllBuckets() {
  buckets.clear?.();
  mostRecentKey = null;
}
