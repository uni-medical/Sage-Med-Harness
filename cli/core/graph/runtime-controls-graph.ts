// LOCKED: false
import assert from 'node:assert/strict'
import {parseEntryHarness, type EntryHarness} from '../../commands/create/entry-harness.js'
import {intakeHash, readIntakeFile} from '../shared/fs-lock.js'
import {repoPath} from '../shared/paths.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {parseCapabilityRegistry, type CapabilityRecord, type CapabilityRegistry} from './capability-registry.js'
import {defaultPaperPluginGraphPath, parsePaperPluginGraph, type PaperPluginGraph, type PaperPluginRelation} from './paper-plugin-graph/publication.js'

const digestPattern = /^[a-f0-9]{64}$/
const paperIdPattern = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const maxFileBytes = 32 * 1024 * 1024

export const defaultRuntimeControlsInventoryPath = (): string => repoPath('runtimeControlsInventory')
export const defaultRuntimeControlsRelationsPath = (): string => defaultPaperPluginGraphPath()

export interface RuntimeControlsLiteratureSource {
  kind: 'literature'
  number: number
  label: string
  title: string
  url: string
  pdf_sha256: string
}

export interface RuntimeControlsLocator {
  definition_file: string
  manifest: string
}

export interface RuntimeControlsEvidence {
  admission_version: number
  status: string
  checked_at: string
  report: string
  report_sha256: string
  independent_policy: string
  independent_policy_sha256: string
  native_session_replay: boolean
}

export interface RuntimeControlsInventoryEntry {
  id: string
  stable_id: string
  entry_version: string
  type: 'dsh-plugin'
  name: string
  description: string
  trust: 'formal'
  source: RuntimeControlsLiteratureSource
  locator: RuntimeControlsLocator
  details: {harness: EntryHarness}
  installation: Record<string, unknown>
  evidence: RuntimeControlsEvidence
}

export interface RuntimeControlsInventory {
  _locked: boolean
  schema_version: 'dsh-med-paper-plugin-inventory-v1'
  snapshot: {
    kind: string
    counting_unit: string
    formal_inventory: {path: string; sha256: string; inventory_digest: string}
    [key: string]: unknown
  }
  counts: {papers: number; entries: number; by_type: Record<string, number>; by_role: Record<string, number>}
  entries: RuntimeControlsInventoryEntry[]
}

export interface RuntimeControlsGraph {
  inventory: RuntimeControlsInventory
  paperGraph: PaperPluginGraph
  inventoryDigest: string
  relationsDigest: string
  snapshotId: string
  entries: RuntimeControlsInventoryEntry[]
  capabilities: CapabilityRecord[]
  relations: PaperPluginRelation[]
}

/** Validate runtime_controls/inventory.json without assuming artifacts/ is present in Git. */
export function parseRuntimeControlsInventory(raw: unknown): RuntimeControlsInventory {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid runtime_controls inventory')
  const inv = raw as RuntimeControlsInventory
  assert(inv.schema_version === 'dsh-med-paper-plugin-inventory-v1' && Array.isArray(inv.entries) && inv.entries.length > 0, 'invalid runtime_controls inventory header')
  assert(inv.snapshot && typeof inv.snapshot.formal_inventory?.inventory_digest === 'string' && digestPattern.test(inv.snapshot.formal_inventory.inventory_digest), 'invalid runtime_controls snapshot digest')
  const seen = new Set<string>()
  for (const entry of inv.entries) {
    assert(entry && paperIdPattern.test(entry.id) && !seen.has(entry.id), 'invalid or duplicate runtime_controls entry id')
    assert(entry.type === 'dsh-plugin' && entry.trust === 'formal' && typeof entry.stable_id === 'string' && digestPattern.test(entry.entry_version), 'invalid runtime_controls entry identity')
    assert(typeof entry.name === 'string' && entry.name.length > 0 && typeof entry.description === 'string' && entry.description.length > 0, 'invalid runtime_controls entry text')
    assert(entry.source && entry.source.kind === 'literature' && Number.isSafeInteger(entry.source.number) && typeof entry.source.label === 'string' && typeof entry.source.title === 'string' && typeof entry.source.url === 'string' && digestPattern.test(entry.source.pdf_sha256), 'invalid runtime_controls literature source')
    assert(entry.locator && typeof entry.locator.definition_file === 'string' && typeof entry.locator.manifest === 'string', 'invalid runtime_controls locator')
    assert(entry.details && entry.details.harness, 'missing runtime_controls harness metadata')
    const harness = parseEntryHarness(entry.details.harness, 'dsh-plugin')
    assert(harness.role !== 'environment', 'runtime_controls mechanism cannot use environment role')
    assert(entry.evidence && Number.isSafeInteger(entry.evidence.admission_version) && typeof entry.evidence.status === 'string' && typeof entry.evidence.checked_at === 'string' && typeof entry.evidence.report === 'string' && digestPattern.test(entry.evidence.report_sha256) && typeof entry.evidence.independent_policy === 'string' && digestPattern.test(entry.evidence.independent_policy_sha256) && typeof entry.evidence.native_session_replay === 'boolean', 'invalid runtime_controls evidence metadata')
    seen.add(entry.id)
  }
  assert(inv.counts?.entries === inv.entries.length, 'runtime_controls inventory counts mismatch')
  return inv
}

/** Combine validated runtime_controls metadata with the cryptographically replayed paper-plugin-relations publication. */
export function buildRuntimeControlsGraph(inventory: RuntimeControlsInventory, paperGraph: PaperPluginGraph, inventorySha256: string, relationsSha256: string): RuntimeControlsGraph {
  const paperById = new Map(paperGraph.entries.map(row => [row.id, row]))
  assert(paperById.size === inventory.entries.length, 'runtime_controls inventory and paper-plugin-relations entry count mismatch')
  for (const entry of inventory.entries) {
    const node = paperById.get(entry.id)
    assert(node && node.version === entry.entry_version && node.admissionReportSha256 === entry.evidence.report_sha256 && node.stableId === entry.stable_id, `runtime_controls entry mismatch with paper-plugin-relations: ${entry.id}`)
  }
  return {
    inventory,
    paperGraph,
    inventoryDigest: inventorySha256,
    relationsDigest: relationsSha256,
    snapshotId: inventory.snapshot.formal_inventory.inventory_digest,
    entries: inventory.entries,
    capabilities: paperGraph.capabilities,
    relations: paperGraph.relations,
  }
}

/** Load and cross-check runtime_controls/inventory.json against graph/relations/paper-plugin-relations.json. */
export async function loadRuntimeControlsGraph(
  inventoryPath = defaultRuntimeControlsInventoryPath(),
  relationsPath = defaultRuntimeControlsRelationsPath(),
): Promise<RuntimeControlsGraph | undefined> {
  const [invBytes, relBytes] = await Promise.all([
    readIntakeFile(inventoryPath, true, maxFileBytes),
    readIntakeFile(relationsPath, true, maxFileBytes),
  ])
  if (!invBytes || !relBytes) return undefined
  const inventory = parseRuntimeControlsInventory(JSON.parse(invBytes.toString('utf8')))
  const paperGraph = parsePaperPluginGraph(JSON.parse(relBytes.toString('utf8')))
  return buildRuntimeControlsGraph(inventory, paperGraph, intakeHash(invBytes), intakeHash(relBytes))
}

/** Open read-only runtime_controls relations for component-relations-reader without requiring writable userInventory admission. */
export async function openRuntimeControlsGraph(
  inventoryPath = defaultRuntimeControlsInventoryPath(),
  relationsPath = defaultRuntimeControlsRelationsPath(),
) {
  const [invBytes, relBytes] = await Promise.all([
    readIntakeFile(inventoryPath, true, maxFileBytes),
    readIntakeFile(relationsPath, true, maxFileBytes),
  ])
  const sha = invBytes && relBytes ? snapshotDigest({inventory: intakeHash(invBytes), relations: intakeHash(relBytes)}) : null
  const graph = invBytes && relBytes
    ? buildRuntimeControlsGraph(
      parseRuntimeControlsInventory(JSON.parse(invBytes.toString('utf8'))),
      parsePaperPluginGraph(JSON.parse(relBytes.toString('utf8'))),
      intakeHash(invBytes),
      intakeHash(relBytes),
    )
    : undefined
  return {
    sha,
    relations: graph?.relations ?? [],
    capabilities: new Map((graph?.capabilities ?? []).map(cap => [cap.id, cap])),
    async checkSnapshot() {
      const [nowInv, nowRel] = await Promise.all([
        readIntakeFile(inventoryPath, true, maxFileBytes),
        readIntakeFile(relationsPath, true, maxFileBytes),
      ])
      const nowSha = nowInv && nowRel ? snapshotDigest({inventory: intakeHash(nowInv), relations: intakeHash(nowRel)}) : null
      if (nowSha !== sha) throw Error('runtime_controls read-only snapshot changed during query')
    },
  }
}

/** Project read-only runtime_controls paper mechanism plugins into a discovery registry view without granting install/edit authority. */
export function withRuntimeControls(
  registry: CapabilityRegistry,
  graph: RuntimeControlsGraph,
  inventoryPath = defaultRuntimeControlsInventoryPath(),
  relationsPath = defaultRuntimeControlsRelationsPath(),
): CapabilityRegistry {
  if (!graph.entries.length) return registry
  assert(!registry.runtimeControls, 'runtime_controls projection already applied')
  const existing = new Set(registry.implementations.map(row => row.id))
  const addedEntries = graph.entries.filter(entry => !existing.has(entry.id))
  if (!addedEntries.length) return registry
  const addedIds = new Set(addedEntries.map(entry => entry.id))
  const next = structuredClone(registry)
  const existingCapIds = new Set(next.capabilities.map(cap => cap.id))
  const capsByImpl = new Map<string, string[]>()
  for (const cap of graph.capabilities) {
    if (!addedIds.has(cap.implementationId)) continue
    assert(!existingCapIds.has(cap.id), 'runtime_controls capability ID collision')
    existingCapIds.add(cap.id)
    next.capabilities.push(structuredClone(cap))
    const list = capsByImpl.get(cap.implementationId) ?? []
    list.push(cap.id)
    capsByImpl.set(cap.implementationId, list)
  }
  for (const entry of addedEntries) {
    const suffix = entry.id.split('/').at(-1)!
    const tags = [...new Set(['paper-derived', 'runtime-controls', entry.details.harness.role, ...(entry.source.label ? [entry.source.label] : [])])]
    next.implementations.push({
      harness: structuredClone(entry.details.harness),
      id: entry.id,
      semanticId: entry.stable_id,
      type: 'dsh-plugin',
      name: entry.name,
      description: entry.description,
      tags,
      source: {repository: `user-inventory:${suffix}`, revision: entry.entry_version},
      componentId: entry.stable_id,
      selection: null,
      callable: false,
      planned: false,
      capabilities: capsByImpl.get(entry.id) ?? [],
      runtimeControlEntry: {
        snapshotId: graph.snapshotId,
        version: entry.entry_version,
        admissionReportSha256: entry.evidence.report_sha256,
        source: structuredClone(entry.source),
        locator: structuredClone(entry.locator),
        evidence: structuredClone(entry.evidence),
        artifactsIncluded: false,
      },
    })
  }
  next.runtimeControls = {
    inventoryPath,
    relationsPath,
    inventoryDigest: graph.inventoryDigest,
    relationsDigest: graph.relationsDigest,
    snapshotId: graph.snapshotId,
    entryIds: addedEntries.map(entry => entry.id),
    nativeDigest: snapshotDigest(registry),
  }
  return parseCapabilityRegistry(next)
}

/** Strip read-only runtime_controls nodes and verify the underlying registry digest is unchanged. */
export function withoutRuntimeControls(registry: CapabilityRegistry): CapabilityRegistry {
  if (!registry.runtimeControls) return registry
  const {runtimeControls, ...body} = registry
  const ids = new Set(runtimeControls.entryIds)
  const original = {
    ...body,
    implementations: body.implementations.filter(row => !ids.has(row.id)),
    capabilities: body.capabilities.filter(cap => !ids.has(cap.implementationId)),
  }
  assert(snapshotDigest(original) === runtimeControls.nativeDigest, 'runtime_controls base registry changed')
  return original
}
