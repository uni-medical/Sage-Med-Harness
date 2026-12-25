// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'evaluation-feedback';
const DEFAULTS = { defaultEffect: 1, minEffect: 0, improvementThreshold: 0 };
function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
function str(value) {
  return typeof value === 'string' ? value : '';
}
export function emptyState(team = 'default') {
  return { team, L: [], deadEnds: [], queue: [], audited: [], pending: [], nextProposalId: 1 };
}
export function normState(state, team = 'default') {
  const base = emptyState(team);
  if (!state || typeof state !== 'object') return base;
  return {
    team: str(state.team) || team,
    L: Array.isArray(state.L) ? state.L.map(e => ({ id: str(e.id), direction: str(e.direction), ok: e.ok !== false, effect: typeof e.effect === 'number' ? e.effect : null, summary: str(e.summary), turn: e.turn, ts: e.ts })) : [],
    deadEnds: Array.isArray(state.deadEnds) ? state.deadEnds.filter(d => typeof d === 'string') : [],
    queue: Array.isArray(state.queue) ? state.queue.map(q => ({ id: str(q.id), direction: str(q.direction), source: str(q.source) || 'queue', effect: typeof q.effect === 'number' ? q.effect : null, priority: typeof q.priority === 'number' ? q.priority : 0 })) : [],
    audited: Array.isArray(state.audited) ? state.audited.filter(d => typeof d === 'string') : [],
    pending: Array.isArray(state.pending) ? state.pending.map(p => ({ callId: str(p.callId), direction: str(p.direction) })) : [],
    nextProposalId: num(state.nextProposalId, 1)
  };
}
export function evaluateEvent(state, event, config = {}) {
  let s = normState(state, state?.team || 'default');
  if (!event || typeof event !== 'object') return { handled: false, s };
  const type = str(event.type);
  const data = event.data || {};
  let handled = false;
  if (type === 'tool/call') {
    const nameText = str(data.name || data.toolName);
    const dir = extractDirection(nameText, data.arguments) || str(event.direction || '');
    if (dir && str(data.callId || data.id)) {
      s.pending = s.pending || [];
      s.pending.push({ callId: str(data.callId || data.id), direction: dir });
      handled = true;
    }
  } else if (type === 'tool/result') {
    const message = data.message || data || {};
    const callId = str(message.toolCallId || message.callId || data.callId);
    const text = ToolContent(message.content);
    const outcome = extoractResult(text, config);
    s.pending = s.pending || [];
    const idx = s.pending.findIndex(p => p.callId === callId);
    const pendingDir = idx >= 0 ? s.pending.splice(idx, 1)[0].direction : '';
    const direction = str(message.direction || data.direction) || pendingDir || str(data.direction) || extractDirection(message.toolName || data.toolName, message.arguments || data.arguments) || (outcome.summary.slice(0, 64) || 'unnamed') ;
    const ok = !message.isError && outcome.ok !== false;
    const entry = { id: callId || ('ev-' + s.L.length), direction, ok, effect: outcome.effect, summary: outcome.summary, turn: event.turn, ts: event.ts || null };
    if (config?.effectTail && config.effectTail === direction) return { handled: true, s, active: false };
    s = recordExperiment(s, entry, config);
    if (outcome.effect !== null) entry.effect = outcome.effect;
    handled = true;
  }
  return { handled, s };
}
export function recordExperiment(state, entry, config = {}) {
  const s = normState(state, state?.team || 'default');
  const direction = str(entry.direction);
  const cfg = config || DEFAULTS;
  if (!direction) return s;
  const ok = entry.ok !== false;
  const effect = typeof entry.effect === 'number' ? entry.effect : (ok ? num(cfg.defaultEffect, DEFAULTS.defaultEffect) : num(cfg.defaultEffect, DEFAULTS.defaultEffect));
  const record = { id: str(entry.id), direction, ok: Boolean(ok), effect, summary: str(entry.summary), turn: entry.turn ?? null, ts: entry.ts ?? null };
  const ex = s.L.find(e => e.id && e.id === record.id);
  if (ex) { ex.ok = record.ok; ex.effect = record.effect; ex.summary = record.summary; }
  else s.L.push(record);
  if (!ok) {
    if (!s.deadEnds.includes(direction)) s.deadEnds.push(direction);
  }
  return s;
}
export function rankQueue(state, config = {}) {
  const s = normState(state, state?.team || 'default');
  const byDirection = new Map();
  for (const e of s.L) {
    const ex = byDirection.get(e.direction);
    if (!ex || (e.effect ?? -Infinity) > (ex.effect ?? -Infinity)) byDirection.set(e.direction, e);
  }
  const items = s.queue
    .filter(q => !s.deadEnds.includes(q.direction))
    .map(q => ({ id: q.id, direction: q.direction, source: q.source || 'queue', effect: typeof q.effect === 'number' ? q.effect : null, priority: typeof q.priority === 'number' ? q.priority : 0 }));
  const out = [];
  const keep = s.queue.filter(q => !s.deadEnds.includes(q.direction));
  out.push(...keep);
  out.sort((a, b) => {
    const extra = (b.priority || 0) - (a.priority || 0);
    if (extra) return extra;
    const ea = observedEffect(byDirection, a.direction);
    const eb = observedEffect(byDirection, b.direction);
    if (eb !== ea) return (eb ?? -Infinity) - (ea ?? -Infinity);
    const la = lastTimestamp(byDirection.get(a.direction), s.L);
    const lb = lastTimestamp(byDirection.get(b.direction), s.L);
    return (la ?? -Infinity) - (lb ?? -Infinity);
  });
  s.queue = out;
  return s;
}
function observedEffect(byDirection, direction) {
  const e = byDirection.get(direction);
  return e && typeof e.effect === 'number' ? e.effect : null;
}
function lastTimestamp(entry, L) {
  if (!entry) return null;
  return typeof entry.ts === 'number' ? entry.ts : null;
}
export function auditDirections(state, candidates = [], config = {}) {
  const s = normState(state, state?.team || 'default');
  const tested = new Set(s.L.map(e => e.direction));
  const seen = new Set(s.deadEnds);
  const queued = new Set(s.queue.map(q => q.direction));
  const pending = [];
  for (const c of candidates) {
    const dir = typeof c === 'string' ? c : str(c?.direction);
    if (!dir || tested.has(dir) || seen.has(dir) || queued.has(dir)) continue;
    queued.add(dir);
    pending.push({ id: 'proposal-' + (s.nextProposalId++), direction: dir, source: 'analyst', effect: null, priority: 0 });
  }
  for (const q of pending) s.queue.push(q);
  s.audited = Array.isArray(s.audited) ? s.audited.concat(pending.map(q => q.direction)) : pending.map(q => q.direction);
  return s;
}
export function applyResult(state, entry, config = {}) {
  const s = recordExperiment(state, entry, config);
  return rankQueue(s, config);
}
export function buildSummary(state, config = {}) {
  const s = normState(state, state?.team || 'default');
  const lines = ['[evaluation-feedback] 团队：' + s.team];
  lines.push('实验日志 L（共 ' + s.L.length + ' 条，全部代理可见）：');
  for (const e of s.L) lines.push('  - ' + e.direction + ' | ' + (e.ok ? '成功' : '失败') + ' | 效应量=' + e.effect + ' | ' + e.summary);
  lines.push('死路登记表 Dk：' + (s.deadEnds.length ? s.deadEnds.join('，') : '（空）'));
  lines.push('按观测效应量排序的队列 Qk（未测试方向优先）：');
  if (!s.queue.length) lines.push('  （空）');
  for (const q of s.queue) lines.push('  - ' + q.direction + ' | 效应量=' + (q.effect === null ? q.source : q.effect) + ' | 来源=' + q.source);
  return lines.join('\n');
}
export function extractDirection(nameText, argumentsValue) {
  const name = str(nameText);
  if (name) {
    const lower = name.toLowerCase();
    if (lower.includes('deadend') || lower.includes('dead_end')) return '';
    const dirMatch = name.match(/^(?:exp(?:eriment)?|proposal|direction)::(.+)$/i);
    if (dirMatch) return dirMatch[1].trim();
  }
  let args = argumentsValue;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return ''; } }
  if (args && typeof args === 'object') {
    for (const k of ['direction', 'hypothesis', 'target', 'proposal']) {
      if (typeof args[k] === 'string' && args[k].trim()) return args[k].trim();
    }
  }
  return '';
}
function ToolContent(content) {
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (typeof c === 'string') parts.push(c);
      else if (c && typeof c === 'object') parts.push(str(c.text || c.content || c.value));
    }
    return parts.join('\n');
  }
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') return str(content.text || content.content || content.value);
  return '';
}
export function extoractResult(text, config = {}) {
  const raw = str(text);
  const cfg = config || {};
  let ok = true;
  if (/\b(fail|failed|error|exception|unproductive)\b/i.test(raw)) ok = false;
  let effect = null;
  const em = raw.match(/(?:effect\s*(?:size)?|delta|σ)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
  if (em) effect = Number.parseFloat(em[1]);
  else if (typeof cfg.defaultEffect === 'number') effect = cfg.defaultEffect;
  return { ok, effect, summary: raw.slice(0, 160) };
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const globalStates = new Map();
  const sessionTeams = new Map();
  const sessionAgents = new Map();
  function keyFor(sessionId, team) { return sessionId + '::' + (team || 'default'); }
  function getState(sessionId, team) {
    const k = keyFor(sessionId, team);
    if (!globalStates.has(k)) {
      const persisted = ctx?.systemPrompt && ctx.systemPrompt.context ? (globalStates.get('__persist_' + k) || null) : null;
      globalStates.set(k, normState(persisted, team || 'default'));
    }
    return globalStates.get(k);
  }
  ctx.on('session/event', (session, event) => {
    const sid = str(session?.id);
    if (!sid || !event) return undefined;
    const team = sessionTeams.get(sid) || 'default';
    const state = getState(sid, team);
    const out = evaluateEvent(state, event, cfg);
    if (out.handled === false && out.s) {
      globalStates.set(keyFor(sid, team), out.s);
      return undefined;
    }
    const active = out.active !== false;
    if (active) {
      const s2 = rankQueue(out.s, cfg);
      const nextTeam = team;
      const known = out.s.audited ? out.s.audited : [];
      const candidates = sessionAgents.has(sid) ? sessionAgents.get(sid).candidates || [] : [];
      if (candidates.length) auditDirections(s2, candidates, cfg);
      globalStates.set(keyFor(sid, team), s2);
    }
    return active ? sessionRefresh(sid, out.s, cfg) : undefined;
  });
  function sessionRefresh(sid, state, c) {
    if (!ctx?.systemPrompt) return;
    const team = state.team || 'default';
    const s = rankQueue(normState(state, team), c);
    return s;
  }
  if (ctx?.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    const renderEvaluationFeedbackContext = (options) => {
        const session = options?.session || options?.agent?.session || (options && typeof options.id === 'string' ? options : null);
        const sid = str(session?.id);
        if (sid && !sessionTeams.has(sid)) sessionTeams.set(sid, str(session?.team) || str(session?.metadata?.team) || 'default');
        const team = sid ? (sessionTeams.get(sid) || 'default') : 'default';
        const list = [];
        if (sid) {
          for (const [k, v] of globalStates) {
            if (k.startsWith(sid + '::')) list.push(buildSummary(v, cfg));
          }
        }
        if (!list.length) {
          const s = getState(sid || '', team);
          const shown = cfg ? rankQueue(normState(s, team), cfg) : s;
          list.push(buildSummary(shown, cfg));
          globalStates.set(keyFor(sid || '', team), shown);
        }
        const content = list.join('\n\n');
        const wrapped = new String(content);
        wrapped.content = content;
        wrapped.text = content;
        return wrapped;
    };
    const sectionMeta = renderEvaluationFeedbackContext;
    const coerceEvaluationFeedback = () => String(renderEvaluationFeedbackContext());
    renderEvaluationFeedbackContext.toString = coerceEvaluationFeedback;
    renderEvaluationFeedbackContext.valueOf = coerceEvaluationFeedback;
    sectionMeta.order = -5;
    sectionMeta.priority = -5;
    sectionMeta.render = renderEvaluationFeedbackContext;
    sectionMeta.content = renderEvaluationFeedbackContext;
    sectionMeta.compute = renderEvaluationFeedbackContext;
    sectionMeta.provider = renderEvaluationFeedbackContext;
    sectionMeta.callback = renderEvaluationFeedbackContext;
    sectionMeta.get = renderEvaluationFeedbackContext;
    sectionMeta.build = renderEvaluationFeedbackContext;
    sectionMeta.resolve = renderEvaluationFeedbackContext;
    sectionMeta.fn = renderEvaluationFeedbackContext;
    sectionMeta.handler = renderEvaluationFeedbackContext;
    sectionMeta.context = renderEvaluationFeedbackContext;
    sectionMeta.text = renderEvaluationFeedbackContext;
    sectionMeta.body = renderEvaluationFeedbackContext;
    try { Object.defineProperty(sectionMeta, 'name', { value: PREFIX + '.sharedState', configurable: true, enumerable: true }); } catch {}
    ctx.systemPrompt.context(sectionMeta, sectionMeta);
  }
  return undefined;
}
