// LOCKED: false
export const name = 'ct-flow-insufficient-observation-reprobe';
export const inject = ['tools'];
const DEFAULT_MAX_PROBES = 8;
const SERVICE_NAME = 'ctFlowReprobe';

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function readSufficiency(input) {
  if (!input || typeof input !== 'object') return undefined;
  if (typeof input.sufficiency === 'boolean') return input.sufficiency;
  if (typeof input.sufficiencyFlag === 'boolean') return input.sufficiencyFlag;
  if (typeof input.suffiency === 'boolean') return input.suffiency;
  if (typeof input.suficiency === 'boolean') return input.suficiency;
  if (typeof input.isSufficient === 'boolean') return input.isSufficient;
  if (typeof input.sufficient === 'boolean') return input.sufficient;
  return undefined;
}

/** @param {{}} config @returns {{controlEnabled: boolean, maxProbes: number, observationEventType: string|null}} */
export function normalizeConfig(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  return {
    controlEnabled: typeof c.controlEnabled === 'boolean' ? c.controlEnabled : true,
    maxProbes: Number.isInteger(c.maxProbes) && c.maxProbes > 0 ? c.maxProbes : DEFAULT_MAX_PROBES,
    observationEventType: typeof c.observationEventType === 'string' && c.observationEventType.length > 0 ? c.observationEventType : null
  };
}

/** @param {{sessionId?: string, agent?: object, controlEnabled?: boolean}} options @returns {{}} */
export function createSessionState(options = {}) {
  const o = options && typeof options === 'object' ? options : {};
  return {
    sessionId: typeof o.sessionId === 'string' ? o.sessionId : null,
    agent: o.agent ?? null,
    controlEnabled: typeof o.controlEnabled === 'boolean' ? o.controlEnabled : true,
    query: null,
    trajactory: [],
    probeCount: 0,
    halted: false,
    pendingProbe: null,
    lastDecision: null,
    queue: Promise.resolve()
  };
}

/** @param {{}} rawInput @returns {{ok: boolean, missing: string[], invalid: string[], value: object|null}} */
export function validateObservationInput(rawInput) {
  const missing = [];
  const invalid = [];
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, missing: ['payload'], invalid: [], value: null };
  }
  const flag = readSufficiency(rawInput);
  if (typeof rawInput.query !== 'string' || rawInput.query.trim().length === 0) missing.push('query');
  if (!hasOwn(rawInput, 'observation') || rawInput.observation === undefined) missing.push('observation');
  if (!rawInput.reasoningState || typeof rawInput.reasoningState !== 'object' || Array.isArray(rawInput.reasoningState)) missing.push('reasoningState');
  if (typeof flag !== 'boolean') missing.push('sufficiency');
  if (rawInput.trajactory !== undefined && !Array.isArray(rawInput.trajactory)) invalid.push('trajactory');
  if (rawInput.nextProbe !== undefined && rawInput.nextProbe !== null && (typeof rawInput.nextProbe !== 'object' || Array.isArray(rawInput.nextProbe))) invalid.push('nextProbe');
  const ok = missing.length === 0 && invalid.length === 0;
  return {
    ok,
    missing,
    invalid,
    value: ok ? {
      query: rawInput.query.trim(),
      observation: rawInput.observation,
      reasoningState: rawInput.reasoningState,
      sufficiency: flag,
      trajactory: Array.isArray(rawInput.trajactory) ? rawInput.trajactory.slice() : undefined,
      nextProbe: rawInput.nextProbe ?? null,
      candidateAnswer: typeof rawInput.candidateAnswer === 'string' ? rawInput.candidateAnswer : null
    } : null
  };
}

/** @param {{}} event @param {string|null} observationEventType @returns {{}} */
export function extractObservationPayload(event, observationEventType = null) {
  if (!event || typeof event !== 'object') return null;
  if (observationEventType && event.type !== observationEventType) return null;
  const payload = event.data ?? event.payload ?? event;
  if (!payload || typeof payload !== 'object') return null;
  const flag = readSufficiency(payload);
  if (typeof flag !== 'boolean' || !hasOwn(payload, 'observation') || payload.observation === undefined) return null;
  return { ...payload, sufficiency: flag };
}

/** @param {{name?: string, arguments?: object|string, args?: object|string, note?: string}} raw @returns {{ok: boolean, reason: string|null, value: object|null}} */
export function normalizeProbeRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'missing-next-probe', value: null };
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return { ok: false, reason: 'missing-next-probe-name', value: null };
  let args = raw.arguments ?? raw.args ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (err) {
      return { ok: false, reason: 'invalid-next-probe-arguments', value: null };
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, reason: 'invalid-next-probe-arguments', value: null };
  return {
    ok: true,
    reason: null,
    value: {
      name: raw.name.trim(),
      arguments: args,
      note: typeof raw.note === 'string' ? raw.note : null
    }
  };
}

function briefDecision(d) {
  return {
    action: d.action,
    reason: d.reason ?? null,
    triggered: Boolean(d.triggered),
    executed: Boolean(d.executed),
    via: d.via ?? null,
    round: d.probeCallRequest ? (d.probeCallRequest.round ?? null) : null,
    name: d.probeCallRequest ? (d.probeCallRequest.name ?? null) : null,
    trajactoryLength: d.trajactoryLength ?? null,
    allowFinalAnswer: Boolean(d.allowFinalAnswer),
    missing: Array.isArray(d.missing) ? d.missing.slice() : null
  };
}

/** @param {{}} state @param {{}} input @param {number} maxProbes @returns {{state: object, decision: object}} */
export function evaluateObservation(state, input, maxProbes = DEFAULT_MAX_PROBES) {
  const cap = Number.isInteger(maxProbes) && maxProbes > 0 ? maxProbes : DEFAULT_MAX_PROBES;
  const current = state && typeof state === 'object' ? state : createSessionState();
  const sameQuery = current.query === input.query;
  let trajactory = sameQuery && Array.isArray(current.trajactory) ? current.trajactory.slice() : [];
  if (Array.isArray(input.trajactory)) trajactory = input.trajactory.slice();
  const previousPending = sameQuery ? current.pendingProbe : null;
  trajactory.push({
    s: input.reasoningState,
    a: previousPending ? { via: previousPending.via, name: previousPending.name ?? null, arguments: previousPending.arguments ?? null, round: previousPending.round ?? null } : null,
    o: input.observation
  });
  const previousCount = sameQuery ? (Number.isInteger(current.probeCount) ? current.probeCount : 0) : 0;
  const previousHalted = sameQuery ? Boolean(current.halted) : false;
  const controlOn = current.controlEnabled !== false;
  const base = {
    ...current,
    query: input.query,
    trajactory,
    probeCount: previousCount,
    halted: previousHalted,
    pendingProbe: null
  };
  const candidateAnswer = typeof input.candidateAnswer === 'string' ? input.candidateAnswer : null;
  const trajactoryLength = trajactory.length;
  if (!controlOn) {
    base.trajactory = [];
    base.probeCount = 0;
    base.halted = false;
    base.pendingProbe = null;
    return { state: base, decision: { action: 'end', reason: 'control-disabled', triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: true, via: null, probeCallRequest: null, diagnosticAnswer: candidateAnswer, trajactoryLength } };
  }
  if (input.sufficiency === true) {
    const count = base.probeCount;
    base.trajactory = [];
    base.probeCount = 0;
    base.halted = false;
    base.pendingProbe = null;
    return { state: base, decision: { action: 'answer', reason: 'sufficient-observation', triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: true, via: null, probeCallRequest: null, diagnosticAnswer: candidateAnswer, trajactoryLength, probeCountBeforeAnswer: count } };
  }
  if (base.halted) {
    return { state: base, decision: { action: 'stop', reason: 'max-probes-reached', triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: true, via: null, probeCallRequest: null, diagnosticAnswer: candidateAnswer, trajactoryLength } };
  }
  if (base.probeCount >= cap) {
    base.halted = true;
    return { state: base, decision: { action: 'stop', reason: 'max-probes-reached', triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: true, via: null, probeCallRequest: null, diagnosticAnswer: candidateAnswer, trajactoryLength } };
  }
  const round = base.probeCount + 1;
  const rawNext = input.nextProbe ?? input.reasoningState?.nextProbe ?? null;
  if (rawNext !== null && rawNext !== undefined) {
    const normalized = normalizeProbeRequest(rawNext);
    if (!normalized.ok) {
      return { state: base, decision: { action: 'blocked', reason: normalized.reason, triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: false, via: null, probeCallRequest: null, diagnosticAnswer: null, trajactoryLength, missing: [normalized.reason] } };
    }
    const request = {
      type: 'probe-call-request',
      query: input.query,
      round,
      name: normalized.value.name,
      arguments: normalized.value.arguments,
      note: normalized.value.note,
      trajactoryLength
    };
    base.pendingProbe = { via: 'tool', name: normalized.value.name, arguments: normalized.value.arguments, round };
    base.probeCount = round;
    base.halted = base.probeCount >= cap;
    return { state: base, decision: { action: 'probe', reason: 'insufficient-observation', triggered: true, executed: false, requiresTrigger: true, allowFinalAnswer: false, via: 'tool', probeCallRequest: request, diagnosticAnswer: null, trajactoryLength } };
  }
  if (base.agent && typeof base.agent.followup === 'function') {
    const request = {
      type: 'probe-call-request',
      query: input.query,
      round,
      name: null,
      arguments: null,
      via: 'agent-followup',
      note: 'continue-targeted-probing',
      trajactoryLength
    };
    base.pendingProbe = { via: 'followup', name: null, arguments: null, round };
    base.probeCount = round;
    base.halted = base.probeCount >= cap;
    return { state: base, decision: { action: 'probe', reason: 'insufficient-observation', triggered: true, executed: false, requiresTrigger: true, allowFinalAnswer: false, via: 'followup', probeCallRequest: request, diagnosticAnswer: null, trajactoryLength } };
  }
  return { state: base, decision: { action: 'blocked', reason: 'missing-next-probe', triggered: false, executed: false, requiresTrigger: false, allowFinalAnswer: false, via: null, probeCallRequest: null, diagnosticAnswer: null, trajactoryLength, missing: ['nextProbe'] } };
}

function sessionIdOfAgent(agent) {
  if (!agent) return null;
  if (agent.session && typeof agent.session.id === 'string') return agent.session.id;
  if (typeof agent.sessionId === 'string') return agent.sessionId;
  if (typeof agent.id === 'string') return agent.id;
  return null;
}

function normalizeSessionId(sessionId, agent = null) {
  if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
  const fromAgent = sessionIdOfAgent(agent);
  if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
  return '__default__';
}

function listToolNames(ctx, agent) {
  try {
    const defs = ctx.tools.definitions(agent);
    if (!Array.isArray(defs)) return [];
    const names = [];
    for (const d of defs) {
      if (typeof d === 'string') names.push(d);
      else if (d && typeof d.name === 'string') names.push(d.name);
      else if (d && d.definition && typeof d.definition.name === 'string') names.push(d.definition.name);
    }
    return names;
  } catch (err) {
    return [];
  }
}

function buildFollowupPrompt(input, trajactory, request) {
  const payload = {
    query: input.query,
    observation: input.observation,
    reasoningState: input.reasoningState,
    trajactoryLength: trajactory.length,
    latestAction: trajactory.length > 0 ? trajactory[trajactory.length - 1].a : null,
    probeCallRequest: request
  };
  return 'ct-flow-insufficient-observation-reprobe: the latest observation is insufficient to resolve the query. Use the updated reasoning state (st+1) to adjust the hypothesis and initiate the next targeted probing call. Do not finalize the diagnostic answer yet. Synthetic context: ' + JSON.stringify(payload);
}

export function apply(ctx, config = {}) {
  const configNorm = normalizeConfig(config);
  const states = new Map();
  const agentsBySession = new Map();
  const controlOverrides = new Map();

  function getOrCreateState(sessionId, agent = null) {
    const sid = normalizeSessionId(sessionId, agent);
    let st = states.get(sid);
    if (!st) {
      const controlEnabled = controlOverrides.has(sid) ? controlOverrides.get(sid) : configNorm.controlEnabled;
      st = createSessionState({ sessionId: sid, controlEnabled, agent: agent ?? agentsBySession.get(sid) ?? null });
      states.set(sid, st);
    }
    if (agent) {
      st.agent = agent;
      agentsBySession.set(sid, agent);
    }
    return st;
  }

  function rollbackAttempt(st, prev) {
    st.probeCount = prev.probeCount;
    st.halted = prev.halted;
    st.pendingProbe = prev.pendingProbe;
  }

  async function handleObservation(st, rawInput) {
    const valid = validateObservationInput(rawInput);
    if (!valid.ok) {
      const decision = {
        action: 'invalid',
        reason: 'invalid-input',
        triggered: false,
        executed: false,
        requiresTrigger: false,
        allowFinalAnswer: false,
        via: null,
        probeCallRequest: null,
        diagnosticAnswer: null,
        missing: valid.missing,
        invalid: valid.invalid
      };
      st.lastDecision = briefDecision(decision);
      return decision;
    }
    const input = valid.value;
    const prev = { probeCount: st.probeCount, halted: st.halted, pendingProbe: st.pendingProbe };
    const evaluated = evaluateObservation(st, input, configNorm.maxProbes);
    st.query = evaluated.state.query;
    st.trajactory = evaluated.state.trajactory;
    st.probeCount = evaluated.state.probeCount;
    st.halted = evaluated.state.halted;
    st.pendingProbe = evaluated.state.pendingProbe;
    st.controlEnabled = evaluated.state.controlEnabled;
    let decision = { ...evaluated.decision };
    if (decision.action !== 'probe' || !decision.requiresTrigger) {
      decision.executed = false;
      st.lastDecision = briefDecision(decision);
      return decision;
    }
    if (decision.via === 'tool') {
      const req = decision.probeCallRequest;
      const names = listToolNames(ctx, st.agent);
      if (!names.includes(req.name)) {
        rollbackAttempt(st, prev);
        decision = {
          ...decision,
          action: 'blocked',
          reason: 'tool-not-registered',
          triggered: false,
          executed: false,
          requiresTrigger: false,
          allowFinalAnswer: false,
          missing: ['registered-tool:' + req.name]
        };
        st.lastDecision = briefDecision(decision);
        return decision;
      }
      const callId = globalThis.crypto.randomUUID();
      try {
        const batch = await ctx.tools.execute({
          calls: [{ type: 'tool-call', id: callId, name: req.name, arguments: JSON.stringify(req.arguments) }],
          signal: new AbortController().signal,
          ...(st.agent ? { agent: st.agent } : {})
        });
        decision.triggered = true;
        decision.executed = true;
        decision.probeCallId = callId;
        const hit = batch && Array.isArray(batch.results) ? batch.results.find((r) => r && r.callId === callId) : null;
        decision.toolResultIsError = hit && hit.result ? hit.result.isError === true : null;
      } catch (err) {
        rollbackAttempt(st, prev);
        decision = {
          ...decision,
          action: 'blocked',
          reason: 'tool-execution-failed',
          triggered: false,
          executed: false,
          requiresTrigger: false,
          allowFinalAnswer: false,
          error: String(err && err.message ? err.message : err),
          missing: ['tool-execution']
        };
        st.lastDecision = briefDecision(decision);
        return decision;
      }
    } else if (decision.via === 'followup') {
      if (!st.agent || typeof st.agent.followup !== 'function') {
        rollbackAttempt(st, prev);
        decision = {
          ...decision,
          action: 'blocked',
          reason: 'missing-agent',
          triggered: false,
          executed: false,
          requiresTrigger: false,
          allowFinalAnswer: false,
          missing: ['agent']
        };
        st.lastDecision = briefDecision(decision);
        return decision;
      }
      try {
        const text = buildFollowupPrompt(input, st.trajactory, decision.probeCallRequest);
        st.agent.followup({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text }]
        });
        decision.triggered = true;
        decision.executed = true;
      } catch (err) {
        rollbackAttempt(st, prev);
        decision = {
          ...decision,
          action: 'blocked',
          reason: 'followup-failed',
          triggered: false,
          executed: false,
          requiresTrigger: false,
          allowFinalAnswer: false,
          error: String(err && err.message ? err.message : err),
          missing: ['agent-followup']
        };
        st.lastDecision = briefDecision(decision);
        return decision;
      }
    } else {
      rollbackAttempt(st, prev);
      decision = {
        ...decision,
        action: 'blocked',
        reason: 'unknown-via',
        triggered: false,
        executed: false,
        requiresTrigger: false,
        allowFinalAnswer: false,
        missing: ['via']
      };
    }
    st.lastDecision = briefDecision(decision);
    return decision;
  }

  function processObservation(sessionId, rawInput, options = {}) {
    const agent = options && options.agent ? options.agent : null;
    const sid = normalizeSessionId(sessionId, agent);
    const st = getOrCreateState(sid, agent);
    if (agent) {
      st.agent = agent;
      agentsBySession.set(sid, agent);
    }
    const run = () => handleObservation(st, rawInput);
    const result = st.queue.then(run, run);
    st.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  function setControlEnabled(sessionId, value) {
    if (typeof value !== 'boolean') throw new Error('controlEnabled must be a boolean');
    const sid = normalizeSessionId(sessionId, null);
    controlOverrides.set(sid, value);
    const st = states.get(sid);
    if (st) st.controlEnabled = value;
    return { sessionId: sid, controlEnabled: value };
  }

  function getSessionState(sessionId) {
    const sid = normalizeSessionId(sessionId, null);
    const st = states.get(sid);
    if (!st) return null;
    return {
      sessionId: sid,
      controlEnabled: st.controlEnabled,
      query: st.query,
      trajactoryLength: st.trajactory.length,
      probeCount: st.probeCount,
      halted: st.halted,
      pendingProbe: st.pendingProbe ? { ...st.pendingProbe } : null,
      lastDecision: st.lastDecision ? { ...st.lastDecision } : null
    };
  }

  function resetSession(sessionId) {
    const sid = normalizeSessionId(sessionId, null);
    states.delete(sid);
    agentsBySession.delete(sid);
    controlOverrides.delete(sid);
    return { sessionId: sid, reset: true };
  }

  function removeSession(sid) {
    states.delete(sid);
    agentsBySession.delete(sid);
    controlOverrides.delete(sid);
  }

  function onAgentCreated(payload) {
    const agent = payload && payload.agent ? payload.agent : payload;
    if (!agent || typeof agent.followup !== 'function') return;
    const sid = sessionIdOfAgent(agent);
    if (typeof sid !== 'string' || sid.length === 0) return;
    agentsBySession.set(sid, agent);
    const st = states.get(sid);
    if (st) st.agent = agent;
  }

  function onSessionEvent(session, event) {
    if (!event || typeof event !== 'object') return;
    const sid = session && typeof session.id === 'string' && session.id.length > 0 ? session.id : (typeof event.sessionId === 'string' && event.sessionId.length > 0 ? event.sessionId : '__default__');
    if (event.type === 'session/end' || event.type === 'session/closed') {
      removeSession(sid);
      return;
    }
    const payload = extractObservationPayload(event, configNorm.observationEventType);
    if (!payload) return;
    const st = states.get(sid);
    const agent = agentsBySession.get(sid) ?? (st ? st.agent : null);
    const pending = processObservation(sid, payload, agent ? { agent } : {});
    if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
  }

  const service = {
    processObservation,
    setControlEnabled,
    getSessionState,
    resetSession
  };
  ctx.provide(SERVICE_NAME, service);
  ctx.on('agent/created', onAgentCreated, { global: true });
  ctx.on('session/event', onSessionEvent, { global: true });
  ctx.effect(() => () => {
    states.clear();
    agentsBySession.clear();
    controlOverrides.clear();
  });
  return;
}
