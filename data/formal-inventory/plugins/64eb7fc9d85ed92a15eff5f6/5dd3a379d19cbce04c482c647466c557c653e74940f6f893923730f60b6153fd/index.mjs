// LOCKED: false
// LOCKED: false
//
// HetMedAgent shared-memory module (contextMemory extension).
//
// The paper's memory module stores V(C) patient clinical information, H(C) the
// recent m interaction tuples, L(C) the modality registry and D(C) the clinical
// tasks, and its Context(C) = {V, H, L, D} is injected into every agent
// invocation. This plugin keeps that state per real DSH session and contributes
// it as dynamic prompt context on each prompt assembly.
//
// The real host assembly context is produced by `assembleContextFor(agent, signal)`
// and is shaped `{agent, scope, signal?}`: the current session is reached through
// `assembleContext.agent.session` (the agent IS the scope carrier). There is no
// `assembleContext.session`, so the provider must never key state on the assembly
// object itself; without an Agent there is no session to render and the provider
// contributes nothing (no global/default store fallback).

export const name = 'hetmed-shared-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'hetmedSharedMemory';
const DEFAULT_MAX_HISTORY = 20;
const DEFAULT_ORDER = 40;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertNonEmptyString(v, label) {
  if (!isNonEmptyString(v)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function normalizeMaxHistory(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_HISTORY;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError('maxHistory must be a non-negative integer');
  }
  return value;
}

/**
 * 创建一份空的共享记忆状态。
 * 纯函数：不读取环境变量、不访问外部资源。
 */
export function createMemoryState(options = {}) {
  const maxHistory = normalizeMaxHistory(options.maxHistory);
  return {
    patientContext: '',
    modalities: [],
    tasks: [],
    history: [],
    maxHistory,
    seq: 0,
  };
}

/**
 * 设置患者临床信息 V(C)。
 */
export function setPatientContext(state, text) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (text === null || text === undefined) {
    state.patientContext = '';
    return state;
  }
  if (typeof text !== 'string') {
    throw new TypeError('patientContext must be a string');
  }
  state.patientContext = text.trim();
  return state;
}

/**
 * 注册/更新模态注册表 L(C)。modalities 为字符串数组，去重并保持顺序。
 */
export function setModalities(state, modalities) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!Array.isArray(modalities)) {
    throw new TypeError('modalities must be an array of strings');
  }
  const seen = new Set();
  const out = [];
  for (const m of modalities) {
    const v = assertNonEmptyString(m, 'modality');
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  state.modalities = out;
  return state;
}

/**
 * 设置临床任务列表 D(C)。
 */
export function setTasks(state, tasks) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!Array.isArray(tasks)) {
    throw new TypeError('tasks must be an array of strings');
  }
  const seen = new Set();
  const out = [];
  for (const t of tasks) {
    const v = assertNonEmptyString(t, 'task');
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  state.tasks = out;
  return state;
}

/**
 * 追加一条交互历史 (timestamp, agent, message)，并按 maxHistory 淘汰最旧记录。
 * 返回被写入的记录。
 */
export function appendInteraction(state, entry) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  if (!entry || typeof entry !== 'object') {
    throw new TypeError('entry must be an object');
  }
  const agent = assertNonEmptyString(entry.agent, 'agent');
  const message = assertNonEmptyString(entry.message, 'message');
  let timestamp;
  if (entry.timestamp === undefined || entry.timestamp === null) {
    timestamp = state.seq;
  } else if (typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)) {
    timestamp = entry.timestamp;
  } else {
    throw new TypeError('timestamp must be a finite number when provided');
  }
  state.seq += 1;
  const record = { timestamp, agent, message };
  state.history.push(record);
  if (state.maxHistory === 0) {
    state.history.length = 0;
  } else if (state.history.length > state.maxHistory) {
    state.history.splice(0, state.history.length - state.maxHistory);
  }
  return record;
}

/**
 * 渲染 Context(C)={V,H,L,D} 为可注入 prompt 的文本。
 * 空字段以占位符呈现，保证结构稳定。
 */
export function renderContext(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state must be an object');
  }
  const patient = isNonEmptyString(state.patientContext) ? state.patientContext : '(not provided)';
  const modalities = Array.isArray(state.modalities) && state.modalities.length > 0
    ? state.modalities.join(', ')
    : '(none registered)';
  const tasks = Array.isArray(state.tasks) && state.tasks.length > 0
    ? state.tasks.map((t, i) => `${i + 1}. ${t}`).join('\n')
    : '(no active tasks)';
  const history = Array.isArray(state.history) && state.history.length > 0
    ? state.history.map((h) => `[t=${h.timestamp}] ${h.agent}: ${h.message}`).join('\n')
    : '(no interactions recorded)';
  return [
    'Shared clinical memory (Context(C) = {V, H, L, D}):',
    '',
    'V(C) Patient clinical information:',
    patient,
    '',
    'L(C) Modality registry:',
    modalities,
    '',
    'D(C) Clinical decision tasks:',
    tasks,
    '',
    `H(C) Interaction history (most recent ${state.maxHistory}):`,
    history,
  ].join('\n');
}

/**
 * 从会话对象中解析稳定 key。
 */
function sessionKey(session) {
  if (!session || typeof session !== 'object') return 'default';
  const id = session.id ?? session.sessionId ?? (session.header && session.header.id);
  return isNonEmptyString(id) ? id : 'default';
}

/**
 * 读取真实 prompt 组装上下文所指向的当前会话。
 *
 * 真实宿主通过 assembleContextFor(agent, signal) 构造 {agent, scope, signal?}，
 * 其中 scope 与 agent 相同；当前会话只能经真实 Agent 取得。组装上下文本身没有
 * session 字段，因此这里绝不把组装对象当作会话，也不回退到全局默认存储。
 */
export function resolveAssemblySession(assembleContext) {
  if (!assembleContext || typeof assembleContext !== 'object') return null;
  const agent = assembleContext.agent;
  if (agent && typeof agent === 'object' && agent.session && typeof agent.session === 'object') {
    return agent.session;
  }
  const scope = assembleContext.scope;
  if (scope && typeof scope === 'object' && scope.session && typeof scope.session === 'object') {
    return scope.session;
  }
  return null;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const maxHistory = normalizeMaxHistory(config.maxHistory);
  const order = Number.isInteger(config.order) ? config.order : DEFAULT_ORDER;
  const stores = new Map();

  function getState(session) {
    const key = sessionKey(session);
    let state = stores.get(key);
    if (!state) {
      state = createMemoryState({ maxHistory });
      stores.set(key, state);
    }
    return state;
  }

  const service = {
    getState(session) {
      return getState(session);
    },
    setPatientContext(session, text) {
      return setPatientContext(getState(session), text);
    },
    setModalities(session, modalities) {
      return setModalities(getState(session), modalities);
    },
    setTasks(session, tasks) {
      return setTasks(getState(session), tasks);
    },
    appendInteraction(session, entry) {
      return appendInteraction(getState(session), entry);
    },
    render(session) {
      return renderContext(getState(session));
    },
    reset(session) {
      stores.delete(sessionKey(session));
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.context`,
      order,
      required: true,
      text: (assembleContext) => {
        const session = resolveAssemblySession(assembleContext);
        // 没有真实 Agent/会话时（例如诊断用 assemble({})）不注入任何会话记忆，
        // 更不能把记忆写进全局/默认存储再泄漏出去。
        if (!session) return '';
        return renderContext(getState(session));
      },
    });
  }

  return service;
}

export default { name, inject, apply };