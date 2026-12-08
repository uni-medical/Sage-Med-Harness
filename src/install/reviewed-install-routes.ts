import { lstatSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogLocatorKey } from '../catalog/catalog-locator.js'
import type { CatalogUnitEntry } from '../entry/entry-index.js'
import { medikodeInstall } from '../adapters/medikode-install.js'

interface RouteBinding {
  repository: string
  revision: string
  componentId: string
  source: string
  registrySource: string
  catalogSource?: string
  installability: 'inspect' | 'configure' | 'unsupported'
  manifest: string
  entryIds: string[]
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('reviewed install route must be an object')
  return value as Record<string, unknown>
}
function text(value: unknown): string {
  if (typeof value !== 'string' || value.trim() !== value || value === '' || /[\r\n\0]/.test(value)) throw new Error('reviewed install route contains invalid text')
  return value
}
function fields(row: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error('reviewed install route contains unknown fields')
}

/** Durable selection policy contains no installation or runtime success verdict. */
export function parseReviewedInstallRoutes(value: unknown): RouteBinding[] {
  const root = object(value)
  fields(root, ['schemaVersion', 'basis', 'baselineCommit', 'baselineEntryIndexSha256', 'installationEvidenceSha256', 'bindings'])
  if (root.schemaVersion !== 1 || root.basis !== 'immutable-source-route-review' || !Array.isArray(root.bindings)
    || !/^[a-f0-9]{40}$/.test(text(root.baselineCommit))
    || !/^[a-f0-9]{64}$/.test(text(root.baselineEntryIndexSha256))
    || !/^[a-f0-9]{64}$/.test(text(root.installationEvidenceSha256))) throw new Error('reviewed install route policy is invalid')
  const seen = new Set<string>()
  return root.bindings.map(value => {
    const row = object(value)
    fields(row, ['repository', 'revision', 'componentId', 'source', 'registrySource', 'catalogSource', 'installability', 'manifest', 'entryIds'])
    const repository = text(row.repository), revision = text(row.revision), componentId = text(row.componentId)
    const source = text(row.source), registrySource = text(row.registrySource), manifest = text(row.manifest)
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(revision)
      || !componentId.startsWith(repository.slice('https://github.com/'.length) + ':')
      || !/^(npm|pypi):[^\s]+@[^\s]+$/.test(registrySource)
      || manifest.startsWith('/') || manifest.includes('\\') || manifest.split('/').includes('..')
      || !manifest.endsWith('package.json') && !manifest.endsWith('pyproject.toml')) throw new Error('reviewed install route identity is invalid')
    const prefix = 'github:' + repository.slice('https://github.com/'.length)
    if (!source.startsWith(prefix) || !['?', '#'].includes(source[prefix.length] ?? '') || !source.endsWith('#' + revision)) throw new Error('reviewed install route must pin its own repository and full revision')
    const query = source.slice(prefix.length, -(revision.length + 1))
    const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : query)
    for (const [key, value] of params) {
      if (!['path', 'bin'].includes(key) || params.getAll(key).length !== 1 || value === ''
        || key === 'path' && (value.startsWith('/') || value.includes('\\') || value.split('/').includes('..'))
        || key === 'bin' && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw new Error('reviewed install route has unsafe selection')
    }
    const installability = text(row.installability)
    if (!['inspect', 'configure', 'unsupported'].includes(installability) || !Array.isArray(row.entryIds) || row.entryIds.length === 0) throw new Error('reviewed install route must retain its pre-install state and Entry IDs')
    const entryIds = row.entryIds.map(value => {
      const id = text(value)
      if (!/^(mcp|cli):[a-z0-9._-]+\/[a-z0-9._-]+\/[a-z0-9._-]+$/.test(id) || seen.has(id)) throw new Error('reviewed install route Entry ID is invalid or duplicated')
      seen.add(id)
      return id
    })
    const catalogSource = row.catalogSource === undefined ? undefined : text(row.catalogSource)
    if (catalogSource !== undefined) {
      const locator = /^(github:[\w.-]+\/[\w.-]+)\?(cli|mcp)=[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.exec(catalogSource)
      if (locator === null || catalogLocatorKey(locator[1]!) !== catalogLocatorKey(repository)
        || entryIds.some(id => !id.startsWith(`${locator[2]}:`))) throw new Error('reviewed install route has an invalid catalog target')
    }
    return { repository, revision, componentId, source, registrySource, manifest, entryIds,
      ...(catalogSource === undefined ? {} : { catalogSource }),
      installability: installability as RouteBinding['installability'] }
  })
}

let bindings: RouteBinding[] | undefined
export function reviewedInstallRoutes(): RouteBinding[] {
  if (bindings !== undefined) return bindings
  const path = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'sources', 'reviewed-install-routes.json')
  const info = lstatSync(path)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) throw new Error('reviewed install route policy must be a bounded regular file')
  return bindings = parseReviewedInstallRoutes(JSON.parse(readFileSync(path, 'utf8')))
}

/** Keep an exact reviewed route through regeneration; changed identities need a new review. */
export function applyReviewedInstallRoute(entry: CatalogUnitEntry): CatalogUnitEntry {
  const publisherRelease = medikodeInstall(entry)
  if (publisherRelease !== undefined) return { ...entry, install: publisherRelease }
  const binding = reviewedInstallRoutes().find(row => row.entryIds.includes(entry.id)
    && row.repository.toLowerCase() === entry.source.repository.toLowerCase() && row.revision === entry.source.revision
    && row.componentId === entry.componentId)
  // A separately reviewed Formal catalog target owns its installation decision.
  if (binding === undefined || entry.trust === 'formal') return entry
  const { install } = entry
  if (!entry.evidence.includes(binding.manifest) || install === undefined) throw new Error(`reviewed install route conflicts with current source facts: ${entry.id}`)
  // The selected distribution can outlive an Entry's current startup verification.
  if (binding.catalogSource !== undefined && catalogLocatorKey(install.source) === catalogLocatorKey(binding.catalogSource)) return entry
  if (![binding.source, binding.registrySource].includes(install.source)) throw new Error(`reviewed install route conflicts with current source facts: ${entry.id}`)
  return { ...entry, install: { ...install, source: binding.source, installability: binding.installability } }
}

/** Check published bytes, rather than allowing runtime normalization to hide drift. */
export function assertReviewedInstallRoutes(entries: CatalogUnitEntry[]): void {
  for (const entry of entries) {
    const expected = applyReviewedInstallRoute(entry)
    if (expected.install?.source !== entry.install?.source || expected.install?.installability !== entry.install?.installability) {
      throw new Error(`published Entry lost its reviewed install route: ${entry.id}`)
    }
  }
}
