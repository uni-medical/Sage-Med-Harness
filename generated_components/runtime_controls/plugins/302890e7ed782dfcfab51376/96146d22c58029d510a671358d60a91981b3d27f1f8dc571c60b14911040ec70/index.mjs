// LOCKED: false
export const name = 'wrong-request-run-cancellation';
export const inject = ['tools'];
export const TOOL_NAME = 'wrongRequestRunCancellation';

const ACTIVE = 'active';
const CANCELLED = 'cancelled';
const CANCEL_REASON = 'too-many-wrong-requests';

function invalidPolicy(message) {
  return { valid: false, policy: null, missing: [], error: message };
}

export function parseJsonValue(value, fieldName = 'value') {
  if (typeof value === 'string') {
    try {
      return { ok: true, value: JSON.parse(value) };
    } catch (error) {
      return { ok: false, error: fieldName + ' 不是有效 JSON: ' + (error && error.message ? error.message : String(error)) };
    }
  }
  if (value !== null && typeof value === 'object') {
    return { ok: true, value };
  }
  return { ok: false, error: fieldName + ' 必须是对象或 JSON 字符串' };
}

export function normaliseCancelThreshold(raw) {
  if (raw === undefined || raw === null) {
    return { valid: true, policy: null, missing: ['cancelThreshold'], error: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return invalidPolicy('cancelThreshold 必须是对象');
  }
  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      return invalidPolicy('cancelThreshold.enabled 必须是布尔值');
    }
    enabled = raw.enabled;
  }
  const missing = [];
  let maxWrongRequests = null;
  if (raw.maxWrongRequests === undefined || raw.maxWrongRequests === null) {
    missing.push('maxWrongRequests');
  } else if (typeof raw.maxWrongRequests !== 'number' || !Number.isInteger(raw.maxWrongRequests) || raw.maxWrongRequests < 1) {
    return invalidPolicy('cancelThreshold.maxWrongRequests 必须是大于等于 1 的整数');
  } else {
    maxWrongRequests = raw.maxWrongRequests;
  }
  let countKinds = null;
  if (raw.countKinds === undefined || raw.countKinds === null) {
    missing.push('countKinds');
  } else {
    if (!Array.isArray(raw.countKinds) || raw.countKinds.length < 1) {
      return invalidPolicy('cancelThreshold.countKinds 必须是非空字符串数组');
    }
    if (raw.countKinds.some((item) => typeof item !== 'string' || item.length === 0)) {
      return invalidPolicy('cancelThreshold.countKinds 只能包含非空字符串');
    }
    countKinds = Array.from(new Set(raw.countKinds));
  }
  if (missing.length > 0) {
    return { valid: true, policy: null, missing, error: null };
  }
  return { valid: true, policy: { enabled, maxWrongRequests, countKinds }, missing: [], error: null };
}

function clonePolicy(policy) {
  if (policy === null) return null;
  return {
    enabled: policy.enabled,
    maxWrongRequests: policy.maxWrongRequests,
    countKinds: Array.from(policy.countKinds)
  };
}

export function cloneRunStatus(run) {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    status: run.status,
    wrongRequestCount: run.wrongRequestCount,
    receivedRequestCount: run.receivedRequestCount,
    policy: clonePolicy(run.policy),
    missingConfiguration: Array.from(run.missingConfiguration),
    cancelReason: run.cancelReason
  };
}

export function createRunState(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '输入必须是对象' };
  }
  if (typeof input.runId !== 'string' || input.runId.length === 0) {
    return { ok: false, error: 'runId 必须是非空字符串' };
  }
  let sessionId = null;
  if (input.sessionId !== undefined && input.sessionId !== null) {
    if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) {
      return { ok: false, error: 'sessionId 必须是非空字符串或 null' };
    }
    sessionId = input.sessionId;
  }
  const normalized = normaliseCancelThreshold(input.cancelThreshold);
  if (!normalized.valid) {
    return { ok: false, error: normalized.error };
  }
  return {
    ok: true,
    run: {
      runId: input.runId,
      sessionId,
      status: ACTIVE,
      wrongRequestCount: 0,
      receivedRequestCount: 0,
      policy: normalized.policy,
      missingConfiguration: normalized.missing,
      cancelReason: null
    }
  };
}

export function applyRequestResult(run, requestResult) {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) {
    return { ok: false, error: 'run 状态必须是对象' };
  }
  if (requestResult === null || typeof requestResult !== 'object' || Array.isArray(requestResult)) {
    return { ok: false, error: 'requestResult 必须是对象' };
  }
  if (typeof requestResult.kind !== 'string' || requestResult.kind.length === 0) {
    return { ok: false, error: 'requestResult.kind 必须是非空字符串' };
  }
  const current = cloneRunStatus(run);
  if (current.status !== ACTIVE) {
    return { ok: true, accepted: false, cancelledNow: false, reason: 'run-cancelled', run: current };
  }
  current.receivedRequestCount += 1;
  const policy = current.policy;
  const matches = policy !== null && policy.countKinds.includes(requestResult.kind);
  if (matches) {
    current.wrongRequestCount += 1;
  }
  let cancelledNow = false;
  let reason = null;
  if (matches && policy !== null && policy.enabled && current.wrongRequestCount >= policy.maxWrongRequests) {
    current.status = CANCELLED;
    current.cancelReason = CANCEL_REASON;
    cancelledNow = true;
    reason = CANCEL_REASON;
  }
  return { ok: true, accepted: true, cancelledNow, reason, run: current };
}

export function isRunOpen(run) {
  return run !== null && typeof run === 'object' && run.status === ACTIVE;
}

export function gateRun(run, phase = 'request') {
  const allowed = isRunOpen(run);
  const normalizedPhase = phase === 'round' ? 'round' : 'request';
  let reason = null;
  if (!allowed) {
    reason = run !== null && typeof run === 'object' && run.status === CANCELLED ? 'run-cancelled' : 'run-not-active';
  }
  return { allowed, phase: normalizedPhase, reason };
}

export function apply(ctx, config = {}) {
  const runs = new Map();
  const agentsBySession = new Map();
  const notifiedAgents = new Set();

  let configThreshold = null;
  let configThresholdError = null;
  if (config !== null && typeof config === 'object' && config.cancelThreshold !== undefined && config.cancelThreshold !== null) {
    const configParse = parseJsonValue(config.cancelThreshold, 'config.cancelThreshold');
    if (configParse.ok) {
      configThreshold = configParse.value;
    } else {
      configThresholdError = configParse.error;
    }
  }

  const requestAgentCancel = (agent) => {
    if (!agent || typeof agent.cancel !== 'function' || notifiedAgents.has(agent)) return;
    notifiedAgents.add(agent);
    try {
      const result = agent.cancel();
      if (result && typeof result.catch === 'function') {
        result.catch(() => {});
      }
    } catch (error) {}
  };

  const cancelAgentsForRun = (run, execAgent) => {
    if (run.sessionId !== null) {
      const agents = agentsBySession.get(run.sessionId);
      if (agents) {
        for (const agent of agents) {
          requestAgentCancel(agent);
        }
      }
    }
    if (execAgent) {
      const execSessionId = execAgent.id ?? (execAgent.session && execAgent.session.id) ?? null;
      if (run.sessionId === null || execSessionId === run.sessionId) {
        requestAgentCancel(execAgent);
      }
    }
  };

  ctx.on('agent/created', (payload) => {
    const agent = payload && payload.agent;
    if (!agent) return;
    const sessionId = agent.id ?? (agent.session && agent.session.id) ?? null;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    let agents = agentsBySession.get(sessionId);
    if (!agents) {
      agents = new Set();
      agentsBySession.set(sessionId, agents);
    }
    agents.add(agent);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return;
    const sessionId = session.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
    let hasCancelled = false;
    for (const run of runs.values()) {
      if (run.sessionId === sessionId && run.status === CANCELLED) {
        hasCancelled = true;
        break;
      }
    }
    if (!hasCancelled) return;
    const agents = agentsBySession.get(sessionId);
    if (agents) {
      for (const agent of agents) {
        requestAgentCancel(agent);
      }
    }
  }, { global: true });

  ctx.effect(() => () => {
    runs.clear();
    agentsBySession.clear();
    notifiedAgents.clear();
  });

  const execute = async (args, exec) => {
    if (!args || typeof args !== 'object') return { ok: false, error: 'args 必须是对象' };
    const action = args.action;
    const runId = args.runId;
    if (typeof runId !== 'string' || runId.length === 0) return { ok: false, error: 'runId 必须是非空字符串' };

    if (action === 'startRun') {
      if (runs.has(runId)) return { ok: false, error: 'runId 已存在，不能重置运行状态' };
      let rawThreshold = null;
      if (args.cancelThreshold === undefined || args.cancelThreshold === null) {
        if (configThresholdError) return { ok: false, error: configThresholdError };
        rawThreshold = configThreshold;
      } else {
        const thresholdParse = parseJsonValue(args.cancelThreshold, 'cancelThreshold');
        if (!thresholdParse.ok) return { ok: false, error: thresholdParse.error };
        rawThreshold = thresholdParse.value;
      }
      let sessionId = args.sessionId;
      if (sessionId === undefined || sessionId === null) {
        sessionId = exec && exec.agent ? (exec.agent.id ?? (exec.agent.session && exec.agent.session.id) ?? null) : null;
      }
      const created = createRunState({ runId, sessionId, cancelThreshold: rawThreshold });
      if (!created.ok) return created;
      runs.set(runId, created.run);
      return { ...cloneRunStatus(created.run), ok: true };
    }

    const existing = runs.get(runId);
    if (!existing) return { ok: false, error: '未找到 runId' };

    if (action === 'recordRequestResult') {
      const resultParse = parseJsonValue(args.requestResult, 'requestResult');
      if (!resultParse.ok) return { ok: false, error: resultParse.error };
      const application = applyRequestResult(existing, resultParse.value);
      if (!application.ok) return application;
      runs.set(runId, application.run);
      if (application.cancelledNow) {
        cancelAgentsForRun(application.run, exec && exec.agent ? exec.agent : null);
      }
      return {
        ...cloneRunStatus(application.run),
        ok: true,
        accepted: application.accepted,
        cancelledNow: application.cancelledNow,
        reason: application.reason
      };
    }

    if (action === 'checkRequest' || action === 'checkRound') {
      const phase = action === 'checkRound' ? 'round' : 'request';
      const gate = gateRun(existing, phase);
      return { ...cloneRunStatus(existing), ok: true, allowed: gate.allowed, phase: gate.phase, reason: gate.reason };
    }

    if (action === 'getRunStatus') {
      return { ...cloneRunStatus(existing), ok: true };
    }

    return { ok: false, error: '未知 action' };
  };

  ctx.tools.register({
    name: TOOL_NAME,
    description: '模型-病例运行的错误请求累计与取消门控。recordRequestResult 按显式 cancelThreshold 的 maxWrongRequests 与 countKinds 累计，达到后置为 cancelled 并取消关联宿主 Agent；后续 checkRequest 与 checkRound 返回 allowed:false。未配置阈值或 enabled:false 时继续。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['startRun', 'recordRequestResult', 'checkRequest', 'checkRound', 'getRunStatus'] },
        runId: { type: 'string' },
        sessionId: { type: ['string', 'null'] },
        cancelThreshold: { type: ['object', 'string', 'null'] },
        requestResult: { type: ['object', 'string', 'null'] }
      },
      required: ['action', 'runId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute
  });
}
