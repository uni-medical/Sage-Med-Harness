// LOCKED: false
export const name = 'memory-access-gate';
export const inject = ['systemPrompt', 'tools'];

export const DEFAULT_SESSION_KEY = 'default';

export function createSessionState() {
  return {
    flag: null,
    memory: [],
    pendingRequest: null,
    trace: null,
  };
}

export function normalizeFlag(flag) {
  return flag === 'enable' || flag === 'remove' ? flag : null;
}

export function isGateRequest(request) {
  return !!request
    && typeof request === 'object'
    && (request.kind === 'plan' || request.kind === 'team-assembly');
}

export function resolveSessionKey(source) {
  if (typeof source === 'string' && source.trim() !== '') return source.trim();
  if (!source || typeof source !== 'object') return DEFAULT_SESSION_KEY;
  const candidates = [
    source.sessionId,
    source.session?.id,
    source.session?.sessionId,
    source.agent?.session?.id,
    source.agent?.sessionId,
    source.context?.sessionId,
    source.context?.session?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return DEFAULT_SESSION_KEY;
}

export function buildMemoryText(memory) {
  if (!Array.isArray(memory)) return '';
  const toolConclusions = [];
  const edvResults = [];
  for (const entry of memory) {
    if (!entry || typeof entry.text !== 'string') continue;
    if (entry.kind === 'tool-conclusion') toolConclusions.push(entry.text);
    else if (entry.kind === 'edv-validation') edvResults.push(entry.text);
  }
  const parts = [];
  if (toolConclusions.length > 0) {
    parts.push(`Prior tool conclusions:\n${toolConclusions.map((text) => `- ${text}`).join('\n')}`);
  }
  if (edvResults.length > 0) {
    parts.push(`EDV validation results:\n${edvResults.map((text) => `- ${text}`).join('\n')}`);
  }
  if (parts.length === 0) return '';
  return `[memoryAccessGate accumulated reasoning memory]\n${parts.join('\n')}`;
}

function validMemory(memory) {
  if (!Array.isArray(memory)) return [];
  return memory.filter((entry) => !!entry
    && typeof entry === 'object'
    && (entry.kind === 'tool-conclusion' || entry.kind === 'edv-validation')
    && typeof entry.text === 'string'
    && entry.text.trim() !== '');
}

export function evaluateMemoryGate(input = {}) {
  const gateEnabled = input.gateEnabled !== false;
  const request = input.request;
  const memory = validMemory(input.memory);
  if (!isGateRequest(request)) {
    return {
      applies: false,
      inject: false,
      read: false,
      blocked: false,
      completed: false,
      text: '',
      reason: 'no-plan-or-team-assembly-request',
    };
  }
  if (!gateEnabled) {
    const hasMemory = memory.length > 0;
    return {
      applies: true,
      gateEnabled: false,
      inject: hasMemory,
      read: hasMemory,
      blocked: false,
      completed: true,
      text: hasMemory ? buildMemoryText(memory) : '',
    };
  }
  const normalizedFlag = normalizeFlag(input.flag);
  if (normalizedFlag === 'enable') {
    const hasMemory = memory.length > 0;
    return {
      applies: true,
      gateEnabled: true,
      inject: hasMemory,
      read: hasMemory,
      blocked: false,
      completed: true,
      text: hasMemory ? buildMemoryText(memory) : '',
    };
  }
  if (normalizedFlag === 'remove') {
    return {
      applies: true,
      gateEnabled: true,
      inject: false,
      read: false,
      blocked: true,
      completed: true,
      text: '',
    };
  }
  return {
    applies: true,
    gateEnabled: true,
    inject: false,
    read: false,
    blocked: true,
    completed: true,
    text: '',
    missingFlag: true,
    reason: 'memory flag must be enable or remove',
  };
}

export function runMemoryGateAssembly(state, gateEnabled = true) {
  const current = state && typeof state === 'object' ? state : createSessionState();
  if (!isGateRequest(current.pendingRequest)) {
    return { state: current, text: '', trace: current.trace ?? null, applies: false };
  }
  const gate = evaluateMemoryGate({
    gateEnabled: gateEnabled !== false,
    flag: current.flag,
    request: current.pendingRequest,
    memory: current.memory,
  });
  const trace = {
    requestId: typeof current.pendingRequest.id === 'string' ? current.pendingRequest.id : '',
    kind: current.pendingRequest.kind,
    flag: current.flag,
    gateEnabled: gateEnabled !== false,
    applies: gate.applies,
    injected: gate.inject,
    read: gate.read,
    blocked: gate.blocked,
    completed: gate.completed,
    missingFlag: gate.missingFlag === true,
  };
  const nextState = { ...current, pendingRequest: null, trace };
  return { state: nextState, text: gate.text, trace, applies: gate.applies };
}

function readMemoryArg(raw) {
  if (!Array.isArray(raw)) throw new Error('memory must be an array');
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object') throw new Error(`memory[${index}] must be an object`);
    if (entry.kind !== 'tool-conclusion' && entry.kind !== 'edv-validation') {
      throw new Error(`memory[${index}].kind must be tool-conclusion or edv-validation`);
    }
    if (typeof entry.text !== 'string' || entry.text.trim() === '') {
      throw new Error(`memory[${index}].text must be a non-empty string`);
    }
    return { kind: entry.kind, text: entry.text };
  });
}

function sessionIdFromTool(args, exec) {
  if (typeof args?.sessionId === 'string' && args.sessionId.trim() !== '') return args.sessionId.trim();
  const agentSessionId = exec?.agent?.session?.id;
  if (typeof agentSessionId === 'string' && agentSessionId.trim() !== '') return agentSessionId.trim();
  return DEFAULT_SESSION_KEY;
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const sectionOrder = typeof config?.sectionOrder === 'number' && config.sectionOrder > 0 ? config.sectionOrder : 50;

  const getState = (sessionKey) => {
    const existing = states.get(sessionKey);
    if (existing) return existing;
    const created = createSessionState();
    states.set(sessionKey, created);
    return created;
  };

  ctx.systemPrompt.section({
    name: 'memory-access-gate-memory',
    order: sectionOrder,
    text: (assembleCtx) => {
      const sessionKey = resolveSessionKey(assembleCtx);
      const state = getState(sessionKey);
      const result = runMemoryGateAssembly(state, true);
      if (result.state !== state) states.set(sessionKey, result.state);
      return result.text;
    },
  });

  ctx.tools.register({
    name: 'memory-access-gate-control',
    description: 'Configure synthetic reasoning memory and memory flag, issue a plan/team-assembly request, and inspect the memory-access gate trace.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['configure', 'request', 'inspect', 'clear'] },
        sessionId: { type: 'string' },
        flag: { type: 'string', enum: ['enable', 'remove'] },
        memory: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['tool-conclusion', 'edv-validation'] },
              text: { type: 'string' },
            },
            required: ['kind', 'text'],
          },
        },
        requestId: { type: 'string' },
        kind: { type: 'string', enum: ['plan', 'team-assembly'] },
      },
      required: ['action'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const sessionId = sessionIdFromTool(args, exec);
      const action = args?.action;
      if (action === 'configure') {
        if (args.flag !== 'enable' && args.flag !== 'remove') {
          throw new Error('configure requires flag enable or remove');
        }
        const current = getState(sessionId);
        const memory = args.memory === undefined ? current.memory : readMemoryArg(args.memory);
        const next = { ...current, flag: args.flag, memory };
        states.set(sessionId, next);
        return { ok: true, sessionId, flag: next.flag, memoryCount: next.memory.length };
      }
      if (action === 'request') {
        if (typeof args.requestId !== 'string' || args.requestId.trim() === '') {
          throw new Error('request requires a non-empty requestId');
        }
        if (!isGateRequest({ kind: args.kind })) {
          throw new Error('request kind must be plan or team-assembly');
        }
        const current = getState(sessionId);
        const pendingRequest = { id: args.requestId, kind: args.kind };
        const next = { ...current, pendingRequest, trace: null };
        states.set(sessionId, next);
        return { ok: true, sessionId, pendingRequest };
      }
      if (action === 'inspect') {
        const current = getState(sessionId);
        return {
          ok: true,
          sessionId,
          gateEnabled: true,
          flag: current.flag,
          memoryCount: current.memory.length,
          pendingRequest: current.pendingRequest,
          trace: current.trace,
        };
      }
      if (action === 'clear') {
        states.delete(sessionId);
        return { ok: true, sessionId, cleared: true };
      }
      throw new Error('unknown action');
    },
  });

  ctx.effect(() => {
    return () => {
      states.clear();
    };
  });
}