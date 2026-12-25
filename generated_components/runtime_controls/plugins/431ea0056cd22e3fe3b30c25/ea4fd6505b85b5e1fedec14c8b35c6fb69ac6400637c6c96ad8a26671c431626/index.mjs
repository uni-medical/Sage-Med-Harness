// LOCKED: false
export const name = 'med-stage-scope-gate';
export const inject = ['tools'];

const pickToolName = 'med-stage-scope-gate-pick';
const retrieveToolName = 'med-stage-scope-gate-retrieve';
const DEFAULT_SESSION_KEY = '__medStageScopeGate_default__';

function normalizeSessionId(sessionId) {
  if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
  if (typeof sessionId === 'number') return String(sessionId);
  return DEFAULT_SESSION_KEY;
}

function sessionKeyOf(session) {
  if (session && session.id !== undefined && session.id !== null) {
    return normalizeSessionId(session.id);
  }
  return DEFAULT_SESSION_KEY;
}

function readItemList(value, field) {
  if (!Array.isArray(value)) {
    throw new Error('medStageScopeGate: ' + field + ' 必须为字符串数组');
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error('medStageScopeGate: ' + field + ' 含无效条目标识');
    }
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

export function createGateState(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('medStageScopeGate: 配置必须为对象');
  }
  if (!Number.isInteger(config.stage) || config.stage < 0) {
    throw new Error('medStageScopeGate: stage 必须为非负整数');
  }
  const exam = readItemList(config.exam, 'exam');
  const patient = readItemList(config.patient, 'patient');
  const history = readItemList(config.history, 'history');
  const selected = config.selected === undefined ? [] : readItemList(config.selected, 'selected');
  if (config.enabled !== undefined && typeof config.enabled !== 'boolean') {
    throw new Error('medStageScopeGate: enabled 必须为布尔值');
  }
  return {
    stage: config.stage,
    exam: new Set(exam),
    patient: new Set(patient),
    history: new Set(history),
    selected: new Set(selected),
    enabled: config.enabled !== false
  };
}

export function snapshotState(state) {
  if (!state) return null;
  return {
    stage: state.stage,
    exam: [...state.exam].sort(),
    patient: [...state.patient].sort(),
    history: [...state.history].sort(),
    selected: [...state.selected].sort(),
    enabled: state.enabled
  };
}

export function evaluateGateEvent(event, state) {
  try {
    if (!event || (event.type !== 'pick' && event.type !== 'retrieve')) {
      return { allowed: false, reason: 'medStageScopeGate: 访问事件类型无效' };
    }
    if (typeof event.item !== 'string' || event.item.length === 0) {
      return { allowed: false, reason: 'medStageScopeGate: 访问事件缺少有效条目标识' };
    }
    if (!state) {
      return { allowed: false, reason: 'medStageScopeGate: 缺少当前阶段合成状态' };
    }
    if (!state.enabled) {
      return { allowed: true, reason: null };
    }
    if (event.type === 'pick') {
      if (state.exam.has(event.item) || state.patient.has(event.item)) {
        return { allowed: true, reason: null };
      }
      return { allowed: false, reason: 'medStageScopeGate: 条目不属当前阶段检查/患者目录' };
    }
    if (state.history.has(event.item)) {
      return { allowed: true, reason: null };
    }
    return { allowed: false, reason: 'medStageScopeGate: 条目不属既往历史集合 H_{i-1}' };
  } catch (error) {
    return { allowed: false, reason: 'medStageScopeGate: 门控判定异常，按拒绝处理' };
  }
}

export function applyGateEvent(state, event) {
  const decision = evaluateGateEvent(event, state);
  if (!decision.allowed) {
    return {
      allowed: false,
      reason: decision.reason,
      feeMarked: false,
      historical: false,
      state
    };
  }
  if (event.type === 'pick') {
    const alreadySelected = state.selected.has(event.item);
    const feeMarked = state.exam.has(event.item) && !alreadySelected;
    const nextState = alreadySelected
      ? state
      : { ...state, selected: new Set([...state.selected, event.item]) };
    return {
      allowed: true,
      reason: null,
      feeMarked,
      historical: false,
      state: nextState
    };
  }
  return {
    allowed: true,
    reason: null,
    feeMarked: false,
    historical: state.history.has(event.item),
    state
  };
}

export function parseToolAccessEvent(toolName, rawArguments) {
  let type = null;
  if (toolName === pickToolName) type = 'pick';
  else if (toolName === retrieveToolName) type = 'retrieve';
  else return null;
  let args = rawArguments;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch (error) {
      return { type, item: null };
    }
  }
  const item = args && typeof args === 'object' && !Array.isArray(args) &&
    typeof args.item === 'string' && args.item.length > 0
    ? args.item
    : null;
  return { type, item };
}

function makeToolDefinition(type, states) {
  const toolName = type === 'pick' ? pickToolName : retrieveToolName;
  const isPick = type === 'pick';
  return {
    name: toolName,
    description: isPick
      ? '在当前阶段的合成检查/患者目录中选取条目；权限守卫拒绝未来阶段条目，并标记当前阶段首次检查费用。'
      : '从合成历史集合 H_{i-1} 取回既往条目；权限守卫拒绝非历史条目，不产生新增费用标记。',
    parameters: {
      type: 'object',
      properties: {
        item: {
          type: 'string',
          description: '抽象合成条目标识，不含任何真实患者或业务记录'
        }
      },
      required: ['item']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = sessionKeyOf(exec?.agent?.session);
      const state = states.get(key);
      const event = { type, item: args.item };
      const result = applyGateEvent(state, event);
      if (!result.allowed) {
        return {
          allowed: false,
          reason: result.reason,
          action: type,
          item: event.item,
          feeMarked: false,
          historical: false,
          state: snapshotState(state)
        };
      }
      if (result.state !== state) {
        states.set(key, result.state);
      }
      return {
        allowed: true,
        action: type,
        item: event.item,
        feeMarked: result.feeMarked,
        historical: isPick ? false : result.historical,
        state: snapshotState(result.state)
      };
    }
  };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const gateService = {
    configure(sessionConfig, sessionId) {
      const key = normalizeSessionId(sessionId);
      const state = createGateState(sessionConfig);
      states.set(key, state);
      return snapshotState(state);
    },
    getState(sessionId) {
      const state = states.get(normalizeSessionId(sessionId));
      return state ? snapshotState(state) : null;
    },
    reset(sessionId) {
      const key = normalizeSessionId(sessionId);
      states.delete(key);
      return true;
    }
  };
  ctx.provide('medStageScopeGate', gateService);
  const registerGuard = ctx.tools['guard'] ?? ctx.tools['gurad'];
  if (typeof registerGuard !== 'function') {
    throw new Error('medStageScopeGate: 宿主工具守卫接口不可用');
  }
  const disposeGuard = registerGuard.call(ctx.tools, exec => {
    let event;
    try {
      event = parseToolAccessEvent(exec?.name, exec?.arguments);
    } catch (error) {
      if (exec?.name === pickToolName || exec?.name === retrieveToolName) {
        return 'medStageScopeGate: 访问事件参数解析失败，按拒绝处理';
      }
      return undefined;
    }
    if (!event) return undefined;
    try {
      const state = states.get(sessionKeyOf(exec?.agent?.session));
      const decision = evaluateGateEvent(event, state);
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      return 'medStageScopeGate: 门控判定异常，按拒绝处理';
    }
  });
  ctx.tools.register(makeToolDefinition('pick', states));
  ctx.tools.register(makeToolDefinition('retrieve', states));
  ctx.effect(() => () => {
    try {
      if (typeof disposeGuard === 'function') disposeGuard();
    } finally {
      states.clear();
    }
  });
}
