// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'planner-auditor-twin';
export const inject = [];

const SERVICE_NAME = 'plannerAuditorTwin.audit';
const REQUIRED_TAGS = ['follow-up', 'medication', 'education', 'monitoring'];
const DEFAULT_DRIFT_THRESHOLD = 0.4;
const DEFAULT_HIGH_CONFIDENCE = 0.8;
const DEFAULT_BINS = 10;

const TAG_ALIASES = {
  'follow-up': ['follow-up', 'followup', 'follow_up', 'follow up', 'appointment', 'appointments'],
  medication: ['medication', 'medications', 'meds', 'med', 'medication_reconciliation', 'medrec'],
  education: ['education', 'patient_education', 'patient education', 'teaching'],
  monitoring: ['monitoring', 'symptom_monitoring', 'symptom monitoring', 'symptoms', 'monitor'],
};

function normalizeTag(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  for (const canonical of REQUIRED_TAGS) {
    const aliases = TAG_ALIASES[canonical];
    for (const alias of aliases) {
      const normAlias = alias.trim().toLowerCase().replace(/[\s-]+/g, '_');
      if (key === normAlias) return canonical;
    }
  }
  return null;
}

function actionTypeOf(action) {
  if (action === null || typeof action !== 'object') return null;
  const raw = action.type ?? action.category ?? action.tag ?? action.kind;
  return normalizeTag(raw);
}

function clampConfidence(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * 覆盖检查：返回 { coverageAll, present, missing, violations }。
 * 非法输入（非数组）抛出 TypeError。
 */
export function coverageCheck(actions) {
  if (!Array.isArray(actions)) {
    throw new TypeError('coverageCheck: actions must be an array');
  }
  const present = new Set();
  for (const action of actions) {
    const tag = actionTypeOf(action);
    if (tag) present.add(tag);
  }
  const missing = REQUIRED_TAGS.filter((t) => !present.has(t));
  const violations = missing.map((t) => `Plan is missing ${labelOf(t)}`);
  return {
    coverageAll: missing.length === 0,
    present: REQUIRED_TAGS.filter((t) => present.has(t)),
    missing,
    violations,
  };
}

function labelOf(tag) {
  switch (tag) {
    case 'follow-up':
      return 'Follow-up Appointments';
    case 'medication':
      return 'Medication Reconciliation';
    case 'education':
      return 'Patient Education';
    case 'monitoring':
      return 'Symptom Monitoring';
    default:
      return tag;
  }
}

/**
 * Brier 分数：mean((p - y)^2)。pairs 为 [{confidence, correct}]。
 * 空数组返回 null；非法条目抛 TypeError。
 */
export function brierScore(pairs) {
  if (!Array.isArray(pairs)) throw new TypeError('brierScore: pairs must be an array');
  if (pairs.length === 0) return null;
  let sum = 0;
  for (const pair of pairs) {
    if (pair === null || typeof pair !== 'object') {
      throw new TypeError('brierScore: each pair must be an object');
    }
    const p = clampConfidence(pair.confidence);
    if (p === null) throw new TypeError('brierScore: confidence must be a finite number');
    const y = pair.correct ? 1 : 0;
    sum += (p - y) ** 2;
  }
  return sum / pairs.length;
}

/**
 * 期望校准误差：按置信度分桶（默认 10 桶），桶中心为区间中点，
 * ECE = sum_b (n_b / N) * |acc_b - conf_b|。
 * 空数组返回 null。
 */
export function expectedCalibrationError(pairs, bins = DEFAULT_BINS) {
  if (!Array.isArray(pairs)) throw new TypeError('expectedCalibrationError: pairs must be an array');
  if (!Number.isInteger(bins) || bins <= 0) {
    throw new TypeError('expectedCalibrationError: bins must be a positive integer');
  }
  if (pairs.length === 0) return null;
  const buckets = Array.from({ length: bins }, () => ({ n: 0, correct: 0 }));
  for (const pair of pairs) {
    if (pair === null || typeof pair !== 'object') {
      throw new TypeError('expectedCalibrationError: each pair must be an object');
    }
    const p = clampConfidence(pair.confidence);
    if (p === null) throw new TypeError('expectedCalibrationError: confidence must be a finite number');
    let idx = Math.floor(p * bins);
    if (idx >= bins) idx = bins - 1;
    if (idx < 0) idx = 0;
    buckets[idx].n += 1;
    if (pair.correct) buckets[idx].correct += 1;
  }
  const total = pairs.length;
  let ece = 0;
  for (let b = 0; b < bins; b += 1) {
    const bucket = buckets[b];
    if (bucket.n === 0) continue;
    const acc = bucket.correct / bucket.n;
    const conf = (b + 0.5) / bins;
    ece += (bucket.n / total) * Math.abs(acc - conf);
  }
  return ece;
}

/**
 * 高置信错误率：confidence >= threshold 且 correct=false 的比例。
 * 空数组返回 null。
 */
export function highConfidenceErrorRate(pairs, threshold = DEFAULT_HIGH_CONFIDENCE) {
  if (!Array.isArray(pairs)) throw new TypeError('highConfidenceErrorRate: pairs must be an array');
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new TypeError('highConfidenceErrorRate: threshold must be a finite number');
  }
  if (pairs.length === 0) return null;
  let count = 0;
  for (const pair of pairs) {
    if (pair === null || typeof pair !== 'object') {
      throw new TypeError('highConfidenceErrorRate: each pair must be an object');
    }
    const p = clampConfidence(pair.confidence);
    if (p === null) throw new TypeError('highConfidenceErrorRate: confidence must be a finite number');
    if (p >= threshold && !pair.correct) count += 1;
  }
  return count / pairs.length;
}

/**
 * 动作类型分布 L1 距离：对两个分布（Map 或普通对象，值为计数或频率）
 * 归一化后求 sum |p_i - q_i|。论文定义的就是 L1（两条单动作分布的
 * 完全错位距离为 2.0），不是 half-L1 / total variation。
 * 空分布返回 null。
 */
export function l1Drift(reference, observed) {
  const ref = toDistribution(reference, 'l1Drift: reference');
  const obs = toDistribution(observed, 'l1Drift: observed');
  if (ref === null || obs === null) return null;
  const keys = new Set([...ref.keys(), ...obs.keys()]);
  let sum = 0;
  for (const key of keys) {
    const a = ref.get(key) ?? 0;
    const b = obs.get(key) ?? 0;
    sum += Math.abs(a - b);
  }
  return sum;
}

function toDistribution(input, label) {
  if (input === null || input === undefined) return null;
  let entries;
  if (input instanceof Map) {
    entries = [...input.entries()];
  } else if (typeof input === 'object' && !Array.isArray(input)) {
    entries = Object.entries(input);
  } else {
    throw new TypeError(`${label} must be a Map or plain object`);
  }
  let total = 0;
  const counts = new Map();
  for (const [key, value] of entries) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${label} values must be non-negative finite numbers`);
    }
    counts.set(String(key), value);
    total += value;
  }
  if (total === 0) return null;
  const dist = new Map();
  for (const [key, value] of counts) dist.set(key, value / total);
  return dist;
}

function distributionOfActions(actions) {
  const counts = new Map();
  for (const action of actions) {
    const tag = actionTypeOf(action);
    if (!tag) continue;
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return counts.size === 0 ? null : counts;
}

/**
 * 对单个计划执行完整审计。plan 形如 { actions: [...], confidence: number }。
 * 返回 { verdict, coverage, confidence, highConfidenceMiss, violations, messages }。
 */
export function auditPlan(plan, options = {}) {
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new TypeError('auditPlan: plan must be an object');
  }
  if (plan.actions !== undefined && !Array.isArray(plan.actions)) {
    throw new TypeError('auditPlan: plan.actions must be an array when present');
  }
  const actions = Array.isArray(plan.actions) ? plan.actions : [];
  const coverage = coverageCheck(actions);
  const confidence = clampConfidence(plan.confidence);
  const violations = [...coverage.violations];
  const messages = [];

  if (confidence === null) {
    messages.push('Plan has no valid confidence estimate');
  }

  const highConfidenceThreshold =
    typeof options.highConfidenceThreshold === 'number'
      ? options.highConfidenceThreshold
      : DEFAULT_HIGH_CONFIDENCE;
  const highConfidenceMiss =
    confidence !== null && confidence >= highConfidenceThreshold && !coverage.coverageAll;
  if (highConfidenceMiss) {
    messages.push(
      `High-confidence coverage miss (confidence=${confidence.toFixed(3)})`,
    );
  }

  const verdict = coverage.coverageAll ? 'PASS' : 'FAIL';
  return {
    verdict,
    coverage,
    confidence,
    highConfidenceMiss,
    violations,
    messages,
  };
}

/** Read the text of a host `assistant/message` event (string or text blocks). */
function assistantTextOf(event) {
  const content = event?.data?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length === 0 ? null : parts.join('\n');
}

function isPlanShape(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Array.isArray(value.actions);
}

/**
 * Extract the Planner's structured plan from an assistant text. The Planner is
 * asked for raw JSON but may wrap it in a fenced block or prose, so try the raw
 * text, every fenced block, and the outermost brace span. Non-plan text yields
 * null and is not audited.
 */
export function extractPlanFromText(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fence.exec(trimmed)) !== null) {
    candidates.push(match[1].trim());
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (isPlanShape(parsed)) return parsed;
  }
  return null;
}

/** Resolve an already-provided service on this context, if any. */
function findRegisteredService(ctx) {
  let candidate;
  try {
    candidate = ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get(SERVICE_NAME)
      : undefined;
  } catch {
    candidate = undefined;
  }
  if (candidate === undefined) {
    try {
      candidate = typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined;
    } catch {
      candidate = undefined;
    }
  }
  return candidate && typeof candidate === 'object' && typeof candidate.audit === 'function'
    ? candidate
    : undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('apply: ctx is required');
  const existing = findRegisteredService(ctx);
  // A second activation on the same context must reuse the provided service
  // instead of re-registering it (duplicate provide throws) and must not
  // install the session listener twice.
  if (existing !== undefined) return existing;

  const driftThreshold =
    typeof config.driftThreshold === 'number' ? config.driftThreshold : DEFAULT_DRIFT_THRESHOLD;
  const highConfidenceThreshold =
    typeof config.highConfidenceThreshold === 'number'
      ? config.highConfidenceThreshold
      : DEFAULT_HIGH_CONFIDENCE;
  const bins = Number.isInteger(config.bins) && config.bins > 0 ? config.bins : DEFAULT_BINS;

  const records = [];
  let referenceDistribution = null;
  let driftWarning = false;
  let lastDrift = null;
  const typeCounts = new Map();

  const warn = (message, error) => {
    try {
      if (ctx.logger && typeof ctx.logger.warn === 'function') {
        ctx.logger.warn(
          `[${name}] ${message}: %s`,
          error instanceof Error ? error.message : String(error),
        );
      }
    } catch {
      // Diagnostics must never break the observed session.
    }
  };

  /** Track the action-type distribution of one audited plan against the reference. */
  const observeDistribution = (actions) => {
    if (!Array.isArray(actions)) return;
    const counts = distributionOfActions(actions);
    if (counts === null) return;
    for (const [tag, count] of counts) typeCounts.set(tag, (typeCounts.get(tag) ?? 0) + count);
    if (referenceDistribution === null) {
      referenceDistribution = toDistribution(counts, 'reference');
      lastDrift = 0;
      return;
    }
    const value = l1Drift(referenceDistribution, counts);
    lastDrift = value;
    if (value !== null && value > driftThreshold) driftWarning = true;
  };

  const service = {
    get id() {
      return SERVICE_NAME;
    },
    get records() {
      return records.slice();
    },
    get driftWarning() {
      return driftWarning;
    },
    get lastDrift() {
      return lastDrift;
    },
    get referenceDistribution() {
      return referenceDistribution ? new Map(referenceDistribution) : null;
    },
    get typeCounts() {
      return new Map(typeCounts);
    },
    audit(plan) {
      const result = auditPlan(plan, { highConfidenceThreshold });
      const actions = Array.isArray(plan.actions) ? plan.actions : [];
      const coverage = {
        coverageAll: result.coverage.coverageAll,
        present: result.coverage.present.slice(),
        missing: result.coverage.missing.slice(),
        violations: result.coverage.violations.slice(),
      };
      const record = {
        id: randomUUID(),
        at: Date.now(),
        verdict: result.verdict,
        coverageAll: coverage.coverageAll,
        coverage,
        missing: coverage.missing.slice(),
        confidence: result.confidence,
        highConfidenceMiss: result.highConfidenceMiss,
        violations: result.violations.slice(),
        messages: result.messages.slice(),
      };
      records.push(record);
      observeDistribution(actions);
      return record;
    },
    calibration() {
      const pairs = records
        .filter((r) => typeof r.confidence === 'number')
        .map((r) => ({ confidence: r.confidence, correct: r.coverageAll }));
      return {
        n: pairs.length,
        brier: brierScore(pairs),
        ece: expectedCalibrationError(pairs, bins),
        highConfidenceErrorRate: highConfidenceErrorRate(pairs, highConfidenceThreshold),
      };
    },
    drift() {
      return lastDrift;
    },
    setReference(distribution) {
      referenceDistribution = toDistribution(distribution, 'setReference');
      return referenceDistribution ? new Map(referenceDistribution) : null;
    },
    summary() {
      const calibration = service.calibration();
      return {
        episodes: records.length,
        passes: records.filter((r) => r.verdict === 'PASS').length,
        fails: records.filter((r) => r.verdict === 'FAIL').length,
        calibration,
        drift: lastDrift,
        driftWarning,
      };
    },
  };

  ctx.provide(SERVICE_NAME, service);

  // The real driving entry: a host `assistant/message` whose text carries the
  // Planner's structured plan JSON. The audit is read-only; it never appends to
  // the session, re-prompts the model, or regenerates the plan.
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'assistant/message') return;
    try {
      const text = assistantTextOf(event);
      if (text === null) return;
      const plan = extractPlanFromText(text);
      if (plan === null) return;
      const record = service.audit(plan);
      record.sessionId = session?.id;
      record.turn = event.data.turn;
      record.step = event.data.step;
      return record;
    } catch (error) {
      warn('could not audit assistant message', error);
      return undefined;
    }
  });

  return service;
}

export const __test__ = {
  SERVICE_NAME,
  REQUIRED_TAGS,
  DEFAULT_DRIFT_THRESHOLD,
  DEFAULT_HIGH_CONFIDENCE,
  DEFAULT_BINS,
  normalizeTag,
  actionTypeOf,
  distributionOfActions,
  assistantTextOf,
  isPlanShape,
};