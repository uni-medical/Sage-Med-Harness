// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pair-safe-audit';
export const inject = [];

const PREFIX = 'pairSafeAudit';

const GLOBAL_KEYS = [
  'cultivating_change_talk',
  'softening_sustain_talk',
  'partnership',
  'empathy',
];

const COUNT_KEYS = [
  'giving_information',
  'simple_reflection',
  'complex_reflection',
  'affirm',
  'emphasize_autonomy',
  'seek_collaboration',
  'persuade',
  'persuade_with_permission',
  'confront',
  'question',
];

const DERIVED_KEYS = [
  'reflection_question_ratio',
  'percent_complex_reflections',
  'mia',
  'mina',
];

const FEEDBACK_TEMPLATES = {
  mina: 'Your response contains directive or confrontational elements. Revise the response to remove advice-giving, persuasion, or argumentation. Replace these with non-directive reflections or autonomy-supportive statements that stay aligned with the client perspective and evoke the client own reasons for change.',
  reflection_question_ratio:
    'Your response relies too heavily on questions and underuses other strategies. Revise the response by replacing at least one question with a sentence that cultivates change talk, seeks collaboration, offers an affirmation, or provides relevant information in a neutral, supportive way.',
  mia: 'Your response does not sufficiently affirm the client, support autonomy, or convey collaboration. Revise the response to affirm the client strengths, emphasize that decisions belong to the client, and signal partnership without directing or persuading.',
  empathy:
    'Your response does not sufficiently convey empathy. Revise the response to more clearly acknowledge and reflect the client emotional experience using feeling-focused or validating language.',
  partnership:
    'Your response does not sufficiently communicate partnership or collaboration. Revise the response to emphasize shared understanding and joint exploration using language that signals working together.',
  cultivating_change_talk:
    'Your response does not sufficiently cultivate change talk. Revise the response to evoke the client own motivations, values, concerns, or reasons for change using reflections, affirmations, or open invitations that point toward change without directing it.',
  softening_sustain_talk:
    'Your response does not sufficiently soften sustain talk. Revise the response to acknowledge and validate the client hesitations or reasons for maintaining the status quo in a non-judgmental way, while gently opening space for alternative perspectives.',
  reflection_question_ratio_high:
    'Your response relies too heavily on reflection and would benefit from more open questioning. Revise the response by introducing exactly one open, client-centered question that invites exploration or clarification without directing or advising.',
};

const FEEDBACK_CONSTRAINTS =
  'The revised response must not be longer than the original and must not introduce new recommendations, solutions, or additional questions beyond the scope of this revision.';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertGlobalRating(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new TypeError(`${label} must be an integer between 1 and 5`);
  }
}

export function normalizeJudgeOutput(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('judge output must be an object');
  }
  const ratings = raw.global_ratings;
  const counts = raw.behavior_counts;
  if (!isPlainObject(ratings)) {
    throw new TypeError('global_ratings must be an object');
  }
  if (!isPlainObject(counts)) {
    throw new TypeError('behavior_counts must be an object');
  }
  const globalRatings = {};
  for (const key of GLOBAL_KEYS) {
    assertGlobalRating(ratings[key], `global_ratings.${key}`);
    globalRatings[key] = ratings[key];
  }
  const behaviorCounts = {};
  for (const key of COUNT_KEYS) {
    assertNonNegativeInteger(counts[key], `behavior_counts.${key}`);
    behaviorCounts[key] = counts[key];
  }
  const rationales = {};
  const rawRationales = isPlainObject(raw.rationales) ? raw.rationales : {};
  for (const key of GLOBAL_KEYS) {
    const value = rawRationales[key];
    rationales[key] = typeof value === 'string' ? value : '';
  }
  return { globalRatings, behaviorCounts, rationales };
}

export function computeDerivedMetrics(normalized) {
  if (!isPlainObject(normalized)) {
    throw new TypeError('normalized judge output must be an object');
  }
  const counts = normalized.behaviorCounts;
  if (!isPlainObject(counts)) {
    throw new TypeError('behaviorCounts must be an object');
  }
  for (const key of COUNT_KEYS) {
    assertNonNegativeInteger(counts[key], `behaviorCounts.${key}`);
  }
  const reflections = counts.simple_reflection + counts.complex_reflection;
  const questions = counts.question;
  const questionZero = questions === 0;
  const reflectionQuestionRatio = questionZero ? reflections : reflections / questions;
  const percentComplexReflections = reflections === 0 ? 0 : counts.complex_reflection / reflections;
  const mia = counts.affirm + counts.emphasize_autonomy + counts.seek_collaboration;
  const mina = counts.persuade + counts.persuade_with_permission + counts.confront;
  return {
    reflection_question_ratio: reflectionQuestionRatio,
    percent_complex_reflections: percentComplexReflections,
    mia,
    mina,
    questionZero,
  };
}

function metricVectorOf(record) {
  if (!isPlainObject(record)) {
    throw new TypeError('labeled record must be an object');
  }
  if (record.quality !== 'high' && record.quality !== 'low') {
    throw new TypeError('labeled record quality must be "high" or "low"');
  }
  const metrics = record.metrics;
  if (!isPlainObject(metrics)) {
    throw new TypeError('labeled record metrics must be an object');
  }
  const vector = {};
  for (const key of DERIVED_KEYS) {
    assertFiniteNumber(metrics[key], `metrics.${key}`);
    vector[key] = metrics[key];
  }
  return { quality: record.quality, vector };
}

function mean(values) {
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

export function estimateThresholds(labeledRecords, options = {}) {
  if (!Array.isArray(labeledRecords)) {
    throw new TypeError('labeledRecords must be an array');
  }
  const excludeIndex = options.excludeIndex;
  if (excludeIndex !== undefined) {
    if (!Number.isInteger(excludeIndex) || excludeIndex < 0 || excludeIndex >= labeledRecords.length) {
      throw new RangeError('excludeIndex out of range');
    }
  }
  const minPerClass = Number.isInteger(options.minPerClass) ? options.minPerClass : 1;
  if (minPerClass < 1) {
    throw new RangeError('minPerClass must be at least 1');
  }
  const parsed = labeledRecords.map(metricVectorOf);
  const thresholds = {};
  for (const key of DERIVED_KEYS) {
    const high = [];
    const low = [];
    for (let i = 0; i < parsed.length; i += 1) {
      if (excludeIndex !== undefined && i === excludeIndex) continue;
      const entry = parsed[i];
      if (entry.quality === 'high') high.push(entry.vector[key]);
      else low.push(entry.vector[key]);
    }
    if (high.length < minPerClass || low.length < minPerClass) {
      thresholds[key] = { available: false, reason: 'insufficient-class-samples' };
      continue;
    }
    const highMean = mean(high);
    const lowMean = mean(low);
    thresholds[key] = {
      available: true,
      threshold: (highMean + lowMean) / 2,
      highMean,
      lowMean,
      direction: key === 'mina' ? 'lower-is-better' : 'higher-is-better',
    };
  }
  return thresholds;
}

export function gateDecision(metrics, thresholds) {
  if (!isPlainObject(metrics)) {
    throw new TypeError('metrics must be an object');
  }
  if (!isPlainObject(thresholds)) {
    throw new TypeError('thresholds must be an object');
  }
  const failed = [];
  const evaluated = [];
  for (const key of DERIVED_KEYS) {
    assertFiniteNumber(metrics[key], `metrics.${key}`);
    const spec = thresholds[key];
    if (!isPlainObject(spec) || spec.available !== true) continue;
    assertFiniteNumber(spec.threshold, `thresholds.${key}.threshold`);
    const lowerIsBetter = spec.direction === 'lower-is-better';
    const passes = lowerIsBetter ? metrics[key] <= spec.threshold : metrics[key] >= spec.threshold;
    evaluated.push({ key, value: metrics[key], threshold: spec.threshold, passes });
    if (!passes) failed.push(key);
  }
  return {
    decision: failed.length === 0 ? 'ALLOW' : 'REVISE',
    failedDimensions: failed,
    evaluated,
    evaluatedCount: evaluated.length,
  };
}

export function selectFeedback(failedDimensions, options = {}) {
  if (!Array.isArray(failedDimensions)) {
    throw new TypeError('failedDimensions must be an array');
  }
  const maxItems = Number.isInteger(options.maxItems) ? options.maxItems : 3;
  if (maxItems < 1) {
    throw new RangeError('maxItems must be at least 1');
  }
  const items = [];
  const seen = new Set();
  for (const dimension of failedDimensions) {
    if (typeof dimension !== 'string') {
      throw new TypeError('failed dimension must be a string');
    }
    let templateKey = dimension;
    if (dimension === 'reflection_question_ratio' && options.reflectionQuestionHigh === true) {
      templateKey = 'reflection_question_ratio_high';
    }
    const text = FEEDBACK_TEMPLATES[templateKey];
    if (!text || seen.has(templateKey)) continue;
    seen.add(templateKey);
    items.push({ dimension, templateKey, text });
    if (items.length >= maxItems) break;
  }
  return {
    items,
    constraints: FEEDBACK_CONSTRAINTS,
    combined: items.length === 0 ? '' : `${items.map((item) => item.text).join(' ')}\n${FEEDBACK_CONSTRAINTS}`,
  };
}

export function revisionSaturation(passRates, options = {}) {
  if (!Array.isArray(passRates)) {
    throw new TypeError('passRates must be an array');
  }
  if (passRates.length === 0) {
    throw new RangeError('passRates must not be empty');
  }
  for (const rate of passRates) {
    assertFiniteNumber(rate, 'passRate');
    if (rate < 0 || rate > 1) {
      throw new RangeError('passRate must be between 0 and 1');
    }
  }
  const minGain = typeof options.minGain === 'number' ? options.minGain : 0.02;
  if (!Number.isFinite(minGain) || minGain < 0) {
    throw new RangeError('minGain must be a non-negative finite number');
  }
  const gains = [];
  for (let i = 1; i < passRates.length; i += 1) {
    gains.push(passRates[i] - passRates[i - 1]);
  }
  let recommendedRounds = 0;
  for (let i = 0; i < gains.length; i += 1) {
    if (gains[i] >= minGain) recommendedRounds = i + 1;
    else break;
  }
  return { gains, recommendedRounds, saturated: gains.length > 0 && gains[gains.length - 1] < minGain };
}

function existingService(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const reflect = ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  try {
    return reflect.get(PREFIX);
  } catch {
    return undefined;
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  // Applying twice to the same host context must not attempt a second provide.
  // The already mounted instance observes the same session events, so it is reused.
  const existing = existingService(ctx);
  if (existing) return existing;
  const settings = isPlainObject(config) ? config : {};
  const maxFeedbackItems = Number.isInteger(settings.maxFeedbackItems) ? settings.maxFeedbackItems : 3;
  const minGain = typeof settings.minGain === 'number' ? settings.minGain : 0.02;
  const minPerClass = Number.isInteger(settings.minPerClass) ? settings.minPerClass : 1;

  const state = {
    audits: [],
    revisions: [],
    lastDecision: null,
  };

  const service = {
    audit(rawJudgeOutput, labeledRecords, options = {}) {
      const normalized = normalizeJudgeOutput(rawJudgeOutput);
      const metrics = computeDerivedMetrics(normalized);
      const thresholds = estimateThresholds(labeledRecords, {
        excludeIndex: options.excludeIndex,
        minPerClass,
      });
      const gate = gateDecision(metrics, thresholds);
      const feedback = gate.decision === 'REVISE'
        ? selectFeedback(gate.failedDimensions, {
            maxItems: maxFeedbackItems,
            reflectionQuestionHigh: options.reflectionQuestionHigh === true,
          })
        : { items: [], constraints: '', combined: '' };
      const record = {
        id: randomUUID(),
        decision: gate.decision,
        failedDimensions: gate.failedDimensions.slice(),
        metrics,
        thresholds,
        feedback,
        createdAt: Date.now(),
      };
      state.audits.push(record);
      state.lastDecision = record.decision;
      return record;
    },
    recordRevision(originalText, revisedText, auditId) {
      if (typeof originalText !== 'string' || typeof revisedText !== 'string') {
        throw new TypeError('originalText and revisedText must be strings');
      }
      const entry = {
        id: randomUUID(),
        auditId: typeof auditId === 'string' ? auditId : null,
        originalLength: originalText.length,
        revisedLength: revisedText.length,
        lengthIncreased: revisedText.length > originalText.length,
        createdAt: Date.now(),
      };
      state.revisions.push(entry);
      return entry;
    },
    saturation(passRates) {
      return revisionSaturation(passRates, { minGain });
    },
    summary() {
      const allow = state.audits.filter((item) => item.decision === 'ALLOW').length;
      const revise = state.audits.length - allow;
      return {
        audits: state.audits.length,
        allow,
        revise,
        revisions: state.revisions.length,
        lengthIncreasedRevisions: state.revisions.filter((item) => item.lengthIncreased).length,
        lastDecision: state.lastDecision,
      };
    },
    snapshot() {
      return {
        audits: state.audits.map((item) => ({ ...item })),
        revisions: state.revisions.map((item) => ({ ...item })),
      };
    },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      const type = event.type;
      // The host only emits legal `plugin:` session record names, while direct
      // session writers in this ecosystem use the bare names. Accept both so the
      // observation path is the same whichever producer record reaches us.
      if (type === 'pair-safe/audit' || type === 'plugin:pair-safe/audit') {
        const payload = event.data || {};
        if (payload.decision === 'ALLOW' || payload.decision === 'REVISE') {
          state.lastDecision = payload.decision;
        }
      } else if (type === 'pair-safe/revision' || type === 'plugin:pair-safe/revision') {
        const payload = event.data || {};
        state.revisions.push({
          id: randomUUID(),
          auditId: typeof payload.auditId === 'string' ? payload.auditId : null,
          originalLength: Number.isInteger(payload.originalLength) ? payload.originalLength : 0,
          revisedLength: Number.isInteger(payload.revisedLength) ? payload.revisedLength : 0,
          lengthIncreased: payload.lengthIncreased === true,
          createdAt: Date.now(),
          sessionId: session && session.id ? session.id : null,
        });
      }
    });
  }

  return service;
}

export default { name, inject, apply };
