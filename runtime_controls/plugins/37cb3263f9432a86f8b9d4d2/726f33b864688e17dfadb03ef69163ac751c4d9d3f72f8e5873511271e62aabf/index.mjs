// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'oncoagent-plan-eval-feedback';
export const inject = [];

const PREFIX = 'oncoagentPlanEval';

/**
 * Default tool-call plan schema used when the host does not configure one.
 * It mirrors the paper's plan shape: an ordered JSON array of calls, each with
 * a known tool name and an object of arguments. Hosts may override it through
 * apply(ctx, { planSchema }); validatePlan(plan, schema) accepts an explicit
 * schema per call, which is what an evaluator normally does.
 */
export const DEFAULT_PLAN_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    required: ['tool', 'args'],
    additionalProperties: false,
    properties: {
      tool: { type: 'string', enum: ['segment', 'union', 'dilate', 'subtract'] },
      args: { type: 'object' },
    },
  },
};

/* ------------------------------------------------------------------ *
 * Pure logic: plan normalization
 * ------------------------------------------------------------------ */

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

/**
 * Normalize a single tool call into a canonical signature string.
 * Accepts {tool|name, args|arguments|params} shapes.
 * Returns {ok:true, signature} or {ok:false, error}.
 */
export function normalizeToolCall(call) {
  if (!isPlainObject(call)) return { ok: false, error: 'tool call must be an object' };
  const toolName = call.tool ?? call.name;
  if (typeof toolName !== 'string' || toolName.trim() === '') {
    return { ok: false, error: 'tool call missing non-empty tool/name' };
  }
  const rawArgs = call.args ?? call.arguments ?? call.params ?? {};
  if (!isPlainObject(rawArgs)) return { ok: false, error: 'tool call args must be an object' };
  const signature = toolName.trim() + ':' + stableStringify(rawArgs);
  return { ok: true, signature, tool: toolName.trim() };
}

/**
 * Normalize a plan (array of tool calls) into a multiset of signatures.
 * Returns {ok:true, signatures:[...], counts:Map} or {ok:false, errors:[...]}.
 */
export function normalizePlan(plan) {
  if (!Array.isArray(plan)) return { ok: false, errors: ['plan must be an array of tool calls'] };
  const signatures = [];
  const errors = [];
  for (let i = 0; i < plan.length; i += 1) {
    const r = normalizeToolCall(plan[i]);
    if (!r.ok) errors.push('index ' + i + ': ' + r.error);
    else signatures.push(r.signature);
  }
  if (errors.length > 0) return { ok: false, errors };
  const counts = new Map();
  for (const s of signatures) counts.set(s, (counts.get(s) || 0) + 1);
  return { ok: true, signatures, counts };
}

/* ------------------------------------------------------------------ *
 * Pure logic: Tool Call F1 (set-level, multiset-aware)
 * ------------------------------------------------------------------ */

/**
 * Set-level F1 between predicted and reference tool-call sequences.
 * Uses multiset intersection so duplicated calls are not double-credited.
 * Returns {f1, precision, recall, matched, predicted, reference} or {ok:false, errors}.
 */
export function toolCallF1(predictedPlan, referencePlan) {
  const p = normalizePlan(predictedPlan);
  const r = normalizePlan(referencePlan);
  const errors = [];
  if (!p.ok) errors.push(...p.errors.map((e) => 'predicted ' + e));
  if (!r.ok) errors.push(...r.errors.map((e) => 'reference ' + e));
  if (errors.length > 0) return { ok: false, errors };

  let matched = 0;
  for (const [sig, refCount] of r.counts) {
    const predCount = p.counts.get(sig) || 0;
    matched += Math.min(refCount, predCount);
  }
  const predicted = p.signatures.length;
  const reference = r.signatures.length;

  const precision = predicted === 0 ? (reference === 0 ? 1 : 0) : matched / predicted;
  const recall = reference === 0 ? (predicted === 0 ? 1 : 0) : matched / reference;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

  return { ok: true, f1, precision, recall, matched, predicted, reference };
}

/**
 * Aggregate Tool Call F1 across cases, optionally grouped by a key
 * (e.g. guideline id or anatomical site) to detect cross-domain degradation.
 * cases: [{predicted, reference, group?}]
 */
export function aggregateToolCallF1(cases) {
  if (!Array.isArray(cases)) return { ok: false, errors: ['cases must be an array'] };
  const perCase = [];
  const groups = new Map();
  const errors = [];
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i];
    if (!isPlainObject(c)) { errors.push('case ' + i + ' must be an object'); continue; }
    const score = toolCallF1(c.predicted, c.reference);
    if (!score.ok) { errors.push('case ' + i + ': ' + score.errors.join('; ')); continue; }
    const group = typeof c.group === 'string' && c.group !== '' ? c.group : 'ungrouped';
    perCase.push({ index: i, group, f1: score.f1 });
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(score.f1);
  }
  if (errors.length > 0) return { ok: false, errors };
  const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
  const groupStats = {};
  for (const [g, xs] of groups) groupStats[g] = { count: xs.length, meanF1: mean(xs) };
  const all = perCase.map((c) => c.f1);
  return { ok: true, overallMeanF1: mean(all), caseCount: perCase.length, groups: groupStats, perCase };
}

/* ------------------------------------------------------------------ *
 * Pure logic: JSON-schema subset validation + feedback
 * ------------------------------------------------------------------ */

const SUPPORTED_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(expected, actual) {
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  return expected === actual;
}

/**
 * Validate a value against a small JSON-schema subset
 * (type, properties, required, items, enum, additionalProperties:false).
 * Returns array of violation objects {path, keyword, message}.
 */
export function validateAgainstSchema(value, schema, path = '$') {
  const violations = [];
  if (!isPlainObject(schema)) {
    violations.push({ path, keyword: 'schema', message: 'schema must be an object' });
    return violations;
  }
  if (schema.type !== undefined) {
    const expected = schema.type;
    if (typeof expected !== 'string' || !SUPPORTED_TYPES.has(expected)) {
      violations.push({ path, keyword: 'type', message: 'unsupported schema type: ' + String(expected) });
      return violations;
    }
    const actual = typeOf(value);
    if (!typeMatches(expected, actual)) {
      violations.push({ path, keyword: 'type', message: 'expected ' + expected + ', got ' + actual });
      return violations;
    }
  }
  if (Array.isArray(schema.enum)) {
    const hit = schema.enum.some((e) => stableStringify(e) === stableStringify(value));
    if (!hit) violations.push({ path, keyword: 'enum', message: 'value not in enum' });
  }
  if (typeOf(value) === 'object') {
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(value, key)) {
          violations.push({ path: path + '.' + key, keyword: 'required', message: 'missing required property' });
        }
      }
    }
    for (const key of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(props, key)) {
        violations.push(...validateAgainstSchema(value[key], props[key], path + '.' + key));
      } else if (schema.additionalProperties === false) {
        violations.push({ path: path + '.' + key, keyword: 'additionalProperties', message: 'unexpected property' });
      }
    }
  }
  if (typeOf(value) === 'array' && isPlainObject(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      violations.push(...validateAgainstSchema(value[i], schema.items, path + '[' + i + ']'));
    }
  }
  return violations;
}

/**
 * Validate a plan against a plan schema and produce a self-refinement feedback
 * payload. Returns {valid, violations, feedback} where feedback is a
 * deterministic, model-consumable string (empty when valid).
 */
export function buildPlanFeedback(plan, planSchema) {
  const violations = validateAgainstSchema(plan, planSchema);
  if (violations.length === 0) return { valid: true, violations: [], feedback: '' };
  const lines = violations.map((v) => '- ' + v.path + ' [' + v.keyword + '] ' + v.message);
  const feedback = 'Plan failed schema validation with ' + violations.length +
    ' violation(s). Revise the plan to satisfy the schema, then resubmit:\n' + lines.join('\n');
  return { valid: false, violations, feedback };
}

/**
 * Bounded self-refinement loop driver. `refine(plan, feedback)` is supplied by
 * the caller (e.g. wraps an LLM). Deterministic control flow only.
 * Returns {valid, plan, attempts, violations, exhausted}.
 */
export async function refinePlanUntilValid(initialPlan, planSchema, refine, options = {}) {
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 3;
  if (typeof refine !== 'function') {
    return { valid: false, plan: initialPlan, attempts: 0, violations: [], exhausted: false, error: 'refine must be a function' };
  }
  let plan = initialPlan;
  let attempts = 0;
  let last = buildPlanFeedback(plan, planSchema);
  while (!last.valid && attempts < maxAttempts) {
    attempts += 1;
    plan = await refine(plan, last.feedback);
    last = buildPlanFeedback(plan, planSchema);
  }
  return { valid: last.valid, plan, attempts, violations: last.violations, exhausted: !last.valid };
}

/* ------------------------------------------------------------------ *
 * Plugin apply: real evaluationFeedback mechanism
 * ------------------------------------------------------------------ */

export function apply(ctx, config = {}) {
  const maxAttempts = Number.isInteger(config.maxAttempts) && config.maxAttempts > 0 ? config.maxAttempts : 3;
  const planSchema = isPlainObject(config.planSchema) ? config.planSchema : DEFAULT_PLAN_SCHEMA;

  const records = [];
  const bySession = new Map();

  function record(sessionId, entry) {
    const row = { sessionId, at: Date.now(), ...entry };
    records.push(row);
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push(row);
    return row;
  }

  const service = {
    /** Validate a plan; returns {valid, violations, feedback}. */
    validatePlan(plan, schema = planSchema) {
      if (!schema) return { valid: false, violations: [{ path: '$', keyword: 'schema', message: 'no plan schema configured' }], feedback: 'No plan schema configured.' };
      return buildPlanFeedback(plan, schema);
    },
    /** Score a plan against a reference plan (Tool Call F1). */
    scorePlan(predicted, reference) {
      return toolCallF1(predicted, reference);
    },
    /** Aggregate scores across cases, grouped by guideline/site. */
    aggregate(cases) {
      return aggregateToolCallF1(cases);
    },
    /** Bounded self-refinement driver. */
    refine(initialPlan, refineFn, schema = planSchema) {
      return refinePlanUntilValid(initialPlan, schema, refineFn, { maxAttempts });
    },
    /** Observed evaluation records for a session (or all). */
    records(sessionId) {
      return sessionId === undefined ? records.slice() : (bySession.get(sessionId) || []).slice();
    },
    /** Summary of observed plan-validation outcomes. */
    summary(sessionId) {
      const rows = sessionId === undefined ? records : (bySession.get(sessionId) || []);
      let valid = 0;
      let invalid = 0;
      let f1Sum = 0;
      let f1Count = 0;
      for (const r of rows) {
        if (r.kind === 'plan-validation') { if (r.valid) valid += 1; else invalid += 1; }
        if (r.kind === 'plan-score' && typeof r.f1 === 'number') { f1Sum += r.f1; f1Count += 1; }
      }
      return { total: rows.length, validPlans: valid, invalidPlans: invalid, meanF1: f1Count === 0 ? null : f1Sum / f1Count };
    },
  };

  ctx.provide(PREFIX + 'Service', service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event || typeof event.type !== 'string') return;
      const sessionId = session.id ?? session.sessionId ?? 'unknown';
      if (event.type === 'step/end') {
        record(sessionId, { kind: 'step-end', turn: event.turn ?? null, step: event.step ?? null });
      }
    });
  }

  return service;
}

export default { name, inject, apply };
