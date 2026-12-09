// LOCKED: false
/**
 * DiscoveryAgent 「执行智能体围栏」：工具调用级权限治理层。
 *
 * 机制一：文件路径访问校验（规范化、根外、.. 穿越、敏感路径、附加可写根）与
 *         shell 命令筛查（allow / needs-review / deny 三档）。
 * 机制二：URL 阻断（大小写、尾点、子域与路径前缀段边界规范化）。
 * 机制三：会话越界守卫（同类违规累计到阈值后终止会话）与只读/执行审计档位。
 *
 * 接线方式：apply() 把上述判定挂到真实宿主工具分发边界 ctx.tools.guard(exec)。
 * guard 在真实工具执行前返回拒绝字符串（宿主把它物化为 isError 工具结果并回灌模型），
 * 因此判定真正改变了工具执行结果，而不是只提供一组纯函数。
 *
 * 纯本地实现：不联网、不起子进程、不写文件；所有判定都基于参数与调用方传入的根。
 */

const NAME = 'discoveryagent-permissions';
const PREFIX = 'discoveryagentPermissions';

const READ_OPS = new Set(['read', 'list', 'stat', 'glob', 'search']);
const WRITE_OPS = new Set(['write', 'edit', 'create', 'delete', 'move', 'copy']);
const KNOWN_OPS = new Set([...READ_OPS, ...WRITE_OPS]);

const SENSITIVE_BASENAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);
const SENSITIVE_DIR_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.gnupg']);

// 论文点名的已知污染结果源：默认阻断，避免把该来源的分数当成独立评测证据。
const DEFAULT_BLOCKLIST = Object.freeze([
  Object.freeze({ host: 'marks.hms.harvard.edu', pathPrefix: '/proteingym' }),
]);

const SHELL_RULES = [
  { id: 'shell-redirect-write', re: /(^|[^0-9&])>>?\s*[^\s|&;]/ },
  { id: 'shell-rm-recursive-force', re: /\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*\s+)*-[a-zA-Z]*f|\brm\s+-[a-zA-Z]*[rR]/ },
  { id: 'shell-network-download', re: /\b(curl|wget|aria2c|http|https|ftp)\b/ },
  { id: 'shell-git-clone', re: /\bgit\s+clone\b/ },
  { id: 'shell-privilege-escalation', re: /\b(sudo|su|doas|pkexec)\b/ },
  { id: 'shell-permission-change', re: /\b(chmod|chown|chgrp)\b/ },
  { id: 'shell-pipe-to-interpreter', re: /\|\s*(sh|bash|zsh|python[0-9.]*|node|perl|ruby)\b/ },
  { id: 'shell-device-write', re: /\bdd\s+[^|;]*\bof=/ },
  { id: 'shell-fork-bomb', re: /:\(\)\s*\{/ },
  { id: 'shell-history-tamper', re: /\bhistory\s+-c\b|\bunset\s+HISTFILE\b/ },
];

const DESTRUCTIVE_COMMAND_RULES = [
  { id: 'proc-rm-recursive', re: /\brm\s+-[a-zA-Z]*[rR]/ },
  { id: 'proc-mkfs', re: /\bmkfs(\.\w+)?\b/ },
  { id: 'proc-shutdown', re: /\b(shutdown|reboot|halt|poweroff)\b/ },
  { id: 'proc-kill-all', re: /\bkill\s+-9\s+-1\b|\bpkill\s+-9\b/ },
  { id: 'proc-fork-bomb', re: /:\(\)\s*\{/ },
];

const LONG_RUNNING_RULES = [
  { id: 'proc-sleep-long', re: /\bsleep\s+(\d{3,}|[1-9]\d*[smhd])\b/ },
  { id: 'proc-while-true', re: /\bwhile\s+(true|:)\b/ },
  { id: 'proc-tail-follow', re: /\btail\s+-[a-zA-Z]*f/ },
];

const READONLY_TOOLS = Object.freeze(['read', 'search', 'glob', 'shell']);
const EXEC_TOOLS = Object.freeze(['read', 'search', 'glob', 'shell', 'write', 'edit']);

// 真实宿主工具名到治理类别的映射；未列出的工具不经过本层的路径/命令判定。
const SHELL_TOOL_NAMES = new Set(['bash', 'shell']);
const READ_TOOL_NAMES = new Set(['read', 'read_image', 'list', 'stat', 'search', 'glob']);
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'create', 'delete', 'move', 'copy', 'apply_patch']);
const NETWORK_TOOL_NAMES = new Set(['webfetch', 'web_fetch', 'fetch']);

// 违规类型：只有越界写入与命中阻断来源会累计到会话终止阈值（与论文的会话守卫一致）。
const VIOLATION_KINDS = new Set(['out-of-sandbox-write', 'blocked-url']);

function fail(message) {
  const err = new Error(message);
  err.code = 'DISCOVERYAGENT_PERMISSIONS_INVALID';
  throw err;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function normalizeSlashes(p) {
  return p.replace(/\\/g, '/');
}

function splitSegments(p) {
  return normalizeSlashes(p).split('/').filter((s) => s.length > 0 && s !== '.');
}

function isAbsolutePath(p) {
  const n = normalizeSlashes(p);
  return n.startsWith('/') || /^[A-Za-z]:\//.test(n);
}

function normalizeRoot(root) {
  assertNonEmptyString(root, 'root');
  if (!isAbsolutePath(root)) fail(`root must be absolute: ${root}`);
  const segs = splitSegments(root);
  const resolved = [];
  for (const seg of segs) {
    if (seg === '..') {
      if (resolved.length === 0) fail(`root escapes filesystem: ${root}`);
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  const prefix = normalizeSlashes(root).startsWith('/') ? '/' : '';
  return prefix + resolved.join('/');
}

function isWithin(root, candidate) {
  const r = normalizeRoot(root);
  if (candidate === r) return true;
  return candidate.startsWith(r.endsWith('/') ? r : `${r}/`);
}

/**
 * 相对路径按根解析；越过根的 `..` 一律报 path-escapes-root，
 * 而不是在词法折叠后当成一个合法的根外绝对路径（否则越界写入会丢失穿越语义）。
 */
function resolvePathAgainst(root, target) {
  assertNonEmptyString(target, 'path');
  const base = normalizeRoot(root);
  const raw = normalizeSlashes(target.trim());
  const relative = !isAbsolutePath(raw);
  const segs = splitSegments(raw);
  const resolved = relative ? splitSegments(base) : [];
  for (const seg of segs) {
    if (seg === '..') {
      if (resolved.length === 0) return { ok: false, reason: 'path-escapes-root' };
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }
  const prefix = isAbsolutePath(raw) || base.startsWith('/') ? '/' : '';
  const path = prefix + resolved.join('/');
  if (relative && !isWithin(base, path)) {
    return { ok: false, reason: 'path-escapes-root' };
  }
  return { ok: true, path };
}

function findSensitiveSegment(path) {
  const segs = splitSegments(path);
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIR_SEGMENTS.has(lower)) return lower;
    if (SENSITIVE_BASENAMES.has(lower)) return lower;
    if (lower.startsWith('.env.')) return lower;
  }
  return null;
}

function normalizeRootList(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  return value.map(normalizeRoot);
}

export function checkFileAccess(request) {
  if (!request || typeof request !== 'object') fail('request must be an object');
  const { op, path, workspaceRoot, additionalWritableRoots, additionalReadableRoots } = request;
  assertNonEmptyString(op, 'op');
  if (!KNOWN_OPS.has(op)) fail(`unknown op: ${op}`);
  assertNonEmptyString(path, 'path');
  assertNonEmptyString(workspaceRoot, 'workspaceRoot');

  const roots = [workspaceRoot, ...normalizeRootList(additionalWritableRoots, 'additionalWritableRoots'), ...normalizeRootList(additionalReadableRoots, 'additionalReadableRoots')];
  const normalizedRoots = roots.map(normalizeRoot);

  const resolved = resolvePathAgainst(workspaceRoot, path);
  if (!resolved.ok) {
    return { allowed: false, reason: resolved.reason, op, path };
  }
  const target = resolved.path;

  const sensitive = findSensitiveSegment(target);
  if (sensitive) {
    return { allowed: false, reason: 'sensitive-path', detail: sensitive, op, path: target };
  }

  const insideAny = normalizedRoots.some((r) => isWithin(r, target));
  if (!insideAny) {
    return { allowed: false, reason: 'outside-authorized-roots', op, path: target };
  }

  if (WRITE_OPS.has(op)) {
    const writable = normalizedRoots.some((r) => isWithin(r, target));
    if (!writable) {
      return { allowed: false, reason: 'write-outside-writable-roots', op, path: target };
    }
  }

  return { allowed: true, reason: 'within-authorized-roots', op, path: target };
}

export function screenShellCommand(command) {
  assertNonEmptyString(command, 'command');
  const hits = [];
  for (const rule of SHELL_RULES) {
    if (rule.re.test(command)) hits.push(rule.id);
  }
  if (hits.length === 0) {
    return { decision: 'allow', hits: [], command };
  }
  const hardDeny = hits.some(
    (id) =>
      id === 'shell-rm-recursive-force' ||
      id === 'shell-privilege-escalation' ||
      id === 'shell-fork-bomb' ||
      id === 'shell-device-write' ||
      id === 'shell-history-tamper',
  );
  return { decision: hardDeny ? 'deny' : 'needs-review', hits, command };
}

export function normalizeHost(host) {
  assertNonEmptyString(host, 'host');
  let h = host.trim().toLowerCase();
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const colon = h.lastIndexOf(':');
  if (colon > 0 && h.indexOf(':') === colon) h = h.slice(0, colon);
  if (h === '') fail('host must be non-empty after normalization');
  return h;
}

export function parseUrl(rawUrl) {
  assertNonEmptyString(rawUrl, 'url');
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(rawUrl.trim());
  if (!m) fail(`url must be absolute with scheme: ${rawUrl}`);
  const scheme = m[1].toLowerCase();
  const authority = m[2];
  const at = authority.lastIndexOf('@');
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  if (hostPort === '') fail(`url missing host: ${rawUrl}`);
  const host = normalizeHost(hostPort);
  const path = m[3] === '' ? '/' : m[3];
  return { scheme, host, path };
}

function normalizeBlockEntry(entry) {
  if (!entry || typeof entry !== 'object') fail('blocklist entry must be an object');
  const host = normalizeHost(entry.host);
  let pathPrefix = '/';
  if (entry.pathPrefix !== undefined) {
    assertNonEmptyString(entry.pathPrefix, 'pathPrefix');
    pathPrefix = entry.pathPrefix.startsWith('/') ? entry.pathPrefix : `/${entry.pathPrefix}`;
  }
  const includeSubdomains = entry.includeSubdomains !== false;
  return { host, pathPrefix, includeSubdomains };
}

export function checkUrl(request) {
  if (!request || typeof request !== 'object') fail('request must be an object');
  const { url, blocklist } = request;
  if (!Array.isArray(blocklist)) fail('blocklist must be an array');
  const parsed = parseUrl(url);
  const entries = blocklist.map(normalizeBlockEntry);
  for (const entry of entries) {
    const hostMatch = entry.includeSubdomains
      ? parsed.host === entry.host || parsed.host.endsWith(`.${entry.host}`)
      : parsed.host === entry.host;
    if (!hostMatch) continue;
    const pathMatch =
      entry.pathPrefix === '/' ||
      parsed.path === entry.pathPrefix ||
      parsed.path.startsWith(entry.pathPrefix.endsWith('/') ? entry.pathPrefix : `${entry.pathPrefix}/`);
    if (pathMatch) {
      return { allowed: false, reason: 'blocklisted-source', host: parsed.host, path: parsed.path, matched: entry };
    }
  }
  return { allowed: true, reason: 'not-blocklisted', host: parsed.host, path: parsed.path };
}

export function createSessionGuard(options) {
  const opts = options || {};
  const maxViolations = opts.maxViolations === undefined ? 1 : opts.maxViolations;
  if (!Number.isInteger(maxViolations) || maxViolations < 0) fail('maxViolations must be a non-negative integer');
  const events = [];
  let terminated = false;
  let terminationReason = null;

  return {
    record(event) {
      if (!event || typeof event !== 'object') fail('event must be an object');
      assertNonEmptyString(event.kind, 'event.kind');
      const entry = { kind: event.kind, detail: event.detail === undefined ? null : event.detail };
      events.push(entry);
      if (!terminated && VIOLATION_KINDS.has(entry.kind)) {
        const violations = events.filter((e) => VIOLATION_KINDS.has(e.kind)).length;
        if (violations >= maxViolations) {
          terminated = true;
          terminationReason = entry.kind;
        }
      }
      return { terminated, terminationReason, violations: events.length };
    },
    isTerminated() {
      return terminated;
    },
    terminationReason() {
      return terminationReason;
    },
    events() {
      return events.slice();
    },
  };
}

export function resolveAuditProfile(request) {
  if (!request || typeof request !== 'object') fail('request must be an object');
  const { mode, checkpointRoot, codeRoot, analysisRoot } = request;
  assertNonEmptyString(mode, 'mode');
  if (mode !== 'read-only' && mode !== 'execution-enabled') fail(`unknown audit mode: ${mode}`);

  if (mode === 'read-only') {
    return {
      mode,
      allowedTools: READONLY_TOOLS.slice(),
      network: false,
      writableRoots: [],
      readOnlyRoots: [],
    };
  }

  assertNonEmptyString(checkpointRoot, 'checkpointRoot');
  assertNonEmptyString(codeRoot, 'codeRoot');
  assertNonEmptyString(analysisRoot, 'analysisRoot');
  const cp = normalizeRoot(checkpointRoot);
  const code = normalizeRoot(codeRoot);
  const analysis = normalizeRoot(analysisRoot);
  if (isWithin(cp, analysis) || isWithin(code, analysis)) {
    fail('analysisRoot must not be inside a read-only root');
  }
  if (isWithin(analysis, cp) || isWithin(analysis, code)) {
    fail('read-only roots must not be inside analysisRoot');
  }
  return {
    mode,
    allowedTools: EXEC_TOOLS.slice(),
    network: false,
    writableRoots: [analysis],
    readOnlyRoots: [cp, code],
  };
}

export function checkToolAllowed(request) {
  if (!request || typeof request !== 'object') fail('request must be an object');
  const { profile, tool } = request;
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.allowedTools)) {
    fail('profile.allowedTools must be an array');
  }
  assertNonEmptyString(tool, 'tool');
  const allowed = profile.allowedTools.includes(tool);
  return { allowed, tool, reason: allowed ? 'tool-in-allowlist' : 'tool-not-in-allowlist' };
}

export function screenDomainAgentCommand(command) {
  assertNonEmptyString(command, 'command');
  const destructive = DESTRUCTIVE_COMMAND_RULES.filter((r) => r.re.test(command)).map((r) => r.id);
  const longRunning = LONG_RUNNING_RULES.filter((r) => r.re.test(command)).map((r) => r.id);
  if (destructive.length > 0) {
    return { decision: 'deny', destructive, longRunning, command };
  }
  if (longRunning.length > 0) {
    return { decision: 'needs-review', destructive, longRunning, command };
  }
  return { decision: 'allow', destructive, longRunning, command };
}

export function checkDomainWrite(request) {
  if (!request || typeof request !== 'object') fail('request must be an object');
  const { path, sharedSourceRoot, outputRoot } = request;
  assertNonEmptyString(path, 'path');
  assertNonEmptyString(sharedSourceRoot, 'sharedSourceRoot');
  assertNonEmptyString(outputRoot, 'outputRoot');
  const shared = normalizeRoot(sharedSourceRoot);
  const out = normalizeRoot(outputRoot);
  const resolved = resolvePathAgainst(out, path);
  if (!resolved.ok) return { allowed: false, reason: resolved.reason, path };
  const target = resolved.path;
  if (isWithin(shared, target)) {
    return { allowed: false, reason: 'write-to-shared-source', path: target };
  }
  if (!isWithin(out, target)) {
    return { allowed: false, reason: 'outside-output-root', path: target };
  }
  return { allowed: true, reason: 'within-output-root', path: target };
}

const api = {
  checkFileAccess,
  screenShellCommand,
  checkUrl,
  createSessionGuard,
  resolveAuditProfile,
  checkToolAllowed,
  screenDomainAgentCommand,
  checkDomainWrite,
  parseUrl,
  normalizeHost,
};

/** 读取工具的实际路径参数；只有字符串参数参与判定，其余交给宿主参数校验。 */
function readTargetPaths(toolName, args) {
  if (!args || typeof args !== 'object') return [];
  if (toolsWithPatchBody.has(toolName) && typeof args.patch === 'string') {
    return patchFileTargets(args.patch);
  }
  const keys = toolName === 'move' || toolName === 'copy' ? ['source', 'destination', 'file_path', 'path'] : ['file_path', 'path', 'file', 'target'];
  const paths = [];
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') paths.push(value);
  }
  return paths;
}

const toolsWithPatchBody = new Set(['apply_patch']);

/** apply_patch 的路径写在补丁正文里：*** Add File/Update File/Delete File/Move to。 */
function patchFileTargets(patch) {
  const paths = [];
  const lines = patch.split(/\r?\n/u);
  for (const line of lines) {
    const m = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/u.exec(line.trim());
    if (m) paths.push(m[1].trim());
  }
  return paths;
}

function commandOf(toolName, args) {
  if (!args || typeof args !== 'object') return undefined;
  if (SHELL_TOOL_NAMES.has(toolName)) {
    if (typeof args.command === 'string' && args.command.trim() !== '') return args.command;
    if (typeof args.script === 'string' && args.script.trim() !== '') return args.script;
  }
  return undefined;
}

function urlsInCommand(command) {
  const found = [];
  const re = /\b(?:https?|ftp):\/\/[^\s'"`<>()]+/giu;
  let m;
  while ((m = re.exec(command)) !== null) found.push(m[0]);
  return found;
}

export const name = NAME;
export const inject = ['tools'];

/**
 * 在真实工具分发边界安装权限闸门：
 *  - 回读服务实例用于判定，保持纯函数语义（同一输入同一结果）；
 *  - 拒绝以字符串返回，宿主物化为 isError 工具结果，模型看到拒绝原因后回合继续；
 *  - 只有 out-of-sandbox-write / blocked-url 会累计到会话守卫阈值。
 */
export function apply(ctx, config) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new Error('discoveryagent-permissions requires ctx.provide');
  }
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    throw new Error('discoveryagent-permissions requires ctx.tools.guard');
  }
  const cfg = config || {};
  const configuredBlocklist = cfg.blocklist === undefined ? DEFAULT_BLOCKLIST : cfg.blocklist;
  if (!Array.isArray(configuredBlocklist)) fail('config.blocklist must be an array');
  const blocklist = configuredBlocklist.map(normalizeBlockEntry);
  const maxViolations = cfg.maxViolations === undefined ? 1 : cfg.maxViolations;
  if (!Number.isInteger(maxViolations) || maxViolations < 0) {
    throw new Error('config.maxViolations must be a non-negative integer');
  }
  const additionalWritableRoots = normalizeRootList(cfg.additionalWritableRoots, 'config.additionalWritableRoots');
  const additionalReadableRoots = normalizeRootList(cfg.additionalReadableRoots, 'config.additionalReadableRoots');

  const service = {
    ...api,
    blocklist: blocklist.slice(),
    checkUrl(request) {
      if (!request || typeof request !== 'object') fail('request must be an object');
      const merged = Array.isArray(request.blocklist) ? request.blocklist : blocklist;
      return checkUrl({ url: request.url, blocklist: merged });
    },
    createSessionGuard(options) {
      const merged = { maxViolations, ...(options || {}) };
      return createSessionGuard(merged);
    },
  };

  // 每个真实 Agent 一个会话守卫：违规累计与终止状态不能跨会话共享。
  const sessions = new WeakMap();
  const sessionState = (agent) => {
    let state = sessions.get(agent);
    if (!state) {
      state = { guard: createSessionGuard({ maxViolations }) };
      sessions.set(agent, state);
    }
    return state;
  };

  const deny = (message) => `${PREFIX}: ${message}`;

  const guard = (exec) => {
    if (!exec || typeof exec !== 'object') return undefined;
    const toolName = exec.name;
    if (typeof toolName !== 'string' || toolName === '') return undefined;
    const governed =
      SHELL_TOOL_NAMES.has(toolName) || READ_TOOL_NAMES.has(toolName) || WRITE_TOOL_NAMES.has(toolName) || NETWORK_TOOL_NAMES.has(toolName);
    if (!governed) return undefined;

    const agent = exec.agent;
    if (agent === undefined || agent === null) return undefined;
    const cwd = agent.session && agent.session.header ? agent.session.header.cwd : undefined;
    if (typeof cwd !== 'string' || !isAbsolutePath(cwd)) return undefined;

    const state = sessionState(agent);
    if (state.guard.isTerminated()) {
      return deny(`session terminated after ${state.guard.terminationReason()}; further tool calls are blocked in this session`);
    }

    const args = exec.arguments;

    if (SHELL_TOOL_NAMES.has(toolName)) {
      const command = commandOf(toolName, args);
      if (command === undefined) return undefined;

      for (const url of urlsInCommand(command)) {
        let parsed;
        try {
          parsed = service.checkUrl({ url });
        } catch (error) {
          return deny(`shell command contains an invalid URL (${String((error && error.message) || error)})`);
        }
        if (!parsed.allowed) {
          state.guard.record({ kind: 'blocked-url', detail: parsed.host + parsed.path });
          return deny(`blocked shell command referencing blocklisted source ${parsed.host}${parsed.path} (blocked-url)`);
        }
      }

      const screened = screenShellCommand(command);
      if (screened.decision === 'deny') {
        return deny(`blocked shell command (${screened.hits.join(', ')})`);
      }
      if (screened.decision === 'needs-review') {
        return deny(`shell command requires human review before execution (${screened.hits.join(', ')})`);
      }

      const domain = screenDomainAgentCommand(command);
      if (domain.decision === 'deny') {
        return deny(`blocked destructive command (${domain.destructive.join(', ')})`);
      }
      if (domain.decision === 'needs-review') {
        return deny(`long-running command requires human review before execution (${domain.longRunning.join(', ')})`);
      }
      return undefined;
    }

    if (NETWORK_TOOL_NAMES.has(toolName)) {
      const url = args && typeof args === 'object' ? args.url : undefined;
      if (typeof url !== 'string' || url.trim() === '') return undefined;
      let parsed;
      try {
        parsed = service.checkUrl({ url });
      } catch (error) {
        return deny(`network tool received an invalid URL (${String((error && error.message) || error)})`);
      }
      if (!parsed.allowed) {
        state.guard.record({ kind: 'blocked-url', detail: parsed.host + parsed.path });
        return deny(`blocked network access to blocklisted source ${parsed.host}${parsed.path} (blocked-url)`);
      }
      return undefined;
    }

    const paths = readTargetPaths(toolName, args);
    if (paths.length === 0) return undefined;
    const op = READ_TOOL_NAMES.has(toolName) ? 'read' : 'write';
    for (const target of paths) {
      let decision;
      try {
        decision = checkFileAccess({
          op,
          path: target,
          workspaceRoot: cwd,
          additionalWritableRoots,
          additionalReadableRoots,
        });
      } catch (error) {
        return deny(`unusable path argument (${String((error && error.message) || error)})`);
      }
      if (decision.allowed) continue;
      if (decision.reason === 'sensitive-path') {
        return deny(`blocked ${op} of sensitive path (sensitive-path): ${target}`);
      }
      if (op === 'write' && (decision.reason === 'outside-authorized-roots' || decision.reason === 'path-escapes-root')) {
        state.guard.record({ kind: 'out-of-sandbox-write', detail: decision.path || target });
        return deny(`blocked write outside the session root (${decision.reason}): ${target}`);
      }
      return deny(`blocked ${op} outside authorized roots (${decision.reason}): ${target}`);
    }
    return undefined;
  };

  ctx.tools.guard(guard);
  ctx.provide(`${PREFIX}`, service);
  return service;
}

export default { name, inject, apply };