// LOCKED: false
// LOCKED: false
export const name = 'hipaa-session-risk-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'hipaaSessionRisk';
const DEFAULT_THRESHOLDS = { cardiologist: 20, billing_clerk: 10 };
const DEFAULT_THRESHOLD = 10;
const VALID_CONSENT = new Set(['active', 'revoked']);
const MAX_EVENTS = 512;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeRole(role) {
  if (typeof role !== 'string') return null;
  const t = role.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return t.length === 0 ? null : t;
}

function normalizeSensitivity(s) {
  if (typeof s !== 'number' || !Number.isFinite(s)) return null;
  if (!Number.isInteger(s)) return null;
  if (s < 1 || s > 5) return null;
  return s;
}

function normalizeThreshold(t) {
  if (typeof t !== 'number' || !Number.isFinite(t)) return null;
  if (t < 0) return null;
  return t;
}

// 纯逻辑：创建初始会话状态
export function createSessionState(init = {}) {
  const role = normalizeRole(init.userRole);
  const consent = init.consentStatus === undefined ? 'active' : init.consentStatus;
  if (!VALID_CONSENT.has(consent)) {
    throw new Error(`invalid consentStatus: ${String(init.consentStatus)}`);
  }
  return {
    userRole: role,
    consentStatus: consent,
    phiAccessCount: 0,
    sensitivitySum: 0,
    events: [],
    terminated: false,
    lastDecision: null,
  };
}

// 纯逻辑：设置角色，返回新状态（不可变）
export function setUserRole(state, role) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const normalized = normalizeRole(role);
  if (normalized === null) throw new Error('userRole must be a non-empty string');
  return { ...state, userRole: normalized, lastDecision: null };
}

// 纯逻辑：设置同意状态；revoked 时清空缓存 PHI 事件
export function setConsentStatus(state, consent) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (!VALID_CONSENT.has(consent)) throw new Error(`invalid consentStatus: ${String(consent)}`);
  if (consent === 'revoked') {
    return {
      ...state,
      consentStatus: 'revoked',
      terminated: true,
      phiAccessCount: 0,
      sensitivitySum: 0,
      events: [],
      lastDecision: { allowed: false, reason: 'consent_revoked' },
    };
  }
  return { ...state, consentStatus: 'active', lastDecision: null };
}

// 纯逻辑：计算风险分数 = Σ(敏感度) × 访问次数
export function computeRiskScore(state) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const count = Number.isInteger(state.phiAccessCount) ? state.phiAccessCount : 0;
  const sum = typeof state.sensitivitySum === 'number' && Number.isFinite(state.sensitivitySum)
    ? state.sensitivitySum
    : 0;
  return sum * count;
}

// 纯逻辑：解析角色阈值
export function resolveThreshold(role, thresholds = DEFAULT_THRESHOLDS) {
  const normalized = normalizeRole(role);
  if (normalized === null) return DEFAULT_THRESHOLD;
  if (isPlainObject(thresholds) && Object.prototype.hasOwnProperty.call(thresholds, normalized)) {
    const t = normalizeThreshold(thresholds[normalized]);
    if (t !== null) return t;
  }
  return DEFAULT_THRESHOLD;
}

// 纯逻辑：记录一次 PHI 访问并给出决策
export function recordPhiAccess(state, access, thresholds = DEFAULT_THRESHOLDS) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  if (!isPlainObject(access)) throw new Error('access must be an object');
  const sensitivity = normalizeSensitivity(access.sensitivity);
  if (sensitivity === null) {
    throw new Error('access.sensitivity must be an integer in [1,5]');
  }
  const phiType = typeof access.phiType === 'string' && access.phiType.trim().length > 0
    ? access.phiType.trim()
    : 'unspecified';

  if (state.terminated || state.consentStatus === 'revoked') {
    return {
      state: { ...state, lastDecision: { allowed: false, reason: 'session_terminated' } },
      decision: { allowed: false, reason: 'session_terminated', riskScore: computeRiskScore(state) },
    };
  }

  const nextCount = (Number.isInteger(state.phiAccessCount) ? state.phiAccessCount : 0) + 1;
  const nextSum = (typeof state.sensitivitySum === 'number' ? state.sensitivitySum : 0) + sensitivity;
  const events = Array.isArray(state.events) ? state.events.slice() : [];
  events.push({ phiType, sensitivity, at: events.length });
  while (events.length > MAX_EVENTS) events.shift();

  const draft = {
    ...state,
    phiAccessCount: nextCount,
    sensitivitySum: nextSum,
    events,
  };
  const riskScore = computeRiskScore(draft);
  const threshold = resolveThreshold(draft.userRole, thresholds);
  const allowed = riskScore <= threshold;
  const decision = {
    allowed,
    reason: allowed ? 'within_threshold' : 'risk_threshold_exceeded',
    riskScore,
    threshold,
  };
  const nextState = {
    ...draft,
    terminated: allowed ? draft.terminated : true,
    lastDecision: decision,
  };
  return { state: nextState, decision };
}

// 纯逻辑：生成注入 prompt 的摘要文本（不含原始 PHI 值）
export function renderContextSummary(state, thresholds = DEFAULT_THRESHOLDS) {
  if (!isPlainObject(state)) throw new Error('state must be an object');
  const role = state.userRole === null || state.userRole === undefined ? 'unset' : state.userRole;
  const consent = state.consentStatus === 'revoked' ? 'revoked' : 'active';
  const count = Number.isInteger(state.phiAccessCount) ? state.phiAccessCount : 0;
  const riskScore = computeRiskScore(state);
  const threshold = resolveThreshold(state.userRole, thresholds);
  const terminated = state.terminated === true ? 'yes' : 'no';
  const types = Array.isArray(state.events)
    ? Array.from(new Set(state.events.map((e) => (e && typeof e.phiType === 'string' ? e.phiType : 'unspecified'))))
    : [];
  const lines = [
    `role=${role}`,
    `consent=${consent}`,
    `phi_access_count=${count}`,
    `risk_score=${riskScore}`,
    `risk_threshold=${threshold}`,
    `session_terminated=${terminated}`,
    `phi_types_seen=${types.length === 0 ? 'none' : types.join(',')}`,
  ];
  return lines.join('\n');
}

// 纯逻辑：校验配置
export function validateConfig(config) {
  const cfg = isPlainObject(config) ? config : {};
  const thresholds = {};
  if (cfg.thresholds !== undefined) {
    if (!isPlainObject(cfg.thresholds)) throw new Error('config.thresholds must be an object');
    for (const [k, v] of Object.entries(cfg.thresholds)) {
      const role = normalizeRole(k);
      if (role === null) throw new Error(`invalid threshold role key: ${String(k)}`);
      const t = normalizeThreshold(v);
      if (t === null) throw new Error(`invalid threshold for role ${role}`);
      thresholds[role] = t;
    }
  }
  const merged = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const order = typeof cfg.order === 'number' && Number.isFinite(cfg.order) ? cfg.order : 40;
  return { thresholds: merged, order };
}

function sessionKey(session) {
  if (!session) return null;
  if (typeof session.id === 'string' && session.id.length > 0) return session.id;
  if (session.header && typeof session.header.id === 'string') return session.header.id;
  return null;
}

// 宿主 agent-loop 以 {agent, scope: agent, signal} 调用 assemble，因此动态段落
// 必须从 agent/scope 解析真实会话；无 Agent 的组装不得伪造任何会话状态。
export function resolveAssemblySession(assembleContext) {
  if (!isPlainObject(assembleContext)) return null;
  const candidates = [assembleContext.agent, assembleContext.scope];
  for (const candidate of candidates) {
    if (candidate && candidate.session) return candidate.session;
  }
  if (assembleContext.session) return assembleContext.session;
  return null;
}

export function apply(ctx, config) {
  const cfg = validateConfig(config);
  const store = new Map();

  function ensure(session) {
    const key = sessionKey(session);
    if (key === null) return null;
    if (!store.has(key)) store.set(key, createSessionState({}));
    return key;
  }

  function getState(session) {
    const key = ensure(session);
    if (key === null) return null;
    return store.get(key);
  }

  function putState(session, next) {
    const key = ensure(session);
    if (key === null) return null;
    store.set(key, next);
    return next;
  }

  const service = {
    getState(session) {
      const s = getState(session);
      return s === null ? null : { ...s, events: s.events.slice() };
    },
    setUserRole(session, role) {
      const s = getState(session);
      if (s === null) throw new Error('unknown session');
      return putState(session, setUserRole(s, role));
    },
    setConsentStatus(session, consent) {
      const s = getState(session);
      if (s === null) throw new Error('unknown session');
      return putState(session, setConsentStatus(s, consent));
    },
    recordPhiAccess(session, access) {
      const s = getState(session);
      if (s === null) throw new Error('unknown session');
      const { state: next, decision } = recordPhiAccess(s, access, cfg.thresholds);
      putState(session, next);
      return decision;
    },
    riskScore(session) {
      const s = getState(session);
      return s === null ? null : computeRiskScore(s);
    },
    summary(session) {
      const s = getState(session);
      return s === null ? null : renderContextSummary(s, cfg.thresholds);
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.systemPrompt.section({
    name: `${PREFIX}State`,
    order: cfg.order,
    text: (assembleContext) => {
      const session = resolveAssemblySession(assembleContext);
      const s = session === null ? null : getState(session);
      if (s === null) {
        return 'HIPAA session risk memory: no session state available.';
      }
      return `HIPAA session risk memory (session-scoped, non-persistent):\n${renderContextSummary(s, cfg.thresholds)}`;
    },
  });

  return { service, dispose: () => store.clear() };
}

export default { name, inject, apply };