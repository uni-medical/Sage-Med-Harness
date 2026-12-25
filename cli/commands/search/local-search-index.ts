// LOCKED: false
import { assertNoIntakePublication } from '../../core/catalog/entry-intake-state.js'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { readDataText } from '../../core/shared/data-file.js'
import { dirname, resolve } from 'node:path'
import { entryIndexResult, parseEntryIndex } from '../../core/catalog/entry-index.js'
import { parseEcosystemEntry } from '../../dev-commands/forge/ecosystem/ecosystem-entry.js'
import type { SearchResult } from '../../core/catalog/marketplace-types.js'
import { stableJson } from '../../core/shared/stable-json.js'
import { PACKAGE_ROOT, repoPath } from '../../core/shared/paths.js'

export const defaultLocalSearchIndexPath = (): string => repoPath('generatedSearchIndex')

export interface LocalSearchIndex { schema_version: 1; artifact: 'dsh-med-local-search-index'; entries: SearchResult[] }
export interface LocalSearchIndexCheck {
  productEntries: number
  standardizedEntries: number
  indexedEntries: number
  standardizedAttached: number
  productEntriesWithoutStandardization: number
  productEntriesWithoutStandardizationIds: string[]
  standardizationRecordsWithoutProduct: number
  standardizationRecordsWithoutProductIds: string[]
  duplicateProductIds: string[]
  duplicateStandardizedIds: string[]
  duplicateIndexedIds: string[]
  missingIndexedIds: string[]
  unexpectedIndexedIds: string[]
}

function repositoryKey(repository: string): string {
  try {
    const url = new URL(repository)
    return url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/i, '').toLowerCase()
  } catch {
    return ''
  }
}

function token(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function providerMatchesRepository(provider: string, repository: string): boolean {
  const value = provider.replace(/^[^:]+:/, '').toLowerCase()
  const base = repository.toLowerCase()
  return value === base || value.startsWith(`${base}--`) || (base.endsWith('-') && value.startsWith(`${base}--`))
}

function selectionMatchesProviderQualifier(selection: string | undefined, provider: string, repository: string): boolean {
  if (selection === undefined) return false
  const value = provider.replace(/^[^:]+:/, '').toLowerCase()
  const base = repository.toLowerCase()
  if (!providerMatchesRepository(provider, repository) || !value.startsWith(`${base}--`)) return false
  const suffix = value.slice(base.length + 2)
  return suffix === token(selection) || suffix.replace(/-/g, '') === token(selection).replace(/-/g, '')
}

function standardizedUnit(standardizedId: string, provider: string): string {
  return standardizedId.startsWith(`${provider}/`) ? standardizedId.slice(provider.length + 1) : ''
}

function cliSelectionMatchesUnit(selection: string | undefined, unit: string): boolean {
  if (selection === undefined || unit === '') return false
  const normalizedUnit = token(unit)
  const normalizedSelection = token(selection)
  return normalizedSelection !== '' && normalizedUnit.includes(`cli-${normalizedSelection}`)
}

function cliSourceRefMatchesSelection(sourceRef: string, selection: string | undefined): boolean {
  if (selection === undefined) return false
  const sourceDirectory = sourceRef.replace(/\\/g, '/').split('/').slice(0, -1).join('/')
  const selectionDirectory = selection.split(':', 1)[0]!.replace(/\\/g, '/')
  if (sourceDirectory === '' && !selection.includes('/') && !selection.includes(':')) return true
  return token(sourceDirectory) === token(selectionDirectory)
}

function findStandardizedMatches(productEntry: ReturnType<typeof parseEntryIndex>['entries'][number], result: SearchResult, standardized: ReturnType<typeof parseEcosystemEntry>): boolean {
  const productRepository = repositoryKey(productEntry.source.repository)
  if (productRepository === '' || !providerMatchesRepository(standardized.provider, productRepository)) return false
  if (productEntry.type !== standardized.type) return false
  const productName = result.metadata?.sourceName ?? result.name
  if (productEntry.type === 'cli' && standardized.sourceName === productName) {
    const manifests = productEntry.evidence.filter(path => /(^|\/)(package\.json|pyproject\.toml|Cargo\.toml)$/.test(path))
    return manifests.length > 0 ? manifests.includes(standardized.sourceRef) : cliSourceRefMatchesSelection(standardized.sourceRef, productEntry.selection)
  }
  if (standardized.sourceName === productName && (standardized.provider === result.provider || standardized.provider.startsWith(`${result.provider}--`) || result.provider.startsWith(`${standardized.provider}--`))) return true
  if (standardized.sourceName !== undefined && standardized.sourceName === productName) return true
  if (productEntry.type === 'dsh-plugin' && selectionMatchesProviderQualifier(productEntry.selection, standardized.provider, productRepository)) return true
  if (productEntry.type === 'cli' && cliSelectionMatchesUnit(productEntry.selection, standardizedUnit(standardized.id, standardized.provider))) return true
  return false
}

export function matchStandardizedEntries(productEntries: ReturnType<typeof parseEntryIndex>['entries'], standardized: ReturnType<typeof parseEcosystemEntry>[]): Map<string, ReturnType<typeof parseEcosystemEntry>> {
  const byId = new Map(standardized.map(entry => [entry.id, entry]))
  const byTypeName = new Map<string, ReturnType<typeof parseEcosystemEntry>[]>()
  for (const entry of standardized) {
    const key = `${entry.type}\0${entry.sourceName ?? ''}`
    const group = byTypeName.get(key) ?? []
    group.push(entry)
    byTypeName.set(key, group)
  }
  const matches = new Map<string, ReturnType<typeof parseEcosystemEntry>>()
  for (const productEntry of productEntries) {
    const result = entryIndexResult(productEntry)
    const exact = byId.get(result.id)
    if (exact !== undefined) {
      matches.set(result.id, exact)
      continue
    }
    const sourceName = result.metadata?.sourceName ?? result.name
    const candidates = (byTypeName.get(`${result.type}\0${sourceName}`) ?? [])
      .filter(entry => findStandardizedMatches(productEntry, result, entry))
    if (candidates.length === 1) matches.set(result.id, candidates[0]!)
    else if (productEntry.type === 'dsh-plugin') {
      const selected = candidates.filter(entry => selectionMatchesProviderQualifier(productEntry.selection, entry.provider, repositoryKey(productEntry.source.repository)))
      if (selected.length === 1) matches.set(result.id, selected[0]!)
    }
  }
  return matches
}

/** Merge formal product identity with reviewed standardization once at build time. */
export async function buildLocalSearchIndex(entryIndexPath: string, standardizationPath: string, generatedRelationsPath?: string): Promise<LocalSearchIndex> {
  const product = parseEntryIndex(JSON.parse(await readFile(entryIndexPath, 'utf8')))
  const standardizedById = new Map<string, ReturnType<typeof parseEcosystemEntry>>()
  const standardizedEntries: ReturnType<typeof parseEcosystemEntry>[] = []
  for (const [line, raw] of (await readFile(standardizationPath, 'utf8')).split(/\r?\n/).entries()) {
    if (!raw.trim()) continue
    const entry = parseEcosystemEntry(JSON.parse(raw), `${standardizationPath}:${line + 1}`)
    standardizedById.set(entry.id, entry)
    standardizedEntries.push(entry)
  }
  const matches = matchStandardizedEntries(product.entries, standardizedEntries)
  const entries = product.entries.map(productEntry => {
    const result = entryIndexResult(productEntry)
    const semantic = matches.get(result.id)
    if (semantic === undefined) return result
    const standardized = { name: semantic.name, description: semantic.description, ...(semantic.license === undefined ? {} : { license: semantic.license }), tags: semantic.tags, sourceRef: semantic.sourceRef, capabilities: semantic.capabilities.map(capability => ({ domain: capability.domain, subdomain: capability.subdomain, task: capability.task, inputs: capability.inputs, outputs: capability.outputs, database: capability.dataSources })) }
    const text = [standardized.name, standardized.description, ...standardized.tags, ...standardized.capabilities.flatMap(capability => [capability.domain, capability.subdomain, capability.task, ...capability.inputs.map(input => input.type), ...capability.outputs.map(output => output.type), ...capability.database])].join(' ')
    return { ...result, name: standardized.name, description: standardized.description, categories: [...standardized.tags], standardized, metadata: { ...result.metadata, sourceRef: standardized.sourceRef, standardizedSearchText: text } }
  })
  if (generatedRelationsPath !== undefined && existsSync(generatedRelationsPath)) {
    const { parseGeneratedComponentsGraph } = await import('../../core/graph/generated-components-graph.js')
    const graph = parseGeneratedComponentsGraph(JSON.parse(await readFile(generatedRelationsPath, 'utf8')))
    const existingIds = new Set(entries.map(entry => entry.id))
    const capsByImpl = new Map<string, typeof graph.capabilities>()
    for (const cap of graph.capabilities) {
      const list = capsByImpl.get(cap.implementationId) ?? []
      list.push(cap)
      capsByImpl.set(cap.implementationId, list)
    }
    for (const entry of graph.entries) {
      if (existingIds.has(entry.id)) continue
      const capabilities = (capsByImpl.get(entry.id) ?? []).map(cap => ({
        domain: cap.domain,
        subdomain: cap.subdomain,
        task: cap.task,
        inputs: cap.inputs,
        outputs: cap.outputs,
        database: cap.database,
      }))
      const standardized = {
        name: entry.name,
        description: entry.description,
        tags: entry.tags,
        sourceRef: `generated_components/${entry.inputFile}`,
        capabilities,
      }
      const text = [
        standardized.name,
        standardized.description,
        entry.targetId,
        ...standardized.tags,
        ...capabilities.flatMap(cap => [cap.domain, cap.subdomain, cap.task, ...cap.inputs.map(input => input.type), ...cap.outputs.map(output => output.type), ...cap.database]),
      ].join(' ')
      entries.push({
        id: entry.id,
        type: entry.type,
        name: entry.name,
        description: entry.description,
        provider: 'user/added',
        source: entry.source.repository,
        installSource: `generated_components/${entry.specFile}`,
        verification: 'runtime-tested',
        installability: 'inspect',
        requiresAllowUnreviewed: false,
        categories: [...entry.tags],
        score: 0,
        standardized,
        metadata: {
          trust: 'formal',
          generatedComponent: 'true',
          paperNumber: String(entry.paperNumber),
          targetId: entry.targetId,
          revision: entry.source.revision,
          specFile: `generated_components/${entry.specFile}`,
          sourceRef: standardized.sourceRef,
          standardizedSearchText: text,
        },
      })
    }
  }
  return { schema_version: 1, artifact: 'dsh-med-local-search-index', entries }
}

export async function writeLocalSearchIndex(index: LocalSearchIndex, path: string): Promise<void> {
  const resolved = resolve(path)
  await mkdir(dirname(resolved), { recursive: true })
  await writeFile(resolved, stableJson(index), 'utf8')
}

export async function loadLocalSearchIndex(path = defaultLocalSearchIndexPath()): Promise<SearchResult[]> {
  const resolved = resolve(path)
  await assertNoIntakePublication(resolved === defaultLocalSearchIndexPath() ? PACKAGE_ROOT : resolve(dirname(resolved), '..'))
  const raw = JSON.parse(await readDataText(resolved)) as Partial<LocalSearchIndex>
  if (raw.schema_version !== 1 || raw.artifact !== 'dsh-med-local-search-index' || !Array.isArray(raw.entries)) throw new Error(`invalid local search index: ${path}`)
  return raw.entries as SearchResult[]
}

function duplicateIds(ids: string[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
  }
  return [...duplicates].sort()
}

export async function checkLocalSearchIndex(entryIndexPath: string, standardizationPath: string, indexPath: string): Promise<LocalSearchIndexCheck> {
  const product = parseEntryIndex(JSON.parse(await readFile(entryIndexPath, 'utf8')))
  const standardized: ReturnType<typeof parseEcosystemEntry>[] = []
  for (const [line, raw] of (await readFile(standardizationPath, 'utf8')).split(/\r?\n/).entries()) {
    if (!raw.trim()) continue
    standardized.push(parseEcosystemEntry(JSON.parse(raw), `${standardizationPath}:${line + 1}`))
  }
  const index = await loadLocalSearchIndex(indexPath)
  const productIds = product.entries.map(entry => entry.id)
  const indexedIds = index.map(entry => entry.id)
  const productSet = new Set(productIds)
  const indexedSet = new Set(indexedIds)
  const standardizedIds = standardized.map(entry => entry.id)
  const matched = matchStandardizedEntries(product.entries, standardized)
  const matchedStandardizedIds = new Set([...matched.values()].map(entry => entry.id))
  const standardizationRecordsWithoutProductIds = standardized.map(entry => entry.id).filter(id => !matchedStandardizedIds.has(id)).sort()
  const standardizationRecordsWithoutProduct = standardizationRecordsWithoutProductIds.length
  return {
    productEntries: productIds.length,
    standardizedEntries: standardizedIds.length,
    indexedEntries: indexedIds.length,
    standardizedAttached: index.filter(entry => entry.standardized !== undefined).length,
    productEntriesWithoutStandardization: product.entries.length - index.filter(entry => entry.standardized !== undefined).length,
    productEntriesWithoutStandardizationIds: index.filter(entry => entry.standardized === undefined).map(entry => entry.id).sort(),
    standardizationRecordsWithoutProduct,
    standardizationRecordsWithoutProductIds,
    duplicateProductIds: duplicateIds(productIds),
    duplicateStandardizedIds: duplicateIds(standardizedIds),
    duplicateIndexedIds: duplicateIds(indexedIds),
    missingIndexedIds: productIds.filter(id => !indexedSet.has(id)),
    unexpectedIndexedIds: indexedIds.filter(id => !productSet.has(id)),
  }
}
