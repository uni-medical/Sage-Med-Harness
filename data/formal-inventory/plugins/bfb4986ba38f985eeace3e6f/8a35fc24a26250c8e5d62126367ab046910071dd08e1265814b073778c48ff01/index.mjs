// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'med-orchestration-manager-dialogue';
export const inject = ['systemPrompt'];

const PREFIX = 'medOrchestrationManagerDialogue';
export const SERVICE_NAME = `${PREFIX}Service`;
export const CONTEXT_NAME = `${PREFIX}State`;
const CONTEXT_ORDER = 500;
const DEFAULT_ORDER = [
  'content-critic',
  'dynamic-search',
  'knowledge-retrieval',
  'medication-verification',
  'suggestion-summarizer',
];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

/**
 * Normalize and validate orchestration config.
 * Pure function; no side effects.
 */
export function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const order = cfg.speakerOrder === undefined ? DEFAULT_ORDER.slice() : cfg.speakerOrder;
  if (!Array.isArray(order) || order.length === 0) {
    throw new TypeError('speakerOrder must be a non-empty array of role names');
  }
  const seen = new Set();
  const normalizedOrder = order.map((role, i) => {
    assertNonEmptyString(role, `speakerOrder[${i}]`);
    const trimmed = role.trim();
    if (seen.has(trimmed)) {
      throw new TypeError(`speakerOrder contains duplicate role: ${trimmed}`);
    }
    seen.add(trimmed);
    return trimmed;
  });
  const maxSteps = cfg.maxSteps === undefined ? normalizedOrder.length : cfg.maxSteps;
  assertNonNegativeInteger(maxSteps, 'maxSteps');
  const maxRetriesPerStep = cfg.maxRetriesPerStep === undefined ? 1 : cfg.maxRetriesPerStep;
  assertNonNegativeInteger(maxRetriesPerStep, 'maxRetriesPerStep');
  const tokenBudget = cfg.tokenBudget === undefined ? null : cfg.tokenBudget;
  if (tokenBudget !== null) {
    assertNonNegativeInteger(tokenBudget, 'tokenBudget');
  }
  return {
    speakerOrder: normalizedOrder,
    maxSteps,
    maxRetriesPerStep,
    tokenBudget,
    requireFinalSummarizer: cfg.requireFinalSummarizer !== false,
  };
}

/**
 * Create a fresh dialogue state.
 */
export function createDialogueState(config) {
  const cfg = normalizeConfig(config);
  return {
    id: randomUUID(),
    config: cfg,
    step: 0,
    cursor: 0,
    turns: [],
    tokensUsed: 0,
    retries: 0,
    status: 'running',
    stopReason: null,
  };
}

/**
 * Decide the next speaker. Pure function over state.
 * Returns { ok: true, speaker } or { ok: false, reason }.
 */
export function selectNextSpeaker(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.status !== 'running') {
    return { ok: false, reason: `dialogue is ${state.status}` };
  }
  const cfg = state.config;
  if (state.step >= cfg.maxSteps) {
    return { ok: false, reason: 'max-steps-reached' };
  }
  if (cfg.tokenBudget !== null && state.tokensUsed >= cfg.tokenBudget) {
    return { ok: false, reason: 'token-budget-exhausted' };
  }
  const order = cfg.speakerOrder;
  if (state.cursor >= order.length) {
    return { ok: false, reason: 'speaker-order-exhausted' };
  }
  return { ok: true, speaker: order[state.cursor] };
}

/**
 * Record a speaker turn and broadcast its output to all other agents.
 * Pure function: returns a new state, does not mutate input.
 */
export function recordTurn(state, turn) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(turn)) throw new TypeError('turn must be an object');
  const speaker = assertNonEmptyString(turn.speaker, 'turn.speaker');
  const output = assertNonEmptyString(turn.output, 'turn.output');
  const tokens = turn.tokens === undefined ? 0 : turn.tokens;
  assertNonNegativeInteger(tokens, 'turn.tokens');

  const selection = selectNextSpeaker(state);
  if (!selection.ok) {
    throw new Error(`cannot record turn: ${selection.reason}`);
  }
  if (selection.speaker !== speaker) {
    throw new Error(
      `speaker mismatch: manager selected ${selection.speaker}, got ${speaker}`,
    );
  }

  const cfg = state.config;
  const nextTokens = state.tokensUsed + tokens;
  if (cfg.tokenBudget !== null && nextTokens > cfg.tokenBudget) {
    throw new Error('turn exceeds token budget');
  }

  const recipients = cfg.speakerOrder.filter((r) => r !== speaker);
  const broadcast = recipients.map((recipient) => ({ recipient, from: speaker, output }));

  const nextTurns = state.turns.concat([
    { step: state.step, speaker, output, tokens, broadcast },
  ]);
  const nextCursor = state.cursor + 1;
  const nextStep = state.step + 1;

  let status = 'running';
  let stopReason = null;
  if (nextStep >= cfg.maxSteps) {
    status = 'stopped';
    stopReason = 'max-steps-reached';
  } else if (cfg.tokenBudget !== null && nextTokens >= cfg.tokenBudget) {
    status = 'stopped';
    stopReason = 'token-budget-exhausted';
  } else if (nextCursor >= cfg.speakerOrder.length) {
    status = 'stopped';
    stopReason = 'speaker-order-exhausted';
  }

  return {
    ...state,
    step: nextStep,
    cursor: nextCursor,
    turns: nextTurns,
    tokensUsed: nextTokens,
    status,
    stopReason,
  };
}

/**
 * Record a failed step attempt. Pure function.
 */
export function recordFailure(state, failure) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(failure)) throw new TypeError('failure must be an object');
  const speaker = assertNonEmptyString(failure.speaker, 'failure.speaker');
  const reason = assertNonEmptyString(failure.reason, 'failure.reason');
  const retries = state.retries + 1;
  const maxRetries = state.config.maxRetriesPerStep;
  const status = retries > maxRetries ? 'failed' : state.status;
  const stopReason = retries > maxRetries ? 'retry-limit-exceeded' : state.stopReason;
  return {
    ...state,
    retries,
    status,
    stopReason,
    failures: (state.failures || []).concat([{ step: state.step, speaker, reason }]),
  };
}

/**
 * Validate that a completed dialogue produced a final summarizer turn when required.
 */
export function validateCompletion(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.status === 'running') {
    return { ok: false, reason: 'dialogue still running' };
  }
  if (state.status === 'failed') {
    return { ok: false, reason: `dialogue failed: ${state.stopReason}` };
  }
  if (state.config.requireFinalSummarizer) {
    const last = state.turns[state.turns.length - 1];
    const finalRole = state.config.speakerOrder[state.config.speakerOrder.length - 1];
    if (!last || last.speaker !== finalRole) {
      return { ok: false, reason: `final speaker must be ${finalRole}` };
    }
  }
  return { ok: true };
}

/**
 * Render a compact transcript for prompt injection.
 */
export function renderTranscript(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (state.turns.length === 0) return 'No turns recorded yet.';
  return state.turns
    .map((t) => `[step ${t.step}] ${t.speaker}: ${t.output}`)
    .join('\n');
}

/**
 * Render the live manager state as model-visible runtime context.
 * The prompt provider calls this on every assembly, so the text is computed
 * from the current dialogue state instead of being frozen at registration.
 */
export function renderDialogueContext(state) {
  const selection = selectNextSpeaker(state);
  const next = selection.ok ? selection.speaker : `none (${selection.reason})`;
  return [
    'Manager-driven sequential multi-agent dialogue (order-set optimization adaptation).',
    `Status: ${state.status}${state.stopReason ? ` (${state.stopReason})` : ''}`,
    `Step: ${state.step}/${state.config.maxSteps}`,
    `Next speaker: ${next}`,
    `Tokens used: ${state.tokensUsed}${state.config.tokenBudget === null ? '' : `/${state.config.tokenBudget}`}`,
    'Transcript:',
    renderTranscript(state),
  ].join('\n');
}

/**
 * Create the orchestration service bound to one dialogue state.
 * Exported for unit tests; the host obtains the same shape from apply().
 */
export function createDialogueService(config) {
  const cfg = normalizeConfig(config);
  let state = createDialogueState(cfg);

  return {
    getState() {
      return state;
    },
    reset(nextConfig) {
      state = createDialogueState(nextConfig === undefined ? cfg : nextConfig);
      return state;
    },
    nextSpeaker() {
      return selectNextSpeaker(state);
    },
    submitTurn(turn) {
      state = recordTurn(state, turn);
      return state;
    },
    submitFailure(failure) {
      state = recordFailure(state, failure);
      return state;
    },
    validate() {
      return validateCompletion(state);
    },
    transcript() {
      return renderTranscript(state);
    },
  };
}

/**
 * Read a service already published on this context.
 * Active registrations are authoritative; `includeInactive` also resolves a
 * registration whose plugin fiber is not currently active (a reload window).
 */
function readRegisteredService(ctx, includeInactive) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const reflect = ctx.reflect;
  if (reflect && typeof reflect.get === 'function') {
    try {
      const value = includeInactive === true
        ? reflect.get(SERVICE_NAME, false)
        : reflect.get(SERVICE_NAME);
      if (value !== undefined) return value;
    } catch {
      // A context without a readable registry simply has nothing to reuse.
    }
  }
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(SERVICE_NAME);
      if (value !== undefined) return value;
    } catch {
      // See above: fall through to a fresh registration.
    }
  }
  return undefined;
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }

  // Idempotent on a live context: a reload, retry, or harness self-check that
  // applies the loaded plugin again reuses the authoritative registration
  // instead of throwing a duplicate-service/duplicate-context error.
  const existing = readRegisteredService(ctx, false);
  if (existing !== undefined) return existing;

  const service = createDialogueService(normalizeConfig(config));

  if (typeof ctx.provide === 'function') {
    try {
      ctx.provide(SERVICE_NAME, service);
    } catch (error) {
      // Another load of this plugin already owns the name; reuse it.
      const live = readRegisteredService(ctx, true);
      if (live !== undefined) return live;
      throw error;
    }
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: CONTEXT_ORDER,
      text: () => renderDialogueContext(service.getState()),
    });
  }

  return service;
}