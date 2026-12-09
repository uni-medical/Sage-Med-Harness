// LOCKED: false
import { randomUUID } from 'node:crypto';

const PREFIX = 'pathloop-orchestrator';
const DEFAULT_MAX_ITERATIONS = 3;
const DEFAULT_TOP_K = 3;

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertPlainObject(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be a plain object`);
  }
}

function assertNonNegativeInteger(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return 0;
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return 0;
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

function termOverlapScore(queryTokens, entryTokens) {
  if (queryTokens.length === 0 || entryTokens.length === 0) return 0;
  const set = new Set(entryTokens);
  let hits = 0;
  for (const t of queryTokens) {
    if (set.has(t)) hits += 1;
  }
  return hits / queryTokens.length;
}

/**
 * Retrieve top-K memory entries for a given memory level.
 * Pure function: no I/O, deterministic given inputs.
 */
export function retrieveMemories({ query, memories, level, topK = DEFAULT_TOP_K }) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(memories)) {
    throw new TypeError('memories must be an array');
  }
  assertNonEmptyString(level, 'level');
  assertNonNegativeInteger(topK, 'topK');
  const queryTokens = tokenize(query);
  const scored = [];
  for (const m of memories) {
    if (m === null || typeof m !== 'object') continue;
    if (m.level !== level) continue;
    const text = typeof m.text === 'string' ? m.text : '';
    const entryTokens = tokenize(text);
    const lexical = termOverlapScore(queryTokens, entryTokens);
    const embedding = Array.isArray(m.embedding) ? m.embedding : null;
    const queryEmbedding = Array.isArray(m.queryEmbedding) ? m.queryEmbedding : null;
    const semantic = embedding && queryEmbedding ? cosineSimilarity(queryEmbedding, embedding) : 0;
    const score = 0.5 * lexical + 0.5 * semantic;
    scored.push({ id: m.id, level, text, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.id).localeCompare(String(b.id));
  });
  return scored.slice(0, topK);
}

/**
 * Build a structured plan from query, modalities and retrieved memory.
 * Each step is a key-value pair {key, value}.
 */
export function buildPlan({ query, modalities, retrieved, maxSteps = 8 }) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(modalities)) {
    throw new TypeError('modalities must be an array');
  }
  if (!Array.isArray(retrieved)) {
    throw new TypeError('retrieved must be an array');
  }
  assertNonNegativeInteger(maxSteps, 'maxSteps');
  const steps = [];
  const hasWsi = modalities.includes('wsi');
  const hasOmics = modalities.includes('omics');
  if (hasWsi) {
    steps.push({ key: 'slide_level_scan', value: 'downsample to 2.5x and compute slide embedding' });
    steps.push({ key: 'patch_level_screen', value: 'partition into 10x patches and rank by representativeness' });
  }
  if (hasOmics) {
    steps.push({ key: 'omics_intent', value: 'project omics to morphological intent vector' });
  }
  if (hasWsi && hasOmics) {
    steps.push({ key: 'cross_modal_intersection', value: 'intersect visual candidates with omics-guided candidates' });
  }
  if (hasWsi) {
    steps.push({ key: 'pixel_level_review', value: 'magnify selected ROIs to 20x for fine-grained review' });
  }
  steps.push({ key: 'draft_report', value: 'produce draft diagnostic report from collected evidence' });
  for (const r of retrieved) {
    if (steps.length >= maxSteps) break;
    if (r && typeof r.text === 'string' && r.text.length > 0) {
      steps.push({ key: `memory_hint_${r.id}`, value: r.text });
    }
  }
  return steps.slice(0, maxSteps);
}

/**
 * Execute plan steps sequentially. Each step is recorded with status.
 * A step executor may be provided; otherwise steps are recorded as 'planned'.
 */
export function executePlan({ plan, stepExecutor }) {
  if (!Array.isArray(plan)) {
    throw new TypeError('plan must be an array');
  }
  if (stepExecutor !== undefined && typeof stepExecutor !== 'function') {
    throw new TypeError('stepExecutor must be a function when provided');
  }
  const records = [];
  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    if (step === null || typeof step !== 'object') {
      throw new TypeError(`plan[${i}] must be an object`);
    }
    assertNonEmptyString(step.key, `plan[${i}].key`);
    let status = 'planned';
    let output = null;
    if (typeof stepExecutor === 'function') {
      try {
        output = stepExecutor(step, i);
        status = 'done';
      } catch (err) {
        status = 'failed';
        output = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    records.push({ index: i, key: step.key, value: step.value, status, output });
  }
  return records;
}

/**
 * Judge a draft report against a knowledge base.
 * Returns {verdict: 'pass'|'revise', feedback, matchedId, score}.
 */
export function judgeDraft({ draft, knowledgeBase, routeThreshold = 0.5, margin = 0.1 }) {
  assertNonEmptyString(draft, 'draft');
  if (!Array.isArray(knowledgeBase)) {
    throw new TypeError('knowledgeBase must be an array');
  }
  if (typeof routeThreshold !== 'number' || !Number.isFinite(routeThreshold)) {
    throw new TypeError('routeThreshold must be a finite number');
  }
  if (typeof margin !== 'number' || !Number.isFinite(margin)) {
    throw new TypeError('margin must be a finite number');
  }
  const draftTokens = tokenize(draft);
  const scored = [];
  for (const card of knowledgeBase) {
    if (card === null || typeof card !== 'object') continue;
    const name = typeof card.name === 'string' ? card.name : '';
    const organ = typeof card.organ === 'string' ? card.organ : '';
    const terms = Array.isArray(card.terms) ? card.terms : [];
    let score = 0;
    const nameTokens = tokenize(name);
    if (nameTokens.length > 0 && nameTokens.every((t) => draftTokens.includes(t))) {
      score += 6;
    }
    const organTokens = tokenize(organ);
    if (organTokens.length > 0 && organTokens.some((t) => draftTokens.includes(t))) {
      score += 2;
    }
    for (const term of terms) {
      const tt = tokenize(term);
      if (tt.length > 0 && tt.every((t) => draftTokens.includes(t))) {
        score += 1;
      }
    }
    scored.push({ id: card.id, name, organ, score });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.id).localeCompare(String(b.id));
  });
  if (scored.length === 0) {
    return { verdict: 'revise', feedback: 'no knowledge base entries available', matchedId: null, score: 0 };
  }
  const top = scored[0];
  const sameOrganCompetitor = scored.find(
    (s) => s.id !== top.id && s.organ === top.organ && top.score - s.score <= margin,
  );
  if (top.score > routeThreshold && !sameOrganCompetitor) {
    return { verdict: 'pass', feedback: '', matchedId: top.id, score: top.score };
  }
  const reason = sameOrganCompetitor
    ? `ambiguous match between ${top.id} and ${sameOrganCompetitor.id}`
    : `top match score ${top.score} does not exceed threshold ${routeThreshold}`;
  return { verdict: 'revise', feedback: reason, matchedId: top.id, score: top.score };
}

/**
 * Persist a memory record after a cycle.
 */
export function persistMemory({ memories, record }) {
  if (!Array.isArray(memories)) {
    throw new TypeError('memories must be an array');
  }
  assertPlainObject(record, 'record');
  assertNonEmptyString(record.level, 'record.level');
  assertNonEmptyString(record.text, 'record.text');
  const id = typeof record.id === 'string' && record.id.length > 0 ? record.id : randomUUID();
  const next = memories.slice();
  next.push({ id, level: record.level, text: record.text, embedding: record.embedding ?? null });
  return next;
}

/**
 * Run the Execution stage once for a single loop iteration.
 *
 * The optional stepExecutor stands in for the Execution Agent: it is invoked
 * once per iteration with the plan and the iteration index, and returns the
 * draft evidence consumed by the Judgment stage. Plan steps are still recorded
 * in order, and the delegated pass is recorded separately so a failure remains
 * visible without hiding the plan.
 */
function runExecutionStage({ plan, stepExecutor, iteration }) {
  const records = executePlan({ plan });
  let draft = records.map((record) => `${record.key}: ${record.value}`).join('\n');
  if (typeof stepExecutor === 'function') {
    let output = null;
    let status = 'done';
    try {
      output = stepExecutor(plan, iteration);
    } catch (err) {
      status = 'failed';
      output = { error: err instanceof Error ? err.message : String(err) };
    }
    records.push({
      index: records.length,
      key: 'execution',
      value: `execution pass ${iteration}`,
      status,
      output,
    });
    if (status === 'done' && output && typeof output.text === 'string' && output.text.length > 0) {
      draft = output.text;
    }
  }
  return { records, draft };
}

/**
 * Run one full orchestration cycle: plan -> execute -> judge (loop up to L) -> persist.
 * The iteration cap L is controlled by the caller's maxIterations input.
 */
export function runCycle({
  query,
  modalities,
  memories = [],
  knowledgeBase = [],
  maxIterations = DEFAULT_MAX_ITERATIONS,
  topK = DEFAULT_TOP_K,
  stepExecutor,
  persist = true,
}) {
  assertNonEmptyString(query, 'query');
  if (!Array.isArray(modalities)) {
    throw new TypeError('modalities must be an array');
  }
  assertNonNegativeInteger(maxIterations, 'maxIterations');
  assertNonNegativeInteger(topK, 'topK');
  const levels = ['traj', 'tip', 'skill', 'tool'];
  const retrieved = [];
  for (const level of levels) {
    const hits = retrieveMemories({ query, memories, level, topK });
    for (const h of hits) retrieved.push(h);
  }
  const plan = buildPlan({ query, modalities, retrieved });
  let iteration = 0;
  let draft = '';
  let judgment = null;
  const history = [];
  while (iteration <= maxIterations) {
    const execution = runExecutionStage({ plan, stepExecutor, iteration });
    draft = execution.draft;
    judgment = judgeDraft({ draft, knowledgeBase });
    history.push({ iteration, records: execution.records, draft, judgment });
    if (judgment.verdict === 'pass') break;
    iteration += 1;
    if (iteration > maxIterations) break;
  }
  let nextMemories = memories;
  if (persist) {
    nextMemories = persistMemory({
      memories,
      record: {
        level: 'traj',
        text: `query=${query}; verdict=${judgment ? judgment.verdict : 'none'}; iterations=${iteration}`,
      },
    });
  }
  return {
    plan,
    retrieved,
    history,
    iterations: iteration,
    verdict: judgment ? judgment.verdict : 'none',
    feedback: judgment ? judgment.feedback : '',
    memories: nextMemories,
  };
}

export const name = `${PREFIX}`;
export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx must be an object');
  }
  const maxIterations = Number.isInteger(config.maxIterations) && config.maxIterations >= 0
    ? config.maxIterations
    : DEFAULT_MAX_ITERATIONS;
  const topK = Number.isInteger(config.topK) && config.topK >= 0 ? config.topK : DEFAULT_TOP_K;
  const state = { lastCycle: null };

  const service = {
    runCycle(input) {
      const request = input ?? {};
      const result = runCycle({
        ...request,
        maxIterations: request.maxIterations ?? maxIterations,
        topK: request.topK ?? topK,
      });
      state.lastCycle = result;
      return result;
    },
    plan(input) {
      return buildPlan(input);
    },
    execute(input) {
      return executePlan(input);
    },
    judge(input) {
      return judgeDraft(input);
    },
    persist(input) {
      return persistMemory(input);
    },
    retrieve(input) {
      return retrieveMemories(input);
    },
    describe() {
      if (!state.lastCycle) return 'no cycle executed yet';
      return `verdict=${state.lastCycle.verdict} iterations=${state.lastCycle.iterations}`;
    },
  };

  if (ctx.root && typeof ctx.root.provide === 'function' && typeof ctx.effect === 'function') {
    // Agent scopes resolve only provisions inherited from their ancestor chain,
    // so a service owned by this plugin fiber stays invisible from `agent.ctx`.
    // Register the extension service on the root fiber and bind its lifetime to
    // this plugin, without replacing the native agent loop or its factories.
    ctx.effect(() => ctx.root.provide(`${PREFIX}`, service));
  } else if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}-state`,
      order: 50,
      text: () => {
        if (!state.lastCycle) return 'PathLoop orchestration: idle';
        return `PathLoop orchestration: verdict=${state.lastCycle.verdict} iterations=${state.lastCycle.iterations}`;
      },
    });
  }

  return service;
}