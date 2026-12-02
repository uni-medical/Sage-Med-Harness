// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'epi-agent-two-stage-orchestrator';

export const inject = ['agents', 'systemPrompt'];

const SERVICE_KEY = 'epiAgentOrchestrator';
const PROMPT_SECTION = 'epi-agent-orchestrator/plan';

const DEFAULT_LIMITS = Object.freeze({
  maxGraphAttempts: 4,
  maxCodeAttempts: 4,
  maxFeedbackChars: 4000,
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertFunction(value, label) {
  if (typeof value !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

function normalizeLimits(limits) {
  const merged = { ...DEFAULT_LIMITS };
  if (limits === undefined || limits === null) return merged;
  if (!isPlainObject(limits)) {
    throw new TypeError('limits must be a plain object');
  }
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    if (limits[key] === undefined) continue;
    const raw = limits[key];
    if (!Number.isInteger(raw) || raw < 1) {
      throw new RangeError(`limits.${key} must be a positive integer`);
    }
    merged[key] = raw;
  }
  return merged;
}

function truncate(text, max) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\u2026[truncated ${text.length - max} chars]`;
}

/**
 * Normalize an arbitrary thrown value or returned failure into a structured
 * error record. Pure function; no side effects.
 */
export function toErrorRecord(stage, error) {
  if (stage !== 'graph' && stage !== 'code') {
    throw new RangeError("stage must be 'graph' or 'code'");
  }
  if (error === undefined || error === null) {
    return { stage, message: 'unknown error', stack: null };
  }
  if (typeof error === 'string') {
    return { stage, message: error, stack: null };
  }
  if (isPlainObject(error) || error instanceof Error) {
    const message = typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : String(error);
    const stack = typeof error.stack === 'string' ? error.stack : null;
    return { stage, message, stack };
  }
  return { stage, message: String(error), stack: null };
}

/**
 * Render structured feedback records into a single prompt fragment.
 * Deterministic ordering, bounded length.
 */
export function renderFeedback(records, maxChars = DEFAULT_LIMITS.maxFeedbackChars) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new RangeError('maxChars must be a positive integer');
  }
  if (records.length === 0) return '';
  const lines = records.map((record, index) => {
    const stage = record && typeof record.stage === 'string' ? record.stage : 'unknown';
    const message = record && typeof record.message === 'string' ? record.message : String(record);
    return `[${index + 1}] (${stage}) ${message}`;
  });
  return truncate(lines.join('\n'), maxChars);
}

/**
 * Append feedback to a base prompt. Returns base unchanged when feedback empty.
 */
export function appendFeedback(basePrompt, feedbackText) {
  if (typeof basePrompt !== 'string') {
    throw new TypeError('basePrompt must be a string');
  }
  if (typeof feedbackText !== 'string') {
    throw new TypeError('feedbackText must be a string');
  }
  if (feedbackText.length === 0) return basePrompt;
  return `${basePrompt}\n\n--- verification feedback ---\n${feedbackText}`;
}

/**
 * Decide whether the loop should continue given attempt index and limit.
 * attemptIndex is 1-based count of attempts already performed.
 */
export function shouldContinue(attemptIndex, maxAttempts) {
  if (!Number.isInteger(attemptIndex) || attemptIndex < 0) {
    throw new RangeError('attemptIndex must be a non-negative integer');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer');
  }
  return attemptIndex < maxAttempts;
}

/**
 * Stage 1: bounded generate -> verify -> feedback loop over structural graphs.
 *
 * deps.generateGraph({ attempt, prompt, feedback }) -> graph (any value)
 * deps.verifyGraph({ graph, attempt }) -> { ok: boolean, issues?: string[] }
 */
export async function runGraphStage(deps, options = {}) {
  if (!isPlainObject(deps)) throw new TypeError('deps must be a plain object');
  assertFunction(deps.generateGraph, 'deps.generateGraph');
  assertFunction(deps.verifyGraph, 'deps.verifyGraph');
  const limits = normalizeLimits(options.limits);
  const basePrompt = typeof options.prompt === 'string' ? options.prompt : '';
  const maxFeedbackChars = limits.maxFeedbackChars;

  const attempts = [];
  let feedbackRecords = [];
  let prompt = basePrompt;

  for (let attempt = 1; attempt <= limits.maxGraphAttempts; attempt += 1) {
    let graph;
    try {
      graph = await deps.generateGraph({ attempt, prompt, feedback: feedbackRecords.slice() });
    } catch (error) {
      const record = toErrorRecord('graph', error);
      attempts.push({ attempt, status: 'generation-error', error: record });
      feedbackRecords = [record];
      prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
      if (!shouldContinue(attempt, limits.maxGraphAttempts)) {
        return { ok: false, stopReason: 'graph-budget-exhausted', attempts, graph: null };
      }
      continue;
    }

    let verdict;
    try {
      verdict = await deps.verifyGraph({ graph, attempt });
    } catch (error) {
      const record = toErrorRecord('graph', error);
      attempts.push({ attempt, status: 'verification-error', error: record });
      feedbackRecords = [record];
      prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
      if (!shouldContinue(attempt, limits.maxGraphAttempts)) {
        return { ok: false, stopReason: 'graph-budget-exhausted', attempts, graph: null };
      }
      continue;
    }

    if (!isPlainObject(verdict) || typeof verdict.ok !== 'boolean') {
      throw new TypeError('deps.verifyGraph must return { ok: boolean, issues?: string[] }');
    }

    if (verdict.ok) {
      attempts.push({ attempt, status: 'verified' });
      return { ok: true, stopReason: 'graph-verified', attempts, graph };
    }

    const issues = Array.isArray(verdict.issues) ? verdict.issues : [];
    const record = {
      stage: 'graph',
      message: issues.length > 0 ? issues.join('; ') : 'graph verification failed without issues',
      stack: null,
    };
    attempts.push({ attempt, status: 'rejected', issues: issues.slice() });
    feedbackRecords = [record];
    prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
  }

  return { ok: false, stopReason: 'graph-budget-exhausted', attempts, graph: null };
}

/**
 * Stage 2: bounded generate -> execute -> error-trace feedback loop over code.
 *
 * deps.generateCode({ attempt, graph, prompt, feedback }) -> code (any value)
 * deps.executeCode({ code, attempt }) -> { ok: boolean, error?: unknown, result?: unknown }
 */
export async function runCodeStage(deps, options = {}) {
  if (!isPlainObject(deps)) throw new TypeError('deps must be a plain object');
  assertFunction(deps.generateCode, 'deps.generateCode');
  assertFunction(deps.executeCode, 'deps.executeCode');
  const limits = normalizeLimits(options.limits);
  const basePrompt = typeof options.prompt === 'string' ? options.prompt : '';
  const graph = options.graph;
  const maxFeedbackChars = limits.maxFeedbackChars;

  const attempts = [];
  let feedbackRecords = [];
  let prompt = basePrompt;

  for (let attempt = 1; attempt <= limits.maxCodeAttempts; attempt += 1) {
    let code;
    try {
      code = await deps.generateCode({ attempt, graph, prompt, feedback: feedbackRecords.slice() });
    } catch (error) {
      const record = toErrorRecord('code', error);
      attempts.push({ attempt, status: 'generation-error', error: record });
      feedbackRecords = [record];
      prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
      if (!shouldContinue(attempt, limits.maxCodeAttempts)) {
        return { ok: false, stopReason: 'code-budget-exhausted', attempts, code: null, result: null };
      }
      continue;
    }

    let outcome;
    try {
      outcome = await deps.executeCode({ code, attempt });
    } catch (error) {
      const record = toErrorRecord('code', error);
      attempts.push({ attempt, status: 'execution-error', error: record });
      feedbackRecords = [record];
      prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
      if (!shouldContinue(attempt, limits.maxCodeAttempts)) {
        return { ok: false, stopReason: 'code-budget-exhausted', attempts, code: null, result: null };
      }
      continue;
    }

    if (!isPlainObject(outcome) || typeof outcome.ok !== 'boolean') {
      throw new TypeError('deps.executeCode must return { ok: boolean, error?: unknown, result?: unknown }');
    }

    if (outcome.ok) {
      attempts.push({ attempt, status: 'executed' });
      return { ok: true, stopReason: 'code-executed', attempts, code, result: outcome.result ?? null };
    }

    const record = toErrorRecord('code', outcome.error ?? 'execution failed without error detail');
    attempts.push({ attempt, status: 'execution-failed', error: record });
    feedbackRecords = [record];
    prompt = appendFeedback(basePrompt, renderFeedback(feedbackRecords, maxFeedbackChars));
  }

  return { ok: false, stopReason: 'code-budget-exhausted', attempts, code: null, result: null };
}

/**
 * Full two-stage pipeline. Stage 2 only runs when stage 1 verified.
 * Optional deps.calibrateAndValidate({ graph, code, result }) -> { ok, issues? }
 */
export async function runPipeline(deps, options = {}) {
  if (!isPlainObject(deps)) throw new TypeError('deps must be a plain object');
  const limits = normalizeLimits(options.limits);
  const graphStage = await runGraphStage(deps, { limits, prompt: options.graphPrompt });
  if (!graphStage.ok) {
    return {
      ok: false,
      stopReason: graphStage.stopReason,
      graphStage,
      codeStage: null,
      validation: null,
    };
  }

  const codeStage = await runCodeStage(deps, {
    limits,
    prompt: options.codePrompt,
    graph: graphStage.graph,
  });
  if (!codeStage.ok) {
    return {
      ok: false,
      stopReason: codeStage.stopReason,
      graphStage,
      codeStage,
      validation: null,
    };
  }

  if (typeof deps.calibrateAndValidate === 'function') {
    let validation;
    try {
      validation = await deps.calibrateAndValidate({
        graph: graphStage.graph,
        code: codeStage.code,
        result: codeStage.result,
      });
    } catch (error) {
      return {
        ok: false,
        stopReason: 'validation-error',
        graphStage,
        codeStage,
        validation: { ok: false, error: toErrorRecord('code', error) },
      };
    }
    if (!isPlainObject(validation) || typeof validation.ok !== 'boolean') {
      throw new TypeError('deps.calibrateAndValidate must return { ok: boolean, issues?: string[] }');
    }
    if (!validation.ok) {
      return {
        ok: false,
        stopReason: 'validation-failed',
        graphStage,
        codeStage,
        validation,
      };
    }
    return {
      ok: true,
      stopReason: 'validated',
      graphStage,
      codeStage,
      validation,
    };
  }

  return {
    ok: true,
    stopReason: 'code-executed',
    graphStage,
    codeStage,
    validation: null,
  };
}

/**
 * Build the orchestrator service object exposed to the host.
 */
export function createOrchestrator(config = {}) {
  const limits = normalizeLimits(config.limits);
  const runs = new Map();

  return {
    limits: { ...limits },
    async run(deps, options = {}) {
      const runId = typeof options.runId === 'string' && options.runId.length > 0
        ? options.runId
        : randomUUID();
      const result = await runPipeline(deps, { ...options, limits });
      const record = { runId, startedAt: Date.now(), result };
      runs.set(runId, record);
      return { runId, ...result };
    },
    getRun(runId) {
      return runs.get(runId) ?? null;
    },
    listRuns() {
      return Array.from(runs.keys());
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const orchestrator = createOrchestrator(config);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, orchestrator);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 60,
      text: [
        'Two-stage bounded orchestration is available as service "epiAgentOrchestrator".',
        'Stage 1 loops graph generation against a structural verifier and feeds verification issues back into the next prompt.',
        'Stage 2 loops code generation against an executor and feeds structured error traces back into the next prompt.',
        'Both stages stop at fixed attempt budgets; exhaustion is reported, never silently retried.',
      ].join(' '),
    });
  }

  return orchestrator;
}

export default { name, inject, apply };
