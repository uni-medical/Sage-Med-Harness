// LOCKED: false

import { AsyncLocalStorage } from 'node:async_hooks'
import { verifyGeneratedMcpProvider } from '../../../commands/create/generated-mcp-install.js'
import { createHash, randomUUID } from 'node:crypto'
import { providerProcessEnvironment } from '../runtime/provider-process-environment.js'
import { createReadStream } from 'node:fs'
import { access, chmod, cp, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse, stringify } from 'yaml'
import { ProxyAgent } from 'undici'
import { catalogLocatorKey, reviewedMcpAlias } from '../../catalog/catalog-locator.js'
import { parseComposedDshRows } from './profile-attestation.js'
import {withManagedProcessLock} from '../../shared/fs-lock.js'
import { githubIdentity, isExactPythonVersion, type SourceFallbackPin } from './source-fallback.js'
import type { CatalogEntry, ComponentType, InstallStageReport } from '../../catalog/marketplace-types.js'
import { dshArgv, run } from '../../shared/process.js'
import { boundedBody } from '../../shared/http-body.js'
export { boundedBody } from '../../shared/http-body.js'
import { reviewedPypiCliArtifactRequirements } from '../runtime/pypi-mcp-compatibility.js'
import { GithubTreeEntry, InstallExecutionContext, InstallOptions, InstallPlan, InstallProgressEvent, InstallationReceipt, InstalledComponentRow, InstalledComponentsReport, RemoteMcpHeaderBinding, ResolvedGithub } from './types.js'

export const installExecution = new AsyncLocalStorage<InstallExecutionContext>()

export function startupRequested(): boolean { return installExecution.getStore()?.mode !== 'installation' }

export function beginStartupCheck(): void { const context = installExecution.getStore(); if (context !== undefined) context.failureStage = 'startup' }

export function completeStartupCheck(evidence?: string): void {
  const context = installExecution.getStore()
  if (context !== undefined) {
    if (evidence !== undefined) context.startupEvidence.push(evidence)
    context.failureStage = 'installation'
  }
}

export async function emitInstallStages(report: InstallStageReport, plan: InstallPlan, options: InstallOptions): Promise<void> {
  try { await options.onStage?.(report) } catch (error) {
    plan.warnings.push(`Stage observer failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export const COMPONENT_TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])

export const GITHUB_NAME = /^[A-Za-z0-9_.-]+$/

export const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

export const SHA = /^[a-f0-9]{40}$/

const SAFE_NAME = /^[a-z][a-z0-9_-]{1,62}$/

export const USER_AGENT = 'dsh-med/0.1 (+https://github.com/awesome-dsh-med-plugin/awesome-dsh-med-plugin)'

export const GITHUB_FETCH_ATTEMPTS = 6

export const GITHUB_RETRY_DELAYS_MS = [400, 1_000, 2_000, 4_000, 8_000] as const

export const CLI_FETCH_ATTEMPTS = 4

export const CLI_RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const

let defaultProxyAgent: ProxyAgent | undefined

let defaultProxyUrl: string | undefined

export let defaultProxyFetch: typeof globalThis.fetch | undefined

export const githubTreeJsonCache = new Map<string, Promise<unknown>>()

export const githubGitTreeCache = new Map<string, Promise<GithubTreeEntry[]>>()

export const pinnedSourceTreeCache = new Map<string, Promise<{ path: string; integrity: string }>>()

export const MCP_REMOTE = {
  packageName: 'mcp-remote',
  version: '0.8.2',
  bin: 'mcp-remote',
  binEntrypoint: 'dist/proxy.js',
  integrity: 'sha512-8wGCVQckLvW+ONz0tc11henp73lbbrt7QOTH7w6qusCpcY+zNSKwBfXF1Mx2xu6z8ncLqLxE1H1CMBCJCx9lcA==',
} as const

export const LEGACY_CATALOG_LOCATORS = new Map<string, string>([
  ['mcp:pubmed', 'github:cyanheads/pubmed-mcp-server'],
  ['mcp:biomcp', 'github:genomoncology/biomcp'],
  ['mcp:mims-harvard/tooluniverse', 'github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'],
  ['github:mims-harvard/tooluniverse', 'github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'],
  ['https://github.com/mims-harvard/tooluniverse', 'github:mims-harvard/ToolUniverse?mcp=mcp-7d627abe7545'],
])

export function defaultFetch(): typeof globalThis.fetch {
  const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy
  if (proxyUrl === undefined || proxyUrl.trim() === '') return globalThis.fetch
  if (defaultProxyAgent === undefined || defaultProxyUrl !== proxyUrl) {
    const parsed = new URL(proxyUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return globalThis.fetch
    defaultProxyAgent = new ProxyAgent(proxyUrl)
    defaultProxyUrl = proxyUrl
    defaultProxyFetch = undefined
  }
  defaultProxyFetch ??= ((input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, {
    ...init,
    dispatcher: defaultProxyAgent,
  } as RequestInit & { dispatcher: ProxyAgent })) as typeof globalThis.fetch
  return defaultProxyFetch
}

export function reportProgress(options: InstallOptions, phase: InstallProgressEvent['phase'], message: string): void {
  try {
    options.progress?.({ phase, message })
  } catch {
    // Progress reporting is best-effort and must never change installation behavior.
  }
}

export function dshHome(options: InstallOptions): string {
  return resolve(options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'))
}

export function safeProfile(value: string | undefined): string {
  const profile = value?.trim() || 'web'
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) throw new Error('profile contains unsupported characters')
  return profile
}

export function dshEnvironment(options: InstallOptions): NodeJS.ProcessEnv {
  // dshArgv invokes the trusted Harness CLI with process.execPath, including under Electron.
  return { ...providerEnvironment(), DSH_HOME: dshHome(options),
    ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: '1' }) }
}

export function providerEnvironment(): NodeJS.ProcessEnv {
  return { ...providerProcessEnvironment(), PIP_EXTRA_INDEX_URL: 'https://pypi.org/simple' }
}

/** Reuse npm's download cache in the managed home; providers still stage independently. */
export async function npmDependencyEnvironment(options: InstallOptions): Promise<NodeJS.ProcessEnv> {
  const home = dshHome(options)
  const cache = join(home, 'dsh-med', 'npm-cache')
  await ensureManagedDirectory(home, cache, 'npm dependency cache')
  reportProgress(options, 'install', 'install npm dependencies')
  return { ...providerEnvironment(), npm_config_cache: cache, npm_config_prefer_offline: 'true' }
}

export function slug(value: string): string {
  const normalized = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63)
  if (!SAFE_NAME.test(normalized)) throw new Error(`cannot derive a safe identifier from ${value}`)
  return normalized
}

export function describeFetchError(error: unknown, endpoint?: URL | string): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    let detail: string
    if (cause instanceof Error) {
      const code = (cause as NodeJS.ErrnoException).code
      detail = code === undefined ? `${error.name}: ${cause.message}` : `${error.name}: ${cause.message} (${code})`
    } else {
      const code = (error as NodeJS.ErrnoException).code
      detail = code === undefined ? `${error.name}: ${error.message}` : `${error.name}: ${error.message} (${code})`
    }
    if (endpoint !== undefined) {
      let host = endpoint
      try { host = new URL(endpoint).host } catch { /* keep the original endpoint */ }
      const proxy = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy
      let proxyHost = 'not-configured'
      if (proxy?.trim()) {
        try { proxyHost = new URL(proxy).host || 'configured' } catch { proxyHost = 'configured' }
        detail = detail.replaceAll(proxy, proxyHost)
      }
      detail += `; host=${host}; proxy=${proxyHost}`
    }
    return detail
  }
  return String(error)
}

export async function boundedJson(response: Response, label: string, maximum = 12 * 1024 * 1024): Promise<unknown> {
  const bytes = await boundedBody(response, maximum, `${label} response exceeds ${maximum / (1024 * 1024)} MiB`)
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    throw new Error(`${label} returned invalid JSON`)
  }
}

export function pluginRepoPath(source: ResolvedGithub, file: string): string {
  const prefix = source.subpath === undefined || source.subpath === '.' ? '' : `${source.subpath}/`
  return `${prefix}${file}`
}

export const SAFE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const FRAMEWORK_CONSOLE_SCRIPTS = new Set(['mcp', 'fastmcp', 'uvicorn', 'gunicorn', 'hypercorn', 'fastapi', 'httpx'])

export function stripCollisionHint(value: string): string {
  const at = value.lastIndexOf('@')
  return at > 0 && value.slice(at + 1).includes('/') ? value.slice(0, at) : value
}

export function parsePypiLocator(input: string): { packageName: string; requestedVersion?: string; entrypoint?: string; kind?: 'cli'; serverName?: string; args: string[] } | undefined {
  if (!input.startsWith('pypi:')) return undefined
  const raw = input.slice('pypi:'.length)
  const queryAt = raw.indexOf('?')
  const packageAndVersion = queryAt === -1 ? raw : raw.slice(0, queryAt)
  const delimiter = packageAndVersion.lastIndexOf('@')
  const packageName = delimiter === -1 ? packageAndVersion : packageAndVersion.slice(0, delimiter)
  const requestedVersion = delimiter === -1 ? undefined : packageAndVersion.slice(delimiter + 1)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packageName)) throw new Error('PyPI source has an invalid package name')
  if (requestedVersion !== undefined && !isExactPythonVersion(requestedVersion)) throw new Error('PyPI source must use an exact version')
  const params = new URLSearchParams(queryAt === -1 ? '' : raw.slice(queryAt + 1))
  for (const key of params.keys()) if (!['kind', 'entrypoint', 'serverName', 'arg'].includes(key)) throw new Error(`PyPI source query parameter ${key} is not supported`)
  const kindValue = params.get('kind') ?? undefined
  if (kindValue !== undefined && kindValue !== 'cli') throw new Error('PyPI source kind must be cli when specified')
  const rawEntrypoint = params.get('entrypoint') ?? undefined
  const stripped = rawEntrypoint === undefined ? undefined : stripCollisionHint(rawEntrypoint)
  const entrypoint = stripped === undefined || stripped === '' ? undefined : stripped
  const serverName = params.get('serverName') ?? undefined
  if (serverName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) throw new Error('MCP serverName is invalid')
  const args = params.getAll('arg')
  if (args.some(value => /[\0\r\n]/.test(value))) throw new Error('MCP argument is invalid')
  return { packageName, ...(requestedVersion === undefined ? {} : { requestedVersion }), ...(entrypoint === undefined ? {} : { entrypoint }), ...(kindValue === undefined ? {} : { kind: 'cli' as const }), ...(serverName === undefined ? {} : { serverName }), args }
}

export function runtimePlatform(): string {
  return `${process.platform}-${process.arch}`
}

export function platformAssetMatch(name: string): boolean {
  const lower = name.toLowerCase()
  if (/(?:checksums?|sha256|signature|\.sig$|\.asc$|sbom)/.test(lower)) return false
  const [os, arch] = runtimePlatform().split('-')
  const osMatch = os === 'win32' ? /(?:windows|win64|win[_-])/.test(lower) : os === 'linux' ? /linux/.test(lower) : os === 'darwin' ? /(?:darwin|macos|osx)/.test(lower) : false
  const archMatch = arch === 'x64' ? /(?:x86_64|amd64|x64)/.test(lower) && !/(?:arm64|aarch64)/.test(lower) : /(?:arm64|aarch64)/.test(lower)
  return osMatch && archMatch && (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.zip') || (os === 'win32' && lower.endsWith('.exe')))
}

export const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/

const ENVIRONMENT_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/

function validateRemoteHeaderBinding(binding: RemoteMcpHeaderBinding): RemoteMcpHeaderBinding {
  const name = binding.name.trim()
  const valueFromEnv = binding.valueFromEnv.trim()
  const prefix = binding.prefix ?? ''
  if (!HTTP_HEADER_NAME.test(name)) throw new Error(`invalid remote MCP header name: ${binding.name}`)
  if (!ENVIRONMENT_NAME.test(valueFromEnv)) throw new Error(`invalid remote MCP credential environment variable: ${binding.valueFromEnv}`)
  if (prefix.length > 64 || !/^[\x20-\x7e]*$/.test(prefix)) throw new Error(`invalid remote MCP header prefix for ${name}`)
  return { name, valueFromEnv, ...(prefix === '' ? {} : { prefix }) }
}

export function rejectRemoteEndpointSuffix(endpoint: URL): void {
  if (endpoint.hash !== '') throw new Error('remote MCP endpoint must not contain a URL fragment')
  if ([...endpoint.searchParams].length > 0) {
    throw new Error('remote MCP endpoint query parameters are unsupported; use environment-backed headers')
  }
}

export function validateRemoteHeaderBindings(bindings: readonly RemoteMcpHeaderBinding[]): RemoteMcpHeaderBinding[] {
  const normalized = bindings.map(validateRemoteHeaderBinding)
  const names = normalized.map(binding => binding.name.toLowerCase())
  if (new Set(names).size !== names.length) throw new Error('remote MCP header bindings contain duplicate names')
  return normalized.sort((left, right) => left.name.localeCompare(right.name))
}

export function parseRemoteHeaderRefs(value: string): RemoteMcpHeaderBinding[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('remote MCP headerRefs must be valid JSON')
  }
  if (!Array.isArray(parsed)) throw new Error('remote MCP headerRefs must be an array')
  return validateRemoteHeaderBindings(parsed.map((raw, index) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`remote MCP headerRefs[${index}] must be an object`)
    const row = raw as Record<string, unknown>
    const allowed = new Set(['name', 'valueFromEnv', 'value_from_env', 'prefix'])
    if (Object.keys(row).some(key => !allowed.has(key))) throw new Error(`remote MCP headerRefs[${index}] contains an unsupported field`)
    const name = row.name
    const valueFromEnv = row.valueFromEnv ?? row.value_from_env
    const prefix = row.prefix
    if (typeof name !== 'string' || typeof valueFromEnv !== 'string' || (prefix !== undefined && typeof prefix !== 'string')) throw new Error(`remote MCP headerRefs[${index}] is invalid`)
    return { name, valueFromEnv, ...(prefix === undefined ? {} : { prefix }) }
  }))
}

export function normalizedCatalogLocator(input: string): string {
  return catalogLocatorKey(input)
}

export function exactCatalogMatch(entries: CatalogEntry[], input: string): CatalogEntry | undefined {
  const legacyKey = input.trim().replace(/\/$/, '').toLowerCase()
  const normalized = normalizedCatalogLocator(LEGACY_CATALOG_LOCATORS.get(legacyKey) ?? input)
  const exactMatches = entries.filter(entry => [entry.id, `${entry.id}#${entry.source.revision}`].some(value => normalizedCatalogLocator(value) === normalized))
  if (exactMatches.length > 1) throw new Error(`component source '${input}' is ambiguous; use one of: ${exactMatches.map(entry => entry.id).sort().join(', ')}`)
  return exactMatches[0]
}

export function validateTypeOptions(type: ComponentType, options: InstallOptions): void {
  if (options.profile !== undefined && type !== 'dsh-plugin') throw new Error('--profile is only valid for dsh-plugin installs; CLI commands are activated globally')
  if (options.mcpValidationProfile !== undefined) {
    if (type !== 'mcp') throw new Error('MCP validation Profile is only valid for MCP installs')
    safeProfile(options.mcpValidationProfile)
  }
  if (options.skill !== undefined && type !== 'skill') throw new Error('--skill is only valid for skill installs')
  if (options.bin !== undefined && type !== 'cli' && type !== 'mcp') throw new Error('--bin is only valid for cli and mcp installs')
  if (options.serverName !== undefined && type !== 'mcp') throw new Error('--server-name is only valid for mcp installs')
  if (options.headerBindings !== undefined && type !== 'mcp') throw new Error('--header-env and --header-prefix are only valid for mcp installs')
  if (options.mcpToolSelection !== undefined && type !== 'mcp') throw new Error('MCP Tool selection is only valid for MCP installs')
  if ((options.asset !== undefined || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined) && type !== 'cli') throw new Error('--asset, --entrypoint, --version, --sha256 and --strip-components are only valid for cli installs')
  if (options.asset !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._+ -]{0,199}$/.test(options.asset)) throw new Error('--asset contains unsupported characters')
}

export function toolUniverseSelectionPlan(
  selection: InstallOptions['mcpToolSelection'],
  catalog: CatalogEntry | undefined,
  home: string,
  serverName: string,
): { launchEntrypoint: string; args: string[]; runtimeDirectory: string; selectionFile: string; selectionAdapter: string; selectedTool: string; expectedTool: string } | undefined {
  if (selection === undefined) return undefined
  if (selection.adapter !== 'tooluniverse-structured-config-v1') throw new Error('MCP Tool selection adapter is unsupported')
  if (catalog?.providerRef !== 'mcp:mims-harvard/tooluniverse' || !catalog.install.specifier.startsWith('pypi:tooluniverse@')) {
    throw new Error('ToolUniverse Tool selection does not match the reviewed Provider')
  }
  const name = selection.name.trim()
  if (name === '' || name.length > 256 || /[\0\r\n]/.test(name)) throw new Error('ToolUniverse Tool selection has an invalid name')
  const expectedTool = reviewedMcpAlias(catalog, name) ?? name
  const runtimeDirectory = join(home, 'dsh-med', 'runtime', 'mcp', serverName)
  const selectionFile = join(runtimeDirectory, 'selected-tools.txt')
  return {
    launchEntrypoint: 'tooluniverse-smcp-stdio',
    args: ['--tools-file', selectionFile],
    runtimeDirectory,
    selectionFile,
    selectionAdapter: selection.adapter,
    selectedTool: name,
    expectedTool,
  }
}

export function sourceFallbackPin(options: InstallOptions, catalog?: CatalogEntry): SourceFallbackPin | undefined {
  const raw = options.sourceFallback
  if (raw !== undefined) {
    const identity = githubIdentity(raw.repository, raw.revision)
    if (identity === undefined) throw new Error('source fallback must pin github:owner/repo#sha')
    if (raw.version !== undefined && !(raw.kind === 'python' ? isExactPythonVersion(raw.version) : VERSION.test(raw.version))) throw new Error('source fallback must use an exact source version, not latest')
    return { ...raw, repository: `${identity.owner}/${identity.repo}`, revision: identity.revision }
  }
  if (catalog === undefined) return undefined
  const identity = githubIdentity(catalog.source.repository, catalog.source.revision)
  if (identity === undefined) return undefined
  return { repository: `${identity.owner}/${identity.repo}`, revision: identity.revision }
}

export function sourcePinWithIdentity(
  pin: SourceFallbackPin,
  kind: 'npm' | 'python' | 'cargo',
  packageName: string | undefined,
  version: string | undefined,
  bin: string | undefined,
): SourceFallbackPin {
  return {
    ...pin,
    kind,
    ...(packageName === undefined ? {} : { packageName }),
    ...(version === undefined ? {} : { version }),
    ...(bin === undefined ? {} : { bin }),
  }
}

export function packageJsonSourceIdentity(text: string): { name?: string; version?: string; bin?: string; bins?: string[] } | undefined {
  let manifest: unknown
  try {
    manifest = JSON.parse(text)
  } catch {
    return undefined
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined
  const value = manifest as { name?: unknown; version?: unknown; bin?: unknown }
  const name = typeof value.name === 'string' && NPM_PACKAGE.test(value.name) ? value.name : undefined
  const version = typeof value.version === 'string' && VERSION.test(value.version) ? value.version : undefined
  let bin: string | undefined
  let bins: string[] = []
  if (typeof value.bin === 'string' && SAFE_COMMAND.test(basename(value.bin))) bin = basename(value.bin)
  else if (value.bin !== null && typeof value.bin === 'object' && !Array.isArray(value.bin)) {
    const names = Object.keys(value.bin as Record<string, unknown>).filter(item => SAFE_COMMAND.test(item))
    bin = names[0]
    bins = names
  }
  return { ...(name === undefined ? {} : { name }), ...(version === undefined ? {} : { version }), ...(bin === undefined ? {} : { bin, bins: bins.length === 0 ? [bin] : bins }) }
}

export function installationId(plan: InstallPlan): string {
  const identity = JSON.stringify([
    plan.type,
    plan.resolvedSource,
    plan.profile ?? null,
    plan.destination ?? null,
    plan.details.packageName ?? null,
    plan.details.providerKind ?? null,
    plan.details.providerPath ?? null,
    plan.details.providerId ?? null,
    plan.details.serverName ?? null,
    plan.details.skill ?? null,
    plan.details.entrypoint ?? null,
    plan.details.version ?? null,
    plan.details.integrity ?? null,
    plan.details.sha256 ?? null,
    plan.details.stripComponents ?? null,
  ])
  return `${plan.type}-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`
}

/** 数据：计划的受管目标；算法：安装与卸载使用相同锁，实际包版本或入口补齐后锁身份保持一致。 */
export function installationStatePath(plan: InstallPlan, options: InstallOptions): string {
  const subject = plan.details.providerPath ?? JSON.stringify([
    plan.type, plan.destination, plan.details.serverName ?? plan.details.packageName ?? plan.details.skill ?? plan.resolvedSource,
  ])
  return join(dshHome(options), 'dsh-med', 'locks', 'installation-'+createHash('sha256').update(subject).digest('hex')+'.lock')
}

export async function writeReceipt(home: string, plan: InstallPlan, installedPath: string): Promise<string> {
  const directory = join(home, 'dsh-med', 'receipts')
  await ensureManagedDirectory(home, directory, 'installation receipt directory')
  const id = installationId(plan)
  const name = `${id}.json`
  const path = join(directory, name)
  const existing = await lstat(path).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error(`installation receipt is unsafe: ${id}`)
    let previous: unknown
    try { previous = JSON.parse(await readFile(path, 'utf8')) } catch { throw new Error(`installation receipt is invalid: ${id}`) }
    if (previous === null || typeof previous !== 'object' || Array.isArray(previous) || (previous as Record<string, unknown>).installationId !== id) throw new Error(`installation receipt identity conflicts: ${id}`)
  }
  await replaceTextFile(path, `${JSON.stringify({ schemaVersion: 2, installationId: id, installedAt: new Date().toISOString(), plan, installedPath }, null, 2)}\n`)
  return id
}

export async function ensureManagedDirectory(root: string, target: string, label: string): Promise<void> {
  const absoluteRoot = resolve(root)
  const absoluteTarget = resolve(target)
  const rel = relative(absoluteRoot, absoluteTarget)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || resolve(rel) === rel) throw new Error(`${label} must stay inside DSH_HOME`)
  await mkdir(absoluteRoot, { recursive: true })
  const rootInfo = await lstat(absoluteRoot)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error('DSH_HOME must be a real directory')
  let cursor = absoluteRoot
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    const existing = await lstat(cursor).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (existing === undefined) await mkdir(cursor).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
    const info = existing ?? await lstat(cursor)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${label} path must not contain a symbolic link or junction`)
  }
  const realRoot = await realpath(absoluteRoot)
  const realTarget = await realpath(absoluteTarget)
  if (realTarget === realRoot || !realTarget.startsWith(`${realRoot}${sep}`)) throw new Error(`${label} resolves outside DSH_HOME`)
}

/** 数据：受管文本文件；算法：在同一目录暂存，再原子替换，保留原文件权限。 */
export async function replaceTextFile(path: string, content: string | Buffer, mode?: number): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const existing = await lstat(path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error(`refusing to replace a non-regular file: ${path}`)
  }
  try {
    const finalMode = mode ?? (existing ? existing.mode & 0o777 : undefined)
    await writeFile(temporary, content, {encoding:'utf8',flag:'wx',mode:finalMode ?? 0o666})
    if (finalMode !== undefined) await chmod(temporary, finalMode)
    const current = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (current?.dev !== existing?.dev || current?.ino !== existing?.ino || current?.mode !== existing?.mode) {
      throw new Error(`text file changed before replacement: ${path}`)
    }
    await rename(temporary, path)
  } finally { await rm(temporary, {force:true}) }
}

export function parseAllowBuildKey(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function pluginStagingRoot(options: InstallOptions): string {
  return join(dshHome(options), 'dsh-med', 'plugin-src')
}

// pnpm 11 reports skipped dependency builds as errors by default, including with --ignore-scripts.
export const DSH_PLUGIN_SKIP_BUILD_FLAGS = ['--config.ignore-scripts=true', '--config.strict-dep-builds=false'] as const

export async function profileDependencyValue(options: InstallOptions, profile: string, packageName: string): Promise<string | undefined> {
  const manifestPath = join(dshHome(options), 'profiles', profile, 'package.json')
  const content = await readFile(manifestPath, 'utf8').catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (content === undefined) return undefined
  let manifest: unknown
  try {
    manifest = JSON.parse(content)
  } catch {
    throw new Error(`profile ${profile} has an invalid package.json`)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error(`profile ${profile} has an invalid package.json`)
  const dependencies = (manifest as Record<string, unknown>).dependencies
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies) || !(packageName in dependencies)) return undefined
  const value = (dependencies as Record<string, unknown>)[packageName]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`profile ${profile} has an invalid dependency value for ${packageName}`)
  return value
}

/**
 * Publish an isolated provider on Windows as well as Unix.  Python's venv
 * launcher can briefly keep a file handle open after pip exits; a single
 * rename then fails with EPERM even though the prepared tree is complete.
 * Retry first, and only if the source is still readable use a copy-then-rename
 * fallback.  The destination is never overwritten by this helper.
 */
export async function publishPreparedDirectory(prepared: string, destination: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await rename(prepared, destination)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
      await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
  const fallback = `${destination}.publish-${process.pid}-${Date.now()}`
  try {
    await cp(prepared, fallback, { recursive: true, force: false, errorOnExist: true })
    await rename(fallback, destination)
    await rm(prepared, { recursive: true, force: true })
  } catch (error) {
    await rm(fallback, { recursive: true, force: true }).catch(() => undefined)
    throw lastError ?? error
  }
}

export function sha256Bytes(content: string): string {
  return `sha256:${createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex')}`
}

/** 数据：实际 Provider 文件树；算法：逐文件流式哈希并校验路径，不以固定大小拒绝完整依赖。 */
/** 数据：本地目录与审计范围。算法：按稳定顺序摘要路径和内容，Skill 比对保留所有文件。 */
export async function providerTreeIntegrity(root: string, maxFiles = Infinity, maxBytes = Infinity, excludeProviderReceipt = true): Promise<string> {
  const resolvedRoot = resolve(root)
  const canonicalRoot = await realpath(resolvedRoot)
  const hash = createHash('sha256')
  let files = 0
  let bytes = 0
  const visit = async (directory: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const path = join(directory, entry.name)
      const name = relative(resolvedRoot, path).replace(/\\/g, '/')
      if (excludeProviderReceipt && name === 'dsh-med-receipt.json') continue
      const info = await lstat(path)
      if (info.isDirectory()) {
        hash.update(`d\0${name}\0`)
        await visit(path)
      } else if (info.isFile()) {
        files += 1
        bytes += info.size
        if (files > maxFiles || bytes > maxBytes) throw new Error('provider tree exceeds the integrity audit limit')
        hash.update(`f\0${name}\0${info.size}\0`)
        for await (const chunk of createReadStream(path)) hash.update(chunk)
      } else if (info.isSymbolicLink()) {
        const target = await realpath(path)
        const targetRelative = relative(canonicalRoot, target)
        if (targetRelative === '..' || targetRelative.startsWith(`..${sep}`) || isAbsolute(targetRelative)) throw new Error(`provider contains an external symbolic link: ${name}`)
        hash.update(`l\0${name}\0${await readlink(path)}\0`)
      } else throw new Error(`provider contains an unsupported filesystem entry: ${name}`)
    }
  }
  await visit(resolvedRoot)
  return `sha256:${hash.digest('hex')}`
}

export function remoteProbeHeaders(plan: InstallPlan): Record<string, string> {
  return Object.fromEntries((plan.details.headerBindings ?? []).map(binding => {
    const secret = process.env[binding.valueFromEnv]
    if (secret === undefined || secret === '') throw new Error(`remote MCP requires environment variable ${binding.valueFromEnv} before installation can verify the server`)
    return [binding.name, `${binding.prefix ?? ''}${secret}`]
  }))
}

export async function clearIncompleteProvider(root: string): Promise<boolean> {
  const receiptPath = join(root, 'dsh-med-receipt.json')
  const receiptInfo = await lstat(receiptPath).catch(() => undefined)
  if (receiptInfo?.isFile() === true && !receiptInfo.isSymbolicLink()) return false
  await rm(root, { recursive: true, force: true })
  return true
}

export async function verifyProviderReceipt(root: string, plan: InstallPlan, kind: 'npm-mcp' | 'pypi-mcp' | 'pypi-cli' | 'npm-cli'): Promise<void> {
  if(plan.details.providerKind==='generated-mcp'){await verifyGeneratedMcpProvider(root,plan);return}
  const receiptPath = join(root, 'dsh-med-receipt.json')
  const receiptInfo = await lstat(receiptPath).catch(() => undefined)
  if (receiptInfo?.isFile() !== true || receiptInfo.isSymbolicLink()) throw new Error('existing provider has no safe integrity receipt')
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as Record<string, unknown>
  if (receipt.kind !== kind || receipt.packageName !== plan.details.packageName || receipt.version !== plan.details.version || receipt.integrity !== plan.details.integrity) throw new Error('existing provider receipt does not match the reviewed plan')
  if (plan.details.lockFileSha256 !== undefined && receipt.lockFileSha256 !== plan.details.lockFileSha256) throw new Error('existing provider receipt does not match the reviewed npm lockfile')
  if (kind === 'npm-mcp' && JSON.stringify(receipt.npmRuntimeRequirements ?? []) !== JSON.stringify(plan.details.npmRuntimeRequirements ?? [])) throw new Error('existing npm MCP runtime requirements do not match the reviewed plan')
  if (kind === 'npm-mcp' && receipt.npmRuntimePolicy !== plan.details.npmRuntimePolicy) throw new Error('existing npm MCP runtime policy does not match the reviewed plan')
  if (kind === 'pypi-cli' && reviewedPypiCliArtifactRequirements({ type: plan.type, packageName: plan.details.packageName!, version: plan.details.version!, integrity: plan.details.integrity!, entrypoint: plan.details.entrypoint! }).length > 0
    && (receipt.entrypoint !== plan.details.entrypoint || JSON.stringify(receipt.pythonRequirements ?? []) !== JSON.stringify(plan.details.pythonRequirements ?? []))) throw new Error('existing reviewed Python CLI runtime requirements or console do not match the plan')
  if (kind === 'pypi-mcp' && JSON.stringify(receipt.pythonRequirements ?? []) !== JSON.stringify(plan.details.pythonRequirements ?? [])) throw new Error('existing Python MCP runtime requirements do not match the reviewed plan')
  if (kind === 'pypi-mcp' && plan.details.pythonDependencyPolicy !== undefined && receipt.pythonDependencyPolicy !== plan.details.pythonDependencyPolicy) throw new Error('existing Python MCP dependency policy does not match the reviewed plan')
  if (kind === 'pypi-mcp' && receipt.verificationMode === 'python-artifact-and-runtime-v1') {
    const wheelFilename = plan.details.wheelFilename
    const artifactReceipts = receipt.artifacts
    if (wheelFilename === undefined || artifactReceipts === null || typeof artifactReceipts !== 'object' || Array.isArray(artifactReceipts) || (artifactReceipts as Record<string, unknown>)[wheelFilename] !== plan.details.integrity) {
      throw new Error('existing Python MCP provider receipt does not match the reviewed wheel')
    }
    const wheel = join(root, 'artifacts', wheelFilename)
    const wheelInfo = await lstat(wheel).catch(() => undefined)
    if (wheelInfo?.isFile() !== true || wheelInfo.isSymbolicLink() || wheelInfo.size > 128 * 1024 * 1024) throw new Error('existing Python MCP reviewed wheel is missing or unsafe')
    const wheelIntegrity = `sha256:${createHash('sha256').update(await readFile(wheel)).digest('hex')}`
    if (wheelIntegrity !== plan.details.integrity) throw new Error('existing Python MCP reviewed wheel changed after installation')
    return
  }
  if (typeof receipt.treeIntegrity !== 'string') throw new Error('existing provider receipt does not match the reviewed plan')
  if (receipt.treeIntegrity !== await providerTreeIntegrity(root)) {
    throw Object.assign(new Error('existing provider content changed after installation'), {
      code: 'PROVIDER_TREE_CHANGED', runtimeDirectoryIsolated: receipt.runtimeDirectoryIsolated === true,
    })
  }
}

export function platformBinaryCandidates(relative: string): string[] {
  const normalized = relative.replaceAll('\\', '/').replace(/^\.\//, '')
  const slash = normalized.lastIndexOf('/')
  const dir = slash === -1 ? 'bin' : normalized.slice(0, slash)
  const name = basename(normalized).replace(/\.(exe|cmd|bat)$/i, '')
  if (process.platform === 'win32') {
    return [
      `${dir}/${name}-windows-amd64.exe`,
      `${dir}/${name}-windows-x64.exe`,
      `${dir}/${name}-win32-x64.exe`,
      `${dir}/${name}-win32-amd64.exe`,
      `${dir}/${name}.exe`,
    ]
  }
  const unix = process.platform === 'darwin' ? 'darwin' : 'linux'
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
  return [`${dir}/${name}-${unix}-${arch}`, `${dir}/${name}-${unix}-${process.arch}`, `${dir}/${name}`]
}

export function missingNativeBinding(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : String(error)
  const match = /node_modules[\\/]((?:@[^'\\/]+[\\/])?[^'\\/]+)[\\/][^']+\.node/.exec(text)
  const name = match?.[1]?.replaceAll('\\', '/')
  if (name === undefined || name === '' || name.startsWith('.') || name.includes('..')) return undefined
  return name
}

export function missingNodePackageName(error: unknown): string | undefined {
  const match = /Cannot find package '([^']+)'/.exec(error instanceof Error ? error.message : String(error))
  const name = match?.[1]?.trim()
  if (name === undefined || name === '' || name.startsWith('.') || name.startsWith('/')) return undefined
  return name
}

export const GIT_LOCK_NAMES = ['shallow.lock', 'HEAD.lock', 'index.lock', 'packed-refs.lock', 'config.lock'] as const

export function isTransientGitFetchError(text: string): boolean {
  return /schannel|early EOF|RPC failed|unable to access|SSL\/TLS|curl 56|timed out|shallow\.lock|Another git process/i.test(text)
}

/** 数据：固定 Git 导出的树；算法：与 tar 导出一致地省略符号链接，不访问链接目标，避免回退时下载无关 blob。 */
export async function omitExportedSourceLinks(root: string): Promise<string[]> {
  const omitted: string[] = []
  const queue = [root]
  while (queue.length > 0) {
    const directory = queue.pop()!
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) {
        omitted.push(relative(root, path).split(sep).join('/'))
        await rm(path)
      } else if (info.isDirectory()) queue.push(path)
      else if (!info.isFile()) throw new Error('source export contains an unsupported file type')
    }
  }
  return omitted.sort()
}

// 数据：Git给出的blob身份与实际读取器；算法：已知空blob直接构造并验摘要，其他blob仍真实读取，未知或失败不补造内容。
export async function readVerifiedSourceBlob(sha: string | undefined, read: () => Promise<Uint8Array>): Promise<Uint8Array> {
  if (sha !== undefined && !SHA.test(sha)) throw new Error('fixed source blob SHA is invalid')
  const emptySha = createHash('sha1').update('blob 0\0').digest('hex')
  const data = sha === emptySha ? new Uint8Array() : await read()
  if (sha !== undefined && createHash('sha1').update(`blob ${data.byteLength}\0`).update(data).digest('hex') !== sha) {
    throw new Error('fixed source bytes differ from Git blob')
  }
  return data
}

export async function isSafeRegularFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined)
  return info?.isFile() === true && !info.isSymbolicLink()
}

export const TOOLUNIVERSE_FASTMCP_PIN = 'fastmcp==3.4.7'

export const LEGACY_FASTMCP_IMPORT = [
  "import pathlib, sys",
  "cwd = pathlib.Path('.').resolve()",
  "root = pathlib.Path(sys.prefix).resolve()",
  "managed_sites = []",
  "for site in (root / 'lib' / 'site-packages', root / 'Lib' / 'site-packages', *root.glob('lib/python*/site-packages')):",
  "    if site.is_dir() and site.resolve() not in managed_sites:",
  "        managed_sites.append(site.resolve())",
  "original_paths = [item for item in sys.path if item not in ('', '.') and pathlib.Path(item).resolve() != cwd]",
  "# Keep stdlib first. Preserve managed .pth additions (e.g. pywin32/win32/lib),",
  "# but discard site-package paths outside this provider.",
  "sys.path = [item for item in original_paths",
  "            if not any(part.casefold() in ('site-packages', 'dist-packages') for part in pathlib.Path(item).parts)]",
  "for site in managed_sites:",
  "    sys.path.append(str(site))",
  "    for item in original_paths:",
  "        path = pathlib.Path(item).resolve()",
  "        if site in path.parents and path not in [pathlib.Path(entry).resolve() for entry in sys.path]:",
  "            sys.path.append(str(path))",
].join('\n')

export function declaredProjectReadme(manifest: string): string | undefined {
  const match = manifest.match(/(?:^|\n)\s*readme\s*=\s*(?:\{\s*file\s*=\s*)?["']([^"']+)["']/i)
  const name = match?.[1]?.replaceAll('\\', '/')
  if (name === undefined || name.startsWith('/') || name.includes('..') || name.split('/').length > 2) return undefined
  return name
}

export function safeRelativeSourcePaths(paths: readonly string[]): string[] {
  return [...new Set(paths
    .map(item => item.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(item => item !== '' && item !== '.' && !item.startsWith('/') && !item.split('/').some(part => part === '' || part === '.' || part === '..')))]
}

export function localUnitPathAliases(unit: string): string[] {
  const normalized = unit.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (normalized === 'common') return ['common', 'shared']
  if (normalized === 'shared') return ['shared', 'common']
  return [normalized]
}

export function nodeEntrypointArgs(entrypoint: string): string[] {
  return entrypoint.endsWith('.ts') ? ['--experimental-strip-types', entrypoint] : [entrypoint]
}

export async function sourceNodeInterpreter(runtime: 'bun' | 'bash'): Promise<string | undefined> {
  const pathNames = Object.keys(process.env).filter(name => name.toLowerCase() === 'path')
  const directories = (process.env[pathNames[0] ?? 'PATH'] ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const candidates = directories.map(directory => join(directory.replace(/^"|"$/g, ''), process.platform === 'win32' ? runtime + '.exe' : runtime))
  if (runtime === 'bun') candidates.push(join(homedir(), '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun'))
  if (runtime === 'bash' && process.platform === 'win32') {
    candidates.push(join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'))
  }
  for (const candidate of [...new Set(candidates)]) {
    // System32/bash.exe is a WSL dispatcher, not a Bash installation capable of
    // launching this Windows provider and its Windows Node dependencies.
    if (process.platform === 'win32' && runtime === 'bash' && /[\\/]windows[\\/]system32[\\/]bash\.exe$/i.test(candidate)) continue
    // 数据：操作者 PATH 中的运行时链接；算法：固定到真实普通文件，源码树的链接检查保持独立。
    const executable = await realpath(candidate).catch(() => undefined)
    if (executable === undefined) continue
    if (process.platform === 'win32' && runtime === 'bash' && /[\\/]windows[\\/]system32[\\/]bash\.exe$/i.test(executable)) continue
    if (await isSafeRegularFile(executable)) return executable
  }
  return undefined
}

export async function sourceCargoExecutable(): Promise<string | undefined> {
  const exe = process.platform === 'win32' ? 'cargo.exe' : 'cargo'
  const pathNames = Object.keys(process.env).filter(name => name.toLowerCase() === 'path')
  const directories = (process.env[pathNames[0] ?? 'PATH'] ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const candidates = directories.map(directory => join(directory.replace(/^"|"$/g, ''), exe))
  const cargoHome = process.env.CARGO_HOME?.trim()
  if (cargoHome) candidates.push(join(cargoHome, 'bin', exe))
  candidates.push(join(homedir(), '.cargo', 'bin', exe))
  for (const candidate of [...new Set(candidates)]) {
    // Rustup proxies (cargo.exe -> rustup.exe) dispatch on argv[0]; verify the
    // resolved target is a safe regular file, but keep the cargo candidate path.
    const executable = await realpath(candidate).catch(() => undefined)
    if (executable === undefined) continue
    if (await isSafeRegularFile(executable)) return candidate
  }
  return undefined
}

export async function sourceWeasyPrintDllDirectory(): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  const dllNames = ['libgobject-2.0-0.dll', 'gobject-2.0-0.dll']
  const pathNames = Object.keys(process.env).filter(name => name.toLowerCase() === 'path')
  const envDirs = [
    ...(process.env.WEASYPRINT_DLL_DIRECTORIES ?? '').split(';'),
    ...(process.env[pathNames[0] ?? 'PATH'] ?? '').split(';'),
    'C:\\Program Files\\GTK3-Runtime Win64\\bin',
    'C:\\Program Files (x86)\\GTK3-Runtime Win64\\bin',
    'C:\\msys64\\mingw64\\bin',
    'C:\\msys64\\ucrt64\\bin',
  ].map(dir => dir.trim().replace(/^"|"$/g, '')).filter(Boolean)
  for (const dir of [...new Set(envDirs)]) {
    for (const dll of dllNames) {
      const target = await realpath(join(dir, dll)).catch(() => undefined)
      if (target !== undefined && await isSafeRegularFile(target)) return dir
    }
  }
  return undefined
}

export async function findSourceWorkdir(root: string, kind: 'npm' | 'python'): Promise<string> {
  const manifests = kind === 'npm' ? ['package.json'] : ['pyproject.toml', 'setup.py', 'setup.cfg']
  const queue = [root]
  while (queue.length > 0) {
    const directory = queue.shift()!
    const names = await readdir(directory)
    if (manifests.some(name => names.includes(name))) return directory
    for (const name of names.sort()) {
      if (name === '.git' || name === 'node_modules' || name === '.venv') continue
      const path = join(directory, name)
      const info = await lstat(path).catch(() => undefined)
      if (info?.isDirectory() === true && !info.isSymbolicLink()) queue.push(path)
    }
  }
  throw new Error(`pinned GitHub source has no ${kind} install manifest`)
}

/** 数据：MiroBody 固定源码中的 LFS 指针；算法：核对对象摘要与长度，下载同一资源后再构建。 */
export async function materializeReviewedBuildLfs(selected: string, prepared: string, plan: InstallPlan, fetcher: typeof fetch): Promise<void> {
  if (plan.details.repository?.toLowerCase() !== 'https://github.com/thetahealth/mirobody'
      || plan.revision !== 'db7c5054f9ccc899c1591492206f0ec9bbc485d4') return
  const path = 'mirobody/res/fhir_loinc_bundle.tar.gz'
  const digest = '7e74043e78f66641578a471ba0b885f10d2e6748d0a38aa6a825caf2a4d54575'
  const size = 12720868
  const target = join(selected, path)
  if (!await isSafeRegularFile(target)) throw new Error('reviewed MiroBody build resource is missing or unsafe')
  const original = await readFile(target)
  if (original.length === size && createHash('sha256').update(original).digest('hex') === digest) return
  if (original.toString('utf8').trim() !== `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${size}`) {
    throw new Error('reviewed MiroBody LFS pointer changed')
  }
  const url = `https://media.githubusercontent.com/media/thetahealth/mirobody/${plan.revision}/${path}`
  const response = await fetcher(url, { signal: AbortSignal.timeout(300_000) })
  if (!response.ok) throw new Error(`could not read reviewed MiroBody LFS resource: HTTP ${response.status}`)
  const data = await boundedBody(response, size, 'MiroBody LFS resource exceeds its declared object size')
  if (data.length !== size || createHash('sha256').update(data).digest('hex') !== digest) throw new Error('MiroBody LFS object does not match its pinned SHA-256 and size')
  await writeFile(target, data)
  await writeFile(join(prepared, 'dsh-med-lfs-resources.json'), JSON.stringify({ _locked: false, resources: [{ path, sha256: digest, size, url }] }, null, 2) + '\n')
}

export const SOURCE_PYTHON_DEPENDENCY_CONTRACT_POLICY_VERSION = 1

export const SOURCE_PYTHON_CONTRACT_LEDGERS = ['dsh-med-build-adaptation.json', 'dsh-med-dependency-pins.json', 'dsh-med-source-dependency-policy.json', 'dsh-med-lookup-adaptation.json', 'dsh-med-paper-search-ieee.json', 'dsh-med-paper-search-acm.json', 'dsh-med-biomcp-who.json'] as const

export const PYTHON_CONSOLE_LAUNCH = `
from importlib.metadata import entry_points
import importlib, pathlib, sys
name = sys.argv[1]
package = sys.argv[2] if len(sys.argv) > 2 else name
sys.argv = [name, *sys.argv[3:]]
${LEGACY_FASTMCP_IMPORT}
for module in globals().get("DSH_PRELOAD_MODULES", []):
    importlib.import_module(module)
eps = entry_points()
group = list(eps.select(group="console_scripts")) if hasattr(eps, "select") else list(eps.get("console_scripts", []))
match = next((item for item in group if item.name == name), None)
if match is None and len(group) == 1:
    match = group[0]
def run_callable(target):
    if callable(target):
        target()
        raise SystemExit(0)
    runner = getattr(target, "run", None)
    if callable(runner):
        runner()
        raise SystemExit(0)
def launch_module(module, attr=""):
    for candidate in (attr, "main", "run", "cli", "app", "mcp", "server"):
        if candidate == "":
            continue
        run_callable(getattr(module, candidate, None))
    for target in vars(module).values():
        if type(target).__name__ == "FastMCP":
            target.run()
            raise SystemExit(0)
def try_modules(names, attr=""):
    last = None
    aliases = {item.split(".")[0] for item in names if item}
    for module_name in names:
        if not module_name:
            continue
        try:
            module = importlib.import_module(module_name)
        except ImportError as error:
            missing = getattr(error, "name", "") or ""
            if missing and missing.split(".")[0] not in aliases and missing != module_name:
                raise
            last = error
            continue
        launch_module(module, attr)
    if last is not None:
        raise last
pkg = package.replace("-", "_")
aliases = (pkg, f"{pkg}.server", f"{pkg}.__main__")
if name == "start" or pkg.endswith("_mcp_server"):
    aliases = (*aliases, "app.main", "app.mcp.v1.mcp", "app")
if match is None:
    try_modules((f"{pkg}.server", pkg, f"{pkg}.__main__", *aliases))
    raise SystemExit(f"console script {name} is not installed")
try:
    match.load()()
except Exception as error:
    value = getattr(match, "value", "") or ""
    module_name, _, attr = value.partition(":")
    try_modules((module_name, *aliases), attr)
    raise error
`.trim()

/** 数据：原wheel声明与显式附加依赖；算法：只裁剪原包optional extras，附加依赖仍进入同一解析闭包。 */
export function toolUniverseDependencyRequirements(requirements: readonly string[], explicit: readonly string[] = []): string[] {
  const output = requirements
    .filter(requirement => !/(?:^|;)\s*extra\s*(?:==|!=|in|not\s+in)\s*/i.test(requirement.trim()) && !/^markitdown\s*\[\s*all\s*\]/i.test(requirement.trim()))
    .map(requirement => /^fastmcp\b/i.test(requirement.trim()) ? TOOLUNIVERSE_FASTMCP_PIN : requirement)
  if (!output.some(requirement => /^markitdown(?:\s|[<>=!~])/i.test(requirement.trim()))) output.push('markitdown>=0.1.0')
  if (!output.some(requirement => /^fastmcp\b/i.test(requirement.trim()))) output.push(TOOLUNIVERSE_FASTMCP_PIN)
  return [...new Set([...output, ...explicit])].sort()
}

/** 数据：DSH 的装配输出；算法：读取实际插件行，描述、日志和补丁指令不作为生效配置。 */
export function composedDshRows(text: string): Array<Record<string, unknown>> | undefined {
  try {
    return parseComposedDshRows(text)
  } catch { /* DSH composition is unavailable. */ }
}

/** 数据：安装状态文件；算法：沿用原锁路径，串行核对持有者并清理自己的锁。 */
export function withInstallStateLock<T>(path: string, options: InstallOptions, operation: () => Promise<T>): Promise<T> {
  return withManagedProcessLock(path, operation, 0, join(dshHome(options), 'dsh-med', 'locks'))
}

export const PYTHON_SOURCE_MCP_LAUNCHER = 'import importlib,os,sys;sys.path.insert(0,sys.argv.pop(1));os.chdir(sys.argv.pop(1));getattr(importlib.import_module(sys.argv[1]),sys.argv[2]).run()'

export async function validateReviewedSourceTree(root: string): Promise<void> {
  let files = 0
  let bytes = 0
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error(`reviewed GitHub MCP source contains a symbolic link: ${relative(root, path)}`)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) {
        files += 1
        bytes += info.size
        if (files > 10_000 || bytes > 256 * 1024 * 1024) throw new Error('reviewed GitHub MCP source exceeds the file-count or size limit')
      } else throw new Error(`reviewed GitHub MCP source contains an unsupported filesystem entry: ${relative(root, path)}`)
    }
  }
  await visit(root)
  if (files === 0) throw new Error('reviewed GitHub MCP source selection is empty')
}

export async function readInstallationReceipt(id: string, options: InstallOptions): Promise<{ receipt: InstallationReceipt; path: string }> {
  if (!/^(?:dsh-plugin|skill|mcp|cli)-[a-f0-9]{24}$/.test(id)) throw new Error('installation id has an invalid format')
  const path = join(dshHome(options), 'dsh-med', 'receipts', `${id}.json`)
  await assertOwnedPath(dshHome(options), resolve(path, '..'), 'installation receipt directory')
  const info = await lstat(path).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error(`installation receipt not found or unsafe: ${id}`)
  let raw: unknown
  try { raw = JSON.parse(await readFile(path, 'utf8')) } catch { throw new Error(`installation receipt is invalid: ${id}`) }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`installation receipt is invalid: ${id}`)
  const row = raw as Record<string, unknown>
  if (row.schemaVersion !== 2 || row.installationId !== id || typeof row.installedPath !== 'string' || row.plan === null || typeof row.plan !== 'object' || Array.isArray(row.plan)) throw new Error(`installation receipt is invalid: ${id}`)
  const plan = row.plan as InstallPlan
  if (!COMPONENT_TYPES.has(plan.type) || typeof plan.resolvedSource !== 'string' || plan.details === null || typeof plan.details !== 'object' || installationId(plan) !== id) throw new Error(`installation receipt identity does not match: ${id}`)
  return { receipt: { schemaVersion: 2, installationId: id, plan, installedPath: row.installedPath }, path }
}

export async function assertOwnedPath(root: string, target: string, label: string): Promise<void> {
  const absoluteRoot = resolve(root)
  const absoluteTarget = resolve(target)
  const rel = relative(absoluteRoot, absoluteTarget)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || resolve(rel) === rel) throw new Error(`${label} is outside its managed root`)
  const rootInfo = await lstat(absoluteRoot).catch(() => undefined)
  if (rootInfo?.isDirectory() !== true || rootInfo.isSymbolicLink()) throw new Error(`${label} managed root is missing or unsafe`)
  let cursor = absoluteRoot
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    const info = await lstat(cursor).catch(() => undefined)
    if (info === undefined) break
    if (info.isSymbolicLink()) throw new Error(`${label} path contains a symbolic link or junction`)
  }
  const targetInfo = await lstat(absoluteTarget).catch(() => undefined)
  if (targetInfo !== undefined && !targetInfo.isDirectory()) throw new Error(`${label} is not a managed directory`)
}

export async function removeProfilePackage(plan: InstallPlan, packageName: string, options: InstallOptions): Promise<void> {
  const profile = safeProfile(plan.profile)
  const cwd = resolve(options.cwd ?? process.cwd())
  const dsh = await dshArgv(cwd, options.dshEntry)
  const runner = options.run ?? run
  const env = dshEnvironment(options)
  const lockPath = join(dshHome(options), 'profiles', profile, '.dsh-med-install.lock')
  await mkdir(resolve(lockPath, '..'), { recursive: true })
  return withInstallStateLock(lockPath, options, async () => {
    const currentDependency = await profileDependencyValue(options, profile, packageName)
    if (currentDependency !== undefined) {
      if (plan.details.profileDependency === undefined || currentDependency !== plan.details.profileDependency) throw new Error(`profile ${profile} dependency ${packageName} changed after dsh-med installed it; refusing removal`)
      const removed = await runner([...dsh, 'plugin', '--profile', profile, 'remove', ...DSH_PLUGIN_SKIP_BUILD_FLAGS, packageName], { cwd, env, timeoutMs: 300_000 })
      if (removed.exitCode !== 0) throw new Error(`DSH package removal failed: ${removed.stderr.trim() || removed.stdout.trim()}`)
    }
    if (await profileDependencyValue(options, profile, packageName) !== undefined) {
      throw new Error(`DSH did not remove Profile dependency ${packageName}`)
    }
    const dump = await runner([...dsh, '--profile', profile, '--dump-config'], { cwd, env, timeoutMs: 120_000 })
    if (dump.exitCode !== 0) throw new Error(`DSH Profile validation failed after removing ${packageName}: ${dump.stderr.trim() || dump.stdout.trim()}`)
    const loaded = composedDshRows(dump.stdout)?.some(row => {
      if (typeof row.name !== 'string') return false
      const name = row.name.replaceAll('\\', '/')
      return name === packageName || name.startsWith(packageName + '/') ||
        name.endsWith('/node_modules/' + packageName) || name.includes('/node_modules/' + packageName + '/')
    })
    if (loaded) throw new Error(`DSH Profile still contains ${packageName}`)
  })
}

export async function listInstalledComponents(options: InstallOptions & { id?: string } = {}): Promise<InstalledComponentsReport> {
  const home = dshHome(options)
  const receiptDirectory = join(home, 'dsh-med', 'receipts')
  if (options.id !== undefined && !/^(?:dsh-plugin|skill|mcp|cli)-[a-f0-9]{24}$/.test(options.id)) throw new Error('installation id has an invalid format')
  const info = await lstat(receiptDirectory).catch(() => undefined)
  if (info === undefined) return { dshHome: home, receiptDirectory, components: [], unreadable: [] }
  await assertOwnedPath(home, receiptDirectory, 'installation receipt directory')
  const components: InstalledComponentRow[] = [], unreadable: string[] = []
  for (const name of (await readdir(receiptDirectory)).sort()) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -'.json'.length)
    if (options.id !== undefined && id !== options.id) continue
    try {
      const raw = JSON.parse(await readFile(join(receiptDirectory, name), 'utf8')) as Record<string, unknown>
      if (raw === null || typeof raw !== 'object' || raw.schemaVersion !== 2 || raw.installationId !== id || typeof raw.installedPath !== 'string' || raw.plan === null || typeof raw.plan !== 'object') throw new Error('shape')
      const plan = raw.plan as InstallPlan
      if (!COMPONENT_TYPES.has(plan.type) || typeof plan.resolvedSource !== 'string') throw new Error('plan')
      const installedPath = raw.installedPath as string
      const present = await lstat(installedPath).then(s => s.isFile() || s.isDirectory(), () => false)
      components.push({ installationId: id, type: plan.type, resolvedSource: plan.resolvedSource, installedPath, present,
        ...(typeof raw.installedAt === 'string' ? { installedAt: raw.installedAt } : {}),
        ...(typeof plan.profile === 'string' ? { profile: plan.profile } : {}) })
    } catch { unreadable.push(id) }
  }
  return { dshHome: home, receiptDirectory, components, unreadable }
}
