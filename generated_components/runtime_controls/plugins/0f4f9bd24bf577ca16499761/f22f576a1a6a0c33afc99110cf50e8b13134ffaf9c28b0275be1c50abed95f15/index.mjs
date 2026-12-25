// LOCKED: false
export const name = 'loc-conflict-route';
export const inject = ['tools'];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function candidateKey(candidate) {
  if (isNonEmptyString(candidate)) return `sentence:${candidate}`;
  if (Array.isArray(candidate) && candidate.length > 0) {
    for (const sentence of candidate) {
      if (!isNonEmptyString(sentence)) throw new Error('候选集合只能包含非空字符串句');
    }
    const unique = Array.from(new Set(candidate)).sort();
    return `set:${JSON.stringify(unique)}`;
  }
  throw new Error('候选必须是非空字符串或非空字符串数组');
}

function validateRoutingState(state) {
  if (!state || typeof state !== 'object') throw new Error('定位路由状态必须是对象');
  if (!isNonEmptyString(state.x)) throw new Error('原始输入 x 必须是非空字符串');
  candidateKey(state.s1);
  candidateKey(state.s2);
  if (typeof state.r1 !== 'string' || typeof state.r2 !== 'string') throw new Error('推理链 r1/r2 必须是字符串');
  if (typeof state.c1 !== 'number' || !Number.isFinite(state.c1) || state.c1 < 0 || state.c1 > 1) throw new Error('置信分 c1 必须在 [0,1]');
  if (typeof state.c2 !== 'number' || !Number.isFinite(state.c2) || state.c2 < 0 || state.c2 > 1) throw new Error('置信分 c2 必须在 [0,1]');
  return state;
}

export async function routeLocationCandidates(state, options = {}, callArbitration) {
  validateRoutingState(state);
  const routingEnabled = options?.routingEnabled !== false;
  if (candidateKey(state.s1) === candidateKey(state.s2)) {
    return { status: 'consensus', result: state.s1, arbitrationCalled: false, arbitrationPayload: null };
  }
  if (!routingEnabled) {
    return { status: 'disabled', result: null, arbitrationCalled: false, arbitrationPayload: null };
  }
  if (typeof callArbitration !== 'function') {
    return { status: 'blocked', result: null, arbitrationCalled: false, arbitrationPayload: null, reason: 'missing-arbitrate' };
  }
  const payload = {
    input: state.x,
    candidateSets: { s1: state.s1, s2: state.s2 },
    traces: { r1: state.r1, r2: state.r2 },
    confidenceScores: { c1: state.c1, c2: state.c2 }
  };
  let arbitrated;
  try {
    arbitrated = await callArbitration(payload);
  } catch (error) {
    return {
      status: 'blocked',
      result: null,
      arbitrationCalled: true,
      arbitrationPayload: payload,
      reason: 'arbitration-failed',
      detail: error?.message ?? String(error)
    };
  }
  try {
    candidateKey(arbitrated);
  } catch {
    return {
      status: 'blocked',
      result: null,
      arbitrationCalled: true,
      arbitrationPayload: payload,
      reason: 'arbitration-invalid-candidate'
    };
  }
  return { status: 'arbitrated', result: arbitrated, arbitrationCalled: true, arbitrationPayload: payload };
}

function copyCandidate(candidate) {
  return Array.isArray(candidate) ? Array.from(candidate) : candidate;
}

function copyState(state) {
  return {
    x: state.x,
    s1: copyCandidate(state.s1),
    s2: copyCandidate(state.s2),
    r1: state.r1,
    r2: state.r2,
    c1: state.c1,
    c2: state.c2
  };
}

function idleOutcome() {
  return { status: 'idle', result: null, arbitrationCalled: false, arbitrationPayload: null };
}

export function apply(ctx, config = {}) {
  const routingEnabled = config?.routingEnabled !== false;
  let arbiter = typeof config?.arbitrate === 'function' ? config.arbitrate : null;
  const sessions = new Map();

  function ensure(sessionId) {
    let run = sessions.get(sessionId);
    if (!run) {
      run = { pending: null, inFlight: null, outcome: null };
      sessions.set(sessionId, run);
    }
    return run;
  }

  function stage(sessionId, state) {
    if (!isNonEmptyString(sessionId)) throw new Error('会话 id 必须是非空字符串');
    validateRoutingState(state);
    const run = ensure(sessionId);
    if (run.inFlight || run.pending) {
      return { accepted: false, reason: run.inFlight ? 'routing-in-flight' : 'routing-pending' };
    }
    run.pending = copyState(state);
    return { accepted: true, sessionId };
  }

  async function resolve(sessionId) {
    if (!isNonEmptyString(sessionId)) throw new Error('会话 id 必须是非空字符串');
    const run = ensure(sessionId);
    if (run.inFlight) return run.inFlight;
    if (!run.pending) return run.outcome ?? idleOutcome();
    const state = run.pending;
    run.pending = null;
    const task = routeLocationCandidates(state, { routingEnabled }, arbiter).then((outcome) => {
      run.outcome = outcome;
      return outcome;
    });
    run.inFlight = task;
    try {
      return await task;
    } finally {
      if (run.inFlight === task) run.inFlight = null;
    }
  }

  function getOutcome(sessionId) {
    if (!isNonEmptyString(sessionId)) throw new Error('会话 id 必须是非空字符串');
    return ensure(sessionId).outcome ?? idleOutcome();
  }

  function clear(sessionId) {
    if (isNonEmptyString(sessionId)) sessions.delete(sessionId);
  }

  function setArbiter(fn) {
    if (fn !== null && typeof fn !== 'function') throw new Error('仲裁回调必须是函数或 null');
    const previous = arbiter;
    arbiter = fn;
    return previous;
  }

  const service = { stage, resolve, getOutcome, clear, setArbiter };
  ctx.provide('locConflictRoute', service);

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return;
    const sessionId = session?.id;
    if (!isNonEmptyString(sessionId)) return;
    const run = sessions.get(sessionId);
    if (!run?.pending) return;
    resolve(sessionId).catch(() => {
      const current = ensure(sessionId);
      current.outcome = {
        status: 'blocked',
        result: null,
        arbitrationCalled: false,
        arbitrationPayload: null,
        reason: 'internal-route-error'
      };
    });
  }, { global: true });

  ctx.effect(() => () => {
    sessions.clear();
  });

  const candidateSchema = {
    oneOf: [
      { type: 'string' },
      { type: 'array', items: { type: 'string' } }
    ]
  };

  ctx.tools.register({
    name: 'locConflictRoute',
    description: '提交定位候选对并执行冲突路由。候选相等时直接采用一致候选；冲突时在门控启用且宿主提供仲裁回调时仅调用一次定位仲裁。带 agent 会话时暂存候选并由 session/event 的 turn/end 触发路由；无会话裸调立即返回隔离结果。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'string', description: '原始抽象输入文本' },
        s1: { ...candidateSchema, description: '第一份定位候选句或候选句集合' },
        s2: { ...candidateSchema, description: '第二份定位候选句或候选句集合' },
        r1: { type: 'string', description: '第一份候选的推理链' },
        r2: { type: 'string', description: '第二份候选的推理链' },
        c1: { type: 'number', minimum: 0, maximum: 1, description: '第一份候选的置信分' },
        c2: { type: 'number', minimum: 0, maximum: 1, description: '第二份候选的置信分' }
      },
      required: ['x', 's1', 's2', 'r1', 'r2', 'c1', 'c2']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const state = {
        x: args?.x,
        s1: args?.s1,
        s2: args?.s2,
        r1: args?.r1,
        r2: args?.r2,
        c1: args?.c1,
        c2: args?.c2
      };
      const sessionId = exec?.agent?.session?.id;
      if (isNonEmptyString(sessionId)) return stage(sessionId, state);
      return await routeLocationCandidates(state, { routingEnabled }, arbiter);
    }
  });

  ctx.tools.register({
    name: 'locConflictRouteOutcome',
    description: '读取当前 agent 会话最近一次定位候选冲突路由结果。',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (_args, exec) => {
      const sessionId = exec?.agent?.session?.id;
      if (!isNonEmptyString(sessionId)) {
        return {
          status: 'blocked',
          result: null,
          arbitrationCalled: false,
          arbitrationPayload: null,
          reason: 'session-required'
        };
      }
      return getOutcome(sessionId);
    }
  });
}