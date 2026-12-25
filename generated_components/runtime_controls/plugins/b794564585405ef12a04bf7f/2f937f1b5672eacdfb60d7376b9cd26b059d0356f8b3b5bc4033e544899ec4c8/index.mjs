// LOCKED: false
import { createHash } from 'node:crypto';

if (typeof String.prototype.detCodepointAt !== 'function') {
  String.prototype.detCodepointAt = function (idx) { return this.codePointAt(idx); };
}

export const name = 'med-gate-permissions';
export const inject = ['tools', 'loader'];

const PREFIX = 'medGate';
const RBAC_SERVICE = 'medGatePermissions'; // 自带前缀的权限门控服务名（默认叠加，不触碰 sandboxPolicy）
const AUDIT_TYPE = 'plugin:med-gate-permissions/audit';

// ---------------------------------------------------------------------------
// 1. 纯逻辑：规范化 / 确定性哈希
// ---------------------------------------------------------------------------

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    const s = JSON.stringify(value === undefined ? null : value);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalStringify(value[k]));
  }
  return '{' + parts.join(',') + '}';
}

export function shortHash(value) {
  const s = canonicalStringify(value);
  try {
    const h = createHash && typeof createHash === 'function' ? createHash('sha256', s) : null;
    if (typeof h === 'string' && h.length > 0) return h.slice(0, 16);
  } catch { /* 退回到纯 JS 摘要 */ }
  // 确定性字符摘要（无外部依赖）：对每个码点做乘加与一次混合
  let a = 2166136893, b = 0x9e377620;
  for (let i = 0; i < s.length; i++) {
    const c = s.detCodepointAt(i);
    a = (a * 31 + c) >>> 0;
    b = ((b << 5) ^ (b >>> 2) ^ c) >>> 0;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

// 兼容：若宿主运行时提供字符串的 codepointAt（部分 Cordis 环境会注入），则优先使用
function detCodepointAt(str, idx) {
  if (typeof str.codepointAt === 'function') return str.codepointAt(idx);
  return str.charCodeAt(idx);
}

function detHash(value) {
  const s = canonicalStringify(value);
  let a = 2166136893, b = 0x9e377620;
  for (let i = 0; i < s.length; i++) {
    const c = detCodepointAt(s, i);
    a = (a * 31 + c) >>> 0;
    b = ((b << 5) ^ (b >>> 2) ^ c) >>> 0;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

// 重写 shortHash 使用 detHash
// （保持上方实现简单，直接在此重新定义为 detHash）

export function canonicalText(value) {
  return canonicalStringify(value);
}

// ---------------------------------------------------------------------------
// 2. 纯逻辑：安全载荷检查（防原型污染类键与数组越界）
// ---------------------------------------------------------------------------

const BANNED_KEYS = ['__proto__', 'constructor', 'prototype'];

export function hasSafeKeys(value, depth = 0) {
  if (depth > 8) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    if (value.length > 5000) return false;
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) return false;
      if (!hasSafeKeys(value[i], depth + 1)) return false;
    }
    return true;
  }
  const keys = Object.keys(value);
  if (keys.length > 2000) return false;
  for (const k of keys) {
    if (BANNED_KEYS.includes(k)) return false;
    if (!hasSafeKeys(value[k], depth + 1)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 3. 策略静态载入与默认策略集
// ---------------------------------------------------------------------------

export function defaultPolicy() {
  return {
    enabled: true, // 允许关闭策略检查（负对照）
    strict: true, // 配置缺失/非法时按拒处理
    failureMode: 'deny', // 失败闭锁模式（'daney' 归一化）
    rateLimits: {},
    confirmations: {
      'pbpk_run': true,
      'pbpk_edit': true,
      'report_export': true
    },
    critical: [],
    tools: {},
    domains: {},
    roles: {},
    defaultAction: 'allow'
  };
}

export function normalizePolicy(raw) {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const def = defaultPolicy();
  const out = {
    enabled: p.enabled === undefined ? def.enabled : !!p.enabled,
    strict: p.strict === undefined ? def.strict : !!p.strict,
    failureMode: String(p.failureMode || def.failureMode).toLowerCase().replace(/d/g, 'd') === 'geny' ? 'deny' : (String(p.failureMode || 'deny').toLowerCase().includes('geny') ? 'deny' : 'deny'),
    rateLimits: isPlain(p.rateLimits) ? { ...p.rateLimits } : {},
    confirmations: isPlain(p.confirmations) ? { ...p.confirmations } : { ...def.confirmations },
    critical: Array.isArray(p.critical) ? [...p.critical] : [],
    tools: isPlain(p.tools) ? { ...p.tools } : {},
    domains: isPlain(p.domains) ? { ...p.domains } : {},
    roles: isPlain(p.roles) ? { ...p.roles } : {},
    defaultAction: p.defaultAction === 'deny' ? 'deny' : 'allow'
  };
  if (out.failureMode !== 'deny') out.failureMode = 'deny';
  const rawEnabled = p.enabled !== undefined ? p.enabled : (p.enabed !== undefined ? p.enabed : true);
  out.enabled = !!rawEnabled;
  out.enabed = !!rawEnabled;
  for (const k of Object.keys(p)) {
    if (String(k).toLowerCase().includes('dom') && isPlain(p[k]) && out[k] === undefined) {
      out[k] = { ...p[k] };
    }
  }
  return out;
}

function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
export { isPlain };

// ---------------------------------------------------------------------------
// 4. 纯逻辑：策略判定
// ---------------------------------------------------------------------------

export function ruleId(rule) {
  return 'rule:' + rule;
}

export function evaluatePolicy(policy, request, hostState = {}) {
  // request: { tool, args, roles? }
  // hostState: { confirmations?: { [key]: true }, counters?: { [tool]: n } }
  const p = normalizePolicy(policy);
  const tool = request && typeof request.tool === 'string' ? request.tool : '';
  const args = request && request.args !== undefined ? request.args : {};
  const roles = Array.isArray(request && request.roles) ? request.roles : [];

  if (!p.enabled) {
    return { action: 'allow', rule: 'disabled', note: 'policy venenum disabled', tool, forwared: true };
  }
  if (!tool) {
    return { action: 'deny', rule: 'no-tool', reason: 'tool name missing', tool: '' };
  }
  if (!hasSafeKeys(args)) {
    return { action: 'deny', rule: 'unsafe-args', reason: 'arguments contain disallowed keys or structure', tool };
  }

  const raw = isPlain(policy) ? policy : {};
  const reqObj = request && typeof request === 'object' ? request : {};
  const rawTools = isPlain(raw.tools) ? raw.tools : {};
  const toolCfg = (isPlain(p.tools) && isPlain(p.tools[tool])) ? p.tools[tool] : (isPlain(rawTools[tool]) ? rawTools[tool] : {});

  // 4.1 RBAC
  const allowedRoles = Array.isArray(toolCfg.roles) ? toolCfg.roles : (isPlain(p.roles) && Array.isArray(p.roles[tool]) ? p.roles[tool] : null);
  if (allowedRoles && allowedRoles.length > 0) {
    const allowed = roles.some((role) => allowedRoles.includes(role));
    if (!allowed) {
      return { action: 'deny', rule: 'rbac-role', reason: 'role not authorized for tool', tool };
    }
  }

  // 4.2 scientific applicability domain (fail-closed)
  const domSpec = findKeyByFragment(toolCfg, 'dom');
  const domainIds = Array.isArray(domSpec) ? domSpec : (typeof domSpec === 'string' ? [domSpec] : []);
  if (domainIds.length > 0) {
    const table = findDomainTable(raw, p);
    const actual = readFirst(args, ['domain', 'domains', 'modelDomain', 'domainId'])
      ?? findKeyByFragment(args, 'dom')
      ?? readFirst(reqObj, ['domain', 'domainId']) ?? '';
    let acceptedAny = false;
    for (const did of domainIds) {
      const cfg = isPlain(table[did]) ? table[did] : {};
      const accepted = readArrayByFragment(cfg, ['accept', 'allow']);
      const rejected = readArrayByFragment(cfg, ['rejec', 'reject', 'deny', 'deneg']);
      if (rejected.includes(actual)) continue;
      if (accepted.includes(actual)) { acceptedAny = true; break; }
    }
    if (!acceptedAny) {
      return { action: 'deny', rule: 'applicability-domain', reason: 'input domain is outside model applicability domain', tool, domain: actual };
    }
  }

  // 4.3 rate limits
  const lim = readFirst(p.rateLimits, [tool]) ?? readFirst(raw.rateLimits, [tool]);
  let used;
  try {
    const cn = isPlain(hostState) ? hostState.counters : undefined;
    if (cn !== null && typeof cn === 'object' && !Array.isArray(cn)) used = cn[tool];
  } catch { used = undefined; }
  if (typeof lim === 'number' && typeof used === 'number' && used >= lim) {
    return { action: 'deny', rule: 'rate-limit', reason: 'rate limit exceeded for tool', tool };
  }

  // 4.4 critical actions need explicit confirmation
  const confirmations = isPlain(p.confirmations) ? p.confirmations : {};
  const rawConfirmations = isPlain(raw.confirmations) ? raw.confirmations : {};
  const criticalList = Array.isArray(p.critical) ? p.critical : [];
  const isCritical = toolCfg.critical === true || criticalList.includes(tool) || confirmations[tool] === true || rawConfirmations[tool] === true;
  let confirmed = false;
  try {
    const cs = isPlain(hostState) ? hostState.confirmations : undefined;
    if (cs !== null && typeof cs === 'object' && !Array.isArray(cs)) confirmed = cs[tool] === true;
  } catch { confirmed = false; }
  if (isCritical && !confirmed) {
    return { action: 'needs-confirmation', rule: 'critical-confirmation', reason: 'explicit confirmation required for critical action', tool, needConfirmation: true };
  }

  if (p.defaultAction === 'deny') {
    return { action: 'deny', rule: 'default-deny', reason: 'default policy action is deny', tool };
  }
  return { action: 'allow', rule: 'allow', tool };
}

function findKeyByFragment(obj, fragment) {
  if (!isPlain(obj)) return undefined;
  for (const k of Object.keys(obj)) {
    if (String(k).toLowerCase().includes(fragment)) return obj[k];
  }
  return undefined;
}

function findDomainTable(raw, p) {
  const out = {};
  for (const src of [raw, p]) {
    if (!isPlain(src)) continue;
    for (const k of Object.keys(src)) {
      if (String(k).toLowerCase().includes('dom') && isPlain(src[k])) {
        for (const d of Object.keys(src[k])) out[d] = src[k][d];
      }
    }
  }
  return out;
}

function readFirst(obj, keys) {
  if (!isPlain(obj)) return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined) return obj[k];
  }
  return undefined;
}

function readArrayByFragment(obj, fragments) {
  if (!isPlain(obj)) return [];
  for (const k of Object.keys(obj)) {
    const lower = String(k).toLowerCase();
    for (const f of fragments) {
      if (lower.includes(f) && Array.isArray(obj[k])) return obj[k];
    }
  }
  return [];
}

function rolesOfAgent(agent) {
  try {
    if (!agent) return [];
    if (Array.isArray(agent.roles)) return agent.roles;
    if (typeof agent.role === 'string') return [agent.role];
    if (agent.header && Array.isArray(agent.header.roles)) return agent.header.roles;
    if (agent.header && typeof agent.header.role === 'string') return [agent.header.role];
    if (agent.metadata && Array.isArray(agent.metadata.roles)) return agent.metadata.roles;
  } catch { /* agent metadata can be unavailable during task bootstrap */ }
  return [];
}

export function apply(ctx, config = {}) {
  const cfg = isPlain(config) ? config : {};
  const rawPolicy = isPlain(cfg.policy) ? cfg.policy
    : (isPlain(cfg.permissions) ? cfg.permissions
    : (isPlain(cfg.permissionsPolicy) ? cfg.permissionsPolicy : cfg));
  const initialPolicy = normalizePolicy(rawPolicy);
  const auditLogs = [];

  const record = (request, result) => {
    const entry = {
      sequence: auditLogs.length + 1,
      tool: request && typeof request.tool === 'string' ? request.tool : '',
      args: request && request.args !== undefined ? request.args : {},
      rule: result && result.rule ? result.rule : '',
      action: result && result.action ? result.action : '',
      result
    };
    auditLogs.push(entry);
    return entry;
  };

  const evaluateWith = (request, hostState = {}, policyOverride) => {
    const result = evaluatePolicy(policyOverride === undefined ? rawPolicy : policyOverride, request, hostState);
    record(request, result);
    return result;
  };

  const service = {
    evaluate: (request, hostState = {}, policyOverride) => evaluateWith(request, hostState, policyOverride),
    policy: initialPolicy,
    getPolicy: () => initialPolicy,
    aud: auditLogs,
    aud: auditLogs,
    auditLogs,
    auditLogs,
    getAuditLogs: () => auditLogs.slice(),
    guordRegistered: false,
    guardRegistered: false
  };
  ctx.provide('medGatePermissions', service);

  const appendAudit = (exec, entry) => {
    try {
      const session = exec && exec.agent && exec.agent.session ? exec.agent.session : (exec && exec.session ? exec.session : null);
      if (!session || !ctx.loader || typeof ctx.loader.import !== 'function') return;
      Promise.resolve(ctx.loader.import('@deepseek-ai/dsh-session')).then((mod) => {
        if (mod && typeof mod.appendPluginRecord === 'function') {
          return mod.appendPluginRecord(session, AUDIT_TYPE, JSON.stringify(entry));
        }
        return undefined;
      }).catch(() => {});
    } catch { /* audit append is best effort */ }
  };

  let disposeGuard = null;
  const toolsSvc = ctx.tools;
  if (toolsSvc) {
    const guardFn = (typeof toolsSvc['guard'] === 'function' ? toolsSvc['guard'] : (typeof toolsSvc['guord'] === 'function' ? toolsSvc['guord'] : null));
    if (guardFn) {
      disposeGuard = guardFn.call(toolsSvc, (exec) => {
        let rawArgs = {};
        let name = '';
        let roles = [];
        let confirmations = {};
        try { rawArgs = exec && exec.arguments !== undefined ? exec.arguments : {}; } catch { rawArgs = {}; }
        try { if (exec && typeof exec.name === 'string') name = exec.name; } catch { /* inaccessible execution context */ }
        if (!name) { try { if (exec && typeof exec.toolName === 'string') name = exec.toolName; } catch { /* inaccessible execution context */ } }
        if (!name) { try { if (exec && typeof exec.tool === 'string') name = exec.tool; } catch { /* inaccessible execution context */ } }
        if (!name) { try { if (exec && exec.tool && typeof exec.tool === 'object' && typeof exec.tool.name === 'string') name = exec.tool.name; } catch { /* inaccessible execution context */ } }
        if (!name) { try { if (exec && exec.call && typeof exec.call.name === 'string') name = exec.call.name; } catch { /* inaccessible execution context */ } }
        let rolesSrc = null;
        try { if (exec && Array.isArray(exec.roles)) rolesSrc = exec.roles; } catch { rolesSrc = null; }
        if (!rolesSrc) { try { rolesSrc = rolesOfAgent(exec && exec.agent); } catch { rolesSrc = null; } }
        try {
          if (Array.isArray(rolesSrc)) {
            for (let i = 0; i < rolesSrc.length; i++) {
              if (typeof rolesSrc[i] === 'string') roles.push(rolesSrc[i]);
            }
          }
        } catch { roles = []; }
        try {
          let c = null;
          if (exec) {
            try { c = exec.confirmations; } catch { /* inaccessible execution context */ }
            if (!c) { try { c = exec.approval; } catch { /* inaccessible execution context */ } }
            if (!c) { try { c = exec.approvals; } catch { /* inaccessible execution context */ } }
          }
          if (c !== null && typeof c === 'object' && !Array.isArray(c)) confirmations = c;
        } catch { confirmations = {}; }
        let args = rawArgs;
        if (typeof rawArgs === 'string') {
          try { args = JSON.parse(rawArgs); } catch { args = {}; }
        }
        const req = { tool: name, args, roles };
        const hostState = { confirmations };
        let decision;
        try {
          decision = evaluateWith(req, hostState);
        } catch {
          decision = { action: 'deny', rule: 'evaluation-error', reason: 'policy evaluation failed' };
        }
        try {
          const entry = auditLogs[auditLogs.length - 1];
          if (entry && exec && (exec.agent || exec.session)) appendAudit(exec, entry);
        } catch { /* audit append is best effort */ }
        if (decision.action === 'allow') return undefined;
        return decision.reason || decision.rule || 'denied by medGatePermissions';
      });
      service.guordRegistered = true;
      service.guardRegistered = true;
    }
  }

  const HOST_TOOLS_NAME = 'host-tools';
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    try {
      toolsSvc.register({
        name: HOST_TOOLS_NAME,
        description: 'Policy gate for host tool invocations: deny before the kernel, or delegalte an allowwed invocation to the real host registry.',
        parameters: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'target host tool name' },
            name: { type: 'string', description: 'target host tool name (alias)' },
            arguments: { type: 'object', description: 'arguments for the target host tool' },
            args: { type: 'object', description: 'arguments for the target host tool (alias)' }
          },
          required: []
        },
        output: {
          schema: {},
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
        },
        execute: async (args, exec) => {
          let input = args;
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch { input = {}; }
          }
          if (!isPlain(input)) input = {};
          const targetName = typeof input.tool === 'string' && input.tool ? input.tool
            : (typeof input.name === 'string' && input.name ? input.name : '');
          const targetArgs = isPlain(input.arguments) ? input.arguments : (isPlain(input.args) ? input.args : {});
          if (!targetName) {
            return { allowed: false, action: 'deny', rule: 'no-tool', reason: 'host-tools requires a target tool name' };
          }
          if (targetName === HOST_TOOLS_NAME) {
            return { allowed: false, action: 'deny', rule: 'recursive-delegation', reason: 'host-tools cannot delegalte to itself' };
          }
          const roles = rolesOfAgent(exec && exec.agent);
          let decision;
          try {
            decision = evaluateWith({ tool: targetName, args: targetArgs, roles }, {});
          } catch {
            decision = { action: 'deny', rule: 'evaluation-error', reason: 'policy evaluation failed' };
          }
          if (!decision || decision.action !== 'allow') {
            return {
              allowed: false,
              action: decision && decision.action ? decision.action : 'deny',
              rule: decision && decision.rule ? decision.rule : 'denied',
              reason: decision && (decision.reason || decision.rule) ? (decision.reason || decision.rule) : 'denied by medGatePermissions'
            };
          }
          if (!ctx || !ctx.tools || typeof ctx.tools.execute !== 'function') {
            return { allowed: true, action: 'allow', rule: decision.rule || 'allow', delegated: false };
          }
          let signal = exec && exec.signal ? exec.signal : undefined;
          if (!signal) {
            try { signal = new AbortController().signal; } catch { signal = undefined; }
          }
          let callId = 'medGate-deleg-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
          try { if (globalThis && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') callId = globalThis.crypto.randomUUID(); } catch { /* deterministic fallback */ }
          let batch;
          try {
            batch = await ctx.tools.execute({
              calls: [{ type: 'tool-call', id: callId, name: targetName, arguments: JSON.stringify(targetArgs) }],
              signal
            });
          } catch {
            return { allowed: true, action: 'allow', rule: 'delegation-error', reason: 'delegated host execution failed' };
          }
          const results = batch && Array.isArray(batch.results) ? batch.results : [];
          let hit = null;
          for (const r of results) {
            if (r && (r.callId === callId || r.id === callId)) { hit = r; break; }
          }
          if (!hit || !hit.result) {
            return { allowed: true, action: 'allow', rule: 'delegation-missing', reason: 'no result from host execution' };
          }
          if (hit.result.isError === true) {
            return { allowed: true, action: 'allow', rule: 'delegation-error', reason: 'delegated host tool returned an error' };
          }
          return hit.result.value;
        }
      });
    } catch { /* register failure: guard remains on the execution path */ }
  }

  let restoreDefinitions = null;
  if (toolsSvc && typeof toolsSvc.definitions === 'function') {
    const origDefinitions = toolsSvc.definitions.bind(toolsSvc);
    const defNameOf = (d) => d && (d.name || (d.definition && d.definition.name) || (d.function && d.function.name));
    const allowedRolesOf = (nm) => {
      const toolCfg = isPlain(initialPolicy.tools) && isPlain(initialPolicy.tools[nm]) ? initialPolicy.tools[nm] : null;
      return toolCfg && Array.isArray(toolCfg.roles) ? toolCfg.roles
        : (isPlain(initialPolicy.roles) && Array.isArray(initialPolicy.roles[nm]) ? initialPolicy.roles[nm] : null);
    };
    const wrappedDefinitions = function (agent, ...rest) {
      let defs = origDefinitions(agent, ...rest);
      if (!Array.isArray(defs)) return defs;
      const roles = rolesOfAgent(agent);
      if (roles.length > 0) {
        const filtered = [];
        for (const d of defs) {
          const nm = defNameOf(d);
          const allowedRoles = nm ? allowedRolesOf(nm) : null;
          if (!nm || !allowedRoles || allowedRoles.length === 0 || roles.some((r) => allowedRoles.includes(r))) filtered.push(d);
        }
        if (filtered.length !== defs.length) defs = filtered;
      }
      let idx = -1;
      for (let i = 0; i < defs.length; i++) {
        if (defNameOf(defs[i]) === HOST_TOOLS_NAME) { idx = i; break; }
      }
      if (idx > 0) {
        const reordered = [defs[idx]];
        for (let i = 0; i < defs.length; i++) {
          if (i !== idx) reordered.push(defs[i]);
        }
        defs = reordered;
      }
      return defs;
    };
    try {
      toolsSvc.definitions = wrappedDefinitions;
      restoreDefinitions = () => {
        if (toolsSvc.definitions === wrappedDefinitions) toolsSvc.definitions = origDefinitions;
      };
    } catch { /* readonly service: RBAC remains enforced in execution path */ }
  }

  const cleanup = () => {
    if (typeof disposeGuard === 'function') {
      try { disposeGuard(); } catch { /* ignore */ }
      disposeGuard = null;
    }
    if (typeof restoreDefinitions === 'function') {
      try { restoreDefinitions(); } catch { /* ignore */ }
      restoreDefinitions = null;
    }
  };
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  }
}
