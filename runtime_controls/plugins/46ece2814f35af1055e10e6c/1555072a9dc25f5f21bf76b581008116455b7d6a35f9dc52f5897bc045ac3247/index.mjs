// LOCKED: false
// AutoBA-style three-phase orchestration (planning -> code generation -> execution).
//
// The module is a DSH *extension*: it registers one service (autobaOrchestrator) and
// one system-prompt runtime context. It does not replace the ReAct agent loop. What it
// adds over the plain loop is the AutoBA control algorithm: a numbered plan of
// bioinformatics sub-tasks, a per-sub-task code-generation phase, an execution phase
// whose observed error is fed back into the regenerated code prompt (ACR), a
// repeated-failure orchestration diagnostic, and a refusal to plan blacklisted tools.
//
// Executions are observed from real DSH session events (native `bash` tool calls and
// their results), so the phase transitions, the retry and the end of the plan are
// driven by what actually ran, not by a manually driven state machine.
//
// LIMITS: sub-task code is executed through the native bash tool; the orchestration
// does not sandbox it, does not validate tool exit codes beyond the native bash exit
// marker, and does not prove the biological correctness of a pipeline.

export const name = 'dsh-med-autoba-orchestrator';
export const inject = ['systemPrompt'];

const SERVICE = 'autobaOrchestrator';
const CONTEXT_NAME = SERVICE + '-state';
// Identity marker of the orchestration snapshot. It is emitted only while the
// pipeline has produced no execution record yet (the session's first snapshot); later
// snapshots keep the same order but use a different wording so one model request never
// accumulates several copies of the same marker (DSH keeps older snapshots in history).
const SNAPSHOT_MARKER = 'AutoBA-style orchestration';
const LATER_IDENTITY = 'AutoBA pipeline state';
const NOT_STARTED = SNAPSHOT_MARKER + ': not started.';
const PHASES = ['planning', 'code-generation', 'execution', 'done'];
const MAX_HISTORY_LINES = 10;
const MAX_DETAIL = 1200;
const MIN_GOAL_LENGTH = 12;

const STEP_LINE = /^\s*(\d+)\s*[).:]\s*(.+?)\s*$/;
const QUOTED = /"([^"]+)"/;
const VERSION = /\b(\d+\.\d+(?:\.\d+)*)\b/;

function fail(message) {
  throw new Error(SERVICE + ': ' + message);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function normalizeList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(label + ' must be an array');
  return value.map((entry) => {
    if (!isNonEmptyString(entry)) fail(label + ' must contain non-empty strings');
    return entry.trim();
  });
}

function validateInputs(input) {
  if (!input || typeof input !== 'object') fail('start() needs an input object');
  if (!isNonEmptyString(input.goal)) fail('goal must be a non-empty string describing the final goal');
  const goal = input.goal.trim();
  const dataPaths = normalizeList(input.dataPaths, 'dataPaths');
  if (dataPaths.length === 0) fail('dataPaths must contain at least one data path');
  if (goal.length < MIN_GOAL_LENGTH) {
    fail('goal length must be at least ' + MIN_GOAL_LENGTH + ' characters so the planner receives an analysable goal (got ' + goal.length + ')');
  }
  const dataDescriptions = normalizeList(input.dataDescriptions, 'dataDescriptions');
  if (dataDescriptions.length !== dataPaths.length) {
    fail('dataDescriptions length must equal dataPaths length (got ' + dataDescriptions.length + ' descriptions for ' + dataPaths.length + ' paths)');
  }
  return {
    dataPaths,
    dataDescriptions,
    goal,
    blacklist: normalizeList(input.blacklist, 'blacklist'),
  };
}

function dataLines(inputs) {
  return inputs.dataPaths.map((path, index) => '- ' + path + ': ' + inputs.dataDescriptions[index]);
}

function blacklistLine(inputs) {
  return 'Blacklist (never plan these): ' + (inputs.blacklist.length > 0 ? inputs.blacklist.join(', ') : '(none)');
}

function historyLines(state) {
  const recent = state.history.slice(-MAX_HISTORY_LINES);
  return recent.length > 0 ? recent.map((entry) => '- ' + entry) : ['- none yet'];
}

function completedCount(state) {
  return state.plan.filter((step) => state.results.some((result) => result.stepIndex === step.index && result.ok)).length;
}

function failedCount(state) {
  return state.results.filter((result) => !result.ok).length;
}

function stepLabel(step) {
  return step.software + (step.version ? ' ' + step.version : '');
}

function hasCode(state, index) {
  return state.codes.some((entry) => entry.stepIndex === index);
}

function hasSuccess(state, index) {
  return state.results.some((entry) => entry.stepIndex === index && entry.ok);
}

function attemptsFor(state, index) {
  return state.results.filter((entry) => entry.stepIndex === index && !entry.ok).length;
}

/** Parse a numbered planner output into sub-tasks. */
function parsePlan(plan) {
  if (!isNonEmptyString(plan)) fail('setPlan() needs a non-empty plan text');
  const steps = [];
  for (const rawLine of plan.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = STEP_LINE.exec(line);
    if (!match) continue;
    const index = Number(match[1]);
    if (!Number.isInteger(index) || index <= 0) fail('plan step numbers must be positive integers (got ' + match[1] + ')');
    const body = match[2];
    const quoted = QUOTED.exec(body);
    let software = quoted ? quoted[1].trim() : '';
    let version = '';
    const at = body.search(VERSION);
    const firstToken = body.split(/\s+/)[0];
    if (at !== -1) version = VERSION.exec(body.slice(at))[1];
    if (!software) software = firstToken.replace(/["'.,;]/g, '');
    if (!isNonEmptyString(software)) fail('plan step ' + index + ' does not name a software');
    let subTask = body;
    if (quoted) subTask = body.replace('"' + quoted[1] + '"', ' ');
    if (version) subTask = subTask.replace(version, ' ');
    subTask = subTask.replace(/\s+/g, ' ').trim();
    for (let guard = 0; guard < 6; guard += 1) {
      const stripped = subTask.replace(/^(?:use|using|with|via|by|to|run|apply|and)\b[\s,:-]*/i, '').trim();
      if (stripped === subTask) break;
      subTask = stripped;
    }
    subTask = subTask.replace(/^[-:,\s]+|[-:,\s]+$/g, '').trim();
    if (!subTask) subTask = body;
    steps.push({ index, software, version, subTask });
  }
  if (steps.length === 0) fail('plan has no numbered steps (expected lines such as `1) Use "Tool" 1.0 to do X`)');
  return steps;
}

function createState(inputs) {
  return {
    inputs,
    phase: 'planning',
    plan: [],
    cursor: 0,
    codes: [],
    results: [],
    history: [],
    diagnostics: [],
    lastFailure: null,
  };
}

function applyPlan(state, plan) {
  if (state.phase !== 'planning') fail('setPlan is only allowed in the planning phase (current phase: ' + state.phase + ')');
  const steps = parsePlan(plan);
  const seen = new Set();
  const duplicates = new Set();
  for (const step of steps) {
    if (seen.has(step.index)) duplicates.add(step.index);
    seen.add(step.index);
  }
  if (duplicates.size > 0) {
    fail('duplicate step number(s) in the plan: ' + [...duplicates].join(', ') + ' (a plan must not repeat a step)');
  }
  const raw = plan.toLowerCase();
  for (const banned of state.inputs.blacklist) {
    if (raw.includes(banned.toLowerCase())) {
      fail('plan uses blacklisted software "' + banned + '"; the planner output is refused');
    }
  }
  state.plan = steps;
  state.cursor = 0;
  state.phase = 'code-generation';
  state.history.push('Planned ' + steps.length + ' step(s): ' + steps.map((step) => step.index + '. ' + stepLabel(step)).join('; '));
  return state;
}

function submitCodeForCurrent(state, code) {
  if (state.phase !== 'code-generation') {
    fail('submitCode is only allowed in the code-generation phase (current phase: ' + state.phase + ')');
  }
  if (!isNonEmptyString(code)) fail('the generated code must be a non-empty string');
  const step = state.plan[state.cursor];
  if (!step) fail('no current step: the plan is done or has not been planned');
  if (hasSuccess(state, step.index)) fail('step ' + step.index + ' already succeeded; another code submission is refused');
  state.codes.push({ stepIndex: step.index, code: code.trim() });
  state.history.push('Generated code for step ' + step.index + ' (' + step.software + ')');
  state.phase = 'execution';
  return state;
}

function recordResult(state, result) {
  if (state.phase !== 'execution') {
    fail('submitResult is only allowed in the execution phase, after code was generated for the current step (current phase: ' + state.phase + ')');
  }
  const step = state.plan[state.cursor];
  if (!step) fail('no current step: the plan is done');
  if (!hasCode(state, step.index)) fail('cannot submit an execution result before code for step ' + step.index + ' was generated');
  const ok = Boolean(result && typeof result === 'object' ? result.ok : result);
  const detail = result && typeof result === 'object' && typeof result.detail === 'string' ? result.detail.trim() : '';
  const previousAttempts = attemptsFor(state, step.index);
  state.results.push({ stepIndex: step.index, ok, detail: ok ? '' : detail.slice(0, MAX_DETAIL) });
  if (ok) {
    state.history.push(
      'Step ' + step.index + ' (' + step.software + ') succeeded' + (previousAttempts > 0 ? ' after ' + previousAttempts + ' failed attempt(s)' : ''),
    );
    state.lastFailure = null;
    state.cursor += 1;
    state.phase = state.cursor >= state.plan.length ? 'done' : 'code-generation';
    return state;
  }
  const attempts = previousAttempts + 1;
  state.history.push('Step ' + step.index + ' (' + step.software + ') failed: ' + (detail || 'no error detail'));
  state.lastFailure = { stepIndex: step.index, attempts, detail: detail || 'execution reported a failure' };
  state.phase = 'code-generation';
  if (attempts >= 2) {
    state.diagnostics.push({
      kind: 'repeated-failure',
      stepIndex: step.index,
      attempts,
      detail: state.lastFailure.detail,
      message:
        'step ' + step.index + ' (' + step.software + ') failed ' + attempts +
        ' times; the regenerated code did not fix the observed error and the same sub-task stays current',
    });
  }
  return state;
}

/** Observe one real bash execution and drive the state machine from it. */
function observeExecution(state, observation) {
  if (!state) return state;
  if (state.phase !== 'code-generation' && state.phase !== 'execution') return state;
  const step = state.plan[state.cursor];
  if (!step) return state;
  const body = typeof observation.body === 'string' ? observation.body : '';
  const exit = /\[exit code:\s*(-?\d+)\]/i.exec(body);
  const ok = observation.isError === true ? false : exit === null || Number(exit[1]) === 0;
  let next = state;
  if (next.phase === 'code-generation') {
    const command = isNonEmptyString(observation.command) ? observation.command : '(bash command executed by the model)';
    try {
      next = submitCodeForCurrent(next, command);
    } catch {
      return state;
    }
  }
  try {
    return recordResult(next, { ok, detail: ok ? '' : body });
  } catch {
    return next;
  }
}

function renderContext(state) {
  const step = state.plan[state.cursor] || null;
  const total = state.plan.length;
  const completed = completedCount(state);
  const failed = failedCount(state);
  const fresh = state.codes.length === 0 && state.results.length === 0;
  const lines = [];
  lines.push(
    fresh
      ? SNAPSHOT_MARKER + ' (planning -> code generation -> execution; AutoBA-inspired extension, not a reproduction).'
      : LATER_IDENTITY + ' (orchestration snapshot for the active pipeline).',
  );
  lines.push('Phase: ' + state.phase);
  lines.push('Progress: ' + completed + '/' + total + ' steps (' + completed + ' completed, ' + failed + ' failed)');
  lines.push(
    'Current step: ' +
      (step
        ? step.index + ' (' + stepLabel(step) + '): ' + step.subTask
        : total === 0
          ? 'none (plan not set yet)'
          : 'none (plan complete)'),
  );
  lines.push('Goal: ' + state.inputs.goal);
  lines.push('Data list:');
  lines.push(...dataLines(state.inputs));
  lines.push(blacklistLine(state.inputs));
  if (state.lastFailure) {
    lines.push('Last failure (step ' + state.lastFailure.stepIndex + ', attempt ' + state.lastFailure.attempts + '): ' + state.lastFailure.detail);
  }
  lines.push('History:');
  lines.push(...historyLines(state));
  return lines.join('\n');
}

function planningPrompt(state) {
  const lines = [];
  lines.push('You are the planning stage of an AutoBA-style bioinformatics orchestrator.');
  lines.push('Global goal: ' + state.inputs.goal);
  lines.push('Data list:');
  lines.push(...dataLines(state.inputs));
  lines.push(blacklistLine(state.inputs));
  lines.push('History summary:');
  lines.push(...historyLines(state));
  lines.push('Produce a numbered plan (one line per sub-task) of the form:');
  lines.push('1) Use "Software" version to <sub-task>.');
  lines.push('Each sub-task must be executable by one shell command, and no blacklisted tool may appear.');
  return lines.join('\n');
}

function codeGenerationPrompt(state) {
  const step = state.plan[state.cursor];
  if (!step) fail('no current step: the plan is done or has not been planned');
  const lines = [];
  lines.push('You are the code-generation stage of an AutoBA-style bioinformatics orchestrator.');
  lines.push('Global goal: ' + state.inputs.goal);
  lines.push('Current sub-task: ' + step.index + '. ' + step.subTask);
  lines.push('Software: ' + step.software + (step.version ? ' ' + step.version : ''));
  lines.push('Planned pipeline:');
  for (const planned of state.plan) {
    lines.push('- ' + planned.index + '. ' + stepLabel(planned) + ': ' + planned.subTask);
  }
  lines.push('History summary:');
  lines.push(...historyLines(state));
  if (state.lastFailure && state.lastFailure.stepIndex === step.index) {
    lines.push('Previous attempt failed with the observed error (regenerate the code to fix it):');
    lines.push(state.lastFailure.detail);
  }
  lines.push('Return one shell command that performs this sub-task; it will be executed with the bash tool.');
  return lines.join('\n');
}

function summarize(state) {
  const step = state.plan[state.cursor] || null;
  return {
    phase: state.phase,
    goal: state.inputs.goal,
    totalSteps: state.plan.length,
    completedSteps: completedCount(state),
    failedAttempts: failedCount(state),
    currentStep: step ? { ...step } : null,
    diagnostics: state.diagnostics.map((entry) => ({ ...entry })),
    lastFailure: state.lastFailure ? { ...state.lastFailure } : null,
    history: state.history.slice(),
  };
}

/** Deep (JSON) copy so callers cannot mutate the live state machine. */
function view(state) {
  return JSON.parse(
    JSON.stringify({
      inputs: state.inputs,
      phase: state.phase,
      plan: state.plan,
      cursor: state.cursor,
      codes: state.codes,
      results: state.results,
      history: state.history,
      diagnostics: state.diagnostics,
      lastFailure: state.lastFailure,
    }),
  );
}

/**
 * Create the orchestration pipeline without touching any DSH context. `apply` wires it
 * to the real context; the unit tests drive the same object.
 */
function createPipeline(config = {}) {
  let state = null;
  let boundSession = null;
  const pendingCalls = new Map();

  if (config && config.inputs) state = createState(validateInputs(config.inputs));

  function requireState() {
    if (!state) fail('the orchestration has not been started; call start(inputs) first');
    return state;
  }

  const service = {
    start(inputs) {
      state = createState(validateInputs(inputs));
      boundSession = null;
      pendingCalls.clear();
      return view(state);
    },
    setPlan(plan) {
      applyPlan(requireState(), plan);
      return view(state);
    },
    submitCode(code) {
      submitCodeForCurrent(requireState(), code);
      return view(state);
    },
    submitResult(result) {
      recordResult(requireState(), result);
      return view(state);
    },
    currentStep() {
      const current = requireState();
      const step = current.plan[current.cursor];
      return step ? { ...step } : null;
    },
    summarize() {
      return summarize(requireState());
    },
    planningPrompt() {
      return planningPrompt(requireState());
    },
    codeGenerationPrompt() {
      return codeGenerationPrompt(requireState());
    },
    getState() {
      return view(requireState());
    },
  };

  function sessionIdOf(session) {
    if (typeof session === 'string') return session;
    if (session && typeof session.id === 'string') return session.id;
    return null;
  }

  /** Consume one real session event; never throws into the agent turn. */
  function observe(session, event) {
    try {
      if (!state || !event || typeof event !== 'object') return;
      const sessionId = sessionIdOf(session);
      if (boundSession !== null && sessionId !== null && sessionId !== boundSession) return;
      if (event.type === 'tool/call') {
        const data = event.data;
        if (!data || typeof data !== 'object') return;
        if (data.name !== 'bash' || typeof data.callId !== 'string') return;
        let args;
        try {
          args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
        } catch {
          args = undefined;
        }
        pendingCalls.set(data.callId, {
          command: args && typeof args.command === 'string' ? args.command : '',
        });
        while (pendingCalls.size > 64) {
          const oldest = pendingCalls.keys().next().value;
          pendingCalls.delete(oldest);
        }
        return;
      }
      if (event.type !== 'tool/result') return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      const message = data.message;
      if (!message || typeof message !== 'object') return;
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : null;
      if (!callId || !pendingCalls.has(callId)) return;
      const call = pendingCalls.get(callId);
      pendingCalls.delete(callId);
      if (boundSession === null && sessionId !== null) boundSession = sessionId;
      state = observeExecution(state, {
        command: call.command,
        body: textOf(message.content),
        isError: message.isError === true,
      });
    } catch {
      // Observation must never break the model turn.
    }
  }

  function render() {
    return state ? renderContext(state) : NOT_STARTED;
  }

  return { service, observe, render, getState: () => state };
}

export function apply(ctx, config = {}) {
  const pipeline = createPipeline(config);
  // `global: true` is required: the session emits these events from its own context, and
  // a plugin-fiber listener would not receive them.
  ctx.on('session/event', (session, event) => pipeline.observe(session, event), { global: true });
  ctx.provide(SERVICE, pipeline.service);
  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: 500,
    required: true,
    text: () => pipeline.render(),
  });
  return pipeline.service;
}

export const __test = {
  validateInputs,
  parsePlan,
  createState,
  applyPlan,
  submitCodeForCurrent,
  recordResult,
  observeExecution,
  renderContext,
  planningPrompt,
  codeGenerationPrompt,
  summarize,
  createPipeline,
  isNonEmptyString,
  PHASES,
  SERVICE,
  CONTEXT_NAME,
  SNAPSHOT_MARKER,
  LATER_IDENTITY,
  NOT_STARTED,
};