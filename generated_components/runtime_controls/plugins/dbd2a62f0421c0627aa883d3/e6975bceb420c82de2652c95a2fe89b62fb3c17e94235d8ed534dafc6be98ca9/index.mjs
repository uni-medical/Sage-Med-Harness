// LOCKED: false
export const name = 'med-independent-debate';
export const inject = ['tools', 'agents'];
const ROLES = ['Positive', 'Negative', 'Judge'];
const ROLE_TURN_WAIT_MS = 500;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeDispose(fn) {
  if (typeof fn !== 'function') return;
  try {
    const out = fn();
    if (out && typeof out.then === 'function') out.catch(() => {});
  } catch {}
}

function deriveRoleAgentOptions(agent) {
  if (!agent || typeof agent !== 'object') return null;
  try {
    const raw = agent.options;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const copy = { ...raw };
      if (Object.keys(copy).length > 0) {
        if (copy.model === undefined || copy.model === null) {
          const model = agent.model;
          if (model !== undefined && model !== null) copy.model = model;
        }
        return copy;
      }
    }
    const model = agent.model;
    if (model !== undefined && model !== null) return { model };
  } catch {}
  return null;
}

export function evaluateIndependentResults(results) {
  if (!Array.isArray(results) || results.length < 2) throw new Error('independentResults must contain at least two results');
  const normalized = results.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('independentResults[' + index + '] must be an object');
    if (!isNonEmptyString(item.source)) throw new Error('independentResults[' + index + '].source must be a non-empty string');
    if (!isNonEmptyString(item.decision)) throw new Error('independentResults[' + index + '].decision must be a non-empty string');
    return { ...item, source: item.source.trim(), decision: item.decision.trim() };
  });
  const labels = [];
  for (const item of normalized) {
    if (!labels.includes(item.decision)) labels.push(item.decision);
  }
  return {
    hasConsensus: labels.length === 1,
    decision: labels.length === 1 ? labels[0] : null,
    labels,
    independentResults: normalized
  };
}

export function resolveDebateBranch(debateEnabled, results) {
  if (typeof debateEnabled !== 'boolean') throw new Error('debateEnabled must be a boolean');
  const summary = evaluateIndependentResults(results);
  if (!debateEnabled || summary.hasConsensus) {
    return {
      branch: 'aggregated',
      debateEnabled,
      hasConsensus: summary.hasConsensus,
      decision: summary.decision,
      independentResults: summary.independentResults,
      debateRounds: []
    };
  }
  return {
    branch: 'debate',
    debateEnabled: true,
    hasConsensus: false,
    labels: summary.labels,
    independentResults: summary.independentResults,
    debateRounds: []
  };
}

export function createDebateState(input) {
  const source = input || {};
  if (!isNonEmptyString(source.sessionId)) throw new Error('sessionId must be a non-empty string');
  if (!isNonEmptyString(source.caseId)) throw new Error('caseId must be a non-empty string');
  if (!isNonEmptyString(source.branchId)) throw new Error('branchId must be a non-empty string');
  const summary = evaluateIndependentResults(source.independentResults);
  if (summary.hasConsensus) throw new Error('debate state requires non-consensus results');
  return {
    branchId: source.branchId,
    sessionId: source.sessionId,
    caseId: source.caseId,
    independentResults: summary.independentResults,
    status: 'pending:Positive',
    pendingRole: 'Positive',
    round: 1,
    history: [],
    roleTurnEnds: []
  };
}

export function submitDebateReport(state, report) {
  if (!state || typeof state !== 'object') throw new Error('state must be an object');
  if (!report || typeof report !== 'object') throw new Error('report must be an object');
  if (state.status === 'concluded') return { accepted: false, reason: 'debate-concluded', state };
  if (!ROLES.includes(report.role)) throw new Error('role must be Positive, Negative, or Judge');
  if (report.role !== state.pendingRole) return { accepted: false, reason: 'pending:' + state.pendingRole, state };
  if (!isNonEmptyString(report.argument)) throw new Error('argument must be a non-empty string');
  const next = { ...state, history: state.history.slice(), roleTurnEnds: state.roleTurnEnds.slice() };
  const record = { round: state.round, role: report.role, argument: report.argument };
  if (report.role === 'Positive') {
    next.history.push(record);
    next.status = 'pending:Negative';
    next.pendingRole = 'Negative';
    return { accepted: true, state: next, nextRole: 'Negative', round: state.round };
  }
  if (report.role === 'Negative') {
    next.history.push(record);
    next.status = 'pending:Judge';
    next.pendingRole = 'Judge';
    return { accepted: true, state: next, nextRole: 'Judge', round: state.round };
  }
  if (typeof report.conclude !== 'boolean') throw new Error('Judge report conclude must be a boolean');
  record.conclude = report.conclude;
  if (report.conclude) {
    if (!isNonEmptyString(report.finalDecision)) throw new Error('finalDecision must be a non-empty string when Judge concludes');
    if (!isNonEmptyString(report.reasons)) throw new Error('reasons must be a non-empty string when Judge concludes');
    record.finalDecision = report.finalDecision;
    record.reasons = report.reasons;
    next.history.push(record);
    next.status = 'concluded';
    next.pendingRole = null;
    return { accepted: true, state: next, nextRole: null, round: state.round, finalDecision: report.finalDecision, reasons: report.reasons };
  }
  next.history.push(record);
  next.round = state.round + 1;
  next.status = 'pending:Positive';
  next.pendingRole = 'Positive';
  return { accepted: true, state: next, nextRole: 'Positive', round: state.round };
}

export function buildRolePrompt(state, role, round) {
  if (!state || typeof state !== 'object') throw new Error('state must be an object');
  if (!ROLES.includes(role)) throw new Error('role must be Positive, Negative, or Judge');
  if (typeof round !== 'number' || round < 1 || round % 1 !== 0) throw new Error('round must be a positive integer');
  let rule = '';
  if (role === 'Positive') {
    rule = 'You are the Positive Debate Agent supporting a mood disorder diagnosis. You speak first in every round. Produce your argument, then call tool medIndependentDebate with action report, branchId, role Positive, and argument.';
  } else if (role === 'Negative') {
    rule = 'You are the Negative Debate Agent opposing a mood disorder diagnosis. You speak after Positive in every round. Produce your argument, then call tool medIndependentDebate with action report, branchId, role Negative, and argument.';
  } else {
    rule = 'You are the Judge. After Positive and Negative speak in this round, evaluate their arguments and decide whether to conclude. Call tool medIndependentDebate with action report, branchId, role Judge, argument, and conclude as true or false. If conclude is true, include finalDecision and reasons; if false, do not conclude.';
  }
  const common = 'Both debate agents and the Judge may use all independent results and the full debate history. Do not assume a fixed number of rounds; only the Judge decides termination.';
  const context = {
    branchId: state.branchId,
    caseId: state.caseId,
    round,
    role,
    independentResults: state.independentResults,
    history: state.history
  };
  return rule + ' ' + common + ' Context: ' + JSON.stringify(context);
}

export function apply(ctx, config = {}) {
  const debateEnabled = config?.debateEnabled ?? true;
  if (typeof debateEnabled !== 'boolean') throw new Error('config.debateEnabled must be a boolean');
  const casesBySession = new Map();
  const branchByToken = new Map();
  const roleBySessionId = new Map();
  const allEntries = new Set();

  function snapshot(entry) {
    const state = entry.state;
    const roles = {};
    for (const role of ROLES) {
      const rec = entry.agents[role];
      if (rec) roles[role] = { agentId: rec.agent.id ?? null, sessionId: rec.sessionId };
    }
    return {
      branchId: state.branchId,
      sessionId: state.sessionId,
      caseId: state.caseId,
      status: state.status,
      round: state.round,
      pendingRole: state.pendingRole,
      history: state.history,
      roleTurnEnds: state.roleTurnEnds,
      independentResults: state.independentResults,
      roles
    };
  }

  function settleRoleWaiters(rec) {
    if (!rec || !rec.waiters || rec.waiters.size === 0) return;
    for (const waiter of [...rec.waiters]) waiter.settle();
  }

  function disposeEntry(entry) {
    if (!entry) return;
    for (const role of ROLES) {
      const rec = entry.agents[role];
      if (!rec) continue;
      settleRoleWaiters(rec);
      entry.agents[role] = null;
      if (roleBySessionId.get(rec.sessionId)?.entry === entry) roleBySessionId.delete(rec.sessionId);
      const agentId = rec.agent?.id;
      if (agentId && roleBySessionId.get(agentId)?.entry === entry) roleBySessionId.delete(agentId);
      const agentSessionId = rec.agent?.session?.id;
      if (agentSessionId && roleBySessionId.get(agentSessionId)?.entry === entry) roleBySessionId.delete(agentSessionId);
      safeDispose(rec.dispose);
    }
    const sessionCases = casesBySession.get(entry.state.sessionId);
    if (sessionCases && sessionCases.get(entry.state.caseId) === entry) {
      sessionCases.delete(entry.state.caseId);
      if (sessionCases.size === 0) casesBySession.delete(entry.state.sessionId);
    }
    if (branchByToken.get(entry.state.branchId) === entry) branchByToken.delete(entry.state.branchId);
    allEntries.delete(entry);
  }

  async function ensureRoleAgent(entry, role, agentOptions) {
    let rec = entry.agents[role];
    if (rec) {
      if (!rec.waiters) rec.waiters = new Set();
      return rec;
    }
    const roleSessionId = globalThis.crypto.randomUUID();
    const createOptions = { sessionId: roleSessionId };
    if (agentOptions && typeof agentOptions === 'object') {
      createOptions.agentOptions = { ...agentOptions };
    }
    const created = await ctx.agents.create(createOptions);
    const agent = created?.agent;
    const dispose = created?.dispose;
    if (!agent || typeof agent.followup !== 'function') {
      safeDispose(dispose);
      throw new Error('ctx.agents.create did not return a usable agent for ' + role);
    }
    rec = { agent, dispose, sessionId: roleSessionId, waiters: new Set() };
    entry.agents[role] = rec;
    const record = { entry, role };
    roleBySessionId.set(roleSessionId, record);
    if (agent.id) roleBySessionId.set(agent.id, record);
    if (agent.session?.id) roleBySessionId.set(agent.session.id, record);
    return rec;
  }

  function registerTurnWaiter(rec, timeoutMs) {
    if (!rec.waiters) rec.waiters = new Set();
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const waiter = {
        settle() {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          rec.waiters.delete(waiter);
          resolve();
        }
      };
      rec.waiters.add(waiter);
      timer = setTimeout(() => waiter.settle(), timeoutMs);
    });
  }

  async function scheduleRole(entry, state, role, round, waitForTurn, agentOptions) {
    const rec = await ensureRoleAgent(entry, role, agentOptions);
    const prompt = buildRolePrompt(state, role, round);
    let turnPromise = null;
    if (waitForTurn) turnPromise = registerTurnWaiter(rec, ROLE_TURN_WAIT_MS);
    rec.agent.followup({
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }]
    });
    if (waitForTurn) {
      await rec.agent.whenIdle();
      if (turnPromise) await turnPromise;
    }
    return { role, round, agentId: rec.agent.id ?? null, roleSessionId: rec.sessionId };
  }

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sid = session?.id;
    if (!sid) return;
    const record = roleBySessionId.get(sid);
    if (!record) return;
    const entry = record.entry;
    if (!entry || !entry.state) return;
    const rec = entry.agents[record.role];
    if (rec) settleRoleWaiters(rec);
    if (entry.state.pendingRole === record.role) {
      entry.state.roleTurnEnds.push({ role: record.role, round: entry.state.round });
    }
  }, { global: true });

  async function handleTool(args, exec) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const action = args.action;
    if (action === 'evaluate') {
      const caseId = isNonEmptyString(args.caseId) ? args.caseId.trim() : null;
      if (!caseId) throw new Error('caseId must be a non-empty string for evaluate');
      const sessionId = exec?.agent?.session?.id ?? exec?.agent?.id ?? (isNonEmptyString(args.sessionId) ? args.sessionId.trim() : '__local__');
      const routed = resolveDebateBranch(debateEnabled, args.independentResults);
      if (routed.branch === 'aggregated') {
        return {
          action: 'evaluate',
          accepted: true,
          branch: 'aggregated',
          debateEnabled: routed.debateEnabled,
          branchId: null,
          caseId,
          sessionId,
          hasConsensus: routed.hasConsensus,
          decision: routed.decision,
          independentResults: routed.independentResults,
          debateRounds: routed.debateRounds
        };
      }
      const existingCases = casesBySession.get(sessionId);
      if (existingCases && existingCases.has(caseId)) {
        const existing = existingCases.get(caseId);
        return {
          action: 'evaluate',
          accepted: false,
          reason: 'case-has-active-debate',
          branchId: existing.state.branchId,
          caseId,
          sessionId,
          status: existing.state.status,
          round: existing.state.round,
          pendingRole: existing.state.pendingRole
        };
      }
      const branchId = globalThis.crypto.randomUUID();
      const state = createDebateState({ sessionId, caseId, branchId, independentResults: args.independentResults });
      const roleAgentOptions = deriveRoleAgentOptions(exec?.agent);
      const entry = { state, agents: { Positive: null, Negative: null, Judge: null }, agentOptions: roleAgentOptions };
      let sessionCases = casesBySession.get(sessionId);
      if (!sessionCases) {
        sessionCases = new Map();
        casesBySession.set(sessionId, sessionCases);
      }
      sessionCases.set(caseId, entry);
      branchByToken.set(branchId, entry);
      allEntries.add(entry);
      try {
        const scheduled = await scheduleRole(entry, state, 'Positive', 1, true, roleAgentOptions);
        return {
          action: 'evaluate',
          accepted: true,
          branch: 'debate',
          debateEnabled: true,
          branchId,
          caseId,
          sessionId,
          hasConsensus: false,
          labels: routed.labels,
          independentResults: routed.independentResults,
          round: 1,
          status: state.status,
          pendingRole: state.pendingRole,
          scheduledRole: 'Positive',
          scheduledRound: 1,
          agentId: scheduled.agentId,
          roleSessionId: scheduled.roleSessionId
        };
      } catch (err) {
        disposeEntry(entry);
        throw err;
      }
    }
    if (action === 'report') {
      if (!isNonEmptyString(args.branchId)) throw new Error('branchId must be a non-empty string for report');
      const branchId = args.branchId.trim();
      const entry = branchByToken.get(branchId);
      if (!entry) return { action: 'report', accepted: false, reason: 'branch-not-found', branchId };
      const role = args.role;
      if (!ROLES.includes(role)) throw new Error('role must be Positive, Negative, or Judge');
      if (exec?.agent) {
        const rec = entry.agents[role];
        if (rec && rec.agent?.id && exec.agent.id && rec.agent.id !== exec.agent.id) {
          return { action: 'report', accepted: false, reason: 'wrong-role-agent', branchId, pendingRole: entry.state.pendingRole };
        }
      }
      const transition = submitDebateReport(entry.state, {
        role,
        argument: args.argument,
        conclude: args.conclude,
        finalDecision: args.finalDecision,
        reasons: args.reasons
      });
      if (!transition.accepted) {
        return {
          action: 'report',
          accepted: false,
          reason: transition.reason,
          branchId,
          round: entry.state.round,
          pendingRole: entry.state.pendingRole,
          status: entry.state.status
        };
      }
      if (!transition.nextRole) {
        entry.state = transition.state;
        const final = {
          action: 'report',
          accepted: true,
          branchId,
          completedRound: transition.round,
          role: 'Judge',
          status: 'concluded',
          pendingRole: null,
          concluded: true,
          finalDecision: transition.finalDecision,
          reasons: transition.reasons,
          nextRole: null,
          scheduledRole: null
        };
        disposeEntry(entry);
        return final;
      }
      const nextRole = transition.nextRole;
      const nextRound = transition.state.round;
      entry.state = transition.state;
      const scheduled = await scheduleRole(entry, transition.state, nextRole, nextRound, false, entry.agentOptions ?? null);
      return {
        action: 'report',
        accepted: true,
        branchId,
        completedRound: transition.round,
        round: transition.state.round,
        role,
        status: transition.state.status,
        pendingRole: transition.state.pendingRole,
        nextRole,
        scheduledRole: nextRole,
        scheduledRound: nextRound,
        agentId: scheduled.agentId,
        roleSessionId: scheduled.roleSessionId
      };
    }
    if (action === 'status') {
      if (!isNonEmptyString(args.branchId)) throw new Error('branchId must be a non-empty string for status');
      const branchId = args.branchId.trim();
      const entry = branchByToken.get(branchId);
      if (!entry) return { action: 'status', accepted: false, reason: 'branch-not-found', branchId };
      return { action: 'status', accepted: true, ...snapshot(entry) };
    }
    if (action === 'cancel') {
      if (!isNonEmptyString(args.branchId)) throw new Error('branchId must be a non-empty string for cancel');
      const branchId = args.branchId.trim();
      const entry = branchByToken.get(branchId);
      if (!entry) return { action: 'cancel', accepted: false, reason: 'branch-not-found', branchId };
      disposeEntry(entry);
      return { action: 'cancel', accepted: true, branchId, canceled: true };
    }
    throw new Error('unsupported action');
  }

  ctx.provide('medIndependentDebateService', {
    isEnabled: () => debateEnabled,
    getState: (branchId) => {
      if (!isNonEmptyString(branchId)) return null;
      const entry = branchByToken.get(branchId.trim());
      return entry ? snapshot(entry) : null;
    },
    listSessionCases: (sessionId) => {
      const sessionCases = casesBySession.get(sessionId);
      if (!sessionCases) return [];
      return [...sessionCases.values()].map((entry) => ({
        caseId: entry.state.caseId,
        branchId: entry.state.branchId,
        status: entry.state.status,
        round: entry.state.round,
        pendingRole: entry.state.pendingRole
      }));
    }
  });

  ctx.tools.register({
    name: 'medIndependentDebate',
    description: '提交同一合成病例的多个独立判定结果，并在启用且未达成共识时编排 Positive、Negative 与 Judge 的逐轮辩论及裁决终止；共识或停用时直接汇总。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['evaluate', 'report', 'status', 'cancel'] },
        sessionId: { type: 'string' },
        caseId: { type: 'string' },
        independentResults: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string' },
              decision: { type: 'string' },
              reasons: { type: 'string' }
            },
            required: ['source', 'decision']
          }
        },
        branchId: { type: 'string' },
        role: { type: 'string', enum: ROLES.slice() },
        argument: { type: 'string' },
        conclude: { type: 'boolean' },
        finalDecision: { type: 'string' },
        reasons: { type: 'string' }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => handleTool(args, exec)
  });

  ctx.effect(() => () => {
    for (const entry of [...allEntries]) disposeEntry(entry);
  });
}
