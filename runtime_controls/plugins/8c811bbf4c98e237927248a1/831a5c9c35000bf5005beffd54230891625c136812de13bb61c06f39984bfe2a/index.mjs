// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'discoveryagent-evaluation-feedback';
export const inject = [];

const SERVICE = 'discoveryagentEvalFeedback';

// ---------- pure logic: claim auditing ----------

export const VERDICTS = Object.freeze(['supported', 'misrepresented', 'uncertain']);

export function normalizeClaimId(id) {
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  if (typeof id === 'string' && id.trim() !== '') return id.trim();
  throw new TypeError('claim id must be a non-empty string or finite number');
}

export function validateVerdict(verdict) {
  if (!VERDICTS.includes(verdict)) {
    throw new TypeError(`verdict must be one of ${VERDICTS.join(', ')}`);
  }
  return verdict;
}

/**
 * Score auditor verdicts against a known corruption catalog.
 * Only 'misrepresented' counts as a positive detection.
 * Returns precision/recall/F1 computed deterministically from id sets.
 */
export function scoreAudit({ verdicts, corruptedIds }) {
  if (!Array.isArray(verdicts)) throw new TypeError('verdicts must be an array');
  if (!Array.isArray(corruptedIds)) throw new TypeError('corruptedIds must be an array');
  const corrupted = new Set(corruptedIds.map(normalizeClaimId));
  const flagged = new Set();
  const seen = new Set();
  for (const entry of verdicts) {
    if (!entry || typeof entry !== 'object') throw new TypeError('verdict entry must be an object');
    const id = normalizeClaimId(entry.claimId);
    if (seen.has(id)) throw new Error(`duplicate verdict for claim ${id}`);
    seen.add(id);
    const verdict = validateVerdict(entry.verdict);
    if (verdict === 'misrepresented') flagged.add(id);
  }
  let truePositives = 0;
  for (const id of flagged) if (corrupted.has(id)) truePositives += 1;
  const falsePositives = flagged.size - truePositives;
  const falseNegatives = corrupted.size - truePositives;
  const precision = flagged.size === 0 ? 0 : truePositives / flagged.size;
  const recall = corrupted.size === 0 ? 0 : truePositives / corrupted.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return Object.freeze({
    truePositives,
    falsePositives,
    falseNegatives,
    flaggedCount: flagged.size,
    corruptedCount: corrupted.size,
    precision,
    recall,
    f1,
  });
}

/**
 * Compare trace-enabled vs report-only audit conditions.
 * Both conditions are scored with the same deterministic scorer.
 */
export function compareAuditConditions({ withTrace, reportOnly }) {
  const a = scoreAudit(withTrace);
  const b = scoreAudit(reportOnly);
  return Object.freeze({
    withTrace: a,
    reportOnly: b,
    f1Delta: a.f1 - b.f1,
  });
}

// ---------- pure logic: review scheduling ----------

export function shouldFireReview({ queryIndex, frequency, enabled = true }) {
  if (!enabled) return false;
  if (!Number.isInteger(queryIndex) || queryIndex < 0) {
    throw new TypeError('queryIndex must be a non-negative integer');
  }
  if (!Number.isInteger(frequency) || frequency < 1) {
    throw new TypeError('frequency must be a positive integer');
  }
  return queryIndex > 0 && queryIndex % frequency === 0;
}

/**
 * Build a task-specific reviewer prompt from dataset description + task text.
 * Deterministic template selection: keyword cues pick emphasis, no model call.
 */
export function designReviewerPrompt({ datasetDescription, task, emphasisHints = {} }) {
  if (typeof datasetDescription !== 'string' || datasetDescription.trim() === '') {
    throw new TypeError('datasetDescription must be a non-empty string');
  }
  if (typeof task !== 'string' || task.trim() === '') {
    throw new TypeError('task must be a non-empty string');
  }
  const haystack = `${datasetDescription} ${task}`.toLowerCase();
  const emphases = [];
  const cue = (words, label) => {
    if (words.some((w) => haystack.includes(w))) emphases.push(label);
  };
  cue(['causal', 'causality', 'treatment effect', 'confound'], 'causal rigor');
  cue(['novel', 'novelty', 'unexplored', 'mechanism'], 'novelty');
  cue(['classif', 'predict', 'regress', 'auc', 'accuracy', 'spearman'], 'predictive validity and held-out evaluation');
  cue(['survey', 'descriptive', 'estimate', 'prevalence'], 'descriptive accuracy and uncertainty reporting');
  if (emphases.length === 0) emphases.push('rigor and direction');
  const extra = Array.isArray(emphasisHints.extra) ? emphasisHints.extra.filter((x) => typeof x === 'string') : [];
  const all = [...emphases, ...extra];
  const text = [
    'You are a scientific reviewer embedded in a research round.',
    `Dataset: ${datasetDescription.trim()}`,
    `Task: ${task.trim()}`,
    `Focus your critique on: ${all.join('; ')}.`,
    'Return a short critique covering novelty, rigor, and recommended direction for the next query.',
  ].join('\n');
  return Object.freeze({ text, emphases: Object.freeze(all) });
}

// ---------- feedback readback view ----------

/** Freeze the critique fields that the next query round may consume. */
function feedbackView(review) {
  return Object.freeze({
    reviewId: review.id,
    queryIndex: review.queryIndex,
    critique: review.critique,
    reviewerPromptUsed: review.reviewerPromptUsed,
  });
}

// ---------- plugin ----------

export function apply(ctx, config = {}) {
  const reviewFrequency = Number.isInteger(config.reviewFrequency) && config.reviewFrequency > 0
    ? config.reviewFrequency
    : 5;
  const reviewEnabled = config.reviewEnabled !== false;
  const maxSessions = Number.isInteger(config.maxSessions) && config.maxSessions > 0
    ? config.maxSessions
    : 64;

  const sessions = new Map();

  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        queryIndex: 0,
        cumulativeReport: [],
        reviews: [],
        reviewerPrompt: null,
        pendingFeedback: null,
        auditVerdicts: [],
        events: 0,
      };
      sessions.set(sessionId, s);
      if (sessions.size > maxSessions) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined && oldest !== sessionId) sessions.delete(oldest);
      }
    }
    return s;
  }

  const service = {
    designReviewerPrompt(args) {
      return designReviewerPrompt(args);
    },
    setReviewerPrompt(sessionId, prompt) {
      if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('sessionId required');
      if (!prompt || typeof prompt.text !== 'string') throw new TypeError('prompt.text required');
      const s = stateFor(sessionId);
      s.reviewerPrompt = { text: prompt.text, emphases: Array.isArray(prompt.emphases) ? [...prompt.emphases] : [] };
      return s.reviewerPrompt;
    },
    getReviewerPrompt(sessionId) {
      const s = sessions.get(sessionId);
      return s ? s.reviewerPrompt : null;
    },
    recordQueryReport(sessionId, report) {
      if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('sessionId required');
      if (typeof report !== 'string') throw new TypeError('report must be a string');
      const s = stateFor(sessionId);
      s.queryIndex += 1;
      s.cumulativeReport.push(report);
      const fired = shouldFireReview({ queryIndex: s.queryIndex, frequency: reviewFrequency, enabled: reviewEnabled });
      // One-shot delivery contract: the next query round receives the critique
      // recorded after the previous review, then the pending slot is cleared.
      const feedback = s.pendingFeedback;
      s.pendingFeedback = null;
      return Object.freeze({ queryIndex: s.queryIndex, reviewFired: fired, feedback });
    },
    submitReview(sessionId, critique) {
      if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('sessionId required');
      if (typeof critique !== 'string' || critique.trim() === '') throw new TypeError('critique must be a non-empty string');
      const s = stateFor(sessionId);
      const record = Object.freeze({
        id: randomUUID(),
        queryIndex: s.queryIndex,
        critique: critique.trim(),
        reviewerPromptUsed: s.reviewerPrompt ? s.reviewerPrompt.text : null,
      });
      s.reviews.push(record);
      s.pendingFeedback = feedbackView(record);
      return record;
    },
    latestReview(sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.reviews.length === 0) return null;
      return s.reviews[s.reviews.length - 1];
    },
    cumulativeReport(sessionId) {
      const s = sessions.get(sessionId);
      return s ? s.cumulativeReport.join('\n\n') : '';
    },
    pendingFeedback(sessionId) {
      const s = sessions.get(sessionId);
      return s ? s.pendingFeedback : null;
    },
    recordAuditVerdict(sessionId, claimId, verdict) {
      if (typeof sessionId !== 'string' || sessionId === '') throw new TypeError('sessionId required');
      const id = normalizeClaimId(claimId);
      const v = validateVerdict(verdict);
      const s = stateFor(sessionId);
      s.auditVerdicts.push(Object.freeze({ claimId: id, verdict: v }));
      return Object.freeze({ claimId: id, verdict: v });
    },
    auditVerdicts(sessionId) {
      const s = sessions.get(sessionId);
      return s ? [...s.auditVerdicts] : [];
    },
    scoreSessionAudit(sessionId, corruptedIds) {
      const s = sessions.get(sessionId);
      const verdicts = s ? s.auditVerdicts : [];
      return scoreAudit({ verdicts, corruptedIds });
    },
    snapshot(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return Object.freeze({
        sessionId: s.sessionId,
        queryIndex: s.queryIndex,
        reviewCount: s.reviews.length,
        auditVerdictCount: s.auditVerdicts.length,
        events: s.events,
        reviewerPrompt: s.reviewerPrompt,
        pendingFeedback: s.pendingFeedback,
      });
    },
    reviewFrequency,
    reviewEnabled,
  };

  ctx.provide(SERVICE, service);

  // Observe real session events; never synthesize them. A global listener is
  // required because Agent sessions are created under their own scoped context,
  // while this service lives at the profile root (the host dispatch is
  // scope-filtered, so an untagged listener is admitted but the explicit flag
  // keeps the routing intent visible).
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session && session.id ? String(session.id) : null;
      if (!sessionId) return;
      const s = stateFor(sessionId);
      s.events += 1;
      const type = event && event.type;
      if (type === 'step/end') {
        // A completed step is the observable proxy for one director query.
        s.queryIndex += 1;
      }
    } catch {
      // Observation must never break the host session.
    }
  }, { global: true });

  return service;
}

export default { name, inject, apply };