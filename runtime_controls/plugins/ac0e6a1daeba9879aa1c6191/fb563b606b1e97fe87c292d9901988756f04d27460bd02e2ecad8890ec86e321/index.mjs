// LOCKED: false
// LOCKED: false
// CRISPR-GPT 任务编排扩展插件（Paper 044: crisp-GPT）。
//
// 机制（与论文一致，未替换 AgentFactory、未注册第二个 agent-loop）：
//   1. 把任务表规范化为带依赖的有向图，做拓扑排序与环检测；
//   2. 以关键词匹配 + 依赖闭包生成确定性的 ReAct 结构化规划（thoughts / action / tasks）；
//   3. 用状态机链执行器按规划顺序逐步推进，执行开始后任务集合冻结，禁止增删任务；
//   4. 把当前链、当前状态变量与已走过的状态渲染成唯一前缀的系统提示词 section，
//      该 section 的 text 是函数，每次组装提示词都读取插件的实时状态。
//
// 与旧版本的差异（修复点）：
//   - 旧版本用不存在的 `@dsh/plugin` 的 definePlugin 装配，真实 Profile 里加载即失败；
//     现在使用真实 DSH 插件契约：具名导出 name / inject / apply。
//   - 旧版本的提示词文本来自装配期的 config.lastPlanSummary，是一次性静态字符串，
//     模型看到的永远是同一段话；现在 section 读取服务实时状态，规划/推进/失败都会改变模型可见文本。

export const name = 'crispr-gpt-planner-chain';
export const inject = ['systemPrompt'];

const PREFIX = 'crisprGptPlanner';
const SECTION_NAME = `${PREFIX}.status`;
const SECTION_ORDER = 60;

// ---------- 纯逻辑：任务表与依赖 ----------

function normalizeTaskTable(taskTable) {
  if (!Array.isArray(taskTable) || taskTable.length === 0) {
    throw new Error('taskTable must be a non-empty array');
  }
  const byId = new Map();
  for (const t of taskTable) {
    if (!t || typeof t !== 'object') throw new Error('task entry must be an object');
    if (typeof t.id !== 'string' || t.id.length === 0) throw new Error('task id must be a non-empty string');
    if (byId.has(t.id)) throw new Error(`duplicate task id: ${t.id}`);
    const deps = t.dependsOn === undefined ? [] : t.dependsOn;
    if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string')) {
      throw new Error(`dependsOn of ${t.id} must be an array of strings`);
    }
    byId.set(t.id, { id: t.id, description: typeof t.description === 'string' ? t.description : '', dependsOn: [...deps] });
  }
  for (const t of byId.values()) {
    for (const d of t.dependsOn) {
      if (!byId.has(d)) throw new Error(`task ${t.id} depends on unknown task ${d}`);
      if (d === t.id) throw new Error(`task ${t.id} depends on itself`);
    }
  }
  return byId;
}

// 拓扑排序 + 环检测；返回稳定顺序（同层按输入表顺序）。
export function topologicalOrder(taskTable) {
  const byId = normalizeTaskTable(taskTable);
  const order = [];
  const state = new Map(); // 0=unvisited 1=visiting 2=done
  const visit = (id) => {
    const s = state.get(id) || 0;
    if (s === 2) return;
    if (s === 1) throw new Error(`dependency cycle detected at task ${id}`);
    state.set(id, 1);
    for (const d of byId.get(id).dependsOn) visit(d);
    state.set(id, 2);
    order.push(id);
  };
  for (const id of byId.keys()) visit(id);
  return order;
}

// 校验一个候选任务序列：全部已知、无重复、依赖先于自身出现。
export function validateTaskSequence(taskTable, sequence) {
  const byId = normalizeTaskTable(taskTable);
  if (!Array.isArray(sequence)) throw new Error('sequence must be an array');
  const seen = new Set();
  for (const id of sequence) {
    if (typeof id !== 'string') throw new Error('sequence entries must be strings');
    if (!byId.has(id)) throw new Error(`unknown task in sequence: ${id}`);
    if (seen.has(id)) throw new Error(`duplicate task in sequence: ${id}`);
    for (const d of byId.get(id).dependsOn) {
      if (!seen.has(d)) throw new Error(`task ${id} appears before its dependency ${d}`);
    }
    seen.add(id);
  }
  return true;
}

// ---------- 纯逻辑：ReAct 式规划 ----------
// 输入：request（字符串）、taskTable、可选 candidateActions（动作名数组）
// 输出：{ thoughts: string[], action: string, tasks: string[], rationale: string }
// 说明：这是确定性的“结构化规划”实现，不调用模型；thoughts 由任务表与请求关键词的
// 显式匹配规则生成，用于把 ReAct 的“思维链 + 动作”结构落到可核验的数据上。
export function planTasks(request, taskTable, options = {}) {
  if (typeof request !== 'string' || request.trim().length === 0) {
    throw new Error('request must be a non-empty string');
  }
  const byId = normalizeTaskTable(taskTable);
  const candidateActions = options.candidateActions === undefined ? ['plan'] : options.candidateActions;
  if (!Array.isArray(candidateActions) || candidateActions.length === 0) {
    throw new Error('candidateActions must be a non-empty array');
  }
  const action = candidateActions.includes('plan') ? 'plan' : candidateActions[0];

  const lower = request.toLowerCase();
  const matched = [];
  const thoughts = [];
  for (const t of byId.values()) {
    const desc = t.description.toLowerCase();
    const idLower = t.id.toLowerCase();
    const hit = (desc.length > 0 && lower.includes(desc)) || lower.includes(idLower);
    if (hit) {
      matched.push(t.id);
      thoughts.push(`request mentions task ${t.id} (${t.description || 'no description'})`);
    }
  }

  // 若请求未命中任何任务，则退化为全表拓扑序（Meta 模式式完整流程）。
  let selected;
  if (matched.length === 0) {
    selected = topologicalOrder(taskTable);
    thoughts.push('no explicit task mention; falling back to full topological workflow');
  } else {
    // 闭包：把被选任务的依赖递归纳入。
    const closure = new Set();
    const addWithDeps = (id) => {
      if (closure.has(id)) return;
      closure.add(id);
      for (const d of byId.get(id).dependsOn) addWithDeps(d);
    };
    for (const id of matched) addWithDeps(id);
    selected = topologicalOrder(taskTable).filter((id) => closure.has(id));
    thoughts.push(`selected ${selected.length} task(s) including transitive dependencies`);
  }

  validateTaskSequence(taskTable, selected);
  return {
    thoughts,
    action,
    tasks: selected,
    rationale: `planned ${selected.length} task(s) from ${byId.size} available task(s)`,
  };
}

// ---------- 纯逻辑：状态机链执行器 ----------
// 每个任务的状态机由 states 数组描述：{ name, next?: string|fn, terminal?: boolean }
// 执行器按规划顺序链接状态机，逐步推进；执行开始后任务集合冻结。
export function createChainExecutor(taskTable, plan, stateMachines) {
  const byId = normalizeTaskTable(taskTable);
  if (!plan || !Array.isArray(plan.tasks)) throw new Error('plan.tasks must be an array');
  validateTaskSequence(taskTable, plan.tasks);
  if (!stateMachines || typeof stateMachines !== 'object') throw new Error('stateMachines must be an object');
  for (const id of plan.tasks) {
    const sm = stateMachines[id];
    if (!sm || !Array.isArray(sm.states) || sm.states.length === 0) {
      throw new Error(`missing or empty state machine for task ${id}`);
    }
  }

  const frozenTasks = [...plan.tasks];
  const frozenSet = new Set(frozenTasks);
  const history = [];
  const variables = new Map(); // 状态机流转过程中带回的状态变量，例如 cas=cas9
  let taskIndex = 0;
  let stateIndex = 0;
  let done = false;
  let failed = null;

  const currentTask = () => (taskIndex < frozenTasks.length ? frozenTasks[taskIndex] : null);
  const currentState = () => {
    const t = currentTask();
    if (t === null) return null;
    return stateMachines[t].states[stateIndex] || null;
  };
  // 输入里的 key=value 片段是该状态的输出变量；带回后供后续状态与提示词使用。
  const recordVariables = (input) => {
    if (typeof input !== 'string') return;
    for (const part of input.split(/[,;\s]+/)) {
      const at = part.indexOf('=');
      if (at <= 0) continue;
      const key = part.slice(0, at).trim();
      const value = part.slice(at + 1).trim();
      if (key.length > 0 && value.length > 0) variables.set(key, value);
    }
  };

  return {
    get frozenTasks() {
      return [...frozenTasks];
    },
    get history() {
      return history.map((h) => ({ ...h }));
    },
    get variables() {
      return Object.fromEntries(variables);
    },
    get done() {
      return done;
    },
    get failed() {
      return failed;
    },
    current() {
      const t = currentTask();
      const s = currentState();
      if (t === null || s === null) return null;
      return { task: t, state: s.name };
    },
    // 执行期禁止增删任务。
    addTask() {
      throw new Error('cannot add tasks after execution started');
    },
    removeTask() {
      throw new Error('cannot remove tasks after execution started');
    },
    // 推进一步：input 为该状态收到的用户/代理输入，返回该步输出。
    step(input) {
      if (done) throw new Error('execution already finished');
      if (failed) throw new Error(`execution failed: ${failed}`);
      const t = currentTask();
      const s = currentState();
      if (t === null || s === null) {
        done = true;
        return { done: true };
      }
      if (!frozenSet.has(t)) throw new Error(`task ${t} not in frozen plan`);
      const record = { task: t, state: s.name, input: input === undefined ? null : input };
      history.push(record);
      recordVariables(input);

      // 条件转移：next 可为字符串或函数。
      let nextName = s.next;
      if (typeof nextName === 'function') nextName = nextName(input, record);
      if (nextName === undefined || nextName === null) {
        // 默认顺序推进。
        stateIndex += 1;
      } else if (nextName === '__fail__') {
        failed = `state ${s.name} of task ${t} signalled failure`;
        return { task: t, state: s.name, failed: true };
      } else {
        const idx = stateMachines[t].states.findIndex((x) => x.name === nextName);
        if (idx < 0) throw new Error(`unknown next state ${nextName} in task ${t}`);
        stateIndex = idx;
      }

      if (stateIndex >= stateMachines[t].states.length) {
        taskIndex += 1;
        stateIndex = 0;
      }
      if (taskIndex >= frozenTasks.length) done = true;
      return { task: t, state: s.name, next: done ? null : this.current() };
    },
  };
}

// ---------- 服务层：把规划与执行状态暴露成模型可见的实时提示词 ----------

/**
 * 数据：最近一次规划请求、当前活动链（执行器 + 规划来源）、链序号。
 * 算法：所有读写都在同一个闭包状态上，渲染函数每次调用都重新读取，不做缓存。
 */
function createOrchestrationState() {
  const state = {
    sequence: 0,
    lastPlan: null, // {request, plan, tasks, at}
    active: null, // {chain, request, plan, executor, machines, at}
  };

  const renderChain = (entry) => {
    const ex = entry.executor;
    const tasks = ex.frozenTasks;
    const lines = [];
    lines.push(`${PREFIX} current task chain: chain ${entry.chain}, frozen from planning request "${entry.request}".`);
    lines.push(`${PREFIX} dependency order (frozen while executing): ${tasks.join(' -> ')}.`);
    if (entry.plan && Array.isArray(entry.plan.thoughts) && entry.plan.thoughts.length > 0) {
      lines.push(`${PREFIX} planning rationale: ${entry.plan.thoughts.join('; ')}.`);
    }

    const history = ex.history;
    if (ex.failed) {
      const last = history[history.length - 1];
      lines.push(`${PREFIX} execution status: FAILED at task ${last.task}, state ${last.state} (${ex.failed}).`);
      lines.push(`${PREFIX} the chain is halted: further step() calls are rejected. Do not silently continue, re-plan, or claim success; report the failed state to the user.`);
    } else if (ex.done) {
      lines.push(`${PREFIX} execution status: completed; every frozen task reached its terminal state and step() is now rejected.`);
    } else {
      const cur = ex.current();
      if (cur === null) {
        lines.push(`${PREFIX} execution status: no pending state; the chain has no next state to advance to.`);
      } else {
        lines.push(`${PREFIX} current state variable: task ${cur.task}, state ${cur.state}.`);
        lines.push(`${PREFIX} the chain advances only through this plugin's step() call: supply that state's required input (for example "cas=cas9") and record the outcome; do not describe a task as done before its state has been stepped.`);
      }
    }

    const variables = ex.variables;
    const variableKeys = Object.keys(variables);
    if (variableKeys.length > 0) {
      lines.push(`${PREFIX} carried experiment variables: ${variableKeys.map((k) => `${k}=${variables[k]}`).join(', ')}.`);
    }

    if (history.length > 0) {
      lines.push(`${PREFIX} stepped states so far: ${history.map((h, i) => `#${i + 1} ${h.task}/${h.state}`).join(', ')}.`);
    } else {
      lines.push(`${PREFIX} stepped states so far: none; the chain has not been advanced yet.`);
    }
    return lines.join('\n');
  };

  /** 模型可见文本：没有活动链时给出“尚未规划”的事实，有活动链时给出链与状态的实时快照。 */
  const renderPrompt = () => {
    const lines = [];
    lines.push(`${PREFIX} is the CRISPR-GPT orchestration service for this profile: it plans a dependency-ordered CRISPR experiment task chain and executes it as a frozen state machine chain. It does not run a second agent or replace the AgentFactory.`);
    const active = state.active;
    if (active === null) {
      lines.push(`${PREFIX} current task chain: none. No dependency-ordered task chain is active in this profile.`);
      const last = state.lastPlan;
      if (last !== null) {
        lines.push(`${PREFIX} last planning request "${last.request}" produced ${last.tasks.length} task(s) (${last.tasks.join(' -> ')}) but no chain was built from it; call createChainExecutor or planAndChain before treating any experiment step as planned.`);
      }
      lines.push(`${PREFIX} do not present an unplanned experiment workflow as if it were a validated CRISPR-GPT task chain.`);
      return lines.join('\n');
    }
    lines.push(renderChain(active));
    return lines.join('\n');
  };

  /** 结构化快照：供测试、审计与其它插件读取，不参与提示词渲染。 */
  const snapshot = () => {
    const active = state.active;
    return {
      chain: active === null ? null : active.chain,
      request: active === null ? null : active.request,
      tasks: active === null ? [] : active.executor.frozenTasks,
      current: active === null ? null : active.executor.current(),
      done: active === null ? false : active.executor.done,
      failed: active === null ? null : active.executor.failed,
      history: active === null ? [] : active.executor.history,
      variables: active === null ? {} : active.executor.variables,
      lastPlan: state.lastPlan === null ? null : { request: state.lastPlan.request, tasks: [...state.lastPlan.tasks] },
    };
  };

  return { state, renderPrompt, snapshot };
}

/**
 * 数据：配置（可选 taskTable / stateMachines 默认值）。
 * 算法：对外暴露规划、建链、一步完成的组合入口，并在每次调用后更新可渲染的实时状态。
 */
export function createPlannerService(config = {}) {
  const { state, renderPrompt, snapshot } = createOrchestrationState();
  const defaults = {
    taskTable: config.taskTable,
    stateMachines: config.stateMachines,
  };

  const requireTable = (taskTable) => {
    const table = taskTable === undefined ? defaults.taskTable : taskTable;
    if (table === undefined) throw new Error('a taskTable is required (pass it explicitly or configure the plugin with one)');
    return table;
  };

  const planRequests = new WeakMap(); // plan 对象 -> 产生它的规划请求，建链时回填到提示词

  const recordPlan = (request, plan) => {
    state.sequence += 1;
    planRequests.set(plan, request);
    state.lastPlan = { request, plan, tasks: [...plan.tasks], at: state.sequence };
    // 新规划取代旧链：链在执行期冻结，不能在同一链上重新规划。
    state.active = null;
    return state.lastPlan;
  };

  const buildChain = (taskTable, plan, stateMachines) => {
    const machines = stateMachines === undefined ? defaults.stateMachines : stateMachines;
    const executor = createChainExecutor(taskTable, plan, machines);
    const request = planRequests.get(plan) ?? 'unrecorded planning request';
    state.sequence += 1;
    state.active = { chain: state.sequence, request, plan, executor, machines, at: state.sequence };
    // 同一对象既是链执行器，也是 plan/executor 的句柄；两种取用方式都返回真实对象，不是替身。
    Object.defineProperties(executor, {
      plan: { value: plan, enumerable: false },
      executor: { value: executor, enumerable: false },
    });
    return executor;
  };

  return {
    // 纯函数在服务上一并暴露，便于调用方与测试复用同一实现。
    topologicalOrder,
    validateTaskSequence,
    createChainExecutor: (taskTable, plan, stateMachines) => buildChain(requireTable(taskTable), plan, stateMachines),
    planTasks(request, taskTable, options = {}) {
      const plan = planTasks(request, requireTable(taskTable), options);
      recordPlan(request.trim(), plan);
      return plan;
    },
    // 规划 + 建链一步完成；返回链执行器。
    planAndChain(request, taskTable, stateMachines, options = {}) {
      const table = requireTable(taskTable);
      const plan = planTasks(request, table, options);
      recordPlan(request.trim(), plan);
      return buildChain(table, plan, stateMachines);
    },
    renderPrompt,
    snapshot,
    get lastPlan() {
      return state.lastPlan === null ? null : { request: state.lastPlan.request, tasks: [...state.lastPlan.tasks] };
    },
    get activeChain() {
      return state.active === null ? null : { chain: state.active.chain, request: state.active.request, tasks: state.active.executor.frozenTasks };
    },
  };
}

// ---------- 插件装配（真实 DSH 契约） ----------

/**
 * 数据：宿主 Context 与插件配置。
 * 算法：注册 crisprGptPlanner 服务，并注册一个唯一前缀的系统提示词 section；
 *       section.text 是函数，每次提示词组装都读取服务实时状态。
 * 说明：不替换 AgentFactory、不注册第二个 agent-loop；provide/section 均由 Cordis effect 托管，
 *       插件卸载时自动清理。
 */
export function apply(ctx, config = {}) {
  const service = createPlannerService(config);
  ctx.provide(PREFIX, service);
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    interpolate: false,
    text: () => service.renderPrompt(),
  });
}

export default { name, inject, apply };