// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biomni-plan-loop';
export const inject = ['systemPrompt'];

export const SERVICE_KEY = 'biomniPlanLoop';
export const PROMPT_SECTION = 'biomniPlanLoop.state';

export const LANGUAGES = Object.freeze(['python', 'r', 'bash']);

const DEFAULT_MAX_STEPS = 12;
const DEFAULT_MAX_RESOURCES = 8;
const DEFAULT_MAX_REPEATS = 2;
const MAX_OBSERVATION_CHARS = 4000;
const PROMPT_OUTPUT_CHARS = 240;

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertNonEmptyString(v, label) {
  if (!isNonEmptyString(v)) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFunction(v, label) {
  if (typeof v !== 'function') {
    throw new TypeError(`${label} must be a function`);
  }
}

function clampInt(v, fallback, min, max) {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError('numeric option must be a finite number');
  }
  const n = Math.trunc(v);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function truncate(text, limit) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…[truncated ${text.length - limit} chars]`;
}

/**
 * Normalize a resource catalog entry. Deterministic, no I/O.
 * Accepts {id, kind, name, description?, tags?}.
 */
export function normalizeResource(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('resource must be an object');
  }
  const id = raw.id;
  assertNonEmptyString(id, 'resource.id');
  const kind = raw.kind;
  assertNonEmptyString(kind, 'resource.kind');
  const name = raw.name;
  assertNonEmptyString(name, 'resource.name');
  const description = typeof raw.description === 'string' ? raw.description : '';
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t) => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim())
    : [];
  return Object.freeze({ id: id.trim(), kind: kind.trim(), name: name.trim(), description, tags: Object.freeze(tags) });
}

/**
 * Normalize a catalog: dedupe by id (first wins), preserve order.
 */
export function normalizeCatalog(rawList) {
  if (!Array.isArray(rawList)) {
    throw new TypeError('catalog must be an array');
  }
  const seen = new Set();
  const out = [];
  for (const raw of rawList) {
    const r = normalizeResource(raw);
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
  }
  return Object.freeze(out);
}

function tokenize(text) {
  if (typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Deterministic lexical scoring of a resource against a query.
 * Score = weighted overlap of query tokens with name/description/tags/kind.
 * Returns a non-negative integer. Pure function.
 */
export function scoreResource(query, resource) {
  const qTokens = new Set(tokenize(query));
  if (qTokens.size === 0) return 0;
  const nameTokens = tokenize(resource.name);
  const descTokens = tokenize(resource.description);
  const tagTokens = resource.tags.flatMap((t) => tokenize(t));
  const kindTokens = tokenize(resource.kind);
  let score = 0;
  for (const t of nameTokens) if (qTokens.has(t)) score += 3;
  for (const t of tagTokens) if (qTokens.has(t)) score += 2;
  for (const t of descTokens) if (qTokens.has(t)) score += 1;
  for (const t of kindTokens) if (qTokens.has(t)) score += 1;
  return score;
}

/**
 * Deterministic default retriever: rank catalog by score desc, then by original index asc.
 * Drops zero-score entries. Caps at limit. Pure function.
 */
export function selectResources(query, catalog, limit) {
  assertNonEmptyString(query, 'query');
  const list = normalizeCatalog(catalog);
  const cap = clampInt(limit, DEFAULT_MAX_RESOURCES, 0, 1000);
  const scored = list.map((r, i) => ({ r, i, s: scoreResource(query, r) }));
  scored.sort((a, b) => (b.s - a.s) || (a.i - b.i));
  const picked = [];
  for (const entry of scored) {
    if (picked.length >= cap) break;
    if (entry.s <= 0) break;
    picked.push(entry.r);
  }
  return Object.freeze(picked);
}

/**
 * Validate a plan produced by the planner callback.
 * Plan = { steps: string[] (non-empty), done?: boolean, answer?: string }
 */
export function validatePlan(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('plan must be an object');
  }
  if (!Array.isArray(raw.steps)) {
    throw new TypeError('plan.steps must be an array');
  }
  const steps = raw.steps.map((s, idx) => {
    if (!isNonEmptyString(s)) {
      throw new TypeError(`plan.steps[${idx}] must be a non-empty string`);
    }
    return s.trim();
  });
  const done = raw.done === true;
  const answer = typeof raw.answer === 'string' ? raw.answer : undefined;
  if (done && !isNonEmptyString(answer)) {
    throw new TypeError('plan.answer is required when plan.done is true');
  }
  return Object.freeze({ steps: Object.freeze(steps), done, answer });
}

/**
 * Validate a code action produced by the coder callback.
 * Action = { language, code, note? }
 */
export function validateAction(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('action must be an object');
  }
  const language = raw.language;
  if (!LANGUAGES.includes(language)) {
    throw new TypeError(`action.language must be one of ${LANGUAGES.join(', ')}`);
  }
  assertNonEmptyString(raw.code, 'action.code');
  const note = typeof raw.note === 'string' ? raw.note : '';
  return Object.freeze({ language, code: raw.code, note });
}

/**
 * Validate an observation produced by the executor callback.
 * Observation = { ok: boolean, output: string, error?: string }
 */
export function validateObservation(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('observation must be an object');
  }
  if (typeof raw.ok !== 'boolean') {
    throw new TypeError('observation.ok must be a boolean');
  }
  const output = typeof raw.output === 'string' ? raw.output : '';
  const error = typeof raw.error === 'string' ? raw.error : undefined;
  if (!raw.ok && !isNonEmptyString(error)) {
    throw new TypeError('observation.error is required when observation.ok is false');
  }
  return Object.freeze({ ok: raw.ok, output, error });
}

/**
 * Detect a repeated action. Pure function.
 * Returns true when the same (language, code) has been recorded `maxRepeats` times already.
 */
export function isRepeatedAction(history, action, maxRepeats) {
  const cap = clampInt(maxRepeats, DEFAULT_MAX_REPEATS, 1, 100);
  let count = 0;
  for (const h of history) {
    if (h.action.language === action.language && h.action.code === action.code) {
      count += 1;
      if (count >= cap) return true;
    }
  }
  return false;
}

/**
 * Render a loop snapshot as the one-line prompt state summary.
 * Pure function over the frozen snapshot; used for the live prompt section.
 */
export function summarizeSnapshot(snapshot, config) {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new TypeError('snapshot must be an object');
  }
  const stepCap = clampInt(config && config.maxSteps, DEFAULT_MAX_STEPS, 1, 200);
  const steps = Array.isArray(snapshot.steps) ? snapshot.steps : [];
  const executed = steps.length;
  const remaining = Math.max(0, stepCap - executed);
  const parts = [
    `status=${snapshot.status}`,
    `steps=${executed}/${stepCap}`,
    `remaining=${remaining}`,
    `resources=${Array.isArray(snapshot.selectedResources) ? snapshot.selectedResources.length : 0}`,
  ];
  if (snapshot.stopReason) parts.push(`stop=${snapshot.stopReason}`);
  const last = steps[executed - 1];
  if (last) {
    parts.push(`lastLanguage=${last.action.language}`);
    parts.push(`lastOk=${last.observation.ok}`);
    parts.push(
      `lastOutput=${truncate(last.observation.output, PROMPT_OUTPUT_CHARS).replace(/\s+/g, ' ').trim()}`,
    );
  }
  return parts.join(' | ');
}

/**
 * Create the deterministic orchestration kernel.
 * All model/execution behavior is injected as callbacks; the kernel itself is pure w.r.t. I/O.
 */
export function createPlanLoop(options = {}) {
  const {
    planner,
    retriever,
    coder,
    executor,
    catalog = [],
    maxSteps = DEFAULT_MAX_STEPS,
    maxResources = DEFAULT_MAX_RESOURCES,
    maxRepeats = DEFAULT_MAX_REPEATS,
    now = () => Date.now(),
  } = options;

  assertFunction(planner, 'planner');
  assertFunction(coder, 'coder');
  assertFunction(executor, 'executor');
  if (retriever !== undefined && retriever !== null) assertFunction(retriever, 'retriever');
  assertFunction(now, 'now');

  const stepCap = clampInt(maxSteps, DEFAULT_MAX_STEPS, 1, 200);
  const resourceCap = clampInt(maxResources, DEFAULT_MAX_RESOURCES, 0, 1000);
  const repeatCap = clampInt(maxRepeats, DEFAULT_MAX_REPEATS, 1, 100);
  const normalizedCatalog = normalizeCatalog(catalog);

  const state = {
    runId: randomUUID(),
    query: null,
    status: 'idle',
    stopReason: null,
    answer: null,
    plan: null,
    selectedResources: [],
    history: [],
    startedAt: null,
    finishedAt: null,
  };

  function snapshot() {
    return Object.freeze({
      runId: state.runId,
      query: state.query,
      status: state.status,
      stopReason: state.stopReason,
      answer: state.answer,
      plan: state.plan,
      selectedResources: Object.freeze(state.selectedResources.slice()),
      steps: Object.freeze(state.history.map((h) => Object.freeze({ ...h }))),
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
    });
  }

  function summarizeForPrompt() {
    if (state.status === 'idle') return 'No plan loop has started.';
    return summarizeSnapshot(snapshot(), { maxSteps: stepCap });
  }

  async function run(query) {
    assertNonEmptyString(query, 'query');
    if (state.status === 'running') {
      throw new Error('plan loop is already running');
    }
    state.query = query;
    state.status = 'running';
    state.stopReason = null;
    state.answer = null;
    state.plan = null;
    state.selectedResources = [];
    state.history = [];
    state.startedAt = now();
    state.finishedAt = null;

    // Phase 1: retrieval over the resource catalog (independent of planning).
    let selected;
    if (typeof retriever === 'function') {
      const raw = await retriever({ query, catalog: normalizedCatalog, limit: resourceCap });
      if (!Array.isArray(raw)) {
        throw new TypeError('retriever must return an array of resources');
      }
      selected = Object.freeze(normalizeCatalog(raw).slice(0, resourceCap));
    } else {
      selected = selectResources(query, normalizedCatalog, resourceCap);
    }
    state.selectedResources = selected;

    // Phase 2: initial plan.
    let plan = validatePlan(await planner({ query, resources: selected, history: [] }));
    state.plan = plan;

    if (plan.done) {
      state.status = 'done';
      state.stopReason = 'planner-done';
      state.answer = plan.answer;
      state.finishedAt = now();
      return snapshot();
    }

    // Phase 3: iterative code-execute-observe loop.
    while (state.history.length < stepCap) {
      const stepIndex = state.history.length;
      const stepText = plan.steps[stepIndex] ?? plan.steps[plan.steps.length - 1];
      if (!isNonEmptyString(stepText)) {
        state.status = 'failed';
        state.stopReason = 'empty-step';
        state.finishedAt = now();
        return snapshot();
      }

      const action = validateAction(
        await coder({
          query,
          plan,
          stepIndex,
          stepText,
          resources: selected,
          history: state.history.map((h) => ({ ...h })),
        }),
      );

      if (isRepeatedAction(state.history, action, repeatCap)) {
        state.status = 'stopped';
        state.stopReason = 'repeated-action';
        state.finishedAt = now();
        return snapshot();
      }

      const t0 = now();
      let observation;
      try {
        observation = validateObservation(
          await executor({ language: action.language, code: action.code, stepIndex, resources: selected }),
        );
      } catch (err) {
        observation = Object.freeze({
          ok: false,
          output: '',
          error: err && err.message ? String(err.message) : 'executor threw',
        });
      }
      const elapsedMs = Math.max(0, now() - t0);

      state.history.push(
        Object.freeze({
          stepIndex,
          stepText,
          action,
          observation: Object.freeze({
            ok: observation.ok,
            output: truncate(observation.output, MAX_OBSERVATION_CHARS),
            error: observation.error,
          }),
          elapsedMs,
        }),
      );

      // Re-plan with the new observation.
      plan = validatePlan(
        await planner({
          query,
          resources: selected,
          history: state.history.map((h) => ({ ...h })),
        }),
      );
      state.plan = plan;

      if (plan.done) {
        state.status = 'done';
        state.stopReason = 'planner-done';
        state.answer = plan.answer;
        state.finishedAt = now();
        return snapshot();
      }
    }

    state.status = 'stopped';
    state.stopReason = 'max-steps';
    state.finishedAt = now();
    return snapshot();
  }

  return Object.freeze({
    run,
    snapshot,
    summarizeForPrompt,
    config: Object.freeze({ maxSteps: stepCap, maxResources: resourceCap, maxRepeats: repeatCap }),
  });
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const maxSteps = clampInt(cfg.maxSteps, DEFAULT_MAX_STEPS, 1, 200);
  const maxResources = clampInt(cfg.maxResources, DEFAULT_MAX_RESOURCES, 0, 1000);
  const maxRepeats = clampInt(cfg.maxRepeats, DEFAULT_MAX_REPEATS, 1, 100);

  // Shared slot: the most recent loop run performed through this service instance.
  // The prompt section reads it on every assemble, so orchestration state that the
  // host actually produced becomes model-visible instead of staying in local memory.
  let lastSnapshot = null;
  let lastSummary = null;

  function record(snap, loopConfig) {
    lastSnapshot = snap;
    lastSummary = summarizeSnapshot(snap, loopConfig);
    return snap;
  }

  const service = Object.freeze({
    createPlanLoop(options = {}) {
      if (!options || typeof options !== 'object') {
        throw new TypeError('options must be an object');
      }
      const loop = createPlanLoop({
        ...options,
        // Explicit per-loop caps win; otherwise the plugin configuration applies.
        maxSteps: options.maxSteps === undefined ? maxSteps : options.maxSteps,
        maxResources: options.maxResources === undefined ? maxResources : options.maxResources,
        maxRepeats: options.maxRepeats === undefined ? maxRepeats : options.maxRepeats,
      });
      return Object.freeze({
        run: async (query) => record(await loop.run(query), loop.config),
        snapshot: loop.snapshot,
        summarizeForPrompt: loop.summarizeForPrompt,
        config: loop.config,
      });
    },
    selectResources,
    scoreResource,
    normalizeCatalog,
    validatePlan,
    validateAction,
    validateObservation,
    isRepeatedAction,
    summarizeSnapshot,
    /** Current prompt-visible state of the latest run through this instance. */
    currentState() {
      return lastSummary ?? 'No plan loop has started.';
    },
    /** Latest run snapshot through this instance, or null before the first run. */
    lastSnapshot() {
      return lastSnapshot;
    },
    config: Object.freeze({ maxSteps, maxResources, maxRepeats }),
  });

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    const register = () =>
      ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: 60,
        text: () => {
          const budget =
            `Budget: maxSteps=${maxSteps}, maxResources=${maxResources}, maxRepeats=${maxRepeats}.`;
          const state = lastSummary ? `State: ${lastSummary}.` : 'State: No plan loop has started yet.';
          return (
            `Biomni-style plan loop (${SERVICE_KEY}): plan -> retrieve -> code -> observe. ` +
            `${budget} ${state}`
          );
        },
      });
    if (typeof ctx.effect === 'function') {
      ctx.effect(register);
    } else {
      register();
    }
  }

  return service;
}

export default { name, inject, apply };