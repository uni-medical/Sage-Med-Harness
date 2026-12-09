// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'cacm-bounded-memory';

export const inject = ['systemPrompt'];

const PREFIX = 'cacmBoundedMemory';

const DEFAULT_BUDGETS = Object.freeze({
  Kd: 4,
  Wd: 3,
  Kc: 3,
  Bs: 1400,
  Bd: 1800,
  Bc: 1200,
});

const COMPARATORS = new Set(['>=', '>', '<=', '<']);
const AGGREGATORS = new Set(['cardinality', 'min', 'max', 'set']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

function assertPositiveInteger(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

/**
 * Normalize a requirement into {field, aggregator, comparator, threshold}.
 * Deterministic; throws on malformed input.
 */
export function normalizeRequirement(req) {
  if (!isPlainObject(req)) {
    throw new TypeError('requirement must be an object');
  }
  const { field, aggregator, comparator, threshold } = req;
  if (typeof field !== 'string' || field.length === 0) {
    throw new TypeError('requirement.field must be a non-empty string');
  }
  if (!AGGREGATORS.has(aggregator)) {
    throw new TypeError(`requirement.aggregator must be one of ${[...AGGREGATORS].join(', ')}`);
  }
  if (!COMPARATORS.has(comparator)) {
    throw new TypeError(`requirement.comparator must be one of ${[...COMPARATORS].join(', ')}`);
  }
  assertFiniteNumber(threshold, 'requirement.threshold');
  return { field, aggregator, comparator, threshold };
}

/**
 * Aggregate a numeric field over a pool of molecules.
 * molecules: array of objects with numeric `field`.
 * Returns a finite number, or throws when the pool is empty or values are invalid.
 */
export function aggregateField(molecules, field, aggregator) {
  if (!Array.isArray(molecules)) {
    throw new TypeError('molecules must be an array');
  }
  if (typeof field !== 'string' || field.length === 0) {
    throw new TypeError('field must be a non-empty string');
  }
  if (!AGGREGATORS.has(aggregator)) {
    throw new TypeError(`aggregator must be one of ${[...AGGREGATORS].join(', ')}`);
  }
  if (aggregator === 'cardinality') {
    return molecules.length;
  }
  if (molecules.length === 0) {
    throw new RangeError('cannot aggregate an empty pool');
  }
  const values = molecules.map((m, i) => {
    if (!isPlainObject(m)) {
      throw new TypeError(`molecules[${i}] must be an object`);
    }
    const v = m[field];
    assertFiniteNumber(v, `molecules[${i}].${field}`);
    return v;
  });
  if (aggregator === 'min') {
    return values.reduce((a, b) => (b < a ? b : a));
  }
  if (aggregator === 'max') {
    return values.reduce((a, b) => (b > a ? b : a));
  }
  // 'set' aggregator: mean over the pool, deterministic.
  const sum = values.reduce((a, b) => a + b, 0);
  return sum / values.length;
}

/**
 * Signed residual for a requirement given an observation.
 * Negative residual => violated constraint; magnitude = distance to satisfaction.
 */
export function computeResidual(observation, comparator, threshold) {
  assertFiniteNumber(observation, 'observation');
  assertFiniteNumber(threshold, 'threshold');
  if (!COMPARATORS.has(comparator)) {
    throw new TypeError(`comparator must be one of ${[...COMPARATORS].join(', ')}`);
  }
  if (comparator === '>=' || comparator === '>') {
    return observation - threshold;
  }
  return threshold - observation;
}

/**
 * Deterministic protocol audit over a candidate pool.
 * Returns { pass, residuals: [{field, comparator, threshold, observation, residual, violated}] }.
 */
export function auditPool(molecules, requirements) {
  if (!Array.isArray(molecules)) {
    throw new TypeError('molecules must be an array');
  }
  if (!Array.isArray(requirements)) {
    throw new TypeError('requirements must be an array');
  }
  const residuals = requirements.map((raw) => {
    const req = normalizeRequirement(raw);
    const observation = aggregateField(molecules, req.field, req.aggregator);
    const residual = computeResidual(observation, req.comparator, req.threshold);
    const violated = residual < 0;
    return {
      field: req.field,
      comparator: req.comparator,
      threshold: req.threshold,
      observation,
      residual,
      violated,
    };
  });
  const pass = residuals.every((r) => !r.violated);
  return { pass, residuals };
}

/**
 * Rank pool summaries deterministically by a normalized quality heuristic.
 * Each summary: { id, size, diversity, novelty, qed, lipinski, docking, sas }.
 * Higher score = more decision-relevant. Ties broken by id (lexicographic).
 */
export function rankPoolSummaries(summaries) {
  if (!Array.isArray(summaries)) {
    throw new TypeError('summaries must be an array');
  }
  const scored = summaries.map((s, i) => {
    if (!isPlainObject(s)) {
      throw new TypeError(`summaries[${i}] must be an object`);
    }
    if (typeof s.id !== 'string' || s.id.length === 0) {
      throw new TypeError(`summaries[${i}].id must be a non-empty string`);
    }
    const num = (k) => {
      const v = s[k];
      if (v === undefined || v === null) return 0;
      assertFiniteNumber(v, `summaries[${i}].${k}`);
      return v;
    };
    const size = num('size');
    const diversity = num('diversity');
    const novelty = num('novelty');
    const qed = num('qed');
    const lipinski = num('lipinski');
    const docking = num('docking');
    const sas = num('sas');
    // Deterministic heuristic: reward size/diversity/novelty/qed/lipinski,
    // reward stronger (more negative) docking, penalize higher SAS.
    const score =
      size * 0.001 +
      diversity * 1.0 +
      novelty * 1.0 +
      qed * 1.0 +
      lipinski * 0.1 +
      -docking * 0.1 +
      -sas * 0.1;
    return { summary: s, score, id: s.id };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  return scored.map((x) => x.summary);
}

/**
 * Rank corrective entries by violation severity (sum of |negative residuals|)
 * plus recency (higher iteration = more recent). Deterministic tie-break by iteration then id.
 * Each entry: { id, iteration, residuals: [{residual}], ... }.
 */
export function rankCorrectiveEntries(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('entries must be an array');
  }
  const scored = entries.map((e, i) => {
    if (!isPlainObject(e)) {
      throw new TypeError(`entries[${i}] must be an object`);
    }
    if (typeof e.id !== 'string' || e.id.length === 0) {
      throw new TypeError(`entries[${i}].id must be a non-empty string`);
    }
    assertNonNegativeInteger(e.iteration, `entries[${i}].iteration`);
    if (!Array.isArray(e.residuals)) {
      throw new TypeError(`entries[${i}].residuals must be an array`);
    }
    let severity = 0;
    for (const r of e.residuals) {
      if (!isPlainObject(r)) {
        throw new TypeError(`entries[${i}].residuals items must be objects`);
      }
      assertFiniteNumber(r.residual, `entries[${i}].residuals[].residual`);
      if (r.residual < 0) severity += -r.residual;
    }
    const score = severity + e.iteration * 0.001;
    return { entry: e, score, iteration: e.iteration, id: e.id };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.iteration !== a.iteration) return b.iteration - a.iteration;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  return scored.map((x) => x.entry);
}

/**
 * Truncate a rendered string to a character budget, appending a marker when cut.
 */
export function truncateToBudget(text, budget) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  assertNonNegativeInteger(budget, 'budget');
  if (text.length <= budget) return text;
  if (budget === 0) return '';
  const marker = '…';
  if (budget <= marker.length) return marker.slice(0, budget);
  return text.slice(0, budget - marker.length) + marker;
}

function formatStatic(staticMem) {
  const lines = [];
  lines.push(`Target: ${staticMem.target}`);
  if (staticMem.pocketFile) lines.push(`Pocket file: ${staticMem.pocketFile}`);
  if (staticMem.pocketSummary) {
    lines.push(`Pocket summary: ${staticMem.pocketSummary}`);
  }
  lines.push('Requirements:');
  for (const r of staticMem.requirements) {
    lines.push(`- ${r.field} ${r.aggregator} ${r.comparator} ${r.threshold}`);
  }
  return lines.join('\n');
}

function formatDynamic(pools, actions) {
  const lines = [];
  lines.push('Selected pools:');
  if (pools.length === 0) {
    lines.push('- (none)');
  } else {
    for (const p of pools) {
      const parts = [`${p.id}`];
      if (p.size !== undefined) parts.push(`size=${p.size}`);
      if (p.diversity !== undefined) parts.push(`diversity=${p.diversity}`);
      if (p.novelty !== undefined) parts.push(`novelty=${p.novelty}`);
      if (p.qed !== undefined) parts.push(`qed=${p.qed}`);
      if (p.lipinski !== undefined) parts.push(`lipinski=${p.lipinski}`);
      if (p.docking !== undefined) parts.push(`docking=${p.docking}`);
      if (p.sas !== undefined) parts.push(`sas=${p.sas}`);
      lines.push(`- ${parts.join('; ')}`);
    }
  }
  lines.push('Recent actions:');
  if (actions.length === 0) {
    lines.push('- (none)');
  } else {
    for (const a of actions) {
      lines.push(`- iter ${a.iteration}: ${a.action} -> ${a.outcome}`);
    }
  }
  return lines.join('\n');
}

function formatCorrective(entries) {
  const lines = [];
  lines.push('Selected corrective entries:');
  if (entries.length === 0) {
    lines.push('- (none)');
  } else {
    for (const e of entries) {
      const failed = e.residuals
        .filter((r) => r.residual < 0)
        .map((r) => `${r.field}(${r.residual.toFixed(3)})`)
        .join(', ');
      lines.push(`- iter ${e.iteration} [${e.id}] failed: ${failed || '(none)'}`);
      if (e.repairHint) lines.push(`  repair: ${e.repairHint}`);
      if (e.actionBias) lines.push(`  bias: ${e.actionBias}`);
    }
  }
  return lines.join('\n');
}

/**
 * Select + compress + adapt the three channels into a single planner-facing state.
 * Pure function; deterministic.
 */
export function buildAgentState(state, budgets = DEFAULT_BUDGETS) {
  if (!isPlainObject(state)) {
    throw new TypeError('state must be an object');
  }
  const b = { ...DEFAULT_BUDGETS, ...(budgets || {}) };
  assertPositiveInteger(b.Kd, 'budgets.Kd');
  assertPositiveInteger(b.Wd, 'budgets.Wd');
  assertPositiveInteger(b.Kc, 'budgets.Kc');
  assertNonNegativeInteger(b.Bs, 'budgets.Bs');
  assertNonNegativeInteger(b.Bd, 'budgets.Bd');
  assertNonNegativeInteger(b.Bc, 'budgets.Bc');

  const staticMem = state.static;
  if (!isPlainObject(staticMem)) {
    throw new TypeError('state.static must be an object');
  }
  if (typeof staticMem.target !== 'string' || staticMem.target.length === 0) {
    throw new TypeError('state.static.target must be a non-empty string');
  }
  if (!Array.isArray(staticMem.requirements)) {
    throw new TypeError('state.static.requirements must be an array');
  }
  const normalizedReqs = staticMem.requirements.map(normalizeRequirement);

  const pools = Array.isArray(state.pools) ? state.pools : [];
  const actions = Array.isArray(state.actions) ? state.actions : [];
  const corrective = Array.isArray(state.corrective) ? state.corrective : [];

  const rankedPools = rankPoolSummaries(pools).slice(0, b.Kd);
  const recentActions = actions
    .slice()
    .sort((a, b2) => {
      if (b2.iteration !== a.iteration) return b2.iteration - a.iteration;
      return 0;
    })
    .slice(0, b.Wd)
    .sort((a, b2) => a.iteration - b2.iteration);
  const rankedCorrective = rankCorrectiveEntries(corrective).slice(0, b.Kc);

  const staticText = truncateToBudget(
    formatStatic({ ...staticMem, requirements: normalizedReqs }),
    b.Bs,
  );
  const dynamicText = truncateToBudget(formatDynamic(rankedPools, recentActions), b.Bd);
  const correctiveText = truncateToBudget(formatCorrective(rankedCorrective), b.Bc);

  return [
    '## Static memory',
    staticText,
    '## Dynamic descriptive memory',
    dynamicText,
    '## Corrective memory',
    correctiveText,
  ].join('\n');
}

/**
 * Create the in-memory store used by the plugin instance.
 */
export function createMemoryStore(initial = {}) {
  const state = {
    static: initial.static ?? { target: '', requirements: [] },
    pools: Array.isArray(initial.pools) ? initial.pools.slice() : [],
    actions: Array.isArray(initial.actions) ? initial.actions.slice() : [],
    corrective: Array.isArray(initial.corrective) ? initial.corrective.slice() : [],
  };
  return {
    getState() {
      return {
        static: state.static,
        pools: state.pools.slice(),
        actions: state.actions.slice(),
        corrective: state.corrective.slice(),
      };
    },
    setStatic(staticMem) {
      if (!isPlainObject(staticMem)) {
        throw new TypeError('staticMem must be an object');
      }
      state.static = staticMem;
    },
    addPool(pool) {
      if (!isPlainObject(pool)) {
        throw new TypeError('pool must be an object');
      }
      state.pools.push(pool);
    },
    addAction(action) {
      if (!isPlainObject(action)) {
        throw new TypeError('action must be an object');
      }
      state.actions.push(action);
    },
    addCorrective(entry) {
      if (!isPlainObject(entry)) {
        throw new TypeError('entry must be an object');
      }
      state.corrective.push(entry);
    },
    reset() {
      state.pools = [];
      state.actions = [];
      state.corrective = [];
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new TypeError('ctx.systemPrompt.context is required');
  }
  const budgets = { ...DEFAULT_BUDGETS };
  if (config && typeof config === 'object') {
    for (const k of Object.keys(DEFAULT_BUDGETS)) {
      if (config[k] !== undefined) {
        budgets[k] = config[k];
      }
    }
  }
  assertPositiveInteger(budgets.Kd, 'config.Kd');
  assertPositiveInteger(budgets.Wd, 'config.Wd');
  assertPositiveInteger(budgets.Kc, 'config.Kc');
  assertNonNegativeInteger(budgets.Bs, 'config.Bs');
  assertNonNegativeInteger(budgets.Bd, 'config.Bd');
  assertNonNegativeInteger(budgets.Bc, 'config.Bc');

  const store = createMemoryStore(config && config.initial ? config.initial : {});

  const service = {
    getState: store.getState,
    setStatic: store.setStatic,
    addPool: store.addPool,
    addAction: store.addAction,
    addCorrective: store.addCorrective,
    reset: store.reset,
    buildState() {
      return buildAgentState(store.getState(), budgets);
    },
    budgets: { ...budgets },
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  ctx.systemPrompt.context({
    name: `${PREFIX}State`,
    order: 900,
    text: () => {
      const s = store.getState();
      if (!s.static || typeof s.static.target !== 'string' || s.static.target.length === 0) {
        return '';
      }
      return buildAgentState(s, budgets);
    },
  });

  return service;
}

export default { name, inject, apply };
