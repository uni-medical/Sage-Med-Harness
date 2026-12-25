// LOCKED: false
export const name = 'three-stop-candidate-gate';
export const inject = ['tools'];

const STOPS_REQUIRED = 3;

export function createSessionState() {
  return { consecutiveCount: 0, firstStopObservation: null, triggerCount: 0 };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    throw new Error('observation 必须可 JSON 序列化');
  }
  if (typeof text !== 'string') throw new Error('observation 必须可 JSON 序列化');
  return JSON.parse(text);
}

function normaliseObservation(observation, triggerIndex) {
  if (observation === undefined || observation === null) {
    return { synthetic: true, kind: 'first-stop-rgb-placeholder', segmentIndex: triggerIndex + 1 };
  }
  return cloneJson(observation);
}

export function evaluateStopInference(state, inference, options = {}) {
  if (!isPlainObject(state)) throw new Error('state 必须为对象');
  const currentCount = state.consecutiveCount;
  if (!Number.isInteger(currentCount) || currentCount < 0) throw new Error('state.consecutiveCount 必须为非负整数');
  const triggerCount = state.triggerCount ?? 0;
  if (!Number.isInteger(triggerCount) || triggerCount < 0) throw new Error('state.triggerCount 必须为非负整数');
  if (!isPlainObject(options)) throw new Error('options 必须为对象');
  const enabled = options.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('options.enabled 必须为布尔值');
  if (!isPlainObject(inference)) throw new Error('inference 必须为对象');
  if (typeof inference.allStop !== 'boolean') throw new Error('inference.allStop 必须为布尔值');

  const unchangedState = {
    consecutiveCount: currentCount,
    firstStopObservation: state.firstStopObservation ?? null,
    triggerCount,
  };
  if (!enabled) {
    return {
      state: unchangedState,
      triggered: false,
      actions: [],
      candidate: null,
      consecutiveCount: unchangedState.consecutiveCount,
      firstStopObservation: unchangedState.firstStopObservation,
    };
  }
  if (!inference.allStop) {
    return {
      state: { consecutiveCount: 0, firstStopObservation: null, triggerCount },
      triggered: false,
      actions: [],
      candidate: null,
      consecutiveCount: 0,
      firstStopObservation: null,
    };
  }
  const firstStopObservation = currentCount === 0
    ? normaliseObservation(inference.observation, triggerCount)
    : (state.firstStopObservation ?? normaliseObservation(inference.observation, triggerCount));
  const nextCount = currentCount + 1;
  if (nextCount >= STOPS_REQUIRED) {
    return {
      state: { consecutiveCount: 0, firstStopObservation: null, triggerCount: triggerCount + 1 },
      triggered: true,
      actions: ['stop-robot', 'terminate-navigation-session', 'submit-verification-candidate'],
      candidate: { firstStopObservation },
      consecutiveCount: 0,
      firstStopObservation: null,
    };
  }
  return {
    state: { consecutiveCount: nextCount, firstStopObservation, triggerCount },
    triggered: false,
    actions: [],
    candidate: null,
    consecutiveCount: nextCount,
    firstStopObservation,
  };
}

function resolveSessionId(args, exec) {
  const agentSessionId = exec?.agent?.session?.id ?? exec?.agent?.id;
  if (typeof agentSessionId === 'string' && agentSessionId.length > 0) return agentSessionId;
  const fromArgs = args?.sessionId;
  if (typeof fromArgs === 'string' && fromArgs.trim().length > 0) return fromArgs;
  return null;
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('config.enabled 必须为布尔值');

  const states = new Map();
  const controlLog = new Map();
  const lastTriggerSeq = new Map();

  function forgetSession(sessionId) {
    states.delete(sessionId);
    controlLog.delete(sessionId);
    lastTriggerSeq.delete(sessionId);
  }

  function submit(sessionId, inference) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId 必须是非空字符串');
    }
    const previousState = states.get(sessionId) ?? createSessionState();
    const decision = evaluateStopInference(previousState, inference, { enabled });
    states.set(sessionId, decision.state);
    if (decision.triggered) {
      const seq = (lastTriggerSeq.get(sessionId) ?? 0) + 1;
      lastTriggerSeq.set(sessionId, seq);
      const outputs = [
        { sessionId, action: 'stop-robot', triggerSeq: seq },
        { sessionId, action: 'terminate-navigation-session', triggerSeq: seq },
        { sessionId, action: 'submit-verification-candidate', triggerSeq: seq, candidate: decision.candidate },
      ];
      const log = controlLog.get(sessionId) ?? [];
      for (const item of outputs) log.push(item);
      controlLog.set(sessionId, log);
      for (const item of outputs) ctx.emit('threeStopCandidateGate/control', item);
    }
    return {
      sessionId,
      enabled,
      triggered: decision.triggered,
      consecutiveCount: decision.consecutiveCount,
      actions: decision.actions.slice(),
      candidate: decision.candidate,
      firstStopObservation: decision.firstStopObservation,
    };
  }

  ctx.tools.register({
    name: 'threeStopCandidateGate.submitInference',
    description: '提交一次抽象导航推理输出（allStop 是否为全-stop，observation 为停点合成观测）。单次或非连续三次全-stop 不产生控制；仅连续三次全-stop 时依次触发停止执行端、终止导航会话并提交首停点候选。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选；当 exec.agent 没有会话标识时用于指定受控导航会话。' },
        inference: {
          type: 'object',
          properties: {
            allStop: { type: 'boolean', description: '本次推理输出是否为全-stop。' },
            observation: {},
          },
          required: ['allStop'],
        },
      },
      required: ['inference'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(args, exec);
      if (!sessionId) throw new Error('缺少会话标识：exec.agent 无会话时必须显式提供 sessionId');
      return submit(sessionId, args?.inference);
    },
  });

  const service = {
    submitInference(sessionId, inference) {
      return submit(sessionId, inference);
    },
    getState(sessionId) {
      const current = states.get(sessionId) ?? createSessionState();
      return {
        consecutiveCount: current.consecutiveCount,
        firstStopObservation: current.firstStopObservation,
        triggerCount: current.triggerCount,
      };
    },
    getControlOutputs(sessionId) {
      return (controlLog.get(sessionId) ?? []).map((item) => ({ ...item }));
    },
    reset(sessionId) {
      forgetSession(sessionId);
    },
  };
  ctx.provide('threeStopCandidateGate', service);

  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0 || !event || typeof event !== 'object') return;
    if (event.type === 'three-stop-candidate-gate/inference') {
      const payload = event.data ?? event.payload ?? event;
      const inference = payload?.inference ?? (isPlainObject(payload) && typeof payload.allStop === 'boolean' ? payload : null);
      if (inference !== null && inference !== undefined) {
        try {
          submit(sessionId, inference);
        } catch (error) {
          return;
        }
      }
      return;
    }
    if (event.type === 'session/closed' || event.type === 'session/deleted' || event.type === 'session/terminated') {
      forgetSession(sessionId);
    }
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    controlLog.clear();
    lastTriggerSeq.clear();
  });
}
