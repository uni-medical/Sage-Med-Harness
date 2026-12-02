// LOCKED: false

import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { catalogResult, catalogResultForPlatform, loadCatalog } from '../catalog/catalog.js'
import { loadCandidateIndex, loadResolvedCandidateKeys, searchCandidateIndex } from '../catalog/candidate-index.js'
import { parseEcosystemEntry, type EcosystemEntry } from '../ecosystem/ecosystem-entry.js'
import { entryIndexResult, loadEntryIndex } from '../entry/entry-index.js'
import { loadLocalSearchIndex } from './local-search-index.js'
import type { ComponentType, Installability, SearchOptions, SearchReport, SearchResult, VerificationStatus } from '../catalog/marketplace-types.js'
import { limitSearchResultsByDisplayGroup } from './search-output.js'
import { expandSearchQuery } from './search-query.js'
import { catalogEvidenceSubject, evaluateRuntimeEvidence, loadRuntimeEvidence } from '../install/runtime-evidence.js'

const ALL_TYPES: ComponentType[] = ['dsh-plugin', 'skill', 'mcp', 'cli']
const USER_AGENT = 'dsh-med/0.1 (+https://github.com/awesome-dsh-med-plugin/awesome-dsh-med-plugin)'
const NPM_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)?$/
const DEFAULT_STANDARDIZATION_PATH = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '..', 'data', 'standardization', 'entries.jsonl')
interface StandardizedEntries {
  byId: Map<string, EcosystemEntry>
  byIdentity: Map<string, EcosystemEntry>
}
let standardizedEntriesPromise: Promise<StandardizedEntries> | undefined

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value.trim() : undefined
}

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

async function json(fetcher: typeof fetch, url: URL): Promise<unknown> {
  const response = await fetcher(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > 8 * 1024 * 1024) throw new Error('response exceeds 8 MiB')
  const bytes = await boundedBody(response, 8 * 1024 * 1024, 'response exceeds 8 MiB')
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown
  } catch {
    throw new Error('invalid JSON response')
  }
}

async function boundedBody(response: Response, maximum: number, message: string): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maximum) {
        await reader.cancel(message)
        throw new Error(message)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

function result(base: Omit<SearchResult, 'score' | 'categories' | 'requiresAllowUnreviewed'> & { categories?: string[]; requiresAllowUnreviewed?: boolean }): SearchResult {
  return { ...base, categories: base.categories ?? [], requiresAllowUnreviewed: base.requiresAllowUnreviewed ?? true, score: 0 }
}

function identityKey(value: Pick<EcosystemEntry, 'type' | 'provider' | 'sourceName'> | { type: string; provider: string; sourceName?: string | null }): string {
  return `${value.type}\0${value.provider}\0${value.sourceName ?? ''}`
}

async function loadStandardizedEntries(path: string): Promise<StandardizedEntries> {
  const text = await readFile(path, 'utf8')
  const byId = new Map<string, EcosystemEntry>()
  const byIdentity = new Map<string, EcosystemEntry>()
  const ambiguous = new Set<string>()
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    const entry = parseEcosystemEntry(JSON.parse(line), `${path}:${index + 1}`)
    if (byId.has(entry.id)) throw new Error(`${path} contains duplicate Entry id ${entry.id}`)
    byId.set(entry.id, entry)
    const key = identityKey(entry)
    if (ambiguous.has(key)) continue
    if (byIdentity.has(key)) {
      byIdentity.delete(key)
      ambiguous.add(key)
    } else byIdentity.set(key, entry)
  }
  return { byId, byIdentity }
}

function standardizedSearchInfo(entry: EcosystemEntry): NonNullable<SearchResult['standardized']> {
  return {
    name: entry.name,
    description: entry.description,
    ...(entry.license === undefined ? {} : { license: entry.license }),
    tags: [...entry.tags],
    sourceRef: entry.sourceRef,
    capabilities: entry.capabilities.map(capability => ({
      domain: capability.domain,
      subdomain: capability.subdomain,
      task: capability.task,
      inputs: capability.inputs.map(input => ({ ...input })),
      outputs: capability.outputs.map(output => ({ ...output })),
      database: [...capability.dataSources],
    })),
  }
}

function applyStandardizedSearchInfo(item: SearchResult, standardizedEntries: StandardizedEntries): SearchResult {
  const sourceName = item.metadata?.sourceName ?? item.name
  const entry = standardizedEntries.byId.get(item.id) ?? standardizedEntries.byIdentity.get(identityKey({ type: item.type, provider: item.provider, sourceName }))
  if (entry === undefined) return item
  const standardized = standardizedSearchInfo(entry)
  const searchText = [
    standardized.name,
    standardized.description,
    ...standardized.tags,
    ...standardized.capabilities.flatMap(capability => [capability.domain, capability.subdomain, capability.task, ...capability.inputs.map(input => input.type), ...capability.outputs.map(output => output.type), ...capability.database]),
  ].join(' ')
  return {
    ...item,
    name: standardized.name,
    description: standardized.description,
    categories: [...standardized.tags],
    standardized,
    metadata: { ...item.metadata, sourceRef: standardized.sourceRef, standardizedSearchText: searchText },
  }
}

function safeGithubUrl(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 2 || segments.some(segment => !/^[A-Za-z0-9_.@-]+$/.test(segment))) return undefined
  if (segments.length > 2 && (!['tree', 'blob'].includes(segments[2]!) || segments.length < 5)) return undefined
  return `https://github.com/${segments.join('/')}`
}

export async function searchSkillsSh(query: string, limit: number, fetcher: typeof fetch): Promise<SearchResult[]> {
  const url = new URL('https://skills.sh/api/search')
  url.searchParams.set('q', query)
  url.searchParams.set('limit', String(limit))
  const body = record(await json(fetcher, url))
  const skills = body?.skills
  if (!Array.isArray(skills)) throw new Error('invalid skills.sh response')
  return skills.flatMap(raw => {
    const item = record(raw)
    const id = string(item?.id)
    const skillId = string(item?.skillId)
    const name = string(item?.name)
    const source = string(item?.source)
    if (id === undefined || skillId === undefined || name === undefined || source === undefined || !/^[A-Za-z0-9_.-]+$/.test(skillId) || !/^[\w.-]+\/[\w.-]+$/.test(source)) return []
    return [result({
      id: `skills-sh:${id}`,
      type: 'skill',
      name,
      description: '',
      provider: 'skills.sh',
      source: `https://github.com/${source}`,
      installSource: `github:${source}?skill=${encodeURIComponent(skillId)}`,
      verification: 'unverified',
      installability: 'inspect',
      popularity: { kind: 'installs', value: number(item?.installs) },
      metadata: { skillId },
    })]
  })
}

export async function searchSkillNet(query: string, limit: number, fetcher: typeof fetch): Promise<SearchResult[]> {
  const url = new URL('https://api-skillnet.openkg.cn/v1/search')
  url.searchParams.set('q', query)
  url.searchParams.set('limit', String(limit))
  url.searchParams.set('mode', 'keyword')
  url.searchParams.set('sort_by', 'stars')
  const body = record(await json(fetcher, url))
  const data = body?.data
  if (!Array.isArray(data)) throw new Error('invalid SkillNet response')
  return data.flatMap(raw => {
    const item = record(raw)
    const name = string(item?.skill_name)
    const sourceValue = string(item?.skill_url)
    const source = sourceValue === undefined ? undefined : safeGithubUrl(sourceValue)
    if (name === undefined || source === undefined) return []
    const author = string(item?.author)
    return [result({
      id: `skillnet:${source.toLowerCase()}`,
      type: 'skill',
      name,
      description: string(item?.skill_description) ?? '',
      provider: 'skillnet',
      source,
      installSource: source,
      verification: 'unverified',
      installability: 'inspect',
      popularity: { kind: 'stars', value: number(item?.stars) },
      categories: string(item?.category) === undefined ? [] : [string(item?.category)!],
      ...(author === undefined ? {} : { metadata: { author } }),
    })]
  })
}

export async function searchSmithery(query: string, limit: number, fetcher: typeof fetch): Promise<SearchResult[]> {
  const url = new URL('https://api.smithery.ai/servers')
  url.searchParams.set('q', query)
  url.searchParams.set('pageSize', String(limit))
  const body = record(await json(fetcher, url))
  const servers = body?.servers
  if (!Array.isArray(servers)) throw new Error('invalid Smithery response')
  return servers.flatMap(raw => {
    const item = record(raw)
    const qualifiedName = string(item?.qualifiedName)
    if (qualifiedName === undefined || !/^[A-Za-z0-9@_.-]+(?:\/[A-Za-z0-9@_.-]+)?$/.test(qualifiedName)) return []
    return [result({
      id: `smithery:${qualifiedName}`,
      type: 'mcp',
      name: string(item?.displayName) ?? qualifiedName,
      description: string(item?.description) ?? '',
      provider: 'smithery',
      source: `https://smithery.ai/server/${qualifiedName}`,
      installSource: `smithery:${qualifiedName}`,
      verification: item?.verified === true ? 'provider-verified' : 'unverified',
      installability: 'inspect',
      popularity: { kind: 'uses', value: number(item?.useCount) },
      requiresAllowUnreviewed: false,
      metadata: { resolvedAtInstall: 'true' },
    })]
  })
}

interface CliRegistryItem {
  binary_name?: unknown
  display_name?: unknown
  description?: unknown
  skills_repo?: unknown
  categories?: unknown
  verified?: unknown
  install_program?: unknown
  install_args?: unknown
  install_command?: unknown
}

function npmPackage(item: CliRegistryItem): string | undefined {
  if (string(item.install_program)?.toLowerCase() === 'npm' && Array.isArray(item.install_args)) {
    const candidates = item.install_args.filter(value => typeof value === 'string' && !value.startsWith('-') && !['install', 'i', 'add'].includes(value)) as string[]
    return candidates.at(-1)
  }
  const command = string(item.install_command)
  const match = command?.match(/^npm\s+(?:install|i|add)\s+(?:-g|--global)\s+([^\s;&|<>`$]+)$/)
  return match?.[1]
}

export async function searchCliRegistry(query: string, limit: number, fetcher: typeof fetch): Promise<SearchResult[]> {
  const url = new URL('https://raw.githubusercontent.com/RealZST/harnesskit-resources/main/cli-registry/registry.json')
  const body = await json(fetcher, url)
  if (!Array.isArray(body)) throw new Error('invalid CLI registry response')
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return body.flatMap(raw => {
    const item = record(raw) as CliRegistryItem | undefined
    const bin = string(item?.binary_name)
    const name = string(item?.display_name)
    const repository = string(item?.skills_repo)
    const packageName = item === undefined ? undefined : npmPackage(item)
    const description = string(item?.description) ?? ''
    const haystack = `${bin ?? ''} ${name ?? ''} ${description} ${repository ?? ''}`.toLowerCase()
    if (bin === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bin) || name === undefined || repository === undefined || packageName === undefined || !NPM_PACKAGE.test(packageName) || !terms.every(term => haystack.includes(term))) return []
    const categories = Array.isArray(item?.categories) ? item.categories.flatMap(value => string(value) ?? []) : []
    return [result({
      id: `cli-registry:${bin}`,
      type: 'cli',
      name,
      description,
      provider: 'harnesskit-cli-registry',
      source: `https://github.com/${repository}`,
      installSource: `npm:${packageName}?bin=${encodeURIComponent(bin)}`,
      verification: item?.verified === true ? 'provider-verified' : 'unverified',
      installability: 'ready',
      categories,
      metadata: { bin, package: packageName },
    })]
  }).slice(0, limit)
}

export async function searchGithubPlugins(query: string, limit: number, fetcher: typeof fetch): Promise<SearchResult[]> {
  const url = new URL('https://api.github.com/search/repositories')
  url.searchParams.set('q', `${query} topic:dsh-plugin`.trim())
  url.searchParams.set('per_page', String(Math.min(limit, 20)))
  const body = record(await json(fetcher, url))
  const items = body?.items
  if (!Array.isArray(items)) throw new Error('invalid GitHub search response')
  return items.flatMap(raw => {
    const item = record(raw)
    const fullName = string(item?.full_name)
    const htmlUrl = string(item?.html_url)
    if (fullName === undefined || htmlUrl === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || safeGithubUrl(htmlUrl) === undefined) return []
    return [result({
      id: `github-plugin:${fullName.toLowerCase()}`,
      type: 'dsh-plugin',
      name: fullName,
      description: string(item?.description) ?? '',
      provider: 'github-topic',
      source: htmlUrl,
      installSource: `github:${fullName}`,
      verification: 'unverified',
      installability: 'inspect',
      popularity: { kind: 'stars', value: number(item?.stargazers_count) },
      categories: Array.isArray(item?.topics) ? item.topics.filter(value => typeof value === 'string' && value !== 'dsh-plugin') as string[] : [],
    })]
  })
}

function searchTokens(value: string): string[] {
  const normalized = value.normalize('NFKC').replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2').toLowerCase()
  const segments = normalized.match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? []
  return segments.flatMap(segment => {
    if (!/^\p{Script=Han}+$/u.test(segment)) return [segment]
    const characters = [...segment]
    const bigrams = characters.slice(0, -1).map((character, index) => `${character}${characters[index + 1]}`)
    return characters.length === 1 ? [segment] : [segment, ...bigrams]
  })
}

function documentTokens(item: SearchResult): string[] {
  const weighted = (value: string, weight: number): string[] => Array.from({ length: weight }, () => searchTokens(value)).flat()
  return [
    ...weighted(`${item.name} ${item.id}`, 4),
    ...weighted(`${item.source} ${item.categories.join(' ')}`, 2),
    ...searchTokens(`${item.description} ${item.metadata?.descriptionEn ?? ''} ${item.metadata?.standardizedSearchText ?? ''} ${item.standardized?.tags.join(' ') ?? ''}`),
    ...weighted((item.standardized?.capabilities??[]).flatMap(c=>[c.task,c.subdomain,...c.inputs.flatMap(x=>[x.type,x.format??'']),...c.outputs.flatMap(x=>[x.type,x.format??''])]).join(' '),2),
  ]
}

type RankedItemFeatures = { name: string; source: string; taskTokens: Set<string>; dataTokens: Set<string> }
interface Bm25DocumentIndex {
  lengths: number[]
  postings: Map<string, Map<number, number>>
  averageLength: number
  features: RankedItemFeatures[]
}
const bm25IndexCache = new Map<string, Bm25DocumentIndex>()
const MAX_INDEX_CACHE_ENTRIES = 4
const MAX_INDEX_CACHE_CHARACTERS = 32 * 1024 * 1024
let indexCacheCharacters = 0

/** Full ordered scoring content also detects in-place edits and same-ID replacements. */
function bm25Index(items: SearchResult[]): Bm25DocumentIndex {
  const key = JSON.stringify(items.map(item => [item.id, item.name, item.source, item.categories, item.description,
    item.metadata?.descriptionEn, item.metadata?.standardizedSearchText, item.standardized?.tags, item.standardized?.capabilities]))
  const cached = bm25IndexCache.get(key)
  if (cached !== undefined) {
    bm25IndexCache.delete(key)
    bm25IndexCache.set(key, cached)
    return cached
  }
  const lengths: number[] = [], features: RankedItemFeatures[] = []
  const postings = new Map<string, Map<number, number>>()
  items.forEach((item, position) => {
    const tokens = documentTokens(item)
    lengths.push(tokens.length)
    const frequencies = new Map<string, number>()
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1)
    for (const [token, frequency] of frequencies) {
      let posting = postings.get(token)
      if (posting === undefined) { posting = new Map(); postings.set(token, posting) }
      posting.set(position, frequency)
    }
    const capabilities = item.standardized?.capabilities ?? []
    features.push({
      name: item.name.normalize('NFKC').toLowerCase(),
      source: item.source.normalize('NFKC').toLowerCase(),
      taskTokens: new Set(capabilities.flatMap(capability => searchTokens(capability.task))),
      dataTokens: new Set(capabilities.flatMap(capability => [...capability.inputs, ...capability.outputs].flatMap(io => searchTokens(io.type + ' ' + (io.format ?? ''))))),
    })
  })
  const index = { lengths, postings, features, averageLength: lengths.reduce((total, length) => total + length, 0) / items.length || 1 }
  // Bound both retained corpora and full keys; oversized corpora are scored without retention.
  if (key.length <= MAX_INDEX_CACHE_CHARACTERS) {
    while (bm25IndexCache.size >= MAX_INDEX_CACHE_ENTRIES || indexCacheCharacters + key.length > MAX_INDEX_CACHE_CHARACTERS) {
      const oldest = bm25IndexCache.keys().next().value!
      bm25IndexCache.delete(oldest)
      indexCacheCharacters -= oldest.length
    }
    bm25IndexCache.set(key, index)
    indexCacheCharacters += key.length
  }
  return index
}

function bm25Scores(index: Bm25DocumentIndex, query: string): number[] {
  const scores = index.lengths.map(() => 0)
  const terms = [...new Set(searchTokens(query))]
  const k1 = 1.2
  const b = 0.75
  for (const term of terms) {
    const posting = index.postings.get(term)
    if (posting === undefined) continue
    const inverseFrequency = Math.log(1 + (index.lengths.length - posting.size + 0.5) / (posting.size + 0.5))
    for (const [position, frequency] of posting) {
      const denominator = frequency + k1 * (1 - b + b * index.lengths[position]! / index.averageLength)
      scores[position]! += inverseFrequency * frequency * (k1 + 1) / denominator
    }
  }
  return scores
}

/** 数据：调用方已核对合格的本地记录与查询；算法：复用原 BM25 词法评分，不增加远程搜索、安装或信任变更。 */
export function scoreLocalSearchResults(items: SearchResult[], query: string): SearchResult[] {
  const normalized = query.trim()
  if (normalized.length < 2 || normalized.length > 8000 || /[\u0000-\u001f\u007f-\u009f]/.test(normalized)) throw new Error('invalid qualified local query')
  if (items.length > 100000 || new Set(items.map(item => item.id)).size !== items.length) throw new Error('invalid qualified local result set')
  const scores = bm25Scores(bm25Index(items), normalized)
  return items.map((item, index) => ({ ...item, score: scores[index] ?? 0 }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

const INSTALLABILITY_SCORE: Record<Installability, number> = { ready: 20, configure: 10, inspect: 4, unsupported: 0 }
const VERIFICATION_SCORE: Record<VerificationStatus, number> = { 'runtime-tested': 18, 'source-reviewed': 14, 'provider-verified': 8, listed: 5, unverified: 0 }
const REVIEWED_CATALOG_SCORE = 30

export function rankSearchResults(items: SearchResult[], query: string, ranking:'legacy'|'task-relevance'='legacy'): SearchResult[] {
  if(!['legacy','task-relevance'].includes(ranking))throw Error('invalid search ranking')
  const providerMax = new Map<string, number>()
  for (const item of items) providerMax.set(item.provider, Math.max(providerMax.get(item.provider) ?? 0, item.popularity?.value ?? 0))
  const retrievalQuery=expandSearchQuery(query)
  const documentIndex = bm25Index(items)
  const relevanceScores = bm25Scores(documentIndex, retrievalQuery)
  const semanticTerms=[...new Set(searchTokens(retrievalQuery).filter(t=>/^[a-z][a-z0-9]*$/.test(t)&&!['the','a','an','and','or','for','of','to','with','in','find'].includes(t)))]
  const normalizedQuery = query.normalize('NFKC').trim().toLowerCase()
  return items.map((item, index) => {
    const features = documentIndex.features[index]!
    const normalizedName = features.name
    const normalizedSource = features.source
    const phrase = normalizedName === normalizedQuery ? 25 : normalizedName.startsWith(normalizedQuery) ? 12 : normalizedName.includes(normalizedQuery) ? 6 : normalizedSource.includes(normalizedQuery) ? 4 : 0
    const taskTokens=features.taskTokens
    const dataTokens=features.dataTokens
    const semanticBoost=semanticTerms.length===0?0:45*semanticTerms.filter(t=>taskTokens.has(t)).length/semanticTerms.length+15*semanticTerms.filter(t=>dataTokens.has(t)).length/semanticTerms.length
    const relevance = (relevanceScores[index] ?? 0) * 10 + phrase + semanticBoost
    const maximum = providerMax.get(item.provider) ?? 0
    const popularity = maximum === 0 ? 0 : Math.log1p(item.popularity?.value ?? 0) / Math.log1p(maximum) * 5
    const catalog = item.provider === 'biomedical-catalog' || item.metadata?.entryTrust === 'formal' ? REVIEWED_CATALOG_SCORE : 0
    return { item, relevance, score: Math.round((relevance + (ranking==='task-relevance'?0:INSTALLABILITY_SCORE[item.installability] + VERIFICATION_SCORE[item.verification] + catalog + popularity)) * 100) / 100 }
  }).filter(result => result.relevance > 0)
    .map(result => ({ ...result.item, score: result.score }))
    .sort((a, b) => b.score - a.score || a.type.localeCompare(b.type) || a.name.localeCompare(b.name))
}

function componentIdentity(item: SearchResult): string {
  const selector = item.metadata?.componentSelector ?? item.metadata?.selection ?? ''
  return `${item.type}:${item.source.toLowerCase().replace(/\/$/, '')}:${selector.toLowerCase()}`
}

function deduplicate(items: SearchResult[]): SearchResult[] {
  const byKey = new Map<string, SearchResult>()
  for (const item of items) {
    // Local Entry/Candidate results are already the minimum searchable unit.
    // They must keep distinct tools even when they share one repository and
    // have no install target. Remote discovery results still collapse onto
    // their install/source locator as before.
    const localEntry = item.metadata?.entryTrust !== undefined || item.metadata?.componentKey !== undefined
    const identity = localEntry ? `entry:${item.id}` : item.type === 'dsh-plugin' ? item.source : item.installSource ?? item.source
    const key = `${item.type}:${identity.toLowerCase().replace(/\/$/, '')}`
    const existing = byKey.get(key)
    if (existing === undefined || item.verification === 'source-reviewed' || item.verification === 'runtime-tested') byKey.set(key, item)
  }
  return [...byKey.values()]
}

/** Search all selected sources. Provider failures are reported without hiding successful results. */
export async function searchComponents(query: string, options: SearchOptions = {}): Promise<SearchReport> {
  if(options.ranking!==undefined&&!['legacy','task-relevance'].includes(options.ranking))throw Error('invalid search ranking')
  const normalized = query.trim()
  if (normalized.length < 2) throw new Error('search query must contain at least 2 characters')
  if (/[\u0000-\u001f\u007f-\u009f]/.test(normalized)) throw new Error('search query contains unsupported control characters')
  const types = options.types ?? ALL_TYPES
  if (types.length === 0 || types.some(type => !ALL_TYPES.includes(type))) throw new Error('search types are invalid')
  const limit = options.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('search limit must be between 1 and 100')
  const fetcher = options.fetch ?? globalThis.fetch
  const useEntryIndex = options.entryIndex !== false
    && (typeof options.entryIndex === 'string' || (options.catalogDirectory === undefined && options.candidateDirectory === undefined))
  let localMatches: SearchResult[]
  if (useEntryIndex) {
    try {
      // An explicitly selected Entry index must not be replaced by the packaged search index.
      if (typeof options.entryIndex === 'string') throw Object.assign(new Error('custom Entry index'), { code: 'ENOENT' })
      localMatches = (await loadLocalSearchIndex()).filter(entry => types.includes(entry.type))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const standardizedPath = options.standardizationPath === false ? undefined : resolve(options.standardizationPath ?? DEFAULT_STANDARDIZATION_PATH)
    if (standardizedPath !== undefined && options.standardizationPath === undefined && standardizedEntriesPromise === undefined) standardizedEntriesPromise = loadStandardizedEntries(standardizedPath)
    const [index, catalogEntries, standardizedEntries] = await Promise.all([
      loadEntryIndex(typeof options.entryIndex === 'string' ? options.entryIndex : undefined),
      loadCatalog(options.catalogDirectory),
      standardizedPath === undefined ? Promise.resolve({ byId: new Map<string, EcosystemEntry>(), byIdentity: new Map<string, EcosystemEntry>() }) : options.standardizationPath === undefined ? standardizedEntriesPromise! : loadStandardizedEntries(standardizedPath),
    ])
    const catalogByTarget = new Map<string, ReturnType<typeof catalogResult>>()
    for (const entry of catalogEntries) {
      const current = catalogResult(entry)
      catalogByTarget.set(entry.id.toLowerCase(), current)
      catalogByTarget.set(entry.install.specifier.toLowerCase(), current)
    }
    localMatches = index.entries.filter(entry => types.includes(entry.type)).map(entry => {
      const item = applyStandardizedSearchInfo(entryIndexResult(entry), standardizedEntries)
      const currentPlatform = entry.install === undefined ? undefined : catalogByTarget.get(entry.install.source.toLowerCase())
      // A stale/candidate Entry may point at the same reviewed install target
      // for inspection, but must not inherit that target's Formal readiness.
      if (currentPlatform === undefined || entry.trust !== 'formal' || item.configuration !== undefined) return item
      const unsupportedReason = currentPlatform.metadata?.unsupportedReason
      return {
        ...item,
        installability: currentPlatform.installability,
        ...(unsupportedReason === undefined ? {} : { metadata: { ...item.metadata, unsupportedReason } }),
      }
    })
    }
  } else {
    const [catalogEntries, candidateIndex, resolvedCandidateKeys] = await Promise.all([
      loadCatalog(options.catalogDirectory),
      options.candidateDirectory === false ? undefined : loadCandidateIndex(options.candidateDirectory),
      options.candidateDirectory === false ? new Set<string>() : loadResolvedCandidateKeys(options.candidateDirectory),
    ])
    const catalog = catalogEntries.map(entry => catalogResult(entry)).filter(item => types.includes(item.type))
    const queryTerms = expandSearchQuery(normalized).toLowerCase().split(/\s+/).filter(Boolean)
    const catalogMatches = catalog.filter(item => {
      const haystack = `${item.id} ${item.name} ${item.description} ${item.metadata?.descriptionEn ?? ''} ${item.source} ${item.categories.join(' ')}`.toLowerCase()
      return queryTerms.some(term => haystack.includes(term))
    })
    const catalogComponents = new Set(catalog.map(componentIdentity))
    const candidateMatches = candidateIndex === undefined
      ? []
      : searchCandidateIndex(candidateIndex, normalized, types).filter(item => !resolvedCandidateKeys.has(item.metadata?.componentKey ?? '') && !catalogComponents.has(componentIdentity(item)))
    localMatches = [...catalogMatches, ...candidateMatches]
  }

  const providers: Array<[string, () => Promise<SearchResult[]>]> = []
  if (options.remote === true && types.includes('skill')) {
    providers.push(['skills.sh', () => searchSkillsSh(normalized, limit, fetcher)])
    providers.push(['skillnet', async () => { throw new Error('disabled: upstream does not provide a trusted HTTPS endpoint') }])
  }
  // Smithery returns MCP Providers, not individual Tools. Keep it out of the Entry-first search surface;
  // direct `smithery:owner/server` installation remains supported. Legacy fixture mode preserves old behavior.
  if (options.remote === true && !useEntryIndex && types.includes('mcp')) providers.push(['smithery', () => searchSmithery(normalized, limit, fetcher)])
  if (options.remote === true && types.includes('dsh-plugin')) providers.push(['github-topic', () => searchGithubPlugins(normalized, limit, fetcher)])
  if (options.remote === true && types.includes('cli')) providers.push(['harnesskit-cli-registry', () => searchCliRegistry(normalized, limit, fetcher)])

  const settled = await Promise.allSettled(providers.map(([, call]) => call()))
  const remote: SearchResult[] = []
  const warnings: SearchReport['warnings'] = []
  settled.forEach((outcome, index) => {
    const provider = providers[index]?.[0] ?? 'unknown'
    if (outcome.status === 'fulfilled') remote.push(...outcome.value)
    else warnings.push({ provider, message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) })
  })
  // The packaged search index is platform-neutral. Apply current Catalog routes
  // to both the fast index path and the legacy path before ranking/display.
  const environment = options.verificationEnvironment ?? { platform: `${process.platform}-${process.arch}`, node: process.version }
  const [currentCatalog, evidence] = await Promise.all([
    loadCatalog(options.catalogDirectory),
    options.runtimeEvidenceDirectory === false ? Promise.resolve({ records: [], warnings: [] }) : loadRuntimeEvidence(typeof options.runtimeEvidenceDirectory === 'string' ? { directory: options.runtimeEvidenceDirectory } : {}),
  ])
  const targets = new Map<string, typeof currentCatalog[number]>()
  for (const entry of currentCatalog) {
    targets.set(`${entry.type}\0${entry.id}`, entry)
    targets.set(`${entry.type}\0${entry.install.specifier}`, entry)
  }
  const currentMatches = localMatches.map(item => {
    if (item.metadata?.entryTrust !== 'formal' && item.provider !== 'biomedical-catalog') return item
    const target = targets.get(`${item.type}\0${item.metadata?.installTarget ?? item.installSource ?? ''}`)
    if (target === undefined) return item
    const current = catalogResultForPlatform(target, environment.platform, options.configuredEnvRefs === undefined ? undefined : new Set(options.configuredEnvRefs))
    const metadata: Record<string, string> = { ...item.metadata, readyMeaning: 'installation-route-only' }
    if (current.metadata?.unsupportedReason !== undefined) metadata.unsupportedReason = current.metadata.unsupportedReason
    else delete metadata.unsupportedReason
    const { requiredEnvRefs: _required, missingRequiredEnvRefs: _missing, ...base } = item
    return { ...base, installability: current.installability, requiresAllowUnreviewed: current.requiresAllowUnreviewed, metadata,
      ...(current.requiredEnvRefs === undefined ? {} : { requiredEnvRefs: current.requiredEnvRefs, missingRequiredEnvRefs: current.missingRequiredEnvRefs! }) }
  })
  const {editedSearchResults, loadEntryEditPolicy} = await import('../entry/entry-edit-policy.js')
  // 数据：默认本地目录和用户集合；算法：旧搜索/任务规划也读取新增集合，自定义隔离索引保持自己的范围。
  const user = useEntryIndex && typeof options.entryIndex !== 'string' ? (await (await import('../inventory/user-inventory.js')).loadUserInventory()).entries.filter(row => types.includes(row.entry.type)).map(row => {
    const item = entryIndexResult(row.entry)
    return {...item, metadata: {...item.metadata, inventoryOrigin: 'user-inventory', standardizedSearchText: [row.entry.description, ...row.capabilities.map(claim => [claim.task, claim.domain, claim.subdomain, ...claim.inputs.map(field => field.type), ...claim.outputs.map(field => field.type)].join(' '))].join(' ')}}
  }) : []
  const ranked = rankSearchResults(editedSearchResults(deduplicate([...currentMatches, ...user, ...remote]), await loadEntryEditPolicy()), normalized,options.ranking)
  const results = options.groupMcpProviders ? limitSearchResultsByDisplayGroup(ranked, limit) : ranked.slice(0, limit)
  const scopedResults = results.map(item => {
    const isFormal = item.metadata?.entryTrust === 'formal' || item.provider === 'biomedical-catalog'
    const target = isFormal ? targets.get(`${item.type}\0${item.metadata?.installTarget ?? item.installSource ?? ''}`) : undefined
    const sourceToolName = item.metadata?.sourceName ?? item.name
    const toolName = target?.verification.runtimeToolAliases?.[sourceToolName] ?? sourceToolName
    const availability = target === undefined
      ? { platform: environment.platform, readyMeaning: 'installation-route-only' as const, installation: { status: 'unverified' as const }, protocol: { status: 'unverified' as const }, business: { status: 'unverified' as const } }
      : { ...evaluateRuntimeEvidence(catalogEvidenceSubject(target, environment.platform), evidence.records, { ...environment, ...(options.verificationNow === undefined ? {} : { now: options.verificationNow }), ...(item.type === 'mcp' && item.metadata?.entryTrust !== undefined ? { toolName } : {}) }), catalogReview: { status: target.verification.status, checkedAt: target.verification.checkedAt, testedPlatforms: target.verification.testedPlatforms ?? [] } }
    return { ...item, availability }
  })
  warnings.push(...evidence.warnings.map(message => ({ provider: 'runtime-evidence', message })))
  return { query: normalized, types: [...types], results: scopedResults, warnings }
}
