// LOCKED: false
export const name = 'guard-versioned-state-writes';
export const inject = ['tools'];
export const writeToolName = 'medVersionGuardWriteState';
export const readToolName = 'medVersionGuardReadState';
export const checkToolName = 'medVersionGuardCheckWrite';

function isVersion(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseArguments(raw) {
  if (typeof raw === 'string') {
    try {
      const object = JSON.parse(raw);
      if (object !== null && typeof object === 'object' && !Array.isArray(object)) {
        return { ok: true, value: object };
      }
      return { ok: false, reason: 'arguments are not an object' };
    } catch {
      return { ok: false, reason: 'arguments are not valid JSON' };
    }
  }
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, value: raw };
  }
  return { ok: false, reason: 'arguments are not an object' };
}

function validateWriteRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    return { ok: false, reason: 'write request must be an object' };
  }
  if (!isVersion(request.baseVersion)) {
    return { ok: false, reason: 'baseVersion must be a non-negative integer' };
  }
  if (request.state === null || typeof request.state !== 'object' || Array.isArray(request.state)) {
    return { ok: false, reason: 'state must be an object' };
  }
  return { ok: true, value: { baseVersion: request.baseVersion, state: request.state } };
}

function parseWriteRequest(raw) {
  const argsFromRaw = parseArguments(raw);
  if (!argsFromRaw.ok) return argsFromRaw;
  return validateWriteRequest(argsFromRaw.value);
}

export function checkBaseVersion(currentVersion, baseVersion) {
  if (!isVersion(currentVersion) || !isVersion(baseVersion)) {
    return {
      decision: 'reject',
      code: 'invalid-version',
      reason: 'current and base versions must be non-negative integers',
    };
  }
  if (baseVersion === currentVersion) {
    return { decision: 'accept' };
  }
  if (baseVersion < currentVersion) {
    return {
      decision: 'reject',
      code: 'older-base-version',
      reason: `base version ${baseVersion} is older than current version ${currentVersion}`,
    };
  }
  return {
    decision: 'reject',
    code: 'newer-base-version',
    reason: `base version ${baseVersion} is newer than current version ${currentVersion}`,
  };
}

export function applyWriteTransition(current, write) {
  return {
    version: write.baseVersion + 1,
    state: write.state,
  };
}

function stateKeyFromExec(exec) {
  const agent = exec?.agent;
  if (agent !== null && agent !== undefined) {
    const agentId = agent.id;
    if (typeof agentId !== 'string' || agentId.trim().length === 0) {
      return null;
    }
  }
  return 'medVersionGuard/shared-state';
}

function entryOf(states, key) {
  const found = states.get(key);
  return found === undefined ? { version: 0, state: null } : found;
}

function renderOutput(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

export function apply(ctx, config = {}) {
  void config;
  const states = new Map();
  if (typeof ctx.tools.guard !== 'function') {
    throw new Error('medVersionGuard: tool guard API is unavailable');
  }
  const disposeGuard = ctx.tools.guard((exec) => {
    if (exec === null || exec === undefined || exec.name !== writeToolName) {
      return undefined;
    }
    try {
      const input = parseWriteRequest(exec.arguments);
      if (!input.ok) {
        return `medVersionGuard: invalid-write-request: ${input.reason}`;
      }
      const key = stateKeyFromExec(exec);
      if (key === null) {
        return 'medVersionGuard: session-id-unavailable';
      }
      const entry = entryOf(states, key);
      const gate = checkBaseVersion(entry.version, input.value.baseVersion);
      if (gate.decision !== 'accept') {
        return `medVersionGuard: ${gate.code}: ${gate.reason}`;
      }
      return undefined;
    } catch {
      return 'medVersionGuard: guard-error';
    }
  });

  ctx.tools.register({
    name: writeToolName,
    description: 'Accept a versioned write to the abstract per-session care state after the version guard.',
    parameters: {
      type: 'object',
      properties: {
        baseVersion: { type: 'integer', minimum: 0 },
        state: { type: 'object' },
      },
      required: ['baseVersion', 'state'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderOutput },
    execute: async (args, exec) => {
      const input = parseWriteRequest(args);
      if (!input.ok) {
        throw new Error(`medVersionGuard: invalid-write-request: ${input.reason}`);
      }
      const key = stateKeyFromExec(exec);
      if (key === null) {
        throw new Error('medVersionGuard: session-id-unavailable');
      }
      const current = entryOf(states, key);
      const next = applyWriteTransition(current, input.value);
      states.set(key, next);
      return { accepted: true, decision: 'accept', version: next.version, state: next.state };
    },
  });

  ctx.tools.register({
    name: checkToolName,
    description: 'Check whether a versioned write would be accepted against the current per-session state version, without modifying state.',
    parameters: {
      type: 'object',
      properties: {
        baseVersion: { type: 'integer', minimum: 0 },
        state: { type: 'object' },
      },
      required: ['baseVersion', 'state'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderOutput },
    execute: async (args, exec) => {
      const input = parseWriteRequest(args);
      if (!input.ok) {
        throw new Error(`medVersionGuard: invalid-write-request: ${input.reason}`);
      }
      const key = stateKeyFromExec(exec);
      if (key === null) {
        throw new Error('medVersionGuard: session-id-unavailable');
      }
      const entry = entryOf(states, key);
      const gate = checkBaseVersion(entry.version, input.value.baseVersion);
      if (gate.decision !== 'accept') {
        return { accepted: false, decision: gate.decision, code: gate.code, reason: gate.reason, currentVersion: entry.version };
      }
      return { accepted: true, decision: 'accept', code: 'current-base-version', reason: 'base version matches current state version', version: entry.version + 1 };
    },
  });

  ctx.tools.register({
    name: readToolName,
    description: 'Read the version and current value of the abstract per-session care state.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderOutput },
    execute: async (_args, exec) => {
      const key = stateKeyFromExec(exec);
      if (key === null) {
        throw new Error('medVersionGuard: session-id-unavailable');
      }
      const entry = entryOf(states, key);
      return { version: entry.version, state: entry.state };
    },
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    states.clear();
  });
}
