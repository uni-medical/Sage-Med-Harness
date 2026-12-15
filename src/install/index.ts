// LOCKED: false

// Facade: the installer lives under ./install/, split by concern. The public surface below is
// unchanged — every existing `from './index.js'` import keeps working.

export type { InstallOptions, InstallProgressEvent, RemoteMcpLookup, RemoteMcpHeaderBinding, InstallPlan, InstallPlanDetails, InstallOutcome, UninstallOutcome, InstalledComponentRow, InstalledComponentsReport } from './types.js'
export { SourcePackageMissingError } from './types.js'
export { dshHome, omitExportedSourceLinks, readVerifiedSourceBlob, TOOLUNIVERSE_FASTMCP_PIN, declaredProjectReadme, safeRelativeSourcePaths, localUnitPathAliases, toolUniverseDependencyRequirements, listInstalledComponents } from './shared.js'
export { validateResolvedPythonWheels, envGroupBaseVenv, isFastMcpIncompatibility, isStandaloneFastMcpFailure, fastMcpStandalonePinForError, preferredPythonRetry, relaxNumpyPinForCurrentPython, mentionedPythonExtras, withPythonExtras, pyprojectProjectIdentity, pyprojectConsoleScripts, pyprojectDependencySpecs, pyprojectOptionalSpecs, missingPythonModuleSpec, dropUnavailablePythonDependencies, unavailablePythonDependencyNames, pythonCompatibilityConstraints, legacyFastMcpResolutionRequirements, sourceFastMcpConstraints, pythonProxyRequirements, requiresModernStandaloneFastMcp, siblingPythonInstallTargets, pydanticAiPinForError, relaxPydanticAiMajor2Pin, isPythonProjectListing, pythonConsoleLaunch, pythonModuleLaunch } from './python.js'
export { parseSourceExportTree, resolveGithubRelativePath, inspectGithubLocalUnits, githubSourceArchivePaths, githubCheckoutArchivePaths, safeGithubArchivePath, pinLockedGithubDependencies, githubNpmEntrypointCandidates } from './github.js'
export { mcpSubcommandFromUsage, isOfficialMcpDistInfo, declaredMcpPins, ensureLegacyFastMcp, mergeGlobalMcpPatch } from './mcp.js'
export { selectDeclaredCommand, cargoPackageIdentity, pnpmBlockedBuildKeys, mergePnpmAllowBuilds } from './cli.js'
export { isSkillManifestName, skillDirectoryName, assertRegularSkillGitExport, sourceTreeHasInstallManifest } from './skill.js'
export { normalizeSkillManifest } from './skill-manifest.js'
export { safeSkillSourcePath } from './skill-source-paths.js'
export { providerTreeIntegrity } from './shared.js'
export { planInstall, installComponent, uninstallComponent } from './orchestrate.js'
export type {
  BuildEntryInstallOptionsInput,
  BuiltEntryInstallCall,
  ContractCheckContext,
  ContractCheckResult,
  StagedInstallAndVerifyOptions,
  StagedInstallAndVerifyResult,
  VerifiedDiskReceipt,
} from '../cli/install-execution.js'
export {
  assertSecretFreeInstallSource,
  buildEntryInstallOptions,
  buildInstallQaObservation,
  findMissingRequiredEnvRefs,
  isLocalPackageInstallSource,
  isTransientInstallFailure,
  parseRemoteHeaderBindings,
  readEntryChecks,
  readVerifiedDiskReceipt,
  redactInstallDiagnostic,
  resolveCatalogMcpToolName,
  runStagedInstallAndVerify,
  shouldDeferCredentialGatedStartup,
  toInstallStageStatus,
  withInstallSandbox,
} from '../cli/install-execution.js'
