// LOCKED: false
/**
 * AutoBA 沙箱策略（role=permissions，DSH 0.2.2-rc.2）。
 *
 * 论文依据（AutoBA, Adv. Sci. 2024, §2.7 Security and Safety）：
 *  - 执行阶段在隔离的 sandbox 环境中进行；
 *  - 执行阶段对系统命令施加确定性限制，降低恶意命令风险；
 *  - Docker 容器化作为额外隔离层。
 *
 * 真实接入方式（扩展，不替换宿主循环，也不重复注册核心服务）：
 *  - 宿主 @deepseek-ai/dsh-sandbox-policy 已经以 `sandboxPolicy` 名称发布
 *    resolve / overrideOf / registerWritableRoot，并被 bash-sandbox / fs-sandbox /
 *    terminal-bash 在每次受限执行前读取。再次 ctx.provide('sandboxPolicy', ...)
 *    会直接让 Profile 加载失败，因此本 Entry 只扩展同一个真实服务实例：
 *      · resolve({session, mode?}) 的宿主字段（mode/workspaceRoot/
 *        additionalWritableRoots）原样保留；请求额外携带 command 或 path 时，
 *        追加确定性判定 decision('allow'|'deny') + reason；
 *      · 补齐 buildDockerCommand(command,{workspaceRoot}) 隔离包装命令生成。
 *    扩展和撤销都通过 ctx.effect 注册，插件卸载后恢复宿主原状。
 *  - 通过 ctx.tools.guard 把同一份判定接到真实执行 seam：guard 在工具本体
 *    分发前运行，deny 时返回原因，工具不会执行，模型收到明确的拒绝反馈。
 *
 * 所有判定都是纯函数（checkCommand / checkPath / buildDockerCommand），
 * 不读取环境变量、外部文件或密钥，不调用模型。
 */
import { isAbsolute, resolve as pathResolve, sep } from 'node:path'

export const name = 'autoba-sandbox-policy'

/** 依赖宿主 tools 服务（执行 seam）与 sandboxPolicy 服务（策略 seam）。 */
export const inject = ['tools', 'sandboxPolicy']

/** 合法 sandbox mode（与 @deepseek-ai/dsh-sandbox 的 SandboxMode 一致）。 */
export const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access']

/** 默认拒绝命令：破坏性、提权、网络外联与包管理类命令。 */
export const DEFAULT_DENIED_COMMANDS = [
  'rm', 'rmdir', 'shutdown', 'reboot', 'halt', 'poweroff', 'mkfs', 'fdisk', 'parted',
  'dd', 'mount', 'umount', 'chown', 'chmod', 'chgrp', 'sudo', 'su', 'passwd',
  'iptables', 'nft', 'systemctl', 'service', 'crontab', 'nc', 'ncat', 'netcat',
  'telnet', 'ssh', 'scp', 'rsync', 'curl', 'wget', 'pip', 'npm', 'yarn', 'apt',
  'apt-get', 'yum', 'dnf',
]

/** 默认允许命令：只读查看工具与生物信息分析工具。 */
export const DEFAULT_ALLOWED_COMMANDS = [
  'ls', 'cat', 'head', 'tail', 'grep', 'awk', 'sed', 'sort', 'uniq', 'wc', 'cut',
  'tr', 'find', 'echo', 'printf', 'pwd', 'which', 'env', 'python', 'python3',
  'Rscript', 'bash', 'sh', 'fastqc', 'trimmomatic', 'hisat2', 'samtools',
  'htseq-count', 'bowtie2', 'macs2', 'bedtools', 'bismark', 'stringtie',
  'featureCounts', 'minimap2', 'cellranger', 'scanpy', 'seurat',
]

/** shell 元字符：出现即视为复合命令（不做 shell 解释，直接拒绝）。 */
export const SHELL_METACHAR_PATTERN = /[;&|`$<>\n\r]|\$\(/

const DENY_PREFIX = 'autoba-sandbox-policy: '

/** 系统命令工具：参数名 command。 */
const SHELL_TOOLS = new Set(['bash', 'pwsh', 'terminal', 'terminal-bash'])

/** 只读文件工具：read-only 模式下仍允许读取工作区内文件。 */
const READ_TOOLS = new Set(['read', 'read_image'])

/** 写入类文件工具：受路径策略完全约束（read-only 模式直接拒绝）。 */
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor'])

/** 文件工具的参数名候选。 */
const PATH_ARGUMENT_KEYS = ['file_path', 'path', 'filePath']

/** 规范化 mode；非法值返回 null。 */
export function normalizeMode(mode) {
  if (typeof mode !== 'string') return null
  return SANDBOX_MODES.includes(mode) ? mode : null
}

/** 词法判定：target 是否位于 root 内（含 root 自身）。 */
export function isWithin(root, target) {
  if (typeof root !== 'string' || typeof target !== 'string') return false
  const r = pathResolve(root)
  const t = pathResolve(target)
  if (r === t) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return t.startsWith(prefix)
}

function rootsOf(options) {
  const roots = []
  if (typeof options.workspaceRoot === 'string' && options.workspaceRoot.length > 0) {
    roots.push(options.workspaceRoot)
  }
  if (Array.isArray(options.additionalWritableRoots)) {
    for (const root of options.additionalWritableRoots) {
      if (typeof root === 'string' && root.length > 0) roots.push(root)
    }
  }
  return roots
}

/**
 * 命令判定纯函数。
 *
 * @param {string} command 待执行命令。
 * @param {{mode?: string, workspaceRoot?: string, additionalWritableRoots?: string[],
 *   deniedCommands?: string[], allowedCommands?: string[], allowShellMetachars?: boolean}} [options]
 * @returns {{allowed: boolean, reason: string}}
 */
export function checkCommand(command, options) {
  const opts = options && typeof options === 'object' ? options : {}
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { allowed: false, reason: 'empty-command' }
  }
  const mode = normalizeMode(opts.mode) || 'workspace-write'
  if (mode === 'danger-full-access') return { allowed: true, reason: 'danger-full-access' }
  if (mode === 'read-only') return { allowed: false, reason: 'read-only-mode' }

  if (opts.allowShellMetachars !== true && SHELL_METACHAR_PATTERN.test(command)) {
    return { allowed: false, reason: 'shell-metacharacter' }
  }

  const denied = Array.isArray(opts.deniedCommands) ? opts.deniedCommands : DEFAULT_DENIED_COMMANDS
  const allowed = Array.isArray(opts.allowedCommands) ? opts.allowedCommands : DEFAULT_ALLOWED_COMMANDS

  const tokens = command.trim().split(/\s+/)
  const head = tokens[0]
  if (typeof head !== 'string' || head.length === 0) {
    return { allowed: false, reason: 'empty-command' }
  }
  const base = head.includes('/') ? head.slice(head.lastIndexOf('/') + 1) : head

  if (denied.includes(base)) return { allowed: false, reason: 'denied-command:' + base }
  if (!allowed.includes(base)) return { allowed: false, reason: 'not-in-allowlist:' + base }

  // 参数中的绝对路径必须落在工作区或附加可写根内。
  const roots = rootsOf(opts)
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.startsWith('-')) continue
    if (!isAbsolute(token)) continue
    if (roots.length === 0) return { allowed: false, reason: 'absolute-path-without-workspace' }
    if (!roots.some((root) => isWithin(root, token))) {
      return { allowed: false, reason: 'path-outside-workspace:' + token }
    }
  }

  return { allowed: true, reason: 'allowed' }
}

/**
 * 路径判定纯函数（词法边界；符号链接解析由宿主文件沙箱负责）。
 *
 * @param {string} target 待访问路径。
 * @param {{mode?: string, workspaceRoot?: string, additionalWritableRoots?: string[]}} [options]
 * @returns {{allowed: boolean, reason: string}}
 */
export function checkPath(target, options) {
  const opts = options && typeof options === 'object' ? options : {}
  if (typeof target !== 'string' || target.length === 0) {
    return { allowed: false, reason: 'empty-path' }
  }
  const mode = normalizeMode(opts.mode) || 'workspace-write'
  if (mode === 'danger-full-access') return { allowed: true, reason: 'danger-full-access' }
  if (mode === 'read-only') return { allowed: false, reason: 'read-only-mode' }

  const roots = rootsOf(opts)
  if (roots.length === 0) return { allowed: false, reason: 'no-workspace-root' }
  const ok = roots.some((root) => isWithin(root, target))
  return ok ? { allowed: true, reason: 'allowed' } : { allowed: false, reason: 'path-outside-workspace' }
}

/**
 * 生成 Docker 隔离包装命令（确定性字符串拼接，不执行）。
 *
 * @param {string} command
 * @param {{workspaceRoot?: string, image?: string, network?: 'none'|'host'}} [options]
 * @returns {string}
 */
export function buildDockerCommand(command, options) {
  const opts = options && typeof options === 'object' ? options : {}
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new Error('buildDockerCommand: command must be a non-empty string')
  }
  const image = typeof opts.image === 'string' && opts.image.length > 0 ? opts.image : 'autoba-runtime:latest'
  const workspaceRoot = typeof opts.workspaceRoot === 'string' && opts.workspaceRoot.length > 0
    ? opts.workspaceRoot
    : null
  const network = opts.network === 'host' ? 'host' : 'none'
  const parts = ['docker', 'run', '--rm', '-i', '--network', network]
  if (workspaceRoot) parts.push('-v', workspaceRoot + ':/workspace', '-w', '/workspace')
  parts.push(image, 'bash', '-lc', command)
  return parts.join(' ')
}

function policyOptions(policy) {
  return {
    mode: policy && typeof policy.mode === 'string' ? policy.mode : undefined,
    workspaceRoot: policy && typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : undefined,
    additionalWritableRoots: policy && Array.isArray(policy.additionalWritableRoots)
      ? policy.additionalWritableRoots
      : [],
  }
}

/**
 * 在真实 sandboxPolicy 服务之上构造扩展（纯构造，不改动入参）。
 *
 * 宿主契约字段原样保留（mode/workspaceRoot/additionalWritableRoots 以及
 * overrideOf/registerWritableRoot 都来自宿主实例）；只有请求携带 command 或
 * path 时才追加 decision / reason，宿主既有调用方会忽略这两个附加字段。
 *
 * @param {{resolve: Function}} host 真实 sandboxPolicy 服务实例。
 * @returns {{resolve: Function, buildDockerCommand: Function}}
 */
export function augmentSandboxPolicy(host) {
  if (!host || typeof host.resolve !== 'function') {
    throw new Error('augmentSandboxPolicy: host sandboxPolicy service with resolve() is required')
  }
  const hostResolve = host.resolve.bind(host)

  function resolve(request) {
    const policy = hostResolve(request)
    if (!request || typeof request !== 'object') return policy
    let verdict
    if (typeof request.command === 'string') {
      verdict = checkCommand(request.command, policyOptions(policy))
    } else if (typeof request.path === 'string') {
      verdict = checkPath(request.path, policyOptions(policy))
    }
    if (!verdict) return policy
    return { ...policy, decision: verdict.allowed ? 'allow' : 'deny', reason: verdict.reason }
  }

  function buildDocker(requestCommand, options) {
    return buildDockerCommand(requestCommand, options)
  }

  return { resolve, buildDockerCommand: buildDocker }
}

function sessionOf(exec) {
  const agent = exec && typeof exec === 'object' ? exec.agent : undefined
  const session = agent && typeof agent === 'object' ? agent.session : undefined
  return session && typeof session === 'object' && typeof session.id === 'string' ? session : undefined
}

/**
 * 构造真实执行 seam 的 guard：命中拒绝时返回带原因的文字，
 * 宿主 tools 流水线会把它物化为模型可见的拒绝（不执行工具本体）。
 *
 * @param {{resolve: Function}} host 真实 sandboxPolicy 服务实例。
 * @returns {(exec: {name?: string, arguments?: unknown, agent?: unknown}) => (string|undefined)}
 */
export function createExecutionGuard(host) {
  if (!host || typeof host.resolve !== 'function') {
    throw new Error('createExecutionGuard: host sandboxPolicy service with resolve() is required')
  }
  const hostResolve = host.resolve.bind(host)

  return function autobaSandboxGuard(exec) {
    if (!exec || typeof exec !== 'object') return undefined
    const session = sessionOf(exec)
    if (!session) return undefined
    const toolName = typeof exec.name === 'string' ? exec.name : ''
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}

    let policy
    try {
      policy = hostResolve({ session })
    } catch {
      // 无法解析策略时失败关闭：不把未判定调用放行到执行阶段。
      return DENY_PREFIX + 'policy-unavailable'
    }
    const options = policyOptions(policy)

    if (SHELL_TOOLS.has(toolName) && typeof args.command === 'string') {
      const verdict = checkCommand(args.command, options)
      return verdict.allowed ? undefined : DENY_PREFIX + verdict.reason
    }

    if (WRITE_TOOLS.has(toolName) || READ_TOOLS.has(toolName)) {
      const key = PATH_ARGUMENT_KEYS.find((candidate) => typeof args[candidate] === 'string')
      if (!key) return undefined
      // read-only 模式下只读文件工具仍可读取工作区；写入类工具被完全拒绝。
      const pathMode = READ_TOOLS.has(toolName) && options.mode === 'read-only'
        ? 'workspace-write'
        : options.mode
      const verdict = checkPath(args[key], { ...options, mode: pathMode })
      return verdict.allowed ? undefined : DENY_PREFIX + verdict.reason
    }

    return undefined
  }
}

function hostSandboxPolicy(ctx) {
  let host
  if (ctx && typeof ctx.reflect === 'object' && ctx.reflect !== null
    && typeof ctx.reflect.get === 'function') {
    host = ctx.reflect.get('sandboxPolicy')
  }
  if ((!host || typeof host.resolve !== 'function') && ctx && typeof ctx.sandboxPolicy === 'object') {
    host = ctx.sandboxPolicy
  }
  return host
}

/**
 * Cordis 插件入口：扩展真实 sandboxPolicy 服务 + 注册执行 guard。
 * 所有改动都通过 ctx.effect 注册撤销函数，插件卸载时恢复宿主原状。
 */
export function apply(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new Error('apply: a Cordis Context is required')
  const host = hostSandboxPolicy(ctx)
  if (!host || typeof host.resolve !== 'function') {
    throw new Error('autoba-sandbox-policy requires @deepseek-ai/dsh-sandbox-policy (ctx.sandboxPolicy)')
  }
  if (!ctx.tools || typeof ctx.tools.guard !== 'function') {
    throw new Error('autoba-sandbox-policy requires the host tools service (ctx.tools.guard)')
  }

  const extension = augmentSandboxPolicy(host)
  const hadOwnResolve = Object.prototype.hasOwnProperty.call(host, 'resolve')
  const previousResolve = host.resolve
  const hadOwnDocker = Object.prototype.hasOwnProperty.call(host, 'buildDockerCommand')
  const previousDocker = host.buildDockerCommand

  const install = () => {
    host.resolve = extension.resolve
    host.buildDockerCommand = extension.buildDockerCommand
    return () => {
      if (hadOwnResolve) host.resolve = previousResolve
      else delete host.resolve
      if (hadOwnDocker) host.buildDockerCommand = previousDocker
      else delete host.buildDockerCommand
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(install, 'autoba-sandbox-policy.extendSandboxPolicy')
    ctx.effect(() => ctx.tools.guard(createExecutionGuard(host)), 'autoba-sandbox-policy.executionGuard')
  } else {
    install()
    ctx.tools.guard(createExecutionGuard(host))
  }
}
