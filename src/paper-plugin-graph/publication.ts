// LOCKED: false
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import type {CapabilityImplementation, CapabilityRecord, CapabilityRegistry} from '../relations/capability-registry.js'
import {parseEntryHarness, type EntryHarness, type MechanismName} from '../authoring/entry-harness.js'
import {intakeHash, readIntakeFile} from '../entry/entry-intake-state.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'

const digestPattern = /^[a-f0-9]{64}$/
const paperIdPattern = /^dsh-plugin:user\/added\/[a-f0-9]{24}$/
const byId = (a: {id: string}, b: {id: string}): number => a.id.localeCompare(b.id)
const pathFromModule = resolve(import.meta.dirname, '../../data/capabilities/paper-plugin-relations.json')
export const defaultPaperPluginGraphPath = (): string => pathFromModule

interface PaperPluginNode {
  id: string
  name: string
  version: string
  stableId: string
  harness: EntryHarness & {role: MechanismName}
  admissionReportSha256: string
}

interface NativeTarget {
  id: string
  name: string
  revision: string
}

export interface PaperPluginRelation {
  id: string
  type: 'provides' | 'alternative_to'
  from: string
  to: string
  condition: string | null
  origin: 'paper-plugin-declaration'
  sourceRelationId: string
  evidenceDigest: string
  paperEvidence: {
    entryId: string
    entryVersion: string
    admissionReportSha256: string
    kind: 'inventory-capability' | 'declared-native-replacement'
    nativeRevision?: string
  }
  runtimeVerified: false
}

export interface PaperPluginGraphBase {
  graphSha256: string
  registryDigest: string
  components: number
  capabilities: number
  resources: number
  edges: number
}

interface PaperPluginGraphSources {
  base: PaperPluginGraphBase
  entries: PaperPluginNode[]
  nativeTargets: NativeTarget[]
  capabilities: CapabilityRecord[]
}

/** Replay the deterministic part of the graph from version-bound, already admitted source records. */
function deriveGraph(sources: PaperPluginGraphSources) {
  const {entries, capabilities, nativeTargets, base} = sources
  const entryById = new Map(entries.map(row => [row.id, row]))
  const nativeByName = new Map(nativeTargets.map(row => [row.name, row]))
  const toNative = new Set<string>()
  assert(entryById.size === entries.length && nativeByName.size === nativeTargets.length, 'duplicate paper graph identity')
  assert(new Set(nativeTargets.map(row => row.id)).size === nativeTargets.length, 'duplicate paper graph native target')
  const relations: PaperPluginRelation[] = []
  const roleCounts: Partial<Record<MechanismName, number>> = {}
  function edge(node: PaperPluginNode, from: string, to: string, kind: PaperPluginRelation['paperEvidence']['kind'], condition: string | null, evidence: string, nativeRevision?: string) {
    const paperEvidence = {entryId: node.id, entryVersion: node.version, admissionReportSha256: node.admissionReportSha256, kind, ...(nativeRevision ? {nativeRevision} : {})}
    const type = kind === 'inventory-capability' ? 'provides' : 'alternative_to'
    const identity = [from, to, type, node.version, nativeRevision ?? null]
    relations.push({
      id: 'component:' + snapshotDigest(['paper-plugin', ...identity]).slice(0, 40),
      type, from, to, condition, origin: 'paper-plugin-declaration', sourceRelationId: 'paper:' + snapshotDigest(identity).slice(0, 40),
      evidenceDigest: snapshotDigest([paperEvidence, evidence]), paperEvidence, runtimeVerified: false,
    })
  }
  for (const node of entries) {
    const harness = parseEntryHarness(node.harness)
    assert(paperIdPattern.test(node.id) && digestPattern.test(node.version) && digestPattern.test(node.admissionReportSha256) && typeof node.stableId === 'string' && typeof node.name === 'string' && harness.role !== 'environment', 'invalid paper graph entry')
    roleCounts[harness.role] = (roleCounts[harness.role] ?? 0) + 1
    for (const name of harness.replaces ?? []) {
      const native = nativeByName.get(name)
      assert(native && native.id === 'dsh-plugin:deepseek-ai/deepseek-harness/' + name.split('/').at(-1) && /^[a-f0-9]{40}$/.test(native.revision), 'unbound native mechanism replacement')
      toNative.add(native.id)
      edge(node, native.id, node.id, 'declared-native-replacement',
        `仅当 DSH Profile 使用固定版本的 ${name}，且允许在 ${harness.role} 机制中替换该实例时适用。`,
        snapshotDigest(harness), native.revision)
    }
  }
  assert(toNative.size === nativeTargets.length, 'unused native mechanism target')
  const described = new Set<string>()
  assert(new Set(capabilities.map(row => row.id)).size === capabilities.length, 'duplicate paper graph capability')
  for (const cap of capabilities) {
    const node = entryById.get(cap.implementationId)
    const {id, implementationId: _owner, contractDigest, ...claim} = cap
    assert(node && /^cap:[a-f0-9]{40}$/.test(id) &&
      [claim.domain, claim.subdomain, claim.task].every(value => typeof value === 'string' && value.length > 0) &&
      Array.isArray(claim.inputs) && Array.isArray(claim.outputs) && Array.isArray(claim.database) &&
      snapshotDigest(claim) === contractDigest, 'invalid paper capability binding')
    described.add(node.id)
    edge(node, node.id, id, 'inventory-capability', null, contractDigest)
  }
  assert(described.size === entries.length, 'paper graph entry lacks a capability')
  const replacements = relations.length - capabilities.length
  const components = base.components + entries.length + nativeTargets.length
  const capabilityCount = base.capabilities + capabilities.length
  return {
    relations: relations.sort(byId),
    counts: {
      paperPlugins: entries.length, nativeTargets: nativeTargets.length, byRole: roleCounts,
      newProvides: capabilities.length, newAlternatives: replacements,
      components, capabilities: capabilityCount, resources: base.resources,
      nodes: components + capabilityCount + base.resources, edges: base.edges + relations.length,
    },
  }
}

function publication(sources: PaperPluginGraphSources) {
  return {_locked: false, schemaVersion: 1, kind: 'dsh-med-paper-plugin-relations', ...sources, ...deriveGraph(sources)}
}

export type PaperPluginGraph = ReturnType<typeof publication> & {digest: string}
export interface PaperPluginSelection {id: string; version: string}

export function parsePaperPluginSelection(raw: unknown): PaperPluginSelection[] {
  assert(raw && typeof raw === 'object' && 'entries' in raw && Array.isArray(raw.entries) && raw.entries.length > 0 && raw.entries.length <= 10000, 'paper graph needs a selection of current plugins')
  const selected = raw.entries.map((row: unknown) => {
    assert(row && typeof row === 'object' && 'id' in row && typeof row.id === 'string' && paperIdPattern.test(row.id) && 'entry_version' in row && typeof row.entry_version === 'string' && digestPattern.test(row.entry_version), 'invalid paper graph selection entry')
    return {id: row.id, version: row.entry_version}
  })
  assert(new Set(selected.map(row => row.id)).size === selected.length, 'duplicate entry in paper graph selection')
  return selected
}

/** Reuse the normal capability projection and the verified Formal receipt instead of creating a second inventory. */
export function buildPaperPluginGraph(registry: CapabilityRegistry, selected: PaperPluginSelection[], base: PaperPluginGraphBase): PaperPluginGraph {
  const byEntry = new Map(registry.implementations.map(row => [row.id, row]))
  const runtimeIds = new Set(registry.runtimeEntries?.entryIds)
  const runtime = new Map(registry.implementations.filter(row => runtimeIds.has(row.id)).map(row => [row.name, row]))
  const native = new Map<string, NativeTarget>()
  const entries = selected.map(({id, version}): PaperPluginNode => {
    const item = byEntry.get(id)
    const admission = item?.userEntry?.paperAdmission
    assert(item?.harness && item.harness.role !== 'environment' && item.userEntry?.version === version && item.source.revision === version && admission, 'paper graph requires a current Formal mechanism version: ' + id)
    for (const name of item.harness.replaces ?? []) {
      const target = runtime.get(name)
      assert(target, 'paper graph replacement is missing its pinned native target: ' + name)
      native.set(target.id, {id: target.id, name, revision: target.source.revision})
    }
    return {id, version, stableId: item.userEntry.stableId, name: item.name,
      harness: {...item.harness, role: item.harness.role}, admissionReportSha256: admission}
  }).sort(byId)
  const ids = new Set(entries.map(row => row.id))
  const body = publication({base, entries, nativeTargets: [...native.values()].sort(byId),
    capabilities: registry.capabilities.filter(row => ids.has(row.implementationId)).sort(byId)})
  return {...body, digest: snapshotDigest(body)}
}

/** Validate the snapshot and replay all of its edges. Paths carried in evidence are never executed. */
export function parsePaperPluginGraph(raw: unknown): PaperPluginGraph {
  assert(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid paper plugin graph publication')
  const graph = raw as PaperPluginGraph
  const {base, entries, nativeTargets, capabilities} = graph
  assert(graph.kind === 'dsh-med-paper-plugin-relations' && graph.schemaVersion === 1 && digestPattern.test(graph.digest) && base && digestPattern.test(base.graphSha256) && digestPattern.test(base.registryDigest) && [base.components, base.capabilities, base.resources, base.edges].every(n => Number.isSafeInteger(n) && n >= 0), 'invalid paper plugin graph header')
  assert(Array.isArray(entries) && entries.length > 0 && entries.length <= 10000 && Array.isArray(nativeTargets) && Array.isArray(capabilities), 'invalid paper plugin graph endpoints')
  const {digest, ...body} = graph
  const expected = publication({base, entries, nativeTargets, capabilities})
  assert(digest === snapshotDigest(body) && digest === snapshotDigest(expected), 'paper plugin graph publication did not replay')
  return graph
}

/** Compare the published endpoints to the normal registry. Retired or changed entries cease to contribute edges. */
export function activePaperPluginRelations(graph: PaperPluginGraph, registry: CapabilityRegistry): PaperPluginRelation[] {
  const entries = new Map(registry.implementations.map(e => [e.id, e]))
  const capabilities = new Map(registry.capabilities.map(c => [c.id, c]))
  const published = new Map<string, CapabilityRecord[]>()
  for (const cap of graph.capabilities) {
    const list = published.get(cap.implementationId) ?? []
    list.push(cap)
    published.set(cap.implementationId, list)
  }
  const excluded = new Set(registry.searchExcludedEntryIds)
  const active = new Set(graph.entries.filter(node => {
    const entry: CapabilityImplementation | undefined = entries.get(node.id)
    const claims = published.get(node.id) ?? []
    return !excluded.has(node.id) && entry?.userEntry?.paperAdmission === node.admissionReportSha256 && entry.userEntry.version === node.version &&
      entry.source.revision === node.version && entry.userEntry.stableId === node.stableId && snapshotDigest(entry.harness) === snapshotDigest(node.harness) &&
      entry.capabilities.length === claims.length && claims.every(c => capabilities.get(c.id)?.contractDigest === c.contractDigest)
  }).map(node => node.id))
  const runtimeIds = new Set(registry.runtimeEntries?.entryIds)
  const native = new Set(graph.nativeTargets.filter(node => !excluded.has(node.id) && runtimeIds.has(node.id) &&
    entries.get(node.id)?.source.revision === node.revision && entries.get(node.id)?.name === node.name).map(node => node.id))
  return graph.relations.filter(edge => active.has(edge.paperEvidence.entryId) && (edge.type === 'provides' || native.has(edge.from)))
}

export async function openPaperPluginGraph(registry: CapabilityRegistry, path = defaultPaperPluginGraphPath()) {
  const bytes = await readIntakeFile(path, true, 24 * 1024 * 1024)
  const sha = bytes && intakeHash(bytes)
  return {
    sha,
    relations: bytes ? activePaperPluginRelations(parsePaperPluginGraph(JSON.parse(bytes.toString('utf8'))), registry) : [],
    async checkSnapshot() {
      const current = await readIntakeFile(path, true, 24 * 1024 * 1024)
      if ((current && intakeHash(current)) !== sha) throw Error('paper plugin graph publication changed during query')
    },
  }
}
