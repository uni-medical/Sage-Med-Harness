// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'deeprare-orchestrator';
// agents 保持原状：本插件不替换 AgentFactory，只在原生 Agent 循环内扩展诊断编排能力。
export const inject = ['agents', 'tools', 'systemPrompt'];

export const DEEPRARE_TOOL_NAME = 'deeprare_orchestrate';
// 一个动态 system prompt section 同时承载协议与当前 Agent 的编排状态：
// runtime context（user/message 提醒）会改变宿主回合的用户消息数量，因此本插件只扩展 system prompt。
export const DEEPRARE_SECTION_NAME = 'deeprare:orchestration-protocol';
const PROTOCOL_SECTION_ORDER = 700;

const PHASES = ['collect', 'diagnose', 'reflect', 'synthesize'];
const PHENOTYPE_STEPS = ['hpo-standardize', 'knowledge-search', 'case-search', 'phenotype-analyze'];
const GENOTYPE_STEPS = ['vcf-annotate', 'variant-rank', 'synthetic-analysis'];

const TOOL_DESCRIPTION = [
  'DeepRare rare disease diagnostic orchestration.',
  'Drive the multi-phase rare-disease diagnostic state machine for one case: plan the phenotype/genotype collection lanes at the current search depth, record what was collected, apply reflection verdicts (support/refute) to the candidate disease hypotheses, grow the search depth by ΔN when every hypothesis is refuted, and terminate in synthesis when a hypothesis survives or the depth/iteration budget is exhausted.',
  'Use it once per reflection round: pass the candidate hypotheses, their verdicts and the supporting references; the result states the next phase, the next search depth N and the iteration counter that the following round must use.',
  'It controls orchestration state only; it performs no search itself, makes no diagnosis, and provides no clinical validation.',
].join(' ');

const PROTOCOL_TEXT = [
  'DeepRare rare-disease diagnostic orchestration protocol (extension of the native agent loop, not a replacement).',
  'Cases advance through the phases collect -> diagnose -> reflect -> synthesize under a single state machine keyed by runId.',
  'collect greps the phenotype lane (hpo-standardize, knowledge-search, case-search, phenotype-analyze) and, when a genotype is available, the genotype lane (vcf-annotate, variant-rank, synthetic-analysis) in parallel at the current search depth N.',
  'reflect applies support/refute verdicts: a refuted hypothesis is removed, a surviving hypothesis moves the case to synthesize.',
  'When every hypothesis is refuted the machine re-collects at search depth N + ΔN, unless the depth or iteration budget is exhausted, in which case it forces synthesize and stops iterating.',
  `Call ${DEEPRARE_TOOL_NAME} to advance a case and to read back the authoritative phase, search depth N, iteration and reference filtering for the next round.`,
  'Report the tool-returned phase and depth verbatim instead of inventing them, and never present orchestration output as a clinical conclusion.',
].join(' ');

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

// ---- pure logic: search depth growth ----
export function nextSearchDepth(currentDepth, deltaN, maxDepth) {
  assertPositiveInt(currentDepth, 'currentDepth');
  assertPositiveInt(deltaN, 'deltaN');
  assertPositiveInt(maxDepth, 'maxDepth');
  const next = currentDepth + deltaN;
  return next > maxDepth ? maxDepth : next;
}

// ---- pure logic: hypothesis filtering by reflection verdicts ----
export function applyReflection(hypotheses, verdicts) {
  if (!Array.isArray(hypotheses)) throw new TypeError('hypotheses must be an array');
  if (!Array.isArray(verdicts)) throw new TypeError('verdicts must be an array');
  const verdictMap = new Map();
  for (const v of verdicts) {
    if (!isPlainObject(v)) throw new TypeError('verdict must be an object');
    assertNonEmptyString(v.disease, 'verdict.disease');
    if (v.verdict !== 'support' && v.verdict !== 'refute') {
      throw new TypeError('verdict.verdict must be support or refute');
    }
    verdictMap.set(v.disease, v.verdict);
  }
  const kept = [];
  const removed = [];
  for (const h of hypotheses) {
    if (!isPlainObject(h)) throw new TypeError('hypothesis must be an object');
    assertNonEmptyString(h.disease, 'hypothesis.disease');
    const verdict = verdictMap.get(h.disease);
    if (verdict === 'refute') removed.push(h.disease);
    else kept.push(h);
  }
  return { kept, removed };
}

// ---- pure logic: URL post-processing ----
export function sanitizeReferences(refs) {
  if (!Array.isArray(refs)) throw new TypeError('refs must be an array');
  const seen = new Set();
  const valid = [];
  const dropped = [];
  for (const r of refs) {
    if (!isPlainObject(r)) throw new TypeError('reference must be an object');
    const url = r.url;
    if (typeof url !== 'string' || url.trim() === '') {
      dropped.push({ url: url ?? null, reason: 'missing-url' });
      continue;
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      dropped.push({ url, reason: 'malformed-url' });
      continue;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      dropped.push({ url, reason: 'non-http-protocol' });
      continue;
    }
    const key = parsed.href;
    if (seen.has(key)) {
      dropped.push({ url, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    valid.push({ ...r, url: key });
  }
  return { valid, dropped };
}

// ---- pure logic: memory bank ----
export function createMemoryBank() {
  const entries = [];
  return {
    add(source, payload) {
      assertNonEmptyString(source, 'source');
      if (payload === undefined) throw new TypeError('payload is required');
      entries.push({ source, payload, seq: entries.length });
      return entries.length;
    },
    has(source, key) {
      assertNonEmptyString(source, 'source');
      assertNonEmptyString(key, 'key');
      return entries.some((e) => e.source === source && e.payload && e.payload.key === key);
    },
    snapshot() {
      return entries.map((e) => ({ ...e }));
    },
    size() {
      return entries.length;
    },
  };
}

// ---- pure logic: phase plan ----
export function buildPhasePlan({ hasGenotype, searchDepth }) {
  if (typeof hasGenotype !== 'boolean') throw new TypeError('hasGenotype must be boolean');
  assertPositiveInt(searchDepth, 'searchDepth');
  const phenotype = PHENOTYPE_STEPS.map((step) => ({ lane: 'phenotype', step, searchDepth }));
  const genotype = hasGenotype
    ? GENOTYPE_STEPS.map((step) => ({ lane: 'genotype', step, searchDepth }))
    : [];
  return { phenotype, genotype, parallelLanes: hasGenotype ? 2 : 1 };
}

// ---- pure logic: one orchestration round ----
export function runRound({ state, plan, hypotheses, verdicts, references }) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(plan)) throw new TypeError('plan must be an object');
  const { kept, removed } = applyReflection(hypotheses, verdicts);
  const { valid, dropped } = sanitizeReferences(references);
  const exhausted = kept.length === 0;
  const nextDepth = exhausted
    ? nextSearchDepth(state.searchDepth, state.deltaN, state.maxDepth)
    : state.searchDepth;
  const canIterate = exhausted && nextDepth > state.searchDepth && state.iteration + 1 < state.maxIterations;
  return {
    phase: exhausted ? (canIterate ? 'collect' : 'synthesize') : 'synthesize',
    kept,
    removed,
    references: valid,
    droppedReferences: dropped,
    nextDepth,
    iteration: state.iteration + 1,
    canIterate,
    plan,
  };
}

// ---- service ----
export function createOrchestrator(config = {}) {
  const deltaN = config.deltaN ?? 1;
  const maxDepth = config.maxDepth ?? 5;
  const maxIterations = config.maxIterations ?? 4;
  const initialDepth = config.initialDepth ?? 1;
  assertPositiveInt(deltaN, 'deltaN');
  assertPositiveInt(maxDepth, 'maxDepth');
  assertPositiveInt(maxIterations, 'maxIterations');
  assertPositiveInt(initialDepth, 'initialDepth');
  if (initialDepth > maxDepth) throw new RangeError('initialDepth must be <= maxDepth');

  const runs = new Map();

  return {
    start({ hasGenotype = false, caseId } = {}) {
      if (typeof hasGenotype !== 'boolean') throw new TypeError('hasGenotype must be boolean');
      const runId = caseId ? String(caseId) : randomUUID();
      const state = {
        runId,
        hasGenotype,
        searchDepth: initialDepth,
        deltaN,
        maxDepth,
        maxIterations,
        iteration: 0,
        phase: 'collect',
        memory: createMemoryBank(),
        history: [],
      };
      runs.set(runId, state);
      return { runId, phase: state.phase, searchDepth: state.searchDepth };
    },
    plan(runId) {
      const state = runs.get(runId);
      if (!state) throw new Error(`unknown run: ${runId}`);
      return buildPhasePlan({ hasGenotype: state.hasGenotype, searchDepth: state.searchDepth });
    },
    record(runId, source, payload) {
      const state = runs.get(runId);
      if (!state) throw new Error(`unknown run: ${runId}`);
      return state.memory.add(source, payload);
    },
    advance(runId, { hypotheses, verdicts, references }) {
      const state = runs.get(runId);
      if (!state) throw new Error(`unknown run: ${runId}`);
      const plan = buildPhasePlan({ hasGenotype: state.hasGenotype, searchDepth: state.searchDepth });
      const result = runRound({ state, plan, hypotheses, verdicts, references });
      state.iteration = result.iteration;
      state.searchDepth = result.nextDepth;
      state.phase = result.phase;
      state.history.push({
        iteration: result.iteration,
        kept: result.kept.map((h) => h.disease),
        removed: result.removed,
        searchDepth: result.nextDepth,
      });
      return result;
    },
    status(runId) {
      const state = runs.get(runId);
      if (!state) throw new Error(`unknown run: ${runId}`);
      return {
        runId: state.runId,
        phase: state.phase,
        searchDepth: state.searchDepth,
        iteration: state.iteration,
        memorySize: state.memory.size(),
        history: state.history.map((h) => ({ ...h })),
      };
    },
    listRuns() {
      return [...runs.keys()];
    },
  };
}

// ---- model-facing tool: the state machine is driven from inside the native loop ----
function decisionLine(status, result) {
  const last = status.history.length > 0 ? status.history[status.history.length - 1] : undefined;
  const kept = last ? last.kept : [];
  const removed = last ? last.removed : [];
  return [
    `phase=${status.phase}`,
    `search depth N=${status.searchDepth}`,
    `iteration=${status.iteration}`,
    `kept=[${kept.join(', ')}]`,
    `refuted=[${removed.join(', ')}]`,
    result && result.canIterate
      ? `re-collect at depth ${result.nextDepth}`
      : 'synthesize (no further iteration)',
  ].join('; ');
}

const RUN_ID_PARAMETER = {
  type: 'string',
  description: 'Orchestration run (case) id. Reuse the id of the case being worked on so rounds share one state machine.',
};
const HYPOTHESES_PARAMETER = {
  type: 'array',
  description: 'Candidate disease hypotheses collected in the current round.',
  items: {
    type: 'object',
    properties: {
      disease: { type: 'string' },
      rationale: { type: 'string' },
    },
  },
};
const VERDICTS_PARAMETER = {
  type: 'array',
  description: 'Reflection verdict per candidate: support keeps it, refute removes it.',
  items: {
    type: 'object',
    properties: {
      disease: { type: 'string' },
      verdict: { type: 'string', enum: ['support', 'refute'] },
      reason: { type: 'string' },
    },
  },
};
const REFERENCES_PARAMETER = {
  type: 'array',
  description: 'Evidence URLs collected in the current round; the orchestrator normalizes, de-duplicates and drops non-http(s) links.',
  items: {
    type: 'object',
    properties: { url: { type: 'string' } },
  },
};

const TOOL_PARAMETERS = {
  type: 'object',
  properties: {
    runId: RUN_ID_PARAMETER,
    hasGenotype: {
      type: 'boolean',
      description: 'Whether a genotype (VCF) is available for this case; enables the parallel genotype lane.',
    },
    hypotheses: HYPOTHESES_PARAMETER,
    verdicts: VERDICTS_PARAMETER,
    references: REFERENCES_PARAMETER,
  },
  required: ['runId', 'hypotheses', 'verdicts', 'references'],
  additionalProperties: false,
};

const TOOL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    runId: { type: 'string' },
    phase: { type: 'string' },
    searchDepth: { type: 'integer' },
    nextDepth: { type: 'integer' },
    iteration: { type: 'integer' },
    canIterate: { type: 'boolean' },
    kept: { type: 'array', items: { type: 'string' } },
    removed: { type: 'array', items: { type: 'string' } },
    references: { type: 'array', items: { type: 'string' } },
    droppedReferences: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
    memorySize: { type: 'integer' },
    summary: { type: 'string' },
  },
};

function normalizeList(value) {
  return Array.isArray(value) ? value : [];
}

function stringOrEmpty(value) {
  return value === null || value === undefined ? '' : String(value);
}

export function createOrchestrationTool(service) {
  return {
    name: DEEPRARE_TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: TOOL_OUTPUT_SCHEMA,
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            value.summary,
            `runId=${value.runId}; canIterate=${value.canIterate}; next search depth N=${value.nextDepth}; references kept=${value.references.length} dropped=${value.droppedReferences.length}`,
            'Continue the round with the returned phase and search depth; this output is orchestration state, not a diagnosis.',
          ].join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const input = isPlainObject(args) ? args : {};
      const agentId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : undefined;
      const requested = typeof input.runId === 'string' && input.runId.trim() !== ''
        ? input.runId.trim()
        : agentId ?? 'deeprare-default-case';

      if (!service.listRuns().includes(requested)) {
        // A model may open a case directly with this tool; the state machine owns the lifecycle.
        service.start({ caseId: requested, hasGenotype: input.hasGenotype === true });
      }
      const hypotheses = normalizeList(input.hypotheses);
      const verdicts = normalizeList(input.verdicts);
      const references = normalizeList(input.references);
      if (hypotheses.length > 0 || verdicts.length > 0 || references.length > 0) {
        service.record(requested, 'orchestration-round-input', {
          hypotheses: hypotheses.length,
          verdicts: verdicts.length,
          references: references.length,
        });
      }
      const result = service.advance(requested, { hypotheses, verdicts, references });
      const status = service.status(requested);
      const kept = status.history.length > 0 ? status.history[status.history.length - 1].kept : [];
      const value = {
        runId: requested,
        phase: status.phase,
        searchDepth: status.searchDepth,
        nextDepth: result.nextDepth,
        iteration: status.iteration,
        canIterate: result.canIterate,
        kept,
        removed: result.removed,
        references: result.references.map((r) => stringOrEmpty(r && r.url)),
        droppedReferences: result.droppedReferences.map((d) => ({
          url: stringOrEmpty(d && d.url),
          reason: stringOrEmpty(d && d.reason),
        })),
        memorySize: status.memorySize,
        summary: `DeepRare orchestration decision: ${decisionLine(status, result)}.`,
      };
      return value;
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required');
  }
  const service = createOrchestrator(config);
  ctx.provide('deeprareOrchestrator', service);

  // Which run each Agent is steering: prompt context must read that Agent's own case, never a default one.
  const bindings = new Map();
  const bind = (agentId, runId) => {
    if (typeof agentId !== 'string' || agentId === '') return;
    bindings.delete(agentId);
    bindings.set(agentId, runId);
    if (bindings.size > 200) bindings.delete(bindings.keys().next().value);
  };
  const boundStateText = (context) => {
    const scope = context && context.scope;
    const agentId = scope && typeof scope.id === 'string' ? scope.id : undefined;
    const runId = agentId ? bindings.get(agentId) : undefined;
    if (runId === undefined) return '';
    let status;
    try {
      status = service.status(runId);
    } catch {
      return '';
    }
    const last = status.history.length > 0 ? status.history[status.history.length - 1] : undefined;
    return [
      `DeepRare orchestration state for this case (runId=${runId}): ${decisionLine(status, last)}.`,
      last
        ? `Last round kept [${last.kept.join(', ')}] and refuted [${last.removed.join(', ')}] at iteration ${last.iteration}; call ${DEEPRARE_TOOL_NAME} to continue from that phase.`
        : `No reflection round has completed yet; call ${DEEPRARE_TOOL_NAME} to advance from phase=collect at search depth N=${status.searchDepth}.`,
    ].join(' ');
  };

  const tools = ctx.tools;
  if (tools && typeof tools.register === 'function') {
    const tool = createOrchestrationTool(service);
    const originalExecute = tool.execute;
    tool.execute = async (args, exec) => {
      const value = await originalExecute(args, exec);
      if (exec && exec.agent && typeof exec.agent.id === 'string' && value && typeof value.runId === 'string') {
        bind(exec.agent.id, value.runId);
      }
      return value;
    };
    ctx.tools.register(tool);
  }

  const systemPrompt = ctx.systemPrompt;
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    systemPrompt.section({
      name: DEEPRARE_SECTION_NAME,
      order: PROTOCOL_SECTION_ORDER,
      // 每个 Agent 只看到自己那条 run 的状态；未绑定时只给协议文本。
      text: (assembly) => {
        const state = boundStateText(assembly);
        return state === '' ? PROTOCOL_TEXT : `${PROTOCOL_TEXT}\n\n${state}`;
      },
      interpolate: false,
    });
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      // no external resources to release; runs are in-memory only
      bindings.clear();
    });
  }
  return service;
}