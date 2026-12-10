// LOCKED: false
import { createHash } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, parse as parsePath, resolve } from 'node:path'
import { loadCatalog } from '../../core/catalog/catalog.js'
import { entryInstallRequest, findEntry, isEntryId } from '../../core/catalog/entry-index.js'
import type { CatalogUnitEntry } from '../../core/catalog/entry-index.js'
import { loadEntryQaPolicy } from '../../core/catalog/entry-qa-policy.js'
import {
  applyUserInstallOverridesToEntry,
  defaultUserInstallOverridesPath,
  isPassingUserInstallQa,
  loadUserInstallOverrides,
  matchingUserInstallOverride,
  recordUserInstallDemotion,
  recordUserInstallPromotion,
  resolveSystemInstallRecord,
  type InstallReceiptLayer,
  type SystemLayerInstallRecord,
  type UserInstallOverrideRow,
  type UserInstallOverrideSpec,
  type UserInstallQaObservation,
  type UserInstallStageStatus,
} from '../../core/catalog/user-install-overrides.js'
import { PACKAGE_ROOT } from '../../core/shared/paths.js'
import { installComponent, listInstalledComponents, uninstallComponent } from '../../core/installer/engine/index.js'
import type { RemoteMcpHeaderBinding } from '../../core/installer/engine/index.js'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import { loadEntrySupport, excludedRepositoryReason } from '../../core/catalog/entry-support.js'
import { configurationGuidance } from './configuration-guidance.js'
import { isOmicverseRegistryEntry } from '../../core/installer/runtime/omicverse-mcp-source.js'
import { isFhirDslEntry } from '../../core/installer/adapters/fhir-dsl-runtime.js'
import { installationHelp } from '../../bin/cli-routing.js'

const TYPES = new Set<ComponentType>(['dsh-plugin', 'skill', 'mcp', 'cli'])

interface ParsedOptions {
  list?: boolean
  status?: string
  types: ComponentType[]
  profile?: string
  skill?: string
  bin?: string
  asset?: string
  entrypoint?: string
  version?: string
  sha256?: string
  stripComponents?: number
  serverName?: string
  sandbox?: string
  headerEnvs: string[]
  headerPrefixes: string[]
  json: boolean
  dryRun: boolean
  installOnly: boolean
  noUserPath: boolean
  allowUnreviewed: boolean
}

function parseOptions(args: string[]): ParsedOptions {
  const options: ParsedOptions = { types: [], headerEnvs: [], headerPrefixes: [], json: false, dryRun: false, installOnly: false, noUserPath: false, allowUnreviewed: false }
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!
    if (option === '--json') options.json = true
    else if (option === '--dry-run') options.dryRun = true
    else if (option === '--install-only') options.installOnly = true
    else if (option === '--no-user-path') options.noUserPath = true
    else if (option === '--allow-unreviewed') options.allowUnreviewed = true
    else if (option === '--list') options.list = true
    else if (option === '--status') { if (args[index + 1] === undefined || args[index + 1]!.startsWith('--')) throw new Error('--status requires an installation id'); options.status = args[++index]! }
    else if (['--type', '--profile', '--skill', '--bin', '--asset', '--entrypoint', '--version', '--sha256', '--strip-components', '--server-name', '--sandbox', '--header-env', '--header-prefix'].includes(option)) {
      const value = args[index + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value`)
      index += 1
      if (option === '--type') {
        for (const raw of value.split(',')) {
          const type = raw.trim() as ComponentType
          if (!TYPES.has(type)) throw new Error(`unsupported component type: ${raw}`)
          if (!options.types.includes(type)) options.types.push(type)
        }
      } else if (option === '--profile') options.profile = value
      else if (option === '--skill') options.skill = value
      else if (option === '--bin') options.bin = value
      else if (option === '--asset') options.asset = value
      else if (option === '--entrypoint') options.entrypoint = value
      else if (option === '--version') options.version = value
      else if (option === '--sha256') options.sha256 = value
      else if (option === '--strip-components') {
        const strip = Number(value)
        if (!Number.isInteger(strip) || strip < 0 || strip > 16) throw new Error('--strip-components must be an integer between 0 and 16')
        options.stripComponents = strip
      }
      else if (option === '--server-name') options.serverName = value
      else if (option === '--sandbox') options.sandbox = value
      else if (option === '--header-env') options.headerEnvs.push(value)
      else if (option === '--header-prefix') options.headerPrefixes.push(value)
    } else throw new Error(`unknown option: ${option}`)
  }
  return options
}

function assignment(value: string, option: string): [string, string] {
  const equals = value.indexOf('=')
  if (equals <= 0) throw new Error(`${option} requires Header=value`)
  return [value.slice(0, equals), value.slice(equals + 1)]
}

function remoteHeaderBindings(options: ParsedOptions): RemoteMcpHeaderBinding[] | undefined {
  if (options.headerEnvs.length === 0 && options.headerPrefixes.length === 0) return undefined
  const prefixes = new Map<string, string>()
  for (const value of options.headerPrefixes) {
    const [name, prefix] = assignment(value, '--header-prefix')
    const key = name.toLowerCase()
    if (prefixes.has(key)) throw new Error(`duplicate --header-prefix for ${name}`)
    prefixes.set(key, prefix)
  }
  const seen = new Set<string>()
  const bindings = options.headerEnvs.map(value => {
    const [name, valueFromEnv] = assignment(value, '--header-env')
    const key = name.toLowerCase()
    if (seen.has(key)) throw new Error(`duplicate --header-env for ${name}`)
    seen.add(key)
    const prefix = prefixes.get(key)
    prefixes.delete(key)
    return { name, valueFromEnv, ...(prefix === undefined ? {} : { prefix }) }
  })
  if (prefixes.size > 0) throw new Error(`--header-prefix has no matching --header-env: ${[...prefixes.keys()].join(', ')}`)
  return bindings
}

export async function installCommand(argv: string[]): Promise<void> {
  if (argv.length === 0 || (argv.length === 1 && ['--help', '-h', '--help-all'].includes(argv[0]!))) {
    process.stdout.write(installationHelp)
    return
  }
  const [first, ...rest] = argv
  const isFlagOnly = first!.startsWith('--')
  const source = isFlagOnly ? '' : first!
  const args = isFlagOnly ? argv : rest
  const options = parseOptions(args)
  if (options.types.length > 1) throw new Error('install accepts at most one --type')
  if (options.list || options.status !== undefined) {
    if (options.list && options.status !== undefined) throw new Error('use either --list or --status ID, not both')
    const target = options.status ?? ''
    if (options.list && source !== '') throw new Error('install --list does not take a component id; use --status ID for one installation')
    if (options.status === undefined && options.types.length > 0) throw new Error('install --list does not take --type')
    for (const k of ['profile', 'skill', 'bin', 'asset', 'entrypoint', 'version', 'sha256', 'stripComponents', 'serverName', 'sandbox'] as const) if (options[k] !== undefined) throw new Error(`install ${options.list ? '--list' : '--status'} does not take --${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`)
    if (options.headerEnvs.length || options.headerPrefixes.length || options.dryRun || options.installOnly || options.noUserPath || options.allowUnreviewed) throw new Error(`install ${options.list ? '--list' : '--status'} only accepts --json`)
    const report = await listInstalledComponents(options.status === undefined ? {} : { id: target })
    if (options.json) { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); return }
    process.stdout.write(`dsh home: ${report.dshHome}\n`)
    if (report.components.length === 0 && report.unreadable.length === 0) { process.stdout.write(options.status === undefined ? 'no installed components\n' : `no installation receipt: ${target}\n`); if (options.status !== undefined) process.exitCode = 2; return }
    for (const row of report.components) {
      process.stdout.write(`${row.type}\t${row.installationId}\t${row.present ? 'present' : 'missing'}\t${row.resolvedSource}${row.profile === undefined ? '' : '\tprofile=' + row.profile}\n`)
      process.stdout.write(`  installed: ${row.installedPath}${row.installedAt === undefined ? '' : '\n  installed at: ' + row.installedAt}\n`)
    }
    for (const id of report.unreadable) process.stderr.write(`warning: unreadable installation receipt: ${id}\n`)
    if (report.unreadable.length > 0) process.exitCode = 2
    return
  }
  if (!source) throw new Error('install requires an Entry ID or source locator (or --list / --status ID)')
  let entry: CatalogUnitEntry | undefined
  let officialEntry: CatalogUnitEntry | undefined
  let systemLayerRecord: SystemLayerInstallRecord | undefined
  let userOverride: UserInstallOverrideRow | undefined
  let resolvedSource = source
  let entryRequest: ReturnType<typeof entryInstallRequest> | undefined
  let generatedOptions: Record<string, unknown> = {}
  let generatedEntry = false
  if (isEntryId(source)) {
    const {loadOfficialCliEntryIndex} = await import('../../core/catalog/cli-inventory.js')
    const [officialIndex, catalog, qaPolicy, overrides] = await Promise.all([
      loadOfficialCliEntryIndex(),
      loadCatalog(),
      loadEntryQaPolicy(PACKAGE_ROOT).catch(() => undefined),
      loadUserInstallOverrides(),
    ])
    officialEntry = findEntry(officialIndex, source)
    if (officialEntry === undefined) {
      const repository = source.slice(source.indexOf(':') + 1).split('/').slice(0, 2).join('/')
      const reason = excludedRepositoryReason(repository)
      throw new Error(reason === undefined ? `Entry not found: ${source}` : `Entry excluded from active catalog: ${source}. ${reason}`)
    }
    systemLayerRecord = resolveSystemInstallRecord(officialEntry, catalog, qaPolicy)
    userOverride = matchingUserInstallOverride(overrides, officialEntry)
    entry = applyUserInstallOverridesToEntry(officialEntry, overrides)
    if (options.types[0] !== undefined && options.types[0] !== entry.type) throw new Error(`Entry ${source} is ${entry.type}, not ${options.types[0]}`)
    if (entry.install === undefined && /^(?:dsh-plugin|skill|mcp):user\/added\/[a-f0-9]{24}$/.test(entry.id)) {
      const {loadUserInventory} = await import('../../core/catalog/user-inventory.js')
      const row = (await loadUserInventory()).entries.find(item => item.id === entry!.id)
      if (row !== undefined) {
        if (entry.type === 'dsh-plugin') {
          const {generatedPluginArtifact, generatedPluginSource} = await import('../create/generated-plugin-install.js')
          const artifact = generatedPluginArtifact(row)
          resolvedSource = generatedPluginSource(artifact)
          generatedOptions = {type: 'dsh-plugin', generatedPluginArtifact: artifact}
          generatedEntry = true
        } else if (entry.type === 'skill') {
          const {generatedSkillArtifact, generatedSkillSource} = await import('../create/generated-skill-install.js')
          const artifact = generatedSkillArtifact(row)
          resolvedSource = generatedSkillSource(artifact)
          generatedOptions = {type: 'skill', generatedSkillArtifact: artifact}
          generatedEntry = true
        } else if (entry.type === 'mcp') {
          const {generatedMcpArtifact, generatedMcpSource} = await import('../create/generated-mcp-install.js')
          const artifact = generatedMcpArtifact(row)
          resolvedSource = generatedMcpSource(artifact)
          generatedOptions = {type: 'mcp', generatedMcpArtifact: artifact}
          generatedEntry = true
        }
      }
    }
    if (!generatedEntry) {
      entryRequest = entryInstallRequest(officialEntry.install !== undefined ? officialEntry : entry)
      resolvedSource = entryRequest.source
    }
    if (entry.trust === 'candidate' && !options.allowUnreviewed && !options.dryRun) {
      const repairHint = ` Run 'sagemed-cli-dev repair run ${entry.id}' to iteratively repair and promote it to formal.`
      throw new Error(`this component is currently candidate (not formal); inspect the dry-run plan, repeat with --allow-unreviewed, or repair it.${repairHint}`)
    }
  }
  const hasExplicitCliOverrides = options.skill !== undefined || options.bin !== undefined || options.asset !== undefined
    || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined
    || options.stripComponents !== undefined || options.serverName !== undefined
    || options.headerEnvs.length > 0 || options.headerPrefixes.length > 0
  const savedInstall = userOverride?.install
  const hasUsableUserFallback = savedInstall !== undefined && Object.keys(savedInstall).length > 0
  const trySystemFirst = entry === undefined || generatedEntry
    || (!hasExplicitCliOverrides && (systemLayerRecord?.systemReady === true || !hasUsableUserFallback))
  const catalogMcpTool = entry?.type === 'mcp' && entry.sourceName !== undefined
    && (/^[A-Za-z0-9_-]{1,80}$/.test(entry.sourceName) || isOmicverseRegistryEntry(entry) || isFhirDslEntry(entry)) ? entry.sourceName : undefined

  let sandboxRoot: string | undefined
  let sandboxDshHome: string | undefined
  const savedEnv = new Map<string, string | undefined>()
  if (options.sandbox !== undefined && !options.dryRun) {
    sandboxRoot = resolve(options.sandbox)
    if (parsePath(sandboxRoot).root === sandboxRoot || sandboxRoot === resolve(process.cwd())) {
      throw new Error('--sandbox must point to a dedicated directory, not a filesystem root or current checkout')
    }
    sandboxDshHome = join(sandboxRoot, 'dsh-home')
    const sandboxTmp = join(sandboxRoot, 'tmp')
    const sandboxCache = join(sandboxRoot, 'cache')
    await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 })
    await mkdir(sandboxDshHome, { recursive: true })
    await mkdir(sandboxTmp, { recursive: true })
    await mkdir(sandboxCache, { recursive: true })
    const envOverrides: Record<string, string> = {
      TMP: sandboxTmp, TEMP: sandboxTmp,
      PIP_CACHE_DIR: join(sandboxCache, 'pip'),
      UV_CACHE_DIR: join(sandboxCache, 'uv'),
      npm_config_cache: join(sandboxCache, 'npm'),
    }
    for (const [k, v] of Object.entries(envOverrides)) {
      savedEnv.set(k, process.env[k])
      process.env[k] = v
    }
  }

  const explicitOverrideSpec: UserInstallOverrideSpec | undefined = hasExplicitCliOverrides
    ? {
        ...(savedInstall ?? {}),
        ...(options.types[0] === undefined ? {} : { type: options.types[0] }),
        ...(options.profile === undefined ? {} : { profile: options.profile }),
        ...(options.skill === undefined ? {} : { skill: options.skill }),
        ...(options.bin === undefined ? {} : { bin: options.bin }),
        ...(options.asset === undefined ? {} : { asset: options.asset }),
        ...(options.entrypoint === undefined ? {} : { entrypoint: options.entrypoint }),
        ...(options.version === undefined ? {} : { version: options.version }),
        ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
        ...(options.stripComponents === undefined ? {} : { stripComponents: options.stripComponents }),
        ...(options.serverName === undefined ? {} : { serverName: options.serverName }),
        ...(options.headerEnvs.length === 0 ? {} : { headerEnvs: [...options.headerEnvs] }),
        ...(options.headerPrefixes.length === 0 ? {} : { headerPrefixes: [...options.headerPrefixes] }),
        ...(options.installOnly ? { installOnly: true } : {}),
      }
    : savedInstall

  const buildCall = (layer: 'system' | 'user', savedSpec?: UserInstallOverrideSpec) => {
    const effectiveOptions: ParsedOptions = {
      ...options,
      types: options.types.length > 0 ? options.types : (layer === 'user' && savedSpec?.type ? [savedSpec.type] : []),
      ...(options.profile === undefined && layer === 'user' && savedSpec?.profile !== undefined ? { profile: savedSpec.profile } : {}),
      ...(options.skill === undefined && layer === 'user' && savedSpec?.skill !== undefined ? { skill: savedSpec.skill } : {}),
      ...(options.bin === undefined && layer === 'user' && savedSpec?.bin !== undefined ? { bin: savedSpec.bin } : {}),
      ...(options.asset === undefined && layer === 'user' && savedSpec?.asset !== undefined ? { asset: savedSpec.asset } : {}),
      ...(options.entrypoint === undefined && layer === 'user' && savedSpec?.entrypoint !== undefined ? { entrypoint: savedSpec.entrypoint } : {}),
      ...(options.version === undefined && layer === 'user' && savedSpec?.version !== undefined ? { version: savedSpec.version } : {}),
      ...(options.sha256 === undefined && layer === 'user' && savedSpec?.sha256 !== undefined ? { sha256: savedSpec.sha256 } : {}),
      ...(options.stripComponents === undefined && layer === 'user' && savedSpec?.stripComponents !== undefined ? { stripComponents: savedSpec.stripComponents } : {}),
      ...(options.serverName === undefined && layer === 'user' && savedSpec?.serverName !== undefined ? { serverName: savedSpec.serverName } : {}),
      headerEnvs: options.headerEnvs.length > 0 ? options.headerEnvs : (layer === 'user' ? (savedSpec?.headerEnvs ?? []) : []),
      headerPrefixes: options.headerPrefixes.length > 0 ? options.headerPrefixes : (layer === 'user' ? (savedSpec?.headerPrefixes ?? []) : []),
      installOnly: options.installOnly || (layer === 'user' && savedSpec?.installOnly === true),
    }
    const targetSource = layer === 'user' && savedSpec?.source !== undefined ? savedSpec.source : resolvedSource
    const serverName = effectiveOptions.serverName ?? entryRequest?.serverName
    const headerBindings = remoteHeaderBindings(effectiveOptions)
    const verificationMode: 'installation' | 'startup' = effectiveOptions.installOnly ? 'installation' : 'startup'
    return {
      targetSource,
      verificationMode,
      installOptions: {
        ...generatedOptions,
        ...(effectiveOptions.types[0] === undefined && entryRequest === undefined ? {} : { type: effectiveOptions.types[0] ?? entryRequest!.type }),
        ...(effectiveOptions.profile === undefined && entryRequest?.profile === undefined ? {} : { profile: effectiveOptions.profile ?? entryRequest!.profile }),
        ...(effectiveOptions.skill === undefined ? {} : { skill: effectiveOptions.skill }),
        ...(effectiveOptions.bin === undefined ? {} : { bin: effectiveOptions.bin }),
        ...(effectiveOptions.asset === undefined ? {} : { asset: effectiveOptions.asset }),
        ...(effectiveOptions.entrypoint === undefined ? {} : { entrypoint: effectiveOptions.entrypoint }),
        ...(effectiveOptions.version === undefined ? {} : { version: effectiveOptions.version }),
        ...(effectiveOptions.sha256 === undefined ? {} : { sha256: effectiveOptions.sha256 }),
        ...(effectiveOptions.stripComponents === undefined ? {} : { stripComponents: effectiveOptions.stripComponents }),
        ...(serverName === undefined ? {} : { serverName }),
        ...(entryRequest?.mcpToolSelection === undefined ? {} : { mcpToolSelection: entryRequest.mcpToolSelection }),
        ...(entryRequest?.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: entryRequest.mcpExpectedTool }),
        ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
        ...(headerBindings === undefined ? {} : { headerBindings }),
        dryRun: effectiveOptions.dryRun,
        ...(process.env.SAGEMED_INSTALL_BUDGET_MS === undefined ? {} : { budgetMs: Number(process.env.SAGEMED_INSTALL_BUDGET_MS) }),
        ...(process.env.SAGEMED_INSTALL_PROGRESS !== '1' ? {} : {
          progress: ({ phase }: { phase: string }) => { process.stderr.write(`${JSON.stringify({ installProgress: phase })}\n`) },
        }),
        verificationMode,
        allowUnreviewed: effectiveOptions.allowUnreviewed || (generatedEntry && entry?.trust === 'formal') || (layer === 'user' && userOverride?.trust === 'formal'),
        ...(entry === undefined ? {} : { entryTrust: layer === 'system' ? (officialEntry?.trust ?? entry.trust) : entry.trust }),
        configureUserPath: !effectiveOptions.noUserPath && sandboxRoot === undefined,
        ...(sandboxDshHome !== undefined ? { dshHome: sandboxDshHome } : effectiveOptions.noUserPath ? {dshHome: resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))} : {}),
      },
    }
  }

  let installLayer: 'system' | 'user-fallback' | 'user-explicit' = hasExplicitCliOverrides ? 'user-explicit' : (trySystemFirst ? 'system' : 'user-fallback')
  let systemLayerFailure: string | undefined
  let activeVerificationMode: 'installation' | 'startup' = options.installOnly ? 'installation' : 'startup'
  let finalTargetSource = resolvedSource
  const shouldAutoDemote = !options.dryRun && officialEntry !== undefined && entry?.trust === 'formal' && process.env.DSH_MED_DISABLE_AUTO_DEMOTE !== '1'

  const toStage = (value: string | undefined, fallback: UserInstallStageStatus): UserInstallStageStatus =>
    (['passed', 'failed', 'timeout', 'configure', 'unverified', 'skipped', 'not-applicable', 'not-run'] as const).includes(value as UserInstallStageStatus)
      ? (value as UserInstallStageStatus)
      : fallback

  const outcomeToQa = (result: Awaited<ReturnType<typeof installComponent>>, layer: InstallReceiptLayer, verificationMode: 'installation' | 'startup'): UserInstallQaObservation => ({
    layer,
    status: result.status === 'installed' ? 'installed' : result.status === 'configure' ? 'configure' : 'failed',
    observedAt: new Date().toISOString(),
    verificationMode,
    installation: toStage(result.stages?.installation.status, result.status === 'installed' ? 'passed' : 'failed'),
    activation: toStage(result.stages?.activation.status, result.status === 'installed' ? 'passed' : 'unverified'),
    startup: toStage(result.stages?.startup.status, result.status === 'installed' ? 'passed' : 'failed'),
    ...(result.installationId === undefined ? {} : { installationId: result.installationId }),
    ...(result.installedPath === undefined ? {} : { installedPath: result.installedPath }),
    receiptSha256: createHash('sha256').update(JSON.stringify({
      entryId: entry?.id ?? source,
      layer,
      status: result.status,
      installationId: result.installationId ?? null,
      resolvedSource: result.plan.resolvedSource,
      stages: result.stages ?? null,
      tools: result.tools ?? null,
    })).digest('hex'),
    ...(result.tools?.length ? { tools: result.tools } : {}),
    ...(result.error === undefined ? {} : { error: result.error.slice(0, 4000) }),
  })

  let outcome: Awaited<ReturnType<typeof installComponent>>
  try {
    if (trySystemFirst) {
      const sysCall = buildCall('system')
      activeVerificationMode = sysCall.verificationMode
      finalTargetSource = sysCall.targetSource
      try {
        outcome = await installComponent(sysCall.targetSource, sysCall.installOptions)
        if (!options.dryRun && !generatedEntry && officialEntry && outcome.status !== 'installed' && outcome.status !== 'configure' && hasUsableUserFallback) {
          systemLayerFailure = outcome.error ?? `system-layer install returned ${outcome.status}`
          const userCall = buildCall('user', savedInstall)
          activeVerificationMode = userCall.verificationMode
          finalTargetSource = userCall.targetSource
          installLayer = 'user-fallback'
          outcome = await installComponent(userCall.targetSource, userCall.installOptions)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!options.dryRun && !generatedEntry && officialEntry && hasUsableUserFallback && !/already exists/i.test(message)) {
          systemLayerFailure = message
          const userCall = buildCall('user', savedInstall)
          activeVerificationMode = userCall.verificationMode
          finalTargetSource = userCall.targetSource
          installLayer = 'user-fallback'
          outcome = await installComponent(userCall.targetSource, userCall.installOptions)
        } else {
          throw error
        }
      }
    } else {
      const userCall = buildCall('user', savedInstall)
      activeVerificationMode = userCall.verificationMode
      finalTargetSource = userCall.targetSource
      outcome = await installComponent(userCall.targetSource, userCall.installOptions)
    }
  } catch (error) {
    if (shouldAutoDemote && officialEntry !== undefined) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/already exists/i.test(message)) {
        const qa: UserInstallQaObservation = {
          layer: installLayer === 'system' ? 'system' : 'user',
          status: 'failed',
          observedAt: new Date().toISOString(),
          verificationMode: activeVerificationMode,
          installation: 'failed',
          activation: 'not-run',
          startup: 'not-run',
          error: message.slice(0, 4000),
        }
        const { path: overridesPath } = await recordUserInstallDemotion({
          entry: officialEntry,
          officialTrust: officialEntry.trust,
          reason: systemLayerFailure
            ? `system failed (${systemLayerFailure.slice(0, 250)}); user fallback failed: ${message.slice(0, 250)}`
            : `auto-demoted after real install failure: ${message.slice(0, 500)}`,
          qa,
          ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
          incrementAttempt: true,
        })
        throw new Error(`${message} (demoted to candidate in ${overridesPath}; run 'sagemed-cli-dev repair run ${officialEntry.id}' to iteratively repair and restore formal)`)
      }
    }
    throw error
  } finally {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    if (sandboxRoot !== undefined) {
      await rm(sandboxRoot, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => undefined)
    }
  }
  let demotedInfo: { demotedToCandidate: true; userOverridesPath: string; repairCommand: string } | undefined
  if (!options.dryRun && !generatedEntry && officialEntry !== undefined) {
    const qa = outcomeToQa(outcome, installLayer === 'system' ? 'system' : 'user', activeVerificationMode)
    if (shouldAutoDemote && outcome.status !== 'installed' && outcome.status !== 'configure') {
      const { path: overridesPath } = await recordUserInstallDemotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason: `auto-demoted after install returned ${outcome.status}: ${(outcome.error ?? 'configuration required').slice(0, 500)}`,
        qa,
        ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
        incrementAttempt: true,
      })
      demotedInfo = {
        demotedToCandidate: true,
        userOverridesPath: overridesPath,
        repairCommand: `sagemed-cli-dev repair run ${officialEntry.id}`,
      }
    } else if (outcome.status === 'installed' && isPassingUserInstallQa(qa) && (installLayer !== 'system' || userOverride?.trust === 'candidate')) {
      const promoted = await recordUserInstallPromotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason: installLayer === 'user-fallback' ? 'user-layer local fallback installation verified' : 'local installation verified and restored to formal',
        qa,
        ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
        action: 'promote',
      })
      userOverride = promoted.row
    }
  }
  const support = entry === undefined ? undefined : loadEntrySupport(entry)
  if (options.json) process.stdout.write(`${JSON.stringify(entry === undefined ? outcome : { ...outcome,
    installLayer,
    ...(sandboxRoot === undefined ? {} : { sandboxCleaned: true }),
    ...(systemLayerFailure === undefined ? {} : { systemLayerFailure }),
    ...(systemLayerRecord === undefined ? {} : { systemLayer: systemLayerRecord }),
    ...(support === undefined ? {} : { configuration: support.configuration, configurationGuidance: configurationGuidance(support.configuration) }),
    ...(demotedInfo === undefined ? {} : demotedInfo),
    ...(userOverride === undefined ? {} : { userInstallOverride: { trust: userOverride.trust, officialTrust: userOverride.officialTrust, install: userOverride.install ?? null, overridesPath: defaultUserInstallOverridesPath() } }),
    entry: { id: entry.id, provider: entry.provider, officialTrust: officialEntry?.trust ?? entry.trust, trust: userOverride?.trust ?? entry.trust, installSource: finalTargetSource,
      ...(entry.install?.requiredEnvRefs?.length ? { requiredEnvRefs: entry.install.requiredEnvRefs } : {}),
      ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
      ...(options.dryRun ? { source: { repository: entry.source.repository, revision: entry.source.revision } } : {}),
      ...(support === undefined ? {} : { installationObservation: support.installationObservation }) },
  }, null, 2)}\n`)
  else {
    if (entry !== undefined) process.stdout.write(`entry: ${entry.id}\nprovider: ${entry.provider}\nlayer: ${installLayer}\n`)
    if (systemLayerFailure !== undefined) process.stdout.write(`system-fallback-reason: ${systemLayerFailure}\n`)
    if (entry?.install?.requiredEnvRefs?.length) process.stdout.write(`required-api-env: ${entry.install.requiredEnvRefs.join(', ')}\n`)
    if (userOverride !== undefined) process.stdout.write(`user-override: trust=${userOverride.trust} (official=${userOverride.officialTrust}; file=${defaultUserInstallOverridesPath()})\n`)
    process.stdout.write(`${outcome.status}: ${outcome.plan.type} ${outcome.plan.resolvedSource}\n`)
    if (outcome.plan.profile !== undefined) process.stdout.write(`profile: ${outcome.plan.profile}\n`)
    if (outcome.installedPath !== undefined) process.stdout.write(`installed: ${outcome.installedPath}\n`)
    if (outcome.installationId !== undefined) process.stdout.write(`installation-id: ${outcome.installationId}\n`)
    if (outcome.stages !== undefined) process.stdout.write(`verification: installation=${outcome.stages.installation.status}; activation=${outcome.stages.activation.status}; startup=${outcome.stages.startup.status}; business=${outcome.stages.business.status}\n`)
    if (outcome.status === 'configure' && outcome.error !== undefined) process.stdout.write(`configuration-required: ${outcome.error}\n`)
    if (demotedInfo !== undefined) {
      process.stderr.write(`demoted: ${entry!.id} marked candidate in ${demotedInfo.userOverridesPath}\n`)
      process.stderr.write(`repair: ${demotedInfo.repairCommand}\n`)
    }
    if (support !== undefined && (outcome.status === 'configure' || options.dryRun)) {
      for (const line of configurationGuidance(support.configuration)) process.stdout.write(`${line}\n`)
    }
    if (outcome.tools !== undefined) process.stdout.write(`tools: ${outcome.tools.join(', ')}\n`)
    if (outcome.plan.details.mcpEntryAlternatives?.length) {
      process.stdout.write('This command starts an MCP server. To use it in a preset, select a tool below.\n')
      for (const id of outcome.plan.details.mcpEntryAlternatives) process.stdout.write(`  - ${id}\n`)
    }
    for (const action of outcome.plan.actions) process.stdout.write(`  - ${action}\n`)
    if (outcome.plan.installability === 'configure' && outcome.plan.type === 'cli') {
      for (const command of outcome.plan.details.candidateCommands ?? []) process.stdout.write(`candidate: ${command}\n`)
    }
    for (const warning of outcome.plan.warnings) process.stderr.write(`warning: ${warning}\n`)
    if (outcome.plan.requiresAllowUnreviewed) process.stderr.write('gate: actual installation requires --allow-unreviewed\n')
  }
}

export async function uninstallCommand(argv: string[]): Promise<void> {
  if (argv.length === 0 || (argv.length === 1 && ['--help', '-h', '--help-all'].includes(argv[0]!))) {
    process.stdout.write(installationHelp)
    return
  }
  const [id, ...args] = argv
  if (!id || id.startsWith('--')) throw new Error('uninstall requires an installation ID')
  const options = parseOptions(args)
  if (options.types.length > 0 || options.profile !== undefined || options.skill !== undefined || options.bin !== undefined || options.asset !== undefined || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined || options.serverName !== undefined || options.sandbox !== undefined || options.headerEnvs.length > 0 || options.headerPrefixes.length > 0 || options.installOnly || options.allowUnreviewed || options.list || options.status !== undefined) {
    throw new Error('uninstall only accepts --dry-run and --json')
  }
  const outcome = await uninstallComponent(id, { dryRun: options.dryRun })
  if (options.json) process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
  else {
    process.stdout.write(`${outcome.status}: ${outcome.type} ${outcome.installationId}\n`)
    for (const action of outcome.actions) process.stdout.write(`  - ${action}\n`)
  }
}
