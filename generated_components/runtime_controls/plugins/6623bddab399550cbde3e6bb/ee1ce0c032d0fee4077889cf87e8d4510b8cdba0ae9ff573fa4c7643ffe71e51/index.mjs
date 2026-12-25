// LOCKED: false
export const name = 'output-budget-finalization-control';
export const inject = ['sessionQuery'];

function normaliseConfig(config) {
  const source = config && typeof config === 'object' ? config : {};
  const eventTypes = Array.isArray(source.outputBudgetExhaustedEventTypes) ? source.outputBudgetExhaustedEventTypes.filter((item) => typeof item === 'string') : [];
  const reasons = Array.isArray(source.outputBudgetExhaustedReasons) ? source.outputBudgetExhaustedReasons.filter((item) => typeof item === 'string') : [];
  const finishName = typeof source.finishToolName === 'string' && source.finishToolName ? source.finishToolName : 'finish';
  return { outputBudgetExhaustedEventTypes: eventTypes, outputBudgetExhaustedReasons: reasons, finishToolName: finishName };
}

function getFinishToolName(config) {
  return typeof config?.finishToolName === 'string' && config.finishToolName ? config.finishToolName : 'finish';
}

export function isFinishTool(toolName, config = {}) {
  if (typeof toolName !== 'string') return false;
  return toolName.toLowerCase() === getFinishToolName(config).toLowerCase();
}

export function normaliseAnswerValue(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length === 0) return { answer: '' };
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
      return { answer: parsed };
    } catch (_) {
      return { answer: text };
    }
  }
  if (value && typeof value === 'object') return value;
  return { answer: value === undefined ? null : value };
}

export function parseAnswerBlock(text) {
  if (typeof text !== 'string') return null;
  const expression = new RegExp('<answer>([^]*?)</answer>', 'gi');
  let last = null;
  let match = expression.exec(text);
  while (match !== null) {
    last = match[1];
    match = expression.exec(text);
  }
  if (last === null) return null;
  return normaliseAnswerValue(last.trim());
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') {
        if (item) parts.push(item);
        continue;
      }
      if (item && typeof item === 'object') {
        if (typeof item.text === 'string' && item.text) parts.push(item.text);
        else if (typeof item.content === 'string' && item.content) parts.push(item.content);
      }
    }
    return parts.join(' ');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content.items)) return contentText(content.items);
  }
  return '';
}

function extractTextFromRecord(record) {
  const candidates = [record.content, record.text, record.message?.content, record.message?.text, record.data?.content, record.data?.text, record.data?.message?.content, record.data?.message?.text];
  const parts = [];
  for (const candidate of candidates) {
    const text = contentText(candidate);
    if (text) parts.push(text);
  }
  return parts.join(' ');
}

function getObjectToolName(value) {
  if (!value || typeof value !== 'object') return null;
  const candidates = [value.toolName, value.name, typeof value.tool === 'string' ? value.tool : value.tool?.name, value.call?.name, value.data?.toolName, value.data?.name, typeof value.data?.tool === 'string' ? value.data.tool : value.data?.tool?.name];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}

function getToolArguments(value) {
  if (!value || typeof value !== 'object') return undefined;
  const candidates = [value.arguments, value.args, value.input, value.parameters, value.data?.arguments, value.data?.args, value.data?.input, value.call?.arguments, value.call?.args, value.call?.input, value.tool?.arguments, value.tool?.args, value.tool?.input];
  for (const candidate of candidates) {
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

function findFinishCallInRecord(value, config, depth = 0, seen = new Set()) {
  if (depth > 10 || !value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFinishCallInRecord(item, config, depth + 1, seen);
      if (found !== null) return found;
    }
    return null;
  }
  if (seen.has(value)) return null;
  seen.add(value);
  const type = String(value.type ?? value.kind ?? '').toLowerCase();
  if (type.includes('result') || type.includes('output') || type.includes('response') || type.includes('error')) return null;
  const toolName = getObjectToolName(value);
  if (toolName && isFinishTool(toolName, config)) {
    const args = getToolArguments(value);
    if (args !== undefined) return normaliseAnswerValue(args);
  }
  const keys = ['content', 'data', 'payload', 'message', 'call', 'tool', 'items', 'parts', 'events', 'messages', 'records'];
  for (const key of keys) {
    if (key in value) {
      const found = findFinishCallInRecord(value[key], config, depth + 1, seen);
      if (found !== null) return found;
    }
  }
  return null;
}

function getRecordRole(record) {
  if (!record || typeof record !== 'object') return null;
  const direct = record.role ?? record.message?.role ?? record.data?.role ?? record.data?.message?.role;
  if (typeof direct === 'string') {
    const low = direct.toLowerCase();
    if (low.includes('assist')) return 'assistant';
    if (low.includes('user') || low.includes('human')) return 'user';
    if (low.includes('system')) return 'system';
    if (low.includes('tool')) return 'tool';
    return low;
  }
  const type = String(record.type ?? record.kind ?? record.data?.type ?? record.data?.kind ?? '').toLowerCase();
  if (type.includes('assist')) return 'assistant';
  if (type.includes('user')) return 'user';
  if (type.includes('system')) return 'system';
  if (type.includes('tool')) return 'tool';
  return null;
}

export function extractAnswerFromRecords(records, config = {}) {
  if (!Array.isArray(records)) return null;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    const role = getRecordRole(record);
    if (role === 'user') break;
    const recordType = String(record?.type ?? record?.kind ?? '').toLowerCase();
    if (recordType.includes('result') || recordType.includes('error')) continue;
    const finish = findFinishCallInRecord(record, config);
    if (finish !== null) return { answer: finish, source: 'finish' };
    if (role === 'assistant') {
      const answer = parseAnswerBlock(extractTextFromRecord(record));
      if (answer !== null) return { answer, source: 'answer-block' };
    }
  }
  return null;
}

export function extractRecords(view) {
  if (!view) return [];
  if (Array.isArray(view)) return view;
  if (typeof view === 'object') {
    const keys = ['messages', 'history', 'entries', 'events', 'items', 'records', 'log'];
    for (const key of keys) if (Array.isArray(view[key])) return view[key];
    const holders = [view.session, view.data, view.result];
    for (const holder of holders) {
      if (holder && typeof holder === 'object') {
        for (const key of keys) if (Array.isArray(holder[key])) return holder[key];
      }
    }
  }
  return [];
}

export function parseFinalAnswer(view, config = {}) {
  return extractAnswerFromRecords(extractRecords(view), config);
}

export function isTurnStartEvent(event) {
  const type = String(event?.type ?? event?.kind ?? '').toLowerCase();
  return type === 'turn/start' || type.startsWith('turn/start') || type === 'turn-start' || type === 'turn_start' || type === 'turn.start';
}

export function isTurnEndEvent(event) {
  const type = String(event?.type ?? event?.kind ?? '').toLowerCase();
  return type === 'turn/end' || type.startsWith('turn/end') || type === 'turn-end' || type === 'turn_end' || type === 'turn.end';
}

export function getToolName(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [event.toolName, event.name, typeof event.tool === 'string' ? event.tool : event.tool?.name, event.call?.name, event.data?.toolName, event.data?.name, typeof event.data?.tool === 'string' ? event.data.tool : event.data?.tool?.name, event.payload?.name, event.payload?.toolName];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return null;
}

export function isToolCallEvent(event) {
  if (!event || typeof event !== 'object') return false;
  const type = String(event.type ?? event.kind ?? '').toLowerCase();
  if (!type) return false;
  if (type.includes('result') || type.includes('output') || type.includes('response') || type.includes('error')) return false;
  const markers = ['tool/call', 'tool-call', 'tool_call', 'toolcall', 'tool/execute', 'tool-execute', 'tool_execute', 'tool/request', 'tool-request', 'tool_request', 'tool/use', 'tool-use', 'tool_use', 'tool/before-execute', 'tool/before_execute', 'before-tool', 'tool/start'];
  for (const marker of markers) {
    if (type === marker || type.startsWith(marker + '/') || type.startsWith(marker + '.') || type.startsWith(marker + '_') || type.startsWith(marker + '-')) return true;
  }
  return false;
}

export function isOutputBudgetExhausted(event, config = {}) {
  if (!event || typeof event !== 'object') return false;
  const type = String(event.type ?? event.kind ?? '').toLowerCase();
  const configuredTypes = Array.isArray(config?.outputBudgetExhaustedEventTypes) ? config.outputBudgetExhaustedEventTypes : [];
  for (const item of configuredTypes) {
    if (typeof item === 'string' && item.toLowerCase() === type) return true;
  }
  if (type.includes('budget') && (type.includes('exhaust') || type.includes('deplet') || type.includes('limit'))) return true;
  if (type.includes('output') && (type.includes('exhaust') || type.includes('limit'))) return true;
  if (type.includes('token') && (type.includes('exhaust') || type.includes('limit'))) return true;
  const containers = [event, event.data, event.payload, event.meta, event.info, event.detail, event.details].filter((item) => item && typeof item === 'object');
  const boolKeys = ['outputBudgetExhausted', 'outputBudgetLimitReached', 'budgetExhausted', 'tokenLimitReached', 'exhausted'];
  for (const container of containers) {
    for (const key of boolKeys) {
      if (container[key] === true) return true;
    }
  }
  const defaultReasons = ['length', 'max_tokens', 'max_output_tokens', 'max_token', 'output_budget', 'output_budget_exhausted', 'budget_exhausted', 'token_limit', 'output_limit'];
  const allowed = new Set(defaultReasons);
  const configuredReasons = Array.isArray(config?.outputBudgetExhaustedReasons) ? config.outputBudgetExhaustedReasons : [];
  for (const item of configuredReasons) {
    if (typeof item === 'string') allowed.add(item.toLowerCase());
  }
  const reasonKeys = ['reason', 'finishReason', 'finish_reason', 'endReason', 'end_reason', 'stopReason', 'stop_reason', 'status', 'cause', 'code'];
  for (const container of containers) {
    for (const key of reasonKeys) {
      const value = container[key];
      if (typeof value !== 'string') continue;
      const low = value.toLowerCase();
      if (allowed.has(low)) return true;
      if ((low.includes('budget') || low.includes('output') || low.includes('token')) && (low.includes('exhaust') || low.includes('limit'))) return true;
    }
  }
  return false;
}

export function buildAnswerOnlyInstruction(config = {}) {
  const finishName = getFinishToolName(config);
  return 'The output budget was exhausted before you emitted a final answer. ' +
    'This is the single answer-only round. Replay the conversation so far and use only evidence already gathered. ' +
    'Do not call any retrieval tool. Call the ' + finishName + ' tool now if it is available; ' +
    'otherwise end your reply with an <answer>...</answer> block containing the final answer. ' +
    'The <answer> content is parsed into the same answer format as a ' + finishName + ' call.';
}

export function createSessionState(sessionId) {
  return { sessionId, status: 'idle', triggered: false, answerOnlyRounds: 0, answerRoundStarted: false, driven: false, driveAttempts: 0, busY: false, pendingAnswerInstruction: false, instructionInjected: false, finalAnswer: null, answerSource: null, closedReason: null };
}

export function isToolAllowed(state, toolName, config = {}) {
  if (!state) return true;
  if (state.status === 'closed') return false;
  if (state.status === 'answer-only-pending') return isFinishTool(toolName, config);
  return true;
}

export function stepSessionState(state, signal, payload = {}, config = {}) {
  const current = state ? { ...state } : createSessionState(payload.sessionId ?? '');
  if (signal === 'budget-exhausted') {
    if (payload.alreadyAnswered) return { state: current, action: 'ignore', reason: 'answer-already-present' };
    if (current.triggered || current.status !== 'idle') return { state: current, action: 'ignore', reason: 'already-triggered' };
    current.triggered = true;
    current.answerOnlyRounds = 1;
    current.status = 'answer-only-pending';
    current.answerRoundStarted = false;
    return { state: current, action: 'trigger-answer-only', reason: null };
  }
  if (signal === 'turn-start') {
    if (current.status === 'closed') return { state: current, action: 'reject', reason: 'session-closed' };
    if (current.status === 'answer-only-pending') {
      current.answerRoundStarted = true;
      return { state: current, action: 'mark-answer-round-start', reason: null };
    }
    return { state: current, action: 'ignore', reason: null };
  }
  if (signal === 'tool-call') {
    if (isToolAllowed(current, payload.toolName, config)) return { state: current, action: 'allow', reason: null };
    const reason = current.status === 'closed' ? 'session-closed' : 'retrieval-forbidden';
    return { state: current, action: 'reject', reason };
  }
  if (signal === 'turn-end') {
    if (current.status === 'closed') return { state: current, action: 'ignore', reason: 'session-closed' };
    if (current.status === 'answer-only-pending' && current.answerRoundStarted) {
      const hasAnswer = payload.finalAnswer !== undefined && payload.finalAnswer !== null;
      current.status = 'closed';
      current.answerRoundStarted = false;
      current.finalAnswer = hasAnswer ? payload.finalAnswer : null;
      current.answerSource = hasAnswer ? (payload.answerSource ?? null) : null;
      current.closedReason = hasAnswer ? 'answer-only-finalized' : 'answer-only-unparsed';
      return { state: current, action: 'finalize', reason: current.closedReason };
    }
    return { state: current, action: 'ignore', reason: null };
  }
  return { state: current, action: 'ignore', reason: 'unknown-signal' };
}

export function apply(ctx, config = {}) {
  const pluginConfig = normaliseConfig(config);
  const sessions = new Map();
  const agents = new Map();
  const hookedAgents = new Map();

  async function loadView(sessionId) {
    try {
      return await ctx.sessionQuery.readSession(sessionId);
    } catch (_) {
      return null;
    }
  }

  function cancelAgent(agent) {
    if (!agent || typeof agent.cancel !== 'function') return false;
    try {
      const result = agent.cancel();
      if (result && typeof result.catch === 'function') result.catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
  }

  function driveAnswerOnly(agent, state) {
    if (!agent || typeof agent.followup !== 'function') return false;
    if (state.driveAttempts >= 1) return false;
    hookAgentFollowup(agent);
    state.driveAttempts = (typeof state.driveAttempts === 'number' ? state.driveAttempts : 0) + 1;
    try {
      agent.followup({
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: buildAnswerOnlyInstruction(pluginConfig) }]
      });
      state.driven = true;
      state.pendingAnswerInstruction = false;
      state.instructionInjected = true;
      return true;
    } catch (_) {
      return false;
    }
  }

  function stageAnswerOnly(session, state, config, agent) {
    if (!state || state.instructionInjected) return false;
    const target = (session && typeof session.append === 'function')
      ? session
      : (agent && agent.session && typeof agent.session.append === 'function' ? agent.session : null);
    if (!target) return false;
    try {
      target.append('user/message', {
        id: globalThis.crypto.randomUUID(),
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: buildAnswerOnlyInstruction(config) }]
      }, { surfaceOp: 'append' });
      state.driven = true;
      state.instructionInjected = true;
      state.pendingAnswerInstruction = false;
      return true;
    } catch (_) {
      return false;
    }
  }

  function appendInstructionToFollowupMessage(message, config) {
    const instruction = buildAnswerOnlyInstruction(config);
    if (typeof message === 'string') return message + '\n' + instruction;
    if (message && typeof message === 'object') {
      const content = message.content;
      if (Array.isArray(content)) {
        return { ...message, content: [...content, { type: 'text', text: instruction }] };
      }
      if (typeof content === 'string') {
        return { ...message, content: content + '\n' + instruction };
      }
      return { ...message, content: [{ type: 'text', text: instruction }] };
    }
    return { id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: instruction }] };
  }

  function hookAgentFollowup(agent) {
    if (!agent || typeof agent.followup !== 'function' || hookedAgents.has(agent)) return false;
    const originalFollowup = agent.followup;
    try {
      const wrappedFollowup = function (message, ...rest) {
        const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : agent.id;
        const stateKey = sessions.has(sessionId) ? sessionId : agent.id;
        const current = sessions.get(stateKey);
        if (current && current.status === 'answer-only-pending' && !current.instructionInjected) {
          const instruction = buildAnswerOnlyInstruction(pluginConfig);
          const messageText = extractTextFromRecord(message ?? {});
          let nextMessage = message;
          if (!messageText.includes(instruction)) nextMessage = appendInstructionToFollowupMessage(message, pluginConfig);
          const previousRoundStarted = current.answerRoundStarted;
          const previousPending = current.pendingAnswerInstruction;
          current.instructionInjected = true;
          current.pendingAnswerInstruction = false;
          current.driven = true;
          current.answerRoundStarted = true;
          sessions.set(stateKey, current);
          try {
            return originalFollowup.call(agent, nextMessage, ...rest);
          } catch (error) {
            current.instructionInjected = false;
            current.pendingAnswerInstruction = previousPending;
            current.answerRoundStarted = previousRoundStarted;
            sessions.set(stateKey, current);
            throw error;
          }
        }
        return originalFollowup.call(agent, message, ...rest);
      };
      agent.followup = wrappedFollowup;
      hookedAgents.set(agent, originalFollowup);
      return true;
    } catch (_) {
      return false;
    }
  }

  function sessionHasUserRecord(session, view) {
    const records = view ? extractRecords(view) : [];
    for (const record of records) {
      if (getRecordRole(record) === 'user') return true;
    }
    if (session && Array.isArray(session.messages)) {
      for (const record of session.messages) {
        if (getRecordRole(record) === 'user') return true;
      }
    }
    return false;
  }

  function getStateSnapshot(sessionId) {
    const state = sessions.get(sessionId);
    if (!state) return null;
    return { sessionId, status: state.status, triggered: state.triggered, answerOnlyRounds: state.answerOnlyRounds, answerRoundStarted: state.answerRoundStarted, driven: state.driven, driveAttempts: state.driveAttempts, finalAnswer: state.finalAnswer ?? null, answerSource: state.answerSource ?? null, closedReason: state.closedReason ?? null };
  }

  async function handleSessionEvent(session, event, options = {}) {
    if (!session || !event) return { action: 'ignore', reason: 'invalid-input' };
    const sessionId = typeof session.id === 'string' ? session.id : String(session.id ?? '');
    if (!sessionId) return { action: 'ignore', reason: 'missing-session-id' };
    const agent = options?.agent ?? agents.get(sessionId);
    let state = sessions.get(sessionId);

    if (isTurnStartEvent(event)) {
      if (!state) return { action: 'ignore', reason: 'no-state' };
      const out = stepSessionState(state, 'turn-start', {}, pluginConfig);
      sessions.set(sessionId, out.state);
      if (out.action === 'reject') {
        cancelAgent(agent);
        return { action: 'reject', reason: out.reason };
      }
      if (out.state.status === 'answer-only-pending' && out.state.pendingAnswerInstruction && !out.state.instructionInjected) {
        stageAnswerOnly(session, out.state, pluginConfig, agent);
        sessions.set(sessionId, out.state);
      }
      return { action: out.action, reason: null };
    }

    const eventType = String(event?.type ?? event?.kind ?? '').toLowerCase();
    if (state && state.status === 'answer-only-pending' && state.pendingAnswerInstruction && !state.instructionInjected &&
      (eventType.includes('system/message') || eventType.includes('user/message') ||
       eventType.includes('message/system') || eventType.includes('message/user'))) {
      if (stageAnswerOnly(session, state, pluginConfig, agent)) {
        state.answerRoundStarted = true;
        sessions.set(sessionId, state);
      }
    }

    if (isTurnEndEvent(event)) {
      if (state && state.status === 'answer-only-pending' && (state.answerRoundStarted || state.instructionInjected)) {
        const view = await loadView(sessionId);
        const found = parseFinalAnswer(view, pluginConfig);
        const out = stepSessionState(state, 'turn-end', { finalAnswer: found ? found.answer : null, answerSource: found ? found.source : null }, pluginConfig);
        sessions.set(sessionId, out.state);
        return { action: out.action, reason: out.reason ?? null };
      }
      if (state && state.status === 'closed') return { action: 'ignore', reason: 'session-closed' };
      if (!isOutputBudgetExhausted(event, pluginConfig)) return { action: 'ignore', reason: null };
    }

    if (isOutputBudgetExhausted(event, pluginConfig)) {
      if (!state) state = createSessionState(sessionId);
      if (state.triggered || state.status !== 'idle' || state.busY) return { action: 'ignore', reason: 'already-triggered' };
      state.busY = true;
      const canDrive = options?.enqueue !== false && Boolean(agent);
      const hasUserRecordNow = sessionHasUserRecord(session, null);
      try {
        if (hasUserRecordNow) {
          const view = await loadView(sessionId);
          const existing = parseFinalAnswer(view, pluginConfig);
          if (existing !== null) return { action: 'ignore', reason: 'answer-already-present' };
          const out = stepSessionState(state, 'budget-exhausted', { alreadyAnswered: false }, pluginConfig);
          sessions.set(sessionId, out.state);
          if (out.action === 'trigger-answer-only') {
            const current = sessions.get(sessionId);
            if (canDrive) driveAnswerOnly(agent, current);
            return { action: 'trigger-answer-only', reason: null, drove: Boolean(current.driven) };
          }
          return { action: out.action, reason: out.reason ?? null };
        }
        const out = stepSessionState(state, 'budget-exhausted', { alreadyAnswered: false }, pluginConfig);
        sessions.set(sessionId, out.state);
        if (out.action === 'trigger-answer-only' && canDrive) {
          out.state.pendingAnswerInstruction = true;
          out.state.driven = true;
          hookAgentFollowup(agent);
        }
        if (out.action === 'trigger-answer-only') {
          const sessionRef = session;
          const agentRef = agent;
          void (async () => {
            try {
              const view = await loadView(sessionId);
              const existing = parseFinalAnswer(view, pluginConfig);
              const current = sessions.get(sessionId);
              if (!current) return;
              if (existing !== null) {
                if (!current.instructionInjected && !current.answerRoundStarted) sessions.delete(sessionId);
                return;
              }
              if (canDrive && current.status === 'answer-only-pending' && current.pendingAnswerInstruction && !current.instructionInjected && !current.answerRoundStarted && sessionHasUserRecord(sessionRef, view)) {
                current.pendingAnswerInstruction = false;
                driveAnswerOnly(agentRef, current);
              }
            } catch (_) {}
          })();
          return { action: 'trigger-answer-only', reason: null, drove: Boolean(out.state.driven) };
        }
        return { action: out.action, reason: out.reason ?? null };
      } finally {
        const current = sessions.get(sessionId);
        if (current) current.busY = false;
      }
    }

    if (isToolCallEvent(event)) {
      if (!state) return { action: 'ignore', reason: 'no-state' };
      const out = stepSessionState(state, 'tool-call', { toolName: getToolName(event) }, pluginConfig);
      sessions.set(sessionId, out.state);
      if (out.action === 'reject') {
        cancelAgent(agent);
        return { action: 'reject', reason: out.reason };
      }
      return { action: out.action, reason: null };
    }

    return { action: 'ignore', reason: null };
  }

  const service = {
    handleSessionEvent: (session, event, options) => handleSessionEvent(session, event, options ?? {}),
    getSessionState: (sessionId) => getStateSnapshot(sessionId),
    canStartTurn: (sessionId) => {
      const state = sessions.get(sessionId);
      return !state || state.status !== 'closed';
    },
    canUseTool: (sessionId, toolName) => isToolAllowed(sessions.get(sessionId), toolName, pluginConfig)
  };
  ctx.provide('medOutputBudgetFinalization', service);

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    if (!agent || typeof agent.id !== 'string' || !agent.id) return;
    agents.set(agent.id, agent);
    const sessionId = agent.session && typeof agent.session.id === 'string' && agent.session.id ? agent.session.id : agent.id;
    if (sessionId !== agent.id) agents.set(sessionId, agent);
    hookAgentFollowup(agent);
    const state = sessions.get(sessionId) ?? sessions.get(agent.id);
    if (state && state.status === 'answer-only-pending' && !state.driven) driveAnswerOnly(agent, state);
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    void handleSessionEvent(session, event, {}).catch(() => {});
  }, { global: true });

  ctx.effect(() => () => {
    for (const [agent, original] of hookedAgents) {
      try {
        agent.followup = original;
      } catch (_) {}
    }
    hookedAgents.clear();
    sessions.clear();
    agents.clear();
  });
}
