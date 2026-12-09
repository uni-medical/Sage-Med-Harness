// LOCKED: false
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { entryInstallRequest, findEntry, isEntryId } from '../../core/catalog/entry-index.js'
import type { CatalogUnitEntry } from '../../core/catalog/entry-index.js'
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
    else if (['--type', '--profile', '--skill', '--bin', '--asset', '--entrypoint', '--version', '--sha256', '--strip-components', '--server-name', '--header-env', '--header-prefix'].includes(option)) {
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
    for (const k of ['profile', 'skill', 'bin', 'asset', 'entrypoint', 'version', 'sha256', 'stripComponents', 'serverName'] as const) if (options[k] !== undefined) throw new Error(`install ${options.list ? '--list' : '--status'} does not take --${k.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`)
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
  let resolvedSource = source
  let entryRequest: ReturnType<typeof entryInstallRequest> | undefined
  let generatedOptions: Record<string, unknown> = {}
  let generatedEntry = false
  if (isEntryId(source)) {
    const {loadCliEntryIndex} = await import('../../core/catalog/cli-inventory.js')
    const index = await loadCliEntryIndex()
    entry = findEntry(index, source)
    if (entry === undefined) {
      const repository = source.slice(source.indexOf(':') + 1).split('/').slice(0, 2).join('/')
      const reason = excludedRepositoryReason(repository)
      throw new Error(reason === undefined ? `Entry not found: ${source}` : `Entry excluded from active catalog: ${source}. ${reason}`)
    }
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
      entryRequest = entryInstallRequest(entry)
      resolvedSource = entryRequest.source
    }
    if (entry.trust === 'candidate' && !options.allowUnreviewed && !options.dryRun) {
      throw new Error('this component is not in the reviewed catalog; inspect the dry-run plan, then repeat with --allow-unreviewed to install it')
    }
  }
  const serverName = options.serverName ?? entryRequest?.serverName
  const headerBindings = remoteHeaderBindings(options)
  const catalogMcpTool = entry?.type === 'mcp' && entry.sourceName !== undefined
    && (/^[A-Za-z0-9_-]{1,80}$/.test(entry.sourceName) || isOmicverseRegistryEntry(entry) || isFhirDslEntry(entry)) ? entry.sourceName : undefined
  const outcome = await installComponent(resolvedSource, {
    ...generatedOptions,
    ...(options.types[0] === undefined && entryRequest === undefined ? {} : { type: options.types[0] ?? entryRequest!.type }),
    ...(options.profile === undefined && entryRequest?.profile === undefined ? {} : { profile: options.profile ?? entryRequest!.profile }),
    ...(options.skill === undefined ? {} : { skill: options.skill }),
    ...(options.bin === undefined ? {} : { bin: options.bin }),
    ...(options.asset === undefined ? {} : { asset: options.asset }),
    ...(options.entrypoint === undefined ? {} : { entrypoint: options.entrypoint }),
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.sha256 === undefined ? {} : { sha256: options.sha256 }),
    ...(options.stripComponents === undefined ? {} : { stripComponents: options.stripComponents }),
    ...(serverName === undefined ? {} : { serverName }),
    ...(entryRequest?.mcpToolSelection === undefined ? {} : { mcpToolSelection: entryRequest.mcpToolSelection }),
    ...(entryRequest?.mcpExpectedTool === undefined ? {} : { mcpExpectedTool: entryRequest.mcpExpectedTool }),
    ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
    ...(headerBindings === undefined ? {} : { headerBindings }),
    dryRun: options.dryRun,
    ...(process.env.SAGEMED_INSTALL_BUDGET_MS === undefined ? {} : { budgetMs: Number(process.env.SAGEMED_INSTALL_BUDGET_MS) }),
    ...(process.env.SAGEMED_INSTALL_PROGRESS !== '1' ? {} : {
      progress: ({ phase }) => { process.stderr.write(`${JSON.stringify({ installProgress: phase })}\n`) },
    }),
    verificationMode: options.installOnly ? 'installation' : 'startup',
    allowUnreviewed: options.allowUnreviewed || (generatedEntry && entry?.trust === 'formal'),
    ...(entry === undefined ? {} : { entryTrust: entry.trust }),
    configureUserPath: !options.noUserPath,
    ...(options.noUserPath ? {dshHome: resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'))} : {}),
  })
  const support = entry === undefined ? undefined : loadEntrySupport(entry)
  if (options.json) process.stdout.write(`${JSON.stringify(entry === undefined ? outcome : { ...outcome,
    ...(support === undefined ? {} : { configuration: support.configuration, configurationGuidance: configurationGuidance(support.configuration) }),
    entry: { id: entry.id, provider: entry.provider, installSource: entryRequest?.source ?? resolvedSource,
      ...(catalogMcpTool === undefined ? {} : { catalogMcpTool }),
      ...(options.dryRun ? { source: { repository: entry.source.repository, revision: entry.source.revision } } : {}),
      ...(support === undefined ? {} : { installationObservation: support.installationObservation }) },
  }, null, 2)}\n`)
  else {
    if (entry !== undefined) process.stdout.write(`entry: ${entry.id}\nprovider: ${entry.provider}\n`)
    process.stdout.write(`${outcome.status}: ${outcome.plan.type} ${outcome.plan.resolvedSource}\n`)
    if (outcome.plan.profile !== undefined) process.stdout.write(`profile: ${outcome.plan.profile}\n`)
    if (outcome.installedPath !== undefined) process.stdout.write(`installed: ${outcome.installedPath}\n`)
    if (outcome.installationId !== undefined) process.stdout.write(`installation-id: ${outcome.installationId}\n`)
    if (outcome.stages !== undefined) process.stdout.write(`verification: installation=${outcome.stages.installation.status}; activation=${outcome.stages.activation.status}; startup=${outcome.stages.startup.status}; business=${outcome.stages.business.status}\n`)
    if (outcome.status === 'configure' && outcome.error !== undefined) process.stdout.write(`configuration-required: ${outcome.error}\n`)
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
  if (options.types.length > 0 || options.profile !== undefined || options.skill !== undefined || options.bin !== undefined || options.asset !== undefined || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined || options.serverName !== undefined || options.headerEnvs.length > 0 || options.headerPrefixes.length > 0 || options.installOnly || options.allowUnreviewed || options.list || options.status !== undefined) {
    throw new Error('uninstall only accepts --dry-run and --json')
  }
  const outcome = await uninstallComponent(id, { dryRun: options.dryRun })
  if (options.json) process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`)
  else {
    process.stdout.write(`${outcome.status}: ${outcome.type} ${outcome.installationId}\n`)
    for (const action of outcome.actions) process.stdout.write(`  - ${action}\n`)
  }
}
