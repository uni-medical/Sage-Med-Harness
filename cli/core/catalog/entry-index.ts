// LOCKED: false

import {parseEntryHarness, type EntryHarness} from '../../commands/create/entry-harness.js'
import { assertNoIntakePublication } from './entry-intake-state.js'
import { createHash } from 'node:crypto'
import { isPathwayCommonsEntry } from '../installer/adapters/tooluniverse-pathway-commons.js'
import { isToolUniverseDataEntry } from '../installer/adapters/tooluniverse-local-data.js'
import { readDataText, statDataFile } from '../shared/data-file.js'
import { CATALOG_INDEX_SOURCE, REPO_PATHS, repoPath } from '../shared/paths.js'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogResult, parseCatalogEntry } from './catalog.js'
import { catalogLocatorKey } from './catalog-locator.js'
import { adaptEntryInventoryV1, isEntryInventoryV1 } from './entry-inventory-v1-adapter.js'
import type { CatalogEntry, ComponentType, Installability, SearchResult, VerificationStatus } from './marketplace-types.js'
import { stableJson } from '../shared/stable-json.js'
import { cliSpecifierMatchesImplementation } from './cli-identity.js'
import { reviewedCandidateMcpSourceChannel } from './candidate-mcp-source-channels.js'
import { reviewedCandidateCliSourceChannel } from './candidate-cli-source-channels.js'
import { entrySupportReferences, excludedRepositoryReason, loadEntrySupport, parseEntrySupportReferences } from './entry-support.js'
import type { EntrySupportReferences } from './entry-support.js'
import { loadEntryAliases, resolveBundledEntryAlias } from './entry-aliases.js'
import { applyReviewedInstallRoute } from '../installer/engine/reviewed-install-routes.js'
import { isMedikodeReleaseDistribution, medikodeInstall } from '../installer/adapters/medikode-install.js'
import { AACT_LOCAL, isAactLocalDistribution, isAactLocalEntry } from '../installer/adapters/aact-local-runtime.js'
import { isMedicalTerminologiesSnomedTool, isReviewedPancrePalFulltextTool, MEDICAL_TERMINOLOGIES_SNOMED, PANCREPAL_PUBMED_FULLTEXT, PAPER_SEARCH_ACM_SPECIFIER, PAPER_SEARCH_ACM_TARGET, paperSearchAcmInstall, paperSearchIeeeInstall, reviewedInactiveMcpTool } from '../installer/engine/mcp-source-entrypoints.js'
import { scholarlySourceInstall } from '../installer/runtime/scholarly-mcp.js'
import { isReviewedOathCompactTool, OATH_MCP } from '../installer/adapters/oath-mcp-runtime.js'
import { BIOMCP_SQLITE, biomcpAnalysisEntryMode, isReviewedBiomcpSqliteEntry } from '../installer/adapters/biomcp-analysis-runtime.js'
import { paper2AgentSource, reviewedGeneratedMcpComponent } from '../../commands/create/generated-mcp-binding.js'
import { LANGCARE_MCP_RUNTIME } from '../installer/adapters/langcare-mcp-runtime.js'
import { reviewedRwaResultStore, reviewedRwaServerSpecifier, RWA_RESULT_STORE_SOURCE } from '../installer/adapters/rwa-result-store-runtime.js'
import {biomcpAnalysisCatalogTarget} from '../installer/adapters/biomcp-analysis-runtime.js'
import { APPLE_HEALTH_CLICKHOUSE_TARGET, appleHealthCatalogTarget, appleHealthClickHouseInstall, isAppleHealthClickHouseDistribution, isAppleHealthDuckDbDistribution, isAppleHealthElasticsearchDistribution, isAppleHealthXmlDistribution } from '../installer/adapters/apple-health-mcp-runtime.js'
import { isDeepResearchInstallDistribution, reviewedDeepResearchInstall } from './dsh-plugin-compatibility.js'
import { medicalGwasToolDescription } from '../installer/adapters/medical-gwas-api.js'
import { medicalPathwayCommonsToolDescription } from '../installer/adapters/medical-pathway-commons.js'
import { everyCureMcpTools, isEveryCureMcpDistribution } from '../installer/runtime/python-mcp-native-object.js'

const TYPES: ComponentType[] = ['dsh-plugin', 'skill', 'mcp', 'cli']
const TYPE_SET = new Set<ComponentType>(TYPES)
const REVISION = /^[a-f0-9]{40}$/
const DIGEST = /^sha256:[a-f0-9]{64}$/
const ID_SEGMENT = '[a-z0-9][a-z0-9._-]*'
const REPOSITORY_ID = `${ID_SEGMENT}\\/${ID_SEGMENT}`
const ENTRY_ID = new RegExp(`^(?:dsh-plugin|skill|mcp|cli):${REPOSITORY_ID}\\/${ID_SEGMENT}$`)
const PROVIDER_ID = new RegExp(`^(?:dsh-plugin|skill|mcp|cli):${REPOSITORY_ID}$`)

export type EntryTrust = 'formal' | 'candidate'
export type McpInventoryMode = 'generic' | 'specialized'
export type McpInventoryCompleteness = 'complete' | 'lower-bound' | 'empty'

export interface McpInventoryAttribution {
  mode: McpInventoryMode
  adapter: string
  completeness: McpInventoryCompleteness
}

export interface EntryInstallTarget {
  source: string
  installability: Installability
  verification: VerificationStatus
  requiresAllowUnreviewed: boolean
  profile?: string
  serverName?: string
  /** Declared API/service environment variable names required to configure or run this Entry (names only, never values). */
  requiredEnvRefs?: string[]
  /** QA binds a discovery Entry to an identical registry artifact hosted by another Provider. */
  verifiedArtifact?: {
    type: ComponentType
    repository: string
    revision: string
    specifier: string
    integrity: string
    toolName?: string
  }
}

export interface EntryInstallRequest {
  source: string
  type: ComponentType
  profile?: string
  /** Only direct remote MCP sources need this override; reviewed Provider locators resolve their own server name. */
  serverName?: string
  /** Source-specific Tool selection passed internally to a shared MCP Provider install. */
  mcpToolSelection?: { adapter: 'tooluniverse-structured-config-v1'; name: string }
  /** Exact protocol name of an ordinary MCP Tool Entry sharing a Provider. */
  mcpExpectedTool?: string
}

/** One independently searchable and countable capability unit. Providers and repositories are parents, not Entries. */
export interface CatalogUnitEntry {
  schemaVersion: 1
  harness?: EntryHarness
  id: string
  type: ComponentType
  provider: string
  name: string
  description: string
  source: { repository: string; revision: string }
  selection?: string
  evidence: string[]
  categories: string[]
  trust: EntryTrust
  install?: EntryInstallTarget
  popularity?: { kind: 'stars'; value: number }
  componentId: string
  sourceName?: string
  mcpInventory?: McpInventoryAttribution
  /** Exact-source references to configuration facts and independent installation observations. */
  support?: EntrySupportReferences
}

export interface SpecializedMcpInventoryRecord {
  repository: string
  revision: string
  componentId: string
  adapter: string
  toolEntries: number
  digest: string
}

export interface CatalogRevisionMismatch {
  installTarget: string
  repository: string
  componentId: string
  inventoryRevision: string
  catalogRevision: string
  affectedEntries: number
}

export interface EntryIndexCounts {
  entries: number
  formalEntries: number
  candidateEntries: number
  byType: Record<ComponentType, { entries: number; formal: number; candidate: number }>
  installTargets: number
  installTargetsByType: Record<ComponentType, number>
  mcp: {
    providers: number
    providersWithEntries: number
    staticEmptyProviders: number
    unknownProviders: number
    formalProviders: number
    toolEntries: number
    formalToolEntries: number
    specializedProviders: number
    specializedToolEntries: number
    genericProviders: number
    genericToolEntries: number
    revisionMismatchComponents: number
    revisionMismatchToolEntries: number
  }
}

export interface EntryIndex {
  schemaVersion: 1
  artifact: 'dsh-med-entry-index'
  countingUnit: 'entry'
  mcpUnit: 'tool'
  providerIsEntry: false
  installTargetIsEntry: false
  provenance: {
    inventoryDigest: string
    inventorySchemaVersion: number
    sourceInventoryDigests: Record<string, string>
    catalogSourceDigest: string
    entryDigest: string
  }
  counts: EntryIndexCounts
  entries: CatalogUnitEntry[]
  specializedMcpInventories: SpecializedMcpInventoryRecord[]
  revisionMismatches: CatalogRevisionMismatch[]
  unmappedInstallTargets: string[]
  /** Local migration diagnostics only; never an implicit installation redirect. */
  cliMigrations?: Record<string, string[]>
  /** Deduplicated verified-clone alias map (`oldCloneId -> canonicalEntryId`). */
  entryAliases?: Record<string, string>
}

interface CatalogDocument {
  file: string
  entry: CatalogEntry
}

/** Data: unknown JSON value. Algorithm: require a non-array object or fail closed. */
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

/** Data: unknown scalar. Algorithm: normalize one safe non-empty line. */
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || /[\0\r\n]/.test(value)) throw new Error(`${label} must be a non-empty single-line string`)
  return value.trim()
}

/** Data: unknown count. Algorithm: accept only non-negative safe integers. */
function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${label} must be a non-negative integer`)
  return Number(value)
}

/** Data: unknown type token. Algorithm: validate it against the four product types. */
function componentType(value: unknown, label: string): ComponentType {
  const result = text(value, label) as ComponentType
  if (!TYPE_SET.has(result)) throw new Error(`${label} is unsupported`)
  return result
}

/** Data: unknown list. Algorithm: validate unique normalized text values in source order. */
function strings(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)
  const result = value.map((item, index) => text(item, `${label}[${index}]`))
  if (new Set(result).size !== result.length) throw new Error(`${label} contains duplicates`)
  return result
}

/** Data: optional unknown value. Algorithm: preserve absence, otherwise apply strict text parsing. */
function optionalText(value: unknown, label: string): string | undefined {
  return value === undefined || value === null ? undefined : text(value, label)
}

/** Data: bytes or text. Algorithm: return a lowercase SHA-256 identity. */
function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Data: display name and immutable identity. Algorithm: normalize the name and add an identity hash suffix. */
function slug(value: string, identity: string): string {
  const normalized = value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  const base = (normalized === '' ? 'entry' : normalized).slice(0, 72).replace(/[^a-z0-9]+$/g, '') || 'entry'
  return `${base}-${sha256(identity).slice(0, 8)}`
}

/** Data: a source-owned Provider or Tool name. Algorithm: form the same readable unit slug used by semantic Entries. */
function entryUnit(value: string, label: string): string {
  const normalized = value.normalize('NFKC').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (normalized === '' || normalized.length > 128 || !new RegExp(`^${ID_SEGMENT}$`).test(normalized)) throw new Error(`${label} cannot form a safe Entry id segment`)
  return normalized
}

/** Data: all MCP components discovered in one repository. Algorithm: keep the repository ID for one Provider and add readable qualifiers only when the repository contains several Providers. */
function mcpProviderIds(repositoryId: string, components: Record<string, unknown>[]): Map<string, string> {
  const [owner, repositoryName] = repositoryId.split('/') as [string, string]
  if (components.length === 1) {
    const componentId = text(components[0]!.component_id, `${repositoryId}.mcp.component_id`)
    return new Map([[componentId, `mcp:${repositoryId}`]])
  }

  const records = components.map(component => {
    const componentId = text(component.component_id, `${repositoryId}.mcp.component_id`)
    const displayName = optionalText(component.selection, `${componentId}.selection`)
      ?? optionalText(component.server_name, `${componentId}.server_name`)
      ?? optionalText(component.distribution, `${componentId}.distribution`)
      ?? componentId.replace(/^mcp:/, '')
    return { componentId, component, base: entryUnit(displayName, `${componentId} Provider name`) }
  })
  const baseCounts = new Map<string, number>()
  for (const record of records) baseCounts.set(record.base, (baseCounts.get(record.base) ?? 0) + 1)

  const candidates = records.map(record => {
    const duplicated = baseCounts.get(record.base)! > 1
    const kind = optionalText(record.component.distribution_kind, `${record.componentId}.distribution_kind`)
    const qualified = duplicated && kind !== undefined ? `${record.base}--${entryUnit(kind, `${record.componentId} distribution kind`)}` : record.base
    return { ...record, qualified }
  })
  const qualifiedCounts = new Map<string, number>()
  for (const record of candidates) qualifiedCounts.set(record.qualified, (qualifiedCounts.get(record.qualified) ?? 0) + 1)

  return new Map(candidates.map(record => {
    const collision = qualifiedCounts.get(record.qualified)! > 1
    const qualifier = collision ? `${record.qualified}--${sha256(record.componentId).slice(0, 8)}` : record.qualified
    return [record.componentId, `mcp:${owner}/${entryUnit(`${repositoryName}--${qualifier}`, `${record.componentId} qualified Provider`)}`]
  }))
}

/** Data: repository URL. Algorithm: reduce a plain GitHub URL to canonical lowercase owner/repository. */
function repositoryIdentity(repository: string): string {
  let url: URL
  try {
    url = new URL(repository)
  } catch {
    throw new Error(`entry source repository is invalid: ${repository}`)
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.search !== '' || url.hash !== '') throw new Error(`entry source repository must be a plain GitHub HTTPS URL: ${repository}`)
  const parts = url.pathname.replace(/\.git\/?$/i, '').split('/').filter(Boolean)
  if (parts.length !== 2 || parts.some(part => !/^[A-Za-z0-9_.-]+$/.test(part))) throw new Error(`entry source repository must identify owner/repository: ${repository}`)
  return `${parts[0]!.toLowerCase()}/${parts[1]!.toLowerCase()}`
}

/** Data: one in-memory Entry. Algorithm: project it to the stable snake_case JSON contract. */
function entryJson(entry: CatalogUnitEntry): unknown {
  return {
    schema_version: entry.schemaVersion,
    id: entry.id,
    type: entry.type,
    provider: entry.provider,
    name: entry.name,
    description: entry.description,
    source: entry.source,
    selection: entry.selection ?? null,
    source_name: entry.sourceName ?? null,
    evidence: entry.evidence,
    categories: entry.categories,
    trust: entry.trust,
    install: entry.install === undefined ? null : {
      source: entry.install.source,
      installability: entry.install.installability,
      verification: entry.install.verification,
      requires_allow_unreviewed: entry.install.requiresAllowUnreviewed,
      profile: entry.install.profile ?? null,
      server_name: entry.install.serverName ?? null,
      ...(entry.install.verifiedArtifact === undefined ? {} : { verified_artifact: entry.install.verifiedArtifact }),
      ...(entry.install.requiredEnvRefs === undefined || entry.install.requiredEnvRefs.length === 0 ? {} : { required_env_refs: entry.install.requiredEnvRefs }),
    },
    popularity: entry.popularity === undefined ? null : entry.popularity,
    component_id: entry.componentId,
    ...(entry.harness ? {harness: entry.harness} : {}),
    mcp_inventory: entry.mcpInventory === undefined ? null : entry.mcpInventory,
    ...(entry.support === undefined ? {} : { support: entry.support }),
  }
}

/** Data: patched Entries plus a new catalog digest. Algorithm: recompute counts/digest without rebuilding from Inventory. */
export function replaceEntryIndexEntries(
  index: EntryIndex,
  entries: CatalogUnitEntry[],
  catalog: { sourceDigest: string; installTargets: number; installTargetsByType: Record<ComponentType, number> },
): EntryIndex {
  const retained = entries.filter(entry => excludedRepositoryReason(entry.source.repository) === undefined)
  const removedByPolicy = retained.length !== entries.length
  const sorted = retained.map(entry => {
    const { support: _previousSupport, ...base } = reviewedDeepResearchInstall(applyReviewedInstallRoute(entry))
    const acmInstall = paperSearchAcmInstall(base)
    if (acmInstall !== undefined) return { ...base, install: acmInstall }
    const ieeeInstall = paperSearchIeeeInstall(base)
    if (ieeeInstall !== undefined) return { ...base, install: ieeeInstall }
    const scholarlyInstall = scholarlySourceInstall(base)
    if (scholarlyInstall !== undefined) return { ...base, install: scholarlyInstall }
    const clickHouseInstall = base.install?.source === APPLE_HEALTH_CLICKHOUSE_TARGET ? appleHealthClickHouseInstall(base) : undefined
    if (clickHouseInstall === undefined && base.type === 'mcp' && base.install !== undefined
      && reviewedInactiveMcpTool(base.source.repository, base.source.revision, base.sourceName) !== undefined) {
      return { ...base, install: { ...base.install, installability: 'unsupported' as const } }
    }
    if (base.type === 'mcp' && base.install?.source === `github:PancrePal-xiaoyibao/mcp-pubmed-server-pancrpal?mcp=${PANCREPAL_PUBMED_FULLTEXT.selector}`
      && isReviewedPancrePalFulltextTool(base.source.repository, base.source.revision, base.sourceName)) {
      return { ...base, install: { ...base.install, installability: 'ready' as const, serverName: PANCREPAL_PUBMED_FULLTEXT.serverName } }
    }
    if (base.type === 'mcp' && base.install?.source === OATH_MCP.target
      && isReviewedOathCompactTool(base.source.repository, base.source.revision, base.sourceName)) {
      return { ...base, install: { ...base.install, installability: 'ready' as const, serverName: OATH_MCP.compactServerName } }
    }
    if (base.type === 'mcp' && base.install !== undefined
      && isReviewedBiomcpSqliteEntry(base.source.repository, base.source.revision, base.install.source, base.sourceName)) {
      return { ...base, install: { ...base.install, installability: 'configure' as const, serverName: BIOMCP_SQLITE.serverName } }
    }
    const snomed = MEDICAL_TERMINOLOGIES_SNOMED
    if (base.type === 'mcp' && base.install !== undefined && base.source.repository.toLowerCase() === snomed.repository
      && base.source.revision === snomed.revision && isMedicalTerminologiesSnomedTool(base.sourceName)) {
      return { ...base, install: { ...base.install, installability: 'configure' as const } }
    }
    const analysisMode = base.type === 'mcp' ? biomcpAnalysisEntryMode(base.source.repository, base.source.revision, base.install?.source, base.sourceName) : undefined
    const routed = analysisMode !== undefined && base.install !== undefined ? { ...base, install: { ...base.install, serverName: analysisMode.serverName } }
      : clickHouseInstall === undefined ? base : { ...base, install: clickHouseInstall }
    const support = entrySupportReferences(routed)
    return { ...routed, ...(support === undefined ? {} : { support,
      ...(routed.install === undefined ? {} : { install: { ...routed.install, installability: 'configure' as const } }),
    }) }
  }).sort((left, right) => left.id.localeCompare(right.id))
  const mcp = sorted.filter(entry => entry.type === 'mcp')
  const generic = mcp.filter(entry => entry.mcpInventory?.mode === 'generic')
  const byType = Object.fromEntries(TYPES.map(type => {
    const selected = sorted.filter(entry => entry.type === type)
    return [type, { entries: selected.length, formal: selected.filter(entry => entry.trust === 'formal').length, candidate: selected.filter(entry => entry.trust === 'candidate').length }]
  })) as EntryIndexCounts['byType']
  const formalEntries = sorted.filter(entry => entry.trust === 'formal').length
  const draft: EntryIndex = {
    ...index,
    entries: sorted,
    provenance: {
      ...index.provenance,
      catalogSourceDigest: catalog.sourceDigest,
      entryDigest: `sha256:${sha256(sorted.map(entry => stableJson(entryJson(entry))).join(''))}`,
    },
    counts: {
      ...index.counts,
      entries: sorted.length,
      formalEntries,
      candidateEntries: sorted.length - formalEntries,
      byType,
      installTargets: catalog.installTargets,
      installTargetsByType: catalog.installTargetsByType,
      mcp: {
        ...index.counts.mcp,
        ...(removedByPolicy || mcp.length !== index.counts.mcp.toolEntries ? {
          providersWithEntries: new Set(mcp.map(entry => entry.componentId)).size,
          providers: new Set(mcp.map(entry => entry.componentId)).size + index.counts.mcp.staticEmptyProviders + index.counts.mcp.unknownProviders,
          genericProviders: new Set(generic.map(entry => entry.componentId)).size + index.counts.mcp.staticEmptyProviders + index.counts.mcp.unknownProviders,
          genericToolEntries: generic.length,
        } : {}),
        formalProviders: new Set(mcp.filter(entry => entry.trust === 'formal').map(entry => entry.componentId)).size,
        toolEntries: byType.mcp.entries,
        formalToolEntries: byType.mcp.formal,
      },
    },
  }
  const validated = parseEntryIndex(entryIndexJson(draft))
  if (index.cliMigrations !== undefined) {
    const currentIds = new Set(validated.entries.map(entry => entry.id))
    validated.cliMigrations = Object.fromEntries(Object.entries(index.cliMigrations)
      .filter(([previous, replacements]) => !currentIds.has(previous) && replacements.every(id => currentIds.has(id))))
  }
  if (index.entryAliases !== undefined) {
    const currentIds = new Set(validated.entries.map(entry => entry.id))
    validated.entryAliases = Object.fromEntries(Object.entries(index.entryAliases)
      .filter(([dropped, canonical]) => !currentIds.has(dropped) && currentIds.has(canonical)))
  }
  return validated
}

/** Data: complete Entry Index. Algorithm: serialize contract, counts, provenance, and sorted Entries deterministically. */
export function entryIndexJson(index: EntryIndex): unknown {
  return {
    _locked: true,
    schema_version: index.schemaVersion,
    artifact: index.artifact,
    counting_unit: index.countingUnit,
    mcp_unit: index.mcpUnit,
    provider_is_entry: index.providerIsEntry,
    install_target_is_entry: index.installTargetIsEntry,
    provenance: {
      inventory_digest: index.provenance.inventoryDigest,
      inventory_schema_version: index.provenance.inventorySchemaVersion,
      source_inventory_digests: Object.fromEntries(Object.entries(index.provenance.sourceInventoryDigests).sort(([left], [right]) => left.localeCompare(right))),
      catalog_source_digest: index.provenance.catalogSourceDigest,
      entry_digest: index.provenance.entryDigest,
    },
    counts: {
      entries: index.counts.entries,
      formal_entries: index.counts.formalEntries,
      candidate_entries: index.counts.candidateEntries,
      by_type: Object.fromEntries(TYPES.map(type => [type, index.counts.byType[type]])),
      install_targets: index.counts.installTargets,
      install_targets_by_type: index.counts.installTargetsByType,
      mcp: {
        providers: index.counts.mcp.providers,
        providers_with_entries: index.counts.mcp.providersWithEntries,
        static_empty_providers: index.counts.mcp.staticEmptyProviders,
        unknown_providers: index.counts.mcp.unknownProviders,
        formal_providers: index.counts.mcp.formalProviders,
        tool_entries: index.counts.mcp.toolEntries,
        formal_tool_entries: index.counts.mcp.formalToolEntries,
        specialized_providers: index.counts.mcp.specializedProviders,
        specialized_tool_entries: index.counts.mcp.specializedToolEntries,
        generic_providers: index.counts.mcp.genericProviders,
        generic_tool_entries: index.counts.mcp.genericToolEntries,
        revision_mismatch_components: index.counts.mcp.revisionMismatchComponents,
        revision_mismatch_tool_entries: index.counts.mcp.revisionMismatchToolEntries,
      },
    },
    entries: index.entries.map(entryJson),
    specialized_mcp_inventories: index.specializedMcpInventories.map(record => ({
      repository: record.repository,
      revision: record.revision,
      component_id: record.componentId,
      adapter: record.adapter,
      tool_entries: record.toolEntries,
      digest: record.digest,
    })),
    revision_mismatches: index.revisionMismatches.map(mismatch => ({
      install_target: mismatch.installTarget,
      repository: mismatch.repository,
      component_id: mismatch.componentId,
      inventory_revision: mismatch.inventoryRevision,
      catalog_revision: mismatch.catalogRevision,
      affected_entries: mismatch.affectedEntries,
    })),
    unmapped_install_targets: index.unmappedInstallTargets,
  }
}

/** Data: optional install-target JSON. Algorithm: validate bounded install and trust fields without resolving them. */
function parseInstall(value: unknown, label: string): EntryInstallTarget | undefined {
  if (value === null || value === undefined) return undefined
  const raw = object(value, label)
  const installability = text(raw.installability, `${label}.installability`) as Installability
  if (!['ready', 'configure', 'inspect', 'unsupported'].includes(installability)) throw new Error(`${label}.installability is unsupported`)
  const verification = text(raw.verification, `${label}.verification`) as VerificationStatus
  if (!['listed', 'source-reviewed', 'runtime-tested', 'provider-verified', 'unverified'].includes(verification)) throw new Error(`${label}.verification is unsupported`)
  if (typeof raw.requires_allow_unreviewed !== 'boolean') throw new Error(`${label}.requires_allow_unreviewed must be boolean`)
  const profile = optionalText(raw.profile, `${label}.profile`)
  const serverName = optionalText(raw.server_name, `${label}.server_name`)
  let verifiedArtifact: EntryInstallTarget['verifiedArtifact']
  if (raw.verified_artifact !== undefined) {
    const proof = object(raw.verified_artifact, `${label}.verified_artifact`)
    const type = text(proof.type, 'verified artifact type') as ComponentType
    const repository = text(proof.repository, 'verified artifact repository')
    const revision = text(proof.revision, 'verified artifact revision')
    const specifier = text(proof.specifier, 'verified artifact specifier')
    const integrity = text(proof.integrity, 'verified artifact integrity')
    const toolName = optionalText(proof.toolName, 'verified artifact toolName')
    if (!['cli', 'mcp'].includes(type) || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      || !/^[a-f0-9]{40}$/.test(revision) || !/^(?:npm|pypi):.+@[^?]+\?/.test(specifier)
      || !/^(?:sha512-[A-Za-z0-9+/]+={0,2}|sha256:[a-f0-9]{64})$/.test(integrity)
      || (type === 'mcp' && !toolName)) throw new Error(`${label}.verified_artifact is invalid`)
    verifiedArtifact = { type, repository, revision, specifier, integrity, ...(toolName === undefined ? {} : { toolName }) }
  }
  let requiredEnvRefs: string[] | undefined
  if (raw.required_env_refs !== undefined && raw.required_env_refs !== null) {
    const refs = strings(raw.required_env_refs, `${label}.required_env_refs`)
    if (refs.length > 32 || new Set(refs).size !== refs.length || refs.some(name => !/^[A-Z][A-Z0-9_]{1,127}$/.test(name))) {
      throw new Error(`${label}.required_env_refs must contain unique uppercase environment variable names`)
    }
    if (refs.length > 0) requiredEnvRefs = refs
  }
  return {
    source: text(raw.source, `${label}.source`),
    installability,
    verification,
    requiresAllowUnreviewed: raw.requires_allow_unreviewed,
    ...(profile === undefined ? {} : { profile }),
    ...(serverName === undefined ? {} : { serverName }),
    ...(verifiedArtifact === undefined ? {} : { verifiedArtifact }),
    ...(requiredEnvRefs === undefined ? {} : { requiredEnvRefs }),
  }
}

/** Data: serialized MCP parsing attribution. Algorithm: validate mode, adapter, and completeness as one closed contract. */
function parseMcpInventory(value: unknown, label: string): McpInventoryAttribution | undefined {
  if (value === null || value === undefined) return undefined
  const raw = object(value, label)
  const mode = text(raw.mode, `${label}.mode`) as McpInventoryMode
  const completeness = text(raw.completeness, `${label}.completeness`) as McpInventoryCompleteness
  if (!['generic', 'specialized'].includes(mode)) throw new Error(`${label}.mode is unsupported`)
  if (!['complete', 'lower-bound', 'empty'].includes(completeness)) throw new Error(`${label}.completeness is unsupported`)
  if (mode === 'specialized' && completeness !== 'complete') throw new Error(`${label} specialized parsing must be complete`)
  return { mode, adapter: text(raw.adapter, `${label}.adapter`), completeness }
}

/** Data: one serialized Entry. Algorithm: validate identity, parent relationship, source, trust, and install metadata. */
function parseEntry(value: unknown, label: string): CatalogUnitEntry {
  const raw = object(value, label)
  const type = componentType(raw.type, `${label}.type`)
  const id = text(raw.id, `${label}.id`)
  const provider = text(raw.provider, `${label}.provider`)
  if (!ENTRY_ID.test(id) || !PROVIDER_ID.test(provider) || !id.startsWith(`${provider}/`) || !id.startsWith(`${type}:`) || !provider.startsWith(`${type}:`)) throw new Error(`${label} has an invalid Entry/Provider identity`)
  const source = object(raw.source, `${label}.source`)
  const revision = text(source.revision, `${label}.source.revision`)
  if (!REVISION.test(revision)) throw new Error(`${label}.source.revision must be a full lowercase commit`)
  const trust = text(raw.trust, `${label}.trust`) as EntryTrust
  if (!['formal', 'candidate'].includes(trust)) throw new Error(`${label}.trust is unsupported`)
  const selection = optionalText(raw.selection, `${label}.selection`)
  const sourceName = optionalText(raw.source_name, `${label}.source_name`)
  const popularityRaw = raw.popularity === null || raw.popularity === undefined ? undefined : object(raw.popularity, `${label}.popularity`)
  const popularity = popularityRaw === undefined ? undefined : { kind: 'stars' as const, value: integer(popularityRaw.value, `${label}.popularity.value`) }
  const install = parseInstall(raw.install, `${label}.install`)
  const mcpInventory = parseMcpInventory(raw.mcp_inventory, `${label}.mcp_inventory`)
  if (popularityRaw !== undefined && popularityRaw.kind !== 'stars') throw new Error(`${label}.popularity.kind must be stars`)
  if ((type === 'mcp') !== (mcpInventory !== undefined)) throw new Error(`${label}.mcp_inventory must exist only for MCP Tool Entries`)
  const entry: CatalogUnitEntry = {
    schemaVersion: 1,
    id,
    type,
    provider,
    name: text(raw.name, `${label}.name`),
    description: typeof raw.description === 'string' ? raw.description.trim() : '',
    source: { repository: text(source.repository, `${label}.source.repository`), revision },
    ...(selection === undefined ? {} : { selection }),
    ...(sourceName === undefined ? {} : { sourceName }),
    evidence: strings(raw.evidence, `${label}.evidence`),
    categories: strings(raw.categories, `${label}.categories`),
    trust,
    ...(install === undefined ? {} : { install }),
    ...(popularity === undefined ? {} : { popularity }),
    componentId: text(raw.component_id, `${label}.component_id`),
    ...(raw.harness === undefined ? {} : {harness: parseEntryHarness(raw.harness, type)}),
    ...(mcpInventory === undefined ? {} : { mcpInventory }),
    ...(raw.support === undefined ? {} : { support: parseEntrySupportReferences(raw.support) }),
  }
  if (entry.support !== undefined) loadEntrySupport(entry)
  return entry
}

/** 数据：单条外部 Entry；算法：复用标准字段校验，供用户独立集合读取固定来源安装定义。 */
export function parseCatalogUnitEntry(value: unknown): CatalogUnitEntry {return parseEntry(value, 'User Entry')}

/** Data: unknown Entry Index JSON. Algorithm: parse all rows, recompute digest/counts, and reject any drift. */
export function parseEntryIndex(raw: unknown): EntryIndex {
  const root = object(raw, 'Entry Index')
  if (root._locked !== true || root.schema_version !== 1 || root.artifact !== 'dsh-med-entry-index' || root.counting_unit !== 'entry' || root.mcp_unit !== 'tool' || root.provider_is_entry !== false || root.install_target_is_entry !== false) throw new Error('Entry Index identity or counting contract is invalid')
  const provenance = object(root.provenance, 'Entry Index provenance')
  const inventoryDigest = text(provenance.inventory_digest, 'Entry Index provenance.inventory_digest')
  const sourceInventoryDigestsRaw = object(provenance.source_inventory_digests, 'Entry Index provenance.source_inventory_digests')
  const sourceInventoryDigests = Object.fromEntries(Object.entries(sourceInventoryDigestsRaw).sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => [text(key, 'Entry Index source inventory identity'), text(value, `Entry Index source inventory digest ${key}`)]))
  const catalogSourceDigest = text(provenance.catalog_source_digest, 'Entry Index provenance.catalog_source_digest')
  const expectedEntryDigest = text(provenance.entry_digest, 'Entry Index provenance.entry_digest')
  if (!DIGEST.test(inventoryDigest) || Object.values(sourceInventoryDigests).some(digest => !DIGEST.test(digest)) || !DIGEST.test(catalogSourceDigest) || !DIGEST.test(expectedEntryDigest)) throw new Error('Entry Index provenance contains an invalid digest')
  if (!Array.isArray(root.entries)) throw new Error('Entry Index entries must be an array')
  const entries = root.entries.map((entry, index) => parseEntry(entry, `Entry Index entries[${index}]`))
  const ids = entries.map(entry => entry.id)
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]!.localeCompare(id) >= 0)) throw new Error('Entry Index entries must have unique sorted identities')
  const entryDigest = `sha256:${sha256(entries.map(entry => stableJson(entryJson(entry))).join(''))}`
  if (entryDigest !== expectedEntryDigest) throw new Error('Entry Index entry digest does not match its entries')
  const countsRaw = object(root.counts, 'Entry Index counts')
  const byTypeRaw = object(countsRaw.by_type, 'Entry Index counts.by_type')
  const byType = Object.fromEntries(TYPES.map(type => {
    const row = object(byTypeRaw[type], `Entry Index counts.by_type.${type}`)
    return [type, { entries: integer(row.entries, `${type}.entries`), formal: integer(row.formal, `${type}.formal`), candidate: integer(row.candidate, `${type}.candidate`) }]
  })) as EntryIndexCounts['byType']
  const installTargetsByTypeRaw = object(countsRaw.install_targets_by_type, 'Entry Index counts.install_targets_by_type')
  const installTargetsByType = Object.fromEntries(TYPES.map(type => [type, integer(installTargetsByTypeRaw[type], `Entry Index install targets ${type}`)])) as Record<ComponentType, number>
  const mcpRaw = object(countsRaw.mcp, 'Entry Index counts.mcp')
  const counts: EntryIndexCounts = {
    entries: integer(countsRaw.entries, 'Entry Index counts.entries'),
    formalEntries: integer(countsRaw.formal_entries, 'Entry Index counts.formal_entries'),
    candidateEntries: integer(countsRaw.candidate_entries, 'Entry Index counts.candidate_entries'),
    byType,
    installTargets: integer(countsRaw.install_targets, 'Entry Index counts.install_targets'),
    installTargetsByType,
    mcp: {
      providers: integer(mcpRaw.providers, 'Entry Index counts.mcp.providers'),
      providersWithEntries: integer(mcpRaw.providers_with_entries, 'Entry Index counts.mcp.providers_with_entries'),
      staticEmptyProviders: integer(mcpRaw.static_empty_providers, 'Entry Index counts.mcp.static_empty_providers'),
      unknownProviders: integer(mcpRaw.unknown_providers, 'Entry Index counts.mcp.unknown_providers'),
      formalProviders: integer(mcpRaw.formal_providers, 'Entry Index counts.mcp.formal_providers'),
      toolEntries: integer(mcpRaw.tool_entries, 'Entry Index counts.mcp.tool_entries'),
      formalToolEntries: integer(mcpRaw.formal_tool_entries, 'Entry Index counts.mcp.formal_tool_entries'),
      specializedProviders: integer(mcpRaw.specialized_providers, 'Entry Index counts.mcp.specialized_providers'),
      specializedToolEntries: integer(mcpRaw.specialized_tool_entries, 'Entry Index counts.mcp.specialized_tool_entries'),
      genericProviders: integer(mcpRaw.generic_providers, 'Entry Index counts.mcp.generic_providers'),
      genericToolEntries: integer(mcpRaw.generic_tool_entries, 'Entry Index counts.mcp.generic_tool_entries'),
      revisionMismatchComponents: integer(mcpRaw.revision_mismatch_components, 'Entry Index counts.mcp.revision_mismatch_components'),
      revisionMismatchToolEntries: integer(mcpRaw.revision_mismatch_tool_entries, 'Entry Index counts.mcp.revision_mismatch_tool_entries'),
    },
  }
  const actualByType = Object.fromEntries(TYPES.map(type => {
    const selected = entries.filter(entry => entry.type === type)
    return [type, { entries: selected.length, formal: selected.filter(entry => entry.trust === 'formal').length, candidate: selected.filter(entry => entry.trust === 'candidate').length }]
  })) as EntryIndexCounts['byType']
  const formalEntries = entries.filter(entry => entry.trust === 'formal').length
  if (counts.entries !== entries.length || counts.formalEntries !== formalEntries || counts.candidateEntries !== entries.length - formalEntries || TYPES.some(type => JSON.stringify(counts.byType[type]) !== JSON.stringify(actualByType[type]))) throw new Error('Entry Index counts do not reconcile with Entries')
  if (counts.mcp.toolEntries !== actualByType.mcp.entries || counts.mcp.formalToolEntries !== actualByType.mcp.formal) throw new Error('Entry Index MCP Tool counts do not reconcile')
  const specializedEntries = entries.filter(entry => entry.type === 'mcp' && entry.mcpInventory?.mode === 'specialized')
  const genericEntries = entries.filter(entry => entry.type === 'mcp' && entry.mcpInventory?.mode === 'generic')
  const specializedProviders = new Set(specializedEntries.map(entry => entry.componentId)).size
  const providersWithEntries = new Set(entries.filter(entry => entry.type === 'mcp').map(entry => entry.componentId)).size
  const genericProviders = new Set(genericEntries.map(entry => entry.componentId)).size + counts.mcp.staticEmptyProviders + counts.mcp.unknownProviders
  if (counts.mcp.providersWithEntries !== providersWithEntries || counts.mcp.providers !== counts.mcp.providersWithEntries + counts.mcp.staticEmptyProviders + counts.mcp.unknownProviders) throw new Error('Entry Index MCP Provider coverage counts do not reconcile')
  if (counts.mcp.specializedProviders !== specializedProviders || counts.mcp.specializedToolEntries !== specializedEntries.length || counts.mcp.genericProviders !== genericProviders || counts.mcp.genericToolEntries !== genericEntries.length || counts.mcp.providers !== specializedProviders + genericProviders) throw new Error('Entry Index MCP parsing-mode counts do not reconcile')
  if (!Array.isArray(root.specialized_mcp_inventories)) throw new Error('Entry Index specialized_mcp_inventories must be an array')
  const specializedMcpInventories = root.specialized_mcp_inventories.map((value, index) => {
    const row = object(value, `Entry Index specialized_mcp_inventories[${index}]`)
    const revision = text(row.revision, `specialized MCP inventory ${index}.revision`)
    const digest = text(row.digest, `specialized MCP inventory ${index}.digest`)
    if (!REVISION.test(revision) || !DIGEST.test(digest)) throw new Error(`specialized MCP inventory ${index} has invalid provenance`)
    return {
      repository: text(row.repository, `specialized MCP inventory ${index}.repository`),
      revision,
      componentId: text(row.component_id, `specialized MCP inventory ${index}.component_id`),
      adapter: text(row.adapter, `specialized MCP inventory ${index}.adapter`),
      toolEntries: integer(row.tool_entries, `specialized MCP inventory ${index}.tool_entries`),
      digest,
    }
  })
  const specializedIdentities = specializedMcpInventories.map(row => `${row.repository}:${row.componentId}`)
  if (new Set(specializedIdentities).size !== specializedIdentities.length || specializedIdentities.some((identity, index) => index > 0 && specializedIdentities[index - 1]!.localeCompare(identity) >= 0)) throw new Error('Entry Index specialized MCP inventories must have unique sorted identities')
  for (const row of specializedMcpInventories) {
    const canonicalComponentId = `${repositoryIdentity(row.repository)}:${row.componentId}`.toLowerCase()
    const selected = specializedEntries.filter(entry => entry.source.repository === row.repository && entry.source.revision === row.revision && entry.componentId.toLowerCase() === canonicalComponentId && entry.mcpInventory?.adapter === row.adapter)
    if (selected.length !== row.toolEntries || sourceInventoryDigests[`${repositoryIdentity(row.repository)}:${row.componentId}`] !== row.digest) throw new Error(`specialized MCP inventory does not reconcile: ${row.repository}:${row.componentId}`)
  }
  if (specializedMcpInventories.length !== counts.mcp.specializedProviders || Object.keys(sourceInventoryDigests).length !== specializedMcpInventories.length) throw new Error('Entry Index specialized MCP provenance count does not reconcile')
  if (!Array.isArray(root.revision_mismatches)) throw new Error('Entry Index revision_mismatches must be an array')
  const revisionMismatches = root.revision_mismatches.map((value, index) => {
    const row = object(value, `Entry Index revision_mismatches[${index}]`)
    const inventoryRevision = text(row.inventory_revision, `revision mismatch ${index}.inventory_revision`)
    const catalogRevision = text(row.catalog_revision, `revision mismatch ${index}.catalog_revision`)
    if (!REVISION.test(inventoryRevision) || !REVISION.test(catalogRevision) || inventoryRevision === catalogRevision) throw new Error(`revision mismatch ${index} has invalid revisions`)
    return {
      installTarget: text(row.install_target, `revision mismatch ${index}.install_target`),
      repository: text(row.repository, `revision mismatch ${index}.repository`),
      componentId: text(row.component_id, `revision mismatch ${index}.component_id`),
      inventoryRevision,
      catalogRevision,
      affectedEntries: integer(row.affected_entries, `revision mismatch ${index}.affected_entries`),
    }
  })
  const mismatchIdentities = revisionMismatches.map(row => `${row.installTarget}:${row.componentId}`)
  if (new Set(mismatchIdentities).size !== mismatchIdentities.length || mismatchIdentities.some((identity, index) => index > 0 && mismatchIdentities[index - 1]!.localeCompare(identity) >= 0)) throw new Error('Entry Index revision mismatches must have unique sorted identities')
  if (counts.mcp.revisionMismatchComponents !== revisionMismatches.filter(row => row.componentId.includes(':mcp:')).length || counts.mcp.revisionMismatchToolEntries !== revisionMismatches.filter(row => row.componentId.includes(':mcp:')).reduce((sum, row) => sum + row.affectedEntries, 0)) throw new Error('Entry Index revision-mismatch counts do not reconcile')
  return {
    schemaVersion: 1,
    artifact: 'dsh-med-entry-index',
    countingUnit: 'entry',
    mcpUnit: 'tool',
    providerIsEntry: false,
    installTargetIsEntry: false,
    provenance: {
      inventoryDigest,
      inventorySchemaVersion: integer(provenance.inventory_schema_version, 'Entry Index provenance.inventory_schema_version'),
      sourceInventoryDigests,
      catalogSourceDigest,
      entryDigest,
    },
    counts,
    entries,
    specializedMcpInventories,
    revisionMismatches,
    unmappedInstallTargets: strings(root.unmapped_install_targets, 'Entry Index unmapped_install_targets'),
  }
}

/** Data: formal catalog index JSON. Algorithm: validate each document and retain its deterministic filename. */
function catalogDocuments(raw: unknown): { documents: CatalogDocument[]; sourceDigest: string } {
  const root = object(raw, 'catalog index')
  if (root.schema_version !== 1 || (root.source !== CATALOG_INDEX_SOURCE && root.source !== 'data/plugins') || !Array.isArray(root.entries)) throw new Error('catalog index identity is invalid')
  const sourceDigest = text(root.source_digest, 'catalog index.source_digest')
  if (!DIGEST.test(sourceDigest)) throw new Error('catalog index source digest is invalid')
  const documents = root.entries.map((value, index) => {
    const rawDocument = object(value, `catalog index.entries[${index}]`)
    return { file: text(rawDocument.file, `catalog index.entries[${index}].file`), entry: parseCatalogEntry(rawDocument.entry, `catalog index.entries[${index}].entry`) }
  })
  if (new Set(documents.map(document => document.file.toLowerCase())).size !== documents.length) throw new Error('catalog index contains duplicate filenames')
  return { documents, sourceDigest }
}

/** Data: one formal install record. Algorithm: reuse catalog resolution while preserving install-specific defaults. */
function catalogInstall(entry: CatalogEntry, preserveSpecifier = false): EntryInstallTarget {
  const result = catalogResult(entry)
  return {
    // Formal entries use the catalog alias so the installer can select the
    // reviewed record. A stale entry is only a candidate fallback: retain its
    // concrete reviewed specifier instead of accidentally resolving the
    // repository alias to a different source.
    source: preserveSpecifier ? entry.install.specifier : (result.installSource ?? result.source),
    // Entry Index is a published cross-platform artifact. A platform-specific
    // unsupported state is applied when search runs on the user's machine.
    installability: (entry.install.requiredEnvRefs?.length ?? 0) > 0 ? 'configure'
      : result.installability === 'unsupported' ? 'ready' : result.installability,
    verification: result.verification,
    requiresAllowUnreviewed: result.requiresAllowUnreviewed,
    ...(entry.install.profile === undefined ? {} : { profile: entry.install.profile }),
    ...(entry.install.serverName === undefined ? {} : { serverName: entry.install.serverName }),
  }
}

/** Data: one candidate component. Algorithm: derive only install locators supported by explicit SourceSubmission facts. */
function candidateInstall(type: ComponentType, repository: string, revision: string, component: Record<string, unknown>): EntryInstallTarget | undefined {
  if (type === 'mcp' && reviewedGeneratedMcpComponent(repository, revision, component))
    return { source: paper2AgentSource, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
  const submissionValue = component.source_submission
  if (submissionValue === undefined) return undefined
  const submission = object(submissionValue, `${repository}:${String(component.component_id)}.source_submission`)
  const kind = text(submission.kind, 'source submission kind')
  const source = text(submission.source, 'source submission source')
  const selection = optionalText(submission.selection, 'source submission selection')
  const installFacts = component.install_facts !== null && typeof component.install_facts === 'object' && !Array.isArray(component.install_facts)
    ? component.install_facts as Record<string, unknown>
    : undefined
  const packageName = optionalText(installFacts?.package, `${repository}:${String(component.component_id)}.install_facts.package`)
  const version = optionalText(installFacts?.version, `${repository}:${String(component.component_id)}.install_facts.version`)
  const entrypoints = Array.isArray(installFacts?.entrypoints)
    ? installFacts.entrypoints
      .filter(value => value !== null && typeof value === 'object' && !Array.isArray(value))
      .map(value => value as Record<string, unknown>)
      .map(value => optionalText(value.name, 'candidate install entrypoint name'))
      .filter((value): value is string => value !== undefined)
    : []
  const preferredEntrypoint = packageName === undefined
    ? entrypoints.find(value => /(?:^|[-_])mcp(?:$|[-_])|smcp/i.test(value)) ?? entrypoints[0]
    : entrypoints.find(value => value === packageName)
      ?? entrypoints.find(value => /(?:^|[-_])mcp(?:$|[-_])|smcp/i.test(value))
      ?? entrypoints[0]
  const repo = repositoryIdentity(source.startsWith('https://github.com/') ? source : `https://github.com/${repository}`)
  if (type === 'skill') {
    const path = selection ?? '.'
    return { source: `github:${repo}?path=${encodeURIComponent(path)}#${revision}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
  }
  if (type === 'dsh-plugin') return { source: `github:${repo}#${revision}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true, profile: 'web' }
  if (type === 'cli') {
    const reviewedChannel = reviewedCandidateCliSourceChannel(repository, revision, component)
    if (reviewedChannel !== undefined) return { ...reviewedChannel, verification: 'listed', requiresAllowUnreviewed: true }
    const distribution = optionalText(installFacts?.distribution, 'CLI distribution')
    const endpoint = installFacts?.entrypoint !== null && typeof installFacts?.entrypoint === 'object'
      ? installFacts.entrypoint as Record<string, unknown> : undefined
    const bin = optionalText(endpoint?.name, 'CLI command') ?? selection
    const registry = source.startsWith('npm:') ? 'npm' : source.startsWith('pypi:') ? 'pypi' : undefined
    const exactVersion = version !== undefined && (registry === 'pypi'
      ? /^(?:\d+!)?\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*)?$/i.test(version)
      : /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version))
    if (registry !== undefined && distribution !== undefined && exactVersion && bin !== undefined) {
      return { source: `${registry}:${distribution}@${version}?${registry === 'pypi' ? 'kind=cli&entrypoint' : 'bin'}=${encodeURIComponent(bin)}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
    }
    if (source.startsWith('github:') && source.endsWith(`#${revision}`) && bin !== undefined) {
      const [locator] = source.split('#')
      return { source: `${locator}${locator!.includes('?') ? '&' : '?'}bin=${encodeURIComponent(bin)}#${revision}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
    }
    return { source: `github:${repo}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
  }
  if (type === 'mcp') {
    const reviewedChannel = reviewedCandidateMcpSourceChannel(repository, revision, component)
    if (reviewedChannel !== undefined) return { ...reviewedChannel, verification: 'listed', requiresAllowUnreviewed: true }
  }
  if (kind === 'npm-mcp') {
    // Candidate package sources remain unreviewed, but an install attempt must
    // never resolve a moving registry range. Use only the exact facts captured
    // by the upstream Inventory; otherwise leave the candidate inspect-only.
    const exactPackage = packageName ?? (source.startsWith('npm:') ? source.slice('npm:'.length).split('@')[0] : undefined)
    if (exactPackage !== undefined && version !== undefined && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
      const bin = preferredEntrypoint
      return { source: `npm:${exactPackage}@${version}${bin === undefined ? '' : `?bin=${encodeURIComponent(bin)}`}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
    }
    return { source, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
  }
  if (kind === 'python-mcp') {
    const exactPackage = packageName ?? (source.startsWith('pypi:') ? source.slice('pypi:'.length).split('@')[0] : undefined)
    if (exactPackage !== undefined && version !== undefined && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) && preferredEntrypoint !== undefined) {
      return { source: `pypi:${exactPackage}@${version}?entrypoint=${encodeURIComponent(preferredEntrypoint)}`, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
    }
    return { source, installability: 'inspect', verification: 'listed', requiresAllowUnreviewed: true }
  }
  if (kind === 'remote-mcp') {
    const serverName = selection ?? optionalText(component.server_name, 'remote MCP server_name')
    return { source: `mcp+${source}`, installability: serverName === undefined ? 'configure' : 'inspect', verification: 'listed', requiresAllowUnreviewed: true, ...(serverName === undefined ? {} : { serverName }) }
  }
  return undefined
}

/** Data: 3.4 component Inventory. Algorithm: validate its identity and expose repository rows. */
function inventoryRepositories(raw: unknown): { root: Record<string, unknown>; repositories: Record<string, unknown>[] } {
  const root = object(isEntryInventoryV1(raw) ? adaptEntryInventoryV1(raw) : raw, 'component inventory')
  if (root.artifact !== 'dsh-med-component-inventory' || ![4, 6, 7, 8].includes(Number(root.schema_version)) || !Array.isArray(root.repositories)) throw new Error('component inventory must be schema 4, 6, 7, or 8')
  return { root, repositories: root.repositories.map((value, index) => object(value, `component inventory.repositories[${index}]`)) }
}

/** Data: Candidate Index. Algorithm: map canonical repositories to display, popularity, and domain metadata. */
function candidateRepositoryMetadata(raw: unknown): Map<string, { description: string; stars: number; categories: string[] }> {
  const root = object(raw, 'candidate index')
  if (root.artifact !== 'dsh-med-candidate-index' || !Array.isArray(root.repositories)) throw new Error('candidate index identity is invalid')
  return new Map(root.repositories.map((value, index) => {
    const row = object(value, `candidate index.repositories[${index}]`)
    const repository = text(row.repository, `candidate repository ${index}`).toLowerCase()
    const categories = Array.isArray(row.domain_categories) ? row.domain_categories.map((item, itemIndex) => text(item, `candidate repository ${index}.domain_categories[${itemIndex}]`)) : []
    return [repository, { description: typeof row.description === 'string' ? row.description.trim() : '', stars: integer(row.stars, `candidate repository ${index}.stars`), categories }]
  }))
}

/** Data: repository, type, and full component ID. Algorithm: reproduce the publisher's stable filename rule. */
function expectedCatalogFilename(repository: string, type: ComponentType, fullComponentId: string): string {
  const prefix = repository.toLowerCase().replace('/', '__')
  return `${prefix}__${type}-${sha256(fullComponentId).slice(0, 12)}.yml`
}

/** Data: component identity, Inventory revision, and catalog lookup tables. Algorithm: resolve identity first, then separate exact-version trust from a stale catalog target. */
function formalResolutionFor(
  repository: string,
  type: ComponentType,
  fullComponentId: string,
  inventoryRevision: string,
  byFile: Map<string, CatalogDocument>,
  byRepositoryType: Map<string, CatalogDocument[]>,
  component?: Record<string, unknown>,
): { matched?: CatalogDocument; stale?: CatalogDocument } {
  const role = component?.install_facts !== null && typeof component?.install_facts === 'object'
    ? (component.install_facts as Record<string, unknown>).execution_role as Record<string, unknown> | undefined : undefined
  if (type === 'mcp' && ['paper2agent-scanpy-derived-source-v1', 'unbound-paper2agent-scanpy'].includes(String(role?.kind))) {
    const binding = component && reviewedGeneratedMcpComponent(repository, inventoryRevision, component)
    if (!binding) return {}
    const candidates = (byRepositoryType.get(`${type}:${binding.wrapper_source.repository}`) ?? []).filter(document =>
      document.entry.source.revision === binding.wrapper_source.revision && document.entry.providerRef === 'mcp:' + binding.scientific_source.repository
      && document.entry.install.specifier === paper2AgentSource && document.entry.install.serverName === binding.entrypoint.name
      && ['source-reviewed', 'runtime-tested'].includes(document.entry.verification.status))
    return candidates.length === 1 ? { matched: candidates[0]! } : {}
  }
  // 数据：原安装组命名的RWA目标和已核验的共享库宿主；算法：精确绑定旧目标，不能按同仓库任意MCP接入。
  if (type === 'mcp' && component?.component_id === 'mcp:pypi:research-workflow-assistant' && component.selection == null
    && reviewedRwaResultStore(repository, inventoryRevision, String(component.distribution ?? ''), RWA_RESULT_STORE_SOURCE.version)) {
    const pin = RWA_RESULT_STORE_SOURCE
    const candidates = (byRepositoryType.get(`mcp:${repository.toLowerCase()}`) ?? []).filter(document =>
      document.entry.source.revision === pin.revision
      && document.entry.providerRef === 'mcp:intersect-collaborations-llc/research-workflow-assistant'
      && document.entry.install.selector === 'mcp-a60f3d41d10b'
      && document.entry.install.specifier === `github:Intersect-Collaborations-LLC/research-workflow-assistant?bin=mcp#${pin.revision}`
      && document.entry.verification.runtimeTested
      && ['get_stored_results', 'export_stored_bibliography'].every(name => document.entry.verification.runtimeToolNames?.includes(name)))
    return candidates.length === 1 ? { matched: candidates[0]! } : {}
  }
  if (type === 'mcp') {
    const specifier = reviewedRwaServerSpecifier(repository, inventoryRevision, fullComponentId, component?.evidence)
    if (specifier !== undefined) {
      const candidates = (byRepositoryType.get(`mcp:${repository.toLowerCase()}`) ?? []).filter(document =>
        document.entry.source.revision === inventoryRevision && catalogLocatorKey(document.entry.install.specifier) === catalogLocatorKey(specifier))
      return candidates.length === 1 ? { matched: candidates[0]! } : {}
    }
  }
  let candidate = byFile.get(expectedCatalogFilename(repository, type, fullComponentId))
  const facts = type === 'cli' && component?.install_facts !== undefined ? object(component.install_facts, 'CLI install facts') : undefined
  const matchesCli = (document: CatalogDocument): boolean => {
    if (facts === undefined || typeof facts.distribution !== 'string' || typeof facts.version !== 'string') return false
    const endpoint = facts.entrypoint === null || facts.entrypoint === undefined ? undefined : object(facts.entrypoint, 'CLI entrypoint')
    const evidence = Array.isArray(component?.evidence) ? component.evidence : []
    const manifest = evidence.find(item => typeof item === 'string' && /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml)$/.test(item))
    const directory = typeof manifest === 'string' && manifest.includes('/') ? manifest.slice(0, manifest.lastIndexOf('/')) : '.'
    return typeof endpoint?.name === 'string' && cliSpecifierMatchesImplementation(document.entry.install.specifier, {
      packageName: facts.distribution, version: facts.version, command: endpoint.name, directory,
      ...(typeof facts.distribution_kind === 'string' ? { distributionKind: facts.distribution_kind } : {}),
    })
  }
  // Even the historical filename can have been produced from a collapsed bin
  // identity. Registry packages with a different name must never inherit it.
  if (candidate !== undefined && facts !== undefined && /^(npm|pypi|github):/.test(candidate.entry.install.specifier) && !matchesCli(candidate)) candidate = undefined
  if (candidate === undefined && ['mcp', 'cli', 'dsh-plugin'].includes(type)) {
    const candidates = byRepositoryType.get(`${type}:${repository.toLowerCase()}`) ?? []
    const compatible = type === 'cli' ? candidates.filter(matchesCli)
      : candidates.filter(document => !isAppleHealthClickHouseDistribution(document.entry) && !isAppleHealthXmlDistribution(document.entry)
        && !isAppleHealthDuckDbDistribution(document.entry) && !isAppleHealthElasticsearchDistribution(document.entry) && !isAactLocalDistribution(document.entry)
        && !isEveryCureMcpDistribution(document.entry)
        && (!isDeepResearchInstallDistribution(document.entry) || document.entry.source.revision === inventoryRevision))
    if (compatible.length === 1) candidate = compatible[0]
  }
  if (candidate === undefined) return {}
  if (candidate.entry.source.revision === inventoryRevision) return { matched: candidate }
  // ToolUniverse's selected-tool list is verified for one exact source
  // revision. A future Inventory must not inherit the 1.5.1 Tool verdicts.
  if (candidate.entry.providerRef === 'mcp:mims-harvard/tooluniverse') return { stale: candidate }
  // A catalog target may intentionally pin a released package that was
  // runtime-tested against an immutable upstream release. In that case the
  // current discovery revision is allowed to move independently; the package
  // and its runtime evidence remain the trust anchor for installation.
  if (candidate.entry.verification.status === 'runtime-tested' && candidate.entry.verification.runtimeTested === true) return { matched: candidate }
  return { stale: candidate }
}

/** Data: inventory component and optional formal record. Algorithm: construct one minimal searchable/countable Entry. */
function baseEntry(
  type: ComponentType,
  repository: Record<string, unknown>,
  component: Record<string, unknown>,
  name: string,
  id: string,
  provider: string,
  catalog: CatalogEntry | undefined,
  staleCatalog: CatalogEntry | undefined,
  metadata: { description: string; stars: number; categories: string[] },
  evidence: string[],
  sourceName?: string,
  descriptionOverride?: string,
  mcpInventory?: McpInventoryAttribution,
): CatalogUnitEntry {
  const repositoryName = text(repository.repository, 'inventory repository.repository')
  const revision = text(repository.revision, `${repositoryName}.revision`)
  if (!REVISION.test(revision)) throw new Error(`${repositoryName}.revision must be a full lowercase commit`)
  const source = text(repository.source, `${repositoryName}.source`)
  const componentId = text(component.component_id, `${repositoryName}.component_id`)
  const rawSelection = optionalText(component.selection, `${repositoryName}:${componentId}.selection`)
  // 数据：固定共享函数的旧组件拼写；算法：仅保持这两条原组件大小写，QA身份不能随仓库URL规范化漂移。
  const publishedRwaComponent = type === 'mcp' && componentId === 'mcp:pypi:research-workflow-assistant'
    && rawSelection === undefined && ['get_stored_results', 'export_stored_bibliography'].includes(sourceName ?? name)
    && reviewedRwaResultStore(repositoryName, revision, String(component.distribution ?? ''), RWA_RESULT_STORE_SOURCE.version)
    ? `${RWA_RESULT_STORE_SOURCE.repository.replace('https://github.com/', '')}:${componentId}` : undefined
  // 数据：固定来源的已发布单条身份；算法：重建时保留其历史bin选择器，其他工具仍使用原package选择器。
  const selection = type === 'mcp' && repositoryName === LANGCARE_MCP_RUNTIME.repository && revision === LANGCARE_MCP_RUNTIME.revision
    && componentId === `mcp:npm:${LANGCARE_MCP_RUNTIME.packageName}` && sourceName === 'fhir_create'
    && rawSelection === LANGCARE_MCP_RUNTIME.packageName ? 'langcare-mcp-fhir' : rawSelection
  // A revision mismatch must not inherit Formal trust, but the last reviewed
  // installation target remains useful for explicit candidate installation.
  const install = catalog === undefined
    ? (staleCatalog === undefined
      ? candidateInstall(type, repositoryName, revision, component)
      : { ...catalogInstall(staleCatalog, true), requiresAllowUnreviewed: true })
    : catalogInstall(catalog)
  return {
    schemaVersion: 1,
    id,
    type,
    provider,
    name: catalog === undefined || type === 'mcp' ? name : catalog.name,
    description: descriptionOverride ?? (catalog === undefined ? metadata.description : catalog.description.zh),
    source: { repository: source, revision },
    ...(selection === undefined ? {} : { selection }),
    ...(sourceName === undefined ? {} : { sourceName }),
    evidence,
    categories: catalog?.category === undefined ? metadata.categories : [...new Set([...metadata.categories, catalog.category])].sort(),
    trust: catalog === undefined ? 'candidate' : 'formal',
    ...(install === undefined ? {} : { install }),
    popularity: { kind: 'stars', value: metadata.stars },
    componentId: publishedRwaComponent ?? `${repositoryName}:${componentId}`,
    ...(mcpInventory === undefined ? {} : { mcpInventory }),
  }
}

/** Data: 3.4 Inventory, formal install catalog, and derived candidate metadata. Algorithm: emit one Entry per unit and one per MCP Tool. */
export function buildEntryIndex(inventoryRaw: unknown, catalogIndexRaw: unknown, candidateIndexRaw: unknown, inventoryDigest: string): EntryIndex {
  if (!DIGEST.test(inventoryDigest)) throw new Error('inventory digest must be SHA-256')
  const inventory = inventoryRepositories(inventoryRaw)
  const catalog = catalogDocuments(catalogIndexRaw)
  const candidateMetadata = candidateRepositoryMetadata(candidateIndexRaw)
  const byFile = new Map(catalog.documents.map(document => [document.file.toLowerCase(), document]))
  const byRepositoryType = new Map<string, CatalogDocument[]>()
  for (const document of catalog.documents) {
    const repository = repositoryIdentity(document.entry.source.repository)
    const key = `${document.entry.type}:${repository}`
    byRepositoryType.set(key, [...(byRepositoryType.get(key) ?? []), document])
  }
  const matchedCatalogFiles = new Set<string>()
  // A provider may have more than one reviewed installation target (for
  // example an older and a newer npm revision).  MCP tools are keyed by the
  // provider, so all targets for a provider are considered mapped once that
  // provider is present in the current Inventory.
  const seenMcpProviders = new Set<string>()
  const entries: CatalogUnitEntry[] = []
  const seenIds = new Set<string>()
  const sourceInventoryDigests: Record<string, string> = {}
  const specializedMcpInventories: SpecializedMcpInventoryRecord[] = []
  const revisionMismatches: CatalogRevisionMismatch[] = []
  let mcpProviders = 0
  let mcpProvidersWithEntries = 0
  let staticEmptyProviders = 0
  let unknownProviders = 0
  let formalMcpProviders = 0

  /** Data: normalized Entry. Algorithm: enforce global ID uniqueness before appending. */
  const add = (entry: CatalogUnitEntry): void => {
    if (seenIds.has(entry.id)) throw new Error(`duplicate normalized Entry id: ${entry.id}`)
    seenIds.add(entry.id)
    entries.push(entry)
  }

  for (const repository of inventory.repositories) {
    // Keep unavailable repositories in the upstream Inventory, while leaving
    // them out of the product index until a fixed revision is available.
    if (repository.scan_status === 'unavailable') continue
    const repositoryName = text(repository.repository, 'inventory repository.repository')
    const repositoryId = repositoryName.toLowerCase()
    if (excludedRepositoryReason(repositoryId) !== undefined) continue
    const source = text(repository.source, `${repositoryName}.source`)
    const inventoryRevision = text(repository.revision, `${repositoryName}.revision`)
    if (!REVISION.test(inventoryRevision)) throw new Error(`${repositoryName}.revision must be a full lowercase commit`)
    if (repositoryIdentity(source) !== repositoryId) throw new Error(`${repositoryName}.source does not match its repository identity`)
    const metadata = candidateMetadata.get(repositoryId) ?? { description: '', stars: 0, categories: [] }
    const groups = object(repository.components, `${repositoryName}.components`)
    if (!Array.isArray(groups.mcp)) throw new Error(`${repositoryName}.components.mcp must be an array`)
    const mcpComponents = groups.mcp.map((value, index) => object(value, `${repositoryName}.components.mcp[${index}]`))
    const mcpProviderIdsByComponent = mcpProviderIds(repositoryId, mcpComponents)
    for (const type of TYPES) {
      const rawComponents = groups[type]
      if (!Array.isArray(rawComponents)) throw new Error(`${repositoryName}.components.${type} must be an array`)
      for (const value of rawComponents) {
        const component = object(value, `${repositoryName}.${type}`)
        if (componentType(component.type, `${repositoryName}.${type}.type`) !== type) throw new Error(`${repositoryName} component type drift`)
        if (type === 'skill' && component.global_primary_source !== true) continue
        const componentId = text(component.component_id, `${repositoryName}.${type}.component_id`)
        const fullComponentId = `${repositoryName}:${componentId}`
        const formalResolution = formalResolutionFor(repositoryName, type, fullComponentId, inventoryRevision, byFile, byRepositoryType, component)
        const formal = formalResolution.matched
        if (formal !== undefined) matchedCatalogFiles.add(formal.file)
        if (formalResolution.stale !== undefined) matchedCatalogFiles.add(formalResolution.stale.file)
        const evidence = strings(component.evidence, `${fullComponentId}.evidence`)
        if (type === 'mcp') {
          mcpProviders += 1
          const inventoryRawValue = object(component.tool_inventory, `${fullComponentId}.tool_inventory`)
          const tools = strings(inventoryRawValue.tool_names, `${fullComponentId}.tool_inventory.tool_names`)
          const inventoryStatus = optionalText(inventoryRawValue.status, `${fullComponentId}.tool_inventory.status`)
          if (inventoryRawValue.observed_tool_count === null) {
            if (inventoryStatus !== 'unknown' || tools.length !== 0) throw new Error(`${fullComponentId} unknown MCP Tool inventory is inconsistent`)
            unknownProviders += 1
          } else if (tools.length !== integer(inventoryRawValue.observed_tool_count, `${fullComponentId}.tool_inventory.observed_tool_count`)) {
            throw new Error(`${fullComponentId} MCP Tool count does not reconcile`)
          }
          const inventoryModeValue = optionalText(inventoryRawValue.inventory_mode, `${fullComponentId}.tool_inventory.inventory_mode`)
          if (inventoryModeValue !== undefined && !['generic', 'specialized'].includes(inventoryModeValue)) throw new Error(`${fullComponentId}.tool_inventory.inventory_mode is unsupported`)
          const inventoryMode: McpInventoryMode = inventoryModeValue === 'specialized' ? 'specialized' : 'generic'
          const inventoryAdapter = inventoryMode === 'specialized'
            ? text(inventoryRawValue.source_adapter, `${fullComponentId}.tool_inventory.source_adapter`)
            : optionalText(inventoryRawValue.method, `${fullComponentId}.tool_inventory.method`) ?? 'generic-component-inventory'
          const inventoryCompleteness: McpInventoryCompleteness = inventoryMode === 'specialized' || inventoryStatus === 'observed-complete' || inventoryStatus === 'observed-runtime-snapshot'
            ? 'complete'
            : tools.length === 0
              ? 'empty'
              : 'lower-bound'
          const mcpInventory: McpInventoryAttribution = { mode: inventoryMode, adapter: inventoryAdapter, completeness: inventoryCompleteness }
          if (inventoryMode === 'specialized') {
            const provenanceIdentity = `${repositoryId}:${componentId}`
            const digest = text(inventoryRawValue.source_digest, `${fullComponentId}.tool_inventory.source_digest`)
            if (!DIGEST.test(digest)) throw new Error(`${fullComponentId} specialized inventory digest is invalid`)
            if (sourceInventoryDigests[provenanceIdentity] !== undefined) throw new Error(`${fullComponentId} specialized inventory provenance is duplicated`)
            sourceInventoryDigests[provenanceIdentity] = digest
            specializedMcpInventories.push({ repository: source, revision: inventoryRevision, componentId, adapter: inventoryAdapter, toolEntries: tools.length, digest })
          }
          if (tools.length > 0) mcpProvidersWithEntries += 1
          else if (inventoryRawValue.observed_tool_count !== null) staticEmptyProviders += 1
          if (formal !== undefined) formalMcpProviders += 1
          if (formalResolution.stale !== undefined) revisionMismatches.push({
            installTarget: formalResolution.stale.entry.id,
            repository: source,
            componentId: fullComponentId,
            inventoryRevision,
            catalogRevision: formalResolution.stale.entry.source.revision,
            affectedEntries: tools.length,
          })
          const provider = mcpProviderIdsByComponent.get(componentId)
          if (provider === undefined) throw new Error(`${fullComponentId} has no canonical MCP Provider id`)
          if (!seenMcpProviders.has(provider)) {
            seenMcpProviders.add(provider)
            for (const document of catalog.documents) {
              if (document.entry.type === 'mcp' && document.entry.providerRef === provider) matchedCatalogFiles.add(document.file)
            }
          }
          const toolEvidenceRows = Array.isArray(inventoryRawValue.evidence) ? inventoryRawValue.evidence.map((row, index) => object(row, `${fullComponentId}.tool_inventory.evidence[${index}]`)) : []
          const toolEvidenceByName = new Map<string, { paths: Set<string>; descriptions: Set<string> }>()
          for (const row of toolEvidenceRows) {
            const path = text(row.path, `${fullComponentId} Tool evidence path`)
            const description = optionalText(row.description, `${fullComponentId} Tool evidence description`)
            for (const toolName of strings(row.tool_names, `${fullComponentId} Tool evidence names`)) {
              const aggregate = toolEvidenceByName.get(toolName) ?? { paths: new Set<string>(), descriptions: new Set<string>() }
              aggregate.paths.add(path)
              if (description !== undefined) aggregate.descriptions.add(description)
              toolEvidenceByName.set(toolName, aggregate)
            }
          }
          const embeddedTools = Array.isArray(inventoryRawValue.tools)
            ? inventoryRawValue.tools.map((value, index) => {
              const row = object(value, `${fullComponentId}.tool_inventory.tools[${index}]`)
              return {
                name: text(row.name, `${fullComponentId}.tool_inventory.tools[${index}].name`),
                description: optionalText(row.description, `${fullComponentId}.tool_inventory.tools[${index}].description`),
                evidence: strings(row.evidence, `${fullComponentId}.tool_inventory.tools[${index}].evidence`),
              }
            })
            : undefined
          if (embeddedTools !== undefined && embeddedTools.map(tool => tool.name).join('\0') !== tools.join('\0')) throw new Error(`${fullComponentId} embedded MCP Tools do not reconcile with tool_names`)
          const siblingTargets = (byRepositoryType.get(`mcp:${repositoryName.toLowerCase()}`) ?? []).map(document => document.entry)
          for (const tool of tools) {
            const embedded = embeddedTools?.find(value => value.name === tool)
            const aggregate = toolEvidenceByName.get(tool)
            if ((aggregate?.descriptions.size ?? 0) > 1) throw new Error(`${fullComponentId} Tool ${tool} has conflicting descriptions`)
            const toolEvidence = [...new Set([...(aggregate?.paths ?? []), ...(embedded?.evidence ?? [])])]
            const toolCatalog = appleHealthCatalogTarget(repositoryName, inventoryRevision, fullComponentId, tool, siblingTargets)
              ?? biomcpAnalysisCatalogTarget(repositoryName, inventoryRevision, componentId, tool, siblingTargets)
              ?? (formal !== undefined && (formal.entry.verification.runtimeToolNames === undefined || formal.entry.verification.runtimeToolNames.includes(tool)) ? formal.entry : undefined)
            const description = (toolCatalog === undefined ? undefined : medicalGwasToolDescription(source, inventoryRevision, tool)
              ?? medicalPathwayCommonsToolDescription(source, inventoryRevision, tool))
              ?? embedded?.description ?? aggregate?.descriptions.values().next().value as string | undefined
            add(baseEntry(type, repository, component, tool, `${provider}/${entryUnit(tool, `${fullComponentId} Tool name`)}`, provider, toolCatalog, toolCatalog === undefined ? formalResolution.stale?.entry : undefined, metadata, [...new Set([...evidence, ...toolEvidence])].sort(), tool, description, mcpInventory))
          }
          continue
        }
        const provider = `${type}:${repositoryId}`
        const sourceName = type === 'skill'
          ? text(component.global_skill_entity_id, `${fullComponentId}.global_skill_entity_id`).replace(/^skill:/, '')
          : optionalText(component.entrypoint_name, `${fullComponentId}.entrypoint_name`) ?? optionalText(component.package_name, `${fullComponentId}.package_name`) ?? optionalText(component.selection, `${fullComponentId}.selection`) ?? componentId.replace(/^[^:]+:/, '')
        if (formalResolution.stale !== undefined) revisionMismatches.push({
          installTarget: formalResolution.stale.entry.id,
          repository: source,
          componentId: fullComponentId,
          inventoryRevision,
          catalogRevision: formalResolution.stale.entry.source.revision,
          affectedEntries: 1,
        })
        add(baseEntry(type, repository, component, sourceName, `${provider}/${slug(sourceName, fullComponentId)}`, provider, formal?.entry, formal === undefined ? formalResolution.stale?.entry : undefined, metadata, evidence, sourceName))
      }
    }
  }

  const everyCureDistribution = catalog.documents.find(({entry}) => isEveryCureMcpDistribution(entry) && entry.verification.runtimeTested)
  if (everyCureDistribution !== undefined) {
    const target = everyCureDistribution.entry
    for (const [index, entry] of entries.entries()) {
      if (entry.type !== 'mcp' || entry.componentId !== 'pascalwhoop/medical-mcps:mcp:python:medical-mcps'
        || entry.source.repository.toLowerCase() !== target.source.repository.toLowerCase() || entry.source.revision !== target.source.revision
        || !everyCureMcpTools.has(entry.sourceName ?? '') || !target.verification.runtimeToolNames?.includes(entry.sourceName ?? '')) continue
      entries[index] = { ...entry, trust: 'formal', install: catalogInstall(target) }
      matchedCatalogFiles.add(everyCureDistribution.file)
    }
  }
  const clickHouseDistribution = catalog.documents.find(document => isAppleHealthClickHouseDistribution(document.entry))
  if (clickHouseDistribution !== undefined) {
    for (const [index, entry] of entries.entries()) {
      const install = appleHealthClickHouseInstall(entry)
      if (install === undefined) continue
      entries[index] = { ...entry, install }
      matchedCatalogFiles.add(clickHouseDistribution.file)
    }
  }
  const medikodeDistribution = catalog.documents.find(document => isMedikodeReleaseDistribution(document.entry))
  if (medikodeDistribution !== undefined) {
    for (const [index, entry] of entries.entries()) {
      if (medikodeInstall(entry) === undefined) continue
      entries[index] = { ...entry, trust: 'formal', install: catalogInstall(medikodeDistribution.entry) }
      matchedCatalogFiles.add(medikodeDistribution.file)
    }
  }
  const deepResearchDistribution = catalog.documents.find(document => isDeepResearchInstallDistribution(document.entry))
  if (deepResearchDistribution !== undefined) {
    for (const [index, entry] of entries.entries()) {
      const routed = reviewedDeepResearchInstall(entry)
      if (routed === entry) continue
      entries[index] = { ...routed, trust: 'formal', install: catalogInstall(deepResearchDistribution.entry, true) }
      matchedCatalogFiles.add(deepResearchDistribution.file)
    }
  }
  for (const type of ['cli', 'mcp'] as const) {
    const local = catalog.documents.find(document => document.entry.type === type && isAactLocalDistribution(document.entry))
    if (local === undefined) continue
    for (const [index, entry] of entries.entries()) {
      if (entry.type !== type || !isAactLocalEntry(entry)) continue
      entries[index] = { ...entry, trust: 'formal', install: catalogInstall(local.entry) }
      matchedCatalogFiles.add(local.file)
      const hosted = catalog.documents.find(document => document.entry.type === type
        && document.entry.source.repository === AACT_LOCAL.repository && document.entry.source.revision === AACT_LOCAL.revision
        && document.entry.install.selector === AACT_LOCAL.originalSelector[type])
      if (hosted !== undefined) matchedCatalogFiles.add(hosted.file)
    }
  }
  const unmappedInstallTargets: string[] = []
  for (const document of catalog.documents) {
    if (matchedCatalogFiles.has(document.file)) continue
    if (excludedRepositoryReason(document.entry.source.repository) !== undefined) continue
    if (document.entry.type === 'mcp') {
      unmappedInstallTargets.push(document.entry.id)
      continue
    }
    const repositoryId = repositoryIdentity(document.entry.source.repository)
    const provider = `${document.entry.type}:${repositoryId}`
    const componentId = `formal:${document.entry.id}`
    const unitName = document.entry.name
    add({
      schemaVersion: 1,
      id: `${provider}/${slug(unitName, componentId)}`,
      type: document.entry.type,
      provider,
      name: document.entry.name,
      description: document.entry.description.zh,
      source: document.entry.source,
      evidence: document.entry.verification.evidence,
      categories: document.entry.category === undefined ? [] : [document.entry.category],
      trust: 'formal',
      install: catalogInstall(document.entry),
      componentId,
    })
    matchedCatalogFiles.add(document.file)
  }

  entries.sort((left, right) => left.id.localeCompare(right.id))
  const byType = Object.fromEntries(TYPES.map(type => {
    const selected = entries.filter(entry => entry.type === type)
    const formal = selected.filter(entry => entry.trust === 'formal').length
    return [type, { entries: selected.length, formal, candidate: selected.length - formal }]
  })) as EntryIndexCounts['byType']
  const installTargetsByType = Object.fromEntries(TYPES.map(type => [type, catalog.documents.filter(document => document.entry.type === type).length])) as Record<ComponentType, number>
  const formalEntries = entries.filter(entry => entry.trust === 'formal').length
  specializedMcpInventories.sort((left, right) => `${left.repository}:${left.componentId}`.localeCompare(`${right.repository}:${right.componentId}`))
  revisionMismatches.sort((left, right) => `${left.installTarget}:${left.componentId}`.localeCompare(`${right.installTarget}:${right.componentId}`))
  const specializedToolEntries = specializedMcpInventories.reduce((sum, record) => sum + record.toolEntries, 0)
  const mcpRevisionMismatches = revisionMismatches.filter(mismatch => mismatch.componentId.includes(':mcp:'))
  const entryDigest = `sha256:${sha256(entries.map(entry => stableJson(entryJson(entry))).join(''))}`
  const result: EntryIndex = {
    schemaVersion: 1,
    artifact: 'dsh-med-entry-index',
    countingUnit: 'entry',
    mcpUnit: 'tool',
    providerIsEntry: false,
    installTargetIsEntry: false,
    provenance: { inventoryDigest, inventorySchemaVersion: Number(inventory.root.schema_version), sourceInventoryDigests: Object.fromEntries(Object.entries(sourceInventoryDigests).sort(([left], [right]) => left.localeCompare(right))), catalogSourceDigest: catalog.sourceDigest, entryDigest },
    counts: {
      entries: entries.length,
      formalEntries,
      candidateEntries: entries.length - formalEntries,
      byType,
      installTargets: catalog.documents.length,
      installTargetsByType,
      mcp: {
        providers: mcpProviders,
        providersWithEntries: mcpProvidersWithEntries,
        staticEmptyProviders,
        unknownProviders,
        formalProviders: formalMcpProviders,
        toolEntries: byType.mcp.entries,
        formalToolEntries: byType.mcp.formal,
        specializedProviders: specializedMcpInventories.length,
        specializedToolEntries,
        genericProviders: mcpProviders - specializedMcpInventories.length,
        genericToolEntries: byType.mcp.entries - specializedToolEntries,
        revisionMismatchComponents: mcpRevisionMismatches.length,
        revisionMismatchToolEntries: mcpRevisionMismatches.reduce((sum, mismatch) => sum + mismatch.affectedEntries, 0),
      },
    },
    entries,
    specializedMcpInventories,
    revisionMismatches,
    unmappedInstallTargets: unmappedInstallTargets.sort(),
  }
  return replaceEntryIndexEntries(result, result.entries, { sourceDigest: catalog.sourceDigest, installTargets: result.counts.installTargets, installTargetsByType })
}

/** Data: module location. Algorithm: resolve the packaged Entry Index beside dist/. */
export function defaultEntryIndexPath(): string {
  return repoPath('entryIndex')
}

/** Data: optional index path. Algorithm: bound file shape/size, parse JSON, then validate all invariants. */
export async function loadEntryIndex(path = defaultEntryIndexPath()): Promise<EntryIndex> {
  const resolved = resolve(path)
  const rootDir = resolve(dirname(resolved), '..')
  await assertNoIntakePublication(rootDir)
  const { info } = await statDataFile(resolved)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024 * 1024) throw new Error('Entry Index must be a regular file no larger than 64 MiB')
  const parsed = parseEntryIndex(JSON.parse(await readDataText(resolved)))
  const index = replaceEntryIndexEntries(parsed, parsed.entries, { sourceDigest: parsed.provenance.catalogSourceDigest, installTargets: parsed.counts.installTargets, installTargetsByType: parsed.counts.installTargetsByType })
  const overridePath = resolve(rootDir, REPO_PATHS.devOverrides)
  const legacyMigrationPath = resolve(dirname(resolved), 'cli-entry-migrations.json')
  try {
    let rawMigrations: unknown[] | undefined
    try {
      const overrideInfo = await lstat(overridePath)
      if (!overrideInfo.isFile() || overrideInfo.isSymbolicLink() || overrideInfo.size > 8 * 1024 * 1024) throw new Error('Entry overrides must be a regular file no larger than 8 MiB')
      const raw = object(JSON.parse(await readFile(overridePath, 'utf8')), 'Entry overrides')
      if (raw.schemaVersion !== 1 || !Array.isArray(raw.cliMigrations)) throw new Error('Entry overrides CLI migrations schema is invalid')
      rawMigrations = raw.cliMigrations
    } catch (overrideError) {
      if ((overrideError as NodeJS.ErrnoException).code !== 'ENOENT') throw overrideError
      const migrationInfo = await lstat(legacyMigrationPath)
      if (!migrationInfo.isFile() || migrationInfo.isSymbolicLink() || migrationInfo.size > 1024 * 1024) throw new Error('CLI migration index must be a regular file no larger than 1 MiB')
      const raw = object(JSON.parse(await readFile(legacyMigrationPath, 'utf8')), 'CLI migrations')
      if (raw.schema_version !== 1 || !Array.isArray(raw.migrations)) throw new Error('CLI migrations schema is invalid')
      rawMigrations = raw.migrations
    }
    const migrations: Record<string, string[]> = {}
    const currentIds = new Set(index.entries.map(entry => entry.id))
    for (const value of rawMigrations) {
      const row = object(value, 'CLI migration')
      const previous = text(row.previous_id, 'CLI migration previous ID')
      if (!previous.startsWith('cli:') || !ENTRY_ID.test(previous) || !Array.isArray(row.replacements)) throw new Error('CLI migration identity is invalid')
      const replacements = row.replacements.map(value => text(object(value, 'CLI replacement').id, 'CLI replacement ID'))
      if (replacements.length === 0 || replacements.some(id => !id.startsWith('cli:') || !ENTRY_ID.test(id))) throw new Error('CLI migration replacements are invalid')
      // A custom QA slice need not contain all replacements.
      if (!currentIds.has(previous) && replacements.every(id => currentIds.has(id))) migrations[previous] = replacements
    }
    index.cliMigrations = migrations
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const aliases = await loadEntryAliases(resolve(dirname(resolved), 'entry-aliases.json'), new Set(index.entries.map(entry => entry.id)))
  if (aliases !== undefined) index.entryAliases = aliases
  return index
}

/** A read-only slice of a product archive already bound by the validated capability registry.
 * Global counts/digests belong to full catalog audits; every selected product still uses the same parser.
 */
export async function loadBoundEntrySlice(ids:string[],expectedSha256:string,path=defaultEntryIndexPath()):Promise<CatalogUnitEntry[]> {
  const { info }=await statDataFile(path)
  if(!info.isFile()||info.isSymbolicLink()||info.size>64*1024*1024||!DIGEST.test(`sha256:${expectedSha256}`))throw Error('invalid bound Entry slice input')
  const content=await readDataText(path)
  if(createHash('sha256').update(content).digest('hex')!==expectedSha256)throw Error('stale bound Entry archive')
  const raw=object(JSON.parse(content),'Entry slice')
  if(raw._locked!==true||raw.schema_version!==1||raw.artifact!=='dsh-med-entry-index'||raw.counting_unit!=='entry'||raw.mcp_unit!=='tool'||raw.provider_is_entry!==false||raw.install_target_is_entry!==false||!Array.isArray(raw.entries))throw Error('invalid bound Entry archive header')
  const wanted=new Set(ids),seen=new Set<string>(),selected=[]
  for(const row of raw.entries){const r=object(row,'Entry row'),id=text(r.id,'Entry id');if(seen.has(id))throw Error('duplicate bound Entry identity');seen.add(id);if(wanted.has(id))selected.push(parseEntry(r,'Bound Entry'))}
  if(selected.length!==wanted.size)throw Error('missing bound Entry identity')
  return selected
}

/** Data: user-supplied locator. Algorithm: distinguish a complete product Entry ID from legacy/direct schemes. */
export function isEntryId(value: string): boolean {
  return ENTRY_ID.test(value)
}

/** Data: one Entry. Algorithm: expose its shared target and only the overrides the target locator cannot carry. */
export function entryInstallRequest(entry: CatalogUnitEntry): EntryInstallRequest {
  if (entry.install === undefined) throw new Error(`Entry has no install target: ${entry.id}`)
  let source = entry.install.source
  const [repository, selector] = source.split('?', 2)
  if (entry.trust === 'candidate' && source.startsWith('github:') && !source.includes('#') && REVISION.test(entry.source.revision)
    && repository?.toLowerCase() === `github:${repositoryIdentity(entry.source.repository)}`
    && [...new URLSearchParams(selector).keys()].every(key => ['path', 'skill', 'bin'].includes(key))) {
    source += '#' + entry.source.revision
  }
  const directRemoteServerName = entry.install.source.startsWith('mcp+https://') ? entry.install.serverName : undefined
  const toolUniverseSelection = entry.type === 'mcp'
    && entry.mcpInventory?.adapter === 'tooluniverse-structured-config-v1'
    && !isPathwayCommonsEntry(entry) && !isToolUniverseDataEntry(entry)
    && entry.sourceName !== undefined
      ? { adapter: 'tooluniverse-structured-config-v1' as const, name: entry.sourceName }
      : undefined
  return {
    source,
    type: entry.type,
    ...(entry.install.profile === undefined ? {} : { profile: entry.install.profile }),
    ...(directRemoteServerName === undefined ? {} : { serverName: directRemoteServerName }),
    ...(toolUniverseSelection !== undefined ? { mcpToolSelection: toolUniverseSelection }
      : entry.type === 'mcp' && entry.sourceName !== undefined ? { mcpExpectedTool: entry.sourceName } : {}),
  }
}

/** Data: one product Entry. Algorithm: project it to search while keeping Provider and install target as references. */
export function entryIndexResult(entry: CatalogUnitEntry): SearchResult {
  const support = loadEntrySupport(entry)
  const useClickHouse = entry.install?.source === APPLE_HEALTH_CLICKHOUSE_TARGET && appleHealthClickHouseInstall(entry) !== undefined
  const useAcmSource = (entry.install?.source === PAPER_SEARCH_ACM_TARGET || entry.install?.source === PAPER_SEARCH_ACM_SPECIFIER)
    && paperSearchAcmInstall(entry) !== undefined
  const useIeeeSource = entry.install?.source === PAPER_SEARCH_ACM_TARGET && paperSearchIeeeInstall(entry) !== undefined
  const inactiveTool = entry.type === 'mcp' && !useClickHouse && !useAcmSource && !useIeeeSource
    ? reviewedInactiveMcpTool(entry.source.repository, entry.source.revision, entry.sourceName) : undefined
  return {
    id: entry.id,
    type: entry.type,
    name: entry.name,
    description: entry.description,
    provider: entry.provider,
    source: entry.source.repository,
    ...(entry.install === undefined ? {} : { installSource: entry.id }),
    ...(entry.install?.requiredEnvRefs?.length ? { requiredEnvRefs: entry.install.requiredEnvRefs } : {}),
    verification: entry.install?.verification ?? 'listed',
    installability: inactiveTool !== undefined ? 'unsupported' : support === undefined ? entry.install?.installability ?? 'unsupported' : 'configure',
    requiresAllowUnreviewed: entry.install?.requiresAllowUnreviewed ?? true,
    ...(entry.popularity === undefined ? {} : { popularity: entry.popularity }),
    categories: entry.categories,
    score: 0,
    ...(support === undefined ? {} : { configuration: support.configuration, installationObservation: support.installationObservation }),
    metadata: {
      entryTrust: entry.trust,
      entryProvider: entry.provider,
      componentId: entry.componentId,
      revision: entry.source.revision,
      ...(entry.mcpInventory === undefined ? {} : {
        inventoryMode: entry.mcpInventory.mode,
        inventoryAdapter: entry.mcpInventory.adapter,
        inventoryCompleteness: entry.mcpInventory.completeness,
      }),
      ...(entry.selection === undefined ? {} : { selection: entry.selection }),
      ...(entry.sourceName === undefined ? {} : { sourceName: entry.sourceName }),
      ...(entry.install?.source === undefined ? { unsupportedReason: 'this Entry has no reviewed or inspectable install target' } : { installTarget: entry.install.source }),
      ...(inactiveTool === undefined ? {} : { unsupportedReason: inactiveTool }),
      ...(entry.install?.profile === undefined ? {} : { profile: entry.install.profile }),
      ...(entry.install?.serverName === undefined ? {} : { serverName: entry.install.serverName }),
    },
  }
}

/** Data: sorted Entry Index and exact ID. Algorithm: use binary search without fuzzy identity matching. */
export function findEntry(index: EntryIndex, id: string): CatalogUnitEntry | undefined {
  let low = 0
  let high = index.entries.length - 1
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const entry = index.entries[middle]!
    const compared = entry.id.localeCompare(id)
    if (compared === 0) return entry
    if (compared < 0) low = middle + 1
    else high = middle - 1
  }
  const aliasTarget = index.entryAliases?.[id] ?? resolveBundledEntryAlias(id)
  if (aliasTarget !== undefined && aliasTarget !== id) return findEntry(index, aliasTarget)
  if (id.startsWith('cli:')) {
    const migrated = index.cliMigrations?.[id]
    if (migrated !== undefined) throw new Error(`CLI Entry ${id} has a corrected implementation identity. Select explicitly: ${migrated.join(', ')}`)
    const replacements = index.entries.filter(entry => entry.type === 'cli' && entry.selection !== undefined
      && entry.componentId.includes(':cli:') && entry.componentId !== `${repositoryIdentity(entry.source.repository)}:cli:${entry.selection}`
      && `${entry.provider}/${slug(entry.sourceName ?? entry.name, `${repositoryIdentity(entry.source.repository)}:cli:${entry.selection}`)}` === id)
    if (replacements.length > 1) throw new Error(`CLI Entry ${id} was split because multiple implementations share its command name. Select an implementation explicitly: ${replacements.map(entry => `${entry.id} (${entry.evidence.join(', ')})`).join('; ')}`)
  }
  return undefined
}
