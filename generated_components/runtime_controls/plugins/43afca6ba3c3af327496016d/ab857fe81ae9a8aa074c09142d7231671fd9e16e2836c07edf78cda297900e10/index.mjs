// LOCKED: false
export const name = 'tester-failure-iteration-loop';
export const inject = ['tools'];
const NL = String.fromCharCode(10);
const reportToolName = 'testerFailureIterationReport';
const reassignToolName = 'testerFailureIterationReassign';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isPositiveIterationCount(value) {
  return Number.isInteger(value) && value >= 1;
}

export function parseIterationConfig(raw) {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'config is required' };
  }
  let value = raw;
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) {
      return { ok: false, reason: 'config JSON string is empty' };
    }
    try {
      value = JSON.parse(raw);
    } catch (error) {
      return { ok: false, reason: 'config JSON string could not be parsed' };
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'config must be a JSON object' };
  }
  return { ok: true, value };
}

function parseAgentOutputs(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw === 'string') {
    try {
      return { ok: true, value: JSON.parse(raw) };
    } catch (error) {
      return { ok: false, reason: 'agentOutputs JSON string could not be parsed' };
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, value: raw };
  }
  return { ok: false, reason: 'agentOutputs must be a JSON object or JSON string' };
}

export function deciderIteration(input) {
  const data = input ?? {};
  const phase = data.phase ?? 'idle';
  const iteration = data.iteration;
  const maxIterations = data.maxIterations;
  const iterate = data.iterate;
  const valid = data.valid;
  const hasFailureReport = data.hasFailureReport;
  if (!Number.isInteger(iteration) || iteration < 0 || !isPositiveIterationCount(maxIterations) || typeof iterate !== 'boolean' || typeof valid !== 'boolean') {
    return { action: 'invalid-input', nextIteration: Number.isInteger(iteration) && iteration >= 0 ? iteration : 0, dispatchProjectManager: false, reason: 'invalid iteration decision input' };
  }
  if (phase === 'stopped') {
    return { action: 'stopped', nextIteration: iteration, dispatchProjectManager: false, reason: 'loop already stopped' };
  }
  if (phase === 'awaiting-pm' || phase === 'awaiting-revision') {
    return { action: 'ignored', nextIteration: iteration, dispatchProjectManager: false, reason: 'loop is not awaiting a Tester validation report' };
  }
  if (phase !== 'idle' && phase !== 'awaiting-tester') {
    return { action: 'invalid-input', nextIteration: iteration, dispatchProjectManager: false, reason: 'unknown loop phase' };
  }
  if (valid) {
    return { action: 'stop-valid', nextIteration: iteration, dispatchProjectManager: false, reason: 'valid and feasible solution' };
  }
  if (!iterate) {
    return { action: 'disabled', nextIteration: iteration, dispatchProjectManager: false, reason: 'iteration correction disabled' };
  }
  if (iteration >= maxIterations) {
    return { action: 'stop-max', nextIteration: iteration, dispatchProjectManager: false, reason: 'maximum iterations reached' };
  }
  if (hasFailureReport !== true) {
    return { action: 'invalid-input', nextIteration: iteration, dispatchProjectManager: false, reason: 'a failure report or problem entry is required to start an iteration' };
  }
  return { action: 'iterate', nextIteration: iteration + 1, dispatchProjectManager: true, reason: null };
}

export function advanсeRevisionAfterTurnEnd(input) {
  const data = input ?? {};
  const pending = Array.isArray(data.pending) ? data.pending.slice() : [];
  const sessionId = data.sessionId;
  if (data.phase !== 'awaiting-revision' || typeof sessionId !== 'string' || !pending.includes(sessionId)) {
    return { removed: false, nextPending: pending, triggerTester: false };
  }
  const nextPending = pending.filter((id) => id !== sessionId);
  return { removed: true, nextPending, triggerTester: nextPending.length === 0 };
}

function safeStringify(value) {
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    return String(value);
  }
}

function formatFailureDetails(state) {
  const parts = [];
  if (isNonEmptyString(state.lastFailureReport)) {
    parts.push('Error report:' + NL + state.lastFailureReport);
  }
  if (Array.isArray(state.lastProblems) && state.lastProblems.length > 0) {
    parts.push('Reported problems:' + NL + '- ' + state.lastProblems.join(NL + '- '));
  }
  if (state.lastAgentOutputs !== null && state.lastAgentOutputs !== undefined) {
    parts.push('Latest agent outputs:' + NL + safeStringify(state.lastAgentOutputs));
  }
  return parts.join(NL + NL);
}

function buildProjectManagerPrompt(loopId, iteration, maxIterations, workerSessionIds, details) {
  const candidates = Array.isArray(workerSessionIds) && workerSessionIds.length > 0 ? workerSessionIds.join(', ') : '(none configured)';
  return `[tester-failure-iteration-loop] Tester validation failed. This starts iteration ${iteration} of at most ${maxIterations}. Review the error report, diagnose the cause, and reassign the correction task to the relevant agent or agents by calling tool ${reassignToolName} with loopId ${JSON.stringify(loopId)} and one or more candidate session ids from: ${candidates}.${NL}${NL}${details}`;
}

function buildRevisionPrompt(iteration, maxIterations, task, details) {
  return `[tester-failure-iteration-loop] You have been assigned a correction task in iteration ${iteration} of at most ${maxIterations}. Revise your output according to the assigned task and the Tester error report. The Tester will re-verify after your turn ends.${NL}${NL}Assigned task:${NL}${task}${NL}${NL}${details}`;
}

function buildTesterPrompt(loopId, iteration, maxIterations, details) {
  return `[tester-failure-iteration-loop] The revised outputs are ready for re-verification in iteration ${iteration} of at most ${maxIterations}. Evaluate the constraints and performance criteria again, then report the result by calling tool ${reportToolName} with loopId ${JSON.stringify(loopId)}. Set valid to true when the solution is valid and feasible; otherwise set valid to false and include the error report.${NL}${NL}${details}`;
}

function dispatchFollowup(agent, text) {
  const id = globalThis.crypto.randomUUID();
  agent.followup({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  return id;
}

export function apply(ctx, config = {}) {
  const pluginConfig = config ?? {};
  const controllers = new Map();
  const pmToLoop = new Map();
  const agentRegistry = new Map();

  const agentIdOf = (agent) => {
    if (!agent) {
      return null;
    }
    if (isNonEmptyString(agent?.session?.id)) {
      return agent.session.id;
    }
    if (isNonEmptyString(agent?.id)) {
      return agent.id;
    }
    return null;
  };

  const getAgent = (sessionId) => {
    if (!isNonEmptyString(sessionId)) {
      return null;
    }
    return agentRegistry.get(sessionId) ?? null;
  };

  const makeResult = (loopId, action, extra = {}) => {
    return { loopId, action, iteration: 0, followups: [], ...extra };
  };

  const handleReport = (args, exec) => {
    const execAgent = exec?.agent;
    const callerId = agentIdOf(execAgent);
    if (execAgent && isNonEmptyString(callerId)) {
      agentRegistry.set(callerId, execAgent);
    }
    const loopId = isNonEmptyString(args.loopId) ? args.loopId : (isNonEmptyString(callerId) ? callerId : 'default');
    let state = controllers.get(loopId);
    let cfg = null;
    if (args.config !== undefined) {
      const parsed = parseIterationConfig(args.config);
      if (!parsed.ok) {
        return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: parsed.reason, missing: ['config'] });
      }
      cfg = parsed.value;
      if (cfg.maxIterations !== undefined && !isPositiveIterationCount(cfg.maxIterations)) {
        return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: 'config.maxIterations must be a positive integer', missing: ['config.maxIterations'] });
      }
      if (cfg.iterate !== undefined && typeof cfg.iterate !== 'boolean') {
        return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: 'config.iterate must be a boolean' });
      }
      if (cfg.projectManagerSessionId !== undefined && !isNonEmptyString(cfg.projectManagerSessionId)) {
        return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: 'config.projectManagerSessionId must be a non-empty string' });
      }
      if (cfg.testerSessionId !== undefined && !isNonEmptyString(cfg.testerSessionId)) {
        return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: 'config.testerSessionId must be a non-empty string' });
      }
      if (cfg.workerSessionIds !== undefined) {
        if (!Array.isArray(cfg.workerSessionIds) || cfg.workerSessionIds.some((id) => !isNonEmptyString(id))) {
          return makeResult(loopId, 'invalid-config', { iteration: state?.iteration ?? 0, reason: 'config.workerSessionIds must be an array of non-empty strings' });
        }
      }
      if (state && state.maxIterations !== null && cfg.maxIterations !== undefined && cfg.maxIterations !== state.maxIterations) {
        return makeResult(loopId, 'invalid-config', { iteration: state.iteration, reason: 'config.maxIterations cannot change after the loop starts' });
      }
    }
    if (!state) {
      if (!cfg || cfg.maxIterations === undefined) {
        return makeResult(loopId, 'missing-config', { iteration: 0, missing: ['config.maxIterations'] });
      }
      const defaultIterate = typeof pluginConfig.iterate === 'boolean' ? pluginConfig.iterate : true;
      state = {
        loopId,
        iteration: 0,
        maxIterations: cfg.maxIterations,
        iterate: typeof cfg.iterate === 'boolean' ? cfg.iterate : defaultIterate,
        phase: 'idle',
        stopped: false,
        stopReason: null,
        pendingRevision: new Set(),
        projectManagerSessionId: isNonEmptyString(cfg.projectManagerSessionId) ? cfg.projectManagerSessionId : null,
        testerSessionId: isNonEmptyString(cfg.testerSessionId) ? cfg.testerSessionId : (isNonEmptyString(callerId) ? callerId : null),
        workerSessionIds: cfg.workerSessionIds !== undefined ? Array.from(new Set(cfg.workerSessionIds)) : [],
        lastFailureReport: null,
        lastProblems: [],
        lastAgentOutputs: null
      };
      controllers.set(loopId, state);
    } else if (cfg) {
      if (typeof cfg.iterate === 'boolean') {
        state.iterate = cfg.iterate;
      }
      if (isNonEmptyString(cfg.projectManagerSessionId)) {
        state.projectManagerSessionId = cfg.projectManagerSessionId;
      }
      if (isNonEmptyString(cfg.testerSessionId)) {
        state.testerSessionId = cfg.testerSessionId;
      }
      if (cfg.workerSessionIds !== undefined) {
        state.workerSessionIds = Array.from(new Set(cfg.workerSessionIds));
      }
      if (!state.testerSessionId && isNonEmptyString(callerId)) {
        state.testerSessionId = callerId;
      }
    }
    if (state.stopped) {
      return makeResult(loopId, 'stopped', { iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate, stopReason: state.stopReason, followups: [] });
    }
    const parsedOutputs = parseAgentOutputs(args.agentOutputs);
    if (!parsedOutputs.ok) {
      return makeResult(loopId, 'invalid-input', { iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate, reason: parsedOutputs.reason, followups: [] });
    }
    const agentOutputs = parsedOutputs.value;
    const failureReport = typeof args.failureReport === 'string' ? args.failureReport.trim() : '';
    const problems = Array.isArray(args.problems) ? args.problems.filter((item) => typeof item === 'string' && item.trim().length > 0) : [];
    const hasFailureReport = failureReport.length > 0 || problems.length > 0;
    const decision = deciderIteration({ phase: state.phase, iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate, valid: args.valid, hasFailureReport });
    const baseExtra = { iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate };
    if (decision.action === 'invalid-input') {
      return makeResult(loopId, 'invalid-input', { ...baseExtra, reason: decision.reason, followups: [] });
    }
    if (decision.action === 'ignored') {
      return makeResult(loopId, 'ignored', { ...baseExtra, reason: decision.reason, followups: [] });
    }
    if (decision.action === 'stopped') {
      return makeResult(loopId, 'stopped', { ...baseExtra, stopReason: state.stopReason, followups: [] });
    }
    if (decision.action === 'disabled') {
      return makeResult(loopId, 'disabled', { ...baseExtra, reason: decision.reason, followups: [] });
    }
    if (decision.action === 'stop-valid') {
      state.stopped = true;
      state.stopReason = 'valid';
      state.phase = 'stopped';
      state.pendingRevision.clear();
      return makeResult(loopId, 'stop-valid', { ...baseExtra, stopReason: 'valid', followups: [] });
    }
    if (decision.action === 'stop-max') {
      state.stopped = true;
      state.stopReason = 'max-reached';
      state.phase = 'stopped';
      state.pendingRevision.clear();
      return makeResult(loopId, 'stop-max', { ...baseExtra, stopReason: 'max-reached', followups: [] });
    }
    if (!isNonEmptyString(state.projectManagerSessionId)) {
      return makeResult(loopId, 'missing-config', { ...baseExtra, missing: ['config.projectManagerSessionId'], followups: [] });
    }
    const projectManagerAgent = getAgent(state.projectManagerSessionId);
    if (!projectManagerAgent) {
      return makeResult(loopId, 'missing-agent', { ...baseExtra, missing: ['projectManagerAgent'], missingSessionId: state.projectManagerSessionId, followups: [] });
    }
    const nextIteration = decision.nextIteration;
    const draft = { lastFailureReport: failureReport.length > 0 ? failureReport : null, lastProblems: problems, lastAgentOutputs: agentOutputs };
    const details = formatFailureDetails(draft);
    const prompt = buildProjectManagerPrompt(loopId, nextIteration, state.maxIterations, state.workerSessionIds, details);
    let followupId;
    try {
      followupId = dispatchFollowup(projectManagerAgent, prompt);
    } catch (error) {
      return makeResult(loopId, 'dispatch-failed', { ...baseExtra, reason: 'Project Manager followup failed: ' + String(error?.message ?? error), followups: [] });
    }
    state.iteration = nextIteration;
    state.phase = 'awaiting-pm';
    state.stopped = false;
    state.stopReason = null;
    state.pendingRevision.clear();
    state.lastFailureReport = draft.lastFailureReport;
    state.lastProblems = problems;
    state.lastAgentOutputs = agentOutputs;
    pmToLoop.set(state.projectManagerSessionId, loopId);
    return makeResult(loopId, 'iterate', { iteration: nextIteration, maxIterations: state.maxIterations, iterate: state.iterate, followups: [{ kind: 'project-manager', sessionId: state.projectManagerSessionId, id: followupId }] });
  };

  const handleReassign = (args, exec) => {
    const execAgent = exec?.agent;
    const callerId = agentIdOf(execAgent);
    if (execAgent && isNonEmptyString(callerId)) {
      agentRegistry.set(callerId, execAgent);
    }
    let loopId = isNonEmptyString(args.loopId) ? args.loopId : null;
    if (!loopId && isNonEmptyString(callerId)) {
      loopId = pmToLoop.get(callerId) ?? null;
    }
    if (!loopId) {
      return { loopId: null, action: 'no-active-loop', iteration: 0, followups: [] };
    }
    const state = controllers.get(loopId);
    if (!state) {
      return { loopId, action: 'no-active-loop', iteration: 0, followups: [] };
    }
    if (state.stopped) {
      return makeResult(loopId, 'stopped', { iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate, stopReason: state.stopReason, followups: [] });
    }
    if (isNonEmptyString(callerId) && isNonEmptyString(state.projectManagerSessionId) && callerId !== state.projectManagerSessionId) {
      return makeResult(loopId, 'ignored', { iteration: state.iteration, reason: 'reassignment must come from the configured Project Manager', followups: [] });
    }
    if (state.phase !== 'awaiting-pm') {
      return makeResult(loopId, 'ignored', { iteration: state.iteration, reason: 'loop is not awaiting Project Manager reassignment', followups: [] });
    }
    if (!isNonEmptyString(args.task)) {
      return makeResult(loopId, 'invalid-input', { iteration: state.iteration, reason: 'task must be a non-empty string', followups: [] });
    }
    if (!Array.isArray(args.targetSessionIds) || args.targetSessionIds.length === 0) {
      return makeResult(loopId, 'invalid-input', { iteration: state.iteration, reason: 'targetSessionIds must be a non-empty array', followups: [] });
    }
    const targetIds = [];
    for (const targetId of args.targetSessionIds) {
      if (!isNonEmptyString(targetId)) {
        return makeResult(loopId, 'invalid-input', { iteration: state.iteration, reason: 'each target session id must be a non-empty string', followups: [] });
      }
      if (!targetIds.includes(targetId)) {
        targetIds.push(targetId);
      }
    }
    const targets = [];
    const missingSessionIds = [];
    for (const targetId of targetIds) {
      const targetAgent = getAgent(targetId);
      if (!targetAgent) {
        missingSessionIds.push(targetId);
      } else {
        targets.push({ sessionId: targetId, agent: targetAgent });
      }
    }
    if (missingSessionIds.length > 0) {
      return makeResult(loopId, 'missing-agent', { iteration: state.iteration, missingSessionIds, followups: [] });
    }
    const task = args.task.trim();
    const details = formatFailureDetails(state);
    const prompt = buildRevisionPrompt(state.iteration, state.maxIterations, task, details);
    const followups = [];
    try {
      for (const target of targets) {
        const followupId = dispatchFollowup(target.agent, prompt);
        followups.push({ kind: 'revision', sessionId: target.sessionId, id: followupId });
      }
    } catch (error) {
      return makeResult(loopId, 'dispatch-failed', { iteration: state.iteration, reason: 'revision followup failed: ' + String(error?.message ?? error), followups: [] });
    }
    state.phase = 'awaiting-revision';
    state.pendingRevision = new Set(targetIds);
    if (isNonEmptyString(state.projectManagerSessionId) && pmToLoop.get(state.projectManagerSessionId) === loopId) {
      pmToLoop.delete(state.projectManagerSessionId);
    }
    return makeResult(loopId, 'revise-dispatched', { iteration: state.iteration, maxIterations: state.maxIterations, iterate: state.iterate, targetSessionIds: targetIds, followups });
  };

  const handleTurnEnd = (sessionId) => {
    for (const entry of Array.from(controllers.entries())) {
      const loopId = entry[0];
      const state = entry[1];
      if (state.phase === 'awaiting-revision') {
        const step = advanсeRevisionAfterTurnEnd({ phase: state.phase, pending: Array.from(state.pendingRevision), sessionId });
        if (!step.removed) {
          continue;
        }
        state.pendingRevision = new Set(step.nextPending);
        if (!step.triggerTester) {
          continue;
        }
        const testerAgent = getAgent(state.testerSessionId);
        if (!testerAgent) {
          state.phase = 'awaiting-tester';
          continue;
        }
        const details = formatFailureDetails(state);
        const prompt = buildTesterPrompt(loopId, state.iteration, state.maxIterations, details);
        try {
          dispatchFollowup(testerAgent, prompt);
          state.phase = 'awaiting-tester';
        } catch (error) {
          state.stopped = true;
          state.stopReason = 'tester-dispatch-failed';
          state.phase = 'stopped';
        }
        continue;
      }
      if (state.stopped && (state.testerSessionId === sessionId || state.testerSessionId === null)) {
        controllers.delete(loopId);
        for (const pmEntry of Array.from(pmToLoop.entries())) {
          if (pmEntry[1] === loopId) {
            pmToLoop.delete(pmEntry[0]);
          }
        }
      }
    }
  };

  ctx.tools.register({
    name: reportToolName,
    description: 'Report a Tester validation result to the iterative error-correction control. A failed validation below the configured maximum T increments the iteration and sends a followup to the Project Manager; a valid solution or reaching T stops the loop. The first report must include config.maxIterations. Setting config.iterate to false turns off iteration correction.',
    parameters: {
      type: 'object',
      properties: {
        loopId: { type: 'string' },
        valid: { type: 'boolean' },
        failureReport: { type: 'string' },
        problems: { type: 'array', items: { type: 'string' } },
        agentOutputs: { anyOf: [{ type: 'object' }, { type: 'string' }, { type: 'null' }] },
        config: {
          anyOf: [
            {
              type: 'object',
              properties: {
                maxIterations: { type: 'integer' },
                iterate: { type: 'boolean' },
                projectManagerSessionId: { type: 'string' },
                testerSessionId: { type: 'string' },
                workerSessionIds: { type: 'array', items: { type: 'string' } }
              }
            },
            { type: 'string' }
          ]
        }
      },
      required: ['valid']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => handleReport(args, exec)
  });

  ctx.tools.register({
    name: reassignToolName,
    description: 'Used by the Project Manager during an awaiting iteration to reassign the correction task to one or more relevant agent sessions. The control waits for all target agents to finish a turn, then sends a followup to the Tester to re-verify.',
    parameters: {
      type: 'object',
      properties: {
        loopId: { type: 'string' },
        targetSessionIds: { type: 'array', items: { type: 'string' } },
        task: { type: 'string' }
      },
      required: ['targetSessionIds', 'task']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => handleReassign(args, exec)
  });

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent ?? payload;
      const id = agentIdOf(agent);
      if (isNonEmptyString(id) && agent) {
        agentRegistry.set(id, agent);
      }
    } catch (error) {
      void error;
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'turn/end') {
        return;
      }
      const sessionId = session?.id;
      if (!isNonEmptyString(sessionId)) {
        return;
      }
      handleTurnEnd(sessionId);
    } catch (error) {
      void error;
    }
  }, { global: true });

  ctx.effect(() => () => {
    controllers.clear();
    pmToLoop.clear();
    agentRegistry.clear();
  });
}
