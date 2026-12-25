// LOCKED: false
import {missingPublishedImplementations, nativePluginEntries, nativeSourcePath, withNativePluginRegistry} from '../../core/catalog/dsh-native-entries.js'
import {isHarnessRole, type HarnessRole, type EntryHarness} from '../create/entry-harness.js'
import assert from 'node:assert/strict'
import {createHash, randomUUID} from 'node:crypto'
import {lstat, mkdir, mkdtemp, open, readdir, rename, rm, unlink, writeFile} from 'node:fs/promises'
import {statDataFile} from '../../core/shared/data-file.js'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {loadEntryIndex, parseEntryIndex, entryIndexResult, type CatalogUnitEntry} from '../../core/catalog/entry-index.js'
import {capabilityIdentity, parseCapabilityRegistry, type CapabilityRegistry} from '../../core/graph/capability-registry.js'
import {buildCapabilityRetrievalIndex, retrieveCapabilities, type CapabilityRetrievalIndex, type RetrievalHit} from './capability-retrieval.js'
import {computeRegistryPortIdf, semanticDirectoryNeighbors, type DirectorySemanticNeighbor} from '../../core/graph/directory-semantic-neighbors.js'
import {semanticCompatibility} from '../metaharness/task-composition-planner.js'
import {parseDirectoryTaskSpec} from '../../core/graph/directory-task-spec.js'
import {applyRegistryEdits, defaultEntryEditPolicyPath, legacyEntryEditPolicyPath, loadEntryEditPolicy, type EntryEditPolicy} from '../../core/catalog/entry-edit-policy.js'
import {INTAKE_DECISIONS, assertNoIntakePublication, publishedIntakeIds} from '../../core/catalog/entry-intake-state.js'
import {assertIntakePath, readIntakeFile} from '../../core/shared/fs-lock.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {my_logger} from '../../core/shared/my-logger.js'
import {rankSearchResults} from './search.js'
import type {ComponentType, SearchResult} from '../../core/catalog/marketplace-types.js'
import {createSearchRecord, matchesSearchFilters, saveSearchRecord, type SearchRecord} from './search-record.js'
import {loadUserInventory, userInventoryPath, withUserInventory, userInventoryView} from '../../core/catalog/user-inventory.js'
import {parseGeneratedComponentsGraph, withGeneratedComponents, type GeneratedComponentsGraph} from '../../core/graph/generated-components-graph.js'
import {buildRuntimeControlsGraph, parseRuntimeControlsInventory, withRuntimeControls, type RuntimeControlsGraph} from '../../core/graph/runtime-controls-graph.js'
import {parsePaperPluginGraph} from '../../core/graph/paper-plugin-graph/publication.js'
import {applyUserInstallOverridesToEntry, defaultUserInstallOverridesPath, parseUserInstallOverrides, type UserInstallOverridesPolicy} from '../../core/catalog/user-install-overrides.js'
import {assessEntryCompatibility, probeLocalEnvironment, type EntryRuntimeCompatibility} from '../../core/installer/runtime/environment-compat.js'
import {loadRetrievalQuality, type RetrievalQualityState} from './retrieval-quality.js'
import {PACKAGE_ROOT, REPO_PATHS} from '../../core/shared/paths.js'

export const searchHelp = `sagemed-cli search：搜索能力或全量导出

  sagemed-cli search "需求" [--type TYPE] [--role ROLE] [--limit N]
  sagemed-cli search export

检索本地已登记的 Formal Entry，包含通过准入的论文生成组件。
按需求直接检索后，自动利用 neighbors 补充一层上游、下游和替代候选。
export 全量导出到包内 runs/search/all-entries/，不接受筛选参数。
完整参数：sagemed-cli search --help-all
`
export const searchFullHelp = `${searchHelp}
  sagemed-cli search QUERY [--type TYPE] [--source native|added] [--role ROLE]
                 [--limit N]

source 只接受 native（原生）或 added（已登记新增，含论文生成组件）。
省略 source 时联合搜索两类 Formal Entry，不请求生成服务。
generated_components/ 快照以只读来源 generated-components 参与 search 检索（不可直接 edit/reuse，需先导入）。
runtime_controls/ 快照以只读来源 runtime-controls 参与 search 检索（仓库不含 artifacts/，不可直接 install/edit/reuse）。
type 按 Entry 类型筛选。role 按 environment、orchestration、contextMemory、permissions 或 evaluationFeedback 筛选。
limit 为统一结果的最高数量，1..50，默认 50，按相关度裁剪。
neighbors 从前 5 个直接命中项扩展一层，合并去重后统一应用 limit；精确 ID 查询保持精确匹配。
关联来源在 match.neighbors 中说明，只表示目录能力匹配，不代表接口已联调。
终端显示可读结果；程序调用自动返回 JSON，无需格式开关或分页参数。
queryId、total、entries 对应同一 Formal Entry 集合。使用所选 Entry 的 id 生成或编辑 Harness。
领域写进 query；Formal 不表示业务已验证。
`

export interface SearchEntry {
  id: string; type: ComponentType; name: string; description: string
  capabilities: Array<Record<string, unknown>>; source: unknown; tags: string[]
  trust: 'formal' | 'candidate' | null; searchable: boolean; planned: boolean
  availability: {installationRoute: string | null; serviceAvailable: boolean | null; runtime: 'not-assessed'}
  inventoryOrigin?: {kind: 'native' | 'added'; route: 'catalog' | 'intake' | 'user-inventory' | 'generated-components' | 'runtime-controls'}
  readOnly?: true
  generatedSnapshot?: {snapshotId: string; relationsDigest: string; paperNumber: number; targetId: string; specFile: string; inputFile: string}
  runtimeControlSnapshot?: {snapshotId: string; inventoryDigest: string; relationsDigest: string; paperNumber: number; paperLabel: string; paperTitle: string; paperUrl: string; pdfSha256: string; version: string; definitionFile: string; manifestFile: string; admissionReportSha256: string; artifactsIncluded: false}
  harness?: EntryHarness
  sourceEntryId?: string
  sourceEntrySha256?: string
  runtimeCompatibility?: EntryRuntimeCompatibility
  requiredEnvRefs?: string[]
  mirrorCount?: number
}
export interface SearchSnapshot {
  snapshotId: string; entries: SearchEntry[]; registry?: CapabilityRegistry
  policy?: EntryEditPolicy; sources: Record<string, string | null>; assertCurrent(): Promise<void>
  quality?: RetrievalQualityState
}
export interface SearchFilters {harness?: EntryHarness; role?: HarnessRole; types?: ComponentType[]; source?: 'native' | 'added'}
export interface NeighborSummary {
  upstream: number; downstream: number; complements: number; alternatives: number; packageSiblings?: number
}
type SearchNeighbor = Pick<DirectorySemanticNeighbor, 'kind' | 'basis' | 'match' | 'runtimeVerified'> & {seedEntryId: string}
type NeighborSearchHit = RetrievalHit & {neighbors?: SearchNeighbor[]}
const GENERIC_PORT_TYPES = new Set(['string', 'text', 'number', 'integer', 'boolean', 'object', 'json', 'array', 'file', 'files', 'data', 'table', 'csv', 'url', 'uri'])
const isUnknownPortValue = (value: string | undefined): boolean => value === undefined || ['', 'unknown', 'unspecified', 'not-specified', 'any'].includes(value.trim().toLowerCase())
const normPortToken = (value: string | undefined): string => (value ?? '').trim().toLowerCase()

function portsCompatibleForSummary(sourceType: string, sourceFormat: string | undefined, targetType: string, targetFormat: string | undefined): boolean {
  const sFmt = normPortToken(sourceFormat)
  const tFmt = normPortToken(targetFormat)
  const produced = {semanticType: normPortToken(sourceType), ...(sFmt ? {format: sFmt} : {})}
  const required = {semanticType: normPortToken(targetType), ...(tFmt ? {format: tFmt} : {})}
  return semanticCompatibility(produced, required).status !== 'incompatible'
}

function attachNeighborSummaries<T extends SearchEntry & {match: {score: number; capabilityIds: string[]; neighbors?: SearchNeighbor[]; neighborSummary?: NeighborSummary}}>(
  rows: T[],
  registry: CapabilityRegistry | undefined,
  eligibleIds: ReadonlySet<string>,
): T[] {
  if (!registry || !rows.length) return rows
  const idfStats = computeRegistryPortIdf(registry.implementations, registry.capabilities)
  const outputsByType = new Map<string, Array<{entryId: string; rawType: string; format?: string}>>()
  const inputsByType = new Map<string, Array<{entryId: string; rawType: string; format?: string}>>()
  const entriesByTask = new Map<string, Set<string>>()
  const capsByEntry = new Map<string, typeof registry.capabilities>()
  for (const cap of registry.capabilities) {
    if (!eligibleIds.has(cap.implementationId)) continue
    const own = capsByEntry.get(cap.implementationId)
    if (own) own.push(cap); else capsByEntry.set(cap.implementationId, [cap])
    const normTask = normPortToken(cap.task)
    if (normTask) {
      const taskSet = entriesByTask.get(normTask) ?? new Set<string>()
      taskSet.add(cap.implementationId)
      entriesByTask.set(normTask, taskSet)
    }
    for (const inp of cap.inputs ?? []) {
      const key = normPortToken(inp.type)
      if (isUnknownPortValue(inp.type) || GENERIC_PORT_TYPES.has(key) || idfStats.isSuperHubPort(key)) continue
      const list = inputsByType.get(key) ?? []
      list.push({entryId: cap.implementationId, rawType: inp.type.trim(), ...(isUnknownPortValue(inp.format) ? {} : {format: inp.format!.trim()})})
      inputsByType.set(key, list)
    }
    for (const out of cap.outputs ?? []) {
      const key = normPortToken(out.type)
      if (isUnknownPortValue(out.type) || GENERIC_PORT_TYPES.has(key) || idfStats.isSuperHubPort(key)) continue
      const list = outputsByType.get(key) ?? []
      list.push({entryId: cap.implementationId, rawType: out.type.trim(), ...(isUnknownPortValue(out.format) ? {} : {format: out.format!.trim()})})
      outputsByType.set(key, list)
    }
  }
  return rows.map(row => {
    const allCaps = capsByEntry.get(row.id) ?? []
    const matchedCapIds = new Set(row.match.capabilityIds ?? [])
    const scopedCaps = matchedCapIds.size > 0 ? allCaps.filter(c => matchedCapIds.has(c.id)) : allCaps
    const caps = scopedCaps.length > 0 ? scopedCaps : allCaps
    const upstreamSet = new Set<string>(), downstreamSet = new Set<string>(), altSet = new Set<string>()
    for (const cap of caps) {
      const normTask = normPortToken(cap.task)
      if (normTask) {
        for (const other of entriesByTask.get(normTask) ?? []) if (other !== row.id) altSet.add(other)
      }
      for (const inp of cap.inputs ?? []) {
        const key = normPortToken(inp.type)
        if (isUnknownPortValue(inp.type) || GENERIC_PORT_TYPES.has(key) || idfStats.isSuperHubPort(key)) continue
        const reqFmt = isUnknownPortValue(inp.format) ? undefined : inp.format!.trim()
        for (const prod of outputsByType.get(key) ?? []) {
          if (prod.entryId !== row.id && portsCompatibleForSummary(prod.rawType, prod.format, inp.type.trim(), reqFmt)) {
            upstreamSet.add(prod.entryId)
          }
        }
      }
      for (const out of cap.outputs ?? []) {
        const key = normPortToken(out.type)
        if (isUnknownPortValue(out.type) || GENERIC_PORT_TYPES.has(key) || idfStats.isSuperHubPort(key)) continue
        const prodFmt = isUnknownPortValue(out.format) ? undefined : out.format!.trim()
        for (const cons of inputsByType.get(key) ?? []) {
          if (cons.entryId !== row.id && portsCompatibleForSummary(out.type.trim(), prodFmt, cons.rawType, cons.format)) {
            downstreamSet.add(cons.entryId)
          }
        }
      }
    }
    const complementsSet = new Set<string>([...upstreamSet, ...downstreamSet])
    const compId = idfStats.componentByEntry.get(row.id)
    const pkgSize = row.type === 'mcp' && compId ? (idfStats.componentSizes.get(compId) ?? 1) : 1
    const packageSiblings = pkgSize >= 2 && pkgSize < 30 ? pkgSize - 1 : 0
    if (!complementsSet.size && !altSet.size && !packageSiblings) return row
    const neighborSummary: NeighborSummary = {
      upstream: upstreamSet.size,
      downstream: downstreamSet.size,
      complements: complementsSet.size,
      alternatives: altSet.size,
      ...(packageSiblings > 0 ? {packageSiblings} : {}),
    }
    return {...row, match: {...row.match, neighborSummary}}
  })
}

/** 数据：直接命中、当前索引及合格集合；算法：复用 neighbors 扩展前五项的一层关系，按种子相关度、端口 IDF 特异性和关系数量降权，去重后排序。 */
function expandSearchNeighbors(index: CapabilityRetrievalIndex, query: string, direct: RetrievalHit[], allowed: ReadonlySet<string>): NeighborSearchHit[] {
  if (!direct.length || /^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query)) return direct
  const registry = {...index.viewRegistry,
    implementations: index.viewRegistry.implementations.filter(entry => allowed.has(entry.id)),
    capabilities: index.viewRegistry.capabilities.filter(capability => allowed.has(capability.implementationId))}
  const idfStats = computeRegistryPortIdf(index.viewRegistry.implementations, index.viewRegistry.capabilities)
  const task = parseDirectoryTaskSpec(query), rows = new Map<string, NeighborSearchHit>(direct.map(hit => [hit.entryId, {...hit, capabilityIds: [...hit.capabilityIds], channels: [...hit.channels]}]))
  for (const seed of direct.slice(0, 5)) {
    // 只从本轮命中的能力扩展，避免一个多用途 Entry 的无关能力引入候选。
    const matched = new Set(seed.capabilityIds)
    const seedIndex = {...index, registry: {...registry, capabilities: registry.capabilities.filter(capability => capability.implementationId !== seed.entryId || !matched.size || matched.has(capability.id))}}
    for (const mode of ['alternatives', 'complements'] as const) {
      const neighbors = semanticDirectoryNeighbors(seedIndex, seed.entryId, mode, task, idfStats).filter(row => {
        if (row.match.kind !== 'io') return true
        const srcType = row.match.source.port.semanticType, dstType = row.match.target.port.semanticType
        const srcGeneric = GENERIC_PORT_TYPES.has(normPortToken(srcType)) || idfStats.isSuperHubPort(srcType)
        const dstGeneric = GENERIC_PORT_TYPES.has(normPortToken(dstType)) || idfStats.isSuperHubPort(dstType)
        return !(srcGeneric && dstGeneric)
      })
      const baseSupport = seed.score * 0.5 / Math.sqrt(Math.max(1, neighbors.length))
      for (const [position, neighbor] of neighbors.entries()) {
        const edgeIdf = neighbor.match.kind === 'shared-task'
          ? idfStats.taskIdf(neighbor.match.task)
          : Math.max(idfStats.portIdf(neighbor.match.source.port.semanticType), idfStats.portIdf(neighbor.match.target.port.semanticType))
        const specificityFactor = Math.min(1.25, Math.max(0.25, (edgeIdf / idfStats.maxIdf) * 1.35))
        const rankDecay = 1 / Math.sqrt(1 + position * 0.25)
        const support = baseSupport * specificityFactor * rankDecay
        const row: NeighborSearchHit = rows.get(neighbor.entryId) ?? {entryId: neighbor.entryId, score: 0, capabilityIds: [], channels: [], viaClaimIds: [], meaning: 'retrieval-candidate-only'}
        row.score = Math.max(row.score, support)
        const match = neighbor.match, capabilityId = match.kind === 'shared-task' ? match.targetCapabilityId : match.source.entryId === neighbor.entryId ? match.source.capabilityId : match.target.capabilityId
        if (!row.capabilityIds.includes(capabilityId)) row.capabilityIds.push(capabilityId)
        row.channels.push({channel: 'neighbors-' + mode, rank: position + 1, rawScore: support})
        row.neighbors ??= []
        row.neighbors.push({seedEntryId: seed.entryId, kind: neighbor.kind, basis: neighbor.basis, match, runtimeVerified: false})
        rows.set(row.entryId, row)
      }
    }
  }
  return [...rows.values()].sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId))
}

/** 数据：包位置；算法：使用包目录确定固定导出路径，不随调用者 cwd 改变。 */
export const defaultSearchRoot = (): string => PACKAGE_ROOT
/** 数据：CLI 包目录；算法：拼接唯一的全量导出目录。 */
export const defaultSearchExportDirectory = (): string => resolve(defaultSearchRoot(), 'runs/search/all-entries')

/** 数据：文件字节；算法：计算导出、分页和变更核对共用的摘要。 */
const sha = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** 数据：当前产品、能力表及编辑策略；算法：核对所有来源身份后，仅投影展示信息，不重写原索引。 */
export function projectSearchEntries(products: CatalogUnitEntry[], registry: CapabilityRegistry, policy: EntryEditPolicy, intakeIds: ReadonlySet<string> = new Set(), generatedRelationsDigest?: string, runtimeControlsDigests?: {inventoryDigest: string; relationsDigest: string}): SearchEntry[] {
  assert(products.length === registry.implementations.length, 'search source scope changed; rebuild the capability registry')
  const implementations = new Map(registry.implementations.map(e => [e.id, e])), view = applyRegistryEdits(registry, policy)
  const edited = new Map(view.implementations.map(e => [e.id, e])), excluded = new Set(view.searchExcludedEntryIds ?? [])
  const capabilities = new Map<string, Array<Record<string, unknown> & {task: string; contractDigest: string}>>()
  for (const c of registry.capabilities) {
    const list = capabilities.get(c.implementationId) ?? []
    list.push({...c, description: c.task, evidenceKind: 'catalog-claim'}); capabilities.set(c.implementationId, list)
  }
  return products.map(product => {
    const raw = implementations.get(product.id), entry = edited.get(product.id)
    assert(raw && entry && raw.type === product.type && raw.componentId === product.componentId && raw.source.repository.toLowerCase() === product.source.repository.toLowerCase() && raw.source.revision === product.source.revision && raw.selection === (product.selection ?? null), 'search source identity changed; rebuild capability registry: ' + product.id)
    const claims = capabilities.get(product.id) ?? []
    if (!raw.generatedEntry && !raw.runtimeControlEntry) {
      const identify = capabilityIdentity(product, claims)
      for (const c of claims) {
        const expected = identify(c.task, c.contractDigest)
        assert(c.id === expected, 'search source tool name or capability identity changed; rebuild capability registry: ' + product.id)
      }
    }
    if (raw.generatedEntry) {
      const g = raw.generatedEntry
      return {id: product.id, ...(product.harness ? {harness: product.harness} : {}), type: product.type, name: entry.name, description: entry.description,
        inventoryOrigin: {kind: 'added' as const, route: 'generated-components' as const},
        readOnly: true as const,
        generatedSnapshot: {snapshotId: g.snapshotId, relationsDigest: generatedRelationsDigest ?? registry.generatedComponents?.digest ?? '', paperNumber: g.paperNumber, targetId: g.targetId, specFile: g.specFile, inputFile: g.inputFile},
        capabilities: claims, source: product.source, tags: entry.tags, trust: product.trust, searchable: !excluded.has(product.id) && !entry.planned, planned: entry.planned,
        availability: {installationRoute: 'inspect', serviceAvailable: null, runtime: 'not-assessed' as const}}
    }
    if (raw.runtimeControlEntry) {
      const rc = raw.runtimeControlEntry
      return {id: product.id, ...(product.harness ? {harness: product.harness} : {}), type: product.type, name: entry.name, description: entry.description,
        inventoryOrigin: {kind: 'added' as const, route: 'runtime-controls' as const},
        readOnly: true as const,
        runtimeControlSnapshot: {snapshotId: rc.snapshotId, inventoryDigest: runtimeControlsDigests?.inventoryDigest ?? registry.runtimeControls?.inventoryDigest ?? '', relationsDigest: runtimeControlsDigests?.relationsDigest ?? registry.runtimeControls?.relationsDigest ?? '', paperNumber: rc.source.number, paperLabel: rc.source.label, paperTitle: rc.source.title, paperUrl: rc.source.url, pdfSha256: rc.source.pdf_sha256, version: rc.version, definitionFile: `runtime_controls/${rc.locator.definition_file}`, manifestFile: `runtime_controls/${rc.locator.manifest}`, admissionReportSha256: rc.admissionReportSha256, artifactsIncluded: false as const},
        capabilities: claims, source: product.source, tags: entry.tags, trust: product.trust, searchable: !excluded.has(product.id) && !entry.planned, planned: entry.planned,
        availability: {installationRoute: 'inspect', serviceAvailable: null, runtime: 'not-assessed' as const}}
    }
    const route = entryIndexResult(product)
    return {id: product.id, ...(product.harness ? {harness: product.harness} : {}), type: product.type, name: entry.name, description: entry.description, inventoryOrigin: {kind: raw.userEntry || intakeIds.has(product.id) ? 'added' as const : 'native' as const, route: raw.userEntry ? 'user-inventory' as const : intakeIds.has(product.id) ? 'intake' as const : 'catalog' as const}, ...(raw.userEntry ? {sourceEntryId: raw.userEntry.stableId} : {}), capabilities: claims, source: product.source, tags: entry.tags, trust: product.trust, searchable: !excluded.has(product.id) && !entry.planned, planned: entry.planned,
      ...(product.install?.requiredEnvRefs?.length ? {requiredEnvRefs: product.install.requiredEnvRefs} : {}),
      availability: {installationRoute: route.installability, serviceAvailable: null, runtime: 'not-assessed' as const}}
  }).sort((a, b) => a.id.localeCompare(b.id))
}

/** 数据：当前标准目录与来源摘要；算法：检查完整身份及语义绑定，复用 RRF 数据并绑定当前快照。 */
export async function loadSearchSnapshot(root = defaultSearchRoot(), policyPath = defaultEntryEditPolicyPath(), scope: 'formal' | 'all' = 'formal', qualityPath = resolve(root, REPO_PATHS.graphRetrievalQuality), includeGenerated = false, includeRuntimeControls = false): Promise<SearchSnapshot> {
  const paths = [REPO_PATHS.entryIndex, REPO_PATHS.graphCapabilitiesIndex, REPO_PATHS.semanticsEntriesJsonl, REPO_PATHS.qaPolicy, REPO_PATHS.devOverrides].map(p => resolve(root, p))
  paths.push(resolve(policyPath))
  paths.push(nativeSourcePath(root))
  const overridesIndex = paths.length
  paths.push(defaultUserInstallOverridesPath())
  if (!process.env.DSH_MED_ENTRY_POLICY) paths.push(legacyEntryEditPolicyPath())
  const generatedIndex = includeGenerated ? paths.length : -1
  const generatedPath = resolve(root, REPO_PATHS.generatedComponentsRelations)
  if (includeGenerated) paths.push(generatedPath)
  const rcInvIndex = includeRuntimeControls ? paths.length : -1
  const rcInvPath = resolve(root, REPO_PATHS.runtimeControlsInventory)
  if (includeRuntimeControls) paths.push(rcInvPath)
  const rcRelIndex = includeRuntimeControls ? paths.length : -1
  const rcRelPath = resolve(root, REPO_PATHS.graphPaperPluginRelations)
  if (includeRuntimeControls) paths.push(rcRelPath)
  const statKeys = async () => Promise.all(paths.map(async (p, n) => {
    try {
      const { info: s } = await statDataFile(p)
      assert(!s.isSymbolicLink() && s.isFile(), 'invalid snapshot file: ' + p)
      return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
    } catch (error) {
      if (n >= 3 && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }))
  const readBuffers = async () => {
    await assertNoIntakePublication(root)
    await (await import('../../dev-commands/catalog/catalog-maintenance.js')).assertNoCliCatalogPublication(root)
    return Promise.all(paths.map(async (p, n) => readIntakeFile(p, n >= 3, n === generatedIndex ? 64 * 1024 * 1024 : (n === rcInvIndex || n === rcRelIndex) ? 32 * 1024 * 1024 : undefined)))
  }
  const readDigests = async () => (await readBuffers()).map(bytes => bytes ? sha(bytes) : null)
  const beforeStats = await statKeys()
  const rawBuffers = await readBuffers()
  const before = rawBuffers.map(bytes => bytes ? sha(bytes) : null)
  const [products, policy] = await Promise.all([
    parseEntryIndex(JSON.parse(rawBuffers[0]!.toString('utf8'))),
    loadEntryEditPolicy(policyPath),
  ])
  const registry = parseCapabilityRegistry(JSON.parse(rawBuffers[1]!.toString('utf8')))
  assert(registry.semanticsSha256 === before[2], 'search semantic data changed; rebuild the capability registry')
  const intakeIds = publishedIntakeIds(products, rawBuffers[4])
  const publishedIntake = missingPublishedImplementations(registry, products.entries, intakeIds)
  const runtime = nativePluginEntries(root)
  // 检索只绑定 Formal 视图。Candidate 的登记或检查不应使无关的正式能力查询失效。
  const readUser = async () => userInventoryView(await loadUserInventory(), scope)
  const user = await readUser(), userDigest = snapshotDigest({locked: user._locked, digest: user.digest})
  const baseUnion = withUserInventory(withNativePluginRegistry(registry, runtime, publishedIntake), user)
  const generatedGraph: GeneratedComponentsGraph | undefined = generatedIndex >= 0 && rawBuffers[generatedIndex]
    ? parseGeneratedComponentsGraph(JSON.parse(rawBuffers[generatedIndex]!.toString('utf8')))
    : undefined
  const withGenerated = generatedGraph ? withGeneratedComponents(baseUnion, generatedGraph, generatedPath) : baseUnion
  const runtimeControlsGraph: RuntimeControlsGraph | undefined = rcInvIndex >= 0 && rcRelIndex >= 0 && rawBuffers[rcInvIndex] && rawBuffers[rcRelIndex]
    ? buildRuntimeControlsGraph(
      parseRuntimeControlsInventory(JSON.parse(rawBuffers[rcInvIndex]!.toString('utf8'))),
      parsePaperPluginGraph(JSON.parse(rawBuffers[rcRelIndex]!.toString('utf8'))),
      before[rcInvIndex]!,
      before[rcRelIndex]!,
    )
    : undefined
  const union = runtimeControlsGraph ? withRuntimeControls(withGenerated, runtimeControlsGraph, rcInvPath, rcRelPath) : withGenerated
  const quality = await loadRetrievalQuality(union, qualityPath)
  if (union.userInventory) union.userInventory.scope = scope
  const installOverrides: UserInstallOverridesPolicy = rawBuffers[overridesIndex]
    ? parseUserInstallOverrides(JSON.parse(rawBuffers[overridesIndex]!.toString('utf8')))
    : {_locked: false, schemaVersion: 1, kind: 'dsh-med-user-install-overrides', entries: [], history: []}
  const existingIds = new Set([...products.entries, ...runtime, ...user.entries.map(row => row.entry)].map(item => item.id))
  const generatedCatalogEntries: CatalogUnitEntry[] = generatedGraph
    ? generatedGraph.entries.filter(item => !existingIds.has(item.id)).map(item => ({
      schemaVersion: 1 as const,
      id: item.id,
      type: item.type,
      provider: `${item.type}:user/added`,
      name: item.name,
      description: item.description,
      source: item.source,
      ...(item.selection ? {selection: item.selection} : {}),
      evidence: [`generated_components/${item.inputFile}`],
      categories: item.tags,
      trust: 'formal' as const,
      componentId: item.stableId,
      ...(item.harness ? {harness: item.harness as unknown as EntryHarness} : {}),
    }))
    : []
  const rcExistingIds = new Set([...existingIds, ...generatedCatalogEntries.map(item => item.id)])
  const runtimeControlCatalogEntries: CatalogUnitEntry[] = runtimeControlsGraph
    ? runtimeControlsGraph.entries.filter(item => !rcExistingIds.has(item.id)).map(item => ({
      schemaVersion: 1 as const,
      id: item.id,
      type: 'dsh-plugin' as const,
      provider: 'dsh-plugin:user/added',
      name: item.name,
      description: item.description,
      source: {repository: `user-inventory:${item.id.split('/').at(-1)!}`, revision: item.entry_version},
      evidence: [`runtime_controls/${item.locator.definition_file}`],
      categories: [...new Set(['paper-derived', 'runtime-controls', item.details.harness.role, ...(item.source.label ? [item.source.label] : [])])],
      trust: 'formal' as const,
      componentId: item.stable_id,
      harness: structuredClone(item.details.harness),
    }))
    : []
  const combinedEntries = [
    ...[...products.entries, ...runtime, ...user.entries.map(row => row.entry)].map(item => applyUserInstallOverridesToEntry(item, installOverrides)),
    ...generatedCatalogEntries,
    ...runtimeControlCatalogEntries,
  ]
  const entries = projectSearchEntries(combinedEntries, union, policy, intakeIds, generatedGraph?.digest, runtimeControlsGraph ? {inventoryDigest: runtimeControlsGraph.inventoryDigest, relationsDigest: runtimeControlsGraph.relationsDigest} : undefined), sources = Object.fromEntries(paths.map((p, n) => [p, before[n]!]))
  sources[userInventoryPath() + '#' + scope] = userDigest
  sources['retrieval-quality:prior-v1'] = quality.diagnostics.bindingDigest
  const userRows = new Map(user.entries.map(row => [row.id, row]))
  for (const entry of entries) if (entry.inventoryOrigin?.route === 'user-inventory') entry.sourceEntrySha256 = snapshotDigest(userRows.get(entry.id)!.raw)
  const assertCurrent = async () => {
    await assertNoIntakePublication(root)
    await (await import('../../dev-commands/catalog/catalog-maintenance.js')).assertNoCliCatalogPublication(root)
    const nowStats = await statKeys()
    if (JSON.stringify(nowStats) !== JSON.stringify(beforeStats)) {
      assert(JSON.stringify(await readDigests()) === JSON.stringify(before), 'search snapshot changed; repeat the query/export instead of reusing its cursor')
    }
    const current = await readUser()
    assert(snapshotDigest({locked: current._locked, digest: current.digest}) === userDigest, 'search snapshot changed; repeat the query/export instead of reusing its cursor')
    assert((await loadRetrievalQuality(union, qualityPath)).diagnostics.bindingDigest === quality.diagnostics.bindingDigest, 'retrieval quality metadata changed; repeat the query/export instead of reusing its cursor')
  }
  await assertCurrent()
  // This projection is used only for search; archived relation/interface proofs remain bound to their original registry.
  const currentRegistry = union
  return {snapshotId: snapshotDigest({sources, entries}), entries, registry: currentRegistry, policy, quality, sources, assertCurrent}
}

/** 数据：本地快照、query、类型、来源与匹配上限；算法：检索排序后截取前 N 项，再生成查询记录和完整结果。 */
export function prepareSearch(snapshot: SearchSnapshot, query: string, filters: SearchFilters = {}, limit = 50) {
  return prepareSnapshotSearch(snapshot)(query, filters, limit)
}

/** One caller-owned immutable snapshot, never a global cache. Queries still apply
 * their own filters, compatibility checks, rank and record identity. */
export function prepareSnapshotSearch(snapshot: SearchSnapshot) {
  let compiled: CapabilityRetrievalIndex | undefined
  const indexFor = (registry: CapabilityRegistry) =>
    compiled ??= buildCapabilityRetrievalIndex(registry, snapshot.policy, snapshot.quality)
  return (query: string, filters: SearchFilters = {}, limit = 50) =>
    searchWithIndex(snapshot, indexFor, query, filters, limit)
}

function searchWithIndex(snapshot: SearchSnapshot, indexFor: (registry: CapabilityRegistry) => CapabilityRetrievalIndex,
  query: string, filters: SearchFilters, limit: number) {
  assert(query.trim().length >= 2 && query.length <= 1200 && !/[\u0000-\u001f\u007f-\u009f]/.test(query), 'search requires a query of 2..1200 characters without control characters')
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 50, 'invalid search match limit; use 1..50')
  query = query.trim()
  const isExactIdQuery = /^(?:skill|mcp|cli|dsh-plugin|cap):/.test(query)
  const eligible = snapshot.entries.filter(entry => entry.trust === 'formal' && entry.searchable && !entry.planned && matchesSearchFilters(entry, filters))
  const byId = new Map(eligible.map(entry => [entry.id, entry]))
  let rows: Array<SearchEntry & {match: {score: number; capabilityIds: string[]; neighbors?: SearchNeighbor[]; neighborSummary?: NeighborSummary}}>
  if (snapshot.registry) {
    const index = indexFor(snapshot.registry)
    const found = retrieveCapabilities(index, query, {limit: 100, includeAllHits: true, excludedEntryIds: snapshot.entries.filter(entry => !byId.has(entry.id)).map(entry => entry.id), ...(filters.types ? {types: filters.types} : {})})
    const hits = expandSearchNeighbors(index, query, found.allHits!.filter(hit => byId.has(hit.entryId)), new Set(byId.keys()))
    rows = hits.map(hit => ({...byId.get(hit.entryId)!, match: {score: hit.score, capabilityIds: hit.capabilityIds, channels: hit.channels, ...(hit.neighbors?.length ? {neighbors: hit.neighbors} : {})}}))
  } else if (isExactIdQuery) {
    const entry = byId.get(query)
    rows = entry ? [{...entry, match: {score: 1, capabilityIds: []}}] : []
  } else {
    const ranked = rankSearchResults(eligible.map(entry => ({id: entry.id, name: entry.name, description: entry.description, type: entry.type, provider: 'local', source: '', categories: entry.tags, score: 0, installability: 'inspect', verification: 'unverified', requiresAllowUnreviewed: true} as SearchResult)), query, 'task-relevance')
    rows = ranked.map(hit => ({...byId.get(hit.id)!, match: {score: hit.score, capabilityIds: []}}))
  }
  const applyEcoEnhancements = !isExactIdQuery && Boolean(snapshot.registry) && snapshot.entries.length >= 50 && process.env.DSH_MED_DISABLE_ENV_COMPAT !== '1'
  if (applyEcoEnhancements && rows.length > 0) {
    const env = probeLocalEnvironment()
    rows = rows.map(row => {
      const compat = assessEntryCompatibility(row, env)
      return {...row, runtimeCompatibility: compat, match: {...row.match, score: Number((row.match.score * compat.scoreMultiplier).toFixed(6))}}
    }).sort((a, b) => b.match.score - a.match.score || a.id.localeCompare(b.id))
  }
  // Names are presentation metadata, not implementation identity. Distinct IDs
  // retain their fixed sources/dependencies; only repeated IDs are deduplicated.
  const seenIds = new Set<string>()
  rows = rows.filter(row => {if (seenIds.has(row.id)) return false; seenIds.add(row.id); return true})
  rows = rows.slice(0, limit)
  const record = createSearchRecord(snapshot, query, filters, rows)
  const allFormalSearchableIds = new Set(snapshot.entries.filter(entry => entry.trust === 'formal' && entry.searchable && !entry.planned).map(entry => entry.id))
  const enrichedRows = attachNeighborSummaries(rows, snapshot.registry, allFormalSearchableIds)
  return {record, response: {queryId: record.queryId, total: enrichedRows.length, entries: enrichedRows, ...(snapshot.quality ? {diagnostics: {qualityPrior: snapshot.quality.diagnostics}} : {})}}
}

/** 数据：查询、类型和来源限制；算法：统一检索 Formal Entry 并保存同一候选集合。 */
export async function searchCapabilities(query: string, filters: SearchFilters = {}, limit = 50) {
  const snapshot = await loadSearchSnapshot(undefined, undefined, 'formal', undefined, true, true)
  const {response, record} = prepareSearch(snapshot, query, filters, limit)
  await snapshot.assertCurrent()
  await saveSearchRecord(record)
  return response
}

/** 数据：完整只读目录快照；算法：固定目录内成对发布 JSON 与清单，只替换本功能自己生成的文件。 */
export async function exportSearchSnapshot(snapshot: SearchSnapshot, directory = defaultSearchExportDirectory()) {
  directory = resolve(directory); const parent = dirname(directory)
  await assertIntakePath(directory); await mkdir(parent, {recursive: true})
  const lockPath = join(parent, '.search-export.lock'), lock = await open(lockPath, 'wx')
  let stage: string | undefined, backup: string | undefined
  try {
    try {
      const names = await readdir(directory)
      assert(names.length === 2 && names.includes('entries.json') && names.includes('manifest.json'), 'export refuses an existing directory with unrelated files')
      const manifest = JSON.parse((await readIntakeFile(join(directory, 'manifest.json'), false))!.toString('utf8'))
      const bytes = (await readIntakeFile(join(directory, 'entries.json'), false))!
      assert(manifest._locked === false && manifest.artifact === 'dsh-med-search-export' && manifest.entriesSha256 === sha(bytes), 'export refuses locked, changed or unowned output')
      assert(JSON.parse(bytes.toString('utf8'))._locked === false, 'export refuses locked entries')
    } catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; const {lstat} = await import('node:fs/promises'); try {await lstat(directory); throw Error('export refuses incomplete output')} catch (check) {if ((check as NodeJS.ErrnoException).code !== 'ENOENT') throw check}}
    stage = await mkdtemp(join(parent, '.search-stage-'))
    const content = JSON.stringify({_locked: false, schemaVersion: 1, snapshotId: snapshot.snapshotId, entries: snapshot.entries}, null, 2) + '\n'
    const manifest = {_locked: false, artifact: 'dsh-med-search-export', schemaVersion: 1, exportedAt: new Date().toISOString(), snapshotId: snapshot.snapshotId, entries: snapshot.entries.length, inventoryCounts: {native: snapshot.entries.filter(e => (e.inventoryOrigin?.kind ?? 'native') === 'native').length, added: snapshot.entries.filter(e => e.inventoryOrigin?.kind === 'added').length}, searchable: snapshot.entries.filter(e => e.searchable).length, excluded: snapshot.entries.filter(e => !e.searchable).length, entriesSha256: sha(content), sources: snapshot.sources}
    await writeFile(join(stage, 'entries.json'), content, {flag: 'wx'}); await writeFile(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'})
    await snapshot.assertCurrent(); await assertIntakePath(directory)
    try {backup = join(parent, '.search-backup-' + randomUUID()); await rename(directory, backup)} catch (error) {backup = undefined; if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error}
    try {await rename(stage, directory); stage = undefined} catch (error) {if (backup) {await rename(backup, directory); backup = undefined} throw error}
    if (backup) {await rm(backup, {recursive: true}); backup = undefined}
    new my_logger('search').info('exported', {directory, entries: manifest.entries})
    return {...manifest, directory, files: {entries: join(directory, 'entries.json'), manifest: join(directory, 'manifest.json')}}
  } finally {if (stage) await rm(stage, {recursive: true, force: true}); await lock.close(); await unlink(lockPath)}
}

/** 数据：需求、类型、来源与匹配上限；算法：本地检索后只保存排名前 N 项，完整输出这个集合，不暴露分页或格式开关。 */
export async function searchCommand(args: string[]): Promise<void> {
  if (!args.length || args.length === 1 && ['--help','-h'].includes(args[0]!)) {process.stdout.write(searchHelp);return}
  if (args.length === 1 && args[0] === '--help-all') {process.stdout.write(searchFullHelp);return}
  if (args.length === 2 && args[0] === 'export' && ['--help','-h','--help-all'].includes(args[1]!)) {process.stdout.write('sagemed-cli search export\n');return}
  const options = new Map<string,string>(), positional: string[] = []
  for (let index=0;index<args.length;index++) {
    const key=args[index]!
    if (!key.startsWith('--')) {positional.push(key);continue}
    assert(['--type','--source','--role','--limit'].includes(key)&&!options.has(key),'unknown or removed search option: '+key)
    const value=args[++index];assert(value&&!value.startsWith('--'),key+' requires a value');options.set(key,value)
  }
  assert(positional.length===1,'search requires one quoted query or export')
  if (positional[0]==='export') {assert(!options.size,'search export accepts no options');const result=await exportSearchSnapshot(await loadSearchSnapshot(undefined, undefined, 'all', undefined, true, true));process.stdout.write(process.stdout.isTTY ? `已导出 ${result.entries} 个 Entry：${result.directory}\n` : JSON.stringify(result)+'\n');return}
  assert(positional[0]!.trim().length>=2&&positional[0]!.length<=1200&&!/[\u0000-\u001f\u007f-\u009f]/.test(positional[0]!),'search requires a query of 2..1200 characters without control characters')
  const source=options.get('--source');assert(source===undefined||source==='native'||source==='added','invalid search source; use native/added or omit for both')
  const role = options.get('--role')
  assert(role === undefined || isHarnessRole(role), 'invalid search role: use environment, orchestration, contextMemory, permissions or evaluationFeedback')
  const types=options.has('--type')?options.get('--type')!.split(',') as ComponentType[]:undefined
  assert(!types||types.every(type=>['skill','cli','mcp','dsh-plugin'].includes(type)),'invalid search type')
  const limit=options.get('--limit')??'50';assert(/^\d+$/.test(limit)&&Number(limit)>=1&&Number(limit)<=50,'invalid search limit; use 1..50')
  const result=await searchCapabilities(positional[0]!,{...(role?{role}:{}),...(types?{types}:{}),...(source?{source:source as 'native'|'added'}:{})},Number(limit))
  if(!process.stdout.isTTY){process.stdout.write(JSON.stringify(result)+'\n');return}
  const lines=[`查询编号：${result.queryId}`,`匹配集合 ${result.total} 个 Entry（上限 ${limit}）。`]
  for(const entry of result.entries){
    const match=entry.match
    lines.push(`${entry.id}  ${entry.name}`,entry.description,
      `  Inventory：${entry.inventoryOrigin?.kind??'native'}；来源路径：${entry.inventoryOrigin?.route??'catalog'}${entry.readOnly ? entry.inventoryOrigin?.route === 'runtime-controls' ? '（只读论文机制快照，仓库不含 artifacts/，不可直接 install/edit/reuse）' : '（只读快照，不可直接 edit/reuse，需先导入）' : ''}`,
      `  类型：${entry.type}；信任：${entry.trust??'未提供'}；安装路线：${entry.availability.installationRoute??'未记录'}；API可用：${entry.availability.serviceAvailable??'未检查'}`,
      `  来源：${JSON.stringify(entry.source)}`,`  匹配分值：${match?.score??0}；能力：${(match?.capabilityIds??[]).join(', ')}`,
      ...(match?.neighborSummary ? [`  关系网关联：上游 ${match.neighborSummary.upstream} 个 / 下游 ${match.neighborSummary.downstream} 个（上下游配套 ${match.neighborSummary.complements} 个）/ 同任务替代 ${match.neighborSummary.alternatives} 个${match.neighborSummary.packageSiblings ? ` / 同服务配套工具 ${match.neighborSummary.packageSiblings} 个` : ''}（可运行 neighbors ${entry.id} --mode complements 展开）`] : []),
      ...(match.neighbors ?? []).map(neighbor => `  关联来源：${neighbor.seedEntryId}；${neighbor.match.kind === 'shared-task' ? '替代候选' : neighbor.match.direction === 'producer' ? '上游候选' : '下游候选'}（目录能力匹配，未验证联调）`),
      ...entry.capabilities.map(capability=>`  能力：${capability.task}；输入：${JSON.stringify(capability.inputs??[])}；输出：${JSON.stringify(capability.outputs??[])}`))
  }
  process.stdout.write(lines.join('\n')+'\n')
}
