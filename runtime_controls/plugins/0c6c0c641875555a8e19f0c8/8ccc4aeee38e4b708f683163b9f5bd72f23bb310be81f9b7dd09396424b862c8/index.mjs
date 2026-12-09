// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'chemcrow-dual-track-eval';
export const inject = [];

export const LLM_DIMENSIONS = Object.freeze(['taskCompletion', 'reasoningCorrectness']);
export const EXPERT_DIMENSIONS = Object.freeze(['chemicalCorrectness', 'reasoningQuality', 'taskCompletion']);
export const SCORE_MIN = 0;
export const SCORE_MAX = 10;
export const DEFAULT_DISAGREEMENT_THRESHOLD = 2;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertScore(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  if (value < SCORE_MIN || value > SCORE_MAX) {
    throw new RangeError(`${label} must be within [${SCORE_MIN}, ${SCORE_MAX}], got ${value}`);
  }
  return value;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function assertStringArray(value, label) {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of strings`);
  }
  return value.map((item, i) => assertNonEmptyString(item, `${label}[${i}]`));
}

/**
 * Validate and normalize an LLM-track review.
 * Only taskCompletion and reasoningCorrectness are accepted (paper: EvaluatorGPT
 * grades only on whether the task is addressed and whether reasoning is correct).
 */
export function normalizeLlmReview(input) {
  if (!isPlainObject(input)) throw new TypeError('llm review must be an object');
  const reviewerId = assertNonEmptyString(input.reviewerId, 'reviewerId');
  if (!isPlainObject(input.scores)) throw new TypeError('scores must be an object');
  const scores = {};
  for (const dim of LLM_DIMENSIONS) {
    if (!(dim in input.scores)) throw new TypeError(`missing LLM dimension: ${dim}`);
    scores[dim] = assertScore(input.scores[dim], `scores.${dim}`);
  }
  for (const key of Object.keys(input.scores)) {
    if (!LLM_DIMENSIONS.includes(key)) {
      throw new TypeError(`unexpected LLM dimension: ${key}`);
    }
  }
  const strengths = input.strengths === undefined ? [] : assertStringArray(input.strengths, 'strengths');
  const weaknesses = input.weaknesses === undefined ? [] : assertStringArray(input.weaknesses, 'weaknesses');
  const suggestions = input.suggestions === undefined ? [] : assertStringArray(input.suggestions, 'suggestions');
  return { track: 'llm', reviewerId, scores, strengths, weaknesses, suggestions };
}

/**
 * Validate and normalize an expert/human-track review.
 * Three dimensions per the paper's expert panel rubric.
 */
export function normalizeExpertReview(input) {
  if (!isPlainObject(input)) throw new TypeError('expert review must be an object');
  const reviewerId = assertNonEmptyString(input.reviewerId, 'reviewerId');
  if (!isPlainObject(input.scores)) throw new TypeError('scores must be an object');
  const scores = {};
  for (const dim of EXPERT_DIMENSIONS) {
    if (!(dim in input.scores)) throw new TypeError(`missing expert dimension: ${dim}`);
    scores[dim] = assertScore(input.scores[dim], `scores.${dim}`);
  }
  for (const key of Object.keys(input.scores)) {
    if (!EXPERT_DIMENSIONS.includes(key)) {
      throw new TypeError(`unexpected expert dimension: ${key}`);
    }
  }
  const strengths = input.strengths === undefined ? [] : assertStringArray(input.strengths, 'strengths');
  const weaknesses = input.weaknesses === undefined ? [] : assertStringArray(input.weaknesses, 'weaknesses');
  const suggestions = input.suggestions === undefined ? [] : assertStringArray(input.suggestions, 'suggestions');
  return { track: 'expert', reviewerId, scores, strengths, weaknesses, suggestions };
}

function mean(values) {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/**
 * Compare LLM-track and expert-track reviews for a single task.
 * Shared dimension: taskCompletion. Divergence beyond threshold is flagged.
 * The expert/human track is authoritative whenever it exists; the paper's hard
 * rule is that factuality-critical evaluations MUST defer to expert scores, and
 * in chemistry factuality is always relevant. With no expert evidence the LLM
 * track is reported as the only readable source instead of being fabricated.
 */
export function compareTracks({ llmReviews, expertReviews, disagreementThreshold = DEFAULT_DISAGREEMENT_THRESHOLD, factualityCritical = false }) {
  if (!Array.isArray(llmReviews)) throw new TypeError('llmReviews must be an array');
  if (!Array.isArray(expertReviews)) throw new TypeError('expertReviews must be an array');
  if (typeof disagreementThreshold !== 'number' || !Number.isFinite(disagreementThreshold) || disagreementThreshold < 0) {
    throw new RangeError('disagreementThreshold must be a non-negative finite number');
  }
  const llmTask = mean(llmReviews.map((r) => r.scores.taskCompletion));
  const expertTask = mean(expertReviews.map((r) => r.scores.taskCompletion));
  const llmReasoning = mean(llmReviews.map((r) => r.scores.reasoningCorrectness));
  const expertReasoning = mean(expertReviews.map((r) => r.scores.reasoningQuality));
  const expertChem = mean(expertReviews.map((r) => r.scores.chemicalCorrectness));

  const disagreements = [];
  if (llmTask !== null && expertTask !== null) {
    const delta = Math.abs(llmTask - expertTask);
    if (delta > disagreementThreshold) {
      disagreements.push({ dimension: 'taskCompletion', llm: llmTask, expert: expertTask, delta });
    }
  }
  if (llmReasoning !== null && expertReasoning !== null) {
    const delta = Math.abs(llmReasoning - expertReasoning);
    if (delta > disagreementThreshold) {
      disagreements.push({ dimension: 'reasoning', llm: llmReasoning, expert: expertReasoning, delta });
    }
  }

  let authoritativeTrack = null;
  if (expertReviews.length > 0) authoritativeTrack = 'expert';
  else if (llmReviews.length > 0) authoritativeTrack = 'llm';

  return {
    llm: { taskCompletion: llmTask, reasoningCorrectness: llmReasoning, count: llmReviews.length },
    expert: { taskCompletion: expertTask, reasoningQuality: expertReasoning, chemicalCorrectness: expertChem, count: expertReviews.length },
    disagreements,
    authoritativeTrack,
    factualityCritical: Boolean(factualityCritical),
    evidenceComplete: llmReviews.length > 0 && expertReviews.length > 0,
  };
}

/**
 * Build a structured feedback object from a comparison result.
 */
export function buildFeedback(comparison, { llmReviews = [], expertReviews = [] } = {}) {
  if (!isPlainObject(comparison)) throw new TypeError('comparison must be an object');
  const strengths = [];
  const weaknesses = [];
  const suggestions = [];
  for (const r of [...llmReviews, ...expertReviews]) {
    strengths.push(...r.strengths);
    weaknesses.push(...r.weaknesses);
    suggestions.push(...r.suggestions);
  }
  const missingEvidence = [];
  if (comparison.llm.count === 0) missingEvidence.push('no LLM-track review');
  if (comparison.expert.count === 0) missingEvidence.push('no expert-track review');
  return {
    strengths: [...new Set(strengths)],
    weaknesses: [...new Set(weaknesses)],
    suggestions: [...new Set(suggestions)],
    disagreements: comparison.disagreements,
    authoritativeTrack: comparison.authoritativeTrack,
    missingEvidence,
    evidenceComplete: comparison.evidenceComplete,
  };
}

/**
 * The host stores token accounting on the assistant/message event body
 * (`event.data.usage`, SessionEventMap['assistant/message'].usage). Older or
 * synthetic callers may hand us a flattened event with a top-level `usage`;
 * keep reading that shape as a compatibility fallback.
 */
function readEventUsage(ev) {
  if (isPlainObject(ev.data) && isPlainObject(ev.data.usage)) return ev.data.usage;
  if (isPlainObject(ev.usage)) return ev.usage;
  return null;
}

/**
 * Deterministic token accounting from observed session events.
 */
export function summarizeEvents(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  let turns = 0;
  let steps = 0;
  let toolCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const ev of events) {
    if (!isPlainObject(ev)) continue;
    const type = ev.type;
    if (type === 'turn/start') turns += 1;
    else if (type === 'step/start') steps += 1;
    else if (type === 'tool/call' || type === 'tool/start') toolCalls += 1;
    const usage = readEventUsage(ev);
    if (usage) {
      if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) inputTokens += usage.inputTokens;
      if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) outputTokens += usage.outputTokens;
    }
  }
  return { turns, steps, toolCalls, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

/**
 * Create an in-memory evaluation store bound to a session id.
 */
export function createEvaluationStore() {
  const sessions = new Map();
  function ensure(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new TypeError('sessionId must be a non-empty string');
    }
    let rec = sessions.get(sessionId);
    if (!rec) {
      rec = { sessionId, events: [], llmReviews: [], expertReviews: [], factualityCritical: false };
      sessions.set(sessionId, rec);
    }
    return rec;
  }
  return {
    recordEvent(sessionId, event) {
      const rec = ensure(sessionId);
      if (isPlainObject(event)) rec.events.push(event);
      return rec.events.length;
    },
    addLlmReview(sessionId, review) {
      const rec = ensure(sessionId);
      const normalized = normalizeLlmReview(review);
      rec.llmReviews.push(normalized);
      return normalized;
    },
    addExpertReview(sessionId, review) {
      const rec = ensure(sessionId);
      const normalized = normalizeExpertReview(review);
      rec.expertReviews.push(normalized);
      return normalized;
    },
    setFactualityCritical(sessionId, flag) {
      const rec = ensure(sessionId);
      rec.factualityCritical = Boolean(flag);
      return rec.factualityCritical;
    },
    evaluate(sessionId, options = {}) {
      const rec = ensure(sessionId);
      const threshold = options.disagreementThreshold === undefined ? DEFAULT_DISAGREEMENT_THRESHOLD : options.disagreementThreshold;
      const comparison = compareTracks({
        llmReviews: rec.llmReviews,
        expertReviews: rec.expertReviews,
        disagreementThreshold: threshold,
        factualityCritical: rec.factualityCritical,
      });
      const feedback = buildFeedback(comparison, { llmReviews: rec.llmReviews, expertReviews: rec.expertReviews });
      const usage = summarizeEvents(rec.events);
      return { sessionId, comparison, feedback, usage };
    },
    get(sessionId) {
      return sessions.get(sessionId) || null;
    },
    list() {
      return [...sessions.keys()];
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const store = createEvaluationStore();
  const serviceName = 'chemcrowDualTrackEval';
  const service = {
    recordEvent: (sessionId, event) => store.recordEvent(sessionId, event),
    addLlmReview: (sessionId, review) => store.addLlmReview(sessionId, review),
    addExpertReview: (sessionId, review) => store.addExpertReview(sessionId, review),
    setFactualityCritical: (sessionId, flag) => store.setFactualityCritical(sessionId, flag),
    evaluate: (sessionId, options) => store.evaluate(sessionId, options),
    list: () => store.list(),
  };
  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session && session.id ? String(session.id) : null;
        if (!sessionId) return;
        store.recordEvent(sessionId, event);
      } catch {
        // observation must never break the host event loop
      }
    });
  }
  return service;
}

export default { name, inject, apply };