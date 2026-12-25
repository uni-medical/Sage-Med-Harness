// LOCKED: false
export const name = 'failure-rerun-recovery';
export const inject = ['tools', 'sessionQuery'];

const COMMAND_TAG = '[failure-rerun-recovery]';
const COMMAND_PREFIX = 'failure-rerun-recovery:';
const QUOTE = String.fromCharCode(34);
const BACKSLASH = String.fromCharCode(92);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(obj, key) {
  return isRecord(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function eventType(event) {
  if (!isRecord(event)) return '';
  if (typeof event.type === 'string') return event.type;
  if (isRecord(event.data) && typeof event.data.type === 'string') return event.data.type;
  return '';
}

function normalizeArguments(value) {
  if (isRecord(value)) return { found: true, value: { ...value } };
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return { found: false, value: null };
    try {
      const dataValue = JSON.parse(text);
      if (isRecord(dataValue)) return { found: true, value: dataValue };
    } catch (err) {
      return { found: false, value: null };
    }
  }
  return { found: false, value: null };
}

function hasErrorFlag(value) {
  if (!isRecord(value)) return false;
  if (value.isError === true || value.ok === false || value.success === false) return true;
  if (value.status === 'error' || value.status === 'failed' || value.state === 'error') return true;
  if (own(value, 'error') && value.error !== null && value.error !== undefined && value.error !== false && value.error !== '') return true;
  return false;
}

export function isToolFailureEvent(event) {
  const type = eventType(event);
  if (type === 'tool/error' || type === 'tool/failed') return true;
  if (type !== 'tool/result' && type !== 'tool/end' && type !== 'tool/complete') return false;
  const candidates = [event, event.result, event.data, isRecord(event.data) ? event.data.result : null];
  for (const item of candidates) {
    if (hasErrorFlag(item)) return true;
  }
  return false;
}

function extractErrorInfo(event) {
  const candidates = [event, event.result, event.data, isRecord(event.data) ? event.data.result : null];
  for (const item of candidates) {
    if (isRecord(item) && own(item, 'error') && item.error !== null && item.error !== undefined && item.error !== false && item.error !== '') {
      const error = item.error;
      if (typeof error === 'string') return { message: error };
      if (isRecord(error)) return error;
      return { message: String(error) };
    }
  }
  return null;
}

function readFields(target, allowId, out) {
  if (!isRecord(target)) return;
  let id = null;
  if (own(target, 'callId')) id = target.callId;
  if ((id === null || id === undefined) && own(target, 'toolCallId')) id = target.toolCallId;
  if ((id === null || id === undefined) && allowId && own(target, 'id')) id = target.id;
  if (out.callId === null && id !== null && id !== undefined) out.callId = String(id);
  let nameValue = null;
  if (own(target, 'toolName')) nameValue = target.toolName;
  if ((typeof nameValue !== 'string' || !nameValue.trim()) && own(target, 'name')) nameValue = target.name;
  if ((typeof nameValue !== 'string' || !nameValue.trim()) && typeof target.tool === 'string') nameValue = target.tool;
  if ((typeof nameValue !== 'string' || !nameValue.trim()) && isRecord(target.tool) && typeof target.tool.name === 'string') nameValue = target.tool.name;
  if (out.toolName === null && typeof nameValue === 'string' && nameValue.trim()) out.toolName = nameValue.trim();
  if (!out.argsFound) {
    for (const key of ['arguments', 'args', 'input', 'parameters']) {
      if (own(target, key)) {
        const normalized = normalizeArguments(target[key]);
        if (normalized.found) {
          out.arguments = normalized.value;
          out.argsFound = true;
          break;
        }
      }
    }
  }
}

function extractCallInfo(event) {
  const out = { callId: null, toolName: null, arguments: null, argsFound: false };
  if (!isRecord(event)) return out;
  readFields(event, false, out);
  readFields(event.data, true, out);
  readFields(event.call, true, out);
  readFields(event.toolCall, true, out);
  readFields(event.result, true, out);
  if (isRecord(event.data)) {
    readFields(event.data.call, true, out);
    readFields(event.data.toolCall, true, out);
    readFields(event.data.tool, true, out);
    readFields(event.data.result, true, out);
  }
  return out;
}

function historyEvents(history) {
  if (Array.isArray(history)) return history;
  if (isRecord(history)) {
    for (const key of ['events', 'records', 'items', 'entries', 'history', 'log']) {
      if (Array.isArray(history[key])) return history[key];
    }
  }
  return [];
}

function isToolCallEvent(event) {
  const type = eventType(event);
  if (!type.startsWith('tool/')) return false;
  return type !== 'tool/result' && type !== 'tool/end' && type !== 'tool/error' && type !== 'tool/failed' && type !== 'tool/complete';
}

function callInfoFromItem(item) {
  const out = { callId: null, toolName: null, arguments: null, argsFound: false };
  readFields(item, true, out);
  if (isRecord(item)) readFields(item.data, true, out);
  return out;
}

function findCallInHistory(history, callId) {
  const events = historyEvents(history);
  let fallback = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isRecord(event) || isToolFailureEvent(event)) continue;
    const items = [];
    if (Array.isArray(event.calls)) { for (const item of event.calls) items.push(item); }
    if (isRecord(event.data) && Array.isArray(event.data.calls)) { for (const item of event.data.calls) items.push(item); }
    for (const item of items) {
      const info = callInfoFromItem(item);
      if (callId !== null) {
        if (info.callId === callId) return info;
      } else if (fallback === null && info.toolName !== null) {
        fallback = info;
      }
    }
    if (isToolCallEvent(event)) {
      const info = extractCallInfo(event);
      if (callId !== null) {
        if (info.callId === callId) return info;
      } else if (fallback === null && info.toolName !== null) {
        fallback = info;
      }
    } else if (callId !== null) {
      const info = extractCallInfo(event);
      if (info.callId === callId && info.toolName !== null) return info;
    }
  }
  if (callId !== null) return null;
  return fallback;
}

export function extractFailedExecution(event, history) {
  if (!isToolFailureEvent(event)) return null;
  const ownInfo = extractCallInfo(event);
  let callId = ownInfo.callId;
  let toolName = ownInfo.toolName;
  let args = ownInfo.argsFound ? ownInfo.arguments : null;
  if ((callId === null || toolName === null || args === null) && history !== undefined && history !== null) {
    const found = findCallInHistory(history, callId);
    if (found) {
      if (callId === null) callId = found.callId;
      if (toolName === null) toolName = found.toolName;
      if (args === null && found.argsFound) args = found.arguments;
    }
  }
  return { callId: callId ?? null, toolName: toolName ?? null, arguments: args, error: extractErrorInfo(event) };
}

export function isUserMessageEvent(event) {
  const type = eventType(event);
  return type === 'user/message' || type === 'user/input' || type === 'user/message/append' || type === 'message/user';
}

function textFromValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      if (typeof item === 'string') parts.push(item);
      else if (isRecord(item)) {
        if (typeof item.text === 'string') parts.push(item.text);
        else if (typeof item.content === 'string') parts.push(item.content);
      }
    }
    if (parts.length === 0) return null;
    return parts.join(' ');
  }
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text;
    if (own(value, 'content')) {
      const part = textFromValue(value.content);
      if (part !== null) return part;
    }
    if (own(value, 'message')) {
      const part = textFromValue(value.message);
      if (part !== null) return part;
    }
  }
  return null;
}

export function extractUserText(event) {
  if (!isRecord(event)) return null;
  const candidates = [event.text, event.content, event.message, event.data, isRecord(event.data) ? event.data.text : null, isRecord(event.data) ? event.data.content : null, isRecord(event.data) ? event.data.message : null];
  for (const candidate of candidates) {
    const text = textFromValue(candidate);
    if (text !== null) return text;
  }
  return null;
}

function extractMarkedJson(text) {
  let start = text.indexOf(COMMAND_TAG);
  let markerLength = COMMAND_TAG.length;
  const prefixStart = text.indexOf(COMMAND_PREFIX);
  if (start < 0 || (prefixStart >= 0 && prefixStart < start)) {
    start = prefixStart;
    markerLength = COMMAND_PREFIX.length;
  }
  if (start < 0) return { marked: false, json: null };
  const brace = text.indexOf('{', start + markerLength);
  if (brace < 0) return { marked: true, json: null };
  let depth = 0;
  let inString = false;
  let skip = false;
  for (let index = brace; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (skip) {
        skip = false;
      } else if (ch === BACKSLASH) {
        skip = true;
      } else if (ch === QUOTE) {
        inString = false;
      }
    } else {
      if (ch === QUOTE) inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return { marked: true, json: text.slice(brace, index + 1) };
      }
    }
  }
  return { marked: true, json: null };
}

function normalizeModifiedPlan(raw) {
  if (!isRecord(raw)) return { error: 'modified-plan-must-be-object' };
  let toolName = null;
  if (own(raw, 'toolName') || own(raw, 'name')) {
    const nameValue = own(raw, 'toolName') ? raw.toolName : raw.name;
    if (typeof nameValue !== 'string' || !nameValue.trim()) return { error: 'modified-plan-tool-name-invalid' };
    toolName = nameValue.trim();
  }
  let argumentsValue = null;
  if (own(raw, 'arguments') || own(raw, 'args')) {
    const candidate = own(raw, 'arguments') ? raw.arguments : raw.args;
    if (!isRecord(candidate)) return { error: 'modified-plan-arguments-must-be-object' };
    argumentsValue = { ...candidate };
  }
  if (toolName === null && argumentsValue === null) return { error: 'modified-plan-empty' };
  return { value: { toolName, arguments: argumentsValue } };
}

export function parseRecoveryCommand(input) {
  let payload = null;
  let marked = false;
  if (typeof input === 'string') {
    const found = extractMarkedJson(input);
    marked = found.marked;
    if (!marked) return null;
    if (!found.json) return { error: 'invalid-command-json' };
    try {
      payload = JSON.parse(found.json);
    } catch (err) {
      return { error: 'invalid-command-json' };
    }
  } else if (isRecord(input)) {
    if (own(input, 'action') || own(input, 'request') || own(input, 'modifiedPlan') || own(input, 'modified_plan')) {
      payload = input;
      marked = true;
    } else {
      const text = extractUserText(input);
      if (typeof text !== 'string') return null;
      const found = extractMarkedJson(text);
      marked = found.marked;
      if (!marked) return null;
      if (!found.json) return { error: 'invalid-command-json' };
      try {
        payload = JSON.parse(found.json);
      } catch (err) {
        return { error: 'invalid-command-json' };
      }
    }
  } else return null;
  if (!marked) return null;
  if (!isRecord(payload)) return { error: 'command-must-be-object' };
  let actionRaw = null;
  if (own(payload, 'action')) actionRaw = payload.action;
  else if (own(payload, 'request')) actionRaw = payload.request;
  let planRaw = null;
  let hasPlan = false;
  if (own(payload, 'modifiedPlan')) {
    planRaw = payload.modifiedPlan;
    hasPlan = true;
  } else if (own(payload, 'modified_plan')) {
    planRaw = payload.modified_plan;
    hasPlan = true;
  }
  if (hasPlan && (planRaw === null || planRaw === undefined)) hasPlan = false;
  const action = typeof actionRaw === 'string' ? actionRaw.trim().toLowerCase() : '';
  if (!hasPlan) {
    if (action === 'rerun' || action === 'rerun-original' || action === 'request-rerun') return { action: 'rerun', modifiedPlan: null };
    if (!action) return { error: 'missing-action' };
    return { error: 'unsupported-action' };
  }
  if (action && action !== 'rerun' && action !== 'modify' && action !== 'modified' && action !== 'rerun-modified' && action !== 'modify-approach') return { error: 'unsupported-action' };
  const normalized = normalizeModifiedPlan(planRaw);
  if (normalized.error) return { error: normalized.error };
  return { action: 'rerun', modifiedPlan: normalized.value };
}

function resultHasError(result) {
  if (!isRecord(result)) return false;
  if (result.isError === true) return true;
  if (result.error !== null && result.error !== undefined && result.error !== false && result.error !== '') return true;
  return false;
}

function extractResultError(result) {
  if (!isRecord(result)) return null;
  const error = result.error ?? (isRecord(result.value) ? result.value.error : undefined);
  if (error === null || error === undefined) return null;
  if (typeof error === 'string') return { message: error };
  if (isRecord(error)) return error;
  return { message: String(error) };
}

export function createRecoveryMachine(options = {}) {
  const executePlan = options.executePlan;
  if (typeof executePlan !== 'function') throw new Error('executePlan is required');
  const nextId = typeof options.newId === 'function' ? options.newId : () => globalThis.crypto.randomUUID();
  const states = new Map();
  function ensureState(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = { sessionId, failed: null, reruns: [] };
      states.set(sessionId, state);
    }
    return state;
  }
  function copyFailed(failed) {
    if (!failed) return null;
    return { callId: failed.callId ?? null, toolName: failed.toolName ?? null, arguments: isRecord(failed.arguments) ? { ...failed.arguments } : null, error: failed.error ?? null };
  }
  function copyExecution(item) {
    return {
      rerunId: item.rerunId,
      originalCallId: item.originalCallId,
      plan: { toolName: item.plan.toolName, arguments: { ...item.plan.arguments } },
      modified: item.modified,
      requestKind: item.requestKind,
      result: item.result,
      error: item.error
    };
  }
  function recordFailure(sessionId, failed) {
    if (typeof sessionId !== 'string' || !sessionId || !isRecord(failed)) return null;
    const state = ensureState(sessionId);
    state.failed = {
      callId: failed.callId ?? null,
      toolName: typeof failed.toolName === 'string' && failed.toolName ? failed.toolName : null,
      arguments: isRecord(failed.arguments) ? { ...failed.arguments } : null,
      error: failed.error ?? null
    };
    return copyFailed(state.failed);
  }
  function clearSession(sessionId) {
    states.delete(sessionId);
  }
  function clearAll() {
    states.clear();
  }
  async function submitUserInput(sessionId, input) {
    if (typeof sessionId !== 'string' || !sessionId) return { allowed: false, reason: 'invalid-session' };
    const command = parseRecoveryCommand(input);
    if (!command) return { allowed: false, reason: 'not-a-rerun-request' };
    if (command.error) return { allowed: false, reason: command.error };
    const state = states.get(sessionId);
    const failed = state ? state.failed : null;
    if (!failed) return { allowed: false, reason: 'no-failed-execution' };
    let plan = null;
    let modified = false;
    if (command.modifiedPlan) {
      modified = true;
      const toolName = command.modifiedPlan.toolName ?? failed.toolName;
      if (typeof toolName !== 'string' || !toolName) return { allowed: false, reason: 'failed-tool-unknown' };
      let args = null;
      if (command.modifiedPlan.arguments !== null) {
        args = { ...(isRecord(failed.arguments) ? failed.arguments : {}), ...command.modifiedPlan.arguments };
      } else {
        if (!isRecord(failed.arguments)) return { allowed: false, reason: 'original-plan-arguments-unavailable' };
        args = { ...failed.arguments };
      }
      plan = { toolName, arguments: args };
    } else {
      if (typeof failed.toolName !== 'string' || !failed.toolName) return { allowed: false, reason: 'failed-tool-unknown' };
      if (!isRecord(failed.arguments)) return { allowed: false, reason: 'original-plan-arguments-unavailable' };
      plan = { toolName: failed.toolName, arguments: { ...failed.arguments } };
    }
    state.failed = null;
    const rerunId = String(nextId());
    const execution = {
      rerunId,
      originalCallId: failed.callId ?? null,
      plan: { toolName: plan.toolName, arguments: { ...plan.arguments } },
      modified,
      requestKind: modified ? 'modified-plan' : 'rerun-request',
      result: null,
      error: null
    };
    state.reruns.push(execution);
    let result = null;
    let error = null;
    try {
      result = await executePlan(plan, { rerunId, originalCallId: failed.callId ?? null, modified, sessionId });
    } catch (err) {
      error = { message: err && typeof err.message === 'string' ? err.message : String(err) };
    }
    execution.result = result === undefined ? null : result;
    execution.error = error;
    if (error || resultHasError(result)) {
      state.failed = {
        callId: rerunId,
        toolName: plan.toolName,
        arguments: { ...plan.arguments },
        error: error ?? extractResultError(result)
      };
    }
    return { allowed: true, plan: { toolName: plan.toolName, arguments: { ...plan.arguments } }, modified, execution: copyExecution(execution) };
  }
  async function submitEvent(sessionId, event, history) {
    if (typeof sessionId !== 'string' || !sessionId || !isRecord(event)) return { kind: 'ignored' };
    const type = eventType(event);
    if (type === 'session/end' || type === 'session/closed') {
      clearSession(sessionId);
      return { kind: 'session-cleared' };
    }
    if (isToolFailureEvent(event)) {
      const failed = extractFailedExecution(event, history);
      if (!failed) return { kind: 'ignored' };
      const recorded = recordFailure(sessionId, failed);
      return { kind: 'failure-recorded', failed: recorded };
    }
    if (isUserMessageEvent(event)) {
      const text = extractUserText(event);
      if (text === null) return { kind: 'ignored' };
      const result = await submitUserInput(sessionId, text);
      return { kind: 'user-input', ...result };
    }
    return { kind: 'ignored' };
  }
  function getState(sessionId) {
    const state = states.get(sessionId);
    if (!state) return { sessionId, failed: null, reruns: [] };
    return { sessionId, failed: copyFailed(state.failed), reruns: state.reruns.map(copyExecution) };
  }
  return { submitEvent, submitUserInput, recordFailure, getState, clearSession, clearAll };
}

export function apply(ctx, config = {}) {
  const machine = createRecoveryMachine({
    newId: () => globalThis.crypto.randomUUID(),
    executePlan: async (plan, meta) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: meta.rerunId, name: plan.toolName, arguments: JSON.stringify(plan.arguments ?? {}) }],
        signal: new AbortController().signal
      });
      const rows = isRecord(batch) && Array.isArray(batch.results) ? batch.results : [];
      let hit = null;
      for (const row of rows) {
        if (isRecord(row) && row.callId === meta.rerunId) {
          hit = row;
          break;
        }
      }
      if (!hit && rows.length > 0) hit = rows[0];
      if (!isRecord(hit) || hit.result === undefined) throw new Error('tool batch returned no result');
      return hit.result;
    }
  });
  async function readHistory(sessionId) {
    if (!ctx.sessionQuery || typeof ctx.sessionQuery.readSession !== 'function') return [];
    try {
      return await ctx.sessionQuery.readSession(sessionId);
    } catch (err) {
      return [];
    }
  }
  async function handleEvent(sessionId, event, history) {
    if (typeof sessionId !== 'string' || !sessionId || !isRecord(event)) return { kind: 'ignored' };
    let sourceHistory = history;
    if (isToolFailureEvent(event) && sourceHistory === undefined) {
      const checkResult = extractFailedExecution(event);
      if (!checkResult || checkResult.toolName === null || checkResult.arguments === null) sourceHistory = await readHistory(sessionId);
    }
    return machine.submitEvent(sessionId, event, sourceHistory);
  }
  const service = {
    handleEvent,
    getState: (sessionId) => machine.getState(sessionId),
    clearSession: (sessionId) => { machine.clearSession(sessionId); }
  };
  ctx.provide('failureRerunRecovery', service);
  ctx.on('session/event', (session, event) => {
    let sessionId = null;
    if (typeof session === 'string') sessionId = session;
    else if (isRecord(session) && typeof session.id === 'string') sessionId = session.id;
    else if (isRecord(event) && typeof event.sessionId === 'string') sessionId = event.sessionId;
    if (!sessionId) return;
    handleEvent(sessionId, event).catch(() => {});
  }, { global: true });
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => { machine.clearAll(); });
  }
}