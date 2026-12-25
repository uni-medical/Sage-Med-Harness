// LOCKED: false
export const name = 'terminal-branch';
export const inject = ['tools'];

const DEFAULT_SESSION = '__terminal_branch_default__';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

export function gateSubquestions(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('terminal-branch/invalid-input');
  }
  if (!Array.isArray(input.subquestions)) {
    throw new Error('terminal-branch/subquestions-must-be-array');
  }
  if (typeof input.active !== 'boolean') {
    throw new Error('terminal-branch/active-must-be-boolean');
  }
  const ids = [];
  const seen = new Set();
  for (const node of input.subquestions) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      throw new Error('terminal-branch/invalid-subquestion');
    }
    if (!isNonEmptyString(node.id)) {
      throw new Error('terminal-branch/subquestion-id-required');
    }
    if (seen.has(node.id)) {
      throw new Error('terminal-branch/duplicate-subquestion-id');
    }
    seen.add(node.id);
    ids.push(node.id);
  }
  if (input.candidateAnswers !== undefined && !Array.isArray(input.candidateAnswers)) {
    throw new Error('terminal-branch/candidate-answers-must-be-array');
  }
  if (Array.isArray(input.candidateAnswers)) {
    for (const answer of input.candidateAnswers) {
      if (typeof answer !== 'string') {
        throw new Error('terminal-branch/candidate-answer-must-be-string');
      }
    }
  }
  if (input.matchVerdicts !== undefined && (input.matchVerdicts === null || typeof input.matchVerdicts !== 'object' || Array.isArray(input.matchVerdicts))) {
    throw new Error('terminal-branch/match-verdicts-must-be-object');
  }
  const hasCandidates = Array.isArray(input.candidateAnswers) && input.candidateAnswers.length > 0;
  if (!input.active || !hasCandidates) {
    return { ok: true, terminal: [], pending: ids.slice() };
  }
  const verdicts = input.matchVerdicts ?? {};
  const missing = [];
  for (const id of ids) {
    if (typeof verdicts[id] !== 'boolean') missing.push(id);
  }
  if (missing.length > 0) {
    return { ok: false, reason: 'missing-match-verdict', missing, terminal: [], pending: [] };
  }
  const terminal = [];
  const pending = [];
  for (const id of ids) {
    if (verdicts[id] === true) terminal.push(id);
    else pending.push(id);
  }
  return { ok: true, terminal, pending };
}

export function selectExpandable(gate, requestedIds) {
  if (gate === null || typeof gate !== 'object' || Array.isArray(gate)) {
    throw new Error('terminal-branch/invalid-gate');
  }
  if (!Array.isArray(gate.terminal) || !Array.isArray(gate.pending)) {
    throw new Error('terminal-branch/invalid-gate-sets');
  }
  const terminal = new Set();
  for (const id of gate.terminal) {
    if (!isNonEmptyString(id)) throw new Error('terminal-branch/invalid-terminal-id');
    terminal.add(id);
  }
  const pending = new Set();
  for (const id of gate.pending) {
    if (!isNonEmptyString(id)) throw new Error('terminal-branch/invalid-pending-id');
    if (terminal.has(id)) throw new Error('terminal-branch/terminal-pending-overlap');
    pending.add(id);
  }
  let ids;
  if (requestedIds === undefined) {
    ids = Array.from(pending);
  } else {
    if (!Array.isArray(requestedIds)) throw new Error('terminal-branch/node-ids-must-be-array');
    const requested = new Set();
    ids = [];
    for (const id of requestedIds) {
      if (!isNonEmptyString(id)) throw new Error('terminal-branch/invalid-node-id');
      if (!requested.has(id)) {
        requested.add(id);
        ids.push(id);
      }
    }
  }
  const expandable = [];
  const blocked = [];
  for (const id of ids) {
    if (terminal.has(id)) blocked.push(id);
    else expandable.push(id);
  }
  return { expandable, blocked };
}

export function apply(ctx, config = {}) {
  const active = config?.active ?? true;
  if (typeof active !== 'boolean') {
    throw new Error('terminal-branch/active-must-be-boolean');
  }
  const maxSessions = Number.isInteger(config?.maxSessions) && config.maxSessions > 0 ? config.maxSessions : 256;
  const maxAutoTurns = Number.isInteger(config?.maxAutoTurns) && config.maxAutoTurns > 0 ? config.maxAutoTurns : 16;
  const states = new Map();
  const aliasStates = new Map();
  const agents = new Map();

  const bindAliases = (state, aliases) => {
    if (!state || !Array.isArray(aliases)) return;
    if (!state.aliases) state.aliases = new Set();
    for (const alias of aliases) {
      if (!isNonEmptyString(alias)) continue;
      state.aliases.add(alias);
      if (!aliasStates.has(alias)) aliasStates.set(alias, state);
    }
  };

  const trimStates = () => {
    while (states.size > maxSessions) {
      const first = states.keys().next();
      if (first.done) break;
      const state = states.get(first.value);
      states.delete(first.value);
      if (state && state.aliases) {
        for (const alias of state.aliases) {
          if (aliasStates.get(alias) === state) aliasStates.delete(alias);
        }
      }
    }
  };

  const aliasesForAgent = (agent) => {
    const found = [];
    const push = (value) => { if (isNonEmptyString(value) && !found.includes(value)) found.push(value); };
    if (!agent || typeof agent !== 'object') return found;
    push(agent.id);
    push(agent.sessionId);
    const session = agent.session;
    if (session && typeof session === 'object') {
      push(session.id);
      push(session.sessionId);
    } else if (typeof session === 'string') {
      push(session);
    }
    return found;
  };

  const expandAgentAliases = (aliases) => {
    const found = [];
    const push = (value) => { if (isNonEmptyString(value) && !found.includes(value)) found.push(value); };
    if (Array.isArray(aliases)) {
      for (const alias of aliases) push(alias);
    }
    for (const seed of found.slice()) {
      const agent = agents.get(seed);
      if (!agent) continue;
      for (const alias of aliasesForAgent(agent)) push(alias);
    }
    return found;
  };

  const sessionAliasesFor = (exec) => {
    const found = [];
    if (!exec || typeof exec !== 'object') return found;
    for (const alias of aliasesForAgent(exec.agent)) found.push(alias);
    if (isNonEmptyString(exec.sessionId)) found.push(exec.sessionId);
    const execSession = exec.session;
    if (execSession && typeof execSession === 'object') {
      if (isNonEmptyString(execSession.id)) found.push(execSession.id);
      if (isNonEmptyString(execSession.sessionId)) found.push(execSession.sessionId);
    } else if (isNonEmptyString(execSession)) {
      found.push(execSession);
    }
    return expandAgentAliases(found);
  };

  const eventAliasesFor = (session, event) => {
    const found = [];
    const pushIds = (value) => {
      if (value && typeof value === 'object') {
        if (isNonEmptyString(value.id)) found.push(value.id);
        if (isNonEmptyString(value.sessionId)) found.push(value.sessionId);
        if (isNonEmptyString(value.agentId)) found.push(value.agentId);
      } else if (isNonEmptyString(value)) {
        found.push(value);
      }
    };
    const pushHolder = (value) => {
      pushIds(value);
      if (value && typeof value === 'object') {
        if (value.session !== value) pushIds(value.session);
        if (value.agent !== value) pushIds(value.agent);
      }
    };
    pushHolder(session);
    if (event && typeof event === 'object') {
      pushHolder(event.session);
      pushHolder(event.agent);
      if (isNonEmptyString(event.sessionId)) found.push(event.sessionId);
      if (isNonEmptyString(event.agentId)) found.push(event.agentId);
      const data = event.data;
      if (data && typeof data === 'object') {
        pushHolder(data.session);
        pushHolder(data.agent);
        if (isNonEmptyString(data.sessionId)) found.push(data.sessionId);
        if (isNonEmptyString(data.agentId)) found.push(data.agentId);
      }
    }
    return expandAgentAliases(found);
  };

  const stateFor = (sessionId, create, aliases) => {
    let state;
    if (Array.isArray(aliases)) {
      for (const alias of aliases) {
        state = aliasStates.get(alias);
        if (state) break;
      }
    }
    if (!state) state = aliasStates.get(sessionId) || states.get(sessionId);
    if (!state && create) {
      state = {
        rawBatches: [],
        terminal: new Set(),
        pending: new Set(),
        sent: new Set(),
        aliases: new Set(),
        releasePending: true,
        autoTurns: 0
      };
      const key = isNonEmptyString(sessionId) ? sessionId : DEFAULT_SESSION;
      states.set(key, state);
      aliasStates.set(key, state);
      state.aliases.add(key);
      trimStates();
    }
    return state;
  };

  const rememberAgent = (agent, aliases) => {
    if (!agent || typeof agent !== 'object') return;
    const keys = [];
    if (Array.isArray(aliases)) {
      for (const alias of aliases) if (isNonEmptyString(alias)) keys.push(alias);
    }
    for (const alias of aliasesForAgent(agent)) {
      if (isNonEmptyString(alias) && !keys.includes(alias)) keys.push(alias);
    }
    for (const alias of keys) {
      const existing = agents.get(alias);
      const incomingHasFollowup = typeof agent.followup === 'function';
      const existingHasFollowup = existing && typeof existing.followup === 'function';
      if (!existing || incomingHasFollowup || !existingHasFollowup) {
        agents.set(alias, agent);
      }
      const state = aliasStates.get(alias);
      if (state) {
        bindAliases(state, keys);
        const current = state.agent;
        const currentHasFollowup = current && typeof current.followup === 'function';
        if (!current || incomingHasFollowup || !currentHasFollowup) state.agent = agent;
      }
    }
  };

  const findAgent = (aliases, sessionId) => {
    const candidates = [];
    const push = (value) => {
      if (value && typeof value === 'object' && !candidates.includes(value)) candidates.push(value);
    };
    for (const alias of aliases) push(agents.get(alias));
    if (isNonEmptyString(sessionId)) push(agents.get(sessionId));
    for (const value of agents.values()) {
      if (!value || typeof value !== 'object' || candidates.includes(value)) continue;
      for (const alias of aliasesForAgent(value)) {
        if (alias === sessionId || aliases.includes(alias)) {
          push(value);
          break;
        }
      }
    }
    for (const candidate of candidates) {
      if (typeof candidate.followup === 'function') return candidate;
    }
    if (candidates.length > 0) return candidates[0];
    const unique = [];
    for (const value of agents.values()) {
      if (value && typeof value === 'object' && !unique.includes(value)) unique.push(value);
    }
    if (unique.length === 1) return unique[0];
    return undefined;
  };

  const findState = (aliases, sessionId) => {
    for (const alias of aliases) {
      const found = aliasStates.get(alias);
      if (found) return found;
    }
    if (isNonEmptyString(sessionId)) {
      const found = aliasStates.get(sessionId) || states.get(sessionId);
      if (found) return found;
    }
    if (states.size === 1) {
      const first = states.values().next();
      if (!first.done) return first.value;
    }
    return undefined;
  };

  const finalize = (state) => {
    if (!state || state.rawBatches.length === 0) return;
    const batches = state.rawBatches;
    state.rawBatches = [];
    for (const batch of batches) {
      const gate = gateSubquestions({ ...batch, active });
      if (!gate.ok) continue;
      for (const id of gate.terminal) {
        state.terminal.add(id);
        state.pending.delete(id);
      }
      for (const id of gate.pending) {
        state.pending.add(id);
        state.terminal.delete(id);
      }
    }
  };

  const deliverPending = (state, agent, session) => {
    if (!state || !state.releasePending) return false;
    const unsent = [];
    for (const id of state.pending) {
      if (!state.sent.has(id)) unsent.push(id);
    }
    if (unsent.length === 0) return false;
    if (state.autoTurns >= maxAutoTurns) return false;
    const text = '[' + name + '] Continue inference for pending subquestions only: ' + unsent.join(', ');
    const rollback = () => {
      for (const id of unsent) state.sent.delete(id);
      state.releasePending = true;
      if (state.autoTurns > 0) state.autoTurns -= 1;
    };
    const message = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    };
    let delivered = false;
    let targetAgent = agent;
    if (!targetAgent || typeof targetAgent.followup !== 'function') {
      targetAgent = state.agent;
    }
    if (targetAgent && typeof targetAgent.followup === 'function') {
      try {
        const followResult = targetAgent.followup(message);
        state.autoTurns += 1;
        delivered = true;
        if (followResult && typeof followResult.catch === 'function') followResult.catch(rollback);
      } catch (_) {
        delivered = false;
      }
    }
    if (!delivered) {
      let targetSession;
      const agentSession = targetAgent && targetAgent.session;
      if (agentSession && typeof agentSession === 'object' && typeof agentSession.append === 'function') {
        targetSession = agentSession;
      } else if (session && typeof session === 'object' && typeof session.append === 'function') {
        targetSession = session;
      }
      if (targetSession) {
        const payloads = [message, { message }, { message, content: message.content }, { content: message.content }];
        for (const payload of payloads) {
          if (delivered) break;
          try {
            const appendResult = targetSession.append('user/message', payload, { surfaceOp: 'append' });
            state.autoTurns += 1;
            delivered = true;
            if (appendResult && typeof appendResult.catch === 'function') appendResult.catch(rollback);
          } catch (_) {
            delivered = false;
          }
        }
      }
    }
    if (delivered) {
      for (const id of unsent) state.sent.add(id);
      state.releasePending = false;
    }
    return delivered;
  };

  ctx.tools.register({
    name: 'terminalBranch_record',
    description: 'Record D-Agent subquestions and existing match verdicts for terminal/pending gating.',
    parameters: {
      type: 'object',
      properties: {
        subquestions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' }
            },
            required: ['id']
          }
        },
        candidateAnswers: {
          type: 'array',
          items: { type: 'string' }
        },
        matchVerdicts: {
          type: 'object',
          additionalProperties: { type: 'boolean' }
        }
      },
      required: ['subquestions']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const gateCheck = gateSubquestions({
        subquestions: args?.subquestions,
        candidateAnswers: args?.candidateAnswers,
        matchVerdicts: args?.matchVerdicts,
        active
      });
      if (!gateCheck.ok) {
        return { ok: false, reason: gateCheck.reason, missing: gateCheck.missing };
      }
      const aliases = sessionAliasesFor(exec);
      const sessionId = aliases.length > 0 ? aliases[0] : DEFAULT_SESSION;
      const state = stateFor(sessionId, true, aliases);
      bindAliases(state, aliases);
      rememberAgent(exec?.agent, aliases);
      const subquestions = args.subquestions.map((node) => ({ id: node.id }));
      const candidateAnswers = Array.isArray(args.candidateAnswers) ? args.candidateAnswers.slice() : [];
      const matchVerdicts = args.matchVerdicts ? { ...args.matchVerdicts } : {};
      state.rawBatches.push({ subquestions, candidateAnswers, matchVerdicts });
      state.releasePending = true;
      return { ok: true, queued: true, count: subquestions.length };
    }
  });

  ctx.tools.register({
    name: 'terminalBranch_expand',
    description: 'Return only pending subquestions for expansion; terminal goals are blocked.',
    parameters: {
      type: 'object',
      properties: {
        nodeIds: {
          type: 'array',
          items: { type: 'string' }
        }
      }
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const aliases = sessionAliasesFor(exec);
      const sessionId = aliases.length > 0 ? aliases[0] : DEFAULT_SESSION;
      const state = stateFor(sessionId, false, aliases);
      if (state) {
        bindAliases(state, aliases);
        finalize(state);
      }
      rememberAgent(exec?.agent, aliases);
      const terminal = state ? Array.from(state.terminal) : [];
      const pending = state ? Array.from(state.pending) : [];
      const selected = selectExpandable({ terminal, pending }, args?.nodeIds);
      if (state && (exec?.agent || state.agent)) {
        deliverPending(state, exec?.agent, exec?.session);
      }
      return {
        ok: true,
        expandable: selected.expandable,
        blocked: selected.blocked,
        terminal,
        pending
      };
    }
  });

  ctx.on('agent/created', (payload) => {
    const agent = payload && typeof payload === 'object' && payload.agent ? payload.agent : payload;
    if (!agent || typeof agent !== 'object') return;
    rememberAgent(agent, aliasesForAgent(agent));
  }, { global: true });

  ctx.on('session/event', (first, second) => {
    let session = first;
    let event = second;
    if (!second && first && typeof first === 'object' && first.event && typeof first.event === 'object') {
      session = first.session ?? first.event.session ?? first.event.sessionId ?? first.sessionId;
      event = first.event;
    }
    const firstIsTurnEnd = first && typeof first === 'object' && first.type === 'turn/end';
    const secondIsTurnEnd = second && typeof second === 'object' && second.type === 'turn/end';
    if (firstIsTurnEnd && !secondIsTurnEnd) {
      event = first;
      session = second;
      if (session === undefined || session === null) session = first.session ?? first.sessionId;
    }
    const eventType = event && typeof event === 'object' ? event.type : event;
    if (eventType !== 'turn/end') return;
    const aliases = eventAliasesFor(session, event);
    let sessionId = typeof session === 'string'
      ? session
      : (session && typeof session === 'object' ? (session.id ?? session.sessionId) : undefined);
    if (!isNonEmptyString(sessionId)) {
      for (const alias of aliases) {
        if (isNonEmptyString(alias)) {
          sessionId = alias;
          break;
        }
      }
    }
    let agent = findAgent(aliases, sessionId);
    if (agent) {
      for (const alias of aliasesForAgent(agent)) {
        if (isNonEmptyString(alias) && !aliases.includes(alias)) aliases.push(alias);
      }
    }
    const state = findState(aliases, sessionId);
    if (!state) return;
    bindAliases(state, aliases);
    if (!agent && state.agent) agent = state.agent;
    finalize(state);
    let targetSession = session;
    if ((!targetSession || typeof targetSession !== 'object' || typeof targetSession.append !== 'function') &&
        event && event.session && typeof event.session === 'object') {
      targetSession = event.session;
    }
    deliverPending(state, agent, targetSession);
  }, { global: true });

  ctx.effect(() => {
    return () => {
      states.clear();
      aliasStates.clear();
      agents.clear();
    };
  });
}
