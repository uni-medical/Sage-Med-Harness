// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hypoevolve-lineage-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'hypoevolveLineage';
const SERVICE_NAME = `${PREFIX}Store`;
const CONTEXT_NAME = `${PREFIX}Population`;
/**
 * Ownership marker for the published service. It lets a repeated `apply` on
 * the same profile recognise its own earlier registration and stay idempotent,
 * while a service published by any other plugin is never adopted silently.
 */
const OWNER = Symbol.for('dsh-med.hypoevolve.lineage-store');
const OPERATORS = new Set([
  'initial',
  'crossover:combination',
  'crossover:inspiration',
  'mutation:drug-substitution',
  'mutation:out-of-box',
  'carried-forward',
]);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertFiniteNumber(v, label) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function normalizeText(text) {
  if (text === undefined || text === null) return {};
  if (!isPlainObject(text)) throw new TypeError('text must be a plain object');
  const out = {};
  for (const key of ['title', 'summary', 'hypothesis', 'rationale']) {
    const v = text[key];
    if (v === undefined) continue;
    if (typeof v !== 'string') throw new TypeError(`text.${key} must be a string`);
    out[key] = v;
  }
  return Object.freeze(out);
}

function normalizeParents(parents) {
  if (parents === undefined || parents === null) return Object.freeze([]);
  if (!Array.isArray(parents)) throw new TypeError('parents must be an array');
  const out = [];
  for (const p of parents) {
    if (!isNonEmptyString(p)) throw new TypeError('parent id must be a non-empty string');
    if (!out.includes(p)) out.push(p);
  }
  return Object.freeze(out);
}

function normalizeOperator(operator) {
  if (operator === undefined || operator === null) return 'initial';
  if (!isNonEmptyString(operator)) throw new TypeError('operator must be a non-empty string');
  if (!OPERATORS.has(operator)) throw new TypeError(`unknown operator: ${operator}`);
  return operator;
}

function normalizeGeneration(generation) {
  if (generation === undefined || generation === null) return 0;
  if (!Number.isInteger(generation) || generation < 0) {
    throw new TypeError('generation must be a non-negative integer');
  }
  return generation;
}

/**
 * Build one immutable hypothesis record from raw input fields. Values are
 * validated at this boundary; the returned object and its nested text/parents
 * are frozen so a record cannot drift once it enters a pool or the store.
 */
function freezeRecord(input) {
  const record = {
    id: input.id,
    text: normalizeText(input.text),
    parents: normalizeParents(input.parents),
    operator: normalizeOperator(input.operator),
    generation: normalizeGeneration(input.generation),
    fitness: null,
  };
  if (input.fitness !== undefined && input.fitness !== null) {
    assertFiniteNumber(input.fitness, 'fitness');
    record.fitness = input.fitness;
  }
  return Object.freeze(record);
}

/**
 * Create an immutable hypothesis record. Returns a frozen object.
 */
export function createRecord(input = {}) {
  if (!isPlainObject(input)) throw new TypeError('record input must be a plain object');
  const id = isNonEmptyString(input.id) ? input.id : randomUUID();
  return freezeRecord({ ...input, id });
}

/**
 * Pool records preserving distinct identities. Deduplicates by id only;
 * identical text with different ids is kept as separate entries.
 */
export function poolRecords(...groups) {
  const seen = new Set();
  const out = [];
  for (const group of groups) {
    if (group === undefined || group === null) continue;
    if (!Array.isArray(group)) throw new TypeError('poolRecords expects arrays');
    for (const rec of group) {
      if (!rec || typeof rec !== 'object' || !isNonEmptyString(rec.id)) {
        throw new TypeError('each record must have a non-empty id');
      }
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec);
    }
  }
  return out;
}

/**
 * Attach fitness to a record, returning a new frozen record.
 */
export function withFitness(record, fitness) {
  if (!record || !isNonEmptyString(record.id)) throw new TypeError('record with id required');
  assertFiniteNumber(fitness, 'fitness');
  return Object.freeze({ ...record, fitness });
}

/**
 * Select top-mu records by fitness descending. Ties broken by id for determinism.
 */
export function topMu(records, mu) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  if (!Number.isInteger(mu) || mu < 0) throw new TypeError('mu must be a non-negative integer');
  const scored = records.filter((r) => r && typeof r.fitness === 'number' && Number.isFinite(r.fitness));
  scored.sort((a, b) => {
    if (b.fitness !== a.fitness) return b.fitness - a.fitness;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return scored.slice(0, mu);
}

/**
 * Trace lineage: return all ancestors of a record id from a record map.
 */
export function lineageOf(recordsById, id) {
  if (!(recordsById instanceof Map)) throw new TypeError('recordsById must be a Map');
  if (!isNonEmptyString(id)) throw new TypeError('id must be a non-empty string');
  const visited = new Set();
  const order = [];
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const rec = recordsById.get(cur);
    if (!rec) continue;
    order.push(cur);
    for (const p of rec.parents) stack.push(p);
  }
  return order;
}

function meanOf(values) {
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function meanAndSd(values) {
  const mean = meanOf(values);
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return { mean, sd: Math.sqrt(variance) };
}

/**
 * Calibrate fitness scale. The initial fit sets mean=50, spread=60 and thereby
 * fixes the multiplier `a` for the run. Later fits must reuse that same `a` and
 * only move the offset `b`, so scores stay on one within-run reference scale.
 *
 * Later fits therefore require the initial scale, passed either as the
 * `initialSd` returned by the initial calibration or as the raw
 * `initialStrengths` of generation 0. Recomputing `a` from the current pool
 * would silently re-scale every surviving candidate mid-run, so it is refused.
 *
 * Returns `{a, b, initialSd}`; pass `initialSd` to the next calibration call.
 */
export function calibrateFitness({
  strengths,
  previousScores,
  initialSd,
  initialStrengths,
  initialMean = 50,
  initialSpread = 60,
} = {}) {
  if (!Array.isArray(strengths) || strengths.length === 0) {
    throw new TypeError('strengths must be a non-empty array');
  }
  for (const s of strengths) assertFiniteNumber(s, 'strength');
  assertFiniteNumber(initialMean, 'initialMean');
  assertFiniteNumber(initialSpread, 'initialSpread');
  if (initialSpread <= 0) throw new RangeError('initialSpread must be positive');

  const { mean, sd } = meanAndSd(strengths);

  if (!previousScores || previousScores.length === 0) {
    const a = sd > 0 ? initialSpread / sd : 0;
    const b = initialMean - a * mean;
    return { a, b, initialSd: sd };
  }

  if (!Array.isArray(previousScores)) throw new TypeError('previousScores must be an array');
  for (const s of previousScores) assertFiniteNumber(s, 'previousScore');

  let retainedSd = initialSd;
  if (retainedSd === undefined || retainedSd === null) {
    if (!Array.isArray(initialStrengths) || initialStrengths.length === 0) {
      throw new TypeError('later calibration requires the initial scale: pass initialSd or initialStrengths');
    }
    for (const s of initialStrengths) assertFiniteNumber(s, 'initialStrength');
    retainedSd = meanAndSd(initialStrengths).sd;
  }
  assertFiniteNumber(retainedSd, 'initialSd');
  if (retainedSd < 0) throw new RangeError('initialSd must be non-negative');

  // Retain the multiplier fixed by the initial fit; only the offset moves.
  const a = retainedSd > 0 ? initialSpread / retainedSd : 0;
  const b = meanOf(previousScores) - a * mean;
  return { a, b, initialSd: retainedSd };
}

/**
 * Apply calibration to strengths, returning scores.
 */
export function applyCalibration(strengths, { a, b } = {}) {
  if (!Array.isArray(strengths)) throw new TypeError('strengths must be an array');
  assertFiniteNumber(a, 'a');
  assertFiniteNumber(b, 'b');
  return strengths.map((s) => {
    assertFiniteNumber(s, 'strength');
    return a * s + b;
  });
}

/**
 * Summarize a population for prompt injection.
 */
export function summarizePopulation(records, { maxItems = 12 } = {}) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  if (!Number.isInteger(maxItems) || maxItems < 0) throw new TypeError('maxItems must be a non-negative integer');
  const sorted = [...records].sort((x, y) => {
    const fx = typeof x.fitness === 'number' ? x.fitness : -Infinity;
    const fy = typeof y.fitness === 'number' ? y.fitness : -Infinity;
    if (fy !== fx) return fy - fx;
    return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
  });
  const lines = [];
  for (const rec of sorted.slice(0, maxItems)) {
    const title = rec.text && rec.text.title ? rec.text.title : '(untitled)';
    const fit = typeof rec.fitness === 'number' ? rec.fitness.toFixed(2) : 'n/a';
    lines.push(`- [${rec.id}] gen=${rec.generation} op=${rec.operator} fit=${fit} parents=${rec.parents.join(',') || 'none'} :: ${title}`);
  }
  return lines.join('\n');
}

/**
 * Create the lineage memory store. Records are kept for every generation and
 * deduplicated by id only; the store owns frozen snapshots, so later mutation
 * of a caller's object cannot rewrite history.
 */
export function createLineageStore() {
  const records = new Map();
  const generations = new Map();

  function add(record) {
    if (!isPlainObject(record) || !isNonEmptyString(record.id)) {
      throw new TypeError('record with id required');
    }
    if (records.has(record.id)) throw new Error(`duplicate record id: ${record.id}`);
    const stored = freezeRecord(record);
    records.set(stored.id, stored);
    const gen = stored.generation;
    if (!generations.has(gen)) generations.set(gen, []);
    generations.get(gen).push(stored.id);
    // Return the caller's own object so callers can chain on their input; the
    // store keeps an independent frozen snapshot.
    return record;
  }

  function get(id) {
    return records.get(id);
  }

  function all() {
    return [...records.values()];
  }

  function byGeneration(gen) {
    const ids = generations.get(gen) || [];
    return ids.map((id) => records.get(id)).filter(Boolean);
  }

  function lineage(id) {
    return lineageOf(records, id);
  }

  function size() {
    return records.size;
  }

  function top(mu) {
    return topMu(all(), mu);
  }

  return { add, get, all, byGeneration, lineage, size, top };
}

/**
 * Look up a service this module published earlier in the same profile.
 * `strict` only returns implementations whose fiber is currently active.
 */
function publishedBySelf(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  let existing;
  try {
    existing = reflect.get(SERVICE_NAME);
  } catch {
    return undefined;
  }
  if (!existing) return undefined;
  return existing[OWNER] === true ? existing : false;
}

/**
 * DSH plugin apply. Publishes the lineage store service and the population
 * prompt context. Re-applying in the same profile is idempotent and reuses the
 * service already published by this plugin.
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');

  const existing = publishedBySelf(ctx);
  if (existing === false) {
    throw new Error(`service "${SERVICE_NAME}" is already published by another plugin`);
  }
  if (existing) return existing;

  const store = createLineageStore();
  const maxItems = Number.isInteger(config.maxItems) && config.maxItems >= 0 ? config.maxItems : 12;

  const service = {
    add: (record) => store.add(record),
    get: (id) => store.get(id),
    all: () => store.all(),
    byGeneration: (gen) => store.byGeneration(gen),
    lineage: (id) => store.lineage(id),
    size: () => store.size(),
    top: (mu) => store.top(mu),
    summarize: () => summarizePopulation(store.all(), { maxItems }),
  };
  Object.defineProperty(service, OWNER, { value: true });
  Object.freeze(service);

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 40,
      // Records are free text: never let `{{...}}` in a hypothesis be resolved
      // as a prompt variable, and re-read the store on every assembly so the
      // injected snapshot always reflects the current population.
      interpolate: false,
      text: () => {
        const all = store.all();
        if (all.length === 0) return 'Hypothesis lineage memory: empty population.';
        return `Hypothesis lineage memory (${all.length} records):\n${summarizePopulation(all, { maxItems })}`;
      },
    });
  }

  return service;
}