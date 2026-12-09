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
const unknown = (value: string | undefined) => value === undefined || ['', 'unknown', 'unspecified', 'not-specified', 'any'].includes(value)
const port = (value: SemanticDataType): SemanticPort => ({semanticType: value.type, ...(value.format !== undefined ? {format: value.format} : {})})
const endpoint = (capability: CapabilityRecord, value: SemanticDataType, portIndex: number): Endpoint => ({entryId: capability.implementationId, capabilityId: capability.id, portIndex, port: port(value)})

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
export function semanticDirectoryNeighbors(index: CapabilityRetrievalIndex, entryId: string, mode: DirectorySemanticNeighborMode, rawTask: DirectoryTaskSpec): DirectorySemanticNeighbor[] {
  if (!['producers', 'consumers', 'alternatives', 'complements'].includes(mode)) throw Error('unknown semantic neighbor mode')
  const task = parseDirectoryTaskSpec(rawTask), registry = index.registry
  const seed = registry.implementations.find(entry => entry.id === entryId)
  if (!seed || seed.planned || task.excludedEntryIds.includes(entryId)) throw Error('unknown, excluded or planned semantic neighbor seed')
  const seedCapabilities = registry.capabilities.filter(capability => capability.implementationId === entryId).sort((a, b) => a.id.localeCompare(b.id))
  const entries = new Map(registry.implementations.filter(entry => entry.id !== entryId && !entry.planned && !task.excludedEntryIds.includes(entry.id)).map(entry => [entry.id, entry]))
  const candidates = registry.capabilities.filter(capability => entries.has(capability.implementationId) && (!task.domains.length || task.domains.includes(capability.domain)) && (!task.subdomains.length || task.subdomains.includes(capability.subdomain))).sort((a, b) => a.implementationId.localeCompare(b.implementationId) || a.id.localeCompare(b.id))
  const matches = new Map<string, DirectorySemanticNeighbor>()
  const add = (capability: CapabilityRecord, match: DirectorySemanticNeighborMatch) => {
    let row = matches.get(capability.implementationId)
    if (!row) {
      row = {entryId: capability.implementationId, kind: mode, basis: 'semantic-hypothesis', match, matchCount: 0, directionCounts: {producer: 0, consumer: 0, sharedTask: 0}, callable: entries.get(capability.implementationId)!.callable, executable: false, runtimeVerified: false, boundary}
      matches.set(row.entryId, row)
    }
    row.matchCount++
    row.directionCounts[match.kind === 'shared-task' ? 'sharedTask' : match.direction]++
    // Prefer a fully specified witness, without allocating all other matching pairs.
    if (row.match.kind === 'io' && row.match.compatibility === 'conditional' && match.kind === 'io' && match.compatibility === 'compatible') row.match = match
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
  return [...matches.values()].sort((a, b) => priority(a) - priority(b) || a.entryId.localeCompare(b.entryId))
}
