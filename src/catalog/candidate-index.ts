// LOCKED: false

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ComponentType, Installability, SearchResult } from './marketplace-types.js'
import { excludedRepositoryReason } from '../entry/entry-support.js'
import { generatedCandidateSource } from '../authoring/generated-mcp-binding.js'

export type CandidateKind = 'dsh-plugin' | 'skill' | 'mcp' | 'npm-mcp' | 'python-mcp' | 'remote-mcp' | 'cli'

export interface CandidateRepository {
  repository: string
  source: string
  revision: string
  description: string
  stars: number
  scope: string
  screeningDecision: 'pass' | 'review'
  scanStatus: 'complete' | 'partial'
  domainCategories: string[]
}

export interface CandidateComponent {
  kind: CandidateKind
  source: string
  repository: string
  selection?: string
  name?: string
  repositorySourceResolved: boolean
  componentIdentified: boolean
  installSourceResolved: boolean
}

export interface CandidateDiscovery {
  type: ComponentType
  name: string
  description: string
  source: string
  provider: string
  decision: 'rejected-by-initial-screening' | 'external-source'
  stars: number
  categories: string[]
  reason: string
}

export interface CandidateIndex {
  trustBoundary: string
  provenance: Record<string, unknown>
  counts: {
    repositories: number
    components: number
    byKind: Record<CandidateKind, number>
    byType: Record<ComponentType, number>
    completeRepositoryScans: number
    partialRepositoryScans: number
    repositorySourcesResolved: number
    repositorySourcesUnresolved: number
    identifiedComponents: number
    unidentifiedComponents: number
    installSourcesResolved: number
    installSourcesUnresolved: number
    discoveries: number
    discoveriesByType: Record<ComponentType, number>
    items: number
    itemsByType: Record<ComponentType, number>
  }
  repositories: CandidateRepository[]
  components: CandidateComponent[]
  discoveries: CandidateDiscovery[]
}

const CANDIDATE_KINDS = new Set<CandidateKind>(['dsh-plugin', 'skill', 'mcp', 'npm-mcp', 'python-mcp', 'remote-mcp', 'cli'])
const COMPONENT_TYPES: ComponentType[] = ['dsh-plugin', 'skill', 'mcp', 'cli']
const GITHUB_SOURCE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const REVISION = /^[a-f0-9]{40}$/
const NPM_SOURCE = /^npm:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const PYPI_SOURCE = /^pypi:[A-Za-z0-9][A-Za-z0-9._-]*$/
const PINNED_GITHUB_SOURCE = /^github:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\?path=([^#]+))?#([a-f0-9]{40})$/
const ENTRYPOINT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/

// Data: one 04 source_ok locator and its claimed repository.
// Algorithm: accept only a same-repository, full-SHA GitHub source with a safe optional subpath.
function pinnedGithubCandidateSource(source: string, repository: string): boolean {
  const match = source.match(PINNED_GITHUB_SOURCE)
  if (match === null || match[1]!.toLowerCase() !== repository.toLowerCase()) return false
  if (match[2] === undefined) return true
  try {
    const path = decodeURIComponent(match[2])
    return !/[\u0000-\u001f\u007f:?#]/.test(path) && !path.startsWith('/') && safeSubpath(path)
  } catch { return false }
}

function publicComponentType(value: unknown, label: string): ComponentType {
  const type = text(value, label) as ComponentType
  if (!COMPONENT_TYPES.includes(type)) throw new Error(`${label} is unsupported`)
  return type
}

function safeHttpsUrl(value: unknown, label: string): string {
  const raw = text(value, label)
  let url: URL
  try { url = new URL(raw) } catch { throw new Error(`${label} must be a valid URL`) }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new Error(`${label} must be a credential-free HTTPS URL`)
  return url.toString()
}

// Data: one candidate remote MCP endpoint.
// Algorithm: require credential-free HTTPS with no query or fragment so installer control fields remain unambiguous.
function safeRemoteMcpSource(source: string): boolean {
  try {
    const endpoint = new URL(source)
    return endpoint.protocol === 'https:' && endpoint.hostname !== '' && endpoint.username === '' && endpoint.password === '' && endpoint.search === '' && endpoint.hash === ''
  } catch {
    return false
  }
}

// Data: one unknown JSON value and a boundary label.
// Algorithm: accept only a non-array object and expose its string-keyed fields.
function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

// Data: one unknown JSON value and a boundary label.
// Algorithm: accept one non-empty string without control characters.
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw new Error(`${label} must be a safe non-empty string`)
  return value.trim()
}

// Data: one unknown JSON value and a boundary label.
// Algorithm: accept one finite non-negative integer.
function count(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative integer`)
  return value as number
}

// Data: one unknown candidate kind.
// Algorithm: validate it against the supported resolved and unresolved candidate kinds.
function candidateKind(value: unknown, label: string): CandidateKind {
  const kind = text(value, label) as CandidateKind
  if (!CANDIDATE_KINDS.has(kind)) throw new Error(`${label} is unsupported`)
  return kind
}

// Data: one source-submission kind.
// Algorithm: collapse generic, npm, Python, and remote MCP variants into the public MCP component type.
export function candidateType(kind: CandidateKind): ComponentType {
  if (kind === 'mcp' || kind === 'npm-mcp' || kind === 'python-mcp' || kind === 'remote-mcp') return 'mcp'
  return kind
}

// Data: one generated candidate-index document.
// Algorithm: validate repository/component identities and reconcile all declared counts.
export function parseCandidateIndex(raw: unknown): CandidateIndex {
  const root = object(raw, 'candidate index')
  if (root._locked !== false || root.schema_version !== 2 || root.artifact !== 'dsh-med-candidate-index') throw new Error('candidate index identity is unsupported')
  const rawCounts = object(root.counts, 'candidate index.counts')
  const rawByKind = object(rawCounts.by_kind, 'candidate index.counts.by_kind')
  const rawByType = object(rawCounts.by_type, 'candidate index.counts.by_type')
  if (!Array.isArray(root.repositories) || !Array.isArray(root.components) || !Array.isArray(root.discoveries)) throw new Error('candidate index repositories/components/discoveries must be arrays')

  const repositories = root.repositories.map((rawRepository, index): CandidateRepository => {
    const value = object(rawRepository, `candidate index.repositories[${index}]`)
    const repository = text(value.repository, `candidate index.repositories[${index}].repository`)
    const source = text(value.source, `${repository}.source`).replace(/\/$/, '')
    const revision = text(value.revision, `${repository}.revision`)
    const screeningDecision = text(value.screening_decision, `${repository}.screening_decision`)
    const scanStatus = text(value.scan_status, `${repository}.scan_status`)
    if (!GITHUB_REPOSITORY.test(repository) || !GITHUB_SOURCE.test(source) || source.toLowerCase() !== `https://github.com/${repository}`.toLowerCase()) throw new Error(`${repository} has an invalid GitHub identity`)
    if (!REVISION.test(revision)) throw new Error(`${repository} revision must be immutable`)
    if (!['pass', 'review'].includes(screeningDecision)) throw new Error(`${repository} screening decision is invalid`)
    if (!['complete', 'partial'].includes(scanStatus)) throw new Error(`${repository} scan status is invalid`)
    if (!Array.isArray(value.domain_categories)) throw new Error(`${repository}.domain_categories must be an array`)
    const domainCategories = value.domain_categories.map((category, categoryIndex) => text(category, `${repository}.domain_categories[${categoryIndex}]`))
    return {
      repository,
      source,
      revision,
      description: typeof value.description === 'string' ? value.description.trim() : '',
      stars: count(value.stars, `${repository}.stars`),
      scope: text(value.scope, `${repository}.scope`),
      screeningDecision: screeningDecision as CandidateRepository['screeningDecision'],
      scanStatus: scanStatus as CandidateRepository['scanStatus'],
      domainCategories,
    }
  })
  const repositoriesByName = new Map(repositories.map(repository => [repository.repository.toLowerCase(), repository]))
  if (repositoriesByName.size !== repositories.length) throw new Error('candidate index contains duplicate repositories')

  const componentKeys = new Set<string>()
  const components = root.components.map((rawComponent, index): CandidateComponent => {
    const value = object(rawComponent, `candidate index.components[${index}]`)
    const kind = candidateKind(value.kind, `candidate index.components[${index}].kind`)
    const source = text(value.source, `candidate index.components[${index}].source`)
    const repository = text(value.repository, `candidate index.components[${index}].repository`)
    const selection = value.selection === undefined ? undefined : text(value.selection, `candidate index.components[${index}].selection`)
    const name = value.name === undefined ? undefined : text(value.name, `candidate index.components[${index}].name`)
    if (typeof value.repository_source_resolved !== 'boolean') throw new Error(`candidate index.components[${index}].repository_source_resolved must be boolean`)
    if (typeof value.component_identified !== 'boolean') throw new Error(`candidate index.components[${index}].component_identified must be boolean`)
    if (typeof value.install_source_resolved !== 'boolean') throw new Error(`candidate index.components[${index}].install_source_resolved must be boolean`)
    if (!repositoriesByName.has(repository.toLowerCase())) throw new Error(`candidate component references unknown repository ${repository}`)
    if (['dsh-plugin', 'skill', 'mcp'].includes(kind) && !GITHUB_SOURCE.test(source)) throw new Error(`${kind} candidate source must be GitHub`)
    if (kind === 'cli' && ![GITHUB_SOURCE.test(source), NPM_SOURCE.test(source), PYPI_SOURCE.test(source), pinnedGithubCandidateSource(source, repository)].some(Boolean)) throw new Error('CLI candidate source is invalid')
    if (kind === 'npm-mcp' && !NPM_SOURCE.test(source) && !pinnedGithubCandidateSource(source, repository)) throw new Error('npm MCP candidate source is invalid')
    if (kind === 'python-mcp' && !PYPI_SOURCE.test(source) && !pinnedGithubCandidateSource(source, repository)
      && !generatedCandidateSource(repository, repositoriesByName.get(repository.toLowerCase())!.revision, selection, source)) throw new Error('Python MCP candidate source is invalid')
    if (kind === 'remote-mcp' && !safeRemoteMcpSource(source)) throw new Error('remote MCP candidate source is invalid')
    if (value.repository_source_resolved !== true) throw new Error(`${repository} candidate repository source must be pinned`)
    if (value.install_source_resolved === true && value.component_identified !== true) throw new Error('an install source requires an identified component')
    if ((kind === 'npm-mcp' || kind === 'python-mcp' || kind === 'remote-mcp') && value.install_source_resolved !== true) throw new Error(`${kind} candidate install source must be resolved`)
    const key = JSON.stringify([kind, source.toLowerCase(), selection ?? null, value.component_identified, value.install_source_resolved])
    if (componentKeys.has(key)) throw new Error(`candidate index contains duplicate component ${key}`)
    componentKeys.add(key)
    return {
      kind,
      source,
      repository,
      repositorySourceResolved: value.repository_source_resolved,
      componentIdentified: value.component_identified,
      installSourceResolved: value.install_source_resolved,
      ...(selection === undefined ? {} : { selection }),
      ...(name === undefined ? {} : { name }),
    }
  })

  const discoveryKeys = new Set<string>()
  const discoveries = root.discoveries.map((rawDiscovery, index): CandidateDiscovery => {
    const value = object(rawDiscovery, `candidate index.discoveries[${index}]`)
    const type = publicComponentType(value.type, `candidate index.discoveries[${index}].type`)
    const source = safeHttpsUrl(value.source, `candidate index.discoveries[${index}].source`)
    const decision = text(value.decision, `candidate index.discoveries[${index}].decision`)
    if (!['rejected-by-initial-screening', 'external-source'].includes(decision)) throw new Error(`candidate index.discoveries[${index}].decision is unsupported`)
    if (!Array.isArray(value.categories)) throw new Error(`candidate index.discoveries[${index}].categories must be an array`)
    const categories = value.categories.map((item, categoryIndex) => text(item, `candidate index.discoveries[${index}].categories[${categoryIndex}]`))
    const key = `${type}\0${source.toLowerCase()}`
    if (discoveryKeys.has(key)) throw new Error(`candidate index contains duplicate discovery ${key}`)
    discoveryKeys.add(key)
    return {
      type,
      name: text(value.name, `candidate index.discoveries[${index}].name`),
      description: typeof value.description === 'string' ? value.description.trim() : '',
      source,
      provider: text(value.provider, `candidate index.discoveries[${index}].provider`),
      decision: decision as CandidateDiscovery['decision'],
      stars: count(value.stars, `candidate index.discoveries[${index}].stars`),
      categories,
      reason: typeof value.reason === 'string' ? value.reason.trim() : '',
    }
  })

  const byKind = Object.fromEntries([...CANDIDATE_KINDS].map(kind => [kind, count(rawByKind[kind], `candidate index.counts.by_kind.${kind}`)])) as Record<CandidateKind, number>
  const byType = Object.fromEntries(COMPONENT_TYPES.map(type => [type, count(rawByType[type], `candidate index.counts.by_type.${type}`)])) as Record<ComponentType, number>
  const declaredRepositories = count(rawCounts.repositories, 'candidate index.counts.repositories')
  const declaredComponents = count(rawCounts.components, 'candidate index.counts.components')
  const repositorySourcesResolved = count(rawCounts.repository_sources_resolved, 'candidate index.counts.repository_sources_resolved')
  const repositorySourcesUnresolved = count(rawCounts.repository_sources_unresolved, 'candidate index.counts.repository_sources_unresolved')
  const identifiedComponents = count(rawCounts.identified_components, 'candidate index.counts.identified_components')
  const unidentifiedComponents = count(rawCounts.unidentified_components, 'candidate index.counts.unidentified_components')
  const installSourcesResolved = count(rawCounts.install_sources_resolved, 'candidate index.counts.install_sources_resolved')
  const installSourcesUnresolved = count(rawCounts.install_sources_unresolved, 'candidate index.counts.install_sources_unresolved')
  const declaredDiscoveries = count(rawCounts.discoveries, 'candidate index.counts.discoveries')
  const declaredItems = count(rawCounts.items, 'candidate index.counts.items')
  const rawDiscoveriesByType = object(rawCounts.discoveries_by_type, 'candidate index.counts.discoveries_by_type')
  const rawItemsByType = object(rawCounts.items_by_type, 'candidate index.counts.items_by_type')
  const discoveriesByType = Object.fromEntries(COMPONENT_TYPES.map(type => [type, count(rawDiscoveriesByType[type], `candidate index.counts.discoveries_by_type.${type}`)])) as Record<ComponentType, number>
  const itemsByType = Object.fromEntries(COMPONENT_TYPES.map(type => [type, count(rawItemsByType[type], `candidate index.counts.items_by_type.${type}`)])) as Record<ComponentType, number>
  assert.equal(repositories.length, declaredRepositories, 'candidate repository count must reconcile')
  assert.equal(components.length, declaredComponents, 'candidate component count must reconcile')
  assert.equal(components.filter(component => component.repositorySourceResolved).length, repositorySourcesResolved, 'pinned repository-source count must reconcile')
  assert.equal(components.filter(component => !component.repositorySourceResolved).length, repositorySourcesUnresolved, 'unpinned repository-source count must reconcile')
  assert.equal(repositorySourcesResolved + repositorySourcesUnresolved, declaredComponents, 'repository-source counts must reconcile')
  assert.equal(components.filter(component => component.componentIdentified).length, identifiedComponents, 'identified component count must reconcile')
  assert.equal(components.filter(component => !component.componentIdentified).length, unidentifiedComponents, 'unidentified component count must reconcile')
  assert.equal(identifiedComponents + unidentifiedComponents, declaredComponents, 'component-identification counts must reconcile')
  assert.equal(components.filter(component => component.installSourceResolved).length, installSourcesResolved, 'resolved install-source count must reconcile')
  assert.equal(components.filter(component => !component.installSourceResolved).length, installSourcesUnresolved, 'unresolved install-source count must reconcile')
  assert.equal(installSourcesResolved + installSourcesUnresolved, declaredComponents, 'install-source counts must reconcile')
  assert.equal(discoveries.length, declaredDiscoveries, 'candidate discovery count must reconcile')
  assert.equal(declaredComponents + declaredDiscoveries, declaredItems, 'candidate item count must reconcile')
  for (const kind of CANDIDATE_KINDS) assert.equal(components.filter(component => component.kind === kind).length, byKind[kind], `${kind} count must reconcile`)
  for (const type of COMPONENT_TYPES) assert.equal(components.filter(component => candidateType(component.kind) === type).length, byType[type], `${type} count must reconcile`)
  for (const type of COMPONENT_TYPES) {
    assert.equal(discoveries.filter(discovery => discovery.type === type).length, discoveriesByType[type], `${type} discovery count must reconcile`)
    assert.equal(byType[type] + discoveriesByType[type], itemsByType[type], `${type} item count must reconcile`)
  }

  return {
    trustBoundary: text(root.trust_boundary, 'candidate index.trust_boundary'),
    provenance: object(root.provenance, 'candidate index.provenance'),
    counts: {
      repositories: declaredRepositories,
      components: declaredComponents,
      byKind,
      byType,
      completeRepositoryScans: count(rawCounts.complete_repository_scans, 'candidate index.counts.complete_repository_scans'),
      partialRepositoryScans: count(rawCounts.partial_repository_scans, 'candidate index.counts.partial_repository_scans'),
      repositorySourcesResolved,
      repositorySourcesUnresolved,
      identifiedComponents,
      unidentifiedComponents,
      installSourcesResolved,
      installSourcesUnresolved,
      discoveries: declaredDiscoveries,
      discoveriesByType,
      items: declaredItems,
      itemsByType,
    },
    repositories,
    components,
    discoveries,
  }
}

// Data: the built module location.
// Algorithm: resolve the packaged candidate directory next to dist and data.
export function defaultCandidateDirectory(): string {
  return resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'candidates')
}

// Data: one candidate directory override or the packaged default.
// Algorithm: reject links/oversized files, parse JSON, and validate count invariants.
export async function loadCandidateIndex(directory = defaultCandidateDirectory()): Promise<CandidateIndex> {
  const root = resolve(directory)
  const directoryInfo = await lstat(root)
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('candidate index directory must be a real directory')
  const path = resolve(root, 'index.json')
  if (dirname(path) !== root) throw new Error('candidate index path escaped its directory')
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024) throw new Error('candidate index must be one regular file no larger than 16 MiB')
  return parseCandidateIndex(JSON.parse(await readFile(path, 'utf8')))
}

// Data: reviewed promotions generated alongside the candidate index.
// Algorithm: hide only exact candidate keys that the readiness report maps to a formal catalog entry.
export async function loadResolvedCandidateKeys(directory = defaultCandidateDirectory()): Promise<Set<string>> {
  const root = resolve(directory)
  const path = resolve(root, 'missing-install-sources.json')
  if (dirname(path) !== root) throw new Error('candidate resolution path escaped its directory')
  const info = await lstat(path).catch(error => (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : Promise.reject(error))
  if (info === undefined) return new Set()
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) throw new Error('candidate resolution report must be one regular file no larger than 4 MiB')
  const document = JSON.parse(await readFile(path, 'utf8')) as { resolved_by_catalog?: unknown }
  if (!Array.isArray(document.resolved_by_catalog)) throw new Error('candidate resolution report is invalid')
  const keys = document.resolved_by_catalog.map((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row) || typeof (row as { componentKey?: unknown }).componentKey !== 'string') throw new Error(`candidate resolution row ${index + 1} is invalid`)
    return (row as { componentKey: string }).componentKey
  })
  return new Set(keys)
}

// Data: one imported component selection or source locator.
// Algorithm: derive the shortest human-readable component name without discarding its exact selection.
function candidateName(component: CandidateComponent): string {
  if (component.name !== undefined) return component.name
  if (component.selection !== undefined) return component.selection.split(':').at(-1)!.split('/').filter(Boolean).at(-1)!
  const source = component.source.replace(/\/$/, '').replace(/^(?:npm|pypi):/, '')
  return source.split('/').at(-1)!
}

// Data: one exact repository-relative candidate selection.
// Algorithm: reject traversal, backslashes, empty segments, and unbounded paths before rendering an install locator.
function safeSubpath(selection: string): boolean {
  const segments = selection.split('/')
  return selection.length <= 1024 && !selection.includes('\\') && segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

interface CandidateInstall {
  installability: Installability
  installSource?: string
  unsupportedReason?: string
}

// Data: one candidate plus its immutable repository revision.
// Algorithm: expose only install locators supported by current v0.1; preserve all other candidates as non-installable search results.
function candidateInstall(component: CandidateComponent, repository: CandidateRepository): CandidateInstall {
  if (!component.repositorySourceResolved) return { installability: 'unsupported', unsupportedReason: 'the repository source has not been pinned yet' }
  if (!component.componentIdentified) return { installability: 'unsupported', unsupportedReason: 'the repository is pinned, but no concrete component has been identified yet' }
  if (!component.installSourceResolved) return { installability: 'unsupported', unsupportedReason: 'the repository and component are identified, but the exact install target or entrypoint has not been resolved yet' }
  const github = `github:${repository.repository}`
  if (component.kind === 'skill') {
    if (component.selection === undefined) return { installability: 'inspect', installSource: `${github}#${repository.revision}` }
    if (!safeSubpath(component.selection)) return { installability: 'unsupported', unsupportedReason: 'candidate Skill selection is not a safe repository-relative path' }
    return { installability: 'inspect', installSource: `${github}?path=${encodeURIComponent(component.selection)}#${repository.revision}` }
  }
  if (component.kind === 'dsh-plugin') {
    if (component.selection === undefined) return { installability: 'inspect', installSource: `${github}#${repository.revision}` }
    if (!safeSubpath(component.selection)) return { installability: 'unsupported', unsupportedReason: 'candidate Plugin selection is not a safe repository-relative path' }
    return { installability: 'inspect', installSource: `${github}?path=${encodeURIComponent(component.selection)}#${repository.revision}` }
  }
  if (component.kind === 'npm-mcp') {
    if (pinnedGithubCandidateSource(component.source, repository.repository)) return { installability: 'inspect', installSource: component.source }
    if (component.selection === undefined || !ENTRYPOINT.test(component.selection)) return { installability: 'unsupported', unsupportedReason: 'npm MCP candidate has no unique executable bin' }
    return { installability: 'inspect', installSource: `${component.source}?bin=${encodeURIComponent(component.selection)}` }
  }
  if (component.kind === 'python-mcp') {
    if (generatedCandidateSource(repository.repository, repository.revision, component.selection, component.source)) return { installability: 'inspect', installSource: component.source }
    if (pinnedGithubCandidateSource(component.source, repository.repository)) return { installability: 'inspect', installSource: component.source }
    if (component.selection === undefined || !ENTRYPOINT.test(component.selection)) return { installability: 'unsupported', unsupportedReason: 'Python MCP candidate has no unique console-script entrypoint' }
    return { installability: 'inspect', installSource: `${component.source}?entrypoint=${encodeURIComponent(component.selection)}` }
  }
  if (component.kind === 'remote-mcp') {
    if (component.selection === undefined || !SERVER_NAME.test(component.selection)) return { installability: 'unsupported', unsupportedReason: 'remote MCP candidate has no safe server name' }
    return { installability: 'inspect', installSource: `mcp+${component.source}?serverName=${encodeURIComponent(component.selection)}` }
  }
  return { installability: 'unsupported', unsupportedReason: 'GitHub CLI candidates require exact package or release artifact metadata before installation' }
}

// Data: one loaded candidate index, normalized query, and selected public component types.
// Algorithm: match every term against component identity fields, then emit review-gated results without letting one broad repository description select all sibling components.
export function searchCandidateIndex(index: CandidateIndex, query: string, types: readonly ComponentType[]): SearchResult[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const repositories = new Map(index.repositories.map(repository => [repository.repository.toLowerCase(), repository]))
  const components: SearchResult[] = index.components.flatMap(component => {
    if (excludedRepositoryReason(component.repository) !== undefined) return []
    const type = candidateType(component.kind)
    if (!types.includes(type)) return []
    const repository = repositories.get(component.repository.toLowerCase())
    assert(repository !== undefined, 'candidate repository lookup must succeed after parsing')
    const name = candidateName(component)
    const haystack = [name, component.source, component.selection ?? '', repository.repository, repository.source].join(' ').toLowerCase()
    if (!terms.some(term => haystack.includes(term))) return []
    const install = candidateInstall(component, repository)
    const identity = createHash('sha256').update(`${component.kind}\0${component.source}\0${component.selection ?? ''}`).digest('hex').slice(0, 16)
    return [{
      id: `candidate:${type}:${identity}`,
      type,
      name,
      description: repository.description || `Imported ${component.kind} candidate from ${repository.repository}.`,
      provider: 'dsh-med-candidate-index',
      source: repository.source,
      ...(install.installSource === undefined ? {} : { installSource: install.installSource }),
      verification: 'listed',
      installability: install.installability,
      requiresAllowUnreviewed: true,
      ...(repository.stars === 0 ? {} : { popularity: { kind: 'stars' as const, value: repository.stars } }),
      categories: [...new Set([repository.scope, ...repository.domainCategories])],
      score: 0,
      metadata: {
        componentKey: [component.kind, component.repository, component.selection ?? '(unidentified)'].join(':'),
        candidateKind: component.kind,
        candidateSource: component.source,
        repositorySourceResolved: String(component.repositorySourceResolved),
        componentIdentified: String(component.componentIdentified),
        installSourceResolved: String(component.installSourceResolved),
        revision: repository.revision,
        screeningDecision: repository.screeningDecision,
        scanStatus: repository.scanStatus,
        selection: component.selection ?? '',
        trustBoundary: index.trustBoundary,
        ...(install.unsupportedReason === undefined ? {} : { unsupportedReason: install.unsupportedReason }),
      },
    }]
  })
  const discoveries: SearchResult[] = index.discoveries.flatMap(discovery => {
    if (!types.includes(discovery.type)) return []
    const haystack = `${discovery.name} ${discovery.description} ${discovery.source} ${discovery.provider} ${discovery.categories.join(' ')}`.toLowerCase()
    if (!terms.some(term => haystack.includes(term))) return []
    const identity = createHash('sha256').update(`${discovery.type}\0${discovery.source}`).digest('hex').slice(0, 16)
    return [{
      id: `candidate-source:${discovery.type}:${identity}`,
      type: discovery.type,
      name: discovery.name,
      description: discovery.description,
      provider: 'dsh-med-candidate-index',
      source: discovery.source,
      verification: 'listed' as const,
      installability: 'unsupported' as const,
      requiresAllowUnreviewed: true,
      ...(discovery.stars === 0 ? {} : { popularity: { kind: 'stars' as const, value: discovery.stars } }),
      categories: discovery.categories,
      score: 0,
      metadata: {
        discoveryProvider: discovery.provider,
        screeningDecision: discovery.decision,
        repositorySourceResolved: 'false',
        componentIdentified: 'false',
        installSourceResolved: 'false',
        unsupportedReason: discovery.reason || 'exact installation source or entrypoint has not been resolved yet',
        trustBoundary: index.trustBoundary,
      },
    }]
  })
  return [...components, ...discoveries]
}
