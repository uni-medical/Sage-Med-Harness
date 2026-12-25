// LOCKED: false
import assert from 'node:assert/strict'
import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseCapabilityRegistry, type CapabilityRecord, type CapabilityRegistry} from './capability-registry.js'
import type {EntryHarness} from '../authoring/entry-harness.js'
import {intakeHash, readIntakeFile} from '../entry/entry-intake-state.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

const digestPattern = /^[a-f0-9]{64}$/
const generatedIdPattern = /^(?:skill|cli|dsh-plugin):user\/added\/[a-f0-9]{24}$/
const maxGraphBytes = 64 * 1024 * 1024
const pathFromModule = resolve(dirname(dirname(fileURLToPath(import.meta.url))), '../generated_components/relations.json')
export const defaultGeneratedComponentsRelationsPath = (): string => pathFromModule

export interface GeneratedComponentEvidence {
  entryId: string
  entryVersion: string
  paperNumber: number
  targetId: string
  kind: 'capability-claim' | 'declared-dependency' | 'declared-native-replacement'
  source?: string
  targetScope?: 'official-catalog' | 'generated-components'
  quote?: string
  admissionReportSha256?: string
  nativeRevision?: string
}

export interface GeneratedComponentRelation {
  id: string
  type: 'provides' | 'requires' | 'composes_with' | 'alternative_to'
  kind?: 'declared-use'
  from: string
  to: string
  condition: string | null
  origin: 'generated-component-declaration'
  sourceRelationId: string
  evidenceDigest: string
  generatedEvidence: GeneratedComponentEvidence
  runtimeVerified: false
}

export interface GeneratedComponentGraphEntry {
  id: string
  stableId: string
  version: string
  type: 'skill' | 'cli' | 'dsh-plugin'
  name: string
  description: string
  paperNumber: number
  targetId: string
  source: {repository: string; revision: string}
  selection: string | null
  tags: string[]
  capabilities: string[]
  inputFile: string
  inputSha256: string
  specFile: string
  specSha256: string
  harness?: Record<string, unknown>
  admissionReportSha256?: string
}

export interface GeneratedComponentsGraph {
  _locked: boolean
  schemaVersion: 1
  kind: 'dsh-med-generated-components-relations'
  snapshot: {
    id: string
    indexSha256: string
    totalEntries: number
    formalEntries: number
    candidateEntries: number
    byType: Record<'skill' | 'cli' | 'dsh-plugin', number>
    runtimeControlsFormal: number
    runtimeControlsCandidate: number
  }
  entries: GeneratedComponentGraphEntry[]
  nativeTargets: Array<{id: string; name: string; revision: string}>
  capabilities: CapabilityRecord[]
  relations: GeneratedComponentRelation[]
  counts: {
    entries: number
    capabilities: number
    provides: number
    requires: number
    composesWith: number
    alternativeTo: number
    officialTargetEdges: number
    officialTargetUniqueEntries: number
    generatedTargetEdges: number
    generatedTargetUniqueEntries: number
    nativeTargets: number
    totalRelations: number
  }
  digest: string
}

/** Validate the generated-components relation snapshot and replay its canonical digest and capability hashes. */
export function parseGeneratedComponentsGraph(raw: unknown): GeneratedComponentsGraph {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid generated components graph')
  const graph = raw as GeneratedComponentsGraph
  assert(graph.schemaVersion === 1 && graph.kind === 'dsh-med-generated-components-relations', 'invalid generated components graph header')
  assert(typeof graph.digest === 'string' && digestPattern.test(graph.digest), 'invalid generated components graph digest')
  assert(graph.snapshot && typeof graph.snapshot.id === 'string' && digestPattern.test(graph.snapshot.indexSha256), 'invalid generated components snapshot header')
  for (const key of ['entries', 'nativeTargets', 'capabilities', 'relations'] as const) {
    assert(Array.isArray(graph[key]), `invalid generated components ${key}`)
  }
  const {digest, ...body} = graph
  assert(snapshotDigest(body) === digest, 'generated components graph digest mismatch')

  const seenIds = new Set<string>()
  const entryIds = new Set<string>()
  const nativeIds = new Set<string>()
  const capById = new Map<string, CapabilityRecord>()

  for (const entry of graph.entries) {
    assert(generatedIdPattern.test(entry.id) && digestPattern.test(entry.version) && !seenIds.has(entry.id), 'invalid generated component entry')
    seenIds.add(entry.id)
    entryIds.add(entry.id)
  }
  for (const target of graph.nativeTargets) {
    assert(/^dsh-plugin:deepseek-ai\/deepseek-harness\/[a-z0-9-]+$/.test(target.id) && /^[a-f0-9]{40}$/.test(target.revision) && !seenIds.has(target.id), 'invalid generated component native target')
    seenIds.add(target.id)
    nativeIds.add(target.id)
  }
  for (const cap of graph.capabilities) {
    assert(/^cap:[a-f0-9]{40}$/.test(cap.id) && entryIds.has(cap.implementationId) && !seenIds.has(cap.id), 'invalid generated component capability')
    const {id: _id, implementationId: _owner, contractDigest, ...contract} = cap
    assert(snapshotDigest(contract) === contractDigest, 'generated component capability contract digest mismatch')
    seenIds.add(cap.id)
    capById.set(cap.id, cap)
  }
  for (const rel of graph.relations) {
    assert(/^component:[a-f0-9]{40}$/.test(rel.id) && !seenIds.has(rel.id), 'invalid or duplicate generated component relation id')
    assert(rel.origin === 'generated-component-declaration' && rel.runtimeVerified === false && rel.from !== rel.to, 'invalid generated component relation provenance')
    assert(rel.generatedEvidence && generatedIdPattern.test(rel.generatedEvidence.entryId) && digestPattern.test(rel.generatedEvidence.entryVersion), 'invalid generated component relation evidence')
    if (rel.type === 'provides') {
      assert(entryIds.has(rel.from) && capById.get(rel.to)?.implementationId === rel.from, 'invalid generated component provides binding')
    } else if (rel.type === 'alternative_to') {
      assert(nativeIds.has(rel.from) && entryIds.has(rel.to), 'invalid generated component replacement binding')
    } else if (rel.type === 'requires' || rel.type === 'composes_with') {
      assert(entryIds.has(rel.from) && typeof rel.to === 'string' && rel.to.length > 0, 'invalid generated component dependency binding')
    } else {
      throw new Error(`unexpected generated component relation type: ${String(rel.type)}`)
    }
    seenIds.add(rel.id)
  }
  assert(
    graph.counts.entries === graph.entries.length &&
      graph.counts.capabilities === graph.capabilities.length &&
      graph.counts.nativeTargets === graph.nativeTargets.length &&
      graph.counts.totalRelations === graph.relations.length,
    'generated components graph counts mismatch',
  )
  return graph
}

/** Load and validate the optional sibling generated_components/relations.json snapshot. */
export async function loadGeneratedComponentsGraph(path = defaultGeneratedComponentsRelationsPath()): Promise<GeneratedComponentsGraph | undefined> {
  const bytes = await readIntakeFile(path, true, maxGraphBytes)
  if (!bytes) return undefined
  return parseGeneratedComponentsGraph(JSON.parse(bytes.toString('utf8')))
}

/** Open the optional sibling generated_components/relations.json snapshot and verify targets against the official registry. */
export async function openGeneratedComponentsGraph(registry: CapabilityRegistry, path = defaultGeneratedComponentsRelationsPath()) {
  const bytes = await readIntakeFile(path, true, maxGraphBytes)
  const sha = bytes && intakeHash(bytes)
  let relations: GeneratedComponentRelation[] = []
  let capabilities = new Map<string, CapabilityRecord>()
  if (bytes) {
    const graph = parseGeneratedComponentsGraph(JSON.parse(bytes.toString('utf8')))
    const officialIds = new Set(registry.implementations.map(entry => entry.id))
    const generatedIds = new Set(graph.entries.map(entry => entry.id))
    for (const rel of graph.relations) {
      if ((rel.type === 'requires' || rel.type === 'composes_with') && !generatedIds.has(rel.to) && !officialIds.has(rel.to)) {
        throw new Error(`generated component relation references unknown target: ${rel.from} -> ${rel.to}`)
      }
    }
    relations = graph.relations
    capabilities = new Map(graph.capabilities.map(cap => [cap.id, cap]))
  }
  return {
    sha,
    relations,
    capabilities,
    async checkSnapshot() {
      const current = await readIntakeFile(path, true, maxGraphBytes)
      if ((current && intakeHash(current)) !== sha) {
        throw new Error('generated components relation publication changed during query')
      }
    },
  }
}

/** Project read-only formal generated_components entries into a search registry view without touching userInventory or native digests. */
export function withGeneratedComponents(registry: CapabilityRegistry, graph: GeneratedComponentsGraph, path = defaultGeneratedComponentsRelationsPath()): CapabilityRegistry {
  if (!graph.entries.length) return registry
  assert(!registry.generatedComponents, 'generated components projection already applied')
  const existing = new Set(registry.implementations.map(row => row.id))
  const addedEntries = graph.entries.filter(entry => !existing.has(entry.id))
  if (!addedEntries.length) return registry
  const addedIds = new Set(addedEntries.map(entry => entry.id))
  const next = structuredClone(registry)
  const existingCapIds = new Set(next.capabilities.map(cap => cap.id))
  const capsByImpl = new Map<string, string[]>()
  for (const cap of graph.capabilities) {
    if (!addedIds.has(cap.implementationId)) continue
    assert(!existingCapIds.has(cap.id), 'generated component capability ID collision')
    existingCapIds.add(cap.id)
    next.capabilities.push(structuredClone(cap))
    const list = capsByImpl.get(cap.implementationId) ?? []
    list.push(cap.id)
    capsByImpl.set(cap.implementationId, list)
  }
  for (const entry of addedEntries) {
    next.implementations.push({
      ...(entry.harness ? {harness: entry.harness as unknown as EntryHarness} : {}),
      id: entry.id,
      semanticId: entry.stableId,
      type: entry.type,
      name: entry.name,
      description: entry.description,
      tags: [...entry.tags],
      source: {...entry.source},
      componentId: entry.stableId,
      selection: entry.selection ?? null,
      callable: false,
      planned: false,
      capabilities: capsByImpl.get(entry.id) ?? [],
      generatedEntry: {
        snapshotId: graph.snapshot.id,
        paperNumber: entry.paperNumber,
        targetId: entry.targetId,
        version: entry.version,
        specFile: `generated_components/${entry.specFile}`,
        inputFile: `generated_components/${entry.inputFile}`,
      },
    })
  }
  next.generatedComponents = {
    path,
    digest: graph.digest,
    snapshotId: graph.snapshot.id,
    entryIds: addedEntries.map(entry => entry.id),
    nativeDigest: snapshotDigest(registry),
  }
  return parseCapabilityRegistry(next)
}

/** Strip read-only generated_components nodes and verify the underlying registry digest is unchanged. */
export function withoutGeneratedComponents(registry: CapabilityRegistry): CapabilityRegistry {
  if (!registry.generatedComponents) return registry
  const {generatedComponents, ...body} = registry
  const ids = new Set(generatedComponents.entryIds)
  const original = {
    ...body,
    implementations: body.implementations.filter(row => !ids.has(row.id)),
    capabilities: body.capabilities.filter(cap => !ids.has(cap.implementationId)),
  }
  assert(snapshotDigest(original) === generatedComponents.nativeDigest, 'generated components base registry changed')
  return original
}
