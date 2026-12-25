// LOCKED: false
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
} from '../../core/catalog/user-install-overrides.js'
import {
  buildEntryInstallOptions,
  findMissingRequiredEnvRefs,
  isTransientInstallFailure,
  readEntryChecks,
  redactInstallDiagnostic,
  resolveCatalogMcpToolName,
  runStagedInstallAndVerify,
  shouldDeferCredentialGatedStartup,
  withInstallSandbox,
  type StagedInstallAndVerifyResult,
} from '../../core/installer/engine/install-execution.js'
import { PACKAGE_ROOT } from '../../core/shared/paths.js'
import { listInstalledComponents, uninstallComponent, type InstallOptions } from '../../core/installer/engine/index.js'
import type { ComponentType } from '../../core/catalog/marketplace-types.js'
import { loadEntrySupport, excludedRepositoryReason } from '../../core/catalog/entry-support.js'
import { configurationGuidance } from './configuration-guidance.js'
import { runAdhocContractCheck, type AdhocContractCheckReport } from './install-contract-check.js'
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
  checks?: string
  diagnostic: boolean
  headerEnvs: string[]
  headerPrefixes: string[]
  json: boolean
  dryRun: boolean
  installOnly: boolean
  noUserPath: boolean
  allowUnreviewed: boolean
}

function parseOptions(args: string[]): ParsedOptions {
  const options: ParsedOptions = { types: [], diagnostic: false, headerEnvs: [], headerPrefixes: [], json: false, dryRun: false, installOnly: false, noUserPath: false, allowUnreviewed: false }
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!
    if (option === '--json') options.json = true
    else if (option === '--dry-run') options.dryRun = true
    else if (option === '--install-only') options.installOnly = true
    else if (option === '--no-user-path') options.noUserPath = true
    else if (option === '--allow-unreviewed') options.allowUnreviewed = true
    else if (option === '--diagnostic') options.diagnostic = true
    else if (option === '--list') options.list = true
    else if (option === '--status') { if (args[index + 1] === undefined || args[index + 1]!.startsWith('--')) throw new Error('--status requires an installation id'); options.status = args[++index]! }
    else if (['--type', '--profile', '--skill', '--bin', '--asset', '--entrypoint', '--version', '--sha256', '--strip-components', '--server-name', '--sandbox', '--checks', '--header-env', '--header-prefix'].includes(option)) {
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
      else if (option === '--checks') options.checks = value
      else if (option === '--header-env') options.headerEnvs.push(value)
      else if (option === '--header-prefix') options.headerPrefixes.push(value)
    } else throw new Error(`unknown option: ${option}`)
  }
  return options
}

export async function installCommand(argv: string[]): Promise<void> {
  if (argv.length === 0 || (argv.length === 1 && ['--help', '-h', '--help-all'].includes(argv[0]!))) {
    process.stdout.write(installationHelp)
    return
  }
  const [first, ...rest] = argv
  if (first === 'verify' || first === 'check') {
    return (await import('./install-verify-cli.js')).installVerifyCommand(rest)
  }
  if (first === 'repair' || first === 'receipt') {
    return (await import('./install-repair-cli.js')).userInstallRepairCommand(rest)
  }
  if (!first!.startsWith('--') && rest.includes('--repair')) {
    return (await import('./install-repair-cli.js')).userInstallRepairCommand([
      'run',
      first!,
      ...rest.filter(token => token !== '--repair'),
    ])
  }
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
    for (const k of ['profile', 'skill', 'bin', 'asset', 'entrypoint', 'version', 'sha256', 'stripComponents', 'serverName', 'sandbox', 'checks'] as const) if (options[k] !== undefined) throw new Error(`install ${options.list ? '--list' : '--status'} does not take --${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`)
    if (options.diagnostic || options.headerEnvs.length || options.headerPrefixes.length || options.dryRun || options.installOnly || options.noUserPath || options.allowUnreviewed) throw new Error(`install ${options.list ? '--list' : '--status'} only accepts --json`)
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
  if (!source) throw new Error('install requires an Entry ID or source locator (or verify / repair / --list / --status ID)')
  if (options.diagnostic) {
    return (await import('./install-verify-cli.js')).installVerifyCommand([
      source,
      '--diagnostic',
      ...(options.checks ? ['--checks', options.checks] : []),
      ...(options.sandbox ? ['--sandbox', options.sandbox] : []),
      ...(options.profile ? ['--profile', options.profile] : []),
      ...(options.installOnly ? ['--install-only'] : []),
      ...(options.json ? ['--json'] : []),
    ])
  }
  if (
    options.checks !== undefined
    && /^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(source)
    && options.profile === undefined
  ) {
    return (await import('./install-verify-cli.js')).installVerifyCommand([
      source,
      '--checks',
      options.checks,
      ...(options.json ? ['--json'] : []),
    ])
  }
  let admissionCheckSummary: unknown
  if (
    options.checks !== undefined
    && !options.dryRun
    && /^(?:dsh-plugin|skill|mcp|cli):user\/added\/[a-f0-9]{24}$/.test(source)
  ) {
    const { checkUserEntryInstallations } = await import('../create/user-entry-install-check.js')
    const [checked] = await checkUserEntryInstallations([source], undefined, undefined, {
      force: true,
      checks: await readEntryChecks(options.checks),
    })
    admissionCheckSummary = checked
    if (!checked || checked.check.status !== 'passed') {
      throw new Error(`3-stage admission check failed for ${source}: ${checked?.check.reason ?? 'verification failed'}`)
    }
  }
  let entry: CatalogUnitEntry | undefined
  let officialEntry: CatalogUnitEntry | undefined
  let systemLayerRecord: SystemLayerInstallRecord | undefined
  let userOverride: UserInstallOverrideRow | undefined
  let resolvedSource = source
  let entryRequest: ReturnType<typeof entryInstallRequest> | undefined
  let generatedOptions: Partial<Pick<InstallOptions, 'type' | 'generatedPythonArtifact' | 'pythonGrant' | 'pythonWheelLock' | 'generatedSkillArtifact' | 'generatedPluginArtifact' | 'generatedMcpArtifact'>> = {}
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
    if (entry.install === undefined && /^(?:dsh-plugin|skill|mcp|cli):user\/added\/[a-f0-9]{24}$/.test(entry.id)) {
      const {loadUserInventory} = await import('../../core/catalog/user-inventory.js')
      const row = (await loadUserInventory()).entries.find(item => item.id === entry!.id)
      if (row !== undefined) {
        if (entry.type === 'cli' && row.stableId.startsWith('paper-python:')) {
          const {pythonArtifact,pythonArtifactLock,pythonSource}=await import('../create/generated-python-install.js')
          const artifact=pythonArtifact(row)
          resolvedSource=pythonSource(artifact)
          const {defaultUserInventoryRoot}=await import('../../core/catalog/user-inventory.js')
          const lock=await pythonArtifactLock(artifact,{row,root:defaultUserInventoryRoot()})
          const {pythonGrant}=await import('../create/python-grants.js')
          const grant=await pythonGrant(row)
          generatedOptions={type:'cli',generatedPythonArtifact:artifact,...(grant?{pythonGrant:grant}:{}),...(lock?{pythonWheelLock:lock}:{})}
          generatedEntry=true
        } else if (entry.type === 'dsh-plugin') {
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
    const isAutoDemotedOfficialFormal = officialEntry.trust === 'formal'
      && userOverride?.trust === 'candidate'
      && userOverride?.autoDemoted === true
    if (entry.trust === 'candidate' && !isAutoDemotedOfficialFormal && !options.allowUnreviewed && !options.dryRun) {
      throw new Error(`this component is currently candidate (official=${officialEntry.trust}, user=${userOverride?.trust ?? 'none'}); inspect with 'sagemed-cli install repair status ${entry.id}', repair locally with 'sagemed-cli install repair run ${entry.id}' (or 'sagemed-cli-dev repair run ${entry.id}'), or repeat with --allow-unreviewed`)
    }
  }
  const hasExplicitCliOverrides = options.skill !== undefined || options.bin !== undefined || options.asset !== undefined
    || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined
    || options.stripComponents !== undefined || options.serverName !== undefined
    || options.headerEnvs.length > 0 || options.headerPrefixes.length > 0
  const savedUserSpec = userOverride?.install
  const hasUsableUserFallback = savedUserSpec !== undefined && Object.keys(savedUserSpec).length > 0
  const trySystemFirst = entry === undefined || generatedEntry
    || (!hasExplicitCliOverrides && (systemLayerRecord?.systemReady === true || !hasUsableUserFallback))
  const catalogMcpTool = resolveCatalogMcpToolName(entry)

  const missingRequiredEnvRefs = findMissingRequiredEnvRefs(entry)
  const deferCredentialGatedStartup = shouldDeferCredentialGatedStartup({
    dryRun: options.dryRun,
    installOnly: options.installOnly,
    entry,
    pluginSpecSpecifier: systemLayerRecord?.pluginSpecSpecifier ?? undefined,
    resolvedSource,
    missingEnvRefs: missingRequiredEnvRefs,
  })

  const explicitOverrideSpec: UserInstallOverrideSpec | undefined = hasExplicitCliOverrides
    ? {
        ...(savedUserSpec ?? {}),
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
    : savedUserSpec

  const buildInstallCall = (layer: 'system' | 'user', sandboxDshHome: string | undefined, savedSpec?: UserInstallOverrideSpec) =>
    buildEntryInstallOptions({
      resolvedSource,
      layer,
      entry,
      officialEntry,
      entryRequest,
      savedSpec,
      cliFlags: {
        type: options.types[0],
        profile: options.profile,
        skill: options.skill,
        bin: options.bin,
        asset: options.asset,
        entrypoint: options.entrypoint,
        version: options.version,
        sha256: options.sha256,
        stripComponents: options.stripComponents,
        serverName: options.serverName,
        headerEnvs: options.headerEnvs,
        headerPrefixes: options.headerPrefixes,
        installOnly: options.installOnly,
        dryRun: options.dryRun,
        noUserPath: options.noUserPath,
        allowUnreviewed: options.allowUnreviewed,
      },
      generatedOptions,
      generatedEntry,
      userOverrideTrust: userOverride?.trust,
      allowCatalogOverride: layer !== 'system' || hasExplicitCliOverrides,
      deferCredentialGatedStartup,
      sandboxDshHome,
      emitProgressStderr: true,
    })

  let installLayer: 'system' | 'user-fallback' | 'user-explicit' = hasExplicitCliOverrides ? 'user-explicit' : (trySystemFirst ? 'system' : 'user-fallback')
  let systemLayerFailure: string | undefined
  let activeVerificationMode: 'installation' | 'startup' = (options.installOnly || deferCredentialGatedStartup) ? 'installation' : 'startup'
  let finalTargetSource = resolvedSource
  const canAutoDemote = !options.dryRun && !generatedEntry && officialEntry !== undefined && officialEntry.trust === 'formal' && process.env.DSH_MED_DISABLE_AUTO_DEMOTE !== '1'

  let adhocContractReport: AdhocContractCheckReport | undefined
  const attachAdhocChecks = options.checks !== undefined && admissionCheckSummary === undefined
  const runCall = (layer: InstallReceiptLayer, call: ReturnType<typeof buildInstallCall>) =>
    runStagedInstallAndVerify({
      entryId: entry?.id ?? call.targetSource,
      targetSource: call.targetSource,
      installOptions: call.installOptions,
      layer,
      verificationMode: call.verificationMode,
      credentialGatedStartupDeferred: deferCredentialGatedStartup,
      missingEnvRefs: missingRequiredEnvRefs,
      contractCheck: attachAdhocChecks
        ? async ({ outcome: stageOutcome, installedPath }) => {
            adhocContractReport = await runAdhocContractCheck({
              checksPath: options.checks!,
              entryId: entry?.id ?? call.targetSource,
              type: stageOutcome.plan.type,
              installedPath,
              role: entry?.harness?.role,
              harness: entry?.harness,
            })
            return {
              passed: adhocContractReport.passed,
              value: adhocContractReport,
              ...(adhocContractReport.passed
                ? {}
                : {
                    detail:
                      adhocContractReport.runtime.diagnostic
                      ?? adhocContractReport.integration?.diagnostic
                      ?? 'Stage 3 independent contract verification failed',
                  }),
            }
          }
        : undefined,
    })

  const sandboxRun = await withInstallSandbox(options.sandbox, options.dryRun, async sandboxDshHome => {
    let verified!: StagedInstallAndVerifyResult<AdhocContractCheckReport>
    if (trySystemFirst) {
      const sysCall = buildInstallCall('system', sandboxDshHome)
      activeVerificationMode = sysCall.verificationMode
      finalTargetSource = sysCall.targetSource
      try {
        verified = await runCall('system', sysCall)
        if (!options.dryRun && !generatedEntry && officialEntry && verified.outcome.status !== 'installed' && verified.outcome.status !== 'configure' && hasUsableUserFallback) {
          systemLayerFailure = redactInstallDiagnostic(verified.outcome.error ?? `system-layer install returned ${verified.outcome.status}`)
          const userCall = buildInstallCall('user', sandboxDshHome, savedUserSpec)
          activeVerificationMode = userCall.verificationMode
          finalTargetSource = userCall.targetSource
          installLayer = 'user-fallback'
          verified = await runCall('user', userCall)
        }
      } catch (error) {
        const message = redactInstallDiagnostic(error)
        if (!options.dryRun && !generatedEntry && officialEntry && hasUsableUserFallback && !/already exists/i.test(message)) {
          systemLayerFailure = message
          const userCall = buildInstallCall('user', sandboxDshHome, savedUserSpec)
          activeVerificationMode = userCall.verificationMode
          finalTargetSource = userCall.targetSource
          installLayer = 'user-fallback'
          try {
            verified = await runCall('user', userCall)
          } catch (fallbackError) {
            const fallbackMsg = redactInstallDiagnostic(fallbackError)
            if (canAutoDemote && !/already exists/i.test(fallbackMsg) && !isTransientInstallFailure(fallbackMsg)) {
              const demoted = await recordUserInstallDemotion({
                entry: officialEntry!,
                officialTrust: officialEntry!.trust,
                reason: `system failed (${systemLayerFailure.slice(0, 250)}); user fallback failed: ${fallbackMsg.slice(0, 250)}`,
                qa: {
                  layer: 'user',
                  status: 'failed',
                  observedAt: new Date().toISOString(),
                  verificationMode: activeVerificationMode,
                  installation: 'failed',
                  activation: 'not-run',
                  startup: 'not-run',
                  error: fallbackMsg,
                },
                install: savedUserSpec,
                incrementAttempt: true,
                autoDemoted: true,
              }).catch(() => undefined)
              if (demoted) {
                throw new Error(`${fallbackMsg} (demoted to candidate in ${demoted.path}; run 'sagemed-cli install repair run ${officialEntry!.id}' or 'sagemed-cli-dev repair run ${officialEntry!.id}' to iteratively repair and restore formal)`)
              }
            }
            throw fallbackError
          }
        } else {
          if (canAutoDemote && !/already exists/i.test(message)) {
            if (isTransientInstallFailure(message)) {
              process.stderr.write(`warning: transient network/timeout failure for ${officialEntry!.id}; official formal status preserved — retry directly\n`)
            } else {
              const demoted = await recordUserInstallDemotion({
                entry: officialEntry!,
                officialTrust: officialEntry!.trust,
                reason: `system-layer install failed: ${message.slice(0, 400)}`,
                qa: {
                  layer: 'system',
                  status: 'failed',
                  observedAt: new Date().toISOString(),
                  verificationMode: activeVerificationMode,
                  installation: 'failed',
                  activation: 'not-run',
                  startup: 'not-run',
                  error: message,
                },
                incrementAttempt: true,
                autoDemoted: true,
              }).catch(() => undefined)
              if (demoted) {
                throw new Error(`${message} (demoted to candidate in ${demoted.path}; run 'sagemed-cli install repair run ${officialEntry!.id}' or 'sagemed-cli-dev repair run ${officialEntry!.id}' to iteratively repair and restore formal)`)
              }
            }
          }
          throw error
        }
      }
    } else {
      const userCall = buildInstallCall('user', sandboxDshHome, savedUserSpec)
      activeVerificationMode = userCall.verificationMode
      finalTargetSource = userCall.targetSource
      try {
        verified = await runCall('user', userCall)
      } catch (error) {
        const message = redactInstallDiagnostic(error)
        if (canAutoDemote && !/already exists/i.test(message)) {
          if (isTransientInstallFailure(message)) {
            process.stderr.write(`warning: transient network/timeout failure for ${officialEntry!.id}; official formal status preserved — retry directly\n`)
          } else {
            const demoted = await recordUserInstallDemotion({
              entry: officialEntry!,
              officialTrust: officialEntry!.trust,
              reason: `user-layer install failed: ${message.slice(0, 400)}`,
              qa: {
                layer: 'user',
                status: 'failed',
                observedAt: new Date().toISOString(),
                verificationMode: activeVerificationMode,
                installation: 'failed',
                activation: 'not-run',
                startup: 'not-run',
                error: message,
              },
              ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
              incrementAttempt: true,
              autoDemoted: true,
            }).catch(() => undefined)
            if (demoted) {
              throw new Error(`${message} (demoted to candidate in ${demoted.path}; run 'sagemed-cli install repair run ${officialEntry!.id}' or 'sagemed-cli-dev repair run ${officialEntry!.id}' to iteratively repair and restore formal)`)
            }
          }
        }
        throw error
      }
    }
    return verified
  })
  const { outcome, qa, transientFailure: stagedTransientFailure, stageSummary } = sandboxRun.value
  if (adhocContractReport !== undefined && !adhocContractReport.passed) {
    process.exitCode = 2
  }

  let autoDemoted = false
  let autoPromoted = false
  let transientFailure = false
  let updatedUserOverride: UserInstallOverrideRow | undefined = userOverride
  if (!options.dryRun && !generatedEntry && officialEntry && entry) {
    if (outcome.status !== 'installed' && outcome.status !== 'configure') {
      if (stagedTransientFailure) {
        transientFailure = true
      } else if (canAutoDemote) {
        const redactedOutcomeError = qa.error ?? redactInstallDiagnostic(outcome.error ?? 'verification did not pass')
        const reason = systemLayerFailure
          ? `system install failed (${systemLayerFailure.slice(0, 250)}); user fallback returned ${outcome.status}: ${redactedOutcomeError.slice(0, 250)}`
          : `install returned ${outcome.status}: ${redactedOutcomeError.slice(0, 400)}`
        const demoted = await recordUserInstallDemotion({
          entry: officialEntry,
          officialTrust: officialEntry.trust,
          reason,
          qa,
          ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
          incrementAttempt: true,
          autoDemoted: true,
        })
        updatedUserOverride = demoted.row
        autoDemoted = true
      }
    } else if (outcome.status === 'installed' && isPassingUserInstallQa(qa) && (installLayer !== 'system' || userOverride?.trust === 'candidate')) {
      const wasCandidate = userOverride?.trust === 'candidate'
      const promoted = await recordUserInstallPromotion({
        entry: officialEntry,
        officialTrust: officialEntry.trust,
        reason: installLayer === 'user-fallback' ? 'user-layer local fallback installation verified' : 'local installation verified and restored to formal',
        qa,
        ...(explicitOverrideSpec === undefined ? {} : { install: explicitOverrideSpec }),
        action: 'promote',
      })
      updatedUserOverride = promoted.row
      if (wasCandidate) autoPromoted = true
    }
  }
  const effectiveTrust = updatedUserOverride?.trust ?? entry?.trust
  const support = entry === undefined ? undefined : loadEntrySupport(entry)
  const repairGuidance = !options.dryRun && entry !== undefined && (autoDemoted || (outcome.status !== 'installed' && outcome.status !== 'configure' && !transientFailure))
    ? {
        inspectCommand: `sagemed-cli install repair status ${entry.id} --json`,
        verifyCommand: `sagemed-cli install verify ${entry.id} --json`,
        demoteCommand: `sagemed-cli install repair demote ${entry.id} --reason "<failure reason>"`,
        repairCommand: `sagemed-cli install repair run ${entry.id} --profile default`,
        userOverridesPath: defaultUserInstallOverridesPath(),
      }
    : undefined
  if (options.json) process.stdout.write(`${JSON.stringify(entry === undefined ? {
    ...outcome,
    ...(adhocContractReport === undefined ? {} : { stageSummary, contractCheck: adhocContractReport }),
  } : { ...outcome,
    installLayer,
    ...(sandboxRun.sandboxCleaned ? { sandboxCleaned: true } : {}),
    ...(admissionCheckSummary === undefined ? {} : { admissionCheck: admissionCheckSummary }),
    ...(adhocContractReport === undefined ? {} : { stageSummary, contractCheck: adhocContractReport }),
    ...(deferCredentialGatedStartup && outcome.status === 'installed' ? { credentialGatedStartupDeferred: true, missingRequiredEnvRefs } : {}),
    ...(transientFailure ? { transientFailure: true } : {}),
    ...(autoDemoted ? { autoDemotedToCandidate: true, demotedToCandidate: true } : {}),
    ...(autoPromoted ? { autoPromotedToFormal: true } : {}),
    ...(systemLayerFailure === undefined ? {} : { systemLayerFailure }),
    ...(systemLayerRecord === undefined ? {} : { systemLayer: systemLayerRecord }),
    ...(support === undefined ? {} : { configuration: support.configuration, configurationGuidance: configurationGuidance(support.configuration) }),
    ...(repairGuidance === undefined ? {} : { repairGuidance }),
    ...(updatedUserOverride === undefined ? {} : { userInstallOverride: { ...updatedUserOverride, install: updatedUserOverride.install ?? null, overridesPath: defaultUserInstallOverridesPath() } }),
    entry: {
      id: entry.id,
      provider: entry.provider,
      officialTrust: officialEntry?.trust ?? entry.trust,
      effectiveTrust: effectiveTrust ?? entry.trust,
      trust: effectiveTrust ?? entry.trust,
      installSource: finalTargetSource,
      ...(entry.install?.requiredEnvRefs?.length ? { requiredEnvRefs: entry.install.requiredEnvRefs } : {}),
      ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
      ...(options.dryRun ? { source: { repository: entry.source.repository, revision: entry.source.revision } } : {}),
      ...(support === undefined ? {} : { installationObservation: support.installationObservation }),
    },
  }, null, 2)}\n`)
  else {
    if (entry !== undefined) process.stdout.write(`entry: ${entry.id}\nprovider: ${entry.provider}\nlayer: ${installLayer} (official=${officialEntry?.trust}, effective=${effectiveTrust})\n`)
    if (systemLayerFailure !== undefined) process.stdout.write(`system-fallback-reason: ${systemLayerFailure}\n`)
    if (entry?.install?.requiredEnvRefs?.length) process.stdout.write(`required-api-env: ${entry.install.requiredEnvRefs.join(', ')}\n`)
    if (deferCredentialGatedStartup && outcome.status === 'installed') {
      process.stdout.write(`startup: requires-credentials (missing: ${missingRequiredEnvRefs.join(', ')}) — installed and activated locally; configure these env vars before invoking at runtime\n`)
    }
    if (updatedUserOverride !== undefined) process.stdout.write(`user-override: trust=${updatedUserOverride.trust} (official=${updatedUserOverride.officialTrust}; file=${defaultUserInstallOverridesPath()})\n`)
    process.stdout.write(`${outcome.status}: ${outcome.plan.type} ${outcome.plan.resolvedSource}\n`)
    if (outcome.plan.profile !== undefined) process.stdout.write(`profile: ${outcome.plan.profile}\n`)
    if (outcome.installedPath !== undefined) process.stdout.write(`installed: ${outcome.installedPath}\n`)
    if (outcome.installationId !== undefined) process.stdout.write(`installation-id: ${outcome.installationId}\n`)
    if (outcome.stages !== undefined) process.stdout.write(`verification: installation=${outcome.stages.installation.status}; activation=${outcome.stages.activation.status}; startup=${outcome.stages.startup.status}; business=${outcome.stages.business.status}${adhocContractReport ? `; contract=${stageSummary.stage3_contract}` : ''}\n`)
    if (outcome.status === 'configure' && outcome.error !== undefined) process.stdout.write(`configuration-required: ${outcome.error}\n`)
    if (autoDemoted) {
      process.stderr.write(`demoted: ${entry!.id} marked candidate in ${defaultUserInstallOverridesPath()}\n`)
      process.stderr.write(`repair: sagemed-cli install repair run ${entry!.id} (alias: sagemed-cli-dev repair run ${entry!.id})\n`)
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
