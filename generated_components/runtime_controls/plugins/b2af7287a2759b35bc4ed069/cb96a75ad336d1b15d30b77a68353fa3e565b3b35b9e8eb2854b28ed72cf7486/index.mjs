// LOCKED: false
import { test } from 'node:test';
import { strict as assert } from 'node:assert';

export const name = 'agvf-loop-orchestration';
export const inject = ['tools', 'agents', 'loader', 'sessionQuery'];

const PLUGIN_ID = name;
const MARGKER_TOKEN = '[[AGVF_LOOP_STATE]]';
const INJECTION_LIMIT = 4;

let configuredBudget = 6;

export function appendTrace(trace, entry = {}) {
  const safe = Array.isArray(trace) ? trace : [];
  return [...safe, { ...entry, at: safe.length }];
}

export function mergeFacts(known, incoming = []) {
  const cs = Array.isArray(known) ? [...known] : [];
  const cn = Array.isArray(incoming) ? incoming : [];
  const seen = new Set(cs.map(f => f?.id));
  const out = [...cs];
  for (const f of cn) {
    if (f && f.id && f.source && !seen.has(f.id)) {
      seen.add(f.id);
      out.push(f);
    }
  }
  return out;
}

export function satF(graph, facts, nodeId) {
  const nodes = new Map((graph?.nodes ?? []).map(n => [n.id, n]));
  const n = nodes.get(nodeId);
  if (!n) return false;
  if (n.type === 'leaf') {
    return (facts ?? []).some(f => f.nodeId === nodeId || f.pred === nodeId);
  }
  const cs = (n.children ?? []).map(c => satF(graph, facts, c));
  const op = n.op ?? n.type;
  if (op === 'and') return cs.length > 0 && cs.every(Boolean);
  if (op === 'or') return cs.some(Boolean);
  return false;
}

export function deficiency(graph, facts) {
  const nodes = new Map((graph?.nodes ?? []).map(n => [n.id, n]));
  const root = nodes.get(graph?.root);
  if (!root) return 1 / 0;
  if (satF(graph, facts, root.id)) return 0;
  const cost = (id) => {
    const n = nodes.get(id);
    if (!n) return 1 / 0;
    if (n.type === 'leaf') return (facts ?? []).some(f => f.pred === id || f.nodeId === id) ? 0 : (n.weight ?? 1);
    const childCosts = (n.children ?? []).map(cost);
    const op = n.op ?? n.type;
    return op === 'and' ? childCosts.reduce((a, b) => a + b, 0) : (childCosts.length ? Math.min(...childCosts) : 1 / 0);
  };
  return cost(root.id);
}

export function gapAnalysis(graph, facts) {
  const leaves = (graph?.nodes ?? []).filter(n => n.type === 'leaf');
  const open = leaves.filter(n => !(facts ?? []).some(f => f.pred === n.id || f.nodeId === n.id) && !satF(graph, facts, n.id));
  return open.map(n => n.id).sort();
}

export function weakessSet(graph, facts, weaknesses = []) {
  const w = Array.isArray(weaknesses) ? weaknesses : [];
  const stillUnsat = w.filter(id => !satF(graph, facts, id));
  return [...new Set(stillUnsat)].sort();
}

export function citeAnchor(facts, rows = []) {
  const known = new Set((facts ?? []).map(f => f.id));
  let vCite = 0;
  const dropped = [];
  (Array.isArray(rows) ? rows : []).forEach((a, i) => {
    const cites = Array.isArray(a?.ctes) ? a.ctes : (Array.isArray(a?.cites) ? a.cites : []);
    const bad = cites.length === 0 || cites.some(c => !known.has(c));
    if (bad) { vCite += 1; dropped.push(i); }
  });
  return { ok: vCite === 0, vCite, dropped };
}

export function loopDecision(state = {}) {
  const t = Number.isFinite(state.t) ? state.t : 0;
  const budget = Number.isFinite(state.budget) ? state.budget : 6;
  const w = Array.isArray(state.weaknesses) ? state.weaknesses : [];
  const added = Array.isArray(state.added) ? state.added : [];
  if (w.length === 0) return { advanced: false, reason: 'weakness-empty', fixedPoint: true };
  if (added.length === 0) return { advanced: false, reason: 'no-new-evidence', fixedPoint: true };
  if (t >= budget) return { advanced: false, reason: 'budget-exhausted', fixedPoint: false };
  return { advanced: true, reason: 'continue', fixedPoint: false };
}

export function openObligations(graph, facts) {
  return gapAnalysis(graph, facts);
}

export function roundStep(state = {}, art = {}) {
  const prev = Array.isArray(state.facts) ? state.facts : [];
  const merged = mergeFacts(prev, art.facts ?? []);
  const added = merged.slice(prev.length);
  const w = Array.isArray(art.weaknesses) ? art.weaknesses : (Array.isArray(state.weaknesses) ? state.weaknesses : []);
  const b = Number.isFinite(art.budget) ? art.budget : (Number.isFinite(state.budget) ? state.budget : configuredBudget);
  const decided = loopDecision({ t: state.t ?? 0, budget: b, weaknesses: w, added });
  return {
    ...state,
    facts: merged,
    added,
    graph: art.graph ?? state.graph,
    drafted: art.drafted ?? state.drafted ?? [],
    weaknesses: w,
    budget: b,
    t: (Number.isFinite(state.t) ? state.t : 0) + 1,
    advanced: decided.advanced,
    fixedPoint: decided.fixedPoint,
    reason: decided.reason,
  };
}

export function parsePromptMarker(content) {
  let txt = '';
  if (Array.isArray(content)) {
    txt = content.map(c => typeof c === 'string' ? c : (c?.text ?? '')).join('');
  } else if (typeof content === 'string') {
    txt = content;
  } else if (content) {
    try { txt = JSON.stringify(content); } catch { txt = ''; }
  }
  const i = txt.indexOf(MARGKER_TOKEN);
  if (i < 0) return null;
  const raw = txt.slice(i + MARGKER_TOKEN.length);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

export function buildPromptContent(state = {}) {
  const payload = { t: state.t ?? 0, budget: state.budget ?? 6, weaknesses: state.weaknesses ?? [] };
  return [{ type: 'text', text: `${MARGKER_TOKEN}\n${JSON.stringify(payload)}\nReturn a typed artifact with the open obligations addressed.` }];
}

function defaultState() {
  return {
    t: 0,
    budget: configuredBudget,
    facts: [],
    graph: null,
    drafted: [],
    weaknesses: [],
    trace: [],
    terminated: false,
    fixedPoint: false,
    reason: null,
    openObligations: [],
  };
}

const sessions = new Map();
const managed = new Set();
const agentsBySession = new Map();
const marked = new Set();

function stateOf(sessionId) {
  const key = sessionId ?? 'default';
  if (!sessions.has(key)) sessions.set(key, { state: defaultState(), issued: 0 });
  return sessions.get(key);
}

export function isManaged(sessionId) { return managed.has(sessionId); }
export function markManaged(sessionId) { if (sessionId) managed.add(sessionId); }
export function unmanage(sessionId) { managed.delete(sessionId); }

export function applyTurnEnd(session, event) {
  if (!session || !event || event.type !== 'turn/end') return null;
  if (!isManaged(session.id)) return null;
  const entry = stateOf(session.id);
  if (entry.state.terminated) return null;
  const art = {
    facts: event.artifact?.facts ?? event.facts,
    weaknesses: event.artifact?.weaknesses ?? event.artifact?.weakenesses ?? event.weaknesses,
    drafted: event.artifact?.drafted ?? event.artifact?.draft ?? event.drafted,
    graph: event.artifact?.graph ?? event.graph,
    budget: event.artifact?.budget ?? event.budget,
  };
  const next = roundStep(entry.state, art);
  entry.state = { ...next, trace: appendTrace(entry.state.trace, { type: 'round', t: next.t, added: next.added?.length ?? 0, reason: next.reason }) };
  if (!next.advanced) {
    entry.state.terminated = true;
    entry.state.fixedPoint = next.fixedPoint;
    entry.state.openObligations = openObligations(entry.state.graph ?? art.graph ?? {}, entry.state.facts);
    entry.state.trace = appendTrace(entry.state.trace, { type: 'terminate', reason: next.reason, t: entry.state.t });
    return { trigger: true, terminated: true, stopReason: next.reason, fixedPoint: next.fixedPoint, openObligations: entry.state.openObligations };
  }
  if (entry.issued >= INJECTION_LIMIT) {
    entry.state.terminated = true;
    entry.state.fixedPoint = false;
    entry.state.reason = 'injection-limit';
    entry.state.openObligations = openObligations(entry.state.graph ?? art.graph ?? {}, entry.state.facts);
    entry.state.trace = appendTrace(entry.state.trace, { type: 'terminate', reason: 'injection-limit', t: entry.state.t });
    return { trigger: true, terminated: true, stopReason: 'injection-limit', fixedPoint: false, openObligations: entry.state.openObligations };
  }
  entry.issued += 1;
  return { trigger: true, continue: true };
}

export function dossierOf(sessionId) {
  const entry = sessions.get(sessionId ?? 'default');
  return entry ? { ...entry.state, issued: entry.issued } : null;
}

export function resetForTest(sessionId) {
  if (sessionId) {
    sessions.delete(sessionId);
    managed.delete(sessionId);
    marked.delete(sessionId);
    agentsBySession.delete(sessionId);
  } else {
    sessions.clear();
    managed.clear();
    marked.clear();
    agentsBySession.clear();
  }
}

export function apply(ctx, config = {}) {
  if (Number.isFinite(config?.budget)) configuredBudget = config.budget;
  const markerIn = (value) => {
    try { return JSON.stringify(value ?? '').includes(MARGKER_TOKEN); } catch { return false; }
  };
  const sessionHasMarker = async (session) => {
    if (markerIn(session)) return true;
    try {
      const info = await ctx.sessionQuery.readSession(session.id);
      return markerIn(info);
    } catch { return false; }
  };
  const emitAudit = async (session, data) => {
    try {
      const { appendPluginRecord } = await ctx.loader.import('@deepseek-ai/dsh-session');
      if (session && appendPluginRecord) appendPluginRecord(session, `plugin:${PLUGIN_ID}/audit`, data);
    } catch {}
  };
  const onAgentCreated = ({ agent }) => {
    if (!agent?.id) return;
    managed.add(agent.id);
    agentsBySession.set(agent.id, agent);
    if (agent.session?.id) {
      managed.add(agent.session.id);
      agentsBySession.set(agent.session.id, agent);
    }
    if (markerIn(agent)) {
      marked.add(agent.id);
      if (agent.session?.id) marked.add(agent.session.id);
    }
  };
  const onSessionEvent = async (session, event) => {
    if (!session || !event || event.type !== 'turn/end') return;
    if (!isManaged(session.id)) return;
    const existing = sessions.get(session.id);
    const issued = existing?.issued ?? 0;
    if (issued === 0 && !marked.has(session.id)) {
      const hit = markerIn(event) || await sessionHasMarker(session);
      if (!hit) return;
      marked.add(session.id);
    }
    const action = applyTurnEnd(session, event);
    if (!action) return;
    const cur = sessions.get(session.id)?.state ?? {};
    await emitAudit(session, {
      trigger: true,
      reason: action.stopReason ?? 'continue',
      t: cur.t ?? 0,
      openObligations: action.openObligations ?? [],
      trace: cur.trace ?? [],
    });
    if (!action.continue || action.terminated || action.stopReason) return;
    const target = agentsBySession.get(session.id) ?? (ctx.agents.list?.() ?? []).find(a => a.id === session.id || a.session?.id === session.id);
    if (!target) return;
    target.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: buildPromptContent(cur),
    });
  };
  ctx.effect(() => {
    const off = ctx.on('session/event', onSessionEvent, { global: true });
    const off2 = ctx.on('agent/created', onAgentCreated, { global: true });
    return () => {
      try { off?.(); off2?.(); } catch {}
      sessions.clear();
      managed.clear();
      agentsBySession.clear();
      marked.clear();
    };
  });
  ctx.tools.register({
    name: 'agvfLoop_dossier',
    description: 'Read-only view of the AGVF loop dossier and termination signal for the current session.',
    parameters: { type: 'object', properties: { sessionId: { type: 'string' } }, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sid = args?.sessionId ?? exec?.agent?.session?.id ?? 'default';
      const entry = sessions.get(sid);
      if (!entry) return { found: false, terminate: false, t: 0, fixedPoint: false, openObligations: [], weaknesses: [], trace: [] };
      const s = entry.state;
      return {
        found: true,
        terminate: s.terminated ?? false,
        t: s.t ?? 0,
        fixedPoint: s.fixedPoint ?? false,
        openObligations: s.openObligations ?? [],
        weaknesses: s.weaknesses ?? [],
        trace: s.trace ?? [],
      };
    },
  });
}

test('positive', () => {
  const g = { root: 'r', nodes: [
    { id: 'r', type: 'and', op: 'and', children: ['a', 'b'] },
    { id: 'a', type: 'leaf', weight: 1 },
    { id: 'b', type: 'leaf', weight: 2 },
  ] };
  const init = { t: 0, budget: 3, facts: [], weaknesses: ['a', 'b'], trace: [] };
  const s1 = roundStep(init, { facts: [{ id: 'f1', pred: 'a', source: { doc: 'd1' } }], weaknesses: ['a', 'b'] });
  assert.equal(s1.facts.length, 1);
  assert.equal(s1.advanced, true);
  assert.equal(s1.weaknesses.length, 2);
  assert.equal(s1.t, 1);
  const d0 = deficiency(g, []);
  const d1 = deficiency(g, s1.facts);
  assert.ok(d1 <= d0);
  const s2 = roundStep(s1, { facts: [{ id: 'f1', pred: 'a', source: { doc: 'd1' } }, { id: 'f2', pred: 'b', source: { doc: 'd2' } }], weaknesses: [] });
  assert.equal(s2.facts.length, 2);
  assert.equal(s2.fixedPoint, true);
  assert.equal(openObligations(g, s2.facts).length, 0);
});

test('negative', () => {
  const g = { root: 'r', nodes: [{ id: 'r', type: 'leaf', weight: 1 }] };
  const init = { t: 3, budget: 3, facts: [], weaknesses: ['r'], trace: [] };
  const s = roundStep(init, { facts: [{ id: 'f1', pred: 'r', source: { doc: 'd1' } }], weaknesses: ['r'] });
  assert.equal(s.advanced, false);
  assert.equal(s.fixedPoint, false);
  assert.ok(openObligations(g, []).includes('r'));
  const n = loopDecision({ t: 0, budget: 3, weaknesses: ['r'], added: [] });
  assert.equal(n.advanced, false);
  assert.equal(n.fixedPoint, true);
  const m = mergeFacts([{ id: 'f1', pred: 'x', source: { doc: 'd' } }], [{ id: 'f1', pred: 'x' }, { id: 'f2', pred: 'y' }]);
  assert.equal(m.length, 1);
  resetForTest('neg-only');
  assert.equal(dossierOf('neg-only'), null);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx.tools, 'tools service present');
  assert.ok(ctx.agents, 'agents service present');
  const tool = 'agvfLoop_dossier';
  const uuid = globalThis.crypto.randomUUID();
  const callId = `${uuid}-dossier`;
  const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name: tool, arguments: JSON.stringify({ sessionId: `probe-${uuid}` }) }], signal: new AbortController().signal });
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.found, false);
  const agR = await ctx.agents.create({ sessionId: `probe-${uuid}-agent`, meta: { kind: 'agvf' } });
  try {
    const agentId = agR.agent.id;
    const callId2 = `${uuid}-dossier-agent`;
    const batch2 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId2, name: tool, arguments: JSON.stringify({ sessionId: agentId }) }], signal: new AbortController().signal });
    const hit2 = batch2.results.find(r => r.callId === callId2);
    assert.ok(hit2?.result?.value);
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
  } finally {
    try { await agR.dispose(); } catch {}
  }
}
