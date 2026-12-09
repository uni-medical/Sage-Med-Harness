// LOCKED: false
// LOCKED: false
//
// AEGIS-style event-splitter / per-condition fan-out orchestration extension.
//
// This is an extension, not an AgentFactory: it never replaces the native
// agent loop. `apply()` registers the `aegisFanout` service; a caller (a host
// hook or an orchestration prompt) invokes the service for one clinical note,
// supplies real stage executors, and feeds the merged report back into the
// same Agent session.
//
// Because the generated install patch supplies no configuration, `apply()`
// must be load-safe: with no config it registers the service with an empty
// category set (route() -> [], run() -> ok with no results). Callers that need
// the paper's mechanism use the caller-scoped factory `create(config)` (also
// exposed as `createRunner`/`withConfig`), which validates and honours an
// explicit category set and stage plan.

export const name = 'aegis-fanout-orchestration';
export const inject = ['agents'];

const SERVICE_KEY = 'aegisFanout';
const DEFAULT_STAGES = ['detection', 'grading', 'attribution', 'certainty'];
const DEFAULT_SELF_CONSISTENCY_STAGES = ['detection', 'grading'];
const DEFAULT_RUNS = 3;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_STAGE_TIMEOUT_MS = 60000;
const DEFAULT_MAX_EVIDENCE_LENGTH = 400;
const TIE_BREAK_MODES = new Set(['lowest', 'first-seen', 'priority']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

/**
 * Normalize and validate a fan-out configuration. Pure function; no I/O.
 *
 * `options.allowEmptyCategories` is used only by the load-safe default path of
 * `apply()`. Every explicit caller config is validated strictly, so an
 * explicit `{ categories: [] }` is rejected.
 */
export function normalizeConfig(rawConfig, options = {}) {
  const allowEmptyCategories = options.allowEmptyCategories === true;
  const cfg = isPlainObject(rawConfig) ? rawConfig : {};
  const categories = cfg.categories;
  if (!Array.isArray(categories)) {
    throw new TypeError('config.categories must be a non-empty array');
  }
  if (categories.length === 0 && !allowEmptyCategories) {
    throw new TypeError('config.categories must be a non-empty array');
  }
  const seen = new Set();
  const normalizedCategories = categories.map((c, i) => {
    if (!isPlainObject(c)) throw new TypeError(`categories[${i}] must be an object`);
    assertNonEmptyString(c.id, `categories[${i}].id`);
    if (seen.has(c.id)) throw new TypeError(`duplicate category id: ${c.id}`);
    seen.add(c.id);
    if (!Array.isArray(c.patterns) || c.patterns.length === 0) {
      throw new TypeError(`categories[${i}].patterns must be a non-empty array`);
    }
    const patterns = c.patterns.map((p, j) => {
      if (typeof p === 'string') {
        if (p.length === 0) throw new TypeError(`categories[${i}].patterns[${j}] empty`);
        return new RegExp(p, 'i');
      }
      if (p instanceof RegExp) return p;
      throw new TypeError(`categories[${i}].patterns[${j}] must be string or RegExp`);
    });
    return { id: c.id, patterns, label: typeof c.label === 'string' ? c.label : c.id };
  });

  const stages = cfg.stages === undefined ? DEFAULT_STAGES.slice() : cfg.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new TypeError('config.stages must be a non-empty array');
  }
  const stageNames = stages.map((s, i) => {
    assertNonEmptyString(s, `stages[${i}]`);
    return s;
  });
  if (new Set(stageNames).size !== stageNames.length) {
    throw new TypeError('config.stages contains duplicates');
  }

  const scStages = cfg.selfConsistencyStages === undefined
    ? DEFAULT_SELF_CONSISTENCY_STAGES.filter((s) => stageNames.includes(s))
    : cfg.selfConsistencyStages;
  if (!Array.isArray(scStages)) throw new TypeError('config.selfConsistencyStages must be an array');
  for (const s of scStages) {
    if (!stageNames.includes(s)) {
      throw new TypeError(`selfConsistencyStages entry '${s}' is not in stages`);
    }
  }

  const runs = cfg.runs === undefined ? DEFAULT_RUNS : cfg.runs;
  assertPositiveInt(runs, 'config.runs');

  const concurrency = cfg.concurrency === undefined ? DEFAULT_CONCURRENCY : cfg.concurrency;
  assertPositiveInt(concurrency, 'config.concurrency');

  const stageTimeoutMs = cfg.stageTimeoutMs === undefined ? DEFAULT_STAGE_TIMEOUT_MS : cfg.stageTimeoutMs;
  assertPositiveInt(stageTimeoutMs, 'config.stageTimeoutMs');

  const tieBreak = cfg.tieBreak === undefined ? 'lowest' : cfg.tieBreak;
  if (!TIE_BREAK_MODES.has(tieBreak)) {
    throw new TypeError(`config.tieBreak must be one of ${[...TIE_BREAK_MODES].join(', ')}`);
  }
  let tieBreakPriority = null;
  if (tieBreak === 'priority') {
    if (!Array.isArray(cfg.tieBreakPriority) || cfg.tieBreakPriority.length === 0) {
      throw new TypeError('config.tieBreakPriority required when tieBreak=priority');
    }
    tieBreakPriority = cfg.tieBreakPriority.map((v, i) => {
      assertNonEmptyString(v, `tieBreakPriority[${i}]`);
      return v;
    });
  }

  const maxEvidenceLength = cfg.maxEvidenceLength === undefined
    ? DEFAULT_MAX_EVIDENCE_LENGTH
    : cfg.maxEvidenceLength;
  assertNonNegativeInt(maxEvidenceLength, 'config.maxEvidenceLength');

  return {
    categories: normalizedCategories,
    stages: stageNames,
    selfConsistencyStages: scStages.slice(),
    runs,
    concurrency,
    stageTimeoutMs,
    tieBreak,
    tieBreakPriority,
    maxEvidenceLength,
  };
}

/**
 * Route text to categories whose patterns match. Pure function.
 * Returns array of {id, label, matchedPatterns: string[]} in category order.
 */
export function routeText(text, categories) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!Array.isArray(categories)) throw new TypeError('categories must be an array');
  const out = [];
  for (const c of categories) {
    const matched = [];
    for (const p of c.patterns) {
      const re = p instanceof RegExp ? p : new RegExp(p, 'i');
      if (re.test(text)) matched.push(re.source);
    }
    if (matched.length > 0) {
      out.push({ id: c.id, label: c.label, matchedPatterns: matched });
    }
  }
  return out;
}

/**
 * Deterministic majority vote over discrete labels.
 * votes: array of {label: string, ...}. Returns {label, counts, tie, tieResolvedBy}.
 * Tie-break modes: 'lowest' (lexicographic min), 'first-seen' (earliest index),
 * 'priority' (first entry in priority list that appears among tied labels).
 */
export function majorityVote(votes, tieBreak = 'lowest', priority = null) {
  if (!Array.isArray(votes) || votes.length === 0) {
    throw new TypeError('votes must be a non-empty array');
  }
  const counts = new Map();
  const firstSeen = new Map();
  votes.forEach((v, i) => {
    if (!isPlainObject(v)) throw new TypeError(`votes[${i}] must be an object`);
    assertNonEmptyString(v.label, `votes[${i}].label`);
    counts.set(v.label, (counts.get(v.label) || 0) + 1);
    if (!firstSeen.has(v.label)) firstSeen.set(v.label, i);
  });
  let max = 0;
  for (const c of counts.values()) if (c > max) max = c;
  const top = [...counts.entries()].filter(([, c]) => c === max).map(([l]) => l);
  if (top.length === 1) {
    return { label: top[0], counts: Object.fromEntries(counts), tie: false, tieResolvedBy: null };
  }
  let chosen;
  if (tieBreak === 'lowest') {
    chosen = top.slice().sort()[0];
  } else if (tieBreak === 'first-seen') {
    chosen = top.slice().sort((a, b) => firstSeen.get(a) - firstSeen.get(b))[0];
  } else if (tieBreak === 'priority') {
    if (!Array.isArray(priority) || priority.length === 0) {
      throw new TypeError('priority list required for tieBreak=priority');
    }
    chosen = priority.find((p) => top.includes(p));
    if (chosen === undefined) {
      chosen = top.slice().sort()[0];
    }
  } else {
    throw new TypeError(`unknown tieBreak: ${tieBreak}`);
  }
  return { label: chosen, counts: Object.fromEntries(counts), tie: true, tieResolvedBy: tieBreak };
}

/**
 * Validate that an evidence snippet is a verbatim substring of the source text.
 * Returns {ok, snippet} or {ok:false, reason}.
 */
export function validateEvidence(sourceText, snippet, maxLength = DEFAULT_MAX_EVIDENCE_LENGTH) {
  if (typeof sourceText !== 'string') throw new TypeError('sourceText must be a string');
  if (typeof snippet !== 'string') throw new TypeError('snippet must be a string');
  if (snippet.length === 0) return { ok: false, reason: 'empty-snippet' };
  if (snippet.length > maxLength) return { ok: false, reason: 'snippet-too-long' };
  if (!sourceText.includes(snippet)) return { ok: false, reason: 'not-verbatim' };
  return { ok: true, snippet };
}

/**
 * Run a single stage executor with a timeout. Returns {ok, value} or {ok:false, error}.
 * The timer is a normal (non-unref'ed) timer so a pending stage cannot silently
 * let the process exit before the timeout is reported.
 */
async function runWithTimeout(fn, timeoutMs, signal) {
  if (typeof fn !== 'function') throw new TypeError('stage executor must be a function');
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('stage-timeout')), timeoutMs);
  });
  try {
    const value = await Promise.race([Promise.resolve().then(() => fn(signal)), timeoutPromise]);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeStageOutput(v) {
  if (!isPlainObject(v) || typeof v.label !== 'string' || v.label.length === 0) return null;
  return v;
}

/**
 * Run a self-consistency stage: N independent executions, then majority vote.
 * Each execution must return {label, evidence?, rationale?}.
 */
export async function runSelfConsistencyStage(executor, ctx, runs, tieBreak, priority, timeoutMs, signal) {
  const results = [];
  for (let i = 0; i < runs; i += 1) {
    const r = await runWithTimeout(() => executor({ ...ctx, runIndex: i }), timeoutMs, signal);
    if (!r.ok) {
      return { ok: false, stage: ctx.stage, categoryId: ctx.categoryId, error: r.error, runIndex: i };
    }
    const v = normalizeStageOutput(r.value);
    if (v === null) {
      return { ok: false, stage: ctx.stage, categoryId: ctx.categoryId, error: 'invalid-stage-output', runIndex: i };
    }
    results.push(v);
  }
  const vote = majorityVote(results, tieBreak, priority);
  const winner = results.find((r) => r.label === vote.label);
  return {
    ok: true,
    stage: ctx.stage,
    categoryId: ctx.categoryId,
    label: vote.label,
    counts: vote.counts,
    tie: vote.tie,
    tieResolvedBy: vote.tieResolvedBy,
    runs: results.length,
    evidence: winner && typeof winner.evidence === 'string' ? winner.evidence : null,
    rationale: winner && typeof winner.rationale === 'string' ? winner.rationale : null,
  };
}

/**
 * Run a single-pass stage.
 */
export async function runSingleStage(executor, ctx, timeoutMs, signal) {
  const r = await runWithTimeout(() => executor({ ...ctx, runIndex: 0 }), timeoutMs, signal);
  if (!r.ok) {
    return { ok: false, stage: ctx.stage, categoryId: ctx.categoryId, error: r.error };
  }
  const v = normalizeStageOutput(r.value);
  if (v === null) {
    return { ok: false, stage: ctx.stage, categoryId: ctx.categoryId, error: 'invalid-stage-output' };
  }
  return {
    ok: true,
    stage: ctx.stage,
    categoryId: ctx.categoryId,
    label: v.label,
    runs: 1,
    evidence: typeof v.evidence === 'string' ? v.evidence : null,
    rationale: typeof v.rationale === 'string' ? v.rationale : null,
  };
}

/**
 * Run a full sub-pipeline for one category: stages in order, each stage
 * receives the merged labels of completed stages only.
 * Returns {ok, categoryId, categoryLabel, stages: [...], error?, failedStage?}.
 */
export async function runSubPipeline(cfg, category, text, executors, signal) {
  if (!isPlainObject(cfg)) throw new TypeError('cfg must be an object');
  if (!isPlainObject(category)) throw new TypeError('category must be an object');
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (!isPlainObject(executors)) throw new TypeError('executors must be an object');
  const stageResults = [];
  const prior = {};
  for (const stage of cfg.stages) {
    const executor = executors[stage];
    if (typeof executor !== 'function') {
      return {
        ok: false,
        categoryId: category.id,
        error: `missing-executor:${stage}`,
        failedStage: stage,
        stages: stageResults,
      };
    }
    const ctx = { text, categoryId: category.id, categoryLabel: category.label, stage, prior: { ...prior } };
    const isSC = cfg.selfConsistencyStages.includes(stage);
    const res = isSC
      ? await runSelfConsistencyStage(executor, ctx, cfg.runs, cfg.tieBreak, cfg.tieBreakPriority, cfg.stageTimeoutMs, signal)
      : await runSingleStage(executor, ctx, cfg.stageTimeoutMs, signal);
    if (!res.ok) {
      return { ok: false, categoryId: category.id, error: res.error, failedStage: stage, stages: stageResults };
    }
    if (res.evidence !== null) {
      const ev = validateEvidence(text, res.evidence, cfg.maxEvidenceLength);
      res.evidenceValid = ev.ok;
      if (!ev.ok) res.evidenceInvalidReason = ev.reason;
    } else {
      res.evidenceValid = null;
    }
    stageResults.push(res);
    prior[stage] = res.label;
  }
  return { ok: true, categoryId: category.id, categoryLabel: category.label, stages: stageResults };
}

/**
 * Bounded-concurrency map. Pure orchestration helper.
 */
export async function mapWithConcurrency(items, limit, fn) {
  if (!Array.isArray(items)) throw new TypeError('items must be an array');
  assertPositiveInt(limit, 'limit');
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  const n = Math.min(limit, items.length);
  for (let i = 0; i < n; i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/**
 * Top-level fan-out: route, then run sub-pipelines in parallel with bounded concurrency.
 */
export async function runFanout(cfg, text, executors, signal) {
  if (!isPlainObject(cfg)) throw new TypeError('cfg must be an object');
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (executors !== undefined && !isPlainObject(executors)) throw new TypeError('executors must be an object');
  const routed = routeText(text, cfg.categories);
  if (routed.length === 0) {
    return { ok: true, routed: [], results: [], note: 'no-category-matched' };
  }
  const results = await mapWithConcurrency(routed, cfg.concurrency, (cat) =>
    runSubPipeline(cfg, cat, text, executors, signal),
  );
  const anyFailed = results.some((r) => !r.ok);
  return { ok: !anyFailed, routed, results };
}

function buildService(cfg) {
  const service = {
    config: cfg,
    route: (text) => routeText(text, cfg.categories),
    run: (text, executors, signal) => runFanout(cfg, text, executors, signal),
    runCategory: (categoryId, text, executors, signal) => {
      const cat = cfg.categories.find((c) => c.id === categoryId);
      if (!cat) throw new TypeError(`unknown category: ${categoryId}`);
      return runSubPipeline(cfg, cat, text, executors, signal);
    },
    majorityVote: (votes) => majorityVote(votes, cfg.tieBreak, cfg.tieBreakPriority),
    validateEvidence: (text, snippet) => validateEvidence(text, snippet, cfg.maxEvidenceLength),
    create: (config) => buildService(normalizeConfig(config)),
  };
  // Aliases accepted by the caller-scoped runner contract.
  service.createRunner = service.create;
  service.withConfig = service.create;
  return service;
}

/**
 * Build a caller-scoped runner from an explicit configuration.
 * Throws for an explicit invalid config (for example `{ categories: [] }`).
 */
export function createRunner(config) {
  return buildService(normalizeConfig(config));
}

/**
 * DSH plugin apply. Registers the `aegisFanout` orchestration service.
 * Does NOT replace agent-loop or register an AgentFactory.
 *
 * Load safety: the generated install patch supplies no config, so
 * `apply(ctx)`, `apply(ctx, undefined)` and `apply(ctx, {})` register the
 * service with an empty category set instead of throwing. Callers obtain the
 * configured behaviour through `create(config)`.
 */
export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx required');
  if (typeof ctx.provide !== 'function') throw new TypeError('ctx.provide required');
  const noConfig =
    config === undefined ||
    config === null ||
    (isPlainObject(config) && Object.keys(config).length === 0);
  const cfg = noConfig
    ? normalizeConfig({ categories: [] }, { allowEmptyCategories: true })
    : normalizeConfig(config);
  const service = buildService(cfg);
  ctx.provide(SERVICE_KEY, service);
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      // no external resources to release; service is GC'd with ctx
    });
  }
  return service;
}