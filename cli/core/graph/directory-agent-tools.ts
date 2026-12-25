// LOCKED: false
import {nativePluginEntries} from '../catalog/dsh-native-entries.js'
import {loadCliCapabilityRegistry as loadCapabilityRegistry} from '../catalog/cli-inventory.js'
import assert from 'node:assert/strict'
import {defaultCapabilityRegistryPath, type CapabilityRegistry} from './capability-registry.js'
import {buildCapabilityRetrievalIndex, retrieveCapabilities, type RetrievalEdge} from '../../commands/search/capability-retrieval.js'
import {semanticDirectoryNeighbors, type DirectorySemanticNeighborMode} from './directory-semantic-neighbors.js'
import {parseDirectoryTaskSpec, boundedText, exactKeys, record} from './directory-task-spec.js'
import {createDirectoryQueryServices} from './directory-query-services.js'
import type {DirectoryQueryServices} from './directory-query-controller.js'
import type {directoryDiscovery} from './directory-discovery.js'
import {loadInterfaceContractStore} from './interface-contracts.js'
import {freezeDigestSnapshot, snapshotDigest} from '../shared/snapshot-digest.js'
import {directoryActionPage, type DirectoryPageOptions} from './directory-action-page.js'
import {entryEditPolicyDigest, loadEntryEditPolicySync} from '../catalog/entry-edit-policy.js'
import type {composeDependencyContext} from './dependency-composition.js'
import {defaultUserInventoryRoot, loadUserInventory, userInventoryView} from '../catalog/user-inventory.js'
import {dirname, resolve} from 'node:path'
import {defaultComponentRelationsPath, openComponentRelationReader} from './component-relations-reader.js'
import {defaultGeneratedComponentsRelationsPath, loadGeneratedComponentsGraph, withGeneratedComponents} from './generated-components-graph.js'
import {defaultRuntimeControlsInventoryPath, defaultRuntimeControlsRelationsPath, loadRuntimeControlsGraph, withRuntimeControls} from './runtime-controls-graph.js'

export type DirectoryAgentAction = (
  | {kind: 'search'; query?: string}
  | {kind: 'inspect-entry'; entryId: string; section?: 'overview' | 'capabilities' | 'interfaces' | 'interface-sources' | 'materials'}
  | ({kind: 'neighbors'; mode: 'dependencies' | DirectorySemanticNeighborMode; depth?: number} & ({entryId: string; entryIds?: never} | {entryIds: string[]; entryId?: never}))
  | {kind: 'read-material'; entryId: string; materialId: string; start?: number; length?: number}
  | {kind: 'compose'; entryIds: string[]}
) & DirectoryPageOptions

const pageKeys = ['offset', 'itemOffset', 'limit', 'maxBytes', 'snapshotId']
export function parseDirectoryAgentAction(raw: unknown): DirectoryAgentAction {
  if (!record(raw)) throw Error('invalid directory action')
  const keys: Record<string, string[]> = {search: ['query'], 'inspect-entry': ['entryId', 'section'], neighbors: ['entryId', 'entryIds', 'mode', 'depth'], 'read-material': ['entryId', 'materialId', 'start', 'length'], compose: ['entryIds']}
  if (typeof raw.kind !== 'string' || !Object.hasOwn(keys, raw.kind)) throw Error('unknown read-only directory action')
  exactKeys(raw, ['kind', ...keys[raw.kind]!, ...pageKeys])
  for (const key of ['offset', 'itemOffset', 'limit', 'maxBytes', 'start', 'length']) if (raw[key] !== undefined && (!Number.isSafeInteger(raw[key]) || Number(raw[key]) < 0)) throw Error('invalid action numeric field: ' + key)
  if (raw.snapshotId !== undefined && (typeof raw.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(raw.snapshotId))) throw Error('invalid action snapshotId')
  if (['inspect-entry', 'read-material'].includes(raw.kind) && !boundedText(raw.entryId, 500)) throw Error('invalid Entry ID')
  if (raw.kind === 'neighbors') {
    if (Object.hasOwn(raw, 'entryId') === Object.hasOwn(raw, 'entryIds')) throw Error('neighbors requires either entryId or entryIds')
    if (Object.hasOwn(raw, 'entryId') ? !boundedText(raw.entryId, 500) : !Array.isArray(raw.entryIds) || !raw.entryIds.length || raw.entryIds.length > 20 || raw.entryIds.some(id => !boundedText(id, 500)) || new Set(raw.entryIds).size !== raw.entryIds.length) throw Error('neighbors requires one Entry ID or 1..20 unique Entry IDs')
  }
  if (raw.kind === 'search' && raw.query !== undefined && !boundedText(raw.query)) throw Error('invalid search query')
  if (raw.kind === 'inspect-entry' && raw.section !== undefined && (typeof raw.section !== 'string' || !['overview', 'capabilities', 'interfaces', 'interface-sources', 'materials'].includes(raw.section))) throw Error('unknown Entry section')
  if (raw.kind === 'neighbors' && (typeof raw.mode !== 'string' || !['dependencies', 'producers', 'consumers', 'alternatives', 'complements'].includes(raw.mode))) throw Error('unknown neighbor mode')
  if (raw.kind === 'neighbors' && raw.depth !== undefined && (raw.mode !== 'dependencies' || !Number.isSafeInteger(raw.depth) || Number(raw.depth) < 1 || Number(raw.depth) > 3)) throw Error('depth is supported only for dependencies and must be 1..3')
  if (raw.kind === 'read-material' && (!boundedText(raw.materialId, 500) || Number(raw.length ?? 4000) < 1 || Number(raw.length ?? 4000) > 16000)) throw Error('invalid material window')
  if (raw.kind === 'compose' && (!Array.isArray(raw.entryIds) || !raw.entryIds.length || raw.entryIds.length > 20 || raw.entryIds.some(id => !boundedText(id, 500)) || new Set(raw.entryIds).size !== raw.entryIds.length)) throw Error('compose requires 1..20 unique Entry IDs')
  // Validate budgets before any archive read. Empty rows suffice for field bounds, not offset range.
  const limit = Number(raw.limit ?? 10), maxBytes = Number(raw.maxBytes ?? 8192)
  if (limit < 1 || limit > 100 || maxBytes < 2048 || maxBytes > 32768) throw Error('invalid response budget')
  if ((Number(raw.offset ?? 0) || Number(raw.itemOffset ?? 0)) && raw.snapshotId === undefined) throw Error('continuation requires snapshotId')
  return structuredClone(raw) as unknown as DirectoryAgentAction
}

const boundary = 'Read-only discovery. Catalog IO matches are hypotheses; source-backed claims retain conditions and optionality. Discovery never grants installation, runtime exposure or execution authority.'
type Root = ReturnType<typeof directoryDiscovery>['roots'][number]
type DependencyRoot = Root & {dependencyArchive?: ReturnType<typeof composeDependencyContext>}
type Options = Parameters<typeof createDirectoryQueryServices>[0] & {
  interfacePath?: string
  serviceFactory?: (registry: CapabilityRegistry) => Promise<DirectoryQueryServices>
  view?: 'compact'
  includeGenerated?: boolean
  includeRuntimeControls?: boolean
}

function compactText(value: unknown, limit = 240) {
  if (typeof value !== 'string') return value
  const characters = Array.from(value)
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : value
}

function compactNeighbor(value: unknown) {
  if (!record(value)) return value
  const {evidence, componentRelation, retrievalHints, ...row} = value
  if (record(componentRelation)) {
    const {id, from, to, type, kind, condition, necessity, evidenceStatus, sourceRelationId, origin, reason, limitations} = componentRelation
    return {...row, componentRelation: {id, from, to, type, kind, condition: compactText(condition), necessity, evidenceStatus, sourceRelationId, origin,
      reason: compactText(reason), limitations: Array.isArray(limitations) ? limitations.slice(0, 2).map(item => compactText(item)) : undefined}}
  }
  if (row.kind === 'dependency-node' && record(row.entry)) {
    const {id, name, type, source} = row.entry
    row.entry = {id, name, type, source}
  }
  if ('condition' in row) row.condition = compactText(row.condition)
  return record(evidence) && typeof evidence.id === 'string' ? {...row, evidenceId: evidence.id} : row
}

type InterfaceContract = NonNullable<Awaited<ReturnType<typeof loadInterfaceContractStore>>>['interfaces'][number]
function compactInterface(contract: InterfaceContract) {
  const {inputs, outputs, outputEnvelope, ...summary} = contract
  return {...summary,
    inputs: inputs.map(({evidence, ...field}) => field),
    outputs: outputs.map(({evidence, fields, ...variant}) => ({...variant, fields: fields.map(({evidence, ...field}) => field)})),
    ...(outputEnvelope ? {outputEnvelope: {kind: outputEnvelope.kind, path: outputEnvelope.path}} : {})}
}

/** 数据：有界依赖档案、证据与搜索排除；算法：保留图结构，只有明确且证据通过的连续路径进入依赖与检索缓存。 */
function dependencyGraphRows(root: DependencyRoot, entryId: string, depth: number, entries: Map<string, CapabilityRegistry['implementations'][number]>, excluded: string[], card: (id: string) => unknown) {
  const archive = root.dependencyArchive
  assert(archive && archive.rootId === entryId && archive.limits.maxDepth === depth, 'invalid merged dependency observation')
  const visible = (id: string) => entries.has(id) && !entries.get(id)!.planned && !excluded.includes(id)
  const proofs = new Map(root.evidenceIndex.map(proof => [proof.id, proof])), holds = new Map(root.integrityHolds.map(hold => [hold.id, hold]))
  const visibleEdges = archive.edges.filter(edge => visible(edge.from) && visible(edge.to)), reached = new Set([entryId]), supported = new Set([entryId])
  for (let changed = true; changed;) {
    changed = false
    for (const edge of visibleEdges) {
      if (reached.has(edge.from) && !reached.has(edge.to)) {reached.add(edge.to); changed = true}
      if (supported.has(edge.from) && edge.basis === 'explicit' && proofs.get(edge.id)?.integrityStatus === 'passed' && !supported.has(edge.to)) {supported.add(edge.to); changed = true}
    }
  }
  const scopedEdges = visibleEdges.filter(edge => reached.has(edge.from)), requirements = archive.requirements.filter(row => reached.has(row.from))
  const nodes = archive.nodes.filter(node => reached.has(node.entry.id) && visible(node.entry.id)), rows: unknown[] = [], observedEdges: RetrievalEdge[] = []
  for (const edge of scopedEdges) {
    const proof = proofs.get(edge.id), established = supported.has(edge.from) && edge.basis === 'explicit' && proof?.integrityStatus === 'passed'
    if (established) observedEdges.push({id: edge.id, from: edge.from, to: edge.to, relation: edge.relation, integrity: 'passed', necessity: edge.necessity, condition: edge.condition, citationIds: [edge.id]})
    rows.push({kind: established ? 'tool-dependency' : 'dependency-candidate', ...edge, target: card(edge.to), evidence: proof ?? null, integrityStatus: proof?.integrityStatus ?? holds.get(edge.id)?.integrityStatus ?? 'not-verified', pathEstablished: established, runtimeBinding: 'not-assessed-in-profile'})
  }
  for (const requirement of requirements) {
    const proof = proofs.get(requirement.id), established = supported.has(requirement.from) && requirement.basis === 'explicit' && proof?.integrityStatus === 'passed'
    rows.push({kind: established ? 'resource-requirement' : 'resource-candidate', ...requirement, evidence: proof ?? null, integrityStatus: proof?.integrityStatus ?? holds.get(requirement.id)?.integrityStatus ?? 'not-verified', pathEstablished: established, targetEntryId: null})
  }
  const claimIds = new Set([...scopedEdges, ...requirements].map(row => row.id))
  rows.push(...root.integrityHolds.filter(hold => reached.has(hold.from) && claimIds.has(hold.id)).map(hold => ({kind: 'integrity-hold', ...hold})))
  rows.push(...archive.frontier.filter(row => reached.has(row.from) && (!row.targetId || !excluded.includes(row.targetId) && !entries.get(row.targetId)?.planned)).map(row => ({kind: 'unexpanded-frontier', ...row, basis: 'unverified-lead'})))
  const {nodes: _nodes, edges: _edges, requirements: _requirements, frontier: _frontier, cycles, ...summary} = archive
  const analysisCoverage = {analyzed: nodes.filter(node => node.analysisStatus === 'llm-proposed').length, notAnalyzed: nodes.filter(node => node.analysisStatus === 'not-analyzed').length}
  rows.push({...summary, kind: 'dependency-graph', archiveKind: archive.kind, analysisCoverage, nodeCount: nodes.length, edgeCount: scopedEdges.length, requirementCount: requirements.length})
  rows.push(...nodes.map(node => ({kind: 'dependency-node', ...node, entry: entries.get(node.entry.id)!, retrievalHints: node.retrievalHints.filter(hint => visible(hint.id)), pathEstablished: supported.has(node.entry.id), runtimeBinding: 'not-assessed-in-profile'})))
  rows.push(...cycles.filter(cycle => cycle.every(id => reached.has(id))).map(entryIds => ({kind: 'dependency-cycle', entryIds, basis: 'archived-claims', runtimeVerified: false})))
  return {rows, observedEdges, context: {mode: 'dependencies', depth, traversal: 'bounded-dependency-graph', analysisCoverage, truncated: archive.truncated, absenceEstablished: false}}
}

/** Single-action tools for a native Agent. No internal model, planner, retry loop or tool executor. */
export async function createDirectoryAgentTools(options: Options = {}) {
  if (Boolean(options.materialManifest) !== Boolean(options.materialRoot)) throw Error('material manifest requires an explicit managed root')
  const baseRegistry = options.registry ?? await loadCapabilityRegistry(options.registryPath)
  const generatedGraph = options.includeGenerated && !options.registry ? await loadGeneratedComponentsGraph() : undefined
  const withGenerated = generatedGraph ? withGeneratedComponents(baseRegistry, generatedGraph, defaultGeneratedComponentsRelationsPath()) : baseRegistry
  const runtimeControlsGraph = options.includeRuntimeControls && !options.registry ? await loadRuntimeControlsGraph() : undefined
  const registry = freezeDigestSnapshot(structuredClone(runtimeControlsGraph ? withRuntimeControls(withGenerated, runtimeControlsGraph, defaultRuntimeControlsInventoryPath(), defaultRuntimeControlsRelationsPath()) : withGenerated))
  const userBinding = registry.userInventory
  const followsDefaultInventory = !options.registry && resolve(options.registryPath ?? defaultCapabilityRegistryPath()) === defaultCapabilityRegistryPath()
  const userRoot = userBinding ? dirname(userBinding.path) : followsDefaultInventory ? defaultUserInventoryRoot() : undefined
  const currentUserDigest = async () => userRoot
    ? userInventoryView(await loadUserInventory(userRoot), userBinding?.scope).digest
    : undefined
  const userDigest = await currentUserDigest()
  if (userBinding && userBinding.digest !== userDigest) throw Error('directory registry user inventory changed before the session opened')
  const index = buildCapabilityRetrievalIndex(registry), entries = new Map(index.viewRegistry.implementations.map(e => [e.id, e]))
  const assertCurrentEdits = () => {
    const policy = loadEntryEditPolicySync()
    const digest = policy.entries.length ? entryEditPolicyDigest(policy) : registry.entryEditDigest
    if (digest !== index.viewRegistry.entryEditDigest) throw Error('Entry edit policy changed during directory session; open a new session')
  }
  const edges = new Map<string, RetrievalEdge>()
  let backend: Promise<DirectoryQueryServices> | undefined
  const componentRelationsPath = options.componentRelationsPath ?? (options.registry ? false : defaultComponentRelationsPath())
  let componentReader: ReturnType<typeof openComponentRelationReader> | undefined
  const componentRelations = () => componentReader ??= openComponentRelationReader(registry, componentRelationsPath)
  const services = () => backend ??= options.serviceFactory ? options.serviceFactory(registry) : createDirectoryQueryServices({...options, registry, componentRelationsPath})
  const entry = (id: string, excluded: string[]) => {
    const value = entries.get(id)
    if (!value || value.planned || excluded.includes(id)) throw Error('unknown, excluded or planned Entry ID')
    return value
  }
  const card = (id: string) => {
    const e = entries.get(id)!
    return {entryId: e.id, name: e.name, type: e.type, callable: e.callable, source: e.source,
      ...(e.generatedEntry ? {readOnly: true, inventoryRoute: 'generated-components' as const} : {}),
      ...(e.runtimeControlEntry ? {readOnly: true, inventoryRoute: 'runtime-controls' as const, installable: false as const, artifactsIncluded: false as const, paperSource: e.runtimeControlEntry.source, locator: e.runtimeControlEntry.locator} : {}),
      descriptionPreview: Array.from(e.description).slice(0, 200).join(''), descriptionTruncated: Array.from(e.description).length > 200,
      capabilityCount: e.capabilities.length, runtimeBinding: 'not-assessed-in-profile'}
  }
  return {
    catalogDigest: index.catalogDigest,
    async close() {if (backend) await (await backend).close?.()},
    async act(rawTask: unknown, rawAction: unknown) {
      if (registry.runtimeEntries && snapshotDigest(nativePluginEntries()) !== registry.runtimeEntries.digest) throw Error('native sources changed during directory session; open a new session')
      if (await currentUserDigest() !== userDigest) throw Error('user inventory changed during directory session; open a new session')
      assertCurrentEdits()
      const task = parseDirectoryTaskSpec(rawTask), action = parseDirectoryAgentAction(rawAction)
      task.excludedEntryIds = [...new Set([...task.excludedEntryIds, ...index.viewRegistry.searchExcludedEntryIds ?? []])]
      const semanticAction = Object.fromEntries(Object.entries(action).filter(([key]) => !pageKeys.includes(key)))
      let rows: unknown[] = [], backingSnapshot: string | null = null, interfaceDigest: string | null = null
      const observedEdges = new Map<string, RetrievalEdge>()
      const context: Record<string, unknown> = {kind: action.kind, boundary}
      if (index.viewRegistry.entryEditDigest) context.entryEditDigest = index.viewRegistry.entryEditDigest
      let actionService: DirectoryQueryServices | undefined
      let actionComponentReader: Awaited<ReturnType<typeof openComponentRelationReader>> | undefined
      const useBackend = async () => {
        if (!actionService) {actionService = await services(); await actionService.checkSnapshot(); backingSnapshot = actionService.snapshotId}
        return actionService
      }
      if ('entryId' in action && action.entryId !== undefined) entry(action.entryId, task.excludedEntryIds)
      // Validate every seed before reading any archive or registering graph evidence.
      if (action.kind === 'neighbors' && action.entryIds) action.entryIds.forEach(id => entry(id, task.excludedEntryIds))
      const neighbors = async (entryId: string, mode: 'dependencies' | DirectorySemanticNeighborMode, depth?: number) => {
        if (!actionComponentReader) {
          actionComponentReader = await componentRelations()
          await actionComponentReader.checkSnapshot()
        }
        const supplementary = actionComponentReader.relations(entryId).filter(relation => {
          const other = relation.from === entryId ? relation.to : relation.from
          const resourceMember = mode === 'dependencies' && relation.type === 'contains' && relation.from === entryId && relation.targetResource?.id === other
          if (!resourceMember && (!entries.has(other) || entries.get(other)?.planned || task.excludedEntryIds.includes(other))) return false
          if (mode === 'alternatives') return relation.type === 'alternative_to' && (relation.from === entryId || relation.origin === 'paper-plugin-declaration' && relation.to === entryId)
          if (mode === 'complements') return relation.type === 'composes_with'
          if (mode === 'producers') return relation.type === 'composes_with' && relation.kind === 'data-flow' && relation.to === entryId
          if (mode === 'consumers') return relation.type === 'composes_with' && relation.kind === 'data-flow' && relation.from === entryId
          return relation.from === entryId && (relation.type === 'requires' || relation.type === 'contains' || relation.type === 'composes_with' && relation.kind === 'declared-use')
        })
        const supplementalRows = supplementary.map(relation => ({kind: 'component-relation', componentRelation: relation,
          target: relation.targetResource ? {kind: 'resource-member', resourceId: relation.targetResource.id, label: relation.targetResource.label, source: relation.targetResource.source, callable: false, executable: false, runtimeVerified: false} : card(relation.from === entryId ? relation.to : relation.from),
          direction: relation.from === entryId ? 'outgoing' : 'incoming', runtimeBinding: 'not-assessed-in-profile'}))
        const supplementalContext = actionComponentReader.available ? {componentRelations: {available: true, records: supplementary.length, uniquePairs: new Set(supplementary.map(relation => JSON.stringify([relation.from, relation.to, relation.type, relation.kind ?? null]))).size, basis: 'audited-local-source-publication', runtimeVerified: false}} : {}
        if (mode !== 'dependencies') {
          if (actionComponentReader.available) backingSnapshot = snapshotDigest({previous: backingSnapshot, componentRelations: actionComponentReader.snapshotId})
          return {
            rows: [...supplementalRows, ...semanticDirectoryNeighbors(index, entryId, mode, task).map(row => ({...card(row.entryId), ...row}))] as unknown[],
            context: {mode, basis: supplementary.length ? 'semantic-hypothesis-with-separate-source-candidates' : 'semantic-hypothesis', traversal: 'one-hop', parametersBound: false, ...supplementalContext},
          }
        }
        const service = await useBackend(), result = await service.inspectRelations(entryId, depth)
        if (!record(result.context) || !record(result.context.dependencyContext)) throw Error('invalid dependency service observation')
        if (depth !== undefined) {
          const merged = dependencyGraphRows(result.context as DependencyRoot, entryId, depth, entries, task.excludedEntryIds, card)
          for (const edge of merged.observedEdges) observedEdges.set(edge.id, edge)
          return {rows: [...merged.rows, ...supplementalRows], context: {...merged.context, archiveAvailability: service.archiveAvailability ?? 'not-reported', ...supplementalContext}}
        }
        const root = result.context as Root, graph = root.dependencyContext, proofs = new Map(root.evidenceIndex.map(p => [p.id, p])), records: unknown[] = []
        const eligible = graph.edges.filter(e => e.from === entryId && e.basis === 'explicit' && proofs.get(e.id)?.integrityStatus === 'passed')
        for (const edge of eligible) {
          observedEdges.set(edge.id, {id: edge.id, from: edge.from, to: edge.to, relation: edge.relation, integrity: 'passed', necessity: edge.necessity, condition: edge.condition, citationIds: [edge.id]})
          if (task.excludedEntryIds.includes(edge.to) || entries.get(edge.to)?.planned) continue
          records.push({kind: 'tool-dependency', ...edge, target: card(edge.to), evidence: proofs.get(edge.id), runtimeBinding: 'not-assessed-in-profile'})
        }
        for (const requirement of graph.requirements) if (requirement.from === entryId && requirement.basis === 'explicit' && proofs.get(requirement.id)?.integrityStatus === 'passed') records.push({kind: 'resource-requirement', ...requirement, evidence: proofs.get(requirement.id), targetEntryId: null})
        records.push(...root.integrityHolds.filter(h => h.from === entryId).map(hold => ({kind: 'integrity-hold', ...hold})))
        records.push(...graph.frontier.filter(f => f.from === entryId && (!f.targetId || !task.excludedEntryIds.includes(f.targetId))).map(frontier => ({kind: 'unexpanded-frontier', ...frontier, basis: 'unverified-lead'})))
        return {rows: [...records, ...supplementalRows], context: {mode, traversal: 'one-hop', archiveAvailability: service.archiveAvailability ?? 'not-reported', analysisStatus: graph.nodes.find(n => n.entry.id === entryId)?.analysisStatus ?? 'not-analyzed', truncated: graph.truncated, omittedInferredEdges: graph.edges.filter(e => e.from === entryId && e.basis !== 'explicit').length, absenceEstablished: false, ...supplementalContext}}
      }
      if (action.kind === 'search') {
        const result = retrieveCapabilities(index, action.query ?? task.question, {limit: 100, domains: task.domains, subdomains: task.subdomains, excludedEntryIds: task.excludedEntryIds, edges: [...edges.values()]})
        rows = result.hits.map(hit => ({...card(hit.entryId), ranking: hit, matchedCapabilityIds: hit.capabilityIds}))
        Object.assign(context, {ranking: 'ontology-rrf', totalMatches: result.totalMatches, candidateWindow: result.hits.length, truncated: result.truncated, graphClaims: edges.size, evidenceKind: 'catalog-claim', nextIfTruncated: 'refine query or inspect neighbor nodes'})
        backingSnapshot = snapshotDigest([...edges.values()])
      } else if (action.kind === 'neighbors') {
        if (action.entryId !== undefined) {
          const result = await neighbors(action.entryId, action.mode, action.depth)
          rows = result.rows; Object.assign(context, result.context)
        } else {
          Object.assign(context, {mode: action.mode, traversal: action.depth === undefined ? 'one-hop' : 'bounded-dependency-graph', ...(action.depth === undefined ? {} : {depth: action.depth}), batch: true, seedCount: action.entryIds.length, budgetScope: 'whole-response'})
          for (const seedEntryId of action.entryIds) {
            const result = await neighbors(seedEntryId, action.mode, action.depth)
            rows.push({kind: 'seed-summary', seedEntryId, total: result.rows.length, ...result.context})
            rows.push(...result.rows.map(row => ({...(row as Record<string, unknown>), seedEntryId})))
          }
        }
      } else if (action.kind === 'inspect-entry') {
        const section = action.section ?? 'overview', e = entry(action.entryId, task.excludedEntryIds)
        context.section = section
        if (section === 'overview') rows = [{...e, ...(e.generatedEntry ? {readOnly: true, inventoryRoute: 'generated-components' as const} : {}), ...(e.runtimeControlEntry ? {readOnly: true, inventoryRoute: 'runtime-controls' as const, installable: false as const, artifactsIncluded: false as const, paperSource: e.runtimeControlEntry.source, locator: e.runtimeControlEntry.locator, evidence: e.runtimeControlEntry.evidence} : {}), runtimeBinding: 'not-assessed-in-profile', evidenceKind: 'catalog-claim'}]
        else if (section === 'capabilities') rows = registry.capabilities.filter(c => c.implementationId === e.id).map(c => ({...c, evidenceKind: 'standardized-catalog-claim', parametersBound: false}))
        else if (section === 'materials') {
          const service = await useBackend(); rows = await service.listMaterials(e.id, task.question)
          Object.assign(context, {locatorOnly: true, archiveAvailability: service.archiveAvailability ?? 'not-reported', absenceEstablished: false})
        } else {
          const store = await loadInterfaceContractStore(registry, options.interfacePath)
          interfaceDigest = store ? snapshotDigest(store) : null
          const contract = store?.interfaces.find(c => c.entryId === e.id)
          context.availability = contract ? 'captured-static-contract' : 'unavailable'
          context.runtimeSchema = 'not-assessed-in-profile'
          if (contract && section === 'interfaces') rows = [options.view === 'compact' ? compactInterface(contract) : contract]
          else if (contract && store) {
            const ids = new Set([...contract.inputs.flatMap(f => f.evidence), ...contract.outputs.flatMap(o => [...o.evidence, ...o.fields.flatMap(f => f.evidence)]), ...(contract.outputEnvelope?.evidence ?? [])].map(v => v.snapshotId))
            rows = store.snapshots.filter(s => ids.has(s.id))
          }
        }
      } else if (action.kind === 'read-material') {
        const service = await useBackend(), refs = await service.listMaterials(action.entryId, task.question)
        if (!refs.some(ref => ref.id === action.materialId && ref.entryId === action.entryId)) throw Error('material not registered for the selected Entry')
        rows = [await service.readMaterial(action.materialId, action.start ?? 0, action.length ?? 4000)]
        Object.assign(context, {evidenceKind: 'source-excerpt', offsetUnit: 'unicode-code-point'})
      } else if (action.kind === 'compose') {
        action.entryIds.forEach(id => entry(id, task.excludedEntryIds))
        const service = await useBackend()
        const result = await service.compose(task, action.entryIds)
        if (!record(result) || !record(result.semantic) || !Array.isArray(result.semantic.plans) || !Array.isArray(result.archivedRoutes)) throw Error('invalid composition service observation')
        const {plans, ...search} = result.semantic
        rows = [{kind: 'composition-assessment', semanticSearch: search, goalInterpretation: result.goalInterpretation, archivedSearch: result.archivedSearch},
          ...plans.map(plan => ({kind: 'semantic-composition-draft', plan})),
          ...result.archivedRoutes.map(route => ({kind: 'archived-composition-route', route}))]
        Object.assign(context, {basis: 'static-composition-proposal', runtimeBinding: 'not-assessed-in-profile'})
      }
      if (backingSnapshot && backend) await (await backend).checkSnapshot()
      if (actionComponentReader) await actionComponentReader.checkSnapshot()
      assertCurrentEdits()
      const compact = options.view === 'compact' && (action.kind === 'neighbors' || action.kind === 'inspect-entry' && action.section === 'interfaces')
      if (compact) {
        context.view = options.view
        if (action.kind === 'neighbors') rows = rows.map(compactNeighbor)
      }
      const snapshotId = snapshotDigest({protocol: 'dsh-med-directory-action-v1', catalog: index.catalogDigest, task, action: semanticAction, backingSnapshot, interfaceDigest,
        ...(compact ? {view: options.view} : {})})
      const page = directoryActionPage(rows, snapshotId, context, action)
      for (const [id, edge] of observedEdges) edges.set(id, edge)
      return page
    },
  }
}
