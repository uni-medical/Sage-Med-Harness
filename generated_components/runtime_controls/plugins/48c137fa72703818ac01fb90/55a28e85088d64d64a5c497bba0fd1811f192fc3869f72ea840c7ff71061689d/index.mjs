// LOCKED: false
export const name = 'med-subagent-fill-missing-items';
export const inject = ['agents', 'tools', 'sessionQuery'];

const DEFAULT_VARIANT = 'acting';
const allowedKinds = ['test', 'medication', 'procedure'];
const ORDER_TOOL_NAME = 'medSubagentPlaceOrder';
const CHILD_COMPLETION_TIMEOUT_MS = 5000;
const CHILD_SETTLE_DELAY_MS = 20;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJsonValue(value) {
  return JSON.parse(JSON.stringify(value));
}

export function hasWorkingDiagnosis(patient) {
  if (!isPlainObject(patient)) return false;
  const value = patient.workingDiagnosis;
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (isPlainObject(value)) {
    if (typeof value.text === 'string') return value.text.trim().length > 0;
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

export function normalizeVariant(variant) {
  if (variant === undefined || variant === null) return { ok: true, value: DEFAULT_VARIANT };
  if (variant === 'acting' || variant === 'advisory') return { ok: true, value: variant };
  return { ok: false, value: null };
}

export function normalizeEnabled(enabled) {
  if (enabled === undefined || enabled === null) return { ok: true, value: true };
  if (enabled === true || enabled === false) return { ok: true, value: enabled };
  return { ok: false, value: null };
}

export function evaluateTreatmentCompletion(input = {}) {
  const data = isPlainObject(input) ? input : {};
  const variantResult = normalizeVariant(data.variant);
  if (!variantResult.ok) return { shouldRun: false, variant: null, reason: 'invalid_variant' };
  const enabledResult = normalizeEnabled(data.enabled);
  if (!enabledResult.ok) return { shouldRun: false, variant: variantResult.value, reason: 'invalid_enabled_setting' };
  if (enabledResult.value === false) return { shouldRun: false, variant: variantResult.value, reason: 'subagent_disabled' };
  if (typeof data.manualPrompt !== 'string' || data.manualPrompt.trim().length === 0) {
    return { shouldRun: false, variant: variantResult.value, reason: 'missing_fixed_manual_M0' };
  }
  if (!hasWorkingDiagnosis(data.patient)) {
    return { shouldRun: false, variant: variantResult.value, reason: 'no_working_diagnosis' };
  }
  return { shouldRun: true, variant: variantResult.value, reason: 'ready' };
}

export function buildSubagentPrompt(input = {}) {
  const data = isPlainObject(input) ? input : {};
  const variantResult = normalizeVariant(data.variant);
  if (!variantResult.ok) return null;
  if (typeof data.manualPrompt !== 'string' || data.manualPrompt.trim().length === 0) return null;
  if (!isPlainObject(data.patient)) return null;
  const snapshot = JSON.stringify(data.patient);
  const protocol = variantResult.value === 'acting'
    ? `Use the scoped tool ${ORDER_TOOL_NAME} to place identified missing tests, medications, or procedures within scope. Do not add medical knowledge beyond the fixed manual.`
    : `Do not call any tools. Return a text recommendation identifying missing tests, medications, or procedures; the Main Agent will parse and execute it. Do not add medical knowledge beyond the fixed manual.`;
  return `${data.manualPrompt}

[medSubagent treatment-completion protocol]
variant: ${variantResult.value}
patient-state-snapshot: ${snapshot}
${protocol}`;
}

export function applyActingOrder(input = {}) {
  const data = isPlainObject(input) ? input : {};
  const prior = Array.isArray(data.existingOrders) ? data.existingOrders.slice() : [];
  const reject = (reason) => ({ allowed: false, duplicate: false, reason, normalizedOrder: null, orders: prior });
  const enabledResult = normalizeEnabled(data.enabled);
  if (!enabledResult.ok) return reject('invalid_enabled_setting');
  if (enabledResult.value === false) return reject('subagent_disabled');
  if (!hasWorkingDiagnosis(data.patient)) return reject('no_working_diagnosis');
  if (!isPlainObject(data.child)) return reject('unknown_subagent');
  if (data.child.active !== true) return reject('subagent_inactive');
  if (data.child.variant === 'advisory') return reject('advisory_subagent_has_no_tool_access');
  if (data.child.variant !== 'acting') return reject('invalid_subagent_variant');
  const patientId = data.patient.patientId;
  if (typeof patientId !== 'string' || patientId.trim().length === 0) return reject('missing_patient_id');
  if (data.child.patientId !== patientId) return reject('patient_scope_mismatch');
  const order = data.order;
  if (!isPlainObject(order)) return reject('invalid_order');
  if (typeof order.kind !== 'string' || !allowedKinds.includes(order.kind)) return reject('order_kind_out_of_scope');
  if (typeof order.item !== 'string' || order.item.trim().length === 0) return reject('missing_order_item');
  const item = order.item.trim();
  const duplicate = prior.some((existing) => isPlainObject(existing) && existing.kind === order.kind && existing.item === item);
  if (duplicate) return { allowed: true, duplicate: true, reason: 'already_ordered', normalizedOrder: null, orders: prior };
  const normalizedOrder = { kind: order.kind, item, patientId, source: 'treatment-completion-subagent' };
  if (typeof order.detail === 'string' && order.detail.trim().length > 0) normalizedOrder.detail = order.detail.trim();
  if (typeof data.child.sessionId === 'string' && data.child.sessionId.length > 0) normalizedOrder.childSessionId = data.child.sessionId;
  return { allowed: true, duplicate: false, reason: 'ordered', normalizedOrder, orders: [...prior, normalizedOrder] };
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      const text = textFromContent(part);
      if (text) parts.push(text);
    }
    return parts.join(String.fromCharCode(10));
  }
  if (isPlainObject(content)) {
    if (typeof content.text === 'string') return content.text;
    if (content.content !== undefined) return textFromContent(content.content);
  }
  return '';
}

export function extractLatestAssistantText(history) {
  const candidates = [];
  const seen = new Set();
  function visit(node, depth) {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;
    const marker = [node.role, node.type, node.kind, node.author, node.sender, node.speaker]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .toLowerCase();
    if (marker.includes('assistant')) {
      const text = textFromContent(node.content ?? node.data?.content ?? node.text ?? node.message?.content ?? node.data?.message?.content ?? node.data?.text);
      if (typeof text === 'string' && text.trim().length > 0) candidates.push(text.trim());
    }
    for (const key of Object.keys(node)) {
      if (key === 'content') continue;
      visit(node[key], depth + 1);
    }
  }
  visit(history, 0);
  return candidates.length > 0 ? candidates[candidates.length - 1] : null;
}

function contentHasToolCall(content, depth = 0) {
  if (content === null || content === undefined || depth > 8) return false;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (contentHasToolCall(item, depth + 1)) return true;
    }
    return false;
  }
  if (!isPlainObject(content)) return false;
  const typeValue = typeof content.type === 'string' ? content.type.toLowerCase() : '';
  if (typeValue.includes('tool') && (typeValue.includes('call') || typeValue.includes('use') || typeValue.includes('invoke'))) {
    return true;
  }
  if (typeValue.includes('function') && (typeValue.includes('call') || typeValue.includes('invoke'))) {
    return true;
  }
  if (typeof content.toolName === 'string' || typeof content.toolCallId === 'string' || typeof content.tool_call_id === 'string') {
    return true;
  }
  if (Array.isArray(content.toolCalls) && content.toolCalls.length > 0) return true;
  if (Array.isArray(content.tool_calls) && content.tool_calls.length > 0) return true;
  if (typeof content.name === 'string' && (content.arguments !== undefined || content.input !== undefined || content.args !== undefined)) {
    return true;
  }
  if (isPlainObject(content.function) && typeof content.function.name === 'string') {
    return true;
  }
  for (const key of ['content', 'parts', 'message', 'data']) {
    if (content[key] !== undefined && contentHasToolCall(content[key], depth + 1)) return true;
  }
  return false;
}

function inspectLatestAssistant(history) {
  let latest = null;
  const seen = new Set();
  function visit(node, depth) {
    if (depth > 8 || node === null || node === undefined || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (!isPlainObject(node)) return;
    const marker = [node.role, node.type, node.kind, node.author, node.sender, node.speaker]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .toLowerCase();
    if (marker.includes('assistant')) {
      const primaryContent = node.content ?? node.data?.content ?? node.text ?? node.message?.content ?? node.data?.message?.content ?? node.data?.text;
      const textValue = textFromContent(primaryContent).trim();
      const hasToolCall = contentHasToolCall(node.content)
        || contentHasToolCall(node.data?.content)
        || contentHasToolCall(node.message?.content)
        || contentHasToolCall(node.data?.message?.content)
        || (Array.isArray(node.toolCalls) && node.toolCalls.length > 0)
        || (Array.isArray(node.tool_calls) && node.tool_calls.length > 0)
        || (Array.isArray(node.data?.toolCalls) && node.data?.toolCalls.length > 0)
        || (Array.isArray(node.data?.tool_calls) && node.data?.tool_calls.length > 0)
        || (Array.isArray(node.message?.toolCalls) && node.message?.toolCalls.length > 0)
        || (Array.isArray(node.data?.message?.toolCalls) && node.data?.message?.toolCalls.length > 0);
      if (primaryContent !== undefined && primaryContent !== null || hasToolCall) {
        latest = { text: textValue, hasToolCall };
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'content') continue;
      visit(node[key], depth + 1);
    }
  }
  visit(history, 0);
  return latest;
}

function assistantEventDetails(event) {
  if (!isPlainObject(event)) return { isAssistant: false, text: '', hasToolCall: false };
  const typeValue = typeof event.type === 'string' ? event.type.toLowerCase() : '';
  const nodes = [];
  const push = (node) => {
    if (isPlainObject(node)) nodes.push(node);
  };
  push(event);
  push(event.data);
  push(event.data?.message);
  push(event.message);
  let isAssistant = typeValue.includes('assistant');
  let text = '';
  let hasToolCall = false;
  for (const node of nodes) {
    const marker = [node.role, node.type, node.kind, node.author, node.sender, node.speaker]
      .filter((part) => typeof part === 'string')
      .join(' ')
      .toLowerCase();
    if (marker.includes('assistant')) isAssistant = true;
    const content = node.content ?? node.message?.content ?? node.data?.content ?? node.data?.message?.content ?? node.text ?? node.data?.text;
    const nodeText = textFromContent(content).trim();
    if (nodeText.length > 0) text = nodeText;
    const nodeHasToolCall = contentHasToolCall(node.content)
      || contentHasToolCall(node.message?.content)
      || contentHasToolCall(node.data?.content)
      || contentHasToolCall(node.data?.message?.content)
      || contentHasToolCall(node.toolCalls)
      || contentHasToolCall(node.tool_calls)
      || contentHasToolCall(node.data?.toolCalls)
      || contentHasToolCall(node.data?.tool_calls)
      || contentHasToolCall(node.message?.toolCalls)
      || contentHasToolCall(node.data?.message?.toolCalls)
      || (Array.isArray(node.toolCalls) && node.toolCalls.length > 0)
      || (Array.isArray(node.tool_calls) && node.tool_calls.length > 0)
      || (Array.isArray(node.data?.toolCalls) && node.data?.toolCalls.length > 0)
      || (Array.isArray(node.data?.tool_calls) && node.data?.tool_calls.length > 0)
      || (Array.isArray(node.message?.toolCalls) && node.message?.toolCalls.length > 0)
      || (Array.isArray(node.data?.message?.toolCalls) && node.data?.message?.toolCalls.length > 0);
    if (nodeHasToolCall) hasToolCall = true;
  }
  return { isAssistant, text, hasToolCall };
}

export function apply(ctx, config = {}) {
  const cfg = isPlainObject(config) ? config : {};
  const defaultVariant = cfg.variant === undefined ? DEFAULT_VARIANT : cfg.variant;
  const defaultEnabled = cfg.enabled === undefined ? true : cfg.enabled;
  const defaultManualPrompt = typeof cfg.manualPrompt === 'string' ? cfg.manualPrompt : '';
  const sessions = new Map();
  // The owner may collect a completed in-memory result after the Agent
  // handle has been disposed. Keep no prompt, snapshot or active handles.
  const completed = new Map();
  function forget(id) {
    const item = completed.get(id);
    if (item) clearTimeout(item.timer);
    return completed.delete(id)
  }
  function retain(id,state) {
    forget(id)
    if (!state) return
    while(completed.size>=32) forget(completed.keys().next().value)
    const timer=setTimeout(()=>forget(id),60000)
    timer.unref?.()
    completed.set(id,{timer,patientId:state.patientId,placedOrders:state.placedOrders.slice(),
      pendingRecommendations:state.pendingRecommendations.slice()})
  }
  const children = new Map();
  const childTurnSignals = new Map();

  function createChildTurnSignal() {
    const waiters = new Set();
    let arrivals = 0;
    let consumed = 0;
    let aborted = false;
    function settleWaiter(waiter, value) {
      if (waiter.settled) return;
      waiter.settled = true;
      waiters.delete(waiter);
      if (waiter.timer !== null) {
        clearTimeout(waiter.timer);
        waiter.timer = null;
      }
      if (value === true) consumed = arrivals;
      waiter.resolve(value);
    }
    function notifyTurnEnd() {
      arrivals += 1;
      for (const waiter of Array.from(waiters)) settleWaiter(waiter, true);
    }
    function abortWaiters() {
      aborted = true;
      for (const waiter of Array.from(waiters)) settleWaiter(waiter, false);
    }
    function waitForTurnEnd(timeoutMs) {
      if (aborted) return Promise.resolve(false);
      if (arrivals > consumed) {
        consumed = arrivals;
        return Promise.resolve(true);
      }
      return new Promise((resolve) => {
        const waiter = { settled: false, timer: null, resolve };
        waiters.add(waiter);
        if (timeoutMs > 0) {
          waiter.timer = setTimeout(() => settleWaiter(waiter, false), timeoutMs);
        }
      });
    }
    return { notifyTurnEnd, abortWaiters, waitForTurnEnd };
  }

  function waitForPromise(promise, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      Promise.resolve(promise).then(finish, finish);
    });
  }

  function realAgentSessionId(exec) {
    const agent = exec?.agent;
    if (!agent || typeof agent !== 'object') return null;
    if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id;
    if (typeof agent.session?.id === 'string' && agent.session.id.length > 0) return agent.session.id;
    return null;
  }

  function resolveSessionId(args, exec) {
    const bound = realAgentSessionId(exec);
    if (bound) return bound;
    return typeof args?.sessionId === 'string' && args.sessionId.trim().length > 0 ? args.sessionId.trim() : null;
  }

  async function readChildCompletionState(childSessionId) {
    try {
      const history = await ctx.sessionQuery.readSession(childSessionId);
      const info = inspectLatestAssistant(history);
      if (!info) return { found: false, finalAssistant: false, text: '' };
      return {
        found: true,
        finalAssistant: info.hasToolCall !== true && info.text.length > 0,
        text: info.text
      };
    } catch (error) {
      return { found: false, finalAssistant: false, text: '' };
    }
  }

  function isChildComplete(childRecord, state) {
    if (!childRecord) return Boolean(state && state.finalAssistant);
    if (childRecord.pendingToolCalls > 0) return false;
    if (childRecord.toolResultCount > 0) {
      if (childRecord.finalAssistantAfterToolResult === true) return true;
      return Boolean(state && state.finalAssistant);
    }
    return Boolean(state && state.finalAssistant);
  }

  async function waitForChildCompletion(agent, childSessionId, turnSignal, childRecord) {
    const deadline = Date.now() + CHILD_COMPLETION_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const gotTurnEnd = await turnSignal.waitForTurnEnd(remaining);
      if (!gotTurnEnd) break;
      if (agent && typeof agent.whenIdle === 'function') {
        const idleRemaining = Math.max(1, deadline - Date.now());
        await waitForPromise(agent.whenIdle(), idleRemaining);
      }
      let state = await readChildCompletionState(childSessionId);
      if (isChildComplete(childRecord, state)) return true;
      await new Promise((resolve) => setTimeout(resolve, CHILD_SETTLE_DELAY_MS));
      state = await readChildCompletionState(childSessionId);
      if (isChildComplete(childRecord, state)) return true;
    }
    return false;
  }

  async function processSession(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return { started: false, reason: 'session_state_missing' };
    const decision = evaluateTreatmentCompletion({
      patient: state.patient,
      manualPrompt: state.manualPrompt,
      enabled: state.enabled,
      variant: state.variant
    });
    if (!decision.shouldRun) return { started: false, reason: decision.reason };
    if (state.lastStartedRevision === state.revision) return { started: false, reason: 'already_started_for_snapshot' };
    const targetRevision = state.revision;
    state.lastStartedRevision = targetRevision;
    const instruction = buildSubagentPrompt({
      manualPrompt: state.manualPrompt,
      patient: state.patient,
      variant: decision.variant
    });
    if (!instruction) {
      if (state.lastStartedRevision === targetRevision) state.lastStartedRevision = null;
      return { started: false, reason: 'subagent_instruction_build_failed' };
    }
    const childSessionId = `medSubagent:${globalThis.crypto.randomUUID()}`;
    const turnSignal = createChildTurnSignal();
    childTurnSignals.set(childSessionId, turnSignal);
    let created;
    try {
      const parent = ctx.agents.get(sessionId);
      const choice = parent?.model?.current?.() ?? parent?.options;
      const agentOptions = choice?.provider && choice?.model ? {
        provider: choice.provider, model: choice.model,
        ...(Number.isSafeInteger(parent?.options?.maxTokens) ? {maxTokens:parent.options.maxTokens} : {})
      } : undefined;
      created = await ctx.agents.create({
        sessionId: childSessionId,
        ...(agentOptions ? {agentOptions} : {}),
        meta: {
          'medSubagent:kind': 'treatment-completion',
          'medSubagent:parentSessionId': sessionId,
          'medSubagent:patientId': state.patientId,
          'medSubagent:variant': decision.variant
        }
      });
    } catch (error) {
      childTurnSignals.delete(childSessionId);
      if (state.lastStartedRevision === targetRevision) state.lastStartedRevision = null;
      return { started: false, reason: 'subagent_create_failed' };
    }
    if (!created || !created.agent) {
      childTurnSignals.delete(childSessionId);
      if (state.lastStartedRevision === targetRevision) state.lastStartedRevision = null;
      try { if (created && typeof created.dispose === 'function') await created.dispose(); } catch (error) {}
      return { started: false, reason: 'subagent_create_failed' };
    }
    if (sessions.get(sessionId) !== state) {
      childTurnSignals.delete(childSessionId);
      try { if (created && typeof created.dispose === 'function') await created.dispose(); } catch (error) {}
      return { started: false, reason: 'session_state_changed_during_start' };
    }
    const childRecord = {
      sessionId: childSessionId,
      parentSessionId: sessionId,
      patientId: state.patientId,
      variant: decision.variant,
      active: true,
      finished: false,
      finishingPromise: null,
      agent: created.agent,
      dispose: created.dispose,
      toolResultCount: 0,
      pendingToolCalls: 0,
      finalAssistantAfterToolResult: false
    };
    children.set(childSessionId, childRecord);
    try {
      created.agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: instruction }]
      });
    } catch (error) {
      childRecord.active = false;
      childRecord.finished = true;
      turnSignal.abortWaiters();
      childTurnSignals.delete(childSessionId);
      children.delete(childSessionId);
      try { if (typeof created.dispose === 'function') await created.dispose(); } catch (innerError) {}
      if (state.lastStartedRevision === targetRevision) state.lastStartedRevision = null;
      return { started: false, reason: 'subagent_followup_failed' };
    }
    try {
      await waitForChildCompletion(created.agent, childSessionId, turnSignal, childRecord);
    } catch (error) {}
    await finishChild(childSessionId);
    return { started: true, childSessionId, variant: decision.variant };
  }

  function finishChild(childSessionId) {
    const child = children.get(childSessionId);
    if (!child) return Promise.resolve();
    if (child.finishingPromise) return child.finishingPromise;
    child.finished = true;
    child.active = false;
    child.finishingPromise = (async () => {
      try {
        if (child.variant === 'advisory') {
          let text = null;
          try {
            const history = await ctx.sessionQuery.readSession(childSessionId);
            text = extractLatestAssistantText(history);
          } catch (error) {
            text = null;
          }
          if (typeof text === 'string' && text.trim().length > 0) {
            const parentState = sessions.get(child.parentSessionId);
            if (parentState) {
              parentState.pendingRecommendations.push({
                childSessionId,
                patientId: child.patientId,
                text: text.trim()
              });
            }
          }
        }
      } finally {
        const signal = childTurnSignals.get(childSessionId);
        if (signal) signal.abortWaiters();
        childTurnSignals.delete(childSessionId);
        children.delete(childSessionId);
        try { if (typeof child.dispose === 'function') await child.dispose(); } catch (error) {}
      }
    })();
    return child.finishingPromise;
  }

  function disposeParentChildren(parentSessionId) {
    for (const [childSessionId, child] of children) {
      if (child.parentSessionId !== parentSessionId) continue;
      child.active = false;
      child.finished = true;
      const signal = childTurnSignals.get(childSessionId);
      if (signal) signal.abortWaiters();
      childTurnSignals.delete(childSessionId);
      children.delete(childSessionId);
      try { if (typeof child.dispose === 'function') child.dispose(); } catch (error) {}
    }
  }

  ctx.effect(() => () => {
    for (const [, child] of children) {
      try { if (typeof child.dispose === 'function') child.dispose(); } catch (error) {}
    }
    children.clear();
    for (const [, signal] of childTurnSignals) {
      try { signal.abortWaiters(); } catch (error) {}
    }
    childTurnSignals.clear();
    sessions.clear();
    for(const id of completed.keys())forget(id);
  });

  ctx.on('session/disposed', (session) => {
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    if (children.has(sessionId)) {
      const signal = childTurnSignals.get(sessionId);
      if (signal) signal.abortWaiters();
      return;
    }
    disposeParentChildren(sessionId);
    retain(sessionId,sessions.get(sessionId));
    sessions.delete(sessionId);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    const type = typeof event?.type === 'string' ? event.type : '';
    const sessionId = session?.id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const child = children.get(sessionId);
    if (child) {
      if (type === 'tool/call') {
        child.pendingToolCalls += 1;
        child.finalAssistantAfterToolResult = false;
      } else if (type === 'tool/result') {
        child.pendingToolCalls = Math.max(0, child.pendingToolCalls - 1);
        child.toolResultCount += 1;
        child.finalAssistantAfterToolResult = false;
      } else {
        const details = assistantEventDetails(event);
        if (details.isAssistant) {
          if (details.hasToolCall) {
            child.finalAssistantAfterToolResult = false;
          } else if (details.text.length > 0 && child.pendingToolCalls === 0) {
            child.finalAssistantAfterToolResult = true;
          }
        }
      }
      if (type === 'turn/end') {
        const signal = childTurnSignals.get(sessionId);
        if (signal) signal.notifyTurnEnd();
      }
      return;
    }
    if (type !== 'turn/start' && type !== 'turn/end') return;
    if (type === 'turn/end') {
      const signal = childTurnSignals.get(sessionId);
      if (signal) signal.notifyTurnEnd();
    }
    if (sessions.has(sessionId)) processSession(sessionId).catch(() => {});
  }, { global: true });

  ctx.tools.register({
    name: 'medSubagentSyncPatient',
    description: '为指定会话登记抽象合成患者快照与治疗完成子代理设置。若在真实父会话中调用（exec.agent 绑定该会话），或随后宿主为该会话发出 turn 事件，条件满足时启动隔离上下文的治疗完成子代理。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        patient: { type: 'object' },
        manualPrompt: { type: 'string' },
        variant: { type: 'string', enum: ['acting', 'advisory'] },
        enabled: { type: 'boolean' }
      },
      required: ['patient']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(args, exec);
      if (!sessionId) return { accepted: false, reason: 'session_unavailable' };
      if (!isPlainObject(args?.patient)) return { accepted: false, reason: 'invalid_patient_snapshot' };
      if (typeof args.patient.patientId !== 'string' || args.patient.patientId.trim().length === 0) {
        return { accepted: false, reason: 'missing_patient_id' };
      }
      let snapshot;
      try {
        snapshot = cloneJsonValue(args.patient);
      } catch (error) {
        return { accepted: false, reason: 'patient_snapshot_not_serializable' };
      }
      const prev = sessions.get(sessionId);
      let manualPrompt = typeof prev?.manualPrompt === 'string' ? prev.manualPrompt : defaultManualPrompt;
      if (args.manualPrompt !== undefined) {
        if (typeof args.manualPrompt !== 'string') return { accepted: false, reason: 'invalid_manual_prompt' };
        manualPrompt = args.manualPrompt;
      }
      let variant = typeof prev?.variant === 'string' ? prev.variant : defaultVariant;
      if (args.variant !== undefined) {
        const variantResult = normalizeVariant(args.variant);
        if (!variantResult.ok) return { accepted: false, reason: 'invalid_variant' };
        variant = variantResult.value;
      }
      let enabled = typeof prev?.enabled === 'boolean' ? prev.enabled : defaultEnabled;
      if (args.enabled !== undefined) {
        const enabledResult = normalizeEnabled(args.enabled);
        if (!enabledResult.ok) return { accepted: false, reason: 'invalid_enabled_setting' };
        enabled = enabledResult.value;
      }
      const nextState = {
        patient: snapshot,
        patientId: snapshot.patientId,
        manualPrompt,
        variant,
        enabled,
        revision: (isPlainObject(prev) && typeof prev.revision === 'number' ? prev.revision : 0) + 1,
        lastStartedRevision: isPlainObject(prev) && typeof prev.lastStartedRevision === 'number' ? prev.lastStartedRevision : null,
        placedOrders: isPlainObject(prev) && Array.isArray(prev.placedOrders) ? prev.placedOrders : [],
        pendingRecommendations: isPlainObject(prev) && Array.isArray(prev.pendingRecommendations) ? prev.pendingRecommendations : []
      };
      forget(sessionId);
      sessions.set(sessionId, nextState);
      let startResult = { started: false, reason: 'awaiting_session_turn_event' };
      const boundSessionId = realAgentSessionId(exec);
      if (boundSessionId && boundSessionId === sessionId) {
        startResult = await processSession(sessionId);
      }
      return {
        accepted: true,
        sessionId,
        patientId: snapshot.patientId,
        hasWorkingDiagnosis: hasWorkingDiagnosis(snapshot),
        variant,
        enabled,
        revision: nextState.revision,
        started: startResult.started === true,
        startReason: startResult.reason ?? (startResult.started === true ? 'subagent_started' : 'not_started'),
        childSessionId: typeof startResult.childSessionId === 'string' ? startResult.childSessionId : null
      };
    }
  });

  ctx.tools.register({
    name: 'medSubagentPlaceOrder',
    description: '治疗完成子代理的受限下单接口；仅 acting 子代理且其会话已登记到同患者时记录合成订单。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['test', 'medication', 'procedure'] },
        item: { type: 'string' },
        detail: { type: 'string' }
      },
      required: ['kind', 'item']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const childSessionId = realAgentSessionId(exec);
      if (typeof childSessionId !== 'string' || childSessionId.length === 0) {
        return { placed: false, duplicate: false, reason: 'subagent_session_unavailable', order: null };
      }
      const child = children.get(childSessionId);
      if (!child || !child.active) {
        return { placed: false, duplicate: false, reason: 'not_a_registered_active_treatment_completion_subagent', order: null };
      }
      const parentState = sessions.get(child.parentSessionId);
      if (!parentState) return { placed: false, duplicate: false, reason: 'parent_patient_state_missing', order: null };
      const result = applyActingOrder({
        patient: parentState.patient,
        child: {
          variant: child.variant,
          active: child.active,
          patientId: child.patientId,
          sessionId: childSessionId
        },
        order: args ?? {},
        existingOrders: parentState.placedOrders,
        enabled: parentState.enabled
      });
      if (!result.allowed) return { placed: false, duplicate: false, reason: result.reason, order: null };
      if (result.duplicate) return { placed: true, duplicate: true, reason: 'already_ordered', order: null };
      parentState.placedOrders = result.orders;
      return { placed: true, duplicate: false, reason: 'ordered', order: result.normalizedOrder };
    }
  });

  ctx.tools.register({
    name: 'medSubagentCollect',
    description: '读取该会话中 acting 子代理记录的合成订单及 advisory 子代理产生的待主代理处理建议。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        clearRecommendations: { type: 'boolean' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'session_unavailable', placedOrders: [], recommendations: [] };
      if (args?.clearRecommendations !== undefined && typeof args.clearRecommendations !== 'boolean') {
        return { ok: false, reason: 'invalid_clear_flag', placedOrders: [], recommendations: [] };
      }
      const state = sessions.get(sessionId) ?? (!realAgentSessionId(exec) ? completed.get(sessionId) : undefined);
      if (!state) return { ok: false, reason: 'session_state_missing', sessionId, placedOrders: [], recommendations: [] };
      const recommendations = state.pendingRecommendations.slice();
      if (args?.clearRecommendations === true) state.pendingRecommendations.length = 0;
      return {
        ok: true,
        sessionId,
        patientId: state.patientId,
        placedOrders: state.placedOrders.slice(),
        recommendations
      };
    }
  });

  ctx.tools.register({
    name: 'medSubagentResetSession',
    description: '释放该会话登记的活动子代理并清理其合成患者状态。',
    parameters: {
      type: 'object',
      properties: { sessionId: { type: 'string' } },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = resolveSessionId(args, exec);
      if (!sessionId) return { ok: false, reason: 'session_unavailable', reset: false, disposedChildren: 0 };
      let disposedChildren = 0;
      for (const [childSessionId, child] of children) {
        if (child.parentSessionId !== sessionId) continue;
        child.active = false;
        child.finished = true;
        const signal = childTurnSignals.get(childSessionId);
        if (signal) signal.abortWaiters();
        childTurnSignals.delete(childSessionId);
        children.delete(childSessionId);
        disposedChildren += 1;
        try { if (typeof child.dispose === 'function') await child.dispose(); } catch (error) {}
      }
      const retained = forget(sessionId);
      const reset = sessions.delete(sessionId) || retained;
      return { ok: true, sessionId, reset, disposedChildren };
    }
  });
}