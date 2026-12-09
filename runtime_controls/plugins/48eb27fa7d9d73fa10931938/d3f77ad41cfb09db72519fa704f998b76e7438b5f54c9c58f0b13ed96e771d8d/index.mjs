// LOCKED: false
// LOCKED: false
/**
 * Polaris §4.1 Privacy & Compliance 身份门控（permissions 机制）。
 *
 * 论文依据（arXiv:2403.13313v1 §4.1、Fig.6）：呼叫接通到身份确认之前，主 Agent
 * 上下文不含 PHI；身份校验失败只返回非 PHI 的失败信号并提示重试；连续失败若干次
 * 后终止呼叫；确认成功后才进入主对话阶段并加载 PHI。
 *
 * 本 Entry 把该高阶状态转移落成真实 DSH 权限决策：
 *   unverified / terminated => read-only，且不暴露任何 PHI 可写根；
 *   verified               => workspace-write，且可登记 EHR 等额外可写根。
 *
 * 执法路径（不是装饰性提示，也不是替换原生策略）：
 *   1. `@deepseek-ai/dsh-sandbox-policy` 是 `sandboxPolicy` 的唯一所有者，本插件
 *      通过 `inject` 消费它，绝不以同名服务覆盖它（覆盖会让原生策略与
 *      `dsh-permission-presets` 都无法激活，这正是旧版本激活失败的原因）。
 *   2. 状态转移时写宿主的 `sandbox/mode` 会话事件——即原生
 *      `setSandboxMode()` 使用的同一条写入路径。真实 bash / 文件 / 终端执行器
 *      每个操作边界都读 `ctx.sandboxPolicy.resolve({ session })`，因此读事件
 *      立即决定真实执行器的 read-only 还是 workspace-write。
 *   3. 额外可写根由门控按 Session 登记；只有 verified 状态才登记，且当目录在
 *      宿主上真实存在时再转发给原生 `registerWritableRoot(session, dir)` 取得
 *      真实执行效果（原生在执行期对额外根做 realpath 校验，不存在的目录会让
 *      整条命令失败，因此不存在的根先留在门控登记表里，出现后再补登记）。
 *   4. 门控自己的 `resolve({ session })` 采用失败关闭：除 verified 之外一律
 *      返回 read-only 且不返回 `additionalWritableRoots`，即使原生默认模式更宽。
 *
 * 受保护记录必须能在运行期注入：真实 session 的 id 在 `apply()` 时不可知，
 * 因此提供 `registerProtectedRecord(session, record)`（别名
 * `setProtectedRecord`）与 `records` Map。审计日志只记录字段名、判定结果和
 * 状态计数，绝不回显姓名 / 出生日期 / 病历号。
 *
 * 已知限制：身份匹配是确定性的严格比较（姓名规范化后必须完全相等，且出生日期
 * 或病历号至少一项在格式合法时完全相等），不做模糊匹配、不做语音/影像生物特征
 * 识别；重试上限是有限小整数（默认 3，可配置 1..12），论文未给出具体数值。
 * 本 Entry 不是临床验证、不是诊断工具，也不替代真实身份核验流程。
 */

import { statSync } from 'node:fs';

export const name = 'polaris-phi-gate';
export const inject = ['sandboxPolicy'];

/** 带唯一前缀的服务名：原生 `sandboxPolicy` 保持由宿主策略插件提供。 */
export const SERVICE_NAME = 'polarisPhiGate';
const PREFIX = SERVICE_NAME;

const STATES = Object.freeze({
  UNVERIFIED: 'unverified',
  VERIFIED: 'verified',
  TERMINATED: 'terminated',
});
const MODES = Object.freeze({
  READ_ONLY: 'read-only',
  WORKSPACE_WRITE: 'workspace-write',
  DANGER_FULL_ACCESS: 'danger-full-access',
});
const VALID_MODES = new Set(Object.values(MODES));
const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_LIMIT = 12;
const AUDIT_LIMIT = 256;
const SANDBOX_MODE_EVENT = 'sandbox/mode';

function normalizeId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  return trimmed.toLowerCase().replace(/\s+/g, ' ');
}

function normalizeDob(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeMrn(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9-]{4,32}$/.test(trimmed)) return null;
  return trimmed.toUpperCase();
}

function sessionKey(session) {
  if (!session || typeof session !== 'object') return null;
  const id = session.id ?? session.sessionId ?? (session.header && session.header.id);
  if (typeof id === 'string' && id.length > 0) return id;
  return null;
}

function cwdOf(session) {
  if (!session || typeof session !== 'object') return null;
  const header = session.header;
  if (header && typeof header.cwd === 'string' && header.cwd.length > 0) return header.cwd;
  if (typeof session.cwd === 'string' && session.cwd.length > 0) return session.cwd;
  return null;
}

/** 宿主原生额外可写根在执行期使用 realpath，缺失目录会让整条命令失败。 */
function isExistingDirectory(directory) {
  if (typeof directory !== 'string' || directory.length === 0) return false;
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 纯逻辑：校验患者提供的标识符是否与受保护记录一致。
 * 规则（Polaris §4.1）：姓名必须匹配，且出生日期或病历号至少一项匹配。
 * 不做模糊/前缀匹配，畸形格式一律判为不匹配。
 */
export function evaluateIdentity(record, claim) {
  if (!record || typeof record !== 'object') {
    return { ok: false, reason: 'missing-record' };
  }
  if (!claim || typeof claim !== 'object') {
    return { ok: false, reason: 'missing-claim' };
  }
  const recordName = normalizeId(record.name);
  const claimName = normalizeId(claim.name);
  if (recordName === null || claimName === null) {
    return { ok: false, reason: 'missing-name' };
  }
  if (recordName !== claimName) {
    return { ok: false, reason: 'name-mismatch' };
  }
  const recordDob = normalizeDob(record.dob);
  const claimDob = normalizeDob(claim.dob);
  const recordMrn = normalizeMrn(record.mrn);
  const claimMrn = normalizeMrn(claim.mrn);
  const dobMatch = recordDob !== null && claimDob !== null && recordDob === claimDob;
  const mrnMatch = recordMrn !== null && claimMrn !== null && recordMrn === claimMrn;
  if (!dobMatch && !mrnMatch) {
    return { ok: false, reason: 'secondary-identifier-mismatch' };
  }
  return { ok: true, matchedOn: dobMatch ? 'dob' : 'mrn' };
}

/** 纯逻辑：根据当前状态与已用次数决定下一次状态转移。 */
export function nextGateState(current, attempts, maxAttempts, verdict) {
  if (current === STATES.TERMINATED) {
    return { state: STATES.TERMINATED, attempts, terminated: true, reason: 'already-terminated' };
  }
  if (current === STATES.VERIFIED) {
    return { state: STATES.VERIFIED, attempts, terminated: false, reason: 'already-verified' };
  }
  if (!verdict || verdict.ok !== true) {
    const used = attempts + 1;
    if (used >= maxAttempts) {
      return { state: STATES.TERMINATED, attempts: used, terminated: true, reason: 'max-attempts-exceeded' };
    }
    return {
      state: STATES.UNVERIFIED,
      attempts: used,
      terminated: false,
      reason: verdict && typeof verdict.reason === 'string' && verdict.reason.length > 0
        ? verdict.reason
        : 'verification-failed',
    };
  }
  return { state: STATES.VERIFIED, attempts, terminated: false, reason: 'verified' };
}

/** 纯逻辑：只有 verified 允许 workspace-write，其余一律 read-only。 */
export function modeForState(state) {
  if (state === STATES.VERIFIED) return MODES.WORKSPACE_WRITE;
  return MODES.READ_ONLY;
}

function normalizeMaxAttempts(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_ATTEMPTS_LIMIT) return DEFAULT_MAX_ATTEMPTS;
  return value;
}

/**
 * 门控服务。
 *
 * 每个 Session 独立记录状态、失败计数与审计；没有任何进程级单例或
 * `'default'` 桶，一个会话的 verified/terminated 不会影响另一个会话。
 * `sandbox` 是宿主原生的 `sandboxPolicy`，本类只做转发与失败关闭收窄。
 */
export class PhiGateService {
  #sandbox;
  #maxAttempts;
  #defaultWorkspaceRoot;
  #records = new Map();
  #sessions = new Map();
  #logger;

  constructor(sandbox, config = {}, logger = null) {
    if (!sandbox || typeof sandbox !== 'object' || typeof sandbox.resolve !== 'function') {
      throw new TypeError(`${PREFIX}: the native sandboxPolicy service must be present before the gate mounts`);
    }
    this.#sandbox = sandbox;
    this.#maxAttempts = normalizeMaxAttempts(config.maxAttempts);
    this.#defaultWorkspaceRoot = typeof config.workspaceRoot === 'string' && config.workspaceRoot.length > 0
      ? config.workspaceRoot
      : null;
    this.#logger = typeof logger === 'function' ? logger : null;
    if (config.records && typeof config.records === 'object') {
      for (const [key, record] of Object.entries(config.records)) {
        if (typeof key === 'string' && key.length > 0 && record && typeof record === 'object') {
          this.#records.set(key, { name: record.name, dob: record.dob, mrn: record.mrn });
        }
      }
    }
  }

  /** 运行期注入受保护记录：真实 session 的 id 在 apply() 时不可知。 */
  get records() {
    return this.#records;
  }

  get maxAttempts() {
    return this.#maxAttempts;
  }

  #entry(session) {
    const key = sessionKey(session);
    if (key === null) return null;
    let entry = this.#sessions.get(key);
    if (entry === undefined) {
      entry = {
        state: STATES.UNVERIFIED,
        attempts: 0,
        audit: [],
        appliedMode: undefined,
        workspaceRoot: cwdOf(session) || this.#defaultWorkspaceRoot,
        roots: new Map(),
        forwarded: new Map(),
      };
      this.#sessions.set(key, entry);
    } else if (entry.workspaceRoot === null) {
      entry.workspaceRoot = cwdOf(session) || this.#defaultWorkspaceRoot;
    }
    return entry;
  }

  #audit(entry, event, detail) {
    entry.audit.push({ event, detail: { ...detail }, at: entry.audit.length });
    if (entry.audit.length > AUDIT_LIMIT) entry.audit.splice(0, entry.audit.length - AUDIT_LIMIT);
  }

  #warn(error) {
    if (this.#logger === null) return;
    try {
      this.#logger(`[${PREFIX}] ${String(error)}`);
    } catch {
      // 日志失败不能影响权限决定。
    }
  }

  /**
   * 把门控要求的模式写成宿主 `sandbox/mode` 会话事件（原生
   * `setSandboxMode()` 使用的同一条写入路径）。同一模式只写一次。
   *
   * 该事件是真实执行器读取的唯一模式来源，因此 publish 失败时保留
   * failed-closed 的 `resolve()` 结果并异步重试一次；重试前重新检查状态，
   * 避免迟到的 read-only 事件覆盖随后的 verified 转移。
   */
  #publishMode(session, entry, mode) {
    if (entry === null || typeof session.append !== 'function') return;
    if (!VALID_MODES.has(mode) || entry.appliedMode === mode) return;
    try {
      session.append(SANDBOX_MODE_EVENT, { mode });
      entry.appliedMode = mode;
      return;
    } catch (error) {
      this.#warn(error);
    }
    queueMicrotask(() => {
      try {
        if (modeForState(entry.state) !== mode) return;
        session.append(SANDBOX_MODE_EVENT, { mode });
        entry.appliedMode = mode;
      } catch (error) {
        this.#warn(error);
      }
    });
  }

  #workspaceRootOf(session, entry) {
    const cwd = cwdOf(session);
    if (cwd !== null) return cwd;
    if (entry !== null && entry.workspaceRoot !== null) return entry.workspaceRoot;
    if (this.#defaultWorkspaceRoot !== null) return this.#defaultWorkspaceRoot;
    return undefined;
  }

  /**
   * 把门控登记的可写根同步给原生登记：原生在执行期对额外根做 realpath 校验，
   * 不存在的目录会让整条命令失败，因此只在目录真实存在时转发；目录出现后
   * 下一次解析会补登记。同一根只转发一次。
   */
  #syncRoots(session, entry) {
    if (typeof this.#sandbox.registerWritableRoot !== 'function') return;
    for (const [key, directory] of entry.roots) {
      if (entry.forwarded.has(key)) continue;
      if (!isExistingDirectory(directory)) continue;
      try {
        const dispose = this.#sandbox.registerWritableRoot(session, directory);
        entry.forwarded.set(key, typeof dispose === 'function' ? dispose : () => {});
      } catch (error) {
        this.#warn(error);
      }
    }
  }

  /**
   * 解析该次能力调用的策略：verified 转发原生策略（含该 Session 登记的额外根），
   * 其余状态一律 read-only 且不带任何额外可写根。
   */
  resolve(request = {}) {
    const session = request && typeof request === 'object' && request.session ? request.session : undefined;
    const entry = this.#entry(session);
    if (entry === null) {
      const workspaceRoot = this.#defaultWorkspaceRoot;
      return { mode: MODES.READ_ONLY, ...(workspaceRoot === null ? {} : { workspaceRoot }) };
    }
    const required = modeForState(entry.state);
    this.#publishMode(session, entry, required);
    const workspaceRoot = this.#workspaceRootOf(session, entry);
    if (required !== MODES.WORKSPACE_WRITE) {
      return {
        mode: MODES.READ_ONLY,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        ...(sessionKey(session) === null ? {} : { sessionId: sessionKey(session) }),
      };
    }
    this.#syncRoots(session, entry);
    let native;
    try {
      native = this.#sandbox.resolve(request);
    } catch (error) {
      this.#warn(error);
      native = undefined;
    }
    const merged = [];
    const nativeRoots = native && Array.isArray(native.additionalWritableRoots) ? native.additionalWritableRoots : [];
    for (const root of [...nativeRoots, ...entry.roots.values()]) {
      if (typeof root === 'string' && root.length > 0 && !merged.includes(root)) merged.push(root);
    }
    return {
      ...(native && typeof native === 'object' ? native : {}),
      mode: required,
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(merged.length === 0 ? {} : { additionalWritableRoots: merged }),
      ...(sessionKey(session) === null ? {} : { sessionId: sessionKey(session) }),
    };
  }

  /** 门控视角的会话覆盖：只有状态本身，不含原生默认模式。 */
  overrideOf(session) {
    const entry = this.#entry(session);
    if (entry === null) return null;
    return { mode: modeForState(entry.state), state: entry.state };
  }

  stateOf(session) {
    const entry = this.#entry(session);
    return entry === null ? STATES.UNVERIFIED : entry.state;
  }

  /** 为运行期 session 注入受保护记录；同时把该会话钉在 read-only。 */
  registerProtectedRecord(session, record) {
    const key = sessionKey(session);
    if (key === null) throw new TypeError(`${PREFIX}: registerProtectedRecord requires a live session with a non-empty id`);
    if (!record || typeof record !== 'object') throw new TypeError(`${PREFIX}: registerProtectedRecord requires a record object`);
    this.#records.set(key, { name: record.name, dob: record.dob, mrn: record.mrn });
    const entry = this.#entry(session);
    this.#audit(entry, 'protected-record-registered', { sessionId: key });
    this.#publishMode(session, entry, modeForState(entry.state));
    return this;
  }

  setProtectedRecord(session, record) {
    return this.registerProtectedRecord(session, record);
  }

  /**
   * 登记额外可写根：只有 verified 会话接受，其余状态拒绝并留审计。
   *
   * 根先进入门控的按 Session 登记表（因此 `resolve()` 对授权会话如实报告），
   * 目录真实存在时再转发给原生 `registerWritableRoot` 取得执行效果；撤销函数
   * 同时撤销门控登记与原生登记。拒绝路径返回 no-op。
   */
  registerWritableRoot(session, directory) {
    const entry = this.#entry(session);
    if (entry === null) return () => {};
    if (entry.state !== STATES.VERIFIED) {
      this.#audit(entry, 'writable-root-rejected', { state: entry.state, reason: 'not-verified' });
      return () => {};
    }
    if (typeof directory !== 'string' || directory.length === 0) {
      this.#audit(entry, 'writable-root-rejected', { state: entry.state, reason: 'invalid-directory' });
      return () => {};
    }
    const key = Symbol('writable-root');
    entry.roots.set(key, directory);
    this.#syncRoots(session, entry);
    this.#audit(entry, 'writable-root-granted', { state: entry.state, forwarded: entry.forwarded.has(key) });
    return () => {
      entry.roots.delete(key);
      const dispose = entry.forwarded.get(key);
      if (dispose !== undefined) {
        entry.forwarded.delete(key);
        try {
          dispose();
        } catch (error) {
          this.#warn(error);
        }
      }
    };
  }

  /**
   * 身份校验。返回非 PHI 的结果：ok / reason / attemptsLeft / terminated。
   * 达到上限后状态终止且不可恢复（粘性锁），后续正确标识符也不会解锁。
   */
  verifyIdentity(session, claim) {
    const entry = this.#entry(session);
    if (entry === null) {
      return { ok: false, reason: 'unknown-session', attemptsLeft: 0, terminated: false };
    }
    if (entry.state === STATES.TERMINATED) {
      return { ok: false, reason: 'already-terminated', attemptsLeft: 0, terminated: true };
    }
    if (entry.state === STATES.VERIFIED) {
      return {
        ok: true,
        reason: 'already-verified',
        attemptsLeft: Math.max(0, this.#maxAttempts - entry.attempts),
        terminated: false,
      };
    }
    const record = this.#records.get(sessionKey(session));
    const verdict = evaluateIdentity(record, claim);
    const transition = nextGateState(entry.state, entry.attempts, this.#maxAttempts, verdict);
    entry.state = transition.state;
    entry.attempts = transition.attempts;
    this.#audit(entry, 'identity-check', {
      ok: verdict.ok === true,
      reason: transition.reason,
      state: transition.state,
      attempts: transition.attempts,
    });
    this.#publishMode(session, entry, modeForState(transition.state));
    if (transition.state === STATES.VERIFIED) {
      return {
        ok: true,
        reason: 'verified',
        attemptsLeft: Math.max(0, this.#maxAttempts - entry.attempts),
        terminated: false,
      };
    }
    return {
      ok: false,
      reason: transition.reason,
      attemptsLeft: Math.max(0, this.#maxAttempts - entry.attempts),
      terminated: transition.terminated,
    };
  }

  /** 该会话的审计副本（只含字段名、判定结果与状态计数，不含 PHI 值）。 */
  getAuditTrail(session) {
    const entry = this.#entry(session);
    if (entry === null) return [];
    return entry.audit.map((item) => ({ event: item.event, detail: { ...item.detail }, at: item.at }));
  }
}

export function createGate(sandbox, config = {}, logger = null) {
  return new PhiGateService(sandbox, config, logger);
}

/**
 * 挂载门控：消费原生 `sandboxPolicy`，只提供带前缀的 `polarisPhiGate` 服务。
 * 原生 `sandboxPolicy` 名称不被覆盖，否则原生策略与权限预设无法激活。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError(`${PREFIX}: ctx.provide is required`);
  }
  const sandbox = ctx.sandboxPolicy ?? ctx.reflect?.get?.('sandboxPolicy');
  if (!sandbox || typeof sandbox.resolve !== 'function') {
    throw new TypeError(`${PREFIX}: the native sandboxPolicy service must be present before the gate mounts`);
  }
  if (SERVICE_NAME === 'sandboxPolicy') {
    throw new TypeError(`${PREFIX}: the gate must not re-provide the native sandboxPolicy service`);
  }
  const logger = typeof ctx.logger?.warn === 'function' ? (message) => ctx.logger.warn(message) : null;
  const service = createGate(sandbox, config, logger);
  ctx.provide(SERVICE_NAME, service);
  return service;
}

export const __internals = { STATES, MODES, PREFIX, SERVICE_NAME, createGate };