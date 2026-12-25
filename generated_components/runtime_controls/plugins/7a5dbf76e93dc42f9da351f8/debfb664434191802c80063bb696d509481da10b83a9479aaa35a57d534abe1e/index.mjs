// LOCKED: false
export const name = 'pre-execution-rule-review';
export const inject = ['tools'];

export const SERVICE_NAME = 'preExecutionRuleReviewGate';
export const DEFAULT_SESSION_KEY = '__default__';
export const GATE_REASON_PREFIX = 'pre-execution-rule-review: review required: ';
export const GATE_ERROR_PREFIX = 'pre-execution-rule-review: gate error: ';

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

export function canonJson(value) {
  if (value === undefined) throw new Error('value must be JSON-serializable');
  let text;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    throw new Error('value must be JSON-serializable: ' + (err?.message ?? 'stringify failed'));
  }
  if (typeof text !== 'string') throw new Error('value must be JSON-serializable');
  return JSON.parse(text);
}

function cloneRuleset(value) {
  if (!isObject(value)) throw new Error('ruleset must be a JSON object or array');
  return canonJson(value);
}

function snapshot(record) {
  return {
    rulesetId: record.rulesetId,
    version: record.version,
    status: record.status,
    reviewed: record.status === 'reviewed',
    ruleset: canonJson(record.ruleset),
    executionTools: record.executionTools === null ? null : record.executionTools.slice(),
    presentCount: record.presentCount,
    lastPresented: record.lastPresented === null ? null : canonJson(record.lastPresented),
  };
}

export function createGateState() {
  return { sessions: new Map() };
}

function normalizedSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : DEFAULT_SESSION_KEY;
}

export function getReviewState(state, sessionId = DEFAULT_SESSION_KEY) {
  const record = state.sessions.get(normalizedSessionId(sessionId));
  return record ? snapshot(record) : null;
}

export function registerRuleset(state, sessionId, ruleset, options = {}) {
  const sid = normalizedSessionId(sessionId);
  const savedRuleset = cloneRuleset(ruleset);
  let executionTools = null;
  if (options?.executionTools !== undefined) {
    if (!Array.isArray(options.executionTools) || options.executionTools.length === 0) {
      throw new Error('executionTools must be a non-empty array of tool names');
    }
    const uniqueNames = [];
    for (const toolName of options.executionTools) {
      if (typeof toolName !== 'string' || toolName.length === 0) {
        throw new Error('executionTools entries must be non-empty strings');
      }
      if (!uniqueNames.includes(toolName)) uniqueNames.push(toolName);
    }
    executionTools = uniqueNames;
  }
  const rulesetId = options?.rulesetId ?? globalThis.crypto.randomUUID();
  if (typeof rulesetId !== 'string' || rulesetId.length === 0) {
    throw new Error('rulesetId must be a non-empty string');
  }
  const record = {
    rulesetId,
    ruleset: savedRuleset,
    version: 0,
    status: 'pending-review',
    executionTools,
    presentCount: 0,
    lastPresented: null,
  };
  state.sessions.set(sid, record);
  return snapshot(record);
}

export function submitReview(state, sessionId, submission) {
  const sid = normalizedSessionId(sessionId);
  const record = state.sessions.get(sid);
  if (!record) throw new Error('no ruleset registered for review');
  if (record.status === 'reviewed') throw new Error('ruleset already reviewed');
  if (!isObject(submission) || Array.isArray(submission) || !Object.keys(submission).includes('ruleset')) {
    throw new Error('review submission must be an object with a ruleset field');
  }
  record.ruleset = cloneRuleset(submission.ruleset);
  record.version += 1;
  record.status = 'reviewed';
  return snapshot(record);
}

export function evaluateGate(state, sessionId, toolName, enabled = true) {
  const sid = normalizedSessionId(sessionId);
  const record = state.sessions.get(sid);
  if (!record) return { allow: true };
  if (enabled === false) return { allow: true };
  if (record.status === 'reviewed') return { allow: true };
  if (record.executionTools !== null) {
    if (typeof toolName === 'string' && toolName.length > 0 && !record.executionTools.includes(toolName)) {
      return { allow: true };
    }
  }
  const presented = {
    rulesetId: record.rulesetId,
    version: record.version,
    status: record.status,
    ruleset: canonJson(record.ruleset),
  };
  record.lastPresented = canonJson(presented);
  record.presentCount += 1;
  return { allow: false, reason: GATE_REASON_PREFIX + JSON.stringify(presented) };
}

export function sessionKeyFromExec(exec) {
  const session = exec?.agent?.session;
  const id = session?.id ?? session?.header?.id;
  return typeof id === 'string' && id.length > 0 ? id : DEFAULT_SESSION_KEY;
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false;
  const state = createGateState();
  const sidOf = (options) => {
    const id = options?.sessionId;
    return typeof id === 'string' && id.length > 0 ? id : DEFAULT_SESSION_KEY;
  };
  const service = {
    registerRuleset(ruleset, options = {}) {
      return registerRuleset(state, sidOf(options), ruleset, options);
    },
    submitReview(submission, options = {}) {
      return submitReview(state, sidOf(options), submission);
    },
    getCurrentRuleset(options = {}) {
      return getReviewState(state, sidOf(options));
    },
    clear(options = {}) {
      const sid = sidOf(options);
      state.sessions.delete(sid);
      return { cleared: sid };
    },
  };
  ctx.provide(SERVICE_NAME, service);
  let disposeGuard;
  if (enabled) {
    disposeGuard = ctx.tools.guard((exec) => {
      try {
        const checked = evaluateGate(state, sessionKeyFromExec(exec), exec?.name, true);
        return checked.allow ? undefined : checked.reason;
      } catch (err) {
        return GATE_ERROR_PREFIX + (err?.message ?? 'unknown');
      }
    });
  }
  ctx.effect(() => () => {
    state.sessions.clear();
    if (typeof disposeGuard === 'function') disposeGuard();
  });
  return undefined;
}
