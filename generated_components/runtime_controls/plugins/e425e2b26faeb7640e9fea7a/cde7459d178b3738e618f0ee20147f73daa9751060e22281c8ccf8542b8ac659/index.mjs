// LOCKED: false
export const name = 'med-orchestration-loop';

export const inject = ['agents', 'tools'];

export const DEFAULT_ORCHESTRATION_CONFIG = Object.freeze({
  maxTurns: 10,
  pmaxThreshold: 0.97,
  deltaPmaxThreshold: 0.85
});

export const ORCHESTRATION_STAGES = Object.freeze([
  'generate_question',
  'await_response',
  'update_state'
]);

function round12(value) {
  return Math.round(value * 1e12) / 1e12;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== Infinity && value !== -Infinity;
}

function isIntegerNumber(value) {
  return isFiniteNumber(value) && Math.floor(value) === value;
}

export function normalizePolicy(policy = {}) {
  if (policy === null) {
    policy = {};
  }
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('policy must be a plain object');
  }
  const maxTurns = policy.maxTurns === undefined ? DEFAULT_ORCHESTRATION_CONFIG.maxTurns : policy.maxTurns;
  const pmaxThreshold = policy.pmaxThreshold === undefined ? DEFAULT_ORCHESTRATION_CONFIG.pmaxThreshold : policy.pmaxThreshold;
  const deltaPmaxThreshold = policy.deltaPmaxThreshold === undefined ? DEFAULT_ORCHESTRATION_CONFIG.deltaPmaxThreshold : policy.deltaPmaxThreshold;
  if (!isIntegerNumber(maxTurns) || maxTurns < 1 || maxTurns > 10000) {
    throw new Error('maxTurns must be an integer in [1, 10000]');
  }
  if (!isFiniteNumber(pmaxThreshold) || pmaxThreshold < 0 || pmaxThreshold > 1) {
    throw new Error('pmaxThreshold must be a finite number in [0, 1]');
  }
  if (!isFiniteNumber(deltaPmaxThreshold) || deltaPmaxThreshold < 0 || deltaPmaxThreshold > 1) {
    throw new Error('deltaPmaxThreshold must be a finite number in [0, 1]');
  }
  return Object.freeze({ maxTurns, pmaxThreshold, deltaPmaxThreshold });
}

function normalizeAsked(asked) {
  if (asked === undefined || asked === null) {
    return [];
  }
  if (!Array.isArray(asked)) {
    throw new Error('asked must be an array of non-empty strings');
  }
  const out = [];
  for (let i = 0; i < asked.length; i++) {
    const item = asked[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error('asked entries must be non-empty strings');
    }
    out.push(item);
  }
  return out;
}

export function normalizeCandidates(candidates) {
  if (!Array.isArray(candidates)) {
    throw new Error('candidates must be an array');
  }
  if (candidates.length === 0) {
    throw new Error('candidates must not be empty');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('each candidate must be an object');
    }
    if (typeof item.id !== 'string' || item.id.trim().length === 0) {
      throw new Error('candidate.id must be a non-empty string');
    }
    if (seen.has(item.id)) {
      throw new Error('candidate.id values must be unique');
    }
    if (!isFiniteNumber(item.confidence) || item.confidence < 0 || item.confidence > 1) {
      throw new Error('candidate.confidence must be a finite number in [0, 1]');
    }
    seen.add(item.id);
    out.push({ id: item.id, confidence: item.confidence });
  }
  return out;
}

export function summarizeCandidates(candidates) {
  const normalized = normalizeCandidates(candidates);
  const sorted = normalized.slice().sort(function (left, right) {
    return right.confidence - left.confidence;
  });
  const top1 = sorted[0];
  const top2 = sorted.length > 1 ? sorted[1] : null;
  const pmax = round12(top1.confidence);
  const deltaPmax = top2 === null ? 0 : round12(pmax - top2.confidence);
  return { candidates: sorted, top1, top2, pmax, deltaPmax };
}

export function evaluateOrchestration(input = {}) {
  const turn = input.turn;
  if (!isIntegerNumber(turn) || turn < 0) {
    throw new Error('turn must be a non-negative integer');
  }
  const policy = input.policy === undefined || input.policy === null ? DEFAULT_ORCHESTRATION_CONFIG : normalizePolicy(input.policy);
  const summary = summarizeCandidates(input.candidates);
  let shouldStop = false;
  let reason = 'continue';
  if (summary.pmax > policy.pmaxThreshold) {
    shouldStop = true;
    reason = 'pmax_threshold';
  } else if (summary.deltaPmax > policy.deltaPmaxThreshold) {
    shouldStop = true;
    reason = 'delta_pmax_threshold';
  } else if (turn >= policy.maxTurns) {
    shouldStop = true;
    reason = 'max_turns';
  }
  return {
    shouldStop,
    reason,
    turn,
    policy,
    pmax: summary.pmax,
    deltaPmax: summary.deltaPmax,
    top1: summary.top1,
    top2: summary.top2,
    candidates: summary.candidates,
    finalCandidate: shouldStop ? summary.top1 : null,
    finalCandidates: shouldStop ? summary.candidates : null,
    nextPhase: shouldStop ? 'evaluate' : ORCHESTRATION_STAGES[0],
    nextTurn: shouldStop ? null : turn + 1
  };
}

export function buildNextTurnPrompt(input = {}) {
  const policy = input.policy === undefined || input.policy === null ? DEFAULT_ORCHESTRATION_CONFIG : normalizePolicy(input.policy);
  const turn = isIntegerNumber(input.turn) && input.turn >= 1 ? input.turn : 1;
  return '[' + name + '] turn ' + turn + '/' + policy.maxTurns + ': stages=' + ORCHESTRATION_STAGES.join(' -> ') + '; generate_question produces candidate results and one follow-up question; await_response consumes the external response; update_state writes updated candidate confidences through med_orchestration_submit; the stop policy is checked after this turn.';
}

export function apply(ctx, config = {}) {
  const pluginPolicy = normalizePolicy({
    maxTurns: config?.maxTurns ?? DEFAULT_ORCHESTRATION_CONFIG.maxTurns,
    pmaxThreshold: config?.pmaxThreshold ?? DEFAULT_ORCHESTRATION_CONFIG.pmaxThreshold,
    deltaPmaxThreshold: config?.deltaPmaxThreshold ?? DEFAULT_ORCHESTRATION_CONFIG.deltaPmaxThreshold
  });
  const states = new Map();
  const agents = new Map();
  let lastActiveSessionId = null;
  let idSequence = 0;

  function newId(prefix) {
    try {
      if (typeof globalThis !== 'undefined' && globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
      }
    } catch (error) {
    }
    idSequence += 1;
    return prefix + '-' + String(Date.now()) + '-' + String(idSequence);
  }

  function normalizeSessionId(value) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error('sessionId must be a non-empty string');
    }
    return value;
  }

  function resolveSessionId(raw, allowFallback) {
    if (raw !== undefined && raw !== null) {
      return normalizeSessionId(raw);
    }
    if (allowFallback && lastActiveSessionId !== null) {
      return lastActiveSessionId;
    }
    return 'default';
  }

  function sessionIdFromInput(input) {
    if (typeof input === 'string') {
      return normalizeSessionId(input);
    }
    if (input && typeof input === 'object' && input.sessionId !== undefined && input.sessionId !== null) {
      return normalizeSessionId(input.sessionId);
    }
    return undefined;
  }

  function resolveExecSessionId(args, exec) {
    const raw = args && args.sessionId !== undefined && args.sessionId !== null ? args.sessionId : undefined;
    if (raw !== undefined) {
      // An explicit sessionId argument always selects that session, even when the
      // tool batch also carries an agent (the agent-reported session may be a
      // different one, e.g. a shared default agent in a bare batch).
      return normalizeSessionId(raw);
    }
    if (exec && exec.agent) {
      const agent = exec.agent;
      const agentSessionId = agent.session && agent.session.id !== undefined ? agent.session.id : (agent.sessionId !== undefined ? agent.sessionId : agent.id);
      if (typeof agentSessionId === 'string' && agentSessionId.trim().length > 0) {
        return agentSessionId;
      }
      throw new Error('agent session id is unavailable');
    }
    // A bare tool batch without exec.agent must stay isolated to the default state;
    // never fall back to the most recently active session.
    return resolveSessionId(raw, false);
  }

  function rememberAgent(agent) {
    if (!agent || typeof agent !== 'object') {
      return;
    }
    const keys = [];
    if (agent.session && typeof agent.session.id === 'string') {
      keys.push(agent.session.id);
    }
    if (typeof agent.sessionId === 'string') {
      keys.push(agent.sessionId);
    }
    if (typeof agent.id === 'string') {
      keys.push(agent.id);
    }
    for (let i = 0; i < keys.length; i++) {
      agents.set(keys[i], agent);
    }
  }

  function copyCandidates(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      out.push({ id: list[i].id, confidence: list[i].confidence });
    }
    return out;
  }

  function copyDecision(decision) {
    if (!decision) {
      return null;
    }
    return {
      shouldStop: decision.shouldStop,
      reason: decision.reason,
      turn: decision.turn,
      policy: {
        maxTurns: decision.policy.maxTurns,
        pmaxThreshold: decision.policy.pmaxThreshold,
        deltaPmaxThreshold: decision.policy.deltaPmaxThreshold
      },
      pmax: decision.pmax,
      deltaPmax: decision.deltaPmax,
      top1: decision.top1 ? { id: decision.top1.id, confidence: decision.top1.confidence } : null,
      top2: decision.top2 ? { id: decision.top2.id, confidence: decision.top2.confidence } : null,
      finalCandidate: decision.finalCandidate ? { id: decision.finalCandidate.id, confidence: decision.finalCandidate.confidence } : null,
      nextPhase: decision.nextPhase,
      nextTurn: decision.nextTurn
    };
  }

  function snapshotOf(state) {
    const summary = summarizeCandidates(state.candidates);
    return {
      sessionId: state.sessionId,
      status: state.status,
      phase: state.phase,
      turn: state.turn,
      policy: {
        maxTurns: state.policy.maxTurns,
        pmaxThreshold: state.policy.pmaxThreshold,
        deltaPmaxThreshold: state.policy.deltaPmaxThreshold
      },
      candidates: copyCandidates(state.candidates),
      sortedCandidates: copyCandidates(summary.candidates),
      pmax: summary.pmax,
      deltaPmax: summary.deltaPmax,
      history: state.history.slice(),
      stopReason: state.stopReason,
      final: state.final ? {
        candidate: { id: state.final.candidate.id, confidence: state.final.candidate.confidence },
        candidates: copyCandidates(state.final.candidates),
        turn: state.final.turn,
        reason: state.final.reason,
        pmax: state.final.pmax,
        deltaPmax: state.final.deltaPmax
      } : null,
      lastDecision: copyDecision(state.lastDecision),
      scheduledFollowups: state.scheduledFollowups,
      autoDrive: state.autoDrive,
      lastError: state.lastError
    };
  }

  function createState(input) {
    const state = {
      sessionId: input.sessionId,
      agent: input.agent && typeof input.agent === 'object' ? input.agent : null,
      policy: input.policy,
      autoDrive: input.autoDrive,
      turn: 0,
      candidates: input.candidates,
      history: input.asked,
      status: 'active',
      phase: ORCHESTRATION_STAGES[0],
      stopReason: null,
      final: null,
      lastDecision: null,
      scheduledFollowups: 0,
      lastError: null,
      lastTurnEndEventId: null
    };
    if (state.agent) {
      rememberAgent(state.agent);
    }
    const knownAgent = agents.get(input.sessionId);
    if (!state.agent && knownAgent) {
      state.agent = knownAgent;
    }
    return state;
  }

  function beginOrdrestration(input = {}) {
    const sessionId = resolveSessionId(sessionIdFromInput(input), true);
    const candidates = normalizeCandidates(input.candidates);
    const policy = input.policy === undefined || input.policy === null ? pluginPolicy : normalizePolicy(input.policy);
    const asked = normalizeAsked(input.asked);
    const autoDrive = input.autoDrive === undefined ? true : Boolean(input.autoDrive);
    const replaced = states.has(sessionId);
    const state = createState({
      sessionId,
      candidates,
      policy,
      autoDrive,
      asked,
      agent: input.agent && typeof input.agent === 'object' ? input.agent : null
    });
    states.set(sessionId, state);
    lastActiveSessionId = sessionId;
    return { ok: true, replaced, state: snapshotOf(state) };
  }

  function submitOrdrestration(input = {}) {
    const sessionId = resolveSessionId(sessionIdFromInput(input), true);
    const candidates = normalizeCandidates(input.candidates);
    const asked = normalizeAsked(input.asked);
    const agent = input.agent && typeof input.agent === 'object' ? input.agent : null;
    let state = states.get(sessionId);
    if (!state) {
      const autoDrive = input.autoDrive === undefined ? true : Boolean(input.autoDrive);
      state = createState({
        sessionId,
        candidates,
        policy: pluginPolicy,
        autoDrive,
        asked,
        agent
      });
      states.set(sessionId, state);
      lastActiveSessionId = sessionId;
      return { ok: true, autoStarted: true, state: snapshotOf(state) };
    }
    if (state.status !== 'active') {
      return { ok: false, reason: 'orchestration_not_active', sessionId, status: state.status, state: snapshotOf(state) };
    }
    state.candidates = candidates;
    for (let i = 0; i < asked.length; i++) {
      state.history.push(asked[i]);
    }
    if (agent) {
      state.agent = agent;
      rememberAgent(agent);
    }
    lastActiveSessionId = sessionId;
    return { ok: true, autoStarted: false, state: snapshotOf(state) };
  }

  function snapshotOrdrestration(input = {}) {
    const sessionId = resolveSessionId(sessionIdFromInput(input), true);
    const state = states.get(sessionId);
    if (!state) {
      return { ok: false, reason: 'no_orchestration_state', sessionId };
    }
    return { ok: true, state: snapshotOf(state) };
  }

  function cancelOrdrestration(input = {}) {
    const sessionId = resolveSessionId(sessionIdFromInput(input), true);
    const existed = states.delete(sessionId);
    if (lastActiveSessionId === sessionId) {
      lastActiveSessionId = null;
    }
    return { ok: true, cancelled: existed, sessionId };
  }

  function handleTurnEndForSession(sessionIdRaw, options = {}) {
    const sessionId = normalizeSessionId(sessionIdRaw);
    const state = states.get(sessionId);
    if (!state) {
      return { ok: false, reason: 'no_orchestration_state', sessionId };
    }
    if (state.status !== 'active') {
      return {
        ok: true,
        action: 'ignored',
        ignoored: true,
        shouldStop: state.status === 'completed',
        state: snapshotOf(state)
      };
    }
    const event = options && options.event ? options.event : null;
    const eventId = event && event.id !== undefined && event.id !== null ? event.id : null;
    if (eventId !== null) {
      if (state.lastTurnEndEventId !== null && state.lastTurnEndEventId === eventId) {
        return { ok: true, action: 'ignored', ignoored: true, duplicate: true, state: snapshotOf(state) };
      }
      state.lastTurnEndEventId = eventId;
    }
    let agent = null;
    if (options && options.agent && typeof options.agent === 'object') {
      agent = options.agent;
    }
    if (!agent && state.agent) {
      agent = state.agent;
    }
    if (!agent) {
      agent = agents.get(sessionId) || null;
    }
    if (agent) {
      state.agent = agent;
      rememberAgent(agent);
    }
    state.turn += 1;
    const decision = evaluateOrchestration({ turn: state.turn, candidates: state.candidates, policy: state.policy });
    state.lastDecision = decision;
    if (decision.shouldStop) {
      state.status = 'completed';
      state.phase = 'evaluate';
      state.stopReason = decision.reason;
      state.final = {
        candidate: { id: decision.top1.id, confidence: decision.top1.confidence },
        candidates: copyCandidates(decision.candidates),
        turn: decision.turn,
        reason: decision.reason,
        pmax: decision.pmax,
        deltaPmax: decision.deltaPmax
      };
      return {
        ok: true,
        action: 'stop',
        shouldStop: true,
        reason: decision.reason,
        turn: decision.turn,
        final: state.final,
        state: snapshotOf(state)
      };
    }
    state.phase = ORCHESTRATION_STAGES[0];
    const nextTurn = state.turn + 1;
    const nextPrompt = buildNextTurnPrompt({ turn: nextTurn, policy: state.policy });
    let scheduled = false;
    if (state.autoDrive) {
      if (agent && typeof agent.followup === 'function') {
        try {
          agent.followup({
            id: newId('med-orchestration-turn'),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: nextPrompt }]
          });
          scheduled = true;
          state.scheduledFollowups += 1;
        } catch (error) {
          state.lastError = 'followup_failed: ' + String(error && error.message ? error.message : error);
        }
      } else {
        state.lastError = 'no_agent_available_for_followup';
      }
    }
    return {
      ok: true,
      action: 'continue',
      shouldStop: false,
      reason: 'continue',
      turn: state.turn,
      nextTurn,
      nextPhase: state.phase,
      nextPrompt,
      scheduled,
      decision: copyDecision(decision),
      state: snapshotOf(state)
    };
  }

  async function spawnAgentForSession(input = {}) {
    if (!ctx.agents || typeof ctx.agents.create !== 'function') {
      return { ok: false, reason: 'agents_service_unavailable' };
    }
    const sessionId = resolveSessionId(sessionIdFromInput(input), true);
    const createOptions = { sessionId };
    if (input.meta !== undefined) {
      createOptions.meta = input.meta;
    }
    if (input.agentOptions !== undefined) {
      createOptions.agentOptions = input.agentOptions;
    }
    if (input.signal !== undefined) {
      createOptions.signal = input.signal;
    }
    const setup = input.setup !== undefined ? input.setup : input.setap;
    if (setup !== undefined) {
      createOptions.setup = setup;
    }
    const created = await ctx.agents.create(createOptions);
    if (created && created.agent) {
      rememberAgent(created.agent);
      const state = states.get(sessionId);
      if (state && state.status === 'active') {
        state.agent = created.agent;
      }
    }
    return {
      ok: true,
      sessionId,
      created: Boolean(created && created.agent),
      dispose: created ? created.dispose : null
    };
  }

  function safeCall(fn) {
    try {
      return fn();
    } catch (error) {
      return { ok: false, reason: String(error && error.message ? error.message : error) };
    }
  }

  const service = {
    config: Object.freeze({
      maxTurns: pluginPolicy.maxTurns,
      pmaxThreshold: pluginPolicy.pmaxThreshold,
      deltaPmaxThreshold: pluginPolicy.deltaPmaxThreshold
    }),
    begin: function (input = {}) {
      return safeCall(function () { return beginOrdrestration(input); });
    },
    submit: function (input = {}) {
      return safeCall(function () { return submitOrdrestration(input); });
    },
    snapshot: function (input = {}) {
      return safeCall(function () { return snapshotOrdrestration(input); });
    },
    cancel: function (input = {}) {
      return safeCall(function () { return cancelOrdrestration(input); });
    },
    handleTurnEnd: function (sessionIdInput, options = {}) {
      return safeCall(function () {
        const parsed = sessionIdFromInput(sessionIdInput);
        const sessionId = resolveSessionId(parsed, true);
        return handleTurnEndForSession(sessionId, options);
      });
    },
    spawnAgent: async function (input = {}) {
      try {
        return await spawnAgentForSession(input);
      } catch (error) {
        return { ok: false, reason: String(error && error.message ? error.message : error) };
      }
    }
  };

  ctx.provide('medOrchestration', service);

  function toolDefinition(def) {
    return {
      name: def.name,
      description: def.description,
      parameters: def.parameters,
      output: {
        schema: {},
        render: function (_args, value) {
          return [{ type: 'text', text: JSON.stringify(value) }];
        }
      },
      execute: async function (args, exec) {
        try {
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            return { ok: false, reason: 'arguments must be an object' };
          }
          return await def.handler(args, exec || {});
        } catch (error) {
          return { ok: false, reason: String(error && error.message ? error.message : error) };
        }
      }
    };
  }

  const candidatesSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        confidence: { type: 'number' }
      },
      required: ['id', 'confidence']
    }
  };

  ctx.tools.register(toolDefinition({
    name: 'med_orchestration_begin',
    description: 'Begin or replace one generic multi-turn orchestration state for the current or requested session. It stores candidates and a frozen stop policy, but does not itself enqueue a turn.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        candidates: candidatesSchema,
        asked: { type: 'array', items: { type: 'string' } },
        autoDrive: { type: 'boolean' },
        policy: {
          type: 'object',
          properties: {
            maxTurns: { type: 'integer' },
            pmaxThreshold: { type: 'number' },
            deltaPmaxThreshold: { type: 'number' }
          }
        }
      },
      required: ['candidates']
    },
    handler: async function (args, exec) {
      const sessionId = resolveExecSessionId(args, exec);
      return beginOrdrestration({
        sessionId,
        candidates: args.candidates,
        asked: args.asked,
        policy: args.policy,
        autoDrive: args.autoDrive,
        agent: exec && exec.agent ? exec.agent : null
      });
    }
  }));

  ctx.tools.register(toolDefinition({
    name: 'med_orchestration_submit',
    description: 'Submit the latest candidate confidence distribution and asked history for the current session. If no active orchestration exists yet, it auto-starts one with the plugin policy.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        candidates: candidatesSchema,
        asked: { type: 'array', items: { type: 'string' } },
        autoDrive: { type: 'boolean' }
      },
      required: ['candidates']
    },
    handler: async function (args, exec) {
      const sessionId = resolveExecSessionId(args, exec);
      return submitOrdrestration({
        sessionId,
        candidates: args.candidates,
        asked: args.asked,
        autoDrive: args.autoDrive,
        agent: exec && exec.agent ? exec.agent : null
      });
    }
  }));

  ctx.tools.register(toolDefinition({
    name: 'med_orchestration_get',
    description: 'Read the snapshot of the current generic orchestration state.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: []
    },
    handler: async function (args, exec) {
      const sessionId = resolveExecSessionId(args, exec);
      const hit = snapshotOrdrestration({ sessionId });
      if (hit.ok && args && typeof args === 'object' && args.sessionId !== undefined && args.sessionId !== null && exec && exec.agent) {
        // A tool batch carrying an agent may report an agent session that is not
        // the state-bearer for this explicit sessionId; bind the remembered agent
        // to the requested session so turn/end hooks keep driving it.
        const state = states.get(sessionId);
        if (state && state.status === 'active' && !state.agent) {
          state.agent = exec.agent;
          rememberAgent(exec.agent);
        }
      }
      return hit;
    }
  }));

  ctx.tools.register(toolDefinition({
    name: 'med_orchestration_cancel',
    description: 'Cancel and remove the orchestration state for the current session.',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: []
    },
    handler: async function (args, exec) {
      const sessionId = resolveExecSessionId(args, exec);
      return cancelOrdrestration({ sessionId });
    }
  }));

  ctx.on('agent/created', function (payload) {
    const agent = payload && payload.agent ? payload.agent : (payload && payload.data && payload.data.agent ? payload.data.agent : payload);
    rememberAgent(agent);
  }, { global: true });

  ctx.on('session/event', function (session, event) {
    try {
      if (!event || event.type !== 'turn/end') {
        return;
      }
      const sessionId = session && typeof session.id === 'string' ? session.id : (event.sessionId && typeof event.sessionId === 'string' ? event.sessionId : null);
      if (!sessionId) {
        return;
      }
      if (!states.has(sessionId)) {
        return;
      }
      handleTurnEndForSession(sessionId, { event });
    } catch (error) {
      const sessionId = session && typeof session.id === 'string' ? session.id : null;
      if (sessionId) {
        const state = states.get(sessionId);
        if (state) {
          state.lastError = 'turn_hook_failed: ' + String(error && error.message ? error.message : error);
        }
      }
    }
  }, { global: true });

  ctx.effect(function () {
    return function () {
      states.clear();
      agents.clear();
      lastActiveSessionId = null;
    };
  });
}
