// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'virtual-biotech-orchestrator';
// `tools` is mandatory so the control tools are registered against a live
// registry; without it activation would race the tool service and the
// model-visible surface would silently stay empty.
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'virtualBiotechOrchestrator';
const SECTION_NAME = `${PREFIX}:state`;

const PHASES = Object.freeze([
  'intake',
  'orientation',
  'decomposition',
  'delegation',
  'review',
  'synthesis',
  'done',
]);

const DIVISIONS = Object.freeze([
  'target-identification',
  'target-safety',
  'modality-selection',
  'clinical-officers',
]);

const MAX_REVIEW_ROUNDS_DEFAULT = 2;
const MAX_SUBTASKS_DEFAULT = 32;

/**
 * Model-facing next action for each phase. The state section renders this so
 * the assembled prompt changes with the state and the declared transition is
 * what the model is asked to perform next.
 */
const PHASE_DIRECTIVES = Object.freeze({
  intake: 'Call vb_orient to run intent clarification and the Chief-of-Staff briefing in one step.',
  orientation:
    'Call vb_decompose with division-routed subtasks; execution waves and iteration bounds are computed by the orchestrator, not chosen by the model.',
  decomposition: 'Call vb_delegate to dispatch the ready execution wave to the real division sub-agents.',
  delegation:
    'Call vb_handoff as division results return, then vb_review with any remaining gaps.',
  review:
    'Follow the review outcome: gaps within the review bound return to re-delegation carrying the reviewer feedback; otherwise the orchestration advances to synthesis.',
  synthesis:
    'Write one synthesized recommendation from the recorded handoffs; the orchestrator runs no data tools itself.',
  done: 'Orchestration is complete; do not start further division work.',
});

function fail(message) {
  const err = new Error(message);
  err.code = 'VB_ORCH_INVALID';
  throw err;
}

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim().length === 0) {
    fail(`${label} must be a non-empty string`);
  }
  return v.trim();
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    fail(`${label} must be a non-negative integer`);
  }
  return v;
}

/**
 * Normalize orchestrator configuration. Pure.
 */
export function normalizeConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const maxReviewRounds =
    cfg.maxReviewRounds === undefined
      ? MAX_REVIEW_ROUNDS_DEFAULT
      : assertNonNegativeInt(cfg.maxReviewRounds, 'maxReviewRounds');
  const maxSubtasks =
    cfg.maxSubtasks === undefined
      ? MAX_SUBTASKS_DEFAULT
      : assertNonNegativeInt(cfg.maxSubtasks, 'maxSubtasks');
  if (maxSubtasks === 0) fail('maxSubtasks must be >= 1');
  const defaultMode = cfg.defaultMode === undefined ? 'parallel' : cfg.defaultMode;
  if (defaultMode !== 'parallel' && defaultMode !== 'sequential') {
    fail("defaultMode must be 'parallel' or 'sequential'");
  }
  return Object.freeze({ maxReviewRounds, maxSubtasks, defaultMode });
}

/**
 * Validate a subtask descriptor. Pure.
 */
export function validateSubtask(subtask) {
  if (!isPlainObject(subtask)) fail('subtask must be an object');
  const id = assertNonEmptyString(subtask.id, 'subtask.id');
  const division = assertNonEmptyString(subtask.division, 'subtask.division');
  if (!DIVISIONS.includes(division)) {
    fail(`subtask.division '${division}' is not a known division`);
  }
  const question = assertNonEmptyString(subtask.question, 'subtask.question');
  const mode = subtask.mode === undefined ? null : subtask.mode;
  if (mode !== null && mode !== 'parallel' && mode !== 'sequential') {
    fail("subtask.mode must be 'parallel' or 'sequential' when provided");
  }
  const dependsOn = subtask.dependsOn === undefined ? [] : subtask.dependsOn;
  if (!Array.isArray(dependsOn)) fail('subtask.dependsOn must be an array');
  for (const dep of dependsOn) assertNonEmptyString(dep, 'subtask.dependsOn entry');
  return Object.freeze({ id, division, question, mode, dependsOn: Object.freeze([...dependsOn]) });
}

/**
 * Validate a full plan. Pure.
 */
export function validatePlan(plan, config) {
  const cfg = normalizeConfig(config);
  if (!isPlainObject(plan)) fail('plan must be an object');
  const query = assertNonEmptyString(plan.query, 'plan.query');
  const rawSubtasks = plan.subtasks;
  if (!Array.isArray(rawSubtasks) || rawSubtasks.length === 0) {
    fail('plan.subtasks must be a non-empty array');
  }
  if (rawSubtasks.length > cfg.maxSubtasks) {
    fail(`plan.subtasks exceeds maxSubtasks (${cfg.maxSubtasks})`);
  }
  const subtasks = rawSubtasks.map(validateSubtask);
  const ids = new Set();
  for (const s of subtasks) {
    if (ids.has(s.id)) fail(`duplicate subtask id '${s.id}'`);
    ids.add(s.id);
  }
  for (const s of subtasks) {
    for (const dep of s.dependsOn) {
      if (!ids.has(dep)) fail(`subtask '${s.id}' depends on unknown '${dep}'`);
      if (dep === s.id) fail(`subtask '${s.id}' cannot depend on itself`);
    }
  }
  // cycle detection (Kahn)
  const indeg = new Map(subtasks.map((s) => [s.id, s.dependsOn.length]));
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const queue = subtasks.filter((s) => s.dependsOn.length === 0).map((s) => s.id);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited += 1;
    for (const s of subtasks) {
      if (s.dependsOn.includes(cur)) {
        const next = indeg.get(s.id) - 1;
        indeg.set(s.id, next);
        if (next === 0) queue.push(s.id);
      }
    }
  }
  if (visited !== subtasks.length) fail('plan.subtasks contains a dependency cycle');
  return Object.freeze({ query, subtasks: Object.freeze(subtasks), byId });
}

/**
 * Compute execution waves: each wave is a set of subtask ids that may run
 * concurrently. Sequential-mode subtasks are forced into their own wave.
 * Pure.
 */
export function computeWaves(plan, config) {
  const cfg = normalizeConfig(config);
  const validated = validatePlan(plan, cfg);
  const remaining = new Map(validated.subtasks.map((s) => [s.id, s]));
  const completed = new Set();
  const waves = [];
  let guard = 0;
  while (remaining.size > 0) {
    guard += 1;
    if (guard > validated.subtasks.length + 1) fail('wave computation did not converge');
    const ready = [];
    for (const s of remaining.values()) {
      if (s.dependsOn.every((d) => completed.has(d))) ready.push(s);
    }
    if (ready.length === 0) fail('no runnable subtask; dependency graph is unsatisfiable');
    const sequential = ready.filter((s) => (s.mode ?? cfg.defaultMode) === 'sequential');
    const parallel = ready.filter((s) => (s.mode ?? cfg.defaultMode) === 'parallel');
    if (sequential.length > 0) {
      const chosen = sequential[0];
      waves.push(Object.freeze([chosen.id]));
      completed.add(chosen.id);
      remaining.delete(chosen.id);
    } else {
      waves.push(Object.freeze(parallel.map((s) => s.id)));
      for (const s of parallel) {
        completed.add(s.id);
        remaining.delete(s.id);
      }
    }
  }
  return Object.freeze(waves.map((w) => Object.freeze([...w])));
}

/**
 * Decide the next phase given current state. Pure.
 */
export function nextPhase(state) {
  if (!isPlainObject(state)) fail('state must be an object');
  const phase = state.phase;
  if (!PHASES.includes(phase)) fail(`unknown phase '${phase}'`);
  switch (phase) {
    case 'intake':
      return 'orientation';
    case 'orientation':
      return 'decomposition';
    case 'decomposition':
      return 'delegation';
    case 'delegation':
      return 'review';
    case 'review': {
      const gaps = Array.isArray(state.reviewGaps) ? state.reviewGaps : [];
      const rounds = Number.isInteger(state.reviewRounds) ? state.reviewRounds : 0;
      const maxRounds = Number.isInteger(state.maxReviewRounds)
        ? state.maxReviewRounds
        : MAX_REVIEW_ROUNDS_DEFAULT;
      if (gaps.length > 0 && rounds < maxRounds) return 'delegation';
      return 'synthesis';
    }
    case 'synthesis':
      return 'done';
    case 'done':
      return 'done';
    default:
      fail(`unhandled phase '${phase}'`);
  }
}

/**
 * Route a subtask to a division. Pure; deterministic keyword mapping.
 */
export function routeDivision(question) {
  const q = assertNonEmptyString(question, 'question').toLowerCase();
  const rules = [
    ['target-identification', ['gwas', 'genetic', 'crispr', 'essential', 'perturbation', 'single-cell', 'expression', 'target id']],
    ['target-safety', ['safety', 'toxicity', 'adverse', 'pathway', 'interaction', 'off-target', 'knockout']],
    ['modality-selection', ['modality', 'antibody', 'adc', 'small molecule', 'protac', 'druggab', 'structure', 'tractab']],
    ['clinical-officers', ['trial', 'clinical', 'endpoint', 'survival', 'cohort', 'regulatory', 'label']],
  ];
  for (const [division, keywords] of rules) {
    for (const kw of keywords) {
      if (q.includes(kw)) return division;
    }
  }
  return 'target-identification';
}

/**
 * Build the orchestrator state machine. Pure factory.
 */
export function createOrchestratorState(query, config) {
  const cfg = normalizeConfig(config);
  const q = assertNonEmptyString(query, 'query');
  return {
    id: randomUUID(),
    query: q,
    phase: 'intake',
    maxReviewRounds: cfg.maxReviewRounds,
    maxSubtasks: cfg.maxSubtasks,
    defaultMode: cfg.defaultMode,
    reviewRounds: 0,
    reviewGaps: [],
    reviewFeedback: [],
    subtasks: [],
    waves: [],
    completed: [],
    handoffs: [],
    dispatches: [],
    briefing: null,
    clarification: null,
  };
}

/**
 * Record the parallel orientation stage (clarification + briefing). Pure.
 */
export function recordOrientation(state, { clarification, briefing }) {
  if (!isPlainObject(state)) fail('state must be an object');
  if (state.phase !== 'intake') fail(`recordOrientation requires phase 'intake', got '${state.phase}'`);
  const clar = clarification === undefined ? null : clarification;
  const brief = briefing === undefined ? null : briefing;
  if (clar !== null && typeof clar !== 'string') fail('clarification must be a string or null');
  if (brief !== null && typeof brief !== 'string') fail('briefing must be a string or null');
  return {
    ...state,
    phase: 'orientation',
    clarification: clar,
    briefing: brief,
  };
}

/**
 * Record the decomposition stage. Pure.
 */
export function recordDecomposition(state, plan) {
  if (!isPlainObject(state)) fail('state must be an object');
  if (state.phase !== 'orientation') {
    fail(`recordDecomposition requires phase 'orientation', got '${state.phase}'`);
  }
  const validated = validatePlan(plan, {
    maxReviewRounds: state.maxReviewRounds,
    maxSubtasks: state.maxSubtasks,
    defaultMode: state.defaultMode,
  });
  const waves = computeWaves(plan, {
    maxReviewRounds: state.maxReviewRounds,
    maxSubtasks: state.maxSubtasks,
    defaultMode: state.defaultMode,
  });
  return {
    ...state,
    phase: 'decomposition',
    subtasks: validated.subtasks.map((s) => ({ ...s })),
    waves: waves.map((w) => [...w]),
  };
}

/**
 * Record a delegation handoff. Pure.
 */
export function recordHandoff(state, { subtaskId, division, summary }) {
  if (!isPlainObject(state)) fail('state must be an object');
  if (state.phase !== 'decomposition' && state.phase !== 'delegation') {
    fail(`recordHandoff requires phase 'decomposition' or 'delegation', got '${state.phase}'`);
  }
  const sid = assertNonEmptyString(subtaskId, 'subtaskId');
  const div = assertNonEmptyString(division, 'division');
  if (!DIVISIONS.includes(div)) fail(`unknown division '${div}'`);
  const sum = summary === undefined ? '' : summary;
  if (typeof sum !== 'string') fail('summary must be a string');
  const handoffs = [...state.handoffs, { subtaskId: sid, division: div, summary: sum }];
  const completed = state.completed.includes(sid) ? state.completed : [...state.completed, sid];
  return { ...state, phase: 'delegation', handoffs, completed };
}

/**
 * Record the real division runs dispatched for one delegation pass. Pure.
 */
export function recordDispatch(state, { entries }) {
  if (!isPlainObject(state)) fail('state must be an object');
  if (state.phase !== 'decomposition' && state.phase !== 'delegation') {
    fail(`recordDispatch requires phase 'decomposition' or 'delegation', got '${state.phase}'`);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    fail('dispatch entries must be a non-empty array');
  }
  const dispatches = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) fail('dispatch entry must be an object');
    const subtaskId = assertNonEmptyString(entry.subtaskId, 'dispatch.subtaskId');
    const division = assertNonEmptyString(entry.division, 'dispatch.division');
    if (!DIVISIONS.includes(division)) fail(`unknown division '${division}'`);
    const kind = entry.kind === undefined ? 'subagent' : entry.kind;
    if (kind !== 'subagent' && kind !== 'agent' && kind !== 'unavailable') {
      fail("dispatch.kind must be 'subagent', 'agent', or 'unavailable'");
    }
    const ref = entry.ref === undefined ? '' : String(entry.ref);
    const summary = entry.summary === undefined ? '' : String(entry.summary);
    const wave = entry.wave === undefined ? 0 : assertNonNegativeInt(entry.wave, 'dispatch.wave');
    dispatches.push({ subtaskId, division, kind, ref, summary, wave });
  }
  return { ...state, phase: 'delegation', dispatches: [...state.dispatches, ...dispatches] };
}

/**
 * Record review outcome. Pure.
 */
export function recordReview(state, { gaps }) {
  if (!isPlainObject(state)) fail('state must be an object');
  if (state.phase !== 'delegation') {
    fail(`recordReview requires phase 'delegation', got '${state.phase}'`);
  }
  const g = gaps === undefined ? [] : gaps;
  if (!Array.isArray(g)) fail('gaps must be an array');
  for (const item of g) assertNonEmptyString(item, 'gap entry');
  return {
    ...state,
    phase: 'review',
    reviewGaps: [...g],
    reviewRounds: state.reviewRounds + 1,
  };
}

/**
 * Advance the state machine one step. Pure.
 *
 * A review that returns to delegation carries the reviewer feedback forward, so
 * the re-delegation prompt repeats exactly what the review found missing. The
 * feedback is dropped only when the orchestration leaves review for synthesis.
 */
export function advance(state) {
  if (!isPlainObject(state)) fail('state must be an object');
  const target = nextPhase(state);
  if (target === state.phase) return { ...state };
  if (state.phase === 'review' && target === 'delegation') {
    return {
      ...state,
      phase: 'delegation',
      reviewFeedback: [...state.reviewGaps],
      reviewGaps: [],
    };
  }
  if (state.phase === 'review' && target === 'synthesis') {
    return { ...state, phase: 'synthesis', reviewGaps: [], reviewFeedback: [] };
  }
  return { ...state, phase: target };
}

/**
 * Split the computed waves into dispatchable batches of subtask descriptors.
 * Pure; the orchestrator dispatches batches in order and each batch concurrently.
 */
export function createDispatchBatches(state) {
  if (!isPlainObject(state)) fail('state must be an object');
  const byId = new Map(state.subtasks.map((s) => [s.id, s]));
  return state.waves.map((wave, index) => {
    const subtasks = wave.map((id) => {
      const s = byId.get(id);
      if (!s) fail(`wave references unknown subtask '${id}'`);
      return { ...s };
    });
    return { wave: index + 1, subtasks };
  });
}

/**
 * Compose the prompt for one division run. Pure.
 */
export function buildDivisionPrompt({ division, question, feedback, wave }) {
  const div = assertNonEmptyString(division, 'division');
  if (!DIVISIONS.includes(div)) fail(`unknown division '${div}'`);
  const q = assertNonEmptyString(question, 'question');
  const waveNo = wave === undefined ? 1 : assertNonNegativeInt(wave, 'wave');
  const items = Array.isArray(feedback)
    ? feedback.filter((f) => typeof f === 'string' && f.trim().length > 0)
    : [];
  const lines = [
    `Virtual biotech division: ${div}`,
    `Execution wave: ${waveNo}`,
    `Task: ${q}`,
    'Work only on this task. Ground claims in evidence you can name, state uncertainty explicitly, and',
    'return a compact result with finding, evidence, confidence, and open gaps.',
    'Do not fabricate data, citations, or measurements.',
  ];
  if (items.length > 0) {
    lines.push('Reviewer feedback from the previous round:');
    for (const f of items) lines.push(`- ${f.trim()}`);
  }
  return lines.join('\n');
}

/**
 * Render the orchestrator state as a prompt section body. Pure.
 */
export function renderStateText(state) {
  if (!isPlainObject(state)) fail('state must be an object');
  const lines = [];
  lines.push(`Orchestration phase: ${state.phase}`);
  lines.push(`Query: ${state.query}`);
  if (state.briefing) lines.push(`Chief-of-Staff briefing: ${state.briefing}`);
  if (state.clarification) lines.push(`Clarified intent: ${state.clarification}`);
  if (state.subtasks.length > 0) {
    lines.push('Subtasks:');
    for (const s of state.subtasks) {
      lines.push(`- [${s.division}] ${s.id}: ${s.question}`);
    }
  }
  if (state.waves.length > 0) {
    lines.push(`Execution waves: ${state.waves.map((w) => `(${w.join(', ')})`).join(' -> ')}`);
  }
  const dispatches = Array.isArray(state.dispatches) ? state.dispatches : [];
  if (dispatches.length > 0) {
    lines.push('Dispatched division runs:');
    for (const d of dispatches) {
      const suffix = d.ref ? ` (${d.kind}: ${d.ref})` : ` (${d.kind})`;
      lines.push(`- ${d.subtaskId} -> ${d.division}${suffix}`);
    }
  }
  if (state.handoffs.length > 0) {
    lines.push('Handoffs:');
    for (const h of state.handoffs) {
      lines.push(`- ${h.subtaskId} -> ${h.division}: ${h.summary}`);
    }
  }
  lines.push(`Review rounds: ${state.reviewRounds}/${state.maxReviewRounds}`);
  if (state.reviewGaps.length > 0) {
    lines.push('Open review gaps:');
    for (const g of state.reviewGaps) lines.push(`- ${g}`);
  }
  const feedback = Array.isArray(state.reviewFeedback) ? state.reviewFeedback : [];
  if (feedback.length > 0) {
    lines.push('Reviewer feedback to resolve in this re-delegation:');
    for (const g of feedback) lines.push(`- ${g}`);
  }
  lines.push('The orchestrator routes and synthesizes only; it does not call data tools directly.');
  lines.push(`Next action: ${PHASE_DIRECTIVES[state.phase] ?? 'No further orchestration step.'}`);
  return lines.join('\n');
}

/**
 * Create the orchestrator service bound to a DSH context.
 */
export function createOrchestratorService(ctx, config) {
  const cfg = normalizeConfig(config);
  let state = null;
  const listeners = new Set();
  const errors = [];

  function notify() {
    for (const fn of listeners) {
      try {
        fn(state);
      } catch {
        // listener errors must not break orchestration
      }
    }
  }

  function setState(next) {
    state = next;
    notify();
    return state;
  }

  return {
    config: cfg,
    errors,
    start(query) {
      return setState(createOrchestratorState(query, cfg));
    },
    getState() {
      return state;
    },
    orient({ clarification, briefing }) {
      if (!state) fail('orchestrator not started');
      return setState(recordOrientation(state, { clarification, briefing }));
    },
    decompose(plan) {
      if (!state) fail('orchestrator not started');
      return setState(recordDecomposition(state, plan));
    },
    handoff(payload) {
      if (!state) fail('orchestrator not started');
      return setState(recordHandoff(state, payload));
    },
    dispatch(payload) {
      if (!state) fail('orchestrator not started');
      return setState(recordDispatch(state, payload));
    },
    review(payload) {
      if (!state) fail('orchestrator not started');
      return setState(recordReview(state, payload));
    },
    advance() {
      if (!state) fail('orchestrator not started');
      return setState(advance(state));
    },
    render() {
      if (!state) return '';
      return renderStateText(state);
    },
    subscribe(fn) {
      if (typeof fn !== 'function') fail('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/* ------------------------------------------------------------------ *
 * Real dispatch: the declared waves drive actual DSH child runs.
 * ------------------------------------------------------------------ */

const PROVIDER_PREFERENCE = Object.freeze(['fork', 'spawn', 'acp']);

function abortedError() {
  const err = new Error('orchestration dispatch aborted');
  err.code = 'ABORTED';
  return err;
}

/**
 * Resolve an optional host service without declaring it in `inject`.
 *
 * Cordis throws when a non-injected service property is read directly, and a
 * mandatory `inject` would keep this extension inactive in profiles that do not
 * provide the service. `reflect.get(name, false)` returns undefined instead.
 */
function optionalService(ctx, name) {
  if (!ctx || typeof ctx !== 'object') return null;
  if (ctx.reflect && typeof ctx.reflect.get === 'function') {
    try {
      return ctx.reflect.get(name, false) || null;
    } catch {
      return null;
    }
  }
  return Object.prototype.hasOwnProperty.call(ctx, name) ? ctx[name] || null : null;
}

function subagentRegistry(ctx) {
  const registry = optionalService(ctx, 'subagents');
  if (!registry) return null;
  if (typeof registry.startActivation !== 'function') return null;
  if (typeof registry.getProvider !== 'function') return null;
  return registry;
}

function pickProvider(registry, preferred) {
  const names = preferred ? [preferred, ...PROVIDER_PREFERENCE] : [...PROVIDER_PREFERENCE];
  for (const candidate of names) {
    if (registry.getProvider(candidate)) return candidate;
  }
  return null;
}

function childSurfaceSummary(child) {
  try {
    const surface = child && child.session ? child.session.surface : null;
    const nodes = surface && Array.isArray(surface.nodes) ? surface.nodes.length : 0;
    return nodes > 0
      ? `child run completed (${nodes} surface events); record its result with vb_handoff`
      : 'child run completed; record its result with vb_handoff';
  } catch {
    return 'child run completed; record its result with vb_handoff';
  }
}

/**
 * Dispatch one division subtask to a real DSH child run.
 *
 * The preferred path is the native subagent activation service, which streams
 * the child's result back into the parent turn. When that service is absent the
 * orchestrator creates a real child Agent, drives one turn, waits for idle and
 * disposes it. When neither is available the subtask is recorded as
 * unavailable instead of pretending it ran.
 */
async function dispatchOne(ctx, { subtask, wave, feedback, signal, agent, provider }) {
  const text = buildDivisionPrompt({
    division: subtask.division,
    question: subtask.question,
    feedback,
    wave,
  });
  const label = `[${subtask.division}] ${subtask.id}`;
  if (signal && signal.aborted) throw abortedError();
  try {
    const registry = subagentRegistry(ctx);
    if (agent && registry) {
      const chosen = pickProvider(registry, provider);
      if (chosen) {
        const activation = await registry.startActivation({
          provider: chosen,
          parent: agent,
          label,
          prompt: [{ type: 'text', text }],
          ...(signal ? { signal } : {}),
          delivery: 'parent',
        });
        const ref = activation && typeof activation.name === 'string' ? activation.name : '';
        return { kind: 'subagent', ref, summary: 'dispatched to a sub-agent; its result returns to this turn' };
      }
    }
    const agents = optionalService(ctx, 'agents');
    if (agent && agents && typeof agents.create === 'function') {
      const handle = await agents.create({
        sessionId: randomUUID(),
        meta: { title: label },
      });
      const child = handle && handle.agent ? handle.agent : handle;
      if (!child || typeof child.followup !== 'function') {
        if (handle && typeof handle.dispose === 'function') handle.dispose();
        return { kind: 'unavailable', ref: '', summary: 'agent registry returned no usable agent' };
      }
      if (signal && signal.aborted) throw abortedError();
      child.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      });
      if (typeof child.whenIdle === 'function') await child.whenIdle();
      const summary = childSurfaceSummary(child);
      const ref = child.id === undefined ? '' : String(child.id);
      if (handle && typeof handle.dispose === 'function') handle.dispose();
      return { kind: 'agent', ref, summary };
    }
    return { kind: 'unavailable', ref: '', summary: 'no sub-agent runtime available in this profile' };
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    return {
      kind: 'unavailable',
      ref: '',
      summary: `dispatch failed: ${err && err.message ? err.message : String(err)}`,
    };
  }
}

/**
 * Dispatch every computed wave in order; subtasks inside a wave run concurrently.
 * Sequential waves therefore act as real barriers between child runs.
 */
async function runDelegation(ctx, service, { agent, signal, provider }) {
  const state = service.getState();
  if (!state) fail('orchestrator not started');
  if (state.phase !== 'decomposition' && state.phase !== 'delegation') {
    fail(`delegation requires phase 'decomposition' or 'delegation', got '${state.phase}'`);
  }
  const feedback = Array.isArray(state.reviewFeedback) ? state.reviewFeedback : [];
  const batches = createDispatchBatches(state);
  const entries = [];
  for (const batch of batches) {
    if (signal && signal.aborted) throw abortedError();
    const settled = await Promise.all(
      batch.subtasks.map(async (subtask) => {
        const outcome = await dispatchOne(ctx, {
          subtask,
          wave: batch.wave,
          feedback,
          signal,
          agent,
          provider,
        });
        return { subtask, outcome };
      }),
    );
    for (const item of settled) {
      entries.push({
        subtaskId: item.subtask.id,
        division: item.subtask.division,
        kind: item.outcome.kind,
        ref: item.outcome.ref,
        summary: item.outcome.summary,
        wave: batch.wave,
      });
    }
  }
  service.dispatch({ entries });
  return service.getState();
}

/* ------------------------------------------------------------------ *
 * Model-visible control tools: the state machine's transitions are a
 * consequence of real tool calls inside a real agent turn.
 * ------------------------------------------------------------------ */

function jsonRender(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

const OUTPUT_SCHEMA = Object.freeze({ type: 'object', properties: {}, additionalProperties: true });

function makeTool({ toolName, description, parameters, run }) {
  return {
    name: toolName,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render: jsonRender },
    execute(args, exec) {
      const call = exec && exec.agent !== undefined ? exec.agent : undefined;
      return Promise.resolve(run(args && typeof args === 'object' ? args : {}, call, exec));
    },
  };
}

function summarize(service) {
  const state = service.getState();
  return {
    phase: state ? state.phase : 'idle',
    waves: state ? state.waves : [],
    reviewRounds: state ? state.reviewRounds : 0,
    maxReviewRounds: state ? state.maxReviewRounds : 0,
    reviewFeedback: state ? state.reviewFeedback : [],
    prompt: state ? renderStateText(state) : '',
  };
}

function createControlTools(service, ctx) {
  return [
    makeTool({
      toolName: 'vb_orient',
      description:
        'Virtual biotech orchestration: start (if needed) and record the parallel orientation stage — the clarified intent and the Chief-of-Staff briefing — in one atomic transition.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The program question under orchestration.' },
          clarification: { type: 'string', description: 'The clarified intent from the clarification pass.' },
          briefing: { type: 'string', description: 'The Chief-of-Staff briefing.' },
        },
        required: ['query'],
      },
      run(args) {
        const query = assertNonEmptyString(args.query, 'query');
        if (!service.getState()) service.start(query);
        const clarification = typeof args.clarification === 'string' ? args.clarification : null;
        const briefing = typeof args.briefing === 'string' ? args.briefing : null;
        service.orient({ clarification, briefing });
        return summarize(service);
      },
    }),
    makeTool({
      toolName: 'vb_decompose',
      description:
        'Virtual biotech orchestration: record the division-routed subtask plan. The orchestrator validates the dependency graph and computes the execution waves itself.',
      parameters: {
        type: 'object',
        properties: {
          subtasks: {
            type: 'array',
            description: 'Division-routed subtasks with id, division, question and optional dependsOn/mode.',
          },
        },
        required: ['subtasks'],
      },
      run(args) {
        const state = service.getState();
        if (!state) fail('orchestrator not started; call vb_orient first');
        const plan = { query: state.query, subtasks: args.subtasks };
        service.decompose(plan);
        const next = service.getState();
        return { ...summarize(service), waves: next.waves };
      },
    }),
    makeTool({
      toolName: 'vb_delegate',
      description:
        'Virtual biotech orchestration: dispatch the computed execution waves to real division sub-agents. Waves run in order and subtasks inside a wave run concurrently; the reviewer feedback of the previous round is carried into the re-delegation prompt.',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'Optional sub-agent provider name to force.' },
        },
        required: [],
      },
      async run(args, agent, exec) {
        const signal = exec && exec.signal ? exec.signal : undefined;
        const provider = typeof args.provider === 'string' ? args.provider : undefined;
        const state = await runDelegation(ctx, service, { agent, signal, provider });
        return { ...summarize(service), dispatches: state.dispatches };
      },
    }),
    makeTool({
      toolName: 'vb_handoff',
      description:
        'Virtual biotech orchestration: record a division result handed back to the orchestration, which marks the subtask complete and makes the next phase ready.',
      parameters: {
        type: 'object',
        properties: {
          subtaskId: { type: 'string', description: 'The subtask id returned by the division.' },
          division: {
            type: 'string',
            enum: ['target-identification', 'target-safety', 'modality-selection', 'clinical-officers'],
          },
          summary: { type: 'string', description: 'The compact division result.' },
        },
        required: ['subtaskId', 'division', 'summary'],
      },
      run(args) {
        service.handoff({
          subtaskId: args.subtaskId,
          division: args.division,
          summary: typeof args.summary === 'string' ? args.summary : '',
        });
        return summarize(service);
      },
    }),
    makeTool({
      toolName: 'vb_review',
      description:
        'Virtual biotech orchestration: record the review outcome. Gaps within the review bound send the orchestration back to delegation with the reviewer feedback attached; otherwise it advances to synthesis.',
      parameters: {
        type: 'object',
        properties: {
          gaps: { type: 'array', description: 'Open review gaps; empty when the work is complete.' },
        },
        required: ['gaps'],
      },
      run(args) {
        const gaps = Array.isArray(args.gaps) ? args.gaps : [];
        service.review({ gaps });
        service.advance();
        const next = service.getState();
        return { ...summarize(service), phase: next.phase, reviewFeedback: next.reviewFeedback };
      },
    }),
    makeTool({
      toolName: 'vb_advance',
      description:
        'Virtual biotech orchestration: advance the deterministic state machine one step (for example synthesis to done).',
      parameters: { type: 'object', properties: {}, required: [] },
      run() {
        service.advance();
        return summarize(service);
      },
    }),
    makeTool({
      toolName: 'vb_status',
      description:
        'Virtual biotech orchestration: read the current phase, waves, review rounds and reviewer feedback without changing state.',
      parameters: { type: 'object', properties: {}, required: [] },
      run() {
        return summarize(service);
      },
    }),
  ];
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') fail('ctx is required');
  const service = createOrchestratorService(ctx, config);

  const systemPrompt = optionalService(ctx, 'systemPrompt');
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    systemPrompt.section({
      name: SECTION_NAME,
      order: 900,
      text: () => {
        const s = service.getState();
        if (!s) {
          return 'Virtual Biotech orchestrator: idle (no active query). Call vb_orient to begin intent clarification and the Chief-of-Staff briefing.';
        }
        return renderStateText(s);
      },
    });
  }

  const disposers = [];
  const tools = ctx.tools;
  if (tools && typeof tools.register === 'function') {
    for (const definition of createControlTools(service, ctx)) {
      try {
        const dispose = tools.register(definition);
        if (typeof dispose === 'function') disposers.push(dispose);
      } catch (err) {
        service.errors.push(`tool '${definition.name}' not registered: ${err && err.message ? err.message : String(err)}`);
      }
    }
    if (disposers.length > 0 && typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => () => {
          for (const dispose of disposers.splice(0)) dispose();
        });
      } catch (err) {
        service.errors.push(`tool disposal not registered: ${err && err.message ? err.message : String(err)}`);
      }
    }
  }

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }
  // A plugin function's return value is interpreted as an effect by Cordis, and
  // the service object is not a disposer, so `apply` must not return it. The
  // service is reachable as ctx.virtualBiotechOrchestrator / ctx.reflect.get.
}

export default { name, inject, apply };