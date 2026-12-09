// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pgxai-state-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'pgxaiStateOrchestrator';
const STAGES = ['extract', 'annotate', 'fda', 'recs'];
const STAGE_DEPS = {
  extract: [],
  annotate: ['extract'],
  fda: [],
  recs: ['annotate', 'fda'],
};
const STATUS = ['pending', 'completed', 'requires-reexecution'];
const DEFAULT_MAX_ATTEMPTS = 3;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertStage(stage) {
  if (typeof stage !== 'string' || !STAGES.includes(stage)) {
    throw new Error(`unknown stage: ${String(stage)}`);
  }
}

function assertStatus(status) {
  if (typeof status !== 'string' || !STATUS.includes(status)) {
    throw new Error(`unknown status: ${String(status)}`);
  }
}

/**
 * Create an empty case state record.
 * Pure function; no I/O.
 */
export function createCaseState(caseId, options = {}) {
  if (typeof caseId !== 'string' || caseId.length === 0) {
    throw new Error('caseId must be a non-empty string');
  }
  const maxAttempts = options.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : options.maxAttempts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('maxAttempts must be a positive integer');
  }
  const stages = {};
  for (const stage of STAGES) {
    stages[stage] = { status: 'pending', attempts: 0, lastError: null, updatedAt: null };
  }
  return {
    caseId,
    goal: typeof options.goal === 'string' ? options.goal : `complete processing for case ${caseId}`,
    maxAttempts,
    stages,
    log: [],
    finished: false,
    stopReason: null,
  };
}

/**
 * Return a new state with one stage transitioned. Never mutates input.
 */
export function transitionStage(state, stage, status, detail = {}) {
  if (!isPlainObject(state) || !isPlainObject(state.stages)) {
    throw new Error('state must be a case state object');
  }
  assertStage(stage);
  assertStatus(status);
  const current = state.stages[stage];
  if (!current) throw new Error(`stage not present in state: ${stage}`);
  const nextStage = {
    status,
    attempts: current.attempts,
    lastError: current.lastError,
    updatedAt: detail.at === undefined ? null : detail.at,
  };
  if (status === 'requires-reexecution') {
    nextStage.attempts = current.attempts + 1;
    nextStage.lastError = typeof detail.error === 'string' ? detail.error : 'unspecified failure';
  }
  if (status === 'completed') {
    nextStage.lastError = null;
  }
  const stages = { ...state.stages, [stage]: nextStage };
  return { ...state, stages };
}

/**
 * Append a log entry (tool invocation record) to the state. Never mutates input.
 */
export function appendLog(state, entry) {
  if (!isPlainObject(state) || !Array.isArray(state.log)) {
    throw new Error('state must be a case state object');
  }
  if (!isPlainObject(entry)) throw new Error('log entry must be an object');
  if (typeof entry.action !== 'string' || entry.action.length === 0) {
    throw new Error('log entry requires a non-empty action');
  }
  const record = {
    seq: state.log.length,
    action: entry.action,
    stage: entry.stage === undefined ? null : entry.stage,
    outcome: entry.outcome === undefined ? null : entry.outcome,
    detail: entry.detail === undefined ? null : entry.detail,
  };
  return { ...state, log: [...state.log, record] };
}

/**
 * Perceive: summarize current stage statuses.
 */
export function perceive(state) {
  if (!isPlainObject(state) || !isPlainObject(state.stages)) {
    throw new Error('state must be a case state object');
  }
  const summary = {};
  for (const stage of STAGES) {
    const s = state.stages[stage];
    summary[stage] = s ? s.status : 'pending';
  }
  return summary;
}

/**
 * Reason: pick the next action given the perceived state.
 * Returns {action:'run'|'stop', stage?, reason}.
 * Deterministic: stage order is fixed, dependencies respected, retry budget enforced.
 */
export function selectNextAction(state) {
  if (!isPlainObject(state) || !isPlainObject(state.stages)) {
    throw new Error('state must be a case state object');
  }
  const maxAttempts = Number.isInteger(state.maxAttempts) ? state.maxAttempts : DEFAULT_MAX_ATTEMPTS;
  const blocked = [];
  for (const stage of STAGES) {
    const s = state.stages[stage] || { status: 'pending', attempts: 0 };
    if (s.status === 'completed') continue;
    const deps = STAGE_DEPS[stage];
    const depsReady = deps.every((d) => {
      const ds = state.stages[d];
      return ds && ds.status === 'completed';
    });
    if (!depsReady) {
      blocked.push({ stage, reason: 'dependency-not-completed' });
      continue;
    }
    if (s.attempts >= maxAttempts) {
      blocked.push({ stage, reason: 'retry-budget-exhausted' });
      continue;
    }
    return { action: 'run', stage, reason: s.status === 'requires-reexecution' ? 'retry' : 'pending' };
  }
  if (blocked.length > 0) {
    return { action: 'stop', stage: null, reason: 'blocked', blocked };
  }
  return { action: 'stop', stage: null, reason: 'all-stages-completed' };
}

/**
 * Terminate check: all required stages completed.
 */
export function isFinished(state) {
  if (!isPlainObject(state) || !isPlainObject(state.stages)) {
    throw new Error('state must be a case state object');
  }
  return STAGES.every((stage) => {
    const s = state.stages[stage];
    return s && s.status === 'completed';
  });
}

/**
 * Apply a tool outcome to the state: transition + log, and mark finished when done.
 */
export function applyToolOutcome(state, stage, outcome, at = null) {
  assertStage(stage);
  if (!isPlainObject(outcome)) throw new Error('outcome must be an object');
  let next = state;
  if (outcome.ok === true) {
    next = transitionStage(next, stage, 'completed', { at });
  } else {
    next = transitionStage(next, stage, 'requires-reexecution', {
      at,
      error: typeof outcome.error === 'string' ? outcome.error : 'tool failed',
    });
  }
  next = appendLog(next, {
    action: outcome.ok === true ? 'tool-completed' : 'tool-failed',
    stage,
    outcome: outcome.ok === true ? 'ok' : 'error',
    detail: outcome.error === undefined ? null : String(outcome.error),
  });
  if (isFinished(next)) {
    next = { ...next, finished: true, stopReason: 'all-stages-completed' };
  }
  return next;
}

/**
 * Run the perceive–reason–act loop against a tool registry.
 * tools: { [stage]: async (state) => ({ok:boolean, error?:string, result?:any}) }
 * Returns the final state. Deterministic given deterministic tools.
 */
export async function runController(initialState, tools, options = {}) {
  if (!isPlainObject(tools)) throw new Error('tools must be an object');
  const maxSteps = Number.isInteger(options.maxSteps) ? options.maxSteps : 64;
  if (maxSteps < 1) throw new Error('maxSteps must be a positive integer');
  let state = initialState;
  let steps = 0;
  while (steps < maxSteps) {
    const decision = selectNextAction(state);
    if (decision.action === 'stop') {
      return { ...state, finished: true, stopReason: decision.reason };
    }
    const tool = tools[decision.stage];
    if (typeof tool !== 'function') {
      state = appendLog(state, {
        action: 'tool-missing',
        stage: decision.stage,
        outcome: 'error',
        detail: 'no tool registered for stage',
      });
      state = transitionStage(state, decision.stage, 'requires-reexecution', {
        error: 'no tool registered for stage',
      });
      steps += 1;
      continue;
    }
    let outcome;
    try {
      outcome = await tool(state);
    } catch (err) {
      outcome = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    if (!isPlainObject(outcome)) outcome = { ok: false, error: 'tool returned non-object' };
    state = applyToolOutcome(state, decision.stage, outcome);
    steps += 1;
  }
  return { ...state, finished: false, stopReason: 'max-steps-exceeded' };
}

/**
 * Render a compact status line for prompt injection.
 */
export function renderStatus(state) {
  if (!isPlainObject(state) || !isPlainObject(state.stages)) {
    throw new Error('state must be a case state object');
  }
  const parts = STAGES.map((stage) => {
    const s = state.stages[stage] || { status: 'pending', attempts: 0 };
    return `${stage}=${s.status}(attempts=${s.attempts})`;
  });
  return `case ${state.caseId}: ${parts.join(' ')}; finished=${state.finished === true}`;
}

export function apply(ctx, config = {}) {
  const maxAttempts = Number.isInteger(config.maxAttempts) ? config.maxAttempts : DEFAULT_MAX_ATTEMPTS;
  const cases = new Map();

  const service = {
    createCase(caseId, options = {}) {
      const state = createCaseState(caseId, { maxAttempts, ...options });
      cases.set(caseId, state);
      return state;
    },
    getCase(caseId) {
      return cases.get(caseId) || null;
    },
    listCases() {
      return [...cases.keys()];
    },
    perceive(caseId) {
      const state = cases.get(caseId);
      if (!state) throw new Error(`unknown case: ${caseId}`);
      return perceive(state);
    },
    nextAction(caseId) {
      const state = cases.get(caseId);
      if (!state) throw new Error(`unknown case: ${caseId}`);
      return selectNextAction(state);
    },
    recordOutcome(caseId, stage, outcome) {
      const state = cases.get(caseId);
      if (!state) throw new Error(`unknown case: ${caseId}`);
      const next = applyToolOutcome(state, stage, outcome, new Date().toISOString());
      cases.set(caseId, next);
      return next;
    },
    async run(caseId, tools, options = {}) {
      const state = cases.get(caseId);
      if (!state) throw new Error(`unknown case: ${caseId}`);
      const final = await runController(state, tools, options);
      cases.set(caseId, final);
      return final;
    },
    renderStatus(caseId) {
      const state = cases.get(caseId);
      if (!state) throw new Error(`unknown case: ${caseId}`);
      return renderStatus(state);
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}-status`,
      order: 60,
      text: () => {
        const ids = service.listCases();
        if (ids.length === 0) return 'No active orchestration cases.';
        return ids.map((id) => renderStatus(cases.get(id))).join('\n');
      },
    });
  }

  return service;
}
