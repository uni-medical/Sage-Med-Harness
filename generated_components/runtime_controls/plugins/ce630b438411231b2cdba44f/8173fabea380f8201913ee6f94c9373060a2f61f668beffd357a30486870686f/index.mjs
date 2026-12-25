// LOCKED: false
export const name = 'gold-standard-tool-routing';
export const inject = ['tools'];

const CONTROL_TOOL = 'goldStandardRoutingControl';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(label + ' 必须是非空字符串');
  }
}

function validateGoldTrajectory(goldTrajectory) {
  if (!Array.isArray(goldTrajectory) || goldTrajectory.length === 0) {
    throw new Error('goldTrajectory 必须是非空工具名数组');
  }
  for (const toolName of goldTrajectory) {
    assertNonEmptyString(toolName, 'goldTrajectory 中的工具名');
  }
  return [...goldTrajectory];
}

function assertRoutingState(state) {
  if (!isPlainObject(state) || typeof state.enabled !== 'boolean' || !Array.isArray(state.goldTrajectory) || !Array.isArray(state.history)) {
    throw new Error('无效的路由状态');
  }
  validateGoldTrajectory(state.goldTrajectory);
  return state;
}

export function makeRoutingState(goldTrajectory, enabled) {
  const traj = validateGoldTrajectory(goldTrajectory);
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled 必须是布尔值');
  }
  return { enabled, goldTrajectory: traj, history: [] };
}

export function changeRoutingEnabled(state, enabled) {
  assertRoutingState(state);
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled 必须是布尔值');
  }
  return { ...state, enabled };
}

export function routeNextTool(state, autonomousTool) {
  assertRoutingState(state);
  assertNonEmptyString(autonomousTool, 'autonomousTool');
  const stepIndex = state.history.length;
  if (state.enabled && stepIndex < state.goldTrajectory.length) {
    return { stepIndex, toolName: state.goldTrajectory[stepIndex], source: 'gold', forced: true };
  }
  return { stepIndex, toolName: autonomousTool, source: 'autonomous', forced: false };
}

export function appendToolOutcome(state, decision, isError = false) {
  assertRoutingState(state);
  if (!isPlainObject(decision)) {
    throw new Error('decision 必须是对象');
  }
  assertNonEmptyString(decision.toolName, 'decision.toolName');
  if (typeof decision.stepIndex !== 'number' || decision.stepIndex !== state.history.length) {
    throw new Error('decision.stepIndex 必须等于当前工具调用历史长度');
  }
  if (typeof decision.source !== 'string' || (decision.source !== 'gold' && decision.source !== 'autonomous')) {
    throw new Error('decision.source 只能是 gold 或 autonomous');
  }
  if (decision.source === 'gold') {
    if (decision.stepIndex >= state.goldTrajectory.length || decision.toolName !== state.goldTrajectory[decision.stepIndex]) {
      throw new Error('金标准决策与参考轨迹不一致');
    }
  }
  return {
    ...state,
    history: [...state.history, {
      stepIndex: decision.stepIndex,
      toolName: decision.toolName,
      source: decision.source,
      isError: isError === true
    }]
  };
}

function parseToolArguments(raw) {
  if (raw === undefined) {
    return {};
  }
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      throw new Error('arguments 不是合法 JSON 字符串');
    }
  }
  if (!isPlainObject(value)) {
    throw new Error('arguments 必须是 JSON 对象或对象序列化字符串');
  }
  return value;
}

function resolveSessionId(args, exec) {
  const agentSessionId = exec?.agent?.session?.id;
  const explicit = typeof args?.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : null;
  if (typeof agentSessionId === 'string' && agentSessionId.length > 0) {
    if (explicit !== null && explicit !== agentSessionId) {
      return { ok: false, reason: 'sessionId 与当前 Agent 会话不一致' };
    }
    return { ok: true, id: agentSessionId };
  }
  if (explicit !== null) {
    return { ok: true, id: explicit };
  }
  return { ok: false, reason: '缺少会话标识 sessionId，且当前调用没有 Agent 会话' };
}

function summarize(sessionId, state) {
  const stepIndex = state.history.length;
  return {
    allowed: true,
    sessionId,
    exists: true,
    enabled: state.enabled,
    goldTrajectory: [...state.goldTrajectory],
    stepIndex,
    nextGoldTool: stepIndex < state.goldTrajectory.length ? state.goldTrajectory[stepIndex] : null,
    history: state.history.map((entry) => ({ ...entry }))
  };
}

function createControlTool(ctx, states) {
  return {
    name: CONTROL_TOOL,
    description: '金标准工具路由控制。配置参考工具轨迹并启停路由；在工具选择步骤用参考轨迹下一工具替代自主选择，传给目标工具的参数保持不变。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'setEnabled', 'step', 'status', 'reset'] },
        sessionId: { type: 'string' },
        enabled: { type: 'boolean' },
        goldTrajectory: { type: 'array', items: { type: 'string' }, minItems: 1 },
        autonomousTool: { type: 'string' },
        arguments: { type: ['object', 'string'] }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args?.action;
      if (!['configure', 'setEnabled', 'step', 'status', 'reset'].includes(action)) {
        throw new Error('action 不受支持');
      }
      const session = resolveSessionId(args, exec);
      if (!session.ok) {
        return { allowed: false, reason: session.reason };
      }
      const sessionId = session.id;
      if (action === 'configure') {
        if (!Array.isArray(args.goldTrajectory) || typeof args.enabled !== 'boolean') {
          throw new Error('configure 需要 goldTrajectory 数组与布尔 enabled');
        }
        const state = makeRoutingState(args.goldTrajectory, args.enabled);
        states.set(sessionId, state);
        return summarize(sessionId, state);
      }
      if (action === 'setEnabled') {
        const current = states.get(sessionId);
        if (!current) {
          return { allowed: false, reason: '该会话尚未配置金标准参考轨迹' };
        }
        if (typeof args.enabled !== 'boolean') {
          throw new Error('setEnabled 需要布尔 enabled');
        }
        const state = changeRoutingEnabled(current, args.enabled);
        states.set(sessionId, state);
        return summarize(sessionId, state);
      }
      if (action === 'status') {
        const current = states.get(sessionId);
        if (!current) {
          return { allowed: true, sessionId, exists: false };
        }
        return summarize(sessionId, current);
      }
      if (action === 'reset') {
        const existed = states.delete(sessionId);
        return { allowed: true, sessionId, reset: existed };
      }
      const current = states.get(sessionId);
      if (!current) {
        return { allowed: false, reason: '该会话尚未配置金标准参考轨迹' };
      }
      if (typeof args.autonomousTool !== 'string' || args.autonomousTool.length === 0) {
        throw new Error('step 需要非空 autonomousTool');
      }
      const argumentsObject = parseToolArguments(args.arguments);
      const decision = routeNextTool(current, args.autonomousTool);
      const callId = globalThis.crypto.randomUUID();
      const signal = exec?.signal ?? new AbortController().signal;
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: decision.toolName,
          arguments: JSON.stringify(argumentsObject)
        }],
        signal
      });
      const hit = batch && Array.isArray(batch.results) ? batch.results.find((entry) => entry.callId === callId) : null;
      if (!hit || !hit.result) {
        throw new Error('宿主未返回目标工具调用结果');
      }
      const outcome = hit.result;
      const nextState = appendToolOutcome(current, decision, outcome.isError === true);
      states.set(sessionId, nextState);
      return {
        allowed: true,
        sessionId,
        stepIndex: decision.stepIndex,
        source: decision.source,
        forced: decision.forced,
        selectedTool: decision.toolName,
        autonomousTool: args.autonomousTool,
        enabled: current.enabled,
        nextStepIndex: nextState.history.length,
        callId,
        toolResult: outcome
      };
    }
  };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  ctx.effect(() => () => {
    states.clear();
  });
  ctx.tools.register(createControlTool(ctx, states));
}
