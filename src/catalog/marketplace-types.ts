// LOCKED: false

import type { RuntimeEvidenceEnvironment, SearchAvailability } from '../install/runtime-evidence.js'

/** Component families discoverable and installable by dsh-med. */
export type ComponentType = 'dsh-plugin' | 'skill' | 'mcp' | 'cli'

export type VerificationStatus = 'listed' | 'source-reviewed' | 'runtime-tested' | 'provider-verified' | 'unverified'

export type Installability = 'ready' | 'configure' | 'inspect' | 'unsupported'

/** Actual installation observations; neither package bytes nor registration prove business use. */
export type InstallStageStatus = 'passed' | 'failed' | 'timeout' | 'configure' | 'unverified' | 'not-applicable'
export interface InstallStageObservation {
  status: InstallStageStatus
  /** References to actual files, receipts or executed checks; never variable values. */
  evidence: string[]
  reason?: string
}
export interface InstallStageReport {
  schemaVersion: 1
  subject: {
    type: ComponentType
    requestedSource: string
    resolvedSource: string
    revision?: string
    package?: string
    version?: string
    entrypoint?: string
    artifactDigest?: string
  }
  environment: RuntimeEvidenceEnvironment
  checkedAt: string
  installationId?: string
  installedPath?: string
  installation: InstallStageObservation
  activation: InstallStageObservation
  startup: InstallStageObservation
  business: InstallStageObservation
}

export interface PopularitySignal {
  kind: 'installs' | 'stars' | 'uses'
  value: number
}

export interface StandardizedSearchInfo {
  name: string
  description: string
  license?: string
  tags: string[]
  sourceRef: string
  capabilities: Array<{
    domain: string
    subdomain: string
    task: string
    inputs: Array<{ type: string; format?: string }>
    outputs: Array<{ type: string; format?: string }>
    database: string[]
  }>
}

/** One normalized result returned by any search provider. */
export interface SearchResult {
  /** Published configuration names and exact-source package observations; never credentials. */
  configuration?: import('../entry/entry-support.js').EntryConfiguration
  installationObservation?: import('../entry/entry-support.js').PackageInstallationObservation
  id: string
  type: ComponentType
  name: string
  description: string
  provider: string
  source: string
  installSource?: string
  verification: VerificationStatus
  installability: Installability
  requiresAllowUnreviewed: boolean
  popularity?: PopularitySignal
  categories: string[]
  score: number
  metadata?: Record<string, string>
  standardized?: StandardizedSearchInfo
  /** Environment-scoped execution observations, separate from Formal/source review. */
  availability?: SearchAvailability
  /** Variable names only; values are never returned in discovery results. */
  requiredEnvRefs?: string[]
  missingRequiredEnvRefs?: string[]
}

export interface SearchWarning {
  provider: string
  message: string
}

export interface SearchReport {
  query: string
  types: ComponentType[]
  results: SearchResult[]
  warnings: SearchWarning[]
}

export interface CatalogEntry {
  schemaVersion: 1
  id: string
  type: ComponentType
  /** Stable upstream Provider shared by all minimal-unit ecosystem Entries. */
  providerRef?: string
  name: string
  category?: string
  description: { en: string; zh: string }
  source: {
    repository: string
    revision: string
  }
  install: {
    kind: ComponentType
    specifier: string
    selector?: string
    profile?: string
    /** Replace a missing or incomplete Skill frontmatter block with reviewed catalog metadata in the installed copy. */
    normalizeSkillManifest?: boolean
    integrity?: string
    lockIntegrity?: string
    /** Package-lock path relative to data/locks. */
    lockFile?: string
    /** SHA-256 of the reviewed package-lock text after CRLF normalization. */
    lockSha256?: string
    integrities?: Record<string, string>
    dependencyIntegrities?: Record<string, Record<string, string>>
    endpoint?: string
    serverName?: string
    args?: string[]
    /** Environment variable names inherited by a local stdio MCP without storing their values. */
    envRefs?: string[]
    /** Required configuration, explicitly reviewed as a subset of envRefs. */
    requiredEnvRefs?: string[]
    /** Exact top-level Python requirements installed into an isolated MCP provider. */
    pythonRequirements?: string[]
    /** Explicit compatibility policy for a known upstream package metadata defect. */
    pythonDependencyPolicy?: 'tooluniverse-no-markitdown-all-v1'
    /** Allowlisted paths copied from a fixed GitHub revision for a reviewed Python MCP. */
    sourcePaths?: string[]
    /** Deterministic SHA-256 of the allowlisted source tree. */
    sourceIntegrity?: string
    /** Import root, module, and FastMCP object used by the built-in source launcher. */
    pythonPath?: string
    pythonModule?: string
    pythonObject?: string
    runtimeDirectoryEnv?: string
    artifacts?: Partial<Record<BinaryPlatform, CatalogCliArtifact>>
  }
  verification: {
    status: Exclude<VerificationStatus, 'provider-verified' | 'unverified'>
    checkedAt: string
    runtimeTested: boolean
    testedPlatforms?: string[]
    /** Exact tool names returned by the tested MCP release, when a source revision exposes a different tool set. */
    runtimeToolNames?: string[]
    /** Source config name to MCP-exposed name, reviewed for the pinned ToolUniverse release. */
    runtimeToolAliases?: Record<string, string>
    evidence: string[]
  }
}

export type BinaryPlatform = 'win32-x64' | 'win32-arm64' | 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64'

export interface CatalogCliArtifact {
  kind: 'binary' | 'archive'
  url: string
  sha256: string
  entrypoint: string
  stripComponents?: number
}

export interface SearchOptions {
  /** Task relevance excludes installation/trust/popularity bonuses; legacy remains the default. */
  ranking?: 'legacy' | 'task-relevance'
  types?: ComponentType[]
  limit?: number
  /** Count MCP Providers rather than individual Tool Entries in terminal output. */
  groupMcpProviders?: boolean
  fetch?: typeof globalThis.fetch
  catalogDirectory?: string
  candidateDirectory?: string | false
  /** Entry-first product index. Custom legacy catalog/candidate fixtures disable it unless explicitly supplied. */
  entryIndex?: string | false
  /** Standardized semantic fields used only to rank and describe local search results. */
  standardizationPath?: string | false
  /** Include live discovery sources; local catalog search stays offline by default. */
  remote?: boolean
  /** Independent local verification receipts. false disables receipt reads, not scope labels. */
  runtimeEvidenceDirectory?: string | false
  /** Exact known runtime/dependency context. Omitted Python or dependency state stays unconfirmed. */
  verificationEnvironment?: RuntimeEvidenceEnvironment
  verificationNow?: string
  /** Known nonempty configuration names; omit to inspect process.env presence only. */
  configuredEnvRefs?: string[]
}
