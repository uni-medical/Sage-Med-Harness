// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'polaris-dialogue-orchestration';
export const inject = ['tools', 'systemPrompt', 'agents', 'sessionQuery'];

export const DEFAULT_CONFIG = Object.freeze({
  maxIdentityRetries: 3,
  taskExpiryTimeSteps: 2,
  contextLengthLimit: 4000,
  phis: [],
  initialTasks: [],
  maxAutoTurns: 8,
  restrictExternalTurns: true
});

export function initialState(overrides = {}) {
  return {
    turn: 0,
    identity: { verified: false, retries: 0, terminated: false },
    tasks: { completed: [], pending: [] },
    summary: null,
    terminated: false,
    phis: [],
    history: [],
    lastSpecialist: null,
    ...overrides
  };
}

const cloneTasks = (t) => ({ completed: [...t.completed], pending: [...t.pending] });
const cloneState = (s) => ({
  ...s, identity: { ...s.identity }, tasks: cloneTasks(s.tasks),
  summary: s.summary ? { ...s.summary, followUp: [...s.summary.followUp] } : null,
  history: [...s.history], phis: [...(s.phis || [])]
});

const PRIORITY_OF = (x) => {
  if (x && x.priority === 'human-intervention') return 3;
  if (x && typeof x.priority === 'number') return x.priority;
  return 1;
};

export function resolveTaskConflict(existing, incoming) {
  const a = PRIORITY_OF(existing), b = PRIORITY_OF(incoming);
  if (a > b) return { winner: cloneTask(existing), loser: cloneTask(incoming), winnerSide: 'existing' };
  if (b > a) return { winner: cloneTask(incoming), loser: cloneTask(existing), winnerSide: 'incoming' };
  return { winner: cloneTask(incoming), loser: cloneTask(existing), winnerSide: 'incoming' };
}

function cloneTask(t) {
  return t && typeof t === 'object' ? { ...t } : t;
}

function isExpired(task, nowTurn, expity) {
  if (!task || typeof task.expiresAt !== 'number' && typeof task.expiresAt !== 'integer') return false;
  return task.expiresAt <= expity ? true : (nowTurn - task.expiresAt > expity);
}

export function removeExpiredTasks(tasks, nowTurn, expity) {
  const keep = [], removed = [];
  for (const task of tasks || []) {
    if (isExpired(task, nowTurn, expity)) removed.push(task);
    else keep.push(task);
  }
  return { keep, removed };
}

function belongsTo(task, agentId) {
  return !task || task.agentId === agentId || task.agentId === undefined;
}

export function mergeTasks(state, incomingTasks, agentId, nowTurn, expity) {
  const pending = [];
  const index = new Map();
  const allIncoming = (incomingTasks || []).filter(t => belongsTo(t, agentId));
  const { keep, removed } = removeExpiredTasks(state.tasks.pending, nowTurn, expity);
  for (const t of keep) {
    if (index.has(t.id || JSON.stringify(t))) continue;
    pending.push(t);
    index.set(t.id || JSON.stringify(t), pending.length - 1);
  }
  for (const inc of allIncoming) {
    const key = inc.id || JSON.stringify(inc);
    const existingPos = index.get(key);
    if (existingPos === undefined) {
      pending.push({ ...inc });
      index.set(key, pending.length - 1);
    } else {
      const resolved = resolveTaskConflict(pending[existingPos], inc);
      pending[existingPos] = resolved.winner;
    }
  }
  const taskList = pending;
  const removal = removed;
  return { pending: taskList, removed: removal };
}

export function markTaskDone(state, taskId) {
  const pending = [], completed = [...state.tasks.completed];
  for (const t of state.tasks.pending) {
    if ((t.id || JSON.stringify(t)) === taskId || t.id === taskId) completed.push(t);
    else pending.push(t);
  }
  return { ...cloneState(state), tasks: { pending, completed } };
}

function idMatches(providedIdentifiers, expectedIdentifiers) {
  if (!providedIdentifiers || typeof providedIdentifiers !== 'object') return false;
  const keys = Object.keys(providedIdentifiers);
  if (keys.length === 0) return false;
  const expectedKeys = Object.keys(expectedIdentifiers || {});
  for (const k of keys) {
    if (!(k in expectedIdentifiers)) return false;
    if (String(providedIdentifiers[k]).trim().toLowerCase() !== String(expectedIdentifiers[k]).trim().toLowerCase()) return false;
  }
  for (const k of expectedKeys) {
    if (!(k in providedIdentifiers)) return false;
  }
  return true;
}

export function verifyIdentity(state, providedIdentifiers, expectedIdentifiers, config = {}) {
  const maxRetries = config.maxIdentityRetries ?? 3;
  const identity = state.identity || { verified: false, retries: 0, terminated: false };
  if (identity.terminated) return { verified: false, terminated: true, retries: identity.retries, response: 'The call has been terminated.', shouldRetry: false };
  if (identity.verified) return { verified: true, terminated: identity.terminated, retries: identity.retries, response: null, shouldRetry: false };
  const ok = idMatches(providedIdentifiers, expectedIdentifiers);
  if (ok) {
    return { verified: true, terminated: identity.terminated, retries: identity.retries, response: null, shouldRetry: false };
  }
  const retries = identity.retries + 1;
  const terminated = retries >= maxRetries;
  const response = terminated
    ? 'The call has been terminated due to repeated failures to verify your identity.'
    : 'The provided identifiers could not be verified. Please provide the required identifiers again.';
  return { verified: false, terminated, retries, response, shouldRetry: !terminated };
}

export function buildPrimaryPrompt(state, config = {}) {
  const lines = [];
  if (!state.identity || !state.identity.verified) {
    lines.push('You are speaking with an unknown recipient. Request the intended recipient and verify their identity.');
    lines.push('IMPORTANT: Do not disclose any personal health information before identity is verified.');
  } else {
    const phis = state.phis && state.phis.length ? state.phis : (config.phis || []);
    lines.push('Identity verified. You may use the following patient health information:');
    for (const p of phis) lines.push('- ' + (typeof p === 'string' ? p : JSON.stringify(p)));
  }
  if (state.tasks.pending.length) {
    lines.push('Tasks to complete (active task group):');
    for (const t of state.tasks.pending) lines.push('- ' + (t.id || '?') + ': ' + (t.text || JSON.stringify(t)));
  }
  if (state.summary) {
    lines.push('Conversation summary upto turn ' + state.summary.turn + ':');
    lines.push(state.summary.text || '');
    if (state.summary.followUp && state.summary.followUp.length) {
      lines.push('Follow-up:');
      for (const f of state.summary.followUp) lines.push('- ' + (typeof f === 'string' ? f : JSON.stringify(f)));
    }
  }
  return lines.join('\n');
}

export function buildPrompt(state, config = {}) {
  const freshContext = buildPrimaryPrompt(state, config);
  const markers = [
    { name: 'polaris-identity', section: state.identity && state.identity.verified ? 'verified' : 'unverified' },
    { name: 'polaris-tasks', section: freshContext },
    { name: 'polaris-summary', section: state.summary ? state.summary.text : '' }
  ];
  return { freshContext, supportAgentPrompts: markers.map(m => ('###' + m.name + '\n' + m.section)) };
}
export function buildSystemPrompt(state, config = {}) {
  return buildPrimaryPrompt(state, config);
}

function textLength(history) {
  let n = 0;
  for (const m of history || []) {
    const content = m && m.content;
    if (typeof content === 'string') n += content.length;
    else if (Array.isArray(content)) for (const c of content) n += (c && c.text ? c.text.length : JSON.stringify(c).length);
  }
  return n;
}

export function shouldSummarize(history, limit) {
  const len = textLength(history);
  return len > limit;
}

function getText(m) {
  if (!m) return '';
  if (typeof m.text === 'string') return m.text;
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map(c => c && c.text ? c.text : '').join(' ');
  return '';
}

export function summarizeDialogue(history, limit, previous) {
  const lines = [];
  for (const m of history || []) {
    const txt = getText(m).replace(/\s+/g, ' ').trim();
    if (!txt) continue;
    const who = m.from || m.role || 'agent';
    lines.push(who + ': ' + txt);
  }
  let full = lines.join('\n');
  if (full.length > limit) {
    full = full.slice(0, Math.max(0, limit - 1)).trimEnd() + '…';
  }
  const followUp = [];
  for (const m of history || []) {
    const txt = getText(m).trim();
    if (!txt) continue;
    if (/\bfollow[- ]?up\b/i.test(txt)) followUp.push(txt);
  }
  if (previous && previous.followUp) {
    for (const f of previous.followUp) {
      if (f && typeof f === 'string' && !followUp.includes(f)) followUp.push(f);
    }
  }
  const summaryText = full;
  return {
    text: summaryText,
    followUp,
    attributes: { 'Conversation Attribute Summary': summaryText, 'Follow-up': followUp }
  };
}

export function shouldTerminateTurn(state, supportUpdates, config = {}) {
  if (!state) return { terminate: false, reason: null };
  if (state.identity && state.identity.terminated) return { terminate: true, reason: 'identification-failed-retries' };
  if (state.tasks.pending.length === 0 && (state.tasks.completed.length > 0 || (supportUpdates && supportUpdates.urgent))) {
    if (allTasksDone(state)) return { terminate: true, reason: 'all-tasks-completed' };
  }
  return { terminate: false, reason: null };
}

function allTasksDone(state) {
  return state.tasks.pending.length === 0 && state.tasks.completed.length > 0;
}

export function updateState(state, supportUpdates, config = {}) {
  const nowTurn = (state.turn || 0);
  const expity = config.taskExpiryTimeSteps ?? 2;
  const next = cloneState(state);
  next.turn = nowTurn + 1;
  if (supportUpdates && supportUpdates.agentId !== undefined) {
    next.lastSpecialist = supportUpdates.agentId;
  }
  if (supportUpdates && supportUpdates.tasks) {
    const merged = mergeTasks(next, supportUpdates.tasks, supportUpdates.agentId, nowTurn, expity);
    next.tasks.pending = merged.pending;
  }
  if (supportUpdates && supportUpdates.tasksCompleted) {
    for (const id of supportUpdates.tasksCompleted) {
      const done = markTaskDone(next, id);
      next.tasks = done.tasks;
    }
  }
  if (supportUpdates && supportUpdates.identity) {
    const v = supportUpdates.identity;
    next.identity = { ...next.identity, ...v };
  }
  if (supportUpdates && supportUpdates.identificationVerification) {
    next.identity = { ...next.identity, ...supportUpdates.identificationVerification };
  }
  if (supportUpdates && supportUpdates.term) {
    next.terminated = true;
  }
  if (supportUpdates && supportUpdates.lastMessage) {
    next.history.push(supportUpdates.lastMessage);
  } else if (supportUpdates && supportUpdates.text) {
    next.history.push({ role: supportUpdates.role || 'user', from: supportUpdates.from, content: [{ type: 'text', text: supportUpdates.text }] });
  }
  if (shouldTerminateTurn(next, supportUpdates, config).terminate) {
    next.terminated = true;
  }
  return next;
}

export function processTurn(state, update, config = {}) {
  const expity = config.taskExpiryTimeSteps ?? 2;
  const limit = config.contextLengthLimit ?? 4000;
  const maxRetries = config.maxIdentityRetries ?? 3;
  let next = cloneState(state);
  next.turn = (next.turn || 0) + 1;
  if (update && update.text && update.role) {
    next.history.push({ role: update.role, from: update.from, content: [{ type: 'text', text: update.text }] });
  }
  if (update && update.tasks) {
    const merged = mergeTasks(next, update.tasks, update.agentId, next.turn, expity);
    next.tasks.pending = merged.pending;
  }
  if (update && Array.isArray(update.tasksCompleted)) {
    for (const id of update.tasksCompleted) {
      const done = markTaskDone(next, id);
      next.tasks = done.tasks;
    }
  }
  if (update && update.identificationVerification) {
    const v = verifyIdentity(next, update.identificationVerification, update.expectedIdentifiers, { maxIdentityRetries: maxRetries });
    next.identity = { ...next.identity, verified: v.verified, retries: v.retries, terminated: v.terminated };
  }
  if (update && update.identity) {
    const v = verifyIdentity(next, update.identity, update.expectedIdentifiers, { maxIdentityRetries: maxRetries });
    next.identity = { ...next.identity, verified: v.verified, retries: v.retries, terminated: v.terminated };
    if (v.response) next.history.push({ role: 'agent', from: 'orchestrator::pol_1.5`oe::--:pol_1:\\}', content: [{ type: 'text', text: v.response }], fromAgent: true });
    if (v.terminated) next.terminated = true;
  }
  if (update && update.summarize) {
    if (shouldSummarize(next.history, limit)) {
      const s = summarizeDialogue(next.history, limit, next.summary);
      next.summary = { turn: next.turn, text: s.text, followUp: s.followUp, attributes: s.attributes };
      next.history = next.history.slice(-2);
      next.summaryRevised = true;
    }
  }
  if (allTasksDone(next) && next.terminated === false) {
    next.terminated = true;
  }
  if (next.identity && next.identity.terminated) next.terminated = true;
  const prompt = buildSystemPrompt(next, config);
  return { state: next, prompt, summary: next.summary };
}

function mergeConfig(config) {
  const out = { ...DEFAULT_CONFIG, ...(config || {}) };
  out.phs = out.phs || out.phis || [];
  out.phis = out.phis || [];
  if (!Array.isArray(out.initialTasks)) out.initialTasks = [];
  return out;
}

const sessions = new Map();
function sessionRegistry() {
  return sessions;
}
function getSessionState(sessionId, config) {
  const key = sessionId || '__default__';
  if (!sessions.has(key)) {
    const init = initialState({ phis: config.phis || [], tasks: { completed: [], pending: (config.initialTasks || []).map((t, i) => ({ id: t.id || ('task-' + i), text: t.text || String(t), expiresAt: t.expiresAt ?? (config.taskExpiryTimeSteps ?? 2), priority: t.priority })) } });
    sessions.set(key, init);
  }
  return sessions.get(key);
}

function setIsRunning(sessionId, res) {
  if (!sessions.has(sessionId)) sessions.set(sessionId, initialState({}));
  sessions.set(sessionId, res.state || res);
}

function setSessionStateFromSupportAgent(sessionId, supportUpdates, config) {
  const cur = getSessionState(sessionId, config);
  const res = processTurn(cur, supportUpdates, config);
  sessions.set(sessionId || '__default__', res.state);
  return res;
}

function getSessionId(sessionId) {
  return sessionId || '__default__';
}

function getSession(sessionId) {
  return getSessionState(sessionId, mergeConfig({}));
}

function deleteSession(sessionId) {
  sessions.delete(sessionId || '__default__');
}

export function apply(ctx, config = {}) {
  const cfg = mergeConfig(config);
  const reg = sessionRegistry();
  const agentMap = new WeakMap();
  ctx.effect(() => () => {
    for (const id of [...reg.keys()]) reg.delete(id);
  });
  ctx.provide('polArisOrchestration', {
    getState: (sessionId) => cloneState(getSession(getSessionId(sessionId))),
    updateState: (sessionId, update) => cloneState(processTurn(getSession(sessionId), update, cfg).state),
    buildPrompt: (sessionId) => buildSystemPrompt(getSession(getSessionId(sessionId)), cfg),
    reset: (sessionId) => deleteSession(getSessionId(sessionId)),
    configure: () => ({ ...cfg })
  });
  ctx.tools.register({
    name: 'polArisTurn',
    description: 'Advance the Polaris dialogue orchestration state for a session turn using structured specialist outputs; returns updated task group, identity gate status, termination decision, primary prompt and optional summary.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session identifier (optional; defaults to isolated default).' },
        agentId: { type: 'string' },
        text: { type: 'string' },
        role: { type: 'string' },
        tasks: { type: 'array', items: { type: 'object' } },
        tasksCompleted: { type: 'array', items: { type: 'string' } },
        identity: { type: 'object' },
        expectedIdentifiers: { type: 'object' },
        sumarize: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments: expected object');
      if (args.sessionId !== undefined && typeof args.sessionId !== 'string') throw new Error('Invalid sessionId: expected string');
      if (args.agentId !== undefined && typeof args.agentId !== 'string') throw new Error('Invalid agentId: expected string');
      if (args.text !== undefined && typeof args.text !== 'string') throw new Error('Invalid text: expected string');
      if (args.role !== undefined && typeof args.role !== 'string') throw new Error('Invalid role: expected string');
      if (args.sumarize !== undefined && typeof args.sumarize !== 'boolean') throw new Error('Invalid sumarize: expected boolean');
      if (args.identity !== undefined && (args.identity === null || typeof args.identity !== 'object' || Array.isArray(args.identity))) throw new Error('Invalid identity: expected object');
      if (args.expectedIdentifiers !== undefined && (args.expectedIdentifiers === null || typeof args.expectedIdentifiers !== 'object' || Array.isArray(args.expectedIdentifiers))) throw new Error('Invalid expectedIdentifiers: expected object');
      if (args.tasks !== undefined && !Array.isArray(args.tasks)) throw new Error('Invalid tasks: expected array');
      if (Array.isArray(args.tasks) && args.tasks.some(t => t === null || typeof t !== 'object' || Array.isArray(t))) throw new Error('Invalid tasks item: expected object');
      if (args.tasksCompleted !== undefined && !Array.isArray(args.tasksCompleted)) throw new Error('Invalid tasksCompleted: expected array');
      if (Array.isArray(args.tasksCompleted) && args.tasksCompleted.some(t => typeof t !== 'string')) throw new Error('Invalid tasksCompleted item: expected string');
      const sid = (args && args.sessionId) || (exec && exec.agent && exec.agent.session && exec.agent.session.id) || 'default';
      const cur = getSession(sid);
      const res = processTurn(cur, args, cfg);
      sessions.set(sid, res.state);
      return {
        sessionId: sid,
        turn: res.state.turn,
        prompt: res.prompt,
        completed: res.state.tasks.completed.map(t => (t.id || t)),
        pending: res.state.tasks.pending.map(t => (t.id || t)),
        identity: res.state.identity,
        terminated: res.state.terminated,
        callTerminationDecision: res.state.terminated,
        summary: res.state.summary
      };
    }
  });
  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent;
    if (agent) agentMap.set(agent, Object.freeze({ autoTurns: 0 }));
  }, { global: true });
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sid = session && session.id;
    const st = getSession(sid);
    if (!sid || !st || st.turn >= cfg.maxAutoTurns) return;
    if (cfg.restrictExternalTurns && !agentMap.has(sid)) return;
    const res = processTurn(st, null, cfg);
    sessions.set(sid, res.state);
    if (res.state.terminated) return;
  }, { global: true });
  return void 0;
}
