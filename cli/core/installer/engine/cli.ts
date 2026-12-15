// LOCKED: false

import { GithubHttpError } from '../../shared/github-request-budget.js'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parse, stringify } from 'yaml'
import { relocatePythonVenv } from '../runtime/python-venv-relocation.js'
import {intakeHash, readIntakeFile} from '../../shared/fs-lock.js'
import { ConfigureRequiredError, githubIdentity, isExactPythonVersion, type SourceFallbackPin } from './source-fallback.js'
import type { CatalogEntry, ComponentType } from '../../catalog/marketplace-types.js'
import { npmArgv, remainingProcessTimeout, resolveStandaloneNode, run } from '../../shared/process.js'
import { extractCliZip, inspectCliZip } from './cli-zip.js'
import { isReviewedPancrePalPubmedArtifact, reviewedPythonMcpExtras, reviewedPythonMcpModule, reviewedPythonMcpPreloads, reviewedPythonSetupIdentity, reviewedInventoryMcpArguments, reviewedInventoryMcpCommand } from './mcp-source-entrypoints.js'
import { preparePancrePalFulltextRuntime } from '../adapters/pancrepal-fulltext-runtime.js'
import { reviewedRwaResultStore, rwaResultStoreLaunch } from '../adapters/rwa-result-store-runtime.js'
import { reviewedFhirHydrantArtifact } from '../adapters/fhirhydrant-runtime.js'
import { dedaNativeLaunch, reviewedDedaNativeObject } from '../adapters/deda-mcp-native.js'
import { EVERYCURE_MCP, MEDICAL_MCPS_GWAS_POLICY, medicalMcpsNativeLaunch, medicalMcpsPredecessorPaths, reviewedPythonMcpNativeObject } from '../runtime/python-mcp-native-object.js'
import { reviewedNodeSourceEntrypoint, verifyReviewedNodeSourceEntrypoint } from '../runtime/node-source-entrypoints.js'
import { inspectReviewedNodeBuild } from '../runtime/node-source-builds.js'
import { HEALTHCARE_DICOM_PARSER_VERSION, reviewedCargoPolicy, reviewedCliAlias, reviewedCliAvoidsPythonUtf8Mode, reviewedCliBuildKind, reviewedCliPythonLauncher, reviewedCliRequiresExactConsole, reviewedCliUsesStdioMcp, reviewedHealthcareNpmArtifact, reviewedPypiCliRequirements, reviewedRegistryBinStartsStdioMcp, reviewedRegistryCliUsesStdioMcp } from './cli-source-adapters.js'
import { togoHttpSourceRecipe, verifyTogoHttpInstalledSource } from '../runtime/python-togo-http.js'
import { isFixedAppleHealthClickHouse, verifyAppleHealthClickHouseQueries } from '../runtime/apple-health-clickhouse-queries.js'
import { reviewedPythonPackagingModule } from '../runtime/python-source-packaging.js'
import { OMICSCLAW_INTERACTIVE_POLICY, reviewedAutosearchMcpSdk1, reviewedDeepCellLayout, reviewedOmicsClawInteractive, reviewedPubmedSearchSdk1, verifyInstalledDeepCellLayout } from '../runtime/python-source-dependencies.js'
import { isReviewedPubmedMcpPublicLaunch } from '../adapters/pubmed-mcp-runtime.js'
import { pythonVersionsEquivalent } from '../runtime/python-version-equivalence.js'
import { assertCliHelpOutput } from './cli-smoke.js'
import { medplumInitializerRecipe, prepareMedplumInitializer, assertMedplumInitializerReady, MEDPLUM_INITIALIZER_NPM, MEDPLUM_INITIALIZER_SSH_RECIPE } from '../adapters/medplum-initializer.js'
import { toolUniverseCensusPackageEnvironment, applyToolUniverseCensusRepair } from '../adapters/tooluniverse-census-runtime.js'
import { langcareMcpLaunch } from '../adapters/langcare-mcp-runtime.js'
import { fhirDslLaunch } from '../adapters/fhir-dsl-runtime.js'
import { dicomMcpConfiguredLaunch } from '../adapters/dicom-mcp-runtime.js'
import { omicverseRegistryLaunch } from '../runtime/omicverse-mcp-source.js'
import { longevityMetadataLaunch } from '../runtime/longevity-mcp-queries.js'
import { pathwayCommonsLaunch } from '../adapters/tooluniverse-pathway-commons.js'
import { reviewedToolUniverseDataPlan, toolUniverseDataLaunch, toolUniverseDataRoute } from '../adapters/tooluniverse-local-data.js'
import { toolUniverseCpuWheels } from '../adapters/tooluniverse-cpu-torch.js'
import { isToolUniverseBoltzEngine, toolUniverseBoltz, toolUniverseBoltzEnginePlan, toolUniverseBoltzLauncherFor, toolUniverseBoltzTorchFor } from '../adapters/tooluniverse-boltz.js'
import { toolUniverseChrombpnet, toolUniverseChrombpnetWheelsFor } from '../adapters/tooluniverse-chrombpnet.js'
import { toolUniverseMiloWheels } from '../adapters/tooluniverse-milo.js'
import { prepareToolUniverseLdscEngine } from '../adapters/tooluniverse-ldsc-engine.js'
import { assertToolUniverseRPlatform, isToolUniverseRService } from '../adapters/tooluniverse-r-runtime.js'
import { prepareToolUniverseRRuntime, verifyToolUniverseRRuntime } from '../runtime/tooluniverse-r.js'
import { BIOMCP_R_MIRROR, biomcpAnalysisRootPeers, reviewedBiomcpRMirrorPath, verifyBiomcpAnalysisPeer } from '../adapters/biomcp-analysis-runtime.js'
import { prepareBiomcpBedRuntime } from '../adapters/biomcp-bed-runtime.js'
import { isReviewedBiomcpWhoRuntime } from '../adapters/biomcp-who-runtime.js'
import { downloadReviewedPythonArtifact, prepareReviewedPythonWheels } from '../runtime/reviewed-python-wheels.js'
import { PAPER_SEARCH_MCP_REQUIREMENT, reviewedPaperSearchArtifact, reviewedPypiCliArtifactRequirements, reviewedPypiCliUsesStdioMcp } from '../runtime/pypi-mcp-compatibility.js'
import { probePythonHttpCli, reviewedPythonHttpCli, reviewedPythonHttpCliPath, pythonHttpCliLaunch } from '../runtime/python-http-cli.js'
import { applyPythonCliLookupRepair } from '../runtime/python-cli-lookup-repair.js'
import { CliActivationRollbackError, CliSelectionRequired, GithubLocator, GithubReleaseLocator, InstallOptions, InstallPlan, InstallationReceipt, NpmResolution, PreparedMcp, PypiResolution, RemoteMcpLookup, ResolvedCliArtifact, ResolvedGithub } from './types.js'
import { assertOwnedPath, beginStartupCheck, boundedBody, boundedJson, clearIncompleteProvider, CLI_FETCH_ATTEMPTS, CLI_RETRY_DELAYS_MS, completeStartupCheck, COMPONENT_TYPES, defaultFetch, describeFetchError, dshHome, exactCatalogMatch, FRAMEWORK_CONSOLE_SCRIPTS, installationId, installExecution, isSafeRegularFile, missingNodePackageName, NPM_PACKAGE, npmDependencyEnvironment, packageJsonSourceIdentity, parseAllowBuildKey, parsePypiLocator, platformAssetMatch, providerEnvironment, providerTreeIntegrity, publishPreparedDirectory, readInstallationReceipt, replaceTextFile, runtimePlatform, SAFE_COMMAND, sha256Bytes, slug, sourceNodeInterpreter, startupRequested, stripCollisionHint, toolUniverseDependencyRequirements, USER_AGENT, verifyProviderReceipt, VERSION, withInstallStateLock } from './shared.js'
import { cloneEnvGroupVenv, currentPythonWheelTags, ensureVenvPip, groupingPythonRequirements, inspectPythonWheelRequirements, inspectWheelConsoleScripts, installPythonDependencyWheels, legacyFastMcpResolutionRequirements, listPackageConsoleScripts, listVenvConsoleScripts, probeStdioMcpToolsOrConfigure, providerVenvEnvironment, pyprojectConsoleScripts, pyprojectProjectIdentity, pythonCommand, pythonConsoleLaunch, pythonModuleLaunch, pythonProxyRequirements, selectPypiCliWheel, validateResolvedPythonWheels, venvEntrypoint, venvPipCommand, venvPython, verifyProxyWheel, wheelMatchesTags } from './python.js'
import { catalogMatch, compileGithubNpmTypescript, detectGithubType, fetchJson, githubGitTreeEntries, githubLocalUnitTreePaths, githubRaw, githubSourcePackagePlan, githubTree, inspectGithubLocalUnits, isRetryableGithubFetchError, parseGithubLocator, parseGithubReleaseLocator, recoverGithubNpmEntrypoint, resolveGithub, resolvePackageEntrypoint, safeGithubSubpath, tryGithubRaw, verifyGithubSourcePackageReceipt } from './github.js'
import { ensureLegacyFastMcp, mcpArgs, mcpProviderEnvironment, prepareMcpRuntimeDirectory, probeNpmMcpOrInstallMissing, probeStdioMcpToolsPinned, rebuildNpmNativeDependency, smitheryName, validateRemoteMcpHost } from './mcp.js'

function normalizeCommand(value: string): string {
  return stripCollisionHint(value).toLowerCase().replaceAll('_', '-').replace(/^@[^/]+\//, '')
}

export function cliProtocol(plan: InstallPlan): NonNullable<InstallPlan['details']['cliProtocol']> {
  const { providerKind, packageName = '', version = '', integrity = '', bin = '', entrypoint = bin, repository = '' } = plan.details
  const revision = plan.revision ?? ''
  if (reviewedPythonHttpCli({ ...plan.details, revision: plan.revision }) !== undefined) return 'http-mcp'
  if (providerKind === 'npm' && reviewedRegistryBinStartsStdioMcp(packageName, version, integrity, bin)
    || providerKind === 'pypi-cli' && reviewedPypiCliUsesStdioMcp({ type: plan.type, packageName, version, integrity, entrypoint })
    || ['github-pypi', 'github-npm'].includes(providerKind ?? '') && reviewedCliUsesStdioMcp(repository, revision, packageName, entrypoint)
    || providerKind === 'github-npm' && reviewedNodeSourceEntrypoint(repository, revision, packageName, version)?.kind === 'stdio-server') return 'stdio-mcp'
  return plan.details.sourceEntrypointKind === 'cli' ? 'argv' : 'unverified'
}

function isMeaningfulCommandFuzzy(token: string, hint: string): boolean {
  if (token === hint) return true
  if (token.includes(hint)) return hint.length >= 4
  if (hint.includes(token)) return token.length >= 5 && token.length * 2 >= hint.length
  return false
}

/** Pick one declared command when inventory selection is a tool name, scoped package, or one of several bins. */
export function selectDeclaredCommand(requested: string | undefined, packageName: string, available: string[], label: 'bin' | 'console script'): string {
  const hint = requested === undefined || requested.trim() === '' ? undefined : stripCollisionHint(requested.trim())
  let commands = available.filter(name => SAFE_COMMAND.test(name))
  if (label === 'console script') {
    const appCommands = commands.filter(name => !FRAMEWORK_CONSOLE_SCRIPTS.has(name.toLowerCase()) || name === hint)
    if (appCommands.length > 0) commands = appCommands
  }
  if (commands.length === 0) {
    if (available.length > 0) throw new Error(label === 'bin' ? 'npm package declares an invalid bin name' : 'Python entrypoint is invalid')
    throw new Error(label === 'bin' ? 'npm package has multiple or unknown bins; pass --bin <name>' : 'PyPI MCP package has multiple or unknown console scripts; select one explicitly')
  }
  if (hint !== undefined && commands.includes(hint)) return hint
  if (commands.length === 1) return commands[0]!
  const normalizedPackage = normalizeCommand(packageName)
  const byPackage = commands.filter(name => normalizeCommand(name) === normalizedPackage)
  if (byPackage.length === 1) return byPackage[0]!
  if (byPackage.length > 1) return byPackage.find(name => name === packageName) ?? byPackage.find(name => name === hint) ?? byPackage[0]!
  if (hint !== undefined) {
    const normalizedHint = normalizeCommand(hint)
    const exact = commands.filter(name => normalizeCommand(name) === normalizedHint)
    if (exact.length === 1) return exact[0]!
    const fuzzy = commands.filter(name => isMeaningfulCommandFuzzy(normalizeCommand(name), normalizedHint))
    if (fuzzy.length === 1) return fuzzy[0]!
  }
  throw new Error(label === 'bin' ? 'npm package has multiple or unknown bins; pass --bin <name>' : 'PyPI MCP package has multiple or unknown console scripts; select one explicitly')
}

export function parseNpmLocator(input: string, overrideBin?: string): { packageName: string; requestedVersion?: string; bin?: string; serverName?: string; args: string[] } | undefined {
  if (!input.startsWith('npm:')) return undefined
  const raw = input.slice(4)
  const queryAt = raw.indexOf('?')
  const packageAndVersion = queryAt === -1 ? raw : raw.slice(0, queryAt)
  const params = new URLSearchParams(queryAt === -1 ? '' : raw.slice(queryAt + 1))
  for (const key of params.keys()) if (!['bin', 'serverName', 'arg'].includes(key)) throw new Error(`npm source query parameter ${key} is not supported`)
  const queryBin = params.get('bin') ?? undefined
  const delimiter = packageAndVersion.lastIndexOf('@')
  const hasVersion = delimiter > (packageAndVersion.startsWith('@') ? packageAndVersion.indexOf('/') : 0)
  const packageName = hasVersion ? packageAndVersion.slice(0, delimiter) : packageAndVersion
  const requestedVersion = hasVersion ? packageAndVersion.slice(delimiter + 1) : undefined
  if (!NPM_PACKAGE.test(packageName)) throw new Error('npm source has an invalid package name')
  if (requestedVersion !== undefined && !VERSION.test(requestedVersion)) throw new Error('npm source must use an exact version')
  const bin = overrideBin ?? queryBin
  const serverName = params.get('serverName') ?? undefined
  if (serverName !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(serverName)) throw new Error('MCP serverName is invalid')
  const args = params.getAll('arg')
  if (args.some(value => /[\0\r\n]/.test(value))) throw new Error('MCP argument is invalid')
  return { packageName, ...(requestedVersion === undefined ? {} : { requestedVersion }), ...(bin === undefined ? {} : { bin }), ...(serverName === undefined ? {} : { serverName }), args }
}

export async function resolveNpm(input: string, overrideBin: string | undefined, cwd: string, runner: typeof run): Promise<NpmResolution> {
  const parsed = parseNpmLocator(input, overrideBin)
  if (parsed === undefined) throw new Error('npm installation requires an npm: source')
  const target = `${parsed.packageName}@${parsed.requestedVersion ?? 'latest'}`
  const view = await runner(npmArgv('view', target, 'version', 'bin', 'dist.integrity', '--json'), { cwd, timeoutMs: 60_000 })
  if (view.exitCode !== 0) throw new Error(`could not resolve npm package: ${view.stderr.trim() || view.stdout.trim()}`)
  let body: unknown
  try {
    body = JSON.parse(view.stdout)
  } catch {
    throw new Error('npm returned invalid package metadata')
  }
  const metadata = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  const version = typeof metadata.version === 'string' ? metadata.version : parsed.requestedVersion
  if (version === undefined || !VERSION.test(version)) throw new Error('npm did not return an exact supported version')
  const integrity = typeof metadata['dist.integrity'] === 'string' ? metadata['dist.integrity'] : ''
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) throw new Error('npm did not return a valid SHA-512 dist.integrity')
  const bins = metadata.bin
  const binMap: Record<string, string> = typeof bins === 'string'
    ? { [parsed.packageName.split('/').at(-1)!]: bins }
    : bins !== null && typeof bins === 'object' && !Array.isArray(bins)
      ? Object.fromEntries(Object.entries(bins).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
  const availableBins = Object.keys(binMap)
  const bin = selectDeclaredCommand(parsed.bin, parsed.packageName, availableBins, 'bin')
  const binEntrypoint = binMap[bin]!.replace(/^\.\//, '')
  if (binEntrypoint.startsWith('/') || binEntrypoint.includes('\\') || binEntrypoint.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) throw new Error('npm package declares an unsafe bin entrypoint')
  return { packageName: parsed.packageName, version, bin, binEntrypoint, integrity }
}

function safeCliEntrypoint(value: string): string {
  const normalized = value.replace(/^\.\//, '')
  if (normalized.length === 0 || normalized.length > 240 || normalized.includes('\\') || normalized.startsWith('/') || normalized.split('/').some(part => !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(part))) throw new Error('CLI entrypoint is unsafe')
  return normalized
}

async function downloadCliArtifact(url: string, fetcher: typeof fetch, lookup: RemoteMcpLookup | undefined, label: string): Promise<Uint8Array> {
  let endpoint = new URL(url)
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (endpoint.protocol !== 'https:' || endpoint.username !== '' || endpoint.password !== '') throw new Error(`${label} must use a credential-free HTTPS URL`)
    await validateRemoteMcpHost(endpoint, lookup, label)
    let lastError: unknown
    for (let attempt = 0; attempt < CLI_FETCH_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetcher(endpoint, { headers: { Accept: 'application/octet-stream', 'User-Agent': USER_AGENT }, redirect: 'manual', signal: AbortSignal.timeout(600_000) })
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          void response.body?.cancel().catch(() => undefined)
          const location = response.headers.get('location')
          if (location === null || redirects === 5) throw new Error(`${label} has an invalid or excessive redirect chain`)
          endpoint = new URL(location, endpoint)
          lastError = undefined
          break
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined)
          throw new Error(`${label} download returned HTTP ${response.status}`)
        }
        return await boundedBody(response, 128 * 1024 * 1024, `${label} exceeds 128 MiB`)
      } catch (error) {
        lastError = error
        if (!isRetryableGithubFetchError(error) || attempt === CLI_FETCH_ATTEMPTS - 1) {
          const message = describeFetchError(error, endpoint)
          throw new Error(`${label} download failed: ${message}`, { cause: error })
        }
        await new Promise(resolve => setTimeout(resolve, CLI_RETRY_DELAYS_MS[attempt] ?? CLI_RETRY_DELAYS_MS.at(-1)!))
      }
    }
    if (lastError !== undefined) throw lastError
  }
  throw new Error(`${label} has an excessive redirect chain`)
}

async function inspectArchiveEntrypoints(bytes: Uint8Array, repo: string, stripComponents: number): Promise<{ candidates: string[]; files: Set<string> }> {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-med-zip-inspect-'))
    const file = join(directory, 'asset.zip')
    try {
      await writeFile(file, bytes, { flag: 'wx' })
      const inspected = await inspectCliZip(file, stripComponents)
      const files = new Set(inspected.map(item => item.path))
      const candidates = inspected.filter(item => item.executable || basename(item.path).toLowerCase().replace(/\.exe$/, '') === repo.toLowerCase().replace(/[-_.]/g, '')).map(item => item.path)
      return { candidates: [...new Set(candidates)].sort(), files }
    } finally { await rm(directory, { recursive: true, force: true }) }
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-med-archive-inspect-'))
  const file = join(directory, 'asset.tar.gz')
  try {
    await writeFile(file, bytes, { flag: 'wx' })
    const { list } = await import('tar')
    const candidates: string[] = []
    const files = new Set<string>()
    let entries = 0
    let extractedBytes = 0
    await list({
      file,
      strict: true,
      onReadEntry(entry) {
        entries += 1
        if (entries > 10_000) throw new Error('CLI archive contains too many entries')
        if (!['File', 'OldFile', 'Directory'].includes(entry.type)) throw new Error(`CLI archive contains unsupported entry type ${entry.type}`)
        if (entry.type === 'Directory') return
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('CLI archive contains an invalid file size')
        extractedBytes += entry.size
        if (extractedBytes > 512 * 1024 * 1024) throw new Error('CLI archive exceeds the 512 MiB inspection limit')
        const original = safeCliEntrypoint(entry.path)
        const parts = original.split('/').slice(stripComponents)
        if (parts.length === 0) return
        const path = safeCliEntrypoint(parts.join('/'))
        files.add(path)
        const name = basename(path).toLowerCase().replace(/\.exe$/, '')
        const executableMode = ((entry.mode ?? 0) & 0o111) !== 0
        if (name === repo.toLowerCase() || name === repo.toLowerCase().replace(/[-_.]/g, '') || executableMode || path.toLowerCase().endsWith('.exe')) candidates.push(path)
      },
    })
    return { candidates: [...new Set(candidates)].sort(), files }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function resolveGithubReleaseCli(locator: GithubReleaseLocator, options: InstallOptions, catalog?: CatalogEntry): Promise<ResolvedCliArtifact> {
  const catalogArtifact = catalog?.install.artifacts?.[runtimePlatform() as keyof NonNullable<CatalogEntry['install']['artifacts']>]
  if (catalog !== undefined) {
    if (catalogArtifact === undefined) throw new Error(`catalog CLI does not support ${runtimePlatform()}`)
    const version = locator.release.replace(/^v/, '')
    return { providerKind: 'github-release', owner: locator.owner, repo: locator.repo, release: locator.release, url: catalogArtifact.url, version, sha256: catalogArtifact.sha256, artifactKind: catalogArtifact.kind, entrypoint: catalogArtifact.entrypoint, stripComponents: catalogArtifact.stripComponents ?? 0 }
  }
  const releaseUrl = new URL(`https://api.github.com/repos/${locator.owner}/${locator.repo}/releases/tags/${encodeURIComponent(locator.release)}`)
  const body = await fetchJson(options.fetch ?? globalThis.fetch, releaseUrl) as Record<string, unknown>
  if (body.draft === true) throw new Error('GitHub Release is a draft')
  if (body.prerelease === true) throw new Error('GitHub prereleases are not accepted for direct CLI installation')
  if (body.tag_name !== locator.release || (!Number.isInteger(body.id) && typeof body.id !== 'string')) throw new Error('GitHub returned inconsistent release metadata')
  const rawAssets = Array.isArray(body.assets) ? body.assets : []
  const candidates = rawAssets.flatMap(raw => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
    const item = raw as Record<string, unknown>
    if ((typeof item.id !== 'number' && typeof item.id !== 'string') || typeof item.name !== 'string' || basename(item.name) !== item.name || typeof item.browser_download_url !== 'string' || item.state !== 'uploaded' || (typeof item.size === 'number' && (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > 128 * 1024 * 1024)) || !platformAssetMatch(item.name)) return []
    let assetUrl: URL
    try { assetUrl = new URL(item.browser_download_url) } catch { return [] }
    const expectedPrefix = `/repos/${locator.owner}/${locator.repo}/releases/download/`
    const browserPrefix = `/${locator.owner}/${locator.repo}/releases/download/${encodeURIComponent(locator.release)}/`
    if (assetUrl.protocol !== 'https:' || assetUrl.hostname.toLowerCase() !== 'github.com' || assetUrl.username !== '' || assetUrl.password !== '' || assetUrl.search !== '' || assetUrl.hash !== '' || (!assetUrl.pathname.startsWith(browserPrefix) && !assetUrl.pathname.startsWith(expectedPrefix))) return []
    return [{ id: String(item.id), name: item.name, url: assetUrl.toString() }]
  })
  const selected = locator.asset === undefined
    ? candidates.length === 1 ? candidates[0] : undefined
    : candidates.find(item => item.id === locator.asset || item.name === locator.asset)
  if (selected === undefined) {
    if (candidates.length === 0) throw new Error(`GitHub Release has no supported archive or binary asset for ${runtimePlatform()}`)
    throw new CliSelectionRequired('asset', candidates.map(item => `${item.id}:${item.name}`))
  }
  const bytes = await downloadCliArtifact(selected.url, options.fetch ?? globalThis.fetch, options.lookup, 'GitHub Release asset')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const artifactKind = /\.(?:tar\.gz|tgz|zip)$/i.test(selected.name) ? 'archive' : 'binary'
  let entrypoint = locator.entrypoint ?? options.entrypoint
  if (artifactKind === 'archive') {
    const inspected = await inspectArchiveEntrypoints(bytes, locator.repo, options.stripComponents ?? 0)
    if (entrypoint === undefined && inspected.candidates.length !== 1) {
      if (inspected.candidates.length === 0) throw new Error('GitHub Release archive has no executable candidate after --strip-components; pass --entrypoint <path>')
      throw new CliSelectionRequired('entrypoint', inspected.candidates)
    }
    const selectedEntrypoint = entrypoint ?? inspected.candidates[0]
    if (selectedEntrypoint === undefined) throw new Error('GitHub Release archive has no selected entrypoint')
    const normalizedEntrypoint = safeCliEntrypoint(selectedEntrypoint)
    if (!inspected.files.has(normalizedEntrypoint)) throw new Error(`GitHub Release archive does not contain entrypoint ${normalizedEntrypoint} after --strip-components`)
    entrypoint = normalizedEntrypoint
  }
  if (entrypoint === undefined) entrypoint = selected.name
  if (artifactKind === 'binary' && basename(entrypoint) !== entrypoint) throw new Error('binary CLI entrypoint must be a single file name')
  const version = locator.release.replace(/^v/, '')
  if (!VERSION.test(version)) throw new Error('GitHub Release tag must contain an exact semantic version')
  return { providerKind: 'github-release', owner: locator.owner, repo: locator.repo, release: locator.release, releaseId: String(body.id), asset: `${selected.id}:${selected.name}`, url: selected.url, version, sha256, artifactKind, entrypoint: safeCliEntrypoint(entrypoint), stripComponents: options.stripComponents ?? 0 }
}

export function resolveFixedUrlCli(input: string, options: InstallOptions): ResolvedCliArtifact | undefined {
  const archive = input.startsWith('archive+https://')
  const binary = input.startsWith('binary+https://')
  if (!archive && !binary) return undefined
  const url = input.slice(input.indexOf('+') + 1)
  const endpoint = new URL(url)
  if (endpoint.protocol !== 'https:' || endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '') throw new Error('fixed CLI URL must be credential-free HTTPS without query or fragment')
  if (options.version === undefined || !VERSION.test(options.version)) throw new Error('fixed CLI URL requires --version <exact-semver>')
  const sha256 = options.sha256?.toLowerCase()
  if (sha256 === undefined || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('fixed CLI URL requires --sha256 <64-hex>')
  if (options.entrypoint === undefined) throw new Error('fixed CLI URL requires --entrypoint <file-or-path>')
  const entrypoint = safeCliEntrypoint(options.entrypoint)
  if (binary && basename(entrypoint) !== entrypoint) throw new Error('binary CLI entrypoint must be a single file name')
  return { providerKind: archive ? 'archive-url' : 'binary-url', url: endpoint.toString(), version: options.version, sha256, artifactKind: archive ? 'archive' : 'binary', entrypoint, stripComponents: archive ? options.stripComponents ?? 0 : 0 }
}

export async function resolvePypi(input: string, fetcher: typeof fetch, catalog: CatalogEntry | undefined, options: InstallOptions): Promise<PypiResolution> {
  const parsed = parsePypiLocator(input)
  if (parsed === undefined) throw new Error('Python installation requires a pypi: source')
  const versionPath = parsed.requestedVersion === undefined ? '' : `/${encodeURIComponent(parsed.requestedVersion)}`
  const response = await fetcher(`https://pypi.org/pypi/${encodeURIComponent(parsed.packageName)}${versionPath}/json`, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`PyPI returned HTTP ${response.status}`)
  const body = await boundedJson(response, 'PyPI') as Record<string, unknown>
  const info = body.info !== null && typeof body.info === 'object' && !Array.isArray(body.info) ? body.info as Record<string, unknown> : {}
  const version = typeof info.version === 'string' ? info.version : parsed.requestedVersion
  if (version === undefined || !isExactPythonVersion(version)) throw new Error('PyPI did not return an exact supported version')
  if (parsed.requestedVersion !== undefined && version !== parsed.requestedVersion) {
    const runner = options.run ?? run
    const cwd = resolve(options.cwd ?? process.cwd())
    const python = await pythonCommand(runner, cwd)
    if (!await pythonVersionsEquivalent(python, parsed.requestedVersion, version, { cwd, env: providerEnvironment(), run: runner })) {
      throw new Error('PyPI returned a different version than requested')
    }
  }
  const wheels = Array.isArray(body.urls) ? body.urls.filter(raw => raw !== null && typeof raw === 'object' && (raw as { packagetype?: unknown }).packagetype === 'bdist_wheel') as Record<string, unknown>[] : []
  let inspectedWheelBytes: Uint8Array | undefined
  let wheel: Record<string, unknown> | undefined
  if (parsed.kind === 'cli') {
    const supportedTags = await currentPythonWheelTags(options)
    const compatibleMetadata = wheels.filter(raw => typeof raw.filename === 'string' && wheelMatchesTags(raw.filename, supportedTags))
    if (compatibleMetadata.length === 0) throw new Error(`PyPI does not publish a compatible binary wheel for ${runtimePlatform()}`)
    if (compatibleMetadata.some(raw => typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 1 || raw.size > 128 * 1024 * 1024)) throw new Error('PyPI compatible wheel metadata is missing a safe size or exceeds 128 MiB')
    const selected = await selectPypiCliWheel(wheels, parsed.packageName, version, options)
    wheel = selected.wheel
    inspectedWheelBytes = selected.bytes
  } else {
    const supportedTags = await currentPythonWheelTags(options)
    const platform = runtimePlatform()
    const supportedX64 = platform === 'linux-x64' || platform === 'win32-x64'
    const dataRoute = toolUniverseDataRoute(catalog?.id)
    if (isToolUniverseRService(dataRoute?.id)) assertToolUniverseRPlatform()
    if (dataRoute?.id === toolUniverseBoltz.id && !supportedX64) {
      throw new Error('The reviewed Boltz2 CPU engine requires Linux x86-64 or Windows x64')
    }
    if (dataRoute?.id === 'macs3'
      && (platform !== 'linux-x64' || !supportedTags.has('cp313-cp313-linux_x86_64'))) {
      throw new Error('The reviewed MACS3 source build requires Linux x86-64 with CPython 3.13')
    }
    if (dataRoute?.id === 'milo'
      && (!supportedX64 || !supportedTags.has(platform === 'win32-x64' ? 'cp313-cp313-win_amd64' : 'cp313-cp313-linux_x86_64'))) {
      throw new Error('The reviewed Milo dependencies require Linux x86-64 or Windows x64 with CPython 3.13')
    }
    if (dataRoute?.id === toolUniverseChrombpnet.id
      && (!supportedX64 || !wheelMatchesTags(toolUniverseChrombpnetWheelsFor(platform)[0].filename, supportedTags))) {
      throw new Error('The reviewed ChromBPNet TensorFlow wheel requires Linux x86-64 (glibc 2.27+) or Windows x64 with CPython 3.13')
    }
    const cpuTorch = toolUniverseCpuWheels(dataRoute?.id, platform).find(artifact => artifact.filename.startsWith('torch-'))
    if (cpuTorch !== undefined
      && (!supportedX64 || !wheelMatchesTags(cpuTorch.filename, supportedTags))) {
      throw new Error('The reviewed ToolUniverse CPU PyTorch wheel requires Linux x86-64 (glibc 2.28+) or Windows x64 with CPython 3.13')
    }
    wheel = wheels.filter(raw => typeof raw.filename === 'string' && wheelMatchesTags(raw.filename, supportedTags)).sort((left, right) => {
      const leftUniversal = /-py3-none-any\.whl$/i.test(String(left.filename)) ? 0 : 1
      const rightUniversal = /-py3-none-any\.whl$/i.test(String(right.filename)) ? 0 : 1
      return leftUniversal - rightUniversal || String(left.filename).localeCompare(String(right.filename))
    })[0]
  }
  if (wheel === undefined) throw new Error(`PyPI does not publish a compatible binary wheel for ${runtimePlatform()}`)
  const wheelFilename = typeof wheel.filename === 'string' ? wheel.filename : ''
  const wheelUrl = typeof wheel.url === 'string' ? wheel.url : ''
  const digests = wheel.digests !== null && typeof wheel.digests === 'object' && !Array.isArray(wheel.digests) ? wheel.digests as Record<string, unknown> : {}
  const sha256 = typeof digests.sha256 === 'string' ? digests.sha256.toLowerCase() : ''
  if (basename(wheelFilename) !== wheelFilename || !/^https:\/\/files\.pythonhosted\.org\//.test(wheelUrl) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('PyPI returned unsafe wheel metadata')
  let entrypoint = parsed.entrypoint
  if (parsed.kind === 'cli' || entrypoint === undefined) {
    let bytes = inspectedWheelBytes
    if (bytes === undefined) {
      const size = wheel.size
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > 128 * 1024 * 1024) throw new Error('PyPI compatible wheel metadata is missing a safe size or exceeds 128 MiB')
      const wheelResponse = await fetcher(wheelUrl, { redirect: 'error', signal: AbortSignal.timeout(120_000) })
      if (!wheelResponse.ok) throw new Error(`PyPI wheel returned HTTP ${wheelResponse.status}`)
      bytes = new Uint8Array(await wheelResponse.arrayBuffer())
    }
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('PyPI wheel SHA-256 does not match its metadata')
    const scripts = await inspectWheelConsoleScripts(bytes, wheelFilename, options)
    const scriptNames = scripts.map(script => script.name)
    if (entrypoint === undefined || !scriptNames.includes(entrypoint)) {
      if (parsed.kind === 'cli' && entrypoint !== undefined) throw new Error(`PyPI wheel does not declare console script ${entrypoint}`)
      entrypoint = selectDeclaredCommand(entrypoint, parsed.packageName, scriptNames, 'console script')
    }
  }
  if (entrypoint === undefined) throw new Error('PyPI MCP package exposes no console script')
  const integrity = `sha256:${sha256}`
  const reviewedIntegrity = catalog?.install.integrities?.[runtimePlatform()]
  // A py3-none-any wheel is portable across supported operating systems. Older
  // catalog rows may only record the platform used during publication, so a
  // universal wheel may match any reviewed digest.
  const universalWheel = /-py3-none-any\.whl$/i.test(wheelFilename)
  const reviewedDigests = catalog === undefined ? [] : Object.values(catalog.install.integrities ?? {})
  const universalReviewedIntegrity = universalWheel && reviewedIntegrity === undefined
    ? [...new Set(reviewedDigests)].find(value => value === integrity)
    : reviewedIntegrity
  if (catalog !== undefined && universalReviewedIntegrity === undefined) throw new Error(`catalog Python component does not support ${runtimePlatform()}`)
  if (universalReviewedIntegrity !== undefined && universalReviewedIntegrity !== integrity) throw new Error('PyPI wheel integrity no longer matches the reviewed catalog entry')
  const serverName = catalog?.install.serverName ?? parsed.serverName ?? slug(entrypoint).slice(0, 32)
  const args = catalog?.install.args ?? parsed.args
  return { packageName: parsed.packageName, version, entrypoint, wheelUrl, wheelFilename, integrity, serverName, args }
}

export async function inferType(input: string, options: InstallOptions, catalog: CatalogEntry[], fetcher: typeof fetch): Promise<{ type: ComponentType; github?: ResolvedGithub; catalog?: CatalogEntry }> {
  const declaredCli = parseGithubReleaseLocator(input) !== undefined || input.startsWith('binary+https://') || input.startsWith('archive+https://') || parsePypiLocator(input)?.kind === 'cli'
  if (options.type !== undefined) {
    if (!COMPONENT_TYPES.has(options.type)) throw new Error(`unsupported component type: ${options.type}`)
    const exactEntry = exactCatalogMatch(catalog, input)
    // 数据：显式组件类型与固定源码定位符；算法：原始同仓源码可包含多种组件，不能继承另一类型的目录身份。
    const rawGithub = parseGithubLocator(input)
    const pinnedRawSource = rawGithub?.ref !== undefined && /^[a-f0-9]{40}$/.test(rawGithub.ref)
      && rawGithub.skill === undefined && input.trim() !== exactEntry?.id
    if (exactEntry !== undefined && exactEntry.type !== options.type && !pinnedRawSource) throw new Error(`catalog entry ${exactEntry.id} has type ${exactEntry.type}, not ${options.type}`)
    const entry = catalogMatch(catalog, input, options.type)
    if (entry === undefined && options.mcpToolSelection?.adapter === 'tooluniverse-structured-config-v1' && options.type === 'mcp') {
      const toolUniverse = catalog.find(candidate => candidate.type === 'mcp'
        && candidate.providerRef === 'mcp:mims-harvard/tooluniverse'
        && candidate.install.specifier === input)
      if (toolUniverse !== undefined) return { type: 'mcp', catalog: toolUniverse }
    }
    if (declaredCli && options.type !== 'cli') throw new Error(`source declares type cli, not ${options.type}`)
    return { type: options.type, ...(entry === undefined ? {} : { catalog: entry }) }
  }
  const entry = catalogMatch(catalog, input)
  if (entry !== undefined) return { type: entry.type, catalog: entry }
  // Entry-first ToolUniverse installs carry a per-tool selection while sharing
  // one reviewed Provider target. Resolve that exact target only when the
  // internal selection is present; bare registry locators must remain untrusted.
  if (options.mcpToolSelection?.adapter === 'tooluniverse-structured-config-v1') {
    const toolUniverse = catalog.find(candidate => candidate.type === 'mcp'
      && candidate.providerRef === 'mcp:mims-harvard/tooluniverse'
      && candidate.install.specifier === input)
    if (toolUniverse !== undefined) return { type: 'mcp', catalog: toolUniverse }
  }
  if (declaredCli) return { type: 'cli' }
  if (parseNpmLocator(input, options.bin) !== undefined) return { type: 'cli' }
  if (smitheryName(input) !== undefined) return { type: 'mcp' }
  if (input.startsWith('mcp+https://')) return { type: 'mcp' }
  const locator = parseGithubLocator(input)
  if (locator !== undefined) {
    const github = await resolveGithub(locator, fetcher)
    return { type: await detectGithubType(fetcher, github), github }
  }
  throw new Error('could not determine component type; pass --type')
}

/** 数据：固定 Git 来源与原目录提示；算法：将安装目录绑定到实际读取的 manifest，保存解析证据。 */
async function inspectGithubMcpSourcePin(fetcher: typeof fetch, locator: GithubLocator, type: ComponentType, runner: typeof run = run, fallback?: SourceFallbackPin): Promise<SourceFallbackPin | undefined> {
  if (locator.subpath !== undefined && safeGithubSubpath(locator.subpath) === undefined) throw new Error('GitHub source directory is unsafe')
  const github = await resolveGithub(locator, fetcher)
  const directory = github.subpath === undefined || github.subpath === '.' ? undefined : github.subpath
  const prefix = directory === undefined ? '' : `${directory}/`
  // A missing request bin can retain an Inventory selection only when the same
  // immutable component actually declares it. An explicit request always wins.
  const declaredFallbackBin = (kind: 'npm' | 'python' | 'cargo', name: string, version: string | undefined, bins: readonly string[]): string | undefined => {
    if (type !== 'cli' || locator.bin !== undefined || fallback?.bin === undefined) return undefined
    const identity = githubIdentity(fallback.repository, fallback.revision)
    if (identity?.repositoryUrl.toLowerCase() !== github.repositoryUrl.toLowerCase() || identity.revision !== github.revision
      || (fallback.directory || '.') !== (directory || '.') || fallback.kind !== kind
      || (fallback.packageName !== undefined && fallback.packageName !== name)
      || (fallback.version !== undefined && fallback.version !== version
        && !(kind === 'python' && version === undefined && fallback.version === '0.0.0-src'))) return undefined
    return bins.includes(fallback.bin) ? fallback.bin : undefined
  }
  // Explicit paths select a component, not a search hint. Parent workspace
  // manifests may supply build context, but never replace that component.
  const readManifest = async (name: string): Promise<{ text: string; path: string; directory?: string } | undefined> => {
    for (const path of [ `${prefix}${name}` ]) {
      const text = await tryGithubRaw(fetcher, github, path)
      if (text !== undefined) return { text, path, ...(path === name || directory === undefined ? {} : { directory }) }
    }
    return undefined
  }
  const inspectNpm = async (declaredBin?: string): Promise<SourceFallbackPin | undefined> => {
    const npmManifest = await readManifest('package.json')
    const packageJson = npmManifest?.text
    if (packageJson !== undefined) {
      const identity = packageJsonSourceIdentity(packageJson)
      if (identity?.name !== undefined && identity.version !== undefined) {
        if (declaredBin && !identity.bins?.includes(declaredBin)) {
          const bin = JSON.parse(packageJson).bin
          if (typeof bin !== 'string' || identity.name.split('/').at(-1) !== declaredBin) return
        }
        const preferredBin = declaredFallbackBin('npm', identity.name, identity.version, identity.bins ?? [])
        return {
          repository: `${github.owner}/${github.repo}`,
          revision: github.revision,
          ...(npmManifest!.directory === undefined ? {} : { directory: npmManifest!.directory }),
          packageName: identity.name,
          version: identity.version,
          kind: 'npm',
          sourceManifest: npmManifest!.path,
          sourceEvidence: { [npmManifest!.path]: createHash('sha256').update(packageJson).digest('hex') },
          ...(locator.bin !== undefined ? { bin: locator.bin } : preferredBin !== undefined ? { bin: preferredBin } : identity.bin === undefined ? {} : { bin: identity.bin }),
        }
      }
    }
    return undefined
  }
  const inspectCargo = async (): Promise<SourceFallbackPin | undefined> => {
    const cargoToml = await tryGithubRaw(fetcher, github, `${prefix}Cargo.toml`)
    if (cargoToml !== undefined) {
      const workspaceManifest = directory === undefined ? undefined : await tryGithubRaw(fetcher, github, 'Cargo.toml')
      const identity = cargoPackageIdentity(cargoToml, workspaceManifest)
      if (identity.name !== undefined && identity.version !== undefined && VERSION.test(identity.version)) {
        const declaredBins = [...cargoToml.matchAll(/\[\[bin\]\]\s*\n([\s\S]*?)(?=\n\s*\[|$)/g)]
          .map(match => /^name\s*=\s*"([^"]+)"\s*$/m.exec(match[1]!)?.[1]).filter((name): name is string => name !== undefined)
        const preferredBin = declaredFallbackBin('cargo', identity.name, identity.version, [identity.name, ...declaredBins])
        return {
          repository: `${github.owner}/${github.repo}`,
          revision: github.revision,
          ...(directory === undefined ? {} : { directory }),
          packageName: identity.name,
          version: identity.version,
          kind: 'cargo',
          ...(/^version\.workspace\s*=\s*true/m.test(cargoToml) ? { localUnits: ['.'] } : {}),
          ...(locator.bin !== undefined ? { bin: locator.bin } : { bin: preferredBin ?? identity.name }),
        }
      }
    }
    return undefined
  }
  if (type === 'cli' && reviewedCliBuildKind(github.repositoryUrl, github.revision, locator.bin) === 'cargo') return await inspectCargo()
  const pythonManifest = await readManifest('pyproject.toml')
  const pyproject = pythonManifest?.text
  if (pyproject !== undefined) {
    const identity = pyprojectProjectIdentity(pyproject)
    if (identity.name !== undefined && (identity.version === undefined || isExactPythonVersion(identity.version))) {
      const scripts = pyprojectConsoleScripts(pyproject).filter(name => !FRAMEWORK_CONSOLE_SCRIPTS.has(name.toLowerCase()))
      // A Python library must not hide an explicitly requested npm executable.
      if (type === 'cli' && locator.bin && !scripts.includes(locator.bin)) {
        const npm = await inspectNpm(locator.bin)
        if (npm) return npm
      }
      const scriptBlock = /\[project\.scripts\]([\s\S]*?)(?:\n\[|\s*$)/.exec(pyproject)?.[1] ?? ''
      const declarations = [...scriptBlock.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=\s*["']([^"']+)["']/gm)].map(match => ({ name: match[1], target: match[2] }))
      const preferredBin = type === 'mcp'
        ? reviewedInventoryMcpCommand(`${github.owner}/${github.repo}`, github.revision, identity.name, identity.version ?? '', declarations)
        : declaredFallbackBin('python', identity.name, identity.version, scripts)
      // Read the explicit immutable manifest before optional layout discovery. npm/Cargo never need this tree.
      // Preserve shared/common closure; permission, quota and timeout failures cannot mean an empty tree.
      const layoutPaths = githubLocalUnitTreePaths(pythonManifest!.directory)
      const tree = await githubTree(fetcher, github, layoutPaths, runner).catch(async (error: unknown) => {
        // Preserve the HTTP body limit; only its size failure permits a narrow same-commit Git layout lookup.
        if (error instanceof Error && error.message === 'api.github.com response exceeds 12 MiB') {
          const entries = await githubGitTreeEntries(github, layoutPaths, runner)
          return new Set(entries.filter(entry => entry.type === 'blob').map(entry => entry.path))
        }
        if (error instanceof GithubHttpError && error.status === 404) return new Set<string>()
        throw error
      })
      const localUnits = inspectGithubLocalUnits(pyproject, tree, pythonManifest!.directory)
      const pythonExtras = reviewedPythonMcpExtras(github.repositoryUrl, github.revision, identity.name, identity.version ?? '', type === 'mcp' ? 'mcp' : 'cli')
      const pythonRequirements = groupingPythonRequirements(pyproject, pythonExtras)
      const module = type === 'mcp' && scripts.length === 0
        ? await reviewedPythonMcpModule(`${github.owner}/${github.repo}`, github.revision, identity.name, identity.version,
          pythonManifest!.path, pyproject, path => tryGithubRaw(fetcher, github, path))
          ?? await reviewedPythonPackagingModule(`${github.owner}/${github.repo}`, github.revision, identity.name, identity.version,
            pythonManifest!.path, pyproject, path => tryGithubRaw(fetcher, github, path)) : undefined
      const selectedBin = type === 'mcp' && preferredBin !== undefined ? preferredBin : locator.bin ?? preferredBin ?? scripts[0]
      return {
        repository: `${github.owner}/${github.repo}`,
        revision: github.revision,
        ...(pythonManifest!.directory === undefined ? {} : { directory: pythonManifest!.directory }),
        packageName: identity.name,
        version: identity.version !== undefined && isExactPythonVersion(identity.version) ? identity.version : '0.0.0-src',
        kind: 'python',
        ...(selectedBin === undefined ? {} : { bin: selectedBin }),
        ...(localUnits.length === 0 ? {} : { localUnits }),
        ...(pythonRequirements.length === 0 ? {} : { pythonRequirements }),
        sourceManifest: pythonManifest!.path,
        sourceEvidence: { [pythonManifest!.path]: createHash('sha256').update(pyproject).digest('hex') },
        ...(type === 'mcp' ? { requiredArgs: reviewedInventoryMcpArguments(`${github.owner}/${github.repo}`, github.revision, identity.name, identity.version ?? '', selectedBin, declarations) } : {}),
        ...module,
      }
    }
  }
  const npm = await inspectNpm()
  if (npm) return npm
  const setupCfg = await tryGithubRaw(fetcher, github, `${prefix}setup.cfg`)
  if (setupCfg !== undefined) {
    const identity = pyprojectProjectIdentity(setupCfg)
    if (identity.name !== undefined && identity.version !== undefined && isExactPythonVersion(identity.version)) {
      return {
        repository: `${github.owner}/${github.repo}`,
        revision: github.revision,
        ...(directory === undefined ? {} : { directory }),
        packageName: identity.name,
        version: identity.version,
        kind: 'python',
      }
    }
  }
  const setupManifest = await readManifest('setup.py')
  const setupIdentity = type === 'mcp' && setupManifest !== undefined
    ? reviewedPythonSetupIdentity(`${github.owner}/${github.repo}`, github.revision, setupManifest.text) : undefined
  if (setupIdentity !== undefined && setupManifest !== undefined) {
    return { repository: `${github.owner}/${github.repo}`, revision: github.revision, ...setupIdentity, kind: 'python',
      ...(setupManifest.directory === undefined ? {} : { directory: setupManifest.directory }),
      sourceManifest: setupManifest.path, sourceEvidence: { [setupManifest.path]: createHash('sha256').update(setupManifest.text).digest('hex') }, pythonRequirements: ['mcp>=2,<3'] }
  }
  return await inspectCargo()
}

export function cargoPackageIdentity(manifest: string, workspaceManifest?: string): { name?: string; version?: string } {
  let section = ''
  let name: string | undefined
  let version: string | undefined
  for (const raw of manifest.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim()
    const heading = /^\[\[?([^\]]+)\]\]?$/.exec(line)
    if (heading !== null) {
      section = heading[1]!.trim()
      continue
    }
    if (section !== 'package') continue
    const nameMatch = /^name\s*=\s*"([^"]+)"\s*$/.exec(line)
    if (nameMatch !== null) name = nameMatch[1]
    const versionMatch = /^version\s*=\s*"([^"]+)"\s*$/.exec(line)
    if (versionMatch !== null) version = versionMatch[1]
  }
  if (version === undefined && /^\s*version\.workspace\s*=\s*true\s*$/m.test(manifest) && workspaceManifest !== undefined) {
    const block = /\[workspace\.package\]\s*\n([\s\S]*?)(?:\n\[|$)/.exec(workspaceManifest)?.[1]
    version = block === undefined ? undefined : /^version\s*=\s*"([^"]+)"\s*$/m.exec(block)?.[1]
  }
  return { ...(name === undefined ? {} : { name }), ...(version === undefined ? {} : { version }) }
}

export async function inspectGithubMcpSourcePlan(
  type: ComponentType,
  requestedSource: string,
  effectiveSource: string,
  options: InstallOptions,
  catalog: CatalogEntry | undefined,
  home: string,
  fetcher: typeof fetch,
): Promise<InstallPlan | undefined> {
  if (!effectiveSource.startsWith('github:')) return undefined
  const locator = parseGithubLocator(effectiveSource) ?? parseGithubLocator(requestedSource)
  if (locator === undefined) return undefined
  if (options.serverName !== undefined || options.headerBindings !== undefined) {
    throw new Error('--server-name, --header-env and --header-prefix are only valid for remote MCP installs')
  }
  const pin = await inspectGithubMcpSourcePin(fetcher, locator, type, options.run ?? run, options.sourceFallback)
  if (pin === undefined) throw new Error('github source needs a Python, npm, or Cargo package name and exact version in the pinned tree')
  const kind = pin.kind === 'npm' || pin.kind === 'cargo' ? pin.kind : 'python'
  const requestedBin = type === 'cli' ? locator.bin : undefined
  const fallback = options.sourceFallback
  const inspectedIdentity = githubIdentity(pin.repository, pin.revision)!
  const fallbackIdentity = fallback === undefined ? undefined : githubIdentity(fallback.repository, fallback.revision)
  const sameSource = fallbackIdentity?.revision === inspectedIdentity.revision
    && fallbackIdentity.repositoryUrl.toLowerCase() === inspectedIdentity.repositoryUrl.toLowerCase()
  const sameComponent = sameSource && (fallback?.directory || '.') === (pin.directory || '.')
    && (fallback?.kind === undefined || fallback.kind === kind)
    && (fallback?.packageName === undefined || fallback.packageName === pin.packageName)
    && (fallback?.version === undefined || fallback.version === pin.version)
    && (fallback?.bin === undefined || pin.bin === undefined || fallback.bin === pin.bin)
  const localUnits = [...new Set([...(pin.localUnits ?? []), ...(sameComponent ? fallback?.localUnits ?? [] : [])])]
  const pythonRequirements = [...new Set([...(pin.pythonRequirements ?? []), ...(sameComponent ? fallback?.pythonRequirements ?? [] : [])])]
  const requiredArgs = [...new Set([...(pin.requiredArgs ?? []), ...(sameComponent ? fallback?.requiredArgs ?? [] : [])])]
  return githubSourcePackagePlan(type, requestedSource, { ...pin,
    ...(requestedBin === undefined ? {} : { bin: requestedBin }),
    ...(localUnits.length === 0 ? {} : { localUnits }),
    ...(pythonRequirements.length === 0 ? {} : { pythonRequirements }),
    ...(requiredArgs.length === 0 ? {} : { requiredArgs }),
  }, kind, home, catalog)
}

export function pnpmBlockedBuildKeys(blob: string, packageName?: string): string[] {
  const keys = new Set<string>()
  for (const match of blob.matchAll(/Ignored build scripts:\s*([^\n]+)/gi)) {
    for (const part of match[1]!.split(/[, \t]+/)) {
      if (/^@?[A-Za-z0-9._/-]+$/.test(part)) keys.add(part)
    }
  }
  for (const match of blob.matchAll(/['"]((?:@[^'/\s]+\/)?[^'"\s]+@git\+https:[^'"]+)['"]\s*:\s*set this to true or false/gi)) {
    keys.add(match[1]!)
  }
  if (packageName !== undefined && packageName !== '' && /allowBuilds|pnpm blocks|prepare script/i.test(blob)) keys.add(packageName)
  return [...keys]
}

export function mergePnpmAllowBuilds(text: string, keys: readonly string[]): string {
  const lines = (text.trim() === '' ? "packages:\n  - '.'" : text).replace(/\s*$/, '').split(/\r?\n/)
  let allowAt = lines.findIndex(line => /^allowBuilds:\s*$/.test(line))
  if (allowAt === -1) {
    lines.push('allowBuilds:')
    allowAt = lines.length - 1
  }
  const have = new Set<string>()
  for (let index = allowAt + 1; index < lines.length; ) {
    const match = /^\s+((?:"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+'|[A-Za-z0-9._@/-]+))\s*:(.*)$/.exec(lines[index]!)
    if (match === null) break
    const name = parseAllowBuildKey(match[1]!)
    if (have.has(name)) {
      lines.splice(index, 1)
      continue
    }
    have.add(name)
    lines[index] = `  ${JSON.stringify(name)}: true`
    index += 1
  }
  const additions = keys.filter(key => !have.has(key)).map(key => `  ${JSON.stringify(key)}: true`)
  if (additions.length > 0) lines.splice(allowAt + 1, 0, ...additions)
  return `${lines.join('\n')}\n`
}

export async function writePnpmAllowBuilds(profileDir: string, keys: string[]): Promise<void> {
  const path = join(profileDir, 'pnpm-workspace.yaml')
  const text = await readFile(path, 'utf8').catch(() => "packages:\n  - '.'\n")
  await mkdir(profileDir, { recursive: true })
  await writeFile(path, mergePnpmAllowBuilds(text, keys))
}

function npmDependencyLockIntegrity(lock: unknown): string {
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('npm MCP lockfile is invalid')
  const packages = (lock as { packages?: unknown }).packages
  if (packages === null || typeof packages !== 'object' || Array.isArray(packages)) throw new Error('npm MCP lockfile has no package graph')
  const rows = Object.entries(packages as Record<string, unknown>)
    .filter(([path, value]) => path !== '' && value !== null && typeof value === 'object' && !Array.isArray(value) && (value as { link?: unknown }).link !== true)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, raw]) => {
      const value = raw as Record<string, unknown>
      return {
        path: path.replace(/\\/g, '/'),
        version: typeof value.version === 'string' ? value.version : null,
        resolved: typeof value.resolved === 'string' ? value.resolved : null,
        integrity: typeof value.integrity === 'string' ? value.integrity : null,
        dev: value.dev === true,
        optional: value.optional === true,
      }
    })
  if (rows.length === 0) throw new Error('npm MCP lockfile package graph is empty')
  return `sha256:${createHash('sha256').update(JSON.stringify(rows)).digest('hex')}`
}

function reviewedNpmMcpDependencies(plan: InstallPlan): Record<string, string> {
  const details = plan.details
  return {
    [details.packageName!]: details.version!,
    ...biomcpAnalysisRootPeers(details, details.npmRuntimeRequirements ?? []),
    ...(reviewedHealthcareNpmArtifact(details.packageName, details.version, details.integrity, details.bin)
      ? { 'dicom-parser': HEALTHCARE_DICOM_PARSER_VERSION } : {}),
  }
}

function validateReviewedNpmLock(content: string, plan: InstallPlan): unknown {
  let lock: unknown
  try {
    lock = JSON.parse(content) as unknown
  } catch {
    throw new Error('reviewed npm MCP lockfile is not valid JSON')
  }
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) throw new Error('reviewed npm MCP lockfile is invalid')
  const source = lock as { lockfileVersion?: unknown; packages?: unknown }
  if (source.lockfileVersion !== 3) throw new Error('reviewed npm MCP lockfile must use lockfileVersion 3')
  if (source.packages === null || typeof source.packages !== 'object' || Array.isArray(source.packages)) throw new Error('reviewed npm MCP lockfile has no package graph')
  const packages = source.packages as Record<string, unknown>
  const root = packages['']
  if (root === null || typeof root !== 'object' || Array.isArray(root)) throw new Error('reviewed npm MCP lockfile has no root package')
  const dependencies = (root as { dependencies?: unknown }).dependencies
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) throw new Error('reviewed npm MCP lockfile has no root dependency')
  const dependencyEntries = Object.entries(dependencies as Record<string, unknown>)
  const expectedRoot = reviewedNpmMcpDependencies(plan)
  if (JSON.stringify(dependencyEntries.sort(([a],[b]) => a.localeCompare(b))) !== JSON.stringify(Object.entries(expectedRoot).sort(([a],[b]) => a.localeCompare(b)))) {
    throw new Error('reviewed npm MCP lockfile root does not match the catalog package')
  }
  const packageEntry = packages[`node_modules/${plan.details.packageName}`]
  if (packageEntry === null || typeof packageEntry !== 'object' || Array.isArray(packageEntry)) throw new Error('reviewed npm MCP lockfile is missing the catalog package')
  const published = packageEntry as { version?: unknown; integrity?: unknown }
  if (published.version !== plan.details.version || published.integrity !== plan.details.integrity) throw new Error('reviewed npm MCP lockfile package identity does not match the catalog')
  for (const [path, raw] of Object.entries(packages)) {
    if (path === '' || raw === null || typeof raw !== 'object' || Array.isArray(raw) || (raw as { link?: unknown }).link === true) continue
    const item = raw as { resolved?: unknown; integrity?: unknown }
    let resolved: URL
    try { resolved = new URL(String(item.resolved ?? '')) } catch { throw new Error(`reviewed npm MCP lockfile package ${path} has no safe registry source`) }
    if (resolved.protocol !== 'https:' || resolved.hostname !== 'registry.npmjs.org' || resolved.username !== '' || resolved.password !== '' || typeof item.integrity !== 'string') {
      throw new Error(`reviewed npm MCP lockfile package ${path} has no safe registry source`)
    }
  }
  if (plan.details.lockIntegrity !== undefined && npmDependencyLockIntegrity(lock) !== plan.details.lockIntegrity) throw new Error('reviewed npm MCP lockfile graph does not match the catalog')
  return lock
}

async function readReviewedNpmLock(plan: InstallPlan): Promise<string | undefined> {
  const path = plan.details.lockFilePath
  const expected = plan.details.lockFileSha256
  if (path === undefined && expected === undefined) return undefined
  if (path === undefined || expected === undefined) throw new Error('reviewed npm MCP lockfile metadata is incomplete')
  const info = await lstat(path).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) throw new Error('reviewed npm MCP lockfile is missing or unsafe')
  const content = await readFile(path, 'utf8')
  if (sha256Bytes(content) !== expected) throw new Error('reviewed npm MCP lockfile content does not match the catalog')
  validateReviewedNpmLock(content, plan)
  return content
}

function npmStdioLaunch(entrypoint: string, extraArgs: readonly string[] = [], plan?: InstallPlan): { command: string; args: string[] } {
  const configured = plan?.type === 'mcp' ? fhirDslLaunch(plan, entrypoint) ?? langcareMcpLaunch(plan.details, entrypoint, extraArgs) : undefined
  if (configured !== undefined) return configured
  if (/\.(?:js|mjs|cjs|ts)$/i.test(entrypoint)) return { command: (plan && directNodes.get(plan)) ?? process.execPath, args: [entrypoint, ...extraArgs] }
  return { command: entrypoint, args: [...extraArgs] }
}

async function inspectNpmProvider(root: string, plan: InstallPlan): Promise<string> {
  const packageRoot = join(root, 'node_modules', ...plan.details.packageName!.split('/'))
  const manifestPath = join(packageRoot, 'package.json')
  const info = await lstat(manifestPath).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) throw new Error('npm MCP package manifest is missing or unsafe')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
  if (manifest.name !== plan.details.packageName || manifest.version !== plan.details.version) throw new Error('installed npm MCP identity does not match the reviewed plan')
  const lockContent = await readFile(join(root, 'package-lock.json'), 'utf8')
  if (plan.details.lockFileSha256 !== undefined && sha256Bytes(lockContent) !== plan.details.lockFileSha256) throw new Error('installed npm MCP lockfile does not match the reviewed lock')
  const lock = JSON.parse(lockContent) as { packages?: Record<string, { integrity?: unknown }> }
  const lockKey = `node_modules/${plan.details.packageName}`
  if (lock.packages?.[lockKey]?.integrity !== plan.details.integrity) throw new Error('installed npm MCP lockfile integrity does not match the reviewed plan')
  if (plan.details.lockFileSha256 !== undefined && plan.details.lockIntegrity !== undefined && npmDependencyLockIntegrity(lock) !== plan.details.lockIntegrity) throw new Error('npm MCP dependency graph no longer matches the reviewed catalog lock')
  const entrypoint = await resolvePackageEntrypoint(packageRoot, plan.details.binEntrypoint!, manifest)
  plan.details.binEntrypoint = relative(packageRoot, entrypoint).replaceAll('\\', '/')
  return entrypoint
}

async function rejectNpmLifecycleScripts(root: string, packageName: string, required = true): Promise<void> {
  const manifestPath = join(root, 'node_modules', ...packageName.split('/'), 'package.json')
  const info = await lstat(manifestPath).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) throw new Error('npm package manifest is missing or unsafe')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: unknown; scripts?: unknown }
  const scripts = manifest.scripts !== null && typeof manifest.scripts === 'object' && !Array.isArray(manifest.scripts) ? manifest.scripts as Record<string, unknown> : {}
  const blocked = ['preinstall', 'install', 'postinstall'].find(name => typeof scripts[name] === 'string')
  if (blocked !== undefined && required) throw new Error(`dependency ${packageName} declares blocked ${blocked} script`)
}

async function prepareAppleHealthDuckDb(root: string, plan: InstallPlan, runner: typeof run, installing: boolean): Promise<void> {
  const { packageName, version, bin, lockFileSha256 } = plan.details
  if (packageName !== '@neiltron/apple-health-mcp' || version !== '1.4.5' || bin !== 'apple-health-mcp'
    || lockFileSha256 !== 'sha256:6364cbdcc179fcb47e3cb87e70b82fa0a51c32f34230d2202c816d7f2372ccf9') return
  // Preparation leaves startup to the Agent. Complete this fixed release's
  // locked native dependency before hashing the provider, even without a probe.
  const binding = join(root, 'node_modules', 'duckdb', 'lib', 'binding', 'duckdb.node')
  if (await isSafeRegularFile(binding)) return
  if (installing) await rebuildNpmNativeDependency(root, 'duckdb', runner)
  if (!await isSafeRegularFile(binding)) throw new Error('Apple Health MCP requires the DuckDB native binding in its owned provider')
}

// Data: one planned npm MCP and an isolated DSH home.
// Algorithm: install into a fresh staging provider with a staging-local npm cache, audit it, probe it, then atomically publish it.
export async function prepareNpmMcp(plan: InstallPlan, options: InstallOptions): Promise<PreparedMcp> {
  const provider = plan.details.providerPath!
  const args = mcpArgs(plan)
  const reviewedLock = await readReviewedNpmLock(plan)
  await prepareMcpRuntimeDirectory(plan, options)
  const rMirrorPath = reviewedBiomcpRMirrorPath(plan.details)
  const pubmedRuntime = isReviewedPancrePalPubmedArtifact(plan.details) ? plan.details.runtimeDirectory : undefined
  let replaceLegacyPubmedProvider = false
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('npm MCP provider target is not a safe directory')
    if (!(await clearIncompleteProvider(provider))) {
      try {
        await verifyProviderReceipt(provider, plan, 'npm-mcp')
      } catch (error) {
        if (pubmedRuntime === undefined || reviewedLock === undefined || !(error instanceof Error)
          || !('code' in error) || error.code !== 'PROVIDER_TREE_CHANGED'
          || !('runtimeDirectoryIsolated' in error) || error.runtimeDirectoryIsolated !== false) throw error
        const cache = await lstat(join(provider, 'cache')).catch(() => undefined)
        if (cache?.isDirectory() !== true || cache.isSymbolicLink()) throw error
        replaceLegacyPubmedProvider = true
      }
      if (!replaceLegacyPubmedProvider) {
        await preparePancrePalFulltextRuntime(provider, plan.details, 'verify')
        await prepareBiomcpBedRuntime(provider, plan.details, plan.details.npmRuntimePolicy, 'verify')
        await verifyBiomcpAnalysisPeer(provider, plan.details, plan.details.npmRuntimeRequirements ?? [])
        const entrypoint = await inspectNpmProvider(provider, plan)
        await prepareAppleHealthDuckDb(provider, plan, options.run ?? run, false)
        const launch = npmStdioLaunch(entrypoint, args, plan)
        const probe = await probeNpmMcpOrInstallMissing(provider, launch.command, launch.args, { cwd: plan.details.runtimeDirectory ?? provider, env: mcpProviderEnvironment(plan), timeoutMs: plan.details.browserLogin === true ? 300_000 : 120_000 }, options.run ?? run)
        return { ...launch, tools: probe.tools }
      }
    }
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'npm-mcp-'))
  const prepared = join(staging, 'provider')
  const runner = options.run ?? run
  try {
    await mkdir(prepared)
    const manifest = reviewedLock === undefined ? { private: true } : {
      name: 'dsh-med-reviewed-npm-provider', private: true, dependencies: reviewedNpmMcpDependencies(plan),
    }
    await writeFile(join(prepared, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    if (reviewedLock !== undefined) await writeFile(join(prepared, 'package-lock.json'), reviewedLock, 'utf8')
    const installArgs = reviewedLock === undefined
      ? npmArgv('install', '--save-exact', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-input', `${plan.details.packageName}@${plan.details.version}`, ...(plan.details.npmRuntimeRequirements ?? []))
      : npmArgv('ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-input')
    const install = await runner(installArgs, { cwd: prepared, env: await npmDependencyEnvironment(options), timeoutMs: remainingProcessTimeout() || 600_000 })
    if (install.exitCode !== 0) throw new Error(`npm MCP installation failed: ${install.stderr.trim() || install.stdout.trim()}`)
    await rejectNpmLifecycleScripts(prepared, plan.details.packageName!, false)
    await preparePancrePalFulltextRuntime(prepared, plan.details, 'prepare')
    await prepareBiomcpBedRuntime(prepared, plan.details, plan.details.npmRuntimePolicy, 'install')
    await verifyBiomcpAnalysisPeer(prepared, plan.details, plan.details.npmRuntimeRequirements ?? [])
    const preparedEnvironment = mcpProviderEnvironment(plan)
    if (rMirrorPath !== undefined) {
      const mirror = await downloadCliArtifact(BIOMCP_R_MIRROR.url, options.fetch ?? defaultFetch(), options.lookup, 'BioMCP WebR mirror')
      if (mirror.byteLength !== BIOMCP_R_MIRROR.bytes || createHash('sha256').update(mirror).digest('hex') !== BIOMCP_R_MIRROR.sha256) {
        throw new Error('BioMCP WebR mirror does not match its pinned artifact')
      }
      const preparedMirror = join(prepared, BIOMCP_R_MIRROR.filename)
      await writeFile(preparedMirror, mirror, { flag: 'wx' })
      if (preparedEnvironment[BIOMCP_R_MIRROR.environment] === rMirrorPath) preparedEnvironment[BIOMCP_R_MIRROR.environment] = preparedMirror
    }
    const preparedEntrypoint = await inspectNpmProvider(prepared, plan)
    await prepareAppleHealthDuckDb(prepared, plan, runner, true)
    const preparedLaunch = npmStdioLaunch(preparedEntrypoint, args, plan)
    await probeNpmMcpOrInstallMissing(prepared, preparedLaunch.command, preparedLaunch.args, { cwd: plan.details.runtimeDirectory ?? prepared, env: preparedEnvironment, timeoutMs: plan.details.browserLogin === true ? 300_000 : 120_000 }, runner)
    await mkdir(resolve(provider, '..'), { recursive: true })
    // Keep the prior cache and package available without executing that tree.
    const previousProvider = replaceLegacyPubmedProvider ? join(await mkdtemp(join(pubmedRuntime!, 'previous-provider-')), 'provider') : undefined
    if (previousProvider !== undefined) await rename(provider, previousProvider)
    let published = false
    try {
      await publishPreparedDirectory(prepared, provider)
      published = true
      await preparePancrePalFulltextRuntime(provider, plan.details, 'verify')
      await verifyBiomcpAnalysisPeer(provider, plan.details, plan.details.npmRuntimeRequirements ?? [])
      await prepareBiomcpBedRuntime(provider, plan.details, plan.details.npmRuntimePolicy, 'verify')
      const finalEntrypoint = await inspectNpmProvider(provider, plan)
      const launch = npmStdioLaunch(finalEntrypoint, args, plan)
      const probe = await probeNpmMcpOrInstallMissing(provider, launch.command, launch.args, { cwd: plan.details.runtimeDirectory ?? provider, env: mcpProviderEnvironment(plan), timeoutMs: plan.details.browserLogin === true ? 300_000 : 120_000 }, runner)
      const treeIntegrity = await providerTreeIntegrity(provider)
      await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'npm-mcp', packageName: plan.details.packageName, version: plan.details.version, integrity: plan.details.integrity, ...(plan.details.npmRuntimeRequirements === undefined ? {} : { npmRuntimeRequirements: plan.details.npmRuntimeRequirements }), ...(plan.details.npmRuntimePolicy === undefined ? {} : { npmRuntimePolicy: plan.details.npmRuntimePolicy }), lockIntegrity: npmDependencyLockIntegrity(JSON.parse(await readFile(join(provider, 'package-lock.json'), 'utf8'))), ...(plan.details.lockFileSha256 === undefined ? {} : { lockFileSha256: plan.details.lockFileSha256 }), ...(pubmedRuntime === undefined ? {} : { runtimeDirectoryIsolated: true }), treeIntegrity, bin: plan.details.bin, tools: probe.tools }, null, 2)}\n`, 'utf8')
      return { ...launch, tools: probe.tools, ...(previousProvider === undefined ? { createdProvider: provider } : {}) }
    } catch (error) {
      if (published) await rm(provider, { recursive: true, force: true })
      if (previousProvider !== undefined) await rename(previousProvider, provider)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function inspectGithubNpmEntrypoint(work: string, plan: InstallPlan): Promise<string> {
  const manifestPath = join(work, 'package.json')
  const info = await lstat(manifestPath).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) throw new Error('github-npm package.json is missing or unsafe')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { name?: unknown; version?: unknown; bin?: unknown; main?: unknown; module?: unknown }
  if (manifest.name !== plan.details.packageName || manifest.version !== plan.details.version) throw new Error('source npm identity does not match the pinned source version')
  const bins = manifest.bin
  const binMap: Record<string, string> = typeof bins === 'string'
    ? { [String(manifest.name).split('/').at(-1)!]: bins }
    : bins !== null && typeof bins === 'object' && !Array.isArray(bins)
      ? Object.fromEntries(Object.entries(bins).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {}
  const policy = reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', String(manifest.name), String(manifest.version), plan.type)
  if (policy !== undefined) {
    const subpath = plan.details.subpath
    const sourceRoot = subpath === undefined || subpath === '.' ? resolve(work) : resolve(work, ...subpath.split('/').map(() => '..'))
    await verifyReviewedNodeSourceEntrypoint(policy, async path => {
      const target = resolve(sourceRoot, path)
      if (!target.startsWith(sourceRoot + sep) || !await isSafeRegularFile(target)) return undefined
      return await readFile(target)
    })
    if (policy.kind === 'http-service-app') throw new ConfigureRequiredError([], ['endpoint_url'])
    if (policy.kind === 'library') throw new Error(policy.diagnostic)
    if (plan.details.bin !== undefined && plan.details.bin !== policy.bin) throw new Error('selected npm source command differs from the reviewed command')
    if (policy.build !== undefined) {
      if (policy.build.upstreamBinDeclared && binMap[policy.bin]?.replace(/^\.\//, '') !== policy.entrypoint) {
        throw new Error('declared npm command differs from the reviewed build entrypoint')
      }
      const built = await inspectReviewedNodeBuild(work, policy)
      plan.details.bin = policy.bin
      plan.details.binEntrypoint = policy.entrypoint
      plan.details.nodeBuildEvidence = JSON.stringify(built.evidence)
      return built.entrypoint
    }
    binMap[policy.bin] = policy.entrypoint
  }
  if (Object.keys(binMap).length === 0 && typeof manifest.main === 'string') {
    binMap[plan.details.bin ?? String(manifest.name).split('/').at(-1)!] = manifest.main
  }
  const bin = selectDeclaredCommand(plan.details.bin, plan.details.packageName!, Object.keys(binMap), 'bin')
  const relative = await recoverGithubNpmEntrypoint(work, binMap[bin]!.replace(/^\.\//, ''), manifest)
  const entrypoint = resolve(work, relative)
  if (!entrypoint.startsWith(`${resolve(work)}${sep}`)) throw new Error('github-npm entrypoint escapes its package')
  plan.details.bin = bin
  plan.details.binEntrypoint = relative
  return entrypoint
}

export async function resolveGithubNpmEntrypoint(work: string, plan: InstallPlan, runner: typeof run): Promise<string> {
  const policy = reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.type)
  const reviewedBuild = policy?.build
  if (reviewedBuild !== undefined) return await inspectGithubNpmEntrypoint(work, plan)
  let recovered: string | undefined
  try {
    recovered = await inspectGithubNpmEntrypoint(work, plan)
    if (!recovered.endsWith('.ts') || policy !== undefined) return recovered
  } catch (error) {
    if (!(error instanceof Error) || !/entrypoint is missing or unsafe/.test(error.message)) throw error
  }
  if (await isSafeRegularFile(join(work, 'tsconfig.json'))) {
    try {
      await compileGithubNpmTypescript(work, runner)
      return await inspectGithubNpmEntrypoint(work, plan)
    } catch {
      if (recovered !== undefined) return recovered
    }
  }
  if (recovered !== undefined) return recovered
  throw new Error('github-npm entrypoint is missing or unsafe')
}

/** 数据：计划中的已定位包目录；算法：构建前后始终使用相同目录，防止 monorepo 根包替代实际 CLI。 */
export async function sourceNpmWorkdir(root: string, plan: InstallPlan): Promise<string> {
  const work = plan.details.subpath === undefined || plan.details.subpath === '.' ? root : resolve(root, plan.details.subpath)
  if (work !== resolve(root) && !work.startsWith(resolve(root) + sep)) throw new Error('npm source directory escapes the provider')
  const manifest = JSON.parse(await readFile(join(work, 'package.json'), 'utf8')) as { name?: unknown }
  if (manifest.name !== plan.details.packageName) throw new Error('npm source workdir does not match the selected package')
  return work
}

/** 数据：实际安装包与固定源码摘要；算法：模块原文一致后生成启动命令，否则使用声明的 console 入口。 */
export async function sourcePythonLaunch(root: string, plan: InstallPlan, runner: typeof run): Promise<{ command: string; args: string[] }> {
  if (isFixedAppleHealthClickHouse(plan.details.repository ?? '', plan.revision ?? '')) await verifyAppleHealthClickHouseQueries(root)
  if (plan.type === 'cli' && togoHttpSourceRecipe(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.details.bin) !== undefined) {
    await verifyTogoHttpInstalledSource(root)
  }
  if (plan.type === 'mcp' && reviewedRwaResultStore(plan.details.repository ?? '', plan.revision ?? '',
    plan.details.packageName ?? '', plan.details.version ?? '', plan.details.subpath)) {
    const launch = await rwaResultStoreLaunch(root)
    plan.details.sourceEvidence = { ...plan.details.sourceEvidence, ...launch.sourceEvidence }
    return { command: launch.command, args: launch.args }
  }
  const cliLauncher = plan.type === 'cli' ? reviewedCliPythonLauncher(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '') : undefined
  if (cliLauncher !== undefined) {
    const identity = githubIdentity(plan.details.repository!, plan.revision!)!
    const original = await githubRaw(defaultFetch(), identity, 'start.py')
    const reviewed = reviewedCliPythonLauncher(plan.details.repository!, plan.revision!, plan.details.packageName!, original)!
    const launch = join(root, 'dsh-med-reviewed-cli.py')
    const existing = await readFile(launch, 'utf8').catch(() => undefined)
    if (existing !== undefined && existing !== reviewed.content && createHash('sha256').update(existing).digest('hex') !== reviewed.previousSha256) throw new Error('installed reviewed CLI launcher differs from its recipe')
    if (existing === undefined || existing !== reviewed.content) await writeFile(launch, reviewed.content!, existing === undefined ? { flag: 'wx' } : {})
    plan.details.sourceEvidence = { ...plan.details.sourceEvidence, 'start.py': reviewed.sha256 }
    await writeFile(join(root, 'dsh-med-cli-source-receipt.json'), JSON.stringify({ schemaVersion: 1, source: 'start.py', revision: plan.revision,
      sourceSha256: reviewed.sha256, launcherSha256: createHash('sha256').update(reviewed.content!).digest('hex'),
      adaptation: 'preserve original CLI arguments; use installed distribution directory and current venv console instead of uv run' }, null, 2) + '\n')
    return { command: venvPython(root), args: [launch] }
  }
  if (plan.type === 'mcp' && reviewedPythonMcpNativeObject(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '')) {
    const launch = await medicalMcpsNativeLaunch(root, plan.details.sourceBuildPolicy === EVERYCURE_MCP.policy)
    plan.details.sourceEvidence = { ...plan.details.sourceEvidence, ...launch.sourceEvidence }
    return { command: venvPython(root), args: launch.args }
  }
  if (plan.type === 'mcp' && reviewedDedaNativeObject(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '')) {
    const launch = await dedaNativeLaunch(root)
    plan.details.sourceEvidence = { ...plan.details.sourceEvidence, ...launch.sourceEvidence }
    return { command: venvPython(root), args: launch.args }
  }
  const module = plan.details.pythonModule
  if (module === undefined) {
    const entrypoint = await resolvePythonConsoleEntrypoint(root, plan, runner)
    const preloads = plan.type === 'mcp' ? reviewedPythonMcpPreloads(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '') : undefined
    if (preloads !== undefined) {
      const lib = join(root, 'venv', 'lib')
      const versions = (await readdir(lib).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
      const sites = [join(lib, 'site-packages'), join(root, 'venv', 'Lib', 'site-packages'), ...versions.map(version => join(lib, version, 'site-packages'))]
      for (const [path, expected] of Object.entries(preloads.evidence)) {
        let verified = false
        for (const site of sites) {
          const file = join(site, path)
          if (!await isSafeRegularFile(file)) continue
          if (createHash('sha256').update(await readFile(file)).digest('hex') !== expected) throw new Error('reviewed MCP preload module differs from its pinned source')
          verified = true
          break
        }
        if (!verified) throw new Error('reviewed MCP preload module is not installed')
      }
      plan.details.sourceEvidence = { ...plan.details.sourceEvidence, ...preloads.evidence }
      return pythonConsoleLaunch(root, plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName!, plan.details.packageName, preloads.modules)
    }
    // 数据：maturin 等 wheel 可安装原生可执行文件；算法：核对真实文件格式后直接执行，Python console script 仍按元数据加载。
    const file = await open(entrypoint, 'r')
    const header = Buffer.alloc(4)
    try { await file.read(header, 0, 4, 0) } finally { await file.close() }
    if (header.toString('hex') === '7f454c46'
      || ['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe'].includes(header.toString('hex'))
      || process.platform === 'win32' && header.subarray(0, 2).toString() === 'MZ'
        && !(await listPackageConsoleScripts(root, plan.details.packageName!, runner)).includes(plan.details.entrypoint!)) {
      return { command: entrypoint, args: [] }
    }
    const avoidUtf8 = plan.type === 'cli' && reviewedCliAvoidsPythonUtf8Mode(
      plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '',
      plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName ?? '',
    )
    return pythonConsoleLaunch(root, plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName!, plan.details.packageName, [],
      plan.type === 'cli', avoidUtf8)
  }
  const launch = pythonModuleLaunch(root, module)
  const relativeModule = module.replaceAll('.', '/') + '.py'
  const prefix = plan.details.subpath === undefined ? '' : `${plan.details.subpath}/`
  const expected = plan.details.sourceEvidence?.[`${prefix}src/${relativeModule}`] ?? plan.details.sourceEvidence?.[`${prefix}${relativeModule}`]
    ?? plan.details.sourceEvidence?.[`src/${relativeModule}`] ?? plan.details.sourceEvidence?.[relativeModule]
  if (plan.type !== 'mcp' || expected === undefined) throw new Error('Python MCP module requires fixed source evidence')
  const library = join(root, 'venv', 'lib')
  const versions = (await readdir(library).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
  const sites = process.platform === 'win32' ? [join(root, 'venv', 'Lib', 'site-packages')]
    : [join(library, 'site-packages'), ...versions.map(version => join(library, version, 'site-packages'))]
  for (const site of sites) {
    const file = join(site, relativeModule)
    if (!await isSafeRegularFile(file)) continue
    if (createHash('sha256').update(await readFile(file)).digest('hex') !== expected) throw new Error('installed Python MCP module differs from its pinned source')
    if (reviewedDeepCellLayout(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.details.subpath) !== undefined) {
      await verifyInstalledDeepCellLayout(site)
    }
    return launch
  }
  throw new Error('reviewed Python MCP module was not included in the installed package')
}

async function resolvePythonConsoleEntrypoint(root: string, plan: InstallPlan, runner: typeof run): Promise<string> {
  const packageName = plan.details.packageName ?? 'package'
  const requested = plan.details.launchEntrypoint ?? plan.details.entrypoint ?? plan.details.bin ?? packageName
  if (requested !== undefined) {
    const direct = venvEntrypoint(root, requested)
    if (await isSafeRegularFile(direct)) {
      plan.details.entrypoint = requested
      return direct
    }
  }
  const packageScripts = await listPackageConsoleScripts(root, packageName, runner)
  const scripts = packageScripts.length > 0 ? packageScripts : await listVenvConsoleScripts(root)
  const picked = selectDeclaredCommand(requested, packageName, scripts, 'console script')
  const path = venvEntrypoint(root, picked)
  if (!await isSafeRegularFile(path)) throw new Error('Python MCP console entrypoint is missing or unsafe')
  plan.details.entrypoint = picked
  return path
}

async function validatePythonProvider(root: string, plan: InstallPlan, runner: typeof run): Promise<string> {
  const python = venvPython(root)
  const pythonInfo = await lstat(python).catch(() => undefined)
  if (pythonInfo?.isFile() !== true || pythonInfo.isSymbolicLink()) throw new Error('Python MCP virtual environment is missing or unsafe')
  const version = await runner([python, '-c', 'import importlib.metadata,sys;sys.stdout.write(importlib.metadata.version(sys.argv[1]))', plan.details.packageName!], { cwd: root, env: providerEnvironment(), timeoutMs: 30_000 })
  if (version.exitCode !== 0 || !await pythonVersionsEquivalent(python, plan.details.version!, version.stdout.trim(), { cwd: root, env: providerVenvEnvironment(python), run: runner })) throw new Error('installed Python MCP identity does not match the reviewed plan')
  const dependencies = await runner(venvPipCommand(python, ['check', '--disable-pip-version-check']), { cwd: root, env: providerVenvEnvironment(python), timeoutMs: 120_000 })
  if (dependencies.exitCode !== 0) throw new Error(`installed Python dependencies are inconsistent: ${dependencies.stdout.trim()}\n${dependencies.stderr.trim()}`.trim())
  return await resolvePythonConsoleEntrypoint(root, plan, runner)
}

export async function preparePypiMcp(plan: InstallPlan, options: InstallOptions): Promise<PreparedMcp> {
  const provider = plan.details.providerPath!
  const args = mcpArgs(plan)
  const runner = options.run ?? run
  const dataRoute = reviewedToolUniverseDataPlan(plan)
  const rService = isToolUniverseRService(dataRoute?.id) ? dataRoute.id : undefined
  const platform = runtimePlatform()
  const boltz = dataRoute?.id === toolUniverseBoltz.id
  const boltzLauncherSpec = toolUniverseBoltzLauncherFor(platform)
  const boltzLauncher = join(provider, 'boltz-launch', boltzLauncherSpec.filename)
  const reviewedWheels = dataRoute?.id === 'milo' ? toolUniverseMiloWheels
    : dataRoute?.id === toolUniverseChrombpnet.id ? toolUniverseChrombpnetWheelsFor(platform) : toolUniverseCpuWheels(dataRoute?.id, platform)
  const launchAt = (root: string) => {
    const python = venvPython(root)
    const reviewed = omicverseRegistryLaunch(python, plan) ?? longevityMetadataLaunch(python, plan)
      ?? pathwayCommonsLaunch(python, plan) ?? toolUniverseDataLaunch(python, plan)
      ?? dicomMcpConfiguredLaunch(python, plan.details, args)
    if (reviewed !== undefined) return reviewed
    const launch = pythonConsoleLaunch(root, plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName!, plan.details.packageName)
    return { command: launch.command, args: [...launch.args, ...args] }
  }
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('Python MCP provider target is not a safe directory')
    if (!(await clearIncompleteProvider(provider))) {
      await verifyProviderReceipt(provider, plan, 'pypi-mcp')
      if (rService !== undefined) await verifyToolUniverseRRuntime(provider, rService)
      if (boltz) {
        const engine = toolUniverseBoltzEnginePlan(provider)
        await verifyProviderReceipt(engine.details.providerPath!, engine, 'pypi-cli')
        const info = await lstat(boltzLauncher)
        if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o111) === 0) || await realpath(boltzLauncher) !== boltzLauncher
          || await readFile(boltzLauncher, 'utf8') !== boltzLauncherSpec.content) throw new Error('Existing Boltz2 launcher differs from the reviewed installer')
      }
      for (const wheel of reviewedWheels) {
        const path = join(provider, 'artifacts', wheel.filename)
        const info = await lstat(path)
        if (!info.isFile() || info.size !== wheel.bytes || await realpath(path) !== path) throw new Error('Existing ToolUniverse wheel is missing or unsafe')
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path)) hash.update(chunk)
        if (`sha256:${hash.digest('hex')}` !== wheel.integrity) throw new Error('Existing ToolUniverse wheel differs from the reviewed artifact')
      }
      await applyToolUniverseCensusRepair(provider, plan)
      await validatePythonProvider(provider, plan, runner)
      const launch = launchAt(provider)
      const probeTimeoutMs = reviewedWheels.length > 0 || boltz || process.platform === 'win32' ? 300_000 : undefined
      const probe = await probeStdioMcpToolsPinned(launch.command, launch.args, { cwd: provider, env: mcpProviderEnvironment(plan), python: venvPython(provider), runner, pythonRequirements: plan.details.pythonRequirements ?? [], ...(probeTimeoutMs === undefined ? {} : { timeoutMs: probeTimeoutMs }) })
      return { ...launch, tools: probe.tools }
    }
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'pypi-mcp-'))
  const prepared = join(staging, 'provider')
  try {
    const artifactDirectory = join(prepared, 'artifacts')
    const downloadDirectory = join(staging, 'download')
    await mkdir(artifactDirectory, { recursive: true })
    await mkdir(downloadDirectory)
    const response = await (options.fetch ?? defaultFetch())(plan.details.wheelUrl!, { headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(600_000) })
    if (!response.ok) throw new Error(`could not download PyPI MCP wheel: HTTP ${response.status}`)
    const bytes = await boundedBody(response, 128 * 1024 * 1024, 'PyPI MCP wheel exceeds 128 MiB')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (`sha256:${digest}` !== plan.details.integrity) throw new Error('PyPI MCP wheel SHA-256 changed after installation review')
    const basePython = await pythonCommand(runner, staging)
    const downloadedWheel = join(downloadDirectory, plan.details.wheelFilename!)
    await writeFile(downloadedWheel, bytes, { flag: 'wx' })
    if (dataRoute?.id === 'ldsc') await prepareToolUniverseLdscEngine(prepared, options.fetch ?? defaultFetch())
    const rRuntime = rService === undefined ? undefined : await prepareToolUniverseRRuntime({
      service: rService, provider: prepared, staging, basePython, fetch: options.fetch ?? defaultFetch(),
      run: runner, env: providerEnvironment(),
    })
    const sourceBuilds = await prepareReviewedPythonWheels({
      type: plan.type, entrypoint: plan.details.entrypoint!, packageName: plan.details.packageName!,
      version: plan.details.version!, integrity: plan.details.integrity!, basePython, cwd: staging,
      ...(dataRoute === undefined ? {} : { serverName: dataRoute.serverName }),
      artifactDirectory, fetch: options.fetch ?? defaultFetch(), run: runner, env: providerEnvironment(),
    })
    const localWheels = sourceBuilds.length === 0 ? [] : ['--find-links', artifactDirectory]
    for (const wheel of reviewedWheels) localWheels.push(await downloadReviewedPythonArtifact(wheel, downloadDirectory, options.fetch ?? defaultFetch()))
    const declaredRequirements = [...(plan.details.pythonRequirements ?? []), ...await inspectPythonWheelRequirements(downloadedWheel, basePython, staging, runner)]
    const compatibilityRequirements = [...legacyFastMcpResolutionRequirements(declaredRequirements), ...pythonProxyRequirements(mcpProviderEnvironment(plan))]
    const installRequirements = [...(plan.details.pythonRequirements ?? []), ...compatibilityRequirements]
    const runtimeRequirements = [...declaredRequirements, ...compatibilityRequirements]
    let resolved: Awaited<ReturnType<typeof runner>>
    if (plan.details.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1') {
      const root = await runner([...basePython, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--no-deps', '--dest', artifactDirectory, downloadedWheel], { cwd: staging, env: providerEnvironment(), timeoutMs: 900_000 })
      if (root.exitCode !== 0) throw new Error(`could not download the reviewed ToolUniverse wheel: ${root.stderr.trim() || root.stdout.trim()}`)
      const requirements = toolUniverseDependencyRequirements(await inspectPythonWheelRequirements(join(artifactDirectory, plan.details.wheelFilename!), basePython, staging, runner), installRequirements)
      resolved = await runner([...basePython, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', '--dest', artifactDirectory, ...requirements], { cwd: staging, env: providerEnvironment(), timeoutMs: 900_000 })
    } else {
      resolved = await runner([...basePython, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', ...localWheels, '--dest', artifactDirectory, downloadedWheel, ...installRequirements], { cwd: staging, env: providerEnvironment(), timeoutMs: 900_000 })
    }
    if (resolved.exitCode !== 0) throw new Error(`could not resolve Python MCP wheel dependencies: ${resolved.stderr.trim()}\n${resolved.stdout.trim().slice(-6000)}`.trim())
    await verifyProxyWheel(artifactDirectory, compatibilityRequirements)
    const artifactNames = (await readdir(artifactDirectory)).sort()
    validateResolvedPythonWheels(artifactNames, plan.details.wheelFilename!, 'Python MCP')
    const artifactIntegrities = Object.fromEntries(await Promise.all(artifactNames.map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(artifactDirectory, name))).digest('hex')}`])))
    for (const artifact of reviewedWheels) {
      if (artifactIntegrities[artifact.filename] !== artifact.integrity) throw new Error('Resolved ToolUniverse wheel differs from the reviewed artifact')
    }
    for (const build of sourceBuilds) {
      if (artifactIntegrities[build.wheel.filename] !== build.wheel.integrity) throw new Error('Resolved Python MCP wheel differs from the reviewed build')
    }
    const wheel = join(artifactDirectory, plan.details.wheelFilename!)
    if (createHash('sha256').update(await readFile(wheel)).digest('hex') !== digest) throw new Error('resolved Python MCP wheel does not match the reviewed artifact')
    // 已固定的旧 FastMCP wheel 闭包不能继承预热环境中新版 pydocket 等多余依赖。
    const cloned = reviewedWheels.length === 0 && legacyFastMcpResolutionRequirements(declaredRequirements).length === 0
      && await cloneEnvGroupVenv(join(prepared, 'venv'), dshHome(options), plan.details.pythonRequirements ?? [], plan.details.packageName, runner)
    if (!cloned) {
      const created = await runner([...basePython, '-m', 'venv', '--copies', join(prepared, 'venv')], { cwd: staging, env: providerEnvironment(), timeoutMs: 600_000 })
      if (created.exitCode !== 0) throw new Error(`could not create Python MCP venv: ${created.stderr.trim() || created.stdout.trim()}`)
      await ensureVenvPip(venvPython(prepared), runner, prepared)
    }
    const installed = plan.details.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1'
      ? await runner(venvPipCommand(venvPython(prepared), ['install', '--disable-pip-version-check', '--no-input', '--no-index', '--no-deps', wheel]), { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 1_200_000 })
      : await runner(venvPipCommand(venvPython(prepared), ['install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', artifactDirectory, wheel, ...installRequirements]), { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 1_200_000 })
    if (installed.exitCode !== 0) throw new Error(`Python MCP installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    if (plan.details.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1') await installPythonDependencyWheels(venvPython(prepared), artifactDirectory, plan.details.wheelFilename!, artifactNames, runner, 'ToolUniverse')
    if (plan.details.pythonDependencyPolicy !== 'tooluniverse-no-markitdown-all-v1') {
      await ensureLegacyFastMcp(venvPython(prepared), prepared, runner, runtimeRequirements)
    }
    await applyToolUniverseCensusRepair(prepared, plan)
    await validatePythonProvider(prepared, plan, runner)
    if (Object.keys(toolUniverseCensusPackageEnvironment(plan)).length > 0) {
      const checked = await runner([venvPython(prepared), '-c', 'import cellxgene_census, tiledbsoma'], {
        cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 120_000 })
      if (checked.exitCode !== 0) throw new Error(`CELLxGENE runtime imports failed: ${checked.stderr.trim() || checked.stdout.trim()}`)
    }
    const probeTimeoutMs = reviewedWheels.length > 0 || boltz || process.platform === 'win32' ? 300_000 : undefined
    if (!boltz) {
      const preparedLaunch = launchAt(prepared)
      await probeStdioMcpToolsPinned(preparedLaunch.command, preparedLaunch.args, { cwd: prepared, env: mcpProviderEnvironment(plan), python: venvPython(prepared), runner, pythonRequirements: runtimeRequirements, ...(probeTimeoutMs === undefined ? {} : { timeoutMs: probeTimeoutMs }) })
    }
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    try {
      const finalWheel = join(provider, 'artifacts', plan.details.wheelFilename!)
      const finalArtifacts = join(provider, 'artifacts')
      const relocation = await relocatePythonVenv({ basePython, providerDirectory: provider, previousProviderDirectory: prepared, rootWheel: plan.details.wheelFilename!, rootIntegrity: plan.details.integrity!, expectedArtifactIntegrities: artifactIntegrities, run: runner, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 900_000 })
      if (!relocation.applied) {
        const repaired = plan.details.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1'
          ? await runner(venvPipCommand(venvPython(provider), ['install', '--force-reinstall', '--disable-pip-version-check', '--no-input', '--no-index', '--no-deps', finalWheel]), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 900_000 })
          : await runner(venvPipCommand(venvPython(provider), ['install', '--force-reinstall', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', finalArtifacts, finalWheel, ...installRequirements]), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 900_000 })
        if (repaired.exitCode !== 0) throw new Error(`could not relocate Python MCP venv: ${repaired.stderr.trim() || repaired.stdout.trim()}`)
        if (plan.details.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1') await installPythonDependencyWheels(venvPython(provider), finalArtifacts, plan.details.wheelFilename!, await readdir(finalArtifacts), runner, 'ToolUniverse')
      }
      if (plan.details.pythonDependencyPolicy !== 'tooluniverse-no-markitdown-all-v1') {
        await ensureLegacyFastMcp(venvPython(provider), provider, runner, runtimeRequirements)
      }
      await applyToolUniverseCensusRepair(provider, plan)
      await validatePythonProvider(provider, plan, runner)
      if (boltz) {
        await preparePypiCli(toolUniverseBoltzEnginePlan(provider), options)
        await mkdir(join(provider, 'boltz-cache'), { mode: 0o700 })
        await mkdir(dirname(boltzLauncher))
        await writeFile(boltzLauncher, boltzLauncherSpec.content, { mode: 0o755, flag: 'wx' })
      }
      const finalLaunch = launchAt(provider)
      const probe = await probeStdioMcpToolsPinned(finalLaunch.command, finalLaunch.args, { cwd: provider, env: mcpProviderEnvironment(plan), python: venvPython(provider), runner, pythonRequirements: runtimeRequirements, ...(probeTimeoutMs === undefined ? {} : { timeoutMs: probeTimeoutMs }) })
      await validatePythonProvider(provider, plan, runner)
      const artifacts = Object.fromEntries(await Promise.all((await readdir(finalArtifacts)).sort().map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(finalArtifacts, name))).digest('hex')}`])))
      await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'pypi-mcp', packageName: plan.details.packageName, version: plan.details.version, integrity: plan.details.integrity, pythonRequirements: plan.details.pythonRequirements ?? [], compatibilityRequirements, relocation, ...(plan.details.pythonDependencyPolicy === undefined ? {} : { pythonDependencyPolicy: plan.details.pythonDependencyPolicy }), sourceBuilds, ...(rRuntime === undefined ? {} : { rRuntime }), verificationMode: 'python-artifact-and-runtime-v1', entrypoint: plan.details.entrypoint, artifacts, tools: probe.tools }, null, 2)}\n`, 'utf8')
      return { ...finalLaunch, tools: probe.tools, createdProvider: provider }
    } catch (error) {
      await rm(provider, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
  }
}

// 数据：固定Python CLI及原入口；算法：MCP命令实际握手和发现，普通命令保持原help检查。
async function checkPypiCliStartup(root: string, plan: InstallPlan, command: string, runner: typeof run): Promise<void> {
  if (!startupRequested()) return
  beginStartupCheck()
  const httpTransport = reviewedPythonHttpCli({ ...plan.details, revision: plan.revision })
  if (httpTransport !== undefined) {
    const launch = pythonHttpCliLaunch(venvPython(root), plan.details)!
    const probe = await probePythonHttpCli(venvPython(root), [launch.command, ...launch.args], httpTransport,
      { cwd: root, env: mcpProviderEnvironment(plan), runner })
    plan.details.tools = probe.tools
    completeStartupCheck(`cli-http-mcp-tools:${httpTransport}`)
    return
  }
  if (reviewedPypiCliUsesStdioMcp({ type: plan.type, packageName: plan.details.packageName!, version: plan.details.version!,
    integrity: plan.details.integrity!, entrypoint: plan.details.entrypoint! })) {
    const probe = await probeStdioMcpToolsPinned(command, [], { cwd: root, env: mcpProviderEnvironment(plan),
      python: venvPython(root), runner, pythonRequirements: plan.details.pythonRequirements ?? [] })
    if (probe.tools.length === 0) throw new Error('reviewed Python CLI MCP exposed no tools')
    plan.details.tools = probe.tools
    completeStartupCheck('cli-stdio-mcp-tools')
    return
  }
  const boltzHelp = isToolUniverseBoltzEngine({ type: plan.type, packageName: plan.details.packageName ?? '', version: plan.details.version ?? '', entrypoint: plan.details.entrypoint ?? '', integrity: plan.details.integrity ?? '' })
  const check = await runner([command, '--help'], { cwd: root, env: providerEnvironment(), timeoutMs: boltzHelp ? 300_000 : 120_000 })
  if (check.exitCode !== 0) throw new Error(`Python CLI smoke check failed: ${check.stderr.trim() || check.stdout.trim()}`)
  const help = assertCliHelpOutput(plan.details.packageName ?? '', `${check.stdout}\n${check.stderr}`)
  completeStartupCheck(help ? `cli-help:${command}` : undefined)
}

export async function preparePypiCli(plan: InstallPlan, options: InstallOptions): Promise<string> {
  const provider = plan.details.providerPath!
  const runner = options.run ?? run
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('Python CLI provider target is not a safe directory')
    await verifyProviderReceipt(provider, plan, 'pypi-cli')
    await applyPythonCliLookupRepair(provider, plan)
    const command = await validatePythonProvider(provider, plan, runner)
    await checkPypiCliStartup(provider,plan,command,runner)
    return command
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'pypi-cli-'))
  const prepared = join(staging, 'provider')
  try {
    const artifactDirectory = join(prepared, 'artifacts')
    const downloadDirectory = join(staging, 'download')
    await mkdir(artifactDirectory, { recursive: true })
    await mkdir(downloadDirectory)
    const response = await (options.fetch ?? defaultFetch())(plan.details.wheelUrl!, { headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(600_000) })
    if (!response.ok) throw new Error(`could not download PyPI CLI wheel: HTTP ${response.status}`)
    const bytes = await boundedBody(response, 128 * 1024 * 1024, 'PyPI CLI wheel exceeds 128 MiB')
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (`sha256:${digest}` !== plan.details.integrity) throw new Error('PyPI CLI wheel SHA-256 changed after installation review')
    const artifact = { type: plan.type, packageName: plan.details.packageName!, version: plan.details.version!, integrity: plan.details.integrity!, entrypoint: plan.details.entrypoint! }
    const platform = runtimePlatform()
    const boltzEngine = (platform === 'linux-x64' || platform === 'win32-x64') && isToolUniverseBoltzEngine(artifact)
    const basePython = boltzEngine
      ? await pythonCommand(runner, staging, '3.12', platform === 'win32-x64' ? '>=3.11,<3.13' : '>=3.12,<3.13')
      : await pythonCommand(runner, staging)
    let boltzTorch = toolUniverseBoltzTorchFor(platform, '3.12')
    if (boltzEngine && platform === 'win32-x64') {
      const ver = await runner([...basePython, '-I', '--version'], { cwd: staging, env: providerEnvironment(), timeoutMs: 15_000 })
      const minor = /Python (3\.(?:11|12))\.\d+/.exec(`${ver.stdout}\n${ver.stderr}`)?.[1] as '3.11' | '3.12' | undefined
      if (minor === undefined) throw new Error('Boltz2 CPU engine on Windows x64 requires CPython 3.11 or 3.12')
      boltzTorch = toolUniverseBoltzTorchFor(platform, minor)
    }
    const downloadedWheel = join(downloadDirectory, plan.details.wheelFilename!)
    await writeFile(downloadedWheel, bytes, { flag: 'wx' })
    const artifactRequirements = reviewedPypiCliArtifactRequirements(artifact)
    const cliRequirements = [...new Set([...(plan.details.pythonRequirements ?? []),
      ...reviewedPypiCliRequirements(plan.details.packageName!, plan.details.version!), ...artifactRequirements])]
    if (cliRequirements.length > 0) plan.details.pythonRequirements = cliRequirements
    // Build only the reviewed source artifacts required by this CLI release.
    const sourceBuilds = artifactRequirements.length === 0 ? [] : await prepareReviewedPythonWheels({ type: plan.type, entrypoint: plan.details.entrypoint!, packageName: plan.details.packageName!, version: plan.details.version!, integrity: plan.details.integrity!, basePython, cwd: staging, artifactDirectory, fetch: options.fetch ?? defaultFetch(), run: runner, env: providerEnvironment() })
    const localWheels = sourceBuilds.length === 0 ? [] : ['--find-links', artifactDirectory]
    if (boltzEngine) localWheels.push(await downloadReviewedPythonArtifact(boltzTorch, downloadDirectory, options.fetch ?? defaultFetch()))
    const resolved = await runner([...basePython, '-m', 'pip', 'download', '--disable-pip-version-check', '--no-input', '--only-binary=:all:', ...localWheels, '--dest', artifactDirectory, downloadedWheel, ...cliRequirements], { cwd: staging, env: providerEnvironment(), timeoutMs: 900_000 })
    if (resolved.exitCode !== 0) throw new Error(`could not resolve Python CLI wheel dependencies: ${resolved.stderr.trim() || resolved.stdout.trim()}`)
    const artifactNames = (await readdir(artifactDirectory)).sort()
    validateResolvedPythonWheels(artifactNames, plan.details.wheelFilename!, 'Python CLI')
    const artifactIntegrities = Object.fromEntries(await Promise.all(artifactNames.map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(artifactDirectory, name))).digest('hex')}`])))
    if (boltzEngine && artifactIntegrities[boltzTorch.filename] !== boltzTorch.integrity) {
      throw new Error('Resolved Boltz2 CPU PyTorch wheel differs from the reviewed artifact')
    }
    for (const build of sourceBuilds) {
      if (artifactIntegrities[build.wheel.filename] !== build.wheel.integrity) throw new Error('Resolved Python CLI wheel differs from the reviewed build')
    }
    const wheel = join(artifactDirectory, plan.details.wheelFilename!)
    if (createHash('sha256').update(await readFile(wheel)).digest('hex') !== digest) throw new Error('resolved Python CLI wheel does not match the selected artifact')
    if (plan.details.dependencyIntegrities !== undefined) {
      const actual = Object.fromEntries(await Promise.all(artifactNames.map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(artifactDirectory, name))).digest('hex')}`])))
      const expected = plan.details.dependencyIntegrities
      if (JSON.stringify(Object.entries(actual).sort()) !== JSON.stringify(Object.entries(expected).sort())) throw new Error('Python CLI dependency wheel set no longer matches the reviewed catalog')
    }
    const created = await runner([...basePython, '-m', 'venv', '--copies', join(prepared, 'venv')], { cwd: staging, env: providerEnvironment(), timeoutMs: 600_000 })
    if (created.exitCode !== 0) throw new Error(`could not create Python CLI venv: ${created.stderr.trim() || created.stdout.trim()}`)
    await ensureVenvPip(venvPython(prepared), runner, prepared)
    const installed = await runner(venvPipCommand(venvPython(prepared), ['install', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', artifactDirectory, wheel, ...cliRequirements]), { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 900_000 })
    if (installed.exitCode !== 0) throw new Error(`Python CLI installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    await validatePythonProvider(prepared, plan, runner)
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    try {
      const finalArtifacts = join(provider, 'artifacts')
      const relocation = await relocatePythonVenv({ basePython, providerDirectory: provider, previousProviderDirectory: prepared, rootWheel: plan.details.wheelFilename!, rootIntegrity: plan.details.integrity!, expectedArtifactIntegrities: artifactIntegrities, run: runner, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 900_000 })
      if (!relocation.applied) {
        const repaired = await runner(venvPipCommand(venvPython(provider), ['install', '--force-reinstall', '--disable-pip-version-check', '--no-input', '--no-index', '--find-links', finalArtifacts, join(finalArtifacts, plan.details.wheelFilename!), ...cliRequirements]), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 900_000 })
        if (repaired.exitCode !== 0) throw new Error(`could not relocate Python CLI venv: ${repaired.stderr.trim() || repaired.stdout.trim()}`)
      }
      await applyPythonCliLookupRepair(provider, plan)
      const command = await validatePythonProvider(provider, plan, runner)
      await checkPypiCliStartup(provider, plan, command, runner)
      const artifacts = Object.fromEntries(await Promise.all((await readdir(finalArtifacts)).sort().map(async name => [name, `sha256:${createHash('sha256').update(await readFile(join(finalArtifacts, name))).digest('hex')}`])))
      const treeIntegrity = await providerTreeIntegrity(provider)
      await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'pypi-cli', packageName: plan.details.packageName, version: plan.details.version, integrity: plan.details.integrity, pythonRequirements: cliRequirements, sourceBuilds, treeIntegrity, relocation, entrypoint: plan.details.entrypoint, artifacts }, null, 2)}\n`, 'utf8')
      return command
    } catch (error) {
      await rm(provider, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
      throw error
    }
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
  }
}

function cliCommandName(plan: InstallPlan): string {
  const value = basename(plan.details.bin ?? plan.details.entrypoint ?? '')
    .replace(/\.(?:exe|cmd|bat|com|ps1)$/i, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) throw new Error('CLI entrypoint has no safe command name')
  return reviewedCliAlias(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', value)
}

function cliShimPath(home: string, name: string): string {
  return join(home, 'dsh-med', 'bin', process.platform === 'win32' ? `${name}.cmd` : name)
}

function cliShimOwnedBy(content: string, owner: string): boolean {
  return content.split(/\r?\n/).slice(0, 3).some(line => line.trim().toLowerCase() === `${process.platform === 'win32' ? 'rem' : '#'} dsh-med owner: ${owner}`.toLowerCase())
}

export function pypiCliProviderId(artifact: { packageName: string; version: string; integrity: string; entrypoint: string }, runtimeIdentity = ''): string {
  const fingerprint = `${artifact.packageName}\0${artifact.version}\0${artifact.integrity}\0${artifact.entrypoint}${runtimeIdentity}`
  const hash = createHash('sha256').update(fingerprint).digest('hex').slice(0, 12)
  return `cli-${slug(artifact.entrypoint).slice(0, 30)}-${hash}`
}

export function npmCliProviderId(artifact: { packageName: string; integrity: string; bin: string }, recipe?: string): string {
  const packageId = createHash('sha256').update(artifact.packageName).digest('hex').slice(0, 8)
  const integrityId = createHash('sha256').update(artifact.integrity).digest('hex').slice(0, 8)
  const binId = artifact.bin.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 35)
  return `cli-${binId}-${packageId}-${integrityId}${recipe === undefined ? '' : `-${recipe.slice(0, 12)}`}`
}

/** Only migrate a launcher whose bytes still match the previous installation of this release. */
async function reviewedCliLauncherReplacement(plan: InstallPlan, shim: string, previous: Buffer, options: InstallOptions): Promise<string | undefined> {
  const details = plan.details
  const { packageName, version, integrity, entrypoint, bin } = details
  const home = dshHome(options)
  const providers = join(home, 'dsh-med', 'providers', 'cli')
  let providerId: string
  let directory: string
  const pubmedSearch = reviewedPubmedSearchSdk1(details)
  const pubmedPublic = isReviewedPubmedMcpPublicLaunch(details)
  const autosearch = reviewedAutosearchMcpSdk1(details)
  const sdk1 = pubmedSearch || pubmedPublic || autosearch
  const sdk1Predecessor = autosearch ? /^github-pypi-autosearch-[a-f0-9]{16}$/
    : pubmedPublic ? /^github-pypi-pubmed-mcp-server-[a-f0-9]{16}$/ : /^github-pypi-pubmed-search-[a-f0-9]{16}$/
  const omicsClawInteractive = details.sourceBuildPolicy === OMICSCLAW_INTERACTIVE_POLICY
    && reviewedOmicsClawInteractive(details.repository, plan.revision, packageName, bin)
  const whoWorkspace = isReviewedBiomcpWhoRuntime(plan)
  const medicalPredecessor = medicalMcpsPredecessorPaths(details, providers)
    .find(path => cliShimOwnedBy(previous.toString(), basename(path)))
  if (sdk1 && details.previousProviderPath && isAbsolute(details.previousProviderPath)
    && sdk1Predecessor.test(relative(providers, details.previousProviderPath))) {
    providerId = directory = basename(details.previousProviderPath)
  } else if (omicsClawInteractive && details.previousProviderPath && isAbsolute(details.previousProviderPath)
    && /^github-pypi-omicsclaw-[a-f0-9]{16}$/.test(relative(providers, details.previousProviderPath))) {
    providerId = directory = basename(details.previousProviderPath)
  } else if (whoWorkspace && details.previousProviderPath && isAbsolute(details.previousProviderPath)
    && /^github-pypi-who-vaccines-and-apis-spike-[a-f0-9]{16}$/.test(relative(providers, details.previousProviderPath))) {
    providerId = directory = basename(details.previousProviderPath)
  } else if (medicalPredecessor !== undefined) {
    providerId = directory = basename(medicalPredecessor)
  } else if (packageName && version && integrity && details.providerKind === 'pypi-cli' && entrypoint && reviewedPaperSearchArtifact(details)
    && JSON.stringify(details.pythonRequirements) === JSON.stringify([PAPER_SEARCH_MCP_REQUIREMENT])) {
    providerId = pypiCliProviderId({ packageName, version, integrity, entrypoint })
    directory = `pypi-${providerId}`
  } else if (packageName && version && integrity && details.providerKind === 'npm' && bin && medplumInitializerRecipe(details) !== undefined) {
    providerId = npmCliProviderId({ packageName, integrity, bin }, MEDPLUM_INITIALIZER_SSH_RECIPE)
    directory = `npm-${providerId}-${version}`
  } else return undefined
  if (!cliShimOwnedBy(previous.toString(), providerId)) return undefined
  const providerPath = join(providers, directory)
  const id = installationId({ ...plan, destination: providerPath, details: { ...details, providerId, providerPath } })
  const info = await lstat(join(home, 'dsh-med', 'receipts', `${id}.json`)).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) return undefined
  const { receipt } = await readInstallationReceipt(id, options)
  const prior = receipt.plan.details
  const digest = intakeHash(previous)
  if (!prior.shimPath || !sameCliPath(shim, prior.shimPath) || prior.shimSha256 !== digest) return undefined
  if (medicalPredecessor !== undefined) {
    return (prior.sourceBuildPolicy === undefined || prior.sourceBuildPolicy === MEDICAL_MCPS_GWAS_POLICY)
      && prior.entrypoint === entrypoint && prior.version === version
      && JSON.stringify(prior.pythonRequirements ?? []) === JSON.stringify(details.pythonRequirements ?? []) ? digest : undefined
  }
  if ((omicsClawInteractive || whoWorkspace || pubmedPublic || autosearch)
    && (prior.sourceBuildPolicy !== undefined || prior.entrypoint !== entrypoint || prior.version !== version)) return undefined
  if (sdk1 ? prior.sourceBuildPolicy !== undefined || prior.pythonRequirements?.includes('mcp==1.30.0')
    : prior.pythonRequirements?.length) return undefined
  return digest
}

async function writeCliShim(path: string, owner: string, target: string, launch: { command: string; args: string[] } | undefined, disablePythonBytecode: boolean,
  replaceIfDigest?: string): Promise<string> {
  const command = launch?.command ?? target
  const args = launch?.args ?? []
  if ([target, command, ...args].some(value => /[\r\n"]/.test(value))) throw new Error('CLI launch path or argument contains unsupported characters')
  const previous = (await readIntakeFile(path,true,1024*1024))?.toString()
  if (previous !== undefined && !cliShimOwnedBy(previous, owner) && intakeHash(previous) !== replaceIfDigest) throw new Error(`CLI command '${basename(path)}' is already managed by another installation`)
  const windowsArgs = args.map(arg => ` "${arg.replace(/\^/g, '^^').replace(/%/g, '%%')}"`).join('')
  const posixArgs = args.map(arg => ` '${arg.replace(/'/g, "'\\''")}'`).join('')
  const windowsGuard = disablePythonBytecode ? 'set PYTHONDONTWRITEBYTECODE=1\r\n' : ''
  const posixGuard = disablePythonBytecode ? 'export PYTHONDONTWRITEBYTECODE=1\n' : ''
  const content = process.platform === 'win32'
    ? `@echo off\r\nrem dsh-med owner: ${owner}\r\n${windowsGuard}${/\.(?:cmd|bat)$/i.test(command) ? 'call ' : ''}"${command.replace(/\^/g, '^^').replace(/%/g, '%%')}"${windowsArgs} %*\r\nexit /b %errorlevel%\r\n`
    : `#!/bin/sh\n# dsh-med owner: ${owner}\n${posixGuard}exec '${command.replace(/'/g, "'\\''")}'${posixArgs} "$@"\n`
  await mkdir(resolve(path, '..'), { recursive: true })
  await replaceTextFile(path, content, process.platform==='win32' ? undefined : 0o755)
  return intakeHash(content)
}

function sameCliPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right)
}

const directNodes = new WeakMap<InstallPlan,string>()
function canAttestArgv(plan: InstallPlan): boolean {
  if (plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed) return false
  const protocol = cliProtocol(plan)
  return protocol === 'argv' || protocol === 'unverified'
}

function needsDirectNode(plan: InstallPlan): boolean {
  const d = plan.details
  return plan.type === 'cli' && canAttestArgv(plan) &&
    (d.providerKind === 'npm' && /\.(?:js|cjs|mjs)$/i.test(d.binEntrypoint ?? '') && medplumInitializerRecipe(d) === undefined ||
     d.providerKind === 'github-npm' && d.sourceEntrypointKind === 'cli' && d.nodeRuntime === 'node')
}

/** Check the reviewed interpreter before preparing an isolated CLI. */
export async function planIsolatedCliRuntime(plan: InstallPlan, options: InstallOptions): Promise<void> {
  if (options.configureUserPath !== false || !options.dshHome || !isAbsolute(options.dshHome)) return
  const d = plan.details
  const needsBun = plan.type === 'cli' && canAttestArgv(plan)
    && d.providerKind === 'github-npm' && d.sourceEntrypointKind === 'cli' && d.nodeRuntime === 'bun'
  if (!needsBun && !needsDirectNode(plan)) return
  const executable = needsBun ? await sourceNodeInterpreter('bun') : await resolveStandaloneNode()
  plan.details.runtimeRequirements = [needsBun ? 'bun' : 'node']
  plan.details.runtimeExecutablePresent = executable !== undefined
  if (executable && !needsBun) {
    directNodes.set(plan, executable)
    plan.details.directNodeExecutable = executable
  } else if (!executable) {
    plan.installability = 'configure'
    plan.warnings.push(`This isolated CLI requires ${needsBun ? 'Bun' : 'a standalone Node.js executable'}. Install the runtime and repeat preparation.`)
  }
}

/** Only attest recipes that can be passed unchanged to spawn without a shell.
 * Other installed commands remain available through their ordinary CLI launcher. */
async function attestCliInvocation(plan: InstallPlan, launch: {command: string; args: string[]}) {
  const details = plan.details
  const entry = launch.args[0]
  if (!canAttestArgv(plan) || !details.providerPath ||
      launch.args.length !== 1 || !entry || !isAbsolute(entry) || !isAbsolute(launch.command)) return undefined
  let runtime: string
  let expectedHash: string | undefined
  if (details.providerKind === 'github-npm' && /^[a-f0-9]{40}$/i.test(plan.revision ?? '')) {
    const policy = reviewedNodeSourceEntrypoint(details.repository ?? '', plan.revision!, details.packageName ?? '', details.version ?? '')
    if (policy?.kind !== 'cli' || !['node','bun'].includes(policy.runtime) ||
        !sameCliPath(entry, resolve(details.providerPath, details.subpath ?? '.', policy.entrypoint))) return undefined
    runtime = policy.runtime
    const key = relative(details.providerPath, entry).split(sep).join('/')
    expectedHash = policy.sourceEvidence[key]
    if (!expectedHash || expectedHash !== details.sourceEvidence?.[key]) return undefined
  } else if (details.providerKind === 'npm' && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(details.integrity ?? '') &&
      details.packageName && details.binEntrypoint && /\.(?:js|mjs|cjs)$/i.test(details.binEntrypoint) &&
      sameCliPath(entry, resolve(details.providerPath, 'node_modules', details.packageName, details.binEntrypoint))) {
    runtime = 'node'
  } else return undefined
  const canonical = await realpath(launch.command)
  if (basename(canonical).toLowerCase() !== (process.platform === 'win32' ? runtime + '.exe' : runtime)) return undefined
  if (runtime === 'node' && canonical !== directNodes.get(plan)) return undefined
  const entrySha256 = createHash('sha256').update(await readFile(entry)).digest('hex')
  if (expectedHash && expectedHash !== entrySha256) throw new Error('Reviewed CLI entrypoint changed during activation')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(canonical)) hash.update(chunk)
  return { command: canonical, args: [...launch.args], executableSha256: hash.digest('hex'), entrySha256 }
}

async function rejectForeignCliCommand(name: string, plannedShim: string): Promise<void> {
  for (const directory of (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)) {
    const candidates = process.platform === 'win32'
      ? ['.exe', '.cmd', '.bat', '.com', '.ps1', ''].map(suffix => join(directory, `${name}${suffix}`))
      : [join(directory, name)]
    for (const candidate of candidates) {
      if (sameCliPath(candidate, plannedShim)) continue
      const file = await stat(candidate).catch(error => {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
        throw error
      })
      if (file?.isFile()) throw new Error(`CLI command '${name}' already exists at ${candidate}; refusing to shadow it`)
    }
  }
}

/** An explicit launcher outside the effective command search path cannot shadow a PATH command. */
async function isolatedCliLauncher(binDirectory: string, options: InstallOptions): Promise<boolean> {
  if (options.configureUserPath !== false || options.dshHome === undefined || !isAbsolute(options.dshHome)) return false
  const bin = await realpath(binDirectory)
  const search = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  // Windows also searches the working directory. Empty PATH entries can name
  // it on POSIX, and callers can execute child commands in options.cwd.
  search.push(process.cwd(), resolve(options.cwd ?? process.cwd()))
  for (let directory of search) {
    directory = directory.trim().replace(/^"(.*)"$/, '$1') || process.cwd()
    if (process.platform === 'win32') {
      let unresolved = false
      directory = directory.replace(/%([^%]+)%/g, (_match, name: string) => {
        const key = Object.keys(process.env).find(item => item.toLowerCase() === name.toLowerCase())
        const value = key === undefined ? undefined : process.env[key]
        if (value === undefined) { unresolved = true; return '' }
        return value
      })
      if (unresolved) return false
    }
    if (sameCliPath(directory, binDirectory)) return false
    try { if (sameCliPath(await realpath(directory), bin)) return false }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') return false }
  }
  return true
}

async function configureCliPath(binDirectory: string, options: InstallOptions): Promise<void> {
  const current = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  if (current.some(path => sameCliPath(path, binDirectory))) return
  const configure = options.configureUserPath ?? (options.dshHome === undefined && process.env.DSH_HOME === undefined)
  if (!configure) return
  if (process.platform === 'win32') {
    const script = "$target=$env:DSH_MED_BIN_TO_ADD;$current=[Environment]::GetEnvironmentVariable('Path','User');$parts=@($current -split ';'|Where-Object{-not [String]::IsNullOrWhiteSpace($_)});$present=$parts|Where-Object{[String]::Equals($_.TrimEnd('\\'),$target.TrimEnd('\\'),[StringComparison]::OrdinalIgnoreCase)};if(-not $present){$next=if([String]::IsNullOrWhiteSpace($current)){$target}else{\"$target;$current\"};[Environment]::SetEnvironmentVariable('Path',$next,'User')}"
    const result = await (options.run ?? run)(['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { cwd: resolve(options.cwd ?? process.cwd()), env: { ...providerEnvironment(), DSH_MED_BIN_TO_ADD: binDirectory }, timeoutMs: 30_000 })
    if (result.exitCode !== 0) throw new Error(`could not update the user PATH: ${result.stderr.trim() || result.stdout.trim()}`)
    return
  }
  const shell = basename(process.env.SHELL ?? 'sh')
  const profile = shell === 'zsh' ? join(homedir(), '.zprofile') : shell === 'fish' ? join(homedir(), '.config', 'fish', 'conf.d', 'dsh-med.fish') : join(homedir(), '.profile')
  const begin = '# >>> dsh-med CLI PATH >>>'
  const end = '# <<< dsh-med CLI PATH <<<'
  const existing = (await readIntakeFile(profile,true,4*1024*1024))?.toString() ?? ''
  const quoted = binDirectory.replace(/'/g, "'\\''")
  const line = shell === 'fish' ? `fish_add_path --prepend --global '${quoted}'` : `export PATH='${quoted}':"$PATH"`
  if (existing.includes(begin) || existing.includes(end)) {
    const lines = existing.split(/\r?\n/)
    const start = lines.indexOf(begin), finish = lines.indexOf(end)
    if (start < 0 || finish !== start + 2 || start !== lines.lastIndexOf(begin) || finish !== lines.lastIndexOf(end)) {
      throw new Error(`unbalanced dsh-med PATH block in ${profile}`)
    }
    if (lines[start + 1] !== line) throw new Error(`dsh-med PATH block in ${profile} points to a different CLI bin directory`)
    return
  }
  await mkdir(resolve(profile, '..'), { recursive: true })
  await replaceTextFile(profile, `${existing}${existing === '' || existing.endsWith('\n') ? '' : '\n'}${begin}\n${line}\n${end}\n`)
}

/** 数据：受管启动器与回执；算法：同锁提交，失败只恢复此次变更。 */
export async function activateCli(plan: InstallPlan, target: string, options: InstallOptions, persist: () => Promise<void>, launch?: { command: string; args: string[] }, disablePythonBytecode = false): Promise<void> {
  const owner = plan.details.providerId!
  const name = cliCommandName(plan)
  const context = installExecution.getStore()
  if (context !== undefined) context.failureStage = 'activation'
  const shim = cliShimPath(dshHome(options), name)
  const binDirectory = resolve(shim, '..')
  await assertOwnedPath(dshHome(options), binDirectory, 'CLI activation')
  await mkdir(binDirectory, { recursive: true })
  await assertOwnedPath(dshHome(options), binDirectory, 'CLI activation')
  const isolated = await isolatedCliLauncher(binDirectory, options)
  await withInstallStateLock(shim+'.lock', options, async () => {
    if (!isolated) await rejectForeignCliCommand(name, shim)
    const previous = await readIntakeFile(shim, true, 1024*1024)
    plan.details.commandName = name
    plan.details.targetPath = target
    delete plan.details.cliInvocation
    let digest: string | undefined
    let previousMode: number | undefined
    try {
      const foreignOwner = previous !== undefined && !cliShimOwnedBy(previous.toString(), owner)
      const replaceIfDigest = foreignOwner ? await reviewedCliLauncherReplacement(plan, shim, previous, options) : undefined
      if (foreignOwner && replaceIfDigest === undefined && !isolated && options.allowUnreviewed === true) {
        plan.warnings.push(`CLI command '${name}' is already managed; the isolated provider was still installed.`)
        plan.details.activationScope = 'provider-only'
      } else {
        previousMode = previous && process.platform !== 'win32' ? (await lstat(shim)).mode & 0o777 : undefined
        // A plain npm JS bin normally has a second installer-generated shell shim.
        // Both launchers can use the original verified argv when no setup wrapper is needed.
        let invocation = launch ?? { command: target, args: [] }
        if (isolated && needsDirectNode(plan) && !directNodes.has(plan)) await planIsolatedCliRuntime(plan,options)
        const standalone = directNodes.get(plan)
        if (isolated && needsDirectNode(plan) && !standalone) throw new Error('Standalone Node.js is required for isolated CLI activation')
        if (standalone && launch?.command === process.execPath && plan.details.providerKind === 'github-npm') invocation = {...launch,command:standalone}
        if (isolated && !launch && plan.verification === 'catalog-reviewed' && !plan.requiresAllowUnreviewed &&
            plan.details.providerKind === 'npm' && /\.(?:js|cjs|mjs)$/i.test(plan.details.binEntrypoint ?? '') &&
            medplumInitializerRecipe(plan.details) === undefined) {
          invocation = npmStdioLaunch(await inspectNpmProvider(plan.details.providerPath!, plan), [], plan)
        }
        const direct = isolated && !disablePythonBytecode ? await attestCliInvocation(plan, invocation) : undefined
        if (direct) plan.details.cliInvocation = direct
        digest = await writeCliShim(shim, owner, target, invocation, disablePythonBytecode, replaceIfDigest)
        try {
          await configureCliPath(binDirectory, options)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (process.platform !== 'win32' || !message.startsWith('could not update the user PATH:')) throw error
          plan.warnings.push('CLI was installed, but Windows rejected the persistent user PATH update; restart with permission or add the managed bin directory to PATH manually.')
        }
        plan.details.shimPath = shim
        plan.details.shimSha256 = digest
        plan.details.activationScope = isolated ? 'absolute-path' : 'path-command'
        if (isolated) plan.warnings.push(`CLI launcher is available only by its absolute managed path: ${shim}; PATH was not changed.`)
      }
      await persist()
    } catch (error) {
      if (digest !== undefined) {
        try {
          const published = await readIntakeFile(shim, true, 1024*1024)
          if (!published || intakeHash(published) !== digest) throw new Error('CLI launcher changed during activation')
          if (previous) await replaceTextFile(shim, previous, previousMode)
          else await rm(shim, {force: true})
        } catch (rollbackError) {
          throw new CliActivationRollbackError([error, rollbackError], 'CLI activation failed and its launcher could not be restored', {cause: error})
        }
      }
      throw error
    }
  })
}

/** 数据：当前或旧版 CLI 回执；算法：只把实际启用的启动器认作本安装拥有。 */
function cliOwnsLauncher(plan: InstallPlan): boolean {
  return plan.details.activationScope !== 'provider-only' && !(Array.isArray(plan.warnings) &&
    plan.warnings.includes(`CLI command '${plan.details.commandName}' is already managed; the isolated provider was still installed.`))
}

export async function deactivateCli(plan: InstallPlan, options: InstallOptions): Promise<void> {
  if (!cliOwnsLauncher(plan)) return
  const name = plan.details.commandName
  const shim = plan.details.shimPath
  if (name === undefined || shim === undefined || plan.details.providerId === undefined) throw new Error('CLI installation has no activation record')
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(name)) throw new Error('CLI activation command name is invalid')
  const expected = cliShimPath(dshHome(options), name)
  if (!sameCliPath(shim, expected)) throw new Error('CLI activation path is outside the managed bin directory')
  await withInstallStateLock(shim+'.lock', options, async () => {
    const content = await readIntakeFile(shim,true,1024*1024)
    if (!content) return
    if (!cliShimOwnedBy(content.toString(),plan.details.providerId!) ||
        plan.details.shimSha256 !== undefined && intakeHash(content)!==plan.details.shimSha256) {
      throw new Error(`refusing to remove changed or foreign CLI command '${name}'`)
    }
    await rm(shim,{force:true})
  })
}

async function writeNpmCliShim(path: string, entrypoint: string, plan?: InstallPlan): Promise<void> {
  const launch = npmStdioLaunch(entrypoint, [], plan)
  const npmRuntime = plan === undefined || medplumInitializerRecipe(plan.details) === undefined ? undefined : join(plan.details.providerPath!, 'node_modules', '.bin')
  const runtimePath = npmRuntime === undefined ? '' : process.platform === 'win32'
    ? `set "PATH=${npmRuntime.replace(/%/g, '%%')};${dirname(process.execPath).replace(/%/g, '%%')};%PATH%"\r\n`
    : `export PATH='${npmRuntime.replace(/'/g, "'\\''")}':'${dirname(process.execPath).replace(/'/g, "'\\''")}':"$PATH"\n`
  const content = process.platform === 'win32'
    ? `@echo off\r\n${runtimePath}"${launch.command.replace(/%/g, '%%')}"${launch.args.map(arg => ` "${arg.replace(/%/g, '%%')}"`).join('')} %*\r\nexit /b %errorlevel%\r\n`
    : `#!/bin/sh\n${runtimePath}exec '${launch.command.replace(/'/g, "'\\''")}'${launch.args.map(arg => ` '${arg.replace(/'/g, "'\\''")}'`).join('')} "$@"\n`
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, content, { encoding: 'utf8', flag: 'wx' })
  if (process.platform !== 'win32') await chmod(path, 0o755)
}

/** 数据：固定 npm CLI 与启动错误；算法：仅补已审缺失包或重建已安装的 DuckDB，再执行同一个入口。 */
async function smokeNpmCli(root: string, plan: InstallPlan, launch: { command: string; args: string[] }, runner: typeof run, allowRepair = true): Promise<void> {
  if (medplumInitializerRecipe(plan.details) !== undefined) {
    beginStartupCheck()
    const npmVersion = await runner([process.execPath, join(root, 'node_modules/npm/bin/npm-cli.js'), '--version'], { cwd: root, env: providerEnvironment(), timeoutMs: 30_000 })
    if (npmVersion.exitCode !== 0 || npmVersion.stdout.trim() !== MEDPLUM_INITIALIZER_NPM.version) throw new Error('Medplum initializer npm runtime did not start with its reviewed version')
    const args = launch.args.at(-1) === '--help' ? launch.args.slice(0, -1) : launch.args
    const result = await runner([launch.command, ...args], { cwd: root, env: providerEnvironment(), timeoutMs: 30_000 })
    if (result.exitCode !== 0) throw new Error(`Medplum initializer startup failed: ${result.stderr}`)
    assertMedplumInitializerReady(result.stdout, result.stderr)
    completeStartupCheck('cli-interactive-prompt-ready')
    return
  }
  if (reviewedFhirHydrantArtifact(plan.details)
    || reviewedRegistryCliUsesStdioMcp(plan.details.packageName ?? '', plan.details.version ?? '', plan.details.integrity ?? '', plan.details.bin ?? '')) {
    const args = launch.args.at(-1) === '--help' ? launch.args.slice(0, -1) : launch.args
    const probeOptions = { cwd: root, env: mcpProviderEnvironment(plan) }
    const probe = await probeStdioMcpToolsOrConfigure(launch.command, args, probeOptions).catch(async error => {
      const missing = error instanceof Error ? missingNodePackageName(error.message) : undefined
      const { packageName, version, integrity, bin } = plan.details
      if (!allowRepair || missing !== 'dicom-parser' || !reviewedHealthcareNpmArtifact(packageName, version, integrity, bin)) throw error
      const fixed = await runner(npmArgv('install', '--save-exact', '--ignore-scripts', '--no-audit', '--no-fund', `dicom-parser@${HEALTHCARE_DICOM_PARSER_VERSION}`),
        { cwd: root, env: providerEnvironment(), timeoutMs: 300_000 })
      if (fixed.exitCode !== 0) throw new Error(`reviewed npm CLI dependency repair failed: ${fixed.stderr.trim()}\n${fixed.stdout.trim()}`)
      return probeStdioMcpToolsOrConfigure(launch.command, args, probeOptions)
    })
    if (probe.tools.length === 0) throw new Error('npm CLI MCP smoke check returned no tools')
    plan.details.tools = probe.tools
    completeStartupCheck('cli-stdio-mcp-tools')
    return
  }
  // 数据：已审 Apple Health bin 实际为 stdio MCP，且没有 --help 分支；算法：使用真实 initialize/tools/list 验证可执行入口。
  if (plan.details.packageName === '@neiltron/apple-health-mcp' && plan.details.version === '1.4.5') {
    const args = launch.args.at(-1) === '--help' ? launch.args.slice(0, -1) : launch.args
    const options = {cwd:root,env:providerEnvironment()}
    const probe = allowRepair ? await probeNpmMcpOrInstallMissing(root,launch.command,args,options,runner)
      : await probeStdioMcpToolsOrConfigure(launch.command,args,options)
    if (!['health_query', 'health_report', 'health_schema'].every(name => probe.tools.includes(name))) throw new Error('Apple Health CLI did not expose its reviewed MCP interface')
    plan.details.tools = probe.tools
    return
  }
  const result = await runner([launch.command, ...launch.args], { cwd: root, env: providerEnvironment(), timeoutMs: 120_000 })
  if (result.exitCode !== 0) throw new Error(`npm CLI smoke check failed: ${result.stderr.trim()}\n${result.stdout.trim()}`)
  const help = assertCliHelpOutput(plan.details.packageName!, `${result.stdout}\n${result.stderr}`)
  completeStartupCheck(help ? `cli-help:${launch.command}` : undefined)
}

export async function prepareNpmCli(plan: InstallPlan, options: InstallOptions): Promise<string> {
  const provider = plan.details.providerPath!
  const runner = options.run ?? run
  const existing = await lstat(provider).catch(() => undefined)
  const target = join(provider, 'bin', process.platform === 'win32' ? `${plan.details.bin}.cmd` : plan.details.bin!)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('npm CLI provider target is not a safe directory')
    await verifyProviderReceipt(provider, plan, 'npm-cli')
    const entrypoint = await inspectNpmProvider(provider, plan)
    await prepareMedplumInitializer(provider, plan.details, true)
    if ((await lstat(target).catch(() => undefined))?.isFile() !== true) throw new Error('npm CLI activation target is missing')
    if (startupRequested()) await smokeNpmCli(provider,plan,npmStdioLaunch(entrypoint,['--help'],plan),runner,false)
    return target
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'npm-cli-'))
  const prepared = join(staging, 'provider')
  try {
    await mkdir(prepared)
    await writeFile(join(prepared, 'package.json'), `${JSON.stringify({ private: true }, null, 2)}\n`, 'utf8')
    const runtimePackages = medplumInitializerRecipe(plan.details) === undefined ? [] : [`npm@${MEDPLUM_INITIALIZER_NPM.version}`]
    const installed = await runner(npmArgv('install', '--save-exact', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-input', `${plan.details.packageName}@${plan.details.version}`, ...runtimePackages), { cwd: prepared, env: await npmDependencyEnvironment(options), timeoutMs: remainingProcessTimeout() || 600_000 })
    if (installed.exitCode !== 0) throw new Error(`npm CLI installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    await rejectNpmLifecycleScripts(prepared, plan.details.packageName!, false)
    await inspectNpmProvider(prepared, plan)
    await prepareMedplumInitializer(prepared, plan.details)
    const finalEntrypoint = resolve(provider, 'node_modules', ...plan.details.packageName!.split('/'), plan.details.binEntrypoint!)
    await writeNpmCliShim(join(prepared, 'bin', process.platform === 'win32' ? `${plan.details.bin}.cmd` : plan.details.bin!), finalEntrypoint, plan)
    const preparedEntrypoint = resolve(prepared, 'node_modules', ...plan.details.packageName!.split('/'), plan.details.binEntrypoint!)
    const launch = npmStdioLaunch(preparedEntrypoint, ['--help'], plan)
    if (startupRequested()) await smokeNpmCli(prepared, plan, launch, runner)
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    const treeIntegrity = await providerTreeIntegrity(provider)
    await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'npm-cli', packageName: plan.details.packageName, version: plan.details.version, integrity: plan.details.integrity, treeIntegrity, bin: plan.details.bin }, null, 2)}\n`, 'utf8')
    return target
  } catch (error) {
    await rm(provider, { recursive: true, force: true })
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

function auditedCliArchivePath(path: string, stripComponents: number): string {
  if (path.includes('\\') || path.includes(':') || path.startsWith('/')) throw new Error(`archive contains an unsafe path: ${path}`)
  const segments = path.split('/').filter(Boolean)
  if (segments.some(segment => segment === '.' || segment === '..')) throw new Error(`archive contains an unsafe path: ${path}`)
  return segments.slice(stripComponents).join('/')
}

async function extractAuditedCliArchive(file: string, destination: string, entrypoint: string, stripComponents: number): Promise<void> {
  const { extract, list } = await import('tar')
  const entries = new Map<string, 'file' | 'directory'>()
  let count = 0
  let bytes = 0
  let pathBytes = 0
  let executableFound = false
  await list({ file, strict: true, onReadEntry(entry) {
    count += 1
    pathBytes += Buffer.byteLength(entry.path, 'utf8')
    if (count > 10_000 || entry.path.length > 1024 || pathBytes > 4 * 1024 * 1024) throw new Error('CLI archive metadata exceeds its safety limit')
    if (entry.meta || !['File', 'OldFile', 'Directory'].includes(entry.type)) throw new Error(`CLI archive entry type is not allowed: ${entry.type}`)
    const output = auditedCliArchivePath(entry.path, stripComponents)
    if (output === '') {
      if (entry.type === 'Directory') return
      throw new Error(`CLI archive file disappears after stripComponents: ${entry.path}`)
    }
    const key = process.platform === 'win32' ? output.toLowerCase() : output
    if (entries.has(key)) throw new Error(`CLI archive entries collide after extraction: ${output}`)
    const fileEntry = entry.type === 'File' || entry.type === 'OldFile'
    if (fileEntry) {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('CLI archive entry has an invalid size')
      bytes += entry.size
      if (bytes > 512 * 1024 * 1024) throw new Error('CLI archive exceeds 512 MiB after extraction')
    }
    entries.set(key, fileEntry ? 'file' : 'directory')
    if ((process.platform === 'win32' ? output.toLowerCase() : output) === (process.platform === 'win32' ? entrypoint.toLowerCase() : entrypoint) && fileEntry) executableFound = true
  } })
  if (!executableFound) throw new Error(`CLI archive does not contain entrypoint ${entrypoint}`)
  await extract({ file, cwd: destination, strip: stripComponents, strict: true, preservePaths: false, noChmod: true })
}

async function extractAuditedCliZip(file: string, destination: string, entrypoint: string, stripComponents: number): Promise<void> {
  const yauzl = await import('yauzl')
  const zip = await new Promise<import('yauzl').ZipFile>((resolveZip, rejectZip) => {
    yauzl.open(file, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, value) => error !== null || value === undefined ? rejectZip(error ?? new Error('could not open CLI zip archive')) : resolveZip(value))
  })
  const entries = new Map<string, 'file' | 'directory'>()
  let count = 0
  let bytes = 0
  let pathBytes = 0
  let executableFound = false
  try {
    await new Promise<void>((resolveZip, rejectZip) => {
      let settled = false
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        rejectZip(error instanceof Error ? error : new Error(String(error)))
      }
      zip.on('error', fail)
      zip.on('end', () => {
        if (settled) return
        if (!executableFound) {
          settled = true
          rejectZip(new Error(`CLI archive does not contain entrypoint ${entrypoint}`))
        } else {
          settled = true
          resolveZip()
        }
      })
      zip.on('entry', (entry) => {
        if (settled) return
        void (async () => {
          count += 1
          pathBytes += Buffer.byteLength(entry.fileName, 'utf8')
          if (count > 10_000 || entry.fileName.length > 1024 || pathBytes > 4 * 1024 * 1024) throw new Error('CLI archive metadata exceeds its safety limit')
          const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff
          if ((unixMode & 0xf000) === 0xa000) throw new Error(`CLI archive contains a symbolic link: ${entry.fileName}`)
          const isDirectory = entry.fileName.endsWith('/')
          const output = auditedCliArchivePath(entry.fileName, stripComponents)
          if (output === '') {
            if (!isDirectory) throw new Error(`CLI archive file disappears after stripComponents: ${entry.fileName}`)
            zip.readEntry()
            return
          }
          const key = process.platform === 'win32' ? output.toLowerCase() : output
          if (entries.has(key)) throw new Error(`CLI archive entries collide after extraction: ${output}`)
          if (isDirectory) {
            entries.set(key, 'directory')
            await mkdir(resolve(destination, ...output.split('/')), { recursive: true })
            zip.readEntry()
            return
          }
          if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0) throw new Error('CLI archive entry has an invalid size')
          bytes += entry.uncompressedSize
          if (bytes > 512 * 1024 * 1024) throw new Error('CLI archive exceeds 512 MiB after extraction')
          const outputPath = resolve(destination, ...output.split('/'))
          await mkdir(resolve(outputPath, '..'), { recursive: true })
          const stream = await new Promise<NodeJS.ReadableStream>((resolveStream, rejectStream) => zip.openReadStream(entry, (error, value) => error !== null || value === undefined ? rejectStream(error ?? new Error('could not read CLI archive entry')) : resolveStream(value)))
          await pipeline(stream, createWriteStream(outputPath, { flags: 'wx' }))
          entries.set(key, 'file')
          if ((process.platform === 'win32' ? output.toLowerCase() : output) === (process.platform === 'win32' ? entrypoint.toLowerCase() : entrypoint)) executableFound = true
          zip.readEntry()
        })().catch(fail)
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
}

async function verifyFixedCliProvider(provider: string, plan: InstallPlan): Promise<string> {
  const receipt = JSON.parse(await readFile(join(provider, 'dsh-med-receipt.json'), 'utf8')) as Record<string, unknown>
  if (receipt.kind !== 'fixed-cli' || receipt.version !== plan.details.version || receipt.sha256 !== plan.details.sha256 || receipt.entrypoint !== plan.details.entrypoint || receipt.treeIntegrity !== await providerTreeIntegrity(provider)) throw new Error('existing CLI provider does not match the reviewed plan')
  const target = resolve(provider, ...plan.details.entrypoint!.split('/'))
  const info = await lstat(target).catch(() => undefined)
  if (info?.isFile() !== true || info.isSymbolicLink()) throw new Error('CLI entrypoint is missing or unsafe')
  return target
}

/** 数据：固定 CLI 入口；算法：只有本次真实启动完成时记录本次证据。 */
async function smokeFixedCli(target: string, cwd: string, options: InstallOptions): Promise<void> {
  if (!startupRequested()) return
  beginStartupCheck()
  const smoke = await (options.run ?? run)([target,'--help'],{cwd,env:providerEnvironment(),timeoutMs:120_000})
  if (smoke.exitCode !== 0) throw new Error(`CLI smoke check failed: ${smoke.stderr.trim() || smoke.stdout.trim()}`)
  const help = assertCliHelpOutput('', `${smoke.stdout}\n${smoke.stderr}`)
  completeStartupCheck(help ? `cli-help:${target}` : undefined)
}

export async function prepareFixedCli(plan: InstallPlan, options: InstallOptions): Promise<string> {
  const provider = plan.details.providerPath!
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('CLI provider target is not a safe directory')
    const target=await verifyFixedCliProvider(provider,plan)
    await smokeFixedCli(target,provider,options)
    return target
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'fixed-cli-'))
  const prepared = join(staging, 'provider')
  try {
    await mkdir(prepared)
    const bytes = await downloadCliArtifact(plan.details.url!, options.fetch ?? defaultFetch(), options.lookup, 'CLI artifact')
    if (createHash('sha256').update(bytes).digest('hex') !== plan.details.sha256) throw new Error('CLI artifact SHA-256 changed after installation review')
    if (plan.details.artifactKind === 'archive') {
      const archive = join(staging, plan.details.url!.toLowerCase().endsWith('.zip') ? 'source.zip' : 'source.tar.gz')
      await writeFile(archive, bytes, { flag: 'wx' })
      if (archive.endsWith('.zip')) await extractCliZip(archive, prepared, plan.details.entrypoint!, plan.details.stripComponents ?? 0)
      else await extractAuditedCliArchive(archive, prepared, plan.details.entrypoint!, plan.details.stripComponents ?? 0)
    } else {
      const target = resolve(prepared, ...plan.details.entrypoint!.split('/'))
      await mkdir(resolve(target, '..'), { recursive: true })
      await writeFile(target, bytes, { flag: 'wx' })
    }
    const preparedTarget = resolve(prepared, ...plan.details.entrypoint!.split('/'))
    const realPrepared = await realpath(prepared)
    const realTarget = await realpath(preparedTarget)
    if (!realTarget.startsWith(`${realPrepared}${sep}`) || !(await lstat(realTarget)).isFile()) throw new Error('CLI entrypoint resolves outside its provider')
    if (process.platform !== 'win32') await chmod(realTarget, 0o755)
    await smokeFixedCli(realTarget,prepared,options)
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    const treeIntegrity = await providerTreeIntegrity(provider)
    await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'fixed-cli', version: plan.details.version, sha256: plan.details.sha256, entrypoint: plan.details.entrypoint, treeIntegrity }, null, 2)}\n`, 'utf8')
    return resolve(provider, ...plan.details.entrypoint!.split('/'))
  } catch (error) {
    await rm(provider, { recursive: true, force: true })
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function locateCargoBin(root: string, name: string): Promise<string> {
  const candidates = process.platform === 'win32'
    ? [join(root, 'bin', `${name}.exe`), join(root, 'bin', name)]
    : [join(root, 'bin', name)]
  for (const path of candidates) {
    if (await isSafeRegularFile(path)) return path
  }
  throw new Error(`cargo CLI binary '${name}' is missing`)
}

/** Check the installed source CLI using its reviewed startup mode. */
export async function smokeSourceCli(plan: InstallPlan, command: string, args: string[], options: InstallOptions): Promise<void> {
  if (!startupRequested()) return
  beginStartupCheck()
  const nodeSource = plan.details.providerKind === 'github-npm'
    ? reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '')
    : undefined
  if (nodeSource?.cdkSynthesisTemplate !== undefined && plan.details.bin === nodeSource.bin) {
    await smokeCdkSynthesis(plan, command, args, nodeSource.cdkSynthesisTemplate, options.run ?? run)
    completeStartupCheck('source-cli-cdk-synthesis')
    return
  }
  if (plan.details.sourceBuildPolicy === OMICSCLAW_INTERACTIVE_POLICY
    && reviewedOmicsClawInteractive(plan.details.repository, plan.revision, plan.details.packageName, plan.details.bin)) {
    // This entrypoint starts the interactive loop even with --help. Load its console entry and terminal backend without starting a model session.
    const check = [
      'import sys',
      'from importlib.metadata import distribution',
      'from omicsclaw.surfaces.cli import interactive',
      'entries = {entry.name: entry for entry in distribution("omicsclaw").entry_points if entry.group == "console_scripts"}',
      'entry = entries[sys.argv[1]]',
      'assert entry.value == "omicsclaw.surfaces.cli:main" and callable(entry.load())',
      'assert interactive._HAS_PROMPT_TOOLKIT',
    ].join('\n')
    const result = await (options.run ?? run)([venvPython(plan.details.providerPath!), '-I', '-B', '-c', check, plan.details.bin!], {
      cwd: plan.details.providerPath!, env: providerEnvironment(), timeoutMs: 120_000,
    })
    if (result.exitCode !== 0) throw new Error(`OmicsClaw interactive CLI import check failed: ${result.stderr.trim() || result.stdout.trim()}`)
    completeStartupCheck(`source-cli-interactive-import:${plan.details.bin}`)
    return
  }
  const httpTransport = reviewedPythonHttpCli({ ...plan.details, revision: plan.revision })
  if (httpTransport !== undefined) {
    const probe = await probePythonHttpCli(venvPython(plan.details.providerPath!), [command, ...args], httpTransport,
      { cwd: plan.details.providerPath!, env: mcpProviderEnvironment(plan), runner: options.run ?? run,
        path: reviewedPythonHttpCliPath({ ...plan.details, revision: plan.revision }) })
    plan.details.tools = probe.tools
    completeStartupCheck(`cli-http-mcp-tools:${httpTransport}`)
    return
  }
  const forceStdio = plan.details.providerKind === 'github-pypi' && reviewedCliRequiresExactConsole(plan.details.repository ?? '', plan.revision ?? '')
  if (forceStdio || ['github-pypi', 'github-npm'].includes(plan.details.providerKind ?? '') && reviewedCliUsesStdioMcp(
    plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '',
    plan.details.entrypoint ?? plan.details.bin ?? '',
  )) {
    const probe = plan.details.providerKind === 'github-npm'
      ? await probeStdioMcpToolsOrConfigure(command, args, { cwd: plan.details.providerPath!, env: mcpProviderEnvironment(plan) })
      : await probeStdioMcpToolsPinned(command, forceStdio ? [...args, '--transport', 'stdio'] : args, {
      cwd: plan.details.providerPath!, env: mcpProviderEnvironment(plan), python: venvPython(plan.details.providerPath!),
      runner: options.run ?? run, pythonRequirements: plan.details.pythonRequirements ?? [],
      ...(process.platform === 'win32' ? { timeoutMs: 300_000 } : {}),
    })
    if (probe.tools.length === 0) throw new Error('source CLI MCP smoke check returned no tools')
    plan.details.tools = probe.tools
    completeStartupCheck('cli-stdio-mcp-tools')
    return
  }
  const probe = plan.details.providerKind === 'github-cargo'
    ? reviewedCargoPolicy(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.bin ?? '').probe
    : undefined
  const temporary = probe === undefined ? undefined : await mkdtemp(join(tmpdir(), 'dsh-cli-smoke-'))
  try {
    if (probe !== undefined) await writeFile(join(temporary!, probe.filename), probe.content, { flag: 'wx' })
    const checked = await (options.run ?? run)([command, ...args, ...(probe === undefined ? ['--help'] : [join(temporary!, probe.filename)])], {
      cwd: plan.details.providerPath!, env: providerEnvironment(), timeoutMs: process.platform === 'win32' ? 300_000 : 120_000,
    })
    if (checked.exitCode !== 0) throw new Error(`source CLI smoke check failed: ${checked.stderr.trim() || checked.stdout.trim()}`)
    if (isReviewedBiomcpWhoRuntime(plan) && !checked.stdout.includes('BIOMCP_WHO_WORKSPACE')) throw new Error('BioMCP WHO CLI did not return its workspace help')
    const verified = probe !== undefined || isReviewedBiomcpWhoRuntime(plan) || assertCliHelpOutput(plan.details.packageName ?? '', `${checked.stdout}\n${checked.stderr}`)
    completeStartupCheck(verified ? `source-cli-smoke:${command}` : undefined)
  } finally {
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true })
  }
}

/** Synthesize the fixed sample under a temporary home with a synthetic AWS environment. */
async function smokeCdkSynthesis(plan: InstallPlan, command: string, args: string[], templateName: string, runner: typeof run): Promise<void> {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-cdk-synthesis-'))
  const assembly = join(temporary, 'assembly')
  try {
    const inherited = Object.fromEntries(Object.entries(providerEnvironment())
      .filter(([key]) => /^(?:PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT|LANG|LC_ALL|LC_CTYPE)$/i.test(key)))
    const checked = await runner([command, ...args], {
      cwd: await sourceNpmWorkdir(plan.details.providerPath!, plan), timeoutMs: 120_000,
      env: { ...inherited, HOME: temporary, USERPROFILE: temporary, TMP: temporary, TEMP: temporary, TMPDIR: temporary,
        AWS_EC2_METADATA_DISABLED: 'true', CDK_DEFAULT_ACCOUNT: '000000000000', CDK_DEFAULT_REGION: 'us-east-1',
        CDK_CONTEXT_JSON: JSON.stringify({ 'aws:cdk:disable-asset-staging': true }), CDK_OUTDIR: assembly },
    })
    if (checked.exitCode !== 0) throw new Error(`reviewed CDK synthesis failed: ${checked.stderr.trim() || checked.stdout.trim()}`)
    const bytes = await readIntakeFile(join(assembly, templateName), false, 1024 * 1024)
    const template = JSON.parse(bytes!.toString('utf8')) as { Resources?: Record<string, { Type?: unknown }> } | null
    const resources = template?.Resources
    if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) throw new Error('reviewed CDK synthesis produced an invalid resource map')
    const types = new Set(Object.values(resources).map(resource => resource?.Type))
    if (!types.has('AWS::ECS::TaskDefinition') || !types.has('AWS::ECS::Service')) {
      throw new Error('reviewed CDK synthesis did not produce the expected Fargate resources')
    }
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

/** 数据：Python 控制台加载器；算法：保存脚本以避免在 Windows/POSIX 命令包装层丢失多行参数。 */
export async function persistSourceCliLaunch(plan: InstallPlan, command: string, args: string[]): Promise<{ command: string; args: string[] }> {
  let codeIndex = args[0] === '-B' ? 1 : 0
  if (args[codeIndex] === '-I') codeIndex += 1
  // Explicit UTF-8 flags may accompany isolation because -I ignores Python
  // environment controls. Preserve the reviewed interpreter prefix in shims.
  if (args[codeIndex] === '-X' && args[codeIndex + 1] === 'utf8') codeIndex += 2
  else if (args[codeIndex] === '-Xutf8') codeIndex += 1
  if (command !== venvPython(plan.details.providerPath!) || args[codeIndex] !== '-c' || args[codeIndex + 1] === undefined) return { command, args }
  const content = '# LOCKED: false\n' + args[codeIndex + 1] + '\n'
  const launcher = join(plan.details.providerPath!, `dsh-med-cli-launch-${createHash('sha256').update(content).digest('hex').slice(0, 16)}.py`)
  const existing = await readFile(launcher, 'utf8').catch(() => undefined)
  if (existing !== undefined && existing !== content) throw new Error('source CLI launcher differs from the verified launch program')
  if (existing === undefined) await writeFile(launcher, content, { flag: 'wx' })
  return { command, args: [...args.slice(0, codeIndex), launcher, ...args.slice(codeIndex + 2)] }
}

export function sourceCliPackageRollbackPending(provider: string): void {
  const context = installExecution.getStore()
  if (context?.cliPackage?.providerPath !== provider) return
  context.cliPackage.observation = { status: 'unverified',
    evidence: [...context.cliPackage.observation.evidence, `provider-rollback-started:${provider}`],
    reason: 'The source package and dependency check completed, but rollback has started. The remaining installed files have not been verified.' }
}

export function sourceCliPackageRolledBack(provider: string): void {
  const context = installExecution.getStore()
  if (context?.cliPackage?.providerPath !== provider) return
  context.cliPackage.observation = { status: 'failed',
    evidence: [...context.cliPackage.observation.evidence, `provider-rollback-completed:${provider}`],
    reason: 'The source package and dependency check completed, but a later stage failed and the newly created provider was removed. The installed path is now absent.' }
}

export async function inspectCliOwnedFiles(receipt: InstallationReceipt, options: InstallOptions): Promise<{ provider: string }> {
  const plan = receipt.plan
  const provider = plan.details.providerPath
  if (provider === undefined || plan.details.targetPath === undefined) throw new Error('CLI receipt has no complete provider record')
  const managedRoot = join(dshHome(options), 'dsh-med', 'providers', 'cli')
  if (!resolve(provider).startsWith(managedRoot+sep)) throw new Error('CLI provider is outside its managed root')
  await assertOwnedPath(dshHome(options),provider,'CLI provider')
  const target = resolve(plan.details.targetPath)
  const providerRoot = resolve(provider)
  if (resolve(receipt.installedPath) !== target || (target !== providerRoot && !target.startsWith(`${providerRoot}${sep}`))) throw new Error('CLI receipt target is outside its provider')
  const providerInfo = await lstat(provider).catch(error=>{
    if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error
  })
  if (!providerInfo) return {provider}
  if (!providerInfo.isDirectory() || providerInfo.isSymbolicLink()) throw new Error('CLI provider is unsafe')
  const targetInfo = await lstat(target)
  if (targetInfo?.isFile() !== true || targetInfo.isSymbolicLink()) throw new Error('CLI activation target is missing or unsafe')
  if (plan.details.providerKind === 'pypi-cli') await verifyProviderReceipt(provider, plan, 'pypi-cli')
  else if (plan.details.providerKind === 'npm') {
    await verifyProviderReceipt(provider, plan, 'npm-cli')
    await inspectNpmProvider(provider, plan)
  } else if (plan.details.providerKind === 'github-npm' || plan.details.providerKind === 'github-pypi' || plan.details.providerKind === 'github-cargo') {
    await verifyGithubSourcePackageReceipt(provider, plan)
  } else await verifyFixedCliProvider(provider, plan)
  return { provider }
}

export async function removeCliOwnedFiles(owned: { provider: string }): Promise<void> {
  await rm(owned.provider, { recursive: true, force: true })
}
