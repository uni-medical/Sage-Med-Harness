// LOCKED: false
export const name = 'tcc-threshold-accept-stop';
export const inject = ['tools'];

const DEFAULT_TH = 2;
const OUTCOME_TAG = 'medTccThreshold.candidateOutcome';
const KEY_SEP = String.fromCharCode(31);

function isFinite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function relativeFinalTccError(predictedFinalTcc, observedFinalTcc) {
  if (!isFinite(predictedFinalTcc) || !isFinite(observedFinalTcc)) return null;
  if (predictedFinalTcc < 0 || observedFinalTcc <= 0) return null;
  return (Math.abs(predictedFinalTcc - observedFinalTcc) / observedFinalTcc) * 100;
}

function validateCandidate(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return '候选输入必须是对象';
  if (typeof candidate.searchId !== 'string' || candidate.searchId.length === 0) return 'searchId 必须是非空字符串';
  if (typeof candidate.candidateId !== 'string' || candidate.candidateId.length === 0) return 'candidateId 必须是非空字符串';
  if (!isFinite(candidate.predictedFinalTcc) || candidate.predictedFinalTcc < 0) return 'predictedFinalTcc 必须是 >= 0 的有限数值';
  if (!isFinite(candidate.observedFinalTcc) || candidate.observedFinalTcc <= 0) return 'observedFinalTcc 必须是 > 0 的有限数值';
  if (typeof candidate.hardTargetSatisfied !== 'boolean') return 'hardTargetSatisfied 必须是布尔值';
  return null;
}

export function createSearchState(searchId, thresholdPercent = DEFAULT_TH) {
  if (typeof searchId !== 'string' || searchId.length === 0) throw new Error('searchId 必须是非空字符串');
  if (!isFinite(thresholdPercent) || thresholdPercent <= 0) throw new Error('thresholdPercent 必须是 > 0 的有限数值');
  return {
    searchId,
    thresholdPercent,
    stopped: false,
    accepted: false,
    acceptedCandidate: null,
    best: null,
    evaluatedCount: 0
  };
}

export function evaluateCandidate(state, candidate, options = {}) {
  const invalid = validateCandidate(candidate);
  if (invalid) return { state: state ?? null, decision: { ok: false, error: invalid } };
  let base = state;
  if (base === null) {
    const thresholdPercent = options?.thresholdPercent ?? DEFAULT_TH;
    try {
      base = createSearchState(candidate.searchId, thresholdPercent);
    } catch (error) {
      return { state: null, decision: { ok: false, error: error.message } };
    }
  } else if (base.searchId !== candidate.searchId) {
    return { state: base, decision: { ok: false, error: 'searchId 与已有搜索状态不匹配' } };
  }

  const predicted = candidate.predictedFinalTcc;
  const observed = candidate.observedFinalTcc;
  const absDiff = Math.abs(predicted - observed);
  const relativeError = relativeFinalTccError(predicted, observed);
  const withinThreshold = relativeError !== null && absDiff * 100 <= base.thresholdPercent * observed;
  const hardTargetSatisfied = candidate.hardTargetSatisfied;
  const ruleEnabled = options?.ruleEnabled !== false;

  if (!ruleEnabled) {
    return {
      state,
      decision: {
        ok: true, ruleEnabled: false, searchId: candidate.searchId, candidateId: candidate.candidateId,
        relativeError, thresholdPercent: base.thresholdPercent, withinThreshold, hardTargetSatisfied,
        accepted: false, shouldStop: base?.stopped === true, alreadyStopped: base?.stopped === true,
        retainedBest: false, best: base?.best ?? null, acceptedCandidate: base?.acceptedCandidate ?? null
      }
    };
  }

  if (base.stopped) {
    return {
      state: base,
      decision: {
        ok: true, ruleEnabled: true, searchId: candidate.searchId, candidateId: candidate.candidateId,
        relativeError, thresholdPercent: base.thresholdPercent, withinThreshold, hardTargetSatisfied,
        accepted: false, shouldStop: true, alreadyStopped: true, retainedBest: false,
        best: base.best, acceptedCandidate: base.acceptedCandidate
      }
    };
  }

  const valid = hardTargetSatisfied === true;
  const accepted = valid && withinThreshold;
  const entry = {
    candidateId: candidate.candidateId,
    predictedFinalTcc: predicted,
    observedFinalTcc: observed,
    relativeError,
    hardTargetSatisfied: true
  };
  let best = base.best;
  let retainedBest = false;
  if (valid && (best === null || relativeError < best.relativeError)) {
    best = entry;
    retainedBest = true;
  }
  const nextState = {
    searchId: base.searchId,
    thresholdPercent: base.thresholdPercent,
    stopped: accepted,
    accepted,
    acceptedCandidate: accepted ? entry : null,
    best,
    evaluatedCount: base.evaluatedCount + 1
  };
  return {
    state: nextState,
    decision: {
      ok: true, ruleEnabled: true, searchId: candidate.searchId, candidateId: candidate.candidateId,
      relativeError, thresholdPercent: base.thresholdPercent, withinThreshold, hardTargetSatisfied,
      accepted, shouldStop: accepted, alreadyStopped: false, retainedBest,
      best, acceptedCandidate: nextState.acceptedCandidate
    }
  };
}

export function gateStatus(state, searchId) {
  if (!state) {
    return {
      searchId: searchId ?? null, stopped: false, accepted: false, shouldStop: false,
      continueSearch: true, best: null, acceptedCandidate: null, evaluatedCount: 0
    };
  }
  return {
    searchId: state.searchId, stopped: state.stopped, accepted: state.accepted,
    shouldStop: state.stopped, continueSearch: !state.stopped,
    best: state.best, acceptedCandidate: state.acceptedCandidate, evaluatedCount: state.evaluatedCount
  };
}

function toSessionKey(session) {
  if (typeof session === 'string' && session.length > 0) return 'shared';
  const id = session?.id ?? session?.sessionId;
  if (typeof id === 'string' && id.length > 0) return 'shared';
  return 'default';
}

function entryKey(sessionKey, part) {
  return sessionKey + KEY_SEP + part;
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const obj = JSON.parse(value);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    return null;
  } catch {
    return null;
  }
}

function contentObject(message) {
  if (!message || message.isError === true) return null;
  const content = message.content;
  if (typeof content === 'string') return parseObject(content);
  if (Array.isArray(content)) {
    const text = content.map(part => typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')).join('');
    return parseObject(text);
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return parseObject(content.text);
    return content;
  }
  return null;
}

function dispose(handle) {
  if (typeof handle === 'function') handle();
  else if (handle && typeof handle.dispose === 'function') handle.dispose();
}

export function apply(ctx, config = {}) {
  const ruleEnabled = config?.enabled !== false;
  const thresholdPercent = config?.thresholdPercent ?? DEFAULT_TH;
  if (!isFinite(thresholdPercent) || thresholdPercent <= 0) {
    throw new Error('medTccThreshold: config.thresholdPercent 必须是 > 0 的有限数值');
  }

  const states = new Map();
  const pendingCalls = new Map();

  function processCandidate(session, candidate) {
    const sessionKey = toSessionKey(session);
    const searchId = candidate?.searchId;
    const key = typeof searchId === 'string' && searchId.length > 0 ? entryKey(sessionKey, searchId) : null;
    const previous = key ? (states.get(key) ?? null) : null;
    const evaluated = evaluateCandidate(previous, candidate, { ruleEnabled, thresholdPercent });
    if (!evaluated.decision.ok) return evaluated.decision;
    if (ruleEnabled && key && evaluated.state) states.set(key, evaluated.state);
    if (evaluated.decision.accepted) {
      const payload = {
        searchId: evaluated.decision.searchId,
        candidateId: evaluated.decision.candidateId,
        relativeError: evaluated.decision.relativeError,
        thresholdPercent: evaluated.decision.thresholdPercent,
        acceptedCandidate: evaluated.decision.acceptedCandidate,
        best: evaluated.decision.best
      };
      ctx.emit('medTccThreshold/accepted', payload);
      ctx.emit('medTccThreshold/stopSearch', payload);
    }
    return evaluated.decision;
  }

  function readStatus(session, searchId) {
    if (typeof searchId !== 'string' || searchId.length === 0) throw new Error('searchId 必须是非空字符串');
    return gateStatus(states.get(entryKey(toSessionKey(session), searchId)) ?? null, searchId);
  }

  function clearStates(request = {}) {
    const sessionKey = toSessionKey(request?.session);
    const searchId = request?.searchId;
    if (typeof searchId === 'string' && searchId.length > 0) {
      states.delete(entryKey(sessionKey, searchId));
      if (sessionKey === 'default') states.delete(entryKey('shared', searchId));
      return { cleared: true };
    }
    const prefix = sessionKey + KEY_SEP;
    for (const key of Array.from(states.keys())) if (key.startsWith(prefix)) states.delete(key);
    for (const key of Array.from(pendingCalls.keys())) if (key.startsWith(prefix)) pendingCalls.delete(key);
    return { cleared: true };
  }

  ctx.provide('medTccThreshold', {
    evaluate(request = {}) { return processCandidate(request?.session, request?.candidate ?? request); },
    status(request = {}) { return readStatus(request?.session, request?.searchId); },
    clear(request = {}) { return clearStates(request); }
  });

  ctx.tools.register({
    name: 'medTccThresholdEvaluate',
    description: '评估已完成整段观察期前向仿真的候选：计算相对最终 TCC 误差；误差不超过预设阈值且硬性修改目标预检通过时接受该候选并发出终止后续搜索信号，否则继续搜索并在有效时保留最低误差候选。',
    parameters: {
      type: 'object',
      properties: {
        searchId: { type: 'string', description: '搜索标识' },
        candidateId: { type: 'string', description: '候选方案标识' },
        predictedFinalTcc: { type: 'number', description: '合成状态中的预测最终 TCC' },
        observedFinalTcc: { type: 'number', description: '合成状态中的观测最终 TCC，须大于 0' },
        hardTargetSatisfied: { type: 'boolean', description: '硬性修改目标预检是否通过' }
      },
      required: ['searchId', 'candidateId', 'predictedFinalTcc', 'observedFinalTcc', 'hardTargetSatisfied']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const decision = processCandidate(exec?.agent?.session, args);
      if (!decision.ok) throw new Error(decision.error);
      return decision;
    }
  });

  ctx.tools.register({
    name: 'medTccThresholdGate',
    description: '查询指定搜索是否因接受候选而应停止后续提案生成与前向仿真，并返回迄今最低误差有效候选状态。',
    parameters: {
      type: 'object',
      properties: {
        searchId: { type: 'string', description: '搜索标识' }
      },
      required: ['searchId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => readStatus(exec?.agent?.session, args?.searchId)
  });

  function onSessionEvent(session, event) {
    const type = event?.type;
    const data = event?.data ?? {};
    const sessionKey = toSessionKey(session);
    if (type === 'tool/call') {
      const callId = data.callId ?? data.id;
      if (typeof callId !== 'string' || callId.length === 0) return;
      pendingCalls.set(entryKey(sessionKey, 'call:' + callId), {
        toolName: typeof data.name === 'string' ? data.name : (typeof data.toolName === 'string' ? data.toolName : ''),
        args: parseObject(data.arguments)
      });
      if (pendingCalls.size > 500) {
        const firstKey = pendingCalls.keys().next().value;
        if (firstKey !== undefined) pendingCalls.delete(firstKey);
      }
      return;
    }
    if (type !== 'tool/result') return;
    const message = data.message ?? data;
    const callId = message?.toolCallId ?? data.toolCallId ?? data.callId;
    if (typeof callId !== 'string' || callId.length === 0) return;
    const key = entryKey(sessionKey, 'call:' + callId);
    const call = pendingCalls.get(key) ?? null;
    pendingCalls.delete(key);
    if (message?.isError === true || data.isError === true) return;
    const resultObj = contentObject(message);
    const argsObj = call?.args ?? null;
    const hasTag = resultObj?.kind === OUTCOME_TAG || argsObj?.kind === OUTCOME_TAG;
    if (!hasTag) return;
    const toolName = call?.toolName ?? '';
    if (toolName === 'medTccThresholdEvaluate' || toolName === 'medTccThresholdGate') return;
    const candidate = {
      searchId: resultObj?.searchId ?? argsObj?.searchId,
      candidateId: resultObj?.candidateId ?? argsObj?.candidateId,
      predictedFinalTcc: resultObj?.predictedFinalTcc ?? argsObj?.predictedFinalTcc,
      observedFinalTcc: resultObj?.observedFinalTcc ?? argsObj?.observedFinalTcc,
      hardTargetSatisfied: resultObj?.hardTargetSatisfied ?? argsObj?.hardTargetSatisfied
    };
    try {
      processCandidate(session, candidate);
    } catch {
    }
  }

  const off = ctx.on('session/event', onSessionEvent);
  ctx.effect(() => () => {
    states.clear();
    pendingCalls.clear();
    dispose(off);
  });
}
