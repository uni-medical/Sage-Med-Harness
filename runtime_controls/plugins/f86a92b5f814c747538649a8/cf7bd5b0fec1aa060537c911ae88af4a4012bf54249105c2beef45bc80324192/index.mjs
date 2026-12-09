// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biomedagent-ie-orchestrator';
export const inject = ['systemPrompt'];

export const SERVICE_KEY = 'biomedagent-ie-orchestrator';
export const PROMPT_SECTION = 'biomedagent-ie-orchestrator-policy';

export const PHASES = Object.freeze(['planning', 'coding', 'execution']);
export const ERROR_DIMENSIONS = Object.freeze(['syntax', 'parameter', 'logic', 'format']);
export const DEFAULT_MAX_IE_ROUNDS = 3;

const PHASE_SET = new Set(PHASES);
const DIMENSION_SET = new Set(ERROR_DIMENSIONS);

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertPhase(phase) {
  if (!PHASE_SET.has(phase)) {
    throw new RangeError(`unknown phase: ${String(phase)}`);
  }
  return phase;
}

function assertNonNegativeInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  return v;
}

// ---------- 纯逻辑：轮次预算 ----------

/**
 * 一轮任务（run）自身的 IE 轮次账目。
 *
 * 语义遵循论文：每个任务、每个阶段最多 maxRounds 轮 IE；第 maxRounds 次
 * 失败/拒绝仍可修复，第 maxRounds + 1 次才超限（consume 返回 exhausted）。
 * planning 与 coding 各自独立计数，execution 没有 IE 预算。
 */
export function createRoundBudget(maxRounds = DEFAULT_MAX_IE_ROUNDS) {
  assertNonNegativeInt(maxRounds, 'maxRounds');
  const used = { planning: 0, coding: 0 };
  return {
    maxRounds,
    used,
    remaining(phase) {
      assertPhase(phase);
      if (phase === 'execution') return 0;
      return Math.max(0, maxRounds - used[phase]);
    },
    consume(phase) {
      assertPhase(phase);
      if (phase === 'execution') {
        throw new RangeError('execution phase has no IE budget');
      }
      if (used[phase] >= maxRounds) {
        return { ok: false, reason: 'exhausted', phase, used: used[phase], maxRounds };
      }
      used[phase] += 1;
      return { ok: true, phase, used: used[phase], maxRounds };
    },
    snapshot() {
      return { scope: 'run', maxRounds, used: { ...used } };
    },
  };
}

/**
 * 编排器级预算策略：只描述“每个任务、每个阶段”的上界，不保存跨任务用量。
 * 真实的账目由 startRun() 创建、存于该 run 内，describe(runId).budget 读取它。
 */
export function createBudgetPolicy(maxRounds = DEFAULT_MAX_IE_ROUNDS) {
  assertNonNegativeInt(maxRounds, 'maxRounds');
  return {
    scope: 'run',
    maxRounds,
    phases: [...PHASES],
    // 新任务开局可用的轮数（execution 不参与 IE 预算）。
    remaining(phase) {
      assertPhase(phase);
      return phase === 'execution' ? 0 : maxRounds;
    },
    // 策略本身不记账：任何阶段都必须使用具体 run 的账目。
    consume(phase) {
      assertPhase(phase);
      if (phase === 'execution') {
        throw new RangeError('execution phase has no IE budget');
      }
      throw new Error('IE budget is per run; use the budget of a run returned by startRun()');
    },
    forRun() {
      return createRoundBudget(maxRounds);
    },
    snapshot() {
      return { scope: 'run', maxRounds, used: { planning: 0, coding: 0 } };
    },
  };
}

// ---------- 纯逻辑：计划校验 ----------

export function validatePlan(plan) {
  if (!isPlainObject(plan)) {
    return { ok: false, errors: ['plan must be an object'] };
  }
  const errors = [];
  if (typeof plan.goal !== 'string' || plan.goal.trim() === '') {
    errors.push('goal must be a non-empty string');
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    errors.push('steps must be a non-empty array');
  } else {
    plan.steps.forEach((s, i) => {
      if (!isPlainObject(s)) {
        errors.push(`steps[${i}] must be an object`);
        return;
      }
      if (typeof s.id !== 'string' || s.id.trim() === '') {
        errors.push(`steps[${i}].id must be a non-empty string`);
      }
      if (typeof s.goal !== 'string' || s.goal.trim() === '') {
        errors.push(`steps[${i}].goal must be a non-empty string`);
      }
      if (s.tool !== undefined && s.tool !== null && typeof s.tool !== 'string') {
        errors.push(`steps[${i}].tool must be a string when present`);
      }
    });
    const ids = plan.steps.filter(isPlainObject).map((s) => s.id);
    const seen = new Set();
    for (const id of ids) {
      if (typeof id === 'string' && seen.has(id)) {
        errors.push(`duplicate step id: ${id}`);
      }
      if (typeof id === 'string') seen.add(id);
    }
  }
  return { ok: errors.length === 0, errors };
}

// ---------- 纯逻辑：错误分类 ----------

const DIMENSION_PATTERNS = [
  ['syntax', /SyntaxError|Unexpected token|IndentationError|ParseError|unexpected end of input/i],
  ['parameter', /TypeError|ArgumentError|missing required|unexpected keyword|invalid argument|wrong number of arguments/i],
  ['format', /JSON|schema|format|encoding|CSV|parse.*column|delimiter/i],
  ['logic', /AssertionError|assert|expected .* got|mismatch|invariant|out of range/i],
];

export function classifyError(error) {
  const message = typeof error === 'string'
    ? error
    : isPlainObject(error) && typeof error.message === 'string'
      ? error.message
      : '';
  if (message === '') {
    return { dimension: 'logic', confidence: 'low', reason: 'no message; defaulting to logic' };
  }
  for (const [dimension, pattern] of DIMENSION_PATTERNS) {
    if (pattern.test(message)) {
      return { dimension, confidence: 'high', reason: `matched ${dimension} pattern` };
    }
  }
  return { dimension: 'logic', confidence: 'low', reason: 'no pattern matched; defaulting to logic' };
}

export function groupErrorsByDimension(errors) {
  if (!Array.isArray(errors)) {
    throw new TypeError('errors must be an array');
  }
  const groups = { syntax: [], parameter: [], logic: [], format: [] };
  errors.forEach((err, index) => {
    const { dimension } = classifyError(err);
    if (!DIMENSION_SET.has(dimension)) {
      throw new RangeError(`unexpected dimension: ${dimension}`);
    }
    groups[dimension].push({ index, error: err });
  });
  return groups;
}

// ---------- 纯逻辑：共享资源池 ----------

export function createResourcePool(initial = {}) {
  if (!isPlainObject(initial)) {
    throw new TypeError('initial must be an object');
  }
  const store = new Map(Object.entries(initial));
  return {
    has(key) {
      return store.has(assertNonEmptyString(key, 'key'));
    },
    get(key) {
      return store.get(assertNonEmptyString(key, 'key'));
    },
    set(key, value) {
      store.set(assertNonEmptyString(key, 'key'), value);
      return value;
    },
    delete(key) {
      return store.delete(assertNonEmptyString(key, 'key'));
    },
    keys() {
      return [...store.keys()];
    },
    snapshot() {
      return Object.fromEntries(store.entries());
    },
  };
}

// ---------- 纯逻辑：状态机 ----------

const TRANSITIONS = Object.freeze({
  planning: ['coding', 'failed'],
  coding: ['execution', 'planning', 'failed'],
  execution: ['coding', 'succeeded', 'failed'],
  succeeded: [],
  failed: [],
});

export function canTransition(from, to) {
  if (!Object.prototype.hasOwnProperty.call(TRANSITIONS, from)) {
    throw new RangeError(`unknown state: ${String(from)}`);
  }
  if (!Object.prototype.hasOwnProperty.call(TRANSITIONS, to)) {
    throw new RangeError(`unknown state: ${String(to)}`);
  }
  return TRANSITIONS[from].includes(to);
}

export function transition(state, to) {
  if (!canTransition(state, to)) {
    throw new Error(`illegal transition: ${state} -> ${to}`);
  }
  return to;
}

// ---------- 编排器 ----------

export function createOrchestrator(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError('options must be an object');
  }
  const maxRounds = options.maxRounds === undefined ? DEFAULT_MAX_IE_ROUNDS : options.maxRounds;
  assertNonNegativeInt(maxRounds, 'maxRounds');
  // 编排器只持有每个任务的上界与共享资源池；IE 账目属于具体 run。
  const budgetPolicy = createBudgetPolicy(maxRounds);
  const pool = createResourcePool(options.resources || {});
  const runs = new Map();

  function startRun({ task, tools } = {}) {
    assertNonEmptyString(task, 'task');
    if (tools !== undefined && !Array.isArray(tools)) {
      throw new TypeError('tools must be an array when provided');
    }
    const runId = randomUUID();
    const run = {
      runId,
      task,
      tools: Array.isArray(tools) ? [...tools] : [],
      state: 'planning',
      plan: null,
      code: new Map(),
      testResults: new Map(),
      ieLog: [],
      budget: createRoundBudget(maxRounds),
      createdAt: Date.now(),
    };
    runs.set(runId, run);
    return { runId, state: run.state };
  }

  function getRun(runId) {
    const run = runs.get(assertNonEmptyString(runId, 'runId'));
    if (!run) throw new Error(`unknown runId: ${runId}`);
    return run;
  }

  function submitPlan(runId, plan) {
    const run = getRun(runId);
    if (run.state !== 'planning') {
      throw new Error(`submitPlan requires state planning, got ${run.state}`);
    }
    const check = validatePlan(plan);
    if (!check.ok) {
      const consume = run.budget.consume('planning');
      run.ieLog.push({ phase: 'planning', kind: 'plan-rejected', errors: check.errors, budget: consume });
      if (!consume.ok) {
        run.state = transition(run.state, 'failed');
        return { ok: false, state: run.state, errors: check.errors, reason: 'planning-ie-exhausted' };
      }
      return { ok: false, state: run.state, errors: check.errors, reason: 'plan-invalid', remaining: run.budget.remaining('planning') };
    }
    run.plan = plan;
    run.state = transition(run.state, 'coding');
    return { ok: true, state: run.state, stepCount: plan.steps.length };
  }

  function submitCode(runId, stepId, { code, tests } = {}) {
    const run = getRun(runId);
    if (run.state !== 'coding') {
      throw new Error(`submitCode requires state coding, got ${run.state}`);
    }
    assertNonEmptyString(stepId, 'stepId');
    assertNonEmptyString(code, 'code');
    assertNonEmptyString(tests, 'tests');
    if (!run.plan || !run.plan.steps.some((s) => s.id === stepId)) {
      throw new Error(`unknown stepId: ${stepId}`);
    }
    run.code.set(stepId, { code, tests });
    return { ok: true, stepId, codedSteps: run.code.size };
  }

  function beginExecution(runId) {
    const run = getRun(runId);
    if (run.state !== 'coding') {
      throw new Error(`beginExecution requires state coding, got ${run.state}`);
    }
    const missing = run.plan.steps.filter((s) => !run.code.has(s.id)).map((s) => s.id);
    if (missing.length > 0) {
      return { ok: false, reason: 'missing-code', missing };
    }
    run.state = transition(run.state, 'execution');
    return { ok: true, state: run.state };
  }

  function recordTestResult(runId, stepId, result) {
    const run = getRun(runId);
    if (run.state !== 'execution') {
      throw new Error(`recordTestResult requires state execution, got ${run.state}`);
    }
    assertNonEmptyString(stepId, 'stepId');
    if (!isPlainObject(result)) {
      throw new TypeError('result must be an object');
    }
    if (typeof result.passed !== 'boolean') {
      throw new TypeError('result.passed must be a boolean');
    }
    run.testResults.set(stepId, result);
    if (result.passed) {
      if (result.output !== undefined) {
        pool.set(`step:${stepId}:output`, result.output);
      }
      return { ok: true, stepId, passed: true };
    }
    const groups = groupErrorsByDimension(Array.isArray(result.errors) ? result.errors : []);
    const consume = run.budget.consume('coding');
    run.ieLog.push({ phase: 'coding', kind: 'test-failed', stepId, groups, budget: consume });
    if (!consume.ok) {
      run.state = transition(run.state, 'failed');
      return { ok: false, stepId, passed: false, groups, reason: 'coding-ie-exhausted', state: run.state };
    }
    run.state = transition(run.state, 'coding');
    return { ok: false, stepId, passed: false, groups, reason: 'repair-required', remaining: run.budget.remaining('coding'), state: run.state };
  }

  function finish(runId) {
    const run = getRun(runId);
    if (run.state !== 'execution') {
      throw new Error(`finish requires state execution, got ${run.state}`);
    }
    const allPassed = run.plan.steps.every((s) => {
      const r = run.testResults.get(s.id);
      return r && r.passed === true;
    });
    run.state = transition(run.state, allPassed ? 'succeeded' : 'failed');
    return { ok: allPassed, state: run.state };
  }

  function describe(runId) {
    const run = getRun(runId);
    return {
      runId: run.runId,
      state: run.state,
      task: run.task,
      toolCount: run.tools.length,
      stepCount: run.plan ? run.plan.steps.length : 0,
      codedSteps: run.code.size,
      testedSteps: run.testResults.size,
      ieLog: run.ieLog.map((e) => ({ phase: e.phase, kind: e.kind, budget: e.budget })),
      budget: run.budget.snapshot(),
    };
  }

  return {
    startRun,
    submitPlan,
    submitCode,
    beginExecution,
    recordTestResult,
    finish,
    describe,
    resources: pool,
    budget: budgetPolicy,
  };
}

// ---------- DSH 插件入口 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  if (!isPlainObject(config)) {
    throw new TypeError('config must be an object');
  }
  const maxRounds = config.maxRounds === undefined ? DEFAULT_MAX_IE_ROUNDS : config.maxRounds;
  const orchestrator = createOrchestrator({ maxRounds });

  if (typeof ctx.provide !== 'function') {
    throw new TypeError('ctx.provide is required to register the orchestration service');
  }
  ctx.provide(SERVICE_KEY, orchestrator);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 60,
      text: [
        'IE orchestration policy (biomedagent-ie-orchestrator):',
        '- Work in three phases: planning, coding, execution.',
        '- Planning: produce a plan with a goal and ordered steps; each step has id, goal, optional tool.',
        '- Coding: for each step produce code plus unit tests.',
        '- Execution: run tests; on failure classify errors into syntax/parameter/logic/format and return them to the programmer group.',
        `- IE rounds are capped at ${maxRounds} per phase, counted per task (planning and coding counted separately).`,
        '- When a phase budget is exhausted, mark the run failed and escalate to a human instead of retrying.',
      ].join('\n'),
    });
  }

  return orchestrator;
}