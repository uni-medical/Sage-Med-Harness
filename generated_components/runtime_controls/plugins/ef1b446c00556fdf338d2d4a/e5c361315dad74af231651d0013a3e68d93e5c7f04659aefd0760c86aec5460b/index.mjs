// LOCKED: false
export const name = 'tool-loop-retry-budget-control';
export const inject = ['tools'];
export const DEFAULT_TMAX = 10;

const CONTROL_TOOL_NAME = 'tool-loop-retry-budget-control';
const FAILURE_KINDS = ['none', 'parse', 'format', 'other'];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertState(state) {
  if (!isRecord(state) || typeof state.active !== 'boolean' || !Number.isInteger(state.usedRounds) || state.usedRounds < 0 || !Array.isArray(state.validEvidence) || !Array.isArray(state.seenResultIds)) {
    throw new Error('INVALID_STATE');
  }
}

function assertBudget(tmax) {
  if (!Number.isInteger(tmax) || tmax < 1) throw new Error('INVALID_TMAX');
}

function isRuleDisabled(options) {
  return isRecord(options) && options.enabled === false;
}

export function resolveTmax(config) {
  const raw = config && config.tmax !== undefined ? config.tmax : DEFAULT_TMAX;
  return Number.isInteger(raw) && raw > 0 ? raw : null;
}

export function createSessionState() {
  return { active: true, usedRounds: 0, validEvidence: [], seenResultIds: [] };
}

export function beforeToolCall(state, tmax, options) {
  assertState(state);
  assertBudget(tmax);
  if (isRuleDisabled(options)) {
    return { state, allow: true, action: 'continue' };
  }
  if (!state.active) {
    return { state, allow: false, action: 'stop_exploration' };
  }
  if (state.usedRounds >= tmax) {
    return { state: { ...state, active: false }, allow: false, action: 'stop_exploration' };
  }
  return { state, allow: true, action: 'continue' };
}

export function recordToolOutcome(state, outcome, tmax, options) {
  assertState(state);
  assertBudget(tmax);
  if (!isRecord(outcome)) throw new Error('INVALID_OUTCOME');
  if (!FAILURE_KINDS.includes(outcome.failureKind)) throw new Error('INVALID_FAILURE_KIND');
  const call = outcome.call;
  if (!isRecord(call) || typeof call.name !== 'string' || call.name.length === 0) throw new Error('INVALID_CALL');
  if (call.arguments === undefined || call.arguments === null) throw new Error('MISSING_CALL_ARGUMENTS');
  if (isRuleDisabled(options)) {
    return { state, action: 'none', retryCall: null };
  }
  if (!state.active) {
    return { state, action: 'stop_exploration', retryCall: null };
  }
  const callId = typeof call.id === 'string' && call.id.length > 0 ? call.id : null;
  if (callId && state.seenResultIds.includes(callId)) {
    return { state, action: 'none', retryCall: null };
  }
  const usedRounds = state.usedRounds + 1;
  const seenResultIds = callId ? [...state.seenResultIds, callId] : [...state.seenResultIds];
  let validEvidence = state.validEvidence;
  if (outcome.failureKind === 'none') {
    const result = outcome.result === undefined ? null : outcome.result;
    validEvidence = [...state.validEvidence, { callId, tool: call.name, result }];
  }
  const nextBase = { ...state, usedRounds, seenResultIds, validEvidence };
  if (usedRounds >= tmax) {
    return { state: { ...nextBase, active: false }, action: 'stop_exploration', retryCall: null };
  }
  if (outcome.failureKind === 'parse' || outcome.failureKind === 'format') {
    return {
      state: nextBase,
      action: 'retry',
      retryCall: { id: callId, name: call.name, arguments: call.arguments }
    };
  }
  return { state: nextBase, action: 'continue', retryCall: null };
}

function extractFailureKind(value) {
  if (!isRecord(value)) return null;
  const kind = value.failureKind;
  if (kind === 'parse' || kind === 'parse_error') return 'parse';
  if (kind === 'format' || kind === 'format_error') return 'format';
  if (kind === 'none' || kind === 'other') return kind;
  if (value.parseError === true || value.parseFailure === true) return 'parse';
  if (value.formatError === true || value.formatFailure === true) return 'format';
  return null;
}

function normalizeArguments(raw) {
  if (typeof raw === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error('INVALID_CALL_ARGUMENTS_JSON');
    }
    if (!isRecord(parsed)) throw new Error('INVALID_CALL_ARGUMENTS');
    return raw;
  }
  if (isRecord(raw)) return JSON.stringify(raw);
  throw new Error('MISSING_CALL_ARGUMENTS');
}

function normalizeCall(raw) {
  let call = raw;
  if (typeof call === 'string') {
    try {
      call = JSON.parse(call);
    } catch (error) {
      throw new Error('INVALID_CALL_JSON');
    }
  }
  if (!isRecord(call)) throw new Error('INVALID_CALL');
  if (typeof call.name !== 'string' || call.name.length === 0) throw new Error('MISSING_CALL_NAME');
  const argumentsText = normalizeArguments(call.arguments);
  const id = typeof call.id === 'string' && call.id.length > 0 ? call.id : null;
  return { id, name: call.name, arguments: argumentsText };
}

function extractLiveOutcome(event) {
  if (!isRecord(event) || typeof event.type !== 'string') return null;
  const eventType = event.type;
  if (!eventType.includes('tool')) return null;
  if (!eventType.includes('result') && !eventType.includes('end') && !eventType.includes('response') && !eventType.includes('output')) return null;
  const candidates = [event.payload, event.data, event];
  let payload = null;
  for (const candidate of candidates) {
    if (isRecord(candidate) && (isRecord(candidate.call) || isRecord(candidate.toolCall) || isRecord(candidate.tool_call))) {
      payload = candidate;
      break;
    }
  }
  if (!payload) return null;
  const rawCall = payload.call ?? payload.toolCall ?? payload.tool_call;
  let call;
  try {
    call = normalizeCall(rawCall);
  } catch (error) {
    return null;
  }
  const rawResult = payload.result ?? payload.outcome ?? payload.output ?? payload.value;
  let failureKind = extractFailureKind(payload) ?? extractFailureKind(rawResult);
  if (!failureKind) {
    const errorFlag = typeof payload.isError === 'boolean'
      ? payload.isError
      : (isRecord(rawResult) && typeof rawResult.isError === 'boolean' ? rawResult.isError : null);
    if (errorFlag === null) return null;
    failureKind = errorFlag ? 'other' : 'none';
  }
  const result = isRecord(rawResult) && 'value' in rawResult ? rawResult.value : rawResult;
  return { call, failureKind, result };
}

export function apply(ctx, config = {}) {
  const tmax = resolveTmax(config);
  const sessions = new Map();
  const agents = new Map();
  const inFlight = new Set();

  function resolveSessionId(args, exec) {
    const agentSessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : null;
    if (typeof agentSessionId === 'string' && agentSessionId.length > 0) return agentSessionId;
    if (args && typeof args.sessionId === 'string' && args.sessionId.length > 0) return args.sessionId;
    return '__isolated_default__';
  }

  function getState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = createSessionState();
      sessions.set(sessionId, state);
    }
    return state;
  }

  function snapshot(state) {
    return {
      active: state.active,
      usedRounds: state.usedRounds,
      tmax,
      validEvidence: state.validEvidence.map((item) => ({ callId: item.callId, tool: item.tool, result: item.result }))
    };
  }

  async function executeRetries(sessionId, startState, firstCall, agent) {
    let state = startState;
    let call = firstCall;
    let executed = 0;
    while (call && state.active && state.usedRounds < tmax) {
      let normalized;
      try {
        normalized = normalizeCall({ name: call.name, arguments: call.arguments });
      } catch (error) {
        return {
          state,
          executed,
          action: 'none',
          error: 'CALL_NOT_REPLAYABLE:' + String(error && error.message ? error.message : error)
        };
      }
      const callId = globalThis.crypto.randomUUID();
      inFlight.add(callId);
      try {
        let batch;
        try {
          const request = {
            calls: [{ type: 'tool-call', id: callId, name: normalized.name, arguments: normalized.arguments }],
            signal: new AbortController().signal
          };
          if (agent) request.agent = agent;
          batch = await ctx.tools.execute(request);
        } catch (error) {
          return {
            state,
            executed,
            action: 'none',
            error: 'RETRY_FAILED:' + String(error && error.message ? error.message : error)
          };
        }
        const list = batch && Array.isArray(batch.results) ? batch.results : [];
        const hit = list.find((entry) => entry && entry.callId === callId && entry.result);
        if (!hit) return { state, executed, action: 'none', error: 'RETRY_NO_RESULT' };
        const item = hit.result;
        let failureKind = extractFailureKind(item.value);
        if (!failureKind) failureKind = extractFailureKind(item);
        if (!failureKind) failureKind = item.isError === true ? 'other' : 'none';
        const outcome = {
          call: { id: callId, name: normalized.name, arguments: normalized.arguments },
          failureKind,
          result: item.value
        };
        const decision = recordToolOutcome(state, outcome, tmax);
        state = decision.state;
        sessions.set(sessionId, state);
        executed += 1;
        if (decision.action === 'retry' && decision.retryCall) {
          call = decision.retryCall;
          continue;
        }
        return { state, executed, action: decision.action };
      } finally {
        inFlight.delete(callId);
      }
    }
    return { state, executed, action: state.active ? 'continue' : 'stop_exploration' };
  }

  async function applyOutcome(sessionId, outcome, agent) {
    if (tmax === null) {
      return { ok: false, error: 'INVALID_TMAX_CONFIG', configName: 'tmax' };
    }
    const decision = recordToolOutcome(getState(sessionId), outcome, tmax);
    sessions.set(sessionId, decision.state);
    if (decision.action === 'retry' && decision.retryCall) {
      const run = await executeRetries(sessionId, decision.state, decision.retryCall, agent);
      sessions.set(sessionId, run.state);
      const stateSnapshot = snapshot(run.state);
      if (run.error) {
        return { ok: false, error: run.error, action: 'none', retried: run.executed, state: stateSnapshot };
      }
      return { ok: true, action: run.action, retried: run.executed, state: stateSnapshot };
    }
    return { ok: true, action: decision.action, retried: 0, state: snapshot(decision.state) };
  }

  ctx.tools.register({
    name: CONTROL_TOOL_NAME,
    description: 'Host-level ReAct tool-loop controller for bounded retry, parse/format failure evidence exclusion and Tmax stop. Actions: before-call, record-result, status.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['before-call', 'record-result', 'status'] },
        sessionId: { type: 'string' },
        call: { type: ['object', 'string'] },
        failureKind: { type: 'string', enum: ['none', 'parse', 'format', 'other'] },
        result: {}
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (tmax === null) {
        return { ok: false, error: 'INVALID_TMAX_CONFIG', configName: 'tmax' };
      }
      const action = args ? args.action : null;
      const sessionId = resolveSessionId(args, exec);
      if (action === 'status') {
        return { ok: true, ...snapshot(getState(sessionId)) };
      }
      if (action === 'before-call') {
        const decision = beforeToolCall(getState(sessionId), tmax);
        sessions.set(sessionId, decision.state);
        return {
          ok: true,
          allow: decision.allow,
          action: decision.action,
          state: snapshot(decision.state)
        };
      }
      if (action === 'record-result') {
        if (!FAILURE_KINDS.includes(args.failureKind)) throw new Error('INVALID_FAILURE_KIND');
        const call = normalizeCall(args.call);
        const outcome = { call, failureKind: args.failureKind, result: args.result };
        return await applyOutcome(sessionId, outcome, exec && exec.agent ? exec.agent : null);
      }
      throw new Error('UNKNOWN_ACTION');
    }
  });

  if (tmax !== null) {
    ctx.on('agent/created', (payload) => {
      if (!payload || !payload.agent) return;
      const agent = payload.agent;
      const sessionId = agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0
        ? agent.session.id
        : (typeof agent.id === 'string' && agent.id.length > 0 ? agent.id : null);
      if (sessionId) agents.set(sessionId, agent);
    }, { global: true });

    ctx.on('session/event', (session, event) => {
      if (!session || typeof session.id !== 'string' || session.id.length === 0 || !isRecord(event)) return;
      const sessionId = session.id;
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        sessions.delete(sessionId);
        return;
      }
      const outcome = extractLiveOutcome(event);
      if (!outcome || outcome.call.name === CONTROL_TOOL_NAME) return;
      if (outcome.call.id && inFlight.has(outcome.call.id)) return;
      const job = applyOutcome(sessionId, outcome, agents.get(sessionId) || null);
      job.catch(() => {});
    }, { global: true });
  }

  ctx.effect(() => () => {
    sessions.clear();
    agents.clear();
    inFlight.clear();
  });
  return;
}
