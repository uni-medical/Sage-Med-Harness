import type {CapabilityRetrievalIndex} from '../../commands/search/capability-retrieval.js'
import type {CapabilityRecord} from './capability-registry.js'
import type {SemanticDataType} from '../../dev-commands/forge/ecosystem/ecosystem-entry.js'
import {parseDirectoryTaskSpec, type DirectoryTaskSpec} from './directory-task-spec.js'
import {semanticCompatibility, type SemanticPort} from '../../commands/metaharness/task-composition-planner.js'

export type DirectorySemanticNeighborMode = 'producers' | 'consumers' | 'alternatives' | 'complements'
type Endpoint = {entryId: string; capabilityId: string; portIndex: number; port: SemanticPort}
export type DirectorySemanticNeighborMatch =
  | {kind: 'io'; direction: 'producer' | 'consumer'; source: Endpoint; target: Endpoint; compatibility: 'compatible' | 'conditional'; reasons: string[]}
  | {kind: 'shared-task'; sourceCapabilityId: string; targetCapabilityId: string; task: string}
export interface DirectorySemanticNeighbor {
  entryId: string
  kind: DirectorySemanticNeighborMode
  basis: 'semantic-hypothesis'
  match: DirectorySemanticNeighborMatch
  matchCount: number
  directionCounts: {producer: number; consumer: number; sharedTask: number}
  callable: boolean
  executable: false
  runtimeVerified: false
  boundary: string
}
const boundary = 'Discovery leads from standardized catalog claims only; not requires relations, verified parameter bindings, interchangeable interfaces or runtime validation. Skills may describe procedures rather than executable actions.'
const GENERIC_PORT_TYPES = new Set(['string', 'text', 'number', 'integer', 'boolean', 'object', 'json', 'array', 'file', 'files', 'data', 'table', 'csv', 'url', 'uri'])
const normToken = (value: string | undefined): string => (value ?? '').trim().toLowerCase()
const unknown = (value: string | undefined) => value === undefined || ['', 'unknown', 'unspecified', 'not-specified', 'any'].includes(normToken(value))
const port = (value: SemanticDataType): SemanticPort => ({semanticType: value.type.trim(), ...(value.format !== undefined ? {format: value.format.trim()} : {})})
const endpoint = (capability: CapabilityRecord, value: SemanticDataType, portIndex: number): Endpoint => ({entryId: capability.implementationId, capabilityId: capability.id, portIndex, port: port(value)})

export type RegistryPortIdfStats = {
  totalEntries: number
  maxIdf: number
  portIdf: (rawType: string | undefined) => number
  taskIdf: (rawTask: string | undefined) => number
  isSuperHubPort: (rawType: string | undefined) => boolean
  componentSizes: Map<string, number>
  componentByEntry: Map<string, string>
}

const IDF_CACHE = new WeakMap<ReadonlyArray<unknown>, WeakMap<ReadonlyArray<unknown>, RegistryPortIdfStats>>()

export function computeRegistryPortIdf(implementations: ReadonlyArray<{id: string; planned?: boolean; componentId?: string}>, capabilities: ReadonlyArray<CapabilityRecord>): RegistryPortIdfStats {
  let byCap = IDF_CACHE.get(implementations)
  const cached = byCap?.get(capabilities)
  if (cached) return cached
  const activeEntryIds = new Set<string>()
  const componentSizes = new Map<string, number>()
  const componentByEntry = new Map<string, string>()
  for (const impl of implementations) {
    if (impl.planned) continue
    activeEntryIds.add(impl.id)
    if (impl.componentId) {
      componentByEntry.set(impl.id, impl.componentId)
      componentSizes.set(impl.componentId, (componentSizes.get(impl.componentId) ?? 0) + 1)
    }
  }
  const typeEntries = new Map<string, Set<string>>()
  const taskEntries = new Map<string, Set<string>>()
  for (const cap of capabilities) {
    if (!activeEntryIds.has(cap.implementationId)) continue
    const tKey = normToken(cap.task)
    if (tKey) {
      let set = taskEntries.get(tKey)
      if (!set) { set = new Set(); taskEntries.set(tKey, set) }
      set.add(cap.implementationId)
    }
    for (const item of [...(cap.inputs ?? []), ...(cap.outputs ?? [])]) {
      if (unknown(item.type)) continue
      const key = normToken(item.type)
      let set = typeEntries.get(key)
      if (!set) { set = new Set(); typeEntries.set(key, set) }
      set.add(cap.implementationId)
    }
  }
  const totalEntries = Math.max(1, activeEntryIds.size)
  const maxIdf = Math.log(totalEntries + 1)
  const portIdf = (rawType: string | undefined): number => {
    const key = normToken(rawType)
    if (!key) return 0
    if (GENERIC_PORT_TYPES.has(key)) return 0.05
    const df = typeEntries.get(key)?.size ?? 0
    return Math.log((totalEntries + 1) / (1 + df))
  }
  const taskIdf = (rawTask: string | undefined): number => {
    const key = normToken(rawTask)
    if (!key) return 0.5
    const df = taskEntries.get(key)?.size ?? 0
    return Math.log((totalEntries + 1) / (1 + df))
  }
  const isSuperHubPort = (rawType: string | undefined): boolean => {
    const key = normToken(rawType)
    if (!key || GENERIC_PORT_TYPES.has(key)) return true
    if (totalEntries < 20) return false
    const df = typeEntries.get(key)?.size ?? 0
    return df / totalEntries > 0.35
  }
  const stats: RegistryPortIdfStats = {totalEntries, maxIdf: Math.max(1, maxIdf), portIdf, taskIdf, isSuperHubPort, componentSizes, componentByEntry}
  if (!byCap) {
    byCap = new WeakMap()
    IDF_CACHE.set(implementations, byCap)
  }
  byCap.set(capabilities, stats)
  return stats
}

function compatible(source: SemanticPort, target: SemanticPort) {
  // A neighbor needs positive same-type evidence: unknown is a gap, never a wildcard.
  const reasons: string[] = []
  if (unknown(source.semanticType) || unknown(target.semanticType)) return undefined
  const produced = {...source}, required = {...target}
  if (unknown(source.format) || unknown(target.format)) reasons.push('format-unknown')
  if (unknown(produced.format)) delete produced.format
  if (unknown(required.format)) delete required.format
  const comparison = semanticCompatibility(produced, required)
  if (comparison.status === 'incompatible') return undefined
  reasons.push(...comparison.reasons)
  return {compatibility: comparison.status === 'unknown' || reasons.length ? 'conditional' as const : 'compatible' as const, reasons: [...new Set(reasons)]}
}

/** One-hop catalog hypotheses only. Keep one witness per Entry while counting matches without materializing their Cartesian product. */
export function semanticDirectoryNeighbors(
  index: CapabilityRetrievalIndex,
  entryId: string,
  mode: DirectorySemanticNeighborMode,
  rawTask: DirectoryTaskSpec,
  precomputedIdf?: RegistryPortIdfStats,
): DirectorySemanticNeighbor[] {
  if (!['producers', 'consumers', 'alternatives', 'complements'].includes(mode)) throw Error('unknown semantic neighbor mode')
  const task = parseDirectoryTaskSpec(rawTask), registry = index.registry
  const seed = registry.implementations.find(entry => entry.id === entryId)
  if (!seed || seed.planned || task.excludedEntryIds.includes(entryId)) throw Error('unknown, excluded or planned semantic neighbor seed')
  const seedCapabilities = registry.capabilities.filter(capability => capability.implementationId === entryId).sort((a, b) => a.id.localeCompare(b.id))
  const entries = new Map(registry.implementations.filter(entry => entry.id !== entryId && !entry.planned && !task.excludedEntryIds.includes(entry.id)).map(entry => [entry.id, entry]))
  const candidates = registry.capabilities.filter(capability => entries.has(capability.implementationId) && (!task.domains.length || task.domains.includes(capability.domain)) && (!task.subdomains.length || task.subdomains.includes(capability.subdomain))).sort((a, b) => a.implementationId.localeCompare(b.implementationId) || a.id.localeCompare(b.id))
  const idfStats = precomputedIdf ?? computeRegistryPortIdf(registry.implementations, registry.capabilities)
  const matches = new Map<string, DirectorySemanticNeighbor>()
  const bestEdgeScore = new Map<string, number>()
  const isGenericOrHubEdge = (match: DirectorySemanticNeighborMatch): boolean => {
    if (match.kind !== 'io') return false
    const src = match.source.port.semanticType, dst = match.target.port.semanticType
    return (GENERIC_PORT_TYPES.has(normToken(src)) || idfStats.isSuperHubPort(src)) &&
      (GENERIC_PORT_TYPES.has(normToken(dst)) || idfStats.isSuperHubPort(dst))
  }
  const edgeSpecificity = (match: DirectorySemanticNeighborMatch): number => {
    if (match.kind === 'shared-task') return idfStats.taskIdf(match.task)
    const srcIdf = idfStats.portIdf(match.source.port.semanticType)
    const dstIdf = idfStats.portIdf(match.target.port.semanticType)
    const baseIdf = Math.max(srcIdf, dstIdf)
    return baseIdf * (match.compatibility === 'compatible' ? 1 : 0.65)
  }
  const add = (capability: CapabilityRecord, match: DirectorySemanticNeighborMatch) => {
    const score = edgeSpecificity(match)
    let row = matches.get(capability.implementationId)
    if (!row) {
      row = {entryId: capability.implementationId, kind: mode, basis: 'semantic-hypothesis', match, matchCount: 0, directionCounts: {producer: 0, consumer: 0, sharedTask: 0}, callable: entries.get(capability.implementationId)!.callable, executable: false, runtimeVerified: false, boundary}
      matches.set(row.entryId, row)
      bestEdgeScore.set(row.entryId, score)
    } else {
      const prevScore = bestEdgeScore.get(row.entryId) ?? 0
      const prevGeneric = isGenericOrHubEdge(row.match), nextGeneric = isGenericOrHubEdge(match)
      const upgradesToDomain = prevGeneric && !nextGeneric
      const upgradesCompat = (!nextGeneric || prevGeneric) &&
        row.match.kind === 'io' && row.match.compatibility === 'conditional' &&
        match.kind === 'io' && match.compatibility === 'compatible'
      const sameCompatBetterIdf = (!nextGeneric || prevGeneric) && (
        row.match.kind === match.kind &&
        (match.kind !== 'io' || (row.match.kind === 'io' && row.match.compatibility === match.compatibility)) &&
        score > prevScore + 1e-9
      )
      if (upgradesToDomain || upgradesCompat || sameCompatBetterIdf) row.match = match
      if (score > prevScore) bestEdgeScore.set(row.entryId, score)
    }
    row.matchCount++
    row.directionCounts[match.kind === 'shared-task' ? 'sharedTask' : match.direction]++
  }
  const connect = (source: CapabilityRecord, outputs: SemanticDataType[], target: CapabilityRecord, inputs: SemanticDataType[], candidate: CapabilityRecord, direction: 'producer' | 'consumer') => {
    for (const [sourceIndex, output] of outputs.entries()) for (const [targetIndex, input] of inputs.entries()) {
      const comparison = compatible(port(output), port(input))
      if (comparison) add(candidate, {kind: 'io', direction, source: endpoint(source, output, sourceIndex), target: endpoint(target, input, targetIndex), ...comparison})
    }
  }
  for (const candidate of candidates) for (const selected of seedCapabilities) {
    if (mode === 'alternatives') {
      if (selected.task === candidate.task) add(candidate, {kind: 'shared-task', sourceCapabilityId: selected.id, targetCapabilityId: candidate.id, task: selected.task})
    } else {
      if (mode === 'producers' || mode === 'complements') connect(candidate, candidate.outputs, selected, selected.inputs, candidate, 'producer')
      if (mode === 'consumers' || mode === 'complements') connect(selected, selected.outputs, candidate, candidate.inputs, candidate, 'consumer')
    }
  }
  const priority = (row: DirectorySemanticNeighbor) => row.match.kind === 'io' && row.match.compatibility === 'compatible' ? 0 : 1
  const rankScore = (row: DirectorySemanticNeighbor): number => {
    const rawIdf = bestEdgeScore.get(row.entryId) ?? 0
    const compId = idfStats.componentByEntry.get(row.entryId)
    const pkgSize = compId ? (idfStats.componentSizes.get(compId) ?? 1) : 1
    const focusFactor = 1 / (1 + 0.12 * Math.log2(Math.max(1, pkgSize)))
    const readinessBonus = row.callable ? 0.15 : 0
    return rawIdf * focusFactor + readinessBonus
  }
  return [...matches.values()].sort((a, b) => priority(a) - priority(b) || (rankScore(b) - rankScore(a)) || a.entryId.localeCompare(b.entryId))
}
