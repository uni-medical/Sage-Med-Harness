// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'genomas-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'genomasContextMemory';
const CONTEXT_NAME = `${PREFIX}:task-context`;
const SECTION_NAME = `${PREFIX}:conventions`;
const DEFAULT_CODE_LIMIT = 1200;
const DEFAULT_VIEW_BUDGET = 12000;
const TRUNCATION_MARK = '/* [truncated] */';

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

function normalizeStepType(type) {
  if (type === undefined || type === null) return 'regular';
  if (type !== 'regular' && type !== 'debug') {
    throw new TypeError("step type must be 'regular' or 'debug'");
  }
  return type;
}

function truncateCode(code, limit) {
  if (typeof code !== 'string') return { code: '', truncated: false, droppedChars: 0 };
  if (code.length <= limit) return { code, truncated: false, droppedChars: 0 };
  const dropped = code.length - limit;
  return {
    code: `${code.slice(0, limit)}\n${TRUNCATION_MARK} (${dropped} chars omitted)`,
    truncated: true,
    droppedChars: dropped,
  };
}

function normalizeErrorTrace(errors) {
  if (errors === undefined || errors === null) return [];
  if (!Array.isArray(errors)) throw new TypeError('errors must be an array');
  return errors.map((e, i) => {
    if (typeof e === 'string') return e;
    if (isPlainObject(e) && typeof e.message === 'string') return e.message;
    throw new TypeError(`errors[${i}] must be a string or {message:string}`);
  });
}

/**
 * Create an empty task context store.
 */
export function createTaskContext(options = {}) {
  const codeLimit = options.codeLimit === undefined ? DEFAULT_CODE_LIMIT : assertNonNegativeInt(options.codeLimit, 'codeLimit');
  return {
    codeLimit,
    steps: [],
    reviews: [],
    codeMemory: new Map(),
    reuseHits: 0,
    reuseMisses: 0,
  };
}

/**
 * Append a step record. Returns the stored record (frozen copy).
 */
export function recordStep(store, input) {
  if (!isPlainObject(store) || !Array.isArray(store.steps)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  if (!isPlainObject(input)) throw new TypeError('step input must be an object');
  const type = normalizeStepType(input.type);
  const actionUnit = assertNonEmptyString(input.actionUnit, 'actionUnit');
  const instruction = assertNonEmptyString(input.instruction, 'instruction');
  const code = input.code === undefined || input.code === null ? '' : String(input.code);
  const output = input.output === undefined || input.output === null ? '' : String(input.output);
  const errors = normalizeErrorTrace(input.errors);
  const index = store.steps.length;
  const record = Object.freeze({
    index,
    type,
    actionUnit,
    instruction,
    code,
    output,
    errors: Object.freeze(errors.slice()),
    isDebugAttempt: type === 'debug',
  });
  store.steps.push(record);
  return record;
}

/**
 * Record a review verdict for a given step index.
 */
export function recordReview(store, input) {
  if (!isPlainObject(store) || !Array.isArray(store.reviews)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  if (!isPlainObject(input)) throw new TypeError('review input must be an object');
  const stepIndex = assertNonNegativeInt(input.stepIndex, 'stepIndex');
  if (stepIndex >= store.steps.length) {
    throw new RangeError('stepIndex out of range');
  }
  if (typeof input.approved !== 'boolean') {
    throw new TypeError('approved must be a boolean');
  }
  const feedback = input.feedback === undefined || input.feedback === null ? '' : String(input.feedback);
  const review = Object.freeze({ stepIndex, approved: input.approved, feedback });
  store.reviews.push(review);
  return review;
}

function reviewsForStep(store, stepIndex) {
  return store.reviews.filter((r) => r.stepIndex === stepIndex);
}

function formatStep(step, opts) {
  const lines = [];
  lines.push(`### Step ${step.index} [${step.type}] ActionUnit=${step.actionUnit}`);
  lines.push(`Instruction: ${step.instruction}`);
  if (opts.includeCode) {
    const t = truncateCode(step.code, opts.codeLimit);
    lines.push('Code:');
    lines.push('```python');
    lines.push(t.code);
    lines.push('```');
  }
  if (opts.includeOutput) {
    lines.push(`Output: ${step.output === '' ? '(empty)' : step.output}`);
  }
  if (step.errors.length > 0) {
    lines.push('Error trace (complete):');
    for (const e of step.errors) lines.push(`- ${e}`);
  }
  return lines.join('\n');
}

function applyBudget(chunks, budget) {
  const kept = [];
  let used = 0;
  let dropped = 0;
  for (const chunk of chunks) {
    if (used + chunk.length <= budget) {
      kept.push(chunk);
      used += chunk.length;
    } else {
      dropped += 1;
    }
  }
  return { text: kept.join('\n\n'), droppedChunks: dropped, usedChars: used };
}

/**
 * Planning view: complete history, code truncated per codeLimit, errors complete.
 */
export function buildPlanningView(store, options = {}) {
  if (!isPlainObject(store) || !Array.isArray(store.steps)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  const budget = options.budget === undefined ? DEFAULT_VIEW_BUDGET : assertNonNegativeInt(options.budget, 'budget');
  const chunks = store.steps.map((s) => formatStep(s, {
    includeCode: true,
    includeOutput: true,
    codeLimit: store.codeLimit,
  }));
  const res = applyBudget(chunks, budget);
  return {
    mode: 'all',
    text: res.text,
    droppedChunks: res.droppedChunks,
    usedChars: res.usedChars,
    stepCount: store.steps.length,
  };
}

/**
 * Review view: excludes prior reviews of the current step (context isolation),
 * includes earlier steps' history and the current attempt code.
 */
export function buildReviewView(store, currentStepIndex, options = {}) {
  if (!isPlainObject(store) || !Array.isArray(store.steps)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  const idx = assertNonNegativeInt(currentStepIndex, 'currentStepIndex');
  if (idx >= store.steps.length) throw new RangeError('currentStepIndex out of range');
  const budget = options.budget === undefined ? DEFAULT_VIEW_BUDGET : assertNonNegativeInt(options.budget, 'budget');
  const prior = store.steps.slice(0, idx).map((s) => formatStep(s, {
    includeCode: true,
    includeOutput: true,
    codeLimit: store.codeLimit,
  }));
  const current = store.steps[idx];
  const currentChunk = formatStep(current, {
    includeCode: true,
    includeOutput: true,
    codeLimit: store.codeLimit,
  });
  const res = applyBudget(prior, budget);
  const excludedReviews = reviewsForStep(store, idx).length;
  return {
    mode: 'past',
    text: `${res.text}\n\n## Current attempt (review target)\n${currentChunk}`,
    droppedChunks: res.droppedChunks,
    usedChars: res.usedChars + currentChunk.length,
    excludedPriorReviews: excludedReviews,
    stepCount: store.steps.length,
  };
}

/**
 * Domain view: emphasizes data characteristics and metadata, de-emphasizes code.
 */
export function buildDomainView(store, options = {}) {
  if (!isPlainObject(store) || !Array.isArray(store.steps)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  const budget = options.budget === undefined ? DEFAULT_VIEW_BUDGET : assertNonNegativeInt(options.budget, 'budget');
  const chunks = store.steps.map((s) => {
    const lines = [];
    lines.push(`### Step ${s.index} ActionUnit=${s.actionUnit}`);
    lines.push(`Instruction: ${s.instruction}`);
    lines.push(`Observed output: ${s.output === '' ? '(empty)' : s.output}`);
    if (s.errors.length > 0) {
      lines.push('Error trace (complete):');
      for (const e of s.errors) lines.push(`- ${e}`);
    }
    return lines.join('\n');
  });
  const res = applyBudget(chunks, budget);
  return {
    mode: 'domain',
    text: res.text,
    droppedChunks: res.droppedChunks,
    usedChars: res.usedChars,
    stepCount: store.steps.length,
  };
}

/**
 * Store an approved snippet in code memory keyed by Action Unit type.
 */
export function storeApprovedSnippet(store, input) {
  if (!isPlainObject(store) || !(store.codeMemory instanceof Map)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  if (!isPlainObject(input)) throw new TypeError('snippet input must be an object');
  const actionUnit = assertNonEmptyString(input.actionUnit, 'actionUnit');
  const code = assertNonEmptyString(input.code, 'code');
  const stepIndex = input.stepIndex === undefined ? null : assertNonNegativeInt(input.stepIndex, 'stepIndex');
  const entry = Object.freeze({
    actionUnit,
    code,
    stepIndex,
    revision: 0,
    hits: 0,
  });
  store.codeMemory.set(actionUnit, entry);
  return entry;
}

/**
 * Retrieve a snippet for reuse. Increments hit/miss counters.
 */
export function retrieveSnippet(store, actionUnit) {
  if (!isPlainObject(store) || !(store.codeMemory instanceof Map)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  assertNonEmptyString(actionUnit, 'actionUnit');
  const entry = store.codeMemory.get(actionUnit);
  if (!entry) {
    store.reuseMisses += 1;
    return null;
  }
  const updated = Object.freeze({ ...entry, hits: entry.hits + 1 });
  store.codeMemory.set(actionUnit, updated);
  store.reuseHits += 1;
  return updated;
}

/**
 * Revise an existing snippet (keeps revision counter).
 */
export function reviseSnippet(store, actionUnit, newCode) {
  if (!isPlainObject(store) || !(store.codeMemory instanceof Map)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  assertNonEmptyString(actionUnit, 'actionUnit');
  assertNonEmptyString(newCode, 'newCode');
  const entry = store.codeMemory.get(actionUnit);
  if (!entry) throw new RangeError(`no snippet stored for actionUnit ${actionUnit}`);
  const updated = Object.freeze({ ...entry, code: newCode, revision: entry.revision + 1 });
  store.codeMemory.set(actionUnit, updated);
  return updated;
}

/**
 * Replace an existing snippet entirely (resets revision).
 */
export function replaceSnippet(store, actionUnit, newCode) {
  if (!isPlainObject(store) || !(store.codeMemory instanceof Map)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  assertNonEmptyString(actionUnit, 'actionUnit');
  assertNonEmptyString(newCode, 'newCode');
  if (!store.codeMemory.has(actionUnit)) {
    throw new RangeError(`no snippet stored for actionUnit ${actionUnit}`);
  }
  const entry = Object.freeze({ actionUnit, code: newCode, stepIndex: null, revision: 0, hits: 0 });
  store.codeMemory.set(actionUnit, entry);
  return entry;
}

/**
 * Snapshot of code memory statistics.
 */
export function memoryStats(store) {
  if (!isPlainObject(store) || !(store.codeMemory instanceof Map)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  const units = [...store.codeMemory.keys()].sort();
  return {
    units,
    size: units.length,
    reuseHits: store.reuseHits,
    reuseMisses: store.reuseMisses,
    reuseRate: store.reuseHits + store.reuseMisses === 0
      ? 0
      : store.reuseHits / (store.reuseHits + store.reuseMisses),
  };
}

/**
 * Render a compact context string for the systemPrompt context.
 */
export function renderContextText(store) {
  if (!isPlainObject(store) || !Array.isArray(store.steps)) {
    throw new TypeError('store must be created by createTaskContext');
  }
  const stats = memoryStats(store);
  const lines = [];
  lines.push('GenoMAS task context (deterministic, in-process):');
  lines.push(`- recorded steps: ${store.steps.length}`);
  lines.push(`- regular steps: ${store.steps.filter((s) => s.type === 'regular').length}`);
  lines.push(`- debug attempts: ${store.steps.filter((s) => s.type === 'debug').length}`);
  lines.push(`- code memory units: ${stats.size}${stats.size ? ` (${stats.units.join(', ')})` : ''}`);
  lines.push(`- reuse hits/misses: ${stats.reuseHits}/${stats.reuseMisses}`);
  if (store.steps.length > 0) {
    const last = store.steps[store.steps.length - 1];
    lines.push(`- last step: #${last.index} [${last.type}] ${last.actionUnit}`);
  }
  lines.push('Views: planning=full history, review=excludes prior reviews of current step, domain=data-focused.');
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const codeLimit = config.codeLimit === undefined ? DEFAULT_CODE_LIMIT : assertNonNegativeInt(config.codeLimit, 'config.codeLimit');
  const store = createTaskContext({ codeLimit });

  const service = {
    store,
    recordStep: (input) => recordStep(store, input),
    recordReview: (input) => recordReview(store, input),
    planningView: (opts) => buildPlanningView(store, opts),
    reviewView: (idx, opts) => buildReviewView(store, idx, opts),
    domainView: (opts) => buildDomainView(store, opts),
    storeApprovedSnippet: (input) => storeApprovedSnippet(store, input),
    retrieveSnippet: (actionUnit) => retrieveSnippet(store, actionUnit),
    reviseSnippet: (actionUnit, code) => reviseSnippet(store, actionUnit, code),
    replaceSnippet: (actionUnit, code) => replaceSnippet(store, actionUnit, code),
    stats: () => memoryStats(store),
    render: () => renderContextText(store),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: 'Context memory conventions: task steps are recorded with type (regular/debug), index, Action Unit, instruction, code, output and complete error traces. Planning uses full history; review excludes prior reviews of the current step; domain consultation emphasizes data characteristics over implementation details. Approved snippets are stored per Action Unit and reused before regeneration.',
    });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 41,
      text: () => renderContextText(store),
    });
  }

  return service;
}

export default { name, inject, apply };
