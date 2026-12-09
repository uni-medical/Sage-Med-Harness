// LOCKED: false
// LOCKED: false
const NAME = 'biolab-hier-orchestrator';
const PREFIX = 'biolabHierOrch';

const ROLES = ['planner', 'reasoner', 'executor', 'reflection', 'critic', 'reporter'];
const FAILURE_KINDS = ['code-error', 'model-mismatch', 'invalid-input', 'timeout', 'unknown'];
const FIX_ACTIONS = ['revise-code', 'substitute-model', 'retry', 'abort'];
const CRITERIA_KINDS = ['structural', 'statistical', 'semantic'];
const PHASES = ['plan', 'assign', 'execute', 'reflect', 'critic', 'replan', 'report', 'done', 'aborted'];

/** Turn-end reasons that end the orchestration pipeline with no retry. */
const TERMINAL_TURN_KINDS = ['forked'];
/** Map a host turn-end reason onto a failure class understood by the reflection stage. */
const REASON_FAILURE_KIND = {
  aborted: 'unknown',
  interrupted: 'unknown',
  blocked: 'invalid-input',
  'max-tokens': 'unknown',
};

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'than', 'then', 'them', 'they',
  'over', 'under', 'after', 'before', 'using', 'when', 'what', 'which', 'while', 'will', 'have',
  'each', 'both', 'also', 'such', 'only', 'more', 'most', 'some', 'any',
]);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function normalizeConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const maxReplans = Number.isInteger(cfg.maxReplans) && cfg.maxReplans >= 0 ? cfg.maxReplans : 2;
  const maxAttemptsPerTask =
    Number.isInteger(cfg.maxAttemptsPerTask) && cfg.maxAttemptsPerTask >= 1 ? cfg.maxAttemptsPerTask : 3;
  const maxTasks = Number.isInteger(cfg.maxTasks) && cfg.maxTasks >= 1 ? cfg.maxTasks : 64;
  return { maxReplans, maxAttemptsPerTask, maxTasks };
}

// ---- pure logic -----------------------------------------------------------

function validateSubgoal(subgoal, index) {
  assertPlainObject(subgoal, `subgoal[${index}]`);
  if (!isNonEmptyString(subgoal.id)) throw new TypeError(`subgoal[${index}].id must be a non-empty string`);
  if (!isNonEmptyString(subgoal.goal)) throw new TypeError(`subgoal[${index}].goal must be a non-empty string`);
  if (!ROLES.includes(subgoal.assignee)) {
    throw new TypeError(`subgoal[${index}].assignee must be one of ${ROLES.join(',')}`);
  }
  const deps = subgoal.dependsOn === undefined ? [] : subgoal.dependsOn;
  if (!Array.isArray(deps) || deps.some((d) => !isNonEmptyString(d))) {
    throw new TypeError(`subgoal[${index}].dependsOn must be an array of non-empty strings`);
  }
  return { id: subgoal.id, goal: subgoal.goal, assignee: subgoal.assignee, dependsOn: deps.slice() };
}

function planGoal(goal, subgoals, config) {
  if (!isNonEmptyString(goal)) throw new TypeError('goal must be a non-empty string');
  if (!Array.isArray(subgoals) || subgoals.length === 0) throw new TypeError('subgoals must be a non-empty array');
  const cfg = normalizeConfig(config);
  if (subgoals.length > cfg.maxTasks) {
    throw new RangeError(`subgoals length ${subgoals.length} exceeds maxTasks ${cfg.maxTasks}`);
  }
  const tasks = subgoals.map(validateSubgoal);
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) throw new Error(`duplicate subgoal id: ${t.id}`);
    ids.add(t.id);
  }
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (!ids.has(d)) throw new Error(`subgoal ${t.id} depends on unknown subgoal ${d}`);
      if (d === t.id) throw new Error(`subgoal ${t.id} depends on itself`);
    }
  }
  const order = topologicalOrder(tasks);
  return { goal, tasks, order, phase: 'assign', replans: 0 };
}

function topologicalOrder(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const indeg = new Map(tasks.map((t) => [t.id, t.dependsOn.length]));
  const dependents = new Map(tasks.map((t) => [t.id, []]));
  for (const t of tasks) for (const d of t.dependsOn) dependents.get(d).push(t.id);
  const ready = tasks.filter((t) => indeg.get(t.id) === 0).map((t) => t.id);
  ready.sort();
  const order = [];
  while (ready.length > 0) {
    const id = ready.shift();
    order.push(id);
    for (const dep of dependents.get(id)) {
      indeg.set(dep, indeg.get(dep) - 1);
      if (indeg.get(dep) === 0) {
        ready.push(dep);
        ready.sort();
      }
    }
  }
  if (order.length !== tasks.length) {
    const cyclic = tasks.filter((t) => !order.includes(t.id)).map((t) => t.id);
    throw new Error(`dependency cycle detected among: ${cyclic.join(',')}`);
  }
  return order;
}

function validateReasonerStep(step, knownTaskIds) {
  assertPlainObject(step, 'reasoner step');
  if (!isNonEmptyString(step.taskId)) throw new TypeError('step.taskId must be a non-empty string');
  if (!knownTaskIds.has(step.taskId)) throw new Error(`step references unknown task ${step.taskId}`);
  const modules = step.modules === undefined ? [] : step.modules;
  if (!Array.isArray(modules) || modules.some((m) => !isNonEmptyString(m))) {
    throw new TypeError('step.modules must be an array of non-empty strings');
  }
  return { taskId: step.taskId, modules: modules.slice() };
}

function reasonerAssemble(plan, steps) {
  assertPlainObject(plan, 'plan');
  if (!Array.isArray(plan.tasks)) throw new TypeError('plan.tasks must be an array');
  if (!Array.isArray(steps)) throw new TypeError('steps must be an array');
  const known = new Set(plan.tasks.map((t) => t.id));
  const normalized = steps.map((s) => validateReasonerStep(s, known));
  const seen = new Set();
  for (const s of normalized) {
    if (seen.has(s.taskId)) throw new Error(`duplicate reasoner step for task ${s.taskId}`);
    seen.add(s.taskId);
  }
  const missing = plan.tasks.filter((t) => !seen.has(t.id)).map((t) => t.id);
  const modules = [];
  for (const s of normalized) for (const m of s.modules) if (!modules.includes(m)) modules.push(m);
  return { steps: normalized, missingTasks: missing, modules, coherent: missing.length === 0 };
}

function classifyFailure(error) {
  if (error === null || error === undefined) return 'unknown';
  const kind = typeof error === 'object' ? error.kind : undefined;
  if (FAILURE_KINDS.includes(kind)) return kind;
  const msg = typeof error === 'string' ? error : typeof error.message === 'string' ? error.message : '';
  const lower = msg.toLowerCase();
  if (lower.includes('timeout') || lower.includes('timed out')) return 'timeout';
  if (lower.includes('syntax') || lower.includes('traceback') || lower.includes('exception')) return 'code-error';
  if (lower.includes('model') && (lower.includes('mismatch') || lower.includes('unsupported'))) return 'model-mismatch';
  if (lower.includes('invalid') || lower.includes('malformed')) return 'invalid-input';
  return 'unknown';
}

function reflectOnFailure(failure, attempt, config) {
  assertPlainObject(failure, 'failure');
  const cfg = normalizeConfig(config);
  const kind = classifyFailure(failure.error !== undefined ? failure.error : failure);
  const attempts = Number.isInteger(attempt) && attempt >= 1 ? attempt : 1;
  let action;
  if (kind === 'code-error') action = 'revise-code';
  else if (kind === 'model-mismatch') action = 'substitute-model';
  else if (kind === 'timeout' || kind === 'invalid-input') action = attempts < cfg.maxAttemptsPerTask ? 'retry' : 'abort';
  else action = attempts < cfg.maxAttemptsPerTask ? 'retry' : 'abort';
  if (attempts >= cfg.maxAttemptsPerTask && action !== 'abort') action = 'abort';
  return { kind, action, attempt: attempts, exhausted: action === 'abort' };
}

function criticEvaluate(criteria, output) {
  if (!Array.isArray(criteria) || criteria.length === 0) throw new TypeError('criteria must be a non-empty array');
  assertPlainObject(output, 'output');
  const results = criteria.map((c, i) => {
    assertPlainObject(c, `criteria[${i}]`);
    if (!CRITERIA_KINDS.includes(c.kind)) {
      throw new TypeError(`criteria[${i}].kind must be one of ${CRITERIA_KINDS.join(',')}`);
    }
    if (!isNonEmptyString(c.name)) throw new TypeError(`criteria[${i}].name must be a non-empty string`);
    const value = output[c.name];
    const passed = typeof c.check === 'function' ? Boolean(c.check(value)) : value !== undefined && value !== null;
    return { kind: c.kind, name: c.name, passed };
  });
  const failed = results.filter((r) => !r.passed);
  const decision = failed.length === 0 ? 'accept' : 'replan';
  return { results, failed, decision };
}

function nextPhase(state, event) {
  assertPlainObject(state, 'state');
  if (!PHASES.includes(state.phase)) throw new Error(`unknown phase ${state.phase}`);
  if (!isNonEmptyString(event)) throw new TypeError('event must be a non-empty string');
  const transitions = {
    plan: { planned: 'assign' },
    assign: { assigned: 'execute' },
    execute: { succeeded: 'critic', failed: 'reflect' },
    reflect: { fixed: 'execute', abort: 'aborted' },
    critic: { accept: 'report', replan: 'replan' },
    replan: { replanned: 'assign', exhausted: 'aborted' },
    report: { reported: 'done' },
    done: {},
    aborted: {},
  };
  const next = transitions[state.phase][event];
  if (!next) throw new Error(`invalid transition ${state.phase} --${event}-->`);
  return next;
}

function summarizeForPrompt(state) {
  assertPlainObject(state, 'state');
  const lines = [];
  lines.push(`phase=${state.phase}`);
  if (isNonEmptyString(state.goal)) lines.push(`goal=${state.goal}`);
  if (Array.isArray(state.order) && state.order.length > 0) lines.push(`order=${state.order.join('>')}`);
  if (Number.isInteger(state.replans)) lines.push(`replans=${state.replans}`);
  if (Array.isArray(state.failures) && state.failures.length > 0) {
    const last = state.failures[state.failures.length - 1];
    lines.push(`lastFailure=${last.kind}:${last.action}`);
  }
  return lines.join('\n');
}

// ---- critic / driver helpers (deterministic, no model calls) ---------------

function tokenize(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !STOPWORDS.has(t));
}

/**
 * Lexical proxy for the critic's `semantic` criterion: does the observed
 * assistant output mention any content token of the orchestration goal?
 * Deliberately conservative — no observable output means the criterion fails.
 */
function goalAligned(text, goal) {
  const goalTokens = tokenize(goal);
  if (goalTokens.length === 0) return false;
  const textTokens = new Set(tokenize(text));
  if (textTokens.size === 0) return false;
  return goalTokens.some((t) => textTokens.has(t));
}

/** Extract plain text from a host assistant message content array. */
function assistantTextOf(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') out += part.text;
  }
  return out;
}

/**
 * Turn driver: advances the orchestration state machine from real host session
 * events instead of requiring an external caller to invoke the service.
 *
 * Scope: one orchestration pipeline at a time. The first session whose turn
 * ends while the pipeline is in `execute` becomes the bound session; turns of
 * other sessions are ignored so unrelated host activity cannot move the state.
 */
function createTurnDriver(options) {
  const { getState, api, config } = options;
  const log = [];
  let boundSessionId = null;
  let turn = null;
  let planSignature = '';
  const completed = new Set();
  const attempts = new Map();

  function syncPlan() {
    const st = getState();
    const signature = `${st.goal}|${st.order.join('>')}`;
    if (signature === planSignature) return st;
    planSignature = signature;
    completed.clear();
    attempts.clear();
    turn = null;
    return st;
  }

  function nextTaskId(st) {
    for (const id of st.order) {
      if (completed.has(id)) continue;
      const task = st.tasks.find((t) => t.id === id);
      if (task && task.dependsOn.every((d) => completed.has(d))) return id;
    }
    for (const id of st.order) if (!completed.has(id)) return id;
    return st.order.length > 0 ? st.order[st.order.length - 1] : null;
  }

  function handleDisposed(session) {
    if (session && session.id === boundSessionId) {
      boundSessionId = null;
      turn = null;
      log.push(`bound session ${String(session.id)} disposed`);
    }
  }

  function handleEvent(session, event) {
    if (!session || !event || typeof event.type !== 'string') return;
    try {
      const st = syncPlan();
      if (st.phase === 'done' || st.phase === 'aborted') return;
      const sessionId = session.id;
      if (event.type === 'turn/start') {
        if (st.phase !== 'execute') return;
        if (boundSessionId === null) boundSessionId = sessionId;
        if (sessionId !== boundSessionId) return;
        turn = { turn: event.data && event.data.turn, text: '' };
        return;
      }
      if (event.type === 'assistant/message') {
        if (sessionId !== boundSessionId || turn === null) return;
        turn.text += assistantTextOf(event.data && event.data.message);
        return;
      }
      if (event.type !== 'turn/end') return;
      if (st.phase !== 'execute') return;
      if (boundSessionId === null) boundSessionId = sessionId;
      if (sessionId !== boundSessionId) return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const reason = data.reason && typeof data.reason === 'object' ? data.reason : {};
      const text = turn !== null && turn.turn === data.turn ? turn.text : '';
      turn = null;
      if (TERMINAL_TURN_KINDS.includes(reason.kind)) {
        log.push(`turn ${String(data.turn)} ended as ${String(reason.kind)}: pipeline untouched`);
        return;
      }
      const taskId = nextTaskId(st);
      if (taskId === null) {
        log.push(`turn ${String(data.turn)} ended with no planned task: pipeline untouched`);
        return;
      }
      if (reason.kind === 'completed') {
        completed.add(taskId);
        api.recordSuccess(taskId);
        const outcome = api.critique(
          [
            { kind: 'structural', name: 'turnCompleted', check: (v) => v === true },
            { kind: 'semantic', name: 'goalAligned', check: (v) => v === true },
          ],
          { turnCompleted: true, goalAligned: goalAligned(text, st.goal) },
        );
        log.push(`turn ${String(data.turn)} completed task ${taskId} -> ${outcome.phase}`);
        if (outcome.phase === 'report') {
          const done = getState();
          api.report(
            `orchestration summary: goal=${done.goal}; completed=${[...completed].join(',')}; replans=${done.replans}`,
          );
          log.push(`pipeline reported and finished for goal "${done.goal}"`);
        }
        return;
      }
      const kind = reason.kind === 'error' ? classifyFailure(reason.error) : REASON_FAILURE_KIND[reason.kind] || 'unknown';
      const attempt = (attempts.get(taskId) || 0) + 1;
      attempts.set(taskId, attempt);
      const advice = api.recordFailure(taskId, { kind, message: `turn ${String(data.turn)} ended as ${String(reason.kind)}` }, attempt);
      log.push(`turn ${String(data.turn)} failed task ${taskId} (${kind}/${advice.action}) -> ${getState().phase}`);
    } catch (error) {
      log.push(`driver error: ${error && error.message ? error.message : String(error)}`);
    }
  }

  return {
    handleEvent,
    handleDisposed,
    getLog: () => log.slice(),
  };
}

// ---- plugin ---------------------------------------------------------------

export const name = NAME;
export const inject = ['systemPrompt'];

/** Build the orchestration mechanism: the provided service plus its host turn driver. */
export function createOrchestrator(config) {
  const cfg = normalizeConfig(config);
  const state = {
    phase: 'plan',
    goal: '',
    tasks: [],
    order: [],
    replans: 0,
    failures: [],
    messages: [],
    seq: 0,
  };

  function emit(kind, payload) {
    state.seq += 1;
    const msg = { seq: state.seq, kind, payload };
    state.messages.push(msg);
    return msg;
  }

  const service = {
    getState() {
      return {
        phase: state.phase,
        goal: state.goal,
        tasks: state.tasks.map((t) => ({ ...t, dependsOn: t.dependsOn.slice() })),
        order: state.order.slice(),
        replans: state.replans,
        failures: state.failures.map((f) => ({ ...f })),
        messages: state.messages.map((m) => ({ ...m })),
      };
    },
    plan(goal, subgoals) {
      const planned = planGoal(goal, subgoals, cfg);
      state.goal = planned.goal;
      state.tasks = planned.tasks;
      state.order = planned.order;
      state.phase = nextPhase(state, 'planned');
      emit('plan', { goal: planned.goal, order: planned.order.slice() });
      return { order: planned.order.slice(), phase: state.phase };
    },
    assemble(steps) {
      const result = reasonerAssemble({ tasks: state.tasks }, steps);
      emit('assign', { modules: result.modules.slice(), missingTasks: result.missingTasks.slice() });
      if (result.coherent) state.phase = nextPhase(state, 'assigned');
      return result;
    },
    recordSuccess(taskId) {
      if (!isNonEmptyString(taskId)) throw new TypeError('taskId must be a non-empty string');
      emit('execute', { taskId, ok: true });
      state.phase = nextPhase(state, 'succeeded');
      return state.phase;
    },
    recordFailure(taskId, error, attempt) {
      if (!isNonEmptyString(taskId)) throw new TypeError('taskId must be a non-empty string');
      emit('execute', { taskId, ok: false });
      state.phase = nextPhase(state, 'failed');
      const advice = reflectOnFailure({ error }, attempt, cfg);
      state.failures.push({ taskId, kind: advice.kind, action: advice.action, attempt: advice.attempt });
      emit('reflect', { taskId, ...advice });
      state.phase = nextPhase(state, advice.exhausted ? 'abort' : 'fixed');
      return advice;
    },
    critique(criteria, output) {
      const result = criticEvaluate(criteria, output);
      emit('critic', { decision: result.decision, failed: result.failed.map((f) => f.name) });
      if (result.decision === 'accept') {
        state.phase = nextPhase(state, 'accept');
      } else {
        state.phase = nextPhase(state, 'replan');
        if (state.replans >= cfg.maxReplans) {
          state.phase = nextPhase(state, 'exhausted');
        } else {
          state.replans += 1;
          state.phase = nextPhase(state, 'replanned');
        }
      }
      return { ...result, phase: state.phase, replans: state.replans };
    },
    report(summary) {
      if (!isNonEmptyString(summary)) throw new TypeError('summary must be a non-empty string');
      emit('report', { summary });
      state.phase = nextPhase(state, 'reported');
      return state.phase;
    },
  };

  // The mechanism is driven by the host: a real session turn that ends while the
  // pipeline is executing decides success/failure, feeds the reflection stage,
  // and runs the critic — no external caller has to advance the pipeline.
  const driver = createTurnDriver({
    config: cfg,
    getState: () => service.getState(),
    api: {
      recordSuccess: (taskId) => service.recordSuccess(taskId),
      recordFailure: (taskId, error, attempt) => service.recordFailure(taskId, error, attempt),
      critique: (criteria, output) => service.critique(criteria, output),
      report: (summary) => service.report(summary),
    },
  });

  return { service, driver, summarize: () => summarizeForPrompt(state) };
}

export function apply(ctx, config) {
  const orchestrator = createOrchestrator(config);
  const { service, driver, summarize } = orchestrator;

  ctx.provide(`${PREFIX}Service`, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => driver.handleEvent(session, event), { global: true });
    ctx.on('session/disposed', (session) => driver.handleDisposed(session), { global: true });
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}State`,
      order: 900,
      text: () => `[${NAME}] current orchestration state:\n${summarize()}`,
    });
  }
}

export const __test__ = {
  planGoal,
  topologicalOrder,
  reasonerAssemble,
  classifyFailure,
  reflectOnFailure,
  criticEvaluate,
  nextPhase,
  summarizeForPrompt,
  normalizeConfig,
  createTurnDriver,
  tokenize,
  goalAligned,
  assistantTextOf,
  ROLES,
  FAILURE_KINDS,
  FIX_ACTIONS,
  CRITERIA_KINDS,
  PHASES,
};