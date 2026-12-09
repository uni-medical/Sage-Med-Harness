// LOCKED: false
// LOCKED: false
const NAME = 'medea-orchestrator';
const PREFIX = 'medeaOrchestrator';

const DEFAULT_MAX_REVISIONS = 3;
const DEFAULT_MAX_DEBATE_ROUNDS = 2;
const DEFAULT_CONSENSUS_THRESHOLD = 0.5;
const DEFAULT_ARGUMENT_WORD_BUDGET = 300;

const INTEGRITY_CRITERIA = [
  'clarity',
  'toolUseFidelity',
  'parameterPrecision',
  'hallucinationRisk',
  'logicalCoherence',
];

const STAGES = ['idle', 'plan', 'context', 'integrity', 'execute', 'consensus', 'done', 'blocked'];

/** Host tool contracts the live pre-execution gate can verify without guessing schemas. */
const DEFAULT_TOOL_CONTRACTS = [
  { name: 'bash', requiredParams: ['description', 'command'] },
];

const MAX_TRACE_ENTRIES = 24;
const MAX_RECORDED_OUTPUT = 400;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function assertUnitInterval(value, label) {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 1) {
    throw new TypeError(`${label} must be a number in [0, 1]`);
  }
  return value;
}

function normalizeToolRegistry(tools) {
  if (!Array.isArray(tools)) {
    throw new TypeError('tools must be an array');
  }
  const registry = new Map();
  for (const tool of tools) {
    if (!isPlainObject(tool)) {
      throw new TypeError('each tool must be an object');
    }
    const name = assertNonEmptyString(tool.name, 'tool.name');
    if (registry.has(name)) {
      throw new Error(`duplicate tool name: ${name}`);
    }
    const requiredParams = Array.isArray(tool.requiredParams) ? tool.requiredParams.slice() : [];
    for (const p of requiredParams) {
      assertNonEmptyString(p, `tool.requiredParams entry for ${name}`);
    }
    registry.set(name, {
      name,
      requiredParams,
      alternatives: Array.isArray(tool.alternatives) ? tool.alternatives.slice() : [],
    });
  }
  return registry;
}

function normalizePlanStep(step, index) {
  if (!isPlainObject(step)) {
    throw new TypeError(`plan step ${index} must be an object`);
  }
  const objective = assertNonEmptyString(step.objective, `plan step ${index}.objective`);
  const tool = assertNonEmptyString(step.tool, `plan step ${index}.tool`);
  const params = isPlainObject(step.params) ? { ...step.params } : {};
  return { index, objective, tool, params };
}

function normalizePlan(plan) {
  if (!isPlainObject(plan)) {
    throw new TypeError('plan must be an object');
  }
  const objective = assertNonEmptyString(plan.objective, 'plan.objective');
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    throw new TypeError('plan.steps must be a non-empty array');
  }
  const steps = plan.steps.map((s, i) => normalizePlanStep(s, i));
  return { objective, steps };
}

function draftPlan(objective, toolRegistry, options = {}) {
  const obj = assertNonEmptyString(objective, 'objective');
  const registry = toolRegistry instanceof Map ? toolRegistry : normalizeToolRegistry(toolRegistry);
  const requestedTools = Array.isArray(options.tools) ? options.tools : [];
  const steps = [];
  for (const rawName of requestedTools) {
    const name = assertNonEmptyString(rawName, 'options.tools entry');
    const meta = registry.get(name);
    if (!meta) {
      throw new Error(`unknown tool in plan draft: ${name}`);
    }
    const params = {};
    for (const p of meta.requiredParams) {
      params[p] = null;
    }
    steps.push({ index: steps.length, objective: obj, tool: name, params });
  }
  if (steps.length === 0) {
    throw new Error('plan draft requires at least one tool');
  }
  return { objective: obj, steps };
}

function verifyContext(plan, toolRegistry) {
  const normalized = normalizePlan(plan);
  const registry = toolRegistry instanceof Map ? toolRegistry : normalizeToolRegistry(toolRegistry);
  const issues = [];
  for (const step of normalized.steps) {
    const meta = registry.get(step.tool);
    if (!meta) {
      issues.push({
        step: step.index,
        kind: 'unknown-tool',
        tool: step.tool,
        message: `tool ${step.tool} is not in the registry`,
        suggestions: [],
      });
      continue;
    }
    const missing = meta.requiredParams.filter((p) => {
      const v = step.params[p];
      return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    });
    if (missing.length > 0) {
      issues.push({
        step: step.index,
        kind: 'missing-params',
        tool: step.tool,
        message: `tool ${step.tool} is missing required params: ${missing.join(', ')}`,
        suggestions: meta.alternatives.slice(),
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

function verifyIntegrity(plan, toolRegistry, options = {}) {
  const normalized = normalizePlan(plan);
  const registry = toolRegistry instanceof Map ? toolRegistry : normalizeToolRegistry(toolRegistry);
  const criteria = {};
  for (const c of INTEGRITY_CRITERIA) {
    criteria[c] = { pass: true, notes: [] };
  }

  if (normalized.objective.length < 8) {
    criteria.clarity.pass = false;
    criteria.clarity.notes.push('objective is too short to be actionable');
  }

  for (const step of normalized.steps) {
    const meta = registry.get(step.tool);
    if (!meta) {
      criteria.toolUseFidelity.pass = false;
      criteria.toolUseFidelity.notes.push(`step ${step.index} references unknown tool ${step.tool}`);
      criteria.hallucinationRisk.pass = false;
      criteria.hallucinationRisk.notes.push(`step ${step.index} references a tool not present in the registry`);
      continue;
    }
    for (const p of meta.requiredParams) {
      const v = step.params[p];
      if (v === undefined || v === null) {
        criteria.parameterPrecision.pass = false;
        criteria.parameterPrecision.notes.push(`step ${step.index} missing param ${p}`);
      }
    }
  }

  for (let i = 1; i < normalized.steps.length; i += 1) {
    if (normalized.steps[i].index !== i) {
      criteria.logicalCoherence.pass = false;
      criteria.logicalCoherence.notes.push(`step ordering is not sequential at index ${i}`);
    }
  }

  const seen = new Set();
  for (const step of normalized.steps) {
    const fingerprint = `${step.tool}\u0000${step.objective}\u0000${JSON.stringify(step.params)}`;
    if (seen.has(fingerprint)) {
      criteria.logicalCoherence.pass = false;
      criteria.logicalCoherence.notes.push(`step ${step.index} repeats an earlier identical step`);
    }
    seen.add(fingerprint);
  }

  const failed = INTEGRITY_CRITERIA.filter((c) => !criteria[c].pass);
  const ok = failed.length === 0;
  const revisionRequest = ok
    ? null
    : {
        failedCriteria: failed,
        message: `plan failed integrity criteria: ${failed.join(', ')}`,
      };
  return { ok, criteria, revisionRequest };
}

function runPreExecutionCheck(step, toolRegistry) {
  const normalized = normalizePlanStep(step, 0);
  const registry = toolRegistry instanceof Map ? toolRegistry : normalizeToolRegistry(toolRegistry);
  const meta = registry.get(normalized.tool);
  if (!meta) {
    return { ok: false, reason: `unknown tool ${normalized.tool}` };
  }
  const missing = meta.requiredParams.filter((p) => {
    const v = normalized.params[p];
    return v === undefined || v === null;
  });
  if (missing.length > 0) {
    return { ok: false, reason: `missing params: ${missing.join(', ')}` };
  }
  return { ok: true, reason: null };
}

function evaluatePostExecution(step, result, options = {}) {
  const normalized = normalizePlanStep(step, 0);
  if (!isPlainObject(result)) {
    throw new TypeError('result must be an object');
  }
  const hasOutput = result.output !== undefined && result.output !== null;
  const hasError = typeof result.error === 'string' && result.error.length > 0;
  const minOutputLength = Number.isInteger(options.minOutputLength) ? options.minOutputLength : 1;
  const outputLength = hasOutput && typeof result.output === 'string' ? result.output.trim().length : hasOutput ? 1 : 0;
  const informative = outputLength >= minOutputLength;
  const ok = !hasError && informative;
  return {
    ok,
    step: normalized.index,
    tool: normalized.tool,
    reasons: [
      ...(hasError ? [`execution error: ${result.error}`] : []),
      ...(informative ? [] : ['output is not informative']),
    ],
  };
}

function normalizeArgument(arg) {
  if (!isPlainObject(arg)) {
    throw new TypeError('argument must be an object');
  }
  const source = assertNonEmptyString(arg.source, 'argument.source');
  const text = assertNonEmptyString(arg.text, 'argument.text');
  const confidence = assertUnitInterval(arg.confidence, 'argument.confidence');
  const words = text.split(/\s+/).filter(Boolean);
  const truncated = words.length > DEFAULT_ARGUMENT_WORD_BUDGET
    ? words.slice(0, DEFAULT_ARGUMENT_WORD_BUDGET).join(' ')
    : text;
  return { source, text: truncated, confidence };
}

function weightedVote(argumentsList) {
  if (!Array.isArray(argumentsList) || argumentsList.length === 0) {
    throw new TypeError('argumentsList must be a non-empty array');
  }
  const normalized = argumentsList.map(normalizeArgument);
  const totals = new Map();
  for (const a of normalized) {
    totals.set(a.source, (totals.get(a.source) || 0) + a.confidence);
  }
  const totalWeight = normalized.reduce((s, a) => s + a.confidence, 0);
  const ranked = [...totals.entries()]
    .map(([source, weight]) => ({ source, weight, share: totalWeight > 0 ? weight / totalWeight : 0 }))
    .sort((a, b) => b.weight - a.weight || a.source.localeCompare(b.source));
  return { ranked, totalWeight };
}

function reachConsensus(argumentsList, options = {}) {
  const threshold = options.threshold === undefined
    ? DEFAULT_CONSENSUS_THRESHOLD
    : assertUnitInterval(options.threshold, 'options.threshold');
  const { ranked, totalWeight } = weightedVote(argumentsList);
  if (totalWeight === 0) {
    return { consensus: false, winner: null, abstain: true, ranked };
  }
  const top = ranked[0];
  const consensus = top.share >= threshold;
  return {
    consensus,
    winner: consensus ? top.source : null,
    abstain: !consensus,
    ranked,
  };
}

function runDebate(argumentsList, options = {}) {
  const maxRounds = options.maxRounds === undefined
    ? DEFAULT_MAX_DEBATE_ROUNDS
    : assertNonNegativeInteger(options.maxRounds, 'options.maxRounds');
  const threshold = options.threshold === undefined
    ? DEFAULT_CONSENSUS_THRESHOLD
    : assertUnitInterval(options.threshold, 'options.threshold');
  let current = argumentsList.map(normalizeArgument);
  let rounds = 0;
  let outcome = reachConsensus(current, { threshold });
  while (!outcome.consensus && rounds < maxRounds) {
    rounds += 1;
    const leader = outcome.ranked[0];
    current = current.map((a) => {
      if (a.source === leader.source) {
        return a;
      }
      const bump = Math.min(1, a.confidence + 0.1);
      return { ...a, confidence: bump };
    });
    outcome = reachConsensus(current, { threshold });
  }
  return { ...outcome, rounds, arguments: current };
}

function createPipelineState(config = {}) {
  const settings = isPlainObject(config) ? config : {};
  const maxRevisions = settings.maxRevisions === undefined
    ? DEFAULT_MAX_REVISIONS
    : assertNonNegativeInteger(settings.maxRevisions, 'config.maxRevisions');
  return {
    maxRevisions,
    revisions: 0,
    stage: 'idle',
    lastPlan: null,
    planSteps: [],
    executions: [],
    lastContextReport: null,
    lastIntegrityReport: null,
    lastConsensus: null,
    lastTool: null,
    lastPreExecution: null,
    lastPostExecution: null,
    lastFailure: null,
    lastRevisionRequest: null,
  };
}

function advanceStage(state, stage) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (!STAGES.includes(stage)) {
    throw new Error(`unknown stage: ${stage}`);
  }
  return { ...state, stage };
}

function requestRevision(state, report) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  if (!isPlainObject(report)) {
    throw new TypeError('report must be an object');
  }
  if (state.revisions >= state.maxRevisions) {
    return { ...state, stage: 'blocked', exhausted: true, report, lastRevisionRequest: report };
  }
  return {
    ...state,
    stage: 'plan',
    revisions: state.revisions + 1,
    exhausted: false,
    report,
    lastRevisionRequest: report,
  };
}

function buildPromptSection(state) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const lines = [
    `Pipeline stage: ${state.stage}`,
    `Revisions used: ${state.revisions}/${state.maxRevisions}`,
  ];
  const planSteps = Array.isArray(state.planSteps) ? state.planSteps : [];
  if (planSteps.length > 0) {
    lines.push(`Plan steps observed: ${planSteps.length}`);
  }
  if (state.lastContextReport && !state.lastContextReport.ok) {
    lines.push(`Context issues: ${state.lastContextReport.issues.length}`);
  }
  if (state.lastIntegrityReport && !state.lastIntegrityReport.ok) {
    lines.push(`Integrity failures: ${state.lastIntegrityReport.revisionRequest.failedCriteria.join(', ')}`);
  }
  if (state.lastConsensus) {
    lines.push(`Consensus: ${state.lastConsensus.consensus ? state.lastConsensus.winner : 'abstain'}`);
  }
  const executions = Array.isArray(state.executions) ? state.executions : [];
  if (executions.length > 0) {
    const last = executions[executions.length - 1];
    const exit = last.exitCode === null || last.exitCode === undefined ? '' : ` exit=${last.exitCode}`;
    lines.push(`Last tool: ${last.tool} ${last.ok ? 'succeeded' : 'failed'}${exit}`);
  }
  if (state.lastFailure) {
    lines.push(`Last failure: ${state.lastFailure}`);
  }
  if (state.lastRevisionRequest && typeof state.lastRevisionRequest.message === 'string' && state.lastRevisionRequest.message) {
    lines.push(`Last revision request: ${state.lastRevisionRequest.message}`);
  }
  return lines.join('\n');
}

function snapshotState(state) {
  const executions = Array.isArray(state.executions) ? state.executions.map((entry) => ({ ...entry })) : [];
  const planSteps = Array.isArray(state.planSteps)
    ? state.planSteps.map((step) => ({ ...step, params: { ...(step.params || {}) } }))
    : [];
  return {
    ...state,
    executions,
    planSteps,
    lastPlan: state.lastPlan === null || state.lastPlan === undefined
      ? null
      : { ...state.lastPlan, steps: (state.lastPlan.steps || []).map((step) => ({ ...step })) },
  };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

function exitCodeFromText(text) {
  const match = /\[exit code:\s*(-?\d+)\]/i.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

function stepFromExecution(exec) {
  const args = isPlainObject(exec.arguments) ? exec.arguments : {};
  const description = typeof args.description === 'string' ? args.description.trim() : '';
  return {
    objective: description.length > 0 ? description : `invoke tool ${String(exec.name)}`,
    tool: String(exec.name),
    params: args,
  };
}

function evaluateExecutionResult(exec, result, contracts) {
  const text = contentText(result && result.content);
  const exitCode = exitCodeFromText(text);
  const toolError = Boolean(result && result.isError === true);
  const errorText = toolError
    ? (typeof result.error?.reason === 'string' && result.error.reason.length > 0
        ? result.error.reason
        : typeof result.error?.message === 'string' && result.error.message.length > 0
          ? result.error.message
          : text)
    : undefined;
  const step = stepFromExecution(exec);
  const verdict = evaluatePostExecution(step, {
    output: text,
    ...(errorText !== undefined ? { error: errorText } : {}),
  });
  const gated = contracts.has(step.tool);
  const emptyOutput = text.trim().length === 0;
  const failed = toolError
    || (exitCode !== null && exitCode !== 0)
    || (gated && !verdict.ok);
  const failure = toolError
    ? `tool error: ${errorText || 'unknown error'}`
    : exitCode !== null && exitCode !== 0
      ? `exit code: ${exitCode}`
      : emptyOutput
        ? 'tool returned no output'
        : failed
          ? (verdict.reasons.join('; ') || 'post-execution check failed')
          : null;
  return {
    step,
    verdict,
    failed,
    record: {
      tool: step.tool,
      ok: !failed,
      exitCode,
      output: text.slice(0, MAX_RECORDED_OUTPUT),
      failure,
    },
  };
}

function applyPreExecution(state, exec, contracts) {
  const step = stepFromExecution(exec);
  const planSteps = [...state.planSteps, { index: state.planSteps.length, ...step }]
    .slice(-MAX_TRACE_ENTRIES)
    .map((entry, index) => ({ ...entry, index }));
  const gated = contracts.has(step.tool);
  const contextReport = gated
    ? verifyContext({ objective: step.objective, steps: [step] }, contracts)
    : null;
  const integrityReport = gated
    ? verifyIntegrity({ objective: step.objective, steps: [step] }, contracts)
    : null;
  const gate = gated
    ? { ...runPreExecutionCheck(step, contracts), tool: step.tool, checked: true }
    : { ok: true, reason: null, tool: step.tool, checked: false };
  return {
    ...state,
    stage: state.stage === 'blocked' ? 'blocked' : 'execute',
    lastTool: step.tool,
    planSteps,
    lastPlan: { objective: step.objective, steps: planSteps },
    lastContextReport: contextReport,
    lastIntegrityReport: integrityReport,
    lastPreExecution: gate,
  };
}

function applyToolResult(state, exec, result, contracts) {
  const { verdict, failed, record } = evaluateExecutionResult(exec, result, contracts);
  const executions = [...state.executions, record].slice(-MAX_TRACE_ENTRIES);
  const reported = { ...state, lastTool: record.tool, lastPostExecution: verdict, executions };
  if (!failed) {
    return {
      ...reported,
      lastFailure: null,
      stage: reported.stage === 'blocked' ? 'blocked' : 'consensus',
    };
  }
  const withFailure = { ...reported, lastFailure: record.failure };
  return requestRevision(withFailure, {
    failedCriteria: ['toolUseFidelity'],
    message: `execution of ${record.tool} failed: ${record.failure}`,
    tool: record.tool,
    exitCode: record.exitCode,
    phase: 'execute',
  });
}

function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const settings = isPlainObject(config) ? config : {};
  const contracts = normalizeToolRegistry(
    Array.isArray(settings.toolContracts) && settings.toolContracts.length > 0
      ? settings.toolContracts
      : DEFAULT_TOOL_CONTRACTS,
  );
  let state = createPipelineState(settings);

  const service = {
    name: NAME,
    getState: () => snapshotState(state),
    draftPlan,
    verifyContext,
    verifyIntegrity,
    runPreExecutionCheck,
    evaluatePostExecution,
    weightedVote,
    reachConsensus,
    runDebate,
    advanceStage: (stage) => {
      state = advanceStage(state, stage);
      return snapshotState(state);
    },
    requestRevision: (report) => {
      state = requestRevision(state, report);
      return snapshotState(state);
    },
    buildPromptSection: () => buildPromptSection(state),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Pipeline`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}-pipeline-state`,
      order: 900,
      text: () => buildPromptSection(state),
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('tools/pre-execute', async (exec, next) => {
      let gate;
      try {
        if (exec && exec.agent !== undefined && exec.agent !== null) {
          state = applyPreExecution(state, exec, contracts);
          gate = state.lastPreExecution;
        }
      } catch (_error) {
        gate = undefined;
      }
      if (gate && gate.checked && !gate.ok) {
        return { kind: 'deny', reason: gate.reason };
      }
      return next();
    });

    ctx.on('tools/result', (exec, result) => {
      try {
        if (exec && exec.agent !== undefined && exec.agent !== null) {
          state = applyToolResult(state, exec, result, contracts);
        }
      } catch (_error) {
        /* Observation must never break a real tool result. */
      }
    });
  }

  return service;
}

export {
  NAME,
  PREFIX,
  INTEGRITY_CRITERIA,
  draftPlan,
  verifyContext,
  verifyIntegrity,
  runPreExecutionCheck,
  evaluatePostExecution,
  weightedVote,
  reachConsensus,
  runDebate,
  createPipelineState,
  advanceStage,
  requestRevision,
  buildPromptSection,
  apply,
};

export default { name: NAME, inject: ['systemPrompt', 'tools'], apply };