// LOCKED: false
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { join, parse as parsePath, resolve } from 'node:path'
import type { CatalogUnitEntry } from '../entry/entry-index.js'
import type {
  InstallReceiptLayer,
  UserInstallQaObservation,
  UserInstallStageStatus,
} from '../entry/user-install-overrides.js'
import type { InstallOutcome, RemoteMcpHeaderBinding } from '../install/index.js'

const STAGE_SET = new Set<UserInstallStageStatus>([
  'passed',
  'failed',
  'timeout',
  'configure',
  'requires-credentials',
  'unverified',
  'skipped',
  'not-applicable',
  'not-run',
])

const TRANSIENT_ERROR_PATTERNS: RegExp[] = [
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE|EPROTO)\b/i,
  /\bsocket hang up\b/i,
  /\bfetch failed\b/i,
  /\btimed?\s*out\b/i,
  /\bdeadline exceeded\b/i,
  /\binstallation budget\b/i,
  /\brate limit(?:ed)?\b/i,
  /\btoo many requests\b/i,
  /\b(?:HTTP|status)\s*(?:429|500|502|503|504)\b/i,
  /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i,
  /\btemporarily unavailable\b/i,
  /\bTLS handshake\b/i,
  /\b(?:SIGTERM|SIGINT)\b/i,
  /\baborted\b/i,
]

const DETERMINISTIC_OVERRIDE_PATTERNS: RegExp[] = [
  /\bupstream-repository-unavailable\b/i,
  /\bplatform-unsupported\b/i,
  /\bHTTP\s*404\b/i,
  /\b404 Not Found\b/i,
  /\bno matching distribution\b/i,
  /\bintegrity\b.*\bmismatch\b/i,
]

/** True when an error reflects a transient network/proxy/timeout/interrupt condition rather than a broken component recipe. */
export function isTransientInstallFailure(message: string | undefined): boolean {
  if (!message) return false
  if (DETERMINISTIC_OVERRIDE_PATTERNS.some(pattern => pattern.test(message))) return false
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

/** Return required environment variable names declared on the Entry that are not currently set. */
export function findMissingRequiredEnvRefs(
  entry: CatalogUnitEntry | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return (entry?.install?.requiredEnvRefs ?? []).filter(name => !env[name]?.trim())
}

/** True when a locator installs a local package/repository rather than registering a remote hosted HTTP endpoint. */
export function isLocalPackageInstallSource(specifier: string | undefined): boolean {
  return typeof specifier === 'string' && /^(?:github|npm|pypi):/i.test(specifier.trim())
}

/**
 * Local-installable MCP/CLI components whose only missing runtime prerequisite is user-owned API keys
 * should still install and activate cleanly, deferring credential-gated startup probes instead of blocking install.
 */
export function shouldDeferCredentialGatedStartup(options: {
  dryRun: boolean
  installOnly: boolean
  entry?: CatalogUnitEntry | undefined
  pluginSpecSpecifier?: string | undefined
  resolvedSource?: string | undefined
  missingEnvRefs: readonly string[]
}): boolean {
  if (options.dryRun || options.installOnly) return false
  if (options.missingEnvRefs.length === 0) return false
  if (options.entry !== undefined && !['mcp', 'cli'].includes(options.entry.type)) return false
  const effectiveSpec = options.pluginSpecSpecifier ?? options.resolvedSource
  return isLocalPackageInstallSource(effectiveSpec)
}

export function toInstallStageStatus(
  value: string | undefined,
  fallback: UserInstallStageStatus,
): UserInstallStageStatus {
  return value !== undefined && STAGE_SET.has(value as UserInstallStageStatus)
    ? (value as UserInstallStageStatus)
    : fallback
}

export function buildInstallQaObservation(options: {
  entryId: string
  outcome: InstallOutcome
  layer: InstallReceiptLayer
  verificationMode: 'installation' | 'startup'
  credentialGatedStartupDeferred: boolean
  missingEnvRefs: readonly string[]
  round?: number
}): UserInstallQaObservation {
  const { entryId, outcome, layer, verificationMode, credentialGatedStartupDeferred, missingEnvRefs, round } = options
  const status: UserInstallQaObservation['status'] = outcome.status === 'installed'
    ? 'installed'
    : outcome.status === 'configure'
      ? 'configure'
      : 'failed'
  const startupDeferred = (credentialGatedStartupDeferred || (verificationMode === 'installation' && missingEnvRefs.length > 0))
    && status === 'installed'
  return {
    layer,
    status,
    observedAt: new Date().toISOString(),
    verificationMode,
    installation: toInstallStageStatus(outcome.stages?.installation.status, status === 'installed' ? 'passed' : 'failed'),
    activation: toInstallStageStatus(outcome.stages?.activation.status, status === 'installed' ? 'passed' : 'unverified'),
    startup: startupDeferred
      ? 'requires-credentials'
      : toInstallStageStatus(outcome.stages?.startup.status, status === 'installed' ? 'passed' : 'failed'),
    ...(outcome.installationId ? { installationId: outcome.installationId } : {}),
    ...(outcome.installedPath ? { installedPath: outcome.installedPath } : {}),
    receiptSha256: createHash('sha256').update(JSON.stringify({
      entryId,
      layer,
      ...(round === undefined ? {} : { round }),
      status: outcome.status,
      installationId: outcome.installationId ?? null,
      resolvedSource: outcome.plan.resolvedSource,
      stages: outcome.stages ?? null,
      tools: outcome.tools ?? null,
    })).digest('hex'),
    ...(outcome.tools?.length ? { tools: outcome.tools } : {}),
    ...(outcome.error ? { error: outcome.error.slice(0, 4000) } : {}),
  }
}

export function parseRemoteHeaderBindings(
  headerEnvs: readonly string[],
  headerPrefixes: readonly string[],
): RemoteMcpHeaderBinding[] | undefined {
  if (headerEnvs.length === 0 && headerPrefixes.length === 0) return undefined
  const prefixes = new Map<string, string>()
  for (const item of headerPrefixes) {
    const separator = item.indexOf('=')
    if (separator <= 0) throw new Error('--header-prefix requires Header=prefix')
    const name = item.slice(0, separator).trim()
    const prefix = item.slice(separator + 1)
    if (!name || prefixes.has(name.toLowerCase())) throw new Error(`duplicate or invalid --header-prefix: ${item}`)
    prefixes.set(name.toLowerCase(), prefix)
  }
  const seen = new Set<string>()
  const bindings: RemoteMcpHeaderBinding[] = []
  for (const item of headerEnvs) {
    const separator = item.indexOf('=')
    if (separator <= 0 || separator === item.length - 1) throw new Error('--header-env requires Header=ENV_VAR')
    const name = item.slice(0, separator).trim()
    const envVar = item.slice(separator + 1).trim()
    if (!name || !envVar || seen.has(name.toLowerCase())) throw new Error(`duplicate or invalid --header-env: ${item}`)
    seen.add(name.toLowerCase())
    const prefix = prefixes.get(name.toLowerCase())
    bindings.push({ name, valueFromEnv: envVar, ...(prefix === undefined ? {} : { prefix }) })
  }
  for (const name of prefixes.keys()) {
    if (!seen.has(name)) throw new Error(`--header-prefix requires matching --header-env for ${name}`)
  }
  return bindings
}

/** Run an installation or repair function inside an isolated zero-residue sandbox directory. */
export async function withInstallSandbox<T>(
  sandboxDir: string | undefined,
  dryRun: boolean,
  fn: (sandboxDshHome: string | undefined) => Promise<T>,
): Promise<{ value: T; sandboxCleaned: boolean }> {
  if (sandboxDir === undefined || dryRun) {
    return { value: await fn(undefined), sandboxCleaned: false }
  }
  const sandboxRoot = resolve(sandboxDir)
  if (parsePath(sandboxRoot).root === sandboxRoot || sandboxRoot === resolve(process.cwd())) {
    throw new Error('--sandbox must point to a dedicated directory, not a filesystem root or current checkout')
  }
  const sandboxDshHome = join(sandboxRoot, 'dsh-home')
  const sandboxTmp = join(sandboxRoot, 'tmp')
  const sandboxCache = join(sandboxRoot, 'cache')
  await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
  await mkdir(sandboxDshHome, { recursive: true })
  await mkdir(sandboxTmp, { recursive: true })
  await mkdir(sandboxCache, { recursive: true })
  const savedEnv = new Map<string, string | undefined>()
  const overrides: Record<string, string> = {
    TMP: sandboxTmp,
    TEMP: sandboxTmp,
    PIP_CACHE_DIR: join(sandboxCache, 'pip'),
    UV_CACHE_DIR: join(sandboxCache, 'uv'),
    npm_config_cache: join(sandboxCache, 'npm'),
  }
  for (const [key, value] of Object.entries(overrides)) {
    savedEnv.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    const value = await fn(sandboxDshHome)
    return { value, sandboxCleaned: true }
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => undefined)
  }
}
