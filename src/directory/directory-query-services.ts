// LOCKED: false
import {nativeSourcePath} from '../catalog/dsh-native-entries.js'
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import {createHash} from 'node:crypto'
import {defaultEntryEditPolicyPath, legacyEntryEditPolicyPath} from '../entry/entry-edit-policy.js'
import {createReadStream} from 'node:fs'
import {stat} from 'node:fs/promises'
import {readDataBytes, statDataFile} from '../shared/data-file.js'
import {defaultCapabilityRegistryPath, type CapabilityRegistry} from '../relations/capability-registry.js'
import {buildCapabilityRetrievalIndex, retrieveCapabilities, type RetrievalEdge} from '../search/capability-retrieval.js'
import {defaultDependencyBundlePath} from '../dependencies/dependency-inference.js'
import {defaultRelationEvidencePath} from '../relations/relation-evidence.js'
import {loadDiscoveryArchive} from './directory-discovery-archive.js'
import {directoryDiscovery, discoveryLimits} from './directory-discovery.js'
import {composeDependencyContext} from '../dependencies/dependency-composition.js'
import {DirectoryMaterials, loadDirectoryUnitMaterials} from './directory-materials.js'
import {defaultCompositionCandidatePath, loadCompositionCandidates} from '../relations/composition-candidates.js'
import {findCompositionPaths} from '../relations/composition-paths.js'
import {planTaskComposition} from '../metaharness/task-composition-planner.js'
import {freezeDigestSnapshot, snapshotDigest} from '../shared/snapshot-digest.js'
import type {DirectoryQueryServices} from './directory-query-controller.js'
import {openDirectoryRecordIndex} from './directory-record-index.js'
import {searchComponents} from '../search/search.js'
import {nativeRegistry, userInventoryPath, loadUserInventory, userInventoryView} from '../inventory/user-inventory.js'
import {defaultComponentRelationsPath, openComponentRelationReader} from '../relations/component-relations-reader.js'
import {loadRetrievalQuality} from '../search/retrieval-quality.js'

async function fileDigest(path: string): Promise<string | null> {
  let resolved
  try {resolved = await statDataFile(path)} catch (e) {if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e}
  const bytes = await readDataBytes(path)
  const after = await stat(resolved.path)
  if (resolved.info.size !== after.size || resolved.info.mtimeMs !== after.mtimeMs || resolved.info.ino !== after.ino) throw Error('query archive changed while hashing')
  return createHash('sha256').update(bytes).digest('hex')
}

export async function createDirectoryQueryServices(options: {
  registry?: CapabilityRegistry; registryPath?: string; bundlePath?: string; evidencePath?: string; indexPath?: string | false
  compositionPath?: string; materialManifest?: string; materialRoot?: string
  componentRelationsPath?: string | false; qualityPath?: string; formalRoot?: string
} = {}): Promise<DirectoryQueryServices> {
  if (Boolean(options.materialManifest) !== Boolean(options.materialRoot)) throw Error('material manifest requires an explicit managed root')
  const inventoryOptions = options.formalRoot === undefined ? {} : {formalRoot: options.formalRoot}
  const registry = freezeDigestSnapshot(structuredClone(options.registry ?? await loadCapabilityRegistry(options.registryPath, undefined, inventoryOptions)))
  const quality = await loadRetrievalQuality(registry, options.qualityPath), index = buildCapabilityRetrievalIndex(registry, undefined, quality)
  const bundlePath = options.bundlePath ?? defaultDependencyBundlePath(), evidencePath = options.evidencePath ?? defaultRelationEvidencePath(), compositionPath = options.compositionPath ?? defaultCompositionCandidatePath()
  const paths = [bundlePath, evidencePath, compositionPath, ...(options.registry ? [] : [options.registryPath ?? defaultCapabilityRegistryPath()]), defaultEntryEditPolicyPath(), ...(registry.userInventory?.scope === 'formal' ? [] : [registry.userInventory?.path ?? userInventoryPath()])]
  const currentUser = async () => userInventoryView(await loadUserInventory((await import('node:path')).dirname(registry.userInventory?.path ?? userInventoryPath()), inventoryOptions), registry.userInventory?.scope)
  if (registry.runtimeEntries) paths.push(nativeSourcePath())
  if (!process.env.DSH_MED_ENTRY_POLICY) paths.push(legacyEntryEditPolicyPath())
  const before = await Promise.all(paths.map(fileDigest)), materials = new DirectoryMaterials(registry)
  const componentRelations = await openComponentRelationReader(registry, options.componentRelationsPath ?? (options.registry ? false : defaultComponentRelationsPath()))
  if (options.materialManifest) await loadDirectoryUnitMaterials(materials, options.materialManifest, options.materialRoot!)
  if (registry.userInventory) {
    const user = await currentUser()
    if (user.digest !== registry.userInventory.digest) throw Error('user inventory changed; open a new directory session')
    for (const row of user.entries) {
      materials.addUserMaterial(row.id, {source: registry.userInventory.path + '#' + row.id, content: JSON.stringify(row.raw, null, 2)}, registry.userInventory.path, user.digest)
      for (const material of row.materials) materials.addUserMaterial(row.id, material, registry.userInventory.path, user.digest)
    }
  }
  const reader = options.indexPath === false || ((options.bundlePath || options.evidencePath) && options.indexPath === undefined) ? undefined : await openDirectoryRecordIndex(snapshotDigest(nativeRegistry(registry)), bundlePath, evidencePath, options.indexPath)
  const contexts = new Map<string, ReturnType<typeof directoryDiscovery>['roots'][number] & {dependencyArchive?: ReturnType<typeof composeDependencyContext>}>(), edges = new Map<string, RetrievalEdge>()
  let composition: Awaited<ReturnType<typeof loadCompositionCandidates>>, compositionLoaded = false
  // 数据：Entry 与可选展开深度；算法：按深度缓存有界档案，合并读取额外保留候选图，原接口输出不变。
  const context = async (entryId: string, depth?: number) => {
    const key = depth === undefined ? entryId : JSON.stringify([entryId, depth])
    const limits = discoveryLimits({limit: 1, ...(depth === undefined ? {} : {maxDepth: depth})})
    const old = contexts.get(key)
    if (old) return old
    const read = await loadDiscoveryArchive(registry, [entryId], limits, {...(options.bundlePath ? {bundlePath} : {}), ...(options.evidencePath ? {evidencePath} : {}), ...(options.indexPath !== undefined ? {indexPath: options.indexPath} : {}), ...(reader ? {reader} : {})})
    const root = directoryDiscovery(registry, read.bundle, read.store, {query: entryId, mode: 'exact-reference', rootIds: [entryId], limits}).roots[0]!
    for (const edge of root.dependencyContext.edges) {
      const proof = root.evidenceIndex.find(e => e.id === edge.id)
      if (proof?.integrityStatus === 'passed' && edge.basis === 'explicit') edges.set(edge.id, {id: edge.id, from: edge.from, to: edge.to, relation: edge.relation, integrity: 'passed', necessity: edge.necessity, condition: edge.condition, citationIds: [proof.id]})
    }
    for (const node of root.dependencyContext.nodes) {
      const analysis = read.bundle?.analyses.find(a => a.context.entry.id === node.entry.id)
      const sourceRefs = new Set(analysis?.context.documents.map(d => d.source) ?? [])
      for (const relation of registry.relations) if (relation.from === node.entry.id && relation.type !== 'provides') sourceRefs.add(relation.evidence.source)
      for (const source of read.store?.sourceSnapshots ?? []) {
        if (!source.originalReferences.some(ref => sourceRefs.has(ref))) continue
        if (source.repository.toLowerCase() !== node.entry.source.repository.toLowerCase() || source.revision !== node.entry.source.revision) continue
        materials.addSnapshot(node.entry.id, source, evidencePath + '#' + source.id)
      }
    }
    const expanded = componentRelations.available ? {...root, componentRelations: componentRelations.relations(entryId)} : root
    const result = depth === undefined ? expanded : {...expanded, dependencyArchive: composeDependencyContext(registry, read.bundle, entryId, limits)}
    contexts.set(key, result)
    return result
  }
  return {
    async close() {await reader?.close()},
    archiveAvailability: {dependencies: before[0] !== null, evidence: before[1] !== null},
    snapshotId: snapshotDigest({protocol: 'dsh-med-query-services-v1', catalog: index.catalogDigest, quality: quality.diagnostics.bindingDigest, archives: before, indexBinding: reader ? snapshotDigest(reader.index) : null, unitMaterials: materials.fingerprint(), ...(componentRelations.available ? {componentRelations: componentRelations.snapshotId} : {})}),
    async checkSnapshot() {
      const current = await Promise.all(paths.map(fileDigest))
      if (snapshotDigest(current) !== snapshotDigest(before)) throw Error('directory archives changed during query; result invalidated')
      if (registry.userInventory && (await currentUser()).digest !== registry.userInventory.digest) throw Error('user inventory changed during query; result invalidated')
      if ((await loadRetrievalQuality(registry, options.qualityPath)).diagnostics.bindingDigest !== quality.diagnostics.bindingDigest) throw Error('retrieval quality metadata changed during query; result invalidated')
      for (const receipt of reader?.index.receipts ?? []) if (await fileDigest(receipt.path) !== receipt.sha256) throw Error('activation receipt changed during query')
      await componentRelations.checkSnapshot()
    },
    async search(query, limit, task) {
      const baseline = options.registry ? undefined : await searchComponents(query, {ranking: 'task-relevance', limit: Math.max(20, limit), remote: false, groupMcpProviders: false, configuredEnvRefs: []})
      return retrieveCapabilities(index, query, {limit, domains: task.domains, subdomains: task.subdomains, excludedEntryIds: task.excludedEntryIds, edges: [...edges.values()], ...(baseline ? {baseline: baseline.results} : {})})
    },
    async inspectRelations(entryId, depth) {
      const root = await context(entryId, depth)
      const supplemental = componentRelations.relations(entryId)
      const citationEntries = root.evidenceIndex.map(proof => ({id: proof.id, entryIds: [...new Set([
        ...root.dependencyContext.edges.filter(e => e.id === proof.id).flatMap(e => [e.from, e.to]),
        ...root.dependencyContext.requirements.filter(e => e.id === proof.id).map(e => e.from),
      ])]}))
      for (const relation of supplemental) citationEntries.push({id: relation.id, entryIds: [relation.from, relation.to].filter(id => registry.implementations.some(entry => entry.id === id))})
      return {entryIds: [...new Set([...root.dependencyContext.nodes.map(n => n.entry.id), ...supplemental.flatMap(row => [row.from, row.to]).filter(id => registry.implementations.some(entry => entry.id === id))])], citationIds: [...new Set([...root.evidenceIndex.map(e => e.id), ...supplemental.map(row => row.id)])], citationEntries, context: root}
    },
    async listMaterials(entryId, question) {await context(entryId); return materials.list(entryId, question)},
    async readMaterial(id, start, length) {return materials.read(id, start, length)},
    async compose(task, entryIds, outputTypes) {
      if (entryIds.length > 20 || new Set(entryIds).size !== entryIds.length) throw Error('composition selection must contain at most 20 unique Entries')
      if (outputTypes?.length && task.goals.some(g => g.output)) throw Error('planner cannot override explicit output goals')
      const availableTypes = new Set(registry.capabilities.filter(c => entryIds.includes(c.implementationId)).flatMap(c => c.outputs.map(o => o.type)))
      if (outputTypes?.some(type => !availableTypes.has(type))) throw Error('inferred output type is not provided by selected capabilities')
      const compositionTask = outputTypes?.length ? {...task, goals: outputTypes.map((type, n) => ({id: 'inferred-output-' + n, query: task.question, required: true, output: {semanticType: type}}))} : task
      const semantic = planTaskComposition(registry, compositionTask, entryIds)
      if (!compositionLoaded) {composition = await loadCompositionCandidates(registry, compositionPath); compositionLoaded = true}
      const archivedRoutes = [], unavailable = new Map<string, string[]>()
      let expansions = 0, pairsChecked = 0, truncated = false
      const maxTotalExpansions = 10000, totalPairs = entryIds.length * (entryIds.length - 1)
      pairs: for (const from of entryIds) for (const to of entryIds) {
        if (from === to) continue
        if (expansions >= maxTotalExpansions) {truncated = true; break pairs}
        const result = findCompositionPaths(from, to, composition, registry, {maxHops: 4, limit: 3, maxExpansions: Math.min(2000, maxTotalExpansions - expansions)})
        expansions += result.expansions; pairsChecked++; truncated ||= result.truncated
        for (const candidate of result.unavailableCandidates) unavailable.set(candidate.candidateId, candidate.reasons)
        if (result.routes.length) archivedRoutes.push(result)
      }
      return {semantic, goalInterpretation: outputTypes?.length ? 'planner-inferred-not-user-specified' : 'original-task-spec', archivedRoutes,
        archivedSearch: {entryIds, totalPairs, pairsChecked, expansions, maxTotalExpansions, maxHops: 4, maxRoutesPerPair: 3, maxExpansionsPerPair: 2000, truncated, stopReason: pairsChecked < totalPairs ? 'total-expansion-budget' : truncated ? 'per-pair-bound' : 'all-selected-pairs-checked', unavailableCandidates: [...unavailable].map(([candidateId, reasons]) => ({candidateId, reasons}))},
        candidateScope: 'current applicable archived bindings; semantic matches remain proposals', executable: false, runtimeVerified: false}
    },
  }
}
