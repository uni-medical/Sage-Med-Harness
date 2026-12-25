// LOCKED: false
export const name = 'med-context-memory';
export const inject = ['systemPrompt'];
export const SERVICE_NAME = 'medCtxMemory';
export const DEFAULT_SESSION_ID = '__default__';
export const REMINDER_TAG = '[medCtxMemory]';
function toCount(v) { if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null; if (typeof v === 'string' && v.trim() !== '') { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; } return null; }
export function isTruncatedMarker(v) { if (v === true) return true; if (typeof v === 'string') { const s = v.trim(); return s.length > 0 && s.toLowerCase() !== 'false' && s !== '0'; } if (typeof v === 'number') return Number.isFinite(v) && v !== 0; return false; }
export function normalizeNames(v) { const arr = Array.isArray(v) ? v : (v == null ? [] : [v]); const out = []; for (const x of arr) { if (typeof x === 'string') { const s = x.trim(); if (s && !out.includes(s)) out.push(s); } } return out; }
function normalizeWindow(v) { if (!v || typeof v !== 'object') return null; const s = typeof v.start === 'string' ? v.start.trim() : ''; const e = typeof v.end === 'string' ? v.end.trim() : ''; return s && e ? { start: s, end: e } : null; }
export function normalizeSessionId(v) { if (typeof v === 'string') { const s = v.trim(); if (s) return s; } else if (v && typeof v === 'object') { for (const k of ['id', 'sessionId', 'session_id']) { const x = v[k]; if (typeof x === 'string' && x.trim()) return x.trim(); } } return DEFAULT_SESSION_ID; }
function pick(obs, res, key) { return obs[key] !== undefined ? obs[key] : res[key]; }
function getArg(obs, key) { if (obs[key] !== undefined) return obs[key]; const a = obs.arguments || obs.args || obs.params; if (a && typeof a === 'object' && a[key] !== undefined) return a[key]; return undefined; }
export function evaluateObservation(input) {
  const obs = input && typeof input === 'object' ? input : {};
  const res = obs.result && typeof obs.result === 'object' ? obs.result : obs;
  const c = { n_events_returned: toCount(pick(obs, res, 'n_events_returned')), n_events_total: toCount(pick(obs, res, 'n_events_total')), n_rows_returned: toCount(pick(obs, res, 'n_rows_returned')), n_rows_total: toCount(pick(obs, res, 'n_rows_total')), _truncated: pick(obs, res, '_truncated'), max_rows: toCount(getArg(obs, 'max_rows')) };
  const marker = isTruncatedMarker(c._truncated);
  const eventPartial = c.n_events_returned !== null && c.n_events_total !== null && c.n_events_returned < c.n_events_total;
  const rowPartial = c.n_rows_returned !== null && c.n_rows_total !== null && c.n_rows_returned < c.n_rows_total;
  const hasReturnedCount = c.n_events_returned !== null || c.n_rows_returned !== null;
  const empty = c.n_events_returned === 0 || c.n_rows_returned === 0;
  const toolName = [obs.toolName, obs.tool_name, obs.tool].find(x => typeof x === 'string' && x.trim()) || '';
  const filterRaw = getArg(obs, 'disp_name_filter');
  const dispNameFilter = typeof filterRaw === 'string' && filterRaw.trim() ? filterRaw.trim() : null;
  const rawNames = obs.discoveredNames !== undefined ? obs.discoveredNames : (obs.discovered_names !== undefined ? obs.discovered_names : (obs.measurement_names !== undefined ? obs.measurement_names : obs.measurementNames));
  const names = normalizeNames(rawNames);
  const lowerTool = toolName.toLowerCase();
  return { toolName: toolName.trim(), counts: c, marker, hasReturnedCount, truncated: eventPartial || rowPartial || marker, empty, isFlowsheet: lowerTool.includes('query_flowsheet'), dispNameFilter, newNames: names };
}
export function createInitialState() { return { pendingTruncation: false, pendingNone: false, pendingFlowsheet: false, counts: null, patientWindow: null, discoveredNames: [] }; }
function cloneState(st) { return { pendingTruncation: !!st.pendingTruncation, pendingNone: !!st.pendingNone, pendingFlowsheet: !!st.pendingFlowsheet, counts: st.counts && typeof st.counts === 'object' ? { ...st.counts } : null, patientWindow: st.patientWindow ? { start: st.patientWindow.start, end: st.patientWindow.end } : null, discoveredNames: Array.isArray(st.discoveredNames) ? st.discoveredNames.slice() : [] }; }
export function reduceObservation(prev, observation) {
  const next = cloneState(prev && typeof prev === 'object' ? prev : createInitialState());
  const obs = observation && typeof observation === 'object' ? observation : {};
  const win = normalizeWindow(obs.patientWindow !== undefined ? obs.patientWindow : (obs.patient_window !== undefined ? obs.patient_window : obs.observationWindow));
  if (win) next.patientWindow = win;
  const sig = evaluateObservation(obs);
  if (sig.newNames.length > 0) for (const n of sig.newNames) if (!next.discoveredNames.includes(n)) next.discoveredNames.push(n);
  if (sig.hasReturnedCount || sig.marker) {
    next.pendingTruncation = sig.truncated;
    if (sig.hasReturnedCount) next.pendingNone = sig.empty;
    if (sig.truncated || sig.empty) next.counts = { n_events_returned: sig.counts.n_events_returned, n_events_total: sig.counts.n_events_total, n_rows_returned: sig.counts.n_rows_returned, n_rows_total: sig.counts.n_rows_total, truncMarker: sig.marker, max_rows: sig.counts.max_rows };
    else next.counts = null;
  }
  if (sig.isFlowsheet) {
    if (!sig.dispNameFilter) next.pendingFlowsheet = false;
    else next.pendingFlowsheet = !next.discoveredNames.some(n => n.includes(sig.dispNameFilter));
  }
  return next;
}
export function renderRecheckText(state) {
  if (!state || typeof state !== 'object') return '';
  const lines = [];
  if (state.pendingTruncation) {
    const c = state.counts || {};
    const parts = [];
    const ev = c.n_events_returned != null && c.n_events_total != null ? 'n_events_returned=' + c.n_events_returned + (c.n_events_returned < c.n_events_total ? ' < ' : ' / ') + 'n_events_total=' + c.n_events_total : (c.n_events_returned != null ? 'n_events_returned=' + c.n_events_returned : (c.n_events_total != null ? 'n_events_total=' + c.n_events_total : ''));
    const row = c.n_rows_returned != null && c.n_rows_total != null ? 'n_rows_returned=' + c.n_rows_returned + (c.n_rows_returned < c.n_rows_total ? ' < ' : ' / ') + 'n_rows_total=' + c.n_rows_total : (c.n_rows_returned != null ? 'n_rows_returned=' + c.n_rows_returned : (c.n_rows_total != null ? 'n_rows_total=' + c.n_rows_total : ''));
    if (ev) parts.push(ev);
    if (row) parts.push(row);
    if (c.truncMarker) parts.push('_truncated 标记出现');
    if (c.max_rows != null) parts.push('max_rows=' + c.max_rows);
    lines.push(REMINDER_TAG + ' 结果不完整' + (parts.length ? '：' + parts.join('；') : '') + '。在依据该部分列表下结论前，先缩窄过滤条件或时间窗，或提高 max_rows。');
  }
  if (state.pendingNone) {
    const win = state.patientWindow ? '患者上下文观察窗 ' + state.patientWindow.start + ' 至 ' + state.patientWindow.end : '患者上下文中的观察窗';
    lines.push(REMINDER_TAG + ' 在回答“none”前，先对照' + win + '重核日期，移除过滤条件，放宽时间窗，并尝试更短子串。');
  }
  if (state.pendingFlowsheet) {
    const names = state.discoveredNames && state.discoveredNames.length ? '已发现名称：' + state.discoveredNames.join('、') + '。' : '';
    lines.push(REMINDER_TAG + ' query_flowsheet 测量名不可猜测：先调用 query_flowsheet 且不传 disp_name_filter 发现精确名称，再用所获名称中的短子串作为 disp_name_filter 过滤。' + names);
  }
  return lines.join('\n');
}
export function createMemoryStore() {
  const states = new Map();
  return {
    observe(sessionId, observation) { const id = normalizeSessionId(sessionId); const next = reduceObservation(states.get(id) || createInitialState(), observation); states.set(id, next); return cloneState(next); },
    snapshot(sessionId) { const st = states.get(normalizeSessionId(sessionId)); return st ? cloneState(st) : null; },
    reset(sessionId) { if (arguments.length === 0) states.clear(); else states.delete(normalizeSessionId(sessionId)); }
  };
}
export function resolveAssembleSessionId(input) {
  if (typeof input === 'string' && input.trim()) return input.trim();
  if (!input || typeof input !== 'object') return DEFAULT_SESSION_ID;
  const vals = [input.sessionId, input.session_id, input.session, input.session && input.session.id, input.session && input.session.sessionId, input.agent && input.agent.session, input.agent && input.agent.session && input.agent.session.id, input.agent && input.agent.sessionId, input.context && input.context.sessionId, input.context && input.context.session && input.context.session.id];
  for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
  return DEFAULT_SESSION_ID;
}
export function isUserQuestionEvent(input) {
  const seen = new Set();
  const stack = [{ v: input, d: 0 }];
  while (stack.length) {
    const item = stack.pop();
    const v = item.v;
    if (!v || typeof v !== 'object' || item.d > 5 || seen.has(v)) continue;
    seen.add(v);
    if (!Array.isArray(v)) for (const k of ['type', 'kind', 'name', 'eventType', 'event_type']) { const t = v[k]; if (typeof t === 'string' && (t === 'user/message' || t === 'user-message' || t === 'message/user')) return true; }
    const vals = Array.isArray(v) ? v : Object.values(v);
    for (const child of vals) if (child && typeof child === 'object') stack.push({ v: child, d: item.d + 1 });
  }
  return false;
}
function collectObjects(root, maxDepth) {
  const objects = [];
  const seen = new Set();
  const stack = [{ v: root, d: 0 }];
  while (stack.length) {
    const item = stack.pop();
    const v = item.v;
    if (!v || typeof v !== 'object' || item.d > maxDepth || seen.has(v)) continue;
    seen.add(v);
    if (!Array.isArray(v)) objects.push(v);
    const vals = Array.isArray(v) ? v : Object.values(v);
    for (let i = vals.length - 1; i >= 0; i--) { const child = vals[i]; if (child && typeof child === 'object') stack.push({ v: child, d: item.d + 1 }); }
  }
  return objects;
}
function findToolName(objects) {
  for (const obj of objects) {
    for (const key of ['toolName', 'tool_name', 'tool']) { const v = obj[key]; if (typeof v === 'string' && v.trim()) return v.trim(); if (v && typeof v === 'object' && typeof v.name === 'string' && v.name.trim()) return v.name.trim(); }
    if (typeof obj.name === 'string' && obj.name.trim() && (obj.arguments || obj.args || obj.params || obj.result || obj.input)) return obj.name.trim();
  }
  return '';
}
function findField(objects, keys) { for (const obj of objects) for (const k of keys) if (obj[k] !== undefined) return obj[k]; return undefined; }
export function extractObservationFromHostEvent(input) {
  const objects = collectObjects(input, 8);
  if (!objects.length) return null;
  const toolName = findToolName(objects);
  const nER = findField(objects, ['n_events_returned']);
  const nET = findField(objects, ['n_events_total']);
  const nRR = findField(objects, ['n_rows_returned']);
  const nRT = findField(objects, ['n_rows_total']);
  const note = findField(objects, ['_truncated']);
  const maxRows = findField(objects, ['max_rows']);
  const filter = findField(objects, ['disp_name_filter']);
  let window = normalizeWindow(findField(objects, ['patientWindow', 'patient_window', 'observationWindow', 'observation_window']));
  if (!window) { const pc = findField(objects, ['patientContext', 'patient_context']); if (pc && typeof pc === 'object') window = normalizeWindow(pc); }
  if (!window && toolName.toLowerCase().includes('get_patient_metadata')) for (const obj of objects) if (typeof obj.start === 'string' && typeof obj.end === 'string') { window = normalizeWindow(obj); if (window) break; }
  if (!window) for (const obj of objects) if (typeof obj.start === 'string' && typeof obj.end === 'string' && (obj.n_hours !== undefined || obj.hours !== undefined)) { window = normalizeWindow(obj); if (window) break; }
  const names = [];
  const direct = findField(objects, ['discoveredNames', 'discovered_names', 'measurement_names', 'measurementNames']);
  for (const n of normalizeNames(direct)) if (!names.includes(n)) names.push(n);
  for (const obj of objects) for (const k of ['disp_name', 'measurement_name', 'measurementName']) { const v = obj[k]; if (typeof v === 'string' && v.trim() && !names.includes(v.trim())) names.push(v.trim()); }
  const hasFilter = typeof filter === 'string' && filter.trim() !== '';
  if (nER === undefined && nET === undefined && nRR === undefined && nRT === undefined && note === undefined && maxRows === undefined && !hasFilter && !window && names.length === 0) return null;
  const out = { toolName };
  if (nER !== undefined) out.n_events_returned = nER;
  if (nET !== undefined) out.n_events_total = nET;
  if (nRR !== undefined) out.n_rows_returned = nRR;
  if (nRT !== undefined) out.n_rows_total = nRT;
  if (note !== undefined) out._truncated = note;
  if (maxRows !== undefined) out.max_rows = maxRows;
  if (filter !== undefined) out.disp_name_filter = filter;
  if (window) out.patientWindow = window;
  if (names.length) out.discoveredNames = names;
  return out;
}
function eventSessionId(args) {
  const cands = [];
  if (args.length > 1) cands.push(args[0]);
  cands.push(args[0]);
  for (const c of cands) {
    if (typeof c === 'string' && c.trim()) return c.trim();
    if (c && typeof c === 'object') {
      const vals = [c.sessionId, c.session_id, c.session, c.agent && c.agent.session, c.agent && c.agent.sessionId];
      for (const v of vals) { if (typeof v === 'string' && v.trim()) return v.trim(); if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim()) return v.id.trim(); }
      if (args.length > 1 && typeof c.id === 'string' && c.id.trim()) return c.id.trim();
      if (args.length === 1 && typeof c.id === 'string' && c.id.trim() && (c.event || c.events || c.messages)) return c.id.trim();
    }
  }
  return undefined;
}
export function apply(ctx, config = {}) {
  const store = createMemoryStore();
  const service = { observe(sessionId, observation) { return store.observe(sessionId, observation); }, snapshot(sessionId) { return store.snapshot(sessionId); }, reset(...args) { if (args.length === 0) store.reset(); else store.reset(args[0]); } };
  ctx.provide(SERVICE_NAME, service);
  const off = ctx.on('session/event', (...args) => {
    const first = args[0];
    const root = args.length > 1 ? { session: first, event: args[1] } : first;
    const sid = eventSessionId(args);
    if (isUserQuestionEvent(root)) { store.reset(sid); return; }
    const obs = extractObservationFromHostEvent(root);
    if (obs) store.observe(sid, obs);
  });
  ctx.effect(() => () => { store.reset(); if (typeof off === 'function') off(); else if (off && typeof off.dispose === 'function') off.dispose(); });
  ctx.systemPrompt.section({ name: 'medCtxMemory-recheck', order: 850, text: (assembleCtx) => { const st = store.snapshot(resolveAssembleSessionId(assembleCtx)); return st ? renderRecheckText(st) : ''; } });
}