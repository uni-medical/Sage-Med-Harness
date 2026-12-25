// LOCKED: false
import { spawn } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'

/** Result of one shell-free child process call made by the Forge. */
export interface ProcessResult {
  exitCode: number
  stdout: string
  stderr: string
  /** Set by the supervisor only. Child stderr may be very long or misleading. */
  limitError?: `process output exceeded ${number} bytes` | `process timed out after ${number} ms`
}

const inheritedLocks = new AsyncLocalStorage<readonly number[]>()
const processDeadline = new AsyncLocalStorage<number>()

/** Bound subprocesses for one operation without changing other concurrent callers. */
export function withProcessDeadline<T>(budgetMs: number, operation: () => T): T {
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > 3_600_000) throw new Error('invalid installation budget')
  const deadline = performance.now() + budgetMs
  return processDeadline.run(Math.min(deadline, processDeadline.getStore() ?? Infinity), operation)
}

/** Compensating actions keep their own cleanup allowance after forward work expires. */
export function withProcessRecovery<T>(operation: () => T): T {
  return processDeadline.run(performance.now() + 120_000, operation)
}

/** Long installs can use the remaining budget. Short probes retain their own cap. */
export function remainingProcessTimeout(limitMs = 0): number {
  const deadline = processDeadline.getStore()
  if (deadline === undefined) return limitMs
  const remaining = Math.ceil(deadline - performance.now())
  if (remaining <= 0) throw new Error('installation process timed out before launch: budget exhausted')
  return limitMs === 0 ? remaining : Math.min(limitMs, remaining)
}

/** 数据：当前操作持有的本地锁描述符；算法：子进程保留它，防止主 CLI 先退出时并发写入。 */
export function withProcessLock<T>(descriptor: number, operation: () => T): T {
  return inheritedLocks.run([...(inheritedLocks.getStore() ?? []), descriptor], operation)
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

/** Resolve standard npm/Corepack Node shims without interpreting batch syntax. */
function windowsNodeShim(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, seen = new Set<string>()): readonly string[] {
  const command = argv[0]!
  if (!/\.(?:cmd|bat)$/i.test(command)) return argv
  // Match Node's case-insensitive Windows environment lookup, including an
  // explicit env supplied by the caller. Do not fall back to the host PATH.
  const pathKey = Object.keys(env).sort().find(key => key.toLowerCase() === 'path')
  const candidates = /[\\/]/.test(command) || isAbsolute(command)
    ? [resolve(cwd, command)]
    : [resolve(cwd, command), ...(env[pathKey ?? 'PATH'] ?? '').split(';').filter(Boolean).map(directory => resolve(cwd, directory.replace(/^"|"$/g, ''), command))]
  const shim = candidates.find(isFile)
  if (shim === undefined) throw new Error(`Windows command shim was not found: ${command}`)
  const key = shim.toLowerCase()
  if (seen.has(key) || seen.size >= 8) throw new Error(`Windows command shim forwarding cycle or depth limit: ${shim}`)
  seen.add(key)
  const source = readFileSync(shim, 'utf8')
  // DSH activation and provider launchers have a deliberately small template:
  // one quoted argv, optional batch forwarding, and exit-code propagation.
  // Decode that template into argv rather than invoking cmd.exe, including the
  // second provider shim used by npm installations.
  const managed = /^@echo off\r?\n(?:(rem dsh-med owner: [^\r\n]+)\r?\n)?(?:call )?((?:"[^"\r\n]*"[ \t]*)+) %\*\r?\nexit \/b %errorlevel%\r?\n?$/i.exec(source)
  if (managed !== null) {
    const prefix = [...managed[2]!.matchAll(/"([^"\r\n]*)"/g)].map(match => {
      const value = match[1]!.replaceAll('%%', '%')
      return managed[1] === undefined ? value : value.replaceAll('^^', '^')
    })
    if (prefix[0] === undefined || !isAbsolute(prefix[0])) throw new Error(`Windows launcher must contain an absolute executable path: ${shim}`)
    return windowsNodeShim([...prefix, ...argv.slice(1)], cwd, env, seen)
  }
  const targets = new Set<string>()
  // npm cmd-shim and Corepack both directly forward %* to a JS entrypoint.
  // Only these literal, shim-relative forms are supported; never expand a
  // batch variable or send caller arguments through cmd.exe.
  const direct = /(?:"(?:%_prog%|%~dp0[\\/]node\.exe|%dp0%[\\/]node\.exe)"|\bnode)\s+"%(?:~dp0|dp0%)[\\/]([^"%\r\n]+\.(?:[cm]?js))"\s+%\*\s*$/gim
  for (const match of source.matchAll(direct)) targets.add(match[1]!)
  // Recent npm/npx shims put the same literal entrypoint in a variable before
  // launching it. npmArgv remains the preferred explicit npm invocation.
  for (const name of ['NPM_CLI_JS', 'NPX_CLI_JS']) {
    if (!new RegExp(`^"%NODE_EXE%"\\s+"%${name}%"\\s+%\\*\\s*$`, 'im').test(source)) continue
    const assignment = new RegExp(`^SET "${name}=%~dp0[\\\\/]([^"%\\r\\n]+\\.(?:[cm]?js))"\\s*$`, 'im').exec(source)
    if (assignment !== null) targets.add(assignment[1]!)
  }
  if (targets.size !== 1) throw new Error(`Unsupported Windows command shim: ${shim}; invoke its executable or JavaScript entrypoint directly`)
  const entry = resolve(dirname(shim), [...targets][0]!)
  if (!isFile(entry)) throw new Error(`Windows command shim entrypoint was not found: ${entry}`)
  const localNode = join(dirname(shim), 'node.exe')
  return [isFile(localNode) ? localNode : process.execPath, entry, ...argv.slice(1)]
}

/** Execute argv without a shell and collect UTF-8 output. timeoutMs=0 disables the deadline. */
export async function run(argv: readonly string[], options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; maxOutputBytes?: number; stream?: boolean; signal?: AbortSignal }): Promise<ProcessResult> {
  if (argv.length === 0) throw new Error('process argv must not be empty')
  const requestedTimeout = options.timeoutMs ?? 120_000, maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024
  if (!Number.isSafeInteger(requestedTimeout) || requestedTimeout < 0 || requestedTimeout > 2_147_483_647) throw new Error('invalid process timeout')
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new Error('invalid process output limit')
  if (options.signal?.aborted) return {exitCode: 130, stdout: '', stderr: 'process cancelled before launch'}
  const timeoutMs = remainingProcessTimeout(requestedTimeout)
  const env = options.env ?? process.env
  const executableArgv = process.platform === 'win32' ? windowsNodeShim(argv, options.cwd, env) : argv
  return await new Promise((resolve, reject) => {
    const child = spawn(executableArgv[0]!, executableArgv.slice(1), {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe', ...(inheritedLocks.getStore() ?? [])],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let outputExceeded = false
    let timedOut = false
    let cancelled = false
    let streamError = ''
    let forceTimer: NodeJS.Timeout | undefined
    let termination: Promise<void> | undefined
    let terminationError = ''
    const terminate = (): void => {
      if (child.pid === undefined || termination !== undefined) return
      if (process.platform === 'win32') {
        // Use an absolute system utility, so an isolated provider PATH cannot
        // hide or replace taskkill. Await it before reporting the timeout.
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
        termination = new Promise(done => {
          const schedulePipeDestroy = (): void => {
            // Orphaned descendants on Windows whose intermediate parent already exited are missed by taskkill /T
            // and can hold inherited stdio handles open indefinitely; destroy pipes if 'close' does not fire promptly.
            forceTimer = setTimeout(() => {
              child.stdout!.destroy()
              child.stderr!.destroy()
            }, 1_000)
          }
          const killer = spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' })
          killer.once('error', error => {
            terminationError = `process tree cleanup failed: ${error.message}`
            child.kill()
            schedulePipeDestroy()
            done()
          })
          killer.once('close', code => {
            if (code !== 0 && child.exitCode === null && child.signalCode === null) {
              terminationError ||= `process tree cleanup failed with exit code ${code}`
              child.kill()
            }
            schedulePipeDestroy()
            done()
          })
        })
        return
      }
      try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
      termination = new Promise(done => {
        forceTimer = setTimeout(() => {
          try { process.kill(-child.pid!, 'SIGKILL') } catch { child.kill('SIGKILL') }
          // Pipes inherited by a separately detached descendant can outlive the killed group.
          child.stdout!.destroy()
          child.stderr!.destroy()
          done()
        }, 2_000)
      })
    }
    const onStreamError = (error: Error): void => {streamError = `process output stream failed: ${(error as NodeJS.ErrnoException).code ?? error.message}`; terminate()}
    const resumeOutput = (): void => {child.stdout!.resume()}, resumeError = (): void => {child.stderr!.resume()}
    if (options.stream) {process.stdout.on('error', onStreamError); process.stderr.on('error', onStreamError)}
    const removeStreamHandlers = (): void => {
      if (options.stream) {
        process.stdout.removeListener('error', onStreamError); process.stderr.removeListener('error', onStreamError)
        process.stdout.removeListener('drain', resumeOutput); process.stderr.removeListener('drain', resumeError)
      }
    }
    const collect = (target: Buffer[], chunk: unknown): void => {
      if (outputExceeded || streamError) return
      const buffer = Buffer.from(chunk as Uint8Array)
      const remaining = maxOutputBytes - outputBytes
      if (buffer.byteLength > remaining) {
        if (remaining > 0) target.push(buffer.subarray(0, remaining))
        outputExceeded = true
        terminate()
        return
      }
      outputBytes += buffer.byteLength
      if (options.stream) {
        const destination = target === stdout ? process.stdout : process.stderr
        const source = (target === stdout ? child.stdout : child.stderr)!
        if (!destination.write(buffer)) {source.pause(); destination.once('drain', target === stdout ? resumeOutput : resumeError)}
      } else target.push(buffer)
    }
    child.stdout!.on('data', chunk => collect(stdout, chunk))
    child.stderr!.on('data', chunk => collect(stderr, chunk))
    const abort = (): void => {cancelled = true; terminate()}
    options.signal?.addEventListener('abort', abort, {once: true})
    if (options.signal?.aborted) abort()
    const timer = timeoutMs === 0 ? undefined : setTimeout(() => {
      timedOut = true
      terminate()
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      removeStreamHandlers()
      reject(error)
    })
    child.on('close', async (code, signal) => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      await termination
      if (forceTimer !== undefined) clearTimeout(forceTimer)
      removeStreamHandlers()
      const limitError: ProcessResult['limitError'] = outputExceeded ? `process output exceeded ${maxOutputBytes} bytes`
        : timedOut ? `process timed out after ${timeoutMs} ms` : undefined
      const stderrText = Buffer.concat(stderr).toString('utf8')
      resolve({ exitCode: cancelled ? 130 : outputExceeded || timedOut || streamError ? 1 : code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: [stderrText, limitError, terminationError, streamError].filter(Boolean).join('\n'),
        ...(limitError ? {limitError} : {}) })
    })
  })
}

function npmCliBeside(nodePath: string): string {
  return join(dirname(nodePath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
}

/** Use the same host-controlled Node locations as the npm entry resolver. */
function installedNodeCandidates(): string[] {
  const windows = process.platform === 'win32'
  return [process.execPath, ...(process.env.PATH ?? '').split(delimiter).flatMap(dir => {
    const base = dir.trim().replace(/^"|"$/g, '')
    if (!isAbsolute(base)) return []
    return windows ? [join(base, 'node.exe'), join(base, 'node')] : [join(base, 'node')]
  }), ...(windows ? [
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ] : [])]
}

/** Identify standalone Node independently of an Electron/Bun installer process.
 * No provider or task arguments, shell, preload options or credentials reach the probe. */
export async function resolveStandaloneNode(): Promise<string | undefined> {
  const runtimeName = process.platform === 'win32' ? 'node.exe' : 'node'
  const seen = new Set<string>()
  for (const candidate of installedNodeCandidates()) {
    if (!isAbsolute(candidate) || basename(candidate).toLowerCase() !== runtimeName || /^[/\\]{2}/.test(candidate)) continue
    const canonical = await realpath(candidate).catch(() => undefined)
    if (!canonical || basename(canonical).toLowerCase() !== runtimeName || seen.has(canonical) || !isFile(canonical)) continue
    seen.add(canonical)
    if (candidate === process.execPath && process.release.name === 'node' && !process.versions.electron && !process.versions.bun) return canonical
    const probe = await run([canonical, '-p', 'JSON.stringify([process.release.name,!!(process.versions.electron||process.versions.bun),process.execPath])'], {
      cwd: dirname(canonical), env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
      timeoutMs: 5000, maxOutputBytes: 4096,
    }).catch(() => undefined)
    if (probe?.exitCode !== 0) continue
    let identity: unknown
    try { identity = JSON.parse(probe.stdout) } catch { continue }
    if (Array.isArray(identity) && identity[0] === 'node' && identity[1] === false &&
        typeof identity[2] === 'string' && canonical === await realpath(identity[2]).catch(() => undefined)) return canonical
  }
  return undefined
}

/** Resolve a real npm-cli.js. Cursor Agent's node.exe does not bundle npm. */
export function resolveNpmCli(): string {
  const override = process.env.DSH_MED_NPM_CLI
  if (override !== undefined && override.trim() !== '') {
    if (!existsSync(override)) throw new Error(`DSH_MED_NPM_CLI does not exist: ${override}`)
    return override
  }
  const bundled = npmCliBeside(process.execPath)
  if (existsSync(bundled) && !/[\\/]cursor-agent[\\/]/i.test(process.execPath)) return bundled
  const seen = new Set<string>()
  for (const nodePath of installedNodeCandidates()) {
    if (!isAbsolute(nodePath) || seen.has(nodePath.toLowerCase()) || !existsSync(nodePath)) continue
    seen.add(nodePath.toLowerCase())
    const cli = npmCliBeside(nodePath)
    if (existsSync(cli)) return cli
  }
  throw new Error('could not locate npm-cli.js; set DSH_MED_NPM_CLI to a real npm/bin/npm-cli.js')
}

/** Platform-specific npm executable name. */
export function npmArgv(...args: string[]): string[] {
  if (process.platform !== 'win32') return ['npm', ...args]
  return [process.execPath, resolveNpmCli(), ...args]
}

/** Locate the JavaScript entry in the installed global npm DSH package. */
export async function globalDshEntry(cwd: string): Promise<string> {
  const root = await run(npmArgv('root', '--global'), { cwd, timeoutMs: 15_000, maxOutputBytes: 64 * 1024 })
  if (root.exitCode !== 0) throw new Error(`could not locate global npm packages: ${root.stderr.trim()}`)
  const modules = root.stdout.trim()
  if (!isAbsolute(modules) || /[\x00-\x1f\x7f]/.test(modules)) throw new Error('npm root --global did not return an absolute module directory')
  const entry = join(modules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  try {
    await access(entry)
  } catch {
    throw new Error('fresh-profile verification requires a global dsh install or DSH_FORGE_DSH_ENTRY pointing to its JavaScript entry')
  }
  return entry
}

/** Resolve a shell-free DSH CLI argv prefix for fresh-profile verification. */
export async function dshArgv(cwd: string, explicitEntry?: string): Promise<string[]> {
  if (explicitEntry !== undefined) {
    await access(explicitEntry)
    return [process.execPath, explicitEntry]
  }
  const override = process.env.DSH_FORGE_DSH_ENTRY
  if (override !== undefined) {
    await access(override)
    return [process.execPath, override]
  }
  return process.platform === 'win32' ? [process.execPath, await globalDshEntry(cwd)] : ['dsh']
}
