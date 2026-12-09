// LOCKED: false
// ESCARGOT-style orchestration extension for DSH.
//
// The plugin keeps the paper's decision pipeline (strategy generation and
// weighted selection -> plan/code generation -> GoT XML compilation with
// bounded strategy regeneration -> dependency-ordered execution with bounded
// self-debug -> knowledge-channel arbitration with vector fallback ->
// synthesis) as deterministic, assertable pure functions plus an injectable
// orchestrator service. It does NOT replace the native Agent loop; instead it
// registers one global DSH tool so the native Agent can actually drive the
// control algorithm. All model/graph/vector work is injected by adapters: the
// plugin performs no network access, reads no environment variable and makes
// no LLM call of its own.
import { randomUUID } from 'node:crypto';

export const name = 'escargot-orchestration';
export const inject = ['tools'];

const PREFIX = 'escargotOrchestration';
export const SERVICE_NAME = `${PREFIX}Service`;
export const TOOL_NAME = 'escargot_orchestrate';

/* ------------------------------------------------------------------ *
 * 纯逻辑：策略打分与选优
 * ------------------------------------------------------------------ */

export const DEFAULT_STRATEGY_COUNT = 3;

export const DEFAULT_WEIGHTS = Object.freeze({
  clarity: 0.4,
  comprehensiveness: 0.35,
  schemaAlignment: 0.25,
});

export const STRATEGY_DIMENSIONS = Object.freeze(['clarity', 'comprehensiveness', 'schemaAlignment']);

export function normalizeWeights(weights = DEFAULT_WEIGHTS) {
  if (weights === null || typeof weights !== 'object') {
    throw new TypeError('weights must be an object');
  }
  const keys = STRATEGY_DIMENSIONS;
  const out = {};
  let sum = 0;
  for (const k of keys) {
    const v = weights[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new RangeError(`weight ${k} must be a finite non-negative number`);
    }
    out[k] = v;
    sum += v;
  }
  if (sum <= 0) throw new RangeError('weights must not all be zero');
  for (const k of keys) out[k] = out[k] / sum;
  return out;
}

export function scoreStrategy(strategy, weights = DEFAULT_WEIGHTS) {
  if (strategy === null || typeof strategy !== 'object') {
    throw new TypeError('strategy must be an object');
  }
  const w = normalizeWeights(weights);
  let total = 0;
  for (const d of STRATEGY_DIMENSIONS) {
    const v = strategy[d];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new RangeError(`strategy.${d} must be a number in [0,1]`);
    }
    total += v * w[d];
  }
  return total;
}

export function selectBestStrategy(strategies, weights = DEFAULT_WEIGHTS) {
  if (!Array.isArray(strategies) || strategies.length === 0) {
    throw new RangeError('strategies must be a non-empty array');
  }
  const w = normalizeWeights(weights);
  let bestIndex = 0;
  let bestScore = -Infinity;
  const scores = [];
  for (let i = 0; i < strategies.length; i += 1) {
    const s = scoreStrategy(strategies[i], w);
    scores.push(s);
    if (s > bestScore) {
      bestScore = s;
      bestIndex = i;
    }
  }
  return { index: bestIndex, score: bestScore, scores, strategy: strategies[bestIndex] };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：GoT 计划编译 / XML 序列化 / 回读校验
 * ------------------------------------------------------------------ */

export const NODE_KINDS = Object.freeze(['compute', 'retrieval', 'synthesis']);

export function compilePlan(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new RangeError('plan must contain at least one node');
  }
  const ids = new Set();
  const compiled = [];
  for (const n of nodes) {
    if (n === null || typeof n !== 'object') throw new TypeError('node must be an object');
    const { id, code, inputs = [], kind = 'compute' } = n;
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('node.id must be a non-empty string');
    if (ids.has(id)) throw new RangeError(`duplicate node id: ${id}`);
    if (typeof code !== 'string' || code.trim().length === 0) throw new TypeError(`node ${id} must have non-empty code`);
    if (!Array.isArray(inputs)) throw new TypeError(`node ${id} inputs must be an array`);
    if (!NODE_KINDS.includes(kind)) {
      throw new RangeError(`node ${id} has unknown kind: ${kind}`);
    }
    ids.add(id);
    compiled.push({ id, code, inputs: [...inputs], kind });
  }
  for (const n of compiled) {
    for (const dep of n.inputs) {
      if (!ids.has(dep)) throw new RangeError(`node ${n.id} depends on unknown node ${dep}`);
      if (dep === n.id) throw new RangeError(`node ${n.id} depends on itself`);
    }
  }
  return compiled;
}

export function topologicalOrder(plan) {
  const compiled = compilePlan(plan);
  const indegree = new Map();
  const dependents = new Map();
  for (const n of compiled) {
    indegree.set(n.id, n.inputs.length);
    dependents.set(n.id, []);
  }
  for (const n of compiled) {
    for (const dep of n.inputs) dependents.get(dep).push(n.id);
  }
  const queue = compiled.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const next of dependents.get(id)) {
      indegree.set(next, indegree.get(next) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (order.length !== compiled.length) {
    throw new RangeError('plan contains a cycle');
  }
  return order;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(value) {
  return String(value)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function serializePlanToXml(plan) {
  const compiled = compilePlan(plan);
  topologicalOrder(compiled);
  const lines = ['<got>'];
  for (const n of compiled) {
    lines.push(`  <node id="${escapeXml(n.id)}" kind="${escapeXml(n.kind)}">`);
    for (const dep of n.inputs) lines.push(`    <edge from="${escapeXml(dep)}"/>`);
    lines.push(`    <code>${escapeXml(n.code)}</code>`);
    lines.push('  </node>');
  }
  lines.push('</got>');
  return lines.join('\n');
}

export function parsePlanXml(xml) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    throw new TypeError('xml must be a non-empty string');
  }
  const trimmed = xml.trim();
  if (!trimmed.startsWith('<got>') || !trimmed.endsWith('</got>')) {
    throw new SyntaxError('xml must be wrapped in <got>...</got>');
  }
  const body = trimmed.slice('<got>'.length, trimmed.length - '</got>'.length);
  const nodeRe = /<node\s+id="([^"]*)"\s+kind="([^"]*)"\s*>([\s\S]*?)<\/node>/g;
  const nodes = [];
  let m;
  while ((m = nodeRe.exec(body)) !== null) {
    const id = unescapeXml(m[1]);
    const kind = unescapeXml(m[2]);
    const inner = m[3];
    const inputs = [];
    const edgeRe = /<edge\s+from="([^"]*)"\s*\/>/g;
    let e;
    while ((e = edgeRe.exec(inner)) !== null) inputs.push(unescapeXml(e[1]));
    const codeMatch = /<code>([\s\S]*?)<\/code>/.exec(inner);
    if (codeMatch === null) throw new SyntaxError(`node ${id} missing <code>`);
    nodes.push({ id, kind, inputs, code: unescapeXml(codeMatch[1]) });
  }
  if (nodes.length === 0) throw new SyntaxError('xml contains no nodes');
  const stripped = body.replace(nodeRe, '').replace(/\s+/g, '');
  if (stripped.length !== 0) throw new SyntaxError('xml contains unexpected content');
  return compilePlan(nodes);
}

export function compileOrReject(plan) {
  try {
    const xml = serializePlanToXml(plan);
    const roundTrip = parsePlanXml(xml);
    return { ok: true, xml, plan: roundTrip };
  } catch (err) {
    return { ok: false, error: { name: err.name, message: err.message } };
  }
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：自调试循环的错误分类与重试判定
 * ------------------------------------------------------------------ */

export const ERROR_CLASSES = Object.freeze({
  SYNTAX: 'syntax',
  NAME: 'name',
  TYPE: 'type',
  RETRIEVAL: 'retrieval',
  BUDGET: 'budget',
  UNKNOWN: 'unknown',
});

export function classifyError(err) {
  const msg = String((err && (err.message || err)) || '').toLowerCase();
  if (msg.includes('syntaxerror') || msg.includes('unexpected token') || msg.includes('unexpected end')) {
    return ERROR_CLASSES.SYNTAX;
  }
  if (msg.includes('is not defined') || msg.includes('referenceerror')) return ERROR_CLASSES.NAME;
  if (msg.includes('typeerror') || msg.includes('cannot read')) return ERROR_CLASSES.TYPE;
  if (msg.includes('token') || msg.includes('budget') || msg.includes('limit')) return ERROR_CLASSES.BUDGET;
  if (msg.includes('cypher') || msg.includes('query') || msg.includes('graph')) return ERROR_CLASSES.RETRIEVAL;
  return ERROR_CLASSES.UNKNOWN;
}

export function shouldRetry({ attempt, maxAttempts, errorClass }) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new RangeError('attempt must be a non-negative integer');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0) throw new RangeError('maxAttempts must be a non-negative integer');
  if (typeof errorClass !== 'string') throw new TypeError('errorClass must be a string');
  if (attempt >= maxAttempts) return false;
  if (errorClass === ERROR_CLASSES.BUDGET) return false;
  return true;
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：知识获取通道选择（Cypher 优先，向量兜底）
 * ------------------------------------------------------------------ */

export const CHANNEL = Object.freeze({ CYPHER: 'cypher', VECTOR: 'vector', NONE: 'none' });

/**
 * ESCARGOT's declared retrieval arbitration: prefer Cypher whenever it is
 * available and its request fits the token budget; otherwise fall back to the
 * vector store whenever that channel is available (this includes the
 * over-budget Cypher case); fail only when neither channel can serve the
 * request.
 */
export function chooseRetrievalChannel({ cypherAvailable, vectorAvailable = true, estimatedTokens, tokenBudget }) {
  if (typeof cypherAvailable !== 'boolean') throw new TypeError('cypherAvailable must be boolean');
  if (typeof vectorAvailable !== 'boolean') throw new TypeError('vectorAvailable must be boolean');
  if (typeof estimatedTokens !== 'number' || !Number.isFinite(estimatedTokens) || estimatedTokens < 0) {
    throw new RangeError('estimatedTokens must be a finite non-negative number');
  }
  if (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    throw new RangeError('tokenBudget must be a finite positive number');
  }
  if (cypherAvailable && estimatedTokens <= tokenBudget) return CHANNEL.CYPHER;
  if (vectorAvailable) return CHANNEL.VECTOR;
  return CHANNEL.NONE;
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：节点代码求值（宿主侧确定性适配器）
 * ------------------------------------------------------------------ */

/**
 * Evaluate one plan node's code as a JavaScript function body. `inputs` holds
 * the predecessor outputs keyed by node id, `node` the compiled node. The
 * paper executes Python cells; this host executes the caller-supplied
 * JavaScript body, which is the deterministic adaptation permitted for
 * acceptance.
 */
export async function evaluateNodeCode(code, inputs, node) {
  if (typeof code !== 'string' || code.trim().length === 0) {
    throw new TypeError('node code must be a non-empty string');
  }
  // eslint-disable-next-line no-new-func -- caller-supplied plan code is the mechanism
  const fn = new Function('inputs', 'node', code);
  const value = await fn(inputs, node);
  if (value === undefined) {
    throw new Error(`node ${node && node.id} code produced no output: the function body must return a value`);
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * 编排服务
 * ------------------------------------------------------------------ */

export function createOrchestrator(config = {}) {
  const strategyCount = config.strategyCount ?? DEFAULT_STRATEGY_COUNT;
  if (!Number.isInteger(strategyCount) || strategyCount < 1) {
    throw new RangeError('strategyCount must be a positive integer');
  }
  const weights = normalizeWeights(config.weights ?? DEFAULT_WEIGHTS);
  const maxDebugAttempts = config.maxDebugAttempts ?? 2;
  if (!Number.isInteger(maxDebugAttempts) || maxDebugAttempts < 0) {
    throw new RangeError('maxDebugAttempts must be a non-negative integer');
  }
  const tokenBudget = config.tokenBudget ?? 8000;
  if (typeof tokenBudget !== 'number' || !Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    throw new RangeError('tokenBudget must be a finite positive number');
  }
  const maxStrategyRegenerations = config.maxStrategyRegenerations ?? 1;
  if (!Number.isInteger(maxStrategyRegenerations) || maxStrategyRegenerations < 0) {
    throw new RangeError('maxStrategyRegenerations must be a non-negative integer');
  }

  const runs = new Map();

  function record(runId, entry) {
    const run = runs.get(runId);
    if (run) run.trace.push(entry);
  }

  async function plan(query, adapters = {}) {
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new TypeError('query must be a non-empty string');
    }
    const { generateStrategies, scoreStrategies, generatePlan } = adapters;
    if (typeof generateStrategies !== 'function') throw new TypeError('adapter generateStrategies is required');
    if (typeof generatePlan !== 'function') throw new TypeError('adapter generatePlan is required');

    const runId = randomUUID();
    runs.set(runId, { runId, query, trace: [], status: 'planning' });

    let regeneration = 0;
    let lastCompileError = null;
    for (;;) {
      const candidates = await generateStrategies({ query, count: strategyCount });
      if (!Array.isArray(candidates) || candidates.length === 0) {
        throw new RangeError('generateStrategies must return a non-empty array');
      }
      let scored = candidates;
      if (typeof scoreStrategies === 'function') {
        scored = await scoreStrategies({ query, strategies: candidates, weights });
        if (!Array.isArray(scored) || scored.length !== candidates.length) {
          throw new RangeError('scoreStrategies must return one entry per strategy');
        }
      }
      const best = selectBestStrategy(scored, weights);
      record(runId, { phase: 'strategy', regeneration, index: best.index, score: best.score });

      const rawPlan = await generatePlan({ query, strategy: best.strategy });
      const compiled = compileOrReject(rawPlan);
      if (compiled.ok) {
        const order = topologicalOrder(compiled.plan);
        const run = runs.get(runId);
        run.status = 'planned';
        run.plan = compiled.plan;
        run.xml = compiled.xml;
        run.order = order;
        run.strategy = best.strategy;
        run.strategyIndex = best.index;
        run.score = best.score;
        return {
          runId,
          strategy: best.strategy,
          strategyIndex: best.index,
          score: best.score,
          plan: compiled.plan,
          xml: compiled.xml,
          order,
        };
      }
      lastCompileError = compiled.error;
      record(runId, { phase: 'compile-failed', regeneration, error: compiled.error });
      if (regeneration >= maxStrategyRegenerations) {
        runs.get(runId).status = 'failed';
        const err = new Error(`plan compilation failed after ${regeneration + 1} attempt(s): ${compiled.error.message}`);
        err.code = 'ESCARGOT_COMPILE_FAILED';
        err.runId = runId;
        err.lastCompileError = lastCompileError;
        throw err;
      }
      regeneration += 1;
    }
  }

  async function execute(runId, adapters = {}) {
    const run = runs.get(runId);
    if (!run) throw new RangeError(`unknown runId: ${runId}`);
    if (run.status !== 'planned') throw new Error(`run ${runId} is not in planned state (${run.status})`);
    const { runNode, reviseCode, retrieve } = adapters;
    if (typeof runNode !== 'function') throw new TypeError('adapter runNode is required');

    const results = new Map();
    const nodeById = new Map(run.plan.map((n) => [n.id, n]));
    run.status = 'executing';

    for (const id of run.order) {
      const node = nodeById.get(id);
      const inputs = {};
      for (const dep of node.inputs) inputs[dep] = results.get(dep);

      let attempt = 0;
      let code = node.code;
      for (;;) {
        try {
          let value;
          if (node.kind === 'retrieval' && typeof retrieve === 'function') {
            const channel = chooseRetrievalChannel({
              cypherAvailable: Boolean(adapters.cypherAvailable),
              vectorAvailable: adapters.vectorAvailable === undefined ? true : Boolean(adapters.vectorAvailable),
              estimatedTokens: Number(adapters.estimatedTokens ?? 0),
              tokenBudget,
            });
            if (channel === CHANNEL.NONE) {
              const cypherState = adapters.cypherAvailable
                ? `cypher exceeds the token budget (${Number(adapters.estimatedTokens ?? 0)} > ${tokenBudget})`
                : 'cypher is unavailable';
              const err = new Error(`no retrieval channel available: ${cypherState} and vector retrieval is unavailable`);
              err.code = 'ESCARGOT_NO_CHANNEL';
              throw err;
            }
            record(runId, { phase: 'retrieval', node: id, channel });
            value = await retrieve({ node, code, inputs, channel });
          } else {
            value = await runNode({ node, code, inputs });
          }
          results.set(id, value);
          record(runId, { phase: 'node-ok', node: id, attempt });
          break;
        } catch (err) {
          const errorClass = classifyError(err);
          record(runId, { phase: 'node-failed', node: id, attempt, errorClass, message: String(err && err.message) });
          if (typeof reviseCode !== 'function' || !shouldRetry({ attempt, maxAttempts: maxDebugAttempts, errorClass })) {
            run.status = 'failed';
            const wrapped = new Error(`node ${id} failed: ${err && err.message}`);
            wrapped.code = 'ESCARGOT_NODE_FAILED';
            wrapped.runId = runId;
            wrapped.nodeId = id;
            wrapped.errorClass = errorClass;
            wrapped.cause = err;
            throw wrapped;
          }
          attempt += 1;
          const revised = await reviseCode({ node, code, inputs, error: err, errorClass, attempt });
          if (typeof revised !== 'string' || revised.trim().length === 0) {
            run.status = 'failed';
            const wrapped = new Error(`node ${id} revision produced no code`);
            wrapped.code = 'ESCARGOT_REVISION_EMPTY';
            wrapped.runId = runId;
            wrapped.nodeId = id;
            throw wrapped;
          }
          code = revised;
        }
      }
    }

    run.status = 'completed';
    run.results = results;
    return { runId, order: [...run.order], results: Object.fromEntries(results) };
  }

  function getRun(runId) {
    const run = runs.get(runId);
    if (!run) return null;
    return {
      runId: run.runId,
      status: run.status,
      trace: run.trace.map((t) => ({ ...t })),
      order: run.order ? [...run.order] : null,
      strategyIndex: run.strategyIndex ?? null,
      score: run.score ?? null,
    };
  }

  return {
    plan,
    execute,
    getRun,
    config: { strategyCount, weights, maxDebugAttempts, tokenBudget, maxStrategyRegenerations },
  };
}

/* ------------------------------------------------------------------ *
 * 模型可见的 DSH 工具：真实驱动编排算法
 * ------------------------------------------------------------------ */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStrategies(strategies) {
  if (!Array.isArray(strategies) || strategies.length === 0) {
    throw new TypeError('strategies must be a non-empty array of candidate strategy objects');
  }
  return strategies.map((strategy, index) => {
    if (!isPlainObject(strategy)) throw new TypeError(`strategies[${index}] must be an object`);
    const out = {};
    for (const dim of STRATEGY_DIMENSIONS) {
      const value = strategy[dim];
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new RangeError(`strategies[${index}].${dim} must be a number in [0,1]`);
      }
      out[dim] = value;
    }
    return out;
  });
}

function normalizeNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new TypeError('nodes must be a non-empty array of plan nodes');
  }
  return nodes.map((node, index) => {
    if (!isPlainObject(node)) throw new TypeError(`nodes[${index}] must be an object`);
    const { id, code, inputs, kind } = node;
    if (typeof id !== 'string' || id.length === 0) throw new TypeError(`nodes[${index}].id must be a non-empty string`);
    if (typeof code !== 'string' || code.trim().length === 0) {
      throw new TypeError(`node ${id} must have non-empty code`);
    }
    if (inputs !== undefined && !Array.isArray(inputs)) throw new TypeError(`node ${id} inputs must be an array`);
    if (inputs !== undefined && inputs.some((dep) => typeof dep !== 'string')) {
      throw new TypeError(`node ${id} inputs must be node id strings`);
    }
    if (kind !== undefined && !NODE_KINDS.includes(kind)) {
      throw new RangeError(`node ${id} has unknown kind: ${String(kind)} (expected compute, retrieval or synthesis)`);
    }
    return { id, code, inputs: inputs === undefined ? [] : [...inputs], kind: kind ?? 'compute' };
  });
}

function normalizeToolArguments(args) {
  if (!isPlainObject(args)) throw new TypeError('arguments must be an object');
  const { query, strategies, nodes } = args;
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new TypeError('query must be a non-empty string');
  }
  return { query, strategies: normalizeStrategies(strategies), nodes: normalizeNodes(nodes) };
}

/**
 * The model-facing tool schema: one object input that carries the query, the
 * caller-supplied strategy candidates and the plan nodes. `kind` may be
 * omitted and then means `compute`.
 */
export function escargotToolParameters() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: {
        type: 'string',
        description: 'The user/agent task this ESCARGOT orchestration run answers.',
      },
      strategies: {
        type: 'array',
        description: 'Candidate strategies to score; each is scored by clarity, comprehensiveness and schema alignment, and the highest weighted score is planned.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            clarity: { type: 'number', minimum: 0, maximum: 1 },
            comprehensiveness: { type: 'number', minimum: 0, maximum: 1 },
            schemaAlignment: { type: 'number', minimum: 0, maximum: 1 },
          },
          required: [...STRATEGY_DIMENSIONS],
        },
      },
      nodes: {
        type: 'array',
        description: 'Plan nodes. code is a JavaScript function body executed with `inputs` (predecessor outputs keyed by node id) and `node` in scope and must return the node output.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: 'Unique node id.' },
            code: { type: 'string', description: 'JavaScript function body, e.g. "return inputs.a * 3".' },
            inputs: {
              type: 'array',
              items: { type: 'string' },
              description: 'Dependency node ids whose outputs are passed as named inputs.',
            },
            kind: {
              type: 'string',
              enum: [...NODE_KINDS],
              description: 'compute (default), retrieval or synthesis.',
            },
          },
          required: ['id', 'code'],
        },
      },
    },
    required: ['query', 'strategies', 'nodes'],
  };
}

/**
 * Build the single global ESCARGOT tool. Every call routes through the same
 * orchestrator instance the plugin provided, so `runId` values resolve in that
 * installed service and its trace.
 */
export function createEscargotTool(orchestrator) {
  if (!orchestrator || typeof orchestrator.plan !== 'function' || typeof orchestrator.execute !== 'function') {
    throw new TypeError('createEscargotTool requires the orchestrator service');
  }
  return {
    name: TOOL_NAME,
    description:
      'Run the ESCARGOT orchestration pipeline: score the supplied candidate strategies and select the highest '
      + 'weighted one, compile the supplied plan nodes into a Graph-of-Thoughts XML plan (invalid plans are '
      + 'rejected before execution so the caller can regenerate them), execute the nodes in dependency order '
      + 'passing predecessor outputs as inputs, and return the run id, selected strategy, execution order and '
      + 'node outputs. Deterministic host-side execution; this tool makes no model call.',
    parameters: escargotToolParameters(),
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const { query, strategies, nodes } = normalizeToolArguments(args);
      let planned;
      try {
        planned = await orchestrator.plan(query, {
          // The caller supplies the candidate pool; the service scores exactly
          // these candidates and selects the winner by the configured weights.
          generateStrategies: async () => strategies.map((strategy) => ({ ...strategy })),
          generatePlan: async () => nodes.map((node) => ({ ...node, inputs: [...node.inputs] })),
        });
      } catch (err) {
        const detail = String((err && err.message) || err);
        const wrapped = new Error(
          `ESCARGOT plan compilation failed: ${detail}. The plan was rejected before execution; `
          + 'revise the node inputs/dependencies and call ' + TOOL_NAME
          + ' again so the plan is regenerated and recompiled.',
        );
        wrapped.code = 'ESCARGOT_COMPILE_REJECTED';
        throw wrapped;
      }
      const executed = await orchestrator.execute(planned.runId, {
        runNode: async ({ node, inputs }) => evaluateNodeCode(node.code, inputs, node),
      });
      return {
        runId: planned.runId,
        strategy: { index: planned.strategyIndex, score: planned.score },
        order: [...planned.order],
        results: executed.results,
      };
    },
  };
}

/* ------------------------------------------------------------------ *
 * DSH 插件入口
 * ------------------------------------------------------------------ */

/**
 * Register the orchestration service and its single model-visible tool. The
 * native Agent loop and AgentFactory are left untouched: the tool is the real
 * DSH execution path through which a model drives ESCARGOT's decisions.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const orchestrator = createOrchestrator(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, orchestrator);
  }
  const disposers = [];
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createEscargotTool(orchestrator)));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // best-effort unregistration
        }
      }
    });
  }
  return orchestrator;
}

export default { name, inject, apply };