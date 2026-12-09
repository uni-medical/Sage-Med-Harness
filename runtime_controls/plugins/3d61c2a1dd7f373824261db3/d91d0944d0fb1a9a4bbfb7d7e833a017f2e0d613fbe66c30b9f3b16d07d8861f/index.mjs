// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * Kosmos-style outer discovery loop for DSH.
 *
 * The plugin replaces the native `@deepseek-ai/dsh-agent-loop` at the
 * orchestration role with two real mechanisms:
 *
 *  1. A pure world-model service (`kosmos-discovery-loop:loop`) that plans
 *     investigation tasks, records summaries/findings/citations, decides
 *     termination, and renders a cited report.
 *  2. An `AgentFactory` that builds real native Agents: a DSH `Session` owned
 *     through `ctx.sessions`, a durable Inbox, turn/step records, and model
 *     calls through `ctx.llm`. No host service is simulated.
 *
 * The loop plans its own turns; it never asks the model to decide whether the
 * investigation should continue.
 */
import { randomUUID } from 'node:crypto';

export const name = 'kosmos-discovery-loop';
export const inject = ['systemPrompt', 'agents', 'sessions', 'llm'];

const PREFIX = 'kosmos-discovery-loop';
const DEFAULT_MAX_TASKS_PER_CYCLE = 10;
const DEFAULT_MAX_CYCLES = 20;
const DEFAULT_MAX_EMPTY_CYCLES = 2;
const DEFAULT_SUMMARY_LIMIT = 600;
const CANCEL_CAUSES = new Set(['user', 'parent', 'hook', 'disposed', 'legacy']);

// ---------------------------------------------------------------------------
// Pure logic: world model
// ---------------------------------------------------------------------------

export function createWorldModel({ objective, dataset, maxTasksPerCycle, maxCycles } = {}) {
  if (typeof objective !== 'string' || objective.trim() === '') {
    throw new TypeError('objective must be a non-empty string');
  }
  if (dataset !== undefined && dataset !== null && typeof dataset !== 'string') {
    throw new TypeError('dataset must be a string when provided');
  }
  const cap = normalizePositiveInt(maxTasksPerCycle, DEFAULT_MAX_TASKS_PER_CYCLE, 'maxTasksPerCycle');
  const cycles = normalizePositiveInt(maxCycles, DEFAULT_MAX_CYCLES, 'maxCycles');
  return {
    version: 1,
    objective: objective.trim(),
    dataset: typeof dataset === 'string' ? dataset.trim() : '',
    maxTasksPerCycle: cap,
    maxCycles: cycles,
    cycle: 0,
    tasks: [],
    summaries: [],
    findings: [],
    citations: [],
    emptyCycles: 0,
    done: false,
    stopReason: null,
  };
}

function normalizePositiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return value;
}

/**
 * Deterministic task planning: derive candidate tasks from objective/dataset
 * and prior summaries. Pure and model-free so the plan itself is testable.
 */
export function planTasks(worldModel, { maxTasks } = {}) {
  if (!worldModel || typeof worldModel !== 'object') {
    throw new TypeError('worldModel must be an object');
  }
  const cap = normalizePositiveInt(
    maxTasks,
    worldModel.maxTasksPerCycle || DEFAULT_MAX_TASKS_PER_CYCLE,
    'maxTasks',
  );
  const existing = new Set(worldModel.tasks.map((t) => t.key));
  const candidates = [];
  const objective = worldModel.objective;
  const dataset = worldModel.dataset;

  const seeds = [
    { kind: 'literature', key: 'lit:background', prompt: `Survey background literature relevant to: ${objective}` },
    { kind: 'analysis', key: 'ana:explore', prompt: `Perform exploratory analysis of the dataset for: ${objective}${dataset ? ` (dataset: ${dataset})` : ''}` },
  ];
  for (const seed of seeds) {
    if (!existing.has(seed.key)) candidates.push(seed);
  }

  // Follow-up tasks derived from prior summaries: each summary yields one
  // literature and one analysis follow-up, keyed by the summary's task.
  for (const summary of worldModel.summaries) {
    const litKey = `lit:follow:${summary.taskId}`;
    const anaKey = `ana:follow:${summary.taskId}`;
    if (!existing.has(litKey)) {
      candidates.push({
        kind: 'literature',
        key: litKey,
        prompt: `Check literature claims related to prior finding: ${summary.text}`,
      });
    }
    if (!existing.has(anaKey)) {
      candidates.push({
        kind: 'analysis',
        key: anaKey,
        prompt: `Test or extend prior finding with data analysis: ${summary.text}`,
      });
    }
  }

  const planned = candidates.slice(0, cap).map((c) => ({
    id: `${PREFIX}-task-${randomUUID()}`,
    kind: c.kind,
    key: c.key,
    prompt: c.prompt,
    cycle: worldModel.cycle + 1,
    status: 'pending',
  }));
  // The world model owns the task queue: a plan is enqueued as pending tasks
  // and the planned slice is returned for dispatch. Callers that must keep
  // their input world model untouched pass a copy (see `runCycle`).
  worldModel.tasks = [...worldModel.tasks, ...planned];
  return planned;
}

/** Extract a bounded, whitespace-collapsed summary from model output. */
export function summarizeOutput(text, limit = DEFAULT_SUMMARY_LIMIT) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new TypeError('limit must be a positive integer');
  }
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, limit - 1)}…`;
}

/** Record a task result into the world model (returns a new model). */
export function recordTaskResult(worldModel, task, outputText, { limit } = {}) {
  if (!worldModel || typeof worldModel !== 'object') throw new TypeError('worldModel must be an object');
  if (!task || typeof task !== 'object' || typeof task.id !== 'string') {
    throw new TypeError('task must be an object with string id');
  }
  const text = summarizeOutput(outputText, limit ?? DEFAULT_SUMMARY_LIMIT);
  const summary = { taskId: task.id, kind: task.kind, key: task.key, text };
  const tasks = worldModel.tasks.map((t) => (t.id === task.id ? { ...t, status: 'done' } : t));
  const findings = text ? [...worldModel.findings, { taskId: task.id, kind: task.kind, text }] : worldModel.findings;
  const citations = [
    ...worldModel.citations,
    { taskId: task.id, kind: task.kind, ref: `${PREFIX}:${task.kind}:${task.key}` },
  ];
  return {
    ...worldModel,
    tasks,
    summaries: [...worldModel.summaries, summary],
    findings,
    citations,
  };
}

/** Termination decision. Returns `{done, stopReason}`. */
export function evaluateTermination(worldModel, { maxEmptyCycles = DEFAULT_MAX_EMPTY_CYCLES } = {}) {
  if (!worldModel || typeof worldModel !== 'object') throw new TypeError('worldModel must be an object');
  if (!Number.isInteger(maxEmptyCycles) || maxEmptyCycles < 0) {
    throw new TypeError('maxEmptyCycles must be a non-negative integer');
  }
  if (worldModel.done) return { done: true, stopReason: worldModel.stopReason };
  if (worldModel.cycle >= worldModel.maxCycles) {
    return { done: true, stopReason: 'max-cycles' };
  }
  if (worldModel.emptyCycles >= maxEmptyCycles) {
    return { done: true, stopReason: 'no-new-tasks' };
  }
  return { done: false, stopReason: null };
}

/** Build a cited report from the world model. */
export function buildReport(worldModel) {
  if (!worldModel || typeof worldModel !== 'object') throw new TypeError('worldModel must be an object');
  const lines = [];
  lines.push(`# Discovery report`);
  lines.push('');
  lines.push(`Objective: ${worldModel.objective}`);
  if (worldModel.dataset) lines.push(`Dataset: ${worldModel.dataset}`);
  lines.push(`Cycles run: ${worldModel.cycle}`);
  lines.push(`Stop reason: ${worldModel.stopReason ?? 'incomplete'}`);
  lines.push('');
  lines.push('## Findings');
  if (worldModel.findings.length === 0) {
    lines.push('(no findings recorded)');
  } else {
    for (const f of worldModel.findings) {
      const cite = worldModel.citations.find((c) => c.taskId === f.taskId);
      lines.push(`- [${f.kind}] ${f.text}${cite ? ` (source: ${cite.ref})` : ''}`);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export function normalizeConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('plugin config must be an object');
  }
  const settings = {
    provider: config.provider,
    model: config.model,
    maxTokens: config.maxTokens,
    maxTasksPerCycle: config.maxTasksPerCycle,
    maxCycles: config.maxCycles,
    maxEmptyCycles: config.maxEmptyCycles,
  };
  const hasProvider = settings.provider !== undefined;
  const hasModel = settings.model !== undefined;
  if (hasProvider !== hasModel) {
    throw new TypeError('config.provider and config.model must be provided together');
  }
  if (hasProvider) {
    if (typeof settings.provider !== 'string' || settings.provider.trim() === '') {
      throw new TypeError('config.provider must be a non-empty string');
    }
    if (typeof settings.model !== 'string' || settings.model.trim() === '') {
      throw new TypeError('config.model must be a non-empty string');
    }
  }
  if (settings.maxTokens !== undefined && (!Number.isInteger(settings.maxTokens) || settings.maxTokens <= 0)) {
    throw new TypeError('config.maxTokens must be a positive integer');
  }
  if (settings.maxTasksPerCycle !== undefined) {
    normalizePositiveInt(settings.maxTasksPerCycle, DEFAULT_MAX_TASKS_PER_CYCLE, 'config.maxTasksPerCycle');
  }
  if (settings.maxCycles !== undefined) {
    normalizePositiveInt(settings.maxCycles, DEFAULT_MAX_CYCLES, 'config.maxCycles');
  }
  if (
    settings.maxEmptyCycles !== undefined
    && (!Number.isInteger(settings.maxEmptyCycles) || settings.maxEmptyCycles < 0)
  ) {
    throw new TypeError('config.maxEmptyCycles must be a non-negative integer');
  }
  return settings;
}

function normalizeRoute(source, label) {
  if (source === undefined || source === null) return null;
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError(`${label} must be an object`);
  }
  const { provider, model, maxTokens } = source;
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError(`${label}.provider must be a non-empty string`);
  }
  if (typeof model !== 'string' || model.trim() === '') {
    throw new TypeError(`${label}.model must be a non-empty string`);
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new TypeError(`${label}.maxTokens must be a positive integer`);
  }
  return { provider: provider.trim(), model: model.trim(), ...(maxTokens === undefined ? {} : { maxTokens }) };
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

function messageText(message) {
  if (typeof message === 'string') return message;
  if (message === null || typeof message !== 'object') return '';
  if (typeof message.text === 'string') return message.text;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function createUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function assertUserMessage(message, label) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new TypeError(`${label} must be a user message object`);
  }
  if (typeof message.id !== 'string' || message.id === '') {
    throw new TypeError(`${label}.id must be a non-empty string`);
  }
  if (message.role !== 'user') throw new TypeError(`${label}.role must be "user"`);
  if (!Array.isArray(message.content)) throw new TypeError(`${label}.content must be an array`);
  return message;
}

function createSystemMessage(text) {
  return {
    id: randomUUID(),
    role: 'system',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'system-prompt' },
  };
}

function createAssistantMessage(text, route) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: text.length === 0 ? [] : [{ type: 'text', text }],
    source: { kind: 'model', provider: route.provider, model: route.model },
  };
}

function structuredFailure(error) {
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') {
    const code = typeof error.code === 'string' && error.code !== '' ? error.code : 'UNKNOWN';
    return { code, message: error.message };
  }
  return { code: 'UNKNOWN', message: String(error) };
}

function cancelCauseOf(value, label) {
  if (value === undefined || value === null) return { kind: 'user' };
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  if (!CANCEL_CAUSES.has(value.kind)) throw new TypeError(`${label}.kind is not a DSH cancel cause`);
  if (value.kind === 'hook' && typeof value.reason !== 'string') {
    throw new TypeError(`${label}.reason must be a string for a hook cancellation`);
  }
  return { ...value };
}

// ---------------------------------------------------------------------------
// Native request epoch headers
// ---------------------------------------------------------------------------

/**
 * Build the canonical `EpochHeader` for one model request, mirroring the
 * native agent loop: the header carries the effective call config and only
 * non-empty tool schemas. This driver never sends tools, so the canonical form
 * omits `tools` entirely and a replaying reader reconstructs "no tools".
 */
export function createRequestHeader({ provider, model, maxTokens } = {}) {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('request header provider must be a non-empty string');
  }
  if (typeof model !== 'string' || model.trim() === '') {
    throw new TypeError('request header model must be a non-empty string');
  }
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new TypeError('request header maxTokens must be a positive integer');
  }
  const header = {
    config: {
      provider: provider.trim(),
      model: model.trim(),
      ...(maxTokens === undefined ? {} : { maxTokens }),
    },
  };
  return Object.freeze({
    config: Object.freeze(header.config),
  });
}

/** Canonical header equality over the fields a logged header can carry. */
function sameRequestHeader(a, b) {
  if (a === undefined || b === undefined) return a === b;
  if (!a.config || !b.config) return false;
  return JSON.stringify(a.config) === JSON.stringify(b.config)
    && JSON.stringify(a.adapterDefaults ?? null) === JSON.stringify(b.adapterDefaults ?? null)
    && JSON.stringify(a.tools ?? []) === JSON.stringify(b.tools ?? []);
}

// ---------------------------------------------------------------------------
// Durable inbox
// ---------------------------------------------------------------------------

const INBOX_TARGETS = ['next-turn', 'next-step'];

/**
 * DSH Inbox over a real Session. Pending input is folded from
 * `agent/inbox/spliced` events, so a restored session replays the same queue.
 */
function createInbox(session, onChange) {
  const state = { 'next-turn': [], 'next-step': [] };
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'agent/inbox/spliced') continue;
    const splice = event.data;
    if (!splice || !INBOX_TARGETS.includes(splice.target)) continue;
    const list = state[splice.target];
    const removed = splice.removedCount ?? 0;
    if (!Number.isSafeInteger(splice.start) || splice.start < 0 || splice.start > list.length) continue;
    if (!Number.isSafeInteger(removed) || removed < 0 || splice.start + removed > list.length) continue;
    const inserted = Array.isArray(splice.inserted) ? splice.inserted : [];
    if (inserted.some((m) => m === null || typeof m !== 'object' || typeof m.id !== 'string')) continue;
    list.splice(splice.start, removed, ...inserted);
  }

  const listFor = (target) => {
    if (!INBOX_TARGETS.includes(target)) throw new TypeError(`inbox target must be "next-turn" or "next-step"`);
    return state[target];
  };

  const mutate = (target, start, deleteCount, inserted, notify) => {
    const list = listFor(target);
    const offset = start === Infinity ? list.length : Math.trunc(start);
    const actualStart = offset < 0 ? Math.max(list.length + offset, 0) : Math.min(offset, list.length);
    const removed = list.splice(actualStart, Math.max(Math.trunc(deleteCount), 0), ...inserted);
    session.append('agent/inbox/spliced', {
      target,
      start: actualStart,
      ...(removed.length === 0 ? {} : { removedCount: removed.length }),
      inserted: [...inserted],
    });
    if (notify && inserted.length > 0) onChange();
    return removed;
  };

  const locate = (messageId) => {
    for (const target of INBOX_TARGETS) {
      const index = state[target].findIndex((m) => m.id === messageId);
      if (index >= 0) return { target, index };
    }
    return undefined;
  };

  return {
    get nextTurn() {
      return state['next-turn'];
    },
    get nextStep() {
      return state['next-step'];
    },
    get hasPending() {
      return state['next-turn'].length > 0 || state['next-step'].length > 0;
    },
    append(target, message) {
      assertUserMessage(message, 'inbox message');
      mutate(target, Infinity, 0, [message], true);
    },
    prepend(target, message) {
      assertUserMessage(message, 'inbox message');
      mutate(target, 0, 0, [message], true);
    },
    splice(target, start, deleteCount, inserted = []) {
      for (const message of inserted) assertUserMessage(message, 'inbox message');
      return mutate(target, start, deleteCount, [...inserted], false);
    },
    clear() {
      mutate('next-step', 0, state['next-step'].length, [], false);
      mutate('next-turn', 0, state['next-turn'].length, [], false);
    },
    replace(messageId, message) {
      assertUserMessage(message, 'replacement message');
      const location = locate(messageId);
      if (location === undefined) return false;
      mutate(location.target, location.index, 1, [message], false);
      return true;
    },
    remove(messageId) {
      const location = locate(messageId);
      if (location === undefined) return false;
      mutate(location.target, location.index, 1, [], false);
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Native agent over one real Session
// ---------------------------------------------------------------------------

/**
 * Build one native DSH Agent for `session`. The driver owns turn boundaries,
 * claims input from the durable Inbox, and calls the model through `host.llm`.
 */
function buildSessionAgent(host, session, options) {
  const route = normalizeRoute(options.agentOptions, 'options.agentOptions');
  const inbox = createInbox(session, () => wake());
  const idleWaiters = [];
  let activeTurn = null;
  let maintenance = null;
  let pendingStart = null;
  let turnCounter = 0;
  let disposed = false;
  let selection = null;
  let systemMessageRecorded = false;
  let requestHeaderLogged = false;
  let lastRequestHeader;

  for (const event of session.snapshotEvents()) {
    if (event.type === 'model/selection' && event.data && typeof event.data.provider === 'string') {
      selection = { provider: event.data.provider, model: event.data.model };
    }
    if (event.type === 'system/message') systemMessageRecorded = true;
  }
  if (selection === null && route !== null) selection = { provider: route.provider, model: route.model };

  const idle = () => activeTurn === null && maintenance === null && pendingStart === null;
  const notifyIdle = () => {
    if (!idle()) return;
    while (idleWaiters.length > 0) idleWaiters.shift()();
  };
  const whenIdle = () => (idle() ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)));

  const model = {
    current() {
      return selection;
    },
    select(next) {
      const normalized = normalizeRoute(next, 'model selection');
      if (normalized === null) throw new TypeError('model selection is required');
      if (
        selection !== null
        && selection.provider === normalized.provider
        && selection.model === normalized.model
      ) {
        return;
      }
      session.append('model/selection', { provider: normalized.provider, model: normalized.model });
      selection = { provider: normalized.provider, model: normalized.model };
    },
  };

  const assembleSystemText = async () => {
    try {
      const assembly = await host.systemPrompt.assemble({});
      const sections = Array.isArray(assembly?.sections) ? assembly.sections : [];
      const text = sections
        .map((section) => (section && typeof section.text === 'string' ? section.text : ''))
        .filter((part) => part.length > 0)
        .join('\n\n');
      if (text.trim() !== '') return text;
    } catch {
      // The fallback keeps the replacement loop usable when no prompt section
      // is registered; the assembled host prompt is still preferred above.
    }
    return [
      `You are an agent of the ${PREFIX}.`,
      'You are handed one investigation task per turn by the outer discovery loop.',
      'Answer with concrete findings and name the evidence you used.',
    ].join(' ');
  };

  const claimMessages = () => {
    const stepMessages = inbox.nextStep.slice();
    if (stepMessages.length > 0) inbox.splice('next-step', 0, stepMessages.length, []);
    const claimed = [...stepMessages];
    if (inbox.nextTurn.length > 0) {
      const [turnMessage] = inbox.splice('next-turn', 0, 1, []);
      if (turnMessage !== undefined) claimed.push(turnMessage);
    }
    return claimed;
  };

  const waitForInput = (activity) => new Promise((resolve) => {
    if (activity.controller.signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      activity.resolveInput = null;
      resolve();
    };
    activity.controller.signal.addEventListener('abort', onAbort, { once: true });
    activity.resolveInput = () => {
      activity.controller.signal.removeEventListener('abort', onAbort);
      activity.resolveInput = null;
      resolve();
    };
    // A message can arrive between the empty claim and the waiter registration.
    if (inbox.hasPending) activity.resolveInput();
  });

  const endTurn = (turn, reason) => {
    if (disposed) return;
    try {
      session.append('turn/end', { turn, reason });
    } catch {
      // The session may already be detached during disposal; the recorded
      // events remain the durable truth of the turn.
    }
  };

  const runTurn = async (activity, turn) => {
    const { controller } = activity;
    try {
      let claimed = claimMessages();
      if (claimed.length === 0 && activity.eager) {
        await waitForInput(activity);
        if (controller.signal.aborted) {
          endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
          return;
        }
        claimed = claimMessages();
      }
      if (claimed.length === 0) {
        endTurn(turn, { kind: 'completed' });
        return;
      }
      if (selection === null) {
        endTurn(turn, {
          kind: 'error',
          error: {
            code: 'MODEL_ROUTE_MISSING',
            message: 'this agent has no provider/model route; pass agentOptions.provider and agentOptions.model (or config.provider/config.model)',
          },
        });
        return;
      }
      const step = 1;
      let systemText;
      if (!systemMessageRecorded) {
        systemText = await assembleSystemText();
        if (controller.signal.aborted) {
          endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
          return;
        }
      }
      // The durable log requires every step-scoped event to name the open step,
      // so the step must open before the system message is stored.
      session.append('step/start', { turn, step });
      if (systemText !== undefined) {
        session.append('system/message', { turn, step, message: createSystemMessage(systemText) }, { surfaceOp: 'append' });
        systemMessageRecorded = true;
      }
      for (const message of claimed) {
        session.append('user/message', message, { surfaceOp: 'append' });
      }
      // Log the request epoch header before the model request, exactly like
      // the native loop: `initial` for the first request, `resume` when the
      // restored log already carries a header, `change` when the effective
      // call config differs, and `series` when a new turn restarts the
      // message series under the same config. A replayed session therefore
      // reconstructs the envelope that produced each assistant message.
      const header = createRequestHeader({
        provider: selection.provider,
        model: selection.model,
        ...(route?.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
      });
      const baseline = typeof session.requestHeader === 'function'
        ? session.requestHeader()
        : lastRequestHeader;
      if (!requestHeaderLogged) {
        session.append('request/header', {
          header,
          reason: baseline === undefined ? 'initial' : 'resume',
          startsSeries: true,
        });
        requestHeaderLogged = true;
      } else if (baseline === undefined || !sameRequestHeader(baseline, header)) {
        session.append('request/header', { header, reason: 'change', startsSeries: true });
      } else {
        session.append('request/header', { header, reason: 'series' });
      }
      lastRequestHeader = header;
      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: session.deriveMessages(),
        tools: [],
        sessionId: session.id,
        signal: controller.signal,
        ...(route?.maxTokens === undefined ? {} : { maxTokens: route.maxTokens }),
      };
      let text = '';
      let finish = null;
      for await (const chunk of host.llm.stream(request)) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk?.type === 'finish') finish = chunk.reason ?? null;
      }
      if (controller.signal.aborted) {
        endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
        return;
      }
      if (finish?.kind === 'error') {
        endTurn(turn, { kind: 'error', error: structuredFailure(finish.failure) });
        return;
      }
      if (finish?.kind === 'aborted') {
        endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'user' } });
        return;
      }
      if (finish?.kind === 'tool-calls') {
        // This loop dispatches research tasks, not tool work; a request for
        // tools is surfaced as a turn failure instead of being dropped.
        endTurn(turn, {
          kind: 'error',
          error: { code: 'TOOL_ACTIVATION_FAILED', message: 'the discovery loop does not execute tool calls' },
        });
        return;
      }
      const message = createAssistantMessage(text, selection);
      session.append(
        'assistant/message',
        { turn, step, message, stream: [], ...(finish?.usage === undefined ? {} : { usage: finish.usage }) },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn, step });
      endTurn(turn, { kind: 'completed' });
    } catch (error) {
      if (controller.signal.aborted) {
        endTurn(turn, { kind: 'aborted', reason: activity.cancelCause ?? { kind: 'disposed' } });
        return;
      }
      endTurn(turn, { kind: 'error', error: structuredFailure(error) });
    }
  };

  const startTurn = (eager) => {
    if (disposed || activeTurn !== null || maintenance !== null) return;
    const controller = new AbortController();
    const activity = { controller, eager, cancelCause: null, resolveInput: null };
    activeTurn = activity;
    turnCounter += 1;
    const turn = turnCounter;
    session.append('turn/start', { turn });
    const work = runTurn(activity, turn);
    work.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (activeTurn === activity) activeTurn = null;
      schedule();
      notifyIdle();
    });
  };

  const schedule = () => {
    if (disposed) return;
    if (maintenance !== null) return;
    if (pendingStart !== null) return;
    if (activeTurn !== null) {
      const resolveInput = activeTurn.resolveInput;
      if (resolveInput !== undefined) resolveInput();
      return;
    }
    if (!inbox.hasPending) return;
    startTurn(false);
  };

  function wake() {
    if (disposed) return;
    if (maintenance !== null) return;
    if (pendingStart !== null) return;
    if (activeTurn !== null) {
      const resolveInput = activeTurn.resolveInput;
      if (resolveInput !== undefined) resolveInput();
      return;
    }
    startTurn(false);
  }

  const agent = {
    id: session.id,
    session,
    ctx: host,
    options,
    model,
    inbox,
    get status() {
      return idle() ? 'idle' : 'running';
    },
    cancel(cause, cancelOptions = {}) {
      const resolved = cancelCauseOf(cause, 'cancel cause');
      if (cancelOptions === null || typeof cancelOptions !== 'object' || Array.isArray(cancelOptions)) {
        throw new TypeError('cancel options must be an object');
      }
      if (cancelOptions.keepInbox !== true) inbox.clear();
      if (pendingStart !== null) {
        clearTimeout(pendingStart);
        pendingStart = null;
        notifyIdle();
      }
      if (activeTurn !== null) {
        activeTurn.cancelCause = resolved;
        activeTurn.controller.abort(resolved);
      }
      if (maintenance !== null) maintenance.controller.abort(resolved);
    },
    whenIdle,
    runMaintenance(task) {
      if (typeof task !== 'function') throw new TypeError('maintenance task must be a function');
      if (disposed) throw new Error('this agent has been disposed');
      if (!idle()) throw new Error('agent already has active work');
      const controller = new AbortController();
      const entry = { controller };
      maintenance = entry;
      return (async () => {
        try {
          return await task(controller.signal);
        } finally {
          if (maintenance === entry) maintenance = null;
          if (!disposed && inbox.hasPending) schedule();
          notifyIdle();
        }
      })();
    },
    send(message, target = 'next-turn', wakeup = true) {
      assertUserMessage(message, 'agent.send message');
      if (!INBOX_TARGETS.includes(target)) throw new TypeError('send target must be "next-turn" or "next-step"');
      if (wakeup) inbox.append(target, message);
      else inbox.splice(target, Infinity, 0, [message]);
    },
    followup(message) {
      assertUserMessage(message, 'agent.followup message');
      inbox.append('next-turn', message);
    },
    steer(message) {
      assertUserMessage(message, 'agent.steer message');
      inbox.append('next-step', message);
    },
    inject(message) {
      assertUserMessage(message, 'agent.inject message');
      inbox.splice('next-step', Infinity, 0, [message]);
    },
  };

  const close = async () => {
    if (disposed) {
      await whenIdle();
      return;
    }
    disposed = true;
    if (pendingStart !== null) {
      clearTimeout(pendingStart);
      pendingStart = null;
    }
    if (activeTurn !== null) {
      activeTurn.cancelCause = { kind: 'disposed' };
      activeTurn.controller.abort({ kind: 'disposed' });
    }
    if (maintenance !== null) maintenance.controller.abort({ kind: 'disposed' });
    await whenIdle();
  };

  if (route !== null) {
    // The loop owns orchestration turn boundaries. When a route is configured
    // the first turn opens right after creation, so host input attached to the
    // new agent is consumed by a real running turn. The append is deferred to
    // the next macrotask so lifecycle observers registered after
    // `agents.create` resolves still see `turn/start`.
    pendingStart = setTimeout(() => {
      pendingStart = null;
      if (disposed) {
        notifyIdle();
        return;
      }
      startTurn(true);
    }, 0);
  }

  return { agent, close };
}

// ---------------------------------------------------------------------------
// AgentFactory
// ---------------------------------------------------------------------------

function createAgentFactory(host, settings) {
  const defaultRoute = settings.provider === undefined
    ? null
    : {
        provider: settings.provider,
        model: settings.model,
        ...(settings.maxTokens === undefined ? {} : { maxTokens: settings.maxTokens }),
      };

  return {
    async createAgent(ownerCtx, options = {}) {
      if (ownerCtx === null || typeof ownerCtx !== 'object') throw new TypeError('owner context is required');
      if (options === null || typeof options !== 'object') throw new TypeError('agent options must be an object');
      const sessions = host.sessions;
      const agents = host.agents;
      if (!sessions || typeof sessions.prepare !== 'function' || typeof sessions.enter !== 'function' || typeof sessions.announce !== 'function') {
        throw new Error(`${PREFIX} requires the DSH sessions service (prepare/enter/announce)`);
      }
      if (!agents || typeof agents.enter !== 'function' || typeof agents.announce !== 'function') {
        throw new Error(`${PREFIX} requires the DSH agent registry (enter/announce)`);
      }
      const sessionId = options.sessionId ?? `${PREFIX}-${randomUUID()}`;
      const meta = options.meta === undefined ? { cwd: process.cwd() } : options.meta;
      const session = sessions.prepare(sessionId, { meta });
      // Native sessions take a durable write handle before entering the store;
      // the mounted backend routes every later session/event through it. Without
      // that handle the log exists only in memory and sessionQuery cannot read it.
      const persistence = typeof host.get === 'function' ? host.get('sessionPersistence') : undefined;
      const stored = persistence === undefined || typeof persistence.create !== 'function'
        ? undefined
        : {
            handle: await persistence.create(session.header, {
              inheritedEventCount: session.inheritedEventCount,
            }),
            storedCount: 0,
          };
      let detachSession;
      try {
        detachSession = sessions.enter(session);
        sessions.announce(session);
      } catch (error) {
        if (stored !== undefined) await stored.handle.close().catch(() => {});
        if (typeof detachSession === 'function') detachSession();
        throw error;
      }
      const effectiveOptions = {
        ...options,
        agentOptions: options.agentOptions ?? defaultRoute ?? undefined,
      };
      let built;
      try {
        built = buildSessionAgent(host, session, effectiveOptions);
      } catch (error) {
        if (stored !== undefined) await stored.handle.close().catch(() => {});
        detachSession();
        throw error;
      }
      let detachAgent;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await built.close();
        if (stored !== undefined) await stored.handle.close();
        if (typeof detachAgent === 'function') detachAgent();
        detachSession();
      };
      try {
        detachAgent = agents.enter(built.agent);
        await agents.announce(built.agent, 'startup', options.signal);
      } catch (error) {
        await close();
        throw error;
      }
      return {
        agent: built.agent,
        async dispose() {
          await close();
        },
      };
    },
    async resume() {
      throw new Error(
        `${PREFIX} cannot resume: the discovery loop persists no agent driver state; create a fresh agent with ctx.agents.create`,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Cycle dispatch: real agents by default, injected runner when supplied
// ---------------------------------------------------------------------------

function lastAssistantText(session) {
  const messages = session.deriveMessages();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'assistant') return messageText(messages[index]);
  }
  return '';
}

async function dispatchTaskThroughAgent(host, settings, task) {
  if (settings.provider === undefined || settings.model === undefined) {
    throw new Error(
      `${PREFIX}.runCycle needs a runTask function or plugin config.provider/config.model to dispatch a real agent turn`,
    );
  }
  const handle = await host.agents.create({
    sessionId: `${PREFIX}-cycle-${randomUUID()}`,
    meta: { cwd: process.cwd() },
    agentOptions: {
      provider: settings.provider,
      model: settings.model,
      ...(settings.maxTokens === undefined ? {} : { maxTokens: settings.maxTokens }),
    },
  });
  try {
    handle.agent.followup(createUserMessage(`${task.prompt}\nTask kind: ${task.kind}\nTask key: ${task.key}`));
    await handle.agent.whenIdle();
    return lastAssistantText(handle.agent.session);
  } finally {
    handle.agent.cancel({ kind: 'user' });
    await handle.dispose();
  }
}

async function runCycle(host, settings, worldModel, options = {}) {
  if (!worldModel || typeof worldModel !== 'object') throw new TypeError('worldModel must be an object');
  if (options.runTask !== undefined && typeof options.runTask !== 'function') {
    throw new TypeError('runTask must be a function when provided');
  }
  // `planTasks` enqueues into the model it is given, so the cycle works on a
  // copy to keep the caller's world model immutable.
  const draft = { ...worldModel, tasks: [...worldModel.tasks] };
  const tasks = planTasks(draft);
  let model = { ...draft, cycle: worldModel.cycle + 1 };
  if (tasks.length === 0) {
    model = { ...model, emptyCycles: model.emptyCycles + 1 };
  } else {
    model = { ...model, emptyCycles: 0 };
    const runner = typeof options.runTask === 'function'
      ? (task) => Promise.resolve(options.runTask(task))
      : (task) => dispatchTaskThroughAgent(host, settings, task);
    const results = await Promise.all(tasks.map(async (task) => ({ task, output: await runner(task) })));
    for (const { task, output } of results) {
      model = recordTaskResult(model, task, String(output ?? ''));
    }
  }
  const termination = evaluateTermination(model, {
    ...(settings.maxEmptyCycles === undefined ? {} : { maxEmptyCycles: settings.maxEmptyCycles }),
  });
  if (termination.done) model = { ...model, done: true, stopReason: termination.stopReason };
  return model;
}

// ---------------------------------------------------------------------------
// Plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (ctx === null || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (!ctx.agents || typeof ctx.agents.setFactory !== 'function') {
    throw new Error(`${PREFIX} requires ctx.agents (AgentRegistry.setFactory)`);
  }
  if (!ctx.sessions || typeof ctx.sessions.prepare !== 'function') {
    throw new Error(`${PREFIX} requires ctx.sessions (SessionStore.prepare)`);
  }
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
    throw new Error(`${PREFIX} requires ctx.llm (LlmRuntime.stream)`);
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.assemble !== 'function') {
    throw new Error(`${PREFIX} requires ctx.systemPrompt (SystemPrompt.assemble)`);
  }
  const settings = normalizeConfig(config);
  const factory = createAgentFactory(ctx, settings);
  ctx.effect(() => ctx.agents.setFactory(factory));

  const service = {
    createWorldModel,
    planTasks,
    summarizeOutput,
    recordTaskResult,
    evaluateTermination,
    buildReport,
    runCycle: (worldModel, options) => runCycle(ctx, settings, worldModel, options),
  };
  if (typeof ctx.provide === 'function') ctx.provide(`${PREFIX}:loop`, service);
  return service;
}