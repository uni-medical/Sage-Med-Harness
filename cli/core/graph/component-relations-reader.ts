import {createHash} from 'node:crypto'
import {lstat, readFile} from 'node:fs/promises'
import {gunzipSync} from 'node:zlib'
import {basename, dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {statDataFile} from '../shared/data-file.js'
import type {CapabilityRecord, CapabilityRegistry} from './capability-registry.js'
import {parseComponentRelationSnapshot, type ComponentRelationRecord, type ComponentRelationResource} from './component-relations.js'
import {freezeDigestSnapshot, snapshotDigest} from '../shared/snapshot-digest.js'
import {nativeRegistry} from '../catalog/user-inventory.js'
import {openPaperPluginGraph, type PaperPluginRelation} from './paper-plugin-graph/publication.js'
import {openGeneratedComponentsGraph, type GeneratedComponentEvidence, type GeneratedComponentRelation} from './generated-components-graph.js'
import {openRuntimeControlsGraph} from './runtime-controls-graph.js'
import {assertIntakePath} from '../shared/fs-lock.js'
import {openPaperModelGraph} from './paper-plugin-graph/model-publication.js'
import {repoPath} from '../shared/paths.js'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const isDigest = (raw: unknown): raw is string => typeof raw === 'string' && /^[a-f0-9]{64}$/.test(raw)
const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw)
const exact = (raw: Record<string, unknown>, names: string[]) => {
  if (Object.keys(raw).some(name => !names.includes(name)) || names.some(name => !Object.hasOwn(raw, name))) throw Error('invalid component relation publication fields')
}
const ids = (raw: unknown): string[] => {
  if (!Array.isArray(raw) || raw.some(id => typeof id !== 'string' || !id || id.length > 500) || new Set(raw).size !== raw.length) throw Error('invalid component relation publication IDs')
  return raw as string[]
}
const sameIds = (left: string[], right: string[]) => {
  const sortedLeft = [...left].sort(), sortedRight = [...right].sort()
  return sortedLeft.length === sortedRight.length && sortedLeft.every((id, index) => id === sortedRight[index])
}
const auditChecks = ['artifactParsed', 'sourceProofsReplayed', 'modelArchivesReplayed', 'selectedClaimsVerified', 'legacyVisibilityPreserved']

/** Stable local files only. A receipt is local provenance, not a cryptographic trust authority. */
async function file(path: string, optional = false): Promise<{sha256: string; bytes: Buffer} | null> {
  let stat
  try {stat = await statDataFile(path)} catch (error) {if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error}
  const {path: targetPath, info: before, compressed} = stat
  if (!before.isFile() || before.isSymbolicLink()) throw Error('component relation publication must use regular files without symlinks')
  await assertIntakePath(targetPath, 'component relation publication must use regular files without symlinks')
  if (before.size > 128 * 1024 * 1024) throw Error('component relation publication exceeds file size bound')
  const raw = await readFile(targetPath), after = await lstat(targetPath)
  if (!after.isFile() || after.isSymbolicLink() || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || raw.length !== before.size) throw Error('component relation publication changed during read')
  const bytes = compressed ? gunzipSync(raw) : raw
  return {sha256: sha256(bytes), bytes}
}

export const defaultComponentRelationsPath = () => repoPath('graphComponentRelations')

export interface ComponentRelationView extends Omit<ComponentRelationRecord, 'origin'> {
  origin: ComponentRelationRecord['origin'] | PaperPluginRelation['origin'] | GeneratedComponentRelation['origin']
  evidenceStatus: 'legacy-source-declaration' | 'source-supported-candidate' | 'paper-source-declaration' | 'generated-source-declaration'
  evidenceNamespace: 'legacy-relations' | 'legacy-dependencies' | 'component-pair-comparison' | 'paper-plugin-inventory' | 'generated-components'
  paperEvidence?: PaperPluginRelation['paperEvidence']
  generatedEvidence?: GeneratedComponentEvidence
  executable: false
  targetResource?: ComponentRelationResource
  targetCapability?: CapabilityRecord
}
export interface ComponentRelationReader {
  available: boolean
  snapshotId: string
  relations(entryId: string): ComponentRelationView[]
  checkSnapshot(): Promise<void>
}

/** Read only an activated, independently audited whole artifact; held rows never become graph edges. */
export async function openComponentRelationReader(registry: CapabilityRegistry, path: string | false = defaultComponentRelationsPath()): Promise<ComponentRelationReader> {
  if (path === false) return {available: false, snapshotId: snapshotDigest({componentRelations: 'disabled'}), relations: () => [], checkSnapshot: async () => {}}
  const artifactPath = resolve(path), stem = basename(artifactPath).replace(/\.json$/, '')
  const activationPath = resolve(dirname(artifactPath), stem + '.activation.json'), auditPath = resolve(dirname(artifactPath), stem + '.audit.json')
  const artifact = await file(artifactPath, true)
  if (!artifact) return {available: false, snapshotId: snapshotDigest({componentRelations: null}), relations: () => [], checkSnapshot: async () => {if (await file(artifactPath, true)) throw Error('component relation publication changed during query')}}
  const activation = await file(activationPath), auditFile = await file(auditPath)
  if (!activation || !auditFile) throw Error('component relation activation and audit required')
  const rawActivation: unknown = JSON.parse(activation.bytes.toString('utf8')), rawAudit: unknown = JSON.parse(auditFile.bytes.toString('utf8'))
  if (!object(rawActivation) || !object(rawAudit)) throw Error('invalid component relation activation/audit')
  exact(rawActivation, ['schemaVersion', 'artifact', 'artifactSha256', 'registryDigest', 'sourceFingerprint', 'selectedRelationIds', 'audit', 'runtimeVerified', 'executable'])
  if (rawActivation.schemaVersion !== 1 || rawActivation.artifact !== 'dsh-med-component-relations-activation' || rawActivation.runtimeVerified !== false || rawActivation.executable !== false || !object(rawActivation.audit)) throw Error('invalid component relation activation')
  exact(rawActivation.audit, ['path', 'sha256'])
  if (rawActivation.audit.path !== basename(auditPath) || rawActivation.audit.sha256 !== auditFile.sha256) throw Error('component relation audit path/digest mismatch')
  const checks = rawAudit.checks
  if (rawAudit.schemaVersion !== 1 || rawAudit.artifact !== 'dsh-med-component-relations-audit' || rawAudit.status !== 'passed' || rawAudit.runtimeVerified !== false || !object(checks) || auditChecks.some(name => checks[name] !== true)) throw Error('component relation audit did not pass')
  const native = nativeRegistry(registry), currentRegistryDigest = snapshotDigest(native)
  const snapshot = parseComponentRelationSnapshot(JSON.parse(artifact.bytes.toString('utf8')), native)
  if (snapshot.registryDigest !== currentRegistryDigest) throw Error('component relation publication registry snapshot changed')
  for (const proof of [rawActivation, rawAudit]) {
    if (!isDigest(proof.artifactSha256) || proof.artifactSha256 !== artifact.sha256 || proof.registryDigest !== currentRegistryDigest || proof.sourceFingerprint !== snapshot.sourceFingerprint) throw Error('component relation activation/audit snapshot mismatch')
  }
  const relationIds = snapshot.relations.map(relation => relation.id)
  if (!sameIds(ids(rawActivation.selectedRelationIds), relationIds) || !sameIds(ids(rawAudit.relationIds), relationIds)) throw Error('component relation publication IDs disagree with audited artifact')
  const heldSources = new Set(snapshot.held.map(row => JSON.stringify([row.entryId, row.sourceRelationId])))
  if (snapshot.relations.some(row => heldSources.has(JSON.stringify([row.from, row.sourceRelationId])))) throw Error('held component relation cannot be published')
  const resources = new Map((snapshot.resources ?? []).map(resource => [resource.id, resource]))
  const values: ComponentRelationView[] = snapshot.relations.map(relation => ({...relation,
    evidenceStatus: relation.origin === 'legacy-registry' ? 'legacy-source-declaration' as const : 'source-supported-candidate' as const,
    evidenceNamespace: relation.origin === 'legacy-registry' ? 'legacy-relations' as const : relation.origin === 'legacy-dependency' ? 'legacy-dependencies' as const : 'component-pair-comparison' as const,
    executable: false as const,
    ...(resources.has(relation.to) ? {targetResource: resources.get(relation.to)!} : {}),
  }))
  const papers = artifactPath === defaultComponentRelationsPath() && registry.userInventory
    ? await openPaperPluginGraph(registry) : undefined
  const modeled = artifactPath === defaultComponentRelationsPath() && (registry.userInventory || registry.runtimeControls)
    ? await openPaperModelGraph(native, registry, artifact.sha256) : undefined
  const runtimeControls = artifactPath === defaultComponentRelationsPath() && registry.runtimeControls
    ? await openRuntimeControlsGraph() : undefined
  const generated = artifactPath === defaultComponentRelationsPath() ? await openGeneratedComponentsGraph(native) : undefined
  const publishedIds = new Set(relationIds)
  for (const edge of modeled?.relations ?? []) {
    if (edge.from === edge.to || publishedIds.has(edge.id)) throw Error('paper model graph relation identity collision')
    publishedIds.add(edge.id)
    values.push({...edge, evidenceNamespace: edge.origin === 'model-comparison' ? 'component-pair-comparison' : edge.origin === 'legacy-dependency' ? 'legacy-dependencies' : 'legacy-relations',
      evidenceStatus: edge.origin === 'legacy-registry' ? 'legacy-source-declaration' : 'source-supported-candidate', executable: false})
  }
  for (const edge of papers?.relations ?? []) {
    if (edge.type === 'provides' && modeled?.active.has(edge.from)) continue
    if (edge.from === edge.to || publishedIds.has(edge.id)) throw Error('paper plugin relation identity collision')
    publishedIds.add(edge.id)
    values.push({...edge, evidenceNamespace: 'paper-plugin-inventory',
      evidenceStatus: edge.type === 'provides' ? 'paper-source-declaration' : 'source-supported-candidate', executable: false})
  }
  for (const edge of runtimeControls?.relations ?? []) {
    if (edge.type === 'provides' && modeled?.active.has(edge.from)) continue
    if (edge.from === edge.to || publishedIds.has(edge.id)) continue
    publishedIds.add(edge.id)
    const targetCapability = edge.type === 'provides' ? runtimeControls!.capabilities.get(edge.to) : undefined
    values.push({...edge, evidenceNamespace: 'paper-plugin-inventory',
      evidenceStatus: edge.type === 'provides' ? 'paper-source-declaration' : 'source-supported-candidate', executable: false,
      ...(targetCapability ? {targetCapability} : {})})
  }
  for (const edge of generated?.relations ?? []) {
    if (edge.from === edge.to || publishedIds.has(edge.id)) throw Error('generated components relation identity collision')
    publishedIds.add(edge.id)
    const targetCapability = edge.type === 'provides' ? generated!.capabilities.get(edge.to) : undefined
    values.push({...edge, evidenceNamespace: 'generated-components',
      evidenceStatus: 'generated-source-declaration', executable: false,
      ...(targetCapability ? {targetCapability} : {})})
  }
  freezeDigestSnapshot(values)
  const byEndpoint = new Map<string, ComponentRelationView[]>()
  for (const edge of values) {
    for (const endpoint of edge.from === edge.to ? [edge.from] : [edge.from, edge.to]) {
      const edges = byEndpoint.get(endpoint)
      if (edges) edges.push(edge)
      else byEndpoint.set(endpoint, [edge])
    }
  }
  const expected = [artifact.sha256, activation.sha256, auditFile.sha256]
  return {
    available: true,
    snapshotId: snapshotDigest({componentRelations: expected, ...(papers?.sha ? {paperPluginGraph: papers.sha} : {}), ...(modeled?.sha ? {paperModelGraph: modeled.sha} : {}), ...(runtimeControls?.sha ? {runtimeControlsGraph: runtimeControls.sha} : {}), ...(generated?.sha ? {generatedComponentsGraph: generated.sha} : {})}),
    relations: entryId => (byEndpoint.get(entryId) ?? []).map(relation => structuredClone(relation)),
    async checkSnapshot() {
      const now = await Promise.all([artifactPath, activationPath, auditPath].map(path => file(path)))
      if (now.some((value, index) => value?.sha256 !== expected[index])) throw Error('component relation publication changed during query')
      await papers?.checkSnapshot()
      await modeled?.checkSnapshot()
      await runtimeControls?.checkSnapshot()
      await generated?.checkSnapshot()
    },
  }
}
