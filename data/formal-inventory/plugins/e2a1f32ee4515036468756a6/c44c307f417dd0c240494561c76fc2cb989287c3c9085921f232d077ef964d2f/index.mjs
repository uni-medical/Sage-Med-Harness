// LOCKED: false
// LOCKED: false
// LARC EVALUATOR task-scoped context/memory extension (harness.role=contextMemory).
// This plugin only contributes prompt material and publishes a memory service; it never
// replaces the native AgentFactory / agent loop and never calls a model itself.
import { randomUUID } from 'node:crypto';

export const name = 'larc-evaluator-context-memory';
export const inject = ['systemPrompt'];

const DEFAULT_SCORE = 5;
const MIN_SCORE = 1;
const MAX_SCORE = 5;
const DEFAULT_MAX_EVALUATIONS = 300;
const DEFAULT_LAMBDA = 2;
const SECTION_NAME = 'larc-evaluator-context-memory';
const CONTEXT_NAME = 'larc-evaluator-context-memory';
// Both prompt contributions must declare a finite numeric order; the host rejects
// registrations without one (`prompt section/context "<name>" order must be a finite number`).
// The section sits early in the system prompt; the dynamic context sorts after the
// host-owned operational contexts (100..210) so the runtime-context snapshot keeps
// working-directory/sandbox facts first.
export const SECTION_ORDER = 40;
export const CONTEXT_ORDER = 1000;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * Normalize a reaction into a stable cache key.
 * Accepts either a string 'reactants>>product' or {reactants: string|string[], product: string}.
 * Reactants are split on '.', trimmed, empty parts dropped, sorted, and rejoined.
 */
export function normalizeReactionKey(reaction) {
  let reactantsRaw;
  let productRaw;
  if (typeof reaction === 'string') {
    const parts = reaction.split('>>');
    if (parts.length !== 2) {
      throw new TypeError('reaction string must contain exactly one ">>" separator');
    }
    reactantsRaw = parts[0];
    productRaw = parts[1];
  } else if (reaction !== null && typeof reaction === 'object' && !Array.isArray(reaction)) {
    reactantsRaw = reaction.reactants;
    productRaw = reaction.product;
  } else {
    throw new TypeError('reaction must be a string or an object with reactants/product');
  }

  const product = typeof productRaw === 'string' ? productRaw.trim() : '';
  if (product.length === 0) {
    throw new TypeError('reaction product must be a non-empty string');
  }

  let reactantList;
  if (Array.isArray(reactantsRaw)) {
    reactantList = reactantsRaw.map((r) => {
      if (typeof r !== 'string') throw new TypeError('reactant entries must be strings');
      return r.trim();
    });
  } else if (typeof reactantsRaw === 'string') {
    reactantList = reactantsRaw.split('.').map((r) => r.trim());
  } else {
    throw new TypeError('reaction reactants must be a string or array of strings');
  }

  const cleaned = reactantList.filter((r) => r.length > 0);
  if (cleaned.length === 0) {
    throw new TypeError('reaction must have at least one non-empty reactant');
  }
  cleaned.sort();
  return `${cleaned.join('.')}>>${product}`;
}

/**
 * Validate and clamp an evaluator score into the discrete 1..5 scale.
 */
export function normalizeScore(score) {
  if (typeof score !== 'number' || Number.isNaN(score)) {
    throw new TypeError('score must be a finite number');
  }
  if (!Number.isFinite(score)) {
    throw new TypeError('score must be finite');
  }
  const rounded = Math.round(score);
  if (rounded < MIN_SCORE) return MIN_SCORE;
  if (rounded > MAX_SCORE) return MAX_SCORE;
  return rounded;
}

/**
 * Constraint-aware value function from Equation 1:
 *   V'(m, R) = V(m, R) + lambda * sum_{r in R} S(r)
 * Scores are looked up in the memory; missing reactions use the default score.
 */
export function constrainedValue(baseValue, routeReactions, scoreLookup, lambda = DEFAULT_LAMBDA, defaultScore = DEFAULT_SCORE) {
  if (typeof baseValue !== 'number' || !Number.isFinite(baseValue)) {
    throw new TypeError('baseValue must be a finite number');
  }
  if (!Array.isArray(routeReactions)) {
    throw new TypeError('routeReactions must be an array');
  }
  if (typeof scoreLookup !== 'function') {
    throw new TypeError('scoreLookup must be a function');
  }
  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda <= 0) {
    throw new TypeError('lambda must be a positive finite number');
  }
  const def = normalizeScore(defaultScore);
  let sum = 0;
  for (const r of routeReactions) {
    const key = normalizeReactionKey(r);
    const s = scoreLookup(key);
    sum += typeof s === 'number' && Number.isFinite(s) ? normalizeScore(s) : def;
  }
  return baseValue + lambda * sum;
}

/**
 * Build the two-stage evaluation context text from stage-1 tool calls and tool outputs.
 */
export function buildEvaluationContext(toolCalls, toolOutputs) {
  if (!Array.isArray(toolCalls)) {
    throw new TypeError('toolCalls must be an array');
  }
  if (!Array.isArray(toolOutputs)) {
    throw new TypeError('toolOutputs must be an array');
  }
  const callLines = toolCalls.map((c, i) => {
    if (c === null || typeof c !== 'object') {
      throw new TypeError(`toolCalls[${i}] must be an object`);
    }
    const tool = isNonEmptyString(c.tool) ? c.tool.trim() : null;
    if (tool === null) {
      throw new TypeError(`toolCalls[${i}].tool must be a non-empty string`);
    }
    const args = Array.isArray(c.args) ? c.args.map((a) => String(a)).join(', ') : '';
    return `${tool}(${args})`;
  });
  const outputLines = toolOutputs.map((o, i) => {
    if (o === null || typeof o !== 'object') {
      throw new TypeError(`toolOutputs[${i}] must be an object`);
    }
    const tool = isNonEmptyString(o.tool) ? o.tool.trim() : null;
    if (tool === null) {
      throw new TypeError(`toolOutputs[${i}].tool must be a non-empty string`);
    }
    const result = o.result === undefined ? '' : String(o.result);
    return `${tool} -> ${result}`;
  });
  return [
    'Tool calls:',
    callLines.length > 0 ? callLines.join('\n') : '(none)',
    'Tool outputs:',
    outputLines.length > 0 ? outputLines.join('\n') : '(none)',
  ].join('\n');
}

/**
 * Create an isolated task-scoped memory store.
 */
export function createTaskMemory(options = {}) {
  assertPlainObject(options, 'options');
  const maxEvaluations = options.maxEvaluations === undefined ? DEFAULT_MAX_EVALUATIONS : options.maxEvaluations;
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 0) {
    throw new TypeError('maxEvaluations must be a non-negative integer');
  }
  const defaultScore = options.defaultScore === undefined ? DEFAULT_SCORE : normalizeScore(options.defaultScore);
  const lambda = options.lambda === undefined ? DEFAULT_LAMBDA : options.lambda;
  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda <= 0) {
    throw new TypeError('lambda must be a positive finite number');
  }

  const taskId = randomUUID();
  let instructions = null;
  let instructionsVersion = 0;
  const scores = new Map();
  const stats = { hits: 0, misses: 0, defaultFallbacks: 0, budgetExhausted: 0 };

  function setEvaluationInstructions(text) {
    if (!isNonEmptyString(text)) {
      throw new TypeError('evaluation instructions must be a non-empty string');
    }
    instructions = text.trim();
    instructionsVersion += 1;
    return instructionsVersion;
  }

  function getEvaluationInstructions() {
    return instructions;
  }

  function hasScore(reaction) {
    return scores.has(normalizeReactionKey(reaction));
  }

  function getScore(reaction) {
    const key = normalizeReactionKey(reaction);
    if (scores.has(key)) {
      stats.hits += 1;
      return scores.get(key);
    }
    stats.misses += 1;
    if (scores.size >= maxEvaluations) {
      stats.budgetExhausted += 1;
    }
    stats.defaultFallbacks += 1;
    return defaultScore;
  }

  function recordScore(reaction, score) {
    const key = normalizeReactionKey(reaction);
    const normalized = normalizeScore(score);
    if (scores.has(key)) {
      scores.set(key, normalized);
      return { stored: true, replaced: true, key };
    }
    if (scores.size >= maxEvaluations) {
      stats.budgetExhausted += 1;
      return { stored: false, replaced: false, key, reason: 'evaluation-budget-exhausted' };
    }
    scores.set(key, normalized);
    return { stored: true, replaced: false, key };
  }

  function routeValue(baseValue, routeReactions) {
    return constrainedValue(baseValue, routeReactions, (key) => (scores.has(key) ? scores.get(key) : undefined), lambda, defaultScore);
  }

  function snapshot() {
    return {
      taskId,
      instructions,
      instructionsVersion,
      scores: Object.fromEntries(scores),
      size: scores.size,
      maxEvaluations,
      defaultScore,
      lambda,
      stats: { ...stats },
    };
  }

  return {
    taskId,
    setEvaluationInstructions,
    getEvaluationInstructions,
    hasScore,
    getScore,
    recordScore,
    routeValue,
    snapshot,
    get size() {
      return scores.size;
    },
  };
}

/**
 * Render the prompt section text for a task memory snapshot.
 */
export function renderMemorySection(memory) {
  if (memory === null || typeof memory !== 'object') {
    throw new TypeError('memory must be an object');
  }
  const snap = typeof memory.snapshot === 'function' ? memory.snapshot() : memory;
  const lines = [];
  lines.push('Task-scoped constrained retrosynthesis evaluation memory.');
  if (snap.instructions) {
    lines.push('Evaluation instructions (frozen for this task, version ' + snap.instructionsVersion + '):');
    lines.push(snap.instructions);
  } else {
    lines.push('Evaluation instructions: not yet planned for this task.');
  }
  lines.push(`Cached reaction scores: ${snap.size} / ${snap.maxEvaluations}.`);
  lines.push(`Default score for unevaluated reactions: ${snap.defaultScore}.`);
  lines.push(`Constraint weight lambda: ${snap.lambda}.`);
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  assertPlainObject(config, 'config');
  const memory = createTaskMemory(config);

  if (ctx.systemPrompt === undefined || ctx.systemPrompt === null) {
    throw new TypeError('apply requires the injected systemPrompt service');
  }
  // Registering both contributions with a finite `order` is the host contract:
  // section()/context() throw a TypeError when order is not a finite number, and a
  // throwing apply aborts plugin activation entirely.
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: SECTION_ORDER,
    // Frozen instructions are reproduced verbatim: never treat caller text as a
    // prompt template (a stray "{{...}}" would throw or be rewritten at render time).
    interpolate: false,
    text: () => renderMemorySection(memory),
  });
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: CONTEXT_ORDER,
    interpolate: false,
    text: () => renderMemorySection(memory),
  });

  const service = {
    name: 'larcEvaluatorMemory',
    memory,
    setEvaluationInstructions: (text) => memory.setEvaluationInstructions(text),
    getEvaluationInstructions: () => memory.getEvaluationInstructions(),
    hasScore: (reaction) => memory.hasScore(reaction),
    getScore: (reaction) => memory.getScore(reaction),
    recordScore: (reaction, score) => memory.recordScore(reaction, score),
    routeValue: (baseValue, routeReactions) => memory.routeValue(baseValue, routeReactions),
    buildEvaluationContext,
    snapshot: () => memory.snapshot(),
  };

  if (typeof ctx.provide !== 'function') {
    throw new TypeError('apply requires ctx.provide to publish the larcEvaluatorMemory service');
  }
  ctx.provide('larcEvaluatorMemory', service);
  return service;
}