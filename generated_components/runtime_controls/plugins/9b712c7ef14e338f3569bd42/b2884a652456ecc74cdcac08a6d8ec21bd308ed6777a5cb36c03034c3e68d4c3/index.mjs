// LOCKED: false
export const name = 'med-orch-rollback';
export const inject = ['agents', 'tools'];

const SERVICE_NAME = 'medOrchRollback';
const TOOL_NAME = 'med-orch-rollback-step';

export function createRunState(options = {}) {
  const initialN = Number.isFinite(options?.initialN) ? options.initialN : 5;
  const deltaN = Number.isFinite(options?.deltaN) ? options.deltaN : 1;
  const maxRollbacks = Number.isFinite(options?.maxRollbacks) ? options.maxRollbacks : 3;
  return {
    n: initialN,
    deltaN,
    maxRollbacks,
    rollbackCount: 0,
    pendingRollback: false,
    completed: false,
    exhausted: false
  };
}

export function ori(state, candidates, controlActive = true) {
  if (!Array.isArray(candidates)) {
    throw new Error('candidates must be an array');
  }
  if (!controlActive) {
    return { state, decision: 'baseline', allowNext: true, reason: 'control-disabled' };
  }
  if (candidates.length > 0) {
    const next = { ...state, pendingRollback: false, completed: true, exhausted: false };
    return { state: next, decision: 'proceed', allowNext: true, reason: 'candidates-nonempty' };
  }
  if (state.rollbackCount >= state.maxRollbacks) {
    const next = { ...state, pendingRollback: false, exhausted: true };
    return { state: next, decision: 'halt', allowNext: false, reason: 'rollback-limit' };
  }
  const next = {
    ...state,
    n: state.n + state.deltaN,
    rollbackCount: state.rollbackCount + 1,
    pendingRollback: true,
    completed: false,
    exhausted: false
  };
  return { state: next, decision: 'rollback', allowNext: false, reason: 'candidates-empty' };
}

export function buildRollbackPrompt(n) {
  return `[med-orch-rollback] 自反思候选集为空。回退到信息收集阶段起点，使用检索广度 N=${n} 重新收集并完整重跑自反思；在候选集非空之前不要进入最终合成或交付。`;
}

export function resolveSessionIds(agent) {
  const ids = [];
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) ids.push(value);
  };
  if (typeof agent === 'string') {
    push(agent);
    return ids;
  }
  const session = agent?.session;
  if (typeof session === 'string') push(session);
  if (session && typeof session === 'object') {
    push(session.id);
    push(session.sessionId);
  }
  push(agent?.sessionId);
  push(agent?.id);
  return ids;
}

export function resolveSessionId(agent) {
  const ids = resolveSessionIds(agent);
  return ids.length > 0 ? ids[0] : null;
}

export function apply(ctx, config = {}) {
  const baseOptions = {
    initialN: config?.initialN,
    deltaN: config?.deltaN,
    maxRollbacks: config?.maxRollbacks
  };
  const runs = new Map();
  const agents = new Map();
  const hostAgents = new Map();
  const activeSessions = new Set();

  const pushUnique = (list, value) => {
    if (typeof value === 'string' && value.length > 0 && !list.includes(value)) list.push(value);
  };

  const forgetAgent = (sessionIds) => {
    const keys = [];
    for (const id of sessionIds) pushUnique(keys, id);
    for (const [key, candidate] of agents) {
      if (keys.includes(key)) {
        agents.delete(key);
        continue;
      }
      const candidateIds = resolveSessionIds(candidate);
      if (candidateIds.some((id) => keys.includes(id))) agents.delete(key);
    }
  };

  const rememberAgent = (sessionId, agent) => {
    if (!agent || typeof agent !== 'object') return;
    const keys = [];
    pushUnique(keys, sessionId);
    for (const id of resolveSessionIds(agent)) pushUnique(keys, id);
    if (keys.length === 0) return;
    const capable = typeof agent.followup === 'function';
    for (const key of keys) {
      const existing = agents.get(key);
      const existingCapable = typeof existing?.followup === 'function';
      if (!existing || capable || !existingCapable) agents.set(key, agent);
    }
  };

  const findAgent = (sessionIds) => {
    const ids = [];
    for (const id of sessionIds) pushUnique(ids, id);
    if (ids.length === 0) return null;
    for (const id of ids) {
      const direct = agents.get(id);
      if (direct && typeof direct.followup === 'function') return direct;
    }
    for (const [key, candidate] of agents) {
      if (!candidate || typeof candidate.followup !== 'function') continue;
      const candidateIds = resolveSessionIds(candidate);
      if (ids.some((id) => key === id || candidate.id === id || candidateIds.includes(id))) return candidate;
    }
    for (const id of ids) {
      const direct = agents.get(id);
      if (direct) return direct;
    }
    return null;
  };

  const findHostAgent = (sessionIds) => {
    const ids = [];
    for (const id of sessionIds) pushUnique(ids, id);
    for (const id of ids) {
      const direct = hostAgents.get(id);
      if (direct && typeof direct.followup === 'function') return direct;
    }
    for (const [key, candidate] of hostAgents) {
      if (!candidate || typeof candidate.followup !== 'function') continue;
      const candidateIds = resolveSessionIds(candidate);
      if (ids.some((id) => key === id || candidate.id === id || candidateIds.includes(id))) return candidate;
    }
    return null;
  };

  const scheduleFollowup = (run, sessionIds) => {
    if (!run || run.followupScheduled) return false;
    if (!run.state || !run.state.pendingRollback) return false;
    const ids = [];
    for (const id of sessionIds) pushUnique(ids, id);
    for (const id of run.aliases) pushUnique(ids, id);
    const agent = findHostAgent(ids) || (run.agent && typeof run.agent.followup === 'function' ? run.agent : findAgent(ids));
    if (!agent || typeof agent.followup !== 'function') return false;
    const n = run.state.n;
    run.followupScheduled = true;
    for (const id of run.aliases) runs.set(id, run);
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: buildRollbackPrompt(n) }]
      });
      return true;
    } catch {
      run.followupScheduled = false;
      for (const id of run.aliases) runs.set(id, run);
      return false;
    }
  };

  const findRun = (sessionIds) => {
    const ids = [];
    for (const id of sessionIds) pushUnique(ids, id);
    for (const id of ids) {
      const direct = runs.get(id);
      if (direct) return direct;
    }
    for (const candidate of runs.values()) {
      if (candidate.aliases.some((id) => ids.includes(id))) return candidate;
    }
    return null;
  };

  const startRun = (sessionId, options = {}) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId must be a non-empty string');
    }
    const existing = findRun([sessionId]);
    if (existing) {
      for (const id of existing.aliases) runs.delete(id);
    }
    const state = createRunState({
      initialN: Number.isFinite(options?.initialN) ? options.initialN : baseOptions.initialN,
      deltaN: Number.isFinite(options?.deltaN) ? options.deltaN : baseOptions.deltaN,
      maxRollbacks: Number.isFinite(options?.maxRollbacks) ? options.maxRollbacks : baseOptions.maxRollbacks
    });
    const run = { sessionId, aliases: [sessionId], state, agent: null };
    runs.set(sessionId, run);
    return { sessionId, state: { ...state } };
  };

  const recordSelfReflection = (sessionId, candidates, agent = null) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId must be a non-empty string');
    }
    if (!Array.isArray(candidates)) {
      throw new Error('candidates must be an array');
    }
    const aliases = [sessionId];
    if (agent) for (const id of resolveSessionIds(agent)) pushUnique(aliases, id);
    let run = findRun(aliases);
    if (!run) {
      run = { sessionId: aliases[0], aliases, state: createRunState(baseOptions), agent: null };
    } else {
      for (const id of aliases) pushUnique(run.aliases, id);
    }
    if (agent) {
      rememberAgent(sessionId, agent);
      if (typeof agent.followup === 'function') run.agent = agent;
    }
    const result = ori(run.state, candidates);
    run.state = result.state;
    if (result.decision === 'proceed') {
      for (const id of run.aliases) runs.delete(id);
      forgetAgent(run.aliases);
    } else {
      for (const id of run.aliases) runs.set(id, run);
      if (result.decision === 'halt') {
        forgetAgent(run.aliases);
        run.agent = null;
      }
    }
    return {
      sessionId,
      decision: result.decision,
      allowNext: result.allowNext,
      reason: result.reason,
      state: { ...result.state }
    };
  };

  const service = {
    startRun,
    recordSelfReflection,
    getRun: (sessionId) => {
      const run = findRun([sessionId]);
      return run ? { sessionId, state: { ...run.state } } : null;
    },
    clearRun: (sessionId) => {
      const run = findRun([sessionId]);
      if (run) {
        for (const id of run.aliases) runs.delete(id);
        forgetAgent(run.aliases);
      } else {
        runs.delete(sessionId);
        forgetAgent([sessionId]);
      }
    }
  };

  ctx.provide(SERVICE_NAME, service);
  ctx.effect(() => () => {
    runs.clear();
    agents.clear();
    hostAgents.clear();
    activeSessions.clear();
  });

  ctx.on('agent/created', (payload = {}) => {
    const agent = payload?.agent ?? (payload && typeof payload.followup === 'function' ? payload : null);
    if (!agent) return;
    const ids = resolveSessionIds(agent);
    if (ids.length === 0) return;
    if (typeof agent.followup === 'function') {
      for (const id of ids) hostAgents.set(id, agent);
    }
    rememberAgent(ids[0], agent);
    for (const id of ids) {
      const run = runs.get(id);
      if (!run) continue;
      for (const alias of ids) pushUnique(run.aliases, alias);
      if (typeof agent.followup === 'function') run.agent = agent;
      for (const alias of run.aliases) runs.set(alias, run);
      break;
    }
  }, { global: true });

  const extractEvent = (rawArgs) => {
    let event = null;
    for (const entry of rawArgs) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'turn/end' || entry.type === 'turn/start') { event = entry; break; }
      if (entry.event && (entry.event.type === 'turn/end' || entry.event.type === 'turn/start')) { event = entry.event; break; }
      if (entry.payload && (entry.payload.type === 'turn/end' || entry.payload.type === 'turn/start')) { event = entry.payload; break; }
      if (entry.data && typeof entry.data === 'object') {
        if (entry.data.type === 'turn/end' || entry.data.type === 'turn/start') { event = entry.data; break; }
        if (entry.data.event && (entry.data.event.type === 'turn/end' || entry.data.event.type === 'turn/start')) { event = entry.data.event; break; }
      }
    }
    return event;
  };

  const extractSessionIds = (rawArgs, event) => {
    const candidates = [];
    for (const entry of rawArgs) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        pushUnique(candidates, entry);
        continue;
      }
      if (typeof entry !== 'object') continue;
      if (entry === event) continue;
      for (const id of resolveSessionIds(entry.session)) pushUnique(candidates, id);
      for (const id of resolveSessionIds(entry.sessionId)) pushUnique(candidates, id);
      if (entry.data && typeof entry.data === 'object') {
        for (const id of resolveSessionIds(entry.data.session)) pushUnique(candidates, id);
        for (const id of resolveSessionIds(entry.data.sessionId)) pushUnique(candidates, id);
      }
      if (entry.event === event || entry.payload === event || entry.data === event) continue;
      for (const id of resolveSessionIds(entry)) pushUnique(candidates, id);
    }
    for (const id of resolveSessionIds(event.session)) pushUnique(candidates, id);
    for (const id of resolveSessionIds(event.sessionId)) pushUnique(candidates, id);
    for (const id of resolveSessionIds(event.agent)) pushUnique(candidates, id);
    if (event.data && typeof event.data === 'object') {
      for (const id of resolveSessionIds(event.data.session)) pushUnique(candidates, id);
      for (const id of resolveSessionIds(event.data.sessionId)) pushUnique(candidates, id);
      for (const id of resolveSessionIds(event.data.agent)) pushUnique(candidates, id);
    }
    return candidates;
  };

  ctx.on('session/event', (...rawArgs) => {
    const event = extractEvent(rawArgs);
    if (!event) return;
    const candidates = extractSessionIds(rawArgs, event);
    if (event.type === 'turn/start') {
      for (const id of candidates) activeSessions.add(id);
      return;
    }
    if (event.type !== 'turn/end') return;
    const run = findRun(candidates);
    if (!run) {
      for (const id of candidates) activeSessions.delete(id);
      return;
    }
    const sessionIds = [];
    for (const id of candidates) pushUnique(sessionIds, id);
    for (const id of run.aliases) pushUnique(sessionIds, id);
    if (run.state.pendingRollback) {
      if (!run.followupScheduled) scheduleFollowup(run, sessionIds);
      if (run.followupScheduled) {
        run.state = { ...run.state, pendingRollback: false };
        run.followupScheduled = false;
        for (const id of run.aliases) runs.set(id, run);
      }
    } else if (run.followupScheduled) {
      run.followupScheduled = false;
    }
    for (const id of sessionIds) activeSessions.delete(id);
    for (const id of run.aliases) activeSessions.delete(id);
  }, { global: true });

  ctx.tools.register({
    name: TOOL_NAME,
    description: '提交自反思后的候选集：空集则阻止后续进度并安排扩大 N 后回退重跑，非空集则放行。',
    parameters: {
      type: 'object',
      properties: {
        candidates: { type: 'array', items: {}, description: '自反思后仍成立的候选集' }
      },
      required: ['candidates']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      let payload = args;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          throw new Error('arguments must be a valid JSON object');
        }
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('candidates must be an array');
      }
      let candidates = payload.candidates;
      if (typeof candidates === 'string') {
        try {
          candidates = JSON.parse(candidates);
        } catch {
          candidates = null;
        }
      }
      if (!Array.isArray(candidates)) {
        throw new Error('candidates must be an array');
      }
      const agent = exec?.agent;
      const sessionAliases = [];
      for (const id of resolveSessionIds(agent)) pushUnique(sessionAliases, id);
      for (const id of resolveSessionIds(exec?.session)) pushUnique(sessionAliases, id);
      for (const id of resolveSessionIds(exec?.sessionId)) pushUnique(sessionAliases, id);
      const sessionId = sessionAliases.length > 0 ? sessionAliases[0] : null;
      if (!sessionId) {
        return { decision: 'rejected', allowNext: false, reason: 'no-session' };
      }
      const agentForRun = agent && typeof agent === 'object' ? agent : null;
      const result = recordSelfReflection(sessionId, candidates, agentForRun);
      if (result.decision === 'rollback') {
        const run = findRun([sessionId, ...sessionAliases]);
        if (run && !run.followupScheduled) {
          const ids = [];
          pushUnique(ids, sessionId);
          for (const id of sessionAliases) pushUnique(ids, id);
          for (const id of run.aliases) pushUnique(ids, id);
          if (ids.some((id) => activeSessions.has(id))) {
            scheduleFollowup(run, ids);
          }
        }
      }
      return result;
    }
  });
}
