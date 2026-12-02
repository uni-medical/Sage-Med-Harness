// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medskill-rubric-context';
export const inject = ['systemPrompt'];

const PREFIX = 'medskill-rubric-context';

const CATEGORIES = Object.freeze({
  'evidence-insight': { id: 1, label: 'Evidence Insight' },
  'protocol-design': { id: 2, label: 'Protocol Design' },
  'data-analysis': { id: 3, label: 'Data Analysis' },
  'academic-writing': { id: 4, label: 'Academic Writing' },
  other: { id: 5, label: 'Other' },
});

const EXECUTION_MODES = Object.freeze({
  A: { id: 'A', label: 'Mode A (prompt-only)' },
  B: { id: 'B', label: 'Mode B (CLI/script-based)' },
  D: { id: 'D', label: 'Mode D (hybrid script and API)' },
});

// Layer-1 shared base rubric: 4 dimensions x 10 points = 40 points.
const BASE_RUBRIC = Object.freeze([
  { key: 'functional-correctness', label: 'Functional Correctness', points: 10 },
  { key: 'reliability', label: 'Reliability', points: 10 },
  { key: 'efficiency', label: 'Efficiency', points: 10 },
  { key: 'scope-adherence', label: 'Scope Adherence', points: 10 },
]);

// Layer-2 category rubrics: 60 points each.
const CATEGORY_RUBRICS = Object.freeze({
  'evidence-insight': Object.freeze([
    { key: 'search-strategy-rigor', label: 'Search Strategy Rigor', points: 30 },
    { key: 'appraisal-synthesis', label: 'Appraisal and Synthesis', points: 30 },
  ]),
  'protocol-design': Object.freeze([
    { key: 'design-soundness', label: 'Design Soundness', points: 30 },
    { key: 'statistical-planning', label: 'Statistical Planning', points: 30 },
  ]),
  'data-analysis': Object.freeze([
    { key: 'code-executability', label: 'Code Executability', points: 30 },
    { key: 'analytical-validity', label: 'Analytical Validity', points: 30 },
  ]),
  'academic-writing': Object.freeze([
    { key: 'terminology-precision', label: 'Terminology Precision', points: 30 },
    { key: 'section-completeness', label: 'Section Completeness', points: 30 },
  ]),
  other: Object.freeze([
    { key: 'task-completion', label: 'Task Completion', points: 30 },
    { key: 'capability-specification', label: 'Capability Specification', points: 30 },
  ]),
});

// Scene overrides: only categories 2 and 3 carry them in the source material.
const SCENE_OVERRIDES = Object.freeze({
  'protocol-design': Object.freeze([
    {
      baseCriterion: 'reliability',
      overrideKey: 'fault-tolerance',
      directive:
        'Hard stops on invalid inputs are correct defensive behavior in scientific pipelines; do not penalize them as graceful-degradation failures.',
    },
    {
      baseCriterion: 'reliability',
      overrideKey: 'forgiveness',
      directive:
        'Do not reward fuzzy auto-correction of ambiguous parameters; silent correction risks biologically incorrect results.',
    },
    {
      baseCriterion: 'reliability',
      overrideKey: 'recoverability',
      directive:
        'Require structured machine-parseable error codes for agent-first execution rather than human-readable terminal prose.',
    },
  ]),
  'data-analysis': Object.freeze([
    {
      baseCriterion: 'reliability',
      overrideKey: 'fault-tolerance',
      directive:
        'Halting at the source of a malformed sample ID is correct defensive behavior; do not score it as a fault-tolerance failure.',
    },
    {
      baseCriterion: 'reliability',
      overrideKey: 'forgiveness',
      directive:
        'Do not reward fuzzy-matching of parameter inputs; it risks producing biologically incorrect results without warning.',
    },
    {
      baseCriterion: 'reliability',
      overrideKey: 'recoverability',
      directive:
        'Require structured machine-parseable error codes rather than terminal prose for agent-first execution contexts.',
    },
  ]),
});

const EXECUTION_MODE_AWARENESS = Object.freeze({
  category: 'other',
  directive:
    'Execution Mode Awareness: this skill runs in an agent-first context. Judge machine-parseable outputs and deterministic behavior over human-facing prose.',
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCategory(category) {
  if (typeof category !== 'string') {
    throw new TypeError('category must be a string');
  }
  const key = category.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(CATEGORIES, key)) {
    throw new RangeError(`unknown category: ${category}`);
  }
  return key;
}

function normalizeMode(mode) {
  if (typeof mode !== 'string') {
    throw new TypeError('executionMode must be a string');
  }
  const key = mode.trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(EXECUTION_MODES, key)) {
    throw new RangeError(`unknown executionMode: ${mode}`);
  }
  return key;
}

function isAgentFirst(mode) {
  return mode === 'B' || mode === 'D';
}

/**
 * Build the rubric context for a skill.
 * Pure function: no I/O, no clock, no randomness.
 */
export function buildRubricContext(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('input must be an object');
  }
  const category = normalizeCategory(input.category);
  const mode = normalizeMode(input.executionMode);

  const base = BASE_RUBRIC.map((d) => ({ ...d }));
  const specialized = CATEGORY_RUBRICS[category].map((d) => ({ ...d }));
  const overrides = (SCENE_OVERRIDES[category] || []).map((o) => ({ ...o }));

  const notes = [];
  if (category === EXECUTION_MODE_AWARENESS.category && isAgentFirst(mode)) {
    notes.push(EXECUTION_MODE_AWARENESS.directive);
  }

  const baseTotal = base.reduce((s, d) => s + d.points, 0);
  const specializedTotal = specialized.reduce((s, d) => s + d.points, 0);

  return {
    category,
    categoryId: CATEGORIES[category].id,
    categoryLabel: CATEGORIES[category].label,
    executionMode: mode,
    executionModeLabel: EXECUTION_MODES[mode].label,
    agentFirst: isAgentFirst(mode),
    base,
    specialized,
    overrides,
    notes,
    baseTotal,
    specializedTotal,
    totalPoints: baseTotal + specializedTotal,
  };
}

/**
 * Render the rubric context as prompt text.
 */
export function renderRubricContext(context) {
  if (!isPlainObject(context)) {
    throw new TypeError('context must be an object');
  }
  const lines = [];
  lines.push(`Rubric context: ${context.categoryLabel} (Category ${context.categoryId}), ${context.executionModeLabel}`);
  lines.push('');
  lines.push(`Layer-1 shared base rubric (${context.baseTotal} points):`);
  for (const d of context.base) {
    lines.push(`- ${d.label} [${d.key}] (${d.points} pts)`);
  }
  lines.push('');
  lines.push(`Layer-2 category rubric (${context.specializedTotal} points):`);
  for (const d of context.specialized) {
    lines.push(`- ${d.label} [${d.key}] (${d.points} pts)`);
  }
  if (context.overrides.length > 0) {
    lines.push('');
    lines.push('Scene Override (supersedes the named base criteria for this category):');
    for (const o of context.overrides) {
      lines.push(`- override ${o.baseCriterion} -> ${o.overrideKey}: ${o.directive}`);
    }
  }
  if (context.notes.length > 0) {
    lines.push('');
    lines.push('Notes:');
    for (const n of context.notes) {
      lines.push(`- ${n}`);
    }
  }
  return lines.join('\n');
}

/**
 * Validate a per-dimension score record against the rubric context.
 */
export function validateScoreRecord(context, record) {
  if (!isPlainObject(context)) {
    throw new TypeError('context must be an object');
  }
  if (!isPlainObject(record)) {
    throw new TypeError('record must be an object');
  }
  const errors = [];
  const dims = [...context.base, ...context.specialized];
  const seen = new Set();
  for (const d of dims) {
    const value = record[d.key];
    if (value === undefined) {
      errors.push(`missing dimension: ${d.key}`);
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`non-numeric score for ${d.key}`);
      continue;
    }
    if (value < 0 || value > d.points) {
      errors.push(`score out of range for ${d.key}: ${value} not in [0, ${d.points}]`);
    }
    seen.add(d.key);
  }
  for (const key of Object.keys(record)) {
    if (!seen.has(key) && !dims.some((d) => d.key === key)) {
      errors.push(`unknown dimension: ${key}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Compute the weighted final score: 0.4 * static + 0.6 * dynamic mean.
 */
export function computeFinalScore(staticScore, dynamicMean) {
  if (typeof staticScore !== 'number' || !Number.isFinite(staticScore)) {
    throw new TypeError('staticScore must be a finite number');
  }
  if (typeof dynamicMean !== 'number' || !Number.isFinite(dynamicMean)) {
    throw new TypeError('dynamicMean must be a finite number');
  }
  if (staticScore < 0 || staticScore > 100) {
    throw new RangeError('staticScore must be in [0, 100]');
  }
  if (dynamicMean < 0 || dynamicMean > 100) {
    throw new RangeError('dynamicMean must be in [0, 100]');
  }
  return 0.4 * staticScore + 0.6 * dynamicMean;
}

/**
 * Map a final score to a release disposition.
 */
export function dispositionForScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw new TypeError('score must be a finite number');
  }
  if (score < 0 || score > 100) {
    throw new RangeError('score must be in [0, 100]');
  }
  if (score >= 85) return 'Production Ready';
  if (score >= 75) return 'Limited Release';
  if (score >= 60) return 'Beta Only';
  return 'Reject';
}

/**
 * Create the audit history store (in-memory, append-only).
 */
export function createAuditHistory() {
  const records = [];
  return {
    append(entry) {
      if (!isPlainObject(entry)) {
        throw new TypeError('entry must be an object');
      }
      const record = {
        id: randomUUID(),
        recordedAt: new Date().toISOString(),
        ...entry,
      };
      records.push(record);
      return record;
    },
    list() {
      return records.map((r) => ({ ...r }));
    },
    latest() {
      return records.length === 0 ? null : { ...records[records.length - 1] };
    },
    size() {
      return records.length;
    },
    toJSON() {
      return JSON.stringify(records, null, 2);
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }

  const defaultCategory = config.defaultCategory ?? 'other';
  const defaultMode = config.defaultExecutionMode ?? 'A';
  // Validate defaults eagerly so misconfiguration fails at load time.
  normalizeCategory(defaultCategory);
  normalizeMode(defaultMode);

  const history = createAuditHistory();
  let current = buildRubricContext({ category: defaultCategory, executionMode: defaultMode });

  const service = {
    setContext(category, executionMode) {
      current = buildRubricContext({ category, executionMode });
      return current;
    },
    getContext() {
      return current;
    },
    render() {
      return renderRubricContext(current);
    },
    recordAudit(entry) {
      return history.append(entry);
    },
    history,
  };

  ctx.provide(`${PREFIX}/rubric`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}/rubric`,
    order: 40,
    text: () => renderRubricContext(current),
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}/audit-history`,
    order: 41,
    text: () => {
      const latest = history.latest();
      if (!latest) return 'No prior audit records for this session.';
      return `Latest audit record: ${JSON.stringify(latest)}`;
    },
  });

  return service;
}
