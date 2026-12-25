// LOCKED: false
export const name = 'med-tool-orchestration-runtime-loop';
export const inject = ['tools', 'agents', 'sessionQuery', 'loader'];

const SERVICE_NAME = 'medToolOrchestration';
const OUTPUT_KIND = 'med-tool-orchestration/tool-output';
const DEFAULT_ON = true;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error, defaultMessage = 'error') {
  if (error && typeof error.message === 'string' && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return defaultMessage;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = [];
  for (const block of content) {
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

export function extractPlannerOutputFromEvent(event) {
  if (!isObject(event)) return undefined;
  const containers = [event, event.data, event.payload, event.message];
  const directKeys = ['plannerOutput', 'planner_output', 'toolCalls', 'tool_calls'];
  for (const container of containers) {
    if (!isObject(container)) continue;
    for (const key of directKeys) {
      if (Object.prototype.hasOwnProperty.call(container, key)) return container[key];
    }
  }
  for (const container of containers) {
    if (!isObject(container)) continue;
    const message = isObject(container.message) ? container.message : null;
    const role = typeof container.role === 'string' ? container.role : (message && typeof message.role === 'string' ? message.role : null);
    if (!role || !/assist/i.test(role)) continue;
    const content = Object.prototype.hasOwnProperty.call(container, 'content') ? container.content : (message ? message.content : undefined);
    const text = extractText(content);
    if (typeof text === 'string') return text;
  }
  return undefined;
}

function extractEventType(event) {
  if (!isObject(event)) return '';
  const containers = [event, event.data, event.payload, event.event];
  for (const container of containers) {
    if (!isObject(container)) continue;
    let typeValue = container.type;
    if (typeof typeValue !== 'string' || !typeValue) typeValue = container.kind;
    if (typeof typeValue !== 'string' || !typeValue) typeValue = container.eventType;
    if (typeof typeValue === 'string' && typeValue) return typeValue;
  }
  return '';
}

function hasSystemMessageInSnapshot(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasSystemMessageInSnapshot(item, seen)) return true;
    }
    return false;
  }
  if (value.type === 'system/message' || value.kind === 'system/message' || value.eventType === 'system/message') return true;
  if (typeof value.type === 'string' && /system.*message/i.test(value.type)) return true;
  if (typeof value.kind === 'string' && /system.*message/i.test(value.kind)) return true;
  if (typeof value.eventType === 'string' && /system.*message/i.test(value.eventType)) return true;
  if (value.role === 'system') return true;
  for (const key of Object.keys(value)) {
    if (hasSystemMessageInSnapshot(value[key], seen)) return true;
  }
  return false;
}

function eventHasTypeMarker(event, pattern, seen = new Set()) {
  if (!event || typeof event !== 'object') return false;
  if (seen.has(event)) return false;
  seen.add(event);
  if (Array.isArray(event)) {
    for (const item of event) {
      if (eventHasTypeMarker(item, pattern, seen)) return true;
    }
    return false;
  }
  for (const key of ['type', 'kind', 'eventType']) {
    const marker = event[key];
    if (typeof marker === 'string' && pattern.test(marker)) return true;
  }
  for (const key of ['event', 'data', 'payload', 'message']) {
    const nested = event[key];
    if (nested && typeof nested === 'object' && eventHasTypeMarker(nested, pattern, seen)) return true;
  }
  return false;
}

function normalizeArguments(raw) {
  let value = raw;
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { ok: true, value: {} };
    try { value = JSON.parse(text); } catch (error) { return { ok: false, error: 'arguments is not valid JSON' }; }
  }
  if (!isObject(value)) return { ok: false, error: 'arguments must be a JSON object' };
  return { ok: true, value };
}

function normalizePlannerCall(raw) {
  if (!isObject(raw)) return { ok: false, error: 'tool call must be an object' };
  let nameValue = raw.name;
  if (typeof nameValue !== 'string') nameValue = raw.tool;
  if (typeof nameValue !== 'string') nameValue = raw.toolName;
  if (typeof nameValue !== 'string') nameValue = raw.tool_name;
  const toolName = typeof nameValue === 'string' ? nameValue.trim() : '';
  if (!toolName) return { ok: false, error: 'tool call name is required' };
  let argumentsRaw = {};
  if (Object.prototype.hasOwnProperty.call(raw, 'arguments')) argumentsRaw = raw.arguments;
  else if (Object.prototype.hasOwnProperty.call(raw, 'parameters')) argumentsRaw = raw.parameters;
  const args = normalizeArguments(argumentsRaw);
  if (!args.ok) return { ok: false, error: args.error };
  const call = { name: toolName, arguments: args.value };
  if (typeof raw.id === 'string' && raw.id) call.id = raw.id;
  return { ok: true, call };
}

export function parsePlannerOutput(plannerOutput) {
  let value = plannerOutput;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { ok: false, error: 'planner output is empty' };
    try { value = JSON.parse(text); } catch (error) { return { ok: false, error: 'planner output is not valid JSON' }; }
  }
  let rawCalls = null;
  if (Array.isArray(value)) rawCalls = value;
  else if (isObject(value)) {
    if (Array.isArray(value.calls)) rawCalls = value.calls;
    else if (Array.isArray(value.toolCalls)) rawCalls = value.toolCalls;
    else if (Array.isArray(value.tool_calls)) rawCalls = value.tool_calls;
    else if (value.type === 'tool-call' || typeof value.name === 'string' || typeof value.tool === 'string' || typeof value.toolName === 'string' || typeof value.tool_name === 'string') rawCalls = [value];
  }
  if (!rawCalls) return { ok: false, error: 'planner output contains no structured tool calls' };
  const calls = [];
  for (let index = 0; index < rawCalls.length; index += 1) {
    const normalized = normalizePlannerCall(rawCalls[index]);
    if (!normalized.ok) return { ok: false, error: `tool call[${index}]: ${normalized.error}` };
    calls.push(normalized.call);
  }
  return { ok: true, calls };
}

export function prepareToolRun(calls, makeId) {
  if (!Array.isArray(calls)) return { ok: false, error: 'calls must be an array' };
  if (typeof makeId !== 'function') return { ok: false, error: 'makeId must be a function' };
  const used = new Set();
  const runCalls = [];
  try {
    for (let index = 0; index < calls.length; index += 1) {
      const call = calls[index];
      if (!isObject(call) || typeof call.name !== 'string' || !call.name.trim()) return { ok: false, error: `call[${index}] requires name` };
      if (!isObject(call.arguments)) return { ok: false, error: `call[${index}] arguments must be an object` };
      let id = typeof call.id === 'string' && call.id ? call.id : null;
      if (id && used.has(id)) id = null;
      if (!id) {
        let attempts = 0;
        do {
          id = makeId();
          attempts += 1;
          if (attempts > 64) return { ok: false, error: 'cannot allocate a unique call id' };
        } while (typeof id !== 'string' || !id || used.has(id));
      }
      used.add(id);
      runCalls.push({ id, name: call.name.trim(), arguments: call.arguments });
    }
    const runId = makeId();
    if (typeof runId !== 'string' || !runId) return { ok: false, error: 'makeId must return a non-empty string' };
    return { ok: true, run: { id: runId, calls: runCalls, nextIndex: 0, status: 'ready', error: null } };
  } catch (error) {
    return { ok: false, error: errorMessage(error, 'cannot prepare tool sequence') };
  }
}

export function extractToolResult(batch, callId) {
  if (!batch || !Array.isArray(batch.results)) return { ok: false, error: 'tool batch missing results' };
  const hit = batch.results.find((item) => item && item.callId === callId);
  if (!hit) return { ok: false, error: `tool result missing for ${callId}` };
  const result = hit.result;
  if (!result || typeof result !== 'object') return { ok: false, error: 'tool result item missing' };
  if (result.isError === true) return { ok: false, error: errorMessage(result.error, 'tool execution failed') };
  return { ok: true, value: result.value };
}

export async function executeToolRun({ run, isEnabled, executeTool, writeOutput } = {}) {
  if (!isObject(run) || !Array.isArray(run.calls)) return { ok: false, status: 'error', error: 'run with calls is required', dispatched: 0, written: 0, outputs: [], run: null };
  if (typeof isEnabled !== 'function') return { ok: false, status: 'error', error: 'isEnabled must be a function', dispatched: 0, written: 0, outputs: [], run: null };
  if (typeof executeTool !== 'function' || typeof writeOutput !== 'function') return { ok: false, status: 'error', error: 'executeTool and writeOutput are required', dispatched: 0, written: 0, outputs: [], run: null };
  if (!Number.isInteger(run.nextIndex) || run.nextIndex < 0 || run.nextIndex > run.calls.length) return { ok: false, status: 'error', error: 'run.nextIndex is invalid', dispatched: 0, written: 0, outputs: [], run: null };
  const active = { id: typeof run.id === 'string' ? run.id : '', calls: run.calls, nextIndex: run.nextIndex, status: 'running', error: null };
  let dispatched = 0;
  let written = 0;
  const outputs = [];
  const finish = (ok, status, error = null) => {
    active.status = status;
    active.error = error;
    return { ok, status, run: active, error, dispatched, written, outputs };
  };
  if (active.nextIndex >= active.calls.length) return finish(true, 'completed', null);
  if (isEnabled() !== true) return finish(true, 'disabled', null);
  while (active.nextIndex < active.calls.length) {
    if (isEnabled() !== true) return finish(true, 'stopped', null);
    const call = active.calls[active.nextIndex];
    if (!isObject(call) || typeof call.id !== 'string' || !call.id || typeof call.name !== 'string' || !call.name || !isObject(call.arguments)) {
      return finish(false, 'error', `invalid prepared call at index ${active.nextIndex}`);
    }
    const batchCall = { type: 'tool-call', id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) };
    let batch;
    try {
      batch = await executeTool([batchCall]);
    } catch (error) {
      return finish(false, 'error', errorMessage(error, 'tool execution failed'));
    }
    dispatched += 1;
    if (isEnabled() !== true) return finish(true, 'stopped', null);
    const extracted = extractToolResult(batch, call.id);
    if (!extracted.ok) return finish(false, 'error', extracted.error);
    try {
      await writeOutput({ runId: active.id, call, output: extracted.value });
    } catch (error) {
      return finish(false, 'error', errorMessage(error, 'tool output writeback failed'));
    }
    written += 1;
    outputs.push({ callId: call.id, name: call.name, output: extracted.value });
    active.nextIndex += 1;
  }
  return finish(true, 'completed', null);
}

export function makeContextFeedback({ runId, call, output }) {
  return {
    kind: OUTPUT_KIND,
    plugin: name,
    runId,
    callId: call.id,
    tool: call.name,
    output
  };
}

export async function apply(ctx, config = {}) {
  const { appendPluginRecord } = await ctx.loader.import('@deepseek-ai/dsh-session');
  const defaultOn = typeof config?.enabled === 'boolean' ? config.enabled : DEFAULT_ON;
  const toolMap = {};
  if (isObject(config?.toolMap)) {
    for (const key of Object.keys(config.toolMap)) {
      const value = config.toolMap[key];
      if (typeof key === 'string' && key && typeof value === 'string' && value) toolMap[key] = value;
    }
  }
  const states = new Map();

  const resolveSessionId = (input = {}) => {
    const session = input.session ?? input.agent?.session ?? null;
    const sessionId = typeof input.sessionId === 'string' && input.sessionId
      ? input.sessionId
      : (session && typeof session.id === 'string' ? session.id : null);
    if (!sessionId) return { ok: false, error: 'sessionId is required' };
    if (session && typeof session.id === 'string' && session.id !== sessionId) return { ok: false, error: 'sessionId does not match session.id' };
    return { ok: true, sessionId };
  };

  const resolveSession = (input = {}) => {
    const resolvedId = resolveSessionId(input);
    if (!resolvedId.ok) return resolvedId;
    const session = input.session ?? input.agent?.session ?? null;
    if (!session || typeof session !== 'object' || typeof session.append !== 'function') return { ok: false, error: 'session with append is required' };
    return { ok: true, session, sessionId: resolvedId.sessionId };
  };

  const getOrCreate = (sessionId) => {
    let state = states.get(sessionId);
    if (!state) {
      state = { on: defaultOn, activeRun: null, seenSystemHead: false, pendingFeedback: [] };
      states.set(sessionId, state);
    }
    return state;
  };

  const executeHostTools = (batchCalls, context = {}) => {
    const mapped = batchCalls.map((item) => {
      const targetName = Object.prototype.hasOwnProperty.call(toolMap, item.name) ? toolMap[item.name] : item.name;
      return targetName === item.name ? item : { ...item, name: targetName };
    });
    const request = { calls: mapped, signal: context.signal ?? new AbortController().signal };
    if (context.agent) request.agent = context.agent;
    return ctx.tools.execute(request);
  };

  const injectContext = async (agent, message) => {
    if (!agent || typeof agent.inject !== 'function') return false;
    const candidates = [message, { ...message, type: 'user/message' }];
    for (const candidate of candidates) {
      try {
        const result = await agent.inject(candidate);
        if (result !== false) return true;
      } catch (error) {
        continue;
      }
    }
    return false;
  };

  const appendFeedback = async (session, state, feedback, agent) => {
    const text = JSON.stringify(feedback);
    const message = {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }]
    };
    await appendPluginRecord(session, `plugin:${name}/context`, feedback);
    if (await injectContext(agent, message)) return;
    if (state.seenSystemHead === true) {
      await session.append('user/message', message, { surfaceOp: 'append' });
    } else {
      state.pendingFeedback.push(message);
    }
  };

  const flushPendingFeedback = async (state, session) => {
    if (!state || state.pendingFeedback.length === 0) return;
    if (!session || typeof session.append !== 'function') return;
    const pending = state.pendingFeedback.splice(0, state.pendingFeedback.length);
    for (let index = 0; index < pending.length; index += 1) {
      const message = pending[index];
      try {
        await session.append('user/message', message, { surfaceOp: 'append' });
      } catch (error) {
        const leftovers = pending.slice(index);
        for (let back = leftovers.length - 1; back >= 0; back -= 1) {
          state.pendingFeedback.unshift(leftovers[back]);
        }
        return;
      }
    }
  };

  const refreshSystemHead = async (state, sessionId) => {
    if (state.seenSystemHead === true) return;
    try {
      const snapshot = await ctx.sessionQuery.readSession(sessionId);
      if (hasSystemMessageInSnapshot(snapshot)) state.seenSystemHead = true;
    } catch (error) {
      return;
    }
  };

  const handlePlannerOutput = async (input = {}) => {
    const binding = resolveSession(input);
    if (!binding.ok) return { ok: false, status: 'error', error: binding.error, dispatched: 0, written: 0, outputs: [] };
    const { session, sessionId } = binding;
    const state = getOrCreate(sessionId);
    if (state.activeRun) return { ok: false, status: 'busy', error: 'another tool sequence is active for this session', sessionId, dispatched: 0, written: 0, outputs: [] };
    if (state.on !== true) return { ok: true, status: 'disabled', sessionId, dispatched: 0, written: 0, outputs: [] };
    const parsed = parsePlannerOutput(input.plannerOutput);
    if (!parsed.ok) return { ok: false, status: 'error', error: parsed.error, sessionId, dispatched: 0, written: 0, outputs: [] };
    if (parsed.calls.length === 0) return { ok: true, status: 'no-calls', sessionId, dispatched: 0, written: 0, outputs: [] };
    const prepared = prepareToolRun(parsed.calls, () => globalThis.crypto.randomUUID());
    if (!prepared.ok) return { ok: false, status: 'error', error: prepared.error, sessionId, dispatched: 0, written: 0, outputs: [] };
    await refreshSystemHead(state, sessionId);
    state.activeRun = { id: prepared.run.id, calls: prepared.run.calls, nextIndex: 0, status: 'running', error: null };
    let result;
    try {
      result = await executeToolRun({
        run: prepared.run,
        isEnabled: () => state.on === true,
        executeTool: (batchCalls) => executeHostTools(batchCalls, { agent: input.agent, signal: input.signal }),
        writeOutput: async ({ runId, call, output }) => {
          await appendFeedback(session, state, makeContextFeedback({ runId, call, output }), input.agent);
        }
      });
    } catch (error) {
      state.activeRun = null;
      return { ok: false, status: 'error', error: errorMessage(error, 'orchestration failed'), sessionId, dispatched: 0, written: 0, outputs: [] };
    }
    state.activeRun = null;
    return { ...result, sessionId };
  };

  const setEnabled = (input = {}) => {
    const binding = resolveSessionId(input);
    if (!binding.ok) return { ok: false, error: binding.error };
    if (typeof input.enabled !== 'boolean') return { ok: false, error: 'enabled must be a boolean' };
    const state = getOrCreate(binding.sessionId);
    state.on = input.enabled;
    return { ok: true, sessionId: binding.sessionId, enabeld: state.on, active: state.activeRun !== null };
  };

  const readState = (input = {}) => {
    const binding = resolveSessionId(input);
    if (!binding.ok) return { ok: false, error: binding.error };
    const state = states.get(binding.sessionId);
    return {
      ok: true,
      sessionId: binding.sessionId,
      exists: state !== undefined,
      enabeld: state ? state.on : defaultOn,
      activeRun: state?.activeRun ? { id: state.activeRun.id, nextIndex: state.activeRun.nextIndex, total: state.activeRun.calls.length, status: state.activeRun.status } : null
    };
  };

  const clearSession = (input = {}) => {
    const binding = resolveSessionId(input);
    if (!binding.ok) return { ok: false, error: binding.error };
    return { ok: true, sessionId: binding.sessionId, removed: states.delete(binding.sessionId) };
  };

  ctx.effect(() => () => {
    states.clear();
  });

  ctx.provide(SERVICE_NAME, {
    handlePlannerOutput,
    setEnabled,
    getState: readState,
    clearSession
  });

  ctx.on('session/event', async (session, event) => {
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    const eventType = extractEventType(event);
    if (sessionId) {
      const state = states.get(sessionId);
      if (state) {
        const systemSignal = eventHasTypeMarker(event, /system.*message/i) || (typeof eventType === 'string' && /system.*message/i.test(eventType));
        const userSignal = eventHasTypeMarker(event, /user.*message/i) || (typeof eventType === 'string' && /user.*message/i.test(eventType));
        if (systemSignal || userSignal) state.seenSystemHead = true;
        if (state.seenSystemHead === true && state.pendingFeedback.length > 0) {
          await flushPendingFeedback(state, session);
        } else if (state.pendingFeedback.length > 0) {
          await refreshSystemHead(state, sessionId);
          if (state.seenSystemHead === true) await flushPendingFeedback(state, session);
        }
      }
    }
    const candidate = extractPlannerOutputFromEvent(event);
    if (candidate === undefined) return;
    try {
      await handlePlannerOutput({
        session,
        sessionId: sessionId || undefined,
        plannerOutput: candidate,
        agent: event && event.agent
      });
    } catch (error) {
      return;
    }
  }, { global: true });
}
