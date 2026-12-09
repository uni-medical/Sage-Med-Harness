// LOCKED: false
// LOCKED: false
import { Buffer } from 'node:buffer';

export const name = 'biodiscovery-round-context';
export const inject = ['systemPrompt'];

const PREFIX = 'biodiscovery-round-context';
const CONTEXT_NAME = `${PREFIX}:memory`;
const DEFAULT_CHAR_BUDGET = 6000;
const DEFAULT_MAX_RECENT_OBS = 200;
const DEFAULT_INVALID_STREAK_THRESHOLD = 3;

// ---------- pure helpers ----------

export function normalizeGene(gene) {
  if (typeof gene !== 'string') return null;
  const g = gene.trim().toUpperCase();
  if (!g) return null;
  if (!/^[A-Z0-9][A-Z0-9.\-]*$/.test(g)) return null;
  return g;
}

export function normalizeScore(score) {
  if (typeof score === 'number') {
    return Number.isFinite(score) ? score : null;
  }
  if (typeof score === 'string') {
    const t = score.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function makeObservation(gene, score, round) {
  const g = normalizeGene(gene);
  const s = normalizeScore(score);
  if (g === null || s === null) return null;
  const r = Number.isInteger(round) && round >= 0 ? round : 0;
  return { gene: g, score: s, round: r };
}

export function summarizeObservations(observations) {
  const list = Array.isArray(observations) ? observations : [];
  const n = list.length;
  if (n === 0) {
    return { count: 0, hits: 0, mean: 0, min: 0, max: 0, rounds: 0 };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  let hits = 0;
  const rounds = new Set();
  for (const o of list) {
    sum += o.score;
    if (o.score < min) min = o.score;
    if (o.score > max) max = o.score;
    if (o.score > 0) hits += 1;
    rounds.add(o.round);
  }
  return {
    count: n,
    hits,
    mean: sum / n,
    min,
    max,
    rounds: rounds.size,
  };
}

// Deterministic budgeted selection: keep newest observations first, fold the rest.
export function selectObservationsWithinBudget(observations, charBudget, maxRecent) {
  const list = Array.isArray(observations) ? observations.slice() : [];
  const budget = Number.isFinite(charBudget) && charBudget > 0 ? charBudget : DEFAULT_CHAR_BUDGET;
  const cap = Number.isInteger(maxRecent) && maxRecent > 0 ? maxRecent : DEFAULT_MAX_RECENT_OBS;
  // newest first by round then insertion order
  const indexed = list.map((o, i) => ({ o, i }));
  indexed.sort((a, b) => {
    if (b.o.round !== a.o.round) return b.o.round - a.o.round;
    return b.i - a.i;
  });
  const kept = [];
  const folded = [];
  let used = 0;
  for (const { o } of indexed) {
    const line = `${o.gene}:${o.score.toFixed(6)}`;
    const cost = line.length + 2;
    if (kept.length < cap && used + cost <= budget) {
      kept.push(o);
      used += cost;
    } else {
      folded.push(o);
    }
  }
  // restore chronological order for kept
  kept.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round;
    return 0;
  });
  return { kept, folded, usedChars: used, budget };
}

// Round-robin across pathway buckets to maximize diversity.
export function diversifyByBucket(candidates, bucketOf, limit) {
  const list = Array.isArray(candidates) ? candidates : [];
  const cap = Number.isInteger(limit) && limit > 0 ? limit : list.length;
  const buckets = new Map();
  for (const c of list) {
    const g = normalizeGene(c);
    if (g === null) continue;
    const b = typeof bucketOf === 'function' ? bucketOf(g) : 'default';
    const key = typeof b === 'string' && b ? b : 'default';
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(g);
  }
  const keys = Array.from(buckets.keys()).sort();
  const out = [];
  let progress = true;
  while (out.length < cap && progress) {
    progress = false;
    for (const k of keys) {
      const arr = buckets.get(k);
      if (arr.length > 0) {
        out.push(arr.shift());
        progress = true;
        if (out.length >= cap) break;
      }
    }
  }
  return out;
}

export function excludeTested(candidates, testedGenes) {
  const tested = new Set();
  for (const g of Array.isArray(testedGenes) ? testedGenes : []) {
    const n = normalizeGene(g);
    if (n !== null) tested.add(n);
  }
  const out = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    const n = normalizeGene(c);
    if (n !== null && !tested.has(n)) out.push(n);
  }
  return out;
}

// ---------- stateful store ----------

export function createMemoryStore(config = {}) {
  const charBudget = Number.isFinite(config.charBudget) && config.charBudget > 0
    ? config.charBudget
    : DEFAULT_CHAR_BUDGET;
  const maxRecent = Number.isInteger(config.maxRecentObservations) && config.maxRecentObservations > 0
    ? config.maxRecentObservations
    : DEFAULT_MAX_RECENT_OBS;
  const invalidThreshold = Number.isInteger(config.invalidStreakThreshold) && config.invalidStreakThreshold > 0
    ? config.invalidStreakThreshold
    : DEFAULT_INVALID_STREAK_THRESHOLD;

  const state = {
    taskDescription: '',
    observations: [],
    literature: [],
    candidatePool: [],
    bucketOf: () => 'default',
    invalidStreak: 0,
    round: 0,
    charBudget,
    maxRecent,
    invalidThreshold,
  };

  function setTask(description) {
    state.taskDescription = typeof description === 'string' ? description : '';
  }

  function addObservations(entries, round) {
    const r = Number.isInteger(round) && round >= 0 ? round : state.round;
    const added = [];
    for (const e of Array.isArray(entries) ? entries : []) {
      const obs = makeObservation(e && e.gene, e && e.score, r);
      if (obs) {
        state.observations.push(obs);
        added.push(obs);
      }
    }
    return added;
  }

  function addLiterature(summary) {
    if (typeof summary !== 'string') return false;
    const t = summary.trim();
    if (!t) return false;
    state.literature.push(t);
    return true;
  }

  function setCandidatePool(genes, bucketFn) {
    state.candidatePool = Array.isArray(genes) ? genes.slice() : [];
    state.bucketOf = typeof bucketFn === 'function' ? bucketFn : () => 'default';
  }

  function recordSelection(selectedGenes, validGenes) {
    const valid = new Set();
    for (const g of Array.isArray(validGenes) ? validGenes : []) {
      const n = normalizeGene(g);
      if (n !== null) valid.add(n);
    }
    const tested = new Set(state.observations.map((o) => o.gene));
    let anyInvalid = false;
    for (const g of Array.isArray(selectedGenes) ? selectedGenes : []) {
      const n = normalizeGene(g);
      if (n === null || tested.has(n) || (valid.size > 0 && !valid.has(n))) {
        anyInvalid = true;
        break;
      }
    }
    if (anyInvalid) state.invalidStreak += 1;
    else state.invalidStreak = 0;
    return state.invalidStreak;
  }

  function advanceRound() {
    state.round += 1;
    return state.round;
  }

  function shouldInjectCandidates() {
    return state.invalidStreak >= state.invalidThreshold;
  }

  function buildContextText() {
    const lines = [];
    lines.push('## Task');
    lines.push(state.taskDescription || '(no task description provided)');
    lines.push('');

    const tested = state.observations.map((o) => o.gene);
    const sel = selectObservationsWithinBudget(state.observations, state.charBudget, state.maxRecent);
    lines.push('## Observations (recent)');
    if (sel.kept.length === 0) {
      lines.push('(none)');
    } else {
      for (const o of sel.kept) {
        lines.push(`- ${o.gene}: ${o.score.toFixed(6)} (round ${o.round})`);
      }
    }
    if (sel.folded.length > 0) {
      const s = summarizeObservations(sel.folded);
      lines.push('');
      lines.push('## Observations (folded summary)');
      lines.push(
        `- count=${s.count} hits=${s.hits} mean=${s.mean.toFixed(6)} min=${s.min.toFixed(6)} max=${s.max.toFixed(6)} rounds=${s.rounds}`
      );
    }
    lines.push('');

    lines.push('## Literature summaries');
    if (state.literature.length === 0) {
      lines.push('(none)');
    } else {
      for (const l of state.literature) {
        lines.push(`- ${l}`);
      }
    }
    lines.push('');

    if (shouldInjectCandidates()) {
      const remaining = excludeTested(state.candidatePool, tested);
      const diverse = diversifyByBucket(remaining, state.bucketOf, 64);
      lines.push('## Candidate genes (diversity summary)');
      lines.push(
        `- invalidStreak=${state.invalidStreak} threshold=${state.invalidThreshold}`
      );
      if (diverse.length === 0) {
        lines.push('(no remaining candidates)');
      } else {
        lines.push(`- ${diverse.join(', ')}`);
      }
    }

    return lines.join('\n');
  }

  return {
    state,
    setTask,
    addObservations,
    addLiterature,
    setCandidatePool,
    recordSelection,
    advanceRound,
    shouldInjectCandidates,
    buildContextText,
  };
}

// ---------- plugin apply ----------

export function apply(ctx, config = {}) {
  if (!ctx || !ctx.systemPrompt || typeof ctx.systemPrompt.context !== 'function') {
    throw new Error(`${PREFIX}: ctx.systemPrompt.context is required`);
  }
  const store = createMemoryStore(config);

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 50,
    text: () => store.buildContextText(),
  });

  const service = {
    setTask: store.setTask,
    addObservations: store.addObservations,
    addLiterature: store.addLiterature,
    setCandidatePool: store.setCandidatePool,
    recordSelection: store.recordSelection,
    advanceRound: store.advanceRound,
    shouldInjectCandidates: store.shouldInjectCandidates,
    buildContextText: store.buildContextText,
    snapshot: () => ({
      round: store.state.round,
      observations: store.state.observations.slice(),
      literature: store.state.literature.slice(),
      invalidStreak: store.state.invalidStreak,
    }),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}:memory`, service);
  }

  return service;
}
