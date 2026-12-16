// LOCKED: false
import type {CapabilityRegistry, CapabilityRecord} from '../../core/graph/capability-registry.js'
import {applyRegistryEdits, type EntryEditPolicy} from '../../core/catalog/entry-edit-policy.js'
import type {ComponentType, SearchReport, SearchResult} from '../../core/catalog/marketplace-types.js'
import {rankSearchResults} from './search.js'
import {directionTerms, expandSearchQuery, queryDirection} from './search-query.js'
import {snapshotDigest, freezeDigestSnapshot} from '../../core/shared/snapshot-digest.js'
import {copyBoundRetrievalQuality, RETRIEVAL_QUALITY_MAX_BOOST, type RetrievalQualityState, type RetrievalQualityDiagnostics} from './retrieval-quality.js'
export {loadRetrievalQuality, defaultRetrievalQualityPath} from './retrieval-quality.js'

export const retrievalProtocol = 'dsh-med-capability-rrf-v1'
const stopWords = new Set('a an and are as at by for from in is it of on or the to using with find retrieve please tool tools'.split(' '))

/** Lexical normalization only; this does not assert semantic equivalence. */
export function retrievalTokens(value: string): string[] {
  const words = value.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []
  return words.flatMap(raw => {
    const word = raw.toLowerCase()
    if (stopWords.has(word)) return []
    if (/\p{Script=Han}/u.test(word) && word.length > 1) return [word, ...Array.from({length: word.length - 1}, (_, n) => word.slice(n, n + 2))]
    // Brand names are case invariant: PubMed must match pubmed, not separate pub/med votes.
    return [word]
  })
}

const domainHints: Array<[string, string]> = [
  ['基因组', 'genomics'], ['转录组', 'transcriptomics'], ['蛋白质组', 'proteomics'],
  ['代谢组', 'metabolomics'], ['医学影像', 'medical imaging'], ['生理信号', 'physiological signal biosignal'],
  ['药物发现', 'drug discovery'], ['药理', 'pharmacology'], ['公共卫生', 'public health'],
  ['病历', 'clinical documentation medical history'], ['基因标识符', 'gene identifier'],
  ['下载文件', 'download files'], ['排序', 'sorting sort'], ['索引', 'indexing index'],
  ['过滤', 'filter filtering'], ['开发', 'development'], ['测试', 'testing'], ['维护', 'maintenance'],
]

type Field = {terms: Map<string, number>; length: number}
type Document = {id: string; entryId: string; fields: Record<string, Field>}
type Corpus = {documents: Document[]; df: Map<string, number>; averages: Map<string, number>}
type Fields = Record<string, string>
const field = (text: string): Field => {
  const tokens = retrievalTokens(text), terms = new Map<string, number>()
  for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + 1)
  return {terms, length: tokens.length}
}

function corpus(rows: Array<{id: string; entryId: string; fields: Fields}>): Corpus {
  const documents = rows.map(row => ({...row, fields: Object.fromEntries(Object.entries(row.fields).map(([key, value]) => [key, field(value)]))}))
  const df = new Map<string, number>(), sums = new Map<string, number>()
  for (const doc of documents) {
    const terms = new Set<string>()
    for (const [key, value] of Object.entries(doc.fields)) {
      sums.set(key, (sums.get(key) ?? 0) + value.length)
      for (const token of value.terms.keys()) terms.add(token)
    }
    for (const token of terms) df.set(token, (df.get(token) ?? 0) + 1)
  }
  return {documents, df, averages: new Map([...sums].map(([key, sum]) => [key, sum / Math.max(1, documents.length) || 1]))}
}

export interface CapabilityRetrievalIndex {
  protocol: typeof retrievalProtocol
  catalogDigest: string
  registry: CapabilityRegistry
  viewRegistry: CapabilityRegistry
  capabilities: Corpus
  entries: Corpus
  facets: Corpus
  entriesById: ReadonlyMap<string, CapabilityRegistry['implementations'][number]>
  capabilitiesByEntry: ReadonlyMap<string, readonly CapabilityRecord[]>
  baselineDocuments: SearchResult[]
  taskViews: Map<string, {entryTerms: Set<string>; capabilityTerms: Set<string>[]; development: boolean; name: string}>
  quality: RetrievalQualityState
}

/** Corpus statistics are compiled once over the full snapshot, before any query filters. */
export function buildCapabilityRetrievalIndex(registry: CapabilityRegistry, policy?: EntryEditPolicy, quality?: RetrievalQualityState): CapabilityRetrievalIndex {
  const sourceRegistry = freezeDigestSnapshot(structuredClone(registry))
  registry = freezeDigestSnapshot(applyRegistryEdits(structuredClone(registry), policy))
  const entries = new Map(registry.implementations.map(entry => [entry.id, entry]))
  const byEntry = new Map<string, CapabilityRecord[]>()
  for (const c of registry.capabilities) {const list = byEntry.get(c.implementationId) ?? []; list.push(c); byEntry.set(c.implementationId, list)}
  return {
    protocol: retrievalProtocol, catalogDigest: snapshotDigest(sourceRegistry), registry: sourceRegistry, viewRegistry: registry,
    entriesById: entries, capabilitiesByEntry: byEntry,
    quality: copyBoundRetrievalQuality(sourceRegistry, quality),
    capabilities: corpus(registry.capabilities.map(c => ({id: c.id, entryId: c.implementationId, fields: {
      name: entries.get(c.implementationId)?.name ?? '', task: c.task,
      inputs: c.inputs.map(x => x.type + ' ' + (x.format ?? '')).join(' '),
      outputs: c.outputs.map(x => x.type + ' ' + (x.format ?? '')).join(' '),
      database: c.database.join(' '),
    }}))),
    entries: corpus(registry.implementations.map(e => ({id: e.id, entryId: e.id, fields: {name: e.name + ' ' + e.id, tags: e.tags.join(' '), description: e.description}}))),
    facets: corpus(registry.capabilities.map(c => ({id: c.id, entryId: c.implementationId, fields: {domain: c.domain, subdomain: c.subdomain, task: c.task}}))),
    baselineDocuments: registry.implementations.map(e => ({id: e.id, type: e.type, name: e.name, description: e.description, source: e.source.repository, provider: e.id.split('/').slice(0, 2).join('/'), categories: e.tags, score: 0, installability: 'inspect', verification: 'unverified', requiresAllowUnreviewed: true, standardized: {name: e.name, description: e.description, tags: e.tags, sourceRef: e.source.repository, capabilities: (byEntry.get(e.id) ?? []).map(c => ({domain: c.domain, subdomain: c.subdomain, task: c.task, inputs: c.inputs, outputs: c.outputs, database: c.database}))}})),
    taskViews: new Map(registry.implementations.map(e => [e.id, {
      entryTerms: new Set(retrievalTokens(e.name + ' ' + e.tags.join(' '))), name: retrievalTokens(e.name).join(' '),
      capabilityTerms: (byEntry.get(e.id) ?? []).map(c => new Set(retrievalTokens([c.task, ...c.inputs.map(x => x.type), ...c.outputs.map(x => x.type), ...c.database].join(' ')))),
      development: /harness|developer|development|testing|maintenance/.test(e.name.toLowerCase()),
    }])),
  }
}

export interface RetrievalEdge {
  id: string; from: string; to: string; relation: 'uses' | 'requires'; integrity: 'passed'
  necessity: string; condition: string | null; citationIds: string[]
}
export interface RetrievalHit {
  entryId: string; score: number; capabilityIds: string[]
  channels: Array<{channel: string; rank: number; rawScore: number}>
  viaClaimIds: string[]
  meaning: 'retrieval-candidate-only'
  rrfScore?: number; taskFit?: {coverage: number; roleMismatch: boolean; exactName: boolean}
  relevanceScore?: number; qualityBoost?: number
}
export interface CapabilityRetrievalResult {
  allHits?: RetrievalHit[]
  protocol: typeof retrievalProtocol; catalogDigest: string; query: string; expandedQuery: string
  hits: RetrievalHit[]; totalMatches: number; truncated: boolean
  fusionOrder: string[]; guardedBaselineIds: string[]
  diagnostics: {exactReference: boolean; hanQuery: boolean; capabilityChannelMatches: number; entryTextOnlyMatches: number; crossLanguageRewriteSuggested: boolean; taskSuitability: 'not-assessed'; qualityPrior: RetrievalQualityDiagnostics; suggestion: string | null}
  records: Array<{entryId: string; name: string; type: ComponentType; callable: boolean; planned: boolean; description: string; source: {repository: string; revision: string}; tags: string[]; capabilities: CapabilityRecord[]; omittedCapabilityIds: string[]; evidenceKind: 'catalog-claim'}>
  facets: {domain: string[]; subdomain: string[]}; executable: false; runtimeVerified: false
}

function ranked(c: Corpus, tokens: string[], weights: Record<string, number>, allowed: Set<string>, documentIds?: Set<string>) {
  // IDF depends on the corpus and query term, never the current document.
  // Keep query and field order (including repeated terms) for identical scores.
  const terms: Array<{token: string; idf: number}> = []
  for (const token of tokens) {
    const df = c.df.get(token)
    if (!df) continue
    const idf = Math.log(1 + (c.documents.length - df + 0.5) / (df + 0.5))
    terms.push({token, idf})
  }
  if (!terms.length) return []
  return c.documents.filter(d => allowed.has(d.entryId) && (!documentIds || documentIds.has(d.id))).map(doc => {
    let score = 0
    const fields = Object.entries(doc.fields)
    for (const {token, idf} of terms) {
      for (const [key, f] of fields) {
        const tf = f.terms.get(token) ?? 0
        if (!tf) continue
        // Entry tags are discovery hints. Rare tags do not get unbounded IDF weight.
        score += (weights[key] ?? 0) * (key === 'tags' ? Math.min(idf, 3) : idf) * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * f.length / c.averages.get(key)!))
      }
    }
    return {id: doc.id, entryId: doc.entryId, score}
  }).filter(row => row.score > 0).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
}

export function retrieveCapabilities(index: CapabilityRetrievalIndex, query: string, options: {
  limit?: number; types?: ComponentType[]; domains?: string[]; subdomains?: string[]; excludedEntryIds?: string[]; edges?: RetrievalEdge[]; k?: number
  baseline?: Array<{id: string; score: number}>
  includeAllHits?: boolean
} = {}): CapabilityRetrievalResult {
  const {limit = 20, k = 60} = options
  if (typeof query !== 'string' || !query.trim() || query.length > 1200 || /[\u0000-\u001f\u007f]/.test(query) || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(k) || k < 1) throw Error('invalid capability retrieval query/bounds')
  const registry = index.viewRegistry, eligibleCaps = registry.capabilities.filter(c => (!options.domains?.length || options.domains.includes(c.domain)) && (!options.subdomains?.length || options.subdomains.includes(c.subdomain)))
  const facetIds = new Set(eligibleCaps.map(c => c.implementationId))
  const capabilityIds = new Set(eligibleCaps.map(c => c.id))
  const excluded = new Set([...(registry.searchExcludedEntryIds ?? []), ...(options.excludedEntryIds ?? [])])
  const allowed = new Set(registry.implementations.filter(e => !e.planned && !excluded.has(e.id) && (!options.types?.length || options.types.includes(e.type)) && (!(options.domains?.length || options.subdomains?.length) || facetIds.has(e.id))).map(e => e.id))
  const exactCapability = registry.capabilities.find(c => c.id === query)
  const exactId = exactCapability?.implementationId ?? (index.entriesById.has(query) ? query : undefined)
  const expandedQuery = [expandSearchQuery(query), ...domainHints.filter(([zh]) => query.includes(zh)).map(([, en]) => en)].join(' ')
  const tokens = [...new Set(retrievalTokens(expandedQuery))]
  const english = tokens.filter(t => /^[a-z0-9]+$/.test(t)), fitTokens = english.length ? english : tokens
  const groups = fitTokens.map(t => [...new Set([t, ...(t.endsWith('ing') ? [t.slice(0, -3)] : []), ...(t.endsWith('s') && !t.endsWith('ss') ? [t.slice(0, -1)] : [])])])
  const hits = new Map<string, RetrievalHit>()
  const get = (id: string) => {
    let h = hits.get(id)
    if (!h) {h = {entryId: id, score: 0, capabilityIds: [], channels: [], viaClaimIds: [], meaning: 'retrieval-candidate-only'}; hits.set(id, h)}
    return h
  }
  if (/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query)) {
    if (exactId && allowed.has(exactId) && (!exactCapability || capabilityIds.has(exactCapability.id))) {
      const h = get(exactId); h.score = 1; h.channels.push({channel: 'exact-identity', rank: 1, rawScore: 1})
      if (exactCapability) h.capabilityIds.push(exactCapability.id)
    }
  } else {
    const channels = [
      ['task-relevance-baseline', (options.baseline ?? rankSearchResults(index.baselineDocuments, query, 'task-relevance')).filter(e => allowed.has(e.id)).map(e => ({id: e.id, entryId: e.id, score: e.score}))],
      ['capability-lexical', ranked(index.capabilities, tokens, {name: 2, task: 5, inputs: 1.5, outputs: 2, database: 1}, allowed, capabilityIds)],
      ['entry-name-tags', ranked(index.entries, tokens, {name: 4, tags: 0.6, description: 1}, allowed)],
      ['ontology-facets', ranked(index.facets, tokens, {domain: 1, subdomain: 2, task: 4}, allowed, capabilityIds)],
    ] as const
    for (const [channel, rows] of channels) {
      const seen = new Set<string>()
      for (const row of rows) {
        const h = get(row.entryId)
        if (channel !== 'entry-name-tags' && channel !== 'task-relevance-baseline' && !h.capabilityIds.includes(row.id)) h.capabilityIds.push(row.id)
        if (seen.has(row.entryId)) continue
        seen.add(row.entryId)
        const rank = seen.size
        // Retain the established task-only ranker as a conservative backbone.
        h.score += (channel === 'task-relevance-baseline' ? 3 : 1) / (k + rank)
        h.channels.push({channel, rank, rawScore: row.score})
      }
    }
    const seeds = [...hits.values()].sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId)).slice(0, limit)
    const seedRank = new Map(seeds.map((h, i) => [h.entryId, i + 1]))
    const edgeCandidates = new Map<string, {score: number; claims: Set<string>}>()
    const degree = new Map<string, number>()
    for (const edge of options.edges ?? []) if (edge.integrity === 'passed' && edge.citationIds.length && allowed.has(edge.to)) degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1)
    for (const edge of options.edges ?? []) {
      if (edge.integrity !== 'passed' || !edge.citationIds.length || !seedRank.has(edge.from) || !allowed.has(edge.to) || edge.from === edge.to || !['uses', 'requires'].includes(edge.relation)) continue
      const score = 1 / (seedRank.get(edge.from)! * Math.sqrt(degree.get(edge.from) ?? 1)), old = edgeCandidates.get(edge.to)
      if (old) {old.score = Math.max(old.score, score); old.claims.add(edge.id)} else edgeCandidates.set(edge.to, {score, claims: new Set([edge.id])})
    }
    const graph = [...edgeCandidates].sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0])).slice(0, 100)
    for (const [n, [id, value]] of graph.entries()) {
      const h = get(id); h.score += 1 / (k + n + 1); h.channels.push({channel: 'published-companions', rank: n + 1, rawScore: value.score}); h.viaClaimIds = [...value.claims].sort()
    }
  }
  const developmentTask = /harness|develop|testing|maintenance|开发|测试|维护/i.test(query)
  const direction = queryDirection(query)
  let normalizedQuery: string | undefined
  for (const hit of hits.values()) {
    if (hit.channels.some(c => c.channel === 'exact-identity')) continue
    const view = index.taskViews.get(hit.entryId)!
    const coverage = Math.max(0, ...[...view.capabilityTerms, new Set<string>()].map(terms => groups.filter(group => group.some(t => terms.has(t) || view.entryTerms.has(t))).length / Math.max(1, groups.length)))
    const roleMismatch = developmentTask !== view.development
    const exactName = view.name === (normalizedQuery ??= retrievalTokens(query).join(' '))
    hit.rrfScore = hit.score
    hit.taskFit = {coverage, roleMismatch, exactName}
    hit.score *= (0.25 + 0.75 * coverage) * (roleMismatch ? 0.55 : 1) * (exactName ? 1.25 : 1)
    if (direction) {
      let bestFactor = 0
      for (const capability of index.capabilitiesByEntry.get(hit.entryId) ?? []) {
        if (!capabilityIds.has(capability.id)) continue
        const terms = (ports: typeof capability.inputs) => new Set(ports.flatMap(port => directionTerms([port.type,port.format].filter(Boolean).join(' '))))
        const inputs = terms(capability.inputs), outputs = terms(capability.outputs)
        const outputFit = direction.outputTerms.filter(term => outputs.has(term)).length / direction.outputTerms.length
        const queryFit = direction.queryInput && ['query','keyword','term','search'].some(term => inputs.has(term))
        const sourceFit = direction.inputFormats.length > 0 && direction.inputFormats.every(term => inputs.has(term))
        const tableFit = direction.table && outputs.has('table')
        const inputPenalty = direction.queryInput && inputs.size > 0 && !queryFit ? 0.75 : 1
        const factor = 1 + 0.4 * outputFit + (queryFit ? 0.45 : 0) + (sourceFit ? 0.25 : 0) + (tableFit ? 0.2 : 0)
        bestFactor = Math.max(bestFactor, factor * inputPenalty)
      }
      hit.score *= bestFactor || 1
    }
    hit.relevanceScore = hit.score
    const prior = index.quality.entries.get(hit.entryId)
    if (prior) {hit.qualityBoost = Number.isFinite(prior.boost) ? Math.max(0, Math.min(RETRIEVAL_QUALITY_MAX_BOOST, prior.boost)) : 0; hit.score *= 1 + hit.qualityBoost}
  }
  const fused = [...hits.values()].sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
  // Compatibility can retain the old head's relative order only among current
  // fusion-head matches. It must not promote a weak lexical-only candidate past
  // stronger task/capability evidence. No candidate is filtered out by this guard.
  const headSize = Math.min(5, limit), competitiveHead = new Set(fused.slice(0, headSize).map(h => h.entryId))
  const guardedBaselineIds = options.baseline && !/^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query) ? [...new Set(options.baseline.filter(e => allowed.has(e.id) && hits.has(e.id)).map(e => e.id))].slice(0, headSize).filter(id => competitiveHead.has(id)) : []
  const all = [...guardedBaselineIds.map(id => hits.get(id)!), ...fused.filter(h => !guardedBaselineIds.includes(h.entryId))]
  const selected = all.slice(0, limit)
  const matchTerms = new Set(retrievalTokens(expandSearchQuery(query)))
  const records = selected.map(h => {
    const e = index.entriesById.get(h.entryId)!
    const entryCapabilities = index.capabilitiesByEntry.get(e.id) ?? []
    const matched = rankMatchedCapabilities(entryCapabilities.filter(c => capabilityIds.has(c.id)), matchTerms, 6)
    if (exactCapability?.implementationId === e.id) matched.capabilities = [exactCapability, ...matched.capabilities.filter(c => c.id !== exactCapability.id)].slice(0, 6)
    const shown = new Set(matched.capabilities.map(c => c.id))
    matched.omittedCapabilityIds = entryCapabilities.filter(c => !shown.has(c.id)).map(c => c.id)
    return {entryId: e.id, name: e.name, type: e.type, callable: e.callable, planned: e.planned, description: e.description, source: e.source, tags: e.tags, ...matched, evidenceKind: 'catalog-claim' as const}
  })
  const exactReference = /^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query), hanQuery = /\p{Script=Han}/u.test(query)
  const capabilityChannelMatches = selected.filter(h => h.channels.some(c => c.channel === 'capability-lexical' || c.channel === 'ontology-facets')).length
  const entryTextOnlyMatches = selected.filter(h => !h.channels.some(c => ['capability-lexical', 'ontology-facets', 'exact-identity', 'published-companions'].includes(c.channel))).length
  const crossLanguageRewriteSuggested = !exactReference && hanQuery && capabilityChannelMatches === 0
  return {protocol: retrievalProtocol, catalogDigest: index.catalogDigest, query, expandedQuery, hits: selected, ...(options.includeAllHits ? {allHits: all} : {}), records, fusionOrder: fused.slice(0, 100).map(h => h.entryId), guardedBaselineIds,
    diagnostics: {exactReference, hanQuery, capabilityChannelMatches, entryTextOnlyMatches, crossLanguageRewriteSuggested, taskSuitability: 'not-assessed', qualityPrior: index.quality.diagnostics, suggestion: crossLanguageRewriteSuggested ? 'Search again using English operation/data terms inferred from the same question; preserve identifiers and brands. A rewrite is a retrieval hypothesis, not a new task fact. Do not infer absence from this query.' : null},
    totalMatches: all.length, truncated: all.length > limit, facets: {domain: options.domains ?? [], subdomain: options.subdomains ?? []}, executable: false, runtimeVerified: false}
}

export function retrievalSearchReport(index: CapabilityRetrievalIndex, result: CapabilityRetrievalResult): SearchReport {
  return {query: result.query, types: ['skill', 'mcp', 'cli', 'dsh-plugin'], warnings: [], results: result.hits.map(h => {
    const e = index.entriesById.get(h.entryId)!
    return {id: e.id, name: e.name, description: e.description, type: e.type, provider: e.id.split('/').slice(0, 2).join('/'), source: e.source.repository, categories: e.tags, score: h.score, installability: 'inspect', verification: 'unverified', requiresAllowUnreviewed: true}
  })}
}

/** Select the task-relevant capabilities before applying a context budget. */
export function selectMatchedCapabilities(registry: CapabilityRegistry, entryId: string, query: string, max = 6): {capabilities: CapabilityRecord[]; omittedCapabilityIds: string[]} {
  return rankMatchedCapabilities(registry.capabilities.filter(c => c.implementationId === entryId),
    new Set(retrievalTokens(expandSearchQuery(query))), max)
}

function rankMatchedCapabilities(capabilities: readonly CapabilityRecord[], terms: Set<string>, max: number) {
  const rows = capabilities.map(c => ({c, score: retrievalTokens([c.task, c.subdomain, ...c.inputs.map(x => x.type), ...c.outputs.map(x => x.type)].join(' ')).filter(t => terms.has(t)).length})).sort((a, b) => b.score - a.score || a.c.id.localeCompare(b.c.id))
  return {capabilities: rows.slice(0, max).map(x => x.c), omittedCapabilityIds: rows.slice(max).map(x => x.c.id)}
}
