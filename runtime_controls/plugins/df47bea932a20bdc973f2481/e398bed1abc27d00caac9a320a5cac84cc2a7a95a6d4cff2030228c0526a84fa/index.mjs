// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'labos-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'labos-orchestrator';
const MODULE_KINDS = ['candidate-molecule', 'reagent', 'procedure', 'materials', 'instrument-setting', 'qc-checkpoint'];
const MAX_ROUNDS_LIMIT = 12;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function normalizeModule(raw, index) {
  if (!isPlainObject(raw)) throw new TypeError(`module[${index}] must be an object`);
  const kind = assertNonEmptyString(raw.kind, `module[${index}].kind`);
  if (!MODULE_KINDS.includes(kind)) {
    throw new RangeError(`module[${index}].kind '${kind}' is not one of ${MODULE_KINDS.join(', ')}`);
  }
  const id = raw.id === undefined ? `${kind}-${index}` : assertNonEmptyString(raw.id, `module[${index}].id`);
  const title = raw.title === undefined ? id : assertNonEmptyString(raw.title, `module[${index}].title`);
  const items = raw.items === undefined ? [] : raw.items;
  if (!Array.isArray(items)) throw new TypeError(`module[${index}].items must be an array`);
  const normalizedItems = items.map((it, j) => assertNonEmptyString(it, `module[${index}].items[${j}]`));
  return { id, kind, title, items: normalizedItems };
}

/**
 * Manager/Planner: decompose a scientific objective into structured modules.
 * Deterministic: same input -> same output (no randomness, no clock).
 */
export function planObjective(objective, modules) {
  const goal = assertNonEmptyString(objective, 'objective');
  if (!Array.isArray(modules) || modules.length === 0) {
    throw new TypeError('modules must be a non-empty array');
  }
  const normalized = modules.map(normalizeModule);
  const seen = new Set();
  for (const m of normalized) {
    if (seen.has(m.id)) throw new RangeError(`duplicate module id '${m.id}'`);
    seen.add(m.id);
  }
  const byKind = {};
  for (const kind of MODULE_KINDS) byKind[kind] = normalized.filter((m) => m.kind === kind).map((m) => m.id);
  return {
    objective: goal,
    modules: normalized,
    byKind,
    order: normalized.map((m) => m.id),
    qcCheckpoints: normalized.filter((m) => m.kind === 'qc-checkpoint').map((m) => m.id),
  };
}

/**
 * Developer: produce an ordered execution queue from a plan.
 * Steps are derived from module order; qc checkpoints are gates, not executable steps.
 */
export function buildExecutionQueue(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.modules)) {
    throw new TypeError('plan must be an object with a modules array');
  }
  const steps = [];
  for (const m of plan.modules) {
    if (m.kind === 'qc-checkpoint') continue;
    steps.push({ stepId: `step:${m.id}`, moduleId: m.id, kind: m.kind, status: 'pending' });
  }
  return { steps, total: steps.length };
}

/**
 * Critic: evaluate intermediate results against QC checkpoints.
 * Each checkpoint: { id, metric, comparator: '>='|'<='|'=='|'!='|'>'|'<', threshold, required? }
 * results: { [metric]: number }
 */
export function evaluateCheckpoints(checkpoints, results) {
  if (!Array.isArray(checkpoints)) throw new TypeError('checkpoints must be an array');
  if (!isPlainObject(results)) throw new TypeError('results must be an object');
  const outcomes = [];
  for (const cp of checkpoints) {
    if (!isPlainObject(cp)) throw new TypeError('checkpoint must be an object');
    const id = assertNonEmptyString(cp.id, 'checkpoint.id');
    const metric = assertNonEmptyString(cp.metric, 'checkpoint.metric');
    const comparator = cp.comparator === undefined ? '>=' : cp.comparator;
    if (!['>=', '<=', '==', '!=', '>', '<'].includes(comparator)) {
      throw new RangeError(`checkpoint '${id}' has invalid comparator '${comparator}'`);
    }
    if (typeof cp.threshold !== 'number' || Number.isNaN(cp.threshold)) {
      throw new TypeError(`checkpoint '${id}' threshold must be a number`);
    }
    const required = cp.required !== false;
    const value = results[metric];
    let passed;
    let reason;
    if (typeof value !== 'number' || Number.isNaN(value)) {
      passed = false;
      reason = `metric '${metric}' missing or non-numeric`;
    } else {
      switch (comparator) {
        case '>=': passed = value >= cp.threshold; break;
        case '<=': passed = value <= cp.threshold; break;
        case '>': passed = value > cp.threshold; break;
        case '<': passed = value < cp.threshold; break;
        case '==': passed = value === cp.threshold; break;
        case '!=': passed = value !== cp.threshold; break;
        default: passed = false;
      }
      reason = passed ? 'ok' : `metric '${metric}'=${value} fails ${comparator} ${cp.threshold}`;
    }
    outcomes.push({ id, metric, comparator, threshold: cp.threshold, required, value: typeof value === 'number' ? value : null, passed, reason });
  }
  const requiredFailures = outcomes.filter((o) => o.required && !o.passed);
  return {
    outcomes,
    passed: requiredFailures.length === 0,
    requiredFailures: requiredFailures.map((o) => o.id),
    decision: requiredFailures.length === 0 ? 'accept' : 'refine',
  };
}

/**
 * Tool-Creation: register a candidate tool into the shared Tool Ocean.
 * Deterministic admission: name must be unique, capability must be non-empty,
 * and the tool must declare at least one input and one output.
 */
export function admitTool(ocean, candidate) {
  if (!isPlainObject(ocean) || !Array.isArray(ocean.tools)) {
    throw new TypeError('ocean must be an object with a tools array');
  }
  if (!isPlainObject(candidate)) throw new TypeError('candidate must be an object');
  const toolName = assertNonEmptyString(candidate.name, 'candidate.name');
  const capability = assertNonEmptyString(candidate.capability, 'candidate.capability');
  const inputs = candidate.inputs;
  const outputs = candidate.outputs;
  if (!Array.isArray(inputs) || inputs.length === 0) throw new TypeError('candidate.inputs must be a non-empty array');
  if (!Array.isArray(outputs) || outputs.length === 0) throw new TypeError('candidate.outputs must be a non-empty array');
  if (ocean.tools.some((t) => t.name === toolName)) {
    return { admitted: false, reason: `tool '${toolName}' already exists in Tool Ocean`, ocean };
  }
  const entry = {
    name: toolName,
    capability,
    inputs: inputs.map((v, i) => assertNonEmptyString(v, `candidate.inputs[${i}]`)),
    outputs: outputs.map((v, i) => assertNonEmptyString(v, `candidate.outputs[${i}]`)),
    status: 'admitted',
  };
  return { admitted: true, reason: 'ok', entry, ocean: { tools: [...ocean.tools, entry] } };
}

/**
 * Orchestration loop: bounded iterative reasoning.
 * Each round: run pending steps (simulated by caller-provided executor results),
 * evaluate checkpoints, and either accept or refine.
 * Deterministic given the same inputs; no wall-clock or randomness.
 */
export function runOrchestrationLoop({ plan, checkpoints, rounds, maxRounds = 4, executor }) {
  if (!isPlainObject(plan)) throw new TypeError('plan must be an object');
  if (!Array.isArray(checkpoints)) throw new TypeError('checkpoints must be an array');
  if (!Array.isArray(rounds)) throw new TypeError('rounds must be an array');
  if (typeof maxRounds !== 'number' || !Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_ROUNDS_LIMIT) {
    throw new RangeError(`maxRounds must be an integer in [1, ${MAX_ROUNDS_LIMIT}]`);
  }
  if (executor !== undefined && typeof executor !== 'function') throw new TypeError('executor must be a function when provided');

  const queue = buildExecutionQueue(plan);
  const history = [];
  let currentResults = {};
  let roundIndex = 0;
  let decision = 'refine';
  let lastEvaluation = null;

  while (roundIndex < maxRounds) {
    const round = rounds[roundIndex];
    if (round === undefined) break;
    if (!isPlainObject(round)) throw new TypeError(`rounds[${roundIndex}] must be an object`);
    const results = isPlainObject(round.results) ? round.results : {};
    currentResults = { ...currentResults, ...results };
    if (executor) {
      for (const step of queue.steps) {
        if (step.status === 'pending') {
          const out = executor(step, currentResults);
          if (out !== undefined) currentResults = { ...currentResults, ...(isPlainObject(out) ? out : {}) };
          step.status = 'done';
        }
      }
    }
    lastEvaluation = evaluateCheckpoints(checkpoints, currentResults);
    history.push({ round: roundIndex, results: { ...currentResults }, evaluation: lastEvaluation });
    decision = lastEvaluation.decision;
    roundIndex += 1;
    if (decision === 'accept') break;
  }

  return {
    decision,
    roundsUsed: roundIndex,
    maxRounds,
    history,
    finalResults: currentResults,
    finalEvaluation: lastEvaluation,
    stoppedReason: decision === 'accept' ? 'checkpoints-satisfied' : (roundIndex >= maxRounds ? 'max-rounds-reached' : 'no-more-rounds'),
  };
}

/**
 * Detect repeated identical tool calls (orchestration diagnostic).
 */
export function detectRepeatedCalls(calls, threshold = 3) {
  if (!Array.isArray(calls)) throw new TypeError('calls must be an array');
  if (!Number.isInteger(threshold) || threshold < 2) throw new RangeError('threshold must be an integer >= 2');
  const counts = new Map();
  for (const c of calls) {
    const key = typeof c === 'string' ? c : JSON.stringify(c);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const repeated = [];
  for (const [key, count] of counts) {
    if (count >= threshold) repeated.push({ key, count });
  }
  return { repeated, hasRepeats: repeated.length > 0 };
}

function createOrchestratorService() {
  const state = {
    plan: null,
    queue: null,
    ocean: { tools: [] },
    lastLoop: null,
  };
  return {
    plan(objective, modules) {
      state.plan = planObjective(objective, modules);
      state.queue = buildExecutionQueue(state.plan);
      return state.plan;
    },
    getPlan() { return state.plan; },
    getQueue() { return state.queue; },
    evaluate(checkpoints, results) { return evaluateCheckpoints(checkpoints, results); },
    admitTool(candidate) {
      const res = admitTool(state.ocean, candidate);
      state.ocean = res.ocean;
      return res;
    },
    getOcean() { return state.ocean; },
    run(options) {
      state.lastLoop = runOrchestrationLoop(options);
      return state.lastLoop;
    },
    getLastLoop() { return state.lastLoop; },
    detectRepeatedCalls(calls, threshold) { return detectRepeatedCalls(calls, threshold); },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const service = createOrchestratorService();
  ctx.provide(`${PREFIX}.service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.state`,
      order: 40,
      text: () => {
        const plan = service.getPlan();
        const ocean = service.getOcean();
        const loop = service.getLastLoop();
        const lines = [
          'LabOS-style orchestration state (deterministic extension, not a full AgentFactory replacement):',
          plan ? `- objective: ${plan.objective}` : '- objective: (none planned yet)',
          plan ? `- modules: ${plan.order.join(', ')}` : '- modules: (none)',
          plan ? `- qc checkpoints: ${plan.qcCheckpoints.join(', ') || '(none)'}` : '- qc checkpoints: (none)',
          `- tool ocean size: ${ocean.tools.length}`,
          loop ? `- last loop decision: ${loop.decision} after ${loop.roundsUsed} round(s) (${loop.stoppedReason})` : '- last loop: (not run)',
        ];
        return lines.join('\n');
      },
    });
  }

  return service;
}

export default { name, inject, apply };
