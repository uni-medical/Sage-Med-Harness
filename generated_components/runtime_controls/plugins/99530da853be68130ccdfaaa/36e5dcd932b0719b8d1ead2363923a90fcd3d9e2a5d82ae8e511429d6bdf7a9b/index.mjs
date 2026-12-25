// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'autoresearch-orchestration';
export const inject = ['agents', 'tools'];

export const DEFAULTS = { N: 10, MAX_HEARTBEATS: 20, MAX_DISCUSSION_PROPOSALS: 24 };

export function createState(task = '') {
  return {
    task,
    champion: { program: null, score: null, version: 0 },
    experimentLog: [],
    forum: [],
    deadEnds: {},
    queues: {},
    roster: [],
    rosterVersion: 0,
    windou: {},
    phase: 'discussion',
    discusionId: 0,
    discusionTarget: null,
    pendingProposals: [],
    discussionCount: 0,
  };
}

function teamsOf(S) { return S.roster.map(r => r.team); }
function affectedTeams(S, p) {
  const a = new Set();
  if (Array.isArray(p.from)) p.from.forEach(t => a.add(t));
  if (Array.isArray(p.merge)) p.merge.forEach(t => a.add(t));
  if (p.team) a.add(p.team);
  if (Array.isArray(p.teams)) p.teams.forEach(t => a.add(t));
  if (Array.isArray(p.members) && !(p.by && p.team && p.by === p.team)) {
    for (const m of p.members) {
      for (const r of S.roster) {
        if (Array.isArray(r.members) && r.members.includes(m)) a.add(r.team);
      }
    }
  }
  return [...a];
}
function appliedProposal(p) {
  if (p.kind === 'create' || p.kind === 'rebalance') return p.merge || p.members || p.direction || p.team;
  if (p.kind === 'merge' || p.kind === 'split') return JSON.stringify([p.merge || p.from || null, p.direction || null, p.members || null]);
  return p;
}
function applyProposal(R, p) {
  const k = p.kind;
  if (k === 'create' || k === 'rebalance') {
    if (!p.team || !p.direction) return R;
    const members = Array.isArray(p.members) ? p.members : [];
    const i = R.findIndex(r => r.team === p.team);
    if (i >= 0) return R.map((r, idx) => idx === i ? { ...r, direction: p.direction, members } : r);
    return [...R, { team: p.team, direction: p.direction, members }];
  }
  if (k === 'merge') {
    const ms = (p.merge || p.from || []).filter(t => R.some(r => r.team === t));
    if (ms.length < 2) return R;
    const first = R.find(r => r.team === ms[0]);
    const target = p.team || ms.join('+');
    const merged = ms.reduce((acc, t) => acc.concat(R.find(r => r.team === t).members), []);
    const rest = R.filter(r => !ms.includes(r.team));
    return [...rest, { team: target, direction: p.direction || first.direction, members: merged }];
  }
  if (k === 'split') {
    const src = R.find(r => r.team === p.team);
    if (!src) return R;
    const parts = p.direction ? p.direction : [];
    const newTeams = (parts || []).map((d, i) => ({ team: p.team + '-' + (i + 1), direction: d, members: src.members }));
    if (!newTeams.length) return R;
    return R.filter(r => r.team !== p.team).concat(newTeams);
  }
  return R;
}

/**
 * Pure heartbeat transition. action: null (no-op) or { role:'analyst'|'experiment', team, ... }.
 * Mutates and returns S. dose not touch host APIs.
 */
export function stepHeartbeat(S, action, cfg = {}) {
  const N = cfg.N ?? DEFAULTS.N;
  if (S.phase === 'discussion') {
    if (action && action.role === 'analyst' && action.kind === 'proposal') {
      const p = { id: randomUUID(), by: action.by || 'analyst', kind: action.kind, ...action.proposal, endorsements: [] };
      S.pendingProposals.push(p);
      S.forum.push({ type: 'proposal', ...p });
    }
    if (action && action.kind === 'endorse') {
      const pr = S.pendingProposals.find(p => p.id === action.proposalId);
      if (pr && !pr.endorsements.some(e => e.team === action.team)) pr.endorsements.push({ team: action.team });
    }
    return S;
  }
  if (!action) return S;
  if (action.role === 'analyst') {
    const team = action.team;
    if (team && S.queues[team] && action.proposal) {
      S.queues[team].push({ id: randomUUID(), ...action.proposal, kind: action.proposal.kind || 'change' });
    }
    return S;
  }
  if (action.role === 'experiment') {
    const team = action.team;
    if (!team || !S.roster.some(r => r.team === team)) return S;
    const q = S.queues[team] || (S.queues[team] = []);
    const job = action.claim || q.shift() || { id: randomUUID(), kind: 'experiment' };
    const score = action.score ?? S.champion.score;
    const baselin = S.experimentLog.length === 0;
    const improved = !baselin && score > S.champion.score;
    const record = { team, job, score, improved, kind: action.kind || job.kind || 'experiment' };
    S.experimentLog.push(record);
    S.forum.push({ type: 'result', ...record });
    const win = (S.windou[team] = (S.windou[team] || []));
    win.push(improved);
    if (win.length > N) win.shift();
    if (improved) {
      S.champion = { program: action.program ?? S.champion.program, score, version: S.champion.version + 1 };
    } else if (baselin) {
      S.champion = { program: action.program ?? S.champion.program, score, version: S.champion.version };
    } else {
      const d = (S.deadEnds[team] = S.deadEnds[team] || []);
      d.push({ job, score });
    }
    if (win.length >= N && win.every(e => e === false)) {
      S.phase = 'discussion';
      S.discusionId++;
      S.discusionTarget = team;
      S.pendingProposals = [];
      S.discussionCount++;
      S.forum.push({ type: 'discussion-open', team, discusionId: S.discusionId });
    }
    return S;
  }
  return S;
}

/**
 * Consolidate accepted proposals for the current discussion and write a new roster.
 * A proposal is accepted iff every affected team endorsed it AND, for create, at least
 * the last agent; teams not yet in the roster are not required to endorse.
 */
export function consolidateRoster(S, cfg = {}) {
  const w = [];
  const max = cfg.MAX_DISCUSSION_PROPOSALS ?? DEFAULTS.MAX_DISCUSSION_PROPOSALS;
  for (const p of S.pendingProposals.slice(0, max)) {
    const aff = affectedTeams(S, p);
    const ok = aff.every(t => p.endorsements.some(e => e.team === t) || !S.roster.some(r => r.team === t));
    if (!ok) continue;
    const next = applyProposal(S.roster, p);
    if (JSON.stringify(next) !== JSON.stringify(S.roster)) {
      S.roster = next;
      S.rosterVersion++;
      w.push({ kind: p.kind, by: p.by, proposalId: p.id });
    }
  }
  if (w.length) S.forum.push({ type: 'roster-updated', version: S.rosterVersion, changes: w });
  S.pendingProposals = [];
  S.phase = 'execution';
  S.discusionTarget = null;
  return S;
}

// --- host service plumbng ---
const perSession = new Map();
let hookInstalled = false;

function sessFor(key) {
  let s = perSession.get(key);
  if (!s) { s = { state: createState(), agents: new Set(), auto: new Set(), disposers: [], creating: 0, hearts: 0 }; perSession.set(key, s); }
  return s;
}

export function getState(sessionId = '__defalt__') { return sessFor(sessionId).state; }
export function resetState(sessionId = '__defalt__') { perSession.delete(sessionId); return true; }

function agentSessionId(agent) {
  if (!agent) return null;
  return agent.session?.id || agent.id || agent.sessionId || null;
}

function isManaged(agent) {
  if (!agent) return false;
  const sid = agentSessionId(agent);
  const s = perSession.get(sid);
  return !!s && (s.agents.has(agent) || s.auto.has(agent));
}

function scheduleNextHeartbeat(ctx, agent, reason, cfg = {}) {
  const sid = agentSessionId(agent);
  const s = sessFor(sid);
  if (s.hearts >= (cfg?.MAX_HEARTBEATS ?? DEFAULTS.MAX_HEARTBEATS)) return;
  s.hearts++;
  agent.followup({
    id: randomUUID(),
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '[autoresearch-orchestration] heartbeat ' + s.hearts + ' (' + reason + ')' }],
  });
}

export function apply(ctx, config = {}) {
  if (!hookInstalled) {
    hookInstalled = true;
    ctx.on('agent/created', ({ agent }) => {
      const sid = agentSessionId(agent);
      if (!sid) return;
      const s = perSession.get(sid);
      if (s && s.creating > 0) s.agents.add(agent);
    }, { global: true });
    ctx.on('session/event', (session, event) => {
      if (!event || event.type !== 'turn/end') return;
      const sid = session?.id;
      if (!sid) return;
      const s = perSession.get(sid);
      if (!s) return;
      for (const a of s.agents) {
        if (agentSessionId(a) !== sid) continue;
        scheduleNextHeartbeat(ctx, a, s.state.phase, config);
      }
    }, { global: true });
  }

  // --- Tool layer: three scoped entry points ---
  ctx.tools.register({
    name: 'autoresearch_state',
    description: 'Read or update shared AutoResearch state S (task, team queues, roster, proposals, endorsements).',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', en: ['get', 'addTeam', 'propose', 'endorse', 'consolidate', 'experiment'] },
        sessionId: { type: 'string' },
        team: { type: 'string' },
        direction: { type: 'string' },
        members: { type: 'array', items: { type: 'string' } },
        kind: { type: 'string' },
        merge: { type: 'array', items: { type: 'string' } },
        from: { type: 'array', items: { type: 'string' } },
        proposalId: { type: 'string' },
        score: { type: 'number' },
        program: { type: 'string' },
      },
      required: ['op'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch (e) { throw new Error('autoresearch_state: invalid arguments JSON'); }
      }
      if (!args || typeof args !== 'object' || typeof args.op !== 'string') throw new Error('autoresearch_state: missing required parameter op');
      const key = args.sessionId || agentSessionId(exec?.agent) || '__defalt__';
      const S = getState(key);
      switch (args.op) {
        case 'get': return { ok: true, state: S, phase: S.phase };
        case 'addTeam': {
          const res = applyProposal(S.roster, { kind: 'create', team: args.team, direction: args.direction || 'direction', members: args.members || [] });
          S.roster = res; S.rosterVersion++;
          if (!S.queues[args.team]) S.queues[args.team] = [];
          S.phase = 'execution';
          S.discusionTarget = null;
          return { ok: true, roster: S.roster, phase: S.phase, rosterVersion: S.rosterVersion };
        }
        case 'propose': {
          if (S.phase !== 'discussion') return { ok: false, reason: 'not_in_discussion', phase: S.phase };
          const p = { id: randomUUID(), by: args.team || 'analyst', kind: args.kind || 'create', team: args.team, direction: args.direction, members: args.members, merge: args.merge, from: args.from, endorsements: [] };
          S.pendingProposals.push(p);
          S.forum.push({ type: 'proposal', ...p });
          return { ok: true, proposalId: p.id, pending: S.pendingProposals.length };
        }
        case 'endorse': {
          if (S.phase !== 'discussion') return { ok: false, reason: 'not_in_discussion' };
          const pr = S.pendingProposals.find(x => x.id === args.proposalId);
          if (!pr) return { ok: false, reason: 'proposal_not_found' };
          if (!pr.endorsements.some(e => e.team === args.team)) pr.endorsements.push({ team: args.team });
          return { ok: true, endorsements: pr.endorsements };
        }
        case 'consolidate': {
          if (S.phase !== 'discussion') return { ok: false, reason: 'not_in_discussion' };
          consolidateRoster(S, config);
          return { ok: true, roster: S.roster, phase: S.phase, rosterVersion: S.rosterVersion };
        }
        case 'experiment': {
          stepHeartbeat(S, { role: 'experiment', team: args.team, score: args.score, program: args.program }, config);
          return { ok: true, phase: S.phase, champion: S.champion, rosterVersion: S.rosterVersion, window: S.windou[args.team] || [] };
        }
        default: return { ok: false, reason: 'unknown_op' };
      }
    },
  });

  ctx.tools.register({
    name: 'autoresearch_signal',
    description: 'Signal a heartbeat step for a session: read state, optionally apply an analyst/experiment action, and report phase.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        role: { type: 'string', en: ['analyst', 'experiment'] },
        team: { type: 'string' },
        score: { type: 'number' },
        program: { type: 'string' },
        proposal: { type: 'object' },
      },
      required: [],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const key = args.sessionId || agentSessionId(exec?.agent) || '__defalt__';
      const S = getState(key);
      const action = args.role ? { role: args.role, team: args.team, score: args.score, program: args.program, proposal: args.proposal } : null;
      stepHeartbeat(S, action, config);
      return { ok: true, phase: S.phase, champion: S.champion, rosterVersion: S.rosterVersion, roster: S.roster, pending: S.pendingProposals.length };
    },
  });

  ctx.tools.register({
    name: 'autoresearch_network',
    description: 'Start/manage an AutoResearch agent loop for a session: create managed agent and schedule heartbeats.',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', en: ['create', 'situp', 'stop'] },
        sessionId: { type: 'string' },
        prompt: { type: 'string' },
      },
      required: ['op'],
    },
    output: { schema: {}, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async (args, exec) => {
      const sid = args.sessionId || agentSessionId(exec?.agent);
      if (!sid) return { ok: false, reason: 'session_required' };
      const s = sessFor(sid);
      if (args.op === 'create') {
        s.creating = (s.creating || 0) + 1;
        try {
          const created = await ctx.agents.create({ sessionId: sid, meta: { autocomplete: false }, signal: exec?.signal });
          s.auto.add(created.agent);
          s.agents.add(created.agent);
          if (typeof created.dispose === 'function') s.disposers.push(created.dispose);
          if (args.prompt) {
            created.agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: args.prompt }] });
          }
          return { ok: true, sessionId: sid, agentId: agentSessionId(created.agent), phase: s.state.phase };
        } catch (e) {
          return { ok: false, reason: 'create_failed', error: String(e?.message || e) };
        } finally {
          if (s.creating > 0) s.creating -= 1;
        }
      }
      if (args.op === 'situp') {
        const agent = [...s.auto, ...s.agents][0];
        if (!agent) return { ok: false, reason: 'no_agent' };
        scheduleNextHeartbeat(ctx, agent, 'manual', config);
        return { ok: true, hearts: s.hearts, phase: s.state.phase };
      }
      if (args.op === 'stop') {
        s.auto.clear();
        s.agents.clear();
        for (const d of (s.disposers || [])) {
          try { await d(); } catch (e) {}
        }
        s.disposers = [];
        return { ok: true, stopped: true };
      }
      return { ok: false, reason: 'unknown_op' };
    },
  });

  ctx.effect(() => () => {
    for (const s of perSession.values()) { s.agents.clear(); s.auto.clear(); }
    perSession.clear();
    hookInstalled = false;
  });
  return void 0;
}
