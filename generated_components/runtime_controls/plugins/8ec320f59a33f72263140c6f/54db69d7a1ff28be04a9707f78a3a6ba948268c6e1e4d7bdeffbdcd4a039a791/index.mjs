// LOCKED: false
export const name = 'rbac-authorize-patient-query';
export const inject = ['tools'];
export const SERVICE_NAME = 'rbacAuthorizePatientQueryGate';

const SAFE_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;
const MAX_ID_LENGTH = 128;
const fallbackApproved = new Set();
const fallbackControlled = [];
const fallbackParamKeys = [];
const fallbackConfig = { approvedPatientIds: fallbackApproved, controlledTools: fallbackControlled, patientIdParamKeys: fallbackParamKeys };

/**
 * 将配置中获批患者 ID 列表归一化为去掉首尾空白后的字符串集合。
 * 非字符串或含空白/分隔符之外异常字符的条目被忽略；空输入返回空集（fail-closed）。
 * @param {unknown} input
 * @returns {Set<string>}
 */
export function normalizeApprovedIds(input) {
  if (input == null) return new Set();
  const items = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      : String(input).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  const approved = new Set();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH) continue;
    if (!SAFE_ID_PATTERN.test(trimmed)) continue;
    approved.add(trimmed);
  }
  return approved;
}

/**
 * 将配置的工具名/参数键列表归一化为去重的非空字符串数组。
 * @param {unknown} input
 * @returns {string[]}
 */
export function normalizeToolList(input) {
  if (input == null) return [];
  const raw = Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * 解码工具调用参数：仅接受普通对象或 JSON 字符串；解码失败返回 null。
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
export function decodeArguments(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  return value;
}

/**
 * 从已解码参数中读取患者 ID：按参数键顺序取第一个存在的字符串/有限数值；
 * 不存在返回 undefined；存在但类型非法返回 null。
 * @param {Record<string, unknown>} argsDecoded
 * @param {string[]} paramKeys
 * @returns {string | null | undefined}
 */
function readPatientId(argsDecoded, paramKeys) {
  for (const key of paramKeys) {
    if (!Object.prototype.hasOwnProperty.call(argsDecoded, key)) continue;
    const value = argsDecoded[key];
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
  }
  return undefined;
}

/**
 * 纯判定函数：对一次工具调用执行 RBAC 患者查询授权判定。
 * @param {{name?: unknown, arguments?: unknown}} exec
 * @param {{enabled?: boolean, approvedPatientIds?: Set<string>, controlledTools?: string[], patientIdParamKeys?: string[]}} config
 * @returns {{allowed: boolean, ignored: boolean, patientId: string | null, reason?: string}}
 */
export function evaluatePatientAccess(exec, config) {
  const normalizedConfig = config && typeof config === 'object' ? config : fallbackConfig;
  const enabled = normalizedConfig.enabled !== false;
  const approved = normalizedConfig.approvedPatientIds instanceof Set ? normalizedConfig.approvedPatientIds : fallbackApproved;
  const controlledTools = Array.isArray(normalizedConfig.controlledTools) ? normalizedConfig.controlledTools : fallbackControlled;
  const paramKeys = Array.isArray(normalizedConfig.patientIdParamKeys) && normalizedConfig.patientIdParamKeys.length > 0
    ? normalizedConfig.patientIdParamKeys
    : fallbackParamKeys;
  const toolName = exec && typeof exec.name === 'string' ? exec.name : '';
  if (!enabled) return { allowed: true, ignored: true, patientId: null };
  if (!toolName) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: missing tool name' };
  if (!controlledTools.includes(toolName)) return { allowed: true, ignored: true, patientId: null };
  if (paramKeys.length === 0) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: no patient id parameter configured' };
  const decoded = decodeArguments(exec?.arguments);
  if (decoded === null) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: invalid arguments' };
  const patientId = readPatientId(decoded, paramKeys);
  if (patientId === undefined) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: missing patient id' };
  if (patientId === null) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: invalid patient id' };
  if (patientId.length === 0) return { allowed: false, ignored: false, patientId: null, reason: 'rbac: empty patient id' };
  if (!approved.has(patientId)) return { allowed: false, ignored: false, patientId, reason: `rbac: patient id not approved: ${patientId}` };
  return { allowed: true, ignored: false, patientId };
}

/**
 * 构建内部配置：未知配置一律按缺省（空集/空清单）处理，保持 fail-closed。
 * @param {unknown} config
 */
function buildConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  return {
    enabled: cfg.enabled !== false,
    approvedPatientIds: normalizeApprovedIds(cfg.approvedPatientIds ?? cfg.patientIds),
    controlledTools: normalizeToolList(cfg.controlledTools),
    patientIdParamKeys: normalizeToolList(cfg.patientIdParamKeys ?? cfg.patientIdParamKey),
  };
}

/**
 * Cordis 插件入口。注册工具执行前护栏，返回 void。
 * @param {any} ctx
 * @param {any} [config]
 */
export function snapshotState(state) {
  return {
    enabled: state.enabled !== false,
    approvedPatientIds: [...state.approvedPatientIds],
    controlledTools: [...state.controlledTools],
    patientIdParamKeys: [...state.patientIdParamKeys],
  };
}

export function updateState(state, patch) {
  const safePatch = patch && typeof patch === 'object' ? patch : {};
  const next = buildConfig({ ...snapshotState(state), ...safePatch });
  state.enabled = next.enabled;
  state.approvedPatientIds = next.approvedPatientIds;
  state.controlledTools = next.controlledTools;
  state.patientIdParamKeys = next.patientIdParamKeys;
  return snapshotState(state);
}

export function apply(ctx, config = {}) {
  const state = buildConfig(config);
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_NAME, {
      getConfig: () => snapshotState(state),
      configure: (patch) => updateState(state, patch),
    });
  }
  const dispose = ctx.tools.guard((exec) => {
    try {
      const result = evaluatePatientAccess(exec, state);
      return result.allowed ? undefined : result.reason;
    } catch {
      return 'rbac: access check failed';
    }
  });
  if (typeof dispose === 'function') {
    ctx.effect(() => () => {
      try {
        dispose();
      } catch {
        // ignore disposal errors
      }
    });
  }
}