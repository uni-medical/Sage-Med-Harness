// LOCKED: false
export const name = 'agent-memory-window-control';
export const inject = ['systemPrompt', 'tools'];
export const controlToolName = 'agent-memory-window-control-sync';
const SECTION_NAME = 'agent-memory-window-control-memory-window';
const DEFAULT_SESSION_KEY = Symbol('agent-memory-window-control-default');
const NL = String.fromCharCode(10);
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}
function normalizeRole(value) {
  if (value === undefined || value === null || typeof value === 'object') return null;
  const text = String(value).toLowerCase();
  if (text.includes('review')) return 'reviewer';
  if (text.includes('radio') || text.includes('radiolog')) return 'radiologist';
  return null;
}
function normalizeTask(task) {
  if (!isPlainObject(task)) throw new TypeError('event.task must be an object');
  if (!isNonEmptyString(task.procedureName)) throw new TypeError('event.task.procedureName must be a non-empty string');
  if (!isNonEmptyString(task.findingText)) throw new TypeError('event.task.findingText must be a non-empty string');
  return { procedureName: task.procedureName, findingText: task.findingText };
}
function normalizeExemplars(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new TypeError('event.exemplars must be an array');
  return list.map(item => {
    if (!isPlainObject(item)) throw new TypeError('each exemplar must be an object');
    if (item.id !== undefined && typeof item.id !== 'string') throw new TypeError('exemplar.id must be a string when provided');
    if (!isNonEmptyString(item.text)) throw new TypeError('exemplar.text must be a non-empty string');
    return { id: item.id ?? null, text: item.text };
  });
}
function normalizeMessages(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new TypeError('event.messages must be an array');
  return list.map(item => {
    if (!isPlainObject(item)) throw new TypeError('each message must be an object');
    const role = normalizeRole(item.role);
    if (!role) throw new TypeError('message.role must be radiologist or reviewer');
    if (!isNonEmptyString(item.text)) throw new TypeError('message.text must be a non-empty string');
    return { role, text: item.text };
  });
}
function normalizeEvent(event) {
  if (!isPlainObject(event)) throw new TypeError('event must be an object');
  if (!Number.isInteger(event.round) || event.round < 1) throw new TypeError('event.round must be a positive integer');
  if (event.controlEnabled !== undefined && typeof event.controlEnabled !== 'boolean') throw new TypeError('event.controlEnabled must be a boolean when provided');
  const task = normalizeTask(event.task);
  const exemplars = normalizeExemplars(event.exemplars);
  const messages = normalizeMessages(event.messages);
  if (event.round === 1) {
    if (!isNonEmptyString(event.initialDraft)) throw new TypeError('event.initialDraft must be a non-empty string on round 1');
  } else {
    if (messages.length === 0) throw new TypeError('event.messages must contain at least one message after round 1');
    if (event.initialDraft !== undefined && typeof event.initialDraft !== 'string') throw new TypeError('event.initialDraft must be a string when provided');
  }
  return {
    round: event.round,
    task,
    exemplars,
    initialDraft: event.initialDraft,
    messages,
    controlEnabled: event.controlEnabled
  };
}
export function processWindowEvent(previousState, event, options = {}) {
  if (previousState !== null && previousState !== undefined && !isPlainObject(previousState)) throw new TypeError('previousState must be an object or null');
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (options.controlEnabled !== undefined && typeof options.controlEnabled !== 'boolean') throw new TypeError('options.controlEnabled must be a boolean when provided');
  const normalized = normalizeEvent(event);
  const isNewCycle = normalized.round === 1;
  const previous = isNewCycle ? null : (previousState ?? null);
  if (previous !== null && normalized.round < previous.round) throw new Error('event.round must not decrease within the same cycle');
  let controlOn = true;
  if (normalized.controlEnabled !== undefined) controlOn = normalized.controlEnabled;
  else if (options.controlEnabled !== undefined) controlOn = options.controlEnabled;
  else if (previousState !== null && previousState !== undefined && typeof previousState.controlEnabled === 'boolean') controlOn = previousState.controlEnabled;
  let exemplars = [];
  if (previous !== null && Array.isArray(previous.exemplars)) {
    for (const item of previous.exemplars) {
      if (isPlainObject(item) && typeof item.text === 'string') exemplars.push({ id: item.id ?? null, text: item.text });
    }
  }
  if (normalized.exemplars.length > 0) {
    if (isNewCycle) exemplars = normalized.exemplars.map(item => ({ id: item.id, text: item.text }));
    else exemplars = exemplars.concat(normalized.exemplars.map(item => ({ id: item.id, text: item.text })));
  }
  let initialDraft = null;
  if (isNewCycle) initialDraft = normalized.initialDraft;
  else if (previous !== null) initialDraft = previous.initialDraft ?? null;
  let rounds = [];
  if (previous !== null && Array.isArray(previous.commRounds)) {
    for (const group of previous.commRounds) {
      if (isPlainObject(group) && Number.isInteger(group.round) && Array.isArray(group.messages)) {
        const copiedMessages = [];
        for (const message of group.messages) {
          if (isPlainObject(message) && typeof message.text === 'string') copiedMessages.push({ role: message.role, text: message.text });
        }
        rounds.push({ round: group.round, messages: copiedMessages });
      }
    }
  }
  if (normalized.messages.length > 0) {
    const group = { round: normalized.round, messages: normalized.messages.map(message => ({ role: message.role, text: message.text })) };
    const index = rounds.findIndex(item => item.round === normalized.round);
    if (index >= 0) rounds[index] = group;
    else rounds.push(group);
  }
  if (controlOn && normalized.round > 1) {
    exemplars = [];
    initialDraft = null;
    rounds = rounds.filter(group => group.round === normalized.round);
  }
  return {
    controlEnabled: controlOn,
    round: normalized.round,
    task: normalized.task,
    exemplars,
    initialDraft,
    commRounds: rounds
  };
}
function windowHeader(state, subject) {
  return `[agent-memory-window-control | ${subject} | round=${state.round} | control=${state.controlEnabled ? 'on' : 'off'}]`;
}
function taskBlock(state) {
  return 'Task procedure: ' + state.task.procedureName + NL + 'Task finding: ' + state.task.findingText;
}
function exemplarBlock(list) {
  if (!Array.isArray(list) || list.length === 0) return 'Exemplar reports:' + NL + '(none)';
  const lines = list.map(item => `- ${item.id ? `[${item.id}] ` : ''}${item.text}`);
  return 'Exemplar reports:' + NL + lines.join(NL);
}
function allMessagesBlock(state) {
  const groups = Array.isArray(state.commRounds) ? state.commRounds : [];
  const lines = [];
  for (const group of groups) {
    if (!isPlainObject(group) || !Array.isArray(group.messages)) continue;
    for (const message of group.messages) {
      lines.push(`- [round ${group.round}] [${message.role}] ${message.text}`);
    }
  }
  return 'All retained messages:' + NL + (lines.length ? lines.join(NL) : '(none)');
}
function lastMessagesBlock(state) {
  const groups = Array.isArray(state.commRounds) ? state.commRounds : [];
  const lines = [];
  for (const group of groups) {
    if (!isPlainObject(group) || group.round !== state.round || !Array.isArray(group.messages)) continue;
    for (const message of group.messages) {
      lines.push(`- [${message.role}] ${message.text}`);
    }
  }
  return 'Last-round messages:' + NL + (lines.length ? lines.join(NL) : '(none)');
}
function formatAllState(state, subject) {
  const blocks = [windowHeader(state, subject), taskBlock(state), exemplarBlock(state.exemplars)];
  if (state.initialDraft) blocks.push('Initial impression:' + NL + state.initialDraft);
  blocks.push(allMessagesBlock(state));
  return blocks.join(NL + NL);
}
function formatRoleWindow(state, role) {
  if (!state.controlEnabled) return formatAllState(state, `role=${role}`);
  if (state.round === 1) {
    if (role === 'reviewer') return [windowHeader(state, 'role=reviewer'), taskBlock(state), 'Initial impression:' + NL + (state.initialDraft ?? '(missing)')].join(NL + NL);
    return [windowHeader(state, 'role=radiologist'), taskBlock(state), exemplarBlock(state.exemplars)].join(NL + NL);
  }
  return [windowHeader(state, `role=${role}`), taskBlock(state), lastMessagesBlock(state)].join(NL + NL);
}
export function formatPromptWindow(state, role) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const knownRole = normalizeRole(role);
  if (knownRole) return formatRoleWindow(state, knownRole);
  if (!state.controlEnabled) return formatAllState(state, 'roles=radiologist,reviewer');
  if (state.round === 1) return formatRoleWindow(state, 'radiologist') + NL + NL + formatRoleWindow(state, 'reviewer');
  return [windowHeader(state, 'roles=radiologist,reviewer'), taskBlock(state), lastMessagesBlock(state)].join(NL + NL);
}
function resolveAssembleSessionId(assembleCtx) {
  if (!isPlainObject(assembleCtx)) return undefined;
  const candidates = [
    assembleCtx.sessionId,
    isPlainObject(assembleCtx.session) ? assembleCtx.session.id : assembleCtx.session,
    isPlainObject(assembleCtx.session) ? assembleCtx.session.sessionId : undefined,
    isPlainObject(assembleCtx.agent) && isPlainObject(assembleCtx.agent.session) ? assembleCtx.agent.session.id : undefined,
    isPlainObject(assembleCtx.agent) ? assembleCtx.agent.sessionId : undefined,
    isPlainObject(assembleCtx.ctx) && isPlainObject(assembleCtx.ctx.session) ? assembleCtx.ctx.session.id : undefined
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}
function resolveAssembleRole(assembleCtx) {
  if (!isPlainObject(assembleCtx)) return null;
  const agent = isPlainObject(assembleCtx.agent) ? assembleCtx.agent : null;
  const raw = assembleCtx.role ?? (agent ? agent.role : undefined) ?? (agent ? agent.name : undefined) ?? assembleCtx.agentId;
  return normalizeRole(raw);
}
function resolveToolSessionId(exec) {
  if (!isPlainObject(exec)) return undefined;
  const session = isPlainObject(exec.agent) ? exec.agent.session : undefined;
  const candidates = [
    session,
    isPlainObject(session) ? session.id : undefined,
    isPlainObject(session) ? session.sessionId : undefined
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}
function extractSyntheticEvent(event) {
  if (!isPlainObject(event)) return null;
  const eventType = event.type ?? event.kind ?? event.name;
  if (eventType === 'agent-memory-window-control/event' || eventType === 'agent-memory-window-control') {
    if (isPlainObject(event.event)) return event.event;
    if (isPlainObject(event.payload)) return event.payload;
    if (isPlainObject(event.data)) return event.data;
    return event;
  }
  if (isPlainObject(event.agentMemoryWindowControl)) return event.agentMemoryWindowControl;
  return null;
}
function resolveEventSessionId(session, event, payload) {
  const candidates = [
    isPlainObject(session) ? session.id : session,
    isPlainObject(session) ? session.sessionId : undefined,
    isPlainObject(event) ? event.sessionId : undefined,
    isPlainObject(event) && isPlainObject(event.session) ? event.session.id : undefined,
    isPlainObject(payload) ? payload.sessionId : undefined
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate;
  }
  return undefined;
}
export function apply(ctx, config = {}) {
  const configControl = config?.controlEnabled;
  if (configControl !== undefined && typeof configControl !== 'boolean') throw new TypeError('agent-memory-window-control: config.controlEnabled must be a boolean when provided');
  const states = new Map();
  const readState = (sessionId) => states.get(sessionId ?? DEFAULT_SESSION_KEY);
  const writeState = (sessionId, state) => { states.set(sessionId ?? DEFAULT_SESSION_KEY, state); };
  ctx.on('session/event', (...args) => {
    try {
      let session;
      let event;
      if (args.length >= 2) {
        session = args[0];
        event = args[1];
      } else {
        const arg = args[0];
        if (isPlainObject(arg) && arg.event !== undefined) {
          session = arg.session;
          event = arg.event;
        } else {
          event = arg;
          session = isPlainObject(arg) ? arg.session : undefined;
        }
      }
      const payload = extractSyntheticEvent(event);
      if (!payload) return;
      const sessionId = resolveEventSessionId(session, event, payload);
      const next = processWindowEvent(readState(sessionId), payload, { controlEnabled: configControl });
      writeState(sessionId, next);
    } catch {
      return;
    }
  });
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: 800,
    text: (assembleCtx) => {
      const sessionId = resolveAssembleSessionId(assembleCtx);
      const state = readState(sessionId);
      if (!state) return '';
      return formatPromptWindow(state, resolveAssembleRole(assembleCtx));
    }
  });
  ctx.tools.register({
    name: controlToolName,
    description: 'Update the synthetic per-session memory window. Round 1 requires task and initialDraft and may include exemplars; later rounds require task and at least one message. controlEnabled toggles the synthetic switch. Synthetic events only; no clinical judgment or real records.',
    parameters: {
      type: 'object',
      properties: {
        event: {
          type: 'object',
          properties: {
            round: { type: 'integer', minimum: 1 },
            task: {
              type: 'object',
              properties: {
                procedureName: { type: 'string' },
                findingText: { type: 'string' }
              },
              required: ['procedureName', 'findingText']
            },
            exemplars: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  text: { type: 'string' }
                },
                required: ['text']
              }
            },
            initialDraft: { type: 'string' },
            messages: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  role: { type: 'string', enum: ['radiologist', 'reviewer'] },
                  text: { type: 'string' }
                },
                required: ['role', 'text']
              }
            },
            controlEnabled: { type: 'boolean' }
          },
          required: ['round', 'task']
        }
      },
      required: ['event']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const sessionId = resolveToolSessionId(exec);
      const next = processWindowEvent(readState(sessionId), args?.event, { controlEnabled: configControl });
      writeState(sessionId, next);
      return {
        applied: true,
        session: sessionId ?? 'default',
        controlEnabled: next.controlEnabled,
        round: next.round,
        windows: {
          radiologist: formatPromptWindow(next, 'radiologist'),
          reviewer: formatPromptWindow(next, 'reviewer')
        }
      };
    }
  });
}