// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'oncology-two-stage-orchestrator';

// 真实 Cordis 宿主在 apply 中只允许读取已 inject 的服务。本插件向真实系统提示贡献
// 策略段（ctx.systemPrompt.section），因此必须声明 systemPrompt 依赖；此前
// `inject = []` 导致 apply 读取 ctx.systemPrompt 时抛错、入口无法激活。
export const inject = ['systemPrompt'];

const PREFIX = 'oncologyTwoStage';
export const SERVICE_NAME = `${PREFIX}Orchestrator`;
export const POLICY_SECTION_NAME = `${PREFIX}-policy`;

const DEFAULT_MAX_TOOL_CALLS = 10;
const DEFAULT_MAX_SUBQUERIES = 12;
const DEFAULT_TOP_K = 40;
const DEFAULT_KEEP = 10;

// ---------- 纯逻辑：工具规格与参数校验 ----------

export function normalizeToolSpecs(specs) {
  if (!Array.isArray(specs)) throw new TypeError('toolSpecs must be an array');
  const seen = new Set();
  const out = [];
  for (const spec of specs) {
    if (!spec || typeof spec !== 'object') throw new TypeError('tool spec must be an object');
    const { name: toolName, description, parameters } = spec;
    if (typeof toolName !== 'string' || toolName.length === 0) {
      throw new TypeError('tool spec requires non-empty string name');
    }
    if (seen.has(toolName)) throw new Error(`duplicate tool name: ${toolName}`);
    seen.add(toolName);
    const params = parameters === undefined ? {} : parameters;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      throw new TypeError(`tool ${toolName} parameters must be an object`);
    }
    const required = params.required === undefined ? [] : params.required;
    if (!Array.isArray(required) || required.some((r) => typeof r !== 'string')) {
      throw new TypeError(`tool ${toolName} parameters.required must be string array`);
    }
    const properties = params.properties === undefined ? {} : params.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      throw new TypeError(`tool ${toolName} parameters.properties must be an object`);
    }
    out.push({
      name: toolName,
      description: typeof description === 'string' ? description : '',
      required: [...required],
      properties: { ...properties },
    });
  }
  return out;
}

export function validateToolCall(call, specs) {
  if (!call || typeof call !== 'object') return { ok: false, reason: 'call must be an object' };
  const { tool, args } = call;
  if (typeof tool !== 'string' || tool.length === 0) return { ok: false, reason: 'tool name required' };
  const spec = specs.find((s) => s.name === tool);
  if (!spec) return { ok: false, reason: `unknown tool: ${tool}` };
  const a = args === undefined ? {} : args;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'args must be an object' };
  for (const key of spec.required) {
    if (!(key in a) || a[key] === undefined || a[key] === null) {
      return { ok: false, reason: `missing required arg: ${key}` };
    }
  }
  return { ok: true, tool, args: { ...a } };
}

// ---------- 纯逻辑：计划与批次 ----------

export function buildPlan({ patientContext, question, maxToolCalls = DEFAULT_MAX_TOOL_CALLS } = {}) {
  if (typeof patientContext !== 'string' || patientContext.trim().length === 0) {
    throw new TypeError('patientContext must be a non-empty string');
  }
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0) {
    throw new TypeError('maxToolCalls must be a non-negative integer');
  }
  return {
    stage: 'plan',
    patientContext,
    question,
    maxToolCalls,
    steps: [
      { id: 'collect-context', kind: 'context', description: 'collect clinical and genomic information from patient context' },
      { id: 'select-tools', kind: 'tool-selection', description: 'select tools from JSON specs based on patient context and question' },
      { id: 'run-tools', kind: 'tool-loop', description: 'iteratively invoke tools in parallel or sequential chains' },
      { id: 'retrieve', kind: 'rag', description: 'decompose question into subqueries and retrieve guideline passages' },
      { id: 'answer', kind: 'generate', description: 'synthesize structured answer with citations' },
    ],
  };
}

export function planBatches(calls, { maxToolCalls = DEFAULT_MAX_TOOL_CALLS } = {}) {
  if (!Array.isArray(calls)) throw new TypeError('calls must be an array');
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0) {
    throw new TypeError('maxToolCalls must be a non-negative integer');
  }
  const accepted = [];
  const rejected = [];
  for (const call of calls) {
    if (accepted.length >= maxToolCalls) {
      rejected.push({ call, reason: `maxToolCalls exceeded: per-invocation budget is ${maxToolCalls}` });
      continue;
    }
    accepted.push(call);
  }
  const parallel = [];
  const sequential = [];
  for (const call of accepted) {
    if (call && call.dependsOn && Array.isArray(call.dependsOn) && call.dependsOn.length > 0) {
      sequential.push(call);
    } else {
      parallel.push(call);
    }
  }
  return { parallel, sequential, rejected };
}

/**
 * 把已记录的前序工具输出注入依赖调用：`args.upstream` 保存依赖名到结果的映射，
 * 使下游工具步骤持有真实上游数据（论文的串行链式语义），而不是只保留 dependsOn 标签。
 */
export function resolveChainInputs(call, results, specs) {
  if (!call || typeof call !== 'object') throw new TypeError('call must be an object');
  const deps = Array.isArray(call.dependsOn) ? call.dependsOn : [];
  if (specs && deps.some((dep) => typeof dep === 'string' && !specs.some((s) => s.name === dep))) {
    const unknown = deps.find((dep) => typeof dep === 'string' && !specs.some((s) => s.name === dep));
    return { ok: false, reason: `missing dependency (unknown tool): ${String(unknown)}` };
  }
  const injected = {};
  for (const dep of deps) {
    if (typeof dep !== 'string' || !dep) return { ok: false, reason: 'missing dependency name' };
    if (!results || !(dep in results)) {
      return { ok: false, reason: `missing dependency result: ${dep}` };
    }
    injected[dep] = results[dep];
  }
  return { ok: true, args: { ...(call.args || {}), ...(deps.length ? { upstream: injected } : {}) } };
}

/**
 * 校验 + 依赖解析 + 预算切分。只有同时通过 JSON 规格校验和依赖解析的调用才占用预算；
 * 失败调用带原因返回，并由调用方写入 run 记录。
 */
export function scheduleCalls(calls, specs, results, { maxToolCalls = DEFAULT_MAX_TOOL_CALLS } = {}) {
  if (!Array.isArray(calls)) throw new TypeError('calls must be an array');
  const invalid = [];
  const schedulable = [];
  for (const call of calls) {
    const verdict = validateToolCall(call, specs);
    if (!verdict.ok) {
      invalid.push({ call, reason: verdict.reason });
      continue;
    }
    const deps = Array.isArray(call.dependsOn) ? call.dependsOn : [];
    if (deps.length === 0) {
      schedulable.push({ ...call, args: verdict.args });
      continue;
    }
    const chained = resolveChainInputs({ ...call, args: verdict.args }, results, specs);
    if (!chained.ok) {
      invalid.push({ call, reason: chained.reason });
      continue;
    }
    schedulable.push({ ...call, args: chained.args, dependsOn: [...deps] });
  }
  const batches = planBatches(schedulable, { maxToolCalls });
  return { ...batches, invalid };
}

// ---------- 纯逻辑：RAG 子查询与去重 ----------

export function decomposeSubqueries(question, toolResults, { maxSubqueries = DEFAULT_MAX_SUBQUERIES } = {}) {
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  if (!Number.isInteger(maxSubqueries) || maxSubqueries < 1) {
    throw new TypeError('maxSubqueries must be a positive integer');
  }
  const base = question
    .split(/[?？;；\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const fromTools = [];
  if (toolResults && typeof toolResults === 'object') {
    for (const [toolName, value] of Object.entries(toolResults)) {
      if (value && typeof value === 'object' && typeof value.summary === 'string' && value.summary.trim()) {
        fromTools.push(`${toolName}: ${value.summary.trim()}`);
      }
    }
  }
  const merged = [...base, ...fromTools];
  const seen = new Set();
  const out = [];
  for (const q of merged) {
    const key = q.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(q);
    if (out.length >= maxSubqueries) break;
  }
  return out;
}

export function dedupePassages(passages, { keep = DEFAULT_KEEP } = {}) {
  if (!Array.isArray(passages)) throw new TypeError('passages must be an array');
  if (!Number.isInteger(keep) || keep < 0) throw new TypeError('keep must be a non-negative integer');
  const seen = new Set();
  const out = [];
  for (const p of passages) {
    if (!p || typeof p !== 'object') continue;
    const text = typeof p.text === 'string' ? p.text.trim() : '';
    if (!text) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ source: typeof p.source === 'string' ? p.source : 'unknown', text });
    if (out.length >= keep) break;
  }
  return out;
}

export function formatRetrievedContext(passages) {
  if (!Array.isArray(passages)) throw new TypeError('passages must be an array');
  return passages
    .map((p, i) => `Source [${i + 1}] (${p.source}): ${p.text}`)
    .join('\n\n');
}

export function buildAnswerSkeleton({ question, toolResults, passages } = {}) {
  if (typeof question !== 'string' || question.trim().length === 0) {
    throw new TypeError('question must be a non-empty string');
  }
  const tools = toolResults && typeof toolResults === 'object' ? Object.keys(toolResults) : [];
  const sources = Array.isArray(passages) ? passages.length : 0;
  return {
    sections: [
      { heading: 'Current disease state', evidence: tools.length ? 'tool results' : 'patient context only' },
      { heading: 'Molecular profile', evidence: tools.includes('check_mutations') ? 'tool results' : 'patient context only' },
      { heading: 'Treatment options', evidence: sources > 0 ? 'retrieved guidelines' : 'no retrieval' },
      { heading: 'Missing information', evidence: 'self-assessment' },
    ],
    citationRequired: true,
    maxSentencesPerCitation: 2,
    toolCount: tools.length,
    sourceCount: sources,
  };
}

// ---------- 编排服务 ----------

function callName(call) {
  return call && typeof call === 'object' && typeof call.tool === 'string' ? call.tool : null;
}

export function createOrchestrator(config = {}) {
  const maxToolCalls = Number.isInteger(config.maxToolCalls) ? config.maxToolCalls : DEFAULT_MAX_TOOL_CALLS;
  const maxSubqueries = Number.isInteger(config.maxSubqueries) ? config.maxSubqueries : DEFAULT_MAX_SUBQUERIES;
  const topK = Number.isInteger(config.topK) ? config.topK : DEFAULT_TOP_K;
  const keep = Number.isInteger(config.keep) ? config.keep : DEFAULT_KEEP;
  const runs = new Map();

  function requireRun(runId) {
    const record = runs.get(runId);
    if (!record) throw new Error(`unknown run: ${runId}`);
    return record;
  }

  function startRun({ patientContext, question, toolSpecs } = {}) {
    const specs = normalizeToolSpecs(toolSpecs || []);
    const plan = buildPlan({ patientContext, question, maxToolCalls });
    const runId = randomUUID();
    const record = {
      runId,
      plan,
      specs,
      calls: [],
      results: {},
      invalid: [],
      rejected: [],
      skipped: [],
      failed: [],
      status: 'planned',
    };
    runs.set(runId, record);
    return { runId, plan, toolNames: specs.map((s) => s.name) };
  }

  function submitCalls(runId, calls) {
    const record = requireRun(runId);
    if (!Array.isArray(calls)) throw new TypeError('calls must be an array');
    const outcome = scheduleCalls(calls, record.specs, record.results, { maxToolCalls });
    for (const entry of outcome.invalid) {
      record.invalid.push({ tool: callName(entry.call), reason: entry.reason });
    }
    for (const entry of outcome.rejected) {
      const skip = { tool: callName(entry.call), reason: entry.reason };
      record.rejected.push(skip);
      record.skipped.push(skip);
    }
    record.calls.push(...outcome.parallel, ...outcome.sequential);
    record.status = 'tools-planned';
    return outcome;
  }

  function recordResult(runId, toolName, result, options = {}) {
    const record = requireRun(runId);
    if (typeof toolName !== 'string' || !toolName) throw new TypeError('toolName required');
    const failed = options && options.status === 'failed';
    const reason = options && typeof options.reason === 'string' ? options.reason : null;
    record.results[toolName] = result;
    if (failed) record.failed.push({ tool: toolName, reason: reason || 'tool reported failure' });
    return { recorded: toolName, total: Object.keys(record.results).length, status: failed ? 'failed' : 'succeeded' };
  }

  function prepareRetrieval(runId) {
    const record = requireRun(runId);
    const subqueries = decomposeSubqueries(record.plan.question, record.results, { maxSubqueries });
    record.status = 'retrieval-planned';
    return { subqueries, topK, keep };
  }

  function finalize(runId, passages) {
    const record = requireRun(runId);
    const deduped = dedupePassages(passages || [], { keep });
    const context = formatRetrievedContext(deduped);
    const skeleton = buildAnswerSkeleton({
      question: record.plan.question,
      toolResults: record.results,
      passages: deduped,
    });
    record.status = 'ready-to-generate';
    record.finalized = { passageCount: deduped.length, sourceCount: skeleton.sourceCount };
    return { context, skeleton, passageCount: deduped.length };
  }

  function getRun(runId) {
    const record = runs.get(runId);
    if (!record) return null;
    return {
      runId,
      status: record.status,
      callCount: record.calls.length,
      resultKeys: Object.keys(record.results),
      parallelCount: record.calls.filter((call) => !(call.dependsOn && call.dependsOn.length)).length,
      sequentialCount: record.calls.filter((call) => call.dependsOn && call.dependsOn.length).length,
      // 保留每次调用的跳过/失败原因，而不是只留在一次性的批次响应里。
      invalid: record.invalid.slice(),
      rejected: record.rejected.slice(),
      skipped: record.skipped.slice(),
      failed: record.failed.slice(),
    };
  }

  return { startRun, submitCalls, recordResult, prepareRetrieval, finalize, getRun };
}

export function apply(ctx, config = {}) {
  const service = createOrchestrator(config);
  ctx.provide(SERVICE_NAME, service);
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('apply requires ctx.systemPrompt.section (declare systemPrompt in inject)');
  }
  const budget = Number.isInteger(config.maxToolCalls) ? config.maxToolCalls : DEFAULT_MAX_TOOL_CALLS;
  ctx.systemPrompt.section({
    name: POLICY_SECTION_NAME,
    order: 60,
    text: () => `When solving an oncology case, first build an action plan, then select tools from the provided JSON specs, invoke them in parallel or as sequential chains (upstream outputs feed downstream inputs), and finally retrieve guideline passages before writing a cited answer. Never exceed the configured tool-call budget (${budget} calls per invocation).`,
  });
  return service;
}