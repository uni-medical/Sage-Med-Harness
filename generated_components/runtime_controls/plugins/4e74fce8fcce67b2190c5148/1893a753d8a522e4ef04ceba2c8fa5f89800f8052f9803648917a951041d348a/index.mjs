// LOCKED: false
export const name = 'blind-first-triage-plugin';
export const inject = [];

const CODES = new Set(['yes', 'no', 'uncertain']);

function blocked(caseId, reason, independentAssessment) {
  const result = { caseId: typeof caseId === 'string' ? caseId : null, decision: 'blocked', reason };
  if (independentAssessment) result.independentAssessment = independentAssessment;
  return Object.freeze(result);
}

export function resolveTriageOptions(options = {}) {
  const source = options ?? {};
  const safetyThreshold = source.safetyThreshold ?? 0.6;
  if (typeof safetyThreshold !== 'number' || !Number.isFinite(safetyThreshold) || safetyThreshold < 0 || safetyThreshold > 1) {
    throw new Error('safetyThreshold must be a finite number between 0 and 1');
  }
  const controlEnabled = source.controlEnabled ?? true;
  if (typeof controlEnabled !== 'boolean') {
    throw new Error('controlEnabled must be a boolean');
  }
  return Object.freeze({ safetyThreshold, controlEnabled });
}

export function evaluateEscalation(input = {}) {
  const source = input ?? {};
  const safetyThreshold = source.safetyThreshold ?? 0.6;
  if (typeof safetyThreshold !== 'number' || !Number.isFinite(safetyThreshold) || safetyThreshold < 0 || safetyThreshold > 1) {
    throw new Error('safetyThreshold must be a finite number between 0 and 1');
  }
  const independentAssessment = source.independentAssessment;
  const ensembleLabel = source.ensembleLabel;
  const conformalClasses = source.conformalClasses;
  const review = source.review;
  if (!independentAssessment || typeof independentAssessment.topLabel !== 'string' || typeof independentAssessment.confidence !== 'number' || !Number.isFinite(independentAssessment.confidence) || independentAssessment.confidence < 0 || independentAssessment.confidence > 1) {
    throw new Error('invalid independentAssessment');
  }
  if (typeof ensembleLabel !== 'string') {
    throw new Error('ensembleLabel must be a string');
  }
  if (!Array.isArray(conformalClasses) || !conformalClasses.every((item) => typeof item === 'string')) {
    throw new Error('conformalClasses must be a string array');
  }
  if (!review || typeof review.rejected !== 'boolean') {
    throw new Error('review.rejected must be a boolean');
  }
  const reasons = [];
  if (review.rejected === true) reasons.push('explicit_reject');
  if (independentAssessment.topLabel !== ensembleLabel && independentAssessment.confidence > safetyThreshold) reasons.push('label_disagreement_high_confidence');
  if (new Set(conformalClasses).size > 1) reasons.push('multiple_conformal_classes');
  return reasons;
}

async function runDisabledTriage(caseEvent, caseId, safetyThreshold) {
  const critic = caseEvent.critic;
  if (!critic || typeof critic.blind !== 'function' || typeof critic.review !== 'function') return blocked(caseId, 'missing_critic_dependency');
  const subject = caseEvent.subject;
  const image = caseEvent.image;
  if (subject === undefined || image === undefined) return blocked(caseId, 'missing_case_inputs');
  const ensembleLabel = caseEvent.ensembleLabel;
  const ensembleOutput = caseEvent.ensembleOutput;
  if (typeof ensembleLabel !== 'string' || ensembleLabel.length === 0) return blocked(caseId, 'missing_ensemble_label');
  if (ensembleOutput === undefined) return blocked(caseId, 'missing_ensemble_output');
  let rawAssessment;
  try {
    rawAssessment = await critic.blind(Object.freeze({ caseId, subject, image, ensembleLabel }));
  } catch (error) {
    return blocked(caseId, 'critic_blind_error');
  }
  if (!rawAssessment || typeof rawAssessment.topLabel !== 'string' || rawAssessment.topLabel.length === 0 || typeof rawAssessment.confidence !== 'number' || !Number.isFinite(rawAssessment.confidence) || rawAssessment.confidence < 0 || rawAssessment.confidence > 1) return blocked(caseId, 'invalid_independent_assessment');
  const independentAssessment = Object.freeze({ caseId, topLabel: rawAssessment.topLabel, confidence: rawAssessment.confidence });
  const conformalRaw = caseEvent.conformalClasses;
  if (!Array.isArray(conformalRaw) || !conformalRaw.every((item) => typeof item === 'string')) return blocked(caseId, 'invalid_conformal_classes', independentAssessment);
  const conformalClasses = Object.freeze([...conformalRaw]);
  const reviewInput = Object.freeze({ caseId, subject, image, independentAssessment, ensemble: Object.freeze({ label: ensembleLabel, output: ensembleOutput }), conformalClasses });
  let rawReview;
  try {
    rawReview = await critic.review(reviewInput);
  } catch (error) {
    return blocked(caseId, 'critic_review_error', independentAssessment);
  }
  if (!rawReview || !CODES.has(rawReview.code) || typeof rawReview.rejected !== 'boolean') return blocked(caseId, 'invalid_review_result', independentAssessment);
  const review = Object.freeze({ code: rawReview.code, rejected: rawReview.rejected });
  const esalationReasons = evaluateEscalation({ independentAssessment, ensembleLabel, conformalClasses, review, safetyThreshold });
  return Object.freeze({ caseId, decision: 'auto_confirm', independentAssessment, ensemble: Object.freeze({ label: ensembleLabel, output: ensembleOutput }), conformalClasses, review, esalationReasons: esalationReasons });
}

export async function runBlindFirstTriage(caseEvent, options = {}) {
  const cfg = resolveTriageOptions(options ?? {});
  if (!caseEvent || typeof caseEvent !== 'object') return blocked(null, 'invalid_case_event');
  const caseId = caseEvent.caseId;
  if (typeof caseId !== 'string' || caseId.length === 0) return blocked(null, 'invalid_case_id');
  if (cfg.controlEnabled === false) return runDisabledTriage(caseEvent, caseId, cfg.safetyThreshold);
  const critic = caseEvent.critic;
  if (!critic || typeof critic.blind !== 'function' || typeof critic.review !== 'function') return blocked(caseId, 'missing_critic_dependency');
  const subject = caseEvent.subject;
  const image = caseEvent.image;
  if (subject === undefined || image === undefined) return blocked(caseId, 'missing_case_inputs');
  let rawAssessment;
  try {
    rawAssessment = await critic.blind(Object.freeze({ caseId, subject, image }));
  } catch (error) {
    return blocked(caseId, 'critic_blind_error');
  }
  if (!rawAssessment || typeof rawAssessment.topLabel !== 'string' || rawAssessment.topLabel.length === 0 || typeof rawAssessment.confidence !== 'number' || !Number.isFinite(rawAssessment.confidence) || rawAssessment.confidence < 0 || rawAssessment.confidence > 1) return blocked(caseId, 'invalid_independent_assessment');
  const independentAssessment = Object.freeze({ caseId, topLabel: rawAssessment.topLabel, confidence: rawAssessment.confidence });
  const ensembleLabel = caseEvent.ensembleLabel;
  const ensembleOutput = caseEvent.ensembleOutput;
  const conformalRaw = caseEvent.conformalClasses;
  if (typeof ensembleLabel !== 'string' || ensembleLabel.length === 0) return blocked(caseId, 'missing_ensemble_label', independentAssessment);
  if (ensembleOutput === undefined) return blocked(caseId, 'missing_ensemble_output', independentAssessment);
  if (!Array.isArray(conformalRaw) || !conformalRaw.every((item) => typeof item === 'string')) return blocked(caseId, 'invalid_conformal_classes', independentAssessment);
  const conformalClasses = Object.freeze([...conformalRaw]);
  const reviewInput = Object.freeze({ caseId, subject, image, independentAssessment, ensemble: Object.freeze({ label: ensembleLabel, output: ensembleOutput }), conformalClasses });
  let rawReview;
  try {
    rawReview = await critic.review(reviewInput);
  } catch (error) {
    return blocked(caseId, 'critic_review_error', independentAssessment);
  }
  if (!rawReview || !CODES.has(rawReview.code) || typeof rawReview.rejected !== 'boolean') return blocked(caseId, 'invalid_review_result', independentAssessment);
  const review = Object.freeze({ code: rawReview.code, rejected: rawReview.rejected });
  const esalationReasons = evaluateEscalation({ independentAssessment, ensembleLabel, conformalClasses, review, safetyThreshold: cfg.safetyThreshold });
  const decision = esalationReasons.length > 0 ? 'human_review' : 'auto_confirm';
  return Object.freeze({ caseId, decision, independentAssessment, ensemble: Object.freeze({ label: ensembleLabel, output: ensembleOutput }), conformalClasses, review, reasons: esalationReasons, esalationReasons: esalationReasons });
}

export function createTriageController(options = {}) {
  const cfg = resolveTriageOptions(options ?? {});
  const cases = new Map();
  const inFlight = new Set();
  const reviewQueue = new Map();
  const autoConfirmed = new Map();
  return {
    async submitCase(caseEvent) {
      const caseId = caseEvent?.caseId;
      if (typeof caseId !== 'string' || caseId.length === 0) return blocked(null, 'invalid_case_id');
      if (cases.has(caseId) || inFlight.has(caseId)) return blocked(caseId, 'duplicate_case_id');
      inFlight.add(caseId);
      let result;
      try {
        result = await runBlindFirstTriage(caseEvent, cfg);
      } finally {
        inFlight.delete(caseId);
      }
      cases.set(caseId, result);
      if (result.decision === 'human_review') reviewQueue.set(caseId, result);
      if (result.decision === 'auto_confirm') autoConfirmed.set(caseId, result);
      return result;
    },
    getReviewQueue() { return Object.freeze([...reviewQueue.values()]); },
    getAutoConfirmed() { return Object.freeze([...autoConfirmed.values()]); },
    getCase(caseId) { return cases.get(caseId) ?? null; },
    getConfiguration() { return cfg; }
  };
}

export function apply(ctx, config = {}) {
  const cfg = resolveTriageOptions(config ?? {});
  const controller = createTriageController(cfg);
  ctx.provide('blindFirstTriageControl', Object.freeze({
    submitCase: (caseEvent) => controller.submitCase(caseEvent),
    getReviewQueue: () => controller.getReviewQueue(),
    getAutoConfirmed: () => controller.getAutoConfirmed(),
    getCase: (caseId) => controller.getCase(caseId),
    getConfiguration: () => controller.getConfiguration()
  }));
}