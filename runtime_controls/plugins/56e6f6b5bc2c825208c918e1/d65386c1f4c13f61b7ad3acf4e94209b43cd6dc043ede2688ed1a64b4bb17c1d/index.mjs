// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'medzero-controlled-knowledge-accumulation';
export const inject = ['systemPrompt'];

const PREFIX = 'medzero-cka';
const SERVICE = `${PREFIX}Store`;
const CONTEXT_NAME = `${PREFIX}-knowledge`;
const DEFAULT_SMIN = 0.3;
const DEFAULT_SMAX = 0.8;

function fail(msg) {
  throw new TypeError(msg);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeTriplet(t) {
  if (!isPlainObject(t)) fail('triplet must be an object');
  const head = t.head;
  const relation = t.relation;
  const tail = t.tail;
  if (typeof head !== 'string' || head.trim() === '') fail('triplet.head must be a non-empty string');
  if (typeof relation !== 'string' || relation.trim() === '') fail('triplet.relation must be a non-empty string');
  if (typeof tail !== 'string' || tail.trim() === '') fail('triplet.tail must be a non-empty string');
  return {
    head: head.trim(),
    relation: relation.trim(),
    tail: tail.trim(),
    source: typeof t.source === 'string' ? t.source : undefined,
  };
}

export function tripletKey(t) {
  const n = normalizeTriplet(t);
  return `${n.head}\u0000${n.relation}\u0000${n.tail}`;
}

// Option-level agreement score, Eq. (6): max_j n_j / n_valid, 0 when no valid mapping.
export function agreementScore(mappedOptions) {
  if (!Array.isArray(mappedOptions)) fail('mappedOptions must be an array');
  const counts = new Map();
  let valid = 0;
  for (const m of mappedOptions) {
    if (m === null || m === undefined || m === '') continue;
    if (typeof m !== 'string') fail('mapped option must be a string, null or empty');
    valid += 1;
    counts.set(m, (counts.get(m) || 0) + 1);
  }
  if (valid === 0) return { score: 0, validCount: 0, majority: null };
  let best = null;
  let bestCount = -1;
  for (const [opt, c] of counts) {
    if (c > bestCount) {
      best = opt;
      bestCount = c;
    }
  }
  return { score: bestCount / valid, validCount: valid, majority: best };
}

// Frontier band membership, Eq. (11): at least one valid mapping and smin <= s <= smax.
export function frontierBand(mappedOptions, smin = DEFAULT_SMIN, smax = DEFAULT_SMAX) {
  if (typeof smin !== 'number' || typeof smax !== 'number') fail('smin/smax must be numbers');
  if (!(smin >= 0 && smax <= 1 && smin <= smax)) fail('require 0 <= smin <= smax <= 1');
  const { score, validCount } = agreementScore(mappedOptions);
  const inBand = validCount > 0 && score >= smin && score <= smax;
  return { inBand, score, validCount };
}

// Deduplicate triplets preserving first-seen order, Eq. (12).
export function dedupTriplets(triplets) {
  if (!Array.isArray(triplets)) fail('triplets must be an array');
  const seen = new Set();
  const out = [];
  for (const t of triplets) {
    const key = tripletKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalizeTriplet(t));
  }
  return out;
}

// Causal visibility, Eq. (9): base + committed temp entries with index < current step.
export function causalVisible(base, committedTemp, currentStep) {
  if (!Array.isArray(base)) fail('base must be an array');
  if (!Array.isArray(committedTemp)) fail('committedTemp must be an array');
  if (!Number.isInteger(currentStep) || currentStep < 0) fail('currentStep must be a non-negative integer');
  const visible = [];
  for (const t of base) visible.push(normalizeTriplet(t));
  for (const entry of committedTemp) {
    if (!isPlainObject(entry)) fail('committedTemp entries must be objects with step and triplets');
    if (!Number.isInteger(entry.step) || entry.step < 0) fail('committedTemp.step must be a non-negative integer');
    if (!Array.isArray(entry.triplets)) fail('committedTemp.triplets must be an array');
    if (entry.step >= currentStep) continue;
    for (const t of entry.triplets) visible.push(normalizeTriplet(t));
  }
  return visible;
}

// Post-optimization curation pass, Eq. (11)+(12): keep in-band samples, dedup their triplets.
export function curateCandidates(candidates, smin = DEFAULT_SMIN, smax = DEFAULT_SMAX) {
  if (!Array.isArray(candidates)) fail('candidates must be an array');
  const retained = [];
  const triplets = [];
  for (const c of candidates) {
    if (!isPlainObject(c)) fail('candidate must be an object');
    if (!Array.isArray(c.mappedOptions)) fail('candidate.mappedOptions must be an array');
    if (!Array.isArray(c.triplets)) fail('candidate.triplets must be an array');
    const band = frontierBand(c.mappedOptions, smin, smax);
    if (!band.inBand) continue;
    retained.push({ id: c.id, score: band.score, validCount: band.validCount });
    for (const t of c.triplets) triplets.push(t);
  }
  return { retained, triplets: dedupTriplets(triplets) };
}

function digestOf(triplets) {
  const h = createHash('sha256');
  for (const t of triplets) h.update(tripletKey(t));
  return h.digest('hex').slice(0, 16);
}

export function createStore(config = {}) {
  const smin = typeof config.smin === 'number' ? config.smin : DEFAULT_SMIN;
  const smax = typeof config.smax === 'number' ? config.smax : DEFAULT_SMAX;
  if (!(smin >= 0 && smax <= 1 && smin <= smax)) fail('config requires 0 <= smin <= smax <= 1');
  const maxPromptEntries = Number.isInteger(config.maxPromptEntries) && config.maxPromptEntries > 0
    ? config.maxPromptEntries
    : 12;

  // G0: caller-provided base medical KG. G_pers: curated persistent generated KG.
  const base = [];
  const baseKeys = new Set();
  const persistent = [];
  const persistentKeys = new Set();
  // G_tmp: committed exploratory triplets, one bucket per optimization step.
  let temp = [];
  let step = 0;
  let round = 0;
  let lastCuration = null;

  function tempCount() {
    return temp.reduce((n, e) => n + e.triplets.length, 0);
  }

  function addBase(triplets) {
    if (!Array.isArray(triplets)) fail('base triplets must be an array');
    for (const t of dedupTriplets(triplets)) {
      const key = tripletKey(t);
      if (baseKeys.has(key)) continue;
      baseKeys.add(key);
      base.push(t);
    }
  }

  function beginRound() {
    round += 1;
    step = 0;
    temp = [];
    return round;
  }

  // Record the triplets generated while processing the current step, then advance.
  // They therefore become visible from the *next* step onwards (Eq. 9, j < i).
  function commitTemp(triplets) {
    if (!Array.isArray(triplets)) fail('temp triplets must be an array');
    const normalized = dedupTriplets(triplets);
    temp.push({ step, triplets: normalized });
    step += 1;
    return { step: step - 1, count: normalized.length };
  }

  // Retrieval-visible set, Eq. (13) extended with the causal temp window (Eq. 9):
  // G0 ∪ G_pers ∪ { temp_j : j < step }. Cross-layer duplicates collapse to the
  // first-seen representative so a triplet admitted twice is still read once.
  function visibleNow() {
    const out = [];
    const seen = new Set();
    const push = (t) => {
      const key = tripletKey(t);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(normalizeTriplet(t));
    };
    for (const t of base) push(t);
    for (const t of persistent) push(t);
    for (const entry of temp) {
      if (entry.step >= step) continue;
      for (const t of entry.triplets) push(t);
    }
    return out;
  }

  function discardTemp() {
    const dropped = tempCount();
    temp = [];
    step = 0;
    return dropped;
  }

  function curate(candidates) {
    const result = curateCandidates(candidates, smin, smax);
    let added = 0;
    for (const t of result.triplets) {
      const key = tripletKey(t);
      if (persistentKeys.has(key)) continue;
      persistentKeys.add(key);
      persistent.push(t);
      added += 1;
    }
    lastCuration = {
      round,
      retained: result.retained.length,
      added,
      digest: digestOf(result.triplets),
    };
    return lastCuration;
  }

  function snapshot() {
    return {
      round,
      step,
      baseCount: base.length,
      tempCount: tempCount(),
      persistentCount: persistent.length,
      visibleCount: visibleNow().length,
      lastCuration,
    };
  }

  function renderContext() {
    const rows = [];
    const seen = new Set();
    const pushRow = (t, layer) => {
      const key = tripletKey(t);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ triplet: t, layer });
    };
    for (const t of base) pushRow(t, 'base');
    for (const t of persistent) pushRow(t, 'persistent');
    for (const entry of temp) {
      if (entry.step >= step) continue;
      for (const t of entry.triplets) pushRow(t, `temp step ${entry.step}`);
    }

    const lines = [];
    lines.push(`round=${round} step=${step} base=${base.length} temp=${tempCount()} persistent=${persistent.length}`);
    lines.push(`frontier band=[${smin},${smax}]`);
    if (rows.length === 0) {
      lines.push('visible knowledge: (empty)');
    } else {
      lines.push('visible knowledge (base ∪ persistent ∪ committed temp with step < current):');
      for (const row of rows.slice(0, maxPromptEntries)) {
        const { head, relation, tail } = row.triplet;
        lines.push(`- ${head} | ${relation} | ${tail} [${row.layer}]`);
      }
      if (rows.length > maxPromptEntries) lines.push(`- ... ${rows.length - maxPromptEntries} more not shown`);
    }
    if (persistent.length > 0) {
      lines.push(`persistent curated knowledge: ${persistent.length} triplet(s) admitted by the post-optimization frontier-band pass (marked persistent above).`);
    }
    lines.push('rule: entries generated in the current step are not evidence for that step; committed temp entries become visible from the next step; the temp layer is discarded at round end, while curated persistent knowledge stays retrieval-visible with the base layer.');
    return lines.join('\n');
  }

  return {
    addBase,
    beginRound,
    commitTemp,
    visibleNow,
    discardTemp,
    curate,
    snapshot,
    renderContext,
    get persistent() {
      return persistent.slice();
    },
  };
}

// One store per applied scope. Re-applying the module (e.g. host load plus a
// self-check that reuses the same ctx) must not register the prompt context twice.
const appliedStores = new WeakMap();

function existingStore(ctx) {
  if (typeof ctx.reflect !== 'object' || ctx.reflect === null) return undefined;
  if (typeof ctx.reflect.get !== 'function') return undefined;
  const found = ctx.reflect.get(SERVICE);
  if (found !== null && typeof found === 'object' && typeof found.renderContext === 'function') return found;
  return undefined;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    fail('ctx.systemPrompt.context is required for contextMemory role');
  }
  const reused = appliedStores.get(ctx) || existingStore(ctx);
  if (reused) {
    appliedStores.set(ctx, reused);
    return reused;
  }
  const store = createStore(config);
  const dispose = ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 40,
    text: () => store.renderContext(),
  });
  if (typeof ctx.effect === 'function' && typeof dispose === 'function') {
    ctx.effect(() => dispose);
  }
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE, store);
  }
  appliedStores.set(ctx, store);
  return store;
}