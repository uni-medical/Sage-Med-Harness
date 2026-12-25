// LOCKED: false
import path from 'node:path';

const { posix } = path;
const policyTag = Symbol('medPermissionsPolicy');

export const name = 'med-permissions-gate';
export const inject = ['tools'];
export const gateServiceName = 'medPermissionsGate';

const defaultWriteTools = ['write', 'write_file', 'writeFile', 'edit', 'edit_file', 'editFile', 'create_file', 'createFile', 'delete_file', 'deleteFile', 'delete', 'remove', 'move', 'rename', 'patch', 'apply_patch', 'applyPatch'];
const defaultShellTools = ['bash', 'shell', 'terminal', 'exec', 'run_command', 'runCommand', 'execute_command', 'executeCommand', 'command'];
const writePathKeys = ['path', 'file_path', 'filePath', 'filename', 'target', 'target_path', 'targetPath', 'destination', 'dest', 'source', 'source_path', 'sourcePath', 'from', 'to', 'old_path', 'new_path', 'output_path', 'outputPath'];
const commandKeys = ['command', 'cmd', 'script', 'shell'];

function stringList(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(field + ' 必须是字符串数组');
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw new Error(field + ' 的每一项必须是非空字符串');
    out.push(item);
  }
  return out;
}

function cleanAbs(p) {
  const n = posix.normalize(p);
  if (n.length > 1 && n.endsWith('/')) return n.slice(0, -1);
  return n;
}

function resolveCallPath(raw, base) {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('路径为空');
  if (raw[0] === '/') return cleanAbs(raw);
  if (typeof base !== 'string' || base.length === 0 || base[0] !== '/') throw new Error('相对路径缺少绝对基准');
  return cleanAbs(posix.resolve(base, raw));
}

function isInside(target, root) {
  if (root === '/') return target[0] === '/';
  return target === root || target.startsWith(root + '/');
}

export function normalizePolicy(input = {}) {
  const c = input ?? {};
  if (typeof c !== 'object' || Array.isArray(c)) throw new Error('策略必须是对象');
  let workspaceRoot = '';
  if (c.workspaceRoot !== undefined && c.workspaceRoot !== null && c.workspaceRoot !== '') {
    if (typeof c.workspaceRoot !== 'string' || c.workspaceRoot[0] !== '/') throw new Error('workspaceRoot 必须是绝对路径');
    workspaceRoot = cleanAbs(c.workspaceRoot);
  }
  const protectedPaths = [];
  for (const raw of stringList(c.protectedPaths, 'protectedPaths')) {
    let p;
    if (raw[0] === '/') p = cleanAbs(raw);
    else if (workspaceRoot.length > 0) p = cleanAbs(posix.resolve(workspaceRoot, raw));
    else throw new Error('protectedPaths 必须为绝对路径，或提供绝对 workspaceRoot');
    protectedPaths.push(p);
  }
  const writeTools = (c.writeTools === undefined || c.writeTools === null) ? [...defaultWriteTools] : stringList(c.writeTools, 'writeTools');
  const shellTools = (c.shellTools === undefined || c.shellTools === null) ? [...defaultShellTools] : stringList(c.shellTools, 'shellTools');
  const blockedCommandPatterns = stringList(c.blockedCommandPatterns, 'blockedCommandPatterns');
  const blockedCommandRules = [];
  for (const source of blockedCommandPatterns) {
    let regex;
    try { regex = new RegExp(source); } catch (e) { throw new Error('blockedCommandPatterns 含无效正则: ' + source); }
    blockedCommandRules.push({ source, regex });
  }
  const allowedTools = stringList(c.allowedTools, 'allowedTools');
  const deniedTools = stringList(c.deniedTools, 'deniedTools');
  const policy = { protectedPaths: [...new Set(protectedPaths)], workspaceRoot, writeTools, shellTools, blockedCommandPatterns, blockedCommandRules, allowedTools, deniedTools };
  policy[policyTag] = true;
  return Object.freeze(policy);
}

export function evaluateToolCall(call, policyInput) {
  try {
    const policy = (policyInput && policyInput[policyTag] === true) ? policyInput : normalizePolicy(policyInput ?? {});
    if (!call || typeof call !== 'object') return 'med-permissions: 缺少工具调用信息，按拒绝处理';
    const toolName = call.name;
    if (typeof toolName !== 'string' || toolName.length === 0) return 'med-permissions: 缺少工具名，按拒绝处理';
    if (policy.deniedTools.includes(toolName)) return 'med-permissions: 工具 ' + toolName + ' 在拒绝列表中，已拦截';
    if (policy.allowedTools.length > 0 && !policy.allowedTools.includes(toolName)) return 'med-permissions: 工具 ' + toolName + ' 不在只读白名单内，已拦截';
    const isWrite = policy.writeTools.includes(toolName);
    const isShell = policy.shellTools.includes(toolName);
    if (!isWrite && !isShell) return undefined;
    let args = call.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch (e) { return 'med-permissions: 工具参数不是合法 JSON，按拒绝处理'; }
    }
    if (args === undefined || args === null) args = {};
    if (typeof args !== 'object' || Array.isArray(args)) return 'med-permissions: 工具参数必须是对象，按拒绝处理';
    const cwdBase = (typeof call.cwd === 'string' && call.cwd[0] === '/') ? call.cwd : policy.workspaceRoot;
    if (isWrite && policy.protectedPaths.length > 0) {
      const targets = [];
      for (const key of writePathKeys) {
        if (Object.prototype.hasOwnProperty.call(args, key)) {
          const value = args[key];
          if (value === undefined || value === null) continue;
          if (typeof value !== 'string' || value.length === 0) return 'med-permissions: 写入路径参数无效，按拒绝处理';
          targets.push(value);
        }
      }
      if (targets.length === 0) return 'med-permissions: 写调用缺少目标路径，按拒绝处理';
      for (const raw of targets) {
        let target;
        try { target = resolveCallPath(raw, cwdBase); } catch (e) { return 'med-permissions: ' + e.message + '，按拒绝处理'; }
        for (const root of policy.protectedPaths) {
          if (isInside(target, root)) return 'med-permissions: 写入目标 ' + target + ' 位于受保护目录 ' + root + '，已拦截';
        }
      }
    }
    if (isShell && policy.blockedCommandRules.length > 0) {
      let command;
      for (const key of commandKeys) {
        if (Object.prototype.hasOwnProperty.call(args, key)) {
          const value = args[key];
          if (value === undefined || value === null) continue;
          if (typeof value !== 'string') return 'med-permissions: 命令参数不是字符串，按拒绝处理';
          command = value;
          break;
        }
      }
      if (typeof command !== 'string' || command.length === 0) return 'med-permissions: 命令调用缺少命令文本，按拒绝处理';
      for (const rule of policy.blockedCommandRules) {
        if (rule.regex.test(command)) return 'med-permissions: 命令命中受控规则 ' + rule.source + '，已拦截';
      }
    }
    return undefined;
  } catch (e) {
    const msg = (e && e.message !== undefined) ? String(e.message) : String(e);
    return 'med-permissions: 权限判定异常，按拒绝处理: ' + msg;
  }
}

export function apply(ctx, config = {}) {
  let configError = '';
  let defaultPolicy;
  try { defaultPolicy = normalizePolicy(config ?? {}); } catch (e) { configError = (e && e.message !== undefined) ? String(e.message) : String(e); defaultPolicy = normalizePolicy({}); }
  const sessionPolicies = new Map();
  const service = {
    installPolicy(policy) {
      const next = normalizePolicy(policy);
      const previousPolicy = defaultPolicy;
      const previousError = configError;
      defaultPolicy = next;
      configError = '';
      let active = true;
      return () => { if (!active) return; active = false; defaultPolicy = previousPolicy; configError = previousError; };
    },
    installSessionPolicy(sessionId, policy) {
      if (sessionId === undefined || sessionId === null || String(sessionId).length === 0) throw new Error('sessionId 必须非空');
      const key = String(sessionId);
      const next = normalizePolicy(policy);
      const hadPrevious = sessionPolicies.has(key);
      const previous = sessionPolicies.get(key);
      sessionPolicies.set(key, next);
      let active = true;
      return () => { if (!active) return; active = false; if (hadPrevious) sessionPolicies.set(key, previous); else sessionPolicies.delete(key); };
    }
  };
  ctx.provide(gateServiceName, service);
  const disposeGuard = ctx.tools.guard((exec) => {
    try {
      if (configError.length > 0) return 'med-permissions: 策略配置无效，按拒绝处理: ' + configError;
      const sessionId = exec?.agent?.session?.id;
      let policy = defaultPolicy;
      if (sessionId !== undefined && sessionId !== null) {
        const key = String(sessionId);
        if (sessionPolicies.has(key)) policy = sessionPolicies.get(key);
      }
      const sessionCwd = exec?.agent?.session?.header?.cwd;
      const call = {
        name: exec?.name,
        arguments: exec?.arguments,
        cwd: (typeof exec?.cwd === 'string' && exec.cwd[0] === '/') ? exec.cwd : ((typeof sessionCwd === 'string' && sessionCwd[0] === '/') ? sessionCwd : undefined)
      };
      return evaluateToolCall(call, policy);
    } catch (e) {
      const msg = (e && e.message !== undefined) ? String(e.message) : String(e);
      return 'med-permissions: 权限判定异常，按拒绝处理: ' + msg;
    }
  });
  ctx.effect(() => () => {
    try { if (typeof disposeGuard === 'function') disposeGuard(); } catch (e) {}
    sessionPolicies.clear();
  });
}