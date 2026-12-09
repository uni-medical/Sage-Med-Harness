// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'epilepsyFeedback';
const SERVICE_NAME = `${PREFIX}Service`;
const SECTION_NAME = `${PREFIX}Context`;

const DEFAULT_CONFIG = {
  fineTuneIntervalMs: 3 * 60 * 60 * 1000,
  trainRatio: 0.85,
  distillationWeight: 0.5,
  unfrozenLayerCount: 2,
  aurocUpperSkip: 0.98,
  aurocLowerSkip: 0.5,
  activeLearningSegmentCount: 10,
  activeLearningSegmentMs: 90 * 1000,
  maxRecordedEvents: 5000,
};

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG };
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULT_CONFIG)) {
      if (raw[key] !== undefined) cfg[key] = raw[key];
    }
  }
  if (!isFiniteNumber(cfg.fineTuneIntervalMs) || cfg.fineTuneIntervalMs <= 0) {
    throw new TypeError('fineTuneIntervalMs must be a positive finite number');
  }
  if (!isFiniteNumber(cfg.trainRatio) || cfg.trainRatio <= 0 || cfg.trainRatio >= 1) {
    throw new TypeError('trainRatio must be a finite number in (0,1)');
  }
  if (!isFiniteNumber(cfg.distillationWeight) || cfg.distillationWeight < 0) {
    throw new TypeError('distillationWeight must be a non-negative finite number');
  }
  if (!Number.isInteger(cfg.unfrozenLayerCount) || cfg.unfrozenLayerCount < 0) {
    throw new TypeError('unfrozenLayerCount must be a non-negative integer');
  }
  if (!isFiniteNumber(cfg.aurocUpperSkip) || !isFiniteNumber(cfg.aurocLowerSkip)) {
    throw new TypeError('auroc skip thresholds must be finite numbers');
  }
  if (cfg.aurocLowerSkip >= cfg.aurocUpperSkip) {
    throw new TypeError('aurocLowerSkip must be less than aurocUpperSkip');
  }
  if (!Number.isInteger(cfg.activeLearningSegmentCount) || cfg.activeLearningSegmentCount <= 0) {
    throw new TypeError('activeLearningSegmentCount must be a positive integer');
  }
  if (!isFiniteNumber(cfg.activeLearningSegmentMs) || cfg.activeLearningSegmentMs <= 0) {
    throw new TypeError('activeLearningSegmentMs must be a positive finite number');
  }
  if (!Number.isInteger(cfg.maxRecordedEvents) || cfg.maxRecordedEvents <= 0) {
    throw new TypeError('maxRecordedEvents must be a positive integer');
  }
  return cfg;
}

/**
 * Convert a user annotation into a weak label.
 * yes -> 1, no -> 0, uncertain -> NaN (excluded).
 * Unknown values are rejected.
 */
export function annotationToLabel(annotation) {
  if (typeof annotation !== 'string') {
    throw new TypeError('annotation must be a string');
  }
  const normalized = annotation.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'true' || normalized === '1') return 1;
  if (normalized === 'no' || normalized === 'false' || normalized === '0') return 0;
  if (normalized === 'uncertain' || normalized === 'unknown' || normalized === 'nan') return Number.NaN;
  throw new RangeError(`unsupported annotation: ${annotation}`);
}

/**
 * Build weak labels for a list of alert annotations.
 * Each item: { alertId, annotation, timestampMs }
 * Returns { labels: [{alertId, label, timestampMs}], excluded: [alertId...] }
 */
export function buildWeakLabels(items) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  const labels = [];
  const excluded = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') throw new TypeError('each item must be an object');
    if (typeof item.alertId !== 'string' || item.alertId.length === 0) {
      throw new TypeError('alertId must be a non-empty string');
    }
    if (!isFiniteNumber(item.timestampMs)) {
      throw new TypeError('timestampMs must be a finite number');
    }
    const label = annotationToLabel(item.annotation);
    if (Number.isNaN(label)) {
      excluded.push(item.alertId);
    } else {
      labels.push({ alertId: item.alertId, label, timestampMs: item.timestampMs });
    }
  }
  return { labels, excluded };
}

/**
 * Stratified temporal split: first trainRatio of positives and negatives go to train.
 * samples: [{ id, label: 0|1, timestampMs }]
 */
export function stratifiedTemporalSplit(samples, trainRatio) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  if (!isFiniteNumber(trainRatio) || trainRatio <= 0 || trainRatio >= 1) {
    throw new TypeError('trainRatio must be in (0,1)');
  }
  const positives = [];
  const negatives = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') throw new TypeError('each sample must be an object');
    if (sample.label !== 0 && sample.label !== 1) {
      throw new TypeError('sample.label must be 0 or 1');
    }
    if (!isFiniteNumber(sample.timestampMs)) {
      throw new TypeError('sample.timestampMs must be a finite number');
    }
    (sample.label === 1 ? positives : negatives).push(sample);
  }
  const byTime = (a, b) => a.timestampMs - b.timestampMs;
  positives.sort(byTime);
  negatives.sort(byTime);
  const splitGroup = (group) => {
    const cut = Math.floor(group.length * trainRatio);
    return { train: group.slice(0, cut), validation: group.slice(cut) };
  };
  const pos = splitGroup(positives);
  const neg = splitGroup(negatives);
  return {
    train: [...pos.train, ...neg.train].sort(byTime),
    validation: [...pos.validation, ...neg.validation].sort(byTime),
  };
}

/**
 * Decide whether a fine-tune round should run.
 * Returns { run: boolean, reason: string }
 */
export function shouldFineTune({ nowMs, lastFineTuneMs, validLabelCount, validationAuroc }, config = DEFAULT_CONFIG) {
  const cfg = normalizeConfig(config);
  if (!isFiniteNumber(nowMs)) throw new TypeError('nowMs must be a finite number');
  if (lastFineTuneMs !== null && !isFiniteNumber(lastFineTuneMs)) {
    throw new TypeError('lastFineTuneMs must be a finite number or null');
  }
  if (!Number.isInteger(validLabelCount) || validLabelCount < 0) {
    throw new TypeError('validLabelCount must be a non-negative integer');
  }
  if (validationAuroc !== null && !isFiniteNumber(validationAuroc)) {
    throw new TypeError('validationAuroc must be a finite number or null');
  }
  if (validLabelCount === 0) return { run: false, reason: 'no-valid-labels' };
  if (lastFineTuneMs !== null && nowMs - lastFineTuneMs < cfg.fineTuneIntervalMs) {
    return { run: false, reason: 'interval-not-elapsed' };
  }
  if (validationAuroc !== null) {
    if (validationAuroc > cfg.aurocUpperSkip) return { run: false, reason: 'auroc-too-high' };
    if (validationAuroc < cfg.aurocLowerSkip) return { run: false, reason: 'auroc-too-low' };
  }
  return { run: true, reason: 'eligible' };
}

/**
 * Compute distillation loss weight applied to KL divergence between original and fine-tuned predictions.
 * Returns the effective weight given the configured base weight and number of trainable layers.
 */
export function distillationLossWeight(baseWeight, unfrozenLayerCount) {
  if (!isFiniteNumber(baseWeight) || baseWeight < 0) {
    throw new TypeError('baseWeight must be a non-negative finite number');
  }
  if (!Number.isInteger(unfrozenLayerCount) || unfrozenLayerCount < 0) {
    throw new TypeError('unfrozenLayerCount must be a non-negative integer');
  }
  if (unfrozenLayerCount === 0) return 0;
  return baseWeight;
}

/**
 * Select least-confidence segments for active learning.
 * predictions: [{ segmentId, startMs, endMs, confidence }] where confidence in [0,1]
 * Returns up to count segments sorted by ascending confidence.
 */
export function selectLeastConfidentSegments(predictions, count, segmentMs) {
  if (!Array.isArray(predictions)) throw new TypeError('predictions must be an array');
  if (!Number.isInteger(count) || count <= 0) throw new TypeError('count must be a positive integer');
  if (!isFiniteNumber(segmentMs) || segmentMs <= 0) throw new TypeError('segmentMs must be a positive finite number');
  const valid = [];
  for (const p of predictions) {
    if (!p || typeof p !== 'object') throw new TypeError('each prediction must be an object');
    if (typeof p.segmentId !== 'string' || p.segmentId.length === 0) {
      throw new TypeError('segmentId must be a non-empty string');
    }
    if (!isFiniteNumber(p.startMs) || !isFiniteNumber(p.endMs)) {
      throw new TypeError('startMs and endMs must be finite numbers');
    }
    if (p.endMs - p.startMs !== segmentMs) {
      throw new RangeError('segment duration must equal segmentMs');
    }
    if (!isFiniteNumber(p.confidence) || p.confidence < 0 || p.confidence > 1) {
      throw new RangeError('confidence must be in [0,1]');
    }
    valid.push(p);
  }
  valid.sort((a, b) => a.confidence - b.confidence || a.startMs - b.startMs);
  return valid.slice(0, count);
}

/**
 * Compute event-level metrics from predicted and ground-truth events.
 * events: [{ startMs, endMs }]
 * A prediction matches a truth if it overlaps with preToleranceMs before and postToleranceMs after.
 */
export function computeEventMetrics(predictions, truths, { preToleranceMs = 30000, postToleranceMs = 60000 } = {}) {
  if (!Array.isArray(predictions) || !Array.isArray(truths)) {
    throw new TypeError('predictions and truths must be arrays');
  }
  if (!isFiniteNumber(preToleranceMs) || preToleranceMs < 0) throw new TypeError('preToleranceMs must be non-negative');
  if (!isFiniteNumber(postToleranceMs) || postToleranceMs < 0) throw new TypeError('postToleranceMs must be non-negative');
  const overlaps = (pred, truth) => {
    const lo = truth.startMs - preToleranceMs;
    const hi = truth.endMs + postToleranceMs;
    return pred.startMs <= hi && pred.endMs >= lo;
  };
  let truePositives = 0;
  for (const truth of truths) {
    if (predictions.some((pred) => overlaps(pred, truth))) truePositives += 1;
  }
  const falsePositives = predictions.filter((pred) => !truths.some((truth) => overlaps(pred, truth))).length;
  const falseNegatives = truths.length - truePositives;
  const sensitivity = truths.length === 0 ? null : truePositives / truths.length;
  const precision = predictions.length === 0 ? null : truePositives / predictions.length;
  const f1 = sensitivity === null || precision === null || sensitivity + precision === 0
    ? 0
    : (2 * sensitivity * precision) / (sensitivity + precision);
  return { truePositives, falsePositives, falseNegatives, sensitivity, precision, f1 };
}

/**
 * Compute false alarms per hour given false positive count and observation duration.
 */
export function falseAlarmsPerHour(falsePositives, durationMs) {
  if (!Number.isInteger(falsePositives) || falsePositives < 0) {
    throw new TypeError('falsePositives must be a non-negative integer');
  }
  if (!isFiniteNumber(durationMs) || durationMs <= 0) {
    throw new TypeError('durationMs must be a positive finite number');
  }
  return falsePositives / (durationMs / 3600000);
}

/**
 * Compute AUROC from scored samples.
 * samples: [{ score: number, label: 0|1 }]
 */
export function computeAuroc(samples) {
  if (!Array.isArray(samples)) throw new TypeError('samples must be an array');
  const positives = [];
  const negatives = [];
  for (const s of samples) {
    if (!s || typeof s !== 'object') throw new TypeError('each sample must be an object');
    if (!isFiniteNumber(s.score)) throw new TypeError('score must be a finite number');
    if (s.label !== 0 && s.label !== 1) throw new TypeError('label must be 0 or 1');
    (s.label === 1 ? positives : negatives).push(s.score);
  }
  if (positives.length === 0 || negatives.length === 0) return null;
  let concordant = 0;
  let ties = 0;
  for (const p of positives) {
    for (const n of negatives) {
      if (p > n) concordant += 1;
      else if (p === n) ties += 1;
    }
  }
  return (concordant + 0.5 * ties) / (positives.length * negatives.length);
}

function eventData(event) {
  return event.data && typeof event.data === 'object' ? event.data : {};
}

/** Token usage of one session event; DSH reports it on `assistant/message` (`data.usage`). */
function usageOf(event) {
  const raw = eventData(event).usage;
  if (!raw || typeof raw !== 'object') return null;
  const input = isFiniteNumber(raw.inputTokens) ? raw.inputTokens : (isFiniteNumber(raw.input) ? raw.input : null);
  const output = isFiniteNumber(raw.outputTokens) ? raw.outputTokens : (isFiniteNumber(raw.output) ? raw.output : null);
  if (input === null && output === null) return null;
  const turn = eventData(event).turn;
  return {
    source: event.type,
    turn: Number.isInteger(turn) ? turn : null,
    input: input === null ? 0 : input,
    output: output === null ? 0 : output,
  };
}

/**
 * Extract token accounting from a real session event.
 * `assistant/message` is authoritative (DSH carries the step's usage there);
 * `turn/end` usage is accepted only as a fallback for adapters that report it there.
 */
export function extractUsage(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type !== 'assistant/message' && event.type !== 'turn/end') return null;
  return usageOf(event);
}

/**
 * Classify a session event that indicates a failed interaction.
 * Uses the real DSH failure carriers: `turn/end` reason kinds other than
 * `completed`, and `tool/result` messages flagged `isError` (or carrying `error`).
 * Returns a failure key or null.
 */
export function classifyFailure(event) {
  if (!event || typeof event !== 'object') return null;
  const data = eventData(event);
  if (event.type === 'turn/end') {
    const reason = data.reason && typeof data.reason === 'object' ? data.reason : null;
    const kind = reason && typeof reason.kind === 'string' ? reason.kind : 'unknown';
    return kind === 'completed' ? null : `turn:${kind}`;
  }
  if (event.type === 'tool/result') {
    if (data.error && typeof data.error === 'object') return 'tool:error';
    const message = data.message && typeof data.message === 'object' ? data.message : null;
    if (message && message.isError === true) return 'tool:error';
  }
  return null;
}

function createService(config) {
  const cfg = normalizeConfig(config);
  const state = {
    instanceId: randomUUID(),
    events: [],
    labels: [],
    excluded: [],
    fineTuneRounds: [],
    activeLearningRounds: [],
    lastFineTuneMs: null,
    tokenTotals: { input: 0, output: 0 },
    failureCounts: {},
    usageTurns: new Set(),
  };

  function recordEvent(event) {
    if (!event || typeof event !== 'object') return;
    const type = typeof event.type === 'string' ? event.type : 'unknown';
    const data = eventData(event);
    state.events.push({
      type,
      at: Date.now(),
      ...(Number.isInteger(data.turn) ? { turn: data.turn } : {}),
      ...(Number.isInteger(data.step) ? { step: data.step } : {}),
    });
    if (state.events.length > cfg.maxRecordedEvents) {
      state.events.splice(0, state.events.length - cfg.maxRecordedEvents);
    }

    const usage = extractUsage(event);
    if (usage) {
      const turnKey = usage.turn === null ? 'unkeyed' : `turn:${usage.turn}`;
      const alreadyCounted = usage.source === 'assistant/message' ? false : state.usageTurns.has(turnKey);
      if (!alreadyCounted) {
        state.tokenTotals.input += usage.input;
        state.tokenTotals.output += usage.output;
        if (usage.source === 'assistant/message') state.usageTurns.add(turnKey);
      }
    }

    const failure = classifyFailure(event);
    if (failure) {
      state.failureCounts[failure] = (state.failureCounts[failure] || 0) + 1;
    }
  }

  return {
    name: SERVICE_NAME,
    recordAnnotation(alertId, annotation, timestampMs) {
      const { labels, excluded } = buildWeakLabels([{ alertId, annotation, timestampMs }]);
      state.labels.push(...labels);
      state.excluded.push(...excluded);
      return { labels, excluded };
    },
    recordAnnotations(items) {
      const result = buildWeakLabels(items);
      state.labels.push(...result.labels);
      state.excluded.push(...result.excluded);
      return result;
    },
    evaluateFineTuneRound({ nowMs, validationAuroc = null }) {
      const decision = shouldFineTune({
        nowMs,
        lastFineTuneMs: state.lastFineTuneMs,
        validLabelCount: state.labels.length,
        validationAuroc,
      }, cfg);
      if (decision.run) {
        state.lastFineTuneMs = nowMs;
        state.fineTuneRounds.push({ at: nowMs, labelCount: state.labels.length, validationAuroc });
      }
      return decision;
    },
    planActiveLearning(predictions) {
      const selected = selectLeastConfidentSegments(
        predictions,
        cfg.activeLearningSegmentCount,
        cfg.activeLearningSegmentMs,
      );
      state.activeLearningRounds.push({ at: Date.now(), selectedIds: selected.map((s) => s.segmentId) });
      return selected;
    },
    snapshot() {
      return {
        instanceId: state.instanceId,
        eventCount: state.events.length,
        labelCount: state.labels.length,
        excludedCount: state.excluded.length,
        fineTuneRounds: state.fineTuneRounds.slice(),
        activeLearningRounds: state.activeLearningRounds.slice(),
        tokenTotals: { ...state.tokenTotals },
        failureCounts: { ...state.failureCounts },
        config: { ...cfg },
      };
    },
    recordEvent,
  };
}

export const name = 'epilepsy-feedback-evaluation';
export const inject = ['systemPrompt'];

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('epilepsy-feedback-evaluation requires a DSH Context with ctx.provide');
  }
  if (typeof ctx.on !== 'function') {
    throw new TypeError('epilepsy-feedback-evaluation requires a DSH Context with ctx.on');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new TypeError('epilepsy-feedback-evaluation requires ctx.systemPrompt.section');
  }
  const service = createService(config);

  ctx.provide(SERVICE_NAME, service);

  ctx.on('session/event', (_session, event) => {
    service.recordEvent(event);
  });

  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 900,
    text: () => {
      const snap = service.snapshot();
      return [
        'Feedback evaluation state:',
        `- recorded events: ${snap.eventCount}`,
        `- weak labels: ${snap.labelCount} (excluded uncertain: ${snap.excludedCount})`,
        `- fine-tune rounds: ${snap.fineTuneRounds.length}`,
        `- active-learning rounds: ${snap.activeLearningRounds.length}`,
      ].join('\n');
    },
  });

  return service;
}