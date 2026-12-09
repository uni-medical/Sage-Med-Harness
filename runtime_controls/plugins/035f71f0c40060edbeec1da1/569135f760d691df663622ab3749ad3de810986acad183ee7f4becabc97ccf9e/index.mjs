// LOCKED: false
// LOCKED: false
/**
 * BioMaster-style sequential orchestration as a DSH *extension*.
 *
 * The paper's control flow is: a Plan stage decomposes the goal into
 * indivisible steps (tools / inputs / expectedOutputs), then every step runs
 * Task -> Debug -> Check. Debug decides success or returns repair
 * instructions and iterates within a bounded budget, Check verifies the
 * planned outputs (existence, non-emptiness, naming) and either advances the
 * plan or sends the step back to Debug, and the run terminates when the budget
 * is exhausted.
 *
 * Those decisions are "what runs next", so this plugin exposes them through a
 * model-visible tool (`biomaster_orchestrate`) whose results feed the next
 * model request of the *native* DSH Agent/ReAct loop. Nothing here replaces
 * the AgentFactory or the native loop: the model still generates the plan and
 * the scripts, while the deterministic state machine decides the next stage,
 * the retries and the termination.
 */
import { randomUUID } from 'node:crypto';

export const name = 'biomaster-orchestrator';
// `tools` and `systemPrompt` are the host services this plugin actually uses.
export const inject = ['tools', 'systemPrompt'];

const SERVICE_KEY = 'biomasterOrchestrator';
const PROMPT_SECTION = 'biomasterOrchestrator/plan-protocol';
const TOOL_NAME = 'biomaster_orchestrate';

const DEFAULT_MAX_DEBUG_ATTEMPTS = 5;
const DEFAULT_MAX_STEPS = 64;

export class OrchestrationError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeStringList(value, field, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return [];
    throw new OrchestrationError('INVALID_PLAN', `step.${field} is required`);
  }
  if (!Array.isArray(value)) {
    throw new OrchestrationError('INVALID_PLAN', `step.${field} must be an array`);
  }
  const out = [];
  for (const item of value) {
    if (!isNonEmptyString(item)) {
      throw new OrchestrationError('INVALID_PLAN', `step.${field} entries must be non-empty strings`);
    }
    out.push(item.trim());
  }
  if (!allowEmpty && out.length === 0) {
    throw new OrchestrationError('INVALID_PLAN', `step.${field} must not be empty`);
  }
  return out;
}

/**
 * Validate and normalize a plan produced by the Plan stage.
 * Plan shape: { goal: string, steps: [{ id?, description, tools, inputs, expectedOutputs }] }
 */
export function normalizePlan(rawPlan, options = {}) {
  const maxSteps = Number.isInteger(options.maxSteps) && options.maxSteps > 0
    ? options.maxSteps
    : DEFAULT_MAX_STEPS;
  if (!isPlainObject(rawPlan)) {
    throw new OrchestrationError('INVALID_PLAN', 'plan must be an object');
  }
  if (!isNonEmptyString(rawPlan.goal)) {
    throw new OrchestrationError('INVALID_PLAN', 'plan.goal must be a non-empty string');
  }
  if (!Array.isArray(rawPlan.steps) || rawPlan.steps.length === 0) {
    throw new OrchestrationError('INVALID_PLAN', 'plan.steps must be a non-empty array');
  }
  if (rawPlan.steps.length > maxSteps) {
    throw new OrchestrationError('PLAN_TOO_LARGE', `plan.steps exceeds maxSteps=${maxSteps}`, {
      steps: rawPlan.steps.length,
      maxSteps,
    });
  }
  const seen = new Set();
  const steps = rawPlan.steps.map((step, index) => {
    if (!isPlainObject(step)) {
      throw new OrchestrationError('INVALID_PLAN', `step[${index}] must be an object`);
    }
    if (!isNonEmptyString(step.description)) {
      throw new OrchestrationError('INVALID_PLAN', `step[${index}].description must be a non-empty string`);
    }
    const id = isNonEmptyString(step.id) ? step.id.trim() : `step-${index + 1}`;
    if (seen.has(id)) {
      throw new OrchestrationError('INVALID_PLAN', `duplicate step id: ${id}`);
    }
    seen.add(id);
    return {
      id,
      index,
      description: step.description.trim(),
      tools: normalizeStringList(step.tools, 'tools'),
      inputs: normalizeStringList(step.inputs, 'inputs', { allowEmpty: true }),
      expectedOutputs: normalizeStringList(step.expectedOutputs, 'expectedOutputs'),
    };
  });
  return { goal: rawPlan.goal.trim(), steps };
}

/**
 * Deterministic output validation used by the Check stage.
 * observed: [{ path, size }]
 * Returns { ok, problems: [{ code, path?, detail? }] }
 */
export function checkStepOutputs(step, observed) {
  if (!isPlainObject(step) || !Array.isArray(step.expectedOutputs)) {
    throw new OrchestrationError('INVALID_STEP', 'step.expectedOutputs must be an array');
  }
  if (!Array.isArray(observed)) {
    throw new OrchestrationError('INVALID_OBSERVATION', 'observed must be an array');
  }
  const byPath = new Map();
  for (const entry of observed) {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.path)) {
      throw new OrchestrationError('INVALID_OBSERVATION', 'observed entries require a non-empty path');
    }
    const size = entry.size === undefined ? null : entry.size;
    if (size !== null && (!Number.isFinite(size) || size < 0)) {
      throw new OrchestrationError('INVALID_OBSERVATION', `observed size for ${entry.path} must be a non-negative number`);
    }
    byPath.set(entry.path.trim(), { path: entry.path.trim(), size });
  }
  const problems = [];
  for (const expected of step.expectedOutputs) {
    const hit = byPath.get(expected);
    if (!hit) {
      problems.push({ code: 'MISSING_OUTPUT', path: expected });
      continue;
    }
    if (hit.size === 0) {
      problems.push({ code: 'EMPTY_OUTPUT', path: expected });
    }
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Decide the next orchestration action for a step given the current phase and attempt count.
 * phase: 'task' | 'debug' | 'check'
 * outcome: { success: boolean, checkOk?: boolean }
 */
export function nextAction(state, outcome, options = {}) {
  const maxDebugAttempts = Number.isInteger(options.maxDebugAttempts) && options.maxDebugAttempts >= 0
    ? options.maxDebugAttempts
    : DEFAULT_MAX_DEBUG_ATTEMPTS;
  if (!isPlainObject(state) || !isNonEmptyString(state.phase)) {
    throw new OrchestrationError('INVALID_STATE', 'state.phase is required');
  }
  const attempts = Number.isInteger(state.debugAttempts) ? state.debugAttempts : 0;
  if (attempts < 0) {
    throw new OrchestrationError('INVALID_STATE', 'state.debugAttempts must be >= 0');
  }
  if (!isPlainObject(outcome) || typeof outcome.success !== 'boolean') {
    throw new OrchestrationError('INVALID_OUTCOME', 'outcome.success must be a boolean');
  }

  if (state.phase === 'task') {
    if (outcome.success) return { action: 'debug', debugAttempts: attempts };
    if (attempts >= maxDebugAttempts) {
      return { action: 'fail', reason: 'DEBUG_ATTEMPTS_EXHAUSTED', debugAttempts: attempts };
    }
    return { action: 'debug', debugAttempts: attempts + 1 };
  }

  if (state.phase === 'debug') {
    if (outcome.success) return { action: 'check', debugAttempts: attempts };
    if (attempts >= maxDebugAttempts) {
      return { action: 'fail', reason: 'DEBUG_ATTEMPTS_EXHAUSTED', debugAttempts: attempts };
    }
    return { action: 'task', debugAttempts: attempts + 1 };
  }

  if (state.phase === 'check') {
    if (outcome.success && outcome.checkOk === true) {
      return { action: 'advance', debugAttempts: attempts };
    }
    if (attempts >= maxDebugAttempts) {
      return { action: 'fail', reason: 'CHECK_FAILED_AFTER_RETRIES', debugAttempts: attempts };
    }
    return { action: 'debug', debugAttempts: attempts + 1 };
  }

  throw new OrchestrationError('INVALID_STATE', `unknown phase: ${state.phase}`);
}

/**
 * Pure state machine driving the whole plan. Each call consumes one stage outcome
 * and returns the next instruction. No I/O, no model calls.
 */
export function createRunState(plan, options = {}) {
  const normalized = normalizePlan(plan, options);
  return {
    runId: options.runId || randomUUID(),
    goal: normalized.goal,
    steps: normalized.steps,
    stepIndex: 0,
    phase: 'task',
    debugAttempts: 0,
    status: 'running',
    events: [],
    maxDebugAttempts: Number.isInteger(options.maxDebugAttempts) && options.maxDebugAttempts >= 0
      ? options.maxDebugAttempts
      : DEFAULT_MAX_DEBUG_ATTEMPTS,
  };
}

export function currentStep(state) {
  if (!isPlainObject(state) || !Array.isArray(state.steps)) {
    throw new OrchestrationError('INVALID_STATE', 'state.steps must be an array');
  }
  if (state.status !== 'running') return null;
  return state.steps[state.stepIndex] || null;
}

/**
 * Advance the state machine by one stage outcome. Returns a new state object (immutable).
 */
export function advance(state, outcome) {
  if (!isPlainObject(state)) {
    throw new OrchestrationError('INVALID_STATE', 'state must be an object');
  }
  if (state.status !== 'running') {
    throw new OrchestrationError('RUN_FINISHED', `run already finished with status=${state.status}`);
  }
  const step = currentStep(state);
  if (!step) {
    throw new OrchestrationError('INVALID_STATE', 'no current step to advance');
  }
  const decision = nextAction(
    { phase: state.phase, debugAttempts: state.debugAttempts },
    outcome,
    { maxDebugAttempts: state.maxDebugAttempts },
  );
  const events = state.events.concat([{
    stepId: step.id,
    phase: state.phase,
    action: decision.action,
    success: outcome.success === true,
    checkOk: outcome.checkOk === true,
    debugAttempts: decision.debugAttempts,
  }]);

  if (decision.action === 'fail') {
    return {
      ...state,
      status: 'failed',
      failure: { stepId: step.id, reason: decision.reason },
      events,
    };
  }

  if (decision.action === 'advance') {
    const nextIndex = state.stepIndex + 1;
    if (nextIndex >= state.steps.length) {
      return { ...state, status: 'completed', stepIndex: nextIndex, phase: 'done', debugAttempts: 0, events };
    }
    return { ...state, stepIndex: nextIndex, phase: 'task', debugAttempts: 0, events };
  }

  return { ...state, phase: decision.action, debugAttempts: decision.debugAttempts, events };
}

/**
 * Live service holding the orchestration runs of this host. Runs are keyed by
 * their own id, and the latest run started on behalf of an Agent is remembered
 * so a tool call without an explicit runId continues that Agent's run.
 */
export function createService(config = {}) {
  const maxDebugAttempts = Number.isInteger(config.maxDebugAttempts) && config.maxDebugAttempts >= 0
    ? config.maxDebugAttempts
    : DEFAULT_MAX_DEBUG_ATTEMPTS;
  const maxSteps = Number.isInteger(config.maxSteps) && config.maxSteps > 0
    ? config.maxSteps
    : DEFAULT_MAX_STEPS;
  const runs = new Map();
  const agentRuns = new Map();
  let latestRunId;

  return {
    maxDebugAttempts,
    maxSteps,
    start(plan, options = {}) {
      const agentId = isNonEmptyString(options.agentId) ? options.agentId : null;
      const state = createRunState(plan, {
        maxDebugAttempts,
        maxSteps,
        ...(agentId ? { agentId } : {}),
      });
      state.agentId = agentId;
      runs.set(state.runId, state);
      latestRunId = state.runId;
      if (agentId) agentRuns.set(agentId, state.runId);
      return state;
    },
    get(runId) {
      return runs.get(runId) || null;
    },
    list() {
      return Array.from(runs.values());
    },
    /** Resolve an explicit run id or the calling Agent's latest run. */
    resolveRunId(runId, agentId) {
      if (isNonEmptyString(runId)) return runId.trim();
      if (isNonEmptyString(agentId) && agentRuns.has(agentId)) return agentRuns.get(agentId);
      return latestRunId;
    },
    step(runId, outcome) {
      const state = runs.get(runId);
      if (!state) throw new OrchestrationError('UNKNOWN_RUN', `unknown runId: ${runId}`);
      const next = advance(state, outcome);
      runs.set(runId, next);
      return next;
    },
    checkOutputs(runId, observed) {
      const state = runs.get(runId);
      if (!state) throw new OrchestrationError('UNKNOWN_RUN', `unknown runId: ${runId}`);
      const step = currentStep(state);
      if (!step) throw new OrchestrationError('NO_CURRENT_STEP', 'run has no active step');
      return checkStepOutputs(step, observed);
    },
  };
}

function repairInstruction(problem) {
  if (!problem || typeof problem !== 'object') return 'fix the reported output problem';
  const path = typeof problem.path === 'string' ? problem.path : 'the planned output';
  if (problem.code === 'EMPTY_OUTPUT') return `produce a non-empty ${path}`;
  if (problem.code === 'MISSING_OUTPUT') return `write ${path} at the planned location`;
  return `fix ${problem.code || 'output problem'} for ${path}`;
}

function summarizeRun(state, problems = []) {
  const step = currentStep(state);
  const last = state.events.length > 0 ? state.events[state.events.length - 1] : null;
  const action = last ? last.action : null;
  const summary = {
    runId: state.runId,
    goal: state.goal,
    status: state.status,
    phase: state.phase,
    action,
    stepIndex: state.stepIndex,
    totalSteps: state.steps.length,
    stepId: step ? step.id : null,
    debugAttempts: state.debugAttempts,
    maxDebugAttempts: state.maxDebugAttempts,
  };
  if (problems.length > 0) {
    summary.problems = problems;
    summary.repairInstructions = problems.map(repairInstruction);
  }
  if (state.failure) summary.failure = state.failure;
  if (action === 'advance' && step) {
    summary.advancedTo = step.id;
    summary.nextStep = {
      id: step.id,
      description: step.description,
      tools: step.tools,
      inputs: step.inputs,
      expectedOutputs: step.expectedOutputs,
    };
    summary.instruction = `advance to step ${step.id}: ${step.description}`;
  } else if (action === 'debug') {
    summary.instruction = `run Debug for step ${step ? step.id : 'unknown'} and report the execution outcome`;
  } else if (action === 'check') {
    summary.instruction = `report Check observations for step ${step ? step.id : 'unknown'} expected outputs: ${step ? step.expectedOutputs.join(', ') : ''}`;
  } else if (action === 'fail') {
    summary.instruction = 'the debug budget is exhausted; stop this step and report the failure';
  }
  return summary;
}

/** Model-visible entry point of the orchestration control loop. */
export function createOrchestrationTool(service) {
  return {
    name: TOOL_NAME,
    description: 'BioMaster-style sequential orchestration: validate a plan into indivisible steps, then drive each step through Task -> Debug -> Check with a bounded debug budget and planned-output verification.',
    parameters: {
      type: 'object',
      properties: {
        plan: {
          type: 'object',
          description: 'Plan stage output: a goal and the ordered indivisible steps.',
          properties: {
            goal: { type: 'string' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  description: { type: 'string' },
                  tools: { type: 'array', items: { type: 'string' } },
                  inputs: { type: 'array', items: { type: 'string' } },
                  expectedOutputs: { type: 'array', items: { type: 'string' } },
                },
                required: ['description', 'tools', 'expectedOutputs'],
                additionalProperties: true,
              },
            },
          },
          required: ['goal', 'steps'],
          additionalProperties: true,
        },
        outcome: {
          type: 'object',
          description: 'One stage outcome: Task/Debug success, and Check success for the Check stage.',
          properties: {
            success: { type: 'boolean' },
            checkOk: { type: 'boolean' },
          },
          required: ['success'],
          additionalProperties: false,
        },
        observed: {
          type: 'array',
          description: 'Check-stage observation of the planned expectedOutputs.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              size: { type: 'number' },
            },
            required: ['path'],
            additionalProperties: false,
          },
        },
        runId: { type: 'string' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec) {
      if (!isPlainObject(args)) {
        throw new OrchestrationError('INVALID_CALL', 'arguments must be an object');
      }
      const agentId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : null;
      if (args.plan !== undefined) {
        if (args.outcome !== undefined || args.observed !== undefined) {
          throw new OrchestrationError('INVALID_CALL', 'pass either a plan or an outcome, not both');
        }
        const state = service.start(args.plan, agentId ? { agentId } : {});
        const step = currentStep(state);
        return {
          runId: state.runId,
          goal: state.goal,
          status: state.status,
          phase: state.phase,
          action: 'plan',
          stepId: step ? step.id : null,
          stepIndex: state.stepIndex,
          totalSteps: state.steps.length,
          debugAttempts: state.debugAttempts,
          maxDebugAttempts: state.maxDebugAttempts,
          steps: state.steps.map((s) => ({
            id: s.id,
            description: s.description,
            tools: s.tools,
            inputs: s.inputs,
            expectedOutputs: s.expectedOutputs,
          })),
          instruction: `run the Task stage for step ${step ? step.id : 'unknown'}`,
        };
      }
      if (!isPlainObject(args.outcome)) {
        throw new OrchestrationError('INVALID_CALL', 'either plan or outcome is required');
      }
      const runId = service.resolveRunId(args.runId, agentId);
      if (!runId) {
        throw new OrchestrationError('UNKNOWN_RUN', 'no orchestration run exists; call this tool with a plan first');
      }
      const state = service.get(runId);
      if (!state) throw new OrchestrationError('UNKNOWN_RUN', `unknown runId: ${runId}`);

      let outcome = { success: args.outcome.success === true, checkOk: args.outcome.checkOk === true };
      let problems = [];
      if (state.phase === 'check') {
        if (args.observed !== undefined) {
          const checked = service.checkOutputs(runId, args.observed);
          problems = checked.problems;
          outcome = { success: outcome.success && checked.ok, checkOk: checked.ok };
        } else if (outcome.checkOk !== true) {
          outcome = { success: false, checkOk: false };
          problems = currentStep(state).expectedOutputs.map((path) => ({ code: 'MISSING_OUTPUT', path }));
        }
      }
      const next = service.step(runId, outcome);
      return summarizeRun(next, problems);
    },
  };
}

const PROMPT_TEXT = [
  'BioMaster-style sequential orchestration is provided by the biomaster_orchestrate tool and the biomasterOrchestrator service.',
  'Plan stage: decompose the user goal into indivisible steps; every step declares its tools, inputs and expectedOutputs.',
  'Protocol: call biomaster_orchestrate with {plan:{goal,steps}} once to create a run, then call it with {outcome:{success}} for the Task and Debug stages of the current step.',
  'Check stage: call biomaster_orchestrate with {outcome:{success:true,checkOk:true}, observed:[{path,size}]}; Check compares the observed files with expectedOutputs and returns MISSING_OUTPUT or EMPTY_OUTPUT problems when they do not match.',
  'Advance only after Check passes. A failed Check returns repair instructions and sends the step back to Debug, and the run terminates as failed when debugAttempts reaches maxDebugAttempts.',
  'Never skip a failed step; reuse the returned runId for the later stages of the same run.',
].join('\n');

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply requires a DSH plugin context');
  if (typeof ctx.provide !== 'function') throw new TypeError('apply requires ctx.provide');
  const service = createService(config || {});
  ctx.provide(SERVICE_KEY, service);

  if (ctx.effect && typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const run of service.list()) {
        if (run.status === 'running') {
          run.status = 'cancelled';
          run.failure = { reason: 'PLUGIN_DISPOSED' };
        }
      }
    });
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(createOrchestrationTool(service));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 900,
      text: PROMPT_TEXT,
    });
  }

  return service;
}

export { SERVICE_KEY, PROMPT_SECTION, TOOL_NAME, DEFAULT_MAX_DEBUG_ATTEMPTS, DEFAULT_MAX_STEPS };
export default { name, inject, apply };