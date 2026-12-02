// LOCKED: false
// LOCKED: false
//
// ProtAgents group-chat orchestration as a DSH extension service.
//
// The native DSH Agent loop and AgentFactory remain in charge. This plugin
// contributes a manager state machine, a model-visible prompt section, and an
// observer of real session events. The manager derives its next decision from
// the real chat/tool context, so every later model request carries the current
// speaker selection and that speaker's system profile.
import { randomUUID } from 'node:crypto';

export const name = 'protagents-groupchat-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'protagentsGroupChat';
const SERVICE = `${PREFIX}Service`;
const SECTION = `${PREFIX}State`;
const ROLES = ['user_proxy', 'planner', 'assistant', 'critic'];
const DEFAULT_PROFILES = {
  user_proxy: 'user_proxy. Plan execution needs to be approved by user_proxy.',
  planner:
    'Planner. You develop a plan. Begin by explaining the plan. Revise the plan based on feedback from the critic and user_proxy, until user_proxy approval. The plan may involve calling custom function for retrieving knowledge, designing proteins, and computing and analyzing protein properties. You include the function names in the plan and the necessary parameters.',
  assistant:
    'Assistant. You have access to all the custom functions. You focus on executing the functions suggested by the planner or the critic. You also have the ability to prepare the required input parameters for the functions.',
  critic:
    'Critic. You double-check the plan, especially the functions and function parameters. Check whether the plan included all the necessary parameters for the suggested function. You provide feedback.',
};

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * Deterministic speaker selection. Pure function, no I/O.
 * Rules (in priority order):
 *  1. execution failed -> critic (diagnose, even before a formal plan exists)
 *  2. no plan yet -> planner
 *  3. plan exists but not approved -> critic (review the plan)
 *  4. plan approved, no execution result -> assistant
 *  5. execution succeeded, no final answer -> assistant (summarize)
 *  6. otherwise -> user_proxy (approve / close)
 *
 * The previous speaker is normally not selected twice in a row. Two
 * documented hand-offs are intentional exceptions: the assistant may continue
 * after a successful execution to summarize it, and the critic may continue
 * after a failed execution to deliver the diagnosis. A planner that has just
 * spoken without producing a plan is handed back to user_proxy for
 * clarification instead of looping on itself.
 */
export function selectNextSpeaker(state) {
  assertPlainObject(state, 'state');
  const { hasPlan, planApproved, hasExecutionResult, executionFailed, hasFinalAnswer, lastSpeaker } = state;
  for (const [key, value] of Object.entries({
    hasPlan,
    planApproved,
    hasExecutionResult,
    executionFailed,
    hasFinalAnswer,
  })) {
    if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean`);
  }
  if (lastSpeaker !== null && lastSpeaker !== undefined && !ROLES.includes(lastSpeaker)) {
    throw new TypeError(`lastSpeaker must be one of ${ROLES.join(', ')} or null`);
  }

  let candidate;
  // A real execution failure is the strongest context signal: even when the
  // planner never submitted a formally validated plan, the failing tool step
  // must be diagnosed by the critic before any further planning.
  if (executionFailed) candidate = 'critic';
  else if (!hasPlan) candidate = 'planner';
  else if (!planApproved) candidate = 'critic';
  else if (!hasExecutionResult) candidate = 'assistant';
  else if (!hasFinalAnswer) candidate = 'assistant';
  else candidate = 'user_proxy';

  if (candidate === lastSpeaker) {
    // The assistant legitimately continues after a successful execution to
    // report the result; the critic legitimately continues after a failure to
    // explain the diagnosis. These are the paper's hand-off transitions, not
    // self-loops, so keep the documented priority.
    if (candidate === 'assistant' && hasExecutionResult && !executionFailed) return candidate;
    if (candidate === 'critic' && executionFailed) return candidate;
    // A planner that produced no plan has nothing more to add; ask the
    // user_proxy for clarification rather than selecting the same planner.
    if (candidate === 'planner' && !hasPlan) return 'user_proxy';
    const fallbackOrder = ['critic', 'assistant', 'planner', 'user_proxy'];
    const alt = fallbackOrder.find((r) => r !== lastSpeaker);
    if (alt) candidate = alt;
  }
  return candidate;
}

/**
 * Validate a plan object produced by the planner.
 * Returns {ok:true} or {ok:false, errors:[...]}.
 */
export function validatePlan(plan) {
  const errors = [];
  if (plan === null || typeof plan !== 'object' || Array.isArray(plan)) {
    return { ok: false, errors: ['plan must be an object'] };
  }
  if (!Array.isArray(plan.steps) || plan.steps.length === 0) {
    errors.push('plan.steps must be a non-empty array');
  } else {
    plan.steps.forEach((step, i) => {
      if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        errors.push(`step[${i}] must be an object`);
        return;
      }
      if (typeof step.fn !== 'string' || step.fn.trim() === '') {
        errors.push(`step[${i}].fn must be a non-empty string`);
      }
      if (step.args !== undefined && (step.args === null || typeof step.args !== 'object' || Array.isArray(step.args))) {
        errors.push(`step[${i}].args must be an object when present`);
      }
    });
  }
  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

/**
 * Check that every function referenced by a plan is registered in functionMap
 * and that required parameters are present.
 * functionMap: { [fnName]: { required?: string[] } }
 */
export function checkPlanAgainstFunctions(plan, functionMap) {
  assertPlainObject(functionMap, 'functionMap');
  const planCheck = validatePlan(plan);
  if (!planCheck.ok) return { ok: false, errors: planCheck.errors };
  const errors = [];
  for (const [i, step] of plan.steps.entries()) {
    if (!Object.prototype.hasOwnProperty.call(functionMap, step.fn)) {
      errors.push(`step[${i}]: function "${step.fn}" is not registered`);
      continue;
    }
    const spec = functionMap[step.fn];
    const required = spec && Array.isArray(spec.required) ? spec.required : [];
    const args = step.args && typeof step.args === 'object' ? step.args : {};
    for (const key of required) {
      if (!(key in args)) errors.push(`step[${i}]: missing required argument "${key}" for "${step.fn}"`);
    }
  }
  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}

/**
 * Broadcast a message to all participants except the sender.
 * Returns a new array of {to, from, content} envelopes.
 */
export function broadcast(participants, from, content) {
  if (!Array.isArray(participants) || participants.length === 0) {
    throw new TypeError('participants must be a non-empty array');
  }
  assertNonEmptyString(from, 'from');
  assertNonEmptyString(content, 'content');
  if (!participants.includes(from)) throw new Error(`sender "${from}" is not a participant`);
  return participants.filter((p) => p !== from).map((to) => ({ to, from, content }));
}

/** Read only text blocks of a message content; never recurse over metadata. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('\n');
}

/** Text carried by a real message, excluding tool-call/reasoning metadata. */
function messageText(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  return content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function toolCallNames(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  return content
    .filter((block) => block && block.type === 'tool-call' && typeof block.name === 'string')
    .map((block) => block.name);
}

/**
 * Create the orchestrator state machine. Pure logic, no I/O.
 */
export function createOrchestrator(options = {}) {
  const maxRounds = Number.isInteger(options.maxRounds) && options.maxRounds > 0 ? options.maxRounds : 12;
  const profiles = { ...DEFAULT_PROFILES, ...(options.profiles || {}) };
  const functionMap = options.functionMap || {};
  assertPlainObject(functionMap, 'functionMap');

  const s = {
    id: randomUUID(),
    participants: [...ROLES],
    profiles,
    functionMap,
    transcript: [],
    round: 0,
    maxRounds,
    hasPlan: false,
    planApproved: false,
    hasExecutionResult: false,
    executionFailed: false,
    hasFinalAnswer: false,
    lastSpeaker: null,
    done: false,
    stopReason: null,
  };

  function snapshot() {
    return {
      id: s.id,
      round: s.round,
      maxRounds: s.maxRounds,
      participants: [...s.participants],
      profiles: { ...s.profiles },
      hasPlan: s.hasPlan,
      planApproved: s.planApproved,
      hasExecutionResult: s.hasExecutionResult,
      executionFailed: s.executionFailed,
      hasFinalAnswer: s.hasFinalAnswer,
      lastSpeaker: s.lastSpeaker,
      done: s.done,
      stopReason: s.stopReason,
      transcriptLength: s.transcript.length,
    };
  }

  function nextSpeaker() {
    if (s.done) return null;
    if (s.round >= s.maxRounds) {
      s.done = true;
      s.stopReason = 'max-rounds';
      return null;
    }
    return selectNextSpeaker(s);
  }

  function record(speaker, content) {
    assertNonEmptyString(speaker, 'speaker');
    assertNonEmptyString(content, 'content');
    if (!s.participants.includes(speaker)) throw new Error(`unknown speaker "${speaker}"`);
    if (s.done) throw new Error('orchestrator is done');
    const envelopes = broadcast(s.participants, speaker, content);
    s.transcript.push({ round: s.round, speaker, content, envelopes });
    s.lastSpeaker = speaker;
    s.round += 1;
    if (s.round >= s.maxRounds) {
      s.done = true;
      s.stopReason = 'max-rounds';
    }
    return envelopes;
  }

  function submitPlan(plan) {
    if (s.done) return { ok: false, errors: ['orchestrator is done'] };
    const check = checkPlanAgainstFunctions(plan, s.functionMap);
    if (!check.ok) return check;
    s.hasPlan = true;
    s.planApproved = false;
    s.plan = plan;
    return { ok: true, errors: [] };
  }

  function approvePlan() {
    if (s.done) return { ok: false, errors: ['orchestrator is done'] };
    if (!s.hasPlan) return { ok: false, errors: ['no plan to approve'] };
    s.planApproved = true;
    return { ok: true, errors: [] };
  }

  function recordExecution(result) {
    assertPlainObject(result, 'result');
    if (s.done) return { ok: false, executionFailed: s.executionFailed, errors: ['orchestrator is done'] };
    s.hasExecutionResult = true;
    s.executionFailed = result.ok === false;
    s.lastResult = result;
    return { ok: true, executionFailed: s.executionFailed };
  }

  function finish(answer) {
    assertNonEmptyString(answer, 'answer');
    if (!s.done) {
      s.hasFinalAnswer = true;
      s.finalAnswer = answer;
      s.done = true;
      s.stopReason = 'completed';
    }
    return snapshot();
  }

  return {
    get participants() { return [...s.participants]; },
    get profiles() { return { ...s.profiles }; },
    get round() { return s.round; },
    get maxRounds() { return s.maxRounds; },
    get lastSpeaker() { return s.lastSpeaker; },
    get transcriptLength() { return s.transcript.length; },
    get hasPlan() { return s.hasPlan; },
    get planApproved() { return s.planApproved; },
    get hasExecutionResult() { return s.hasExecutionResult; },
    get executionFailed() { return s.executionFailed; },
    get hasFinalAnswer() { return s.hasFinalAnswer; },
    get done() { return s.done; },
    get stopReason() { return s.stopReason; },
    snapshot,
    current: snapshot,
    nextSpeaker,
    record,
    submitPlan,
    approvePlan,
    recordExecution,
    finish,
    state: s,
  };
}

function installedService(ctx) {
  try {
    return ctx && ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(SERVICE) : undefined;
  } catch {
    return undefined;
  }
}

function renderState(orch) {
  const decision = orch.nextSpeaker();
  const profile = decision ? orch.profiles[decision] : '';
  const lines = [
    'Group chat orchestration state (ProtAgents-style manager):',
    `- participants: ${orch.participants.join(', ')}`,
    `- round: ${orch.round} / ${orch.maxRounds}`,
    `- nextSpeaker: ${decision ?? 'none'}`,
  ];
  if (profile) lines.push(`- selectedProfile: ${profile}`);
  lines.push(
    `- lastSpeaker: ${orch.lastSpeaker ?? 'none'}`,
    `- hasPlan: ${orch.hasPlan}, planApproved: ${orch.planApproved}`,
    `- hasExecutionResult: ${orch.hasExecutionResult}, executionFailed: ${orch.executionFailed}`,
    `- hasFinalAnswer: ${orch.hasFinalAnswer}, done: ${orch.done}`,
  );
  if (orch.stopReason) lines.push(`- stopReason: ${orch.stopReason}`);
  lines.push(
    'The manager selects the next speaker deterministically from this state;',
    'planner proposes a plan with function names and arguments, critic reviews it,',
    'assistant executes registered functions, critic diagnoses failures.',
  );
  return lines.join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  assertPlainObject(config, 'config');

  // Idempotent apply: the host may re-apply a plugin in the same context (for
  // example while refreshing a profile). Re-registering the same service or
  // prompt section would throw and break the host, so return the installed
  // instance instead.
  const existing = installedService(ctx);
  if (existing) return existing;

  const baseOptions = {
    maxRounds: config.maxRounds,
    profiles: config.profiles,
    functionMap: config.functionMap,
  };
  const defaultOrchestrator = createOrchestrator(baseOptions);
  const bySession = new Map();
  let activeId = null;

  function orchestratorFor(id) {
    if (typeof id !== 'string' || id === '') return defaultOrchestrator;
    let orch = bySession.get(id);
    if (!orch) {
      orch = createOrchestrator(baseOptions);
      bySession.set(id, orch);
    }
    activeId = id;
    return orch;
  }

  function orchestratorForAgent(agent) {
    const id = agent && typeof agent === 'object' ? agent.id : undefined;
    return orchestratorFor(id);
  }

  function activeOrchestrator() {
    return activeId === null ? defaultOrchestrator : bySession.get(activeId) || defaultOrchestrator;
  }

  function ingest(session, event) {
    if (!event || typeof event.type !== 'string') return;
    const orch = orchestratorFor(session && session.id);
    if (event.type === 'user/message') {
      const data = event.data;
      if (!data || (data.source && (data.source.kind === 'runtime-context' || data.source.kind === 'time-context'))) {
        return;
      }
      const text = messageText(data);
      if (!text.trim()) return;
      if (!orch.done) orch.record('user_proxy', text);
      return;
    }
    if (event.type === 'assistant/message') {
      const message = event.data && event.data.message;
      if (!message) return;
      const speaker = orch.nextSpeaker();
      if (speaker === null) return;
      const names = toolCallNames(message);
      const text = messageText(message);
      const body = text.trim() ? text : `[tool call: ${names.join(', ') || 'assistant reply'}]`;
      if (!orch.done) orch.record(speaker, body);
      if (names.length === 0 && text.trim()) {
        orch.finish(text);
      }
      return;
    }
    if (event.type === 'tool/result') {
      const data = event.data || {};
      const message = data.message;
      const body = contentText(message && message.content);
      const exit = /\[exit code:\s*(\d+)\]/.exec(body);
      const failed =
        (message && message.isError === true) ||
        data.isError === true ||
        (exit !== null && Number(exit[1]) !== 0) ||
        data.error !== undefined;
      if (!orch.done) {
        orch.recordExecution({
          ok: !failed,
          tool: data.name || data.callId || 'tool',
          data: body,
          error: failed ? String(data.error && data.error.message ? data.error.message : body).slice(0, 2000) : undefined,
        });
      }
    }
  }

  const service = {
    name: SERVICE,
    create: (options) => createOrchestrator(options),
    selectNextSpeaker,
    validatePlan,
    checkPlanAgainstFunctions,
    broadcast,
    current: () => activeOrchestrator(),
    nextSpeaker: () => activeOrchestrator().nextSpeaker(),
    record: (speaker, content) => activeOrchestrator().record(speaker, content),
    submitPlan: (plan) => activeOrchestrator().submitPlan(plan),
    approvePlan: () => activeOrchestrator().approvePlan(),
    recordExecution: (result) => activeOrchestrator().recordExecution(result),
    finish: (answer) => activeOrchestrator().finish(answer),
    forAgent: orchestratorForAgent,
  };

  ctx.provide(SERVICE, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: SECTION,
      order: 40,
      interpolate: false,
      text: (context) => renderState(orchestratorForAgent(context && context.agent)),
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        ingest(session, event);
      } catch {
        // The manager observes the host; an observation failure must never
        // break the native Agent turn or hide the real tool result.
      }
    }, { global: true });
  }

  return service;
}