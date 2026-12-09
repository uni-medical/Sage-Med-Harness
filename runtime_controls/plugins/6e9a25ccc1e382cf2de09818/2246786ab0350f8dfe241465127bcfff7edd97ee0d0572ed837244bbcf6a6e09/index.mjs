// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'scitoolkg-orchestrator';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'scitoolkg';

/** systemPrompt 中规划协议的上下文名。 */
export const PLAN_CONTEXT_NAME = `${PREFIX}-plan-chain`;
/** 模型可见的编排入口工具名。 */
export const ORCHESTRATOR_TOOL_NAME = 'scitoolkg_orchestrate';

function norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

/**
 * 纯逻辑：对工具依赖图做拓扑排序。
 * nodes: [{name, inputs:[fmt], outputs:[fmt], requires:[toolName]}]
 * 返回 {order:[name], cycles:[[name...]]}
 */
export function topoSort(nodes) {
  if (!Array.isArray(nodes)) throw new TypeError('nodes must be an array');
  const byName = new Map();
  for (const n of nodes) {
    if (!n || typeof n.name !== 'string' || n.name.trim() === '') {
      throw new TypeError('each node needs a non-empty name');
    }
    if (byName.has(n.name)) throw new Error(`duplicate tool name: ${n.name}`);
    byName.set(n.name, n);
  }
  const indeg = new Map();
  const adj = new Map();
  for (const n of byName.keys()) {
    indeg.set(n, 0);
    adj.set(n, []);
  }
  for (const n of byName.values()) {
    const reqs = Array.isArray(n.requires) ? n.requires : [];
    for (const r of reqs) {
      if (!byName.has(r)) throw new Error(`unknown dependency ${r} of ${n.name}`);
      adj.get(r).push(n.name);
      indeg.set(n.name, indeg.get(n.name) + 1);
    }
  }
  const ready = [...byName.keys()].filter((k) => indeg.get(k) === 0).sort();
  const order = [];
  while (ready.length) {
    const cur = ready.shift();
    order.push(cur);
    for (const nxt of adj.get(cur).slice().sort()) {
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) {
        ready.push(nxt);
        ready.sort();
      }
    }
  }
  const cycles = [];
  if (order.length !== byName.size) {
    const remaining = [...byName.keys()].filter((k) => !order.includes(k)).sort();
    cycles.push(remaining);
  }
  return { order, cycles };
}

/** 工具名可被查询命中的键：全名与命名空间后的本地名。 */
function nameKeys(toolName) {
  const keys = new Set([norm(toolName)]);
  const sep = toolName.lastIndexOf(':');
  if (sep >= 0 && sep < toolName.length - 1) keys.add(norm(toolName.slice(sep + 1)));
  return [...keys].filter(Boolean);
}

/** 查询分词：格式关键词按整词命中，避免 'cas' 命中 'forecast' 这类子串误判。 */
function queryTokens(q) {
  return new Set(q.split(/[^a-z0-9]+/).filter(Boolean));
}

/**
 * 纯逻辑：从查询中挑选候选工具。
 * 命中规则：查询文本包含工具名（全名或命名空间后的本地名，忽略大小写）
 * 或查询中出现工具任一输入/输出格式关键词（整词匹配）。
 * 返回按命中分数降序、同分按名称升序的候选名列表。
 */
export function selectCandidates(query, nodes) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(nodes)) throw new TypeError('nodes must be an array');
  const q = norm(query);
  const tokens = queryTokens(q);
  const scored = [];
  for (const n of nodes) {
    if (!n || typeof n.name !== 'string') continue;
    let score = 0;
    if (nameKeys(n.name).some((key) => q.includes(key))) score += 3;
    for (const f of [...(n.inputs || []), ...(n.outputs || [])]) {
      const k = norm(f);
      if (k && tokens.has(k)) score += 1;
    }
    if (score > 0) scored.push({ name: n.name, score });
  }
  scored.sort((a, b) => (b.score - a.score) || a.name.localeCompare(b.name));
  return scored.map((s) => s.name);
}

/**
 * 纯逻辑：把候选集合闭包到依赖闭包（含所有 requires 传递依赖）。
 */
export function closeOverDependencies(selected, nodes) {
  if (!Array.isArray(selected)) throw new TypeError('selected must be an array');
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const out = new Set();
  const stack = [...selected];
  while (stack.length) {
    const cur = stack.pop();
    if (out.has(cur)) continue;
    const node = byName.get(cur);
    if (!node) throw new Error(`unknown tool in selection: ${cur}`);
    out.add(cur);
    for (const r of node.requires || []) stack.push(r);
  }
  return [...out].sort();
}

/**
 * 纯逻辑：构建 Plan Chain。
 * 返回 {chain:[{step, tool, inputFrom, expectedInput, expectedOutput}], cycles}
 * inputFrom: 'user' 表示取用户输入，否则为提供该步输入的上游工具名。
 */
export function buildPlan(query, nodes) {
  const candidates = selectCandidates(query, nodes);
  if (candidates.length === 0) {
    return { chain: [], cycles: [], reason: 'no-candidate-tools' };
  }
  const closed = closeOverDependencies(candidates, nodes);
  const subset = nodes.filter((n) => closed.includes(n.name));
  const { order, cycles } = topoSort(subset);
  if (cycles.length) {
    return { chain: [], cycles, reason: 'dependency-cycle' };
  }
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const position = new Map(order.map((toolName, index) => [toolName, index]));
  const chain = order.map((toolName, i) => {
    const node = byName.get(toolName);
    const reqs = (node.requires || []).filter((r) => position.has(r));
    reqs.sort((a, b) => position.get(a) - position.get(b));
    return {
      step: i,
      tool: toolName,
      inputFrom: reqs.length ? reqs[reqs.length - 1] : 'user',
      expectedInput: (node.inputs || []).slice(),
      expectedOutput: (node.outputs || []).slice(),
    };
  });
  return { chain, cycles: [], reason: 'ok' };
}

/**
 * 纯逻辑：校验一步的输入格式是否满足工具声明。
 * 返回 {ok:boolean, missing:[fmt]}
 */
export function checkInputFormats(step, providedFormats) {
  if (!step || typeof step !== 'object') throw new TypeError('step required');
  const provided = new Set((providedFormats || []).map(norm));
  const missing = (step.expectedInput || []).filter((f) => !provided.has(norm(f)));
  return { ok: missing.length === 0, missing };
}

/**
 * 纯逻辑：把执行记录归一化成按步号升序的列表。
 * records 可以是普通数组，也可以是编排器使用的“步号槽对象”：
 * records[step] 保留该步记录（成功或失败），records.length 表示实际执行的步数。
 */
export function listRecords(records) {
  if (Array.isArray(records)) return records.slice();
  if (!records || typeof records !== 'object') {
    throw new TypeError('records must be an array or a step record map');
  }
  return Object.keys(records)
    .filter((key) => /^(0|[1-9]\d*)$/.test(key))
    .map(Number)
    .sort((a, b) => a - b)
    .map((index) => records[index]);
}

/**
 * 纯逻辑：汇总执行记录。
 * records: [{step, tool, ok, output, error}] 或步号槽对象。
 */
export function summarize(records) {
  const list = listRecords(records);
  const ok = list.filter((r) => r && r.ok);
  const failed = list.filter((r) => r && !r.ok);
  return {
    total: list.length,
    succeeded: ok.length,
    failed: failed.length,
    completed: failed.length === 0 && list.length > 0,
    failures: failed.map((r) => ({ step: r.step, tool: r.tool, error: r.error })),
    outputs: ok.map((r) => ({ step: r.step, tool: r.tool, output: r.output })),
  };
}

/**
 * 与 @deepseek-ai/dsh-tools 的 defineTool 等价的本地定义构造器。
 *
 * 安装后的插件目录没有 @deepseek-ai/* 的解析路径（Profile 的 node_modules 只含 @local
 * 包），因此插件不静态导入该包；这里构造的仍是 ctx.tools.register 接受的同一形态：
 * {name, description, parameters(JSON Schema), output:{schema, render}, execute}。
 */
function toolDefinition({ name: toolName, description, parameters, output, execute }) {
  return {
    name: toolName,
    description,
    parameters,
    output: {
      schema: output.schema,
      render: output.render,
    },
    async execute(args, exec) {
      return execute(args, exec);
    },
  };
}

const ORCHESTRATION_TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['plan', 'execute', 'summary'],
      description: 'plan: build a Plan Chain from the query; execute: run a planned chain; summary: report a run.',
    },
    query: {
      type: 'string',
      description: 'Natural-language request used by action="plan" to select and order tools from the dependency graph.',
    },
    runId: {
      type: 'string',
      description: 'Run identifier returned by action="plan"; required by action="execute" and action="summary".',
    },
    input: {
      description: 'User input forwarded to the head of the chain for action="execute" (any JSON value).',
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const ORCHESTRATION_TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string' },
    runId: { type: 'string' },
    reason: { type: 'string' },
    chain: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          step: { type: 'integer' },
          tool: { type: 'string' },
          inputFrom: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
    summary: { type: 'object', additionalProperties: true },
    records: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    },
  },
  required: ['action'],
  additionalProperties: true,
};

function requireString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

/**
 * 构造模型可见的编排入口工具：模型通过它真正调用 scitoolkgOrchestrator 的
 * plan/execute/summary，而不是只在 systemPrompt 里看到一段无法调用的协议。
 */
export function createOrchestrationTool(service) {
  if (!service || typeof service.plan !== 'function' || typeof service.execute !== 'function') {
    throw new TypeError('service with plan/execute required');
  }
  return toolDefinition({
    name: ORCHESTRATOR_TOOL_NAME,
    description:
      'SciToolKG tool-chain orchestration: plan an ordered chain from a query, execute it step by step with output forwarding and format checks, then report the summary. Use action="plan" first, then action="execute" with the returned runId, and action="summary" to inspect a run.',
    parameters: ORCHESTRATION_TOOL_PARAMETERS,
    output: {
      schema: ORCHESTRATION_TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const action = args && args.action;
      if (action === 'plan') {
        const query = requireString(args.query, 'query');
        const planned = service.plan(query);
        return { action, runId: planned.runId, reason: planned.reason, chain: planned.chain };
      }
      if (action === 'execute') {
        const runId = requireString(args.runId, 'runId');
        const result = await service.execute(runId, args.input);
        const stored = service.getRun(runId);
        return {
          action,
          runId,
          reason: stored.plan && stored.plan.reason,
          chain: stored.plan && stored.plan.chain,
          summary: result.summary,
          records: listRecords(result.records),
        };
      }
      if (action === 'summary') {
        const runId = requireString(args.runId, 'runId');
        const stored = service.getRun(runId);
        return {
          action,
          runId,
          reason: stored.plan && stored.plan.reason,
          chain: stored.plan && stored.plan.chain,
          summary: summarize(stored.records),
          records: listRecords(stored.records),
        };
      }
      throw new TypeError('action must be one of plan, execute, summary');
    },
  });
}

/** 读取用户输入中的显式格式元数据信封 {formats, value}。 */
function formatEnvelope(userInput) {
  if (!userInput || typeof userInput !== 'object' || Array.isArray(userInput)) return null;
  return Array.isArray(userInput.formats) ? userInput : null;
}

/** 用户传给链首的真实值：只有显式格式信封才拆出 value，普通标量/对象原样使用。 */
function headInput(userInput, envelope) {
  return envelope ? userInput.value : userInput;
}

/**
 * 创建编排服务实例。
 */
export function createOrchestrator() {
  const tools = new Map();
  const runs = new Map();

  function registerTool(def) {
    if (!def || typeof def !== 'object') throw new TypeError('tool definition required');
    assertNonEmptyString(def.name, 'tool.name');
    if (tools.has(def.name)) throw new Error(`tool already registered: ${def.name}`);
    if (typeof def.run !== 'function') throw new TypeError('tool.run must be a function');
    const node = {
      name: def.name,
      inputs: Array.isArray(def.inputs) ? def.inputs.slice() : [],
      outputs: Array.isArray(def.outputs) ? def.outputs.slice() : [],
      requires: Array.isArray(def.requires) ? def.requires.slice() : [],
      run: def.run,
    };
    tools.set(def.name, node);
    return node.name;
  }

  function listTools() {
    return [...tools.values()].map((t) => ({
      name: t.name,
      inputs: t.inputs.slice(),
      outputs: t.outputs.slice(),
      requires: t.requires.slice(),
    }));
  }

  function plan(query) {
    const nodes = listTools();
    const result = buildPlan(query, nodes);
    const runId = randomUUID();
    runs.set(runId, { runId, query, plan: result, records: {} });
    return { runId, ...result };
  }

  async function execute(runId, userInput) {
    const run = runs.get(runId);
    if (!run) throw new Error(`unknown runId: ${runId}`);
    if (!run.plan || !Array.isArray(run.plan.chain) || run.plan.chain.length === 0) {
      throw new Error('plan has no executable chain');
    }
    const envelope = formatEnvelope(userInput);
    const records = {};
    const outputsByTool = new Map();
    let executed = 0;

    for (const step of run.plan.chain) {
      const node = tools.get(step.tool);
      if (!node) {
        records[step.step] = { step: step.step, tool: step.tool, ok: false, error: 'tool-not-registered' };
        break;
      }
      let input;
      let providedFormats = null;
      if (step.inputFrom === 'user') {
        input = headInput(userInput, envelope);
        // 缺少显式格式元数据时不能假定用户输入格式错误：裸标量/对象是合法链首输入。
        providedFormats = envelope ? envelope.formats : null;
      } else {
        const upstream = outputsByTool.get(step.inputFrom);
        if (!upstream) {
          records[step.step] = {
            step: step.step,
            tool: step.tool,
            ok: false,
            error: `missing-upstream-output:${step.inputFrom}`,
          };
          break;
        }
        input = upstream.output;
        // 跨步校验用上一步真实产出的格式：优先执行结果自报的 formats，
        // 否则退回上一步声明的 outputs。绝不使用本步自己的 inputs 充当“已提供格式”。
        providedFormats = upstream.formats || upstream.declaredOutputs;
      }
      if (providedFormats) {
        const fmt = checkInputFormats(step, providedFormats);
        if (!fmt.ok) {
          records[step.step] = {
            step: step.step,
            tool: step.tool,
            ok: false,
            error: `input-format-mismatch:${fmt.missing.join(',')}`,
          };
          break;
        }
      }
      try {
        executed += 1;
        const out = await node.run(input);
        const reported = out && typeof out === 'object' && Array.isArray(out.formats) ? out.formats.slice() : null;
        outputsByTool.set(step.tool, { output: out, formats: reported, declaredOutputs: node.outputs.slice() });
        records[step.step] = { step: step.step, tool: step.tool, ok: true, output: out };
      } catch (err) {
        records[step.step] = {
          step: step.step,
          tool: step.tool,
          ok: false,
          error: String(err && err.message ? err.message : err),
        };
        break;
      }
    }

    // 槽对象：按逻辑步号保留记录（含未执行的失败步），length 只计实际执行的步数。
    records.length = executed;
    run.records = records;
    return { runId, records, summary: summarize(records) };
  }

  function getRun(runId) {
    const run = runs.get(runId);
    if (!run) throw new Error(`unknown runId: ${runId}`);
    return { runId: run.runId, query: run.query, plan: run.plan, records: { ...run.records } };
  }

  return { registerTool, listTools, plan, execute, getRun };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  const service = createOrchestrator();
  ctx.provide(`${PREFIX}Orchestrator`, service);

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(service));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: PLAN_CONTEXT_NAME,
      order: 50,
      text: [
        'Tool orchestration protocol (scitoolkg):',
        '1. Register available tools with their input/output formats and dependencies.',
        '2. Call scitoolkgOrchestrator.plan(query) to obtain an ordered Plan Chain.',
        '3. Call scitoolkgOrchestrator.execute(runId, input) to run the chain step by step;',
        '   each step consumes the previous step output and format mismatches are reported, not skipped.',
        '4. Summarize using the returned summary; report failures explicitly instead of claiming success.',
        `5. The model-visible entry ${ORCHESTRATOR_TOOL_NAME} forwards action="plan"|"execute"|"summary" to the same service.`,
      ].join('\n'),
    });
  }

  return service;
}