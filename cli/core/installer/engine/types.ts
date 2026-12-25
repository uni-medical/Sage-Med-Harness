// LOCKED: false

import type {GeneratedPythonArtifact} from '../../../commands/create/generated-python-install.js'
import { type GeneratedSkillArtifact } from '../../../commands/create/generated-skill-install.js'
import { type GeneratedPluginArtifact } from '../../../commands/create/generated-plugin-install.js'
import { type GeneratedMcpArtifact } from '../../../commands/create/generated-mcp-install.js'
import { resolve } from 'node:path'
import { type SourceFallbackPin } from './source-fallback.js'
import type { ComponentType, Installability, InstallStageReport } from '../../catalog/marketplace-types.js'
import { run } from '../../shared/process.js'
import { type SkillMaterializationEvidence } from './skill-source-paths.js'
import type { RuntimeEvidenceRecord } from './runtime-evidence.js'
import type { McpToolOptInEnv } from './mcp-source-entrypoints.js'

// Per-install context keeps concurrent verification scopes independent.
export interface InstallExecutionContext {
  mode: 'installation' | 'startup'
  plan?: InstallPlan
  startupEvidence: string[]
  failureStage?: 'installation' | 'activation' | 'startup'
  cliPackage?: { installedPath: string; providerPath: string; observation: InstallStageReport['installation'] }
  configuredPackage?: { installedPath: string; observation: InstallStageReport['installation'] }
}

export interface InstallOptions {
  /** Frozen generated Skill materials; enables installation in another Harness without sharing the source inventory. */
  generatedPythonArtifact?: GeneratedPythonArtifact
  pythonGrant?: import('../../../commands/create/python-grants.js').PythonGrant
  pythonWheelLock?: import('../../../commands/create/python-wheels.js').WheelLock
  pythonWheelCache?: string
  fetchPythonWheels?: boolean
  generatedSkillArtifact?: GeneratedSkillArtifact
  generatedPluginArtifact?: GeneratedPluginArtifact
  generatedMcpArtifact?: GeneratedMcpArtifact
  /** File/package installation and startup checks are separate acceptance scopes. */
  verificationMode?: 'installation' | 'startup'
  /** Actual staged observations; never confers Catalog review or business success. */
  onStage?: (report: InstallStageReport) => void | Promise<void>
  type?: ComponentType
  profile?: string
  /** Named Profile used to check an MCP's home-wide registration during assembly. */
  mcpValidationProfile?: string
  /** Explicit @deepseek-ai/dsh/lib/bin.js entry from metaharness setup, avoiding reliance on PATH. */
  dshEntry?: string
  dryRun?: boolean
  allowUnreviewed?: boolean
  /** Allow explicit user/repair overrides (--bin/--server-name/--skill/--entrypoint/etc.) over a reviewed catalog recipe. */
  allowCatalogOverride?: boolean
  /** Harness assembly may reuse an owned Skill only after comparing it with the pinned source. */
  reuseExistingSkill?: boolean
  /** Internal Entry-first trust state; prevents a stale Entry from inheriting Formal target trust. */
  entryTrust?: 'formal' | 'candidate'
  bin?: string
  asset?: string
  entrypoint?: string
  version?: string
  sha256?: string
  stripComponents?: number
  skill?: string
  serverName?: string
  headerBindings?: RemoteMcpHeaderBinding[]
  /** Internal Entry-first selection for a source-specific shared MCP Provider. */
  mcpToolSelection?: { adapter: 'tooluniverse-structured-config-v1'; name: string }
  /** Exact protocol Tool name from an ordinary MCP Entry. */
  mcpExpectedTool?: string
  /** Exact tool named by the selected catalog Entry, independent of provider-specific selection. */
  catalogMcpTool?: string
  dshHome?: string
  catalogDirectory?: string
  cwd?: string
  fetch?: typeof globalThis.fetch
  lookup?: RemoteMcpLookup
  run?: typeof run
  /** Subprocess budget shared by this install. Independent calls have independent deadlines. */
  budgetMs?: number
  /** Optional user-facing progress callback. It must not mutate installation state. */
  progress?: (event: InstallProgressEvent) => void
  /** Override persistent PATH configuration. Custom test homes default to false. */
  configureUserPath?: boolean
  /** Pinned git identity used only after an exact registry version is missing. Never latest. */
  sourceFallback?: SourceFallbackPin
  /** Explicit QA forwarding for one requested MCP source; names only, never Catalog trust. */
  mcpEnvironmentBinding?: { source: string; type: 'mcp'; envRefs: string[] }
}

export interface InstallProgressEvent {
  phase: 'prepare' | 'download' | 'resolve' | 'install' | 'verify' | 'configure'
  message: string
}

export type RemoteMcpLookup = (hostname: string) => Promise<readonly string[]>

export interface RemoteMcpHeaderBinding {
  name: string
  valueFromEnv: string
  prefix?: string
}

export interface InstallPlan {
  type: ComponentType
  installability?: Installability
  requestedSource: string
  resolvedSource: string
  revision?: string
  profile?: string
  destination?: string
  verification: 'catalog-reviewed' | 'automatic-inspection' | 'provider-metadata'
  requiresAllowUnreviewed: boolean
  actions: string[]
  warnings: string[]
  details: InstallPlanDetails
}

/** Optional local launch proof emitted by the isolated CLI installer. */
export interface DirectCliInvocation {
  command: string
  args: string[]
  executableSha256: string
  entrySha256: string
}

export interface InstallPlanDetails {
  [key: string]: string | number | boolean | string[] | Record<string, string> | RemoteMcpHeaderBinding[] | SkillMaterializationEvidence | DirectCliInvocation | undefined
  packageName?: string
  declaredVersion?: string
  peerDependencies?: Record<string, string>
  patch?: string
  repository?: string
  subpath?: string
  skill?: string
  normalizeSkillManifest?: boolean
  skillManifestName?: string
  skillManifestDescription?: string
  skillRuntimeName?: string
  skillSourceArchive?: string
  skillSourceMaterialization?: SkillMaterializationEvidence
  transport?: string
  providerKind?: string
  providerPath?: string
  previousProviderPath?: string
  previousProviderPaths?: string[]
  version?: string
  bin?: string
  binEntrypoint?: string
  integrity?: string
  lockIntegrity?: string
  lockFilePath?: string
  lockFileSha256?: string
  serverName?: string
  entrypoint?: string
  launchEntrypoint?: string
  sourceManifest?: string
  sourceEvidence?: Record<string, string>
  unsupportedReason?: string
  dshPluginEntry?: `dsh-plugin:${string}`
  dshPluginTools?: string[]
  dshPluginActivation?: { en: string; zh: string }
  wheelUrl?: string
  wheelFilename?: string
  url?: string
  providerId?: string
  asset?: string
  sha256?: string
  artifactKind?: string
  stripComponents?: number
  profileDependency?: string
  profileCompatibility?: string
  selection?: 'asset' | 'entrypoint'
  candidates?: string[]
  candidateCommands?: string[]
  args?: string[]
  envRefs?: string[]
  requiredEnvRefs?: string[]
  tools?: string[]
  runtimeDirectory?: string
  runtimeDirectoryEnv?: string
  headerBindings?: RemoteMcpHeaderBinding[]
  requiredHeaders?: string[]
  requiredQueryParameters?: string[]
  dependencyIntegrities?: Record<string, string>
  pythonWheelLockSha256?: string
  pythonRuntime?: string
  pythonCheckBaseSha256?: string
  pythonRequirements?: string[]
  npmRuntimeRequirements?: string[]
  npmRuntimePolicy?: string
  localUnits?: string[]
  requiredArgs?: string[]
  pythonDependencyPolicy?: 'tooluniverse-no-markitdown-all-v1'
  sourcePaths?: string[]
  sourceIntegrity?: string
  installedSourceIntegrity?: string
  pythonPath?: string
  pythonModule?: string
  pythonObject?: string
  commandName?: string
  cliProtocol?: 'argv' | 'stdio-mcp' | 'http-mcp' | 'unverified'
  /** Formal tool Entries offered for explicit selection when this command starts an MCP server. */
  mcpEntryAlternatives?: string[]
  cliInvocation?: DirectCliInvocation
  directNodeExecutable?: string
  shimPath?: string
  targetPath?: string
  browserLogin?: boolean
  selectionAdapter?: string
  selectedTool?: string
  expectedTool?: string
  mcpToolOptInEnv?: McpToolOptInEnv
  catalogMcpTool?: string
  catalogMcpToolAlias?: { sourceName: string; protocolName: string }
  selectedTools?: string[]
  selectionFile?: string
}

export interface InstallOutcome {
  /** Required settings rejected by the installer, excluding optional forwarded names. */
  missingRequiredEnvRefs?: string[]
  stages?: InstallStageReport
  verificationEvidence?: RuntimeEvidenceRecord[]
  status: 'planned' | 'installed' | 'configure'
  plan: InstallPlan
  installationId?: string
  installedPath?: string
  tools?: string[]
  envRefs?: string[]
  requiredArgs?: string[]
  error?: string
}

export interface UninstallOutcome {
  status: 'planned' | 'uninstalled'
  installationId: string
  type: ComponentType
  actions: string[]
}

export interface GithubLocator {
  owner: string
  repo: string
  ref?: string
  subpath?: string
  skill?: string
  bin?: string
}

export interface ResolvedGithub extends GithubLocator {
  revision: string
  repositoryUrl: string
}

export interface PluginInspection {
  packageName: string
  patch: string
  version?: string
  peerDependencies?: Record<string, string>
}

export interface NpmResolution {
  packageName: string
  version: string
  bin: string
  binEntrypoint: string
  integrity: string
}

export interface RemoteMcpResolution {
  kind: 'remote'
  sourceKind: 'smithery' | 'https'
  qualifiedName?: string
  serverName: string
  url: string
  headerBindings: RemoteMcpHeaderBinding[]
  requiredHeaders: string[]
  requiredQueryParameters: string[]
  authenticationRequired: boolean
}

export interface PypiResolution {
  packageName: string
  version: string
  entrypoint: string
  wheelUrl: string
  wheelFilename: string
  integrity: string
  serverName: string
  args: string[]
}

export interface GithubReleaseLocator {
  owner: string
  repo: string
  release: string
  asset?: string
  entrypoint?: string
}

export interface ResolvedCliArtifact {
  providerKind: 'github-release' | 'binary-url' | 'archive-url'
  owner?: string
  repo?: string
  release?: string
  releaseId?: string
  asset?: string
  url: string
  version: string
  sha256: string
  artifactKind: 'binary' | 'archive'
  entrypoint: string
  stripComponents: number
}

export class CliSelectionRequired extends Error {
  constructor(readonly selection: 'asset' | 'entrypoint', readonly candidates: string[]) {
    super(`CLI ${selection} selection is required`)
  }
}

export class SourcePackageMissingError extends Error {
  constructor(readonly packageName: string) {
    super(`source repository does not contain npm package ${packageName}`)
    this.name = 'SourcePackageMissingError'
  }
}

export interface GithubTreeEntry {
  path: string
  mode: string
  sha?: string
  type?: string
}

export interface WheelConsoleScript {
  name: string
  target?: string
}

export interface SmitheryRequiredConfig {
  location: 'header' | 'query'
  target: string
}

export interface PreparedMcp {
  command?: string
  args: string[]
  tools: string[]
  createdProvider?: string
}

export interface McpToolSelectionState {
  path: string
  existed: boolean
  previous: string
}

export interface ExistingMcpIdentity {
  id?: string
  serverName?: string
}

export class CliActivationRollbackError extends AggregateError {}

export interface InstallationReceipt {
  schemaVersion: 2
  installationId: string
  plan: InstallPlan
  installedPath: string
}

/** Data: persisted receipts under DSH_HOME/dsh-med/receipts. Algorithm: list what is actually installed
 * and whether the recorded installed path still exists. Never infers health; `present` is a file
 * check, verification stages live in the install report and are not re-run here. */
export interface InstalledComponentRow {
  installationId: string
  type: InstallPlan['type']
  resolvedSource: string
  installedPath: string
  present: boolean
  installedAt?: string
  profile?: string
}

export interface InstalledComponentsReport { dshHome: string; receiptDirectory: string; components: InstalledComponentRow[]; unreadable: string[] }
