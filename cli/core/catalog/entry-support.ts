import { lstatSync, readFileSync } from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { PACKAGE_ROOT, REPO_PATHS } from '../shared/paths.js'

export interface EntrySupportReferences {
  configuration: string
  installationObservation: string
  configurationSha256?: string
  installationObservationSha256?: string
}
export interface ConfigurationRequirement {
  name: string
  scope: 'client' | 'server' | 'integration'
  kind: 'environment' | 'endpoint' | 'oauth' | 'entrypoint' | 'header'
  required: boolean
  secret: boolean
  description: string
  condition?: string
}
export interface EntryConfiguration {
  source: { repository: string; revision: string; componentId: string }
  kind: 'library' | 'http-service'
  transport?: 'streamable-http' | 'sse'
  requirements: ConfigurationRequirement[]
  evidence: Array<{ path: string; sha256: string }>
}
export interface PackageInstallationObservation {
  source: { repository: string; revision: string; componentId: string }
  scope: 'source-package'
  checkedAt: string
  environment: { platform: string; node?: string }
  package: { name: string; version: string; directory: string }
  stages: { installation: 'passed'; activation: 'configure'; startup: 'unverified'; business: 'unverified' }
  evidence: Array<{ path: string; sha256: string }>
}
interface SupportedEntry {
  id: string
  componentId: string
  source: { repository: string; revision: string }
  install?: { source: string }
  support?: EntrySupportReferences
}
interface SupportBinding {
  repository: string
  revision: string
  componentId: string
  installSource: string
  entryIds: string[]
  references: EntrySupportReferences
}
interface SupportPolicy {
  excludedRepositories: Array<{ repository: string; reason: string }>
  bindings: SupportBinding[]
}
const root = PACKAGE_ROOT
const cache = new Map<string, unknown>()
const digests = new Map<string, string>()
const EVIDENCE_PREFIX = `${REPO_PATHS.devEvidenceDir}/`
const LEGACY_EVIDENCE_PREFIX = 'data/sources/'
function normalizeEvidencePath(path: string): string {
  return path.startsWith(LEGACY_EVIDENCE_PREFIX) ? `${EVIDENCE_PREFIX}${path.slice(LEGACY_EVIDENCE_PREFIX.length)}` : path
}
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}
function line(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) throw new Error(`${label} must be a nonempty line`)
  return value
}
function fields(row: Record<string, unknown>, allowed: string[], label: string): void {
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error(`${label} contains unsupported fields; credential values are not allowed`)
}
function source(value: unknown): EntryConfiguration['source'] {
  const row = object(value, 'support source')
  fields(row, ['repository', 'revision', 'componentId'], 'support source')
  const repository = line(row.repository, 'repository')
  const revision = line(row.revision, 'revision')
  const componentId = line(row.componentId, 'componentId')
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/i.test(repository) || !/^[a-f0-9]{40}$/.test(revision)) throw new Error('support source must use a GitHub repository and full revision')
  return { repository, revision, componentId }
}
export function parseEntrySupportReferences(value: unknown): EntrySupportReferences {
  const row = object(value, 'Entry support references')
  fields(row, ['configuration', 'installationObservation', 'configurationSha256', 'installationObservationSha256'], 'Entry support references')
  const configuration = line(row.configuration, 'configuration reference')
  const installationObservation = line(row.installationObservation, 'installation observation reference')
  const normalizedConfig = normalizeEvidencePath(configuration)
  const normalizedObs = normalizeEvidencePath(installationObservation)
  if (!/^domain_resources\/policies\/dev\/evidence\/configuration\/[a-z0-9-]+\.json$/.test(normalizedConfig)
    || !/^domain_resources\/policies\/dev\/evidence\/installations\/[a-z0-9-]+\.json$/.test(normalizedObs)) throw new Error('Entry support reference escaped its documented directory')
  for (const name of ['configurationSha256', 'installationObservationSha256']) {
    if (row[name] !== undefined && !/^[a-f0-9]{64}$/.test(line(row[name], name))) throw new Error('Entry support reference hash is invalid')
  }
  return { configuration, installationObservation,
    ...(row.configurationSha256 === undefined ? {} : { configurationSha256: String(row.configurationSha256) }),
    ...(row.installationObservationSha256 === undefined ? {} : { installationObservationSha256: String(row.installationObservationSha256) }),
  }
}
function read(path: string): unknown {
  const normalized = normalizeEvidencePath(path)
  if (cache.has(normalized)) return cache.get(normalized)
  const absolute = resolve(root, normalized)
  const bounded = relative(root, absolute)
  if (bounded.startsWith('..') || isAbsolute(bounded)) throw new Error('support path escaped the package')
  let cursor = root
  for (const part of bounded.split(/[\\/]/)) {
    cursor = resolve(cursor, part)
    const info = lstatSync(cursor)
    if (info.isSymbolicLink()) throw new Error('support files must not use symlinks')
  }
  const info = lstatSync(absolute)
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error('support data must be a bounded regular JSON file')
  const bytes = readFileSync(absolute)
  const value: unknown = JSON.parse(bytes.toString('utf8'))
  digests.set(normalized, createHash('sha256').update(bytes).digest('hex'))
  cache.set(normalized, value)
  return value
}
let policy: SupportPolicy | undefined
function loadPolicy(): SupportPolicy {
  if (policy !== undefined) return policy
  const doc = object(read(REPO_PATHS.devOverrides), 'Entry overrides policy')
  const row = doc.support !== undefined ? object(doc.support, 'Entry support policy') : doc
  fields(row, doc.support !== undefined ? ['excludedRepositories', 'bindings'] : ['schemaVersion', 'excludedRepositories', 'bindings'], 'Entry support policy')
  if (doc.schemaVersion !== 1 || !Array.isArray(row.excludedRepositories) || !Array.isArray(row.bindings)) throw new Error('Entry support policy schema is invalid')
  const excludedRepositories = row.excludedRepositories.map(value => {
    const item = object(value, 'excluded repository')
    fields(item, ['repository', 'reason'], 'excluded repository')
    const repository = line(item.repository, 'excluded repository')
    if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('excluded repository identity is invalid')
    return { repository: repository.toLowerCase(), reason: line(item.reason, 'exclusion reason') }
  })
  const ids = new Set<string>()
  const bindings = row.bindings.map(value => {
    const item = object(value, 'support binding')
    fields(item, ['repository', 'revision', 'componentId', 'installSource', 'entryIds', 'references'], 'support binding')
    const identity = source({ repository: item.repository, revision: item.revision, componentId: item.componentId })
    if (!Array.isArray(item.entryIds) || item.entryIds.length === 0) throw new Error('support binding must name its Entries')
    const entryIds = item.entryIds.map(value => line(value, 'support Entry ID'))
    for (const id of entryIds) {
      if (ids.has(id) || !/^mcp:[a-z0-9._-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/.test(id)) throw new Error('support Entry ID is invalid or duplicated')
      ids.add(id)
    }
    const references = parseEntrySupportReferences(item.references)
    if (references.configurationSha256 === undefined || references.installationObservationSha256 === undefined) throw new Error('policy bindings must pin their configuration and observation hashes')
    return { ...identity, installSource: line(item.installSource, 'install source'), entryIds, references }
  })
  return policy = { excludedRepositories, bindings }
}
export function excludedRepositoryReason(repository: string): string | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '').toLowerCase()
  return loadPolicy().excludedRepositories.find(item => item.repository === key)?.reason
}
export function entrySupportReferences(entry: SupportedEntry): EntrySupportReferences | undefined {
  const binding = loadPolicy().bindings.find(item => item.entryIds.includes(entry.id)
    && item.repository.toLowerCase() === entry.source.repository.toLowerCase() && item.revision === entry.source.revision
    && item.componentId === entry.componentId && item.installSource === entry.install?.source)
  return binding === undefined ? undefined : { ...binding.references }
}
function evidence(value: unknown): Array<{ path: string; sha256: string }> {
  if (!Array.isArray(value) || value.length === 0) throw new Error('support evidence must be a nonempty array')
  return value.map(item => {
    const row = object(item, 'support evidence')
    fields(row, ['path', 'sha256'], 'support evidence')
    const path = line(row.path, 'evidence path')
    const sha256 = line(row.sha256, 'evidence hash')
    if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..') || /^[a-z]+:/i.test(path) || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error('support evidence path or hash is invalid')
    return { path, sha256 }
  })
}
export function parseEntryConfiguration(value: unknown): EntryConfiguration {
  const row = object(value, 'configuration')
  fields(row, ['source', 'kind', 'transport', 'requirements', 'evidence'], 'configuration')
  if (!['library', 'http-service'].includes(String(row.kind)) || !Array.isArray(row.requirements)) throw new Error('configuration schema is invalid')
  if (row.transport !== undefined && !['streamable-http', 'sse'].includes(String(row.transport))) throw new Error('configuration transport is invalid')
  const requirements = row.requirements.map(value => {
    const item = object(value, 'configuration requirement')
    fields(item, ['name', 'scope', 'kind', 'required', 'secret', 'description', 'condition'], 'configuration requirement')
    if (!['client', 'server', 'integration'].includes(String(item.scope)) || !['environment', 'endpoint', 'oauth', 'entrypoint', 'header'].includes(String(item.kind))
      || typeof item.required !== 'boolean' || typeof item.secret !== 'boolean') throw new Error('configuration requirement schema is invalid')
    const name = line(item.name, 'configuration name')
    if (item.kind === 'environment' && !/^[A-Z][A-Z0-9_]{1,63}$/.test(name)) throw new Error('configuration environment name is invalid')
    return { name, scope: item.scope, kind: item.kind, required: item.required, secret: item.secret,
      description: line(item.description, 'configuration description'), ...(item.condition === undefined ? {} : { condition: line(item.condition, 'configuration condition') }) } as ConfigurationRequirement
  })
  return { source: source(row.source), kind: row.kind as EntryConfiguration['kind'], ...(row.transport === undefined ? {} : { transport: row.transport as 'streamable-http' | 'sse' }), requirements, evidence: evidence(row.evidence) }
}
export function parsePackageInstallationObservation(value: unknown): PackageInstallationObservation {
  const row = object(value, 'package observation')
  fields(row, ['source', 'scope', 'checkedAt', 'environment', 'package', 'stages', 'evidence'], 'package observation')
  const stages = object(row.stages, 'package observation stages')
  fields(stages, ['installation', 'activation', 'startup', 'business'], 'package observation stages')
  if (row.scope !== 'source-package' || stages.installation !== 'passed' || stages.activation !== 'configure' || stages.startup !== 'unverified' || stages.business !== 'unverified') throw new Error('package observation cannot confer activation, startup or business success')
  const checkedAt = line(row.checkedAt, 'observation date')
  if (!/^\d{4}-\d{2}-\d{2}T.*Z$/.test(checkedAt) || !Number.isFinite(Date.parse(checkedAt))) throw new Error('observation date is invalid')
  const environment = object(row.environment, 'observation environment')
  fields(environment, ['platform', 'node'], 'observation environment')
  const pkg = object(row.package, 'observed package')
  fields(pkg, ['name', 'version', 'directory'], 'observed package')
  return { source: source(row.source), scope: 'source-package', checkedAt,
    environment: { platform: line(environment.platform, 'platform'), ...(environment.node === undefined ? {} : { node: line(environment.node, 'node') }) },
    package: { name: line(pkg.name, 'package name'), version: line(pkg.version, 'package version'), directory: line(pkg.directory, 'package directory') },
    stages: { installation: 'passed', activation: 'configure', startup: 'unverified', business: 'unverified' }, evidence: evidence(row.evidence) }
}
export function loadEntrySupport(entry: SupportedEntry): { configuration: EntryConfiguration; installationObservation: PackageInstallationObservation } | undefined {
  if (entry.support === undefined) return undefined
  const references = entrySupportReferences(entry)
  const published = parseEntrySupportReferences(entry.support)
  if (references === undefined || normalizeEvidencePath(published.configuration) !== normalizeEvidencePath(references.configuration)
    || normalizeEvidencePath(published.installationObservation) !== normalizeEvidencePath(references.installationObservation)
    || (published.configurationSha256 !== undefined && published.configurationSha256 !== references.configurationSha256)
    || (published.installationObservationSha256 !== undefined && published.installationObservationSha256 !== references.installationObservationSha256)) throw new Error('Entry support does not match its exact source, component and install target')
  const configPath = normalizeEvidencePath(references.configuration)
  const obsPath = normalizeEvidencePath(references.installationObservation)
  const configuration = parseEntryConfiguration(read(configPath))
  const installationObservation = parsePackageInstallationObservation(read(obsPath))
  if (digests.get(configPath) !== references.configurationSha256 || digests.get(obsPath) !== references.installationObservationSha256) throw new Error('Entry support payload hash mismatch')
  for (const item of installationObservation.evidence) {
    const evidencePath = normalizeEvidencePath(item.path)
    if (!/^domain_resources\/policies\/dev\/evidence\/installations\/evidence\/[a-z0-9-]+\/[a-z0-9-]+\.json$/.test(evidencePath)) throw new Error('installation evidence escaped its documented directory')
    const rawEvidence = read(evidencePath)
    if (digests.get(evidencePath) !== item.sha256) throw new Error('installation evidence hash mismatch')
    if (evidencePath.endsWith('/package-check-receipt.json')) {
      const receipt = object(rawEvidence, 'package receipt')
      if (receipt.kind !== 'configured-source-package-check' || receipt.repository !== installationObservation.source.repository
        || receipt.revision !== installationObservation.source.revision || receipt.packageName !== installationObservation.package.name
        || receipt.version !== installationObservation.package.version || receipt.platform !== installationObservation.environment.platform
        || receipt.sourceDeclarationsPreserved !== true || receipt.activation !== 'configure' || receipt.startup !== 'unverified' || receipt.business !== 'unverified') {
        throw new Error('installation observation does not match its actual package receipt')
      }
    }
  }
  for (const identity of [configuration.source, installationObservation.source]) {
    if (identity.repository.toLowerCase() !== entry.source.repository.toLowerCase() || identity.revision !== entry.source.revision || identity.componentId !== entry.componentId) throw new Error('Entry support source identity mismatch')
  }
  return { configuration, installationObservation }
}

/** Filter the product projection after validating the complete source Inventory counts. */
export function applyCandidateExclusions(raw: unknown): unknown {
  const index = object(raw, 'candidate projection')
  if (!Array.isArray(index.repositories) || !Array.isArray(index.components) || !Array.isArray(index.discoveries)) throw new Error('candidate projection arrays are missing')
  const repositories = index.repositories.map(value => object(value, 'candidate repository')).filter(row => excludedRepositoryReason(line(row.repository, 'candidate repository')) === undefined)
  const components = index.components.map(value => object(value, 'candidate component')).filter(row => excludedRepositoryReason(line(row.repository, 'candidate repository')) === undefined)
  const discoveries = index.discoveries.map(value => object(value, 'candidate discovery')).filter(row => excludedRepositoryReason(line(row.source, 'candidate source')) === undefined)
  if (repositories.length === index.repositories.length && components.length === index.components.length && discoveries.length === index.discoveries.length) return raw
  const counts = object(index.counts, 'candidate counts')
  const kinds = Object.keys(object(counts.by_kind, 'candidate kind counts'))
  const types = ['dsh-plugin', 'skill', 'mcp', 'cli']
  const typeOf = (row: Record<string, unknown>): string => String(row.kind).endsWith('-mcp') ? 'mcp' : String(row.kind)
  const byType = Object.fromEntries(types.map(type => [type, components.filter(row => typeOf(row) === type).length]))
  const discoveriesByType = Object.fromEntries(types.map(type => [type, discoveries.filter(row => row.type === type).length]))
  const resolved = components.filter(row => row.repository_source_resolved === true).length
  const identified = components.filter(row => row.component_identified === true).length
  const installResolved = components.filter(row => row.install_source_resolved === true).length
  return { ...index, repositories, components, discoveries, counts: { ...counts,
    repositories: repositories.length, components: components.length,
    by_kind: Object.fromEntries(kinds.map(kind => [kind, components.filter(row => row.kind === kind).length])), by_type: byType,
    complete_repository_scans: repositories.filter(row => row.scan_status === 'complete').length,
    partial_repository_scans: repositories.filter(row => row.scan_status === 'partial').length,
    repository_sources_resolved: resolved, repository_sources_unresolved: components.length - resolved,
    identified_components: identified, unidentified_components: components.length - identified,
    install_sources_resolved: installResolved, install_sources_unresolved: components.length - installResolved,
    discoveries: discoveries.length, discoveries_by_type: discoveriesByType,
    items: components.length + discoveries.length,
    items_by_type: Object.fromEntries(types.map(type => [type, byType[type]! + discoveriesByType[type]!])),
  } }
}
