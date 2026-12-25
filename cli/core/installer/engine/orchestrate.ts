// LOCKED: false

import {planGeneratedPython, prepareGeneratedPython} from '../../../commands/create/generated-python-install.js'
import { planGeneratedSkill, installGeneratedSkill } from '../../../commands/create/generated-skill-install.js'
import { planGeneratedPlugin, installGeneratedPlugin, removeGeneratedPlugin } from '../../../commands/create/generated-plugin-install.js'
import { planGeneratedMcp, prepareGeneratedMcp, generatedMcpDsh } from '../../../commands/create/generated-mcp-install.js'
import { prepareVendoredScanpyBuildManifest, reviewedSourcePythonVersionFailure, reviewedVendoredScanpyBuild } from '../runtime/python-source-version-evidence.js'
import { reviewedAppleHealthWindowsManifest } from '../runtime/apple-health-windows-packaging.js'
import { bindReviewedPaperSearchRuntime, preparePaperSearchSource, verifyPaperSearchRuntime } from '../adapters/paper-search-runtime.js'
import { medicalGwasToolDescription } from '../adapters/medical-gwas-api.js'
import { medicalPathwayCommonsGraphTool } from '../adapters/medical-pathway-commons.js'
import { EVERYCURE_MCP, MEDICAL_MCPS_NATIVE_SOURCE, isEveryCureMcpDistribution, isRepairedMedicalMcpsSource } from '../runtime/python-mcp-native-object.js'
import { prepareReviewedEveryCure } from '../adapters/medical-everycure.js'
import { prepareBiomcpWhoSource, verifyBiomcpWhoRuntime } from '../adapters/biomcp-who-runtime.js'
import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_DUCKDB, APPLE_HEALTH_MCP_SOURCE, appleHealthClickHousePlatformProblem, isAppleHealthClickHouseDistribution, isAppleHealthDuckDbDistribution } from '../adapters/apple-health-mcp-runtime.js'
import { isPdbMcpDistribution, PDB_MCP } from '../runtime/pdb-mcp-source.js'
import { isOpenGenesMcpDistribution, OPEN_GENES_MCP } from '../runtime/opengenes-mcp-source.js'
import { isOpenMedMcpDistribution, OPENMED_MCP } from '../runtime/openmed-mcp-source.js'
import { deepResearchLoopbackUrl, DEEP_RESEARCH_MCP, isDeepResearchMcpSelection } from '../runtime/deep-research-mcp-source.js'
import { createHash } from 'node:crypto'
import { dshPluginLocalSourceArgument } from '../../catalog/dsh-plugin-source-argument.js'
import { access, cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { parse } from 'yaml'
import { x as extractTar } from 'tar'
import { reviewedMcpAlias } from '../../catalog/catalog-locator.js'
import { defaultCatalogDirectory, loadCatalog } from '../../catalog/catalog.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import { loadEntryIndex } from '../../catalog/entry-index.js'
import { reviewedPluginManifest, reviewedPluginManifestPolicies, reviewedPluginSourceEdits } from '../../catalog/dsh-plugin-compatibility.js'
import { searchBoostSource } from '../../catalog/dsh-plugin-search-boost.js'
import { inspectRemoteMcpAccess, probeRemoteMcpTools } from '../runtime/mcp.js'
import {readIntakeFile} from '../../shared/fs-lock.js'
import { ConfigureRequiredError, configureEnvNames, githubIdentity, isConfigureFailure, isRegistryMiss, isSkillSizeLimitError, missingRequiredArgs } from './source-fallback.js'
import { GithubHttpError } from '../../shared/github-request-budget.js'
import { lookupUnavailableUpstream } from './upstream-availability.js'
import { dshArgv, npmArgv, remainingProcessTimeout, run, withProcessDeadline, withProcessRecovery } from '../../shared/process.js'
import { SKILL_IGNORED_DIRECTORIES, SKILL_TREE_MAX_RESPONSE_BYTES } from './skill-limits.js'
import { isPlaceholderVersion, isUsableEnvName, isLocalMcpEnvReference } from '../../../dev-commands/forge/ecosystem/pipeline-fields.js'
import { isMedicalTerminologiesSnomedArtifact, isMedicalTerminologiesSnomedTool, isReviewedPancrePalFulltextLaunch, isReviewedPancrePalFulltextTool, isReviewedPancrePalPubmedArtifact, isSnowstormBaseUrl, mcpToolOptInEnabled, MEDICAL_TERMINOLOGIES_SNOMED, PANCREPAL_PUBMED_FULLTEXT, PAPER_SEARCH_ACM_TARGET, PAPER_SEARCH_SOURCE, reviewedInactiveMcpTool, reviewedPythonMcpExtras, reviewedTogoKeggMcpTool, TOGO_KEGG_OPT_IN, TOGO_MCP_SOURCE } from './mcp-source-entrypoints.js'
import { FIRECRAWL_MCP, firecrawlToolNeedsEndpoint, isReviewedFirecrawlMcp } from './mcp-source-entrypoints.js'
import { reviewedNodeSourceEntrypoint } from '../runtime/node-source-entrypoints.js'
import { SCHOLARLY_MCP } from '../runtime/scholarly-mcp.js'
import { isTaiwanHealthMcpDistribution, TAIWAN_HEALTH_MCP } from '../runtime/taiwan-health-mcp.js'
import { buildReviewedNodeSource } from '../runtime/node-source-builds.js'
import { reviewedCliPythonPolicy, reviewedPythonBuildManifest, reviewedNpmWorkspace, reviewedCargoPolicy, reviewedPubmedCliEnvironment } from './cli-source-adapters.js'
import { prepareDeepCellLayout, reviewedDeepCellLayout, reviewedPythonSourcePolicy, verifyReviewedPythonSourcePolicy, reviewedPythonLocalWheelRequirements, prepareReviewedPythonLocalPackaging } from '../runtime/python-source-dependencies.js'
import { isReviewedPubmedMcpPublicLaunch, PUBMED_MCP_PUBLIC } from '../adapters/pubmed-mcp-runtime.js'
import { AACT_LOCAL, isAactLocalDistribution } from '../adapters/aact-local-runtime.js'
import { TU_CONNECTED_SOURCE, reviewedTuConnectedTool } from '../adapters/tooluniverse-connected-runtime.js'
import { TOOLUNIVERSE_PATHWAY_COMMONS, isPathwayCommonsDistribution, isPathwayCommonsPlan, isPathwayCommonsTool } from '../adapters/tooluniverse-pathway-commons.js'
import { reviewedToolUniverseDataDistribution, reviewedToolUniverseDataPlan, toolUniverseDataRoute } from '../adapters/tooluniverse-local-data.js'
import { toolUniverseChrombpnet, validToolUniverseChrombpnetModelPath } from '../adapters/tooluniverse-chrombpnet.js'
import { toolUniverseExpert, validToolUniverseExpertPort } from '../adapters/tooluniverse-expert.js'
import { isToolUniverseRService } from '../adapters/tooluniverse-r-runtime.js'
import { toolUniverseCpuWheels } from '../adapters/tooluniverse-cpu-torch.js'
import { checkedCliContactOmission, reviewedPythonPackagingManifest, reviewedPythonPackagingPolicy } from '../runtime/python-source-packaging.js'
import { projectRequiresPython } from '../runtime/python-interpreter-selection.js'
import { bootstrapReviewedSourcePythonPip } from '../runtime/python-source-pip-bootstrap.js'
import { pythonVersionsEquivalent } from '../runtime/python-version-equivalence.js'
import { diagnoseReviewedMultiomicsMissingR, diagnoseReviewedNativeWindowsPythonFailure, multiomicsRCompatibilityRequirements, reviewedMultiomicsRequiresR } from '../runtime/python-platform-failure.js'
import { medplumInitializerRecipe } from '../adapters/medplum-initializer.js'
import { reviewedToolUniverseCensusRequirements, toolUniverseCensusRepairKey } from '../adapters/tooluniverse-census-runtime.js'
import { reviewedToolUniverseOxoTool, TOOLUNIVERSE_OXO, toolUniverseOxoArgs } from '../adapters/tooluniverse-oxo-runtime.js'
import { langcareMcpConfigEnvironment } from '../adapters/langcare-mcp-runtime.js'
import { fhirHydrantConfiguration, reviewedFhirHydrantArtifact, reviewedFhirHydrantSpecifier } from '../adapters/fhirhydrant-runtime.js'
import { FHIR_DSL, isFhirDslDistribution, isFhirDslPlan, isFhirDslTool } from '../adapters/fhir-dsl-runtime.js'
import { isReviewedOathArtifact, isReviewedOathCompactTool, oathCompactEnvironment, OATH_MCP } from '../adapters/oath-mcp-runtime.js'
import { BIOMCP_R_MIRROR, BIOMCP_SQLITE, biomcpAnalysisPeerRequirements, biomcpAnalysisPeerIdentity, biomcpAnalysisEnvironment, biomcpOptionalPeerLock, biomcpAnalysisCoreLock, biomcpAnalysisEntryMode, isReviewedBiomcpSqliteEntry, isReviewedBiomcpSqliteLaunch, reviewedBiomcpAnalysisLaunch } from '../adapters/biomcp-analysis-runtime.js'
import { biomcpBedRuntimePolicy, biomcpBedRuntimeIdentity } from '../adapters/biomcp-bed-runtime.js'
import { reviewedPypiMcpRequirements, reviewedPypiCliArtifactRequirements } from '../runtime/pypi-mcp-compatibility.js'
import { isOmicverseRegistryDistribution, isOmicverseRegistryEntry, isOmicverseRegistryPlan, isOmicverseRegistryTool, OMICVERSE_REGISTRY } from '../runtime/omicverse-mcp-source.js'
import { longevityMetadataTarget, reviewedLongevityMetadataDistribution, reviewedLongevityMetadataPlan } from '../runtime/longevity-mcp-queries.js'
import { pythonHttpCliLaunch } from '../runtime/python-http-cli.js'
import { applyPythonCliLookupRepair, pythonCliLookupRecipeKey } from '../runtime/python-cli-lookup-repair.js'
import { captureInstallationEnvironment, isInstallationTimeout, recordInstallationEvidence } from './installation-evidence.js'
import type { RuntimeEvidenceRecord } from './runtime-evidence.js'
import { createInstallStageReport } from './install-stage-tracker.js'
import { configuredSourcePackagePolicy } from './configured-source-packages.js'
import { CliActivationRollbackError, CliSelectionRequired, InstallOptions, InstallOutcome, InstallPlan, InstallationReceipt, McpToolSelectionState, NpmResolution, PreparedMcp, PypiResolution, ResolvedCliArtifact, ResolvedGithub, UninstallOutcome } from './types.js'
import { assertOwnedPath, beginStartupCheck, completeStartupCheck, composedDshRows, defaultFetch, DSH_PLUGIN_SKIP_BUILD_FLAGS, dshEnvironment, dshHome, emitInstallStages, ensureManagedDirectory, GIT_LOCK_NAMES, GITHUB_NAME, installationId, installationStatePath, installExecution, isSafeRegularFile, isTransientGitFetchError, materializeReviewedBuildLfs, MCP_REMOTE, npmDependencyEnvironment, omitExportedSourceLinks, parsePypiLocator, pinnedSourceTreeCache, pluginStagingRoot, profileDependencyValue, providerEnvironment, providerTreeIntegrity, publishPreparedDirectory, readInstallationReceipt, remoteProbeHeaders, removeProfilePackage, replaceTextFile, reportProgress, runtimePlatform, safeProfile, sha256Bytes, slug, SOURCE_PYTHON_DEPENDENCY_CONTRACT_POLICY_VERSION, sourceCargoExecutable, sourceFallbackPin, sourcePinWithIdentity, sourceWeasyPrintDllDirectory, startupRequested, toolUniverseSelectionPlan, validateTypeOptions, verifyProviderReceipt, withInstallStateLock, writeReceipt } from './shared.js'
import { assertSourceCliGitPins, cloneEnvGroupVenv, completeSourcePythonCliPackage, ensureVenvPip, legacyFastMcpResolutionRequirements, mergedPythonRequirements, preferredPythonRetry, providerVenvEnvironment, pyprojectDependencySpecs, pythonCommand, pythonProxyRequirements, sourcePythonContractEnvironment, sourcePythonContractLedgers, venvPipCommand, venvPython, verifyGithubPythonReceipt } from './python.js'
import { githubNodeSourceLaunch, githubSourcePackagePlan, inspectPlugin, locateGithubNpmDirectory, materializePinnedGithubPaths, parseGithubLocator, parseGithubReleaseLocator, pinnedGithubSourcePaths, pinnedGithubSourcePlan, pipInstallGithubPython, resolveGithub, safeGithubArchivePath, safeGithubSubpath, sourcePythonComponentDirectory, sourcePythonWorkdir, verifyGithubSourcePackageReceipt } from './github.js'
import { containsComposedMcp, ensureLegacyFastMcp, existingMcpIdentities, locateManagedMcpBlock, mayReplaceOwnedMcpBlock, mcpArgs, mcpManagedBlock, mcpProviderEnvironment, mergeGlobalMcpPatch, npmMcpProviderPath, prepareGithubPythonMcp, prepareMcpRuntimeDirectory, prepareMcpToolSelection, probeGithubNpmMcp, probeStdioMcpToolsPinned, pypiMcpProviderPath, removeMcpConfiguration, removeMcpToolSelection, resolveMcp, restoreMcpToolSelection, validateMcpEnvironmentValue, validateRemoteMcpHost } from './mcp.js'
import { activateCli, cliProtocol, deactivateCli, inferType, inspectCliOwnedFiles, inspectGithubMcpSourcePlan, locateCargoBin, npmCliProviderId, parseNpmLocator, persistSourceCliLaunch, planIsolatedCliRuntime, pnpmBlockedBuildKeys, prepareFixedCli, prepareNpmCli, prepareNpmMcp, preparePypiCli, preparePypiMcp, pypiCliProviderId, removeCliOwnedFiles, resolveFixedUrlCli, resolveGithubNpmEntrypoint, resolveGithubReleaseCli, resolveNpm, resolvePypi, smokeSourceCli, sourceCliPackageRollbackPending, sourceCliPackageRolledBack, sourceNpmWorkdir, sourcePythonLaunch, writePnpmAllowBuilds } from './cli.js'
import { assertRegularSkillGitExport, collectSkillFiles, findSkill, materializeGithubSkill, materializeGitTreeOverHttp, prepareSkillManifest, skillDirectoryName, sourceTreeHasInstallManifest } from './skill.js'
import { materializeSkillArchive, reviewedSkillArchive } from './skill-archives.js'
import { reviewedCliMcpAlternative } from './reviewed-mcp-alternatives.js'
import { repoPath } from '../../shared/paths.js'

function catalogLockPath(file: string, catalogDirectory?: string): string {
  const root = catalogDirectory === undefined || resolve(catalogDirectory) === defaultCatalogDirectory()
    ? repoPath('installPinnedDepsDir')
    : resolve(catalogDirectory, '..', 'locks')
  const path = resolve(root, file)
  if (!path.startsWith(`${root}${sep}`)) throw new Error('reviewed npm lock path escapes pinned_deps')
  return path
}

/** Suggest Formal tools from the same pinned launcher or an explicitly reviewed alternative. */
async function alternateMcpEntries(plan: InstallPlan, options: InstallOptions, cli: CatalogEntry | undefined): Promise<string[]> {
  const d = plan.details
  if (plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed
    || options.entryTrust === 'candidate' || cli === undefined || (d.args?.length ?? 0) > 0
    || resolve(options.catalogDirectory ?? defaultCatalogDirectory()) !== defaultCatalogDirectory()) return []
  const reviewed = reviewedCliMcpAlternative(plan, cli, runtimePlatform())
  if (reviewed === undefined && d.cliProtocol !== 'stdio-mcp') return []
  const git = ['github-npm', 'github-pypi'].includes(d.providerKind ?? '') && /^[a-f0-9]{40}$/.test(plan.revision ?? '')
    ? parseGithubLocator(plan.resolvedSource) : undefined
  if (reviewed === undefined && git === undefined && (!d.integrity || !['npm', 'pypi-cli'].includes(d.providerKind ?? ''))) return []
  const matching = (await loadCatalog()).filter(entry => {
    if (entry.type !== 'mcp' || JSON.stringify(entry.install.args ?? []) !== JSON.stringify(reviewed?.arguments ?? [])
      || entry.source.repository.toLowerCase() !== cli.source.repository.toLowerCase()
      || entry.source.revision !== (reviewed?.distributionRevision ?? cli.source.revision)) return false
    if (reviewed !== undefined) return reviewed.distribution(entry)
    const install = entry.install
    if (git !== undefined) {
      const mcp = parseGithubLocator(install.specifier)
      return git.bin !== undefined && git.ref === cli.source.revision && mcp !== undefined
        && mcp.skill === undefined && mcp.ref === git.ref && mcp.bin === git.bin
        && mcp.owner.toLowerCase() === git.owner.toLowerCase() && mcp.repo.toLowerCase() === git.repo.toLowerCase()
        && (mcp.subpath ?? '.') === (git.subpath ?? '.')
    }
    if (d.providerKind === 'npm') return install.specifier === plan.resolvedSource && install.integrity === d.integrity
      && !!install.lockFile && !!install.lockSha256
    const pypi = parsePypiLocator(install.specifier)
    return pypi?.packageName === d.packageName && pypi?.requestedVersion === d.version && pypi?.entrypoint === d.entrypoint
      && !pypi?.args.length && (install.integrity === d.integrity || Object.values(install.integrities ?? {}).includes(d.integrity!))
  })
  if (matching.length === 0) return []
  const distributions = new Map(matching.map(entry => [entry.id, entry]))
  return (await loadEntryIndex()).entries.filter(entry => {
    const target = entry.install
    const distribution = target && distributions.get(target.source)
    return entry.type === 'mcp' && entry.trust === 'formal' && !!distribution
      && (/^[A-Za-z0-9_-]{1,80}$/.test(entry.sourceName ?? '') || isOmicverseRegistryDistribution(distribution) && isOmicverseRegistryEntry(entry))
      && (entry.source.revision === cli.source.revision || entry.source.revision === reviewed?.distributionRevision)
      && distribution.source.repository.toLowerCase() === entry.source.repository.toLowerCase()
      && (reviewed === undefined || reviewed.tool(entry))
      && !target.requiresAllowUnreviewed && ['ready', 'configure'].includes(target.installability)
  }).map(entry => entry.id).sort()
}

/** Resolve an immutable, reviewable installation plan without changing local state. */
export async function planInstall(input: string, options: InstallOptions = {}): Promise<InstallPlan> {
  if (input.startsWith('dsh-native:')) throw new Error('DSH 原生 Entry 复用运行时实例，请通过 metaharness generate/edit 选择，再 assemble；无需单独安装')
  if (input.startsWith('user-cli:')) return planGeneratedPython(input, options)
  if (input.startsWith('user-skill:')) return planGeneratedSkill(input, options)
  if (input.startsWith('user-plugin:')) return planGeneratedPlugin(input, options)
  if (input.startsWith('user-mcp:')) return planGeneratedMcp(input, options)
  const binding = options.mcpEnvironmentBinding
  if (binding !== undefined) {
    if (binding.type !== 'mcp' || binding.source !== input.trim() || options.type !== undefined && options.type !== 'mcp') {
      throw new Error('MCP environment binding does not match the requested source and type')
    }
    const processVariables = /^(?:PYTHON|PIP(?:_|$)|UV_|NODE_|NPM_CONFIG_|GIT_|LD_|DYLD_|DSH_|CONDA_|VIRTUAL_ENV(?:_|$)|SSL_CERT_|REQUESTS_CA_BUNDLE$|CURL_CA_BUNDLE$|BASH_|SHELLOPTS$|ENV$|COMSPEC$|PATHEXT$|SYSTEMROOT$|SYSTEMDRIVE$|USERPROFILE$|HOMEDRIVE$|HOMEPATH$|LOCALAPPDATA$|PROGRAMDATA$|PSMODULEPATH$)/
    if (!Array.isArray(binding.envRefs) || binding.envRefs.some(name => typeof name !== 'string' || !isLocalMcpEnvReference(name) || !isUsableEnvName(name) || name !== 'NODE_ENV' && processVariables.test(name))) {
      throw new Error('MCP environment binding contains an invalid or process-control variable name')
    }
    if (binding.envRefs.includes('NODE_ENV')) validateMcpEnvironmentValue('NODE_ENV', process.env.NODE_ENV)
  }
  const entryTool = options.mcpExpectedTool ?? (options.mcpToolSelection === undefined ? options.catalogMcpTool : undefined)
  if (entryTool !== undefined && (typeof entryTool !== 'string' || entryTool.length === 0 || entryTool.length > 512
    || entryTool !== entryTool.trim() || /[\x00-\x1f\x7f]/.test(entryTool) || options.mcpToolSelection !== undefined)) {
    throw new Error('Invalid expected MCP Entry Tool')
  }
  const requestedSource = input.trim()
  if (requestedSource === '') throw new Error('install source must not be empty')
  const fetcher = options.fetch ?? defaultFetch()
  const inferred = await inferType(requestedSource, options, await loadCatalog(options.catalogDirectory), fetcher)
  const plan = await resolveInstallPlan(requestedSource, options, inferred, fetcher)
  if (inferred.catalog?.id === OMICVERSE_REGISTRY.target
    && (!isOmicverseRegistryPlan(plan) || entryTool !== undefined && !isOmicverseRegistryTool(entryTool))) {
    throw new Error('OmicVerse registry queries require the reviewed wheel and one of its three directory tools')
  }
  if (inferred.catalog?.id === FHIR_DSL.target
    && (!isFhirDslPlan(plan) || entryTool !== undefined && !isFhirDslTool(entryTool))) {
    throw new Error('FHIR DSL requires the reviewed release and a declared FHIR DSL tool')
  }
  if (inferred.catalog?.id === TOOLUNIVERSE_PATHWAY_COMMONS.target
    && (!isPathwayCommonsPlan(plan) || entryTool !== undefined && !isPathwayCommonsTool(entryTool))) {
    throw new Error('Pathway Commons requires the reviewed ToolUniverse release and a declared Pathway Commons tool')
  }
  const localData = toolUniverseDataRoute(inferred.catalog?.id)
  if (localData !== undefined) {
    if (reviewedToolUniverseDataPlan(plan) !== localData || entryTool !== undefined && !localData.tools.includes(entryTool)) {
      throw new Error('The local ToolUniverse service requires its reviewed release and selected tool')
    }
    if (binding?.envRefs.some(name => !localData.envRefs.includes(name))) {
      throw new Error('The local ToolUniverse service accepts its declared environment references')
    }
    for (const [name, description] of Object.entries(localData.directories)) {
      plan.actions.push('Set ' + name + ' to the absolute directory ' + description)
    }
    if (localData.id === toolUniverseChrombpnet.id) {
      plan.actions.push('Set CHROMBPNET_MODEL_PATH to an absolute path to a local Keras v3 .keras model for startup')
    }
    if (localData.id === 'boltz') {
      plan.actions.push('Prepare the pinned Boltz2 CPU engine in a separate CPython 3.12 (or 3.11 on Windows x64) environment')
    }
    if (localData.id === 'macs3') {
      plan.actions.push('Build the reviewed MACS3 and cykhash wheels using CPython 3.13 and a C/C++ compiler on Linux x86-64')
    }
    if (localData.id === 'ldsc') plan.actions.push('Download and verify the reviewed CBIIT LDSC engine')
    if (localData.id === 'milo') plan.actions.push('Install the pinned pertpy, PyDESeq2 and Scanpy wheels and build the reviewed blitzgsea wheel')
    if (toolUniverseCpuWheels(localData.id).length > 0) {
      plan.actions.push('Download the pinned CPU-only PyTorch wheel for Linux x86-64 (glibc 2.28+) or Windows x64 and CPython 3.13')
    }
    if (localData.id === 'scanvi' || localData.id === 'cell2location') {
      plan.actions.push('Build the reviewed docrep wheel from pinned source in an isolated Python environment')
    }
    if (localData.id === 'cell2location') plan.actions.push('Build the reviewed cell2location wheel with its headless OpenCV dependency')
    if (isToolUniverseRService(localData.id)) plan.actions.push('Prepare the pinned R 4.3.3 runtime and Bioconductor packages in the provider on Linux x86-64 with glibc 2.39 or later')
    if (localData.id === 'monocle3') plan.actions.push('Build the pinned Monocle3 source packages using make, gcc, g++ and gfortran')
    if (localData.id === toolUniverseExpert.id) {
      plan.actions.push('Set TOOLUNIVERSE_EXPERT_PORT to an unused local TCP port. While a consultation is pending, open http://127.0.0.1:<port> to review and reply.')
    }
  }
  const longevityQuery = longevityMetadataTarget(inferred.catalog?.id)
  if (longevityQuery !== undefined
    && (reviewedLongevityMetadataPlan(plan) !== longevityQuery || entryTool !== undefined && entryTool !== longevityQuery.tool)) {
    throw new Error(`The ${longevityQuery.packageName} metadata route requires the reviewed wheel and ${longevityQuery.tool}`)
  }
  if (entryTool !== undefined) {
    if (plan.type !== 'mcp') throw new Error('An expected MCP Entry Tool requires an MCP installation')
    const serverName = plan.details.serverName
    const providerPath = plan.details.providerPath
    const alias = reviewedMcpAlias(inferred.catalog, entryTool)
    plan.details.expectedTool = alias ?? entryTool
    if (plan.details.dshPluginEntry !== undefined && plan.details.dshPluginTools?.includes(plan.details.expectedTool) === false) {
      const { dshPluginEntry, ...details } = plan.details
      return { ...plan, actions: [], details: { ...details,
        unsupportedReason: `The pinned DSH Plugin ${dshPluginEntry} does not register ${plan.details.expectedTool}.` } }
    }
    if (plan.details.dshPluginEntry === searchBoostSource.entry && plan.revision === searchBoostSource.revision
      && plan.details.expectedTool === searchBoostSource.diagnostic.tool) {
      const hint = searchBoostSource.diagnostic.configuration
      plan.details.dshPluginActivation = hint
      plan.details.unsupportedReason = [plan.details.unsupportedReason, hint.en].filter(Boolean).join(' ')
      plan.actions.push(hint.en)
    }
    if (alias !== undefined && plan.verification === 'catalog-reviewed' && !plan.requiresAllowUnreviewed) {
      plan.details.catalogMcpToolAlias = { sourceName: entryTool, protocolName: alias }
    }
    if (isRepairedMedicalMcpsSource(plan.details) && (plan.details.expectedTool === medicalPathwayCommonsGraphTool
      || medicalGwasToolDescription(plan.details.repository ?? '', plan.revision ?? '', plan.details.expectedTool) !== undefined)) {
      // NCI credentials are optional for these public tools on the shared server.
      plan.details.requiredEnvRefs = []
    }
    const paperSearch = PAPER_SEARCH_SOURCE
    if (plan.details.providerKind === 'pypi' && plan.details.packageName === paperSearch.packageName
      && plan.details.version === paperSearch.version && plan.details.integrity === paperSearch.integrity) {
      const reason = reviewedInactiveMcpTool(paperSearch.repository, paperSearch.revision, plan.details.expectedTool)
      if (reason !== undefined) return { ...plan, installability: 'unsupported', actions: [], details: { ...plan.details, unsupportedReason: reason } }
    }
    const keggTool = reviewedTogoKeggMcpTool(plan.details.expectedTool)
    if (keggTool !== undefined && providerPath !== undefined && plan.details.repository?.toLowerCase() === `https://github.com/${TOGO_MCP_SOURCE.repository}`
      && plan.revision === TOGO_MCP_SOURCE.revision && plan.details.packageName === TOGO_MCP_SOURCE.packageName
      && plan.details.version === TOGO_MCP_SOURCE.version && plan.details.transport === 'stdio'
      && plan.details.entrypoint === 'togo-mcp-local') {
      plan.details.expectedTool = keggTool
      plan.details.serverName = options.serverName ?? 'togo-mcp-kegg'
      plan.details.providerPath = `${providerPath}-kegg`
      plan.details.mcpToolOptInEnv = TOGO_KEGG_OPT_IN
      plan.actions.push(`Enable ${TOGO_KEGG_OPT_IN}=1 for local stdio if you meet KEGG academic-use terms`)
    }
    const fulltext = PANCREPAL_PUBMED_FULLTEXT
    if (providerPath !== undefined && isReviewedPancrePalFulltextTool(inferred.catalog?.source.repository, inferred.catalog?.source.revision, plan.details.expectedTool)
      && isReviewedPancrePalFulltextLaunch({ ...plan.details, serverName: fulltext.serverName })) {
      plan.details.serverName = fulltext.serverName
      plan.details.previousProviderPath = `${providerPath}-fulltext`
      plan.details.providerPath = providerPath + fulltext.providerSuffix
      plan.details.runtimeDirectory = join(dshHome(options), 'dsh-med', 'runtime', 'mcp', plan.details.serverName)
      plan.details.mcpToolOptInEnv = fulltext.env
      plan.details.requiredEnvRefs ??= []
    }
    const snomed = MEDICAL_TERMINOLOGIES_SNOMED
    if (providerPath !== undefined && isMedicalTerminologiesSnomedTool(plan.details.expectedTool)
      && plan.details.providerKind === 'npm' && plan.details.transport === 'stdio' && isMedicalTerminologiesSnomedArtifact(plan.details)) {
      plan.details.serverName = 'medical-terminologies-snomed'
      plan.details.providerPath = `${providerPath}-snomed`
      plan.details.mcpToolOptInEnv = snomed.env
      plan.details.envRefs = [...(plan.details.envRefs ?? []), snomed.urlEnv, 'SNOMED_LANGUAGE']
      plan.details.requiredEnvRefs = [...(plan.details.requiredEnvRefs ?? []), snomed.urlEnv]
      plan.actions.push(`Set ${snomed.env}=true and ${snomed.urlEnv} to your licensed Snowstorm service`)
    }
    if (plan.details.providerKind === 'npm' && isReviewedFirecrawlMcp(plan.details)
      && firecrawlToolNeedsEndpoint(plan.details.expectedTool)) {
      plan.details.requiredEnvRefs = [...new Set([...(plan.details.requiredEnvRefs ?? []), FIRECRAWL_MCP.urlEnv])]
      plan.actions.push(`Set ${FIRECRAWL_MCP.urlEnv} to a Firecrawl API endpoint that implements the selected tool`)
    }
    if (inferred.catalog?.id === SCHOLARLY_MCP.target && plan.details.sourceBuildPolicy === SCHOLARLY_MCP.buildPolicy
      && plan.details.expectedTool === 'web_research') {
      plan.details.requiredEnvRefs = ['FIRECRAWL_API_KEY']
      plan.actions.push('Set FIRECRAWL_API_KEY to use web_research')
    }
    const optIn = plan.details.mcpToolOptInEnv
    if (optIn !== undefined) {
      plan.details.envRefs = [...new Set([...(plan.details.envRefs ?? []), optIn])]
      if (optIn !== fulltext.env || !isReviewedPancrePalFulltextLaunch(plan.details)) {
        plan.details.requiredEnvRefs = [...new Set([...(plan.details.requiredEnvRefs ?? []), optIn])]
      }
      if (serverName !== undefined && serverName !== plan.details.serverName) {
        plan.actions = plan.actions.map(action => action.replace(`'${serverName}'`, `'${plan.details.serverName}'`))
      }
    }
  }
  if (inferred.catalog?.id === PAPER_SEARCH_ACM_TARGET) bindReviewedPaperSearchRuntime(plan, dshHome(options))
  // 数据：已审原CLI的必需联系字段；算法：保留名称引用及缺项诊断，协议检查仅继承显式运行配置。
  if (plan.type === 'cli') {
    plan.details.cliProtocol = cliProtocol(plan)
    if (options.dryRun) {
      const alternatives = await alternateMcpEntries(plan, options, inferred.catalog)
      if (alternatives.length > 0) plan.details.mcpEntryAlternatives = alternatives
    }
    if (plan.details.cliProtocol === 'stdio-mcp' && plan.resolvedSource === 'npm:healthcare-mcp@2.1.1?bin=healthcare-mcp') {
      plan.details.unsupportedReason = 'The published package is missing its dicom-parser runtime dependency.'
    }
    await planIsolatedCliRuntime(plan, options)
    if (plan.details.providerKind === 'github-cargo') {
      const cargo = await sourceCargoExecutable()
      plan.details.runtimeRequirements = ['cargo']
      plan.details.runtimeExecutablePresent = cargo !== undefined
      if (cargo === undefined) {
        plan.installability = 'configure'
        plan.warnings.push('This CLI requires Cargo (Rust toolchain). Install Rust/Cargo and repeat preparation.')
      }
    }
    const refs = reviewedPubmedCliEnvironment(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.entrypoint ?? plan.details.bin ?? '')
    if (refs.length > 0) plan.details = { ...plan.details,
      envRefs: [...new Set([...(plan.details.envRefs ?? []), ...refs])],
      requiredEnvRefs: [...new Set([...(plan.details.requiredEnvRefs ?? []), ...refs])] }
  }
  if (isReviewedPubmedMcpPublicLaunch(plan.details)) {
    const { emailEnv, optionalKeyEnv } = PUBMED_MCP_PUBLIC
    plan.details.envRefs = [...new Set([...(plan.details.envRefs ?? []), emailEnv, optionalKeyEnv])]
    plan.details.requiredEnvRefs = [...new Set([...(plan.details.requiredEnvRefs ?? []), emailEnv])]
  }
  if (plan.type === 'cli' && inferred.catalog !== undefined && isAactLocalDistribution(inferred.catalog)
    && plan.details.sourceBuildPolicy === AACT_LOCAL.policy) {
    plan.details.envRefs = [AACT_LOCAL.socketEnv, AACT_LOCAL.roleEnv]
    plan.details.requiredEnvRefs = [AACT_LOCAL.socketEnv]
  }
  if (plan.details.providerKind === 'npm' && reviewedFhirHydrantArtifact(plan.details)) {
    const prepareMcp = plan.type === 'mcp' && options.verificationMode === 'installation'
    const configuration = fhirHydrantConfiguration(process.env, plan.details.expectedTool, prepareMcp)
    plan.details.envRefs = [...new Set([...(plan.details.envRefs ?? []), ...configuration.envRefs])]
    const additionalRequirements = (plan.details.requiredEnvRefs ?? []).filter(name => name !== 'FHIR_SERVER_URL')
    plan.details.requiredEnvRefs = [...new Set([...additionalRequirements, ...configuration.requiredEnvRefs])]
    plan.actions.push('Set FHIR_SERVER_URL or FHIR_BASE_URL. For an unauthenticated service, set FHIR_AUTH=none.')
  }
  // 数据：已审两个科学服务的Entry选择；算法：显式转发原连接文件名称，缺配置不借共享Provider的信任跳过。
  if (plan.type === 'mcp' && options.mcpToolSelection !== undefined
    && reviewedTuConnectedTool({ ...plan.details, revision: plan.revision }, options.mcpToolSelection.name) !== undefined) {
    const name = TU_CONNECTED_SOURCE.environment
    plan.details = { ...plan.details, envRefs: [...new Set([...(plan.details.envRefs ?? []), name])].sort(),
      requiredEnvRefs: [...new Set([...(plan.details.requiredEnvRefs ?? []), name])].sort() }
    if (!process.env[name]?.trim() && options.verificationMode !== 'installation') {
      plan.installability = 'configure'
      plan.actions = [`configure ${name} with original tu connect records and running scientific HTTP services`]
    }
  }
  if (plan.type === 'mcp' && plan.details.providerKind === 'github-pypi'
    && plan.details.repository?.toLowerCase() === 'https://github.com/genomoncology/biomcp'
    && plan.details.packageName === 'biomcp-cli') {
    const cargo = await sourceCargoExecutable()
    if (cargo === undefined) {
      plan.details.runtimeRequirements = ['cargo']
      plan.details.runtimeExecutablePresent = false
      plan.installability = 'configure'
      plan.warnings.push('Building biomcp-cli from pinned Rust/Maturin source requires Cargo (Rust toolchain). Install Rust/Cargo and repeat preparation.')
    }
  }
  if (process.platform === 'win32' && plan.type === 'mcp' && plan.details.providerKind === 'github-pypi'
    && plan.details.repository?.toLowerCase() === 'https://github.com/lynnlangit/precision-medicine-mcp'
    && plan.details.packageName === 'mcp-patient-report') {
    const gtkDir = await sourceWeasyPrintDllDirectory()
    plan.details.runtimeRequirements = ['gtk3-pango']
    plan.details.runtimeExecutablePresent = gtkDir !== undefined
    if (gtkDir === undefined) {
      plan.installability = 'configure'
      plan.warnings.push('mcp-patient-report requires WeasyPrint native GTK3/Pango DLLs (libgobject-2.0-0.dll) on Windows. Install GTK3 Runtime or MSYS2 Pango and repeat preparation.')
    }
  }
  if (binding === undefined) return plan
  if (plan.type !== 'mcp' || plan.details.providerKind === 'remote') throw new Error('MCP environment binding requires a local MCP provider')
  if (isFhirDslPlan(plan) && binding.envRefs.some(name => !FHIR_DSL.envRefs.some(declared => declared === name))) {
    throw new Error('FHIR DSL accepts only its declared service environment references')
  }
  if (binding.envRefs.includes(OATH_MCP.modeEnv) && Object.hasOwn(oathCompactEnvironment(plan.details), OATH_MCP.modeEnv)) {
    throw new Error('The selected OathMCP Entry uses compact mode. Install the distribution directly to supply OATH_MCP_MODE.')
  }
  if (binding.envRefs.some(name => name === 'DB_TYPE' || name.startsWith('ANALYSIS_')) && isReviewedBiomcpSqliteLaunch(plan.details)) {
    throw new Error('The selected BioMCP Entry uses SQLite. Supply DB_SQLITE_PATH for its local database.')
  }
  const analysisMode = reviewedBiomcpAnalysisLaunch(plan.details)
  if (analysisMode !== undefined && binding.envRefs.some(name => Object.hasOwn(analysisMode.environment, name))) {
    throw new Error(`The selected BioMCP Entry uses the fixed ${analysisMode.serverName} runtime settings.`)
  }
  return { ...plan, details: { ...plan.details, envRefs: [...new Set([...(plan.details.envRefs ?? []), ...binding.envRefs])].sort() } }
}

async function resolveInstallPlan(requestedSource: string, options: InstallOptions, inferred: Awaited<ReturnType<typeof inferType>>, fetcher: typeof fetch): Promise<InstallPlan> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const home = dshHome(options)
  const type = inferred.type
  validateTypeOptions(type, options)
  const catalog = inferred.catalog
  const taiwanHealthMcp = catalog !== undefined && isTaiwanHealthMcpDistribution(catalog)
  const fhirDsl = isFhirDslDistribution(catalog)
  const localToolUniverseData = reviewedToolUniverseDataDistribution(catalog)
  const platformProblem = appleHealthClickHousePlatformProblem(process.platform)
  if (type === 'mcp' && platformProblem !== undefined) {
    const pinned = catalog === undefined ? parseGithubLocator(requestedSource) : undefined
    const fixedClickHouse = catalog !== undefined ? isAppleHealthClickHouseDistribution(catalog)
      : pinned !== undefined && pinned.subpath === undefined && pinned.skill === undefined
        && `${pinned.owner}/${pinned.repo}`.toLowerCase() === APPLE_HEALTH_MCP_SOURCE.repository && pinned.ref === APPLE_HEALTH_CLICKHOUSE.revision
    if (fixedClickHouse) return {
      type, requestedSource, resolvedSource: catalog?.install.specifier ?? requestedSource, revision: APPLE_HEALTH_CLICKHOUSE.revision,
      verification: catalog === undefined ? 'provider-metadata' : 'catalog-reviewed', requiresAllowUnreviewed: catalog === undefined,
      installability: 'unsupported', actions: [], warnings: [],
      details: { repository: `https://github.com/${APPLE_HEALTH_MCP_SOURCE.repository}`, revision: APPLE_HEALTH_CLICKHOUSE.revision, unsupportedReason: platformProblem },
    }
  }
  if (type === 'mcp' && catalog !== undefined) {
    if (isDeepResearchMcpSelection(catalog, options.mcpExpectedTool ?? options.catalogMcpTool)) {
      if (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined) throw new Error('Deep Research catalog connection does not accept launcher or header overrides')
      const source = DEEP_RESEARCH_MCP
      const url = deepResearchLoopbackUrl(process.env[source.endpointEnv])
      return {
        type, requestedSource, resolvedSource: source.source, revision: source.revision,
        destination: join(home, 'cordis.patch.yml'), verification: 'catalog-reviewed', requiresAllowUnreviewed: false,
        actions: ['select the loopback /api/mcp endpoint of a separately deployed Deep Research service', 'register its Streamable HTTP connection in DSH'],
        warnings: [`Set ${source.endpointEnv} to your running Deep Research /api/mcp endpoint at 127.0.0.1 or [::1]. Configure the model and search service in Deep Research.`],
        details: {
          providerKind: 'remote', transport: 'streamable-http', sourceEntrypointKind: source.connection,
          serverName: source.serverName, repository: source.repository, revision: source.revision,
          packageName: source.packageName, version: source.version, envRefs: [source.endpointEnv], requiredEnvRefs: [source.endpointEnv],
          ...(url === undefined ? {} : { url }),
        },
      }
    }
    const reason = reviewedInactiveMcpTool(catalog.source.repository, catalog.source.revision, (options.mcpExpectedTool ?? options.catalogMcpTool))
    if (reason !== undefined) return {
      type, requestedSource, resolvedSource: catalog.install.specifier, revision: catalog.source.revision,
      verification: 'catalog-reviewed', requiresAllowUnreviewed: false, installability: 'unsupported', actions: [], warnings: [],
      details: { repository: catalog.source.repository, revision: catalog.source.revision, unsupportedReason: reason },
    }
  }
  const requiredEnvRefs = inferred.catalog?.install.requiredEnvRefs ?? []
  const missingEnvRefs = requiredEnvRefs.filter(name => !process.env[name]?.trim())
  const everyCureMcp = catalog !== undefined && isEveryCureMcpDistribution(catalog)
  const localFileInstallation = options.verificationMode === 'installation' && type === 'mcp'
    && /^(?:github|npm|pypi):/.test(inferred.catalog?.install.specifier ?? requestedSource)
  if (type === 'mcp' && missingEnvRefs.length > 0 && !localFileInstallation && !everyCureMcp && !taiwanHealthMcp
    && !fhirDsl && localToolUniverseData === undefined && !reviewedFhirHydrantSpecifier(catalog?.install)) {
    return {
      type, requestedSource, resolvedSource: inferred.catalog!.install.specifier,
      revision: inferred.catalog!.source.revision, verification: 'catalog-reviewed',
      requiresAllowUnreviewed: false, installability: 'configure',
      actions: [`configure required environment variables: ${missingEnvRefs.join(', ')}`],
      warnings: ['Required configuration is missing; artifact resolution and installation have not run.'],
      details: { envRefs: inferred.catalog!.install.envRefs ?? [], requiredEnvRefs },
    }
  }

  if (type === 'dsh-plugin') {
    const profile = safeProfile(options.profile ?? inferred.catalog?.install.profile)
    const locator = parseGithubLocator(inferred.catalog?.install.specifier ?? requestedSource)
    if (locator === undefined) throw new Error('DSH Plugin installation requires a GitHub source')
    const github = inferred.github ?? await resolveGithub(locator, fetcher)
    const inspection = await inspectPlugin(fetcher, github)
    const pathQuery = github.subpath === undefined || github.subpath === '.' ? '' : `?path=${encodeURIComponent(github.subpath)}`
    const resolvedSource = `github:${github.owner}/${github.repo}${pathQuery}#${github.revision}`
    if (inferred.catalog !== undefined && resolvedSource !== inferred.catalog.install.specifier && inferred.catalog.install.specifier !== `github:${github.owner}/${github.repo}#${github.revision}`) {
      throw new Error('catalog source no longer resolves to its reviewed revision')
    }
    return {
      type,
      requestedSource,
      resolvedSource,
      revision: github.revision,
      profile,
      verification: inferred.catalog === undefined ? 'automatic-inspection' : 'catalog-reviewed',
      requiresAllowUnreviewed: inferred.catalog === undefined,
      actions: [`dsh plugin --profile ${profile} add --ignore-scripts ${resolvedSource}`, `dsh --profile ${profile} --dump-config`],
      warnings: inferred.catalog === undefined ? ['Repository passed structural checks but has not been source-reviewed by this catalog.'] : ['The source commit is reviewed, but the DSH Profile dependency graph is resolved by pnpm at installation time and is not catalog-pinned.'],
      details: {
        packageName: inspection.packageName,
        ...(inspection.version === undefined ? {} : { declaredVersion: inspection.version }),
        ...(inspection.peerDependencies === undefined ? {} : { peerDependencies: inspection.peerDependencies }),
        patch: inspection.patch,
        repository: github.repositoryUrl,
        revision: github.revision,
        ...(github.subpath === undefined || github.subpath === '.' ? {} : { subpath: github.subpath, sourcePaths: [github.subpath] }),
      },
    }
  }

  if (type === 'skill') {
    const effectiveSource = inferred.catalog?.install.specifier ?? requestedSource
    const locator = parseGithubLocator(effectiveSource)
    if (locator === undefined) throw new Error('Skill installation requires a GitHub repository or tree URL')
    const github = inferred.github ?? await resolveGithub(locator, fetcher)
    const catalogSkill = locator.skill ?? (locator.subpath === undefined ? undefined : locator.subpath === '.' ? github.repo : basename(locator.subpath))
    const skillOverridden = inferred.catalog !== undefined && options.skill !== undefined && options.skill !== catalogSkill
    if (skillOverridden && !options.allowCatalogOverride) throw new Error('--skill cannot override the reviewed catalog selection')
    const selected = options.skill ?? github.skill ?? (github.subpath === undefined ? undefined : github.subpath === '.' ? github.repo : basename(github.subpath))
    const name = skillDirectoryName(selected ?? github.repo)
    const destination = join(home, 'skills', name)
    const archive = skillOverridden ? undefined : reviewedSkillArchive(github.repositoryUrl, github.revision, github.subpath)
    const unavailableUpstream = archive === undefined ? lookupUnavailableUpstream(github.owner, github.repo, github.revision) : undefined
    const deadUpstream = unavailableUpstream !== undefined
    return {
      type,
      requestedSource,
      resolvedSource: `github:${github.owner}/${github.repo}#${github.revision}`,
      revision: github.revision,
      destination,
      ...(deadUpstream ? { installability: 'unsupported' as const } : {}),
      verification: inferred.catalog === undefined || skillOverridden ? 'automatic-inspection' : 'catalog-reviewed',
      requiresAllowUnreviewed: inferred.catalog === undefined,
      actions: deadUpstream ? [] : [archive === undefined ? `fetch exact Git commit ${github.revision}` : `verify and read the packaged Skill archive ${archive.file}`, `audit and copy one Skill into ${destination}`],
      warnings: deadUpstream
        ? [unavailableUpstream.reason]
        : inferred.catalog === undefined
          ? ['Skill files are copied but never executed during installation; their instructions and scripts remain unreviewed.']
          : [
              ...(skillOverridden ? ['Using user-supplied --skill override over the reviewed catalog selection.'] : []),
              'Catalog review does not establish medical or clinical validity.',
            ],
      details: {
        repository: github.repositoryUrl,
        revision: github.revision,
        ...(deadUpstream ? { unsupportedReason: unavailableUpstream.reason } : {}),
        ...(archive === undefined ? {} : { skillSourceArchive: archive.file, sourceIntegrity: `sha256:${archive.sha256}` }),
        ...(github.subpath === undefined ? {} : { subpath: github.subpath }),
        ...(selected === undefined ? {} : { skill: selected }),
        ...(inferred.catalog !== undefined && (inferred.catalog.verification.status !== 'listed' || inferred.catalog.install.normalizeSkillManifest === true) ? {
          skillManifestName: inferred.catalog.name,
          skillManifestDescription: inferred.catalog.description.en,
        } : {}),
        ...(inferred.catalog?.install.normalizeSkillManifest === true ? { normalizeSkillManifest: true } : {}),
      },
    }
  }

  if (type === 'mcp') {
    const effectiveSource = inferred.catalog?.install.specifier ?? requestedSource
    const destination = join(home, 'cordis.patch.yml')
    const reviewedGithub = inferred.catalog === undefined ? undefined : parseGithubLocator(effectiveSource)
    const applyUserServerName = (fallback: string): { serverName: string; overridden: boolean } => {
      if (options.serverName === undefined || options.serverName === fallback) return { serverName: fallback, overridden: false }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.serverName)) throw new Error('--server-name contains unsupported characters')
      return { serverName: options.serverName, overridden: true }
    }
    if (taiwanHealthMcp) {
      if (!options.allowCatalogOverride && (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined)) throw new Error('reviewed GitHub MCP install options cannot override the catalog plan')
      if (options.headerBindings !== undefined) throw new Error('--header-env and --header-prefix are only valid for remote MCP installs')
      const pin = TAIWAN_HEALTH_MCP
      const plan = githubSourcePackagePlan(type, requestedSource, { repository: pin.repository, revision: pin.revision,
        packageName: pin.packageName, version: pin.version, directory: pin.directory, bin: options.bin ?? pin.bin,
        sourceManifest: pin.manifest, sourceEvidence: { ...pin.sourceEvidence } }, 'npm', home, catalog)
      const sn = applyUserServerName(plan.details.serverName ?? pin.bin)
      if (sn.overridden || (options.bin !== undefined && options.bin !== pin.bin)) {
        return { ...plan, verification: 'automatic-inspection', warnings: [...plan.warnings, 'Using user-supplied install override over the reviewed catalog defaults.'], details: { ...plan.details, serverName: sn.serverName } }
      }
      return plan
    }
    if (catalog !== undefined && isAppleHealthClickHouseDistribution(catalog)) {
      if (!options.allowCatalogOverride && (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined)) throw new Error('reviewed GitHub MCP install options cannot override the catalog plan')
      if (options.headerBindings !== undefined) throw new Error('--header-env and --header-prefix are only valid for remote MCP installs')
      const plan = githubSourcePackagePlan(type, requestedSource, {
        repository: catalog.source.repository, revision: APPLE_HEALTH_CLICKHOUSE.revision,
        packageName: APPLE_HEALTH_MCP_SOURCE.packageName, version: APPLE_HEALTH_MCP_SOURCE.version,
        bin: options.bin ?? 'start', pythonRequirements: ['fastmcp>=2.10'], sourceManifest: 'pyproject.toml',
        sourceEvidence: { 'pyproject.toml': APPLE_HEALTH_CLICKHOUSE.manifestSha256 },
      }, 'python', home, catalog)
      const sn = applyUserServerName(plan.details.serverName ?? 'apple-health')
      if (sn.overridden || (options.bin !== undefined && options.bin !== 'start')) {
        return { ...plan, verification: 'automatic-inspection', warnings: [...plan.warnings, 'Using user-supplied install override over the reviewed catalog defaults.'], details: { ...plan.details, serverName: sn.serverName } }
      }
      return plan
    }
    if (catalog !== undefined && isOpenMedMcpDistribution(catalog)) {
      if (!options.allowCatalogOverride && (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined)) throw new Error('reviewed GitHub MCP install options cannot override the catalog plan')
      if (options.headerBindings !== undefined) throw new Error('--header-env and --header-prefix are only valid for remote MCP installs')
      const pin = OPENMED_MCP
      const plan = githubSourcePackagePlan(type, requestedSource, {
        repository: pin.repository, revision: pin.revision, packageName: pin.packageName, version: pin.version,
        bin: options.bin ?? pin.entrypoint, pythonRequirements: [...pin.requirements], sourceManifest: 'pyproject.toml', sourceEvidence: { ...pin.files },
      }, 'python', home, catalog)
      const sn = applyUserServerName(plan.details.serverName ?? pin.entrypoint)
      if (sn.overridden || (options.bin !== undefined && options.bin !== pin.entrypoint)) {
        return { ...plan, verification: 'automatic-inspection', warnings: [...plan.warnings, 'Using user-supplied install override over the reviewed catalog defaults.'], details: { ...plan.details, serverName: sn.serverName } }
      }
      return plan
    }
    if (catalog !== undefined && everyCureMcp) {
      if (!options.allowCatalogOverride && (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined)) throw new Error('reviewed GitHub MCP install options cannot override the catalog plan')
      if (options.headerBindings !== undefined) throw new Error('--header-env and --header-prefix are only valid for remote MCP installs')
      const pin = MEDICAL_MCPS_NATIVE_SOURCE
      const plan = githubSourcePackagePlan(type, requestedSource, {
        repository: pin.repository, revision: pin.revision, packageName: pin.packageName, version: pin.version,
        bin: options.bin ?? EVERYCURE_MCP.entrypoint, pythonRequirements: ['neo4j==6.0.3', 'bmt==1.4.6'], sourceManifest: 'pyproject.toml',
        sourceEvidence: { 'pyproject.toml': pin.manifestSha256, ...EVERYCURE_MCP.originalFiles },
      }, 'python', home, catalog)
      const sn = applyUserServerName(plan.details.serverName ?? EVERYCURE_MCP.entrypoint)
      if (sn.overridden || (options.bin !== undefined && options.bin !== EVERYCURE_MCP.entrypoint)) {
        return { ...plan, verification: 'automatic-inspection', warnings: [...plan.warnings, 'Using user-supplied install override over the reviewed catalog defaults.'], details: { ...plan.details, serverName: sn.serverName } }
      }
      return plan
    }
    if (reviewedGithub !== undefined && inferred.catalog?.install.sourcePaths !== undefined) {
      if (!options.allowCatalogOverride && (options.bin !== undefined || options.serverName !== undefined || options.headerBindings !== undefined)) throw new Error('reviewed GitHub MCP install options cannot override the catalog plan')
      if (options.headerBindings !== undefined) throw new Error('--header-env and --header-prefix are only valid for remote MCP installs')
      if (reviewedGithub.ref !== inferred.catalog.source.revision) throw new Error('catalog GitHub MCP source no longer matches its reviewed revision')
      const sn = applyUserServerName(inferred.catalog.install.serverName!)
      const serverName = sn.serverName
      const overlay = isPdbMcpDistribution(inferred.catalog)
        ? { integrity: PDB_MCP.installedSourceIntegrity, action: 'apply the reviewed Protein Data Bank stdio and RCSB readers' }
        : isAppleHealthDuckDbDistribution(inferred.catalog)
          ? { integrity: APPLE_HEALTH_DUCKDB.installedSourceIntegrity, action: 'apply the reviewed Apple Health DuckDB query module' }
          : isOpenGenesMcpDistribution(inferred.catalog)
            ? { integrity: OPEN_GENES_MCP.installedSourceIntegrity, action: 'prepare the fixed OpenGenes database and documentation for local stdio' }
            : undefined
      const installedSourceIntegrity = overlay?.integrity
      const sourceIdentity = installedSourceIntegrity === undefined ? '' : `\0${installedSourceIntegrity}`
      const providerHash = createHash('sha256').update(`${effectiveSource}\0${inferred.catalog.install.sourceIntegrity}\0${inferred.catalog.install.pythonRequirements!.join('\0')}\0${inferred.catalog.install.pythonModule}\0${inferred.catalog.install.pythonObject}${sourceIdentity}`).digest('hex').slice(0, 16)
      const providerPath = join(home, 'dsh-med', 'providers', 'mcp', `github-${slug(serverName)}-${providerHash}`)
      return {
        type,
        requestedSource,
        resolvedSource: effectiveSource,
        revision: inferred.catalog.source.revision,
        destination,
        verification: sn.overridden ? 'automatic-inspection' : 'catalog-reviewed',
        requiresAllowUnreviewed: false,
        actions: [`fetch exact Git commit ${inferred.catalog.source.revision} with only the reviewed source paths`,
          ...(overlay === undefined ? [] : [overlay.action]),
          'install exact Python requirements into an isolated provider', 'require MCP initialize and tools/list over stdio', `add local MCP '${serverName}' to the global DSH patch`],
        warnings: [
          ...(sn.overridden ? ['Using user-supplied --server-name override over the reviewed catalog defaults.'] : []),
          'The selected source and direct Python requirements are fixed; dependency wheels are resolved and recorded during isolated installation. MCP verification does not establish medical or clinical validity.',
        ],
        details: {
          transport: 'stdio', providerKind: 'github-python', providerPath,
          repository: inferred.catalog.source.repository, sourcePaths: inferred.catalog.install.sourcePaths,
          sourceIntegrity: inferred.catalog.install.sourceIntegrity!, pythonRequirements: inferred.catalog.install.pythonRequirements!,
          ...(installedSourceIntegrity === undefined ? {} : { installedSourceIntegrity }),
          pythonPath: inferred.catalog.install.pythonPath!, pythonModule: inferred.catalog.install.pythonModule!, pythonObject: inferred.catalog.install.pythonObject!,
          serverName, args: inferred.catalog.install.args ?? [],
          ...(inferred.catalog.install.envRefs === undefined ? {} : { envRefs: inferred.catalog.install.envRefs }), ...(inferred.catalog.install.requiredEnvRefs === undefined ? {} : { requiredEnvRefs: inferred.catalog.install.requiredEnvRefs }),
        },
      }
    }
    const catalogNpm = inferred.catalog === undefined ? undefined : parseNpmLocator(inferred.catalog.install.specifier)
    const npmBinOverridden = inferred.catalog !== undefined && options.bin !== undefined && options.bin !== catalogNpm?.bin
    if (npmBinOverridden && !options.allowCatalogOverride) throw new Error('--bin cannot override the reviewed catalog selection')
    const npmLocator = parseNpmLocator(effectiveSource, options.bin)
    if (npmLocator !== undefined) {
      if (options.headerBindings !== undefined || (!options.allowCatalogOverride && options.serverName !== undefined)) throw new Error('--server-name, --header-env and --header-prefix are only valid for remote MCP installs')
      let npm: NpmResolution
      try {
        npm = await resolveNpm(effectiveSource, options.bin, cwd, options.run ?? run)
      } catch (error) {
        const pin = sourceFallbackPin(options, inferred.catalog)
        if (pin !== undefined && isRegistryMiss(error)) {
          return githubSourcePackagePlan(type, requestedSource, sourcePinWithIdentity(
            pin,
            'npm',
            pin.packageName ?? npmLocator.packageName,
            pin.version ?? npmLocator.requestedVersion,
            pin.bin ?? npmLocator.bin ?? options.bin,
          ), 'npm', home, inferred.catalog)
        }
        throw error
      }
      if (inferred.catalog?.install.integrity !== undefined && inferred.catalog.install.integrity !== npm.integrity) throw new Error('npm MCP integrity no longer matches the reviewed catalog entry')
      const args = inferred.catalog?.install.args ?? npmLocator.args
      const configurationRefs = langcareMcpConfigEnvironment(npm, args)
      const catalogInstall = inferred.catalog?.install
      const analysisCoreLock = args.length === 0 ? biomcpAnalysisCoreLock(npm, catalogInstall?.lockSha256) : undefined
      const sqliteLock = isReviewedBiomcpSqliteEntry(catalog?.source.repository, catalog?.source.revision, catalog?.id, (options.mcpExpectedTool ?? options.catalogMcpTool))
        ? analysisCoreLock : undefined
      const analysisMode = analysisCoreLock === undefined ? undefined
        : biomcpAnalysisEntryMode(catalog?.source.repository, catalog?.source.revision, catalog?.id, (options.mcpExpectedTool ?? options.catalogMcpTool))
      const analysisEnvironment = analysisMode?.environment ?? (sqliteLock === undefined ? process.env : {})
      const analysisRefs = analysisMode === undefined ? biomcpAnalysisEnvironment(npm, analysisEnvironment) : []
      const npmRuntimePolicy = biomcpBedRuntimePolicy(npm, analysisEnvironment)
      const lock = sqliteLock ?? analysisMode?.lock ?? biomcpOptionalPeerLock(npm, catalogInstall?.lockSha256, analysisEnvironment) ?? catalogInstall
      const reviewedLockFile = lock?.lockFile
      const reviewedLockSha256 = lock?.lockSha256
      const oathCompact = isReviewedOathCompactTool(catalog?.source.repository, catalog?.source.revision, (options.mcpExpectedTool ?? options.catalogMcpTool))
        && args.length === 0 && isReviewedOathArtifact(npm, reviewedLockSha256)
      const defaultNpmServerName = sqliteLock !== undefined ? BIOMCP_SQLITE.serverName : oathCompact ? OATH_MCP.compactServerName
        : analysisMode?.serverName ?? catalogInstall?.serverName ?? npmLocator.serverName ?? slug(npm.bin).slice(0, 32)
      const npmSn = applyUserServerName(defaultNpmServerName)
      const serverName = npmSn.serverName
      const npmUserOverridden = npmBinOverridden || npmSn.overridden
      const envRefs = sqliteLock !== undefined ? [BIOMCP_SQLITE.pathEnv]
        : oathCompact ? catalogInstall?.envRefs?.filter(name => name !== OATH_MCP.modeEnv) : analysisMode?.envRefs ?? catalogInstall?.envRefs
      const requiredEnvRefs = sqliteLock !== undefined ? [BIOMCP_SQLITE.pathEnv]
        : analysisMode === undefined ? catalogInstall?.requiredEnvRefs : []
      const managedR = analysisMode?.environment.ANALYSIS_R === '1'
      const npmRuntimeRequirements = biomcpAnalysisPeerRequirements(npm, analysisEnvironment, reviewedLockSha256)
      const runtimeIdentity = [
        ...(npmRuntimeRequirements.length === 0 ? [] : [biomcpAnalysisPeerIdentity(npmRuntimeRequirements)]),
        ...(npmRuntimePolicy === undefined ? [] : [biomcpBedRuntimeIdentity(npmRuntimePolicy)]),
        // Keep direct installs and compact Entries independently uninstallable.
        ...(oathCompact ? [OATH_MCP.compactServerName] : []),
        ...(sqliteLock !== undefined ? [BIOMCP_SQLITE.serverName] : []),
        ...(analysisMode === undefined ? [] : [analysisMode.serverName]),
        ...(managedR ? [BIOMCP_R_MIRROR.sha256] : []),
      ]
      const providerPath = npmMcpProviderPath(home, npm, reviewedLockSha256, runtimeIdentity)
      const runtimeDirectoryEnv = inferred.catalog?.install.runtimeDirectoryEnv
      // Firecrawl loads .env relative to its working directory. Use the owned runtime directory for stdio.
      const runtimeDirectory = sqliteLock !== undefined || analysisMode !== undefined || runtimeDirectoryEnv !== undefined || isReviewedPancrePalPubmedArtifact(npm)
        || isReviewedFirecrawlMcp({ ...npm, lockFileSha256: reviewedLockSha256 })
        ? join(home, 'dsh-med', 'runtime', 'mcp', serverName) : undefined
      return {
        type,
        requestedSource,
        resolvedSource: `npm:${npm.packageName}@${npm.version}?bin=${encodeURIComponent(npm.bin)}`,
        ...(fhirDsl ? { revision: FHIR_DSL.revision } : {}),
        destination,
        verification: inferred.catalog === undefined ? 'provider-metadata' : (npmUserOverridden ? 'automatic-inspection' : 'catalog-reviewed'),
        requiresAllowUnreviewed: inferred.catalog === undefined,
        actions: [`install ${npm.packageName}@${npm.version} into an isolated provider`,
          ...(managedR ? ['fetch and verify the pinned WebR package mirror'] : []),
          'require MCP initialize and tools/list over stdio', `add local MCP '${serverName}' to the global DSH patch`],
        warnings: [
          ...(npmUserOverridden ? ['Using user-supplied install override over the reviewed catalog defaults.'] : []),
          'MCP protocol verification does not establish medical or clinical validity.',
        ],
        details: { transport: 'stdio', providerKind: 'npm', providerPath, packageName: npm.packageName, version: npm.version, bin: npm.bin, binEntrypoint: npm.binEntrypoint, integrity: npm.integrity, ...(lock?.lockIntegrity === undefined || reviewedLockFile === undefined ? {} : { lockIntegrity: lock.lockIntegrity }), ...(reviewedLockFile === undefined ? {} : { lockFilePath: catalogLockPath(reviewedLockFile, options.catalogDirectory), lockFileSha256: reviewedLockSha256! }), serverName, args,
          ...(envRefs === undefined && configurationRefs.length === 0 && analysisRefs.length === 0 ? {} : { envRefs: [...new Set([...(envRefs ?? []), ...configurationRefs, ...analysisRefs])] }),
          ...(npmRuntimeRequirements.length === 0 ? {} : { npmRuntimeRequirements }),
          ...(npmRuntimePolicy === undefined ? {} : { npmRuntimePolicy }),
          ...(requiredEnvRefs === undefined && configurationRefs.length === 0 ? {} : { requiredEnvRefs: [...new Set([...(requiredEnvRefs ?? []), ...configurationRefs])] }),
          ...(runtimeDirectory === undefined ? {} : { runtimeDirectory }), ...(runtimeDirectoryEnv === undefined ? {} : { runtimeDirectoryEnv }) },
      }
    }
    if (options.bin !== undefined) throw new Error('--bin is only valid for an npm MCP source')
    const pinnedGithubMcp = pinnedGithubSourcePlan(type, requestedSource, effectiveSource, options, inferred.catalog, home)
    if (pinnedGithubMcp !== undefined && (pinnedGithubMcp.details.providerKind !== 'github-pypi'
      || pinnedGithubMcp.installability === 'configure' || pinnedGithubMcp.details.pythonModule !== undefined
      || pinnedGithubMcp.details.entrypoint !== undefined)) return pinnedGithubMcp
    const inspectedGithubMcp = await inspectGithubMcpSourcePlan(type, requestedSource, effectiveSource, options, inferred.catalog, home, fetcher)
    if (inspectedGithubMcp !== undefined) return inspectedGithubMcp
    const pypiLocator = parsePypiLocator(effectiveSource)
    if (pypiLocator !== undefined) {
      if (options.headerBindings !== undefined || (!options.allowCatalogOverride && options.serverName !== undefined)) throw new Error('--server-name, --header-env and --header-prefix are only valid for remote MCP installs')
      let python: PypiResolution
      try {
        python = await resolvePypi(effectiveSource, fetcher, inferred.catalog, options)
      } catch (error) {
        const pin = sourceFallbackPin(options, inferred.catalog)
        if (pin !== undefined && isRegistryMiss(error)) {
          // 数据：Registry缺包及固定源码；算法：与直接Git安装走同一只读解析，保留模块、依赖闭包与摘要。
          const identity = githubIdentity(pin.repository, pin.revision)!
          const path = pin.directory && pin.directory !== '.' ? `?path=${encodeURIComponent(pin.directory)}` : ''
          const source = `github:${identity.owner}/${identity.repo}${path}#${pin.revision}`
          const inspected = await inspectGithubMcpSourcePlan(type, requestedSource, source, options, inferred.catalog, home, fetcher)
          if (inspected === undefined) throw error
          return inspected
        }
        throw error
      }
      const censusRequirements = reviewedToolUniverseCensusRequirements({ repository: inferred.catalog?.source.repository ?? '',
        revision: inferred.catalog?.source.revision ?? '', packageName: python.packageName, version: python.version,
        integrity: python.integrity }, options.mcpToolSelection?.name ?? '')
      const oxo = inferred.catalog?.providerRef === 'mcp:mims-harvard/tooluniverse'
        && inferred.catalog.source.repository.toLowerCase() === TOOLUNIVERSE_OXO.repository
        && reviewedToolUniverseOxoTool({ ...python, revision: inferred.catalog.source.revision }, options.mcpToolSelection?.name)
      // 数据：原共享Provider与Census依赖闭包；算法：为Census选择独立服务名/选择文件，允许它和原工具同时挂载。
      const defaultPypiServerName = oxo ? TOOLUNIVERSE_OXO.serverName
        : censusRequirements.length === 0 ? python.serverName : `${python.serverName}-cellxgene`
      const pypiSn = applyUserServerName(defaultPypiServerName)
      const serverName = pypiSn.serverName
      const toolSelection = toolUniverseSelectionPlan(options.mcpToolSelection, inferred.catalog, home, serverName)
      if (oxo && toolSelection !== undefined) toolSelection.args.push(...toolUniverseOxoArgs(toolSelection.runtimeDirectory))
      const pin = sourceFallbackPin(options, inferred.catalog)
      const requirements = [...new Set([
        ...(mergedPythonRequirements(inferred.catalog, pin) ?? []),
        ...reviewedPypiMcpRequirements({ type, packageName: python.packageName, version: python.version, integrity: python.integrity, entrypoint: python.entrypoint }),
        ...censusRequirements,
      ])]
      const pythonRequirements = requirements.length === 0 ? undefined : requirements
      const censusRepair = toolUniverseCensusRepairKey({ details: { packageName: python.packageName, version: python.version, integrity: python.integrity, pythonRequirements: requirements } })
      const omicverseRegistry = inferred.catalog !== undefined && isOmicverseRegistryDistribution(inferred.catalog)
      const longevityMetadata = inferred.catalog !== undefined && reviewedLongevityMetadataDistribution(inferred.catalog) !== undefined
      const pathwayCommons = isPathwayCommonsDistribution(inferred.catalog)
      const retainRevision = oxo || omicverseRegistry || longevityMetadata || pathwayCommons || localToolUniverseData !== undefined || reviewedTuConnectedTool({ providerKind: 'pypi', packageName: python.packageName,
        version: python.version, integrity: python.integrity, revision: inferred.catalog?.source.revision }, options.mcpToolSelection?.name ?? '') !== undefined
      const policySuffix = inferred.catalog?.install.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1' ? '-tucompat' : ''
      const scopedSuffix = localToolUniverseData !== undefined ? '-' + localToolUniverseData.id
        : omicverseRegistry ? '-registry' : longevityMetadata ? '-metadata' : pathwayCommons ? '-pathway-commons' : ''
      const providerPath = pypiMcpProviderPath(home, python, requirements, censusRepair) + policySuffix + scopedSuffix
      return {
        type,
        requestedSource,
        resolvedSource: `pypi:${python.packageName}@${python.version}?entrypoint=${encodeURIComponent(python.entrypoint)}`,
        ...(retainRevision ? { revision: inferred.catalog!.source.revision } : {}),
        destination,
        verification: inferred.catalog === undefined ? 'provider-metadata' : (pypiSn.overridden ? 'automatic-inspection' : 'catalog-reviewed'),
        requiresAllowUnreviewed: inferred.catalog === undefined,
        actions: [`download and verify ${python.wheelFilename}`, `install ${python.packageName}==${python.version} into an isolated venv`, ...(inferred.catalog?.install.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1' ? ['apply the reviewed ToolUniverse dependency compatibility policy'] : []), ...(toolSelection === undefined ? [] : [`enable ToolUniverse Tool '${toolSelection.selectedTool}' in the shared Provider`]), 'require MCP initialize and tools/list over stdio', `add local MCP '${serverName}' to the global DSH patch`],
        warnings: [
          ...(pypiSn.overridden ? ['Using user-supplied --server-name override over the reviewed catalog defaults.'] : []),
          ...(inferred.catalog?.install.pythonDependencyPolicy === 'tooluniverse-no-markitdown-all-v1' ? ['ToolUniverse 1.4.1 declares markitdown[all] unconditionally; optional document-conversion extras are not installed by this compatibility policy.'] : []),
          'MCP protocol verification does not establish medical or clinical validity.',
        ],
        details: { transport: 'stdio', providerKind: 'pypi', providerPath, packageName: python.packageName, version: python.version, entrypoint: python.entrypoint, wheelUrl: python.wheelUrl, wheelFilename: python.wheelFilename, integrity: python.integrity, serverName, args: [...new Set([...(toolSelection?.args ?? python.args), ...(pin?.requiredArgs ?? [])])], ...(toolSelection === undefined ? {} : toolSelection), ...(inferred.catalog?.install.envRefs === undefined ? {} : { envRefs: inferred.catalog.install.envRefs }), ...(inferred.catalog?.install.requiredEnvRefs === undefined ? {} : { requiredEnvRefs: inferred.catalog.install.requiredEnvRefs }), ...(pythonRequirements === undefined ? {} : { pythonRequirements }), ...(inferred.catalog?.install.pythonDependencyPolicy === undefined ? {} : { pythonDependencyPolicy: inferred.catalog.install.pythonDependencyPolicy }) },
      }
    }
    const remoteServerOverridden = inferred.catalog !== undefined && options.serverName !== undefined && options.serverName !== inferred.catalog.install.serverName
    if (remoteServerOverridden && !options.allowCatalogOverride) throw new Error('--server-name cannot override the reviewed catalog selection')
    const remoteOptions = inferred.catalog?.install.serverName === undefined || options.serverName !== undefined
      ? options
      : { ...options, serverName: inferred.catalog.install.serverName }
    const mcp = await resolveMcp(effectiveSource, fetcher, remoteOptions)
    if (inferred.catalog?.install.endpoint !== undefined && inferred.catalog.install.endpoint !== mcp.url) throw new Error('Smithery MCP endpoint no longer matches the reviewed catalog entry')
    const providedHeaders = new Set(mcp.headerBindings.map(binding => binding.name.toLowerCase()))
    const missingHeaders = mcp.requiredHeaders.filter(name => !providedHeaders.has(name.toLowerCase()))
    let access: Awaited<ReturnType<typeof inspectRemoteMcpAccess>> | undefined
    if (mcp.sourceKind === 'smithery' && missingHeaders.length === 0 && mcp.requiredQueryParameters.length === 0) {
      access = await inspectRemoteMcpAccess(mcp.url, fetcher)
      if (access.kind === 'oauth') await validateRemoteMcpHost(new URL(access.resourceMetadataUrl), options.lookup, 'Smithery OAuth metadata')
    }
    const needsConfiguration = missingHeaders.length > 0
      || mcp.requiredQueryParameters.length > 0
      || (mcp.authenticationRequired && mcp.requiredHeaders.length === 0 && access?.kind !== 'oauth')
      || access?.kind === 'credentials'
    const resolvedSource = mcp.sourceKind === 'smithery' ? `smithery:${mcp.qualifiedName}` : `mcp+${mcp.url}`
    if (!needsConfiguration && access?.kind === 'oauth') {
      const serverName = inferred.catalog?.install.serverName ?? mcp.serverName
      const providerHash = createHash('sha256').update(`${MCP_REMOTE.packageName}\0${MCP_REMOTE.version}\0${MCP_REMOTE.integrity}\0${mcp.url}\0${serverName}`).digest('hex').slice(0, 16)
      const providerPath = join(home, 'dsh-med', 'providers', 'mcp', `npm-mcp-remote-${providerHash}`)
      return {
        type,
        requestedSource,
        resolvedSource,
        destination,
        verification: inferred.catalog === undefined ? 'provider-metadata' : 'catalog-reviewed',
        requiresAllowUnreviewed: false,
        actions: [
          `install ${MCP_REMOTE.packageName}@${MCP_REMOTE.version} into an isolated provider`,
          'open the browser for Smithery login and require MCP tools/list to succeed',
          `add authenticated MCP '${serverName}' to the global DSH patch`,
        ],
        warnings: ['The first connection opens a browser for Smithery login. Login tokens stay in the local mcp-remote credential directory and are not written to DSH YAML.'],
        details: {
          transport: 'stdio', providerKind: 'npm', providerPath,
          packageName: MCP_REMOTE.packageName, version: MCP_REMOTE.version,
          bin: MCP_REMOTE.bin, binEntrypoint: MCP_REMOTE.binEntrypoint,
          integrity: MCP_REMOTE.integrity, serverName,
          args: [mcp.url, '--auth-timeout', '300'], browserLogin: true,
        },
      }
    }
    return {
      type,
      ...(needsConfiguration ? { installability: 'configure' as const } : {}),
      requestedSource,
      resolvedSource,
      destination,
      verification: inferred.catalog === undefined ? 'provider-metadata' : 'catalog-reviewed',
      requiresAllowUnreviewed: inferred.catalog === undefined && mcp.sourceKind === 'https',
      actions: needsConfiguration
        ? ['resolve the provider-published HTTPS MCP endpoint', 'provide environment-variable references for all required HTTP headers']
        : [`add remote MCP '${inferred.catalog?.install.serverName ?? mcp.serverName}' to the global DSH patch`, 'validate that DSH loads the managed MCP row'],
      warnings: [
        'Remote MCP installation stores connection configuration only; availability and tools are discovered by the DSH MCP client at runtime.',
        'DSH must apply its own network policy on every connection; installation-time URL validation cannot prevent later DNS changes.',
      ],
      details: {
        transport: 'streamable-http',
        providerKind: 'remote',
        serverName: options.serverName ?? inferred.catalog?.install.serverName ?? mcp.serverName,
        url: mcp.url,
        ...(mcp.headerBindings.length === 0 ? {} : { headerBindings: mcp.headerBindings }),
        ...(missingHeaders.length === 0 ? {} : { requiredHeaders: missingHeaders }),
        ...(mcp.requiredQueryParameters.length === 0 ? {} : { requiredQueryParameters: mcp.requiredQueryParameters }),
      },
    }
  }

  const effectiveCliSource = inferred.catalog?.install.specifier ?? requestedSource
  const githubRelease = parseGithubReleaseLocator(effectiveCliSource)
  const fixedUrl = resolveFixedUrlCli(effectiveCliSource, options)
  const pypiCli = parsePypiLocator(effectiveCliSource)
  if (githubRelease !== undefined || fixedUrl !== undefined) {
    const cliArtifactOverridden = inferred.catalog !== undefined && (options.asset !== undefined || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined)
    if (cliArtifactOverridden && !options.allowCatalogOverride) throw new Error('CLI source options cannot override the reviewed catalog artifact')
    if (githubRelease !== undefined) {
      if (options.bin !== undefined || options.version !== undefined || options.sha256 !== undefined) throw new Error('GitHub Release CLI accepts --asset, --entrypoint and --strip-components, not --bin, --version or --sha256')
      if (!options.allowCatalogOverride && githubRelease.asset !== undefined && options.asset !== undefined && githubRelease.asset !== options.asset) throw new Error('--asset conflicts with the GitHub Release locator')
      if (!options.allowCatalogOverride && githubRelease.entrypoint !== undefined && options.entrypoint !== undefined && githubRelease.entrypoint !== options.entrypoint) throw new Error('--entrypoint conflicts with the GitHub Release locator')
    } else {
      if (options.asset !== undefined || options.bin !== undefined) throw new Error('fixed URL CLI does not accept --asset or --bin')
      if (fixedUrl!.artifactKind === 'binary' && options.stripComponents !== undefined) throw new Error('--strip-components is only valid for an archive CLI')
    }
    let artifact: ResolvedCliArtifact
    try {
      artifact = githubRelease === undefined ? fixedUrl! : await resolveGithubReleaseCli({ ...githubRelease, ...(options.asset === undefined ? {} : { asset: options.asset }), ...(options.entrypoint === undefined ? {} : { entrypoint: options.entrypoint }) }, options, inferred.catalog)
    } catch (error) {
      if (!(error instanceof CliSelectionRequired) || githubRelease === undefined) throw error
      const base = `github:${githubRelease.owner}/${githubRelease.repo}?release=${encodeURIComponent(githubRelease.release)}`
      const selectedAsset = githubRelease.asset ?? options.asset
      const stripArg = options.stripComponents === undefined ? '' : ` --strip-components ${options.stripComponents}`
      const candidateCommands = error.candidates.map(candidate => {
        const value = error.selection === 'asset' ? candidate.split(':', 1)[0]! : candidate
        const assetArg = error.selection === 'asset' ? ` --asset '${value}'` : selectedAsset === undefined ? '' : ` --asset '${selectedAsset}'`
        const entrypointArg = error.selection === 'entrypoint' ? ` --entrypoint '${value}'` : ''
        return `dsh-med install '${base}'${assetArg}${entrypointArg}${stripArg} --dry-run`
      })
      return {
        type,
        installability: 'configure',
        requestedSource,
        resolvedSource: effectiveCliSource,
        verification: 'automatic-inspection',
        requiresAllowUnreviewed: true,
        actions: [`select one GitHub Release ${error.selection} with --${error.selection}`],
        warnings: ['Multiple candidates matched the current platform; dsh-med will not choose one silently.'],
        details: { providerKind: 'github-release', repository: `https://github.com/${githubRelease.owner}/${githubRelease.repo}`, version: githubRelease.release.replace(/^v/, ''), selection: error.selection, candidates: error.candidates, candidateCommands },
      }
    }
    if (githubRelease === undefined) await validateRemoteMcpHost(new URL(artifact.url), options.lookup, 'fixed CLI URL')
    if (artifact.artifactKind === 'binary' && options.stripComponents !== undefined) throw new Error('--strip-components is only valid for an archive CLI')
    const sourceIdentity = githubRelease === undefined ? new URL(artifact.url).hostname : `${githubRelease.owner}-${githubRelease.repo}`
    const providerId = `cli-${slug(basename(artifact.entrypoint).replace(/\.exe$/i, '')).slice(0, 30)}-${createHash('sha256').update(`${runtimePlatform()}\0${artifact.url}\0${artifact.sha256}\0${artifact.version}\0${artifact.artifactKind}\0${artifact.entrypoint}\0${artifact.stripComponents}`).digest('hex').slice(0, 12)}`
    const destination = join(home, 'dsh-med', 'providers', 'cli', `${providerId}-${artifact.version}`)
    const resolvedSource = githubRelease === undefined
      ? `${artifact.providerKind === 'archive-url' ? 'archive+' : 'binary+'}${artifact.url}`
      : `github:${artifact.owner}/${artifact.repo}?release=${encodeURIComponent(artifact.release!)}${artifact.asset === undefined ? '' : `&asset=${encodeURIComponent(artifact.asset.split(':')[0]!)}`}&entrypoint=${encodeURIComponent(artifact.entrypoint)}`
    return {
      type,
      requestedSource,
      resolvedSource,
      destination,
      verification: inferred.catalog === undefined ? 'automatic-inspection' : 'catalog-reviewed',
      requiresAllowUnreviewed: inferred.catalog === undefined,
      actions: [`select the ${runtimePlatform()} ${artifact.artifactKind} for ${sourceIdentity}`, `verify SHA-256 ${artifact.sha256}`, 'install it into an isolated CLI directory', 'activate one managed command for DSH and the terminal'],
      warnings: inferred.catalog === undefined ? ['The release asset is pinned after automatic inspection but has not been source-reviewed by this catalog.'] : ['Catalog review and runtime checks do not establish medical or clinical validity.'],
      details: { providerKind: artifact.providerKind, providerId, providerPath: destination, version: artifact.version, url: artifact.url, sha256: artifact.sha256, artifactKind: artifact.artifactKind, entrypoint: artifact.entrypoint, stripComponents: artifact.stripComponents, ...(artifact.asset === undefined ? {} : { asset: artifact.asset }) },
    }
  }
  if (pypiCli?.kind === 'cli') {
    if (options.bin !== undefined || options.asset !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined) throw new Error('PyPI CLI accepts --entrypoint only; version belongs in the locator')
    if (!options.allowCatalogOverride && options.entrypoint !== undefined && pypiCli.entrypoint !== undefined && options.entrypoint !== pypiCli.entrypoint) throw new Error('--entrypoint conflicts with the PyPI source locator')
    const source = options.entrypoint === undefined ? effectiveCliSource : `${effectiveCliSource.split('?')[0]}?kind=cli&entrypoint=${encodeURIComponent(options.entrypoint)}`
    let python: PypiResolution
    try {
      python = await resolvePypi(source, fetcher, inferred.catalog, options)
    } catch (error) {
      const pin = sourceFallbackPin(options, inferred.catalog)
      if (pin !== undefined && isRegistryMiss(error)) {
        return githubSourcePackagePlan(type, requestedSource, sourcePinWithIdentity(
          pin,
          'python',
          pin.packageName ?? pypiCli.packageName,
          pin.version ?? pypiCli.requestedVersion,
          pin.bin ?? options.entrypoint ?? pypiCli.entrypoint,
        ), 'python', home, inferred.catalog)
      }
      throw error
    }
    const artifactRequirements = reviewedPypiCliArtifactRequirements({ type, packageName: python.packageName, version: python.version, integrity: python.integrity, entrypoint: python.entrypoint })
    // Preserve explicit source declarations, including conflicting pins, for
    // this reviewed closure. Other CLI provider identities remain unchanged.
    const pythonRequirements = artifactRequirements.length === 0 ? [] : [...new Set([
      ...(mergedPythonRequirements(inferred.catalog, sourceFallbackPin(options, inferred.catalog)) ?? []),
      ...artifactRequirements,
    ])]
    const lookupRecipe = pythonCliLookupRecipeKey({ type, details: { providerKind: 'pypi-cli', packageName: python.packageName, version: python.version, integrity: python.integrity, entrypoint: python.entrypoint } })
    const runtimeIdentity = (pythonRequirements.length === 0 ? '' : `\0${pythonRequirements.join('\0')}`) + (lookupRecipe === undefined ? '' : '\0lookup-recipe:' + lookupRecipe)
    const providerId = pypiCliProviderId(python, runtimeIdentity)
    const providerPath = join(home, 'dsh-med', 'providers', 'cli', `pypi-${providerId}`)
    const destination = providerPath
    return {
      type,
      requestedSource,
      resolvedSource: `pypi:${python.packageName}@${python.version}?kind=cli&entrypoint=${encodeURIComponent(python.entrypoint)}`,
      destination,
      verification: inferred.catalog === undefined ? 'provider-metadata' : 'catalog-reviewed',
      requiresAllowUnreviewed: inferred.catalog === undefined,
      actions: [`download and verify the compatible ${python.wheelFilename}`, 'create an isolated Python CLI provider from wheels only', 'activate the console command for DSH and the terminal'],
      warnings: inferred.catalog === undefined ? ['The Python package and dependency wheels are pinned at installation time but have not been source-reviewed by this catalog.'] : ['The catalog pins the top-level wheel; wheel-only dependencies are resolved and recorded during isolated installation. Scientific or clinical validity is not established.'],
      details: { providerKind: 'pypi-cli', providerId, providerPath, packageName: python.packageName, version: python.version, entrypoint: python.entrypoint, wheelUrl: python.wheelUrl, wheelFilename: python.wheelFilename, integrity: python.integrity, ...(pythonRequirements.length === 0 ? {} : { pythonRequirements }), ...(inferred.catalog?.install.dependencyIntegrities?.[runtimePlatform()] === undefined ? {} : { dependencyIntegrities: inferred.catalog.install.dependencyIntegrities[runtimePlatform()]! }) },
    }
  }
  if (options.asset !== undefined || options.entrypoint !== undefined || options.version !== undefined || options.sha256 !== undefined || options.stripComponents !== undefined) throw new Error('npm CLI accepts --bin only; version belongs in the locator')
  const pinnedGithubCli = pinnedGithubSourcePlan(type, requestedSource, effectiveCliSource, options, inferred.catalog, home)
  if (pinnedGithubCli !== undefined) return pinnedGithubCli
  const inspectedGithubCli = await inspectGithubMcpSourcePlan(type, requestedSource, effectiveCliSource, options, inferred.catalog, home, fetcher)
  if (inspectedGithubCli !== undefined) return inspectedGithubCli
  if (effectiveCliSource.startsWith('github:')) throw new Error('GitHub CLI source locator is invalid or has unsupported selectors')
  let npm: NpmResolution
  try {
    npm = await resolveNpm(effectiveCliSource, options.bin, cwd, options.run ?? run)
  } catch (error) {
    const pin = sourceFallbackPin(options, inferred.catalog)
    const parsedNpm = parseNpmLocator(effectiveCliSource, options.bin)
    if (pin !== undefined && parsedNpm !== undefined && isRegistryMiss(error)) {
      return githubSourcePackagePlan(type, requestedSource, sourcePinWithIdentity(
        pin,
        'npm',
        pin.packageName ?? parsedNpm.packageName,
        pin.version ?? parsedNpm.requestedVersion,
        pin.bin ?? options.bin ?? parsedNpm.bin,
      ), 'npm', home, inferred.catalog)
    }
    throw error
  }
  const catalogBin = inferred.catalog === undefined ? undefined : parseNpmLocator(inferred.catalog.install.specifier)?.bin
  const npmCliBinOverridden = inferred.catalog !== undefined && options.bin !== undefined && options.bin !== catalogBin
  if (npmCliBinOverridden && !options.allowCatalogOverride) throw new Error('--bin cannot override the reviewed catalog selection')
  if (inferred.catalog?.install.integrity !== undefined && inferred.catalog.install.integrity !== npm.integrity) throw new Error('npm CLI integrity no longer matches the reviewed catalog entry')
  const providerId = npmCliProviderId(npm, medplumInitializerRecipe(npm))
  const destination = join(home, 'dsh-med', 'providers', 'cli', `npm-${providerId}-${npm.version}`)
  return {
    type,
    requestedSource,
    resolvedSource: `npm:${npm.packageName}@${npm.version}?bin=${encodeURIComponent(npm.bin)}`,
    destination,
    verification: inferred.catalog === undefined ? 'provider-metadata' : (npmCliBinOverridden ? 'automatic-inspection' : 'catalog-reviewed'),
    requiresAllowUnreviewed: inferred.catalog === undefined,
    actions: [`install ${npm.packageName}@${npm.version} into an isolated npm directory with lifecycle scripts disabled`, 'verify the selected CLI entrypoint', 'activate one managed command for DSH and the terminal'],
    warnings: [
      ...(npmCliBinOverridden ? ['Using user-supplied --bin override over the reviewed catalog selection.'] : []),
      inferred.catalog?.verification.status === 'runtime-tested' ? 'The exact npm package was installed and its selected command was runtime-tested; transitive dependencies remain isolated.' : 'The npm package and transitive dependencies are isolated, but upstream CLI behavior and medical validity are not catalog-reviewed.',
    ],
    details: { providerKind: 'npm', providerPath: destination, packageName: npm.packageName, version: npm.version, bin: npm.bin, binEntrypoint: npm.binEntrypoint, integrity: npm.integrity, providerId },
  }
}

/** Restore the old Profile package and configuration if a reviewed host upgrade fails. */
async function snapshotPluginProfile(profileDirectory: string, packageName: string) {
  const modules = join(profileDirectory, 'node_modules')
  const readInstalledManifest = async () => {
    const installed = await realpath(join(modules, ...packageName.split('/')))
    await assertOwnedPath(modules, installed, 'installed Plugin package')
    const manifest = join(installed, 'package.json')
    if (!await isSafeRegularFile(manifest)) throw new Error('installed Plugin manifest is missing or unsafe')
    return readFile(manifest)
  }
  const previousManifest = await readInstalledManifest()
  const snapshots = await Promise.all(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml'].map(async name => {
    const path = join(profileDirectory, name)
    const info = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (info !== undefined && (!info.isFile() || info.isSymbolicLink())) throw new Error(`unsafe Profile package-manager file: ${path}`)
    return { name, path, bytes: info === undefined ? undefined : await readFile(path) }
  }))
  const restoreFiles = async () => {
    for (const { path, bytes } of snapshots) {
      if (bytes === undefined) await rm(path, { force: true })
      else await replaceTextFile(path, bytes)
    }
  }
  return async (reinstall: (lockFlag: string) => ReturnType<typeof run>) => {
    await restoreFiles()
    try {
      const lockfile = snapshots.find(file => file.name === 'pnpm-lock.yaml')?.bytes
      const result = await reinstall(lockfile === undefined ? '--config.lockfile=false' : '--frozen-lockfile')
      const manifest = await readInstalledManifest()
      // During rollback, the newer Host can still reject the restored legacy Plugin at boot.
      const restoredLegacyPackage = result.stderr.includes(`dsh: installation rejected: Plugin ${packageName}@`)
      if (!manifest.equals(previousManifest) || (result.exitCode !== 0 && !restoredLegacyPackage)) {
        throw new Error(`DSH did not restore the previous Plugin resolution: ${result.stderr.trim() || result.stdout.trim()}`)
      }
    } finally {
      await restoreFiles()
    }
  }
}

/** 数据：固定 Plugin 计划与旧回执；算法：核对 Profile 归属，装配失败时恢复已有依赖。 */
async function installPlugin(plan: InstallPlan, options: InstallOptions, previous: InstallPlan | undefined, persist: (path: string) => Promise<void>): Promise<string> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const dsh = await dshArgv(cwd, options.dshEntry)
  const profile = plan.profile!
  const env = dshEnvironment(options)
  const runner = options.run ?? run
  const profileDirectory = join(dshHome(options), 'profiles', profile)
  await ensureManagedDirectory(dshHome(options), profileDirectory, 'plugin profile directory')
  const lockPath = join(profileDirectory, '.dsh-med-install.lock')
  return withInstallStateLock(lockPath, options, async () => {
    const packageName = plan.details.packageName!
    const validate = async () => {
      const dump = await runner([...dsh, '--profile', profile, '--dump-config'], {cwd, env, timeoutMs:120_000})
      const skipped = dump.stderr.split('\n').find(line => line.includes(`skipping profile bundle "${packageName}"`))
      if (dump.exitCode !== 0 || skipped !== undefined) throw new Error(`DSH Plugin configuration check failed: ${(skipped ?? (dump.stderr.trim() || dump.stdout.trim())).slice(0,400)}`)
    }
    const policies = reviewedPluginManifestPolicies(plan.details.repository ?? '', plan.revision ?? '', packageName)
    const hostScoped = policies.some(candidate => candidate.dshVersion !== undefined)
    let policy = policies.find(candidate => candidate.dshVersion === undefined)
    if (hostScoped) {
      const host = await runner([...dsh, '--version'], { cwd, env, timeoutMs: 30_000 })
      if (host.exitCode !== 0 && previous?.details.profileCompatibility !== undefined) throw new Error('could not check the host version for the installed DSH Plugin')
      if (host.exitCode === 0) policy = policies.find(candidate => candidate.dshVersion === host.stdout.trim()) ?? policy
    }
    const needsStaging = plan.details.subpath !== undefined && plan.details.subpath !== '.' || policy !== undefined
    const existing = await profileDependencyValue(options, profile, packageName)
    let previousLink: string | undefined
    let restoreProfile: Awaited<ReturnType<typeof snapshotPluginProfile>> | undefined
    if (existing !== undefined) {
      if (existing !== previous?.details.profileDependency) throw new Error(`profile ${profile} already contains ${packageName}; its existing dependency does not match an installation receipt`)
      if (needsStaging && existing.startsWith('link:')) {
        const previousSource = resolve(profileDirectory, existing.slice('link:'.length))
        await assertOwnedPath(pluginStagingRoot(options), previousSource, 'previous Plugin source')
        if (!await isSafeRegularFile(join(previousSource, 'package.json'))) throw new Error('previous Plugin source is missing its manifest')
        previousLink = dshPluginLocalSourceArgument(previousSource)
      } else if (hostScoped && existing.startsWith('file:') && previous?.details.profileCompatibility !== policy?.id) {
        const previousSource = resolve(profileDirectory, existing.slice('file:'.length))
        await assertOwnedPath(pluginStagingRoot(options), previousSource, 'previous Plugin source')
        if (!await isSafeRegularFile(join(previousSource, 'package.json'))) throw new Error('previous Plugin source is missing its manifest')
        restoreProfile = await snapshotPluginProfile(profileDirectory, packageName)
      } else {
        await validate()
        plan.details.profileDependency = existing
        if (policy !== undefined) plan.details.profileCompatibility = policy.id
        await persist(profileDirectory)
        return profileDirectory
      }
    }
    let staging: string | undefined
    let installedDependency = existing
    let updatingProfile = false
    const removePackage = async () => {
      let removed: Awaited<ReturnType<typeof run>>
      try {
        removed = await runner([...dsh, 'plugin', '--profile', profile, 'remove', ...DSH_PLUGIN_SKIP_BUILD_FLAGS, packageName], {cwd, env, timeoutMs: 120_000})
      } finally {
        installedDependency = await profileDependencyValue(options, profile, packageName)
      }
      if (removed.exitCode !== 0 || installedDependency !== undefined) throw new Error('DSH did not remove the Plugin dependency: ' + (removed.stderr.trim() || removed.stdout.trim()))
    }
    try {
      let installSource = plan.resolvedSource
      if (needsStaging) {
        const stagingRoot = pluginStagingRoot(options)
        await ensureManagedDirectory(dshHome(options), stagingRoot, 'plugin source staging directory')
        staging = await mkdtemp(join(stagingRoot, 'github-plugin-'))
        if (plan.details.repository === undefined) throw new Error('plugin source is missing a repository')
        const subpath = plan.details.subpath ?? '.'
        await checkoutPinnedGithubSource({...plan, details:{...plan.details, sourcePaths:subpath==='.'?[]:[subpath]}}, staging, runner)
        const pluginSource = join(staging, 'selected', subpath)
        await ensureManagedDirectory(dshHome(options), pluginSource, 'plugin source directory')
        const manifestPath = join(pluginSource, 'package.json'), original = await readFile(manifestPath, 'utf8')
        if (policy !== undefined) {
          const adapted = reviewedPluginManifest(policy, original)
          const originalSha256 = sha256Bytes(original), adaptedSha256 = sha256Bytes(adapted)
          const inputDigests: Record<string, string> = {}
          const files = await reviewedPluginSourceEdits(policy, async path => {
            const sourceFile = join(pluginSource, path)
            if (!await isSafeRegularFile(sourceFile)) throw new Error(`reviewed DSH Plugin source file is missing or unsafe: ${path}`)
            const bytes = await readFile(sourceFile, 'utf8')
            inputDigests[path] = sha256Bytes(bytes)
            return bytes
          })
          for (const [path, bytes] of Object.entries(files)) await writeFile(join(pluginSource, path), bytes)
          await writeFile(join(staging, 'source-package.json'), original)
          await writeFile(manifestPath, adapted)
          const outputDigests = Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256Bytes(bytes)]))
          await writeFile(join(staging, 'dsh-med-adaptation.json'), JSON.stringify({repository:plan.details.repository, revision:plan.revision, originalSha256, adaptedSha256, policy:policy.id, dshVersion:policy.dshVersion, inputDigests, outputDigests},null,2)+'\n')
          plan.warnings.push(`Applied reviewed DSH Plugin compatibility ${policy.id}. Source manifest ${originalSha256}, installation manifest ${adaptedSha256}.`)
        }
        // A directory locator creates a development link. A package locator installs its dependencies.
        installSource = dshPluginLocalSourceArgument(pluginSource, process.platform, 'package')
      }
      if (previousLink !== undefined) {
        // pnpm can retain the old link resolution when an existing specifier is replaced in place.
        await removePackage()
      }
      updatingProfile = true
      const buildFlags = needsStaging ? DSH_PLUGIN_SKIP_BUILD_FLAGS : ['--ignore-scripts']
      if (!needsStaging) await writePnpmAllowBuilds(profileDirectory, [packageName])
      const addPackage = async () => {
        let result: Awaited<ReturnType<typeof run>>
        try {
          result = await runner([...dsh, 'plugin', '--profile', profile, 'add', ...buildFlags, installSource], {cwd, env, timeoutMs: 600_000})
        } finally {
          installedDependency = await profileDependencyValue(options, profile, packageName)
        }
        if (!needsStaging) await writePnpmAllowBuilds(profileDirectory, pnpmBlockedBuildKeys(result.stderr + '\n' + result.stdout, packageName))
        return result
      }
      let add = await addPackage()
      if (add.exitCode !== 0) add = await addPackage()
      if (add.exitCode !== 0) throw new Error(`DSH Plugin installation failed: ${[add.stderr.trim(),add.stdout.trim()].filter(Boolean).join('\n')}`)
      if (installedDependency === undefined) throw new Error('DSH Plugin add did not persist an exact Profile dependency')
      if (needsStaging && !installedDependency.startsWith('file:')) throw new Error('DSH Plugin add did not install the staged source as a package')
      await validate()
      if (needsStaging) {
        const modules = join(profileDirectory, 'node_modules')
        const installed = await realpath(join(modules, ...packageName.split('/'))).catch(() => undefined)
        if (installed === undefined || !await isSafeRegularFile(join(installed, 'package.json'))) throw new Error('DSH Plugin package is missing from the Profile dependency tree')
        await assertOwnedPath(modules, installed, 'installed Plugin package')
      }
      plan.details.profileDependency = installedDependency
      if (policy !== undefined) plan.details.profileCompatibility = policy.id
      await persist(profileDirectory)
      return profileDirectory
    } catch (error) {
      if (installedDependency !== existing || (restoreProfile !== undefined && updatingProfile)) {
        try {
          if (await profileDependencyValue(options, profile, packageName) !== installedDependency) throw new Error('Profile dependency changed during Plugin verification')
          if (restoreProfile !== undefined) {
            await withProcessRecovery(() => restoreProfile!(lockFlag => runner([...dsh, 'plugin', '--profile', profile, 'install', lockFlag, ...DSH_PLUGIN_SKIP_BUILD_FLAGS], {cwd, env, timeoutMs: 120_000})))
            if (await profileDependencyValue(options, profile, packageName) !== existing) throw new Error('DSH did not restore the previous Profile dependency')
          } else {
            if (installedDependency !== undefined) await withProcessRecovery(removePackage)
            if (previousLink !== undefined) {
              const restored = await withProcessRecovery(() => runner([...dsh, 'plugin', '--profile', profile, 'add', ...DSH_PLUGIN_SKIP_BUILD_FLAGS, previousLink!], {cwd, env, timeoutMs: 120_000}))
              if (restored.exitCode !== 0 || await profileDependencyValue(options, profile, packageName) !== existing) {
                throw new Error('DSH did not restore the previous Profile dependency: ' + (restored.stderr.trim() || restored.stdout.trim()))
              }
            }
          }
        } catch (rollbackError) {
          throw new AggregateError([error,rollbackError], 'DSH Plugin verification failed and its dependency could not be rolled back', {cause:error})
        }
      }
      if (staging !== undefined) await rm(staging, {recursive:true,force:true})
      throw error
    }
  })
}

/** 数据：固定来源与安装目标。算法：审计源码，按需核对受管 Skill 后复用，否则原子安装。 */
async function installSkill(plan: InstallPlan, options: InstallOptions): Promise<string> {
  if (plan.details.providerKind === 'generated-skill') return installGeneratedSkill(plan, options, installationId(plan))
  const staging = await mkdtemp(join(tmpdir(), 'dsh-med-skill-'))
  try {
    let source = ''
    const archive = reviewedSkillArchive(plan.details.repository!, plan.revision!, plan.details.subpath)
    if (archive !== undefined) {
      reportProgress(options, 'download', 'verify the packaged Skill archive for the pinned GitHub commit')
      source = await findSkill(await materializeSkillArchive(archive, staging), plan)
    } else if (options.run !== undefined && options.fetch === undefined) {
      // Keep the injected Git path for embedders and tests. The normal CLI path
      // uses bounded HTTPS file downloads, which are more reliable on Windows.
      const repo = join(staging, 'repo')
      await mkdir(repo)
      for (const argv of [
        ['git', 'init', repo],
        ['git', '-C', repo, 'remote', 'add', 'origin', plan.details.repository!],
        ['git', '-C', repo, 'fetch', '--depth', '1', '--filter=blob:none', '--no-tags', 'origin', plan.revision!],
        ['git', '-C', repo, 'checkout', '--detach', 'FETCH_HEAD'],
      ]) {
        const result = await options.run(argv, { cwd: staging, timeoutMs: 300_000 })
        if (result.exitCode !== 0) throw new Error(`could not fetch Skill source: ${result.stderr.trim() || result.stdout.trim()}`)
      }
      source = await findSkill(repo, plan)
    } else {
      reportProgress(options, 'download', 'download Skill files from the pinned GitHub commit')
      const repository = new URL(plan.details.repository!)
      if (repository.protocol !== 'https:' || repository.hostname.toLowerCase() !== 'github.com' || repository.username !== '' || repository.password !== '') throw new Error('Skill source repository must be a public GitHub HTTPS repository')
      const segments = repository.pathname.split('/').filter(Boolean)
      if (segments.length !== 2 || !GITHUB_NAME.test(segments[0]!) || !GITHUB_NAME.test(segments[1]!)) throw new Error('Skill source repository has an invalid GitHub owner or repository')
      const resolved: ResolvedGithub = { owner: segments[0]!, repo: segments[1]!, revision: plan.revision!, repositoryUrl: repository.toString(), ...(plan.details.subpath === undefined ? {} : { subpath: plan.details.subpath }), ...(plan.details.skill === undefined ? {} : { skill: plan.details.skill }) }
      let preferGitPack = false
      try {
        const repo = join(staging, 'selected-skill-files')
        await mkdir(repo)
        source = await materializeGithubSkill(resolved, plan, repo, options.fetch ?? defaultFetch(), options.fetch === undefined ? 150 : undefined)
      } catch (err) {
        if (err instanceof GithubHttpError && (err.status === 404 || err.status === 410 || err.status === 451)) {
          throw err
        }
        if (process.env.DSH_TEST_OFFLINE === '1') {
          throw err
        }
        preferGitPack = err instanceof Error && err.message.startsWith('skill-exceeds-http-file-threshold:')
        source = ''
      }
      if (source === '') {
        try {
          const sourceFetch = join(staging, 'source-fetch')
          await mkdir(sourceFetch)
          await checkoutPinnedGithubSource(plan, sourceFetch, options.run ?? run, true, preferGitPack)
          source = await findSkill(join(sourceFetch, 'selected'), plan)
        } catch {
          try {
            const fullFetch = join(staging, 'source-fetch-full')
            await mkdir(fullFetch)
            const fullPlan = { ...plan, details: { ...plan.details, sourcePaths: [] as string[] } }
            await checkoutPinnedGithubSource(fullPlan, fullFetch, options.run ?? run, true, preferGitPack)
            source = await findSkill(join(fullFetch, 'selected'), plan)
          } catch {
            const repo = join(staging, 'repo')
            await mkdir(repo)
            source = await materializeGithubSkill(resolved, plan, repo, options.fetch ?? defaultFetch())
          }
        }
      }
    }
    reportProgress(options, 'verify', 'scan the Skill, including scripts, references, and assets')
    await collectSkillFiles(source)
    const destination = plan.destination!
    const existing = await lstat(destination).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (existing) {
      if (!options.reuseExistingSkill) throw new Error(`Skill target already exists: ${destination}`)
      if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('existing Skill must be a real directory')
      await assertOwnedPath(join(dshHome(options), 'skills'), destination, 'Skill reuse')
      const id = installationId(plan)
      const {receipt} = await readInstallationReceipt(id, options)
      if (receipt.installedPath !== destination) throw new Error('existing Skill receipt target differs')
      const markerPath = join(destination, '.dsh-med-owner.json')
      const markerInfo = await lstat(markerPath)
      if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || markerInfo.size > 8192) throw new Error('existing Skill ownership marker is unsafe')
      const marker = JSON.parse(await readFile(markerPath, 'utf8'))
      if (marker.installationId !== id || marker.source !== plan.resolvedSource) throw new Error('existing Skill ownership differs')
    }
    await ensureManagedDirectory(dshHome(options), dirname(destination), 'Skill install directory')
    const publication = await mkdtemp(join(dirname(destination), '.dsh-med-skill-'))
    const prepared = join(publication, 'skill')
    try {
      await cp(source, prepared, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
        filter: path => path === source || !SKILL_IGNORED_DIRECTORIES.has(basename(path)),
      })
      await prepareSkillManifest(prepared, plan)
      await collectSkillFiles(prepared)
      await writeFile(join(prepared, '.dsh-med-owner.json'), `${JSON.stringify({ schemaVersion: 1, installationId: installationId(plan), source: plan.resolvedSource }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
      if (existing) {
        await collectSkillFiles(destination)
        if (await providerTreeIntegrity(destination, Infinity, Infinity, false) !== await providerTreeIntegrity(prepared, Infinity, Infinity, false)) throw new Error('existing Skill content differs from the pinned source')
        plan.warnings.push('Reused existing Skill after verifying ownership and exact pinned content.')
        return destination
      }
      await rename(prepared, destination)
    } finally {
      await rm(publication, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
    }
    return destination
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
  }
}

async function clearGitRepositoryLocks(repository: string): Promise<void> {
  await Promise.all(GIT_LOCK_NAMES.map(name => rm(join(repository, name), { force: true })))
}

async function checkoutPinnedGithubSource(plan: InstallPlan, destination: string, runner: typeof run, share = true, fetchWholePack = false): Promise<void> {
  if (share && process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && plan.type === 'cli' && plan.details.repository !== undefined && plan.revision !== undefined) {
    const paths = pinnedGithubSourcePaths(plan).sort()
    const key = JSON.stringify([plan.details.repository, plan.revision, paths])
    let pending = pinnedSourceTreeCache.get(key)
    if (pending === undefined) {
      pending = (async () => {
        const cache = await mkdtemp(join(tmpdir(), 'dsh-med-shared-source-'))
        try {
          await checkoutPinnedGithubSource(plan, cache, runner, false)
          const path = join(cache, 'selected')
          return { path, integrity: await providerTreeIntegrity(path, Infinity, Infinity) }
        } catch (error) {
          await rm(cache, { recursive: true, force: true })
          throw error
        }
      })()
      pinnedSourceTreeCache.set(key, pending)
      pending.catch(() => { if (pinnedSourceTreeCache.get(key) === pending) pinnedSourceTreeCache.delete(key) })
    }
    const cached = await pending
    if (await providerTreeIntegrity(cached.path, Infinity, Infinity) !== cached.integrity) throw new Error('shared pinned source content changed after checkout')
    await cp(cached.path, join(destination, 'selected'), { recursive: true, force: false, errorOnExist: true })
    const exportReceipt = join(dirname(cached.path), 'source-export-receipt.json')
    if (await isSafeRegularFile(exportReceipt)) await cp(exportReceipt, join(destination, 'source-export-receipt.json'))
    return
  }
  const repository = join(destination, 'repository.git')
  const selected = join(destination, 'selected')
  const archive = join(destination, 'source.tar')
  const paths = pinnedGithubSourcePaths(plan)
  await mkdir(selected, { recursive: true })
  // Git is preferable for batch QA when the Contents API is rate limited.
  if (paths.length > 0 && process.env.DSH_GITHUB_SOURCE_TRANSPORT !== 'git' && plan.type !== 'skill') {
    try {
      await materializePinnedGithubPaths(plan, selected, paths)
      return
    } catch {
      await rm(selected, { recursive: true, force: true })
      await mkdir(selected, { recursive: true })
    }
  }
  await mkdir(repository)
  // Full CLI/MCP checkouts consume every blob. A shallow, complete fetch avoids a network round trip per missing object.
  const fetchWholeTree = fetchWholePack || (process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && paths.length === 0 && (plan.type === 'cli' || plan.type === 'mcp'))
  for (const argv of [
    ['git', 'init', '--bare', repository],
    ['git', '-C', repository, 'remote', 'add', 'origin', plan.details.repository!],
    ['git', '-C', repository, 'fetch', '--depth', '1', ...(fetchWholeTree ? [] : ['--filter=blob:none']), 'origin', plan.revision!],
    ['git', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', '-c', 'core.protectNTFS=false', '-c', 'core.autocrlf=false', '-C', repository, 'archive', '--format=tar', `--output=${archive}`, 'FETCH_HEAD', ...(paths.length === 0 ? [] : ['--', ...paths])],
  ]) {
    // A selected CLI or MCP tree must not trigger archive's whole-tree promisor fetch.
    if (argv.includes('archive') && paths.length > 0 && (plan.type === 'cli' || plan.type === 'mcp')) {
      await materializeGitTreeOverHttp(plan, repository, selected, paths, runner)
      await providerTreeIntegrity(selected, Infinity, Infinity)
      return
    }
    if (argv.includes('archive') && process.env.DSH_GITHUB_SOURCE_TRANSPORT === 'git' && plan.type !== 'skill') {
      // A sparse checkout requests missing blobs together; blobless git archive can fetch them one by one.
      const checked = await runner(
        ['git', '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '--git-dir', repository, '--work-tree', selected, 'checkout', 'FETCH_HEAD', '--', ...(paths.length === 0 ? ['.'] : paths)],
        { cwd: destination, env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 600_000 },
      )
      const manifestDirectory = plan.details.subpath === undefined || plan.details.subpath === '.' ? selected : join(selected, plan.details.subpath)
      const listing = await readdir(manifestDirectory).catch(() => [] as string[])
      if (checked.exitCode === 0 && sourceTreeHasInstallManifest(listing, plan.type)) {
        try {
          const omittedLinks = await omitExportedSourceLinks(selected)
          if (omittedLinks.length > 0) await writeFile(join(destination, 'omitted-source-links.json'), JSON.stringify({ _locked: false, omittedLinks }, null, 2) + '\n')
          await providerTreeIntegrity(selected, Infinity, Infinity)
          return
        } catch {
          // Fall through to the archive path, which omits links and special files.
        }
      }
      await rm(selected, { recursive: true, force: true })
      await mkdir(selected)
    }
    const fetch = argv.includes('fetch')
    let result = await runner(argv, { cwd: destination, env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: fetch ? 600_000 : 300_000 })
    for (let attempt = 0; result.exitCode !== 0 && (fetch || argv.includes('archive')) && attempt < 2 && isTransientGitFetchError(`${result.stderr}\n${result.stdout}`); attempt += 1) {
      await clearGitRepositoryLocks(repository)
      const fallback = attempt === 0 || !fetch
        ? argv
        : ['git', '-C', repository, 'fetch', '--depth', '1', 'origin', plan.revision!]
      result = await runner(fallback, { cwd: destination, env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 600_000 })
    }
    if (result.exitCode !== 0) throw new Error(`could not fetch pinned GitHub source: ${result.stderr.trim() || result.stdout.trim()}`)
    if (fetch && plan.type === 'skill') {
      const tree = await runner(['git', '-C', repository, 'ls-tree', '-r', '-z', '--full-tree', 'FETCH_HEAD', ...(paths.length === 0 ? [] : ['--', ...paths])], {
        cwd: destination, env: providerEnvironment(), timeoutMs: 60_000, maxOutputBytes: SKILL_TREE_MAX_RESPONSE_BYTES,
      })
      if (tree.exitCode !== 0) throw new Error('could not inspect the fixed Skill Git tree')
      assertRegularSkillGitExport(tree.stdout)
    }
  }
  try {
    await extractTar({
      file: archive,
      cwd: selected,
      strict: false,
      preservePaths: false,
      filter: (path, entry) => {
        if (safeGithubArchivePath(path) === undefined) return false
        const kind = 'type' in entry ? entry.type : entry.isFile() ? 'File' : entry.isDirectory() ? 'Directory' : 'Other'
        if (kind !== 'File' && kind !== 'Directory') return false
        return true
      },
    })
  } catch {
    // Long Windows paths or node-tar `.\` prefixes can fail the extract; sparse git checkout is the fallback.
  }
  const manifestDirectory = plan.details.subpath === undefined || plan.details.subpath === '.'
    ? selected
    : join(selected, plan.details.subpath)
  let listing = await readdir(manifestDirectory).catch(() => [] as string[])
  if (!sourceTreeHasInstallManifest(listing, plan.type)) {
    const refetch = await runner(['git', '-C', repository, 'fetch', '--depth', '1', 'origin', plan.revision!], {
      cwd: destination,
      env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' },
      timeoutMs: 600_000,
    })
    if (refetch.exitCode !== 0) throw new Error(`could not materialize pinned GitHub source: ${refetch.stderr.trim() || refetch.stdout.trim()}`)
    const sparse = paths.length > 0 ? paths : ['pyproject.toml', 'setup.py', 'setup.cfg', 'package.json', 'Cargo.toml', 'src', 'clawbio', 'hatch_build.py', 'README.md', 'LICENSE']
    const checked = await runner(
      ['git', '-c', 'core.longpaths=true', '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '--git-dir', repository, '--work-tree', selected, 'checkout', 'FETCH_HEAD', '--', ...sparse],
      { cwd: destination, env: { ...providerEnvironment(), GIT_LFS_SKIP_SMUDGE: '1' }, timeoutMs: 300_000 },
    )
    listing = await readdir(manifestDirectory).catch(() => [] as string[])
    if (!sourceTreeHasInstallManifest(listing, plan.type)) {
      throw new Error(`could not materialize pinned GitHub source: ${checked.stderr.trim() || checked.stdout.trim() || 'install manifest missing after sparse checkout'}`)
    }
  }
}

async function prepareGithubNpmMcp(plan: InstallPlan, options: InstallOptions): Promise<PreparedMcp> {
  const provider = plan.details.providerPath!
  const args = plan.type === 'mcp' ? mcpArgs(plan) : []
  const runner = options.run ?? run
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('github-npm provider target is not a safe directory')
    const work = await sourceNpmWorkdir(provider, plan)
    const entrypoint = await resolveGithubNpmEntrypoint(work, plan, runner)
    const launch = await githubNodeSourceLaunch(work, entrypoint, plan, runner)
    if (plan.type !== 'mcp') return { command: launch.command, args: launch.args, tools: [] }
    const probe = await probeGithubNpmMcp(work, launch, args, plan, runner)
    return { command: launch.command, args: [...launch.args, ...args], tools: probe.tools }
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'github-npm-'))
  let published = false
  try {
    const sourceFetch = join(staging, 'source-fetch')
    const prepared = join(staging, 'provider')
    await mkdir(sourceFetch)
    await mkdir(prepared)
    const located = await locateGithubNpmDirectory(plan, options.fetch ?? defaultFetch())
    if (located !== undefined) {
      plan.details.subpath = located
      const policy = reviewedNodeSourceEntrypoint(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', plan.details.version ?? '', plan.type)
      plan.details.sourcePaths = [...new Set([located, ...(policy?.sourcePaths ?? [])])]
    }
    reportProgress(options, 'download', 'fetch the pinned GitHub source')
    await checkoutPinnedGithubSource(plan, sourceFetch, runner)
    const selected = join(sourceFetch, 'selected')
    const work = await sourceNpmWorkdir(selected, plan)
    const manifest = JSON.parse(await readFile(join(work, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
    if (typeof manifest.name === 'string' && manifest.name !== plan.details.packageName) throw new Error('source package name does not match the pinned identity')
    if (typeof manifest.version === 'string' && manifest.version !== plan.details.version) throw new Error('source package version does not match the pinned source version')
    const workspace = reviewedNpmWorkspace(plan.details.repository!, plan.revision!, plan.details.packageName!)
    const nodePolicy = reviewedNodeSourceEntrypoint(plan.details.repository!, plan.revision!, plan.details.packageName!, plan.details.version!, plan.type)
    if (nodePolicy?.build !== undefined) {
      if (workspace !== undefined) throw new Error('reviewed locked npm build conflicts with the workspace policy')
      await buildReviewedNodeSource(work, nodePolicy, runner, await npmDependencyEnvironment(options))
    } else if (workspace === undefined) {
      const install = await runner(npmArgv('install', '--ignore-scripts', '--no-save', '--omit=dev', '--no-audit', '--no-fund', '--prefix', work, work), { cwd: work, env: await npmDependencyEnvironment(options), timeoutMs: remainingProcessTimeout() || 600_000 })
      if (install.exitCode !== 0) throw new Error(`github-npm installation failed: ${install.stderr.trim() || install.stdout.trim()}`)
    } else {
      reportProgress(options, 'install', 'install the reviewed pnpm workspace dependencies')
      const workspaceRoot = resolve(selected, workspace.root)
      const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
      for (const argv of [[pnpm, '--filter', plan.details.packageName! + '...', 'install', '--ignore-scripts', '--frozen-lockfile'],
        [pnpm, '--filter', plan.details.packageName! + '...', '--recursive', 'run', 'build']]) {
        const result = await runner(argv, { cwd: workspaceRoot, env: providerEnvironment(), timeoutMs: remainingProcessTimeout() || 600_000 })
        if (result.exitCode !== 0) throw new Error(`reviewed npm workspace build failed: ${result.stderr.trim()}\n${result.stdout.trim()}`)
      }
    }
    // pnpm uses absolute directory junctions on Windows. Copying them either
    // requires symlink privileges or leaves links into the temporary checkout.
    // Copy the built workspace, then materialize its locked dependencies at
    // the final location so every junction belongs to the published provider.
    await cp(selected, prepared, { recursive: true, verbatimSymlinks: true,
      ...(workspace === undefined ? {} : { filter: (source: string) => basename(source) !== 'node_modules' }),
    })
    const preparedWork = await sourceNpmWorkdir(prepared, plan)
    const preparedEntrypoint = await resolveGithubNpmEntrypoint(preparedWork, plan, runner)
    const preparedLaunch = await githubNodeSourceLaunch(preparedWork, preparedEntrypoint, plan, runner)
    if (plan.type === 'mcp' && workspace === undefined) await probeGithubNpmMcp(preparedWork, preparedLaunch, args, plan, runner)
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    published = true
    if (workspace !== undefined) {
      const dependencies = await runner([process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', '--filter', plan.details.packageName! + '...', 'install', '--ignore-scripts', '--frozen-lockfile'], { cwd: resolve(provider, workspace.root), env: providerEnvironment(), timeoutMs: 600_000 })
      if (dependencies.exitCode !== 0) {
        await rm(provider, { recursive: true, force: true })
        throw new Error(`could not materialize workspace dependencies at final location: ${dependencies.stderr.trim()}\n${dependencies.stdout.trim()}`)
      }
    }
    const finalWork = await sourceNpmWorkdir(provider, plan)
    const finalEntrypoint = await resolveGithubNpmEntrypoint(finalWork, plan, runner)
    const finalLaunch = await githubNodeSourceLaunch(finalWork, finalEntrypoint, plan, runner)
    const probe = plan.type === 'mcp'
      ? await probeGithubNpmMcp(finalWork, finalLaunch, args, plan, runner)
      : { tools: [] as string[] }
    await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'github-npm-mcp', packageName: plan.details.packageName, version: plan.details.version, repository: plan.details.repository, revision: plan.revision, bin: plan.details.bin, nodeRuntime: plan.details.nodeRuntime ?? 'node', nodeRuntimeVersion: plan.details.nodeRuntimeVersion, runtimeRequirements: plan.details.runtimeRequirements ?? [], runtimeExecutablePresent: plan.details.runtimeExecutablePresent, sourceEvidence: plan.details.sourceEvidence, ...(nodePolicy?.build === undefined ? {} : { upstreamBinDeclared: nodePolicy.build.upstreamBinDeclared ?? false, generatedBuild: JSON.parse(String(plan.details.nodeBuildEvidence)) }), tools: probe.tools }, null, 2)}\n`, 'utf8')
    return { command: finalLaunch.command, args: [...finalLaunch.args, ...args], tools: probe.tools, createdProvider: provider }
  } catch (error) {
    if (published) await rm(provider, { recursive: true, force: true })
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function localRVersion(cwd: string, runner: typeof run): Promise<string | undefined> {
  const result = await runner(['R', '--vanilla', '--slave', '-e', 'cat(as.character(getRversion()))'], {
    cwd, env: providerEnvironment(), timeoutMs: 15_000, maxOutputBytes: 16 * 1024,
  }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  })
  const version = result?.stdout.trim() ?? ''
  return result?.exitCode === 0 && /^\d+\.\d+\.\d+$/.test(version) ? version : undefined
}

async function verifyMultiomicsRBridge(provider: string, plan: InstallPlan, runner: typeof run): Promise<void> {
  const python = venvPython(provider)
  const result = await runner([python, '-I', '-c', 'from rpy2 import robjects; assert robjects.r("1+1")[0] == 2'], {
    cwd: provider, env: mcpProviderEnvironment(plan), timeoutMs: 30_000, maxOutputBytes: 64 * 1024,
  })
  if (result.exitCode !== 0) throw new Error(`multiomics-r-bridge-unavailable: rpy2 could not initialize and evaluate an expression in the local R runtime.\n${result.stderr.trim() || result.stdout.trim()}`)
}

async function prepareGithubPypiMcp(plan: InstallPlan, options: InstallOptions): Promise<PreparedMcp> {
  const provider = plan.details.providerPath!
  const args = plan.type === 'mcp' ? mcpArgs(plan) : []
  const runner = options.run ?? run
  await prepareMcpRuntimeDirectory(plan, options)
  const needsR = reviewedMultiomicsRequiresR(plan)
  const scanpyBuild = plan.revision === undefined || plan.details.subpath === undefined ? undefined
    : reviewedVendoredScanpyBuild(plan.type, { ...plan.details, revision: plan.revision, directory: plan.details.subpath })
  const buildAdaptationFile = 'dsh-med-build-adaptation.json'
  const scanpyBuildLedger = scanpyBuild === undefined ? undefined : JSON.stringify({
    _locked: false,
    repository: plan.details.repository,
    revision: plan.revision,
    originalSha256: scanpyBuild.manifestSha256,
    adaptedSha256: scanpyBuild.buildManifestSha256,
    reason: 'supply the recovered local version as a Hatch VCS fallback',
    sourceVersionEvidence: scanpyBuild,
  }, null, 2) + '\n'
  const scanpyLedgerDigest = scanpyBuildLedger === undefined ? undefined : createHash('sha256').update(scanpyBuildLedger).digest('hex')
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('github-pypi provider target is not a safe directory')
    const receiptPath = join(provider, 'dsh-med-receipt.json')
    if (!await isSafeRegularFile(receiptPath)) throw new Error('source Python provider has no completed verification receipt; use a fresh isolated home to revalidate')
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8')) as Record<string, unknown>
    if (receipt.kind !== 'github-pypi-mcp' || receipt.repository !== plan.details.repository || receipt.revision !== plan.revision || receipt.packageName !== plan.details.packageName
      || typeof receipt.version !== 'string' || (!isPlaceholderVersion(plan.details.version) && receipt.version !== plan.details.version)) throw new Error('source Python provider receipt does not match the reviewed plan')
    if (isPlaceholderVersion(plan.details.version)) plan.details.version = receipt.version
    const pythonExtras = reviewedPythonMcpExtras(plan.details.repository!, plan.revision!, plan.details.packageName!, plan.details.version!, plan.type === 'mcp' ? 'mcp' : 'cli')
    const selected = receipt.dependencySelection as Record<string, unknown> | undefined
    const expectedManifest = plan.details.sourceEvidence?.[plan.details.sourceManifest ?? 'pyproject.toml']
    const expectedDirectory = sourcePythonComponentDirectory(plan)
    if (pythonExtras.length > 0 && (JSON.stringify(receipt.pythonExtras) !== JSON.stringify(pythonExtras)
      || selected?.repository !== plan.details.repository || selected?.revision !== plan.revision
      || selected?.packageName !== plan.details.packageName || selected?.version !== plan.details.version
      || typeof selected?.manifestSha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(selected.manifestSha256)
      || expectedManifest !== undefined && selected.manifestSha256 !== `sha256:${expectedManifest}`
      || JSON.stringify(selected.pythonExtras) !== JSON.stringify(pythonExtras)
      || !Array.isArray(receipt.runtimeRequirements))) throw new Error('source Python selected-extra evidence is missing or mismatched; use a fresh isolated home to revalidate')
    const runtimeRequirements = receipt.runtimeRequirements === undefined ? (plan.details.pythonRequirements ?? []) : receipt.runtimeRequirements
    if (!Array.isArray(runtimeRequirements) || runtimeRequirements.some(item => typeof item !== 'string' || /[\0\r\n]/.test(item))) throw new Error('source Python runtime requirement evidence is invalid')
    const contract = receipt.dependencyContractProof as Record<string, unknown> | undefined
    const expectedGroups = plan.type === 'mcp' ? [] : ['export', 'web', 'cli']
    const sourceEvidence = receipt.sourceEvidence as Record<string, unknown> | undefined
    const adaptationLedger = await sourcePythonContractLedgers(provider)
    if (receipt.dependencyContractPolicyVersion !== SOURCE_PYTHON_DEPENDENCY_CONTRACT_POLICY_VERSION
      || !Array.isArray(receipt.runtimeRequirements)
      || contract?.type !== plan.type || contract?.declarationsPreserved !== true || contract?.pipCheckPassed !== true
      || typeof selected?.sourceDirectory !== 'string' || safeGithubSubpath(selected.sourceDirectory) === undefined
      || typeof selected?.sourceManifest !== 'string' || safeGithubSubpath(selected.sourceManifest) === undefined
      || dirname(selected.sourceManifest).split(sep).join('/') !== selected.sourceDirectory
      || expectedDirectory !== undefined && selected.sourceDirectory !== expectedDirectory
      || plan.details.sourceManifest !== undefined && selected.sourceManifest !== plan.details.sourceManifest
      || contract.sourceDirectory !== selected.sourceDirectory || contract.sourceManifest !== selected.sourceManifest
      || contract?.platform !== `${process.platform}-${process.arch}` || typeof contract?.python !== 'string'
      || typeof selected?.manifestSha256 !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(selected.manifestSha256)
      || contract?.manifestSha256 !== selected.manifestSha256
      || expectedManifest !== undefined && selected.manifestSha256 !== `sha256:${expectedManifest}`
      || selected.repository !== plan.details.repository || selected.revision !== plan.revision
      || selected.packageName !== plan.details.packageName || selected.version !== plan.details.version
      || JSON.stringify(receipt.pythonExtras) !== JSON.stringify(pythonExtras)
      || JSON.stringify(selected.pythonExtras) !== JSON.stringify(pythonExtras)
      || JSON.stringify(contract.runtimeRequirements) !== JSON.stringify(receipt.runtimeRequirements)
      || JSON.stringify(contract.pythonExtras) !== JSON.stringify(pythonExtras)
      || JSON.stringify(contract.optionalInstallGroups) !== JSON.stringify(expectedGroups)
      || Object.entries(plan.details.sourceEvidence ?? {}).some(([path, digest]) => sourceEvidence?.[path] !== digest)
      || JSON.stringify(contract.adaptationLedger) !== JSON.stringify(adaptationLedger)
      || (scanpyLedgerDigest !== undefined && !adaptationLedger.some(item =>
        item.path === buildAdaptationFile && item.sha256 === scanpyLedgerDigest))) {
      throw new Error('cached-source-dependency-contract-unverified: cached provider lacks a matching strict dependency contract proof; use a fresh isolated DSH home to rebuild without changing this provider')
    }
    const version = await runner([venvPython(provider), '-c', 'import importlib.metadata,sys;sys.stdout.write(importlib.metadata.version(sys.argv[1]))', plan.details.packageName!], { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 30_000 })
    if (version.exitCode !== 0 || !await pythonVersionsEquivalent(venvPython(provider), plan.details.version!, version.stdout.trim(), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), run: runner })) throw new Error('installed source Python identity does not match the reviewed plan')
    const contractEnvironment = await sourcePythonContractEnvironment(venvPython(provider), provider, runner)
    if (contractEnvironment.python !== contract.python) throw new Error('cached-source-dependency-contract-unverified: cached provider interpreter differs from its strict dependency proof; use a fresh isolated DSH home to rebuild')
    const dependencies = await runner(venvPipCommand(venvPython(provider), ['check', '--disable-pip-version-check']), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 120_000 })
    if (dependencies.exitCode !== 0) throw new Error(`installed source Python dependencies are inconsistent: ${dependencies.stdout.trim()}\n${dependencies.stderr.trim()}`.trim())
    if (needsR) await verifyMultiomicsRBridge(provider, plan, runner)
    await applyPythonCliLookupRepair(provider, plan)
    await verifyPaperSearchRuntime(plan, provider, runner, 'reuse')
    await verifyBiomcpWhoRuntime(plan, provider, runner, 'reuse')
    const launch = await sourcePythonLaunch(provider, plan, runner)
    if (plan.type !== 'mcp') return { command: launch.command, args: launch.args, tools: [] }
    const probe = await probeStdioMcpToolsPinned(launch.command, [...launch.args, ...args], { cwd: plan.details.runtimeDirectory ?? provider, env: mcpProviderEnvironment(plan), python: venvPython(provider), runner, pythonRequirements: runtimeRequirements, ...(process.platform === 'win32' ? { timeoutMs: 300_000 } : {}) })
    return { command: launch.command, args: [...launch.args, ...args], tools: probe.tools }
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'github-pypi-'))
  // 数据：固定 Git 导出的构建源码；算法：在系统临时目录构建，避免动态版本误读外层编排仓。
  const sourceFetch = await mkdtemp(join(tmpdir(), 'dsh-med-python-source-'))
  await writeFile(join(staging, 'dsh-med-source-path.txt'), sourceFetch + '\n')
  let published = false
  try {
    const prepared = join(staging, 'provider')
    await mkdir(prepared)
    await checkoutPinnedGithubSource(plan, sourceFetch, runner)
    const selected = join(sourceFetch, 'selected')
    await materializeReviewedBuildLfs(selected, prepared, plan, options.fetch ?? defaultFetch())
    const component = await sourcePythonWorkdir(selected, plan)
    const { work } = component
    await preparePaperSearchSource(plan, work)
    await prepareBiomcpWhoSource(plan, work)
    const buildManifestPath = join(work, 'pyproject.toml')
    const originalBuildManifest = await readFile(buildManifestPath, 'utf8').catch(() => '')
    const policy = plan.type === 'cli' ? reviewedCliPythonPolicy(plan.details.repository!, plan.revision!, plan.details.packageName!, originalBuildManifest) : undefined
    if (policy?.runtimeEvidence !== undefined) await writeFile(join(prepared, 'dsh-med-python-runtime-policy.json'), JSON.stringify({ _locked: false,
      requestedPython: policy.python, sourceEvidence: policy.runtimeEvidence }, null, 2) + '\n')
    const sourcePolicy = reviewedPythonSourcePolicy(plan.details.repository!, plan.revision!, plan.details.packageName!,
      plan.type === 'cli' ? plan.details.bin : undefined)
    if (sourcePolicy !== undefined) await writeFile(join(prepared, 'dsh-med-source-dependency-policy.json'), JSON.stringify(await verifyReviewedPythonSourcePolicy(selected, work, sourcePolicy), null, 2) + '\n')
    const localWheelRequirements = sourcePolicy === undefined ? [] : await reviewedPythonLocalWheelRequirements(selected, work, sourcePolicy)
    const deepCell = plan.type === 'mcp' ? reviewedDeepCellLayout(plan.details.repository!, plan.revision!, plan.details.packageName!, plan.details.version!, plan.details.subpath) : undefined
    const localPackaging = deepCell === undefined
      ? await prepareReviewedPythonLocalPackaging(plan.details.repository!, plan.revision!, selected, plan.type === 'cli' ? plan.details.bin : undefined)
      : await prepareDeepCellLayout(selected, work, deepCell)
    const everyCurePackaging = plan.details.sourceBuildPolicy === EVERYCURE_MCP.policy ? await prepareReviewedEveryCure(selected) : undefined
    if (localPackaging !== undefined || everyCurePackaging !== undefined) await writeFile(join(prepared, 'dsh-med-local-packaging.json'), JSON.stringify({ ...localPackaging, ...everyCurePackaging }, null, 2) + '\n')
    const windowsManifest = await reviewedAppleHealthWindowsManifest(plan.details.repository!, plan.revision!, plan.details.packageName!,
      originalBuildManifest, path => readFile(join(work, path), 'utf8'))
    const pythonExtras = reviewedPythonMcpExtras(plan.details.repository!, plan.revision!, plan.details.packageName!, plan.details.version!, plan.type === 'mcp' ? 'mcp' : 'cli')
    assertSourceCliGitPins(plan, originalBuildManifest, pythonExtras)
    const runtimeRequirements = [...new Set([...(plan.details.pythonRequirements ?? []), ...pyprojectDependencySpecs(windowsManifest?.manifest ?? originalBuildManifest, pythonExtras)])]
    const rVersion = needsR ? await localRVersion(prepared, runner) : undefined
    const compatibilityRequirements = [...(sourcePolicy?.constraints ?? []), ...(deepCell?.requirements ?? []), ...legacyFastMcpResolutionRequirements(runtimeRequirements), ...pythonProxyRequirements(providerEnvironment()),
      ...multiomicsRCompatibilityRequirements(rVersion),
      ...(plan.type === 'cli' && plan.details.repository?.toLowerCase() === 'https://github.com/grll/pubmedmcp'
        && plan.revision === 'b50dd67f949876bad0f8ffeee9aab31f8c113149' && plan.details.packageName === 'pubmedmcp'
        ? ['mcp<2'] : [])]
    const constraints = [...(policy?.constraints ?? []), ...compatibilityRequirements, ...localWheelRequirements, ...(deepCell?.constraints ?? [])]
    const buildManifest = scanpyBuild === undefined
      ? windowsManifest?.manifest ?? reviewedPythonPackagingManifest(plan.details.repository!, plan.revision!, plan.details.packageName!,
        reviewedPythonBuildManifest(plan.details.repository!, plan.revision!, plan.details.packageName!, originalBuildManifest))
      : await prepareVendoredScanpyBuildManifest(work, originalBuildManifest)
    if (buildManifest !== originalBuildManifest) {
      await writeFile(buildManifestPath, buildManifest)
      await writeFile(join(prepared, buildAdaptationFile), scanpyBuildLedger ?? (JSON.stringify({ _locked: false, repository: plan.details.repository, revision: plan.revision,
        originalSha256: sha256Bytes(originalBuildManifest), adaptedSha256: sha256Bytes(buildManifest),
        reason: windowsManifest?.reason ?? reviewedPythonPackagingPolicy(plan.details.repository!, plan.revision!, plan.details.packageName!)?.policy
          ?? 'remove duplicate self force-include; package files retained',
        ...(windowsManifest === undefined ? {} : { sourceEvidence: windowsManifest.sourceEvidence }) }, null, 2) + '\n'))
    }
    const createGithubPypiVenv = async (prefer?: '3.11' | '3.12' | '3.13', extraRequiresPython?: string) => {
      const declaredReq = projectRequiresPython(buildManifest)
      const effectiveReq = extraRequiresPython === undefined ? declaredReq : declaredReq === undefined ? extraRequiresPython : `${declaredReq},${extraRequiresPython}`
      const basePython = await pythonCommand(runner, staging, prefer, effectiveReq)
      await rm(join(prepared, 'venv'), { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
      if (prefer === undefined && effectiveReq === undefined && await cloneEnvGroupVenv(join(prepared, 'venv'), dshHome(options), plan.details.pythonRequirements ?? [], plan.details.packageName, runner)) {
        return basePython
      }
      const created = await runner([...basePython, '-m', 'venv', '--copies', join(prepared, 'venv')], { cwd: staging, env: providerEnvironment(), timeoutMs: 600_000 })
      if (created.exitCode !== 0) throw new Error(`could not create github-pypi venv: ${created.stderr.trim() || created.stdout.trim()}`)
      await ensureVenvPip(venvPython(prepared), runner, prepared)
      // A recreated venv cannot inherit bootstrap evidence from an earlier attempt.
      await rm(join(prepared, 'dsh-med-source-pip-bootstrap.json'), { force: true })
      await bootstrapReviewedSourcePythonPip({ identity: {
        type: plan.type, repository: plan.details.repository!, revision: plan.revision!,
        packageName: plan.details.packageName!, version: plan.details.version!,
        manifestSha256: createHash('sha256').update(originalBuildManifest).digest('hex'),
      }, python: venvPython(prepared), cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)),
        fetch: options.fetch ?? defaultFetch(), run: runner })
      return basePython
    }
    await createGithubPypiVenv(policy?.python)
    // Only the private staging export is writable. Preserve the original
    // source digest and dependency contract across installation and replay.
    if (buildManifest === originalBuildManifest && policy === undefined && sourcePolicy === undefined
      && localPackaging === undefined && scanpyBuild === undefined && windowsManifest === undefined) {
      const python = venvPython(prepared)
      const omission = await checkedCliContactOmission(plan, buildManifest, component, python, runner, providerVenvEnvironment(python))
      if (omission !== undefined) {
        const { manifest, ...evidence } = omission
        if (!await isSafeRegularFile(buildManifestPath) || await readFile(buildManifestPath, 'utf8') !== originalBuildManifest)
          throw new Error('source-python-component: build manifest changed during metadata verification')
        await writeFile(buildManifestPath, manifest)
        await writeFile(join(prepared, buildAdaptationFile), JSON.stringify({
          _locked: false, repository: plan.details.repository, revision: plan.revision, ...evidence,
          reason: 'omit a non-address from a named contact in the staging copy only; verified all other TOML values',
        }, null, 2) + '\n', { flag: 'wx' })
      }
    }
    try {
      await pipInstallGithubPython(venvPython(prepared), work, selected, plan.details.packageName!, prepared, runner, plan.details.localUnits ?? [], pythonExtras, constraints, [...(policy?.requirements ?? []), ...compatibilityRequirements, ...localWheelRequirements], plan.type === 'mcp' ? [] : ['export', 'web', 'cli'])
    } catch (error) {
      const versionFailure = reviewedSourcePythonVersionFailure(error, { type: plan.type, repository: plan.details.repository!, revision: plan.revision!,
        packageName: plan.details.packageName!, version: plan.details.version!, sourceDirectory: component.sourceDirectory,
        sourceManifest: component.sourceManifest, manifestSha256: component.manifestSha256, work })
      if (versionFailure !== undefined) throw versionFailure
      const retry = preferredPythonRetry(error instanceof Error ? error.message : String(error))
      if (retry === undefined) throw error
      await createGithubPypiVenv(retry, retry === '3.12' ? '<3.13' : undefined)
      await pipInstallGithubPython(venvPython(prepared), work, selected, plan.details.packageName!, prepared, runner, plan.details.localUnits ?? [], pythonExtras, constraints, [...(policy?.requirements ?? []), ...compatibilityRequirements, ...localWheelRequirements], plan.type === 'mcp' ? [] : ['export', 'web', 'cli'])
    }
    // CLI installs retain their own dependencies. Unselected MCP extras
    // cannot authorize adding an SDK, while actual CLI optional groups count.
    const mcpRepairRequirements = [...new Set([...runtimeRequirements,
      ...(plan.type === 'cli' ? pyprojectDependencySpecs(originalBuildManifest, ['export', 'web', 'cli']) : [])])]
    if (plan.type === 'mcp' || mcpRepairRequirements.some(requirement => /^(?:mcp|fastmcp)(?=\s*(?:\[|[<>=!~@;]|$))/i.test(requirement.trim()))) {
      await ensureLegacyFastMcp(venvPython(prepared), prepared, runner, [...mcpRepairRequirements, ...compatibilityRequirements])
    }
    const version = await runner([venvPython(prepared), '-c', 'import importlib.metadata,sys;sys.stdout.write(importlib.metadata.version(sys.argv[1]))', plan.details.packageName!], { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), timeoutMs: 30_000 })
    const landed = version.stdout.trim()
    if (version.exitCode !== 0 || landed === '') throw new Error('source Python package version could not be read')
    const sourceVersionIsDynamic = isPlaceholderVersion(plan.details.version)
    const expectedVersion = sourceVersionIsDynamic ? landed : plan.details.version!
    if (!await pythonVersionsEquivalent(venvPython(prepared), expectedVersion, landed, { cwd: prepared, env: providerVenvEnvironment(venvPython(prepared)), run: runner })) {
      throw new Error('source Python version does not match the pinned source version')
    }
    // Retain exact pin spelling for fixed versions; only a dynamic source
    // placeholder may adopt its verified installed metadata version.
    if (sourceVersionIsDynamic) plan.details.version = landed
    const preparedLaunch = await sourcePythonLaunch(prepared, plan, runner)
    const entrypoint = plan.details.pythonModule ?? plan.details.entrypoint ?? plan.details.bin ?? plan.details.packageName!
    if (plan.type === 'mcp') await probeStdioMcpToolsPinned(preparedLaunch.command, [...preparedLaunch.args, ...args], { cwd: plan.details.runtimeDirectory ?? prepared, env: mcpProviderEnvironment(plan), python: venvPython(prepared), runner, pythonRequirements: [...runtimeRequirements, ...compatibilityRequirements], ...(process.platform === 'win32' ? { timeoutMs: 300_000 } : {}) })
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    published = true
    await applyPythonCliLookupRepair(provider, plan)
    await verifyPaperSearchRuntime(plan, provider, runner, 'install')
    await verifyBiomcpWhoRuntime(plan, provider, runner, 'install')
    const finalLaunch = await sourcePythonLaunch(provider, plan, runner)
    const probe = plan.type === 'mcp'
      ? await probeStdioMcpToolsPinned(finalLaunch.command, [...finalLaunch.args, ...args], { cwd: plan.details.runtimeDirectory ?? provider, env: mcpProviderEnvironment(plan), python: venvPython(provider), runner, pythonRequirements: [...runtimeRequirements, ...compatibilityRequirements], ...(process.platform === 'win32' ? { timeoutMs: 300_000 } : {}) })
      : { tools: [] as string[] }
    const dependencies = await runner(venvPipCommand(venvPython(provider), ['check', '--disable-pip-version-check']), { cwd: provider, env: providerVenvEnvironment(venvPython(provider)), timeoutMs: 120_000 })
    if (dependencies.exitCode !== 0) throw new Error(`installed source Python dependencies are inconsistent: ${dependencies.stdout.trim()}\n${dependencies.stderr.trim()}`.trim())
    if (needsR) await verifyMultiomicsRBridge(provider, plan, runner)
    // Only the strict fresh installer may issue this marker, after all selected
    // dependencies and the final pip check succeeded. It is not a business claim.
    const contractEnvironment = await sourcePythonContractEnvironment(venvPython(provider), provider, runner)
    const dependencyContractProof = { type: plan.type, ...contractEnvironment,
      sourceDirectory: component.sourceDirectory, sourceManifest: component.sourceManifest, manifestSha256: component.manifestSha256, runtimeRequirements, pythonExtras,
      optionalInstallGroups: plan.type === 'mcp' ? [] : ['export', 'web', 'cli'],
      declarationsPreserved: true, pipCheckPassed: true, ...(rVersion === undefined ? {} : { rVersion }), adaptationLedger: await sourcePythonContractLedgers(provider) }
    await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'github-pypi-mcp', dependencyContractPolicyVersion: SOURCE_PYTHON_DEPENDENCY_CONTRACT_POLICY_VERSION, dependencyContractProof, packageName: plan.details.packageName, version: plan.details.version, repository: plan.details.repository, revision: plan.revision, entrypoint, pythonModule: plan.details.pythonModule, sourceEvidence: plan.details.sourceEvidence, runtimePolicy: policy?.runtimeEvidence, pythonExtras, runtimeRequirements, dependencySelection: { repository: plan.details.repository, revision: plan.revision, packageName: plan.details.packageName, version: plan.details.version, sourceDirectory: component.sourceDirectory, sourceManifest: component.sourceManifest, manifestSha256: component.manifestSha256, pythonExtras }, compatibilityRequirements, tools: probe.tools }, null, 2)}\n`, 'utf8')
    await rm(sourceFetch, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => undefined)
    await rm(staging, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }).catch(() => undefined)
    return { command: finalLaunch.command, args: [...finalLaunch.args, ...args], tools: probe.tools, createdProvider: provider }
  } catch (error) {
    if (published) await rm(provider, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
    await writeFile(join(staging, 'dsh-med-failed.txt'), error instanceof Error ? error.stack ?? error.message : String(error)).catch(() => undefined)
    throw error
  }
}

/** Check the Entry's exact protocol identity after tools/list. */
function verifyMcpEntryTool(plan: InstallPlan, tools: readonly string[]): void {
  const expected = plan.details.expectedTool ?? plan.details.selectedTool
  if (expected !== undefined && !tools.includes(expected)) {
    beginStartupCheck()
    throw new Error('MCP server did not expose expected Entry Tool ' + expected)
  }
}

async function installMcpUnderProviderLock(plan: InstallPlan, options: InstallOptions, afterPersist?: (path: string) => Promise<void>): Promise<string> {
  let prepared: PreparedMcp | undefined
  let selectionState: McpToolSelectionState | undefined
  try {
    selectionState = await prepareMcpToolSelection(plan, options)
    if (plan.details.providerKind === 'npm') prepared = await prepareNpmMcp(plan, options)
    else if (plan.details.providerKind === 'generated-mcp') {prepared = await prepareGeneratedMcp(plan, options);completeStartupCheck('generated-mcp-initialize-tools-list:'+plan.resolvedSource)}
    else if (plan.details.providerKind === 'pypi') prepared = await preparePypiMcp(plan, options)
    else if (plan.details.providerKind === 'github-python') prepared = await prepareGithubPythonMcp(plan, options)
    else if (plan.details.providerKind === 'github-npm') prepared = await prepareGithubNpmMcp(plan, options)
    else if (plan.details.providerKind === 'github-pypi') prepared = await prepareGithubPypiMcp(plan, options)
    else if (plan.details.providerKind === 'remote') prepared = { args: [], tools: [] }
    else throw new Error('MCP plan contains an unsupported provider kind')
    plan.details.tools = prepared.tools
    if (startupRequested() && plan.details.providerKind !== 'remote') verifyMcpEntryTool(plan, prepared.tools)
  } catch (error) {
    if (prepared?.createdProvider !== undefined) await rm(prepared.createdProvider, { recursive: true, force: true })
    await restoreMcpToolSelection(selectionState)
    throw error
  }
  const path = plan.destination!
  await mkdir(resolve(path, '..'), { recursive: true })
  const lockPath = `${path}.dsh-med.lock`
  let bindingMayBeLive = false
  return withInstallStateLock(lockPath, options, async () => {
    const pathInfo = await lstat(path).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (pathInfo !== undefined && (!pathInfo.isFile() || pathInfo.isSymbolicLink())) throw new Error('global DSH patch must be a regular file')
    const existing = await readFile(path, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    })
    const { id, config, block } = mcpManagedBlock(plan, prepared)
    plan.details.managedBlockSha256 = createHash('sha256').update(block.replace(/\r\n/g, '\n').trimEnd()).digest('hex')
    const managed = locateManagedMcpBlock(existing, plan.details.serverName!)
    const managedBlockExists = managed !== undefined
    bindingMayBeLive = managedBlockExists
    const managedBlockMatches = managed !== undefined && managed.content === block.replace(/\r\n/g, '\n').trimEnd()
    const replaceManagedBlock = managed !== undefined && !managedBlockMatches && await mayReplaceOwnedMcpBlock(plan, options, managed)
    if (managedBlockExists && !managedBlockMatches && !replaceManagedBlock) throw new Error(`managed MCP block ${id} exists with different content`)
    let existingDocument: unknown
    try {
      existingDocument = parse(existing, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] }) as unknown
    } catch {
      throw new Error('global DSH patch is not valid YAML')
    }
    const identities = existingMcpIdentities(existingDocument)
    if (!managedBlockExists && identities.some(identity => identity.id?.toLowerCase() === id.toLowerCase())) throw new Error(`global DSH patch already contains id ${id}`)
    if (!managedBlockExists && identities.some(identity => identity.serverName?.toLowerCase() === plan.details.serverName!.toLowerCase())) throw new Error(`global DSH patch already contains MCP serverName ${plan.details.serverName}`)
    const next = replaceManagedBlock
      ? `${existing.slice(0, managed!.start)}${block}${existing.slice(managed!.end)}`
      : managedBlockExists ? existing : mergeGlobalMcpPatch(existing, block)
    const parsed = parse(next, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] }) as unknown
    if (!Array.isArray(parsed)) throw new Error('merged global DSH patch is not a YAML sequence')
    const mergedIdentities = existingMcpIdentities(parsed)
    if (mergedIdentities.filter(identity => identity.id?.toLowerCase() === id.toLowerCase()).length !== 1) throw new Error(`merged global DSH patch does not contain exactly one id ${id}`)
    if (mergedIdentities.filter(identity => identity.serverName?.toLowerCase() === plan.details.serverName!.toLowerCase()).length !== 1) throw new Error(`merged global DSH patch does not contain exactly one MCP serverName ${plan.details.serverName}`)
    if (plan.details.providerKind === 'remote' && startupRequested()) {
      beginStartupCheck()
      const probe = await probeRemoteMcpTools(plan.details.url!, options.fetch ?? globalThis.fetch, 30_000, remoteProbeHeaders(plan))
      prepared.tools = probe.tools
      plan.details.tools = probe.tools
      verifyMcpEntryTool(plan, probe.tools)
      completeStartupCheck(`remote-mcp-initialize-tools-list:${plan.details.url!}`)
    }
    const changed = next !== existing
    const existed = existing !== '' || await stat(path).then(() => true, () => false)
    const latestExists = await stat(path).then(() => true, () => false)
    const latest = await readFile(path, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    })
    if (latestExists !== existed || latest !== existing) throw new Error('global DSH patch changed during installation; refusing to overwrite it')
    /** 数据：写入前的挂载状态；算法：只有确认撤回绑定后才允许清理 Provider。 */
    const restorePatch = async () => {
      if (!changed) return
      if (existed) await replaceTextFile(path, existing)
      else await rm(path, {force: true})
      bindingMayBeLive = managedBlockExists
    }
    bindingMayBeLive = true
    if (changed) {
      try { await replaceTextFile(path, next) }
      catch (error) {
        const unpublished = await readIntakeFile(path, true, Number.MAX_SAFE_INTEGER).then(
          current => existed ? current?.toString() === existing : current === undefined,
          () => false,
        )
        if (unpublished) bindingMayBeLive = managedBlockExists
        throw error
      }
    }
    const cwd = resolve(options.cwd ?? process.cwd())
    let validation: Awaited<ReturnType<typeof run>>
    try {
      const dsh = plan.details.providerKind==='generated-mcp' ? await generatedMcpDsh(plan) : await dshArgv(cwd, options.dshEntry)
      const profile = safeProfile(options.mcpValidationProfile ?? options.profile)
      validation = await (options.run ?? run)([...dsh, '--profile', profile, '--dump-config'], { cwd, env: dshEnvironment(options), timeoutMs: 120_000 })
    } catch (error) {
      // 数据：刚写入的自有挂载块与原配置；算法：启动校验器抛错也回滚，若文件已被他人修改则保留新文件。
      const current = await readFile(path, 'utf8').catch(() => undefined)
      if (current !== next) throw new Error('global MCP validator threw, but the patch changed concurrently; refusing to overwrite the newer file', { cause: error })
      await restorePatch()
      throw error
    }
    if (validation.exitCode !== 0 || !containsComposedMcp(composedDshRows(validation.stdout), id, config)) {
      const current = await readFile(path, 'utf8').catch(() => undefined)
      if (current !== next) throw new Error('global MCP configuration check failed, but the patch changed concurrently; refusing to overwrite the newer file')
      const diagnostic = validation.stderr.trim() || 'expected MCP binding absent from the composed DSH Profile'
      if (changed) {
        await restorePatch()
        throw new Error(`global MCP configuration check failed and was rolled back: ${diagnostic}`)
      }
      throw new Error(`global MCP configuration check failed: ${diagnostic}`)
    }
    const afterValidation = await readFile(path, 'utf8').catch(() => undefined)
    if (afterValidation !== next) throw new Error('global DSH patch changed during configuration validation; refusing to write a receipt')
    if (afterPersist !== undefined) {
      try {
        await afterPersist(path)
      } catch (error) {
        const current = await readFile(path, 'utf8').catch(() => undefined)
        if (current !== next) throw new AggregateError([error], 'MCP receipt failed, but the patch changed concurrently; refusing to overwrite the newer file')
        await restorePatch()
        throw new AggregateError([error], 'MCP installation receipt failed and changes were rolled back')
      }
    }
    return path
  }).catch(async error => {
    if (bindingMayBeLive) throw error
    if (prepared.createdProvider !== undefined) await rm(prepared.createdProvider, { recursive: true, force: true })
    await restoreMcpToolSelection(selectionState)
    throw error
  })
}

async function installMcp(plan: InstallPlan, options: InstallOptions, afterPersist?: (path: string) => Promise<void>): Promise<string> {
  const providerPath = plan.details.providerPath
  if (providerPath === undefined) return await installMcpUnderProviderLock(plan, options, afterPersist)
  await mkdir(resolve(providerPath, '..'), { recursive: true })
  const lockPath = `${providerPath}.dsh-med.lock`
  return withInstallStateLock(lockPath, options, async () => {
    return await installMcpUnderProviderLock(plan, options, afterPersist)
  })
}

async function prepareGithubCargoCli(plan: InstallPlan, options: InstallOptions): Promise<string> {
  const provider = plan.details.providerPath!
  const runner = options.run ?? run
  const binName = plan.details.bin ?? plan.details.packageName!
  const existing = await lstat(provider).catch(() => undefined)
  if (existing !== undefined) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('github-cargo provider target is not a safe directory')
    return locateCargoBin(provider, binName)
  }
  const stagingRoot = join(dshHome(options), 'dsh-med', 'staging')
  await mkdir(stagingRoot, { recursive: true })
  const staging = await mkdtemp(join(stagingRoot, 'github-cargo-'))
  try {
    const sourceFetch = join(staging, 'source-fetch')
    const prepared = join(staging, 'provider')
    await mkdir(sourceFetch)
    await mkdir(prepared)
    await checkoutPinnedGithubSource(plan, sourceFetch, runner)
    const selected = join(sourceFetch, 'selected')
    const preferred = plan.details.subpath === undefined || plan.details.subpath === '.' ? selected : join(selected, plan.details.subpath)
    const crate = (await lstat(join(preferred, 'Cargo.toml')).catch(() => undefined))?.isFile() === true
      ? preferred
      : (await lstat(join(selected, 'Cargo.toml')).catch(() => undefined))?.isFile() === true
        ? selected
        : preferred
    const policy = reviewedCargoPolicy(plan.details.repository ?? '', plan.revision ?? '', plan.details.packageName ?? '', binName)
    for (const patch of policy.patches) {
      const path = join(crate, patch.path)
      let content = await readFile(path, 'utf8')
      if (createHash('sha256').update(content).digest('hex') !== patch.sha256) {
        throw new Error('reviewed Cargo source repair differs from its pinned source')
      }
      for (const change of patch.changes) {
        if (content.split(change.from).length !== 2) throw new Error('reviewed Cargo source repair has an ambiguous target')
        content = content.replace(change.from, change.to)
      }
      await writeFile(path, content, 'utf8')
    }
    const lock = await lstat(join(crate, 'Cargo.lock')).catch(() => lstat(join(selected, 'Cargo.lock')).catch(() => undefined))
    const cargo = await sourceCargoExecutable() ?? (process.platform === 'win32' ? 'cargo.exe' : 'cargo')
    const baseEnv = providerEnvironment()
    const cargoDir = dirname(cargo)
    const cargoEnv: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(cargoDir && cargoDir !== '.' ? { PATH: baseEnv.PATH ? `${cargoDir}${delimiter}${baseEnv.PATH}` : cargoDir } : {}),
      CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(staging, 'target'),
    }
    const installed = await runner(
      [cargo, 'install', '--path', crate, ...[binName, ...policy.companions].flatMap(bin => ['--bin', bin]), '--root', prepared, '--force', ...(lock?.isFile() === true ? ['--locked'] : [])],
      { cwd: crate, env: cargoEnv, timeoutMs: 1_800_000 },
    )
    if (installed.exitCode !== 0) throw new Error(`github-cargo installation failed: ${installed.stderr.trim() || installed.stdout.trim()}`)
    await mkdir(resolve(provider, '..'), { recursive: true })
    await publishPreparedDirectory(prepared, provider)
    const target = await locateCargoBin(provider, binName)
    await writeFile(join(provider, 'dsh-med-receipt.json'), `${JSON.stringify({ schemaVersion: 1, kind: 'github-cargo-cli', packageName: plan.details.packageName, version: plan.details.version, repository: plan.details.repository, revision: plan.revision, bin: binName, companions: policy.companions, sourceRepairs: policy.patches }, null, 2)}\n`, 'utf8')
    return target
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }).catch(() => undefined)
  }
}

async function installCliPrepared(plan: InstallPlan, options: InstallOptions, persist: (target: string) => Promise<void>): Promise<string> {
  const activate = (target: string, launch?: {command: string; args: string[]}, disablePythonBytecode = false) =>
    activateCli(plan, target, options, () => persist(target), launch, disablePythonBytecode)
  if (plan.details.providerKind === 'generated-python') {
    const {target,command,args}=await prepareGeneratedPython(plan,options)
    await activate(target,{command,args},true)
    return target
  }
  if (plan.details.providerKind === 'github-npm') {
    const prepared = await prepareGithubNpmMcp(plan, options)
    const target = prepared.args.at(-1)
    if (prepared.command === undefined || target === undefined || !await isSafeRegularFile(target)) throw new Error('github-npm CLI entrypoint is missing')
    await smokeSourceCli(plan, prepared.command, prepared.args, options)
    await activate(target, { command: prepared.command, args: prepared.args })
    return target
  }
  if (plan.details.providerKind === 'github-pypi') {
    const prepared = await prepareGithubPypiMcp(plan, options)
    if (prepared.command === undefined) throw new Error('github-pypi CLI entrypoint is missing')
    await completeSourcePythonCliPackage(plan, prepared.command, options)
    await smokeSourceCli(plan, prepared.command, prepared.args, options)
    const launch = await persistSourceCliLaunch(plan, prepared.command, prepared.args)
    await activate(prepared.command, launch)
    return prepared.command
  }
  if (plan.details.providerKind === 'github-cargo') {
    const target = await prepareGithubCargoCli(plan, options)
    await smokeSourceCli(plan, target, [], options)
    await activate(target)
    return target
  }
  const target = plan.details.providerKind === 'pypi-cli'
    ? await preparePypiCli(plan, options)
    : plan.details.providerKind === 'npm'
      ? await prepareNpmCli(plan, options)
      : await prepareFixedCli(plan, options)
  const httpLaunch = plan.details.providerKind === 'pypi-cli' ? pythonHttpCliLaunch(venvPython(plan.details.providerPath!), plan.details) : undefined
  await activate(target, httpLaunch, plan.details.providerKind === 'pypi-cli')
  return target
}

async function installCli(plan: InstallPlan, options: InstallOptions, persist: (target: string) => Promise<void>): Promise<string> {
  const lockPath = `${plan.details.providerPath!}.dsh-med.lock`
  await mkdir(resolve(lockPath, '..'), { recursive: true })
  return withInstallStateLock(lockPath, options, async () => {
    const providerExisted = await lstat(plan.details.providerPath!).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    let receiptFailed = false
    try {
      return await installCliPrepared(plan, options, async target => {
        try { await persist(target) }
        catch (error) { receiptFailed = true; throw error }
      })
    } catch (error) {
      if (error instanceof CliActivationRollbackError) throw error
      if (providerExisted === undefined) {
        sourceCliPackageRollbackPending(plan.details.providerPath!)
        await rm(plan.details.providerPath!, { recursive: true, force: true })
        sourceCliPackageRolledBack(plan.details.providerPath!)
      }
      if (receiptFailed) throw new AggregateError([error], 'CLI installation receipt failed and its changes were rolled back', {cause: error})
      throw error
    }
  })
}

/** Install reviewed HTTP/library source packages without registering a fictitious server. */
async function installConfiguredSourcePackage(plan: InstallPlan, options: InstallOptions): Promise<string | undefined> {
  const policy = configuredSourcePackagePolicy(plan)
  if (policy === undefined || options.verificationMode !== 'installation') return undefined
  if (plan.requiresAllowUnreviewed && options.allowUnreviewed !== true) {
    throw new Error('this component is not in the reviewed catalog; repeat with --allow-unreviewed to install its source package')
  }
  const context = installExecution.getStore()!
  context.failureStage = 'installation'
  const root = join(dshHome(options), 'dsh-med', 'package-checks')
  await mkdir(root, { recursive: true })
  const staging = await mkdtemp(join(root, 'source-'))
  const runner = options.run ?? run
  const commands: Array<{ argv: string[]; cwd: string; exitCode: number; stdout: string; stderr: string }> = []
  const commandLog = join(staging, 'package-commands.json')
  const execute = async (argv: string[], cwd: string) => {
    const result = await runner(argv, { cwd, env: providerEnvironment(), timeoutMs: 600_000 })
    commands.push({ argv, cwd, ...result })
    await writeFile(commandLog, JSON.stringify(commands, null, 2) + '\n')
    if (result.exitCode !== 0) throw new Error(`source-package-installation failed (${basename(argv[0]!)}): ${result.stderr.trim()}\n${result.stdout.trim()}`)
    return result
  }
  try {
    // FHIR is a real workspace: retain its local package closure and upstream lock.
    const sourcePlan = policy.manager === 'pnpm-workspace'
      ? { ...plan, details: { ...plan.details, sourcePaths: ['.'] } } : plan
    await checkoutPinnedGithubSource(sourcePlan, staging, runner)
    const selected = join(staging, 'selected')
    const verifySources = async () => {
      for (const [path, expected] of Object.entries(policy.evidence)) {
        const file = join(selected, path)
        if (!await isSafeRegularFile(file) || createHash('sha256').update(await readFile(file)).digest('hex') !== expected) {
          throw new Error(`configured-source-package evidence differs from its fixed source: ${path}`)
        }
      }
    }
    await verifySources()
    const work = resolve(selected, plan.details.subpath ?? '.')
    if (policy.manager === 'python') {
      const manifest = await readFile(join(selected, policy.manifest), 'utf8')
      const base = await pythonCommand(runner, staging, undefined, projectRequiresPython(manifest))
      await execute([...base, '-m', 'venv', '--copies', join(staging, 'venv')], staging)
      const python = venvPython(staging)
      await ensureVenvPip(python, runner, staging)
      // Use the original project requirements, including the complete dependency closure.
      await execute(venvPipCommand(python, ['install', '--disable-pip-version-check', '--no-input', '--report', join(staging, 'pip-install-report.json'), work]), staging)
      await execute(venvPipCommand(python, ['check', '--disable-pip-version-check']), staging)
      const version = await execute([python, '-I', '-c', 'import importlib.metadata,sys;print(importlib.metadata.version(sys.argv[1]))', plan.details.packageName!], staging)
      if (version.stdout.trim() !== plan.details.version) throw new Error('installed configured Python package version differs from the fixed source')
    } else {
      const manifest = JSON.parse(await readFile(join(selected, policy.manifest), 'utf8')) as { name?: string; version?: string }
      if (manifest.name !== plan.details.packageName || manifest.version !== plan.details.version) throw new Error('configured Node source identity differs from the plan')
      const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
      if (policy.manager === 'pnpm-workspace') {
        await execute([pnpm, '--version'], selected)
        await execute([pnpm, '--filter', plan.details.packageName! + '...', 'install', '--ignore-scripts', '--frozen-lockfile'], selected)
        await execute([pnpm, '--filter', plan.details.packageName! + '...', '--recursive', 'run', 'build'], selected)
      } else if (policy.manager === 'pnpm') {
        await execute([pnpm, '--version'], work)
        await execute([pnpm, 'install', '--ignore-scripts', '--frozen-lockfile'], work)
      } else if (policy.manager === 'bun') {
        // QA-only pinned package manager; never changes the selected provider version.
        const bun = npmArgv('exec', '--yes', '--package=bun@1.4.3', '--', 'bun')
        await execute([...bun, '--version'], work)
        await execute([...bun, 'install', '--ignore-scripts', '--frozen-lockfile'], work)
      } else {
        await execute(npmArgv('ci', '--ignore-scripts', '--no-audit', '--no-fund'), work)
        if (policy.build === true) await execute(npmArgv('run', 'build'), work)
      }
      if (!await lstat(join(work, 'node_modules')).then(stat => stat.isDirectory()).catch(() => false)) throw new Error('package manager completed without the selected dependency directory')
    }
    // The installer may not silently refresh the source manifest or upstream locks.
    await verifySources()
    const receiptPath = join(staging, 'package-check-receipt.json')
    await writeFile(receiptPath, JSON.stringify({ schemaVersion: 1, kind: 'configured-source-package-check',
      requestedSource: plan.requestedSource, resolvedSource: plan.resolvedSource, repository: plan.details.repository,
      revision: plan.revision, packageName: plan.details.packageName, version: plan.details.version,
      policy, commandLog, installedPath: work, platform: `${process.platform}-${process.arch}`,
      checkedAt: new Date().toISOString(), sourceDeclarationsPreserved: true, lifecycleScriptsSkipped: policy.manager !== 'python',
      applicationBuild: policy.build === true ? 'passed' : 'unverified',
      activation: 'configure', startup: 'unverified', business: 'unverified' }, null, 2) + '\n')
    context.configuredPackage = { installedPath: work, observation: { status: 'passed', evidence: [receiptPath, commandLog, work],
      reason: 'The fixed source package and its declared dependencies installed; MCP registration and service startup remain separate.' } }
    context.failureStage = 'activation'
    return work
  } catch (error) {
    await writeFile(join(staging, 'package-check-failure.txt'), error instanceof Error ? error.stack ?? error.message : String(error))
    throw error
  }
}

/** Install files and activation separately from optional startup verification. */
export async function installComponent(input: string, options: InstallOptions = {}): Promise<InstallOutcome> {
  const install = () => installExecution.run({ mode: options.verificationMode ?? 'startup', startupEvidence: [] }, async () => {
    try {
      const outcome = await installComponentPrepared(input, options)
      if (outcome.status === 'installed') reportProgress(options, 'verify', 'record the verified installation')
      const environmentEvidence: string[] = []
      let environment = outcome.verificationEvidence?.[0]?.environment
      if (environment === undefined && outcome.status === 'installed' && outcome.plan.type === 'cli') {
        try {
          environment = await captureInstallationEnvironment(outcome.plan, options, 'passed', environmentEvidence)
        } catch (error) {
          addInstallationEvidenceWarning(outcome.plan, error)
        }
      }
      const stages = createInstallStageReport(outcome.plan, {
        mode: options.verificationMode ?? 'startup', status: outcome.status,
        ...(outcome.installationId === undefined ? {} : { installationId: outcome.installationId,
          receiptPath: join(dshHome(options), 'dsh-med', 'receipts', `${outcome.installationId}.json`) }),
        ...(outcome.installedPath === undefined ? {} : { installedPath: outcome.installedPath }),
        ...(environment === undefined ? {} : { environment }),
        ...(outcome.error === undefined ? {} : { failure: outcome.error }),
        ...(installExecution.getStore()?.failureStage === undefined ? {} : { failureStage: installExecution.getStore()!.failureStage! }),
        ...(installExecution.getStore()?.cliPackage === undefined ? {} : { installedPath: installExecution.getStore()!.cliPackage!.installedPath }),
        ...(installExecution.getStore()?.configuredPackage === undefined ? {} : { installedPath: installExecution.getStore()!.configuredPackage!.installedPath }),
        ...(['cli', 'mcp'].includes(outcome.plan.type) ? { observations: {
          ...(installExecution.getStore()?.cliPackage === undefined ? {} : { installation: installExecution.getStore()!.cliPackage!.observation }),
          ...(installExecution.getStore()?.configuredPackage === undefined ? {} : { installation: installExecution.getStore()!.configuredPackage!.observation }),
          startup: installExecution.getStore()!.startupEvidence.length > 0
          ? { status: 'passed' as const, evidence: [...installExecution.getStore()!.startupEvidence] }
          : { status: 'unverified' as const, evidence: [] } } } : {}),
      })
      stages.installation.evidence.push(...environmentEvidence)
      await emitInstallStages(stages, outcome.plan, options)
      return { ...outcome, stages }
    } catch (error) {
      const plan = installExecution.getStore()?.plan
      if (plan !== undefined) {
        const platformDiagnostic = diagnoseReviewedNativeWindowsPythonFailure(plan, error)
        if (platformDiagnostic !== undefined && error instanceof Error) {
          plan.details.unsupportedReason = platformDiagnostic
          error.message = `${platformDiagnostic}\nOriginal installer error: ${error.message}`
        }
        const stages = createInstallStageReport(plan, { mode: options.verificationMode ?? 'startup',
          status: isInstallationTimeout(error) ? 'timeout' : 'failed', failure: error,
          ...(installExecution.getStore()?.failureStage === undefined ? {} : { failureStage: installExecution.getStore()!.failureStage! }),
          ...(installExecution.getStore()?.cliPackage === undefined ? {} : { installedPath: installExecution.getStore()!.cliPackage!.installedPath }),
          observations: {
            ...(installExecution.getStore()?.cliPackage === undefined ? {} : { installation: installExecution.getStore()!.cliPackage!.observation }),
            startup: installExecution.getStore()!.startupEvidence.length > 0
              ? { status: 'passed', evidence: [...installExecution.getStore()!.startupEvidence] }
              : { status: 'unverified', evidence: [] },
          } })
        if (error instanceof Error) Object.assign(error, { plan, stages })
        await emitInstallStages(stages, plan, options)
      }
      throw error
    }
  })
  return options.dryRun === true ? await install() : await withProcessDeadline(options.budgetMs ?? 30 * 60_000, install)
}

function addInstallationEvidenceWarning(plan: InstallPlan, error: unknown): void {
  const warning = `Installation completed but current-environment verification evidence is incomplete: ${error instanceof Error ? error.message : String(error)}`
  if (!plan.warnings.includes(warning)) plan.warnings.push(warning)
}

/** Install a previously resolved plan. Dry-run never mutates the DSH home. */
async function installComponentPrepared(input: string, options: InstallOptions = {}): Promise<InstallOutcome> {
  if (!options.dryRun) reportProgress(options, 'resolve', 'resolve the exact component distribution')
  let plan = await planInstall(input, options)
  if (plan.type === 'mcp' && options.catalogMcpTool !== undefined) {
    const registryTool = isOmicverseRegistryPlan(plan) && isOmicverseRegistryTool(options.catalogMcpTool)
      && plan.details.expectedTool === options.catalogMcpTool
    const fhirTool = isFhirDslPlan(plan) && isFhirDslTool(options.catalogMcpTool)
      && plan.details.expectedTool === options.catalogMcpTool
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(options.catalogMcpTool) && !registryTool && !fhirTool) throw new Error('Invalid catalog MCP tool identity')
    plan.details.catalogMcpTool = options.catalogMcpTool
  }
  // 数据：调用方选择的正式 Entry；算法：重新核对三层证据及固定来源，不能仅凭传入的 trust 绕过审阅。
  if (options.entryTrust === 'formal' && /^user-(?:skill|plugin|mcp):/.test(input)) {
    const {loadUserInventory}=await import('../../catalog/user-inventory.js')
    const {isFormalAdmission}=await import('../../catalog/formal-inventory.js')
    const row=(await loadUserInventory()).entries.find(row=>row.entry.install?.source===input)
    if(row&&isFormalAdmission(row))plan={...plan,requiresAllowUnreviewed:false}
  }
  if (options.entryTrust === 'candidate' && !plan.requiresAllowUnreviewed) {
    plan = { ...plan, verification: 'provider-metadata', requiresAllowUnreviewed: true, ...(plan.installability === 'ready' ? { installability: 'inspect' as const } : {}) }
  }
  const localInstallOnly = !startupRequested() && plan.type !== 'dsh-plugin' && plan.details.providerKind !== 'remote'
  const deepResearch = plan.details.sourceEntrypointKind === DEEP_RESEARCH_MCP.connection
  // Creator dry-runs a preparation before it reads its locally saved endpoint.
  const deferredEndpoint = deepResearch && options.dryRun === true && !startupRequested()
  const optIn = plan.details.mcpToolOptInEnv
  const localData = reviewedToolUniverseDataPlan(plan)
  const missingRequiredEnv = localInstallOnly || deferredEndpoint ? [] : (plan.details.requiredEnvRefs ?? []).filter(name => {
    const value = process.env[name]
    if (deepResearch && name === DEEP_RESEARCH_MCP.endpointEnv) return plan.details.url === undefined
    if (localData?.id === toolUniverseExpert.id && name === toolUniverseExpert.portEnvironment) return !validToolUniverseExpertPort(value)
    if (localData?.id === toolUniverseChrombpnet.id && name === toolUniverseChrombpnet.modelEnvironment) {
      return !validToolUniverseChrombpnetModelPath(value)
    }
    if (localData !== undefined && Object.hasOwn(localData.directories, name)) return !isAbsolute(value?.trim() ?? '')
    if (optIn === name) return !mcpToolOptInEnabled(optIn, value)
    if (optIn === MEDICAL_TERMINOLOGIES_SNOMED.env && name === MEDICAL_TERMINOLOGIES_SNOMED.urlEnv) return !isSnowstormBaseUrl(value)
    return !value?.trim()
  })
  const fulltextEnv = PANCREPAL_PUBMED_FULLTEXT.env
  const requestedFulltextMode = process.env[fulltextEnv]
  if (!localInstallOnly && optIn === fulltextEnv && requestedFulltextMode
    && !mcpToolOptInEnabled(fulltextEnv, requestedFulltextMode) && !missingRequiredEnv.includes(fulltextEnv)) {
    missingRequiredEnv.push(fulltextEnv)
  }
  if (reviewedMultiomicsRequiresR(plan)) {
    plan.details.runtimeRequirements = ['R']
    plan.warnings.push('This pinned Multiomics manifest depends on rpy2 on non-Windows platforms. Building it from source requires local R and its development files.')
  }
  installExecution.getStore()!.plan = plan
  if (missingRequiredEnv.length > 0) plan = { ...plan, installability: 'configure' }
  if (options.dryRun === true) return { status: 'planned', plan }
  if (missingRequiredEnv.length > 0) return { status: 'configure', plan, envRefs: missingRequiredEnv, missingRequiredEnvRefs: missingRequiredEnv, error: `installation requires configuration: ${missingRequiredEnv.join(', ')}` }
  if (plan.installability === 'configure') {
    const packagePath = await installConfiguredSourcePackage(plan, options)
    const envRefs = [...(plan.details.envRefs ?? []), ...(plan.details.requiredHeaders ?? []), ...(plan.details.requiredQueryParameters ?? [])]
    return { status: 'configure', plan, envRefs, ...(packagePath === undefined ? {} : { installedPath: packagePath }), ...(plan.details.requiredArgs === undefined ? {} : { requiredArgs: plan.details.requiredArgs }), error: plan.details.sourceEntrypointKind === 'http-service-app'
      ? 'HTTP MCP application needs deployment and the actual /api/mcp service URL before connection; no standalone npm or stdio command is declared'
      : plan.details.transport === 'http' && plan.details.requiredArgs?.includes('endpoint_url')
      ? `installation requires configuration: endpoint_url (deploy the HTTP MCP service); ${plan.warnings.join('; ')}${envRefs.length === 0 ? '' : `; forwarded environment references, not proof that every tool requires them: ${envRefs.join(', ')}`}`
      : envRefs.length > 0
      ? `installation requires configuration: ${envRefs.join(', ')}`
      : `installation requires configuration: ${plan.warnings.join('; ') || 'inspect the installation plan'}` }
  }
  if (plan.installability === 'unsupported') throw new Error(plan.details.unsupportedReason ?? 'this component is not installable on the current platform')
  if (plan.requiresAllowUnreviewed && options.allowUnreviewed !== true) {
    throw new Error('this component is not in the reviewed catalog; inspect the dry-run plan, then repeat with --allow-unreviewed to install it')
  }
  const id = installationId(plan)
  const receiptPath = join(dshHome(options), 'dsh-med', 'receipts', `${id}.json`)
  return withInstallStateLock(installationStatePath(plan,options), options, () => installWithReceipt(plan, options, id, receiptPath))
}

/** 数据：已经解析的计划和回执身份；算法：在同一回执锁内执行安装、回滚与落盘。 */
async function installWithReceipt(plan: InstallPlan, options: InstallOptions, id: string, receiptPath: string): Promise<InstallOutcome> {
  const receiptBefore = await lstat(receiptPath).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (receiptBefore !== undefined && (!receiptBefore.isFile() || receiptBefore.isSymbolicLink())) throw new Error(`installation receipt is unsafe: ${id}`)
  const previous = receiptBefore === undefined ? undefined : (await readInstallationReceipt(id, options)).receipt.plan
  let installedPath: string
  let receiptWritten = false
  let persistedId = id
  try {
    // Planning rejection is unattempted. Once the installer executes, a package
    // failure must remain distinct from activation/startup failure and success.
    installExecution.getStore()!.failureStage = 'installation'
    reportProgress(options, 'prepare', 'prepare the component installation')
    if (plan.details.providerKind === 'generated-plugin') installedPath = await installGeneratedPlugin(plan, options, id)
    else if (plan.type === 'skill') installedPath = await installSkill(plan, options)
    else {
      const persist = async (path: string) => {
        persistedId = await writeReceipt(dshHome(options), plan, path)
        receiptWritten = true
      }
      if (plan.type === 'dsh-plugin') installedPath = await installPlugin(plan, options, previous, persist)
      else installedPath = plan.type === 'mcp' ? await installMcp(plan, options, persist) : await installCli(plan, options, persist)
    }
  } catch (error) {
    if (error instanceof ConfigureRequiredError) {
      return {
        status: 'configure',
        plan: { ...plan, installability: 'configure', details: { ...plan.details, envRefs: error.envRefs } },
        envRefs: error.envRefs,
        requiredArgs: error.requiredArgs,
        error: error.message,
      }
    }
    if (isSkillSizeLimitError(error)) {
      return {
        status: 'configure',
        error: error instanceof Error ? error.message : String(error),
        plan: {
          ...plan,
          installability: 'configure',
          warnings: [...plan.warnings, 'Skill exceeds the install file-count or size guardrail; select a smaller Skill directory.'],
        },
      }
    }
    const missingR = diagnoseReviewedMultiomicsMissingR(plan, error)
    if (missingR !== undefined) {
      return { status: 'configure', error: missingR, plan: { ...plan, installability: 'configure' } }
    }
    if (isConfigureFailure(error, plan.details.envRefs ?? [])) {
      const envRefs = configureEnvNames(error, plan.details.envRefs ?? [])
      return {
        status: 'configure',
        plan: { ...plan, installability: 'configure', details: { ...plan.details, ...(envRefs.length === 0 ? {} : { envRefs }) } },
        ...(envRefs.length === 0 ? {} : { envRefs }),
        requiredArgs: missingRequiredArgs(error),
        error: error instanceof Error ? error.message : String(error),
      }
    }
    try {
      const failureStage = installExecution.getStore()?.failureStage
      await recordInstallationEvidence(plan, options, isInstallationTimeout(error) ? 'timeout' : 'failed', failureStage === undefined ? {} : { failureStage })
    } catch (evidenceError) {
      plan.warnings.push(`Verification evidence could not be saved: ${evidenceError instanceof Error ? evidenceError.message : String(evidenceError)}`)
    }
    throw error
  }
  if (!receiptWritten) {
    try {
      persistedId = await writeReceipt(dshHome(options), plan, installedPath)
    } catch (receiptError) {
      if (receiptBefore === undefined) {
        try {
          await withProcessRecovery(() => rollbackUnreceiptedInstallation({ schemaVersion: 2, installationId: id, plan, installedPath }, options))
        } catch (rollbackError) {
          throw new AggregateError([receiptError, rollbackError], 'installation receipt failed and the newly installed component could not be fully rolled back')
        }
        throw new AggregateError([receiptError], 'installation receipt failed and the newly installed component was rolled back')
      }
      throw receiptError
    }
  }
  const tools = plan.type === 'mcp' ? plan.details.tools : undefined
  let verificationEvidence: RuntimeEvidenceRecord[] = []
  try {
    const persistedReceiptPath = join(dshHome(options), 'dsh-med', 'receipts', `${persistedId}.json`)
    verificationEvidence = await recordInstallationEvidence(plan, options, 'passed', { installedPath, receiptPath: persistedReceiptPath, ...(tools === undefined ? {} : { tools }) })
  } catch (evidenceError) {
    addInstallationEvidenceWarning(plan, evidenceError)
  }
  return { status: 'installed', plan, installationId: persistedId, installedPath, verificationEvidence, ...(tools === undefined ? {} : { tools }) }
}

async function rollbackUnreceiptedInstallation(receipt: InstallationReceipt, options: InstallOptions): Promise<void> {
  const { plan } = receipt
  if (plan.details.providerKind === 'generated-plugin') return removeGeneratedPlugin(plan, receipt.installedPath, receipt.installationId)
  if (plan.type === 'dsh-plugin') {
    if (typeof plan.details.packageName !== 'string') throw new Error('Plugin rollback has no package identity')
    await removeProfilePackage(plan, plan.details.packageName, options)
    return
  }
  if (plan.type === 'skill') {
    await assertOwnedPath(join(dshHome(options), 'skills'), receipt.installedPath, 'Skill rollback')
    const marker = JSON.parse(await readFile(join(receipt.installedPath, '.dsh-med-owner.json'), 'utf8')) as Record<string, unknown>
    if (marker.installationId !== receipt.installationId || marker.source !== plan.resolvedSource) throw new Error('Skill rollback ownership marker is invalid')
    await rm(receipt.installedPath, { recursive: true })
    return
  }
  throw new Error(`unsupported installation receipt rollback: ${plan.type}`)
}

/** Remove exactly one receipt-owned installation without resolving its source again. */
async function uninstallComponentUnderLock(id: string, options: InstallOptions): Promise<UninstallOutcome> {
  const { receipt, path: receiptPath } = await readInstallationReceipt(id, options)
  const { plan } = receipt
  const actions = plan.type === 'mcp'
    ? ['remove the exact managed MCP configuration block', 'remove its isolated provider if owned']
    : plan.type === 'skill'
      ? ['remove the receipt-owned Skill directory']
      : plan.type === 'cli'
        ? ['deactivate the exact receipt-owned managed command', 'remove the receipt-owned isolated CLI provider']
        : ['remove the exact DSH Profile package']
  if (options.dryRun === true) return { status: 'planned', installationId: id, type: plan.type, actions }
  if (plan.details.providerKind === 'generated-plugin') {
    const expected = join(dshHome(options), 'profiles', safeProfile(plan.profile), 'node_modules', plan.details.packageName!)
    if (receipt.installedPath !== expected) throw new Error('generated Plugin receipt escaped Profile')
    await removeGeneratedPlugin(plan, receipt.installedPath, id)
  } else if (plan.type === 'dsh-plugin') {
    if (resolve(receipt.installedPath) !== resolve(join(dshHome(options), 'profiles', safeProfile(plan.profile)))) throw new Error('Plugin receipt points to an unexpected profile')
    if (typeof plan.details.packageName !== 'string') throw new Error('Plugin receipt has no package identity')
    await removeProfilePackage(plan, plan.details.packageName, options)
  } else if (plan.type === 'skill') {
    if (resolve(receipt.installedPath) !== resolve(plan.destination ?? '')) throw new Error('Skill receipt path is inconsistent')
    if (await lstat(receipt.installedPath).catch(() => undefined) !== undefined) {
      await assertOwnedPath(join(dshHome(options), 'skills'), receipt.installedPath, 'Skill')
      const marker = JSON.parse(await readFile(join(receipt.installedPath, '.dsh-med-owner.json'), 'utf8')) as Record<string, unknown>
      if (marker.installationId !== id || marker.source !== plan.resolvedSource) throw new Error('Skill ownership marker does not match its receipt')
      await rm(receipt.installedPath, { recursive: true })
    }
  } else if (plan.type === 'mcp') {
    const providerExists = plan.details.providerPath === undefined ? false : await lstat(plan.details.providerPath).catch(() => undefined) !== undefined
    if (plan.details.providerPath !== undefined && providerExists) {
      const { providerPath, providerKind } = plan.details
      await assertOwnedPath(join(dshHome(options), 'dsh-med', 'providers', 'mcp'), providerPath, 'MCP provider')
      if (providerKind === 'github-npm' || providerKind === 'github-pypi') await verifyGithubSourcePackageReceipt(providerPath, plan)
      else if (providerKind === 'github-python') await verifyGithubPythonReceipt(providerPath, plan)
      else await verifyProviderReceipt(providerPath, plan, providerKind === 'npm' ? 'npm-mcp' : 'pypi-mcp')
    }
    await removeMcpConfiguration(plan, options)
    await removeMcpToolSelection(plan, options)
    if (plan.details.providerPath !== undefined && providerExists) {
      await rm(plan.details.providerPath, { recursive: true })
    }
  } else {
    if (typeof plan.details.providerId !== 'string') throw new Error('CLI receipt has no provider identity')
    const owned = await inspectCliOwnedFiles(receipt, options)
    await deactivateCli(plan, options)
    await removeCliOwnedFiles(owned)
  }
  await rm(receiptPath)
  return { status: 'uninstalled', installationId: id, type: plan.type, actions }
}

/** Serialize uninstall of one receipt so partial failures remain safely retryable. */
export async function uninstallComponent(id: string, options: InstallOptions = {}): Promise<UninstallOutcome> {
  if (!/^(?:dsh-plugin|skill|mcp|cli)-[a-f0-9]{24}$/.test(id)) throw new Error('installation id has an invalid format')
  const receiptPath = join(dshHome(options), 'dsh-med', 'receipts', `${id}.json`)
  await assertOwnedPath(dshHome(options), resolve(receiptPath, '..'), 'installation receipt directory')
  if (options.dryRun === true) return uninstallComponentUnderLock(id, options)
  const {receipt} = await readInstallationReceipt(id,options)
  return withInstallStateLock(installationStatePath(receipt.plan,options), options, () =>
    withInstallStateLock(receiptPath+'.lock', options, () => uninstallComponentUnderLock(id,options)))
}
