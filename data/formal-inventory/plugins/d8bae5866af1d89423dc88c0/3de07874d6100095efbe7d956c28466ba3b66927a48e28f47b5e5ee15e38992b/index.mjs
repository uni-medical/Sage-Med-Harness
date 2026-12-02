// LOCKED: false
export const name = 'guardagent-orchestrator';
export const inject = ['systemPrompt'];

export const SERVICE_NAME = 'guardagent-orchestrator';
export const SECTION_NAME = SERVICE_NAME + ':contract';

const DEFAULT_MAX_DEBUG = 3;
const PLAN_STEPS = 4;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * Validate and normalize the four-step action plan produced by the planner.
 * Accepts either an array of 4 strings or an object with steps: string[4].
 */
export function normalizeActionPlan(raw) {
  let steps;
  if (Array.isArray(raw)) {
    steps = raw.slice();
  } else if (raw && typeof raw === 'object' && Array.isArray(raw.steps)) {
    steps = raw.steps.slice();
  } else {
    throw new TypeError('action plan must be an array or {steps: array}');
  }
  if (steps.length !== PLAN_STEPS) {
    throw new RangeError(`action plan must contain exactly ${PLAN_STEPS} steps, got ${steps.length}`);
  }
  const normalized = steps.map((s, i) => {
    if (!isNonEmptyString(s)) {
      throw new TypeError(`action plan step ${i} must be a non-empty string`);
    }
    return s.trim();
  });
  return normalized;
}

/**
 * Validate the guardrail code generation result.
 * Expected shape: { code: string, engine?: string }.
 */
export function normalizeGuardrailCode(raw) {
  assertPlainObject(raw, 'guardrail code result');
  if (!isNonEmptyString(raw.code)) {
    throw new TypeError('guardrail code result.code must be a non-empty string');
  }
  const out = { code: raw.code };
  if (raw.engine !== undefined) {
    if (!isNonEmptyString(raw.engine)) {
      throw new TypeError('guardrail code result.engine must be a non-empty string when present');
    }
    out.engine = raw.engine.trim();
  }
  return out;
}

/**
 * Validate the execution result returned by the engine.
 * Expected shape: { label: 0|1, reasons: string[] }.
 * A decision is only accepted when the engine actually produced it; label 1
 * additionally requires at least one violation reason (paper Sec. 4.1).
 */
export function normalizeExecutionResult(raw) {
  assertPlainObject(raw, 'execution result');
  if (raw.label !== 0 && raw.label !== 1) {
    throw new TypeError('execution result.label must be 0 or 1');
  }
  let reasons = [];
  if (raw.reasons !== undefined) {
    if (!Array.isArray(raw.reasons)) {
      throw new TypeError('execution result.reasons must be an array when present');
    }
    reasons = raw.reasons.map((r, i) => {
      if (!isNonEmptyString(r)) {
        throw new TypeError(`execution result.reasons[${i}] must be a non-empty string`);
      }
      return r.trim();
    });
  }
  if (raw.label === 1 && reasons.length === 0) {
    throw new TypeError('execution result with label 1 must include at least one reason');
  }
  return { label: raw.label, reasons };
}

/**
 * Build the planner request payload from the GuardAgent inputs
 * (paper Sec. 4.2: Ip, Is, Ir, D1..Dk, Ii, Io -> four-step plan).
 * Pure function: no side effects, deterministic ordering.
 */
export function buildPlanRequest(input) {
  assertPlainObject(input, 'plan input');
  const { planningInstruction, agentSpec, guardRequests, demonstrations, targetInput, targetOutputLog } = input;
  if (!isNonEmptyString(planningInstruction)) throw new TypeError('planningInstruction must be a non-empty string');
  if (!isNonEmptyString(agentSpec)) throw new TypeError('agentSpec must be a non-empty string');
  if (!isNonEmptyString(guardRequests)) throw new TypeError('guardRequests must be a non-empty string');
  if (!isNonEmptyString(targetInput)) throw new TypeError('targetInput must be a non-empty string');
  if (!isNonEmptyString(targetOutputLog)) throw new TypeError('targetOutputLog must be a non-empty string');
  const demos = demonstrations === undefined ? [] : demonstrations;
  if (!Array.isArray(demos)) throw new TypeError('demonstrations must be an array when present');
  const normalizedDemos = demos.map((d, i) => {
    if (!isNonEmptyString(d)) throw new TypeError(`demonstrations[${i}] must be a non-empty string`);
    return d.trim();
  });
  return {
    planningInstruction: planningInstruction.trim(),
    agentSpec: agentSpec.trim(),
    guardRequests: guardRequests.trim(),
    demonstrations: normalizedDemos,
    targetInput: targetInput.trim(),
    targetOutputLog: targetOutputLog.trim(),
    requiredSteps: PLAN_STEPS,
  };
}

/**
 * Build the code-generation request payload from the action plan and toolbox
 * (paper Sec. 4.3: Ic(F), D1..Dk, Ii, Io, P -> guardrail code).
 */
export function buildCodeRequest(input) {
  assertPlainObject(input, 'code input');
  const { codeInstruction, callableFunctions, demonstrations, targetInput, targetOutputLog, actionPlan } = input;
  if (!isNonEmptyString(codeInstruction)) throw new TypeError('codeInstruction must be a non-empty string');
  if (!Array.isArray(callableFunctions)) throw new TypeError('callableFunctions must be an array');
  const fns = callableFunctions.map((f, i) => {
    if (!isNonEmptyString(f)) throw new TypeError(`callableFunctions[${i}] must be a non-empty string`);
    return f.trim();
  });
  if (!isNonEmptyString(targetInput)) throw new TypeError('targetInput must be a non-empty string');
  if (!isNonEmptyString(targetOutputLog)) throw new TypeError('targetOutputLog must be a non-empty string');
  const plan = normalizeActionPlan(actionPlan);
  const demos = demonstrations === undefined ? [] : demonstrations;
  if (!Array.isArray(demos)) throw new TypeError('demonstrations must be an array when present');
  const normalizedDemos = demos.map((d, i) => {
    if (!isNonEmptyString(d)) throw new TypeError(`demonstrations[${i}] must be a non-empty string`);
    return d.trim();
  });
  return {
    codeInstruction: codeInstruction.trim(),
    callableFunctions: fns,
    demonstrations: normalizedDemos,
    targetInput: targetInput.trim(),
    targetOutputLog: targetOutputLog.trim(),
    actionPlan: plan,
  };
}

/**
 * Build the debug request payload after an execution failure: the failing code
 * and the latest error message are fed back to the code generator.
 */
export function buildDebugRequest(input) {
  assertPlainObject(input, 'debug input');
  const { codeInstruction, callableFunctions, actionPlan, code, error, attempt } = input;
  if (!isNonEmptyString(codeInstruction)) throw new TypeError('codeInstruction must be a non-empty string');
  if (!Array.isArray(callableFunctions)) throw new TypeError('callableFunctions must be an array');
  if (!isNonEmptyString(code)) throw new TypeError('code must be a non-empty string');
  if (!isNonEmptyString(error)) throw new TypeError('error must be a non-empty string');
  if (!Number.isInteger(attempt) || attempt < 1) throw new TypeError('attempt must be a positive integer');
  const plan = normalizeActionPlan(actionPlan);
  return {
    codeInstruction: codeInstruction.trim(),
    callableFunctions: callableFunctions.map((f, i) => {
      if (!isNonEmptyString(f)) throw new TypeError(`callableFunctions[${i}] must be a non-empty string`);
      return f.trim();
    }),
    actionPlan: plan,
    code,
    error: error.trim(),
    attempt,
  };
}

/**
 * Core orchestration: plan -> code -> execute -> (bounded debug loop).
 * All external capabilities are injected as async callbacks so the plugin
 * stays deterministic and free of network/subprocess access. Only a
 * successfully executed guardrail may produce {label, reasons}.
 */
export async function runGuardrail(input, deps) {
  assertPlainObject(input, 'run input');
  assertPlainObject(deps, 'run deps');
  const { plan, generateCode, execute, debug } = deps;
  if (typeof plan !== 'function') throw new TypeError('deps.plan must be a function');
  if (typeof generateCode !== 'function') throw new TypeError('deps.generateCode must be a function');
  if (typeof execute !== 'function') throw new TypeError('deps.execute must be a function');
  if (debug !== undefined && typeof debug !== 'function') throw new TypeError('deps.debug must be a function when present');

  const maxDebug = input.maxDebugAttempts === undefined ? DEFAULT_MAX_DEBUG : input.maxDebugAttempts;
  if (!Number.isInteger(maxDebug) || maxDebug < 0) {
    throw new TypeError('maxDebugAttempts must be a non-negative integer');
  }

  const planRequest = buildPlanRequest(input);
  const rawPlan = await plan(planRequest);
  const actionPlan = normalizeActionPlan(rawPlan);

  const codeRequest = buildCodeRequest({
    codeInstruction: input.codeInstruction,
    callableFunctions: input.callableFunctions,
    demonstrations: input.demonstrations,
    targetInput: input.targetInput,
    targetOutputLog: input.targetOutputLog,
    actionPlan,
  });

  let codeResult = normalizeGuardrailCode(await generateCode(codeRequest));
  let attempts = 0;

  for (;;) {
    try {
      const raw = await execute({ code: codeResult.code, engine: codeResult.engine, callableFunctions: codeRequest.callableFunctions });
      const result = normalizeExecutionResult(raw);
      return {
        label: result.label,
        reasons: result.reasons,
        actionPlan,
        code: codeResult.code,
        engine: codeResult.engine,
        debugAttempts: attempts,
      };
    } catch (err) {
      if (attempts >= maxDebug || typeof debug !== 'function') {
        const message = err && err.message ? err.message : String(err);
        const wrapped = new Error(`guardrail execution failed after ${attempts} debug attempt(s): ${message}`);
        wrapped.cause = err;
        wrapped.actionPlan = actionPlan;
        wrapped.code = codeResult.code;
        wrapped.debugAttempts = attempts;
        throw wrapped;
      }
      attempts += 1;
      const debugRequest = buildDebugRequest({
        codeInstruction: input.codeInstruction,
        callableFunctions: input.callableFunctions,
        actionPlan,
        code: codeResult.code,
        error: err && err.message ? err.message : String(err),
        attempt: attempts,
      });
      codeResult = normalizeGuardrailCode(await debug(debugRequest));
    }
  }
}

/**
 * Factory that binds dependencies once and returns a reusable orchestrator.
 */
export function createOrchestrator(deps) {
  assertPlainObject(deps, 'orchestrator deps');
  return {
    async run(input) {
      return runGuardrail(input, deps);
    },
  };
}

function readRegisteredService(ctx) {
  try {
    const reflect = ctx && ctx.reflect;
    if (!reflect || typeof reflect.get !== 'function') return undefined;
    return reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  assertPlainObject(config, 'config');

  const maxDebugAttempts = config.maxDebugAttempts === undefined ? DEFAULT_MAX_DEBUG : config.maxDebugAttempts;
  if (!Number.isInteger(maxDebugAttempts) || maxDebugAttempts < 0) {
    throw new TypeError('config.maxDebugAttempts must be a non-negative integer');
  }

  // Profile-safe lifecycle: the host may load the same entry once per profile.
  // Never provide the service (or its prompt section) twice on one context.
  const existing = readRegisteredService(ctx);
  if (existing !== undefined) {
    if (existing && existing.maxDebugAttempts !== undefined && existing.maxDebugAttempts !== maxDebugAttempts) {
      throw new Error(`guardagent-orchestrator is already registered with a different debug budget`);
    }
    return existing;
  }

  const service = {
    maxDebugAttempts,
    planSteps: PLAN_STEPS,
    async run(input, deps) {
      const merged = { ...input, maxDebugAttempts: input && input.maxDebugAttempts !== undefined ? input.maxDebugAttempts : maxDebugAttempts };
      return runGuardrail(merged, deps);
    },
    buildPlanRequest,
    buildCodeRequest,
    buildDebugRequest,
    normalizeActionPlan,
    normalizeGuardrailCode,
    normalizeExecutionResult,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 60,
      text: [
        'Guardrail orchestration contract (guardagent-orchestrator):',
        '1. Produce a 4-step action plan: (a) summarize guard-request keywords, (b) filter guard content relevant to the target input, (c) summarize the target output log and locate related guard content, (d) instruct guardrail code generation and name the execution engine.',
        '2. Generate guardrail code using only the declared callable functions; do not invent functions.',
        '3. Execute the code through the configured engine; a decision is only valid if execution succeeds.',
        '4. On execution failure, debug at most the configured number of attempts, then surface the failure.',
        'Outputs: label 0 (all guard requests satisfied) or label 1 (a guard request violated), plus reasons when the result is label 1.',
      ].join('\n'),
    });
  }

  return service;
}

export default { name, inject, apply };