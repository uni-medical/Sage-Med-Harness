// LOCKED: false
// LOCKED: false
// ggplotAgent sequential orchestration (paper Methods 2.1/2.2, Fig. 1).
//
// This Entry is an orchestration extension service, not an AgentFactory: it
// never creates sessions, never drives turns and never replaces the native
// agent-loop. It exposes one prefixed service (`ggplotAgentPipeline`) whose
// `create()` returns a pipeline state (never an SDK Agent handle) and whose
// `run()` advances the fixed seven-stage pipeline through host supplied stage
// handlers. The only model-visible channel is a single prompt context part.
import { randomUUID } from 'node:crypto';

export const name = 'ggplot-agent-pipeline';
export const inject = ['systemPrompt'];

const PREFIX = 'ggplotAgentPipeline';
const STAGES = ['imageUnderstanding', 'dataValidation', 'planGeneration', 'codeGeneration', 'codeExecution', 'codeDebugging', 'imageChecking'];
const TERMINAL = new Set(['succeeded', 'failed']);

export function validateRequest(request) {
  const errors = [];
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return { ok: false, errors: ['request must be a plain object'] };
  }
  if (typeof request.prompt !== 'string' || request.prompt.trim() === '') {
    errors.push('prompt must be a non-empty string');
  }
  if (request.csv !== undefined && request.csv !== null) {
    if (typeof request.csv !== 'string' || request.csv.trim() === '') {
      errors.push('csv must be a non-empty string when provided');
    }
  }
  if (request.referenceImage !== undefined && request.referenceImage !== null) {
    if (typeof request.referenceImage !== 'string' || request.referenceImage.trim() === '') {
      errors.push('referenceImage must be a non-empty string when provided');
    }
  }
  if (request.maxRetries !== undefined) {
    if (!Number.isInteger(request.maxRetries) || request.maxRetries < 0) {
      errors.push('maxRetries must be a non-negative integer');
    }
  }
  return { ok: errors.length === 0, errors };
}

export function classifyOutcome(stage, result) {
  if (result === null || typeof result !== 'object') {
    return { kind: 'invalid', reason: 'stage result must be an object' };
  }
  if (result.ok === true) {
    return { kind: 'ok', reason: null };
  }
  if (result.ok === false) {
    const reason = typeof result.error === 'string' && result.error.trim() !== '' ? result.error : 'unspecified failure';
    if (stage === 'codeExecution') return { kind: 'executionError', reason };
    if (stage === 'imageChecking') return { kind: 'visualError', reason };
    return { kind: 'stageError', reason };
  }
  return { kind: 'invalid', reason: 'stage result must set ok to true or false' };
}

export function nextAction(state, outcome) {
  if (!state || typeof state !== 'object') {
    return { type: 'abort', reason: 'missing state' };
  }
  if (TERMINAL.has(state.status)) {
    return { type: 'done', status: state.status };
  }
  if (!outcome || typeof outcome !== 'object') {
    return { type: 'abort', reason: 'missing outcome' };
  }
  const stage = state.stage;
  if (outcome.kind === 'invalid') {
    return { type: 'abort', reason: outcome.reason };
  }
  if (outcome.kind === 'ok') {
    if (stage === 'imageUnderstanding') return { type: 'advance', to: 'dataValidation' };
    if (stage === 'dataValidation') return { type: 'advance', to: 'planGeneration' };
    if (stage === 'planGeneration') return { type: 'advance', to: 'codeGeneration' };
    if (stage === 'codeGeneration') return { type: 'advance', to: 'codeExecution' };
    if (stage === 'codeExecution') return { type: 'advance', to: 'imageChecking' };
    if (stage === 'codeDebugging') return { type: 'advance', to: 'codeExecution' };
    if (stage === 'imageChecking') return { type: 'finish', status: 'succeeded' };
    return { type: 'abort', reason: `unknown stage ${stage}` };
  }
  if (outcome.kind === 'executionError' || outcome.kind === 'visualError') {
    if (state.retries >= state.maxRetries) {
      return { type: 'finish', status: 'failed', reason: outcome.reason };
    }
    return { type: 'retry', to: 'codeDebugging', retries: state.retries + 1, reason: outcome.reason };
  }
  return { type: 'finish', status: 'failed', reason: outcome.reason };
}

export function createPipeline(request) {
  const check = validateRequest(request);
  if (!check.ok) {
    throw new Error(`invalid pipeline request: ${check.errors.join('; ')}`);
  }
  const maxRetries = request.maxRetries === undefined ? 3 : request.maxRetries;
  const hasImage = typeof request.referenceImage === 'string' && request.referenceImage.trim() !== '';
  return {
    id: randomUUID(),
    prompt: request.prompt,
    csv: request.csv ?? null,
    referenceImage: hasImage ? request.referenceImage : null,
    maxRetries,
    stage: hasImage ? 'imageUnderstanding' : 'dataValidation',
    retries: 0,
    status: 'running',
    history: [],
    lastReason: null,
  };
}

export async function runPipeline(state, handlers, options = {}) {
  if (!state || typeof state !== 'object') throw new Error('state is required');
  if (!handlers || typeof handlers !== 'object') throw new Error('handlers are required');
  const maxSteps = Number.isInteger(options.maxSteps) && options.maxSteps > 0 ? options.maxSteps : 64;
  let steps = 0;
  while (!TERMINAL.has(state.status)) {
    if (steps >= maxSteps) {
      state.status = 'failed';
      state.lastReason = 'step budget exhausted';
      break;
    }
    steps += 1;
    const stage = state.stage;
    const handler = handlers[stage];
    if (typeof handler !== 'function') {
      state.status = 'failed';
      state.lastReason = `missing handler for stage ${stage}`;
      break;
    }
    let result;
    try {
      result = await handler(state);
    } catch (err) {
      result = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    const outcome = classifyOutcome(stage, result);
    state.history.push({ stage, kind: outcome.kind, reason: outcome.reason });
    const action = nextAction(state, outcome);
    if (action.type === 'advance') {
      state.stage = action.to;
      continue;
    }
    if (action.type === 'retry') {
      state.retries = action.retries;
      state.lastReason = action.reason;
      state.stage = action.to;
      continue;
    }
    if (action.type === 'finish') {
      state.status = action.status;
      state.lastReason = action.reason ?? null;
      break;
    }
    state.status = 'failed';
    state.lastReason = action.reason ?? 'aborted';
    break;
  }
  return state;
}

export function describeState(state) {
  if (!state || typeof state !== 'object') return 'no pipeline state';
  return `stage=${state.stage} status=${state.status} retries=${state.retries}/${state.maxRetries}`;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('ctx is required');
  const defaultMaxRetries = Number.isInteger(config.maxRetries) && config.maxRetries >= 0 ? config.maxRetries : 3;
  // The one pipeline this service exposes to the model: the most recent real
  // create()/run(). A single slot keeps the injected context bounded and keeps
  // the model-visible text identical to describe(current), so an older pipeline
  // can never linger next to the live one.
  let current = null;
  const track = (state) => {
    if (state && typeof state === 'object' && !Array.isArray(state)) current = state;
    return state;
  };
  const service = {
    stages: STAGES.slice(),
    defaultMaxRetries,
    get current() {
      return current;
    },
    create(request) {
      const merged = { ...request };
      if (merged.maxRetries === undefined) merged.maxRetries = defaultMaxRetries;
      // track() runs only after createPipeline() accepted the request, so a
      // rejected request leaves the previously active pipeline untouched.
      return track(createPipeline(merged));
    },
    run(state, handlers, options) {
      // Only a live pipeline can become the current one. Re-running an already
      // terminal pipeline is a no-op in the stage machine (nextAction -> done),
      // so it must not pull the prompt context back to a superseded state.
      const live = Boolean(state) && typeof state === 'object' && !TERMINAL.has(state.status);
      if (!live) return Promise.resolve(runPipeline(state, handlers, options));
      // A run that cannot reach a stage handler must not leave a permanently
      // "running" pipeline as the model-visible context; reject before tracking.
      if (handlers === null || typeof handlers !== 'object') {
        return Promise.reject(new Error('handlers are required'));
      }
      // Track before awaiting so a prompt assembled from inside a stage handler
      // already observes the running stage rather than a stale pipeline.
      track(state);
      return Promise.resolve()
        .then(() => runPipeline(state, handlers, options))
        .then((result) => {
          // A newer create()/run() may have replaced the slot while this pipeline
          // was advancing. Publishing the old terminal state then would present
          // the model with a pipeline that is no longer current, so only the
          // pipeline still owning the slot may publish its terminal state.
          if (current === state) track(result);
          return result;
        });
    },
    describe: describeState,
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}:state`,
      order: 40,
      // describeState() is the single source of truth for the rendered state, so
      // the model-visible text and svc.describe(state) can never diverge.
      text: () => (current ? `Visualization pipeline: ${describeState(current)}` : 'Visualization pipeline: idle'),
    });
  }
  return service;
}