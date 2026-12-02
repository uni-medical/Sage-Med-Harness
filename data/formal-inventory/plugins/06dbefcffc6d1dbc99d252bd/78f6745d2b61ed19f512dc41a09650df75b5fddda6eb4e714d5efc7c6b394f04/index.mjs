// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'icdagent-eval-feedback';
export const inject = [];

const PREFIX = 'icdagentEval';
const QUALITY_LEVELS = [0.2, 0.4, 0.6, 0.8];
const RATING_LABELS = ['Incorrect', 'Partially Correct', 'Fully Correct'];
const DEFAULT_MAX_RECORDS = 10000;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertBinary(v, label) {
  if (v !== 0 && v !== 1) {
    throw new TypeError(`${label} must be 0 or 1`);
  }
}

/**
 * Validate and normalize a rationale quality score.
 * Paper restricts Qs to {0.2, 0.4, 0.6, 0.8}; we accept any value in [0,1]
 * but expose the paper's discrete levels for callers that want them.
 */
export function normalizeQualityScore(qs) {
  if (!isFiniteNumber(qs)) {
    throw new TypeError('quality score must be a finite number');
  }
  if (qs < 0 || qs > 1) {
    throw new RangeError('quality score must be within [0, 1]');
  }
  return qs;
}

export function qualityLevels() {
  return QUALITY_LEVELS.slice();
}

/**
 * Rationale-aware reward from the paper (Eq. 2).
 *   ypred=1, ylabel=1 -> 1 + Qs
 *   ypred=0, ylabel=0 -> 1 + (1 - Qs)
 *   ypred=1, ylabel=0 -> -(1 - Qs)
 *   ypred=0, ylabel=1 -> -Qs
 * The result is computed in IEEE-754 doubles, so callers comparing against
 * decimal expectations must use a tolerance (see tests).
 */
export function rationaleAwareReward({ ypred, ylabel, qs }) {
  assertBinary(ypred, 'ypred');
  assertBinary(ylabel, 'ylabel');
  const q = normalizeQualityScore(qs);
  if (ypred === 1 && ylabel === 1) return 1 + q;
  if (ypred === 0 && ylabel === 0) return 1 + (1 - q);
  if (ypred === 1 && ylabel === 0) return -(1 - q);
  return -q;
}

/**
 * Naive binary reward used as the paper's ablation baseline.
 */
export function binaryReward({ ypred, ylabel }) {
  assertBinary(ypred, 'ypred');
  assertBinary(ylabel, 'ylabel');
  return ypred === ylabel ? 1 : 0;
}

/**
 * Map a three-way explanation rating to the paper's discrete quality levels.
 * Incorrect -> 0.2, Partially Correct -> 0.6, Fully Correct -> 0.8.
 * (0.4 is reserved for "valid evidence but significant flaws" per the rubric.)
 */
export function ratingToQualityScore(rating) {
  if (!RATING_LABELS.includes(rating)) {
    throw new TypeError(`rating must be one of ${RATING_LABELS.join(', ')}`);
  }
  if (rating === 'Incorrect') return 0.2;
  if (rating === 'Partially Correct') return 0.6;
  return 0.8;
}

export function ratingLabels() {
  return RATING_LABELS.slice();
}

/**
 * Aggregate explanation ratings into FCR / PCR / IR.
 * FCR = fraction Fully Correct; PCR = fraction at least Partially Correct;
 * IR = fraction Incorrect.
 */
export function aggregateRatings(ratings) {
  if (!Array.isArray(ratings)) {
    throw new TypeError('ratings must be an array');
  }
  const total = ratings.length;
  if (total === 0) {
    return { total: 0, fcr: 0, pcr: 0, ir: 0 };
  }
  let fully = 0;
  let partial = 0;
  let incorrect = 0;
  for (const r of ratings) {
    if (!RATING_LABELS.includes(r)) {
      throw new TypeError(`unknown rating: ${String(r)}`);
    }
    if (r === 'Fully Correct') fully += 1;
    else if (r === 'Partially Correct') partial += 1;
    else incorrect += 1;
  }
  return {
    total,
    fcr: fully / total,
    pcr: (fully + partial) / total,
    ir: incorrect / total,
  };
}

/**
 * Generalized Advantage Estimation over a reward sequence.
 * delta_t = r_t + gamma * V_{t+1} - V_t ; A_t = delta_t + gamma*lambda*A_{t+1}
 */
export function computeGAE({ rewards, values, gamma = 0.99, lambda = 0.95 }) {
  if (!Array.isArray(rewards) || rewards.length === 0) {
    throw new TypeError('rewards must be a non-empty array');
  }
  if (!Array.isArray(values) || values.length !== rewards.length + 1) {
    throw new TypeError('values must have length rewards.length + 1');
  }
  if (!isFiniteNumber(gamma) || gamma < 0 || gamma > 1) {
    throw new RangeError('gamma must be within [0, 1]');
  }
  if (!isFiniteNumber(lambda) || lambda < 0 || lambda > 1) {
    throw new RangeError('lambda must be within [0, 1]');
  }
  for (const r of rewards) {
    if (!isFiniteNumber(r)) throw new TypeError('rewards must be finite numbers');
  }
  for (const v of values) {
    if (!isFiniteNumber(v)) throw new TypeError('values must be finite numbers');
  }
  const T = rewards.length;
  const advantages = new Array(T).fill(0);
  let last = 0;
  for (let t = T - 1; t >= 0; t -= 1) {
    const delta = rewards[t] + gamma * values[t + 1] - values[t];
    last = delta + gamma * lambda * last;
    advantages[t] = last;
  }
  return advantages;
}

/**
 * Clipped PPO surrogate objective (single sample, scalar).
 * ratio = exp(logp_new - logp_old); L = -min(ratio*A, clip(ratio,1-e,1+e)*A)
 */
export function ppoClippedObjective({ logpNew, logpOld, advantage, clipEpsilon = 0.2 }) {
  if (!isFiniteNumber(logpNew) || !isFiniteNumber(logpOld)) {
    throw new TypeError('logpNew and logpOld must be finite numbers');
  }
  if (!isFiniteNumber(advantage)) {
    throw new TypeError('advantage must be a finite number');
  }
  if (!isFiniteNumber(clipEpsilon) || clipEpsilon < 0 || clipEpsilon >= 1) {
    throw new RangeError('clipEpsilon must be within [0, 1)');
  }
  const ratio = Math.exp(logpNew - logpOld);
  const unclipped = ratio * advantage;
  const clipped = Math.min(Math.max(ratio, 1 - clipEpsilon), 1 + clipEpsilon) * advantage;
  return -Math.min(unclipped, clipped);
}

/**
 * Build the three-way explanation rating prompt (paper Sec. 4 / Appendix).
 * Deterministic string assembly; no model call.
 */
export function buildRatingPrompt({ clinicalNote, code, codeDescription, rationale, guidelineText }) {
  assertNonEmptyString(clinicalNote, 'clinicalNote');
  assertNonEmptyString(code, 'code');
  assertNonEmptyString(codeDescription, 'codeDescription');
  assertNonEmptyString(rationale, 'rationale');
  const lines = [
    'You are a meticulous medical coding auditor.',
    'INPUT 1: the clinical note:',
    clinicalNote,
    `INPUT 2: target code ${code} with official description: ${codeDescription}`,
    'INPUT 3: rationale under evaluation:',
    rationale,
  ];
  if (typeof guidelineText === 'string' && guidelineText.trim() !== '') {
    lines.push('INPUT 4: official coding guideline excerpt:', guidelineText);
    lines.push('Additionally judge whether the rationale is fully aligned, partially aligned, or not aligned with the coding guideline.');
  }
  lines.push(
    'Choose exactly one of: Incorrect, Partially Correct, Fully Correct.',
    'Incorrect: the code is wrong or the rationale is entirely invalid (e.g. fabricated evidence).',
    'Partially Correct: the code is correct and the rationale is mostly accurate with minor flaws.',
    'Fully Correct: the code is correct and the rationale is flawless.',
  );
  return lines.join('\n');
}

/**
 * Parse a rating label out of a model response; returns null when absent.
 */
export function parseRating(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const lower = text.toLowerCase();
  if (lower.includes('fully correct')) return 'Fully Correct';
  if (lower.includes('partially correct')) return 'Partially Correct';
  if (lower.includes('incorrect')) return 'Incorrect';
  return null;
}

/**
 * Extract |CODE| delimited codes from generated text (paper's delimiter convention).
 */
export function extractDelimitedCodes(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const out = [];
  const seen = new Set();
  const re = /\|([^|\s]+)\|/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const code = m[1];
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

/**
 * Correctness label for a candidate code against a ground-truth label set.
 */
export function labelCorrectness(code, labelSet) {
  assertNonEmptyString(code, 'code');
  if (!(labelSet instanceof Set) && !Array.isArray(labelSet)) {
    throw new TypeError('labelSet must be a Set or Array');
  }
  const has = labelSet instanceof Set ? labelSet.has(code) : labelSet.includes(code);
  return has ? 1 : 0;
}

// --- Session projection -----------------------------------------------------
//
// Real DSH carries assistant text on `assistant/message`
// (event.data.message.content, a ContentBlock[] whose text lives in text
// blocks). `step/end` only carries {turn, step} and never carries text, so the
// projection must read the message event.

const NEGATED_RATIONALE = /\b(?:is|was)\s+not\s+(?:a\s+)?(?:correct|valid|supported)\b|\bincorrect\b|\bnot\s+supported\b|\bunsupported\b/i;
const ACCEPTED_RATIONALE = /\bcorrect\s+ICD(?:\s*-\s*\d+)?\s+code\b|\bis\s+supported\s+by\b|\bsupports?\s+(?:the\s+)?(?:code|diagnosis|assignment)\b/i;

/**
 * Heuristic, deterministic cue-based rating for a projected session rationale.
 *
 * The paper's three-way rating is produced by an LLM judge (Gemini-2.5-Flash)
 * that the runtime plugin cannot call offline, so projection uses the critical
 * agent's own wording: an explicit negation of the code marks `Incorrect`, an
 * explicit acceptance ("is a correct ICD code…", "is supported by…") marks
 * `Fully Correct`, and anything else stays `Partially Correct` until an
 * authoritative `recordRating` call replaces/supplements it. Records carry
 * `provisional: true` and `source: 'session-projection'` so consumers never
 * mistake a cue-based label for a judged one.
 */
export function projectRating(text) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  if (NEGATED_RATIONALE.test(text)) return 'Incorrect';
  if (ACCEPTED_RATIONALE.test(text)) return 'Fully Correct';
  return 'Partially Correct';
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n')
    .trim();
}

function rationaleSegments(text) {
  return text
    .split(/\n{2,}/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '');
}

/** Exported so the bounded-record behaviour can be tested without a host. */
export function createEvaluationService(maxRecords = DEFAULT_MAX_RECORDS) {
  const records = [];
  const bySession = new Map();

  function trim(sessionId) {
    const list = bySession.get(sessionId);
    if (!list || list.length <= maxRecords) return;
    const dropped = list.splice(0, list.length - maxRecords);
    for (const entry of dropped) {
      const idx = records.indexOf(entry);
      if (idx >= 0) records.splice(idx, 1);
    }
  }

  function record(entry) {
    records.push(entry);
    const list = bySession.get(entry.sessionId) ?? [];
    list.push(entry);
    bySession.set(entry.sessionId, list);
    trim(entry.sessionId);
    return entry;
  }

  return {
    recordRating({ sessionId, code, rating, rationale, source = 'explicit' }) {
      assertNonEmptyString(sessionId, 'sessionId');
      assertNonEmptyString(code, 'code');
      if (!RATING_LABELS.includes(rating)) {
        throw new TypeError(`rating must be one of ${RATING_LABELS.join(', ')}`);
      }
      if (source !== 'explicit' && source !== 'session-projection') {
        throw new TypeError('source must be "explicit" or "session-projection"');
      }
      return record({
        id: randomUUID(),
        kind: 'rating',
        sessionId,
        code,
        rating,
        qualityScore: ratingToQualityScore(rating),
        rationale: typeof rationale === 'string' ? rationale : '',
        source,
        provisional: source === 'session-projection',
        at: Date.now(),
      });
    },
    recordReward({ sessionId, code, ypred, ylabel, qs }) {
      assertNonEmptyString(sessionId, 'sessionId');
      assertNonEmptyString(code, 'code');
      const reward = rationaleAwareReward({ ypred, ylabel, qs });
      return record({
        id: randomUUID(),
        kind: 'reward',
        sessionId,
        code,
        ypred,
        ylabel,
        qs: normalizeQualityScore(qs),
        reward,
        at: Date.now(),
      });
    },
    list(sessionId) {
      if (sessionId === undefined) return records.slice();
      return (bySession.get(sessionId) ?? []).slice();
    },
    summary(sessionId) {
      const list = sessionId === undefined ? records : (bySession.get(sessionId) ?? []);
      const ratings = list.filter((r) => r.kind === 'rating').map((r) => r.rating);
      const rewards = list.filter((r) => r.kind === 'reward').map((r) => r.reward);
      const agg = aggregateRatings(ratings);
      const meanReward = rewards.length === 0
        ? 0
        : rewards.reduce((a, b) => a + b, 0) / rewards.length;
      return { ...agg, rewardCount: rewards.length, meanReward };
    },
    clear(sessionId) {
      if (sessionId === undefined) {
        records.length = 0;
        bySession.clear();
        return;
      }
      const list = bySession.get(sessionId) ?? [];
      for (const entry of list) {
        const idx = records.indexOf(entry);
        if (idx >= 0) records.splice(idx, 1);
      }
      bySession.delete(sessionId);
    },
  };
}

export function apply(ctx, config = {}) {
  const maxRecords = Number.isInteger(config.maxRecords) && config.maxRecords > 0
    ? config.maxRecords
    : DEFAULT_MAX_RECORDS;
  const service = createEvaluationService(maxRecords);
  ctx.provide(`${PREFIX}Service`, service);

  ctx.on('session/event', (session, event) => {
    if (!session || !event || event.type !== 'assistant/message') return;
    const sessionId = typeof session.id === 'string' ? session.id : undefined;
    if (sessionId === undefined) return;
    const text = messageText(event.data?.message);
    if (text === '') return;
    for (const segment of rationaleSegments(text)) {
      for (const code of extractDelimitedCodes(segment)) {
        service.recordRating({
          sessionId,
          code,
          rating: projectRating(segment),
          rationale: segment,
          source: 'session-projection',
        });
      }
    }
  });

  return service;
}