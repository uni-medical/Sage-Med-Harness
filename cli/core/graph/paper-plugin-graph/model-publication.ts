// LOCKED: false
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {parseCapabilityRegistry, type CapabilityRegistry} from '../capability-registry.js'
import {parseComponentRelationSnapshot, type ComponentRelationSnapshot} from '../component-relations.js'
import {intakeHash, readIntakeFile} from '../../shared/fs-lock.js'
import {snapshotDigest} from '../../shared/snapshot-digest.js'
import type {PaperAnalysisSources} from './model-sources.js'
import {repoPath} from '../../shared/paths.js'

export const paperModelGraphPath = repoPath('graphPaperPluginModelRelations')
const digestPattern = /^[a-f0-9]{64}$/
type RegistryDelta = Pick<CapabilityRegistry, 'productIndexSha256' | 'semanticsSha256' | 'implementations' | 'capabilities' | 'relations'>

interface PaperModelGraph {
  _locked: false
  schemaVersion: 1
  kind: 'dsh-med-paper-plugin-model-relations'
  baselineGraphSha256: string
  baselineRegistryDigest: string
  analysisSha256: string
  source: PaperAnalysisSources['source']
  entries: PaperAnalysisSources['bindings']
  delta: RegistryDelta
  graph: ComponentRelationSnapshot
  digest: string
}

/** 数据：已重放的分析。算法：保留可与基础注册表合并的最小关系与证据集合。 */
export function buildPaperModelPublication(base: CapabilityRegistry, full: CapabilityRegistry, graph: ComponentRelationSnapshot,
  sources: PaperAnalysisSources, baselineGraphSha256: string, analysisSha256: string): PaperModelGraph {
  const delta: RegistryDelta = {productIndexSha256: full.productIndexSha256, semanticsSha256: full.semanticsSha256,
    implementations: full.implementations.slice(base.implementations.length), capabilities: full.capabilities.slice(base.capabilities.length),
    relations: full.relations.slice(base.relations.length)}
  const body = {_locked: false, schemaVersion: 1, kind: 'dsh-med-paper-plugin-model-relations', baselineGraphSha256,
    baselineRegistryDigest: snapshotDigest(base), analysisSha256, source: sources.source, entries: sources.bindings, delta, graph} as const
  return parsePaperModelPublication({...body, digest: snapshotDigest(body)}, base, baselineGraphSha256)
}

/** 数据：基础注册表与增量。算法：重建分析端点并复用基础图谱的结构与引文校验器。 */
function parsePaperModelPublication(raw: unknown, base: CapabilityRegistry, baselineGraphSha256: string): PaperModelGraph {
  const publication = raw as PaperModelGraph
  assert(publication?.kind === 'dsh-med-paper-plugin-model-relations' && publication.schemaVersion === 1 &&
    publication.baselineGraphSha256 === baselineGraphSha256 && publication.baselineRegistryDigest === snapshotDigest(base) &&
    digestPattern.test(publication.analysisSha256), 'paper model graph is stale or has an invalid header')
  const {digest, ...body} = publication
  assert(snapshotDigest(body) === digest && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(body.source.repository) &&
    /^[a-f0-9]{40}$/.test(body.source.revision) && Array.isArray(body.entries) && body.entries.length > 0, 'invalid paper model graph evidence')
  const ids = new Set(body.entries.map(row => {
    assert(/^dsh-plugin:user\/added\/[a-f0-9]{24}$/.test(row.entryId) &&
      [row.entryVersion, row.admissionReportSha256, row.codeSha256, row.manifestSha256].every(value => digestPattern.test(value)), 'invalid paper model graph version binding')
    return row.entryId
  }))
  const {delta} = body
  assert(ids.size === body.entries.length && ids.size === delta.implementations.length && delta.implementations.every(row =>
    ids.has(row.id) && row.type === 'dsh-plugin' && !row.callable && row.harness && row.harness.role !== 'environment' && snapshotDigest(row.source) === snapshotDigest(body.source)), 'invalid paper model graph endpoints')
  const registry = parseCapabilityRegistry({...base, ...delta, implementations: [...base.implementations, ...delta.implementations],
    capabilities: [...base.capabilities, ...delta.capabilities], relations: [...base.relations, ...delta.relations]})
  const graph = parseComponentRelationSnapshot(body.graph, registry)
  const registryDigest = snapshotDigest(registry)
  assert(graph.registryDigest === registryDigest && graph.sourceRegistryDigest === registryDigest &&
    graph.relations.every(edge => ids.has(edge.from) || ids.has(edge.to)), 'paper model graph contains stale or unrelated relations')
  return publication
}

/** 数据：已审计增量与当前 Formal 视图。算法：只返回仍绑定当前版本和准入证据的关系。 */
export async function openPaperModelGraph(base: CapabilityRegistry, current: CapabilityRegistry, baselineGraphSha256: string, path = paperModelGraphPath) {
  const bytes = await readIntakeFile(path, true, 48 * 1024 * 1024)
  const sha = bytes && intakeHash(bytes)
  const saved = bytes ? JSON.parse(bytes.toString('utf8')) : undefined
  if (bytes) assert(saved?.kind === 'dsh-med-paper-plugin-model-relations' && digestPattern.test(saved.baselineGraphSha256), 'invalid paper model graph header')
  const graph = saved?.baselineGraphSha256 === baselineGraphSha256 ? parsePaperModelPublication(saved, base, baselineGraphSha256) : undefined
  const excluded = new Set(current.searchExcludedEntryIds)
  const byEntry = new Map(current.implementations.map(row => [row.id, row]))
  const active = new Set(graph?.entries.filter(binding => {
    const row = byEntry.get(binding.entryId)
    const userMatch = row?.userEntry?.version === binding.entryVersion && row.userEntry.paperAdmission === binding.admissionReportSha256
    const rcMatch = row?.runtimeControlEntry?.version === binding.entryVersion && row.runtimeControlEntry.admissionReportSha256 === binding.admissionReportSha256
    return !excluded.has(binding.entryId) && (userMatch || rcMatch)
  }).map(row => row.entryId))
  const known = new Set(graph?.entries.map(row => row.entryId))
  const caps = new Map(graph?.delta.capabilities.map(row => [row.id, row]))
  const resources = new Map(graph?.graph.resources?.map(row => [row.id, row]))
  const allows = (id: string) => !excluded.has(id) && (!known.has(id) || active.has(id))
  return {sha, active, relations: (graph?.graph.relations ?? []).filter(row => allows(row.from) && allows(row.to)).map(row => ({
    ...row, ...(caps.has(row.to) ? {targetCapability: caps.get(row.to)!} : {}), ...(resources.has(row.to) ? {targetResource: resources.get(row.to)!} : {}),
  })), async checkSnapshot() {
    const value = await readIntakeFile(path, true, 48 * 1024 * 1024)
    if ((value && intakeHash(value)) !== sha) throw Error('paper model graph publication changed during query')
  }}
}
