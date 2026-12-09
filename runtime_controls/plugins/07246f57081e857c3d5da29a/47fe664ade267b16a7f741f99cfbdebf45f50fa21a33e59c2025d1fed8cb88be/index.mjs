// LOCKED: false
// LOCKED: false
//
// scBaseCount / SRAgent supervisor-worker orchestration extension service.
//
// Paper basis (bioRxiv 2025.02.27.640494, section 2.2 and Methods 5.1): SRAgent
// decomposes the curation task into supervisor/worker sub-tasks (find-datasets,
// metadata, ontology, entrez), runs the independent ones asynchronously in
// parallel, passes only each sub-task's final result back to the supervisor, and
// throttles NCBI traffic (3-5 datasets per run, one run every 1-5 minutes, peak
// 300 datasets per hour).
//
// Scope of this plugin: it does NOT replace the native DSH agent loop or the
// AgentFactory. It registers a deterministic orchestration service plus a
// prefixed systemPrompt section so the supervisor agent can decompose a task,
// route sub-tasks by capability, obtain an executable schedule that already
// honours concurrency and the rate windows, aggregate only final results, and
// gate individual external calls. Driving the resulting batches through real
// model/tool/external calls remains the supervisor's (agent loop's) job; this
// module supplies the deterministic decisions, not a second agent runtime.
import { randomUUID } from 'node:crypto';

export const name = 'scbasecount-supervisor-worker-orchestration';
export const inject = ['systemPrompt'];

const PREFIX = 'scbasecount-supervisor-worker';
const SERVICE_NAME = `${PREFIX}:orchestrator`;
const SECTION_NAME = `${PREFIX}:routing`;
const HOUR_MS = 3600000;
const MAX_RUN_HISTORY = 128;

export const DEFAULT_WORKERS = [
  { id: 'supervisor', capabilities: ['plan', 'aggregate'], children: ['discovery', 'metadata', 'ontology'] },
  { id: 'discovery', capabilities: ['dataset-discovery'], children: ['entrez'] },
  { id: 'entrez', capabilities: ['entrez-query'] },
  { id: 'metadata', capabilities: ['metadata-extraction'] },
  { id: 'ontology', capabilities: ['ontology-lookup'] },
];

// Defaults follow Methods 5.1: 3-5 datasets per run, runs every 1-5 minutes,
// peak 300 datasets per hour.
export const DEFAULT_LIMITS = {
  maxConcurrent: 3,
  windowMs: 60000,
  maxPerWindow: 5,
  peakPerHour: 300,
};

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

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

export function normalizeLimits(limits = {}) {
  if (!isPlainObject(limits)) throw new TypeError('limits must be an object');
  const maxConcurrent = assertPositiveInt(limits.maxConcurrent ?? DEFAULT_LIMITS.maxConcurrent, 'maxConcurrent');
  const windowMs = assertPositiveInt(limits.windowMs ?? DEFAULT_LIMITS.windowMs, 'windowMs');
  const maxPerWindow = assertPositiveInt(limits.maxPerWindow ?? DEFAULT_LIMITS.maxPerWindow, 'maxPerWindow');
  const peakPerHour = assertPositiveInt(limits.peakPerHour ?? DEFAULT_LIMITS.peakPerHour, 'peakPerHour');
  // The per-hour budget is derived from the window parameters as well, so a very
  // large peakPerHour cannot silently lift the window arithmetic.
  const perHourCap = Math.min(peakPerHour, Math.floor(HOUR_MS / windowMs) * maxPerWindow);
  return { maxConcurrent, windowMs, maxPerWindow, peakPerHour, perHourCap };
}

/**
 * Normalize a worker catalog.
 * worker: { id, capabilities: string[], children?: string[] }
 */
export function normalizeWorkers(workers) {
  if (!Array.isArray(workers) || workers.length === 0) {
    throw new TypeError('workers must be a non-empty array');
  }
  const byId = new Map();
  for (const w of workers) {
    if (!isPlainObject(w)) throw new TypeError('each worker must be an object');
    const id = assertNonEmptyString(w.id, 'worker.id');
    if (byId.has(id)) throw new TypeError(`duplicate worker id: ${id}`);
    if (!Array.isArray(w.capabilities) || w.capabilities.length === 0) {
      throw new TypeError(`worker ${id} must declare at least one capability`);
    }
    const capabilities = w.capabilities.map((c) => assertNonEmptyString(c, `worker ${id} capability`));
    const children = w.children === undefined ? [] : w.children;
    if (!Array.isArray(children)) throw new TypeError(`worker ${id} children must be an array`);
    byId.set(id, {
      id,
      capabilities: [...new Set(capabilities)],
      children: children.map((c) => assertNonEmptyString(c, `worker ${id} child`)),
    });
  }
  for (const w of byId.values()) {
    for (const child of w.children) {
      if (!byId.has(child)) throw new TypeError(`worker ${w.id} references unknown child ${child}`);
    }
  }
  return byId;
}

/**
 * Decompose a supervisor task into sub-tasks (DAG).
 * task: { id, steps: [{ id, capability, payload?, dependsOn?: string[] }] }
 * Returns { taskId, subtasks: [{ id, capability, payload, dependsOn }] }
 */
export function planTasks(task) {
  if (!isPlainObject(task)) throw new TypeError('task must be an object');
  const taskId = assertNonEmptyString(task.id, 'task.id');
  if (!Array.isArray(task.steps) || task.steps.length === 0) {
    throw new TypeError('task.steps must be a non-empty array');
  }
  const seen = new Set();
  const subtasks = [];
  for (const step of task.steps) {
    if (!isPlainObject(step)) throw new TypeError('each step must be an object');
    const id = assertNonEmptyString(step.id, 'step.id');
    if (seen.has(id)) throw new TypeError(`duplicate step id: ${id}`);
    seen.add(id);
    const capability = assertNonEmptyString(step.capability, `step ${id} capability`);
    const dependsOn = step.dependsOn === undefined ? [] : step.dependsOn;
    if (!Array.isArray(dependsOn)) throw new TypeError(`step ${id} dependsOn must be an array`);
    subtasks.push({
      id,
      capability,
      payload: step.payload === undefined ? null : step.payload,
      dependsOn: dependsOn.map((d) => assertNonEmptyString(d, `step ${id} dependency`)),
    });
  }
  for (const s of subtasks) {
    for (const d of s.dependsOn) {
      if (!seen.has(d)) throw new TypeError(`step ${s.id} depends on unknown step ${d}`);
      if (d === s.id) throw new TypeError(`step ${s.id} cannot depend on itself`);
    }
  }
  // Cycle detection (deterministic DFS over the declared dependencies).
  const state = new Map();
  const byId = new Map(subtasks.map((s) => [s.id, s]));
  const visit = (id) => {
    const st = state.get(id);
    if (st === 'done') return;
    if (st === 'visiting') throw new TypeError(`dependency cycle detected at ${id}`);
    state.set(id, 'visiting');
    for (const d of byId.get(id).dependsOn) visit(d);
    state.set(id, 'done');
  };
  for (const s of subtasks) visit(s.id);
  return { taskId, subtasks };
}

/**
 * Route a sub-task to a worker by capability.
 * Prefers the shallowest worker (fewest ancestors) that declares the capability,
 * so a nested worker (e.g. entrez under discovery) is reached through the
 * hierarchy only when the capability is not declared higher up. Ties are broken
 * by worker id for determinism.
 */
export function routeTask(subtask, workers) {
  if (!isPlainObject(subtask)) throw new TypeError('subtask must be an object');
  const capability = assertNonEmptyString(subtask.capability, 'subtask.capability');
  const byId = workers instanceof Map ? workers : normalizeWorkers(workers);
  const depth = new Map();
  const computeDepth = (id, guard) => {
    if (depth.has(id)) return depth.get(id);
    if (guard.has(id)) throw new TypeError(`worker hierarchy cycle at ${id}`);
    guard.add(id);
    const w = byId.get(id);
    let d = 0;
    for (const parent of byId.values()) {
      if (parent.children.includes(id)) d = Math.max(d, computeDepth(parent.id, guard) + 1);
    }
    guard.delete(id);
    depth.set(id, d);
    return d;
  };
  const candidates = [];
  for (const w of byId.values()) {
    if (w.capabilities.includes(capability)) {
      candidates.push({ id: w.id, depth: computeDepth(w.id, new Set()) });
    }
  }
  if (candidates.length === 0) {
    return { routed: false, capability, workerId: null, reason: 'no-worker-declares-capability' };
  }
  candidates.sort((a, b) => (a.depth - b.depth) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { routed: true, capability, workerId: candidates[0].id, depth: candidates[0].depth };
}

/**
 * Build an execution schedule honouring dependencies, the concurrency cap and
 * the rate windows.
 *
 * Semantics: the returned plan describes what may run *now*, i.e. inside the
 * current rate window. `maxPerWindow` items may be emitted in the window and at
 * most `perHourCap` in the hour; everything that does not fit is reported in
 * `deferred`/`throttled` so the supervisor retries it in a later window instead
 * of firing it. With no dependencies the emitted items are packed into batches
 * of at most `maxConcurrent`; with dependencies a batch only ever contains
 * sub-tasks whose dependencies were already emitted, so a dependency chain is
 * serialised even when it is throttled.
 *
 * options: { maxConcurrent, windowMs, maxPerWindow, peakPerHour }
 * Returns { batches: [{ index, items: [{ id, workerId }] }], emitted, throttled,
 *           deferred: string[], perHourCap, limits }
 */
export function scheduleBatch(plan, workers, options = {}) {
  if (!isPlainObject(plan) || !Array.isArray(plan.subtasks)) {
    throw new TypeError('plan must be an object with subtasks array');
  }
  const limits = normalizeLimits(options);
  const byId = workers instanceof Map ? workers : normalizeWorkers(workers);

  const routed = new Map();
  for (const s of plan.subtasks) {
    const r = routeTask(s, byId);
    if (!r.routed) throw new TypeError(`cannot route subtask ${s.id}: ${r.reason}`);
    routed.set(s.id, r.workerId);
  }

  const remaining = new Map(plan.subtasks.map((s) => [s.id, new Set(s.dependsOn)]));
  const done = new Set();
  const batches = [];
  let emitted = 0;

  while (done.size < plan.subtasks.length) {
    const ready = [];
    for (const s of plan.subtasks) {
      if (done.has(s.id)) continue;
      if (remaining.get(s.id).size === 0) ready.push(s.id);
    }
    if (ready.length === 0) throw new TypeError('unresolvable dependency graph');
    ready.sort();
    const windowRemaining = Math.max(0, limits.maxPerWindow - emitted);
    const hourRemaining = Math.max(0, limits.perHourCap - emitted);
    const capacity = Math.min(limits.maxConcurrent, windowRemaining, hourRemaining);
    if (capacity === 0) break;
    const take = ready.slice(0, capacity);
    const items = take.map((id) => ({ id, workerId: routed.get(id) }));
    batches.push({ index: batches.length, items });
    emitted += items.length;
    for (const id of take) {
      done.add(id);
      for (const deps of remaining.values()) deps.delete(id);
    }
  }

  const deferred = plan.subtasks.filter((s) => !done.has(s.id)).map((s) => s.id);
  return {
    batches,
    emitted,
    throttled: deferred.length,
    deferred,
    perHourCap: limits.perHourCap,
    limits: { ...limits },
  };
}

/**
 * Aggregate only final results back to the supervisor.
 * results: [{ id, workerId, output, intermediateOutputs? }]
 * Intermediate output bodies are never copied into the aggregate.
 */
export function aggregateResults(results) {
  if (!Array.isArray(results)) throw new TypeError('results must be an array');
  const finals = [];
  let suppressed = 0;
  for (const r of results) {
    if (!isPlainObject(r)) throw new TypeError('each result must be an object');
    const id = assertNonEmptyString(r.id, 'result.id');
    const workerId = assertNonEmptyString(r.workerId, 'result.workerId');
    const intermediate = r.intermediateOutputs === undefined
      ? 0
      : assertNonNegativeInt(r.intermediateOutputs, 'result.intermediateOutputs');
    suppressed += intermediate;
    finals.push({ id, workerId, output: r.output === undefined ? null : r.output });
  }
  finals.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { finals, suppressedIntermediateOutputs: suppressed, count: finals.length };
}

/**
 * Deterministic rate-limit gate for external API calls.
 *
 * state: { windowStart, windowCount, hourStart, hourCount }
 * `windowStart`/`hourStart` are the start instants of the current rate window
 * and the current rate hour. A call at or after `windowStart + windowMs`
 * (`hourStart + 3600000`) starts a fresh window (hour) whose count begins at
 * this call. Denied calls never advance a count and report the wait until the
 * blocking budget resets.
 */
export function rateLimitGate(state, now, options = {}) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
    throw new TypeError('now must be a non-negative finite number');
  }
  const limits = normalizeLimits(options);
  let { windowStart, hourStart } = state;
  if (typeof windowStart !== 'number' || !Number.isFinite(windowStart)) {
    throw new TypeError('state must include numeric windowStart and hourStart');
  }
  if (typeof hourStart !== 'number' || !Number.isFinite(hourStart)) {
    throw new TypeError('state must include numeric windowStart and hourStart');
  }
  let windowCount = assertNonNegativeInt(state.windowCount ?? 0, 'windowCount');
  let hourCount = assertNonNegativeInt(state.hourCount ?? 0, 'hourCount');

  if (now - windowStart >= limits.windowMs) {
    windowStart = now;
    windowCount = 0;
  }
  if (now - hourStart >= HOUR_MS) {
    hourStart = now;
    hourCount = 0;
  }

  const windowBlocked = windowCount >= limits.maxPerWindow;
  const hourBlocked = hourCount >= limits.peakPerHour;
  const allowed = !windowBlocked && !hourBlocked;
  const retryAfterMs = allowed
    ? 0
    : Math.max(
      windowBlocked ? limits.windowMs - (now - windowStart) : 0,
      hourBlocked ? HOUR_MS - (now - hourStart) : 0,
    );
  const next = allowed
    ? { windowStart, windowCount: windowCount + 1, hourStart, hourCount: hourCount + 1 }
    : { windowStart, windowCount, hourStart, hourCount };
  return { allowed, state: next, retryAfterMs };
}

function uniqueCapabilities(workers) {
  const caps = [];
  for (const w of workers) {
    for (const c of w.capabilities) if (!caps.includes(c)) caps.push(c);
  }
  return caps.sort();
}

export function describeWorkers(workers) {
  const lines = [];
  for (const w of workers) {
    lines.push(`- ${w.id}: ${w.capabilities.join(', ')}${w.children.length ? ` (children: ${w.children.join(', ')})` : ''}`);
  }
  return lines;
}

export function routingSectionText(service) {
  const workers = service.listWorkers();
  const limits = service.limits;
  const lines = [
    'Supervisor-worker orchestration (extension service, native agent loop preserved).',
    'Decompose the supervisor task into sub-tasks, route each sub-task by capability, then execute only the batches the orchestration service returns for the current rate window.',
    `Limits: maxConcurrent ${limits.maxConcurrent}; windowMs ${limits.windowMs}; maxPerWindow ${limits.maxPerWindow}; peakPerHour ${limits.peakPerHour}; perHourCap ${limits.perHourCap}.`,
    'Sub-tasks in schedule.deferred are throttled: retry them in the next window instead of firing them now.',
    'Return only each sub-task final result to the supervisor; suppressed intermediate outputs are counted, not copied.',
    'Worker catalog:',
    ...describeWorkers(workers),
  ];
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const workers = normalizeWorkers(config.workers ?? DEFAULT_WORKERS);
  const limits = normalizeLimits({
    maxConcurrent: config.maxConcurrent,
    windowMs: config.windowMs,
    maxPerWindow: config.maxPerWindow,
    peakPerHour: config.peakPerHour,
  });
  const limitsView = Object.freeze({ ...limits });
  const runs = new Map();
  const runOrder = [];

  const remember = (runId, record) => {
    runs.set(runId, record);
    runOrder.push(runId);
    while (runOrder.length > MAX_RUN_HISTORY) {
      const evicted = runOrder.shift();
      runs.delete(evicted);
    }
  };

  const service = {
    name: SERVICE_NAME,
    limits: limitsView,
    listWorkers() {
      return [...workers.values()].map((w) => ({ id: w.id, capabilities: [...w.capabilities], children: [...w.children] }));
    },
    plan(task) {
      const plan = planTasks(task);
      const schedule = scheduleBatch(plan, workers, limits);
      const runId = randomUUID();
      remember(runId, { runId, plan, schedule, createdAt: Date.now() });
      return { runId, plan, schedule };
    },
    route(subtask) {
      return routeTask(subtask, workers);
    },
    aggregate(results) {
      return aggregateResults(results);
    },
    gate(state, now) {
      return rateLimitGate(state, now, limits);
    },
    getRun(runId) {
      if (typeof runId !== 'string') return null;
      return runs.get(runId) ?? null;
    },
    capabilities() {
      return uniqueCapabilities(service.listWorkers());
    },
  };

  ctx.provide(SERVICE_NAME, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 40,
      text: () => routingSectionText(service),
    });
  }

  return service;
}