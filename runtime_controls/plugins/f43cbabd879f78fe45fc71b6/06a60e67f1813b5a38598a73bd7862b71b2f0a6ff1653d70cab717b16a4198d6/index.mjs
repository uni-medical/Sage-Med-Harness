// LOCKED: false
// LOCKED: false
//
// 修复说明（保留原机制，仅补齐真实接入）：
// 1) DAG 调度、类型化消息/拓扑、引导式规划状态机等纯逻辑与契约保持不变。
// 2) 原版本只把规划能力挂在一个没有任何调用方的服务上，模型完全看不到也
//    用不到它。修复后注册模型可见、可执行的 `genomas_plan` 工具：真实
//    Agent 回合调用它，由同一个 Agent 会话驱动同一套规划状态机
//    （advance / retract / parse-fallback），决定再回到模型上下文。
// 3) 原生 AgentFactory（ctx.agents）保持不变：本插件是编排扩展，不替换、
//    不接管 Agent 生命周期；工具为确定性计算，不发起模型调用。
import { randomUUID } from 'node:crypto';

export const name = 'genomas-orchestration';
export const inject = ['agents', 'tools'];

const PLANNING_TOOL_NAME = 'genomas_plan';

const PREFIX = 'genomasOrchestration';

// ---------------------------------------------------------------------------
// 纯逻辑：任务 DAG 调度
// ---------------------------------------------------------------------------

export function validateTaskGraph(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('task graph must be a non-empty array');
  }
  const ids = new Set();
  for (const n of nodes) {
    if (!n || typeof n.id !== 'string' || n.id.length === 0) {
      throw new TypeError('each task node needs a non-empty string id');
    }
    if (ids.has(n.id)) throw new Error(`duplicate task id: ${n.id}`);
    ids.add(n.id);
    const deps = n.dependsOn ?? [];
    if (!Array.isArray(deps)) throw new TypeError(`dependsOn of ${n.id} must be an array`);
    for (const d of deps) {
      if (typeof d !== 'string') throw new TypeError(`dependency of ${n.id} must be a string`);
      if (d === n.id) throw new Error(`task ${n.id} depends on itself`);
    }
  }
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      if (!ids.has(d)) throw new Error(`task ${n.id} depends on unknown task ${d}`);
    }
  }
  // 环检测（Kahn）
  const indeg = new Map();
  const adj = new Map();
  for (const n of nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const n of nodes) {
    for (const d of n.dependsOn ?? []) {
      adj.get(d).push(n.id);
      indeg.set(n.id, indeg.get(n.id) + 1);
    }
  }
  const queue = [];
  for (const [id, deg] of indeg) if (deg === 0) queue.push(id);
  let seen = 0;
  while (queue.length) {
    const id = queue.shift();
    seen += 1;
    for (const next of adj.get(id)) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  if (seen !== nodes.length) throw new Error('task graph contains a cycle');
  return true;
}

// 计算当前可调度集合：依赖全部完成、自身未完成、且产物缺失（或强制重算）
export function readyTasks(nodes, state) {
  const done = state?.completed ?? new Set();
  const running = state?.running ?? new Set();
  const artifacts = state?.artifacts ?? new Map();
  const force = state?.force ?? new Set();
  const out = [];
  for (const n of nodes) {
    if (done.has(n.id) || running.has(n.id)) continue;
    const deps = n.dependsOn ?? [];
    if (!deps.every((d) => done.has(d))) continue;
    const artifactKey = n.artifact ?? n.id;
    if (!force.has(n.id) && artifacts.has(artifactKey)) {
      // 产物已存在：跳过计算，直接视为完成
      continue;
    }
    out.push(n.id);
  }
  return out;
}

// 已存在产物但未标记完成的任务，可直接标记完成（复用）
export function reusableTasks(nodes, state) {
  const done = state?.completed ?? new Set();
  const artifacts = state?.artifacts ?? new Map();
  const out = [];
  for (const n of nodes) {
    if (done.has(n.id)) continue;
    const deps = n.dependsOn ?? [];
    if (!deps.every((d) => done.has(d))) continue;
    const artifactKey = n.artifact ?? n.id;
    if (artifacts.has(artifactKey)) out.push(n.id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 纯逻辑：类型化消息与拓扑
// ---------------------------------------------------------------------------

export const MESSAGE_TYPES = Object.freeze({
  TASK_REQUEST: 'TASK_REQUEST',
  TASK_RESPONSE: 'TASK_RESPONSE',
  CODE_WRITING_REQUEST: 'CODE_WRITING_REQUEST',
  CODE_WRITING_RESPONSE: 'CODE_WRITING_RESPONSE',
  CODE_REVIEW_REQUEST: 'CODE_REVIEW_REQUEST',
  CODE_REVIEW_RESPONSE: 'CODE_REVIEW_RESPONSE',
  CODE_REVISION_REQUEST: 'CODE_REVISION_REQUEST',
  CODE_REVISION_RESPONSE: 'CODE_REVISION_RESPONSE',
  PLANNING_REQUEST: 'PLANNING_REQUEST',
  PLANNING_RESPONSE: 'PLANNING_RESPONSE',
  TIMEOUT: 'TIMEOUT',
});

const REQUEST_TO_RESPONSE = Object.freeze({
  TASK_REQUEST: 'TASK_RESPONSE',
  CODE_WRITING_REQUEST: 'CODE_WRITING_RESPONSE',
  CODE_REVIEW_REQUEST: 'CODE_REVIEW_RESPONSE',
  CODE_REVISION_REQUEST: 'CODE_REVISION_RESPONSE',
  PLANNING_REQUEST: 'PLANNING_RESPONSE',
});

export function responseTypeFor(requestType) {
  return REQUEST_TO_RESPONSE[requestType] ?? null;
}

export function makeMessage({ sender, type, content, targets }) {
  if (typeof sender !== 'string' || !sender) throw new TypeError('sender required');
  if (!Object.prototype.hasOwnProperty.call(MESSAGE_TYPES, type)) {
    throw new Error(`unknown message type: ${type}`);
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new TypeError('targets must be a non-empty array');
  }
  for (const t of targets) {
    if (typeof t !== 'string' || !t) throw new TypeError('target must be a non-empty string');
  }
  return Object.freeze({
    id: randomUUID(),
    sender,
    type,
    content: content ?? null,
    targets: Object.freeze([...targets]),
  });
}

// 拓扑：Map<agent, Set<agent>>，允许自消息
export function buildTopology(spec) {
  if (!spec || typeof spec !== 'object') throw new TypeError('topology spec required');
  const topo = new Map();
  for (const [agent, allowed] of Object.entries(spec)) {
    if (!Array.isArray(allowed)) throw new TypeError(`topology entry ${agent} must be an array`);
    topo.set(agent, new Set(allowed));
  }
  return topo;
}

export function isAllowed(topo, sender, target) {
  const allowed = topo.get(sender);
  if (!allowed) return false;
  return allowed.has(target);
}

// 过滤消息：返回 { accepted: [{target, message}], rejected: [{target, reason}] }
export function routeMessage(topo, message) {
  const accepted = [];
  const rejected = [];
  for (const target of message.targets) {
    if (isAllowed(topo, message.sender, target)) {
      accepted.push({ target, message });
    } else {
      rejected.push({ target, reason: `topology forbids ${message.sender} -> ${target}` });
    }
  }
  return { accepted, rejected };
}

// ---------------------------------------------------------------------------
// 纯逻辑：引导式规划
// ---------------------------------------------------------------------------

export function parsePlanningResponse(raw, availableActions) {
  const actions = Array.isArray(availableActions) ? availableActions : [];
  const fallback = () => {
    if (actions.length === 0) return { action: 'TASK_COMPLETED', retractTo: null, reason: 'no actions available' };
    return { action: actions[0], retractTo: null, reason: 'fallback to first available action' };
  };
  if (typeof raw !== 'string' || raw.trim() === '') return fallback();
  let text = raw.trim();
  // 提取 markdown 代码块中的 JSON
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(text.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed || typeof parsed !== 'object') return fallback();
  const action = typeof parsed.action === 'string' ? parsed.action.trim() : '';
  if (!action) return fallback();
  if (action === 'TASK_COMPLETED') {
    return { action, retractTo: null, reason: String(parsed.reason ?? '') };
  }
  const matched = matchAction(action, actions);
  if (!matched) return fallback();
  let retractTo = null;
  if (typeof parsed.retract_to_action === 'string' && parsed.retract_to_action.trim()) {
    retractTo = matchAction(parsed.retract_to_action.trim(), actions);
  }
  return { action: matched, retractTo, reason: String(parsed.reason ?? '') };
}

// 精确匹配优先，其次大小写不敏感，再次包含关系
export function matchAction(candidate, actions) {
  if (actions.includes(candidate)) return candidate;
  const lower = candidate.toLowerCase();
  const ci = actions.find((a) => a.toLowerCase() === lower);
  if (ci) return ci;
  const contains = actions.find((a) => a.toLowerCase().includes(lower) || lower.includes(a.toLowerCase()));
  return contains ?? null;
}

// 规划状态机：维护步骤历史、当前步骤、回退预算
export function createPlanningState({ actions, retractBudget = 2 }) {
  if (!Array.isArray(actions) || actions.length === 0) throw new TypeError('actions required');
  if (!Number.isInteger(retractBudget) || retractBudget < 0) throw new TypeError('retractBudget must be a non-negative integer');
  return {
    actions: [...actions],
    retractBudget,
    retractUsed: 0,
    steps: [],
    current: null,
    completed: false,
  };
}

// 应用一次规划决策，返回新状态（不可变）
export function applyPlanningDecision(state, decision) {
  if (!state || typeof state !== 'object') throw new TypeError('state required');
  if (!decision || typeof decision !== 'object') throw new TypeError('decision required');
  if (state.completed) return { ...state, steps: [...state.steps] };
  const { action, retractTo } = decision;
  if (action === 'TASK_COMPLETED') {
    return { ...state, completed: true, current: null, steps: [...state.steps] };
  }
  if (!state.actions.includes(action)) {
    throw new Error(`action not available: ${action}`);
  }
  if (retractTo) {
    if (state.retractUsed >= state.retractBudget) {
      throw new Error('retraction budget exhausted');
    }
    const idx = state.steps.findIndex((s) => s.action === retractTo);
    if (idx < 0) throw new Error(`cannot retract to unknown step: ${retractTo}`);
    const kept = state.steps.slice(0, idx);
    return {
      ...state,
      steps: [...kept, { action, retractedFrom: retractTo, at: state.steps.length }],
      current: action,
      retractUsed: state.retractUsed + 1,
    };
  }
  return {
    ...state,
    steps: [...state.steps, { action, at: state.steps.length }],
    current: action,
  };
}

// ---------------------------------------------------------------------------
// 运行时：FIFO 消息队列 + 调度器
// ---------------------------------------------------------------------------

function createMessageBus({ topology, onTimeout }) {
  const queue = [];
  const pending = new Map(); // requestId -> { sender, type, targets }
  const log = [];
  let closed = false;

  function enqueue(message) {
    if (closed) throw new Error('message bus closed');
    const { accepted, rejected } = routeMessage(topology, message);
    for (const r of rejected) log.push({ kind: 'rejected', ...r });
    for (const a of accepted) {
      queue.push({ target: a.target, message });
      log.push({ kind: 'enqueued', target: a.target, type: message.type, sender: message.sender });
    }
    if (responseTypeFor(message.type)) {
      pending.set(message.id, { sender: message.sender, type: message.type, targets: [...message.targets] });
    }
    return { accepted: accepted.length, rejected: rejected.length };
  }

  function drain(handler) {
    const processed = [];
    while (queue.length) {
      const item = queue.shift();
      processed.push(item);
      if (typeof handler === 'function') handler(item);
    }
    return processed;
  }

  function close() {
    closed = true;
    queue.length = 0;
    if (typeof onTimeout === 'function') onTimeout({ cleared: true });
  }

  return {
    enqueue,
    drain,
    close,
    get size() {
      return queue.length;
    },
    get pendingCount() {
      return pending.size;
    },
    get log() {
      return [...log];
    },
  };
}

function createScheduler({ nodes, now = () => Date.now(), timeoutMs = 60_000 }) {
  validateTaskGraph(nodes);
  const state = {
    completed: new Set(),
    running: new Map(), // id -> startedAt
    artifacts: new Map(),
    force: new Set(),
    failed: new Map(),
  };
  const byId = new Map(nodes.map((n) => [n.id, n]));

  function markArtifact(id, value) {
    const node = byId.get(id);
    if (!node) throw new Error(`unknown task: ${id}`);
    state.artifacts.set(node.artifact ?? node.id, value);
  }

  function complete(id) {
    if (!byId.has(id)) throw new Error(`unknown task: ${id}`);
    state.running.delete(id);
    state.completed.add(id);
  }

  function fail(id, error) {
    if (!byId.has(id)) throw new Error(`unknown task: ${id}`);
    state.running.delete(id);
    state.failed.set(id, error instanceof Error ? error.message : String(error));
  }

  function start(id) {
    if (!byId.has(id)) throw new Error(`unknown task: ${id}`);
    state.running.set(id, now());
  }

  function nextBatch() {
    // 先复用已有产物
    for (const id of reusableTasks(nodes, state)) complete(id);
    return readyTasks(nodes, state);
  }

  function checkTimeouts() {
    const expired = [];
    const t = now();
    for (const [id, startedAt] of state.running) {
      if (t - startedAt > timeoutMs) expired.push(id);
    }
    for (const id of expired) {
      state.running.delete(id);
      state.failed.set(id, 'timeout');
    }
    return expired;
  }

  function isDone() {
    return state.completed.size === nodes.length;
  }

  return { state, nextBatch, start, complete, fail, markArtifact, checkTimeouts, isDone, byId };
}

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

function sameActions(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((action, index) => action === b[index]);
}

// 工具入参校验：actions 是当前可用 Action Units，response 是规划器原始响应。
function readPlanningArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('genomas_plan arguments must be an object');
  }
  const { actions, response } = args;
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new TypeError('genomas_plan requires a non-empty actions array');
  }
  for (const action of actions) {
    if (typeof action !== 'string' || action.trim() === '') {
      throw new TypeError('genomas_plan actions must be non-empty strings');
    }
  }
  if (typeof response !== 'string') {
    throw new TypeError('genomas_plan requires a string response');
  }
  return { actions: [...actions], response };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const retractBudget = Number.isInteger(config.retractBudget) ? config.retractBudget : 2;
  const timeoutMs = Number.isInteger(config.timeoutMs) ? config.timeoutMs : 60_000;
  const topologySpec = config.topology ?? {};
  const topology = buildTopology(topologySpec);

  const service = {
    // 任务图
    validateTaskGraph,
    createScheduler: (nodes, opts = {}) =>
      createScheduler({ nodes, timeoutMs: opts.timeoutMs ?? timeoutMs, now: opts.now }),
    readyTasks,
    reusableTasks,
    // 消息
    MESSAGE_TYPES,
    responseTypeFor,
    makeMessage,
    buildTopology,
    isAllowed: (sender, target) => isAllowed(topology, sender, target),
    routeMessage: (message) => routeMessage(topology, message),
    createMessageBus: (opts = {}) =>
      createMessageBus({ topology: opts.topology ?? topology, onTimeout: opts.onTimeout }),
    // 规划
    parsePlanningResponse,
    matchAction,
    createPlanningState: (opts) => createPlanningState({ ...opts, retractBudget: opts?.retractBudget ?? retractBudget }),
    applyPlanningDecision,
  };

  ctx.provide(`${PREFIX}`, service);

  // -------------------------------------------------------------------------
  // 真实接入：模型可见、可执行的引导式规划工具
  // -------------------------------------------------------------------------

  if (!ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('genomas_plan requires a real ctx.tools service to become model-visible');
  }

  // 每个真实 Agent 会话独立维护规划状态。没有 Agent 的服务级直接调用没有
  // 可归属的会话，因此按单次调用处理（不跨调用保留状态，也不伪造 Agent）。
  const planningStates = new Map();
  const MAX_PLANNING_SESSIONS = 128;

  const sessionScopeOf = (exec) => {
    const agent = exec?.agent;
    if (agent && typeof agent.id === 'string' && agent.id.length > 0) return `agent:${agent.id}`;
    return null;
  };

  const rememberPlanningState = (scope, state) => {
    if (!planningStates.has(scope) && planningStates.size >= MAX_PLANNING_SESSIONS) {
      const oldest = planningStates.keys().next();
      if (!oldest.done) planningStates.delete(oldest.value);
    }
    planningStates.set(scope, state);
  };

  const planningTool = {
    name: PLANNING_TOOL_NAME,
    description: [
      'Deterministic guided-planning step for the GenoMAS orchestration contract.',
      'Pass the currently available Action Units in `actions` and the planner raw response in `response`.',
      'The response may be a JSON object such as {"action":"clean"} or',
      '{"action":"clean","retract_to_action":"load","reason":"..."} (plain, fenced, or embedded JSON).',
      'Unparseable or unavailable actions deterministically fall back to the first available action.',
      'Returns the applied decision (action, current, retractTo, reason), retraction usage/budget,',
      'the retained step history, and whether planning has completed.',
      'It performs no model calls, no network access and no code execution.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Action Units that are currently available to the orchestrator, in priority order.',
        },
        response: {
          type: 'string',
          description: 'Raw planner response; may be JSON, fenced JSON, embedded JSON, or free text.',
        },
      },
      required: ['actions', 'response'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'Applied action name, or TASK_COMPLETED.' },
          current: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Current action after the decision.' },
          retractTo: { oneOf: [{ type: 'string' }, { type: 'null' }], description: 'Retraction target, when the decision retracted.' },
          reason: { type: 'string', description: 'Planner reason, or the deterministic fallback reason.' },
          retractUsed: { type: 'integer', description: 'Retractions consumed by this Agent session.' },
          retractBudget: { type: 'integer', description: 'Retraction budget for this Agent session.' },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string' },
                at: { type: 'number' },
                retractedFrom: { type: 'string' },
              },
              required: ['action', 'at'],
              additionalProperties: false,
            },
          },
          completed: { type: 'boolean' },
        },
        required: ['action', 'current', 'retractTo', 'reason', 'retractUsed', 'retractBudget', 'steps', 'completed'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (exec && exec.signal && exec.signal.aborted) {
        throw new Error('genomas_plan aborted before execution');
      }
      const { actions, response } = readPlanningArgs(args);
      const scope = sessionScopeOf(exec);
      const parsed = service.parsePlanningResponse(response, actions);
      const previous = scope === null ? undefined : planningStates.get(scope);
      const base =
        previous === undefined
          ? service.createPlanningState({ actions })
          : sameActions(previous.actions, actions)
            ? previous
            : { ...previous, actions: [...actions] };
      const next = service.applyPlanningDecision(base, { action: parsed.action, retractTo: parsed.retractTo });
      if (scope !== null) rememberPlanningState(scope, next);
      return {
        action: parsed.action,
        current: next.current,
        retractTo: parsed.retractTo,
        reason: parsed.reason,
        retractUsed: next.retractUsed,
        retractBudget: next.retractBudget,
        steps: next.steps.map((step) => ({ ...step })),
        completed: next.completed,
      };
    },
  };

  // 注册受插件作用域约束：插件卸载时由宿主自动注销该工具。
  const unregisterPlanningTool = ctx.tools.register(planningTool);
  if (typeof unregisterPlanningTool !== 'function') {
    throw new TypeError('genomas_plan registration must return a disposer');
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      planningStates.clear();
    });
  }

  service.planningToolName = PLANNING_TOOL_NAME;

  return service;
}

export default { name, inject, apply };
