// LOCKED: false
// LOCKED: false
/**
 * phdsrcpolicy — 来源使用策略插件，作为 DSH `permissions` 机制替换
 * `@deepseek-ai/dsh-sandbox-policy`。
 *
 * 原生契约（与 dsh-sandbox-policy 对齐）：
 * - `defaultMode`：readonly `SandboxMode`，供 `dsh-bash-sandbox` 构造时读取
 *   （`ctx.shell.sandboxMode`）。部署默认取最严格的 `read-only`：没有来源判定的
 *   调用不获得写权限；只有携带 `access`+`role` 的来源判定或显式
 *   `sandbox/mode` 事件/session 覆盖才可能放宽到 `workspace-write`。
 * - `resolve(request)`：返回 `{ mode, workspaceRoot, additionalWritableRoots?, sessionId? }`；
 *   无 session 时使用绝对回退根；有 session 时以 `session.header.cwd` 为边界。
 *   模式优先级：携带 `access` 时由来源判定决定（显式 `mode` 只能收紧），
 *   未携带 `access` 时才按 显式 `mode` > 最新 `sandbox/mode` 会话事件 > 部署默认值。
 * - `overrideOf(session)`：返回该 session 最新 `sandbox/mode` 事件记录的
 *   `SandboxMode` 字符串，没有记录时返回 `undefined`（不再返回策略 patch 对象）。
 * - `registerWritableRoot(session, directory)`：只接受绝对执行世界路径，返回撤销函数；
 *   默认工作区内的登记不重复加入 `additionalWritableRoots`。
 *
 * 论文机制（叠加在原生契约之上）：来源五角色（collection/supporting/context/
 * reserved-external/excluded）、模型只提交 advisory role+confidence、确定性裁决、
 * 只允许降级不允许升级、reserved-external 不得进入采集序列、采集权限与上下文使用
 * 权限分开判定，policy 随任务配置传入。
 *
 * 限制（不夸大）：本插件只落地“来源角色 → 文件访问模式”的确定性映射与原生
 * sandboxPolicy 服务；不替换 AgentFactory/ReAct，不实现采集工作流本身，未做医学、
 * 临床或安全性验证。`danger-full-access` 永不授予：请求会被降级为
 * `workspace-write` 或更严格。
 */
import path from 'node:path';
import { createHash } from 'node:crypto';

export const name = 'phdsrcpolicy';
export const inject = [];

const PREFIX = 'phdsrcpolicy';

/** 原生服务名：替换 @deepseek-ai/dsh-sandbox-policy 后必须占用同一名字。 */
const SERVICE_NAME = 'sandboxPolicy';

/** 自有投影键：不抢占原生 'sandboxMode' 键，避免与其它组合重复登记。 */
const PROJECTION_KEY = `${PREFIX}/sandboxMode`;
const PROJECTION_STATE_VERSION = 1;

const ROLES = Object.freeze({
  COLLECTION: 'collection',
  SUPPORTING: 'supporting',
  CONTEXT: 'context',
  RESERVED_EXTERNAL: 'reserved-external',
  EXCLUDED: 'excluded',
});

const ROLE_SET = new Set(Object.values(ROLES));

const ACCESS = Object.freeze({
  COLLECT: 'collect',
  CONTEXT: 'context',
  EXTERNAL_COMPARE: 'external-compare',
  READ: 'read',
});

const ACCESS_SET = new Set(Object.values(ACCESS));

const MODES = Object.freeze({
  READ_ONLY: 'read-only',
  WORKSPACE_WRITE: 'workspace-write',
  DANGER_FULL_ACCESS: 'danger-full-access',
});

const MODE_SET = new Set(Object.values(MODES));

/** 严格度排序：数值越小越严格，用于“只降不升”的合并。 */
const MODE_STRICTNESS = Object.freeze({
  [MODES.READ_ONLY]: 0,
  [MODES.WORKSPACE_WRITE]: 1,
  [MODES.DANGER_FULL_ACCESS]: 2,
});

const DEFAULT_POLICY = Object.freeze({
  defaultRole: ROLES.COLLECTION,
  allowContextFromCollection: true,
  allowContextFromSupporting: true,
  allowContextFromReservedExternal: false,
  allowContextFromExcluded: false,
  allowCollectFromSupporting: true,
  allowCollectFromContext: false,
  allowCollectFromReservedExternal: false,
  allowCollectFromExcluded: false,
  advisoryMinConfidence: 0.5,
  advisoryCanDowngrade: true,
  advisoryCanUpgrade: false,
});

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 原生执行世界路径契约：绝对路径且不含 NUL 字节。 */
function isExecutionWorldPath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && path.isAbsolute(value);
}

function normalizePathLike(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  let out = trimmed.replace(/\\/g, '/');
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isWithinRoot(candidate, root) {
  if (candidate === root) return true;
  if (root === '/') return candidate.startsWith('/');
  return candidate.startsWith(root + '/');
}

function clamp01(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function normalizeRole(value) {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  return ROLE_SET.has(lowered) ? lowered : null;
}

function normalizeAccess(value) {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  return ACCESS_SET.has(lowered) ? lowered : null;
}

function normalizeMode(value) {
  if (typeof value !== 'string') return null;
  const lowered = value.trim().toLowerCase();
  return MODE_SET.has(lowered) ? lowered : null;
}

/** 取更严格的一方，落实“只允许降级、不允许升级”。 */
function stricterMode(left, right) {
  return MODE_STRICTNESS[left] <= MODE_STRICTNESS[right] ? left : right;
}

/** danger-full-access 永不授予。 */
function clampGrantableMode(mode) {
  return mode === MODES.DANGER_FULL_ACCESS ? MODES.WORKSPACE_WRITE : mode;
}

function normalizePolicy(input) {
  const base = { ...DEFAULT_POLICY };
  if (!isPlainObject(input)) return base;
  const out = { ...base };
  const role = normalizeRole(input.defaultRole);
  if (role) out.defaultRole = role;
  for (const key of [
    'allowContextFromCollection',
    'allowContextFromSupporting',
    'allowContextFromReservedExternal',
    'allowContextFromExcluded',
    'allowCollectFromSupporting',
    'allowCollectFromContext',
    'allowCollectFromReservedExternal',
    'allowCollectFromExcluded',
    'advisoryCanDowngrade',
    'advisoryCanUpgrade',
  ]) {
    if (typeof input[key] === 'boolean') out[key] = input[key];
  }
  const conf = clamp01(input.advisoryMinConfidence);
  if (conf !== null) out.advisoryMinConfidence = conf;
  return out;
}

function normalizeSourceKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function sourceFingerprint(sourceKey) {
  return createHash('sha256').update(sourceKey, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Deterministic role assignment for a source.
 * Advisory input is only a suggestion; policy decides.
 */
export function decideSourceRole(policyInput, sourceInput) {
  const policy = normalizePolicy(policyInput);
  if (!isPlainObject(sourceInput)) {
    return { role: policy.defaultRole, decidedBy: 'policy-default', advisoryApplied: false, reason: 'missing-source' };
  }
  const declared = normalizeRole(sourceInput.declaredRole);
  const baseRole = declared || policy.defaultRole;
  const advisory = isPlainObject(sourceInput.advisory) ? sourceInput.advisory : null;
  if (!advisory) {
    return { role: baseRole, decidedBy: declared ? 'declared' : 'policy-default', advisoryApplied: false, reason: 'no-advisory' };
  }
  const advisoryRole = normalizeRole(advisory.role);
  const confidence = clamp01(advisory.confidence);
  if (!advisoryRole || confidence === null || confidence < policy.advisoryMinConfidence) {
    return { role: baseRole, decidedBy: declared ? 'declared' : 'policy-default', advisoryApplied: false, reason: 'advisory-below-threshold' };
  }
  const rank = (r) => {
    switch (r) {
      case ROLES.COLLECTION: return 4;
      case ROLES.SUPPORTING: return 3;
      case ROLES.CONTEXT: return 2;
      case ROLES.RESERVED_EXTERNAL: return 1;
      case ROLES.EXCLUDED: return 0;
      default: return -1;
    }
  };
  const baseRank = rank(baseRole);
  const advRank = rank(advisoryRole);
  if (advRank < baseRank && policy.advisoryCanDowngrade) {
    return { role: advisoryRole, decidedBy: 'advisory-downgrade', advisoryApplied: true, reason: 'advisory-restricts' };
  }
  if (advRank > baseRank && policy.advisoryCanUpgrade) {
    return { role: advisoryRole, decidedBy: 'advisory-upgrade', advisoryApplied: true, reason: 'advisory-expands' };
  }
  return { role: baseRole, decidedBy: declared ? 'declared' : 'policy-default', advisoryApplied: false, reason: 'advisory-not-permitted' };
}

/**
 * Deterministic access decision for a role + access category.
 */
export function decideAccess(policyInput, roleInput, accessInput) {
  const policy = normalizePolicy(policyInput);
  const role = normalizeRole(roleInput);
  const access = normalizeAccess(accessInput);
  if (!role) return { allowed: false, reason: 'invalid-role' };
  if (!access) return { allowed: false, reason: 'invalid-access' };
  if (access === ACCESS.READ) {
    return { allowed: role !== ROLES.EXCLUDED, reason: role === ROLES.EXCLUDED ? 'excluded-source' : 'read-permitted' };
  }
  if (access === ACCESS.COLLECT) {
    switch (role) {
      case ROLES.COLLECTION: return { allowed: true, reason: 'collection-role' };
      case ROLES.SUPPORTING: return { allowed: policy.allowCollectFromSupporting, reason: policy.allowCollectFromSupporting ? 'supporting-collect-enabled' : 'supporting-collect-disabled' };
      case ROLES.CONTEXT: return { allowed: policy.allowCollectFromContext, reason: policy.allowCollectFromContext ? 'context-collect-enabled' : 'context-collect-disabled' };
      case ROLES.RESERVED_EXTERNAL: return { allowed: false, reason: 'reserved-external-blocked' };
      case ROLES.EXCLUDED: return { allowed: false, reason: 'excluded-blocked' };
      default: return { allowed: false, reason: 'unknown-role' };
    }
  }
  if (access === ACCESS.CONTEXT) {
    switch (role) {
      case ROLES.COLLECTION: return { allowed: policy.allowContextFromCollection, reason: policy.allowContextFromCollection ? 'collection-context-enabled' : 'collection-context-disabled' };
      case ROLES.SUPPORTING: return { allowed: policy.allowContextFromSupporting, reason: policy.allowContextFromSupporting ? 'supporting-context-enabled' : 'supporting-context-disabled' };
      case ROLES.CONTEXT: return { allowed: true, reason: 'context-role' };
      case ROLES.RESERVED_EXTERNAL: return { allowed: policy.allowContextFromReservedExternal, reason: policy.allowContextFromReservedExternal ? 'reserved-context-enabled' : 'reserved-context-disabled' };
      case ROLES.EXCLUDED: return { allowed: policy.allowContextFromExcluded, reason: policy.allowContextFromExcluded ? 'excluded-context-enabled' : 'excluded-context-disabled' };
      default: return { allowed: false, reason: 'unknown-role' };
    }
  }
  if (access === ACCESS.EXTERNAL_COMPARE) {
    if (role === ROLES.RESERVED_EXTERNAL) return { allowed: true, reason: 'reserved-external-compare' };
    if (role === ROLES.EXCLUDED) return { allowed: false, reason: 'excluded-blocked' };
    return { allowed: false, reason: 'not-reserved-for-external' };
  }
  return { allowed: false, reason: 'unknown-access' };
}

/**
 * 来源策略对一次请求给出的模式上限（不含 session 覆盖与部署默认值）。
 * read 类访问一律 read-only；collect 只有在访问判定允许时才给出
 * workspace-write；显式 danger-full-access 请求不被接受。
 */
export function decideMode(policyInput, requestInput) {
  const policy = normalizePolicy(policyInput);
  if (!isPlainObject(requestInput)) {
    return { mode: MODES.READ_ONLY, reason: 'missing-request' };
  }
  const requestedMode = normalizeMode(requestInput.mode);
  if (requestedMode === MODES.DANGER_FULL_ACCESS) {
    return { mode: MODES.READ_ONLY, reason: 'danger-full-access-not-granted' };
  }
  const access = normalizeAccess(requestInput.access);
  if (access === ACCESS.READ || access === ACCESS.CONTEXT || access === ACCESS.EXTERNAL_COMPARE) {
    return { mode: MODES.READ_ONLY, reason: 'read-class-access' };
  }
  if (access === ACCESS.COLLECT) {
    const role = normalizeRole(requestInput.role) || policy.defaultRole;
    const decision = decideAccess(policy, role, ACCESS.COLLECT);
    if (!decision.allowed) {
      return { mode: MODES.READ_ONLY, reason: 'collect-denied:' + decision.reason };
    }
    return { mode: MODES.WORKSPACE_WRITE, reason: 'collect-permitted' };
  }
  if (requestedMode === MODES.WORKSPACE_WRITE) {
    return { mode: MODES.WORKSPACE_WRITE, reason: 'explicit-workspace-write' };
  }
  return { mode: MODES.READ_ONLY, reason: 'default-read-only' };
}

/** 投影状态：null 表示该 session 尚无 sandbox/mode 事件。 */
const sandboxModeStateSchema = {
  parse(value) {
    if (value === null) return null;
    const mode = normalizeMode(value);
    if (!mode) throw new TypeError(`${PREFIX}: invalid sandboxMode projection state ${JSON.stringify(value)}`);
    return mode;
  },
};

/**
 * `sandboxMode` 投影的纯折叠：只关心 `sandbox/mode` 事件，其余事件返回同一引用。
 * @param state - 上一次折叠状态（`SandboxMode | null`）。
 * @param event - 一条已提交的 session 事件。
 * @returns 最新状态。
 */
export function sandboxModeTransition(state, event) {
  if (!isPlainObject(event) || event.type !== 'sandbox/mode' || !isPlainObject(event.data)) return state;
  return normalizeMode(event.data.mode) ?? state;
}

function createPolicyService(ctx, config) {
  const policy = normalizePolicy(config && config.policy);
  const configuredRoot = config && config.workspaceRoot !== undefined ? config.workspaceRoot : process.cwd();
  if (!isExecutionWorldPath(configuredRoot)) {
    throw new TypeError(`${PREFIX}: workspaceRoot must be an absolute execution-world path without NUL bytes`);
  }
  const workspaceRoot = configuredRoot;
  const configuredMode = normalizeMode(config && config.mode);
  const defaultMode = clampGrantableMode(configuredMode ?? MODES.READ_ONLY);

  /** 显式设置的 session 模式覆盖（setOverride/clearOverride 的同步 API）。 */
  const modeOverrides = new WeakMap();
  /** 显式设置的 session 策略 patch。 */
  const policyOverrides = new WeakMap();
  /** 每个 session 独立的可写根登记；不进日志，不跨 session 共享。 */
  const writableRoots = new WeakMap();
  const auditLog = [];
  let projectionHandle = null;

  function record(entry) {
    auditLog.push(entry);
    if (auditLog.length > 512) auditLog.shift();
  }

  function sessionCwd(session) {
    if (!session || typeof session !== 'object') return undefined;
    const header = session.header;
    if (!isPlainObject(header)) return undefined;
    return header.cwd;
  }

  /** 原生 `sessionWorkspaceRoot`：session cwd 优先，缺失时用绝对回退根。 */
  function sessionWorkspaceRoot(session) {
    const cwd = sessionCwd(session);
    if (cwd === undefined) return workspaceRoot;
    if (!isExecutionWorldPath(cwd)) {
      throw new TypeError(`${PREFIX}: the session working directory must be an absolute execution-world path without NUL bytes`);
    }
    return cwd;
  }

  function rootsFor(session) {
    const registrations = writableRoots.get(session);
    if (!registrations) return [];
    return Array.from(registrations.values());
  }

  function bindSandboxModeProjection(handle) {
    if (projectionHandle || !handle || typeof handle.stateOf !== 'function') return;
    projectionHandle = handle;
  }

  /** 原生语义：最新 sandbox/mode 事件优先；没有记录时为空。 */
  function overrideOf(session) {
    if (!session || typeof session !== 'object') return undefined;
    const explicit = modeOverrides.get(session);
    if (explicit) return explicit;
    if (!projectionHandle) return undefined;
    try {
      return normalizeMode(projectionHandle.stateOf(session)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  function effectivePolicyOf(session) {
    const patch = session && typeof session === 'object' ? policyOverrides.get(session) : undefined;
    return patch ? normalizePolicy({ ...policy, ...patch }) : policy;
  }

  function resolve(request) {
    const req = isPlainObject(request) ? request : {};
    const session = req.session && typeof req.session === 'object' ? req.session : null;
    const effectivePolicy = effectivePolicyOf(session);
    const workspace = sessionWorkspaceRoot(session);
    const override = session ? overrideOf(session) : undefined;
    const requestedMode = normalizeMode(req.mode);
    // 原生优先级：显式批准的 mode > 最新 sandbox/mode 事件 > 部署默认值。
    // 部署默认值取最严格的 read-only：没有来源判定的调用不获得写权限。
    // danger-full-access 永不授予，因此先降级为 workspace-write。
    const standing = clampGrantableMode(requestedMode ?? override ?? defaultMode);
    const access = normalizeAccess(req.access);
    const role = req.role === undefined || req.role === null ? effectivePolicy.defaultRole : normalizeRole(req.role);
    let modeDecision = null;
    let mode = standing;
    if (access) {
      modeDecision = role
        ? decideMode(effectivePolicy, { access, role })
        : { mode: MODES.READ_ONLY, reason: 'invalid-role' };
      // 携带来源判定时由判定决定本次操作模式：部署默认值与粗粒度会话事件都不构成下限，
      // 只有显式请求的 mode（审批结果）可以进一步收紧，绝不放大。
      const candidate = clampGrantableMode(requestedMode ?? modeDecision.mode);
      mode = stricterMode(candidate, modeDecision.mode);
    }
    const result = {
      mode,
      workspaceRoot: workspace,
    };
    if (session) {
      const extra = rootsFor(session);
      if (extra.length > 0) result.additionalWritableRoots = extra.slice();
      if (typeof session.id === 'string') result.sessionId = session.id;
    }
    record({
      kind: 'resolve',
      mode: result.mode,
      reason: modeDecision ? modeDecision.reason : 'session-or-default-mode',
      access,
      role: role ?? null,
      hasSession: Boolean(session),
      hasRoots: Boolean(result.additionalWritableRoots),
    });
    return result;
  }

  function registerWritableRoot(session, directory) {
    if (!session || typeof session !== 'object' || !isPlainObject(session.header)) {
      throw new TypeError(`${PREFIX}: registerWritableRoot requires a live session with a header`);
    }
    if (!isExecutionWorldPath(directory)) {
      throw new TypeError(`${PREFIX}: writable directories must be absolute execution-world paths without NUL bytes`);
    }
    const cwd = session.header.cwd;
    const target = normalizePathLike(directory);
    const normalizedCwd = typeof cwd === 'string' ? normalizePathLike(cwd) : null;
    if (normalizedCwd && isWithinRoot(target, normalizedCwd)) {
      // 默认工作区本来就可写，不重复加入 additionalWritableRoots。
      record({ kind: 'register-writable-root', accepted: false, reason: 'within-default-workspace' });
      return () => {};
    }
    let registrations = writableRoots.get(session);
    if (!registrations) {
      registrations = new Map();
      writableRoots.set(session, registrations);
    }
    const key = Symbol('writable-root');
    registrations.set(key, target);
    record({ kind: 'register-writable-root', accepted: true, root: target });
    let revoked = false;
    return () => {
      if (revoked) return;
      revoked = true;
      const current = writableRoots.get(session);
      if (!current) return;
      current.delete(key);
      if (current.size === 0) writableRoots.delete(session);
      record({ kind: 'revoke-writable-root', root: target });
    };
  }

  function setOverride(session, input) {
    if (!session || typeof session !== 'object') {
      throw new TypeError(`${PREFIX}: setOverride requires a session object`);
    }
    if (typeof input === 'string') {
      const mode = normalizeMode(input);
      if (!mode) throw new TypeError(`${PREFIX}: setOverride mode must be one of ${Array.from(MODE_SET).join(', ')}`);
      modeOverrides.set(session, mode);
      record({ kind: 'set-override', mode });
      return;
    }
    if (!isPlainObject(input)) {
      throw new TypeError(`${PREFIX}: setOverride requires a SandboxMode string or a plain object patch`);
    }
    if (Object.hasOwn(input, 'mode')) {
      const mode = normalizeMode(input.mode);
      if (!mode) throw new TypeError(`${PREFIX}: setOverride mode must be one of ${Array.from(MODE_SET).join(', ')}`);
      modeOverrides.set(session, mode);
    }
    const { mode: _ignoredMode, ...rest } = input;
    const patch = normalizePolicy({ ...(policyOverrides.get(session) ?? {}), ...rest });
    policyOverrides.set(session, patch);
    record({ kind: 'set-override', mode: modeOverrides.get(session) ?? null });
  }

  function clearOverride(session) {
    if (!session || typeof session !== 'object') return;
    modeOverrides.delete(session);
    policyOverrides.delete(session);
    record({ kind: 'clear-override' });
  }

  function evaluateSource(sourceInput) {
    const decision = decideSourceRole(policy, sourceInput);
    const key = isPlainObject(sourceInput) ? normalizeSourceKey(sourceInput.sourceKey) : null;
    record({
      kind: 'evaluate-source',
      fingerprint: key ? sourceFingerprint(key) : null,
      role: decision.role,
      decidedBy: decision.decidedBy,
    });
    return decision;
  }

  function checkAccess(roleInput, accessInput) {
    return decideAccess(policy, roleInput, accessInput);
  }

  function getPolicy() {
    return { ...policy };
  }

  function getAuditLog() {
    return auditLog.slice();
  }

  return {
    // 原生 sandboxPolicy 契约
    defaultMode,
    workspaceRoot,
    resolve,
    overrideOf,
    registerWritableRoot,
    // 来源使用策略
    evaluateSource,
    checkAccess,
    // 运行期辅助
    setOverride,
    clearOverride,
    getPolicy,
    getAuditLog,
    // 内部：由 apply 在投影登记完成后绑定同步读取句柄
    bindSandboxModeProjection,
  };
}

/** 通过 reflect 读取已加载的可选服务；未声明依赖时直接访问属性会抛错。 */
function readService(ctx, serviceName) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  try {
    const value = reflect.get(serviceName);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 在真实上下文中登记 sandboxMode 投影（只读折叠，异步句柄，登记失败即降级）。 */
function attachSandboxModeProjection(service, registry) {
  if (!registry || typeof registry.register !== 'function') return;
  try {
    const pending = registry.register({
      key: PROJECTION_KEY,
      stateVersion: PROJECTION_STATE_VERSION,
      stateSchema: sandboxModeStateSchema,
      init: () => null,
      apply: sandboxModeTransition,
    });
    if (pending && typeof pending.then === 'function') {
      Promise.resolve(pending).then(
        (handle) => { service.bindSandboxModeProjection(handle); },
        () => { /* 投影不可用：overrideOf 保持为空，resolve 退回部署默认模式 */ },
      );
    }
  } catch {
    /* 组合中没有可用的投影注册表：overrideOf 保持为空 */
  }
}

export function apply(ctx, config) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('phdsrcpolicy: apply requires a context object');
  }
  if (typeof ctx.provide !== 'function') {
    throw new TypeError('phdsrcpolicy: context does not expose provide()');
  }
  const service = createPolicyService(ctx, config);
  ctx.provide(SERVICE_NAME, service);
  // 只读探测已加载的投影注册表：直接读未声明的服务属性会抛错，必须走 reflect。
  const loaded = readService(ctx, 'sessionProjections');
  if (loaded) {
    attachSandboxModeProjection(service, loaded);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionProjections'], (scope) => {
      const scoped = readService(scope, 'sessionProjections');
      if (scoped) attachSandboxModeProjection(service, scoped);
    });
  }
  return service;
}