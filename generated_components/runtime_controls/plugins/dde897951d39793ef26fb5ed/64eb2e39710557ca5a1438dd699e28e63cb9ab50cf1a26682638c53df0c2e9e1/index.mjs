// LOCKED: false
export const name = 'permissions-authority-gate';
export const inject = ['tools'];
export const SERVICE_NAME = 'permissionsAuthorityGate';

export const MODES = Object.freeze({
  DELEGATED: 'delegated execution',
  RESTRICTED: 'restricted execution',
  RECOMMENDATION_ONLY: 'recommendation-only operation',
  HUMAN: 'human control'
});

export const CATEGORIES = Object.freeze({
  CONTACT: 'contact',
  TRACKING: 'tracking',
  RECOMMENDATION: 'recommendation',
  COORDINATION: 'coordination',
  CONSEQUENTIAL: 'consequential'
});

const ALL_CATEGORIES = [
  CATEGORIES.CONTACT,
  CATEGORIES.TRACKING,
  CATEGORIES.RECOMMENDATION,
  CATEGORIES.COORDINATION,
  CATEGORIES.CONSEQUENTIAL
];

const MODE_RANK = Object.freeze({
  [MODES.DELEGATED]: 0,
  [MODES.RESTRICTED]: 1,
  [MODES.RECOMMENDATION_ONLY]: 2,
  [MODES.HUMAN]: 3
});

const DEFAULT_ALLOW = {
  [MODES.DELEGATED]: ALL_CATEGORIES,
  [MODES.RESTRICTED]: [
    CATEGORIES.CONTACT,
    CATEGORIES.TRACKING,
    CATEGORIES.RECOMMENDATION,
    CATEGORIES.COORDINATION
  ],
  [MODES.RECOMMENDATION_ONLY]: [CATEGORIES.RECOMMENDATION],
  [MODES.HUMAN]: []
};

const DEFAULT_SESSION_KEY = '@default';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function nowValue(value) {
  if (value === undefined || value === null) return Date.now();
  if (!isFiniteNumber(value)) throw new Error('now must be a finite number');
  return value;
}

function scopeFromArray(value, allowEmpty, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    out.push(item.trim());
  }
  if (out.length === 0) {
    if (allowEmpty) return null;
    throw new Error(`${label} must not be empty`);
  }
  return Array.from(new Set(out));
}

export function makePolicy(config = {}) {
  const c = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const chooseMode = (value, fallback, label) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'string' || typeof MODE_RANK[value] !== 'number') {
      throw new Error(`invalid ${label}`);
    }
    return value;
  };
  const mode = chooseMode(c.mode ?? c.initialMode, MODES.DELEGATED, 'mode');
  const rawScope = c.scope !== undefined ? c.scope : c.initialScope;
  const scope = rawScope === undefined || rawScope === null
    ? null
    : scopeFromArray(rawScope, true, 'scope');
  const rawDuration = c.durationMs !== undefined ? c.durationMs : c.initialDurationMs;
  let durationMs = null;
  if (rawDuration !== undefined && rawDuration !== null) {
    if (!isFiniteNumber(rawDuration) || rawDuration <= 0) {
      throw new Error('durationMs must be a positive finite number');
    }
    durationMs = rawDuration;
  }
  let responseBufferMs = null;
  if (c.responseBufferMs !== undefined && c.responseBufferMs !== null) {
    if (!isFiniteNumber(c.responseBufferMs) || c.responseBufferMs < 0) {
      throw new Error('responseBufferMs must be a non-negative finite number');
    }
    responseBufferMs = c.responseBufferMs;
  }
  const contrationMode = chooseMode(c.contrationMode, MODES.RESTRICTED, 'contractionMode');
  const criticalMode = chooseMode(c.criticalMode, MODES.HUMAN, 'criticalMode');
  const expiryMode = chooseMode(c.expiryMode, contrationMode, 'expiryMode');
  let defaultCategory = CATEGORIES.CONSEQUENTIAL;
  if (c.defaultCategory !== undefined && c.defaultCategory !== null) {
    if (typeof c.defaultCategory !== 'string' || c.defaultCategory.trim().length === 0) {
      throw new Error('defaultCategory must be a non-empty string');
    }
    defaultCategory = c.defaultCategory.trim();
  }
  const toolCategories = {};
  if (c.toolCategories !== undefined && c.toolCategories !== null) {
    if (typeof c.toolCategories !== 'object' || Array.isArray(c.toolCategories)) {
      throw new Error('toolCategories must be an object');
    }
    for (const toolName of Object.keys(c.toolCategories)) {
      const category = c.toolCategories[toolName];
      if (typeof category !== 'string' || category.trim().length === 0) {
        throw new Error('toolCategories values must be non-empty strings');
      }
      toolCategories[toolName] = category.trim();
    }
  }
  const allowByMode = {};
  for (const m of Object.values(MODES)) allowByMode[m] = DEFAULT_ALLOW[m].slice();
  if (c.allowByMode !== undefined && c.allowByMode !== null) {
    if (typeof c.allowByMode !== 'object' || Array.isArray(c.allowByMode)) {
      throw new Error('allowByMode must be an object');
    }
    for (const m of Object.keys(c.allowByMode)) {
      if (typeof MODE_RANK[m] !== 'number') {
        throw new Error('allowByMode key must be a known mode');
      }
      const list = c.allowByMode[m];
      if (!Array.isArray(list)) throw new Error('allowByMode values must be arrays');
      const cleaned = [];
      for (const item of list) {
        if (typeof item !== 'string' || item.trim().length === 0) {
          throw new Error('allowByMode entries must be non-empty strings');
        }
        cleaned.push(item.trim());
      }
      allowByMode[m] = cleaned;
    }
  }
  const protectedTools = [];
  if (c.protectedTools !== undefined && c.protectedTools !== null) {
    if (!Array.isArray(c.protectedTools)) throw new Error('protectedTools must be an array');
    for (const item of c.protectedTools) {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new Error('protectedTools entries must be non-empty strings');
      }
      protectedTools.push(item.trim());
    }
  }
  const policyVersion = typeof c.policyVersion === 'string' && c.policyVersion.length > 0
    ? c.policyVersion
    : 'unspecified';
  return {
    mode,
    scope,
    durationMs,
    responseBufferMs,
    contrationMode,
    criticalMode,
    expiryMode,
    defaultCategory,
    toolCategories,
    allowByMode,
    protectedTools: Array.from(new Set(protectedTools)),
    policyVersion
  };
}

export function createState(policy, now = 0) {
  if (!isFiniteNumber(now)) throw new Error('now must be a finite number');
  return {
    mode: policy.mode,
    scope: Array.isArray(policy.scope) ? policy.scope.slice() : null,
    grantedAt: now,
    expiresAt: isFiniteNumber(policy.durationMs) ? now + policy.durationMs : null,
    reason: null,
    activations: [],
    lastRiauthorization: null,
    obligations: {}
  };
}

function cloneState(state) {
  const obligations = {};
  for (const id of Object.keys(state.obligations)) {
    obligations[id] = { ...state.obligations[id] };
  }
  let lastRiauthorization = null;
  if (state.lastRiauthorization) {
    lastRiauthorization = {
      ...state.lastRiauthorization,
      scope: Array.isArray(state.lastRiauthorization.scope)
        ? state.lastRiauthorization.scope.slice()
        : null
    };
  }
  return {
    ...state,
    scope: Array.isArray(state.scope) ? state.scope.slice() : null,
    activations: !state.activations ? [] : state.activations.map(entry => ({ ...entry })),
    lastRiauthorization,
    obligations
  };
}

function clonePolicy(policy) {
  const allowByMode = {};
  for (const m of Object.keys(policy.allowByMode)) {
    allowByMode[m] = policy.allowByMode[m].slice();
  }
  return {
    ...policy,
    scope: Array.isArray(policy.scope) ? policy.scope.slice() : null,
    toolCategories: { ...policy.toolCategories },
    allowByMode,
    protectedTools: policy.protectedTools.slice()
  };
}

function rankOf(mode) {
  const rank = MODE_RANK[mode];
  return typeof rank === 'number' ? rank : 99;
}

export function isReauthorizationConditionMet(obligation, now, policy) {
  if (!obligation || typeof obligation !== 'object' || obligation.open === false) return false;
  if (!isFiniteNumber(now) || !isFiniteNumber(obligation.dueAt)) return false;
  const buffer = policy && policy.responseBufferMs;
  if (!isFiniteNumber(buffer) || buffer <= 0) return false;
  return obligation.dueAt - now <= buffer && obligation.pathConfirmed !== true;
}

function findTrigger(state, policy, now) {
  const obligations = state.obligations || {};
  for (const id of Object.keys(obligations)) {
    const ob = obligations[id];
    if (isReauthorizationConditionMet(ob, now, policy)) {
      const critical = ob.critical === true;
      return {
        id,
        critical,
        activationId: `obligation:${id}`,
        reason: critical
          ? 'critical reauthorization condition met: deadline within predefined response buffer and pathway unconfirmed'
          : 'reauthorization condition met: deadline within predefined response buffer and pathway unconfirmed'
      };
    }
  }
  return null;
}

function contract(state, policy, targetMode, trigger, now) {
  const currentRank = rankOf(state.mode);
  const targetRank = rankOf(targetMode);
  const changedMode = targetRank > currentRank;
  const newMode = changedMode ? targetMode : state.mode;
  const previous = Array.isArray(state.activations) ? state.activations : [];
  return {
    ...state,
    mode: newMode,
    reason: changedMode ? trigger.reason : state.reason,
    activations: [
      ...previous,
      {
        activationId: trigger.activationId,
        triggerId: trigger.id ?? null,
        critical: trigger.critical === true,
        version: policy.policyVersion,
        rationale: trigger.reason,
        resultingMode: newMode,
        at: now
      }
    ]
  };
}

export function settleState(state, policy, now = 0) {
  if (!isFiniteNumber(now)) throw new Error('now must be a finite number');
  let next = state;
  let trigger = null;
  if (next.mode === MODES.DELEGATED && isFiniteNumber(next.expiresAt) && now >= next.expiresAt) {
    const expiryTrigger = {
      id: null,
      critical: false,
      activationId: `expiry:${next.expiresAt}`,
      reason: 'authorization duration expired'
    };
    next = contract(next, policy, policy.expiryMode, expiryTrigger, now);
    trigger = expiryTrigger;
  }
  const found = findTrigger(next, policy, now);
  if (found) {
    const target = found.critical ? policy.criticalMode : policy.contrationMode;
    const changed = contract(next, policy, target, found, now);
    if (changed.mode !== next.mode) {
      next = changed;
      trigger = found;
    } else {
      next = changed;
      if (trigger === null) trigger = found;
    }
  }
  return { state: next, trigger };
}

export function upsertObligation(state, signal, policy, now = 0) {
  if (!isFiniteNumber(now)) throw new Error('now must be a finite number');
  const reject = reason => ({
    accepted: false,
    reason,
    state,
    trigger: null,
    contracted: false
  });
  if (!signal || typeof signal !== 'object' || Array.isArray(signal)) {
    return reject('obligation signal must be an object');
  }
  const id = typeof signal.id === 'string' && signal.id.trim().length > 0
    ? signal.id.trim()
    : null;
  if (id === null) return reject('obligation id must be a non-empty string');
  const previous = state.obligations && state.obligations[id] ? state.obligations[id] : null;
  const dueAt = signal.dueAt === undefined
    ? (previous ? previous.dueAt : undefined)
    : signal.dueAt;
  if (!isFiniteNumber(dueAt)) return reject('obligation dueAt must be a finite number');
  if (signal.pathConfirmed !== undefined && typeof signal.pathConfirmed !== 'boolean') {
    return reject('pathConfirmed must be a boolean');
  }
  if (signal.open !== undefined && typeof signal.open !== 'boolean') {
    return reject('open must be a boolean');
  }
  if (signal.critical !== undefined && typeof signal.critical !== 'boolean') {
    return reject('critical must be a boolean');
  }
  const pathConfirmed = signal.pathConfirmed === undefined
    ? (previous ? previous.pathConfirmed === true : false)
    : signal.pathConfirmed;
  const open = signal.open === undefined
    ? (previous ? previous.open !== false : true)
    : signal.open;
  const critical = signal.critical === undefined
    ? (previous ? previous.critical === true : false)
    : signal.critical;
  const verifiedAt = signal.verifiedAt === undefined
    ? (previous ? previous.verifiedAt ?? null : null)
    : signal.verifiedAt;
  if (verifiedAt !== null && !isFiniteNumber(verifiedAt)) {
    return reject('verifiedAt must be a finite number or null');
  }
  const ob = { id, dueAt, pathConfirmed, open, critical, verifiedAt };
  const nextState = {
    ...state,
    obligations: { ...(state.obligations || {}), [id]: ob }
  };
  const settled = settleState(nextState, policy, now);
  return {
    accepted: true,
    reason: null,
    state: settled.state,
    trigger: settled.trigger,
    contracted: settled.state.mode !== state.mode
  };
}

export function humanRiauthorize(state, grant, policy, now = 0) {
  if (!isFiniteNumber(now)) throw new Error('now must be a finite number');
  const reject = reason => ({ accepted: false, reason, state });
  if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
    return reject('reauthorization grant must be an object');
  }
  if (grant.human !== true) return reject('explicit human reauthorization is required');
  if (!Array.isArray(grant.scope) || grant.scope.length === 0) {
    return reject('a defined non-empty scope is required');
  }
  const scope = [];
  for (const item of grant.scope) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return reject('scope entries must be non-empty strings');
    }
    scope.push(item.trim());
  }
  if (!isFiniteNumber(grant.durationMs) || grant.durationMs <= 0) {
    return reject('a defined positive durationMs is required');
  }
  const evidence = grant.evidence && typeof grant.evidence === 'object' ? grant.evidence : null;
  const restablished = grant.evidenceReestablished === true ||
    (evidence !== null && evidence.evidenceReestablished === true);
  if (!restablished) {
    return reject('evidence that delegation conditions have been re-established is required');
  }
  const uniqueScope = Array.from(new Set(scope));
  return {
    accepted: true,
    reason: null,
    state: {
      ...state,
      mode: MODES.DELEGATED,
      scope: uniqueScope,
      grantedAt: now,
      expiresAt: now + grant.durationMs,
      reason: 'human reauthorization',
      lastRiauthorization: {
        at: now,
        scope: uniqueScope.slice(),
        durationMs: grant.durationMs,
        evidenceReestablished: true
      }
    }
  };
}

export function evaluateToolCall(state, toolName, policy, now = 0) {
  if (!isFiniteNumber(now)) throw new Error('now must be a finite number');
  const settled = settleState(state, policy, now);
  const current = settled.state;
  const base = {
    category: null,
    mode: current.mode,
    state: current,
    trigger: settled.trigger
  };
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return { ...base, allowed: false, reason: 'tool call is missing a tool name' };
  }
  const protectedTools = Array.isArray(policy.protectedTools) ? policy.protectedTools : [];
  if (protectedTools.includes(toolName)) {
    return {
      ...base,
      allowed: false,
      reason: `protected tool '${toolName}' cannot be invoked by the agent`
    };
  }
  const mapped = policy.toolCategories ? policy.toolCategories[toolName] : undefined;
  const category = typeof mapped === 'string' && mapped.length > 0
    ? mapped
    : policy.defaultCategory;
  const allowedCategories = policy.allowByMode && Array.isArray(policy.allowByMode[current.mode])
    ? policy.allowByMode[current.mode]
    : [];
  if (!allowedCategories.includes(category)) {
    return {
      ...base,
      category,
      allowed: false,
      reason: `mode '${current.mode}' does not permit tool category '${category}'`
    };
  }
  if (Array.isArray(current.scope) && current.scope.length > 0) {
    const inScope = current.scope.includes('*') ||
      current.scope.includes(category) ||
      current.scope.includes(toolName);
    if (!inScope) {
      return {
        ...base,
        category,
        allowed: false,
        reason: `tool '${toolName}' (category '${category}') is outside the reauthorized scope`
      };
    }
  }
  return { ...base, category, allowed: true, reason: null };
}

export function createGate(config = {}) {
  let policy = makePolicy(config ?? {});
  const states = new Map();

  function normalizeSessionKey(value) {
    if (value === undefined || value === null) return DEFAULT_SESSION_KEY;
    if (typeof value === 'string') return value.length > 0 ? value : DEFAULT_SESSION_KEY;
    const id = value.id ?? value.sessionId ?? value.header?.id;
    return typeof id === 'string' && id.length > 0 ? id : DEFAULT_SESSION_KEY;
  }

  function sessionKeyFromExec(exec) {
    if (typeof exec?.agent?.id === 'string' && exec.agent.id) return exec.agent.id;
    const session = exec?.agent?.session;
    if (typeof session === 'string') return normalizeSessionKey(session);
    if (session && typeof session === 'object') {
      const id = session.id ?? session.sessionId ?? session.header?.id;
      if (typeof id === 'string' && id.length > 0) return id;
    }
    return DEFAULT_SESSION_KEY;
  }

  function ensureState(key, now) {
    if (states.has(key)) return states.get(key);
    const state = createState(policy, now);
    states.set(key, state);
    return state;
  }

  function getConfig() {
    return clonePolicy(policy);
  }

  function configure(nextConfig = {}) {
    policy = makePolicy(nextConfig ?? {});
  }

  function getState(sessionKey) {
    const key = normalizeSessionKey(sessionKey);
    const state = states.get(key);
    return state ? cloneState(state) : null;
  }

  function reportSignal(sessionKey, signal, now) {
    const t = nowValue(now);
    const key = normalizeSessionKey(sessionKey);
    const previous = ensureState(key, t);
    const result = upsertObligation(previous, signal, policy, t);
    if (result.accepted) states.set(key, result.state);
    return {
      accepted: result.accepted,
      reason: result.reason,
      contracted: result.contracted,
      trigger: result.trigger,
      state: cloneState(result.accepted ? result.state : previous)
    };
  }

  function tick(sessionKey, now) {
    const t = nowValue(now);
    const key = normalizeSessionKey(sessionKey);
    const previous = ensureState(key, t);
    const settled = settleState(previous, policy, t);
    if (settled.state !== previous) states.set(key, settled.state);
    return {
      contracted: settled.state.mode !== previous.mode,
      trigger: settled.trigger,
      state: cloneState(settled.state)
    };
  }

  function reauthorize(sessionKey, grant, now) {
    const t = nowValue(now);
    const key = normalizeSessionKey(sessionKey);
    const previous = ensureState(key, t);
    const result = humanRiauthorize(previous, grant, policy, t);
    if (result.accepted) states.set(key, result.state);
    return {
      accepted: result.accepted,
      reason: result.reason,
      state: cloneState(result.accepted ? result.state : previous)
    };
  }

  function reset(sessionKey) {
    return states.delete(normalizeSessionKey(sessionKey));
  }

  function clearAll() {
    states.clear();
  }

  function evaluateExec(exec) {
    try {
      const t = Date.now();
      const key = sessionKeyFromExec(exec);
      const previous = ensureState(key, t);
      const decision = evaluateToolCall(previous, exec?.name, policy, t);
      if (decision.state !== previous) states.set(key, decision.state);
      return decision.allowed ? undefined : decision.reason;
    } catch (error) {
      const message = error && typeof error.message === 'string'
        ? error.message
        : 'evaluation failed';
      return `permissions gate denied: ${message}`;
    }
  }

  return {
    getConfig,
    configure,
    getState,
    reportSignal,
    tick,
    reauthorize,
    reset,
    clearAll,
    evaluateExec
  };
}

export function apply(ctx, config = {}) {
  const gate = createGate(config ?? {});
  const disposeService = ctx.provide(SERVICE_NAME, gate);
  if (typeof ctx.tools.guard !== 'function') throw new Error('tools guard API is unavailable');
  const disposeGuard = ctx.tools.guard(exec => gate.evaluateExec(exec));
  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
    if (typeof disposeService === 'function') disposeService();
    gate.clearAll();
  });
}