// LOCKED: false

import { generatedMcpDsh } from '../../../commands/create/generated-mcp-install.js'
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { pythonProviderEnvironment, pythonNoProxyExpression } from '../runtime/provider-process-environment.js'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isIP } from 'node:net'
import { parse, Scalar, stringify } from 'yaml'
import { dshArgv, npmArgv, run } from '../../shared/process.js'
import { isLocalMcpEnvReference } from '../../../dev-commands/forge/ecosystem/pipeline-fields.js'
import { reviewedNodeSourceEntrypoint } from '../runtime/node-source-entrypoints.js'
import { reviewedAutosearchMcpSdk1, reviewedDeepCellLayout, reviewedGithubPythonCompatibilityRequirements, reviewedPubmedSearchSdk1 } from '../runtime/python-source-dependencies.js'
import { reviewedToolUniverseDataPlan } from '../adapters/tooluniverse-local-data.js'
import { toolUniverseExpert, validToolUniverseExpertPort } from '../adapters/tooluniverse-expert.js'
import { isReviewedPubmedMcpPublicLaunch } from '../adapters/pubmed-mcp-runtime.js'
import { tuConnectedSelectionName } from '../adapters/tooluniverse-connected-runtime.js'
import { repairLegacyFastMcpSlimOverlap } from '../runtime/python-fastmcp-overlap.js'
import { medicalMcpsPredecessorPaths } from '../runtime/python-mcp-native-object.js'
import { prepareAppleHealthDuckDbQueries } from '../runtime/apple-health-duckdb-queries.js'
import { PDB_MCP, preparePdbMcpSource } from '../runtime/pdb-mcp-source.js'
import { OPEN_GENES_MCP, prepareOpenGenesMcpSource } from '../runtime/opengenes-mcp-source.js'
import { APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'
import { appleHealthClickHouseQueryPolicy, isFixedAppleHealthClickHouse } from '../runtime/apple-health-clickhouse-queries.js'
import { toolUniverseCensusPackageEnvironment } from '../adapters/tooluniverse-census-runtime.js'
import { prepareToolUniverseOxoConfig } from '../adapters/tooluniverse-oxo-runtime.js'
import { reviewedFhirHydrantArtifact } from '../adapters/fhirhydrant-runtime.js'
import { oathCompactEnvironment } from '../adapters/oath-mcp-runtime.js'
import { BIOMCP_R_MIRROR, isReviewedBiomcpSqliteLaunch, reviewedBiomcpAnalysisLaunch, reviewedBiomcpRMirrorPath } from '../adapters/biomcp-analysis-runtime.js'
import { isReviewedPaperSearchAcmRuntime } from '../adapters/paper-search-runtime.js'
import { PAPER_SEARCH_MCP_REQUIREMENT, reviewedPaperSearchArtifact } from '../runtime/pypi-mcp-compatibility.js'
import { isMedicalTerminologiesSnomedArtifact, isMedicalTerminologiesSnomedTool, isReviewedPancrePalFulltextLaunch, MEDICAL_TERMINOLOGIES_SNOMED } from './mcp-source-entrypoints.js'
import { ExistingMcpIdentity, InstallOptions, InstallPlan, McpToolSelectionState, PreparedMcp, RemoteMcpLookup, RemoteMcpResolution, SmitheryRequiredConfig } from './types.js'
import { HTTP_HEADER_NAME, LEGACY_FASTMCP_IMPORT, PYTHON_SOURCE_MCP_LAUNCHER, SAFE_COMMAND, USER_AGENT, boundedJson, composedDshRows, dshEnvironment, dshHome, ensureManagedDirectory, installationId, missingNativeBinding, missingNodePackageName, parseRemoteHeaderRefs, providerEnvironment, providerTreeIntegrity, publishPreparedDirectory, readInstallationReceipt, rejectRemoteEndpointSuffix, replaceTextFile, safeProfile, slug, validateRemoteHeaderBindings, validateReviewedSourceTree, withInstallStateLock } from './shared.js'
import { assertPythonImportSyntax, ensureVenvPip, fastMcpStandalonePinForError, hasFastMcpOnDisk, hasLegacyFastMcp, hasStandaloneFastMcpPackage, hasWorkingStandaloneFastMcp, isFastMcpIncompatibility, isPythonStdioMcp, isStandaloneFastMcpFailure, isolatedVenvCwd, legacyFastMcpResolutionRequirements, missingPythonModuleSpec, probeStdioMcpToolsOrConfigure, providerVenvEnvironment, pydanticAiPinForError, pythonCommand, pythonCompatibilityConstraints, pythonProxyRequirements, requiresModernStandaloneFastMcp, venvPipCommand, venvPython, venvSitePackages, verifyGithubPythonReceipt, verifyProxyWheel } from './python.js'
import { checkoutReviewedGithubSource } from './github.js'

export function smitheryName(input: string): string | undefined {
  if (input.startsWith('smithery:')) return input.slice('smithery:'.length)
  try {
    const url = new URL(input)
    if (url.hostname.toLowerCase() !== 'smithery.ai') return undefined
    const marker = '/server/'
    const index = url.pathname.indexOf(marker)
    return index === -1 ? undefined : decodeURIComponent(url.pathname.slice(index + marker.length))
  } catch {
    return undefined
  }
}

function mcpServerName(qualifiedName: string): string {
  const raw = qualifiedName.replace(/^@/, '').replace(/-(?:mcp-server|server|mcp)$/, '')
  const identity = createHash('sha256').update(qualifiedName.toLowerCase()).digest('hex').slice(0, 8)
  return `${slug(raw).slice(0, 39)}-${identity}`
}

function directRemoteMcp(input: string, options: InstallOptions): RemoteMcpResolution | undefined {
  const explicit = input.startsWith('mcp+https://')
  const raw = explicit ? input.slice('mcp+'.length) : input
  if (!raw.startsWith('https://')) return undefined
  const endpoint = new URL(raw)
  if (endpoint.username !== '' || endpoint.password !== '') throw new Error('remote MCP endpoint must not contain URL credentials')
  if (isPrivateMcpHost(endpoint.hostname)) throw new Error('remote MCP endpoint must not target localhost or a private network address')
  const sourceServerNames = explicit ? endpoint.searchParams.getAll('serverName') : []
  const sourceHeaderRefsValues = explicit ? endpoint.searchParams.getAll('headerRefs') : []
  const sourceEnvRefs = explicit ? endpoint.searchParams.getAll('envRefs') : []
  if (sourceServerNames.length > 1 || sourceHeaderRefsValues.length > 1) throw new Error('remote MCP source contains duplicate installation control fields')
  if (sourceEnvRefs.length > 0) throw new Error('remote MCP envRefs are unsupported; use headerRefs or --header-env')
  const sourceServerName = sourceServerNames[0]
  const sourceHeaderRefs = sourceHeaderRefsValues[0]
  if (explicit) {
    endpoint.searchParams.delete('serverName')
    endpoint.searchParams.delete('headerRefs')
  }
  rejectRemoteEndpointSuffix(endpoint)
  if (options.serverName !== undefined && sourceServerName !== undefined) throw new Error('remote MCP server name must be provided either in the source or CLI options, not both')
  const requestedServerName = options.serverName ?? sourceServerName
  if (requestedServerName === undefined) throw new Error('remote MCP installation requires --server-name <name> or ?serverName=<name>')
  const serverName = requestedServerName.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) throw new Error('remote MCP server name is invalid')
  const sourceBindings = sourceHeaderRefs === undefined ? [] : parseRemoteHeaderRefs(sourceHeaderRefs)
  const optionBindings = options.headerBindings ?? []
  if (sourceHeaderRefs !== undefined && optionBindings.length > 0) throw new Error('remote MCP header bindings must be provided either in the source or CLI options, not both')
  return {
    kind: 'remote',
    sourceKind: 'https',
    serverName,
    url: endpoint.toString(),
    headerBindings: validateRemoteHeaderBindings(sourceBindings.length > 0 ? sourceBindings : optionBindings),
    requiredHeaders: [],
    requiredQueryParameters: [],
    authenticationRequired: false,
  }
}

function smitheryRequiredConfig(connection: Record<string, unknown> | undefined): SmitheryRequiredConfig[] {
  const schema = connection?.configSchema
  if (schema === undefined || schema === null) return []
  if (typeof schema !== 'object' || Array.isArray(schema)) throw new Error('Smithery returned an invalid MCP configSchema')
  const record = schema as Record<string, unknown>
  if (record.required !== undefined && (!Array.isArray(record.required) || record.required.some(value => typeof value !== 'string' || value.trim() === ''))) {
    throw new Error('Smithery returned an invalid MCP configSchema.required')
  }
  const required = (record.required ?? []) as string[]
  if (new Set(required).size !== required.length) throw new Error('Smithery returned duplicate MCP configSchema.required fields')
  if (record.properties !== undefined && (record.properties === null || typeof record.properties !== 'object' || Array.isArray(record.properties))) {
    throw new Error('Smithery returned an invalid MCP configSchema.properties')
  }
  const properties = (record.properties ?? {}) as Record<string, unknown>
  return required.map(name => {
    const property = properties[name]
    if (property === null || typeof property !== 'object' || Array.isArray(property)) throw new Error('Smithery returned an invalid required MCP config property')
    const source = (property as Record<string, unknown>)['x-from']
    if (source === undefined || source === null) return { location: 'query', target: name }
    if (typeof source !== 'object' || Array.isArray(source)) throw new Error('Smithery returned an invalid MCP config x-from value')
    const sourceRecord = source as Record<string, unknown>
    if (sourceRecord.header !== undefined) {
      if (typeof sourceRecord.header !== 'string' || !HTTP_HEADER_NAME.test(sourceRecord.header)) throw new Error('Smithery returned an invalid MCP config header')
      if (sourceRecord.query !== undefined) throw new Error('Smithery MCP config cannot map one field to both a header and query')
      return { location: 'header', target: sourceRecord.header }
    }
    if (sourceRecord.query !== undefined && (typeof sourceRecord.query !== 'string' || sourceRecord.query.trim() === '')) throw new Error('Smithery returned an invalid MCP config query field')
    return { location: 'query', target: typeof sourceRecord.query === 'string' ? sourceRecord.query : name }
  })
}

export async function validateRemoteMcpHost(endpoint: URL, lookup: RemoteMcpLookup | undefined, provider: string): Promise<void> {
  if (isPrivateMcpHost(endpoint.hostname)) throw new Error(`${provider} MCP endpoint must not target localhost or a private network address`)
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (isIP(hostname) !== 0) return
  let addresses: readonly string[]
  try {
    addresses = await (lookup ?? (async value => (await dnsLookup(value, { all: true, verbatim: true })).map(row => row.address)))(hostname)
  } catch {
    throw new Error(`${provider} MCP endpoint hostname could not be resolved safely`)
  }
  if (addresses.length === 0 || addresses.some(address => isIP(address) === 0 || isPrivateMcpHost(address))) {
    throw new Error(`${provider} MCP endpoint hostname resolves to a private or invalid network address`)
  }
}

export async function resolveMcp(input: string, fetcher: typeof fetch, options: InstallOptions): Promise<RemoteMcpResolution> {
  const direct = directRemoteMcp(input, options)
  if (direct !== undefined) {
    await validateRemoteMcpHost(new URL(direct.url), options.lookup, 'remote')
    return direct
  }
  const qualifiedName = smitheryName(input)?.trim()
  if (qualifiedName === undefined || !/^[A-Za-z0-9@_.-]+(?:\/[A-Za-z0-9@_.-]+)?$/.test(qualifiedName)) throw new Error('remote MCP installation requires smithery:<server> or mcp+https://<endpoint>')
  const url = new URL('https://api.smithery.ai')
  url.pathname = `/servers/${encodeURIComponent(qualifiedName)}`
  const response = await fetcher(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Smithery returned HTTP ${response.status}`)
  const body = await boundedJson(response, 'Smithery') as Record<string, unknown>
  const connections = Array.isArray(body.connections) ? body.connections : []
  const connection = connections.find(raw => raw !== null && typeof raw === 'object' && typeof (raw as Record<string, unknown>).type === 'string' && ((raw as Record<string, unknown>).type as string).toLowerCase() === 'http' && typeof (raw as Record<string, unknown>).deploymentUrl === 'string') as Record<string, unknown> | undefined
  const deploymentUrl = connection?.deploymentUrl ?? body.deploymentUrl
  if (typeof deploymentUrl !== 'string') throw new Error('Smithery server does not publish an HTTP endpoint')
  const endpoint = new URL(deploymentUrl)
  if (endpoint.protocol !== 'https:') throw new Error('Smithery MCP endpoint must use HTTPS')
  if (endpoint.username !== '' || endpoint.password !== '') throw new Error('Smithery MCP endpoint must not contain URL credentials')
  rejectRemoteEndpointSuffix(endpoint)
  await validateRemoteMcpHost(endpoint, options.lookup, 'Smithery')
  const required = smitheryRequiredConfig(connection)
  const authenticationRequired = smitherySecurityRequired(body.security) || smitherySecurityRequired(connection?.security)
  const headerBindings = validateRemoteHeaderBindings(options.headerBindings ?? [])
  const serverName = options.serverName ?? mcpServerName(qualifiedName)
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) throw new Error('remote MCP server name is invalid')
  return {
    kind: 'remote',
    sourceKind: 'smithery',
    qualifiedName,
    serverName,
    url: endpoint.toString(),
    headerBindings,
    requiredHeaders: required.filter(field => field.location === 'header').map(field => field.target),
    requiredQueryParameters: required.filter(field => field.location === 'query').map(field => field.target),
    authenticationRequired,
  }
}

function smitherySecurityRequired(security: unknown): boolean {
  if (security === undefined || security === null) return false
  if (Array.isArray(security)) return security.length > 0
  if (typeof security === 'object') return Object.keys(security).length > 0
  return true
}

function isPrivateMcpHost(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return true
  const family = isIP(hostname)
  if (family === 4) {
    const octets = hostname.split('.').map(Number)
    const [first = 0, second = 0, third = 0] = octets
    return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) || (first === 192 && ((second === 0 && third === 0) || second === 168 || (second === 88 && third === 99) || (second === 0 && third === 2))) || (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) || (first === 203 && second === 0 && third === 113) || (first === 100 && second >= 64 && second <= 127)
  }
  if (family === 6) {
    if (hostname.startsWith('::ffff:')) {
      const tail = hostname.slice('::ffff:'.length)
      if (isIP(tail) === 4) return isPrivateMcpHost(tail)
      const groups = tail.split(':')
      if (groups.length === 2 && groups.every(group => /^[a-f0-9]{1,4}$/.test(group))) {
        const value = Number.parseInt(groups[0]!, 16) * 0x10000 + Number.parseInt(groups[1]!, 16)
        return isPrivateMcpHost(`${value >>> 24}.${value >>> 16 & 255}.${value >>> 8 & 255}.${value & 255}`)
      }
    }
    const groups = hostname.split(':')
    const first = Number.parseInt(groups[0] ?? '', 16)
    const second = Number.parseInt(groups[1] ?? '0', 16)
    const globalUnicast = Number.isInteger(first) && first >= 0x2000 && first <= 0x3fff
    if (!globalUnicast) return true
    // Reject transition, documentation, benchmarking and protocol-assignment
    // ranges even though they sit inside the broad 2000::/3 global-unicast block.
    if (first === 0x2002 || first === 0x3fff) return true
    if (first === 0x2001 && (second <= 0x01ff || second === 0x0db8)) return true
    return false
  }
  return false
}

export function mcpSubcommandFromUsage(text: string): string | undefined {
  if (/Usage:\s*mcp\s+run\b|Missing argument 'file_spec'/i.test(text)) return undefined
  const match = text.match(/\|\s*(run|serve|stdio|mcp)\s{2,}/i) ?? text.match(/^\s*(run|serve|stdio|mcp)\s{2,}[A-Za-z]/m)
  const name = match?.[1]?.toLowerCase()
  return name === undefined || !SAFE_COMMAND.test(name) ? undefined : name
}

export function mcpArgs(plan: InstallPlan): string[] {
  const value = [...new Set([...(plan.details.args ?? []), ...(plan.details.requiredArgs ?? [])])]
  if (value.some(item => typeof item !== 'string' || /[\0\r\n]/.test(item))) throw new Error('MCP plan contains invalid arguments')
  return value
}

/** 数据：显式应用环境引用；算法：NODE_ENV仅接受标准运行模式，不能借此放开其他NODE控制项。 */
export function validateMcpEnvironmentValue(name: string, value: string | undefined): void {
  if (name === toolUniverseExpert.portEnvironment && value !== undefined && !validToolUniverseExpertPort(value)) {
    throw new Error('TOOLUNIVERSE_EXPERT_PORT must be a local TCP port from 1 to 65535')
  }
  if (name === 'NODE_ENV' && value !== undefined && !['production', 'development', 'test'].includes(value)) {
    throw new Error('NODE_ENV must be production, development or test')
  }
}

export function mcpProviderEnvironment(plan: InstallPlan): NodeJS.ProcessEnv {
  const env = isPythonStdioMcp(plan) ? pythonProviderEnvironment() : providerEnvironment()
  env.PYTHONSAFEPATH = '1'
  env.PYTHONNOUSERSITE = '1'
  // Imported source must remain byte-for-byte identical to the reviewed tree.
  // Python otherwise creates __pycache__ beside the selected source on first launch.
  if (plan.details.providerKind === 'github-python') env.PYTHONDONTWRITEBYTECODE = '1'
  for (const name of plan.details.envRefs ?? []) {
    if (!isLocalMcpEnvReference(name)) throw new Error('MCP plan contains an invalid environment reference')
    const value = process.env[name]
    validateMcpEnvironmentValue(name, value)
    if (value !== undefined) env[name] = value
  }
  const name = plan.details.runtimeDirectoryEnv
  const directory = plan.details.runtimeDirectory
  if (name !== undefined) {
    if (directory === undefined || !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) throw new Error('MCP plan contains an invalid runtime directory environment')
    env[name] = directory
  }
  Object.assign(env, toolUniverseCensusPackageEnvironment(plan), oathCompactEnvironment(plan.details), reviewedBiomcpAnalysisLaunch(plan.details)?.environment)
  if (plan.details.providerKind === 'npm' && reviewedFhirHydrantArtifact(plan.details)) env.MCP_TRANSPORT = 'stdio'
  if (isReviewedBiomcpSqliteLaunch(plan.details)) env.DB_TYPE = 'sqlite'
  const rMirror = reviewedBiomcpRMirrorPath(plan.details)
  if (rMirror !== undefined) env[BIOMCP_R_MIRROR.environment] ||= rMirror
  return env
}

export async function prepareMcpRuntimeDirectory(plan: InstallPlan, options: InstallOptions): Promise<void> {
  const runtimeDirectory = plan.details.runtimeDirectory
  if (runtimeDirectory === undefined) return
  const home = resolve(dshHome(options))
  const target = resolve(runtimeDirectory)
  const fromHome = relative(home, target)
  if (fromHome === '' || fromHome === '..' || fromHome.startsWith(`..${sep}`) || resolve(fromHome) === fromHome) throw new Error('MCP runtime directory must stay inside DSH_HOME')
  await mkdir(home, { recursive: true })
  let cursor = home
  for (const part of fromHome.split(sep)) {
    cursor = join(cursor, part)
    const existing = await lstat(cursor).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (existing === undefined) await mkdir(cursor, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    })
    const info = existing ?? await lstat(cursor)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('MCP runtime directory path must not contain a symbolic link or junction')
  }
  const realHome = await realpath(home)
  const realTarget = await realpath(target)
  if (realTarget === realHome || !realTarget.startsWith(`${realHome}${sep}`)) throw new Error('MCP runtime directory resolves outside DSH_HOME')
}

export async function probeNpmMcpOrInstallMissing(
  root: string,
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
  runner: typeof run,
): Promise<{ tools: string[] }> {
  try {
    return await probeStdioMcpToolsOrConfigure(command, args, options)
  } catch (error) {
    const missing = missingNodePackageName(error)
    if (missing !== undefined) {
      const installed = await runner(npmArgv('install', '--ignore-scripts', '--no-save', '--no-audit', '--no-fund', missing), { cwd: root, env: providerEnvironment(), timeoutMs: 300_000 })
      if (installed.exitCode !== 0) throw error
      return await probeStdioMcpToolsOrConfigure(command, args, options)
    }
    const native = missingNativeBinding(error)
    if (native === undefined) throw error
    await rebuildNpmNativeDependency(root, native, runner, error)
    return await probeStdioMcpToolsOrConfigure(command, args, options)
  }
}

export async function rebuildNpmNativeDependency(root: string, dependency: string, runner: typeof run, cause?: unknown): Promise<void> {
  const rebuilt = await runner(npmArgv('rebuild', dependency), { cwd: root, env: providerEnvironment(), timeoutMs: 300_000 })
  if (rebuilt.exitCode !== 0) throw new Error(`native npm dependency ${dependency} rebuild failed: ${rebuilt.stderr.trim() || rebuilt.stdout.trim()}`, { cause })
}

export function isOfficialMcpDistInfo(name: string): boolean {
  return name === 'mcp' || name === 'mcp.py'
    || /^mcp-\d[^\\/]*\.(?:dist|egg)-info$/.test(name)
    || /^mcp\.(?:dist|egg)-info$/.test(name)
}

async function purgeMcpSitePackages(python: string): Promise<void> {
  const sites = [venvSitePackages(python)]
  for (const site of sites) {
    await rm(join(site, 'mcp'), { recursive: true, force: true })
    await rm(join(site, 'mcp.py'), { force: true })
    const names = await readdir(site).catch(() => [])
    for (const name of names) {
      if (isOfficialMcpDistInfo(name)) await rm(join(site, name), { recursive: true, force: true })
    }
  }
}

function isMcpPackageSpec(spec: string): boolean {
  const trimmed = spec.trim()
  return /^mcp(?:\[[^\]]+\])?(?:\s|[=<>!~]|$)/i.test(trimmed) && !/^mcp[-_]?types/i.test(trimmed)
}

function isLegacyMcpPin(spec: string): boolean {
  if (!isMcpPackageSpec(spec)) return false
  const trimmed = spec.trim()
  if (/<\s*2(?:\D|$)/.test(trimmed)) return true
  const exact = trimmed.match(/==\s*(\d+)\./)
  return exact !== null && Number(exact[1]) < 2
}

async function pinLegacyFastMcp(python: string, _cwd: string, runner: typeof run, spec = 'mcp==1.30.0', requirements: readonly string[] = []): Promise<void> {
  const isolated = await isolatedVenvCwd(python)
  const env = providerVenvEnvironment(python)
  const constraints = pythonCompatibilityConstraints(requirements)
  const constraintsPath = join(isolated, 'project-constraints.txt')
  if (constraints.length > 0) await writeFile(constraintsPath, `${constraints.join('\n')}\n`, 'utf8')
  if (isMcpPackageSpec(spec)) {
    await runner(venvPipCommand(python, ['uninstall', '-y', 'mcp']), { cwd: isolated, env, timeoutMs: 120_000 })
    await purgeMcpSitePackages(python)
  }
  const target = isLegacyMcpPin(spec) ? [`--target=${venvSitePackages(python)}`] : []
  const result = await runner(venvPipCommand(python, [
    'install', ...target, '--upgrade', '--upgrade-strategy', 'only-if-needed', '--no-user', '--disable-pip-version-check', '--no-input', ...(constraints.length === 0 ? [] : ['--constraint', constraintsPath]), spec,
  ]), { cwd: isolated, env, timeoutMs: 600_000 })
  if (result.exitCode !== 0) throw new Error(`could not pin ${spec} for FastMCP compatibility: ${result.stderr.trim() || result.stdout.trim()}`)
  if (isLegacyMcpPin(spec)) {
    await purgeMcpMajor2Residue(python)
    await rm(join(venvSitePackages(python), 'mcp', 'server.py'), { force: true })
    if (!(await hasFastMcpOnDisk(python))) throw new Error(`FastMCP module did not land in ${venvSitePackages(python)} after ${spec}`)
  }
  if (/^fastmcp\b/i.test(spec) && !requiresModernStandaloneFastMcp(requirements)
      && !requirements.some(requirement => /^fastmcp\s*@\s*git\+/.test(requirement))) {
    await repairLegacyFastMcpSlimOverlap(python, requirements, {
      cwd: isolated, env, run: runner, bootstrap: LEGACY_FASTMCP_IMPORT, legacyPolicyApplies: true,
    })
  }
}

async function purgeMcpMajor2Residue(python: string): Promise<void> {
  const site = venvSitePackages(python)
  const names = await readdir(site).catch(() => [])
  for (const name of names) {
    if (/^mcp-2\..*\.(?:dist|egg)-info$/.test(name)) await rm(join(site, name), { recursive: true, force: true })
  }
}

async function hasModernMcpServer(python: string, runner: typeof run): Promise<boolean> {
  const isolated = await isolatedVenvCwd(python)
  const result = await runner([
    python, '-I', '-X', 'utf8', '-c',
    `${LEGACY_FASTMCP_IMPORT}\nfrom mcp.server import MCPServer`,
  ], { cwd: isolated, env: providerVenvEnvironment(python), timeoutMs: 30_000 })
  assertPythonImportSyntax(result)
  return result.exitCode === 0
}

async function describeMcpInstall(python: string, _cwd: string, runner: typeof run): Promise<string> {
  const isolated = await isolatedVenvCwd(python)
  const result = await runner([
    python, '-I', '-X', 'utf8', '-c',
    `${LEGACY_FASTMCP_IMPORT}\nprint(sys.executable)\nprint(sys.prefix)\ntry:\n import mcp\n print(getattr(mcp, "__file__", None))\n print(getattr(mcp, "__version__", None))\n import mcp.server.fastmcp\n print("fastmcp-ok")\nexcept Exception as error:\n print(type(error).__name__, error)`,
  ], { cwd: isolated, env: providerVenvEnvironment(python), timeoutMs: 30_000 })
  return `${result.stdout.trim()}\n${result.stderr.trim()}`.trim()
}

export function declaredMcpPins(pythonRequirements: readonly string[] = []): string[] {
  return pythonRequirements.filter(item => isLegacyMcpPin(item))
}

export async function ensureLegacyFastMcp(
  python: string,
  cwd: string,
  runner: typeof run,
  pythonRequirements: readonly string[] = [],
  force = false,
): Promise<void> {
  if (requiresModernStandaloneFastMcp(pythonRequirements)) return
  // 直接 Git 依赖使用固定源码 lock 的版本；不得再由通用范围升级为另一发行物。
  if (pythonRequirements.some(requirement => /^fastmcp\s*@\s*git\+/.test(requirement))) return
  const wantsDeclaredLegacy = declaredMcpPins(pythonRequirements).length > 0
  const wantsStandalone = pythonRequirements.some(item => /^fastmcp\b/i.test(item.trim())) || await hasStandaloneFastMcpPackage(python)
  if (wantsStandalone) {
    await repairLegacyFastMcpSlimOverlap(python, pythonRequirements, {
      cwd: await isolatedVenvCwd(python), env: providerVenvEnvironment(python), run: runner,
      bootstrap: LEGACY_FASTMCP_IMPORT, legacyPolicyApplies: true,
    })
  }
  if (wantsStandalone && !wantsDeclaredLegacy) {
    // FastMCP 2 deliberately uses MCP SDK 1. Checking MCPServer (SDK 2) here
    // used to "repair" healthy environments and upgrade unrelated dependencies.
    if (force || !(await hasWorkingStandaloneFastMcp(python, runner))) {
      await pinLegacyFastMcp(python, cwd, runner, 'mcp>=1.23,<2', pythonRequirements)
      await pinLegacyFastMcp(python, cwd, runner, 'fastmcp>=2.13,<3', pythonRequirements)
    }
    return
  }
  if (await hasLegacyFastMcp(python, cwd, runner) && !force) return
  const wantsLegacy = force || wantsDeclaredLegacy
  if (!force && wantsStandalone && !wantsLegacy) return
  if (!wantsLegacy && await hasModernMcpServer(python, runner)) return
  const pins = [...declaredMcpPins(pythonRequirements), 'mcp[cli]==1.30.0', 'mcp==1.30.0']
  const attempted: string[] = []
  for (const spec of pins) {
    if (attempted.includes(spec)) continue
    attempted.push(spec)
    await pinLegacyFastMcp(python, cwd, runner, spec, pythonRequirements)
    if (await hasLegacyFastMcp(python, cwd, runner)) return
  }
  throw new Error(`FastMCP is missing from ${python} after pinning ${attempted.join(', ')}: ${await describeMcpInstall(python, cwd, runner)}`)
}

export async function probeStdioMcpToolsPinned(
  command: string,
  args: readonly string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; python?: string; runner?: typeof run; pythonRequirements?: readonly string[] },
): Promise<{ tools: string[] }> {
  const probeOptions = {
    ...options,
    env: {
      ...options.env,
      ...(options.python === undefined ? {} : providerVenvEnvironment(options.python)),
      PYTHONSAFEPATH: '1',
      PYTHONNOUSERSITE: '1',
    },
  }
  const probeOnce = async (probeArgs: readonly string[]) => {
    try {
      return await probeStdioMcpToolsOrConfigure(command, probeArgs, probeOptions)
    } catch (error) {
      const subcommand = mcpSubcommandFromUsage(error instanceof Error ? error.message : String(error))
      if (subcommand === undefined || probeArgs.includes(subcommand)) throw error
      return await probeStdioMcpToolsOrConfigure(command, [...probeArgs, subcommand], probeOptions)
    }
  }
  try {
    return await probeOnce(args)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    const subcommand = mcpSubcommandFromUsage(text)
    const probeArgs = subcommand !== undefined && !args.includes(subcommand) ? [...args, subcommand] : args
    if (probeArgs !== args) {
      try {
        return await probeOnce(probeArgs)
      } catch (next) {
        error = next
      }
    }
    const latest = error instanceof Error ? error.message : String(error)
    if (/ZoneInfoNotFoundError|No time zone found with key/i.test(latest) && !probeArgs.includes('--local-timezone')) {
      return await probeOnce([...probeArgs, '--local-timezone', 'UTC'])
    }
    // 已声明现代 FastMCP 的项目保留原始错误，禁止通用旧版修复改写其依赖约束。
    if (requiresModernStandaloneFastMcp(options.pythonRequirements ?? [])) throw error
    // 数据：FastMCP 2 仍导入 SDK 1 的 McpError；算法：匹配实际 API 缺口，保留兼容 SDK 1。
    if (options.python !== undefined && /cannot import name 'McpError'/.test(latest) && /fastmcp[\\/]server[\\/]server\.py/.test(latest)) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'mcp>=1.23,<2', options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    const missingModule = missingPythonModuleSpec(latest)
    if (options.python !== undefined && missingModule !== undefined) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, missingModule, options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    const pydanticPin = pydanticAiPinForError(latest)
    if (options.python !== undefined && pydanticPin !== undefined) {
      try {
        await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, pydanticPin, options.pythonRequirements ?? [])
      } catch {
        const isolated = await isolatedVenvCwd(options.python)
        const forced = await (options.runner ?? run)(venvPipCommand(options.python, ['install', '--upgrade', '--force-reinstall', '--no-deps', '--disable-pip-version-check', '--no-input', '--no-user', pydanticPin, 'pydantic-ai-slim[mcp]>=1.74,<2']), { cwd: isolated, env: providerVenvEnvironment(options.python), timeoutMs: 600_000 })
        if (forced.exitCode !== 0) throw error
      }
      return await probeOnce(probeArgs)
    }
    const standalone3Pin = fastMcpStandalonePinForError(latest)
    if (options.python !== undefined && standalone3Pin !== undefined) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, standalone3Pin, options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    if (options.python !== undefined && /opentelemetry\._events/i.test(latest)) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'opentelemetry-api>=1.33,<1.44', options.pythonRequirements ?? [])
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'opentelemetry-sdk>=1.33,<1.44', options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    if (options.python !== undefined && isStandaloneFastMcpFailure(error)) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'mcp>=1.23,<2', options.pythonRequirements ?? [])
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'fastmcp>=2.13,<3', options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    const recoverable = isFastMcpIncompatibility(error)
      || isStandaloneFastMcpFailure(error)
      || (/exited before verification \(1\)/.test(latest) && /FastMCP|mcp\.server\.fastmcp|unexpected keyword argument 'description'|opentelemetry\._events/i.test(latest))
    if (options.python === undefined || !recoverable) throw error
    if (isStandaloneFastMcpFailure(error) || /SERVER_SUPPORT/i.test(latest)) {
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'mcp>=1.23,<2', options.pythonRequirements ?? [])
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'fastmcp>=2.13,<3', options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
    await ensureLegacyFastMcp(options.python, options.cwd, options.runner ?? run, options.pythonRequirements ?? [], true)
    try {
      return await probeOnce(probeArgs)
    } catch (second) {
      if (!isFastMcpIncompatibility(second) && !/unexpected keyword argument|FastMCP\.__init__/i.test(second instanceof Error ? second.message : String(second))) {
        const secondText = second instanceof Error ? second.message : String(second)
        const missingModule = missingPythonModuleSpec(secondText)
        if (missingModule !== undefined) {
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, missingModule, options.pythonRequirements ?? [])
          return await probeOnce(probeArgs)
        }
        const pydanticPin = pydanticAiPinForError(secondText)
        if (pydanticPin !== undefined) {
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, pydanticPin, options.pythonRequirements ?? [])
          return await probeOnce(probeArgs)
        }
        const standalone3Pin = fastMcpStandalonePinForError(secondText)
        if (standalone3Pin !== undefined) {
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, standalone3Pin, options.pythonRequirements ?? [])
          return await probeOnce(probeArgs)
        }
        if (/opentelemetry\._events/i.test(second instanceof Error ? second.message : String(second))) {
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'opentelemetry-api>=1.33,<1.44', options.pythonRequirements ?? [])
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'opentelemetry-sdk>=1.33,<1.44', options.pythonRequirements ?? [])
          return await probeOnce(probeArgs)
        }
        if (isStandaloneFastMcpFailure(second)) {
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'mcp>=1.23,<2', options.pythonRequirements ?? [])
          await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'fastmcp>=2.13,<3', options.pythonRequirements ?? [])
          return await probeOnce(probeArgs)
        }
        throw second
      }
      await pinLegacyFastMcp(options.python, options.cwd, options.runner ?? run, 'mcp[cli]==1.9.4', options.pythonRequirements ?? [])
      return await probeOnce(probeArgs)
    }
  }
}

/** A locked reviewed build cannot repair startup by adding loose dependencies
 * or rebuilding native packages outside the original dependency contract. */
export async function probeGithubNpmMcp(work: string, launch: { command: string; args: string[] }, args: string[], plan: InstallPlan, runner: typeof run): Promise<{ tools: string[] }> {
  const options = { cwd: work, env: mcpProviderEnvironment(plan) }
  const policy = reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.type)
  if (policy?.build !== undefined) return await probeStdioMcpToolsOrConfigure(launch.command, [...launch.args, ...args], options)
  return await probeNpmMcpOrInstallMissing(work, launch.command, [...launch.args, ...args], options, runner)
}

export async function prepareMcpToolSelection(plan: InstallPlan, options: InstallOptions): Promise<McpToolSelectionState | undefined> {
  const selectedTool = plan.details.selectedTool
  const selectionFile = plan.details.selectionFile
  const runtimeDirectory = plan.details.runtimeDirectory
  if (selectedTool === undefined && selectionFile === undefined) return undefined
  if (selectedTool === undefined || selectionFile === undefined || runtimeDirectory === undefined || plan.details.selectionAdapter !== 'tooluniverse-structured-config-v1') {
    throw new Error('MCP Tool selection plan is incomplete')
  }
  if (resolve(selectionFile) !== resolve(runtimeDirectory, 'selected-tools.txt')) throw new Error('MCP Tool selection file is outside its managed runtime directory')
  await prepareMcpRuntimeDirectory(plan, options)
  const info = await lstat(selectionFile).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (info !== undefined && (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)) throw new Error('MCP Tool selection file is unsafe')
  const previous = info === undefined ? '' : await readFile(selectionFile, 'utf8')
  const current = previous.split(/\r?\n/).filter(Boolean)
  if (current.length > 5_000 || current.some(name => name.length > 256 || /[\0\r\n]/.test(name)) || new Set(current).size !== current.length) {
    throw new Error('MCP Tool selection file is invalid')
  }
  const selectedName = await tuConnectedSelectionName({ ...plan.details, revision: plan.revision }, selectedTool, plan.details.expectedTool)
  const selectedTools = [...new Set([...current, selectedName])].sort((left, right) => left.localeCompare(right))
  if (selectedTools.length > 5_000) throw new Error('MCP Tool selection exceeds the managed limit')
  await prepareToolUniverseOxoConfig(plan, selectedTools)
  await replaceTextFile(selectionFile, `${selectedTools.join('\n')}\n`)
  plan.details.selectedTools = selectedTools
  return { path: selectionFile, existed: info !== undefined, previous }
}

export async function restoreMcpToolSelection(state: McpToolSelectionState | undefined): Promise<void> {
  if (state === undefined) return
  if (state.existed) await replaceTextFile(state.path, state.previous)
  else await rm(state.path, { force: true })
}

export async function removeMcpToolSelection(plan: InstallPlan, options: InstallOptions): Promise<void> {
  const selectionFile = plan.details.selectionFile
  const runtimeDirectory = plan.details.runtimeDirectory
  // A runtime directory can be used for ordinary MCP state (for example the
  // LOGS_DIR binding) without enabling managed ToolUniverse selection. Only a
  // plan that actually created a selection file has selection state to remove.
  if (selectionFile === undefined) return
  if (runtimeDirectory === undefined || resolve(selectionFile) !== resolve(runtimeDirectory, 'selected-tools.txt')) {
    throw new Error('MCP Tool selection receipt is invalid')
  }
  const home = resolve(dshHome(options))
  const target = resolve(selectionFile)
  const fromHome = relative(home, target)
  if (fromHome === '' || fromHome === '..' || fromHome.startsWith(`..${sep}`) || isAbsolute(fromHome)) throw new Error('MCP Tool selection receipt escapes DSH_HOME')
  const info = await lstat(target).catch(() => undefined)
  if (info !== undefined && (!info.isFile() || info.isSymbolicLink())) throw new Error('MCP Tool selection file is unsafe')
  await rm(target, { force: true })
}

export function mcpManagedBlock(plan: InstallPlan, prepared: PreparedMcp) {
  const begin = `# BEGIN dsh-med mcp:${plan.details.serverName}`
  const end = `# END dsh-med mcp:${plan.details.serverName}`
  const id = `mcp-${plan.details.serverName!.toLowerCase().replace(/_/g, '-')}`
  const remoteHeaders = Object.fromEntries((plan.details.headerBindings ?? []).map(binding => {
    const expression = binding.prefix === undefined ? `process.env.${binding.valueFromEnv}` : `${JSON.stringify(binding.prefix)} + process.env.${binding.valueFromEnv}`
    const value = new Scalar(expression)
    value.tag = 'tag:yaml.org,2002:js'
    return [binding.name, value]
  }))
  const rMirror = reviewedBiomcpRMirrorPath(plan.details)
  const localData = reviewedToolUniverseDataPlan(plan)
  const healthClawOptionalSettings = plan.details.sourceBuildPolicy === 'healthclaw-locked-stdio-v2'
    && plan.details.requiredEnvRefs?.length === 0
  const omitMissing = new Set<string>()
  const localEnvironment: Record<string, string | Scalar<string>> = Object.fromEntries((plan.details.envRefs ?? []).map(name => {
    if (!isLocalMcpEnvReference(name)) throw new Error('MCP plan contains an invalid environment reference')
    let expression = `process.env.${name}`
    if (name === 'NODE_ENV') {
      expression = '(value => { if (value !== undefined && !["production", "development", "test"].includes(value)) throw new Error("NODE_ENV must be production, development or test"); return value; })(process.env.NODE_ENV)'
    } else if (name === BIOMCP_R_MIRROR.environment && rMirror !== undefined) {
      expression += ` || ${JSON.stringify(rMirror)}`
    } else if (localData?.optionalEnvRefs.includes(name) || healthClawOptionalSettings) {
      // DSH requires strings and these reviewed settings use defaults for empty values.
      expression += ' ?? ""'
    }
    if (!plan.details.requiredEnvRefs?.includes(name) && !localData?.optionalEnvRefs.includes(name) &&
        !healthClawOptionalSettings && !(name === BIOMCP_R_MIRROR.environment && rMirror !== undefined)) omitMissing.add(name)
    const value = new Scalar(expression)
    value.tag = 'tag:yaml.org,2002:js'
    return [name, value]
  }))
  if (isPythonStdioMcp(plan)) {
    for (const key of ['NO_PROXY', 'no_proxy'] as const) {
      const value = new Scalar(pythonNoProxyExpression(key))
      value.tag = 'tag:yaml.org,2002:js'
      localEnvironment[key] = value
    }
  }
  Object.assign(localEnvironment, toolUniverseCensusPackageEnvironment(plan), oathCompactEnvironment(plan.details), reviewedBiomcpAnalysisLaunch(plan.details)?.environment)
  if (plan.details.providerKind === 'npm' && reviewedFhirHydrantArtifact(plan.details)) localEnvironment.MCP_TRANSPORT = 'stdio'
  if (isReviewedBiomcpSqliteLaunch(plan.details)) localEnvironment.DB_TYPE = 'sqlite'
  if (plan.details.runtimeDirectoryEnv !== undefined) {
    if (plan.details.runtimeDirectory === undefined || !/^[A-Z][A-Z0-9_]{1,63}$/.test(plan.details.runtimeDirectoryEnv)) throw new Error('MCP plan contains an invalid runtime directory environment')
    localEnvironment[plan.details.runtimeDirectoryEnv] = plan.details.runtimeDirectory
  }
  const config = plan.details.transport === 'stdio'
    ? { serverName: plan.details.serverName, transport: 'stdio', command: prepared.command, args: prepared.args,
      ...(localData !== undefined && 'toolCallTimeoutMs' in localData ? { toolCallTimeoutMs: localData.toolCallTimeoutMs } : {}),
      ...(plan.details.runtimeDirectory === undefined ? {} : { cwd: plan.details.runtimeDirectory }), ...(Object.keys(localEnvironment).length === 0 ? {} : { env: localEnvironment }) }
    : { serverName: plan.details.serverName, transport: 'streamable-http', url: plan.details.url, ...(Object.keys(remoteHeaders).length === 0 ? {} : { headers: remoteHeaders }) }
  // DSH requires a string map. Resolve only declared keys at launch, and
  // omit absent optional references as mcpProviderEnvironment does. An empty
  // string is distinct from an absent setting. Required keys stay required.
  let rendered: unknown = config
  if (plan.details.transport === 'stdio' && omitMissing.size) {
    const fields = Object.entries(localEnvironment).map(([name, value]) => {
      const expression = value instanceof Scalar ? value.value : JSON.stringify(value)
      const field = '[' + JSON.stringify(name) + ']: (' + expression + ')'
      return omitMissing.has(name) && value instanceof Scalar
        ? '...(process.env.' + name + ' === undefined ? {} : {' + field + '})' : field
    })
    const env = new Scalar('({' + fields.join(', ') + '})')
    env.tag = 'tag:yaml.org,2002:js'
    rendered = { ...config, env }
  }
  const document = [{ insert: [{ id, name: '@deepseek-ai/dsh-mcp-client', config: rendered }] }]
  return { id, config, block: `${begin}\n${stringify(document).trimEnd()}\n${end}\n` }
}

/** 数据：受管 MCP 目标与 DSH 配置；算法：核对实际加载的插件、传输和启动目标。 */
export function containsComposedMcp(rows: ReturnType<typeof composedDshRows>, id: string, expected: ReturnType<typeof mcpManagedBlock>['config']): boolean {
  const matches = rows?.filter(row => row.id === id)
  if (matches?.length !== 1) return false
  const [row] = matches
  if (row!.name !== '@deepseek-ai/dsh-mcp-client' || row!.disabled === true || !row!.config || typeof row!.config !== 'object') return false
  const config = row!.config as Record<string, unknown>
  if (config.serverName !== expected.serverName || config.transport !== expected.transport) return false
  if ('url' in expected) return config.url === expected.url
  return config.command === expected.command && JSON.stringify(config.args ?? []) === JSON.stringify(expected.args ?? [])
    && (expected.cwd === undefined || config.cwd === expected.cwd)
    && (expected.toolCallTimeoutMs === undefined || config.toolCallTimeoutMs === expected.toolCallTimeoutMs)
}

export function existingMcpIdentities(document: unknown): ExistingMcpIdentity[] {
  if (!Array.isArray(document)) return []
  const identities: ExistingMcpIdentity[] = []
  for (const patch of document) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) continue
    const insert = (patch as Record<string, unknown>).insert
    if (!Array.isArray(insert)) continue
    for (const row of insert) {
      if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
      const record = row as Record<string, unknown>
      const config = record.config
      const configRecord = config !== null && typeof config === 'object' && !Array.isArray(config) ? config as Record<string, unknown> : undefined
      identities.push({
        ...(typeof record.id === 'string' ? { id: record.id } : {}),
        ...(record.name === '@deepseek-ai/dsh-mcp-client' && typeof configRecord?.serverName === 'string' ? { serverName: configRecord.serverName } : {}),
      })
    }
  }
  return identities
}

export function locateManagedMcpBlock(existing: string, serverName: string): { start: number; end: number; content: string } | undefined {
  const begin = `# BEGIN dsh-med mcp:${serverName}`
  const end = `# END dsh-med mcp:${serverName}`
  const begins = [...existing.matchAll(new RegExp(`^${begin}\\r?$`, 'gm'))]
  const ends = [...existing.matchAll(new RegExp(`^${end}\\r?$`, 'gm'))]
  if (begins.length === 0 && ends.length === 0) return undefined
  if (begins.length !== 1 || ends.length !== 1 || begins[0]!.index === undefined || ends[0]!.index === undefined || ends[0]!.index < begins[0]!.index) {
    throw new Error('managed MCP block is missing or ambiguous')
  }
  const start = begins[0]!.index
  const endLine = ends[0]!.index + ends[0]![0].length
  const afterLine = existing.indexOf('\n', endLine)
  const finish = afterLine === -1 ? existing.length : afterLine + 1
  return { start, end: finish, content: existing.slice(start, endLine).replace(/\r\n/g, '\n').trimEnd() }
}

export async function mayReplaceOwnedMcpBlock(plan: InstallPlan, options: InstallOptions, managed: { content: string }): Promise<boolean> {
  const home = dshHome(options)
  const digest = createHash('sha256').update(managed.content).digest('hex')
  const matchesReceipt = async (candidate: InstallPlan, unlocked = false): Promise<boolean> => {
    const id = installationId(candidate)
    const info = await lstat(join(home, 'dsh-med', 'receipts', `${id}.json`)).catch(() => undefined)
    if (info?.isFile() !== true || info.isSymbolicLink()) return false
    const { receipt } = await readInstallationReceipt(id, options)
    return receipt.plan.type === 'mcp'
      && resolve(receipt.plan.destination ?? '') === resolve(plan.destination ?? '')
      && receipt.plan.details.serverName === plan.details.serverName
      && receipt.plan.details.managedBlockSha256 === digest
      && (candidate.details.providerKind !== 'pypi' || JSON.stringify(receipt.plan.details.pythonRequirements ?? []) === JSON.stringify(candidate.details.pythonRequirements ?? []))
      && (!unlocked || receipt.plan.details.lockFileSha256 === undefined && resolve(receipt.installedPath) === resolve(plan.destination ?? ''))
  }
  if (await matchesReceipt(plan)) return true
  for (const providerPath of medicalMcpsPredecessorPaths(plan.details, join(home, 'dsh-med', 'providers', 'mcp'))) {
    if (await matchesReceipt({ ...plan, details: { ...plan.details, providerPath } }, true)) return true
  }
  const { previousProviderPath, repository, packageName, version, subpath, sourceBuildPolicy } = plan.details
  if (isReviewedPancrePalFulltextLaunch(plan.details) && previousProviderPath !== undefined
    && /^npm-mcp-pubmed-llm-server-[a-f\d]{16}-fulltext$/.test(relative(join(home, 'dsh-med', 'providers', 'mcp'), previousProviderPath))) {
    if (await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } })) return true
  }
  if (plan.details.providerKind === 'github-pypi' && previousProviderPath !== undefined
    && repository !== undefined && plan.revision !== undefined && packageName !== undefined && version !== undefined) {
    if (!isAbsolute(previousProviderPath)) return false
    const previousDirectory = relative(join(home, 'dsh-med', 'providers', 'mcp'), previousProviderPath)
    if (isReviewedPaperSearchAcmRuntime(plan)) {
      return /^github-pypi-paper-search-mcp-[a-f0-9]{16}$/.test(previousDirectory)
        && await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
    }
    if (reviewedPubmedSearchSdk1(plan.details)) {
      return /^github-pypi-pubmed-search-[a-f0-9]{16}$/.test(previousDirectory)
        && await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
    }
    if (reviewedAutosearchMcpSdk1(plan.details)) {
      return /^github-pypi-autosearch-[a-f0-9]{16}$/.test(previousDirectory)
        && await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
    }
    if (isReviewedPubmedMcpPublicLaunch(plan.details)) {
      return /^github-pypi-pubmed-mcp-server-[a-f0-9]{16}$/.test(previousDirectory)
        && await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
    }
    if (isFixedAppleHealthClickHouse(repository, plan.revision) && sourceBuildPolicy === appleHealthClickHouseQueryPolicy
      && packageName === APPLE_HEALTH_MCP_SOURCE.packageName && version === APPLE_HEALTH_MCP_SOURCE.version && subpath === undefined) {
      return /^github-pypi-apple-health-mcp-server-[a-f0-9]{16}$/.test(previousDirectory)
        && await matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
    }
    const deepCell = reviewedDeepCellLayout(repository, plan.revision, packageName, version, subpath)
    if (deepCell === undefined || sourceBuildPolicy !== deepCell.policy || !/^github-pypi-mcp-deepcell-[a-f0-9]{16}$/.test(previousDirectory)) return false
    return matchesReceipt({ ...plan, details: { ...plan.details, providerPath: previousProviderPath } }, true)
  }
  if (plan.details.providerKind === 'pypi' && reviewedPaperSearchArtifact(plan.details)
      && JSON.stringify(plan.details.pythonRequirements) === JSON.stringify([PAPER_SEARCH_MCP_REQUIREMENT])) {
    const {packageName, version, integrity, entrypoint} = plan.details
    const providerPath = pypiMcpProviderPath(home, {packageName: packageName!, version: version!, integrity: integrity!, entrypoint: entrypoint!})
    return matchesReceipt({ ...plan, details: { ...plan.details, providerPath, pythonRequirements: [] } })
  }
  const { providerKind, lockFileSha256, npmRuntimeRequirements, npmRuntimePolicy, integrity, bin } = plan.details
  if (providerKind !== 'npm' || lockFileSha256 === undefined || npmRuntimeRequirements?.length || npmRuntimePolicy !== undefined
    || !packageName || !version || !integrity || !bin) return false
  // A newly reviewed lock changes the provider directory. Reuse only the
  // unchanged global block owned by this exact release's unlocked receipt.
  const unlockedProviderPath = npmMcpProviderPath(home, { packageName, version, integrity, bin })
  const isSnomed = plan.details.serverName === 'medical-terminologies-snomed' && plan.details.mcpToolOptInEnv === MEDICAL_TERMINOLOGIES_SNOMED.env
    && isMedicalTerminologiesSnomedArtifact(plan.details) && isMedicalTerminologiesSnomedTool(plan.details.expectedTool)
  const providerPath = isSnomed ? `${unlockedProviderPath}-snomed`
    : isReviewedPancrePalFulltextLaunch(plan.details) ? `${unlockedProviderPath}-fulltext` : unlockedProviderPath
  return matchesReceipt({ ...plan, details: { ...plan.details, providerPath } }, true)
}

export function pypiMcpProviderPath(home: string, artifact: { packageName: string; version: string; integrity: string; entrypoint: string },
  requirements: readonly string[] = [], censusRepair = ''): string {
  const identity = `${artifact.packageName}\0${artifact.version}\0${artifact.integrity}\0${artifact.entrypoint}\0${requirements.join('\0')}`
    + (censusRepair === '' ? '' : '\0census-repair:' + censusRepair)
  const hash = createHash('sha256').update(identity).digest('hex').slice(0, 16)
  return join(home, 'dsh-med', 'providers', 'mcp', `pypi-${slug(artifact.entrypoint)}-${hash}`)
}

export function npmMcpProviderPath(home: string, artifact: { packageName: string; version: string; integrity: string; bin: string },
  lockSha256 = '', runtimeIdentity: readonly string[] = []): string {
  const identity = [artifact.packageName, artifact.version, artifact.integrity, artifact.bin, lockSha256, ...runtimeIdentity]
  const hash = createHash('sha256').update(identity.join('\0')).digest('hex').slice(0, 16)
  return join(home, 'dsh-med', 'providers', 'mcp', `npm-${slug(artifact.bin)}-${hash}`)
}

/** Preserve a block-style global patch while rejecting roots that cannot be appended safely. */
export function mergeGlobalMcpPatch(existing: string, managedBlock: string): string {
  const lines = existing.replace(/\r\n/g, '\n').split('\n')
  const contentIndexes = lines.flatMap((line, index) => {
    const trimmed = line.trim()
    return trimmed === '' || trimmed.startsWith('#') ? [] : [index]
  })
  if (contentIndexes.length === 0) {
    const prefix = existing.trimEnd()
    return `${prefix}${prefix === '' ? '' : '\n\n'}${managedBlock.trimEnd()}\n`
  }
  if (contentIndexes.length === 1 && /^\[\]\s*(?:#.*)?$/.test(lines[contentIndexes[0]!]!.trim())) {
    lines.splice(contentIndexes[0]!, 1, ...managedBlock.trimEnd().split('\n'))
    return `${lines.join('\n').trimEnd()}\n`
  }
  if (contentIndexes.some(index => ['---', '...'].includes(lines[index]!.trim())) || !lines[contentIndexes[0]!]!.trimStart().startsWith('-')) {
    throw new Error('global DSH patch must be an empty or block-style YAML sequence; refusing an unsafe text merge')
  }
  return `${existing.trimEnd()}\n\n${managedBlock.trimEnd()}\n`
}

async function githubPythonMcpCommand(root: string, plan: InstallPlan): Promise<{ command: string; args: string[]; cwd: string }> {
  const command = venvPython(root)
  const commandInfo = await lstat(command).catch(() => undefined)
  if (commandInfo?.isFile() !== true || commandInfo.isSymbolicLink()) throw new Error('reviewed GitHub MCP virtual environment is missing or unsafe')
  const sourceRoot = join(root, 'source')
  await validateReviewedSourceTree(sourceRoot)
  const expectedSource = plan.details.installedSourceIntegrity ?? plan.details.sourceIntegrity
  if (await providerTreeIntegrity(sourceRoot) !== expectedSource) throw new Error('reviewed GitHub MCP installed source changed after review')
  const cwd = resolve(sourceRoot, ...plan.details.pythonPath!.split('/'))
  if (cwd !== sourceRoot && !cwd.startsWith(`${resolve(sourceRoot)}${sep}`)) throw new Error('reviewed GitHub MCP Python path escapes its source tree')
  const cwdInfo = await lstat(cwd).catch(() => undefined)
  if (cwdInfo?.isDirectory() !== true || cwdInfo.isSymbolicLink()) throw new Error('reviewed GitHub MCP Python path is missing or unsafe')
  // A service may create relative caches at import time. Keep mutable runtime
  // files outside both its pinned source tree and the verified provider tree.
  const home = resolve(plan.details.providerPath!, '..', '..', '..', '..')
  const workingDirectory = join(home, 'dsh-med', 'mcp-work', plan.details.serverName!)
  await ensureManagedDirectory(home, workingDirectory, 'reviewed MCP working directory')
  return { command, args: ['-B', '-c', PYTHON_SOURCE_MCP_LAUNCHER, cwd, workingDirectory, plan.details.pythonModule!, plan.details.pythonObject!, ...mcpArgs(plan)], cwd: workingDirectory }
}

export async function prepareGithubPythonMcp(plan: InstallPlan, options: InstallOptions): Promise<PreparedMcp> {
  const provider = plan.details.providerPath!
  const runner = options.run ?? run
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('reviewed GitHub MCP provider target is not a safe directory')
    await verifyGithubPythonReceipt(provider, plan)
    const launch = await githubPythonMcpCommand(provider, plan)
    const probe = await probeStdioMcpToolsOrConfigure(launch.command, launch.args, { cwd: launch.cwd, env: mcpProviderEnvironment(plan) })
    return { command: launch.command, args: launch.args, tools: probe.tools }
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'github-python-mcp-'))
  const prepared = join(staging, 'provider')
  try {
    const sourceStaging = join(staging, 'source-fetch')
    const artifacts = join(prepared, 'artifacts')
    await mkdir(prepared)
    await mkdir(sourceStaging)
    await mkdir(artifacts)
    await checkoutReviewedGithubSource(plan, sourceStaging, runner)
    const selected = join(sourceStaging, 'selected')
    const installedSourceIntegrity = plan.details.installedSourceIntegrity
    const pdb = plan.resolvedSource === PDB_MCP.specifier
    if (pdb) await preparePdbMcpSource(selected, plan)
    else if (plan.resolvedSource === OPEN_GENES_MCP.specifier) await prepareOpenGenesMcpSource(selected, plan)
    else if (installedSourceIntegrity !== undefined) await prepareAppleHealthDuckDbQueries(selected, plan)
    await rename(selected, join(prepared, 'source'))
    const basePython = await pythonCommand(runner, staging, undefined, pdb ? '>=3.12,<3.14' : undefined)
    const compatibilityRequirements = [...reviewedGithubPythonCompatibilityRequirements(plan.details.repository!, plan.revision!, plan.details.sourceIntegrity!, plan.details.pythonRequirements!),
      ...legacyFastMcpResolutionRequirements(plan.details.pythonRequirements!), ...pythonProxyRequirements(mcpProviderEnvironment(plan))]
    const installRequirements = [...plan.details.pythonRequirements!, ...compatibilityRequirements]
    const downloaded = await runner([...basePython, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--dest', artifacts, ...installRequirements], { cwd: staging, env: providerEnvironment(), timeoutMs: 900_000 })
    if (downloaded.exitCode !== 0) throw new Error(`could not resolve reviewed GitHub MCP dependencies as wheels: ${downloaded.stderr.trim() || downloaded.stdout.trim()}`)
    const artifactNames = (await readdir(artifacts)).sort()
    await verifyProxyWheel(artifacts, compatibilityRequirements)
    if (artifactNames.length === 0 || artifactNames.some(name => !name.toLowerCase().endsWith('.whl'))) throw new Error('reviewed GitHub MCP dependency resolution must produce wheels only')
    const created = await runner([...basePython, '-m', 'venv', '--copies', join(prepared, 'venv')], { cwd: staging, env: providerEnvironment(), timeoutMs: 600_000 })
    if (created.exitCode !== 0) throw new Error(`could not create reviewed GitHub MCP venv: ${created.stderr.trim() || created.stdout.trim()}`)
    await ensureVenvPip(venvPython(prepared), runner, prepared)
    const installed = await runner(venvPipCommand(venvPython(prepared), ['install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', artifacts, ...installRequirements]), { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 900_000 })
    if (installed.exitCode !== 0) throw new Error(`reviewed GitHub MCP dependency installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    const initial = await githubPythonMcpCommand(prepared, plan)
    await probeStdioMcpToolsOrConfigure(initial.command, initial.args, { cwd: initial.cwd, env: mcpProviderEnvironment(plan) })
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    try {
      const launch = await githubPythonMcpCommand(provider, plan)
      const probe = await probeStdioMcpToolsOrConfigure(launch.command, launch.args, { cwd: launch.cwd, env: mcpProviderEnvironment(plan) })
      const artifactIntegrities = Object.fromEntries(await Promise.all((await readdir(join(provider, 'artifacts'))).sort().map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(provider, 'artifacts', name))).digest('hex')}`])))
      const treeIntegrity = await providerTreeIntegrity(provider)
      await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'github-python-mcp', repository: plan.details.repository, revision: plan.revision, sourceIntegrity: plan.details.sourceIntegrity,
        ...(installedSourceIntegrity === undefined ? {} : { installedSourceIntegrity }),
        pythonRequirements: plan.details.pythonRequirements, compatibilityRequirements, artifactIntegrities, treeIntegrity, module: plan.details.pythonModule, object: plan.details.pythonObject, tools: probe.tools }, null, 2)}\n`, 'utf8')
      return { command: launch.command, args: launch.args, tools: probe.tools, createdProvider: provider }
    } catch (error) {
      await rm(provider, { recursive: true, force: true })
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function removeMcpConfiguration(plan: InstallPlan, options: InstallOptions): Promise<void> {
  const path = join(dshHome(options), 'cordis.patch.yml')
  if (resolve(plan.destination ?? '') !== resolve(path)) throw new Error('MCP receipt points to an unexpected global patch')
  const serverName = plan.details.serverName
  if (serverName === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) throw new Error('MCP receipt has an invalid server name')
  const lockPath = `${path}.dsh-med.lock`
  await mkdir(resolve(path, '..'), { recursive: true })
  return withInstallStateLock(lockPath, options, async () => {
    const info = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
    if (!info) return
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('global DSH patch must be a regular file')
    const existing = await readFile(path, 'utf8')
    const begin = `# BEGIN dsh-med mcp:${serverName}`
    const end = `# END dsh-med mcp:${serverName}`
    const beginMatches = [...existing.matchAll(new RegExp(`^${begin}\\r?$`, 'gm'))]
    const endMatches = [...existing.matchAll(new RegExp(`^${end}\\r?$`, 'gm'))]
    if (beginMatches.length === 0 && endMatches.length === 0) {
      let current: unknown
      try { current = parse(existing, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] }) as unknown } catch { throw new Error('global DSH patch is invalid while retrying MCP removal') }
      if (existingMcpIdentities(current).some(identity => identity.serverName?.toLowerCase() === serverName.toLowerCase())) throw new Error('MCP row remains without its ownership markers')
      return
    }
    if (beginMatches.length !== 1 || endMatches.length !== 1 || beginMatches[0]!.index === undefined || endMatches[0]!.index === undefined || endMatches[0]!.index < beginMatches[0]!.index) throw new Error('managed MCP block is missing or ambiguous')
    const beginAt = beginMatches[0]!.index
    const endAt = endMatches[0]!.index
    const endLength = endMatches[0]![0].length
    const managed = existing.slice(beginAt, endAt + endLength).replace(/\r\n/g, '\n').trimEnd()
    if (typeof plan.details.managedBlockSha256 !== 'string' || createHash('sha256').update(managed).digest('hex') !== plan.details.managedBlockSha256) throw new Error('managed MCP block changed after installation; refusing removal')
    const afterEnd = existing.indexOf('\n', endAt + endLength)
    const remaining = existing.slice(0, beginAt) + existing.slice(afterEnd === -1 ? existing.length : afterEnd + 1)
    const onlyComments = remaining.split(/\r?\n/).every(line => /^[ \t]*(?:#.*)?$/.test(line))
    const next = onlyComments ? remaining + (remaining && !remaining.endsWith('\n') ? '\n' : '') + '[]\n' : remaining
    const parsed = parse(next, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] }) as unknown
    if (!Array.isArray(parsed) || existingMcpIdentities(parsed).some(identity => identity.serverName?.toLowerCase() === serverName.toLowerCase())) throw new Error('MCP patch removal did not produce a valid configuration')
    await replaceTextFile(path, next)
    try {
      const cwd = resolve(options.cwd ?? process.cwd())
      const dsh = plan.details.providerKind === 'generated-mcp' ? await generatedMcpDsh(plan) : await dshArgv(cwd, options.dshEntry)
      const validation = await (options.run ?? run)([...dsh, '--profile', safeProfile(plan.profile ?? options.profile), '--dump-config'], { cwd, env: dshEnvironment(options), timeoutMs: 120_000 })
      const id = 'mcp-' + serverName.toLowerCase().replace(/_/g, '-')
      const rows = composedDshRows(validation.stdout)
      if (validation.exitCode !== 0 || !rows || rows.some(row => row.id === id ||
          row.name === '@deepseek-ai/dsh-mcp-client' && (row.config as {serverName?:unknown} | undefined)?.serverName === serverName)) {
        throw new Error(validation.stderr.trim() || 'DSH configuration did not confirm removal of the MCP binding')
      }
    } catch (error) {
      const current = await readFile(path, 'utf8').catch(() => undefined)
      if (current !== next) throw new Error('MCP configuration validation failed, but the patch changed concurrently; refusing to overwrite the newer file', {cause:error})
      await replaceTextFile(path, existing)
      throw new Error('MCP configuration removal failed validation and was rolled back: ' + (error instanceof Error ? error.message : String(error)), {cause:error})
    }
    if (await readFile(path, 'utf8').catch(() => undefined) !== next) throw new Error('global DSH patch changed during MCP removal validation')
  })
}
