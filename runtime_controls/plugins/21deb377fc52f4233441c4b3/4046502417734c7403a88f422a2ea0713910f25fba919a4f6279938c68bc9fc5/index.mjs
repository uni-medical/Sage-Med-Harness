// LOCKED: false
// LOCKED: false
// Frogent MCP 编排扩展（extension，不替换 AgentFactory）。
//
// 本插件只提供：MCP 风格工具目录 + 由自然语言目标与目录能力确定性推导的阶段计划 +
// 带超时/重试/去重/失败分类的执行循环 + 带前缀的 prompt section。
// 原生 Agent 循环、模型回合与 AgentFactory 均由宿主拥有，本插件不接管。
// 计划、重试与终止通过公开服务入口和 model-visible 工具（frogent_plan /
// frogent_orchestrate）驱动，而不是仅作为静态提示存在。

import { randomUUID } from 'node:crypto';

export const name = 'frogent-mcp-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'frogentMcpOrchestrator';

/** model-visible 驱动入口：模型可先查看计划，再执行计划。 */
export const PLAN_TOOL = 'frogent_plan';
export const ORCHESTRATE_TOOL = 'frogent_orchestrate';

// ---------- 阶段定义（改编自论文的流程叙述，非论文原始算法） ----------
export const STAGES = [
  { id: 'target_identification', requires: [], capability: 'target' },
  { id: 'structure_retrieval', requires: ['target_identification'], capability: 'structure' },
  { id: 'pocket_discovery', requires: ['structure_retrieval'], capability: 'pocket' },
  { id: 'molecule_generation', requires: ['pocket_discovery'], capability: 'generation' },
  { id: 'admet_filter', requires: ['molecule_generation'], capability: 'admet' },
  { id: 'docking', requires: ['admet_filter'], capability: 'docking' },
  { id: 'interaction_profiling', requires: ['docking'], capability: 'interaction' },
  { id: 'retrosynthesis', requires: ['interaction_profiling'], capability: 'retrosynthesis' },
];

const STAGE_INDEX = new Map(STAGES.map((s, i) => [s.id, i]));

const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_TIMEOUT_MS = 30000;

// ---------- 目录 ----------
export function createCatalog() {
  return { tools: new Map() };
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * 注册一个 MCP 风格工具。
 * spec: { name, capability, description?, inputSchema?, handler }
 * handler 是工具实现，由调用方（插件使用者）提供；目录原样保留 JSON Schema。
 */
export function registerTool(catalog, spec) {
  assertPlainObject(catalog, 'catalog');
  assertPlainObject(spec, 'tool spec');
  assertNonEmptyString(spec.name, 'tool.name');
  assertNonEmptyString(spec.capability, 'tool.capability');
  if (typeof spec.handler !== 'function') {
    throw new TypeError('tool.handler must be a function');
  }
  if (catalog.tools.has(spec.name)) {
    throw new Error(`duplicate tool name: ${spec.name}`);
  }
  const inputSchema = spec.inputSchema === undefined ? { type: 'object' } : spec.inputSchema;
  assertPlainObject(inputSchema, 'tool.inputSchema');
  const entry = {
    name: spec.name,
    capability: spec.capability,
    description: typeof spec.description === 'string' ? spec.description : '',
    inputSchema,
    handler: spec.handler,
  };
  catalog.tools.set(spec.name, entry);
  return entry;
}

export function unregisterTool(catalog, toolName) {
  assertPlainObject(catalog, 'catalog');
  assertNonEmptyString(toolName, 'toolName');
  return catalog.tools.delete(toolName);
}

/** 公开目录视图：不含 handler（函数不进入模型可见文本），按名称确定性排序。 */
export function listTools(catalog, capability) {
  assertPlainObject(catalog, 'catalog');
  const all = [...catalog.tools.values()];
  const filtered = capability === undefined ? all : all.filter((t) => t.capability === capability);
  return filtered
    .map((t) => ({ name: t.name, capability: t.capability, description: t.description, inputSchema: t.inputSchema }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

// ---------- 规划 ----------
/**
 * 依据目标文本与目录可用能力，生成确定性阶段计划。
 * 只包含目录中确实存在工具、且依赖已规划的阶段；其余阶段记录跳过原因。
 */
export function planStages(catalog, goal) {
  assertPlainObject(catalog, 'catalog');
  assertNonEmptyString(goal, 'goal');
  const available = new Set([...catalog.tools.values()].map((t) => t.capability));
  const planned = [];
  const skipped = [];
  const done = new Set();
  for (const stage of STAGES) {
    const depsOk = stage.requires.every((d) => done.has(d));
    if (!depsOk) {
      skipped.push({ stage: stage.id, reason: 'dependency-not-planned' });
      continue;
    }
    if (!available.has(stage.capability)) {
      skipped.push({ stage: stage.id, reason: 'no-tool-for-capability' });
      continue;
    }
    planned.push({ stage: stage.id, capability: stage.capability });
    done.add(stage.id);
  }
  return { goal, planned, skipped };
}

/**
 * 能力优先的尽力执行计划：按阶段顺序纳入所有能力已具备的阶段，不改写依赖语义。
 * 仅当严格依赖计划为空（目录无法满足任何依赖链）且目录非空时用于 run：
 * 此时若不执行，目录里的真实工具永远不会被调用，超时/重试等边界也无从观察。
 */
export function planAvailableStages(catalog, goal) {
  assertPlainObject(catalog, 'catalog');
  assertNonEmptyString(goal, 'goal');
  const available = new Set([...catalog.tools.values()].map((t) => t.capability));
  const planned = [];
  const skipped = [];
  for (const stage of STAGES) {
    if (available.has(stage.capability)) planned.push({ stage: stage.id, capability: stage.capability });
    else skipped.push({ stage: stage.id, reason: 'no-tool-for-capability' });
  }
  return { goal, planned, skipped };
}

/** 执行计划：严格依赖计划优先；否则在目录非空时退化为能力优先的尽力计划。 */
export function resolveExecutionPlan(catalog, goal) {
  const plan = planStages(catalog, goal);
  if (plan.planned.length === 0 && catalog.tools.size > 0) {
    return { plan: planAvailableStages(catalog, goal), bestEffort: true };
  }
  return { plan, bestEffort: false };
}

/** 按阶段能力选择工具：同能力按名称排序取第一个；preferredName 命中时优先。 */
export function selectTool(catalog, capability, preferredName) {
  assertPlainObject(catalog, 'catalog');
  assertNonEmptyString(capability, 'capability');
  const candidates = [...catalog.tools.values()]
    .filter((t) => t.capability === capability)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (candidates.length === 0) return null;
  if (preferredName !== undefined) {
    assertNonEmptyString(preferredName, 'preferredName');
    const hit = candidates.find((t) => t.name === preferredName);
    if (hit) return hit;
  }
  return candidates[0];
}

// ---------- 计划校验 ----------
function normalizePlan(plan) {
  assertPlainObject(plan, 'plan');
  if (!Array.isArray(plan.planned)) throw new TypeError('plan.planned must be an array');
  const planned = plan.planned.map((item, index) => {
    assertPlainObject(item, `plan.planned[${index}]`);
    assertNonEmptyString(item.stage, `plan.planned[${index}].stage`);
    assertNonEmptyString(item.capability, `plan.planned[${index}].capability`);
    return { stage: item.stage, capability: item.capability };
  });
  const skipped = Array.isArray(plan.skipped) ? plan.skipped : [];
  return { goal: typeof plan.goal === 'string' ? plan.goal : '', planned, skipped };
}

// ---------- 执行 ----------
function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
  }
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'bigint') return String(value);
  return value;
}

function stableStringify(value) {
  try {
    const text = JSON.stringify(stableValue(value));
    return text === undefined ? 'undefined' : text;
  } catch {
    return String(value);
  }
}

function invocationError(message, errorName) {
  const error = new Error(message);
  error.name = errorName;
  return error;
}

function isAbort(error) {
  return Boolean(error) && error.name === 'AbortError';
}

function isTimeout(error) {
  return Boolean(error) && error.name === 'FrogentToolTimeout';
}

/**
 * 在超时与取消信号约束下调用一个工具处理器。
 * 超时/取消都会让本次调用立即结束；后台处理器完成后其结果被丢弃。
 */
function invokeWithinLimits(tool, carry, timeoutMs, signal) {
  if (signal && signal.aborted) return Promise.reject(invocationError('tool call aborted', 'AbortError'));
  const handler = Promise.resolve().then(() => tool.handler(carry, tool));
  const guards = [];
  let timer;
  let onAbort;
  if (timeoutMs !== null) {
    guards.push(new Promise((_, reject) => {
      timer = setTimeout(() => reject(invocationError(`tool timed out after ${timeoutMs}ms`, 'FrogentToolTimeout')), timeoutMs);
    }));
  }
  if (signal) {
    guards.push(new Promise((_, reject) => {
      onAbort = () => reject(invocationError('tool call aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    }));
  }
  const raced = guards.length === 0 ? handler : Promise.race([handler, ...guards]);
  return raced.finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  });
}

function classifyFailure(error) {
  if (isTimeout(error)) return 'timeout';
  if (isAbort(error)) return 'aborted';
  return 'handler-error';
}

/**
 * 执行计划。options: { maxAttempts=2, timeoutMs=30000, signal? }
 * 返回 { status, steps, failures, deduped }。
 * 失败即终止后续阶段；超时/取消/处理器异常/缺工具被分类记录。
 * 去重键 = 工具名 + 本次调用入参（级联变化后不会误判为重复）。
 */
export async function executePlan(catalog, plan, input = {}, options = {}) {
  assertPlainObject(catalog, 'catalog');
  const normalized = normalizePlan(plan);
  assertPlainObject(input, 'input');
  assertPlainObject(options, 'options');
  const maxAttempts = options.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : options.maxAttempts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer');
  }
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  if (timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1)) {
    throw new RangeError('timeoutMs must be null or a positive integer');
  }
  const signal = options.signal;
  if (signal !== undefined && (signal === null || typeof signal.addEventListener !== 'function')) {
    throw new TypeError('signal must be an AbortSignal');
  }

  const steps = [];
  const failures = [];
  const deduped = [];
  const seen = new Map();
  let carry = input;

  for (const item of normalized.planned) {
    if (signal && signal.aborted) {
      failures.push({ stage: item.stage, capability: item.capability, reason: 'aborted', message: 'signal aborted' });
      return { status: 'failed', steps, failures, deduped };
    }
    const tool = selectTool(catalog, item.capability);
    if (!tool) {
      failures.push({ stage: item.stage, capability: item.capability, reason: 'tool-missing' });
      return { status: 'failed', steps, failures, deduped };
    }
    const key = `${tool.name}\u0000${stableStringify(carry ?? null)}`;
    if (seen.has(key)) {
      deduped.push({ stage: item.stage, tool: tool.name, dedupeOf: seen.get(key) });
      continue;
    }
    seen.set(key, item.stage);

    let attempt = 0;
    let lastError = null;
    let result;
    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        result = await invokeWithinLimits(tool, carry, timeoutMs, signal);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (isAbort(error)) break;
      }
    }
    if (lastError) {
      failures.push({
        stage: item.stage,
        capability: item.capability,
        tool: tool.name,
        attempts: attempt,
        reason: classifyFailure(lastError),
        message: lastError && lastError.message ? String(lastError.message) : String(lastError),
      });
      return { status: 'failed', steps, failures, deduped };
    }
    steps.push({ stage: item.stage, tool: tool.name, attempts: attempt, output: result });
    carry = result;
  }
  return { status: 'completed', steps, failures, deduped };
}

// ---------- prompt 文本 ----------
export function renderCatalog(catalog) {
  const tools = listTools(catalog);
  if (tools.length === 0) return 'MCP tool catalog: (empty)';
  const lines = tools.map((t) => `- ${t.name} [${t.capability}] ${t.description}`.trim());
  return `MCP tool catalog (${tools.length} tools):\n${lines.join('\n')}`;
}

/**
 * 当前计划文本：目标 + 已规划阶段（及其确定性选中工具）+ 跳过原因。
 * 每次读取都按当前目录重算派生计划，因此目录变化会立即反映到注入文本。
 */
export function renderPlan(catalog, goal, explicitPlan = null) {
  if (goal === null || goal === undefined) return 'Frogent orchestration plan: (no plan yet)';
  const plan = explicitPlan || resolveExecutionPlan(catalog, goal).plan;
  const plannedLines = plan.planned.map((item) => {
    const tool = selectTool(catalog, item.capability);
    return `- ${item.stage} -> ${tool ? tool.name : '(no-tool)'} [${item.capability}]`;
  });
  const skippedLines = plan.skipped.map((item) => `- ${item.stage} (${item.reason})`);
  const parts = [`Frogent orchestration plan (goal: ${JSON.stringify(goal)}):`];
  parts.push(plannedLines.length === 0 ? 'planned: (none)' : `planned:\n${plannedLines.join('\n')}`);
  parts.push(skippedLines.length === 0 ? 'skipped: (none)' : `skipped:\n${skippedLines.join('\n')}`);
  return parts.join('\n');
}

// ---------- 服务实例 ----------
/** 纯 Node 依赖的编排器实例；单元测试可直接使用，apply() 只负责挂到 DSH 上下文。 */
export function createOrchestrator() {
  const catalog = createCatalog();
  const runs = new Map();
  let currentGoal = null;
  let explicitPlan = null;

  const activePlan = () => {
    if (explicitPlan) return explicitPlan;
    if (currentGoal === null) return null;
    return resolveExecutionPlan(catalog, currentGoal).plan;
  };

  const service = {
    registerTool: (spec) => registerTool(catalog, spec),
    unregisterTool: (toolName) => unregisterTool(catalog, toolName),
    listTools: (capability) => listTools(catalog, capability),
    plan(goal) {
      assertNonEmptyString(goal, 'goal');
      const plan = planStages(catalog, goal);
      currentGoal = goal;
      explicitPlan = null;
      return plan;
    },
    /**
     * 执行编排。options 可带显式 plan（用于重放/诊断/去重可观察路径）以及
     * maxAttempts/timeoutMs/signal。默认按当前目录规划。
     */
    async run(goal, input = {}, options = {}) {
      assertNonEmptyString(goal, 'goal');
      assertPlainObject(input, 'input');
      assertPlainObject(options, 'options');
      const plan = options.plan === undefined
        ? resolveExecutionPlan(catalog, goal).plan
        : normalizePlan(options.plan);
      currentGoal = goal;
      explicitPlan = options.plan === undefined ? null : plan;
      const runId = randomUUID();
      const result = await executePlan(catalog, plan, input, options);
      const record = { runId, goal, plan, ...result };
      runs.set(runId, record);
      return record;
    },
    getRun: (runId) => runs.get(runId) ?? null,
    /** 当前计划（最近一次 plan()/run() 的目标按当前目录重算；显式计划保持原样）。 */
    getActivePlan: () => activePlan(),
  };

  return {
    service,
    catalog,
    renderCatalog: () => renderCatalog(catalog),
    renderPlan: () => renderPlan(catalog, currentGoal, explicitPlan),
  };
}

// ---------- model-visible 工具 ----------
function toolResultView(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

function assertGoalArgument(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('arguments must be a plain object');
  }
  if (typeof args.goal !== 'string' || args.goal.trim() === '') {
    throw new TypeError('goal must be a non-empty string');
  }
  return args.goal;
}

function optionalInteger(value, label) {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) throw new RangeError(`${label} must be an integer`);
  return value;
}

/** 生成 model-visible 工具定义：模型据此查看计划并驱动真实执行循环。 */
export function createOrchestratorTools(service) {
  return [
    {
      name: PLAN_TOOL,
      description:
        'Plan a deterministic Frogent drug-discovery stage pipeline from a natural-language goal and the '
        + 'currently registered MCP tool catalog. Returns the planned stages (with the deterministically '
        + 'selected tool per capability) and the skipped stages with reasons. Planning only; it does not '
        + 'execute tools.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Natural-language drug-discovery goal.' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      output: { schema: {}, render: (_args, value) => toolResultView(value) },
      async execute(args) {
        const goal = assertGoalArgument(args);
        return service.plan(goal);
      },
    },
    {
      name: ORCHESTRATE_TOOL,
      description:
        'Run the Frogent orchestration loop for a natural-language goal: plan from the registered MCP tool '
        + 'catalog, then execute the stages in dependency order with output cascading, bounded retries, '
        + 'timeouts, dedupe and failure classification. Execution stops at the first failed stage and returns '
        + 'the executed steps, failures and the run id for getRun lookup.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Natural-language drug-discovery goal.' },
          input: {
            type: 'object',
            additionalProperties: true,
            description: 'Initial payload passed to the first planned stage.',
          },
          maxAttempts: { type: 'integer', description: 'Attempts per stage (>=1); defaults to 2.' },
          timeoutMs: { type: 'integer', description: 'Per-attempt timeout in ms (>=1); defaults to 30000.' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      output: { schema: {}, render: (_args, value) => toolResultView(value) },
      async execute(args, exec) {
        const goal = assertGoalArgument(args);
        const input = args.input === undefined ? {} : args.input;
        if (input === null || typeof input !== 'object' || Array.isArray(input)) {
          throw new TypeError('input must be a plain object');
        }
        const options = {
          maxAttempts: optionalInteger(args.maxAttempts, 'maxAttempts'),
          timeoutMs: optionalInteger(args.timeoutMs, 'timeoutMs'),
          signal: exec && exec.signal ? exec.signal : undefined,
        };
        return service.run(goal, input, options);
      },
    },
  ];
}

// ---------- 插件入口 ----------
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  assertPlainObject(config, 'config');

  const orchestrator = createOrchestrator();
  const service = orchestrator.service;

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}/catalog`,
      order: 60,
      text: orchestrator.renderCatalog,
    });
    ctx.systemPrompt.section({
      name: `${PREFIX}/plan`,
      order: 61,
      text: orchestrator.renderPlan,
    });
  }

  // 真实驱动入口：模型可见工具，调用同一服务实例（计划/重试/终止真正控制执行循环）。
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const definition of createOrchestratorTools(service)) {
      ctx.tools.register(definition);
    }
  }

  return service;
}

export default { name, inject, apply };