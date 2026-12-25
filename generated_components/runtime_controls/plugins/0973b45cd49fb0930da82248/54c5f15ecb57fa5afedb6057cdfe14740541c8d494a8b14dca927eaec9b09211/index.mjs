// LOCKED: false
export const name = 'intra-case-memory-policy';
export const inject = ['systemPrompt', 'tools'];

export const MAX_ATTEMPTS = 3;
export const DEFAULT_SCOPE = '__default__';
export const MEMORY_CONFIG_KEY = 'intraCaseMemory';

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateAttempt(attempt) {
  let raw = attempt;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (_error) {
      return { ok: false, reason: 'attempt must be valid JSON' };
    }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'attempt must be an object' };
  }
  let copy;
  try {
    const serialized = JSON.stringify(raw);
    if (typeof serialized !== 'string') {
      return { ok: false, reason: 'attempt must be JSON-serializable' };
    }
    copy = JSON.parse(serialized);
  } catch (_error) {
    return { ok: false, reason: 'attempt must be JSON-serializable' };
  }
  if (copy.attemptId !== undefined && !nonEmptyString(copy.attemptId)) {
    return { ok: false, reason: 'attemptId must be a non-empty string when present' };
  }
  if (!Array.isArray(copy.priorityChanges) && !isPlainObject(copy.priorityChanges)) {
    return { ok: false, reason: 'priorityChanges must be an array or object' };
  }
  if (!Array.isArray(copy.dvhMetrics) && !isPlainObject(copy.dvhMetrics)) {
    return { ok: false, reason: 'dvhMetrics must be an array or object' };
  }
  if (!Array.isArray(copy.failedOrNearFailedGoals) && !isPlainObject(copy.failedOrNearFailedGoals)) {
    return { ok: false, reason: 'failedOrNearFailedGoals must be an array or object' };
  }
  return { ok: true, attempt: copy };
}

export function validateConfig(config) {
  if (config === undefined || config === null) {
    return { ok: true, enabled: null };
  }
  if (!isPlainObject(config)) {
    return { ok: false, enabled: null, reason: 'config must be an object' };
  }
  if (!Object.prototype.hasOwnProperty.call(config, MEMORY_CONFIG_KEY)) {
    return { ok: true, enabled: null };
  }
  const value = config[MEMORY_CONFIG_KEY];
  if (typeof value !== 'boolean') {
    return { ok: false, enabled: null, reason: 'config.intraCaseMemory must be a boolean' };
  }
  return { ok: true, enabled: value };
}

export function createScopeState() {
  return { enabled: null, caseId: null, attempts: [] };
}

export function effectiveEnabled(state, configEnabled) {
  if (state && (state.enabled === true || state.enabled === false)) {
    return state.enabled;
  }
  if (configEnabled === true || configEnabled === false) {
    return configEnabled;
  }
  return null;
}

function readCaseId(value) {
  if (value === undefined || value === null) {
    return { ok: true, provided: false, value: null };
  }
  if (!nonEmptyString(value)) {
    return { ok: false, reason: 'caseId must be a non-empty string' };
  }
  return { ok: true, provided: true, value };
}

export function setEnabledState(state, enabled) {
  if (typeof enabled !== 'boolean') {
    return { ok: false, reason: 'enabled must be a boolean' };
  }
  const base = isPlainObject(state) ? state : createScopeState();
  return { ok: true, state: { ...base, enabled } };
}

export function resetState(state, caseId) {
  const base = isPlainObject(state) ? state : createScopeState();
  const parsed = readCaseId(caseId);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  return {
    ok: true,
    state: { ...base, caseId: parsed.provided ? parsed.value : null, attempts: [] }
  };
}

export function recordAttemptInState(state, caseId, attempt) {
  const base = isPlainObject(state) ? state : createScopeState();
  const parsed = readCaseId(caseId);
  if (!parsed.ok) {
    return { ok: false, reason: parsed.reason };
  }
  const validated = validateAttempt(attempt);
  if (!validated.ok) {
    return { ok: false, reason: validated.reason };
  }
  let nextCaseId = base.caseId ?? null;
  let attempts = Array.isArray(base.attempts) ? base.attempts : [];
  if (parsed.provided) {
    if (nextCaseId === null) {
      nextCaseId = parsed.value;
    } else if (nextCaseId !== parsed.value) {
      nextCaseId = parsed.value;
      attempts = [];
    }
  }
  if (!nonEmptyString(nextCaseId)) {
    return { ok: false, reason: 'caseId is required when no active case exists' };
  }
  return {
    ok: true,
    state: { ...base, caseId: nextCaseId, attempts: attempts.concat([validated.attempt]) },
    attempt: validated.attempt
  };
}

export function selectLatestAttempts(attempts) {
  if (!Array.isArray(attempts)) {
    return [];
  }
  return attempts.slice(-MAX_ATTEMPTS);
}

export function renderMemoryPrompt(state, configEnabled) {
  const effective = effectiveEnabled(state, configEnabled);
  if (effective !== true) {
    return '';
  }
  const latest = selectLatestAttempts(state ? state.attempts : null);
  if (latest.length === 0) {
    return '';
  }
  const lines = latest.map((item) => JSON.stringify(item));
  return [
    '[intra-case-memory]',
    'Recent prior attempts from the same case (most recent up to three):',
    ...lines
  ].join('\n');
}

export function publicMemoryState(state, configEnabled) {
  const base = isPlainObject(state) ? state : createScopeState();
  const effective = effectiveEnabled(base, configEnabled);
  const attempts = Array.isArray(base.attempts) ? base.attempts : [];
  return {
    settingKnown: effective !== null,
    enabled: effective === true,
    caseId: base.caseId ?? null,
    attemptCount: attempts.length,
    attempts,
    latestAttempts: effective === true ? selectLatestAttempts(attempts) : []
  };
}

export function applyMemoryAction(state, action, input, configEnabled, defaultCaseId) {
  const base = isPlainObject(state) ? state : createScopeState();
  const args = isPlainObject(input) ? input : {};
  if (action === 'set') {
    const result = setEnabledState(base, args.enabled);
    return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason, state: base };
  }
  if (action === 'reset') {
    const result = resetState(base, args.caseId);
    return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason, state: base };
  }
  if (action === 'record') {
    let caseId = args.caseId;
    if (caseId === undefined || caseId === null) {
      caseId = base.caseId ?? defaultCaseId;
    }
    const result = recordAttemptInState(base, caseId, args.attempt);
    return result.ok ? { ok: true, state: result.state } : { ok: false, reason: result.reason, state: base };
  }
  if (action === 'state') {
    return { ok: true, state: base };
  }
  return { ok: false, reason: 'unknown action', state: base };
}

function firstString(values) {
  for (const value of values) {
    if (nonEmptyString(value)) {
      return value;
    }
  }
  return null;
}

export function resolveToolScope(exec) {
  return firstString([
    exec ? exec.agent ? exec.agent.session ? exec.agent.session.id : null : null : null,
    exec && exec.agent ? exec.agent.sessionId : null,
    exec ? exec.agent ? exec.agent.session ? exec.agent.session.sessionId : null : null : null
  ]) ?? DEFAULT_SCOPE;
}

export function resolveAssemblyScope(assembleCtx) {
  const session = assembleCtx ? assembleCtx.session : null;
  const agentSession = assembleCtx && assembleCtx.agent ? assembleCtx.agent.session : null;
  const context = assembleCtx ? assembleCtx.context : null;
  const nested = assembleCtx ? assembleCtx.ctx : null;
  return firstString([
    assembleCtx ? assembleCtx.sessionId : null,
    typeof session === 'string' ? session : null,
    session ? session.id : null,
    session ? session.sessionId : null,
    agentSession ? agentSession.id : null,
    agentSession ? agentSession.sessionId : null,
    assembleCtx && assembleCtx.agent ? assembleCtx.agent.sessionId : null,
    context ? context.sessionId : null,
    context && context.session ? context.session.id : null,
    nested && nested.session ? nested.session.id : null
  ]) ?? DEFAULT_SCOPE;
}

export function apply(ctx, config = {}) {
  const configInfo = validateConfig(config);
  const configEnabled = configInfo.ok ? configInfo.enabled : null;
  const configError = configInfo.ok ? null : configInfo.reason;
  const states = new Map();

  function withConfigError(reason) {
    return configError ? reason + ' (' + configError + ')' : reason;
  }

  ctx.tools.register({
    name: 'intraCaseMemory',
    description: 'Maintains synthetic intra-case memory for the current host session. Actions: set (enabled boolean), reset (optional caseId boundary), record (attempt), state. Does not perform clinical judgement.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'reset', 'record', 'state'] },
        enabled: { type: 'boolean' },
        caseId: { type: 'string' },
        attempt: {
          type: 'object',
          properties: {
            attemptId: { type: 'string' },
            priorityChanges: {},
            dvhMetrics: {},
            failedOrNearFailedGoals: {}
          },
          required: ['priorityChanges', 'dvhMetrics', 'failedOrNearFailedGoals']
        }
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const action = args.action;
      if (action !== 'set' && action !== 'reset' && action !== 'record' && action !== 'state') {
        throw new Error('invalid action');
      }
      if (action === 'set' && typeof args.enabled !== 'boolean') {
        throw new Error('enabled boolean is required for set');
      }
      if (action === 'record' && !isPlainObject(args.attempt)) {
        throw new Error('attempt object is required for record');
      }
      const scope = resolveToolScope(exec);
      const current = states.get(scope) ?? createScopeState();
      const result = applyMemoryAction(current, action, args, configEnabled, scope);
      if (result.ok) {
        if (result.state !== current) {
          states.set(scope, result.state);
        }
        const value = {
          ok: true,
          action,
          memory: publicMemoryState(result.state, configEnabled)
        };
        if (configError) {
          value.configError = configError;
        }
        return value;
      }
      const value = {
        ok: false,
        action,
        reason: withConfigError(result.reason),
        memory: publicMemoryState(current, configEnabled)
      };
      if (configError) {
        value.configError = configError;
      }
      return value;
    }
  });

  ctx.systemPrompt.section({
    name: 'intraCaseMemoryPolicy-latestAttempts',
    order: 640,
    text: (assembleCtx) => {
      const scope = resolveAssemblyScope(assembleCtx);
      const state = states.get(scope);
      if (!state) {
        return '';
      }
      return renderMemoryPrompt(state, configEnabled);
    }
  });

  ctx.effect(() => () => {
    states.clear();
  });
}