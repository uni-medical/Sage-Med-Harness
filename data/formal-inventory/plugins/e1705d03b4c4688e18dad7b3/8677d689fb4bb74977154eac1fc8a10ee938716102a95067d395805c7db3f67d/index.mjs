// LOCKED: false
// LOCKED: false
// LOCKED: false
/**
 * echo-react-graph-orchestrator — an AgentFactory replacement that runs the
 * ReAct loop described by the echo paper (section III.A) on the real DSH
 * runtime:
 *
 *  - message state lives in the host Session (`user/message`, `system/message`,
 *    `assistant/message`, tool events) and in a thread-keyed checkpointer;
 *  - every model call gets a freshly assembled system prompt from the host
 *    `systemPrompt` service with a timezone-aware `Current time:` line appended;
 *  - the tool node parses tool calls out of the latest assistant message and
 *    executes them through `ctx.tools.execute` (one parallel batch per step);
 *  - the loop terminates when the latest assistant message carries no tool
 *    calls, exactly `shouldTerminate`;
 *  - the agent is published through the host agent registry (id === session id,
 *    real inbox, status, whenIdle, maintenance, cancel, dispose) and restores a
 *    checkpointed thread on `resume`.
 *
 * The module only imports Node built-ins: the installed plugin package has no
 * dependency tree of its own, so every host capability is reached through the
 * injected Cordis services.
 */

import { randomUUID } from 'node:crypto';

export const name = 'echo-react-graph-orchestrator';
export const inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt'];

const PREFIX = 'echoReactGraph';

/* ------------------------------------------------------------------ *
 * Pure logic (deterministic, independently testable)
 * ------------------------------------------------------------------ */

/**
 * Format a timezone-aware timestamp string for prompt grounding.
 * Returns e.g. "2026-03-11T10:15:00+03:00".
 */
export function formatTimestamp(date, timeZoneOffsetMinutes) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new TypeError('formatTimestamp: date must be a valid Date');
  }
  if (!Number.isInteger(timeZoneOffsetMinutes) ||
      timeZoneOffsetMinutes < -840 || timeZoneOffsetMinutes > 840) {
    throw new RangeError('formatTimestamp: offset must be integer minutes in [-840, 840]');
  }
  const shifted = new Date(date.getTime() + timeZoneOffsetMinutes * 60000);
  const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const sign = timeZoneOffsetMinutes < 0 ? '-' : '+';
  const y = shifted.getUTCFullYear();
  const mo = pad(shifted.getUTCMonth() + 1);
  const d = pad(shifted.getUTCDate());
  const h = pad(shifted.getUTCHours());
  const mi = pad(shifted.getUTCMinutes());
  const s = pad(shifted.getUTCSeconds());
  const off = `${sign}${pad(Math.trunc(Math.abs(timeZoneOffsetMinutes) / 60))}:${pad(Math.abs(timeZoneOffsetMinutes) % 60)}`;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${off}`;
}

/**
 * Build the system prompt text with a dynamically appended timestamp.
 * Base prompt is preserved verbatim; timestamp block is appended.
 */
export function buildSystemPrompt(basePrompt, date, timeZoneOffsetMinutes) {
  if (typeof basePrompt !== 'string') {
    throw new TypeError('buildSystemPrompt: basePrompt must be a string');
  }
  const ts = formatTimestamp(date, timeZoneOffsetMinutes);
  return `${basePrompt}\n\nCurrent time: ${ts}`;
}

/**
 * Extract tool calls from the latest assistant message.
 * Accepts messages shaped like {role, content, toolCalls:[{id,name,arguments}]}.
 * Returns [] when the message has no tool calls (loop termination signal).
 */
export function extractToolCalls(message) {
  if (message === null || typeof message !== 'object') {
    throw new TypeError('extractToolCalls: message must be an object');
  }
  const calls = message.toolCalls;
  if (calls === undefined || calls === null) return [];
  if (!Array.isArray(calls)) {
    throw new TypeError('extractToolCalls: toolCalls must be an array');
  }
  return calls.map((c, i) => {
    if (c === null || typeof c !== 'object') {
      throw new TypeError(`extractToolCalls: call[${i}] must be an object`);
    }
    if (typeof c.name !== 'string' || c.name.length === 0) {
      throw new TypeError(`extractToolCalls: call[${i}].name must be a non-empty string`);
    }
    const args = c.arguments === undefined ? {} : c.arguments;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new TypeError(`extractToolCalls: call[${i}].arguments must be an object`);
    }
    return {
      id: typeof c.id === 'string' && c.id.length > 0 ? c.id : `call_${i}`,
      name: c.name,
      arguments: args,
    };
  });
}

/**
 * Collect the model-facing tool-call blocks of one assistant message.
 * The DSH wire shape carries tool calls as content blocks, so the tool node
 * reads them from `message.content`; a malformed block is a hard error instead
 * of being silently dropped.
 */
export function collectToolCalls(message) {
  if (message === null || typeof message !== 'object') {
    throw new TypeError('collectToolCalls: message must be an object');
  }
  const content = message.content;
  if (!Array.isArray(content)) return [];
  const calls = [];
  for (const [index, block] of content.entries()) {
    if (block === null || typeof block !== 'object' || block.type !== 'tool-call') continue;
    if (typeof block.id !== 'string' || block.id.length === 0) {
      throw new TypeError(`collectToolCalls: block[${index}].id must be a non-empty string`);
    }
    if (typeof block.name !== 'string' || block.name.length === 0) {
      throw new TypeError(`collectToolCalls: block[${index}].name must be a non-empty string`);
    }
    if (typeof block.arguments !== 'string') {
      throw new TypeError(`collectToolCalls: block[${index}].arguments must be a JSON string`);
    }
    calls.push(block);
  }
  return calls;
}

/**
 * Decide whether the ReAct loop should terminate.
 * Terminates when the latest message carries no tool calls.
 */
export function shouldTerminate(message) {
  return extractToolCalls(message).length === 0;
}

/**
 * Interpolate the strict `{{variable}}` references of one prompt section.
 * Unknown or missing variables are preserved literally so an assembly from a
 * provider this plugin does not know cannot break the loop.
 */
export function interpolatePromptText(text, variables, interpolate = true) {
  if (typeof text !== 'string') throw new TypeError('interpolatePromptText: text must be a string');
  if (interpolate === false) return text;
  return text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g, (match, key) => {
    if (variables === null || typeof variables !== 'object' || !Object.hasOwn(variables, key)) return match;
    const value = variables[key];
    if (value === undefined) return match;
    return typeof value === 'string' ? value : String(value);
  });
}

/**
 * Render a `systemPrompt.assemble()` result the way the host renders prompt
 * sections: interpolate each section, drop empty ones, join with blank lines.
 */
export function renderAssembledPrompt(assembly) {
  if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) {
    throw new TypeError('renderAssembledPrompt: assembly.sections must be an array');
  }
  const sections = [];
  for (const section of assembly.sections) {
    if (section === null || typeof section !== 'object' || typeof section.text !== 'string') continue;
    const text = interpolatePromptText(section.text, assembly.variables, section.interpolate !== false);
    if (text.length > 0) sections.push(text);
  }
  return sections.join('\n\n');
}

/**
 * Build a parallel execution plan for independent tool calls.
 * Calls with the same name+arguments are deduplicated (kept once) to avoid
 * redundant side effects; distinct calls are grouped into a single parallel
 * batch. Returns {batch:[...], duplicates:[...]}.
 */
export function planToolBatch(toolCalls) {
  if (!Array.isArray(toolCalls)) {
    throw new TypeError('planToolBatch: toolCalls must be an array');
  }
  const seen = new Map();
  const batch = [];
  const duplicates = [];
  for (const call of toolCalls) {
    const key = `${call.name}\u0000${stableStringify(call.arguments)}`;
    if (seen.has(key)) {
      duplicates.push({ ...call, duplicateOf: seen.get(key) });
      continue;
    }
    seen.set(key, call.id);
    batch.push(call);
  }
  return { batch, duplicates };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * Execute a batch of tool calls in parallel against a resolver.
 * resolver(call) => Promise<result>. Failures are captured per-call and never
 * abort the batch. Returns results in input order.
 */
export async function executeToolBatch(batch, resolver) {
  if (!Array.isArray(batch)) throw new TypeError('executeToolBatch: batch must be an array');
  if (typeof resolver !== 'function') throw new TypeError('executeToolBatch: resolver must be a function');
  const settled = await Promise.allSettled(batch.map((call) => Promise.resolve().then(() => resolver(call))));
  return settled.map((s, i) => {
    const call = batch[i];
    if (s.status === 'fulfilled') {
      return { id: call.id, name: call.name, ok: true, result: s.value };
    }
    return { id: call.id, name: call.name, ok: false, error: String(s.reason && s.reason.message ? s.reason.message : s.reason) };
  });
}

/**
 * Append tool results to the message state as tool-role messages.
 * Returns a new array; input is not mutated.
 */
export function appendToolResults(messages, results) {
  if (!Array.isArray(messages)) throw new TypeError('appendToolResults: messages must be an array');
  if (!Array.isArray(results)) throw new TypeError('appendToolResults: results must be an array');
  const out = messages.slice();
  for (const r of results) {
    out.push({
      role: 'tool',
      toolCallId: r.id,
      name: r.name,
      content: r.ok ? r.result : { error: r.error },
    });
  }
  return out;
}

/**
 * Normalize an inbox splice request to the range the pending list really covers.
 *
 * Mirrors the durable inbox contract: the position is truncated toward zero,
 * negative positions count from the end, and the removal count is clamped to
 * the remaining messages. Returned values are always safe to `Array#splice`.
 *
 * @param length - current pending message count.
 * @param start - requested position.
 * @param deleteCount - requested removal count.
 * @returns the resolved `{ start, deleteCount }` pair.
 */
export function resolveSpliceRange(length, start, deleteCount) {
  if (!Number.isInteger(length) || length < 0) {
    throw new RangeError('resolveSpliceRange: length must be a non-negative integer');
  }
  if (typeof start !== 'number' || Number.isNaN(start)) {
    throw new TypeError('resolveSpliceRange: start must be a number');
  }
  if (typeof deleteCount !== 'number' || Number.isNaN(deleteCount)) {
    throw new TypeError('resolveSpliceRange: deleteCount must be a number');
  }
  const offset = Math.trunc(start);
  const actualStart = offset < 0 ? Math.max(length + offset, 0) : Math.min(offset, length);
  const count = Math.trunc(deleteCount);
  return {
    start: actualStart,
    deleteCount: Math.min(Math.max(count, 0), length - actualStart),
  };
}

/**
 * Serialize message state for a session thread (checkpointer write).
 */
export function serializeCheckpoint(threadId, messages) {
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new TypeError('serializeCheckpoint: threadId must be a non-empty string');
  }
  if (!Array.isArray(messages)) throw new TypeError('serializeCheckpoint: messages must be an array');
  return JSON.stringify({ threadId, version: 1, messages });
}

/**
 * Restore message state for a session thread. Returns [] when absent.
 */
export function restoreCheckpoint(threadId, raw) {
  if (typeof threadId !== 'string' || threadId.length === 0) {
    throw new TypeError('restoreCheckpoint: threadId must be a non-empty string');
  }
  if (raw === undefined || raw === null || raw === '') return [];
  if (typeof raw !== 'string') throw new TypeError('restoreCheckpoint: raw must be a string');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SyntaxError('restoreCheckpoint: raw is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) {
    throw new TypeError('restoreCheckpoint: malformed checkpoint payload');
  }
  if (parsed.threadId !== threadId) {
    throw new Error('restoreCheckpoint: threadId mismatch');
  }
  return parsed.messages;
}

/**
 * In-memory thread-keyed checkpointer.
 */
export function createCheckpointer() {
  const store = new Map();
  return {
    save(threadId, messages) {
      store.set(threadId, serializeCheckpoint(threadId, messages));
    },
    load(threadId) {
      return restoreCheckpoint(threadId, store.get(threadId));
    },
    has(threadId) {
      return store.has(threadId);
    },
    delete(threadId) {
      return store.delete(threadId);
    },
    size() {
      return store.size;
    },
  };
}

/**
 * Run one ReAct turn: call model, execute tools in parallel, append results,
 * repeat until the model returns a message without tool calls.
 * `callModel(messages, systemPrompt)` and `resolveTool(call)` are injected.
 * This is the host-independent formulation of the same step machine the agent
 * below drives over the real Session/LLM/tool services.
 */
export async function runReActTurn({
  messages,
  systemPrompt,
  callModel,
  resolveTool,
  maxIterations = 8,
  onStep,
}) {
  if (!Array.isArray(messages)) throw new TypeError('runReActTurn: messages must be an array');
  if (typeof callModel !== 'function') throw new TypeError('runReActTurn: callModel must be a function');
  if (typeof resolveTool !== 'function') throw new TypeError('runReActTurn: resolveTool must be a function');
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    throw new RangeError('runReActTurn: maxIterations must be a positive integer');
  }
  let state = messages.slice();
  let iterations = 0;
  while (iterations < maxIterations) {
    iterations += 1;
    const reply = await callModel(state, systemPrompt);
    if (reply === null || typeof reply !== 'object') {
      throw new TypeError('runReActTurn: model reply must be an object');
    }
    state = state.concat([reply]);
    const calls = extractToolCalls(reply);
    if (calls.length === 0) {
      if (typeof onStep === 'function') onStep({ phase: 'terminate', iterations, state });
      return { messages: state, iterations, terminated: true };
    }
    const { batch } = planToolBatch(calls);
    const results = await executeToolBatch(batch, resolveTool);
    state = appendToolResults(state, results);
    if (typeof onStep === 'function') onStep({ phase: 'tools', iterations, calls: batch, results, state });
  }
  return { messages: state, iterations, terminated: false };
}

/* ------------------------------------------------------------------ *
 * Runtime helpers
 * ------------------------------------------------------------------ */

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Whether a persistence `create` failed because the identity is already stored.
 * Detection is structural: the plugin must not import the persistence package.
 */
function isSessionAlreadyExists(error) {
  return error !== null && typeof error === 'object' && error.name === 'SessionAlreadyExistsError';
}

function readStringOption(value) {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'function') {
    try {
      const resolved = value();
      return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readIntegerOption(value) {
  const resolved = typeof value === 'function' ? value() : value;
  return Number.isInteger(resolved) && resolved > 0 ? resolved : undefined;
}

function assertUserMessage(input, where) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`${where}: message must be an object`);
  }
  if (input.role !== 'user') throw new TypeError(`${where}: message.role must be "user"`);
  if (typeof input.id !== 'string' || input.id.length === 0) {
    throw new TypeError(`${where}: message.id must be a non-empty string`);
  }
  if (!Array.isArray(input.content)) throw new TypeError(`${where}: message.content must be an array`);
  const source = input.source;
  if (source === null || typeof source !== 'object' || Array.isArray(source) ||
      typeof source.kind !== 'string' || source.kind.length === 0) {
    throw new TypeError(`${where}: message.source must be a message source record`);
  }
  return input;
}

function normalizeBlock(block, index) {
  if (block === null || typeof block !== 'object' || typeof block.type !== 'string') {
    throw new TypeError(`${PREFIX}: model stream block ${index} is not a content block`);
  }
  if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text !== 'string') {
    throw new TypeError(`${PREFIX}: model stream block ${index} (${block.type}) has no text`);
  }
  if (block.type === 'tool-call') {
    if (typeof block.id !== 'string' || block.id.length === 0) {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no id`);
    }
    if (typeof block.name !== 'string' || block.name.length === 0) {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no name`);
    }
    if (typeof block.arguments !== 'string') {
      throw new TypeError(`${PREFIX}: model stream block ${index} (tool-call) has no raw arguments`);
    }
  }
  return block;
}

/* ------------------------------------------------------------------ *
 * DSH AgentFactory replacement
 * ------------------------------------------------------------------ */

/**
 * Create the Agent's own Cordis child fiber.
 *
 * Registrations made through the returned Context (host `setup` hooks
 * included) belong to that fiber, so they are reclaimed when the Agent is
 * disposed instead of outliving it. The host `dsh-scope` tag itself is not
 * reproduced: a plugin with no runtime dependencies cannot import
 * `@deepseek-ai/dsh-scope` (verified `MODULE_NOT_FOUND` from the install
 * layout), so agent-scoped registries see this fiber as context-global.
 *
 * @param pluginCtx - plugin Context that owns this Agent.
 * @returns the Agent Context plus its disposal.
 */
function createAgentScope(pluginCtx) {
  const fiber = pluginCtx.plugin(function echoReactAgentScope() {});
  return {
    ctx: fiber.ctx,
    async dispose() {
      await fiber.dispose();
    },
  };
}

/**
 * One session-backed ReAct agent. Published through the host registry; owns a
 * child Context, a real inbox, a turn driver, and a checkpointed thread.
 */
class EchoReactAgent {
  #ctx;
  #pluginCtx;
  #session;
  #options;
  #checkpointer;
  #config;
  #scope;
  #queue = { nextTurn: [], nextStep: [] };
  #history = [];
  #selection;
  #driver = null;
  #wakeScheduled = false;
  #wakePending = false;
  #forceTurn = false;
  #maintenance = 0;
  #maintenanceController = null;
  #idleWaiters = [];
  #controller = null;
  #cancelCause = null;
  #lastTurn = 0;
  #lastError = null;
  #headerKey = null;
  #ensureStored = null;
  #announced = false;
  #sealed = false;
  #disposed = false;
  #disposing = null;

  constructor({ pluginCtx, session, options, checkpointer, config, ensureStored }) {
    this.#pluginCtx = pluginCtx;
    this.#session = session;
    this.#options = options;
    this.#checkpointer = checkpointer;
    this.#config = config;
    this.#ensureStored = typeof ensureStored === 'function' ? ensureStored : null;
    this.#scope = createAgentScope(pluginCtx);
    this.#ctx = this.#scope.ctx;
    this.#selection = this.#initialSelection();
    this.session = session;
    this.ctx = this.#ctx;
    this.options = options;
    this.id = session.id;
    const self = this;
    this.model = {
      current() {
        return self.#selection === undefined ? undefined : { ...self.#selection };
      },
      select(selection) {
        self.#select(selection);
      },
    };
    this.inbox = {
      get nextTurn() { return self.#queue.nextTurn; },
      get nextStep() { return self.#queue.nextStep; },
      clear() { self.#clearInbox(true); },
      append(target, message) {
        self.#spliceInbox(target, self.#listFor(target).length, 0, [assertUserMessage(message, 'inbox.append')]);
      },
      prepend(target, message) {
        self.#spliceInbox(target, 0, 0, [assertUserMessage(message, 'inbox.prepend')]);
      },
      replace(messageId, message) {
        const replacement = assertUserMessage(message, 'inbox.replace');
        const location = self.#locate(messageId);
        if (location === null) return false;
        self.#spliceInbox(location.target, location.index, 1, [replacement]);
        return true;
      },
      remove(messageId) {
        const location = self.#locate(messageId);
        if (location === null) return false;
        self.#spliceInbox(location.target, location.index, 1, []);
        return true;
      },
      splice(target, start, deleteCount, inserted = []) {
        const messages = inserted.map((item) => assertUserMessage(item, 'inbox.splice'));
        return self.#spliceInbox(target, start, deleteCount, messages);
      },
    };
  }

  get status() {
    return this.#driver === null ? 'idle' : 'running';
  }

  #listFor(target) {
    if (target === 'next-turn') return this.#queue.nextTurn;
    if (target === 'next-step') return this.#queue.nextStep;
    throw new TypeError(`inbox: unknown target ${String(target)}`);
  }

  #locate(messageId) {
    for (const target of ['next-turn', 'next-step']) {
      const list = this.#listFor(target);
      const index = list.findIndex((item) => item.id === messageId);
      if (index >= 0) return { target, index };
    }
    return null;
  }

  /**
   * Apply one normalized inbox splice and durably record it in the session log.
   *
   * The in-memory lists stay authoritative for the live process, while the
   * `agent/inbox/spliced` event is what a persisted session replays, so every
   * accepted mutation is recorded once the session has been announced.
   *
   * @param target - pending list to mutate.
   * @param start - requested splice position, normalized like `Array#splice`.
   * @param deleteCount - maximum number of messages to remove.
   * @param inserted - validated messages to insert at the resolved position.
   * @param options - `canceled` marks a durable discard of removed input.
   * @returns messages removed by the splice.
   */
  #spliceInbox(target, start, deleteCount, inserted, options = {}) {
    const list = this.#listFor(target);
    const { start: actualStart, deleteCount: actualCount } = resolveSpliceRange(list.length, start, deleteCount);
    if (actualCount === 0 && inserted.length === 0) return [];
    const candidate = list.slice();
    candidate.splice(actualStart, actualCount, ...inserted);
    const other = this.#listFor(target === 'next-turn' ? 'next-step' : 'next-turn');
    const ids = new Set();
    for (const message of [...candidate, ...other]) {
      if (ids.has(message.id)) throw new Error(`${PREFIX}: message "${message.id}" is already pending`);
      ids.add(message.id);
    }
    const splice = {
      target,
      start: actualStart,
      ...(actualCount === 0 ? {} : { removedCount: actualCount }),
      inserted: [...inserted],
      ...(options.canceled === true ? { outcome: 'canceled' } : {}),
    };
    if (this.#announced && !this.#sealed) this.#session.append('agent/inbox/spliced', splice);
    return list.splice(actualStart, actualCount, ...inserted);
  }

  #clearInbox(canceled) {
    this.#spliceInbox('next-step', 0, this.#queue.nextStep.length, [], { canceled });
    this.#spliceInbox('next-turn', 0, this.#queue.nextTurn.length, [], { canceled });
  }

  /**
   * Claim the input for one step exactly once.
   *
   * @param step - 1-based step number; only the first step consumes a queued turn.
   * @returns steering input followed by the queued turn prompt, when any.
   */
  #claimForStep(step) {
    const claimed = this.#spliceInbox('next-step', 0, this.#queue.nextStep.length, []);
    if (step === 1) claimed.push(...this.#spliceInbox('next-turn', 0, 1, []));
    return claimed;
  }

  #hasPending() {
    return this.#queue.nextTurn.length > 0 || this.#queue.nextStep.length > 0;
  }

  #initialSelection() {
    const provider = readStringOption(this.#options?.provider);
    const model = readStringOption(this.#options?.model);
    if (provider === undefined || model === undefined) return undefined;
    return { provider, model };
  }

  #select(selection) {
    if (selection === null || typeof selection !== 'object') {
      throw new TypeError(`${PREFIX}: model.select requires a selection object`);
    }
    if (typeof selection.provider !== 'string' || selection.provider.length === 0) {
      throw new TypeError(`${PREFIX}: model.select requires a non-empty provider`);
    }
    if (typeof selection.model !== 'string' || selection.model.length === 0) {
      throw new TypeError(`${PREFIX}: model.select requires a non-empty model`);
    }
    this.#selection = {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    };
  }

  #offset() {
    const configured = this.#config?.timeZoneOffsetMinutes;
    if (Number.isInteger(configured) && configured >= -840 && configured <= 840) return configured;
    return -new Date().getTimezoneOffset();
  }

  #isIdle() {
    return this.#driver === null
      && !this.#wakeScheduled
      && !this.#forceTurn
      && this.#maintenance === 0
      && !this.#wakePending;
  }

  #settleIdle() {
    if (!this.#isIdle()) return;
    const waiters = this.#idleWaiters;
    this.#idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /* -------------------------- lifecycle -------------------------- */

  async _dispose() {
    if (this.#disposing !== null) return this.#disposing;
    this.#disposing = (async () => {
      this.#disposed = true;
      this.#sealed = true;
      this.#cancelCause = { kind: 'disposed' };
      this.#clearInbox(false);
      this.#wakePending = false;
      this.#forceTurn = false;
      this.#wakeScheduled = false;
      if (this.#controller !== null) this.#controller.abort();
      if (this.#maintenanceController !== null) this.#maintenanceController.abort();
      const driver = this.#driver;
      if (driver !== null) await driver.catch(() => {});
      this.#settleIdle();
      this.#saveThread();
      if (this.#scope !== null) await this.#scope.dispose();
    })();
    return this.#disposing;
  }

  /**
   * Record that the owning factory entered and announced this Session, which is
   * the point where durable inbox splices become writable.
   */
  _markAnnounced() {
    this.#announced = true;
  }

  #seedHistory(messages) {
    if (!Array.isArray(messages)) throw new TypeError(`${PREFIX}: checkpoint messages must be an array`);
    this.#history = messages.slice();
  }

  #saveThread() {
    try {
      this.#checkpointer.save(this.#session.id, this.#history);
    } catch (error) {
      this.#lastError = error;
    }
  }

  /* --------------------------- inbox ----------------------------- */

  followup(input) {
    this.#assertLive('followup');
    this.#spliceInbox('next-turn', this.#queue.nextTurn.length, 0, [assertUserMessage(input, 'followup')]);
    this.#wake();
  }

  steer(input) {
    this.#assertLive('steer');
    this.#spliceInbox('next-step', this.#queue.nextStep.length, 0, [assertUserMessage(input, 'steer')]);
    this.#wake();
  }

  inject(input) {
    this.#assertLive('inject');
    this.#spliceInbox('next-step', this.#queue.nextStep.length, 0, [assertUserMessage(input, 'inject')]);
  }

  send(message, target, wakeup) {
    this.#assertLive('send');
    const accepted = assertUserMessage(message, 'send');
    this.#spliceInbox(target, this.#listFor(target).length, 0, [accepted]);
    if (wakeup === true) this.#wake();
  }

  cancel(cause = { kind: 'user' }, options = {}) {
    this.#cancelCause = cause;
    if (options.keepInbox !== true) this.#clearInbox(true);
    this.#wakePending = false;
    this.#forceTurn = false;
    if (this.#wakeScheduled) this.#wakeScheduled = false;
    if (this.#controller !== null) this.#controller.abort();
    this.#settleIdle();
  }

  whenIdle() {
    if (this.#isIdle()) return Promise.resolve();
    return new Promise((resolve) => { this.#idleWaiters.push(resolve); });
  }

  runMaintenance(job) {
    if (this.#disposed) return Promise.reject(new Error(`agent "${this.id}" is disposed`));
    if (this.#driver !== null || this.#maintenance > 0) {
      return Promise.reject(new Error(`agent "${this.id}" already has active work`));
    }
    this.#maintenance += 1;
    const controller = new AbortController();
    this.#maintenanceController = controller;
    const work = (async () => {
      try {
        return await job?.(controller.signal);
      } finally {
        this.#maintenanceController = null;
        this.#maintenance -= 1;
        if (!this.#disposed && this.#wakePending) {
          this.#wakePending = false;
          this.#wake();
        }
        this.#settleIdle();
      }
    })();
    return work;
  }

  #assertLive(where) {
    if (this.#disposed) throw new Error(`${PREFIX}: ${where} on a disposed agent`);
  }

  /* ---------------------------- wake ----------------------------- */

  #wake() {
    if (this.#disposed) return;
    if (this.#maintenance > 0) {
      this.#wakePending = true;
      return;
    }
    if (this.#driver !== null) return;
    this.#scheduleKick(true);
  }

  #scheduleKick(force) {
    if (force === true) this.#forceTurn = true;
    if (this.#wakeScheduled) return;
    this.#wakeScheduled = true;
    queueMicrotask(() => {
      try {
        this.#kickOnce();
      } catch (error) {
        this.#lastError = error;
      }
    });
  }

  #kickOnce() {
    this.#wakeScheduled = false;
    if (this.#disposed) {
      this.#forceTurn = false;
      this.#settleIdle();
      return;
    }
    if (this.#maintenance > 0) {
      this.#wakePending = true;
      return;
    }
    if (this.#driver !== null) {
      this.#forceTurn = false;
      return;
    }
    const force = this.#forceTurn;
    this.#forceTurn = false;
    if (!force && !this.#hasPending()) {
      this.#settleIdle();
      return;
    }
    this.#startDriver(force);
  }

  #startDriver(force) {
    if (this.#driver !== null || this.#disposed) return;
    this.#driver = this.#drive(force);
  }

  async #drive(force) {
    let first = force === true;
    try {
      while (!this.#disposed) {
        if (!first && !this.#hasPending()) break;
        first = false;
        await this.#runTurn();
      }
    } catch (error) {
      this.#lastError = error;
    } finally {
      this.#driver = null;
      if (!this.#disposed && this.#maintenance === 0 && this.#hasPending() && !this.#wakeScheduled) {
        this.#scheduleKick(false);
      }
      this.#settleIdle();
    }
  }

  /* ---------------------------- turn ----------------------------- */

  #admitUserMessage(message, where) {
    assertUserMessage(message, where);
    this.#session.append('user/message', message, { surfaceOp: 'append' });
    this.#history.push(message);
  }

  async #runTurn() {
    const turn = this.#lastTurn + 1;
    this.#lastTurn = turn;
    this.#cancelCause = null;
    // Take durable write ownership before the first recorded Session event of
    // this turn, so the log starts at seq 0 and every later event is routed
    // into the same backend log the host query service reads.
    if (this.#ensureStored !== null) await this.#ensureStored();
    this.#session.append('turn/start', { turn });
    const controller = new AbortController();
    this.#controller = controller;
    const signal = controller.signal;
    let reason = null;
    let sawMaxTokens = false;
    try {
      for (let step = 1; ; step += 1) {
        signal.throwIfAborted();
        const outcome = await this.#runStep(turn, step, signal);
        if (outcome.maxTokens) sawMaxTokens = true;
        if (outcome.finished) {
          reason = sawMaxTokens ? { kind: 'max-tokens' } : { kind: 'completed' };
          break;
        }
      }
    } catch (error) {
      if (signal.aborted) {
        reason = { kind: 'aborted', reason: this.#cancelCause ?? { kind: 'user' } };
      } else if (error !== null && typeof error === 'object' && error.turnFailure !== undefined) {
        reason = { kind: 'error', error: error.turnFailure };
      } else {
        reason = { kind: 'error', error: { message: errorMessage(error), code: 'UNKNOWN' } };
      }
      this.#lastError = error;
    } finally {
      try {
        this.#session.append('turn/end', { turn, reason: reason ?? { kind: 'completed' } });
      } catch (error) {
        this.#lastError = error;
      }
      this.#controller = null;
      this.#saveThread();
    }
  }

  /**
   * Run one ReAct step: resolve the step's tool set, assemble the prompt through
   * the host, request the model once, and execute at most one tool batch.
   *
   * @param turn - owning turn number.
   * @param step - 1-based step number inside the turn.
   * @param signal - turn abort signal.
   * @returns whether the turn is finished and whether the model hit its limit.
   */
  async #runStep(turn, step, signal) {
    const claimed = this.#claimForStep(step);
    if (step === 1 && claimed.length === 0) {
      // A wake whose message was removed still owns its turn boundary, but
      // spends no step and no model call.
      return { finished: true, maxTokens: false };
    }
    const selection = this.#selection;
    if (selection === undefined) {
      throw new Error(`agent "${this.id}" has no provider/model: set AgentOptions.provider and AgentOptions.model or record a model selection`);
    }
    const toolSet = await this.#ctx.tools.resolve({ agent: this, modelSelection: selection, signal });
    let opened = false;
    try {
      signal.throwIfAborted();
      const assembly = await this.#ctx.systemPrompt.assemble({
        agent: this,
        scope: this,
        modelSelection: selection,
        toolSet,
        signal,
      });
      signal.throwIfAborted();
      this.#session.append('step/start', { turn, step });
      opened = true;
      const systemText = buildSystemPrompt(renderAssembledPrompt(assembly), new Date(), this.#offset());
      const systemMessage = {
        id: randomUUID(),
        role: 'system',
        content: [{ type: 'text', text: systemText }],
        source: { kind: 'system-prompt' },
      };
      this.#session.append('system/message', { turn, step, message: systemMessage }, { surfaceOp: 'append' });
      // The step's claimed input lands after the prompt, exactly once.
      for (const message of claimed) this.#admitUserMessage(message, 'step');
      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: [systemMessage, ...this.#history],
        signal,
        sessionId: this.#session.id,
      };
      if (Array.isArray(assembly.tools) && assembly.tools.length > 0) request.tools = [...assembly.tools];
      const maxTokens = readIntegerOption(this.#options?.maxTokens);
      if (maxTokens !== undefined) request.maxTokens = maxTokens;
      this.#logRequestHeader(request, step);
      const response = await this.#requestModel(request, signal);
      this.#session.append('assistant/message', {
        turn,
        step,
        message: response.message,
        stream: [],
        ...(response.usage === undefined ? {} : { usage: response.usage }),
      }, { surfaceOp: 'append' });
      this.#history.push(response.message);
      this.#saveThread();
      const maxed = response.finish?.kind === 'max-tokens';
      const toolCalls = collectToolCalls(response.message);
      if (toolCalls.length === 0) return { finished: true, maxTokens: maxed };
      const batch = await this.#ctx.tools.execute({
        calls: toolCalls,
        signal,
        agent: this,
        toolSet,
        log: { turn, step },
      });
      for (const item of batch.results) {
        const result = item.result;
        this.#history.push({
          id: randomUUID(),
          role: 'tool',
          source: { kind: 'tool', callId: item.callId },
          toolCallId: item.callId,
          content: Array.isArray(result.content) ? result.content : [],
          isError: result.isError === true,
        });
      }
      for (const contextMessage of batch.additionalContexts ?? []) {
        this.#queue.nextStep.push(assertUserMessage(contextMessage, 'tool context'));
      }
      this.#saveThread();
      return { finished: batch.concluded === true, maxTokens: maxed };
    } finally {
      if (opened) {
        try {
          this.#session.append('step/end', { turn, step });
        } catch (error) {
          this.#lastError = error;
        }
      }
      toolSet.dispose();
    }
  }

  /* --------------------------- model ----------------------------- */

  /**
   * Log the native `request/header` snapshot that reconstructs this model call.
   *
   * The host rebuilds every request from the latest header snapshot, so the
   * loop records `initial` for the log's first call, `change` whenever the
   * provider/model/tool configuration differs from the previous snapshot, and
   * `series` when an unchanged header opens a new turn's request series.
   * Unchanged headers within one series are not re-logged.
   *
   * @param request - the exact request handed to `ctx.llm.stream`.
   * @param step - 1-based step number; a first step opens a request series.
   */
  #logRequestHeader(request, step) {
    const header = { config: { provider: request.provider, model: request.model } };
    if (Number.isFinite(request.maxTokens)) header.config.maxTokens = request.maxTokens;
    if (Array.isArray(request.tools) && request.tools.length > 0) {
      header.tools = JSON.parse(JSON.stringify(request.tools));
    }
    const key = JSON.stringify(header);
    let reason;
    if (this.#headerKey === null) reason = 'initial';
    else if (key !== this.#headerKey) reason = 'change';
    else if (step === 1) reason = 'series';
    else return;
    this.#session.append('request/header', {
      header,
      reason,
      ...(step === 1 && reason !== 'initial' ? { startsSeries: true } : {}),
    });
    this.#headerKey = key;
  }

  async #requestModel(request, signal) {
    const blocks = new Map();
    let finish;
    let usage;
    const stream = this.#ctx.llm.stream(request);
    for await (const chunk of stream) {
      if (signal.aborted) break;
      if (chunk === null || typeof chunk !== 'object' || typeof chunk.type !== 'string') {
        throw new TypeError(`${PREFIX}: llm stream emitted a non-chunk value`);
      }
      switch (chunk.type) {
        case 'block-start': {
          blocks.set(chunk.index, { type: chunk.blockType });
          break;
        }
        case 'text-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'text');
          block.text = (typeof block.text === 'string' ? block.text : '') + String(chunk.text ?? '');
          break;
        }
        case 'reasoning-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'reasoning');
          block.text = (typeof block.text === 'string' ? block.text : '') + String(chunk.text ?? '');
          break;
        }
        case 'tool-call-delta': {
          const block = this.#ensureBlock(blocks, chunk.index, 'tool-call');
          if (typeof chunk.id === 'string' && chunk.id.length > 0) block.id = chunk.id;
          if (typeof chunk.name === 'string' && chunk.name.length > 0) block.name = chunk.name;
          block.arguments = (typeof block.arguments === 'string' ? block.arguments : '') + String(chunk.argumentsDelta ?? '');
          break;
        }
        case 'block-end': {
          if (chunk.block !== null && typeof chunk.block === 'object') blocks.set(chunk.index, chunk.block);
          break;
        }
        case 'usage': {
          usage = chunk.usage;
          break;
        }
        case 'finish': {
          finish = chunk.reason;
          break;
        }
        default:
          // StreamChunk is merge-extensible; unknown chunks are adapter-private.
          break;
      }
    }
    if (signal.aborted) {
      const error = new Error(`${PREFIX}: turn aborted`);
      error.aborted = true;
      throw error;
    }
    if (finish !== null && typeof finish === 'object' && finish.kind === 'error') {
      const failure = finish.failure !== null && typeof finish.failure === 'object'
        ? {
          message: typeof finish.failure.message === 'string' ? finish.failure.message : 'model request failed',
          code: typeof finish.failure.code === 'string' ? finish.failure.code : 'UNKNOWN',
        }
        : { message: 'model request failed', code: 'UNKNOWN' };
      const error = new Error(failure.message);
      error.turnFailure = failure;
      throw error;
    }
    const indexes = [...blocks.keys()].filter((index) => typeof index === 'number').sort((a, b) => a - b);
    const content = indexes.map((index) => normalizeBlock(blocks.get(index), index));
    return {
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        source: { kind: 'model', provider: request.provider, model: request.model },
      },
      ...(usage === undefined ? {} : { usage }),
      ...(finish === undefined ? {} : { finish }),
    };
  }

  #ensureBlock(blocks, index, type) {
    const existing = blocks.get(index);
    if (existing !== undefined) return existing;
    const created = { type };
    blocks.set(index, created);
    return created;
  }
}

/* ------------------------------------------------------------------ *
 * Plugin entry
 * ------------------------------------------------------------------ */

function requireService(ctx, property, methods) {
  const service = ctx[property];
  if (service === null || typeof service !== 'object') {
    throw new Error(`${PREFIX}: ctx.${property} is required`);
  }
  for (const method of methods) {
    if (typeof service[method] !== 'function') {
      throw new Error(`${PREFIX}: ctx.${property}.${method} is required`);
    }
  }
  return service;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object' || ctx.agents === undefined || typeof ctx.agents.setFactory !== 'function') {
    throw new Error(`${PREFIX}: ctx.agents.setFactory is required`);
  }
  const sessions = requireService(ctx, 'sessions', ['prepare', 'enter', 'announce']);
  requireService(ctx, 'llm', ['stream']);
  requireService(ctx, 'tools', ['resolve', 'execute']);
  requireService(ctx, 'systemPrompt', ['assemble']);
  if (typeof config.timeZoneOffsetMinutes !== 'undefined' &&
      (!Number.isInteger(config.timeZoneOffsetMinutes) ||
       config.timeZoneOffsetMinutes < -840 || config.timeZoneOffsetMinutes > 840)) {
    throw new RangeError(`${PREFIX}: timeZoneOffsetMinutes must be an integer in [-840, 840]`);
  }
  const checkpointer = createCheckpointer();

  const spawn = async (ownerCtx, options, source) => {
    const sessionId = typeof options.sessionId === 'string'
      ? options.sessionId
      : (typeof options.resumeSessionId === 'string' ? options.resumeSessionId : undefined);
    if (sessionId === undefined || sessionId.length === 0) {
      throw new TypeError(`${PREFIX}: a non-empty sessionId is required`);
    }
    const callerMeta = options.meta !== null && typeof options.meta === 'object' ? options.meta : {};
    const meta = typeof callerMeta.cwd === 'string' && callerMeta.cwd.length > 0
      ? callerMeta
      : { ...callerMeta, cwd: process.cwd() };
    const agentOptions = options.agentOptions !== null && typeof options.agentOptions === 'object'
      ? options.agentOptions
      : {};
    const session = sessions.prepare(sessionId, { meta });
    // A mounted persistence backend owns the session log. Write ownership is
    // taken lazily when the first turn starts: a session that never records a
    // turn leaves no durable identity behind, so the same id can be created
    // again, while any session that does run keeps a complete replayable log.
    const persistence = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : undefined;
    let stored = null;
    let storeAttempted = false;
    let detachSession = null;
    let agent = null;
    let detachAgent = null;
    let scopeDisposed = false;
    let disposePromise = null;
    const ensureStored = async () => {
      if (stored !== null || storeAttempted) return;
      storeAttempted = true;
      if (persistence === undefined || typeof persistence.create !== 'function') return;
      let handle;
      try {
        handle = await persistence.create(session.header, {
          inheritedEventCount: session.inheritedEventCount,
        });
      } catch (error) {
        if (source === 'resume' && isSessionAlreadyExists(error)) {
          // A resumed identity already owns a durable log. Continue on the
          // in-process checkpoint rather than appending at a mismatched cursor.
          return;
        }
        try { ctx.logger?.warn?.(`${PREFIX}: session "${sessionId}" durable store unavailable: ${errorMessage(error)}`); } catch { /* logging is best effort */ }
        return;
      }
      stored = handle;
      if (disposePromise !== null || scopeDisposed) {
        // Teardown began while the backend was acquiring the log.
        try { await handle.close(); } catch { /* teardown is best effort */ }
        stored = null;
        return;
      }
      // Events recorded before ownership exists (host policy pins, inbox
      // splices) were never routed to a writer; replay them as the log prefix.
      const prefix = session.snapshotEvents();
      if (prefix.length === 0) return;
      try {
        await handle.append(prefix);
      } catch (error) {
        try { ctx.logger?.warn?.(`${PREFIX}: session "${sessionId}" prefix append failed: ${errorMessage(error)}`); } catch { /* logging is best effort */ }
      }
    };
    const dispose = () => {
      if (disposePromise !== null) return disposePromise;
      disposePromise = (async () => {
        try {
          if (agent !== null) await agent._dispose();
        } finally {
          // Close the durable write handle after the last Session event and
          // before detaching the Session: close drains routed events and
          // releases write ownership, so later sessionQuery reads see the log.
          if (stored !== null) {
            try {
              await stored.close();
            } catch (error) {
              try { ctx.logger?.warn?.(`${PREFIX}: session "${sessionId}" close failed: ${errorMessage(error)}`); } catch { /* logging is best effort */ }
            } finally {
              stored = null;
            }
          }
          if (detachAgent !== null) {
            try { detachAgent(); } finally { detachAgent = null; }
          }
          if (detachSession !== null) {
            try { detachSession(); } finally { detachSession = null; }
          }
          scopeDisposed = true;
        }
      })();
      return disposePromise;
    };
    try {
      detachSession = sessions.enter(session);
      agent = new EchoReactAgent({
        pluginCtx: ctx,
        session,
        options: agentOptions,
        checkpointer,
        config,
        ensureStored,
      });
      if (source === 'resume') {
        const restored = checkpointer.load(sessionId);
        if (restored.length > 0) agent._seedHistory(restored);
      }
      sessions.announce(session);
      agent._markAnnounced();
      const setupCommit = await options.setup?.(agent.ctx, agent);
      setupCommit?.commit();
      detachAgent = ctx.agents.enter(agent);
      await ctx.agents.announce(agent, source, options.signal);
    } catch (error) {
      await dispose().catch(() => {});
      throw error;
    }
    // Owner unload tears the agent down; the explicit handle remains the
    // primary teardown capability.
    ownerCtx.effect(() => () => {
      void dispose().catch((error) => {
        try { ctx.logger?.warn?.(`${PREFIX}: agent "${sessionId}" dispose failed: ${errorMessage(error)}`); } catch { /* logging is best effort */ }
      });
    });
    return { agent, dispose };
  };

  const factory = {
    async createAgent(ownerCtx, options = {}) {
      return spawn(ownerCtx, options, 'startup');
    },
    async resume(ownerCtx, options = {}) {
      return spawn(ownerCtx, options, 'resume');
    },
  };
  ctx.effect(() => ctx.agents.setFactory(factory));
  return { checkpointer, factory };
}