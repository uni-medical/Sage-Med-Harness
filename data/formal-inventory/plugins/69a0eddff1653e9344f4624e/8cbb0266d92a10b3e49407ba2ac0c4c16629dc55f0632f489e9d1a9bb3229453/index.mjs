// LOCKED: false
// LOCKED: false
// CellVoyager Algorithm 1 outer loop as a deterministic, domain-agnostic
// orchestration extension service. It performs pure state transitions only:
// no model calls, no code execution, no network access. The host Agent keeps
// the native AgentFactory/agent-loop; this plugin only adds a side service and
// a system-prompt guidance section.
const NAME = 'cellvoyager-orchestration-loop';
const PREFIX = 'cellvoyagerLoop';
const SERVICE_NAME = `${PREFIX}Service`;

const ACTIONS = Object.freeze({
  REFLECT: 'reflect',
  CODE: 'code',
  EXECUTE: 'execute',
  FIX: 'fix',
  REPLAN: 'replan',
  REPORT: 'report',
  DONE: 'done',
});

function isPositiveInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonNegativeInt(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function normalizePlan(plan) {
  if (!Array.isArray(plan) || plan.length === 0) {
    throw new TypeError('plan must be a non-empty array of step strings');
  }
  const steps = plan.map((s, i) => {
    assertNonEmptyString(s, `plan[${i}]`);
    return s.trim();
  });
  const seen = new Set();
  for (const s of steps) {
    if (seen.has(s)) {
      throw new Error(`duplicate plan step: ${s}`);
    }
    seen.add(s);
  }
  return steps;
}

function extractCode(payload) {
  if (typeof payload === 'string') {
    assertNonEmptyString(payload, 'code');
    return payload.trim();
  }
  if (payload && typeof payload === 'object') {
    for (const key of ['code', 'source', 'text', 'content', 'description']) {
      const value = payload[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  throw new TypeError('code must be a non-empty string or an object with non-empty code/source/text/content/description');
}

function createTrajectory(options = {}) {
  const maxSteps = options.maxSteps === undefined ? 8 : options.maxSteps;
  const maxFixAttempts = options.maxFixAttempts === undefined ? 3 : options.maxFixAttempts;
  if (!isPositiveInt(maxSteps)) {
    throw new TypeError('maxSteps must be a positive integer');
  }
  if (!isNonNegativeInt(maxFixAttempts)) {
    throw new TypeError('maxFixAttempts must be a non-negative integer');
  }
  assertNonEmptyString(options.hypothesis, 'hypothesis');
  const plan = normalizePlan(options.plan);

  return {
    hypothesis: options.hypothesis.trim(),
    maxSteps,
    maxFixAttempts,
    plan,
    cursor: 0,
    stepIndex: 0,
    phase: ACTIONS.REFLECT,
    fixAttempts: 0,
    lastError: null,
    reflections: [],
    codes: [],
    executions: [],
    fixes: [],
    replans: [],
    report: null,
    finished: false,
  };
}

function cloneState(state) {
  return {
    ...state,
    plan: state.plan.slice(),
    reflections: state.reflections.slice(),
    codes: state.codes.slice(),
    executions: state.executions.slice(),
    fixes: state.fixes.slice(),
    replans: state.replans.slice(),
  };
}

function nextAction(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state is required');
  }
  if (state.finished) {
    return { action: ACTIONS.DONE, stepIndex: state.stepIndex, remainingSteps: 0 };
  }
  if (state.stepIndex >= state.maxSteps) {
    return { action: ACTIONS.REPORT, stepIndex: state.stepIndex, remainingSteps: 0 };
  }
  if (state.cursor >= state.plan.length) {
    return { action: ACTIONS.REPORT, stepIndex: state.stepIndex, remainingSteps: 0 };
  }
  const remainingSteps = Math.max(0, state.maxSteps - state.stepIndex);
  const base = {
    stepIndex: state.stepIndex,
    remainingSteps,
    step: state.plan[state.cursor],
    fixAttemptsUsed: state.fixAttempts,
    fixAttemptsLeft: Math.max(0, state.maxFixAttempts - state.fixAttempts),
  };
  if (state.phase === ACTIONS.REFLECT) {
    return { action: ACTIONS.REFLECT, ...base };
  }
  if (state.phase === ACTIONS.CODE) {
    return { action: ACTIONS.CODE, ...base };
  }
  if (state.phase === ACTIONS.EXECUTE) {
    return { action: ACTIONS.EXECUTE, ...base };
  }
  if (state.phase === ACTIONS.FIX) {
    return { action: ACTIONS.FIX, ...base, lastError: state.lastError };
  }
  if (state.phase === ACTIONS.REPLAN) {
    return { action: ACTIONS.REPLAN, ...base, lastError: state.lastError };
  }
  throw new Error(`unknown phase: ${state.phase}`);
}

function recordReflection(state, feedback) {
  assertNonEmptyString(feedback, 'feedback');
  if (state.phase !== ACTIONS.REFLECT) {
    throw new Error(`recordReflection requires phase reflect, got ${state.phase}`);
  }
  const next = cloneState(state);
  next.reflections.push({ stepIndex: state.stepIndex, feedback: feedback.trim() });
  next.phase = ACTIONS.CODE;
  return next;
}

// Algorithm 1 lines 5-6: the host records the generated code, which moves the
// trajectory from planning code to executing it. The host must never edit the
// phase by hand.
function recordCode(state, payload) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state is required');
  }
  if (state.phase !== ACTIONS.CODE) {
    throw new Error(`recordCode requires phase code, got ${state.phase}`);
  }
  const code = extractCode(payload);
  const next = cloneState(state);
  next.codes.push({
    stepIndex: state.stepIndex,
    step: state.plan[state.cursor],
    code,
  });
  next.phase = ACTIONS.EXECUTE;
  return next;
}

function recordExecution(state, result = {}) {
  if (state.phase !== ACTIONS.EXECUTE) {
    throw new Error(`recordExecution requires phase execute, got ${state.phase}`);
  }
  const ok = result.ok === true;
  const output = result.output === undefined ? '' : String(result.output);
  const error = result.error === undefined || result.error === null ? null : String(result.error);
  if (!ok && (error === null || error.trim() === '')) {
    throw new TypeError('failed execution requires a non-empty error message');
  }
  const next = cloneState(state);
  next.executions.push({
    stepIndex: state.stepIndex,
    step: state.plan[state.cursor],
    ok,
    output,
    error,
  });
  if (ok) {
    next.fixAttempts = 0;
    next.lastError = null;
    next.phase = ACTIONS.REPLAN;
  } else {
    next.lastError = error;
    if (state.fixAttempts < state.maxFixAttempts) {
      next.phase = ACTIONS.FIX;
    } else {
      next.phase = ACTIONS.REPLAN;
    }
  }
  return next;
}

function recordFix(state, fix = {}) {
  if (state.phase !== ACTIONS.FIX) {
    throw new Error(`recordFix requires phase fix, got ${state.phase}`);
  }
  if (state.fixAttempts >= state.maxFixAttempts) {
    throw new Error('fix budget exhausted');
  }
  assertNonEmptyString(fix.code, 'fix.code');
  const next = cloneState(state);
  next.fixAttempts = state.fixAttempts + 1;
  next.fixes.push({
    stepIndex: state.stepIndex,
    attempt: next.fixAttempts,
    code: fix.code.trim(),
  });
  next.phase = ACTIONS.EXECUTE;
  return next;
}

function recordReplan(state, plan) {
  if (state.phase !== ACTIONS.REPLAN) {
    throw new Error(`recordReplan requires phase replan, got ${state.phase}`);
  }
  const steps = normalizePlan(plan);
  const next = cloneState(state);
  next.replans.push({
    stepIndex: state.stepIndex,
    fromCursor: state.cursor,
    plan: steps.slice(),
  });
  // Replanning replaces the remaining plan rather than appending to it.
  next.plan = steps;
  next.cursor = 0;
  next.stepIndex = state.stepIndex + 1;
  next.fixAttempts = 0;
  next.lastError = null;
  next.phase = ACTIONS.REFLECT;
  return next;
}

function recordReport(state, report) {
  if (state.phase !== ACTIONS.REPORT && !(state.stepIndex >= state.maxSteps)) {
    throw new Error('recordReport requires report phase or exhausted step budget');
  }
  assertNonEmptyString(report, 'report');
  const next = cloneState(state);
  next.report = report.trim();
  next.finished = true;
  next.phase = ACTIONS.DONE;
  return next;
}

function summarize(state) {
  if (!state || typeof state !== 'object') {
    throw new TypeError('state is required');
  }
  const okExecutions = state.executions.filter((e) => e.ok).length;
  const failedExecutions = state.executions.length - okExecutions;
  return {
    hypothesis: state.hypothesis,
    stepsCompleted: state.stepIndex,
    maxSteps: state.maxSteps,
    fixAttemptsUsed: state.fixAttempts,
    maxFixAttempts: state.maxFixAttempts,
    reflections: state.reflections.length,
    codes: state.codes.length,
    executions: state.executions.length,
    okExecutions,
    failedExecutions,
    fixes: state.fixes.length,
    replans: state.replans.length,
    finished: state.finished,
    hasReport: state.report !== null,
  };
}

function createService() {
  return {
    createTrajectory,
    nextAction,
    recordReflection,
    recordCode,
    recordExecution,
    recordFix,
    recordReplan,
    recordReport,
    summarize,
    actions: ACTIONS,
  };
}

export {
  ACTIONS,
  createService,
  createTrajectory,
  nextAction,
  recordReflection,
  recordCode,
  recordExecution,
  recordFix,
  recordReplan,
  recordReport,
  summarize,
};

export const name = NAME;
// apply() reads ctx.systemPrompt, so the service must be declared in inject;
// otherwise Cordis refuses the access during activation. The native Agent
// factory and session injection stay untouched.
export const inject = ['systemPrompt'];

export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const service = createService();
  ctx.provide(SERVICE_NAME, service);
  ctx.systemPrompt.section({
    name: `${PREFIX}Guidance`,
    order: 60,
    text:
      'CellVoyager orchestration guidance (cellvoyager-loop): drive exploration with the ' +
      'deterministic outer loop plan -> self-critique (reflect) -> code -> execute -> ' +
      '(fix up to F attempts) -> interpret -> replan. Use ' +
      `${SERVICE_NAME} to record every transition and to track the T-step budget and the ` +
      'F-fix budget; after F fixes fail, replan with a replacement plan instead of fixing ' +
      'again; after T steps write the report. Do not repeat an executed step verbatim.',
  });
  return service;
}

export default { name, inject, apply };